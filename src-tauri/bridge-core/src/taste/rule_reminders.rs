//! Team rules sent again when a chat's changes reach the files they cover.
//!
//! A chat's memory packet carries every team and organization rule, but only
//! at its start, and the packet stays frozen for the provider's prompt cache.
//! Many turns later, when the agent edits `src/**/*.tsx` or is about to
//! commit, it has long stopped looking at it. So before each turn Bridge looks
//! at the paths this chat's own finished turns changed (`chat_changes`, not
//! the folder's `git status`, which holds other chats' and the person's edits)
//! and sends the shared rules whose `path_globs` cover one of them again, in
//! the turn's trusted application context. Each rule once per chat: the
//! reminder is recorded here only after the provider took the turn, and the
//! record outlives an app restart.
//!
//! A rule without globs is never reminded: it applies everywhere, and the
//! packet already said so. Claude also gets the same rules at `git commit`
//! and `gh pr create` through its sidecar hook ([`chat_rules::commit_rules`]).

use std::collections::HashSet;
use std::path::PathBuf;

use bridge_protocol::messages::MemoryRecord;
use chrono::Utc;
use rusqlite::{params, Connection, Transaction};

use super::chat_rules;
use crate::BridgeError;

/// Migration 146: which team rules each chat was reminded of.
pub(crate) fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS team_rule_reminders (
            session_id TEXT NOT NULL,
            record_id TEXT NOT NULL,
            reminded_at TEXT NOT NULL,
            PRIMARY KEY (session_id, record_id)
        );
        CREATE TRIGGER IF NOT EXISTS team_rule_reminders_delete_with_session
        AFTER DELETE ON sessions
        BEGIN
            DELETE FROM team_rule_reminders WHERE session_id = OLD.id;
        END;",
    )?;
    Ok(())
}

/// The rules this chat was already reminded of.
pub fn reminded(db: &Connection, session_id: &str) -> Result<HashSet<String>, BridgeError> {
    let mut statement = db.prepare("SELECT record_id FROM team_rule_reminders WHERE session_id = ?1")?;
    let ids = statement
        .query_map(params![session_id], |row| row.get::<_, String>(0))?
        .collect::<Result<HashSet<_>, _>>()?;
    Ok(ids)
}

/// Record that a delivered turn reminded this chat of `ids`.
pub fn record(db: &Connection, session_id: &str, ids: &[String]) -> Result<(), BridgeError> {
    let now = Utc::now().to_rfc3339();
    for id in ids {
        db.execute(
            "INSERT OR IGNORE INTO team_rule_reminders(session_id, record_id, reminded_at) VALUES(?1, ?2, ?3)",
            params![session_id, id, now],
        )?;
    }
    Ok(())
}

/// Owe `ids` to this chat again: the turn that carried them never reached
/// the model.
pub fn unrecord(db: &Connection, session_id: &str, ids: &[String]) -> Result<(), BridgeError> {
    for id in ids {
        db.execute("DELETE FROM team_rule_reminders WHERE session_id = ?1 AND record_id = ?2", params![session_id, id])?;
    }
    Ok(())
}

/// What one turn needs to know about the chat's team rules, read from the
/// database; matching them to the chat's changes needs no connection.
#[derive(Debug, Default)]
pub struct TurnRules {
    /// Shared rules with globs this chat has not been reminded of yet.
    pub candidates: Vec<MemoryRecord>,
    /// Every shared rule with globs, for a harness's commit hook.
    pub commit_rules: Vec<serde_json::Value>,
    /// The chat's folder, when there is a candidate to match.
    pub folder: Option<PathBuf>,
}

/// Read the chat's rules for one turn. A chat with no shared rule that has
/// globs costs no git command: `folder` is only looked up for candidates.
/// With "Use in new chats" off the memory packet carries no team rule, so
/// neither does this: no reminder, and an empty commit list that clears the
/// rules a harness hook was given before.
pub fn read(db: &Connection, session_id: &str) -> Result<TurnRules, BridgeError> {
    if !crate::memory_packet::injection_enabled(db, bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE)? {
        return Ok(TurnRules::default());
    }
    let rules = chat_rules::team_for_chat(db, session_id)?;
    let commit_rules = chat_rules::commit_rules(&rules);
    if commit_rules.is_empty() {
        return Ok(TurnRules::default());
    }
    let already = reminded(db, session_id)?;
    let candidates: Vec<MemoryRecord> = rules
        .into_iter()
        .filter(|rule| chat_rules::globs_of(rule).is_some() && !already.contains(&rule.id))
        .collect();
    let folder = if candidates.is_empty() { None } else { folder_of(db, session_id) };
    Ok(TurnRules { candidates, commit_rules, folder })
}

/// The commit hook's rules of a chat not created yet, in `workspace_id`: what
/// [`read`] will list for it.
pub fn commit_rules_for_draft(db: &Connection, workspace_id: Option<&str>) -> Result<Vec<serde_json::Value>, BridgeError> {
    if !crate::memory_packet::injection_enabled(db, bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE)? {
        return Ok(Vec::new());
    }
    let repository = workspace_id.map(|workspace| super::repository::scope_of_workspace(db, workspace)).transpose()?.flatten();
    Ok(chat_rules::commit_rules(&chat_rules::team_for_repository(db, repository)?))
}

/// The chat's folder, as its turn snapshots are taken in it.
fn folder_of(db: &Connection, session_id: &str) -> Option<PathBuf> {
    db.query_row(
        "SELECT COALESCE(s.cwd, w.path) FROM sessions s LEFT JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = ?1",
        params![session_id],
        |row| row.get::<_, Option<String>>(0),
    )
    .ok()
    .flatten()
    .map(PathBuf::from)
    .filter(|path| path.is_dir())
}

/// A reminder a turn owes: its text and the rules it covers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owed {
    pub text: String,
    pub ids: Vec<String>,
}

/// The reminder for these candidates and the paths the chat changed, if any
/// candidate covers one.
pub fn owed(candidates: &[MemoryRecord], changed: &[String]) -> Option<Owed> {
    let chosen = chat_rules::reminders(candidates, changed, &HashSet::new());
    if chosen.is_empty() {
        return None;
    }
    Some(Owed {
        text: chat_rules::reminder_text(&chosen),
        ids: chosen.iter().map(|rule| rule.id.clone()).collect(),
    })
}

/// The longest a queued follow-up waits for the snapshot of the turn before
/// it, which ended a moment ago.
pub const QUEUED_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// Everything one turn sends about team rules, from its [`read`]: the
/// reminder it owes and the commit hook's list. Never fails a turn: an error
/// reading the rules or the chat's changes means no reminder this turn, said
/// on stderr.
///
/// `wait` is how long to wait for a snapshot still being written. A message
/// the person just sent waits for nothing: it is matched without a late
/// snapshot, and the turn after gets the reminder. Hold no database lock.
pub fn for_rules(session_id: &str, rules: Result<TurnRules, BridgeError>, wait: std::time::Duration) -> (Option<Owed>, Vec<serde_json::Value>) {
    let rules = match rules {
        Ok(rules) => rules,
        Err(error) => {
            eprintln!("[bridge] team rule reminder for {session_id} skipped: {error}");
            return (None, Vec::new());
        }
    };
    let Some(folder) = rules.folder.as_deref() else {
        return (None, rules.commit_rules);
    };
    if !wait.is_zero() && !crate::chat_changes::wait_for_end(session_id, wait) {
        eprintln!("[bridge] team rule reminder for {session_id}: the last turn's snapshot is late, matching without it");
    }
    let changed = match crate::chat_changes::touched_paths(folder, session_id) {
        Ok(changed) => changed,
        Err(error) => {
            eprintln!("[bridge] team rule reminder for {session_id} skipped: {error}");
            return (None, rules.commit_rules);
        }
    };
    (owed(&rules.candidates, &changed), rules.commit_rules)
}

#[cfg(test)]
#[path = "rule_reminders_tests.rs"]
pub(crate) mod tests;
