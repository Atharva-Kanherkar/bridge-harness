//! One turn of an agent, watched from Slack until it ends.

use super::{chats, locked};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(300);
/// A provider that just started may not be in the list of processes yet.
const START_GRACE: Duration = Duration::from_secs(5);
const DETAIL_CHARS: usize = 80;

/// What Slack needs to reach a turn that runs now.
#[derive(Default)]
pub(super) struct Turn {
    /// Lets the agent search Slack as the person who asked may.
    pub search_token: Option<String>,
    pub stop: Arc<AtomicBool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum End {
    Answered(String),
    /// The agent's own words for what went wrong, when it had any.
    Failed(Option<String>),
    Stopped,
    TimedOut,
}

/// Which agent takes the turn.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Agent {
    /// A chat this module opened.
    Own,
    /// One of the person's own Bridge chats. It goes on after the limit.
    Chat,
}

/// What Slack is told while a turn runs.
pub(super) trait Watch {
    /// What the agent does now, each time that changes.
    fn doing(&mut self, doing: &str);
    /// Text the agent wrote just now in its message `message`.
    fn said(&mut self, _message: &str, _text: &str) {}
    /// Some of the agent's text never arrived.
    fn lost(&mut self) {}
    /// Called once each time the turn is looked at.
    fn looked(&mut self) {}
}

impl<F: FnMut(&str)> Watch for F {
    fn doing(&mut self, doing: &str) {
        self(doing);
    }
}

/// Ask the turn in `session_id` to stop. False when none runs.
pub(super) fn stop(core: &BridgeCore, session_id: &str) -> bool {
    locked(&core.slack.turns).get(session_id).map(|turn| turn.stop.store(true, Ordering::SeqCst)).is_some()
}

/// Give `text` to the agent and wait for the end of its turn, telling
/// `progress` what happens.
pub(super) fn run(
    core: &Arc<BridgeCore>,
    session_id: &str,
    text: String,
    agent: Agent,
    limit: Duration,
    search_token: Option<String>,
    progress: &mut dyn Watch,
) -> Result<End, BridgeError> {
    let stop = Arc::new(AtomicBool::new(false));
    locked(&core.slack.turns).insert(session_id.to_owned(), Turn { search_token, stop: stop.clone() });
    let end = watch(core, session_id, text, agent, limit, &stop, progress);
    locked(&core.slack.turns).remove(session_id);
    end
}

fn watch(
    core: &Arc<BridgeCore>,
    session_id: &str,
    text: String,
    agent: Agent,
    limit: Duration,
    stop: &AtomicBool,
    progress: &mut dyn Watch,
) -> Result<End, BridgeError> {
    let baseline = crate::workflow_run::max_sequence(&database(core), session_id)?;
    let mut live = core.events.subscribe();
    submit(core, session_id, text, agent)?;
    let started = Instant::now();
    let mut shown = String::new();
    loop {
        heard(&mut live, session_id, progress);
        progress.looked();
        let (completed, status, doing) = {
            let db = database(core);
            (completed(&db, session_id, baseline)?, chats::status_of(&db, session_id)?, doing(&db, session_id, baseline)?)
        };
        if let Some(status) = completed {
            let said = crate::workflow_run::last_message(&database(core), session_id, baseline)?;
            if stop.load(Ordering::SeqCst) {
                return Ok(End::Stopped);
            }
            let failed = status.is_some_and(|status| status == "failed" || status.starts_with("error"));
            return Ok(match said {
                Some(said) if !failed => End::Answered(said),
                said => End::Failed(said.or(reason(&database(core), session_id, baseline)?)),
            });
        }
        if stop.load(Ordering::SeqCst) {
            halt(core, session_id);
            return Ok(End::Stopped);
        }
        if started.elapsed() >= limit || core.is_retired() {
            if agent == Agent::Own {
                halt(core, session_id);
            }
            return Ok(End::TimedOut);
        }
        let busy = matches!(status.as_deref(), Some("working" | "waiting" | "checkpointing"));
        let alive = core.adapters.lock().unwrap_or_else(PoisonError::into_inner).contains_key(session_id);
        if !busy && !alive && started.elapsed() > START_GRACE {
            let db = database(core);
            let said = crate::workflow_run::last_message(&db, session_id, baseline)?;
            return Ok(End::Failed(said.or(reason(&db, session_id, baseline)?)));
        }
        let doing = if status.as_deref() == Some("waiting") { Some("Waiting for your approval in Bridge".to_owned()) } else { doing };
        if let Some(doing) = doing.filter(|doing| *doing != shown) {
            progress.doing(&doing);
            shown = doing;
        }
        std::thread::sleep(POLL);
    }
}

/// Hand on the text the agent streamed since the last look. Thinking is not
/// text and stays out.
fn heard(live: &mut crate::events::EventReceiver, session_id: &str, progress: &mut dyn Watch) {
    loop {
        match live.poll() {
            Ok(Some(crate::events::CoreEvent::Agent(event))) => {
                if event.session_id == session_id && event.sequence == 0 && event.kind == "message.delta" && event.role.as_deref() == Some("assistant") {
                    if let Some(text) = event.text.as_deref() {
                        progress.said(event.item_id.as_deref().unwrap_or_default(), text);
                    }
                }
            }
            Ok(Some(_)) => {}
            Ok(None) | Err(crate::events::ReceiveError::Closed) => return,
            Err(crate::events::ReceiveError::Lagged(_)) => progress.lost(),
        }
    }
}

fn database(core: &BridgeCore) -> crate::runtime::DbGuard<'_> {
    core.db.lock().unwrap_or_else(PoisonError::into_inner)
}

fn submit(core: &Arc<BridgeCore>, session_id: &str, text: String, agent: Agent) -> Result<(), BridgeError> {
    #[cfg(test)]
    if let Some(fake) = core.slack.agent.get() {
        fake(core, session_id, &text);
        return Ok(());
    }
    // An agent with no way to look invents what it would have found.
    if agent == Agent::Own && !crate::mcp_apps::ServerLaunch::for_session(Some(session_id)).is_some_and(|server| !server.env.is_empty()) {
        return Err(BridgeError::Invalid("its tools for reading Slack and your projects did not start. Quit Bridge, open it, then ask again.".into()));
    }
    match agent {
        Agent::Own => crate::live_turn::submit_workflow_turn(core, session_id.to_owned(), text),
        Agent::Chat => crate::live_turn::submit_input(core, session_id.to_owned(), text),
    }
    .map(drop)
}

/// End the agent's process. Its chat and files stay.
pub(super) fn halt(core: &Arc<BridgeCore>, session_id: &str) {
    if let Err(error) = crate::live_turn::stop_session(core, session_id.to_owned()) {
        eprintln!("[bridge] the Slack bot could not stop an agent: {error}");
    }
}

fn completed(db: &Connection, session_id: &str, baseline: i64) -> Result<Option<Option<String>>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT json_extract(payload,'$.status') FROM session_entries WHERE session_id=?1 AND sequence>?2 AND kind='turn.completed' ORDER BY sequence LIMIT 1",
            params![session_id, baseline],
            |row| row.get(0),
        )
        .optional()?)
}

/// What the provider gave as the result of a turn in which the agent said
/// nothing, such as a plan at its limit.
fn reason(db: &Connection, session_id: &str, baseline: i64) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT TRIM(COALESCE(json_extract(payload,'$.data.result'),json_extract(payload,'$.text'))) AS said FROM session_entries
             WHERE session_id=?1 AND sequence>?2 AND kind IN ('turn.completed','error') AND said<>'' ORDER BY sequence DESC LIMIT 1",
            params![session_id, baseline],
            |row| row.get(0),
        )
        .optional()?)
}

fn doing(db: &Connection, session_id: &str, baseline: i64) -> Result<Option<String>, BridgeError> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM session_entries WHERE session_id=?1 AND sequence>?2 AND kind IN ('tool.started','command.started','file_change.started')
             ORDER BY sequence DESC LIMIT 1",
            params![session_id, baseline],
            |row| row.get(0),
        )
        .optional()?;
    Ok(payload.and_then(|payload| serde_json::from_str(&payload).ok()).map(|payload: Value| describe(&payload)))
}

/// A tool call in words a person outside Bridge understands.
fn describe(event: &Value) -> String {
    let title = event["title"].as_str().unwrap_or_default();
    let name = title.rsplit("__").next().unwrap_or(title);
    let input = &event["data"]["input"];
    let detail = |key: &str| {
        let text = crate::history_tools::scrub(input[key].as_str().unwrap_or_default().trim());
        let line = text.lines().next().unwrap_or_default();
        let cut: String = line.chars().take(DETAIL_CHARS).collect();
        if cut.len() < line.len() { format!("{cut}…") } else { cut }
    };
    let with = |verb: &str, detail: String, plain: &str| if detail.is_empty() { plain.to_owned() } else { format!("{verb} {detail}") };
    let file = || detail("file_path").rsplit('/').next().unwrap_or_default().to_owned();
    match name {
        "slack_thread" | "slack_messages" => "Reading Slack messages".into(),
        "slack_search" => with("Searching Slack for", detail("query"), "Searching Slack"),
        "slack_channels" => "Looking at the Slack channels".into(),
        "project_list" | "project_files" => "Looking through the project".into(),
        "project_search" => with("Searching the project for", detail("query"), "Searching the project"),
        "project_read" => with("Reading", detail("path"), "Reading a file"),
        "project_log" => "Reading the project's history".into(),
        "notes_search" | "notes_read" => "Reading your notes".into(),
        "memory_search" => "Checking your Bridge memory".into(),
        "chats_search" | "chats_read" => "Reading your earlier chats".into(),
        "work_status" => "Checking what runs in Bridge".into(),
        "work_plan" => "Writing a plan".into(),
        "Read" => with("Reading", file(), "Reading a file"),
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => with("Editing", file(), "Editing files"),
        "Grep" | "Glob" => with("Searching for", detail("pattern"), "Searching the project"),
        "Bash" => with("Running", detail("command"), "Running a command"),
        _ => "Working on it".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn progress_names_the_work_and_not_the_tool() {
        let say = |title: &str, input: Value| describe(&json!({ "title": title, "data": { "input": input } }));
        assert_eq!(say("mcp__bridge__project_search", json!({ "query": "claim limit" })), "Searching the project for claim limit");
        assert_eq!(say("mcp__bridge__project_read", json!({ "path": "src/a.rs" })), "Reading src/a.rs");
        assert_eq!(say("mcp__bridge__project_read", json!({})), "Reading a file");
        assert_eq!(say("Edit", json!({ "file_path": "/Users/me/work/src/a.rs" })), "Editing a.rs");
        assert_eq!(say("Bash", json!({ "command": "cargo test\nrm x" })), "Running cargo test");
        assert_eq!(say("mcp__other__thing", json!({})), "Working on it");
    }
}
