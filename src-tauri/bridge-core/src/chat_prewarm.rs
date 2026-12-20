use crate::{
    adapters::{AdapterRuntime, ChannelReader, LaunchFingerprint, ShutdownReason, StartedAdapter},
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

pub const IDLE_TTL: Duration = Duration::from_secs(180);
pub const PIN: Duration = Duration::from_secs(30);
const ADOPTION_WAIT: Duration = Duration::from_secs(20);
const CONSUMED_KEPT: usize = 64;
pub const LEDGER_KIND: &str = "claude.prewarm";
const HARNESS: &str = "claude";

pub fn switch_is_on(value: Option<&str>) -> bool {
    !matches!(
        value.map(|value| value.trim().to_ascii_lowercase()).as_deref(),
        Some("off" | "0" | "false" | "disabled")
    )
}

fn switch_from_env() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| switch_is_on(std::env::var("BRIDGE_PREWARM").ok().as_deref()))
}

pub type Owner = Option<String>;

thread_local! {
    static THREAD_OWNER: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

pub fn set_thread_owner(owner: Option<String>) {
    THREAD_OWNER.with(|slot| *slot.borrow_mut() = owner);
}

pub fn thread_owner() -> Option<String> {
    THREAD_OWNER.with(|slot| slot.borrow().clone())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Held {
    Outstanding,
    Claimed,
    Consumed,
}

#[derive(Debug, Clone)]
struct Reservation {
    owner: Owner,
    harness: String,
    held: Held,
    deadline: Instant,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct DraftLaunch {
    pub(crate) harness: String,
    pub(crate) kind: &'static str,
    pub(crate) model: Option<String>,
    pub(crate) effort: Option<String>,
    pub(crate) workspace_id: Option<String>,
    pub(crate) workspace_path: Option<String>,
    pub(crate) facts: crate::live_turn::DraftFacts,
}

struct Request {
    reserved_id: String,
    key: String,
    draft: DraftLaunch,
}

pub(crate) struct WarmLaunch {
    pub(crate) adapter_id: String,
    pub(crate) started: StartedAdapter,
    pub(crate) fingerprint: LaunchFingerprint,
    pub(crate) scratch: Option<PathBuf>,
    pub(crate) keep_early_frames: bool,
}

struct Warm {
    reserved_id: String,
    key: String,
    adapter_id: String,
    fingerprint: LaunchFingerprint,
    runtime: Box<dyn AdapterRuntime>,
    startup_messages: Vec<Value>,
    skills_dropped: bool,
    pump: Pump,
    ledger: LaunchGuard,
    spawned_at: Instant,
    deadline: Instant,
    pinned_until: Option<Instant>,
    scratch: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrewarmReport {
    pub outcome: &'static str,
    pub age_ms: u128,
    pub dropped_frames: u64,
    pub mismatch: Vec<String>,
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

pub(crate) struct Candidate {
    warm: Warm,
}

impl Candidate {
    pub(crate) fn fingerprint(&self) -> &LaunchFingerprint {
        &self.warm.fingerprint
    }

    pub(crate) fn exited(&self) -> bool {
        self.warm.pump.shared.exited.load(Ordering::SeqCst)
    }

    pub(crate) fn report(&self, outcome: &'static str, mismatch: Vec<String>) -> PrewarmReport {
        PrewarmReport {
            outcome,
            age_ms: self.warm.spawned_at.elapsed().as_millis(),
            dropped_frames: self.warm.pump.shared.dropped.load(Ordering::SeqCst),
            mismatch,
        }
    }

    pub(crate) fn adopt(self) -> (StartedAdapter, LaunchGuard) {
        let Warm { runtime, startup_messages, skills_dropped, pump, ledger, .. } = self.warm;
        let reader = pump.forward();
        (
            StartedAdapter { runtime, reader: Box::new(reader), startup_messages, skills_dropped },
            ledger,
        )
    }

    pub(crate) fn stop(self, core: &BridgeCore) {
        stop_warm(Some(core), self.warm, ShutdownReason::Replaced);
    }
}

struct Pump {
    shared: Arc<PumpShared>,
    receiver: crate::frame_queue::FrameReceiver,
}

#[derive(Default)]
struct PumpShared {
    forwarding: Mutex<bool>,
    dropped: AtomicU64,
    kept: AtomicU64,
    dropped_kinds: Mutex<BTreeMap<String, u64>>,
    exited: AtomicBool,
}

impl Pump {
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
                    Ok(_) if keep_early => {
                        if sender.send_durable(line).is_err() {
                            break;
                        }
                        thread_shared.kept.fetch_add(1, Ordering::SeqCst);
                    }
                    Ok(_) => {
                        let forwarding = thread_shared.forwarding.lock().unwrap_or_else(PoisonError::into_inner);
                        if *forwarding {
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

    fn forward(self) -> ChannelReader {
        *self.shared.forwarding.lock().unwrap_or_else(PoisonError::into_inner) = true;
        ChannelReader::new(self.receiver)
    }
}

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
    spawning: Option<(String, String)>,
    epoch: u64,
    warm: Option<Warm>,
    worker: bool,
    shut: bool,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    spawns: AtomicU64,
    stops: AtomicU64,
    consults: AtomicU64,
    fingerprints: AtomicU64,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

pub struct ChatPrewarm {
    enabled: bool,
    shared: Arc<Shared>,
}

impl Default for ChatPrewarm {
    fn default() -> Self {
        Self::new(switch_from_env())
    }
}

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

    pub fn warm_id(&self) -> Option<String> {
        self.shared.lock().warm.as_ref().map(|warm| warm.reserved_id.clone())
    }

    pub fn warm_pid(&self) -> Option<u32> {
        self.shared.lock().warm.as_ref().map(|warm| warm.runtime.process_id())
    }

    pub fn dropped_kinds(&self) -> BTreeMap<String, u64> {
        self.shared
            .lock()
            .warm
            .as_ref()
            .map(|warm| warm.pump.shared.dropped_kinds.lock().unwrap_or_else(PoisonError::into_inner).clone())
            .unwrap_or_default()
    }

    pub fn wait_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut state = self.shared.lock();
        while state.pending.is_some() || state.spawning.is_some() {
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

    pub(crate) fn give_back(&self, id: &str) {
        let mut state = self.shared.lock();
        if let Some(reservation) = state.reservations.get_mut(id).filter(|reservation| reservation.held == Held::Claimed) {
            reservation.held = Held::Outstanding;
        }
    }

    pub(crate) fn reserved_harness(&self, id: &str) -> Option<String> {
        if !self.enabled {
            return None;
        }
        self.shared.lock().reservations.get(id).map(|reservation| reservation.harness.clone())
    }

    pub(crate) fn record_chat_tools(&self, id: &str, listing: &str) {
        let mut state = self.shared.lock();
        if let Some(warm) = state.warm.as_mut().filter(|warm| warm.reserved_id == id) {
            warm.fingerprint.insert(CHAT_TOOLS, listing);
        }
    }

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
            Err(BridgeError::Invalid(_))
                if !crate::agent_config::is_harness_enabled(&*core.try_db()?, HARNESS)
                    && params.overrides.model.as_ref().is_none_or(|model| model.harness == HARNESS) =>
            {
                return Ok(skipped(PrewarmSkipReason::HarnessDisabled))
            }
            Err(error) => return Err(error),
        };
        let harness = resolved.model.harness.clone();
        if harness != HARNESS {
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
        let mut own = None;
        if let Some(id) = reserved_id {
            match state.reservations.get(id).map(|reservation| reservation.held) {
                Some(Held::Outstanding) => own = Some(id.to_owned()),
                Some(Held::Claimed | Held::Consumed) => return skipped(PrewarmSkipReason::Consumed),
                None => {}
            }
        }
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

    pub fn stop_all(&self, core: &BridgeCore) {
        let mut state = self.shared.lock();
        state.pending = None;
        state.epoch += 1;
        let stopped: Vec<Warm> = state.warm.take().into_iter().collect();
        self.shared.changed.notify_all();
        drop(state);
        self.stop_all_of(core, stopped, ShutdownReason::Replaced);
    }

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
    }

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

    pub(crate) fn holds(&self, id: &str) -> bool {
        if !self.enabled {
            return false;
        }
        let state = self.shared.lock();
        state.warm.as_ref().is_some_and(|warm| warm.reserved_id == id)
            || state.spawning.as_ref().is_some_and(|(spawning, _)| spawning == id)
            || state.pending.as_ref().is_some_and(|pending| pending.reserved_id == id)
    }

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

    pub(crate) fn discard(&self, core: &BridgeCore, id: &str) {
        let mut state = self.shared.lock();
        let stopped = release(&mut state, |warm_id| warm_id == id);
        self.shared.changed.notify_all();
        drop(state);
        self.stop_all_of(core, stopped, ShutdownReason::Replaced);
    }

    pub(crate) fn count_fingerprint(&self) {
        self.shared.fingerprints.fetch_add(1, Ordering::SeqCst);
    }
}

pub(crate) const CHAT_TOOLS: &str = "chatTools";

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

fn expire(state: &mut State, now: Instant) -> Vec<Warm> {
    let mut stopped = Vec::new();
    let done = state.warm.as_ref().is_some_and(|warm| {
        warm.pump.shared.exited.load(Ordering::SeqCst)
            || match warm.pinned_until {
                Some(until) => now >= until,
                None => now >= warm.deadline,
            }
    });
    if done {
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

fn stop_warm(core: Option<&BridgeCore>, warm: Warm, reason: ShutdownReason) {
    let Warm { reserved_id, adapter_id, mut runtime, pump, ledger, scratch, .. } = warm;
    match core {
        Some(core) => core.adapter_registry.cleanup(&adapter_id, runtime.as_mut(), reason),
        None => runtime.stop(reason),
    }
    drop(runtime);
    drop(pump);
    drop(ledger);
    if let (Some(core), Some(scratch)) = (core, scratch) {
        let has_row = core
            .db
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1)", [&reserved_id], |row| row.get::<_, bool>(0))
            .unwrap_or(true);
        if !has_row {
            drop(std::fs::remove_dir_all(scratch));
        }
    }
}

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

fn ledger_root(core: &BridgeCore) -> PathBuf {
    core.database_path
        .parent()
        .map(|dir| dir.join("process-ledger"))
        .unwrap_or_else(|| PathBuf::from("process-ledger"))
}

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
            return;
        };
        if let Some(replaced) = replaced {
            shared.stops.fetch_add(1, Ordering::SeqCst);
            stop_warm(Some(&core), replaced, ShutdownReason::Replaced);
        }
        let launched = match crate::live_turn::prewarm_chat_launch(&core, &request.reserved_id, &request.draft) {
            Ok(Some(launched)) => launched,
            Ok(None) => {
                shared.lock().spawning = None;
                shared.changed.notify_all();
                continue;
            }
            Err(error) => {
                crate::diagnostics::record(&format!("bridge: chat prewarm did not start: {error}"));
                shared.lock().spawning = None;
                shared.changed.notify_all();
                continue;
            }
        };
        shared.spawns.fetch_add(1, Ordering::SeqCst);
        let exit_shared = shared.clone();
        let pump = Pump::start(launched.started.reader, launched.keep_early_frames, move || exit_shared.changed.notify_all());
        let pid = launched.started.runtime.process_id();
        let ledger = crate::process_ledger::record_launch_in_dir(&ledger_root(&core), LEDGER_KIND, &request.reserved_id, pid);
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
            runtime: launched.started.runtime,
            startup_messages: launched.started.startup_messages,
            skills_dropped: launched.started.skills_dropped,
            pump,
            ledger,
            spawned_at: now,
            deadline: now + IDLE_TTL,
            pinned_until: (held == Some(Held::Consumed) || held == Some(Held::Claimed)).then(|| now + PIN),
            scratch: launched.scratch,
        };
        if current {
            state.warm = Some(warm);
            shared.changed.notify_all();
        } else {
            shared.changed.notify_all();
            drop(state);
            shared.stops.fetch_add(1, Ordering::SeqCst);
            stop_warm(Some(&core), warm, ShutdownReason::Replaced);
        }
    }
}

#[cfg(test)]
pub(crate) mod tests;
