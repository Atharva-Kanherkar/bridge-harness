//! A page frozen for publishing: the canonical bundle a version is (A2,
//! `docs/artifacts.md`). Built here from `notes.db` alone, so a headless
//! `bridged` agent publishes the same bytes the app does.
//!
//! The bundle is canonical JSON (keys sorted at every level, no whitespace)
//! of `{schema: 1, title, markdown, features, databases, apps, images}`, so
//! the same page always hashes the same. Nothing time- or author-dependent
//! goes in; those live on the version record. A page whose HTML blocks keep
//! `shared` state (A9) also carries `sharedSnapshot`, that state as it was at
//! publish, for readers of the public link, who never reach the page's room.
//!
//! What is left out on the way: links to other pages become their plain
//! text (or a `bridge://a/<id>` link when the target is itself published by
//! the same owner), a chat embed keeps only its text, an embedded database
//! keeps only its view's visible columns and matching rows (at most
//! [`MAX_ROWS`] and [`MAX_DATABASE_BYTES`]), and relation cells, which name
//! other pages, are dropped. The project and chats a page is linked to
//! locally never were in its Markdown.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::doc::PropertyType;
use super::query::QuerySpec;
use super::service::NotesService;
use crate::BridgeError;

pub const SCHEMA: u64 = 1;
/// A bundle larger than this is refused before anything is uploaded.
pub const MAX_BUNDLE_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_ROWS: usize = 1000;
pub const MAX_DATABASE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TITLE_CHARS: usize = 120;
pub const MAX_SUMMARY_CHARS: usize = 200;
/// A `sharedSnapshot` larger than this is left out; public readers then see
/// empty `shared` state (`STORAGE_LIMITS.snapshotBytes` in the cloud).
pub const MAX_SHARED_SNAPSHOT_BYTES: usize = 2 * 1024 * 1024;

/// Each HTML block's `shared` state: `{ blockId: { key: value } }`.
pub type SharedState = BTreeMap<String, BTreeMap<String, String>>;

/// One image the bundle shows, with its bytes for upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleImage {
    pub short_hash: String,
    pub sha256: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

/// A built bundle and what publishing it needs.
#[derive(Debug, Clone)]
pub struct Bundle {
    pub bytes: Vec<u8>,
    pub sha256: String,
    pub title: String,
    pub summary: String,
    pub images: Vec<BundleImage>,
    /// Embedded databases cut at the row or size limit, by title.
    pub truncated: Vec<String>,
}

/// Build the bundle for `page_id`. `published_link` answers the artifact id
/// of another page when a link to it may stay a link.
pub fn build(notes: &NotesService, page_id: &str, published_link: &dyn Fn(&str) -> Option<String>) -> Result<Bundle, BridgeError> {
    build_with_shared(notes, page_id, published_link, None, None)
}

/// What a page's app block publishes as: its `PublishedAppBlock` JSON, or
/// `None` to leave it out (the author no longer has the app).
pub type PublishApp<'a> = &'a dyn Fn(&AppFence) -> Option<Value>;

/// [`build`] with the page's blocks' `shared` state from its room, kept
/// only for blocks the page still has, and its app blocks as `apps` names
/// them.
pub fn build_with_shared(
    notes: &NotesService,
    page_id: &str,
    published_link: &dyn Fn(&str) -> Option<String>,
    shared: Option<&SharedState>,
    apps: Option<PublishApp<'_>>,
) -> Result<Bundle, BridgeError> {
    let page = notes.read(page_id)?;
    let title = plain_title(&scrub_words(page.note.title.as_deref().unwrap_or_default()));
    let (markdown, embeds) = scrub(&page.markdown, published_link);
    let mut databases = Vec::new();
    let mut truncated = Vec::new();
    for (index, embed) in embeds.iter().enumerate() {
        let (mut database, cut) = database_view(notes, &format!("db-{}", index + 1), embed)?;
        // Cells, row titles, column names and the title are page text too.
        scrub_strings(&mut database);
        if cut {
            truncated.push(embed.title.clone());
        }
        databases.push(database);
    }
    let mut images = Vec::new();
    for (short_hash, ext) in crate::cloud_sync::notes::asset_refs(&markdown) {
        let Some((mime, bytes)) = notes.asset_bytes(&format!("assets/{short_hash}.{ext}"))? else { continue };
        let sha256 = format!("{:x}", Sha256::digest(&bytes));
        images.push(BundleImage { short_hash, sha256, mime, bytes });
    }
    images.sort_by(|a, b| a.sha256.cmp(&b.sha256));
    images.dedup_by(|a, b| a.sha256 == b.sha256);
    let image_values: Vec<Value> = images
        .iter()
        .map(|image| {
            let (width, height) = dimensions(&image.bytes).map_or((Value::Null, Value::Null), |(w, h)| (json!(w), json!(h)));
            json!({"shortHash": image.short_hash, "sha256": image.sha256, "mime": image.mime, "sizeBytes": image.bytes.len(), "width": width, "height": height})
        })
        .collect();
    let mut bundle = json!({
        "schema": SCHEMA,
        "title": title,
        "markdown": markdown,
        "features": features(&markdown, !databases.is_empty()),
        "databases": databases,
        "apps": apps.map_or_else(Vec::new, |publish| app_fences(&markdown).iter().filter_map(publish).collect::<Vec<_>>()),
        "images": image_values,
    });
    if let Some(snapshot) = shared.and_then(|state| shared_snapshot(&markdown, state)) {
        bundle["sharedSnapshot"] = snapshot;
    }
    let bytes = canonical(&bundle).into_bytes();
    fits(bytes.len())?;
    let summary = summary(&markdown);
    Ok(Bundle { sha256: format!("{:x}", Sha256::digest(&bytes)), bytes, title, summary, images, truncated })
}

/// Images an export may carry, in total: the HTML file's own limit.
pub const MAX_EXPORT_IMAGE_BYTES: usize = 50 * 1024 * 1024;

/// The page as files would show it (A10): built exactly as a publish builds
/// it, with no shared state and no app connections, and never uploaded.
pub fn export(notes: &NotesService, page_id: &str, published_link: &dyn Fn(&str) -> Option<String>) -> Result<bridge_protocol::messages::NotePageExport, BridgeError> {
    export_within(notes, page_id, published_link, MAX_EXPORT_IMAGE_BYTES)
}

fn export_within(notes: &NotesService, page_id: &str, published_link: &dyn Fn(&str) -> Option<String>, image_limit: usize) -> Result<bridge_protocol::messages::NotePageExport, BridgeError> {
    use base64::Engine;
    let bundle = build(notes, page_id, published_link).map_err(|error| match error {
        // `fits` speaks of publishing; the same limit holds here.
        BridgeError::Invalid(message) => BridgeError::Invalid(message.replacen("too large to publish", "too large to export", 1)),
        other => other,
    })?;
    let total: usize = bundle.images.iter().map(|image| image.bytes.len()).sum();
    if total > image_limit {
        return Err(BridgeError::Invalid(format!(
            "This page's images are too large to export ({} MB; the limit is {} MB).",
            total.div_ceil(1024 * 1024),
            image_limit.div_ceil(1024 * 1024)
        )));
    }
    let value: Value = serde_json::from_slice(&bundle.bytes).map_err(|error| BridgeError::Invalid(format!("Bridge could not read the export it built: {error}")))?;
    Ok(bridge_protocol::messages::NotePageExport {
        title: bundle.title,
        markdown: crate::cloud_sync::shared::with_tables(&value),
        images: bundle
            .images
            .into_iter()
            .map(|image| bridge_protocol::messages::NoteExportImage {
                short_hash: image.short_hash,
                mime: image.mime,
                data: base64::engine::general_purpose::STANDARD.encode(image.bytes),
            })
            .collect(),
    })
}

/// Refuse a bundle over [`MAX_BUNDLE_BYTES`] before anything is uploaded.
pub fn fits(size: usize) -> Result<(), BridgeError> {
    if size <= MAX_BUNDLE_BYTES {
        return Ok(());
    }
    Err(BridgeError::Invalid(format!(
        "This page is too large to publish ({} MB; the limit is {} MB). Move some drawings or tables to their own pages.",
        size.div_ceil(1024 * 1024),
        MAX_BUNDLE_BYTES / (1024 * 1024)
    )))
}

// ---------------------------------------------------------------- HTML blocks (A9)

fn fence_open() -> &'static Regex {
    static FENCE: OnceLock<Regex> = OnceLock::new();
    regex(&FENCE, r"^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)(.*)$")
}

pub(crate) fn valid_block_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// What kind of interactive block a fence is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockKind {
    Html,
    App,
}

impl BlockKind {
    fn prefix(self) -> &'static str {
        match self {
            Self::Html => "html-",
            Self::App => "app-",
        }
    }
}

/// One interactive block of a page: its kind, id and fenced body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageBlock {
    pub kind: BlockKind,
    pub id: String,
    pub body: String,
}

/// The page's interactive blocks in page order, by the rule
/// `src/artifactBundle.ts` uses (`blockIdFor`): a fence whose info string's
/// first word is `html` or `app` is a block; its id is its `id=<id>` word when
/// that is a valid id, starts with neither `html-` nor `app-` and no earlier
/// block of either kind took it, and otherwise `html-<n>` or `app-<n>`, its
/// 1-based position among the page's fences of that kind. Fenced code is
/// never looked inside. `testing/fixtures/html-block-ids.json` pins both.
pub fn page_blocks(markdown: &str) -> Vec<PageBlock> {
    let normalized = markdown.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut blocks = Vec::new();
    let mut used = BTreeSet::new();
    let (mut html, mut app) = (0usize, 0usize);
    for Fence { lang, info, body } in fences(&lines) {
        let first_word = info.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
        let kind = match (lang.as_str(), first_word.as_str()) {
            ("html", "html") => BlockKind::Html,
            ("app", "app") => BlockKind::App,
            _ => continue,
        };
        let position = match kind {
            BlockKind::Html => {
                html += 1;
                html
            }
            BlockKind::App => {
                app += 1;
                app
            }
        };
        let explicit = info.split_whitespace().skip(1).find_map(|word| word.strip_prefix("id="));
        let id = match explicit {
            Some(id) if valid_block_id(id) && !id.starts_with("html-") && !id.starts_with("app-") && !used.contains(id) => id.to_owned(),
            _ => format!("{}{position}", kind.prefix()),
        };
        used.insert(id.clone());
        blocks.push(PageBlock { kind, id, body: lines[body].join("\n") });
    }
    blocks
}

/// A fenced block: the first word of its info string in small letters, the
/// whole of it, and the lines between the fences.
struct Fence {
    lang: String,
    info: String,
    body: std::ops::Range<usize>,
}

fn fences(lines: &[&str]) -> Vec<Fence> {
    let mut found = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let Some(open) = fence_open().captures(lines[index]) else {
            index += 1;
            continue;
        };
        let marker = &open[1];
        let close_char = if marker.starts_with('`') { '`' } else { '~' };
        let closes = |line: &str| {
            let trimmed = line.strip_prefix("   ").or_else(|| line.strip_prefix("  ")).or_else(|| line.strip_prefix(' ')).unwrap_or(line);
            let run = trimmed.chars().take_while(|char| *char == close_char).count();
            run >= marker.len() && trimmed[run..].trim().is_empty()
        };
        let mut end = index + 1;
        while end < lines.len() && !closes(lines[end]) {
            end += 1;
        }
        found.push(Fence { lang: open[2].to_ascii_lowercase(), info: format!("{}{}", &open[2], &open[3]), body: index + 1..end });
        index = end + 1;
    }
    found
}

/// `markdown` as far as it may name images: of a shared theme only its picture
/// counts. The rest of one is somebody's text, and its CSS may name anything.
pub(crate) fn naming_images(markdown: &str) -> std::borrow::Cow<'_, str> {
    if !markdown.to_ascii_lowercase().contains(crate::themes::share::FENCE) {
        return markdown.into();
    }
    let normalized = markdown.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut kept = Vec::new();
    let mut from = 0;
    for Fence { body, .. } in fences(&lines).into_iter().filter(|fence| fence.lang == crate::themes::share::FENCE) {
        kept.extend(lines[from..body.start].iter().map(|line| (*line).to_owned()));
        kept.extend(crate::themes::share::picture_in(&lines[body.clone()].join("\n")));
        from = body.end;
    }
    kept.extend(lines[from..].iter().map(|line| (*line).to_owned()));
    kept.join("\n").into()
}

/// The page's HTML blocks' ids in page order (see [`page_blocks`]).
pub fn html_block_ids(markdown: &str) -> Vec<String> {
    page_blocks(markdown).into_iter().filter(|block| block.kind == BlockKind::Html).map(|block| block.id).collect()
}

/// A personal-app block: which app, and whether the author chose to publish
/// the reads it showed. The fence body is exactly `{"app": "<id>"}` or
/// `{"app": "<id>", "snapshot": true|false}`; anything else is plain code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppFence {
    pub block_id: String,
    pub app_id: String,
    pub snapshot: bool,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct AppFenceBody {
    app: String,
    #[serde(default)]
    snapshot: bool,
}

/// The page's app blocks in page order, each with a readable body.
pub fn app_fences(markdown: &str) -> Vec<AppFence> {
    page_blocks(markdown)
        .into_iter()
        .filter(|block| block.kind == BlockKind::App)
        .filter_map(|block| {
            let body: AppFenceBody = serde_json::from_str(block.body.trim()).ok()?;
            crate::apps::personal::validate_id(&body.app).ok()?;
            Some(AppFence { block_id: block.id, app_id: body.app, snapshot: body.snapshot })
        })
        .collect()
}

/// The `shared` state of the blocks `markdown` still has, sorted, without
/// empty blocks; `None` when there is none or it is over
/// [`MAX_SHARED_SNAPSHOT_BYTES`].
fn shared_snapshot(markdown: &str, state: &SharedState) -> Option<Value> {
    let blocks: BTreeSet<String> = html_block_ids(markdown).into_iter().collect();
    let kept: Map<String, Value> = state
        .iter()
        .filter(|(block, rows)| blocks.contains(*block) && !rows.is_empty())
        .map(|(block, rows)| (block.clone(), json!(rows)))
        .collect();
    if kept.is_empty() {
        return None;
    }
    let value = Value::Object(kept);
    (canonical(&value).len() <= MAX_SHARED_SNAPSHOT_BYTES).then_some(value)
}

// ---------------------------------------------------------------- canonical JSON

/// Keys sorted at every level, no whitespace, strings escaped as JSON does.
pub fn canonical(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            out.push('{');
            let sorted: BTreeMap<&String, &Value> = map.iter().collect();
            for (index, (key, value)) in sorted.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                write_canonical(value, out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

// ---------------------------------------------------------------- text

fn without_controls(text: &str) -> String {
    text.chars().map(|ch| if ch.is_control() { ' ' } else { ch }).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let cut: String = text.chars().take(max - 1).collect();
    format!("{}…", cut.trim_end())
}

pub fn plain_title(title: &str) -> String {
    let title = without_controls(title);
    truncate(if title.is_empty() { "Untitled" } else { &title }, MAX_TITLE_CHARS)
}

#[expect(clippy::expect_used, reason = "every pattern is a literal in this file, and a bad one fails its tests")]
pub(super) fn regex(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("publish patterns compile"))
}

/// The first line of prose, Markdown marks taken out.
pub fn summary(markdown: &str) -> String {
    static LINK: OnceLock<Regex> = OnceLock::new();
    static MARKS: OnceLock<Regex> = OnceLock::new();
    static TAGS: OnceLock<Regex> = OnceLock::new();
    let mut fence: Option<&str> = None;
    for line in markdown.lines() {
        let trimmed = line.trim();
        if let Some(marker) = fence {
            if trimmed.starts_with(marker) {
                fence = None;
            }
            continue;
        }
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fence = Some(&trimmed[..3]);
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("$$") || trimmed.starts_with('|') || trimmed.starts_with("<database") || trimmed.starts_with("---") {
            continue;
        }
        let text = trimmed.trim_start_matches(['>', '-', '*', '+', ' ']).trim_start_matches("[ ] ").trim_start_matches("[x] ");
        let text = regex(&LINK, r"!?\[([^\]]*)\]\([^)]*\)").replace_all(text, "$1");
        let text = regex(&TAGS, r"</?[a-zA-Z][^>]*>").replace_all(&text, "");
        let text = regex(&MARKS, r"[*_`~]|\\").replace_all(&text, "");
        let text = without_controls(&text);
        if !text.is_empty() {
            return truncate(&text, MAX_SUMMARY_CHARS);
        }
    }
    String::new()
}

// ---------------------------------------------------------------- links and embeds

/// A `<database>` block, in page order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Embed {
    pub database_id: String,
    pub view_id: Option<String>,
    pub title: String,
}

fn unescape(text: &str) -> String {
    text.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&amp;", "&")
}

/// The Markdown as published: page links resolved or made plain text, chat
/// embeds reduced to their text, database blocks renamed to their bundle
/// block, and any other `bridge://p/` address dropped. Code (fences, indented
/// blocks, inline spans, and so HTML blocks) keeps every byte except bare
/// `bridge://p/` addresses: `new Map([["a", 1]])` or `[[ -f x ]]` is code, not
/// a page link.
pub fn scrub(markdown: &str, published_link: &dyn Fn(&str) -> Option<String>) -> (String, Vec<Embed>) {
    static DATABASE: OnceLock<Regex> = OnceLock::new();
    static PAGE: OnceLock<Regex> = OnceLock::new();
    static WIKI: OnceLock<Regex> = OnceLock::new();
    static CHAT: OnceLock<Regex> = OnceLock::new();
    static CHAT_EMPTY: OnceLock<Regex> = OnceLock::new();
    static MD_LINK: OnceLock<Regex> = OnceLock::new();
    static BARE: OnceLock<Regex> = OnceLock::new();
    let mut embeds = Vec::new();
    let text = outside_code(markdown, regex(&DATABASE, r#"(?m)^( {0,3})<database url="bridge://p/([^"\s]+)"(?: view="([^"\s]+)")?>([^<\n]*)</database>"#), |captures| {
        embeds.push(Embed { database_id: captures[2].to_owned(), view_id: captures.get(3).map(|view| view.as_str().to_owned()), title: unescape(&captures[4]) });
        format!("{}<database block=\"db-{}\">{}</database>", &captures[1], embeds.len(), &captures[4])
    });
    let text = outside_code(&text, regex(&PAGE, r#"<page\s+url="bridge://p/([^"<>\s]+)"\s*>([^\r\n]*?)</page>"#), |captures| match published_link(&captures[1]) {
        Some(artifact) => format!("<page url=\"bridge://a/{artifact}\">{}</page>", &captures[2]),
        None => captures[2].to_owned(),
    });
    let text = outside_code(&text, regex(&WIKI, r"\[\[([^\]\r\n|]+)(?:\|([^\]\r\n]+))?\]\]"), |captures| {
        captures.get(2).or_else(|| captures.get(1)).map_or("", |found| found.as_str().trim()).to_owned()
    });
    let text = outside_code(&text, regex(&CHAT, r"(?s)<chat\b[^>]*>(.*?)</chat>"), |captures| captures[1].to_owned());
    let text = outside_code(&text, regex(&CHAT_EMPTY, r"<chat\b[^>]*/>"), |_| String::new());
    let text = outside_code(&text, regex(&MD_LINK, r"\[([^\]]*)\]\(bridge://p/[^)\s]*\)"), |captures| captures[1].to_owned());
    let text = regex(&BARE, r"bridge://p/[A-Za-z0-9_-]+").replace_all(&text, "");
    (text.into_owned(), embeds)
}

/// `pattern` replaced by `with` wherever a match starts outside code; one
/// that starts in code keeps its bytes. Only the start counts, so a chat
/// embed whose text holds a code block is still reduced to that text.
fn outside_code(text: &str, pattern: &Regex, mut with: impl FnMut(&regex::Captures<'_>) -> String) -> String {
    let masked = super::links::outside_code(text);
    let (plain, masked) = (text.as_bytes(), masked.as_bytes());
    pattern
        .replace_all(text, |captures: &regex::Captures<'_>| {
            let Some(found) = captures.get(0) else { return String::new() };
            // The first byte that is not indentation: masking leaves spaces as they are.
            let start = (found.start()..found.end()).find(|&at| plain[at] != b' ').unwrap_or(found.start());
            if plain[start] == masked[start] {
                with(captures)
            } else {
                found.as_str().to_owned()
            }
        })
        .into_owned()
}

/// Text outside the page body (a title, a table cell) with every page link
/// reduced to its words: no `bridge://p/` address survives.
fn scrub_words(text: &str) -> String {
    if text.contains("bridge://p/") {
        scrub(text, &|_| None).0
    } else {
        text.to_owned()
    }
}

/// [`scrub_words`] on every string inside `value`.
fn scrub_strings(value: &mut Value) {
    match value {
        Value::String(text) if text.contains("bridge://p/") => *text = scrub_words(text),
        Value::Array(items) => items.iter_mut().for_each(scrub_strings),
        Value::Object(fields) => fields.values_mut().for_each(scrub_strings),
        _ => {}
    }
}

/// The block kinds a page uses, for a viewer to load only what it needs.
pub fn features(markdown: &str, databases: bool) -> Vec<&'static str> {
    static FENCE: OnceLock<Regex> = OnceLock::new();
    static MATH: OnceLock<Regex> = OnceLock::new();
    let mut found = BTreeSet::new();
    if databases {
        found.insert("database");
    }
    for captures in regex(&FENCE, r"(?m)^ {0,3}(?:`{3,}|~{3,})\s*([A-Za-z0-9_-]+)").captures_iter(markdown) {
        match captures[1].to_ascii_lowercase().as_str() {
            "diagram" => found.insert("diagram"),
            "excalidraw" => found.insert("drawing"),
            "html" => found.insert("html"),
            "mermaid" => found.insert("mermaid"),
            "app" => found.insert("app"),
            "math" | "latex" | "katex" => found.insert("math"),
            _ => false,
        };
    }
    if markdown.contains("$$") || regex(&MATH, r"(?:^|[^\\$\w])\$[^\s$](?:[^$\n]*[^\s$\\])?\$(?:[^\d]|$)").is_match(markdown) {
        found.insert("math");
    }
    found.into_iter().collect()
}

// ---------------------------------------------------------------- databases

fn display(kind: PropertyType, def: &super::doc::PropertyDef, value: &Value) -> Option<Value> {
    let option_name = |id: &str| def.option(id).map_or_else(|| id.to_owned(), |option| option.name.clone());
    Some(match (kind, value) {
        (PropertyType::Relation, _) => return None,
        (PropertyType::Select | PropertyType::Status, Value::String(id)) => Value::String(option_name(id)),
        (PropertyType::MultiSelect, Value::Array(ids)) => Value::Array(ids.iter().filter_map(Value::as_str).map(|id| Value::String(option_name(id))).collect()),
        (_, other) => other.clone(),
    })
}

/// One embedded database as its view shows it: the view's filter and sort,
/// its visible columns only, and at most [`MAX_ROWS`] rows and
/// [`MAX_DATABASE_BYTES`]. Answers whether it was cut.
fn database_view(notes: &NotesService, block_id: &str, embed: &Embed) -> Result<(Value, bool), BridgeError> {
    let Ok(database) = notes.database(&embed.database_id) else {
        // Gone or not a database: the block shows its title only.
        return Ok((json!({"blockId": block_id, "databaseId": embed.database_id, "viewId": null, "viewKind": "table", "title": embed.title, "columns": [], "rows": [], "truncated": false, "totalRows": 0}), false));
    };
    let mut views: Vec<(&String, &super::doc::ViewDef)> = database.views.iter().collect();
    views.sort_by_key(|(id, view)| (view.order, id.as_str()));
    let chosen = embed.view_id.as_ref().and_then(|wanted| views.iter().find(|(id, _)| *id == wanted)).or_else(|| views.first()).copied();
    let ordered = database.ordered();
    let visible: Vec<(&String, &super::doc::PropertyDef)> = match chosen {
        Some((_, view)) if !view.properties.is_empty() => view
            .properties
            .iter()
            .filter(|property| property.visible)
            .filter_map(|property| ordered.iter().find(|(id, _)| **id == property.id).copied())
            .collect(),
        _ => ordered.clone(),
    };
    let result = notes.query_database(&embed.database_id, &QuerySpec { view_id: chosen.map(|(id, _)| id.clone()), limit: Some(MAX_ROWS), ..QuerySpec::default() })?;
    let mut rows = Vec::new();
    let mut size = 0usize;
    let mut cut = result.total > MAX_ROWS;
    for row in &result.rows {
        let mut cells = Map::new();
        for (id, def) in &visible {
            if let Some(value) = row.values.get(*id).and_then(|value| display(def.kind, def, value)) {
                cells.insert((*id).clone(), value);
            }
        }
        let value = json!({"id": row.note.id, "title": plain_title(row.note.title.as_deref().unwrap_or_default()), "cells": cells});
        size += canonical(&value).len();
        if size > MAX_DATABASE_BYTES || rows.len() >= MAX_ROWS {
            cut = true;
            break;
        }
        rows.push(value);
    }
    let columns: Vec<Value> = visible.iter().map(|(id, def)| json!({"id": id, "name": def.name, "type": def.kind.as_str()})).collect();
    let title = plain_title(if embed.title.trim().is_empty() { notes.read(&embed.database_id).ok().and_then(|page| page.note.title).unwrap_or_default() } else { embed.title.clone() }.as_str());
    Ok((
        json!({
            "blockId": block_id,
            "databaseId": embed.database_id,
            "viewId": chosen.map(|(id, _)| id.clone()),
            "viewKind": chosen.map_or("table", |(_, view)| view.kind.as_str()),
            "title": title,
            "columns": columns,
            "rows": rows,
            "truncated": cut,
            "totalRows": result.total,
        }),
        cut,
    ))
}

// ---------------------------------------------------------------- images

/// Width and height from a PNG, GIF, JPEG or WebP header.
pub fn dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let be16 = |at: usize| bytes.get(at..at + 2).map(|b| u32::from(u16::from_be_bytes([b[0], b[1]])));
    let le16 = |at: usize| bytes.get(at..at + 2).map(|b| u32::from(u16::from_le_bytes([b[0], b[1]])));
    let le24 = |at: usize| bytes.get(at..at + 3).map(|b| u32::from(b[0]) | u32::from(b[1]) << 8 | u32::from(b[2]) << 16);
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let w = bytes.get(16..20)?;
        let h = bytes.get(20..24)?;
        return Some((u32::from_be_bytes([w[0], w[1], w[2], w[3]]), u32::from_be_bytes([h[0], h[1], h[2], h[3]])));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some((le16(6)?, le16(8)?));
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return match bytes.get(12..16)? {
            b"VP8X" => Some((le24(24)? + 1, le24(27)? + 1)),
            b"VP8 " => Some((le16(26)? & 0x3fff, le16(28)? & 0x3fff)),
            b"VP8L" => {
                let b = bytes.get(21..25)?;
                let bits = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
                Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
            }
            _ => None,
        };
    }
    if bytes.starts_with(&[0xff, 0xd8]) {
        let mut at = 2;
        while at < bytes.len() {
            if bytes[at] != 0xff {
                return None;
            }
            while at < bytes.len() && bytes[at] == 0xff {
                at += 1;
            }
            let marker = *bytes.get(at)?;
            at += 1;
            if matches!(marker, 0xd8 | 0xd9 | 0xda) {
                return None;
            }
            if matches!(marker, 0x01 | 0xd0..=0xd7) {
                continue;
            }
            let length = be16(at)? as usize;
            if length < 2 {
                return None;
            }
            if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
                return Some((be16(at + 5)?, be16(at + 3)?));
            }
            at = at.checked_add(length)?;
        }
    }
    None
}

#[cfg(test)]
#[path = "publish/tests.rs"]
mod tests;
