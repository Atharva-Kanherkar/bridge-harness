//! Reading what a model proposes, forgivingly.
//!
//! A model that writes a prototype take or a Blueprint often gets one small
//! thing wrong: a `json` fence, a snake_case key, `"Low"` for `"low"`, no
//! `version`, a trailing comma, a task key with a space. Refusing the whole
//! reply for that wastes a turn and teaches the model nothing. So the reply
//! is read the way BoundaryML's schema-aligned parsing reads model output:
//! the schema guides the reading, and anything with exactly one sensible
//! meaning is repaired and reported.
//!
//! What a repair can never do is decide something. Tiers, approvals and
//! policy are not in these documents at all, the dependency graph keeps its
//! meaning, a missing risk reads as `high` (the cautious choice), and the
//! pinned canonical JSON is built from the typed document, so a dropped
//! field cannot reach the hash, the Notes page or a decision. Everything
//! else that is wrong is reported at once, each problem at its JSON path,
//! with a repair prompt to send back, as Instructor's re-ask loop does.

use std::collections::BTreeSet;

use bridge_protocol::messages::{self as wire, FactoryRevisionKind};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{Map, Number, Value};

use super::blueprint::{
    self, Blueprint, BlueprintError, BlueprintTask, Pinned, PrototypeTake, BLUEPRINT_FENCE, MAX_BLOCK_BYTES, MAX_KEY_CHARS, PROTOTYPE_FENCE,
};
use super::machine::RiskClass;

// Repairs: what was read differently from how it was written.
pub const FENCE_LABEL: &str = "fence_label";
pub const DUPLICATE_BLOCK: &str = "duplicate_block";
pub const UNLABELLED_FENCE: &str = "unlabelled_fence";
pub const BARE_JSON: &str = "bare_json";
pub const UNCLOSED_FENCE: &str = "unclosed_fence";
pub const COMMENT_REMOVED: &str = "comment_removed";
pub const TRAILING_COMMA: &str = "trailing_comma";
pub const UNWRAPPED: &str = "unwrapped";
pub const KEY_RENAMED: &str = "key_renamed";
pub const FIELD_IGNORED: &str = "field_ignored";
pub const VERSION_DEFAULTED: &str = "version_defaulted";
pub const NUMBER_FROM_STRING: &str = "number_from_string";
pub const TEXT_FROM_NUMBER: &str = "text_from_number";
pub const LIST_FROM_STRING: &str = "list_from_string";
pub const TEXT_FROM_LIST: &str = "text_from_list";
pub const COUNT_FROM_LIST: &str = "count_from_list";
pub const NULL_DROPPED: &str = "null_dropped";
pub const ENUM_CASE: &str = "enum_case";
pub const RISK_DEFAULTED: &str = "risk_defaulted";
pub const TASKS_MAP: &str = "tasks_map";
pub const TASK_KEY_FROM_TITLE: &str = "task_key_from_title";
pub const TASK_KEY_SLUGGED: &str = "task_key_slugged";
pub const REPO_FROM_URL: &str = "repo_from_url";
pub const DEPENDENCY_MATCHED: &str = "dependency_matched";
pub const DEPENDENCY_DEDUPLICATED: &str = "dependency_deduplicated";
pub const SELF_DEPENDENCY_DROPPED: &str = "self_dependency_dropped";

// Problems found while reading, beyond `BlueprintError`'s own codes.
pub const CONFLICTING_FIELDS: &str = "conflicting_fields";
pub const INVALID_RISK: &str = "invalid_risk";
pub const INVALID_TYPE: &str = "invalid_type";
pub const MISSING_FIELD: &str = "missing_field";

const RISKS: [&str; 4] = ["low", "medium", "high", "critical"];
/// Prose fields a model may write as a list of steps or points.
const PROSE_FIELDS: [&str; 4] = ["goal", "summary", "approach", "description"];
/// Root keys a model wraps its document in.
const WRAPPERS: [&str; 5] = ["blueprint", "prototype", "take", "prototypetake", "document"];
/// Fence labels that mean "this is JSON" without naming the document.
const JSON_LABELS: [&str; 4] = ["", "json", "jsonc", "json5"];

/// Which document a reply should hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Prototype,
    Blueprint,
}

impl Kind {
    pub fn fence(self) -> &'static str {
        match self {
            Self::Prototype => PROTOTYPE_FENCE,
            Self::Blueprint => BLUEPRINT_FENCE,
        }
    }

    pub fn noun(self) -> &'static str {
        match self {
            Self::Prototype => "prototype take",
            Self::Blueprint => "Blueprint",
        }
    }
}

impl From<FactoryRevisionKind> for Kind {
    fn from(kind: FactoryRevisionKind) -> Self {
        match kind {
            FactoryRevisionKind::PrototypeTake => Self::Prototype,
            FactoryRevisionKind::Blueprint => Self::Blueprint,
        }
    }
}

/// One repair or problem, at a JSON path (`tasks[2].dependsOn[0]`; empty for
/// the reply as a whole).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Note {
    pub path: String,
    pub code: &'static str,
    pub message: String,
}

fn note(path: impl Into<String>, code: &'static str, message: impl Into<String>) -> Note {
    Note { path: path.into(), code, message: message.into() }
}

/// What a reply held: the pinned document when nothing is wrong, every
/// repair made on the way, and every problem left.
#[derive(Debug, Clone)]
pub struct Checked<T> {
    pub kind: Kind,
    pub pinned: Option<Pinned<T>>,
    pub repairs: Vec<Note>,
    pub problems: Vec<Note>,
    /// The first problem as a typed error, for callers that refuse with one.
    pub error: Option<BlueprintError>,
    /// The task keys as read, named in the repair prompt.
    pub task_keys: Vec<String>,
}

impl<T> Checked<T> {
    pub fn into_result(self) -> Result<Pinned<T>, BlueprintError> {
        match (self.pinned, self.error) {
            (Some(pinned), _) => Ok(pinned),
            (None, Some(error)) => Err(error),
            (None, None) => Err(BlueprintError::InvalidJson("the reply could not be read".into())),
        }
    }

    /// What to send the model so it can fix its reply, when it has problems.
    pub fn repair_prompt(&self) -> Option<String> {
        (!self.problems.is_empty()).then(|| repair_prompt(self.kind, &self.problems, &self.task_keys))
    }

    /// The refusal a caller records: the first problem's code, the repair
    /// prompt as its message.
    pub fn refusal(&self) -> Option<BlueprintError> {
        let first = self.problems.first()?;
        Some(BlueprintError::Refused { code: first.code, message: self.repair_prompt().unwrap_or_default() })
    }
}

/// A kind-independent view of a check, for the protocol and the MCP tool.
#[derive(Debug, Clone)]
pub struct Report {
    pub valid: bool,
    pub sha256: Option<String>,
    pub canonical_json: Option<String>,
    pub repairs: Vec<Note>,
    pub problems: Vec<Note>,
    pub repair_prompt: Option<String>,
}

impl<T> From<Checked<T>> for Report {
    fn from(checked: Checked<T>) -> Self {
        let repair_prompt = checked.repair_prompt();
        let (sha256, canonical_json) = checked.pinned.map(|pinned| (pinned.sha256, pinned.canonical_json)).unzip();
        Self { valid: sha256.is_some(), sha256, canonical_json, repairs: checked.repairs, problems: checked.problems, repair_prompt }
    }
}

impl From<Note> for wire::FactoryProposalNote {
    fn from(note: Note) -> Self {
        Self { path: note.path, code: note.code.to_owned(), message: note.message }
    }
}

impl From<Report> for wire::ProposalCheckResult {
    fn from(report: Report) -> Self {
        Self {
            valid: report.valid,
            repairs: report.repairs.into_iter().map(Into::into).collect(),
            problems: report.problems.into_iter().map(Into::into).collect(),
            sha256: report.sha256,
            document: report.canonical_json.and_then(|json| serde_json::from_str(&json).ok()),
            repair_prompt: report.repair_prompt,
        }
    }
}

/// `factory/proposal_check`: a reply read the way recording it reads it.
/// Stores nothing. A reply over the wire limit is refused unread.
pub fn proposal_check(params: &wire::ProposalCheckParams) -> Result<wire::ProposalCheckResult, BlueprintError> {
    if params.reply.len() > wire::MAX_FACTORY_PROPOSAL_REPLY_BYTES {
        return Err(BlueprintError::Refused {
            code: "reply_too_large",
            message: format!("The reply is {} bytes; the limit is {}.", params.reply.len(), wire::MAX_FACTORY_PROPOSAL_REPLY_BYTES),
        });
    }
    Ok(check(params.kind.into(), &params.reply).into())
}

/// `factory/proposal_instructions`.
pub fn instructions(params: &wire::ProposalInstructionsParams) -> wire::ProposalInstructionsResult {
    let kind = Kind::from(params.kind);
    wire::ProposalInstructionsResult { fence: kind.fence().to_owned(), instructions: proposal_instructions(kind) }
}

pub fn check(kind: Kind, reply: &str) -> Report {
    match kind {
        Kind::Prototype => check_prototype(reply).into(),
        Kind::Blueprint => check_blueprint(reply).into(),
    }
}

pub fn check_blueprint(reply: &str) -> Checked<Blueprint> {
    read(Kind::Blueprint, reply, read_blueprint, blueprint::blueprint_errors)
}

pub fn check_prototype(reply: &str) -> Checked<PrototypeTake> {
    read(Kind::Prototype, reply, read_prototype, blueprint::prototype_errors)
}

// ---------------------------------------------------------------------------
// Finding the block

/// A fenced block: its info string, body, and whether it was closed.
struct Fence<'a> {
    info: &'a str,
    body: &'a str,
    closed: bool,
}

/// Every fenced block in `text`, by CommonMark's rules: up to three spaces
/// of indent, three or more backticks or tildes, closed by a run of the same
/// marker at least as long. A block left open runs to the end of the text.
fn fences(text: &str) -> Vec<Fence<'_>> {
    let mut found = Vec::new();
    let mut offset = 0usize;
    let mut open: Option<(char, usize, &str, usize)> = None; // marker, run, info, body start
    for line in text.split_inclusive('\n') {
        let line_start = offset;
        offset += line.len();
        let content = line.trim_end_matches(['\n', '\r']);
        let indent = content.len() - content.trim_start_matches(' ').len();
        if indent > 3 {
            continue;
        }
        let trimmed = &content[indent..];
        let Some(marker) = trimmed.chars().next().filter(|c| *c == '`' || *c == '~') else {
            continue;
        };
        let run = trimmed.chars().take_while(|c| *c == marker).count();
        if run < 3 {
            continue;
        }
        let rest = &trimmed[run..];
        match open {
            None => {
                // A backtick fence's info string may not contain a backtick.
                if marker == '`' && rest.contains('`') {
                    continue;
                }
                open = Some((marker, run, rest.trim(), offset));
            }
            Some((open_marker, open_run, info, body_start)) => {
                if marker == open_marker && run >= open_run && rest.trim().is_empty() {
                    found.push(Fence { info, body: &text[body_start..line_start], closed: true });
                    open = None;
                }
            }
        }
    }
    if let Some((_, _, info, body_start)) = open {
        found.push(Fence { info, body: &text[body_start..], closed: false });
    }
    found
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Label {
    Exact,
    Loose,
    Other,
}

/// Whether a fence's info string names `fence`: exactly, or as one of its
/// words in any case (`json bridge-factory-blueprint`).
fn label(info: &str, fence: &str) -> Label {
    if info == fence {
        Label::Exact
    } else if info.split(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '{' | '}')).any(|word| word.eq_ignore_ascii_case(fence)) {
        Label::Loose
    } else {
        Label::Other
    }
}

/// An unclosed block's body without a last line of only fence markers: a
/// model that closes with the wrong run (```` ``` ```` for ```` ```` ````)
/// leaves the block open, and that line is its attempt to close it.
fn without_stray_close(body: &str) -> &str {
    let trimmed = body.trim_end();
    let last_line_start = trimmed.rfind('\n').map_or(0, |at| at + 1);
    let last = trimmed[last_line_start..].trim();
    let fence_only = last.len() >= 3 && (last.chars().all(|c| c == '`') || last.chars().all(|c| c == '~'));
    if fence_only {
        &trimmed[..last_line_start]
    } else {
        body
    }
}

/// A located block body, with how it was found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Located<'a> {
    pub body: &'a str,
    pub repairs: Vec<Note>,
}

/// The body of the one block in `text` that holds the `fence` document,
/// found forgivingly:
///
/// - a fence whose info string names it, exactly or among its words;
/// - the same block twice;
/// - with no named block, the one unlabelled or `json` block holding an
///   object, or a reply that is nothing but one object;
/// - a named block left open at the end of the reply.
///
/// Two different named blocks, or no candidate at all, are refused.
pub fn locate_block<'a>(text: &'a str, fence: &'static str) -> Result<Located<'a>, BlueprintError> {
    let all = fences(text);
    let ours: Vec<(&Fence<'a>, Label)> = all.iter().map(|block| (block, label(block.info, fence))).filter(|(_, label)| *label != Label::Other).collect();
    let mut repairs = Vec::new();
    let note_label = |block: &Fence<'_>, label: Label, repairs: &mut Vec<Note>| {
        if label == Label::Loose {
            repairs.push(note("", FENCE_LABEL, format!("Read the block labelled `{}` as ```{fence}.", block.info)));
        }
    };
    let closed: Vec<&(&Fence<'a>, Label)> = ours.iter().filter(|(block, _)| block.closed).collect();
    if let Some((first, first_label)) = closed.first() {
        if closed.len() > 1 {
            let body = first.body.trim();
            if !closed.iter().all(|(block, _)| block.body.trim() == body) {
                return Err(BlueprintError::AmbiguousBlock { fence, count: closed.len() });
            }
            repairs.push(note("", DUPLICATE_BLOCK, format!("The same ```{fence} block appears {} times; read it once.", closed.len())));
        }
        note_label(first, *first_label, &mut repairs);
        return Ok(Located { body: first.body, repairs });
    }
    if let Some((open, open_label)) = ours.iter().find(|(block, _)| !block.closed) {
        let body = without_stray_close(open.body);
        if body.trim().is_empty() {
            return Err(BlueprintError::UnclosedBlock { fence });
        }
        note_label(open, *open_label, &mut repairs);
        repairs.push(note("", UNCLOSED_FENCE, format!("The ```{fence} block is never closed; read it to the end of the reply.")));
        return Ok(Located { body, repairs });
    }
    let json_blocks: Vec<&Fence<'a>> = all
        .iter()
        .filter(|block| block.closed && JSON_LABELS.contains(&block.info.to_ascii_lowercase().as_str()) && block.body.trim_start().starts_with('{'))
        .collect();
    if let [only] = json_blocks.as_slice() {
        let label = if only.info.is_empty() { "an unlabelled block".to_owned() } else { format!("a ```{} block", only.info) };
        repairs.push(note("", UNLABELLED_FENCE, format!("No ```{fence} block; read {label} instead.")));
        return Ok(Located { body: only.body, repairs });
    }
    let trimmed = text.trim();
    if all.is_empty() && trimmed.starts_with('{') && trimmed.ends_with('}') {
        repairs.push(note("", BARE_JSON, format!("No ```{fence} block; read the reply as the JSON object it is.")));
        return Ok(Located { body: trimmed, repairs });
    }
    Err(BlueprintError::MissingBlock { fence })
}

// ---------------------------------------------------------------------------
// Relaxed JSON

/// Where a comment starting at `at` ends: a line comment before its newline,
/// a block comment after its `*/` (or at the end of the text).
fn comment_end(chars: &[char], at: usize) -> Option<usize> {
    if chars.get(at) != Some(&'/') {
        return None;
    }
    match chars.get(at + 1) {
        Some('/') => Some((at + 2..chars.len()).find(|&index| chars[index] == '\n').unwrap_or(chars.len())),
        Some('*') => Some((at + 2..chars.len().saturating_sub(1)).find(|&index| chars[index] == '*' && chars[index + 1] == '/').map_or(chars.len(), |index| index + 2)),
        _ => None,
    }
}

/// The index of the next character that is neither whitespace nor comment.
fn skip_blank(chars: &[char], mut at: usize) -> usize {
    loop {
        while chars.get(at).is_some_and(|c| c.is_whitespace()) {
            at += 1;
        }
        match comment_end(chars, at) {
            Some(end) => at = end,
            None => return at,
        }
    }
}

/// JSON with the two things models add that JSON forbids taken out, both
/// outside strings only: `//` and `/* */` comments, and a comma before `}`
/// or `]`. A leading byte order mark is dropped too.
pub fn relax_json(body: &str) -> (String, Vec<Note>) {
    let chars: Vec<char> = body.trim_start_matches('\u{feff}').chars().collect();
    let mut out = String::with_capacity(body.len());
    let (mut comments, mut commas) = (0usize, 0usize);
    let (mut in_string, mut escaped) = (false, false);
    let mut at = 0usize;
    while at < chars.len() {
        let c = chars[at];
        if in_string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            at += 1;
            continue;
        }
        if let Some(end) = comment_end(&chars, at) {
            comments += 1;
            at = end;
            continue;
        }
        if c == ',' && matches!(chars.get(skip_blank(&chars, at + 1)), Some('}' | ']')) {
            commas += 1;
            at += 1;
            continue;
        }
        if c == '"' {
            in_string = true;
        }
        out.push(c);
        at += 1;
    }
    let mut repairs = Vec::new();
    if comments > 0 {
        repairs.push(note("", COMMENT_REMOVED, format!("Removed {comments} comment{} JSON does not allow.", plural(comments))));
    }
    if commas > 0 {
        repairs.push(note("", TRAILING_COMMA, format!("Removed {commas} trailing comma{}.", plural(commas))));
    }
    (out, repairs)
}

fn plural(count: usize) -> &'static str {
    if count == 1 {
        ""
    } else {
        "s"
    }
}

// ---------------------------------------------------------------------------
// Reading the document

#[derive(Debug, Clone, Copy)]
enum Ty {
    Text,
    Whole,
    TextList,
    Risk,
    Tasks,
}

struct Field {
    name: &'static str,
    ty: Ty,
    /// Reported missing when absent. `version`, `key` and `risk` are
    /// absent-tolerant: they get a default or a derived value instead.
    required: bool,
}

const fn field(name: &'static str, ty: Ty, required: bool) -> Field {
    Field { name, ty, required }
}

/// An alternative name with one sensible reading. `unless_present` holds
/// the alias back when its target is also written.
struct Alias {
    from: &'static str,
    to: &'static str,
    unless_present: bool,
}

const fn alias(from: &'static str, to: &'static str) -> Alias {
    Alias { from, to, unless_present: false }
}

const BLUEPRINT_FIELDS: &[Field] = &[
    field("version", Ty::Whole, false),
    field("title", Ty::Text, true),
    field("goal", Ty::Text, true),
    field("summary", Ty::Text, true),
    field("acceptanceCriteria", Ty::TextList, false),
    field("outOfScope", Ty::TextList, false),
    field("tasks", Ty::Tasks, true),
];

const BLUEPRINT_ALIASES: &[Alias] = &[
    alias("acceptance", "acceptanceCriteria"),
    alias("criteria", "acceptanceCriteria"),
    alias("nongoals", "outOfScope"),
    alias("objective", "goal"),
    alias("name", "title"),
    Alias { from: "description", to: "summary", unless_present: true },
];

const TASK_FIELDS: &[Field] = &[
    field("key", Ty::Text, false),
    field("title", Ty::Text, true),
    field("description", Ty::Text, false),
    field("repo", Ty::Text, false),
    field("risk", Ty::Risk, false),
    field("dependsOn", Ty::TextList, false),
    field("acceptance", Ty::TextList, false),
];

const TASK_ALIASES: &[Alias] = &[
    alias("id", "key"),
    alias("dependencies", "dependsOn"),
    alias("deps", "dependsOn"),
    alias("depends", "dependsOn"),
    alias("after", "dependsOn"),
    alias("blockedby", "dependsOn"),
    alias("acceptancecriteria", "acceptance"),
    alias("criteria", "acceptance"),
    alias("definitionofdone", "acceptance"),
    alias("riskclass", "risk"),
    alias("risklevel", "risk"),
    alias("repository", "repo"),
    alias("details", "description"),
];

const PROTOTYPE_FIELDS: &[Field] = &[
    field("version", Ty::Whole, false),
    field("title", Ty::Text, true),
    field("summary", Ty::Text, true),
    field("approach", Ty::Text, true),
    field("tradeoffs", Ty::TextList, false),
    field("estimatedTasks", Ty::Whole, true),
];

const PROTOTYPE_ALIASES: &[Alias] = &[
    alias("name", "title"),
    alias("plan", "approach"),
    alias("estimate", "estimatedTasks"),
    alias("taskcount", "estimatedTasks"),
    alias("estimatedtaskcount", "estimatedTasks"),
];

/// A field name ignoring case, `_`, `-` and spaces.
fn squash(name: &str) -> String {
    name.chars().filter(|c| !matches!(c, '_' | '-' | ' ')).flat_map(char::to_lowercase).collect()
}

fn join(path: &str, name: &str) -> String {
    if path.is_empty() {
        name.to_owned()
    } else {
        format!("{path}.{name}")
    }
}

/// A task key from free text: lowercased, every run of other characters one
/// `-`, trimmed, at most [`MAX_KEY_CHARS`]. Empty when nothing is left.
pub fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.trim().chars().flat_map(char::to_lowercase) {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed: String = out.trim_matches(|c| c == '-' || c == '_').chars().take(MAX_KEY_CHARS).collect();
    trimmed.trim_end_matches(['-', '_']).to_owned()
}

/// `owner/name` from a GitHub URL (`https://github.com/owner/name`, with or
/// without `.git` or a trailing slash, or `git@github.com:owner/name.git`).
fn repo_from_url(text: &str) -> Option<String> {
    let rest = text
        .trim()
        .strip_prefix("https://github.com/")
        .or_else(|| text.trim().strip_prefix("http://github.com/"))
        .or_else(|| text.trim().strip_prefix("git@github.com:"))?;
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let repo = rest.to_owned();
    blueprint::is_valid_repo(&repo).then_some(repo)
}

struct Reader {
    kind: Kind,
    repairs: Vec<Note>,
    problems: Vec<Note>,
    error: Option<BlueprintError>,
    task_keys: Vec<String>,
}

impl Reader {
    fn repair(&mut self, path: impl Into<String>, code: &'static str, message: impl Into<String>) {
        self.repairs.push(note(path, code, message));
    }

    fn problem(&mut self, path: impl Into<String>, code: &'static str, message: impl Into<String>) {
        let message = message.into();
        if self.error.is_none() {
            self.error = Some(BlueprintError::Refused { code, message: message.clone() });
        }
        self.problems.push(note(path, code, message));
    }

    fn error(&mut self, path: impl Into<String>, error: BlueprintError) {
        self.problems.push(note(path, error.code(), error.to_string()));
        if self.error.is_none() {
            self.error = Some(error);
        }
    }

    fn finish<T>(self, pinned: Option<Pinned<T>>) -> Checked<T> {
        Checked { kind: self.kind, pinned, repairs: self.repairs, problems: self.problems, error: self.error, task_keys: self.task_keys }
    }

    /// The document object: the root, or the object a one-key wrapper holds.
    fn root(&mut self, value: Value) -> Option<Map<String, Value>> {
        let Value::Object(object) = value else {
            self.problem("", INVALID_TYPE, format!("The block must hold one JSON object (the {}).", self.kind.noun()));
            return None;
        };
        if object.len() == 1 {
            let (name, inner) = object.iter().next()?;
            if WRAPPERS.contains(&squash(name).as_str()) && inner.is_object() {
                let name = name.clone();
                self.repair("", UNWRAPPED, format!("Read the object inside `{name}` as the {}.", self.kind.noun()));
                return match object.into_iter().next() {
                    Some((_, Value::Object(inner))) => Some(inner),
                    _ => None,
                };
            }
        }
        Some(object)
    }

    /// Fields renamed to their schema names, unknown ones dropped.
    fn rename(&mut self, object: Map<String, Value>, fields: &[Field], aliases: &[Alias], path: &str, noun: &str) -> Map<String, Value> {
        let present: BTreeSet<String> = object.keys().map(|name| squash(name)).collect();
        let mut out = Map::new();
        for (name, value) in object {
            let squashed = squash(&name);
            let target = fields
                .iter()
                .find(|field| squash(field.name) == squashed)
                .map(|field| field.name)
                .or_else(|| aliases.iter().find(|alias| alias.from == squashed && !(alias.unless_present && present.contains(&squash(alias.to)))).map(|alias| alias.to));
            let at = join(path, &name);
            let Some(target) = target else {
                self.repair(at, FIELD_IGNORED, format!("Ignored `{name}`: a {noun} has no such field."));
                continue;
            };
            if name != target {
                self.repair(at, KEY_RENAMED, format!("Read `{name}` as `{target}`."));
            }
            match out.get(target) {
                Some(existing) if *existing == value => {}
                Some(_) => self.problem(join(path, target), CONFLICTING_FIELDS, format!("`{target}` is written twice with different values; keep one.")),
                None => {
                    out.insert(target.to_owned(), value);
                }
            }
        }
        out
    }

    /// Each field read as its type, with defaults and placeholders. A
    /// placeholder stands in for a reported problem so the rest of the
    /// document can still be checked; it is never pinned, because a
    /// document with problems never is.
    fn coerce(&mut self, object: &mut Map<String, Value>, fields: &[Field], path: &str) {
        for field in fields {
            let at = join(path, field.name);
            let value = object.remove(field.name);
            let read = match field.ty {
                Ty::Text => self.text(&at, field.name, value, field.required),
                Ty::Whole => self.whole(&at, field.name, value, field.required),
                Ty::TextList => self.text_list(&at, value),
                Ty::Risk => Some(self.risk(&at, value)),
                // Tasks are read on their own, after the root's fields.
                Ty::Tasks => value,
            };
            if let Some(read) = read {
                object.insert(field.name.to_owned(), read);
            }
        }
    }

    fn text(&mut self, at: &str, name: &str, value: Option<Value>, required: bool) -> Option<Value> {
        match value {
            Some(Value::String(text)) => Some(Value::String(text)),
            Some(Value::Number(number)) => {
                self.repair(at, TEXT_FROM_NUMBER, format!("Read the number {number} as text."));
                Some(Value::String(number.to_string()))
            }
            // Steps or points written as a list: one per line keeps every word.
            Some(Value::Array(items)) if PROSE_FIELDS.contains(&name) && !items.is_empty() && items.iter().all(|item| item.is_string() || item.is_number()) => {
                self.repair(at, TEXT_FROM_LIST, format!("Read the list of {} in {at} as text, one per line; write it as one string.", items.len()));
                let lines: Vec<String> = items.iter().map(|item| item.as_str().map_or_else(|| item.to_string(), str::to_owned)).collect();
                Some(Value::String(lines.join("\n")))
            }
            None | Some(Value::Null) => {
                if required {
                    self.problem(at, MISSING_FIELD, format!("{at} is missing."));
                    Some(Value::String("?".into()))
                } else {
                    None
                }
            }
            Some(_) => {
                self.problem(at, INVALID_TYPE, format!("{at} must be text."));
                Some(Value::String("?".into()))
            }
        }
    }

    fn whole(&mut self, at: &str, name: &str, value: Option<Value>, required: bool) -> Option<Value> {
        let read = |number: u64| u32::try_from(number).ok().map(|number| Value::Number(Number::from(number)));
        match value {
            Some(Value::Number(number)) if number.is_u64() => {
                number.as_u64().and_then(read).or_else(|| {
                    self.problem(at, INVALID_TYPE, format!("{at} is too large."));
                    Some(Value::Number(Number::from(1)))
                })
            }
            Some(Value::Number(number)) if number.as_f64().is_some_and(|float| float >= 0.0 && float.fract() == 0.0 && float <= f64::from(u32::MAX)) => {
                self.repair(at, NUMBER_FROM_STRING, format!("Read {number} as a whole number."));
                // Bounded and whole just above, so the cast is exact.
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let whole = number.as_f64().map_or(1, |float| float as u64);
                read(whole)
            }
            Some(Value::String(text)) if text.trim().parse::<u32>().is_ok() => {
                self.repair(at, NUMBER_FROM_STRING, format!("Read \"{text}\" as a number."));
                text.trim().parse::<u32>().ok().map(|number| Value::Number(Number::from(number)))
            }
            // The tasks themselves where their count was asked for.
            Some(Value::Array(items)) if name == "estimatedTasks" && !items.is_empty() => {
                self.repair(at, COUNT_FROM_LIST, format!("Read the list of {} tasks in {at} as the number {}; write the number.", items.len(), items.len()));
                read(u64::try_from(items.len()).unwrap_or(u64::MAX))
            }
            None | Some(Value::Null) if name == "version" => {
                self.repair(at, VERSION_DEFAULTED, format!("No version; read it as {}.", blueprint::DOCUMENT_VERSION));
                Some(Value::Number(Number::from(blueprint::DOCUMENT_VERSION)))
            }
            None | Some(Value::Null) => {
                if required {
                    self.problem(at, MISSING_FIELD, format!("{at} is missing."));
                    Some(Value::Number(Number::from(1)))
                } else {
                    None
                }
            }
            Some(_) => {
                self.problem(at, INVALID_TYPE, format!("{at} must be a whole number."));
                Some(Value::Number(Number::from(1)))
            }
        }
    }

    fn text_list(&mut self, at: &str, value: Option<Value>) -> Option<Value> {
        match value {
            None => None,
            Some(Value::Null) => {
                self.repair(at, NULL_DROPPED, format!("Read null {at} as an empty list."));
                None
            }
            Some(Value::String(text)) => {
                self.repair(at, LIST_FROM_STRING, format!("Read the text in {at} as a one-item list."));
                Some(Value::Array(vec![Value::String(text)]))
            }
            Some(Value::Array(items)) => {
                let mut out = Vec::with_capacity(items.len());
                for (index, item) in items.into_iter().enumerate() {
                    let item_at = format!("{at}[{index}]");
                    match item {
                        Value::String(text) => out.push(Value::String(text)),
                        Value::Number(number) => {
                            self.repair(&item_at, TEXT_FROM_NUMBER, format!("Read the number {number} as text."));
                            out.push(Value::String(number.to_string()));
                        }
                        Value::Null => self.repair(&item_at, NULL_DROPPED, "Dropped a null item."),
                        _ => self.problem(&item_at, INVALID_TYPE, format!("{item_at} must be text.")),
                    }
                }
                Some(Value::Array(out))
            }
            Some(_) => {
                self.problem(at, INVALID_TYPE, format!("{at} must be a list of text."));
                None
            }
        }
    }

    fn risk(&mut self, at: &str, value: Option<Value>) -> Value {
        match value {
            Some(Value::String(text)) => {
                let lower = text.trim().to_ascii_lowercase();
                if RISKS.contains(&lower.as_str()) {
                    if lower != text {
                        self.repair(at, ENUM_CASE, format!("Read \"{text}\" as \"{lower}\"."));
                    }
                    Value::String(lower)
                } else {
                    self.problem(at, INVALID_RISK, format!("{at} is \"{text}\"; use one of low, medium, high or critical."));
                    Value::String("high".into())
                }
            }
            None | Some(Value::Null) => {
                self.repair(at, RISK_DEFAULTED, "No risk given; treated as high, the cautious choice.");
                Value::String("high".into())
            }
            Some(_) => {
                self.problem(at, INVALID_RISK, format!("{at} must be one of low, medium, high or critical."));
                Value::String("high".into())
            }
        }
    }

    /// `repo` read as `owner/name`, from a GitHub URL when that is what was
    /// written; an empty one is dropped. Anything else is left for
    /// validation to refuse.
    fn repo(&mut self, task: &mut Map<String, Value>, at: &str) {
        let Some(Value::String(repo)) = task.get("repo").cloned() else {
            return;
        };
        if repo.trim().is_empty() {
            self.repair(at, NULL_DROPPED, "Dropped an empty repo: the task belongs to the run's project.");
            task.remove("repo");
        } else if !blueprint::is_valid_repo(&repo) {
            if let Some(read) = repo_from_url(&repo) {
                self.repair(at, REPO_FROM_URL, format!("Read \"{repo}\" as \"{read}\"."));
                task.insert("repo".into(), Value::String(read));
            }
        }
    }
}

/// The tasks as a list: an object keyed by task key becomes a list of its
/// values, each keeping the key it was filed under unless it names its own.
fn task_list(reader: &mut Reader, tasks: Option<Value>) -> Vec<Value> {
    match tasks {
        Some(Value::Array(tasks)) => tasks,
        Some(Value::Object(tasks)) => {
            reader.repair("tasks", TASKS_MAP, "Read the tasks object as a list, each task keyed by its name in it.");
            tasks
                .into_iter()
                .map(|(key, task)| match task {
                    Value::Object(mut task) => {
                        if !task.keys().any(|name| matches!(squash(name).as_str(), "key" | "id")) {
                            task.insert("key".into(), Value::String(key));
                        }
                        Value::Object(task)
                    }
                    other => other,
                })
                .collect()
        }
        None | Some(Value::Null) => {
            reader.problem("tasks", MISSING_FIELD, "A Blueprint needs a tasks list.");
            Vec::new()
        }
        Some(_) => {
            reader.problem("tasks", INVALID_TYPE, "tasks must be a list of task objects.");
            Vec::new()
        }
    }
}

/// One task as read, with the key it was written with when that changed.
struct ReadTask {
    object: Map<String, Value>,
    original_key: Option<String>,
}

fn read_task(reader: &mut Reader, index: usize, value: Value) -> ReadTask {
    let path = format!("tasks[{index}]");
    let Value::Object(object) = value else {
        reader.problem(&path, INVALID_TYPE, format!("{path} must be a task object."));
        let placeholder = Map::from_iter([
            ("key".to_owned(), Value::String(format!("task-{}", index + 1))),
            ("title".to_owned(), Value::String("?".into())),
            ("risk".to_owned(), Value::String("high".into())),
        ]);
        return ReadTask { object: placeholder, original_key: None };
    };
    let mut task = reader.rename(object, TASK_FIELDS, TASK_ALIASES, &path, "task");
    reader.coerce(&mut task, TASK_FIELDS, &path);
    reader.repo(&mut task, &join(&path, "repo"));
    let key_at = join(&path, "key");
    let title = task.get("title").and_then(Value::as_str).unwrap_or_default().to_owned();
    let written = task.get("key").and_then(Value::as_str).map(str::to_owned);
    let mut original_key = None;
    let key = match written {
        Some(key) if blueprint::is_valid_key(&key) => key,
        Some(key) if !key.trim().is_empty() => {
            let slugged = slug(&key);
            if slugged.is_empty() {
                // Validation reports the key as it was written.
                key
            } else {
                reader.repair(&key_at, TASK_KEY_SLUGGED, format!("Read the key \"{key}\" as \"{slugged}\"."));
                original_key = Some(key);
                slugged
            }
        }
        _ => {
            let from_title = slug(&title);
            if from_title.is_empty() || title == "?" {
                reader.problem(&key_at, MISSING_FIELD, format!("{key_at} is missing; give every task a key such as \"api\"."));
                format!("task-{}", index + 1)
            } else {
                reader.repair(&key_at, TASK_KEY_FROM_TITLE, format!("No key; used \"{from_title}\" from the title."));
                from_title
            }
        }
    };
    task.insert("key".into(), Value::String(key));
    ReadTask { object: task, original_key }
}

/// A dependency as written, matched to a task: by key, by the key the task
/// was written with, by key ignoring case or spelling, then by a title only
/// one task has. `None` when nothing matches.
fn resolve(dependency: &str, keys: &[String], originals: &[Option<String>], titles: &[String]) -> Option<(usize, Option<&'static str>)> {
    if let Some(index) = keys.iter().position(|key| key == dependency) {
        return Some((index, None));
    }
    if let Some(index) = originals.iter().position(|original| original.as_deref() == Some(dependency)) {
        return Some((index, Some("the key it was written with")));
    }
    let wanted = dependency.trim();
    let slugged = slug(wanted);
    let loose: Vec<usize> = keys.iter().enumerate().filter(|(_, key)| key.eq_ignore_ascii_case(wanted) || (!slugged.is_empty() && **key == slugged)).map(|(index, _)| index).collect();
    if let [index] = loose.as_slice() {
        return Some((*index, Some("its key")));
    }
    let by_title: Vec<usize> = titles.iter().enumerate().filter(|(_, title)| title.trim().eq_ignore_ascii_case(wanted)).map(|(index, _)| index).collect();
    if let [index] = by_title.as_slice() {
        return Some((*index, Some("its title")));
    }
    None
}

/// Every task's `dependsOn` resolved to task keys. A dependency that
/// matches nothing is left as written for validation to refuse with the
/// list of keys.
fn resolve_dependencies(reader: &mut Reader, tasks: &mut [ReadTask]) {
    let keys: Vec<String> = tasks.iter().map(|task| task.object.get("key").and_then(Value::as_str).unwrap_or_default().to_owned()).collect();
    let originals: Vec<Option<String>> = tasks.iter().map(|task| task.original_key.clone()).collect();
    let titles: Vec<String> = tasks.iter().map(|task| task.object.get("title").and_then(Value::as_str).unwrap_or_default().to_owned()).collect();
    for (index, task) in tasks.iter_mut().enumerate() {
        let Some(Value::Array(dependencies)) = task.object.remove("dependsOn") else {
            continue;
        };
        let mut resolved: Vec<String> = Vec::new();
        for (position, dependency) in dependencies.iter().enumerate() {
            let Some(written) = dependency.as_str() else {
                continue;
            };
            let at = format!("tasks[{index}].dependsOn[{position}]");
            let key = match resolve(written, &keys, &originals, &titles) {
                Some((target, how)) => {
                    if let Some(how) = how {
                        reader.repair(&at, DEPENDENCY_MATCHED, format!("Matched \"{written}\" to task \"{}\" by {how}.", keys[target]));
                    }
                    if target == index {
                        reader.repair(&at, SELF_DEPENDENCY_DROPPED, "Dropped the task's dependency on itself.");
                        continue;
                    }
                    keys[target].clone()
                }
                None => written.to_owned(),
            };
            if resolved.contains(&key) {
                reader.repair(&at, DEPENDENCY_DEDUPLICATED, format!("Dropped a repeat of \"{key}\"."));
                continue;
            }
            resolved.push(key);
        }
        task.object.insert("dependsOn".into(), Value::Array(resolved.into_iter().map(Value::String).collect()));
    }
    reader.task_keys = keys;
}

fn read_blueprint(reader: &mut Reader, object: Map<String, Value>) -> Map<String, Value> {
    let mut root = reader.rename(object, BLUEPRINT_FIELDS, BLUEPRINT_ALIASES, "", "Blueprint");
    reader.coerce(&mut root, BLUEPRINT_FIELDS, "");
    let tasks = task_list(reader, root.remove("tasks"));
    let mut read: Vec<ReadTask> = tasks.into_iter().enumerate().map(|(index, task)| read_task(reader, index, task)).collect();
    resolve_dependencies(reader, &mut read);
    root.insert("tasks".into(), Value::Array(read.into_iter().map(|task| Value::Object(task.object)).collect()));
    root
}

fn read_prototype(reader: &mut Reader, object: Map<String, Value>) -> Map<String, Value> {
    let mut root = reader.rename(object, PROTOTYPE_FIELDS, PROTOTYPE_ALIASES, "", "prototype take");
    reader.coerce(&mut root, PROTOTYPE_FIELDS, "");
    root
}

fn read<T: Serialize + DeserializeOwned>(
    kind: Kind,
    reply: &str,
    read_document: fn(&mut Reader, Map<String, Value>) -> Map<String, Value>,
    errors: fn(&T) -> Vec<(String, BlueprintError)>,
) -> Checked<T> {
    let mut reader = Reader { kind, repairs: Vec::new(), problems: Vec::new(), error: None, task_keys: Vec::new() };
    let located = match locate_block(reply, kind.fence()) {
        Ok(located) => located,
        Err(error) => {
            reader.error("", error);
            return reader.finish(None);
        }
    };
    reader.repairs.extend(located.repairs);
    if located.body.len() > MAX_BLOCK_BYTES {
        reader.error("", BlueprintError::TooLarge { bytes: located.body.len() });
        return reader.finish(None);
    }
    let (relaxed, repairs) = relax_json(located.body);
    reader.repairs.extend(repairs);
    let value: Value = match serde_json::from_str(&relaxed) {
        Ok(value) => value,
        Err(error) => {
            reader.error("", BlueprintError::InvalidJson(error.to_string()));
            return reader.finish(None);
        }
    };
    let Some(object) = reader.root(value) else {
        return reader.finish(None);
    };
    let normalized = read_document(&mut reader, object);
    let document: T = match serde_json::from_value(Value::Object(normalized)) {
        Ok(document) => document,
        Err(error) => {
            reader.error("", BlueprintError::InvalidJson(error.to_string()));
            return reader.finish(None);
        }
    };
    // A path already reported while reading is not reported twice.
    for (path, error) in errors(&document) {
        if !reader.problems.iter().any(|problem| problem.path == path) {
            reader.error(path, error);
        }
    }
    if !reader.problems.is_empty() {
        return reader.finish(None);
    }
    match blueprint::pin(document) {
        Ok(pinned) => reader.finish(Some(pinned)),
        Err(error) => {
            reader.error("", error);
            reader.finish(None)
        }
    }
}

// ---------------------------------------------------------------------------
// Telling the model

/// The most problems one repair prompt lists, so a reply that is wrong
/// everywhere still gets a prompt (and an audit entry) of bounded size.
pub const MAX_PROMPT_PROBLEMS: usize = 25;
/// The longest problem line, since messages quote what the model wrote.
pub const MAX_PROMPT_LINE_CHARS: usize = 300;

fn clip(line: &str) -> String {
    if line.chars().count() <= MAX_PROMPT_LINE_CHARS {
        line.to_owned()
    } else {
        let kept: String = line.chars().take(MAX_PROMPT_LINE_CHARS - 1).collect();
        format!("{kept}…")
    }
}

/// The re-ask: every problem at its path (up to [`MAX_PROMPT_PROBLEMS`]), the task keys when a dependency
/// went unmatched or looped, and what to send back.
pub fn repair_prompt(kind: Kind, problems: &[Note], task_keys: &[String]) -> String {
    let fence = kind.fence();
    let mut out = format!(
        "Bridge could not accept your {noun}. Fix every problem below, then send the complete {noun} again as one ```{fence} block holding one JSON object, with no other fenced blocks.\n\n",
        noun = kind.noun()
    );
    for problem in problems.iter().take(MAX_PROMPT_PROBLEMS) {
        let place = if problem.path.is_empty() { "the reply" } else { problem.path.as_str() };
        out.push_str(&clip(&format!("- {place}: {}", problem.message)));
        out.push('\n');
    }
    if problems.len() > MAX_PROMPT_PROBLEMS {
        out.push_str(&format!("- and {} more problems; fix the ones above, then check again.\n", problems.len() - MAX_PROMPT_PROBLEMS));
    }
    let names_keys = problems.iter().any(|problem| matches!(problem.code, "unknown_dependency" | "cyclic_dependencies" | "duplicate_key"));
    if names_keys && !task_keys.is_empty() {
        let shown: Vec<&str> = task_keys.iter().take(40).map(String::as_str).collect();
        let more = if task_keys.len() > shown.len() { format!(" and {} more", task_keys.len() - shown.len()) } else { String::new() };
        out.push_str(&format!("\nTask keys in your Blueprint: {}{more}. dependsOn must name these keys.\n", shown.join(", ")));
    }
    out
}

/// The MCP tool a model can check its reply with before sending it.
pub const CHECK_TOOL: &str = "factory_check_proposal";

/// One complete Blueprint, typed, so the example can't drift from the schema.
pub fn example_blueprint() -> Blueprint {
    let task = |key: &str, title: &str, description: &str, risk: RiskClass, depends_on: &[&str], acceptance: &[&str]| BlueprintTask {
        key: key.into(),
        title: title.into(),
        description: description.into(),
        repo: None,
        risk,
        depends_on: depends_on.iter().map(|key| (*key).to_owned()).collect(),
        acceptance: acceptance.iter().map(|line| (*line).to_owned()).collect(),
    };
    let mut docs = task("docs", "Document passkey sign-in", "Add a help page for adding and removing passkeys.", RiskClass::Low, &["ui"], &["The page explains how to add and remove a passkey"]);
    docs.repo = Some("acme/help-center".into());
    Blueprint {
        version: blueprint::DOCUMENT_VERSION,
        title: "Passkey sign-in".into(),
        goal: "Users can sign in with a passkey instead of a password.".into(),
        summary: "Store passkey credentials, add the WebAuthn endpoints, then the sign-in screen and its help page.".into(),
        acceptance_criteria: vec!["A user with a passkey signs in without typing a password".into()],
        out_of_scope: vec!["Removing password sign-in".into()],
        tasks: vec![
            task("schema", "Store passkey credentials", "Add a credentials table keyed by user.", RiskClass::High, &[], &["The migration applies and rolls back cleanly"]),
            task("api", "WebAuthn endpoints", "Registration and assertion endpoints.", RiskClass::High, &["schema"], &["A registered passkey signs in in the API tests"]),
            task("ui", "Sign-in screen", "Offer a passkey button on the sign-in screen.", RiskClass::Medium, &["api"], &["The button signs in with a passkey"]),
            docs,
        ],
    }
}

/// One complete prototype take, typed.
pub fn example_prototype() -> PrototypeTake {
    PrototypeTake {
        version: blueprint::DOCUMENT_VERSION,
        title: "Passkeys beside passwords".into(),
        summary: "Add passkeys as a second way to sign in and keep passwords working.".into(),
        approach: "Store WebAuthn credentials per user, add registration and sign-in endpoints, then a passkey button on the sign-in screen.".into(),
        tradeoffs: vec!["Two sign-in paths to maintain".into(), "Needs a browser with WebAuthn".into()],
        estimated_tasks: 4,
    }
}

fn pretty<T: Serialize>(document: &T) -> String {
    serde_json::to_string_pretty(document).unwrap_or_default()
}

/// What a model needs to write a valid reply: the fence, every field with
/// its type and limits, the rules, the check tool, and one complete example.
/// Generated from the constants and a typed example, so it can't drift.
pub fn proposal_instructions(kind: Kind) -> String {
    use bridge_protocol::messages::MAX_FACTORY_TITLE_CHARS as TITLE;
    use blueprint::{MAX_ITEM_CHARS as ITEM, MAX_KEY_CHARS as KEY, MAX_LIST_ITEMS as ITEMS, MAX_TASKS as TASKS, MAX_TEXT_CHARS as TEXT, DOCUMENT_VERSION as VERSION};
    let fence = kind.fence();
    let noun = kind.noun();
    let list = format!("list of text, optional; at most {ITEMS} items of up to {ITEM} characters, none empty");
    let fields = match kind {
        Kind::Blueprint => format!(
            "\
Fields of the object (use these exact camelCase names):
- version (number, required): {VERSION}.
- title (text, required): the plan's name, up to {TITLE} characters.
- goal (text, required): the outcome when every task is done, up to {TEXT} characters.
- summary (text, required): how the tasks reach the goal, up to {TEXT} characters.
- acceptanceCriteria ({list}): how a reviewer knows the goal is met.
- outOfScope ({list}): what this plan deliberately leaves out.
- tasks (list of task objects, required): 1 to {TASKS} tasks, each one reviewable change.

Fields of each task:
- key (text, required): 1 to {KEY} characters of a-z, 0-9, _ and -, starting with a letter or digit, unique in the Blueprint. Example: \"api-auth\".
- title (text, required): up to {TITLE} characters.
- description (text, optional): what to change and where, up to {TEXT} characters.
- repo (text, optional): \"owner/name\", only when the task belongs to another repository than the run's project. Leave it out otherwise.
- risk (text, required): exactly one of \"low\", \"medium\", \"high\", \"critical\".
  low: docs, tests, copy or isolated code. medium: ordinary feature code.
  high: auth, billing, payments, data migrations, security, shared infrastructure, CI.
  critical: irreversible changes, production data or money movement.
  When unsure, choose the higher one.
- dependsOn (list of task keys, optional): the keys of tasks in this Blueprint that must be done first. Never the task's own key, never a cycle.
- acceptance ({list}): how a reviewer knows this task is done.
"
        ),
        Kind::Prototype => format!(
            "\
Fields of the object (use these exact camelCase names):
- version (number, required): {VERSION}.
- title (text, required): the approach's name, up to {TITLE} characters.
- summary (text, required): what the result is, up to {TEXT} characters.
- approach (text, required): how you would build it, up to {TEXT} characters.
- tradeoffs ({list}): what this approach costs or risks.
- estimatedTasks (whole number, required): how many tasks a Blueprint for it would have, 1 to {TASKS}.
"
        ),
    };
    let example = match kind {
        Kind::Blueprint => pretty(&example_blueprint()),
        Kind::Prototype => pretty(&example_prototype()),
    };
    format!(
        "\
Write your {noun} as one fenced block labelled {fence} holding one JSON object. \
Put any explanation outside the block, and send no other fenced block.

{fields}
Rules:
- Strict JSON inside the block: double quotes, no comments, no trailing commas.
- No other fields. Approval, autonomy tiers, merging and permissions are not part of a {noun}: Bridge decides them, and unknown fields are dropped.
- Every required field is present and not empty.
- If you have the {CHECK_TOOL} tool, call it with kind \"{tool_kind}\" and your whole reply before you send it. Fix every problem it lists and check again until it says the {noun} is valid.

Example of a complete reply block:

```{fence}
{example}
```
",
        tool_kind = match kind {
            Kind::Blueprint => "blueprint",
            Kind::Prototype => "prototype",
        }
    )
}

#[cfg(test)]
#[path = "proposal_tests.rs"]
mod tests;
