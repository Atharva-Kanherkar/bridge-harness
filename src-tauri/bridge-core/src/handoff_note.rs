//! The note an outgoing model leaves for the model that replaces it.
//!
//! Asked for only when the incoming model cannot be handed the whole stored
//! conversation. It is not a compaction: it replaces nothing, moves no
//! boundary, and the chat's pending compaction never sees it. The request lives
//! in memory with the process that answers it ([`crate::switch_summary`]), so
//! a note that is lost with its process leaves nothing in the chat to settle.
//!
//! What is stored is the outcome. A note lands as a `checkpoint` with a
//! `landing`, and one that failed as a hidden `handoff.note_failed`. Both name
//! the switch they belong to, so a reader can show them as part of it.

use crate::{
    compaction_controller::{CheckpointEvidence, CompactionController, CompactionReason, CONVERSATION_KINDS},
    context::{CheckpointDraft, CHECKPOINT_SCHEMA_VERSION},
    model::AgentEvent,
    session_forest::{EntryKind, SessionForest},
    store, BridgeError,
};
use rusqlite::Connection;
use serde_json::{json, Value};

/// The `session.model_changed` a note belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Switch {
    entry_id: String,
    item_id: String,
}

/// One request to the outgoing model, from the plan to its outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffNote {
    prompt: String,
    /// What the outgoing model could have seen when it was asked. Work the
    /// incoming model does meanwhile is not held against its note.
    evidence: CheckpointEvidence,
    repaired: bool,
    /// Unset until the switch commits. A note is only sent after that.
    switch: Option<Switch>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoteOutcome {
    /// Stored as a `checkpoint`. `text` is the note as a model reads it.
    Saved { text: String },
    /// The reply was not a note. Ask once more with this prompt.
    Repair { prompt: String },
    Failed { reason: String },
}

impl HandoffNote {
    pub fn plan(db: &Connection, session_id: &str) -> Result<Self, BridgeError> {
        let evidence = CheckpointEvidence::from_active_history(db, session_id)?;
        let prompt = CompactionController::checkpoint_prompt(CompactionReason::BeforeDowngrade, None, &evidence);
        Ok(Self { prompt, evidence, repaired: false, switch: None })
    }

    pub fn prompt(&self) -> &str {
        &self.prompt
    }

    /// Tie the note to the switch that committed.
    pub fn belongs_to(&mut self, switch: &AgentEvent) {
        let entry_id = switch.provider_meta.get("bridgeEntryId").and_then(Value::as_str);
        self.switch = entry_id.zip(switch.item_id.as_deref()).map(|(entry_id, item_id)| Switch {
            entry_id: entry_id.to_owned(),
            item_id: item_id.to_owned(),
        });
    }

    /// Read the outgoing model's reply and store the note it carries.
    pub fn answer(
        &mut self,
        db: &Connection,
        session_id: &str,
        reply: &str,
        repository_state: Option<&Value>,
    ) -> Result<NoteOutcome, BridgeError> {
        let mut draft = match CheckpointDraft::parse(reply) {
            Ok(draft) => draft,
            Err(error) if self.repaired => return Ok(NoteOutcome::Failed { reason: error.to_string() }),
            Err(error) => {
                self.repaired = true;
                return Ok(NoteOutcome::Repair {
                    prompt: CompactionController::checkpoint_prompt(
                        CompactionReason::BeforeDowngrade,
                        Some(&error.to_string()),
                        &self.evidence,
                    ),
                });
            }
        };
        let Some(replied) = self.conversation_since_switch(db, session_id)? else {
            return Ok(NoteOutcome::Failed { reason: "the chat moved to a branch without this model switch".into() });
        };
        let provenance = self.evidence.augment(&mut draft.decisions, &mut draft.files_touched);
        let forest = repository_state.map_or_else(
            || SessionForest::new(db),
            |state| SessionForest::with_repository_state(db, state),
        );
        forest
            .append(
                session_id,
                EntryKind::Checkpoint,
                json!({
                    "schemaVersion": CHECKPOINT_SCHEMA_VERSION,
                    "summary": draft.summary,
                    "decisions": draft.decisions,
                    "filesTouched": draft.files_touched,
                    "openWork": draft.open_work,
                    "sourceAgent": session_id,
                    "reason": CompactionReason::BeforeDowngrade.as_str(),
                    "provenance": provenance,
                    "landing": if replied { "late" } else { "switch" },
                    "switchItemId": self.switch_item_id(),
                }),
            )
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        store::event(db, "handoff", "handoff.note_saved", session_id, if replied { "late" } else { "switch" })?;
        Ok(NoteOutcome::Saved { text: note_text(&draft) })
    }

    /// Record why there is no note. Nothing was lost: the stored conversation
    /// had already been handed over.
    pub fn record_failure(&self, db: &Connection, session_id: &str, reason: &str) -> Result<(), BridgeError> {
        store::event(db, "handoff", "handoff.note_failed", session_id, reason)?;
        if self.switch.is_none() {
            return Ok(());
        }
        SessionForest::new(db)
            .append(
                session_id,
                EntryKind::HandoffNoteFailed,
                json!({ "reason": reason, "switchItemId": self.switch_item_id() }),
            )
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        Ok(())
    }

    fn switch_item_id(&self) -> Option<&str> {
        self.switch.as_ref().map(|switch| switch.item_id.as_str())
    }

    /// Whether anything was said after the switch, or `None` when the active
    /// branch no longer holds the switch at all.
    fn conversation_since_switch(&self, db: &Connection, session_id: &str) -> Result<Option<bool>, BridgeError> {
        let Some(switch) = &self.switch else { return Ok(None) };
        let branch = SessionForest::new(db)
            .active_branch(session_id)
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        Ok(branch.iter().position(|entry| entry.id == switch.entry_id).map(|at| {
            branch[at + 1..].iter().any(|entry| CONVERSATION_KINDS.contains(&entry.kind.as_str()))
        }))
    }
}

/// The most of a note one turn carries beside the person's message.
const MAX_NOTE_BYTES: usize = 16_000;

fn note_text(draft: &CheckpointDraft) -> String {
    let mut lines = vec![format!(
        "The model that ran this chat before you wrote this about the conversation so far, including messages you were not given: {}",
        draft.summary,
    )];
    lines.extend(draft.decisions.iter().map(|decision| format!("decision: {decision}")));
    lines.extend(draft.open_work.iter().map(|open| format!("still open: {open}")));
    crate::restoration::clip_middle(&lines.join("\n"), MAX_NOTE_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::NormalizedEvent;

    fn database() -> Connection {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        db.execute("INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('s','codex','Chat','idle','reported')", []).unwrap();
        append(&db, EntryKind::WorkerResult, json!({
            "status":"completed","summary":"verified","decisions":["Keep SQLite"],"filesChanged":["src/context.rs"]
        }));
        db
    }

    fn append(db: &Connection, kind: EntryKind, payload: Value) -> String {
        SessionForest::new(db).append("s", kind, payload).unwrap().id
    }

    /// A note for a switch that has committed.
    fn asked(db: &Connection) -> HandoffNote {
        let mut note = HandoffNote::plan(db, "s").unwrap();
        let mut switch = NormalizedEvent::new("session.model_changed");
        switch.item_id = Some("model-change-1".into());
        note.belongs_to(&store::session_event(db, "s", &switch, &json!({})).unwrap());
        note
    }

    fn reply(summary: &str) -> String {
        json!({"summary": summary, "decisions": [], "filesTouched": [], "openWork": ["rotate keys"]}).to_string()
    }

    #[test]
    fn a_note_is_a_checkpoint_of_its_switch_and_moves_no_boundary() {
        let db = database();
        let mut note = asked(&db);
        assert!(note.prompt().contains("Keep SQLite"), "the request names what is on record");
        let NoteOutcome::Saved { text } = note.answer(&db, "s", &reply("we built the store"), None).unwrap() else {
            panic!("a valid note is saved")
        };
        assert!(text.contains("we built the store") && text.contains("Keep SQLite") && text.contains("still open: rotate keys"));
        let entries = store::session_entries(&db, "s").unwrap();
        let saved = entries.last().unwrap();
        assert_eq!(saved.kind, "checkpoint");
        assert_eq!(saved.payload["switchItemId"], "model-change-1");
        assert_eq!(saved.payload["landing"], "switch");
        assert_eq!(saved.payload["provenance"], "agent+controller", "Bridge added the decision the note left out");
        let branch = SessionForest::new(&db).active_branch("s").unwrap();
        let projection = crate::context::ContextProjector::project(&branch, 128_000).unwrap();
        assert!(projection.restoration_context.is_none());
        assert!(projection.render_entries.iter().any(|entry| entry.kind == "worker.result"));
    }

    #[test]
    fn a_late_note_is_not_held_to_what_the_new_model_did() {
        let db = database();
        let mut note = asked(&db);
        append(&db, EntryKind::WorkerResult, json!({
            "status":"completed","summary":"new work","decisions":["Adopt the new API"],"filesChanged":["src/new.rs"]
        }));
        assert!(matches!(note.answer(&db, "s", &reply("before"), None).unwrap(), NoteOutcome::Saved { .. }));
        let saved = store::session_entries(&db, "s").unwrap().pop().unwrap();
        assert_eq!(saved.payload["landing"], "late");
        assert_eq!(saved.payload["decisions"], json!(["Keep SQLite"]));
    }

    #[test]
    fn a_reply_that_is_no_note_is_asked_for_once_more() {
        let db = database();
        let mut note = asked(&db);
        let NoteOutcome::Repair { prompt } = note.answer(&db, "s", "sorry, no", None).unwrap() else { panic!("asked again") };
        assert!(prompt.contains("could not be read as that object") && prompt.contains("Keep SQLite"));
        assert!(matches!(note.answer(&db, "s", "still no", None).unwrap(), NoteOutcome::Failed { .. }));
        assert!(!store::session_entries(&db, "s").unwrap().iter().any(|entry| entry.kind == "checkpoint"));
    }

    #[test]
    fn a_note_does_not_land_on_a_branch_without_its_switch() {
        let db = database();
        let root = store::session_entries(&db, "s").unwrap()[0].id.clone();
        let mut note = asked(&db);
        db.execute("UPDATE session_heads SET active_entry_id=?1 WHERE session_id='s'", [&root]).unwrap();
        assert!(matches!(note.answer(&db, "s", &reply("another branch"), None).unwrap(), NoteOutcome::Failed { .. }));
    }

    #[test]
    fn a_failure_before_the_switch_committed_leaves_nothing_in_the_chat() {
        let db = database();
        let before = store::session_entries(&db, "s").unwrap().len();
        HandoffNote::plan(&db, "s").unwrap().record_failure(&db, "s", "the switch did not commit").unwrap();
        assert_eq!(store::session_entries(&db, "s").unwrap().len(), before);
    }
}
