//! Learning from one chat when a person asks, instead of when it goes quiet.
//!
//! The reading is the automatic one ([`crate::memory_extraction_live`]): same
//! prompt, model, gate and run row. This starts it at once and tells the window
//! that asked what came of it.

use std::sync::Arc;

use bridge_protocol::messages as wire;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::memory_extraction::{self, ExtractionReport, NOTHING_NEW};
use crate::runtime::BridgeCore;
use crate::taste::corrections;
use crate::BridgeError;

/// What one run learned, on its row.
#[derive(Debug, Default, Serialize, Deserialize)]
struct Learned {
    rules: Vec<String>,
    memories: Vec<String>,
    /// Found, and known before.
    known: i64,
    /// The chat has later entries the run did not reach.
    more: bool,
}

/// Call under the same lock as `settle`, before it.
pub(crate) fn record(
    db: &Connection,
    run_id: &str,
    lease_owner: &str,
    memories: &ExtractionReport,
    taste: &corrections::Report,
    more: bool,
) -> Result<(), BridgeError> {
    let learned = Learned {
        rules: taste.saved.clone(),
        memories: memories.records.clone(),
        known: (memories.known + memories.duplicates + taste.confirmed + taste.known) as i64,
        more,
    };
    let learned = serde_json::to_string(&learned).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    db.execute(
        "UPDATE memory_extraction_runs SET learned=?3 WHERE id=?1 AND lease_owner=?2 AND status='running'",
        params![run_id, lease_owner, learned],
    )?;
    Ok(())
}

/// Read `session_id` now, on a thread of its own. The answer is the reading as
/// it starts; [`learning`] tells the rest. `rest_of` goes on from an earlier one.
pub fn start(core: &Arc<BridgeCore>, session_id: &str, rest_of: Option<&str>) -> Result<wire::ChatLearning, BridgeError> {
    let memory = core.with_read(|db| crate::memory_model::resolve(db, &core.adapter_registry))?;
    let (claimed, learning) = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Utc::now();
        let run_id = memory_extraction::ask(&db, session_id, rest_of, &memory, now)?;
        let claimed = memory_extraction::claim(&db, now, &memory, Some(&run_id))?;
        (claimed, learning(&db, &run_id)?)
    };
    if let Some(run) = claimed {
        let core = core.clone();
        std::thread::spawn(move || crate::memory_extraction_live::execute(&core, run));
    }
    Ok(learning)
}

/// How a reading is going, and what it learned once it is done. What the person
/// has removed since is left out.
pub fn learning(db: &Connection, run_id: &str) -> Result<wire::ChatLearning, BridgeError> {
    let row: Option<(String, String, Option<String>, Option<String>)> = db
        .query_row("SELECT session_id, status, detail, learned FROM memory_extraction_runs WHERE id=?1", params![run_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .optional()?;
    let Some((session_id, status, detail, learned)) = row else {
        return Err(BridgeError::Invalid("That reading no longer exists.".into()));
    };
    let learned: Learned = learned.as_deref().and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default();
    // A chat with nothing to read is a reading that found nothing.
    let nothing = detail.as_deref() == Some(NOTHING_NEW);
    let status = match status.as_str() {
        "completed" => wire::ChatLearningStatus::Done,
        _ if nothing => wire::ChatLearningStatus::Done,
        "failed" | "cancelled" => wire::ChatLearningStatus::Failed,
        _ => wire::ChatLearningStatus::Reading,
    };
    let kept = |ids: &[String]| -> Result<Vec<wire::MemoryRecord>, BridgeError> {
        let mut records = Vec::new();
        for id in ids {
            records.extend(
                crate::memory_ledger::load_record(db, id)?.filter(|record| matches!(record.status.as_str(), "active" | "proposed" | "paused")),
            );
        }
        Ok(records)
    };
    let mut rules = Vec::new();
    for record in kept(&learned.rules)? {
        rules.push(wire::LearnedRule { said: said(db, &record.id, &session_id)?, record });
    }
    // The run may be an automatic one the click was answered with. What it
    // would suggest again after a removal, a person who asks is not shown.
    let mut memories = Vec::new();
    let mut known = learned.known;
    for record in kept(&learned.memories)? {
        if memory_extraction::offered_on_request(db, &session_id, &record)? {
            memories.push(record);
        } else {
            known += 1;
        }
    }
    Ok(wire::ChatLearning {
        run_id: run_id.to_string(),
        session_id,
        failure: detail.filter(|_| status == wire::ChatLearningStatus::Failed),
        status,
        rules,
        memories,
        already_known: known,
        more: learned.more,
    })
}

/// The person's words in this chat behind a rule.
fn said(db: &Connection, rule_id: &str, session_id: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT s.title FROM memory_evidence e JOIN taste_signals s ON s.id=e.signal_id
             WHERE e.record_id=?1 AND s.source='chat_correction' AND s.session_id=?2 ORDER BY s.at DESC LIMIT 1",
            params![rule_id, session_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten())
}

#[cfg(test)]
#[path = "memory_learn_tests.rs"]
mod tests;
