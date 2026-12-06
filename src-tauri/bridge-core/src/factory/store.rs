//! The Factory tables: owner-scoped rows, transitions, the outbox, leases and
//! the hash-chained audit log.
//!
//! Every function that reads or writes owned rows takes an [`OwnerScope`] and
//! filters by its `owner_id`, so another owner's rows look like rows that do
//! not exist. Every state change is one `BEGIN IMMEDIATE` transaction that
//! writes the new state, its audit event and the outbox rows it implies. A
//! refused change writes its audit event and nothing else, and commits that.
//!
//! The outbox is at-least-once with fencing: a claim takes a lease and bumps
//! `attempts`, and only the holder at that attempt may ack or retry. A
//! handler must therefore be idempotent by the row's idempotency key, which
//! is what makes a restart mid-dispatch produce each side effect once.

use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use uuid::Uuid;

use bridge_protocol::messages::{
    FactoryDecision, FactoryInitiative, FactoryInitiativeStatus, FactoryIntegrationState, FactoryRevision, FactoryRevisionKind,
    FactoryRun, FactoryTask, MAX_FACTORY_GOAL_CHARS, MAX_FACTORY_TITLE_CHARS,
};

use super::blueprint::{self, BlueprintError, Pinned};
use super::proposal;
use super::dag::{self, Readiness};
use super::canonical::{canonical_json, sha256_hex};
use super::machine::{self, Actor, AutonomyTier, Rejection, RunCommand, RunOverlay, RunSnapshot, RunStage, TaskState};
use super::policy_merge::{self, EffectivePolicy, PolicyLayer, PolicyMergeError};
use crate::BridgeError;

/// The `prev_hash` of an owner's first audit event.
pub const GENESIS_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";
/// Attempts a Blueprint task gets before it stays failed.
pub const DEFAULT_TASK_MAX_ATTEMPTS: u32 = 3;
/// Attempts an outbox row gets before it is parked as dead.
pub const DEFAULT_OUTBOX_MAX_ATTEMPTS: u32 = 8;
const OUTBOX_BACKOFF_BASE_SECONDS: i64 = 5;
const OUTBOX_BACKOFF_CAP_SECONDS: i64 = 15 * 60;
const MAX_DECISION_OPTIONS: usize = 12;
const MAX_DECISION_APPROVERS: usize = 20;
const MAX_REF_CHARS: usize = 200;

pub const OUTBOX_NOTIFY_RUN_CHANGED: &str = "notify_run_changed";
pub const OUTBOX_NOTIFY_DECISION_CREATED: &str = "notify_decision_created";
pub const OUTBOX_MATERIALIZE_NOTE: &str = "materialize_note";

/// The Factory tables. Every one carries `owner_id` and a nullable `org_id`.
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

/// P3 columns: stacking, integration and spend on tasks, runs and
/// initiatives. Added only where missing, so the migration can run twice.
const COLUMNS_P3: [(&str, &str, &str); 16] = [
    ("factory_tasks", "stacked_on", "TEXT"),
    ("factory_tasks", "pr_base_branch", "TEXT"),
    ("factory_tasks", "base_sha", "TEXT"),
    ("factory_tasks", "verified_sha", "TEXT"),
    (
        "factory_tasks",
        "integration_state",
        "TEXT NOT NULL DEFAULT 'none' CHECK (integration_state IN ('none', 'pending', 'conflict'))",
    ),
    ("factory_tasks", "integration_attempts", "INTEGER NOT NULL DEFAULT 0 CHECK (integration_attempts >= 0)"),
    ("factory_tasks", "spent_microusd", "INTEGER NOT NULL DEFAULT 0 CHECK (spent_microusd >= 0)"),
    ("factory_tasks", "spent_input_tokens", "INTEGER NOT NULL DEFAULT 0 CHECK (spent_input_tokens >= 0)"),
    ("factory_tasks", "spent_output_tokens", "INTEGER NOT NULL DEFAULT 0 CHECK (spent_output_tokens >= 0)"),
    ("factory_runs", "base_branch", "TEXT NOT NULL DEFAULT 'main'"),
    ("factory_runs", "budget_runtime_seconds", "INTEGER CHECK (budget_runtime_seconds IS NULL OR budget_runtime_seconds >= 0)"),
    ("factory_runs", "spent_microusd", "INTEGER NOT NULL DEFAULT 0 CHECK (spent_microusd >= 0)"),
    ("factory_runs", "spent_input_tokens", "INTEGER NOT NULL DEFAULT 0 CHECK (spent_input_tokens >= 0)"),
    ("factory_runs", "spent_output_tokens", "INTEGER NOT NULL DEFAULT 0 CHECK (spent_output_tokens >= 0)"),
    ("factory_runs", "spent_runtime_ms", "INTEGER NOT NULL DEFAULT 0 CHECK (spent_runtime_ms >= 0)"),
    ("factory_initiatives", "spent_microusd", "INTEGER NOT NULL DEFAULT 0 CHECK (spent_microusd >= 0)"),
];

/// P3 tables: the spend ledger (one row per model turn), limits for teams,
/// organizations and projects, and task logs.
const SCHEMA_P3: &str = "CREATE INDEX IF NOT EXISTS idx_factory_tasks_pr ON factory_tasks(pr_number) WHERE pr_number IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_factory_tasks_head ON factory_tasks(head_sha) WHERE head_sha IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_factory_runs_active ON factory_runs(stage, overlay);

        CREATE TABLE IF NOT EXISTS factory_spend (
            turn_id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            org_id TEXT,
            project_id TEXT,
            initiative_id TEXT NOT NULL,
            run_id TEXT NOT NULL REFERENCES factory_runs(id),
            task_id TEXT,
            stage TEXT NOT NULL,
            purpose TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
            output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
            cost_microusd INTEGER CHECK (cost_microusd IS NULL OR cost_microusd >= 0),
            cost_source TEXT NOT NULL,
            runtime_ms INTEGER NOT NULL CHECK (runtime_ms >= 0),
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_factory_spend_owner ON factory_spend(owner_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_factory_spend_org ON factory_spend(org_id, created_at) WHERE org_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_factory_spend_project ON factory_spend(project_id, created_at) WHERE project_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_factory_spend_run ON factory_spend(run_id);

        CREATE TABLE IF NOT EXISTS factory_scope_limits (
            scope_kind TEXT NOT NULL CHECK (scope_kind IN ('team', 'org', 'project')),
            scope_id TEXT NOT NULL,
            budget_usd_cents INTEGER CHECK (budget_usd_cents IS NULL OR budget_usd_cents >= 0),
            budget_tokens INTEGER CHECK (budget_tokens IS NULL OR budget_tokens >= 0),
            budget_runtime_seconds INTEGER CHECK (budget_runtime_seconds IS NULL OR budget_runtime_seconds >= 0),
            max_parallel_tasks INTEGER CHECK (max_parallel_tasks IS NULL OR max_parallel_tasks >= 0),
            set_by TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (scope_kind, scope_id)
        );

        CREATE TABLE IF NOT EXISTS factory_task_log (
            task_id TEXT NOT NULL REFERENCES factory_tasks(id),
            seq INTEGER NOT NULL CHECK (seq >= 1),
            owner_id TEXT NOT NULL,
            run_id TEXT NOT NULL,
            stream TEXT NOT NULL CHECK (stream IN ('builder', 'integrator', 'system')),
            text TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (task_id, seq)
        );";

pub fn install_p3(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    for (table, column, definition) in COLUMNS_P3 {
        crate::store::add_column_if_missing(transaction, table, column, definition)?;
    }
    transaction.execute_batch(SCHEMA_P3)?;
    Ok(())
}

/// Columns P4 adds: the last remediation packet sent to the builder, and
/// when a verification waiting on CI may look again.
const COLUMNS_P4: [(&str, &str, &str); 2] = [("factory_tasks", "remediation_json", "TEXT"), ("factory_tasks", "verify_after", "TEXT")];

const SCHEMA_P4: &str = "CREATE TABLE IF NOT EXISTS factory_holdouts (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            org_id TEXT,
            repo_id TEXT NOT NULL,
            name TEXT NOT NULL,
            scenario_spec_json TEXT NOT NULL,
            runner_cmd TEXT NOT NULL,
            active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
            updated_by TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (owner_id, repo_id, name)
        );

        CREATE TABLE IF NOT EXISTS factory_gates (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            org_id TEXT,
            repo_id TEXT NOT NULL,
            name TEXT NOT NULL,
            dimension TEXT NOT NULL,
            argv_json TEXT NOT NULL,
            timeout_seconds INTEGER NOT NULL CHECK (timeout_seconds > 0),
            required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1)),
            updated_by TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (owner_id, repo_id, name)
        );

        CREATE TABLE IF NOT EXISTS factory_verifications (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES factory_runs(id),
            task_id TEXT NOT NULL REFERENCES factory_tasks(id),
            commit_sha TEXT NOT NULL,
            dimension TEXT NOT NULL,
            name TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('deterministic', 'specialist', 'holdout', 'signal')),
            status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'skipped', 'error', 'pending')),
            model_family TEXT,
            summary TEXT NOT NULL,
            findings_json TEXT NOT NULL,
            artifact_refs_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE (task_id, commit_sha, dimension, name)
        );

        CREATE TABLE IF NOT EXISTS factory_attestations (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES factory_runs(id),
            task_id TEXT NOT NULL REFERENCES factory_tasks(id),
            commit_sha TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            payload_sha256 TEXT NOT NULL,
            signature TEXT NOT NULL,
            key_id TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1)),
            created_at TEXT NOT NULL,
            UNIQUE (task_id, commit_sha)
        );

        CREATE TABLE factory_task_log_p4 (
            task_id TEXT NOT NULL REFERENCES factory_tasks(id),
            seq INTEGER NOT NULL CHECK (seq >= 1),
            owner_id TEXT NOT NULL,
            run_id TEXT NOT NULL,
            stream TEXT NOT NULL CHECK (stream IN ('builder', 'integrator', 'verifier', 'system')),
            text TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (task_id, seq)
        );
        INSERT INTO factory_task_log_p4 SELECT task_id, seq, owner_id, run_id, stream, text, created_at FROM factory_task_log;
        DROP TABLE factory_task_log;
        ALTER TABLE factory_task_log_p4 RENAME TO factory_task_log;";

/// Migration 129: holdouts, gates, check results, attestations, and the
/// `verifier` log stream (SQLite cannot widen a CHECK, so the log table is
/// copied into one that allows it).
/// Migration 130: the evidence vault's index. The bytes live in encrypted
/// files next to the database; never in git.
const SCHEMA_P5: &str = "
CREATE TABLE IF NOT EXISTS factory_evidence (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    org_id TEXT,
    run_id TEXT NOT NULL REFERENCES factory_runs(id),
    task_id TEXT NOT NULL REFERENCES factory_tasks(id),
    commit_sha TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('log','junit','sast','trace','har','cast','screenshot','video','archive')),
    name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    redactions_json TEXT NOT NULL DEFAULT '{}',
    remote_state TEXT NOT NULL DEFAULT 'local' CHECK (remote_state IN ('local','pending','uploaded','failed')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (task_id, commit_sha, sha256)
);
CREATE INDEX IF NOT EXISTS factory_evidence_task ON factory_evidence (task_id, commit_sha);
CREATE INDEX IF NOT EXISTS factory_evidence_expiry ON factory_evidence (expires_at);
CREATE INDEX IF NOT EXISTS factory_evidence_object ON factory_evidence (owner_id, sha256);
";

pub fn install_p5(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(SCHEMA_P5)?;
    Ok(())
}

/// Migration 131: CODEOWNERS on decision cards, and who snoozed and when a
/// card escalated.
const COLUMNS_P6: [(&str, &str, &str); 3] = [
    ("factory_decisions", "codeowners_json", "TEXT NOT NULL DEFAULT '[]'"),
    ("factory_decisions", "escalated_at", "TEXT"),
    ("factory_decisions", "snoozed_by", "TEXT"),
];

/// Migration 132: signal intake, post-merge watches and lessons.
pub fn install_p8(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    super::intake::install_store(transaction)?;
    super::autonomy::install_store(transaction)?;
    super::lessons::install_store(transaction)
}

pub fn install_p6(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    for (table, column, definition) in COLUMNS_P6 {
        crate::store::add_column_if_missing(transaction, table, column, definition)?;
    }
    transaction.execute_batch("CREATE INDEX IF NOT EXISTS idx_factory_decisions_snooze ON factory_decisions(snooze_until) WHERE answered_at IS NULL")?;
    Ok(())
}

pub fn install_p4(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    for (table, column, definition) in COLUMNS_P4 {
        crate::store::add_column_if_missing(transaction, table, column, definition)?;
    }
    transaction.execute_batch(SCHEMA_P4)?;
    Ok(())
}

/// Whose rows a call may see. A solo run's scope is the person's own owner
/// with no organization.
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
    #[error("Policy does not allow Factory work on {provider} models.")]
    ProviderNotAllowed { provider: String },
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
    #[error("A task can start only after {} merged, or one of them has a verified pull request.", keys.join(", "))]
    DependenciesOpen { keys: Vec<String> },
    #[error("A task needs a pushed head before its pull request opens.")]
    HeadMissing,
    #[error("The task's head has no fresh attestation: verify it before opening its pull request.")]
    NotAttested,
    #[error("This artifact passed its retention period and was deleted.")]
    EvidenceExpired,
    #[error("{0}")]
    EvidenceUnscrubbed(String),
    #[error("This artifact is only on this Mac: sign in to Bridge Cloud to share a link to it.")]
    EvidenceLocalOnly,
    #[error("No model is set up for {stage} work. Finish model setup, or pick a model for that profile.")]
    NoProfile { stage: bridge_protocol::messages::FactoryWorkStage },
    #[error("{}", super::budget::exceeded_message(*.scope, *.dimension, *.limit, *.spent))]
    BudgetExceeded {
        scope: bridge_protocol::messages::FactoryBudgetScope,
        dimension: bridge_protocol::messages::FactoryBudgetDimension,
        /// In the dimension's unit: micro-USD, tokens or milliseconds.
        limit: i64,
        spent: i64,
    },
    #[error("Bridge has no price for {model}, and a USD budget applies to this run.")]
    BudgetUnpriced { model: String },
    #[error("Bridge is still loading your account. Try again in a moment.")]
    OwnerPending,
    #[error("The project's .bridge/factory.toml has {problems} problem(s), the first at {first}. Check it with factory/config_validate.")]
    FactoryFileInvalid { problems: usize, first: String },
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
            Self::ProviderNotAllowed { .. } => "provider_not_allowed",
            Self::LeaseHeld { .. } => "lease_held",
            Self::LeaseLost => "lease_lost",
            Self::ShaMismatch { .. } => "sha_mismatch",
            Self::NotABlueprint => "not_a_blueprint",
            Self::AlreadyAnswered => "already_answered",
            Self::NotAnOption { .. } => "not_an_option",
            Self::NotAnApprover => "not_an_approver",
            Self::AuditChainBroken { .. } => "audit_chain_broken",
            Self::DependenciesOpen { .. } => "dependencies_open",
            Self::HeadMissing => "head_missing",
            Self::NotAttested => "not_attested",
            Self::EvidenceExpired => "evidence_expired",
            Self::EvidenceUnscrubbed(_) => "evidence_unscrubbed",
            Self::EvidenceLocalOnly => "evidence_local_only",
            Self::NoProfile { .. } => "no_profile",
            Self::BudgetExceeded { .. } => "budget_exceeded",
            Self::BudgetUnpriced { .. } => "budget_unpriced",
            Self::OwnerPending => "owner_pending",
            Self::FactoryFileInvalid { .. } => "factory_file_invalid",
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

/// Timestamps sort as text: fixed width, UTC, milliseconds.
pub fn stamp(at: DateTime<Utc>) -> String {
    at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

pub(super) fn new_id() -> String {
    Uuid::now_v7().to_string()
}

pub(super) fn begin(db: &Connection) -> Result<Transaction<'_>, FactoryError> {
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

// ---------------------------------------------------------------------------
// Audit log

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

/// The hash an event must carry: SHA-256 of the canonical JSON of every
/// column but its id and its own hash.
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

/// Append an event to the owner's chain. Call inside a write transaction so
/// the sequence number and previous hash cannot race.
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

/// The owner's events in order, optionally for one run.
/// One audit event recorded on its own.
pub struct AuditEntry<'a> {
    pub run_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub actor_id: &'a str,
    pub event_kind: &'a str,
    pub payload: &'a Value,
}

/// Append one audit event in its own `BEGIN IMMEDIATE` transaction. A
/// refusal decided outside the store, such as sandbox admission, is chained
/// like a refused transition.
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

/// Check the owner's whole chain: contiguous sequence numbers from 1, each
/// event pointing at the previous hash, each hash matching its contents.
/// Returns how many events were verified.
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

// ---------------------------------------------------------------------------
// Outbox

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
    /// The claim count. A claim's fence: ack and retry must name it.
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

/// What one outbox row asks for.
#[derive(Debug, Clone, PartialEq)]
pub struct NewOutboxItem<'a> {
    pub run_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub idempotency_key: String,
    pub kind: &'a str,
    pub payload: Value,
    pub max_attempts: u32,
}

/// Queue a side effect. A key that is already queued is left alone and
/// reported as `false`, so replaying a transition never queues twice.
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

/// Every row for one run, oldest first.
pub fn list_outbox(db: &Connection, run_id: &str) -> Result<Vec<OutboxItem>, FactoryError> {
    let mut statement =
        db.prepare(&format!("SELECT {OUTBOX_COLUMNS} FROM factory_outbox WHERE run_id = ?1 ORDER BY created_at, id"))?;
    let items = statement.query_map(params![run_id], outbox_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(items)
}

/// Claim up to `limit` rows: pending rows that are due, and claimed rows
/// whose holder's lease ran out (that holder died). Each claim bumps
/// `attempts`; a row that already used its last attempt is parked as dead.
pub fn claim_due(db: &Connection, worker: &str, now: DateTime<Utc>, lease: Duration, limit: usize) -> Result<Vec<OutboxItem>, FactoryError> {
    let at = stamp(now);
    // An idle outbox costs one indexed read, never a write lock.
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
    // Park abandoned rows that already used their last attempt first, so they
    // never fill the batch ahead of rows that can still run.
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

/// Mark a claimed row done. Refused unless `worker` still holds it at
/// `attempt`: a worker whose lease was taken over cannot finish the row.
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

/// Delete rows that finished before `before`. Their keys embed the id of the
/// change that queued them, so nothing queues the same key again.
pub fn prune_outbox(db: &Connection, before: DateTime<Utc>) -> Result<usize, FactoryError> {
    Ok(db.execute("DELETE FROM factory_outbox WHERE status = 'done' AND updated_at < ?1", params![stamp(before)])?)
}

/// The wait before the next try after `attempts` tries: 5s, 10s, 20s, ...
/// capped at 15 minutes.
pub fn outbox_backoff(attempts: u32) -> Duration {
    let exponent = attempts.saturating_sub(1).min(20);
    Duration::seconds((OUTBOX_BACKOFF_BASE_SECONDS << exponent).min(OUTBOX_BACKOFF_CAP_SECONDS))
}

/// Give a claimed row back after a failure: pending again after a backoff,
/// or dead once it used its last attempt. Fenced like [`ack`].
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

// ---------------------------------------------------------------------------
// Initiatives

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

// ---------------------------------------------------------------------------
// Runs

const RUN_COLUMNS: &str = "r.id, r.initiative_id, r.owner_id, r.org_id, r.project_id, r.trail_id, r.workflow_ref, r.autonomy_tier, r.stage, r.overlay,
     r.blueprint_revision_id, v.sha256, r.runner_id, r.policy_hash, r.policy_json, r.budget_usd_cents, r.budget_tokens,
     r.spent_usd_cents, r.spent_tokens, r.lease_holder, r.lease_expires_at, r.created_by, r.created_at, r.updated_at, r.lease_epoch,
     r.base_branch, r.budget_runtime_seconds, r.spent_microusd, r.spent_input_tokens, r.spent_output_tokens, r.spent_runtime_ms";
const RUN_FROM: &str = "factory_runs r LEFT JOIN factory_revisions v ON v.id = r.blueprint_revision_id";

/// A run with the policy it is held to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunRecord {
    pub run: FactoryRun,
    pub policy: EffectivePolicy,
    /// Bumped each time a different holder takes the run lease.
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

    /// The live lease's holder and expiry, if a lease is live at `now`.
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
            base_branch: row.get(25)?,
            budget_runtime_seconds: row.get(26)?,
            spent_microusd: row.get(27)?,
            spent_input_tokens: row.get(28)?,
            spent_output_tokens: row.get(29)?,
            spent_runtime_ms: row.get(30)?,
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

pub(super) fn require_run(db: &Connection, scope: &OwnerScope, id: &str) -> Result<RunRecord, FactoryError> {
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

/// What starting a run asks for.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct StartRun {
    pub initiative_id: String,
    pub autonomy_tier: Option<AutonomyTier>,
    pub project_id: Option<String>,
    pub trail_id: Option<String>,
    pub workflow_ref: Option<String>,
    pub budget_usd_cents: Option<i64>,
    pub budget_tokens: Option<i64>,
    pub budget_runtime_seconds: Option<i64>,
    /// `main` when absent.
    pub base_branch: Option<String>,
}

/// The tighter of two optional caps; `None` is unlimited.
fn tighter(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, None) => a,
        (None, b) => b,
    }
}

/// An optional reference such as a project or trail id: trimmed, non-empty,
/// short and printable.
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

/// Commit a refusal's audit event, then return the refusal.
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

pub(super) fn notify_run_changed(db: &Connection, scope: &OwnerScope, run_id: &str, event: &AuditEvent, now: DateTime<Utc>) -> Result<(), FactoryError> {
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

/// Start a run under `layers` merged over the platform defaults. A tier or
/// budget above the policy is refused and audited.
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
    // Every row the run writes carries its initiative's owner and organization.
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
    // A run spends from its initiative, so the initiative's budget caps it too.
    let usd_cap = tighter(policy.max_budget_usd_cents, initiative.budget_usd_cents);
    let checked = within_budget("budgetUsdCents", request.budget_usd_cents, usd_cap).and_then(|usd| {
        let tokens = within_budget("budgetTokens", request.budget_tokens, policy.max_budget_tokens)?;
        let runtime = within_budget("budgetRuntimeSeconds", request.budget_runtime_seconds, None)?;
        let project_id = optional_ref("project id", request.project_id.as_deref())?;
        let trail_id = optional_ref("trail id", request.trail_id.as_deref())?;
        let workflow_ref = optional_ref("workflow reference", request.workflow_ref.as_deref())?;
        let base_branch = request.base_branch.as_deref().map_or("main", str::trim).to_owned();
        if !dag::is_valid_base_branch(&base_branch) {
            return Err(FactoryError::Invalid(format!("{base_branch:?} is not a branch a run can target.")));
        }
        Ok(((usd, tokens, runtime), project_id, trail_id, workflow_ref, base_branch))
    });
    let ((budget_usd_cents, budget_tokens, budget_runtime_seconds), project_id, trail_id, workflow_ref, base_branch) = match checked {
        Ok(checked) => checked,
        Err(error) => return refuse(tx, scope, None, actor, "run_start", error, now),
    };
    let id = new_id();
    let at = stamp(now);
    let policy_json = super::canonical::canonical_json_of(&policy)?;
    let policy_hash = policy.hash()?;
    // A run belongs to its initiative's owner, whatever scope asked.
    tx.execute(
        "INSERT INTO factory_runs(id, initiative_id, owner_id, org_id, project_id, trail_id, workflow_ref, autonomy_tier, stage, overlay,
             policy_hash, policy_json, budget_usd_cents, budget_tokens, created_by, created_at, updated_at, base_branch, budget_runtime_seconds)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?16, ?17, ?18)",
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
            at,
            base_branch,
            budget_runtime_seconds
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

/// A run lease as its holder sees it. `epoch` is the fence: it changes each
/// time a different holder takes the lease, so a holder that lost it and
/// later sees its own name again still cannot act.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunLease {
    pub holder: String,
    pub epoch: i64,
    pub expires_at: String,
}

/// Who is acting on a run, and the lease they act under, if any.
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

/// A caller naming a lease must hold it, live, at its epoch. A caller naming
/// none may act only if it is a person, or if nobody holds a live lease: an
/// agent or system actor never acts around another worker's lease.
pub(super) fn check_lease(record: &RunRecord, caller: &Caller<'_>, now: DateTime<Utc>) -> Result<(), FactoryError> {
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

/// The result of applying a command inside a caller's transaction: the run
/// after the change, or the refusal that was audited instead.
pub type Applied = Result<RunRecord, FactoryError>;

/// Apply `command` inside `tx`, which the caller commits. A refusal writes
/// its audit event and returns `Ok(Err(..))` so the caller can commit it.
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

/// Apply `command` to a run in its own transaction. A worker driving the run
/// passes `(actor, lease)`; a person passes just the actor.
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

/// Take, renew or take over the run's lease. A live lease held by another
/// worker is refused; an expired one is taken over and audited. A new holder
/// gets a new epoch; a renewal keeps it.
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

/// Give the lease up. Refused unless `lease` is still the current one.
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

// ---------------------------------------------------------------------------
// Revisions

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

/// The outbox claim a side effect runs under: the row, its worker and the
/// attempt that worker claimed it at.
#[derive(Debug, Clone, Copy)]
pub struct OutboxFence<'a> {
    pub item_id: &'a str,
    pub worker: &'a str,
    pub attempt: u32,
}

/// Record the Notes page a revision was written to, if no page is recorded
/// yet and `fence` still holds its outbox claim. Returns the page now on
/// record: `page_id`, or the one an earlier attempt recorded first. A worker
/// whose claim was taken over records nothing and gets `LeaseLost`.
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
    // The run's state is checked before the reply, so a reply to a finished
    // or paused run is refused for that, whatever the reply says. Recording
    // a proposal moves the run into the matching drafting stage at any tier:
    // drafting is proposing, and every step that acts needs its own approval.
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
        FactoryRevisionKind::PrototypeTake => read_reply(proposal::check_prototype(reply), blueprint::prototype_markdown),
        FactoryRevisionKind::Blueprint => read_reply(proposal::check_blueprint(reply), blueprint::blueprint_markdown),
    };
    let (markdown, canonical_json, sha256, repairs) = match parsed {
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
        &json!({"revisionId": id, "kind": kind, "sha256": sha256, "stageFrom": snapshot.stage, "stageTo": target, "repairs": repairs}),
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
    // Every new revision is news, whether or not the stage moved.
    notify_run_changed(&tx, scope, run_id, &event, now)?;
    tx.commit()?;
    get_revision(db, scope, &id)?.ok_or(FactoryError::NotFound { what: "revision" })
}

/// A reply read forgivingly: its Notes page, canonical JSON, hash and the
/// repairs made (`{path, code}`), or a refusal whose message is the repair
/// prompt to send back.
fn read_reply<T>(checked: proposal::Checked<T>, markdown: fn(&Pinned<T>) -> String) -> Result<(String, String, String, Vec<Value>), BlueprintError> {
    if let Some(refusal) = checked.refusal() {
        return Err(refusal);
    }
    let repairs = checked.repairs.iter().map(|note| json!({"path": note.path, "code": note.code})).collect();
    let pinned = checked.into_result()?;
    Ok((markdown(&pinned), pinned.canonical_json, pinned.sha256, repairs))
}

/// Record a prototype take from an agent's reply. The first take moves a
/// shaping run to prototyping; any number of takes may follow.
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

/// Record a Blueprint draft from an agent's reply. Moves the run to the
/// blueprint stage if it was still shaping or prototyping.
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

// ---------------------------------------------------------------------------
// Tasks

const TASK_COLUMNS: &str = "id, run_id, repo_id, key, title, risk_class, depends_on_json, lane_id, stack_base_branch, branch, state, attempt,
     max_attempts, builder_chat_id, sandbox_id, head_sha, pr_number, pr_url, updated_at, stacked_on, pr_base_branch, base_sha, verified_sha,
     integration_state, integration_attempts, spent_microusd, spent_input_tokens, spent_output_tokens";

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
        stacked_on: row.get(19)?,
        pr_base_branch: row.get(20)?,
        base_sha: row.get(21)?,
        verified_sha: row.get(22)?,
        integration_state: parse_column(23, row.get(23)?, FactoryIntegrationState::parse)?,
        integration_attempts: row.get(24)?,
        spent_microusd: row.get(25)?,
        spent_input_tokens: row.get(26)?,
        spent_output_tokens: row.get(27)?,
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

/// Approve a Blueprint revision: check it still hashes to what the person
/// reviewed, pin it on the run, and expand its tasks, all or nothing.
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

/// Commit a refused task change's audit event, then return the refusal.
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

/// Why `task` may not move to `to` on `record`'s run, if it may not. Only
/// cancelling is allowed once the run stopped or paused; a task becomes ready
/// only once every task it depends on merged.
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
    match (task.state, to) {
        (TaskState::Pending, TaskState::Ready) => match dag::readiness(task, &list_tasks(db, scope, &task.run_id)?) {
            Readiness::Ready { .. } => {}
            Readiness::Wait { open } => return Err(FactoryError::DependenciesOpen { keys: open }),
            Readiness::Cancel { cancelled } => return Err(FactoryError::DependenciesOpen { keys: vec![cancelled] }),
        },
        (TaskState::Verifying, TaskState::PrOpen) => match task.head_sha.as_deref() {
            None => return Err(FactoryError::HeadMissing),
            // Readiness needs a fresh attestation on exactly this head.
            Some(head) if !has_fresh_attestation(db, &task.id, head)? => return Err(FactoryError::NotAttested),
            Some(_) => {}
        },
        _ => {}
    }
    Ok(())
}

/// Move a task along its edges. Starting a task, or sending it back from
/// verification for rework, uses an attempt.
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
    // Verification passed on this head: a child may stack on it.
    if (task.state, to) == (TaskState::Verifying, TaskState::PrOpen) {
        tx.execute("UPDATE factory_tasks SET verified_sha = head_sha WHERE id = ?1", params![task_id])?;
    }
    // A merged parent's stacked children move to the base branch.
    if to == TaskState::Merged {
        super::integrator::mark_after_merge(&tx, &record, &task, &actor.label(), now)?;
        // An L4 merge is watched for its window.
        super::autonomy::open_watch_after_merge(&tx, &record, &task, &actor.label(), now)?;
    }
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

// ---------------------------------------------------------------------------
// Decisions

const DECISION_COLUMNS: &str = "id, run_id, task_id, kind, question, options_json, recommended, required_role, required_approvers_json,
     snooze_until, answer, answered_by, answered_at, created_at, codeowners_json, escalated_at";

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
        codeowners: json_column(14, row.get(14)?)?,
        escalated_at: row.get(15)?,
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
    /// Actor labels (`person:<id>`) allowed to answer; empty means any person
    /// in the owner's scope.
    pub required_approvers: Vec<String>,
    /// CODEOWNERS entries for the paths the card is about. Only a member of
    /// a matching `@org/team` may answer; see `codeowners`.
    pub codeowners: Vec<String>,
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

/// A decision's validated fields: trimmed, bounded, and consistent.
struct CleanDecision {
    kind: String,
    question: String,
    options: Vec<String>,
    recommended: Option<String>,
    required_role: Option<String>,
    required_approvers: Vec<String>,
    codeowners: Vec<String>,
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
    if let Some(role) = &required_role {
        if super::roles::required_rank(role).is_none() {
            return Err(FactoryError::Invalid(format!("{role:?} is not a role a card can require: use {}.", super::roles::REQUIRED.join(", "))));
        }
    }
    if decision.codeowners.len() > MAX_DECISION_APPROVERS {
        return Err(FactoryError::Invalid(format!("A decision names at most {MAX_DECISION_APPROVERS} code owners.")));
    }
    let mut codeowners: Vec<String> = Vec::with_capacity(decision.codeowners.len());
    for owner in &decision.codeowners {
        let owner = owner.trim();
        if !super::codeowners::is_owner(owner) {
            return Err(FactoryError::Invalid(format!("{owner:?} is not a code owner such as @org/team.")));
        }
        if !codeowners.iter().any(|known| known == owner) {
            codeowners.push(owner.to_owned());
        }
    }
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
    Ok(CleanDecision { kind, question, options, recommended, required_role, required_approvers, codeowners })
}

/// Insert a cleaned decision on `record`'s run with its audit event and its
/// `decision_created` notification, inside the caller's transaction.
fn insert_decision(
    tx: &Connection,
    record: &RunRecord,
    actor: &str,
    clean: &CleanDecision,
    task_id: Option<&str>,
    now: DateTime<Utc>,
) -> Result<String, FactoryError> {
    let scope = &record.scope();
    let run_id = record.run.id.as_str();
    if let Some(task_id) = task_id {
        match get_task(tx, scope, task_id)? {
            Some(task) if task.run_id == run_id => {}
            _ => return Err(FactoryError::NotFound { what: "task" }),
        }
    }
    let id = new_id();
    let options_json = serde_json::to_string(&clean.options).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let approvers_json =
        serde_json::to_string(&clean.required_approvers).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let codeowners_json = serde_json::to_string(&clean.codeowners).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    tx.execute(
        "INSERT INTO factory_decisions(id, run_id, task_id, kind, question, options_json, recommended, required_role,
             required_approvers_json, created_at, owner_id, org_id, codeowners_json)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            id,
            run_id,
            task_id,
            clean.kind,
            clean.question,
            options_json,
            clean.recommended,
            clean.required_role,
            approvers_json,
            stamp(now),
            record.run.owner_id,
            record.run.org_id,
            codeowners_json
        ],
    )?;
    append_audit_event(
        tx,
        scope,
        Some(run_id),
        task_id,
        actor,
        "decision_created",
        &json!({"decisionId": id, "kind": clean.kind, "options": clean.options}),
        now,
    )?;
    enqueue(
        tx,
        scope,
        &NewOutboxItem {
            run_id: Some(run_id),
            task_id,
            idempotency_key: format!("decision:{id}:{OUTBOX_NOTIFY_DECISION_CREATED}"),
            kind: OUTBOX_NOTIFY_DECISION_CREATED,
            payload: json!({"decisionId": id, "runId": run_id}),
            max_attempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
        },
        now,
    )?;
    Ok(id)
}

/// Open a card Bridge raises itself (a budget stop, a rebase conflict)
/// inside the caller's transaction, unless one of the same kind for the same
/// task is still unanswered on the run. Returns the open card's id.
pub(super) fn open_card_in(
    tx: &Connection,
    record: &RunRecord,
    actor: &str,
    decision: &NewDecision,
    now: DateTime<Utc>,
) -> Result<String, FactoryError> {
    let open: Option<String> = tx
        .query_row(
            "SELECT id FROM factory_decisions WHERE run_id = ?1 AND kind = ?2 AND task_id IS ?3 AND answered_at IS NULL ORDER BY created_at LIMIT 1",
            params![record.run.id, decision.kind, decision.task_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = open {
        return Ok(id);
    }
    let clean = clean_decision(decision)?;
    insert_decision(tx, record, actor, &clean, decision.task_id.as_deref(), now)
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
    let id = insert_decision(&tx, &record, &actor.label(), &clean, decision.task_id.as_deref(), now)?;
    tx.commit()?;
    get_decision(db, scope, &id)?.ok_or(FactoryError::NotFound { what: "decision" })
}

/// How `actor` belongs to `scope`'s owner: the owner's kind (`person` for
/// their own personal owner) and their membership role. `None` for anyone
/// who is not a person in it.
struct Membership {
    own: bool,
    role: String,
}

fn membership(db: &Connection, scope: &OwnerScope, actor: &Actor) -> Result<Option<Membership>, FactoryError> {
    let Actor::Person(person_id) = actor else {
        return Ok(None);
    };
    if scope.owner_id == super::LOCAL_PERSONAL_OWNER {
        return Ok((person_id == super::LOCAL_PERSON).then(|| Membership { own: true, role: String::new() }));
    }
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT kind, role FROM sync_owners WHERE person_id = ?1 AND owner_id = ?2",
            params![person_id, scope.owner_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(row.map(|(kind, role)| Membership { own: kind == "person", role }))
}

/// Whether `membership` holds `role`. A person holds every role on their
/// own personal owner.
fn holds(membership: Option<&Membership>, role: &str) -> bool {
    membership.is_some_and(|held| held.own || super::roles::satisfies(&held.role, role))
}

/// The Bridge teams `person_id` belongs to in `scope`'s organization.
fn team_names(db: &Connection, scope: &OwnerScope, person_id: &str) -> Result<Vec<String>, FactoryError> {
    let Some(org_id) = &scope.org_id else {
        return Ok(Vec::new());
    };
    let mut statement = db.prepare("SELECT name FROM sync_owners WHERE person_id = ?1 AND kind = 'team' AND org_id = ?2")?;
    let names = statement.query_map(params![person_id, org_id], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
    Ok(names)
}

/// The role a card asks for: its own, or `admin` when its code owners are
/// all people Bridge cannot verify.
pub fn effective_role(decision: &FactoryDecision) -> Option<String> {
    decision.required_role.clone().or_else(|| {
        (!decision.codeowners.is_empty() && !super::codeowners::has_team(&decision.codeowners)).then(|| super::roles::ADMIN.to_owned())
    })
}

/// Who may answer: on an escalated card, an admin; otherwise the named
/// approvers when there are any (else a person), who must hold the card's
/// role, and belong to one of its CODEOWNERS teams when it names any.
pub(super) fn may_answer(db: &Connection, scope: &OwnerScope, decision: &FactoryDecision, actor: &Actor) -> Result<bool, FactoryError> {
    let member = membership(db, scope, actor)?;
    if decision.escalated_at.is_some() && holds(member.as_ref(), super::roles::ADMIN) {
        return Ok(true);
    }
    let named = if decision.required_approvers.is_empty() {
        actor.is_person()
    } else {
        decision.required_approvers.contains(&actor.label())
    };
    if !named {
        return Ok(false);
    }
    if let Some(role) = effective_role(decision) {
        if !holds(member.as_ref(), &role) {
            return Ok(false);
        }
    }
    if super::codeowners::has_team(&decision.codeowners) && !member.as_ref().is_some_and(|held| held.own) {
        let Actor::Person(person_id) = actor else {
            return Ok(false);
        };
        let teams = team_names(db, scope, person_id)?;
        if !super::codeowners::team_approves(&decision.codeowners, teams.iter().map(String::as_str)) {
            return Ok(false);
        }
    }
    Ok(true)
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

#[path = "store_dag.rs"]
mod scheduling;
pub use scheduling::*;

#[path = "store_verify.rs"]
mod verification;
pub use verification::*;

#[path = "store_inbox.rs"]
mod inbox;
pub use inbox::*;

#[path = "store_cloud_sync.rs"]
mod cloud_sync;
pub use cloud_sync::*;

#[path = "store_evidence.rs"]
mod evidence;
pub use evidence::*;
/// The verification test fixtures, for sibling modules' tests.
#[cfg(test)]
pub(crate) use verification::tests as verification_tests;
/// The scheduling test fixtures, for sibling modules' tests.
#[cfg(test)]
pub(crate) use scheduling::tests as scheduling_tests;

#[cfg(test)]
#[path = "store_tests.rs"]
pub(crate) mod tests;
