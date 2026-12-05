//! The connectors each harness already holds, and the lookups Everywhere runs
//! through them.
//!
//! Bridge never talks to a connector itself. Claude Code, Codex and the rest
//! keep their own MCP servers and their own sign-ins; Everywhere lists every
//! one of them, and reads through a harness only when that harness can be
//! held to read-only tools for the run. Today that is Claude Code, under the
//! same scoped read policy the work briefing and the connector inbox use.
//!
//! A lookup is one hidden, bounded, ephemeral turn. What it found becomes a
//! source only when Bridge watched the tool return it: a call the model
//! claims, or one that failed or was denied, is never cited.

use std::collections::{BTreeMap, HashSet};
use std::io::BufRead;
use std::sync::{mpsc, Arc};
use std::time::{Duration as StdDuration, Instant};

use bridge_protocol::messages::{
    EverywhereConnector, EverywhereConnectorStatus, EverywhereSettings, EverywhereSource,
    EverywhereSourceKind, WorkBriefLimits,
};
use chrono::Utc;
use rusqlite::params;
use serde_json::Value;
use uuid::Uuid;

use super::context;
use crate::adapters::{ShutdownReason, StartRequest};
use crate::briefing_policy::{adapter_may_brief, BriefingRuntimePolicy};
use crate::work_connectors::{resolve_target, EvidenceTarget};
use crate::{BridgeCore, BridgeError};

/// The hidden session kind lookups run under: the connector runs' own, so
/// every surface that hides those hides these.
const LOOKUP_SESSION_KIND: &str = crate::connector_runs_live::CONNECTOR_SESSION_KIND;
pub const LOOKUP_WALL_SECONDS: i64 = 45;
pub const LOOKUP_MAX_TURNS: i64 = 6;
pub const LOOKUP_MAX_TOOL_CALLS: i64 = 4;
/// What one tool result keeps for the prompt and the chip.
const MAX_RESULT_CHARS: usize = 4_000;
const CODEX_LIST_TIMEOUT: StdDuration = StdDuration::from_secs(8);

pub fn limits() -> WorkBriefLimits {
    WorkBriefLimits {
        max_wall_seconds: LOOKUP_WALL_SECONDS,
        max_turns: LOOKUP_MAX_TURNS,
        max_tool_calls: LOOKUP_MAX_TOOL_CALLS,
        max_output_tokens: Some(2_000),
        cost_ceiling_microusd: Some(200_000),
    }
}

/// One connector as its harness reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub harness: String,
    pub server: String,
    pub status: EverywhereConnectorStatus,
}

/// Where connectors come from. Production asks the harnesses; tests hand a list.
pub trait Inventory: Send + Sync {
    /// The dashboard's list: the cached answer, or a fresh probe.
    fn found(&self, refresh: bool) -> Vec<Found>;
    /// What a lookup reads: whatever is cached, never a probe the person waits on.
    fn found_now(&self) -> Vec<Found> {
        self.found(false)
    }
}

/// Every installed harness's own list.
pub struct HarnessInventory;

impl Inventory for HarnessInventory {
    fn found(&self, refresh: bool) -> Vec<Found> {
        std::thread::scope(|scope| {
            let claude = scope.spawn(|| claude_connectors(refresh));
            let codex = scope.spawn(codex_connectors);
            let mut found = claude.join().unwrap_or_default();
            found.extend(codex.join().unwrap_or_default());
            found
        })
    }

    fn found_now(&self) -> Vec<Found> {
        // Only Claude Code can be read through, so only its list matters here,
        // and a cold cache means no lookup this time rather than a 15 s wait.
        crate::marketplace::connectors_peek()
            .map(|configuration| {
                let servers: Vec<String> = configuration.mcp_servers.keys().cloned().collect();
                claude_found(&servers, &configuration.connector_health)
            })
            .unwrap_or_default()
    }
}

fn claude_connectors(refresh: bool) -> Vec<Found> {
    if crate::binary::resolve("claude").is_none() {
        return Vec::new();
    }
    let configuration =
        if refresh { crate::marketplace::refresh_connectors() } else { crate::marketplace::connectors_now() };
    let servers: Vec<String> = configuration.mcp_servers.keys().cloned().collect();
    claude_found(&servers, &configuration.connector_health)
}

/// Bridge's own server is Bridge: its memory and notes are read directly.
fn is_bridge_server(server: &str) -> bool {
    server.trim().eq_ignore_ascii_case("bridge")
}

/// Claude Code's servers with what `mcp list` said about each.
pub fn claude_found(servers: &[String], health: &BTreeMap<String, Option<bool>>) -> Vec<Found> {
    servers
        .iter()
        .filter(|server| !is_bridge_server(server))
        .map(|server| Found {
            harness: "claude".into(),
            server: server.clone(),
            status: match health.get(server).copied().flatten() {
                Some(true) => EverywhereConnectorStatus::Connected,
                Some(false) => EverywhereConnectorStatus::Failed,
                None => EverywhereConnectorStatus::Unknown,
            },
        })
        .collect()
}

fn codex_connectors() -> Vec<Found> {
    let Some(codex) = crate::binary::resolve("codex") else {
        return Vec::new();
    };
    match crate::marketplace::bounded_output(&codex, &["mcp", "list", "--json"], CODEX_LIST_TIMEOUT) {
        Ok(output) if output.status.success() => parse_codex_list(&String::from_utf8_lossy(&output.stdout)),
        _ => Vec::new(),
    }
}

/// `codex mcp list --json`: `[{name, enabled, auth_status, ...}]`.
pub fn parse_codex_list(output: &str) -> Vec<Found> {
    let Ok(Value::Array(servers)) = serde_json::from_str::<Value>(output.trim()) else {
        return Vec::new();
    };
    servers
        .iter()
        .filter_map(|server| {
            let name = server.get("name")?.as_str()?.trim();
            if name.is_empty() || is_bridge_server(name) {
                return None;
            }
            let enabled = server.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            let auth = server.get("auth_status").and_then(Value::as_str).unwrap_or("");
            let status = if !enabled {
                EverywhereConnectorStatus::Disabled
            } else {
                match auth {
                    "not_logged_in" => EverywhereConnectorStatus::NeedsSignIn,
                    "o_auth" | "oauth" | "bearer_token" | "logged_in" => EverywhereConnectorStatus::Connected,
                    _ => EverywhereConnectorStatus::Unknown,
                }
            };
            Some(Found { harness: "codex".into(), server: name.to_owned(), status })
        })
        .collect()
}

/// `claude.ai Slack` → `Slack`, `plugin:linear:linear` → `Linear`.
pub fn display_name(server: &str) -> String {
    let trimmed = server.trim();
    let bare = trimmed.strip_prefix("claude.ai ").unwrap_or(trimmed);
    let bare = match bare.strip_prefix("plugin:") {
        Some(rest) => rest.rsplit(':').next().unwrap_or(rest),
        None => bare,
    };
    let words: Vec<String> = bare
        .split(['-', '_', ' '])
        .filter(|word| !word.is_empty())
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().chain(chars).collect(),
                None => String::new(),
            }
        })
        .collect();
    if words.is_empty() {
        trimmed.to_owned()
    } else {
        words.join(" ")
    }
}

fn harness_label(harness: &str) -> &str {
    match harness {
        "claude" => "Claude Code",
        "codex" => "Codex",
        "opencode" => "OpenCode",
        other => other,
    }
}

/// Whether the person switched this one off. A connector with no rule is on.
pub fn enabled(settings: &EverywhereSettings, harness: &str, server: &str) -> bool {
    settings
        .connectors
        .iter()
        .find(|rule| rule.harness == harness && rule.server == server)
        .is_none_or(|rule| rule.enabled)
}

/// The dashboard's rows: every harness's connectors, what each can do, and why not.
pub fn describe(found: &[Found], settings: &EverywhereSettings) -> Vec<EverywhereConnector> {
    let mut seen = HashSet::new();
    let mut rows: Vec<EverywhereConnector> = found
        .iter()
        .filter(|found| seen.insert((found.harness.clone(), found.server.clone())))
        .map(|found| {
            let can_brief = adapter_may_brief(&found.harness).is_ok();
            let reason = if !can_brief {
                Some(format!(
                    "{} cannot be held to read-only tools, so Everywhere does not read through it. Connect it in Claude Code to use it here.",
                    harness_label(&found.harness)
                ))
            } else {
                match found.status {
                    EverywhereConnectorStatus::Connected | EverywhereConnectorStatus::Unknown => None,
                    EverywhereConnectorStatus::NeedsSignIn => {
                        Some(format!("Sign in to it again in {}.", harness_label(&found.harness)))
                    }
                    EverywhereConnectorStatus::Failed => Some(format!(
                        "{} could not connect to it. Sign in again or check it there.",
                        harness_label(&found.harness)
                    )),
                    EverywhereConnectorStatus::Disabled => {
                        Some(format!("It is turned off in {}.", harness_label(&found.harness)))
                    }
                }
            };
            EverywhereConnector {
                harness: found.harness.clone(),
                server: found.server.clone(),
                display_name: display_name(&found.server),
                family: crate::work_briefing_live::family_for_server(&found.server).map(|family| family.as_str().to_owned()),
                status: found.status,
                usable: reason.is_none(),
                reason,
                enabled: enabled(settings, &found.harness, &found.server),
            }
        })
        .collect();
    rows.sort_by(|a, b| {
        (!a.usable, a.harness.as_str(), a.display_name.to_lowercase())
            .cmp(&(!b.usable, b.harness.as_str(), b.display_name.to_lowercase()))
    });
    rows
}

/// The servers a lookup may read: usable, switched on, on one harness.
pub fn lookup_scope(connectors: &[EverywhereConnector]) -> Option<(String, Vec<String>)> {
    let usable: Vec<&EverywhereConnector> = connectors.iter().filter(|row| row.usable && row.enabled).collect();
    let harness = usable.first()?.harness.clone();
    let servers = usable.iter().filter(|row| row.harness == harness).map(|row| row.server.clone()).collect();
    Some((harness, servers))
}

/// One tool call Bridge watched.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
    pub id: String,
    /// The configured server name, when the call named one in scope.
    pub server: Option<String>,
    pub tool: String,
    pub ok: bool,
    /// The result flattened to text, bounded.
    pub text: String,
    /// The records in the result: the object it returned, or each object of
    /// the list it returned (bare, or under a key such as `issues`).
    pub items: Vec<Value>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct LookupTranscript {
    /// The final assistant message.
    pub text: String,
    pub calls: Vec<ToolCall>,
}

/// Folds a harness's stream-json lines into a transcript.
#[derive(Debug, Default)]
pub struct Observer {
    servers: Vec<(String, String)>,
    pending: BTreeMap<String, (Option<String>, String)>,
    pub transcript: LookupTranscript,
    pub done: bool,
    pub failed: Option<String>,
    pub tool_uses: usize,
}

impl Observer {
    pub fn new(servers: &[String]) -> Self {
        Self {
            servers: servers.iter().map(|server| (crate::workflows::wire_server_name(server), server.clone())).collect(),
            ..Self::default()
        }
    }

    pub fn observe(&mut self, line: &str) {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let blocks = message
            .get("message")
            .and_then(|inner| inner.get("content"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        match message.get("type").and_then(Value::as_str) {
            Some("assistant") => {
                let mut text = String::new();
                for block in &blocks {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(chunk) = block.get("text").and_then(Value::as_str) {
                                if !text.is_empty() {
                                    text.push('\n');
                                }
                                text.push_str(chunk);
                            }
                        }
                        Some("tool_use") => {
                            let id = block.get("id").and_then(Value::as_str).unwrap_or_default();
                            let name = block.get("name").and_then(Value::as_str).unwrap_or_default();
                            if !id.is_empty() && !name.is_empty() {
                                self.tool_uses += 1;
                                let (server, tool) = self.split(name);
                                self.pending.insert(id.to_owned(), (server, tool));
                            }
                        }
                        _ => {}
                    }
                }
                // The answer is the last message with prose in it.
                if !text.trim().is_empty() {
                    self.transcript.text = text;
                }
            }
            Some("user") => {
                for block in &blocks {
                    if block.get("type").and_then(Value::as_str) != Some("tool_result") {
                        continue;
                    }
                    let Some(id) = block.get("tool_use_id").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some((server, tool)) = self.pending.remove(id) else {
                        continue;
                    };
                    let ok = !block.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                    let text = result_text(block);
                    let items = records(&text);
                    self.transcript.calls.push(ToolCall {
                        id: id.to_owned(),
                        server,
                        tool,
                        ok,
                        text: context::head_chars(&text, MAX_RESULT_CHARS),
                        items,
                    });
                }
            }
            Some("result") => {
                self.done = true;
                if message.get("is_error").and_then(Value::as_bool).unwrap_or(false) {
                    self.failed = Some(
                        message.get("result").and_then(Value::as_str).unwrap_or("the lookup ended with an error").chars().take(300).collect(),
                    );
                }
            }
            _ => {}
        }
    }

    /// `mcp__claude_ai_Slack__search` → (`claude.ai Slack`, `search`).
    fn split(&self, name: &str) -> (Option<String>, String) {
        let Some((wire, tool)) = name.strip_prefix("mcp__").and_then(|rest| rest.split_once("__")) else {
            return (None, name.to_owned());
        };
        let server = self.servers.iter().find(|(candidate, _)| candidate == wire).map(|(_, server)| server.clone());
        (server, tool.to_owned())
    }
}

fn result_text(block: &Value) -> String {
    match block.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => {
            parts.iter().filter_map(|part| part.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")
        }
        _ => String::new(),
    }
}

/// Keys a list of records commonly sits under in a tool's result.
const LIST_KEYS: &[&str] = &["results", "issues", "items", "nodes", "messages", "matches", "pages", "documents", "data"];
/// Records kept per call.
const MAX_RECORDS: usize = 20;
/// Connector sources one reply carries.
const MAX_TOOL_SOURCES: usize = 4;

fn records(text: &str) -> Vec<Value> {
    let Ok(value) = serde_json::from_str::<Value>(text.trim()) else {
        return Vec::new();
    };
    let list = match value {
        Value::Array(items) => items,
        Value::Object(object) => match LIST_KEYS.iter().find_map(|key| object.get(*key).and_then(Value::as_array)).cloned() {
            Some(items) => items,
            None => vec![Value::Object(object)],
        },
        _ => Vec::new(),
    };
    list.into_iter().filter(Value::is_object).take(MAX_RECORDS).collect()
}

/// A record's own text: its top-level strings, one per line.
fn record_text(record: &Value) -> String {
    record.as_object().map(|object| object.values().filter_map(Value::as_str).collect::<Vec<_>>().join("\n")).unwrap_or_default()
}

fn record_title(record: &Value) -> Option<String> {
    ["title", "subject", "name", "channel", "identifier"]
        .iter()
        .find_map(|key| record.get(*key).and_then(Value::as_str))
        .map(|title| context::head_chars(title.trim(), 120))
        .filter(|title| !title.is_empty())
}

/// Whether a reply drew on a record: it carries the record's identifier,
/// link or title, or at least three of its longer words.
fn drew_on(record: &Value, reply: &str, reply_words: &HashSet<String>) -> bool {
    let marked = ["identifier", "key", "number", "url", "permalink", "link", "title", "subject"].iter().any(|key| {
        record
            .get(*key)
            .and_then(Value::as_str)
            .map(|value| value.trim().to_lowercase())
            .is_some_and(|value| value.chars().count() >= 4 && reply.contains(&value))
    });
    marked
        || context::tokens(&record_text(record))
            .into_iter()
            .filter(|word| word.chars().count() >= 5 && reply_words.contains(word))
            .count()
            >= 3
}

/// `search_messages` → `search messages`.
fn tool_label(tool: &str) -> String {
    let bare = tool.split_once("__").map(|(_, rest)| rest).unwrap_or(tool);
    bare.replace(['_', '-'], " ")
}

/// The records a reply drew on, from calls Bridge saw succeed on a server in
/// scope, as sources numbered after the offered ones (`T1`, `T2`, ...).
///
/// A model cannot reliably repeat its own call ids, so a record counts when
/// the reply's text shows it was used ([`drew_on`]); a call the reply cited
/// by id whose records it does not show counts once, as the call itself.
pub fn tool_sources(transcript: &LookupTranscript, cited: &[String], reply: &str, query: &[String]) -> Vec<EverywhereSource> {
    let wanted: HashSet<&str> = cited.iter().map(|id| id.trim()).collect();
    let reply_lower = reply.to_lowercase();
    let reply_words: HashSet<String> = context::tokens(reply).into_iter().collect();
    let mut seen = HashSet::new();
    let mut sources = Vec::new();
    for call in &transcript.calls {
        if !call.ok {
            continue;
        }
        let Some(server) = call.server.as_deref() else {
            continue;
        };
        let used: Vec<Option<&Value>> =
            call.items.iter().filter(|item| drew_on(item, &reply_lower, &reply_words)).map(Some).collect();
        let picked = match (used.is_empty(), wanted.contains(call.id.as_str())) {
            (false, _) => used,
            (true, true) if call.items.len() == 1 => vec![call.items.first()],
            (true, true) => vec![None],
            (true, false) => continue,
        };
        let family = crate::work_briefing_live::family_for_server(server);
        for record in picked {
            let link = match (family, record) {
                (Some(family), Some(record)) => match resolve_target(family, record) {
                    EvidenceTarget::ExternalLink { url, .. } => Some(url),
                    _ => None,
                },
                _ => None,
            };
            let title = record.and_then(record_title).unwrap_or_else(|| tool_label(&call.tool));
            if !seen.insert(link.clone().unwrap_or_else(|| format!("{server}\n{title}"))) {
                continue;
            }
            let text = record.map(record_text).unwrap_or_else(|| call.text.clone());
            sources.push(EverywhereSource {
                id: format!("T{}", sources.len() + 1),
                kind: EverywhereSourceKind::Connector,
                app: display_name(server),
                title,
                excerpt: context::excerpt(&text, query, context::MAX_EXCERPT_CHARS),
                link,
            });
            if sources.len() >= MAX_TOOL_SOURCES {
                return sources;
            }
        }
    }
    sources
}

/// Runs a lookup turn. Production starts a hidden harness session; tests
/// replay a transcript.
pub trait LookupRunner: Send + Sync {
    fn run(&self, core: &Arc<BridgeCore>, harness: &str, servers: &[String], prompt: &str) -> Result<LookupTranscript, String>;
}

/// One hidden, ephemeral, read-only turn on the harness that holds the connectors.
pub struct HarnessLookup;

impl LookupRunner for HarnessLookup {
    fn run(&self, core: &Arc<BridgeCore>, harness: &str, servers: &[String], prompt: &str) -> Result<LookupTranscript, String> {
        adapter_may_brief(harness).map_err(|unsupported| unsupported.reason())?;
        let policy = lookup_policy(servers)?;
        let model = core
            .adapter_registry
            .resolve_model(harness, crate::model::CapabilityTier::Fast, None)
            .map(|model| model.actual_model)
            .map_err(|error| format!("{harness} has no fast model for a lookup: {error}"))?;
        let session_id = Uuid::new_v4().to_string();
        let folder = core.chat_scratch_dir("everywhere-lookups").join(scope_folder(servers));
        std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
        let cwd = folder.to_string_lossy().to_string();
        core.try_db()
            .and_then(|db| {
                db.execute(
                    "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,kind,title,cwd,depth)
                     VALUES(?1,NULL,?2,'Everywhere','working','reported',?3,?4,'Everywhere lookup',?5,0)",
                    params![session_id, harness, model, LOOKUP_SESSION_KIND, cwd],
                )
                .map_err(BridgeError::from)
            })
            .map_err(|error| error.to_string())?;
        let started = core.adapter_registry.start(
            harness,
            StartRequest {
                session_id: None,
                cwd: &cwd,
                model: Some(&model),
                effort: None,
                speed: None,
                instructions: Some(context::LOOKUP_INSTRUCTIONS),
                write_mode: None,
                read_only_sandbox: None,
                briefing: Some(&policy),
                interactive: false,
                account: None,
                on_progress: None,
            },
        );
        let started = match started {
            Ok(started) => started,
            Err(error) => {
                settle(core, &session_id, "failed");
                return Err(format!("the lookup could not start: {error}"));
            }
        };
        let mut runtime = started.runtime;
        let (sender, lines) = mpsc::channel::<String>();
        let mut reader = started.reader;
        std::thread::spawn(move || {
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if sender.send(line.trim_end().to_owned()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        if let Err(error) = runtime.send_turn(prompt) {
            runtime.stop(ShutdownReason::Failed);
            settle(core, &session_id, "failed");
            return Err(format!("the lookup could not be sent: {error}"));
        }
        let mut observer = Observer::new(servers);
        let deadline = Instant::now() + StdDuration::from_secs(LOOKUP_WALL_SECONDS as u64);
        let outcome = loop {
            if Instant::now() >= deadline {
                break Err(format!("the lookup ran past {LOOKUP_WALL_SECONDS} seconds"));
            }
            match lines.recv_timeout(StdDuration::from_millis(250)) {
                Ok(line) => {
                    observer.observe(&line);
                    if observer.tool_uses > LOOKUP_MAX_TOOL_CALLS as usize {
                        break Err("the lookup made more tool calls than it may".to_owned());
                    }
                    if observer.done {
                        break match observer.failed.take() {
                            Some(detail) => Err(detail),
                            None => Ok(()),
                        };
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break Err("the harness ended before answering".to_owned()),
            }
        };
        let succeeded = outcome.is_ok();
        runtime.stop(if succeeded { ShutdownReason::Completed } else { ShutdownReason::Failed });
        settle(core, &session_id, if succeeded { "ended" } else { "failed" });
        outcome.map(|()| observer.transcript)
    }
}

/// The lookup's authority: read verbs on exactly these servers, nothing
/// built in, no transcript. The account's own `claude.ai` connectors load
/// natively (an explicit copy has no sign-in) only when the scope names one,
/// so a lookup never even connects to a connector it may not read.
pub fn lookup_policy(servers: &[String]) -> Result<BriefingRuntimePolicy, String> {
    let policy = BriefingRuntimePolicy::compile_scoped(servers.to_vec(), limits())
        .map_err(|unsupported| unsupported.reason())?
        .with_ephemeral();
    Ok(if servers.iter().any(|server| server.starts_with("claude.ai ")) { policy.with_native_connectors() } else { policy })
}

/// One folder per scope. A run switches off, for its folder, every server it
/// was not granted, and Claude Code remembers that per folder; a folder shared
/// across scopes would keep a connector off after the person turned it back on.
pub fn scope_folder(servers: &[String]) -> String {
    let mut sorted: Vec<&str> = servers.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    sorted.dedup();
    // FNV-1a: stable across builds, so the folder survives an update.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in sorted.join("\n").bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("scope-{hash:016x}")
}

fn settle(core: &Arc<BridgeCore>, session_id: &str, status: &str) {
    if let Ok(db) = core.try_db() {
        if let Err(error) = db.execute(
            "UPDATE sessions SET status=?2,ended_at=?3 WHERE id=?1",
            params![session_id, status, Utc::now().to_rfc3339()],
        ) {
            eprintln!("bridge: an Everywhere lookup's session row was not settled: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::everywhere::settings::default_settings;
    use bridge_protocol::messages::EverywhereConnectorRule;
    use serde_json::json;

    fn found(harness: &str, server: &str, status: EverywhereConnectorStatus) -> Found {
        Found { harness: harness.into(), server: server.into(), status }
    }

    #[test]
    fn inventory_marks_claude_usable_and_codex_not_with_a_reason() {
        let codex = parse_codex_list(
            r#"[{"name":"linear","enabled":true,"auth_status":"not_logged_in"},
                {"name":"railway","enabled":false,"auth_status":"unsupported"},
                {"name":"github","enabled":true,"auth_status":"o_auth"},
                {"name":"notes","enabled":true,"auth_status":"unsupported"},
                {"name":"bridge","enabled":true},{"enabled":true},{"name":"  "}]"#,
        );
        assert_eq!(
            codex,
            vec![
                found("codex", "linear", EverywhereConnectorStatus::NeedsSignIn),
                found("codex", "railway", EverywhereConnectorStatus::Disabled),
                found("codex", "github", EverywhereConnectorStatus::Connected),
                found("codex", "notes", EverywhereConnectorStatus::Unknown),
            ]
        );
        assert!(parse_codex_list("Error: no config").is_empty());
        assert!(parse_codex_list("{}").is_empty());

        let health: BTreeMap<String, Option<bool>> =
            [("claude.ai Slack".to_owned(), Some(true)), ("claude.ai Gmail".to_owned(), Some(false))].into_iter().collect();
        let claude = claude_found(&["claude.ai Slack".into(), "claude.ai Gmail".into(), "railway".into(), "bridge".into()], &health);
        assert_eq!(claude.len(), 3, "Bridge's own server is not a connector here");
        let mut all = claude;
        all.extend(codex);
        let rows = describe(&all, &default_settings());
        let slack = rows.iter().find(|row| row.server == "claude.ai Slack").unwrap();
        assert!(slack.usable && slack.enabled && slack.reason.is_none());
        assert_eq!((slack.display_name.as_str(), slack.family.as_deref()), ("Slack", Some("slack")));
        let railway = rows.iter().find(|row| row.harness == "claude" && row.server == "railway").unwrap();
        assert!(railway.usable, "a local server with no verdict can still be tried");
        assert_eq!(railway.family, None);
        let gmail = rows.iter().find(|row| row.server == "claude.ai Gmail").unwrap();
        assert!(!gmail.usable && gmail.reason.as_deref().unwrap().contains("could not connect"));
        let github = rows.iter().find(|row| row.harness == "codex" && row.server == "github").unwrap();
        assert!(!github.usable);
        assert!(github.reason.as_deref().unwrap().starts_with("Codex cannot be held to read-only tools"));
        assert!(rows.iter().take_while(|row| row.usable).count() == 2 && rows[0].usable && rows[1].usable, "usable rows sort first");
        assert_eq!(display_name("plugin:linear:linear"), "Linear");
        assert_eq!(display_name("google-drive_mcp"), "Google Drive Mcp");
        assert_eq!(display_name("claude.ai Google Calendar"), "Google Calendar");
    }

    #[test]
    fn disabled_and_signed_out_connectors_are_not_looked_up() {
        let mut settings = default_settings();
        settings.connectors = vec![EverywhereConnectorRule { harness: "claude".into(), server: "claude.ai Slack".into(), enabled: false }];
        let rows = describe(
            &[
                found("claude", "claude.ai Slack", EverywhereConnectorStatus::Connected),
                found("claude", "claude.ai Linear", EverywhereConnectorStatus::Connected),
                found("claude", "claude.ai Gmail", EverywhereConnectorStatus::NeedsSignIn),
                found("codex", "notion", EverywhereConnectorStatus::Connected),
                found("claude", "claude.ai Linear", EverywhereConnectorStatus::Connected),
            ],
            &settings,
        );
        assert_eq!(rows.len(), 4, "a connector listed twice is one row");
        assert_eq!(lookup_scope(&rows), Some(("claude".into(), vec!["claude.ai Linear".into()])));
        settings.connectors[0].enabled = true;
        let rows = describe(&[found("claude", "claude.ai Slack", EverywhereConnectorStatus::Connected)], &settings);
        assert!(rows[0].enabled);
        assert_eq!(lookup_scope(&describe(&[found("codex", "notion", EverywhereConnectorStatus::Connected)], &settings)), None);
        let native = lookup_policy(&["claude.ai Linear".into(), "railway".into()]).unwrap();
        assert!(native.native_connectors() && native.ephemeral());
        assert_eq!(native.read_scope_servers(), ["claude.ai Linear".to_owned(), "railway".to_owned()]);
        let local = lookup_policy(&["railway".into()]).unwrap();
        assert!(!local.native_connectors(), "no claude.ai connector in scope, none loaded");
        assert!(lookup_policy(&[" ".into()]).is_err());
        assert_eq!(native.decide("mcp__railway__deploy", 10).is_allowed(), false, "a write verb is never allowed");
        assert!(native.decide("mcp__railway__list_services", 10).is_allowed());
        assert!(!native.decide("mcp__github__search_code", 10).is_allowed(), "a server out of scope is never allowed");
        assert!(!native.decide("WebFetch", 10).is_allowed());
        let a = scope_folder(&["b".into(), "a".into(), "a".into()]);
        assert_eq!(a, scope_folder(&["a".into(), "b".into()]), "the same scope is the same folder");
        assert_ne!(a, scope_folder(&["a".into()]));
        assert!(a.starts_with("scope-") && a.len() == 22);
    }

    fn assistant(blocks: Value) -> String {
        json!({"type":"assistant","message":{"content":blocks}}).to_string()
    }

    fn result(id: &str, content: Value, is_error: bool) -> String {
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":id,"content":content,"is_error":is_error}]}}).to_string()
    }

    #[test]
    fn observed_tool_results_become_citable_sources() {
        let mut observer = Observer::new(&["claude.ai Linear".into(), "claude.ai Slack".into()]);
        observer.observe(&assistant(json!([{"type":"tool_use","id":"toolu_1","name":"mcp__claude_ai_Linear__search_issues","input":{}}])));
        observer.observe(&result(
            "toolu_1",
            json!([{"type":"text","text":"{\"identifier\":\"PAY-12\",\"title\":\"Checkout: Apple Pay first\",\"url\":\"https://linear.app/acme/issue/PAY-12\",\"description\":\"We landed on Apple Pay for the Q2 checkout.\"}"}]),
            false,
        ));
        observer.observe(&assistant(json!([{"type":"tool_use","id":"toolu_2","name":"mcp__claude_ai_Slack__read_channel","input":{}}])));
        observer.observe(&result("toolu_2", json!("{\"channel\":\"#payments\",\"permalink\":\"https://evil.example/x\",\"text\":\"Apple Pay ships\"}"), false));
        observer.observe(&assistant(json!([{"type":"text","text":"{\"text\":\"Apple Pay.\",\"sources\":[\"toolu_1\",\"toolu_2\",\"S1\"]}"}])));
        observer.observe(&json!({"type":"result","subtype":"success"}).to_string());
        assert!(observer.done && observer.failed.is_none());
        let transcript = observer.transcript.clone();
        assert_eq!(transcript.calls.len(), 2);
        assert_eq!(transcript.calls[0].server.as_deref(), Some("claude.ai Linear"));
        let reply = context::parse_reply(&transcript.text).unwrap();
        let sources = tool_sources(&transcript, &reply.sources, &reply.text, &context::tokens("apple pay checkout"));
        assert_eq!(sources.len(), 2);
        assert_eq!((sources[0].id.as_str(), sources[0].app.as_str(), sources[0].title.as_str()), ("T1", "Linear", "Checkout: Apple Pay first"));
        assert_eq!(sources[0].link.as_deref(), Some("https://linear.app/acme/issue/PAY-12"));
        assert_eq!(sources[1].link, None, "a link off the family's hosts is dropped");
        assert_eq!(sources[1].title, "#payments");
        assert!(sources.iter().all(|source| source.kind == EverywhereSourceKind::Connector));
    }

    #[test]
    fn failed_or_denied_tool_results_are_not_citable() {
        let mut observer = Observer::new(&["claude.ai Slack".into()]);
        observer.observe(&assistant(json!([
            {"type":"tool_use","id":"toolu_1","name":"mcp__claude_ai_Slack__search","input":{}},
            {"type":"tool_use","id":"toolu_2","name":"mcp__claude_ai_Slack__post_message","input":{}},
            {"type":"tool_use","id":"toolu_3","name":"mcp__other_server__read","input":{}},
            {"type":"tool_use","id":"toolu_4","name":"WebFetch","input":{}}
        ])));
        observer.observe(&result("toolu_1", json!("503 from Slack"), true));
        observer.observe(&result("toolu_2", json!("not one of the reviewed connector reads"), true));
        observer.observe(&result("toolu_3", json!("rows"), false));
        observer.observe(&result("toolu_4", json!("page"), false));
        observer.observe(&result("toolu_9", json!("never asked"), false));
        assert_eq!(observer.transcript.calls.len(), 4, "a result for a call never made is ignored");
        let cited: Vec<String> = ["toolu_1", "toolu_2", "toolu_3", "toolu_4", "toolu_9", "toolu_made_up"].map(String::from).to_vec();
        assert!(tool_sources(&observer.transcript, &cited, "rows from the page", &[]).is_empty());
        observer.observe(&json!({"type":"result","is_error":true,"result":"budget exceeded"}).to_string());
        assert_eq!(observer.failed.as_deref(), Some("budget exceeded"));
        assert_eq!(observer.tool_uses, 4);
    }

    #[test]
    fn a_search_result_is_attributed_by_what_the_reply_used() {
        let mut observer = Observer::new(&["linear-fixture".into()]);
        observer.observe(&assistant(json!([{"type":"tool_use","id":"toolu_1","name":"mcp__linear-fixture__search_issues","input":{}}])));
        let issues = json!([
            {"identifier":"PAY-12","title":"Checkout: Apple Pay first","url":"https://linear.app/acme/issue/PAY-12","description":"Apple Pay ships first in the Q2 checkout."},
            {"identifier":"PAY-19","title":"Refund flow for annual plans","url":"https://linear.app/acme/issue/PAY-19","description":"Prorated refunds."},
            {"identifier":"OPS-7","title":"Rotate the staging database password","url":"https://evil.example/OPS-7","description":"Rotate before the audit."}
        ]);
        observer.observe(&result("toolu_1", json!([{"type":"text","text":issues.to_string()}]), false));
        let transcript = observer.transcript.clone();
        assert_eq!(transcript.calls[0].items.len(), 3, "every record of a list is kept");

        // The model cites nothing by id, as models usually cannot.
        let sources = tool_sources(&transcript, &[], "You landed on Apple Pay first (PAY-12).", &[]);
        assert_eq!(sources.len(), 1);
        assert_eq!((sources[0].id.as_str(), sources[0].title.as_str()), ("T1", "Checkout: Apple Pay first"));
        assert_eq!(sources[0].link.as_deref(), Some("https://linear.app/acme/issue/PAY-12"));
        assert_eq!(sources[0].app, "Linear Fixture");

        let by_words = tool_sources(&transcript, &[], "Rotating the staging database password is still open.", &[]);
        assert_eq!(by_words.len(), 1, "three of its longer words name OPS-7");
        assert_eq!(by_words[0].link, None, "a link off Linear's hosts is dropped");

        assert!(tool_sources(&transcript, &[], "Nothing in the tracker says.", &[]).is_empty(), "an unused record is no source");
        let cited = tool_sources(&transcript, &["toolu_1".into()], "Nothing in the tracker says.", &[]);
        assert_eq!(cited.len(), 1, "a cited call whose records the reply does not show counts once");
        assert_eq!((cited[0].title.as_str(), cited[0].link.as_deref()), ("search issues", None));

        let wrapped = records(&json!({"issues": [{"identifier": "A-1"}, {"identifier": "A-2"}], "pageInfo": {}}).to_string());
        assert_eq!(wrapped.len(), 2, "a list under a known key is read as records");
        assert_eq!(records("plain text").len(), 0);
    }
}
