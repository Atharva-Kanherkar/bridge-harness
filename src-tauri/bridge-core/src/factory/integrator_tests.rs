use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::*;
use crate::factory::dag::tests::{task as plain, verified};
use crate::factory::egress::EgressPolicy;
use crate::factory::git_tokens::TaskBranch;
use crate::factory::routing::tests::{catalog, configured};
use crate::factory::sandbox::{LocalWorktreeSandboxProvider, ScopedSecretGrant, TaskSpec};
use crate::factory::machine::{AutonomyTier, RunCommand, RunStage};
use crate::factory::store::tests::{agent, at, blueprint_reply, person, solo};
use crate::factory::store::{
    apply_command, approve_blueprint, create_initiative, get_task, list_audit_events, list_decisions, list_outbox, list_tasks,
    record_blueprint, record_head, record_pull_request, schedule, start_run, task_log, transition_task, StartRun,
};
use crate::factory::test_git::{git, seed_repo};
use crate::usage_pricing::Pricing;

// ---------------------------------------------------------------------------
// Planning

fn on(key: &str, state: TaskState, parent: Option<&str>, base: Option<&str>) -> FactoryTask {
    let mut task = plain(key, state, &[]);
    task.stacked_on = parent.map(str::to_owned);
    task.pr_base_branch = Some(parent.map_or_else(|| "main".to_owned(), |parent| format!("factory/run-1/{parent}")));
    task.base_sha = base.map(str::to_owned);
    task
}

#[test]
fn a_merge_retargets_only_live_tasks_stacked_on_the_parent() {
    let parent = verified("a", &[]);
    let tasks = [
        parent.clone(),
        on("running", TaskState::Running, Some("a"), None),
        on("verifying", TaskState::Verifying, Some("a"), Some("x")),
        on("open", TaskState::PrOpen, Some("a"), Some("x")),
        on("failed", TaskState::Failed, Some("a"), Some("x")),
        on("other", TaskState::PrOpen, Some("b"), Some("x")),
        on("root", TaskState::PrOpen, None, Some("x")),
    ];
    let marks = on_merged(&parent, &tasks, "trunk");
    let expected: Vec<Mark> =
        ["running", "verifying", "open"].iter().map(|key| Mark::Retarget { task_id: format!("id-{key}"), base: "trunk".into() }).collect();
    assert_eq!(marks, expected);
}

#[test]
fn a_moved_branch_marks_live_tasks_on_it_in_the_same_repository() {
    let mut elsewhere = on("elsewhere", TaskState::PrOpen, None, Some("old"));
    elsewhere.repo_id = Some("acme/api".into());
    let tasks = [
        on("moved", TaskState::PrOpen, None, Some("old")),
        on("current", TaskState::PrOpen, None, Some("new")),
        on("unrecorded", TaskState::Running, None, None),
        on("stacked", TaskState::Verifying, Some("a"), Some("old")),
        on("merged", TaskState::Merged, None, Some("old")),
        elsewhere,
    ];
    let marks = on_branch_advanced(None, "main", "new", &tasks);
    assert_eq!(marks, [Mark::Pending { task_id: "id-moved".into() }]);
    assert_eq!(on_branch_advanced(Some("acme/api"), "main", "new", &tasks), [Mark::Pending { task_id: "id-elsewhere".into() }]);
    assert_eq!(on_branch_advanced(None, "factory/run-1/a", "new", &tasks), [Mark::Pending { task_id: "id-stacked".into() }]);
}

// ---------------------------------------------------------------------------
// A real repository

pub(crate) fn sha_of(dir: &Path, home: &Path, rev: &str) -> String {
    let output = git(dir, home, &["rev-parse", rev]);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

pub(crate) fn run_git(dir: &Path, home: &Path, args: &[&str]) {
    let output = git(dir, home, args);
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

/// Commit `content` to `file` on `branch` (made from `from`), push it, and
/// leave the clone on `main`. Returns the new head.
pub(crate) fn commit_on(repo: &Repo, branch: &str, from: &str, file: &str, content: &str) -> String {
    run_git(&repo.clone, &repo.home, &["checkout", "-q", "-B", branch, from]);
    std::fs::write(repo.clone.join(file), content).unwrap();
    run_git(&repo.clone, &repo.home, &["add", "."]);
    run_git(&repo.clone, &repo.home, &["commit", "-qm", &format!("{branch}: {file}")]);
    run_git(&repo.clone, &repo.home, &["push", "-q", "-f", "origin", &format!("{branch}:{branch}")]);
    let head = sha_of(&repo.clone, &repo.home, "HEAD");
    run_git(&repo.clone, &repo.home, &["checkout", "-q", "main"]);
    head
}

/// Squash-merge `branch` into `main` upstream, as GitHub's squash button
/// does. Returns the new `main`.
pub(crate) fn squash_merge(repo: &Repo, branch: &str) -> String {
    run_git(&repo.clone, &repo.home, &["fetch", "-q", "origin"]);
    run_git(&repo.clone, &repo.home, &["checkout", "-q", "main"]);
    run_git(&repo.clone, &repo.home, &["reset", "-q", "--hard", "origin/main"]);
    run_git(&repo.clone, &repo.home, &["merge", "-q", "--squash", &format!("origin/{branch}")]);
    run_git(&repo.clone, &repo.home, &["commit", "-qm", &format!("Squash {branch}")]);
    run_git(&repo.clone, &repo.home, &["push", "-q", "origin", "main"]);
    sha_of(&repo.clone, &repo.home, "HEAD")
}

pub(crate) struct Repo {
    pub(crate) _dir: tempfile::TempDir,
    pub(crate) home: PathBuf,
    pub(crate) bare: PathBuf,
    pub(crate) clone: PathBuf,
}

pub(crate) fn repo() -> Repo {
    let dir = tempfile::tempdir().unwrap();
    let (_, home, bare) = seed_repo(dir.path());
    let clone = dir.path().join("clone");
    run_git(dir.path(), &home, &["clone", "-q", bare.to_str().unwrap(), clone.to_str().unwrap()]);
    Repo { _dir: dir, home, bare, clone }
}

type Hook = Box<dyn FnOnce() + Send>;

/// Sandboxes are local worktrees of the clone, fetched fresh first.
pub(crate) struct LocalSandboxes {
    pub(crate) provider: Arc<LocalWorktreeSandboxProvider>,
    clone: PathBuf,
    home: PathBuf,
    /// Runs right after the sandbox opens: a race to simulate.
    after_open: Mutex<Option<Hook>>,
    pub(crate) opened: Mutex<Vec<String>>,
}

impl LocalSandboxes {
    pub(crate) fn new(repo: &Repo) -> Self {
        let root = repo._dir.path().join("sandboxes");
        Self {
            provider: Arc::new(LocalWorktreeSandboxProvider::new(root)),
            clone: repo.clone.clone(),
            home: repo.home.clone(),
            after_open: Mutex::new(None),
            opened: Mutex::new(Vec::new()),
        }
    }
}

impl IntegrationSandboxes for LocalSandboxes {
    fn open(&self, run: &FactoryRun, task: &FactoryTask) -> Result<OpenedSandbox, SandboxError> {
        run_git(&self.clone, &self.home, &["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
        let branch = task.branch.clone().unwrap();
        let repo = RepoSlug::parse("acme/app").unwrap();
        let spec = TaskSpec {
            owner_id: run.owner_id.clone(),
            org_id: run.org_id.clone(),
            run_id: run.id.clone(),
            task_id: task.id.clone(),
            repo: repo.clone(),
            base_ref: format!("origin/{branch}"),
            branch: TaskBranch::new(&branch).unwrap(),
            snapshot: None,
            local_repo: Some(self.clone.clone()),
        };
        let handle = self.provider.prepare(&spec, &EgressPolicy::parse(&[], &[]).unwrap(), &ScopedSecretGrant::default())?;
        self.opened.lock().unwrap().push(handle.id.clone());
        if let Some(hook) = self.after_open.lock().unwrap().take() {
            hook();
        }
        Ok(OpenedSandbox { provider: self.provider.clone(), handle, repo })
    }
}

/// Resolves by writing `content` to every conflicted file from attempt
/// `from` on; earlier attempts give up. Each attempt "uses" 100 tokens.
struct WriteResolution {
    from: u32,
    content: &'static str,
    seen: Mutex<Vec<(u32, Vec<String>, String)>>,
}

impl ConflictResolver for WriteResolution {
    fn resolve(&self, request: &ConflictRequest<'_>, shell: &Shell<'_>) -> Result<TurnUsage, (String, TurnUsage)> {
        self.seen.lock().unwrap().push((request.attempt, request.files.to_vec(), request.permit.model.clone()));
        let usage = TurnUsage { input_tokens: 80, output_tokens: 20, runtime_ms: 5, ..TurnUsage::default() };
        if request.attempt < self.from {
            return Err(("not this time".into(), usage));
        }
        for file in request.files {
            let output = shell.run(&["sh", "-c", &format!("printf '%s' '{}' > '{file}'", self.content)]).unwrap();
            assert_eq!(output.exit_code, Some(0), "{output:?}");
        }
        Ok(usage)
    }
}

fn priced(db: &Connection) -> Pricing {
    crate::usage_pricing::set_price_override(db, "standard-model", 1_000_000, 4_000_000, None, None).unwrap();
    Pricing::load(db).unwrap()
}

/// A run building `a` then `c` stacked on it, both with open pull requests
/// on real branches. `budget_tokens` caps the run.
struct Stack {
    repo: Repo,
    db: Connection,
    run: FactoryRun,
    a: FactoryTask,
    c: FactoryTask,
    main: String,
}

fn stack(budget_tokens: Option<i64>, c_file: (&str, &str)) -> Stack {
    let repo = repo();
    let db = configured();
    let initiative = create_initiative(&db, &solo(), &person(), "I", "G", None, at(0)).unwrap();
    let request = StartRun { initiative_id: initiative.id, autonomy_tier: Some(AutonomyTier::L2), budget_tokens, ..Default::default() };
    let run = start_run(&db, &solo(), &person(), &request, &[], at(1)).unwrap();
    let revision = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[]), ("c", &["a"])]), at(1)).unwrap();
    approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(1)).unwrap();
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Advance { to: RunStage::Build }, at(1)).unwrap();
    let main = sha_of(&repo.clone, &repo.home, "origin/main");

    let a = schedule(&db, &solo(), &run.id, &agent(), at(2)).unwrap().dispatched.remove(0);
    let a_branch = a.branch.clone().unwrap();
    let a_head = commit_on(&repo, &a_branch, "origin/main", "a.txt", "a\n");
    open(&db, &a.id, &a_head, &main, 3);

    let c = schedule(&db, &solo(), &run.id, &agent(), at(4)).unwrap().dispatched.remove(0);
    assert_eq!(c.stacked_on.as_deref(), Some("a"));
    let c_head = commit_on(&repo, c.branch.as_deref().unwrap(), &a_branch, c_file.0, c_file.1);
    open(&db, &c.id, &c_head, &a_head, 5);
    record_pull_request(&db, &solo(), &c.id, 12, "https://github.com/acme/app/pull/12", &agent(), at(5)).unwrap();
    let a = get_task(&db, &solo(), &a.id).unwrap().unwrap();
    let c = get_task(&db, &solo(), &c.id).unwrap().unwrap();
    Stack { repo, db, run, a, c, main }
}

fn open(db: &Connection, task_id: &str, head: &str, base: &str, second: i64) {
    transition_task(db, &solo(), task_id, TaskState::Verifying, &agent(), at(second)).unwrap();
    record_head(db, &solo(), task_id, head, base, &agent(), at(second)).unwrap();
    transition_task(db, &solo(), task_id, TaskState::PrOpen, &agent(), at(second)).unwrap();
}

fn integrate_now(stack: &Stack, sandboxes: &LocalSandboxes, resolver: Option<&dyn ConflictResolver>, pricing: &Pricing) -> Outcome {
    let catalog = catalog();
    let integrator = Integrator { sandboxes, resolver, rates: Rates { descriptors: &catalog, pricing } };
    let actor = Actor::System("scheduler".into());
    let lock = || &stack.db;
    let clock = || at(20);
    integrate(&lock, &clock, &integrator, &solo(), &stack.c.id, Caller::from(&actor)).unwrap()
}

fn cards(stack: &Stack) -> Vec<bridge_protocol::messages::FactoryDecision> {
    list_decisions(&stack.db, &solo(), &stack.run.id).unwrap().into_iter().filter(|card| card.kind == CARD_REBASE_CONFLICT).collect()
}

#[test]
fn a_merged_parent_retargets_and_rebases_its_child_onto_the_squash() {
    let stack = stack(None, ("c.txt", "c\n"));
    let pricing = priced(&stack.db);
    let squash = squash_merge(&stack.repo, stack.a.branch.as_deref().unwrap());
    let merged = transition_task(&stack.db, &solo(), &stack.a.id, TaskState::Merged, &person(), at(10)).unwrap();
    assert_eq!(merged.state, TaskState::Merged);
    let marked = get_task(&stack.db, &solo(), &stack.c.id).unwrap().unwrap();
    assert_eq!(marked.integration_state, FactoryIntegrationState::Pending);
    assert_eq!((marked.pr_base_branch.as_deref(), marked.stack_base_branch.as_deref(), marked.stacked_on.as_ref()), (Some("main"), Some("main"), None));

    let sandboxes = LocalSandboxes::new(&stack.repo);
    let outcome = integrate_now(&stack, &sandboxes, None, &pricing);
    let Outcome::Integrated { head_sha, base_sha, attempts } = outcome else { panic!("{outcome:?}") };
    assert_eq!((base_sha.as_str(), attempts), (squash.as_str(), 0));
    // Upstream: the child's one commit sits on the squash, nothing else.
    let branch = stack.c.branch.clone().unwrap();
    assert_eq!(sha_of(&stack.repo.bare, &stack.repo.home, &format!("refs/heads/{branch}")), head_sha);
    assert_eq!(sha_of(&stack.repo.bare, &stack.repo.home, &format!("{head_sha}^")), squash);
    let files = git(&stack.repo.bare, &stack.repo.home, &["ls-tree", "--name-only", &head_sha]);
    assert_eq!(String::from_utf8_lossy(&files.stdout), "README.md\na.txt\nc.txt\n");

    let after = get_task(&stack.db, &solo(), &stack.c.id).unwrap().unwrap();
    assert_eq!(after.state, TaskState::Verifying, "sent back to verification");
    assert_eq!((after.head_sha.as_deref(), after.base_sha.as_deref()), (Some(head_sha.as_str()), Some(squash.as_str())));
    assert_eq!(after.integration_state, FactoryIntegrationState::None);
    assert_ne!(after.verified_sha, after.head_sha, "not verified on the new head yet");
    assert_eq!(after.attempt, stack.c.attempt, "a re-verification is not a new attempt");
    let outbox = list_outbox(&stack.db, &stack.run.id).unwrap();
    let verify = outbox.iter().find(|item| item.kind == OUTBOX_REQUEST_VERIFICATION).unwrap();
    assert_eq!(verify.payload, json!({"runId": stack.run.id, "taskId": stack.c.id, "headSha": head_sha}));
    let retarget = outbox.iter().find(|item| item.kind == OUTBOX_RETARGET_PULL_REQUEST).unwrap();
    assert_eq!(retarget.payload, json!({"repo": "acme/app", "number": 12, "base": "main"}));
    let kinds: Vec<String> = list_audit_events(&stack.db, &solo(), Some(&stack.run.id)).unwrap().into_iter().map(|event| event.event_kind).collect();
    assert!(kinds.contains(&"integration_marked".to_owned()) && kinds.contains(&"task_integrated".to_owned()), "{kinds:?}");
    let log: Vec<String> = task_log(&stack.db, &solo(), &stack.c.id, 0, 50).unwrap().into_iter().map(|line| line.text).collect();
    assert!(log.iter().any(|line| line.starts_with("Rebasing ")) && log.iter().any(|line| line.starts_with("Pushed ")), "{log:?}");
    // The sandbox is gone.
    assert!(sandboxes.provider.live_ids().is_empty());
    // Done: a second pass has nothing to do.
    assert_eq!(integrate_now(&stack, &sandboxes, None, &pricing), Outcome::Skipped);
    assert_ne!(stack.main, squash);
}

/// Move `main` upstream with a change to `README.md` that conflicts with
/// the child's, and record it.
fn conflicting_base(stack: &Stack) -> String {
    let main = commit_on(&stack.repo, "main", "origin/main", "README.md", "main\n");
    let branch = stack.a.branch.clone().unwrap();
    // a merges as-is (a fast-forward of what a had), then main moves.
    let squash = squash_merge(&stack.repo, &branch);
    transition_task(&stack.db, &solo(), &stack.a.id, TaskState::Merged, &person(), at(10)).unwrap();
    assert_ne!(main, squash);
    squash
}

#[test]
fn a_conflict_is_resolved_on_the_second_attempt_through_the_budget_gate() {
    let stack = stack(None, ("README.md", "child\n"));
    let pricing = priced(&stack.db);
    conflicting_base(&stack);
    let sandboxes = LocalSandboxes::new(&stack.repo);
    let resolver = WriteResolution { from: 2, content: "merged\n", seen: Mutex::new(Vec::new()) };
    let outcome = integrate_now(&stack, &sandboxes, Some(&resolver), &pricing);
    let Outcome::Integrated { head_sha, attempts, .. } = outcome else { panic!("{outcome:?}") };
    assert_eq!(attempts, 2);
    let seen = resolver.seen.lock().unwrap().clone();
    assert_eq!(seen, [(1, vec!["README.md".to_owned()], "standard-model".to_owned()), (2, vec!["README.md".to_owned()], "standard-model".to_owned())]);
    let readme = git(&stack.repo.bare, &stack.repo.home, &["show", &format!("{head_sha}:README.md")]);
    assert_eq!(String::from_utf8_lossy(&readme.stdout), "merged\n");
    // Both turns were counted against the run.
    let run = store::get_run(&stack.db, &solo(), &stack.run.id).unwrap().unwrap();
    assert_eq!((run.spent_input_tokens, run.spent_output_tokens), (160, 40));
    let task = get_task(&stack.db, &solo(), &stack.c.id).unwrap().unwrap();
    assert_eq!((task.integration_attempts, task.spent_input_tokens), (2, 160));
}

#[test]
fn unresolved_conflicts_stop_after_three_attempts_with_one_card_and_nothing_pushed() {
    let stack = stack(None, ("README.md", "child\n"));
    let pricing = priced(&stack.db);
    conflicting_base(&stack);
    let branch = stack.c.branch.clone().unwrap();
    let before = sha_of(&stack.repo.bare, &stack.repo.home, &format!("refs/heads/{branch}"));
    let sandboxes = LocalSandboxes::new(&stack.repo);
    let never = WriteResolution { from: u32::MAX, content: "", seen: Mutex::new(Vec::new()) };
    let outcome = integrate_now(&stack, &sandboxes, Some(&never), &pricing);
    assert_eq!(outcome, Outcome::Conflict { files: vec!["README.md".into()], attempts: MAX_CONFLICT_ATTEMPTS });
    assert_eq!(never.seen.lock().unwrap().len(), 3);
    assert_eq!(sha_of(&stack.repo.bare, &stack.repo.home, &format!("refs/heads/{branch}")), before, "nothing pushed");
    let task = get_task(&stack.db, &solo(), &stack.c.id).unwrap().unwrap();
    assert_eq!((task.state, task.integration_state, task.integration_attempts), (TaskState::PrOpen, FactoryIntegrationState::Conflict, 3));
    let open = cards(&stack);
    assert_eq!(open.len(), 1);
    assert!(open[0].question.contains("README.md"), "{}", open[0].question);
    assert_eq!(open[0].task_id.as_deref(), Some(stack.c.id.as_str()));
    // Blocked: another pass does nothing until a person acts.
    assert_eq!(integrate_now(&stack, &sandboxes, Some(&never), &pricing), Outcome::Skipped);
    assert_eq!((sandboxes.opened.lock().unwrap().len(), sandboxes.provider.live_ids().len()), (1, 0), "a blocked task opens no sandbox");
}

#[test]
fn without_a_resolver_a_conflict_goes_straight_to_a_person() {
    let stack = stack(None, ("README.md", "child\n"));
    let pricing = priced(&stack.db);
    conflicting_base(&stack);
    let outcome = integrate_now(&stack, &LocalSandboxes::new(&stack.repo), None, &pricing);
    assert_eq!(outcome, Outcome::Conflict { files: vec!["README.md".into()], attempts: 0 });
    assert_eq!(cards(&stack).len(), 1);
}

#[test]
fn a_budget_breach_mid_resolution_is_observed_without_stopping_integration() {
    let stack = stack(Some(0), ("README.md", "child\n"));
    let pricing = priced(&stack.db);
    conflicting_base(&stack);
    let resolver = WriteResolution { from: 1, content: "resolved\n", seen: Mutex::new(Vec::new()) };
    let outcome = integrate_now(&stack, &LocalSandboxes::new(&stack.repo), Some(&resolver), &pricing);
    assert!(matches!(outcome, Outcome::Integrated { attempts: 1, .. }), "{outcome:?}");
    assert_eq!(resolver.seen.lock().unwrap().len(), 1);
    let task = get_task(&stack.db, &solo(), &stack.c.id).unwrap().unwrap();
    assert_eq!((task.state, task.integration_state), (TaskState::Verifying, FactoryIntegrationState::None));
    let run = store::get_run(&stack.db, &solo(), &stack.run.id).unwrap().unwrap();
    assert_eq!(run.overlay, bridge_protocol::messages::FactoryRunOverlay::Running);
    assert!(cards(&stack).is_empty());
    let events = store::list_audit_events(&stack.db, &solo(), Some(&stack.run.id)).unwrap();
    assert!(events.iter().any(|event| event.event_kind == "budget_exceeded" && event.payload_json.contains(r#""enforced":false"#)));
}

#[test]
fn a_push_that_races_another_loses_and_the_task_stays_pending() {
    let stack = stack(None, ("c.txt", "c\n"));
    let pricing = priced(&stack.db);
    squash_merge(&stack.repo, stack.a.branch.as_deref().unwrap());
    transition_task(&stack.db, &solo(), &stack.a.id, TaskState::Merged, &person(), at(10)).unwrap();
    let sandboxes = LocalSandboxes::new(&stack.repo);
    let branch = stack.c.branch.clone().unwrap();
    // Someone pushes to the task branch right after the sandbox fetched it.
    let racer = {
        let (clone, home, branch) = (stack.repo.clone.clone(), stack.repo.home.clone(), branch.clone());
        move || {
            run_git(&clone, &home, &["checkout", "-q", "-B", "racer", &format!("origin/{branch}")]);
            std::fs::write(clone.join("race.txt"), "race\n").unwrap();
            run_git(&clone, &home, &["add", "."]);
            run_git(&clone, &home, &["commit", "-qm", "race"]);
            run_git(&clone, &home, &["push", "-q", "origin", &format!("racer:{branch}")]);
            run_git(&clone, &home, &["checkout", "-q", "main"]);
        }
    };
    *sandboxes.after_open.lock().unwrap() = Some(Box::new(racer));
    assert_eq!(integrate_now(&stack, &sandboxes, None, &pricing), Outcome::PushRejected);
    let raced = sha_of(&stack.repo.bare, &stack.repo.home, &format!("refs/heads/{branch}"));
    let message = git(&stack.repo.bare, &stack.repo.home, &["log", "-1", "--format=%s", &raced]);
    assert_eq!(String::from_utf8_lossy(&message.stdout).trim(), "race", "the other push survived");
    let task = get_task(&stack.db, &solo(), &stack.c.id).unwrap().unwrap();
    assert_eq!(task.integration_state, FactoryIntegrationState::Pending);

    // Next pass: the branch is not where Bridge recorded it, so a person decides.
    let outcome = integrate_now(&stack, &sandboxes, None, &pricing);
    assert_eq!(outcome, Outcome::HeadMoved { remote: raced });
    assert_eq!(get_task(&stack.db, &solo(), &stack.c.id).unwrap().unwrap().integration_state, FactoryIntegrationState::Conflict);
    assert_eq!(cards(&stack).len(), 1);
}

#[test]
fn a_new_parent_head_marks_its_children_and_a_base_move_marks_tasks_on_it() {
    let stack = stack(None, ("c.txt", "c\n"));
    // a is rebased (a new head): c, stacked on it, must follow.
    let new_a = commit_on(&stack.repo, stack.a.branch.as_deref().unwrap(), stack.a.branch.as_deref().unwrap(), "a2.txt", "a2\n");
    transition_task(&stack.db, &solo(), &stack.a.id, TaskState::Verifying, &agent(), at(10)).unwrap();
    record_head(&stack.db, &solo(), &stack.a.id, &new_a, &stack.main, &agent(), at(10)).unwrap();
    let c = get_task(&stack.db, &solo(), &stack.c.id).unwrap().unwrap();
    assert_eq!(c.integration_state, FactoryIntegrationState::Pending);
    assert_eq!(c.stacked_on.as_deref(), Some("a"), "still stacked: only the head moved");

    // main moves: a (on main, base recorded) is marked; c is not on main.
    let tasks = list_tasks(&stack.db, &solo(), &stack.run.id).unwrap();
    assert!(tasks.iter().all(|task| task.repo_id.is_none()));
    let marked = base_advanced(&stack.db, &solo(), &stack.run.id, None, "main", &"f".repeat(40), &agent(), at(11)).unwrap();
    assert_eq!(marked, std::slice::from_ref(&stack.a.id));
    assert_eq!(base_advanced(&stack.db, &solo(), &stack.run.id, None, "main", "nope", &agent(), at(12)).unwrap_err().code(), "invalid");
}

#[test]
fn a_sandbox_that_will_not_open_leaves_the_task_pending() {
    struct Broken;
    impl IntegrationSandboxes for Broken {
        fn open(&self, _: &FactoryRun, _: &FactoryTask) -> Result<OpenedSandbox, SandboxError> {
            Err(SandboxError::Runtime("engine down".into()))
        }
    }
    let stack = stack(None, ("c.txt", "c\n"));
    let pricing = priced(&stack.db);
    transition_task(&stack.db, &solo(), &stack.a.id, TaskState::Merged, &person(), at(10)).unwrap();
    let catalog = catalog();
    let integrator = Integrator { sandboxes: &Broken, resolver: None, rates: Rates { descriptors: &catalog, pricing: &pricing } };
    let actor = Actor::System("scheduler".into());
    let lock = || &stack.db;
    let clock = || at(20);
    let outcome = integrate(&lock, &clock, &integrator, &solo(), &stack.c.id, Caller::from(&actor)).unwrap();
    assert_eq!(outcome, Outcome::Failed { reason: "The container runtime failed: engine down".into() });
    assert_eq!(get_task(&stack.db, &solo(), &stack.c.id).unwrap().unwrap().integration_state, FactoryIntegrationState::Pending);
}
