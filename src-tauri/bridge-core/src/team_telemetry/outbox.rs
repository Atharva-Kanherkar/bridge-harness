use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::cloud_sync::{repository_matches, EffectiveTelemetry};
use crate::BridgeError;

use super::event::{wire_time, Event};

pub(crate) const OUTBOX_CAP_BYTES: i64 = 50 * 1024 * 1024;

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct State {
    pub org_id: String,
    pub capture_id: String,
    pub capture_since: DateTime<Utc>,
    pub last_upload_at: Option<String>,
    pub last_error: Option<String>,
    pub sanitized: i64,
    pub paused_policy_at: Option<String>,
    pub failures: u32,
    pub next_upload_at: Option<DateTime<Utc>>,
}

pub(crate) fn state(db: &Connection, person_id: &str) -> Result<Option<State>, BridgeError> {
    let row = db
        .query_row(
            "SELECT org_id, capture_since, last_upload_at, last_error, sanitized, paused_policy_at, failures, next_upload_at,
                    capture_id
             FROM team_telemetry_state WHERE person_id = ?1",
            [person_id],
            |row| {
                Ok((
                    (row.get::<_, String>(0)?, row.get::<_, String>(8)?),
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
    Ok(row.and_then(|((org_id, capture_id), since, last_upload_at, last_error, sanitized, paused_policy_at, failures, next)| {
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
        })
    }))
}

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
    transaction.execute("DELETE FROM team_telemetry_entry_log", [])?;
    Ok(removed > 0)
}

pub(crate) fn forget_everyone(db: &Connection) -> Result<bool, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let mut removed = 0;
    for table in ["telemetry_outbox", "team_telemetry_cursors", "team_telemetry_state", "team_telemetry_budget", "team_telemetry_entry_log"] {
        removed += transaction.execute(&format!("DELETE FROM {table}"), [])?;
    }
    transaction.commit()?;
    Ok(removed > 0)
}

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

pub(crate) fn forget_others(db: &Connection, person_id: &str) -> Result<bool, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let mut removed = 0;
    for table in ["telemetry_outbox", "team_telemetry_cursors", "team_telemetry_state", "team_telemetry_budget"] {
        removed += transaction.execute(&format!("DELETE FROM {table} WHERE person_id <> ?1"), [person_id])?;
    }
    transaction.commit()?;
    Ok(removed > 0)
}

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

#[derive(Debug, Clone)]
pub(crate) struct Built {
    pub event: Event,
    pub sanitized: bool,
}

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

pub(crate) const INLINE_TEXT_BYTES: i64 = 2048;
pub(crate) const MAX_LONG_TEXTS: usize = 64;

#[derive(Debug, Clone)]
pub(crate) struct Row {
    pub event_id: String,
    pub payload: String,
}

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

pub(crate) fn is_current(db: &Connection, person_id: &str, capture_id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM team_telemetry_state WHERE person_id = ?1 AND capture_id = ?2)",
        params![person_id, capture_id],
        |row| row.get(0),
    )?)
}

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

pub(crate) enum Uploaded<'a> {
    Sent { at: DateTime<Utc> },
    Paused { policy_at: &'a str, at: DateTime<Utc> },
    Failed { error: &'a str, next: DateTime<Utc> },
    Dropped { error: &'a str },
}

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

pub(crate) fn resume(transaction: &Transaction<'_>, person_id: &str, now: DateTime<Utc>) -> Result<(), BridgeError> {
    transaction.execute(
        "UPDATE team_telemetry_state SET paused_policy_at = NULL, capture_since = ?2 WHERE person_id = ?1",
        params![person_id, wire_time(now)],
    )?;
    transaction.execute("DELETE FROM team_telemetry_cursors WHERE person_id = ?1", [person_id])?;
    transaction.execute("DELETE FROM team_telemetry_entry_log", [])?;
    Ok(())
}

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
