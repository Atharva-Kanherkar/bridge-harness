//! Reclaims what Bridge's own background runs leave behind.
//!
//! Every hidden run (a briefing, a suggestion, a memory extraction, a
//! connector run, ...) gets a `chats/<session id>` working folder that
//! nothing removes once the run has settled, and connector runs keep a
//! session row with no history long after they end. So did Work briefing, which
//! is gone. Both pile up by the thousands. This pass runs on the worktree maintenance thread; the
//! database is only held for short batched queries, and every folder removal
//! happens with it released.

use std::path::Path;
use std::time::Duration;

use rusqlite::{params, Connection};

use crate::BridgeError;
use crate::runtime::DbLock;

/// Session kinds Bridge starts for itself, never shown as a chat.
const HIDDEN_RUN_KINDS: &[&str] = &[
    "briefing",
    "suggestion",
    "extraction",
    "outcome_evaluation",
    "consolidation",
    "connector",
    "chat_search",
];

/// Statuses a run ends in. A settled run also has an `ended_at`; a warm
/// suggestion session that is still alive has neither.
const SETTLED_STATUSES: &[&str] = &[
    "idle",
    "ended",
    "failed",
    "stopped",
    "completed",
    "interrupted",
    "cancelled",
];

/// Folder names checked per database query.
const FOLDER_BATCH: usize = 500;
/// Run sessions deleted per lock: about 50 ms each on a real database
/// in a debug build.
const RUN_BATCH: usize = 200;
const PAUSE: Duration = Duration::from_millis(20);

/// What one pass reclaimed.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SweepOutcome {
    pub folders_removed: usize,
    pub run_sessions_removed: usize,
}

/// Run both halves and log what they reclaimed.
pub fn run_pass(db: &DbLock, chats_dir: &Path) {
    let mut outcome = SweepOutcome::default();
    match sweep_hidden_run_folders(db, chats_dir) {
        Ok(removed) => outcome.folders_removed = removed,
        Err(error) => crate::diagnostics::record(&format!("bridge: hidden run folder sweep failed: {error}")),
    }
    match purge_retired_run_sessions(db) {
        Ok(removed) => outcome.run_sessions_removed = removed,
        Err(error) => crate::diagnostics::record(&format!("bridge: run session purge failed: {error}")),
    }
    if outcome != SweepOutcome::default() {
        crate::diagnostics::record(&format!(
            "bridge: storage sweep folders_removed={} run_sessions_removed={}",
            outcome.folders_removed, outcome.run_sessions_removed,
        ));
    }
}

fn sql_list(values: &[&str]) -> String {
    values.iter().map(|value| format!("'{value}'")).collect::<Vec<_>>().join(",")
}

/// Remove the empty `chats/<uuid>` folders of settled hidden runs.
///
/// `remove_dir` refuses a folder with anything in it, so a run that wrote a
/// file keeps its folder. Names that are not a session id (the shared
/// `warm-*` folders, the connector runs folder), folders with no session row,
/// and folders of chats or of runs still going are all left alone.
pub fn sweep_hidden_run_folders(db: &DbLock, chats_dir: &Path) -> Result<usize, BridgeError> {
    let entries = match std::fs::read_dir(chats_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error.into()),
    };
    let names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| is_session_id(name))
        .collect();
    let query = settled_hidden_runs_query();
    let mut removed = 0;
    for chunk in names.chunks(FOLDER_BATCH) {
        let settled: Vec<String> = {
            let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut statement = db.prepare_cached(&query)?;
            let ids = serde_json::to_string(chunk).map_err(|error| BridgeError::Invalid(error.to_string()))?;
            let rows = statement.query_map(params![ids], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<_, _>>()?
        };
        for id in settled {
            if std::fs::remove_dir(chats_dir.join(&id)).is_ok() {
                removed += 1;
            }
        }
        std::thread::sleep(PAUSE);
    }
    Ok(removed)
}

/// Which of a JSON list of session ids are settled hidden runs.
///
/// `JOIN` would let SQLite pick the loop order, and on a real database it
/// walks every hidden-run session through the `kind` index and rescans the
/// whole list for each one: 17.8k sessions x 500 names held the database lock
/// for 1.2 to 2.2 s per batch in a debug build. `CROSS JOIN` keeps the list
/// outside, so each name is one lookup by session id.
fn settled_hidden_runs_query() -> String {
    format!(
        "SELECT s.id FROM json_each(?1) j CROSS JOIN sessions s ON s.id=j.value
         WHERE s.kind IN ({}) AND s.status IN ({}) AND s.ended_at IS NOT NULL",
        sql_list(HIDDEN_RUN_KINDS),
        sql_list(SETTLED_STATUSES),
    )
}

/// A canonical, lowercase, hyphenated UUID: the only shape a session id has.
fn is_session_id(name: &str) -> bool {
    uuid::Uuid::try_parse(name).is_ok_and(|id| id.hyphenated().to_string() == name)
}

/// Delete settled connector sessions, and those the removed Work briefing left,
/// that recorded no history, in batches. Insights share the `briefing` kind and
/// stay: only a Work briefing was labelled `Briefing`.
pub fn purge_retired_run_sessions(db: &DbLock) -> Result<usize, BridgeError> {
    let mut after = String::new();
    let mut removed = 0;
    loop {
        let (batch_removed, last) = {
            let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            purge_run_batch(&db, &after, RUN_BATCH)?
        };
        removed += batch_removed;
        match last {
            Some(last) => after = last,
            None => return Ok(removed),
        }
        std::thread::sleep(PAUSE);
    }
}

/// One batch of [`purge_retired_run_sessions`]: the next `batch`
/// candidates after `after` in id order. Returns how many were deleted and
/// the last candidate id, or `None` once there are no candidates left.
///
/// A candidate that any table still points at through a foreign key is kept,
/// whatever that key's delete action, and so is one that another session
/// names as its parent (`parent_session_id` is not declared as a key): only
/// `session_heads`, which every session may have, goes with it. With every other reference ruled out the
/// delete runs with foreign key checks off, as `import_placement` does: with
/// them on, each deleted row scans the child tables whose key has no index,
/// 1.7 s per 500 rows on a real database.
///
/// The caller holds Bridge's database lock for the whole batch, so no write
/// lands between the reference check and the delete.
fn purge_run_batch(db: &Connection, after: &str, batch: usize) -> Result<(usize, Option<String>), BridgeError> {
    db.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS run_purge(id TEXT PRIMARY KEY);
         DELETE FROM temp.run_purge;",
    )?;
    db.execute(
        &format!(
            "INSERT INTO temp.run_purge
             SELECT s.id FROM sessions s
             WHERE s.kind IN ('connector','briefing') AND (s.kind='connector' OR s.label='Briefing')
               AND s.status IN ({}) AND s.ended_at IS NOT NULL AND s.id > ?1
               AND NOT EXISTS (SELECT 1 FROM session_entries e WHERE e.session_id=s.id)
               AND NOT EXISTS (SELECT 1 FROM sessions c WHERE c.parent_session_id=s.id)
             ORDER BY s.id LIMIT ?2",
            sql_list(SETTLED_STATUSES),
        ),
        params![after, batch as i64],
    )?;
    let last: Option<String> = db.query_row("SELECT MAX(id) FROM temp.run_purge", [], |row| row.get(0))?;
    if last.is_none() {
        return Ok((0, None));
    }
    for (table, column) in crate::import_placement::references_to(db, "sessions")? {
        if table == "session_heads" {
            continue;
        }
        db.execute(
            &format!(
                "DELETE FROM temp.run_purge WHERE id IN
                 (SELECT \"{column}\" FROM \"{table}\" WHERE \"{column}\" IN (SELECT id FROM temp.run_purge))"
            ),
            [],
        )?;
    }
    db.execute_batch("PRAGMA foreign_keys = OFF;")?;
    let removed = delete_run_batch(db);
    db.execute_batch("PRAGMA foreign_keys = ON;")?;
    db.execute("DELETE FROM temp.run_purge", [])?;
    Ok((removed?, last))
}

fn delete_run_batch(db: &Connection) -> Result<usize, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    transaction.execute(
        "DELETE FROM session_heads WHERE session_id IN (SELECT id FROM temp.run_purge)",
        [],
    )?;
    let removed = transaction.execute(
        "DELETE FROM sessions WHERE id IN (SELECT id FROM temp.run_purge)",
        [],
    )?;
    transaction.commit()?;
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn db_at(dir: &Path) -> DbLock {
        DbLock::new(crate::store::open(&dir.join("bridge.db")).unwrap())
    }

    fn session(db: &DbLock, id: &str, kind: &str, status: &str, ended: bool) {
        db.lock()
            .unwrap()
            .execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,started_at,ended_at,metric_source,kind)
                 VALUES(?1,NULL,'claude','Run',?3,'2026-01-01T00:00:00Z',?4,'reported',?2)",
                params![id, kind, status, ended.then_some("2026-01-01T00:01:00Z")],
            )
            .unwrap();
    }

    fn folder(chats: &Path, name: &str) -> PathBuf {
        let path = chats.join(name);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn id(n: u32) -> String {
        format!("00000000-0000-4000-8000-{n:012}")
    }

    #[test]
    fn the_sweep_removes_empty_folders_of_settled_hidden_runs() {
        let dir = tempfile::tempdir().unwrap();
        let db = db_at(dir.path());
        let chats = dir.path().join("chats");
        let mut folders = Vec::new();
        for (n, (kind, status)) in [
            ("briefing", "idle"),
            ("suggestion", "failed"),
            ("extraction", "ended"),
            ("outcome_evaluation", "completed"),
            ("consolidation", "ended"),
            ("connector", "stopped"),
            ("chat_search", "interrupted"),
        ]
        .into_iter()
        .enumerate()
        {
            let id = id(n as u32);
            session(&db, &id, kind, status, true);
            folders.push(folder(&chats, &id));
        }

        assert_eq!(sweep_hidden_run_folders(&db, &chats).unwrap(), 7);
        assert!(folders.iter().all(|path| !path.exists()));
        assert_eq!(sweep_hidden_run_folders(&db, &chats).unwrap(), 0, "a second pass finds nothing");
    }

    #[test]
    fn the_sweep_looks_each_folder_up_by_session_id() {
        let dir = tempfile::tempdir().unwrap();
        let db = db_at(dir.path());
        let db = db.lock().unwrap();
        let plan: Vec<String> = db
            .prepare(&format!("EXPLAIN QUERY PLAN {}", settled_hidden_runs_query()))
            .unwrap()
            .query_map(params!["[]"], |row| row.get(3))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(plan.len(), 2, "{plan:?}");
        assert!(plan[0].starts_with("SCAN j"), "the folder list is the outer loop: {plan:?}");
        assert!(
            plan[1].starts_with("SEARCH s") && plan[1].contains("(id=?)"),
            "each folder is one session lookup by id: {plan:?}"
        );
    }

    #[test]
    fn the_sweep_keeps_non_empty_running_unknown_and_chat_folders() {
        let dir = tempfile::tempdir().unwrap();
        let db = db_at(dir.path());
        let chats = dir.path().join("chats");
        let non_empty = folder(&chats, &id(1));
        session(&db, &id(1), "briefing", "idle", true);
        std::fs::write(non_empty.join("notes.md"), "kept").unwrap();
        let chat = folder(&chats, &id(2));
        session(&db, &id(2), "direct", "idle", true);
        let imported = folder(&chats, &id(3));
        session(&db, &id(3), "imported", "ended", true);
        let running = folder(&chats, &id(4));
        session(&db, &id(4), "suggestion", "working", false);
        let not_ended = folder(&chats, &id(5));
        session(&db, &id(5), "suggestion", "idle", false);
        let no_row = folder(&chats, &id(6));
        let warm = folder(&chats, "warm-suggestions");
        let connector_runs = folder(&chats, "connector-runs");
        let upper = "ABCDEF00-0000-4000-8000-000000000007".to_owned();
        let upper_folder = folder(&chats, &upper);
        session(&db, &upper, "briefing", "idle", true);
        std::fs::write(chats.join(id(8)), "a file, not a folder").unwrap();
        session(&db, &id(8), "briefing", "idle", true);

        assert_eq!(sweep_hidden_run_folders(&db, &chats).unwrap(), 0);
        for kept in [&non_empty, &chat, &imported, &running, &not_ended, &no_row, &warm, &connector_runs, &upper_folder] {
            assert!(kept.exists(), "{} must stay", kept.display());
        }
        assert!(chats.join(id(8)).exists());
        assert_eq!(sweep_hidden_run_folders(&db, &dir.path().join("missing")).unwrap(), 0);
    }

    #[test]
    fn retired_run_sessions_without_history_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let db = db_at(dir.path());
        for n in 0..(RUN_BATCH as u32 + 3) {
            session(&db, &id(n), "connector", if n % 2 == 0 { "ended" } else { "failed" }, true);
        }
        db.lock()
            .unwrap()
            .execute(
                "INSERT OR IGNORE INTO session_heads(session_id,updated_at) VALUES(?1,'now')",
                params![id(0)],
            )
            .unwrap();
        for (n, label) in [(800_001, "Briefing"), (900_000, "Insights")] {
            session(&db, &id(n), "briefing", "idle", true);
            db.lock().unwrap().execute("UPDATE sessions SET label=?1 WHERE id=?2", params![label, id(n)]).unwrap();
        }
        let insights = id(900_000);
        let with_history = id(900_001);
        session(&db, &with_history, "connector", "ended", true);
        crate::session_forest::SessionForest::new(&db.lock().unwrap())
            .append(&with_history, crate::session_forest::EntryKind::UserMessage, serde_json::json!({"text":"hello"}))
            .unwrap();
        let still_working = id(900_002);
        session(&db, &still_working, "connector", "working", false);
        let referenced = id(900_003);
        session(&db, &referenced, "connector", "ended", true);
        db.lock()
            .unwrap()
            .execute(
                "INSERT INTO chat_pins(session_id,position,pinned_at) VALUES(?1,0,'now')",
                params![referenced],
            )
            .unwrap();
        let chat = id(900_004);
        session(&db, &chat, "direct", "ended", true);
        let parent = id(900_005);
        session(&db, &parent, "connector", "ended", true);
        let child = id(900_006);
        session(&db, &child, "direct", "ended", true);
        db.lock()
            .unwrap()
            .execute("UPDATE sessions SET parent_session_id=?1 WHERE id=?2", params![parent, child])
            .unwrap();

        assert_eq!(purge_retired_run_sessions(&db).unwrap(), RUN_BATCH + 4);
        let left: Vec<String> = db
            .lock()
            .unwrap()
            .prepare("SELECT id FROM sessions ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(left, vec![insights, with_history, still_working, referenced, chat, parent, child]);
        let checks: i64 = db.lock().unwrap().query_row("PRAGMA foreign_keys", [], |row| row.get(0)).unwrap();
        assert_eq!(checks, 1, "foreign key checks are back on after the purge");
        let heads: i64 = db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM session_heads WHERE session_id=?1", params![id(0)], |row| row.get(0))
            .unwrap();
        assert_eq!(heads, 0, "the head goes with its session");
        assert_eq!(purge_retired_run_sessions(&db).unwrap(), 0, "a second pass finds nothing");
    }
}
