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

/// Between passes while syncing, and while held on the managed notice: other
/// devices' changes, and the managing organization's policy, arrive within
/// this.
const STEADY: Duration = Duration::from_secs(5 * 60);
/// Notes poll their owners' change feeds between full passes: one small
/// request per space when nothing moved.
const NOTES_POLL: Duration = Duration::from_secs(15);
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
    /// "Sync now" asked: the next pass asks `/v1/me` even with nothing on
    /// and its daily check done.
    check_requested: AtomicBool,
    /// What reading shared pages learned this run (artifacts A5). In memory only.
    pub(crate) readings: super::shared::Readings,
    /// Published pages waiting to move their link to the latest version.
    share_latest: Arc<super::share_latest::Queue>,
    /// The cloud a shared workflow's run confirms membership with, in place
    /// of the configured address and the Bridge account. Tests only.
    #[cfg(test)]
    access: RwLock<Option<CloudAccess>>,
    /// A stand-in Bridge Cloud for the agent artifact tools. Tests and evals only.
    #[cfg(test)]
    agent_port: RwLock<Option<Arc<dyn crate::artifacts_agent::ArtifactsPort>>>,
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

impl SyncRuntime {
    /// The next pass asks `/v1/me` whatever its daily check says.
    pub(crate) fn request_management_check(&self) {
        self.check_requested.store(true, Ordering::SeqCst);
    }

    pub(crate) fn take_management_check_request(&self) -> bool {
        self.check_requested.swap(false, Ordering::SeqCst)
    }

    /// The queue of published pages to move to their latest version. The
    /// notes change listener feeds it.
    pub fn share_latest(&self) -> &Arc<super::share_latest::Queue> {
        &self.share_latest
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

    /// Answer the agent artifact tools from this stand-in. Tests only.
    #[cfg(test)]
    pub(crate) fn set_agent_port(&self, port: Arc<dyn crate::artifacts_agent::ArtifactsPort>) {
        *self.agent_port.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(port);
    }

    #[cfg(test)]
    pub(crate) fn agent_port(&self) -> Option<Arc<dyn crate::artifacts_agent::ArtifactsPort>> {
        self.agent_port.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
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
        let blocked = matches!(signal.last, Some(Err(PassError::SignInAgain | PassError::DeviceRevoked) | Ok(Outcome::Held { .. })));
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
            // A held pass syncs no records but still reads the managing
            // organization's policy, telemetry level included, and the
            // person may leave the notice unread for days.
            Some(Ok(Outcome::Synced { .. } | Outcome::Held { .. })) => STEADY,
            Some(Ok(Outcome::Idle(_))) => IDLE,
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
        Arc::new(super::notes::NotesCollection),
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
    let (notes_core, notes_config, notes_auth) = (core.clone(), config.clone(), auth.clone());
    super::share_latest::start(core.clone(), config.clone(), auth.clone());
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
    let notes = std::thread::Builder::new().name("bridge-notes-sync".into()).spawn(move || loop {
        std::thread::sleep(NOTES_POLL);
        if notes_core.is_retired() {
            return;
        }
        let _exclusive = notes_core.sync.exclusive();
        let collections = notes_core.sync.collections();
        match engine::notes_pass(&notes_core, notes_config().as_ref(), notes_auth.as_ref(), &collections) {
            Ok(true) => super::announce(&notes_core),
            Ok(false) => {}
            // The next full pass records it for the Notes switch.
            Err(error) => eprintln!("bridge notes sync: {}", error.message()),
        }
        super::comments::after_pass(&notes_core);
    });
    if notes.is_err() {
        eprintln!("bridge cloud sync: could not start the notes thread");
    }
}

/// One pass, recorded for status, with a refetch hint when anything moved.
pub(crate) fn run_once(core: &BridgeCore, config: Option<&Config>, auth: &dyn Auth) -> Result<Outcome, PassError> {
    // Waits out a cloud data delete; the pass then reads the switches as the
    // delete left them.
    let _exclusive = core.sync.exclusive();
    let collections = core.sync.collections();
    let before = core.sync.state();
    let was_held = matches!(core.sync.signal().last, Some(Ok(Outcome::Held { .. })));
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
    // The first held pass has a notice for the Account page to show; a later
    // one only what it changed, so an open page does not read every pass.
    let moved = match result {
        Ok(Outcome::Synced { changed }) => changed,
        Ok(Outcome::Held { changed }) => changed || !was_held,
        _ => false,
    } || core.sync.state() != before;
    if moved {
        super::announce(core);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::super::engine::Idle;
    use super::*;

    fn wait_after(last: Option<Result<Outcome, PassError>>) -> Duration {
        let runtime = SyncRuntime::default();
        runtime.signal().last = last;
        runtime.next_wait()
    }

    #[test]
    fn a_held_pass_checks_again_in_five_minutes() {
        assert_eq!(wait_after(None), FIRST_PASS);
        assert_eq!(wait_after(Some(Ok(Outcome::Synced { changed: false }))), STEADY);
        // A held pass still reads the organization's policy, and a person
        // may leave the notice unread for days.
        assert_eq!(wait_after(Some(Ok(Outcome::Held { changed: false }))), STEADY);
        for idle in [Idle::NoAddress, Idle::SignedOut, Idle::NothingOn] {
            assert_eq!(wait_after(Some(Ok(Outcome::Idle(idle)))), IDLE, "{idle:?}");
        }
        assert_eq!(wait_after(Some(Err(PassError::SignInAgain))), IDLE);
    }

    #[test]
    fn a_wake_gets_through_a_held_wait_and_a_local_change_does_not() {
        let scratch = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(scratch.path());
        core.sync.signal().last = Some(Ok(Outcome::Held { changed: false }));
        notify_local_change(&core);
        let started = Instant::now();
        core.sync.wait(Duration::from_millis(50));
        assert!(started.elapsed() >= Duration::from_millis(50), "nothing syncs before the notice is read");

        wake(&core);
        let started = Instant::now();
        core.sync.wait(Duration::from_secs(30));
        assert!(started.elapsed() < Duration::from_secs(10), "a wake ends a held wait: {:?}", started.elapsed());
    }
}
