//! Start the agent while a person is still typing the first message of a new
//! chat, so its boot (CLI start, plugins, MCP connections, SessionStart hooks)
//! is over when they press Send.
//!
//! The design and its decisions are in
//! `testing/perf-prewarm-claude-launch.md`. In short:
//!
//! - A prewarm issues a **reservation**: a chat id minted here and held in
//!   memory, never a row. A create that names an outstanding reservation uses
//!   it as the chat id; anything else gets a fresh id.
//! - One **warm slot** for the whole core, filled by one worker thread with
//!   latest-wins coalescing. The process it replaces stops on a thread of its
//!   own while the next one starts, one at a time, so a change of settings
//!   just before Send does not wait for the old agent to end.
//! - Claude's whole launch is made ahead. Its stdout belongs to a **pump** from
//!   the moment of spawn. Before adoption it drops every line whole, so nothing
//!   a warm process says reaches the forest, events, usage or app control.
//! - Codex and OpenCode write to their own settings or history when a
//!   conversation opens, so only their process starts ahead
//!   ([`UnopenedChat`]) and the start that adopts it opens the conversation.
//! - A chat start **adopts** the warm process of its id only when the launch
//!   it would make has exactly the warm one's fingerprint. Any difference
//!   stops the warm process, and the chat launches cold as it always has.
//! - `BRIDGE_PREWARM=off` turns all of it off.

use crate::{
    adapters::{
        AdapterRuntime, ChannelReader, LaunchFingerprint, ShutdownReason, StartRequest, StartedAdapter, UnopenedChat,
        WarmProcess,
    },
    process_ledger::LaunchGuard,
    runtime::BridgeCore,
    BridgeError,
};
use bridge_protocol::messages::{
    ChatLaunchTarget, PrewarmChatParams, PrewarmChatResult, PrewarmOutcome, PrewarmSkipReason,
    ResolveChatSettingsParams,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    io::BufRead,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex, MutexGuard, PoisonError, Weak,
    },
    time::{Duration, Instant},
};

/// How long a warm process lives with no prewarm call for its draft. The full
/// gain needs ~2.2 s between warm-up and Send; an idle tree costs ~600 MB and
/// makes network calls; 3 minutes survives one missed 60-second touch.
pub const IDLE_TTL: Duration = Duration::from_secs(180);
/// How long a warm process whose reservation a create consumed waits for its
/// chat's start before it is stopped.
pub const PIN: Duration = Duration::from_secs(30);
/// How long a start waits for a warm spawn of its own id that is in flight.
const ADOPTION_WAIT: Duration = Duration::from_secs(20);
/// How many consumed reservation ids are remembered, so a stale draft cannot
/// warm (or create) under an id a chat already took.
const CONSUMED_KEPT: usize = 64;
/// The process-ledger kind of a warm process.
pub const LEDGER_KIND: &str = "claude.prewarm";
/// The harnesses this warms with no opt-in: a draft never sent leaves nothing
/// in their own history. A registry ACP agent is warmed only when the person
/// chose it (`warmStart`): its `session/new` writes a conversation there.
const HARNESSES: &[&str] = &["claude", "codex", "opencode"];

/// Whether `BRIDGE_PREWARM` leaves prewarm on: `off`, `0`, `false` and
/// `disabled`, in any case, turn it off; unset, empty and anything else leave
/// it on.
pub fn switch_is_on(value: Option<&str>) -> bool {
    !matches!(
        value.map(|value| value.trim().to_ascii_lowercase()).as_deref(),
        Some("off" | "0" | "false" | "disabled")
    )
}

/// The kill switch, read once per process like `BRIDGE_READ_POOL`.
fn switch_from_env() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| switch_is_on(std::env::var("BRIDGE_PREWARM").ok().as_deref()))
}

/// Who asked for a warm process: a daemon connection, or `None` for the
/// embedded host.
pub type Owner = Option<String>;

thread_local! {
    static THREAD_OWNER: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// Name the owner of the prewarms this thread asks for. A daemon connection
/// serves its requests on its own thread, so it sets this once.
pub fn set_thread_owner(owner: Option<String>) {
    THREAD_OWNER.with(|slot| *slot.borrow_mut() = owner);
}

/// The owner [`set_thread_owner`] named for this thread.
pub fn thread_owner() -> Option<String> {
    THREAD_OWNER.with(|slot| slot.borrow().clone())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Held {
    /// Issued and not yet used by a create.
    Outstanding,
    /// A create is using it now; it commits or gives it back.
    Claimed,
    /// A created chat has this id. Never issued or used again.
    Consumed,
}

#[derive(Debug, Clone)]
struct Reservation {
    owner: Owner,
    harness: String,
    held: Held,
    deadline: Instant,
}

/// What one warm launch is built from: a draft's resolved settings.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct DraftLaunch {
    pub(crate) harness: String,
    /// `direct` or `orchestrator`, as the create would store it.
    pub(crate) kind: &'static str,
    pub(crate) model: Option<String>,
    pub(crate) effort: Option<String>,
    pub(crate) workspace_id: Option<String>,
    /// The workspace folder, when the chat has one with a path; otherwise the
    /// chat runs in its scratch folder, named by its id.
    pub(crate) workspace_path: Option<String>,
    pub(crate) facts: crate::live_turn::DraftFacts,
}

struct Request {
    reserved_id: String,
    key: String,
    draft: DraftLaunch,
}

/// A spawned warm launch, before it enters the slot.
pub(crate) struct WarmLaunch {
    pub(crate) adapter_id: String,
    pub(crate) process: WarmProcess,
    pub(crate) fingerprint: LaunchFingerprint,
    /// The scratch folder the warm-up created, removed with the process when
    /// no chat row uses it.
    pub(crate) scratch: Option<PathBuf>,
}

/// The process of the slot, as its harness left it ([`WarmProcess`]).
enum Process {
    Started {
        runtime: Box<dyn AdapterRuntime>,
        startup_messages: Vec<Value>,
        skills_dropped: bool,
        pump: Pump,
    },
    Unopened(Box<dyn UnopenedChat>),
}

impl Process {
    /// Take the process over. The pump of a started one owns its stdout from
    /// here and calls `on_exit` when it ends; the worker's tick sees an
    /// unopened one exit.
    fn hold(process: WarmProcess, on_exit: impl FnOnce() + Send + 'static) -> Self {
        match process {
            WarmProcess::Unopened(waiting) => Self::Unopened(waiting),
            WarmProcess::Started { started, keep_early_frames } => Self::Started {
                pump: Pump::start(started.reader, keep_early_frames, on_exit),
                runtime: started.runtime,
                startup_messages: started.startup_messages,
                skills_dropped: started.skills_dropped,
            },
        }
    }

    fn id(&self) -> u32 {
        match self {
            Self::Started { runtime, .. } => runtime.process_id(),
            Self::Unopened(waiting) => waiting.process_id(),
        }
    }

    fn exited(&mut self) -> bool {
        match self {
            Self::Started { pump, .. } => pump.shared.exited.load(Ordering::SeqCst),
            Self::Unopened(waiting) => waiting.exited(),
        }
    }

    fn pump(&self) -> Option<&PumpShared> {
        match self {
            Self::Started { pump, .. } => Some(&pump.shared),
            Self::Unopened(_) => None,
        }
    }
}

/// The warm process of the slot.
struct Warm {
    reserved_id: String,
    key: String,
    adapter_id: String,
    fingerprint: LaunchFingerprint,
    process: Process,
    ledger: LaunchGuard,
    spawned_at: Instant,
    deadline: Instant,
    pinned_until: Option<Instant>,
    scratch: Option<PathBuf>,
}

/// What became of a warm process at a chat start, for `latency.launch`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrewarmReport {
    /// `adopted`, `mismatch`, `dead` or `gone`.
    pub outcome: &'static str,
    pub age_ms: u128,
    pub dropped_frames: u64,
    /// The differing component names. Names only, no values. An `adopted`
    /// start lists the ones it may differ in ([`MAY_DIFFER`]).
    pub mismatch: Vec<String>,
}

/// The components in which a warm process and the start that adopts it may
/// differ.
const MAY_DIFFER: &[&str] = &[crate::claude_adapter::SYNCED_PLUGINS];

/// Whether a start may adopt a warm process that differs from it in `names`.
pub(crate) fn adoptable(names: &[String]) -> bool {
    names.iter().all(|name| MAY_DIFFER.contains(&name.as_str()))
}

impl PrewarmReport {
    pub fn to_json(&self) -> Value {
        let mut body = json!({"outcome": self.outcome, "ageMs": self.age_ms, "droppedFrames": self.dropped_frames});
        if !self.mismatch.is_empty() {
            body["mismatch"] = json!(self.mismatch);
        }
        body
    }
}

/// A warm process a start may adopt: taken out of the slot.
pub(crate) struct Candidate {
    warm: Warm,
}

impl Candidate {
    pub(crate) fn fingerprint(&self) -> &LaunchFingerprint {
        &self.warm.fingerprint
    }

    /// Its process exited before the start.
    pub(crate) fn exited(&mut self) -> bool {
        self.warm.process.exited()
    }

    pub(crate) fn report(&self, outcome: &'static str, mismatch: Vec<String>) -> PrewarmReport {
        PrewarmReport {
            outcome,
            age_ms: self.warm.spawned_at.elapsed().as_millis(),
            dropped_frames: self.warm.process.pump().map_or(0, |pump| pump.dropped.load(Ordering::SeqCst)),
            mismatch,
        }
    }

    /// Hand the warm process over as a started launch: the stdout pump of a
    /// whole launch switches to forwarding whole lines into the reader
    /// returned here, and an unopened one opens the conversation of
    /// `request`. The ledger guard comes back apart from it: the caller drops
    /// it only once the chat row claims the process, so a crash at any point
    /// leaves the process covered by one recovery or the other.
    pub(crate) fn adopt(self, request: StartRequest<'_>) -> Result<(StartedAdapter, LaunchGuard), BridgeError> {
        let Warm { process, ledger, .. } = self.warm;
        let started = match process {
            Process::Started { runtime, startup_messages, skills_dropped, pump } => {
                StartedAdapter { runtime, reader: Box::new(pump.forward()), startup_messages, skills_dropped }
            }
            Process::Unopened(waiting) => waiting.open(request)?,
        };
        Ok((started, ledger))
    }

    /// Stop the warm process instead of adopting it. The chat launches cold
    /// meanwhile, on the folders of the same id.
    pub(crate) fn stop(self, core: &Arc<BridgeCore>) {
        let id = self.warm.reserved_id.clone();
        retire(core, &core.chat_prewarm.shared, self.warm, &id);
    }
}

/// The owner of a warm process's stdout until adoption.
struct Pump {
    shared: Arc<PumpShared>,
    receiver: crate::frame_queue::FrameReceiver,
}

#[derive(Default)]
struct PumpShared {
    forwarding: Mutex<bool>,
    dropped: AtomicU64,
    /// Lines a keeping pump queued for the chat.
    kept: AtomicU64,
    dropped_kinds: Mutex<BTreeMap<String, u64>>,
    exited: AtomicBool,
}

impl Pump {
    /// Read `reader` on its own thread from now on. `on_exit` runs once the
    /// stream ends. With `keep_early`, lines before adoption are kept for the
    /// chat instead of dropped: an ACP agent's startup frames (its command
    /// list, its config options) come before any prompt and are the chat's.
    fn start(mut reader: Box<dyn BufRead + Send>, keep_early: bool, on_exit: impl FnOnce() + Send + 'static) -> Self {
        let (sender, receiver, _metrics) =
            crate::frame_queue::bounded_frame_queue(crate::frame_queue::QueueBudget::default());
        let shared = Arc::new(PumpShared::default());
        let thread_shared = shared.clone();
        let spawned = std::thread::Builder::new().name("chat-prewarm-pump".into()).spawn(move || {
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    // Every line goes to the chat, in order. Sent outside the
                    // switch's lock, so a full queue before adoption can never
                    // hold up `forward`.
                    Ok(_) if keep_early => {
                        if sender.send_durable(line).is_err() {
                            break;
                        }
                        thread_shared.kept.fetch_add(1, Ordering::SeqCst);
                    }
                    Ok(_) => {
                        // The decision is made once per whole line, under the
                        // switch's lock, so a line is either dropped whole or
                        // forwarded whole.
                        let forwarding = thread_shared.forwarding.lock().unwrap_or_else(PoisonError::into_inner);
                        if *forwarding {
                            // Durable: a chat's stdout is never shed, it
                            // back-pressures the process like a direct read.
                            if sender.send_durable(line).is_err() {
                                break;
                            }
                        } else {
                            thread_shared.dropped.fetch_add(1, Ordering::SeqCst);
                            let kind = frame_kind(&line);
                            *thread_shared
                                .dropped_kinds
                                .lock()
                                .unwrap_or_else(PoisonError::into_inner)
                                .entry(kind)
                                .or_default() += 1;
                        }
                    }
                }
            }
            thread_shared.exited.store(true, Ordering::SeqCst);
            drop(sender);
            on_exit();
        });
        if spawned.is_err() {
            shared.exited.store(true, Ordering::SeqCst);
        }
        Self { shared, receiver }
    }

    /// Switch to forwarding and hand out the reader of what follows.
    fn forward(self) -> ChannelReader {
        *self.shared.forwarding.lock().unwrap_or_else(PoisonError::into_inner) = true;
        ChannelReader::new(self.receiver)
    }
}

/// `type/subtype` of a dropped frame, for the count only.
fn frame_kind(line: &str) -> String {
    let value: Value = serde_json::from_str(line.trim()).unwrap_or(Value::Null);
    let part = |key: &str| value.get(key).and_then(Value::as_str).unwrap_or("-").to_owned();
    format!("{}/{}", part("type"), part("subtype"))
}

#[derive(Default)]
struct State {
    reservations: HashMap<String, Reservation>,
    consumed: VecDeque<String>,
    pending: Option<Request>,
    /// The id and key of the spawn in flight.
    spawning: Option<(String, String)>,
    epoch: u64,
    warm: Option<Warm>,
    /// Processes ending outside the slot lock: one replaced ([`retire`]), and
    /// a spawn that landed after it was superseded.
    stopping: usize,
    worker: bool,
    shut: bool,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    /// Warm spawns made.
    spawns: AtomicU64,
    /// Warm processes stopped without adoption.
    stops: AtomicU64,
    /// Starts that asked the slot for a warm process.
    consults: AtomicU64,
    /// Cold fingerprints computed at a start.
    fingerprints: AtomicU64,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The state once no replaced process is ending.
    fn lock_with_none_stopping(&self) -> MutexGuard<'_, State> {
        let mut state = self.lock();
        while state.stopping > 0 {
            state = self.changed.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
        state
    }

    /// The state once no spawn is in flight and no process is ending.
    fn lock_when_settled(&self) -> MutexGuard<'_, State> {
        let mut state = self.lock();
        while state.spawning.is_some() || state.stopping > 0 {
            state = self.changed.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
        state
    }
}

/// Counts a process as ending until it is dropped.
struct Stopping(Arc<Shared>);

impl Stopping {
    /// Count one more ending process in `state`, the lock of `shared`.
    fn begin(state: &mut State, shared: &Arc<Shared>) -> Self {
        state.stopping += 1;
        Self(shared.clone())
    }
}

impl Drop for Stopping {
    fn drop(&mut self) {
        self.0.lock().stopping -= 1;
        self.0.changed.notify_all();
    }
}

/// The core's prewarm: its reservations and its one warm slot.
pub struct ChatPrewarm {
    enabled: bool,
    shared: Arc<Shared>,
}

impl Default for ChatPrewarm {
    fn default() -> Self {
        Self::new(switch_from_env())
    }
}

/// Counters for tests and diagnostics.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counters {
    pub spawns: u64,
    pub stops: u64,
    pub consults: u64,
    pub fingerprints: u64,
}

impl ChatPrewarm {
    pub fn new(enabled: bool) -> Self {
        Self { enabled, shared: Arc::default() }
    }

    pub fn counters(&self) -> Counters {
        Counters {
            spawns: self.shared.spawns.load(Ordering::SeqCst),
            stops: self.shared.stops.load(Ordering::SeqCst),
            consults: self.shared.consults.load(Ordering::SeqCst),
            fingerprints: self.shared.fingerprints.load(Ordering::SeqCst),
        }
    }

    /// The reserved id of the warm process in the slot, if one is there.
    pub fn warm_id(&self) -> Option<String> {
        self.shared.lock().warm.as_ref().map(|warm| warm.reserved_id.clone())
    }

    /// The pid of the warm process in the slot.
    pub fn warm_pid(&self) -> Option<u32> {
        self.shared.lock().warm.as_ref().map(|warm| warm.process.id())
    }

    /// The frames the warm process's pump dropped, by `type/subtype`.
    pub fn dropped_kinds(&self) -> BTreeMap<String, u64> {
        self.shared
            .lock()
            .warm
            .as_ref()
            .and_then(|warm| warm.process.pump())
            .map(|pump| pump.dropped_kinds.lock().unwrap_or_else(PoisonError::into_inner).clone())
            .unwrap_or_default()
    }

    /// Wait until no request is pending, no spawn is in flight and no replaced
    /// process is ending. For tests and for callers that need the slot settled.
    pub fn wait_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut state = self.shared.lock();
        while state.pending.is_some() || state.spawning.is_some() || state.stopping > 0 {
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            state = self
                .shared
                .changed
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
        true
    }

    // --- reservations, for the create ------------------------------------

    /// Take an outstanding reservation for a create. True only for an id this
    /// core issued and no create has used; a concurrent create of the same id
    /// gets false.
    pub(crate) fn claim(&self, id: &str) -> bool {
        if !self.enabled {
            return false;
        }
        let mut state = self.shared.lock();
        match state.reservations.get_mut(id) {
            Some(reservation) if reservation.held == Held::Outstanding => {
                reservation.held = Held::Claimed;
                true
            }
            _ => false,
        }
    }

    /// The create of a claimed id committed: the id is a chat now. Its warm
    /// process is pinned until the chat's start adopts it.
    pub(crate) fn consume(&self, id: &str) {
        let mut state = self.shared.lock();
        let Some(reservation) = state.reservations.get_mut(id) else { return };
        reservation.held = Held::Consumed;
        state.consumed.push_back(id.to_owned());
        while state.consumed.len() > CONSUMED_KEPT {
            if let Some(old) = state.consumed.pop_front() {
                state.reservations.remove(&old);
            }
        }
        if let Some(warm) = state.warm.as_mut().filter(|warm| warm.reserved_id == id) {
            warm.pinned_until = Some(Instant::now() + PIN);
        }
        self.shared.changed.notify_all();
    }

    /// The create of a claimed id failed: the reservation is outstanding again.
    pub(crate) fn give_back(&self, id: &str) {
        let mut state = self.shared.lock();
        if let Some(reservation) = state.reservations.get_mut(id).filter(|reservation| reservation.held == Held::Claimed) {
            reservation.held = Held::Outstanding;
        }
    }

    /// The harness a reservation was issued for, while it is held and no row
    /// has its id yet. The `bridge` server's tool listing reads it.
    pub(crate) fn reserved_harness(&self, id: &str) -> Option<String> {
        if !self.enabled {
            return None;
        }
        self.shared.lock().reservations.get(id).map(|reservation| reservation.harness.clone())
    }

    /// The `bridge` server of a warm process was answered this tool listing:
    /// it is what the warm process will keep, so it is what adoption compares.
    pub(crate) fn record_chat_tools(&self, id: &str, listing: &str) {
        let mut state = self.shared.lock();
        if let Some(warm) = state.warm.as_mut().filter(|warm| warm.reserved_id == id) {
            warm.fingerprint.insert(CHAT_TOOLS, listing);
        }
    }

    // --- the prewarm call --------------------------------------------------

    /// Ask for a warm process for a draft. Returns at once; the spawn happens
    /// on the prewarm worker.
    pub fn prewarm(
        &self,
        core: &Arc<BridgeCore>,
        params: &PrewarmChatParams,
        owner: Owner,
    ) -> Result<PrewarmChatResult, BridgeError> {
        let skipped = |reason| PrewarmChatResult { reserved_id: None, outcome: PrewarmOutcome::Skipped, reason: Some(reason) };
        if !self.enabled {
            return Ok(skipped(PrewarmSkipReason::Disabled));
        }
        let resolved = {
            let db = core.try_db()?;
            crate::chat_defaults::resolve(
                &db,
                &core.adapter_registry,
                &ResolveChatSettingsParams {
                    workspace_id: params.workspace_id.clone(),
                    overrides: params.overrides.clone(),
                    expected_revision: Some(params.expected_revision.clone()),
                },
            )
        };
        let resolved = match resolved {
            Ok(resolved) => resolved,
            Err(BridgeError::Invalid(message)) if message == crate::chat_defaults::STALE_DEFAULTS => {
                return Ok(skipped(PrewarmSkipReason::StaleDefaults))
            }
            // The defaults refuse a draft on a disabled harness; for a harness
            // warmed here that is a skip with its reason, not an error. A
            // draft that names none is on Claude.
            Err(BridgeError::Invalid(_)) if {
                let harness = params.overrides.model.as_ref().map_or("claude", |model| model.harness.as_str());
                HARNESSES.contains(&harness) && !crate::agent_config::is_harness_enabled(&*core.try_db()?, harness)
            } =>
            {
                return Ok(skipped(PrewarmSkipReason::HarnessDisabled))
            }
            Err(error) => return Err(error),
        };
        let harness = resolved.model.harness.clone();
        if !HARNESSES.contains(&harness.as_str()) {
            if core.adapter_registry.with_registry_agent(&harness, |_| ()).is_none() {
                return Ok(skipped(PrewarmSkipReason::NotClaude));
            }
            let chosen = crate::app_preferences::read(&*core.try_db()?)
                .is_ok_and(|prefs| crate::app_preferences::warm_start_on(&prefs.values, &harness));
            if !chosen {
                return Ok(skipped(PrewarmSkipReason::NotOptedIn));
            }
        }
        let kind = match &resolved.target {
            ChatLaunchTarget::Agent { .. } => return Ok(skipped(PrewarmSkipReason::Agent)),
            ChatLaunchTarget::Direct => "direct",
            ChatLaunchTarget::Orchestrator => "orchestrator",
        };
        if resolved.create_worktree {
            return Ok(skipped(PrewarmSkipReason::Worktree));
        }
        let workspace_path = {
            let db = core.try_db()?;
            if !crate::agent_config::is_harness_enabled(&db, &harness) {
                return Ok(skipped(PrewarmSkipReason::HarnessDisabled));
            }
            match params.workspace_id.as_deref() {
                Some(workspace) => db
                    .query_row("SELECT path FROM workspaces WHERE id=?1", [workspace], |row| row.get::<_, Option<String>>(0))
                    .ok()
                    .flatten(),
                None => None,
            }
        };
        if !core.adapter_registry.descriptor(&harness).is_some_and(|descriptor| descriptor.available) {
            return Ok(skipped(PrewarmSkipReason::Unavailable));
        }
        let key = request_key(params);
        let draft = DraftLaunch {
            harness,
            kind,
            model: resolved.model.model.clone(),
            effort: resolved.effort.clone(),
            workspace_id: params.workspace_id.clone(),
            workspace_path,
            facts: crate::live_turn::DraftFacts {
                access: resolved.access,
                account: resolved.model.account.clone(),
                speed: params.speed.clone().filter(|speed| !speed.is_empty()),
                tool_selection: params.tool_selection.clone(),
            },
        };
        Ok(self.request(core, owner, params.reserved_id.as_deref(), key, draft))
    }

    fn request(
        &self,
        core: &Arc<BridgeCore>,
        owner: Owner,
        reserved_id: Option<&str>,
        key: String,
        draft: DraftLaunch,
    ) -> PrewarmChatResult {
        let now = Instant::now();
        let mut state = self.shared.lock();
        let skipped = |reason| PrewarmChatResult { reserved_id: None, outcome: PrewarmOutcome::Skipped, reason: Some(reason) };
        if state.shut {
            return skipped(PrewarmSkipReason::Unavailable);
        }
        // The draft's own id, while it is outstanding; a used one is refused.
        let mut own = None;
        if let Some(id) = reserved_id {
            match state.reservations.get(id).map(|reservation| reservation.held) {
                Some(Held::Outstanding) => own = Some(id.to_owned()),
                Some(Held::Claimed | Held::Consumed) => return skipped(PrewarmSkipReason::Consumed),
                None => {}
            }
        }
        // A chat already sent keeps its warm process until it starts.
        let pinned = state.warm.as_ref().is_some_and(|warm| warm.pinned_until.is_some())
            && state.warm.as_ref().map(|warm| warm.reserved_id.as_str()) != own.as_deref();
        let spawning_for_a_chat = state.spawning.as_ref().is_some_and(|(id, _)| {
            Some(id.as_str()) != own.as_deref()
                && state.reservations.get(id).is_some_and(|reservation| reservation.held != Held::Outstanding)
        });
        if pinned || spawning_for_a_chat {
            return skipped(PrewarmSkipReason::Pinned);
        }
        let id = own.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        state.reservations.insert(
            id.clone(),
            Reservation { owner, harness: draft.harness.clone(), held: Held::Outstanding, deadline: now + IDLE_TTL },
        );
        // The same draft with the same settings: a touch.
        let same = |other_id: &str, other_key: &str| other_id == id && other_key == key;
        if let Some(warm) = state.warm.as_mut().filter(|warm| same(&warm.reserved_id, &warm.key)) {
            warm.deadline = now + IDLE_TTL;
            return PrewarmChatResult { reserved_id: Some(id), outcome: PrewarmOutcome::Kept, reason: None };
        }
        let in_flight = state.spawning.as_ref().is_some_and(|(spawning, spawning_key)| same(spawning, spawning_key))
            || state.pending.as_ref().is_some_and(|pending| same(&pending.reserved_id, &pending.key));
        if in_flight {
            return PrewarmChatResult { reserved_id: Some(id), outcome: PrewarmOutcome::Kept, reason: None };
        }
        // Latest wins: a request still waiting is replaced, one in flight is
        // superseded and stopped when it lands.
        state.pending = Some(Request { reserved_id: id.clone(), key, draft });
        if state.spawning.is_some() {
            state.epoch += 1;
        }
        if !state.worker {
            state.worker = true;
            let core = Arc::downgrade(core);
            let shared = self.shared.clone();
            let spawned = std::thread::Builder::new()
                .name("chat-prewarm".into())
                .spawn(move || worker(core, shared));
            if spawned.is_err() {
                state.worker = false;
                state.pending = None;
                return skipped(PrewarmSkipReason::Unavailable);
            }
        }
        self.shared.changed.notify_all();
        PrewarmChatResult { reserved_id: Some(id), outcome: PrewarmOutcome::Warming, reason: None }
    }

    /// The draft closed: stop its warm process and release its id. A cancel
    /// naming another id, or a used one, does nothing.
    pub fn cancel(&self, core: &BridgeCore, id: &str) -> bool {
        let mut state = self.shared.lock();
        if state.reservations.get(id).map(|reservation| reservation.held) != Some(Held::Outstanding) {
            return false;
        }
        state.reservations.remove(id);
        let stopped = release(&mut state, |warm_id| warm_id == id);
        self.shared.changed.notify_all();
        drop(state);
        self.stop_all_of(core, stopped, ShutdownReason::UserCancelled);
        true
    }

    /// A daemon connection closed: stop what it asked for and release its
    /// outstanding ids. A warm process a chat already took stays.
    pub fn release_owner(&self, core: &BridgeCore, owner: &str) {
        let mut state = self.shared.lock();
        let ids: Vec<String> = state
            .reservations
            .iter()
            .filter(|(_, reservation)| reservation.owner.as_deref() == Some(owner) && reservation.held == Held::Outstanding)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            state.reservations.remove(id);
        }
        let stopped = release(&mut state, |warm_id| ids.iter().any(|id| id == warm_id));
        self.shared.changed.notify_all();
        drop(state);
        self.stop_all_of(core, stopped, ShutdownReason::UserCancelled);
    }

    /// Stop the warm process, whatever it is for, and any spawn in flight:
    /// the settings it was launched with no longer hold (a sign-out of Bridge).
    /// Reservations stay, so the draft can warm again.
    pub fn stop_all(&self, core: &BridgeCore) {
        let mut state = self.shared.lock();
        state.pending = None;
        state.epoch += 1;
        let stopped: Vec<Warm> = state.warm.take().into_iter().collect();
        self.shared.changed.notify_all();
        drop(state);
        self.stop_all_of(core, stopped, ShutdownReason::Replaced);
    }

    /// The settings of `harness` changed (turned off, a config save, an
    /// account key, a sign-in): stop its warm process and any spawn of it.
    /// Reservations stay, so the draft can warm again or launch cold.
    pub fn stop_harness(&self, core: &BridgeCore, harness: &str) {
        let mut state = self.shared.lock();
        let ids: Vec<String> = state
            .reservations
            .iter()
            .filter(|(_, reservation)| reservation.harness == harness)
            .map(|(id, _)| id.clone())
            .collect();
        let stopped = release(&mut state, |id| ids.iter().any(|other| other == id));
        self.shared.changed.notify_all();
        drop(state);
        self.stop_all_of(core, stopped, ShutdownReason::UserCancelled);
    }

    /// The host is going away: stop everything and end the worker.
    pub fn shutdown(&self, core: &BridgeCore) {
        let mut state = self.shared.lock();
        state.shut = true;
        state.pending = None;
        state.epoch += 1;
        state.reservations.retain(|_, reservation| reservation.held == Held::Consumed);
        let stopped: Vec<Warm> = state.warm.take().into_iter().collect();
        self.shared.changed.notify_all();
        drop(state);
        self.stop_all_of(core, stopped, ShutdownReason::AppShutdown);
        // A spawn in flight lands superseded, and the worker stops it.
        drop(self.shared.lock_when_settled());
    }

    /// Apply the TTL, the pin and process death as of `now`. The worker calls
    /// this about once a second; tests call it with a later `now`.
    pub fn tick(&self, core: &BridgeCore, now: Instant) {
        let mut state = self.shared.lock();
        let stopped = expire(&mut state, now);
        drop(state);
        self.stop_all_of(core, stopped, ShutdownReason::Completed);
    }

    fn stop_all_of(&self, core: &BridgeCore, warms: Vec<Warm>, reason: ShutdownReason) {
        for warm in warms {
            self.shared.stops.fetch_add(1, Ordering::SeqCst);
            stop_warm(Some(core), warm, reason);
        }
    }

    // --- the start ---------------------------------------------------------

    /// Whether the slot holds, or is about to hold, a warm process for `id`.
    /// One lock and a compare: a start with no warm process for its id pays
    /// nothing more.
    pub(crate) fn holds(&self, id: &str) -> bool {
        if !self.enabled {
            return false;
        }
        let state = self.shared.lock();
        state.warm.as_ref().is_some_and(|warm| warm.reserved_id == id)
            || state.spawning.as_ref().is_some_and(|(spawning, _)| spawning == id)
            || state.pending.as_ref().is_some_and(|pending| pending.reserved_id == id)
    }

    /// Take the warm process of `id` out of the slot for a start, waiting for
    /// a spawn of that id still in flight. `None` when there is none (it
    /// failed, or was replaced).
    pub(crate) fn take(&self, id: &str) -> Option<Candidate> {
        self.shared.consults.fetch_add(1, Ordering::SeqCst);
        let deadline = Instant::now() + ADOPTION_WAIT;
        let mut state = self.shared.lock();
        loop {
            if state.warm.as_ref().is_some_and(|warm| warm.reserved_id == id) {
                return state.warm.take().map(|warm| Candidate { warm });
            }
            let waiting = state.spawning.as_ref().is_some_and(|(spawning, _)| spawning == id)
                || state.pending.as_ref().is_some_and(|pending| pending.reserved_id == id);
            let now = Instant::now();
            if !waiting || now >= deadline || state.shut {
                return None;
            }
            state = self
                .shared
                .changed
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    /// Stop the warm process of `id`: its chat starts in a way that cannot
    /// adopt it (a restore, a resume).
    pub(crate) fn discard(&self, core: &BridgeCore, id: &str) {
        let mut state = self.shared.lock();
        let stopped = release(&mut state, |warm_id| warm_id == id);
        self.shared.changed.notify_all();
        drop(state);
        self.stop_all_of(core, stopped, ShutdownReason::Replaced);
    }

    /// Count one cold fingerprint computed for adoption.
    pub(crate) fn count_fingerprint(&self) {
        self.shared.fingerprints.fetch_add(1, Ordering::SeqCst);
    }
}

/// The fingerprint component of the `bridge` server's tool listing.
pub(crate) const CHAT_TOOLS: &str = "chatTools";

/// Take the warm process (and drop a pending or in-flight request) whose id
/// `matches`. Returns what to stop.
fn release(state: &mut State, matches: impl Fn(&str) -> bool) -> Vec<Warm> {
    if state.pending.as_ref().is_some_and(|pending| matches(&pending.reserved_id)) {
        state.pending = None;
    }
    if state.spawning.as_ref().is_some_and(|(id, _)| matches(id)) {
        state.epoch += 1;
    }
    if state.warm.as_ref().is_some_and(|warm| matches(&warm.reserved_id)) {
        state.warm.take().into_iter().collect()
    } else {
        Vec::new()
    }
}

/// The TTL, the pin and process death, as of `now`.
fn expire(state: &mut State, now: Instant) -> Vec<Warm> {
    let mut stopped = Vec::new();
    let done = state.warm.as_mut().is_some_and(|warm| {
        warm.process.exited()
            || match warm.pinned_until {
                Some(until) => now >= until,
                None => now >= warm.deadline,
            }
    });
    if done {
        // The reservation keeps its own deadline: a draft whose process died
        // or idled out may still be sent under its id, and launches cold.
        stopped.extend(state.warm.take());
    }
    let busy: Vec<String> = state
        .pending
        .iter()
        .map(|pending| pending.reserved_id.clone())
        .chain(state.spawning.iter().map(|(id, _)| id.clone()))
        .chain(state.warm.iter().map(|warm| warm.reserved_id.clone()))
        .collect();
    state
        .reservations
        .retain(|id, reservation| reservation.held != Held::Outstanding || now < reservation.deadline || busy.contains(id));
    stopped
}

/// Stop a warm process the slot no longer holds: its registry cleanup, its
/// ledger file, and, when no chat row uses its id, what the warm-up left in
/// Bridge's own folders: the scratch folder and the team rules file.
fn stop_warm(core: Option<&BridgeCore>, warm: Warm, reason: ShutdownReason) {
    let (reserved_id, scratch) = stop_process(core, warm, reason);
    if let Some(core) = core {
        forget_draft(core, &reserved_id, scratch);
    }
}

/// Stop the process and close its ledger file. Returns its draft's id and the
/// scratch folder the warm-up created.
fn stop_process(core: Option<&BridgeCore>, warm: Warm, reason: ShutdownReason) -> (String, Option<PathBuf>) {
    let Warm { reserved_id, adapter_id, process, ledger, scratch, .. } = warm;
    match (process, core) {
        (Process::Started { mut runtime, pump, .. }, core) => {
            match core {
                Some(core) => core.adapter_registry.cleanup(&adapter_id, runtime.as_mut(), reason),
                None => runtime.stop(reason),
            }
            drop(runtime);
            drop(pump);
        }
        (Process::Unopened(waiting), _) => drop(waiting),
    }
    drop(ledger);
    (reserved_id, scratch)
}

/// Stop a process the launch of `next` replaces, without making that launch
/// wait for it: a harness can take most of a second to end. Only one ends at a
/// time, so a second replacement waits here for the first.
///
/// When both have the same id they share the draft's folders, which stay for
/// the next one. The scratch folder it then has to remove is returned.
fn retire(core: &Arc<BridgeCore>, shared: &Arc<Shared>, mut warm: Warm, next: &str) -> Option<PathBuf> {
    let same_draft = warm.reserved_id == next;
    let inherited = if same_draft { warm.scratch.take() } else { None };
    shared.stops.fetch_add(1, Ordering::SeqCst);
    let stopping = Stopping::begin(&mut shared.lock_with_none_stopping(), shared);
    let ending = Arc::new(Mutex::new(Some((warm, stopping))));
    let stop = {
        let core = core.clone();
        move || {
            let taken = ending.lock().unwrap_or_else(PoisonError::into_inner).take();
            let Some((warm, _stopping)) = taken else { return };
            if same_draft {
                stop_process(Some(&core), warm, ShutdownReason::Replaced);
            } else {
                stop_warm(Some(&core), warm, ShutdownReason::Replaced);
            }
        }
    };
    if std::thread::Builder::new().name("chat-prewarm-stop".into()).spawn(stop.clone()).is_err() {
        stop();
    }
    inherited
}

/// Remove what a warm-up left in Bridge's own folders, unless a chat has
/// `reserved_id` by now: then they are that chat's.
fn forget_draft(core: &BridgeCore, reserved_id: &str, scratch: Option<PathBuf>) {
    let has_row = core
        .db
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1)", [reserved_id], |row| row.get::<_, bool>(0))
        .unwrap_or(true);
    if has_row {
        return;
    }
    crate::taste::commit_hook::discard_prepared(Some(reserved_id));
    if let Some(scratch) = scratch {
        // Best effort: an empty folder left behind is harmless.
        drop(std::fs::remove_dir_all(scratch));
    }
}

/// The settings identity of a prewarm call: equal for a touch.
fn request_key(params: &PrewarmChatParams) -> String {
    use sha2::{Digest, Sha256};
    let body = json!({
        "workspaceId": params.workspace_id,
        "overrides": params.overrides,
        "expectedRevision": params.expected_revision,
        "toolSelection": params.tool_selection,
        "speed": params.speed,
    })
    .to_string();
    Sha256::digest(body.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Where this core's process ledger lives: beside its database, as boot
/// registers it.
fn ledger_root(core: &BridgeCore) -> PathBuf {
    core.database_path
        .parent()
        .map(|dir| dir.join("process-ledger"))
        .unwrap_or_else(|| PathBuf::from("process-ledger"))
}

/// The prewarm worker: one at a time, latest request wins.
fn worker(core: Weak<BridgeCore>, shared: Arc<Shared>) {
    loop {
        let mut state = shared.lock();
        let request = loop {
            if state.shut {
                state.worker = false;
                return;
            }
            let stopped = expire(&mut state, Instant::now());
            if !stopped.is_empty() {
                drop(state);
                let core = core.upgrade();
                for warm in stopped {
                    shared.stops.fetch_add(1, Ordering::SeqCst);
                    stop_warm(core.as_deref(), warm, ShutdownReason::Completed);
                }
                state = shared.lock();
                continue;
            }
            if let Some(request) = state.pending.take() {
                break request;
            }
            state = shared
                .changed
                .wait_timeout(state, Duration::from_secs(1))
                .unwrap_or_else(PoisonError::into_inner)
                .0;
            if core.strong_count() == 0 {
                state.worker = false;
                return;
            }
        };
        // A chat already sent keeps its warm process; the request is dropped.
        if state.warm.as_ref().is_some_and(|warm| warm.pinned_until.is_some() && warm.reserved_id != request.reserved_id) {
            shared.changed.notify_all();
            continue;
        }
        let replaced = state.warm.take();
        state.epoch += 1;
        let epoch = state.epoch;
        state.spawning = Some((request.reserved_id.clone(), request.key.clone()));
        drop(state);
        let Some(core) = core.upgrade() else {
            shared.lock().spawning = None;
            shared.changed.notify_all();
            return;
        };
        let inherited = replaced.and_then(|replaced| retire(&core, &shared, replaced, &request.reserved_id));
        let launched = match crate::live_turn::prewarm_chat_launch(&core, &request.reserved_id, &request.draft) {
            Ok(Some(launched)) => launched,
            Ok(None) => {
                forget_draft(&core, &request.reserved_id, inherited);
                shared.lock().spawning = None;
                shared.changed.notify_all();
                continue;
            }
            Err(error) => {
                crate::diagnostics::record(&format!("bridge: chat prewarm did not start: {error}"));
                forget_draft(&core, &request.reserved_id, inherited);
                shared.lock().spawning = None;
                shared.changed.notify_all();
                continue;
            }
        };
        shared.spawns.fetch_add(1, Ordering::SeqCst);
        // The slot owns stdout from here, and the ledger covers the process
        // until a chat row claims it. Both before the slot lock: the ledger
        // reads the process identity.
        let exit_shared = shared.clone();
        let process = Process::hold(launched.process, move || exit_shared.changed.notify_all());
        let ledger = crate::process_ledger::record_launch_in_dir(&ledger_root(&core), LEDGER_KIND, &request.reserved_id, process.id());
        let mut state = shared.lock();
        state.spawning = None;
        let held = state.reservations.get(&request.reserved_id).map(|reservation| reservation.held);
        let current = state.epoch == epoch && !state.shut && held.is_some();
        let now = Instant::now();
        let warm = Warm {
            reserved_id: request.reserved_id,
            key: request.key,
            adapter_id: launched.adapter_id,
            fingerprint: launched.fingerprint,
            process,
            ledger,
            spawned_at: now,
            deadline: now + IDLE_TTL,
            // A create took the id while this spawned: the chat is sent.
            pinned_until: (held == Some(Held::Consumed) || held == Some(Held::Claimed)).then(|| now + PIN),
            scratch: launched.scratch.or(inherited),
        };
        if current {
            state.warm = Some(warm);
            shared.changed.notify_all();
        } else {
            // Counted before the lock goes, so a shutdown waits for this stop.
            let _stopping = Stopping::begin(&mut state, &shared);
            shared.changed.notify_all();
            drop(state);
            shared.stops.fetch_add(1, Ordering::SeqCst);
            stop_warm(Some(&core), warm, ShutdownReason::Replaced);
        }
    }
}

#[cfg(test)]
pub(crate) mod tests;
