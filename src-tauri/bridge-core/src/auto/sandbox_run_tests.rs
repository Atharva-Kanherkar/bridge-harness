//! Approving a plan into a sandbox, against the fake sandbox, a real store and
//! real git. Contract: `testing/feat-auto-runs-in-sandbox.md`.

use std::sync::mpsc;
use std::time::Instant;

use bridge_protocol::messages::{AutoPlanProposal, AutoRunState, AutoSandboxSetup};

use super::*;
use crate::auto::sandbox_run::{approve, offer, repo_key, take_message, GithubDestination, RunHost};
use crate::delegation::WriteMode;
use crate::factory::agent_gateway::{ModelCredential, ModelRoute};
use crate::factory::egress_proxy::{EgressProxy, ProxyConfig, SystemDialer, SystemResolver};
use crate::BridgeError;

type Work = Arc<dyn Fn(&mut AutoExecContext<'_>) -> Result<AutoExecOutcome, SandboxError> + Send + Sync>;

struct FakeHost {
    provider: Arc<FakeSandboxProvider>,
    doors: Arc<EgressProxy>,
    signed_in: AtomicBool,
    github: Option<(PathBuf, Arc<FakePulls>)>,
    work: Mutex<Work>,
}

impl RunHost for FakeHost {
    fn provider(&self) -> Arc<dyn SandboxProvider> {
        self.provider.clone()
    }

    fn doors(&self) -> Result<Arc<EgressProxy>, SandboxError> {
        Ok(self.doors.clone())
    }

    fn model(&self, _core: &Arc<BridgeCore>) -> Result<ModelRoute, BridgeError> {
        if !self.signed_in.load(Ordering::SeqCst) {
            return Err(BridgeError::Invalid("Sign in to Claude Code".into()));
        }
        Ok(ModelRoute { upstream: "http://127.0.0.1:9".into(), credential: ModelCredential::ApiKey(Zeroizing::new("host-only-key".into())) })
    }

    fn github(&self, _core: &Arc<BridgeCore>, _repo: &Path) -> Option<GithubDestination> {
        let (bare, pulls) = self.github.clone()?;
        Some(GithubDestination {
            slug: RepoSlug::parse("acme/widgets").unwrap(),
            token: Zeroizing::new("host-only-github-token".into()),
            target: PushTarget::local(&bare),
            pulls: Box::new(SharedPulls(pulls)),
        })
    }

    fn executor(&self) -> Box<dyn AutoExecutor> {
        let work = self.work.lock().unwrap().clone();
        Box::new(DirectExecutor::with_hook(move |ctx| work(ctx)))
    }
}

struct SharedPulls(Arc<FakePulls>);

impl GithubPulls for SharedPulls {
    fn create(&self, slug: &RepoSlug, token: &str, pull: &NewPull<'_>) -> Result<Created, DeliveryError> {
        self.0.create(slug, token, pull)
    }

    fn find_open(&self, slug: &RepoSlug, token: &str, branch: &str) -> Result<Option<PullRef>, DeliveryError> {
        self.0.find_open(slug, token, branch)
    }

    fn is_open(&self, slug: &RepoSlug, token: &str, number: u64) -> Result<bool, DeliveryError> {
        self.0.is_open(slug, token, number)
    }

    fn update(&self, slug: &RepoSlug, token: &str, number: u64, title: &str, body: &str) -> Result<PullRef, DeliveryError> {
        self.0.update(slug, token, number, title, body)
    }
}

const CHAT: &str = "s-box";
const PLAN: &str = "plan-1";

struct Rig {
    dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
    host: Arc<FakeHost>,
    repo: PathBuf,
    base: String,
}

fn setup() -> AutoSandboxSetup {
    AutoSandboxSetup { sites: vec!["registry.npmjs.org".into()], install: vec!["npm ci".into()] }
}

fn says(text: &str) -> AutoExecOutcome {
    AutoExecOutcome { exit_code: Some(0), stdout: format!("{text}\n"), ..Default::default() }
}

/// The agent commits `file` and says `text`.
fn commits(repo: &Path, file: &'static str, text: &'static str) -> Work {
    let repo = repo.to_path_buf();
    Arc::new(move |_ctx| {
        commit_file(&repo, file, "made in the sandbox\n", "feat: work");
        Ok(says(text))
    })
}

fn rig_with(github: bool) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let (repo, bare, base) = init_git_repo_with_remote(dir.path());
    let core = Arc::new(BridgeCore::for_tests(dir.path()));
    let host = Arc::new(FakeHost {
        provider: Arc::new(FakeSandboxProvider::new(default_caps())),
        doors: Arc::new(EgressProxy::start("127.0.0.1:0".parse().unwrap(), Box::new(SystemResolver), Box::new(SystemDialer), ProxyConfig::default()).unwrap()),
        signed_in: AtomicBool::new(true),
        github: github.then(|| (bare, Arc::new(FakePulls::new()))),
        work: Mutex::new(commits(&repo, "done.txt", "I added done.txt.")),
    });
    let shared: Arc<dyn RunHost> = host.clone();
    core.auto_runs.host(|| shared);
    {
        let db = core.try_db().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth,cwd,auto_mode,auto_run_state,auto_non_interactive)
             VALUES(?1,NULL,'claude','Auto','idle','estimated','direct',0,?2,1,'planning',0)",
            params![CHAT, repo.to_string_lossy()],
        )
        .unwrap();
        let mut goal_spec = sample_spec(AutoGoalKind::CodeChange);
        goal_spec.deliverables.truncate(1);
        let proposal = AutoPlanProposal {
            plan_id: PLAN.into(),
            summary: "Add done.txt".into(),
            steps: vec!["Add it".into()],
            goal_spec,
            revision: 1,
            execution_mode: WorkspaceSessionKind::Direct,
        };
        auto_run::propose_plan(&db, CHAT, "Add done.txt to the repository", proposal).unwrap();
    }
    Rig { dir, core, host, repo, base }
}

fn rig() -> Rig {
    rig_with(false)
}

impl Rig {
    fn approve(&self) {
        approve(&self.core, CHAT, PLAN, setup()).unwrap();
    }

    fn work(&self, work: Work) {
        *self.host.work.lock().unwrap() = work;
    }

    /// The agent waits. The first channel says it began, the second lets it go.
    fn hold(&self) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (began, has_begun) = mpsc::channel();
        let (go, may_go) = mpsc::channel::<()>();
        let (began, may_go) = (Mutex::new(began), Mutex::new(may_go));
        self.work(Arc::new(move |ctx| {
            began.lock().unwrap().send(()).ok();
            let may_go = may_go.lock().unwrap();
            while !ctx.is_cancelled() && may_go.recv_timeout(Duration::from_millis(5)).is_err_and(|error| error == mpsc::RecvTimeoutError::Timeout) {}
            Ok(says("I waited."))
        }));
        (has_begun, go)
    }

    fn state(&self) -> AutoRunState {
        auto_run::run_state(&self.core.try_db().unwrap(), CHAT).unwrap()
    }

    /// Waits until the run and everything after it is over.
    fn ended(&self) -> AutoRunState {
        let started = Instant::now();
        while self.core.auto_runs.is_active(CHAT) {
            assert!(started.elapsed() < Duration::from_secs(30), "the run never ended");
            std::thread::sleep(Duration::from_millis(5));
        }
        self.state()
    }

    /// `(kind, status, text, data)` of every stored event, oldest first.
    fn events(&self) -> Vec<(String, String, String, Value)> {
        let db = self.core.try_db().unwrap();
        let mut rows = db.prepare("SELECT kind, payload FROM session_entries WHERE session_id=?1 ORDER BY sequence").unwrap();
        let text = |payload: &Value, name: &str| payload[name].as_str().unwrap_or_default().to_string();
        let events = rows
            .query_map([CHAT], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .unwrap()
            .map(|row| {
                let (kind, payload) = row.unwrap();
                let payload: Value = serde_json::from_str(&payload).unwrap();
                (kind, text(&payload, "status"), text(&payload, "text"), payload["data"].clone())
            })
            .collect();
        events
    }

    fn last(&self, kind: &str) -> (String, String, Value) {
        let (_, status, text, data) = self.events().into_iter().rfind(|event| event.0 == kind).unwrap_or_else(|| panic!("no {kind}"));
        (status, text, data)
    }

    fn assert_nothing_writes_on_the_host(&self) {
        let db = self.core.try_db().unwrap();
        assert_eq!(crate::chat_defaults::root_write_mode(&db, CHAT).unwrap(), Some(WriteMode::ReadOnly));
        assert!(!auto_run::launch_with_full_access(&db, CHAT).unwrap());
        assert!(!auto_run::is_non_interactive_in_ancestry(&db, CHAT).unwrap());
    }

    fn reply(&self, text: &str) -> Result<bool, String> {
        auto_run::handle_submit_input(&self.core, CHAT, text, false).map_err(|error| error.to_string())
    }
}

#[test]
fn approving_returns_at_once_and_the_work_ends_on_its_own_branch() {
    let rig = rig();
    std::fs::write(rig.repo.join("draft.txt"), "not committed\n").unwrap();
    let (began, go) = rig.hold();
    rig.approve();
    began.recv_timeout(Duration::from_secs(20)).expect("the agent started");
    assert_eq!(rig.state(), AutoRunState::Running);
    rig.assert_nothing_writes_on_the_host();
    let (_, _, approved) = rig.last("auto.plan_approved");
    assert_eq!(approved["runsIn"], "closedSandbox");
    assert_eq!(approved["sandbox"], json!({ "sites": ["registry.npmjs.org"], "install": ["npm ci"], "uncommittedFiles": 1 }));

    go.send(()).unwrap();
    assert_eq!(rig.ended(), AutoRunState::Completed);
    rig.assert_nothing_writes_on_the_host();
    let task = rig.host.provider.last_task.lock().unwrap().clone().unwrap();
    assert_eq!(task.base_ref, rig.base);
    assert!(task.branch.as_str().starts_with(AUTO_BRANCH_PREFIX));
    let stages: Vec<Value> = rig.events().into_iter().filter(|event| event.0 == "auto.run_stage").map(|event| event.3["stage"].clone()).collect();
    assert_eq!(json!(stages), json!(["waitingForMemory", "creating", "installing", "closing", "working", "saving"]));
    let (status, _, end) = rig.last("auto.run_completed");
    assert_eq!(status, "completed");
    assert_eq!((end["source"].as_str(), end["planId"].as_str(), end["branch"].as_str()), (Some("sandbox"), Some(PLAN), Some(task.branch.as_str())));
    assert_eq!(end["closedNetwork"], json!({ "failedInstalls": [], "blocked": [], "refused": 0 }));
    assert_eq!(rig.last("assistant.message").1, "I waited.");
    assert!(rig.host.doors.live().is_empty(), "a door stayed open");
}

#[test]
fn what_cannot_run_is_refused_and_the_plan_stays_pending() {
    let rig = rig();
    let set = |sql: &str| {
        rig.core.try_db().unwrap().execute(sql, []).unwrap();
    };
    let refused = |setup: AutoSandboxSetup, says: &str| {
        let error = approve(&rig.core, CHAT, PLAN, setup).unwrap_err().to_string();
        assert!(error.contains(says), "{error}");
        assert_eq!(rig.state(), AutoRunState::AwaitingPlanApproval, "{says}");
        assert!(!rig.core.auto_runs.is_active(CHAT), "{says}");
    };
    refused(AutoSandboxSetup { sites: vec!["not a site".into()], install: vec![] }, "not a site");
    refused(AutoSandboxSetup { sites: vec![], install: vec![" ".into()] }, "install command is empty");
    refused(AutoSandboxSetup { sites: vec![], install: vec!["true".into(); 21] }, "at most");
    rig.host.signed_in.store(false, Ordering::SeqCst);
    refused(setup(), "Sign in to Claude Code");
    rig.host.signed_in.store(true, Ordering::SeqCst);
    set("UPDATE sessions SET harness='codex'");
    refused(setup(), "Only Claude Code");
    set("UPDATE sessions SET harness='claude', account='work'");
    refused(setup(), "another account");
    set("UPDATE sessions SET account=NULL, cwd=NULL");
    refused(setup(), "no folder");
    let bare_folder = rig.dir.path().join("plain");
    std::fs::create_dir_all(&bare_folder).unwrap();
    set(&format!("UPDATE sessions SET cwd='{}'", bare_folder.display()));
    refused(setup(), "Git repository");
    run_local_git(&bare_folder, &["init", "-q"]).unwrap();
    refused(setup(), "no commit yet");
    assert!(!auto_run::works_in_sandbox(&rig.core.try_db().unwrap(), CHAT));
    assert_eq!(rig.host.provider.prepare_calls.load(Ordering::SeqCst), 0);
}

#[test]
fn a_reply_goes_on_in_a_new_sandbox_on_the_same_branch() {
    let rig = rig();
    rig.approve();
    assert_eq!(rig.ended(), AutoRunState::Completed);
    let first = rig.host.provider.last_task.lock().unwrap().clone().unwrap();
    let head = auto_run::latest_auto_run(&rig.core.try_db().unwrap(), CHAT).unwrap().unwrap().head_sha.unwrap();
    assert_ne!(head, rig.base);

    let prompt = Arc::new(Mutex::new(String::new()));
    let (seen, repo) = (prompt.clone(), rig.repo.clone());
    rig.work(Arc::new(move |ctx| {
        *seen.lock().unwrap() = ctx.prompt.clone();
        commit_file(&repo, "more.txt", "more\n", "feat: more");
        Ok(says("I added more.txt."))
    }));
    assert_eq!(rig.reply(" Add more.txt too "), Ok(true));
    assert_eq!(rig.ended(), AutoRunState::Completed);
    let second = rig.host.provider.last_task.lock().unwrap().clone().unwrap();
    assert_eq!((second.branch.as_str(), second.base_ref.as_str()), (first.branch.as_str(), head.as_str()));
    assert!(prompt.lock().unwrap().contains("Add more.txt too"));
    assert!(rig.events().iter().any(|event| event.0 == "user.message" && event.2.contains("Add more.txt too")), "the reply is in the chat");
    assert_eq!(rig.last("assistant.message").1, "I added more.txt.");
    rig.assert_nothing_writes_on_the_host();
}

#[test]
fn a_message_during_a_run_or_with_an_image_is_refused() {
    let rig = rig();
    let (began, go) = rig.hold();
    rig.approve();
    began.recv_timeout(Duration::from_secs(20)).unwrap();
    assert!(rig.reply("Also this").unwrap_err().contains("still working"));
    go.send(()).unwrap();
    rig.ended();
    assert!(take_message(&rig.core, CHAT, "See this", true).unwrap_err().to_string().contains("Images"));
    assert_eq!(rig.host.provider.prepare_calls.load(Ordering::SeqCst), 1);
}

#[test]
fn queued_words_never_reach_an_agent_on_the_host() {
    let rig = rig();
    let waiting = || crate::live_turn::deliverable_queued_input(&rig.core.try_db().unwrap(), CHAT).is_some();
    crate::session_input::enqueue(&rig.core.try_db().unwrap(), CHAT, "later", "later").unwrap();
    assert!(waiting());
    rig.approve();
    rig.ended();
    assert!(!waiting());
}

#[test]
fn a_run_that_fails_says_why_and_a_reply_starts_over() {
    let rig = rig();
    rig.host.provider.close_fails.store(true, Ordering::SeqCst);
    rig.approve();
    assert_eq!(rig.ended(), AutoRunState::Failed);
    let (status, text, end) = rig.last("auto.run_completed");
    assert_eq!((status.as_str(), end["error"].as_str()), ("failed", Some(text.as_str())));
    assert!(text.contains("could not close"), "{text}");
    rig.assert_nothing_writes_on_the_host();

    rig.host.provider.close_fails.store(false, Ordering::SeqCst);
    rig.work(Arc::new(|_| Ok(AutoExecOutcome { exit_code: Some(1), stderr: "API Error: overloaded".into(), ..Default::default() })));
    assert_eq!(rig.reply("Try again"), Ok(true));
    assert_eq!(rig.ended(), AutoRunState::Failed);
    assert!(rig.last("auto.run_completed").1.contains("API Error: overloaded"));
    assert_eq!(rig.host.provider.last_task.lock().unwrap().clone().unwrap().base_ref, rig.base);
}

#[test]
fn a_crash_in_the_run_does_not_leave_the_chat_running() {
    let rig = rig();
    rig.work(Arc::new(|_| panic!("a bug")));
    rig.approve();
    assert_eq!(rig.ended(), AutoRunState::Failed);
    assert!(rig.last("auto.run_completed").1.contains("internal error"));
    assert_eq!(rig.host.provider.teardown_calls.load(Ordering::SeqCst), 1);
}

#[test]
fn a_run_out_of_time_is_failed_and_keeps_its_branch() {
    let rig = rig();
    let repo = rig.repo.clone();
    rig.work(Arc::new(move |ctx| {
        commit_file(&repo, "half.txt", "half\n", "feat: half");
        ctx.timed_out = true;
        Ok(AutoExecOutcome::default())
    }));
    rig.approve();
    assert_eq!(rig.ended(), AutoRunState::Failed);
    let (status, text, end) = rig.last("auto.run_completed");
    assert_eq!((status.as_str(), end["commitsAhead"].as_u64()), ("timed_out", Some(1)));
    assert!(text.contains("60 minutes") && text.contains("on its branch"), "{text}");
}

#[test]
fn a_cancel_ends_the_sandbox_and_no_late_result_undoes_it() {
    let rig = rig();
    let (began, _go) = rig.hold();
    rig.approve();
    began.recv_timeout(Duration::from_secs(20)).unwrap();
    auto_run::cancel_with_events(&rig.core, CHAT).unwrap();
    assert_eq!(rig.ended(), AutoRunState::Cancelled);
    assert_eq!(rig.host.provider.teardown_calls.load(Ordering::SeqCst), 1);
    assert!(!rig.events().iter().any(|event| event.0 == "auto.run_completed"));
    rig.assert_nothing_writes_on_the_host();
}

#[test]
fn a_cancel_right_after_the_approval_is_not_lost() {
    for _ in 0..10 {
        let rig = rig();
        let (_began, _go) = rig.hold();
        rig.approve();
        auto_run::cancel_on_user_stop(&rig.core, CHAT);
        assert_eq!(rig.ended(), AutoRunState::Cancelled);
        let provider = &rig.host.provider;
        assert_eq!(provider.prepare_calls.load(Ordering::SeqCst), provider.teardown_calls.load(Ordering::SeqCst));
    }
}

#[test]
fn quitting_ends_every_sandbox_and_says_so() {
    let rig = rig();
    let (began, _go) = rig.hold();
    rig.approve();
    began.recv_timeout(Duration::from_secs(20)).unwrap();
    rig.core.auto_runs.cancel_all();
    assert_eq!(rig.ended(), AutoRunState::Failed);
    assert_eq!(rig.last("auto.run_completed").1, auto_run::INTERRUPTED_AT_CLOSE);
    assert_eq!(rig.host.provider.teardown_calls.load(Ordering::SeqCst), 1);
}

#[test]
fn the_pull_request_opens_and_a_reply_updates_it() {
    let rig = rig_with(true);
    rig.approve();
    assert_eq!(rig.ended(), AutoRunState::Completed);
    let (_, _, end) = rig.last("auto.run_completed");
    let number = end["prNumber"].as_u64().unwrap_or_else(|| panic!("{end}"));
    let pulls = &rig.host.github.as_ref().unwrap().1;
    let created = pulls.created.lock().unwrap().clone();
    assert_eq!((created.len(), created[0].3.as_str()), (1, "main"));

    rig.work(commits(&rig.repo, "more.txt", "More."));
    assert_eq!(rig.reply("More"), Ok(true));
    assert_eq!(rig.ended(), AutoRunState::Completed);
    let (_, _, end) = rig.last("auto.run_completed");
    assert_eq!((end["prNumber"].as_u64(), end["deliveryError"].as_str()), (Some(number), None));
    assert_eq!(pulls.created.lock().unwrap().len(), 1);
    let stored = format!("{:?}", rig.events());
    assert!(!stored.contains("host-only"), "a login is in the chat");
}

#[test]
fn work_without_a_pull_request_is_kept_and_a_reply_delivers_it() {
    let rig = rig_with(true);
    rig.work(commits(&rig.repo, ".github/workflows/ci.yml", "I changed the workflow."));
    rig.approve();
    assert_eq!(rig.ended(), AutoRunState::Completed);
    let (_, _, end) = rig.last("auto.run_completed");
    assert!(end["deliveryError"].as_str().unwrap().contains("workflows"), "{end}");
    let branch = end["branch"].as_str().unwrap().to_string();
    assert!(run_local_git(&rig.repo, &["rev-parse", "--verify", &branch]).is_ok());

    // Nothing was pushed, so the next delivery must not expect it there.
    let repo = rig.repo.clone();
    rig.work(Arc::new(move |_| {
        run_local_git(&repo, &["rm", "-q", ".github/workflows/ci.yml"])?;
        run_local_git(&repo, &["commit", "-m", "chore: leave the workflow alone"])?;
        commit_file(&repo, "done.txt", "done\n", "feat: work");
        Ok(says("Done without it."))
    }));
    assert_eq!(rig.reply("Leave the workflow alone"), Ok(true));
    assert_eq!(rig.ended(), AutoRunState::Completed);
    let (_, _, end) = rig.last("auto.run_completed");
    assert_eq!(end["deliveryError"], Value::Null);
    assert!(end["prNumber"].is_u64(), "{end}");
}

fn offered(rig: &Rig) -> bridge_protocol::messages::AutoSandboxOffer {
    offer(&rig.core, CHAT, PLAN).unwrap()
}

#[test]
fn the_offer_follows_the_lockfiles_and_changes_nothing() {
    let rig = rig();
    assert_eq!(offered(&rig).setup, AutoSandboxSetup::default());
    commit_file(&rig.repo, "package-lock.json", "{}", "chore: lock");
    std::fs::write(rig.repo.join("draft.txt"), "not committed\n").unwrap();
    let offer = offered(&rig);
    assert_eq!((offer.setup, offer.remembered, offer.uncommitted_files, offer.unavailable), (setup(), false, 1, None));
    assert_eq!(rig.state(), AutoRunState::AwaitingPlanApproval);
    assert_eq!(rig.host.provider.prepare_calls.load(Ordering::SeqCst), 0);
}

#[test]
fn an_offer_that_cannot_run_says_why_as_an_approval_would() {
    let rig = rig();
    let same = |says: &str| {
        let refused = approve(&rig.core, CHAT, PLAN, setup()).unwrap_err().to_string();
        assert!(refused.contains(says), "{refused}");
        assert_eq!(offered(&rig).unavailable, Some(refused));
    };
    rig.host.signed_in.store(false, Ordering::SeqCst);
    same("Sign in to Claude Code");
    rig.host.signed_in.store(true, Ordering::SeqCst);
    let set = |sql: &str| rig.core.try_db().unwrap().execute(sql, []).unwrap();
    set("UPDATE sessions SET harness='codex'");
    same("Only Claude Code");
    set("UPDATE sessions SET harness='claude', cwd=NULL");
    same("no folder");
    assert!(offer(&rig.core, CHAT, "another-plan").is_err());
}

#[test]
fn a_changed_setup_is_offered_again_in_every_worktree_until_it_is_undone() {
    let rig = rig();
    commit_file(&rig.repo, "package-lock.json", "{}", "chore: lock");
    let repo = repo_key(&rig.repo);
    let worktree = rig.dir.path().join("second");
    run_local_git(&rig.repo, &["worktree", "add", "-q", "--detach", worktree.to_str().unwrap()]).unwrap();
    assert_eq!(repo_key(&worktree), repo);

    let changed = AutoSandboxSetup { install: vec!["npm ci --ignore-scripts".into()], ..setup() };
    approve(&rig.core, CHAT, PLAN, changed.clone()).unwrap();
    rig.ended();
    let remembered = || auto_run::remembered_repo_setup(&rig.core.try_db().unwrap(), &repo).unwrap();
    assert_eq!(remembered(), Some(changed.clone()));

    let pending_again = || {
        let db = rig.core.try_db().unwrap();
        db.execute("UPDATE auto_plan_proposals SET status='pending'", []).unwrap();
        db.execute("UPDATE sessions SET auto_run_state='awaiting_plan_approval'", []).unwrap();
    };
    pending_again();
    let offer = offered(&rig);
    assert_eq!((offer.setup, offer.remembered), (changed, true));
    approve(&rig.core, CHAT, PLAN, setup()).unwrap();
    rig.ended();
    assert_eq!(remembered(), None);
}
