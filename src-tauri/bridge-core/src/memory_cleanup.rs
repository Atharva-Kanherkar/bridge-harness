//! Saved memories that are not worth keeping, and the one click that clears
//! them.
//!
//! A pin is the person's own words, so a dream may not touch it and nothing
//! retires it while chats keep reading it. That also protects the pins that
//! were never their words: "Remember this" once saved an agent's whole reply,
//! so status updates sit at the top of every packet. Only the person can clear
//! those, and this module finds them.
//!
//! Both tests are exact enough to need no model. An agent reply is a pin that
//! equals a message an agent wrote in the pin's own chat, and a repeat is what
//! [`memory_similarity::near_duplicate`] already calls one claim. Nothing here
//! acts alone: it suggests, and [`clean_up`] carries out what the person chose.

use std::collections::{BTreeSet, HashSet};

use bridge_protocol::messages::{
    self as wire, MemoryRecord, ACCOUNT_MEMORY_SCOPE, MAX_MEMORY_REVIEW_BATCH,
};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};

use crate::{memory_dream, memory_ledger, memory_similarity, BridgeError};

pub const REASON_AGENT_REPLY: &str = "agent_reply";
pub const REASON_DUPLICATE: &str = "duplicate";
/// The `run_id` of a hold the person asked for here, rather than by an undo.
pub(crate) const HOLD_KEPT: &str = "kept";
const PROVENANCE_PIN: &str = "user_explicit";
/// Active records compared at most. A repeat is found by comparing pairs.
const MAX_COMPARED: i64 = 600;

#[derive(Debug, Clone, PartialEq)]
pub struct Suggestion {
    pub record: MemoryRecord,
    pub reason: &'static str,
    /// The memory that stays, for a repeat.
    pub duplicate_of: Option<String>,
}

/// Whether a pin is an agent's message rather than the person's words: the
/// same text, in full, as one an agent wrote in the chat the pin came from.
fn is_agent_reply(db: &Connection, record: &MemoryRecord) -> Result<bool, BridgeError> {
    if record.provenance != PROVENANCE_PIN {
        return Ok(false);
    }
    let Some(session_id) = &record.source_session_id else { return Ok(false) };
    let found: Option<i64> = db
        .query_row(
            "SELECT 1 FROM session_entries
             WHERE session_id=?1 AND kind='assistant.message' AND json_valid(payload)
               AND trim(json_extract(payload,'$.text'), char(32,9,10,13))=?2
             LIMIT 1",
            params![session_id, record.body.trim()],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// Active memories this Mac wrote for the person alone and that nobody asked
/// to keep, the ones a person saved first and then the oldest.
fn candidates(db: &Connection) -> Result<Vec<MemoryRecord>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT id FROM memory_records
         WHERE scope_key=?1 AND layer='memory' AND status='active'
           AND synced_from_remote=0 AND visibility='private' AND cloud_owner_id IS NULL
           AND id NOT IN (SELECT record_id FROM memory_dream_holds)
         ORDER BY provenance=?2 DESC, created_at, id LIMIT ?3",
    )?;
    let ids = statement
        .query_map(params![ACCOUNT_MEMORY_SCOPE, PROVENANCE_PIN, MAX_COMPARED], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut records = Vec::with_capacity(ids.len());
    for id in ids {
        records.extend(memory_ledger::load_record(db, &id)?);
    }
    Ok(records)
}

/// Everything that repeats a record before it. `records` arrive with the ones
/// that should stay first.
fn duplicates(records: Vec<MemoryRecord>) -> Vec<Suggestion> {
    let mut stays: Vec<(MemoryRecord, BTreeSet<String>)> = Vec::new();
    let mut found = Vec::new();
    for record in records {
        let terms = memory_similarity::terms(&record.body);
        // The overlap is a cheap half of `near_duplicate`, so most pairs never
        // reach the rest. The same text in other words' order still does.
        let repeats = stays.iter().find(|(kept, kept_terms)| {
            (terms == *kept_terms
                || memory_similarity::jaccard_bps(&terms, kept_terms) >= memory_similarity::NEAR_DUPLICATE_BPS)
                && memory_similarity::near_duplicate(&record.body, &kept.body)
        });
        match repeats {
            Some((kept, _)) => {
                let duplicate_of = Some(kept.id.clone());
                found.push(Suggestion { record, reason: REASON_DUPLICATE, duplicate_of });
            }
            None => stays.push((record, terms)),
        }
    }
    found
}

/// What the person could clear, agent replies first.
pub fn suggestions(db: &Connection) -> Result<Vec<Suggestion>, BridgeError> {
    let mut replies = Vec::new();
    let mut rest = Vec::new();
    for record in candidates(db)? {
        if is_agent_reply(db, &record)? {
            replies.push(Suggestion { record, reason: REASON_AGENT_REPLY, duplicate_of: None });
        } else {
            rest.push(record);
        }
    }
    replies.extend(duplicates(rest));
    Ok(replies)
}

/// Ids of the agent replies, which no topic should be built around.
pub(crate) fn agent_replies(db: &Connection) -> Result<HashSet<String>, BridgeError> {
    let mut ids = HashSet::new();
    for record in candidates(db)? {
        if is_agent_reply(db, &record)? {
            ids.insert(record.id);
        }
    }
    Ok(ids)
}

fn clean(ids: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    ids.iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty() && seen.insert(id.clone()))
        .collect()
}

/// Carry out what the person chose: `retire` moves a suggestion to Retired,
/// where it can be restored, and `keep` holds it so nothing asks again.
///
/// The suggestions are read again inside the transaction. A memory edited,
/// forgotten or left as the only copy since the person looked is refused
/// instead of cleared.
pub fn clean_up(
    db: &Connection,
    retire: &[String],
    keep: &[String],
    now: DateTime<Utc>,
) -> Result<wire::MemoryCleanUpResult, BridgeError> {
    let (retire, keep) = (clean(retire), clean(keep));
    if retire.len() + keep.len() > MAX_MEMORY_REVIEW_BATCH {
        return Err(BridgeError::Invalid(format!(
            "One clean-up can decide at most {MAX_MEMORY_REVIEW_BATCH} memories."
        )));
    }
    if let Some(both) = retire.iter().find(|id| keep.contains(id)) {
        return Err(BridgeError::Invalid(format!("Memory '{both}' cannot be both cleared and kept.")));
    }
    let at = now.to_rfc3339();
    let transaction = db.unchecked_transaction()?;
    let suggested: HashSet<String> = suggestions(&transaction)?.into_iter().map(|entry| entry.record.id).collect();
    let mut result = wire::MemoryCleanUpResult { retired: Vec::new(), kept: Vec::new(), refused: Vec::new() };
    for (id, retiring) in retire.into_iter().map(|id| (id, true)).chain(keep.into_iter().map(|id| (id, false))) {
        if !suggested.contains(&id) {
            result.refused.push(wire::MemoryReviewRefusal {
                id,
                reason: "This memory changed since, so it was left as it is.".into(),
            });
        } else if retiring {
            memory_ledger::retire(&transaction, &id, &at)?;
            result.retired.push(id);
        } else {
            memory_dream::hold(&transaction, &id, HOLD_KEPT, &at)?;
            result.kept.push(id);
        }
    }
    transaction.commit()?;
    Ok(result)
}

pub fn wire(db: &Connection) -> Result<wire::MemoryCleanupSuggestions, BridgeError> {
    Ok(wire::MemoryCleanupSuggestions {
        scope_key: ACCOUNT_MEMORY_SCOPE.to_string(),
        suggestions: suggestions(db)?
            .into_iter()
            .map(|entry| wire::MemoryCleanupSuggestion {
                record: entry.record,
                reason: entry.reason.to_string(),
                duplicate_of: entry.duplicate_of,
            })
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    const REPLY: &str = "CI is rerunning on `abc1234`. The earlier failure was my own test bug, and I've fixed it.";

    fn open() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let db = store::open(&dir.path().join("bridge.db")).unwrap();
        for id in ["s1", "s2"] {
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind)
                 VALUES(?1,NULL,'claude',?1,'idle','reported','direct')",
                params![id],
            )
            .unwrap();
        }
        (dir, db)
    }

    fn message(db: &Connection, session: &str, sequence: i64, kind: &str, text: &str) {
        db.execute(
            "INSERT INTO session_entries(id,session_id,sequence,kind,payload,created_at)
             VALUES(?1,?2,?3,?4,?5,'2026-09-01T00:00:00+00:00')",
            params![format!("{session}-{sequence}"), session, sequence, kind, serde_json::json!({ "text": text }).to_string()],
        )
        .unwrap();
    }

    /// An active memory with full control over what makes it a suggestion.
    fn memory(db: &Connection, id: &str, body: &str, provenance: &str, session: Option<&str>, day: u32) {
        db.execute(
            "INSERT INTO memory_records(id,scope_key,kind,body,provenance,status,source_session_id,valid_from,created_at,updated_at)
             VALUES(?1,?2,'preference',?3,?4,'active',?5,?6,?6,?6)",
            params![id, ACCOUNT_MEMORY_SCOPE, body, provenance, session, format!("2026-09-{day:02}T00:00:00+00:00")],
        )
        .unwrap();
    }

    fn found(db: &Connection) -> Vec<(String, &'static str, Option<String>)> {
        suggestions(db).unwrap().into_iter().map(|entry| (entry.record.id, entry.reason, entry.duplicate_of)).collect()
    }

    fn status(db: &Connection, id: &str) -> String {
        memory_ledger::load_record(db, id).unwrap().unwrap().status
    }

    fn ids(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn a_pin_that_is_an_agent_message_is_suggested() {
        let (_dir, db) = open();
        message(&db, "s1", 1, "assistant.message", &format!("{REPLY}\n"));
        memory(&db, "reply", REPLY, PROVENANCE_PIN, Some("s1"), 1);
        assert_eq!(found(&db), vec![("reply".into(), REASON_AGENT_REPLY, None)]);
    }

    #[test]
    fn a_person_s_own_words_and_part_of_a_message_are_not() {
        let (_dir, db) = open();
        message(&db, "s1", 1, "user.message", "Always answer in short sentences");
        message(&db, "s1", 2, "assistant.message", "Got it. Deploys happen from staging first. I'll remember that.");
        message(&db, "s2", 1, "assistant.message", "Reads Japanese documentation");
        memory(&db, "typed", "Always answer in short sentences", PROVENANCE_PIN, Some("s1"), 1);
        memory(&db, "part", "Deploys happen from staging first", PROVENANCE_PIN, Some("s1"), 2);
        memory(&db, "other-chat", "Reads Japanese documentation", PROVENANCE_PIN, Some("s1"), 3);
        memory(&db, "no-chat", "Got it. Deploys happen from staging first. I'll remember that.", PROVENANCE_PIN, None, 4);
        memory(&db, "extracted", "Got it. Deploys happen from staging first. I'll remember that.", "model_proposal", Some("s1"), 5);
        let agent: Vec<_> = found(&db).into_iter().filter(|(_, reason, _)| *reason == REASON_AGENT_REPLY).collect();
        assert!(agent.is_empty(), "{agent:?}");
    }

    #[test]
    fn repeats_are_suggested_and_the_persons_oldest_stays() {
        let (_dir, db) = open();
        memory(&db, "extracted", "Prefers bun over npm for running scripts", "model_proposal", None, 1);
        memory(&db, "pin-new", "prefers bun over npm for running scripts.", PROVENANCE_PIN, None, 9);
        memory(&db, "pin-old", "Prefers bun over npm for running scripts", PROVENANCE_PIN, None, 5);
        memory(&db, "opposite", "Prefers npm over bun for running scripts", PROVENANCE_PIN, None, 6);
        assert_eq!(
            found(&db),
            vec![
                ("pin-new".into(), REASON_DUPLICATE, Some("pin-old".into())),
                ("extracted".into(), REASON_DUPLICATE, Some("pin-old".into())),
            ]
        );
    }

    #[test]
    fn an_agent_reply_is_never_the_copy_that_stays() {
        let (_dir, db) = open();
        message(&db, "s1", 1, "assistant.message", REPLY);
        memory(&db, "reply-1", REPLY, PROVENANCE_PIN, Some("s1"), 1);
        memory(&db, "reply-2", REPLY, PROVENANCE_PIN, Some("s1"), 2);
        memory(&db, "real", REPLY, "model_proposal", None, 3);
        let reasons: Vec<_> = found(&db).into_iter().map(|(id, reason, _)| (id, reason)).collect();
        assert_eq!(reasons, vec![("reply-1".into(), REASON_AGENT_REPLY), ("reply-2".into(), REASON_AGENT_REPLY)]);
    }

    #[test]
    fn clearing_retires_and_restoring_holds() {
        let (_dir, db) = open();
        message(&db, "s1", 1, "assistant.message", REPLY);
        memory(&db, "reply", REPLY, PROVENANCE_PIN, Some("s1"), 1);
        let result = clean_up(&db, &ids(&["reply", " reply "]), &[], Utc::now()).unwrap();
        assert_eq!((result.retired, result.refused.len()), (ids(&["reply"]), 0));
        assert_eq!(status(&db, "reply"), "expired");
        assert!(found(&db).is_empty());

        let restored = crate::memory_retention::restore(&db, "reply").unwrap();
        assert_eq!(restored.status, "active");
        assert!(found(&db).is_empty(), "a memory the person brought back is not suggested again");
        assert!(memory_dream::is_locked(&db, &restored).unwrap());
    }

    #[test]
    fn keep_is_remembered() {
        let (_dir, db) = open();
        message(&db, "s1", 1, "assistant.message", REPLY);
        memory(&db, "reply-1", REPLY, PROVENANCE_PIN, Some("s1"), 1);
        memory(&db, "reply-2", REPLY, PROVENANCE_PIN, Some("s1"), 2);
        let result = clean_up(&db, &[], &ids(&["reply-1"]), Utc::now()).unwrap();
        assert_eq!(result.kept, ids(&["reply-1"]));
        assert_eq!(status(&db, "reply-1"), "active");
        assert_eq!(found(&db), vec![("reply-2".into(), REASON_AGENT_REPLY, None)]);
    }

    #[test]
    fn a_stale_click_never_removes_the_last_copy() {
        let (_dir, db) = open();
        memory(&db, "stays", "Prefers bun over npm for running scripts", PROVENANCE_PIN, None, 1);
        memory(&db, "repeat", "Prefers bun over npm for running scripts.", PROVENANCE_PIN, None, 2);
        memory(&db, "apart", "Works in a small team", PROVENANCE_PIN, None, 3);
        memory(&db, "apart-2", "Works in a small team!", PROVENANCE_PIN, None, 4);
        assert_eq!(found(&db).len(), 2);
        memory_ledger::forget(&db, "stays").unwrap();
        let result = clean_up(&db, &ids(&["repeat", "apart-2", "apart", "nope"]), &[], Utc::now()).unwrap();
        assert_eq!(result.retired, ids(&["apart-2"]));
        let refused: Vec<_> = result.refused.into_iter().map(|refusal| refusal.id).collect();
        assert_eq!(refused, ids(&["repeat", "apart", "nope"]));
        assert_eq!((status(&db, "repeat"), status(&db, "apart")), ("active".into(), "active".into()));
    }

    #[test]
    fn a_batch_is_bounded_and_an_id_has_one_answer() {
        let (_dir, db) = open();
        let many: Vec<String> = (0..=MAX_MEMORY_REVIEW_BATCH).map(|index| format!("m{index}")).collect();
        assert!(clean_up(&db, &many, &[], Utc::now()).is_err());
        assert!(clean_up(&db, &ids(&["a"]), &ids(&["a"]), Utc::now()).is_err());
    }

    #[test]
    fn synced_shared_and_taste_records_are_left_alone() {
        let (_dir, db) = open();
        message(&db, "s1", 1, "assistant.message", REPLY);
        for (id, change) in [
            ("synced", "synced_from_remote=1"),
            ("shared", "visibility='team'"),
            ("owned", "cloud_owner_id='org'"),
            ("taste", "layer='taste'"),
            ("retired", "status='expired'"),
        ] {
            memory(&db, id, REPLY, PROVENANCE_PIN, Some("s1"), 1);
            db.execute(&format!("UPDATE memory_records SET {change} WHERE id=?1"), params![id]).unwrap();
        }
        assert!(found(&db).is_empty(), "{:?}", found(&db));
    }
}
