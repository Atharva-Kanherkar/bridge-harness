//! Coding agents get the person's code taste (#1204), and their team's rules.
//!
//! A chat's memory packet carries the `code_prefer` rules the person approved
//! for its repository, and those for every repository: at most
//! [`MAX_TASTE_RULES_IN_PACKET`], the repository's first, then the most
//! trusted. Claude, Codex and OpenCode read the same packet, so they all write
//! code the way the person's reviews ask for. Paths are shown, not filtered:
//! a chat has no changed files yet to match them against.
//!
//! Rules their organization or a team of theirs set (playbooks, Team
//! Dashboard 16) come apart from those, every kind of them, under their own
//! heading and before them: [`team_for_chat`]. The cap never drops one; the
//! packet's budget gives them its space first.

use bridge_protocol::messages::MemoryRecord;
use rusqlite::Connection;

use crate::BridgeError;

/// Code rules one packet carries.
pub const MAX_TASTE_RULES_IN_PACKET: usize = 8;
/// The kind of rule a coding agent follows.
pub const CODE_KIND: &str = "code_prefer";

/// The code rules a chat is given.
pub fn for_chat(db: &Connection, session_id: &str) -> Result<Vec<MemoryRecord>, BridgeError> {
    let repository = super::repository::scope_of_session(db, session_id)?;
    let account = crate::memory_ledger::account_memory_scope();
    let personal = crate::memory_ledger::list_taste(db, None)?;
    let mut rules: Vec<MemoryRecord> = crate::cloud_sync::effective::effective_taste_rules(db, personal, None)?
        .into_iter()
        .filter(|rule| rule.kind == CODE_KIND && !is_shared(rule))
        .filter(|rule| rule.scope_key == account || Some(&rule.scope_key) == repository.as_ref())
        .collect();
    rules.sort_by(|a, b| {
        (b.scope_key != account)
            .cmp(&(a.scope_key != account))
            .then(b.outcome_score.total_cmp(&a.outcome_score))
            .then(b.updated_at.cmp(&a.updated_at))
            .then(a.id.cmp(&b.id))
    });
    rules.truncate(MAX_TASTE_RULES_IN_PACKET);
    Ok(rules)
}

/// Whether a rule is one an organization or a team holds, not the person.
pub fn is_shared(rule: &MemoryRecord) -> bool {
    rule.visibility == "org" || rule.visibility == "team"
}

/// The rules the chat's organization and teams set, every kind, for every
/// repository or the chat's own: locked (Required) ones first, then the
/// organization's before a team's, then the newest. Never capped here.
pub fn team_for_chat(db: &Connection, session_id: &str) -> Result<Vec<MemoryRecord>, BridgeError> {
    let repository = super::repository::scope_of_session(db, session_id)?;
    let account = crate::memory_ledger::account_memory_scope();
    // The person's own rules go in too: an unlocked team rule they paused or
    // rewrote resolves to theirs, which [`for_chat`] then speaks for.
    let personal = crate::memory_ledger::list_taste(db, None)?;
    let mut rules: Vec<MemoryRecord> = crate::cloud_sync::effective::effective_taste_rules(db, personal, None)?
        .into_iter()
        .filter(is_shared)
        .filter(|rule| rule.scope_key == account || Some(&rule.scope_key) == repository.as_ref())
        .collect();
    rules.sort_by(|a, b| {
        b.locked
            .cmp(&a.locked)
            .then((a.visibility != "org").cmp(&(b.visibility != "org")))
            .then(b.updated_at.cmp(&a.updated_at))
            .then(a.id.cmp(&b.id))
    });
    Ok(rules)
}

/// The packet's heading over the team rules.
pub const TEAM_HEADING: &str = "Team rules your organization's admins set, cited by id. Required ones are locked. \
Follow them when you work in this repository:\n";

/// One team rule's line, without its trailing newline.
pub fn team_line(rule: &MemoryRecord) -> String {
    let short_id: String = rule.id.chars().take(8).collect();
    let required = if rule.locked { "required team rule" } else { "team rule" };
    let owner = rule.cloud_owner_name.as_deref().map(|name| format!(" ({})", crate::memory_packet::render_body(name))).unwrap_or_default();
    let paths = rule.path_globs.as_ref().filter(|globs| !globs.is_empty()).map(|globs| format!(" (paths: {})", globs.join(", "))).unwrap_or_default();
    let verb = if rule.kind == "review_avoid" { "Avoid" } else { "Prefer" };
    format!("[{short_id}] {required}{owner}{paths}: {verb}: {}", crate::memory_packet::render_body(&rule.body))
}

/// The line that says how many team rules did not fit.
pub fn team_left_out(count: usize) -> String {
    if count == 1 {
        "1 more team rule was left out for space.".to_owned()
    } else {
        format!("{count} more team rules were left out for space.")
    }
}

/// The packet's heading over the code rules.
pub const HEADING: &str = "Code rules the person set from their own code reviews, cited by id. Follow them when you \
write or change code in this repository:\n";

/// One rule's line, without its trailing newline.
pub fn line(rule: &MemoryRecord) -> String {
    let short_id: String = rule.id.chars().take(8).collect();
    let paths = rule.path_globs.as_ref().filter(|globs| !globs.is_empty()).map(|globs| format!(" (paths: {})", globs.join(", "))).unwrap_or_default();
    format!("[{short_id}] code rule{paths}: {}", crate::memory_packet::render_body(&rule.body))
}

#[cfg(test)]
#[path = "chat_rules_tests.rs"]
mod tests;
