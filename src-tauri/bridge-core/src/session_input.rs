//! The active-turn input contract.
//!
//! A user typing into a working agent is supervision, not a race. Bridge has
//! exactly three answers, and this module owns the durable state and the pure
//! policy behind them:
//!
//! - nothing is running → start a normal turn;
//! - a chat's own turn is running → stop it and start a new turn with the
//!   text, on every provider ([`interrupts_active_turn`]);
//! - a worker's turn is running and the provider takes input natively → steer
//!   it;
//! - otherwise → queue the text durably and deliver it at the next phase
//!   boundary, exactly once.
//!
//! The queue is SQLite, not a field on a runtime struct, because a reconnect or
//! a daemon restart must not lose what the user typed — and a replayed drain
//! must not deliver it twice.

use chrono::Utc;
use rusqlite::{params, Connection};
use uuid::Uuid;

pub use bridge_protocol::messages::InputDisposition;

use bridge_protocol::messages::TurnImage;

use crate::{slash, BridgeError};

/// Waiting for a phase boundary.
pub const STATE_QUEUED: &str = "queued";
/// Claimed by one drain and being written to the provider right now. The
/// compare-and-swap into this state is what makes delivery exactly-once.
pub const STATE_CLAIMING: &str = "claiming";
pub const STATE_DELIVERED: &str = "delivered";
/// Claimed but never confirmed — the process died mid-write. Redelivering could
/// duplicate and dropping silently could lose, so the row is surfaced instead.
pub const STATE_ABANDONED: &str = "abandoned";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedInput {
    pub id: String,
    pub sequence: i64,
    pub session_id: String,
    /// What goes to the provider: sanitized, slash-expanded, with any `@file`
    /// context already appended at submission time.
    pub provider_text: String,
    /// What the transcript shows the user.
    pub display_text: String,
}

/// What Bridge should do with submitted input, decided from durable state and
/// advertised capability alone.
///
/// Pure on purpose: the same decision has to be reachable from a test without a
/// live provider, and every caller has to get the same answer.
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

/// Never "send another turn and hope": a provider that cannot take input
/// mid-turn gets the queue, not a second `turn/start`.
pub const fn route(turn_active: bool, adapter_supports_steering: bool) -> InputRoute {
    if !turn_active {
        InputRoute::NewTurn
    } else if adapter_supports_steering {
        InputRoute::Steer
    } else {
        InputRoute::Queue
    }
}

/// Whether a submit should stop the turn in flight before it is delivered.
///
/// A person typing into their own chat mid-turn means "stop and do this
/// instead". Folding the words into the running turn only reaches the model at
/// the provider's next input boundary, and queueing waits for the whole turn,
/// so both read as Bridge ignoring them. Stopping is the one behaviour every
/// provider can honour the same way.
///
/// A worker keeps steering: its turn is the orchestrator's objective, and a
/// human amends it rather than replacing it. A checkpoint is never cut short,
/// because a half-written compaction is worse than a short wait.
pub const fn interrupts_active_turn(is_worker: bool, turn_active: bool, checkpointing: bool) -> bool {
    !is_worker && turn_active && !checkpointing
}

/// Why a worker would not take what a human typed.
///
/// A worker is not a chat, but it is also not deaf. Only three states make user
/// input meaningless or actively harmful; in every other state the worker routes
/// through the same table as any other session. Each variant names itself so the
/// person typing learns why their words went nowhere instead of reading one
/// blanket refusal about the worker pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerSteerRefusal {
    /// The typed result is already reported. Nothing said now can change it, and
    /// pretending otherwise would leave the user believing they redirected work
    /// that had already been handed to the orchestrator.
    AlreadyReported,
    /// Bridge's own checkpoint turn owns the provider. User text landing inside
    /// it would be folded into the checkpoint summary rather than the objective.
    Checkpointing,
    /// No live provider process. A worker is launched by the policy-controlled
    /// pool, never resumed as a side effect of somebody sending a message.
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

/// Whether a worker can take user guidance at all, decided from durable state
/// and adapter liveness alone.
///
/// Separate from [`route`] on purpose: this answers "may these words reach this
/// worker", and `route` answers "how". Keeping them apart is what stops a
/// worker-specific routing table from growing beside the general one.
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

/// Session-control commands rewrite the session itself — they drop the provider
/// process, start a checkpoint turn, or reset history. None of that is safe to
/// do underneath a running turn, so they need an idle session.
///
/// This lives beside the routing decision so new-turn, steered, and queued input
/// all get the same answer from the same place.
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

/// Queue a steer ahead of every ordinary follow-up.
///
/// The person asked for this to run next, so it must not wait behind a
/// worker's report or an earlier follow-up. Steers sit in the negative
/// sequence range, in submission order among themselves, which keeps
/// `next_queued` a plain `ORDER BY sequence`.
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

/// Where steers start counting. Far enough below zero that the range never
/// reaches ordinary rows.
const STEER_SEQUENCE_FLOOR: i64 = -(1 << 62);

/// The oldest waiting row for a session, in submission order.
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

/// Take ownership of one row. Returns false when someone else already has it,
/// which is exactly what stops a replayed or concurrent drain from delivering
/// the same follow-up twice.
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

/// Hand a claimed row back to the queue after a failed write, so a transient
/// adapter error postpones the follow-up instead of eating it.
pub fn release(db: &Connection, id: &str) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE queued_session_input SET state=?2 WHERE id=?1 AND state=?3",
        params![id, STATE_QUEUED, STATE_CLAIMING],
    )?;
    Ok(())
}

/// Move one waiting row to the front of its session's queue, as if it had been
/// sent with Steer. The row keeps its id, so the transcript entry and the
/// client's fold still name it. A row that is not `queued` any more stays put:
/// false tells the caller a drain or a removal already took it.
pub fn promote(db: &Connection, session_id: &str, id: &str) -> Result<bool, BridgeError> {
    let changed = db.execute(
        "UPDATE queued_session_input
         SET sequence=COALESCE((SELECT MAX(sequence) FROM queued_session_input WHERE sequence<0), ?4) + 1
         WHERE id=?1 AND session_id=?2 AND state=?3",
        params![id, session_id, STATE_QUEUED, STEER_SEQUENCE_FLOOR],
    )?;
    Ok(changed == 1)
}

/// Whether a waiting row already sits in the steer range, so a second Send now
/// does not interrupt the same turn twice.
pub fn is_at_front(db: &Connection, id: &str) -> Result<bool, BridgeError> {
    Ok(db
        .query_row(
            "SELECT sequence<0 FROM queued_session_input WHERE id=?1 AND state=?2",
            params![id, STATE_QUEUED],
            |row| row.get::<_, bool>(0),
        )
        .unwrap_or(false))
}

/// The state of one row, or `None` when the session holds no such row.
pub fn state_of(db: &Connection, session_id: &str, id: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT state FROM queued_session_input WHERE id=?1 AND session_id=?2",
            params![id, session_id],
            |row| row.get::<_, String>(0),
        )
        .ok())
}

/// Drop one waiting row. The same compare-and-swap as [`claim`], so a removal
/// and a drain that race end with exactly one of them owning the row.
pub fn discard_one(db: &Connection, session_id: &str, id: &str) -> Result<bool, BridgeError> {
    let changed = db.execute(
        "UPDATE queued_session_input SET state=?4 WHERE id=?1 AND session_id=?2 AND state=?3",
        params![id, session_id, STATE_QUEUED, STATE_ABANDONED],
    )?;
    Ok(changed == 1)
}

/// Sessions holding waiting input. The maintenance sweep uses this to find work
/// after a reconnect, when no turn-completion event is coming.
pub fn sessions_with_queued_input(db: &Connection) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare_cached(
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

/// Startup recovery for rows claimed by a process that died before confirming
/// the write. Redelivery could duplicate and silence could lose, so they are
/// marked abandoned and returned for the caller to surface.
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

/// Drop a session's waiting input, returning the rows that were dropped.
///
/// `/clear` and session teardown mean the conversation the follow-up belonged to
/// is gone. The ids come back so the caller can record one durable row per
/// dropped follow-up — the client folds those rows to decide what is still
/// waiting, and a summary count would not tell it which.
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

/// The most image data, in base64 characters, that one session may hold in
/// its queue at a time. The bytes wait in SQLite until delivery, and a
/// forgotten queue should not grow the database without bound.
pub const MAX_QUEUED_IMAGE_BYTES: usize = 64 * 1024 * 1024;

/// The images of queued input, beside the text row. Rows go when their input
/// is delivered, abandoned or deleted, so the bytes never outlive the message.
pub(crate) fn install_images(db: &Connection) -> Result<(), BridgeError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS queued_session_input_image (
            input_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            media_type TEXT NOT NULL,
            base64_data TEXT NOT NULL,
            PRIMARY KEY (input_id, position)
        );
        CREATE TRIGGER IF NOT EXISTS queued_session_input_image_settled
        AFTER UPDATE OF state ON queued_session_input
        WHEN NEW.state IN ('delivered','abandoned')
        BEGIN
            DELETE FROM queued_session_input_image WHERE input_id=NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS queued_session_input_image_deleted
        AFTER DELETE ON queued_session_input
        BEGIN
            DELETE FROM queued_session_input_image WHERE input_id=OLD.id;
        END;",
    )?;
    Ok(())
}

/// Why a session's queue cannot take these images, if it cannot.
pub fn queued_image_room(db: &Connection, session_id: &str, images: &[TurnImage]) -> Result<Option<&'static str>, BridgeError> {
    if images.is_empty() {
        return Ok(None);
    }
    let waiting: i64 = db.query_row(
        "SELECT COALESCE(SUM(LENGTH(i.base64_data)),0)
         FROM queued_session_input_image i JOIN queued_session_input q ON q.id=i.input_id
         WHERE q.session_id=?1 AND q.state IN (?2,?3)",
        params![session_id, STATE_QUEUED, STATE_CLAIMING],
        |row| row.get(0),
    )?;
    let adding: usize = images.iter().map(|image| image.base64_data.len()).sum();
    if usize::try_from(waiting).unwrap_or(usize::MAX).saturating_add(adding) > MAX_QUEUED_IMAGE_BYTES {
        return Ok(Some(
            "The queued images for this chat are too large to hold until the current step finishes. Send fewer or smaller images, or wait and send them then.",
        ));
    }
    Ok(None)
}

/// Keep a queued input's images, in the order they were attached.
pub fn store_images(db: &Connection, input_id: &str, images: &[TurnImage]) -> Result<(), BridgeError> {
    let mut statement = db.prepare_cached(
        "INSERT INTO queued_session_input_image(input_id,position,media_type,base64_data) VALUES(?1,?2,?3,?4)",
    )?;
    for (position, image) in images.iter().enumerate() {
        statement.execute(params![input_id, position as i64, image.media_type, image.base64_data])?;
    }
    Ok(())
}

/// A queued input's images, in the order they were attached. Empty for text
/// and for rows queued before images could be.
pub fn queued_images(db: &Connection, input_id: &str) -> Result<Vec<TurnImage>, BridgeError> {
    let mut statement = db.prepare_cached(
        "SELECT media_type,base64_data FROM queued_session_input_image WHERE input_id=?1 ORDER BY position",
    )?;
    let rows = statement
        .query_map(params![input_id], |row| {
            Ok(TurnImage { media_type: row.get(0)?, base64_data: row.get(1)? })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Give up a claimed row that can no longer be delivered as it was written.
pub fn abandon_claimed(db: &Connection, id: &str) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE queued_session_input SET state=?2 WHERE id=?1 AND state=?3",
        params![id, STATE_ABANDONED, STATE_CLAIMING],
    )?;
    Ok(())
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
        install_images(&db).unwrap();
        db
    }

    fn image(data: &str) -> TurnImage {
        TurnImage { media_type: "image/png".into(), base64_data: data.into() }
    }

    #[test]
    fn images_come_back_in_attachment_order() {
        let db = db();
        let queued = enqueue(&db, "s", "look", "look").unwrap();
        store_images(&db, &queued.id, &[image("b"), image("a"), image("c")]).unwrap();

        let data: Vec<String> = queued_images(&db, &queued.id).unwrap().into_iter().map(|image| image.base64_data).collect();

        assert_eq!(data, ["b", "a", "c"]);
    }

    #[test]
    fn text_only_rows_have_no_images() {
        let db = db();
        let queued = enqueue(&db, "s", "plain", "plain").unwrap();

        assert!(queued_images(&db, &queued.id).unwrap().is_empty());
    }

    #[test]
    fn images_are_deleted_when_their_row_is_delivered_abandoned_or_deleted() {
        let db = db();
        let delivered = enqueue(&db, "s", "1", "1").unwrap();
        let recovered = enqueue(&db, "s", "2", "2").unwrap();
        let deleted = enqueue(&db, "s", "3", "3").unwrap();
        let waiting = enqueue(&db, "s", "4", "4").unwrap();
        for row in [&delivered, &recovered, &deleted, &waiting] {
            store_images(&db, &row.id, &[image("x")]).unwrap();
        }

        assert!(claim(&db, &delivered.id).unwrap());
        mark_delivered(&db, &delivered.id).unwrap();
        assert!(claim(&db, &recovered.id).unwrap());
        recover_claimed(&db).unwrap();
        db.execute("DELETE FROM queued_session_input WHERE id=?1", [&deleted.id]).unwrap();

        for row in [&delivered, &recovered, &deleted] {
            assert!(queued_images(&db, &row.id).unwrap().is_empty(), "{}", row.display_text);
        }
        assert_eq!(queued_images(&db, &waiting.id).unwrap().len(), 1, "waiting rows keep theirs");
    }

    #[test]
    fn a_released_row_keeps_its_images() {
        let db = db();
        let queued = enqueue(&db, "s", "retry", "retry").unwrap();
        store_images(&db, &queued.id, &[image("x")]).unwrap();

        assert!(claim(&db, &queued.id).unwrap());
        release(&db, &queued.id).unwrap();

        assert_eq!(queued_images(&db, &queued.id).unwrap().len(), 1);
    }

    #[test]
    fn the_image_budget_counts_only_waiting_rows_of_the_session() {
        let db = db();
        let half = MAX_QUEUED_IMAGE_BYTES / 2;
        let waiting = enqueue(&db, "s", "1", "1").unwrap();
        store_images(&db, &waiting.id, &[image(&"a".repeat(half))]).unwrap();
        let other = enqueue(&db, "other", "2", "2").unwrap();
        store_images(&db, &other.id, &[image(&"a".repeat(half))]).unwrap();

        assert!(queued_image_room(&db, "s", &[image(&"a".repeat(half))]).unwrap().is_none());
        assert!(queued_image_room(&db, "s", &[image(&"a".repeat(half + 1))]).unwrap().is_some());
        assert!(claim(&db, &waiting.id).unwrap());
        mark_delivered(&db, &waiting.id).unwrap();
        assert!(queued_image_room(&db, "s", &[image(&"a".repeat(MAX_QUEUED_IMAGE_BYTES))]).unwrap().is_none());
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
        // The reported check outranks liveness: a worker whose process is gone
        // *and* whose result is in should say the useful thing.
        assert_eq!(
            worker_steer_gate("reported", "completed", false),
            Err(WorkerSteerRefusal::AlreadyReported)
        );
        assert_eq!(worker_steer_gate("pending", "working", true), Ok(()));
        assert_eq!(worker_steer_gate("pending", "waiting", true), Ok(()));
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

        // Two drains race for the same row; the compare-and-swap picks one.
        assert!(claim(&db, &queued.id).unwrap());
        assert!(
            !claim(&db, &queued.id).unwrap(),
            "a second drain must not win an already-claimed row"
        );
        mark_delivered(&db, &queued.id).unwrap();

        assert_eq!(next_queued(&db, "s-1").unwrap(), None);
        assert_eq!(pending_count(&db, "s-1").unwrap(), 0);
        // A replayed drain after delivery finds nothing to send.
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
        // Ordinary rows keep counting up from where they were.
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
        // The adapter write failed: the follow-up goes back to the front of the
        // queue rather than being lost.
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

        // A restart re-reads durable state; nothing was held in memory.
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
        // Neither redelivered (would duplicate) nor dropped quietly.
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

    fn drain_order(db: &Connection, session_id: &str) -> Vec<String> {
        let mut order = Vec::new();
        while let Some(next) = next_queued(db, session_id).unwrap() {
            assert!(claim(db, &next.id).unwrap());
            mark_delivered(db, &next.id).unwrap();
            order.push(next.display_text);
        }
        order
    }

    #[test]
    fn promoting_a_later_follow_up_runs_it_next_and_keeps_the_others_in_order() {
        let db = db();
        enqueue(&db, "s-1", "one", "one").unwrap();
        enqueue(&db, "s-1", "two", "two").unwrap();
        let third = enqueue(&db, "s-1", "three", "three").unwrap();
        enqueue(&db, "s-2", "other", "other").unwrap();
        let rows_before: i64 = db.query_row("SELECT COUNT(*) FROM queued_session_input", [], |row| row.get(0)).unwrap();

        assert!(!is_at_front(&db, &third.id).unwrap());
        assert!(promote(&db, "s-1", &third.id).unwrap());
        assert!(is_at_front(&db, &third.id).unwrap());

        let rows_after: i64 = db.query_row("SELECT COUNT(*) FROM queued_session_input", [], |row| row.get(0)).unwrap();
        assert_eq!(rows_before, rows_after, "the row moves; no second row is inserted");
        assert_eq!(drain_order(&db, "s-1"), ["three", "one", "two"]);
        assert_eq!(drain_order(&db, "s-2"), ["other"]);
    }

    #[test]
    fn a_promoted_follow_up_waits_behind_an_earlier_steer() {
        let db = db();
        let follow_up = enqueue(&db, "s-1", "follow", "follow").unwrap();
        enqueue_steer(&db, "s-1", "steer", "steer").unwrap();
        assert!(promote(&db, "s-1", &follow_up.id).unwrap());
        assert_eq!(drain_order(&db, "s-1"), ["steer", "follow"]);
    }

    #[test]
    fn promotion_refuses_a_claimed_delivered_or_foreign_row() {
        let db = db();
        let claimed = enqueue(&db, "s-1", "claimed", "claimed").unwrap();
        let delivered = enqueue(&db, "s-1", "delivered", "delivered").unwrap();
        let waiting = enqueue(&db, "s-1", "waiting", "waiting").unwrap();
        assert!(claim(&db, &claimed.id).unwrap());
        assert!(claim(&db, &delivered.id).unwrap());
        mark_delivered(&db, &delivered.id).unwrap();

        assert!(!promote(&db, "s-1", &claimed.id).unwrap());
        assert!(!promote(&db, "s-1", &delivered.id).unwrap());
        assert!(!promote(&db, "s-2", &waiting.id).unwrap(), "another session cannot move this row");
        assert!(!promote(&db, "s-1", "missing").unwrap());
        assert_eq!(state_of(&db, "s-1", &delivered.id).unwrap().as_deref(), Some(STATE_DELIVERED));
        assert_eq!(state_of(&db, "s-2", &waiting.id).unwrap(), None);
    }

    #[test]
    fn discarding_one_follow_up_leaves_the_others_in_order() {
        let db = db();
        enqueue(&db, "s-1", "one", "one").unwrap();
        let two = enqueue(&db, "s-1", "two", "two").unwrap();
        enqueue(&db, "s-1", "three", "three").unwrap();

        assert!(discard_one(&db, "s-1", &two.id).unwrap());
        assert!(!discard_one(&db, "s-1", &two.id).unwrap(), "a second removal finds nothing");
        assert_eq!(state_of(&db, "s-1", &two.id).unwrap().as_deref(), Some(STATE_ABANDONED));
        assert_eq!(pending_count(&db, "s-1").unwrap(), 2);
        assert_eq!(drain_order(&db, "s-1"), ["one", "three"]);
    }

    #[test]
    fn discarding_refuses_a_claimed_delivered_or_foreign_row() {
        let db = db();
        let claimed = enqueue(&db, "s-1", "claimed", "claimed").unwrap();
        let delivered = enqueue(&db, "s-1", "delivered", "delivered").unwrap();
        let waiting = enqueue(&db, "s-1", "waiting", "waiting").unwrap();
        assert!(claim(&db, &claimed.id).unwrap());
        assert!(claim(&db, &delivered.id).unwrap());
        mark_delivered(&db, &delivered.id).unwrap();

        assert!(!discard_one(&db, "s-1", &claimed.id).unwrap());
        assert!(!discard_one(&db, "s-1", &delivered.id).unwrap());
        assert!(!discard_one(&db, "s-2", &waiting.id).unwrap());
        assert_eq!(state_of(&db, "s-1", &claimed.id).unwrap().as_deref(), Some(STATE_CLAIMING));
        assert_eq!(state_of(&db, "s-1", &waiting.id).unwrap().as_deref(), Some(STATE_QUEUED));
    }

    #[test]
    fn a_removal_and_a_drain_that_race_end_with_one_owner() {
        let db = db();
        let queued = enqueue(&db, "s-1", "race", "race").unwrap();
        assert!(claim(&db, &queued.id).unwrap());
        assert!(!discard_one(&db, "s-1", &queued.id).unwrap(), "the drain won; the removal is refused");

        let other = enqueue(&db, "s-1", "race again", "race again").unwrap();
        assert!(discard_one(&db, "s-1", &other.id).unwrap());
        assert!(!claim(&db, &other.id).unwrap(), "the removal won; the drain finds nothing");
    }
}
