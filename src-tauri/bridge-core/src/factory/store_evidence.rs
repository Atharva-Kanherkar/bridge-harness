//! The store's half of the evidence vault: one row per scrubbed artifact on
//! a task's commit. The bytes are in the vault's encrypted files; a row says
//! what they are, how long they are kept and whether Bridge Cloud has them.
//! A child module of `store`, so it shares its transaction and audit helpers.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::json;

use bridge_protocol::messages::{FactoryEvidence, FactoryEvidenceKind, FactoryEvidenceRemote};

use super::*;

/// The outbox effect that uploads one artifact to Bridge Cloud.
pub const OUTBOX_UPLOAD_EVIDENCE: &str = "upload_evidence";

const EVIDENCE_COLUMNS: &str =
    "id, run_id, task_id, commit_sha, kind, name, content_type, sha256, size, redactions_json, remote_state, expires_at, created_at, owner_id";

fn evidence_row(row: &Row<'_>) -> rusqlite::Result<FactoryEvidence> {
    let kind: String = row.get(4)?;
    let remote: String = row.get(10)?;
    let redactions: String = row.get(9)?;
    let size: i64 = row.get(8)?;
    Ok(FactoryEvidence {
        id: row.get(0)?,
        run_id: row.get(1)?,
        task_id: row.get(2)?,
        commit_sha: row.get(3)?,
        kind: FactoryEvidenceKind::parse(&kind).unwrap_or(FactoryEvidenceKind::Log),
        name: row.get(5)?,
        content_type: row.get(6)?,
        sha256: row.get(7)?,
        size: u64::try_from(size).unwrap_or(0),
        redactions: serde_json::from_str(&redactions).unwrap_or_default(),
        remote: FactoryEvidenceRemote::parse(&remote).unwrap_or(FactoryEvidenceRemote::Local),
        expires_at: row.get(11)?,
        created_at: row.get(12)?,
    })
}

/// An artifact row to record, after its bytes are in the vault.
pub struct NewEvidence<'a> {
    pub task_id: &'a str,
    pub commit_sha: &'a str,
    pub kind: FactoryEvidenceKind,
    pub name: &'a str,
    pub content_type: &'a str,
    pub sha256: &'a str,
    pub size: u64,
    pub redactions: &'a BTreeMap<String, u32>,
    pub expires_at: DateTime<Utc>,
}

/// Record an artifact and queue its upload. The same bytes on the same
/// commit of a task are one row: a second store returns the first.
pub fn insert_evidence(tx: &Connection, run: &FactoryRun, new: &NewEvidence<'_>, actor: &str, now: DateTime<Utc>) -> Result<FactoryEvidence, FactoryError> {
    let existing = tx
        .query_row(
            &format!("SELECT {EVIDENCE_COLUMNS} FROM factory_evidence WHERE task_id = ?1 AND commit_sha = ?2 AND sha256 = ?3"),
            params![new.task_id, new.commit_sha, new.sha256],
            evidence_row,
        )
        .optional()?;
    if let Some(existing) = existing {
        return Ok(existing);
    }
    let id = new_id();
    let size = i64::try_from(new.size).map_err(|_| FactoryError::Invalid("The artifact is too large.".into()))?;
    tx.execute(
        &format!(
            "INSERT INTO factory_evidence(id, owner_id, org_id, run_id, task_id, commit_sha, kind, name, content_type, sha256, size, redactions_json, remote_state, expires_at, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, '{}', ?13, ?14)",
            FactoryEvidenceRemote::Pending.as_str()
        ),
        params![
            id,
            run.owner_id,
            run.org_id,
            run.id,
            new.task_id,
            new.commit_sha,
            new.kind.as_str(),
            new.name,
            new.content_type,
            new.sha256,
            size,
            serde_json::to_string(new.redactions).map_err(|error| FactoryError::Invalid(error.to_string()))?,
            stamp(new.expires_at),
            stamp(now),
        ],
    )?;
    let scope = OwnerScope::new(run.owner_id.clone(), run.org_id.clone());
    append_audit_event(
        tx,
        &scope,
        Some(&run.id),
        Some(new.task_id),
        actor,
        "evidence_stored",
        &json!({"evidenceId": id, "commitSha": new.commit_sha, "kind": new.kind.as_str(), "sha256": new.sha256, "size": new.size, "redactions": new.redactions}),
        now,
    )?;
    let item = NewOutboxItem {
        run_id: Some(&run.id),
        task_id: Some(new.task_id),
        idempotency_key: format!("evidence:{id}"),
        kind: OUTBOX_UPLOAD_EVIDENCE,
        payload: json!({"evidenceId": id}),
        max_attempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
    };
    enqueue(tx, &scope, &item, now)?;
    get_evidence_unscoped(tx, &id)?.ok_or(FactoryError::NotFound { what: "artifact" })
}

pub fn get_evidence(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<FactoryEvidence>, FactoryError> {
    Ok(db
        .query_row(&format!("SELECT {EVIDENCE_COLUMNS} FROM factory_evidence WHERE id = ?1 AND owner_id = ?2"), params![id, scope.owner_id], evidence_row)
        .optional()?)
}

/// An artifact by id with its owner, for the outbox worker.
pub fn get_evidence_unscoped(db: &Connection, id: &str) -> Result<Option<FactoryEvidence>, FactoryError> {
    Ok(db.query_row(&format!("SELECT {EVIDENCE_COLUMNS} FROM factory_evidence WHERE id = ?1"), params![id], evidence_row).optional()?)
}

/// The owner and organization an artifact belongs to.
pub fn evidence_scope(db: &Connection, id: &str) -> Result<Option<OwnerScope>, FactoryError> {
    Ok(db
        .query_row("SELECT owner_id, org_id FROM factory_evidence WHERE id = ?1", params![id], |row| Ok(OwnerScope::new(row.get::<_, String>(0)?, row.get(1)?)))
        .optional()?)
}

/// A task's artifacts on one commit, oldest first.
pub fn list_evidence(db: &Connection, scope: &OwnerScope, task_id: &str, commit_sha: &str) -> Result<Vec<FactoryEvidence>, FactoryError> {
    get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    let mut statement = db.prepare(&format!(
        "SELECT {EVIDENCE_COLUMNS} FROM factory_evidence WHERE task_id = ?1 AND commit_sha = ?2 AND owner_id = ?3 ORDER BY created_at, id"
    ))?;
    let rows = statement.query_map(params![task_id, commit_sha, scope.owner_id], evidence_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The SHA-256 of every artifact on a commit, sorted: what an attestation
/// binds.
pub fn evidence_digests(db: &Connection, task_id: &str, commit_sha: &str) -> Result<Vec<String>, FactoryError> {
    let mut statement = db.prepare("SELECT DISTINCT sha256 FROM factory_evidence WHERE task_id = ?1 AND commit_sha = ?2 ORDER BY sha256")?;
    let rows = statement.query_map(params![task_id, commit_sha], |row| row.get(0))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn set_evidence_remote(db: &Connection, id: &str, remote: FactoryEvidenceRemote) -> Result<(), FactoryError> {
    db.execute("UPDATE factory_evidence SET remote_state = ?2 WHERE id = ?1", params![id, remote.as_str()])?;
    Ok(())
}

/// An artifact past its retention, as the purge sees it.
pub struct ExpiredEvidence {
    pub id: String,
    pub owner_id: String,
    pub sha256: String,
}

pub fn expired_evidence(db: &Connection, now: DateTime<Utc>) -> Result<Vec<ExpiredEvidence>, FactoryError> {
    let mut statement = db.prepare("SELECT id, owner_id, sha256 FROM factory_evidence WHERE expires_at <= ?1 ORDER BY expires_at")?;
    let rows = statement.query_map(params![stamp(now)], |row| Ok(ExpiredEvidence { id: row.get(0)?, owner_id: row.get(1)?, sha256: row.get(2)? }))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Delete an expired artifact's row, audited. Returns whether another row
/// of the same owner still points at the same bytes.
pub fn delete_evidence(db: &Connection, id: &str, now: DateTime<Utc>) -> Result<bool, FactoryError> {
    let tx = begin(db)?;
    let Some(row) = get_evidence_unscoped(&tx, id)? else {
        return Ok(false);
    };
    let Some(scope) = evidence_scope(&tx, id)? else {
        return Ok(false);
    };
    tx.execute("DELETE FROM factory_evidence WHERE id = ?1", params![id])?;
    append_audit_event(
        &tx,
        &scope,
        Some(&row.run_id),
        Some(&row.task_id),
        "system:evidence_retention",
        "evidence_purged",
        &json!({"evidenceId": id, "sha256": row.sha256, "expiresAt": row.expires_at}),
        now,
    )?;
    let shared: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM factory_evidence WHERE owner_id = ?1 AND sha256 = ?2)",
        params![scope.owner_id, row.sha256],
        |found| found.get(0),
    )?;
    tx.commit()?;
    Ok(shared)
}
