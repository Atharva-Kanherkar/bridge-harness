use super::*;

const ORG: &str = "org_0123456789abcdef0123456789abcdef";
const TEAM: &str = "own_0123456789abcdef0123456789abcdef";
const TEAM_2: &str = "own_fedcba9876543210fedcba9876543210";
const ORG_OWNER: &str = "own_33333333333333333333333333333333";
const ALICE: &str = "user_alice";
const BOB: &str = "user_bob";

type Sent = (Method, String, Option<Value>, Vec<(String, String)>);

/// Bridge Cloud as a map of answers, recording every call.
struct Fake {
    person_id: String,
    answers: HashMap<(Method, String), (u16, Value)>,
    calls: Vec<Sent>,
}

impl Default for Fake {
    fn default() -> Self {
        Self { person_id: ALICE.into(), answers: HashMap::new(), calls: Vec::new() }
    }
}

impl Fake {
    fn as_person(mut self, person_id: &str) -> Self {
        self.person_id = person_id.to_owned();
        self
    }

    fn with(mut self, method: Method, path: &str, status: u16, body: Value) -> Self {
        self.answers.insert((method, format!("/v1/organizations/{ORG}{path}")), (status, body));
        self
    }

    /// The organization's member list, which every member may read.
    fn with_org_members(self) -> Self {
        self.with_path(Method::GET, &format!("/v1/owners/{ORG_OWNER}/members"), 200, json!({"members": [{"person_id": "user_bo", "name": "Bo Lee", "email": "bo@example.org", "role": "member"}]}))
    }

    fn with_path(mut self, method: Method, path: &str, status: u16, body: Value) -> Self {
        self.answers.insert((method, path.to_owned()), (status, body));
        self
    }

    fn writes(&self) -> Vec<&Sent> {
        self.calls.iter().filter(|(method, ..)| *method != Method::GET).collect()
    }
}

impl OrgCloud for Fake {
    fn person_id(&self) -> String {
        self.person_id.clone()
    }

    fn call(&mut self, method: Method, path: &str, body: Option<&Value>, headers: &[(&str, &str)]) -> Result<(u16, Value), String> {
        self.calls.push((method.clone(), path.to_owned(), body.cloned(), headers.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect()));
        Ok(self.answers.get(&(method, path.to_owned())).cloned().unwrap_or((404, json!({"error": "not_found"}))))
    }
}

fn org() -> OrgRef {
    OrgRef { org_id: ORG.into(), name: "Acme".into(), role: "org_admin".into() }
}

fn admin_scope() -> OrgScope {
    OrgScope { org_role: "org_admin".into(), org_owner_id: Some(ORG_OWNER.into()), admin_teams: HashSet::new() }
}

fn propose_with_scope(store: &PendingStore, cloud: &mut Fake, scope: &OrgScope, session: &str, tool: &str, args: Value) -> (u16, Value) {
    let person_id = cloud.person_id();
    match plan(cloud, ORG, scope, tool, &args) {
        Ok(planned) => offer_plan(
            store,
            &OfferMeta {
                caller: &Caller { session_id: session, harness: "claude" },
                person_id: &person_id,
                org: &org(),
                tool,
                now: Utc::now(),
            },
            planned,
        ),
        Err((status, message)) => (status, json!({"error": message})),
    }
}

fn propose_in(store: &PendingStore, cloud: &mut Fake, session: &str, tool: &str, args: Value) -> (u16, Value) {
    propose_with_scope(store, cloud, &admin_scope(), session, tool, args)
}

fn get_in(store: &PendingStore, person_id: Option<&str>, id: &str) -> Result<wire::OrgChange, crate::BridgeError> {
    store.get(id, Context { person_id, now: Utc::now() })
}

fn decide_in(
    store: &PendingStore,
    cloud: &mut Fake,
    person_id: Option<&str>,
    id: &str,
    approve: bool,
    now: DateTime<Utc>,
    open: bool,
) -> Result<wire::OrgChange, crate::BridgeError> {
    store.decide(id, approve, Context { person_id, now }, |_| open, |send| send(cloud))
}

fn policy(level: i64) -> Fake {
    Fake::default()
        .with(Method::GET, "/policy", 200, json!({"policy": {"telemetry_level": level, "artifacts": "on"}}))
        .with(Method::PATCH, "/policy", 200, json!({"policy": {}}))
}

fn id_of(answer: &Value) -> String {
    answer["approvalId"].as_str().unwrap().to_owned()
}

fn change_decision(plan: &str, plan_label: Option<&str>, price: i64, seat_plan: &str, seat_label: Option<&str>) -> Value {
    json!({
        "decision_id": "dec_1",
        "status": "pending",
        "kind": "change",
        "harness": "claude",
        "person_id": "user_bo",
        "plan": plan,
        "plan_label": plan_label,
        "monthly_microusd": price,
        "seat": {
            "seat_id": "seat_1",
            "plan": seat_plan,
            "plan_label": seat_label,
            "monthly_microusd": 20_000_000,
            "billing_source": "company_card",
            "ended_on": null
        }
    })
}

#[test]
fn a_write_tool_only_proposes_and_shows_before_and_after() {
    let store = PendingStore::default();
    let mut cloud = policy(2);
    let (status, answer) = propose_in(&store, &mut cloud, "chat-propose", "policy_change", json!({"changes": {"telemetry_level": 1, "artifacts": "on"}}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["status"], "needs_approval");
    assert!(id_of(&answer).starts_with(ID_PREFIX));
    assert!(cloud.writes().is_empty(), "proposing sends nothing");
    let change = get_in(&store, Some(ALICE), &id_of(&answer)).unwrap();
    assert_eq!(change.status, "pending");
    assert_eq!(change.org_name, "Acme");
    // A setting already at its value is left out.
    assert_eq!(change.rows, vec![row("telemetry level", "Activity (level 2)", "Usage (level 1)")]);
}

#[test]
fn approve_sends_the_stored_request_once_stamped_with_the_chat() {
    let store = PendingStore::default();
    let mut cloud = policy(2);
    let (_, answer) = propose_in(&store, &mut cloud, "chat-approve", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let id = id_of(&answer);
    let decided = decide_in(&store, &mut cloud, Some(ALICE), &id, true, Utc::now(), true).unwrap();
    assert_eq!(decided.status, "approved", "{:?}", decided.error);
    let writes = cloud.writes();
    assert_eq!(writes.len(), 1);
    let (method, path, body, headers) = writes[0];
    assert_eq!((method, path.as_str()), (&Method::PATCH, format!("/v1/organizations/{ORG}/policy").as_str()));
    assert_eq!(body, &Some(json!({"telemetry_level": 1})));
    assert!(headers.contains(&("x-bridge-via".into(), "bridge-org".into())));
    assert!(headers.contains(&("x-bridge-chat".into(), "chat-approve".into())));
    assert!(headers.contains(&("x-bridge-if-policy".into(), json!({"telemetry_level": 2}).to_string())));
    let again = decide_in(&store, &mut cloud, Some(ALICE), &id, true, Utc::now(), true).unwrap_err();
    assert!(again.to_string().contains("already approved"), "{again}");
    assert_eq!(cloud.writes().len(), 1, "a second click sends nothing");
}

#[test]
fn a_value_that_moved_since_the_card_is_never_sent() {
    let store = PendingStore::default();
    let mut cloud = policy(2);
    let (_, answer) = propose_in(&store, &mut cloud, "chat-moved", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let mut moved = policy(3);
    let decided = decide_in(&store, &mut moved, Some(ALICE), &id_of(&answer), true, Utc::now(), true).unwrap();
    assert_eq!(decided.status, "moved");
    assert!(decided.error.unwrap().contains("Nothing was sent"));
    assert!(moved.writes().is_empty());

    // A race after the re-read GET is rejected by Cloud's precondition and also surfaces as moved.
    let (_, raced) = propose_in(&store, &mut cloud, "chat-raced", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let mut cloud_raced = policy(2).with(Method::PATCH, "/policy", 409, json!({"error": "policy_moved"}));
    let decided = decide_in(&store, &mut cloud_raced, Some(ALICE), &id_of(&raced), true, Utc::now(), true).unwrap();
    assert_eq!(decided.status, "moved");
    assert!(decided.error.unwrap().contains("Nothing was sent"));
}

#[test]
fn declined_expired_and_ended_chats_send_nothing() {
    let store = PendingStore::default();
    let mut cloud = policy(2);
    let (_, declined) = propose_in(&store, &mut cloud, "chat-settled", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    assert_eq!(decide_in(&store, &mut cloud, Some(ALICE), &id_of(&declined), false, Utc::now(), true).unwrap().status, "declined");

    let (_, late) = propose_in(&store, &mut cloud, "chat-settled", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let error = decide_in(&store, &mut cloud, Some(ALICE), &id_of(&late), true, Utc::now() + Duration::minutes(PENDING_MINUTES + 1), true).unwrap_err();
    assert!(error.to_string().contains("expired"), "{error}");

    let (_, ended) = propose_in(&store, &mut cloud, "chat-settled", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let decided = decide_in(&store, &mut cloud, Some(ALICE), &id_of(&ended), true, Utc::now(), false).unwrap();
    assert_eq!(decided.status, "expired");
    assert!(decided.error.unwrap().contains("ended"));
    assert!(cloud.writes().is_empty());
}

#[test]
fn a_cloud_refusal_fails_the_change_with_its_reason() {
    let store = PendingStore::default();
    let mut cloud = policy(2).with(Method::PATCH, "/policy", 403, json!({"error": "role_required"}));
    let (_, answer) = propose_in(&store, &mut cloud, "chat-refused", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let decided = decide_in(&store, &mut cloud, Some(ALICE), &id_of(&answer), true, Utc::now(), true).unwrap();
    assert_eq!(decided.status, "failed");
    assert!(decided.error.unwrap().contains("may not make that change"));
}

#[test]
fn no_argument_skips_the_card() {
    let store = PendingStore::default();
    let mut cloud = policy(2);
    for args in [
        json!({"changes": {"telemetry_level": 1}, "approved": true}),
        json!({"changes": {"telemetry_level": 1}, "force": true}),
        json!({"changes": {}}),
        json!({"changes": {"no_such_setting": 1}}),
        json!({"changes": {"telemetry_level": 2}}),
    ] {
        let (status, answer) = propose_in(&store, &mut cloud, "chat-strict", "policy_change", args.clone());
        assert!(status >= 400, "{args} -> {answer}");
    }
    assert!(cloud.writes().is_empty());
}

#[test]
fn proposals_are_bound_to_the_person_and_cleared_on_sign_out() {
    let store = PendingStore::default();
    let mut alice = policy(2).as_person(ALICE);
    let (_, answer) = propose_in(&store, &mut alice, "chat-account", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let id = id_of(&answer);

    // Bob is another admin of the same org: cannot read or submit Alice's proposal.
    assert!(get_in(&store, Some(BOB), &id).is_err());
    assert!(get_in(&store, None, &id).is_err());
    let mut bob = policy(2).as_person(BOB);
    assert!(decide_in(&store, &mut bob, Some(BOB), &id, true, Utc::now(), true).is_err());
    assert!(bob.writes().is_empty());

    // Even if a session flips to Bob right before the cloud call, send refuses and writes nothing.
    let flipped = decide_in(&store, &mut bob, Some(ALICE), &id, true, Utc::now(), true).unwrap();
    assert_eq!(flipped.status, "failed");
    assert!(bob.writes().is_empty());

    // Sign-out invalidates Alice's pending proposal even if Alice signs back in.
    let (_, second) = propose_in(&store, &mut alice, "chat-account", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let second_id = id_of(&second);
    store.clear_on_sign_out();
    assert!(get_in(&store, Some(ALICE), &second_id).is_err());
    assert!(decide_in(&store, &mut alice, Some(ALICE), &second_id, true, Utc::now(), true).is_err());
    assert!(alice.writes().is_empty());
}

#[test]
fn each_tool_builds_the_console_request() {
    let store = PendingStore::default();
    let teams = json!({"teams": [{"id": TEAM, "name": "Platform"}]});
    let mut cloud = Fake::default()
        .with(Method::GET, "/teams", 200, teams)
        .with_path(Method::GET, &format!("/v1/owners/{TEAM}/members"), 200, json!({"members": []}))
        .with_org_members()
        .with(Method::GET, "/people", 200, json!({"people": [{"person_id": "user_bo", "email": "bo@example.org", "teams": []}]}))
        .with(Method::GET, "/invitations", 200, json!({"invitations": [{"email": "cy@example.org"}]}))
        .with(
            Method::GET,
            "/budgets",
            200,
            json!({
                "may_create": {"org": true, "team": true, "person": true},
                "choices": {"teams": [{"id": TEAM, "name": "Platform"}], "people": [{"person_id": "user_bo"}]},
                "budgets": [{"target_kind": "org", "target_id": ORG, "month_microusd": 5_000_000, "archived_at": null}]
            }),
        )
        .with(
            Method::GET,
            "/decisions?status=open",
            200,
            json!({"decisions": [change_decision("max5x", None, 100_000_000, "pro", None)]}),
        );
    let session = "chat-tools";

    let (status, answer) = propose_in(&store, &mut cloud, session, "team_create", json!({"name": "Payments", "parent": "Platform"}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["title"], "Create the team Payments");
    assert_eq!(propose_in(&store, &mut cloud, session, "team_create", json!({"name": "platform"})).0, 409, "a team of that name exists");

    let (status, answer) = propose_in(&store, &mut cloud, session, "team_member_add", json!({"team": "Platform", "person": "user_bo", "role": "team_admin"}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(propose_in(&store, &mut cloud, session, "team_member_add", json!({"team": "Platform", "person": "user_zed"})).0, 400, "not in the organization");

    let (status, answer) = propose_in(&store, &mut cloud, session, "member_invite", json!({"email": "Dee@Example.org"}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(propose_in(&store, &mut cloud, session, "member_invite", json!({"email": "cy@example.org"})).0, 409, "already invited");
    assert_eq!(propose_in(&store, &mut cloud, session, "member_invite", json!({"email": "bo@example.org"})).0, 409, "already a member");

    let (status, answer) = propose_in(&store, &mut cloud, session, "budget_create", json!({"target_kind": "team", "target": "Platform", "month_usd": 250}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(propose_in(&store, &mut cloud, session, "budget_create", json!({"target_kind": "org", "month_usd": 10})).0, 409, "the organization has one");

    let (status, answer) = propose_in(&store, &mut cloud, session, "decision_approve", json!({"decision_id": "dec_9"}));
    assert_eq!(status, 404, "{answer}");
    assert_eq!(propose_in(&store, &mut cloud, session, "decision_approve", json!({"decision_id": "dec_1"})).0, 200);
    // The per-chat cap: five waiting already.
    assert_eq!(propose_in(&store, &mut cloud, session, "member_invite", json!({"email": "eve@example.org"})).0, 429);
    assert!(cloud.writes().is_empty(), "nothing was sent");

    let entries = store.lock();
    let budget = entries.values().find(|entry| entry.session_id == session && entry.tool == "budget_create").cloned().unwrap();
    assert_eq!(budget.path, format!("/v1/organizations/{ORG}/budgets"));
    assert_eq!(budget.body, json!({"target_kind": "team", "target_id": TEAM, "month_microusd": 250_000_000}));
    let invite = entries.values().find(|entry| entry.session_id == session && entry.tool == "member_invite").cloned().unwrap();
    assert_eq!(invite.body, json!({"email": "dee@example.org", "role": "member"}));
    let member = entries.values().find(|entry| entry.session_id == session && entry.tool == "team_member_add").cloned().unwrap();
    assert_eq!(member.path, format!("/v1/organizations/{ORG}/teams/{TEAM}/members"));
}

#[test]
fn team_references_reject_rename_and_disambiguate_duplicate_names() {
    let store = PendingStore::default();
    let dup_teams = json!({"teams": [{"id": TEAM, "name": "Platform"}, {"id": TEAM_2, "name": "Platform"}]});
    let renamed_teams = json!({"teams": [{"id": TEAM, "name": "Finance"}, {"id": TEAM_2, "name": "Platform"}]});
    let budgets_before = json!({
        "may_create": {"org": true, "team": true, "person": true},
        "choices": {"teams": [{"id": TEAM, "name": "Platform"}, {"id": TEAM_2, "name": "Platform"}], "people": []},
        "budgets": []
    });
    let budgets_renamed = json!({
        "may_create": {"org": true, "team": true, "person": true},
        "choices": {"teams": [{"id": TEAM, "name": "Finance"}, {"id": TEAM_2, "name": "Platform"}], "people": []},
        "budgets": []
    });
    let mut cloud = Fake::default()
        .with(Method::GET, "/teams", 200, dup_teams)
        .with_path(Method::GET, &format!("/v1/owners/{TEAM}/members"), 200, json!({"members": []}))
        .with_org_members()
        .with(Method::GET, "/people", 200, json!({"people": [{"person_id": "user_bo", "email": "bo@example.org", "teams": []}]}))
        .with(Method::GET, "/invitations", 200, json!({"invitations": []}))
        .with(Method::GET, "/budgets", 200, budgets_before);

    // Duplicate names show the team ID on each card so the two Platform teams are distinguishable.
    let (_, member_add) = propose_in(&store, &mut cloud, "chat-dup", "team_member_add", json!({"team": TEAM, "person": "user_bo", "role": "team_admin"}));
    let (_, child_team) = propose_in(&store, &mut cloud, "chat-dup", "team_create", json!({"name": "Payments", "parent": TEAM}));
    let (_, invite) = propose_in(&store, &mut cloud, "chat-dup", "member_invite", json!({"email": "new@example.org", "team": TEAM}));
    let (_, budget) = propose_in(&store, &mut cloud, "chat-dup", "budget_create", json!({"target_kind": "team", "target": TEAM, "month_usd": 100}));

    for answer in [&member_add, &child_team, &invite, &budget] {
        let card = get_in(&store, Some(ALICE), &id_of(answer)).unwrap();
        let text = format!("{} {:?}", card.title, card.rows);
        assert!(text.contains(&format!("Platform ({TEAM})")), "{text}");
    }

    // Renaming Platform -> Finance causes every one of those four cards to refuse as moved.
    let mut after_rename = Fake::default()
        .with(Method::GET, "/teams", 200, renamed_teams)
        .with_path(Method::GET, &format!("/v1/owners/{TEAM}/members"), 200, json!({"members": []}))
        .with_org_members()
        .with(Method::GET, "/people", 200, json!({"people": [{"person_id": "user_bo", "email": "bo@example.org", "teams": []}]}))
        .with(Method::GET, "/invitations", 200, json!({"invitations": []}))
        .with(Method::GET, "/budgets", 200, budgets_renamed);

    for answer in [&member_add, &child_team, &invite, &budget] {
        let decided = decide_in(&store, &mut after_rename, Some(ALICE), &id_of(answer), true, Utc::now(), true).unwrap();
        assert_eq!(decided.status, "moved", "{answer}");
    }
    assert!(after_rename.writes().is_empty());
}

#[test]
fn team_admin_checks_team_roster_and_refuses_when_roster_is_unavailable() {
    let store = PendingStore::default();
    // Team admins get 404 from /people, 200 from /v1/owners/{team_id}/members.
    let mut existing = Fake::default()
        .with(Method::GET, "/teams", 200, json!({"teams": [{"id": TEAM, "name": "Platform"}]}))
        .with_path(Method::GET, &format!("/v1/owners/{TEAM}/members"), 200, json!({"members": [{"person_id": "user_bo", "role": "member"}]}));
    let (status, _) = propose_in(&store, &mut existing, "chat-ta", "team_member_add", json!({"team": "Platform", "person": "user_bo"}));
    assert_eq!(status, 409, "existing team member must not get a card");

    // Unavailable roster declines to offer a card instead of fabricating Not a member.
    let mut unavailable = Fake::default()
        .with(Method::GET, "/teams", 200, json!({"teams": [{"id": TEAM, "name": "Platform"}]}))
        .with_path(Method::GET, &format!("/v1/owners/{TEAM}/members"), 403, json!({"error": "forbidden"}));
    let (status, _) = propose_in(&store, &mut unavailable, "chat-ta", "team_member_add", json!({"team": "Platform", "person": "user_bo"}));
    assert!(status >= 400);

    // Absent from roster -> card offered; if the person joins before approve -> moved, nothing sent.
    let mut absent = Fake::default()
        .with(Method::GET, "/teams", 200, json!({"teams": [{"id": TEAM, "name": "Platform"}]}))
        .with_path(Method::GET, &format!("/v1/owners/{TEAM}/members"), 200, json!({"members": []}))
        .with_org_members();
    let (status, answer) = propose_in(&store, &mut absent, "chat-ta", "team_member_add", json!({"team": "Platform", "person": "user_bo"}));
    assert_eq!(status, 200, "{answer}");

    let decided = decide_in(&store, &mut existing, Some(ALICE), &id_of(&answer), true, Utc::now(), true).unwrap();
    assert_eq!(decided.status, "moved");
    assert!(existing.writes().is_empty());
}

#[test]
fn budget_proposals_check_cloud_may_create_and_choices() {
    let store = PendingStore::default();
    let mut team_admin = Fake::default()
        .with(
            Method::GET,
            "/budgets",
            200,
            json!({
                "may_create": {"org": false, "team": false, "person": true},
                "choices": {"teams": [], "people": [{"person_id": "user_in_team"}]},
                "budgets": []
            }),
        )
        .with(Method::POST, "/budgets", 201, json!({}));

    assert_eq!(propose_in(&store, &mut team_admin, "chat-b", "budget_create", json!({"target_kind": "org", "month_usd": 100})).0, 403);
    assert_eq!(propose_in(&store, &mut team_admin, "chat-b", "budget_create", json!({"target_kind": "team", "target": TEAM, "month_usd": 100})).0, 403);
    assert_eq!(propose_in(&store, &mut team_admin, "chat-b", "budget_create", json!({"target_kind": "person", "target": "user_other", "month_usd": 50})).0, 403);

    let (status, answer) = propose_in(&store, &mut team_admin, "chat-b", "budget_create", json!({"target_kind": "person", "target": "user_in_team", "month_usd": 50}));
    assert_eq!(status, 200, "{answer}");

    // If the person leaves the team admin's scope before approval, recheck refuses as moved.
    let mut out_of_scope = Fake::default().with(
        Method::GET,
        "/budgets",
        200,
        json!({
            "may_create": {"org": false, "team": false, "person": true},
            "choices": {"teams": [], "people": []},
            "budgets": []
        }),
    );
    let moved = decide_in(&store, &mut out_of_scope, Some(ALICE), &id_of(&answer), true, Utc::now(), true).unwrap();
    assert_eq!(moved.status, "moved");
    assert!(out_of_scope.writes().is_empty());

    // While still in scope, approving succeeds.
    let (_, second) = propose_in(&store, &mut team_admin, "chat-b", "budget_create", json!({"target_kind": "person", "target": "user_in_team", "month_usd": 50}));
    assert_eq!(decide_in(&store, &mut team_admin, Some(ALICE), &id_of(&second), true, Utc::now(), true).unwrap().status, "approved");
}

#[test]
fn decision_approval_shows_plan_label_comment_and_refuses_new_seat() {
    let store = PendingStore::default();
    // An actual new_seat response has no existing seat or billing_source and cannot be approved with defaults.
    let mut new_seat = Fake::default().with(
        Method::GET,
        "/decisions?status=open",
        200,
        json!({
            "decisions": [{
                "decision_id": "dec_new",
                "status": "pending",
                "kind": "new_seat",
                "harness": "claude",
                "person_id": "user_bo",
                "plan": "pro",
                "plan_label": null,
                "monthly_microusd": null,
                "seat": null
            }]
        }),
    );
    let (status, answer) = propose_in(&store, &mut new_seat, "chat-dec", "decision_approve", json!({"decision_id": "dec_new"}));
    assert_eq!(status, 400, "{answer}");
    assert!(answer["error"].as_str().unwrap().contains("console"), "{answer}");

    // Two equal-price plans ($20/mo): current pro vs proposed custom "other (Team Promo)", with a comment.
    let mut equal_price = Fake::default()
        .with(
            Method::GET,
            "/decisions?status=open",
            200,
            json!({"decisions": [change_decision("other", Some("Team Promo"), 20_000_000, "pro", None)]}),
        )
        .with(Method::POST, "/decisions/dec_1:approve", 200, json!({}));
    let (status, answer) = propose_in(&store, &mut equal_price, "chat-dec", "decision_approve", json!({"decision_id": "dec_1", "comment": "Approved for Q1"}));
    assert_eq!(status, 200, "{answer}");
    let id = id_of(&answer);
    let card = get_in(&store, Some(ALICE), &id).unwrap();
    assert!(card.rows.contains(&row("Plan", "pro", "other (Team Promo)")), "{:?}", card.rows);
    assert!(card.rows.contains(&row("Price", "$20.00 a month", "$20.00 a month")), "{:?}", card.rows);
    assert!(card.rows.contains(&row("Comment", "", "Approved for Q1")), "{:?}", card.rows);

    // If the proposed custom plan label changes (same price!), approve refuses as moved.
    let mut different_label = Fake::default().with(
        Method::GET,
        "/decisions?status=open",
        200,
        json!({"decisions": [change_decision("other", Some("Different Plan"), 20_000_000, "pro", None)]}),
    );
    assert_eq!(decide_in(&store, &mut different_label, Some(ALICE), &id, true, Utc::now(), true).unwrap().status, "moved");
    assert!(different_label.writes().is_empty());

    // When unchanged, approve posts the exact comment shown on the card.
    let (_, ok) = propose_in(&store, &mut equal_price, "chat-dec", "decision_approve", json!({"decision_id": "dec_1", "comment": "Approved for Q1"}));
    assert_eq!(decide_in(&store, &mut equal_price, Some(ALICE), &id_of(&ok), true, Utc::now(), true).unwrap().status, "approved");
    assert_eq!(equal_price.writes()[0].2, Some(json!({"comment": "Approved for Q1"})));

    // Cancel decisions also show the ending plan and price.
    let mut cancel = Fake::default()
        .with(
            Method::GET,
            "/decisions?status=open",
            200,
            json!({
                "decisions": [{
                    "decision_id": "dec_cancel",
                    "status": "pending",
                    "kind": "cancel",
                    "harness": "claude",
                    "person_id": "user_bo",
                    "plan": null,
                    "plan_label": null,
                    "monthly_microusd": null,
                    "seat": {
                        "seat_id": "seat_1",
                        "plan": "pro",
                        "plan_label": null,
                        "monthly_microusd": 20_000_000,
                        "billing_source": "company_card",
                        "ended_on": null
                    }
                }]
            }),
        )
        .with(Method::POST, "/decisions/dec_cancel:approve", 200, json!({}));
    let (status, cancel_answer) = propose_in(&store, &mut cancel, "chat-dec", "decision_approve", json!({"decision_id": "dec_cancel"}));
    assert_eq!(status, 200, "{cancel_answer}");
    let cancel_card = get_in(&store, Some(ALICE), &id_of(&cancel_answer)).unwrap();
    assert!(cancel_card.rows.contains(&row("Plan", "pro", "Ended")), "{:?}", cancel_card.rows);
}

#[test]
fn archiving_a_chat_and_immediately_restoring_it_keeps_proposals_expired() {
    let scratch = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(scratch.path()));
    let session = format!("chat-archive-{}", uuid::Uuid::new_v4().simple());
    {
        let db = core.db.lock().unwrap();
        let user = wire::AccountUser { id: ALICE.into(), email: "alice@example.com".into(), name: "Alice".into(), avatar_url: None, organization_id: None };
        crate::bridge_account::store_user(&db, &user).unwrap();
        db.execute(
            "INSERT INTO sessions(id,harness,label,status,kind,title) VALUES(?1,'claude','Chat','ready','direct','Org change')",
            [&session],
        )
        .unwrap();
    }
    let mut cloud = policy(2);
    let (_, answer) = propose_in(global_store(), &mut cloud, &session, "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let id = id_of(&answer);

    crate::api::archive_chat(&core, &session).unwrap();
    crate::api::unarchive_chat(&core, &session).unwrap();

    let after = get_change(&core, &id).unwrap();
    assert_eq!(after.status, "expired");
    let err = decide_change(&core, &id, true).unwrap_err();
    assert!(err.to_string().contains("already expired"), "{err}");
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

#[test]
fn policy_validation_rejects_version_bad_values_no_ops_and_owner_only_changes() {
    let store = PendingStore::default();
    let full_policy = json!({
        "policy": {
            "version": 1,
            "collections_allowed": null,
            "telemetry_level": 2,
            "telemetry_scope": {"repositories": null},
            "telemetry_retention_days": 180,
            "telemetry_self_delete": false,
            "artifacts": "on",
            "artifact_audiences": ["people", "team", "organization"],
            "artifact_retention_days_private": null,
            "artifact_retention_days_shared": 90
        }
    });
    let mut cloud = Fake::default().with(Method::GET, "/policy", 200, full_policy);

    for bad in [
        json!({"changes": {"version": 2}}),
        json!({"changes": {"telemetry_level": 9}}),
        json!({"changes": {"telemetry_level": "high"}}),
        json!({"changes": {"telemetry_retention_days": 5}}),
        json!({"changes": {"artifact_audiences": ["everyone"]}}),
        json!({"changes": {"telemetry_scope": {"repositories": ["bad"]}}}),
    ] {
        assert_eq!(propose_in(&store, &mut cloud, "chat-pol", "policy_change", bad.clone()).0, 400, "{bad}");
    }
    // Float-vs-int and reordered-array no-ops produce no card.
    assert_eq!(propose_in(&store, &mut cloud, "chat-pol", "policy_change", json!({"changes": {"telemetry_level": 2.0}})).0, 409);
    assert_eq!(
        propose_in(&store, &mut cloud, "chat-pol", "policy_change", json!({"changes": {"artifact_audiences": ["organization", "team", "people"]}})).0,
        409
    );
    // Org admins cannot propose owner-only changes; org owners can.
    for owner_only in [
        json!({"changes": {"telemetry_self_delete": true}}),
        json!({"changes": {"telemetry_retention_days": 90}}),
        json!({"changes": {"artifact_retention_days_private": 30}}),
        json!({"changes": {"artifact_retention_days_shared": 30}}),
    ] {
        assert_eq!(propose_in(&store, &mut cloud, "chat-pol", "policy_change", owner_only.clone()).0, 403, "{owner_only}");
    }
    let owner_scope = OrgScope { org_role: "org_owner".into(), org_owner_id: Some(ORG_OWNER.into()), admin_teams: HashSet::new() };
    let (status, answer) = propose_with_scope(
        &store,
        &mut cloud,
        &owner_scope,
        "chat-pol",
        "policy_change",
        json!({"changes": {"telemetry_self_delete": true, "telemetry_scope": {"repositories": ["Acme/*"]}}}),
    );
    assert_eq!(status, 200, "{answer}");
    let card = get_in(&store, Some(ALICE), &id_of(&answer)).unwrap();
    assert!(card.rows.contains(&row("telemetry scope", "All repositories", "acme/*")), "{:?}", card.rows);
}

#[test]
fn team_scope_directory_limits_and_input_validation_fail_upfront() {
    let store = PendingStore::default();
    let dir_team = "own_11111111111111111111111111111111";
    let child_team = "own_22222222222222222222222222222222";
    let teams = json!({
        "teams": [
            {"id": TEAM, "name": "Platform", "parent_owner_id": "own_00000000000000000000000000000000", "directory_managed": false},
            {"id": TEAM_2, "name": "Design", "parent_owner_id": "own_00000000000000000000000000000000", "directory_managed": false},
            {"id": dir_team, "name": "OktaEng", "parent_owner_id": "own_00000000000000000000000000000000", "directory_managed": true},
            {"id": child_team, "name": "Core", "parent_owner_id": TEAM, "directory_managed": false}
        ]
    });
    let mut cloud = Fake::default()
        .with(Method::GET, "/teams", 200, teams)
        .with_path(Method::GET, &format!("/v1/owners/{TEAM}/members"), 200, json!({"members": []}))
        .with_org_members()
        .with_path(Method::GET, &format!("/v1/owners/{TEAM_2}/members"), 200, json!({"members": []}))
        .with(Method::GET, "/budgets", 200, json!({"may_create": {"org": true, "team": true, "person": true}, "choices": {"teams": [], "people": []}, "budgets": []}))
        .with(
            Method::GET,
            "/decisions?status=open",
            200,
            json!({"decisions": [{"decision_id": "dec_ended", "status": "pending", "kind": "cancel", "harness": "claude", "person_id": "user_bo", "seat": {"seat_id": "seat_1", "plan": "pro", "ended_on": "2026-12-01"}}]}),
        );

    // Team admin of TEAM cannot add members to sibling TEAM_2 even if its roster is readable.
    let ta_scope = OrgScope { org_role: "member".into(), org_owner_id: Some(ORG_OWNER.into()), admin_teams: HashSet::from([TEAM.to_owned()]) };
    assert_eq!(propose_with_scope(&store, &mut cloud, &ta_scope, "chat-val", "team_member_add", json!({"team": TEAM_2, "person": "user_bo"})).0, 403);
    assert_eq!(propose_with_scope(&store, &mut cloud, &ta_scope, "chat-val", "team_member_add", json!({"team": TEAM, "person": "user_bo"})).0, 200);
    // Directory-managed teams refuse member adds, invites and child team creation.
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "team_member_add", json!({"team": dir_team, "person": "user_bo"})).0, 409);
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "member_invite", json!({"email": "a@example.org", "team": dir_team})).0, 409);
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "team_create", json!({"name": "Sub", "parent": dir_team})).0, 409);
    // Nesting deeper than one level, control chars, or >100 char team names are rejected.
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "team_create", json!({"name": "TooDeep", "parent": child_team})).0, 400);
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "team_create", json!({"name": "Bad\nName"})).0, 400);
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "team_create", json!({"name": "a".repeat(101)})).0, 400);
    // Strict email, non-string optional args, sub-cent budget, org target, and ended cancel seat.
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "member_invite", json!({"email": "@"})).0, 400);
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "member_invite", json!({"email": "a@b"})).0, 400);
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "member_invite", json!({"email": "a@example.org", "role": 123})).0, 400);
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "budget_create", json!({"target_kind": "org", "month_usd": 0.0000001})).0, 400);
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "budget_create", json!({"target_kind": "org", "target": TEAM, "month_usd": 10})).0, 400);
    assert_eq!(propose_in(&store, &mut cloud, "chat-val", "decision_approve", json!({"decision_id": "dec_ended"})).0, 409);
}

#[test]
fn in_flight_guard_recovers_after_panic_and_archived_chat_cannot_propose() {
    let store = PendingStore::default();
    let mut cloud = policy(2);
    let (_, answer) = propose_in(&store, &mut cloud, "chat-panic", "policy_change", json!({"changes": {"telemetry_level": 1}}));
    let id = id_of(&answer);

    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        drop(store.decide(&id, true, Context { person_id: Some(ALICE), now: Utc::now() }, |_| true, |_| panic!("simulated boom")));
    }));
    assert!(panicked.is_err());
    // Unwinding settles the proposal as failed so it can never be approved a second time.
    let settled = get_in(&store, Some(ALICE), &id).unwrap();
    assert_eq!(settled.status, "failed");
    assert!(settled.error.unwrap().contains("Check the console"));
    let second = decide_in(&store, &mut cloud, Some(ALICE), &id, true, Utc::now(), true).unwrap_err();
    assert!(second.to_string().contains("already failed"), "{second}");
    assert!(cloud.writes().is_empty());

    // An archived chat cannot create new proposals.
    let scratch = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(scratch.path()));
    {
        let db = core.db.lock().unwrap();
        let user = wire::AccountUser { id: ALICE.into(), email: "alice@example.com".into(), name: "Alice".into(), avatar_url: None, organization_id: None };
        crate::bridge_account::store_user(&db, &user).unwrap();
        db.execute_batch(
            "INSERT INTO sessions(id,harness,label,status,kind,title,archived_at) VALUES('archived-chat','claude','Chat','ready','direct','Done','2026-12-20T00:00:00Z');
             INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, parent_owner_id, role, workos_organization_id, updated_at)
             VALUES('user_alice','own_acme','org','Acme','org_0123456789abcdef0123456789abcdef',NULL,'org_admin',NULL,'2026-12-15T00:00:00Z');",
        )
        .unwrap();
    }
    let (status, body) = propose(&core, &Caller { session_id: "archived-chat", harness: "claude" }, "policy_change", &json!({"changes": {"telemetry_level": 1}}));
    assert_eq!(status, 409, "{body}");
}

#[test]
fn cards_name_the_person_and_the_telemetry_level() {
    let store = PendingStore::default();
    let bo = "Bo Lee (bo@example.org)";
    let decision = |person: Value| json!({"decisions": [change_decision("max5x", None, 100_000_000, "pro", None)], "people": person});
    let mut cloud = policy(0)
        .with(Method::GET, "/teams", 200, json!({"teams": [{"id": TEAM, "name": "Platform"}]}))
        .with_path(Method::GET, &format!("/v1/owners/{TEAM}/members"), 200, json!({"members": []}))
        .with_org_members()
        .with(
            Method::GET,
            "/budgets",
            200,
            json!({"may_create": {"person": true}, "choices": {"teams": [], "people": [{"person_id": "user_bo", "name": "Bo Lee", "email": "bo@example.org"}]}, "budgets": []}),
        )
        .with(Method::GET, "/decisions?status=open", 200, decision(json!({"user_bo": {"name": "Bo Lee", "email": "bo@example.org"}})));
    let card = |cloud: &mut Fake, scope: &OrgScope, tool: &str, args: Value| {
        let (status, answer) = propose_with_scope(&store, cloud, scope, "chat-names", tool, args);
        assert_eq!(status, 200, "{answer}");
        get_in(&store, Some(ALICE), &id_of(&answer)).unwrap()
    };

    // A team admin cannot read `/people`; the organization's member list still names the person.
    let team_admin = OrgScope { org_role: "member".into(), org_owner_id: Some(ORG_OWNER.into()), admin_teams: HashSet::from([TEAM.to_owned()]) };
    let member = card(&mut cloud, &team_admin, "team_member_add", json!({"team": TEAM, "person": "user_bo", "role": "team_admin"}));
    assert_eq!(member.title, format!("Add {bo} to Platform"));
    assert_eq!(member.rows, vec![row(format!("{bo} in Platform"), "Not a member", "Team admin")]);

    let budget = card(&mut cloud, &admin_scope(), "budget_create", json!({"target_kind": "person", "target": "user_bo", "month_usd": 50}));
    assert_eq!(budget.title, format!("Set a monthly budget for {bo}"));
    let approval = card(&mut cloud, &admin_scope(), "decision_approve", json!({"decision_id": "dec_1"}));
    assert!(approval.rows.contains(&row("For", "", format!("change, claude, {bo}"))), "{:?}", approval.rows);
    let telemetry = card(&mut cloud, &admin_scope(), "policy_change", json!({"changes": {"telemetry_level": 4}}));
    assert_eq!(telemetry.rows, vec![row("telemetry level", "Off (level 0)", "Transcripts (level 4)")]);

    // The request still names the person by id.
    let sent = store.lock().values().find(|entry| entry.tool == "team_member_add").cloned().unwrap();
    assert_eq!(sent.body, json!({"person_id": "user_bo", "role": "team_admin"}));

    // No card when Bridge cannot say who would be added.
    let unreadable = &mut cloud.with_path(Method::GET, &format!("/v1/owners/{ORG_OWNER}/members"), 404, json!({"error": "not_found"}));
    assert!(propose_in(&store, unreadable, "chat-unnamed", "team_member_add", json!({"team": TEAM, "person": "user_bo"})).0 >= 400);
    let unsynced = OrgScope { org_owner_id: None, ..admin_scope() };
    assert_eq!(propose_with_scope(&store, unreadable, &unsynced, "chat-unnamed", "team_member_add", json!({"team": TEAM, "person": "user_bo"})).0, 503);
}

#[test]
fn a_person_is_named_as_fully_as_cloud_can() {
    assert_eq!(person_text(&json!({"name": "Bo Lee", "email": null}), "user_bo"), "Bo Lee (user_bo)");
    assert_eq!(person_text(&json!({"name": " ", "email": "bo@example.org"}), "user_bo"), "bo@example.org");
    assert_eq!(person_text(&Value::Null, "user_bo"), "user_bo");
    assert_eq!(person_text(&json!({"name": "Bo\n\u{202e}Lee", "email": "bo@example.org"}), "user_bo"), "Bo Lee (bo@example.org)");
}

#[test]
fn the_scope_reads_the_organizations_own_owner_id() {
    let scratch = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(scratch.path()));
    let db = core.db.lock().unwrap();
    let user = wire::AccountUser { id: ALICE.into(), email: "alice@example.com".into(), name: "Alice".into(), avatar_url: None, organization_id: None };
    crate::bridge_account::store_user(&db, &user).unwrap();
    db.execute_batch(&format!(
        "INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, parent_owner_id, role, workos_organization_id, updated_at)
         VALUES('{ALICE}','{ORG_OWNER}','org','Acme','{ORG}',NULL,'member',NULL,'2026-12-15T00:00:00Z'),
               ('{ALICE}','{TEAM}','team','Platform','{ORG}','{ORG_OWNER}','team_admin',NULL,'2026-12-15T00:00:00Z'),
               ('{ALICE}','{TEAM_2}','team','Elsewhere','org_other',NULL,'team_admin',NULL,'2026-12-15T00:00:00Z');"
    ))
    .unwrap();
    let scope = scope_for(&db, &org());
    assert_eq!(scope.org_owner_id.as_deref(), Some(ORG_OWNER));
    assert_eq!(scope.admin_teams, HashSet::from([TEAM.to_owned()]));
}
