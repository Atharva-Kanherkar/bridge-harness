//! The store's half of the DAG: applying a scheduling plan, recording what
//! a task pushed, and the limits and logs around them. A child module of
//! `store`, so it shares its transaction, audit and outbox helpers.

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

use bridge_protocol::messages::{FactoryLogStream, FactoryScopeKind, FactoryTaskLogLine};

use super::dag::{Dispatch, LaneCaps, Plan, ScopeCap};
use super::*;

/// The most log lines a task keeps; older ones are dropped.
pub const MAX_TASK_LOG_LINES: i64 = 2_000;
/// The longest log line kept, in characters; longer ones are cut.
pub const MAX_TASK_LOG_LINE_CHARS: usize = 2_000;
/// The most log lines one read returns.
pub const MAX_TASK_LOG_PAGE: usize = 500;

/// A git object name: 40 (SHA-1) or 64 (SHA-256) lowercase hex characters.
pub fn is_commit_sha(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn task_in_run(db: &Connection, scope: &OwnerScope, task_id: &str) -> Result<(FactoryTask, RunRecord), FactoryError> {
    let task = get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    let record = require_run(db, scope, &task.run_id)?;
    Ok((task, record))
}

/// Record the head a task's branch now points at and the base commit it
/// sits on. Only a task that is building, being verified or has its pull
/// request open has a head. A new head on an open pull request is no longer
/// the verified one, so nothing stacks on it until it is verified again.
pub fn record_head<'c>(
    db: &Connection,
    scope: &OwnerScope,
    task_id: &str,
    head_sha: &str,
    base_sha: &str,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<FactoryTask, FactoryError> {
    let caller = caller.into();
    if !is_commit_sha(head_sha) || !is_commit_sha(base_sha) {
        return Err(FactoryError::Invalid("A head and a base are full lowercase commit SHAs.".into()));
    }
    let tx = begin(db)?;
    let (task, record) = task_in_run(&tx, scope, task_id)?;
    let scope = &record.scope();
    let state_ok = matches!(task.state, TaskState::Running | TaskState::Verifying | TaskState::PrOpen);
    let checked = check_lease(&record, &caller, now).and_then(|()| {
        if record.snapshot().is_terminal() {
            return Err(Rejection::RunTerminal.into());
        }
        if !state_ok {
            return Err(FactoryError::Invalid(format!("A {} task has no head to record.", task.state)));
        }
        Ok(())
    });
    if let Err(error) = checked {
        return refuse(tx, scope, Some(&task.run_id), caller.actor, "record_head", error, now);
    }
    tx.execute(
        "UPDATE factory_tasks SET head_sha = ?2, base_sha = ?3, updated_at = ?4 WHERE id = ?1",
        params![task_id, head_sha, base_sha, stamp(now)],
    )?;
    // Whatever is stacked on this branch now sits on an old head.
    crate::factory::integrator::mark_after_head(&tx, &record, &task, head_sha, &caller.actor.label(), now)?;
    let event = append_audit_event(
        &tx,
        scope,
        Some(&task.run_id),
        Some(task_id),
        &caller.actor.label(),
        "task_head_recorded",
        &json!({"headSha": head_sha, "baseSha": base_sha, "previousHeadSha": task.head_sha}),
        now,
    )?;
    notify_run_changed(&tx, scope, &task.run_id, &event, now)?;
    tx.commit()?;
    get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })
}

// ---------------------------------------------------------------------------
// Scheduling

/// What a team, organization or project may use across all its runs. `None`
/// is unlimited. Budgets are per calendar month (UTC).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ScopeLimits {
    pub budget_usd_cents: Option<i64>,
    pub budget_tokens: Option<i64>,
    pub budget_runtime_seconds: Option<i64>,
    pub max_parallel_tasks: Option<u32>,
}

impl ScopeLimits {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// Set (or clear, with all `None`) a scope's limits. Audited on `audit`'s
/// chain: the owner that manages the scope.
pub fn set_scope_limits(
    db: &Connection,
    audit: &OwnerScope,
    kind: FactoryScopeKind,
    scope_id: &str,
    limits: &ScopeLimits,
    actor: &Actor,
    now: DateTime<Utc>,
) -> Result<(), FactoryError> {
    let scope_id = clean_text("scope id", scope_id, MAX_REF_CHARS)?;
    for (field, value) in [
        ("budgetUsdCents", limits.budget_usd_cents),
        ("budgetTokens", limits.budget_tokens),
        ("budgetRuntimeSeconds", limits.budget_runtime_seconds),
    ] {
        non_negative(field, value)?;
    }
    let tx = begin(db)?;
    if limits.is_empty() {
        tx.execute("DELETE FROM factory_scope_limits WHERE scope_kind = ?1 AND scope_id = ?2", params![kind.as_str(), scope_id])?;
    } else {
        tx.execute(
            "INSERT INTO factory_scope_limits(scope_kind, scope_id, budget_usd_cents, budget_tokens, budget_runtime_seconds, max_parallel_tasks, set_by, updated_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(scope_kind, scope_id) DO UPDATE SET budget_usd_cents = ?3, budget_tokens = ?4, budget_runtime_seconds = ?5,
                 max_parallel_tasks = ?6, set_by = ?7, updated_at = ?8",
            params![
                kind.as_str(),
                scope_id,
                limits.budget_usd_cents,
                limits.budget_tokens,
                limits.budget_runtime_seconds,
                limits.max_parallel_tasks,
                actor.label(),
                stamp(now)
            ],
        )?;
    }
    append_audit_event(
        &tx,
        audit,
        None,
        None,
        &actor.label(),
        "scope_limits_set",
        &json!({
            "scopeKind": kind,
            "scopeId": scope_id,
            "budgetUsdCents": limits.budget_usd_cents,
            "budgetTokens": limits.budget_tokens,
            "budgetRuntimeSeconds": limits.budget_runtime_seconds,
            "maxParallelTasks": limits.max_parallel_tasks,
        }),
        now,
    )?;
    tx.commit()?;
    Ok(())
}

pub fn scope_limits(db: &Connection, kind: FactoryScopeKind, scope_id: &str) -> Result<ScopeLimits, FactoryError> {
    Ok(db
        .query_row(
            "SELECT budget_usd_cents, budget_tokens, budget_runtime_seconds, max_parallel_tasks FROM factory_scope_limits
             WHERE scope_kind = ?1 AND scope_id = ?2",
            params![kind.as_str(), scope_id],
            |row| {
                Ok(ScopeLimits {
                    budget_usd_cents: row.get(0)?,
                    budget_tokens: row.get(1)?,
                    budget_runtime_seconds: row.get(2)?,
                    max_parallel_tasks: row.get(3)?,
                })
            },
        )
        .optional()?
        .unwrap_or_default())
}

/// The scopes a run counts against, besides itself and its initiative: its
/// owner as a team, its organization and its project, each when it has one.
pub fn run_scopes(run: &FactoryRun) -> Vec<(FactoryScopeKind, String)> {
    let mut scopes = vec![(FactoryScopeKind::Team, run.owner_id.clone())];
    if let Some(org) = &run.org_id {
        scopes.push((FactoryScopeKind::Org, org.clone()));
    }
    if let Some(project) = &run.project_id {
        scopes.push((FactoryScopeKind::Project, project.clone()));
    }
    scopes
}

/// Tasks holding a lane across every run of an organization or project.
fn active_lanes(db: &Connection, kind: FactoryScopeKind, scope_id: &str) -> Result<u32, FactoryError> {
    let column = match kind {
        FactoryScopeKind::Team => "r.owner_id",
        FactoryScopeKind::Org => "r.org_id",
        FactoryScopeKind::Project => "r.project_id",
    };
    let count: i64 = db.query_row(
        &format!(
            "SELECT COUNT(*) FROM factory_tasks t JOIN factory_runs r ON r.id = t.run_id
             WHERE {column} = ?1 AND t.state IN ('running', 'verifying')"
        ),
        params![scope_id],
        |row| row.get(0),
    )?;
    Ok(u32::try_from(count).unwrap_or(u32::MAX))
}

fn scope_cap(db: &Connection, kind: FactoryScopeKind, scope_id: Option<&str>) -> Result<Option<ScopeCap>, FactoryError> {
    let Some(scope_id) = scope_id else { return Ok(None) };
    let Some(cap) = scope_limits(db, kind, scope_id)?.max_parallel_tasks else { return Ok(None) };
    Ok(Some(ScopeCap { cap, active: active_lanes(db, kind, scope_id)? }))
}

/// The lane caps on a run: its policy's, and its organization's and
/// project's across their runs.
pub fn lane_caps(db: &Connection, record: &RunRecord) -> Result<LaneCaps, FactoryError> {
    Ok(LaneCaps {
        run: record.policy.max_parallel_tasks,
        org: scope_cap(db, FactoryScopeKind::Org, record.run.org_id.as_deref())?,
        project: scope_cap(db, FactoryScopeKind::Project, record.run.project_id.as_deref())?,
    })
}

/// A run that tasks may be dispatched in: building and running.
pub fn is_schedulable(record: &RunRecord) -> bool {
    let snapshot = record.snapshot();
    !snapshot.is_terminal() && snapshot.stage == RunStage::Build && snapshot.overlay == RunOverlay::Running
}

/// What one scheduling pass changed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Scheduled {
    pub plan: Plan,
    /// The dispatched tasks as stored, in dispatch order.
    pub dispatched: Vec<FactoryTask>,
}

fn apply_dispatch(tx: &Connection, task: &FactoryTask, dispatch: &Dispatch, at: &str) -> Result<u32, FactoryError> {
    machine::task_transition(task.state, TaskState::Running, task.attempt, task.max_attempts)?;
    let attempt = task.attempt + 1;
    tx.execute(
        "UPDATE factory_tasks SET state = 'running', attempt = ?2, lane_id = ?3, branch = ?4, stack_base_branch = ?5, pr_base_branch = ?6,
             stacked_on = ?7, updated_at = ?8
         WHERE id = ?1",
        params![task.id, attempt, dispatch.lane, dispatch.branch, dispatch.start_from, dispatch.pr_base, dispatch.stacked_on, at],
    )?;
    Ok(attempt)
}

/// Plan and apply one scheduling pass for a run, all or nothing: cascading
/// cancels, promotions and dispatches, each audited, with one `run_changed`.
/// A run that is not building and running is left alone.
pub fn schedule<'c>(
    db: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<Scheduled, FactoryError> {
    let caller = caller.into();
    let actor = caller.actor.label();
    let tx = begin(db)?;
    let record = require_run(&tx, scope, run_id)?;
    let scope = &record.scope();
    if let Err(error) = check_lease(&record, &caller, now) {
        return refuse(tx, scope, Some(run_id), caller.actor, "schedule", error, now);
    }
    if !is_schedulable(&record) {
        return Ok(Scheduled::default());
    }
    let tasks = list_tasks(&tx, scope, run_id)?;
    let plan = dag::plan(run_id, &record.run.base_branch, &tasks, &lane_caps(&tx, &record)?);
    if plan.is_empty() {
        return Ok(Scheduled { plan, dispatched: Vec::new() });
    }
    let find = |id: &str| tasks.iter().find(|task| task.id == id).ok_or(FactoryError::NotFound { what: "task" });
    let at = stamp(now);
    let mut last = None;
    for (id, cancelled) in &plan.cancel {
        let task = find(id)?;
        machine::task_transition(task.state, TaskState::Cancelled, task.attempt, task.max_attempts)?;
        tx.execute("UPDATE factory_tasks SET state = 'cancelled', updated_at = ?2 WHERE id = ?1", params![id, at])?;
        let payload = json!({"from": task.state, "to": TaskState::Cancelled, "cancelledDependency": cancelled});
        last = Some(append_audit_event(&tx, scope, Some(run_id), Some(id), &actor, "task_transitioned", &payload, now)?);
    }
    for (id, stacked_on) in &plan.promote {
        let task = find(id)?;
        machine::task_transition(task.state, TaskState::Ready, task.attempt, task.max_attempts)?;
        tx.execute("UPDATE factory_tasks SET state = 'ready', updated_at = ?2 WHERE id = ?1", params![id, at])?;
        let payload = json!({"from": task.state, "to": TaskState::Ready, "stackedOn": stacked_on});
        last = Some(append_audit_event(&tx, scope, Some(run_id), Some(id), &actor, "task_transitioned", &payload, now)?);
    }
    for dispatch in &plan.dispatch {
        let mut task = find(&dispatch.task_id)?.clone();
        // Promoted in this same pass.
        if plan.promote.iter().any(|(id, _)| *id == task.id) {
            task.state = TaskState::Ready;
        }
        let attempt = apply_dispatch(&tx, &task, dispatch, &at)?;
        let payload = json!({
            "from": TaskState::Ready,
            "to": TaskState::Running,
            "attempt": attempt,
            "lane": dispatch.lane,
            "branch": dispatch.branch,
            "startFrom": dispatch.start_from,
            "prBase": dispatch.pr_base,
            "stackedOn": dispatch.stacked_on,
        });
        last = Some(append_audit_event(&tx, scope, Some(run_id), Some(&task.id), &actor, "task_dispatched", &payload, now)?);
    }
    if let Some(event) = last {
        notify_run_changed(&tx, scope, run_id, &event, now)?;
    }
    tx.commit()?;
    let mut dispatched = Vec::new();
    for dispatch in &plan.dispatch {
        dispatched.push(get_task(db, scope, &dispatch.task_id)?.ok_or(FactoryError::NotFound { what: "task" })?);
    }
    Ok(Scheduled { plan, dispatched })
}

/// Record the pull request a task opened. Only a task with a branch that is
/// being verified or has its pull request open has one.
pub fn record_pull_request<'c>(
    db: &Connection,
    scope: &OwnerScope,
    task_id: &str,
    number: u64,
    url: &str,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<FactoryTask, FactoryError> {
    let caller = caller.into();
    let url = clean_text("pull request url", url, 2048)?;
    if number == 0 || !url.starts_with("https://") {
        return Err(FactoryError::Invalid("A pull request has a number and an https URL.".into()));
    }
    let tx = begin(db)?;
    let (task, record) = task_in_run(&tx, scope, task_id)?;
    let scope = &record.scope();
    let checked = check_lease(&record, &caller, now).and_then(|()| {
        if record.snapshot().is_terminal() {
            return Err(Rejection::RunTerminal.into());
        }
        if task.branch.is_none() || !matches!(task.state, TaskState::Verifying | TaskState::PrOpen) {
            return Err(FactoryError::Invalid(format!("A {} task cannot have a pull request yet.", task.state)));
        }
        Ok(())
    });
    if let Err(error) = checked {
        return refuse(tx, scope, Some(&task.run_id), caller.actor, "record_pull_request", error, now);
    }
    tx.execute(
        "UPDATE factory_tasks SET pr_number = ?2, pr_url = ?3, updated_at = ?4 WHERE id = ?1",
        params![task_id, i64::try_from(number).unwrap_or(i64::MAX), url, stamp(now)],
    )?;
    let event = append_audit_event(
        &tx,
        scope,
        Some(&task.run_id),
        Some(task_id),
        &caller.actor.label(),
        "pull_request_recorded",
        &json!({"number": number, "url": url, "base": task.pr_base_branch}),
        now,
    )?;
    notify_run_changed(&tx, scope, &task.run_id, &event, now)?;
    tx.commit()?;
    get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })
}

/// Commit a refused model turn's audit event, then return the refusal.
pub(in crate::factory) fn refuse_turn<T>(
    tx: Transaction<'_>,
    scope: &OwnerScope,
    request: &super::super::budget::TurnRequest<'_>,
    actor: &Actor,
    error: FactoryError,
    now: DateTime<Utc>,
) -> Result<T, FactoryError> {
    append_audit_event(
        &tx,
        scope,
        Some(request.run_id),
        request.task_id,
        &actor.label(),
        "transition_rejected",
        &json!({"attempted": "begin_turn", "stage": request.stage, "code": error.code(), "message": error.to_string()}),
        now,
    )?;
    tx.commit()?;
    Err(error)
}

// ---------------------------------------------------------------------------
// Task logs

/// Append one line to a task's log, cut to [`MAX_TASK_LOG_LINE_CHARS`]. The
/// oldest lines past [`MAX_TASK_LOG_LINES`] are dropped. Returns the line's
/// sequence number. The text must already be scrubbed: sandbox output is.
pub fn append_task_log(
    db: &Connection,
    scope: &OwnerScope,
    task_id: &str,
    stream: FactoryLogStream,
    text: &str,
    now: DateTime<Utc>,
) -> Result<i64, FactoryError> {
    let tx = begin(db)?;
    let seq = append_task_log_in(&tx, scope, task_id, stream, text, now)?;
    tx.commit()?;
    Ok(seq)
}

/// Append one task log line inside an existing transaction.
pub(crate) fn append_task_log_in(
    tx: &Connection,
    scope: &OwnerScope,
    task_id: &str,
    stream: FactoryLogStream,
    text: &str,
    now: DateTime<Utc>,
) -> Result<i64, FactoryError> {
    let task = get_task(tx, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    let text: String = text.chars().filter(|c| *c == '\t' || !c.is_control()).take(MAX_TASK_LOG_LINE_CHARS).collect();
    let seq: i64 =
        tx.query_row("SELECT COALESCE(MAX(seq), 0) + 1 FROM factory_task_log WHERE task_id = ?1", params![task_id], |row| row.get(0))?;
    tx.execute(
        "INSERT INTO factory_task_log(task_id, seq, owner_id, run_id, stream, text, created_at) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![task_id, seq, scope.owner_id, task.run_id, stream.as_str(), text, stamp(now)],
    )?;
    tx.execute("DELETE FROM factory_task_log WHERE task_id = ?1 AND seq <= ?2", params![task_id, seq - MAX_TASK_LOG_LINES])?;
    Ok(seq)
}

/// A task's log lines after `after_seq`, oldest first, at most `limit` (and
/// never more than [`MAX_TASK_LOG_PAGE`]).
pub fn task_log(
    db: &Connection,
    scope: &OwnerScope,
    task_id: &str,
    after_seq: i64,
    limit: usize,
) -> Result<Vec<FactoryTaskLogLine>, FactoryError> {
    get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    let limit = i64::try_from(limit.clamp(1, MAX_TASK_LOG_PAGE)).unwrap_or(1);
    let mut statement = db.prepare(
        "SELECT seq, stream, text, created_at FROM factory_task_log
         WHERE task_id = ?1 AND owner_id = ?2 AND seq > ?3 ORDER BY seq LIMIT ?4",
    )?;
    let lines = statement
        .query_map(params![task_id, scope.owner_id, after_seq, limit], |row| {
            Ok(FactoryTaskLogLine {
                seq: row.get(0)?,
                stream: parse_column(1, row.get(1)?, FactoryLogStream::parse)?,
                text: row.get(2)?,
                created_at: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(lines)
}

/// Whether a live Factory task owns a pull request: a task that is running,
/// being verified or has its pull request open, in a run that has not
/// finished, whose pull request is `number` in `host/owner/name` or whose
/// head is `head_sha`. Any owner's task counts: the automatic reviewer
/// watches the device's repositories, not one owner's.
pub fn owns_pull_request(db: &Connection, host: &str, owner: &str, name: &str, number: u64, head_sha: &str) -> Result<bool, FactoryError> {
    let url = format!("https://{host}/{owner}/{name}/pull/{number}");
    let number = i64::try_from(number).unwrap_or(-1);
    let owned = db.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM factory_tasks t JOIN factory_runs r ON r.id = t.run_id
             WHERE t.state IN ('running', 'verifying', 'prOpen')
               AND r.stage <> 'done' AND r.overlay NOT IN ('stopped', 'failed')
               AND ((t.pr_number = ?1 AND lower(t.pr_url) = lower(?2)) OR (?3 <> '' AND t.head_sha = ?3)))",
        params![number, url, head_sha],
        |row| row.get(0),
    )?;
    Ok(owned)
}

#[cfg(test)]
#[path = "store_dag_tests.rs"]
pub(crate) mod tests;
