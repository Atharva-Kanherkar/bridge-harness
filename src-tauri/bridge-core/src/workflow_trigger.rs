//! One claim path for every workflow trigger.
//!
//! Run now, a schedule slot and a catch-up all arrive at [`claim`], and no run
//! row is inserted any other way. That single entrance is what makes the
//! guarantees checkable:
//!
//! * **One run per occasion.** Every occasion has an idempotency key; a second
//!   claim for it gets the first run back.
//! * **One active run per workflow.** A partial unique index forbids two, and a
//!   schedule slot that arrives while one is active is recorded as `skipped`.
//! * **A lease that outlives a crash.** A claimed run holds a 15-minute lease,
//!   heartbeated by its runner and reclaimed by compare-and-swap once it
//!   expires. A worker that lost its lease cannot write a result.
//! * **One catch-up, never a burst.** After a sleep, only the latest missed slot
//!   runs, labelled with how many it stands for.

use std::sync::Arc;
use std::time::Duration as StdDuration;

use bridge_protocol::messages as wire;
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::events::CoreEvent;
use crate::runtime::BridgeCore;
use crate::workflow_schedule::Schedule;
use crate::workflows;
use crate::BridgeError;

/// How long a claim holds without a heartbeat.
pub const LEASE_MINUTES: i64 = 15;
/// A slot claimed later than this after its time counts as a catch-up.
pub const ON_TIME_MINUTES: i64 = 5;
/// How often the maintenance loop looks for due slots and expired leases.
pub const TICK_SECONDS: u64 = 30;
pub const DEFAULT_QUOTA_RESERVE_PERCENT: i64 = 25;
pub const MAX_QUOTA_RESERVE_PERCENT: i64 = 90;

const SETTINGS_KIND: &str = "workflows";
const SETTINGS_ID: &str = "settings";
const ACTIVE: &str = "('queued','waiting_quota','running','waiting_approval')";

/// Every timestamp this module writes. One format, so string order is time
/// order within these columns.
pub fn stamp(instant: DateTime<Utc>) -> String {
    instant.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_instant(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text).ok().map(|instant| instant.with_timezone(&Utc))
}

fn enum_text<T: Serialize>(value: T) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(text)) => text,
        _ => unreachable!("workflow enums serialize as strings"),
    }
}

fn enum_from<T: for<'de> Deserialize<'de>>(text: String) -> rusqlite::Result<T> {
    serde_json::from_value(serde_json::Value::String(text.clone())).map_err(|_| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, format!("unknown value `{text}`").into())
    })
}

// --- settings --------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSettings {
    paused: bool,
    quota_reserve_percent: i64,
    #[serde(default = "default_max_concurrent_runs")]
    max_concurrent_runs: i64,
    /// When Workflows were last unpaused: a schedule anchor, so the paused
    /// stretch is never caught up.
    #[serde(default)]
    resumed_at: Option<String>,
}

fn default_max_concurrent_runs() -> i64 {
    wire::DEFAULT_MAX_CONCURRENT_RUNS
}

/// The most runs that may work at once.
pub const MAX_CONCURRENT_RUNS: i64 = 5;

fn stored_settings(db: &Connection) -> Result<Option<StoredSettings>, BridgeError> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2",
            params![SETTINGS_KIND, SETTINGS_ID],
            |row| row.get(0),
        )
        .optional()?;
    payload
        .map(|payload| serde_json::from_str(&payload).map_err(|error| BridgeError::Invalid(format!("stored workflow settings are unreadable: {error}"))))
        .transpose()
}

pub fn default_settings() -> wire::WorkflowSettings {
    wire::WorkflowSettings { paused: false, quota_reserve_percent: DEFAULT_QUOTA_RESERVE_PERCENT, max_concurrent_runs: wire::DEFAULT_MAX_CONCURRENT_RUNS }
}

pub fn read_settings(db: &Connection) -> Result<wire::WorkflowSettingsSnapshot, BridgeError> {
    Ok(match stored_settings(db)? {
        Some(stored) => wire::WorkflowSettingsSnapshot {
            configured: true,
            settings: wire::WorkflowSettings {
                paused: stored.paused,
                quota_reserve_percent: stored.quota_reserve_percent,
                max_concurrent_runs: stored.max_concurrent_runs,
            },
        },
        None => wire::WorkflowSettingsSnapshot { configured: false, settings: default_settings() },
    })
}

pub fn write_settings(
    db: &Connection,
    settings: wire::WorkflowSettings,
    now: DateTime<Utc>,
) -> Result<wire::WorkflowSettingsSnapshot, BridgeError> {
    if !(0..=MAX_QUOTA_RESERVE_PERCENT).contains(&settings.quota_reserve_percent) {
        return Err(BridgeError::Invalid(format!(
            "The quota reserve is between 0 and {MAX_QUOTA_RESERVE_PERCENT} percent"
        )));
    }
    if !(1..=MAX_CONCURRENT_RUNS).contains(&settings.max_concurrent_runs) {
        return Err(BridgeError::Invalid(format!("Between 1 and {MAX_CONCURRENT_RUNS} workflows can run at once")));
    }
    let previous = stored_settings(db)?;
    let was_paused = previous.as_ref().is_some_and(|stored| stored.paused);
    let resumed_at = if was_paused && !settings.paused {
        Some(stamp(now))
    } else {
        previous.and_then(|stored| stored.resumed_at)
    };
    let stored = StoredSettings {
        paused: settings.paused,
        quota_reserve_percent: settings.quota_reserve_percent,
        max_concurrent_runs: settings.max_concurrent_runs,
        resumed_at,
    };
    let payload = serde_json::to_string(&stored).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)
         ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at",
        params![SETTINGS_KIND, SETTINGS_ID, payload, stamp(now)],
    )?;
    read_settings(db)
}

pub(crate) fn paused(db: &Connection) -> Result<bool, BridgeError> {
    Ok(stored_settings(db)?.is_some_and(|stored| stored.paused))
}

// --- runs ------------------------------------------------------------------------

const SELECT_RUN: &str = "SELECT id, workflow_id, revision_id, trigger_kind, missed_slots, dry_run, status,
        failure_code, summary, session_id, quota_unknown, cost_microusd, tokens, unread, scheduled_for,
        started_at, finished_at, created_at, trigger_event
     FROM workflow_runs";

fn read_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<wire::WorkflowRun> {
    Ok(wire::WorkflowRun {
        id: row.get(0)?,
        workflow_id: row.get(1)?,
        revision_id: row.get(2)?,
        trigger_kind: enum_from(row.get(3)?)?,
        missed_slots: row.get(4)?,
        dry_run: row.get(5)?,
        status: enum_from(row.get(6)?)?,
        failure_code: row.get(7)?,
        summary: row.get(8)?,
        session_id: row.get(9)?,
        quota_unknown: row.get(10)?,
        cost_microusd: row.get(11)?,
        tokens: row.get(12)?,
        unread: row.get(13)?,
        scheduled_for: row.get(14)?,
        started_at: row.get(15)?,
        finished_at: row.get(16)?,
        created_at: row.get(17)?,
        event: None,
        event_count: 0,
        steps: Vec::new(),
    })
    .map(|mut run| {
        let events = carried_events(row.get::<_, Option<String>>(18).ok().flatten().as_deref());
        run.event_count = events.len() as i64;
        run.event = events.into_iter().next();
        run
    })
}

/// The events a run carries, from its `trigger_event` column. Unreadable is none.
pub fn carried_events(text: Option<&str>) -> Vec<wire::WorkflowEventSample> {
    text.and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default()
}

/// Every event a run carries, for its first turn.
pub fn run_events(db: &Connection, run_id: &str) -> Result<Vec<wire::WorkflowEventSample>, BridgeError> {
    let text: Option<String> = db.query_row("SELECT trigger_event FROM workflow_runs WHERE id=?1", params![run_id], |row| row.get(0))?;
    Ok(carried_events(text.as_deref()))
}

/// A run with its started steps.
fn with_steps(db: &Connection, mut run: wire::WorkflowRun) -> Result<wire::WorkflowRun, BridgeError> {
    run.steps = crate::workflow_steps::list(db, &run.id)?;
    Ok(run)
}

pub fn get_run(db: &Connection, run_id: &str) -> Result<Option<wire::WorkflowRun>, BridgeError> {
    db.query_row(&format!("{SELECT_RUN} WHERE id=?1"), params![run_id], read_run)
        .optional()?
        .map(|run| with_steps(db, run))
        .transpose()
}

pub fn require_run(db: &Connection, run_id: &str) -> Result<wire::WorkflowRun, BridgeError> {
    get_run(db, run_id)?.ok_or_else(|| BridgeError::Invalid(format!("workflow run {run_id} does not exist")))
}

/// The newest run of a workflow, skipped runs included.
pub fn latest_run(db: &Connection, workflow_id: &str) -> Result<Option<wire::WorkflowRun>, BridgeError> {
    db.query_row(
        &format!("{SELECT_RUN} WHERE workflow_id=?1 ORDER BY created_at DESC, rowid DESC LIMIT 1"),
        params![workflow_id],
        read_run,
    )
    .optional()?
    .map(|run| with_steps(db, run))
    .transpose()
}

pub(crate) fn active_run(db: &Connection, workflow_id: &str) -> Result<Option<wire::WorkflowRun>, BridgeError> {
    db.query_row(&format!("{SELECT_RUN} WHERE workflow_id=?1 AND status IN {ACTIVE}"), params![workflow_id], read_run)
        .optional()?
        .map(|run| with_steps(db, run))
        .transpose()
}

/// Runs newest first, optionally for one workflow or unread only.
pub fn list_runs(
    db: &Connection,
    workflow_id: Option<&str>,
    unread_only: bool,
    limit: i64,
) -> Result<Vec<wire::WorkflowRun>, BridgeError> {
    if !(1..=200).contains(&limit) {
        return Err(BridgeError::Invalid("List between 1 and 200 runs".into()));
    }
    let mut statement = db.prepare(&format!(
        "{SELECT_RUN} WHERE (?1 IS NULL OR workflow_id=?1) AND (?2=0 OR unread=1)
           AND workflow_id IN (SELECT w.id FROM workflows w WHERE {visible})
         ORDER BY created_at DESC, rowid DESC LIMIT ?3",
        visible = workflows::VISIBLE,
    ))?;
    let runs = statement
        .query_map(params![workflow_id, unread_only, limit], read_run)?
        .collect::<Result<Vec<_>, _>>()?;
    runs.into_iter().map(|run| with_steps(db, run)).collect()
}

// --- claim -----------------------------------------------------------------------

/// What a trigger is asking to run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Occasion {
    pub kind: wire::WorkflowTriggerKind,
    /// `manual:<workflow>:<request>` or `schedule:<workflow>:<slot>`.
    pub key: String,
    pub scheduled_for: Option<DateTime<Utc>>,
    pub missed_slots: i64,
    /// The events this occasion carries into its run (event triggers, or a
    /// dry run tried on a past event).
    pub events: Vec<wire::WorkflowEventSample>,
}

impl Occasion {
    pub fn manual(workflow_id: &str, request_id: &str) -> Self {
        Self {
            kind: wire::WorkflowTriggerKind::Manual,
            key: format!("manual:{workflow_id}:{request_id}"),
            scheduled_for: None,
            missed_slots: 0,
            events: Vec::new(),
        }
    }

    /// One event. Its key is the event's own, so it runs once.
    pub fn event(workflow_id: &str, events: Vec<wire::WorkflowEventSample>) -> Self {
        let key = events.first().map(|event| event.key.clone()).unwrap_or_default();
        Self { kind: wire::WorkflowTriggerKind::Event, key: format!("event:{workflow_id}:{key}"), scheduled_for: None, missed_slots: 0, events }
    }

    /// The events collected for one slot of a batch schedule.
    pub fn batch(workflow_id: &str, slot: DateTime<Utc>, events: Vec<wire::WorkflowEventSample>) -> Self {
        Self {
            kind: wire::WorkflowTriggerKind::Event,
            key: format!("batch:{workflow_id}:{}", stamp(slot)),
            scheduled_for: Some(slot),
            missed_slots: 0,
            events,
        }
    }

    /// A schedule slot. Schedule and catch-up share one key per slot, so a slot
    /// is never run twice under two names.
    pub fn slot(workflow_id: &str, slot: DateTime<Utc>, kind: wire::WorkflowTriggerKind, missed_slots: i64) -> Self {
        Self { kind, key: format!("schedule:{workflow_id}:{}", stamp(slot)), scheduled_for: Some(slot), missed_slots, events: Vec::new() }
    }
}

/// A run this claim now owns.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimedRun {
    pub run: wire::WorkflowRun,
    /// The token every later write must present.
    pub lease_owner: String,
    /// The maintenance batch's shared quota snapshot, when claimed by a tick.
    /// A direct manual claim checks quota in the runner instead.
    pub(crate) quota_verdict: Option<crate::workflow_run::QuotaVerdict>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimOutcome {
    Claimed(ClaimedRun),
    /// This occasion already has a run.
    Existing(wire::WorkflowRun),
    /// Another run of the workflow is active. A schedule slot is recorded as
    /// `skipped`; Run now just gets the active run back.
    Overlap { active: wire::WorkflowRun, skipped: Option<wire::WorkflowRun> },
    Refused(String),
}

fn immediate(db: &Connection) -> Result<Transaction<'_>, BridgeError> {
    Ok(Transaction::new_unchecked(db, TransactionBehavior::Immediate)?)
}

/// The one entrance. See the module docs.
pub fn claim(
    db: &Connection,
    workflow_id: &str,
    occasion: &Occasion,
    dry_run: bool,
    now: DateTime<Utc>,
) -> Result<ClaimOutcome, BridgeError> {
    let transaction = immediate(db)?;
    let outcome = claim_in(&transaction, workflow_id, occasion, dry_run, now)?;
    transaction.commit()?;
    Ok(outcome)
}

fn claim_in(
    db: &Connection,
    workflow_id: &str,
    occasion: &Occasion,
    dry_run: bool,
    now: DateTime<Utc>,
) -> Result<ClaimOutcome, BridgeError> {
    if let Some(run) = db
        .query_row(&format!("{SELECT_RUN} WHERE idempotency_key=?1"), params![occasion.key], read_run)
        .optional()?
    {
        return Ok(ClaimOutcome::Existing(run));
    }
    workflows::reconcile_projects(db)?;
    let Some(workflow) = workflows::get(db, workflow_id)? else {
        return Ok(ClaimOutcome::Refused(format!("workflow {workflow_id} does not exist")));
    };
    if !workflow.enabled {
        let reason = match workflow.disabled_reason.as_deref() {
            Some(workflows::DISABLED_PROJECT_REMOVED) => "its project is gone",
            Some(workflows::DISABLED_SYNCED) => "it synced from another device and is turned off here",
            _ => "it is turned off",
        };
        return Ok(ClaimOutcome::Refused(format!("{} cannot run: {reason}", workflow.definition.name)));
    }
    let manual = occasion.kind == wire::WorkflowTriggerKind::Manual;
    // A person may dry-run what they have not approved yet: every write is a
    // preview. Nothing else runs unapproved.
    if !workflow.approved && !(manual && dry_run) {
        return Ok(ClaimOutcome::Refused(format!("{} waits for approval", workflow.definition.name)));
    }
    if paused(db)? {
        return Ok(ClaimOutcome::Refused("Workflows are paused".into()));
    }
    // Run now means this Mac, now. A slot belongs to whichever scheduler owns
    // the workflow, and while it is handed off that is not Bridge: refused
    // rather than recorded as skipped, because Bridge never offered it.
    let scheduled = matches!(occasion.kind, wire::WorkflowTriggerKind::Schedule | wire::WorkflowTriggerKind::CatchUp);
    if scheduled && crate::workflow_handoff::handed_off(db, workflow_id)? {
        return Ok(ClaimOutcome::Refused(format!(
            "{} is handed to Claude Code's scheduler",
            workflow.definition.name
        )));
    }

    if let Some(active) = active_run(db, workflow_id)? {
        // Run now gets the active run back; an event waits for it to finish.
        // Only a schedule slot is recorded as skipped.
        if manual || occasion.kind == wire::WorkflowTriggerKind::Event {
            return Ok(ClaimOutcome::Overlap { active, skipped: None });
        }
        let id = Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO workflow_runs(id,workflow_id,revision_id,trigger_kind,occasion,idempotency_key,missed_slots,
                dry_run,status,failure_code,scheduled_for,finished_at,created_at)
             VALUES(?1,?2,?3,?4,?5,?5,?6,0,'skipped','overlap',?7,?8,?8)",
            params![
                id,
                workflow_id,
                workflow.revision_id,
                enum_text(occasion.kind),
                occasion.key,
                occasion.missed_slots,
                occasion.scheduled_for.map(stamp),
                stamp(now),
            ],
        )?;
        return Ok(ClaimOutcome::Overlap { active, skipped: Some(require_run(db, &id)?) });
    }

    let id = Uuid::new_v4().to_string();
    let lease_owner = Uuid::new_v4().to_string();
    let events = (!occasion.events.is_empty())
        .then(|| serde_json::to_string(&occasion.events))
        .transpose()
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    db.execute(
        "INSERT INTO workflow_runs(id,workflow_id,revision_id,trigger_kind,occasion,idempotency_key,missed_slots,
            dry_run,status,lease_owner,lease_expires_at,scheduled_for,created_at,trigger_event)
         VALUES(?1,?2,?3,?4,?5,?5,?6,?7,'queued',?8,?9,?10,?11,?12)",
        params![
            id,
            workflow_id,
            workflow.revision_id,
            enum_text(occasion.kind),
            occasion.key,
            occasion.missed_slots,
            dry_run,
            lease_owner,
            stamp(now + Duration::minutes(LEASE_MINUTES)),
            occasion.scheduled_for.map(stamp),
            stamp(now),
            events,
        ],
    )?;
    // Only an event occasion delivers its events. A dry run tried on a past
    // event carries a copy: the real event stays waiting for its own run (R6).
    if occasion.kind == wire::WorkflowTriggerKind::Event {
        crate::workflow_events::mark_claimed(db, workflow_id, &occasion.events, &id)?;
    }
    Ok(ClaimOutcome::Claimed(ClaimedRun { run: require_run(db, &id)?, lease_owner, quota_verdict: None }))
}

// --- lease ------------------------------------------------------------------------

/// Extend the lease. False means the run was reclaimed or cancelled: the
/// caller must stop and write nothing.
pub fn heartbeat(db: &Connection, run_id: &str, lease_owner: &str, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let changed = db.execute(
        &format!(
            "UPDATE workflow_runs SET lease_expires_at=?3
             WHERE id=?1 AND lease_owner=?2 AND status IN {ACTIVE} AND lease_expires_at > ?4"
        ),
        params![run_id, lease_owner, stamp(now + Duration::minutes(LEASE_MINUTES)), stamp(now)],
    )?;
    Ok(changed == 1)
}

/// Does `lease_owner` still hold this active run? False once it was
/// cancelled, deleted or reclaimed. One primary-key read, so a runner can ask
/// on every poll and stop its session at once instead of at its next
/// heartbeat.
pub fn holds(db: &Connection, run_id: &str, lease_owner: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM workflow_runs WHERE id=?1 AND lease_owner=?2 AND status IN {ACTIVE})"),
        params![run_id, lease_owner],
        |row| row.get(0),
    )?)
}

/// Move a held run to another active status. False means the lease was lost.
pub fn transition(
    db: &Connection,
    run_id: &str,
    lease_owner: &str,
    status: wire::WorkflowRunStatus,
    session_id: Option<&str>,
    now: DateTime<Utc>,
) -> Result<bool, BridgeError> {
    if !status.is_active() {
        return Err(BridgeError::Invalid("transition only moves between active statuses; use finish".into()));
    }
    let changed = db.execute(
        &format!(
            "UPDATE workflow_runs SET status=?3, session_id=COALESCE(?4, session_id),
                started_at=CASE WHEN ?3='running' THEN COALESCE(started_at, ?5) ELSE started_at END
             WHERE id=?1 AND lease_owner=?2 AND status IN {ACTIVE} AND lease_expires_at > ?5"
        ),
        params![run_id, lease_owner, enum_text(status), session_id, stamp(now)],
    )?;
    Ok(changed == 1)
}

/// How a run ended.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Outcome {
    pub failure_code: Option<String>,
    pub summary: Option<String>,
    pub cost_microusd: Option<i64>,
    pub tokens: Option<i64>,
    pub quota_unknown: bool,
}

/// Write a terminal status. Only the holder of an unexpired lease may; false
/// means it was lost and nothing was written.
pub fn finish(
    db: &Connection,
    run_id: &str,
    lease_owner: &str,
    status: wire::WorkflowRunStatus,
    outcome: &Outcome,
    now: DateTime<Utc>,
) -> Result<bool, BridgeError> {
    if status.is_active() || status == wire::WorkflowRunStatus::Skipped {
        return Err(BridgeError::Invalid("finish writes a terminal status".into()));
    }
    let changed = db.execute(
        &format!(
            "UPDATE workflow_runs SET status=?3, failure_code=?4, summary=?5, cost_microusd=?6, tokens=?7,
                quota_unknown=?8, lease_owner=NULL, lease_expires_at=NULL, finished_at=?9, unread=1
             WHERE id=?1 AND lease_owner=?2 AND status IN {ACTIVE} AND lease_expires_at > ?9"
        ),
        params![
            run_id,
            lease_owner,
            enum_text(status),
            outcome.failure_code,
            outcome.summary,
            outcome.cost_microusd,
            outcome.tokens,
            outcome.quota_unknown,
            stamp(now),
        ],
    )?;
    if changed == 1 {
        crate::workflow_steps::close_open(db, run_id, status, outcome.failure_code.as_deref(), now)?;
    }
    Ok(changed == 1)
}

/// Settle every active run whose lease expired. One compare-and-swap per row:
/// zero rows changed means its holder heartbeated first, and it is left alone.
pub fn reclaim_expired(db: &Connection, now: DateTime<Utc>) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT id, lease_expires_at, session_id FROM workflow_runs
         WHERE status IN {ACTIVE} AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?1"
    ))?;
    let expired = statement
        .query_map(params![stamp(now)], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut reclaimed = Vec::new();
    for (id, expiry, session_id) in expired {
        let usage = crate::workflow_run::run_usage(db, &id, session_id.as_deref())?;
        let changed = db.execute(
            &format!(
                "UPDATE workflow_runs SET status='failed', failure_code='lease_expired', lease_owner=NULL,
                    lease_expires_at=NULL, finished_at=?3, unread=1,
                    tokens=?4, cost_microusd=?5
                 WHERE id=?1 AND lease_expires_at=?2 AND status IN {ACTIVE}"
            ),
            params![id, expiry, stamp(now), usage.tokens, usage.cost_microusd],
        )?;
        if changed == 1 {
            crate::workflow_steps::close_open(db, &id, wire::WorkflowRunStatus::Failed, Some("lease_expired"), now)?;
            reclaimed.push(id);
        }
    }
    Ok(reclaimed)
}

/// Why a run that was going when Bridge stopped is now failed.
pub const INTERRUPTED: &str = "interrupted";

/// Settle every run a previous owner of this data directory left leased.
///
/// A data directory has exactly one owner (`crate::ownership`), and this runs
/// before the new owner claims anything, so every lease it finds belongs to a
/// process that is gone. Waiting out the 15-minute lease would leave a dead
/// run reading `running` and holding the workflow's one active slot: Run now
/// would return it and every schedule slot would be skipped as overlap. A run
/// that was working or waiting for a person fails as `interrupted` with the
/// usage it recorded; a quota recheck that was in flight goes back to parked.
/// Returns the ids of the runs it failed.
pub fn settle_interrupted(db: &Connection, now: DateTime<Utc>) -> Result<Vec<String>, BridgeError> {
    db.execute(
        "UPDATE workflow_runs SET lease_owner=NULL, lease_expires_at=NULL
         WHERE status='waiting_quota' AND lease_owner IS NOT NULL",
        [],
    )?;
    let leased = db
        .prepare(&format!("SELECT id, session_id FROM workflow_runs WHERE status IN {ACTIVE} AND lease_owner IS NOT NULL"))?
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut settled = Vec::new();
    for (id, session_id) in leased {
        let usage = crate::workflow_run::run_usage(db, &id, session_id.as_deref())?;
        let changed = db.execute(
            &format!(
                "UPDATE workflow_runs SET status='failed', failure_code=?2, summary=?3, lease_owner=NULL,
                    lease_expires_at=NULL, finished_at=?4, unread=1, tokens=?5, cost_microusd=?6
                 WHERE id=?1 AND status IN {ACTIVE} AND lease_owner IS NOT NULL"
            ),
            params![
                id,
                INTERRUPTED,
                "Bridge stopped while this run was going, so it was ended. Nothing it had not already done was sent.",
                stamp(now),
                usage.tokens,
                usage.cost_microusd,
            ],
        )?;
        if changed == 1 {
            crate::workflow_steps::close_open(db, &id, wire::WorkflowRunStatus::Failed, Some(INTERRUPTED), now)?;
            settled.push(id);
        }
    }
    Ok(settled)
}

/// Mark runs read. Returns the ids that changed; unknown or already-read ids
/// are not an error and change nothing.
pub fn mark_read(db: &Connection, run_ids: &[String]) -> Result<Vec<String>, BridgeError> {
    let mut changed = Vec::new();
    for id in run_ids {
        if db.execute("UPDATE workflow_runs SET unread=0 WHERE id=?1 AND unread=1", params![id])? == 1 {
            changed.push(id.clone());
        }
    }
    Ok(changed)
}

/// Park a held run until its provider has room (C11). It stays active, so
/// nothing overlaps it, but holds no lease: nobody is working on it.
pub fn park(db: &Connection, run_id: &str, lease_owner: &str) -> Result<bool, BridgeError> {
    let changed = db.execute(
        &format!(
            "UPDATE workflow_runs SET status='waiting_quota', lease_owner=NULL, lease_expires_at=NULL
             WHERE id=?1 AND lease_owner=?2 AND status IN {ACTIVE}"
        ),
        params![run_id, lease_owner],
    )?;
    Ok(changed == 1)
}

/// Lease parked runs for a quota recheck without changing their visible status.
pub fn unpark_waiting(db: &Connection, now: DateTime<Utc>) -> Result<Vec<ClaimedRun>, BridgeError> {
    if paused(db)? {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = db
        .prepare("SELECT r.id FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
                  WHERE r.status='waiting_quota' AND r.lease_owner IS NULL
                    AND w.enabled=1 AND w.disabled_reason IS NULL ORDER BY r.created_at")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    let mut claimed = Vec::new();
    for id in ids {
        let lease_owner = Uuid::new_v4().to_string();
        let changed = db.execute(
            "UPDATE workflow_runs SET lease_owner=?2, lease_expires_at=?3
             WHERE id=?1 AND status='waiting_quota' AND lease_owner IS NULL",
            params![id, lease_owner, stamp(now + Duration::minutes(LEASE_MINUTES))],
        )?;
        if changed == 1 {
            claimed.push(ClaimedRun { run: require_run(db, &id)?, lease_owner, quota_verdict: None });
        }
    }
    Ok(claimed)
}

// --- the queue -------------------------------------------------------------------

/// The configured cap, falling back to the default on an unreadable setting.
pub fn max_concurrent_runs(db: &Connection) -> i64 {
    read_settings(db)
        .map(|snapshot| snapshot.settings.max_concurrent_runs)
        .unwrap_or(wire::DEFAULT_MAX_CONCURRENT_RUNS)
        .clamp(1, MAX_CONCURRENT_RUNS)
}

/// Runs holding a slot right now. A run waiting for a person's answer keeps
/// its slot: the answer resumes its agent at once, with no chance to wait for
/// a free slot first (R2).
pub fn running_count(db: &Connection) -> Result<i64, BridgeError> {
    Ok(db.query_row("SELECT COUNT(*) FROM workflow_runs WHERE status IN ('running','waiting_approval')", [], |row| row.get(0))?)
}

/// What [`reserve_slot`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Slot {
    /// The run is now `running` and holds a slot.
    Reserved,
    /// Every slot is taken: the run waits as `queued`, holding no lease.
    Queued,
    /// The lease is gone (cancelled, deleted, reclaimed).
    Lost,
}

/// Take a slot for a held run, or wait in line for one. The count and the move
/// to `running` happen under the caller's store lock, so concurrent runners
/// can never pass the cap together.
pub fn reserve_slot(db: &Connection, run_id: &str, lease_owner: &str, now: DateTime<Utc>) -> Result<Slot, BridgeError> {
    if !holds(db, run_id, lease_owner)? {
        return Ok(Slot::Lost);
    }
    // First in, first out: a run claimed later never takes a slot ahead of
    // one already waiting in line.
    let older_waiting: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflow_runs w, workflow_runs me
          WHERE me.id=?1 AND w.status='queued' AND w.id<>me.id
            AND (w.created_at < me.created_at OR (w.created_at = me.created_at AND w.rowid < me.rowid)))",
        params![run_id],
        |row| row.get(0),
    )?;
    if older_waiting || running_count(db)? >= max_concurrent_runs(db) {
        let parked = db.execute(
            &format!(
                "UPDATE workflow_runs SET status='queued', lease_owner=NULL, lease_expires_at=NULL
                 WHERE id=?1 AND lease_owner=?2 AND status IN {ACTIVE}"
            ),
            params![run_id, lease_owner],
        )?;
        return Ok(if parked == 1 { Slot::Queued } else { Slot::Lost });
    }
    Ok(if transition(db, run_id, lease_owner, wire::WorkflowRunStatus::Running, None, now)? { Slot::Reserved } else { Slot::Lost })
}

/// Lease the oldest runs waiting in line, as many as there are free slots.
pub fn unpark_queued(db: &Connection, now: DateTime<Utc>) -> Result<Vec<ClaimedRun>, BridgeError> {
    if paused(db)? {
        return Ok(Vec::new());
    }
    // A run already leased from the line is on its way to a slot: count it, or
    // a newer run would be dispatched behind it, wait, and be dispatched again.
    let starting: i64 = db.query_row(
        "SELECT COUNT(*) FROM workflow_runs WHERE status='queued' AND lease_owner IS NOT NULL",
        [],
        |row| row.get(0),
    )?;
    let free = (max_concurrent_runs(db) - running_count(db)? - starting).max(0);
    if free == 0 {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = db
        .prepare("SELECT r.id FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
                  WHERE r.status='queued' AND r.lease_owner IS NULL
                    AND w.enabled=1 AND w.disabled_reason IS NULL ORDER BY r.created_at, r.rowid LIMIT ?1")?
        .query_map(params![free], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    let mut claimed = Vec::new();
    for id in ids {
        let lease_owner = Uuid::new_v4().to_string();
        let changed = db.execute(
            "UPDATE workflow_runs SET lease_owner=?2, lease_expires_at=?3
             WHERE id=?1 AND status='queued' AND lease_owner IS NULL",
            params![id, lease_owner, stamp(now + Duration::minutes(LEASE_MINUTES))],
        )?;
        if changed == 1 {
            claimed.push(ClaimedRun { run: require_run(db, &id)?, lease_owner, quota_verdict: None });
        }
    }
    Ok(claimed)
}

/// Start the runs waiting in line for any slot that is free now. Called when
/// a run takes, leaves or gives up a slot, so the next in line starts at once
/// rather than at the next maintenance tick.
pub fn fill_slots(core: &Arc<BridgeCore>) {
    let claimed = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        unpark_queued(&db, Utc::now()).unwrap_or_default()
    };
    for run in claimed {
        dispatch(core.clone(), run);
    }
}

/// Where each run waiting in line stands, first in line first.
pub fn queue_positions(db: &Connection) -> Result<Vec<String>, BridgeError> {
    let ids: Vec<String> = db
        .prepare("SELECT id FROM workflow_runs WHERE status='queued' ORDER BY created_at, rowid")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(ids)
}

/// Cancel an active run. A queued or waiting run settles now; a running run's
/// holder learns on its next heartbeat, which fails because the lease is gone.
pub fn cancel(db: &Connection, run_id: &str, now: DateTime<Utc>) -> Result<wire::WorkflowRun, BridgeError> {
    let run = require_run(db, run_id)?;
    let usage = crate::workflow_run::run_usage(db, run_id, run.session_id.as_deref())?;
    let changed = db.execute(
        &format!(
            "UPDATE workflow_runs SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL, finished_at=?2,
                tokens=?3, cost_microusd=?4
             WHERE id=?1 AND status IN {ACTIVE}"
        ),
        params![run_id, stamp(now), usage.tokens, usage.cost_microusd],
    )?;
    if changed == 1 {
        crate::workflow_steps::close_open(db, run_id, wire::WorkflowRunStatus::Cancelled, None, now)?;
    }
    let run = require_run(db, run_id)?;
    if changed == 0 {
        return Err(BridgeError::Invalid(format!("workflow run {run_id} already finished")));
    }
    Ok(run)
}

/// Cancel every active run of a workflow, returning them as they now read.
/// Their runners notice on their next poll; the caller stops any session.
pub fn cancel_active(db: &Connection, workflow_id: &str, now: DateTime<Utc>) -> Result<Vec<wire::WorkflowRun>, BridgeError> {
    let ids: Vec<String> = db
        .prepare(&format!("SELECT id FROM workflow_runs WHERE workflow_id=?1 AND status IN {ACTIVE}"))?
        .query_map(params![workflow_id], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    ids.iter().map(|id| cancel(db, id, now)).collect()
}

/// A quota occasion belongs to an enabled workflow. Once it is disabled,
/// settle that occasion rather than replaying an old revision on re-enable.
pub(crate) fn cancel_disabled_waiting(db: &Connection, workflow_id: Option<&str>, now: DateTime<Utc>) -> Result<Vec<String>, BridgeError> {
    let waiting = db.prepare(
        "SELECT r.id,w.disabled_reason FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id
         WHERE (r.status='waiting_quota' OR (r.status='queued' AND r.lease_owner IS NULL))
           AND (w.enabled=0 OR w.disabled_reason IS NOT NULL)
           AND (?1 IS NULL OR w.id=?1)"
    )?.query_map(params![workflow_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut changed = Vec::new();
    for (id, reason) in waiting {
        cancel(db, &id, now)?;
        let (code, summary) = if reason.as_deref() == Some(workflows::DISABLED_PROJECT_REMOVED) {
            ("project_removed", "The workflow's project is gone, so its waiting run was cancelled.")
        } else {
            ("workflow_disabled", "The workflow was turned off, so its waiting run was cancelled.")
        };
        db.execute("UPDATE workflow_runs SET failure_code=?2,summary=?3,unread=1 WHERE id=?1", params![id, code, summary])?;
        changed.push(id);
    }
    Ok(changed)
}

// --- schedule ---------------------------------------------------------------------

/// The latest instant a schedule counts slots from (F13a).
pub(crate) fn anchor(db: &Connection, workflow: &wire::Workflow) -> Result<DateTime<Utc>, BridgeError> {
    let last_slot: Option<String> = db.query_row(
        "SELECT MAX(scheduled_for) FROM workflow_runs WHERE workflow_id=?1 AND scheduled_for IS NOT NULL",
        params![workflow.id],
        |row| row.get(0),
    )?;
    let listener = listener_anchor(db, workflow)?;
    Ok(last_slot.as_deref().and_then(parse_instant).map_or(listener, |slot| slot.max(listener)))
}

/// When the workflow's current listener began: its approval, its last change
/// (a save, turning it on or off), or Workflows resuming. A run's slot does
/// not move it, so a batch's overflow still waits for the next slot.
pub(crate) fn listener_anchor(db: &Connection, workflow: &wire::Workflow) -> Result<DateTime<Utc>, BridgeError> {
    let resumed = stored_settings(db)?.and_then(|stored| stored.resumed_at);
    Ok([workflow.approved_at.as_deref(), Some(workflow.updated_at.as_str()), resumed.as_deref()]
        .into_iter()
        .flatten()
        .filter_map(parse_instant)
        .max()
        .unwrap_or(DateTime::<Utc>::MIN_UTC))
}

fn schedule_of(workflow: &wire::Workflow) -> Option<Schedule> {
    match &workflow.definition.trigger {
        wire::WorkflowTrigger::Schedule { cron, timezone } => Schedule::parse(cron, timezone).ok(),
        // An event trigger's batch schedule is read by `workflow_events`:
        // its slots run only when events are waiting.
        wire::WorkflowTrigger::Manual | wire::WorkflowTrigger::Event { .. } => None,
    }
}

/// Is this workflow Bridge's to fire? A handed-off workflow is Claude Code's,
/// and two schedulers never run the same occasion.
fn schedulable(db: &Connection, workflow: &wire::Workflow) -> Result<bool, BridgeError> {
    Ok(workflow.enabled && workflow.approved && !crate::workflow_handoff::handed_off(db, &workflow.id)?)
}

/// At most one occasion per scheduled workflow: the latest slot since its
/// anchor, as a schedule run when on time, else as a catch-up (C5).
pub fn due_occasions(db: &Connection, now: DateTime<Utc>) -> Result<Vec<(String, Occasion)>, BridgeError> {
    if paused(db)? {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = db
        .prepare("SELECT id FROM workflows WHERE enabled=1 ORDER BY id")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    let mut due = Vec::new();
    for id in ids {
        let Some(workflow) = workflows::get(db, &id)? else { continue };
        if !schedulable(db, &workflow)? {
            continue;
        }
        let Some(schedule) = schedule_of(&workflow) else { continue };
        let mut cursor = anchor(db, &workflow)?;
        let (mut count, mut latest) = (0_i64, None);
        loop {
            let batch = schedule.fires_between(cursor, now, 1000);
            let Some(last) = batch.last().copied() else { break };
            count += batch.len() as i64;
            latest = Some(last);
            cursor = last;
            if batch.len() < 1000 {
                break;
            }
        }
        let Some(slot) = latest else { continue };
        let on_time = now - slot <= Duration::minutes(ON_TIME_MINUTES);
        let (kind, missed) = if on_time {
            (wire::WorkflowTriggerKind::Schedule, count - 1)
        } else {
            (wire::WorkflowTriggerKind::CatchUp, count)
        };
        due.push((id.clone(), Occasion::slot(&id, slot, kind, missed)));
    }
    Ok(due)
}

/// When the workflow will next fire on its schedule, if it can.
pub fn next_run_at(db: &Connection, workflow: &wire::Workflow, now: DateTime<Utc>) -> Result<Option<String>, BridgeError> {
    if !schedulable(db, workflow)? || paused(db)? {
        return Ok(None);
    }
    Ok(schedule_of(workflow).and_then(|schedule| schedule.next_after(now)).map(stamp))
}

// --- maintenance ---------------------------------------------------------------------

fn publish_run(core: &Arc<BridgeCore>, run: wire::WorkflowRun) {
    core.events.publish(CoreEvent::WorkflowRunChanged { run });
}

/// Publish the current state of runs by id, after their writes committed.
pub fn publish_runs(core: &Arc<BridgeCore>, run_ids: &[String]) {
    let runs: Vec<wire::WorkflowRun> = {
        let db = core.db.lock().unwrap();
        run_ids.iter().filter_map(|id| get_run(&db, id).ok().flatten()).collect()
    };
    for run in runs {
        publish_run(core, run);
    }
}

/// One maintenance pass: reclaim, reconcile, claim what is due. Returns the
/// runs it claimed for the caller to dispatch.
pub fn tick(core: &Arc<BridgeCore>, now: DateTime<Utc>) -> Result<Vec<ClaimedRun>, BridgeError> {
    tick_with_quota(core, now, |batch| set_batch_quota(core, batch, |ids| crate::usage_overview::cached_providers_windows(core, ids)))
}

fn tick_with_quota(
    core: &Arc<BridgeCore>,
    now: DateTime<Utc>,
    apply_quota: impl FnOnce(&mut [ClaimedRun]),
) -> Result<Vec<ClaimedRun>, BridgeError> {
    let mut changed_runs = Vec::new();
    let mut claimed = Vec::new();
    let changed_workflows = {
        let db = core.db.lock().unwrap();
        changed_runs.extend(reclaim_expired(&db, now)?);
        let (changed_workflows, cancelled_waits) = workflows::reconcile_projects(&db)?;
        changed_runs.extend(cancelled_waits);
        // A quota recheck owns a lease, but remains visibly waiting until
        // the runner actually starts a session.
        claimed.extend(unpark_waiting(&db, now)?);
        claimed.extend(unpark_queued(&db, now)?);
        let mut occasions = due_occasions(&db, now)?;
        occasions.extend(crate::workflow_events::due_occasions(&db, now)?);
        for (workflow_id, occasion) in occasions {
            match claim(&db, &workflow_id, &occasion, false, now)? {
                ClaimOutcome::Claimed(run) => {
                    changed_runs.push(run.run.id.clone());
                    claimed.push(run);
                }
                ClaimOutcome::Overlap { skipped: Some(skipped), .. } => changed_runs.push(skipped.id),
                ClaimOutcome::Overlap { skipped: None, .. } | ClaimOutcome::Existing(_) => {}
                ClaimOutcome::Refused(reason) => {
                    eprintln!("[bridge] workflow {workflow_id} slot not claimed: {reason}");
                }
            }
        }
        changed_workflows
    };
    if !claimed.is_empty() {
        apply_quota(&mut claimed);
    }
    for workflow_id in changed_workflows {
        core.events.publish(CoreEvent::WorkflowsChanged { workflow_id });
    }
    publish_runs(core, &changed_runs);
    Ok(claimed)
}

fn set_batch_quota(
    core: &BridgeCore,
    batch: &mut [ClaimedRun],
    windows: impl FnOnce(&[String]) -> Result<Vec<(String, Vec<wire::UsageQuotaWindow>)>, BridgeError>,
) {
    // Claims already committed. A corrupt revision must not strand other runs.
    let (reserve, providers) = {
        let db = core.db.lock().unwrap();
        let reserve = read_settings(&db).ok().map(|stored| stored.settings.quota_reserve_percent);
        let providers = batch.iter().map(|claimed| {
            db
                .prepare(
                    "SELECT DISTINCT json_extract(step.value,'$.harness')
                     FROM workflow_revisions, json_each(workflow_revisions.definition,'$.steps') AS step
                     WHERE workflow_revisions.id=?1",
                )
                .and_then(|mut statement| {
                    statement.query_map(params![claimed.run.revision_id], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()
                })
                .ok()
                .filter(|harnesses| !harnesses.is_empty())
        }).collect::<Vec<_>>();
        (reserve, providers)
    };
    // Share one read across the batch without holding the writer lock.
    let mut ids: Vec<_> = providers.iter().flatten().flatten().cloned().collect();
    ids.sort_unstable();
    ids.dedup();
    let entries = windows(&ids).unwrap_or_default();
    for (claimed, harnesses) in batch.iter_mut().zip(providers) {
        claimed.quota_verdict = Some(match (reserve, harnesses) {
            (Some(reserve), Some(harnesses)) => crate::workflow_run::quota_for_providers(&entries, &harnesses, reserve),
            _ => crate::workflow_run::QuotaVerdict::Proceed { unknown: true },
        });
    }
}

/// Hand a claimed run to the runner on its own thread.
pub fn dispatch(core: Arc<BridgeCore>, claimed: ClaimedRun) {
    std::thread::Builder::new()
        .name(format!("workflow-run-{}", claimed.run.id))
        .spawn(move || run_claimed(&core, claimed))
        .expect("spawn workflow run thread");
}

/// What a claimed run does.
fn run_claimed(core: &Arc<BridgeCore>, claimed: ClaimedRun) {
    crate::workflow_run::execute(core, claimed);
}

/// Settle what a previous owner left running ([`settle_interrupted`]) and
/// announce it. Called once, before the first tick.
pub fn settle_after_boot(core: &Arc<BridgeCore>, now: DateTime<Utc>) -> Result<Vec<String>, BridgeError> {
    let settled = settle_interrupted(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), now)?;
    publish_runs(core, &settled);
    Ok(settled)
}

/// Start the loop on its own thread. Both hosts call this at boot.
pub fn start_workflow_maintenance(core: Arc<BridgeCore>) {
    std::thread::Builder::new()
        .name("workflow-maintenance".into())
        .spawn(move || {
            if let Err(error) = settle_after_boot(&core, Utc::now()) {
                eprintln!("[bridge] workflow boot settlement failed: {error}");
            }
            // The first workflow save or list should not wait for `mcp list`.
            let any = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
                .query_row("SELECT EXISTS(SELECT 1 FROM workflows)", [], |row| row.get::<_, bool>(0))
                .unwrap_or(false);
            if any {
                crate::marketplace::warm_connectors();
            }
            maintenance_loop(core)
        })
        .expect("spawn workflow maintenance thread");
}

fn maintenance_loop(core: Arc<BridgeCore>) {
    while maintenance_pass(&core, Utc::now()) {
        std::thread::sleep(StdDuration::from_secs(TICK_SECONDS));
    }
}

/// One pass of the loop. False once the core is retired: the directory's
/// next owner settles and claims these runs, and two owners must never
/// lease the same occasion.
fn maintenance_pass(core: &Arc<BridgeCore>, now: DateTime<Utc>) -> bool {
    if core.is_retired() {
        return false;
    }
    // `gh` runs with the store unlocked; what it finds is claimed by the tick.
    // Gmail, Linear and Notion reads run on their own threads.
    crate::workflow_ingress::poll_due(core, now);
    if let Err(error) = crate::workflow_events::poll_github(core, &crate::workflow_events::SystemGh, now) {
        eprintln!("[bridge] workflow GitHub events failed: {error}");
    }
    match tick(core, now) {
        Ok(claimed) => {
            for run in claimed {
                dispatch(core.clone(), run);
            }
        }
        Err(error) => eprintln!("[bridge] workflow maintenance failed: {error}"),
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflows::test_support;

    fn at(text: &str) -> DateTime<Utc> {
        parse_instant(text).unwrap()
    }

    fn db() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let connection = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        (dir, connection)
    }

    /// A workflow approved at a fixed instant, so slot counting is deterministic.
    fn approved(db: &Connection, dir: &std::path::Path, approved_at: &str, cron: &str) -> wire::Workflow {
        let mut definition = test_support::definition();
        definition.trigger = wire::WorkflowTrigger::Schedule { cron: cron.into(), timezone: "UTC".into() };
        let workflow = test_support::save_approved(db, dir, &definition);
        db.execute("UPDATE workflow_approvals SET approved_at=?2 WHERE revision_id=?1", params![workflow.revision_id, approved_at]).unwrap();
        db.execute("UPDATE workflows SET updated_at=?2 WHERE id=?1", params![workflow.id, approved_at]).unwrap();
        workflows::require(db, &workflow.id).unwrap()
    }

    fn claimed(outcome: ClaimOutcome) -> ClaimedRun {
        match outcome {
            ClaimOutcome::Claimed(run) => run,
            other => panic!("expected a claim, got {other:?}"),
        }
    }

    #[test]
    fn the_same_occasion_fired_twice_yields_one_run() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
        let now = at("2026-10-29T10:00:00Z");
        let occasion = Occasion::manual(&workflow.id, "r1");
        let first = claimed(claim(&db, &workflow.id, &occasion, false, now).unwrap());
        assert_eq!(first.run.status, wire::WorkflowRunStatus::Queued);
        match claim(&db, &workflow.id, &occasion, false, now).unwrap() {
            ClaimOutcome::Existing(run) => assert_eq!(run.id, first.run.id),
            other => panic!("{other:?}"),
        }
        let count: i64 = db.query_row("SELECT COUNT(*) FROM workflow_runs", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn a_claim_during_an_active_run_is_skipped_or_returned() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
        let now = at("2026-10-29T09:00:30Z");
        let active = claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r1"), false, now).unwrap());

        match claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r2"), false, now).unwrap() {
            ClaimOutcome::Overlap { active: returned, skipped: None } => assert_eq!(returned.id, active.run.id),
            other => panic!("{other:?}"),
        }
        let slot = Occasion::slot(&workflow.id, at("2026-10-29T09:00:00Z"), wire::WorkflowTriggerKind::Schedule, 0);
        match claim(&db, &workflow.id, &slot, false, now).unwrap() {
            ClaimOutcome::Overlap { skipped: Some(skipped), .. } => {
                assert_eq!(skipped.status, wire::WorkflowRunStatus::Skipped);
                assert_eq!(skipped.failure_code.as_deref(), Some("overlap"));
            }
            other => panic!("{other:?}"),
        }
        // The skipped slot is its occasion's run: it is not skipped twice.
        assert!(matches!(claim(&db, &workflow.id, &slot, false, now).unwrap(), ClaimOutcome::Existing(_)));
    }

    #[test]
    fn the_database_refuses_a_second_active_run() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
        claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r1"), false, at("2026-10-29T10:00:00Z")).unwrap());
        let inserted = db.execute(
            "INSERT INTO workflow_runs(id,workflow_id,revision_id,trigger_kind,occasion,idempotency_key,status,created_at)
             VALUES('x',?1,?2,'manual','k','k','running','now')",
            params![workflow.id, workflow.revision_id],
        );
        assert!(inserted.is_err(), "the partial unique index forbids it");
    }

    #[test]
    fn an_expired_lease_is_reclaimed_and_the_stale_worker_cannot_commit() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
        let start = at("2026-10-29T10:00:00Z");
        let run = claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r1"), false, start).unwrap());

        assert!(reclaim_expired(&db, start + Duration::minutes(14)).unwrap().is_empty());
        let later = start + Duration::minutes(LEASE_MINUTES + 1);
        assert_eq!(reclaim_expired(&db, later).unwrap(), vec![run.run.id.clone()]);
        let reclaimed = require_run(&db, &run.run.id).unwrap();
        assert_eq!(reclaimed.status, wire::WorkflowRunStatus::Failed);
        assert_eq!(reclaimed.failure_code.as_deref(), Some("lease_expired"));

        assert!(!heartbeat(&db, &run.run.id, &run.lease_owner, later).unwrap());
        assert!(!finish(&db, &run.run.id, &run.lease_owner, wire::WorkflowRunStatus::Succeeded, &Outcome::default(), later).unwrap());
        assert_eq!(require_run(&db, &run.run.id).unwrap().status, wire::WorkflowRunStatus::Failed);
    }

    #[test]
    fn heartbeat_and_finish_require_the_live_lease() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
        let start = at("2026-10-29T10:00:00Z");
        let run = claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r1"), false, start).unwrap());
        assert!(!heartbeat(&db, &run.run.id, "someone-else", start).unwrap());
        assert!(heartbeat(&db, &run.run.id, &run.lease_owner, start + Duration::minutes(10)).unwrap());
        // The heartbeat moved the expiry, so a reclaim at the old expiry leaves it alone.
        assert!(reclaim_expired(&db, start + Duration::minutes(LEASE_MINUTES + 1)).unwrap().is_empty());
        assert!(transition(&db, &run.run.id, &run.lease_owner, wire::WorkflowRunStatus::Running, Some("s1"), start + Duration::minutes(11)).unwrap());
        let running = require_run(&db, &run.run.id).unwrap();
        assert_eq!(running.session_id.as_deref(), Some("s1"));
        assert!(running.started_at.is_some());
        let outcome = Outcome { summary: Some("done".into()), cost_microusd: Some(40_000), ..Outcome::default() };
        assert!(finish(&db, &run.run.id, &run.lease_owner, wire::WorkflowRunStatus::Succeeded, &outcome, start + Duration::minutes(12)).unwrap());
        let done = require_run(&db, &run.run.id).unwrap();
        assert_eq!(done.status, wire::WorkflowRunStatus::Succeeded);
        assert_eq!(done.cost_microusd, Some(40_000));
        assert!(finish(&db, &run.run.id, &run.lease_owner, wire::WorkflowRunStatus::Failed, &outcome, start + Duration::minutes(13)).is_ok_and(|written| !written));
    }

    #[test]
    fn cancel_settles_a_queued_run_and_clears_its_lease() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
        let now = at("2026-10-29T10:00:00Z");
        let run = claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r1"), false, now).unwrap());
        let cancelled = cancel(&db, &run.run.id, now).unwrap();
        assert_eq!(cancelled.status, wire::WorkflowRunStatus::Cancelled);
        assert!(!heartbeat(&db, &run.run.id, &run.lease_owner, now).unwrap(), "the holder learns on its next heartbeat");
        assert!(cancel(&db, &run.run.id, now).unwrap_err().to_string().contains("already finished"));
        // With nothing active, the next Run now claims again.
        claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r2"), false, now).unwrap());
    }

    #[test]
    fn three_missed_slots_yield_one_catch_up_with_missed_slots_three() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-27T00:00:00Z", "0 9 * * *");
        // Asleep from the 27th to the 29th at noon: slots on the 27th, 28th and 29th.
        let now = at("2026-10-29T12:00:00Z");
        let due = due_occasions(&db, now).unwrap();
        assert_eq!(due.len(), 1);
        let (id, occasion) = &due[0];
        assert_eq!(id, &workflow.id);
        assert_eq!(occasion.kind, wire::WorkflowTriggerKind::CatchUp);
        assert_eq!(occasion.missed_slots, 3);
        assert_eq!(occasion.scheduled_for, Some(at("2026-10-29T09:00:00Z")));
        claimed(claim(&db, id, occasion, false, now).unwrap());
        assert!(due_occasions(&db, now).unwrap().is_empty(), "the slot is not offered again");

        // An on-time slot is a schedule run, not a catch-up.
        let next = at("2026-10-30T09:02:00Z");
        let run = latest_run(&db, &workflow.id).unwrap().unwrap();
        db.execute("UPDATE workflow_runs SET status='succeeded', lease_owner=NULL, lease_expires_at=NULL WHERE id=?1", params![run.id]).unwrap();
        let due = due_occasions(&db, next).unwrap();
        assert_eq!(due[0].1.kind, wire::WorkflowTriggerKind::Schedule);
        assert_eq!(due[0].1.missed_slots, 0);
    }

    #[test]
    fn slots_before_the_anchor_are_never_caught_up() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
        // Turned off and back on at noon on the 29th: the 26th to 29th are not replayed.
        workflows::set_enabled(&db, &workflow.id, false).unwrap();
        workflows::set_enabled(&db, &workflow.id, true).unwrap();
        db.execute("UPDATE workflows SET updated_at='2026-10-29T12:00:00Z' WHERE id=?1", params![workflow.id]).unwrap();
        assert!(due_occasions(&db, at("2026-10-29T13:00:00Z")).unwrap().is_empty());

        // Unpausing is an anchor too.
        write_settings(&db, wire::WorkflowSettings { paused: true, quota_reserve_percent: 25, max_concurrent_runs: 2 }, at("2026-10-29T13:00:00Z")).unwrap();
        assert!(due_occasions(&db, at("2026-10-30T10:00:00Z")).unwrap().is_empty(), "nothing is due while paused");
        write_settings(&db, wire::WorkflowSettings { paused: false, quota_reserve_percent: 25, max_concurrent_runs: 2 }, at("2026-10-31T12:00:00Z")).unwrap();
        assert!(due_occasions(&db, at("2026-10-31T13:00:00Z")).unwrap().is_empty());
        assert_eq!(due_occasions(&db, at("2026-11-01T09:01:00Z")).unwrap().len(), 1);
    }

    #[test]
    fn paused_disabled_unapproved_and_removed_workflows_never_claim() {
        let (dir, db) = db();
        let now = at("2026-10-29T10:00:00Z");
        let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");

        write_settings(&db, wire::WorkflowSettings { paused: true, quota_reserve_percent: 25, max_concurrent_runs: 2 }, now).unwrap();
        assert!(matches!(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "a"), false, now).unwrap(), ClaimOutcome::Refused(reason) if reason.contains("paused")));
        write_settings(&db, wire::WorkflowSettings { paused: false, quota_reserve_percent: 25, max_concurrent_runs: 2 }, now).unwrap();

        workflows::set_enabled(&db, &workflow.id, false).unwrap();
        assert!(matches!(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "b"), false, now).unwrap(), ClaimOutcome::Refused(reason) if reason.contains("turned off")));
        workflows::set_enabled(&db, &workflow.id, true).unwrap();

        let mut edited = test_support::definition();
        edited.grants[0].write = wire::WorkflowWriteAccess::Ask;
        workflows::save(&db, dir.path(), Some(&workflow.id), &edited, workflows::CreatedBy::User).unwrap();
        assert!(matches!(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "c"), false, now).unwrap(), ClaimOutcome::Refused(reason) if reason.contains("approval")));
        assert!(due_occasions(&db, at("2026-11-02T09:00:30Z")).unwrap().is_empty(), "an unapproved schedule is never due");

        // A project-bound workflow whose folder is gone.
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p1','repo',?1,'now')", params![repo.to_string_lossy()]).unwrap();
        let mut bound = test_support::definition();
        bound.project_id = Some("p1".into());
        let bound = test_support::save_approved(&db, dir.path(), &bound);
        std::fs::remove_dir_all(&repo).unwrap();
        assert!(matches!(claim(&db, &bound.id, &Occasion::manual(&bound.id, "d"), false, now).unwrap(), ClaimOutcome::Refused(reason) if reason.contains("project is gone")));
    }

    #[test]
    fn a_manual_dry_run_may_run_unapproved_and_a_schedule_may_not() {
        let (dir, db) = db();
        let now = at("2026-10-29T10:00:00Z");
        let saved = workflows::save(&db, dir.path(), None, &test_support::definition(), workflows::CreatedBy::User).unwrap().workflow;
        assert!(!saved.approved);
        let dry = claimed(claim(&db, &saved.id, &Occasion::manual(&saved.id, "dry"), true, now).unwrap());
        assert!(dry.run.dry_run);
        cancel(&db, &dry.run.id, now).unwrap();
        assert!(matches!(claim(&db, &saved.id, &Occasion::manual(&saved.id, "real"), false, now).unwrap(), ClaimOutcome::Refused(_)));
        let slot = Occasion::slot(&saved.id, at("2026-10-29T09:00:00Z"), wire::WorkflowTriggerKind::Schedule, 0);
        assert!(matches!(claim(&db, &saved.id, &slot, true, now).unwrap(), ClaimOutcome::Refused(_)));
    }

    #[test]
    fn run_now_and_schedules_insert_runs_only_through_claim() {
        // The only INSERT INTO workflow_runs outside tests is in this module's claim path.
        let sources = [
            ("workflow_trigger.rs", include_str!("workflow_trigger.rs")),
            ("workflows.rs", include_str!("workflows.rs")),
            ("api.rs", include_str!("api.rs")),
        ];
        for (name, source) in sources {
            let production = source.split("#[cfg(test)]").next().unwrap();
            let inserts = production.matches("INSERT INTO workflow_runs").count();
            let expected = if name == "workflow_trigger.rs" { 2 } else { 0 };
            assert_eq!(inserts, expected, "{name}");
        }
    }

    #[test]
    fn native_automations_are_never_dispatched() {
        // The engine reads only the workflows tables; the native catalog module
        // is never named by it.
        let production = include_str!("workflow_trigger.rs").split("#[cfg(test)]").next().unwrap();
        assert!(!production.contains("automations::"));
        assert!(!production.contains("scheduled_tasks"));
    }

    #[test]
    fn unread_state_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        let run_id = {
            let db = crate::store::open(&path).unwrap();
            let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
            let run = claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r1"), false, at("2026-10-29T10:00:00Z")).unwrap());
            assert!(run.run.unread);
            assert_eq!(mark_read(&db, std::slice::from_ref(&run.run.id)).unwrap(), vec![run.run.id.clone()]);
            run.run.id
        };
        let reopened = crate::store::open(&path).unwrap();
        assert!(!require_run(&reopened, &run_id).unwrap().unread);
    }

    #[test]
    fn mark_workflow_runs_read_ignores_unknown_ids_and_publishes_once_each() {
        let (_scratch, core) = test_support::core();
        let run_id = {
            let db = core.db.lock().unwrap();
            let workflow = approved(&db, _scratch.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
            claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r1"), false, at("2026-10-29T10:00:00Z")).unwrap()).run.id
        };
        let mut events = core.events.subscribe();
        let ids = vec![run_id.clone(), "nope".to_owned(), run_id.clone()];
        crate::api::mark_workflow_runs_read(&core, &wire::MarkWorkflowRunsReadParams { run_ids: ids.clone() }).unwrap();
        crate::api::mark_workflow_runs_read(&core, &wire::MarkWorkflowRunsReadParams { run_ids: ids }).unwrap();
        let mut published = 0;
        while let Ok(event) = events.try_recv() {
            if let CoreEvent::WorkflowRunChanged { run } = event {
                assert_eq!(run.id, run_id);
                assert!(!run.unread);
                published += 1;
            }
        }
        assert_eq!(published, 1, "the first call changes it once; repeats and unknown ids publish nothing");
    }

    #[test]
    fn settings_round_trip_and_refuse_out_of_range_reserve() {
        let (_dir, db) = db();
        let now = at("2026-10-29T10:00:00Z");
        let fresh = read_settings(&db).unwrap();
        assert!(!fresh.configured);
        assert_eq!(fresh.settings.quota_reserve_percent, DEFAULT_QUOTA_RESERVE_PERCENT);
        let written = write_settings(&db, wire::WorkflowSettings { paused: true, quota_reserve_percent: 40, max_concurrent_runs: 2 }, now).unwrap();
        assert!(written.configured);
        assert_eq!(written.settings, wire::WorkflowSettings { paused: true, quota_reserve_percent: 40, max_concurrent_runs: 2 });
        for bad in [-1, 91] {
            assert!(write_settings(&db, wire::WorkflowSettings { paused: false, quota_reserve_percent: bad, max_concurrent_runs: 2 }, now).is_err());
        }
    }

    /// Record a hand-off the way `workflow_handoff::hand_off` does, without
    /// writing a native task file: these tests are about what Bridge stops
    /// doing once the row is there.
    fn hand_off(db: &Connection, workflow: &wire::Workflow) {
        db.execute(
            "INSERT INTO workflow_handoffs(workflow_id,provider,revision_id,native_task_id,cron,timezone,created_at,updated_at)
             VALUES(?1,'claude',?2,'task-1','0 9 * * *','UTC',?3,?3)",
            params![workflow.id, workflow.revision_id, "2026-10-27T00:00:00Z"],
        )
        .unwrap();
    }

    #[test]
    fn a_handed_off_workflow_is_never_due_and_has_no_next_run() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-27T00:00:00Z", "0 9 * * *");
        let now = at("2026-10-29T12:00:00Z");
        assert_eq!(due_occasions(&db, now).unwrap().len(), 1);
        assert!(next_run_at(&db, &workflow, now).unwrap().is_some());

        hand_off(&db, &workflow);
        assert!(due_occasions(&db, now).unwrap().is_empty(), "Claude Code runs it now");
        assert!(next_run_at(&db, &workflow, now).unwrap().is_none());
    }

    #[test]
    fn a_handed_off_workflow_refuses_a_slot_and_still_runs_now() {
        let (dir, db) = db();
        let workflow = approved(&db, dir.path(), "2026-10-27T00:00:00Z", "0 9 * * *");
        hand_off(&db, &workflow);
        let now = at("2026-10-29T09:00:20Z");

        let slot = Occasion::slot(&workflow.id, at("2026-10-29T09:00:00Z"), wire::WorkflowTriggerKind::Schedule, 0);
        match claim(&db, &workflow.id, &slot, false, now).unwrap() {
            ClaimOutcome::Refused(reason) => assert!(reason.contains("handed to Claude Code"), "{reason}"),
            other => panic!("{other:?}"),
        }
        let catch_up = Occasion::slot(&workflow.id, at("2026-10-28T09:00:00Z"), wire::WorkflowTriggerKind::CatchUp, 1);
        assert!(matches!(claim(&db, &workflow.id, &catch_up, false, now).unwrap(), ClaimOutcome::Refused(_)));
        let runs: i64 = db.query_row("SELECT COUNT(*) FROM workflow_runs", [], |row| row.get(0)).unwrap();
        assert_eq!(runs, 0, "a refused slot is not even recorded as skipped");

        // Run now means this Mac, now.
        claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "r1"), false, now).unwrap());
    }

    #[test]
    fn a_tick_claims_nothing_for_a_handed_off_workflow_and_catches_up_nothing_after() {
        let (scratch, core) = test_support::core();
        let home = tempfile::tempdir().unwrap();
        let workflow = {
            let db = core.db.lock().unwrap();
            let mut definition = test_support::definition();
            definition.trigger = wire::WorkflowTrigger::Schedule { cron: "0 9 * * *".into(), timezone: "UTC".into() };
            definition.grants.clear();
            let workflow = test_support::save_approved(&db, scratch.path(), &definition);
            db.execute("UPDATE workflow_approvals SET approved_at=?2 WHERE revision_id=?1", params![workflow.revision_id, "2026-10-27T00:00:00Z"]).unwrap();
            db.execute("UPDATE workflows SET updated_at=?2 WHERE id=?1", params![workflow.id, "2026-10-27T00:00:00Z"]).unwrap();
            crate::workflow_handoff::hand_off(&db, home.path(), &workflow.id, "UTC", at("2026-10-27T00:00:00Z")).unwrap();
            workflow
        };
        assert!(tick(&core, at("2026-10-29T12:00:00Z")).unwrap().is_empty());

        // Taking it back removes the native task and moves the anchor, so the
        // slots Claude Code already ran are not run a second time here.
        let back = at("2026-10-29T13:00:00Z");
        {
            let db = core.db.lock().unwrap();
            assert!(crate::workflow_handoff::take_back(&db, home.path(), &workflow.id, back).unwrap());
        }
        assert!(tick(&core, back).unwrap().is_empty(), "no catch-up for the handed-off stretch");
        // The next slot is Bridge's again.
        assert_eq!(tick(&core, at("2026-10-30T09:00:10Z")).unwrap().len(), 1);
    }

    #[test]
    fn tick_claims_due_slots_and_unparks_waiting_runs() {
        let (_scratch, core) = test_support::core();
        let workflow = {
            let db = core.db.lock().unwrap();
            approved(&db, _scratch.path(), "2026-10-26T00:00:00Z", "0 9 * * *")
        };
        let mut events = core.events.subscribe();
        let claimed = tick(&core, at("2026-10-29T09:00:20Z")).unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].run.workflow_id, workflow.id);
        let mut statuses = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let CoreEvent::WorkflowRunChanged { run } = event {
                statuses.push(run.status);
            }
        }
        assert_eq!(statuses, vec![wire::WorkflowRunStatus::Queued]);

        // Parked for quota: no lease, still active, and the next tick hands it back.
        let db = core.db.lock().unwrap();
        assert!(park(&db, &claimed[0].run.id, &claimed[0].lease_owner).unwrap());
        let parked = require_run(&db, &claimed[0].run.id).unwrap();
        assert_eq!(parked.status, wire::WorkflowRunStatus::WaitingQuota);
        assert!(reclaim_expired(&db, at("2026-10-30T09:00:00Z")).unwrap().is_empty(), "a parked run holds no lease to expire");
        let back = unpark_waiting(&db, at("2026-10-29T09:01:00Z")).unwrap();
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].run.status, wire::WorkflowRunStatus::WaitingQuota);
        assert!(heartbeat(&db, &back[0].run.id, &back[0].lease_owner, at("2026-10-29T09:02:00Z")).unwrap());
    }

    fn quota_windows(used: f64) -> Vec<(String, Vec<wire::UsageQuotaWindow>)> {
        let window = serde_json::from_value(serde_json::json!({
            "id":"session", "label":"Session", "resetsAt":null, "windowMinutes":null,
            "usedPercent":{"value":used,"source":null,"status":"current"}
        })).unwrap();
        vec![("claude".into(), vec![window])]
    }

    #[test]
    fn quota_recheck_waits_even_when_history_is_unreadable() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let mut run = manual_run(&core, dir.path(), "waiting", now);
        run.quota_verdict = Some(crate::workflow_run::QuotaVerdict::Wait);
        crate::workflow_run::execute(&core, run);
        let cached = crate::usage_overview::CachedProvider {
            usage: Some(crate::provider_usage::AccountUsage {
                observed_at: now.timestamp(),
                windows: quota_windows(99.0).remove(0).1,
                ..Default::default()
            }),
            error: None,
        };
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT OR REPLACE INTO configuration_entries(kind,id,payload,created_at,updated_at)
                 VALUES('usage_overview','claude',?1,'now','now')",
                [serde_json::to_string(&cached).unwrap()],
            ).unwrap();
            db.execute("DROP TABLE usage_ledger", []).unwrap();
        }
        let runs = tick(&core, now).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].quota_verdict, Some(crate::workflow_run::QuotaVerdict::Wait));
    }

    fn manual_run(core: &Arc<BridgeCore>, dir: &std::path::Path, name: &str, now: DateTime<Utc>) -> ClaimedRun {
        let mut definition = test_support::definition();
        definition.name = name.into();
        definition.trigger = wire::WorkflowTrigger::Manual;
        let db = core.db.lock().unwrap();
        let workflow = test_support::save_approved(&db, dir, &definition);
        claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "test"), false, now).unwrap())
    }

    #[test]
    fn three_blocked_quota_ticks_publish_only_real_status_changes() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let mut first = manual_run(&core, dir.path(), "waiting", now);
        let run_id = first.run.id.clone();
        let mut events = core.events.subscribe();
        first.quota_verdict = Some(crate::workflow_run::QuotaVerdict::Wait);
        crate::workflow_run::execute(&core, first);
        let high = quota_windows(90.0);
        let reads = std::cell::Cell::new(0);
        for tick_number in 1..=3 {
            let runs = tick_with_quota(&core, now + Duration::seconds(tick_number * 30), |batch| {
                reads.set(reads.get() + 1);
                set_batch_quota(&core, batch, |_| Ok(high.clone()))
            }).unwrap();
            assert_eq!(runs.len(), 1);
            assert_eq!(runs[0].run.status, wire::WorkflowRunStatus::WaitingQuota);
            assert_eq!(runs[0].quota_verdict, Some(crate::workflow_run::QuotaVerdict::Wait));
            for run in runs {
                crate::workflow_run::execute(&core, run);
            }
            let db = core.db.lock().unwrap();
            let lease: Option<String> = db.query_row("SELECT lease_owner FROM workflow_runs WHERE id=?1", params![run_id], |row| row.get(0)).unwrap();
            assert!(lease.is_none(), "a blocked recheck releases its lease");
        }
        assert_eq!(reads.get(), 3);
        let low = quota_windows(20.0);
        let mut runs = tick_with_quota(&core, now + Duration::seconds(120), |batch| set_batch_quota(&core, batch, |_| Ok(low))).unwrap();
        assert_eq!(runs.len(), 1);
        let ready = runs.pop().unwrap();
        assert_eq!(ready.quota_verdict, Some(crate::workflow_run::QuotaVerdict::Proceed { unknown: false }));
        assert!(transition(&core.db.lock().unwrap(), &run_id, &ready.lease_owner, wire::WorkflowRunStatus::Running, None, now + Duration::seconds(120)).unwrap());
        publish_runs(&core, std::slice::from_ref(&run_id));
        let mut statuses = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let CoreEvent::WorkflowRunChanged { run } = event {
                assert_eq!(run.id, run_id);
                statuses.push(run.status);
            }
        }
        assert_eq!(statuses, vec![wire::WorkflowRunStatus::WaitingQuota, wire::WorkflowRunStatus::Running]);
    }

    #[test]
    fn one_provider_snapshot_serves_a_batch_and_idle_ticks_do_not_read_it() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        for name in ["one", "two"] {
            let mut run = manual_run(&core, dir.path(), name, now);
            run.quota_verdict = Some(crate::workflow_run::QuotaVerdict::Wait);
            crate::workflow_run::execute(&core, run);
        }
        let high = quota_windows(90.0);
        let reads = std::cell::Cell::new(0);
        let runs = tick_with_quota(&core, now, |batch| {
            set_batch_quota(&core, batch, |ids| {
                assert_eq!(ids, &["claude"]);
                reads.set(reads.get() + 1);
                Ok(high)
            })
        }).unwrap();
        assert_eq!(runs.len(), 2);
        assert_eq!(reads.get(), 1);
        assert!(runs.iter().all(|run| run.quota_verdict == Some(crate::workflow_run::QuotaVerdict::Wait)));
        assert!(tick_with_quota(&core, now, |_| panic!("held runs are not another batch")).unwrap().is_empty());
    }

    #[test]
    fn disabled_or_project_removed_workflows_cancel_parked_occasions_and_publish_once() {
        for removed_project in [false, true] {
            let (dir, core) = test_support::core();
            let now = Utc::now();
            let project = dir.path().join("project");
            std::fs::create_dir(&project).unwrap();
            let first = {
                let db = core.db.lock().unwrap();
                let mut definition = test_support::definition();
                definition.trigger = wire::WorkflowTrigger::Manual;
                if removed_project {
                    db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','project',?1,'now')", params![project.to_string_lossy()]).unwrap();
                    definition.project_id = Some("p".into());
                }
                let workflow = test_support::save_approved(&db, dir.path(), &definition);
                let run = claimed(claim(&db, &workflow.id, &Occasion::manual(&workflow.id, "old"), false, now).unwrap());
                park(&db, &run.run.id, &run.lease_owner).unwrap();
                run
            };
            let mut events = core.events.subscribe();
            if removed_project {
                // Saving exported `.bridge/workflows/` into the folder, so it is not empty.
                std::fs::remove_dir_all(&project).unwrap();
                crate::api::list_workflows(&core).unwrap();
            } else {
                crate::api::set_workflow_enabled(&core, &wire::SetWorkflowEnabledParams { workflow_id: first.run.workflow_id.clone(), enabled: false }).unwrap();
            }
            {
                let db = core.db.lock().unwrap();
                let ended = require_run(&db, &first.run.id).unwrap();
                assert_eq!(ended.status, wire::WorkflowRunStatus::Cancelled);
                assert_eq!(ended.failure_code.as_deref(), Some(if removed_project { "project_removed" } else { "workflow_disabled" }));
                assert!(ended.summary.is_some());
                assert!(active_run(&db, &first.run.workflow_id).unwrap().is_none());
                assert!(!park(&db, &first.run.id, &first.lease_owner).unwrap());
            }
            if removed_project { std::fs::create_dir(&project).unwrap(); }
            crate::api::set_workflow_enabled(&core, &wire::SetWorkflowEnabledParams { workflow_id: first.run.workflow_id.clone(), enabled: true }).unwrap();
            let db = core.db.lock().unwrap();
            assert!(unpark_waiting(&db, now + Duration::days(30)).unwrap().is_empty(), "the old occasion never revives");
            assert!(matches!(claim(&db, &first.run.workflow_id, &Occasion::manual(&first.run.workflow_id, "new"), false, now).unwrap(), ClaimOutcome::Claimed(_)), "a fresh occasion has a free slot");
            let mut cancellations = 0;
            while let Ok(event) = events.try_recv() {
                if let CoreEvent::WorkflowRunChanged { run } = event {
                    assert_eq!(run.status, wire::WorkflowRunStatus::Cancelled);
                    cancellations += 1;
                }
            }
            assert_eq!(cancellations, 1);
        }
    }

    #[test]
    fn quota_metadata_errors_after_claim_do_not_orphan_the_batch_or_hide_events() {
        for failure in ["revision", "settings", "snapshot"] {
            let (dir, core) = test_support::core();
            let now = Utc::now();
            let first = {
                let db = core.db.lock().unwrap();
                let first = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
                approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
                write_settings(&db, default_settings(), now).unwrap();
                first
            };
            let high = quota_windows(99.0);
            let mut events = core.events.subscribe();
            let runs = tick_with_quota(&core, now, |batch| {
                let db = core.db.lock().unwrap();
                match failure {
                    "revision" => { db.execute("UPDATE workflow_revisions SET definition='{\"steps\":[{\"harness\":null}]}' WHERE id=?1", [&first.revision_id]).unwrap(); }
                    "settings" => { db.execute("UPDATE configuration_entries SET payload='{}' WHERE kind='workflows' AND id='settings'", []).unwrap(); }
                    "snapshot" => (),
                    _ => unreachable!(),
                }
                drop(db);
                set_batch_quota(&core, batch, |_| {
                    if failure == "snapshot" {
                        Err(BridgeError::Invalid("unavailable snapshot".into()))
                    } else {
                        Ok(high)
                    }
                });
            }).unwrap();
            assert_eq!(runs.len(), 2, "every committed claim reaches dispatch");
            for run in &runs {
                let expected = if failure == "revision" && run.run.revision_id != first.revision_id {
                    crate::workflow_run::QuotaVerdict::Wait
                } else { crate::workflow_run::QuotaVerdict::Proceed { unknown: true } };
                assert_eq!(run.quota_verdict, Some(expected), "{failure}");
            }
            let mut published = Vec::new();
            while let Ok(event) = events.try_recv() {
                if let CoreEvent::WorkflowRunChanged { run } = event { published.push(run.id); }
            }
            assert_eq!(published.len(), 2, "claim notifications are still published");
            assert!(runs.iter().all(|run| published.contains(&run.run.id)));
            if failure == "revision" {
                for run in runs { crate::workflow_run::execute(&core, run); }
                let db = core.db.lock().unwrap();
                let all = list_runs(&db, None, false, 10).unwrap();
                assert_eq!(all.iter().find(|run| run.workflow_id == first.id).unwrap().failure_code.as_deref(), Some("runner_error"));
                assert_eq!(all.iter().filter(|run| run.status == wire::WorkflowRunStatus::WaitingQuota).count(), 1, "the healthy run still parks normally");
            }
        }
    }

    #[test]
    fn a_restarted_owner_settles_what_the_last_one_left_leased() {
        use wire::WorkflowRunStatus as S;
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let [queued, running, asking, parked, rechecking, finished] =
            ["queued", "running", "asking", "parked", "rechecking", "finished"].map(|name| manual_run(&core, dir.path(), name, now));
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('s-run',NULL,'claude','Workflow','working','reported','workflow',0)", []).unwrap();
            assert!(transition(&db, &running.run.id, &running.lease_owner, S::Running, Some("s-run"), now).unwrap());
            db.execute("INSERT INTO usage_ledger(workspace_id,session_id,input_tokens,output_tokens,cost_microusd,source,created_at) VALUES('s-run','s-run',100,20,30,'reported','now')", []).unwrap();
            assert!(transition(&db, &asking.run.id, &asking.lease_owner, S::WaitingApproval, None, now).unwrap());
            assert!(park(&db, &parked.run.id, &parked.lease_owner).unwrap());
            assert!(park(&db, &rechecking.run.id, &rechecking.lease_owner).unwrap());
            // The old owner was mid-recheck: a waiting run holding a lease.
            db.execute("UPDATE workflow_runs SET lease_owner='old-owner', lease_expires_at=?2 WHERE id=?1",
                params![rechecking.run.id, stamp(now + Duration::minutes(10))]).unwrap();
            assert!(finish(&db, &finished.run.id, &finished.lease_owner, S::Succeeded, &Outcome::default(), now).unwrap());
        }
        let mut events = core.events.subscribe();
        let mut settled = settle_after_boot(&core, now + Duration::seconds(5)).unwrap();
        settled.sort();
        let mut expected = vec![queued.run.id.clone(), running.run.id.clone(), asking.run.id.clone()];
        expected.sort();
        assert_eq!(settled, expected, "every leased working run, without waiting out its lease");

        let db = core.db.lock().unwrap();
        for id in &expected {
            let run = require_run(&db, id).unwrap();
            assert_eq!(run.status, S::Failed);
            assert_eq!(run.failure_code.as_deref(), Some(INTERRUPTED));
            assert!(run.finished_at.is_some() && run.unread);
        }
        let ran = require_run(&db, &running.run.id).unwrap();
        assert_eq!((ran.tokens, ran.cost_microusd), (Some(120), Some(30)), "recorded usage is kept");
        for waiting in [&parked, &rechecking] {
            let run = require_run(&db, &waiting.run.id).unwrap();
            assert_eq!(run.status, S::WaitingQuota, "a quota wait is not a failure");
            let lease: Option<String> = db.query_row("SELECT lease_owner FROM workflow_runs WHERE id=?1", params![waiting.run.id], |row| row.get(0)).unwrap();
            assert!(lease.is_none(), "a stale recheck lease is released so the next tick can recheck");
        }
        assert_eq!(require_run(&db, &finished.run.id).unwrap().status, S::Succeeded);
        assert!(settle_interrupted(&db, now + Duration::seconds(6)).unwrap().is_empty(), "settling twice changes nothing");
        assert!(matches!(
            claim(&db, &running.run.workflow_id, &Occasion::manual(&running.run.workflow_id, "after-restart"), false, now).unwrap(),
            ClaimOutcome::Claimed(_)
        ), "Run now works at once");
        drop(db);
        let mut published = 0;
        while let Ok(event) = events.try_recv() {
            if let CoreEvent::WorkflowRunChanged { run } = event {
                assert_eq!(run.status, S::Failed);
                published += 1;
            }
        }
        assert_eq!(published, 3);
    }

    #[test]
    fn a_retired_core_never_claims_a_due_slot() {
        let (dir, core) = test_support::core();
        let at_slot = at("2026-10-29T09:00:20Z");
        let workflow = {
            let db = core.db.lock().unwrap();
            let workflow = approved(&db, dir.path(), "2026-10-26T00:00:00Z", "0 9 * * *");
            assert_eq!(due_occasions(&db, at_slot).unwrap().len(), 1, "a slot is due, so a live pass would claim it");
            workflow
        };
        core.retire();
        assert!(!maintenance_pass(&core, at_slot), "a retired core's loop ends");
        assert!(list_runs(&core.db.lock().unwrap(), Some(&workflow.id), false, 10).unwrap().is_empty(), "the next owner claims it, not this core");
    }

    fn cap(db: &Connection, runs: i64) {
        write_settings(db, wire::WorkflowSettings { paused: false, quota_reserve_percent: 25, max_concurrent_runs: runs }, Utc::now()).unwrap();
    }

    fn lease_of(db: &Connection, run_id: &str) -> Option<String> {
        db.query_row("SELECT lease_owner FROM workflow_runs WHERE id=?1", params![run_id], |row| row.get(0)).unwrap()
    }

    #[test]
    fn the_queue_holds_the_cap_and_starts_the_oldest_waiting_run_first() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let [first, second, third] = ["one", "two", "three"].map(|name| manual_run(&core, dir.path(), name, now));
        let db = core.db.lock().unwrap();
        cap(&db, 1);
        assert_eq!(reserve_slot(&db, &first.run.id, &first.lease_owner, now).unwrap(), Slot::Reserved);
        assert_eq!(reserve_slot(&db, &second.run.id, &second.lease_owner, now).unwrap(), Slot::Queued);
        assert_eq!(reserve_slot(&db, &third.run.id, &third.lease_owner, now).unwrap(), Slot::Queued);
        assert_eq!(running_count(&db).unwrap(), 1);
        for waiting in [&second, &third] {
            let run = require_run(&db, &waiting.run.id).unwrap();
            assert_eq!(run.status, wire::WorkflowRunStatus::Queued);
            assert!(lease_of(&db, &waiting.run.id).is_none(), "a run waiting in line holds no lease");
        }
        assert!(reclaim_expired(&db, now + Duration::hours(1)).unwrap() == vec![first.run.id.clone()], "only the running run's lease can expire");
        assert!(unpark_queued(&db, now).unwrap().iter().map(|run| run.run.id.clone()).eq([second.run.id.clone()]), "one free slot, the oldest waiting run");
        assert!(unpark_queued(&db, now).unwrap().is_empty(), "a run on its way to a slot counts against the free slots");
        assert_eq!(queue_positions(&db).unwrap(), vec![second.run.id.clone(), third.run.id.clone()]);
        assert_eq!(reserve_slot(&db, &first.run.id, &first.lease_owner, now).unwrap(), Slot::Lost, "a reclaimed run has no lease to reserve with");
    }

    #[test]
    fn a_run_waiting_for_an_approval_keeps_its_slot() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let [waiting, other] = ["waiting", "other"].map(|name| manual_run(&core, dir.path(), name, now));
        let db = core.db.lock().unwrap();
        cap(&db, 1);
        assert_eq!(reserve_slot(&db, &waiting.run.id, &waiting.lease_owner, now).unwrap(), Slot::Reserved);
        assert!(transition(&db, &waiting.run.id, &waiting.lease_owner, wire::WorkflowRunStatus::WaitingApproval, None, now).unwrap());
        assert_eq!(reserve_slot(&db, &other.run.id, &other.lease_owner, now).unwrap(), Slot::Queued, "the waiting run still holds the only slot");
        assert!(unpark_queued(&db, now).unwrap().is_empty());
        // The approval is answered: the agent resumes, and still only one runs.
        assert!(transition(&db, &waiting.run.id, &waiting.lease_owner, wire::WorkflowRunStatus::Running, None, now).unwrap());
        assert_eq!(running_count(&db).unwrap(), 1);
        let running: i64 = db.query_row("SELECT COUNT(*) FROM workflow_runs WHERE status='running'", [], |row| row.get(0)).unwrap();
        assert_eq!(running, 1);
    }

    #[test]
    fn the_cap_lets_that_many_run_side_by_side() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let runs = ["a", "b", "c"].map(|name| manual_run(&core, dir.path(), name, now));
        let db = core.db.lock().unwrap();
        // No settings written: the default of two.
        let slots: Vec<Slot> = runs.iter().map(|run| reserve_slot(&db, &run.run.id, &run.lease_owner, now).unwrap()).collect();
        assert_eq!(slots, vec![Slot::Reserved, Slot::Reserved, Slot::Queued]);
        assert_eq!(running_count(&db).unwrap(), 2);
    }

    #[test]
    fn only_the_free_slots_are_filled_from_the_line() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let [running, older, newer] = ["running", "older", "newer"].map(|name| manual_run(&core, dir.path(), name, now));
        let db = core.db.lock().unwrap();
        cap(&db, 1);
        assert_eq!(reserve_slot(&db, &running.run.id, &running.lease_owner, now).unwrap(), Slot::Reserved);
        for waiting in [&older, &newer] {
            assert_eq!(reserve_slot(&db, &waiting.run.id, &waiting.lease_owner, now).unwrap(), Slot::Queued);
        }
        // One run still holds a slot: raising the cap to two frees exactly one.
        cap(&db, 2);
        let out: Vec<String> = unpark_queued(&db, now).unwrap().into_iter().map(|run| run.run.id).collect();
        assert_eq!(out, vec![older.run.id.clone()]);
    }

    #[test]
    fn a_newer_run_never_takes_a_slot_ahead_of_an_older_one_waiting() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let older = manual_run(&core, dir.path(), "older", now);
        let newer = manual_run(&core, dir.path(), "newer", now + Duration::seconds(1));
        let db = core.db.lock().unwrap();
        cap(&db, 2);
        // The older run is in line (for whatever reason) and a slot is free.
        db.execute("UPDATE workflow_runs SET lease_owner=NULL, lease_expires_at=NULL WHERE id=?1", params![older.run.id]).unwrap();
        assert_eq!(reserve_slot(&db, &newer.run.id, &newer.lease_owner, now).unwrap(), Slot::Queued);
        let back = unpark_queued(&db, now).unwrap();
        assert_eq!(back[0].run.id, older.run.id, "the older run is first out of the line");
        assert_eq!(reserve_slot(&db, &older.run.id, &back[0].lease_owner, now).unwrap(), Slot::Reserved);
    }

    #[test]
    fn turning_a_workflow_off_cancels_its_runs_waiting_in_line() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let running = manual_run(&core, dir.path(), "running", now);
        let waiting = manual_run(&core, dir.path(), "waiting", now);
        {
            let db = core.db.lock().unwrap();
            cap(&db, 1);
            assert_eq!(reserve_slot(&db, &running.run.id, &running.lease_owner, now).unwrap(), Slot::Reserved);
            assert_eq!(reserve_slot(&db, &waiting.run.id, &waiting.lease_owner, now).unwrap(), Slot::Queued);
        }
        crate::api::set_workflow_enabled(&core, &wire::SetWorkflowEnabledParams { workflow_id: waiting.run.workflow_id.clone(), enabled: false }).unwrap();
        let db = core.db.lock().unwrap();
        let cancelled = require_run(&db, &waiting.run.id).unwrap();
        assert_eq!(cancelled.status, wire::WorkflowRunStatus::Cancelled);
        assert_eq!(cancelled.failure_code.as_deref(), Some("workflow_disabled"));
        assert_eq!(require_run(&db, &running.run.id).unwrap().status, wire::WorkflowRunStatus::Running, "a running run of another workflow is left alone");
    }

    #[test]
    fn the_concurrency_setting_is_one_to_five() {
        let (_dir, db) = db();
        for bad in [0, 6, -1] {
            assert!(write_settings(&db, wire::WorkflowSettings { paused: false, quota_reserve_percent: 25, max_concurrent_runs: bad }, Utc::now()).is_err());
        }
        assert_eq!(read_settings(&db).unwrap().settings.max_concurrent_runs, wire::DEFAULT_MAX_CONCURRENT_RUNS);
        // A payload written before the setting existed reads the default.
        db.execute("INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('workflows','settings','{\"paused\":false,\"quotaReservePercent\":30}','t','t')", []).unwrap();
        assert_eq!(read_settings(&db).unwrap().settings.max_concurrent_runs, 2);
        assert_eq!(read_settings(&db).unwrap().settings.quota_reserve_percent, 30);
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig { cases: 64, ..proptest::prelude::ProptestConfig::default() })]

        /// Whatever order runs reserve, finish and are unparked in, no more
        /// than the cap are ever running, and a waiting run holds no lease.
        #[test]
        fn the_queue_never_exceeds_its_cap(limit in 1i64..=3, script in proptest::collection::vec((0u8..3, 0usize..5), 1..60)) {
            let (dir, core) = test_support::core();
            let now = Utc::now();
            let mut held: Vec<ClaimedRun> = (0..5).map(|index| manual_run(&core, dir.path(), &format!("w{index}"), now + Duration::seconds(index as i64))).collect();
            let db = core.db.lock().unwrap();
            cap(&db, limit);
            for (step, index) in script {
                let run = held[index].clone();
                match step {
                    0 => { let _ = reserve_slot(&db, &run.run.id, &run.lease_owner, now).unwrap(); }
                    1 => {
                        if finish(&db, &run.run.id, &run.lease_owner, wire::WorkflowRunStatus::Succeeded, &Outcome::default(), now).unwrap() {
                            let next = claimed(claim(&db, &run.run.workflow_id, &Occasion::manual(&run.run.workflow_id, &uuid::Uuid::new_v4().to_string()), false, now).unwrap());
                            held[index] = next;
                        }
                    }
                    _ => {
                        for back in unpark_queued(&db, now).unwrap() {
                            if let Some(slot) = held.iter_mut().find(|candidate| candidate.run.id == back.run.id) { *slot = back; }
                        }
                    }
                }
                proptest::prop_assert!(running_count(&db).unwrap() <= limit);
                let unleased_running: i64 = db.query_row("SELECT COUNT(*) FROM workflow_runs WHERE status='running' AND lease_owner IS NULL", [], |row| row.get(0)).unwrap();
                proptest::prop_assert_eq!(unleased_running, 0);
            }
        }
    }

    #[test]
    fn paused_rechecks_and_crashed_quota_waits_keep_lease_safety() {
        let (dir, core) = test_support::core();
        let now = Utc::now();
        let initial = manual_run(&core, dir.path(), "wait", now);
        let db = core.db.lock().unwrap();
        assert!(park(&db, &initial.run.id, &initial.lease_owner).unwrap());
        write_settings(&db, wire::WorkflowSettings { paused: true, quota_reserve_percent: 25, max_concurrent_runs: 2 }, now).unwrap();
        assert!(unpark_waiting(&db, now).unwrap().is_empty());
        write_settings(&db, default_settings(), now).unwrap();
        let runs = unpark_waiting(&db, now).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].run.status, wire::WorkflowRunStatus::WaitingQuota);
        assert!(!park(&db, &initial.run.id, &initial.lease_owner).unwrap(), "the old owner cannot clear a new lease");
        assert_eq!(reclaim_expired(&db, now + Duration::minutes(LEASE_MINUTES + 1)).unwrap(), vec![initial.run.id.clone()]);
        assert!(!finish(&db, &initial.run.id, &runs[0].lease_owner, wire::WorkflowRunStatus::Succeeded, &Outcome::default(), now + Duration::minutes(LEASE_MINUTES + 1)).unwrap());
    }
}
