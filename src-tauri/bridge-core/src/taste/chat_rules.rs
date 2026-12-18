use bridge_protocol::messages::MemoryRecord;
use rusqlite::Connection;

use crate::BridgeError;

pub const MAX_TASTE_RULES_IN_PACKET: usize = 8;
pub const CODE_KIND: &str = "code_prefer";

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

pub fn is_shared(rule: &MemoryRecord) -> bool {
    rule.visibility == "org" || rule.visibility == "team"
}

pub fn team_for_chat(db: &Connection, session_id: &str) -> Result<Vec<MemoryRecord>, BridgeError> {
    let repository = super::repository::scope_of_session(db, session_id)?;
    let account = crate::memory_ledger::account_memory_scope();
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

pub const TEAM_HEADING: &str = "Team rules your organization's admins set, cited by id. Required ones are locked. \
Follow them when you work in this repository:\n";

pub fn team_line(rule: &MemoryRecord) -> String {
    let short_id: String = rule.id.chars().take(8).collect();
    let required = if rule.locked { "required team rule" } else { "team rule" };
    let owner = rule.cloud_owner_name.as_deref().map(|name| format!(" ({})", crate::memory_packet::render_body(name))).unwrap_or_default();
    let paths = rule.path_globs.as_ref().filter(|globs| !globs.is_empty()).map(|globs| format!(" (paths: {})", globs.join(", "))).unwrap_or_default();
    let verb = if rule.kind == "review_avoid" { "Avoid" } else { "Prefer" };
    format!("[{short_id}] {required}{owner}{paths}: {verb}: {}", crate::memory_packet::render_body(&rule.body))
}

pub fn team_left_out(count: usize) -> String {
    if count == 1 {
        "1 more team rule was left out for space.".to_owned()
    } else {
        format!("{count} more team rules were left out for space.")
    }
}

pub const HEADING: &str = "Code rules the person set from their own code reviews, cited by id. Follow them when you \
write or change code in this repository:\n";

pub fn line(rule: &MemoryRecord) -> String {
    let short_id: String = rule.id.chars().take(8).collect();
    let paths = rule.path_globs.as_ref().filter(|globs| !globs.is_empty()).map(|globs| format!(" (paths: {})", globs.join(", "))).unwrap_or_default();
    format!("[{short_id}] code rule{paths}: {}", crate::memory_packet::render_body(&rule.body))
}

#[cfg(test)]
#[path = "chat_rules_tests.rs"]
mod tests;
