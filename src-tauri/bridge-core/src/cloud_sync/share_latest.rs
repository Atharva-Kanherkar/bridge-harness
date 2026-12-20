use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use chrono::Utc;

use super::artifacts::{self, LatestOutcome};
use super::engine::Auth;
use super::worker::ConfigSource;
use crate::runtime::BridgeCore;

pub(crate) const QUIET: Duration = Duration::from_secs(30);
const RETRY: Duration = Duration::from_secs(60);
const ATTEMPTS: u32 = 5;
const IDLE: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Due {
    at: Instant,
    attempts: u32,
}

#[derive(Default)]
pub struct Queue {
    pending: Mutex<HashMap<String, Due>>,
    wake: Condvar,
}

impl Queue {
    fn pending(&self) -> MutexGuard<'_, HashMap<String, Due>> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn touch(&self, page_id: &str) {
        self.touch_at(page_id, Instant::now());
    }

    fn touch_at(&self, page_id: &str, now: Instant) {
        self.pending().insert(page_id.to_owned(), Due { at: now + QUIET, attempts: 0 });
        self.wake.notify_all();
    }

    fn retry(&self, page_id: &str, at: Instant, attempts: u32) {
        self.pending().entry(page_id.to_owned()).or_insert(Due { at, attempts });
        self.wake.notify_all();
    }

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

    fn wait(&self, timeout: Duration) {
        let pending = self.pending();
        drop(self.wake.wait_timeout(pending, timeout).unwrap_or_else(PoisonError::into_inner));
    }

    #[cfg(test)]
    pub(crate) fn is_queued(&self, page_id: &str) -> bool {
        self.pending().contains_key(page_id)
    }
}

pub(crate) fn start(core: Arc<BridgeCore>, config: ConfigSource, auth: Arc<dyn Auth>) {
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
        let Some(config) = config() else { continue };
        for (page, attempts) in due {
            publish_due(&core, &config, auth.as_ref(), &page, attempts);
        }
    });
    if spawned.is_err() {
        eprintln!("bridge cloud sync: could not start the share latest thread");
    }
}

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
