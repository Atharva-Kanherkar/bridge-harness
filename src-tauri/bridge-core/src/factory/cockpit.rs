//! What the Run Cockpit shows: one read of a run, its tasks, its lanes, the
//! model each stage runs on, and spend against every budget it is under.

use bridge_protocol::messages as wire;
use bridge_protocol::messages::{FactoryWorkStage, RunCockpitResult};
use chrono::{DateTime, Utc};
use rusqlite::Connection;

use super::budget;
use super::dag::{self, ScopeCap};
use super::routing;
use super::store::{self, FactoryError, OwnerScope};
use crate::model::AdapterDescriptor;
use crate::model_profiles::ProfilePurpose;

/// Lines a `factory/task_log` page holds when the caller names no limit.
pub const DEFAULT_LOG_PAGE: u32 = 200;

/// The Run Cockpit for `run_id`, read in one transaction so the parts agree.
pub fn cockpit(db: &Connection, scope: &OwnerScope, run_id: &str, descriptors: &[AdapterDescriptor], now: DateTime<Utc>) -> Result<RunCockpitResult, FactoryError> {
    let tx = store::begin(db)?;
    let record = store::require_run(&tx, scope, run_id)?;
    let tasks = store::list_tasks(&tx, &record.scope(), run_id)?;
    let caps = store::lane_caps(&tx, &record)?;
    let mut held: Vec<wire::FactoryLane> = tasks
        .iter()
        .filter(|task| dag::holds_lane(task.state))
        .filter_map(|task| task.lane_id.clone().map(|lane_id| wire::FactoryLane { lane_id, task_id: task.id.clone() }))
        .collect();
    held.sort_by(|a, b| a.lane_id.cmp(&b.lane_id));
    let mine = u32::try_from(tasks.iter().filter(|task| dag::holds_lane(task.state)).count()).unwrap_or(u32::MAX);
    // What a shared cap leaves this run: its cap less what other runs hold.
    let left = |cap: ScopeCap| cap.cap.saturating_sub(cap.active.saturating_sub(mine));
    let cap = [Some(caps.run), caps.org.map(left), caps.project.map(left)].into_iter().flatten().min().unwrap_or(0);
    let routes = FactoryWorkStage::ALL
        .iter()
        .map(|&stage| {
            let resolved = routing::route(&tx, descriptors, stage).ok();
            wire::FactoryStageRoute {
                stage,
                purpose: wire_purpose(routing::purpose_for(stage)),
                provider: resolved.as_ref().map(|route| route.profile.provider.clone()),
                model: resolved.map(|route| route.profile.model),
            }
        })
        .collect();
    let budgets = budget::scope_budgets(&tx, &record, now)?
        .into_iter()
        .map(|budget| wire::FactoryScopeSpend {
            scope: budget.scope,
            scope_id: budget.scope_id,
            monthly: budget.monthly,
            limit_usd_cents: budget.limits.usd_cents,
            limit_tokens: budget.limits.tokens,
            limit_runtime_seconds: budget.limits.runtime_seconds,
            spent_microusd: budget.spent.microusd,
            spent_tokens: budget.spent.tokens,
            spent_runtime_ms: budget.spent.runtime_ms,
        })
        .collect();
    let decisions = store::list_decisions(&tx, &record.scope(), run_id)?.into_iter().filter(|decision| decision.answer.is_none()).collect();
    Ok(RunCockpitResult {
        lanes: wire::FactoryLanes { run_cap: caps.run, cap, held },
        run: record.run,
        tasks,
        routes,
        budgets,
        decisions,
    })
}

fn wire_purpose(purpose: ProfilePurpose) -> wire::ProfilePurpose {
    match purpose {
        ProfilePurpose::StandardOrchestrator => wire::ProfilePurpose::StandardOrchestrator,
        ProfilePurpose::PremiumOrchestrator => wire::ProfilePurpose::PremiumOrchestrator,
        ProfilePurpose::Planner => wire::ProfilePurpose::Planner,
        ProfilePurpose::Implementer => wire::ProfilePurpose::Implementer,
        ProfilePurpose::Verifier => wire::ProfilePurpose::Verifier,
        ProfilePurpose::Reviewer => wire::ProfilePurpose::Reviewer,
        ProfilePurpose::Research => wire::ProfilePurpose::Research,
        ProfilePurpose::Documentation => wire::ProfilePurpose::Documentation,
        ProfilePurpose::Evaluator => wire::ProfilePurpose::Evaluator,
    }
}

/// One page of a task's log.
pub fn task_log(db: &Connection, scope: &OwnerScope, params: &wire::TaskLogParams) -> Result<wire::TaskLogResult, FactoryError> {
    let limit = usize::try_from(params.limit.unwrap_or(DEFAULT_LOG_PAGE)).unwrap_or(usize::MAX);
    Ok(wire::TaskLogResult { lines: store::task_log(db, scope, &params.task_id, params.after_seq.unwrap_or(0), limit)? })
}

#[cfg(test)]
#[path = "cockpit_tests.rs"]
mod tests;
