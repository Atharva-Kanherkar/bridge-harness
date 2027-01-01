//! Everywhere's tables. Times are UTC RFC 3339 with milliseconds and a `Z`,
//! written by [`stamp`] only, so string order is time order in SQL.

use bridge_protocol::messages::{EverywhereAssistKind, EverywhereAssistOutcome, EverywhereNamedBy};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::BridgeError;

/// Migration 127.
pub(crate) fn install(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS everywhere_sessions (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            named_by TEXT NOT NULL DEFAULT 'pending',
            started_at TEXT NOT NULL,
            ended_at TEXT NOT NULL,
            closed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_everywhere_sessions_ended ON everywhere_sessions(ended_at);
        CREATE TABLE IF NOT EXISTS everywhere_activity (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL REFERENCES everywhere_sessions(id) ON DELETE CASCADE,
            observed_at TEXT NOT NULL,
            bundle_id TEXT NOT NULL,
            app_name TEXT NOT NULL,
            window_title TEXT NOT NULL,
            text TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_everywhere_activity_session ON everywhere_activity(session_id, observed_at);
        CREATE INDEX IF NOT EXISTS idx_everywhere_activity_bundle ON everywhere_activity(bundle_id);
        CREATE INDEX IF NOT EXISTS idx_everywhere_activity_observed ON everywhere_activity(observed_at);
        CREATE TABLE IF NOT EXISTS everywhere_assists (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            bundle_id TEXT NOT NULL,
            app_name TEXT NOT NULL,
            place TEXT NOT NULL,
            suggestion TEXT NOT NULL DEFAULT '',
            suggestion_chars INTEGER NOT NULL DEFAULT 0,
            text_kept INTEGER NOT NULL DEFAULT 0,
            sources TEXT NOT NULL DEFAULT '[]',
            outcome TEXT,
            accepted_text TEXT,
            accepted_chars INTEGER NOT NULL DEFAULT 0,
            latency_ms INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_everywhere_assists_created ON everywhere_assists(created_at);
        CREATE INDEX IF NOT EXISTS idx_everywhere_assists_bundle ON everywhere_assists(bundle_id);
        CREATE TABLE IF NOT EXISTS everywhere_samples (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            bundle_id TEXT NOT NULL,
            place TEXT NOT NULL,
            text TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_everywhere_samples_place ON everywhere_samples(bundle_id, place, created_at);
        CREATE TABLE IF NOT EXISTS everywhere_apps (
            bundle_id TEXT PRIMARY KEY,
            app_name TEXT NOT NULL,
            last_seen_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

/// Earlier versions kept Ask answers when an app's text could be kept.
/// `secure_delete` overwrites the old text in the file instead of leaving it
/// in free space.
pub(crate) fn clear_kept_answers(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    let secure: i64 = transaction.query_row("PRAGMA secure_delete", [], |row| row.get(0))?;
    transaction.execute_batch("PRAGMA secure_delete = ON;")?;
    let cleared = transaction.execute("UPDATE everywhere_assists SET suggestion='',text_kept=0 WHERE kind='ask'", []);
    transaction.execute_batch(&format!("PRAGMA secure_delete = {secure};"))?;
    cleared?;
    Ok(())
}

pub fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn parse_time(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value.trim()).ok().map(|at| at.with_timezone(&Utc))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionRow {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub named_by: EverywhereNamedBy,
    pub started_at: String,
    pub ended_at: String,
    pub closed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivityRow {
    pub session_id: String,
    pub observed_at: String,
    pub bundle_id: String,
    pub app_name: String,
    pub window_title: String,
    pub text: Option<String>,
}

pub fn named_by_str(named_by: EverywhereNamedBy) -> &'static str {
    match named_by {
        EverywhereNamedBy::Model => "model",
        EverywhereNamedBy::Heuristic => "heuristic",
        EverywhereNamedBy::Pending => "pending",
    }
}

fn named_by_from(value: &str) -> EverywhereNamedBy {
    match value {
        "model" => EverywhereNamedBy::Model,
        "heuristic" => EverywhereNamedBy::Heuristic,
        _ => EverywhereNamedBy::Pending,
    }
}

fn session_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionRow> {
    Ok(SessionRow {
        id: row.get(0)?,
        name: row.get(1)?,
        summary: row.get(2)?,
        named_by: named_by_from(&row.get::<_, String>(3)?),
        started_at: row.get(4)?,
        ended_at: row.get(5)?,
        closed: row.get::<_, i64>(6)? != 0,
    })
}

const SESSION_COLUMNS: &str = "id,name,summary,named_by,started_at,ended_at,closed";

pub fn latest_session(db: &Connection) -> Result<Option<SessionRow>, BridgeError> {
    Ok(db
        .query_row(
            &format!("SELECT {SESSION_COLUMNS} FROM everywhere_sessions ORDER BY ended_at DESC, rowid DESC LIMIT 1"),
            [],
            session_row,
        )
        .optional()?)
}

pub fn session(db: &Connection, id: &str) -> Result<Option<SessionRow>, BridgeError> {
    Ok(db
        .query_row(&format!("SELECT {SESSION_COLUMNS} FROM everywhere_sessions WHERE id=?1"), [id], session_row)
        .optional()?)
}

pub fn insert_session(db: &Connection, id: &str, name: &str, at: &str) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO everywhere_sessions(id,name,summary,named_by,started_at,ended_at,closed) VALUES(?1,?2,'','pending',?3,?3,0)",
        params![id, name, at],
    )?;
    Ok(())
}

pub fn extend_session(db: &Connection, id: &str, at: &str) -> Result<(), BridgeError> {
    db.execute("UPDATE everywhere_sessions SET ended_at=max(ended_at,?2) WHERE id=?1", params![id, at])?;
    Ok(())
}

pub fn close_session(db: &Connection, id: &str) -> Result<(), BridgeError> {
    db.execute("UPDATE everywhere_sessions SET closed=1 WHERE id=?1", [id])?;
    Ok(())
}

pub fn set_session_name(
    db: &Connection,
    id: &str,
    name: &str,
    summary: &str,
    named_by: EverywhereNamedBy,
) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE everywhere_sessions SET name=?2,summary=?3,named_by=?4 WHERE id=?1",
        params![id, name, summary, named_by_str(named_by)],
    )?;
    Ok(())
}

/// Sessions not yet named that have been idle `idle_before` or started
/// before `started_before`.
pub fn sessions_due_for_naming(
    db: &Connection,
    idle_before: &str,
    started_before: &str,
) -> Result<Vec<SessionRow>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT {SESSION_COLUMNS} FROM everywhere_sessions
          WHERE named_by='pending' AND (ended_at<=?1 OR started_at<=?2)
          ORDER BY started_at LIMIT 20"
    ))?;
    let rows = statement.query_map(params![idle_before, started_before], session_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn insert_activity(db: &Connection, row: &ActivityRow) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO everywhere_activity(session_id,observed_at,bundle_id,app_name,window_title,text) VALUES(?1,?2,?3,?4,?5,?6)",
        params![row.session_id, row.observed_at, row.bundle_id, row.app_name, row.window_title, row.text],
    )?;
    Ok(())
}

fn activity_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ActivityRow> {
    Ok(ActivityRow {
        session_id: row.get(0)?,
        observed_at: row.get(1)?,
        bundle_id: row.get(2)?,
        app_name: row.get(3)?,
        window_title: row.get(4)?,
        text: row.get(5)?,
    })
}

const ACTIVITY_COLUMNS: &str = "session_id,observed_at,bundle_id,app_name,window_title,text";

pub fn last_activity(db: &Connection, session_id: &str) -> Result<Option<ActivityRow>, BridgeError> {
    Ok(db
        .query_row(
            &format!("SELECT {ACTIVITY_COLUMNS} FROM everywhere_activity WHERE session_id=?1 ORDER BY observed_at DESC, id DESC LIMIT 1"),
            [session_id],
            activity_row,
        )
        .optional()?)
}

pub fn session_activity(db: &Connection, session_id: &str, limit: usize) -> Result<Vec<ActivityRow>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT {ACTIVITY_COLUMNS} FROM everywhere_activity WHERE session_id=?1 ORDER BY observed_at, id LIMIT ?2"
    ))?;
    let rows = statement.query_map(params![session_id, limit as i64], activity_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Remembered text from activity since `since`, newest first.
pub fn recent_activity_text(db: &Connection, since: &str, limit: usize) -> Result<Vec<ActivityRow>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT {ACTIVITY_COLUMNS} FROM everywhere_activity
          WHERE observed_at>=?1 AND text IS NOT NULL AND length(text)>0
          ORDER BY observed_at DESC, id DESC LIMIT ?2"
    ))?;
    let rows = statement.query_map(params![since, limit as i64], activity_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// App names in a session, most used first.
pub fn session_apps(db: &Connection, session_id: &str) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT app_name FROM everywhere_activity WHERE session_id=?1
          GROUP BY app_name ORDER BY count(*) DESC, min(observed_at) LIMIT 6",
    )?;
    let rows = statement.query_map([session_id], |row| row.get(0))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Window titles in a session, most seen first.
pub fn session_titles(db: &Connection, session_id: &str, limit: usize) -> Result<Vec<(String, String)>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT window_title, app_name FROM everywhere_activity WHERE session_id=?1 AND length(trim(window_title))>0
          GROUP BY window_title, app_name ORDER BY count(*) DESC, min(observed_at) LIMIT ?2",
    )?;
    let rows = statement.query_map(params![session_id, limit as i64], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Sessions newest first. `query` matches name, summary, window titles and
/// remembered text, every word.
pub fn list_sessions(db: &Connection, query: Option<&str>, limit: usize) -> Result<Vec<SessionRow>, BridgeError> {
    let words: Vec<String> = query
        .unwrap_or_default()
        .split_whitespace()
        .map(|word| word.to_lowercase())
        .filter(|word| !word.is_empty())
        .take(8)
        .collect();
    let mut sql = format!("SELECT {SESSION_COLUMNS} FROM everywhere_sessions s");
    let mut values: Vec<String> = Vec::new();
    for (index, word) in words.iter().enumerate() {
        sql.push_str(if index == 0 { " WHERE " } else { " AND " });
        let n = values.len() + 1;
        sql.push_str(&format!(
            "(instr(lower(s.name),?{n})>0 OR instr(lower(s.summary),?{n})>0 OR EXISTS(
                SELECT 1 FROM everywhere_activity a WHERE a.session_id=s.id
                  AND (instr(lower(a.window_title),?{n})>0 OR instr(lower(coalesce(a.text,'')),?{n})>0
                       OR instr(lower(a.app_name),?{n})>0)))"
        ));
        values.push(word.clone());
    }
    sql.push_str(&format!(" ORDER BY s.ended_at DESC, s.rowid DESC LIMIT {}", limit.clamp(1, 500)));
    let mut statement = db.prepare(&sql)?;
    let rows = statement.query_map(rusqlite::params_from_iter(values.iter()), session_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn sessions_started_since(db: &Connection, since: &str) -> Result<u32, BridgeError> {
    Ok(db.query_row("SELECT count(*) FROM everywhere_sessions WHERE started_at>=?1", [since], |row| row.get::<_, i64>(0))?
        .clamp(0, i64::from(u32::MAX)) as u32)
}

pub fn upsert_app(db: &Connection, bundle_id: &str, app_name: &str, seen_at: &str) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO everywhere_apps(bundle_id,app_name,last_seen_at) VALUES(?1,?2,?3)
         ON CONFLICT(bundle_id) DO UPDATE SET app_name=excluded.app_name,
           last_seen_at=max(everywhere_apps.last_seen_at,excluded.last_seen_at)",
        params![bundle_id, app_name, seen_at],
    )?;
    Ok(())
}

/// Apps seen in front: (bundle id, name, last seen), most recent first.
pub fn apps(db: &Connection) -> Result<Vec<(String, String, String)>, BridgeError> {
    let mut statement =
        db.prepare("SELECT bundle_id,app_name,last_seen_at FROM everywhere_apps ORDER BY last_seen_at DESC LIMIT 200")?;
    let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn kind_str(kind: EverywhereAssistKind) -> &'static str {
    match kind {
        EverywhereAssistKind::Continue => "continue",
        EverywhereAssistKind::Write => "write",
        EverywhereAssistKind::Expand => "expand",
        EverywhereAssistKind::Rewrite => "rewrite",
        EverywhereAssistKind::Ask => "ask",
    }
}

pub fn kind_from(value: &str) -> Option<EverywhereAssistKind> {
    Some(match value {
        "continue" => EverywhereAssistKind::Continue,
        "write" => EverywhereAssistKind::Write,
        "expand" => EverywhereAssistKind::Expand,
        "rewrite" => EverywhereAssistKind::Rewrite,
        "ask" => EverywhereAssistKind::Ask,
        _ => return None,
    })
}

pub fn outcome_str(outcome: EverywhereAssistOutcome) -> &'static str {
    match outcome {
        EverywhereAssistOutcome::Accepted => "accepted",
        EverywhereAssistOutcome::Partial => "partial",
        EverywhereAssistOutcome::Dismissed => "dismissed",
        EverywhereAssistOutcome::Ignored => "ignored",
        EverywhereAssistOutcome::Undone => "undone",
    }
}

pub fn outcome_from(value: &str) -> Option<EverywhereAssistOutcome> {
    Some(match value {
        "accepted" => EverywhereAssistOutcome::Accepted,
        "partial" => EverywhereAssistOutcome::Partial,
        "dismissed" => EverywhereAssistOutcome::Dismissed,
        "ignored" => EverywhereAssistOutcome::Ignored,
        "undone" => EverywhereAssistOutcome::Undone,
        _ => return None,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssistRow {
    pub id: String,
    pub kind: EverywhereAssistKind,
    pub bundle_id: String,
    pub app_name: String,
    pub place: String,
    /// Kept only when the capture level allows text from the app, and never for
    /// Ask. The length is always kept, for the dashboard's counts.
    pub suggestion: String,
    pub suggestion_chars: u32,
    pub text_kept: bool,
    pub sources: Vec<String>,
    pub outcome: Option<EverywhereAssistOutcome>,
    pub accepted_chars: u32,
    pub latency_ms: Option<u32>,
    pub created_at: String,
}

pub fn insert_assist(db: &Connection, row: &AssistRow) -> Result<(), BridgeError> {
    let sources = serde_json::to_string(&row.sources).unwrap_or_else(|_| "[]".into());
    db.execute(
        "INSERT INTO everywhere_assists(id,kind,bundle_id,app_name,place,suggestion,suggestion_chars,text_kept,sources,
             outcome,accepted_text,accepted_chars,latency_ms,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,NULL,?11,?12,?13,?13)",
        params![
            row.id,
            kind_str(row.kind),
            row.bundle_id,
            row.app_name,
            row.place,
            row.suggestion,
            row.suggestion_chars,
            row.text_kept as i64,
            sources,
            row.outcome.map(outcome_str),
            row.accepted_chars,
            row.latency_ms,
            row.created_at,
        ],
    )?;
    Ok(())
}

fn assist_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AssistRow> {
    let kind: String = row.get(1)?;
    let sources: String = row.get(8)?;
    let outcome: Option<String> = row.get(9)?;
    Ok(AssistRow {
        id: row.get(0)?,
        kind: kind_from(&kind).unwrap_or(EverywhereAssistKind::Continue),
        bundle_id: row.get(2)?,
        app_name: row.get(3)?,
        place: row.get(4)?,
        suggestion: row.get(5)?,
        suggestion_chars: row.get::<_, i64>(6)?.clamp(0, i64::from(u32::MAX)) as u32,
        text_kept: row.get::<_, i64>(7)? != 0,
        sources: serde_json::from_str(&sources).unwrap_or_default(),
        outcome: outcome.as_deref().and_then(outcome_from),
        accepted_chars: row.get::<_, i64>(10)?.clamp(0, i64::from(u32::MAX)) as u32,
        latency_ms: row.get::<_, Option<i64>>(11)?.map(|ms| ms.clamp(0, i64::from(u32::MAX)) as u32),
        created_at: row.get(12)?,
    })
}

const ASSIST_COLUMNS: &str =
    "id,kind,bundle_id,app_name,place,suggestion,suggestion_chars,text_kept,sources,outcome,accepted_chars,latency_ms,created_at";

pub fn assist(db: &Connection, id: &str) -> Result<Option<AssistRow>, BridgeError> {
    Ok(db
        .query_row(&format!("SELECT {ASSIST_COLUMNS} FROM everywhere_assists WHERE id=?1"), [id], assist_row)
        .optional()?)
}

pub fn assists_since(db: &Connection, since: &str) -> Result<Vec<AssistRow>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT {ASSIST_COLUMNS} FROM everywhere_assists WHERE created_at>=?1 ORDER BY created_at DESC, rowid DESC LIMIT 20000"
    ))?;
    let rows = statement.query_map([since], assist_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// What the person saw, newest first: Asks, and suggestions with an outcome.
pub fn recent_assists(db: &Connection, limit: usize) -> Result<Vec<AssistRow>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT {ASSIST_COLUMNS} FROM everywhere_assists WHERE kind='ask' OR outcome IS NOT NULL
          ORDER BY created_at DESC, rowid DESC LIMIT ?1"
    ))?;
    let rows = statement.query_map([limit as i64], assist_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn record_outcome(
    db: &Connection,
    id: &str,
    outcome: EverywhereAssistOutcome,
    accepted_text: Option<&str>,
    accepted_chars: u32,
    now: &str,
) -> Result<bool, BridgeError> {
    let changed = db.execute(
        "UPDATE everywhere_assists SET outcome=?2,accepted_text=?3,accepted_chars=?4,updated_at=?5 WHERE id=?1",
        params![id, outcome_str(outcome), accepted_text, accepted_chars, now],
    )?;
    Ok(changed > 0)
}

pub fn insert_sample(db: &Connection, bundle_id: &str, place: &str, text: &str, now: &str) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO everywhere_samples(bundle_id,place,text,created_at) VALUES(?1,?2,?3,?4)",
        params![bundle_id, place, text, now],
    )?;
    // Keep the newest 50 per app: style needs a handful, not a corpus.
    db.execute(
        "DELETE FROM everywhere_samples WHERE bundle_id=?1 AND id NOT IN (
            SELECT id FROM everywhere_samples WHERE bundle_id=?1 ORDER BY created_at DESC, id DESC LIMIT 50)",
        [bundle_id],
    )?;
    Ok(())
}

/// Writing samples for `bundle_id`, same `place` first, newest first.
pub fn samples(db: &Connection, bundle_id: &str, place: &str, limit: usize) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT text FROM everywhere_samples WHERE bundle_id=?1
          ORDER BY (place=?2) DESC, created_at DESC, id DESC LIMIT ?3",
    )?;
    let rows = statement.query_map(params![bundle_id, place, limit as i64], |row| row.get(0))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Deleted {
    pub sessions: u32,
    pub activity: u32,
    pub assists: u32,
    pub samples: u32,
}

fn count(changed: usize) -> u32 {
    u32::try_from(changed).unwrap_or(u32::MAX)
}

pub fn delete_all(db: &Connection) -> Result<Deleted, BridgeError> {
    let activity = count(db.execute("DELETE FROM everywhere_activity", [])?);
    let sessions = count(db.execute("DELETE FROM everywhere_sessions", [])?);
    let assists = count(db.execute("DELETE FROM everywhere_assists", [])?);
    let samples = count(db.execute("DELETE FROM everywhere_samples", [])?);
    db.execute("DELETE FROM everywhere_apps", [])?;
    Ok(Deleted { sessions, activity, assists, samples })
}

/// One work session, with the assists and samples made while it ran.
pub fn delete_session(db: &Connection, id: &str) -> Result<Deleted, BridgeError> {
    let Some(session) = session(db, id)? else {
        return Ok(Deleted::default());
    };
    let activity = count(db.execute("DELETE FROM everywhere_activity WHERE session_id=?1", [id])?);
    let sessions = count(db.execute("DELETE FROM everywhere_sessions WHERE id=?1", [id])?);
    let assists = count(db.execute(
        "DELETE FROM everywhere_assists WHERE created_at>=?1 AND created_at<=?2",
        params![session.started_at, session.ended_at],
    )?);
    let samples = count(db.execute(
        "DELETE FROM everywhere_samples WHERE created_at>=?1 AND created_at<=?2",
        params![session.started_at, session.ended_at],
    )?);
    Ok(Deleted { sessions, activity, assists, samples })
}

/// Everything from one app. Sessions left with no activity go too.
pub fn delete_app(db: &Connection, bundle_id: &str) -> Result<Deleted, BridgeError> {
    let activity = count(db.execute("DELETE FROM everywhere_activity WHERE bundle_id=?1", [bundle_id])?);
    let sessions = count(db.execute(
        "DELETE FROM everywhere_sessions WHERE NOT EXISTS(SELECT 1 FROM everywhere_activity a WHERE a.session_id=everywhere_sessions.id)",
        [],
    )?);
    let assists = count(db.execute("DELETE FROM everywhere_assists WHERE bundle_id=?1", [bundle_id])?);
    let samples = count(db.execute("DELETE FROM everywhere_samples WHERE bundle_id=?1", [bundle_id])?);
    db.execute("DELETE FROM everywhere_apps WHERE bundle_id=?1", [bundle_id])?;
    Ok(Deleted { sessions, activity, assists, samples })
}

#[cfg(test)]
pub(crate) fn scratch() -> Connection {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    let transaction = db.transaction().unwrap();
    install(&transaction).unwrap();
    transaction.commit().unwrap();
    db
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_is_idempotent_and_stamps_sort_as_time() {
        let mut db = scratch();
        let transaction = db.transaction().unwrap();
        install(&transaction).unwrap();
        transaction.commit().unwrap();
        let early = stamp(parse_time("2026-12-05T09:59:59.5+00:00").unwrap());
        let late = stamp(parse_time("2026-12-05T11:00:00+01:00").unwrap());
        assert_eq!(early, "2026-12-05T09:59:59.500Z");
        assert_eq!(late, "2026-12-05T10:00:00.000Z");
        assert!(early < late);
        assert!(parse_time("yesterday").is_none());
    }

    #[test]
    fn session_queries_match_words_across_titles_and_text() {
        let db = scratch();
        insert_session(&db, "s1", "Checking the October numbers", "2026-12-05T09:00:00.000Z").unwrap();
        insert_session(&db, "s2", "Planning", "2026-12-05T10:00:00.000Z").unwrap();
        insert_activity(&db, &ActivityRow {
            session_id: "s2".into(),
            observed_at: "2026-12-05T10:00:00.000Z".into(),
            bundle_id: "notion.id".into(),
            app_name: "Notion".into(),
            window_title: "Q2 roadmap".into(),
            text: Some("Apple Pay ships in March".into()),
        })
        .unwrap();
        let names = |query: Option<&str>| list_sessions(&db, query, 10).unwrap().into_iter().map(|row| row.id).collect::<Vec<_>>();
        assert_eq!(names(None), vec!["s2", "s1"]);
        assert_eq!(names(Some("october")), vec!["s1"]);
        assert_eq!(names(Some("ROADMAP")), vec!["s2"]);
        assert_eq!(names(Some("apple march")), vec!["s2"]);
        assert_eq!(names(Some("apple october")), Vec::<String>::new());
        assert_eq!(names(Some("notion")), vec!["s2"]);
        assert_eq!(session_apps(&db, "s2").unwrap(), vec!["Notion"]);
        assert_eq!(names(Some("'; DROP TABLE everywhere_sessions; --")), Vec::<String>::new());
        assert_eq!(names(None).len(), 2);
    }

    #[test]
    fn samples_prefer_the_same_place_and_stay_bounded() {
        let db = scratch();
        for index in 0..60 {
            insert_sample(&db, "mail", if index % 2 == 0 { "re: invoice" } else { "other" }, &format!("t{index}"), &format!("2026-12-05T10:{:02}:00.000Z", index % 60)).unwrap();
        }
        let total: i64 = db.query_row("SELECT count(*) FROM everywhere_samples", [], |row| row.get(0)).unwrap();
        assert_eq!(total, 50);
        let got = samples(&db, "mail", "re: invoice", 3).unwrap();
        assert_eq!(got, vec!["t58", "t56", "t54"]);
        assert!(samples(&db, "slack", "x", 3).unwrap().is_empty());
    }
}
