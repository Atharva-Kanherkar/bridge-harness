use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::thread::JoinHandle;
use std::time::Duration;

use bridge_protocol::messages::{ReviewJobStatus as Status, ReviewPassStatus, ReviewPostMode};
use chrono::{DateTime, Utc};
use uuid::Uuid;

use super::steps::{CancelToken, PassRequest, PassUsage, Prepared, ReviewSteps, StepError, UnavailableSteps, UsageMeter};
use super::store::{self, JobRow};
use crate::runtime::BridgeCore;
use crate::BridgeError;

pub const MAX_RATE_LIMIT_WAIT: Duration = Duration::from_secs(15 * 60);

const SECOND_PASS_POLL: Duration = Duration::from_millis(20);

pub struct ReviewRuntime {
    steps: RwLock<Arc<dyn ReviewSteps>>,
    tokens: Mutex<HashMap<String, (String, CancelToken)>>,
    wake: (Mutex<bool>, Condvar),
    checkouts: Mutex<()>,
    pub auto: super::auto::AutoReview,
}

impl Default for ReviewRuntime {
    fn default() -> Self {
        Self {
            steps: RwLock::new(Arc::new(UnavailableSteps)),
            tokens: Mutex::new(HashMap::new()),
            wake: (Mutex::new(false), Condvar::new()),
            checkouts: Mutex::new(()),
            auto: super::auto::AutoReview::default(),
        }
    }
}

impl std::fmt::Debug for ReviewRuntime {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let driving = self.tokens.lock().map(|tokens| tokens.len()).unwrap_or_default();
        formatter.debug_struct("ReviewRuntime").field("driving", &driving).finish()
    }
}

impl ReviewRuntime {
    pub fn steps(&self) -> Arc<dyn ReviewSteps> {
        self.steps.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    pub fn set_steps(&self, steps: Arc<dyn ReviewSteps>) {
        *self.steps.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = steps;
    }

    fn register(&self, job_id: &str, claim: &str) -> CancelToken {
        let token = CancelToken::new();
        let previous = self
            .tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(job_id.to_owned(), (claim.to_owned(), token.clone()));
        if let Some((_, stale)) = previous {
            stale.cancel();
        }
        token
    }

    fn unregister(&self, job_id: &str, claim: &str) {
        let mut tokens = self.tokens.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if tokens.get(job_id).is_some_and(|(current, _)| current == claim) {
            tokens.remove(job_id);
        }
    }

    pub fn trip(&self, job_id: &str) -> bool {
        let tokens = self.tokens.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        match tokens.get(job_id) {
            Some((_, token)) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    pub fn checkouts(&self) -> std::sync::MutexGuard<'_, ()> {
        self.checkouts.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn wake(&self) {
        let (flag, signal) = &self.wake;
        *flag.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
        signal.notify_all();
    }

    fn wait(&self, timeout: Duration) {
        let (flag, signal) = &self.wake;
        let guard = flag.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (mut guard, _) = signal
            .wait_timeout_while(guard, timeout, |woken| !*woken)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = false;
    }
}

#[derive(Debug, Clone)]
pub struct RunnerConfig {
    pub renew_every: Duration,
    pub retry_backoff: Duration,
    pub step_retries: u32,
    pub poll: Duration,
}

impl Default for RunnerConfig {
    fn default() -> Self {
        Self {
            renew_every: Duration::from_secs(15),
            retry_backoff: Duration::from_secs(2),
            step_retries: 3,
            poll: Duration::from_secs(2),
        }
    }
}

pub type Clock = Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>;

pub struct Runner {
    core: Arc<BridgeCore>,
    owner: String,
    active: Arc<AtomicUsize>,
    config: RunnerConfig,
    clock: Clock,
}

impl Runner {
    pub fn new(core: Arc<BridgeCore>) -> Self {
        Self::with(core, RunnerConfig::default(), Arc::new(Utc::now))
    }

    pub fn with(core: Arc<BridgeCore>, config: RunnerConfig, clock: Clock) -> Self {
        Self { core, owner: format!("reviews-{}", Uuid::new_v4()), active: Arc::new(AtomicUsize::new(0)), config, clock }
    }

    pub fn owner(&self) -> &str {
        &self.owner
    }

    pub fn active(&self) -> usize {
        self.active.load(Ordering::SeqCst)
    }

    pub fn recover(&self) -> Result<Vec<String>, BridgeError> {
        let interrupted = {
            let db = super::lock_db(&self.core);
            store::interrupt_in_flight(&db, (self.clock)())?
        };
        let steps = self.core.reviews.steps();
        for id in &interrupted {
            steps.cleanup(id);
            super::publish(&self.core, id);
        }
        steps.reap();
        Ok(interrupted)
    }

    pub fn tick(&self) -> Result<Vec<JoinHandle<()>>, BridgeError> {
        let now = (self.clock)();
        let (reclaimed, limit) = {
            let db = super::lock_db(&self.core);
            let reclaimed = store::reclaim_expired(&db, now)?;
            let limit = super::settings::load(&db)
                .map(|settings| settings.max_concurrent_reviews)
                .unwrap_or(bridge_protocol::messages::DEFAULT_MAX_CONCURRENT_REVIEWS);
            (reclaimed, usize::from(limit.clamp(1, 4)))
        };
        let steps = self.core.reviews.steps();
        for id in &reclaimed {
            self.core.reviews.trip(id);
            let terminal = {
                let db = super::lock_db(&self.core);
                store::get_job(&db, id)?.is_some_and(|job| job.status.is_terminal())
            };
            if terminal {
                steps.cleanup(id);
            }
            super::publish(&self.core, id);
        }
        let mut handles = Vec::new();
        while let Some(slot) = reserve_slot(&self.active, limit) {
            let take_queued = steps.has_capacity();
            let claimed = {
                let db = super::lock_db(&self.core);
                store::claim(&db, &self.owner, (self.clock)(), take_queued)?
            };
            let Some(job) = claimed else { break };
            let Some(claim) = job.lease_owner.clone() else { continue };
            super::publish(&self.core, &job.id);
            let driver = Driver { core: self.core.clone(), claim, config: self.config.clone(), clock: self.clock.clone(), slot };
            let handle = std::thread::Builder::new()
                .name(format!("review-{}", job.id))
                .spawn(move || driver.drive(job))
                .map_err(BridgeError::Io)?;
            handles.push(handle);
        }
        Ok(handles)
    }
}

const REAP_EVERY: Duration = Duration::from_secs(10 * 60);

pub fn start_review_maintenance(core: Arc<BridgeCore>) {
    core.reviews.set_steps(Arc::new(super::prepare::LiveSteps::new(&core)));
    let spawned = std::thread::Builder::new().name("review-runner".into()).spawn(move || {
        let runner = Runner::new(core.clone());
        if let Err(error) = runner.recover() {
            eprintln!("[reviews] startup recovery failed: {error}");
        }
        let mut last_reap = std::time::Instant::now();
        loop {
            if let Err(error) = runner.tick() {
                eprintln!("[reviews] tick failed: {error}");
            }
            if last_reap.elapsed() >= REAP_EVERY {
                core.reviews.steps().reap();
                last_reap = std::time::Instant::now();
            }
            core.reviews.wait(runner.config.poll);
        }
    });
    if let Err(error) = spawned {
        eprintln!("[reviews] could not start the review runner: {error}");
    }
}

struct SlotGuard(Arc<AtomicUsize>);

fn reserve_slot(active: &Arc<AtomicUsize>, limit: usize) -> Option<SlotGuard> {
    let mut current = active.load(Ordering::SeqCst);
    loop {
        if current >= limit {
            return None;
        }
        match active.compare_exchange(current, current + 1, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return Some(SlotGuard(active.clone())),
            Err(now) => current = now,
        }
    }
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct Driver {
    core: Arc<BridgeCore>,
    claim: String,
    config: RunnerConfig,
    clock: Clock,
    slot: SlotGuard,
}

impl Driver {
    fn now(&self) -> DateTime<Utc> {
        (self.clock)()
    }

    fn drive(self, job: JobRow) {
        let job_id = job.id.clone();
        let token = self.core.reviews.register(&job_id, &self.claim);
        let finished = Arc::new(AtomicBool::new(false));
        let heartbeat = self.heartbeat(&job_id, &token, &finished);
        let outcome = catch_unwind(AssertUnwindSafe(|| self.run(job, &token))).unwrap_or_else(|panic| {
            let detail = panic
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| panic.downcast_ref::<&str>().map(|text| text.to_string()))
                .unwrap_or_else(|| "unknown panic".into());
            Err(StepError::fatal_logged("The review stopped unexpectedly. Try again.", detail))
        });
        finished.store(true, Ordering::SeqCst);
        if heartbeat.is_some_and(|heartbeat| heartbeat.join().is_err()) {
            eprintln!("[reviews] the lease heartbeat of {job_id} panicked");
        }
        self.settle(&job_id, outcome);
        self.core.reviews.unregister(&job_id, &self.claim);
        drop(self.slot);
        self.core.reviews.wake();
    }

    fn heartbeat(&self, job_id: &str, token: &CancelToken, finished: &Arc<AtomicBool>) -> Option<JoinHandle<()>> {
        let core = self.core.clone();
        let claim = self.claim.clone();
        let every = self.config.renew_every;
        let clock = self.clock.clone();
        let token = token.clone();
        let finished = finished.clone();
        let job_id = job_id.to_owned();
        std::thread::Builder::new()
            .name(format!("review-lease-{job_id}"))
            .spawn(move || loop {
                let mut waited = Duration::ZERO;
                while waited < every {
                    if finished.load(Ordering::SeqCst) {
                        return;
                    }
                    let nap = (every - waited).min(Duration::from_millis(20));
                    std::thread::sleep(nap);
                    waited += nap;
                }
                if finished.load(Ordering::SeqCst) {
                    return;
                }
                let renewed = {
                    let db = super::lock_db(&core);
                    store::renew(&db, &job_id, &claim, clock()).unwrap_or(false)
                };
                if !renewed {
                    token.cancel();
                    return;
                }
            })
            .ok()
    }

    fn run(&self, job: JobRow, token: &CancelToken) -> Result<(), StepError> {
        let steps = self.core.reviews.steps();
        let mut job = job;
        if job.status == Status::Preparing {
            let prepared = self.retrying(token, || steps.prepare(&job, token))?;
            if !prepared.head_sha.is_empty() && prepared.head_sha != job.head_sha {
                let update = {
                    let db = super::lock_db(&self.core);
                    store::set_head(&db, &job.id, &self.claim, &prepared.head_sha).map_err(fatal)?
                };
                match update {
                    store::HeadUpdate::Moved => job.head_sha = prepared.head_sha.clone(),
                    store::HeadUpdate::Lost => return Err(StepError::Cancelled),
                    store::HeadUpdate::Superseded { by } => {
                        let reason = format!("Superseded by review {by}, which covers this head");
                        let db = super::lock_db(&self.core);
                        store::finish(&db, &job.id, Some(&self.claim), Status::Cancelled, Some(&reason), self.now())
                            .map_err(fatal)?;
                        return Err(StepError::Cancelled);
                    }
                }
            }
            self.advance(&job, Status::Preparing, Status::Reviewing, false)?;
            let summaries = self.review(&job, &prepared, steps.as_ref(), token)?;
            let head = if prepared.head_sha.is_empty() { job.head_sha.as_str() } else { prepared.head_sha.as_str() };
            let lead = prepared.incremental.summary_lead(head);
            let with_lead = |summary: String| match &lead {
                Some(lead) if summary.trim().is_empty() => lead.clone(),
                Some(lead) => format!("{lead}\n\n{summary}"),
                None => summary,
            };
            let summary = with_lead(summaries.anonymous);
            let named = summaries.named.map(with_lead);
            let auto = job.post_mode == ReviewPostMode::Auto;
            let drafted = {
                let db = super::lock_db(&self.core);
                store::finish_review(&db, &job.id, &self.claim, &summary, named.as_deref(), !auto).map_err(fatal)?
            };
            if !drafted {
                return Err(StepError::Cancelled);
            }
            super::publish(&self.core, &job.id);
            super::handoff::after(&self.core, &job.id, super::handoff::Moment::Drafted);
            steps.cleanup(&job.id);
            if !auto {
                return Ok(());
            }
            self.advance(&job, Status::Drafted, Status::Posting, false)?;
        }
        self.post(&job, steps.as_ref(), token)
    }

    fn advance(&self, job: &JobRow, from: Status, to: Status, release: bool) -> Result<(), StepError> {
        let moved = {
            let db = super::lock_db(&self.core);
            store::advance(&db, &job.id, &self.claim, from, to, release).map_err(fatal)?
        };
        if !moved {
            return Err(StepError::Cancelled);
        }
        super::publish(&self.core, &job.id);
        Ok(())
    }

    fn retrying<T>(&self, token: &CancelToken, mut step: impl FnMut() -> Result<T, StepError>) -> Result<T, StepError> {
        let mut attempt = 0;
        loop {
            if token.is_cancelled() {
                return Err(StepError::Cancelled);
            }
            match step() {
                Err(StepError::Transient(_)) if attempt < self.config.step_retries => {
                    let delay = self.config.retry_backoff.saturating_mul(1 << attempt.min(16));
                    attempt += 1;
                    if token.sleep(delay) {
                        return Err(StepError::Cancelled);
                    }
                }
                Err(StepError::RateLimited(_, wait)) if attempt < self.config.step_retries => {
                    let delay = wait.max(self.config.retry_backoff).min(MAX_RATE_LIMIT_WAIT);
                    attempt += 1;
                    if token.sleep(delay) {
                        return Err(StepError::Cancelled);
                    }
                }
                Err(_) if token.is_cancelled() => return Err(StepError::Cancelled),
                other => return other,
            }
        }
    }

    fn review(&self, job: &JobRow, prepared: &Prepared, steps: &dyn ReviewSteps, token: &CancelToken) -> Result<Summaries, StepError> {
        let (fallbacks, limit) = {
            let db = super::lock_db(&self.core);
            let settings = super::settings::load(&db).ok();
            (
                settings.as_ref().map(|settings| settings.fallback_harnesses.clone()).unwrap_or_default(),
                usize::from(
                    settings
                        .map_or(bridge_protocol::messages::DEFAULT_MAX_CONCURRENT_REVIEWS, |settings| settings.max_concurrent_reviews)
                        .clamp(1, 4),
                ),
            )
        };
        let in_use = Mutex::new(job.harnesses.clone());
        let run_slot = |slot: usize| self.run_slot(job, prepared, steps, token, slot, &fallbacks, &in_use);
        let ends = if job.harnesses.len() == 2 {
            let first_done = AtomicBool::new(false);
            std::thread::scope(|scope| {
                let second = scope.spawn(|| loop {
                    if let Some(extra) = self.extra_slot(limit) {
                        let end = run_slot(1);
                        drop(extra);
                        self.core.reviews.wake();
                        return Some(end);
                    }
                    if first_done.load(Ordering::SeqCst) || token.is_cancelled() {
                        return None;
                    }
                    std::thread::sleep(SECOND_PASS_POLL);
                });
                let first = run_slot(0);
                first_done.store(true, Ordering::SeqCst);
                let second = match second.join() {
                    Ok(Some(end)) => end,
                    Ok(None) => run_slot(1),
                    Err(_) => Ok(SlotEnd::Failed(
                        job.harnesses[1].clone(),
                        "it stopped unexpectedly".into(),
                        StepError::Fatal("The review stopped unexpectedly".into()),
                    )),
                };
                vec![first, second]
            })
        } else {
            (0..job.harnesses.len()).map(run_slot).collect()
        };
        let mut finished = Vec::new();
        let mut failed = Vec::new();
        let mut last_error = None;
        for end in ends {
            match end {
                Err(error) => return Err(error),
                Ok(SlotEnd::Finished(harness, summary)) => finished.push((harness, summary)),
                Ok(SlotEnd::Failed(harness, reason, error)) => {
                    failed.push((harness, reason));
                    last_error = Some(error);
                }
            }
        }
        if finished.is_empty() {
            return Err(last_error.unwrap_or_else(|| StepError::Fatal("No reviewer finished".into())));
        }
        if finished.len() > 1 {
            self.merge(job)?;
        }
        Ok(summaries(&finished, &failed))
    }

    fn merge(&self, job: &JobRow) -> Result<(), StepError> {
        let written = {
            let db = super::lock_db(&self.core);
            let entries = store::merge_entries(&db, &job.id).map_err(fatal)?;
            let merges = super::merge::merges(&entries);
            store::merge_findings(&db, &job.id, &self.claim, &merges).map_err(fatal)?
        };
        if !written {
            return Err(StepError::Cancelled);
        }
        super::publish(&self.core, &job.id);
        Ok(())
    }

    fn extra_slot(&self, limit: usize) -> Option<SlotGuard> {
        reserve_slot(&self.slot.0, limit)
    }

    #[allow(clippy::too_many_arguments)]
    fn run_slot(
        &self,
        job: &JobRow,
        prepared: &Prepared,
        steps: &dyn ReviewSteps,
        token: &CancelToken,
        slot: usize,
        fallbacks: &[String],
        in_use: &Mutex<Vec<String>>,
    ) -> Result<SlotEnd, StepError> {
        let mut harness = job.harnesses[slot].clone();
        let mut tried = vec![harness.clone()];
        loop {
            if token.is_cancelled() {
                return Err(StepError::Cancelled);
            }
            let begun = {
                let db = super::lock_db(&self.core);
                store::begin_pass(&db, &job.id, &self.claim, slot as u32, &harness, self.now()).map_err(fatal)?
            };
            let Some(pass_id) = begun else { return Err(StepError::Cancelled) };
            super::publish(&self.core, &job.id);
            let meter = UsageMeter::default();
            let request = PassRequest { job, prepared, pass_id: &pass_id, harness: &harness, usage: &meter };
            let failure = match self.retrying(token, || steps.review(request, token)) {
                Ok(mut outcome) => {
                    let spent = meter.total().plus(PassUsage {
                        tokens_in: outcome.tokens_in,
                        tokens_out: outcome.tokens_out,
                        cost_microusd: outcome.cost_microusd,
                        denied_requests: outcome.denied_requests,
                    });
                    outcome.tokens_in = spent.tokens_in;
                    outcome.tokens_out = spent.tokens_out;
                    outcome.cost_microusd = spent.cost_microusd;
                    outcome.denied_requests = spent.denied_requests;
                    outcome.fixed.retain(|id| prepared.fixable.contains(id));
                    let stored = {
                        let db = super::lock_db(&self.core);
                        store::complete_pass(&db, &job.id, &self.claim, &pass_id, &outcome, self.now()).map_err(fatal)?
                    };
                    if !stored {
                        return Err(StepError::Cancelled);
                    }
                    super::publish(&self.core, &job.id);
                    return Ok(SlotEnd::Finished(harness, outcome.summary));
                }
                Err(failure) => failure,
            };
            let (status, error) = match &failure {
                StepError::Cancelled => (ReviewPassStatus::Cancelled, None),
                other => (ReviewPassStatus::Failed, Some(other.message())),
            };
            let ended = {
                let db = super::lock_db(&self.core);
                store::end_pass(&db, &job.id, &self.claim, &pass_id, status, error.as_deref(), meter.total(), self.now()).map_err(fatal)?
            };
            super::publish(&self.core, &job.id);
            if !ended {
                return Err(StepError::Cancelled);
            }
            match failure {
                StepError::Cancelled => return Err(StepError::Cancelled),
                StepError::Harness(message) => {
                    let next = {
                        let mut in_use = in_use.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                        let next = fallbacks
                            .iter()
                            .find(|candidate| {
                                !tried.contains(candidate)
                                    && !in_use.iter().enumerate().any(|(other, used)| other != slot && used == *candidate)
                            })
                            .cloned();
                        if let (Some(next), Some(entry)) = (&next, in_use.get_mut(slot)) {
                            entry.clone_from(next);
                        }
                        next
                    };
                    match next {
                        Some(next) => {
                            tried.push(next.clone());
                            harness = next;
                        }
                        None => {
                            let error = StepError::Fatal(format!("{} could not review. {message}", harness_name(&harness)));
                            return Ok(SlotEnd::Failed(harness, message, error));
                        }
                    }
                }
                other => return Ok(SlotEnd::Failed(harness, other.message(), other)),
            }
        }
    }

    fn post(&self, job: &JobRow, steps: &dyn ReviewSteps, token: &CancelToken) -> Result<(), StepError> {
        let posted = self.retrying(token, || match steps.find_posted(job)? {
            Some(posted) => Ok(posted),
            None => steps.post(job, token),
        })?;
        let marked = {
            let db = super::lock_db(&self.core);
            store::mark_posted(&db, &job.id, &self.claim, &posted, self.now()).map_err(fatal)?
        };
        if !marked {
            return Err(StepError::Cancelled);
        }
        super::publish(&self.core, &job.id);
        super::handoff::after(&self.core, &job.id, super::handoff::Moment::Posted);
        Ok(())
    }

    fn settle(&self, job_id: &str, outcome: Result<(), StepError>) {
        let now = self.now();
        let settled = {
            let db = super::lock_db(&self.core);
            match &outcome {
                Ok(()) | Err(StepError::Cancelled) => Ok(()),
                Err(error) => store::get_job(&db, job_id).and_then(|job| match job {
                    Some(job) if job.status == Status::Posting && job.post_mode == ReviewPostMode::Draft => {
                        store::return_to_draft(&db, job_id, &self.claim, &error.message()).map(|_| ())
                    }
                    _ => store::finish(&db, job_id, Some(&self.claim), Status::Failed, Some(&error.message()), now).map(|_| ()),
                }),
            }
        };
        if let Err(error) = settled {
            eprintln!("[reviews] could not settle {job_id}: {error}");
        }
        let terminal = {
            let db = super::lock_db(&self.core);
            store::get_job(&db, job_id).ok().flatten().is_some_and(|job| job.status.is_terminal())
        };
        if terminal {
            self.core.reviews.steps().cleanup(job_id);
        }
        super::publish(&self.core, job_id);
    }
}

enum SlotEnd {
    Finished(String, String),
    Failed(String, String, StepError),
}

fn harness_name(harness: &str) -> String {
    crate::model::Harness::parse(harness)
        .map(|parsed| parsed.label().into_owned())
        .unwrap_or_else(|_| harness.to_owned())
}

#[derive(Debug, Clone, PartialEq)]
struct Summaries {
    anonymous: String,
    named: Option<String>,
}

fn summaries(finished: &[(String, String)], failed: &[(String, String)]) -> Summaries {
    let mut anonymous = Vec::new();
    let mut named = Vec::new();
    for (harness, error) in failed {
        anonymous.push("One reviewer could not finish its review, so this draft has the other reviewer's findings only.".to_owned());
        let others: Vec<String> = finished.iter().map(|(harness, _)| harness_name(harness)).collect();
        named.push(format!(
            "{} could not finish its review ({}). This draft has {}'s findings only.",
            harness_name(harness),
            error.trim_end_matches('.'),
            others.join(" and ")
        ));
    }
    let labelled = finished.len() > 1;
    for (index, (harness, summary)) in finished.iter().enumerate() {
        let summary = summary.trim();
        if summary.is_empty() {
            continue;
        }
        if labelled {
            anonymous.push(format!("**Reviewer {}:** {summary}", index + 1));
            named.push(format!("**{}:** {summary}", harness_name(harness)));
        } else {
            anonymous.push(summary.to_owned());
            named.push(summary.to_owned());
        }
    }
    let (anonymous, named) = (anonymous.join("\n\n"), named.join("\n\n"));
    Summaries { named: (named != anonymous).then_some(named), anonymous }
}

fn fatal(error: BridgeError) -> StepError {
    StepError::fatal_logged("Bridge couldn't save the review's progress. Try again.", error)
}

#[cfg(test)]
#[path = "runner_tests.rs"]
mod tests;
