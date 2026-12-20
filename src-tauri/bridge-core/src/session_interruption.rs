use crate::{
    session_forest::{self, EntryKind, ForestError},
    BridgeError,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};

pub(crate) fn turn_was_open(status: &str) -> bool {
    matches!(status, "working" | "waiting")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServedStopReason {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    Interrupted,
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

pub const INTERRUPTED_WARNING: &str = "Bridge closed before this chat's last turn finished. Files it was changing may be half-written.";

pub(crate) fn install_store(connection: &mut Connection) -> Result<(), BridgeError> {
    if column_installed(connection)? && trigger_installed(connection)? {
        return Ok(());
    }
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    crate::store::add_column_if_missing(&transaction, "sessions", "stop_reason", "TEXT")?;
    if !trigger_installed(&transaction)? {
        transaction.execute_batch(&format!("DROP TRIGGER IF EXISTS {CLEAR_TRIGGER}; {CLEAR_TRIGGER_SQL};"))?;
    }
    transaction.commit()?;
    Ok(())
}

const CLEAR_TRIGGER: &str = "sessions_stop_reason_clears_on_turn";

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
    for session_id in &chats {
        let transaction = Transaction::new_unchecked(connection, TransactionBehavior::Immediate)?;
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
        assert_eq!(ServedStopReason::from_storage(StopReason::SupervisorRestartOrphan.as_str()), None);
    }
}
