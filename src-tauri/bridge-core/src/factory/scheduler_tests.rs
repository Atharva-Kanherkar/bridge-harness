//! The issue's acceptance 1 and 2 end to end: a simulated builder over real
//! SQLite and real git.

use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::Condvar;
use std::time::Duration as StdDuration;

use bridge_protocol::messages::{FactoryScopeKind, FactoryVerificationRequested};

use super::*;
use crate::factory::integrator::tests::{repo, run_git, sha_of, squash_merge, LocalSandboxes, Repo};
use crate::factory::machine::RunCommand;
use crate::factory::routing::tests::{catalog, configured};
use crate::factory::store::scheduling_tests::building;
use crate::factory::store::tests::{at, person, solo};
use crate::factory::store::{apply_command, get_run, get_task, list_decisions, list_tasks, record_pull_request, set_scope_limits, task_log, transition_task, ScopeLimits};
use crate::factory::{drain_outbox, routing};

/// Builds by committing `<key>.txt` on the task's branch, started from the
/// branch the task was dispatched on, in its own clone. Roots wait (up to
/// ten seconds) until two builds are in flight, so a scheduler that built
/// them one at a time fails instead of passing.
struct GitBuilder {
    bare: PathBuf,
    home: PathBuf,
    root: tempfile::TempDir,
    in_flight: Mutex<usize>,
    changed: Condvar,
    most_in_flight: AtomicUsize,
    builds: AtomicUsize,
    /// `(key, stage, model)` of every permitted turn.
    turns: Mutex<Vec<(String, FactoryWorkStage, String)>>,
    /// Keys whose build fails.
    failing: Vec<&'static str>,
}

impl GitBuilder {
    fn new(repo: &Repo, failing: Vec<&'static str>) -> Self {
        Self {
            bare: repo.bare.clone(),
            home: repo.home.clone(),
            root: tempfile::tempdir().unwrap(),
            in_flight: Mutex::new(0),
            changed: Condvar::new(),
            most_in_flight: AtomicUsize::new(0),
            builds: AtomicUsize::new(0),
            turns: Mutex::new(Vec::new()),
            failing,
        }
    }

    fn enter(&self, root: bool) {
        let mut in_flight = self.in_flight.lock().unwrap();
        *in_flight += 1;
        self.most_in_flight.fetch_max(*in_flight, Ordering::SeqCst);
        self.changed.notify_all();
        if root {
            let _waited = self.changed.wait_timeout_while(in_flight, StdDuration::from_secs(10), |count| *count < 2).unwrap();
        }
    }

    fn leave(&self) {
        *self.in_flight.lock().unwrap() -= 1;
        self.changed.notify_all();
    }

    fn push(&self, task: &FactoryTask) -> (String, String) {
        let n = self.builds.fetch_add(1, Ordering::SeqCst);
        let dir = self.root.path().join(format!("{}-{n}", task.key));
        let parent = self.root.path();
        run_git(parent, &self.home, &["clone", "-q", self.bare.to_str().unwrap(), dir.to_str().unwrap()]);
        let branch = task.branch.as_deref().unwrap();
        let from = format!("origin/{}", task.stack_base_branch.as_deref().unwrap());
        run_git(&dir, &self.home, &["checkout", "-q", "-B", branch, &from]);
        std::fs::write(dir.join(format!("{}.txt", task.key)), format!("{}\n", task.key)).unwrap();
        run_git(&dir, &self.home, &["add", "."]);
        run_git(&dir, &self.home, &["commit", "-qm", &format!("Build {}", task.key)]);
        run_git(&dir, &self.home, &["push", "-q", "origin", &format!("{branch}:{branch}")]);
        (sha_of(&dir, &self.home, "HEAD"), sha_of(&dir, &self.home, &from))
    }
}

impl TaskBuilder for GitBuilder {
    fn build(&self, job: &BuildJob, lane: &Lane) -> Built {
        let task = &job.task;
        let permit = match lane.begin_turn(FactoryWorkStage::Build) {
            Ok(permit) => permit,
            Err(error) => return Built::Stopped { reason: error.to_string() },
        };
        self.turns.lock().unwrap().push((task.key.clone(), permit.stage, permit.model.clone()));
        self.enter(task.depends_on.is_empty());
        let built = if self.failing.contains(&task.key.as_str()) {
            Built::Failed { reason: "the tests do not pass".into() }
        } else {
            let (head_sha, base_sha) = self.push(task);
            lane.log(&format!("Wrote {}.txt", task.key));
            Built::Pushed { head_sha, base_sha }
        };
        self.leave();
        let usage = TurnUsage { input_tokens: 100, output_tokens: 50, runtime_ms: 10, ..TurnUsage::default() };
        lane.finish_turn(&permit, &usage).unwrap();
        built
    }
}

struct World {
    repo: Repo,
    db: Arc<Mutex<Connection>>,
    seconds: Arc<AtomicI64>,
    builder: Arc<GitBuilder>,
    scheduler: Scheduler,
    run: FactoryRun,
}

impl World {
    fn new(tasks: &[(&str, &[&str])], failing: Vec<&'static str>) -> Self {
        let repo = repo();
        let db = configured();
        crate::usage_pricing::set_price_override(&db, "standard-model", 1_000_000, 4_000_000, None, None).unwrap();
        let (run, _) = building(&db, tasks);
        let db = Arc::new(Mutex::new(db));
        let seconds = Arc::new(AtomicI64::new(10));
        let builder = Arc::new(GitBuilder::new(&repo, failing));
        let clock = {
            let seconds = seconds.clone();
            Arc::new(move || at(seconds.load(Ordering::SeqCst)))
        };
        let scheduler = Scheduler::new(SchedulerParts {
            db: db.clone(),
            clock,
            scope: solo(),
            worker: "worker-1".into(),
            descriptors: catalog(),
            builder: builder.clone(),
            sandboxes: Arc::new(LocalSandboxes::new(&repo)),
            resolver: None,
        });
        Self { repo, db, seconds, builder, scheduler, run }
    }

    /// Run one tick at the next second and wait for its lanes.
    fn tick(&self) -> TickReport {
        self.seconds.fetch_add(1, Ordering::SeqCst);
        let report = self.scheduler.tick().unwrap();
        self.scheduler.wait_idle();
        report
    }

    fn now(&self) -> DateTime<Utc> {
        at(self.seconds.fetch_add(1, Ordering::SeqCst) + 1)
    }

    fn db(&self) -> MutexGuard<'_, Connection> {
        self.db.connection()
    }

    fn task(&self, key: &str) -> FactoryTask {
        list_tasks(&self.db(), &solo(), &self.run.id).unwrap().into_iter().find(|task| task.key == key).unwrap()
    }

    /// A person (standing in for P4's verifier) passes verification and the
    /// pull request opens.
    fn verify(&self, key: &str, number: u64) {
        let task = self.task(key);
        let now = self.now();
        crate::factory::store::verification_tests::attest_head(&self.db(), &task.id);
        transition_task(&self.db(), &solo(), &task.id, TaskState::PrOpen, &person(), now).unwrap();
        let url = format!("https://github.com/acme/app/pull/{number}");
        record_pull_request(&self.db(), &solo(), &task.id, number, &url, &person(), now).unwrap();
    }

    fn remote(&self, rev: &str) -> String {
        sha_of(&self.repo.bare, &self.repo.home, rev)
    }
}

/// Acceptance 1: the roots of a, b, c(a) build at once, then c stacks on
/// a's verified head. Returns the world and a, b, c as they then stand.
fn stacked() -> (World, FactoryTask, FactoryTask, FactoryTask) {
    let world = World::new(&[("a", &[]), ("b", &[]), ("c", &["a"])], Vec::new());
    let first = world.tick();
    let (a, b) = (world.task("a"), world.task("b"));
    assert_eq!(first.dispatched, [a.id.clone(), b.id.clone()]);
    assert_eq!(first.lanes_started, first.dispatched);
    assert_eq!(world.task("c").state, TaskState::Pending, "a is not verified yet");
    assert!(world.tick().dispatched.is_empty(), "nothing new until a parent is verified");
    world.verify("a", 11);
    world.verify("b", 13);
    let second = world.tick();
    let c = world.task("c");
    assert_eq!(second.dispatched, std::slice::from_ref(&c.id));
    (world, a, b, c)
}

#[test]
fn a_three_task_dag_builds_its_roots_at_once_then_stacks_the_child_on_the_verified_parent() {
    let (world, a, b, c) = stacked();
    assert_eq!(world.builder.most_in_flight.load(Ordering::SeqCst), 2, "the two independent tasks were in flight together");
    assert!(world.scheduler.live_lanes().is_empty());
    for task in [&a, &b] {
        assert_eq!(task.state, TaskState::Verifying);
        assert_eq!(task.head_sha.as_deref().map(|head| world.remote(head)), task.head_sha.clone(), "pushed");
    }
    assert_ne!(a.lane_id, b.lane_id);
    assert_eq!(c.stacked_on.as_deref(), Some("a"));
    assert_eq!((c.stack_base_branch.as_ref(), c.pr_base_branch.as_ref()), (a.branch.as_ref(), a.branch.as_ref()));
    assert_eq!(c.state, TaskState::Verifying);
    assert_eq!(c.base_sha, a.head_sha, "built on a's verified head");
    assert_eq!(world.remote(&format!("{}^", c.head_sha.clone().unwrap())), a.head_sha.clone().unwrap());

    // Every build turn ran on the implementer profile, through the gate.
    let implementer = routing::route(&world.db(), &catalog(), FactoryWorkStage::Build).unwrap().profile.model;
    let turns = world.builder.turns.lock().unwrap().clone();
    assert_eq!(turns.len(), 3);
    assert!(turns.iter().all(|(_, stage, model)| *stage == FactoryWorkStage::Build && *model == implementer), "{turns:?}");
    let run = get_run(&world.db(), &solo(), &world.run.id).unwrap().unwrap();
    assert_eq!((run.spent_input_tokens, run.spent_output_tokens), (300, 150));
}

#[test]
fn when_the_parent_merges_the_child_is_retargeted_rebased_and_verified_again() {
    let (world, a, _, c) = stacked();
    world.verify("c", 12);
    let squash = squash_merge(&world.repo, a.branch.as_deref().unwrap());
    transition_task(&world.db(), &solo(), &a.id, TaskState::Merged, &person(), world.now()).unwrap();
    let marked = world.task("c");
    assert_eq!((marked.integration_state, marked.pr_base_branch.as_deref()), (FactoryIntegrationState::Pending, Some("main")));

    let third = world.tick();
    let rebased = world.task("c");
    let Some((task_id, Outcome::Integrated { head_sha, base_sha, attempts: 0 })) = third.integrated.first() else { panic!("{third:?}") };
    assert_eq!((task_id, base_sha), (&c.id, &squash));
    assert_eq!(rebased.state, TaskState::Verifying);
    assert_eq!(rebased.head_sha.as_ref(), Some(head_sha));
    assert_eq!(world.remote(&format!("{head_sha}^")), squash, "c's one commit now sits on the squash");
    assert_eq!(world.remote(&format!("refs/heads/{}", c.branch.clone().unwrap())), *head_sha);
    assert!(third.dispatched.is_empty() && third.lanes_started.is_empty());

    let effects = crate::factory::tests::Recorder::default();
    let db = world.db.clone();
    let connection = || db.connection();
    drain_outbox(&connection, &effects, "outbox", &|| at(100)).unwrap();
    let requested = FactoryVerificationRequested { run_id: world.run.id.clone(), task_id: c.id.clone(), head_sha: head_sha.clone() };
    assert_eq!(*effects.verifications.borrow(), [requested]);
    assert_eq!(*effects.retargets.borrow(), [("acme/app".to_owned(), 12, "main".to_owned())]);
}

#[test]
fn a_budget_stop_leaves_the_task_running_and_a_resumed_run_builds_it_again() {
    let world = World::new(&[("a", &[])], Vec::new());
    let none = ScopeLimits { budget_tokens: Some(0), ..ScopeLimits::default() };
    set_scope_limits(&world.db(), &solo(), FactoryScopeKind::Team, &solo().owner_id, &none, &person(), world.now()).unwrap();

    let stopped = world.tick();
    let a = world.task("a");
    assert_eq!(stopped.lanes_started, std::slice::from_ref(&a.id));
    assert_eq!(a.state, TaskState::Running, "a stop is not a failure");
    let run = get_run(&world.db(), &solo(), &world.run.id).unwrap().unwrap();
    assert_eq!(run.overlay, FactoryRunOverlay::Paused);
    let cards = list_decisions(&world.db(), &solo(), &world.run.id).unwrap();
    assert_eq!(cards.iter().filter(|card| card.kind == budget::CARD_BUDGET_EXCEEDED).count(), 1);
    let log: Vec<String> = task_log(&world.db(), &solo(), &a.id, 0, 50).unwrap().into_iter().map(|line| line.text).collect();
    assert!(log.iter().any(|line| line.starts_with("The build stopped")), "{log:?}");
    assert_eq!(world.builder.builds.load(Ordering::SeqCst), 0, "no model turn, no push");

    // Paused: a tick leaves it alone.
    assert_eq!(world.tick(), TickReport::default());

    // Raise the limit and resume: the next tick picks the running task up.
    set_scope_limits(&world.db(), &solo(), FactoryScopeKind::Team, &solo().owner_id, &ScopeLimits::default(), &person(), world.now()).unwrap();
    apply_command(&world.db(), &solo(), &world.run.id, &person(), &RunCommand::Resume, world.now()).unwrap();
    let resumed = world.tick();
    assert!(resumed.dispatched.is_empty());
    assert_eq!(resumed.lanes_started, std::slice::from_ref(&a.id));
    assert_eq!(world.task("a").state, TaskState::Verifying);
}

#[test]
fn a_failed_build_fails_its_task_and_leaves_its_dependents_waiting() {
    let world = World::new(&[("a", &[]), ("b", &["a"])], vec!["a"]);
    world.tick();
    let a = world.task("a");
    assert_eq!(a.state, TaskState::Failed);
    let log: Vec<String> = task_log(&world.db(), &solo(), &a.id, 0, 50).unwrap().into_iter().map(|line| line.text).collect();
    assert_eq!(log.first().map(String::as_str), Some(format!("Building a on {}.", a.branch.clone().unwrap()).as_str()));
    assert!(log.iter().any(|line| line == "The build failed: the tests do not pass"), "{log:?}");
    assert_eq!(world.task("b").state, TaskState::Pending, "a failed task may be retried, so b waits");
    assert_eq!(get_task(&world.db(), &solo(), &a.id).unwrap().unwrap().head_sha, None);
}

#[test]
fn another_workers_live_lease_keeps_this_scheduler_off_the_run() {
    let world = World::new(&[("a", &[])], Vec::new());
    store::acquire_run_lease(&world.db(), &solo(), &world.run.id, "worker-2", at(10), Duration::seconds(600)).unwrap();
    assert_eq!(world.tick(), TickReport::default());
    assert_eq!(world.task("a").state, TaskState::Ready, "approved, never dispatched");
    // Its lease runs out: this scheduler takes over.
    world.seconds.store(700, Ordering::SeqCst);
    assert_eq!(world.tick().dispatched, [world.task("a").id]);
}
