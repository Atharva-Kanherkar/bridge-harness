use super::*;
use crate::factory::machine::{AutonomyTier, RunCommand, RunStage};
use crate::factory::routing::tests::{catalog, configured};
use crate::factory::store::tests::{agent, at, blueprint_reply, person, solo};
use crate::factory::store::{
    approve_blueprint, create_initiative, get_run, list_audit_events, list_decisions, list_tasks, record_blueprint, schedule, start_run,
    task_log, transition_task, StartRun,
};
use bridge_protocol::messages::{FactoryRun, FactoryTask};

/// $1 per million input tokens and $4 per million output tokens: 1,000
/// input tokens cost 1,000 micro-USD.
fn priced(db: &Connection) -> Pricing {
    for model in ["standard-model", "frontier-model"] {
        crate::usage_pricing::set_price_override(db, model, 1_000_000, 4_000_000, None, None).unwrap();
    }
    Pricing::load(db).unwrap()
}

#[derive(Default, Clone, Copy)]
struct Budgets {
    usd_cents: Option<i64>,
    tokens: Option<i64>,
    runtime_seconds: Option<i64>,
    initiative_usd_cents: Option<i64>,
    project: Option<&'static str>,
}

/// A running build with one dispatched task `a`.
fn run_with(db: &Connection, budgets: Budgets) -> (FactoryRun, FactoryTask) {
    let initiative = create_initiative(db, &solo(), &person(), "I", "G", budgets.initiative_usd_cents, at(0)).unwrap();
    run_in(db, &initiative.id, budgets)
}

fn run_in(db: &Connection, initiative_id: &str, budgets: Budgets) -> (FactoryRun, FactoryTask) {
    let request = StartRun {
        initiative_id: initiative_id.to_owned(),
        autonomy_tier: Some(AutonomyTier::L2),
        budget_usd_cents: budgets.usd_cents,
        budget_tokens: budgets.tokens,
        budget_runtime_seconds: budgets.runtime_seconds,
        project_id: budgets.project.map(str::to_owned),
        ..Default::default()
    };
    let run = start_run(db, &solo(), &person(), &request, &[], at(1)).unwrap();
    let revision = record_blueprint(db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    approve_blueprint(db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(1)).unwrap();
    store::apply_command(db, &solo(), &run.id, &person(), &RunCommand::Advance { to: RunStage::Build }, at(1)).unwrap();
    schedule(db, &solo(), &run.id, &agent(), at(2)).unwrap();
    let task = list_tasks(db, &solo(), &run.id).unwrap().remove(0);
    (get_run(db, &solo(), &run.id).unwrap().unwrap(), task)
}

fn request<'a>(run: &'a FactoryRun, task: &'a FactoryTask, stage: FactoryWorkStage) -> TurnRequest<'a> {
    TurnRequest { run_id: &run.id, task_id: Some(&task.id), stage }
}

fn usage(input: i64, output: i64, runtime_ms: i64) -> TurnUsage {
    TurnUsage { input_tokens: input, output_tokens: output, runtime_ms, ..TurnUsage::default() }
}

/// One permitted build turn that used `spent`.
fn spend(db: &Connection, pricing: &Pricing, run: &FactoryRun, task: &FactoryTask, spent: TurnUsage, now: DateTime<Utc>) {
    let catalog = catalog();
    let rates = Rates { descriptors: &catalog, pricing };
    let permit = begin_turn(db, &solo(), &request(run, task, FactoryWorkStage::Build), rates, &agent(), now).unwrap();
    assert!(finish_turn(db, &solo(), &permit, &spent, pricing, now).unwrap());
}

fn begin(db: &Connection, pricing: &Pricing, run: &FactoryRun, task: &FactoryTask, now: DateTime<Utc>) -> Result<TurnPermit, FactoryError> {
    let catalog = catalog();
    begin_turn(db, &solo(), &request(run, task, FactoryWorkStage::Build), Rates { descriptors: &catalog, pricing }, &agent(), now)
}

fn budget(scope: FactoryBudgetScope, limits: Limits, spent: Spent) -> ScopeBudget {
    ScopeBudget { scope, scope_id: format!("{scope}-1"), limits, spent, monthly: false }
}

fn cards(db: &Connection, run: &FactoryRun, kind: &str) -> usize {
    list_decisions(db, &solo(), &run.id).unwrap().iter().filter(|decision| decision.kind == kind).count()
}

#[test]
fn check_refuses_the_first_scope_and_dimension_that_reached_its_limit() {
    let under = Limits { usd_cents: Some(10), tokens: Some(100), runtime_seconds: Some(60) };
    let spent = Spent { microusd: 99_999, tokens: 99, runtime_ms: 59_999 };
    assert_eq!(check(&[budget(FactoryBudgetScope::Run, under, spent)]), Ok(()), "one under each limit");
    assert_eq!(check(&[budget(FactoryBudgetScope::Run, Limits::default(), Spent { microusd: i64::MAX, tokens: i64::MAX, runtime_ms: i64::MAX })]), Ok(()), "no limits");

    for (spent, dimension, limit, value) in [
        (Spent { microusd: 100_000, ..spent }, FactoryBudgetDimension::Usd, 100_000, 100_000),
        (Spent { tokens: 100, ..spent }, FactoryBudgetDimension::Tokens, 100, 100),
        (Spent { runtime_ms: 60_000, ..spent }, FactoryBudgetDimension::Runtime, 60_000, 60_000),
    ] {
        let refused = check(&[budget(FactoryBudgetScope::Team, under, spent)]).unwrap_err();
        assert_eq!((refused.scope, refused.dimension, refused.limit, refused.spent), (FactoryBudgetScope::Team, dimension, limit, value));
        assert_eq!(refused.scope_id, "team-1");
    }
    // USD is checked before tokens, and scopes in the order given.
    let all = Spent { microusd: 1_000_000, tokens: 1_000, runtime_ms: 100_000 };
    assert_eq!(check(&[budget(FactoryBudgetScope::Run, under, all)]).unwrap_err().dimension, FactoryBudgetDimension::Usd);
    let tokens_only = Limits { tokens: Some(1), ..Limits::default() };
    let order = [budget(FactoryBudgetScope::Run, under, spent), budget(FactoryBudgetScope::Org, tokens_only, all), budget(FactoryBudgetScope::Project, under, all)];
    assert_eq!(check(&order).unwrap_err().scope, FactoryBudgetScope::Org);
    // Zero allows nothing.
    let zero = Limits { runtime_seconds: Some(0), ..Limits::default() };
    assert_eq!(check(&[budget(FactoryBudgetScope::Run, zero, Spent::default())]).unwrap_err().dimension, FactoryBudgetDimension::Runtime);
}

#[test]
fn spend_is_shown_in_cents_rounded_up() {
    assert_eq!([cents_shown(0), cents_shown(1), cents_shown(10_000), cents_shown(10_001), cents_shown(25_000)], [0, 1, 1, 2, 3]);
    assert_eq!(describe(FactoryBudgetDimension::Usd, 1_234_567), "$1.24");
    assert_eq!(describe(FactoryBudgetDimension::Tokens, 1_200), "1200 tokens");
    assert_eq!(describe(FactoryBudgetDimension::Runtime, 61_999), "61s");
    assert_eq!(exceeded_message(FactoryBudgetScope::Run, FactoryBudgetDimension::Usd, 100_000, 120_000), "This run reached its run spend budget: $0.12 of $0.10.");
}

#[test]
fn a_turn_is_permitted_on_its_stages_model_and_writes_nothing() {
    let db = configured();
    let pricing = priced(&db);
    let (run, task) = run_with(&db, Budgets { usd_cents: Some(100), ..Budgets::default() });
    let before = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().len();
    let catalog = catalog();
    let rates = Rates { descriptors: &catalog, pricing: &pricing };
    let build = begin_turn(&db, &solo(), &request(&run, &task, FactoryWorkStage::Build), rates, &agent(), at(3)).unwrap();
    assert_eq!((build.purpose.as_str(), build.provider.as_str(), build.model.as_str()), ("implementer", "provider-a", "standard-model"));
    assert_eq!((build.run_id.as_str(), build.task_id.as_deref(), build.stage), (run.id.as_str(), Some(task.id.as_str()), FactoryWorkStage::Build));
    let shaping = TurnRequest { run_id: &run.id, task_id: None, stage: FactoryWorkStage::Shaping };
    let planner = begin_turn(&db, &solo(), &shaping, rates, &agent(), at(3)).unwrap();
    assert_eq!((planner.purpose.as_str(), planner.model.as_str()), ("planner", "frontier-model"));
    assert_ne!(build.turn_id, planner.turn_id);
    assert_eq!(list_audit_events(&db, &solo(), Some(&run.id)).unwrap().len(), before);
}

#[test]
fn a_finished_turn_is_priced_counted_once_and_audited() {
    let db = configured();
    let pricing = priced(&db);
    let (run, task) = run_with(&db, Budgets::default());
    let catalog = catalog();
    let permit = begin_turn(&db, &solo(), &request(&run, &task, FactoryWorkStage::Build), Rates { descriptors: &catalog, pricing: &pricing }, &agent(), at(3)).unwrap();
    let used = TurnUsage { input_tokens: 3_000, cache_read_tokens: 1_000, cache_write_tokens: 0, output_tokens: 1_000, reported_cost_microusd: None, runtime_ms: 1_500 };
    assert!(finish_turn(&db, &solo(), &permit, &used, &pricing, at(4)).unwrap());
    assert!(!finish_turn(&db, &solo(), &permit, &used, &pricing, at(5)).unwrap(), "the same turn twice counts once");

    // Uncached input 2,000 at $1, cache read 1,000 at the input rate, output 1,000 at $4.
    let cost = 2_000 + 1_000 + 4_000;
    let after = get_run(&db, &solo(), &run.id).unwrap().unwrap();
    assert_eq!((after.spent_microusd, after.spent_usd_cents), (cost, 1));
    assert_eq!((after.spent_input_tokens, after.spent_output_tokens, after.spent_tokens, after.spent_runtime_ms), (3_000, 1_000, 4_000, 1_500));
    let task = list_tasks(&db, &solo(), &run.id).unwrap().remove(0);
    assert_eq!((task.spent_microusd, task.spent_input_tokens, task.spent_output_tokens), (cost, 3_000, 1_000));
    let initiative = store::get_initiative(&db, &solo(), &run.initiative_id).unwrap().unwrap();
    assert_eq!(initiative.spent_usd_cents, 1);
    let spent: Vec<_> = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().into_iter().filter(|event| event.event_kind == "turn_spent").collect();
    assert_eq!(spent.len(), 1);
    assert!(spent[0].payload_json.contains(r#""costSource":"model_priced""#), "{}", spent[0].payload_json);

    // A provider's own figure is used when there is no override for the model.
    let unpriced = TurnPermit { turn_id: "turn-2".into(), model: "unknown-model".into(), ..permit.clone() };
    let reported = TurnUsage { reported_cost_microusd: Some(50_000), ..used };
    assert!(finish_turn(&db, &solo(), &unpriced, &reported, &pricing, at(6)).unwrap());
    assert_eq!(get_run(&db, &solo(), &run.id).unwrap().unwrap().spent_microusd, cost + 50_000);
    // Spend is recorded even once the run stopped: it happened.
    store::apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(7)).unwrap();
    let late = TurnPermit { turn_id: "turn-3".into(), ..permit };
    assert!(finish_turn(&db, &solo(), &late, &used, &pricing, at(8)).unwrap());
}

#[test]
fn usage_must_add_up() {
    let db = configured();
    let pricing = priced(&db);
    let (run, task) = run_with(&db, Budgets::default());
    let permit = begin(&db, &pricing, &run, &task, at(3)).unwrap();
    for bad in [
        TurnUsage { input_tokens: -1, ..TurnUsage::default() },
        TurnUsage { runtime_ms: -1, ..TurnUsage::default() },
        TurnUsage { reported_cost_microusd: Some(-1), ..TurnUsage::default() },
        TurnUsage { input_tokens: 10, cache_read_tokens: 6, cache_write_tokens: 6, ..TurnUsage::default() },
    ] {
        assert_eq!(finish_turn(&db, &solo(), &permit, &bad, &pricing, at(4)).unwrap_err().code(), "invalid", "{bad:?}");
    }
}

#[test]
fn exhausting_tokens_logs_without_blocking_pausing_or_opening_a_card() {
    let db = configured();
    let pricing = priced(&db);
    let (run, task) = run_with(&db, Budgets { tokens: Some(1_000), ..Budgets::default() });
    spend(&db, &pricing, &run, &task, usage(600, 500, 10), at(3));

    let permit = begin(&db, &pricing, &run, &task, at(4)).unwrap();
    assert_eq!(permit.model, "standard-model");
    let still_running = get_run(&db, &solo(), &run.id).unwrap().unwrap();
    assert_eq!(still_running.overlay, RunOverlay::Running);
    assert_eq!(cards(&db, &run, CARD_BUDGET_EXCEEDED), 0);
    let events = list_audit_events(&db, &solo(), Some(&run.id)).unwrap();
    let observed = events.last().unwrap();
    assert_eq!(observed.event_kind, "budget_exceeded");
    assert_eq!(observed.actor_id, "system:budget");
    assert!(observed.payload_json.contains(r#""enforced":false"#), "{}", observed.payload_json);
    assert!(observed.payload_json.contains(r#""scope":"run""#), "{}", observed.payload_json);
    assert!(observed.payload_json.contains(r#""dimension":"tokens""#), "{}", observed.payload_json);
    assert!(observed.payload_json.contains(r#""limit":1000"#), "{}", observed.payload_json);
    assert!(observed.payload_json.contains(r#""spent":1100"#), "{}", observed.payload_json);
    let log = task_log(&db, &solo(), &task.id, 0, 50).unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].stream, FactoryLogStream::System);
    assert_eq!(log[0].text, "This run reached its run token budget: 1100 tokens of 1000 tokens. (observe-only)");

    // A manually paused run is still refused before any budget is read, and audited.
    store::apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Pause, at(5)).unwrap();
    assert_eq!(begin(&db, &pricing, &run, &task, at(6)).unwrap_err().code(), "run_not_running");
    store::verify_audit_chain(&db, &solo().owner_id).unwrap();
}

#[test]
fn exhausting_usd_or_runtime_logs_without_blocking_the_next_turn() {
    let db = configured();
    let pricing = priced(&db);
    let (run, task) = run_with(&db, Budgets { usd_cents: Some(1), ..Budgets::default() });
    spend(&db, &pricing, &run, &task, usage(2_000, 2_000, 10), at(3));
    assert!(begin(&db, &pricing, &run, &task, at(4)).is_ok());
    assert_eq!(get_run(&db, &solo(), &run.id).unwrap().unwrap().overlay, RunOverlay::Running);
    let event = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().pop().unwrap();
    assert_eq!(event.event_kind, "budget_exceeded");
    assert!(event.payload_json.contains(r#""dimension":"usd""#), "{}", event.payload_json);
    assert!(event.payload_json.contains(r#""limit":10000"#), "{}", event.payload_json);
    assert!(event.payload_json.contains(r#""spent":10000"#), "{}", event.payload_json);
    assert!(event.payload_json.contains(r#""enforced":false"#), "{}", event.payload_json);

    let (run, task) = run_with(&db, Budgets { runtime_seconds: Some(60), ..Budgets::default() });
    spend(&db, &pricing, &run, &task, usage(1, 1, 59_999), at(3));
    let before = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().len();
    assert!(begin(&db, &pricing, &run, &task, at(4)).is_ok(), "a millisecond left");
    assert_eq!(list_audit_events(&db, &solo(), Some(&run.id)).unwrap().len(), before);
    spend(&db, &pricing, &run, &task, usage(1, 1, 1), at(5));
    assert!(begin(&db, &pricing, &run, &task, at(6)).is_ok());
    let event = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().pop().unwrap();
    assert_eq!(event.event_kind, "budget_exceeded");
    assert!(event.payload_json.contains(r#""dimension":"runtime""#), "{}", event.payload_json);
    assert!(event.payload_json.contains(r#""enforced":false"#), "{}", event.payload_json);
}

#[test]
fn an_initiative_budget_spans_its_runs() {
    let db = configured();
    let pricing = priced(&db);
    let initiative = create_initiative(&db, &solo(), &person(), "I", "G", Some(1), at(0)).unwrap();
    let (one, a) = run_in(&db, &initiative.id, Budgets::default());
    let (two, b) = run_in(&db, &initiative.id, Budgets::default());
    spend(&db, &pricing, &one, &a, usage(6_000, 1_000, 10), at(3));
    assert!(begin(&db, &pricing, &two, &b, at(4)).is_ok());
    assert_eq!(get_run(&db, &solo(), &two.id).unwrap().unwrap().overlay, RunOverlay::Running);
    let event = list_audit_events(&db, &solo(), Some(&two.id)).unwrap().pop().unwrap();
    assert_eq!(event.event_kind, "budget_exceeded");
    assert!(event.payload_json.contains(r#""scope":"initiative""#), "{}", event.payload_json);
}

#[test]
fn team_org_and_project_limits_count_this_month_only() {
    let db = configured();
    let pricing = priced(&db);
    let (run, task) = run_with(&db, Budgets { project: Some("proj-1"), ..Budgets::default() });
    let limit = store::ScopeLimits { budget_tokens: Some(1_000), ..store::ScopeLimits::default() };
    store::set_scope_limits(&db, &solo(), FactoryScopeKind::Project, "proj-1", &limit, &person(), at(2)).unwrap();
    // Last month's spend does not count.
    let last_month = at(0) - chrono::Duration::days(10);
    spend(&db, &pricing, &run, &task, usage(900, 900, 10), last_month);
    let budgets = scope_budgets(&db, &store::get_run_record(&db, &solo(), &run.id).unwrap().unwrap(), at(3)).unwrap();
    let scopes: Vec<_> = budgets.iter().map(|budget| (budget.scope, budget.monthly)).collect();
    assert_eq!(scopes, [(FactoryBudgetScope::Run, false), (FactoryBudgetScope::Initiative, false), (FactoryBudgetScope::Project, true)]);
    assert_eq!(budgets[2].spent.tokens, 0);
    assert_eq!(budgets[0].spent.tokens, 1_800, "the run's own budget is for its whole life");
    spend(&db, &pricing, &run, &task, usage(500, 500, 10), at(4));
    assert!(begin(&db, &pricing, &run, &task, at(5)).is_ok());
    let event = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().pop().unwrap();
    assert_eq!(event.event_kind, "budget_exceeded");
    assert!(event.payload_json.contains(r#""scope":"project""#), "{}", event.payload_json);
    assert!(event.payload_json.contains(r#""spent":1000"#), "{}", event.payload_json);

    // The owner as a team, and its organization, the same way.
    for (kind, id, scope_name) in [(FactoryScopeKind::Team, "owner-solo", "team"), (FactoryScopeKind::Org, "org-1", "org")] {
        let db = configured();
        let pricing = priced(&db);
        // Same owner as `solo()`, managed by org-1.
        let managed = OwnerScope::new("owner-solo", Some("org-1".into()));
        let initiative = create_initiative(&db, &managed, &person(), "I", "G", None, at(0)).unwrap();
        let (run, task) = run_in(&db, &initiative.id, Budgets::default());
        assert_eq!(run.org_id.as_deref(), Some("org-1"));
        let cap = store::ScopeLimits { budget_usd_cents: Some(1), ..Default::default() };
        store::set_scope_limits(&db, &managed, kind, id, &cap, &person(), at(2)).unwrap();
        spend(&db, &pricing, &run, &task, usage(10_000, 0, 10), at(3));
        assert!(begin(&db, &pricing, &run, &task, at(4)).is_ok());
        let event = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().pop().unwrap();
        assert_eq!(event.event_kind, "budget_exceeded", "{kind}");
        assert!(event.payload_json.contains(&format!(r#""scope":"{scope_name}""#)), "{kind}: {}", event.payload_json);
    }
}

#[test]
fn an_unpriced_model_under_a_usd_budget_is_observed_without_blocking() {
    let db = configured();
    let pricing = Pricing::load(&db).unwrap();
    let (run, task) = run_with(&db, Budgets { usd_cents: Some(500), ..Budgets::default() });
    assert!(begin(&db, &pricing, &run, &task, at(3)).is_ok());
    assert_eq!(get_run(&db, &solo(), &run.id).unwrap().unwrap().overlay, RunOverlay::Running);
    assert_eq!(cards(&db, &run, CARD_BUDGET_UNPRICED), 0);
    let event = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().pop().unwrap();
    assert_eq!(event.event_kind, "budget_unpriced");
    assert!(event.payload_json.contains(r#""model":"standard-model""#), "{}", event.payload_json);
    assert!(event.payload_json.contains(r#""enforced":false"#), "{}", event.payload_json);
    let log = task_log(&db, &solo(), &task.id, 0, 50).unwrap();
    assert_eq!(log.len(), 1);
    assert!(log[0].text.contains("standard-model"), "{}", log[0].text);

    // With no USD limit anywhere, an unpriced model logs nothing.
    let (free, task) = run_with(&db, Budgets { tokens: Some(1_000), ..Budgets::default() });
    let before = list_audit_events(&db, &solo(), Some(&free.id)).unwrap().len();
    assert!(begin(&db, &pricing, &free, &task, at(4)).is_ok());
    assert_eq!(list_audit_events(&db, &solo(), Some(&free.id)).unwrap().len(), before);
}

#[test]
fn a_turn_is_refused_without_a_model_a_live_task_or_the_lease() {
    let db = crate::factory::store::tests::memory_db();
    let pricing = Pricing::bundled_only();
    let (run, task) = run_with(&db, Budgets::default());
    let before = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().len();
    assert_eq!(begin(&db, &pricing, &run, &task, at(3)).unwrap_err().code(), "no_profile");
    assert_eq!(get_run(&db, &solo(), &run.id).unwrap().unwrap().overlay, RunOverlay::Running, "a setup gap is not a budget stop");
    let refused = list_audit_events(&db, &solo(), Some(&run.id)).unwrap();
    assert_eq!(refused.len(), before + 1);
    assert!(refused.last().unwrap().payload_json.contains(r#""attempted":"begin_turn""#));

    let db = configured();
    let pricing = priced(&db);
    let (run, task) = run_with(&db, Budgets::default());
    transition_task(&db, &solo(), &task.id, TaskState::Failed, &agent(), at(3)).unwrap();
    assert_eq!(begin(&db, &pricing, &run, &task, at(4)).unwrap_err().code(), "invalid", "a failed task runs no turns");
    let (other, other_task) = run_with(&db, Budgets::default());
    let catalog = catalog();
    let crossed = TurnRequest { run_id: &run.id, task_id: Some(&other_task.id), stage: FactoryWorkStage::Build };
    assert_eq!(begin_turn(&db, &solo(), &crossed, Rates { descriptors: &catalog, pricing: &pricing }, &agent(), at(4)).unwrap_err().code(), "not_found");
    store::acquire_run_lease(&db, &solo(), &other.id, "worker-2", at(4), chrono::Duration::seconds(60)).unwrap();
    assert_eq!(begin(&db, &pricing, &other, &other_task, at(5)).unwrap_err().code(), "lease_held");
}
