//! `bridge-org` write tools: an agent proposes a change to the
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
//! - One proposal is one change. It is bound to the signed-in person who
//!   created it, expires after [`PENDING_MINUTES`], is invalidated on sign-out,
//!   and expires permanently when its chat is archived or gone.
//! - Telemetry erase, record removal, the admin portal, renaming or deleting
//!   the organization and seat import are never offered to agents.

use std::collections::{HashMap, HashSet};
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
const MAX_NAME: usize = 100;
const MAX_COMMENT: usize = 500;
/// The smallest and largest monthly budget an agent may propose, in dollars.
const MIN_BUDGET_USD: f64 = 0.01;
const MAX_BUDGET_USD: f64 = 1_000_000.0;

/// The 17 policy keys `PATCH /v1/organizations/:org/policy` accepts.
/// Excludes read-only `version` and internal keys.
const POLICY_KEYS: [&str; 17] = [
    "collections_allowed",
    "about_me_memory",
    "personal_sync",
    "share_needs_team_admin",
    "telemetry_level",
    "telemetry_scope",
    "telemetry_member_visibility",
    "telemetry_content_readers",
    "telemetry_retention_days",
    "telemetry_self_delete",
    "artifacts",
    "artifact_audiences",
    "artifact_people_outside_org",
    "artifact_agent_publish",
    "artifact_agent_comments",
    "artifact_retention_days_private",
    "artifact_retention_days_shared",
];
/// What each `telemetry_level` is called in Settings and the console.
const TELEMETRY_LEVELS: [&str; 5] = ["Off", "Usage", "Activity", "Prompts", "Transcripts"];
const ARTIFACT_AUDIENCES: [&str; 4] = ["people", "team", "organization", "public_link"];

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
        .any(|owner| {
            owner.kind == "team"
                && owner.role == "team_admin"
                && owner.org_id.as_deref().is_some_and(|id| in_scope(id) && orgs.iter().any(|org| org.org_id == id))
        });
    if team_admin {
        TEAM_ADMIN_TOOLS.to_vec()
    } else {
        Vec::new()
    }
}

/// What the signed-in person may administer in the target organization,
/// from the local owner cache.
#[derive(Debug, Clone)]
struct OrgScope {
    org_role: String,
    /// The organization's own owner, whose member list any member may read.
    org_owner_id: Option<String>,
    admin_teams: HashSet<String>,
}

impl OrgScope {
    fn is_org_owner(&self) -> bool {
        self.org_role == "org_owner"
    }

    fn is_org_admin(&self) -> bool {
        matches!(self.org_role.as_str(), "org_owner" | "org_admin")
    }

    fn can_admin_team(&self, team_id: &str) -> bool {
        self.is_org_admin() || self.admin_teams.contains(team_id)
    }
}

fn scope_for(db: &rusqlite::Connection, org: &OrgRef) -> OrgScope {
    let owners = crate::bridge_account::stored_user(db)
        .ok()
        .flatten()
        .and_then(|user| crate::cloud_sync::store::list_owners(db, &user.id).ok())
        .unwrap_or_default();
    let in_org = || owners.iter().filter(|owner| owner.org_id.as_deref() == Some(org.org_id.as_str()));
    OrgScope {
        org_role: org.role.clone(),
        org_owner_id: in_org().find(|owner| owner.kind == "org").map(|owner| owner.owner_id.clone()),
        admin_teams: in_org().filter(|owner| owner.kind == "team" && owner.role == "team_admin").map(|owner| owner.owner_id.clone()).collect(),
    }
}

fn session_open(core: &BridgeCore, session_id: &str) -> bool {
    core.with_read(|db| {
        db.query_row("SELECT archived_at IS NULL FROM sessions WHERE id=?1", [session_id], |row| row.get::<_, bool>(0)).unwrap_or(false)
    })
}

/// The write tools the signed-in person gets in any of their organizations.
pub fn listed(db: &rusqlite::Connection) -> Vec<&'static str> {
    writes_for(db, &organizations(db), None)
}

fn current_person_id(core: &BridgeCore) -> Option<String> {
    core.with_read(|db| crate::bridge_account::stored_user(db).ok().flatten().map(|user| user.id))
}

/// What one tool reads to show the card, and reads again before sending.
#[derive(Debug, Clone, PartialEq)]
enum Check {
    Policy { keys: Vec<String> },
    TeamName { name: String, parent_id: Option<String> },
    TeamMember { team_id: String, person: String },
    Invite { email: String, team_id: Option<String> },
    Budget { kind: String, target: String },
    Decision { id: String },
}

#[derive(Debug, Clone)]
struct Pending {
    person_id: String,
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

/// Who is reading or deciding a proposal, and at what time.
#[derive(Clone, Copy)]
struct Context<'a> {
    person_id: Option<&'a str>,
    now: DateTime<Utc>,
}

#[derive(Default)]
struct PendingStore(Mutex<HashMap<String, Pending>>);

impl PendingStore {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Pending>> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn offer(&self, entry: Pending, now: DateTime<Utc>) -> Result<String, (u16, String)> {
        let mut entries = self.lock();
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

    fn get(&self, id: &str, ctx: Context<'_>) -> Result<wire::OrgChange, crate::BridgeError> {
        let mut entries = self.lock();
        expire(&mut entries, ctx.now);
        let entry = entries.get(id).ok_or_else(|| crate::BridgeError::Invalid(GONE.into()))?;
        if ctx.person_id != Some(entry.person_id.as_str()) {
            return Err(crate::BridgeError::Invalid(GONE.into()));
        }
        Ok(to_wire(id, entry))
    }

    fn expire_for_session(&self, session_id: &str) {
        let mut entries = self.lock();
        for entry in entries.values_mut() {
            if entry.session_id == session_id && entry.status == Status::Pending && !entry.in_flight {
                entry.status = Status::Expired;
                entry.error = Some(CHAT_ENDED.into());
            }
        }
    }

    fn clear_on_sign_out(&self) {
        let mut entries = self.lock();
        entries.retain(|_, entry| entry.in_flight);
    }

    fn decide(
        &self,
        id: &str,
        approve: bool,
        ctx: Context<'_>,
        chat_open: impl Fn(&str) -> bool,
        run: impl FnOnce(&mut dyn FnMut(&mut dyn OrgCloud) -> Result<Status, String>) -> Result<Status, String>,
    ) -> Result<wire::OrgChange, crate::BridgeError> {
        let entry = {
            let mut entries = self.lock();
            expire(&mut entries, ctx.now);
            let entry = entries.get_mut(id).ok_or_else(|| crate::BridgeError::Invalid(GONE.into()))?;
            if ctx.person_id != Some(entry.person_id.as_str()) {
                return Err(crate::BridgeError::Invalid(GONE.into()));
            }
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
        let mut guard = InFlightGuard { store: self, id: id.to_owned(), armed: true };
        let mut send = |cloud: &mut dyn OrgCloud| apply_entry(cloud, &entry);
        let outcome = run(&mut send);
        let mut entries = self.lock();
        let stored = entries.get_mut(id).ok_or_else(|| crate::BridgeError::Invalid(GONE.into()))?;
        stored.in_flight = false;
        guard.armed = false;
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
}

/// Settles an in-flight proposal as failed if `run` unwinds before writing its
/// status, so a panic after sending can never allow a second approval attempt.
struct InFlightGuard<'a> {
    store: &'a PendingStore,
    id: String,
    armed: bool,
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Some(entry) = self.store.lock().get_mut(&self.id) {
            entry.in_flight = false;
            if entry.status == Status::Pending {
                entry.status = Status::Failed;
                entry.error = Some("Bridge stopped while applying this change. Check the console before trying again.".into());
            }
        }
    }
}

fn apply_entry(cloud: &mut dyn OrgCloud, entry: &Pending) -> Result<Status, String> {
    if cloud.person_id() != entry.person_id {
        return Err(SIGN_IN.into());
    }
    let now = snapshot(cloud, &entry.org_id, &entry.check).map_err(|(_, message)| message)?;
    if now != entry.seen {
        return Ok(Status::Moved);
    }
    let body = (!entry.body.is_null()).then_some(&entry.body);
    let if_policy = matches!(entry.check, Check::Policy { .. }).then(|| entry.seen.to_string());
    let mut headers = vec![("x-bridge-via", crate::org_tools::SERVER_NAME), ("x-bridge-chat", entry.session_id.as_str())];
    if let Some(expected) = if_policy.as_deref() {
        headers.push(("x-bridge-if-policy", expected));
    }
    let (status, answer) = cloud.call(entry.method.clone(), &entry.path, body, &headers)?;
    if (200..300).contains(&status) {
        Ok(Status::Approved)
    } else if status == 409 && answer["error"] == "policy_moved" {
        Ok(Status::Moved)
    } else {
        Err(refusal(status, &answer))
    }
}

fn global_store() -> &'static PendingStore {
    static PENDING: OnceLock<PendingStore> = OnceLock::new();
    PENDING.get_or_init(Default::default)
}

fn expire(entries: &mut HashMap<String, Pending>, now: DateTime<Utc>) {
    for entry in entries.values_mut() {
        if entry.status == Status::Pending && !entry.in_flight && now - entry.created_at > Duration::minutes(PENDING_MINUTES) {
            entry.status = Status::Expired;
        }
    }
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

/// A proposal as its card reads it, scoped to the currently signed-in person.
pub fn get_change(core: &Arc<BridgeCore>, id: &str) -> Result<wire::OrgChange, crate::BridgeError> {
    let person_id = current_person_id(core);
    let change = global_store().get(id, Context { person_id: person_id.as_deref(), now: Utc::now() })?;
    if change.status == "pending" && !session_open(core, &change.session_id) {
        global_store().expire_for_session(&change.session_id);
        return global_store().get(id, Context { person_id: person_id.as_deref(), now: Utc::now() });
    }
    Ok(change)
}

/// Expire every pending proposal belonging to `session_id` (for example on archive).
pub fn expire_for_session(session_id: &str) {
    global_store().expire_for_session(session_id);
}

/// Drop pending proposals when the signed-in account signs out.
pub fn clear_on_sign_out() {
    global_store().clear_on_sign_out();
}

/// The person approves or declines a proposal. Approving re-reads what the
/// card showed and sends the stored request only when nothing moved.
pub fn decide_change(core: &Arc<BridgeCore>, id: &str, approve: bool) -> Result<wire::OrgChange, crate::BridgeError> {
    let person_id = current_person_id(core);
    let open = |session_id: &str| session_open(core, session_id);
    global_store().decide(id, approve, Context { person_id: person_id.as_deref(), now: Utc::now() }, open, |send| {
        with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| send(cloud)).unwrap_or_else(Err)
    })
}

/// The calls a proposal makes, so tests can stand in for Bridge Cloud.
pub(crate) trait OrgCloud {
    fn person_id(&self) -> String;
    fn call(&mut self, method: Method, path: &str, body: Option<&Value>, headers: &[(&str, &str)]) -> Result<(u16, Value), String>;
}

impl OrgCloud for InsightCloud<'_> {
    fn person_id(&self) -> String {
        InsightCloud::person_id(self)
    }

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
        let mapped = match status {
            403 | 404 => 403,
            429 => 429,
            500..=599 => 502,
            _ => 400,
        };
        Err((mapped, refusal(status, &body)))
    }
}

struct TeamEntry {
    id: String,
    name: String,
    parent_owner_id: Option<String>,
    directory_managed: bool,
}

fn team_entries(list: &Value) -> Vec<TeamEntry> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|team| {
            Some(TeamEntry {
                id: team["id"].as_str()?.to_owned(),
                name: team["name"].as_str()?.to_owned(),
                parent_owner_id: team["parent_owner_id"].as_str().map(str::to_owned),
                directory_managed: team["directory_managed"].as_bool().unwrap_or(false),
            })
        })
        .collect()
}

fn team_snapshot(list: &Value, id: &str) -> Value {
    team_entries(list)
        .into_iter()
        .find(|team| team.id == id)
        .map_or(Value::Null, |team| json!({"id": team.id, "name": team.name, "directory_managed": team.directory_managed}))
}

fn team_name_snapshot(teams: &Value, name: &str, parent_id: Option<&str>) -> Value {
    let same: Vec<Value> = teams["teams"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|team| team["name"].as_str().is_some_and(|other| other.trim().eq_ignore_ascii_case(name)))
        .map(|team| team["id"].clone())
        .collect();
    let parent = parent_id.map_or(Value::Null, |id| team_snapshot(&teams["teams"], id));
    json!({"same": same, "parent": parent})
}

fn budget_snapshot(body: &Value, org_id: &str, kind: &str, target: &str) -> Value {
    let may_create = body["may_create"][kind].as_bool().unwrap_or(false);
    let (allowed, team) = match kind {
        "org" => (may_create && target == org_id, Value::Null),
        "team" => {
            let found = team_snapshot(&body["choices"]["teams"], target);
            (may_create && !found.is_null(), found)
        }
        "person" => {
            let found = body["choices"]["people"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|row| row["person_id"] == json!(target));
            (may_create && found, Value::Null)
        }
        _ => (false, Value::Null),
    };
    let existing = body["budgets"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["target_kind"] == json!(kind) && row["target_id"] == json!(target) && row["archived_at"].is_null())
        .map(|row| row["month_microusd"].clone())
        .unwrap_or(Value::Null);
    json!({"allowed": allowed, "team": team, "existing": existing})
}

fn decision_snapshot(row: &Value) -> Value {
    let seat = row.get("seat").filter(|seat| !seat.is_null()).map(|seat| {
        json!({
            "seat_id": seat["seat_id"],
            "plan": seat["plan"],
            "plan_label": seat["plan_label"],
            "monthly_microusd": seat["monthly_microusd"],
            "billing_source": seat["billing_source"],
            "ended_on": seat["ended_on"],
        })
    });
    json!({
        "status": row["status"],
        "kind": row["kind"],
        "person_id": row["person_id"],
        "harness": row["harness"],
        "plan": row["plan"],
        "plan_label": row["plan_label"],
        "monthly_microusd": row["monthly_microusd"],
        "seat": seat,
    })
}

fn open_decision<'a>(decisions: &'a Value, id: &str) -> Option<&'a Value> {
    decisions["decisions"].as_array()?.iter().find(|row| row["decision_id"] == json!(id))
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
        Check::TeamName { name, parent_id } => {
            let teams = get(cloud, &format!("{base}/teams"))?;
            Ok(team_name_snapshot(&teams, name, parent_id.as_deref()))
        }
        Check::TeamMember { team_id, person } => {
            let teams = get(cloud, &format!("{base}/teams"))?;
            let roster = get(cloud, &format!("/v1/owners/{team_id}/members"))?;
            let role = roster["members"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|row| row["person_id"] == json!(person))
                .map(|row| row["role"].clone())
                .unwrap_or(Value::Null);
            Ok(json!({"team": team_snapshot(&teams["teams"], team_id), "role": role}))
        }
        Check::Invite { email, team_id } => {
            let invitations = get(cloud, &format!("{base}/invitations"))?;
            let invited = invitations["invitations"].as_array().into_iter().flatten().any(|row| row["email"].as_str().is_some_and(|other| other.eq_ignore_ascii_case(email)));
            let people = get(cloud, &format!("{base}/people"))?;
            let member = people["people"].as_array().into_iter().flatten().any(|row| row["email"].as_str().is_some_and(|other| other.eq_ignore_ascii_case(email)));
            let team = match team_id {
                Some(id) => team_snapshot(&get(cloud, &format!("{base}/teams"))?["teams"], id),
                None => Value::Null,
            };
            Ok(json!({"invited": invited, "member": member, "team": team}))
        }
        Check::Budget { kind, target } => {
            let budgets = get(cloud, &format!("{base}/budgets"))?;
            Ok(budget_snapshot(&budgets, org_id, kind, target))
        }
        Check::Decision { id } => {
            let decisions = get(cloud, &format!("{base}/decisions?status=open"))?;
            Ok(open_decision(&decisions, id).map_or(Value::Null, decision_snapshot))
        }
    }
}

/// One tool call: who asked and what.
pub struct Caller<'a> {
    pub session_id: &'a str,
    pub harness: &'a str,
}

fn optional_text<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, (u16, String)> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let trimmed = value.trim();
            Ok((!trimmed.is_empty()).then_some(trimmed))
        }
        Some(_) => Err((400, format!("{key} must be a string"))),
    }
}

fn strict(tool: &str, args: &Value, allowed: &[&str]) -> Result<(), (u16, String)> {
    let Some(object) = args.as_object() else { return Err((400, "the arguments must be an object".into())) };
    if let Some(key) = object.keys().find(|key| key.as_str() != "org" && !allowed.contains(&key.as_str())) {
        return Err((400, format!("{tool} takes {} and org; not {key}", allowed.join(", "))));
    }
    Ok(())
}

fn required<'a>(args: &'a Value, key: &str) -> Result<&'a str, (u16, String)> {
    optional_text(args, key)?.ok_or_else(|| (400, format!("{key} is required")))
}

fn printable(value: &str, max: usize) -> bool {
    let count = value.chars().count();
    count > 0 && count <= max && !value.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn valid_email(email: &str) -> bool {
    if !printable(email, 320) || email.chars().any(char::is_whitespace) {
        return false;
    }
    let Some((local, domain)) = email.split_once('@') else { return false };
    if local.is_empty() || local.len() > 128 || domain.contains('@') {
        return false;
    }
    let Some((host, tld)) = domain.rsplit_once('.') else { return false };
    !host.is_empty() && host.len() <= 190 && !tld.is_empty() && tld.len() <= 63 && !host.starts_with('.') && !host.ends_with('.') && !host.contains("..")
}

fn whole_i64(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return Some(n);
    }
    let f = value.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 && (i64::MIN as f64..i64::MAX as f64).contains(&f) { Some(f as i64) } else { None }
}

fn valid_collection(name: &str) -> bool {
    let bytes = name.as_bytes();
    (2..=32).contains(&bytes.len()) && bytes[0].is_ascii_lowercase() && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}

fn valid_repo_glob(glob: &str) -> bool {
    if glob.contains("**") {
        return false;
    }
    let Some((owner, name)) = glob.split_once('/') else { return false };
    if name.contains('/') {
        return false;
    }
    [owner, name].iter().all(|side| {
        (1..=100).contains(&side.len()) && side.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._*-".contains(&b))
    })
}

fn normalize_choice(key: &str, value: &Value, allowed: &[&str]) -> Result<Value, (u16, String)> {
    match value.as_str() {
        Some(text) if allowed.contains(&text) => Ok(json!(text)),
        _ => Err((400, format!("{key} must be one of: {}", allowed.join(", ")))),
    }
}

fn normalize_bool(key: &str, value: &Value) -> Result<Value, (u16, String)> {
    value.as_bool().map(Value::Bool).ok_or_else(|| (400, format!("{key} must be true or false")))
}

fn normalize_int_range(key: &str, value: &Value, min: i64, max: i64, nullable: bool) -> Result<Value, (u16, String)> {
    if nullable && value.is_null() {
        return Ok(Value::Null);
    }
    match whole_i64(value) {
        Some(number) if (min..=max).contains(&number) => Ok(json!(number)),
        _ if nullable => Err((400, format!("{key} must be null or a whole number from {min} to {max}"))),
        _ => Err((400, format!("{key} must be a whole number from {min} to {max}"))),
    }
}

fn normalize_collections(value: &Value) -> Result<Value, (u16, String)> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    let Some(items) = value.as_array() else { return Err((400, "collections_allowed must be a list of collection names or null".into())) };
    if items.len() > 32 {
        return Err((400, "collections_allowed accepts at most 32 collections".into()));
    }
    let mut names = Vec::with_capacity(items.len());
    let mut seen = HashSet::new();
    for item in items {
        let Some(name) = item.as_str().filter(|name| valid_collection(name)) else {
            return Err((400, "collections_allowed entries must be collection names".into()));
        };
        if !seen.insert(name) {
            return Err((400, format!("collections_allowed lists {name} more than once")));
        }
        names.push(name.to_owned());
    }
    names.sort();
    Ok(json!(names))
}

fn normalize_telemetry_scope(value: &Value) -> Result<Value, (u16, String)> {
    let Some(object) = value.as_object() else { return Err((400, "telemetry_scope must be {\"repositories\": null | string[]}".into())) };
    if object.len() != 1 || !object.contains_key("repositories") {
        return Err((400, "telemetry_scope must only contain repositories".into()));
    }
    let repos = &object["repositories"];
    if repos.is_null() {
        return Ok(json!({"repositories": Value::Null}));
    }
    let Some(items) = repos.as_array() else { return Err((400, "telemetry_scope.repositories must be a list or null".into())) };
    if items.len() > 50 {
        return Err((400, "telemetry_scope.repositories accepts at most 50 patterns".into()));
    }
    let mut out = Vec::new();
    for item in items {
        let Some(raw) = item.as_str() else { return Err((400, "telemetry_scope.repositories entries must be strings".into())) };
        let glob = raw.trim().to_lowercase();
        if !valid_repo_glob(&glob) {
            return Err((400, format!("{raw:?} is not an owner/name pattern such as acme/*")));
        }
        if !out.contains(&glob) {
            out.push(glob);
        }
    }
    Ok(json!({"repositories": out}))
}

fn normalize_audiences(value: &Value) -> Result<Value, (u16, String)> {
    let Some(items) = value.as_array() else { return Err((400, "artifact_audiences must be a list".into())) };
    let mut seen = HashSet::new();
    for item in items {
        let Some(name) = item.as_str().filter(|name| ARTIFACT_AUDIENCES.contains(name)) else {
            return Err((400, "artifact_audiences entries must be people, team, organization or public_link".into()));
        };
        if !seen.insert(name) {
            return Err((400, format!("artifact_audiences lists {name} more than once")));
        }
    }
    let ordered: Vec<&str> = ARTIFACT_AUDIENCES.into_iter().filter(|audience| seen.contains(audience)).collect();
    Ok(json!(ordered))
}

fn normalize_policy_value(key: &str, value: &Value) -> Result<Value, (u16, String)> {
    match key {
        "collections_allowed" => normalize_collections(value),
        "about_me_memory" | "personal_sync" => normalize_choice(key, value, &["allowed", "off"]),
        "share_needs_team_admin" | "telemetry_self_delete" | "artifact_people_outside_org" => normalize_bool(key, value),
        "telemetry_level" => normalize_int_range(key, value, 0, 4, false),
        "telemetry_scope" => normalize_telemetry_scope(value),
        "telemetry_member_visibility" => normalize_choice(key, value, &["own", "team_totals", "org_totals"]),
        "telemetry_content_readers" => normalize_choice(key, value, &["org_admins", "org_and_team_admins"]),
        "telemetry_retention_days" => normalize_int_range(key, value, 30, 730, false),
        "artifacts" => normalize_choice(key, value, &["on", "off"]),
        "artifact_audiences" => normalize_audiences(value),
        "artifact_agent_publish" => normalize_choice(key, value, &["ask", "always_ask", "allowed", "off"]),
        "artifact_agent_comments" => normalize_choice(key, value, &["off", "owner_approve", "page_only"]),
        "artifact_retention_days_private" | "artifact_retention_days_shared" => normalize_int_range(key, value, 7, 3650, true),
        _ => Err((400, format!("{key} is not a policy setting. Valid settings: {}.", POLICY_KEYS.join(", ")))),
    }
}

fn retention_shortened(before: &Value, after: &Value) -> bool {
    let Some(after_days) = whole_i64(after) else { return false };
    match whole_i64(before) {
        None => true,
        Some(before_days) => after_days < before_days,
    }
}

fn owner_only_policy_change(key: &str, before: &Value, after: &Value) -> bool {
    match key {
        "telemetry_self_delete" => before != after,
        "telemetry_retention_days" => matches!((whole_i64(before), whole_i64(after)), (Some(b), Some(a)) if a < b),
        "artifact_retention_days_private" | "artifact_retention_days_shared" => retention_shortened(before, after),
        _ => false,
    }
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

fn shown_policy(key: &str, value: &Value) -> String {
    match key {
        "telemetry_level" => match whole_i64(value).and_then(|level| usize::try_from(level).ok()).and_then(|level| Some((level, TELEMETRY_LEVELS.get(level)?))) {
            Some((level, name)) => format!("{name} (level {level})"),
            None => shown(value),
        },
        "telemetry_scope" => match value.get("repositories") {
            Some(Value::Null) => "All repositories".into(),
            Some(Value::Array(items)) if items.is_empty() => "No repositories".into(),
            Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
            _ => shown(value),
        },
        "collections_allowed" if value.is_null() => "All collections".into(),
        "telemetry_retention_days" => whole_i64(value).map_or_else(|| shown(value), |days| format!("{days} days")),
        "artifact_retention_days_private" | "artifact_retention_days_shared" => {
            if value.is_null() {
                "Keep forever".into()
            } else {
                whole_i64(value).map_or_else(|| shown(value), |days| format!("{days} days"))
            }
        }
        _ => shown(value),
    }
}

fn dollars(microusd: &Value) -> String {
    match microusd.as_f64() {
        Some(value) => format!("${:.2} a month", value / 1_000_000.0),
        None => "No budget".into(),
    }
}

fn plan_label_text(plan: Option<&str>, label: Option<&str>) -> Option<String> {
    match (plan.filter(|value| !value.is_empty()), label.filter(|value| !value.is_empty())) {
        (Some(plan), Some(label)) => Some(format!("{plan} ({label})")),
        (Some(plan), None) => Some(plan.to_owned()),
        (None, Some(label)) => Some(label.to_owned()),
        (None, None) => None,
    }
}

fn row(label: impl Into<String>, before: impl Into<String>, after: impl Into<String>) -> wire::OrgChangeRow {
    wire::OrgChangeRow { label: label.into(), before: before.into(), after: after.into() }
}

fn owner_id(value: &str) -> bool {
    value.len() == 36 && value.starts_with("own_") && value[4..].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

struct TeamRef {
    id: String,
    /// `name`, or `name (id)` when more than one live team shares the name.
    display: String,
    parent_owner_id: Option<String>,
    directory_managed: bool,
}

fn resolve_team_in(all: &[TeamEntry], named: &str) -> Result<TeamRef, (u16, String)> {
    let display_for = |id: &str, name: &str| {
        let same = all.iter().filter(|other| other.name.trim().eq_ignore_ascii_case(name.trim())).count();
        if same > 1 { format!("{name} ({id})") } else { name.to_owned() }
    };
    let to_ref = |team: &TeamEntry| TeamRef {
        id: team.id.clone(),
        display: display_for(&team.id, &team.name),
        parent_owner_id: team.parent_owner_id.clone(),
        directory_managed: team.directory_managed,
    };
    if let Some(found) = all.iter().find(|team| team.id == named) {
        return Ok(to_ref(found));
    }
    let matches: Vec<&TeamEntry> = all.iter().filter(|team| team.name.trim().eq_ignore_ascii_case(named)).collect();
    match matches.as_slice() {
        [found] => Ok(to_ref(found)),
        [] => Err((400, format!("No team called {named:?} in this organization."))),
        many => Err((
            400,
            format!(
                "Several teams are called {named:?}; pass a team id: {}.",
                many.iter().map(|team| format!("{} ({})", team.name, team.id)).collect::<Vec<_>>().join(", ")
            ),
        )),
    }
}

/// A team argument resolved from the organization's team list.
fn team(cloud: &mut dyn OrgCloud, org_id: &str, named: &str) -> Result<TeamRef, (u16, String)> {
    let teams = get(cloud, &format!("/v1/organizations/{org_id}/teams"))?;
    resolve_team_in(&team_entries(&teams["teams"]), named)
}

fn person_arg(value: &str) -> Result<&str, (u16, String)> {
    let ok = !value.is_empty() && value.len() <= 255 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:|-".contains(&b));
    if ok {
        Ok(value)
    } else {
        Err((400, "person must be a person_id from list_people".into()))
    }
}

/// Text a person chose, on one line and unable to reorder what follows it.
fn plain_text(value: &str) -> String {
    let reorders = |c: char| matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    let spaced: String = value.chars().filter(|c| !reorders(*c)).map(|c| if c.is_control() { ' ' } else { c }).collect();
    spaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A person as the card names them: `name (email)`. An id alone tells the
/// approver nothing, so it stands in only for what Cloud does not have.
fn person_text(row: &Value, id: &str) -> String {
    let field = |key: &str| row[key].as_str().map(plain_text).filter(|text| !text.is_empty());
    match (field("name"), field("email")) {
        (Some(name), Some(email)) => format!("{name} ({email})"),
        (Some(name), None) => format!("{name} ({id})"),
        (None, Some(email)) => email,
        (None, None) => id.to_owned(),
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

fn plan(cloud: &mut dyn OrgCloud, org_id: &str, scope: &OrgScope, tool: &str, args: &Value) -> Result<Plan, (u16, String)> {
    match tool {
        "policy_change" => plan_policy_change(cloud, org_id, scope, tool, args),
        "team_create" => plan_team_create(cloud, org_id, tool, args),
        "team_member_add" => plan_team_member_add(cloud, org_id, scope, tool, args),
        "member_invite" => plan_member_invite(cloud, org_id, tool, args),
        "budget_create" => plan_budget_create(cloud, org_id, tool, args),
        "decision_approve" => plan_decision_approve(cloud, org_id, tool, args),
        _ => Err((404, format!("unknown tool \"{tool}\""))),
    }
}

fn plan_policy_change(cloud: &mut dyn OrgCloud, org_id: &str, scope: &OrgScope, tool: &str, args: &Value) -> Result<Plan, (u16, String)> {
    let base = format!("/v1/organizations/{org_id}");
    strict(tool, args, &["changes"])?;
    let Some(changes) = args.get("changes").and_then(Value::as_object).filter(|changes| !changes.is_empty()) else {
        return Err((400, "changes is required: an object of policy settings and their new values".into()));
    };
    let current = get(cloud, &format!("{base}/policy"))?;
    let known = current["policy"].as_object().cloned().unwrap_or_default();
    let mut rows = Vec::new();
    let mut body = Map::new();
    let mut seen_map = Map::new();
    for (key, after) in changes {
        if !POLICY_KEYS.contains(&key.as_str()) {
            return Err((400, format!("{key} is not a policy setting. Valid settings: {}.", POLICY_KEYS.join(", "))));
        }
        let Some(raw_before) = known.get(key) else {
            return Err((400, format!("Bridge Cloud did not return a current value for {key}.")));
        };
        let normalized = normalize_policy_value(key, after)?;
        let before = normalize_policy_value(key, raw_before).unwrap_or_else(|_| raw_before.clone());
        if before == normalized {
            continue;
        }
        if owner_only_policy_change(key, &before, &normalized) && !scope.is_org_owner() {
            return Err((403, format!("Only an organization owner can change {key} that way.")));
        }
        rows.push(row(key.replace('_', " "), shown_policy(key, &before), shown_policy(key, &normalized)));
        body.insert(key.clone(), normalized);
        seen_map.insert(key.clone(), raw_before.clone());
    }
    if body.is_empty() {
        return Err((409, "The policy already has those values; nothing to change.".into()));
    }
    // What the card shows is what approval compares against.
    let keys: Vec<String> = body.keys().cloned().collect();
    let check = Check::Policy { keys };
    Ok(Plan { title: "Change the organization's policy".into(), rows, method: Method::PATCH, path: format!("{base}/policy"), body: Value::Object(body), check, seen: Value::Object(seen_map) })
}

fn plan_team_create(cloud: &mut dyn OrgCloud, org_id: &str, tool: &str, args: &Value) -> Result<Plan, (u16, String)> {
    let base = format!("/v1/organizations/{org_id}");
    strict(tool, args, &["name", "parent", "share_requires_approval"])?;
    let name = required(args, "name")?;
    if !printable(name, MAX_NAME) {
        return Err((400, format!("name must be 1 to {MAX_NAME} printable characters")));
    }
    let teams = get(cloud, &format!("{base}/teams"))?;
    let all_teams = team_entries(&teams["teams"]);
    let mut body = json!({"name": name});
    let mut rows = vec![row("Team", "None", name)];
    let parent_id = if let Some(parent) = optional_text(args, "parent")? {
        let resolved = resolve_team_in(&all_teams, parent)?;
        if !owner_id(&resolved.id) {
            return Err((400, "That is not a team id.".into()));
        }
        if resolved.directory_managed {
            return Err((409, "That team is managed by your identity provider and cannot contain sub-teams.".into()));
        }
        if resolved.parent_owner_id.as_deref().is_some_and(|gp| all_teams.iter().any(|other| other.id == gp)) {
            return Err((400, "Teams can nest at most one level inside another team.".into()));
        }
        body["parent_owner_id"] = json!(resolved.id);
        rows.push(row("Inside", "", resolved.display));
        Some(resolved.id)
    } else {
        None
    };
    let seen = team_name_snapshot(&teams, name, parent_id.as_deref());
    if seen["same"].as_array().is_some_and(|same| !same.is_empty()) {
        return Err((409, format!("A team called {name:?} already exists.")));
    }
    match args.get("share_requires_approval") {
        None | Some(Value::Null) => {}
        Some(Value::Bool(value)) => {
            body["share_requires_approval"] = json!(value);
            rows.push(row("Sharing needs a team admin", "", shown(&json!(value))));
        }
        Some(_) => return Err((400, "share_requires_approval must be true or false".into())),
    }
    let check = Check::TeamName { name: name.to_owned(), parent_id };
    Ok(Plan { title: format!("Create the team {name}"), rows, method: Method::POST, path: format!("{base}/teams"), body, check, seen })
}

fn plan_team_member_add(cloud: &mut dyn OrgCloud, org_id: &str, scope: &OrgScope, tool: &str, args: &Value) -> Result<Plan, (u16, String)> {
    let base = format!("/v1/organizations/{org_id}");
    strict(tool, args, &["team", "person", "role"])?;
    let team_ref = team(cloud, org_id, required(args, "team")?)?;
    if !owner_id(&team_ref.id) {
        return Err((400, "That is not a team id.".into()));
    }
    if !scope.can_admin_team(&team_ref.id) {
        return Err((403, format!("This person is not an admin of {}.", team_ref.display)));
    }
    if team_ref.directory_managed {
        return Err((409, format!("{} is managed by your identity provider; manage its members there.", team_ref.display)));
    }
    let person = person_arg(required(args, "person")?)?.to_owned();
    let role = match optional_text(args, "role")? {
        None | Some("member") => "member",
        Some("team_admin") => "team_admin",
        Some(_) => return Err((400, "role must be member or team_admin".into())),
    };
    let check = Check::TeamMember { team_id: team_ref.id.clone(), person: person.clone() };
    let seen = snapshot(cloud, org_id, &check)?;
    if !seen["role"].is_null() {
        return Err((409, format!("{person} is already in {}.", team_ref.display)));
    }
    let Some(org_owner_id) = scope.org_owner_id.as_deref() else {
        return Err((503, "Bridge has not synced this organization yet, so it cannot show who would be added. Try again after a sync.".into()));
    };
    let roster = get(cloud, &format!("/v1/owners/{org_owner_id}/members"))?;
    let Some(member) = roster["members"].as_array().into_iter().flatten().find(|row| row["person_id"] == json!(person)) else {
        return Err((400, format!("{person} is not a member of this organization. Invite them first with member_invite.")));
    };
    let who = person_text(member, &person);
    Ok(Plan {
        title: format!("Add {who} to {}", team_ref.display),
        rows: vec![row(format!("{who} in {}", team_ref.display), "Not a member", if role == "team_admin" { "Team admin" } else { "Member" })],
        method: Method::POST,
        path: format!("{base}/teams/{}/members", team_ref.id),
        body: json!({"person_id": person, "role": role}),
        check,
        seen,
    })
}

fn plan_member_invite(cloud: &mut dyn OrgCloud, org_id: &str, tool: &str, args: &Value) -> Result<Plan, (u16, String)> {
    let base = format!("/v1/organizations/{org_id}");
    strict(tool, args, &["email", "role", "team", "team_role"])?;
    let email = required(args, "email")?.to_lowercase();
    if !valid_email(&email) {
        return Err((400, "email must be one valid address".into()));
    }
    let role = match optional_text(args, "role")? {
        None | Some("member") => "member",
        Some("org_admin") => "org_admin",
        Some(_) => return Err((400, "role must be member or org_admin".into())),
    };
    let mut body = json!({"email": email, "role": role});
    let mut rows = vec![row(email.clone(), "Not a member", if role == "org_admin" { "Invited as org admin" } else { "Invited as member" })];
    let team_role_arg = optional_text(args, "team_role")?;
    let team_id = if let Some(named) = optional_text(args, "team")? {
        let team_ref = team(cloud, org_id, named)?;
        if !owner_id(&team_ref.id) {
            return Err((400, "That is not a team id.".into()));
        }
        if team_ref.directory_managed {
            return Err((409, format!("{} is managed by your identity provider; manage its members there.", team_ref.display)));
        }
        let team_role = match team_role_arg {
            None | Some("member") => "member",
            Some("team_admin") => "team_admin",
            Some(_) => return Err((400, "team_role must be member or team_admin".into())),
        };
        body["team_owner_id"] = json!(team_ref.id);
        body["team_role"] = json!(team_role);
        rows.push(row(format!("Team {}", team_ref.display), "", if team_role == "team_admin" { "Team admin" } else { "Member" }));
        Some(team_ref.id)
    } else if team_role_arg.is_some() {
        return Err((400, "team_role needs team".into()));
    } else {
        None
    };
    let check = Check::Invite { email: email.clone(), team_id };
    let seen = snapshot(cloud, org_id, &check)?;
    if seen["member"] == json!(true) {
        return Err((409, format!("{email} is already a member of this organization.")));
    }
    if seen["invited"] == json!(true) {
        return Err((409, format!("{email} already has a pending invitation. The person can resend it from the console.")));
    }
    Ok(Plan { title: format!("Invite {email}"), rows, method: Method::POST, path: format!("{base}/invitations"), body, check, seen })
}

fn plan_budget_create(cloud: &mut dyn OrgCloud, org_id: &str, tool: &str, args: &Value) -> Result<Plan, (u16, String)> {
    let base = format!("/v1/organizations/{org_id}");
    strict(tool, args, &["target_kind", "target", "month_usd"])?;
    let kind = required(args, "target_kind")?;
    let usd = args.get("month_usd").and_then(Value::as_f64).ok_or((400, "month_usd is required: dollars a month".to_owned()))?;
    if !(MIN_BUDGET_USD..=MAX_BUDGET_USD).contains(&usd) {
        return Err((400, format!("month_usd must be between {MIN_BUDGET_USD} and {MAX_BUDGET_USD}")));
    }
    let microusd = (usd * 1_000_000.0).round() as i64;
    let budgets = get(cloud, &format!("{base}/budgets"))?;
    let (target, label) = match kind {
        "org" => {
            if optional_text(args, "target")?.is_some() {
                return Err((400, "target is not used when target_kind is org".into()));
            }
            if budgets["may_create"]["org"].as_bool() != Some(true) {
                return Err((403, "Only org owners and admins can set an organization budget.".into()));
            }
            (org_id.to_owned(), "the organization".to_owned())
        }
        "team" => {
            if budgets["may_create"]["team"].as_bool() != Some(true) {
                return Err((403, "Only org owners and admins can set team budgets.".into()));
            }
            let resolved = resolve_team_in(&team_entries(&budgets["choices"]["teams"]), required(args, "target")?)?;
            (resolved.id, format!("team {}", resolved.display))
        }
        "person" => {
            if budgets["may_create"]["person"].as_bool() != Some(true) {
                return Err((403, "This person may not set member budgets.".into()));
            }
            let person = person_arg(required(args, "target")?)?.to_owned();
            let Some(member) = budgets["choices"]["people"].as_array().into_iter().flatten().find(|row| row["person_id"] == json!(person)) else {
                return Err((403, format!("{person} is not in your budget scope.")));
            };
            let who = person_text(member, &person);
            (person, who)
        }
        _ => return Err((400, "target_kind must be org, team or person".into())),
    };
    let seen = budget_snapshot(&budgets, org_id, kind, &target);
    if !seen["existing"].is_null() {
        return Err((409, format!("There is already a budget for {label} of {}. Changing a budget is done in the console.", dollars(&seen["existing"]))));
    }
    let check = Check::Budget { kind: kind.to_owned(), target: target.clone() };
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

fn check_decision_defaults(seen: &Value) -> Result<&str, (u16, String)> {
    let kind = seen["kind"].as_str().unwrap_or("");
    match kind {
        "new_seat" => Err((400, "Approving a new seat requires choosing a billing source and monthly price. Approve it in the Bridge Cloud console.".into())),
        "change" | "upgrade" | "downgrade" => {
            if !seen["seat"].is_object() || !seen["seat"]["ended_on"].is_null() {
                return Err((409, "The seat for this decision has already ended.".into()));
            }
            let has_plan = seen["plan"].as_str().is_some();
            let other_needs_label = seen["plan"] == "other" && seen["plan_label"].as_str().is_none();
            let has_price = seen["monthly_microusd"].is_number();
            let has_payer = seen["seat"]["billing_source"].as_str().is_some();
            if !has_plan || other_needs_label || !has_price || !has_payer {
                return Err((400, "This decision is missing a plan, monthly price or billing source. Approve it in the Bridge Cloud console.".into()));
            }
            Ok(kind)
        }
        "cancel" => {
            if !seen["seat"].is_object() || !seen["seat"]["ended_on"].is_null() {
                return Err((409, "The seat for this decision has already ended.".into()));
            }
            Ok(kind)
        }
        "budget_warning" => Ok(kind),
        _ => Err((400, format!("Decision kind {kind:?} must be approved in the Bridge Cloud console."))),
    }
}

fn plan_decision_approve(cloud: &mut dyn OrgCloud, org_id: &str, tool: &str, args: &Value) -> Result<Plan, (u16, String)> {
    let base = format!("/v1/organizations/{org_id}");
    strict(tool, args, &["decision_id", "comment"])?;
    let id = required(args, "decision_id")?;
    if !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') || id.len() > 64 {
        return Err((400, "decision_id must be an id from the decisions tool".into()));
    }
    let comment = match optional_text(args, "comment")? {
        Some(value) if value.chars().count() > MAX_COMMENT => return Err((400, format!("comment is at most {MAX_COMMENT} characters"))),
        other => other,
    };
    let check = Check::Decision { id: id.to_owned() };
    let decisions = get(cloud, &format!("{base}/decisions?status=open"))?;
    let Some(decision) = open_decision(&decisions, id) else {
        return Err((404, format!("No open decision {id}. Read the open ones with the decisions tool.")));
    };
    let seen = decision_snapshot(decision);
    let kind = check_decision_defaults(&seen)?;
    let mut body = json!({});
    if let Some(text) = comment {
        body["comment"] = json!(text);
    }
    let who = seen["person_id"].as_str().map(|person| person_text(&decisions["people"][person], person));
    let what = [seen["kind"].as_str(), seen["harness"].as_str(), who.as_deref()].into_iter().flatten().collect::<Vec<_>>().join(", ");
    let mut rows = vec![row(format!("Decision {id}"), shown(&seen["status"]), "Approved")];
    if !what.is_empty() {
        rows.push(row("For", "", what));
    }
    let current_plan = plan_label_text(seen["seat"]["plan"].as_str(), seen["seat"]["plan_label"].as_str());
    let proposed_plan = plan_label_text(seen["plan"].as_str(), seen["plan_label"].as_str());
    if kind == "cancel" {
        if let Some(plan) = current_plan {
            rows.push(row("Plan", plan, "Ended"));
        }
    } else if current_plan.is_some() || proposed_plan.is_some() {
        rows.push(row("Plan", current_plan.unwrap_or_else(|| "None".into()), proposed_plan.unwrap_or_else(|| "Unchanged".into())));
    }
    let current_price = seen["seat"]["monthly_microusd"].is_number().then(|| dollars(&seen["seat"]["monthly_microusd"]));
    let proposed_price = seen["monthly_microusd"].is_number().then(|| dollars(&seen["monthly_microusd"]));
    if kind == "cancel" {
        if let Some(price) = current_price {
            rows.push(row("Price", price, "Ended"));
        }
    } else if current_price.is_some() || proposed_price.is_some() {
        rows.push(row("Price", current_price.unwrap_or_else(|| "None".into()), proposed_price.unwrap_or_else(|| "Unchanged".into())));
    }
    if let Some(text) = comment {
        rows.push(row("Comment", "", text));
    }
    Ok(Plan { title: format!("Approve decision {id}"), rows, method: Method::POST, path: format!("{base}/decisions/{id}:approve"), body, check, seen })
}

/// Run one write tool: a proposal for the person, never a write. Answers an
/// HTTP status and a body for the loopback route.
pub fn propose(core: &Arc<BridgeCore>, caller: &Caller<'_>, tool: &str, args: &Value) -> (u16, Value) {
    let args = if args.is_null() { json!({}) } else { args.clone() };
    let org_arg = match optional_text(&args, "org") {
        Ok(value) => value,
        Err((status, message)) => return (status, json!({"error": message})),
    };
    let orgs = core.with_read(organizations);
    let org = match pick_org(&orgs, org_arg) {
        Ok(org) => org.clone(),
        Err(message) => return (400, json!({"error": message})),
    };
    if !core.with_read(|db| writes_for(db, &orgs, Some(&org.org_id))).contains(&tool) {
        return (403, json!({"error": format!("{tool} is for org owners and admins{}; this person cannot make that change in {}.", if TEAM_ADMIN_TOOLS.contains(&tool) { " and team admins" } else { "" }, org.name)}));
    }
    if !session_open(core, caller.session_id) {
        return (409, json!({"error": CHAT_ENDED}));
    }
    let Some(org_id) = segment(&org.org_id).map(str::to_owned) else {
        return (400, json!({"error": "That is not an organization id."}));
    };
    let scope = core.with_read(|db| scope_for(db, &org));
    let outcome = with_signed_in(core, NOT_SET_UP, SIGN_IN, |cloud| {
        let person_id = cloud.person_id();
        plan(cloud, &org_id, &scope, tool, &args).map(|planned| (person_id, planned))
    });
    match outcome {
        Ok(Ok((person_id, planned))) => offer_plan(global_store(), &OfferMeta { caller, person_id: &person_id, org: &org, tool, now: Utc::now() }, planned),
        Ok(Err((status, message))) => (status, json!({"error": message})),
        Err(message) => (503, json!({"error": message})),
    }
}

struct OfferMeta<'a> {
    caller: &'a Caller<'a>,
    person_id: &'a str,
    org: &'a OrgRef,
    tool: &'a str,
    now: DateTime<Utc>,
}

fn offer_plan(store: &PendingStore, meta: &OfferMeta<'_>, plan: Plan) -> (u16, Value) {
    let rows = plan.rows.clone();
    let title = plan.title.clone();
    let entry = Pending {
        person_id: meta.person_id.to_owned(),
        session_id: meta.caller.session_id.to_owned(),
        harness: meta.caller.harness.to_owned(),
        org_id: meta.org.org_id.clone(),
        org_name: meta.org.name.clone(),
        tool: meta.tool.to_owned(),
        title: plan.title,
        rows: plan.rows,
        method: plan.method,
        path: plan.path,
        body: plan.body,
        check: plan.check,
        seen: plan.seen,
        created_at: meta.now,
        status: Status::Pending,
        in_flight: false,
        error: None,
    };
    match store.offer(entry, meta.now) {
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
            json!({"changes": {"type": "object", "description": "Setting name to new value, such as {\"telemetry_level\": 2}. telemetry_level is 0 Off, 1 Usage, 2 Activity, 3 Prompts, 4 Transcripts."}}),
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
                "month_usd": {"type": "number", "minimum": MIN_BUDGET_USD, "maximum": MAX_BUDGET_USD, "description": "Dollars a month."}
            }),
            &["target_kind", "month_usd"],
        ),
        tool(
            "decision_approve",
            "Approve a plan decision",
            "Approve one open plan change, cancellation or budget warning from the decisions tool, as proposed. New seats and unpriced changes are approved in the console.",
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
