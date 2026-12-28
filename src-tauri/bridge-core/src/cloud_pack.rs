//! What a cloud chat takes along: the person's memory, their taste rules, their
//! team's rules and how they want agents to work, for the Bridge that runs on
//! the chat's computer.
//!
//! The Bridge here picks what belongs to the chat ([`for_session`]): the
//! person's own shelf and the project's, never another project's. The Bridge
//! there starts with it ([`apply`]) and from then on treats it as its own, so
//! an agent in the cloud reads the same packet, and searches the same memory,
//! as one here. What an agent there proposes to remember comes back to be
//! reviewed here ([`propose`]).

use std::collections::BTreeMap;
use std::path::Path;

use bridge_protocol::messages::{AttributionSettings, MemoryRecord, SaveAttributionSettingsParams, ACCOUNT_MEMORY_SCOPE, MEMORY_LAYER};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::cloud_sync::effective::EffectiveMemory;
use crate::memory_ledger;
use crate::BridgeError;

/// A pack goes along with every message, so it stays small enough to send.
const MAX_BYTES: usize = 120_000;
/// Apps whose content lives with the person. Their tools would write notes
/// and drafts nobody ever sees.
const STAYS_HOME: [&str; 2] = ["notes", "outgoing"];

/// What an agent on a cloud computer is told about the rest of Bridge.
pub(crate) const GUIDANCE: &str = "You run on a cloud computer. Bridge brought the person's memory and rules along. Their notes, their other chats and Bridge's settings are on their own computer, so you cannot read or change them here: when an answer needs one, say so and ask for the part you need.";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Pack {
    pub memories: Vec<MemoryRecord>,
    /// The person's taste rules.
    pub rules: Vec<MemoryRecord>,
    /// Their organization's and teams' rules.
    pub team: Vec<MemoryRecord>,
    /// The person's own instructions, by agent: those for every agent, and
    /// those for the one the chat uses.
    pub instructions: BTreeMap<String, String>,
    /// Whether agents leave themselves out of commits and pull requests.
    pub hide_attribution: bool,
}

pub(crate) fn install(db: &Connection) -> Result<(), BridgeError> {
    // One row, and only on a computer that got a pack: its team rules.
    db.execute_batch("CREATE TABLE IF NOT EXISTS carried_pack(id INTEGER PRIMARY KEY CHECK(id=1), team TEXT NOT NULL)")?;
    Ok(())
}

/// What the chat's agent would be told if it ran here. Empty while the person
/// keeps memory out of their chats.
pub(crate) fn for_session(db: &Connection, session_id: &str) -> Result<Pack, BridgeError> {
    let mut memories = Vec::new();
    for shelf in crate::knowledge::shelves_of_chat(db, session_id)? {
        if !crate::memory_packet::injection_enabled(db, &shelf)? {
            continue;
        }
        let held = memory_ledger::list(db, &shelf, None)?.records;
        if shelf == ACCOUNT_MEMORY_SCOPE {
            memories.extend(shared_memories(db, &held)?);
        }
        memories.extend(held);
    }
    // A path on this computer means nothing on the other one, and names the person.
    memories.retain(|memory| !crate::cloud_sync::workflows::has_absolute_path(&memory.body));
    memories.sort_by_key(|memory| (memory.provenance != memory_ledger::PROVENANCE_USER_EXPLICIT, memory.kind != "constraint", memory.kind == "fact"));
    let mut pack = Pack {
        memories,
        rules: crate::taste::chat_rules::for_chat(db, session_id)?,
        team: crate::taste::chat_rules::team_for_chat(db, session_id)?,
        instructions: instructions_for(db, session_id)?,
        hide_attribution: crate::attribution_settings::hide_enabled(db),
    };
    for memory in &mut pack.memories {
        // The chat it came from, and why it was kept, stay here.
        memory.source_session_id = None;
        memory.rationale = None;
    }
    while serde_json::to_vec(&pack).is_ok_and(|bytes| bytes.len() > MAX_BYTES) && pack.memories.pop().is_some() {}
    Ok(pack)
}

/// What the person wrote for every agent, and for the one the chat uses.
fn instructions_for(db: &Connection, session_id: &str) -> Result<BTreeMap<String, String>, BridgeError> {
    let harness: String = db.query_row("SELECT harness FROM sessions WHERE id=?1", params![session_id], |row| row.get(0))?;
    Ok(["bridge", harness.as_str()]
        .into_iter()
        .map(|agent| (agent.to_owned(), crate::agent_config::harness_prompt(db, agent)))
        .filter(|(_, text)| !text.trim().is_empty())
        .collect())
}

/// The memories an organization or team shares with the person, next to `held`.
fn shared_memories(db: &Connection, held: &[MemoryRecord]) -> Result<Vec<MemoryRecord>, BridgeError> {
    let personal = held
        .iter()
        .map(|memory| EffectiveMemory {
            id: memory.id.clone(),
            body: memory.body.clone(),
            kind: memory.kind.clone(),
            provenance: memory.provenance.clone(),
            confidence_bps: memory.confidence_bps.map(i64::from),
            conflict_group: memory.conflict_group.clone(),
            updated_at: memory.updated_at.clone(),
        })
        .collect();
    let mut shared = Vec::new();
    for memory in crate::cloud_sync::effective::effective_account_memories(db, personal)? {
        if held.iter().any(|known| known.id == memory.id) {
            continue;
        }
        shared.extend(serde_json::from_value::<MemoryRecord>(json!({
            "id": memory.id, "scopeKey": ACCOUNT_MEMORY_SCOPE, "kind": memory.kind, "body": memory.body, "provenance": memory.provenance,
            "status": "active", "validFrom": memory.updated_at, "createdAt": memory.updated_at, "updatedAt": memory.updated_at, "layer": MEMORY_LAYER,
        })));
    }
    Ok(shared)
}

/// Read the pack in `file` and start with it, in place of the last one.
pub fn load(db: &Connection, file: &Path) -> Result<(), BridgeError> {
    let pack: Pack = serde_json::from_slice(&std::fs::read(file)?).map_err(|error| BridgeError::Invalid(format!("the pack cannot be read: {error}")))?;
    apply(db, &pack)
}

pub(crate) fn apply(db: &Connection, pack: &Pack) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    memory_ledger::replace_carried(&transaction, pack.memories.iter().chain(&pack.rules))?;
    let team = serde_json::to_string(&pack.team).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    transaction.execute("INSERT INTO carried_pack(id, team) VALUES(1, ?1) ON CONFLICT(id) DO UPDATE SET team=excluded.team", params![team])?;
    crate::agent_config::carry_instructions(&transaction, &pack.instructions)?;
    let settings = AttributionSettings { hide_ai_attribution: pack.hide_attribution };
    crate::attribution_settings::save(&transaction, &SaveAttributionSettingsParams { settings })?;
    transaction.commit()?;
    let now = chrono::Utc::now().to_rfc3339();
    for app in STAYS_HOME {
        crate::apps::registry::set_enabled(db, app, false, &now)?;
    }
    Ok(())
}

fn carried_team(db: &Connection) -> Result<Option<Vec<MemoryRecord>>, BridgeError> {
    let team: Option<String> = db.query_row("SELECT team FROM carried_pack WHERE id=1", [], |row| row.get(0)).optional()?;
    Ok(team.map(|team| serde_json::from_str(&team).unwrap_or_default()))
}

/// Whether this Bridge runs on the computer of a cloud chat.
pub(crate) fn is_carried(db: &Connection) -> bool {
    matches!(carried_team(db), Ok(Some(_)))
}

/// `personal` with the team's rules that came in the pack. Nobody is signed
/// in on a cloud computer, so these are the only shared rules there.
pub(crate) fn with_team(db: &Connection, mut personal: Vec<MemoryRecord>, status: Option<&str>) -> Result<Vec<MemoryRecord>, BridgeError> {
    if status.is_none_or(|status| status.trim().is_empty() || status.trim() == "active") {
        personal.extend(carried_team(db)?.unwrap_or_default());
    }
    Ok(personal)
}

/// Whether a Bridge tool makes sense on a cloud computer: what reads the
/// person's other chats, changes the app or reaches them on their desk has
/// nothing to work with there.
pub(crate) fn tool_travels(name: &str) -> bool {
    name.starts_with("memory_")
}

/// What an agent in the cloud proposed to remember, for the person's review:
/// the same proposal, with the same checks, as from an agent here.
pub(crate) fn propose(db: &Connection, session_id: &str, body: &str, kind: &str, rationale: &str) -> bool {
    let proposal = json!({ "body": body, "kind": kind, "rationale": rationale });
    crate::memory_tools::run(db, session_id, true, crate::memory_tools::PROPOSE, &proposal).is_ok_and(|outcome| outcome.changed)
}

#[cfg(test)]
#[path = "cloud_pack_tests.rs"]
mod tests;
