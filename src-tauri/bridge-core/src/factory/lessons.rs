//! Lessons from verified failures, offered as pull requests.
//!
//! When the same check fails on more than one task of a repository, an
//! agent may propose a lesson: a Taste rule, a gate or a path rule, the way
//! Reflexion (Shinn et al., 2023) turns failures into verbal lessons for the
//! next attempt. A lesson is grounded: it cites the audited
//! `verification_failed` events it learns from, and a citation that is not
//! one of them is refused. Like `taste::learn`, nothing is applied: an
//! accepted lesson is stored `proposed` and offered as a pull request a
//! person reviews. Like `taste::permissions`, a lesson may only ever ask
//! agents to do less: one that raises a tier, lowers a risk, removes a gate,
//! opens egress, turns CI or cross-family verification off, grows a budget
//! or allows what a rule avoided is refused. At most [`MAX_PER_DAY`] are
//! accepted per repository a day, so the queue never floods.

use std::collections::{BTreeMap, BTreeSet};

use bridge_protocol::messages::{self as wire, FactoryLessonKind};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::autonomy::PathRules;
use super::blueprint::extract_block;
use super::codeowners;
use super::config_toml::{FactoryFile, Tier};
use super::machine::{AutonomyTier, RiskClass};
use super::store::{self, FactoryError, NewOutboxItem, OwnerScope};
use crate::BridgeError;

pub const FENCE: &str = "bridge-factory-lesson";
/// Lessons accepted per repository per UTC day.
pub const MAX_PER_DAY: i64 = 3;
/// Tasks a failure must be seen on to recur.
pub const MIN_TASKS: usize = 2;
pub const OUTBOX_OPEN_LESSON_PR: &str = "open_lesson_pr";
pub const MAX_TITLE_CHARS: usize = 120;
pub const MAX_BODY_CHARS: usize = 4000;
pub const MAX_CITES: usize = 20;
const MAX_CHANGE_BYTES: usize = 4096;
const MAX_SUMMARY_CHARS: usize = 160;
/// The most recent failure events read when grouping.
const RECENT_FAILURES: i64 = 2000;
const MAX_RECURRING: usize = 50;
/// The audit event a lesson cites.
pub const FAILURE_EVENT: &str = "verification_failed";

pub const UNGROUNDED: &str = "ungrounded";
pub const INVENTED_CITATION: &str = "invented_citation";
pub const WIDENS_PERMISSIONS: &str = "widens_permissions";
pub const DAILY_CAP: &str = "daily_cap";
pub const DUPLICATE: &str = "duplicate";
pub const INVALID_LESSON: &str = "invalid_lesson";

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS factory_lessons (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            org_id TEXT,
            repo_id TEXT NOT NULL,
            title TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('taste_rule', 'gate', 'path_rule')),
            body TEXT NOT NULL,
            cites_json TEXT NOT NULL,
            change_json TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('proposed')),
            pr_number INTEGER,
            pr_url TEXT,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE (owner_id, repo_id, fingerprint)
        );
        CREATE INDEX IF NOT EXISTS idx_factory_lessons_day ON factory_lessons(owner_id, repo_id, created_at);",
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Recurring findings

/// A check's summary as failures are grouped by: lower case, commit hashes
/// and numbers folded, whitespace collapsed.
pub fn normalize(summary: &str) -> String {
    let mut out = String::new();
    for word in summary.to_lowercase().split_whitespace() {
        let hex = word.len() >= 7 && word.chars().all(|c| c.is_ascii_hexdigit()) && word.chars().any(|c| c.is_ascii_digit());
        let folded: String = if hex {
            "<hash>".to_owned()
        } else {
            let mut folded = String::new();
            for c in word.chars() {
                if c.is_ascii_digit() {
                    if !folded.ends_with('#') {
                        folded.push('#');
                    }
                } else {
                    folded.push(c);
                }
            }
            folded
        };
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&folded);
    }
    out.chars().take(MAX_SUMMARY_CHARS).collect()
}

/// Failures of `repo_id` seen on at least [`MIN_TASKS`] tasks, most tasks
/// first, from the recent `verification_failed` events.
pub fn recurring(db: &Connection, scope: &OwnerScope, repo_id: &str) -> Result<Vec<wire::FactoryRecurringFinding>, FactoryError> {
    let events: Vec<(String, Option<String>, String)> = {
        let mut statement = db.prepare(
            "SELECT id, task_id, payload_json FROM factory_audit_events
              WHERE owner_id = ?1 AND org_id IS ?2 AND event_kind = ?3 ORDER BY seq DESC LIMIT ?4",
        )?;
        let rows = statement.query_map(params![scope.owner_id, scope.org_id, FAILURE_EVENT, RECENT_FAILURES], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        rows.collect::<Result<_, _>>()?
    };
    let mut groups: BTreeMap<(String, String), (BTreeSet<String>, BTreeSet<String>)> = BTreeMap::new();
    for (event_id, task_id, payload) in events {
        let Ok(payload) = serde_json::from_str::<Value>(&payload) else { continue };
        if payload.get("repo").and_then(Value::as_str) != Some(repo_id) {
            continue;
        }
        for failure in payload.get("failures").and_then(Value::as_array).into_iter().flatten() {
            let text = |key: &str| failure.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
            let summary = if text("summary").trim().is_empty() { text("name") } else { text("summary") };
            let entry = groups.entry((text("dimension"), normalize(&summary))).or_default();
            if let Some(task_id) = &task_id {
                entry.0.insert(task_id.clone());
            }
            entry.1.insert(event_id.clone());
        }
    }
    let mut found: Vec<wire::FactoryRecurringFinding> = groups
        .into_iter()
        .filter(|(_, (tasks, _))| tasks.len() >= MIN_TASKS)
        .map(|((dimension, summary), (tasks, events))| wire::FactoryRecurringFinding {
            dimension,
            summary,
            task_ids: tasks.into_iter().collect(),
            event_ids: events.into_iter().collect(),
        })
        .collect();
    found.sort_by(|a, b| b.task_ids.len().cmp(&a.task_ids.len()).then_with(|| a.summary.cmp(&b.summary)));
    found.truncate(MAX_RECURRING);
    Ok(found)
}

// ---------------------------------------------------------------------------
// Proposals

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    title: String,
    kind: FactoryLessonKind,
    body: String,
    #[serde(default)]
    cites: Vec<String>,
    change: Value,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TasteChange {
    verb: String,
    rule: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GateChange {
    name: String,
    kind: String,
    command: Option<String>,
    reviewer: Option<String>,
    #[serde(default)]
    applies_to: Vec<String>,
    #[serde(default)]
    remove: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PathRuleChange {
    glob: String,
    max_tier: Tier,
    risk_class: Option<RiskClass>,
    #[serde(default)]
    required_approvers: Vec<String>,
}

/// Why a proposal is refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
}

fn refuse(code: &'static str, message: impl Into<String>) -> Refusal {
    Refusal { code, message: message.into() }
}

/// A key as compared: lower case, without `_` and `-`.
fn folded_key(key: &str) -> String {
    key.chars().filter(|c| *c != '_' && *c != '-').flat_map(char::to_lowercase).collect()
}

/// A change anywhere in the JSON that opens egress, turns a requirement off
/// or grows a budget past the file's.
fn widening_key(value: &Value, file: Option<&FactoryFile>) -> Option<String> {
    let budget = file.map(|file| &file.budget);
    match value {
        Value::Object(map) => {
            for (key, inner) in map {
                let folded = folded_key(key);
                if folded.starts_with("egress") {
                    return Some(format!("`{key}` would open network egress."));
                }
                if matches!(folded.as_str(), "cirequired" | "crossfamilyverification") && inner == &Value::Bool(false) {
                    return Some(format!("`{key} = false` would turn a requirement off."));
                }
                let current = match folded.as_str() {
                    "maxusdcents" => Some(budget.and_then(|budget| budget.max_usd_cents)),
                    "maxtokens" => Some(budget.and_then(|budget| budget.max_tokens)),
                    "maxattemptspertask" => Some(budget.and_then(|budget| budget.max_attempts_per_task.map(i64::from))),
                    _ => None,
                };
                if let (Some(Some(current)), Some(asked)) = (current, inner.as_i64()) {
                    if asked > current {
                        return Some(format!("`{key}` would grow the budget from {current} to {asked}."));
                    }
                }
                if let Some(reason) = widening_key(inner, file) {
                    return Some(reason);
                }
            }
            None
        }
        Value::Array(items) => items.iter().find_map(|item| widening_key(item, file)),
        _ => None,
    }
}

/// The tier and risk the file holds `glob` to now: its own rule if it has
/// one, else the default tier.
fn current_rule(file: Option<&FactoryFile>, glob: &str) -> (Option<AutonomyTier>, Option<RiskClass>) {
    let Some(file) = file else { return (None, None) };
    match file.autonomy.path_rules.iter().find(|rule| rule.glob == glob) {
        Some(rule) => (Some(rule.max_tier.0), rule.risk_class),
        None => {
            let verdict = PathRules::new(Some(file)).verdict(glob);
            (verdict.tier, verdict.risk)
        }
    }
}

/// Check a change against its kind: `Err` refuses it.
fn check_change(kind: FactoryLessonKind, change: &Value, file: Option<&FactoryFile>) -> Result<(), Refusal> {
    if let Some(reason) = widening_key(change, file) {
        return Err(refuse(WIDENS_PERMISSIONS, reason));
    }
    let invalid = |error: serde_json::Error| refuse(INVALID_LESSON, format!("The change does not fit a {} lesson: {error}", kind.as_str()));
    match kind {
        FactoryLessonKind::TasteRule => {
            let change = TasteChange::deserialize(change).map_err(invalid)?;
            if !matches!(change.verb.as_str(), "prefer" | "avoid") {
                return Err(refuse(WIDENS_PERMISSIONS, format!("A taste rule prefers or avoids; `{}` is not one of them.", change.verb)));
            }
            if change.rule.trim().is_empty() || change.rule.chars().count() > MAX_TITLE_CHARS * 2 {
                return Err(refuse(INVALID_LESSON, "A taste rule is 1 to 240 characters."));
            }
        }
        FactoryLessonKind::Gate => {
            let change = GateChange::deserialize(change).map_err(invalid)?;
            if change.remove {
                return Err(refuse(WIDENS_PERMISSIONS, format!("A lesson may add gate `{}`, never remove one.", change.name)));
            }
            match (change.kind.as_str(), &change.command, &change.reviewer) {
                ("deterministic", Some(command), None) if !command.trim().is_empty() => {}
                ("specialist", None, Some(reviewer)) if !reviewer.trim().is_empty() => {}
                ("deterministic" | "specialist", _, _) => {
                    return Err(refuse(INVALID_LESSON, "A deterministic gate has a command, a specialist gate a reviewer."));
                }
                (other, _, _) => return Err(refuse(WIDENS_PERMISSIONS, format!("A gate is deterministic or specialist, not `{other}`."))),
            }
            if change.name.trim().is_empty() || change.applies_to.iter().any(|glob| codeowners::compile(glob).is_none()) {
                return Err(refuse(INVALID_LESSON, "A gate has a name and readable globs."));
            }
        }
        FactoryLessonKind::PathRule => {
            let change = PathRuleChange::deserialize(change).map_err(invalid)?;
            if codeowners::compile(&change.glob).is_none() {
                return Err(refuse(INVALID_LESSON, format!("`{}` is not a pattern Bridge reads.", change.glob)));
            }
            if change.required_approvers.iter().any(|approver| !codeowners::is_owner(approver)) {
                return Err(refuse(INVALID_LESSON, "Approvers are @org/team, @user or an email."));
            }
            let (tier, risk) = current_rule(file, &change.glob);
            if tier.is_some_and(|tier| change.max_tier.0 > tier) {
                return Err(refuse(WIDENS_PERMISSIONS, format!("`{}` is held to {} now; a lesson may not raise it.", change.glob, tier.map_or("", AutonomyTier::as_str))));
            }
            if risk.is_some_and(|risk| change.risk_class.is_none_or(|asked| asked < risk)) {
                return Err(refuse(WIDENS_PERMISSIONS, format!("`{}` is {} risk now; a lesson may not lower it.", change.glob, risk.map_or("", RiskClass::as_str))));
            }
        }
    }
    Ok(())
}

/// JSON with object keys sorted, so two spellings of one change match.
fn canonical(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let sorted: BTreeMap<&String, String> = map.iter().map(|(key, inner)| (key, canonical(inner))).collect();
            let fields: Vec<String> = sorted.into_iter().map(|(key, inner)| format!("{}:{inner}", Value::String(key.clone()))).collect();
            format!("{{{}}}", fields.join(","))
        }
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        other => other.to_string(),
    }
}

fn fingerprint(kind: FactoryLessonKind, change: &Value) -> String {
    let digest = Sha256::digest(format!("{}\n{}", kind.as_str(), canonical(change)).as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Parse and check the proposal's text, before anything is looked up.
fn read(reply: &str) -> Result<Proposal, Refusal> {
    let block = extract_block(reply, FENCE).map_err(|error| refuse(INVALID_LESSON, error.to_string()))?;
    let proposal: Proposal = serde_json::from_str(block).map_err(|error| refuse(INVALID_LESSON, format!("The lesson block is not a lesson: {error}")))?;
    let title = proposal.title.trim();
    if title.is_empty() || title.chars().count() > MAX_TITLE_CHARS || title.chars().any(char::is_control) {
        return Err(refuse(INVALID_LESSON, format!("A title is 1 to {MAX_TITLE_CHARS} characters on one line.")));
    }
    if proposal.body.trim().is_empty() || proposal.body.chars().count() > MAX_BODY_CHARS {
        return Err(refuse(INVALID_LESSON, format!("A body is 1 to {MAX_BODY_CHARS} characters.")));
    }
    if !proposal.change.is_object() || proposal.change.to_string().len() > MAX_CHANGE_BYTES {
        return Err(refuse(INVALID_LESSON, "A change is a JSON object of at most 4 KiB."));
    }
    if proposal.cites.is_empty() {
        return Err(refuse(UNGROUNDED, "A lesson cites the verification failures it learns from."));
    }
    if proposal.cites.len() > MAX_CITES {
        return Err(refuse(INVALID_LESSON, format!("A lesson cites at most {MAX_CITES} failures.")));
    }
    Ok(proposal)
}

/// Every cite is one of the owner's `verification_failed` events for `repo_id`.
fn check_cites(tx: &Connection, scope: &OwnerScope, repo_id: &str, cites: &[String]) -> Result<Option<Refusal>, FactoryError> {
    for cite in cites {
        let payload: Option<String> = tx
            .query_row(
                "SELECT payload_json FROM factory_audit_events WHERE id = ?1 AND owner_id = ?2 AND org_id IS ?3 AND event_kind = ?4",
                params![cite, scope.owner_id, scope.org_id, FAILURE_EVENT],
                |row| row.get(0),
            )
            .optional()?;
        let repo = payload.and_then(|payload| serde_json::from_str::<Value>(&payload).ok()).and_then(|payload| payload.get("repo").and_then(Value::as_str).map(str::to_owned));
        if repo.as_deref() != Some(repo_id) {
            return Ok(Some(refuse(INVENTED_CITATION, format!("`{cite}` is not a verification failure of {repo_id}."))));
        }
    }
    Ok(None)
}

const LESSON_COLUMNS: &str = "id, repo_id, title, kind, body, cites_json, change_json, state, pr_url, created_by, created_at";

fn lesson_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<wire::FactoryLesson> {
    let kind: String = row.get(3)?;
    let cites: String = row.get(5)?;
    let change: String = row.get(6)?;
    Ok(wire::FactoryLesson {
        id: row.get(0)?,
        repo_id: row.get(1)?,
        title: row.get(2)?,
        kind: FactoryLessonKind::parse(&kind).unwrap_or(FactoryLessonKind::TasteRule),
        body: row.get(4)?,
        cites: serde_json::from_str(&cites).unwrap_or_default(),
        change: serde_json::from_str(&change).unwrap_or(Value::Null),
        state: row.get(7)?,
        pr_url: row.get(8)?,
        created_by: row.get(9)?,
        created_at: row.get(10)?,
    })
}

pub fn get_lesson(db: &Connection, scope: &OwnerScope, id: &str) -> Result<Option<wire::FactoryLesson>, FactoryError> {
    Ok(db
        .query_row(
            &format!("SELECT {LESSON_COLUMNS} FROM factory_lessons WHERE id = ?1 AND owner_id = ?2 AND org_id IS ?3"),
            params![id, scope.owner_id, scope.org_id],
            lesson_row,
        )
        .optional()?)
}

pub fn list_lessons(db: &Connection, scope: &OwnerScope, repo_id: &str) -> Result<Vec<wire::FactoryLesson>, FactoryError> {
    let mut statement = db.prepare(&format!(
        "SELECT {LESSON_COLUMNS} FROM factory_lessons WHERE owner_id = ?1 AND org_id IS ?2 AND repo_id = ?3 ORDER BY created_at DESC LIMIT 200"
    ))?;
    let rows = statement.query_map(params![scope.owner_id, scope.org_id, repo_id], lesson_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Take a proposed lesson: refuse it with a code, or store it `proposed`
/// with an outbox row asking for its pull request. Audited either way.
pub fn submit(
    db: &Connection,
    scope: &OwnerScope,
    actor: &str,
    params: &wire::LessonSubmitParams,
    file: Option<&FactoryFile>,
    now: DateTime<Utc>,
) -> Result<wire::LessonSubmitResult, FactoryError> {
    super::git_tokens::RepoSlug::parse(&params.repo_id).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let tx = store::begin(db)?;
    let proposal = read(&params.reply);
    let outcome = match proposal {
        Err(refusal) => Err(refusal),
        Ok(proposal) => match check_cites(&tx, scope, &params.repo_id, &proposal.cites)? {
            Some(refusal) => Err(refusal),
            None => check_change(proposal.kind, &proposal.change, file).map(|()| proposal),
        },
    };
    let outcome = match outcome {
        Err(refusal) => Err(refusal),
        Ok(proposal) => {
            let print = fingerprint(proposal.kind, &proposal.change);
            let seen: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM factory_lessons WHERE owner_id = ?1 AND repo_id = ?2 AND fingerprint = ?3)",
                params![scope.owner_id, params.repo_id, print],
                |row| row.get(0),
            )?;
            let day = stamp(now.date_naive().and_hms_opt(0, 0, 0).unwrap_or_default().and_utc());
            let today: i64 = tx.query_row(
                "SELECT COUNT(*) FROM factory_lessons WHERE owner_id = ?1 AND org_id IS ?2 AND repo_id = ?3 AND created_at >= ?4",
                params![scope.owner_id, scope.org_id, params.repo_id, day],
                |row| row.get(0),
            )?;
            if seen {
                Err(refuse(DUPLICATE, "The same change was proposed before."))
            } else if today >= MAX_PER_DAY {
                Err(refuse(DAILY_CAP, format!("{} already has {MAX_PER_DAY} lessons today; propose it tomorrow.", params.repo_id)))
            } else {
                Ok((proposal, print))
            }
        }
    };
    let result = match outcome {
        Err(refusal) => {
            let payload = json!({"repo": params.repo_id, "code": refusal.code, "message": refusal.message});
            store::append_audit_event(&tx, scope, None, None, actor, "lesson_refused", &payload, now)?;
            wire::LessonSubmitResult { lesson: None, refused: Some(refusal.code.to_owned()), message: Some(refusal.message) }
        }
        Ok((proposal, print)) => {
            let id = Uuid::now_v7().to_string();
            tx.execute(
                "INSERT INTO factory_lessons(id, owner_id, org_id, repo_id, title, kind, body, cites_json, change_json, fingerprint, state, created_by, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'proposed', ?11, ?12)",
                params![
                    id,
                    scope.owner_id,
                    scope.org_id,
                    params.repo_id,
                    proposal.title.trim(),
                    proposal.kind.as_str(),
                    proposal.body,
                    Value::from(proposal.cites.clone()).to_string(),
                    proposal.change.to_string(),
                    print,
                    actor,
                    stamp(now)
                ],
            )?;
            let payload = json!({"lessonId": id, "repo": params.repo_id, "kind": proposal.kind, "cites": proposal.cites});
            store::append_audit_event(&tx, scope, None, None, actor, "lesson_proposed", &payload, now)?;
            let item = NewOutboxItem {
                run_id: None,
                task_id: None,
                idempotency_key: format!("{OUTBOX_OPEN_LESSON_PR}:{id}"),
                kind: OUTBOX_OPEN_LESSON_PR,
                payload: json!({"lessonId": id, "repo": params.repo_id}),
                max_attempts: store::DEFAULT_OUTBOX_MAX_ATTEMPTS,
            };
            store::enqueue(&tx, scope, &item, now)?;
            wire::LessonSubmitResult { lesson: get_lesson(&tx, scope, &id)?, refused: None, message: None }
        }
    };
    tx.commit()?;
    Ok(result)
}

// ---------------------------------------------------------------------------
// The pull request

/// The branch a lesson's pull request comes from.
pub fn branch(lesson: &wire::FactoryLesson) -> String {
    format!("bridge/lesson-{}", lesson.id)
}

/// The file a lesson's pull request adds: what it proposes, never applied.
pub fn file_path(lesson: &wire::FactoryLesson) -> String {
    format!(".bridge/lessons/{}.md", lesson.id)
}

/// The proposal as a Markdown file a person reads and applies by hand.
pub fn markdown(lesson: &wire::FactoryLesson) -> String {
    let change = serde_json::to_string_pretty(&lesson.change).unwrap_or_default();
    let cites: String = lesson.cites.iter().map(|cite| format!("- `{cite}`\n")).collect();
    format!(
        "# {}\n\nA {} lesson Bridge Factory proposes from repeated verification failures. Bridge does not apply it: change `.bridge/factory.toml` or the Taste rules yourself if you agree.\n\n{}\n\n## Proposed change\n\n```json\n{change}\n```\n\n## Evidence (audit events)\n\n{cites}",
        lesson.title,
        lesson.kind.as_str().replace('_', " "),
        lesson.body.trim()
    )
}

/// GitHub opened the lesson's pull request: keep it, audited.
pub fn record_pull_request(db: &Connection, scope: &OwnerScope, lesson_id: &str, number: u64, url: &str, now: DateTime<Utc>) -> Result<(), FactoryError> {
    let tx = store::begin(db)?;
    let updated = tx.execute(
        "UPDATE factory_lessons SET pr_number = ?2, pr_url = ?3 WHERE id = ?1 AND owner_id = ?4 AND org_id IS ?5",
        params![lesson_id, i64::try_from(number).unwrap_or(i64::MAX), url, scope.owner_id, scope.org_id],
    )?;
    if updated > 0 {
        let actor = super::machine::Actor::System("lessons".into()).label();
        store::append_audit_event(&tx, scope, None, None, &actor, "lesson_pr_opened", &json!({"lessonId": lesson_id, "prNumber": number, "url": url}), now)?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
#[path = "lessons_tests.rs"]
mod tests;
