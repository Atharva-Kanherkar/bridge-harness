use chrono::Utc;
use rusqlite::{params, Connection};
use uuid::Uuid;

pub use bridge_protocol::messages::InputDisposition;

use crate::{slash, BridgeError};

pub const STATE_QUEUED: &str = "queued";
pub const STATE_CLAIMING: &str = "claiming";
pub const STATE_DELIVERED: &str = "delivered";
pub const STATE_ABANDONED: &str = "abandoned";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedInput {
    pub id: String,
    pub sequence: i64,
    pub session_id: String,
    pub provider_text: String,
    pub display_text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputRoute {
    NewTurn,
    Steer,
    Queue,
}

impl InputRoute {
    pub const fn disposition(self) -> InputDisposition {
        match self {
            Self::NewTurn => InputDisposition::StartedNewTurn,
            Self::Steer => InputDisposition::SteeredActiveTurn,
            Self::Queue => InputDisposition::QueuedForPhaseBoundary,
        }
    }
}

pub const fn route(turn_active: bool, adapter_supports_steering: bool) -> InputRoute {
    if !turn_active {
        InputRoute::NewTurn
    } else if adapter_supports_steering {
        InputRoute::Steer
    } else {
        InputRoute::Queue
    }
}

pub const fn interrupts_active_turn(is_worker: bool, turn_active: bool, checkpointing: bool) -> bool {
    !is_worker && turn_active && !checkpointing
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerSteerRefusal {
    AlreadyReported,
    Checkpointing,
    NotRunning,
}

impl WorkerSteerRefusal {
    pub const fn message(self) -> &'static str {
        match self {
            Self::AlreadyReported => {
                "This worker already reported its typed result, so guidance cannot reach it. Ask the orchestrator to delegate a follow-up."
            }
            Self::Checkpointing => {
                "This worker is checkpointing its context. Steer it once the checkpoint finishes."
            }
            Self::NotRunning => {
                "This worker is not running. Workers are started by the worker pool, not by a message."
            }
        }
    }
}

pub fn worker_steer_gate(
    result_status: &str,
    lifecycle_state: &str,
    has_live_runtime: bool,
) -> Result<(), WorkerSteerRefusal> {
    if result_status == "reported" {
        return Err(WorkerSteerRefusal::AlreadyReported);
    }
    if lifecycle_state == "checkpointing" {
        return Err(WorkerSteerRefusal::Checkpointing);
    }
    if !has_live_runtime {
        return Err(WorkerSteerRefusal::NotRunning);
    }
    Ok(())
}

pub const fn requires_idle_session(dispatch: &slash::SlashDispatch) -> bool {
    matches!(
        dispatch,
        slash::SlashDispatch::Usage
            | slash::SlashDispatch::Voice
            | slash::SlashDispatch::Compact { .. }
            | slash::SlashDispatch::Clear
            | slash::SlashDispatch::Unsupported { .. }
    )
}

pub fn enqueue(
    db: &Connection,
    session_id: &str,
    provider_text: &str,
    display_text: &str,
) -> Result<QueuedInput, BridgeError> {
    let id = Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO queued_session_input
            (id,session_id,provider_text,display_text,state,created_at)
         VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            id,
            session_id,
            provider_text,
            display_text,
            STATE_QUEUED,
            Utc::now().to_rfc3339()
        ],
    )?;
    let sequence = db.query_row(
        "SELECT sequence FROM queued_session_input WHERE id=?1",
        params![id],
        |row| row.get(0),
    )?;
    Ok(QueuedInput {
        id,
        sequence,
        session_id: session_id.to_owned(),
        provider_text: provider_text.to_owned(),
        display_text: display_text.to_owned(),
    })
}

pub fn enqueue_steer(
    db: &Connection,
    session_id: &str,
    provider_text: &str,
    display_text: &str,
) -> Result<QueuedInput, BridgeError> {
    let id = Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO queued_session_input
            (sequence,id,session_id,provider_text,display_text,state,created_at)
         VALUES(
            COALESCE((SELECT MAX(sequence) FROM queued_session_input WHERE sequence<0), ?7) + 1,
            ?1,?2,?3,?4,?5,?6)",
        params![
            id,
            session_id,
            provider_text,
            display_text,
            STATE_QUEUED,
            Utc::now().to_rfc3339(),
            STEER_SEQUENCE_FLOOR
        ],
    )?;
    let sequence = db.query_row(
        "SELECT sequence FROM queued_session_input WHERE id=?1",
        params![id],
        |row| row.get(0),
    )?;
    Ok(QueuedInput {
        id,
        sequence,
        session_id: session_id.to_owned(),
        provider_text: provider_text.to_owned(),
        display_text: display_text.to_owned(),
    })
}

const STEER_SEQUENCE_FLOOR: i64 = -(1 << 62);

pub fn next_queued(db: &Connection, session_id: &str) -> Result<Option<QueuedInput>, BridgeError> {
    let row = db
        .query_row(
            "SELECT id,sequence,session_id,provider_text,display_text
             FROM queued_session_input
             WHERE session_id=?1 AND state=?2
             ORDER BY sequence LIMIT 1",
            params![session_id, STATE_QUEUED],
            |row| {
                Ok(QueuedInput {
                    id: row.get(0)?,
                    sequence: row.get(1)?,
                    session_id: row.get(2)?,
                    provider_text: row.get(3)?,
                    display_text: row.get(4)?,
                })
            },
        )
        .ok();
    Ok(row)
}

pub fn claim(db: &Connection, id: &str) -> Result<bool, BridgeError> {
    let changed = db.execute(
        "UPDATE queued_session_input SET state=?2 WHERE id=?1 AND state=?3",
        params![id, STATE_CLAIMING, STATE_QUEUED],
    )?;
    Ok(changed == 1)
}

pub fn mark_delivered(db: &Connection, id: &str) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE queued_session_input SET state=?2,delivered_at=?3 WHERE id=?1 AND state=?4",
        params![
            id,
            STATE_DELIVERED,
            Utc::now().to_rfc3339(),
            STATE_CLAIMING
        ],
    )?;
    Ok(())
}

pub fn release(db: &Connection, id: &str) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE queued_session_input SET state=?2 WHERE id=?1 AND state=?3",
        params![id, STATE_QUEUED, STATE_CLAIMING],
    )?;
    Ok(())
}

pub fn sessions_with_queued_input(db: &Connection) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT DISTINCT session_id FROM queued_session_input WHERE state=?1 ORDER BY session_id",
    )?;
    let rows = statement
        .query_map(params![STATE_QUEUED], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn pending_count(db: &Connection, session_id: &str) -> Result<i64, BridgeError> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM queued_session_input WHERE session_id=?1 AND state=?2",
        params![session_id, STATE_QUEUED],
        |row| row.get(0),
    )?)
}

pub fn recover_claimed(db: &Connection) -> Result<Vec<QueuedInput>, BridgeError> {
    let stranded = {
        let mut statement = db.prepare(
            "SELECT id,sequence,session_id,provider_text,display_text
             FROM queued_session_input WHERE state=?1 ORDER BY sequence",
        )?;
        let rows = statement
            .query_map(params![STATE_CLAIMING], |row| {
                Ok(QueuedInput {
                    id: row.get(0)?,
                    sequence: row.get(1)?,
                    session_id: row.get(2)?,
                    provider_text: row.get(3)?,
                    display_text: row.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    if !stranded.is_empty() {
        db.execute(
            "UPDATE queued_session_input SET state=?1 WHERE state=?2",
            params![STATE_ABANDONED, STATE_CLAIMING],
        )?;
    }
    Ok(stranded)
}

pub fn discard_for_session(db: &Connection, session_id: &str) -> Result<Vec<String>, BridgeError> {
    let ids = {
        let mut statement = db.prepare(
            "SELECT id FROM queued_session_input
             WHERE session_id=?1 AND state IN (?2,?3) ORDER BY sequence",
        )?;
        let rows = statement
            .query_map(params![session_id, STATE_QUEUED, STATE_CLAIMING], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    if !ids.is_empty() {
        db.execute(
            "UPDATE queued_session_input SET state=?2 WHERE session_id=?1 AND state IN (?3,?4)",
            params![
                session_id,
                STATE_ABANDONED,
                STATE_QUEUED,
                STATE_CLAIMING
            ],
        )?;
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE queued_session_input (
                sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                id TEXT NOT NULL UNIQUE,
                session_id TEXT NOT NULL,
                provider_text TEXT NOT NULL,
                display_text TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('queued','claiming','delivered','abandoned')),
                created_at TEXT NOT NULL,
                delivered_at TEXT
            );",
        )
        .unwrap();
        db
    }

    #[test]
    fn a_chat_send_mid_turn_stops_the_turn_but_a_worker_or_checkpoint_does_not() {
        assert!(interrupts_active_turn(false, true, false));
        assert!(!interrupts_active_turn(false, false, false));
        assert!(!interrupts_active_turn(true, true, false));
        assert!(!interrupts_active_turn(false, true, true));
    }

    #[test]
    fn route_never_starts_a_second_turn_against_a_busy_provider() {
        assert_eq!(route(false, false), InputRoute::NewTurn);
        assert_eq!(route(false, true), InputRoute::NewTurn);
        assert_eq!(route(true, true), InputRoute::Steer);
        assert_eq!(route(true, false), InputRoute::Queue);
        assert_eq!(
            route(true, false).disposition(),
            InputDisposition::QueuedForPhaseBoundary
        );
        assert_eq!(
            route(true, true).disposition(),
            InputDisposition::SteeredActiveTurn
        );
        assert_eq!(
            route(false, false).disposition(),
            InputDisposition::StartedNewTurn
        );
    }

    #[test]
    fn worker_steer_gate_refuses_a_reported_worker_and_a_dead_one() {
        assert_eq!(
            worker_steer_gate("reported", "working", true),
            Err(WorkerSteerRefusal::AlreadyReported),
            "a reported result is final; guidance cannot rewrite it"
        );
        assert_eq!(
            worker_steer_gate("pending", "checkpointing", true),
            Err(WorkerSteerRefusal::Checkpointing)
        );
        assert_eq!(
            worker_steer_gate("pending", "working", false),
            Err(WorkerSteerRefusal::NotRunning),
            "a send must never be the thing that launches a worker"
        );
        assert_eq!(
            worker_steer_gate("reported", "completed", false),
            Err(WorkerSteerRefusal::AlreadyReported)
        );
        assert_eq!(worker_steer_gate("pending", "working", true), Ok(()));
        assert_eq!(worker_steer_gate("pending", "waiting", true), Ok(()));
    }

    #[test]
    fn worker_steer_uses_the_same_route_table_as_any_other_session() {
        assert!(worker_steer_gate("pending", "working", true).is_ok());
        assert_eq!(route(true, true), InputRoute::Steer);
        assert_eq!(route(true, false), InputRoute::Queue);
        assert_eq!(route(false, true), InputRoute::NewTurn);
    }

    #[test]
    fn session_control_commands_are_the_ones_that_need_an_idle_session() {
        assert!(requires_idle_session(&slash::SlashDispatch::Clear));
        assert!(requires_idle_session(&slash::SlashDispatch::Usage));
        assert!(requires_idle_session(&slash::SlashDispatch::Compact {
            focus: None
        }));
        assert!(requires_idle_session(&slash::SlashDispatch::Unsupported {
            name: "resume".into(),
            harness: "Codex".into(),
        }));
        assert!(!requires_idle_session(&slash::SlashDispatch::Forward {
            text: "keep going".into()
        }));
        assert!(!requires_idle_session(&slash::SlashDispatch::Expand {
            text: "expanded skill".into()
        }));
    }

    #[test]
    fn queued_input_is_delivered_exactly_once_under_concurrent_drains() {
        let db = db();
        let queued = enqueue(&db, "s-1", "provider", "display").unwrap();
        assert_eq!(pending_count(&db, "s-1").unwrap(), 1);

        assert!(claim(&db, &queued.id).unwrap());
        assert!(
            !claim(&db, &queued.id).unwrap(),
            "a second drain must not win an already-claimed row"
        );
        mark_delivered(&db, &queued.id).unwrap();

        assert_eq!(next_queued(&db, "s-1").unwrap(), None);
        assert_eq!(pending_count(&db, "s-1").unwrap(), 0);
        assert!(!claim(&db, &queued.id).unwrap());
    }

    #[test]
    fn a_steer_runs_before_ordinary_follow_ups_and_after_earlier_steers() {
        let db = db();
        let follow_up = enqueue(&db, "s-1", "follow", "follow").unwrap();
        let first = enqueue_steer(&db, "s-1", "a", "a").unwrap();
        let second = enqueue_steer(&db, "s-1", "b", "b").unwrap();
        for expected in [&first, &second, &follow_up] {
            let next = next_queued(&db, "s-1").unwrap().unwrap();
            assert_eq!(next.id, expected.id);
            assert!(claim(&db, &next.id).unwrap());
            mark_delivered(&db, &next.id).unwrap();
        }
        assert!(enqueue(&db, "s-1", "later", "later").unwrap().sequence > follow_up.sequence);
    }

    #[test]
    fn queued_input_keeps_submission_order_and_survives_a_failed_write() {
        let db = db();
        let first = enqueue(&db, "s-1", "one", "one").unwrap();
        let second = enqueue(&db, "s-1", "two", "two").unwrap();
        assert!(first.sequence < second.sequence);

        assert_eq!(next_queued(&db, "s-1").unwrap().unwrap().id, first.id);
        assert!(claim(&db, &first.id).unwrap());
        release(&db, &first.id).unwrap();
        assert_eq!(next_queued(&db, "s-1").unwrap().unwrap().id, first.id);

        assert!(claim(&db, &first.id).unwrap());
        mark_delivered(&db, &first.id).unwrap();
        assert_eq!(next_queued(&db, "s-1").unwrap().unwrap().id, second.id);
    }

    #[test]
    fn queued_input_outlives_the_process_that_accepted_it() {
        let db = db();
        enqueue(&db, "s-1", "after restart", "after restart").unwrap();
        enqueue(&db, "s-2", "other session", "other session").unwrap();

        assert_eq!(
            sessions_with_queued_input(&db).unwrap(),
            vec!["s-1".to_owned(), "s-2".to_owned()]
        );
        assert_eq!(
            next_queued(&db, "s-1").unwrap().unwrap().provider_text,
            "after restart"
        );
    }

    #[test]
    fn a_row_claimed_by_a_dead_process_is_surfaced_not_silently_resent() {
        let db = db();
        let queued = enqueue(&db, "s-1", "mid-write", "mid-write").unwrap();
        assert!(claim(&db, &queued.id).unwrap());

        let stranded = recover_claimed(&db).unwrap();
        assert_eq!(stranded.len(), 1);
        assert_eq!(stranded[0].id, queued.id);
        assert_eq!(next_queued(&db, "s-1").unwrap(), None);
        assert!(recover_claimed(&db).unwrap().is_empty());
    }

    #[test]
    fn discarding_a_session_clears_only_its_own_waiting_input() {
        let db = db();
        enqueue(&db, "s-1", "mine", "mine").unwrap();
        enqueue(&db, "s-2", "theirs", "theirs").unwrap();

        assert_eq!(discard_for_session(&db, "s-1").unwrap().len(), 1);
        assert_eq!(next_queued(&db, "s-1").unwrap(), None);
        assert!(next_queued(&db, "s-2").unwrap().is_some());
    }
}
