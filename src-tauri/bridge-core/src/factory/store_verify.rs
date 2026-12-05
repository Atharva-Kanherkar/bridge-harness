//! The store's half of verification: holdouts and gates a repository is
//! verified with, check results per commit, attestations and their
//! staleness. A child module of `store`, so it shares its transaction,
//! audit and outbox helpers.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::json;

use bridge_protocol::messages::{
    FactoryAttestationSummary, FactoryCheck, FactoryCheckKind, FactoryCheckStatus, FactoryFinding, FactoryGate, FactoryHoldout,
    FactoryHoldoutSummary, FactoryVerificationDimension, GatePutParams, HoldoutPutParams,
};

use super::super::holdouts::{self, Holdout, HoldoutSpec, DEFAULT_HOLDOUT_TIMEOUT_SECONDS};
use super::*;

pub const DEFAULT_GATE_TIMEOUT_SECONDS: u32 = 900;
pub const MAX_GATE_TIMEOUT_SECONDS: u32 = 3600;
const MAX_GATE_ARGS: usize = 64;
const MAX_SUMMARY_CHARS: usize = 2_000;
const MAX_FINDINGS: usize = 50;

fn clean_repo(repo_id: &str) -> Result<String, FactoryError> {
    let repo = repo_id.trim();
    super::super::git_tokens::RepoSlug::parse(repo).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    Ok(repo.to_owned())
}

fn audit_owner(
    tx: &Connection,
    scope: &OwnerScope,
    actor: &Actor,
    kind: &str,
    payload: &serde_json::Value,
    now: DateTime<Utc>,
) -> Result<(), FactoryError> {
    append_audit_event(tx, scope, None, None, &actor.label(), kind, payload, now)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Holdouts

const HOLDOUT_COLUMNS: &str = "id, repo_id, name, scenario_spec_json, runner_cmd, active, updated_by, updated_at";

fn holdout_row(row: &Row<'_>) -> rusqlite::Result<(FactoryHoldoutSummary, HoldoutSpec, Vec<String>)> {
    let spec_json: String = row.get(3)?;
    let spec = holdouts::parse_spec(&spec_json)
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, error.into()))?;
    let runner: Vec<String> = json_column(4, row.get(4)?)?;
    let summary = FactoryHoldoutSummary {
        id: row.get(0)?,
        repo_id: row.get(1)?,
        name: row.get(2)?,
        symptom: spec.symptom.clone(),
        active: row.get(5)?,
        updated_by: row.get(6)?,
        updated_at: row.get(7)?,
    };
    Ok((summary, spec, runner))
}

/// Create or replace a holdout. The audit records its digest, never its
/// files or command.
pub fn put_holdout(db: &Connection, scope: &OwnerScope, params: &HoldoutPutParams, actor: &Actor, now: DateTime<Utc>) -> Result<FactoryHoldoutSummary, FactoryError> {
    let repo_id = clean_repo(&params.repo_id)?;
    let name = params.name.trim().to_owned();
    let spec = HoldoutSpec {
        symptom: params.symptom.trim().to_owned(),
        files: params.files.clone(),
        timeout_seconds: params.timeout_seconds.unwrap_or(DEFAULT_HOLDOUT_TIMEOUT_SECONDS),
    };
    holdouts::validate(&name, &spec, &params.runner_cmd).map_err(FactoryError::Invalid)?;
    let spec_json = serde_json::to_string(&spec).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let runner_json = serde_json::to_string(&params.runner_cmd).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let tx = begin(db)?;
    let id = match &params.id {
        Some(id) => {
            let owned: bool = tx
                .query_row("SELECT 1 FROM factory_holdouts WHERE id = ?1 AND owner_id = ?2", params![id, scope.owner_id], |_| Ok(true))
                .optional()?
                .unwrap_or(false);
            if !owned {
                return Err(FactoryError::NotFound { what: "holdout" });
            }
            id.clone()
        }
        None => new_id(),
    };
    let taken: Option<String> = tx
        .query_row(
            "SELECT id FROM factory_holdouts WHERE owner_id = ?1 AND repo_id = ?2 AND name = ?3 AND id <> ?4",
            params![scope.owner_id, repo_id, name, id],
            |row| row.get(0),
        )
        .optional()?;
    if taken.is_some() {
        return Err(FactoryError::Invalid(format!("{repo_id} already has a holdout named {name:?}.")));
    }
    tx.execute(
        "INSERT INTO factory_holdouts(id, owner_id, org_id, repo_id, name, scenario_spec_json, runner_cmd, active, updated_by, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(id) DO UPDATE SET repo_id = excluded.repo_id, name = excluded.name, scenario_spec_json = excluded.scenario_spec_json,
            runner_cmd = excluded.runner_cmd, active = excluded.active, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
        params![id, scope.owner_id, scope.org_id, repo_id, name, spec_json, runner_json, params.active.unwrap_or(true), actor.label(), stamp(now)],
    )?;
    let holdout = Holdout { id: id.clone(), name: name.clone(), spec, runner_cmd: params.runner_cmd.clone() };
    audit_owner(&tx, scope, actor, "holdout_put", &json!({"holdoutId": id, "repoId": repo_id, "digest": holdout.digest()?}), now)?;
    tx.commit()?;
    get_holdout(db, scope, &id)?.map(|holdout| holdout.summary).ok_or(FactoryError::NotFound { what: "holdout" })
}

pub fn get_holdout(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<FactoryHoldout>, FactoryError> {
    let row = db
        .query_row(&format!("SELECT {HOLDOUT_COLUMNS} FROM factory_holdouts WHERE id = ?1 AND owner_id = ?2"), params![id, scope.owner_id], holdout_row)
        .optional()?;
    Ok(row.map(|(summary, spec, runner_cmd)| FactoryHoldout { summary, files: spec.files, runner_cmd, timeout_seconds: spec.timeout_seconds }))
}

pub fn list_holdouts(db: &Connection, scope: &OwnerScope, repo_id: Option<&str>) -> Result<Vec<FactoryHoldoutSummary>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "SELECT {HOLDOUT_COLUMNS} FROM factory_holdouts WHERE owner_id = ?1 AND (?2 IS NULL OR repo_id = ?2) ORDER BY repo_id, name"
    ))?;
    let rows = statement.query_map(params![scope.owner_id, repo_id], holdout_row)?;
    Ok(rows.map(|row| row.map(|(summary, _, _)| summary)).collect::<Result<_, _>>()?)
}

/// The active holdouts a repository's candidates run against.
pub fn active_holdouts(db: &Connection, scope: &OwnerScope, repo_id: &str) -> Result<Vec<Holdout>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "SELECT {HOLDOUT_COLUMNS} FROM factory_holdouts WHERE owner_id = ?1 AND repo_id = ?2 AND active = 1 ORDER BY name"
    ))?;
    let rows = statement.query_map(params![scope.owner_id, repo_id], holdout_row)?;
    let mut out = Vec::new();
    for row in rows {
        let (summary, spec, runner_cmd) = row?;
        out.push(Holdout { id: summary.id, name: summary.name, spec, runner_cmd });
    }
    Ok(out)
}

pub fn delete_holdout(db: &Connection, scope: &OwnerScope, id: &str, actor: &Actor, now: DateTime<Utc>) -> Result<bool, FactoryError> {
    let tx = begin(db)?;
    let deleted = tx.execute("DELETE FROM factory_holdouts WHERE id = ?1 AND owner_id = ?2", params![id, scope.owner_id])? > 0;
    if deleted {
        audit_owner(&tx, scope, actor, "holdout_deleted", &json!({"holdoutId": id}), now)?;
    }
    tx.commit()?;
    Ok(deleted)
}

// ---------------------------------------------------------------------------
// Gates

const GATE_COLUMNS: &str = "id, repo_id, name, dimension, argv_json, timeout_seconds, required, updated_by, updated_at";

fn gate_row(row: &Row<'_>) -> rusqlite::Result<FactoryGate> {
    Ok(FactoryGate {
        id: row.get(0)?,
        repo_id: row.get(1)?,
        name: row.get(2)?,
        dimension: parse_column(3, row.get(3)?, FactoryVerificationDimension::parse)?,
        argv: json_column(4, row.get(4)?)?,
        timeout_seconds: row.get(5)?,
        required: row.get(6)?,
        updated_by: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

pub fn put_gate(db: &Connection, scope: &OwnerScope, params: &GatePutParams, actor: &Actor, now: DateTime<Utc>) -> Result<FactoryGate, FactoryError> {
    let repo_id = clean_repo(&params.repo_id)?;
    let name = clean_text("name", &params.name, 120)?;
    if params.argv.is_empty() || params.argv.len() > MAX_GATE_ARGS || params.argv[0].trim().is_empty() || params.argv.iter().any(|arg| arg.contains('\0')) {
        return Err(FactoryError::Invalid(format!("A gate command is 1 to {MAX_GATE_ARGS} arguments without NULs.")));
    }
    if params.dimension == FactoryVerificationDimension::HoldoutScenarios {
        return Err(FactoryError::Invalid("Holdout scenarios are holdouts, not gates.".into()));
    }
    let timeout = params.timeout_seconds.unwrap_or(DEFAULT_GATE_TIMEOUT_SECONDS);
    if timeout == 0 || timeout > MAX_GATE_TIMEOUT_SECONDS {
        return Err(FactoryError::Invalid(format!("A gate times out after 1 to {MAX_GATE_TIMEOUT_SECONDS} seconds.")));
    }
    let argv_json = serde_json::to_string(&params.argv).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let tx = begin(db)?;
    let id = match &params.id {
        Some(id) => {
            let owned = tx.query_row("SELECT 1 FROM factory_gates WHERE id = ?1 AND owner_id = ?2", params![id, scope.owner_id], |_| Ok(())).optional()?;
            owned.ok_or(FactoryError::NotFound { what: "gate" })?;
            id.clone()
        }
        None => new_id(),
    };
    let taken: Option<String> = tx
        .query_row(
            "SELECT id FROM factory_gates WHERE owner_id = ?1 AND repo_id = ?2 AND name = ?3 AND id <> ?4",
            params![scope.owner_id, repo_id, name, id],
            |row| row.get(0),
        )
        .optional()?;
    if taken.is_some() {
        return Err(FactoryError::Invalid(format!("{repo_id} already has a gate named {name:?}.")));
    }
    tx.execute(
        "INSERT INTO factory_gates(id, owner_id, org_id, repo_id, name, dimension, argv_json, timeout_seconds, required, updated_by, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(id) DO UPDATE SET repo_id = excluded.repo_id, name = excluded.name, dimension = excluded.dimension, argv_json = excluded.argv_json,
            timeout_seconds = excluded.timeout_seconds, required = excluded.required, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
        params![
            id,
            scope.owner_id,
            scope.org_id,
            repo_id,
            name,
            params.dimension.as_str(),
            argv_json,
            timeout,
            params.required.unwrap_or(true),
            actor.label(),
            stamp(now)
        ],
    )?;
    audit_owner(&tx, scope, actor, "gate_put", &json!({"gateId": id, "repoId": repo_id, "name": name, "argv": params.argv}), now)?;
    tx.commit()?;
    db.query_row(&format!("SELECT {GATE_COLUMNS} FROM factory_gates WHERE id = ?1"), params![id], gate_row).map_err(FactoryError::from)
}

pub fn list_gates(db: &Connection, scope: &OwnerScope, repo_id: Option<&str>) -> Result<Vec<FactoryGate>, FactoryError> {
    let mut statement =
        db.prepare(&format!("SELECT {GATE_COLUMNS} FROM factory_gates WHERE owner_id = ?1 AND (?2 IS NULL OR repo_id = ?2) ORDER BY repo_id, name"))?;
    let rows = statement.query_map(params![scope.owner_id, repo_id], gate_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn delete_gate(db: &Connection, scope: &OwnerScope, id: &str, actor: &Actor, now: DateTime<Utc>) -> Result<bool, FactoryError> {
    let tx = begin(db)?;
    let deleted = tx.execute("DELETE FROM factory_gates WHERE id = ?1 AND owner_id = ?2", params![id, scope.owner_id])? > 0;
    if deleted {
        audit_owner(&tx, scope, actor, "gate_deleted", &json!({"gateId": id}), now)?;
    }
    tx.commit()?;
    Ok(deleted)
}

// ---------------------------------------------------------------------------
// Check results

/// A check result to store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewCheck {
    pub dimension: FactoryVerificationDimension,
    pub name: String,
    pub kind: FactoryCheckKind,
    pub status: FactoryCheckStatus,
    pub model_family: Option<String>,
    pub summary: String,
    pub findings: Vec<FactoryFinding>,
    pub artifact_refs: Vec<String>,
}

const CHECK_COLUMNS: &str =
    "id, run_id, task_id, commit_sha, dimension, name, kind, status, model_family, summary, findings_json, artifact_refs_json, created_at";

fn check_row(row: &Row<'_>) -> rusqlite::Result<FactoryCheck> {
    Ok(FactoryCheck {
        id: row.get(0)?,
        run_id: row.get(1)?,
        task_id: row.get(2)?,
        commit_sha: row.get(3)?,
        dimension: parse_column(4, row.get(4)?, FactoryVerificationDimension::parse)?,
        name: row.get(5)?,
        kind: parse_column(6, row.get(6)?, FactoryCheckKind::parse)?,
        status: parse_column(7, row.get(7)?, FactoryCheckStatus::parse)?,
        model_family: row.get(8)?,
        summary: row.get(9)?,
        findings: json_column(10, row.get(10)?)?,
        artifact_refs: json_column(11, row.get(11)?)?,
        created_at: row.get(12)?,
    })
}

/// Store a check on `commit_sha`. A stored result stays; only a `pending`
/// one (CI still running) is replaced.
pub fn record_check(db: &Connection, scope: &OwnerScope, task_id: &str, commit_sha: &str, check: &NewCheck, now: DateTime<Utc>) -> Result<FactoryCheck, FactoryError> {
    let task = get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    let summary: String = check.summary.chars().take(MAX_SUMMARY_CHARS).collect();
    let findings: Vec<&FactoryFinding> = check.findings.iter().take(MAX_FINDINGS).collect();
    let findings_json = serde_json::to_string(&findings).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let artifacts_json = serde_json::to_string(&check.artifact_refs).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    db.execute(
        "INSERT INTO factory_verifications(id, run_id, task_id, commit_sha, dimension, name, kind, status, model_family, summary, findings_json, artifact_refs_json, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(task_id, commit_sha, dimension, name) DO UPDATE SET status = excluded.status, summary = excluded.summary,
            findings_json = excluded.findings_json, artifact_refs_json = excluded.artifact_refs_json, created_at = excluded.created_at
         WHERE factory_verifications.status = 'pending'",
        params![
            new_id(),
            task.run_id,
            task_id,
            commit_sha,
            check.dimension.as_str(),
            check.name,
            check.kind.as_str(),
            check.status.as_str(),
            check.model_family,
            summary,
            findings_json,
            artifacts_json,
            stamp(now)
        ],
    )?;
    db.query_row(
        &format!("SELECT {CHECK_COLUMNS} FROM factory_verifications WHERE task_id = ?1 AND commit_sha = ?2 AND dimension = ?3 AND name = ?4"),
        params![task_id, commit_sha, check.dimension.as_str(), check.name],
        check_row,
    )
    .map_err(FactoryError::from)
}

/// Every check stored for a task on one commit, in dimension order.
pub fn list_checks(db: &Connection, scope: &OwnerScope, task_id: &str, commit_sha: &str) -> Result<Vec<FactoryCheck>, FactoryError> {
    get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    let mut statement =
        db.prepare(&format!("SELECT {CHECK_COLUMNS} FROM factory_verifications WHERE task_id = ?1 AND commit_sha = ?2 ORDER BY rowid"))?;
    let rows = statement.query_map(params![task_id, commit_sha], check_row)?;
    let mut checks: Vec<FactoryCheck> = rows.collect::<Result<_, _>>()?;
    let order: BTreeMap<FactoryVerificationDimension, usize> = FactoryVerificationDimension::ALL.iter().enumerate().map(|(at, dimension)| (*dimension, at)).collect();
    checks.sort_by_key(|check| order.get(&check.dimension).copied().unwrap_or(usize::MAX));
    Ok(checks)
}

// ---------------------------------------------------------------------------
// Remediation and CI backoff

pub fn set_remediation(db: &Connection, task_id: &str, packet: Option<&str>) -> Result<(), FactoryError> {
    db.execute("UPDATE factory_tasks SET remediation_json = ?2 WHERE id = ?1", params![task_id, packet])?;
    Ok(())
}

pub fn remediation(db: &Connection, scope: &OwnerScope, task_id: &str) -> Result<Option<String>, FactoryError> {
    Ok(db
        .query_row("SELECT remediation_json FROM factory_tasks WHERE id = ?1 AND owner_id = ?2", params![task_id, scope.owner_id], |row| row.get(0))
        .optional()?
        .flatten())
}

pub fn set_verify_after(db: &Connection, task_id: &str, after: Option<DateTime<Utc>>) -> Result<(), FactoryError> {
    db.execute("UPDATE factory_tasks SET verify_after = ?2 WHERE id = ?1", params![task_id, after.map(stamp)])?;
    Ok(())
}

/// Whether a verifying task may be looked at now (no CI backoff pending).
pub fn verify_due(db: &Connection, task_id: &str, now: DateTime<Utc>) -> Result<bool, FactoryError> {
    let after: Option<String> = db.query_row("SELECT verify_after FROM factory_tasks WHERE id = ?1", params![task_id], |row| row.get(0)).optional()?.flatten();
    Ok(after.is_none_or(|after| after <= stamp(now)))
}

// ---------------------------------------------------------------------------
// Attestations

/// A signed attestation to store.
pub struct NewAttestation<'a> {
    pub commit_sha: &'a str,
    pub envelope_json: &'a str,
    pub payload_sha256: &'a str,
    pub signature: &'a str,
    pub key_id: &'a str,
}

const ATTESTATION_COLUMNS: &str = "id, task_id, commit_sha, payload_sha256, key_id, stale, created_at";

fn attestation_row(row: &Row<'_>) -> rusqlite::Result<FactoryAttestationSummary> {
    Ok(FactoryAttestationSummary {
        id: row.get(0)?,
        task_id: row.get(1)?,
        commit_sha: row.get(2)?,
        payload_sha256: row.get(3)?,
        key_id: row.get(4)?,
        stale: row.get(5)?,
        created_at: row.get(6)?,
    })
}

/// Store an attestation inside the caller's transaction and audit it. One
/// per task and commit: a second is refused.
pub fn insert_attestation(tx: &Connection, record: &RunRecord, task_id: &str, new: &NewAttestation<'_>, actor: &str, now: DateTime<Utc>) -> Result<String, FactoryError> {
    let id = new_id();
    tx.execute(
        "INSERT INTO factory_attestations(id, run_id, task_id, commit_sha, payload_json, payload_sha256, signature, key_id, stale, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9)",
        params![id, record.run.id, task_id, new.commit_sha, new.envelope_json, new.payload_sha256, new.signature, new.key_id, stamp(now)],
    )?;
    append_audit_event(
        tx,
        &record.scope(),
        Some(&record.run.id),
        Some(task_id),
        actor,
        "attestation_signed",
        &json!({"attestationId": id, "commitSha": new.commit_sha, "payloadSha256": new.payload_sha256, "keyId": new.key_id}),
        now,
    )?;
    Ok(id)
}

/// The attestation summary and its envelope.
pub fn get_attestation(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<(FactoryAttestationSummary, String)>, FactoryError> {
    Ok(db
        .query_row(
            &format!(
                "SELECT {ATTESTATION_COLUMNS}, payload_json FROM factory_attestations a
                 WHERE a.id = ?1 AND EXISTS (SELECT 1 FROM factory_tasks t WHERE t.id = a.task_id AND t.owner_id = ?2)"
            ),
            params![id, scope.owner_id],
            |row| Ok((attestation_row(row)?, row.get(7)?)),
        )
        .optional()?)
}

pub fn attestation_for(db: &Connection, scope: &OwnerScope, task_id: &str, commit_sha: &str) -> Result<Option<FactoryAttestationSummary>, FactoryError> {
    get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    Ok(db
        .query_row(
            &format!("SELECT {ATTESTATION_COLUMNS} FROM factory_attestations WHERE task_id = ?1 AND commit_sha = ?2"),
            params![task_id, commit_sha],
            attestation_row,
        )
        .optional()?)
}

/// The task's newest attestation, on whichever commit.
pub fn latest_attestation(db: &Connection, scope: &OwnerScope, task_id: &str) -> Result<Option<FactoryAttestationSummary>, FactoryError> {
    get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    Ok(db
        .query_row(
            &format!("SELECT {ATTESTATION_COLUMNS} FROM factory_attestations WHERE task_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 1"),
            params![task_id],
            attestation_row,
        )
        .optional()?)
}

/// Whether `task_id` holds a fresh attestation on `commit_sha`.
pub fn has_fresh_attestation(db: &Connection, task_id: &str, commit_sha: &str) -> Result<bool, FactoryError> {
    Ok(db
        .query_row(
            "SELECT 1 FROM factory_attestations WHERE task_id = ?1 AND commit_sha = ?2 AND stale = 0",
            params![task_id, commit_sha],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// Mark every attestation of `task_id` on a commit other than `head_sha`
/// stale, inside the caller's transaction. Returns how many changed.
pub fn mark_attestations_stale(tx: &Connection, record: &RunRecord, task_id: &str, head_sha: &str, actor: &str, now: DateTime<Utc>) -> Result<usize, FactoryError> {
    let stale: Vec<String> = {
        let mut statement = tx.prepare("SELECT id FROM factory_attestations WHERE task_id = ?1 AND commit_sha <> ?2 AND stale = 0")?;
        let rows = statement.query_map(params![task_id, head_sha], |row| row.get(0))?;
        rows.collect::<Result<_, _>>()?
    };
    if stale.is_empty() {
        return Ok(0);
    }
    tx.execute("UPDATE factory_attestations SET stale = 1 WHERE task_id = ?1 AND commit_sha <> ?2 AND stale = 0", params![task_id, head_sha])?;
    append_audit_event(
        tx,
        &record.scope(),
        Some(&record.run.id),
        Some(task_id),
        actor,
        "attestations_stale",
        &json!({"attestationIds": stale, "headSha": head_sha}),
        now,
    )?;
    Ok(stale.len())
}

// ---------------------------------------------------------------------------
// Heads pushed from outside

/// The actor that reports pull request heads seen on GitHub.
pub const PR_WATCH_ACTOR: &str = "pr_watch";

/// GitHub shows a Factory task's open pull request at `head_sha`, which is
/// not the head the task recorded: someone pushed to its branch. Record the
/// head, mark older attestations stale and send the task back to verifying.
/// This records a fact from outside, so it takes no lease. A head that is
/// not a full commit SHA is ignored. Returns the tasks it moved.
pub fn observe_pull_request_head(
    db: &Connection,
    host: &str,
    owner: &str,
    name: &str,
    number: u64,
    head_sha: &str,
    now: DateTime<Utc>,
) -> Result<Vec<String>, FactoryError> {
    let Ok(number) = i64::try_from(number) else { return Ok(Vec::new()) };
    if !is_commit_sha(head_sha) {
        return Ok(Vec::new());
    }
    let url = format!("https://{host}/{owner}/{name}/pull/{number}");
    let tx = begin(db)?;
    let found: Vec<(String, String, String, Option<String>)> = {
        let mut statement = tx.prepare(
            "SELECT t.id, t.run_id, r.owner_id, r.org_id FROM factory_tasks t JOIN factory_runs r ON r.id = t.run_id
             WHERE t.state = 'prOpen' AND t.pr_number = ?1 AND lower(t.pr_url) = lower(?2) AND t.head_sha IS NOT ?3
               AND r.stage <> 'done' AND r.overlay NOT IN ('stopped', 'failed')",
        )?;
        let rows = statement.query_map(params![number, url, head_sha], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?;
        rows.collect::<Result<_, _>>()?
    };
    let actor = Actor::System(PR_WATCH_ACTOR.into()).label();
    let mut moved = Vec::new();
    for (task_id, run_id, owner_id, org_id) in found {
        let scope = OwnerScope::new(owner_id, org_id);
        let record = require_run(&tx, &scope, &run_id)?;
        let task = get_task(&tx, &scope, &task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
        machine::task_transition(TaskState::PrOpen, TaskState::Verifying, task.attempt, task.max_attempts)?;
        tx.execute(
            "UPDATE factory_tasks SET head_sha = ?2, state = 'verifying', verify_after = NULL, updated_at = ?3 WHERE id = ?1",
            params![task_id, head_sha, stamp(now)],
        )?;
        mark_attestations_stale(&tx, &record, &task_id, head_sha, &actor, now)?;
        let payload = json!({"headSha": head_sha, "previousHeadSha": task.head_sha, "pullRequest": number});
        let event = append_audit_event(&tx, &scope, Some(&run_id), Some(&task_id), &actor, "pr_head_observed", &payload, now)?;
        let item = NewOutboxItem {
            run_id: Some(&run_id),
            task_id: Some(&task_id),
            idempotency_key: format!("verify:{task_id}:{head_sha}"),
            kind: super::super::integrator::OUTBOX_REQUEST_VERIFICATION,
            payload: json!({"runId": run_id, "taskId": task_id, "headSha": head_sha}),
            max_attempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
        };
        enqueue(&tx, &scope, &item, now)?;
        let children = super::super::integrator::mark_after_head(&tx, &record, &task, head_sha, &actor, now)?;
        notify_run_changed(&tx, &scope, &run_id, children.as_ref().unwrap_or(&event), now)?;
        moved.push(task_id);
    }
    tx.commit()?;
    Ok(moved)
}

#[cfg(test)]
#[path = "store_verify_tests.rs"]
pub(crate) mod tests;
