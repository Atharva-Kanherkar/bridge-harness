//! Coding agents get the person's code taste (#1204), and their team's rules.
//!
//! A chat's memory packet carries the `code_prefer` rules the person taught or
//! wrote for its repository, and those for every repository: at most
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
pub const MAX_TASTE_RULES_IN_PACKET: usize = 12;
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
    team_for_repository(db, super::repository::scope_of_session(db, session_id)?)
}

/// [`team_for_chat`] by the scope of the chat's repository, for a chat that
/// has no row yet.
pub fn team_for_repository(db: &Connection, repository: Option<String>) -> Result<Vec<MemoryRecord>, BridgeError> {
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
Follow them when you work in this repository. Before you commit or open a PR, check your changes against them:\n";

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

/// Team rules one turn may be reminded of. The rest stay owed for a later turn.
pub const MAX_REMINDERS_PER_TURN: usize = 8;
/// Characters of rule lines one turn's reminder may hold.
pub const MAX_REMINDER_CHARS: usize = 2_000;

/// The heading over a turn's team rule reminder.
pub const REMINDER_HEADING: &str = "This chat's changes touch files these team rules cover. Check your changes against \
them before you commit or open a PR:\n";

/// Whether a rule's glob covers a repository path, as review rules match
/// them ([`crate::policy::glob_matches`]): `**` spans folders, `*` and `?`
/// stay in one. A glob without a `/` names a file in any folder, as a
/// `.gitignore` line does. The sidecar's commit hook matches the same way;
/// `testing/fixtures/taste-rule-globs.json` holds both to it.
pub fn glob_covers(glob: &str, path: &str) -> bool {
    let glob = glob.trim().trim_start_matches("./");
    let path = path.trim_start_matches("./");
    if glob.is_empty() || path.is_empty() {
        return false;
    }
    if glob.contains('/') {
        crate::policy::glob_matches(glob, path)
    } else {
        path.rsplit('/').next().is_some_and(|name| crate::policy::glob_matches(glob, name))
    }
}

/// A rule's globs, when it has any.
pub fn globs_of(rule: &MemoryRecord) -> Option<&[String]> {
    rule.path_globs.as_deref().filter(|globs| globs.iter().any(|glob| !glob.trim().is_empty()))
}

/// Whether any of a rule's globs covers any of these paths.
pub fn covers_any(rule: &MemoryRecord, paths: &[String]) -> bool {
    globs_of(rule).is_some_and(|globs| globs.iter().any(|glob| paths.iter().any(|path| glob_covers(glob, path))))
}

/// The team rules a turn is reminded of: shared rules with globs, not yet
/// reminded in this chat, that cover a path the chat changed. In `rules`'
/// order ([`team_for_chat`]: Required first), at most
/// [`MAX_REMINDERS_PER_TURN`] and [`MAX_REMINDER_CHARS`] of lines.
pub fn reminders<'a>(
    rules: &'a [MemoryRecord],
    changed: &[String],
    already: &std::collections::HashSet<String>,
) -> Vec<&'a MemoryRecord> {
    let mut chosen = Vec::new();
    let mut chars = 0;
    for rule in rules.iter().filter(|rule| is_shared(rule) && !already.contains(&rule.id) && covers_any(rule, changed)) {
        let length = team_line(rule).chars().count() + 1;
        if chosen.len() == MAX_REMINDERS_PER_TURN || (!chosen.is_empty() && chars + length > MAX_REMINDER_CHARS) {
            break;
        }
        chars += length;
        chosen.push(rule);
    }
    chosen
}

/// A turn's reminder text: the heading, then each rule as its packet line.
pub fn reminder_text(rules: &[&MemoryRecord]) -> String {
    let mut text = String::from(REMINDER_HEADING);
    for rule in rules {
        text.push_str(&team_line(rule));
        text.push('\n');
    }
    text
}

/// The rules a harness's commit hook checks a commit or PR against: the
/// shared rules with globs, each as its packet line.
pub fn commit_rules(rules: &[MemoryRecord]) -> Vec<serde_json::Value> {
    rules
        .iter()
        .filter(|rule| is_shared(rule))
        .filter_map(|rule| {
            let globs: Vec<&str> = globs_of(rule)?.iter().map(|glob| glob.trim()).filter(|glob| !glob.is_empty()).collect();
            Some(serde_json::json!({ "id": rule.id, "line": team_line(rule), "globs": globs }))
        })
        .collect()
}

/// The packet's heading over the code rules.
pub const HEADING: &str = "Rules the person set by correcting agents and editing reviews, cited by id. Follow them in \
this repository, in how you work and in what you write. When two disagree, the earlier one holds:\n";

/// One rule's line, without its trailing newline.
pub fn line(rule: &MemoryRecord) -> String {
    let short_id: String = rule.id.chars().take(8).collect();
    let paths = rule.path_globs.as_ref().filter(|globs| !globs.is_empty()).map(|globs| format!(" (paths: {})", globs.join(", "))).unwrap_or_default();
    format!("[{short_id}] rule{paths}: {}", crate::memory_packet::render_body(&rule.body))
}

#[cfg(test)]
#[path = "chat_rules_tests.rs"]
mod tests;
