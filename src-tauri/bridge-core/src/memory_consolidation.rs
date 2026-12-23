//! Consolidation: the job that keeps a scope from growing until retrieval
//! stops working, and the budget that refuses instead of evicting.
//!
//! The deterministic half is the whole point. A scope carries a budget, and a
//! write that would exceed it fails naming the budget and what is held; nothing
//! is discarded to make room. Silently dropping the oldest record is the
//! failure the ledger exists to avoid, because a user cannot then distinguish
//! "full" from "trimmed" from "never written" — so the refusal reaches whoever
//! caused it and the scope is left exactly as it was.
//!
//! The bounded half is written against a trait rather than a provider process,
//! for the reason [`crate::memory_extraction`] is: what a candidate list
//! contains, what shape an answer must have, and what the gate refuses are this
//! module's decisions, and they have to be checkable without a network. The
//! live binding ([`crate::memory_consolidation_live`]) runs the memory model
//! ([`crate::memory_model`]) in a hidden bounded session; the learning router is never
//! consulted, and a consolidation run writes no router decision.
//!
//! Three choices are worth naming, because each is where a memory system
//! usually goes wrong:
//!
//! * The vocabulary is closed and every operation names a target that already
//!   exists. A model that can only emit a typed operation against an existing
//!   row cannot smuggle an instruction into the ledger, and cannot invent a
//!   record with a status, a provenance, a scope, an interval, or an expiry the
//!   gate did not derive. [`OPERATIONS`] is the entire surface.
//! * [`OPERATION_KEEP`] exists so a candidate can be declined. A model with no
//!   way to say "leave this alone" answers with a change anyway, and the
//!   cheapest way to get churn out of a bookkeeping job is to make doing
//!   nothing an available, counted answer.
//! * A run is a nightly *dream*, not a reaction to a turn. Reflecting in the
//!   middle of a conversation reads a scope that is about to change, and pays
//!   for the privilege; once a night, while the user is away, reads it settled
//!   and pays once. A full scope and "Dream now" are the only other triggers.
//!
//! The job is bookkeeping rather than judgement, which is why it runs on the
//! memory model the user chose rather than a hardcoded one: the right choice
//! here is usually the cheapest model the user has configured.

use crate::memory_ledger;
use crate::BridgeError;
use bridge_protocol::messages::{MemoryModelSettings, MemoryRecord, ACCOUNT_MEMORY_SCOPE};
use chrono::{DateTime, Duration, NaiveDate, NaiveTime, TimeZone, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub const CONSOLIDATION_SESSION_KIND: &str = "consolidation";
pub const MODE_OFF: &str = "off";
pub const MODE_PROPOSE: &str = "propose";
pub const STATUS_COMPLETED: &str = "completed";
pub const STATUS_FAILED: &str = "failed";
pub const STATUS_CANCELLED: &str = "cancelled";

/// Rewrite several records as one. Every target is superseded by the result.
pub const OPERATION_MERGE: &str = "merge";
/// Replace one record's claim with a corrected one.
pub const OPERATION_CORRECT: &str = "correct";
/// Put an end on a record that is only true for a while.
pub const OPERATION_EXPIRE: &str = "expire";
/// Bind records that contradict each other, leaving one answering the subject.
pub const OPERATION_GROUP: &str = "group";
/// Remove a record. Opt-in: with removal off this is refused, never downgraded.
pub const OPERATION_RETIRE: &str = "retire";
/// Decline the candidate. The answer that means the scope is already right.
pub const OPERATION_KEEP: &str = "keep";
/// Approve a waiting proposal. A dream's, in Automatic mode only.
pub const OPERATION_APPROVE: &str = "approve";
/// Reject a waiting proposal. In Review-first mode only as a duplicate.
pub const OPERATION_REJECT: &str = "reject";

/// The closed vocabulary, in the order the instructions present it.
pub const OPERATIONS: [&str; 8] = [
    OPERATION_MERGE,
    OPERATION_CORRECT,
    OPERATION_EXPIRE,
    OPERATION_GROUP,
    OPERATION_RETIRE,
    OPERATION_KEEP,
    OPERATION_APPROVE,
    OPERATION_REJECT,
];

/// What queued a dream: the nightly cadence, "Dream now", or a full scope.
pub const TRIGGER_NIGHTLY: &str = "nightly";
pub const TRIGGER_MANUAL: &str = "manual";
pub const TRIGGER_FULL: &str = "full";
/// The local hour a nightly dream becomes due.
pub const DEFAULT_DREAM_HOUR: i64 = 3;
/// No automatic dream starts sooner than this after the last one, so a dream
/// at 10:00 by hand is not followed by another at 03:00.
pub const DREAM_FLOOR_HOURS: i64 = 20;

pub(crate) const FENCE_TAG: &str = "```bridge-memory-operations";
const LEASE_MINUTES: i64 = 10;
const DEFAULT_MAX_RECORDS: i64 = 200;
const DEFAULT_DEBOUNCE_SECONDS: i64 = 600;
const MIN_DEBOUNCE_SECONDS: i64 = 30;
const MAX_DEBOUNCE_SECONDS: i64 = 86_400;
const MIN_MAX_RECORDS: i64 = 1;
const MAX_MAX_RECORDS: i64 = 10_000;

pub(crate) fn install(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS memory_consolidation_settings (
            scope_key TEXT PRIMARY KEY,
            mode TEXT NOT NULL,
            harness TEXT,
            model TEXT,
            max_records INTEGER NOT NULL,
            allow_removal INTEGER NOT NULL,
            debounce_seconds INTEGER NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memory_consolidation_runs (
            id TEXT PRIMARY KEY,
            scope_key TEXT NOT NULL,
            session_id TEXT,
            status TEXT NOT NULL,
            due_at TEXT NOT NULL,
            adapter TEXT,
            model TEXT,
            prompt_digest TEXT,
            observed_tokens INTEGER NOT NULL DEFAULT 0,
            spend_microusd INTEGER NOT NULL DEFAULT 0,
            applied_count INTEGER NOT NULL DEFAULT 0,
            refused_count INTEGER NOT NULL DEFAULT 0,
            detail TEXT,
            lease_owner TEXT,
            lease_expires_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_memory_consolidation_runs_due
            ON memory_consolidation_runs(status, due_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_consolidation_runs_open
            ON memory_consolidation_runs(scope_key) WHERE status IN ('queued','running');",
    )?;
    Ok(())
}

/// Schema 103: a dream is a consolidation run with a trigger and a report, the
/// dream hour is a setting, and a record an undo restored is held so a later
/// dream leaves it alone. Runs from before carry the trigger they had: a turn
/// queued them, or a full scope did.
pub(crate) fn install_dream(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    crate::store::add_column_if_missing(transaction, "memory_consolidation_runs", "trigger", "TEXT")?;
    crate::store::add_column_if_missing(transaction, "memory_consolidation_runs", "report", "TEXT")?;
    crate::store::add_column_if_missing(transaction, "memory_consolidation_settings", "dream_hour", "INTEGER")?;
    transaction.execute_batch(
        "UPDATE memory_consolidation_runs
            SET trigger = CASE WHEN session_id IS NULL THEN 'full' ELSE 'turn' END
          WHERE trigger IS NULL;
         CREATE TABLE IF NOT EXISTS memory_dream_holds (
            record_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            created_at TEXT NOT NULL
         );",
    )?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsolidationSettings {
    pub scope_key: String,
    pub mode: String,
    pub max_records: i64,
    /// Deprecated: a dream's retire is a restorable retirement, so it no
    /// longer needs an opt-in. Stored and returned, never read.
    pub allow_removal: bool,
    pub debounce_seconds: i64,
    /// The local hour, 0-23, a nightly dream becomes due.
    pub dream_hour: i64,
}

impl ConsolidationSettings {
    pub fn enabled(&self) -> bool {
        self.mode == MODE_PROPOSE
    }
}

/// Nightly cleanup is on by default: it runs on the memory model, every
/// change it makes is in the morning report with an Undo, and a scope with no
/// memory model simply never dreams. The budget is a default too: a scope that
/// never configured anything still has a ceiling, because the ceiling is what
/// makes the refusal honest rather than a surprise at some unpredictable size.
pub fn settings(db: &Connection, scope_key: &str) -> Result<ConsolidationSettings, BridgeError> {
    let scope_key = memory_ledger::parse_scope_key(scope_key)?;
    let row = db
        .query_row(
            "SELECT mode, max_records, allow_removal, debounce_seconds, dream_hour
             FROM memory_consolidation_settings WHERE scope_key=?1",
            params![crate::knowledge::settings_scope(&scope_key)],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                ))
            },
        )
        .optional()?;
    let (mode, max_records, allow_removal, debounce_seconds, dream_hour) = row.unwrap_or((
        MODE_PROPOSE.to_string(),
        DEFAULT_MAX_RECORDS,
        0,
        DEFAULT_DEBOUNCE_SECONDS,
        None,
    ));
    Ok(ConsolidationSettings {
        scope_key,
        mode,
        max_records,
        allow_removal: allow_removal != 0,
        debounce_seconds,
        dream_hour: dream_hour.unwrap_or(DEFAULT_DREAM_HOUR),
    })
}

/// The local hour a nightly dream becomes due, 0-23. Everything else about the
/// scope's settings is kept as it was.
pub fn update_dream_hour(db: &Connection, dream_hour: i64) -> Result<ConsolidationSettings, BridgeError> {
    if !(0..=23).contains(&dream_hour) {
        return Err(BridgeError::Invalid(format!(
            "The dream hour is a local hour from 0 to 23, not {dream_hour}."
        )));
    }
    let current = settings(db, ACCOUNT_MEMORY_SCOPE)?;
    db.execute(
        "INSERT INTO memory_consolidation_settings(
            scope_key, mode, max_records, allow_removal, debounce_seconds, dream_hour, updated_at
         ) VALUES(?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(scope_key) DO UPDATE SET dream_hour=?6, updated_at=?7",
        params![
            ACCOUNT_MEMORY_SCOPE,
            current.mode,
            current.max_records,
            current.allow_removal as i64,
            current.debounce_seconds,
            dream_hour,
            Utc::now().to_rfc3339(),
        ],
    )?;
    settings(db, ACCOUNT_MEMORY_SCOPE)
}

/// Propose mode runs on the memory model, so it needs no pin of its own; the
/// legacy `harness` and `model` columns are no longer read or written.
pub fn update_settings(
    db: &Connection,
    scope_key: &str,
    mode: &str,
    max_records: Option<i64>,
    allow_removal: Option<bool>,
    debounce_seconds: Option<i64>,
) -> Result<ConsolidationSettings, BridgeError> {
    let scope_key = memory_ledger::parse_scope_key(scope_key)?;
    if scope_key != ACCOUNT_MEMORY_SCOPE {
        return Err(BridgeError::Invalid(
            "Consolidation settings exist for account:local only in this release.".into(),
        ));
    }
    let mode = match mode.trim() {
        MODE_OFF => MODE_OFF,
        MODE_PROPOSE => MODE_PROPOSE,
        other => {
            return Err(BridgeError::Invalid(format!(
                "Unknown consolidation mode '{other}'. Use off or propose."
            )))
        }
    };
    let current = settings(db, &scope_key)?;
    let max_records = max_records.unwrap_or(current.max_records);
    if !(MIN_MAX_RECORDS..=MAX_MAX_RECORDS).contains(&max_records) {
        return Err(BridgeError::Invalid(format!(
            "A memory scope budget must be between {MIN_MAX_RECORDS} and {MAX_MAX_RECORDS} records."
        )));
    }
    let debounce_seconds = debounce_seconds.unwrap_or(current.debounce_seconds);
    if !(MIN_DEBOUNCE_SECONDS..=MAX_DEBOUNCE_SECONDS).contains(&debounce_seconds) {
        return Err(BridgeError::Invalid(format!(
            "The consolidation debounce must be between {MIN_DEBOUNCE_SECONDS} and {MAX_DEBOUNCE_SECONDS} seconds."
        )));
    }
    let allow_removal = allow_removal.unwrap_or(current.allow_removal);
    db.execute(
        "INSERT INTO memory_consolidation_settings(
            scope_key, mode, max_records, allow_removal, debounce_seconds, updated_at
         ) VALUES(?1,?2,?3,?4,?5,?6)
         ON CONFLICT(scope_key) DO UPDATE SET mode=?2, max_records=?3,
             allow_removal=?4, debounce_seconds=?5, updated_at=?6",
        params![
            scope_key,
            mode,
            max_records,
            allow_removal as i64,
            debounce_seconds,
            Utc::now().to_rfc3339(),
        ],
    )?;
    settings(db, &scope_key)
}

/// What the scope occupies against its active budget: the memories that can
/// reach a prompt. Proposals have their own allowance
/// ([`crate::memory_retention`]), so a review backlog can no longer block a
/// save or an approval.
pub fn held_records(db: &Connection, scope_key: &str) -> Result<i64, BridgeError> {
    db.query_row(
        "SELECT COUNT(*) FROM memory_records
         WHERE scope_key=?1 AND layer='memory' AND status='active'",
        params![scope_key],
        |row| row.get(0),
    )
    .map_err(BridgeError::from)
}

/// The one refusal, shared by every write path that would grow a scope.
///
/// It names the budget and what is held because a bare failure is the same
/// unusable signal as a silent truncation: the writer has to be able to tell
/// what to do next, and what to do next is reduce the scope, never let
/// something be dropped on their behalf.
/// Whether a write that grows `scope_key` would be refused right now. The
/// question a job asks before it spends anything on producing such a write.
pub fn scope_full(db: &Connection, scope_key: &str) -> Result<bool, BridgeError> {
    if scope_key != ACCOUNT_MEMORY_SCOPE {
        return Ok(false);
    }
    Ok(held_records(db, scope_key)? >= settings(db, scope_key)?.max_records)
}

pub(crate) fn enforce_scope_budget(db: &Connection, scope_key: &str) -> Result<(), BridgeError> {
    // Only the account scope has a configurable budget in this release, so
    // only the account scope pays one: an unraisable default ceiling on a
    // scope whose settings cannot be edited would be a wall with no door.
    if scope_key != ACCOUNT_MEMORY_SCOPE {
        return Ok(());
    }
    let budget = settings(db, scope_key)?.max_records;
    let held = held_records(db, scope_key)?;
    if held < budget {
        return Ok(());
    }
    // The remedies named here must all actually work in a full scope: forget
    // clears an active memory, unused ones retire on their own, and
    // consolidation reorganises active records.
    Err(BridgeError::Invalid(format!(
        "Memory scope '{scope_key}' holds {held} of {budget} memories and nothing was written. \
         Forget a memory you no longer need, or let unused ones retire or consolidation make room."
    )))
}

/// The latest local instant at `dream_hour:00` at or before `now`: tonight's
/// dream once the hour has passed, last night's before it. A local hour that a
/// clock change skips is read an hour later.
pub fn dream_slot<Tz: TimeZone>(now: &DateTime<Tz>, dream_hour: i64) -> DateTime<Utc> {
    let hour = u32::try_from(dream_hour.clamp(0, 23)).unwrap_or(3);
    let zone = now.timezone();
    let at_hour = |date: NaiveDate| {
        let naive = date.and_time(NaiveTime::from_hms_opt(hour, 0, 0).unwrap_or(NaiveTime::MIN));
        zone.from_local_datetime(&naive)
            .earliest()
            .or_else(|| zone.from_local_datetime(&(naive + Duration::hours(1))).earliest())
            .map(|instant| instant.with_timezone(&Utc))
    };
    let today = now.date_naive();
    let now_utc = now.with_timezone(&Utc);
    match at_hour(today) {
        Some(slot) if slot <= now_utc => slot,
        _ => today
            .pred_opt()
            .and_then(at_hour)
            .unwrap_or(now_utc - Duration::days(1)),
    }
}

/// Whether the clock alone makes an automatic dream due.
///
/// Never within [`DREAM_FLOOR_HOURS`] of the last dream, whatever queued it.
/// Otherwise due once the newest dream started before the latest slot. That
/// one rule covers both nights the app was open, where the slot passes at
/// 03:00, and nights the Mac slept through, where the first tick after launch
/// already sits past a slot the last dream never reached. An install that has
/// never dreamed is due at once.
pub fn automatic_dream_due<Tz: TimeZone>(
    now: &DateTime<Tz>,
    dream_hour: i64,
    last_dream: Option<DateTime<Utc>>,
) -> bool {
    let Some(last) = last_dream else { return true };
    if now.with_timezone(&Utc) - last < Duration::hours(DREAM_FLOOR_HOURS) {
        return false;
    }
    last < dream_slot(now, dream_hour)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LastDream {
    started: DateTime<Utc>,
    /// When it settled, absent while it is still open.
    settled: Option<String>,
}

fn last_dream(db: &Connection, scope_key: &str) -> Result<Option<LastDream>, BridgeError> {
    let row: Option<(String, String, String)> = db
        .query_row(
            "SELECT created_at, status, updated_at FROM memory_consolidation_runs
             WHERE scope_key=?1 ORDER BY created_at DESC, id DESC LIMIT 1",
            params![scope_key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((created_at, status, updated_at)) = row else { return Ok(None) };
    let started = DateTime::parse_from_rfc3339(&created_at)
        .map_err(|error| BridgeError::Invalid(format!("A dream's start does not parse: {error}")))?
        .with_timezone(&Utc);
    let settled = matches!(status.as_str(), STATUS_COMPLETED | STATUS_FAILED | STATUS_CANCELLED).then_some(updated_at);
    Ok(Some(LastDream { started, settled }))
}

/// Whether the scope has anything a dream could act on that the last one did
/// not see: a record written or changed, or a retention sweep, after it
/// settled. With no dream yet, any active or waiting record counts. The
/// account's dream also cleans every project shelf, so a change on one of them
/// is a reason to run it.
pub fn changed_since_last_dream(db: &Connection, scope_key: &str) -> Result<bool, BridgeError> {
    let since = last_dream(db, scope_key)?.and_then(|last| last.settled);
    let changed: Option<i64> = match since {
        None => db
            .query_row(
                "SELECT 1 FROM memory_records
                 WHERE (scope_key=?1 OR (?1='account:local' AND scope_key LIKE 'project:%'))
                   AND layer='memory' AND synced_from_remote=0
                   AND status IN ('active','proposed') LIMIT 1",
                params![scope_key],
                |row| row.get(0),
            )
            .optional()?,
        Some(since) => db
            .query_row(
                "SELECT 1 FROM memory_records
                 WHERE (scope_key=?1 OR (?1='account:local' AND scope_key LIKE 'project:%'))
                   AND layer='memory' AND synced_from_remote=0 AND updated_at > ?2
                 UNION ALL
                 SELECT 1 FROM memory_retention_sweeps WHERE scope_key=?1 AND at > ?2
                 LIMIT 1",
                params![scope_key, since],
                |row| row.get(0),
            )
            .optional()?,
    };
    Ok(changed.is_some())
}

fn open_run(db: &Connection, scope_key: &str) -> Result<Option<String>, BridgeError> {
    db.query_row(
        "SELECT id FROM memory_consolidation_runs
         WHERE scope_key=?1 AND status IN ('queued','running') LIMIT 1",
        params![scope_key],
        |row| row.get(0),
    )
    .optional()
    .map_err(BridgeError::from)
}

fn insert_run(
    db: &Connection,
    trigger: &str,
    due_at: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Result<String, BridgeError> {
    let id = Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO memory_consolidation_runs(
            id, scope_key, session_id, status, due_at, trigger, created_at, updated_at
         ) VALUES(?1,?2,NULL,'queued',?3,?4,?5,?5)",
        params![id, ACCOUNT_MEMORY_SCOPE, due_at.to_rfc3339(), trigger, now.to_rfc3339()],
    )?;
    Ok(id)
}

/// The nightly cadence, asked once per maintenance tick with the local clock.
///
/// Queues a dream due at once when nightly cleanup is on, a memory model
/// resolves, nothing is open, the clock says so ([`automatic_dream_due`]) and
/// something changed since the last dream. Every check is a read, so a tick
/// that finds nothing to do writes nothing.
pub fn enqueue_nightly<Tz: TimeZone>(
    db: &Connection,
    now: &DateTime<Tz>,
    memory: &MemoryModelSettings,
) -> Result<bool, BridgeError> {
    let current = settings(db, ACCOUNT_MEMORY_SCOPE)?;
    if !current.enabled() || memory.resolved.is_none() || open_run(db, ACCOUNT_MEMORY_SCOPE)?.is_some() {
        return Ok(false);
    }
    let last = last_dream(db, ACCOUNT_MEMORY_SCOPE)?.map(|last| last.started);
    if !automatic_dream_due(now, current.dream_hour, last) {
        return Ok(false);
    }
    if !changed_since_last_dream(db, ACCOUNT_MEMORY_SCOPE)? {
        return Ok(false);
    }
    let now = now.with_timezone(&Utc);
    insert_run(db, TRIGGER_NIGHTLY, now, now)?;
    Ok(true)
}

/// "Dream now": a run due at once, whatever the hour, the floor, the changes
/// or the mode, because the user asked for it. A run already queued or running
/// is returned rather than joined by a second. The second value says which.
pub fn start_dream(
    db: &Connection,
    now: DateTime<Utc>,
    memory: &MemoryModelSettings,
) -> Result<(String, bool), BridgeError> {
    if memory.resolved.is_none() {
        return Err(BridgeError::Invalid(
            "No memory model is available to dream on. Choose one under Memory model.".into(),
        ));
    }
    if let Some(open) = open_run(db, ACCOUNT_MEMORY_SCOPE)? {
        return Ok((open, true));
    }
    Ok((insert_run(db, TRIGGER_MANUAL, now, now)?, false))
}

/// Reaching the budget schedules a run rather than blocking one.
///
/// Nothing in the vocabulary can grow a scope: a merge and a retire shrink it,
/// and correct, group, expire and keep leave it the size it was. So a full
/// scope is the strongest reason to consolidate, not a reason to refuse — the
/// job is what a user at the ceiling has instead of clearing it by hand, and
/// the write-path refusals stay exactly as they are while it works. A scope
/// with no conversation in it would otherwise never schedule anything, which is
/// the case this covers; a turn already schedules its own run.
///
/// The debounce still applies, so this cannot start a run against a scope
/// somebody is still talking to, and a turn arriving later replaces the pending
/// run and pushes it out again.
pub fn enqueue_when_full(
    db: &Connection,
    now: DateTime<Utc>,
    memory: &MemoryModelSettings,
) -> Result<bool, BridgeError> {
    let current = settings(db, ACCOUNT_MEMORY_SCOPE)?;
    if !current.enabled() || memory.resolved.is_none() {
        return Ok(false);
    }
    if held_records(db, ACCOUNT_MEMORY_SCOPE)? < current.max_records {
        return Ok(false);
    }
    if open_run(db, ACCOUNT_MEMORY_SCOPE)?.is_some() {
        return Ok(false);
    }
    // A full scope is a reason to dream before the night, not to dream every
    // debounce: the floor and the change check hold here too, so a scope that
    // stays full and unchanged after a dream is not read again and again.
    if let Some(last) = last_dream(db, ACCOUNT_MEMORY_SCOPE)? {
        if now - last.started < Duration::hours(DREAM_FLOOR_HOURS) {
            return Ok(false);
        }
    }
    if !changed_since_last_dream(db, ACCOUNT_MEMORY_SCOPE)? {
        return Ok(false);
    }
    insert_run(db, TRIGGER_FULL, now + Duration::seconds(current.debounce_seconds), now)?;
    Ok(true)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimedConsolidation {
    pub run_id: String,
    pub scope_key: String,
    /// `nightly`, `manual` or `full`; `turn` for a run queued before 103.
    pub trigger: String,
    pub lease_owner: String,
    pub harness: String,
    /// `None` runs the harness on its default model.
    pub model: Option<String>,
}

/// One due run, leased.
///
/// Two gates settle a run instead of executing it, and neither is a failure nor
/// a model call: a scope that has since turned nightly cleanup off, because
/// off means off including for work already queued (but not for "Dream now",
/// which the user asked for by hand), and no memory model to run on. A full
/// scope is deliberately not one of them — see [`enqueue_when_full`].
pub fn claim_due(
    db: &Connection,
    now: DateTime<Utc>,
    memory: &MemoryModelSettings,
) -> Result<Option<ClaimedConsolidation>, BridgeError> {
    loop {
        let candidate: Option<(String, String, Option<String>)> = db
            .query_row(
                "SELECT id, scope_key, trigger FROM memory_consolidation_runs
                 WHERE (status='queued' AND due_at <= ?1)
                    OR (status='running' AND (lease_expires_at IS NULL OR lease_expires_at < ?1))
                 ORDER BY due_at, created_at LIMIT 1",
                params![now.to_rfc3339()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((run_id, scope_key, trigger)) = candidate else {
            return Ok(None);
        };
        let trigger = trigger.unwrap_or_else(|| TRIGGER_NIGHTLY.to_string());
        let current = settings(db, &scope_key)?;
        if !current.enabled() && trigger != TRIGGER_MANUAL {
            settle_unclaimed(db, &run_id, STATUS_CANCELLED, "consolidation_disabled", now)?;
            continue;
        }
        let Some((harness, model)) = crate::memory_model::profile(memory) else {
            settle_unclaimed(db, &run_id, STATUS_CANCELLED, "no_memory_model", now)?;
            continue;
        };
        let lease_owner = Uuid::new_v4().to_string();
        let expires = (now + Duration::minutes(LEASE_MINUTES)).to_rfc3339();
        let claimed = db.execute(
            "UPDATE memory_consolidation_runs
             SET status='running', lease_owner=?2, lease_expires_at=?3, updated_at=?4
             WHERE id=?1 AND (status='queued'
                OR (status='running' AND (lease_expires_at IS NULL OR lease_expires_at < ?4)))",
            params![run_id, lease_owner, expires, now.to_rfc3339()],
        )?;
        if claimed == 0 {
            continue;
        }
        return Ok(Some(ClaimedConsolidation {
            run_id,
            scope_key,
            trigger,
            lease_owner,
            harness,
            model,
        }));
    }
}

fn settle_unclaimed(
    db: &Connection,
    run_id: &str,
    status: &str,
    detail: &str,
    now: DateTime<Utc>,
) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE memory_consolidation_runs
         SET status=?2, detail=?3, lease_owner=NULL, lease_expires_at=NULL, updated_at=?4
         WHERE id=?1 AND status IN ('queued','running')",
        params![run_id, status, detail, now.to_rfc3339()],
    )?;
    Ok(())
}

pub fn heartbeat(
    db: &Connection,
    run_id: &str,
    lease_owner: &str,
    now: DateTime<Utc>,
) -> Result<bool, BridgeError> {
    let expires = (now + Duration::minutes(LEASE_MINUTES)).to_rfc3339();
    let held = db.execute(
        "UPDATE memory_consolidation_runs SET lease_expires_at=?3, updated_at=?4
         WHERE id=?1 AND lease_owner=?2 AND status='running'",
        params![run_id, lease_owner, expires, now.to_rfc3339()],
    )?;
    Ok(held > 0)
}

/// Store a dream's report so far. Called after every batch, so a dream that
/// dies mid-night still leaves an undoable record of what it already changed.
/// `false` when the lease is no longer this worker's.
pub fn record_report(
    db: &Connection,
    run_id: &str,
    lease_owner: &str,
    report: &str,
    now: DateTime<Utc>,
) -> Result<bool, BridgeError> {
    let expires = (now + Duration::minutes(LEASE_MINUTES)).to_rfc3339();
    let held = db.execute(
        "UPDATE memory_consolidation_runs SET report=?3, lease_expires_at=?4, updated_at=?5
         WHERE id=?1 AND lease_owner=?2 AND status='running'",
        params![run_id, lease_owner, report, expires, now.to_rfc3339()],
    )?;
    Ok(held > 0)
}

/// The one transition out of `running`. A settled run stays settled, so a
/// worker whose lease expired mid-flight cannot overwrite the answer the
/// worker that reclaimed it already recorded.
#[allow(clippy::too_many_arguments)]
pub fn settle(
    db: &Connection,
    run_id: &str,
    lease_owner: &str,
    status: &str,
    detail: Option<&str>,
    adapter: Option<&str>,
    model: Option<&str>,
    prompt_digest: Option<&str>,
    observed_tokens: i64,
    spend_microusd: i64,
    applied_count: i64,
    refused_count: i64,
    now: DateTime<Utc>,
) -> Result<bool, BridgeError> {
    if !matches!(status, STATUS_COMPLETED | STATUS_FAILED | STATUS_CANCELLED) {
        return Err(BridgeError::Invalid(format!(
            "A consolidation run settles completed, failed, or cancelled — not '{status}'."
        )));
    }
    let settled = db.execute(
        "UPDATE memory_consolidation_runs
         SET status=?3, detail=?4, adapter=?5, model=?6, prompt_digest=?7,
             observed_tokens=?8, spend_microusd=?9, applied_count=?10, refused_count=?11,
             lease_owner=NULL, lease_expires_at=NULL, updated_at=?12
         WHERE id=?1 AND lease_owner=?2 AND status='running'",
        params![
            run_id,
            lease_owner,
            status,
            detail,
            adapter,
            model,
            prompt_digest,
            observed_tokens,
            spend_microusd,
            applied_count,
            refused_count,
            now.to_rfc3339(),
        ],
    )?;
    Ok(settled > 0)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsolidationRunSummary {
    pub id: String,
    pub trigger: Option<String>,
    pub status: String,
    pub applied_count: i64,
    pub refused_count: i64,
    pub observed_tokens: i64,
    pub spend_microusd: i64,
    pub detail: Option<String>,
    pub updated_at: String,
}

/// The newest **settled** run. A queued row carries zeroes it has not earned,
/// and reporting those would erase the last real spend the moment a turn ends.
pub fn last_run(
    db: &Connection,
    scope_key: &str,
) -> Result<Option<ConsolidationRunSummary>, BridgeError> {
    let scope_key = memory_ledger::parse_scope_key(scope_key)?;
    db.query_row(
        "SELECT status, applied_count, refused_count, observed_tokens, spend_microusd,
                detail, updated_at, id, trigger
         FROM memory_consolidation_runs
         WHERE scope_key=?1 AND status IN ('completed','failed','cancelled')
         ORDER BY created_at DESC, id DESC LIMIT 1",
        params![scope_key],
        |row| {
            Ok(ConsolidationRunSummary {
                id: row.get(7)?,
                trigger: row.get(8)?,
                status: row.get(0)?,
                applied_count: row.get(1)?,
                refused_count: row.get(2)?,
                observed_tokens: row.get(3)?,
                spend_microusd: row.get(4)?,
                detail: row.get(5)?,
                updated_at: row.get(6)?,
            })
        },
    )
    .optional()
    .map_err(BridgeError::from)
}

/// A conflict group is derived from the subject, never taken from the model as
/// an opaque key: two runs naming the same subject must land in the same group,
/// and a key the model chose could collide with one the gate already uses.
pub(crate) fn conflict_group_key(subject: &str) -> String {
    let normalized = subject.to_lowercase();
    let digest = Sha256::digest(normalized.as_bytes());
    format!("subject:{:x}", digest)[..24].to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsolidationOutput {
    pub text: String,
    pub observed_tokens: i64,
    pub spend_microusd: i64,
}

/// The seam the live binding implements and tests fake. No test performs a
/// model call.
pub trait ConsolidationModel {
    fn consolidate(&mut self, prompt: &str) -> Result<ConsolidationOutput, BridgeError>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    fn consolidation_db() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let db = store::open(&dir.path().join("bridge.db")).unwrap();
        (dir, db)
    }

    fn insert_chat(db: &Connection, id: &str, kind: &str) {
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind)
             VALUES(?1,NULL,'codex',?1,'idle','reported',?2)",
            params![id, kind],
        )
        .unwrap();
    }

    /// Claude is the harness that can hold briefing authority, so it is the
    /// one a fixture may pin as the memory model.
    fn pin_memory_model(db: &Connection) {
        crate::memory_model::set(db, Some("claude"), Some("haiku")).unwrap();
    }

    /// The memory model as the live loop resolves it, with no standard choice.
    fn memory(db: &Connection) -> MemoryModelSettings {
        crate::memory_model::resolve_with(db, |_| None, || Err("no standard choice in tests".into())).unwrap()
    }

    fn propose_mode(db: &Connection) {
        pin_memory_model(db);
        update_settings(db, ACCOUNT_MEMORY_SCOPE, MODE_PROPOSE, None, None, None).unwrap();
    }

    fn pin(db: &Connection, body: &str) -> MemoryRecord {
        memory_ledger::save(db, body, None, None).unwrap()
    }

    /// An active memory a dream may change: an approved proposal, not a pin.
    fn approved(db: &Connection, body: &str) -> MemoryRecord {
        let proposal = memory_ledger::insert_proposal(db, ACCOUNT_MEMORY_SCOPE, body, "fact", None, None, "s1").unwrap();
        memory_ledger::approve(db, &proposal.id).unwrap()
    }

    fn fenced(json: &str) -> String {
        format!("Sure.\n```bridge-memory-operations\n{json}\n```\n")
    }

    fn active_ids(db: &Connection) -> Vec<String> {
        memory_ledger::list(db, ACCOUNT_MEMORY_SCOPE, None)
            .unwrap()
            .records
            .into_iter()
            .map(|record| record.id)
            .collect()
    }

    struct CannedModel(String);
    impl ConsolidationModel for CannedModel {
        fn consolidate(&mut self, _prompt: &str) -> Result<ConsolidationOutput, BridgeError> {
            Ok(ConsolidationOutput {
                text: self.0.clone(),
                observed_tokens: 310,
                spend_microusd: 900,
            })
        }
    }

    struct RefusingModel;
    impl ConsolidationModel for RefusingModel {
        fn consolidate(&mut self, _prompt: &str) -> Result<ConsolidationOutput, BridgeError> {
            panic!("nothing may reach a model on this path");
        }
    }

    #[test]
    fn an_as_of_read_answers_what_the_scope_said_then() {
        let (_dir, db) = consolidation_db();
        let original = pin(&db, "Prefers yarn");
        let replacement =
            memory_ledger::supersede(&db, &original.id, "Prefers bun", None).unwrap();
        let boundary = DateTime::parse_from_rfc3339(&replacement.valid_from)
            .unwrap()
            .with_timezone(&Utc);
        let opened = DateTime::parse_from_rfc3339(&original.valid_from)
            .unwrap()
            .with_timezone(&Utc);
        let after = boundary + Duration::seconds(1);

        let then = memory_ledger::list_as_of(&db, ACCOUNT_MEMORY_SCOPE, opened).unwrap();
        assert_eq!(then.records.len(), 1);
        assert_eq!(then.records[0].id, original.id, "history answers for its own window");

        let at_boundary = memory_ledger::list_as_of(&db, ACCOUNT_MEMORY_SCOPE, boundary).unwrap();
        assert_eq!(
            at_boundary.records.iter().map(|record| record.id.clone()).collect::<Vec<_>>(),
            vec![replacement.id.clone()],
            "the boundary instant belongs to the successor: no gap, no overlap"
        );

        let now = memory_ledger::list_as_of(&db, ACCOUNT_MEMORY_SCOPE, after).unwrap();
        assert_eq!(now.records.len(), 1);
        assert_eq!(now.records[0].id, replacement.id);
        assert_eq!(
            now.records.iter().map(|record| record.id.clone()).collect::<Vec<_>>(),
            memory_ledger::list(&db, ACCOUNT_MEMORY_SCOPE, None)
                .unwrap()
                .records
                .into_iter()
                .map(|record| record.id)
                .collect::<Vec<_>>(),
            "as of now, the as-of read is the set the ledger already returned"
        );
    }

    #[test]
    fn a_forgotten_body_does_not_come_back_through_history() {
        let (_dir, db) = consolidation_db();
        let secret = pin(&db, "A pin the user later thought better of");
        let kept = pin(&db, "A pin they kept");
        let while_it_held = DateTime::parse_from_rfc3339(&secret.valid_from)
            .unwrap()
            .with_timezone(&Utc);
        memory_ledger::forget(&db, &secret.id).unwrap();

        // Superseded and expired records are lifecycle history and stay
        // readable; a tombstone is the one closure the user asked for by name,
        // and unpin means the body is gone from search *and* from history.
        for instant in [while_it_held, Utc::now()] {
            let records = memory_ledger::list_as_of(&db, ACCOUNT_MEMORY_SCOPE, instant)
                .unwrap()
                .records;
            assert!(
                records.iter().all(|record| record.id != secret.id),
                "a forgotten pin is readable at {instant}"
            );
        }
        assert_eq!(
            memory_ledger::list_as_of(&db, ACCOUNT_MEMORY_SCOPE, Utc::now())
                .unwrap()
                .records
                .into_iter()
                .map(|record| record.id)
                .collect::<Vec<_>>(),
            vec![kept.id],
        );
    }

    #[test]
    fn a_proposal_is_never_returned_by_an_as_of_read() {
        let (_dir, db) = consolidation_db();
        insert_chat(&db, "s1", "direct");
        let proposal = memory_ledger::insert_proposal(
            &db,
            ACCOUNT_MEMORY_SCOPE,
            "Never approved",
            "fact",
            Some(9000),
            None,
            "s1",
        )
        .unwrap();
        let opened = DateTime::parse_from_rfc3339(&proposal.valid_from)
            .unwrap()
            .with_timezone(&Utc);
        for instant in [opened - Duration::seconds(1), opened, opened + Duration::seconds(1)] {
            assert!(
                memory_ledger::list_as_of(&db, ACCOUNT_MEMORY_SCOPE, instant)
                    .unwrap()
                    .records
                    .is_empty(),
                "a claim nobody approved never held at any instant"
            );
        }
        let approved = memory_ledger::approve(&db, &proposal.id).unwrap();
        let live = DateTime::parse_from_rfc3339(&approved.valid_from)
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(approved.valid_to, None, "approval opens the interval");
        assert_eq!(
            memory_ledger::list_as_of(&db, ACCOUNT_MEMORY_SCOPE, live).unwrap().records.len(),
            1
        );
    }

    #[test]
    fn expiry_closes_at_the_expiry_and_the_boundary_is_exact() {
        let (_dir, db) = consolidation_db();
        let due = pin(&db, "Sprint freeze is on");
        let later = pin(&db, "Freeze lifts next quarter");
        let never = pin(&db, "Prefers Conventional Commits");
        let sweep_at = Utc::now();
        let expires_at = sweep_at.to_rfc3339();
        let after = (sweep_at + Duration::seconds(1)).to_rfc3339();
        memory_ledger::set_expiry(&db, &due.id, &expires_at, &expires_at).unwrap();
        memory_ledger::set_expiry(&db, &later.id, &after, &expires_at).unwrap();

        let swept = memory_ledger::sweep_expired(&db, sweep_at).unwrap();
        assert_eq!(swept, vec![due.id.clone()], "expiring at the sweep instant expires");

        let expired = memory_ledger::load_record(&db, &due.id).unwrap().unwrap();
        assert_eq!(expired.status, "expired");
        assert_eq!(
            expired.valid_to.as_deref(),
            Some(expires_at.as_str()),
            "the interval closes at the expiry, not at the moment the sweep ran"
        );
        assert_eq!(expired.body, "Sprint freeze is on", "expiry is not a deletion");

        let still_active = memory_ledger::load_record(&db, &later.id).unwrap().unwrap();
        assert_eq!(still_active.status, "active");
        let unbounded = memory_ledger::load_record(&db, &never.id).unwrap().unwrap();
        assert_eq!(unbounded.expires_at, None, "an explicit save defaults to no expiry");
        assert_eq!(unbounded.status, "active");

        assert!(
            memory_ledger::search(&db, ACCOUNT_MEMORY_SCOPE, "freeze", None, 0)
                .unwrap()
                .iter()
                .all(|record| record.id != due.id),
            "an expired record leaves the retrieval index"
        );
        let while_it_held = DateTime::parse_from_rfc3339(&due.valid_from)
            .unwrap()
            .with_timezone(&Utc);
        let before = memory_ledger::list_as_of(&db, ACCOUNT_MEMORY_SCOPE, while_it_held).unwrap();
        assert!(
            before.records.iter().any(|record| record.id == due.id),
            "history still answers for the window in which it held"
        );
        assert!(
            memory_ledger::list_as_of(&db, ACCOUNT_MEMORY_SCOPE, sweep_at)
                .unwrap()
                .records
                .iter()
                .all(|record| record.id != due.id),
            "the expiry instant is already outside the interval"
        );
    }

    #[test]
    fn an_over_budget_scope_refuses_every_write_and_evicts_nothing() {
        let (_dir, db) = consolidation_db();
        insert_chat(&db, "s1", "direct");
        update_settings(
            &db,
            ACCOUNT_MEMORY_SCOPE,
            MODE_OFF,
            Some(2),
            None,
            None,
        )
        .unwrap();
        let first = pin(&db, "First pin");
        let second = pin(&db, "Second pin");

        let refusal = memory_ledger::save(&db, "Third pin", None, None).unwrap_err().to_string();
        assert!(refusal.contains("holds 2 of 2 memories"), "{refusal}");
        assert!(refusal.contains("account:local"), "{refusal}");
        // Every remedy named has to be one that works in a full scope.
        // Proposals no longer count, so the queue is not named.
        assert!(refusal.contains("Forget a memory"), "{refusal}");
        assert!(!refusal.contains("proposal"), "{refusal}");
        assert_eq!(
            active_ids(&db),
            vec![second.id.clone(), first.id.clone()],
            "the scope is left exactly as it was: nothing evicted, nothing trimmed"
        );

        // Proposals have their own allowance, so a full active budget still
        // accepts one; approving it is what the budget refuses.
        let waiting = memory_ledger::insert_proposal(
            &db,
            ACCOUNT_MEMORY_SCOPE,
            "A proposal that waits for room",
            "fact",
            None,
            None,
            "s1",
        )
        .expect("the review queue is apart from the active budget");
        assert!(memory_ledger::approve(&db, &waiting.id).is_err(), "approval is growth");

        let edited = memory_ledger::supersede(&db, &first.id, "First pin, corrected", None)
            .expect("a replacement is not growth and stays possible at the ceiling");
        assert_eq!(edited.body, "First pin, corrected");
        assert_eq!(held_records(&db, ACCOUNT_MEMORY_SCOPE).unwrap(), 2);

        memory_ledger::forget(&db, &second.id).unwrap();
        assert!(memory_ledger::save(&db, "Room again", None, None).is_ok());
    }

    #[test]
    fn a_full_scope_is_due_for_consolidation_rather_than_blocked_by_it() {
        let (_dir, db) = consolidation_db();
        insert_chat(&db, "s1", "direct");
        pin_memory_model(&db);
        update_settings(
            &db,
            ACCOUNT_MEMORY_SCOPE,
            MODE_PROPOSE,
            Some(2),
            None,
            Some(MIN_DEBOUNCE_SECONDS),
        )
        .unwrap();
        let one = approved(&db, "Deploys with bun run build");
        let two = approved(&db, "Uses bun run build to deploy");
        assert_eq!(held_records(&db, ACCOUNT_MEMORY_SCOPE).unwrap(), 2, "the scope is full");
        assert!(
            memory_ledger::save(&db, "No room", None, None).is_err(),
            "the write-path refusal is unchanged"
        );

        // Nothing is talking to this scope, so nothing enqueued a run. Reaching
        // the ceiling is what schedules one.
        let start = Utc::now();
        assert!(enqueue_when_full(&db, start, &memory(&db)).unwrap());
        assert!(
            !enqueue_when_full(&db, start, &memory(&db)).unwrap(),
            "the ceiling schedules one run, not one per tick"
        );
        assert!(
            claim_due(&db, start, &memory(&db)).unwrap().is_none(),
            "the debounce still keeps a full scope out of a live conversation"
        );

        let due = start + Duration::seconds(MIN_DEBOUNCE_SECONDS + 1);
        let claimed = claim_due(&db, due, &memory(&db)).unwrap().expect("a full scope is claimable");
        assert_eq!(claimed.trigger, TRIGGER_FULL, "a capacity run says what queued it");
        assert!(settle(
            &db,
            &claimed.run_id,
            &claimed.lease_owner,
            STATUS_COMPLETED,
            None,
            Some("claude"),
            Some("haiku"),
            None,
            0,
            0,
            0,
            0,
            due,
        )
        .unwrap());

        // And the run it was refused before can actually clear the ceiling.
        let plan = crate::memory_dream::plan(&db, ACCOUNT_MEMORY_SCOPE).unwrap();
        let (a, b) = (plan.alias_of(&one.id).unwrap(), plan.alias_of(&two.id).unwrap());
        let mut model = CannedModel(fenced(&format!(
            r#"[{{"operation":"merge","targets":["{a}","{b}"],"body":"Deploys with bun run build"}}]"#
        )));
        let (report, _) = crate::memory_dream::run_dream(&db, &mut model, ACCOUNT_MEMORY_SCOPE, due).unwrap();
        assert_eq!(report.applied(), 1);
        assert_eq!(
            held_records(&db, ACCOUNT_MEMORY_SCOPE).unwrap(),
            1,
            "consolidation is what gets a full scope back under its budget"
        );
        assert!(memory_ledger::save(&db, "Room again", None, None).is_ok());
    }

    #[test]
    fn an_off_or_unconfigured_scope_settles_without_a_model_call() {
        let (_dir, db) = consolidation_db();
        insert_chat(&db, "s1", "direct");
        propose_mode(&db);
        pin(&db, "One");
        pin(&db, "Two");
        let start = Utc::now();
        insert_run(&db, TRIGGER_NIGHTLY, start, start).unwrap();
        update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_OFF, None, None, None)
            .unwrap();
        let due = start + Duration::seconds(DEFAULT_DEBOUNCE_SECONDS + 1);
        assert!(claim_due(&db, due, &memory(&db)).unwrap().is_none());
        let last = last_run(&db, ACCOUNT_MEMORY_SCOPE).unwrap().unwrap();
        assert_eq!(last.status, STATUS_CANCELLED, "off is not a failure");
        assert_eq!(last.detail.as_deref(), Some("consolidation_disabled"));
        assert_eq!(last.spend_microusd, 0);
        assert!(
            !enqueue_when_full(&db, due, &memory(&db)).unwrap(),
            "an off scope does not schedule a capacity run either"
        );

        // A profile that went missing under a propose-mode scope is a gap
        // rather than a decision, and it stops the run for its own reason.
        propose_mode(&db);
        insert_run(&db, TRIGGER_NIGHTLY, due, due).unwrap();
        crate::memory_model::set(&db, None, None).unwrap();
        let later = due + Duration::seconds(DEFAULT_DEBOUNCE_SECONDS + 1);
        assert!(claim_due(&db, later, &memory(&db)).unwrap().is_none());
        let last = last_run(&db, ACCOUNT_MEMORY_SCOPE).unwrap().unwrap();
        assert_eq!(last.status, STATUS_CANCELLED);
        assert_eq!(last.detail.as_deref(), Some("no_memory_model"));
        assert!(!enqueue_when_full(&db, later, &memory(&db)).unwrap());

        let mut model = RefusingModel;
        let _ = &mut model;
    }

    #[test]
    fn a_run_is_leased_settled_once_and_its_spend_observed() {
        let (_dir, db) = consolidation_db();
        insert_chat(&db, "s1", "direct");
        propose_mode(&db);
        pin(&db, "Something to consolidate");
        pin(&db, "Something else to consolidate");
        let start = Utc::now();
        let due = start + Duration::seconds(DEFAULT_DEBOUNCE_SECONDS + 1);
        insert_run(&db, TRIGGER_FULL, due, start).unwrap();
        assert!(
            claim_due(&db, due - Duration::seconds(DEFAULT_DEBOUNCE_SECONDS), &memory(&db)).unwrap().is_none(),
            "a run before its due time is not claimed"
        );
        let claimed = claim_due(&db, due, &memory(&db)).unwrap().unwrap();
        assert_eq!(claimed.harness, "claude");
        assert!(claim_due(&db, due, &memory(&db)).unwrap().is_none(), "the lease excludes a second worker");
        assert!(heartbeat(&db, &claimed.run_id, &claimed.lease_owner, due).unwrap());
        assert!(settle(
            &db,
            &claimed.run_id,
            &claimed.lease_owner,
            STATUS_COMPLETED,
            Some("applied 1 invalid 0 refused 0 declined 1"),
            Some("claude"),
            Some("haiku"),
            Some("digest"),
            310,
            900,
            1,
            0,
            due,
        )
        .unwrap());
        let last = last_run(&db, ACCOUNT_MEMORY_SCOPE).unwrap().unwrap();
        assert_eq!(last.status, STATUS_COMPLETED);
        assert_eq!(last.spend_microusd, 900, "spend is observed, never hardcoded zero");
        assert_eq!(last.applied_count, 1);
        assert!(
            !settle(
                &db,
                &claimed.run_id,
                &claimed.lease_owner,
                STATUS_FAILED,
                None,
                None,
                None,
                None,
                0,
                0,
                0,
                0,
                due,
            )
            .unwrap(),
            "a settled run stays settled"
        );
        assert!(settle(
            &db,
            &claimed.run_id,
            &claimed.lease_owner,
            "skipped",
            None,
            None,
            None,
            None,
            0,
            0,
            0,
            0,
            due,
        )
        .is_err());
    }

    #[test]
    fn an_expired_lease_is_reclaimable_by_a_second_worker() {
        let (_dir, db) = consolidation_db();
        insert_chat(&db, "s1", "direct");
        propose_mode(&db);
        pin(&db, "One");
        pin(&db, "Two");
        let start = Utc::now();
        let due = start + Duration::seconds(DEFAULT_DEBOUNCE_SECONDS + 1);
        insert_run(&db, TRIGGER_NIGHTLY, start, start).unwrap();
        let first = claim_due(&db, due, &memory(&db)).unwrap().unwrap();
        let later = due + Duration::minutes(LEASE_MINUTES + 1);
        let second = claim_due(&db, later, &memory(&db)).unwrap().unwrap();
        assert_eq!(first.run_id, second.run_id);
        assert_ne!(first.lease_owner, second.lease_owner);
        assert!(
            !heartbeat(&db, &first.run_id, &first.lease_owner, later).unwrap(),
            "the reclaimed lease no longer answers to the first owner"
        );
    }

    #[test]
    fn propose_mode_needs_no_pin_of_its_own() {
        let (_dir, db) = consolidation_db();
        let saved = update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_PROPOSE, None, None, None).unwrap();
        assert_eq!(saved.mode, MODE_PROPOSE, "the memory model is what it runs on");
        update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_OFF, None, None, None).unwrap();
        assert!(update_settings(
            &db,
            ACCOUNT_MEMORY_SCOPE,
            "auto_apply",
            None,
            None,
            None
        )
        .is_err());
        assert!(update_settings(
            &db,
            ACCOUNT_MEMORY_SCOPE,
            MODE_OFF,
            Some(0),
            None,
            None
        )
        .is_err());
        assert!(update_settings(
            &db,
            ACCOUNT_MEMORY_SCOPE,
            MODE_OFF,
            None,
            None,
            Some(1)
        )
        .is_err());
        assert!(update_settings(
            &db,
            "workspace:other",
            MODE_OFF,
            None,
            None,
            None
        )
        .is_err());
        let saved = update_settings(
            &db,
            ACCOUNT_MEMORY_SCOPE,
            MODE_PROPOSE,
            Some(12),
            Some(true),
            Some(45),
        )
        .unwrap();
        assert_eq!(saved.max_records, 12);
        assert!(saved.allow_removal);
        assert_eq!(saved.debounce_seconds, 45);
        let unchanged =
            update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_OFF, None, None, None)
                .unwrap();
        assert_eq!(unchanged.max_records, 12, "an omitted field keeps its value");
        assert!(unchanged.allow_removal);
    }

    #[test]
    fn a_scope_with_no_legacy_pin_claims_on_the_resolved_memory_model() {
        let (_dir, db) = consolidation_db();
        insert_chat(&db, "s1", "direct");
        update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_PROPOSE, None, None, None).unwrap();
        let start = Utc::now();
        insert_run(&db, TRIGGER_NIGHTLY, start, start).unwrap();
        let due = start + Duration::seconds(DEFAULT_DEBOUNCE_SECONDS + 1);
        // No pin and no new-chat default: what a new chat would start on
        // answers, with no model id, so the harness runs its default.
        let standard = crate::memory_model::resolve_with(&db, |_| None, || Ok(("claude".into(), None))).unwrap();
        let claimed = claim_due(&db, due, &standard).unwrap().expect("the resolver answered");
        assert_eq!((claimed.harness.as_str(), claimed.model.as_deref()), ("claude", None));

        let (_dir, db) = consolidation_db();
        insert_chat(&db, "s1", "direct");
        update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_PROPOSE, None, None, None).unwrap();
        crate::memory_model::set(&db, Some("claude"), Some("claude-haiku-5-5")).unwrap();
        insert_run(&db, TRIGGER_NIGHTLY, start, start).unwrap();
        let claimed = claim_due(&db, due, &memory(&db)).unwrap().unwrap();
        assert_eq!(claimed.model.as_deref(), Some("claude-haiku-5-5"), "a pin applies to the next run");
    }

    fn local(text: &str) -> DateTime<chrono::FixedOffset> {
        DateTime::parse_from_rfc3339(text).unwrap()
    }

    fn utc(text: &str) -> DateTime<Utc> {
        local(text).with_timezone(&Utc)
    }

    fn runs(db: &Connection) -> Vec<(String, String)> {
        db.prepare("SELECT trigger, status FROM memory_consolidation_runs ORDER BY created_at")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    /// A settled dream that started at `started`, finished a minute later.
    fn dreamed(db: &Connection, trigger: &str, started: DateTime<Utc>) {
        let id = insert_run(db, trigger, started, started).unwrap();
        db.execute(
            "UPDATE memory_consolidation_runs SET status='completed', updated_at=?2 WHERE id=?1",
            params![id, (started + Duration::minutes(1)).to_rfc3339()],
        )
        .unwrap();
    }

    #[test]
    fn a_dream_is_due_at_the_dream_hour_and_not_a_minute_before() {
        // Last night's dream ran at 03:00:30 in UTC+05:30.
        let last = Some(utc("2026-11-25T03:00:30+05:30"));
        assert!(!automatic_dream_due(&local("2026-11-26T02:59:00+05:30"), 3, last));
        assert!(automatic_dream_due(&local("2026-11-26T03:00:00+05:30"), 3, last));
        let at_five = Some(utc("2026-11-25T05:00:30+05:30"));
        assert!(!automatic_dream_due(&local("2026-11-26T04:59:00+05:30"), 5, at_five), "the hour is a setting");
        assert!(automatic_dream_due(&local("2026-11-26T05:00:00+05:30"), 5, at_five));
        assert_eq!(
            dream_slot(&local("2026-11-26T02:59:00+05:30"), 3),
            utc("2026-11-25T03:00:00+05:30"),
            "before the hour, the slot is last night's"
        );
        assert!(automatic_dream_due(&local("2026-11-26T12:00:00+05:30"), 3, None), "never dreamed is due");
    }

    #[test]
    fn a_missed_night_dreams_on_the_first_tick_after_launch() {
        // The Mac slept through last night's 03:00; the app opens at 09:00.
        let last = Some(utc("2026-11-25T03:01:00+00:00"));
        assert!(automatic_dream_due(&local("2026-11-27T09:00:00+00:00"), 3, last));
        let (_dir, db) = consolidation_db();
        pin_memory_model(&db);
        pin(&db, "Something to look at");
        dreamed(&db, TRIGGER_NIGHTLY, utc("2026-11-25T03:01:00+00:00"));
        db.execute("UPDATE memory_records SET updated_at='2026-11-26T08:00:00+00:00'", []).unwrap();
        assert!(enqueue_nightly(&db, &local("2026-11-27T09:00:00+00:00"), &memory(&db)).unwrap());
        assert_eq!(runs(&db).last().unwrap(), &(TRIGGER_NIGHTLY.to_string(), "queued".to_string()));
    }

    #[test]
    fn no_automatic_dream_within_twenty_hours_of_the_last() {
        let manual = Some(utc("2026-11-25T10:00:00+00:00"));
        assert!(!automatic_dream_due(&local("2026-11-26T03:00:00+00:00"), 3, manual), "17 hours later");
        assert!(automatic_dream_due(&local("2026-11-26T06:00:00+00:00"), 3, manual), "20 hours later");
        let just_now = Some(utc("2026-11-26T02:00:00+00:00"));
        assert!(!automatic_dream_due(&local("2026-11-26T21:00:00+00:00"), 3, just_now), "19 hours later, past the slot");
    }

    #[test]
    fn nothing_changed_since_the_last_dream_skips_it() {
        let (_dir, db) = consolidation_db();
        pin_memory_model(&db);
        let night = local("2026-11-27T03:05:00+00:00");
        assert!(!enqueue_nightly(&db, &night, &memory(&db)).unwrap(), "an empty scope has nothing to dream about");
        let record = pin(&db, "Prefers bun");
        db.execute(
            "UPDATE memory_records SET updated_at='2026-11-20T00:00:00+00:00' WHERE id=?1",
            params![record.id],
        )
        .unwrap();
        dreamed(&db, TRIGGER_NIGHTLY, utc("2026-11-26T03:00:00+00:00"));
        assert!(!changed_since_last_dream(&db, ACCOUNT_MEMORY_SCOPE).unwrap());
        assert!(!enqueue_nightly(&db, &night, &memory(&db)).unwrap(), "nothing changed, so no dream");
        assert_eq!(runs(&db).len(), 1, "a skipped night writes nothing");

        db.execute(
            "INSERT INTO memory_retention_sweeps(id, scope_key, kind, record_count, record_ids, at)
             VALUES('s', ?1, 'unused_retired', 1, '[]', '2026-11-26T12:00:00+00:00')",
            params![ACCOUNT_MEMORY_SCOPE],
        )
        .unwrap();
        assert!(changed_since_last_dream(&db, ACCOUNT_MEMORY_SCOPE).unwrap(), "a retention sweep is a change");
        assert!(enqueue_nightly(&db, &night, &memory(&db)).unwrap());
        assert!(!enqueue_nightly(&db, &night, &memory(&db)).unwrap(), "one open dream at a time");
    }

    #[test]
    fn a_full_scope_obeys_the_floor_and_the_change_check() {
        let (_dir, db) = consolidation_db();
        pin_memory_model(&db);
        update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_PROPOSE, Some(1), None, None).unwrap();
        pin(&db, "The one memory");
        let dream = utc("2026-11-26T03:00:00+00:00");
        dreamed(&db, TRIGGER_NIGHTLY, dream);
        db.execute("UPDATE memory_records SET updated_at='2026-11-26T04:00:00+00:00'", []).unwrap();
        assert!(!enqueue_when_full(&db, dream + Duration::hours(19), &memory(&db)).unwrap(), "inside the floor");
        assert!(enqueue_when_full(&db, dream + Duration::hours(21), &memory(&db)).unwrap(), "a change, past the floor");

        let (_dir, db) = consolidation_db();
        pin_memory_model(&db);
        update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_PROPOSE, Some(1), None, None).unwrap();
        let record = pin(&db, "The one memory");
        db.execute("UPDATE memory_records SET updated_at='2026-11-25T00:00:00+00:00' WHERE id=?1", params![record.id]).unwrap();
        dreamed(&db, TRIGGER_NIGHTLY, dream);
        assert!(
            !enqueue_when_full(&db, dream + Duration::hours(30), &memory(&db)).unwrap(),
            "full but unchanged since the last dream: reading it again would decide the same"
        );
    }

    #[test]
    fn dream_now_queues_once_and_bypasses_the_cadence() {
        let (_dir, db) = consolidation_db();
        let now = Utc::now();
        assert!(start_dream(&db, now, &memory(&db)).is_err(), "no memory model, no dream");
        pin_memory_model(&db);
        update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_OFF, None, None, None).unwrap();
        dreamed(&db, TRIGGER_NIGHTLY, now - Duration::hours(1));
        let (first, already) = start_dream(&db, now, &memory(&db)).unwrap();
        assert!(!already);
        let (second, already) = start_dream(&db, now, &memory(&db)).unwrap();
        assert!(already, "a second click returns the open dream");
        assert_eq!(first, second);
        let claimed = claim_due(&db, now, &memory(&db)).unwrap().expect("off does not cancel a dream asked for by hand");
        assert_eq!(claimed.trigger, TRIGGER_MANUAL);
    }

    #[test]
    fn a_finished_turn_no_longer_queues_consolidation() {
        let call = format!("{}{}", "memory_consolidation::", "enqueue_after_turn");
        assert_eq!(include_str!("live_turn.rs").matches(&call).count(), 0);
        let definition = format!("{}{}", "pub fn ", "enqueue_after_turn");
        assert_eq!(include_str!("memory_consolidation.rs").matches(&definition).count(), 0);
    }

    #[test]
    fn nightly_cleanup_is_on_by_default_and_off_cancels_automatic_runs_only() {
        let (_dir, db) = consolidation_db();
        let defaults = settings(&db, ACCOUNT_MEMORY_SCOPE).unwrap();
        assert_eq!(defaults.mode, MODE_PROPOSE);
        assert_eq!(defaults.dream_hour, DEFAULT_DREAM_HOUR);
        assert!(update_dream_hour(&db, 24).is_err());
        assert_eq!(update_dream_hour(&db, 5).unwrap().dream_hour, 5);
        assert_eq!(update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_OFF, None, None, None).unwrap().dream_hour, 5, "the hour survives a mode change");

        pin_memory_model(&db);
        let now = Utc::now();
        insert_run(&db, TRIGGER_NIGHTLY, now, now).unwrap();
        assert!(claim_due(&db, now, &memory(&db)).unwrap().is_none());
        assert_eq!(last_run(&db, ACCOUNT_MEMORY_SCOPE).unwrap().unwrap().detail.as_deref(), Some("consolidation_disabled"));
        assert!(!enqueue_nightly(&db, &now, &memory(&db)).unwrap(), "off queues nothing");
    }

    #[test]
    fn consolidation_never_consults_the_router() {
        let module = format!("{}{}", "learning", "_router");
        assert_eq!(include_str!("memory_consolidation.rs").matches(&module).count(), 0);
        assert_eq!(include_str!("memory_consolidation_live.rs").matches(&module).count(), 0);
    }
}
