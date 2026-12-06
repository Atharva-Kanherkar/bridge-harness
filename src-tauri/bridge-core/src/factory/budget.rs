//! The hard budget gate every Factory model turn passes first.
//!
//! [`begin_turn`] checks spend against every scope the run counts against
//! (the run, its initiative, and the monthly limits of its team, organization
//! and project) before any model is called. A turn may overshoot; the next
//! one is refused. A refusal pauses the run, opens one decision card and is
//! audited, so a runaway run stops cleanly instead of failing mid-turn.
//! [`finish_turn`] prices what a turn used with `usage_pricing` and adds it
//! to the ledger and the counters, once per turn.

use bridge_protocol::messages::{FactoryBudgetDimension, FactoryBudgetScope, FactoryScopeKind, FactoryWorkStage};
use chrono::{DateTime, Datelike, TimeZone, Utc};
use rusqlite::{params, Connection};
use serde_json::json;

use crate::analytics::TokenUsage;
use crate::model::AdapterDescriptor;
use crate::usage_pricing::Pricing;

use super::machine::{Actor, RunCommand, RunOverlay, TaskState};
use super::routing;
use super::store::{self, Caller, FactoryError, NewDecision, OwnerScope, RunRecord};

/// Micro-USD in one cent.
pub const MICROUSD_PER_CENT: i64 = 10_000;
/// The actor a budget stop is recorded as.
pub const BUDGET_ACTOR: &str = "budget";
pub const CARD_BUDGET_EXCEEDED: &str = "budget_exceeded";
pub const CARD_BUDGET_UNPRICED: &str = "budget_unpriced";

/// What a scope may use. `None` is unlimited.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Limits {
    pub usd_cents: Option<i64>,
    pub tokens: Option<i64>,
    pub runtime_seconds: Option<i64>,
}

impl Limits {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// What a scope used.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Spent {
    pub microusd: i64,
    /// Input plus output.
    pub tokens: i64,
    pub runtime_ms: i64,
}

/// One scope's limits and spend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeBudget {
    pub scope: FactoryBudgetScope,
    pub scope_id: String,
    pub limits: Limits,
    pub spent: Spent,
    /// Whether spend counts from the start of the month (team, organization,
    /// project) rather than for the scope's whole life.
    pub monthly: bool,
}

/// The first limit a scope reached, in the dimension's own unit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Exceeded {
    pub scope: FactoryBudgetScope,
    pub scope_id: String,
    pub dimension: FactoryBudgetDimension,
    /// Micro-USD, tokens or milliseconds.
    pub limit: i64,
    pub spent: i64,
}

/// Each dimension's limit and spend in the same unit.
fn dimensions(budget: &ScopeBudget) -> [(FactoryBudgetDimension, Option<i64>, i64); 3] {
    let limits = budget.limits;
    [
        (FactoryBudgetDimension::Usd, limits.usd_cents.map(|cents| cents.saturating_mul(MICROUSD_PER_CENT)), budget.spent.microusd),
        (FactoryBudgetDimension::Tokens, limits.tokens, budget.spent.tokens),
        (FactoryBudgetDimension::Runtime, limits.runtime_seconds.map(|seconds| seconds.saturating_mul(1_000)), budget.spent.runtime_ms),
    ]
}

/// Pure: the first scope, in the order given, whose spend reached a limit in
/// any dimension (USD, then tokens, then runtime). A limit of zero allows
/// nothing.
pub fn check(budgets: &[ScopeBudget]) -> Result<(), Exceeded> {
    for budget in budgets {
        for (dimension, limit, spent) in dimensions(budget) {
            if let Some(limit) = limit {
                if spent >= limit {
                    return Err(Exceeded { scope: budget.scope, scope_id: budget.scope_id.clone(), dimension, limit, spent });
                }
            }
        }
    }
    Ok(())
}

/// Whole cents, rounded up, so a shown spend never reads under a limit the
/// gate already enforces.
pub fn cents_shown(microusd: i64) -> i64 {
    microusd.saturating_add(MICROUSD_PER_CENT - 1).div_euclid(MICROUSD_PER_CENT)
}

/// A value in a dimension's unit, as a person reads it.
pub fn describe(dimension: FactoryBudgetDimension, value: i64) -> String {
    match dimension {
        FactoryBudgetDimension::Usd => {
            let cents = cents_shown(value);
            format!("${}.{:02}", cents / 100, cents % 100)
        }
        FactoryBudgetDimension::Tokens => format!("{value} tokens"),
        FactoryBudgetDimension::Runtime => format!("{}s", value / 1_000),
    }
}

fn dimension_name(dimension: FactoryBudgetDimension) -> &'static str {
    match dimension {
        FactoryBudgetDimension::Usd => "spend",
        FactoryBudgetDimension::Tokens => "token",
        FactoryBudgetDimension::Runtime => "runtime",
    }
}

pub fn exceeded_message(scope: FactoryBudgetScope, dimension: FactoryBudgetDimension, limit: i64, spent: i64) -> String {
    format!(
        "This run reached its {scope} {} budget: {} of {}.",
        dimension_name(dimension),
        describe(dimension, spent),
        describe(dimension, limit)
    )
}

fn month_start(now: DateTime<Utc>) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(now.year(), now.month(), 1, 0, 0, 0).single().unwrap_or(now)
}

/// Ledger spend where `column` is `id`, since `since` when given.
fn ledger_spent(db: &Connection, column: &str, id: &str, since: Option<&str>) -> Result<Spent, FactoryError> {
    Ok(db.query_row(
        &format!(
            "SELECT COALESCE(SUM(COALESCE(cost_microusd, 0)), 0), COALESCE(SUM(input_tokens + output_tokens), 0), COALESCE(SUM(runtime_ms), 0)
             FROM factory_spend WHERE {column} = ?1 AND (?2 IS NULL OR created_at >= ?2)"
        ),
        params![id, since],
        |row| Ok(Spent { microusd: row.get(0)?, tokens: row.get(1)?, runtime_ms: row.get(2)? }),
    )?)
}

/// Every scope `record`'s run counts against, in gate order: the run and its
/// initiative always, then team, organization and project when they have
/// limits.
pub fn scope_budgets(db: &Connection, record: &RunRecord, now: DateTime<Utc>) -> Result<Vec<ScopeBudget>, FactoryError> {
    let run = &record.run;
    let initiative = store::get_initiative(db, &record.scope(), &run.initiative_id)?.ok_or(FactoryError::NotFound { what: "initiative" })?;
    let mut budgets = vec![
        ScopeBudget {
            scope: FactoryBudgetScope::Run,
            scope_id: run.id.clone(),
            limits: Limits { usd_cents: run.budget_usd_cents, tokens: run.budget_tokens, runtime_seconds: run.budget_runtime_seconds },
            spent: Spent {
                microusd: run.spent_microusd,
                tokens: run.spent_input_tokens.saturating_add(run.spent_output_tokens),
                runtime_ms: run.spent_runtime_ms,
            },
            monthly: false,
        },
        ScopeBudget {
            scope: FactoryBudgetScope::Initiative,
            scope_id: initiative.id.clone(),
            limits: Limits { usd_cents: initiative.budget_usd_cents, ..Limits::default() },
            spent: ledger_spent(db, "initiative_id", &initiative.id, None)?,
            monthly: false,
        },
    ];
    let since = store::stamp(month_start(now));
    for (kind, scope_id) in store::run_scopes(run) {
        let limits = store::scope_limits(db, kind, &scope_id)?;
        let limits = Limits { usd_cents: limits.budget_usd_cents, tokens: limits.budget_tokens, runtime_seconds: limits.budget_runtime_seconds };
        if limits.is_empty() {
            continue;
        }
        let (scope, column) = match kind {
            FactoryScopeKind::Team => (FactoryBudgetScope::Team, "owner_id"),
            FactoryScopeKind::Org => (FactoryBudgetScope::Org, "org_id"),
            FactoryScopeKind::Project => (FactoryBudgetScope::Project, "project_id"),
        };
        let spent = ledger_spent(db, column, &scope_id, Some(&since))?;
        budgets.push(ScopeBudget { scope, scope_id, limits, spent, monthly: true });
    }
    Ok(budgets)
}

/// What a turn is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnRequest<'a> {
    pub run_id: &'a str,
    pub task_id: Option<&'a str>,
    pub stage: FactoryWorkStage,
}

/// What routing and pricing read: the adapters available now and the rates.
#[derive(Clone, Copy)]
pub struct Rates<'a> {
    pub descriptors: &'a [AdapterDescriptor],
    pub pricing: &'a Pricing,
}

/// Leave to run one model turn, on the model its stage routes to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnPermit {
    pub turn_id: String,
    pub run_id: String,
    pub task_id: Option<String>,
    pub stage: FactoryWorkStage,
    pub purpose: String,
    pub provider: String,
    pub model: String,
}

/// Pause the run, audit why and open one card, all in `tx`.
fn stop_for_budget(
    tx: &Connection,
    record: &RunRecord,
    caller: &Caller<'_>,
    task_id: Option<&str>,
    error: &FactoryError,
    card: NewDecision,
    now: DateTime<Utc>,
) -> Result<(), FactoryError> {
    let scope = &record.scope();
    let actor = Actor::System(BUDGET_ACTOR.into());
    let event_kind = error.code();
    store::append_audit_event(tx, scope, Some(&record.run.id), task_id, &actor.label(), event_kind, &json!({"message": error.to_string()}), now)?;
    if record.run.overlay == RunOverlay::Running {
        // A pause is always allowed; the caller's lease, if any, is the one
        // the run is held under.
        let pause = Caller { actor: &actor, lease: caller.lease };
        // A refused pause is audited by the store and changes nothing more.
        let _refused = store::apply_command_in(tx, scope, &record.run.id, pause, &RunCommand::Pause, now)?;
    }
    store::open_card_in(tx, record, &actor.label(), &card, now)?;
    Ok(())
}

fn exceeded_card(exceeded: &Exceeded, task_id: Option<&str>) -> NewDecision {
    NewDecision {
        task_id: task_id.map(str::to_owned),
        kind: CARD_BUDGET_EXCEEDED.into(),
        question: format!(
            "{} It is paused before its next model turn.",
            exceeded_message(exceeded.scope, exceeded.dimension, exceeded.limit, exceeded.spent)
        ),
        options: vec!["Raise the budget".into(), "Stop the run".into()],
        recommended: None,
        required_role: None,
        required_approvers: Vec::new(),
        codeowners: Vec::new(),
    }
}

fn unpriced_card(model: &str, task_id: Option<&str>) -> NewDecision {
    NewDecision {
        task_id: task_id.map(str::to_owned),
        kind: CARD_BUDGET_UNPRICED.into(),
        question: format!(
            "Bridge has no price for {model}, and this run has a USD budget, so it cannot count what a turn costs. Add a price for the model or route the stage to a priced one, then resume."
        ),
        options: vec!["Add a price".into(), "Stop the run".into()],
        recommended: None,
        required_role: None,
        required_approvers: Vec::new(),
        codeowners: Vec::new(),
    }
}

/// Check every budget before a model turn. The run must be running and the
/// stage must route to a model. Returns a permit, or the refusal: a budget
/// stop (`budget_exceeded`, `budget_unpriced`) also pauses the run and opens
/// a card; any refusal is audited.
pub fn begin_turn<'c>(
    db: &Connection,
    scope: &OwnerScope,
    request: &TurnRequest<'_>,
    rates: Rates<'_>,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<TurnPermit, FactoryError> {
    let caller = caller.into();
    let tx = store::begin(db)?;
    let record = store::require_run(&tx, scope, request.run_id)?;
    let scope = &record.scope();
    let gate = store::check_lease(&record, &caller, now).and_then(|()| {
        let snapshot = record.snapshot();
        if snapshot.is_terminal() {
            return Err(super::machine::Rejection::RunTerminal.into());
        }
        if snapshot.overlay != RunOverlay::Running {
            return Err(super::machine::Rejection::RunNotRunning { overlay: snapshot.overlay }.into());
        }
        if let Some(task_id) = request.task_id {
            let task = store::get_task(&tx, scope, task_id)?.filter(|task| task.run_id == request.run_id);
            let task = task.ok_or(FactoryError::NotFound { what: "task" })?;
            if !matches!(task.state, TaskState::Running | TaskState::Verifying | TaskState::PrOpen) {
                return Err(FactoryError::Invalid(format!("A {} task runs no model turns.", task.state)));
            }
        }
        let route = routing::route(&tx, rates.descriptors, request.stage)?;
        if record.policy.allows_provider(&route.profile.provider) {
            Ok(route)
        } else {
            Err(FactoryError::ProviderNotAllowed { provider: route.profile.provider.clone() })
        }
    });
    let route = match gate {
        Ok(route) => route,
        Err(error) => return store::refuse_turn(tx, scope, request, caller.actor, error, now),
    };
    let budgets = scope_budgets(&tx, &record, now)?;
    let model = route.profile.model.clone();
    let stop = if rates.pricing.lookup_rate(&model).is_none() && budgets.iter().any(|budget| budget.limits.usd_cents.is_some()) {
        Some((FactoryError::BudgetUnpriced { model: model.clone() }, unpriced_card(&model, request.task_id)))
    } else if let Err(exceeded) = check(&budgets) {
        let card = exceeded_card(&exceeded, request.task_id);
        let error = FactoryError::BudgetExceeded { scope: exceeded.scope, dimension: exceeded.dimension, limit: exceeded.limit, spent: exceeded.spent };
        Some((error, card))
    } else {
        None
    };
    if let Some((error, card)) = stop {
        stop_for_budget(&tx, &record, &caller, request.task_id, &error, card, now)?;
        tx.commit()?;
        return Err(error);
    }
    Ok(TurnPermit {
        turn_id: store::new_id(),
        run_id: request.run_id.to_owned(),
        task_id: request.task_id.map(str::to_owned),
        stage: request.stage,
        purpose: route.purpose.as_str().to_owned(),
        provider: route.profile.provider,
        model,
    })
}

/// What one turn used. `input_tokens` counts every input token, cached or
/// not; the cache counts are the parts of it read from or written to cache.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TurnUsage {
    pub input_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub output_tokens: i64,
    /// The provider's own figure, when it reports one.
    pub reported_cost_microusd: Option<i64>,
    pub runtime_ms: i64,
}

/// Record what a permitted turn used: one ledger row, and the task's, run's
/// and initiative's counters, in one transaction. Spend is recorded whatever
/// state the run is in now, since it happened. Returns false when this turn
/// was already recorded.
pub fn finish_turn(
    db: &Connection,
    scope: &OwnerScope,
    permit: &TurnPermit,
    usage: &TurnUsage,
    pricing: &Pricing,
    now: DateTime<Utc>,
) -> Result<bool, FactoryError> {
    let counts = [usage.input_tokens, usage.cache_read_tokens, usage.cache_write_tokens, usage.output_tokens, usage.runtime_ms];
    if counts.iter().any(|count| *count < 0) || usage.reported_cost_microusd.is_some_and(|cost| cost < 0) {
        return Err(FactoryError::Invalid("Turn usage cannot be negative.".into()));
    }
    let cached = usage.cache_read_tokens.saturating_add(usage.cache_write_tokens);
    if cached > usage.input_tokens {
        return Err(FactoryError::Invalid("Cached tokens are part of the input tokens.".into()));
    }
    let tokens = TokenUsage {
        total_input_tokens: Some(usage.input_tokens),
        uncached_input_tokens: Some(usage.input_tokens - cached),
        cache_read_tokens: Some(usage.cache_read_tokens),
        cache_write_tokens: Some(usage.cache_write_tokens),
        output_tokens: Some(usage.output_tokens),
        ..TokenUsage::default()
    };
    let priced = pricing.price(Some(&permit.model), &tokens, usage.reported_cost_microusd);
    let cost = priced.cost_microusd.unwrap_or(0).max(0);
    let tx = store::begin(db)?;
    let record = store::require_run(&tx, scope, &permit.run_id)?;
    let scope = &record.scope();
    let run = &record.run;
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO factory_spend(turn_id, owner_id, org_id, project_id, initiative_id, run_id, task_id, stage, purpose, provider, model,
             input_tokens, output_tokens, cost_microusd, cost_source, runtime_ms, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
        params![
            permit.turn_id,
            run.owner_id,
            run.org_id,
            run.project_id,
            run.initiative_id,
            run.id,
            permit.task_id,
            permit.stage.as_str(),
            permit.purpose,
            permit.provider,
            permit.model,
            usage.input_tokens,
            usage.output_tokens,
            priced.cost_microusd,
            priced.cost_source.as_str(),
            usage.runtime_ms,
            store::stamp(now)
        ],
    )?;
    if inserted == 0 {
        return Ok(false);
    }
    if let Some(task_id) = &permit.task_id {
        tx.execute(
            "UPDATE factory_tasks SET spent_microusd = spent_microusd + ?2, spent_input_tokens = spent_input_tokens + ?3,
                 spent_output_tokens = spent_output_tokens + ?4 WHERE id = ?1",
            params![task_id, cost, usage.input_tokens, usage.output_tokens],
        )?;
    }
    tx.execute(
        "UPDATE factory_runs SET spent_microusd = spent_microusd + ?2, spent_usd_cents = (spent_microusd + ?2 + 9999) / 10000,
             spent_input_tokens = spent_input_tokens + ?3, spent_output_tokens = spent_output_tokens + ?4,
             spent_tokens = spent_tokens + ?3 + ?4, spent_runtime_ms = spent_runtime_ms + ?5
         WHERE id = ?1",
        params![run.id, cost, usage.input_tokens, usage.output_tokens, usage.runtime_ms],
    )?;
    tx.execute(
        "UPDATE factory_initiatives SET spent_microusd = spent_microusd + ?2, spent_usd_cents = (spent_microusd + ?2 + 9999) / 10000 WHERE id = ?1",
        params![run.initiative_id, cost],
    )?;
    let event = store::append_audit_event(
        &tx,
        scope,
        Some(&run.id),
        permit.task_id.as_deref(),
        &Actor::System(BUDGET_ACTOR.into()).label(),
        "turn_spent",
        &json!({
            "turnId": permit.turn_id,
            "stage": permit.stage,
            "provider": permit.provider,
            "model": permit.model,
            "costMicrousd": priced.cost_microusd,
            "costSource": priced.cost_source.as_str(),
            "inputTokens": usage.input_tokens,
            "outputTokens": usage.output_tokens,
            "runtimeMs": usage.runtime_ms,
        }),
        now,
    )?;
    store::notify_run_changed(&tx, scope, &run.id, &event, now)?;
    tx.commit()?;
    Ok(true)
}

#[cfg(test)]
#[path = "budget_tests.rs"]
mod tests;
