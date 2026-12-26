//! How many Auto sandboxes this computer runs at once: as many as fit in its
//! share of memory. The rest wait their turn, first come first served.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// How often a waiting run looks at its cancel flag.
const CANCEL_CHECK: Duration = Duration::from_millis(100);
/// When the computer does not say how much memory it has.
const FALLBACK_BUDGET_MIB: u64 = 8 * 1024;

#[derive(Default)]
struct Line {
    used_mib: u64,
    running: usize,
    next_ticket: u64,
    waiting: VecDeque<u64>,
}

pub struct MemoryQueue {
    budget_mib: u64,
    line: Mutex<Line>,
    changed: Condvar,
}

impl Default for MemoryQueue {
    /// Half of this computer's memory. The other half is the person's.
    fn default() -> Self {
        Self::new(physical_memory_mib().map_or(FALLBACK_BUDGET_MIB, |mib| mib / 2))
    }
}

impl MemoryQueue {
    pub fn new(budget_mib: u64) -> Self {
        Self { budget_mib, line: Mutex::default(), changed: Condvar::new() }
    }

    fn line(&self) -> MutexGuard<'_, Line> {
        self.line.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Runs waiting for memory now.
    pub fn waiting(&self) -> usize {
        self.line().waiting.len()
    }

    /// Waits until `mib` fits, or returns `None` once `cancelled` says so.
    /// More than the whole budget fits when nothing else runs.
    pub fn wait(self: &Arc<Self>, mib: u64, cancelled: impl Fn() -> bool) -> Option<MemoryShare> {
        let mut line = self.line();
        let ticket = line.next_ticket;
        line.next_ticket += 1;
        line.waiting.push_back(ticket);
        loop {
            if cancelled() {
                line.waiting.retain(|waiting| *waiting != ticket);
                self.changed.notify_all();
                return None;
            }
            let fits = line.running == 0 || line.used_mib.saturating_add(mib) <= self.budget_mib;
            if fits && line.waiting.front() == Some(&ticket) {
                line.waiting.pop_front();
                line.used_mib = line.used_mib.saturating_add(mib);
                line.running += 1;
                // The next in line may fit as well.
                self.changed.notify_all();
                return Some(MemoryShare { queue: Arc::clone(self), mib });
            }
            line = self.changed.wait_timeout(line, CANCEL_CHECK).unwrap_or_else(PoisonError::into_inner).0;
        }
    }
}

/// Memory held by one sandbox. Dropping it lets the next run start.
pub struct MemoryShare {
    queue: Arc<MemoryQueue>,
    mib: u64,
}

impl Drop for MemoryShare {
    fn drop(&mut self) {
        let mut line = self.queue.line();
        line.used_mib = line.used_mib.saturating_sub(self.mib);
        line.running -= 1;
        self.queue.changed.notify_all();
    }
}

fn physical_memory_mib() -> Option<u64> {
    // SAFETY: `sysconf` only reads a system constant.
    let (pages, page_size) = unsafe { (libc::sysconf(libc::_SC_PHYS_PAGES), libc::sysconf(libc::_SC_PAGESIZE)) };
    let bytes = u64::try_from(pages).ok()?.checked_mul(u64::try_from(page_size).ok()?)?;
    (bytes > 0).then_some(bytes / (1024 * 1024))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::time::Instant;

    use super::*;

    const NEVER: fn() -> bool = || false;

    fn until(what: &str, done: impl Fn() -> bool) {
        let started = Instant::now();
        while !done() {
            assert!(started.elapsed() < Duration::from_secs(10), "{what}");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn runs_that_fit_start_together_and_the_next_waits_for_room() {
        let queue = Arc::new(MemoryQueue::new(4096));
        let first = queue.wait(2048, NEVER).unwrap();
        let _second = queue.wait(2048, NEVER).unwrap();
        let (started, starts) = mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(|| started.send(queue.wait(2048, NEVER).is_some()).unwrap());
            until("the third run never queued", || queue.waiting() == 1);
            assert!(starts.recv_timeout(Duration::from_millis(250)).is_err(), "it started without room");
            drop(first);
            assert!(starts.recv_timeout(Duration::from_secs(10)).unwrap());
        });
    }

    #[test]
    fn a_run_bigger_than_the_budget_runs_alone_and_is_not_passed_over() {
        let queue = Arc::new(MemoryQueue::new(4096));
        let small = queue.wait(1024, NEVER).unwrap();
        let (started, starts) = mpsc::channel();
        std::thread::scope(|scope| {
            for (name, mib) in [("big", 9000), ("small", 1024)] {
                let (queue, started) = (&queue, started.clone());
                let before = queue.waiting();
                scope.spawn(move || {
                    let share = queue.wait(mib, NEVER).unwrap();
                    started.send(name).unwrap();
                    drop(share);
                });
                until("a run never queued", || queue.waiting() == before + 1);
            }
            assert!(starts.recv_timeout(Duration::from_millis(250)).is_err(), "the small run jumped the line");
            drop(small);
            assert_eq!([starts.recv().unwrap(), starts.recv().unwrap()], ["big", "small"]);
        });
    }

    #[test]
    fn a_cancelled_run_leaves_the_line() {
        let queue = Arc::new(MemoryQueue::new(1024));
        let _held = queue.wait(1024, NEVER).unwrap();
        let cancelled = AtomicBool::new(false);
        std::thread::scope(|scope| {
            let waiting = scope.spawn(|| queue.wait(512, || cancelled.load(Ordering::SeqCst)).is_none());
            until("the run never queued", || queue.waiting() == 1);
            cancelled.store(true, Ordering::SeqCst);
            assert!(waiting.join().unwrap());
        });
        assert_eq!(queue.waiting(), 0);
    }

    #[test]
    fn this_computer_says_how_much_memory_it_has() {
        assert!(physical_memory_mib().unwrap() >= 1024);
    }
}
