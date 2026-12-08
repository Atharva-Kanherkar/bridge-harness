//! Idle and system sleep assertion held while unattended Auto runs are active.
//!
//! On macOS, spawning `/usr/bin/caffeinate -i -m -s -w <pid>` keeps idle, disk,
//! and AC-power system sleep off for the lifetime of active runs, and `-w <pid>`
//! lets the OS release the assertion automatically if the daemon exits hard.
//! Battery lid-close sleep is still enforced by macOS firmware unless the user
//! runs in clamshell mode (AC + external display). On other platforms the guard
//! tracks active sessions without spawning a subprocess.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

/// Running wake-assertion handle. Dropping it releases the OS assertion.
pub trait WakeHandle: Send + Sync {
    fn release(&mut self);
}

/// Factory for OS wake assertions. Swapped for a recorder in unit tests.
pub trait WakeSpawner: Send + Sync {
    fn acquire(&self) -> Result<Box<dyn WakeHandle>, String>;
}

struct NoopHandle;

impl WakeHandle for NoopHandle {
    fn release(&mut self) {}
}

struct NoopSpawner;

impl WakeSpawner for NoopSpawner {
    fn acquire(&self) -> Result<Box<dyn WakeHandle>, String> {
        Ok(Box::new(NoopHandle))
    }
}

#[cfg(all(target_os = "macos", not(test)))]
struct MacOsCaffeinateHandle {
    child: Option<std::process::Child>,
}

#[cfg(all(target_os = "macos", not(test)))]
impl WakeHandle for MacOsCaffeinateHandle {
    fn release(&mut self) {
        if let Some(mut child) = self.child.take() {
            child.kill().ok();
            child.wait().ok();
        }
    }
}

#[cfg(all(target_os = "macos", not(test)))]
impl Drop for MacOsCaffeinateHandle {
    fn drop(&mut self) {
        self.release();
    }
}

#[cfg(all(target_os = "macos", not(test)))]
struct MacOsCaffeinateSpawner;

#[cfg(all(target_os = "macos", not(test)))]
impl WakeSpawner for MacOsCaffeinateSpawner {
    fn acquire(&self) -> Result<Box<dyn WakeHandle>, String> {
        use std::process::{Command, Stdio};
        let pid = std::process::id().to_string();
        let child = Command::new("/usr/bin/caffeinate")
            .args(["-i", "-m", "-s", "-w", &pid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("failed to spawn /usr/bin/caffeinate: {error}"))?;
        Ok(Box::new(MacOsCaffeinateHandle { child: Some(child) }))
    }
}

#[derive(Default)]
struct GuardState {
    sessions: HashSet<String>,
    handle: Option<Box<dyn WakeHandle>>,
}

/// Reference-counted wake-assertion registry keyed by session id.
pub struct SleepGuard {
    spawner: Arc<dyn WakeSpawner>,
    state: Mutex<GuardState>,
}

impl std::fmt::Debug for SleepGuard {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.active_count();
        formatter
            .debug_struct("SleepGuard")
            .field("active_sessions", &count)
            .finish()
    }
}

impl Default for SleepGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl SleepGuard {
    /// Production guard: uses `caffeinate` on macOS and a no-op elsewhere.
    /// Under `cfg(test)`, defaults to a no-op so unit tests never spawn OS
    /// sleep assertions against the test runner.
    pub fn new() -> Self {
        #[cfg(all(target_os = "macos", not(test)))]
        let spawner: Arc<dyn WakeSpawner> = Arc::new(MacOsCaffeinateSpawner);
        #[cfg(any(not(target_os = "macos"), test))]
        let spawner: Arc<dyn WakeSpawner> = Arc::new(NoopSpawner);
        Self::with_spawner(spawner)
    }

    /// Guard with no OS side effects.
    pub fn noop() -> Self {
        Self::with_spawner(Arc::new(NoopSpawner))
    }

    /// Guard backed by an explicit [`WakeSpawner`] (for tests).
    pub fn with_spawner(spawner: Arc<dyn WakeSpawner>) -> Self {
        Self {
            spawner,
            state: Mutex::new(GuardState::default()),
        }
    }

    /// Hold the wake assertion on behalf of `session_id`. Idempotent per session.
    /// A failed OS spawn is logged once and never prevents an Auto run from starting.
    pub fn acquire(&self, session_id: &str) {
        let mut guard = match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if !guard.sessions.insert(session_id.to_owned()) {
            return;
        }
        if guard.handle.is_none() {
            match self.spawner.acquire() {
                Ok(handle) => guard.handle = Some(handle),
                Err(error) => eprintln!("[auto] sleep assertion unavailable: {error}"),
            }
        }
    }

    /// Release `session_id`'s claim on the wake assertion. Stops the OS assertion
    /// only once the last active session releases.
    pub fn release(&self, session_id: &str) {
        let mut released = None;
        {
            let mut guard = match self.state.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            if !guard.sessions.remove(session_id) {
                return;
            }
            if guard.sessions.is_empty() {
                released = guard.handle.take();
            }
        }
        if let Some(mut handle) = released {
            handle.release();
        }
    }

    /// Number of sessions currently holding a wake claim.
    pub fn active_count(&self) -> usize {
        let guard = match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.sessions.len()
    }

    /// True if `session_id` currently holds a wake claim.
    pub fn is_holding(&self, session_id: &str) -> bool {
        let guard = match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.sessions.contains(session_id)
    }

    /// True when the underlying OS assertion is currently active.
    pub fn is_awake_assertion_live(&self) -> bool {
        let guard = match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.handle.is_some()
    }
}

impl Drop for SleepGuard {
    fn drop(&mut self) {
        let released = match self.state.lock() {
            Ok(mut guard) => {
                guard.sessions.clear();
                guard.handle.take()
            }
            Err(poisoned) => {
                let mut guard = poisoned.into_inner();
                guard.sessions.clear();
                guard.handle.take()
            }
        };
        if let Some(mut handle) = released {
            handle.release();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct SharedCounterSpawner {
        acquires: Arc<AtomicUsize>,
        releases: Arc<AtomicUsize>,
        fail: bool,
    }

    struct SharedCounterHandle {
        releases: Arc<AtomicUsize>,
        released: bool,
    }

    impl WakeHandle for SharedCounterHandle {
        fn release(&mut self) {
            if !self.released {
                self.released = true;
                self.releases.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    impl WakeSpawner for SharedCounterSpawner {
        fn acquire(&self) -> Result<Box<dyn WakeHandle>, String> {
            if self.fail {
                return Err("unavailable".into());
            }
            self.acquires.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(SharedCounterHandle {
                releases: Arc::clone(&self.releases),
                released: false,
            }))
        }
    }

    fn counters(fail: bool) -> (Arc<AtomicUsize>, Arc<AtomicUsize>, Arc<SharedCounterSpawner>) {
        let acquires = Arc::new(AtomicUsize::new(0));
        let releases = Arc::new(AtomicUsize::new(0));
        let spawner = Arc::new(SharedCounterSpawner {
            acquires: Arc::clone(&acquires),
            releases: Arc::clone(&releases),
            fail,
        });
        (acquires, releases, spawner)
    }

    #[test]
    fn refcounts_across_multiple_sessions_and_releases_on_last() {
        let (acquires, releases, spawner) = counters(false);
        let guard = SleepGuard::with_spawner(spawner);

        guard.acquire("s1");
        guard.acquire("s1");
        assert_eq!(guard.active_count(), 1);
        assert!(guard.is_holding("s1"));
        assert!(guard.is_awake_assertion_live());
        assert_eq!(acquires.load(Ordering::SeqCst), 1);

        guard.acquire("s2");
        assert_eq!(guard.active_count(), 2);
        assert_eq!(acquires.load(Ordering::SeqCst), 1);

        guard.release("s1");
        assert_eq!(guard.active_count(), 1);
        assert!(!guard.is_holding("s1"));
        assert!(guard.is_awake_assertion_live());
        assert_eq!(releases.load(Ordering::SeqCst), 0);

        guard.release("unknown");
        assert_eq!(guard.active_count(), 1);

        guard.release("s2");
        assert_eq!(guard.active_count(), 0);
        assert!(!guard.is_awake_assertion_live());
        assert_eq!(releases.load(Ordering::SeqCst), 1);

        guard.acquire("s3");
        assert_eq!(acquires.load(Ordering::SeqCst), 2);
        drop(guard);
        assert_eq!(releases.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn failed_spawn_still_tracks_session_without_panicking() {
        let (acquires, releases, spawner) = counters(true);
        let guard = SleepGuard::with_spawner(spawner);
        guard.acquire("s1");
        assert_eq!(guard.active_count(), 1);
        assert!(!guard.is_awake_assertion_live());
        assert_eq!(acquires.load(Ordering::SeqCst), 0);
        guard.release("s1");
        assert_eq!(guard.active_count(), 0);
        assert_eq!(releases.load(Ordering::SeqCst), 0);
    }
}
