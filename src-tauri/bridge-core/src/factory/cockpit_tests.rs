use super::*;
use crate::factory::routing::tests::{catalog, configured};
use crate::factory::store::scheduling_tests::{building, open_pr};
use crate::factory::store::tests::{agent, at, person, solo};
use crate::factory::store::{schedule, set_scope_limits, ScopeLimits};
use bridge_protocol::messages::{FactoryBudgetScope, FactoryScopeKind};

#[test]
fn the_cockpit_shows_lanes_routes_spend_and_open_decisions() {
    let db = configured();
    let (run, _) = building(&db, &[("a", &[]), ("b", &[]), ("c", &["a"])]);
    let scheduled = schedule(&db, &solo(), &run.id, &agent(), at(5)).unwrap();
    open_pr(&db, &scheduled.dispatched[1].id, 'b', '0', 6);
    let view = cockpit(&db, &solo(), &run.id, &catalog(), at(7)).unwrap();
    assert_eq!(view.run.id, run.id);
    assert_eq!(view.tasks.iter().map(|task| task.key.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
    let a = &scheduled.dispatched[0];
    assert_eq!(view.lanes.held, [wire::FactoryLane { lane_id: "lane-1".into(), task_id: a.id.clone() }], "b's pull request freed its lane");
    assert_eq!(view.lanes.cap, view.lanes.run_cap);
    assert_eq!(view.routes.len(), FactoryWorkStage::ALL.len());
    let route = |stage| view.routes.iter().find(|route| route.stage == stage).unwrap();
    let build = route(FactoryWorkStage::Build);
    assert_eq!((build.purpose, build.model.is_some()), (wire::ProfilePurpose::Implementer, true));
    assert_eq!(route(FactoryWorkStage::Blueprint).purpose, wire::ProfilePurpose::Planner);
    assert_eq!(route(FactoryWorkStage::Verify).purpose, wire::ProfilePurpose::Verifier);
    let scopes: Vec<FactoryBudgetScope> = view.budgets.iter().map(|budget| budget.scope).collect();
    assert_eq!(scopes[..2], [FactoryBudgetScope::Run, FactoryBudgetScope::Initiative]);
    assert!(view.decisions.iter().all(|decision| decision.answer.is_none()));
}

#[test]
fn a_shared_project_cap_lowers_what_the_run_may_hold_and_no_profile_leaves_a_route_empty() {
    let db = crate::factory::store::tests::memory_db();
    let (run, _) = building(&db, &[("a", &[])]);
    db.execute("UPDATE factory_runs SET project_id = 'proj' WHERE id = ?1", [&run.id]).unwrap();
    let cap = ScopeLimits { max_parallel_tasks: Some(1), budget_tokens: Some(500), ..ScopeLimits::default() };
    set_scope_limits(&db, &solo(), FactoryScopeKind::Project, "proj", &cap, &person(), at(4)).unwrap();
    let view = cockpit(&db, &solo(), &run.id, &catalog(), at(5)).unwrap();
    assert_eq!(view.lanes.cap, 1);
    assert!(view.lanes.run_cap >= 1);
    let project = view.budgets.iter().find(|budget| budget.scope == FactoryBudgetScope::Project).unwrap();
    assert_eq!((project.limit_tokens, project.monthly, project.scope_id.as_str()), (Some(500), true, "proj"));
    assert!(view.routes.iter().all(|route| route.model.is_none() && route.provider.is_none()), "nothing is set up in this database");
    assert_eq!(cockpit(&db, &crate::factory::store::OwnerScope::new("owner-other", None), &run.id, &catalog(), at(5)).unwrap_err().code(), "not_found");
}

#[test]
fn a_log_page_defaults_to_two_hundred_lines_from_the_start() {
    let db = crate::factory::store::tests::memory_db();
    let (_, tasks) = building(&db, &[("a", &[])]);
    let id = &tasks[0].id;
    for n in 0..250 {
        crate::factory::store::append_task_log(&db, &solo(), id, wire::FactoryLogStream::System, &format!("line {n}"), at(4)).unwrap();
    }
    let first = task_log(&db, &solo(), &wire::TaskLogParams { task_id: id.clone(), after_seq: None, limit: None }).unwrap();
    assert_eq!(first.lines.len(), DEFAULT_LOG_PAGE as usize);
    assert_eq!(first.lines[0].text, "line 0");
    let after = first.lines.last().unwrap().seq;
    let rest = task_log(&db, &solo(), &wire::TaskLogParams { task_id: id.clone(), after_seq: Some(after), limit: Some(10) }).unwrap();
    assert_eq!(rest.lines.iter().map(|line| line.text.as_str()).collect::<Vec<_>>()[..2], ["line 200", "line 201"]);
    assert_eq!(rest.lines.len(), 10);
}
