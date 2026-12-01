//! Why a chat stopped when nobody stopped it.
//!
//! Two startup steps end chats that were busy when Bridge last closed: the
//! store's open step (every chat found `working` or `waiting`) and the
//! supervisor's orphan path (a tracked provider process that outlived Bridge).
//! Both record a `session.status` entry in the chat's history; this module is
//! the one place that names their reasons and says what each one warns about.
//!
//! The wire status of an interrupted chat stays `stopped`. What sets it apart
//! from a chat a person stopped is [`StopReason::Interrupted`] in the history
//! and [`ServedStopReason::Interrupted`] in `sessions.stop_reason`, served as
//! `Session.stopReason`. The orphan path's reason is history only.
//!
//! A clean exit (the daemon told to stop) never leaves a chat `working` for
//! the open step to find: it stops every live chat itself and records
//! `app_shutdown` in the history. A chat it stops mid-turn gets the same row
//! reason (see [`turn_was_open`]), so a quit reads the same as a crash.

use crate::{
    session_forest::{self, EntryKind, ForestError},
    BridgeError,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};

/// Whether a chat in `status` had a turn open: what both the open step and a
/// clean exit mark as cut off when Bridge closes under it.
pub(crate) fn turn_was_open(status: &str) -> bool {
    matches!(status, "working" | "waiting")
}

/// The reason a chat's row keeps while it stays stopped, served to clients.
/// Set by the open step and by a clean exit that stops a chat mid-turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServedStopReason {
    /// See [`StopReason::Interrupted`].
    Interrupted,
}

impl ServedStopReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Interrupted => "interrupted",
        }
    }

    pub fn from_storage(value: &str) -> Option<Self> {
        match value {
            "interrupted" => Some(Self::Interrupted),
            _ => None,
        }
    }
}

/// The reasons a startup step records in a chat's history when it ends it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    /// Bridge closed (quit or crash: it cannot tell which) while the chat was
    /// `working` or `waiting`. Recorded by the store's open step.
    Interrupted,
    /// A provider process Bridge was tracking was still claimed when Bridge
    /// started again. Recorded by the supervisor's orphan path.
    SupervisorRestartOrphan,
}

impl StopReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Interrupted => "interrupted",
            Self::SupervisorRestartOrphan => "supervisor_restart_orphan",
        }
    }

    pub fn from_storage(value: &str) -> Option<Self> {
        match value {
            "interrupted" => Some(Self::Interrupted),
            "supervisor_restart_orphan" => Some(Self::SupervisorRestartOrphan),
            _ => None,
        }
    }

    /// What the history entry warns about. Only what Bridge knows: the turn
    /// did not finish and files may be half-written. Not what was lost.
    pub const fn warning(self, mid_turn: bool) -> &'static str {
        match (self, mid_turn) {
            (Self::Interrupted, _) => INTERRUPTED_WARNING,
            (Self::SupervisorRestartOrphan, true) => {
                "Bridge restarted during an active provider turn; worktree changes may be partial and no checkpoint is implied"
            }
            (Self::SupervisorRestartOrphan, false) => {
                "Bridge restarted with a tracked provider process; restoration is required before continuation"
            }
        }
    }
}

/// Said of a chat that was `working` or `waiting`: both mean a turn was open.
pub const INTERRUPTED_WARNING: &str = "Bridge closed before this chat's last turn finished. Files it was changing may be half-written.";

/// The `sessions.stop_reason` column. Added the version-less way, like the
/// other nullable session columns `store::open` installs.
///
/// The reason goes when the chat moves on without the mark being true any
/// more: the trigger clears it when a turn id is set or the chat goes `idle`
/// or `ready` (a `/clear`, a turn that ends without one), every launch clears
/// it, and so does every Stop a person presses. Restart recovery walks a cut-off
/// worker through `checkpointing` back to `stopped`; that keeps the reason.
///
/// Every open runs this, and two connections can open one store at the same
/// moment. A store that already has the column and the trigger is only read:
/// rewriting the trigger on every open was a schema write that failed the other
/// opener with "database is locked".
pub(crate) fn install_store(connection: &mut Connection) -> Result<(), BridgeError> {
    if column_installed(connection)? && trigger_installed(connection)? {
        return Ok(());
    }
    // Immediate takes the write lock first and waits for it. A deferred
    // transaction that reads and then writes fails at once instead, when
    // another connection wrote in between.
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    crate::store::add_column_if_missing(&transaction, "sessions", "stop_reason", "TEXT")?;
    if !trigger_installed(&transaction)? {
        // Dropped first, so a later change to the body applies to an existing store.
        transaction.execute_batch(&format!("DROP TRIGGER IF EXISTS {CLEAR_TRIGGER}; {CLEAR_TRIGGER_SQL};"))?;
    }
    transaction.commit()?;
    Ok(())
}

const CLEAR_TRIGGER: &str = "sessions_stop_reason_clears_on_turn";

/// Written as SQLite keeps it in `sqlite_master.sql`, so an installed trigger
/// is recognised by a read. A body that differs is replaced on the next open.
const CLEAR_TRIGGER_SQL: &str = "CREATE TRIGGER sessions_stop_reason_clears_on_turn
         AFTER UPDATE OF active_turn_id,status ON sessions
         WHEN NEW.stop_reason IS NOT NULL
          AND (NEW.active_turn_id IS NOT NULL OR NEW.status IN ('idle','ready'))
         BEGIN UPDATE sessions SET stop_reason=NULL WHERE id=NEW.id; END";

fn column_installed(connection: &Connection) -> Result<bool, BridgeError> {
    Ok(connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name='stop_reason')",
        [],
        |row| row.get(0),
    )?)
}

fn trigger_installed(connection: &Connection) -> Result<bool, BridgeError> {
    let sql: Option<String> = connection
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?1",
            params![CLEAR_TRIGGER],
            |row| row.get(0),
        )
        .optional()?;
    Ok(sql.as_deref() == Some(CLEAR_TRIGGER_SQL))
}

/// End every chat found `working` or `waiting` when the store opens: one
/// `session.status` history entry with the reason `interrupted` and the
/// warning, then the status `stopped` with the reason kept on the row. Chats in
/// any other state are untouched, so a chat a person stopped, or one already
/// stopped by an earlier open, never gains the mark.
pub(crate) fn mark_interrupted_at_open(connection: &Connection, now: &str) -> Result<(), BridgeError> {
    let chats = {
        let mut statement = connection.prepare(
            "SELECT id FROM sessions WHERE status IN ('working','waiting') ORDER BY started_at,id",
        )?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    // One transaction per chat, like the supervisor's orphan path: the entry
    // and the status change commit together or not at all. Immediate, so a
    // second connection opening the store at the same moment makes this open
    // wait instead of fail, as the single UPDATE this replaced did.
    for session_id in &chats {
        let transaction = Transaction::new_unchecked(connection, TransactionBehavior::Immediate)?;
        // Read again under the write lock: a connection that opened first may
        // have marked the chat already, and a chat gets exactly one entry.
        let open_turn: Option<(String, Option<String>)> = transaction
            .query_row(
                "SELECT status,active_turn_id FROM sessions WHERE id=?1 AND status IN ('working','waiting')",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((from, turn_id)) = open_turn {
            mark_one(&transaction, session_id, &from, turn_id.as_deref(), now)?;
        }
        transaction.commit()?;
    }
    Ok(())
}

/// A history that cannot take the entry because of what is in it, rather than
/// because the database failed: a head pointing at another chat's entry, a
/// missing parent, a chat with no history row. These must not keep Bridge from
/// opening. A database or storage failure is still an error.
fn history_refused(error: &ForestError) -> bool {
    !matches!(error, ForestError::Database(_) | ForestError::Storage(_))
}

fn mark_one(
    transaction: &Transaction<'_>,
    session_id: &str,
    from: &str,
    turn_id: Option<&str>,
    now: &str,
) -> Result<(), BridgeError> {
    let reason = StopReason::Interrupted;
    let mut payload = serde_json::json!({
        "status": "stopped",
        "from": from,
        "reason": reason.as_str(),
        "recoverable": true,
        "warning": reason.warning(turn_id.is_some()),
    });
    if let Some(turn_id) = turn_id {
        payload["turn_id"] = serde_json::Value::String(turn_id.to_owned());
    }
    // A history that cannot take the entry must not keep Bridge from opening:
    // the chat is still stopped and marked, and the failure is on the audit
    // feed. A database failure stops the open, as any other would.
    match session_forest::append_in_transaction(transaction, session_id, EntryKind::SessionStatus, payload) {
        Ok(_) => {}
        Err(error) if history_refused(&error) => {
            transaction.execute(
                "INSERT INTO events(source,kind,entity_id,body,created_at) VALUES('store','session.interrupted_entry_failed',?1,?2,?3)",
                params![session_id, error.to_string(), now],
            )?;
        }
        Err(error) => return Err(BridgeError::Invalid(error.to_string())),
    }
    transaction.execute(
        "UPDATE sessions SET status='stopped',ended_at=?2,active_turn_id=NULL,stop_reason=?3 WHERE id=?1",
        params![session_id, now, ServedStopReason::Interrupted.as_str()],
    )?;
    transaction.execute(
        "INSERT INTO events(source,kind,entity_id,body,created_at) VALUES('store','session.interrupted',?1,?2,?3)",
        params![session_id, reason.warning(turn_id.is_some()), now],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;
    use std::path::Path;

    fn seed(path: &Path) {
        let db = store::open(path).unwrap();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/interrupt','now')", []).unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Oslo','Task','bridge/task','/tmp/interrupt-w','working','now')", []).unwrap();
        for (id, status, turn, parent) in [
            ("mid-turn", "working", Some("turn-1"), None),
            ("person-stopped", "stopped", None, None),
            ("idle", "ready", None, None),
            ("orchestrator", "waiting", None, None),
            ("worker-a", "working", Some("turn-a"), Some("orchestrator")),
            ("worker-b", "waiting", None, Some("orchestrator")),
        ] {
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,active_turn_id,parent_session_id,started_at) VALUES(?1,'w','codex','Chat',?2,'reported',?3,?4,'2026-01-01T00:00:00Z')",
                params![id, status, turn, parent],
            )
            .unwrap();
        }
        // The person-stopped chat already has a stop entry of its own.
        session_forest::SessionForest::new(&db)
            .append("person-stopped", EntryKind::SessionStatus, serde_json::json!({"status":"stopped","reason":"user_stopped"}))
            .unwrap();
    }

    fn interrupted_entries(db: &Connection, session_id: &str) -> Vec<serde_json::Value> {
        store::session_entries(db, session_id)
            .unwrap()
            .into_iter()
            .filter(|entry| entry.kind == "session.status" && entry.payload["reason"] == "interrupted")
            .map(|entry| entry.payload)
            .collect()
    }

    fn row(db: &Connection, session_id: &str) -> (String, Option<String>, Option<String>, Option<String>) {
        db.query_row(
            "SELECT status,stop_reason,active_turn_id,ended_at FROM sessions WHERE id=?1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap()
    }

    #[test]
    fn a_chat_mid_turn_at_open_gets_one_entry_and_the_reason() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        let db = store::open(&path).unwrap();

        let entries = interrupted_entries(&db, "mid-turn");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["status"], "stopped");
        assert_eq!(entries[0]["from"], "working");
        assert_eq!(entries[0]["turn_id"], "turn-1");
        assert_eq!(entries[0]["warning"], INTERRUPTED_WARNING);
        let (status, reason, turn, ended) = row(&db, "mid-turn");
        assert_eq!((status.as_str(), reason.as_deref(), turn), ("stopped", Some("interrupted"), None));
        assert!(ended.is_some());
        let session = store::state(&db).unwrap().sessions.into_iter().find(|s| s.id == "mid-turn").unwrap();
        assert_eq!(session.stop_reason, Some(ServedStopReason::Interrupted));
    }

    #[test]
    fn a_chat_a_person_stopped_or_that_was_idle_gains_no_mark() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        let db = store::open(&path).unwrap();

        for id in ["person-stopped", "idle"] {
            assert!(interrupted_entries(&db, id).is_empty(), "{id}");
            assert_eq!(row(&db, id).1, None, "{id}");
        }
        assert_eq!(row(&db, "idle").0, "ready");
        let sessions = store::state(&db).unwrap().sessions;
        for id in ["person-stopped", "idle"] {
            assert_eq!(sessions.iter().find(|s| s.id == id).unwrap().stop_reason, None, "{id}");
        }
    }

    #[test]
    fn a_waiting_orchestrator_and_its_workers_each_get_the_mark_in_their_own_chat() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        let db = store::open(&path).unwrap();

        for (id, from) in [("orchestrator", "waiting"), ("worker-a", "working"), ("worker-b", "waiting")] {
            let entries = interrupted_entries(&db, id);
            assert_eq!(entries.len(), 1, "{id}");
            assert_eq!(entries[0]["from"], from, "{id}");
            assert_eq!(row(&db, id).1.as_deref(), Some("interrupted"), "{id}");
        }
        // Nothing is restarted or re-delegated: every one of them stays stopped.
        for id in ["orchestrator", "worker-a", "worker-b"] {
            assert_eq!(row(&db, id).0, "stopped", "{id}");
        }
    }

    #[test]
    fn opening_twice_writes_exactly_one_entry_per_interrupted_chat() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        drop(store::open(&path).unwrap());
        let db = store::open(&path).unwrap();
        for id in ["mid-turn", "orchestrator", "worker-a", "worker-b"] {
            assert_eq!(interrupted_entries(&db, id).len(), 1, "{id}");
            assert_eq!(row(&db, id).1.as_deref(), Some("interrupted"), "{id}");
        }
    }

    #[test]
    fn the_supervisor_orphan_path_adds_no_second_entry_for_an_interrupted_chat() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        {
            let db = Connection::open(&path).unwrap();
            // A tracked provider process that is gone by the next start.
            db.execute("UPDATE sessions SET adapter_pid=999999,adapter_process_identity='gone' WHERE id='mid-turn'", []).unwrap();
        }
        let db = store::open(&path).unwrap();
        crate::session_supervisor::SessionSupervisor::recover_tracked_adapter_processes(&db).unwrap();
        let status_entries = store::session_entries(&db, "mid-turn")
            .unwrap()
            .into_iter()
            .filter(|entry| entry.kind == "session.status")
            .count();
        assert_eq!(status_entries, 1);
        assert_eq!(row(&db, "mid-turn").0, "stopped");
        assert_eq!(row(&db, "mid-turn").1.as_deref(), Some("interrupted"));
    }

    #[test]
    fn a_new_turn_clears_the_reason_and_history_keeps_the_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        let db = store::open(&path).unwrap();
        db.execute("UPDATE sessions SET status='working',active_turn_id='turn-2' WHERE id='mid-turn'", []).unwrap();
        assert_eq!(row(&db, "mid-turn").1, None);
        assert_eq!(interrupted_entries(&db, "mid-turn").len(), 1);
    }

    fn served(db: &Connection, session_id: &str) -> Option<ServedStopReason> {
        store::state(db).unwrap().sessions.into_iter().find(|s| s.id == session_id).unwrap().stop_reason
    }

    #[test]
    fn restart_recovery_of_a_cut_off_worker_keeps_its_reason() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        {
            let db = Connection::open(&path).unwrap();
            db.execute(
                "INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,updated_at)
                 VALUES('worker-a','orchestrator','working','implementation','key','reported','now')",
                [],
            )
            .unwrap();
        }
        let db = store::open(&path).unwrap();
        // Recovery walks the worker through `checkpointing` back to `stopped`.
        assert_eq!(crate::session_supervisor::SessionSupervisor::recover_orphaned_workers(&db).unwrap(), 1);
        assert_eq!(row(&db, "worker-a").0, "stopped");
        assert_eq!(served(&db, "worker-a"), Some(ServedStopReason::Interrupted));
        assert_eq!(interrupted_entries(&db, "worker-a").len(), 1);
    }

    #[test]
    fn the_reason_is_served_only_while_the_chat_is_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        let db = store::open(&path).unwrap();
        db.execute("UPDATE sessions SET status='checkpointing' WHERE id='worker-a'", []).unwrap();
        assert_eq!(served(&db, "worker-a"), None);
    }

    #[test]
    fn a_chat_that_goes_idle_or_ready_without_a_turn_loses_its_reason_for_good() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        let db = store::open(&path).unwrap();
        for (id, to) in [("mid-turn", "idle"), ("orchestrator", "ready")] {
            db.execute("UPDATE sessions SET status=?2,active_turn_id=NULL WHERE id=?1", params![id, to]).unwrap();
            assert_eq!(row(&db, id).1, None, "{id}");
            db.execute("UPDATE sessions SET status='stopped' WHERE id=?1", params![id]).unwrap();
            assert_eq!(served(&db, id), None, "a later stop is not a cut-off: {id}");
            assert_eq!(interrupted_entries(&db, id).len(), 1, "the history keeps the entry: {id}");
        }
    }

    #[test]
    fn each_interrupted_chat_gets_one_session_interrupted_events_row() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        drop(store::open(&path).unwrap());
        let db = store::open(&path).unwrap();
        let mut statement = db
            .prepare("SELECT entity_id,source,body FROM events WHERE kind='session.interrupted' ORDER BY entity_id")
            .unwrap();
        let rows: Vec<(String, String, String)> = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let ids: Vec<&str> = rows.iter().map(|(id, _, _)| id.as_str()).collect();
        assert_eq!(ids, ["mid-turn", "orchestrator", "worker-a", "worker-b"]);
        for (id, source, body) in &rows {
            assert_eq!((source.as_str(), body.as_str()), ("store", INTERRUPTED_WARNING), "{id}");
        }
    }

    #[test]
    fn a_history_that_refuses_the_entry_still_stops_and_marks_the_chat_and_open_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        {
            let db = Connection::open(&path).unwrap();
            // The head of `mid-turn` points at an entry in another chat.
            let foreign: String = db
                .query_row("SELECT id FROM session_entries WHERE session_id='person-stopped' LIMIT 1", [], |row| row.get(0))
                .unwrap();
            db.execute(
                "INSERT INTO session_heads(session_id,restoration_mode,updated_at,active_entry_id) VALUES('mid-turn','fresh','now',?1)
                 ON CONFLICT(session_id) DO UPDATE SET active_entry_id=excluded.active_entry_id",
                params![foreign],
            )
            .unwrap();
        }
        let db = store::open(&path).expect("a refused history entry never blocks opening");
        let (status, reason, _, _) = row(&db, "mid-turn");
        assert_eq!((status.as_str(), reason.as_deref()), ("stopped", Some("interrupted")));
        assert_eq!(served(&db, "mid-turn"), Some(ServedStopReason::Interrupted));
        assert!(interrupted_entries(&db, "mid-turn").is_empty());
        let failures: Vec<String> = {
            let mut statement = db
                .prepare("SELECT body FROM events WHERE kind='session.interrupted_entry_failed' AND entity_id='mid-turn'")
                .unwrap();
            let rows = statement.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
            rows
        };
        assert_eq!(failures.len(), 1, "{failures:?}");
        assert!(failures[0].contains("invalid active head"), "{failures:?}");
        // The other chats are marked as usual.
        assert_eq!(interrupted_entries(&db, "orchestrator").len(), 1);
    }

    #[test]
    fn only_a_database_failure_stops_the_open() {
        assert!(!history_refused(&ForestError::Database("disk I/O error".into())));
        assert!(!history_refused(&ForestError::Storage("disk full".into())));
        assert!(history_refused(&ForestError::InvalidHead { session_id: "s".into(), entry_id: "e".into() }));
        assert!(history_refused(&ForestError::SessionNotFound("s".into())));
        assert!(history_refused(&ForestError::InvalidPayload { kind: "session.status".into(), reason: "bad".into() }));
    }

    #[test]
    fn an_installed_store_is_only_read_on_the_next_open() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        let mut db = store::open(&path).unwrap();
        assert!(trigger_installed(&db).unwrap(), "the trigger reads back as written");
        let schema = |db: &Connection| -> i64 { db.query_row("PRAGMA schema_version", [], |row| row.get(0)).unwrap() };
        let before = schema(&db);
        install_store(&mut db).unwrap();
        drop(db);
        let db = store::open(&path).unwrap();
        assert_eq!(schema(&db), before, "a second open rewrites nothing in the schema");
    }

    #[test]
    fn an_outdated_trigger_is_replaced() {
        let mut db = store::open(Path::new(":memory:")).unwrap();
        db.execute_batch(&format!(
            "DROP TRIGGER {CLEAR_TRIGGER};
             CREATE TRIGGER {CLEAR_TRIGGER} AFTER UPDATE OF status ON sessions BEGIN SELECT 1; END;"
        ))
        .unwrap();
        assert!(!trigger_installed(&db).unwrap());
        install_store(&mut db).unwrap();
        assert!(trigger_installed(&db).unwrap());
    }

    /// The app, the daemon and a review runner open one store at once, many
    /// times over its life. Every open must succeed, and a chat cut off between
    /// two rounds is marked by exactly one of the openers. The store is seeded
    /// first: opening a file that does not exist yet from many threads at once
    /// races in the schema migrations themselves, which this module does not touch.
    #[test]
    fn many_connections_opening_one_store_round_after_round_all_succeed() {
        const THREADS: usize = 8;
        const ROUNDS: usize = 20;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        let control = store::open(&path).unwrap();
        let mut failures = Vec::new();
        for round in 0..ROUNDS {
            // Cut the chat off again, so each round's openers race to mark it.
            control
                .execute("UPDATE sessions SET status='working',active_turn_id='turn-1' WHERE id='mid-turn'", [])
                .unwrap();
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(THREADS));
            let openers: Vec<_> = (0..THREADS)
                .map(|_| {
                    let barrier = barrier.clone();
                    let path = path.clone();
                    // Nothing before the barrier can fail, so no opener is left waiting.
                    std::thread::spawn(move || {
                        barrier.wait();
                        store::open(&path).map(drop).map_err(|error| error.to_string())
                    })
                })
                .collect();
            for opener in openers {
                if let Err(error) = opener.join().unwrap() {
                    failures.push(format!("round {round}: {error}"));
                }
            }
        }
        assert!(failures.is_empty(), "{} of {} opens failed: {failures:?}", failures.len(), THREADS * ROUNDS);
        // The control connection's own open marked the seeded chat once before round 0.
        assert_eq!(interrupted_entries(&control, "mid-turn").len(), ROUNDS + 1, "one entry per round, never two");
        assert_eq!(row(&control, "mid-turn").1.as_deref(), Some("interrupted"));
    }

    #[test]
    fn connections_opening_one_store_at_once_all_open_and_mark_each_chat_once() {
        for round in 0..8 {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("bridge.db");
            seed(&path);
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
            let openers: Vec<_> = (0..3)
                .map(|_| {
                    let barrier = barrier.clone();
                    let path = path.clone();
                    std::thread::spawn(move || {
                        barrier.wait();
                        store::open(&path).map(drop).map_err(|error| error.to_string())
                    })
                })
                .collect();
            for opener in openers {
                assert_eq!(opener.join().unwrap(), Ok(()), "round {round}: every open succeeds");
            }
            let db = store::open(&path).unwrap();
            for id in ["mid-turn", "orchestrator", "worker-a", "worker-b"] {
                assert_eq!(interrupted_entries(&db, id).len(), 1, "round {round}: {id}");
                assert_eq!(row(&db, id).1.as_deref(), Some("interrupted"), "round {round}: {id}");
            }
        }
    }

    #[test]
    fn a_turn_was_open_only_while_working_or_waiting() {
        for status in ["working", "waiting"] {
            assert!(turn_was_open(status), "{status}");
        }
        for status in ["idle", "starting", "warm", "checkpointing", "ready", "stopped", "resuming", "restored", "failed", "completed", "cancelled"] {
            assert!(!turn_was_open(status), "{status}");
        }
    }

    #[test]
    fn reasons_round_trip_through_storage() {
        for reason in [StopReason::Interrupted, StopReason::SupervisorRestartOrphan] {
            assert_eq!(StopReason::from_storage(reason.as_str()), Some(reason));
            assert_eq!(serde_json::to_value(reason).unwrap(), reason.as_str());
        }
        assert_eq!(StopReason::from_storage("user_stopped"), None);
        let served = ServedStopReason::Interrupted;
        assert_eq!(ServedStopReason::from_storage(served.as_str()), Some(served));
        assert_eq!(serde_json::to_value(served).unwrap(), StopReason::Interrupted.as_str());
        // The orphan path's reason is history only; a row never serves it.
        assert_eq!(ServedStopReason::from_storage(StopReason::SupervisorRestartOrphan.as_str()), None);
    }
}
