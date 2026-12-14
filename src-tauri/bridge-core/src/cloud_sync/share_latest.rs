//! "Always share the latest version" (artifacts A2, `docs/artifacts.md`):
//! once its author stops editing a published page, this Mac publishes the
//! page to its link, so the link follows the page without a Publish click.
//!
//! Every notes change marks its page in a [`Queue`]; another edit moves the
//! page's time back, so a page is looked at only after [`QUIET`] without
//! edits. One thread publishes each page as its time comes
//! ([`super::artifacts::publish_latest`]). The cloud keeps the link moving
//! forward only and at most once a minute; a page inside that minute waits
//! for it rather than leaving its last edit off the link.

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use chrono::Utc;

use super::artifacts::{self, LatestOutcome};
use super::engine::Auth;
use super::worker::ConfigSource;
use crate::runtime::BridgeCore;

/// How long a page goes without an edit before its link moves.
pub(crate) const QUIET: Duration = Duration::from_secs(30);
/// A publish that failed (offline, the cloud down) is tried again after this.
const RETRY: Duration = Duration::from_secs(60);
/// Tries for one edit before it waits for the next one.
const ATTEMPTS: u32 = 5;
/// The longest the thread sleeps with nothing queued.
const IDLE: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Due {
    at: Instant,
    attempts: u32,
}

/// Pages waiting to be published, each with the time it is due.
#[derive(Default)]
pub struct Queue {
    pending: Mutex<HashMap<String, Due>>,
    wake: Condvar,
}

impl Queue {
    fn pending(&self) -> MutexGuard<'_, HashMap<String, Due>> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A page changed: look at it once it has gone [`QUIET`] without
    /// another change. Cheap and never blocks on the network, so the notes
    /// change listener calls it for every change, its own or a pulled one;
    /// the publish itself decides whether this Mac made the edit.
    pub fn touch(&self, page_id: &str) {
        self.touch_at(page_id, Instant::now());
    }

    fn touch_at(&self, page_id: &str, now: Instant) {
        self.pending().insert(page_id.to_owned(), Due { at: now + QUIET, attempts: 0 });
        self.wake.notify_all();
    }

    /// Look at a page again at `at`, unless an edit since queued it anew.
    fn retry(&self, page_id: &str, at: Instant, attempts: u32) {
        self.pending().entry(page_id.to_owned()).or_insert(Due { at, attempts });
        self.wake.notify_all();
    }

    /// The pages due by `now`, taken off the queue with the tries they had,
    /// and how long until the next one.
    fn take_due(&self, now: Instant) -> (Vec<(String, u32)>, Option<Duration>) {
        let mut pending = self.pending();
        let mut due: Vec<(String, u32)> = pending.iter().filter(|(_, due)| due.at <= now).map(|(page, due)| (page.clone(), due.attempts)).collect();
        due.sort();
        for (page, _) in &due {
            pending.remove(page);
        }
        let next = pending.values().map(|due| due.at.saturating_duration_since(now)).min();
        (due, next)
    }

    /// Sleep until `timeout` passes or the queue changes.
    fn wait(&self, timeout: Duration) {
        let pending = self.pending();
        drop(self.wake.wait_timeout(pending, timeout).unwrap_or_else(PoisonError::into_inner));
    }

    #[cfg(test)]
    pub(crate) fn is_queued(&self, page_id: &str) -> bool {
        self.pending().contains_key(page_id)
    }
}

/// Queue every published page once, then publish pages as they come due.
/// Started with the sync worker; returns at once.
pub(crate) fn start(core: Arc<BridgeCore>, config: ConfigSource, auth: Arc<dyn Auth>) {
    // An edit made just before Bridge last quit has no timer any more.
    for page in artifacts::published_pages(&core.notes) {
        core.sync.share_latest().touch(&page);
    }
    let spawned = std::thread::Builder::new().name("bridge-share-latest".into()).spawn(move || loop {
        let queue = core.sync.share_latest();
        let (due, next) = queue.take_due(Instant::now());
        if due.is_empty() {
            queue.wait(next.unwrap_or(IDLE));
        }
        if core.is_retired() {
            return;
        }
        if due.is_empty() {
            continue;
        }
        // No Bridge Cloud in this build: nothing is ever published.
        let Some(config) = config() else { continue };
        for (page, attempts) in due {
            publish_due(&core, &config, auth.as_ref(), &page, attempts);
        }
    });
    if spawned.is_err() {
        eprintln!("bridge cloud sync: could not start the share latest thread");
    }
}

/// Publish one due page, queueing it again when the cloud asks to wait or
/// the publish failed.
pub(crate) fn publish_due(core: &BridgeCore, config: &super::Config, auth: &dyn Auth, page_id: &str, attempts: u32) -> Option<LatestOutcome> {
    let queue = core.sync.share_latest();
    match artifacts::publish_latest(core, config, auth, page_id, Utc::now()) {
        Ok(LatestOutcome::RetryAt(at)) => {
            if attempts + 1 < ATTEMPTS {
                let wait = (at - Utc::now()).to_std().unwrap_or(Duration::ZERO);
                queue.retry(page_id, Instant::now() + wait, attempts + 1);
            }
            Some(LatestOutcome::RetryAt(at))
        }
        Ok(outcome) => Some(outcome),
        Err(error) => {
            if attempts + 1 < ATTEMPTS {
                queue.retry(page_id, Instant::now() + RETRY, attempts + 1);
            } else {
                eprintln!("bridge share latest: gave up publishing {page_id}: {error}");
            }
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_is_due_only_after_it_goes_quiet() {
        let queue = Queue::default();
        let start = Instant::now();
        queue.touch_at("p1", start);
        queue.touch_at("p1", start + Duration::from_secs(10));
        let (due, next) = queue.take_due(start + Duration::from_secs(35));
        assert!(due.is_empty(), "the second edit moved its time to 40 s");
        assert_eq!(next, Some(Duration::from_secs(5)));
        let (due, next) = queue.take_due(start + Duration::from_secs(40));
        assert_eq!(due, [("p1".to_owned(), 0)]);
        assert_eq!(next, None, "taken off the queue");
    }

    #[test]
    fn only_due_pages_are_taken() {
        let queue = Queue::default();
        let start = Instant::now();
        queue.touch_at("early", start);
        queue.touch_at("late", start + Duration::from_secs(20));
        let (due, next) = queue.take_due(start + QUIET);
        assert_eq!(due, [("early".to_owned(), 0)]);
        assert_eq!(next, Some(Duration::from_secs(20)));
        assert!(queue.is_queued("late"));
    }

    #[test]
    fn a_retry_keeps_its_tries_and_never_delays_a_newer_edit() {
        let queue = Queue::default();
        let start = Instant::now();
        queue.retry("p1", start + RETRY, 2);
        assert_eq!(queue.take_due(start + RETRY).0, [("p1".to_owned(), 2)]);
        queue.touch_at("p2", start);
        queue.retry("p2", start + Duration::from_secs(600), 1);
        assert_eq!(queue.take_due(start + QUIET).0, [("p2".to_owned(), 0)], "the edit's own time and tries stand");
    }
}
