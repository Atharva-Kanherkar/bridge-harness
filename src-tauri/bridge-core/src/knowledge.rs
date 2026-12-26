//! Project knowledge: the memories that are about a repository rather than
//! about the person.
//!
//! An item is an ordinary memory record whose scope is
//! `project:<owner>/<repo>`. Account surfaces read `account:local` only and
//! cloud sync carries only that scope, so an item here reaches the chats of
//! its own repository and nowhere else.
//!
//! What goes on this shelf is decided in one direction only: an item has to
//! earn it, and every doubt leaves it in account memory. A personal item on a
//! project shelf would one day be a personal item a team can read.

use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;

use bridge_protocol::messages::{self as wire, MemoryRecord, ACCOUNT_MEMORY_SCOPE};

use crate::memory_ledger;
use crate::BridgeError;

const PROJECT_PREFIX: &str = "project:";
/// What the extractor answers for an item about the chat's repository.
pub const ABOUT_PROJECT: &str = "project";

/// Words whose presence keeps an item private whatever the model decided.
/// They are matched whole and lowercased. Words a codebase also uses for its
/// own parts ("resume", "parent", "manager", "sleep") are left out or
/// handled as phrases, because a guard that fires on every repository would
/// leave the shelf empty.
const PRIVATE_WORDS: &[&str] = &[
    // health
    "doctor", "hospital", "clinic", "therapist", "therapy", "medication", "medicine", "surgery",
    "illness", "pregnant", "pregnancy", "adhd", "anxiety", "depression", "depressed", "burnout",
    "migraine", "allergy", "allergic", "disability",
    // money
    "salary", "salaries", "mortgage", "rent", "debt", "wage", "wages", "pension",
    // family and home life
    "wife", "husband", "girlfriend", "boyfriend", "fiance", "fiancee", "spouse", "son", "daughter",
    "mother", "father", "mom", "mum", "dad", "brother", "sister", "kids", "baby", "wedding",
    "married", "divorce", "divorced", "birthday", "vacation", "holiday", "apartment", "landlord",
    // career
    "career", "resign", "resigning", "resigned", "visa", "recruiter", "recruiters", "interviewing",
    "cv", "boss",
    // belief
    "religion", "religious", "church", "mosque", "prayer", "pray",
];

/// The same guard for subjects that take more than one word.
const PRIVATE_PHRASES: &[&str] = &[
    "my health", "mental health", "diagnosed with", "my family", "my partner", "my parents",
    "my friend", "my friends", "my home", "my house", "my bank", "my income", "my pay", "my savings",
    "my bonus", "my job", "my contract", "my manager", "my coworker", "my coworkers", "my colleague",
    "my colleagues", "my promotion", "get promoted", "got promoted", "new job", "job offer",
    "job search", "job interview", "job hunting", "leave the company", "leaving the company",
    "quit my", "quitting my", "get fired", "got fired", "laid off", "notice period",
    "performance review", "my own company", "my startup",
];

pub(crate) fn mentions_private_subject(text: &str) -> bool {
    let words: Vec<String> = text
        .split(|character: char| !character.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect();
    if words.iter().any(|word| PRIVATE_WORDS.contains(&word.as_str())) {
        return true;
    }
    // Padded so a phrase matches whole words: "my pay" is not in "my payload".
    let joined = format!(" {} ", words.join(" "));
    PRIVATE_PHRASES.iter().any(|phrase| joined.contains(&format!(" {phrase} ")))
}

/// Whether an item the extractor marked `about` may go on a project shelf.
/// `source` is the message of the person's it cites; an item that cites none
/// stays private. The model has to say `project` in so many words, and
/// nothing here can turn a `person` answer into a `project` one.
pub fn is_about_project(about: Option<&str>, kind: &str, body: &str, source: Option<&str>) -> bool {
    about == Some(ABOUT_PROJECT) && source.is_some_and(|source| may_hold(kind, body, source))
}

/// The checks that hold whatever the model said. A preference is how the
/// person likes things done, so it is never a fact about a repository.
pub fn may_hold(kind: &str, body: &str, source: &str) -> bool {
    kind != "preference" && !mentions_private_subject(body) && !mentions_private_subject(source)
}

/// `owner/repo` of a project scope; none for any other scope.
pub fn project_name(scope_key: &str) -> Option<&str> {
    scope_key.strip_prefix(PROJECT_PREFIX)
}

/// The scope whose settings govern `scope_key`. A project shelf has no
/// settings of its own: the person sets how memory works once.
pub(crate) fn settings_scope(scope_key: &str) -> &str {
    if project_name(scope_key).is_some() {
        ACCOUNT_MEMORY_SCOPE
    } else {
        scope_key
    }
}

/// The project a chat works in, if it has a GitHub repository Bridge can name.
pub fn project_of_chat(db: &Connection, session_id: &str) -> Result<Option<String>, BridgeError> {
    crate::taste::repository::scope_of_session(db, session_id)
}

/// The shelves a chat reads: account memory, then its own project's.
pub fn shelves_of_chat(db: &Connection, session_id: &str) -> Result<Vec<String>, BridgeError> {
    let mut shelves = vec![ACCOUNT_MEMORY_SCOPE.to_string()];
    shelves.extend(project_of_chat(db, session_id)?);
    Ok(shelves)
}

/// The project shelves tonight's clean-up has a reason to read: something is
/// waiting there, or something changed after `since`.
pub(crate) fn shelves_to_clean(db: &Connection, since: Option<&str>) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT DISTINCT scope_key FROM memory_records
         WHERE scope_key LIKE 'project:%' AND layer='memory'
           AND (status='proposed' OR (status='active' AND (?1 IS NULL OR updated_at > ?1)))
         ORDER BY scope_key",
    )?;
    let scopes = statement.query_map(params![since], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
    Ok(scopes)
}

/// The repositories Bridge has a checkout of, as scopes. Reads each
/// checkout's git config, so it is not for a hot path.
fn known_repositories(db: &Connection) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare("SELECT path FROM projects ORDER BY path")?;
    let paths = statement.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(paths
        .iter()
        .filter_map(|path| crate::taste::repository::origin_of(std::path::Path::new(path)))
        .filter_map(|(owner, repo)| memory_ledger::project_scope(&owner, &repo).ok())
        .collect())
}

/// Every project with items, and every repository an item could be moved to,
/// the fullest first.
pub fn list_projects(db: &Connection) -> Result<wire::ListMemoryProjectsResult, BridgeError> {
    let mut statement = db.prepare(
        "SELECT scope_key, SUM(status='active'), SUM(status='proposed'),
                SUM(status='expired' AND valid_to IS NOT valid_from)
         FROM memory_records
         WHERE scope_key LIKE 'project:%' AND layer='memory'
         GROUP BY scope_key",
    )?;
    let mut projects = statement
        .query_map([], |row| {
            let scope_key: String = row.get(0)?;
            Ok(wire::MemoryProject {
                name: project_name(&scope_key).unwrap_or_default().to_string(),
                scope_key,
                active: row.get(1)?,
                waiting: row.get(2)?,
                retired: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for scope_key in known_repositories(db)? {
        if projects.iter().all(|project| project.scope_key != scope_key) {
            projects.push(wire::MemoryProject {
                name: project_name(&scope_key).unwrap_or_default().to_string(),
                scope_key,
                active: 0,
                waiting: 0,
                retired: 0,
            });
        }
    }
    projects.sort_by(|left, right| {
        (right.active + right.waiting).cmp(&(left.active + left.waiting)).then(left.name.cmp(&right.name))
    });
    Ok(wire::ListMemoryProjectsResult { projects })
}

/// Put a saved or waiting memory on another shelf.
///
/// The record itself never changes scope: a new one is written there and the
/// old one points at it, so history says where the claim was and when it
/// moved, and another Mac sees the account copy close. A claim the other
/// shelf already holds keeps that one record.
pub fn move_record(db: &Connection, record_id: &str, scope_key: &str) -> Result<MemoryRecord, BridgeError> {
    let scope_key = memory_ledger::parse_scope_key(scope_key)?;
    if scope_key != ACCOUNT_MEMORY_SCOPE && project_name(&scope_key).is_none() {
        return Err(BridgeError::Invalid("A memory can move to a project, or back to your own memories.".into()));
    }
    let record_id = record_id.trim();
    memory_ledger::require_writable_record(db, record_id)?;
    let old = memory_ledger::load_record(db, record_id)?
        .ok_or_else(|| BridgeError::Invalid(format!("Memory record '{record_id}' does not exist.")))?;
    if old.layer != "memory" {
        return Err(BridgeError::Invalid("A taste rule stays with your taste. Only a memory can move.".into()));
    }
    if old.scope_key == scope_key {
        return Err(BridgeError::Invalid("This memory is already there.".into()));
    }
    let waiting = old.status == memory_ledger::STATUS_PROPOSED;
    if !waiting && old.status != memory_ledger::STATUS_ACTIVE {
        return Err(BridgeError::Invalid(format!("Only a saved or waiting memory can move; this one is {}.", old.status)));
    }
    if waiting && memory_ledger::active_target_of(db, record_id)?.is_some() {
        return Err(BridgeError::Invalid(
            "This would replace another memory. Approve or reject it first, then move it.".into(),
        ));
    }
    let twin = memory_ledger::active_with_same_text(db, &scope_key, &old.body)?;
    if twin.is_none() {
        if waiting {
            crate::memory_retention::enforce_proposal_cap(db, &scope_key)?;
        } else {
            crate::memory_consolidation::enforce_scope_budget(db, &scope_key)?;
        }
    }
    let now = chrono::Utc::now().to_rfc3339();
    let successor = twin.map(|twin| twin.id);
    let id = successor.clone().unwrap_or_else(|| Uuid::new_v4().to_string());
    memory_ledger::with_savepoint(db, || {
        if successor.is_none() {
            db.execute(
                "INSERT INTO memory_records(
                    id, scope_key, kind, body, provenance, status, source_session_id, confidence_bps,
                    rationale, supersedes, valid_from, valid_to, expires_at, created_at, updated_at, last_used_at
                 )
                 SELECT ?1, ?2, kind, body, provenance, status, source_session_id, confidence_bps,
                        rationale, CASE WHEN status='active' THEN id END, ?3,
                        CASE WHEN status='active' THEN NULL ELSE ?3 END, expires_at, ?3, ?3, last_used_at
                 FROM memory_records WHERE id=?4",
                params![id, scope_key, now, old.id],
            )?;
            // A memory the person told the clean-up to leave alone stays so.
            db.execute(
                "INSERT OR IGNORE INTO memory_dream_holds(record_id, run_id, created_at)
                 SELECT ?1, run_id, ?2 FROM memory_dream_holds WHERE record_id=?3",
                params![id, now, old.id],
            )?;
        }
        // A waiting record never held, so its empty interval stays empty.
        db.execute(
            "UPDATE memory_records
             SET status=?1, superseded_by=?2, updated_at=?3,
                 valid_to=CASE WHEN status='active' THEN ?3 ELSE valid_to END
             WHERE id=?4",
            params![memory_ledger::STATUS_SUPERSEDED, id, now, old.id],
        )?;
        Ok(())
    })?;
    memory_ledger::load_record(db, &id)?
        .ok_or_else(|| BridgeError::Invalid("The moved memory was not written.".into()))
}

/// When the last nightly clean-up finished, if one has.
pub(crate) fn last_cleaned(db: &Connection) -> Result<Option<String>, BridgeError> {
    db.query_row(
        "SELECT updated_at FROM memory_consolidation_runs
         WHERE scope_key=?1 AND status='completed' ORDER BY updated_at DESC LIMIT 1",
        params![ACCOUNT_MEMORY_SCOPE],
        |row| row.get(0),
    )
    .optional()
    .map_err(BridgeError::from)
}

#[cfg(test)]
#[path = "knowledge_tests.rs"]
mod tests;
