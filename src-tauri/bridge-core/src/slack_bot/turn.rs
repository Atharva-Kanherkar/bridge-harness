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
/// Slack keeps a card's id in a block id of at most 255 characters.
const ID_CHARS: usize = 200;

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

/// What a step of the agent is called.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Words {
    /// What anybody may read: no file, search or command.
    pub plain: String,
    /// With the file, search or command, for the owner alone.
    pub detail: String,
    /// The plain words for several steps alike, `{}` their number.
    pub many: Option<&'static str>,
}

/// A step of the agent, such as a tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Step {
    Started { id: String, words: Words },
    Ended { id: String, failed: bool },
}

const APPROVAL: &str = "approval";

/// What Slack is told while a turn runs.
pub(super) trait Watch {
    /// A step started or ended. Each comes once, in order.
    fn step(&mut self, step: &Step);
    /// Text the agent wrote just now in its message `message`.
    fn said(&mut self, _message: &str, _text: &str) {}
    /// Some of the agent's text never arrived.
    fn lost(&mut self) {}
    /// Called once each time the turn is looked at.
    fn looked(&mut self) {}
}

impl<F: FnMut(&Step)> Watch for F {
    fn step(&mut self, step: &Step) {
        self(step);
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
    let (mut read, mut waiting) = (baseline, false);
    loop {
        heard(&mut live, session_id, progress);
        let (completed, status, steps) = {
            let db = database(core);
            (completed(&db, session_id, baseline)?, chats::status_of(&db, session_id)?, steps(&db, session_id, read)?)
        };
        for (sequence, step) in steps {
            read = sequence;
            progress.step(&step);
        }
        if waiting != (status.as_deref() == Some("waiting")) {
            waiting = !waiting;
            progress.step(&if waiting {
                let plain = "Waiting for your approval in Bridge".to_owned();
                Step::Started { id: APPROVAL.into(), words: Words { detail: plain.clone(), plain, many: None } }
            } else {
                Step::Ended { id: APPROVAL.into(), failed: false }
            });
        }
        progress.looked();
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

/// The steps that started or ended after `after`, with the sequence of each.
fn steps(db: &Connection, session_id: &str, after: i64) -> Result<Vec<(i64, Step)>, BridgeError> {
    let mut query = db.prepare(
        "SELECT sequence, kind, payload FROM session_entries WHERE session_id=?1 AND sequence>?2
         AND kind IN ('tool.started','command.started','file_change.started','tool.completed','command.completed','file_change.completed')
         ORDER BY sequence",
    )?;
    let rows = query.query_map(params![session_id, after], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?;
    let mut steps = Vec::new();
    for row in rows {
        let (sequence, kind, payload) = row?;
        let payload: Value = serde_json::from_str(&payload).unwrap_or_default();
        let id = payload["itemId"].as_str().filter(|id| !id.is_empty() && id.len() <= ID_CHARS).map_or_else(|| format!("step-{sequence}"), str::to_owned);
        let step = if kind.ends_with(".started") { Step::Started { id, words: describe(&payload) } } else { Step::Ended { id, failed: payload["status"] == "failed" } };
        steps.push((sequence, step));
    }
    Ok(steps)
}

/// A tool call in words a person outside Bridge understands.
fn describe(event: &Value) -> Words {
    let title = event["title"].as_str().unwrap_or_default();
    let name = title.rsplit("__").next().unwrap_or(title);
    let input = &event["data"]["input"];
    let detail = |key: &str| {
        let text = crate::history_tools::scrub(input[key].as_str().unwrap_or_default().trim());
        let line = text.lines().next().unwrap_or_default();
        let cut: String = line.chars().take(DETAIL_CHARS).collect();
        if cut.len() < line.len() { format!("{cut}…") } else { cut }
    };
    let same = |plain: &str| Words { plain: plain.into(), detail: plain.into(), many: None };
    let with = |verb: &str, detail: String, plain: &str, many: &'static str| Words {
        plain: plain.into(),
        detail: if detail.is_empty() { plain.to_owned() } else { format!("{verb} {detail}") },
        many: Some(many),
    };
    let file = || detail("file_path").rsplit('/').next().unwrap_or_default().to_owned();
    match name {
        "slack_thread" | "slack_messages" => same("Reading Slack messages"),
        "slack_search" => with("Searching Slack for", detail("query"), "Searching Slack", "Searching Slack {} times"),
        "slack_channels" => same("Looking at the Slack channels"),
        "project_list" | "project_files" => same("Looking through the project"),
        "project_search" => with("Searching the project for", detail("query"), "Searching the project", "Searching the project {} times"),
        "project_read" => with("Reading", detail("path"), "Reading a file", "Reading {} files"),
        "project_log" => same("Reading the project's history"),
        "notes_search" | "notes_read" => same("Reading your notes"),
        "memory_search" => same("Checking your Bridge memory"),
        "chats_search" | "chats_read" => same("Reading your earlier chats"),
        "work_status" => same("Checking what runs in Bridge"),
        "work_plan" => same("Writing a plan"),
        "Read" => with("Reading", file(), "Reading a file", "Reading {} files"),
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => with("Editing", file(), "Editing a file", "Editing {} files"),
        "Grep" | "Glob" => with("Searching for", detail("pattern"), "Searching the project", "Searching the project {} times"),
        "Bash" => with("Running", detail("command"), "Running a command", "Running {} commands"),
        _ => same("Working on it"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn progress_names_the_work_and_not_the_tool() {
        let say = |title: &str, input: Value| describe(&json!({ "title": title, "data": { "input": input } }));
        let detail = |title: &str, input: Value| say(title, input).detail;
        assert_eq!(detail("mcp__bridge__project_search", json!({ "query": "claim limit" })), "Searching the project for claim limit");
        assert_eq!(detail("mcp__bridge__project_read", json!({ "path": "src/a.rs" })), "Reading src/a.rs");
        assert_eq!(detail("mcp__bridge__project_read", json!({})), "Reading a file");
        assert_eq!(detail("Edit", json!({ "file_path": "/Users/me/work/src/a.rs" })), "Editing a.rs");
        assert_eq!(detail("Bash", json!({ "command": "cargo test\nrm x" })), "Running cargo test");
        assert_eq!(say("mcp__other__thing", json!({})), Words { plain: "Working on it".into(), detail: "Working on it".into(), many: None });
        let search = say("Grep", json!({ "pattern": "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }));
        assert!(!search.detail.contains("abcdefgh"), "a secret in a search is blanked: {}", search.detail);
        assert_eq!((search.plain.as_str(), search.many), ("Searching the project", Some("Searching the project {} times")));
        assert_eq!(say("Bash", json!({ "command": "rm -rf build" })).plain, "Running a command", "the plain words name no command");
    }

    #[test]
    fn every_step_since_the_question_is_read_once_and_in_order() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE session_entries(session_id TEXT, sequence INTEGER, kind TEXT, payload TEXT)").unwrap();
        let rows = [
            (1, "tool.started", json!({ "itemId": "old", "title": "Read" })),
            (2, "tool.started", json!({ "itemId": "a", "title": "Read", "data": { "input": { "file_path": "/x/a.rs" } } })),
            (3, "assistant.message", json!({ "text": "hi" })),
            (4, "command.started", json!({ "title": "Bash" })),
            (5, "tool.completed", json!({ "itemId": "a", "status": "failed", "data": { "content": "the file's text" } })),
            (6, "command.completed", json!({ "status": "completed" })),
            (7, "file_change.completed", json!({ "itemId": "b", "status": "stopped" })),
            (8, "tool.started", json!({ "itemId": "x".repeat(ID_CHARS + 1), "title": "Write" })),
        ];
        for (sequence, kind, payload) in rows {
            db.execute("INSERT INTO session_entries VALUES('s',?1,?2,?3)", params![sequence, kind, payload.to_string()]).unwrap();
        }
        db.execute("INSERT INTO session_entries VALUES('other',9,'tool.started','{}')", []).unwrap();
        let found = steps(&db, "s", 1).unwrap();
        let sequences: Vec<i64> = found.iter().map(|(sequence, _)| *sequence).collect();
        assert_eq!(sequences, [2, 4, 5, 6, 7, 8]);
        let read = Words { plain: "Reading a file".into(), detail: "Reading a.rs".into(), many: Some("Reading {} files") };
        assert_eq!(found[0].1, Step::Started { id: "a".into(), words: read });
        assert!(matches!(&found[1].1, Step::Started { id, .. } if id == "step-4"), "a row without an id gets one: {:?}", found[1]);
        assert_eq!(found[2].1, Step::Ended { id: "a".into(), failed: true });
        assert_eq!(found[3].1, Step::Ended { id: "step-6".into(), failed: false });
        assert_eq!(found[4].1, Step::Ended { id: "b".into(), failed: false }, "only a failure fails");
        assert!(matches!(&found[5].1, Step::Started { id, .. } if id == "step-8"), "an id too long for Slack is replaced");
        assert!(steps(&db, "s", 8).unwrap().is_empty());
    }
}
