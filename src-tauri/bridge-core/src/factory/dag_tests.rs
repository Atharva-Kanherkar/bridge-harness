use super::*;
use bridge_protocol::messages::FactoryRiskClass;

pub(crate) fn task(key: &str, state: TaskState, depends_on: &[&str]) -> FactoryTask {
    FactoryTask {
        id: format!("id-{key}"),
        run_id: "run-1".into(),
        repo_id: None,
        key: key.into(),
        title: key.to_uppercase(),
        risk_class: FactoryRiskClass::Low,
        depends_on: depends_on.iter().map(ToString::to_string).collect(),
        lane_id: None,
        stack_base_branch: None,
        branch: None,
        state,
        attempt: 0,
        max_attempts: 3,
        builder_chat_id: None,
        sandbox_id: None,
        head_sha: None,
        pr_number: None,
        pr_url: None,
        stacked_on: None,
        pr_base_branch: None,
        base_sha: None,
        verified_sha: None,
        integration_state: FactoryIntegrationState::None,
        integration_attempts: 0,
        spent_microusd: 0,
        spent_input_tokens: 0,
        spent_output_tokens: 0,
        updated_at: "2026-12-01T00:00:00.000Z".into(),
    }
}

/// A task whose pull request is open on a verified head.
pub(crate) fn verified(key: &str, depends_on: &[&str]) -> FactoryTask {
    let mut task = task(key, TaskState::PrOpen, depends_on);
    task.branch = Some(task_branch("run-1", key));
    task.head_sha = Some(format!("{key}-head"));
    task.verified_sha = task.head_sha.clone();
    task
}

fn running(key: &str, lane: &str) -> FactoryTask {
    let mut task = task(key, TaskState::Running, &[]);
    task.lane_id = Some(lane.into());
    task.branch = Some(task_branch("run-1", key));
    task
}

fn caps(run: u32) -> LaneCaps {
    LaneCaps { run, org: None, project: None }
}

fn keys(plan: &Plan) -> Vec<&str> {
    plan.dispatch.iter().map(|dispatch| dispatch.key.as_str()).collect()
}

fn ready() -> Readiness {
    Readiness::Ready { stacked_on: None }
}

fn wait(open: &[&str]) -> Readiness {
    Readiness::Wait { open: open.iter().map(ToString::to_string).collect() }
}

#[test]
fn a_task_is_ready_once_every_dependency_merged() {
    let tasks = [task("a", TaskState::Merged, &[]), task("b", TaskState::Merged, &[]), task("c", TaskState::Pending, &["a", "b"])];
    assert_eq!(readiness(&tasks[2], &tasks), ready());
    assert_eq!(readiness(&task("root", TaskState::Pending, &[]), &tasks), ready());
}

#[test]
fn a_task_stacks_on_its_one_open_parent_once_that_parent_is_verified() {
    let child = task("c", TaskState::Pending, &["a", "b"]);
    let tasks = [verified("a", &[]), task("b", TaskState::Merged, &[]), child.clone()];
    assert_eq!(readiness(&child, &tasks), Readiness::Ready { stacked_on: Some("a".into()) });

    // Each part of "verified" is needed.
    let mut moved = verified("a", &[]);
    moved.head_sha = Some("newer".into());
    let mut no_branch = verified("a", &[]);
    no_branch.branch = None;
    let mut no_head = verified("a", &[]);
    no_head.head_sha = None;
    no_head.verified_sha = None;
    let mut rebasing = verified("a", &[]);
    rebasing.integration_state = FactoryIntegrationState::Pending;
    let mut conflicted = verified("a", &[]);
    conflicted.integration_state = FactoryIntegrationState::Conflict;
    let mut verifying = verified("a", &[]);
    verifying.state = TaskState::Verifying;
    for parent in [moved, no_branch, no_head, rebasing, conflicted, verifying] {
        assert!(!has_verified_head(&parent), "{parent:?}");
        let tasks = [parent, task("b", TaskState::Merged, &[]), child.clone()];
        assert_eq!(readiness(&child, &tasks), wait(&["a"]));
    }
}

#[test]
fn two_open_parents_or_a_cross_repository_parent_wait_for_a_merge() {
    let join = task("d", TaskState::Pending, &["b", "c"]);
    let tasks = [verified("b", &[]), verified("c", &[]), join.clone()];
    assert_eq!(readiness(&join, &tasks), wait(&["b", "c"]));

    let mut other_repo = verified("a", &[]);
    other_repo.repo_id = Some("acme/api".into());
    let child = task("c", TaskState::Pending, &["a"]);
    assert_eq!(readiness(&child, &[other_repo.clone(), child.clone()]), wait(&["a"]));
    // The same named repository on both sides stacks.
    let mut same = child.clone();
    same.repo_id = Some("acme/api".into());
    assert_eq!(readiness(&same, &[other_repo, same.clone()]), Readiness::Ready { stacked_on: Some("a".into()) });
    // A key with no task waits.
    let orphan = task("x", TaskState::Pending, &["ghost"]);
    assert_eq!(readiness(&orphan, std::slice::from_ref(&orphan)), wait(&["ghost"]));
}

#[test]
fn a_cancelled_dependency_cancels_whatever_else_is_open() {
    let child = task("c", TaskState::Pending, &["a", "b"]);
    let tasks = [verified("a", &[]), task("b", TaskState::Cancelled, &[]), child.clone()];
    assert_eq!(readiness(&child, &tasks), Readiness::Cancel { cancelled: "b".into() });
}

#[test]
fn the_three_task_dag_runs_both_roots_at_once_then_stacks_the_child() {
    let start = [task("a", TaskState::Ready, &[]), task("b", TaskState::Ready, &[]), task("c", TaskState::Pending, &["a"])];
    let first = plan("run-1", "main", &start, &caps(4));
    assert!(first.promote.is_empty() && first.cancel.is_empty());
    assert_eq!(keys(&first), ["a", "b"]);
    assert_eq!(first.dispatch[0].lane, "lane-1");
    assert_eq!(first.dispatch[1].lane, "lane-2");
    for dispatch in &first.dispatch {
        assert_eq!(dispatch.branch, format!("factory/run-1/{}", dispatch.key));
        assert_eq!((dispatch.start_from.as_str(), dispatch.pr_base.as_str(), dispatch.stacked_on.as_ref()), ("main", "main", None));
    }

    // a's pull request opens on a verified head while b still builds.
    let later = [verified("a", &[]), running("b", "lane-2"), task("c", TaskState::Pending, &["a"])];
    let second = plan("run-1", "main", &later, &caps(4));
    assert_eq!(second.promote, [("id-c".to_owned(), Some("a".to_owned()))]);
    assert_eq!(keys(&second), ["c"]);
    let stacked = &second.dispatch[0];
    assert_eq!(stacked.lane, "lane-1", "a's lane is free once its pull request is open");
    assert_eq!(stacked.start_from, "factory/run-1/a");
    assert_eq!(stacked.pr_base, "factory/run-1/a");
    assert_eq!(stacked.stacked_on.as_deref(), Some("a"));
}

#[test]
fn a_diamond_joins_only_after_one_side_merges() {
    let a_open = [verified("a", &[]), task("b", TaskState::Pending, &["a"]), task("c", TaskState::Pending, &["a"]), task("d", TaskState::Pending, &["b", "c"])];
    let fan_out = plan("run-1", "main", &a_open, &caps(4));
    assert_eq!(keys(&fan_out), ["b", "c"], "both sides stack on a");
    assert!(fan_out.dispatch.iter().all(|dispatch| dispatch.stacked_on.as_deref() == Some("a")));

    let sides_open = [task("a", TaskState::Merged, &[]), verified("b", &["a"]), verified("c", &["a"]), task("d", TaskState::Pending, &["b", "c"])];
    assert!(plan("run-1", "main", &sides_open, &caps(4)).is_empty(), "d cannot stack on two branches");

    let one_merged = [task("a", TaskState::Merged, &[]), task("b", TaskState::Merged, &["a"]), verified("c", &["a"]), task("d", TaskState::Pending, &["b", "c"])];
    let joined = plan("run-1", "main", &one_merged, &caps(4));
    assert_eq!(keys(&joined), ["d"]);
    assert_eq!(joined.dispatch[0].stacked_on.as_deref(), Some("c"));
}

#[test]
fn dispatch_stops_at_the_tightest_cap() {
    let five: Vec<FactoryTask> = ["a", "b", "c", "d", "e"].iter().map(|key| task(key, TaskState::Ready, &[])).collect();
    assert_eq!(keys(&plan("run-1", "main", &five, &caps(2))), ["a", "b"]);
    assert!(plan("run-1", "main", &five, &caps(0)).dispatch.is_empty());

    let mut with_active = five.clone();
    with_active[0] = running("a", "lane-1");
    assert_eq!(keys(&plan("run-1", "main", &with_active, &caps(2))), ["b"], "one lane already held");

    let org = LaneCaps { run: 4, org: Some(ScopeCap { cap: 5, active: 4 }), project: None };
    assert_eq!(keys(&plan("run-1", "main", &five, &org)), ["a"], "other runs of the org hold four lanes");
    let project = LaneCaps { run: 4, org: Some(ScopeCap { cap: 10, active: 0 }), project: Some(ScopeCap { cap: 3, active: 0 }) };
    assert_eq!(keys(&plan("run-1", "main", &five, &project)), ["a", "b", "c"]);
    let full = LaneCaps { run: 4, org: Some(ScopeCap { cap: 2, active: 3 }), project: None };
    assert!(plan("run-1", "main", &five, &full).dispatch.is_empty(), "over its cap: nothing, no underflow");
}

#[test]
fn a_new_task_takes_the_lowest_free_lane() {
    let tasks = [running("a", "lane-1"), running("b", "lane-3"), task("c", TaskState::Ready, &[]), task("d", TaskState::Ready, &[])];
    let lanes: Vec<String> = plan("run-1", "main", &tasks, &caps(8)).dispatch.into_iter().map(|dispatch| dispatch.lane).collect();
    assert_eq!(lanes, ["lane-2", "lane-4"]);
    // A task out of its lane (failed, merged) releases it.
    let mut released = tasks.clone();
    released[0].state = TaskState::Failed;
    assert_eq!(plan("run-1", "main", &released, &caps(8)).dispatch[0].lane, "lane-1");
}

#[test]
fn a_retry_keeps_its_branch_and_is_stacked_afresh() {
    let mut retry = task("c", TaskState::Ready, &["a"]);
    retry.branch = Some("factory/run-1/c".into());
    retry.attempt = 1;
    let merged = [task("a", TaskState::Merged, &[]), retry.clone()];
    let dispatch = &plan("run-1", "trunk", &merged, &caps(1)).dispatch[0];
    assert_eq!(dispatch.branch, "factory/run-1/c");
    assert_eq!((dispatch.start_from.as_str(), dispatch.stacked_on.as_ref()), ("trunk", None), "its parent merged meanwhile");

    // Ready, but its parent's head moved since: it waits, still ready.
    let mut moved = verified("a", &[]);
    moved.head_sha = Some("rebased".into());
    assert!(plan("run-1", "main", &[moved, retry], &caps(1)).is_empty());
}

#[test]
fn a_cancel_cascades_down_the_chain_in_one_plan() {
    let tasks = [
        task("a", TaskState::Cancelled, &[]),
        task("b", TaskState::Ready, &["a"]),
        task("c", TaskState::Pending, &["b"]),
        task("d", TaskState::Pending, &["c"]),
        task("e", TaskState::Ready, &[]),
    ];
    let result = plan("run-1", "main", &tasks, &caps(4));
    assert_eq!(
        result.cancel,
        [("id-b".to_owned(), "a".to_owned()), ("id-c".to_owned(), "b".to_owned()), ("id-d".to_owned(), "c".to_owned())]
    );
    assert_eq!(keys(&result), ["e"]);
    assert!(result.promote.is_empty());
    // A running task is never cancelled by the plan.
    let building = [task("a", TaskState::Cancelled, &[]), running("b", "lane-1")];
    assert!(plan("run-1", "main", &building, &caps(4)).cancel.is_empty());
}

#[test]
fn a_cascade_reaches_a_dependent_listed_before_its_parent() {
    let tasks = [task("c", TaskState::Pending, &["b"]), task("b", TaskState::Pending, &["a"]), task("a", TaskState::Cancelled, &[])];
    let cancelled: Vec<String> = plan("run-1", "main", &tasks, &caps(4)).cancel.into_iter().map(|(id, _)| id).collect();
    assert_eq!(cancelled, ["id-b", "id-c"]);
}

#[test]
fn the_plan_is_deterministic() {
    let tasks = [verified("a", &[]), task("b", TaskState::Pending, &["a"]), task("c", TaskState::Ready, &[]), task("d", TaskState::Pending, &[])];
    assert_eq!(plan("run-1", "main", &tasks, &caps(3)), plan("run-1", "main", &tasks, &caps(3)));
}

#[test]
fn base_branch_names_follow_git() {
    for good in ["main", "release/2026.12", "dev-1", "a.b", "feature/x_y"] {
        assert!(is_valid_base_branch(good), "{good}");
    }
    let long = "a".repeat(201);
    for bad in [
        "", "factory/run/a", "-main", "/main", "main/", "main.", "main.lock", "a..b", "a@{1}", "a//b", "@", "a b", "a~1", "a^", "a:b", "a?",
        "a*", "a[", "a\\b", "a\u{7f}", "x/.hidden", "x/y.lock/z", "ma\u{e9}n", &long,
    ] {
        assert!(!is_valid_base_branch(bad), "{bad:?}");
    }
    assert!(is_valid_base_branch(&"a".repeat(200)));
}
