use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use uuid::Uuid;

use bridge_protocol::messages::{
    FactoryDecision, FactoryInitiative, FactoryInitiativeStatus, FactoryRevision, FactoryRevisionKind, FactoryRun,
    FactoryTask, MAX_FACTORY_GOAL_CHARS, MAX_FACTORY_TITLE_CHARS,
};

use super::blueprint::{self, BlueprintError};
use super::canonical::{canonical_json, sha256_hex};
use super::machine::{self, Actor, AutonomyTier, Rejection, RunCommand, RunOverlay, RunSnapshot, RunStage, TaskState};
use super::policy_merge::{self, EffectivePolicy, PolicyLayer, PolicyMergeError};
use crate::BridgeError;

pub const GENESIS_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";
pub const DEFAULT_TASK_MAX_ATTEMPTS: u32 = 3;
pub const DEFAULT_OUTBOX_MAX_ATTEMPTS: u32 = 8;
const OUTBOX_BACKOFF_BASE_SECONDS: i64 = 5;
const OUTBOX_BACKOFF_CAP_SECONDS: i64 = 15 * 60;
const MAX_DECISION_OPTIONS: usize = 12;
const MAX_DECISION_APPROVERS: usize = 20;
const MAX_REF_CHARS: usize = 200;

pub const OUTBOX_NOTIFY_RUN_CHANGED: &str = "notify_run_changed";
pub const OUTBOX_NOTIFY_DECISION_CREATED: &str = "notify_decision_created";
pub const OUTBOX_MATERIALIZE_NOTE: &str = "materialize_note";

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS factory_initiatives (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            org_id TEXT,
            title TEXT NOT NULL,
            goal TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
            budget_usd_cents INTEGER CHECK (budget_usd_cents IS NULL OR budget_usd_cents >= 0),
            spent_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (spent_usd_cents >= 0),
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_factory_initiatives_owner ON factory_initiatives(owner_id, status, updated_at);

        CREATE TABLE IF NOT EXISTS factory_runs (
            id TEXT PRIMARY KEY,
            initiative_id TEXT NOT NULL REFERENCES factory_initiatives(id),
            owner_id TEXT NOT NULL,
            org_id TEXT,
            project_id TEXT,
            trail_id TEXT,
            workflow_ref TEXT,
            autonomy_tier TEXT NOT NULL CHECK (autonomy_tier IN ('l0', 'l1', 'l2', 'l3', 'l4')),
            stage TEXT NOT NULL CHECK (stage IN ('shaping', 'prototyping', 'blueprint', 'build', 'verify', 'integrate', 'done')),
            overlay TEXT NOT NULL CHECK (overlay IN ('running', 'paused', 'stopped', 'failed')),
            blueprint_revision_id TEXT,
            runner_id TEXT,
            policy_hash TEXT NOT NULL,
            policy_json TEXT NOT NULL,
            budget_usd_cents INTEGER CHECK (budget_usd_cents IS NULL OR budget_usd_cents >= 0),
            budget_tokens INTEGER CHECK (budget_tokens IS NULL OR budget_tokens >= 0),
            spent_usd_cents INTEGER NOT NULL DEFAULT 0 CHECK (spent_usd_cents >= 0),
            spent_tokens INTEGER NOT NULL DEFAULT 0 CHECK (spent_tokens >= 0),
            lease_holder TEXT,
            lease_expires_at TEXT,
            lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_factory_runs_owner ON factory_runs(owner_id, updated_at);
        CREATE INDEX IF NOT EXISTS idx_factory_runs_initiative ON factory_runs(initiative_id);

        CREATE TABLE IF NOT EXISTS factory_revisions (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES factory_runs(id),
            owner_id TEXT NOT NULL,
            org_id TEXT,
            kind TEXT NOT NULL CHECK (kind IN ('prototypeTake', 'blueprint')),
            markdown TEXT NOT NULL,
            structured_json TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            notes_page_id TEXT,
            approved_by TEXT,
            approved_at TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_factory_revisions_run ON factory_revisions(run_id, created_at);

        CREATE TABLE IF NOT EXISTS factory_tasks (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES factory_runs(id),
            owner_id TEXT NOT NULL,
            org_id TEXT,
            repo_id TEXT,
            key TEXT NOT NULL,
            title TEXT NOT NULL,
            risk_class TEXT NOT NULL CHECK (risk_class IN ('low', 'medium', 'high', 'critical')),
            depends_on_json TEXT NOT NULL,
            lane_id TEXT,
            stack_base_branch TEXT,
            branch TEXT,
            state TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'running', 'verifying', 'prOpen', 'merged', 'failed', 'cancelled')),
            attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
            max_attempts INTEGER NOT NULL CHECK (max_attempts >= 1),
            builder_chat_id TEXT,
            sandbox_id TEXT,
            head_sha TEXT,
            pr_number INTEGER,
            pr_url TEXT,
            updated_at TEXT NOT NULL,
            UNIQUE (run_id, key)
        );
        CREATE INDEX IF NOT EXISTS idx_factory_tasks_owner_state ON factory_tasks(owner_id, state);

        CREATE TABLE IF NOT EXISTS factory_decisions (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES factory_runs(id),
            task_id TEXT REFERENCES factory_tasks(id),
            owner_id TEXT NOT NULL,
            org_id TEXT,
            kind TEXT NOT NULL,
            question TEXT NOT NULL,
            options_json TEXT NOT NULL,
            recommended TEXT,
            required_role TEXT,
            required_approvers_json TEXT NOT NULL DEFAULT '[]',
            snooze_until TEXT,
            answer TEXT,
            answered_by TEXT,
            answered_at TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_factory_decisions_owner_open ON factory_decisions(owner_id, answered_at, created_at);
        CREATE INDEX IF NOT EXISTS idx_factory_decisions_run ON factory_decisions(run_id);

        CREATE TABLE IF NOT EXISTS factory_outbox (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            org_id TEXT,
            run_id TEXT,
            task_id TEXT,
            idempotency_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'done', 'dead')),
            attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
            max_attempts INTEGER NOT NULL CHECK (max_attempts >= 1),
            next_retry_at TEXT NOT NULL,
            lease_holder TEXT,
            lease_expires_at TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (owner_id, idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS idx_factory_outbox_due ON factory_outbox(status, next_retry_at);
        CREATE INDEX IF NOT EXISTS idx_factory_outbox_lease ON factory_outbox(status, lease_expires_at);

        CREATE TABLE IF NOT EXISTS factory_audit_events (
            id TEXT PRIMARY KEY,
            org_id TEXT,
            owner_id TEXT NOT NULL,
            seq INTEGER NOT NULL CHECK (seq >= 1),
            run_id TEXT,
            task_id TEXT,
            actor_id TEXT NOT NULL,
            event_kind TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            prev_hash TEXT NOT NULL,
            event_hash TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE (owner_id, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_factory_audit_run ON factory_audit_events(run_id, seq);";

pub fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(SCHEMA)?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnerScope {
    pub owner_id: String,
    pub org_id: Option<String>,
}

impl OwnerScope {
    pub fn new(owner_id: impl Into<String>, org_id: Option<String>) -> Self {
        Self { owner_id: owner_id.into(), org_id }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum FactoryError {
    #[error("{0}")]
    Rejected(Rejection),
    #[error("{0}")]
    Blueprint(BlueprintError),
    #[error("{0}")]
    Policy(PolicyMergeError),
    #[error("That {what} does not exist.")]
    NotFound { what: &'static str },
    #[error("{0}")]
    Invalid(String),
    #[error("Policy allows a budget of at most {max} for {field}; {requested} was asked for.")]
    BudgetAbovePolicy { field: &'static str, requested: i64, max: i64 },
    #[error("Another worker ({holder}) holds this run until {expires_at}.")]
    LeaseHeld { holder: String, expires_at: String },
    #[error("This worker no longer holds the lease.")]
    LeaseLost,
    #[error("The Blueprint no longer matches the SHA-256 that was reviewed.")]
    ShaMismatch { expected: String, actual: String },
    #[error("Only a Blueprint revision can be approved.")]
    NotABlueprint,
    #[error("This decision was already answered.")]
    AlreadyAnswered,
    #[error("{answer:?} is not one of this decision's options.")]
    NotAnOption { answer: String },
    #[error("Only the named approvers can answer this decision.")]
    NotAnApprover,
    #[error("The audit log for this owner is broken at event {seq}: {reason}.")]
    AuditChainBroken { seq: i64, reason: &'static str },
    #[error("A task can start only after {} merged.", keys.join(", "))]
    DependenciesOpen { keys: Vec<String> },
    #[error("Bridge is still loading your account. Try again in a moment.")]
    OwnerPending,
    #[error(transparent)]
    Store(#[from] BridgeError),
}

impl FactoryError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Rejected(rejection) => rejection.code(),
            Self::Blueprint(error) => error.code(),
            Self::Policy(error) => error.code(),
            Self::NotFound { .. } => "not_found",
            Self::Invalid(_) => "invalid",
            Self::BudgetAbovePolicy { .. } => "budget_above_policy",
            Self::LeaseHeld { .. } => "lease_held",
            Self::LeaseLost => "lease_lost",
            Self::ShaMismatch { .. } => "sha_mismatch",
            Self::NotABlueprint => "not_a_blueprint",
            Self::AlreadyAnswered => "already_answered",
            Self::NotAnOption { .. } => "not_an_option",
            Self::NotAnApprover => "not_an_approver",
            Self::AuditChainBroken { .. } => "audit_chain_broken",
            Self::DependenciesOpen { .. } => "dependencies_open",
            Self::OwnerPending => "owner_pending",
            Self::Store(_) => "store",
        }
    }
}

impl From<rusqlite::Error> for FactoryError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Store(BridgeError::Db(error))
    }
}

impl From<Rejection> for FactoryError {
    fn from(rejection: Rejection) -> Self {
        Self::Rejected(rejection)
    }
}

impl From<BlueprintError> for FactoryError {
    fn from(error: BlueprintError) -> Self {
        Self::Blueprint(error)
    }
}

impl From<PolicyMergeError> for FactoryError {
    fn from(error: PolicyMergeError) -> Self {
        Self::Policy(error)
    }
}

impl From<FactoryError> for BridgeError {
    fn from(error: FactoryError) -> Self {
        match error {
            FactoryError::Store(error) => error,
            other => BridgeError::Invalid(other.to_string()),
        }
    }
}

pub fn stamp(at: DateTime<Utc>) -> String {
    at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn new_id() -> String {
    Uuid::now_v7().to_string()
}

fn begin(db: &Connection) -> Result<Transaction<'_>, FactoryError> {
    Ok(Transaction::new_unchecked(db, TransactionBehavior::Immediate)?)
}

fn parse_column<T>(index: usize, value: String, parse: fn(&str) -> Option<T>) -> rusqlite::Result<T> {
    parse(&value).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, format!("unknown value {value:?}").into())
    })
}

fn json_column<T: serde::de::DeserializeOwned>(index: usize, value: String) -> rusqlite::Result<T> {
    serde_json::from_str(&value)
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(error)))
}

fn clean_text(field: &str, value: &str, max: usize) -> Result<String, FactoryError> {
    let value = value.trim();
    if value.is_empty() {
        return Err(FactoryError::Invalid(format!("A {field} is required.")));
    }
    if value.chars().count() > max {
        return Err(FactoryError::Invalid(format!("A {field} is at most {max} characters.")));
    }
    Ok(value.to_owned())
}

fn non_negative(field: &str, value: Option<i64>) -> Result<(), FactoryError> {
    match value {
        Some(value) if value < 0 => Err(FactoryError::Invalid(format!("{field} cannot be negative."))),
        _ => Ok(()),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditEvent {
    pub id: String,
    pub org_id: Option<String>,
    pub owner_id: String,
    pub seq: i64,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub actor_id: String,
    pub event_kind: String,
    pub payload_json: String,
    pub prev_hash: String,
    pub event_hash: String,
    pub created_at: String,
}

const AUDIT_COLUMNS: &str =
    "id, org_id, owner_id, seq, run_id, task_id, actor_id, event_kind, payload_json, prev_hash, event_hash, created_at";

fn audit_row(row: &Row<'_>) -> rusqlite::Result<AuditEvent> {
    Ok(AuditEvent {
        id: row.get(0)?,
        org_id: row.get(1)?,
        owner_id: row.get(2)?,
        seq: row.get(3)?,
        run_id: row.get(4)?,
        task_id: row.get(5)?,
        actor_id: row.get(6)?,
        event_kind: row.get(7)?,
        payload_json: row.get(8)?,
        prev_hash: row.get(9)?,
        event_hash: row.get(10)?,
        created_at: row.get(11)?,
    })
}

pub fn audit_event_hash(event: &AuditEvent) -> String {
    let body = json!({
        "seq": event.seq,
        "prevHash": event.prev_hash,
        "ownerId": event.owner_id,
        "orgId": event.org_id,
        "runId": event.run_id,
        "taskId": event.task_id,
        "actorId": event.actor_id,
        "eventKind": event.event_kind,
        "payloadJson": event.payload_json,
        "createdAt": event.created_at,
    });
    sha256_hex(canonical_json(&body).as_bytes())
}

#[allow(clippy::too_many_arguments)]
pub fn append_audit_event(
    db: &Connection,
    scope: &OwnerScope,
    run_id: Option<&str>,
    task_id: Option<&str>,
    actor_id: &str,
    event_kind: &str,
    payload: &Value,
    now: DateTime<Utc>,
) -> Result<AuditEvent, FactoryError> {
    let last: Option<(i64, String)> = db
        .query_row(
            "SELECT seq, event_hash FROM factory_audit_events WHERE owner_id = ?1 ORDER BY seq DESC LIMIT 1",
            params![scope.owner_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (seq, prev_hash) = last.map_or((1, GENESIS_HASH.to_owned()), |(seq, hash)| (seq + 1, hash));
    let mut event = AuditEvent {
        id: new_id(),
        org_id: scope.org_id.clone(),
        owner_id: scope.owner_id.clone(),
        seq,
        run_id: run_id.map(str::to_owned),
        task_id: task_id.map(str::to_owned),
        actor_id: actor_id.to_owned(),
        event_kind: event_kind.to_owned(),
        payload_json: canonical_json(payload),
        prev_hash,
        event_hash: String::new(),
        created_at: stamp(now),
    };
    event.event_hash = audit_event_hash(&event);
    db.execute(
        &format!("INSERT INTO factory_audit_events({AUDIT_COLUMNS}) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"),
        params![
            event.id,
            event.org_id,
            event.owner_id,
            event.seq,
            event.run_id,
            event.task_id,
            event.actor_id,
            event.event_kind,
            event.payload_json,
            event.prev_hash,
            event.event_hash,
            event.created_at
        ],
    )?;
    Ok(event)
}

pub struct AuditEntry<'a> {
    pub run_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub actor_id: &'a str,
    pub event_kind: &'a str,
    pub payload: &'a Value,
}

pub fn record_audit(db: &Connection, scope: &OwnerScope, entry: &AuditEntry<'_>, now: DateTime<Utc>) -> Result<AuditEvent, FactoryError> {
    let tx = begin(db)?;
    let event = append_audit_event(&tx, scope, entry.run_id, entry.task_id, entry.actor_id, entry.event_kind, entry.payload, now)?;
    tx.commit()?;
    Ok(event)
}

pub fn list_audit_events(db: &Connection, scope: &OwnerScope, run_id: Option<&str>) -> Result<Vec<AuditEvent>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "SELECT {AUDIT_COLUMNS} FROM factory_audit_events WHERE owner_id = ?1 AND (?2 IS NULL OR run_id = ?2) ORDER BY seq"
    ))?;
    let events = statement.query_map(params![scope.owner_id, run_id], audit_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(events)
}

pub fn verify_audit_chain(db: &Connection, owner_id: &str) -> Result<usize, FactoryError> {
    let events = list_audit_events(db, &OwnerScope::new(owner_id, None), None)?;
    let mut previous = GENESIS_HASH.to_owned();
    for (index, event) in events.iter().enumerate() {
        let expected_seq = index as i64 + 1;
        if event.seq != expected_seq {
            return Err(FactoryError::AuditChainBroken { seq: expected_seq, reason: "an event is missing" });
        }
        if event.prev_hash != previous {
            return Err(FactoryError::AuditChainBroken { seq: event.seq, reason: "it does not follow the previous event" });
        }
        if audit_event_hash(event) != event.event_hash {
            return Err(FactoryError::AuditChainBroken { seq: event.seq, reason: "its contents were changed" });
        }
        previous = event.event_hash.clone();
    }
    Ok(events.len())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutboxStatus {
    Pending,
    Claimed,
    Done,
    Dead,
}

impl OutboxStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Claimed => "claimed",
            Self::Done => "done",
            Self::Dead => "dead",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "claimed" => Some(Self::Claimed),
            "done" => Some(Self::Done),
            "dead" => Some(Self::Dead),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct OutboxItem {
    pub id: String,
    pub owner_id: String,
    pub org_id: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub idempotency_key: String,
    pub kind: String,
    pub payload: Value,
    pub status: OutboxStatus,
    pub attempts: u32,
    pub max_attempts: u32,
    pub next_retry_at: String,
    pub lease_holder: Option<String>,
    pub lease_expires_at: Option<String>,
    pub last_error: Option<String>,
}

impl OutboxItem {
    pub fn scope(&self) -> OwnerScope {
        OwnerScope::new(self.owner_id.clone(), self.org_id.clone())
    }
}

const OUTBOX_COLUMNS: &str = "id, owner_id, org_id, run_id, task_id, idempotency_key, kind, payload_json, status, attempts, max_attempts, next_retry_at, lease_holder, lease_expires_at, last_error";

fn outbox_row(row: &Row<'_>) -> rusqlite::Result<OutboxItem> {
    Ok(OutboxItem {
        id: row.get(0)?,
        owner_id: row.get(1)?,
        org_id: row.get(2)?,
        run_id: row.get(3)?,
        task_id: row.get(4)?,
        idempotency_key: row.get(5)?,
        kind: row.get(6)?,
        payload: json_column(7, row.get(7)?)?,
        status: parse_column(8, row.get(8)?, OutboxStatus::parse)?,
        attempts: row.get(9)?,
        max_attempts: row.get(10)?,
        next_retry_at: row.get(11)?,
        lease_holder: row.get(12)?,
        lease_expires_at: row.get(13)?,
        last_error: row.get(14)?,
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct NewOutboxItem<'a> {
    pub run_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub idempotency_key: String,
    pub kind: &'a str,
    pub payload: Value,
    pub max_attempts: u32,
}

pub fn enqueue(db: &Connection, scope: &OwnerScope, item: &NewOutboxItem<'_>, now: DateTime<Utc>) -> Result<bool, FactoryError> {
    let at = stamp(now);
    let inserted = db.execute(
        "INSERT OR IGNORE INTO factory_outbox(id, owner_id, org_id, run_id, task_id, idempotency_key, kind, payload_json, status, attempts, max_attempts, next_retry_at, created_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', 0, ?9, ?10, ?10, ?10)",
        params![
            new_id(),
            scope.owner_id,
            scope.org_id,
            item.run_id,
            item.task_id,
            item.idempotency_key,
            item.kind,
            canonical_json(&item.payload),
            item.max_attempts.max(1),
            at
        ],
    )?;
    Ok(inserted == 1)
}

pub fn outbox_item(db: &Connection, id: &str) -> Result<Option<OutboxItem>, FactoryError> {
    Ok(db.query_row(&format!("SELECT {OUTBOX_COLUMNS} FROM factory_outbox WHERE id = ?1"), params![id], outbox_row).optional()?)
}

pub fn outbox_by_key(db: &Connection, scope: &OwnerScope, key: &str) -> Result<Option<OutboxItem>, FactoryError> {
    Ok(db
        .query_row(
            &format!("SELECT {OUTBOX_COLUMNS} FROM factory_outbox WHERE owner_id = ?1 AND idempotency_key = ?2"),
            params![scope.owner_id, key],
            outbox_row,
        )
        .optional()?)
}

pub fn list_outbox(db: &Connection, run_id: &str) -> Result<Vec<OutboxItem>, FactoryError> {
    let mut statement =
        db.prepare(&format!("SELECT {OUTBOX_COLUMNS} FROM factory_outbox WHERE run_id = ?1 ORDER BY created_at, id"))?;
    let items = statement.query_map(params![run_id], outbox_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(items)
}

pub fn claim_due(db: &Connection, worker: &str, now: DateTime<Utc>, lease: Duration, limit: usize) -> Result<Vec<OutboxItem>, FactoryError> {
    let at = stamp(now);
    let due: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM factory_outbox WHERE status = 'pending' AND next_retry_at <= ?1)
             OR EXISTS(SELECT 1 FROM factory_outbox WHERE status = 'claimed' AND lease_expires_at <= ?1)",
        params![at],
        |row| row.get(0),
    )?;
    if !due {
        return Ok(Vec::new());
    }
    let tx = begin(db)?;
    let expires = stamp(now + lease);
    tx.execute(
        "UPDATE factory_outbox SET status = 'dead', lease_holder = NULL, lease_expires_at = NULL,
             last_error = COALESCE(last_error, 'the last attempt never finished'), updated_at = ?1
         WHERE status = 'claimed' AND lease_expires_at <= ?1 AND attempts >= max_attempts",
        params![at],
    )?;
    let candidates: Vec<OutboxItem> = {
        let mut statement = tx.prepare(&format!(
            "SELECT {OUTBOX_COLUMNS} FROM factory_outbox
             WHERE (status = 'pending' AND next_retry_at <= ?1)
                OR (status = 'claimed' AND lease_expires_at <= ?1)
             ORDER BY next_retry_at, created_at, id
             LIMIT ?2"
        ))?;
        let rows = statement.query_map(params![at, limit as i64], outbox_row)?.collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let mut claimed = Vec::new();
    for mut item in candidates {
        item.attempts += 1;
        tx.execute(
            "UPDATE factory_outbox SET status = 'claimed', attempts = ?2, lease_holder = ?3, lease_expires_at = ?4, updated_at = ?5
             WHERE id = ?1",
            params![item.id, item.attempts, worker, expires, at],
        )?;
        item.status = OutboxStatus::Claimed;
        item.lease_holder = Some(worker.to_owned());
        item.lease_expires_at = Some(expires.clone());
        claimed.push(item);
    }
    tx.commit()?;
    Ok(claimed)
}

pub fn ack(db: &Connection, id: &str, worker: &str, attempt: u32, now: DateTime<Utc>) -> Result<(), FactoryError> {
    let changed = db.execute(
        "UPDATE factory_outbox SET status = 'done', lease_holder = NULL, lease_expires_at = NULL, last_error = NULL, updated_at = ?4
         WHERE id = ?1 AND status = 'claimed' AND lease_holder = ?2 AND attempts = ?3",
        params![id, worker, attempt, stamp(now)],
    )?;
    if changed == 0 {
        return Err(FactoryError::LeaseLost);
    }
    Ok(())
}

pub fn prune_outbox(db: &Connection, before: DateTime<Utc>) -> Result<usize, FactoryError> {
    Ok(db.execute("DELETE FROM factory_outbox WHERE status = 'done' AND updated_at < ?1", params![stamp(before)])?)
}

pub fn outbox_backoff(attempts: u32) -> Duration {
    let exponent = attempts.saturating_sub(1).min(20);
    Duration::seconds((OUTBOX_BACKOFF_BASE_SECONDS << exponent).min(OUTBOX_BACKOFF_CAP_SECONDS))
}

pub fn retry_later(db: &Connection, id: &str, worker: &str, attempt: u32, error: &str, now: DateTime<Utc>) -> Result<OutboxStatus, FactoryError> {
    let tx = begin(db)?;
    let max_attempts: Option<u32> = tx
        .query_row(
            "SELECT max_attempts FROM factory_outbox WHERE id = ?1 AND status = 'claimed' AND lease_holder = ?2 AND attempts = ?3",
            params![id, worker, attempt],
            |row| row.get(0),
        )
        .optional()?;
    let Some(max_attempts) = max_attempts else {
        return Err(FactoryError::LeaseLost);
    };
    let status = if attempt >= max_attempts { OutboxStatus::Dead } else { OutboxStatus::Pending };
    tx.execute(
        "UPDATE factory_outbox SET status = ?2, lease_holder = NULL, lease_expires_at = NULL, last_error = ?3,
             next_retry_at = ?4, updated_at = ?5
         WHERE id = ?1",
        params![id, status.as_str(), error, stamp(now + outbox_backoff(attempt)), stamp(now)],
    )?;
    tx.commit()?;
    Ok(status)
}

const INITIATIVE_COLUMNS: &str =
    "id, owner_id, org_id, title, goal, status, budget_usd_cents, spent_usd_cents, created_by, created_at, updated_at";

fn initiative_row(row: &Row<'_>) -> rusqlite::Result<FactoryInitiative> {
    Ok(FactoryInitiative {
        id: row.get(0)?,
        owner_id: row.get(1)?,
        org_id: row.get(2)?,
        title: row.get(3)?,
        goal: row.get(4)?,
        status: parse_column(5, row.get(5)?, FactoryInitiativeStatus::parse)?,
        budget_usd_cents: row.get(6)?,
        spent_usd_cents: row.get(7)?,
        created_by: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

pub fn create_initiative(
    db: &Connection,
    scope: &OwnerScope,
    actor: &Actor,
    title: &str,
    goal: &str,
    budget_usd_cents: Option<i64>,
    now: DateTime<Utc>,
) -> Result<FactoryInitiative, FactoryError> {
    let title = clean_text("title", title, MAX_FACTORY_TITLE_CHARS)?;
    let goal = clean_text("goal", goal, MAX_FACTORY_GOAL_CHARS)?;
    non_negative("budgetUsdCents", budget_usd_cents)?;
    let tx = begin(db)?;
    let id = new_id();
    let at = stamp(now);
    tx.execute(
        &format!("INSERT INTO factory_initiatives({INITIATIVE_COLUMNS}) VALUES(?1, ?2, ?3, ?4, ?5, 'active', ?6, 0, ?7, ?8, ?8)"),
        params![id, scope.owner_id, scope.org_id, title, goal, budget_usd_cents, actor.label(), at],
    )?;
    append_audit_event(&tx, scope, None, None, &actor.label(), "initiative_created", &json!({"initiativeId": id, "title": title}), now)?;
    tx.commit()?;
    get_initiative(db, scope, &id)?.ok_or(FactoryError::NotFound { what: "initiative" })
}

pub fn get_initiative(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<FactoryInitiative>, FactoryError> {
    Ok(db
        .query_row(
            &format!("SELECT {INITIATIVE_COLUMNS} FROM factory_initiatives WHERE id = ?1 AND owner_id = ?2"),
            params![id, scope.owner_id],
            initiative_row,
        )
        .optional()?)
}

pub fn list_initiatives(db: &Connection, scope: &OwnerScope, include_archived: bool) -> Result<Vec<FactoryInitiative>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "SELECT {INITIATIVE_COLUMNS} FROM factory_initiatives
         WHERE owner_id = ?1 AND (?2 OR status = 'active')
         ORDER BY updated_at DESC, id"
    ))?;
    let rows = statement.query_map(params![scope.owner_id, include_archived], initiative_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

const RUN_COLUMNS: &str = "r.id, r.initiative_id, r.owner_id, r.org_id, r.project_id, r.trail_id, r.workflow_ref, r.autonomy_tier, r.stage, r.overlay,
     r.blueprint_revision_id, v.sha256, r.runner_id, r.policy_hash, r.policy_json, r.budget_usd_cents, r.budget_tokens,
     r.spent_usd_cents, r.spent_tokens, r.lease_holder, r.lease_expires_at, r.created_by, r.created_at, r.updated_at, r.lease_epoch";
const RUN_FROM: &str = "factory_runs r LEFT JOIN factory_revisions v ON v.id = r.blueprint_revision_id";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunRecord {
    pub run: FactoryRun,
    pub policy: EffectivePolicy,
    pub lease_epoch: i64,
}

impl RunRecord {
    pub fn snapshot(&self) -> RunSnapshot {
        RunSnapshot {
            stage: self.run.stage,
            overlay: self.run.overlay,
            autonomy_tier: self.run.autonomy_tier,
            blueprint_approved: self.run.blueprint_revision_id.is_some(),
            tier_ceiling: self.policy.max_autonomy_tier,
            require_human_blueprint_approval: self.policy.require_human_blueprint_approval,
        }
    }

    pub fn scope(&self) -> OwnerScope {
        OwnerScope::new(self.run.owner_id.clone(), self.run.org_id.clone())
    }

    fn live_lease(&self, now: DateTime<Utc>) -> Option<(&str, &str)> {
        let holder = self.run.lease_holder.as_deref()?;
        let expires = self.run.lease_expires_at.as_deref()?;
        (expires > stamp(now).as_str()).then_some((holder, expires))
    }
}

fn run_row(row: &Row<'_>) -> rusqlite::Result<RunRecord> {
    let policy: EffectivePolicy = json_column(14, row.get(14)?)?;
    Ok(RunRecord {
        run: FactoryRun {
            id: row.get(0)?,
            initiative_id: row.get(1)?,
            owner_id: row.get(2)?,
            org_id: row.get(3)?,
            project_id: row.get(4)?,
            trail_id: row.get(5)?,
            workflow_ref: row.get(6)?,
            autonomy_tier: parse_column(7, row.get(7)?, AutonomyTier::parse)?,
            stage: parse_column(8, row.get(8)?, RunStage::parse)?,
            overlay: parse_column(9, row.get(9)?, RunOverlay::parse)?,
            blueprint_revision_id: row.get(10)?,
            blueprint_sha256: row.get(11)?,
            runner_id: row.get(12)?,
            policy_hash: row.get(13)?,
            autonomy_ceiling: policy.max_autonomy_tier,
            budget_usd_cents: row.get(15)?,
            budget_tokens: row.get(16)?,
            spent_usd_cents: row.get(17)?,
            spent_tokens: row.get(18)?,
            lease_holder: row.get(19)?,
            lease_expires_at: row.get(20)?,
            created_by: row.get(21)?,
            created_at: row.get(22)?,
            updated_at: row.get(23)?,
        },
        policy,
        lease_epoch: row.get(24)?,
    })
}

pub fn get_run_record(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<RunRecord>, FactoryError> {
    Ok(db
        .query_row(&format!("SELECT {RUN_COLUMNS} FROM {RUN_FROM} WHERE r.id = ?1 AND r.owner_id = ?2"), params![id, scope.owner_id], run_row)
        .optional()?)
}

fn require_run(db: &Connection, scope: &OwnerScope, id: &str) -> Result<RunRecord, FactoryError> {
    get_run_record(db, scope, id)?.ok_or(FactoryError::NotFound { what: "run" })
}

pub fn get_run(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<FactoryRun>, FactoryError> {
    Ok(get_run_record(db, scope, id)?.map(|record| record.run))
}

pub fn list_runs(
    db: &Connection,
    scope: &OwnerScope,
    initiative_id: Option<&str>,
    include_finished: bool,
) -> Result<Vec<FactoryRun>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "SELECT {RUN_COLUMNS} FROM {RUN_FROM}
         WHERE r.owner_id = ?1 AND (?2 IS NULL OR r.initiative_id = ?2)
           AND (?3 OR (r.stage <> 'done' AND r.overlay NOT IN ('stopped', 'failed')))
         ORDER BY r.updated_at DESC, r.id"
    ))?;
    let rows = statement
        .query_map(params![scope.owner_id, initiative_id, include_finished], run_row)?
        .map(|row| row.map(|record| record.run))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct StartRun {
    pub initiative_id: String,
    pub autonomy_tier: Option<AutonomyTier>,
    pub project_id: Option<String>,
    pub trail_id: Option<String>,
    pub workflow_ref: Option<String>,
    pub budget_usd_cents: Option<i64>,
    pub budget_tokens: Option<i64>,
}

fn tighter(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, None) => a,
        (None, b) => b,
    }
}

fn optional_ref(field: &str, value: Option<&str>) -> Result<Option<String>, FactoryError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let value = clean_text(field, value, MAX_REF_CHARS)?;
    if value.chars().any(char::is_control) {
        return Err(FactoryError::Invalid(format!("A {field} cannot contain control characters.")));
    }
    Ok(Some(value))
}

fn within_budget(field: &'static str, requested: Option<i64>, max: Option<i64>) -> Result<Option<i64>, FactoryError> {
    non_negative(field, requested)?;
    match (requested, max) {
        (Some(requested), Some(max)) if requested > max => Err(FactoryError::BudgetAbovePolicy { field, requested, max }),
        (Some(requested), _) => Ok(Some(requested)),
        (None, max) => Ok(max),
    }
}

fn refuse<T>(
    tx: Transaction<'_>,
    scope: &OwnerScope,
    run_id: Option<&str>,
    actor: &Actor,
    attempted: &str,
    error: FactoryError,
    now: DateTime<Utc>,
) -> Result<T, FactoryError> {
    append_audit_event(
        &tx,
        scope,
        run_id,
        None,
        &actor.label(),
        "transition_rejected",
        &json!({"attempted": attempted, "code": error.code(), "message": error.to_string()}),
        now,
    )?;
    tx.commit()?;
    Err(error)
}

fn notify_run_changed(db: &Connection, scope: &OwnerScope, run_id: &str, event: &AuditEvent, now: DateTime<Utc>) -> Result<(), FactoryError> {
    enqueue(
        db,
        scope,
        &NewOutboxItem {
            run_id: Some(run_id),
            task_id: None,
            idempotency_key: format!("audit:{}:{}", event.id, OUTBOX_NOTIFY_RUN_CHANGED),
            kind: OUTBOX_NOTIFY_RUN_CHANGED,
            payload: json!({"runId": run_id}),
            max_attempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
        },
        now,
    )?;
    Ok(())
}

pub fn start_run(
    db: &Connection,
    scope: &OwnerScope,
    actor: &Actor,
    request: &StartRun,
    layers: &[PolicyLayer],
    now: DateTime<Utc>,
) -> Result<FactoryRun, FactoryError> {
    let tx = begin(db)?;
    let initiative = get_initiative(&tx, scope, &request.initiative_id)?.ok_or(FactoryError::NotFound { what: "initiative" })?;
    let scope = &OwnerScope::new(initiative.owner_id.clone(), initiative.org_id.clone());
    if initiative.status != FactoryInitiativeStatus::Active {
        return refuse(tx, scope, None, actor, "run_start", FactoryError::Invalid("That initiative is archived.".into()), now);
    }
    let policy = match policy_merge::merge(layers) {
        Ok(policy) => policy,
        Err(error) => return refuse(tx, scope, None, actor, "run_start", error.into(), now),
    };
    let tier = request.autonomy_tier.unwrap_or(AutonomyTier::L1);
    let snapshot = match machine::start(tier, policy.max_autonomy_tier, policy.require_human_blueprint_approval) {
        Ok(snapshot) => snapshot,
        Err(rejection) => return refuse(tx, scope, None, actor, "run_start", rejection.into(), now),
    };
    let usd_cap = tighter(policy.max_budget_usd_cents, initiative.budget_usd_cents);
    let checked = within_budget("budgetUsdCents", request.budget_usd_cents, usd_cap).and_then(|usd| {
        let tokens = within_budget("budgetTokens", request.budget_tokens, policy.max_budget_tokens)?;
        let project_id = optional_ref("project id", request.project_id.as_deref())?;
        let trail_id = optional_ref("trail id", request.trail_id.as_deref())?;
        let workflow_ref = optional_ref("workflow reference", request.workflow_ref.as_deref())?;
        Ok((usd, tokens, project_id, trail_id, workflow_ref))
    });
    let (budget_usd_cents, budget_tokens, project_id, trail_id, workflow_ref) = match checked {
        Ok(checked) => checked,
        Err(error) => return refuse(tx, scope, None, actor, "run_start", error, now),
    };
    let id = new_id();
    let at = stamp(now);
    let policy_json = super::canonical::canonical_json_of(&policy)?;
    let policy_hash = policy.hash()?;
    tx.execute(
        "INSERT INTO factory_runs(id, initiative_id, owner_id, org_id, project_id, trail_id, workflow_ref, autonomy_tier, stage, overlay,
             policy_hash, policy_json, budget_usd_cents, budget_tokens, created_by, created_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?16)",
        params![
            id,
            initiative.id,
            initiative.owner_id,
            initiative.org_id,
            project_id,
            trail_id,
            workflow_ref,
            snapshot.autonomy_tier.as_str(),
            snapshot.stage.as_str(),
            snapshot.overlay.as_str(),
            policy_hash,
            policy_json,
            budget_usd_cents,
            budget_tokens,
            actor.label(),
            at
        ],
    )?;
    tx.execute("UPDATE factory_initiatives SET updated_at = ?2 WHERE id = ?1", params![initiative.id, at])?;
    let event = append_audit_event(
        &tx,
        scope,
        Some(&id),
        None,
        &actor.label(),
        "run_started",
        &json!({"autonomyTier": snapshot.autonomy_tier, "policyHash": policy_hash, "initiativeId": initiative.id}),
        now,
    )?;
    notify_run_changed(&tx, scope, &id, &event, now)?;
    tx.commit()?;
    Ok(require_run(db, scope, &id)?.run)
}

fn command_json(command: &RunCommand) -> Value {
    match command {
        RunCommand::Advance { to } => json!({"command": "advance", "to": to}),
        RunCommand::Pause => json!({"command": "pause"}),
        RunCommand::Resume => json!({"command": "resume"}),
        RunCommand::Stop => json!({"command": "stop"}),
        RunCommand::Fail => json!({"command": "fail"}),
        RunCommand::SetAutonomyTier { tier } => json!({"command": "setAutonomyTier", "tier": tier}),
        RunCommand::ApproveBlueprint => json!({"command": "approveBlueprint"}),
    }
}

fn snapshot_json(snapshot: &RunSnapshot) -> Value {
    json!({"stage": snapshot.stage, "overlay": snapshot.overlay, "autonomyTier": snapshot.autonomy_tier})
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunLease {
    pub holder: String,
    pub epoch: i64,
    pub expires_at: String,
}

#[derive(Debug, Clone, Copy)]
pub struct Caller<'a> {
    pub actor: &'a Actor,
    pub lease: Option<&'a RunLease>,
}

impl<'a> From<&'a Actor> for Caller<'a> {
    fn from(actor: &'a Actor) -> Self {
        Self { actor, lease: None }
    }
}

impl<'a> From<(&'a Actor, &'a RunLease)> for Caller<'a> {
    fn from((actor, lease): (&'a Actor, &'a RunLease)) -> Self {
        Self { actor, lease: Some(lease) }
    }
}

fn check_lease(record: &RunRecord, caller: &Caller<'_>, now: DateTime<Utc>) -> Result<(), FactoryError> {
    let live = record.live_lease(now);
    match (caller.lease, live) {
        (Some(lease), Some((holder, _))) if holder == lease.holder && record.lease_epoch == lease.epoch => Ok(()),
        (Some(_), _) => Err(FactoryError::LeaseLost),
        (None, Some((holder, expires))) if !caller.actor.is_person() => {
            Err(FactoryError::LeaseHeld { holder: holder.to_owned(), expires_at: expires.to_owned() })
        }
        (None, _) => Ok(()),
    }
}

pub type Applied = Result<RunRecord, FactoryError>;

pub fn apply_command_in<'c>(
    tx: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    caller: impl Into<Caller<'c>>,
    command: &RunCommand,
    now: DateTime<Utc>,
) -> Result<Applied, FactoryError> {
    let caller = caller.into();
    let actor = caller.actor;
    let record = require_run(tx, scope, run_id)?;
    let scope = &record.scope();
    let refused = |error: FactoryError| -> Result<Applied, FactoryError> {
        let mut payload = command_json(command);
        payload["code"] = json!(error.code());
        payload["message"] = json!(error.to_string());
        append_audit_event(tx, scope, Some(run_id), None, &actor.label(), "transition_rejected", &payload, now)?;
        Ok(Err(error))
    };
    if matches!(command, RunCommand::ApproveBlueprint) {
        return refused(FactoryError::Invalid("Approve a Blueprint with its revision and SHA-256.".into()));
    }
    if let Err(error) = check_lease(&record, &caller, now) {
        return refused(error);
    }
    let before = record.snapshot();
    let after = match machine::reduce(&before, command, actor) {
        Ok(after) => after,
        Err(rejection) => return refused(rejection.into()),
    };
    tx.execute(
        "UPDATE factory_runs SET stage = ?2, overlay = ?3, autonomy_tier = ?4, updated_at = ?5 WHERE id = ?1",
        params![run_id, after.stage.as_str(), after.overlay.as_str(), after.autonomy_tier.as_str(), stamp(now)],
    )?;
    let mut payload = command_json(command);
    payload["from"] = snapshot_json(&before);
    payload["to"] = snapshot_json(&after);
    let event = append_audit_event(tx, scope, Some(run_id), None, &actor.label(), command.event_kind(), &payload, now)?;
    notify_run_changed(tx, scope, run_id, &event, now)?;
    Ok(Ok(require_run(tx, scope, run_id)?))
}

pub fn apply_command<'c>(
    db: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    caller: impl Into<Caller<'c>>,
    command: &RunCommand,
    now: DateTime<Utc>,
) -> Result<FactoryRun, FactoryError> {
    let tx = begin(db)?;
    let applied = apply_command_in(&tx, scope, run_id, caller, command, now)?;
    tx.commit()?;
    applied.map(|record| record.run)
}

pub fn acquire_run_lease(
    db: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    holder: &str,
    now: DateTime<Utc>,
    ttl: Duration,
) -> Result<(FactoryRun, RunLease), FactoryError> {
    let holder = holder.trim();
    if holder.is_empty() || holder.chars().count() > MAX_REF_CHARS {
        return Err(FactoryError::Invalid(format!("A lease holder is 1 to {MAX_REF_CHARS} characters.")));
    }
    if ttl <= Duration::zero() {
        return Err(FactoryError::Invalid("A lease must last longer than zero.".into()));
    }
    let tx = begin(db)?;
    let record = require_run(&tx, scope, run_id)?;
    let scope = &record.scope();
    if record.snapshot().is_terminal() {
        return Err(Rejection::RunTerminal.into());
    }
    if let Some((current, expires)) = record.live_lease(now).filter(|(current, _)| *current != holder) {
        return Err(FactoryError::LeaseHeld { holder: current.to_owned(), expires_at: expires.to_owned() });
    }
    let renewing = record.live_lease(now).is_some_and(|(current, _)| current == holder);
    let epoch = if renewing { record.lease_epoch } else { record.lease_epoch + 1 };
    let expires_at = stamp(now + ttl);
    tx.execute(
        "UPDATE factory_runs SET lease_holder = ?2, lease_expires_at = ?3, runner_id = ?2, lease_epoch = ?4 WHERE id = ?1",
        params![run_id, holder, expires_at, epoch],
    )?;
    let previous = record.run.lease_holder.clone().filter(|current| current != holder);
    if let Some(previous) = previous {
        append_audit_event(
            &tx,
            scope,
            Some(run_id),
            None,
            &format!("system:{holder}"),
            "lease_takeover",
            &json!({"previousHolder": previous, "previousExpiresAt": record.run.lease_expires_at, "epoch": epoch}),
            now,
        )?;
    }
    tx.commit()?;
    let lease = RunLease { holder: holder.to_owned(), epoch, expires_at };
    Ok((require_run(db, scope, run_id)?.run, lease))
}

pub fn release_run_lease(db: &Connection, scope: &OwnerScope, run_id: &str, lease: &RunLease) -> Result<(), FactoryError> {
    let changed = db.execute(
        "UPDATE factory_runs SET lease_holder = NULL, lease_expires_at = NULL
         WHERE id = ?1 AND owner_id = ?2 AND lease_holder = ?3 AND lease_epoch = ?4",
        params![run_id, scope.owner_id, lease.holder, lease.epoch],
    )?;
    if changed == 0 {
        return Err(FactoryError::LeaseLost);
    }
    Ok(())
}

const REVISION_COLUMNS: &str =
    "id, run_id, kind, markdown, structured_json, sha256, notes_page_id, approved_by, approved_at, created_at";

fn revision_row(row: &Row<'_>) -> rusqlite::Result<FactoryRevision> {
    Ok(FactoryRevision {
        id: row.get(0)?,
        run_id: row.get(1)?,
        kind: parse_column(2, row.get(2)?, FactoryRevisionKind::parse)?,
        markdown: row.get(3)?,
        structured_json: row.get(4)?,
        sha256: row.get(5)?,
        notes_page_id: row.get(6)?,
        approved_by: row.get(7)?,
        approved_at: row.get(8)?,
        created_at: row.get(9)?,
    })
}

pub fn get_revision(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<FactoryRevision>, FactoryError> {
    Ok(db
        .query_row(
            &format!("SELECT {REVISION_COLUMNS} FROM factory_revisions WHERE id = ?1 AND owner_id = ?2"),
            params![id, scope.owner_id],
            revision_row,
        )
        .optional()?)
}

pub fn list_revisions(db: &Connection, scope: &OwnerScope, run_id: &str) -> Result<Vec<FactoryRevision>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "SELECT {REVISION_COLUMNS} FROM factory_revisions WHERE run_id = ?1 AND owner_id = ?2 ORDER BY created_at, id"
    ))?;
    let rows = statement.query_map(params![run_id, scope.owner_id], revision_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[derive(Debug, Clone, Copy)]
pub struct OutboxFence<'a> {
    pub item_id: &'a str,
    pub worker: &'a str,
    pub attempt: u32,
}

pub fn set_revision_note(
    db: &Connection,
    scope: &OwnerScope,
    revision_id: &str,
    page_id: &str,
    fence: OutboxFence<'_>,
) -> Result<String, FactoryError> {
    let tx = begin(db)?;
    let holds: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM factory_outbox WHERE id = ?1 AND status = 'claimed' AND lease_holder = ?2 AND attempts = ?3)",
        params![fence.item_id, fence.worker, fence.attempt],
        |row| row.get(0),
    )?;
    if !holds {
        return Err(FactoryError::LeaseLost);
    }
    tx.execute(
        "UPDATE factory_revisions SET notes_page_id = ?3 WHERE id = ?1 AND owner_id = ?2 AND notes_page_id IS NULL",
        params![revision_id, scope.owner_id, page_id],
    )?;
    let recorded: Option<Option<String>> = tx
        .query_row(
            "SELECT notes_page_id FROM factory_revisions WHERE id = ?1 AND owner_id = ?2",
            params![revision_id, scope.owner_id],
            |row| row.get(0),
        )
        .optional()?;
    tx.commit()?;
    recorded.flatten().ok_or(FactoryError::NotFound { what: "revision" })
}

#[allow(clippy::too_many_arguments)]
fn record_revision(
    db: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    caller: Caller<'_>,
    reply: &str,
    kind: FactoryRevisionKind,
    now: DateTime<Utc>,
) -> Result<FactoryRevision, FactoryError> {
    let actor = caller.actor;
    let tx = begin(db)?;
    let record = require_run(&tx, scope, run_id)?;
    let scope = &record.scope();
    let (attempted, target, allowed_from): (&str, RunStage, &[RunStage]) = match kind {
        FactoryRevisionKind::PrototypeTake => ("record_prototype_take", RunStage::Prototyping, &[RunStage::Shaping, RunStage::Prototyping]),
        FactoryRevisionKind::Blueprint => {
            ("record_blueprint", RunStage::Blueprint, &[RunStage::Shaping, RunStage::Prototyping, RunStage::Blueprint])
        }
    };
    let snapshot = record.snapshot();
    let gate = check_lease(&record, &caller, now).and_then(|()| {
        if snapshot.is_terminal() {
            Err(Rejection::RunTerminal.into())
        } else if snapshot.overlay != RunOverlay::Running {
            Err(Rejection::RunNotRunning { overlay: snapshot.overlay }.into())
        } else if !allowed_from.contains(&snapshot.stage) {
            Err(Rejection::WrongStage { expected: target, actual: snapshot.stage }.into())
        } else if kind == FactoryRevisionKind::Blueprint && snapshot.blueprint_approved {
            Err(Rejection::BlueprintAlreadyApproved.into())
        } else if snapshot.stage != target && !machine::stage_edge_allowed(snapshot.stage, target) {
            Err(Rejection::InvalidStageTransition { from: snapshot.stage, to: target }.into())
        } else {
            Ok(())
        }
    });
    if let Err(error) = gate {
        return refuse(tx, scope, Some(run_id), actor, attempted, error, now);
    }
    let parsed = match kind {
        FactoryRevisionKind::PrototypeTake => blueprint::parse_prototype(reply)
            .map(|pinned| (blueprint::prototype_markdown(&pinned), pinned.canonical_json, pinned.sha256)),
        FactoryRevisionKind::Blueprint => blueprint::parse_blueprint(reply)
            .map(|pinned| (blueprint::blueprint_markdown(&pinned), pinned.canonical_json, pinned.sha256)),
    };
    let (markdown, canonical_json, sha256) = match parsed {
        Ok(parsed) => parsed,
        Err(error) => return refuse(tx, scope, Some(run_id), actor, attempted, error.into(), now),
    };
    let id = new_id();
    let at = stamp(now);
    tx.execute(
        &format!("INSERT INTO factory_revisions({REVISION_COLUMNS}, owner_id, org_id) VALUES(?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL, NULL, ?7, ?8, ?9)"),
        params![id, run_id, kind.as_str(), markdown, canonical_json, sha256, at, record.run.owner_id, record.run.org_id],
    )?;
    tx.execute("UPDATE factory_runs SET stage = ?2, updated_at = ?3 WHERE id = ?1", params![run_id, target.as_str(), at])?;
    let event = append_audit_event(
        &tx,
        scope,
        Some(run_id),
        None,
        &actor.label(),
        "revision_recorded",
        &json!({"revisionId": id, "kind": kind, "sha256": sha256, "stageFrom": snapshot.stage, "stageTo": target}),
        now,
    )?;
    enqueue(
        &tx,
        scope,
        &NewOutboxItem {
            run_id: Some(run_id),
            task_id: None,
            idempotency_key: format!("revision:{id}:{OUTBOX_MATERIALIZE_NOTE}"),
            kind: OUTBOX_MATERIALIZE_NOTE,
            payload: json!({"revisionId": id}),
            max_attempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
        },
        now,
    )?;
    notify_run_changed(&tx, scope, run_id, &event, now)?;
    tx.commit()?;
    get_revision(db, scope, &id)?.ok_or(FactoryError::NotFound { what: "revision" })
}

pub fn record_prototype_take<'c>(
    db: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    caller: impl Into<Caller<'c>>,
    reply: &str,
    now: DateTime<Utc>,
) -> Result<FactoryRevision, FactoryError> {
    record_revision(db, scope, run_id, caller.into(), reply, FactoryRevisionKind::PrototypeTake, now)
}

pub fn record_blueprint<'c>(
    db: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    caller: impl Into<Caller<'c>>,
    reply: &str,
    now: DateTime<Utc>,
) -> Result<FactoryRevision, FactoryError> {
    record_revision(db, scope, run_id, caller.into(), reply, FactoryRevisionKind::Blueprint, now)
}

const TASK_COLUMNS: &str = "id, run_id, repo_id, key, title, risk_class, depends_on_json, lane_id, stack_base_branch, branch, state, attempt,
     max_attempts, builder_chat_id, sandbox_id, head_sha, pr_number, pr_url, updated_at";

fn task_row(row: &Row<'_>) -> rusqlite::Result<FactoryTask> {
    Ok(FactoryTask {
        id: row.get(0)?,
        run_id: row.get(1)?,
        repo_id: row.get(2)?,
        key: row.get(3)?,
        title: row.get(4)?,
        risk_class: parse_column(5, row.get(5)?, machine::RiskClass::parse)?,
        depends_on: json_column(6, row.get(6)?)?,
        lane_id: row.get(7)?,
        stack_base_branch: row.get(8)?,
        branch: row.get(9)?,
        state: parse_column(10, row.get(10)?, TaskState::parse)?,
        attempt: row.get(11)?,
        max_attempts: row.get(12)?,
        builder_chat_id: row.get(13)?,
        sandbox_id: row.get(14)?,
        head_sha: row.get(15)?,
        pr_number: row.get(16)?,
        pr_url: row.get(17)?,
        updated_at: row.get(18)?,
    })
}

pub fn list_tasks(db: &Connection, scope: &OwnerScope, run_id: &str) -> Result<Vec<FactoryTask>, FactoryError> {
    let mut statement =
        db.prepare(&format!("SELECT {TASK_COLUMNS} FROM factory_tasks WHERE run_id = ?1 AND owner_id = ?2 ORDER BY rowid"))?;
    let rows = statement.query_map(params![run_id, scope.owner_id], task_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn get_task(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<FactoryTask>, FactoryError> {
    Ok(db
        .query_row(&format!("SELECT {TASK_COLUMNS} FROM factory_tasks WHERE id = ?1 AND owner_id = ?2"), params![id, scope.owner_id], task_row)
        .optional()?)
}

#[allow(clippy::too_many_arguments)]
pub fn approve_blueprint<'c>(
    db: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    revision_id: &str,
    expected_sha256: &str,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<(FactoryRun, Vec<FactoryTask>), FactoryError> {
    let caller = caller.into();
    let actor = caller.actor;
    let tx = begin(db)?;
    let record = require_run(&tx, scope, run_id)?;
    let scope = &record.scope();
    if let Err(error) = check_lease(&record, &caller, now) {
        return refuse(tx, scope, Some(run_id), actor, "approve_blueprint", error, now);
    }
    let revision = match get_revision(&tx, scope, revision_id)? {
        Some(revision) if revision.run_id == run_id => revision,
        _ => return refuse(tx, scope, Some(run_id), actor, "approve_blueprint", FactoryError::NotFound { what: "revision" }, now),
    };
    if revision.kind != FactoryRevisionKind::Blueprint {
        return refuse(tx, scope, Some(run_id), actor, "approve_blueprint", FactoryError::NotABlueprint, now);
    }
    let before = record.snapshot();
    let after = match machine::reduce(&before, &RunCommand::ApproveBlueprint, actor) {
        Ok(after) => after,
        Err(rejection) => return refuse(tx, scope, Some(run_id), actor, "approve_blueprint", rejection.into(), now),
    };
    let actual = sha256_hex(revision.structured_json.as_bytes());
    if actual != revision.sha256 || actual != expected_sha256 {
        let error = FactoryError::ShaMismatch { expected: expected_sha256.to_owned(), actual };
        return refuse(tx, scope, Some(run_id), actor, "approve_blueprint", error, now);
    }
    let pinned = match blueprint::blueprint_from_json(&revision.structured_json) {
        Ok(pinned) if pinned.sha256 == revision.sha256 => pinned,
        Ok(pinned) => {
            let error = FactoryError::ShaMismatch { expected: revision.sha256.clone(), actual: pinned.sha256 };
            return refuse(tx, scope, Some(run_id), actor, "approve_blueprint", error, now);
        }
        Err(error) => return refuse(tx, scope, Some(run_id), actor, "approve_blueprint", error.into(), now),
    };
    let at = stamp(now);
    tx.execute(
        "UPDATE factory_runs SET blueprint_revision_id = ?2, updated_at = ?3 WHERE id = ?1",
        params![run_id, revision.id, at],
    )?;
    tx.execute(
        "UPDATE factory_revisions SET approved_by = ?2, approved_at = ?3 WHERE id = ?1",
        params![revision.id, actor.label(), at],
    )?;
    for task in &pinned.document.tasks {
        let state = if task.depends_on.is_empty() { TaskState::Ready } else { TaskState::Pending };
        tx.execute(
            "INSERT INTO factory_tasks(id, run_id, owner_id, org_id, repo_id, key, title, risk_class, depends_on_json, state, attempt, max_attempts, updated_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?12)",
            params![
                new_id(),
                run_id,
                record.run.owner_id,
                record.run.org_id,
                task.repo,
                task.key,
                task.title.trim(),
                task.risk.as_str(),
                serde_json::to_string(&task.depends_on).map_err(|error| FactoryError::Invalid(error.to_string()))?,
                state.as_str(),
                DEFAULT_TASK_MAX_ATTEMPTS,
                at
            ],
        )?;
    }
    let event = append_audit_event(
        &tx,
        scope,
        Some(run_id),
        None,
        &actor.label(),
        RunCommand::ApproveBlueprint.event_kind(),
        &json!({"revisionId": revision.id, "sha256": revision.sha256, "tasks": pinned.document.tasks.len(), "approved": after.blueprint_approved}),
        now,
    )?;
    notify_run_changed(&tx, scope, run_id, &event, now)?;
    tx.commit()?;
    Ok((require_run(db, scope, run_id)?.run, list_tasks(db, scope, run_id)?))
}

fn refuse_task<T>(
    tx: Transaction<'_>,
    scope: &OwnerScope,
    task: &FactoryTask,
    to: TaskState,
    actor: &Actor,
    error: FactoryError,
    now: DateTime<Utc>,
) -> Result<T, FactoryError> {
    append_audit_event(
        &tx,
        scope,
        Some(&task.run_id),
        Some(&task.id),
        &actor.label(),
        "transition_rejected",
        &json!({"attempted": "task_transition", "from": task.state, "to": to, "code": error.code(), "message": error.to_string()}),
        now,
    )?;
    tx.commit()?;
    Err(error)
}

fn task_gate(db: &Connection, scope: &OwnerScope, record: &RunRecord, task: &FactoryTask, to: TaskState) -> Result<(), FactoryError> {
    let snapshot = record.snapshot();
    if to != TaskState::Cancelled {
        if snapshot.is_terminal() {
            return Err(Rejection::RunTerminal.into());
        }
        if snapshot.overlay != RunOverlay::Running {
            return Err(Rejection::RunNotRunning { overlay: snapshot.overlay }.into());
        }
    }
    machine::task_transition(task.state, to, task.attempt, task.max_attempts)?;
    if (task.state, to) == (TaskState::Pending, TaskState::Ready) {
        let open: Vec<String> = list_tasks(db, scope, &task.run_id)?
            .into_iter()
            .filter(|other| task.depends_on.contains(&other.key) && other.state != TaskState::Merged)
            .map(|other| other.key)
            .collect();
        if !open.is_empty() {
            return Err(FactoryError::DependenciesOpen { keys: open });
        }
    }
    Ok(())
}

pub fn transition_task<'c>(
    db: &Connection,
    scope: &OwnerScope,
    task_id: &str,
    to: TaskState,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<FactoryTask, FactoryError> {
    let caller = caller.into();
    let actor = caller.actor;
    let tx = begin(db)?;
    let task = get_task(&tx, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    let record = require_run(&tx, scope, &task.run_id)?;
    let scope = &record.scope();
    if let Err(error) = check_lease(&record, &caller, now).and_then(|()| task_gate(&tx, scope, &record, &task, to)) {
        return refuse_task(tx, scope, &task, to, actor, error, now);
    }
    let attempt = if machine::starts_attempt(task.state, to) { task.attempt + 1 } else { task.attempt };
    tx.execute(
        "UPDATE factory_tasks SET state = ?2, attempt = ?3, updated_at = ?4 WHERE id = ?1",
        params![task_id, to.as_str(), attempt, stamp(now)],
    )?;
    let event = append_audit_event(
        &tx,
        scope,
        Some(&task.run_id),
        Some(task_id),
        &actor.label(),
        "task_transitioned",
        &json!({"from": task.state, "to": to, "attempt": attempt}),
        now,
    )?;
    notify_run_changed(&tx, scope, &task.run_id, &event, now)?;
    tx.commit()?;
    get_task(db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })
}

const DECISION_COLUMNS: &str = "id, run_id, task_id, kind, question, options_json, recommended, required_role, required_approvers_json,
     snooze_until, answer, answered_by, answered_at, created_at";

fn decision_row(row: &Row<'_>) -> rusqlite::Result<FactoryDecision> {
    Ok(FactoryDecision {
        id: row.get(0)?,
        run_id: row.get(1)?,
        task_id: row.get(2)?,
        kind: row.get(3)?,
        question: row.get(4)?,
        options: json_column(5, row.get(5)?)?,
        recommended: row.get(6)?,
        required_role: row.get(7)?,
        required_approvers: json_column(8, row.get(8)?)?,
        snooze_until: row.get(9)?,
        answer: row.get(10)?,
        answered_by: row.get(11)?,
        answered_at: row.get(12)?,
        created_at: row.get(13)?,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NewDecision {
    pub task_id: Option<String>,
    pub kind: String,
    pub question: String,
    pub options: Vec<String>,
    pub recommended: Option<String>,
    pub required_role: Option<String>,
    pub required_approvers: Vec<String>,
}

pub fn get_decision(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<FactoryDecision>, FactoryError> {
    Ok(db
        .query_row(
            &format!("SELECT {DECISION_COLUMNS} FROM factory_decisions WHERE id = ?1 AND owner_id = ?2"),
            params![id, scope.owner_id],
            decision_row,
        )
        .optional()?)
}

pub fn list_decisions(db: &Connection, scope: &OwnerScope, run_id: &str) -> Result<Vec<FactoryDecision>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "SELECT {DECISION_COLUMNS} FROM factory_decisions WHERE run_id = ?1 AND owner_id = ?2 ORDER BY created_at, id"
    ))?;
    let rows = statement.query_map(params![run_id, scope.owner_id], decision_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

struct CleanDecision {
    kind: String,
    question: String,
    options: Vec<String>,
    recommended: Option<String>,
    required_role: Option<String>,
    required_approvers: Vec<String>,
}

fn clean_decision(decision: &NewDecision) -> Result<CleanDecision, FactoryError> {
    let kind = clean_text("decision kind", &decision.kind, 64)?;
    let question = clean_text("question", &decision.question, MAX_FACTORY_GOAL_CHARS)?;
    if decision.options.is_empty() || decision.options.len() > MAX_DECISION_OPTIONS {
        return Err(FactoryError::Invalid(format!("A decision needs 1 to {MAX_DECISION_OPTIONS} options.")));
    }
    let mut options = Vec::with_capacity(decision.options.len());
    for option in &decision.options {
        let option = clean_text("option", option, MAX_FACTORY_TITLE_CHARS)?;
        if options.contains(&option) {
            return Err(FactoryError::Invalid(format!("The option {option:?} is listed twice.")));
        }
        options.push(option);
    }
    let recommended = decision.recommended.as_deref().map(str::trim).map(str::to_owned);
    if let Some(recommended) = &recommended {
        if !options.contains(recommended) {
            return Err(FactoryError::NotAnOption { answer: recommended.clone() });
        }
    }
    let required_role = decision.required_role.as_deref().map(|role| clean_text("required role", role, 64)).transpose()?;
    if decision.required_approvers.len() > MAX_DECISION_APPROVERS {
        return Err(FactoryError::Invalid(format!("A decision names at most {MAX_DECISION_APPROVERS} approvers.")));
    }
    let mut required_approvers = Vec::with_capacity(decision.required_approvers.len());
    for approver in &decision.required_approvers {
        let approver = clean_text("approver", approver, MAX_REF_CHARS)?;
        let well_formed = approver
            .split_once(':')
            .is_some_and(|(kind, id)| matches!(kind, "person" | "agent" | "system") && !id.is_empty());
        if !well_formed {
            return Err(FactoryError::Invalid(format!("{approver:?} is not an actor such as person:<id>.")));
        }
        if !required_approvers.contains(&approver) {
            required_approvers.push(approver);
        }
    }
    Ok(CleanDecision { kind, question, options, recommended, required_role, required_approvers })
}

pub fn create_decision<'c>(
    db: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    caller: impl Into<Caller<'c>>,
    decision: &NewDecision,
    now: DateTime<Utc>,
) -> Result<FactoryDecision, FactoryError> {
    let caller = caller.into();
    let actor = caller.actor;
    let clean = clean_decision(decision)?;
    let tx = begin(db)?;
    let record = require_run(&tx, scope, run_id)?;
    let scope = &record.scope();
    let gate = check_lease(&record, &caller, now).and_then(|()| {
        if record.snapshot().is_terminal() {
            Err(Rejection::RunTerminal.into())
        } else {
            Ok(())
        }
    });
    if let Err(error) = gate {
        return refuse(tx, scope, Some(run_id), actor, "create_decision", error, now);
    }
    if let Some(task_id) = &decision.task_id {
        match get_task(&tx, scope, task_id)? {
            Some(task) if task.run_id == run_id => {}
            _ => return Err(FactoryError::NotFound { what: "task" }),
        }
    }
    let id = new_id();
    let options_json = serde_json::to_string(&clean.options).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let approvers_json =
        serde_json::to_string(&clean.required_approvers).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    tx.execute(
        &format!("INSERT INTO factory_decisions({DECISION_COLUMNS}, owner_id, org_id) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, NULL, NULL, NULL, ?10, ?11, ?12)"),
        params![
            id,
            run_id,
            decision.task_id,
            clean.kind,
            clean.question,
            options_json,
            clean.recommended,
            clean.required_role,
            approvers_json,
            stamp(now),
            record.run.owner_id,
            record.run.org_id
        ],
    )?;
    append_audit_event(
        &tx,
        scope,
        Some(run_id),
        decision.task_id.as_deref(),
        &actor.label(),
        "decision_created",
        &json!({"decisionId": id, "kind": clean.kind, "options": clean.options}),
        now,
    )?;
    enqueue(
        &tx,
        scope,
        &NewOutboxItem {
            run_id: Some(run_id),
            task_id: decision.task_id.as_deref(),
            idempotency_key: format!("decision:{id}:{OUTBOX_NOTIFY_DECISION_CREATED}"),
            kind: OUTBOX_NOTIFY_DECISION_CREATED,
            payload: json!({"decisionId": id, "runId": run_id}),
            max_attempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
        },
        now,
    )?;
    tx.commit()?;
    get_decision(db, scope, &id)?.ok_or(FactoryError::NotFound { what: "decision" })
}

fn holds_role(db: &Connection, scope: &OwnerScope, actor: &Actor, role: &str) -> Result<bool, FactoryError> {
    let Actor::Person(person_id) = actor else {
        return Ok(false);
    };
    if scope.owner_id == super::LOCAL_PERSONAL_OWNER {
        return Ok(person_id == super::LOCAL_PERSON);
    }
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT kind, role FROM sync_owners WHERE person_id = ?1 AND owner_id = ?2",
            params![person_id, scope.owner_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(row.is_some_and(|(kind, held)| kind == "person" || held == role))
}

fn may_answer(db: &Connection, scope: &OwnerScope, decision: &FactoryDecision, actor: &Actor) -> Result<bool, FactoryError> {
    let named = if decision.required_approvers.is_empty() {
        actor.is_person()
    } else {
        decision.required_approvers.contains(&actor.label())
    };
    if !named {
        return Ok(false);
    }
    match &decision.required_role {
        Some(role) => holds_role(db, scope, actor, role),
        None => Ok(true),
    }
}

pub fn resolve_decision<'c>(
    db: &Connection,
    scope: &OwnerScope,
    decision_id: &str,
    answer: &str,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<FactoryDecision, FactoryError> {
    let caller = caller.into();
    let actor = caller.actor;
    let tx = begin(db)?;
    let decision = get_decision(&tx, scope, decision_id)?.ok_or(FactoryError::NotFound { what: "decision" })?;
    let record = require_run(&tx, scope, &decision.run_id)?;
    let scope = &record.scope();
    let answer = answer.trim();
    let refusal = if let Err(error) = check_lease(&record, &caller, now) {
        Some(error)
    } else if record.snapshot().is_terminal() {
        Some(Rejection::RunTerminal.into())
    } else if decision.answer.is_some() {
        Some(FactoryError::AlreadyAnswered)
    } else if !decision.options.iter().any(|option| option == answer) {
        Some(FactoryError::NotAnOption { answer: answer.to_owned() })
    } else if !may_answer(&tx, scope, &decision, actor)? {
        Some(FactoryError::NotAnApprover)
    } else {
        None
    };
    if let Some(error) = refusal {
        return refuse(tx, scope, Some(&decision.run_id), actor, "resolve_decision", error, now);
    }
    tx.execute(
        "UPDATE factory_decisions SET answer = ?2, answered_by = ?3, answered_at = ?4 WHERE id = ?1",
        params![decision_id, answer, actor.label(), stamp(now)],
    )?;
    let event = append_audit_event(
        &tx,
        scope,
        Some(&decision.run_id),
        decision.task_id.as_deref(),
        &actor.label(),
        "decision_resolved",
        &json!({"decisionId": decision_id, "answer": answer}),
        now,
    )?;
    notify_run_changed(&tx, scope, &decision.run_id, &event, now)?;
    tx.commit()?;
    get_decision(db, scope, decision_id)?.ok_or(FactoryError::NotFound { what: "decision" })
}

#[cfg(test)]
#[path = "store_tests.rs"]
pub(crate) mod tests;
