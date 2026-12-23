//! Taste from the moments a person steps in.
//!
//! The hidden turn that reads a quiet chat for memory answers a second,
//! separate block here: the messages in which the person corrected how the
//! agent works or what it makes. Each becomes one short `code_prefer` rule with
//! the person's own words as its evidence, for the chat's repository. The same
//! correction again lends its rule the evidence; the same correction in a
//! second repository makes the rule one for every repository; a changed mind
//! replaces the rule.
//!
//! There is no queue in Automatic: a correction is the person saying it once,
//! and the Taste tab is where they take it back. What keeps other people's
//! words out is the gate below, not the model's word.

use std::collections::BTreeSet;

use bridge_protocol::messages::{MemoryRecord, ACCOUNT_MEMORY_SCOPE};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::learn::{KIND_CODE_PREFER, MAX_RULE_CHARS};
use super::signals;
use crate::{memory_ledger, BridgeError};

pub const FENCE_TAG: &str = "bridge-taste-corrections";
/// Corrections one run may save.
pub const MAX_PER_RUN: usize = 5;
/// The longest message a correction is taken from. People correct in a line or
/// two; a long message is mostly text pasted from somewhere else.
pub const MAX_MESSAGE_CHARS: usize = 1_000;
/// Rules shown to the model as already saved, and as removed.
const MAX_KNOWN_RULES: i64 = 40;
const MAX_REMOVED_RULES: i64 = 20;
/// Word overlap at which a rule repeats one the model did not name. High,
/// because a rule that reverses another shares most of its words.
const REPEAT_OVERLAP: f64 = 0.8;

/// The second job, appended to the memory extractor's instructions.
pub const INSTRUCTIONS: &str = "\n\nYou have a second, separate job on the same conversation: find the \
moments where the user corrected how the assistant works or what it makes. The rules above about cues, \
quotes and one-off requests are for the first job; these are for this one.\n\n\
A correction is a message in which the user steps in on something the assistant just did, wrote, chose or \
proposed, and shows what they want done differently, in a way that would still hold in later tasks. It can \
be a complaint (\"this looks AI generated\"), a choice of one way over another, or a rule.\n\n\
These are not corrections:\n\
- a request for the next piece of work, or a change to this one thing only (a colour, a name, a number, a missing button)\n\
- a decision about the one thing being made in this conversation: what this page, deck, message or release should include, keep or leave as it was\n\
- who to send something to, or which file, branch or account to use this time\n\
- a bug report, an error or a log\n\
- a question, an approval, thanks, or \"continue\"\n\
- a fact about the user, their plans, or what their product should do\n\
- words the user pasted or quoted from someone else: another agent, a teammate, a review, a document, a web page\n\
- instructions added by a tool or a skill\n\n\
Test each one before you keep it: imagine a different task next month, with none of this conversation \
known. Would an agent that ignored the rule annoy the user again? If the rule only makes sense for the task \
in this conversation, leave it out.\n\n\
Most conversations have none. When unsure, leave it out.\n\n\
For each correction write:\n\
- entry: the bracketed id of the user message\n\
- quote: the user's own words that show it, copied exactly, typos included, at most 200 characters\n\
- rule: one plain instruction an agent can follow in a later task, under 240 characters. Say only what the \
quote supports. Name what it is about, so it reads alone. Do not make it wider than the user did, and do not \
name a person. When the user corrects the same thing twice, write it once.\n\
- same: only when a rule under Saved rules or Removed rules already says it, that rule's id, such as r1\n\
- replaces: only when the correction reverses a rule under Saved rules, that rule's id\n\n\
After the first block, answer this job with a second fenced code block tagged bridge-taste-corrections \
holding a JSON array of these objects, at most 5. An empty array is the usual answer.\n\
What you report as a correction is not also a memory: leave it out of the first block. Always give both blocks.";

/// A rule the digest listed, by the alias the model may name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnownRule {
    pub alias: String,
    pub id: String,
}

/// The rules a chat's corrections are checked against, as digest text: what is
/// saved for `scope` and for every repository, what corrections taught in
/// other repositories, and what the person removed.
pub fn known_rules(db: &Connection, scope: &str) -> Result<(String, Vec<KnownRule>), BridgeError> {
    let read = |sql: &str, limit: i64| -> Result<Vec<(String, String)>, BridgeError> {
        let mut statement = db.prepare(sql)?;
        let rows = statement.query_map(params![scope, ACCOUNT_MEMORY_SCOPE, limit], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    };
    let saved = read(
        "SELECT id, body FROM memory_records r
         WHERE layer='taste' AND visibility='private' AND status IN ('active','proposed','paused')
           AND (scope_key IN (?1,?2) OR EXISTS(
               SELECT 1 FROM memory_evidence e JOIN taste_signals s ON s.id=e.signal_id
               WHERE e.record_id=r.id AND s.source='chat_correction'))
         ORDER BY scope_key=?1 DESC, updated_at DESC, id LIMIT ?3",
        MAX_KNOWN_RULES,
    )?;
    let removed = read(
        "SELECT id, body FROM memory_records
         WHERE layer='taste' AND visibility='private' AND status IN ('deleted','rejected') AND trim(body)<>''
           AND scope_key IN (?1,?2)
         ORDER BY updated_at DESC, id LIMIT ?3",
        MAX_REMOVED_RULES,
    )?;
    let mut text = String::new();
    let mut known = Vec::new();
    for (heading, rules) in [("Saved rules:\n", saved), ("Removed rules, never to be saved again:\n", removed)] {
        if rules.is_empty() {
            continue;
        }
        text.push_str(heading);
        for (id, body) in rules {
            let alias = format!("r{}", known.len() + 1);
            let body: String = body.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(MAX_RULE_CHARS).collect();
            text.push_str(&format!("[{alias}] {body}\n"));
            known.push(KnownRule { alias, id });
        }
        text.push('\n');
    }
    Ok((text, known))
}

/// One correction as the model reports it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Correction {
    pub entry: String,
    pub quote: String,
    pub rule: String,
    #[serde(default)]
    pub same: Option<String>,
    #[serde(default)]
    pub replaces: Option<String>,
}

/// The corrections in an answer, unreadable ones left out. `None` when the
/// block is missing or is not a JSON array.
pub fn parse(answer: &str) -> Option<Vec<Correction>> {
    let (_, after) = answer.rsplit_once(&format!("```{FENCE_TAG}"))?;
    let (block, _) = after.split_once("```")?;
    let elements: Vec<serde_json::Value> = serde_json::from_str(block.trim()).ok()?;
    Some(elements.into_iter().filter_map(|element| serde_json::from_value(element).ok()).collect())
}

/// What one run learned.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Report {
    /// Rules saved, active or waiting by the mode.
    pub saved: Vec<String>,
    /// Corrections that made a known rule stronger.
    pub confirmed: usize,
    /// Corrections already recorded, or matching a rule the person removed.
    pub known: usize,
    pub refused: usize,
}

impl Report {
    pub fn changed(&self) -> bool {
        !self.saved.is_empty() || self.confirmed > 0
    }
}

fn squeeze(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A message without its quoted lines and code blocks: what is left is what
/// the person says in their own voice.
fn own_words(message: &str) -> String {
    let mut in_code = false;
    let mut kept = Vec::new();
    for line in message.lines() {
        let start = line.trim_start();
        if start.starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if !in_code && !start.starts_with('>') {
            kept.push(line);
        }
    }
    squeeze(&kept.join(" "))
}

/// A user message of `session_id` that answers something an agent said, with
/// when it was sent.
fn answering_message(db: &Connection, session_id: &str, entry: &str) -> Result<Option<(String, String)>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT coalesce(json_extract(u.payload,'$.text'), ''), u.created_at FROM session_entries u
             WHERE u.id=?1 AND u.session_id=?2 AND u.kind='user.message' AND u.context_visibility IN ('eligible','visible')
               AND EXISTS(SELECT 1 FROM session_entries a
                          WHERE a.session_id=u.session_id AND a.kind='assistant.message' AND a.sequence < u.sequence)",
            params![entry, session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

/// A correction that passed the gate.
struct Accepted {
    entry: String,
    quote: String,
    rule: String,
    at: String,
}

fn accept(db: &Connection, session_id: &str, correction: &Correction) -> Result<Option<Accepted>, BridgeError> {
    let entry = correction.entry.trim().trim_start_matches('[').trim_end_matches(']').trim();
    let Some((message, at)) = answering_message(db, session_id, entry)? else { return Ok(None) };
    let quote = squeeze(&correction.quote);
    let rule = squeeze(&correction.rule);
    let ok = message.chars().count() <= MAX_MESSAGE_CHARS
        && quote.split(' ').filter(|word| word.chars().any(char::is_alphanumeric)).count() >= 2
        && own_words(&message).contains(&quote)
        && !rule.is_empty()
        && rule.chars().count() <= MAX_RULE_CHARS
        && memory_ledger::require_body(&rule).is_ok()
        && !crate::memory_extraction::contains_secret_material(&rule)
        && !crate::memory_extraction::contains_secret_material(&quote)
        && !crate::knowledge::mentions_private_subject(&rule)
        && !crate::knowledge::mentions_private_subject(&quote);
    Ok(ok.then(|| Accepted { entry: entry.to_string(), quote, rule, at }))
}

/// The rule the model named by its alias.
fn named(db: &Connection, known: &[KnownRule], alias: Option<&str>) -> Result<Option<MemoryRecord>, BridgeError> {
    match alias.and_then(|alias| known.iter().find(|known| known.alias == alias.trim())) {
        Some(known) => memory_ledger::load_record(db, &known.id),
        None => Ok(None),
    }
}

/// A rule in this scope or for every repository that says `rule` in nearly the
/// same words, without saying the opposite. Never `reversed`, the one the
/// correction goes against: a reversal may share most of its words.
fn worded_alike(db: &Connection, scope: &str, rule: &str, reversed: Option<&str>) -> Result<Option<MemoryRecord>, BridgeError> {
    use crate::memory_extraction::has_negative_polarity as negative;
    let mut statement = db.prepare(
        "SELECT id, body FROM memory_records
         WHERE layer='taste' AND visibility='private' AND scope_key IN (?1,?2)
           AND status IN ('active','proposed','paused','rejected','deleted')
         ORDER BY status IN ('rejected','deleted') DESC, updated_at DESC, id",
    )?;
    let rows = statement.query_map(params![scope, ACCOUNT_MEMORY_SCOPE], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
    for row in rows {
        let (id, body) = row?;
        let alike = crate::reviews::merge::title_overlap(rule, &body) >= REPEAT_OVERLAP && negative(rule) == negative(&body);
        if alike && reversed != Some(id.as_str()) {
            return memory_ledger::load_record(db, &id);
        }
    }
    Ok(None)
}

/// Save the corrections in `answer`, made in `session_id`. `automatic` makes a
/// new rule active at once; otherwise it waits in the Taste tab.
pub fn learn(db: &Connection, session_id: &str, automatic: bool, known: &[KnownRule], answer: &str) -> Result<Report, BridgeError> {
    let mut report = Report::default();
    let Some(corrections) = parse(answer) else { return Ok(report) };
    let scope = scope_of(db, session_id)?;
    report.refused += corrections.len().saturating_sub(MAX_PER_RUN);
    for correction in corrections.into_iter().take(MAX_PER_RUN) {
        let Some(accepted) = accept(db, session_id, &correction)? else {
            report.refused += 1;
            continue;
        };
        let reversed = named(db, known, correction.replaces.as_deref())?.filter(|old| matches!(old.status.as_str(), "active" | "proposed" | "paused"));
        let repeat = match named(db, known, correction.same.as_deref())? {
            Some(rule) => Some(rule),
            None => worded_alike(db, &scope, &accepted.rule, reversed.as_ref().map(|old| old.id.as_str()))?,
        };
        // A chat speaks for its own scope: another repository keeps its rule,
        // and a rule for every repository still holds in the others.
        let replaced = reversed.filter(|old| old.scope_key == scope);
        if repeat.as_ref().is_some_and(|rule| matches!(rule.status.as_str(), "deleted" | "rejected")) {
            report.known += 1;
            continue;
        }
        memory_ledger::with_savepoint(db, || {
            let Some(signal) = signals::record_correction(db, &scope, session_id, &subject(&accepted), &accepted.quote, &accepted.at)? else {
                report.known += 1;
                return Ok(());
            };
            match repeat {
                Some(rule) if rule.scope_key == scope || rule.scope_key == ACCOUNT_MEMORY_SCOPE => {
                    memory_ledger::add_evidence(db, &rule.id, &signal, 1.0, &accepted.at)?;
                    report.confirmed += 1;
                }
                // Said in a second repository: now one rule for all of them.
                Some(rule) => {
                    let id = save(db, ACCOUNT_MEMORY_SCOPE, &rule.body, &signal, &accepted.at, Some(&rule), automatic)?;
                    db.execute(
                        "INSERT OR IGNORE INTO memory_evidence(record_id, signal_id, weight, added_at)
                         SELECT ?1, signal_id, weight, added_at FROM memory_evidence WHERE record_id=?2",
                        params![id, rule.id],
                    )?;
                    report.saved.push(id);
                }
                None => report.saved.push(save(db, &scope, &accepted.rule, &signal, &accepted.at, replaced.as_ref(), automatic)?),
            }
            Ok(())
        })?;
    }
    Ok(report)
}

/// The scope a chat's corrections belong to: its repository, or every one for
/// a chat that works in none.
pub fn scope_of(db: &Connection, session_id: &str) -> Result<String, BridgeError> {
    Ok(super::repository::scope_of_session(db, session_id)?.unwrap_or_else(|| ACCOUNT_MEMORY_SCOPE.to_string()))
}

/// What a correction is about, stable across runs that read the chat again.
fn subject(accepted: &Accepted) -> String {
    let digest = format!("{:x}", Sha256::digest(accepted.quote.as_bytes()));
    format!("{}:{}", accepted.entry, &digest[..12])
}

/// Write a rule with its evidence, and make it active unless it must wait: in
/// Review first, or when it would end a rule the person wrote or pinned.
fn save(
    db: &Connection,
    scope: &str,
    rule: &str,
    signal: &str,
    at: &str,
    replaces: Option<&MemoryRecord>,
    automatic: bool,
) -> Result<String, BridgeError> {
    let id = memory_ledger::insert_taste_proposal(db, scope, KIND_CODE_PREFER, rule, None, None, &[(signal.to_string(), 1.0)], at)?;
    if let Some(old) = replaces {
        db.execute("UPDATE memory_records SET supersedes=?2 WHERE id=?1", params![id, old.id])?;
    }
    let protected = replaces.is_some_and(|old| old.pinned || old.provenance == "user_explicit");
    if automatic && !protected && !crate::memory_consolidation::scope_full(db, scope)? {
        memory_ledger::approve(db, &id)?;
    }
    Ok(id)
}

/// The rules with a correction behind them.
pub fn corrected_rules(db: &Connection) -> Result<BTreeSet<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT DISTINCT e.record_id FROM memory_evidence e JOIN taste_signals s ON s.id=e.signal_id
         WHERE s.source='chat_correction'",
    )?;
    let rows = statement.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

#[cfg(test)]
#[path = "corrections_tests.rs"]
mod tests;
