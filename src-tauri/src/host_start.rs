//! Starting the runtime host without holding up the window.
//!
//! Attaching to (or booting) the host takes a second or two. It runs on a
//! worker thread, so the window is drawn and the page loads meanwhile. What
//! the page asks for before the host is up is held here and answered in order
//! once the start has ended, however it ended.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;

/// Calls that arrived before the start ended.
enum Held<T> {
    Starting(Vec<T>),
    Ended,
}

/// One start of the host: `Outcome` is how it ended, `Call` a held call.
pub(crate) struct HostStart<Outcome, Call> {
    held: Mutex<Held<Call>>,
    outcome: Mutex<Option<Outcome>>,
    cancelled: AtomicBool,
    worker: Mutex<Option<JoinHandle<()>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl<Outcome: Send + 'static, Call: Send + 'static> HostStart<Outcome, Call> {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(HostStart {
            held: Mutex::new(Held::Starting(Vec::new())),
            outcome: Mutex::new(None),
            cancelled: AtomicBool::new(false),
            worker: Mutex::new(None),
        })
    }

    /// Run `start` on a worker thread, then `ended` on the same thread.
    /// `ended` is expected to move to the main thread and call
    /// [`Self::take_outcome`] there.
    pub(crate) fn begin(
        self: &Arc<Self>,
        start: impl FnOnce(&AtomicBool) -> Outcome + Send + 'static,
        ended: impl FnOnce() + Send + 'static,
    ) -> std::io::Result<()> {
        let this = self.clone();
        let worker = std::thread::Builder::new().name("host-start".into()).spawn(move || {
            let outcome = start(&this.cancelled);
            *lock(&this.outcome) = Some(outcome);
            ended();
        })?;
        *lock(&self.worker) = Some(worker);
        Ok(())
    }

    /// How the start ended, for the one caller that acts on it.
    pub(crate) fn take_outcome(&self) -> Option<Outcome> {
        lock(&self.outcome).take()
    }

    /// Keep `call` until the start has ended. Hands it back when it already
    /// has.
    pub(crate) fn hold(&self, call: Call) -> Option<Call> {
        match &mut *lock(&self.held) {
            Held::Starting(calls) => {
                calls.push(call);
                None
            }
            Held::Ended => Some(call),
        }
    }

    /// The start has ended: the held calls, oldest first.
    pub(crate) fn release(&self) -> Vec<Call> {
        match std::mem::replace(&mut *lock(&self.held), Held::Ended) {
            Held::Starting(calls) => calls,
            Held::Ended => Vec::new(),
        }
    }

    /// The app is quitting: ask a start still under way to stop, and wait
    /// until it has, so nothing it launched is left behind.
    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        let worker = lock(&self.worker).take();
        if worker.is_some_and(|worker| worker.join().is_err()) {
            crate::diagnostics::record("the host start stopped unexpectedly while Bridge was quitting");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn calls_wait_for_the_start_and_keep_their_order() {
        let start = HostStart::<&str, u32>::new();
        let (go, wait) = mpsc::channel();
        let (tell, ended) = mpsc::channel();
        start
            .begin(
                move |_| {
                    wait.recv_timeout(Duration::from_secs(20)).unwrap();
                    "running"
                },
                move || tell.send(()).unwrap(),
            )
            .unwrap();
        assert!([1, 2, 3].into_iter().all(|call| start.hold(call).is_none()));
        assert_eq!(start.take_outcome(), None, "still starting");
        go.send(()).unwrap();
        ended.recv_timeout(Duration::from_secs(20)).unwrap();
        assert_eq!(start.take_outcome(), Some("running"));
        assert_eq!(start.release(), [1, 2, 3]);
        assert_eq!(start.hold(4), Some(4), "nothing is held once the start has ended");
        assert!(start.release().is_empty());
    }

    #[test]
    fn quitting_stops_a_start_under_way_and_waits_for_it() {
        let start = HostStart::<&str, u32>::new();
        let (tell, running) = mpsc::channel();
        start
            .begin(
                move |cancelled| {
                    tell.send(()).unwrap();
                    while !cancelled.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                    "cancelled"
                },
                || {},
            )
            .unwrap();
        running.recv_timeout(Duration::from_secs(20)).unwrap();
        start.cancel();
        assert_eq!(start.take_outcome(), Some("cancelled"));
    }
}
