use super::*;

const ORG: &str = "org_0123456789abcdef0123456789abcdef";
const TEAM: &str = "own_0123456789abcdef0123456789abcdef";

type Sent = (Method, String, Option<Value>, Vec<(String, String)>);

/// Bridge Cloud as a map of answers, recording every call.
#[derive(Default)]
struct Fake {
    answers: HashMap<(Method, String), (u16, Value)>,
    calls: Vec<Sent>,
}

impl Fake {
    fn with(mut self, method: Method, path: &str, status: u16, body: Value) -> Self {
        self.answers.insert((method, format!("/v1/organizations/{ORG}{path}")), (status, body));
        self
    }

    fn writes(&self) -> Vec<&Sent> {
        self.calls.iter().filter(|(method, ..)| *method != Method::GET).collect()
    }
}

impl OrgCloud for Fake {
    fn call(&mut self, method: Method, path: &str, body: Option<&Value>, headers: &[(&str, &str)]) -> Result<(u16, Value), String> {
        self.calls.push((method.clone(), path.to_owned(), body.cloned(), headers.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect()));
        Ok(self.answers.get(&(method, path.to_owned())).cloned().unwrap_or((404, json!({"error": "not_found"}))))
    }
}

fn org() -> OrgRef {
    OrgRef { org_id: ORG.into(), name: "Acme".into(), role: "org_admin".into() }
}

fn propose_on(cloud: &mut Fake, session: &str, tool: &str, args: Value) -> (u16, Value) {
    match plan(cloud, ORG, tool, &args) {
        Ok(plan) => offer_plan(&Caller { session_id: session, harness: "claude" }, &org(), tool, plan, Utc::now()),
        Err((status, message)) => (status, json!({"error": message})),
    }
}

fn decide_on(cloud: &mut Fake, id: &str, approve: bool, now: DateTime<Utc>, open: bool) -> Result<wire::OrgChange, crate::BridgeError> {
    decide_with(id, approve, now, |_| open, |send| send(cloud))
}

fn policy(level: i64) -> Fake {
    Fake::default()
        .with(Method::GET, "/policy", 200, json!({"policy": {"telemetry_level": level, "artifacts": "on"}}))
        .with(Method::PATCH, "/policy", 200, json!({"policy": {}}))
}

fn id_of(answer: &Value) -> String {
    answer["approvalId"].as_str().unwrap().to_owned()
}

#[test]
fn a_write_tool_only_proposes_and_shows_before_and_after() {
    let mut cloud = policy(2);
    let (status, answer) = propose_on(&mut cloud, "chat-propose", "policy_change", json!({"changes": {"telemetry_level": 1, "artifacts": "on"}}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["status"], "needs_approval");
    assert!(id_of(&answer).starts_with(ID_PREFIX));
    assert!(cloud.writes().is_empty(), "proposing sends nothing");
    let change = get_change(&id_of(&answer)).unwrap();
    assert_eq!(change.status, "pending");
    assert_eq!(change.org_name, "Acme");
    // A setting already at its value is left out.
    assert_eq!(change.rows, vec![row("telemetry level", "2", "1")]);
}

#[test]
fn approve_sends_the_stored_request_once_stamped_with_the_chat() {
    let mut cloud = policy(2);
    let (_, answer) = propose_on(&mut cloud, "chat-approve", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let id = id_of(&answer);
    let decided = decide_on(&mut cloud, &id, true, Utc::now(), true).unwrap();
    assert_eq!(decided.status, "approved", "{:?}", decided.error);
    let writes = cloud.writes();
    assert_eq!(writes.len(), 1);
    let (method, path, body, headers) = writes[0];
    assert_eq!((method, path.as_str()), (&Method::PATCH, format!("/v1/organizations/{ORG}/policy").as_str()));
    assert_eq!(body, &Some(json!({"telemetry_level": 1})));
    assert!(headers.contains(&("x-bridge-via".into(), "bridge-org".into())));
    assert!(headers.contains(&("x-bridge-chat".into(), "chat-approve".into())));
    let again = decide_on(&mut cloud, &id, true, Utc::now(), true).unwrap_err();
    assert!(again.to_string().contains("already approved"), "{again}");
    assert_eq!(cloud.writes().len(), 1, "a second click sends nothing");
}

#[test]
fn a_value_that_moved_since_the_card_is_never_sent() {
    let mut cloud = policy(2);
    let (_, answer) = propose_on(&mut cloud, "chat-moved", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let mut moved = policy(3);
    let decided = decide_on(&mut moved, &id_of(&answer), true, Utc::now(), true).unwrap();
    assert_eq!(decided.status, "moved");
    assert!(decided.error.unwrap().contains("Nothing was sent"));
    assert!(moved.writes().is_empty());
}

#[test]
fn declined_expired_and_ended_chats_send_nothing() {
    let mut cloud = policy(2);
    let (_, declined) = propose_on(&mut cloud, "chat-settled", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    assert_eq!(decide_on(&mut cloud, &id_of(&declined), false, Utc::now(), true).unwrap().status, "declined");

    let (_, late) = propose_on(&mut cloud, "chat-settled", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let error = decide_on(&mut cloud, &id_of(&late), true, Utc::now() + Duration::minutes(PENDING_MINUTES + 1), true).unwrap_err();
    assert!(error.to_string().contains("expired"), "{error}");

    let (_, ended) = propose_on(&mut cloud, "chat-settled", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let decided = decide_on(&mut cloud, &id_of(&ended), true, Utc::now(), false).unwrap();
    assert_eq!(decided.status, "expired");
    assert!(decided.error.unwrap().contains("ended"));
    assert!(cloud.writes().is_empty());
}

#[test]
fn a_cloud_refusal_fails_the_change_with_its_reason() {
    let mut cloud = policy(2).with(Method::PATCH, "/policy", 403, json!({"error": "role_required"}));
    let (_, answer) = propose_on(&mut cloud, "chat-refused", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let decided = decide_on(&mut cloud, &id_of(&answer), true, Utc::now(), true).unwrap();
    assert_eq!(decided.status, "failed");
    assert!(decided.error.unwrap().contains("may not make that change"));
}

#[test]
fn no_argument_skips_the_card() {
    let mut cloud = policy(2);
    for args in [
        json!({"changes": {"telemetry_level": 1}, "approved": true}),
        json!({"changes": {"telemetry_level": 1}, "force": true}),
        json!({"changes": {}}),
        json!({"changes": {"no_such_setting": 1}}),
        json!({"changes": {"telemetry_level": 2}}),
    ] {
        let (status, answer) = propose_on(&mut cloud, "chat-strict", "policy_change", args.clone());
        assert!(status >= 400, "{args} -> {answer}");
    }
    assert!(cloud.writes().is_empty());
}

#[test]
fn each_tool_builds_the_console_request() {
    let teams = json!({"teams": [{"id": TEAM, "name": "Platform"}]});
    let mut cloud = Fake::default()
        .with(Method::GET, "/teams", 200, teams)
        .with(Method::GET, "/people", 200, json!({"people": [{"person_id": "user_bo", "email": "bo@example.org", "teams": []}]}))
        .with(Method::GET, "/invitations", 200, json!({"invitations": [{"email": "cy@example.org"}]}))
        .with(Method::GET, "/budgets", 200, json!({"budgets": [{"target_kind": "org", "target_id": ORG, "month_microusd": 5_000_000, "archived_at": null}]}))
        .with(Method::GET, "/decisions?status=open", 200, json!({"decisions": [{"decision_id": "dec_1", "status": "pending", "kind": "add", "harness": "claude", "person_id": "user_bo", "monthly_microusd": 20_000_000}]}));
    let session = "chat-tools";

    let (status, answer) = propose_on(&mut cloud, session, "team_create", json!({"name": "Payments", "parent": "Platform"}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["title"], "Create the team Payments");
    assert_eq!(propose_on(&mut cloud, session, "team_create", json!({"name": "platform"})).0, 409, "a team of that name exists");

    let (status, answer) = propose_on(&mut cloud, session, "team_member_add", json!({"team": "Platform", "person": "user_bo", "role": "team_admin"}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(propose_on(&mut cloud, session, "team_member_add", json!({"team": "Platform", "person": "user_zed"})).0, 400, "not in the organization");

    let (status, answer) = propose_on(&mut cloud, session, "member_invite", json!({"email": "Dee@Example.org"}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(propose_on(&mut cloud, session, "member_invite", json!({"email": "cy@example.org"})).0, 409, "already invited");
    assert_eq!(propose_on(&mut cloud, session, "member_invite", json!({"email": "bo@example.org"})).0, 409, "already a member");

    let (status, answer) = propose_on(&mut cloud, session, "budget_create", json!({"target_kind": "team", "target": "Platform", "month_usd": 250}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(propose_on(&mut cloud, session, "budget_create", json!({"target_kind": "org", "month_usd": 10})).0, 409, "the organization has one");

    let (status, answer) = propose_on(&mut cloud, session, "decision_approve", json!({"decision_id": "dec_9"}));
    assert_eq!(status, 404, "{answer}");
    assert_eq!(propose_on(&mut cloud, session, "decision_approve", json!({"decision_id": "dec_1"})).0, 200);
    // The per-chat cap: five waiting already.
    assert_eq!(propose_on(&mut cloud, session, "member_invite", json!({"email": "eve@example.org"})).0, 429);
    assert!(cloud.writes().is_empty(), "nothing was sent");

    let budget = lock().values().find(|entry| entry.session_id == session && entry.tool == "budget_create").cloned().unwrap();
    assert_eq!(budget.path, format!("/v1/organizations/{ORG}/budgets"));
    assert_eq!(budget.body, json!({"target_kind": "team", "target_id": TEAM, "month_microusd": 250_000_000}));
    let invite = lock().values().find(|entry| entry.session_id == session && entry.tool == "member_invite").cloned().unwrap();
    assert_eq!(invite.body, json!({"email": "dee@example.org", "role": "member"}));
    let member = lock().values().find(|entry| entry.session_id == session && entry.tool == "team_member_add").cloned().unwrap();
    assert_eq!(member.path, format!("/v1/organizations/{ORG}/teams/{TEAM}/members"));
}

#[test]
fn a_decision_approval_goes_to_its_route() {
    let mut cloud = Fake::default()
        .with(Method::GET, "/decisions?status=open", 200, json!({"decisions": [{"decision_id": "dec_1", "status": "pending", "kind": "add"}]}))
        .with(Method::POST, "/decisions/dec_1:approve", 200, json!({}));
    let (status, answer) = propose_on(&mut cloud, "chat-decision", "decision_approve", json!({"decision_id": "dec_1", "comment": "ok"}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(decide_on(&mut cloud, &id_of(&answer), true, Utc::now(), true).unwrap().status, "approved");
    assert_eq!(cloud.writes()[0].2, Some(json!({"comment": "ok"})));
}

#[test]
fn excluded_routes_are_never_tools() {
    let names: Vec<String> = definitions().iter().map(|definition| definition["name"].as_str().unwrap().to_owned()).collect();
    assert_eq!(names, WRITE_TOOLS.to_vec());
    for definition in definitions() {
        assert_eq!(definition["annotations"]["readOnlyHint"], false);
        assert_eq!(definition["inputSchema"]["additionalProperties"], false);
        assert!(definition["description"].as_str().unwrap().contains("press Approve"));
    }
    for banned in ["erase", "remove_records", "admin_portal", "rename", "delete", "import"] {
        assert!(!names.iter().any(|name| name.contains(banned)), "{banned}");
    }
    assert!(TEAM_ADMIN_TOOLS.iter().all(|tool| WRITE_TOOLS.contains(tool)));
}

#[test]
fn the_sidecar_lets_every_write_tool_through_to_its_card() {
    let source = include_str!("../../../sidecar/claude-agent/options.mjs");
    let start = source.find("export const BRIDGE_ORG_REVIEWED_TOOLS = [").expect("BRIDGE_ORG_REVIEWED_TOOLS in sidecar");
    let body = &source[start..];
    let body = &body[body.find('[').unwrap() + 1..body.find(']').unwrap()];
    let listed: Vec<&str> = body.split(',').map(|item| item.trim().trim_matches('"')).filter(|name| !name.is_empty()).filter_map(|name| name.strip_prefix("mcp__bridge-org__")).collect();
    let mut expected = vec![crate::playbooks::PROPOSE_TOOL];
    expected.extend(WRITE_TOOLS);
    assert_eq!(listed, expected);
}
