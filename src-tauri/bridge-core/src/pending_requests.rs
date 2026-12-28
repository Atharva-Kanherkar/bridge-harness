//! Which of an agent's requests still wait on the person.
//!
//! `sessions.status` holds one word, but an agent can have several requests
//! open at once: parallel tool calls each ask on their own. So a path that
//! answers one of them must ask here before it says the chat is working again,
//! and whatever ends a turn or its process must close the ones left, because
//! no provider can take an answer after that.
//!
//! Only provider requests count. A Bridge approval (`approval.requested`: a
//! write scope, a prompt change) is raised at the end of a turn and outlives it.

use crate::agent::NormalizedEvent;
use crate::model::AgentEvent;
use crate::{store, BridgeError};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::collections::HashSet;

/// Requests of `session_id` after `after` that nothing has resolved, oldest first.
fn unresolved(db: &Connection, session_id: &str, after: i64) -> Result<Vec<(i64, String)>, BridgeError> {
    let requests = db
        .prepare_cached(
            "SELECT sequence,kind FROM session_entries
             WHERE session_id=?1 AND kind IN ('permission.requested','question.requested') AND sequence>?2
             ORDER BY sequence",
        )?
        .query_map(params![session_id, after], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<(i64, String)>, _>>()?;
    if requests.is_empty() {
        return Ok(requests);
    }
    // One pass over the answers, not a lookup per request: under Full access a
    // long turn holds hundreds of both, and this runs under the database lock.
    let answered = db
        .prepare_cached(
            "SELECT COALESCE(json_extract(payload,'$.data.requestEventId'),json_extract(payload,'$.requestEventId'))
             FROM session_entries
             WHERE session_id=?1 AND kind IN ('permission.resolved','question.resolved','approval.resolved') AND sequence>?2",
        )?
        .query_map(params![session_id, after], |row| row.get::<_, Option<i64>>(0))?
        .filter_map(|row| row.ok().flatten())
        .collect::<HashSet<_>>();
    Ok(requests.into_iter().filter(|(sequence, _)| !answered.contains(sequence)).collect())
}

/// The requests the running turn still holds open. One from before the last
/// turn end is dead even if nothing closed it, which older histories have.
pub(crate) fn open(db: &Connection, session_id: &str) -> Result<HashSet<i64>, BridgeError> {
    let last_turn_end: i64 = db
        .prepare_cached("SELECT COALESCE(MAX(sequence),0) FROM session_entries WHERE session_id=?1 AND kind='turn.completed'")?
        .query_row(params![session_id], |row| row.get(0))?;
    Ok(unresolved(db, session_id, last_turn_end)?.into_iter().map(|(sequence, _)| sequence).collect())
}

/// Whether the agent still waits on the person. A history that cannot be read
/// says no, which is what every caller assumed before it asked.
pub(crate) fn waits_on_person(db: &Connection, session_id: &str) -> bool {
    open(db, session_id).is_ok_and(|requests| !requests.is_empty())
}

/// Whether history already holds an outcome for `request`. A second answer must
/// not be sent then: a later process may use the same provider id for another
/// request. Nor may a second outcome be written.
pub(crate) fn is_resolved(db: &Connection, session_id: &str, request: i64) -> Result<bool, BridgeError> {
    Ok(db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM session_entries
             WHERE session_id=?1 AND sequence>?2
               AND kind IN ('permission.resolved','question.resolved','approval.resolved')
               AND COALESCE(json_extract(payload,'$.data.requestEventId'),json_extract(payload,'$.requestEventId'))=?2)",
        )?
        .query_row(params![session_id, request], |row| row.get(0))?)
}

/// Whether an answer to `request` is claimed and on its way to the provider.
pub(crate) fn answer_in_flight(db: &Connection, session_id: &str, request: i64) -> bool {
    db.query_row(
        "SELECT status='settling' FROM interaction_resolutions WHERE session_id=?1 AND request_sequence=?2",
        params![session_id, request],
        |row| row.get(0),
    )
    .unwrap_or(false)
}

/// Settle the claim on `request`, if one is still open, with the outcome that
/// history entry `result` records.
pub(crate) fn settle_claim(
    db: &Connection,
    session_id: &str,
    request: i64,
    status: &str,
    result: i64,
) -> Result<(), BridgeError> {
    db.execute(
        "UPDATE interaction_resolutions SET status=?3,result_event_sequence=?4,updated_at=?5
         WHERE session_id=?1 AND request_sequence=?2 AND status='settling'",
        params![session_id, request, status, result, chrono::Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

/// Whether a worker's lifecycle is parked on a request. Only then may it be
/// moved back to working: the lifecycle refuses `working -> working`.
pub(crate) fn worker_is_waiting(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    Ok(db
        .query_row(
            "SELECT lifecycle_state='waiting' FROM worker_runtime WHERE session_id=?1",
            params![session_id],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(false))
}

/// Which requests [`close`] leaves alone.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Closing {
    /// The turn ended by itself. A request whose answer is on its way to the
    /// provider is settled by that answer, a moment from now.
    TurnEnded,
    /// The process is gone or was told to stop. Nothing will settle anything.
    ProcessGone,
}

/// Close every request `session_id` still holds, tagged with why, and return
/// the entries for the caller to publish. Best-effort: callers are teardown
/// paths that must not fail because bookkeeping did.
///
/// It also keeps a later resume, whose process starts a new request-id
/// namespace, from answering a request a dead process left behind.
pub(crate) fn close(db: &Connection, session_id: &str, reason: &str, closing: Closing) -> Vec<AgentEvent> {
    let Ok(transaction) = db.unchecked_transaction() else { return Vec::new() };
    let closed = close_in_transaction(&transaction, session_id, reason, closing);
    if transaction.commit().is_err() {
        return Vec::new();
    }
    closed
}

/// [`close`] for a caller that already holds a transaction. SQLite does not
/// nest them, so the plain one would close nothing there, and say nothing.
pub(crate) fn close_in_transaction(
    db: &Transaction<'_>,
    session_id: &str,
    reason: &str,
    closing: Closing,
) -> Vec<AgentEvent> {
    // Oldest first, so the attention ledger's newest open request is the last
    // to go and none is raised again on the way.
    let Ok(pending) = unresolved(db, session_id, 0) else { return Vec::new() };
    if pending.is_empty() {
        return Vec::new();
    }
    let harness: String = db
        .query_row("SELECT harness FROM sessions WHERE id=?1", params![session_id], |row| row.get(0))
        .unwrap_or_default();
    let mut closed = Vec::new();
    for (sequence, kind) in pending {
        if closing == Closing::TurnEnded && answer_in_flight(db, session_id, sequence) {
            continue;
        }
        let question = kind == "question.requested";
        let mut event = NormalizedEvent::new(if question { "question.resolved" } else { "permission.resolved" });
        event.status = Some(if question { reason } else { "cancelled" }.into());
        event.title = Some(if question { "Question settled" } else { "Approval cancelled" }.into());
        event.data = serde_json::json!({
            "requestEventId": sequence,
            "decision": if question { reason } else { "cancel" },
            "reason": reason,
        });
        let stored = store::session_event_in_transaction(db, session_id, &event, &serde_json::json!({"adapter": harness}))
            .and_then(|stored| settle_claim(db, session_id, sequence, "cancelled", stored.sequence).map(|()| stored));
        if let Ok(stored) = stored {
            closed.push(stored);
        }
    }
    closed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn store_with_chat() -> Connection {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,harness,label,status,metric_source,kind) VALUES('chat','claude','Chat','waiting','estimated','direct')",
            [],
        )
        .unwrap();
        db
    }

    fn write(db: &Connection, kind: &str, data: serde_json::Value) -> i64 {
        let mut event = NormalizedEvent::new(kind);
        event.data = data;
        store::session_event(db, "chat", &event, &json!({})).unwrap().sequence
    }

    #[test]
    fn one_answer_leaves_the_other_request_open() {
        let db = store_with_chat();
        let first = write(&db, "permission.requested", json!({"requestId": "a"}));
        let second = write(&db, "question.requested", json!({"requestId": "b"}));
        write(&db, "permission.resolved", json!({"requestEventId": first}));
        assert_eq!(open(&db, "chat").unwrap(), HashSet::from([second]));
        write(&db, "question.resolved", json!({"requestEventId": second}));
        assert!(!waits_on_person(&db, "chat"));
    }

    #[test]
    fn a_request_from_before_the_last_turn_end_does_not_wait() {
        let db = store_with_chat();
        write(&db, "permission.requested", json!({"requestId": "a"}));
        write(&db, "turn.completed", json!({}));
        assert!(!waits_on_person(&db, "chat"));
    }

    #[test]
    fn closing_settles_every_kind_once_and_leaves_an_answer_in_flight_to_its_answer() {
        let db = store_with_chat();
        let answering = write(&db, "permission.requested", json!({"requestId": "a"}));
        write(&db, "permission.requested", json!({"requestId": "b"}));
        write(&db, "question.requested", json!({"requestId": "c", "requestMethod": "item/tool/requestUserInput"}));
        db.execute(
            "INSERT INTO interaction_resolutions(session_id,request_sequence,interaction_kind,status,decision,resolved_by,created_at,updated_at)
             VALUES('chat',?1,'permission','settling','accept','human','now','now')",
            params![answering],
        )
        .unwrap();
        let closed = close(&db, "chat", "turn_ended", Closing::TurnEnded);
        assert_eq!(closed.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(), ["permission.resolved", "question.resolved"]);
        assert_eq!(open(&db, "chat").unwrap(), HashSet::from([answering]));
        assert!(answer_in_flight(&db, "chat", answering));
        assert_eq!(close(&db, "chat", "process_exited", Closing::ProcessGone).len(), 1);
        assert!(!answer_in_flight(&db, "chat", answering), "the claim ends with its request");
        assert!(close(&db, "chat", "process_exited", Closing::ProcessGone).is_empty());
    }

    #[test]
    fn closing_works_inside_the_callers_transaction() {
        let db = store_with_chat();
        write(&db, "question.requested", json!({"requestId": "a"}));
        let transaction = db.unchecked_transaction().unwrap();
        assert_eq!(close_in_transaction(&transaction, "chat", "turn_cancelled", Closing::ProcessGone).len(), 1);
        transaction.commit().unwrap();
        assert!(!waits_on_person(&db, "chat"));
    }
}
