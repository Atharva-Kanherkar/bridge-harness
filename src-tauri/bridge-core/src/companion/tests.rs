use super::relay::{plan, run_pass, HEARTBEAT, MAX_NOTIFICATIONS, MIN_STATUS_GAP};
use super::settings::{self, RelayState};
use super::status::{self, Status};
use super::*;
use crate::bridge_account::CloudToken;
use bridge_protocol::messages::{CompanionNotifyKind, MenuBarProvider};
use chrono::{Duration as Span, Utc};
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::Duration;

fn install() -> (tempfile::TempDir, Arc<BridgeCore>) {
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(dir.path()));
    core.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO workspaces(id,project_id,title,path,status,created_at) VALUES('w',NULL,'Payments API','/tmp/companion-demo','idle','now')",
            [],
        )
        .unwrap();
    (dir, core)
}

fn sign_in(core: &BridgeCore, person: &str) {
    core.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, ?2, 'Test Person', 'now')",
            params![person, format!("{person}@example.com")],
        )
        .unwrap();
}

fn session(core: &BridgeCore, id: &str, status: &str, parent: Option<&str>) {
    core.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id) VALUES(?1,'w','claude','Chat',?2,'reported',?3)",
            params![id, status, parent],
        )
        .unwrap();
}

/// One ledger row, `minutes` old. Returns its sequence.
fn notice(core: &BridgeCore, kind: &str, title: &str, session_id: Option<&str>, resolved: bool) -> i64 {
    let db = core.db.lock().unwrap();
    db.execute(
        "INSERT INTO attention_events(id,kind,severity,audience,session_id,title,body,created_at,resolved_at)
         VALUES(?1,?2,'actionable','human',?3,?4,?5,?6,?7)",
        params![
            uuid::Uuid::new_v4().to_string(),
            kind,
            session_id,
            title,
            format!("{title} body"),
            Utc::now().to_rfc3339(),
            resolved.then(|| Utc::now().to_rfc3339())
        ],
    )
    .unwrap();
    db.last_insert_rowid()
}

/// Turn a provider on in the menu bar and give it cached windows.
fn limits(core: &BridgeCore, provider: MenuBarProvider, windows: Value, observed_at: i64) {
    let db = core.db.lock().unwrap();
    let mut menu = crate::menu_bar::load(&db).unwrap();
    match provider {
        MenuBarProvider::Claude => menu.claude_enabled = true,
        MenuBarProvider::Cursor => menu.cursor_enabled = true,
        MenuBarProvider::OpenCode => menu.opencode_enabled = true,
        MenuBarProvider::Antigravity => menu.antigravity_enabled = true,
        MenuBarProvider::Codex => menu.codex_enabled = true,
    }
    crate::menu_bar::save(&db, &menu).unwrap();
    let payload = json!({ "usage": { "account": null, "plan": null, "observed_at": observed_at, "windows": windows, "metrics": [] }, "error": null });
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('usage_overview',?1,?2,'now','now')
         ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload",
        params![provider.id(), payload.to_string()],
    )
    .unwrap();
}

fn window(id: &str, label: &str, used: f64, resets_at: Option<i64>) -> Value {
    json!({ "id": id, "label": label, "usedPercent": { "value": used, "source": "reported", "status": "current" }, "resetsAt": resets_at, "windowMinutes": null })
}

#[test]
fn settings_keep_each_kind_once_in_page_order_and_fall_back_on_a_newer_record() {
    let (_dir, core) = install();
    let db = core.db.lock().unwrap();
    assert_eq!(settings::load(&db).unwrap(), CompanionSettings::default());
    let saved = settings::save(
        &db,
        &CompanionSettings {
            notifications: false,
            limits: true,
            notify_kinds: vec![CompanionNotifyKind::Finished, CompanionNotifyKind::NeedsYou, CompanionNotifyKind::Finished],
        },
    )
    .unwrap();
    assert_eq!(saved.notify_kinds, vec![CompanionNotifyKind::NeedsYou, CompanionNotifyKind::Finished]);
    assert_eq!(settings::load(&db).unwrap(), saved);
    db.execute("UPDATE configuration_entries SET payload='{\"notifications\":true,\"future\":1}' WHERE kind='companion' AND id='settings'", []).unwrap();
    assert_eq!(settings::load(&db).unwrap(), CompanionSettings::default());
}

#[test]
fn limits_show_each_providers_fullest_current_window_favorites_first() {
    let (_dir, core) = install();
    let now = Utc::now().timestamp();
    let reset = now + 3_600;
    limits(&core, MenuBarProvider::Claude, json!([window("session", "5-hour", 40.0, Some(reset)), window("weekly", "Weekly", 74.6, Some(reset + 1))]), now);
    // Cursor's reading is an hour old: stale, so it is left out rather than shown.
    limits(&core, MenuBarProvider::Cursor, json!([window("plan", "Monthly", 90.0, None)]), now - 3_600);
    limits(&core, MenuBarProvider::OpenCode, json!([window("weekly", "Weekly", 12.0, Some(now - 5))]), now);
    let db = core.db.lock().unwrap();
    let mut menu = crate::menu_bar::load(&db).unwrap();
    menu.pinned_providers = vec![MenuBarProvider::OpenCode, MenuBarProvider::Claude];
    crate::menu_bar::save(&db, &menu).unwrap();
    let found = status::limits(&db, now).unwrap();
    // OpenCode's window reset already: its percentage is stale, not 0%.
    assert_eq!(
        found,
        vec![status::Limit { provider: "claude".into(), label: "Claude".into(), window: "Weekly".into(), used: 75, resets_at: Some(reset + 1) }]
    );
    // Codex is on by default but has no reading at all: nothing to show.
    assert!(found.iter().all(|limit| limit.provider != "codex"));
}

#[test]
fn status_counts_working_top_level_chats_and_chats_waiting_on_you() {
    let (_dir, core) = install();
    session(&core, "chat", "working", None);
    session(&core, "worker", "working", Some("chat"));
    session(&core, "idle", "idle", None);
    session(&core, "asks", "waiting", None);
    notice(&core, "needs_you", "Claude needs you", Some("asks"), false);
    let db = core.db.lock().unwrap();
    let built = status::build(&db, &CompanionSettings::default(), Utc::now()).unwrap();
    assert_eq!((built.running, built.waiting), (1, 1));
    assert_eq!(built.headline.as_ref().map(|h| (h.kind.as_str(), h.title.as_str())), Some(("needs_you", "Claude needs you")));
    let quiet = CompanionSettings { notify_kinds: vec![CompanionNotifyKind::Finished], ..Default::default() };
    assert_eq!(status::build(&db, &quiet, Utc::now()).unwrap().headline, None);
    let off = CompanionSettings { notifications: false, ..Default::default() };
    assert_eq!(status::build(&db, &off, Utc::now()).unwrap().headline, None);
}

#[test]
fn clip_cuts_on_a_character_and_drops_control_characters() {
    assert_eq!(status::clip("  done\u{7}\n ", 10), "done");
    assert_eq!(status::clip("ééééé", 3), "éé…");
}

fn status_of(running: u32) -> Status {
    Status { updated_at: 0, running, waiting: 0, limits: vec![], headline: None }
}

#[test]
fn the_first_plan_starts_at_the_ledgers_end_and_sends_the_status() {
    let (_dir, core) = install();
    notice(&core, "needs_you", "Old", None, false);
    let latest = notice(&core, "finished", "Older", None, false);
    let db = core.db.lock().unwrap();
    let mut state = RelayState::default();
    let planned = plan(&db, &CompanionSettings::default(), &mut state, latest, None, Utc::now()).unwrap();
    assert_eq!(state.cursor, Some(latest));
    assert_eq!(planned.events.len(), 1, "history is not replayed");
    assert!(planned.events[0].get("notification").is_none());
    assert_eq!(planned.events[0]["status"]["running"], 0);
}

#[test]
fn new_notices_go_out_oldest_first_filtered_and_capped() {
    let (_dir, core) = install();
    let start = notice(&core, "finished", "Before", None, false);
    notice(&core, "failed", "Answered already", None, true);
    for i in 0..7 {
        notice(&core, "needs_you", &format!("Ask {i}"), None, false);
    }
    let last = notice(&core, "escalation", "Not forwarded", None, false);
    let settings = CompanionSettings {
        notify_kinds: vec![CompanionNotifyKind::NeedsYou, CompanionNotifyKind::Failed],
        ..Default::default()
    };
    let db = core.db.lock().unwrap();
    let mut state = RelayState { cursor: Some(start), ..Default::default() };
    let planned = plan(&db, &settings, &mut state, last, None, Utc::now()).unwrap();
    assert_eq!(state.cursor, Some(last));
    let titles: Vec<&str> = planned.events.iter().map(|event| event["notification"]["title"].as_str().unwrap()).collect();
    assert_eq!(titles, ["Ask 2", "Ask 3", "Ask 4", "Ask 5", "Ask 6"]);
    assert_eq!(titles.len(), MAX_NOTIFICATIONS);
    assert_eq!(planned.events[0]["notification"]["body"], "Ask 2 body");
    assert!(planned.events.iter().all(|event| event["status"].is_object()));

    // Limits off: notifications go without a status, and none goes alone.
    let mut state = RelayState { cursor: Some(start), ..Default::default() };
    let no_limits = CompanionSettings { limits: false, ..settings.clone() };
    let planned = plan(&db, &no_limits, &mut state, last, None, Utc::now()).unwrap();
    assert!(planned.events.iter().all(|event| event.get("status").is_none()));
    // Notifications off: the cursor jumps to the end and nothing is read.
    let mut state = RelayState { cursor: Some(start), ..Default::default() };
    let no_notes = CompanionSettings { notifications: false, ..settings };
    let planned = plan(&db, &no_notes, &mut state, last, None, Utc::now()).unwrap();
    assert_eq!(state.cursor, Some(last));
    assert!(planned.events.iter().all(|event| event.get("notification").is_none()));
}

#[test]
fn a_status_goes_out_when_it_changed_no_faster_than_the_gap_and_as_a_heartbeat_while_busy() {
    let (_dir, core) = install();
    let db = core.db.lock().unwrap();
    let settings = CompanionSettings::default();
    let now = Utc::now();
    let at = |seconds_ago: i64| (now - Span::seconds(seconds_ago)).timestamp();
    let run = |last: (Status, i64)| {
        let mut state = RelayState { cursor: Some(0), ..Default::default() };
        plan(&db, &settings, &mut state, 0, Some(&last), now).unwrap()
    };
    // Same picture, idle: nothing, whenever.
    assert!(run((status_of(0), at(HEARTBEAT * 2))).events.is_empty());
    // Changed, too soon: nothing yet, and the next pass comes when the gap is up.
    let soon = run((status_of(3), at(5)));
    assert!(soon.events.is_empty());
    assert!(soon.wait <= Duration::from_secs((MIN_STATUS_GAP - 5) as u64));
    // Changed, after the gap: sent.
    assert_eq!(run((status_of(3), at(MIN_STATUS_GAP))).events.len(), 1);
    drop(db);
    // Busy and unchanged: a heartbeat after 15 minutes, not before.
    session(&core, "chat", "working", None);
    let db = core.db.lock().unwrap();
    let run = |last: (Status, i64)| {
        let mut state = RelayState { cursor: Some(0), ..Default::default() };
        plan(&db, &settings, &mut state, 0, Some(&last), now).unwrap()
    };
    assert!(run((status_of(1), at(HEARTBEAT - 1))).events.is_empty());
    assert_eq!(run((status_of(1), at(HEARTBEAT))).events.len(), 1);
}

// ---------------------------------------------------------------- the wire

struct FakeAuth;

impl crate::cloud_sync::engine::Auth for FakeAuth {
    fn token(&self, _person_id: &str) -> Option<zeroize::Zeroizing<String>> {
        Some(zeroize::Zeroizing::new("token-1".into()))
    }

    fn refresh(&self, _person_id: &str, _rejected: Option<&str>) -> CloudToken {
        CloudToken::Token(zeroize::Zeroizing::new("token-1".into()))
    }

    fn select_org(&self, _person_id: &str, _organization_id: &str) -> crate::cloud_sync::engine::OrgSession {
        crate::cloud_sync::engine::OrgSession::Token(zeroize::Zeroizing::new("token-1".into()))
    }
}

#[derive(Default)]
struct Cloudy {
    /// "METHOD path" with the body, in order.
    calls: Vec<(String, Value)>,
    phones: u32,
    fail: Option<(u16, &'static str)>,
}

struct FakeCloud {
    config: Config,
    state: Arc<Mutex<Cloudy>>,
}

impl FakeCloud {
    fn start(phones: u32) -> Self {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let state = Arc::new(Mutex::new(Cloudy { phones, ..Default::default() }));
        let shared = state.clone();
        std::thread::spawn(move || {
            for mut request in server.incoming_requests() {
                let mut body = String::new();
                request.as_reader().read_to_string(&mut body).unwrap();
                let line = format!("{} {}", request.method().as_str(), request.url());
                let auth_ok = request.headers().iter().any(|h| h.field.equiv("authorization") && h.value.as_str() == "Bearer token-1");
                let mut cloud = shared.lock().unwrap();
                cloud.calls.push((line.clone(), serde_json::from_str(&body).unwrap_or(Value::Null)));
                let (status, answer) = if !auth_ok {
                    (401, json!({ "error": "unauthorized" }))
                } else if let (Some((status, code)), false) = (cloud.fail, line.contains("/v1/me") || line.contains("/v1/devices")) {
                    (status, json!({ "error": code }))
                } else {
                    match line.as_str() {
                        "GET /v1/me" => (200, json!({ "person": { "id": "user_1" }, "owners": [], "devices": [] })),
                        "POST /v1/devices" => (201, json!({ "device": {} })),
                        "GET /v1/companions" => (
                            200,
                            json!({ "companions": (0..cloud.phones).map(|i| json!({
                                "id": format!("cmp_{i:032x}"), "name": "iPhone", "platform": "ios", "model": "iPhone17,1",
                                "app_version": "1.0", "paired_at": "2026-12-03T00:00:00.000Z", "last_seen_at": null,
                                "notifications": true, "live_activity": true,
                            })).collect::<Vec<_>>() }),
                        ),
                        "POST /v1/companions/pairings" => (201, json!({ "hub": "a".repeat(64), "code": "B".repeat(27), "expires_at": "2026-12-03T00:10:00.000Z" })),
                        "POST /v1/companions/events" => (200, json!({ "companions": cloud.phones, "delivered": cloud.phones })),
                        other if other.starts_with("DELETE /v1/companions/cmp_") => {
                            cloud.phones = cloud.phones.saturating_sub(1);
                            (200, json!({ "companion": {} }))
                        }
                        _ => (404, json!({ "error": "not_found" })),
                    }
                };
                drop(cloud);
                request
                    .respond(
                        tiny_http::Response::from_string(answer.to_string())
                            .with_status_code(status)
                            .with_header("Content-Type: application/json".parse::<tiny_http::Header>().unwrap()),
                    )
                    .unwrap();
            }
        });
        Self { config: Config::parse(&format!("http://127.0.0.1:{port}")).unwrap(), state }
    }

    fn calls(&self) -> Vec<String> {
        self.state.lock().unwrap().calls.iter().map(|(line, _)| line.clone()).collect()
    }

    fn bodies(&self, line: &str) -> Vec<Value> {
        self.state.lock().unwrap().calls.iter().filter(|(l, _)| l == line).map(|(_, body)| body.clone()).collect()
    }
}

#[test]
fn signed_out_answers_the_reason_and_asks_the_cloud_nothing() {
    let (_dir, core) = install();
    let cloud = FakeCloud::start(1);
    let list = list_with(&core, Some(&cloud.config), true, &FakeAuth).unwrap();
    assert!(!list.available);
    assert_eq!(list.reason.as_deref(), Some(SIGNED_OUT));
    assert_eq!(list.settings, CompanionSettings::default());
    assert!(begin_pairing_with(&core, Some(&cloud.config), true, &FakeAuth).is_err());
    assert!(send_test_with(&core, Some(&cloud.config), true, &FakeAuth).is_err());
    assert_eq!(list_with(&core, None, true, &FakeAuth).unwrap().reason.as_deref(), Some(NO_ADDRESS));
    sign_in(&core, "user_1");
    assert_eq!(list_with(&core, Some(&cloud.config), false, &FakeAuth).unwrap().reason.as_deref(), Some(NO_ACCOUNT));
    // And a pass with nothing to do makes no request either.
    sign_out_and_pass(&core, &cloud);
    assert!(cloud.calls().is_empty());
}

fn sign_out_and_pass(core: &BridgeCore, cloud: &FakeCloud) {
    core.db.lock().unwrap().execute("DELETE FROM bridge_account", []).unwrap();
    run_pass(core, Some(&cloud.config), true, &FakeAuth, Utc::now());
}

#[test]
fn pairing_registers_this_mac_then_answers_a_link_and_its_qr_code() {
    let (_dir, core) = install();
    sign_in(&core, "user_1");
    let cloud = FakeCloud::start(0);
    let pairing = begin_pairing_with(&core, Some(&cloud.config), true, &FakeAuth).unwrap();
    assert_eq!(cloud.calls(), ["GET /v1/me", "POST /v1/devices", "POST /v1/companions/pairings"]);
    let url = reqwest::Url::parse(&pairing.url).unwrap();
    assert_eq!((url.scheme(), url.host_str()), ("bridge-companion", Some("pair")));
    let query: std::collections::BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(query.get("v").map(String::as_str), Some("1"));
    assert_eq!(query.get("cloud"), Some(&cloud.config.base_url));
    assert_eq!(query.get("hub"), Some(&"a".repeat(64)));
    assert_eq!(query.get("code"), Some(&"B".repeat(27)));
    assert_eq!(pairing.expires_at, "2026-12-03T00:10:00.000Z");
    assert!(pairing.qr.len() >= 21 && pairing.qr.iter().all(|row| row.len() == pairing.qr.len()));
    assert!(pairing.qr.iter().all(|row| row.bytes().all(|b| b == b'0' || b == b'1')));
}

#[test]
fn a_refusal_is_worded_and_a_malformed_id_never_leaves_the_mac() {
    let (_dir, core) = install();
    sign_in(&core, "user_1");
    let cloud = FakeCloud::start(1);
    cloud.state.lock().unwrap().fail = Some((503, "push_unavailable"));
    let error = begin_pairing_with(&core, Some(&cloud.config), true, &FakeAuth).unwrap_err();
    assert_eq!(error.to_string(), "Bridge Cloud is not set up to reach iPhones yet.");
    let before = cloud.calls().len();
    assert!(remove_with(&core, Some(&cloud.config), true, &FakeAuth, "../v1/owners/x").is_err());
    assert_eq!(cloud.calls().len(), before);
}

#[test]
fn list_and_remove_go_through_the_cloud() {
    let (_dir, core) = install();
    sign_in(&core, "user_1");
    let cloud = FakeCloud::start(2);
    let list = list_with(&core, Some(&cloud.config), true, &FakeAuth).unwrap();
    assert!(list.available);
    assert_eq!(list.companions.len(), 2);
    assert_eq!(list.companions[0].model.as_deref(), Some("iPhone17,1"));
    let id = list.companions[0].id.clone();
    let after = remove_with(&core, Some(&cloud.config), true, &FakeAuth, &id).unwrap();
    assert_eq!(after.companions.len(), 1);
    assert!(cloud.calls().contains(&format!("DELETE /v1/companions/{id}")));
}

#[test]
fn the_relay_asks_for_phones_once_then_sends_a_changed_status_and_nothing_more() {
    let (_dir, core) = install();
    sign_in(&core, "user_1");
    let cloud = FakeCloud::start(1);
    let now = Utc::now();
    let wait = run_pass(&core, Some(&cloud.config), true, &FakeAuth, now);
    assert_eq!(cloud.calls(), ["GET /v1/companions", "POST /v1/companions/events"]);
    assert!(wait <= Duration::from_secs(60));
    let sent = cloud.bodies("POST /v1/companions/events");
    assert_eq!(sent[0]["status"]["running"], 0);
    assert!(sent[0].get("notification").is_none());
    // Nothing changed: no request.
    run_pass(&core, Some(&cloud.config), true, &FakeAuth, now + Span::seconds(30));
    assert_eq!(cloud.calls().len(), 2);
    // A notice goes at once, with the status.
    session(&core, "chat", "waiting", None);
    notice(&core, "needs_you", "Approve a write", Some("chat"), false);
    run_pass(&core, Some(&cloud.config), true, &FakeAuth, now + Span::seconds(31));
    let sent = cloud.bodies("POST /v1/companions/events");
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1]["notification"], json!({ "kind": "needs_you", "title": "Approve a write", "body": "Approve a write body", "session_id": "chat" }));
    assert_eq!(sent[1]["status"]["waiting"], 1);
    assert_eq!(sent[1]["status"]["headline"]["title"], "Approve a write");
    assert!(core.companion.last_error().is_none());
}

#[test]
fn with_no_phone_the_relay_stays_quiet_and_keeps_the_cursor_at_the_end() {
    let (_dir, core) = install();
    sign_in(&core, "user_1");
    let cloud = FakeCloud::start(0);
    notice(&core, "needs_you", "Before pairing", None, false);
    run_pass(&core, Some(&cloud.config), true, &FakeAuth, Utc::now());
    run_pass(&core, Some(&cloud.config), true, &FakeAuth, Utc::now());
    assert_eq!(cloud.calls(), ["GET /v1/companions"], "the list is asked once, then not for hours");
    let latest = notice(&core, "needs_you", "Still before pairing", None, false);
    run_pass(&core, Some(&cloud.config), true, &FakeAuth, Utc::now());
    assert_eq!(settings::load_state(&core.db.lock().unwrap()).unwrap().cursor, Some(latest));
    // A phone pairs: the page's list tells the relay, and it sends the status, not the old notices.
    cloud.state.lock().unwrap().phones = 1;
    list_with(&core, Some(&cloud.config), true, &FakeAuth).unwrap();
    run_pass(&core, Some(&cloud.config), true, &FakeAuth, Utc::now());
    let sent = cloud.bodies("POST /v1/companions/events");
    assert_eq!(sent.len(), 1);
    assert!(sent[0].get("notification").is_none());
}

#[test]
fn a_failure_is_reported_and_backs_off() {
    let (_dir, core) = install();
    sign_in(&core, "user_1");
    let cloud = FakeCloud::start(1);
    cloud.state.lock().unwrap().fail = Some((500, "internal"));
    let wait = run_pass(&core, Some(&cloud.config), true, &FakeAuth, Utc::now());
    assert!(wait >= Duration::from_secs(15) && wait <= Duration::from_secs(30), "{wait:?}");
    assert_eq!(core.companion.last_error().as_deref(), Some("Bridge Cloud had a problem (error 500). Try again."));
    cloud.state.lock().unwrap().fail = None;
    run_pass(&core, Some(&cloud.config), true, &FakeAuth, Utc::now());
    assert!(core.companion.last_error().is_none());
}

#[test]
fn the_test_send_reports_what_the_cloud_delivered() {
    let (_dir, core) = install();
    sign_in(&core, "user_1");
    let cloud = FakeCloud::start(2);
    let result = send_test_with(&core, Some(&cloud.config), true, &FakeAuth).unwrap();
    assert_eq!((result.companions, result.delivered), (2, 2));
    let sent = cloud.bodies("POST /v1/companions/events");
    assert_eq!(sent[0]["notification"]["title"], "Bridge is connected");
}
