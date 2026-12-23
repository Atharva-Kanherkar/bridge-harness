//! Color themes a chat proposes: `themes_read` and `themes_draft`.
//!
//! A draft is only shown. It is kept beside the themes, never among them, and
//! no path leads from here to a saved theme or to the choice: a person's click
//! in the app does both, through the same calls as the theme editor.
//!
//! What a chat asks for is kept as it asked for it, step by step on top of what
//! it started from. The app works out the colors with the functions of the
//! editor (`src/themes/chatDraft.ts`), so a color that is changed in a chat
//! takes the same others along as one that is changed by hand.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

use bridge_protocol::messages::{GetThemeDraftParams, ThemeAppearance, ThemeDraft, ThemeDraftStep, ThemeFile, ThemePreference};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::check;
use crate::notes::tool::{bad, ToolError};
use crate::runtime::BridgeCore;
use crate::BridgeError;

pub const PREFIX: &str = "themes_";
pub const READ_TOOL: &str = "themes_read";
pub const DRAFT_TOOL: &str = "themes_draft";
pub const TOOLS: [&str; 2] = [READ_TOOL, DRAFT_TOOL];

/// The agents with a passing run of `scripts/eval-themes.mjs`, and what it
/// scored. An agent that is not in here is not offered the tools, and a file
/// that does not parse offers them to nobody.
const PASSED_FILE: &str = include_str!("../../../../testing/evals/themes/passed.json");
static PASSED: LazyLock<HashMap<String, Passed>> = LazyLock::new(|| serde_json::from_str(PASSED_FILE).unwrap_or_default());

/// A run in full: 40 requests for Bridge, 60 for something else, 20 changes.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Passed {
    model: String,
    on: String,
    used: u32,
    left_alone: u32,
    changed: u32,
}

impl Passed {
    fn holds(&self) -> bool {
        self.used >= 37 && self.left_alone == 60 && self.changed >= 18 && !self.model.is_empty() && !self.on.is_empty()
    }
}

/// Whether a chat with this agent gets the theme tools. A debug build offers
/// them to all while the evals measure (`BRIDGE_THEME_EVALS`).
pub fn offered(harness: &str) -> bool {
    offers(&PASSED, harness, cfg!(debug_assertions) && std::env::var_os("BRIDGE_THEME_EVALS").is_some())
}

/// One line for the session-context frame of a chat that has these tools, for
/// the reason of [`crate::memory_tools::SESSION_GUIDANCE`]. In the live runs an
/// agent asked about "this app" looked for a project, and said there is none.
pub const SESSION_GUIDANCE: &str = "Bridge themes: this chat runs inside Bridge, a desktop app. When the person wants Bridge, or the app or window they are typing in, in other colors or with another feeling, call themes_draft right away; do not look for files first. In a chat without a project, \"this app\" and \"the app\" are Bridge, also with an empty folder. In a chat with a project, a request that names neither Bridge nor this app or window (\"change the theme\", \"I want a light theme\") is about the project: edit its files. Only switching between light, dark and system is settings_change, never a theme. Colors of a website or of any source code are never a draft, and a question about colors is answered in words.";

/// [`SESSION_GUIDANCE`] for `session_id`, when the chat will have the tools.
pub fn session_guidance(db: &Connection, session_id: &str) -> Option<&'static str> {
    let served = crate::notes::tool::listener_url().is_some() && crate::mcp_apps::helper_binary().is_some();
    guidance_when(db, session_id, |harness| served && offered(harness))
}

fn guidance_when(db: &Connection, session_id: &str, has_tools: impl Fn(&str) -> bool) -> Option<&'static str> {
    let harness: String = db.query_row("SELECT harness FROM sessions WHERE id=?1", params![session_id], |row| row.get(0)).ok()?;
    (crate::chat_defaults::is_top_level_chat(db, session_id).unwrap_or(false) && has_tools(&harness)).then_some(SESSION_GUIDANCE)
}

fn offers(passed: &HashMap<String, Passed>, harness: &str, measuring: bool) -> bool {
    measuring || passed.get(harness).is_some_and(Passed::holds)
}

pub(super) const DRAFT: &str = "theme_draft_v1";
/// The newest drafts, over all chats. An older card says that it is gone.
const MAX_DRAFTS: usize = 500;
const MAX_STEPS: usize = 40;
/// Instead of a color: a step from what the color is now.
const SHADES: [&str; 2] = ["darker", "lighter"];
const NAME_LENGTH: usize = 48;

const FIELDS: [&str; 6] = ["name", "base", "appearance", "background", "accent", "colors"];

/// What a draft is, without its names. The content hash is over this.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Content {
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    built_in: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base: Option<ThemeFile>,
    steps: Vec<ThemeDraftStep>,
}

impl Content {
    fn hash(&self) -> Result<String, BridgeError> {
        let text = serde_json::to_vec(self).map_err(|error| BridgeError::Invalid(error.to_string()))?;
        let digest = Sha256::digest(text);
        Ok(format!("sha256:{digest:x}"))
    }
}

fn internal(error: impl Into<BridgeError>) -> ToolError {
    ToolError { status: 500, message: error.into().to_string() }
}

fn draft(db: &Connection, id: &str) -> Result<Option<Content>, BridgeError> {
    Ok(super::payload(db, DRAFT, id)?.flatten().and_then(|text| serde_json::from_str(&text).ok()))
}

/// The draft a card in a chat stands for.
pub fn get(db: &Connection, wanted: &GetThemeDraftParams) -> Result<ThemeDraft, BridgeError> {
    let content = draft(db, &wanted.draft_id)?.ok_or_else(|| BridgeError::Invalid("This draft is no longer kept. Ask for it again.".into()))?;
    let content_hash = content.hash()?;
    if content_hash != wanted.content_hash {
        return Err(BridgeError::Invalid("This card does not match its draft. Ask for it again.".into()));
    }
    Ok(ThemeDraft { draft_id: wanted.draft_id.clone(), content_hash, name: content.name, built_in: content.built_in, base: content.base, steps: content.steps })
}

/// One step, after the same check a theme file gets.
fn step(args: &Map<String, Value>, name: &str, appearance: ThemeAppearance) -> Result<ThemeDraftStep, ToolError> {
    // A shade stands for a color that is worked out later, so any color will do here.
    let color = |value: &Value| if value.as_str().is_some_and(|word| SHADES.contains(&word)) { json!("#000000") } else { value.clone() };
    let mut file = json!({"version": check::VERSION, "id": "new", "name": name, "appearance": appearance, "colors": {"canvas": "#000000"}});
    for (field, role) in [("background", "canvas"), ("accent", "accent")] {
        if let Some(value) = args.get(field) {
            file[role] = color(value);
        }
    }
    if let Some(colors) = args.get("colors") {
        file["colors"] = match colors {
            Value::Object(colors) => colors.iter().map(|(role, value)| (role.clone(), color(value))).collect::<Map<_, _>>().into(),
            other => other.clone(),
        };
    }
    check::check(&file).map_err(|fault| {
        let field = if fault.field == "canvas" { "background" } else { &fault.field };
        let more = if fault.field.starts_with("colors") || matches!(fault.field.as_str(), "canvas" | "accent") { ", or darker or lighter" } else { "" };
        bad(format!("{field}: {}{more}", fault.reason))
    })?;
    let text = |field: &str| args.get(field).and_then(Value::as_str).map(str::to_owned);
    let colors = args.get("colors").and_then(Value::as_object).into_iter().flatten();
    Ok(ThemeDraftStep {
        appearance,
        background: text("background"),
        accent: text("accent"),
        colors: colors.filter_map(|(role, value)| Some((role.clone(), value.as_str()?.to_owned()))).collect(),
    })
}

/// "My Ocean" for a copy of a theme that has to stay as it is.
fn mine(name: &str) -> String {
    let mut mine = format!("My {name}");
    while mine.encode_utf16().count() > NAME_LENGTH {
        mine.pop();
    }
    mine.trim_end().to_owned()
}

fn started(db: &Connection, base: Option<&str>, appearance: ThemeAppearance) -> Result<Content, ToolError> {
    let state = super::library(db).map_err(internal)?.unwrap_or_default().state;
    let chosen = match appearance {
        ThemeAppearance::Light => state.light,
        ThemeAppearance::Dark => state.dark,
    };
    let empty = Content { name: String::new(), built_in: None, base: None, steps: Vec::new() };
    let id = match base {
        Some("current") => match chosen {
            Some(id) => id,
            None => return Ok(Content { name: "My Bridge".into(), ..empty }),
        },
        Some(id) => id.to_owned(),
        None => return Ok(empty),
    };
    if let Some(draft) = draft(db, &id).map_err(internal)? {
        return Ok(draft);
    }
    if let Some(theme) = built_in().iter().find(|theme| theme.id == id) {
        return Ok(Content { name: mine(&theme.name), built_in: Some(id), ..empty });
    }
    let Some(theme) = super::theme(db, &id).map_err(internal)? else {
        return Err(bad(format!("base: there is no draft or theme \"{id}\". Call {READ_TOOL} for the ids, or use current.")));
    };
    let name = if theme.collection.is_some() { mine(&theme.name) } else { theme.name.clone() };
    Ok(Content { name, base: Some(theme), ..empty })
}

/// The themes that ship with Bridge, from the file the app draws them with.
fn built_in() -> &'static [ThemeFile] {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Palettes {
        built_in: Vec<ThemeFile>,
    }
    static BUILT_IN: std::sync::LazyLock<Vec<ThemeFile>> =
        std::sync::LazyLock::new(|| serde_json::from_str::<Palettes>(include_str!("../../../../src/themes/palettes.json")).map(|palettes| palettes.built_in).unwrap_or_default());
    &BUILT_IN
}

fn make(db: &Connection, args: &Value) -> Result<Value, ToolError> {
    let args = args.as_object().ok_or_else(|| bad("Pass an object with the colors to change."))?;
    if let Some(field) = args.keys().find(|field| !FIELDS.contains(&field.as_str())) {
        return Err(bad(format!("{field}: a draft has {}", FIELDS.join(", "))));
    }
    let base = match args.get("base") {
        None => None,
        Some(Value::String(id)) => Some(id.as_str()),
        Some(_) => return Err(bad("base: this must be the id of a draft or theme, or current")),
    };
    let shown = crate::app_preferences::read(db).map_err(internal)?.values.theme;
    let appearance = match (args.get("appearance"), base, shown) {
        (Some(value), _, _) => serde_json::from_value(value.clone()).map_err(|_| bad("appearance: use light or dark"))?,
        (None, Some("current"), Some(ThemePreference::Light)) => ThemeAppearance::Light,
        (None, Some("current"), Some(ThemePreference::Dark)) => ThemeAppearance::Dark,
        (None, Some(id), _) if id != "current" => {
            let from = started(db, base, ThemeAppearance::Dark)?;
            let last = from.steps.last().map(|step| step.appearance);
            last.or(from.base.map(|theme| theme.appearance)).unwrap_or(ThemeAppearance::Dark)
        }
        (None, Some(_), _) => return Err(bad("appearance: Bridge follows the system here. Do not ask which: call again with dark, and say that you can do light too")),
        (None, None, _) => return Err(bad("appearance: use light or dark")),
    };
    let mut content = started(db, base, appearance)?;
    match args.get("name") {
        Some(Value::String(name)) => content.name = name.trim().to_owned(),
        Some(_) => return Err(bad("name: this must be text")),
        None if base.is_none() => return Err(bad("name: give the theme a short name")),
        None => {}
    }
    let step = step(args, &content.name, appearance)?;
    let slug = content.name.to_lowercase().split(|c: char| !c.is_ascii_alphanumeric()).filter(|part| !part.is_empty()).collect::<Vec<_>>().join("-");
    if check::RESERVED_IDS.contains(&slug.as_str()) {
        return Err(bad("name: this name is taken by Bridge"));
    }
    let changes = step.background.is_some() || step.accent.is_some() || !step.colors.is_empty();
    if base.is_none() {
        if step.background.is_none() {
            return Err(bad("background: a new theme needs one, for example #2a1f1a"));
        }
        let shade = |color: &String| SHADES.contains(&color.as_str());
        if step.background.iter().chain(&step.accent).chain(step.colors.values()).any(shade) {
            return Err(bad("darker and lighter need a base: pass the draftId, a theme id or current"));
        }
    }
    if !changes && !args.contains_key("name") {
        return Err(bad("Pass at least one color to change."));
    }
    if changes {
        content.steps.push(step);
    }
    if content.steps.len() > MAX_STEPS {
        return Err(bad(format!("This draft has {MAX_STEPS} changes. Start a new one, without base.")));
    }
    let id = format!("draft-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let content_hash = content.hash().map_err(internal)?;
    keep(db, &id, &content).map_err(internal)?;
    Ok(json!({"draftId": id, "contentHash": content_hash, "name": content.name, "note": "Shown as a card with Try it and Save. Nothing in Bridge has changed: only the person can apply it. To change this draft pass its draftId as base and only the colors asked for. For a darker or lighter one pass the word darker or lighter: Bridge knows the color it has now, you do not."}))
}

fn keep(db: &Connection, id: &str, content: &Content) -> Result<(), BridgeError> {
    let transaction = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    super::write(&transaction, DRAFT, id, content)?;
    transaction.execute(
        "DELETE FROM configuration_entries WHERE kind=?1 AND rowid NOT IN (SELECT rowid FROM configuration_entries WHERE kind=?1 ORDER BY rowid DESC LIMIT ?2)",
        params![DRAFT, MAX_DRAFTS],
    )?;
    transaction.commit()?;
    Ok(())
}

fn read(db: &Connection, args: &Value) -> Result<Value, ToolError> {
    let library = super::library(db).map_err(internal)?.unwrap_or_default();
    let all = || built_in().iter().chain(&library.themes);
    if let Some(id) = args.get("theme").and_then(Value::as_str) {
        let theme = all().find(|theme| theme.id == id).ok_or_else(|| bad(format!("theme: there is no theme \"{id}\"")))?;
        let mut halves = json!({});
        for appearance in [ThemeAppearance::Light, ThemeAppearance::Dark] {
            let colors = if theme.appearance == appearance {
                Some(&theme.colors)
            } else {
                theme.variants.as_ref().and_then(|variants| match appearance {
                    ThemeAppearance::Light => variants.light.as_ref(),
                    ThemeAppearance::Dark => variants.dark.as_ref(),
                })
            };
            if let Some(colors) = colors {
                halves[json!(appearance).as_str().unwrap_or_default()] = json!(colors);
            }
        }
        return Ok(json!({"id": theme.id, "name": theme.name, "colors": halves}));
    }
    let mode = crate::app_preferences::read(db).map_err(internal)?.values.theme.unwrap_or(ThemePreference::System);
    let themes: Vec<Value> = all().map(|theme| json!({"id": theme.id, "name": theme.name})).collect();
    Ok(json!({"mode": mode, "light": library.state.light, "dark": library.state.dark, "themes": themes, "note": "light and dark name the theme chosen for each mode; null is Bridge's own look."}))
}

/// Run one theme tool. Only a chat the person talks to may: a worker reports to
/// its orchestrator.
pub fn run(core: &Arc<BridgeCore>, top_level: bool, tool: &str, args: &Value) -> Result<Value, ToolError> {
    if !top_level {
        return Err(ToolError { status: 403, message: "Only a top-level chat proposes themes; tell your orchestrator instead.".into() });
    }
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    match tool {
        READ_TOOL => read(&db, args),
        DRAFT_TOOL => make(&db, args),
        other => Err(ToolError { status: 404, message: format!("unknown theme tool {other}") }),
    }
}

#[cfg(test)]
#[path = "draft_tests.rs"]
mod tests;
