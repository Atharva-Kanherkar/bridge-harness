use std::time::Duration;

use serde_json::json;

use super::super::fixtures::{agreeable, broken_double, can_isolate, event, installed, says, seed_chat, task_in, used, Repo, Scripted};
use super::*;
use crate::agent::NormalizedEvent;

/// A Bridge with one finished chat: it fixed `double` in a pull request that
/// was squashed onto main.
struct World {
    _scratch: tempfile::TempDir,
    core: Arc<BridgeCore>,
    repo: Repo,
}

impl World {
    fn new(scripted: Scripted) -> Self {
        let scratch = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(scratch.path()));
        core.bench.set_harnesses(Arc::new(scripted));
        let (repo, start, fix) = broken_double();
        let path = repo.path().to_string_lossy().into_owned();
        {
            let db = lock_db(&core);
            seed_chat(&db, "s");
            db.execute("UPDATE projects SET path=?1", [&path]).unwrap();
            db.execute("UPDATE workspaces SET path=?1", [&path]).unwrap();
            let began = (repo.now() - chrono::Duration::minutes(2)).to_rfc3339();
            for (sequence, payload) in [
                (1, json!({"text": "double(3) should be 6", "_bridgeRepoState": {"status": "clean", "head": start}})),
                (2, json!({"text": "Add a test as well"})),
            ] {
                db.execute(
                    "INSERT INTO session_entries(id,session_id,sequence,kind,payload,created_at) VALUES(?1,'s',?2,'user.message',?3,?4)",
                    rusqlite::params![format!("e{sequence}"), sequence, payload.to_string(), began],
                )
                .unwrap();
            }
            db.execute(
                "INSERT INTO session_pull_requests(session_id,workspace_id,repo_host,repo_owner,repo_name,number,url,title,head_branch,head_sha,attribution,snapshot,created_at)
                 VALUES('s','w','github.com','o','r',7,'u','fix: double','fix',?1,'toolCompletion',?2,'now')",
                rusqlite::params![fix, json!({"state": "merged"}).to_string()],
            )
            .unwrap();
        }
        repo.squash("fix", "fix: double (#7)");
        Self { _scratch: scratch, core, repo }
    }

    fn task(&self) -> String {
        let found = candidates(&self.core, &wire::BenchCandidatesParams::default()).unwrap();
        assert_eq!((found.tasks.len(), found.excluded.len()), (1, 0), "{found:?}");
        found.tasks[0].task_id.clone()
    }

    fn params(&self) -> wire::StartBenchParams {
        wire::StartBenchParams {
            task_ids: vec![self.task()],
            harness: "codex".into(),
            model: "gpt-5.1-codex".into(),
            effort: None,
            budget_cents: 500,
            tiers: None,
            judge: None,
        }
    }

    fn finished(&self, run_id: &str) -> wire::BenchRunDetail {
        for _ in 0..2_400 {
            let detail = run(&self.core, run_id).unwrap();
            if detail.run.status.is_terminal() && self.core.bench.running().is_none() {
                return detail;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("the run never ended");
    }

    /// Waits for the agent to get its first message. A run that ends before
    /// that fails here at once.
    fn agent_heard(&self, heard: &Mutex<Vec<String>>) {
        let began = Instant::now();
        while heard.lock().unwrap().is_empty() {
            assert!(self.core.bench.running().is_some() && began.elapsed() < Duration::from_secs(60), "no agent was started");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn copies(&self) -> usize {
        std::fs::read_dir(replay::copies_root(&self.core.database_path)).map_or(0, Iterator::count)
    }
}

impl Drop for World {
    fn drop(&mut self) {
        replay::remove_tree(&replay::copies_root(&self.core.database_path));
    }
}

fn fixes(folder: &Path, _turn: usize, _message: &str) -> Vec<NormalizedEvent> {
    std::fs::write(folder.join("double.js"), "export const double = (n) => n + n;\n").unwrap();
    vec![says("Fixed."), used(100_000, 100), event("turn.completed", json!({}))]
}

/// A run of one task as the store holds it, that nothing drives.
fn stored(task: &str) -> store::NewRun {
    store::NewRun {
        id: "r".into(),
        model: BenchModel { harness: "codex".into(), model: "gpt-5.1-codex".into() },
        effort: None,
        judge: None,
        tiers: BenchTier::ALL.to_vec(),
        grader_version: grade::GRADER_VERSION,
        budget_cents: 100,
        task_set_key: "k".into(),
        comparison_key: "k".into(),
        task_ids: vec![task.to_owned()],
    }
}

/// Mine, estimate, start, replay, grade and report, on a real repository.
#[test]
fn a_finished_chat_is_replayed_graded_and_reported() {
    if !can_isolate() {
        return;
    }
    let world = World::new(Scripted::new(fixes, agreeable));
    let stamp = || (crate::completion::repository_stamp(&world.repo.path()).unwrap(), world.repo.git(&["for-each-ref"]), world.repo.git(&["status", "--porcelain"]));
    let before = stamp();
    let params = world.params();
    let estimate = estimate(&world.core, &wire::BenchEstimateParams { task_ids: params.task_ids.clone(), harness: params.harness.clone(), model: params.model.clone() }).unwrap();
    assert_eq!(estimate.judge.map(|judge| judge.harness), Some("claude".into()));
    let mut events = world.core.events.subscribe();
    let started = start(&world.core, &params).unwrap();
    assert_eq!((started.status, started.report.pending), (BenchRunStatus::Running, 1));
    let detail = world.finished(&started.run_id);
    let result = &detail.results[0];
    assert_eq!((detail.run.status, result.verdict, result.tier), (BenchRunStatus::Completed, Some(BenchVerdict::Resolved), Some(BenchTier::ReferenceReview)), "{detail:#?}");
    assert_eq!(result.tokens_in, 100_000, "the model's own tokens only");
    assert_eq!((detail.run.spent_microusd, detail.run.report.cost_microusd), (result.cost_microusd, result.cost_microusd), "and everyone's cost, once");
    assert!(result.cost_microusd > 0);
    let all = super::result(&world.core, &wire::BenchResultParams { run_id: started.run_id.clone(), task_id: params.task_ids[0].clone() }).unwrap();
    assert!(all.replay_patch.contains("n + n") && all.reference_patch.contains("n * 2") && all.request == "double(3) should be 6");
    assert_eq!(stamp(), before, "the person's checkout is untouched");
    assert_eq!(world.copies(), 0);
    let mut phases = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let CoreEvent::BenchProgress { progress } = event {
            phases.push((progress.task_id.is_some(), progress.phase));
        }
    }
    assert_eq!(phases, [(true, BenchPhase::Preparing), (true, BenchPhase::Replaying), (true, BenchPhase::Grading), (true, BenchPhase::Done), (false, BenchPhase::Done)]);
    let listed = runs(&world.core, &wire::ListBenchRunsParams { workspace_id: Some("w".into()) }).unwrap().runs;
    assert_eq!(listed, [detail.run]);
}

#[test]
fn a_run_that_could_not_work_is_refused_before_it_starts() {
    if !can_isolate() {
        return;
    }
    let mut scripted = Scripted::new(fixes, agreeable);
    scripted.installed.push(installed("cursor", "gpt-5.1"));
    scripted.installed.push(AdapterDescriptorOff::opencode());
    let world = World::new(scripted);
    let mut signed_in = Scripted::new(fixes, agreeable);
    signed_in.installed.push(installed("opencode", "opencode/glm-5"));
    let opencode = World::new(signed_in);
    let unlisted = wire::StartBenchParams { harness: "opencode".into(), model: "opencode/gone".into(), ..opencode.params() };
    assert!(start(&opencode.core, &unlisted).unwrap_err().to_string().contains("No provider signed in"));
    let good = world.params();
    type Change = fn(&mut wire::StartBenchParams);
    let refusals: [(&str, Change); 11] = [
        ("at least one chat", |params| params.task_ids.clear()),
        ("at most 50", |params| params.task_ids = (0..51).map(|index| index.to_string()).collect()),
        ("no longer available", |params| params.task_ids.push("nobody".into())),
        ("no longer available", |params| params.task_ids = (0..50).map(|index| index.to_string()).collect()),
        ("cannot run isolated", |params| params.harness = "cursor".into()),
        ("Sign in to OpenCode", |params| params.harness = "opencode".into()),
        ("budget above zero", |params| params.budget_cents = 0),
        ("one way to grade", |params| params.tiers = Some(Vec::new())),
        ("Turn it on in Settings", |params| params.tiers = Some(vec![BenchTier::Checks, BenchTier::Proof])),
        ("no price", |params| params.model = "gpt-nobody-knows".into()),
        ("another family", |params| params.judge = Some(BenchModel { harness: "codex".into(), model: "gpt-5.1-codex".into() })),
        ("Choose a model", |params| params.model = " ".into()),
    ];
    for (reason, change) in refusals {
        let mut params = good.clone();
        change(&mut params);
        let error = start(&world.core, &params).unwrap_err().to_string();
        assert!(error.contains(reason), "{reason}: {error}");
    }
    assert!(runs(&world.core, &wire::ListBenchRunsParams::default()).unwrap().runs.is_empty());
    assert!(candidates(&world.core, &wire::BenchCandidatesParams { workspace_id: Some("nowhere".into()), session_ids: None }).is_err());
}

/// Claude offers `sonnet` until its own list of models is in.
struct LateCatalog(std::sync::atomic::AtomicUsize);

impl Harnesses for LateCatalog {
    fn descriptors(&self) -> Vec<crate::model::AdapterDescriptor> {
        let asked = self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        vec![installed("claude", if asked < 2 { "sonnet" } else { "claude-sonnet-5-5" })]
    }
    fn replay(&self, _: &ReplayStart<'_>) -> Result<Box<dyn crate::reviews::session::Session>, String> {
        unreachable!()
    }
    fn advisor(&self, _: &BenchModel, _: &Path, _: &str) -> Result<Box<dyn crate::reviews::session::Session>, String> {
        unreachable!()
    }
}

#[test]
fn a_judge_is_named_by_its_version() {
    let model = BenchModel { harness: "codex".into(), model: "gpt-5.1-codex".into() };
    let began = Instant::now();
    let judge = choose_judge(&LateCatalog(0.into()), &model).unwrap();
    assert_eq!(judge.model, "claude-sonnet-5-5");
    assert!(began.elapsed() < CATALOG_WAIT, "it waits no longer than the list takes");
}

/// The search costs more, so a run has it only once the person turned it on.
#[test]
fn a_run_searches_only_when_the_setting_is_on() {
    if !can_isolate() {
        return;
    }
    let classic = [BenchTier::Checks, BenchTier::HiddenTests, BenchTier::ReferenceReview];
    for (setting, by_default) in [(None, &classic[..]), (Some(false), &classic[..]), (Some(true), BenchTier::ALL)] {
        let world = World::new(Scripted::new(fixes, agreeable));
        crate::app_preferences::save(&world.core.db.lock().unwrap(), &wire::AppPreferenceValues { bench_proof: setting, ..Default::default() }).unwrap();
        let run = start(&world.core, &world.params()).unwrap();
        assert_eq!(world.finished(&run.run_id).run.tiers, by_default, "{setting:?}");
        let asked = start(&world.core, &wire::StartBenchParams { tiers: Some(vec![BenchTier::Proof]), ..world.params() });
        assert_eq!(asked.is_ok(), setting == Some(true), "{setting:?}");
        if let Ok(run) = asked {
            world.finished(&run.run_id);
        }
    }
}

struct AdapterDescriptorOff;

impl AdapterDescriptorOff {
    fn opencode() -> crate::model::AdapterDescriptor {
        crate::model::AdapterDescriptor { available: false, unavailable_reason: Some("Sign in to OpenCode first.".into()), ..installed("opencode", "opencode/glm-5") }
    }
}

/// An agent that never finishes its turn.
fn hangs(_: &Path, _: usize, _: &str) -> Vec<NormalizedEvent> {
    vec![says("Working on it")]
}

#[test]
fn a_cancel_stops_the_agent_within_seconds_and_frees_the_next_run() {
    if !can_isolate() {
        return;
    }
    let scripted = Scripted::new(hangs, agreeable);
    let (heard, stopped) = (scripted.heard.clone(), scripted.stopped.clone());
    let world = World::new(scripted);
    let params = wire::StartBenchParams { effort: Some("high".into()), ..world.params() };
    let started = start(&world.core, &params).unwrap();
    assert_eq!(started.effort.as_deref(), Some("high"));
    assert!(format!("{:?}", world.core.bench).contains(&started.run_id), "a log line of the core names the run");
    world.agent_heard(&heard);
    assert!(start(&world.core, &params).unwrap_err().to_string().contains("already running"));
    let began = Instant::now();
    cancel(&world.core, &started.run_id).unwrap();
    while stopped.lock().unwrap().is_empty() {
        assert!(began.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    }
    let detail = world.finished(&started.run_id);
    assert_eq!((detail.run.status, detail.results[0].verdict, detail.run.report.pending), (BenchRunStatus::Cancelled, None, 1), "a cancelled chat says nothing about the model");
    assert_eq!(world.copies(), 0);
    assert_eq!(cancel(&world.core, &started.run_id).unwrap().status, BenchRunStatus::Cancelled, "twice is fine");
    assert!(cancel(&world.core, "nobody").is_err());
    let again = start(&world.core, &wire::StartBenchParams { effort: Some(" ".into()), ..params }).unwrap();
    assert_eq!(again.effort, None, "a blank effort is the model's own");
    cancel(&world.core, &again.run_id).unwrap();
    world.finished(&again.run_id);
}

#[test]
fn a_run_nothing_drives_can_still_be_cancelled() {
    let world = World::new(Scripted::new(fixes, agreeable));
    let run = stored(&world.task());
    store::insert_run(&lock_db(&world.core), &run, "now").unwrap();
    assert_eq!(cancel(&world.core, "r").unwrap().status, BenchRunStatus::Cancelled);
}

/// The volume to look at comes from the environment of the whole process, so
/// this test runs itself again with one that is full.
#[test]
fn a_full_disk_refuses_the_run() {
    if std::env::var_os("BRIDGE_TEST_FULL_DISK").is_none() {
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "bench::runner::tests::a_full_disk_refuses_the_run", "--nocapture"])
            .env("BRIDGE_TEST_FULL_DISK", "1")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&child.stdout);
        assert!(child.status.success() && said.contains("1 passed"), "{said}{}", String::from_utf8_lossy(&child.stderr));
        return;
    }
    let world = World::new(Scripted::new(fixes, agreeable));
    let params = world.params();
    // A file system of the kernel's own, with no space at all.
    std::env::set_var("TMPDIR", if cfg!(target_os = "macos") { "/dev" } else { "/proc" });
    let refused = start(&world.core, &params).unwrap_err().to_string();
    assert!(refused.contains("5 GB"), "{refused}");
}

#[test]
fn an_accepted_change_of_a_few_megabytes_is_graded() {
    let repo = Repo::new();
    let before = repo.git(&["rev-parse", "HEAD"]);
    repo.write("table.txt", &"0123456789abcdef\n".repeat(160_000));
    let after = repo.commit("feat: a table");
    let task = task_in(&repo, &before, &after, &["Add the table"]);
    assert!(replay::accepted_change(&task, MAX_ACCEPTED_BYTES).unwrap().is_some());
}

#[test]
fn every_checkout_bridge_knows_is_hidden_from_the_replay() {
    let world = World::new(Scripted::new(fixes, agreeable));
    let other = tempfile::tempdir().unwrap();
    lock_db(&world.core)
        .execute("INSERT INTO projects(id,name,path,created_at) VALUES('other','other',?1,'now'),('blank','blank','','now')", [other.path().to_string_lossy()])
        .unwrap();
    let (run, pricing, cancel) = (stored("t"), Pricing::bundled_only(), CancelToken::new());
    let harnesses = world.core.bench.harnesses(&world.core);
    let driver = Driver { core: &world.core, run: &run, pricing: &pricing, harnesses: &*harnesses, cancel: &cancel, spent: Cell::new(0) };
    let hidden = driver.hidden(&world.repo.path()).unwrap();
    assert!(hidden.contains(&other.path().to_path_buf()) && hidden.contains(&world.repo.path()), "{hidden:?}");
}

#[test]
fn the_budget_ends_the_run_and_is_not_the_models_fault() {
    if !can_isolate() {
        return;
    }
    let world = World::new(Scripted::new(|_, _, _| vec![used(2_000_000, 10), used(2_000_000, 10), event("turn.completed", json!({}))], agreeable));
    let started = start(&world.core, &wire::StartBenchParams { budget_cents: 10, ..world.params() }).unwrap();
    let detail = world.finished(&started.run_id);
    assert_eq!((detail.run.status, detail.results[0].verdict), (BenchRunStatus::BudgetReached, None));
    assert_eq!(detail.run.spent_microusd, detail.results[0].cost_microusd);
    assert!(detail.run.spent_microusd >= 100_000, "{detail:?}");
    assert_eq!(detail.results[0].tokens_in, 2_000_000, "stopped at the first report over the budget");
}

#[test]
fn a_crash_of_the_agent_or_of_bridge_is_an_infra_error_and_cleans_up() {
    if !can_isolate() {
        return;
    }
    for (act, reason) in [
        ((|_: &Path, _: usize, _: &str| vec![event("process.ended", json!({}))]) as fn(&Path, usize, &str) -> Vec<NormalizedEvent>, "process ended"),
        (|_, _, _| panic!("a bug in Bridge"), "Bridge failed"),
    ] {
        let world = World::new(Scripted::new(act, agreeable));
        let started = start(&world.core, &world.params()).unwrap();
        let detail = world.finished(&started.run_id);
        assert_eq!((detail.run.status, detail.results[0].verdict), (BenchRunStatus::Completed, Some(BenchVerdict::InfraError)));
        assert!(detail.results[0].error.as_deref().unwrap().contains(reason), "{:?}", detail.results[0].error);
        assert_eq!((world.copies(), detail.run.report.success_bps), (0, None));
    }
}

#[test]
fn quitting_bridge_stops_the_agent_and_the_next_start_says_interrupted() {
    if !can_isolate() {
        return;
    }
    let scripted = Scripted::new(hangs, agreeable);
    let (heard, stopped) = (scripted.heard.clone(), scripted.stopped.clone());
    let world = World::new(scripted);
    let started = start(&world.core, &world.params()).unwrap();
    world.agent_heard(&heard);
    world.core.retire();
    let began = Instant::now();
    while stopped.lock().unwrap().is_empty() || world.copies() > 0 {
        assert!(began.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(run(&world.core, &started.run_id).unwrap().run.status, BenchRunStatus::Running, "the owner that follows decides");
    recover(&world.core);
    let detail = run(&world.core, &started.run_id).unwrap();
    assert_eq!((detail.run.status, detail.results[0].verdict), (BenchRunStatus::Interrupted, Some(BenchVerdict::InfraError)));
}

#[test]
fn a_bridge_that_stopped_mid_run_says_so_and_deletes_the_copies() {
    let world = World::new(Scripted::new(fixes, agreeable));
    let task = world.task();
    store::insert_run(&lock_db(&world.core), &stored(&task), "now").unwrap();
    store::set_phase(&lock_db(&world.core), "r", &task, BenchPhase::Replaying).unwrap();
    let left = replay::copies_root(&world.core.database_path).join("left/output/demo");
    std::fs::create_dir_all(&left).unwrap();
    recover(&world.core);
    let detail = run(&world.core, "r").unwrap();
    assert_eq!((detail.run.status, detail.results[0].verdict), (BenchRunStatus::Interrupted, Some(BenchVerdict::InfraError)));
    for _ in 0..200 {
        if world.copies() == 0 {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    panic!("the copy is still there");
}
