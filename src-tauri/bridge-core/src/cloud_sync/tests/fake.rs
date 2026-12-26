//! A stand-in for the Cloud API (`cloud/` in this repo) that speaks its
//! contract: sessions and devices bound to one person, a revoked device and
//! its session refused on every route, push with base_rev, pull after seq.
//! It counts every request, so a test can assert that none was made.

use crate::cloud_sync::Config;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone, Debug, PartialEq)]
pub struct Rec {
    pub rev: u64,
    pub seq: u64,
    pub payload: Value,
    pub deleted: bool,
    pub scope_key: String,
    pub schema_version: u64,
}

struct FakeDevice {
    person: String,
    session: String,
    revoked: bool,
    name: String,
    platform: String,
    last_seen_at: Option<String>,
}

#[derive(Default)]
pub struct State {
    /// token -> (person, session)
    tokens: HashMap<String, (String, String)>,
    blocked_sessions: HashSet<String>,
    devices: HashMap<String, FakeDevice>,
    records: HashMap<String, BTreeMap<(String, String), Rec>>,
    seq: HashMap<String, u64>,
    pub requests: Vec<String>,
    /// Requests as they arrive, before any delay: a test can act while one
    /// is in flight.
    pub arrived: Vec<String>,
    /// The token and device id each request carried, with its path.
    pub credentials: Vec<(Option<String>, Option<String>, String)>,
    /// The agent headers (A6) each request carried: `x-bridge-agent` and
    /// `x-bridge-agent-approved`, with its path.
    pub agents: Vec<(Option<String>, Option<String>, String)>,
    /// Answer every request with this status.
    pub fail_with: Option<u16>,
    /// Answer only the next this many requests with this status.
    pub fail_next: Option<(u16, u32)>,
    /// Apply pushes, then answer 500 as if the process died before the ack.
    pub lose_push_acks: bool,
    pub delay: Duration,
    /// A request whose "METHOD url" line contains this text is carried out at
    /// once but answered only this long after, while other requests are
    /// served: the cloud has acted, the client does not know yet.
    pub hold: Option<(String, Duration)>,
    /// Record ids every push of which is refused.
    pub refuse_ids: HashSet<String>,
    /// Refuse any change whose payload contains this text.
    pub refuse_marker: Option<String>,
    /// The reason those refusals give; `payload_too_large` when unset.
    pub refuse_reason: Option<String>,
    /// The policy `/v1/me` lists on every organization owner.
    pub org_policy: Option<Value>,
    /// The `telemetry` `/v1/me` lists on every organization owner: what it
    /// records of the calling person.
    pub org_telemetry: Option<Value>,
    /// Team owners every person belongs to, listed before their own owner.
    pub team_owners: Vec<String>,
    pub team_admin_owners: HashSet<String>,
    /// `(person, team)`: that one person is a team admin there.
    pub team_admins: HashSet<(String, String)>,
    /// Organization owners every person belongs to, listed first.
    pub org_owners: Vec<String>,
    /// Records an organization locked, by owner and record id.
    pub locked: HashSet<(String, String)>,
    /// Team owners that reject `records:share` with `403 approval_required`.
    pub approval_required_teams: HashSet<String>,
    /// Org owners that reject `/leave` with `409 last_org_owner`.
    pub sole_org_owners: HashSet<String>,
    /// Owners `/v1/me` still lists but whose routes answer 404, as when a
    /// membership ends between the two requests.
    pub gone_owners: HashSet<String>,
    /// Answer 404 to every push, as if the owner were gone.
    pub push_not_found: bool,
    /// Answer 500 to an owner delete and delete nothing.
    pub fail_owner_delete: bool,
    /// The Bridge organization `/v1/me` says manages every person. Its org
    /// owners carry `org_id` "org_1" and WorkOS id "org_workos_1".
    pub managed_org: Option<String>,
    /// How many times each person's personal owner was deleted. The next
    /// `/v1/me` gives them a fresh owner with a new id, as the cloud does.
    deleted_owners: HashMap<String, u32>,
    /// Org owners in which every person is an org admin, not a member.
    pub org_admin_owners: HashSet<String>,
    /// Org insights (#1437): the digest every context carries, as
    /// `(digest, labels)`; none answers 404.
    pub insight_digest: Option<(String, Vec<String>)>,
    /// The org's decision-settings time zone; none answers 404.
    pub decision_time_zone: Option<String>,
    /// Slack channels an org-scope insight is delivered to.
    pub insight_slack_channels: usize,
    /// Every posted insight body, in order.
    pub insights: Vec<Value>,
    /// Every Slack message the digest sent.
    pub slack: Vec<String>,
    /// Playbook proposals (#1440) as `(person, body)`, in order.
    pub playbook_proposals: Vec<(String, Value)>,
    /// The refusal every proposal gets, when set: `(status, code)`.
    pub playbook_refusal: Option<(u16, String)>,
    /// The playbook context every `GET .../playbooks/context` answers; none answers 404.
    pub playbook_context: Option<Value>,
    /// Each context request's query, and each posted draft as `(person, body)`.
    pub playbook_context_queries: Vec<String>,
    pub playbook_drafts: Vec<(String, Value)>,
    /// Shared pages (A5), by artifact id, in the cloud's keys. Only a
    /// person in `readers` reads one through `/v1/artifacts/:id`.
    pub artifacts: BTreeMap<String, Value>,
    /// `(person, artifact id)`: a grant or ownership that reaches it.
    pub readers: HashSet<(String, String)>,
    /// Public link tokens, to the artifact each opens.
    pub public_tokens: HashMap<String, String>,
    /// Version bundles by hash.
    pub bundles: HashMap<String, Vec<u8>>,
    /// Images by full SHA-256: mime and bytes.
    pub images: HashMap<String, (String, Vec<u8>)>,
    /// Page rooms (A5b), by page id: the owner and each update in the
    /// cloud's keys, in seq order. Only someone an artifact on that page
    /// gives `editor` or `owner` pushes or pulls.
    pub rooms: BTreeMap<String, (String, Vec<Value>)>,
    /// Themes on lists, by listing id: the list (`public` or an owner id) and
    /// the text of the version that is up. Its card is that text without `syntax`.
    pub listed_themes: BTreeMap<String, (String, String)>,
    /// What was sent about themes, as `(person, method and path, body)`.
    pub theme_calls: Vec<(String, String, Value)>,
    /// The refusal every one of those gets, when set: `(status, code)`.
    pub theme_refusal: Option<(u16, String)>,
    /// The list the one theme of the caller's is on, when it is not the public one.
    pub theme_listed_on: Option<String>,
    /// Pictures on lists of themes, by list and SHA-256.
    pub theme_pictures: BTreeMap<(String, String), Vec<u8>>,
    /// Who published the listed themes.
    pub theme_author: Value,
    /// Shared skills (#1483), as the cloud stores them, oldest first.
    pub shared_skills: Vec<Value>,
    pub skill_seq: u64,
    /// Owners whose organization turned shared skills off.
    pub skills_off: HashSet<String>,
}

impl State {
    /// The person's personal owner as it is now.
    fn personal_owner(&self, person: &str) -> String {
        match self.deleted_owners.get(person) {
            None | Some(0) => owner_of(person),
            Some(times) => format!("{}_{times}", owner_of(person)),
        }
    }
}

pub struct FakeCloud {
    pub config: Config,
    pub state: Arc<Mutex<State>>,
    server: Arc<tiny_http::Server>,
}

/// Stops the server when the test ends: tiny_http keeps an accept thread and
/// idle workers alive for as long as the server lives, and a whole test run
/// that never stops them runs out of threads on macOS.
impl Drop for FakeCloud {
    fn drop(&mut self) {
        self.server.unblock();
    }
}

pub fn owner_of(person: &str) -> String {
    format!("own_{person}")
}

impl FakeCloud {
    pub fn start() -> Self {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let serving = server.clone();
        let port = server.server_addr().to_ip().unwrap().port();
        let state = Arc::new(Mutex::new(State::default()));
        let shared = state.clone();
        std::thread::spawn(move || {
            for mut request in serving.incoming_requests() {
                let mut body = Vec::new();
                request.as_reader().read_to_end(&mut body).ok();
                let header = |name: &str| {
                    request
                        .headers()
                        .iter()
                        .find(|header| header.field.as_str().as_str().eq_ignore_ascii_case(name))
                        .map(|header| header.value.as_str().to_owned())
                };
                let call = Call {
                    method: request.method().as_str().to_owned(),
                    url: request.url().to_owned(),
                    token: header("authorization").and_then(|value| value.strip_prefix("Bearer ").map(str::to_owned)),
                    device: header("x-bridge-device"),
                    agent: header("x-bridge-agent"),
                    approved: header("x-bridge-agent-approved"),
                    body: serde_json::from_slice(&body).unwrap_or(Value::Null),
                    bytes: body,
                };
                let (delay, held) = {
                    let mut state = shared.lock().unwrap();
                    let line = format!("{} {}", call.method, call.url);
                    let held = match &state.hold {
                        Some((needle, wait)) if line.contains(needle.as_str()) => Some(*wait),
                        _ => None,
                    };
                    state.arrived.push(line);
                    (state.delay, held)
                };
                std::thread::sleep(delay);
                let (status, answer) = handle(&mut shared.lock().unwrap(), &call);
                let respond = move || {
                    // A raw body (a bundle or an image), base64 in `__raw`.
                    let (body, mime) = match (answer.get("__raw").and_then(Value::as_str), answer.get("__mime").and_then(Value::as_str)) {
                        (Some(raw), Some(mime)) => (base64::Engine::decode(&base64::engine::general_purpose::STANDARD, raw).unwrap(), mime.to_owned()),
                        _ => (answer.to_string().into_bytes(), "application/json".to_owned()),
                    };
                    request
                        .respond(
                            tiny_http::Response::from_data(body)
                                .with_status_code(status)
                                .with_header(format!("Content-Type: {mime}").parse::<tiny_http::Header>().unwrap()),
                        )
                        .ok();
                };
                match held {
                    // Done in the cloud, the answer still on its way: other
                    // requests are served meanwhile.
                    Some(wait) => {
                        std::thread::spawn(move || {
                            std::thread::sleep(wait);
                            respond();
                        });
                    }
                    None => respond(),
                }
            }
        });
        Self { config: Config::parse(&format!("http://127.0.0.1:{port}")).unwrap(), state, server }
    }

    /// A WorkOS session for `person`, reachable with `token`.
    pub fn sign_in(&self, person: &str, token: &str, session: &str) {
        self.state.lock().unwrap().tokens.insert(token.into(), (person.into(), session.into()));
    }

    /// Revoke a device, as another of the person's devices would: the device
    /// id and the session it last used are refused from now on.
    pub fn revoke_device(&self, id: &str) {
        let mut state = self.state.lock().unwrap();
        let session = state.devices.get_mut(id).map(|device| {
            device.revoked = true;
            device.session.clone()
        });
        if let Some(session) = session {
            state.blocked_sessions.insert(session);
        }
    }

    /// The person's personal owner as it is now: `owner_of` until a delete.
    pub fn personal_owner(&self, person: &str) -> String {
        self.state.lock().unwrap().personal_owner(person)
    }

    /// A device of `person` registered from another Mac, last seen at `seen`.
    pub fn add_device(&self, person: &str, id: &str, name: &str, seen: Option<&str>) {
        self.state.lock().unwrap().devices.insert(
            id.into(),
            FakeDevice {
                person: person.into(),
                session: format!("session_{id}"),
                revoked: false,
                name: name.into(),
                platform: "macos".into(),
                last_seen_at: seen.map(str::to_owned),
            },
        );
    }

    pub fn devices_of(&self, person: &str) -> Vec<(String, bool)> {
        let state = self.state.lock().unwrap();
        let mut out: Vec<(String, bool)> =
            state.devices.iter().filter(|(_, device)| device.person == person).map(|(id, device)| (id.clone(), device.revoked)).collect();
        out.sort();
        out
    }

    /// Put a record straight into an owner, as another member would have.
    pub fn seed(&self, owner: &str, collection: &str, id: &str, payload: Value) {
        self.seed_in(owner, collection, id, "account", payload);
    }

    /// Another device's record, already in the cloud, in `scope_key`.
    pub fn seed_in(&self, owner: &str, collection: &str, id: &str, scope_key: &str, payload: Value) {
        let mut state = self.state.lock().unwrap();
        let seq = {
            let counter = state.seq.entry(owner.to_owned()).or_default();
            *counter += 1;
            *counter
        };
        let rec = Rec { rev: 1, seq, payload, deleted: false, scope_key: scope_key.into(), schema_version: 1 };
        state.records.entry(owner.to_owned()).or_default().insert((collection.to_owned(), id.to_owned()), rec);
    }

    /// Another member deleted a record: a tombstone with the next rev and seq.
    pub fn tombstone(&self, owner: &str, collection: &str, id: &str) {
        let mut state = self.state.lock().unwrap();
        let seq = {
            let counter = state.seq.entry(owner.to_owned()).or_default();
            *counter += 1;
            *counter
        };
        let records = state.records.entry(owner.to_owned()).or_default();
        let rec = records.get_mut(&(collection.to_owned(), id.to_owned())).expect("a record to delete");
        rec.rev += 1;
        rec.seq = seq;
        rec.deleted = true;
        rec.payload = Value::Null;
    }

    pub fn records(&self, owner: &str) -> BTreeMap<String, Rec> {
        let state = self.state.lock().unwrap();
        state
            .records
            .get(owner)
            .map(|records| records.iter().map(|((_, id), rec)| (id.clone(), rec.clone())).collect())
            .unwrap_or_default()
    }

    /// Every live record under every owner, as "owner/id".
    pub fn all_records(&self) -> Vec<String> {
        let state = self.state.lock().unwrap();
        let mut out: Vec<String> = state
            .records
            .iter()
            .flat_map(|(owner, records)| records.iter().filter(|(_, rec)| !rec.deleted).map(move |((_, id), _)| format!("{owner}/{id}")))
            .collect();
        out.sort();
        out
    }

    pub fn request_count(&self) -> usize {
        self.state.lock().unwrap().requests.len()
    }

    pub fn arrived_matching(&self, needle: &str) -> usize {
        self.state.lock().unwrap().arrived.iter().filter(|line| line.contains(needle)).count()
    }

    pub fn requests_matching(&self, needle: &str) -> usize {
        self.state.lock().unwrap().requests.iter().filter(|line| line.contains(needle)).count()
    }

    pub fn with<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        change(&mut self.state.lock().unwrap())
    }
}

struct Call {
    method: String,
    url: String,
    token: Option<String>,
    device: Option<String>,
    agent: Option<String>,
    approved: Option<String>,
    body: Value,
    bytes: Vec<u8>,
}

/// The routes the weekly organization digest calls: the decision settings'
/// time zone, the anonymized digest, and the stored insight with its Slack
/// delivery.
fn insight_route(state: &mut State, call: &Call, person: &str, path: &str) -> (u16, Value) {
    match (call.method.as_str(), path) {
        ("GET", "/v1/organizations/org_1/decisions/settings") => match &state.decision_time_zone {
            Some(zone) => (200, json!({ "settings": { "time_zone": zone } })),
            None => (404, json!({ "error": "not_found" })),
        },
        ("GET", "/v1/organizations/org_1/telemetry/insights_context") => match &state.insight_digest {
            Some((digest, labels)) => {
                let id = format!("ictx_{}", state.insights.len() + 1);
                (200, json!({ "context_id": id, "scope": "org", "level": 1, "digest": digest, "labels": labels,
                    "period": { "from": "2026-12-07", "to": "2026-12-13" }, "previous": { "from": "2026-11-30", "to": "2026-12-06" } }))
            }
            None => (404, json!({ "error": "not_found" })),
        },
        ("POST", "/v1/organizations/org_1/insights") => {
            let headline = call.body.pointer("/report/headline").and_then(Value::as_str).unwrap_or_default().to_owned();
            state.insights.push(call.body.clone());
            for _ in 0..state.insight_slack_channels {
                state.slack.push(format!("Bridge digest: {headline}"));
            }
            let insight = json!({
                "insight_id": format!("ins_{}", state.insights.len()), "scope": "org", "scope_name": "Org",
                "period": { "from": "2026-12-07", "to": "2026-12-13" },
                "harness": call.body["harness"], "model": call.body["model"], "report": call.body["report"],
                "names": {}, "created_by": { "person_id": person, "name": null }, "created_at": "2026-12-14T09:00:00.000Z",
            });
            (201, json!({ "insight": insight, "delivering": state.insight_slack_channels }))
        }
        _ => (404, json!({ "error": "not_found" })),
    }
}

/// Shared skills (#1483) as `cloud/src/skills.ts` answers them, for members
/// of `team_owners` and `org_owners`. Only the author changes or removes one.
fn skill_route(state: &mut State, call: &Call, person: &str, path: &str) -> Option<(u16, Value)> {
    let mut parts = path.strip_prefix("/v1/owners/")?.split('/');
    let owner = parts.next()?.to_owned();
    if parts.next()? != "skills" {
        return None;
    }
    let id = parts.next().map(str::to_owned);
    if !state.team_owners.contains(&owner) && !state.org_owners.contains(&owner) {
        return Some((404, json!({ "error": "not_found" })));
    }
    let meta = |skill: &Value| {
        let mut meta = skill.clone();
        meta.as_object_mut().unwrap().remove("files");
        meta
    };
    let off = state.skills_off.contains(&owner);
    let admin = state.org_admin_owners.contains(&owner)
        || state.team_admin_owners.contains(&owner)
        || state.team_admins.contains(&(person.to_owned(), owner.clone()));
    let found = id.as_ref().and_then(|id| state.shared_skills.iter().position(|skill| skill["owner_id"] == json!(owner) && skill["id"] == json!(id)));
    let sized = |skill: &mut Value| {
        let files = skill["files"].as_array().cloned().unwrap_or_default();
        skill["file_count"] = json!(files.len());
        skill["bytes"] = json!(files.iter().map(|file| file["text"].as_str().unwrap_or("").len()).sum::<usize>());
    };
    Some(match (call.method.as_str(), id.is_some(), found) {
        // With skills off, an admin still lists and reads them, to remove them.
        (_, _, _) if off && call.method != "DELETE" && !(admin && call.method == "GET") => (403, json!({ "error": "policy_collections_allowed" })),
        ("GET", false, _) => {
            let skills: Vec<Value> = state.shared_skills.iter().rev().filter(|skill| skill["owner_id"] == json!(owner)).map(meta).collect();
            (200, json!({ "skills": skills, "disabled": off }))
        }
        ("POST", false, _) => {
            if state.shared_skills.iter().any(|skill| skill["owner_id"] == json!(owner) && skill["slug"] == call.body["slug"]) {
                return Some((409, json!({ "error": "slug_taken" })));
            }
            state.skill_seq += 1;
            let mut name = person.to_owned();
            name[..1].make_ascii_uppercase();
            let mut skill = json!({
                "id": format!("skl_{:032x}", state.skill_seq), "owner_id": owner, "name": call.body["name"], "slug": call.body["slug"],
                "description": call.body["description"], "harnesses": call.body["harnesses"], "author_person_id": person,
                "author_name": name, "version": 1, "rev": 1, "updated_at": "2026-12-20T00:00:00.000Z", "files": call.body["files"],
            });
            sized(&mut skill);
            state.shared_skills.push(skill.clone());
            (201, json!({ "skill": meta(&skill) }))
        }
        (_, true, None) => (404, json!({ "error": "skill_not_found" })),
        ("GET", true, Some(index)) => (200, json!({ "skill": state.shared_skills[index], "disabled": off })),
        ("PUT", true, Some(index)) => {
            let skill = &mut state.shared_skills[index];
            if skill["author_person_id"] != json!(person) {
                return Some((403, json!({ "error": "role_required" })));
            }
            if call.body["base_rev"] != skill["rev"] {
                return Some((409, json!({ "error": "stale", "rev": skill["rev"] })));
            }
            for key in ["name", "description", "harnesses", "files"] {
                skill[key] = call.body[key].clone();
            }
            skill["version"] = json!(skill["version"].as_u64().unwrap() + 1);
            skill["rev"] = json!(skill["rev"].as_u64().unwrap() + 1);
            sized(skill);
            (200, json!({ "skill": meta(skill) }))
        }
        ("DELETE", true, Some(index)) => {
            if state.shared_skills[index]["author_person_id"] != json!(person) {
                return Some((403, json!({ "error": "role_required" })));
            }
            let removed = state.shared_skills.remove(index);
            (200, json!({ "removed": true, "id": removed["id"] }))
        }
        _ => (405, json!({ "error": "method_not_allowed" })),
    })
}

/// Playbooks (#1440) as a member reaches them: propose, and read their own.
fn playbook_route(state: &mut State, call: &Call, person: &str, path: &str) -> (u16, Value) {
    let playbook = |index: usize, body: &Value| {
        json!({ "playbook_id": format!("pb_{index}"), "kind": body["kind"], "source": "member", "status": "candidate",
            "target_owner_id": body["target_owner_id"], "target_kind": "team", "title": body["title"], "text": body["text"],
            "rule_kind": body["rule_kind"], "path_globs": body.get("path_globs").cloned().unwrap_or_else(|| json!([])), "required": false,
            "reason": body.get("reason").cloned().unwrap_or(Value::Null), "primary_metric": null, "author_person_id": person,
            "created_at": "2026-12-17T00:00:00.000Z", "decided_by": null, "decided_at": null, "comment": null,
            "published_at": null, "published_record_id": null })
    };
    match (call.method.as_str(), path) {
        ("POST", "/v1/organizations/org_1/playbooks/proposals") => {
            if let Some((status, code)) = &state.playbook_refusal {
                return (*status, json!({ "error": code }));
            }
            if !state.team_owners.iter().any(|team| call.body["target_owner_id"] == json!(team)) {
                return (404, json!({ "error": "not_found" }));
            }
            state.playbook_proposals.push((person.to_owned(), call.body.clone()));
            (201, json!({ "playbook": playbook(state.playbook_proposals.len(), &call.body) }))
        }
        ("GET", "/v1/organizations/org_1/playbooks/context") => {
            state.playbook_context_queries.push(call.url.split_once('?').map(|(_, query)| query.to_owned()).unwrap_or_default());
            match &state.playbook_context {
                Some(context) => (200, context.clone()),
                None => (404, json!({ "error": "not_found" })),
            }
        }
        ("POST", "/v1/organizations/org_1/playbooks/drafts") => {
            if let Some((status, code)) = &state.playbook_refusal {
                return (*status, json!({ "error": code, "kind": "copied", "reason": "A playbook may not copy text a device sent." }));
            }
            state.playbook_drafts.push((person.to_owned(), call.body.clone()));
            let proposal = &call.body["proposal"];
            let mut made = playbook(state.playbook_drafts.len(), proposal);
            made["kind"] = json!("rule");
            made["source"] = json!("agent");
            made["target_owner_id"] = json!("own_team_eng");
            made["harness"] = call.body["harness"].clone();
            made["model"] = call.body["model"].clone();
            (201, json!({ "playbook": made }))
        }
        ("GET", "/v1/organizations/org_1/playbooks/mine") => {
            let proposals: Vec<Value> = state.playbook_proposals.iter().enumerate()
                .filter(|(_, (author, _))| author == person)
                .map(|(index, (_, body))| playbook(index + 1, body))
                .collect();
            (200, json!({ "proposals": proposals, "active": [], "max_open_proposals": 5 }))
        }
        _ => (404, json!({ "error": "not_found" })),
    }
}

/// The routes `bridge-org` reads (#1438), as a member sees them: their own
/// rows, and a refusal for a statement that is not one SELECT.
fn org_data_route(call: &Call, person: &str, path: &str) -> (u16, Value) {
    match (call.method.as_str(), path) {
        ("GET", "/v1/organizations/org_1/telemetry/access") => {
            (200, json!({ "scope": "self", "content": false, "totals": "own", "self_id": person, "level": 2 }))
        }
        ("GET", "/v1/organizations/org_1/telemetry/people") => (200, json!({ "people": [{ "person_id": person, "sessions": 3 }], "next_cursor": null })),
        ("GET", "/v1/organizations/org_1/telemetry/team-usage") => {
            let query = call.url.split_once('?').map(|(_, query)| query);
            if query == Some("limit=200") {
                return (
                    200,
                    json!({
                        "teams": [
                            { "team_id": "own_00000000000000000000000000000001", "name": "Core" },
                            { "team_id": "own_00000000000000000000000000000002", "name": "Core" }
                        ],
                        "next_cursor": "page2"
                    }),
                );
            }
            if query == Some("limit=200&cursor=page2") {
                return (
                    200,
                    json!({
                        "teams": [{ "team_id": "own_00000000000000000000000000000003", "name": "Growth" }],
                        "next_cursor": null
                    }),
                );
            }
            (200, json!({ "teams": [], "next_cursor": null }))
        }
        ("GET", "/v1/organizations/org_1/telemetry/team-usage/own_00000000000000000000000000000003") => {
            (200, json!({ "team": { "id": "own_00000000000000000000000000000003", "name": "Growth" } }))
        }
        ("POST", "/v1/organizations/org_1/telemetry/query") => {
            let query = call.body["query"].as_str().unwrap_or_default();
            if query.contains(';') {
                return (400, json!({ "error": "query_refused", "detail": "query: exactly one statement" }));
            }
            (200, json!({ "columns": ["person_id"], "rows": [[person]], "row_count": 1, "truncated": false, "limit": 1000,
                "scope": { "scope": "self", "self_id": person }, "views": ["v_people"] }))
        }
        _ => (404, json!({ "error": "not_found" })),
    }
}

/// `GET /v1/me`: the person, every owner they belong to and their devices.
fn me_route(state: &State, person: &str) -> (u16, Value) {
    let devices: Vec<Value> = state
        .devices
        .iter()
        .filter(|(_, device)| device.person == person)
        .map(|(id, device)| json!({ "id": id, "revoked_at": device.revoked.then_some("2026-11-29T00:00:00.000Z") }))
        .collect();
    (
        200,
        json!({
            "person": { "id": person, "managed_org_id": state.managed_org },
            "owners": state.org_owners.iter()
                .map(|org| json!({ "id": org, "kind": "org", "name": "Org", "org_id": "org_1",
                    "role": if state.org_admin_owners.contains(org) { "org_admin" } else { "member" },
                    "workos_organization_id": "org_workos_1", "policy": state.org_policy,
                    "telemetry": state.org_telemetry }))
                .chain(state.team_owners.iter()
                    .map(|team| json!({ "id": team, "kind": "team", "name": "Team", "org_id": "org_1",
                        "role": if state.team_admin_owners.contains(team) || state.team_admins.contains(&(person.to_owned(), team.clone())) { "team_admin" } else { "member" } })))
                .chain([json!({ "id": state.personal_owner(person), "kind": "person", "name": "Personal", "org_id": null, "role": "member" })])
                .collect::<Vec<_>>(),
            "devices": devices,
        }),
    )
}

fn handle(state: &mut State, call: &Call) -> (u16, Value) {
    state.requests.push(format!("{} {}", call.method, call.url));
    state.credentials.push((call.token.clone(), call.device.clone(), call.url.clone()));
    state.agents.push((call.agent.clone(), call.approved.clone(), call.url.clone()));
    if let Some(status) = state.fail_with {
        return (status, json!({ "error": "fake_failure" }));
    }
    if let Some((status, left)) = state.fail_next.as_mut() {
        if *left > 0 {
            *left -= 1;
            return (*status, json!({ "error": "fake_failure" }));
        }
    }
    if let Some(answer) = anonymous_route(state, call) { return answer }
    let Some((person, session)) = call.token.as_ref().and_then(|token| state.tokens.get(token)).cloned() else {
        return (401, json!({ "error": "unauthorized" }));
    };
    // As the cloud does: a person's own revoked device, or a session one
    // held, hears why; someone else's device id is only unauthorized.
    if state.blocked_sessions.contains(&session) {
        return (401, json!({ "error": "device_revoked" }));
    }
    let Some(device_id) = call.device.clone() else { return (400, json!({ "error": "bad_request" })) };
    let device = state.devices.get(&device_id).map(|device| (device.person.clone(), device.revoked));
    if let Some((owner, revoked)) = &device {
        if owner != &person {
            return (401, json!({ "error": "unauthorized" }));
        }
        if *revoked {
            return (401, json!({ "error": "device_revoked" }));
        }
    }
    let (path, query) = call.url.split_once('?').unwrap_or((call.url.as_str(), ""));
    if let Some(answer) = theme_route(state, call, &person, device.is_some(), path) { return answer }
    if let Some(answer) = shared_route(state, call, &person, device.as_ref(), path, query) { return answer }
    if let Some(answer) = publish_route(state, call, &person, path) { return answer }
    if let Some(answer) = skill_route(state, call, &person, path) { return answer }
    match (call.method.as_str(), path) {
        ("GET", "/v1/me") => me_route(state, &person),
        (
            _,
            "/v1/organizations/org_1/playbooks/proposals"
            | "/v1/organizations/org_1/playbooks/mine"
            | "/v1/organizations/org_1/playbooks/context"
            | "/v1/organizations/org_1/playbooks/drafts",
        ) => playbook_route(state, call, &person, path),
        (_, "/v1/organizations/org_1/decisions/settings" | "/v1/organizations/org_1/telemetry/insights_context" | "/v1/organizations/org_1/insights") => {
            insight_route(state, call, &person, path)
        }
        (
            _,
            "/v1/organizations/org_1/telemetry/query"
            | "/v1/organizations/org_1/telemetry/access"
            | "/v1/organizations/org_1/telemetry/people"
            | "/v1/organizations/org_1/telemetry/team-usage"
            | "/v1/organizations/org_1/telemetry/team-usage/own_00000000000000000000000000000003",
        ) => {
            org_data_route(call, &person, path)
        }
        ("POST", "/v1/devices") => {
            if call.body["id"].as_str() != Some(device_id.as_str()) {
                return (400, json!({ "error": "bad_request" }));
            }
            let created = !state.devices.contains_key(&device_id);
            let device = FakeDevice {
                person,
                session,
                revoked: false,
                name: call.body["name"].as_str().unwrap_or_default().into(),
                platform: call.body["platform"].as_str().unwrap_or_default().into(),
                last_seen_at: Some("2026-11-30T00:00:00.000Z".into()),
            };
            state.devices.insert(device_id.clone(), device);
            (if created { 201 } else { 200 }, json!({ "device": { "id": device_id } }))
        }
        ("GET", "/v1/devices") => {
            let mut devices: Vec<(&String, &FakeDevice)> = state.devices.iter().filter(|(_, device)| device.person == person).collect();
            devices.sort_by_key(|(id, _)| *id);
            let devices: Vec<Value> = devices.into_iter().map(|(id, device)| device_json(id, device)).collect();
            (200, json!({ "devices": devices }))
        }
        ("DELETE", _) if path.starts_with("/v1/devices/") => {
            let id = path.trim_start_matches("/v1/devices/").to_owned();
            let session = match state.devices.get_mut(&id) {
                Some(device) if device.person == person => {
                    device.revoked = true;
                    device.session.clone()
                }
                _ => return (404, json!({ "error": "not_found" })),
            };
            // The cloud blocks the session a revoked device last used.
            state.blocked_sessions.insert(session);
            (200, json!({ "device": device_json(&id, &state.devices[&id]) }))
        }
        // One shared page anyone signed in may read, as Bridge Cloud answers
        // it, and only from a registered device.
        ("GET", _) if path.starts_with("/v1/artifacts/") => {
            if device.is_none() {
                return (403, json!({ "error": "device_not_registered" }));
            }
            let id = path.trim_start_matches("/v1/artifacts/");
            (200, json!({ "artifact": shared_artifact(id) }))
        }
        _ => owner_route(state, call, &person, &device, path, query),
    }
}

/// What needs nobody signed in.
fn anonymous_route(state: &mut State, call: &Call) -> Option<(u16, Value)> {
    // The pages host on the same server, as `bridge-pages` is.
    if let Some(rest) = call.url.strip_prefix("/p/") { return Some(pages_route(state, rest)) }
    let listed = call.method == "GET" && (call.url.starts_with("/v1/themes?") || call.url.starts_with("/v1/themes/"));
    listed.then(|| theme_list(state, "public", call.url.trim_start_matches("/v1/themes")))
}

pub fn theme_hash(body: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(body.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A list, or with `/id` one theme of it with its text.
fn theme_list(state: &State, list: &str, rest: &str) -> (u16, Value) {
    let item = |id: &String, body: &String| {
        let mut card: Value = serde_json::from_str(body).unwrap_or_default();
        card.as_object_mut().map(|card| card.remove("syntax"));
        json!({ "id": id, "hash": theme_hash(body), "added": 3, "listed_at": "2026-12-23T00:00:00.000Z", "author": state.theme_author, "card": card })
    };
    if let Some(id) = rest.strip_prefix('/') {
        return match state.listed_themes.get_key_value(id) {
            Some((id, (of, body))) if of == list => (200, json!({ "theme": item(id, body), "body": body })),
            _ => (404, json!({ "error": "not_found" })),
        };
    }
    let themes: Vec<Value> = state.listed_themes.iter().filter(|(_, (of, _))| of == list).map(|(id, (_, body))| item(id, body)).collect();
    (200, json!({ "themes": themes, "next": null, "can_decide": list != "public" }))
}

/// Everything about lists of themes that needs an account.
fn theme_route(state: &mut State, call: &Call, person: &str, registered: bool, path: &str) -> Option<(u16, Value)> {
    let of_owner = path.strip_prefix("/v1/owners/").and_then(|rest| rest.split_once("/themes"));
    if !path.starts_with("/v1/themes") && path != "/v1/me/themes" && of_owner.is_none() {
        return None;
    }
    if !registered {
        return Some((403, json!({ "error": "device_not_registered" })));
    }
    state.theme_calls.push((person.to_owned(), format!("{} {path}", call.method), call.body.clone()));
    if let Some((status, code)) = &state.theme_refusal {
        return Some((*status, json!({ "error": code })));
    }
    let listed_on = state.theme_listed_on.clone().unwrap_or_else(|| "public".into());
    let mine = |state: &str, list: &str| json!({ "id": "thl_1", "list": list, "name": "Night", "state": state, "hash": null, "waiting_hash": null, "reason": "", "added": 0 });
    if let Some((list, picture)) = of_owner.and_then(|(list, rest)| Some((list, rest.strip_prefix("/pictures/")?))) {
        if call.method == "PUT" {
            state.theme_pictures.insert((list.into(), picture.into()), call.bytes.clone());
            return Some((201, json!({ "name": &picture[..16] })));
        }
        let found = state.theme_pictures.iter().find(|((of, hash), _)| of == list && hash.starts_with(picture));
        return Some(found.map_or((404, json!({ "error": "not_found" })), |(_, bytes)| raw("image/png", bytes)));
    }
    Some(match (of_owner, path) {
        (Some((list, "/waiting")), _) => {
            let waiting = json!({ "id": "thl_2", "hash": "ab".repeat(32), "card": { "version": 1, "name": "Night", "appearance": "dark", "colors": { "canvas": "#101010" } }, "replaces": null, "author_name": "Ben", "submitted_at": "" });
            let broken = json!({ "id": "thl_3", "hash": "cd".repeat(32), "card": { "version": 1, "name": "Night", "appearance": "dark", "colors": { "canvas": "red" } }, "replaces": "ab", "author_name": null, "submitted_at": "" });
            (200, json!({ "waiting": [waiting, broken], "list": list }))
        }
        (Some((list, rest)), _) => theme_list(state, list, rest),
        (None, "/v1/me/themes") => (200, json!({ "listings": [mine("hidden_by_organization", &listed_on)] })),
        (None, "/v1/themes") => (201, json!({ "listing": mine("listed", "public") })),
        (None, _) if call.method == "PUT" => (200, json!({ "listing": mine("listed", "public") })),
        _ => (200, json!({})),
    })
}

/// Shared with me, public links, readings and images (A5), or `None` for
/// every other route.
fn shared_route(state: &mut State, call: &Call, person: &str, device: Option<&(String, bool)>, path: &str, query: &str) -> Option<(u16, Value)> {
    let person = person.to_owned();
    Some(match (call.method.as_str(), path) {
            (_, _) if path.starts_with("/v1/artifacts") && device.is_none() => (403, json!({ "error": "device_not_registered" })),
            ("GET", "/v1/artifacts") => {
                let mine = query.split('&').any(|pair| pair == "filter=mine");
                let artifacts: Vec<Value> = state
                    .artifacts
                    .iter()
                    .filter(|(id, _)| state.readers.contains(&(person.clone(), (*id).clone())))
                    .filter(|(_, artifact)| (artifact["viewer_role"] == "owner") == mine)
                    .map(|(_, artifact)| artifact.clone())
                    .collect();
                (200, json!({ "artifacts": artifacts, "next_cursor": null }))
            }
            ("POST", "/v1/artifacts:resolve") => {
                let token = call.body["public_token"].as_str().unwrap_or_default();
                match state.public_tokens.get(token).and_then(|id| state.artifacts.get(id).map(|artifact| (id.clone(), artifact.clone()))) {
                    Some((id, mut artifact)) => {
                        if !state.readers.contains(&(person.clone(), id)) {
                            artifact["viewer_role"] = json!("viewer");
                        }
                        (200, json!({ "artifact": artifact }))
                    }
                    None => (404, json!({ "error": "not_found" })),
                }
            }
            ("GET", _) if path.starts_with("/v1/artifacts/") && state.artifacts.contains_key(path.trim_start_matches("/v1/artifacts/").split('/').next().unwrap_or_default()) => {
                let mut parts = path.trim_start_matches("/v1/artifacts/").split('/');
                let id = parts.next().unwrap_or_default().to_owned();
                if !state.readers.contains(&(person.clone(), id.clone())) {
                    return Some((404, json!({ "error": "not_found" })));
                }
                match (parts.next(), parts.next()) {
                    (None, _) => (200, json!({ "artifact": state.artifacts[&id] })),
                    (Some("versions"), Some(hash)) => match state.bundles.get(hash) {
                        Some(bytes) => raw("application/json", bytes),
                        None => (404, json!({ "error": "not_found" })),
                    },
                    _ => (404, json!({ "error": "not_found" })),
                }
            }
            ("POST", _) if path.starts_with("/v1/pages/") && path.ends_with("/updates:push") => {
                let page = path.trim_start_matches("/v1/pages/").trim_end_matches("/updates:push").to_owned();
                let own = call.body["owner_id"] == json!(state.personal_owner(&person));
                if !(own || edits(state, &person, &page)) || state.rooms.get(&page).is_some_and(|(owner, _)| call.body["owner_id"] != json!(owner)) {
                    return Some((404, json!({ "error": "not_found" })));
                }
                let owner = call.body["owner_id"].as_str().unwrap_or_default().to_owned();
                let room = state.rooms.entry(page).or_insert_with(|| (owner, Vec::new()));
                let mut results = Vec::new();
                for update in call.body["updates"].as_array().cloned().unwrap_or_default() {
                    let seq = room.1.len() as u64 + 1;
                    room.1.push(json!({ "seq": seq, "update_id": update["update_id"], "bytes": update["bytes"], "hlc": update["hlc"], "actor": update["actor"], "person_id": person }));
                    results.push(json!({ "seq": seq }));
                }
                (200, json!({ "results": results, "head_seq": room.1.len() }))
            }
            ("GET", _) if path.starts_with("/v1/pages/") && path.ends_with("/updates") => {
                let page = path.trim_start_matches("/v1/pages/").trim_end_matches("/updates").to_owned();
                let own = state.rooms.get(&page).is_some_and(|(owner, _)| *owner == state.personal_owner(&person));
                if !(own || edits(state, &person, &page)) {
                    return Some((404, json!({ "error": "not_found" })));
                }
                let after: u64 = query.split('&').find_map(|pair| pair.strip_prefix("after=")).and_then(|n| n.parse().ok()).unwrap_or(0);
                let rows = state.rooms.get(&page).map(|(_, rows)| rows.clone()).unwrap_or_default();
                let updates: Vec<Value> = rows.iter().filter(|row| row["seq"].as_u64().unwrap_or(0) > after).cloned().collect();
                (200, json!({ "compacted": false, "head_seq": rows.len(), "has_more": false, "updates": updates }))
            }
            ("GET", _) if path.starts_with("/v1/pages/") && path.contains("/assets/") && device.is_some() => {
                let page = path.trim_start_matches("/v1/pages/").split('/').next().unwrap_or_default();
                let sha = path.rsplit('/').next().unwrap_or_default();
                let reads = state.artifacts.iter().any(|(id, artifact)| artifact["page_id"] == page && state.readers.contains(&(person.clone(), id.clone())));
                match state.images.get(sha) {
                    Some((mime, bytes)) if reads => raw(mime, bytes),
                    _ => (404, json!({ "error": "not_found" })),
                }
            }
        _ => return None,
    })
}

/// Publishing (A2), or `None` for every other route.
fn publish_route(state: &mut State, call: &Call, person: &str, path: &str) -> Option<(u16, Value)> {
    let person = person.to_owned();
    Some(match (call.method.as_str(), path) {
        // The artifact of a page, made the first time it is published.
        ("POST", _) if path.starts_with("/v1/pages/") && path.ends_with("/artifact") => {
            let page = path.trim_start_matches("/v1/pages/").trim_end_matches("/artifact").to_owned();
            let owner = state.personal_owner(&person);
            if state.rooms.get(&page).is_none_or(|(own, _)| *own != owner) {
                return Some((404, json!({ "error": "not_found" })));
            }
            let id = format!("art_{}", page.replace('-', "").chars().rev().take(24).collect::<String>());
            state.readers.insert((person, id.clone()));
            let artifact = state.artifacts.entry(id.clone()).or_insert_with(|| {
                let mut artifact = artifact_json(&id, &page, "owner", None);
                artifact["owner_id"] = json!(owner);
                artifact["visibility"] = json!("private");
                artifact
            });
            (200, json!({ "artifact": artifact.clone() }))
        }
        // Publishing (A2): store a version bundle, then move the link the
        // way the cloud does, a person's publish at once and an automatic
        // one only forward and only while it shares the latest version.
        ("PUT", _) if path.starts_with("/v1/artifacts/") && path.contains("/versions/") => {
            let mut parts = path.trim_start_matches("/v1/artifacts/").split('/');
            let (id, hash) = (parts.next().unwrap_or_default().to_owned(), parts.nth(1).unwrap_or_default().to_owned());
            if !state.readers.contains(&(person.clone(), id)) {
                return Some((404, json!({ "error": "not_found" })));
            }
            state.bundles.insert(hash.clone(), call.body.to_string().into_bytes());
            let version = json!({
                "hash": hash, "room_seq": 0, "size_bytes": 1, "og_image_hash": null, "name": null, "author_person_id": person,
                "actor": "person", "created_at": "2026-12-14T00:00:00.000Z", "is_current": false, "is_pinned": false,
            });
            (200, json!({ "created": true, "version": version }))
        }
        // Images are taken for stored already: an upload only ever goes to R2.
        ("POST", _) if path.starts_with("/v1/pages/") && path.ends_with("/assets:presign") => {
            let page = path.trim_start_matches("/v1/pages/").trim_end_matches("/assets:presign");
            if state.rooms.get(page).is_none_or(|(owner, _)| *owner != state.personal_owner(&person)) {
                return Some((404, json!({ "error": "not_found" })));
            }
            (200, json!({ "status": "exists" }))
        }
        ("POST", _) if path.starts_with("/v1/artifacts/") && path.ends_with("/current") => {
            let id = path.trim_start_matches("/v1/artifacts/").trim_end_matches("/current").to_owned();
            if !state.readers.contains(&(person.clone(), id.clone())) {
                return Some((404, json!({ "error": "not_found" })));
            }
            let Some(artifact) = state.artifacts.get_mut(&id) else { return Some((404, json!({ "error": "not_found" }))) };
            let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let status = if call.body["mode"] == "auto" {
                let base = call.body["base_room_seq"].as_u64().unwrap_or_default();
                let moves = artifact["share_latest"] == true && artifact["pinned_version"].is_null() && base > artifact["current_version_room_seq"].as_u64().unwrap_or_default();
                if moves {
                    artifact["current_version_room_seq"] = json!(base);
                }
                if moves { "published" } else { "skipped_stale" }
            } else {
                "published"
            };
            if status == "published" {
                artifact["current_version"] = call.body["hash"].clone();
                artifact["last_published_at"] = json!(now);
            }
            (200, json!({ "status": status, "artifact": artifact.clone() }))
        }
        _ => return None,
    })
}

/// Whether an artifact on the page gives the person `editor` or `owner`.
fn edits(state: &State, person: &str, page: &str) -> bool {
    state.artifacts.iter().any(|(id, artifact)| {
        artifact["page_id"] == page && matches!(artifact["viewer_role"].as_str(), Some("editor" | "owner")) && state.readers.contains(&(person.to_owned(), id.clone()))
    })
}

fn raw(mime: &str, bytes: &[u8]) -> (u16, Value) {
    (200, json!({ "__raw": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes), "__mime": mime }))
}

/// `/p/<token>/pointer`, `/p/<token>/bundle/<hash>.json` and `/p/<token>/assets/<sha256>`: only the
/// current version and its images, as `bridge-pages` serves them.
fn pages_route(state: &mut State, rest: &str) -> (u16, Value) {
    if let Some(token) = rest.strip_suffix("/pointer") {
        let artifact = state.public_tokens.get(token).and_then(|id| state.artifacts.get(id));
        return artifact.map_or((404, json!({ "error": "not_found" })), |artifact| (200, json!({ "artifact_id": null, "mode": "public", "current_version": artifact["current_version"] })));
    }
    let mut parts = rest.split('/');
    let (Some(token), Some(kind), Some(file), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else { return (404, json!({ "error": "not_found" })) };
    let Some(artifact) = state.public_tokens.get(token).and_then(|id| state.artifacts.get(id)) else { return (404, json!({ "error": "not_found" })) };
    let current = artifact["current_version"].as_str().unwrap_or_default().to_owned();
    match kind {
        "bundle" if file == format!("{current}.json") => raw("application/json", &state.bundles[&current]),
        "bundle" => (302, json!({})),
        "assets" => match state.images.get(file) {
            Some((mime, bytes)) => raw(mime, bytes),
            None => (404, json!({ "error": "not_found" })),
        },
        _ => (404, json!({ "error": "not_found" })),
    }
}

/// A shared page as Bridge Cloud answers it, in its keys.
pub fn artifact_json(id: &str, page_id: &str, role: &str, version: Option<&str>) -> Value {
    let mut artifact = shared_artifact(id);
    artifact["page_id"] = json!(page_id);
    artifact["viewer_role"] = json!(role);
    artifact["current_version"] = json!(version);
    artifact
}

fn shared_artifact(id: &str) -> Value {
    json!({
        "id": id, "page_id": "01938a3c-0000-7000-8000-000000000001", "owner_id": "own_someone", "owner_kind": "person",
        "org_id": null, "title": "Shared plan", "summary": "", "visibility": "shared", "grants": [], "pending_invites": [],
        "access_requests": [], "sharing_policy": null, "inherited_role": null, "public_link_role": null,
        "links": { "web_url": format!("https://pages.test/a/{id}"), "app_url": format!("bridge://a/{id}"), "public_url": null, "embed_url": null },
        "current_version": null, "current_version_room_seq": 0, "pinned_version": null, "share_latest": false,
        "allow_viewer_history": false, "allow_viewer_shared_storage": false, "grant_epoch": 1, "takedown": null,
        "last_published_at": null, "created_at": "2026-12-12T00:00:00.000Z", "updated_at": "2026-12-12T00:00:00.000Z",
        "viewer_role": "viewer",
    })
}

fn device_json(id: &str, device: &FakeDevice) -> Value {
    json!({
        "id": id,
        "name": device.name,
        "platform": device.platform,
        "last_seen_at": device.last_seen_at,
        "revoked_at": device.revoked.then_some("2026-11-29T00:00:00.000Z"),
    })
}

fn owner_route(state: &mut State, call: &Call, person: &str, device: &Option<(String, bool)>, path: &str, query: &str) -> (u16, Value) {
    let Some(rest) = path.strip_prefix("/v1/owners/") else { return (404, json!({ "error": "not_found" })) };
    let (owner, action) = rest.split_once('/').unwrap_or((rest, ""));
    let personal = state.personal_owner(person);
    let shared = state.team_owners.iter().chain(&state.org_owners).any(|shared| shared == owner);
    if (owner != personal && !shared) || state.gone_owners.contains(owner) {
        return (404, json!({ "error": "not_found" }));
    }
    if device.is_none() {
        return (403, json!({ "error": "device_not_registered" }));
    }
    match (call.method.as_str(), action) {
        ("DELETE", "") if owner != personal => (403, json!({ "error": "not_personal" })),
        ("DELETE", "") if state.fail_owner_delete => (500, json!({ "error": "internal" })),
        ("DELETE", "") => {
            // Records first, then the owner; the next `/v1/me` makes a new one.
            state.records.remove(owner);
            state.seq.remove(owner);
            *state.deleted_owners.entry(person.to_owned()).or_default() += 1;
            (200, json!({ "deleted": true, "owner_id": owner }))
        }
        ("POST", "records:push") => push(state, owner, call),
        ("POST", "leave") => leave_owner(state, owner, &personal),
        ("POST", "records:share") => share_record(state, owner, &personal, person, call),
        ("GET", "records") => {
            let param = |name: &str| {
                query.split('&').find_map(|pair| pair.strip_prefix(&format!("{name}="))).and_then(|value| value.parse::<u64>().ok())
            };
            let after = param("after").unwrap_or(0);
            let limit = usize::try_from(param("limit").unwrap_or(500)).unwrap();
            let mut all: Vec<(&(String, String), &Rec)> =
                state.records.get(owner).map(|records| records.iter().filter(|(_, rec)| rec.seq > after).collect()).unwrap_or_default();
            all.sort_by_key(|(_, rec)| rec.seq);
            let has_more = all.len() > limit;
            let page: Vec<Value> = all
                .iter()
                .take(limit)
                .map(|((collection, id), rec)| {
                    json!({
                        "collection": collection, "id": id, "scope_key": rec.scope_key, "schema_version": rec.schema_version,
                        "payload": if rec.deleted { Value::Null } else { rec.payload.clone() },
                        "rev": rec.rev, "seq": rec.seq, "deleted": rec.deleted,
                        "locked": state.locked.contains(&(owner.to_owned(), id.clone())),
                        "updated_at": format!("2026-12-01T00:00:{:02}.000Z", rec.seq % 60),
                    })
                })
                .collect();
            let next_after = page.last().and_then(|rec| rec["seq"].as_u64()).unwrap_or(after);
            (200, json!({ "records": page, "next_after": next_after, "has_more": has_more }))
        }
        _ => (404, json!({ "error": "not_found" })),
    }
}

fn push(state: &mut State, owner: &str, call: &Call) -> (u16, Value) {
    if state.push_not_found {
        return (404, json!({ "error": "not_found" }));
    }
    if call.body["device_id"].as_str() != call.device.as_deref() {
        return (400, json!({ "error": "bad_request" }));
    }
    let changes = call.body["changes"].as_array().cloned().unwrap_or_default();
    let mut results = Vec::new();
    for change in changes {
        let collection = change["collection"].as_str().unwrap_or_default().to_owned();
        let id = change["id"].as_str().unwrap_or_default().to_owned();
        let marked = state.refuse_marker.as_ref().is_some_and(|marker| change["payload"].to_string().contains(marker.as_str()));
        if state.refuse_ids.contains(&id) || marked {
            let reason = state.refuse_reason.as_deref().unwrap_or("payload_too_large");
            results.push(json!({ "status": "refused", "collection": collection, "id": id, "reason": reason }));
            continue;
        }
        // As the cloud does: a team or organization workflow never carries
        // anyone's "always allow" grants.
        let shared_owner = state.team_owners.iter().chain(&state.org_owners).any(|shared| shared == owner);
        let grants = ["always_allow", "alwaysAllow"]
            .iter()
            .any(|key| change["payload"].get(*key).is_some_and(|value| !value.is_null() && value != &json!([])));
        if shared_owner && collection == "workflow" && grants {
            results.push(json!({ "status": "refused", "collection": collection, "id": id, "reason": "workflow_grants_not_shared" }));
            continue;
        }
        let base_rev = change["base_rev"].as_u64().unwrap_or(0);
        let key = (collection.clone(), id.clone());
        let current = state.records.get(owner).and_then(|records| records.get(&key)).map_or(0, |rec| rec.rev);
        if base_rev != current {
            results.push(json!({ "status": "stale", "collection": collection, "id": id, "rev": current }));
            continue;
        }
        let seq = {
            let counter = state.seq.entry(owner.to_owned()).or_default();
            *counter += 1;
            *counter
        };
        let deleted = change["deleted"].as_bool().unwrap_or(false);
        let rec = Rec {
            rev: current + 1,
            seq,
            payload: if deleted { Value::Null } else { change["payload"].clone() },
            deleted,
            scope_key: change["scope_key"].as_str().unwrap_or("account").to_owned(),
            schema_version: change["schema_version"].as_u64().unwrap_or(1),
        };
        state.records.entry(owner.to_owned()).or_default().insert(key, rec.clone());
        results.push(json!({ "status": "applied", "collection": collection, "id": id, "rev": rec.rev, "seq": seq }));
    }
    if state.lose_push_acks {
        return (500, json!({ "error": "internal" }));
    }
    (200, json!({ "results": results }))
}

fn leave_owner(state: &mut State, owner: &str, personal: &str) -> (u16, Value) {
    if owner == personal {
        return (403, json!({ "error": "not_leavable" }));
    }
    if state.sole_org_owners.contains(owner) {
        return (409, json!({ "error": "last_org_owner" }));
    }
    if state.org_owners.iter().any(|id| id == owner) {
        state.org_owners.retain(|id| id != owner);
        state.team_owners.clear();
    } else {
        state.team_owners.retain(|id| id != owner);
    }
    (200, json!({ "left": true, "owner_id": owner }))
}

fn share_record(state: &mut State, owner: &str, personal: &str, person: &str, call: &Call) -> (u16, Value) {
    if !state.team_owners.iter().any(|id| id == owner) {
        return (403, json!({ "error": "not_a_team" }));
    }
    if state.approval_required_teams.contains(owner) {
        return (403, json!({ "error": "approval_required" }));
    }
    let Some(collection) = call.body["collection"].as_str() else {
        return (400, json!({ "error": "bad_request" }));
    };
    let Some(record_id) = call.body["record_id"].as_str() else {
        return (400, json!({ "error": "bad_request" }));
    };
    let source_owner = call.body["source_owner_id"].as_str().unwrap_or(personal).to_owned();
    let Some(source) = state
        .records
        .get(&source_owner)
        .and_then(|recs| recs.get(&(collection.to_owned(), record_id.to_owned())))
        .filter(|rec| !rec.deleted)
        .cloned()
    else {
        return (404, json!({ "error": "not_found" }));
    };
    let new_id = format!("shared_{record_id}");
    let mut payload = source.payload;
    if let Some(obj) = payload.as_object_mut() {
        // As the cloud does: a shared workflow never carries the sharer's
        // "always allow" grants.
        if collection == "workflow" {
            obj.remove("always_allow");
            obj.remove("alwaysAllow");
        }
        obj.insert("shared_from".into(), json!({ "owner_id": source_owner, "record_id": record_id, "person_id": person }));
    }
    let seq = {
        let counter = state.seq.entry(owner.to_owned()).or_default();
        *counter += 1;
        *counter
    };
    let copied = Rec { rev: 1, seq, payload, deleted: false, scope_key: source.scope_key.clone(), schema_version: source.schema_version };
    state.records.entry(owner.to_owned()).or_default().insert((collection.to_owned(), new_id.clone()), copied);
    (
        201,
        json!({
            "record": {
                "owner_id": owner,
                "collection": collection,
                "id": new_id,
                "scope_key": source.scope_key,
                "rev": 1,
                "seq": seq,
            }
        }),
    )
}
