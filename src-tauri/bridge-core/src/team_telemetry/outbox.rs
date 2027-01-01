//! The collector's tables: events waiting to upload, one cursor per source,
//! and what the collector knows of its last upload. Events and the cursor
//! that produced them commit together, so a crash re-reads from the last
//! committed cursor and never enqueues twice.

use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::cloud_sync::{repository_matches, EffectiveTelemetry};
use crate::BridgeError;

use super::event::{wire_time, Event};

/// Past this many bytes of payload, the outbox drops Transcripts, then
/// Prompts, then Activity events, oldest first. Usage is never dropped.
pub(crate) const OUTBOX_CAP_BYTES: i64 = 50 * 1024 * 1024;

/// Migration 131.
pub(crate) fn install(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS telemetry_outbox (
            id INTEGER PRIMARY KEY,
            event_id TEXT NOT NULL UNIQUE,
            person_id TEXT NOT NULL,
            org_id TEXT NOT NULL,
            level INTEGER NOT NULL,
            repo TEXT,
            payload TEXT NOT NULL,
            created_at TEXT NOT NULL,
            attempt_count INTEGER NOT NULL DEFAULT 0,
            next_attempt_at TEXT
        );
        CREATE INDEX IF NOT EXISTS telemetry_outbox_person ON telemetry_outbox (person_id, org_id, id);
        CREATE TABLE IF NOT EXISTS team_telemetry_cursors (
            person_id TEXT NOT NULL,
            source TEXT NOT NULL,
            position TEXT NOT NULL,
            PRIMARY KEY (person_id, source)
        );
        CREATE TABLE IF NOT EXISTS team_telemetry_state (
            person_id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL,
            capture_id TEXT NOT NULL,
            capture_since TEXT NOT NULL,
            last_upload_at TEXT,
            last_error TEXT,
            sanitized INTEGER NOT NULL DEFAULT 0,
            paused_policy_at TEXT,
            failures INTEGER NOT NULL DEFAULT 0,
            next_upload_at TEXT
        );
        -- The entries the collector reads, in the order they were written.
        -- `seq` is never reused, unlike a `session_entries` rowid after the
        -- newest entries are deleted. Filled only while a capture runs.
        CREATE TABLE IF NOT EXISTS team_telemetry_entry_log (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_id TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS team_telemetry_entry_logged AFTER INSERT ON session_entries
        WHEN NEW.kind IN ('tool.completed', 'command.completed', 'file_change.completed', 'permission.resolved',
                          'user.message', 'assistant.message')
          AND EXISTS (SELECT 1 FROM team_telemetry_state)
        BEGIN
            INSERT INTO team_telemetry_entry_log (entry_id) VALUES (NEW.id);
        END;",
    )?;
    Ok(())
}

/// Migration 136: `error` entries are logged too, so a failed turn is read.
/// Installed on its own because a store may have the older trigger.
pub(crate) fn install_failed_turns(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "DROP TRIGGER IF EXISTS team_telemetry_entry_logged;
        CREATE TRIGGER team_telemetry_entry_logged AFTER INSERT ON session_entries
        WHEN NEW.kind IN ('tool.completed', 'command.completed', 'file_change.completed', 'permission.resolved',
                          'user.message', 'assistant.message', 'error')
          AND EXISTS (SELECT 1 FROM team_telemetry_state)
        BEGIN
            INSERT INTO team_telemetry_entry_log (entry_id) VALUES (NEW.id);
        END;",
    )?;
    Ok(())
}

/// Migration 157: since when a capture waits for its person to sign in again.
pub(crate) fn install_holds(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    crate::store::add_column_if_missing(transaction, "team_telemetry_state", "held_since", "TEXT")
}

/// How long a capture waits for a person whose sign-in ran out.
pub(crate) const HOLD_DAYS: i64 = 7;

/// The sign-in of `person_id` ran out without them asking: their capture goes
/// on on this Mac, and is sent once they are back.
pub(crate) fn hold(db: &Connection, person_id: &str, now: DateTime<Utc>) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE team_telemetry_state SET held_since = COALESCE(held_since, ?2) WHERE person_id = ?1",
        params![person_id, wire_time(now)],
    )?;
    Ok(())
}

/// Whose capture waits, unless it waited too long.
pub(crate) fn held_for(db: &Connection, now: DateTime<Utc>) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT person_id FROM team_telemetry_state WHERE held_since >= ?1",
            [wire_time(now - Duration::days(HOLD_DAYS))],
            |row| row.get(0),
        )
        .optional()?)
}

/// The organization whose capture waits for its person.
pub(crate) fn held_org(db: &Connection, now: DateTime<Utc>) -> Result<Option<String>, BridgeError> {
    let Some(person_id) = held_for(db, now)? else { return Ok(None) };
    Ok(crate::cloud_sync::store::telemetry_row(db, &person_id)?.and_then(|row| row.telemetry.org_name))
}

/// `person_id` is signed in: a capture that waited for them goes on where it
/// was, and one that waited too long is forgotten.
pub(crate) fn end_hold(db: &Connection, person_id: &str, now: DateTime<Utc>) -> Result<(), BridgeError> {
    if held_for(db, now)?.as_deref() == Some(person_id) {
        db.execute("UPDATE team_telemetry_state SET held_since = NULL WHERE person_id = ?1", [person_id])?;
    } else {
        stop_capture(db, person_id)?;
    }
    Ok(())
}

/// What the collector keeps for the signed-in person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct State {
    pub org_id: String,
    /// Random per capture; part of every event id, so ids never collide
    /// across Macs or people.
    pub capture_id: String,
    /// Nothing that happened before this is sent.
    pub capture_since: DateTime<Utc>,
    pub last_upload_at: Option<String>,
    pub last_error: Option<String>,
    pub sanitized: i64,
    /// The stored policy's `updated_at` when the server said capture is off:
    /// no upload until the policy changes.
    pub paused_policy_at: Option<String>,
    pub failures: u32,
    pub next_upload_at: Option<DateTime<Utc>>,
    /// The person's sign-in ran out and they have not been seen since.
    pub held: bool,
}

pub(crate) fn state(db: &Connection, person_id: &str) -> Result<Option<State>, BridgeError> {
    let row = db
        .query_row(
            "SELECT org_id, capture_since, last_upload_at, last_error, sanitized, paused_policy_at, failures, next_upload_at,
                    capture_id, held_since IS NOT NULL
             FROM team_telemetry_state WHERE person_id = ?1",
            [person_id],
            |row| {
                Ok((
                    (row.get::<_, String>(0)?, row.get::<_, String>(8)?, row.get::<_, bool>(9)?),
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, u32>(6)?,
                    row.get::<_, Option<String>>(7)?,
                ))
            },
        )
        .optional()?;
    Ok(row.and_then(|((org_id, capture_id, held), since, last_upload_at, last_error, sanitized, paused_policy_at, failures, next)| {
        Some(State {
            org_id,
            capture_id,
            capture_since: super::event::parse_time(&since)?,
            last_upload_at,
            last_error,
            sanitized,
            paused_policy_at,
            failures,
            next_upload_at: next.as_deref().and_then(super::event::parse_time),
            held,
        })
    }))
}

/// Capture starts now for this person and organization, unless it already
/// runs for them. Another organization starts over: its cursors, outbox and
/// counters belong to the one before. Part of the caller's transaction, which
/// also writes every source's starting cursor.
pub(crate) fn start_capture(transaction: &Transaction<'_>, person_id: &str, org_id: &str, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    if state(transaction, person_id)?.is_some_and(|state| state.org_id == org_id) {
        return Ok(false);
    }
    forget_person(transaction, person_id)?;
    transaction.execute(
        "INSERT INTO team_telemetry_state (person_id, org_id, capture_id, capture_since) VALUES (?1, ?2, ?3, ?4)",
        params![person_id, org_id, uuid::Uuid::now_v7().to_string(), wire_time(now)],
    )?;
    Ok(true)
}

pub(crate) fn set_cursor(db: &Connection, person_id: &str, source: &str, position: &str) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO team_telemetry_cursors (person_id, source, position) VALUES (?1, ?2, ?3)
         ON CONFLICT (person_id, source) DO UPDATE SET position = excluded.position",
        params![person_id, source, position],
    )?;
    Ok(())
}

/// Capture is off for this person: nothing of theirs is kept, so raising the
/// level later starts from that moment.
pub(crate) fn stop_capture(db: &Connection, person_id: &str) -> Result<bool, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let removed = forget_person(&transaction, person_id)?;
    transaction.commit()?;
    Ok(removed)
}

fn forget_person(transaction: &Transaction<'_>, person_id: &str) -> Result<bool, BridgeError> {
    let mut removed = 0;
    for table in ["telemetry_outbox", "team_telemetry_cursors", "team_telemetry_state", "team_telemetry_budget"] {
        removed += transaction.execute(&format!("DELETE FROM {table} WHERE person_id = ?1"), [person_id])?;
    }
    // Only one person captures at a time, so the log is theirs.
    transaction.execute("DELETE FROM team_telemetry_entry_log", [])?;
    Ok(removed > 0)
}

/// Nobody is signed in: forget every capture on this Mac, so nothing done
/// until the next sign-in is ever sent. That sign-in starts a new capture.
pub(crate) fn forget_everyone(db: &Connection) -> Result<bool, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let mut removed = 0;
    for table in ["telemetry_outbox", "team_telemetry_cursors", "team_telemetry_state", "team_telemetry_budget", "team_telemetry_entry_log"] {
        removed += transaction.execute(&format!("DELETE FROM {table}"), [])?;
    }
    transaction.commit()?;
    Ok(removed > 0)
}

/// Whether a capture other than `person_id`'s (any, for `None`) is kept.
pub(crate) fn anyone_else(db: &Connection, person_id: Option<&str>) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM team_telemetry_state WHERE person_id IS NOT ?1)
             OR EXISTS(SELECT 1 FROM team_telemetry_cursors WHERE person_id IS NOT ?1)
             OR EXISTS(SELECT 1 FROM telemetry_outbox WHERE person_id IS NOT ?1)
             OR EXISTS(SELECT 1 FROM team_telemetry_budget WHERE person_id IS NOT ?1)
             OR (?1 IS NULL AND EXISTS(SELECT 1 FROM team_telemetry_entry_log))",
        [person_id],
        |row| row.get(0),
    )?)
}

/// Forget the capture of anyone but `person_id`: a person who signs in
/// later never resumes from cursors that ran while someone else was here.
pub(crate) fn forget_others(db: &Connection, person_id: &str) -> Result<bool, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let mut removed = 0;
    for table in ["telemetry_outbox", "team_telemetry_cursors", "team_telemetry_state", "team_telemetry_budget"] {
        removed += transaction.execute(&format!("DELETE FROM {table} WHERE person_id <> ?1"), [person_id])?;
    }
    transaction.commit()?;
    Ok(removed > 0)
}

/// Entry log rows the person's `entries` cursor has passed.
pub(crate) fn trim_entry_log(db: &Connection, person_id: &str, source: &str) -> Result<usize, BridgeError> {
    let Some(position) = cursor(db, person_id, source)?.and_then(|position| position.parse::<i64>().ok()) else {
        return Ok(0);
    };
    Ok(db.execute("DELETE FROM team_telemetry_entry_log WHERE seq <= ?1", [position])?)
}

pub(crate) fn cursor(db: &Connection, person_id: &str, source: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT position FROM team_telemetry_cursors WHERE person_id = ?1 AND source = ?2",
            params![person_id, source],
            |row| row.get(0),
        )
        .optional()?)
}

/// One event ready for the outbox.
#[derive(Debug, Clone)]
pub(crate) struct Built {
    pub event: Event,
    /// Whether the secret scrub changed its text.
    pub sanitized: bool,
}

/// A source's events and where its cursor now stands, written in one
/// transaction, only while `capture_id` is still this person's capture: a
/// batch read before a sign-out forgot it never revives it. Returns how many
/// events were new.
pub(crate) fn commit(
    db: &Connection,
    person_id: &str,
    org_id: &str,
    capture_id: &str,
    source: &str,
    position: &str,
    events: &[Built],
    now: DateTime<Utc>,
) -> Result<usize, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let current: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM team_telemetry_state WHERE person_id = ?1 AND org_id = ?2 AND capture_id = ?3)",
        params![person_id, org_id, capture_id],
        |row| row.get(0),
    )?;
    if !current {
        return Ok(0);
    }
    let mut added = 0;
    let mut sanitized = 0_i64;
    {
        let mut insert = transaction.prepare_cached(
            "INSERT OR IGNORE INTO telemetry_outbox (event_id, person_id, org_id, level, repo, payload, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        let created = wire_time(now);
        for built in events {
            let Some(mut event) = built.event.clone().conformed(now) else { continue };
            event.event_id = super::event::event_id(capture_id, event.kind, &event.key);
            let payload = serde_json::to_string(&event).map_err(|error| BridgeError::Invalid(error.to_string()))?;
            let inserted = insert.execute(params![
                event.event_id,
                person_id,
                org_id,
                event.kind.level(),
                event.repo,
                payload,
                created,
            ])?;
            added += inserted;
            if inserted > 0 && built.sanitized {
                sanitized += 1;
            }
        }
    }
    set_cursor(&transaction, person_id, source, position)?;
    if sanitized > 0 {
        transaction.execute(
            "UPDATE team_telemetry_state SET sanitized = sanitized + ?2 WHERE person_id = ?1",
            params![person_id, sanitized],
        )?;
    }
    transaction.commit()?;
    Ok(added)
}

/// Drop what may no longer leave: rows above the level, Activity and above
/// whose repository is now out of scope, and rows of any other person or
/// organization (they cannot be sent under this token). Runs before every
/// upload, so lowering the level stops the stream at once.
pub(crate) fn purge(db: &Connection, person_id: &str, telemetry: &EffectiveTelemetry) -> Result<usize, BridgeError> {
    let org_id = telemetry.org_id.as_deref().unwrap_or("");
    let transaction = db.unchecked_transaction()?;
    let mut removed = transaction.execute(
        "DELETE FROM telemetry_outbox WHERE person_id <> ?1 OR org_id <> ?2 OR level > ?3",
        params![person_id, org_id, telemetry.level],
    )?;
    if telemetry.repositories.is_some() {
        let scoped: Vec<(i64, Option<String>)> = {
            let mut statement =
                transaction.prepare("SELECT id, repo FROM telemetry_outbox WHERE person_id = ?1 AND level >= 2")?;
            let rows = statement.query_map([person_id], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<Result<_, _>>()?
        };
        for (id, repo) in scoped {
            if !repository_matches(telemetry.repositories.as_deref(), repo.as_deref()) {
                removed += transaction.execute("DELETE FROM telemetry_outbox WHERE id = ?1", [id])?;
            }
        }
    }
    transaction.commit()?;
    Ok(removed)
}

/// Keep the outbox under `cap` bytes of payload: drop the oldest level 4
/// rows, then level 3, then level 2. Level 1 stays, whatever the size.
pub(crate) fn enforce_cap(db: &Connection, cap: i64) -> Result<usize, BridgeError> {
    let size = |db: &Connection| -> Result<i64, BridgeError> {
        Ok(db.query_row("SELECT COALESCE(SUM(length(payload)), 0) FROM telemetry_outbox", [], |row| row.get(0))?)
    };
    let mut removed = 0;
    for level in [4_u8, 3, 2] {
        let excess = size(db)? - cap;
        if excess <= 0 {
            break;
        }
        // The oldest rows of this level that together cover the excess.
        removed += db.execute(
            "DELETE FROM telemetry_outbox WHERE id IN (
               SELECT id FROM (
                 SELECT id, SUM(length(payload)) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING) - length(payload) AS before
                 FROM telemetry_outbox WHERE level = ?1)
               WHERE before < ?2)",
            params![level, excess],
        )?;
    }
    Ok(removed)
}

/// A text longer than this is a long text to the server (`INLINE_TEXT_BYTES`).
pub(crate) const INLINE_TEXT_BYTES: i64 = 2048;
/// Long texts the server takes in one batch (`INGEST_LIMITS.maxLongTexts`).
pub(crate) const MAX_LONG_TEXTS: usize = 64;

/// One row ready to send.
#[derive(Debug, Clone)]
pub(crate) struct Row {
    pub event_id: String,
    pub payload: String,
}

/// The oldest rows of this person and organization, at most `max_events`,
/// `max_bytes` of payload and [`MAX_LONG_TEXTS`] long texts (always at
/// least one row when any is waiting).
pub(crate) fn batch(
    db: &Connection,
    person_id: &str,
    org_id: &str,
    max_events: usize,
    max_bytes: usize,
) -> Result<Vec<Row>, BridgeError> {
    let mut statement = db.prepare_cached(
        "SELECT event_id, payload, COALESCE(CASE WHEN json_valid(payload) THEN length(CAST(json_extract(payload, '$.text') AS BLOB)) END, 0) > ?4
         FROM telemetry_outbox WHERE person_id = ?1 AND org_id = ?2 ORDER BY id LIMIT ?3",
    )?;
    let rows = statement.query_map(
        params![person_id, org_id, i64::try_from(max_events).unwrap_or(i64::MAX), INLINE_TEXT_BYTES],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, bool>(2)?)),
    )?;
    let mut out = Vec::new();
    let mut bytes = 0;
    let mut long_texts = 0;
    for row in rows {
        let (event_id, payload, long) = row?;
        let full = bytes + payload.len() + 1 > max_bytes || (long && long_texts >= MAX_LONG_TEXTS);
        if !out.is_empty() && full {
            break;
        }
        bytes += payload.len() + 1;
        long_texts += usize::from(long);
        out.push(Row { event_id, payload });
    }
    Ok(out)
}

/// Rows by event id: an id names one row of one capture, so an answer that
/// arrives after the capture changed never touches another capture's rows.
pub(crate) fn delete(db: &Connection, event_ids: &[String]) -> Result<usize, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let mut removed = 0;
    {
        let mut statement = transaction.prepare_cached("DELETE FROM telemetry_outbox WHERE event_id = ?1")?;
        for event_id in event_ids {
            removed += statement.execute([event_id])?;
        }
    }
    transaction.commit()?;
    Ok(removed)
}

/// Whether `capture_id` is still this person's capture.
pub(crate) fn is_current(db: &Connection, person_id: &str, capture_id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM team_telemetry_state WHERE person_id = ?1 AND capture_id = ?2)",
        params![person_id, capture_id],
        |row| row.get(0),
    )?)
}

/// The server said capture is off for this capture: its rows, cursors and
/// entry log go, so nothing from the time it was off is ever sent, and it is
/// marked paused under the policy read at `policy_at`, all in one
/// transaction. Nothing happens when the capture changed meanwhile.
pub(crate) fn pause(db: &Connection, person_id: &str, capture_id: &str, policy_at: &str, at: DateTime<Utc>) -> Result<bool, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    if !is_current(&transaction, person_id, capture_id)? {
        return Ok(false);
    }
    transaction.execute("DELETE FROM telemetry_outbox WHERE person_id = ?1", [person_id])?;
    transaction.execute("DELETE FROM team_telemetry_cursors WHERE person_id = ?1", [person_id])?;
    transaction.execute("DELETE FROM team_telemetry_entry_log", [])?;
    transaction.execute("DELETE FROM team_telemetry_budget WHERE person_id = ?1", [person_id])?;
    record(&transaction, person_id, capture_id, Uploaded::Paused { policy_at, at })?;
    transaction.commit()?;
    Ok(true)
}

/// The batch failed for a reason that may pass: count the attempt on its rows.
pub(crate) fn mark_attempt(db: &Connection, event_ids: &[String], next: DateTime<Utc>) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    {
        let mut statement = transaction.prepare_cached(
            "UPDATE telemetry_outbox SET attempt_count = attempt_count + 1, next_attempt_at = ?2 WHERE event_id = ?1",
        )?;
        for event_id in event_ids {
            statement.execute(params![event_id, wire_time(next)])?;
        }
    }
    transaction.commit()?;
    Ok(())
}

pub(crate) fn pending(db: &Connection, person_id: &str) -> Result<u64, BridgeError> {
    let count: i64 = db.query_row("SELECT COUNT(*) FROM telemetry_outbox WHERE person_id = ?1", [person_id], |row| row.get(0))?;
    Ok(u64::try_from(count).unwrap_or(0))
}

/// How an upload went, for the status method and the next attempt.
pub(crate) enum Uploaded<'a> {
    Sent { at: DateTime<Utc> },
    Paused { policy_at: &'a str, at: DateTime<Utc> },
    Failed { error: &'a str, next: DateTime<Utc> },
    Dropped { error: &'a str },
}

/// What an upload of `capture_id` came to; nothing when the capture changed
/// meanwhile.
pub(crate) fn record(db: &Connection, person_id: &str, capture_id: &str, outcome: Uploaded<'_>) -> Result<(), BridgeError> {
    match outcome {
        Uploaded::Sent { at } => db.execute(
            "UPDATE team_telemetry_state SET last_upload_at = ?3, last_error = NULL, failures = 0, next_upload_at = NULL
             WHERE person_id = ?1 AND capture_id = ?2",
            params![person_id, capture_id, wire_time(at)],
        )?,
        Uploaded::Paused { policy_at, at } => db.execute(
            "UPDATE team_telemetry_state SET paused_policy_at = ?3, last_error = ?4, failures = 0, next_upload_at = NULL
             WHERE person_id = ?1 AND capture_id = ?2",
            params![person_id, capture_id, policy_at, format!("Capture is off for this account ({}).", wire_time(at))],
        )?,
        Uploaded::Failed { error, next } => db.execute(
            "UPDATE team_telemetry_state SET last_error = ?3, failures = failures + 1, next_upload_at = ?4
             WHERE person_id = ?1 AND capture_id = ?2",
            params![person_id, capture_id, error, wire_time(next)],
        )?,
        Uploaded::Dropped { error } => db.execute(
            "UPDATE team_telemetry_state SET last_error = ?3 WHERE person_id = ?1 AND capture_id = ?2",
            params![person_id, capture_id, error],
        )?,
    };
    Ok(())
}

/// The policy changed since the server said off: capture starts again from
/// `now`. Part of the caller's transaction, which also writes every source's
/// starting cursor.
pub(crate) fn resume(transaction: &Transaction<'_>, person_id: &str, now: DateTime<Utc>) -> Result<(), BridgeError> {
    transaction.execute(
        "UPDATE team_telemetry_state SET paused_policy_at = NULL, capture_since = ?2 WHERE person_id = ?1",
        params![person_id, wire_time(now)],
    )?;
    transaction.execute("DELETE FROM team_telemetry_cursors WHERE person_id = ?1", [person_id])?;
    transaction.execute("DELETE FROM team_telemetry_entry_log", [])?;
    Ok(())
}

/// The level and scope the last read applied (the `policy` row of
/// `team_telemetry_cursors`): a wider policy later never reaches back past it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct Applied {
    pub level: u8,
    pub repositories: Option<Vec<String>>,
}

pub(crate) const APPLIED: &str = "policy";

impl Applied {
    pub(crate) fn of(telemetry: &EffectiveTelemetry) -> Self {
        Self { level: telemetry.level, repositories: telemetry.repositories.clone() }
    }

    /// Whether `telemetry` allows something this does not: a higher level,
    /// or a repository pattern this scope lacks.
    pub(crate) fn widened_by(&self, telemetry: &EffectiveTelemetry) -> bool {
        telemetry.level > self.level
            || match (&self.repositories, &telemetry.repositories) {
                (Some(_), None) => true,
                (Some(before), Some(now)) => now.iter().any(|pattern| !before.contains(pattern)),
                (None, _) => false,
            }
    }
}

pub(crate) fn applied(db: &Connection, person_id: &str) -> Result<Option<Applied>, BridgeError> {
    Ok(cursor(db, person_id, APPLIED)?.and_then(|raw| serde_json::from_str(&raw).ok()))
}

pub(crate) fn set_applied(db: &Connection, person_id: &str, telemetry: &EffectiveTelemetry) -> Result<(), BridgeError> {
    let raw = serde_json::to_string(&Applied::of(telemetry)).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    set_cursor(db, person_id, APPLIED, &raw)
}
