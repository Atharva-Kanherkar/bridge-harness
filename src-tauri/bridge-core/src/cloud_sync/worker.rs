//! The background worker: one thread per host that runs a pass whenever it is
//! woken (a local change, the account changing, a collection turned on,
//! "sync now") or its timer runs out. It holds no database lock across a
//! request, and only a cloud data delete ever waits on it, so startup, a turn
//! and shutdown never do.

use super::collection::{valid_collection_name, Collection};
use super::config::Config;
use super::engine::{self, Auth, Outcome, PassError};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use chrono::Utc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

/// Between passes while syncing. Other devices' changes arrive within this.
const STEADY: Duration = Duration::from_secs(5 * 60);
/// Nothing to do (signed out, nothing on, or sign-in refused): a wake from
/// the account or a switch is what starts the next pass.
const IDLE: Duration = Duration::from_secs(60 * 60);
const FAILURE_BASE: Duration = Duration::from_secs(30);
const FAILURE_CAP: Duration = Duration::from_secs(30 * 60);
/// The first pass waits a moment so it never competes with startup.
const FIRST_PASS: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct SyncRuntime {
    collections: RwLock<Vec<Arc<dyn Collection>>>,
    signal: Mutex<Signal>,
    wake: Condvar,
    started: AtomicBool,
    /// Held for a whole pass, a device call, and a cloud data delete: no pass
    /// runs between the start of a delete and the end of its local cleanup, and
    /// concurrent calls cannot register two devices for this Mac after a revoke.
    exclusive: Mutex<()>,
    /// The person whose `/v1/me` a pass with nothing on last asked, and
    /// when: an organization that manages them through its directory is
    /// found within a day, though nothing here names it.
    management_checked: Mutex<Option<(String, std::time::Instant)>>,
    /// The cloud a shared workflow's run confirms membership with, in place
    /// of the configured address and the Bridge account. Tests only.
    #[cfg(test)]
    access: RwLock<Option<CloudAccess>>,
}

/// A stand-in cloud for confirming membership before a shared run. Tests only.
#[cfg(test)]
#[derive(Clone)]
pub(crate) struct CloudAccess {
    pub config: Option<Config>,
    pub auth: Arc<dyn Auth>,
    pub account_available: bool,
}

#[derive(Default)]
struct Signal {
    /// Run a pass now: the account changed, a switch was turned on, or
    /// "sync now".
    woken: bool,
    /// A collection wrote something locally. Starts a pass too, unless the
    /// last one ended in "sign in again": then only the person can fix it,
    /// and another pass would just ask the cloud to refuse it again.
    local_change: bool,
    syncing: bool,
    last: Option<Result<Outcome, PassError>>,
    failures: u32,
    passes: u64,
}

/// What the status method reports about the worker itself.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct WorkerState {
    pub syncing: bool,
    pub last_error: Option<String>,
}

/// How often a pass with nothing on asks whether an organization now
/// manages a person nothing here says it does.
pub(crate) const MANAGEMENT_CHECK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);

impl SyncRuntime {
    /// Whether a pass with nothing on should ask `/v1/me` for `person_id`
    /// to find an organization that manages them.
    pub(crate) fn management_check_due(&self, person_id: &str) -> bool {
        let checked = self.management_checked.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        checked.as_ref().is_none_or(|(person, at)| person != person_id || at.elapsed() >= MANAGEMENT_CHECK_EVERY)
    }

    pub(crate) fn management_checked(&self, person_id: &str) {
        *self.management_checked.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((person_id.to_owned(), std::time::Instant::now()));
    }

    fn signal(&self) -> std::sync::MutexGuard<'_, Signal> {
        self.signal.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Exclude sync passes until the guard drops. Never take it while
    /// holding the database lock: a pass holds this and then takes that.
    pub(crate) fn exclusive(&self) -> std::sync::MutexGuard<'_, ()> {
        self.exclusive.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Confirm membership against this cloud instead. Tests only.
    #[cfg(test)]
    pub(crate) fn set_access(&self, access: CloudAccess) {
        *self.access.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(access);
    }

    #[cfg(test)]
    pub(crate) fn access(&self) -> Option<CloudAccess> {
        self.access.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    pub(crate) fn collections(&self) -> Vec<Arc<dyn Collection>> {
        self.collections.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    /// Passes run so far. Tests use it to see a wake turn into a pass.
    pub(crate) fn passes(&self) -> u64 {
        self.signal().passes
    }

    /// Whether a wake is waiting, clearing it. Tests use it to see who wakes.
    #[cfg(test)]
    pub(crate) fn take_woken(&self) -> bool {
        std::mem::take(&mut self.signal().woken)
    }

    pub(crate) fn state(&self) -> WorkerState {
        let signal = self.signal();
        let last_error = match &signal.last {
            Some(Err(error)) if *error != PassError::PersonChanged => Some(error.message()),
            _ => None,
        };
        WorkerState { syncing: signal.syncing, last_error }
    }

    /// Sleep until woken or `timeout` passes.
    fn wait(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut signal = self.signal();
        // Waiting on the person: a sign-in, or reading the managed notice.
        let blocked = matches!(signal.last, Some(Err(PassError::SignInAgain | PassError::DeviceRevoked) | Ok(Outcome::Held)));
        while !(signal.woken || (signal.local_change && !blocked)) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            signal = self.wake.wait_timeout(signal, remaining).map_or_else(|poisoned| poisoned.into_inner().0, |(guard, _)| guard);
        }
        signal.woken = false;
        signal.local_change = false;
    }

    /// How long to sleep after the last pass.
    fn next_wait(&self) -> Duration {
        let signal = self.signal();
        match &signal.last {
            None => FIRST_PASS,
            Some(Ok(Outcome::Synced { .. })) => STEADY,
            Some(Ok(Outcome::Idle(_) | Outcome::Held)) => IDLE,
            Some(Err(error)) if error.transient() => engine::backoff(signal.failures.saturating_sub(1), FAILURE_BASE, FAILURE_CAP, engine::jitter()),
            Some(Err(_)) => IDLE,
        }
    }
}

/// Make a collection syncable. Its name must be the cloud's kind of name; a
/// second registration under one name replaces the first.
pub fn register_collection(core: &BridgeCore, collection: Arc<dyn Collection>) -> Result<(), BridgeError> {
    let name = collection.name();
    if !valid_collection_name(name) {
        return Err(BridgeError::Invalid(format!("{name:?} is not a collection name Bridge Cloud accepts.")));
    }
    let mut collections = core.sync.collections.write().unwrap_or_else(|poisoned| poisoned.into_inner());
    collections.retain(|existing| existing.name() != name);
    collections.push(collection);
    Ok(())
}

/// Run a pass soon. Cheap and never blocks: safe to call from anywhere,
/// including while holding the database lock.
pub fn wake(core: &BridgeCore) {
    core.sync.signal().woken = true;
    core.sync.wake.notify_all();
}

/// A collection wrote something locally that may need to go up. Cheap and
/// never blocks.
pub fn notify_local_change(core: &BridgeCore) {
    core.sync.signal().local_change = true;
    core.sync.wake.notify_all();
}

/// The Bridge account as the token source.
pub(crate) struct AccountAuth(pub(crate) Arc<BridgeCore>);

impl Auth for AccountAuth {
    fn token(&self, person_id: &str) -> Option<Zeroizing<String>> {
        crate::bridge_account::access_token_for_person(&self.0, person_id)
    }

    fn refresh(&self, person_id: &str, rejected: Option<&str>) -> super::engine::CloudToken {
        crate::bridge_account::refresh_for_cloud(&self.0, person_id, rejected)
    }

    fn select_org(&self, person_id: &str, organization_id: &str) -> super::engine::OrgSession {
        crate::bridge_account::select_organization(&self.0, person_id, organization_id)
    }
}

/// Register the collections this build syncs and start the worker, once per
/// core. Returns at once.
pub fn start_cloud_sync(core: Arc<BridgeCore>) {
    for collection in builtin_collections() {
        if let Err(error) = register_collection(&core, collection) {
            eprintln!("bridge cloud sync: {error}");
        }
    }
    let auth = Arc::new(AccountAuth(core.clone()));
    start_with(core, Arc::new(Config::resolve), auth);
}

/// Every collection this build of Bridge syncs.
pub(crate) fn builtin_collections() -> Vec<Arc<dyn Collection>> {
    vec![
        Arc::new(super::memory::Memory::default()),
        Arc::new(super::settings::Settings::default()),
        Arc::new(super::taste_rules::TasteRules::default()),
        Arc::new(super::workflows::Workflows::default()),
    ]
}

pub(crate) type ConfigSource = Arc<dyn Fn() -> Option<Config> + Send + Sync>;

pub(crate) fn start_with(core: Arc<BridgeCore>, config: ConfigSource, auth: Arc<dyn Auth>) {
    if core.sync.started.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new().name("bridge-cloud-sync".into()).spawn(move || loop {
        let wait = core.sync.next_wait();
        core.sync.wait(wait);
        if core.is_retired() {
            return;
        }
        // Recorded for status inside; nothing else to do with it here.
        run_once(&core, config().as_ref(), auth.as_ref()).ok();
    });
    if spawned.is_err() {
        eprintln!("bridge cloud sync: could not start its worker thread");
    }
}

/// One pass, recorded for status, with a refetch hint when anything moved.
pub(crate) fn run_once(core: &BridgeCore, config: Option<&Config>, auth: &dyn Auth) -> Result<Outcome, PassError> {
    // Waits out a cloud data delete; the pass then reads the switches as the
    // delete left them.
    let _exclusive = core.sync.exclusive();
    let collections = core.sync.collections();
    let before = core.sync.state();
    core.sync.signal().syncing = true;
    let result = engine::run(core, config, auth, &collections, Utc::now());
    {
        let mut signal = core.sync.signal();
        signal.syncing = false;
        signal.failures = match &result {
            Err(error) if error.transient() => signal.failures.saturating_add(1),
            _ => 0,
        };
        signal.last = Some(result.clone());
        signal.passes += 1;
    }
    // A held pass has a notice for the Account page to show.
    let moved = matches!(result, Ok(Outcome::Synced { changed: true } | Outcome::Held)) || core.sync.state() != before;
    if moved {
        super::announce(core);
    }
    result
}
