//! Chats whose agent works on a cloud computer.
//!
//! Such a chat is an ordinary chat in every way but one: no agent runs here.
//! A Bridge of its own runs on the cloud computer, starts whichever agent the
//! chat uses, and writes down what happens in Bridge's own events.
//! [`CloudRuntime`] stands where the agent's process would, sends what the
//! person writes to the projects server (`cloud/projects/`), and hands those
//! events on. So history, tool cards, Stop and follow-ups are the ones every
//! chat has, for every agent.
//!
//! The agent does not need this computer. A chat that is busy when Bridge
//! quits stays busy, and [`start_maintenance`] picks it up at the next start,
//! from the last line it had read (`sessions.cloud_seen`).

use std::path::Path;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use bridge_protocol::messages as wire;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::agent::NormalizedEvent;
use crate::adapters::{AdapterRuntime, ChannelReader, InterruptRequest, ShutdownReason, StartedAdapter};
use crate::events::CoreEvent;
use crate::frame_queue::{bounded_frame_queue, FrameSender, QueueBudget};
use crate::runtime::BridgeCore;
use crate::BridgeError;

/// What a chat that cannot run in the cloud is told.
pub const UNSUPPORTED: &str = "Cloud chats are direct chats with Claude, Codex or OpenCode in a project, with no Auto mode, incognito or worktree";
/// What a cloud chat is told when it is moved to an agent that has no cloud.
pub const OTHER_AGENT: &str = "Cloud chats run on Claude, Codex or OpenCode. Start a new chat on this Mac to use another agent.";
const NO_CHECKPOINT: &str = "A cloud chat keeps its own context";

/// Agents the Bridge on a cloud computer can sign in and start.
pub(crate) fn runs(harness: &str) -> bool {
    matches!(harness, "claude" | "codex" | "opencode")
}

/// The type of a line that carries Bridge's own events.
const EVENTS: &str = "bridge";
/// The type of a line that carries something to remember.
const REMEMBER: &str = "bridge_memory";
/// What the other Bridge may add to a chat here. Everything it could ask for
/// is left out: nothing on a cloud computer gets an approval, a question or a
/// task on this one.
const SHOWN: [&str; 21] = [
    "turn.started", "turn.completed", "message.completed", "reasoning.completed", "command.started", "command.completed", "tool.started",
    "tool.completed", "file_change.started", "file_change.completed", "plan.updated", "todo.updated", "diff.updated", "subagent.started",
    "subagent.status", "subagent.completed", "usage.updated", "context.compacting", "context.compacted", "permission.denied", "error",
];

/// The events a line of a cloud chat carries. `None` for any other line, and
/// for one in a chat that runs here: no agent on this computer speaks for Bridge.
pub(crate) fn events(db: &Connection, session_id: &str, line: &Value) -> Option<Vec<NormalizedEvent>> {
    if line["type"] != EVENTS || !is_cloud(db, session_id).unwrap_or(false) {
        return None;
    }
    let text = |event: &Value, name: &str| event[name].as_str().map(str::to_owned);
    let events = line["events"].as_array().into_iter().flatten().filter_map(|event| {
        // A stored message is called after who wrote it.
        let kind = if event["kind"] == "assistant.message" { "message.completed" } else { event["kind"].as_str()? };
        let role = text(event, "role");
        (SHOWN.contains(&kind) && role.as_deref() != Some("user")).then(|| NormalizedEvent {
            kind: kind.to_owned(),
            item_id: text(event, "itemId"),
            role,
            status: text(event, "status"),
            title: text(event, "title"),
            text: text(event, "text"),
            data: Some(&event["data"]).filter(|data| data.is_object()).cloned().unwrap_or_else(|| json!({})),
        })
    });
    Some(events.collect())
}

fn line_of(events: Value) -> String {
    json!({ "type": EVENTS, "events": events }).to_string()
}

const LOOK_EVERY: Duration = Duration::from_millis(1_500);
const LONGEST_PAUSE: Duration = Duration::from_secs(20);
/// How long Stop waits for the cloud, so that the next message comes after it.
const STOP_WAIT: Duration = Duration::from_secs(5);
const SEND_TRIES: u32 = 3;
/// Failed looks in a row before the chat says so: about a minute.
const QUIET_FAILURES: u32 = 6;
const SIGNED_OUT: &str = "You are signed out of Bridge, so this chat cannot hear from its cloud computer. The agent works on without this app. Sign in under Settings, Account, and the chat catches up by itself.";
const CANNOT_HEAR: &str = "cannot be followed until you sign in to Bridge";
const OUT_OF_REACH: &str = "Bridge cannot reach the cloud right now. The agent works on without this app, and the chat catches up by itself.";

pub(crate) fn install(connection: &mut Connection) -> Result<(), BridgeError> {
    let transaction = connection.transaction()?;
    // Null for a chat that runs here; otherwise the last line read.
    crate::store::add_column_if_missing(&transaction, "sessions", "cloud_seen", "INTEGER")?;
    crate::cloud_pack::install(&transaction)?;
    transaction.commit()?;
    Ok(())
}

pub(crate) fn is_cloud(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    Ok(seen(db, session_id)?.is_some())
}

fn seen(db: &Connection, session_id: &str) -> Result<Option<i64>, BridgeError> {
    Ok(db.query_row("SELECT cloud_seen FROM sessions WHERE id=?1", params![session_id], |row| row.get(0)).optional()?.flatten())
}

/// Refuse the hidden turns Bridge runs to compact a chat it hosts.
pub(crate) fn refuse_checkpoint(db: &Connection, session_id: &str) -> Result<(), BridgeError> {
    if is_cloud(db, session_id)? {
        return Err(BridgeError::Invalid(NO_CHECKPOINT.into()));
    }
    Ok(())
}

/// Follow the cloud chats that were busy when Bridge last closed.
pub fn start_maintenance(core: Arc<BridgeCore>) {
    std::thread::spawn(move || {
        let busy = core.with_read(|db| {
            let mut statement = db.prepare("SELECT id FROM sessions WHERE cloud_seen IS NOT NULL AND status IN ('working','waiting')")?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            Ok::<_, BridgeError>(rows)
        });
        for session_id in busy.unwrap_or_default() {
            if let Err(error) = crate::live_turn::follow_cloud_chat(&core, &session_id) {
                eprintln!("[cloud-chat] could not follow {session_id}: {error}");
            }
        }
    });
}

/// The part of the server's answer about a chat that is read here.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct ChatView {
    phase: String,
    working: bool,
    lines: Vec<ChatLine>,
    /// The last line written before a message started new work.
    from: Option<i64>,
    requests: Vec<Request>,
}

/// A key or a website the agent asked for.
#[derive(Debug, Deserialize)]
struct Request {
    kind: String,
    name: String,
    /// The agent finishes without it, so the chat does not wait for it.
    #[serde(default)]
    optional: bool,
}

impl ChatView {
    /// What the agent waits for, as the end of a sentence about it.
    fn need(&self) -> Option<String> {
        match self.phase.as_str() {
            "signin" => Some("needs you to sign in".into()),
            "waiting" => {
                let named = |kind: &str| self.requests.iter().filter(|request| request.kind == kind && !request.optional).map(|request| request.name.as_str()).collect::<Vec<_>>();
                let wants = [("the key", "keys", named("key")), ("the website", "websites", named("site"))].into_iter().filter_map(|(one, many, names)| match names[..] {
                    [] => None,
                    [name] => Some(format!("{one} {name}")),
                    _ => Some(format!("{} {many}", names.len())),
                });
                let wants = wants.collect::<Vec<_>>().join(" and ");
                Some(if wants.is_empty() { "is waiting for your input".into() } else { format!("needs {wants}") })
            }
            _ => None,
        }
    }
}

#[derive(Debug, Deserialize)]
struct ChatLine {
    seq: i64,
    line: String,
}

/// The server's answers, so tests can stand in for it.
trait Cloud: Send {
    fn call(&self, verb: wire::CloudProjectsVerb, path: String, body: Option<Value>) -> Result<(u16, Value), String>;
}

struct Projects(Arc<BridgeCore>);

impl Cloud for Projects {
    fn call(&self, verb: wire::CloudProjectsVerb, path: String, body: Option<Value>) -> Result<(u16, Value), String> {
        crate::cloud_sync::projects::call(&self.0, &wire::CallCloudProjectsParams { verb, path, body })
            .map(|answer| (answer.status, answer.body))
            .map_err(|error| error.to_string())
    }
}

enum Command {
    Send(String),
    Stop(Option<Sender<()>>),
}

struct CloudRuntime {
    session_id: String,
    commands: Sender<Command>,
    current_turn: Arc<Mutex<Option<String>>>,
}

pub(crate) struct Launch<'a> {
    pub session_id: &'a str,
    pub harness: &'a str,
    pub cwd: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    /// Whether the agent is already at work, from before Bridge closed.
    pub working: bool,
}

pub(crate) fn start(core: &Arc<BridgeCore>, launch: Launch<'_>) -> Result<StartedAdapter, BridgeError> {
    let seen = seen(&core.db.lock().unwrap_or_else(PoisonError::into_inner), launch.session_id)?.unwrap_or(0);
    let repo = crate::github_surface::github_repository_name(Path::new(launch.cwd));
    let (frames, receiver, _metrics) = bounded_frame_queue(QueueBudget::default());
    let (commands, inbox) = channel();
    let mut follower = Follower {
        cloud: Projects(core.clone()),
        note: CoreNote(core.clone(), launch.session_id.to_owned()),
        session_id: launch.session_id.to_owned(),
        repo,
        harness: launch.harness.to_owned(),
        model: launch.model.map(str::to_owned),
        effort: launch.effort.map(str::to_owned),
        frames,
        seen,
        working: false,
        ended: true,
        failures: 0,
        told: false,
    };
    if launch.working {
        follower.begin();
    }
    std::thread::spawn(move || follower.run(&inbox, LOOK_EVERY));
    Ok(StartedAdapter {
        runtime: Box::new(CloudRuntime { session_id: launch.session_id.to_owned(), commands, current_turn: Arc::default() }),
        reader: Box::new(ChannelReader::new(receiver)),
        startup_messages: Vec::new(),
        skills_dropped: false,
    })
}

impl CloudRuntime {
    fn tell(&self, command: Command) -> Result<(), BridgeError> {
        self.commands.send(command).map_err(|_| BridgeError::Adapter("This cloud chat is no longer followed".into()))
    }
}

impl AdapterRuntime for CloudRuntime {
    /// There is none here, and the launch keeps no process claim for a cloud chat.
    fn process_id(&self) -> u32 {
        0
    }
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }
    fn current_turn(&self) -> Arc<Mutex<Option<String>>> {
        self.current_turn.clone()
    }
    /// What Bridge knows about this computer means nothing on the other one.
    fn supports_trusted_turn_context(&self) -> bool {
        false
    }
    fn send_turn(&self, text: &str) -> Result<(), BridgeError> {
        self.tell(Command::Send(text.to_owned()))
    }
    fn interrupt(&self) -> Result<(), BridgeError> {
        self.tell(Command::Stop(None))
    }
    fn interrupt_request(&self) -> Option<InterruptRequest> {
        let commands = self.commands.clone();
        Some(Box::new(move || commands.send(Command::Stop(None)).map_err(|_| BridgeError::Adapter("This cloud chat is no longer followed".into()))))
    }
    fn respond(&self, _request_id: Value, _decision: &str) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("A cloud chat asks in its own cards".into()))
    }
    /// Only a person's Stop reaches the agent. Everything else is this
    /// computer letting go of a chat that goes on without it.
    fn stop(&mut self, reason: ShutdownReason) {
        if matches!(reason, ShutdownReason::UserStopped | ShutdownReason::UserCancelled) {
            let (done, stopped) = channel();
            if self.tell(Command::Stop(Some(done))).is_ok() {
                stopped.recv_timeout(STOP_WAIT).ok();
            }
        }
        self.commands = channel().0;
    }
}

/// What the follower tells Bridge besides the chat's lines.
trait Note: Send {
    /// What the chat's agent takes along.
    fn pack(&self) -> Value;
    fn remember(&self, proposal: &Value);
    fn seen(&self, seq: i64);
    /// What the agent waits for the person to do, if anything.
    fn waiting(&self, need: Option<&str>);
}

struct CoreNote(Arc<BridgeCore>, String);

impl Note for CoreNote {
    fn pack(&self) -> Value {
        let pack = self.0.with_read(|db| crate::cloud_pack::for_session(db, &self.1));
        pack.ok().and_then(|pack| serde_json::to_value(pack).ok()).unwrap_or(Value::Null)
    }
    fn remember(&self, proposal: &Value) {
        let field = |name: &str| proposal[name].as_str().unwrap_or_default();
        let new = self.0.db.lock().is_ok_and(|db| crate::cloud_pack::propose(&db, &self.1, field("body"), field("kind"), field("rationale")));
        if new {
            self.0.events.publish(CoreEvent::StateChanged);
        }
    }
    fn seen(&self, seq: i64) {
        if let Ok(db) = self.0.db.lock() {
            db.execute("UPDATE sessions SET cloud_seen=?2 WHERE id=?1 AND cloud_seen<?2", params![self.1, seq]).ok();
        }
    }
    fn waiting(&self, need: Option<&str>) {
        let changed = self.0.db.lock().map_err(|_| BridgeError::Invalid("the store lock was poisoned".into())).and_then(|db| set_waiting(&db, &self.1, need));
        match changed {
            Ok((status, notice)) => {
                if status {
                    self.0.events.publish(CoreEvent::StateChanged);
                }
                if notice {
                    self.0.events.publish(CoreEvent::AttentionChanged);
                }
            }
            Err(error) => eprintln!("[cloud-chat] could not say what {} waits for: {error}", self.1),
        }
    }
}

/// The agent waits for the person, so the chat says so in every list and the
/// person gets a notice. Returns whether the status and the notices changed.
fn set_waiting(db: &Connection, session_id: &str, need: Option<&str>) -> Result<(bool, bool), BridgeError> {
    let (from, to) = if need.is_some() { ("working", "waiting") } else { ("waiting", "working") };
    let transaction = db.unchecked_transaction()?;
    let status = transaction.execute("UPDATE sessions SET status=?3 WHERE id=?1 AND status=?2", params![session_id, from, to])? > 0;
    let notice = crate::attention::waits_elsewhere(&transaction, session_id, need)?;
    transaction.commit()?;
    Ok((status, notice))
}

struct Follower<C, N> {
    cloud: C,
    note: N,
    session_id: String,
    /// `owner/name` on GitHub, when the project has one.
    repo: Option<String>,
    harness: String,
    model: Option<String>,
    effort: Option<String>,
    frames: FrameSender,
    seen: i64,
    working: bool,
    /// Whether the end of the last message's work was handed on.
    ended: bool,
    /// Looks that failed since the last one that did not.
    failures: u32,
    /// Whether the chat was told that it hears nothing.
    told: bool,
}

impl<C: Cloud, N: Note> Follower<C, N> {
    /// Ends when the runtime lets go, or nobody reads any more.
    fn run(&mut self, inbox: &Receiver<Command>, look_every: Duration) {
        let mut pause = look_every;
        loop {
            let command = if self.working { inbox.recv_timeout(pause) } else { inbox.recv().map_err(|_| RecvTimeoutError::Disconnected) };
            let alive = match command {
                Err(RecvTimeoutError::Disconnected) => return,
                Ok(Command::Send(text)) => self.send(&text),
                Ok(Command::Stop(done)) => {
                    self.post("/stop", None).ok();
                    if let Some(done) = done {
                        done.send(()).ok();
                        // After the answer: whoever waits for it may hold the store.
                        self.note.waiting(None);
                        return;
                    }
                    self.look().unwrap_or(true)
                }
                Err(RecvTimeoutError::Timeout) => match self.look() {
                    Ok(alive) => {
                        pause = look_every;
                        (self.failures, self.told) = (0, false);
                        alive
                    }
                    // Out of reach is not over: the agent works on.
                    Err(problem) => {
                        pause = (pause * 2).min(LONGEST_PAUSE);
                        self.hears_nothing(&problem)
                    }
                },
            };
            if !alive {
                return;
            }
        }
    }

    fn post(&self, action: &str, body: Option<Value>) -> Result<(u16, Value), String> {
        self.cloud.call(wire::CloudProjectsVerb::Post, format!("/v1/chats/{}{action}", self.session_id), body)
    }

    fn hand_on(&self, line: &str) -> bool {
        self.frames.send_durable(format!("{line}\n")).is_ok()
    }

    /// Say once why nothing comes, or the chat looks busy for hours.
    fn hears_nothing(&mut self, problem: &str) -> bool {
        self.failures += 1;
        let signed_out = problem == crate::cloud_sync::projects::SIGN_IN;
        if signed_out {
            self.note.waiting(Some(CANNOT_HEAR));
        }
        if self.told || !(signed_out || self.failures >= QUIET_FAILURES) {
            return true;
        }
        self.told = true;
        let text = if signed_out { SIGNED_OUT } else { OUT_OF_REACH };
        self.hand_on(&line_of(json!([{"kind": "message.completed", "itemId": format!("bridge-{}", uuid::Uuid::new_v4()), "role": "assistant", "status": "completed", "text": text}])))
    }

    fn begin(&mut self) -> bool {
        self.working = true;
        self.ended = false;
        self.hand_on(&line_of(json!([{"kind": "turn.started", "status": "working", "data": {"turnId": uuid::Uuid::new_v4().to_string()}}])))
    }

    fn fail(&mut self, problem: &str) -> bool {
        self.working = false;
        self.ended = true;
        self.note.waiting(None);
        self.hand_on(&line_of(json!([{"kind": "turn.completed", "status": "failed"}, {"kind": "error", "status": "failed", "text": problem}])))
    }

    fn send(&mut self, text: &str) -> bool {
        if !self.begin() {
            return false;
        }
        let Some(repo) = self.repo.clone() else {
            return self.fail("Cloud chats need a project whose repository is on GitHub.");
        };
        // The same id on every try: the server takes a message once.
        let body = json!({"repo": repo, "message": uuid::Uuid::new_v4().to_string(), "text": text, "harness": self.harness, "model": self.model, "effort": self.effort, "pack": self.note.pack()});
        let mut problem = String::new();
        for attempt in 0..SEND_TRIES {
            match self.post("", Some(body.clone())) {
                Ok((200, answer)) => {
                    let view: ChatView = serde_json::from_value(answer).unwrap_or_default();
                    // What the last work left unread, such as the end of a turn the person stopped, is not this message's.
                    self.seen = self.seen.max(view.from.unwrap_or(0));
                    return self.look().unwrap_or(true);
                }
                Ok((status, answer)) => {
                    problem = refusal(status, &answer, &repo);
                    if status < 500 {
                        break;
                    }
                }
                Err(error) => problem = error,
            }
            std::thread::sleep(Duration::from_secs(u64::from(attempt)));
        }
        self.fail(&problem)
    }

    /// Hand on what is new. `Ok(false)` when nobody reads any more.
    fn look(&mut self) -> Result<bool, String> {
        loop {
            let (status, answer) = self.cloud.call(wire::CloudProjectsVerb::Get, format!("/v1/chats/{}?after={}", self.session_id, self.seen), None)?;
            if status == 404 {
                return Ok(self.fail("This project was removed from Bridge Cloud."));
            }
            if status != 200 {
                return Err(format!("status {status}"));
            }
            let view: ChatView = serde_json::from_value(answer).map_err(|error| error.to_string())?;
            for ChatLine { seq, line } in &view.lines {
                let event: Value = serde_json::from_str(line).unwrap_or_default();
                self.seen = *seq;
                if event["type"] == REMEMBER {
                    self.note.remember(&event);
                    continue;
                }
                if !self.hand_on(line) {
                    return Ok(false);
                }
                self.ended = event["events"].as_array().is_some_and(|events| events.iter().any(|event| event["kind"] == "turn.completed"));
            }
            if !view.lines.is_empty() {
                self.note.seen(self.seen);
                continue;
            }
            self.working = view.working;
            self.note.waiting(view.need().filter(|_| view.working).as_deref());
            if !view.working && !self.ended {
                self.ended = true;
                return Ok(self.hand_on(&line_of(json!([{"kind": "turn.completed", "status": "completed"}]))));
            }
            return Ok(true);
        }
    }
}

/// Why the server did not take a message, in words that say what to do.
fn refusal(status: u16, answer: &Value, repo: &str) -> String {
    match answer["error"].as_str().unwrap_or_default() {
        "github_not_connected" => "Bridge Cloud is not connected to GitHub yet. Connect it in Settings, under Cloud, then send this again.".into(),
        "repo_not_connected" => format!("Bridge Cloud has no access to {repo}. Add it in Settings, under Cloud, then send this again."),
        "not_open_yet" => "Bridge Cloud is not open for your account yet.".into(),
        "too_many_projects" => "You have as many cloud projects as Bridge allows. Remove one in Settings, under Cloud.".into(),
        code => format!("Bridge Cloud did not take this message ({}). Send it again.", if code.is_empty() { status.to_string() } else { code.replace('_', " ") }),
    }
}

#[cfg(test)]
mod tests;
