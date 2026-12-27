//! Live check polling for pull requests the GitHub surface has already exposed.

use crate::{events::CoreEvent, github_surface::{budget::{is_rate_limited, PullRequestRead}, CheckStatus, GithubSurfaceError, PullRequestCheck, PullRequestState, PullRequestSummary}, BridgeCore};
use std::{collections::{HashMap, HashSet}, path::PathBuf, sync::{Arc, Mutex, PoisonError}, time::{Duration, Instant}};

pub const FOCUSED_CADENCE: Duration = Duration::from_secs(15);
pub const UNFOCUSED_CADENCE: Duration = Duration::from_secs(120);
/// The longest a failing pull request waits between reads.
pub const MAX_FAILURE_BACKOFF: Duration = Duration::from_secs(600);
/// How long every read stops after GitHub rate-limits one. `gh pr view` and
/// `gh pr checks` report a GraphQL limit only in stderr, without the reset
/// time, so one read per pause probes whether the budget is back.
pub const RATE_LIMIT_PAUSE: Duration = Duration::from_secs(300);

#[derive(Default)]
pub struct GithubPoller {
    watched: Mutex<HashMap<(String, u64), WatchedPullRequest>>,
    refreshing: Mutex<HashSet<String>>,
    /// The last terminal check set announced per PR. The list refetch that
    /// follows every checks-changed event re-`watch()`es from a rollup that can
    /// still read "in progress" after the checks completed; without this
    /// baseline that stale re-add would re-observe the same completion and
    /// announce it twice. Keyed forever (bounded by PRs seen): a PR only
    /// re-announces when a *different* terminal check set shows up — a new run.
    announced: Mutex<HashMap<(String, u64), Vec<PullRequestCheck>>>,
    /// Set by a rate-limited read: no pull request is read before then.
    paused_until: Mutex<Option<Instant>>,
}

#[derive(Clone)]
struct WatchedPullRequest {
    path: PathBuf,
    head_branch: String,
    title: String,
    checks: Option<Vec<PullRequestCheck>>,
    /// A chat-attached PR: watched on the card's behalf rather than the
    /// pane's list, kept across list re-fetches, and followed into merged or
    /// closed so the card flips state without waiting for a refocus.
    attached: bool,
    state: Option<PullRequestState>,
    head_sha: Option<String>,
    /// Attached entries poll at the focused cadence while checks run and the
    /// unfocused one once settled; list-watched entries (`None`) poll every
    /// cycle like they always have. A failed read pushes either kind back by
    /// [`failure_backoff`].
    next_poll: Option<Instant>,
    /// Reads that failed in a row; one success resets it.
    failures: u32,
}

impl WatchedPullRequest {
    fn listed(path: PathBuf, pull_request: &PullRequestSummary, checks: Option<Vec<PullRequestCheck>>) -> Self {
        Self {
            path,
            head_branch: pull_request.head_branch.clone(),
            title: pull_request.title.clone(),
            checks,
            attached: false,
            state: None,
            head_sha: None,
            next_poll: None,
            failures: 0,
        }
    }
}

impl GithubPoller {
    pub(crate) fn begin_refresh(&self, workspace_id: &str) -> bool {
        self.refreshing.lock().unwrap().insert(workspace_id.into())
    }

    pub(crate) fn finish_refresh(&self, workspace_id: &str) {
        self.refreshing.lock().unwrap().remove(workspace_id);
    }

    pub fn watch(&self, workspace_id: &str, path: PathBuf, pull_requests: &[PullRequestSummary]) {
        let mut watched = self.watched.lock().unwrap();
        // Carry each surviving PR's last-seen checks across the re-list. A list
        // refetch happens on every checks-changed event, so resetting baselines
        // here would blind the very next poll's change detection — one real
        // transition per refetch would go unannounced. Chat-attached entries
        // are not the list's business: a merged PR leaves the open list while
        // its card still wants the state flip, so they survive untouched.
        // A failing PR keeps its backoff too, or every re-list would make it
        // due again at once.
        let mut previous = HashMap::new();
        watched.retain(|(workspace, number), entry| {
            if workspace == workspace_id && !entry.attached {
                previous.insert(*number, (entry.checks.take(), entry.next_poll, entry.failures));
                false
            } else {
                true
            }
        });
        for pull_request in pull_requests {
            if pull_request.checks.queued > 0 || pull_request.checks.in_progress > 0 {
                let (checks, next_poll, failures) = previous.remove(&pull_request.number).unwrap_or_default();
                watched.entry((workspace_id.into(), pull_request.number)).or_insert_with(|| WatchedPullRequest {
                    next_poll,
                    failures,
                    ..WatchedPullRequest::listed(path.clone(), pull_request, checks)
                });
            }
        }
    }

    /// Follow one chat-attached PR. Idempotent: a re-arm keeps the baselines
    /// the change detection diffs against.
    /// Whether a chat-attached pull request is being watched.
    #[cfg(test)]
    pub(crate) fn is_watching(&self, workspace_id: &str, number: u64) -> bool {
        self.watched.lock().unwrap().get(&(workspace_id.to_owned(), number)).is_some_and(|entry| entry.attached)
    }

    /// Make every watched pull request due now, as if its cadence had passed.
    #[cfg(test)]
    pub(crate) fn due_now(&self) {
        for entry in self.watched.lock().unwrap().values_mut() {
            entry.next_poll = None;
        }
        *self.paused_until.lock().unwrap() = None;
    }

    pub fn watch_attached(
        &self,
        workspace_id: &str,
        path: PathBuf,
        number: u64,
        head_branch: &str,
        title: &str,
    ) {
        let mut watched = self.watched.lock().unwrap();
        watched
            .entry((workspace_id.into(), number))
            .and_modify(|entry| {
                entry.attached = true;
                entry.path = path.clone();
                entry.head_branch = head_branch.to_owned();
                entry.title = title.to_owned();
            })
            .or_insert_with(|| WatchedPullRequest {
                path,
                head_branch: head_branch.to_owned(),
                title: title.to_owned(),
                checks: None,
                attached: true,
                state: None,
                head_sha: None,
                next_poll: None,
                failures: 0,
            });
    }

    pub(crate) fn poll_once(&self, core: &BridgeCore) {
        if self.paused_until.lock().unwrap_or_else(PoisonError::into_inner).is_some_and(|until| Instant::now() < until) {
            return;
        }
        let pending: Vec<_> = self.watched.lock().unwrap().iter()
            .filter(|(_, value)| value.next_poll.is_none_or(|due| due <= Instant::now()))
            .map(|(key, value)| (key.clone(), value.clone())).collect();
        if pending.is_empty() {
            return;
        }
        for ((_, number), watched) in &pending {
            core.github_surface.invalidate_brief(&watched.path, *number);
            core.github_surface.invalidate_checks(&watched.path, *number);
        }
        // Everything due, in one request per repository. Read one by one, ten
        // pull requests with running checks spend the whole hourly budget.
        let targets: Vec<_> = pending.iter().map(|((_, number), watched)| (watched.path.clone(), *number)).collect();
        let reads = core.github_surface.batch_pull_requests(&targets);
        // Batched answers first, so a slow single read cannot age them.
        let mut pending: Vec<_> = pending.into_iter().zip(targets).map(|(due, target)| (due, reads.get(&target).cloned())).collect();
        pending.sort_by_key(|(_, read)| read.is_none());
        for (((workspace_id, number), watched), read) in pending {
            let polled = if watched.attached {
                self.poll_attached(core, &workspace_id, number, &watched, read)
            } else {
                self.poll_listed(core, &workspace_id, number, &watched, read)
            };
            if let Err(error) = polled {
                // Every other read this cycle would spend the same exhausted
                // budget, so a rate limit ends the cycle here.
                if self.record_failure(&workspace_id, number, &error) {
                    break;
                }
            }
        }
    }

    /// Push a failed pull request back by its backoff and, when GitHub
    /// rate-limited the read, pause every read. Returns whether it did.
    fn record_failure(&self, workspace_id: &str, number: u64, error: &GithubSurfaceError) -> bool {
        let now = Instant::now();
        if let Some(entry) = self.watched.lock().unwrap_or_else(PoisonError::into_inner).get_mut(&(workspace_id.to_owned(), number)) {
            entry.failures = entry.failures.saturating_add(1);
            entry.next_poll = Some(now + failure_backoff(entry.failures));
        }
        let Some(pause) = rate_limit_pause(error) else { return false };
        eprintln!("github poll: GitHub is rate limiting reads, pausing for {}s: {error}", pause.as_secs());
        *self.paused_until.lock().unwrap_or_else(PoisonError::into_inner) = Some(now + pause);
        true
    }

    /// One poll of a PR the pane's list put on watch: its check rollup only.
    fn poll_listed(&self, core: &BridgeCore, workspace_id: &str, number: u64, watched: &WatchedPullRequest, read: Option<PullRequestRead>) -> Result<(), GithubSurfaceError> {
        let workspace_id = workspace_id.to_owned();
        let checks = match read {
            Some((_, checks)) => checks,
            None => core.github_surface.pr_checks(&watched.path, number)?,
        };
        let limited = core.github_surface.is_graphql_limited(&watched.path);
        let complete = all_checks_complete(&checks);
        let mut watched_map = self.watched.lock().unwrap();
        // The entry may have been dropped by a concurrent `watch()` call
        // (e.g. the workspace's PR list was refetched); nothing to update.
        let Some(entry) = watched_map.get_mut(&(workspace_id.clone(), number)) else { return Ok(()) };
        let changed = rollup_changed(entry.checks.as_deref(), &checks, complete);
        let terminal = complete.then(|| (entry.head_branch.clone(), entry.title.clone()));
        entry.checks = Some(checks.clone());
        entry.failures = 0;
        entry.next_poll = limited.then(|| Instant::now() + UNFOCUSED_CADENCE);
        if complete {
            watched_map.remove(&(workspace_id.clone(), number));
        }
        drop(watched_map);
        if changed {
            core.events.publish(CoreEvent::GithubChecksChanged {
                workspace_id: workspace_id.clone(),
                number,
            });
        }
        if let Some((head_branch, title)) = terminal {
            self.announce_terminal(core, workspace_id, number, head_branch, title, checks);
        }
        Ok(())
    }

    /// One poll of a chat-attached PR. On top of the check rollup this tracks
    /// PR state and head SHA, because a card must flip to merged or closed and
    /// must notice a fresh push — both invisible to `pr checks`. Terminal plus
    /// settled (state merged/closed with nothing running) unwatches the PR, so
    /// background polling stays bounded; a slow cadence applies before that so
    /// a later push still surfaces.
    fn poll_attached(&self, core: &BridgeCore, workspace_id: &str, number: u64, watched: &WatchedPullRequest, read: Option<PullRequestRead>) -> Result<(), GithubSurfaceError> {
        // A transient `gh` failure keeps every last-known value; the card
        // shows its stored snapshot labelled stale and the caller backs off.
        let (brief, checks) = match read {
            Some(read) => read,
            None => (core.github_surface.pr_brief(&watched.path, number)?, core.github_surface.pr_checks(&watched.path, number)?),
        };
        // REST costs several requests a pull request, so it polls slowly.
        let limited = core.github_surface.is_graphql_limited(&watched.path);
        // Store what was read before telling anyone: a screen that refetches
        // on the event reads the stored snapshot, and a failed read above
        // leaves the last good one in place.
        let stored_moved = match crate::session_prs::record_polled(&core.db.lock().unwrap(), &brief, &checks) {
            Ok(moved) => moved,
            Err(error) => {
                eprintln!("github poll: could not store #{number}: {error}");
                false
            }
        };
        let checks_active = checks.iter().any(|check| check.status != CheckStatus::Completed);
        let state_terminal = matches!(brief.state, PullRequestState::Closed | PullRequestState::Merged);
        let complete = all_checks_complete(&checks);
        let mut watched_map = self.watched.lock().unwrap();
        let Some(entry) = watched_map.get_mut(&(workspace_id.to_owned(), number)) else { return Ok(()) };
        // Baselines start empty, so the first observation reports only a
        // genuinely completed check set — same rule as the list-watched path.
        // A first poll has no baselines; what the store held decides then, so
        // a restart that finds a PR merged meanwhile still says so.
        let changed = stored_moved
            || rollup_changed(entry.checks.as_deref(), &checks, complete)
            || entry.state.is_some_and(|state| state != brief.state)
            || entry.head_sha.as_deref().is_some_and(|sha| sha != brief.head_sha);
        let terminal = complete.then(|| (entry.head_branch.clone(), entry.title.clone()));
        entry.checks = Some(checks.clone());
        entry.state = Some(brief.state);
        entry.head_sha = Some(brief.head_sha.clone());
        entry.head_branch = brief.head_branch.clone();
        entry.title = brief.title.clone();
        entry.failures = 0;
        entry.next_poll = Some(Instant::now() + if checks_active && !limited { FOCUSED_CADENCE } else { UNFOCUSED_CADENCE });
        if state_terminal && !checks_active {
            watched_map.remove(&(workspace_id.to_owned(), number));
        }
        drop(watched_map);
        if changed {
            core.events.publish(CoreEvent::GithubChecksChanged {
                workspace_id: workspace_id.to_owned(),
                number,
            });
        }
        if let Some((head_branch, title)) = terminal {
            self.announce_terminal(core, workspace_id.to_owned(), number, head_branch, title, checks);
        }
        Ok(())
    }

    /// Publish `GithubCiFinished` for a terminal check set, at most once per
    /// set. See `announced` for why the re-check is needed at all.
    fn announce_terminal(
        &self,
        core: &BridgeCore,
        workspace_id: String,
        number: u64,
        head_branch: String,
        title: String,
        checks: Vec<PullRequestCheck>,
    ) {
        let key = (workspace_id.clone(), number);
        let mut announced = self.announced.lock().unwrap();
        if announced.get(&key) == Some(&checks) {
            return;
        }
        let (failed, total) = summarize(&checks);
        announced.insert(key, checks);
        drop(announced);
        core.events.publish(CoreEvent::GithubCiFinished {
            workspace_id,
            number,
            head_branch,
            title,
            failed,
            total,
        });
    }
}

/// The notification's headline numbers: how many checks ended badly, out of
/// how many. "Badly" mirrors the rerun affordance — failure, timeout, or a
/// startup failure; cancelled and skipped runs are not news.
fn summarize(checks: &[PullRequestCheck]) -> (u32, u32) {
    use crate::github_surface::CheckConclusion;
    let failed = checks
        .iter()
        .filter(|check| {
            matches!(
                check.conclusion,
                Some(CheckConclusion::Failure)
                    | Some(CheckConclusion::TimedOut)
                    | Some(CheckConclusion::StartupFailure)
            )
        })
        .count() as u32;
    (failed, checks.len() as u32)
}

/// How long a pull request waits after `failures` failed reads in a row:
/// twice the focused cadence, doubling, capped at [`MAX_FAILURE_BACKOFF`].
fn failure_backoff(failures: u32) -> Duration {
    FOCUSED_CADENCE
        .saturating_mul(2u32.saturating_pow(failures.min(16)))
        .min(MAX_FAILURE_BACKOFF)
}

/// How long to stop reading when this failure is a rate limit. The REST path
/// knows GitHub's wait; `gh pr view` and `gh pr checks` only print
/// `GraphQL: API rate limit already exceeded` (or a secondary-limit message)
/// to stderr, so those get [`RATE_LIMIT_PAUSE`].
fn rate_limit_pause(error: &GithubSurfaceError) -> Option<Duration> {
    match error {
        GithubSurfaceError::RateLimited { retry_after, .. } => Some((*retry_after).max(RATE_LIMIT_PAUSE)),
        error => is_rate_limited(error).then_some(RATE_LIMIT_PAUSE),
    }
}

/// An empty result can mean the checks API has not yet caught up with the
/// rollup that put this PR on the watch list (the two are backed by separate
/// `gh` calls), so it must not be read as vacuously "all complete".
fn all_checks_complete(checks: &[PullRequestCheck]) -> bool {
    !checks.is_empty() && checks.iter().all(|check| check.status == CheckStatus::Completed)
}

/// Whether this observation is news worth publishing. With a baseline, any
/// difference is. Without one — the first poll after `watch()` — the PR was
/// pending when the rollup put it on the list, so *completion* is a real
/// transition even though there is nothing to diff against; a PR whose checks
/// finish between the list fetch and the first poll must not be silently
/// dropped from the watch list with its badge still reading "running".
fn rollup_changed(previous: Option<&[PullRequestCheck]>, next: &[PullRequestCheck], complete: bool) -> bool {
    previous.map_or(complete, |previous| previous != next)
}

pub fn start_github_poll_maintenance(core: Arc<BridgeCore>) {
    std::thread::spawn(move || loop {
        core.github_poller.poll_once(&core);
        // Auto-review rides the same loop: it reads only repositories the
        // pane has listed (or that have reviews), and only while it is on.
        crate::reviews::auto::tick(&core, Instant::now());
        std::thread::sleep(FOCUSED_CADENCE);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github_surface::CheckConclusion;

    fn check(status: CheckStatus) -> PullRequestCheck {
        PullRequestCheck {
            name: "build".into(),
            status,
            conclusion: None,
            log_url: String::new(),
            workflow: "ci".into(),
        }
    }

    fn finished(name: &str, conclusion: CheckConclusion) -> PullRequestCheck {
        PullRequestCheck {
            name: name.into(),
            status: CheckStatus::Completed,
            conclusion: Some(conclusion),
            log_url: String::new(),
            workflow: "ci".into(),
        }
    }

    #[test]
    fn a_terminal_check_set_announces_exactly_once_across_reobservation() {
        let scratch = tempfile::tempdir().unwrap();
        let core = crate::runtime::BridgeCore::for_tests(scratch.path());
        let mut events = core.events.subscribe();
        let poller = GithubPoller::default();
        let done = vec![
            finished("build", CheckConclusion::Failure),
            finished("test", CheckConclusion::Success),
        ];
        poller.announce_terminal(&core, "ws".into(), 7, "feat/x".into(), "Title".into(), done.clone());
        // A reconnect refetches the PR list from a rollup that can still read
        // "in progress"; the stale re-watch then re-observes the same terminal
        // set. That path must be silent.
        poller.announce_terminal(&core, "ws".into(), 7, "feat/x".into(), "Title".into(), done);
        match events.try_recv().expect("first terminal set announces") {
            CoreEvent::GithubCiFinished { workspace_id, number, head_branch, failed, total, .. } => {
                assert_eq!(workspace_id, "ws");
                assert_eq!(number, 7);
                assert_eq!(head_branch, "feat/x");
                assert_eq!(failed, 1);
                assert_eq!(total, 2);
            }
            other => panic!("expected GithubCiFinished, got {other:?}"),
        }
        assert!(events.try_recv().is_err(), "the re-observation is deduplicated");
    }

    #[test]
    fn a_different_terminal_set_is_a_new_run_and_announces_again() {
        let scratch = tempfile::tempdir().unwrap();
        let core = crate::runtime::BridgeCore::for_tests(scratch.path());
        let mut events = core.events.subscribe();
        let poller = GithubPoller::default();
        poller.announce_terminal(
            &core, "ws".into(), 7, "feat/x".into(), "Title".into(),
            vec![finished("build", CheckConclusion::Failure)],
        );
        poller.announce_terminal(
            &core, "ws".into(), 7, "feat/x".into(), "Title".into(),
            vec![finished("build", CheckConclusion::Success)],
        );
        assert!(matches!(events.try_recv(), Ok(CoreEvent::GithubCiFinished { failed: 1, .. })));
        assert!(
            matches!(events.try_recv(), Ok(CoreEvent::GithubCiFinished { failed: 0, .. })),
            "a rerun that flips the outcome is news again",
        );
    }

    #[test]
    fn summarize_counts_rerunnable_conclusions_only() {
        let checks = [
            finished("a", CheckConclusion::Failure),
            finished("b", CheckConclusion::TimedOut),
            finished("c", CheckConclusion::StartupFailure),
            finished("d", CheckConclusion::Cancelled),
            finished("e", CheckConclusion::Skipped),
            finished("f", CheckConclusion::Success),
        ];
        assert_eq!(summarize(&checks), (3, 6));
    }

    #[test]
    fn an_empty_result_is_not_treated_as_complete() {
        // A watched PR only ever has an empty `pr_checks` result because of an
        // eventual-consistency gap right after it was added to the watch list
        // (the rollup that triggered watching already saw pending checks), not
        // because it genuinely has zero checks.
        assert!(!all_checks_complete(&[]));
    }

    #[test]
    fn all_completed_checks_are_complete() {
        assert!(all_checks_complete(&[check(CheckStatus::Completed), check(CheckStatus::Completed)]));
    }

    #[test]
    fn a_pending_check_is_not_complete() {
        assert!(!all_checks_complete(&[check(CheckStatus::Completed), check(CheckStatus::InProgress)]));
    }

    #[test]
    fn completion_on_the_first_observation_is_published() {
        // The watch-time rollup said pending; all-complete now is a real
        // transition even with no stored baseline to diff against.
        let done = [check(CheckStatus::Completed)];
        assert!(rollup_changed(None, &done, true));
    }

    #[test]
    fn a_pending_first_observation_is_not_news() {
        let running = [check(CheckStatus::InProgress)];
        assert!(!rollup_changed(None, &running, false));
    }

    #[test]
    fn a_baseline_difference_is_published_and_equality_is_not() {
        let running = vec![check(CheckStatus::InProgress)];
        let done = [check(CheckStatus::Completed)];
        assert!(rollup_changed(Some(&running), &done, true));
        assert!(!rollup_changed(Some(&running), &running.clone(), false));
    }

    #[test]
    fn a_relist_keeps_the_baseline_for_surviving_pull_requests() {
        use crate::github_surface::{CheckRollup, Mergeability, PullRequestState, PullRequestSummary, ReviewDecision};
        fn pending_summary(number: u64) -> PullRequestSummary {
            PullRequestSummary {
                number,
                title: "t".into(),
                state: PullRequestState::Open,
                is_draft: false,
                author: None,
                head_branch: "b".into(),
                review_decision: ReviewDecision::None,
                mergeability: Mergeability::Mergeable,
                merge_state_status: String::new(),
                checks: CheckRollup { in_progress: 1, total: 1, ..Default::default() },
                url: String::new(),
            }
        }
        let poller = GithubPoller::default();
        let path = PathBuf::from("/tmp/repo");
        poller.watch("ws", path.clone(), &[pending_summary(7)]);
        poller
            .watched
            .lock()
            .unwrap()
            .get_mut(&("ws".into(), 7))
            .unwrap()
            .checks = Some(vec![check(CheckStatus::InProgress)]);
        // The panel refetches the list on every checks-changed event; that
        // refetch must not blind the next poll's change detection.
        poller.watch("ws", path, &[pending_summary(7)]);
        let watched = poller.watched.lock().unwrap();
        assert_eq!(
            watched.get(&("ws".into(), 7)).unwrap().checks,
            Some(vec![check(CheckStatus::InProgress)]),
        );
    }

    #[test]
    fn attached_entries_survive_a_list_rewatch_with_their_baselines() {
        let poller = GithubPoller::default();
        let path = PathBuf::from("/tmp/repo");
        poller.watch_attached("ws", path.clone(), 9, "feat/card", "Card PR");
        poller
            .watched
            .lock()
            .unwrap()
            .get_mut(&("ws".into(), 9))
            .unwrap()
            .checks = Some(vec![check(CheckStatus::InProgress)]);
        // The pane refetches its list; the attached PR (merged, say, and so
        // absent from the open list) must keep being followed for its card.
        poller.watch("ws", path, &[]);
        let watched = poller.watched.lock().unwrap();
        let entry = watched.get(&("ws".into(), 9)).expect("attached entry survives");
        assert!(entry.attached);
        assert_eq!(entry.checks, Some(vec![check(CheckStatus::InProgress)]));
    }

    #[test]
    fn watch_attached_is_idempotent_and_keeps_baselines() {
        let poller = GithubPoller::default();
        poller.watch_attached("ws", PathBuf::from("/tmp/repo"), 9, "feat/card", "Card PR");
        poller
            .watched
            .lock()
            .unwrap()
            .get_mut(&("ws".into(), 9))
            .unwrap()
            .checks = Some(vec![check(CheckStatus::Completed)]);
        poller.watch_attached("ws", PathBuf::from("/tmp/repo"), 9, "feat/card", "Card PR");
        let watched = poller.watched.lock().unwrap();
        assert_eq!(watched.len(), 1, "re-arming never duplicates the watch");
        assert_eq!(
            watched.get(&("ws".into(), 9)).unwrap().checks,
            Some(vec![check(CheckStatus::Completed)]),
            "the change-detection baseline survives a re-arm",
        );
    }

    #[test]
    fn a_failed_read_backs_off_instead_of_retrying_every_cycle() {
        let scratch = tempfile::tempdir().unwrap();
        // `for_tests` has no `gh`: every read fails, which is exactly the
        // transient-outage shape the card must ride through.
        let core = crate::runtime::BridgeCore::for_tests(scratch.path());
        let poller = GithubPoller::default();
        poller.watch_attached("ws", scratch.path().to_path_buf(), 9, "feat/card", "Card PR");
        let due_in = |poller: &GithubPoller| {
            let watched = poller.watched.lock().unwrap();
            let entry = watched.get(&("ws".into(), 9)).expect("a failed poll keeps the watch");
            (entry.failures, entry.next_poll.expect("a failed read is pushed back").saturating_duration_since(Instant::now()))
        };
        poller.poll_once(&core);
        let (failures, wait) = due_in(&poller);
        assert_eq!(failures, 1);
        assert!(wait > Duration::from_secs(25) && wait <= Duration::from_secs(30), "first retry waits 30 s, got {wait:?}");
        // The very next cycle leaves it alone.
        poller.poll_once(&core);
        assert_eq!(due_in(&poller).0, 1, "a backed-off PR is not read before it is due");
        poller.due_now();
        poller.poll_once(&core);
        let (failures, wait) = due_in(&poller);
        assert_eq!(failures, 2);
        assert!(wait > Duration::from_secs(55) && wait <= Duration::from_secs(60), "second retry waits 60 s, got {wait:?}");
        assert!(poller.paused_until.lock().unwrap().is_none(), "a missing gh is not a rate limit");
    }

    #[test]
    fn failure_backoff_doubles_up_to_the_cap() {
        let seconds: Vec<u64> = [1, 2, 3, 4, 5, 6, 40, u32::MAX].into_iter().map(|n| failure_backoff(n).as_secs()).collect();
        assert_eq!(seconds, [30, 60, 120, 240, 480, 600, 600, 600]);
    }

    #[test]
    fn rate_limit_pause_reads_both_rest_and_gh_stderr_shapes() {
        let failed = |stderr: &str| GithubSurfaceError::CommandFailed { operation: "pr view", stderr: stderr.into() };
        let limited = |seconds| GithubSurfaceError::RateLimited { operation: "post review", message: String::new(), retry_after: Duration::from_secs(seconds) };
        assert_eq!(rate_limit_pause(&failed("GraphQL: API rate limit already exceeded for user ID 1.")), Some(RATE_LIMIT_PAUSE));
        assert_eq!(rate_limit_pause(&failed("You have exceeded a secondary rate limit.")), Some(RATE_LIMIT_PAUSE));
        assert_eq!(rate_limit_pause(&limited(900)), Some(Duration::from_secs(900)), "GitHub's longer wait wins");
        assert_eq!(rate_limit_pause(&limited(10)), Some(RATE_LIMIT_PAUSE), "never shorter than the floor");
        assert_eq!(rate_limit_pause(&failed("HTTP 404: Not Found")), None);
    }

    /// A checkout with a GitHub origin and a `gh` that answers every pull
    /// request read the way GitHub does once the GraphQL budget is spent.
    fn rate_limited_gh() -> (tempfile::TempDir, crate::runtime::BridgeCore, PathBuf) {
        let scratch = tempfile::tempdir().unwrap();
        let repo = scratch.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        for args in [&["init", "-b", "main"][..], &["remote", "add", "origin", "https://github.com/o/r.git"]] {
            let output = std::process::Command::new("git").current_dir(&repo).args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        }
        let bin = scratch.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        crate::test_exec::write_executable(bin.join("gh"), r#"#!/bin/sh
root=$(dirname "$0")
echo "$1 $2" >> "$root/invocations.log"
case "$1 $2" in
  "auth status") exit 0 ;;
  "pr view"|"pr checks") echo "GraphQL: API rate limit already exceeded for user ID 1." >&2; exit 1 ;;
  *) exit 1 ;;
esac
"#).unwrap();
        let mut core = crate::runtime::BridgeCore::for_tests(scratch.path());
        core.github_surface = crate::github_surface::GithubSurface::discover_on_path(&bin);
        (scratch, core, repo)
    }

    fn pull_request_reads(scratch: &tempfile::TempDir) -> usize {
        std::fs::read_to_string(scratch.path().join("bin/invocations.log"))
            .unwrap_or_default()
            .lines()
            .filter(|line| line.starts_with("pr "))
            .count()
    }

    #[test]
    fn a_rate_limit_ends_the_cycle_and_pauses_every_read() {
        let (scratch, core, repo) = rate_limited_gh();
        let poller = GithubPoller::default();
        for number in [1, 2, 3] {
            poller.watch_attached("ws", repo.clone(), number, "feat/pr", "PR");
        }
        poller.poll_once(&core);
        assert_eq!(pull_request_reads(&scratch), 1, "the first rate-limited read stops the other two");
        let paused = poller.paused_until.lock().unwrap().expect("a rate limit pauses the poller");
        let pause = paused.saturating_duration_since(Instant::now());
        assert!(pause > RATE_LIMIT_PAUSE - Duration::from_secs(5) && pause <= RATE_LIMIT_PAUSE, "paused for {pause:?}");
        // Two PRs are still due, but nothing is read until the pause ends.
        poller.poll_once(&core);
        poller.poll_once(&core);
        assert_eq!(pull_request_reads(&scratch), 1, "no read while paused");
        // The poller may wake before GraphQL does; it asks REST, never `gh pr`.
        *poller.paused_until.lock().unwrap() = None;
        poller.poll_once(&core);
        assert_eq!(pull_request_reads(&scratch), 1, "no GraphQL command until the budget resets");
    }

    #[test]
    fn a_relist_keeps_a_failing_pr_backed_off() {
        use crate::github_surface::{CheckRollup, Mergeability, ReviewDecision};
        let scratch = tempfile::tempdir().unwrap();
        let core = crate::runtime::BridgeCore::for_tests(scratch.path());
        let summary = PullRequestSummary {
            number: 7, title: "t".into(), state: PullRequestState::Open, is_draft: false, author: None,
            head_branch: "b".into(), review_decision: ReviewDecision::None, mergeability: Mergeability::Mergeable,
            merge_state_status: String::new(), checks: CheckRollup { queued: 1, total: 1, ..Default::default() }, url: String::new(),
        };
        let poller = GithubPoller::default();
        poller.watch("ws", scratch.path().to_path_buf(), std::slice::from_ref(&summary));
        poller.poll_once(&core);
        let before = {
            let watched = poller.watched.lock().unwrap();
            let entry = &watched[&("ws".into(), 7)];
            (entry.failures, entry.next_poll)
        };
        assert_eq!(before.0, 1);
        assert!(before.1.is_some(), "a failing list-watched PR is pushed back too");
        // The pane re-lists on every checks event and on refocus.
        poller.watch("ws", scratch.path().to_path_buf(), std::slice::from_ref(&summary));
        let watched = poller.watched.lock().unwrap();
        let entry = &watched[&("ws".into(), 7)];
        assert_eq!((entry.failures, entry.next_poll), before, "a re-list must not make it due again");
    }

    #[test]
    fn a_successful_read_clears_the_failure_count() {
        let (_scratch, core, repo) = crate::session_prs::tests::fixture();
        let poller = GithubPoller::default();
        poller.watch_attached("w", repo, 12, "feat/pr", "PR");
        poller.watched.lock().unwrap().get_mut(&("w".into(), 12)).unwrap().failures = 4;
        poller.poll_once(&core);
        let watched = poller.watched.lock().unwrap();
        let entry = &watched[&("w".into(), 12)];
        assert_eq!(entry.failures, 0);
        let wait = entry.next_poll.unwrap().saturating_duration_since(Instant::now());
        assert!(wait > UNFOCUSED_CADENCE - Duration::from_secs(5), "settled checks go back to the normal cadence, got {wait:?}");
    }

    #[test]
    fn listing_a_pending_attached_pr_keeps_its_attachment_and_all_baselines() {
        use crate::github_surface::{CheckRollup, Mergeability, ReviewDecision};
        let poller = GithubPoller::default();
        poller.watch_attached("ws", PathBuf::from("/tmp/repo"), 9, "feat/pr", "PR");
        {
            let mut watched = poller.watched.lock().unwrap();
            let entry = watched.get_mut(&("ws".into(), 9)).unwrap();
            entry.checks = Some(vec![check(CheckStatus::InProgress)]);
            entry.state = Some(PullRequestState::Open);
            entry.head_sha = Some("abc".into());
        }
        poller.watch("ws", PathBuf::from("/tmp/repo"), &[PullRequestSummary {
            number: 9, title: "PR".into(), state: PullRequestState::Open, is_draft: false,
            author: None, head_branch: "feat/pr".into(), review_decision: ReviewDecision::None,
            mergeability: Mergeability::Mergeable, merge_state_status: String::new(),
            checks: CheckRollup { in_progress: 1, total: 1, ..Default::default() }, url: String::new(),
        }]);
        let watched = poller.watched.lock().unwrap();
        let entry = watched.get(&("ws".into(), 9)).unwrap();
        assert!(entry.attached);
        assert_eq!(entry.checks, Some(vec![check(CheckStatus::InProgress)]));
        assert_eq!(entry.state, Some(PullRequestState::Open));
        assert_eq!(entry.head_sha.as_deref(), Some("abc"));
    }

    #[test]
    fn a_checks_only_poll_failure_preserves_baselines_and_retries() {
        let (scratch, core, repo) = crate::session_prs::tests::fixture();
        let poller = GithubPoller::default();
        poller.watch_attached("w", repo, 12, "feat/pr", "PR");
        let baseline = vec![check(CheckStatus::InProgress)];
        {
            let mut watched = poller.watched.lock().unwrap();
            let entry = watched.get_mut(&("w".into(), 12)).unwrap();
            entry.checks = Some(baseline.clone());
            entry.state = Some(PullRequestState::Open);
            entry.head_sha = Some("old".into());
        }
        std::fs::write(scratch.path().join("offline"), "").unwrap();
        let mut events = core.events.subscribe();
        poller.poll_once(&core);
        {
            let watched = poller.watched.lock().unwrap();
            let entry = watched.get(&("w".into(), 12)).unwrap();
            assert_eq!(entry.checks, Some(baseline));
            assert_eq!(entry.head_sha.as_deref(), Some("old"));
            assert_eq!(entry.failures, 1);
            assert!(entry.next_poll.is_some(), "the failed read is retried after a backoff");
        }
        assert!(events.try_recv().is_err(), "no invented transition on an outage");
        std::fs::remove_file(scratch.path().join("offline")).unwrap();
        poller.due_now();
        poller.poll_once(&core);
        assert!(matches!(events.try_recv(), Ok(CoreEvent::GithubChecksChanged { number: 12, .. })));
        assert_eq!(poller.watched.lock().unwrap().get(&("w".into(), 12)).unwrap().checks.as_ref().unwrap()[0].status, CheckStatus::Completed);
    }

    #[test]
    fn one_background_refresh_runs_per_workspace() {
        let poller = GithubPoller::default();
        assert!(poller.begin_refresh("ws"));
        assert!(!poller.begin_refresh("ws"), "duplicate refresh is suppressed");
        assert!(poller.begin_refresh("other"), "workspaces refresh independently");
        poller.finish_refresh("ws");
        assert!(poller.begin_refresh("ws"), "completion releases the refresh slot");
    }
    fn failing_checks(scratch: &tempfile::TempDir) {
        std::fs::write(
            scratch.path().join("checks.json"),
            r#"[{"name":"test","state":"FAILURE","bucket":"fail","link":"https://ci/test","workflow":"CI"},{"name":"lint","state":"SUCCESS","bucket":"pass","link":"","workflow":"CI"}]"#,
        )
        .unwrap();
    }

    fn stored_failed(core: &crate::runtime::BridgeCore) -> u32 {
        let snapshot: String = core.db.lock().unwrap().query_row("SELECT snapshot FROM session_pull_requests WHERE session_id='s'", [], |row| row.get(0)).unwrap();
        serde_json::from_str::<crate::session_prs::SessionPrView>(&snapshot).unwrap().checks.failed
    }

    #[test]
    fn a_poll_writes_the_snapshot_before_it_publishes() {
        let (scratch, core, repo) = crate::session_prs::tests::fixture();
        let green = crate::trails::timeline::tests::view(PullRequestState::Open, vec![("test", Some(CheckConclusion::Success))]);
        crate::trails::timeline::tests::attach_pr(&core.db.lock().unwrap(), "s", "https://github.com/o/r/pull/12", "2026-11-12T00:00:00Z", Some(&green));
        assert_eq!(stored_failed(&core), 0);
        failing_checks(&scratch);
        // Whoever hears the event reads the store, as the Trails list does.
        let mut events = core.events.subscribe();
        let reader = {
            let core = core.clone();
            std::thread::spawn(move || loop {
                match events.blocking_recv() {
                    Ok(CoreEvent::GithubChecksChanged { number: 12, .. }) => return stored_failed(&core),
                    Ok(_) => continue,
                    Err(_) => return u32::MAX,
                }
            })
        };
        core.github_poller.watch_attached("w", repo, 12, "feat/pr", "PR");
        core.github_poller.poll_once(&core);
        assert_eq!(reader.join().unwrap(), 1, "the event must find the failing check already stored");
    }

    #[test]
    fn a_failed_poll_keeps_the_snapshot() {
        let (scratch, core, repo) = crate::session_prs::tests::fixture();
        let red = crate::trails::timeline::tests::view(PullRequestState::Open, vec![("test", Some(CheckConclusion::Failure))]);
        crate::trails::timeline::tests::attach_pr(&core.db.lock().unwrap(), "s", "https://github.com/o/r/pull/12", "2026-11-12T00:00:00Z", Some(&red));
        let before: (String, String) = core.db.lock().unwrap().query_row("SELECT snapshot, fetched_at FROM session_pull_requests WHERE session_id='s'", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        std::fs::write(scratch.path().join("offline"), "").unwrap();
        core.github_poller.watch_attached("w", repo, 12, "feat/pr", "PR");
        core.github_poller.poll_once(&core);
        let after: (String, String) = core.db.lock().unwrap().query_row("SELECT snapshot, fetched_at FROM session_pull_requests WHERE session_id='s'", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!(before, after);
    }
    #[test]
    fn a_first_poll_that_corrects_a_stored_state_is_published() {
        // After a restart: the store says open, GitHub says merged with no
        // checks. The new watch has no baselines and no check set completes,
        // so only the stored snapshot can tell this is news.
        let (scratch, core, repo) = crate::session_prs::tests::fixture();
        let stale = crate::trails::timeline::tests::view(PullRequestState::Open, vec![("test", Some(CheckConclusion::Success))]);
        crate::trails::timeline::tests::attach_pr(&core.db.lock().unwrap(), "s", "https://github.com/o/r/pull/12", "2026-11-12T00:00:00Z", Some(&stale));
        let path = scratch.path().join("brief.json");
        let mut brief: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        brief["state"] = serde_json::json!("MERGED");
        std::fs::write(&path, brief.to_string()).unwrap();
        std::fs::write(scratch.path().join("checks.json"), "[]").unwrap();
        let mut events = core.events.subscribe();
        core.github_poller.watch_attached("w", repo, 12, "feat/pr", "PR");
        core.github_poller.poll_once(&core);
        let mut published = Vec::new();
        while let Ok(event) = events.try_recv() {
            published.push(event);
        }
        assert!(
            published.iter().any(|event| matches!(event, CoreEvent::GithubChecksChanged { number: 12, .. })),
            "the corrected state must be announced: {published:?}"
        );
        let stored: String = core.db.lock().unwrap().query_row("SELECT snapshot FROM session_pull_requests WHERE session_id='s'", [], |row| row.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<crate::session_prs::SessionPrView>(&stored).unwrap().state, PullRequestState::Merged);
        assert!(!core.github_poller.is_watching("w", 12), "a merged PR with nothing running is unwatched");
    }
}
