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
