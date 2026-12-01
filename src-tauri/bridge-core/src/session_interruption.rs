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
//! and in `sessions.stop_reason`, served as `Session.stopReason`.

use crate::{
    session_forest::{self, EntryKind},
    BridgeError,
};
use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};

/// The reasons a startup step records on a chat it ended.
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

pub const INTERRUPTED_WARNING: &str = "Bridge closed while this chat was working. The last turn did not finish, and files it was changing may be half-written.";

/// The `sessions.stop_reason` column. Added the version-less way, like the
/// other nullable session columns `store::open` installs. A new turn clears it:
/// the trigger fires when a turn id is set, and every launch clears it too.
pub(crate) fn install_store(connection: &mut Connection) -> Result<(), BridgeError> {
    let transaction = connection.transaction()?;
    crate::store::add_column_if_missing(&transaction, "sessions", "stop_reason", "TEXT")?;
    transaction.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS sessions_stop_reason_clears_on_turn
         AFTER UPDATE OF active_turn_id ON sessions
         WHEN NEW.active_turn_id IS NOT NULL AND NEW.stop_reason IS NOT NULL
         BEGIN UPDATE sessions SET stop_reason=NULL WHERE id=NEW.id; END;",
    )?;
    transaction.commit()?;
    Ok(())
}

/// End every chat found `working` or `waiting` when the store opens: one
/// `session.status` history entry with the reason `interrupted` and the
/// warning, then the status `stopped` with the reason kept on the row. Chats in
/// any other state are untouched, so a chat a person stopped, or one already
/// stopped by an earlier open, never gains the mark. Returns how many chats
/// were marked.
pub(crate) fn mark_interrupted_at_open(connection: &Connection, now: &str) -> Result<usize, BridgeError> {
    let chats = {
        let mut statement = connection.prepare(
            "SELECT id,status,active_turn_id FROM sessions WHERE status IN ('working','waiting') ORDER BY started_at,id",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    // One transaction per chat, like the supervisor's orphan path: the entry
    // and the status change commit together or not at all.
    for (session_id, from, turn_id) in &chats {
        let transaction = connection.unchecked_transaction()?;
        mark_one(&transaction, session_id, from, turn_id.as_deref(), now)?;
        transaction.commit()?;
    }
    Ok(chats.len())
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
    // A history that cannot take the entry (a head pointing at another chat's
    // entry) must not keep Bridge from opening: the chat is still stopped and
    // marked, and the failure is on the audit feed.
    if let Err(error) =
        session_forest::append_in_transaction(transaction, session_id, EntryKind::SessionStatus, payload)
    {
        transaction.execute(
            "INSERT INTO events(source,kind,entity_id,body,created_at) VALUES('store','session.interrupted_entry_failed',?1,?2,?3)",
            params![session_id, error.to_string(), now],
        )?;
    }
    transaction.execute(
        "UPDATE sessions SET status='stopped',ended_at=?2,active_turn_id=NULL,stop_reason=?3 WHERE id=?1",
        params![session_id, now, reason.as_str()],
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
        assert_eq!(session.stop_reason, Some(StopReason::Interrupted));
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

    #[test]
    fn the_reason_is_served_only_while_the_chat_is_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        seed(&path);
        let db = store::open(&path).unwrap();
        // Restart recovery walks a worker through other states without a turn.
        db.execute("UPDATE sessions SET status='checkpointing' WHERE id='worker-a'", []).unwrap();
        let served = |db: &Connection| store::state(db).unwrap().sessions.into_iter().find(|s| s.id == "worker-a").unwrap().stop_reason;
        assert_eq!(served(&db), None);
        db.execute("UPDATE sessions SET status='stopped' WHERE id='worker-a'", []).unwrap();
        assert_eq!(served(&db), Some(StopReason::Interrupted));
    }

    #[test]
    fn reasons_round_trip_through_storage() {
        for reason in [StopReason::Interrupted, StopReason::SupervisorRestartOrphan] {
            assert_eq!(StopReason::from_storage(reason.as_str()), Some(reason));
            assert_eq!(serde_json::to_value(reason).unwrap(), reason.as_str());
        }
        assert_eq!(StopReason::from_storage("user_stopped"), None);
    }
}
