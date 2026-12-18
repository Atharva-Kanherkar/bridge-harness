pub(crate) mod budget;
pub(crate) mod event;
pub(crate) mod filter;
pub(crate) mod outbox;
pub(crate) mod sources;
pub(crate) mod upload;

#[cfg(test)]
mod tests;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use bridge_protocol::messages as wire;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension};

use crate::cloud_sync::engine::Auth;
use crate::cloud_sync::policy::effective_telemetry_in;
use crate::cloud_sync::{AccountAuth, Config, EffectiveTelemetry};
use crate::runtime::BridgeCore;
use crate::BridgeError;

use sources::{Edge, Pass, Sessions};

const ON_TICK: Duration = Duration::from_secs(60);
const OFF_TICK: Duration = Duration::from_secs(5 * 60);
const FIRST_TICK: Duration = Duration::from_secs(10);
const UPLOAD_EVERY: Duration = Duration::from_secs(60);
const EARLY_READ_EVERY: Duration = Duration::from_secs(5 * 60);
const SCAN_EVERY: Duration = Duration::from_secs(15 * 60);
const SCAN_CHUNK: usize = 250;
const SCAN_CHUNKS: usize = 40;
const SCAN_PAUSE: Duration = Duration::from_millis(20);
const BATCHES_PER_SOURCE: usize = 20;
const BATCHES_PER_UPLOAD: usize = 20;

#[derive(Default)]
pub struct TeamTelemetryRuntime {
    signal: Mutex<Signal>,
    wake: Condvar,
    started: AtomicBool,
    pass: Mutex<()>,
}

#[derive(Default)]
struct Signal {
    woken: bool,
    active: bool,
    ticks: u64,
    last_scan: Option<Instant>,
    last_upload: Option<Instant>,
    early_read_at: Option<DateTime<Utc>>,
}

impl TeamTelemetryRuntime {
    fn signal(&self) -> MutexGuard<'_, Signal> {
        self.signal.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn wait(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut signal = self.signal();
        while !signal.woken {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            signal = self.wake.wait_timeout(signal, remaining).map_or_else(|poisoned| poisoned.into_inner().0, |(guard, _)| guard);
        }
        signal.woken = false;
    }

    fn pass(&self) -> MutexGuard<'_, ()> {
        self.pass.lock().unwrap_or_else(PoisonError::into_inner)
    }

    #[cfg(test)]
    pub(crate) fn take_woken(&self) -> bool {
        std::mem::take(&mut self.signal().woken)
    }

    fn may_read_early(&self, now: DateTime<Utc>) -> bool {
        self.signal().early_read_at.is_none_or(|at| !(now - at).to_std().is_ok_and(|since| since < EARLY_READ_EVERY))
    }

    fn ticked(&self, ended: &Result<Tick, BridgeError>) {
        let mut signal = self.signal();
        signal.active = matches!(ended, Ok(Tick::Capturing { .. } | Tick::Paused));
        signal.ticks += 1;
    }

    fn next_wait(&self) -> Duration {
        let signal = self.signal();
        match (signal.ticks, signal.active) {
            (0, _) => FIRST_TICK,
            (_, true) => ON_TICK,
            (_, false) => OFF_TICK,
        }
    }
}

pub fn wake(core: &BridgeCore) {
    core.team_telemetry.signal().woken = true;
    core.team_telemetry.wake.notify_all();
}

type ConfigSource = Arc<dyn Fn() -> Option<Config> + Send + Sync>;

pub fn start_team_telemetry(core: Arc<BridgeCore>) {
    let auth = Arc::new(AccountAuth(core.clone()));
    start_with(core, Arc::new(Config::resolve), auth);
}

pub(crate) fn start_with(core: Arc<BridgeCore>, config: ConfigSource, auth: Arc<dyn Auth>) {
    if core.team_telemetry.started.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new().name("bridge-team-telemetry".into()).spawn(move || loop {
        let wait = core.team_telemetry.next_wait();
        core.team_telemetry.wait(wait);
        if core.is_retired() {
            return;
        }
        let ended = tick(&core, config().as_ref(), auth.as_ref(), Utc::now());
        core.team_telemetry.ticked(&ended);
    });
    if spawned.is_err() {
        eprintln!("bridge team telemetry: could not start its worker thread");
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Tick {
    Off,
    Paused,
    Capturing { enqueued: usize, uploaded: Option<upload::Ended> },
}

fn signed_in(db: &Connection) -> Result<Option<(String, Option<String>, EffectiveTelemetry)>, BridgeError> {
    let Some(person) = crate::bridge_account::stored_user(db)? else { return Ok(None) };
    let policy_at = db
        .query_row("SELECT updated_at FROM sync_telemetry WHERE person_id = ?1", [&person.id], |row| row.get(0))
        .optional()?;
    Ok(Some((person.id, policy_at, effective_telemetry_in(db)?)))
}

fn forget_other_captures(core: &BridgeCore, person_id: Option<&str>) -> Result<(), BridgeError> {
    if !core.with_read(|db| outbox::anyone_else(db, person_id))? {
        return Ok(());
    }
    let db = core.try_db()?;
    match person_id {
        Some(person_id) => outbox::forget_others(&db, person_id)?,
        None => outbox::forget_everyone(&db)?,
    };
    Ok(())
}

pub(crate) fn tick(core: &Arc<BridgeCore>, config: Option<&Config>, auth: &dyn Auth, now: DateTime<Utc>) -> Result<Tick, BridgeError> {
    let _pass = core.team_telemetry.pass();
    let Some((person_id, policy_at, telemetry)) = core.with_read(signed_in)? else {
        forget_other_captures(core, None)?;
        return Ok(Tick::Off);
    };
    forget_other_captures(core, Some(&person_id))?;
    let (Some(org_id), true) = (telemetry.org_id.clone(), telemetry.level > crate::cloud_sync::policy::TELEMETRY_OFF) else {
        if core.with_read(|db| outbox::state(db, &person_id))?.is_some() {
            core.try_db().and_then(|db| outbox::stop_capture(&db, &person_id))?;
        }
        return Ok(Tick::Off);
    };
    let policy_at = policy_at.unwrap_or_default();
    {
        let db = core.try_db()?;
        begin_capture(&db, &person_id, &telemetry, now)?;
    }
    let Some(mut state) = core.with_read(|db| outbox::state(db, &person_id))? else { return Ok(Tick::Off) };
    if let Some(paused) = state.paused_policy_at.as_deref() {
        if paused == policy_at {
            core.try_db()?.execute("DELETE FROM team_telemetry_entry_log", [])?;
            return Ok(Tick::Paused);
        }
        {
            let db = core.try_db()?;
            resume_capture(&db, &person_id, &telemetry, now)?;
        }
        let Some(resumed) = core.with_read(|db| outbox::state(db, &person_id))? else { return Ok(Tick::Off) };
        state = resumed;
    }
    {
        let db = core.try_db()?;
        outbox::purge(&db, &person_id, &telemetry)?;
        outbox::enforce_cap(&db, outbox::OUTBOX_CAP_BYTES)?;
    }
    scan_imports_when_due(core);
    let enqueued = collect_all(core, &person_id, &org_id, &state, &telemetry, now)?;
    {
        let db = core.try_db()?;
        outbox::trim_entry_log(&db, &person_id, Source::Entries.name())?;
    }
    let uploaded = match config {
        Some(config) if upload_due(core, &state, now) => {
            let read_policy_when_off = core.team_telemetry.may_read_early(now);
            core.team_telemetry.signal().last_upload = Some(Instant::now());
            let ended = upload::run(&upload::Upload {
                core,
                config,
                auth,
                person_id: &person_id,
                org_id: &org_id,
                capture_id: &state.capture_id,
                policy_at: &policy_at,
                deadline: None,
                max_batches: BATCHES_PER_UPLOAD,
                read_policy_when_off,
            })?;
            if ended == upload::Ended::Paused && read_policy_when_off {
                core.team_telemetry.signal().early_read_at = Some(now);
            }
            Some(ended)
        }
        _ => None,
    };
    if uploaded == Some(upload::Ended::Paused) {
        return Ok(Tick::Paused);
    }
    if let (Some(config), Some(upload::Ended::Done { .. })) = (config, &uploaded) {
        if let Err(error) = budget::read_when_due(core, config, auth, &person_id, &org_id, now) {
            eprintln!("bridge team telemetry: could not read the budget: {error}");
        }
    }
    Ok(Tick::Capturing { enqueued, uploaded })
}

pub(crate) fn begin_capture(db: &Connection, person_id: &str, telemetry: &EffectiveTelemetry, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let Some(org_id) = telemetry.org_id.as_deref().filter(|_| telemetry.level > crate::cloud_sync::policy::TELEMETRY_OFF) else {
        return Ok(false);
    };
    let transaction = db.unchecked_transaction()?;
    let signed_in = crate::bridge_account::stored_user(&transaction)?.is_some_and(|user| user.id == person_id);
    if !signed_in || !outbox::start_capture(&transaction, person_id, org_id, now)? {
        return Ok(false);
    }
    start_cursors(&transaction, person_id, telemetry, now, &Source::ALL)?;
    outbox::set_applied(&transaction, person_id, telemetry)?;
    transaction.commit()?;
    Ok(true)
}

fn start_cursors(db: &Connection, person_id: &str, telemetry: &EffectiveTelemetry, now: DateTime<Utc>, sources: &[Source]) -> Result<(), BridgeError> {
    let pass = Pass { telemetry, since: now, now };
    let mut sessions = Sessions::default();
    for source in sources {
        let start = source.read(db, &pass, &mut sessions, None)?;
        outbox::set_cursor(db, person_id, source.name(), &start.position)?;
    }
    Ok(())
}

fn resume_capture(db: &Connection, person_id: &str, telemetry: &EffectiveTelemetry, now: DateTime<Utc>) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    outbox::resume(&transaction, person_id, now)?;
    start_cursors(&transaction, person_id, telemetry, now, &Source::ALL)?;
    outbox::set_applied(&transaction, person_id, telemetry)?;
    transaction.commit()?;
    Ok(())
}

const GATED: [Source; 2] = [Source::Entries, Source::PullRequests];

fn collect_all(
    core: &BridgeCore,
    person_id: &str,
    org_id: &str,
    state: &outbox::State,
    telemetry: &EffectiveTelemetry,
    now: DateTime<Utc>,
) -> Result<usize, BridgeError> {
    let applied = core.with_read(|db| outbox::applied(db, person_id))?;
    let mut enqueued = 0;
    if let Some(applied) = applied.as_ref().filter(|applied| applied.widened_by(telemetry)) {
        let narrower = EffectiveTelemetry { level: applied.level, repositories: applied.repositories.clone(), ..telemetry.clone() };
        enqueued += collect(core, person_id, org_id, &state.capture_id, &Pass { telemetry: &narrower, since: state.capture_since, now })?;
        let db = core.try_db()?;
        let transaction = db.unchecked_transaction()?;
        if outbox::is_current(&transaction, person_id, &state.capture_id)? {
            start_cursors(&transaction, person_id, telemetry, now, &GATED)?;
            outbox::set_applied(&transaction, person_id, telemetry)?;
        }
        transaction.commit()?;
    } else if applied.as_ref() != Some(&outbox::Applied::of(telemetry)) {
        let db = core.try_db()?;
        if outbox::is_current(&db, person_id, &state.capture_id)? {
            outbox::set_applied(&db, person_id, telemetry)?;
        }
    }
    enqueued += collect(core, person_id, org_id, &state.capture_id, &Pass { telemetry, since: state.capture_since, now })?;
    Ok(enqueued)
}

pub(crate) fn begin_on_sign_in(core: &BridgeCore, db: &Connection, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let Some((person_id, _, telemetry)) = signed_in(db)? else { return Ok(false) };
    let started = begin_capture(db, &person_id, &telemetry, now)?;
    if started {
        wake(core);
    }
    Ok(started)
}

fn upload_due(core: &BridgeCore, state: &outbox::State, now: DateTime<Utc>) -> bool {
    let waited = core.team_telemetry.signal().last_upload.is_none_or(|last| last.elapsed() >= UPLOAD_EVERY);
    waited && state.next_upload_at.is_none_or(|next| next <= now)
}

fn scan_imports_when_due(core: &Arc<BridgeCore>) {
    {
        let mut signal = core.team_telemetry.signal();
        if signal.last_scan.is_some_and(|last| last.elapsed() < SCAN_EVERY) {
            return;
        }
        signal.last_scan = Some(Instant::now());
    }
    if cfg!(test) {
        return;
    }
    scan_in_chunks(core, &crate::usage_import::SourceEnv::from_process());
}

pub(crate) fn scan_in_chunks(core: &BridgeCore, env: &crate::usage_import::SourceEnv) -> usize {
    let mut imported = 0;
    for _ in 0..SCAN_CHUNKS {
        if core.is_retired() {
            break;
        }
        let Ok(report) = crate::usage_history::scan_history(core, env, Some(SCAN_CHUNK), None) else { break };
        imported += report.records_imported;
        if report.records_imported + report.records_skipped == 0 {
            break;
        }
        std::thread::sleep(SCAN_PAUSE);
    }
    imported
}

#[derive(Debug, Clone, Copy)]
enum Source {
    Ledger,
    Imports,
    BridgeStarted,
    BridgeEnded,
    ImportStarted,
    ImportEnded,
    Quota,
    Presence,
    Entries,
    PullRequests,
    RuleDeliveries,
}

impl Source {
    const ALL: [Self; 11] = [
        Self::BridgeStarted,
        Self::ImportStarted,
        Self::Ledger,
        Self::Imports,
        Self::Quota,
        Self::Presence,
        Self::Entries,
        Self::PullRequests,
        Self::RuleDeliveries,
        Self::BridgeEnded,
        Self::ImportEnded,
    ];

    const fn name(self) -> &'static str {
        match self {
            Self::Ledger => "ledger",
            Self::Imports => "imports",
            Self::BridgeStarted => "bridge_sessions.started",
            Self::BridgeEnded => "bridge_sessions.ended",
            Self::ImportStarted => "import_sessions.started",
            Self::ImportEnded => "import_sessions.ended",
            Self::Quota => "quota",
            Self::Presence => "presence",
            Self::Entries => "entries",
            Self::PullRequests => "pull_requests",
            Self::RuleDeliveries => "rule_deliveries",
        }
    }

    fn read(self, reader: &Connection, pass: &Pass<'_>, sessions: &mut Sessions, cursor: Option<&str>) -> Result<sources::Batch, BridgeError> {
        match self {
            Self::Ledger => sources::ledger(reader, pass, sessions, cursor),
            Self::Imports => sources::imports(reader, pass, cursor),
            Self::BridgeStarted => sources::bridge_sessions(reader, pass, sessions, Edge::Started, cursor),
            Self::BridgeEnded => sources::bridge_sessions(reader, pass, sessions, Edge::Ended, cursor),
            Self::ImportStarted => sources::import_sessions(reader, pass, Edge::Started, cursor),
            Self::ImportEnded => sources::import_sessions(reader, pass, Edge::Ended, cursor),
            Self::Quota => sources::quota(reader, pass, cursor),
            Self::Presence => sources::presence(reader, pass, sessions, cursor),
            Self::Entries => sources::entries(reader, pass, sessions, cursor),
            Self::PullRequests => sources::pull_requests(reader, pass, sessions, cursor),
            Self::RuleDeliveries => sources::rule_deliveries(reader, pass, sessions, cursor),
        }
    }
}

pub(crate) fn collect(core: &BridgeCore, person_id: &str, org_id: &str, capture_id: &str, pass: &Pass<'_>) -> Result<usize, BridgeError> {
    let mut sessions = Sessions::default();
    let mut enqueued = 0;
    for source in Source::ALL {
        for _ in 0..BATCHES_PER_SOURCE {
            let batch = core.with_read(|reader| -> Result<sources::Batch, BridgeError> {
                let cursor = outbox::cursor(reader, person_id, source.name())?;
                source.read(reader, pass, &mut sessions, cursor.as_deref())
            })?;
            let db = core.try_db()?;
            enqueued += outbox::commit(&db, person_id, org_id, capture_id, source.name(), &batch.position, &batch.events, pass.now)?;
            drop(db);
            if !batch.more {
                break;
            }
        }
    }
    Ok(enqueued)
}

pub const QUIT_FLUSH_BUDGET: Duration = Duration::from_secs(2);

pub fn flush_on_quit(core: &Arc<BridgeCore>, budget: Duration) {
    let core = core.clone();
    let (done, finished) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new().name("bridge-team-telemetry-flush".into()).spawn(move || {
        let auth = AccountAuth(core.clone());
        drop(flush(&core, Config::resolve().as_ref(), &auth, budget));
        done.send(()).ok();
    });
    if spawned.is_ok() {
        finished.recv_timeout(budget).ok();
    }
}

pub(crate) fn flush(core: &Arc<BridgeCore>, config: Option<&Config>, auth: &dyn Auth, budget: Duration) -> Result<Option<upload::Ended>, BridgeError> {
    let deadline = Instant::now() + budget;
    let _pass = core.team_telemetry.pass();
    let Some(config) = config else { return Ok(None) };
    let Some(capture) = flushable(core)? else { return Ok(None) };
    if capture.state.next_upload_at.is_some_and(|next| next > Utc::now()) {
        return Ok(None);
    }
    capture.send(core, config, auth, deadline, 1)
}

pub const SIGN_OUT_FLUSH_BUDGET: Duration = Duration::from_secs(2);

pub fn flush_before_sign_out(core: &Arc<BridgeCore>) {
    let core = core.clone();
    let (done, finished) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new().name("bridge-team-telemetry-sign-out".into()).spawn(move || {
        let auth = AccountAuth(core.clone());
        if let Err(error) = flush_signing_out(&core, Config::resolve().as_ref(), &auth, SIGN_OUT_FLUSH_BUDGET, Utc::now()) {
            eprintln!("bridge team telemetry: could not send before signing out: {error}");
        }
        done.send(()).ok();
    });
    if spawned.is_ok() {
        finished.recv_timeout(SIGN_OUT_FLUSH_BUDGET).ok();
    }
}

pub(crate) fn flush_signing_out(
    core: &Arc<BridgeCore>,
    config: Option<&Config>,
    auth: &dyn Auth,
    budget: Duration,
    now: DateTime<Utc>,
) -> Result<Option<upload::Ended>, BridgeError> {
    let deadline = Instant::now() + budget;
    let _pass = core.team_telemetry.pass();
    let Some(config) = config else { return Ok(None) };
    let Some(capture) = flushable(core)? else { return Ok(None) };
    collect_all(core, &capture.person_id, &capture.org_id, &capture.state, &capture.telemetry, now)?;
    capture.send(core, config, auth, deadline, usize::MAX)
}

struct Flushable {
    person_id: String,
    org_id: String,
    policy_at: String,
    telemetry: EffectiveTelemetry,
    state: outbox::State,
}

fn flushable(core: &BridgeCore) -> Result<Option<Flushable>, BridgeError> {
    let Some((person_id, policy_at, telemetry)) = core.with_read(signed_in)? else { return Ok(None) };
    let Some(org_id) = telemetry.org_id.clone().filter(|_| telemetry.level > crate::cloud_sync::policy::TELEMETRY_OFF) else {
        return Ok(None);
    };
    let Some(state) = core.with_read(|db| outbox::state(db, &person_id))? else { return Ok(None) };
    if state.paused_policy_at.is_some() {
        return Ok(None);
    }
    let policy_at = policy_at.unwrap_or_default();
    Ok(Some(Flushable { person_id, org_id, policy_at, telemetry, state }))
}

impl Flushable {
    fn send(&self, core: &Arc<BridgeCore>, config: &Config, auth: &dyn Auth, deadline: Instant, max_batches: usize) -> Result<Option<upload::Ended>, BridgeError> {
        {
            let db = core.try_db()?;
            outbox::purge(&db, &self.person_id, &self.telemetry)?;
        }
        if core.with_read(|db| outbox::pending(db, &self.person_id))? == 0 {
            return Ok(None);
        }
        Ok(Some(upload::run(&upload::Upload {
            core,
            config,
            auth,
            person_id: &self.person_id,
            org_id: &self.org_id,
            capture_id: &self.state.capture_id,
            policy_at: &self.policy_at,
            deadline: Some(deadline),
            max_batches,
            read_policy_when_off: false,
        })?))
    }
}

pub fn telemetry_status(core: &BridgeCore) -> Result<wire::TeamTelemetryStatus, BridgeError> {
    let (telemetry, pending, state, budget) = core.with_read(|db| -> Result<(EffectiveTelemetry, u64, Option<outbox::State>, Option<wire::TeamBudget>), BridgeError> {
        let Some(person) = crate::bridge_account::stored_user(db)? else { return Ok((EffectiveTelemetry::off(), 0, None, None)) };
        let telemetry = effective_telemetry_in(db)?;
        let budget = match telemetry.org_id.as_deref() {
            Some(org_id) if telemetry.level > crate::cloud_sync::policy::TELEMETRY_OFF => budget::notice(db, &person.id, org_id)?,
            _ => None,
        };
        Ok((telemetry, outbox::pending(db, &person.id)?, outbox::state(db, &person.id)?, budget))
    })?;
    let console = Config::resolve().and_then(|config| config.console_origin());
    Ok(wire::TeamTelemetryStatus {
        level: telemetry.level,
        my_usage_url: my_usage_url(console.as_deref(), &telemetry),
        scope: wire::TeamTelemetryScope { repositories: telemetry.repositories },
        pending,
        last_upload_at: state.as_ref().and_then(|state| state.last_upload_at.clone()),
        last_error: state.and_then(|state| state.last_error),
        budget,
    })
}

pub(crate) fn my_usage_url(console: Option<&str>, telemetry: &EffectiveTelemetry) -> Option<String> {
    let console = console?;
    let org_id = telemetry.org_id.as_deref().filter(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_'))?;
    (telemetry.level > crate::cloud_sync::policy::TELEMETRY_OFF).then(|| format!("{}/{org_id}/me", console.trim_end_matches('/')))
}
