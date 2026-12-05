//! Moving building runs along.
//!
//! Each [`Scheduler::tick`] takes or renews the lease of every run in `build`
//! that is not paused, rebases the tasks the integrator has pending, applies
//! one scheduling pass, and keeps one lane thread per running task. A lane
//! hands its task to a [`TaskBuilder`] and records what it reports: a pushed
//! head goes to verification, a failure fails the task, and a stop (a budget
//! pause, a lost lease) leaves it running for a later tick to pick up again.
//!
//! With a [`Verifier`], a verifying task gets a verify lane too: one
//! verification pass on its head (see [`super::verify`]), which attests it
//! and opens the pull request, sends it back to the builder with a
//! remediation packet the next build job carries, or waits. A task has at
//! most one lane, building or verifying.
//!
//! The builder is a seam: nothing in Bridge writes a task's code yet, so
//! `bridged` does not start a scheduler. Tests drive it with a simulated
//! builder over real SQLite and real git.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;

use bridge_protocol::messages::{FactoryIntegrationState, FactoryLogStream, FactoryRun, FactoryRunOverlay, FactoryRunStage, FactoryTask, FactoryWorkStage};
use chrono::{DateTime, Duration, Utc};
use rusqlite::Connection;

use super::budget::{self, Rates, TurnPermit, TurnRequest, TurnUsage};
use super::integrator::{self, ConflictResolver, IntegrationSandboxes, Integrator, Outcome};
use super::machine::{Actor, TaskState};
use super::store::{self, Caller, FactoryError, OwnerScope, RunLease};
use super::verify::{self, Verifier};
use crate::model::AdapterDescriptor;
use crate::usage_pricing::Pricing;

/// How long a verify lane that could not run waits before the next try.
const VERIFY_RETRY_SECONDS: i64 = 60;

/// How long a tick's lease lasts. Ticks come far more often, so a live
/// scheduler never loses it; a dead one gives the run up within this.
pub const LEASE_TTL_SECONDS: i64 = 120;
const ACTOR: &str = "scheduler";

/// The database a scheduler and its lanes share.
pub trait Database: Send + Sync {
    fn connection(&self) -> MutexGuard<'_, Connection>;
}

impl Database for Mutex<Connection> {
    fn connection(&self) -> MutexGuard<'_, Connection> {
        self.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// One task to build: the run, and the task as dispatched, with its lane,
/// its branch, the branch it starts from (`stack_base_branch`) and the one
/// its pull request targets.
#[derive(Debug, Clone)]
pub struct BuildJob {
    pub run: FactoryRun,
    pub task: FactoryTask,
    /// What the last verification found wrong, as a
    /// `bridge-factory-remediation` packet: symptoms only.
    pub remediation: Option<String>,
}

/// What a builder came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Built {
    /// The task's branch was pushed at `head_sha`, built on `base_sha`.
    Pushed { head_sha: String, base_sha: String },
    /// The task cannot be built.
    Failed { reason: String },
    /// The builder stopped without an answer (the budget gate paused the
    /// run, or the lease moved). The task stays running.
    Stopped { reason: String },
}

/// Builds one task: an agent writing code in a sandbox, later.
pub trait TaskBuilder: Send + Sync {
    fn build(&self, job: &BuildJob, lane: &Lane) -> Built;
}

/// What a builder may do while it builds: log, and ask the budget gate for
/// model turns on the model its stage routes to.
pub struct Lane {
    shared: Arc<Shared>,
    run_id: String,
    task_id: String,
    lease: RunLease,
}

impl Lane {
    pub fn task_id(&self) -> &str {
        &self.task_id
    }

    /// One line to the task's builder log. Never fails the build.
    pub fn log(&self, text: &str) {
        self.log_to(FactoryLogStream::Builder, text);
    }

    fn log_to(&self, stream: FactoryLogStream, text: &str) {
        let db = self.shared.db.connection();
        let _logged = store::append_task_log(&db, &self.shared.scope, &self.task_id, stream, text, (self.shared.clock)());
    }

    /// Leave for one model turn of `stage`, or the refusal (which pauses
    /// the run when a budget ran out).
    pub fn begin_turn(&self, stage: FactoryWorkStage) -> Result<TurnPermit, FactoryError> {
        let db = self.shared.db.connection();
        let pricing = Pricing::load(&db)?;
        let request = TurnRequest { run_id: &self.run_id, task_id: Some(&self.task_id), stage };
        let rates = Rates { descriptors: &self.shared.descriptors, pricing: &pricing };
        let actor = Actor::System(ACTOR.into());
        budget::begin_turn(&db, &self.shared.scope, &request, rates, (&actor, &self.lease), (self.shared.clock)())
    }

    /// Record what a permitted turn used.
    pub fn finish_turn(&self, permit: &TurnPermit, usage: &TurnUsage) -> Result<bool, FactoryError> {
        let db = self.shared.db.connection();
        let pricing = Pricing::load(&db)?;
        budget::finish_turn(&db, &self.shared.scope, permit, usage, &pricing, (self.shared.clock)())
    }
}

/// What a scheduler is made of.
pub struct SchedulerParts {
    pub db: Arc<dyn Database>,
    pub clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    pub scope: OwnerScope,
    /// This process's lease holder name.
    pub worker: String,
    pub descriptors: Vec<AdapterDescriptor>,
    pub builder: Arc<dyn TaskBuilder>,
    pub sandboxes: Arc<dyn IntegrationSandboxes>,
    pub resolver: Option<Arc<dyn ConflictResolver>>,
    /// Verifies tasks that reach `verifying`; without one they wait there.
    pub verifier: Option<Arc<Verifier>>,
}

struct Shared {
    db: Arc<dyn Database>,
    clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    scope: OwnerScope,
    worker: String,
    descriptors: Vec<AdapterDescriptor>,
    builder: Arc<dyn TaskBuilder>,
    sandboxes: Arc<dyn IntegrationSandboxes>,
    resolver: Option<Arc<dyn ConflictResolver>>,
    verifier: Option<Arc<Verifier>>,
    /// Tasks with a live lane in this process. Lanes finish under this lock,
    /// so a tick never sees a task running whose lane already ended.
    lanes: Mutex<HashSet<String>>,
    threads: Mutex<Vec<JoinHandle<()>>>,
}

/// What one tick did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TickReport {
    /// Runs this tick moved along.
    pub runs: Vec<String>,
    /// `(task id, outcome)` for each integration it ran.
    pub integrated: Vec<(String, Outcome)>,
    /// Tasks the scheduling pass dispatched.
    pub dispatched: Vec<String>,
    /// Tasks whose lane this tick started, dispatched now or adopted.
    pub lanes_started: Vec<String>,
    /// Tasks whose verify lane this tick started.
    pub verifying: Vec<String>,
}

/// Moves building runs along. See the module docs.
pub struct Scheduler {
    shared: Arc<Shared>,
}

impl Scheduler {
    pub fn new(parts: SchedulerParts) -> Self {
        let SchedulerParts { db, clock, scope, worker, descriptors, builder, sandboxes, resolver, verifier } = parts;
        let shared = Shared { db, clock, scope, worker, descriptors, builder, sandboxes, resolver, verifier, lanes: Mutex::default(), threads: Mutex::default() };
        Self { shared: Arc::new(shared) }
    }

    /// Tasks with a live lane.
    pub fn live_lanes(&self) -> Vec<String> {
        let mut live: Vec<String> = lock(&self.shared.lanes).iter().cloned().collect();
        live.sort();
        live
    }

    /// Wait for every lane started so far to end.
    pub fn wait_idle(&self) {
        let threads: Vec<JoinHandle<()>> = lock(&self.shared.threads).drain(..).collect();
        for thread in threads {
            let _joined = thread.join();
        }
    }

    /// One pass over every building run. A run another worker holds is
    /// skipped; any other error stops the tick.
    pub fn tick(&self) -> Result<TickReport, FactoryError> {
        let shared = &self.shared;
        let runs = store::list_runs(&shared.db.connection(), &shared.scope, None, false)?;
        let mut report = TickReport::default();
        for run in runs.into_iter().filter(|run| run.stage == FactoryRunStage::Build && run.overlay == FactoryRunOverlay::Running) {
            let now = (shared.clock)();
            let acquired = store::acquire_run_lease(&shared.db.connection(), &shared.scope, &run.id, &shared.worker, now, Duration::seconds(LEASE_TTL_SECONDS));
            let lease = match acquired {
                Ok((_, lease)) => lease,
                Err(FactoryError::LeaseHeld { .. } | FactoryError::Rejected(_)) => continue,
                Err(error) => return Err(error),
            };
            report.runs.push(run.id.clone());
            self.integrate_pending(&run.id, &lease, &mut report)?;
            let actor = Actor::System(ACTOR.into());
            let scheduled = store::schedule(&shared.db.connection(), &shared.scope, &run.id, (&actor, &lease), (shared.clock)())?;
            report.dispatched.extend(scheduled.dispatched.iter().map(|task| task.id.clone()));
            self.start_lanes(&run.id, &lease, &mut report)?;
        }
        Ok(report)
    }

    fn integrate_pending(&self, run_id: &str, lease: &RunLease, report: &mut TickReport) -> Result<(), FactoryError> {
        let shared = &self.shared;
        let tasks = store::list_tasks(&shared.db.connection(), &shared.scope, run_id)?;
        let pending = tasks.into_iter().filter(|task| task.state == TaskState::PrOpen && task.integration_state == FactoryIntegrationState::Pending);
        for task in pending {
            let pricing = Pricing::load(&shared.db.connection())?;
            let integrator = Integrator {
                sandboxes: shared.sandboxes.as_ref(),
                resolver: shared.resolver.as_deref(),
                rates: Rates { descriptors: &shared.descriptors, pricing: &pricing },
            };
            let actor = Actor::System(ACTOR.into());
            let connection = || shared.db.connection();
            let clock = || (shared.clock)();
            let outcome = integrator::integrate(&connection, &clock, &integrator, &shared.scope, &task.id, Caller::from((&actor, lease)))?;
            let stopped = outcome == Outcome::BudgetStopped;
            report.integrated.push((task.id, outcome));
            if stopped {
                break;
            }
        }
        Ok(())
    }

    fn start_lanes(&self, run_id: &str, lease: &RunLease, report: &mut TickReport) -> Result<(), FactoryError> {
        let shared = &self.shared;
        let mut lanes = lock(&shared.lanes);
        let now = (shared.clock)();
        let (run, tasks) = {
            let db = shared.db.connection();
            let run = store::get_run(&db, &shared.scope, run_id)?.ok_or(FactoryError::NotFound { what: "run" })?;
            let mut tasks = Vec::new();
            for task in store::list_tasks(&db, &shared.scope, run_id)? {
                let work = match task.state {
                    TaskState::Running => Work::Build(store::remediation(&db, &shared.scope, &task.id)?),
                    TaskState::Verifying if shared.verifier.is_some() && store::verify_due(&db, &task.id, now)? => Work::Verify,
                    _ => continue,
                };
                tasks.push((task, work));
            }
            (run, tasks)
        };
        for (task, work) in tasks {
            let id = task.id.clone();
            if !lanes.insert(id.clone()) {
                continue;
            }
            let lane = Lane { shared: shared.clone(), run_id: run_id.to_owned(), task_id: task.id.clone(), lease: lease.clone() };
            let name = format!("factory-lane-{}", lane.task_id);
            let thread = match work {
                Work::Build(remediation) => {
                    report.lanes_started.push(task.id.clone());
                    let job = BuildJob { run: run.clone(), task, remediation };
                    std::thread::Builder::new().name(name).spawn(move || run_lane(&job, &lane))
                }
                Work::Verify => {
                    report.verifying.push(task.id.clone());
                    std::thread::Builder::new().name(name).spawn(move || run_verify_lane(&lane))
                }
            };
            match thread {
                Ok(thread) => lock(&shared.threads).push(thread),
                Err(error) => {
                    lanes.remove(&id);
                    report.lanes_started.retain(|started| *started != id);
                    report.verifying.retain(|started| *started != id);
                    return Err(FactoryError::Invalid(format!("A lane thread could not start: {error}")));
                }
            }
        }
        Ok(())
    }
}

/// What a task's lane does this tick.
enum Work {
    /// Build it, with the last verification's remediation packet.
    Build(Option<String>),
    Verify,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Build one task and record the result. The lane leaves the live set in
/// the same critical section as its last write.
fn run_lane(job: &BuildJob, lane: &Lane) {
    lane.log(&format!("Building {} on {}.", job.task.key, job.task.branch.as_deref().unwrap_or("its branch")));
    let built = lane.shared.builder.build(job, lane);
    let shared = &lane.shared;
    let mut lanes = lock(&shared.lanes);
    let recorded = record(job, lane, &built);
    if let Err(error) = recorded {
        lane.log(&format!("The build result could not be recorded: {error}"));
    }
    lanes.remove(&lane.task_id);
}

/// One verification pass on the task's head. A pass that could not run
/// (the sandbox did not open, say) waits a minute before the next try.
fn run_verify_lane(lane: &Lane) {
    let shared = &lane.shared;
    let Some(verifier) = shared.verifier.as_deref() else { return };
    let actor = Actor::System(verify::ACTOR.into());
    let connection = || shared.db.connection();
    let clock = || (shared.clock)();
    let log = |text: &str| lane.log_to(FactoryLogStream::Verifier, text);
    let context = verify::Context {
        lock: &connection,
        clock: &clock,
        scope: &shared.scope,
        caller: Caller::from((&actor, &lane.lease)),
        descriptors: &shared.descriptors,
        log: &log,
    };
    let outcome = verify::verify(&context, verifier, &lane.task_id);
    let mut lanes = lock(&shared.lanes);
    if let Err(error) = outcome {
        log(&format!("Verification could not run: {error}"));
        let retry = (shared.clock)() + Duration::seconds(VERIFY_RETRY_SECONDS);
        let _deferred = store::set_verify_after(&shared.db.connection(), &lane.task_id, Some(retry));
    }
    lanes.remove(&lane.task_id);
}

fn record(job: &BuildJob, lane: &Lane, built: &Built) -> Result<(), FactoryError> {
    let shared = &lane.shared;
    let actor = Actor::System(ACTOR.into());
    let caller = || Caller::from((&actor, &lane.lease));
    match built {
        Built::Pushed { head_sha, base_sha } => {
            lane.log(&format!("Pushed {head_sha}."));
            let db = shared.db.connection();
            store::record_head(&db, &shared.scope, &job.task.id, head_sha, base_sha, caller(), (shared.clock)())?;
            store::transition_task(&db, &shared.scope, &job.task.id, TaskState::Verifying, caller(), (shared.clock)())?;
        }
        Built::Failed { reason } => {
            lane.log(&format!("The build failed: {reason}"));
            let db = shared.db.connection();
            store::transition_task(&db, &shared.scope, &job.task.id, TaskState::Failed, caller(), (shared.clock)())?;
        }
        Built::Stopped { reason } => lane.log(&format!("The build stopped: {reason}")),
    }
    Ok(())
}

#[cfg(test)]
#[path = "scheduler_tests.rs"]
mod tests;
