//! Team telemetry: Bridge on each Mac as the collector for every harness
//! (#1427). It turns what Bridge already records into telemetry events
//! (event contract v1, #1424), keeps only what the managing organization's
//! level and repository scope allow, strips secrets, and uploads in the
//! background to `POST /v1/telemetry:ingest`.
//!
//! It does nothing (no event built, no row written, no request) unless the
//! signed-in person is managed by an organization whose effective level is
//! above Off, and it never sends what happened before capture turned on. It
//! runs on its own thread, holds the database only for short transactions,
//! and never holds it across a request, so a turn never waits on it.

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
use crate::cloud_sync::{effective_telemetry, AccountAuth, Config, EffectiveTelemetry};
use crate::runtime::BridgeCore;
use crate::BridgeError;

use sources::{Edge, Pass, Sessions};

/// Between ticks while capture is on.
const ON_TICK: Duration = Duration::from_secs(60);
/// Between ticks while it is off: only the local policy is read.
const OFF_TICK: Duration = Duration::from_secs(5 * 60);
/// The first tick waits, so it never competes with startup.
const FIRST_TICK: Duration = Duration::from_secs(10);
/// Uploads at most this often.
const UPLOAD_EVERY: Duration = Duration::from_secs(60);
/// Transcripts of agents run outside Bridge are read at most this often.
const SCAN_EVERY: Duration = Duration::from_secs(15 * 60);
/// Batches one source may commit in one tick, so a large backlog is spread out.
const BATCHES_PER_SOURCE: usize = 20;
/// Batches one tick may upload.
const BATCHES_PER_UPLOAD: usize = 20;

#[derive(Default)]
pub struct TeamTelemetryRuntime {
    signal: Mutex<Signal>,
    wake: Condvar,
    started: AtomicBool,
}

#[derive(Default)]
struct Signal {
    woken: bool,
    capturing: bool,
    ticks: u64,
    last_scan: Option<Instant>,
    last_upload: Option<Instant>,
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

    fn next_wait(&self) -> Duration {
        let signal = self.signal();
        match (signal.ticks, signal.capturing) {
            (0, _) => FIRST_TICK,
            (_, true) => ON_TICK,
            (_, false) => OFF_TICK,
        }
    }
}

/// Run a tick soon: the telemetry policy changed. Cheap, never blocks.
pub fn wake(core: &BridgeCore) {
    core.team_telemetry.signal().woken = true;
    core.team_telemetry.wake.notify_all();
}

type ConfigSource = Arc<dyn Fn() -> Option<Config> + Send + Sync>;

/// Start the collector's thread, once per core. Returns at once.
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
        let capturing = matches!(tick(&core, config().as_ref(), auth.as_ref(), Utc::now()), Ok(Tick::Capturing { .. }));
        let mut signal = core.team_telemetry.signal();
        signal.capturing = capturing;
        signal.ticks += 1;
    });
    if spawned.is_err() {
        eprintln!("bridge team telemetry: could not start its worker thread");
    }
}

/// What one tick did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Tick {
    /// Nobody signed in, no managing organization, or level 0: nothing built.
    Off,
    /// The server said capture is off; nothing is built or sent until the
    /// policy is read again.
    Paused,
    Capturing { enqueued: usize, uploaded: Option<upload::Ended> },
}

/// The signed-in person and their stored policy's `updated_at`.
fn signed_in(db: &Connection) -> Result<Option<(String, Option<String>)>, BridgeError> {
    let Some(person) = crate::bridge_account::stored_user(db)? else { return Ok(None) };
    let policy_at = db
        .query_row("SELECT updated_at FROM sync_telemetry WHERE person_id = ?1", [&person.id], |row| row.get(0))
        .optional()?;
    Ok(Some((person.id, policy_at)))
}

/// One tick: read the policy, start or stop capture, purge what may no
/// longer leave, read every source, and upload when due.
pub(crate) fn tick(core: &Arc<BridgeCore>, config: Option<&Config>, auth: &dyn Auth, now: DateTime<Utc>) -> Result<Tick, BridgeError> {
    let telemetry = effective_telemetry(core)?;
    let Some((person_id, policy_at)) = core.with_read(signed_in)? else { return Ok(Tick::Off) };
    let (Some(org_id), true) = (telemetry.org_id.clone(), telemetry.level > crate::cloud_sync::policy::TELEMETRY_OFF) else {
        // Forget whatever capture kept, once; otherwise touch nothing.
        if core.with_read(|db| outbox::state(db, &person_id))?.is_some() {
            core.try_db().and_then(|db| outbox::stop_capture(&db, &person_id))?;
        }
        return Ok(Tick::Off);
    };
    let policy_at = policy_at.unwrap_or_default();
    {
        let db = core.try_db()?;
        outbox::start_capture(&db, &person_id, &org_id, now)?;
    }
    let Some(state) = core.with_read(|db| outbox::state(db, &person_id))? else { return Ok(Tick::Off) };
    if let Some(paused) = state.paused_policy_at.as_deref() {
        if paused == policy_at {
            return Ok(Tick::Paused);
        }
        core.try_db().and_then(|db| outbox::resume(&db, &person_id))?;
    }
    {
        let db = core.try_db()?;
        outbox::purge(&db, &person_id, &telemetry)?;
        outbox::enforce_cap(&db, outbox::OUTBOX_CAP_BYTES)?;
    }
    scan_imports_when_due(core);
    let pass = Pass { telemetry: &telemetry, since: state.capture_since, now };
    let enqueued = collect(core, &person_id, &org_id, &pass)?;
    let uploaded = match config {
        Some(config) if upload_due(core, &state, now) => {
            core.team_telemetry.signal().last_upload = Some(Instant::now());
            Some(upload::run(&upload::Upload {
                core,
                config,
                auth,
                person_id: &person_id,
                org_id: &org_id,
                policy_at: &policy_at,
                timeouts: None,
                max_batches: BATCHES_PER_UPLOAD,
            })?)
        }
        _ => None,
    };
    if uploaded == Some(upload::Ended::Paused) {
        // The server is the authority: forget the cursors too, so nothing
        // from the time it said off is sent when capture comes back.
        let db = core.try_db()?;
        db.execute("DELETE FROM team_telemetry_cursors WHERE person_id = ?1", [&person_id])?;
        return Ok(Tick::Paused);
    }
    Ok(Tick::Capturing { enqueued, uploaded })
}

fn upload_due(core: &BridgeCore, state: &outbox::State, now: DateTime<Utc>) -> bool {
    let waited = core.team_telemetry.signal().last_upload.is_none_or(|last| last.elapsed() >= UPLOAD_EVERY);
    waited && state.next_upload_at.is_none_or(|next| next <= now)
}

/// Read new transcripts of agents run outside Bridge, at most every
/// [`SCAN_EVERY`]. The usage overview runs the same incremental scan.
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
    let env = crate::usage_import::SourceEnv::from_process();
    drop(crate::usage_history::scan_history(core, &env, Some(10_000), None));
}

/// The sources in the order they are read. Each has its own cursor.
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
}

impl Source {
    const ALL: [Self; 10] = [
        Self::BridgeStarted,
        Self::ImportStarted,
        Self::Ledger,
        Self::Imports,
        Self::Quota,
        Self::Presence,
        Self::Entries,
        Self::PullRequests,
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
        }
    }
}

/// Read every source from its cursor and commit what it built. Returns how
/// many events entered the outbox.
pub(crate) fn collect(core: &BridgeCore, person_id: &str, org_id: &str, pass: &Pass<'_>) -> Result<usize, BridgeError> {
    let mut sessions = Sessions::default();
    let mut enqueued = 0;
    for source in Source::ALL {
        for _ in 0..BATCHES_PER_SOURCE {
            let batch = core.with_read(|reader| -> Result<sources::Batch, BridgeError> {
                let cursor = outbox::cursor(reader, person_id, source.name())?;
                source.read(reader, pass, &mut sessions, cursor.as_deref())
            })?;
            let db = core.try_db()?;
            enqueued += outbox::commit(&db, person_id, org_id, source.name(), &batch.position, &batch.events, pass.now)?;
            drop(db);
            if !batch.more {
                break;
            }
        }
    }
    Ok(enqueued)
}

/// How long quitting waits for the last upload.
pub const QUIT_FLUSH_BUDGET: Duration = Duration::from_secs(2);

/// Send what waits, within `budget`, as the app quits. One batch at most; it
/// never delays quit past the budget, whatever the network does.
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
    let Some(config) = config else { return Ok(None) };
    let telemetry = effective_telemetry(core)?;
    let Some((person_id, policy_at)) = core.with_read(signed_in)? else { return Ok(None) };
    let Some(org_id) = telemetry.org_id.clone().filter(|_| telemetry.level > 0) else { return Ok(None) };
    let Some(state) = core.with_read(|db| outbox::state(db, &person_id))? else { return Ok(None) };
    let policy_at = policy_at.unwrap_or_default();
    if state.paused_policy_at.as_deref() == Some(policy_at.as_str()) || state.next_upload_at.is_some_and(|next| next > Utc::now()) {
        return Ok(None);
    }
    {
        let db = core.try_db()?;
        outbox::purge(&db, &person_id, &telemetry)?;
    }
    if core.with_read(|db| outbox::pending(db, &person_id))? == 0 {
        return Ok(None);
    }
    Ok(Some(upload::run(&upload::Upload {
        core,
        config,
        auth,
        person_id: &person_id,
        org_id: &org_id,
        policy_at: &policy_at,
        timeouts: Some((budget / 2, budget)),
        max_batches: 1,
    })?))
}

/// `account/telemetry_status`: what the managing organization records of the
/// signed-in person, and how the uploads are going.
pub fn telemetry_status(core: &BridgeCore) -> Result<wire::TeamTelemetryStatus, BridgeError> {
    let telemetry: EffectiveTelemetry = effective_telemetry(core)?;
    let (pending, state) = core.with_read(|db| -> Result<(u64, Option<outbox::State>), BridgeError> {
        let Some(person) = crate::bridge_account::stored_user(db)? else { return Ok((0, None)) };
        Ok((outbox::pending(db, &person.id)?, outbox::state(db, &person.id)?))
    })?;
    Ok(wire::TeamTelemetryStatus {
        level: telemetry.level,
        scope: wire::TeamTelemetryScope { repositories: telemetry.repositories },
        pending,
        last_upload_at: state.as_ref().and_then(|state| state.last_upload_at.clone()),
        last_error: state.and_then(|state| state.last_error),
    })
}
