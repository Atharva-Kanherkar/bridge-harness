//! The sync tables (migration 114). Local first: everything here is the
//! engine's own bookkeeping, next to data that collections keep elsewhere.
//! No column holds a token.

use super::policy::{EffectiveTelemetry, OrgPolicy};
use crate::BridgeError;
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) fn install(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "-- This install as each person's device. The cloud binds a device id
        -- to one person, so a second person on the same Mac gets their own.
        CREATE TABLE IF NOT EXISTS sync_device (
            person_id TEXT PRIMARY KEY,
            id TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        -- The person's own switch per collection. A different person on the
        -- same install has no rows, so everything starts off for them.
        CREATE TABLE IF NOT EXISTS sync_collections (
            person_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 0,
            last_synced_at TEXT,
            last_error TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (person_id, collection)
        );
        -- The cursor per owner and collection. `enabled` is the owner's side
        -- of the switch (always on until organization policy exists);
        -- `person_id` is who synced it, so status counts only their rows.
        CREATE TABLE IF NOT EXISTS sync_state (
            owner_id TEXT NOT NULL,
            owner_kind TEXT NOT NULL CHECK (owner_kind IN ('person', 'team', 'org')),
            collection TEXT NOT NULL,
            last_seq INTEGER NOT NULL DEFAULT 0,
            enabled INTEGER NOT NULL DEFAULT 1,
            local_watermark TEXT,
            person_id TEXT NOT NULL,
            PRIMARY KEY (owner_id, collection)
        );
        -- One queued change per record: a newer local change replaces the
        -- queued one and keeps its base_rev.
        CREATE TABLE IF NOT EXISTS sync_outbox (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            record_id TEXT NOT NULL,
            scope_key TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            base_rev INTEGER NOT NULL,
            payload TEXT,
            deleted INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'parked')),
            last_error TEXT,
            attempt_count INTEGER NOT NULL DEFAULT 0,
            next_attempt_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE (owner_id, collection, record_id)
        );
        CREATE INDEX IF NOT EXISTS idx_sync_outbox_due ON sync_outbox(owner_id, status, next_attempt_at);
        -- The last rev seen per record, for the next push's base_rev, and a
        -- fingerprint of the last synced state (scope and payload), so an
        -- echo is not pushed back.
        CREATE TABLE IF NOT EXISTS sync_record_revs (
            owner_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            record_id TEXT NOT NULL,
            rev INTEGER NOT NULL,
            synced_hash TEXT,
            PRIMARY KEY (owner_id, collection, record_id)
        );
        -- A local change that was not sent (a secret, too large, a bad id or
        -- scope). No payload is kept. Its collection keeps its error until the
        -- record is written cleanly, deleted, or replaced by a pulled version.
        CREATE TABLE IF NOT EXISTS sync_local_refusals (
            owner_id TEXT NOT NULL,
            collection TEXT NOT NULL,
            record_id TEXT NOT NULL,
            reason TEXT NOT NULL,
            PRIMARY KEY (owner_id, collection, record_id)
        );",
    )?;
    Ok(())
}

/// Migration 118: records pulled from a team or organization owner, kept with
/// the owner they came from. They are read only here: nothing gathers local
/// changes for them or pushes them, and no collection's own store is written
/// from them, so a team's rule never turns into the person's own. When the
/// cloud stops serving the owner they are dropped with its cursors.
pub(crate) fn install_shared_records(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_shared_records (
            owner_id TEXT NOT NULL,
            owner_kind TEXT NOT NULL CHECK (owner_kind IN ('team', 'org')),
            collection TEXT NOT NULL,
            record_id TEXT NOT NULL,
            scope_key TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            rev INTEGER NOT NULL,
            locked INTEGER NOT NULL DEFAULT 0,
            payload TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (owner_id, collection, record_id)
        );",
    )?;
    Ok(())
}

/// Migration 116: what changed locally, for the real collections. Triggers
/// write it, so every write path is caught (the API, the taste learner, score
/// recompute, import, and records applied from a pull), and a collection
/// reads it from its watermark. One row per record: a newer change replaces
/// it with a higher `seq`. Delete then insert, not `INSERT OR REPLACE`: a
/// trigger takes the conflict policy of the statement that fired it, so an
/// upsert outside would turn REPLACE into ABORT. Also the evidence count another device reported
/// for a taste rule, since its evidence rows never travel.
pub(crate) fn install_change_log(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    crate::store::add_column_if_missing(transaction, "memory_records", "synced_evidence_count", "INTEGER NOT NULL DEFAULT 0")?;
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_local_changes (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            collection TEXT NOT NULL,
            record_id TEXT NOT NULL,
            UNIQUE (collection, record_id)
        );
        CREATE TRIGGER IF NOT EXISTS sync_log_taste_insert AFTER INSERT ON memory_records
        WHEN NEW.layer = 'taste'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'taste_rule' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('taste_rule', NEW.id);
        END;
        -- Only a change to what the rule syncs: score recompute rewrites
        -- outcome_score on every rule each time, and that stays local.
        CREATE TRIGGER IF NOT EXISTS sync_log_taste_update AFTER UPDATE ON memory_records
        WHEN (NEW.layer = 'taste' OR OLD.layer = 'taste') AND (
            NEW.layer IS NOT OLD.layer OR NEW.scope_key IS NOT OLD.scope_key
            OR NEW.kind IS NOT OLD.kind OR NEW.body IS NOT OLD.body
            OR NEW.status IS NOT OLD.status OR NEW.provenance IS NOT OLD.provenance
            OR NEW.path_globs IS NOT OLD.path_globs OR NEW.pinned IS NOT OLD.pinned
            OR NEW.paused_reason IS NOT OLD.paused_reason
            OR NEW.last_confirmed_at IS NOT OLD.last_confirmed_at
            OR NEW.supersedes IS NOT OLD.supersedes OR NEW.superseded_by IS NOT OLD.superseded_by
            OR NEW.valid_from IS NOT OLD.valid_from OR NEW.valid_to IS NOT OLD.valid_to
            OR NEW.created_at IS NOT OLD.created_at
            OR NEW.synced_evidence_count IS NOT OLD.synced_evidence_count)
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'taste_rule' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('taste_rule', NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_taste_delete AFTER DELETE ON memory_records
        WHEN OLD.layer = 'taste'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'taste_rule' AND record_id = OLD.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('taste_rule', OLD.id);
        END;
        -- A new evidence link moves a rule's evidence count.
        CREATE TRIGGER IF NOT EXISTS sync_log_taste_evidence AFTER INSERT ON memory_evidence
        WHEN (SELECT layer FROM memory_records WHERE id = NEW.record_id) = 'taste'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'taste_rule' AND record_id = NEW.record_id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('taste_rule', NEW.record_id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_settings_insert AFTER INSERT ON configuration_entries
        WHEN NEW.id = 'application' AND NEW.kind IN ('app_preferences_v1', 'chat_defaults_v1')
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'settings' AND record_id = NEW.kind;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('settings', NEW.kind);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_settings_update AFTER UPDATE ON configuration_entries
        WHEN NEW.id = 'application' AND NEW.kind IN ('app_preferences_v1', 'chat_defaults_v1')
            AND NEW.payload IS NOT OLD.payload
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'settings' AND record_id = NEW.kind;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('settings', NEW.kind);
        END;",
    )?;
    Ok(())
}

/// Migration 119: change-log triggers for the `memory` collection (`account:local`
/// memories on the `memory` layer) and `synced_from_remote`, which marks rows
/// written by a cloud pull so local consolidation and dreaming ignore them.
pub(crate) fn install_memory_sync(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    crate::store::add_column_if_missing(transaction, "memory_records", "synced_from_remote", "INTEGER NOT NULL DEFAULT 0")?;
    transaction.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS sync_log_memory_insert AFTER INSERT ON memory_records
        WHEN NEW.layer = 'memory' AND NEW.scope_key = 'account:local'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'memory' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('memory', NEW.id);
        END;
        -- Only synced columns: local usage stamps (`last_used_at`), scores,
        -- expiry timers and extractor metadata stay local.
        CREATE TRIGGER IF NOT EXISTS sync_log_memory_update AFTER UPDATE ON memory_records
        WHEN ((NEW.layer = 'memory' AND NEW.scope_key = 'account:local')
              OR (OLD.layer = 'memory' AND OLD.scope_key = 'account:local'))
          AND (
            NEW.layer IS NOT OLD.layer OR NEW.scope_key IS NOT OLD.scope_key
            OR NEW.kind IS NOT OLD.kind OR NEW.body IS NOT OLD.body
            OR NEW.status IS NOT OLD.status OR NEW.provenance IS NOT OLD.provenance
            OR NEW.supersedes IS NOT OLD.supersedes OR NEW.superseded_by IS NOT OLD.superseded_by
            OR NEW.valid_from IS NOT OLD.valid_from OR NEW.valid_to IS NOT OLD.valid_to
            OR NEW.conflict_group IS NOT OLD.conflict_group OR NEW.created_at IS NOT OLD.created_at)
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'memory' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('memory', NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_memory_delete AFTER DELETE ON memory_records
        WHEN OLD.layer = 'memory' AND OLD.scope_key = 'account:local'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'memory' AND record_id = OLD.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('memory', OLD.id);
        END;",
    )?;
    Ok(())
}

/// Migration 120: change-log triggers for the `workflow` collection. Only
/// definition and binding changes (`INSERT`, `DELETE`, or `UPDATE` of
/// `current_revision_id`, `name`, or `project_id`) are logged; local-only
/// enablement (`enabled`, `disabled_reason`), approvals, and run/effect/event/
/// ingress tables stay on this device.
pub(crate) fn install_workflow_sync(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS sync_log_workflow_insert AFTER INSERT ON workflows
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_workflow_update AFTER UPDATE ON workflows
        WHEN NEW.current_revision_id IS NOT OLD.current_revision_id
          OR NEW.name IS NOT OLD.name
          OR NEW.project_id IS NOT OLD.project_id
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_workflow_delete AFTER DELETE ON workflows
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = OLD.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', OLD.id);
        END;",
    )?;
    Ok(())
}

/// Migration 128: a person's "always allow" grants travel with the personal
/// `workflow` record (its `always_allow`), so adding or removing one logs the
/// workflow. Installed after the backfill, which changes nothing a pushed
/// payload did not already carry.
pub(crate) fn install_workflow_grant_sync(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS sync_log_workflow_grant_insert AFTER INSERT ON workflow_grants
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = NEW.workflow_id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', NEW.workflow_id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_workflow_grant_delete AFTER DELETE ON workflow_grants
        WHEN EXISTS(SELECT 1 FROM workflows WHERE id = OLD.workflow_id)
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = OLD.workflow_id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', OLD.workflow_id);
        END;",
    )?;
    Ok(())
}

/// Migration 129: a team's or organization's workflow (`cloud_owner_id` set)
/// belongs to its owner, so neither its own writes nor a person's grants on it
/// enter the change log: it is never gathered and pushed as the person's own.
/// Runs, effects, steps and transcripts have no trigger at all.
pub(crate) fn install_shared_workflow_sync(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "DROP TRIGGER IF EXISTS sync_log_workflow_insert;
        DROP TRIGGER IF EXISTS sync_log_workflow_update;
        DROP TRIGGER IF EXISTS sync_log_workflow_delete;
        DROP TRIGGER IF EXISTS sync_log_workflow_grant_insert;
        DROP TRIGGER IF EXISTS sync_log_workflow_grant_delete;
        CREATE TRIGGER sync_log_workflow_insert AFTER INSERT ON workflows
        WHEN NEW.cloud_owner_id IS NULL
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', NEW.id);
        END;
        CREATE TRIGGER sync_log_workflow_update AFTER UPDATE ON workflows
        WHEN NEW.cloud_owner_id IS NULL AND OLD.cloud_owner_id IS NULL
          AND (NEW.current_revision_id IS NOT OLD.current_revision_id
            OR NEW.name IS NOT OLD.name
            OR NEW.project_id IS NOT OLD.project_id)
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', NEW.id);
        END;
        CREATE TRIGGER sync_log_workflow_delete AFTER DELETE ON workflows
        WHEN OLD.cloud_owner_id IS NULL
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = OLD.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', OLD.id);
        END;
        CREATE TRIGGER sync_log_workflow_grant_insert AFTER INSERT ON workflow_grants
        WHEN NOT EXISTS(SELECT 1 FROM workflows WHERE id = NEW.workflow_id AND cloud_owner_id IS NOT NULL)
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = NEW.workflow_id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', NEW.workflow_id);
        END;
        CREATE TRIGGER sync_log_workflow_grant_delete AFTER DELETE ON workflow_grants
        WHEN EXISTS(SELECT 1 FROM workflows WHERE id = OLD.workflow_id AND cloud_owner_id IS NULL)
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'workflow' AND record_id = OLD.workflow_id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('workflow', OLD.workflow_id);
        END;",
    )?;
    Ok(())
}

/// Migration 123: organizations and teams on the device.
///
/// Rebuilds `memory_records` so `visibility` accepts `'private' | 'team' | 'org'`
/// and adds nullable `cloud_owner_id`, keeping all rows, indexes, FTS triggers,
/// and sync change-log triggers (scoped to `visibility = 'private'` so shared
/// records never enter `sync_local_changes`). Also creates `sync_owners`, the
/// local cache of the person's organizations and teams from `GET /v1/me`.
const ORG_TEAMS_MIGRATION_SQL: &str = "CREATE TABLE IF NOT EXISTS sync_owners (
            person_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('person', 'team', 'org')),
            name TEXT NOT NULL,
            org_id TEXT,
            parent_owner_id TEXT,
            role TEXT NOT NULL,
            workos_organization_id TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (person_id, owner_id)
        );
        CREATE INDEX IF NOT EXISTS idx_sync_owners_person_kind ON sync_owners(person_id, kind);

        CREATE TABLE memory_records_new (
            id TEXT PRIMARY KEY,
            scope_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            body TEXT NOT NULL,
            provenance TEXT NOT NULL,
            status TEXT NOT NULL,
            source_session_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            supersedes TEXT,
            superseded_by TEXT,
            confidence_bps INTEGER,
            rationale TEXT,
            valid_from TEXT,
            valid_to TEXT,
            expires_at TEXT,
            conflict_group TEXT,
            last_used_at TEXT,
            layer TEXT NOT NULL DEFAULT 'memory' CHECK(layer IN ('memory','taste')),
            path_globs TEXT,
            outcome_score REAL NOT NULL DEFAULT 0,
            last_confirmed_at TEXT,
            visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private', 'team', 'org')),
            pinned INTEGER NOT NULL DEFAULT 0,
            paused_reason TEXT,
            synced_evidence_count INTEGER NOT NULL DEFAULT 0,
            synced_from_remote INTEGER NOT NULL DEFAULT 0,
            cloud_owner_id TEXT
        );

        INSERT INTO memory_records_new(
            id, scope_key, kind, body, provenance, status, source_session_id,
            created_at, updated_at, supersedes, superseded_by, confidence_bps,
            rationale, valid_from, valid_to, expires_at, conflict_group,
            last_used_at, layer, path_globs, outcome_score, last_confirmed_at,
            visibility, pinned, paused_reason, synced_evidence_count,
            synced_from_remote, cloud_owner_id
        )
        SELECT
            id, scope_key, kind, body, provenance, status, source_session_id,
            created_at, updated_at, supersedes, superseded_by, confidence_bps,
            rationale, valid_from, valid_to, expires_at, conflict_group,
            last_used_at, layer, path_globs, outcome_score, last_confirmed_at,
            visibility, pinned, paused_reason, synced_evidence_count,
            synced_from_remote, NULL
        FROM memory_records;

        DROP TRIGGER IF EXISTS sync_log_taste_evidence;
        DROP TABLE memory_records;
        ALTER TABLE memory_records_new RENAME TO memory_records;

        CREATE INDEX IF NOT EXISTS idx_memory_records_scope_status
            ON memory_records(scope_key, status, updated_at);
        CREATE INDEX IF NOT EXISTS idx_memory_records_scope_interval
            ON memory_records(scope_key, valid_from, valid_to);
        CREATE INDEX IF NOT EXISTS idx_memory_records_expiry
            ON memory_records(status, expires_at);
        CREATE INDEX IF NOT EXISTS idx_memory_records_conflict
            ON memory_records(scope_key, conflict_group, status);
        CREATE INDEX IF NOT EXISTS idx_memory_records_last_used
            ON memory_records(scope_key, status, last_used_at);
        CREATE INDEX IF NOT EXISTS idx_memory_records_scope_layer_status
            ON memory_records(scope_key, layer, status, updated_at);
        CREATE INDEX IF NOT EXISTS idx_memory_records_cloud_owner
            ON memory_records(cloud_owner_id);

        CREATE TRIGGER memory_records_ai_fts AFTER INSERT ON memory_records
        WHEN NEW.status = 'active'
        BEGIN
          INSERT INTO memory_record_fts(record_id, scope_key, body)
          VALUES (NEW.id, NEW.scope_key, NEW.body);
        END;
        CREATE TRIGGER memory_records_ad_fts AFTER DELETE ON memory_records
        BEGIN
          DELETE FROM memory_record_fts WHERE record_id = OLD.id;
        END;
        CREATE TRIGGER memory_records_au_fts AFTER UPDATE OF status, body, scope_key
        ON memory_records
        BEGIN
          DELETE FROM memory_record_fts WHERE record_id = OLD.id;
          INSERT INTO memory_record_fts(record_id, scope_key, body)
          SELECT NEW.id, NEW.scope_key, NEW.body
          WHERE NEW.status = 'active';
        END;

        CREATE TRIGGER IF NOT EXISTS sync_log_taste_insert AFTER INSERT ON memory_records
        WHEN NEW.layer = 'taste' AND NEW.visibility = 'private'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'taste_rule' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('taste_rule', NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_taste_update AFTER UPDATE ON memory_records
        WHEN ((NEW.layer = 'taste' AND NEW.visibility = 'private')
              OR (OLD.layer = 'taste' AND OLD.visibility = 'private')) AND (
            NEW.layer IS NOT OLD.layer OR NEW.scope_key IS NOT OLD.scope_key
            OR NEW.kind IS NOT OLD.kind OR NEW.body IS NOT OLD.body
            OR NEW.status IS NOT OLD.status OR NEW.provenance IS NOT OLD.provenance
            OR NEW.path_globs IS NOT OLD.path_globs OR NEW.pinned IS NOT OLD.pinned
            OR NEW.paused_reason IS NOT OLD.paused_reason
            OR NEW.last_confirmed_at IS NOT OLD.last_confirmed_at
            OR NEW.supersedes IS NOT OLD.supersedes OR NEW.superseded_by IS NOT OLD.superseded_by
            OR NEW.valid_from IS NOT OLD.valid_from OR NEW.valid_to IS NOT OLD.valid_to
            OR NEW.created_at IS NOT OLD.created_at
            OR NEW.synced_evidence_count IS NOT OLD.synced_evidence_count)
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'taste_rule' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('taste_rule', NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_taste_delete AFTER DELETE ON memory_records
        WHEN OLD.layer = 'taste' AND OLD.visibility = 'private'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'taste_rule' AND record_id = OLD.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('taste_rule', OLD.id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_taste_evidence AFTER INSERT ON memory_evidence
        WHEN (SELECT layer FROM memory_records WHERE id = NEW.record_id AND visibility = 'private') = 'taste'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'taste_rule' AND record_id = NEW.record_id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('taste_rule', NEW.record_id);
        END;

        CREATE TRIGGER IF NOT EXISTS sync_log_memory_insert AFTER INSERT ON memory_records
        WHEN NEW.layer = 'memory' AND NEW.scope_key = 'account:local' AND NEW.visibility = 'private'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'memory' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('memory', NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_memory_update AFTER UPDATE ON memory_records
        WHEN ((NEW.layer = 'memory' AND NEW.scope_key = 'account:local' AND NEW.visibility = 'private')
              OR (OLD.layer = 'memory' AND OLD.scope_key = 'account:local' AND OLD.visibility = 'private'))
          AND (
            NEW.layer IS NOT OLD.layer OR NEW.scope_key IS NOT OLD.scope_key
            OR NEW.kind IS NOT OLD.kind OR NEW.body IS NOT OLD.body
            OR NEW.status IS NOT OLD.status OR NEW.provenance IS NOT OLD.provenance
            OR NEW.supersedes IS NOT OLD.supersedes OR NEW.superseded_by IS NOT OLD.superseded_by
            OR NEW.valid_from IS NOT OLD.valid_from OR NEW.valid_to IS NOT OLD.valid_to
            OR NEW.conflict_group IS NOT OLD.conflict_group OR NEW.created_at IS NOT OLD.created_at)
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'memory' AND record_id = NEW.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('memory', NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS sync_log_memory_delete AFTER DELETE ON memory_records
        WHEN OLD.layer = 'memory' AND OLD.scope_key = 'account:local' AND OLD.visibility = 'private'
        BEGIN
            DELETE FROM sync_local_changes WHERE collection = 'memory' AND record_id = OLD.id;
            INSERT INTO sync_local_changes(collection, record_id) VALUES ('memory', OLD.id);
        END;";

pub(crate) fn install_org_teams(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(ORG_TEAMS_MIGRATION_SQL)?;
    Ok(())
}

/// Migration 124: the organization that manages each signed-in person, as
/// `GET /v1/me` last said, and whether they have read the notice about it.
pub(crate) fn install_managed_notice(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_managed (
            person_id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL,
            org_name TEXT NOT NULL,
            acknowledged_at TEXT,
            updated_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

/// Migration 125: each organization's policy, as the signed-in person's last
/// `GET /v1/me` listed it on the organization's own owner.
pub(crate) fn install_org_policy(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_org_policy (
            person_id TEXT NOT NULL,
            org_id TEXT NOT NULL,
            org_name TEXT NOT NULL,
            policy TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (person_id, org_id)
        );",
    )?;
    Ok(())
}

/// Migration 130: what the organization that manages the person records of
/// their agent work, as the last `GET /v1/me` said, and the highest level
/// they have read about since it last went down.
pub(crate) fn install_telemetry(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_telemetry (
            person_id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL,
            org_name TEXT NOT NULL,
            level INTEGER NOT NULL CHECK (level BETWEEN 0 AND 4),
            repositories TEXT,
            acknowledged_level INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

/// The telemetry row for a person, with whether its level rose since they
/// last read about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TelemetryRow {
    pub telemetry: EffectiveTelemetry,
    pub notice_pending: bool,
}

/// Record what the managing organization records. A lower level than the one
/// read about lowers that mark too, so the next rise is told again; another
/// organization starts from nothing read. Returns true when anything changed.
pub(crate) fn record_telemetry(db: &Connection, person_id: &str, telemetry: &EffectiveTelemetry, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let (Some(org_id), Some(org_name)) = (telemetry.org_id.as_deref(), telemetry.org_name.as_deref()) else {
        return clear_telemetry(db, person_id);
    };
    let before = telemetry_row(db, person_id)?;
    let repositories = match &telemetry.repositories {
        Some(list) => Some(serde_json::to_string(list).map_err(|error| BridgeError::Invalid(error.to_string()))?),
        None => None,
    };
    db.execute(
        "INSERT INTO sync_telemetry (person_id, org_id, org_name, level, repositories, acknowledged_level, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)
         ON CONFLICT (person_id) DO UPDATE SET
           acknowledged_level = CASE WHEN sync_telemetry.org_id = excluded.org_id
             THEN min(sync_telemetry.acknowledged_level, excluded.level) ELSE 0 END,
           org_id = excluded.org_id,
           org_name = excluded.org_name,
           level = excluded.level,
           repositories = excluded.repositories,
           updated_at = excluded.updated_at",
        params![person_id, org_id, org_name, telemetry.level, repositories, stamp(now)],
    )?;
    Ok(before != telemetry_row(db, person_id)?)
}

pub(crate) fn clear_telemetry(db: &Connection, person_id: &str) -> Result<bool, BridgeError> {
    Ok(db.execute("DELETE FROM sync_telemetry WHERE person_id = ?1", [person_id])? > 0)
}

/// What is recorded for `person_id`, if an organization manages them.
pub(crate) fn telemetry_row(db: &Connection, person_id: &str) -> Result<Option<TelemetryRow>, BridgeError> {
    let row: Option<(String, String, u8, Option<String>, u8)> = db
        .query_row(
            "SELECT org_id, org_name, level, repositories, acknowledged_level FROM sync_telemetry WHERE person_id = ?1",
            [person_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()?;
    Ok(row.map(|(org_id, org_name, level, repositories, acknowledged)| TelemetryRow {
        telemetry: EffectiveTelemetry {
            org_id: Some(org_id),
            org_name: Some(org_name),
            level,
            // A list this build cannot read covers no repository.
            repositories: repositories.map(|text| serde_json::from_str(&text).unwrap_or_default()),
        },
        notice_pending: level > acknowledged,
    }))
}

/// The person read what is now recorded. False when there is nothing to read.
pub(crate) fn acknowledge_telemetry(db: &Connection, person_id: &str, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    Ok(db.execute(
        "UPDATE sync_telemetry SET acknowledged_level = level, updated_at = ?2 WHERE person_id = ?1 AND acknowledged_level < level",
        params![person_id, stamp(now)],
    )? > 0)
}

/// One organization's policy, as `/v1/me` listed it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OrgPolicyRow {
    pub org_id: String,
    pub org_name: String,
    pub policy: OrgPolicy,
}

/// Replace what this install knows of `person_id`'s organizations' policies.
/// Returns true when the stored policies changed.
pub(crate) fn replace_org_policies(tx: &Transaction<'_>, person_id: &str, rows: &[OrgPolicyRow], now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let existing: BTreeMap<String, (String, OrgPolicy)> = {
        let mut statement = tx.prepare("SELECT org_id, org_name, policy FROM sync_org_policy WHERE person_id = ?1")?;
        let mapped = statement.query_map([person_id], |row| {
            let org_id: String = row.get(0)?;
            let org_name: String = row.get(1)?;
            let policy: String = row.get(2)?;
            Ok((org_id, (org_name, serde_json::from_str(&policy).unwrap_or_default())))
        })?;
        mapped.collect::<Result<_, _>>()?
    };
    let incoming: BTreeMap<String, (String, OrgPolicy)> =
        rows.iter().map(|row| (row.org_id.clone(), (row.org_name.clone(), row.policy.clone()))).collect();
    tx.execute("DELETE FROM sync_org_policy WHERE person_id = ?1", [person_id])?;
    for row in rows {
        let policy = serde_json::to_string(&row.policy).map_err(|error| BridgeError::Invalid(error.to_string()))?;
        tx.execute(
            "INSERT INTO sync_org_policy (person_id, org_id, org_name, policy, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (person_id, org_id) DO UPDATE SET
               org_name = excluded.org_name, policy = excluded.policy, updated_at = excluded.updated_at",
            params![person_id, row.org_id, row.org_name, policy, stamp(now)],
        )?;
    }
    Ok(existing != incoming)
}

/// The policy of the organization that manages `person_id`, with the name
/// the notice gave it. `None` for a person no organization manages.
pub(crate) fn managing_policy(db: &Connection, person_id: &str) -> Result<Option<(String, OrgPolicy)>, BridgeError> {
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT m.org_name, p.policy FROM sync_managed m
             JOIN sync_org_policy p ON p.person_id = m.person_id AND p.org_id = m.org_id
             WHERE m.person_id = ?1",
            [person_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(row.map(|(name, policy)| (name, serde_json::from_str(&policy).unwrap_or_default())))
}

/// The collections, of `names`, the managing organization keeps out of the
/// person's own owner, and that organization's name.
pub(crate) fn held_collections<'a>(db: &Connection, person_id: &str, names: impl IntoIterator<Item = &'a str>) -> Result<(BTreeSet<&'a str>, String), BridgeError> {
    Ok(match managing_policy(db, person_id)? {
        Some((org_name, policy)) => (names.into_iter().filter(|name| policy.blocks_personal(name)).collect(), org_name),
        None => (BTreeSet::new(), String::new()),
    })
}

/// Clear queued personal changes, local refusals, stale errors, and the local
/// gather watermark for a collection held off by organization policy. Returns
/// true when anything visible to status was cleared.
pub(crate) fn drop_personal_pending(tx: &Transaction<'_>, person_id: &str, collection: &str) -> Result<bool, BridgeError> {
    let owners = "SELECT owner_id FROM sync_state WHERE person_id = ?1 AND owner_kind = 'person' AND collection = ?2";
    let mut dropped = 0;
    dropped += tx.execute(
        &format!("DELETE FROM sync_outbox WHERE collection = ?2 AND owner_id IN ({owners})"),
        params![person_id, collection],
    )?;
    dropped += tx.execute(
        &format!("DELETE FROM sync_local_refusals WHERE collection = ?2 AND owner_id IN ({owners})"),
        params![person_id, collection],
    )?;
    tx.execute(
        "UPDATE sync_state SET local_watermark = NULL
         WHERE person_id = ?1 AND owner_kind = 'person' AND collection = ?2 AND local_watermark IS NOT NULL",
        params![person_id, collection],
    )?;
    let cleared_error = tx.execute(
        "UPDATE sync_collections SET last_error = NULL
         WHERE person_id = ?1 AND collection = ?2 AND last_error IS NOT NULL",
        params![person_id, collection],
    )?;
    Ok(dropped > 0 || cleared_error > 0)
}

/// Drop what this install holds of one collection from a team or
/// organization owner, cursor included: its organization no longer allows
/// that collection. A later pull starts it over if it is allowed again.
pub(crate) fn forget_owner_collection(tx: &Transaction<'_>, owner_id: &str, collection: &str) -> Result<bool, BridgeError> {
    let mut dropped = 0;
    for table in ["sync_shared_records", "sync_outbox", "sync_record_revs", "sync_local_refusals", "sync_state"] {
        dropped += tx.execute(&format!("DELETE FROM {table} WHERE owner_id = ?1 AND collection = ?2"), params![owner_id, collection])?;
    }
    Ok(dropped > 0)
}

/// The organization that manages a person, as this install knows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ManagedNotice {
    pub org_id: String,
    pub org_name: String,
    pub acknowledged: bool,
}

pub(crate) fn managed_notice(db: &Connection, person_id: &str) -> Result<Option<ManagedNotice>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT org_id, org_name, acknowledged_at IS NOT NULL FROM sync_managed WHERE person_id = ?1",
            [person_id],
            |row| Ok(ManagedNotice { org_id: row.get(0)?, org_name: row.get(1)?, acknowledged: row.get(2)? }),
        )
        .optional()?)
}

/// Record that `org_id` manages the person. A different organization than
/// before needs reading again. Returns whether the notice was acknowledged.
pub(crate) fn record_managed(db: &Connection, person_id: &str, org_id: &str, org_name: &str, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    db.execute(
        "INSERT INTO sync_managed (person_id, org_id, org_name, acknowledged_at, updated_at)
         VALUES (?1, ?2, ?3, NULL, ?4)
         ON CONFLICT (person_id) DO UPDATE SET
           acknowledged_at = CASE WHEN sync_managed.org_id = excluded.org_id THEN sync_managed.acknowledged_at END,
           org_id = excluded.org_id,
           org_name = excluded.org_name,
           updated_at = excluded.updated_at",
        params![person_id, org_id, org_name, stamp(now)],
    )?;
    Ok(managed_notice(db, person_id)?.is_some_and(|notice| notice.acknowledged))
}

pub(crate) fn clear_managed(db: &Connection, person_id: &str) -> Result<bool, BridgeError> {
    Ok(db.execute("DELETE FROM sync_managed WHERE person_id = ?1", [person_id])? > 0)
}

/// The person read the notice. False when there is none to read.
pub(crate) fn acknowledge_managed(db: &Connection, person_id: &str, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let changed = db.execute(
        "UPDATE sync_managed SET acknowledged_at = coalesce(acknowledged_at, ?2), updated_at = ?2 WHERE person_id = ?1",
        params![person_id, stamp(now)],
    )?;
    Ok(changed > 0)
}

/// What changed in `collection` after `after` (a change-log `seq`), in order,
/// and the highest `seq` it holds.
pub(crate) fn local_changes(db: &Connection, collection: &str, after: i64) -> Result<(Vec<String>, i64), BridgeError> {
    let mut statement = db.prepare("SELECT record_id, seq FROM sync_local_changes WHERE collection=?1 AND seq>?2 ORDER BY seq")?;
    let rows = statement
        .query_map(params![collection, after], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    let top = rows.last().map_or(after, |(_, seq)| *seq);
    Ok((rows.into_iter().map(|(id, _)| id).collect(), top))
}

/// The highest change-log `seq` of `collection`, or 0.
pub(crate) fn latest_change(db: &Connection, collection: &str) -> Result<i64, BridgeError> {
    Ok(db.query_row("SELECT COALESCE(MAX(seq), 0) FROM sync_local_changes WHERE collection=?1", params![collection], |row| row.get(0))?)
}

/// Whether this install ever synced `record_id` of `collection`, for any
/// owner.
pub(crate) fn ever_synced(db: &Connection, collection: &str, record_id: &str) -> Result<bool, BridgeError> {
    Ok(db
        .query_row("SELECT 1 FROM sync_record_revs WHERE collection=?1 AND record_id=?2 LIMIT 1", params![collection, record_id], |_| Ok(()))
        .optional()?
        .is_some())
}

/// One timestamp format everywhere, so text comparison orders correctly.
pub(crate) fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// A fingerprint of a record's state: its scope and its canonical JSON, or a
/// tombstone. Keys are sorted first: this workspace keeps JSON objects in
/// insertion order, and two devices may write the same record with its keys
/// in another order. The scope is part of it, so a record that only moved
/// scope still counts as changed.
pub(crate) fn fingerprint(scope_key: &str, payload: Option<&serde_json::Value>) -> String {
    let mut text = String::from(scope_key);
    text.push('\u{0}');
    match payload {
        Some(value) => canonical(value, &mut text),
        None => text.push_str("\u{0}tombstone"),
    }
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn canonical(value: &serde_json::Value, out: &mut String) {
    match value {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::Value::String(key.clone()).to_string());
                out.push(':');
                if let Some(inner) = map.get(key) {
                    canonical(inner, out);
                }
            }
            out.push('}');
        }
        serde_json::Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                canonical(item, out);
            }
            out.push(']');
        }
        scalar => out.push_str(&scalar.to_string()),
    }
}

// ---------------------------------------------------------------- device

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Device {
    pub id: String,
    pub name: String,
}

/// This install as `person_id`'s device, made the first time it is asked for.
pub(crate) fn device(db: &Connection, person_id: &str) -> Result<Device, BridgeError> {
    let read = |db: &Connection| {
        db.query_row("SELECT id, name FROM sync_device WHERE person_id = ?1", [person_id], |row| {
            Ok(Device { id: row.get(0)?, name: row.get(1)? })
        })
        .optional()
    };
    if let Some(device) = read(db)? {
        return Ok(device);
    }
    db.execute(
        "INSERT INTO sync_device(person_id, id, name, created_at) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(person_id) DO NOTHING",
        params![person_id, new_device_id(), device_name(), stamp(Utc::now())],
    )?;
    read(db)?.ok_or_else(|| BridgeError::Invalid("Bridge could not record this device.".into()))
}

pub(crate) fn new_device_id() -> String {
    format!("dev_{}", uuid::Uuid::new_v4().simple())
}

/// The cloud revoked this person's device id: from now on this install is a
/// new device for them, under `id`. Only updates when `expected` is still
/// stored, returning the winning device so a racing caller never registers a
/// second id.
pub(crate) fn replace_device(db: &Connection, person_id: &str, expected: &str, id: &str) -> Result<Device, BridgeError> {
    db.execute(
        "UPDATE sync_device SET id = ?3, created_at = ?4 WHERE person_id = ?1 AND id = ?2",
        params![person_id, expected, id, stamp(Utc::now())],
    )?;
    device(db, person_id)
}

/// What the person will recognise in a device list: the computer's name.
pub(crate) fn device_name() -> String {
    let mut buffer = [0u8; 256];
    // SAFETY: the buffer is valid for its length; gethostname writes at most
    // that many bytes and the result is read up to the first NUL.
    let ok = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } == 0;
    let host = ok
        .then(|| {
            let end = buffer.iter().position(|byte| *byte == 0).unwrap_or(buffer.len());
            String::from_utf8_lossy(&buffer[..end]).trim_end_matches(".local").to_owned()
        })
        .unwrap_or_default();
    let printable: String = host.chars().filter(|ch| !ch.is_control()).take(100).collect();
    if printable.trim().is_empty() {
        format!("Bridge on {}", std::env::consts::OS)
    } else {
        printable
    }
}

// ---------------------------------------------------------------- the person's switches

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CollectionSwitch {
    pub collection: String,
    pub enabled: bool,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
}

pub(crate) fn switches(db: &Connection, person_id: &str) -> Result<Vec<CollectionSwitch>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT collection, enabled, last_synced_at, last_error FROM sync_collections WHERE person_id = ?1 ORDER BY collection",
    )?;
    let rows = statement.query_map([person_id], |row| {
        Ok(CollectionSwitch {
            collection: row.get(0)?,
            enabled: row.get::<_, i64>(1)? != 0,
            last_synced_at: row.get(2)?,
            last_error: row.get(3)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub(crate) fn collection_enabled(db: &Connection, person_id: &str, collection: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT enabled FROM sync_collections WHERE person_id = ?1 AND collection = ?2",
        params![person_id, collection],
        |row| row.get(0),
    ).optional()?.unwrap_or(false))
}

pub(crate) fn set_enabled(db: &Connection, person_id: &str, collection: &str, enabled: bool) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO sync_collections(person_id, collection, enabled, updated_at) VALUES(?1, ?2, ?3, ?4)
         ON CONFLICT(person_id, collection) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
        params![person_id, collection, enabled, stamp(Utc::now())],
    )?;
    Ok(())
}

/// A collection finished a pass: when, and (unless the pass itself found a
/// problem with it) no error any more.
pub(crate) fn mark_synced(db: &Connection, person_id: &str, collection: &str, at: DateTime<Utc>, clear_error: bool) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE sync_collections SET last_synced_at = ?3, last_error = CASE WHEN ?4 THEN NULL ELSE last_error END
         WHERE person_id = ?1 AND collection = ?2",
        params![person_id, collection, stamp(at), clear_error],
    )?;
    Ok(())
}

/// A collection's own problem, in plain words: a refused change, a record
/// that could not be applied.
pub(crate) fn mark_error(db: &Connection, person_id: &str, collection: &str, error: &str) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE sync_collections SET last_error = ?3 WHERE person_id = ?1 AND collection = ?2",
        params![person_id, collection, error],
    )?;
    Ok(())
}

/// The cloud deleted the person's own owner (`owner_id`): every collection is
/// off for them, and the bookkeeping for that owner and any earlier personal
/// owner of theirs is gone: queued changes, cursors, watermarks, revs and
/// local refusals. A later sync starts over as a first one. The device row,
/// the change log and the collections' own data are not touched.
pub(crate) fn forget_cloud_data(tx: &Transaction<'_>, person_id: &str, owner_id: &str) -> Result<(), BridgeError> {
    tx.execute(
        "UPDATE sync_collections SET enabled = 0, last_synced_at = NULL, last_error = NULL, updated_at = ?2 WHERE person_id = ?1",
        params![person_id, stamp(Utc::now())],
    )?;
    let owners = "SELECT ?2 UNION SELECT owner_id FROM sync_state WHERE person_id = ?1 AND owner_kind = 'person'";
    for table in ["sync_outbox", "sync_record_revs", "sync_local_refusals", "sync_state"] {
        tx.execute(&format!("DELETE FROM {table} WHERE owner_id IN ({owners})"), params![person_id, owner_id])?;
    }
    Ok(())
}

// ---------------------------------------------------------------- shared owners

/// One record pulled from a team or organization owner.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SharedRecord {
    pub owner_id: String,
    pub owner_kind: String,
    pub collection: String,
    pub record_id: String,
    pub scope_key: String,
    pub schema_version: u32,
    pub rev: u64,
    pub locked: bool,
    pub payload: serde_json::Value,
    pub updated_at: String,
}

pub(crate) fn put_shared(db: &Connection, record: &SharedRecord) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO sync_shared_records(owner_id, owner_kind, collection, record_id, scope_key, schema_version, rev, locked, payload, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(owner_id, collection, record_id) DO UPDATE SET
            owner_kind = excluded.owner_kind, scope_key = excluded.scope_key,
            schema_version = excluded.schema_version, rev = excluded.rev, locked = excluded.locked,
            payload = excluded.payload, updated_at = excluded.updated_at",
        params![
            record.owner_id,
            record.owner_kind,
            record.collection,
            record.record_id,
            record.scope_key,
            record.schema_version,
            i64::try_from(record.rev).unwrap_or(i64::MAX),
            record.locked,
            record.payload.to_string(),
            record.updated_at,
        ],
    )?;
    Ok(())
}

pub(crate) fn drop_shared(db: &Connection, owner_id: &str, collection: &str, record_id: &str) -> Result<(), BridgeError> {
    db.execute(
        "DELETE FROM sync_shared_records WHERE owner_id = ?1 AND collection = ?2 AND record_id = ?3",
        params![owner_id, collection, record_id],
    )?;
    Ok(())
}

/// The team and organization owners this person synced on this install.
pub(crate) fn shared_owners(db: &Connection, person_id: &str) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT owner_id FROM sync_state WHERE person_id = ?1 AND owner_kind IN ('team', 'org')
         UNION
         SELECT owner_id FROM sync_owners WHERE person_id = ?1 AND kind IN ('team', 'org')
         ORDER BY owner_id",
    )?;
    let owners = statement.query_map([person_id], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
    Ok(owners)
}

/// Whether this install holds anything a team or organization owns for
/// `person_id`: an owner `/me` listed for them, or one they synced. Every
/// mirrored record, shared memory, rule and workflow belongs to such an
/// owner, and `drop_departed` clears only those, so only then does a pass
/// with every collection off still ask `/me`. Someone who never joined a
/// team makes no request, whatever another person left on this Mac.
pub(crate) fn has_team_data(db: &Connection, person_id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sync_state WHERE person_id = ?1 AND owner_kind IN ('team', 'org'))
             OR EXISTS(SELECT 1 FROM sync_owners WHERE person_id = ?1 AND kind IN ('team', 'org'))",
        [person_id],
        |row| row.get(0),
    )?)
}

/// Migration 132: when a pass with nothing on last asked `/v1/me` whether
/// an organization manages the person, as wall-clock time (a monotonic
/// clock stops while the Mac sleeps).
pub(crate) fn install_management_checks(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_management_checks (
            person_id TEXT PRIMARY KEY,
            checked_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

/// How often a pass with nothing on asks whether an organization now
/// manages a person nothing here says it does.
pub(crate) const MANAGEMENT_CHECK_EVERY: chrono::Duration = chrono::Duration::hours(24);

/// Whether a pass with nothing on should ask `/v1/me` for `person_id`: never
/// asked, a day since, signed in again since, or the clock went back.
pub(crate) fn management_check_due(db: &Connection, person_id: &str, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let checked: Option<String> =
        db.query_row("SELECT checked_at FROM sync_management_checks WHERE person_id = ?1", [person_id], |row| row.get(0)).optional()?;
    let Some(checked) = checked.as_deref().and_then(|at| DateTime::parse_from_rfc3339(at).ok()).map(|at| at.with_timezone(&Utc)) else {
        return Ok(true);
    };
    let signed_in: Option<String> =
        db.query_row("SELECT signed_in_at FROM bridge_account WHERE id = 1 AND user_id = ?1", [person_id], |row| row.get(0)).optional()?;
    let signed_in_since = signed_in
        .as_deref()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .is_some_and(|at| at.with_timezone(&Utc) > checked);
    Ok(signed_in_since || checked > now || now - checked >= MANAGEMENT_CHECK_EVERY)
}

pub(crate) fn management_checked(db: &Connection, person_id: &str, now: DateTime<Utc>) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO sync_management_checks (person_id, checked_at) VALUES (?1, ?2)
         ON CONFLICT (person_id) DO UPDATE SET checked_at = excluded.checked_at",
        params![person_id, stamp(now)],
    )?;
    Ok(())
}

/// Whether an organization may manage `person_id`: they signed in through
/// one, or a pass already read its telemetry policy. Such a person's pass
/// asks `/me` with every collection off, so a change to what the
/// organization records reaches this Mac.
pub(crate) fn may_be_managed(db: &Connection, person_id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM bridge_account WHERE id = 1 AND user_id = ?1 AND TRIM(COALESCE(organization_id, '')) != '')
             OR EXISTS(SELECT 1 FROM sync_telemetry WHERE person_id = ?1)",
        [person_id],
        |row| row.get(0),
    )?)
}

/// The cloud no longer serves this owner to this install: drop every local
/// copy of its records and all the bookkeeping for it.
pub(crate) fn forget_owner(tx: &Transaction<'_>, owner_id: &str) -> Result<(), BridgeError> {
    for table in ["sync_shared_records", "sync_outbox", "sync_record_revs", "sync_local_refusals", "sync_state", "sync_owners"] {
        tx.execute(&format!("DELETE FROM {table} WHERE owner_id = ?1"), [owner_id])?;
    }
    tx.execute("DELETE FROM memory_records WHERE cloud_owner_id = ?1", [owner_id])?;
    Ok(())
}

/// One owner (personal, team, or organization) cached from `GET /v1/me`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CloudOwnerRow {
    pub owner_id: String,
    pub kind: String,
    pub name: String,
    pub org_id: Option<String>,
    pub parent_owner_id: Option<String>,
    pub role: String,
    pub workos_organization_id: Option<String>,
}

/// Replace the cached owner list for `person_id` with what `GET /v1/me` just returned.
pub(crate) fn replace_owners(tx: &Transaction<'_>, person_id: &str, owners: &[CloudOwnerRow], now: DateTime<Utc>) -> Result<(), BridgeError> {
    let at = stamp(now);
    tx.execute("DELETE FROM sync_owners WHERE person_id = ?1", [person_id])?;
    for owner in owners {
        tx.execute(
            "INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, parent_owner_id, role, workos_organization_id, updated_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                person_id,
                owner.owner_id,
                owner.kind,
                owner.name,
                owner.org_id,
                owner.parent_owner_id,
                owner.role,
                owner.workos_organization_id,
                at,
            ],
        )?;
    }
    Ok(())
}

pub(crate) fn list_owners(db: &Connection, person_id: &str) -> Result<Vec<CloudOwnerRow>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT owner_id, kind, name, org_id, parent_owner_id, role, workos_organization_id
         FROM sync_owners
         WHERE person_id = ?1
         ORDER BY CASE kind WHEN 'person' THEN 0 WHEN 'org' THEN 1 ELSE 2 END, name, owner_id",
    )?;
    let rows = statement
        .query_map([person_id], |row| {
            Ok(CloudOwnerRow {
                owner_id: row.get(0)?,
                kind: row.get(1)?,
                name: row.get(2)?,
                org_id: row.get(3)?,
                parent_owner_id: row.get(4)?,
                role: row.get(5)?,
                workos_organization_id: row.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(crate) fn owner_by_id(db: &Connection, person_id: &str, owner_id: &str) -> Result<Option<CloudOwnerRow>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT owner_id, kind, name, org_id, parent_owner_id, role, workos_organization_id
             FROM sync_owners
             WHERE person_id = ?1 AND owner_id = ?2",
            params![person_id, owner_id],
            |row| {
                Ok(CloudOwnerRow {
                    owner_id: row.get(0)?,
                    kind: row.get(1)?,
                    name: row.get(2)?,
                    org_id: row.get(3)?,
                    parent_owner_id: row.get(4)?,
                    role: row.get(5)?,
                    workos_organization_id: row.get(6)?,
                })
            },
        )
        .optional()?)
}

/// Whether `person_id`'s cached role allows writing records in `owner_id`.
/// Org owners and org admins can write to their org and any team in it;
/// team admins can write to their team; plain members are read-only.
pub(crate) fn can_write_owner(db: &Connection, person_id: &str, owner_id: &str) -> Result<bool, BridgeError> {
    let Some(owner) = owner_by_id(db, person_id, owner_id)? else {
        return Ok(false);
    };
    if owner.kind == "person" {
        return Ok(true);
    }
    if matches!(owner.role.as_str(), "org_owner" | "org_admin") {
        return Ok(true);
    }
    if owner.kind == "team" && owner.role == "team_admin" {
        return Ok(true);
    }
    if owner.kind == "team" {
        if let Some(org_id) = owner.org_id.as_deref() {
            let org_role: Option<String> = db
                .query_row(
                    "SELECT role FROM sync_owners WHERE person_id = ?1 AND kind = 'org' AND org_id = ?2 LIMIT 1",
                    params![person_id, org_id],
                    |row| row.get(0),
                )
                .optional()?;
            if matches!(org_role.as_deref(), Some("org_owner" | "org_admin")) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Look up a shared record by its `record_id` for `person_id` (across any team/org owner).
pub(crate) fn shared_record_by_id(db: &Connection, person_id: &str, record_id: &str) -> Result<Option<SharedRecord>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT r.owner_id, r.owner_kind, r.collection, r.record_id, r.scope_key, r.schema_version, r.rev, r.locked, r.payload, r.updated_at
             FROM sync_shared_records r
             JOIN sync_state s ON s.owner_id = r.owner_id AND s.collection = r.collection
             WHERE s.person_id = ?1 AND r.record_id = ?2
             LIMIT 1",
            params![person_id, record_id],
            |row| {
                let payload: String = row.get(8)?;
                Ok(SharedRecord {
                    owner_id: row.get(0)?,
                    owner_kind: row.get(1)?,
                    collection: row.get(2)?,
                    record_id: row.get(3)?,
                    scope_key: row.get(4)?,
                    schema_version: row.get(5)?,
                    rev: u64::try_from(row.get::<_, i64>(6)?).unwrap_or(0),
                    locked: row.get(7)?,
                    payload: serde_json::from_str(&payload).unwrap_or(serde_json::Value::Null),
                    updated_at: row.get(9)?,
                })
            },
        )
        .optional()?)
}

/// One mirrored record, by owner, collection and id.
pub(crate) fn shared_record(db: &Connection, owner_id: &str, collection: &str, record_id: &str) -> Result<Option<SharedRecord>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT owner_id, owner_kind, collection, record_id, scope_key, schema_version, rev, locked, payload, updated_at
             FROM sync_shared_records WHERE owner_id = ?1 AND collection = ?2 AND record_id = ?3",
            params![owner_id, collection, record_id],
            |row| {
                let payload: String = row.get(8)?;
                Ok(SharedRecord {
                    owner_id: row.get(0)?,
                    owner_kind: row.get(1)?,
                    collection: row.get(2)?,
                    record_id: row.get(3)?,
                    scope_key: row.get(4)?,
                    schema_version: row.get(5)?,
                    rev: u64::try_from(row.get::<_, i64>(6)?).unwrap_or(0),
                    locked: row.get(7)?,
                    payload: serde_json::from_str(&payload).unwrap_or(serde_json::Value::Null),
                    updated_at: row.get(9)?,
                })
            },
        )
        .optional()?)
}

/// The records this person holds from team and organization owners, for one
/// collection.
pub(crate) fn shared_records(db: &Connection, person_id: &str, collection: &str) -> Result<Vec<SharedRecord>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT r.owner_id, r.owner_kind, r.collection, r.record_id, r.scope_key, r.schema_version, r.rev, r.locked, r.payload, r.updated_at
         FROM sync_shared_records r
         JOIN sync_state s ON s.owner_id = r.owner_id AND s.collection = r.collection
         WHERE r.collection = ?2 AND s.person_id = ?1
         ORDER BY r.owner_id, r.record_id",
    )?;
    let rows = statement
        .query_map(params![person_id, collection], |row| {
            let payload: String = row.get(8)?;
            Ok(SharedRecord {
                owner_id: row.get(0)?,
                owner_kind: row.get(1)?,
                collection: row.get(2)?,
                record_id: row.get(3)?,
                scope_key: row.get(4)?,
                schema_version: row.get(5)?,
                rev: u64::try_from(row.get::<_, i64>(6)?).unwrap_or(0),
                locked: row.get(7)?,
                payload: serde_json::from_str(&payload).unwrap_or(serde_json::Value::Null),
                updated_at: row.get(9)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

// ---------------------------------------------------------------- cursors

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Cursor {
    pub last_seq: u64,
    pub watermark: Option<String>,
    pub enabled: bool,
}

pub(crate) fn cursor(db: &Connection, owner_id: &str, collection: &str) -> Result<Option<Cursor>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT last_seq, local_watermark, enabled FROM sync_state WHERE owner_id = ?1 AND collection = ?2",
            params![owner_id, collection],
            |row| {
                Ok(Cursor {
                    last_seq: u64::try_from(row.get::<_, i64>(0)?).unwrap_or(0),
                    watermark: row.get(1)?,
                    enabled: row.get::<_, i64>(2)? != 0,
                })
            },
        )
        .optional()?)
}

/// Start tracking an owner and collection, at seq 0 with no watermark.
pub(crate) fn track(db: &Connection, owner_id: &str, owner_kind: &str, collection: &str, person_id: &str) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO sync_state(owner_id, owner_kind, collection, person_id) VALUES(?1, ?2, ?3, ?4)
         ON CONFLICT(owner_id, collection) DO UPDATE SET owner_kind = excluded.owner_kind, person_id = excluded.person_id",
        params![owner_id, owner_kind, collection, person_id],
    )?;
    Ok(())
}

pub(crate) fn set_watermark(db: &Connection, owner_id: &str, collection: &str, watermark: &str) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE sync_state SET local_watermark = ?3 WHERE owner_id = ?1 AND collection = ?2",
        params![owner_id, collection, watermark],
    )?;
    Ok(())
}

/// Move a cursor forward, never back.
pub(crate) fn advance(db: &Connection, owner_id: &str, collection: &str, seq: u64) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE sync_state SET last_seq = MAX(last_seq, ?3) WHERE owner_id = ?1 AND collection = ?2",
        params![owner_id, collection, i64::try_from(seq).unwrap_or(i64::MAX)],
    )?;
    Ok(())
}

// ---------------------------------------------------------------- record revs

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RecordRev {
    pub rev: u64,
    pub synced_hash: Option<String>,
}

pub(crate) fn record_rev(db: &Connection, owner_id: &str, collection: &str, record_id: &str) -> Result<Option<RecordRev>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT rev, synced_hash FROM sync_record_revs WHERE owner_id = ?1 AND collection = ?2 AND record_id = ?3",
            params![owner_id, collection, record_id],
            |row| Ok(RecordRev { rev: u64::try_from(row.get::<_, i64>(0)?).unwrap_or(0), synced_hash: row.get(1)? }),
        )
        .optional()?)
}

/// What the cloud now has for a record: its rev and fingerprint.
pub(crate) fn set_record_rev(db: &Connection, owner_id: &str, collection: &str, record_id: &str, rev: u64, hash: &str) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO sync_record_revs(owner_id, collection, record_id, rev, synced_hash) VALUES(?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(owner_id, collection, record_id) DO UPDATE SET rev = excluded.rev, synced_hash = excluded.synced_hash",
        params![owner_id, collection, record_id, i64::try_from(rev).unwrap_or(i64::MAX), hash],
    )?;
    Ok(())
}

// ---------------------------------------------------------------- local refusals

pub(crate) fn refuse_locally(db: &Connection, owner_id: &str, collection: &str, record_id: &str, reason: &str) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO sync_local_refusals(owner_id, collection, record_id, reason) VALUES(?1, ?2, ?3, ?4)
         ON CONFLICT(owner_id, collection, record_id) DO UPDATE SET reason = excluded.reason",
        params![owner_id, collection, record_id, reason],
    )?;
    Ok(())
}

/// The record was written cleanly, deleted or replaced: no longer refused.
pub(crate) fn clear_refusal(db: &Connection, owner_id: &str, collection: &str, record_id: &str) -> Result<(), BridgeError> {
    db.execute(
        "DELETE FROM sync_local_refusals WHERE owner_id = ?1 AND collection = ?2 AND record_id = ?3",
        params![owner_id, collection, record_id],
    )?;
    Ok(())
}

/// Every record of `collection` still refused, for any owner.
pub(crate) fn refused_records(db: &Connection, collection: &str) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare("SELECT DISTINCT record_id FROM sync_local_refusals WHERE collection = ?1 ORDER BY record_id")?;
    let ids = statement.query_map(params![collection], |row| row.get(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

/// Local changes still refused for one person's owners in one collection.
pub(crate) fn refusal_count(db: &Connection, person_id: &str, collection: &str) -> Result<u32, BridgeError> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM sync_local_refusals
         WHERE collection = ?2
           AND owner_id IN (SELECT owner_id FROM sync_state WHERE person_id = ?1 AND collection = ?2)",
        params![person_id, collection],
        |row| row.get(0),
    )?)
}

/// The visible refusal reason recorded for one local record, if any.
#[cfg(test)]
pub(crate) fn local_refusal(db: &Connection, owner_id: &str, collection: &str, record_id: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT reason FROM sync_local_refusals WHERE owner_id = ?1 AND collection = ?2 AND record_id = ?3",
            params![owner_id, collection, record_id],
            |row| row.get(0),
        )
        .optional()?)
}

/// One remaining refusal reason for a person's collection, ordered
/// deterministically by record id so clearing another refusal replaces stale
/// error text with a still-active reason.
pub(crate) fn any_refusal_reason(db: &Connection, person_id: &str, collection: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT reason FROM sync_local_refusals
             WHERE collection = ?2
               AND owner_id IN (SELECT owner_id FROM sync_state WHERE person_id = ?1 AND collection = ?2)
             ORDER BY record_id
             LIMIT 1",
            params![person_id, collection],
            |row| row.get(0),
        )
        .optional()?)
}

// ---------------------------------------------------------------- outbox

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OutboxRow {
    pub id: String,
    pub owner_id: String,
    pub collection: String,
    pub record_id: String,
    pub scope_key: String,
    pub schema_version: u32,
    pub base_rev: u64,
    /// JSON text, or `None` for a delete.
    pub payload: Option<String>,
    pub attempt_count: u32,
    /// The cloud refused it; it waits for a newer local change.
    pub parked: bool,
}

impl OutboxRow {
    pub fn payload_value(&self) -> Option<serde_json::Value> {
        self.payload.as_deref().and_then(|text| serde_json::from_str(text).ok())
    }

    pub fn hash(&self) -> String {
        fingerprint(&self.scope_key, self.payload_value().as_ref())
    }
}

pub(crate) struct Queued<'a> {
    pub owner_id: &'a str,
    pub collection: &'a str,
    pub record_id: &'a str,
    pub scope_key: &'a str,
    pub schema_version: u32,
    pub base_rev: u64,
    pub payload: Option<&'a serde_json::Value>,
}

/// Queue a change, replacing a queued change for the same record. The
/// replacement keeps the first `base_rev`: the local state it builds on did
/// not change. A parked row becomes pending again.
pub(crate) fn queue(db: &Connection, change: &Queued<'_>, now: DateTime<Utc>) -> Result<(), BridgeError> {
    let at = stamp(now);
    db.execute(
        "INSERT INTO sync_outbox(id, owner_id, collection, record_id, scope_key, schema_version, base_rev, payload, deleted, next_attempt_at, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
         ON CONFLICT(owner_id, collection, record_id) DO UPDATE SET
            scope_key = excluded.scope_key, schema_version = excluded.schema_version,
            payload = excluded.payload, deleted = excluded.deleted,
            status = 'pending', last_error = NULL, attempt_count = 0, next_attempt_at = excluded.next_attempt_at",
        params![
            format!("sync_{}", uuid::Uuid::new_v4().simple()),
            change.owner_id,
            change.collection,
            change.record_id,
            change.scope_key,
            change.schema_version,
            i64::try_from(change.base_rev).unwrap_or(i64::MAX),
            change.payload.map(serde_json::Value::to_string),
            change.payload.is_none(),
            at,
        ],
    )?;
    Ok(())
}

const OUTBOX_COLUMNS: &str = "id, owner_id, collection, record_id, scope_key, schema_version, base_rev, payload, attempt_count, status";

fn outbox_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<OutboxRow> {
    Ok(OutboxRow {
        id: row.get(0)?,
        owner_id: row.get(1)?,
        collection: row.get(2)?,
        record_id: row.get(3)?,
        scope_key: row.get(4)?,
        schema_version: row.get(5)?,
        base_rev: u64::try_from(row.get::<_, i64>(6)?).unwrap_or(0),
        payload: row.get(7)?,
        attempt_count: row.get(8)?,
        parked: row.get::<_, String>(9)? == "parked",
    })
}

/// The queued change for a record, pending or parked.
pub(crate) fn queued(db: &Connection, owner_id: &str, collection: &str, record_id: &str) -> Result<Option<OutboxRow>, BridgeError> {
    Ok(db
        .query_row(
            &format!("SELECT {OUTBOX_COLUMNS} FROM sync_outbox WHERE owner_id = ?1 AND collection = ?2 AND record_id = ?3"),
            params![owner_id, collection, record_id],
            outbox_row,
        )
        .optional()?)
}

/// Pending rows for one owner whose time has come, oldest first and, within
/// one instant, in the order they were queued: a collection can rely on two
/// records it gathered together arriving elsewhere in that order.
pub(crate) fn due(db: &Connection, owner_id: &str, collections: &[&str], now: DateTime<Utc>, limit: usize) -> Result<Vec<OutboxRow>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT {OUTBOX_COLUMNS} FROM sync_outbox
         WHERE owner_id = ?1 AND status = 'pending' AND next_attempt_at <= ?2
         ORDER BY created_at, rowid"
    ))?;
    let rows = statement.query_map(params![owner_id, stamp(now)], outbox_row)?;
    let mut out = Vec::new();
    for row in rows {
        let row = row?;
        if collections.contains(&row.collection.as_str()) {
            out.push(row);
            if out.len() == limit {
                break;
            }
        }
    }
    Ok(out)
}

pub(crate) fn remove(db: &Connection, id: &str) -> Result<(), BridgeError> {
    db.execute("DELETE FROM sync_outbox WHERE id = ?1", [id])?;
    Ok(())
}

pub(crate) fn set_base_rev(db: &Connection, id: &str, rev: u64) -> Result<(), BridgeError> {
    db.execute("UPDATE sync_outbox SET base_rev = ?2 WHERE id = ?1", params![id, i64::try_from(rev).unwrap_or(i64::MAX)])?;
    Ok(())
}

/// The cloud refused it: keep it, with the reason, and stop sending it.
pub(crate) fn park(db: &Connection, id: &str, reason: &str) -> Result<(), BridgeError> {
    db.execute("UPDATE sync_outbox SET status = 'parked', last_error = ?2 WHERE id = ?1", params![id, reason])?;
    Ok(())
}

/// Try again later: one more attempt counted, the next one at `next`.
pub(crate) fn back_off(db: &Connection, id: &str, next: DateTime<Utc>) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE sync_outbox SET attempt_count = attempt_count + 1, next_attempt_at = ?2 WHERE id = ?1",
        params![id, stamp(next)],
    )?;
    Ok(())
}

/// Changes still to send for one person's owners in one collection.
pub(crate) fn pending_count(db: &Connection, person_id: &str, collection: &str) -> Result<u32, BridgeError> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM sync_outbox
         WHERE collection = ?2 AND status = 'pending'
           AND owner_id IN (SELECT owner_id FROM sync_state WHERE person_id = ?1 AND collection = ?2)",
        params![person_id, collection],
        |row| row.get(0),
    )?)
}

/// Refused changes for one person's owners in one collection.
pub(crate) fn parked_count(db: &Connection, person_id: &str, collection: &str) -> Result<u32, BridgeError> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM sync_outbox
         WHERE collection = ?2 AND status = 'parked'
           AND owner_id IN (SELECT owner_id FROM sync_state WHERE person_id = ?1 AND collection = ?2)",
        params![person_id, collection],
        |row| row.get(0),
    )?)
}
