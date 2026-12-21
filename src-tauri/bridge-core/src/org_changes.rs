//! `bridge-org` write tools (#1554): an agent proposes a change to the
//! organization, and only the person's Approve in Bridge sends it.
//!
//! The rules this module keeps:
//!
//! - A write tool never writes. It reads the current value from Bridge Cloud
//!   with the person's own token, and stores the exact request it would send
//!   as a proposal the chat shows as a card, in every permission mode, Full
//!   access included. No tool argument skips it.
//! - Approve re-reads the value. If it moved since the card was shown,
//!   nothing is sent. Otherwise the stored request goes once to the route
//!   the console uses, stamped `x-bridge-via: bridge-org` and the chat id so
//!   the audit row says an agent proposed it.
//! - Only roles that can make a change get the tool: org owners and admins
//!   every one, team admins the team-scoped ones, everyone else none.
//!   Worker chats never reach this module (`notes::tool::org_call`).
//! - One proposal is one change. It expires after [`PENDING_MINUTES`], and
//!   cannot be approved once its chat is archived or gone.
//! - Telemetry erase, record removal, the admin portal, renaming or deleting
//!   the organization and seat import are never offered to agents.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use bridge_protocol::messages as wire;
use chrono::{DateTime, Duration, Utc};
use reqwest::Method;
use serde_json::{json, Map, Value};

use crate::cloud_sync::insights::{segment, with_signed_in, InsightCloud};
use crate::org_tools::{organizations, pick_org, OrgRef};
use crate::runtime::BridgeCore;

pub const WRITE_TOOLS: [&str; 6] = ["policy_change", "team_create", "team_member_add", "member_invite", "budget_create", "decision_approve"];

/// The write tools a team admin who is not an org admin gets.
pub const TEAM_ADMIN_TOOLS: [&str; 2] = ["team_member_add", "budget_create"];

const PENDING_MINUTES: i64 = 10;
const PENDING_CAPACITY: usize = 64;
/// Proposals one chat may leave waiting at once.
const PER_CHAT: usize = 5;
const ID_PREFIX: &str = "ochg_";
const MAX_NAME: usize = 120;
const MAX_COMMENT: usize = 500;
/// The largest monthly budget an agent may propose, in dollars.
const MAX_BUDGET_USD: f64 = 1_000_000.0;

const NOT_SET_UP: &str = "Bridge Cloud is not set up in this version of Bridge, so the organization cannot be changed.";
const SIGN_IN: &str = "Sign in to Bridge to change your organization.";
const GONE: &str = "This request is no longer available. Ask the agent again.";
const MOVED: &str = "This changed in Bridge Cloud since the agent asked. Nothing was sent; ask it again.";
const CHAT_ENDED: &str = "The chat that asked for this has ended. Nothing was sent.";
const NOTE: &str = "Nothing was changed yet. Bridge shows the person a card with exactly this change, and only they can approve it. Tell them what you asked for in one sentence and wait; do not call the tool again for the same change.";

/// Which org roles a person holds, from the local owner cache.
fn writes_for(db: &rusqlite::Connection, orgs: &[OrgRef], org_id: Option<&str>) -> Vec<&'static str> {
    let in_scope = |id: &str| org_id.is_none_or(|wanted| wanted == id);
    if orgs.iter().any(|org| in_scope(&org.org_id) && matches!(org.role.as_str(), "org_owner" | "org_admin")) {
        return WRITE_TOOLS.to_vec();
    }
    let Ok(Some(user)) = crate::bridge_account::stored_user(db) else { return Vec::new() };
    let team_admin = crate::cloud_sync::store::list_owners(db, &user.id)
        .unwrap_or_default()
        .iter()
        .any(|owner| owner.kind == "team" && owner.role == "team_admin" && owner.org_id.as_deref().is_some_and(in_scope));
    if team_admin {
        TEAM_ADMIN_TOOLS.to_vec()
    } else {
        Vec::new()
    }
}

/// The write tools the signed-in person gets in any of their organizations.
pub fn listed(db: &rusqlite::Connection) -> Vec<&'static str> {
    writes_for(db, &organizations(db), None)
}

// ---------------------------------------------------------------- store

/// What one tool reads to show the card, and reads again before sending.
#[derive(Debug, Clone, PartialEq)]
enum Check {
    Policy { keys: Vec<String> },
    TeamName { name: String },
    TeamMember { team_id: String, person: String },
    Invite { email: String },
    Budget { kind: String, target: String },
    Decision { id: String },
}

#[derive(Debug, Clone)]
struct Pending {
    session_id: String,
    harness: String,
    org_id: String,
    org_name: String,
    tool: String,
    title: String,
    rows: Vec<wire::OrgChangeRow>,
    method: Method,
    path: String,
    body: Value,
    check: Check,
    seen: Value,
    created_at: DateTime<Utc>,
    status: Status,
    in_flight: bool,
    error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    Pending,
    Approved,
    Declined,
    Expired,
    Moved,
    Failed,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Declined => "declined",
            Self::Expired => "expired",
            Self::Moved => "moved",
            Self::Failed => "failed",
        }
    }
}

fn lock() -> std::sync::MutexGuard<'static, HashMap<String, Pending>> {
    static PENDING: OnceLock<Mutex<HashMap<String, Pending>>> = OnceLock::new();
    PENDING.get_or_init(Default::default).lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn expire(entries: &mut HashMap<String, Pending>, now: DateTime<Utc>) {
    for entry in entries.values_mut() {
        if entry.status == Status::Pending && !entry.in_flight && now - entry.created_at > Duration::minutes(PENDING_MINUTES) {
            entry.status = Status::Expired;
        }
    }
}

fn offer(entry: Pending, now: DateTime<Utc>) -> Result<String, (u16, String)> {
    let mut entries = lock();
    expire(&mut entries, now);
    let waiting = entries.values().filter(|other| other.session_id == entry.session_id && other.status == Status::Pending).count();
    if waiting >= PER_CHAT {
        return Err((429, format!("This chat already has {PER_CHAT} organization changes waiting for the person. Let them decide those first.")));
    }
    while entries.len() >= PENDING_CAPACITY {
        let oldest = entries
            .iter()
            .filter(|(_, other)| !other.in_flight)
            .min_by_key(|(_, other)| (other.status == Status::Pending, other.created_at))
            .map(|(id, _)| id.clone());
        let Some(oldest) = oldest else { break };
        entries.remove(&oldest);
    }
    let id = format!("{ID_PREFIX}{}", uuid::Uuid::new_v4().simple());
    entries.insert(id.clone(), entry);
    Ok(id)
}

fn to_wire(id: &str, entry: &Pending) -> wire::OrgChange {
    wire::OrgChange {
        id: id.to_owned(),
        session_id: entry.session_id.clone(),
        org_id: entry.org_id.clone(),
        org_name: entry.org_name.clone(),
        tool: entry.tool.clone(),
        title: entry.title.clone(),
        harness: entry.harness.clone(),
        rows: entry.rows.clone(),
        status: entry.status.as_str().to_owned(),
        error: entry.error.clone(),
        created_at: entry.created_at.to_rfc3339(),
        expires_at: (entry.created_at + Duration::minutes(PENDING_MINUTES)).to_rfc3339(),
    }
}

/// A proposal as its card reads it.
pub fn get_change(id: &str) -> Result<wire::OrgChange, crate::BridgeError> {
    let mut entries = lock();
    expire(&mut entries, Utc::now());
    let entry = entries.get(id).ok_or_else(|| crate::BridgeError::Invalid(GONE.into()))?;
    Ok(to_wire(id, entry))
}

/// The person approves or declines a proposal. Approving re-reads what the
/// card showed and sends the stored request only when nothing moved.
pub fn decide_change(core: &Arc<BridgeCore>, id: &str, approve: bool) -> Result<wire::OrgChange, crate::BridgeError> {
    let open = |session_id: &str| {
        core.with_read(|db| {
            db.query_row("SELECT archived_at IS NULL FROM sessions WHERE id=?1", [session_id], |row| row.get::<_, bool>(0)).unwrap_or(false)
        })
    };
    decide_with(id, approve, Utc::now(), open, |send| {
        with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| send(cloud)).unwrap_or_else(|message| Err(message))
    })
}

/// [`decide_change`] over any cloud, for tests. `run` hands `send` a cloud
/// session and returns what it answered.
fn decide_with(
    id: &str,
    approve: bool,
    now: DateTime<Utc>,
    chat_open: impl Fn(&str) -> bool,
    run: impl FnOnce(&mut dyn FnMut(&mut dyn OrgCloud) -> Result<Status, String>) -> Result<Status, String>,
) -> Result<wire::OrgChange, crate::BridgeError> {
    let entry = {
        let mut entries = lock();
        expire(&mut entries, now);
        let entry = entries.get_mut(id).ok_or_else(|| crate::BridgeError::Invalid(GONE.into()))?;
        if entry.in_flight {
            return Err(crate::BridgeError::Invalid("This request is already being applied.".into()));
        }
        if entry.status != Status::Pending {
            return Err(crate::BridgeError::Invalid(format!("This request was already {}.", entry.status.as_str())));
        }
        if !approve {
            entry.status = Status::Declined;
            return Ok(to_wire(id, entry));
        }
        if !chat_open(&entry.session_id) {
            entry.status = Status::Expired;
            entry.error = Some(CHAT_ENDED.into());
            return Ok(to_wire(id, entry));
        }
        // Claimed before Cloud is called, so a second click sends nothing.
        entry.in_flight = true;
        entry.clone()
    };
    let mut send = |cloud: &mut dyn OrgCloud| -> Result<Status, String> {
        let now = snapshot(cloud, &entry.org_id, &entry.check).map_err(|(_, message)| message)?;
        if now != entry.seen {
            return Ok(Status::Moved);
        }
        let body = (!entry.body.is_null()).then_some(&entry.body);
        let headers = [("x-bridge-via", crate::org_tools::SERVER_NAME), ("x-bridge-chat", entry.session_id.as_str())];
        let (status, answer) = cloud.call(entry.method.clone(), &entry.path, body, &headers)?;
        if (200..300).contains(&status) {
            Ok(Status::Approved)
        } else {
            Err(refusal(status, &answer))
        }
    };
    let outcome = run(&mut send);
    let mut entries = lock();
    let stored = entries.get_mut(id).ok_or_else(|| crate::BridgeError::Invalid(GONE.into()))?;
    stored.in_flight = false;
    match outcome {
        Ok(status) => {
            stored.status = status;
            if status == Status::Moved {
                stored.error = Some(MOVED.into());
            }
        }
        Err(message) => {
            stored.status = Status::Failed;
            stored.error = Some(message);
        }
    }
    Ok(to_wire(id, stored))
}

// ---------------------------------------------------------------- cloud

/// The calls a proposal makes, so tests can stand in for Bridge Cloud.
pub(crate) trait OrgCloud {
    fn call(&mut self, method: Method, path: &str, body: Option<&Value>, headers: &[(&str, &str)]) -> Result<(u16, Value), String>;
}

impl OrgCloud for InsightCloud<'_> {
    fn call(&mut self, method: Method, path: &str, body: Option<&Value>, headers: &[(&str, &str)]) -> Result<(u16, Value), String> {
        self.answer_with(method, path, body, headers)
    }
}

fn refusal(status: u16, body: &Value) -> String {
    let code = body["error"].as_str().unwrap_or("");
    let detail = body["detail"].as_str().or_else(|| body["message"].as_str()).unwrap_or("");
    match (status, code) {
        (403, _) => "Bridge Cloud says this person may not make that change.".into(),
        (404, _) => "Bridge Cloud could not find that, or this person may not see it.".into(),
        (409, _) if !detail.is_empty() => detail.to_owned(),
        (409, _) => format!("Bridge Cloud refused it: {code}."),
        (400, _) if !detail.is_empty() => format!("Bridge Cloud refused the change: {detail}"),
        (429, _) => "Bridge Cloud is busy; try again in a minute.".into(),
        _ => format!("Bridge Cloud refused it (error {status}{}).", if code.is_empty() { String::new() } else { format!(", {code}") }),
    }
}

fn get(cloud: &mut dyn OrgCloud, path: &str) -> Result<Value, (u16, String)> {
    let (status, body) = cloud.call(Method::GET, path, None, &[]).map_err(|message| (502, message))?;
    if (200..300).contains(&status) {
        Ok(body)
    } else {
        Err((if status == 404 { 403 } else { 400 }, refusal(status, &body)))
    }
}

/// What a check reads now. Equal snapshots mean nothing moved.
fn snapshot(cloud: &mut dyn OrgCloud, org_id: &str, check: &Check) -> Result<Value, (u16, String)> {
    let base = format!("/v1/organizations/{org_id}");
    match check {
        Check::Policy { keys } => {
            let policy = get(cloud, &format!("{base}/policy"))?;
            let policy = &policy["policy"];
            Ok(Value::Object(keys.iter().map(|key| (key.clone(), policy.get(key).cloned().unwrap_or(Value::Null))).collect()))
        }
        Check::TeamName { name } => {
            let teams = get(cloud, &format!("{base}/teams"))?;
            let same: Vec<Value> = teams["teams"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|team| team["name"].as_str().is_some_and(|other| other.trim().eq_ignore_ascii_case(name)))
                .map(|team| team["id"].clone())
                .collect();
            Ok(Value::Array(same))
        }
        Check::TeamMember { team_id, person } => {
            // Only org admins read the people list; a team admin's change is
            // checked by the cloud's own `already_member` refusal.
            let (status, body) = cloud.call(Method::GET, &format!("{base}/people"), None, &[]).map_err(|message| (502, message))?;
            if status == 404 || status == 403 {
                return Ok(json!({"readable": false}));
            }
            if !(200..300).contains(&status) {
                return Err((400, refusal(status, &body)));
            }
            let found = body["people"].as_array().into_iter().flatten().find(|row| row["person_id"] == json!(person));
            let role = found.and_then(|row| row["teams"].as_array()?.iter().find(|team| team["owner_id"] == json!(team_id)).map(|team| team["role"].clone()));
            Ok(json!({"readable": true, "inOrg": found.is_some(), "role": role.unwrap_or(Value::Null)}))
        }
        Check::Invite { email } => {
            let invitations = get(cloud, &format!("{base}/invitations"))?;
            let invited = invitations["invitations"].as_array().into_iter().flatten().any(|row| row["email"].as_str().is_some_and(|other| other.eq_ignore_ascii_case(email)));
            let people = get(cloud, &format!("{base}/people"))?;
            let member = people["people"].as_array().into_iter().flatten().any(|row| row["email"].as_str().is_some_and(|other| other.eq_ignore_ascii_case(email)));
            Ok(json!({"invited": invited, "member": member}))
        }
        Check::Budget { kind, target } => {
            let budgets = get(cloud, &format!("{base}/budgets"))?;
            let existing = budgets["budgets"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|row| row["target_kind"] == json!(kind) && row["target_id"] == json!(target) && row["archived_at"].is_null());
            Ok(existing.map(|row| row["month_microusd"].clone()).unwrap_or(Value::Null))
        }
        Check::Decision { id } => {
            let decisions = get(cloud, &format!("{base}/decisions?status=open"))?;
            let found = decisions["decisions"].as_array().into_iter().flatten().find(|row| row["decision_id"] == json!(id));
            Ok(found
                .map(|row| {
                    json!({
                        "status": row["status"], "kind": row["kind"], "person_id": row["person_id"], "harness": row["harness"],
                        "plan": row["plan"], "monthly_microusd": row["monthly_microusd"],
                    })
                })
                .unwrap_or(Value::Null))
        }
    }
}

// ---------------------------------------------------------------- tools

/// One tool call: who asked and what.
pub struct Caller<'a> {
    pub session_id: &'a str,
    pub harness: &'a str,
}

fn text<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty())
}

fn strict(tool: &str, args: &Value, allowed: &[&str]) -> Result<(), (u16, String)> {
    let Some(object) = args.as_object() else { return Err((400, "the arguments must be an object".into())) };
    if let Some(key) = object.keys().find(|key| key.as_str() != "org" && !allowed.contains(&key.as_str())) {
        return Err((400, format!("{tool} takes {} and org; not {key}", allowed.join(", "))));
    }
    Ok(())
}

fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str, (u16, String)> {
    text(args, key).ok_or_else(|| (400, format!("{key} is required")))
}

fn shown(value: &Value) -> String {
    match value {
        Value::Null => "Not set".into(),
        Value::Bool(true) => "On".into(),
        Value::Bool(false) => "Off".into(),
        Value::String(text) => text.clone(),
        Value::Array(items) if items.is_empty() => "None".into(),
        Value::Array(items) => items.iter().map(shown).collect::<Vec<_>>().join(", "),
        other => other.to_string(),
    }
}

fn dollars(microusd: &Value) -> String {
    match microusd.as_f64() {
        Some(value) => format!("${:.2} a month", value / 1_000_000.0),
        None => "No budget".into(),
    }
}

fn row(label: impl Into<String>, before: impl Into<String>, after: impl Into<String>) -> wire::OrgChangeRow {
    wire::OrgChangeRow { label: label.into(), before: before.into(), after: after.into() }
}

fn owner_id(value: &str) -> bool {
    value.len() == 36 && value.starts_with("own_") && value[4..].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// A team argument as `(id, name)`, from the organization's team list.
fn team(cloud: &mut dyn OrgCloud, org_id: &str, named: &str) -> Result<(String, String), (u16, String)> {
    let teams = get(cloud, &format!("/v1/organizations/{org_id}/teams"))?;
    let all: Vec<(String, String)> = teams["teams"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|team| Some((team["id"].as_str()?.to_owned(), team["name"].as_str()?.to_owned())))
        .collect();
    if let Some(found) = all.iter().find(|(id, _)| id == named) {
        return Ok(found.clone());
    }
    let matches: Vec<&(String, String)> = all.iter().filter(|(_, name)| name.eq_ignore_ascii_case(named)).collect();
    match matches.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err((400, format!("No team called {named:?} in this organization."))),
        many => Err((400, format!("Several teams are called {named:?}; pass a team id: {}.", many.iter().map(|(id, name)| format!("{name} ({id})")).collect::<Vec<_>>().join(", ")))),
    }
}

fn person_arg(value: &str) -> Result<&str, (u16, String)> {
    let ok = !value.is_empty() && value.len() <= 255 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:|-".contains(&b));
    if ok {
        Ok(value)
    } else {
        Err((400, "person must be a person_id from list_people".into()))
    }
}

/// What a proposal would send, and the card it shows.
struct Plan {
    title: String,
    rows: Vec<wire::OrgChangeRow>,
    method: Method,
    path: String,
    body: Value,
    check: Check,
    seen: Value,
}

fn plan(cloud: &mut dyn OrgCloud, org_id: &str, tool: &str, args: &Value) -> Result<Plan, (u16, String)> {
    let base = format!("/v1/organizations/{org_id}");
    match tool {
        "policy_change" => {
            strict(tool, args, &["changes"])?;
            let Some(changes) = args.get("changes").and_then(Value::as_object).filter(|changes| !changes.is_empty()) else {
                return Err((400, "changes is required: an object of policy settings and their new values".into()));
            };
            let current = get(cloud, &format!("{base}/policy"))?;
            let known = current["policy"].as_object().cloned().unwrap_or_default();
            let mut rows = Vec::new();
            let mut body = Map::new();
            for (key, after) in changes {
                if !known.contains_key(key) {
                    return Err((400, format!("{key} is not a policy setting. Read the policy with org_overview's organization or ask the person which setting they mean.")));
                }
                if &known[key] == after {
                    continue;
                }
                rows.push(row(key.replace('_', " "), shown(&known[key]), shown(after)));
                body.insert(key.clone(), after.clone());
            }
            if body.is_empty() {
                return Err((409, "The policy already has those values; nothing to change.".into()));
            }
            // What the card shows is what approval compares against.
            let keys: Vec<String> = body.keys().cloned().collect();
            let seen = Value::Object(keys.iter().map(|key| (key.clone(), known[key].clone())).collect());
            let check = Check::Policy { keys };
            Ok(Plan { title: "Change the organization's policy".into(), rows, method: Method::PATCH, path: format!("{base}/policy"), body: Value::Object(body), check, seen })
        }
        "team_create" => {
            strict(tool, args, &["name", "parent", "share_requires_approval"])?;
            let name = required(args, "name")?;
            if name.chars().count() > MAX_NAME {
                return Err((400, format!("name is at most {MAX_NAME} characters")));
            }
            let check = Check::TeamName { name: name.to_owned() };
            let seen = snapshot(cloud, org_id, &check)?;
            if seen.as_array().is_some_and(|same| !same.is_empty()) {
                return Err((409, format!("A team called {name:?} already exists.")));
            }
            let mut body = json!({"name": name});
            let mut rows = vec![row("Team", "None", name)];
            if let Some(parent) = text(args, "parent") {
                let (id, parent_name) = team(cloud, org_id, parent)?;
                body["parent_owner_id"] = json!(id);
                rows.push(row("Inside", "", parent_name));
            }
            match args.get("share_requires_approval") {
                None | Some(Value::Null) => {}
                Some(Value::Bool(value)) => {
                    body["share_requires_approval"] = json!(value);
                    rows.push(row("Sharing needs a team admin", "", shown(&json!(value))));
                }
                Some(_) => return Err((400, "share_requires_approval must be true or false".into())),
            }
            Ok(Plan { title: format!("Create the team {name}"), rows, method: Method::POST, path: format!("{base}/teams"), body, check, seen })
        }
        "team_member_add" => {
            strict(tool, args, &["team", "person", "role"])?;
            let (team_id, team_name) = team(cloud, org_id, required(args, "team")?)?;
            if !owner_id(&team_id) {
                return Err((400, "That is not a team id.".into()));
            }
            let person = person_arg(required(args, "person")?)?.to_owned();
            let role = match text(args, "role") {
                None | Some("member") => "member",
                Some("team_admin") => "team_admin",
                Some(_) => return Err((400, "role must be member or team_admin".into())),
            };
            let check = Check::TeamMember { team_id: team_id.clone(), person: person.clone() };
            let seen = snapshot(cloud, org_id, &check)?;
            if seen["readable"] == json!(true) {
                if seen["inOrg"] != json!(true) {
                    return Err((400, format!("{person} is not a member of this organization. Invite them first with member_invite.")));
                }
                if !seen["role"].is_null() {
                    return Err((409, format!("{person} is already in {team_name}.")));
                }
            }
            Ok(Plan {
                title: format!("Add {person} to {team_name}"),
                rows: vec![row(format!("{person} in {team_name}"), "Not a member", if role == "team_admin" { "Team admin" } else { "Member" })],
                method: Method::POST,
                path: format!("{base}/teams/{team_id}/members"),
                body: json!({"person_id": person, "role": role}),
                check,
                seen,
            })
        }
        "member_invite" => {
            strict(tool, args, &["email", "role", "team", "team_role"])?;
            let email = required(args, "email")?.to_lowercase();
            if email.len() > 320 || !email.contains('@') || email.chars().any(char::is_whitespace) {
                return Err((400, "email must be one address".into()));
            }
            let role = match text(args, "role") {
                None | Some("member") => "member",
                Some("org_admin") => "org_admin",
                Some(_) => return Err((400, "role must be member or org_admin".into())),
            };
            let check = Check::Invite { email: email.clone() };
            let seen = snapshot(cloud, org_id, &check)?;
            if seen["member"] == json!(true) {
                return Err((409, format!("{email} is already a member of this organization.")));
            }
            if seen["invited"] == json!(true) {
                return Err((409, format!("{email} already has a pending invitation. The person can resend it from the console.")));
            }
            let mut body = json!({"email": email, "role": role});
            let mut rows = vec![row(email.clone(), "Not a member", if role == "org_admin" { "Invited as org admin" } else { "Invited as member" })];
            if let Some(named) = text(args, "team") {
                let (team_id, team_name) = team(cloud, org_id, named)?;
                let team_role = match text(args, "team_role") {
                    None | Some("member") => "member",
                    Some("team_admin") => "team_admin",
                    Some(_) => return Err((400, "team_role must be member or team_admin".into())),
                };
                body["team_owner_id"] = json!(team_id);
                body["team_role"] = json!(team_role);
                rows.push(row(format!("Team {team_name}"), "", if team_role == "team_admin" { "Team admin" } else { "Member" }));
            } else if text(args, "team_role").is_some() {
                return Err((400, "team_role needs team".into()));
            }
            Ok(Plan { title: format!("Invite {email}"), rows, method: Method::POST, path: format!("{base}/invitations"), body, check, seen })
        }
        "budget_create" => {
            strict(tool, args, &["target_kind", "target", "month_usd"])?;
            let kind = required(args, "target_kind")?;
            let (target, label) = match kind {
                "org" => (org_id.to_owned(), "the organization".to_owned()),
                "team" => {
                    let (id, name) = team(cloud, org_id, required(args, "target")?)?;
                    (id, format!("team {name}"))
                }
                "person" => {
                    let person = person_arg(required(args, "target")?)?.to_owned();
                    (person.clone(), person)
                }
                _ => return Err((400, "target_kind must be org, team or person".into())),
            };
            let usd = args.get("month_usd").and_then(Value::as_f64).ok_or((400, "month_usd is required: dollars a month".to_owned()))?;
            if !(usd > 0.0 && usd <= MAX_BUDGET_USD) {
                return Err((400, format!("month_usd must be more than 0 and at most {MAX_BUDGET_USD}")));
            }
            let microusd = (usd * 1_000_000.0).round() as i64;
            let check = Check::Budget { kind: kind.to_owned(), target: target.clone() };
            let seen = snapshot(cloud, org_id, &check)?;
            if !seen.is_null() {
                return Err((409, format!("There is already a budget for {label} of {}. Changing a budget is done in the console.", dollars(&seen))));
            }
            Ok(Plan {
                title: format!("Set a monthly budget for {label}"),
                rows: vec![row(format!("Budget for {label}"), "No budget", dollars(&json!(microusd)))],
                method: Method::POST,
                path: format!("{base}/budgets"),
                body: json!({"target_kind": kind, "target_id": target, "month_microusd": microusd}),
                check,
                seen,
            })
        }
        "decision_approve" => {
            strict(tool, args, &["decision_id", "comment"])?;
            let id = required(args, "decision_id")?;
            if !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') || id.len() > 64 {
                return Err((400, "decision_id must be an id from the decisions tool".into()));
            }
            let check = Check::Decision { id: id.to_owned() };
            let seen = snapshot(cloud, org_id, &check)?;
            if seen.is_null() {
                return Err((404, format!("No open decision {id}. Read the open ones with the decisions tool.")));
            }
            let mut body = json!({});
            if let Some(comment) = text(args, "comment") {
                if comment.chars().count() > MAX_COMMENT {
                    return Err((400, format!("comment is at most {MAX_COMMENT} characters")));
                }
                body["comment"] = json!(comment);
            }
            let what = [seen["kind"].as_str(), seen["harness"].as_str(), seen["person_id"].as_str()].into_iter().flatten().collect::<Vec<_>>().join(", ");
            let mut rows = vec![row(format!("Decision {id}"), shown(&seen["status"]), "Approved")];
            if !what.is_empty() {
                rows.push(row("For", "", what));
            }
            if seen["monthly_microusd"].is_number() {
                rows.push(row("Price", "", dollars(&seen["monthly_microusd"])));
            }
            Ok(Plan { title: format!("Approve decision {id}"), rows, method: Method::POST, path: format!("{base}/decisions/{id}:approve"), body, check, seen })
        }
        _ => Err((404, format!("unknown tool \"{tool}\""))),
    }
}

/// Run one write tool: a proposal for the person, never a write. Answers an
/// HTTP status and a body for the loopback route.
pub fn propose(core: &Arc<BridgeCore>, caller: &Caller<'_>, tool: &str, args: &Value) -> (u16, Value) {
    let args = if args.is_null() { json!({}) } else { args.clone() };
    let orgs = core.with_read(organizations);
    let org = match pick_org(&orgs, text(&args, "org")) {
        Ok(org) => org.clone(),
        Err(message) => return (400, json!({"error": message})),
    };
    if !core.with_read(|db| writes_for(db, &orgs, Some(&org.org_id))).contains(&tool) {
        return (403, json!({"error": format!("{tool} is for org owners and admins{}; this person cannot make that change in {}.", if TEAM_ADMIN_TOOLS.contains(&tool) { " and team admins" } else { "" }, org.name)}));
    }
    let Some(org_id) = segment(&org.org_id).map(str::to_owned) else {
        return (400, json!({"error": "That is not an organization id."}));
    };
    let outcome = with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| plan(cloud, &org_id, tool, &args));
    match outcome {
        Ok(Ok(plan)) => offer_plan(caller, &org, tool, plan, Utc::now()),
        Ok(Err((status, message))) => (status, json!({"error": message})),
        Err(message) => (503, json!({"error": message})),
    }
}

fn offer_plan(caller: &Caller<'_>, org: &OrgRef, tool: &str, plan: Plan, now: DateTime<Utc>) -> (u16, Value) {
    let rows = plan.rows.clone();
    let title = plan.title.clone();
    let entry = Pending {
        session_id: caller.session_id.to_owned(),
        harness: caller.harness.to_owned(),
        org_id: org.org_id.clone(),
        org_name: org.name.clone(),
        tool: tool.to_owned(),
        title: plan.title,
        rows: plan.rows,
        method: plan.method,
        path: plan.path,
        body: plan.body,
        check: plan.check,
        seen: plan.seen,
        created_at: now,
        status: Status::Pending,
        in_flight: false,
        error: None,
    };
    match offer(entry, now) {
        Ok(id) => (
            200,
            json!({
                "status": "needs_approval",
                "approvalId": id,
                "title": title,
                "changes": rows.iter().map(|row| json!({"label": row.label, "before": row.before, "after": row.after})).collect::<Vec<_>>(),
                "note": NOTE,
            }),
        ),
        Err((status, message)) => (status, json!({"error": message})),
    }
}

/// The write tools' definitions, as `tools/list` answers them, in [`WRITE_TOOLS`] order.
pub fn definitions() -> Vec<Value> {
    let org = json!({"type": "string", "description": "Organization id or name. Only needed when the person is in more than one."});
    let tool = |name: &str, title: &str, description: &str, properties: Value, required: &[&str]| {
        let mut properties = properties;
        properties["org"] = org.clone();
        json!({
            "name": name,
            "title": title,
            "description": format!("{description} It only proposes: Bridge shows the person a card with the value now and after, and nothing changes until they press Approve. Use it only when the person asked for this change."),
            "inputSchema": {"type": "object", "properties": properties, "required": required, "additionalProperties": false},
            "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false},
        })
    };
    let team = json!({"type": "string", "description": "A team id (own_...) or exact team name."});
    vec![
        tool(
            "policy_change",
            "Change the organization's policy",
            "Change organization policy settings, such as telemetry_level or artifacts. Pass only the settings to change, with their new values, as the console's policy page names them.",
            json!({"changes": {"type": "object", "description": "Setting name to new value, such as {\"telemetry_level\": 2}."}}),
            &["changes"],
        ),
        tool(
            "team_create",
            "Create a team",
            "Create a team in the organization, or inside another team (one level deep).",
            json!({
                "name": {"type": "string", "maxLength": MAX_NAME},
                "parent": team.clone(),
                "share_requires_approval": {"type": "boolean", "description": "Whether sharing with this team needs a team admin. Leave out to follow the organization."}
            }),
            &["name"],
        ),
        tool(
            "team_member_add",
            "Add a person to a team",
            "Add a member of the organization to a team.",
            json!({
                "team": team.clone(),
                "person": {"type": "string", "description": "A person_id from list_people."},
                "role": {"type": "string", "enum": ["member", "team_admin"]}
            }),
            &["team", "person"],
        ),
        tool(
            "member_invite",
            "Invite someone",
            "Invite an email address to the organization, optionally into a team.",
            json!({
                "email": {"type": "string"},
                "role": {"type": "string", "enum": ["member", "org_admin"]},
                "team": team.clone(),
                "team_role": {"type": "string", "enum": ["member", "team_admin"]}
            }),
            &["email"],
        ),
        tool(
            "budget_create",
            "Set a monthly budget",
            "Set a monthly spend budget for the organization, a team or a person. Only a target with no budget yet; changing one is done in the console.",
            json!({
                "target_kind": {"type": "string", "enum": ["org", "team", "person"]},
                "target": {"type": "string", "description": "A team id or name, or a person_id. Leave out for the organization."},
                "month_usd": {"type": "number", "exclusiveMinimum": 0, "maximum": MAX_BUDGET_USD, "description": "Dollars a month."}
            }),
            &["target_kind", "month_usd"],
        ),
        tool(
            "decision_approve",
            "Approve a plan decision",
            "Approve one open seat or plan decision from the decisions tool, as proposed.",
            json!({
                "decision_id": {"type": "string"},
                "comment": {"type": "string", "maxLength": MAX_COMMENT}
            }),
            &["decision_id"],
        ),
    ]
}

#[cfg(test)]
#[path = "org_changes_tests.rs"]
mod tests;
