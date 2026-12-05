//! The store's half of the DAG: applying a scheduling plan, recording what
//! a task pushed, and the limits and logs around them. A child module of
//! `store`, so it shares its transaction, audit and outbox helpers.

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection};
use serde_json::json;

use super::*;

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

#[cfg(test)]
#[path = "store_dag_tests.rs"]
mod tests;
