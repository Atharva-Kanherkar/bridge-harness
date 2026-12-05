use super::*;
use crate::factory::store::tests::{agent, at, blueprint_reply, memory_db, person, solo, started};

pub(crate) fn sha(fill: char) -> String {
    fill.to_string().repeat(40)
}

/// A run in build with an approved Blueprint of `tasks`.
pub(crate) fn building(db: &Connection, tasks: &[(&str, &[&str])]) -> (FactoryRun, Vec<FactoryTask>) {
    let run = started(db, &solo(), AutonomyTier::L2);
    let revision = record_blueprint(db, &solo(), &run.id, &agent(), &blueprint_reply(tasks), at(1)).unwrap();
    let (_, tasks) = approve_blueprint(db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(2)).unwrap();
    let run = apply_command(db, &solo(), &run.id, &person(), &RunCommand::Advance { to: RunStage::Build }, at(3)).unwrap();
    (run, tasks)
}

#[test]
fn a_run_starts_on_main_with_nothing_spent_unless_it_names_a_base() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    assert_eq!(run.base_branch, "main");
    assert_eq!((run.spent_microusd, run.spent_input_tokens, run.spent_output_tokens, run.spent_runtime_ms), (0, 0, 0, 0));
    assert_eq!(run.budget_runtime_seconds, None);

    let initiative = run.initiative_id.clone();
    let start = |base: Option<&str>, runtime: Option<i64>| {
        let request = StartRun {
            initiative_id: initiative.clone(),
            base_branch: base.map(str::to_owned),
            budget_runtime_seconds: runtime,
            ..Default::default()
        };
        start_run(&db, &solo(), &person(), &request, &[], at(5))
    };
    let named = start(Some(" release/2026.12 "), Some(3600)).unwrap();
    assert_eq!(named.base_branch, "release/2026.12");
    assert_eq!(named.budget_runtime_seconds, Some(3600));
    for bad in ["factory/x", "a b", ""] {
        assert_eq!(start(Some(bad), None).unwrap_err().code(), "invalid", "{bad:?}");
    }
    assert_eq!(start(None, Some(-1)).unwrap_err().code(), "invalid");
}

#[test]
fn a_new_task_has_no_stack_no_integration_and_nothing_spent() {
    let db = memory_db();
    let (_, tasks) = building(&db, &[("a", &[]), ("b", &["a"])]);
    for task in &tasks {
        assert_eq!(task.integration_state, FactoryIntegrationState::None);
        assert_eq!((task.stacked_on.as_ref(), task.pr_base_branch.as_ref(), task.base_sha.as_ref(), task.verified_sha.as_ref()), (None, None, None, None));
        assert_eq!((task.integration_attempts, task.spent_microusd, task.spent_input_tokens, task.spent_output_tokens), (0, 0, 0, 0));
    }
}

#[test]
fn a_head_is_recorded_only_for_a_task_that_has_one() {
    let db = memory_db();
    let (run, tasks) = building(&db, &[("a", &[]), ("b", &["a"])]);
    let (a, b) = (&tasks[0].id, &tasks[1].id);
    assert_eq!(record_head(&db, &solo(), b, &sha('b'), &sha('0'), &agent(), at(4)).unwrap_err().code(), "invalid", "pending");
    transition_task(&db, &solo(), a, TaskState::Running, &agent(), at(5)).unwrap();
    for (head, base) in [("abc", sha('0')), (&sha('A')[..], sha('0')), (&sha('a')[..], "0".repeat(39)), (&"g".repeat(40)[..], sha('0'))] {
        assert_eq!(record_head(&db, &solo(), a, head, &base, &agent(), at(6)).unwrap_err().code(), "invalid", "{head}");
    }
    let recorded = record_head(&db, &solo(), a, &"c".repeat(64), &sha('0'), &agent(), at(6)).unwrap();
    assert_eq!(recorded.head_sha.as_deref(), Some("c".repeat(64).as_str()), "SHA-256 repositories too");
    assert_eq!(recorded.base_sha, Some(sha('0')));
    let events = list_audit_events(&db, &solo(), Some(&run.id)).unwrap();
    assert!(events.iter().any(|event| event.event_kind == "task_head_recorded" && event.task_id.as_deref() == Some(a.as_str())));

    transition_task(&db, &solo(), a, TaskState::Verifying, &agent(), at(7)).unwrap();
    record_head(&db, &solo(), a, &sha('a'), &sha('0'), &agent(), at(8)).unwrap();
    crate::factory::store::verification_tests::attest_head(&db, a);
    let open = transition_task(&db, &solo(), a, TaskState::PrOpen, &agent(), at(9)).unwrap();
    assert_eq!(open.verified_sha, Some(sha('a')));
    // A new head on the open pull request is not the verified one.
    let moved = record_head(&db, &solo(), a, &sha('d'), &sha('1'), &agent(), at(10)).unwrap();
    assert_eq!((moved.head_sha, moved.verified_sha), (Some(sha('d')), Some(sha('a'))));

    // A stopped run records nothing more.
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(11)).unwrap();
    assert_eq!(record_head(&db, &solo(), a, &sha('e'), &sha('1'), &agent(), at(12)).unwrap_err().code(), "run_terminal");
    // Another owner's task does not exist.
    let theirs = OwnerScope::new("owner-other", None);
    assert_eq!(record_head(&db, &theirs, a, &sha('e'), &sha('1'), &agent(), at(12)).unwrap_err().code(), "not_found");
}

fn ids(tasks: &[FactoryTask]) -> Vec<&str> {
    tasks.iter().map(|task| task.key.as_str()).collect()
}

fn by_key<'a>(tasks: &'a [FactoryTask], key: &str) -> &'a FactoryTask {
    tasks.iter().find(|task| task.key == key).unwrap()
}

/// Take a task from running to an open pull request on `head`.
pub(crate) fn open_pr(db: &Connection, task_id: &str, head: char, base: char, second: i64) {
    transition_task(db, &solo(), task_id, TaskState::Verifying, &agent(), at(second)).unwrap();
    record_head(db, &solo(), task_id, &sha(head), &sha(base), &agent(), at(second)).unwrap();
    crate::factory::store::verification_tests::attest_head(db, task_id);
    transition_task(db, &solo(), task_id, TaskState::PrOpen, &agent(), at(second)).unwrap();
}

#[test]
fn schedule_dispatches_both_roots_then_stacks_the_child_on_the_verified_parent() {
    let db = memory_db();
    let (run, _) = building(&db, &[("a", &[]), ("b", &[]), ("c", &["a"])]);
    let first = schedule(&db, &solo(), &run.id, &agent(), at(10)).unwrap();
    assert_eq!(ids(&first.dispatched), ["a", "b"]);
    for (task, lane) in first.dispatched.iter().zip(["lane-1", "lane-2"]) {
        assert_eq!(task.state, TaskState::Running);
        assert_eq!(task.attempt, 1);
        assert_eq!(task.lane_id.as_deref(), Some(lane));
        assert_eq!(task.branch, Some(format!("factory/{}/{}", run.id, task.key)));
        assert_eq!((task.stack_base_branch.as_deref(), task.pr_base_branch.as_deref(), task.stacked_on.as_ref()), (Some("main"), Some("main"), None));
    }
    let events = list_audit_events(&db, &solo(), Some(&run.id)).unwrap();
    assert_eq!(events.iter().filter(|event| event.event_kind == "task_dispatched").count(), 2);
    assert!(schedule(&db, &solo(), &run.id, &agent(), at(11)).unwrap().plan.is_empty(), "nothing more until a moves");

    let a = &first.dispatched[0];
    open_pr(&db, &a.id, 'a', '0', 12);
    let second = schedule(&db, &solo(), &run.id, &agent(), at(13)).unwrap();
    assert_eq!(ids(&second.dispatched), ["c"]);
    let c = &second.dispatched[0];
    assert_eq!(c.stacked_on.as_deref(), Some("a"));
    assert_eq!(c.stack_base_branch, a.branch);
    assert_eq!(c.pr_base_branch, a.branch);
    assert_eq!(c.lane_id.as_deref(), Some("lane-1"), "a's lane freed when its pull request opened");
    let audit = list_audit_events(&db, &solo(), Some(&run.id)).unwrap();
    let promoted = audit.iter().rev().find(|event| event.event_kind == "task_transitioned" && event.task_id.as_deref() == Some(c.id.as_str())).unwrap();
    assert!(promoted.payload_json.contains(r#""stackedOn":"a""#), "{}", promoted.payload_json);
    verify_audit_chain(&db, &solo().owner_id).unwrap();
}

#[test]
fn schedule_leaves_a_run_alone_unless_it_is_building_and_running() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let revision = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(2)).unwrap();
    let before = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().len();
    assert!(schedule(&db, &solo(), &run.id, &agent(), at(3)).unwrap().plan.is_empty(), "still at the Blueprint stage");
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Advance { to: RunStage::Build }, at(4)).unwrap();
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Pause, at(5)).unwrap();
    assert!(schedule(&db, &solo(), &run.id, &agent(), at(6)).unwrap().plan.is_empty(), "paused");
    assert_eq!(list_audit_events(&db, &solo(), Some(&run.id)).unwrap().len(), before + 2, "only the advance and the pause");
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Resume, at(7)).unwrap();
    // Another worker's live lease: refused and audited.
    acquire_run_lease(&db, &solo(), &run.id, "worker-2", at(8), chrono::Duration::seconds(60)).unwrap();
    assert_eq!(schedule(&db, &solo(), &run.id, &agent(), at(9)).unwrap_err().code(), "lease_held");
    let (_, lease) = acquire_run_lease(&db, &solo(), &run.id, "worker-2", at(9), chrono::Duration::seconds(60)).unwrap();
    let worker = Actor::System("worker-2".into());
    assert_eq!(ids(&schedule(&db, &solo(), &run.id, (&worker, &lease), at(10)).unwrap().dispatched), ["a"]);
    // Another owner's run does not exist.
    assert_eq!(schedule(&db, &OwnerScope::new("owner-other", None), &run.id, &agent(), at(11)).unwrap_err().code(), "not_found");
}

#[test]
fn the_run_policy_and_a_project_cap_bound_dispatch_across_runs() {
    let db = memory_db();
    let layers = [crate::factory::policy_merge::PolicyLayer {
        kind: crate::factory::policy_merge::PolicyLayerKind::Team,
        source: "team".into(),
        constraints: crate::factory::policy_merge::PolicyConstraints { max_parallel_tasks: Some(2), ..Default::default() },
    }];
    let initiative = create_initiative(&db, &solo(), &person(), "I", "G", None, at(0)).unwrap();
    let start = |second| {
        let request = StartRun { initiative_id: initiative.id.clone(), autonomy_tier: Some(AutonomyTier::L2), project_id: Some("proj-1".into()), ..Default::default() };
        let run = start_run(&db, &solo(), &person(), &request, &layers, at(second)).unwrap();
        let reply = blueprint_reply(&[("a", &[]), ("b", &[]), ("c", &[])]);
        let revision = record_blueprint(&db, &solo(), &run.id, &agent(), &reply, at(second)).unwrap();
        approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(second)).unwrap();
        apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Advance { to: RunStage::Build }, at(second)).unwrap()
    };
    let (one, two) = (start(1), start(2));
    assert_eq!(schedule(&db, &solo(), &one.id, &agent(), at(3)).unwrap().dispatched.len(), 2, "the policy allows two");

    set_scope_limits(&db, &solo(), FactoryScopeKind::Project, "proj-1", &ScopeLimits { max_parallel_tasks: Some(3), ..Default::default() }, &person(), at(4)).unwrap();
    let record = get_run_record(&db, &solo(), &two.id).unwrap().unwrap();
    assert_eq!(lane_caps(&db, &record).unwrap().project, Some(ScopeCap { cap: 3, active: 2 }));
    assert_eq!(schedule(&db, &solo(), &two.id, &agent(), at(5)).unwrap().dispatched.len(), 1, "the project has one lane left");
    assert!(schedule(&db, &solo(), &two.id, &agent(), at(6)).unwrap().plan.is_empty());
}

#[test]
fn a_cancelled_task_cancels_its_chain_in_one_pass() {
    let db = memory_db();
    let (run, tasks) = building(&db, &[("a", &[]), ("b", &["a"]), ("c", &["b"]), ("d", &[])]);
    transition_task(&db, &solo(), &by_key(&tasks, "a").id, TaskState::Cancelled, &person(), at(4)).unwrap();
    let pass = schedule(&db, &solo(), &run.id, &agent(), at(5)).unwrap();
    assert_eq!(pass.plan.cancel.len(), 2);
    assert_eq!(ids(&pass.dispatched), ["d"]);
    let after = list_tasks(&db, &solo(), &run.id).unwrap();
    assert_eq!(by_key(&after, "b").state, TaskState::Cancelled);
    assert_eq!(by_key(&after, "c").state, TaskState::Cancelled);
}

#[test]
fn a_pull_request_is_recorded_only_for_a_verified_branch() {
    let db = memory_db();
    let (run, tasks) = building(&db, &[("a", &[]), ("b", &[])]);
    let a = &by_key(&tasks, "a").id;
    let url = "https://github.com/acme/app/pull/7";
    assert_eq!(record_pull_request(&db, &solo(), a, 7, url, &agent(), at(4)).unwrap_err().code(), "invalid", "ready, no branch");
    schedule(&db, &solo(), &run.id, &agent(), at(5)).unwrap();
    assert_eq!(record_pull_request(&db, &solo(), a, 7, url, &agent(), at(6)).unwrap_err().code(), "invalid", "still running");
    transition_task(&db, &solo(), a, TaskState::Verifying, &agent(), at(7)).unwrap();
    assert_eq!(record_pull_request(&db, &solo(), a, 0, url, &agent(), at(8)).unwrap_err().code(), "invalid");
    assert_eq!(record_pull_request(&db, &solo(), a, 7, "http://x", &agent(), at(8)).unwrap_err().code(), "invalid");
    let recorded = record_pull_request(&db, &solo(), a, 7, url, &agent(), at(8)).unwrap();
    assert_eq!((recorded.pr_number, recorded.pr_url.as_deref()), (Some(7), Some(url)));
}

#[test]
fn a_live_task_owns_its_pull_request_and_its_head_until_it_or_its_run_finishes() {
    let db = memory_db();
    let (run, tasks) = building(&db, &[("a", &[])]);
    let a = &by_key(&tasks, "a").id;
    let owns = |number: u64, head: &str| owns_pull_request(&db, "github.com", "Acme", "App", number, head).unwrap();
    assert!(!owns(7, &sha('a')), "ready: no branch, no pull request");
    schedule(&db, &solo(), &run.id, &agent(), at(5)).unwrap();
    open_pr(&db, a, 'a', '0', 6);
    record_pull_request(&db, &solo(), a, 7, "https://github.com/acme/app/pull/7", &agent(), at(7)).unwrap();
    assert!(owns(7, "other"), "by repository and number, case-insensitively");
    assert!(owns(8, &sha('a')), "by head");
    assert!(!owns(8, "other") && !owns(8, ""));
    assert!(!owns_pull_request(&db, "github.com", "acme", "api", 7, "other").unwrap(), "another repository");
    assert!(!owns_pull_request(&db, "ghe.example", "acme", "app", 7, "other").unwrap(), "another host");
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(8)).unwrap();
    assert!(!owns(7, &sha('a')), "a stopped run owns nothing");
}

#[test]
fn scope_limits_round_trip_clear_and_are_audited() {
    let db = memory_db();
    let org = OwnerScope::new("owner-org", Some("org-1".into()));
    assert!(scope_limits(&db, FactoryScopeKind::Org, "org-1").unwrap().is_empty());
    let limits = ScopeLimits { budget_usd_cents: Some(5_000), budget_tokens: Some(1_000_000), budget_runtime_seconds: Some(3_600), max_parallel_tasks: Some(4) };
    set_scope_limits(&db, &org, FactoryScopeKind::Org, "org-1", &limits, &person(), at(1)).unwrap();
    assert_eq!(scope_limits(&db, FactoryScopeKind::Org, "org-1").unwrap(), limits);
    assert!(scope_limits(&db, FactoryScopeKind::Team, "org-1").unwrap().is_empty(), "keyed by kind too");
    set_scope_limits(&db, &org, FactoryScopeKind::Org, "org-1", &ScopeLimits::default(), &person(), at(2)).unwrap();
    assert!(scope_limits(&db, FactoryScopeKind::Org, "org-1").unwrap().is_empty());
    let negative = ScopeLimits { budget_tokens: Some(-1), ..Default::default() };
    assert_eq!(set_scope_limits(&db, &org, FactoryScopeKind::Org, "org-1", &negative, &person(), at(3)).unwrap_err().code(), "invalid");
    assert_eq!(set_scope_limits(&db, &org, FactoryScopeKind::Org, " ", &limits, &person(), at(3)).unwrap_err().code(), "invalid");
    let kinds: Vec<String> = list_audit_events(&db, &org, None).unwrap().into_iter().map(|event| event.event_kind).collect();
    assert_eq!(kinds, ["scope_limits_set", "scope_limits_set"]);
}

#[test]
fn a_task_log_pages_cuts_and_keeps_the_newest_lines() {
    let db = memory_db();
    let (_, tasks) = building(&db, &[("a", &[])]);
    let a = &tasks[0].id;
    assert_eq!(append_task_log(&db, &solo(), a, FactoryLogStream::Builder, "one\u{1b}[31m\ttab", at(1)).unwrap(), 1);
    append_task_log(&db, &solo(), a, FactoryLogStream::System, &"x".repeat(MAX_TASK_LOG_LINE_CHARS + 10), at(2)).unwrap();
    let lines = task_log(&db, &solo(), a, 0, 10).unwrap();
    assert_eq!(lines[0].text, "one[31m\ttab", "control characters other than tab are dropped");
    assert_eq!(lines[0].stream, FactoryLogStream::Builder);
    assert_eq!(lines[1].text.chars().count(), MAX_TASK_LOG_LINE_CHARS);
    assert_eq!(task_log(&db, &solo(), a, 1, 10).unwrap().len(), 1, "after a sequence number");
    for n in 0..MAX_TASK_LOG_LINES {
        append_task_log(&db, &solo(), a, FactoryLogStream::Builder, &n.to_string(), at(3)).unwrap();
    }
    let first = task_log(&db, &solo(), a, 0, MAX_TASK_LOG_PAGE + 100).unwrap();
    assert_eq!(first.len(), MAX_TASK_LOG_PAGE, "one page at most");
    assert_eq!(first[0].seq, 3, "the two oldest were dropped");
    let count: i64 = db.query_row("SELECT COUNT(*) FROM factory_task_log WHERE task_id = ?1", params![a], |row| row.get(0)).unwrap();
    assert_eq!(count, MAX_TASK_LOG_LINES);
    let theirs = OwnerScope::new("owner-other", None);
    assert_eq!(task_log(&db, &theirs, a, 0, 10).unwrap_err().code(), "not_found");
    assert_eq!(append_task_log(&db, &theirs, a, FactoryLogStream::Builder, "x", at(4)).unwrap_err().code(), "not_found");
}
