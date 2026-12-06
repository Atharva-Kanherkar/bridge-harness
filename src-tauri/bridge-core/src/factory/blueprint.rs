//! What agents propose: prototype takes and Blueprints.
//!
//! An agent's reply crosses into the Factory as one fenced JSON block whose
//! info string names [`PROTOTYPE_FENCE`] or [`BLUEPRINT_FENCE`]. Prose around
//! the block is ignored. [`super::proposal`] reads the block forgivingly and
//! reports what it repaired; this module holds the typed documents, which
//! refuse unknown fields at every level, and their validation: task keys,
//! the dependency graph (closed and acyclic), sizes. A document that passes
//! is re-serialized as canonical JSON and pinned by its SHA-256, so the hash
//! does not depend on the agent's key order, whitespace or spelling.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use bridge_protocol::messages::MAX_FACTORY_TITLE_CHARS;
use serde::{de::DeserializeOwned, Deserialize, Serialize};

use super::canonical::{canonical_json_of, sha256_hex};
use super::machine::RiskClass;

pub const PROTOTYPE_FENCE: &str = "bridge-factory-prototype";
pub const BLUEPRINT_FENCE: &str = "bridge-factory-blueprint";
/// The only document version this build understands.
pub const DOCUMENT_VERSION: u32 = 1;
/// The largest block body, in bytes, before any JSON parsing.
pub const MAX_BLOCK_BYTES: usize = 256 * 1024;
pub const MAX_TASKS: usize = 200;
pub const MAX_KEY_CHARS: usize = 64;
pub const MAX_TEXT_CHARS: usize = 8000;
pub const MAX_LIST_ITEMS: usize = 50;
pub const MAX_ITEM_CHARS: usize = 1000;
pub const MAX_REPO_CHARS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrototypeTake {
    pub version: u32,
    pub title: String,
    pub summary: String,
    pub approach: String,
    #[serde(default)]
    pub tradeoffs: Vec<String>,
    pub estimated_tasks: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Blueprint {
    pub version: u32,
    pub title: String,
    pub goal: String,
    pub summary: String,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub out_of_scope: Vec<String>,
    pub tasks: Vec<BlueprintTask>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlueprintTask {
    pub key: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    /// `owner/name` when the task belongs to a repository other than the
    /// run's project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    pub risk: RiskClass,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub acceptance: Vec<String>,
}

/// A validated document with its canonical form and pin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pinned<T> {
    pub document: T,
    pub canonical_json: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum BlueprintError {
    #[error("The reply has no ```{fence} block.")]
    MissingBlock { fence: &'static str },
    #[error("The reply has {count} ```{fence} blocks; send exactly one.")]
    AmbiguousBlock { fence: &'static str, count: usize },
    #[error("A ```{fence} block is never closed.")]
    UnclosedBlock { fence: &'static str },
    #[error("The block is {bytes} bytes; the limit is {MAX_BLOCK_BYTES}.")]
    TooLarge { bytes: usize },
    #[error("The block has a field Bridge does not know: {0}")]
    UnknownField(String),
    #[error("The block is not valid: {0}")]
    InvalidJson(String),
    #[error("Version {version} is not supported; use {DOCUMENT_VERSION}.")]
    UnsupportedVersion { version: u32 },
    #[error("{field} is empty.")]
    EmptyText { field: String },
    #[error("{field} is longer than {max} characters.")]
    TextTooLong { field: String, max: usize },
    #[error("{field} has more than {max} items.")]
    TooManyItems { field: String, max: usize },
    #[error("A Blueprint needs at least one task.")]
    NoTasks,
    #[error("A Blueprint has at most {MAX_TASKS} tasks; this one has {count}.")]
    TooManyTasks { count: usize },
    #[error("Task key {key:?} must be 1 to 64 of a-z, 0-9, _ and -, starting with a letter or digit.")]
    InvalidKey { key: String },
    #[error("Task key {key:?} is used twice.")]
    DuplicateKey { key: String },
    #[error("Task {task:?} depends on {dependency:?}, which is not a task.")]
    UnknownDependency { task: String, dependency: String },
    #[error("Task {key:?} depends on itself.")]
    SelfDependency { key: String },
    #[error("Task {task:?} lists {dependency:?} twice.")]
    DuplicateDependency { task: String, dependency: String },
    #[error("Tasks depend on each other in a cycle: {}.", cycle_text(.cycle))]
    CyclicDependencies { cycle: Vec<String> },
    #[error("Task {task:?} names repository {repo:?}; use owner/name.")]
    InvalidRepo { task: String, repo: String },
    #[error("estimatedTasks is {count}; the most a Blueprint may have is {MAX_TASKS}.")]
    TooManyEstimatedTasks { count: u32 },
    /// A refusal from reading a reply, with its own code and message.
    #[error("{message}")]
    Refused { code: &'static str, message: String },
}

fn cycle_text(cycle: &[String]) -> String {
    let mut keys = cycle.to_vec();
    if let Some(first) = cycle.first() {
        keys.push(first.clone());
    }
    keys.join(" -> ")
}

impl BlueprintError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::MissingBlock { .. } => "missing_block",
            Self::AmbiguousBlock { .. } => "ambiguous_block",
            Self::UnclosedBlock { .. } => "unclosed_block",
            Self::TooLarge { .. } => "too_large",
            Self::UnknownField(_) => "unknown_field",
            Self::InvalidJson(_) => "invalid_json",
            Self::UnsupportedVersion { .. } => "unsupported_version",
            Self::EmptyText { .. } => "empty_text",
            Self::TextTooLong { .. } => "text_too_long",
            Self::TooManyItems { .. } => "too_many_items",
            Self::NoTasks => "no_tasks",
            Self::TooManyTasks { .. } => "too_many_tasks",
            Self::InvalidKey { .. } => "invalid_key",
            Self::DuplicateKey { .. } => "duplicate_key",
            Self::UnknownDependency { .. } => "unknown_dependency",
            Self::SelfDependency { .. } => "self_dependency",
            Self::DuplicateDependency { .. } => "duplicate_dependency",
            Self::CyclicDependencies { .. } => "cyclic_dependencies",
            Self::InvalidRepo { .. } => "invalid_repo",
            Self::TooManyEstimatedTasks { .. } => "too_many_estimated_tasks",
            Self::Refused { code, .. } => code,
        }
    }
}

impl From<BlueprintError> for crate::BridgeError {
    fn from(error: BlueprintError) -> Self {
        crate::BridgeError::Invalid(error.to_string())
    }
}

/// The body of the one block in `text` whose info string is exactly `fence`.
///
/// Strict on purpose: lessons and verifier verdicts read through this, and a
/// second or half-closed block there is refused, not guessed at. Proposals use
/// the forgiving [`super::proposal::locate_block`] instead.
pub fn extract_block<'a>(text: &'a str, fence: &'static str) -> Result<&'a str, BlueprintError> {
    let mut found: Vec<&str> = Vec::new();
    let mut offset = 0usize;
    let mut open: Option<(char, usize, bool, usize)> = None; // marker, run length, ours, body start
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
                open = Some((marker, run, rest.trim() == fence, offset));
            }
            Some((open_marker, open_run, ours, body_start)) => {
                if marker == open_marker && run >= open_run && rest.trim().is_empty() {
                    if ours {
                        found.push(&text[body_start..line_start]);
                    }
                    open = None;
                }
            }
        }
    }
    if let Some((_, _, true, _)) = open {
        return Err(BlueprintError::UnclosedBlock { fence });
    }
    match found.len() {
        0 => Err(BlueprintError::MissingBlock { fence }),
        1 => Ok(found[0]),
        count => Err(BlueprintError::AmbiguousBlock { fence, count }),
    }
}

fn parse_json<T: DeserializeOwned>(body: &str) -> Result<T, BlueprintError> {
    if body.len() > MAX_BLOCK_BYTES {
        return Err(BlueprintError::TooLarge { bytes: body.len() });
    }
    serde_json::from_str(body).map_err(|error| {
        let message = error.to_string();
        if message.starts_with("unknown field") {
            BlueprintError::UnknownField(message)
        } else {
            BlueprintError::InvalidJson(message)
        }
    })
}

/// Problems found while validating, each at its JSON path.
pub type Problems = Vec<(String, BlueprintError)>;

/// `label` names the field in the message (`tasks.api.title`); `path` places
/// it in the document (`tasks[0].title`).
fn check_text(problems: &mut Problems, path: &str, label: &str, value: &str, required: bool, max: usize) {
    if required && value.trim().is_empty() {
        problems.push((path.into(), BlueprintError::EmptyText { field: label.into() }));
    } else if value.chars().count() > max {
        problems.push((path.into(), BlueprintError::TextTooLong { field: label.into(), max }));
    }
}

fn check_list(problems: &mut Problems, path: &str, label: &str, items: &[String]) {
    if items.len() > MAX_LIST_ITEMS {
        problems.push((path.into(), BlueprintError::TooManyItems { field: label.into(), max: MAX_LIST_ITEMS }));
    }
    for (index, item) in items.iter().enumerate() {
        check_text(problems, &format!("{path}[{index}]"), &format!("{label}[{index}]"), item, true, MAX_ITEM_CHARS);
    }
}

fn check_version(problems: &mut Problems, version: u32) {
    if version != DOCUMENT_VERSION {
        problems.push(("version".into(), BlueprintError::UnsupportedVersion { version }));
    }
}

/// True for 1 to 64 characters of `[a-z0-9_-]`, starting with `[a-z0-9]`.
pub fn is_valid_key(key: &str) -> bool {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    key.len() <= MAX_KEY_CHARS
        && (first.is_ascii_lowercase() || first.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// `owner/name`. Each part starts with a letter or digit, so a value can never
/// read as a command-line flag, and the name never ends in `.git`.
pub fn is_valid_repo(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let valid_part = |part: Option<&str>| {
        part.is_some_and(|part| {
            part.starts_with(|c: char| c.is_ascii_alphanumeric())
                && part.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
                && !part.to_ascii_lowercase().ends_with(".git")
        })
    };
    repo.len() <= MAX_REPO_CHARS && valid_part(parts.next()) && valid_part(parts.next()) && parts.next().is_none()
}

/// Every problem with a prototype take, each at its JSON path.
pub fn prototype_errors(take: &PrototypeTake) -> Problems {
    let mut problems = Vec::new();
    check_version(&mut problems, take.version);
    check_text(&mut problems, "title", "title", &take.title, true, MAX_FACTORY_TITLE_CHARS);
    check_text(&mut problems, "summary", "summary", &take.summary, true, MAX_TEXT_CHARS);
    check_text(&mut problems, "approach", "approach", &take.approach, true, MAX_TEXT_CHARS);
    check_list(&mut problems, "tradeoffs", "tradeoffs", &take.tradeoffs);
    if take.estimated_tasks as usize > MAX_TASKS {
        problems.push(("estimatedTasks".into(), BlueprintError::TooManyEstimatedTasks { count: take.estimated_tasks }));
    }
    problems
}

pub fn validate_prototype(take: &PrototypeTake) -> Result<(), BlueprintError> {
    prototype_errors(take).into_iter().next().map_or(Ok(()), |(_, error)| Err(error))
}

/// Every problem with a Blueprint, each at its JSON path. The cycle check
/// runs only once every key and dependency is sound.
pub fn blueprint_errors(blueprint: &Blueprint) -> Problems {
    let mut problems = Vec::new();
    check_version(&mut problems, blueprint.version);
    check_text(&mut problems, "title", "title", &blueprint.title, true, MAX_FACTORY_TITLE_CHARS);
    check_text(&mut problems, "goal", "goal", &blueprint.goal, true, MAX_TEXT_CHARS);
    check_text(&mut problems, "summary", "summary", &blueprint.summary, true, MAX_TEXT_CHARS);
    check_list(&mut problems, "acceptanceCriteria", "acceptanceCriteria", &blueprint.acceptance_criteria);
    check_list(&mut problems, "outOfScope", "outOfScope", &blueprint.out_of_scope);
    if blueprint.tasks.is_empty() {
        problems.push(("tasks".into(), BlueprintError::NoTasks));
    }
    if blueprint.tasks.len() > MAX_TASKS {
        problems.push(("tasks".into(), BlueprintError::TooManyTasks { count: blueprint.tasks.len() }));
    }
    let mut graph_sound = true;
    let mut keys = BTreeSet::new();
    for (index, task) in blueprint.tasks.iter().enumerate() {
        if !is_valid_key(&task.key) {
            graph_sound = false;
            problems.push((format!("tasks[{index}].key"), BlueprintError::InvalidKey { key: task.key.clone() }));
        } else if !keys.insert(task.key.as_str()) {
            graph_sound = false;
            problems.push((format!("tasks[{index}].key"), BlueprintError::DuplicateKey { key: task.key.clone() }));
        }
    }
    for (index, task) in blueprint.tasks.iter().enumerate() {
        let path = format!("tasks[{index}]");
        let label = format!("tasks.{}", task.key);
        check_text(&mut problems, &format!("{path}.title"), &format!("{label}.title"), &task.title, true, MAX_FACTORY_TITLE_CHARS);
        check_text(&mut problems, &format!("{path}.description"), &format!("{label}.description"), &task.description, false, MAX_TEXT_CHARS);
        check_list(&mut problems, &format!("{path}.acceptance"), &format!("{label}.acceptance"), &task.acceptance);
        if let Some(repo) = &task.repo {
            if !is_valid_repo(repo) {
                problems.push((format!("{path}.repo"), BlueprintError::InvalidRepo { task: task.key.clone(), repo: repo.clone() }));
            }
        }
        let mut seen = BTreeSet::new();
        for (position, dependency) in task.depends_on.iter().enumerate() {
            let at = format!("{path}.dependsOn[{position}]");
            let error = if dependency == &task.key {
                BlueprintError::SelfDependency { key: task.key.clone() }
            } else if !keys.contains(dependency.as_str()) {
                BlueprintError::UnknownDependency { task: task.key.clone(), dependency: dependency.clone() }
            } else if !seen.insert(dependency.as_str()) {
                BlueprintError::DuplicateDependency { task: task.key.clone(), dependency: dependency.clone() }
            } else {
                continue;
            };
            graph_sound = false;
            problems.push((at, error));
        }
    }
    if graph_sound {
        if let Some(cycle) = find_cycle(&blueprint.tasks) {
            problems.push(("tasks".into(), BlueprintError::CyclicDependencies { cycle }));
        }
    }
    problems
}

pub fn validate_blueprint(blueprint: &Blueprint) -> Result<(), BlueprintError> {
    blueprint_errors(blueprint).into_iter().next().map_or(Ok(()), |(_, error)| Err(error))
}

/// A dependency cycle among `tasks`, if any, as the keys on it starting from
/// the smallest. Dependencies must already be known keys.
pub fn find_cycle(tasks: &[BlueprintTask]) -> Option<Vec<String>> {
    // Kahn's algorithm: whatever never reaches in-degree zero is on or behind
    // a cycle.
    let mut remaining: BTreeMap<&str, usize> = tasks.iter().map(|task| (task.key.as_str(), task.depends_on.len())).collect();
    let mut dependents: HashMap<&str, Vec<&str>> = HashMap::new();
    for task in tasks {
        for dependency in &task.depends_on {
            dependents.entry(dependency.as_str()).or_default().push(task.key.as_str());
        }
    }
    let mut ready: Vec<&str> = remaining.iter().filter(|(_, degree)| **degree == 0).map(|(key, _)| *key).collect();
    while let Some(key) = ready.pop() {
        remaining.remove(key);
        for dependent in dependents.get(key).into_iter().flatten() {
            if let Some(degree) = remaining.get_mut(dependent) {
                *degree -= 1;
                if *degree == 0 {
                    ready.push(dependent);
                }
            }
        }
    }
    if remaining.is_empty() {
        return None;
    }
    // Walk dependencies from the smallest stuck key until a key repeats.
    // Every stuck key has a stuck dependency, so the walk cannot escape.
    let by_key: HashMap<&str, &BlueprintTask> = tasks.iter().map(|task| (task.key.as_str(), task)).collect();
    let start = *remaining.keys().next()?;
    let mut path: Vec<&str> = vec![start];
    let mut position: HashMap<&str, usize> = HashMap::from([(start, 0)]);
    loop {
        let current = *path.last()?;
        let next = by_key.get(current)?.depends_on.iter().map(String::as_str).filter(|key| remaining.contains_key(key)).min()?;
        if let Some(&at) = position.get(next) {
            let mut cycle: Vec<String> = path[at..].iter().map(|key| (*key).to_owned()).collect();
            let smallest = cycle.iter().enumerate().min_by(|a, b| a.1.cmp(b.1)).map_or(0, |(index, _)| index);
            cycle.rotate_left(smallest);
            return Some(cycle);
        }
        position.insert(next, path.len());
        path.push(next);
    }
}

pub(super) fn pin<T: Serialize>(document: T) -> Result<Pinned<T>, BlueprintError> {
    let canonical_json = canonical_json_of(&document).map_err(|error| BlueprintError::InvalidJson(error.to_string()))?;
    let sha256 = sha256_hex(canonical_json.as_bytes());
    Ok(Pinned { document, canonical_json, sha256 })
}

/// Parse and validate a prototype take's JSON (no fence).
pub fn prototype_from_json(json: &str) -> Result<Pinned<PrototypeTake>, BlueprintError> {
    let take: PrototypeTake = parse_json(json)?;
    validate_prototype(&take)?;
    pin(take)
}

/// Parse and validate a Blueprint's JSON (no fence).
pub fn blueprint_from_json(json: &str) -> Result<Pinned<Blueprint>, BlueprintError> {
    let blueprint: Blueprint = parse_json(json)?;
    validate_blueprint(&blueprint)?;
    pin(blueprint)
}

/// The prototype take in an agent's reply, read forgivingly; the first
/// problem when it has any. [`super::proposal::check_prototype`] has them all.
pub fn parse_prototype(reply: &str) -> Result<Pinned<PrototypeTake>, BlueprintError> {
    super::proposal::check_prototype(reply).into_result()
}

/// The Blueprint in an agent's reply, read forgivingly; the first problem
/// when it has any. [`super::proposal::check_blueprint`] has them all.
pub fn parse_blueprint(reply: &str) -> Result<Pinned<Blueprint>, BlueprintError> {
    super::proposal::check_blueprint(reply).into_result()
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Text for a table cell: one line, pipes escaped.
fn cell(text: &str) -> String {
    one_line(text).replace('|', "\\|")
}

/// Text for a heading: one line, and a trailing `#` kept rather than read as
/// the heading's closing sequence.
fn heading(text: &str) -> String {
    let line = one_line(text);
    match line.strip_suffix('#') {
        Some(rest) => format!("{rest}\\#"),
        None => line,
    }
}

/// A line that Markdown would read as page structure rather than text: a
/// heading, a rule, a setext underline, a fence, a quote, HTML or a table row.
fn is_structural(line: &str) -> bool {
    let trimmed = line.trim_start();
    let rule = trimmed.chars().filter(|c| !c.is_whitespace()).count() >= 3
        && (trimmed.chars().all(|c| c == '-' || c.is_whitespace())
            || trimmed.chars().all(|c| c == '*' || c.is_whitespace())
            || trimmed.chars().all(|c| c == '_' || c.is_whitespace())
            || trimmed.chars().all(|c| c == '=' || c.is_whitespace()));
    rule || ["#", "```", "~~~", ">", "<", "|"].iter().any(|marker| trimmed.starts_with(marker))
}

/// Agent-written prose as plain paragraphs: lines that would add headings,
/// rules, fences or HTML are escaped, so the prose cannot pass itself off as
/// the page's own sections or its SHA-256 footer.
fn prose(text: &str) -> String {
    text.trim()
        .lines()
        .map(|line| if is_structural(line) { format!("\\{}", line.trim_start()) } else { line.to_owned() })
        .collect::<Vec<_>>()
        .join("\n")
}

fn bullets(out: &mut String, items: &[String]) {
    for item in items {
        let item = one_line(item);
        out.push_str(if is_structural(&item) { "- \\" } else { "- " });
        out.push_str(&item);
        out.push('\n');
    }
}

/// The Blueprint as a Notes page.
pub fn blueprint_markdown(pinned: &Pinned<Blueprint>) -> String {
    let blueprint = &pinned.document;
    let mut out = format!("# {}\n\n**Goal.** {}\n\n{}\n", heading(&blueprint.title), one_line(&blueprint.goal), prose(&blueprint.summary));
    if !blueprint.acceptance_criteria.is_empty() {
        out.push_str("\n## Acceptance criteria\n\n");
        bullets(&mut out, &blueprint.acceptance_criteria);
    }
    if !blueprint.out_of_scope.is_empty() {
        out.push_str("\n## Out of scope\n\n");
        bullets(&mut out, &blueprint.out_of_scope);
    }
    out.push_str("\n## Tasks\n\n| Key | Task | Risk | Depends on | Repository |\n|---|---|---|---|---|\n");
    for task in &blueprint.tasks {
        let depends = if task.depends_on.is_empty() {
            "none".to_owned()
        } else {
            task.depends_on.iter().map(|key| format!("`{key}`")).collect::<Vec<_>>().join(", ")
        };
        out.push_str(&format!(
            "| `{}` | {} | {} | {} | {} |\n",
            task.key,
            cell(&task.title),
            task.risk,
            depends,
            task.repo.as_deref().map_or_else(|| "this project".to_owned(), cell)
        ));
    }
    for task in &blueprint.tasks {
        out.push_str(&format!("\n### `{}` {}\n\n", task.key, heading(&task.title)));
        if !task.description.trim().is_empty() {
            out.push_str(&prose(&task.description));
            out.push_str("\n\n");
        }
        bullets(&mut out, &task.acceptance);
    }
    out.push_str(&format!("\n---\n\nBlueprint SHA-256: `{}`\n", pinned.sha256));
    out
}

/// A prototype take as a Notes page.
pub fn prototype_markdown(pinned: &Pinned<PrototypeTake>) -> String {
    let take = &pinned.document;
    let mut out = format!(
        "# Prototype take: {}\n\n{}\n\n## Approach\n\n{}\n",
        heading(&take.title),
        prose(&take.summary),
        prose(&take.approach)
    );
    if !take.tradeoffs.is_empty() {
        out.push_str("\n## Tradeoffs\n\n");
        bullets(&mut out, &take.tradeoffs);
    }
    out.push_str(&format!("\nEstimated tasks: {}\n\n---\n\nSHA-256: `{}`\n", take.estimated_tasks, pinned.sha256));
    out
}

#[cfg(test)]
#[path = "blueprint_tests.rs"]
mod tests;
