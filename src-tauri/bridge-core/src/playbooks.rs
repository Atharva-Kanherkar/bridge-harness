//! Team playbooks from Bridge (#1440): a person proposes a rule to a team or
//! the whole organization, and reads what became of their proposals. Admins
//! decide in the console; this side only proposes and reads.
//!
//! A chat proposes through the `bridge-org` tool `playbook_propose`, which
//! only writes a draft on this Mac. Nothing reaches Bridge Cloud until the
//! person presses Send on it, so an agent can never speak for the person to
//! their team. Every proposal goes out as the signed-in person, marked
//! `via: "chat"`, the same route the console's Propose uses.

use std::sync::Arc;

use bridge_protocol::messages::{self as wire, PlaybookDraftAction};
use reqwest::Method;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};

use crate::cloud_sync::artifacts::camel_keys;
use crate::cloud_sync::client::Refusal;
use crate::cloud_sync::insights::{segment, with_signed_in};
use crate::org_tools::{organizations, pick_org};
use crate::runtime::BridgeCore;
use crate::BridgeError;

pub const MAX_TITLE: usize = 120;
pub const MAX_TEXT: usize = 2000;
pub const MAX_REASON: usize = 500;
pub const MAX_GLOBS: usize = 16;
pub const MAX_GLOB: usize = 200;
/// Drafts one chat may leave, and drafts kept on this Mac at once.
pub const MAX_DRAFTS_PER_CHAT: i64 = 3;
pub const MAX_DRAFTS: i64 = 20;
pub const RULE_KINDS: [&str; 3] = ["code_prefer", "review_prefer", "review_avoid"];
/// The `bridge-org` tool that drafts a proposal.
pub const PROPOSE_TOOL: &str = "playbook_propose";

const NOT_SET_UP: &str = "Bridge Cloud is not set up in this version of Bridge, so playbooks cannot be proposed.";
const SIGN_IN: &str = "Sign in to Bridge to propose a playbook to your team.";
const NOT_A_TARGET: &str = "You can propose only to a team you belong to, or to your organization.";
const TOO_MANY: &str = "You already have 5 proposals waiting. Withdraw one, or wait for an admin to decide.";
const DUPLICATE: &str = "The same playbook is already waiting for an admin.";
const NO_DRAFT: &str = "That draft is gone: it was sent or discarded already.";
const PICK_TARGET: &str = "Choose the team to send this to.";
const INCOGNITO: &str = "This is an incognito chat: nothing from it is kept, so no playbook is drafted.";

/// The drafts table. Schema 139.
pub(crate) fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS playbook_drafts (
             id TEXT PRIMARY KEY,
             person_id TEXT NOT NULL,
             org_id TEXT NOT NULL,
             org_name TEXT NOT NULL,
             target_owner_id TEXT,
             target_name TEXT,
             title TEXT NOT NULL,
             text TEXT NOT NULL,
             rule_kind TEXT NOT NULL,
             reason TEXT,
             session_id TEXT NOT NULL,
             created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_playbook_drafts_session ON playbook_drafts(session_id);
         CREATE INDEX IF NOT EXISTS idx_playbook_drafts_person ON playbook_drafts(person_id, created_at);",
    )?;
    Ok(())
}

fn has_control(value: &str, multiline: bool) -> bool {
    value.chars().any(|character| (character < ' ' || character == '\u{7f}') && !(multiline && character == '\n'))
}

/// One field as the cloud takes it: trimmed, within `max` characters, and
/// free of control characters (a newline allowed where `multiline`).
fn field(value: &str, name: &str, max: usize, multiline: bool) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("The {name} is empty."));
    }
    if trimmed.chars().count() > max {
        return Err(format!("The {name} is longer than {max} characters."));
    }
    if has_control(trimmed, multiline) {
        return Err(format!("The {name} has a control character in it."));
    }
    Ok(trimmed.to_owned())
}

/// A proposal's fields, checked as Bridge Cloud checks them, so a refusal
/// reads here before anything is sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proposal {
    pub title: String,
    pub text: String,
    pub rule_kind: String,
    pub path_globs: Vec<String>,
    pub reason: Option<String>,
}

pub fn validate(title: &str, text: &str, rule_kind: Option<&str>, path_globs: &[String], reason: Option<&str>) -> Result<Proposal, String> {
    let title = field(title, "title", MAX_TITLE, false)?;
    let text = field(text, "text", MAX_TEXT, true)?;
    let rule_kind = rule_kind.unwrap_or("code_prefer");
    if !RULE_KINDS.contains(&rule_kind) {
        return Err(format!("The rule kind is one of {}.", RULE_KINDS.join(", ")));
    }
    if path_globs.len() > MAX_GLOBS {
        return Err(format!("At most {MAX_GLOBS} paths."));
    }
    let path_globs = path_globs.iter().map(|glob| field(glob, "path", MAX_GLOB, false)).collect::<Result<Vec<_>, _>>()?;
    let reason = match reason.map(str::trim).filter(|reason| !reason.is_empty()) {
        Some(reason) => Some(field(reason, "reason", MAX_REASON, false)?),
        None => None,
    };
    if [&title, &text].into_iter().chain(reason.as_ref()).any(|value| crate::memory_extraction::contains_secret_material(value)) {
        return Err("A playbook cannot hold credentials. Nothing was proposed.".into());
    }
    Ok(Proposal { title, text, rule_kind: rule_kind.to_owned(), path_globs, reason })
}

fn refusal_message(refusal: &Refusal) -> String {
    match (refusal.status, refusal.code.as_str()) {
        (404 | 403, _) => NOT_A_TARGET.into(),
        (409, "too_many_proposals") => TOO_MANY.into(),
        (409, "playbook_duplicate") => DUPLICATE.into(),
        (429, _) => "Bridge Cloud is busy. Try again in a minute.".into(),
        (status, code) => format!("Bridge Cloud refused the proposal ({status} {code})."),
    }
}

pub(crate) fn playbook_of(value: &Value) -> Result<wire::Playbook, BridgeError> {
    serde_json::from_value(camel_keys(value.clone())).map_err(|_| BridgeError::Invalid("Bridge Cloud answered with an unreadable playbook.".into()))
}

fn org_segment(org_id: &str) -> Result<&str, BridgeError> {
    segment(org_id).ok_or_else(|| BridgeError::Invalid("That is not an organization id.".into()))
}

/// Send one proposal to Bridge Cloud as the signed-in person.
pub fn propose(core: &Arc<BridgeCore>, params: &wire::ProposePlaybookParams) -> Result<wire::Playbook, BridgeError> {
    let proposal = validate(&params.title, &params.text, params.rule_kind.as_deref(), &params.path_globs, params.reason.as_deref()).map_err(BridgeError::Invalid)?;
    send(core, &params.org_id, &params.target_owner_id, &proposal)
}

fn send(core: &Arc<BridgeCore>, org_id: &str, target_owner_id: &str, proposal: &Proposal) -> Result<wire::Playbook, BridgeError> {
    let org = org_segment(org_id)?;
    let target = segment(target_owner_id).ok_or_else(|| BridgeError::Invalid(NOT_A_TARGET.into()))?;
    let mut body = json!({
        "kind": "rule",
        "target_owner_id": target,
        "title": proposal.title,
        "text": proposal.text,
        "rule_kind": proposal.rule_kind,
        "via": "chat",
    });
    if !proposal.path_globs.is_empty() {
        body["path_globs"] = json!(proposal.path_globs);
    }
    if let Some(reason) = &proposal.reason {
        body["reason"] = json!(reason);
    }
    let path = format!("/v1/organizations/{org}/playbooks/proposals");
    let answer = with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| cloud.json(Method::POST, &path, Some(&body))).map_err(BridgeError::Invalid)?;
    match answer.map_err(BridgeError::Invalid)? {
        Ok(created) => playbook_of(&created["playbook"]),
        Err(refusal) => Err(BridgeError::Invalid(refusal_message(&refusal))),
    }
}

/// The person's proposals in `org_id` and the live playbooks that reach them.
pub fn list_mine(core: &Arc<BridgeCore>, org_id: &str) -> Result<wire::MyPlaybooks, BridgeError> {
    let path = format!("/v1/organizations/{}/playbooks/mine", org_segment(org_id)?);
    let answer = with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| cloud.json(Method::GET, &path, None)).map_err(BridgeError::Invalid)?;
    let body = match answer.map_err(BridgeError::Invalid)? {
        Ok(body) => body,
        Err(refusal) if refusal.status == 404 => return Err(BridgeError::Invalid("You are not a member of that organization.".into())),
        Err(refusal) => return Err(BridgeError::Invalid(refusal_message(&refusal))),
    };
    let list = |key: &str| -> Result<Vec<wire::Playbook>, BridgeError> { body[key].as_array().into_iter().flatten().map(playbook_of).collect() };
    Ok(wire::MyPlaybooks {
        proposals: list("proposals")?,
        active: list("active")?,
        max_open_proposals: body["max_open_proposals"].as_u64().and_then(|max| u32::try_from(max).ok()).unwrap_or(5),
    })
}

fn draft_of(row: &rusqlite::Row<'_>) -> rusqlite::Result<wire::PlaybookDraft> {
    Ok(wire::PlaybookDraft {
        draft_id: row.get(0)?,
        org_id: row.get(1)?,
        org_name: row.get(2)?,
        target_owner_id: row.get(3)?,
        target_name: row.get(4)?,
        title: row.get(5)?,
        text: row.get(6)?,
        rule_kind: row.get(7)?,
        reason: row.get(8)?,
        session_id: row.get(9)?,
        created_at: row.get(10)?,
    })
}

const DRAFT_COLUMNS: &str = "id, org_id, org_name, target_owner_id, target_name, title, text, rule_kind, reason, session_id, created_at";

/// The signed-in person, whose drafts these are; none when signed out.
fn person(db: &Connection) -> Result<Option<String>, BridgeError> {
    Ok(crate::bridge_account::stored_user(db)?.map(|user| user.id))
}

/// The signed-in person's drafts, newest first. Another person who signs in
/// on this Mac never sees, sends or discards them.
pub fn drafts(db: &Connection) -> Result<Vec<wire::PlaybookDraft>, BridgeError> {
    let Some(person) = person(db)? else { return Ok(Vec::new()) };
    let mut statement = db.prepare(&format!("SELECT {DRAFT_COLUMNS} FROM playbook_drafts WHERE person_id=?1 ORDER BY created_at DESC, id"))?;
    let rows = statement.query_map([person], draft_of)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn list_drafts(core: &Arc<BridgeCore>) -> Result<wire::PlaybookDrafts, BridgeError> {
    let db = core.try_db()?;
    Ok(wire::PlaybookDrafts { drafts: drafts(&db)? })
}

/// Send a draft as a proposal (and drop it once Bridge Cloud has it), or
/// discard it. A failed send keeps the draft.
pub fn resolve_draft(core: &Arc<BridgeCore>, params: &wire::ResolvePlaybookDraftParams) -> Result<wire::ResolvePlaybookDraftResult, BridgeError> {
    let draft = {
        let db = core.try_db()?;
        let person = person(&db)?.unwrap_or_default();
        db.query_row(&format!("SELECT {DRAFT_COLUMNS} FROM playbook_drafts WHERE id=?1 AND person_id=?2"), params![params.draft_id, person], draft_of)
            .optional()?
            .ok_or_else(|| BridgeError::Invalid(NO_DRAFT.into()))?
    };
    let proposed = match params.action {
        PlaybookDraftAction::Discard => None,
        PlaybookDraftAction::Send => {
            let target = params.target_owner_id.clone().or_else(|| draft.target_owner_id.clone()).ok_or_else(|| BridgeError::Invalid(PICK_TARGET.into()))?;
            let proposal = validate(&draft.title, &draft.text, Some(&draft.rule_kind), &[], draft.reason.as_deref()).map_err(BridgeError::Invalid)?;
            Some(send(core, &draft.org_id, &target, &proposal)?)
        }
    };
    let db = core.try_db()?;
    db.execute("DELETE FROM playbook_drafts WHERE id=?1", [&params.draft_id])?;
    Ok(wire::ResolvePlaybookDraftResult { drafts: drafts(&db)?, proposed })
}

/// The team the chat named, among the person's teams in `org_id`: by id, or
/// by exact name (case aside) when one team has it.
fn named_team(db: &Connection, org_id: &str, named: &str) -> Result<Option<(String, String)>, String> {
    let Ok(Some(user)) = crate::bridge_account::stored_user(db) else { return Ok(None) };
    let teams: Vec<(String, String)> = crate::cloud_sync::store::list_owners(db, &user.id)
        .unwrap_or_default()
        .into_iter()
        .filter(|owner| owner.kind == "team" && owner.org_id.as_deref() == Some(org_id))
        .map(|owner| (owner.owner_id, owner.name))
        .collect();
    if let Some(team) = teams.iter().find(|(id, _)| id == named) {
        return Ok(Some(team.clone()));
    }
    let matches: Vec<&(String, String)> = teams.iter().filter(|(_, name)| name.eq_ignore_ascii_case(named)).collect();
    match matches.as_slice() {
        [one] => Ok(Some((*one).clone())),
        [] => Err(format!("You are not in a team called \"{named}\". Leave team out and the person picks one when they send it.")),
        _ => Err(format!("Several of your teams are called \"{named}\". Pass the team id (own_...).")),
    }
}

fn text<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

/// `playbook_propose` from a chat: a draft on this Mac for the person to
/// send or discard. Answers an HTTP status and a body for the loopback route.
pub fn propose_from_chat(core: &Arc<BridgeCore>, session_id: &str, args: &Value) -> (u16, Value) {
    match draft_from_chat(core, session_id, args) {
        Ok(draft) => (
            200,
            json!({
                "drafted": true,
                "draftId": draft.draft_id,
                "note": "Saved as a draft on this Mac only. Nothing was sent: tell the person to open Taste rules in Bridge, check the draft under Team playbooks, and press Send if they want their team's admins to see it.",
            }),
        ),
        Err((status, message)) => (status, json!({"error": message})),
    }
}

fn draft_from_chat(core: &Arc<BridgeCore>, session_id: &str, args: &Value) -> Result<wire::PlaybookDraft, (u16, String)> {
    let allowed = ["title", "text", "rule_kind", "team", "reason", "org"];
    let Some(object) = args.as_object() else { return Err((400, "the arguments must be an object".into())) };
    if let Some(key) = object.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err((400, format!("{PROPOSE_TOOL} takes title, text, rule_kind, team, reason and org; not {key}")));
    }
    let db = core.try_db().map_err(|error| (500, error.to_string()))?;
    if crate::incognito::stored_is_incognito(&db, session_id).map_err(|error| (500, error.to_string()))? {
        return Err((403, INCOGNITO.into()));
    }
    let person = person(&db).map_err(|error| (500, error.to_string()))?.ok_or_else(|| (503, SIGN_IN.to_owned()))?;
    let orgs = organizations(&db);
    let org = pick_org(&orgs, text(args, "org")).map_err(|message| (400, message))?.clone();
    let proposal = validate(text(args, "title").unwrap_or_default(), text(args, "text").unwrap_or_default(), text(args, "rule_kind"), &[], text(args, "reason"))
        .map_err(|message| (400, message))?;
    let team = match text(args, "team").map(str::trim).filter(|team| !team.is_empty()) {
        Some(named) => named_team(&db, &org.org_id, named).map_err(|message| (400, message))?,
        None => None,
    };
    let count = |sql: &str, bind: &[&dyn rusqlite::ToSql]| -> Result<i64, (u16, String)> { db.query_row(sql, bind, |row| row.get(0)).map_err(|error| (500, error.to_string())) };
    if count("SELECT COUNT(*) FROM playbook_drafts WHERE session_id=?1", &[&session_id])? >= MAX_DRAFTS_PER_CHAT {
        return Err((429, format!("This chat already drafted {MAX_DRAFTS_PER_CHAT} playbooks. The person can send or discard them in Taste rules.")));
    }
    if count("SELECT COUNT(*) FROM playbook_drafts WHERE person_id=?1", &[&person])? >= MAX_DRAFTS {
        return Err((429, format!("{MAX_DRAFTS} playbook drafts are waiting already. The person can send or discard them in Taste rules.")));
    }
    let draft = wire::PlaybookDraft {
        draft_id: format!("pd_{}", uuid::Uuid::new_v4().simple()),
        org_id: org.org_id,
        org_name: org.name,
        target_owner_id: team.as_ref().map(|(id, _)| id.clone()),
        target_name: team.map(|(_, name)| name),
        title: proposal.title,
        text: proposal.text,
        rule_kind: proposal.rule_kind,
        reason: proposal.reason,
        session_id: session_id.to_owned(),
        created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    db.execute(
        &format!("INSERT INTO playbook_drafts (person_id, {DRAFT_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"),
        params![
            person,
            draft.draft_id,
            draft.org_id,
            draft.org_name,
            draft.target_owner_id,
            draft.target_name,
            draft.title,
            draft.text,
            draft.rule_kind,
            draft.reason,
            draft.session_id,
            draft.created_at
        ],
    )
    .map_err(|error| (500, error.to_string()))?;
    Ok(draft)
}

/// The tool's definition, as `tools/list` answers it.
pub fn definition() -> Value {
    json!({
        "name": PROPOSE_TOOL,
        "title": "Draft a team playbook",
        "description": "Draft a rule the person wants to propose to their team or organization, such as \"run the payments tests before pushing\". It only saves a draft on this Mac: nothing is sent until the person presses Send in Bridge, and an admin of the team then decides it. Use it only when the person asks to propose or share a rule with their team.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "maxLength": MAX_TITLE, "description": "A short name for the rule."},
                "text": {"type": "string", "maxLength": MAX_TEXT, "description": "Exactly what every agent of the team would read."},
                "rule_kind": {"type": "string", "enum": RULE_KINDS, "description": "code_prefer (how to write code, the default), review_prefer or review_avoid."},
                "team": {"type": "string", "description": "The team's id (own_...) or exact name. Leave out to let the person pick."},
                "reason": {"type": "string", "maxLength": MAX_REASON, "description": "Why, in the person's words."},
                "org": {"type": "string", "description": "Organization id or name. Only needed when the person is in more than one."}
            },
            "required": ["title", "text"],
            "additionalProperties": false
        },
        "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false},
    })
}

#[cfg(test)]
#[path = "playbooks_tests.rs"]
mod tests;
