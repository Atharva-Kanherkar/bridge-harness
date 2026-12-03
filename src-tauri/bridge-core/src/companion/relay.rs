//! The relay: one thread per host that forwards new attention rows and a
//! changed status to Bridge Cloud, which sends them on to the phones. It runs
//! in core, so the daemon forwards with no window open. It holds no database
//! lock across a request, and nothing ever waits on it.
//!
//! It is quiet by default: signed out, both switches off, or no phone paired,
//! a pass reads the ledger's end and makes no request at all.

use super::cloud::{Cloud, Failure};
use super::settings::{self, RelayState};
use super::status::{self, Status, MAX_BODY, MAX_TITLE};
use crate::attention::{self, AttentionRow};
use crate::cloud_sync::engine::{backoff, jitter, Auth};
use crate::cloud_sync::{AccountAuth, Config};
use crate::events::{CoreEvent, ReceiveError};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// Between passes with nothing pending: cached limits change without an event.
const POLL: Duration = Duration::from_secs(60);
/// Nothing to do (signed out, nothing on, no phone): an event wakes it sooner.
const IDLE: Duration = Duration::from_secs(30 * 60);
/// A status that changed waits at least this long after the last one sent.
pub(crate) const MIN_STATUS_GAP: i64 = 20;
/// While anything runs, the activity is refreshed this often even unchanged,
/// so it never goes stale (the cloud marks it stale after 20 minutes).
pub(crate) const HEARTBEAT: i64 = 15 * 60;
/// With no phone known, the cloud is asked again this often.
pub(crate) const RECHECK_PHONES: i64 = 6 * 60 * 60;
/// Notifications sent in one pass; older ones in a burst are skipped.
pub(crate) const MAX_NOTIFICATIONS: usize = 5;
const FAILURE_BASE: Duration = Duration::from_secs(30);
const FAILURE_CAP: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
pub struct CompanionRuntime {
    woken: Mutex<bool>,
    wake: Condvar,
    started: AtomicBool,
    pacing: Mutex<Pacing>,
}

#[derive(Default)]
struct Pacing {
    last_status: Option<(Status, i64)>,
    failures: u32,
    last_error: Option<String>,
}

impl CompanionRuntime {
    pub(crate) fn last_error(&self) -> Option<String> {
        self.pacing.lock().unwrap_or_else(|p| p.into_inner()).last_error.clone()
    }

    fn pacing(&self) -> std::sync::MutexGuard<'_, Pacing> {
        self.pacing.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn wait(&self, timeout: Duration) {
        let mut woken = self.woken.lock().unwrap_or_else(|p| p.into_inner());
        if !*woken {
            woken = self.wake.wait_timeout(woken, timeout).unwrap_or_else(|p| p.into_inner()).0;
        }
        *woken = false;
    }
}

/// Run a pass soon. Cheap and never blocks.
pub fn wake(core: &BridgeCore) {
    *core.companion.woken.lock().unwrap_or_else(|p| p.into_inner()) = true;
    core.companion.wake.notify_all();
}

/// Start the relay once per core. Returns at once.
pub fn start_companion_relay(core: Arc<BridgeCore>) {
    let auth: Arc<dyn Auth> = Arc::new(AccountAuth(core.clone()));
    start_with(core, Arc::new(Config::resolve), auth);
}

type ConfigSource = Arc<dyn Fn() -> Option<Config> + Send + Sync>;

fn start_with(core: Arc<BridgeCore>, config: ConfigSource, auth: Arc<dyn Auth>) {
    if core.companion.started.swap(true, Ordering::SeqCst) {
        return;
    }
    // Events that can change what the phone shows wake the relay. The
    // listener holds the core weakly, so it ends when the core does.
    let mut events = core.events.subscribe();
    let weak = Arc::downgrade(&core);
    let listener = std::thread::Builder::new().name("bridge-companion-events".into()).spawn(move || loop {
        let wake_for = match events.blocking_recv() {
            Ok(CoreEvent::AttentionChanged | CoreEvent::AccountChanged | CoreEvent::StateChanged) => true,
            Ok(_) => false,
            Err(ReceiveError::Lagged(_)) => true,
            Err(ReceiveError::Closed) => return,
        };
        let Some(core) = weak.upgrade() else { return };
        if core.is_retired() {
            return;
        }
        if wake_for {
            wake(&core);
        }
    });
    if let Err(error) = listener {
        eprintln!("bridge companion relay: could not listen for events: {error}");
    }
    let spawned = std::thread::Builder::new().name("bridge-companion-relay".into()).spawn(move || {
        // Never compete with startup.
        let mut wait = Duration::from_secs(5);
        loop {
            core.companion.wait(wait);
            if core.is_retired() {
                return;
            }
            let account_available = crate::bridge_account::status(&core).map(|status| status.available).unwrap_or(false);
            wait = run_pass(&core, config().as_ref(), account_available, auth.as_ref(), Utc::now());
        }
    });
    if let Err(error) = spawned {
        eprintln!("bridge companion relay: could not start: {error}");
    }
}

/// What one pass decided to send.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Plan {
    pub events: Vec<Value>,
    /// The status the events carry, if any, to remember once sent.
    pub status: Option<Status>,
    /// Wait before the next pass when nothing fails.
    pub wait: Duration,
}

/// One pass: decide, send, remember. Returns how long to wait.
pub(crate) fn run_pass(core: &BridgeCore, config: Option<&Config>, account_available: bool, auth: &dyn Auth, now: DateTime<Utc>) -> Duration {
    match pass(core, config, account_available, auth, now) {
        Ok(wait) => wait,
        Err(error) => {
            let mut pacing = core.companion.pacing();
            pacing.failures = pacing.failures.saturating_add(1);
            pacing.last_error = Some(error.message());
            if error.transient() {
                backoff(pacing.failures.saturating_sub(1), FAILURE_BASE, FAILURE_CAP, jitter())
            } else {
                IDLE
            }
        }
    }
}

fn local(error: BridgeError) -> Failure {
    Failure::Pass(crate::cloud_sync::engine::PassError::Local(format!("Bridge could not read what to send to your iPhone: {error}")))
}

fn pass(core: &BridgeCore, config: Option<&Config>, account_available: bool, auth: &dyn Auth, now: DateTime<Utc>) -> Result<Duration, Failure> {
    let (settings, mut state, latest, signed_in) = {
        let db = core.try_db().map_err(local)?;
        let signed_in = crate::bridge_account::stored_user(&db).map_err(local)?.is_some();
        (settings::load(&db).map_err(local)?, settings::load_state(&db).map_err(local)?, attention::latest_sequence(&db).map_err(local)?, signed_in)
    };
    let save = |state: &RelayState| -> Result<(), Failure> {
        let db = core.try_db().map_err(local)?;
        settings::save_state(&db, state).map_err(local)
    };
    let Some(config) = config.filter(|_| account_available && signed_in && (settings.notifications || settings.limits)) else {
        // Off: keep the cursor at the end so turning it on replays nothing.
        state.cursor = Some(latest);
        save(&state)?;
        forget(core);
        return Ok(IDLE);
    };
    let cloud = Cloud { config, auth };

    if state.known == Some(0) || state.known.is_none() {
        let stale = state.known_at.is_none_or(|at| now.timestamp() - at >= RECHECK_PHONES);
        if stale {
            let phones = cloud.list(core)?;
            state.known = Some(u32::try_from(phones.len()).unwrap_or(u32::MAX));
            state.known_at = Some(now.timestamp());
        }
        if state.known == Some(0) {
            state.cursor = Some(latest);
            save(&state)?;
            forget(core);
            return Ok(IDLE);
        }
    }

    let plan = {
        let db = core.try_db().map_err(local)?;
        let last = core.companion.pacing().last_status.clone();
        plan(&db, &settings, &mut state, latest, last.as_ref(), now).map_err(local)?
    };
    // The cursor moves past what was looked at whether or not it goes out: a
    // notice that could not be sent is not sent late. The island's headline
    // still shows whatever is waiting.
    save(&state)?;
    for event in &plan.events {
        let delivery = cloud.send(core, event)?;
        state.known = Some(delivery.companions);
        state.known_at = Some(now.timestamp());
        if delivery.companions == 0 {
            save(&state)?;
            forget(core);
            return Ok(IDLE);
        }
    }
    save(&state)?;
    let mut pacing = core.companion.pacing();
    pacing.failures = 0;
    pacing.last_error = None;
    if let Some(status) = plan.status {
        if !plan.events.is_empty() {
            pacing.last_status = Some((status, now.timestamp()));
        }
    }
    Ok(plan.wait)
}

/// Nothing to pace against once forwarding stops.
fn forget(core: &BridgeCore) {
    let mut pacing = core.companion.pacing();
    pacing.last_status = None;
    pacing.failures = 0;
}

/// What to send now, from the ledger after the cursor and the current status.
/// Moves the cursor. Pure apart from reads, so the pacing rules are testable.
pub(crate) fn plan(
    db: &rusqlite::Connection,
    settings: &bridge_protocol::messages::CompanionSettings,
    state: &mut RelayState,
    latest: i64,
    last: Option<&(Status, i64)>,
    now: DateTime<Utc>,
) -> Result<Plan, BridgeError> {
    let cursor = state.cursor.unwrap_or(latest);
    let mut notices: Vec<AttentionRow> = Vec::new();
    let mut more = false;
    if settings.notifications {
        let page = attention::list(db, Some(cursor), Some(attention::MAX_LIST_LIMIT), false)?;
        more = page.items.len() as u32 >= attention::MAX_LIST_LIMIT;
        state.cursor = Some(page.items.last().map_or(cursor, |row| row.sequence).max(cursor));
        notices = page
            .items
            .into_iter()
            .filter(|row| row.resolved_at.is_none() && settings.notify_kinds.iter().any(|kind| kind.id() == row.kind.as_str()))
            .collect();
        if notices.len() > MAX_NOTIFICATIONS {
            notices.drain(..notices.len() - MAX_NOTIFICATIONS);
        }
    } else {
        state.cursor = Some(latest);
    }

    let current = status::build(db, settings, now)?;
    let status = settings.limits.then_some(current);
    let mut events: Vec<Value> = notices
        .iter()
        .map(|row| {
            let mut event = json!({ "notification": notification(row) });
            if let Some(status) = &status {
                event["status"] = json!(status);
            }
            event
        })
        .collect();
    let mut wait = if more { Duration::from_secs(1) } else { POLL };
    if events.is_empty() {
        if let Some(status) = &status {
            match last {
                None => events.push(json!({ "status": status })),
                Some((sent, at)) => {
                    let since = now.timestamp() - at;
                    if !sent.same_view(status) {
                        if since >= MIN_STATUS_GAP {
                            events.push(json!({ "status": status }));
                        } else {
                            wait = wait.min(Duration::from_secs((MIN_STATUS_GAP - since).max(1) as u64));
                        }
                    } else if status.busy() && since >= HEARTBEAT {
                        events.push(json!({ "status": status }));
                    }
                }
            }
        }
    }
    Ok(Plan { events, status, wait })
}

fn notification(row: &AttentionRow) -> Value {
    let title = status::clip(&row.title, MAX_TITLE);
    let body = row.body.as_deref().map(|body| status::clip(body, MAX_BODY)).filter(|body| !body.is_empty());
    json!({
        "kind": row.kind.as_str(),
        "title": if title.is_empty() { "Bridge".to_owned() } else { title },
        "body": body,
        "session_id": row.session_id.as_deref().map(|id| status::clip(id, 128)),
    })
}

/// The test notification the page sends.
pub(crate) fn test_event(status: Option<&Status>) -> Value {
    let mut event = json!({
        "notification": {
            "kind": "posted",
            "title": "Bridge is connected",
            "body": "Notifications from this Mac will show up here.",
        }
    });
    if let Some(status) = status {
        event["status"] = json!(status);
    }
    event
}

/// Remember what the page learned: a phone appeared or went away.
pub(crate) fn note_phones(core: &BridgeCore, count: usize, now: DateTime<Utc>) {
    let Ok(db) = core.try_db() else { return };
    let Ok(mut state) = settings::load_state(&db) else { return };
    let known = Some(u32::try_from(count).unwrap_or(u32::MAX));
    if state.known != known {
        state.known = known;
        state.known_at = Some(now.timestamp());
        if settings::save_state(&db, &state).is_err() {
            return;
        }
        drop(db);
        // A new phone gets the status at once.
        core.companion.pacing().last_status = None;
        wake(core);
    }
}

/// Used by the test send, which has no pacing of its own.
pub(crate) fn current_status(core: &BridgeCore, now: DateTime<Utc>) -> Result<Option<Status>, BridgeError> {
    let db = core.try_db()?;
    let settings = settings::load(&db)?;
    Ok(settings.limits.then(|| status::build(&db, &settings, now)).transpose()?)
}
