//! Running a benchmark: list, estimate, start, cancel, and the one background
//! thread that replays and grades task after task.
//!
//! One run at a time. A run stops at its budget, on cancel, or when every
//! task is graded, and every copy it made is gone by then. A Bridge that
//! stopped in the middle marks the run interrupted at its next start.

use std::cell::Cell;
use std::collections::BTreeSet;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{Duration, Instant};

use bridge_protocol::messages::{self as wire, BenchModel, BenchPhase, BenchRunStatus, BenchTier, BenchVerdict};
use chrono::Utc;

use super::session::{Gate, Harnesses, RegistryHarnesses, ReplayStart, Stop, ISOLATED};
use super::store::{self, Finished, Task};
use super::{grade, mining, models, replay, report};
use crate::events::CoreEvent;
use crate::reviews::lock_db;
use crate::reviews::steps::CancelToken;
use crate::runtime::BridgeCore;
use crate::usage_pricing::Pricing;
use crate::BridgeError;

const MIN_FREE_BYTES: u64 = 5_000_000_000;
/// The largest accepted change a run takes, checked before it spends.
const MAX_ACCEPTED_BYTES: usize = 4 * 1024 * 1024;
const MICROUSD_PER_CENT: i64 = 10_000;
/// How long to wait for a harness to say which models it has.
const CATALOG_WAIT: Duration = Duration::from_secs(5);

/// The benchmark's live state in one process.
#[derive(Default)]
pub struct BenchRuntime {
    memo: mining::Memo,
    running: Mutex<Option<(String, CancelToken)>>,
    /// What runs the models, when it is not the adapter registry.
    harnesses: RwLock<Option<Arc<dyn Harnesses>>>,
}

impl BenchRuntime {
    /// Run models through `harnesses`. For tests.
    pub fn set_harnesses(&self, harnesses: Arc<dyn Harnesses>) {
        *self.harnesses.write().unwrap_or_else(PoisonError::into_inner) = Some(harnesses);
    }

    fn harnesses(&self, core: &BridgeCore) -> Arc<dyn Harnesses> {
        let set = self.harnesses.read().unwrap_or_else(PoisonError::into_inner).clone();
        set.unwrap_or_else(|| Arc::new(RegistryHarnesses { registry: core.adapter_registry.clone() }))
    }

    /// Stop the agent at work. The run stays open, so the next start finds it
    /// and says it was interrupted.
    pub fn retire(&self) {
        if let Some((_, token)) = self.running().as_ref() {
            token.cancel();
        }
    }

    fn running(&self) -> std::sync::MutexGuard<'_, Option<(String, CancelToken)>> {
        self.running.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl std::fmt::Debug for BenchRuntime {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("BenchRuntime").field("running", &self.running().as_ref().map(|(id, _)| id.clone())).finish()
    }
}

fn refuse<T>(message: impl Into<String>) -> Result<T, BridgeError> {
    Err(BridgeError::Invalid(message.into()))
}

/// Clean up after a Bridge that stopped mid-run. Call once, when a host
/// starts and owns the data directory.
pub fn recover(core: &Arc<BridgeCore>) {
    if let Err(error) = store::interrupt_running(&lock_db(core), &Utc::now().to_rfc3339()) {
        eprintln!("[bench] could not end an interrupted run: {error}");
    }
    // List before returning, so a run that starts now is never on the list.
    let root = replay::copies_root(&core.database_path);
    let left: Vec<PathBuf> = std::fs::read_dir(root).into_iter().flatten().flatten().map(|entry| entry.path()).collect();
    if !left.is_empty() {
        std::thread::spawn(move || left.iter().for_each(|path| { replay::remove_tree(path); }));
    }
}

/// Every workspace of `workspace`'s project.
fn project_workspaces(core: &BridgeCore, workspace: &str) -> Result<Vec<String>, BridgeError> {
    core.with_read(|db| {
        let mut statement = db.prepare_cached("SELECT id FROM workspaces WHERE project_id=(SELECT project_id FROM workspaces WHERE id=?1)")?;
        let ids = statement.query_map([workspace], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
        if ids.is_empty() {
            return refuse("That workspace does not exist");
        }
        Ok(ids)
    })
}

/// The chats that can be replayed, and why the others cannot. Reads Git for
/// every chat the first time, so it takes seconds on a long history.
pub fn candidates(core: &Arc<BridgeCore>, params: &wire::BenchCandidatesParams) -> Result<wire::BenchCandidates, BridgeError> {
    let workspaces = params.workspace_id.as_deref().map(|id| project_workspaces(core, id)).transpose()?;
    let scope = mining::Scope { workspaces, sessions: params.session_ids.clone() };
    let mut chats = core.with_read(|db| mining::read_chats(db, &scope))?;
    let miner = mining::Miner::open(&chats, &core.bench.memo);
    let mut wanted: Vec<&mut mining::Chat> =
        chats.iter_mut().enumerate().filter_map(|(index, chat)| miner.needs_words(index, chat).then_some(chat)).collect();
    core.with_read(|db| mining::read_words(db, &mut wanted))?;
    let mut mined = miner.mine(&chats);
    core.with_read(|db| {
        for task in &mut mined.tasks {
            if let Some((usage, wall)) = mining::original_usage(db, &task.session_id, task.accepted_at.as_deref())? {
                task.original_usage = Some(usage);
                task.original_wall_ms = wall;
            }
        }
        Ok::<_, BridgeError>(())
    })?;
    store::save_tasks(&lock_db(core), &mined.tasks, &Utc::now().to_rfc3339())?;
    Ok(wire::BenchCandidates { tasks: mined.tasks.iter().map(Task::to_wire).collect(), excluded: mined.excluded })
}

/// Who judges `model`. A harness that just started offers short names until
/// its own list of models arrives, so a short name is worth a wait.
fn choose_judge(harnesses: &dyn Harnesses, model: &BenchModel) -> Option<BenchModel> {
    let deadline = Instant::now() + CATALOG_WAIT;
    loop {
        let judge = models::pick_judge(&harnesses.descriptors(), model);
        if judge.as_ref().is_none_or(models::is_exact) || Instant::now() >= deadline {
            return judge;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// What a run would be, checked.
struct Plan {
    model: BenchModel,
    judge: Option<BenchModel>,
    tasks: Vec<Task>,
    pricing: Pricing,
}

fn plan(core: &BridgeCore, task_ids: &[String], harness: &str, model: &str, judge: Option<&BenchModel>) -> Result<Plan, BridgeError> {
    if task_ids.is_empty() {
        return refuse("Choose at least one chat to benchmark.");
    }
    let distinct: BTreeSet<&String> = task_ids.iter().collect();
    if distinct.len() > wire::MAX_BENCH_TASKS {
        return refuse(format!("A benchmark takes at most {} chats.", wire::MAX_BENCH_TASKS));
    }
    if model.trim().is_empty() {
        return refuse("Choose a model to benchmark.");
    }
    if !ISOLATED.contains(&harness) {
        return refuse(format!("{harness} cannot run isolated from your files, so Bridge cannot benchmark it."));
    }
    let harnesses = core.bench.harnesses(core);
    let descriptors = harnesses.descriptors();
    let require = |harness: &str| match descriptors.iter().find(|descriptor| descriptor.id == harness) {
        Some(descriptor) if descriptor.available => Ok(()),
        Some(descriptor) => refuse(descriptor.unavailable_reason.clone().unwrap_or_else(|| format!("{} is not available.", descriptor.label))),
        None => refuse(format!("{harness} is not available.")),
    };
    require(harness)?;
    let model = BenchModel { harness: harness.to_owned(), model: model.trim().to_owned() };
    // OpenCode lists exactly what its signed-in providers offer.
    let offered = descriptors.iter().find(|descriptor| descriptor.id == "opencode" && descriptor.id == harness).map_or(&[][..], |descriptor| &descriptor.models);
    if !offered.is_empty() && offered.iter().all(|option| option.id != model.model) {
        return refuse(format!("No provider signed in to OpenCode offers {}.", model.model));
    }
    let judge = match judge {
        Some(judge) => {
            if !ISOLATED.contains(&judge.harness.as_str()) {
                return refuse(format!("{} cannot review results.", judge.harness));
            }
            require(&judge.harness)?;
            if !models::independent(judge, &model) {
                return refuse("The reviewer has to be a model of another family.");
            }
            Some(judge.clone())
        }
        None => choose_judge(&*harnesses, &model),
    };
    let (tasks, pricing) = core.with_read(|db| Ok::<_, BridgeError>((store::require_tasks(db, task_ids)?, Pricing::load_list_prices(db)?)))?;
    models::require_price(&pricing, &model)?;
    Ok(Plan { model, judge, tasks, pricing })
}

pub fn estimate(core: &Arc<BridgeCore>, params: &wire::BenchEstimateParams) -> Result<wire::BenchEstimate, BridgeError> {
    let plan = plan(core, &params.task_ids, &params.harness, &params.model, None)?;
    Ok(models::estimate(&plan.tasks, &plan.model, plan.judge, &plan.pricing))
}

/// Check everything, then start the run in the background.
pub fn start(core: &Arc<BridgeCore>, params: &wire::StartBenchParams) -> Result<wire::BenchRun, BridgeError> {
    if params.budget_cents == 0 {
        return refuse("Set a budget above zero.");
    }
    let searches = core.with_read(crate::app_preferences::read)?.values.bench_proof == Some(true);
    let mut tiers = params.tiers.clone().unwrap_or_else(|| BenchTier::ALL.iter().copied().filter(|tier| *tier != BenchTier::Proof || searches).collect());
    tiers.sort_unstable();
    tiers.dedup();
    if tiers.is_empty() {
        return refuse("Choose at least one way to grade.");
    }
    if tiers.contains(&BenchTier::Proof) && !searches {
        return refuse("The search for a counterexample is experimental. Turn it on in Settings first.");
    }
    let plan = plan(core, &params.task_ids, &params.harness, &params.model, params.judge.as_ref())?;
    if crate::disk_space::volume(&std::env::temp_dir()).is_some_and(|volume| volume.free_bytes < MIN_FREE_BYTES) {
        return refuse("A benchmark needs at least 5 GB of free disk space.");
    }
    let starts: Vec<(String, String)> = plan.tasks.iter().map(|task| (task.id.clone(), task.start_commit.clone())).collect();
    let task_set_key = report::task_set_key(&starts, grade::GRADER_VERSION);
    let run = store::NewRun {
        id: uuid::Uuid::now_v7().to_string(),
        model: plan.model.clone(),
        effort: params.effort.clone().filter(|effort| !effort.trim().is_empty()),
        judge: plan.judge.clone(),
        comparison_key: report::comparison_key(&task_set_key, plan.judge.as_ref(), &tiers),
        task_set_key,
        tiers,
        grader_version: grade::GRADER_VERSION,
        budget_cents: params.budget_cents,
        task_ids: plan.tasks.iter().map(|task| task.id.clone()).collect(),
    };
    let cancel = CancelToken::new();
    {
        let mut running = core.bench.running();
        store::insert_run(&lock_db(core), &run, &Utc::now().to_rfc3339())?;
        *running = Some((run.id.clone(), cancel.clone()));
    }
    let id = run.id.clone();
    let harnesses = core.bench.harnesses(core);
    let background = core.clone();
    let thread = std::thread::Builder::new()
        .name("bench-run".into())
        .spawn(move || Driver { core: &background, run: &run, pricing: &plan.pricing, harnesses: &*harnesses, cancel: &cancel, spent: Cell::new(0) }.drive(&plan.tasks));
    if let Err(error) = thread {
        *core.bench.running() = None;
        store::finish_run(&lock_db(core), &id, BenchRunStatus::Failed, Some("Bridge could not start the run."), &Utc::now().to_rfc3339())?;
        return Err(error.into());
    }
    Ok(core.with_read(|db| store::run(db, &id))?.run)
}

/// Stop a run. The task in flight stops within seconds; what is graded stays.
pub fn cancel(core: &Arc<BridgeCore>, run_id: &str) -> Result<wire::BenchRun, BridgeError> {
    let live = core.bench.running().as_ref().filter(|(id, _)| id == run_id).map(|(_, token)| token.cancel()).is_some();
    if !live {
        // Nothing here drives it, so nothing else will end it.
        store::finish_run(&lock_db(core), run_id, BenchRunStatus::Cancelled, None, &Utc::now().to_rfc3339())?;
    }
    Ok(core.with_read(|db| store::run(db, run_id))?.run)
}

pub fn run(core: &Arc<BridgeCore>, run_id: &str) -> Result<wire::BenchRunDetail, BridgeError> {
    core.with_read(|db| store::run(db, run_id))
}

pub fn result(core: &Arc<BridgeCore>, params: &wire::BenchResultParams) -> Result<wire::BenchResultDetail, BridgeError> {
    core.with_read(|db| store::result_detail(db, &params.run_id, &params.task_id))
}

pub fn runs(core: &Arc<BridgeCore>, params: &wire::ListBenchRunsParams) -> Result<wire::BenchRunList, BridgeError> {
    let workspaces = params.workspace_id.as_deref().map(|id| project_workspaces(core, id)).transpose()?;
    Ok(wire::BenchRunList { runs: core.with_read(|db| store::runs(db, workspaces.as_deref()))? })
}

/// One run, on its own thread.
struct Driver<'a> {
    core: &'a Arc<BridgeCore>,
    run: &'a store::NewRun,
    pricing: &'a Pricing,
    harnesses: &'a dyn Harnesses,
    cancel: &'a CancelToken,
    /// Micro-USD so far.
    spent: Cell<i64>,
}

impl Driver<'_> {
    fn drive(self, tasks: &[Task]) {
        let mut status = BenchRunStatus::Completed;
        for task in tasks {
            if self.cancel.is_cancelled() {
                status = BenchRunStatus::Cancelled;
                break;
            }
            if self.over_budget() {
                status = BenchRunStatus::BudgetReached;
                break;
            }
            let ended = catch_unwind(AssertUnwindSafe(|| self.task(task))).unwrap_or_else(|_| {
                eprintln!("[bench] replaying {} panicked", task.id);
                let failed = Finished { verdict: Some(BenchVerdict::InfraError), error: Some("Bridge failed while replaying this chat.".into()), ..Default::default() };
                (failed, None)
            });
            if self.core.is_retired() {
                return;
            }
            let (done, stop) = ended;
            if let Err(error) = store::finish_result(&lock_db(self.core), &self.run.id, &task.id, &done) {
                eprintln!("[bench] could not save a result: {error}");
            }
            let phase = if matches!(done.verdict, Some(BenchVerdict::Resolved | BenchVerdict::Unresolved | BenchVerdict::Counterexample)) { BenchPhase::Done } else { BenchPhase::Failed };
            self.publish(Some(&task.id), phase, done.verdict, done.tier);
            if let Some(stop) = stop {
                status = stop;
                break;
            }
        }
        if self.core.is_retired() {
            return;
        }
        let finished = store::finish_run(&lock_db(self.core), &self.run.id, status, None, &Utc::now().to_rfc3339());
        if let Err(error) = finished {
            eprintln!("[bench] could not end the run: {error}");
        }
        {
            let mut running = self.core.bench.running();
            if running.as_ref().is_some_and(|(id, _)| *id == self.run.id) {
                *running = None;
            }
        }
        self.publish(None, BenchPhase::Done, None, None);
    }

    fn over_budget(&self) -> bool {
        self.spent.get() >= i64::from(self.run.budget_cents) * MICROUSD_PER_CENT
    }

    fn publish(&self, task_id: Option<&str>, phase: BenchPhase, verdict: Option<BenchVerdict>, tier: Option<BenchTier>) {
        let progress = wire::BenchProgress { run_id: self.run.id.clone(), task_id: task_id.map(str::to_owned), phase, verdict, tier };
        self.core.events.publish(CoreEvent::BenchProgress { progress });
    }

    fn enter(&self, task: &Task, phase: BenchPhase) {
        if let Err(error) = store::set_phase(&lock_db(self.core), &self.run.id, &task.id, phase) {
            eprintln!("[bench] could not save progress: {error}");
        }
        self.publish(Some(&task.id), phase, None, None);
    }

    /// Replay and grade one task. Also says how the run ends, when this task
    /// ended it.
    fn task(&self, task: &Task) -> (Finished, Option<BenchRunStatus>) {
        let mut done = Finished::default();
        match self.replay_and_grade(task, &mut done) {
            Ok(()) => (done, None),
            Err(Stop::Cancelled) => {
                done.error = Some("Cancelled.".into());
                (done, Some(BenchRunStatus::Cancelled))
            }
            Err(Stop::Budget) => {
                done.error = Some("The budget ran out during this chat.".into());
                (done, Some(BenchRunStatus::BudgetReached))
            }
            Err(Stop::Failed(reason) | Stop::Limit(reason)) => {
                done.verdict = Some(BenchVerdict::InfraError);
                done.error = Some(reason);
                (done, None)
            }
        }
    }

    fn replay_and_grade(&self, task: &Task, done: &mut Finished) -> Result<(), Stop> {
        let failed = |error: BridgeError| {
            eprintln!("[bench] {}: {error}", task.id);
            Stop::Failed(format!("The chat could not be replayed: {error}"))
        };
        self.enter(task, BenchPhase::Preparing);
        let source = Path::new(&task.repository);
        let accepted = replay::accepted_change(task, MAX_ACCEPTED_BYTES)
            .map_err(failed)?
            .ok_or_else(|| Stop::Failed("The accepted change is too large to grade.".into()))?;
        store::save_reference_patch(&lock_db(self.core), &task.id, &accepted.patch).map_err(failed)?;
        let hidden = self.hidden(source).map_err(failed)?;
        let root = replay::copies_root(&self.core.database_path);
        let spend = |change: i64| {
            self.spent.set(self.spent.get() + change);
            if let Err(error) = store::add_spend(&lock_db(self.core), &self.run.id, &task.id, change) {
                eprintln!("[bench] could not save spend: {error}");
            }
            self.over_budget()
        };
        let gate = Gate { cancel: self.cancel, pricing: self.pricing, spend: &spend };

        let copy = replay::Copy::create(&root, source, &task.start_commit, None, &hidden).map_err(failed)?;
        if copy.needs_install() {
            copy.install(true, self.cancel);
        }
        let folder = copy.private_dir("person").map_err(failed)?;
        self.enter(task, BenchPhase::Replaying);
        let start = ReplayStart {
            model: &self.run.model,
            effort: self.run.effort.as_deref(),
            cwd: &copy.repository,
            sandbox: &copy.sandbox,
            instructions: replay::REPLAY_INSTRUCTIONS,
        };
        let advisor = self.run.judge.as_ref().map(|judge| (judge, folder.as_path()));
        let began = Instant::now();
        let (replayed, outcome) = replay::converse(self.harnesses, &start, &task.messages, advisor, &gate);
        done.wall_ms = began.elapsed().as_millis() as u64;
        done.corrective_turns = replayed.corrective_turns;
        done.outside_lookups = replayed.agent.lookups;
        done.tokens_in = replayed.agent.spend.tokens_in;
        done.tokens_out = replayed.agent.spend.tokens_out;
        done.transcript = replayed.agent.transcript;
        done.error = replayed.cut_short;
        outcome?;
        let change = copy.change().map_err(failed)?;
        // The grader works on its own copy; this one held only the agent's.
        drop(copy);
        done.replay_patch.clone_from(&change.patch);

        self.enter(task, BenchPhase::Grading);
        let copy = replay::Copy::create(&root, source, &task.start_commit, Some(&task.reference_commit), &hidden).map_err(failed)?;
        let grading = grade::Grading { harnesses: self.harnesses, judge: self.run.judge.as_ref(), tiers: &self.run.tiers, gate: &gate };
        let graded = grade::grade(&copy, task, &accepted, &change, &grading)?;
        (done.verdict, done.tier, done.tiers, done.evidence) = (graded.verdict, graded.tier, graded.tiers, graded.evidence);
        (done.repository_head, done.dirty_digest) = (graded.repository_head, graded.dirty_digest);
        done.error = graded.error.or(done.error.take());
        Ok(())
    }

    /// Every place on this machine the finished work could be read from.
    fn hidden(&self, source: &Path) -> Result<Vec<PathBuf>, BridgeError> {
        let checkouts = self.core.with_read(|db| {
            let mut statement = db.prepare_cached("SELECT path FROM projects UNION SELECT path FROM workspaces")?;
            let paths = statement.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            Ok::<_, BridgeError>(paths.into_iter().filter(|path| !path.is_empty()).map(PathBuf::from).collect::<Vec<_>>())
        })?;
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        replay::hidden_paths(source, &checkouts, &home)
    }
}

#[cfg(test)]
#[path = "runner_tests.rs"]
mod tests;
