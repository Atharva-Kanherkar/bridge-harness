//! The collector against a real store and a fake ingest server: what it
//! builds at each level and scope, what it never sends, and how uploads end.

mod ingest;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, TimeZone, Utc};
use rusqlite::params;
use serde_json::{json, Value};

use super::event::{event_id, wire_harness, wire_id, wire_time, DeliveredRule, Event, Kind};
use super::filter::{admits, clean_text, Paths, MAX_TEXT_BYTES};
use super::outbox;
use super::*;
use crate::cloud_sync::engine::{self, Auth};
use ingest::{FakeIngest, Reply};

const PERSON: &str = "user_ada";
const ORG: &str = "org_acme";
const KEY: &str = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrStUvWxYz01234567-AbCdEf";

struct FakeAuth {
    token: Mutex<Option<String>>,
}

impl Auth for FakeAuth {
    fn token(&self, _person_id: &str) -> Option<zeroize::Zeroizing<String>> {
        self.token.lock().unwrap().clone().map(zeroize::Zeroizing::new)
    }

    fn refresh(&self, _person_id: &str, _rejected: Option<&str>) -> engine::CloudToken {
        self.token
            .lock()
            .unwrap()
            .clone()
            .map_or(engine::CloudToken::SignedOut, |token| engine::CloudToken::Token(zeroize::Zeroizing::new(token)))
    }

    fn select_org(&self, _person_id: &str, _organization_id: &str) -> engine::OrgSession {
        engine::OrgSession::SignedOut
    }
}

fn t(minutes: i64) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 12, 9, 10, 0, 0).unwrap() + chrono::Duration::minutes(minutes)
}

/// One Mac: a core over a store on disk, a GitHub checkout of `acme/api`
/// and one of `other/repo`.
struct Mac {
    dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
    auth: FakeAuth,
    acme: PathBuf,
    other: PathBuf,
    sequence: AtomicUsize,
}

fn checkout(root: &Path, name: &str, url: &str) -> PathBuf {
    let path = root.join(name);
    std::fs::create_dir_all(path.join(".git")).unwrap();
    std::fs::write(path.join(".git/config"), format!("[remote \"origin\"]\n\turl = {url}\n")).unwrap();
    path
}

impl Mac {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests_on_disk(dir.path(), true));
        let acme = checkout(dir.path(), "acme-api", "git@github.com:Acme/API.git");
        let other = checkout(dir.path(), "other-repo", "https://github.com/other/repo.git");
        Self { dir, core, auth: FakeAuth { token: Mutex::new(Some("token".into())) }, acme, other, sequence: AtomicUsize::new(0) }
    }

    fn reopen(self) -> Self {
        let Self { dir, core, auth, acme, other, sequence } = self;
        drop(core);
        let core = Arc::new(BridgeCore::for_tests_on_disk(dir.path(), true));
        Self { dir, core, auth, acme, other, sequence }
    }

    fn sql(&self, sql: &str, values: impl rusqlite::Params) {
        self.core.db.lock().unwrap().execute(sql, values).unwrap();
    }

    fn sign_in(&self, person: &str) {
        self.sql("DELETE FROM bridge_account", []);
        self.sql(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, 'ada@example.com', 'Ada', 'now')",
            [person],
        );
    }

    /// The policy a sync pass would store for `person`.
    fn policy(&self, person: &str, level: u8, repositories: Option<&[&str]>, read_at: &str) {
        let repositories = repositories.map(|list| serde_json::to_string(list).unwrap());
        self.sql(
            "INSERT INTO sync_telemetry (person_id, org_id, org_name, level, repositories, acknowledged_level, updated_at)
             VALUES (?1, ?2, 'Acme', ?3, ?4, 0, ?5)
             ON CONFLICT (person_id) DO UPDATE SET level = excluded.level, repositories = excluded.repositories,
               updated_at = excluded.updated_at",
            params![person, ORG, level, repositories, read_at],
        );
    }

    fn managed(level: u8) -> Self {
        let mac = Self::new();
        mac.sign_in(PERSON);
        mac.policy(PERSON, level, None, "read-1");
        mac
    }

    fn session(&self, id: &str, harness: &str, cwd: Option<&Path>, started: DateTime<Utc>) {
        self.sql(
            "INSERT INTO sessions(id, harness, label, status, metric_source, kind, cwd, started_at, provider_session_id)
             VALUES (?1, ?2, 'Chat', 'running', 'reported', 'direct', ?3, ?4, ?5)",
            params![id, harness, cwd.map(|path| path.to_string_lossy().into_owned()), started.to_rfc3339(), format!("native-{id}")],
        );
    }

    fn end(&self, id: &str, at: DateTime<Utc>) {
        self.sql("UPDATE sessions SET ended_at = ?2, status = 'stopped' WHERE id = ?1", params![id, at.to_rfc3339()]);
    }

    #[allow(clippy::too_many_arguments)]
    fn turn(&self, session: &str, harness: &str, at: DateTime<Utc>, output: i64, cache_read: Option<i64>, cost: Option<(i64, &str)>) -> i64 {
        let db = self.core.db.lock().unwrap();
        db.execute(
            "INSERT INTO usage_ledger (workspace_id, session_id, turn_id, uncached_input_tokens, cache_read_tokens, output_tokens,
               cost_microusd, cost_source, model, serving_model, harness, source, created_at)
             VALUES ('w', ?1, ?2, 100, ?3, ?4, ?5, ?6, 'claude-opus-5-5', 'claude-opus-5-5-20261101', ?7, ?8, ?9)",
            params![
                session,
                format!("turn-{}", self.sequence.fetch_add(1, Ordering::SeqCst)),
                cache_read,
                output,
                cost.map(|(value, _)| value),
                cost.map(|(_, source)| source),
                harness,
                format!("provider.{harness}"),
                at.to_rfc3339(),
            ],
        )
        .unwrap();
        db.last_insert_rowid()
    }

    fn entry(&self, session: &str, kind: &str, payload: Value, at: DateTime<Utc>) -> String {
        let sequence = self.sequence.fetch_add(1, Ordering::SeqCst);
        let id = format!("entry-{sequence}");
        self.sql(
            "INSERT INTO session_entries (id, session_id, sequence, kind, payload, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, session, i64::try_from(sequence).unwrap(), kind, payload.to_string(), at.to_rfc3339()],
        );
        id
    }

    /// A terminal session the importer found, with one turn.
    fn imported(&self, native: &str, agent: &str, at: DateTime<Utc>, output: i64) {
        self.sql(
            "INSERT OR IGNORE INTO agent_usage_sources (id, agent, provider, location_fingerprint, coverage_state, importer_version, created_at, updated_at)
             VALUES ('src', ?1, 'anthropic', 'fp', 'complete', '1', 'now', 'now')",
            [agent],
        );
        self.sql(
            "INSERT INTO agent_usage_sessions (id, source_id, native_session_id, agent, provider, started_at, ended_at, created_at, updated_at)
             VALUES (?1, 'src', ?1, ?2, 'anthropic', ?3, ?4, ?5, ?5)",
            params![native, agent, at.to_rfc3339(), (at + chrono::Duration::minutes(5)).to_rfc3339(), Utc::now().to_rfc3339()],
        );
        self.sql(
            "INSERT INTO agent_usage_observations (id, source_id, session_id, native_record_id, occurred_at, model, input_semantics,
               output_semantics, uncached_input_tokens, output_tokens, exact_total_formula, importer_version, created_at)
             VALUES (?1, 'src', ?2, ?1, ?3, 'claude-sonnet-5-5', 'x', 'x', 40, ?4, 'none', '1', 'now')",
            params![format!("obs-{native}"), native, (at + chrono::Duration::minutes(1)).to_rfc3339(), output],
        );
    }

    fn tick(&self, cloud: Option<&FakeIngest>, now: DateTime<Utc>) -> Tick {
        self.core.team_telemetry.signal().last_upload = None;
        tick(&self.core, cloud.map(|cloud| &cloud.config), &self.auth, now).unwrap()
    }

    /// The outbox as it would be sent, oldest first.
    fn outbox(&self) -> Vec<Value> {
        let db = self.core.db.lock().unwrap();
        let mut statement = db.prepare("SELECT payload FROM telemetry_outbox ORDER BY id").unwrap();
        let rows = statement.query_map([], |row| row.get::<_, String>(0)).unwrap();
        rows.map(|row| serde_json::from_str(&row.unwrap()).unwrap()).collect()
    }

    fn count(&self, table: &str) -> i64 {
        self.core.db.lock().unwrap().query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0)).unwrap()
    }

    fn state(&self) -> outbox::State {
        self.core.with_read(|db| outbox::state(db, PERSON)).unwrap().unwrap()
    }

    /// When the stored policy was last read, as a sync pass stamps it.
    fn policy_read_at(&self) -> String {
        self.core.db.lock().unwrap().query_row("SELECT updated_at FROM sync_telemetry WHERE person_id = ?1", [PERSON], |row| row.get(0)).unwrap()
    }
}

/// The capture level of an event as sent.
fn level_of(event: &Value) -> u8 {
    let kind = event["kind"].as_str().unwrap();
    [
        Kind::SessionStarted, Kind::SessionEnded, Kind::TurnUsage, Kind::QuotaReading, Kind::PresenceMinute,
        Kind::ToolCompleted, Kind::ApprovalDecided, Kind::PrLinked, Kind::TurnFailed, Kind::Prompt, Kind::Reply, Kind::ToolIo,
        Kind::RuleDelivered,
    ]
    .into_iter()
    .find(|known| known.as_str() == kind)
    .unwrap()
    .level()
}

fn kinds(events: &[Value]) -> Vec<String> {
    events.iter().map(|event| event["kind"].as_str().unwrap().to_owned()).collect()
}

fn of_kind<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|event| event["kind"] == kind).collect()
}

// Events.

#[test]
fn an_event_id_is_a_uuid_fixed_by_its_capture_and_source_row() {
    let id = event_id("capture-a", Kind::TurnUsage, "ledger:7");
    assert_eq!(id, event_id("capture-a", Kind::TurnUsage, "ledger:7"));
    assert_ne!(id, event_id("capture-a", Kind::TurnUsage, "ledger:8"));
    assert_ne!(id, event_id("capture-a", Kind::Prompt, "ledger:7"));
    assert_ne!(id, event_id("capture-b", Kind::TurnUsage, "ledger:7"), "another Mac's ledger row 7 is another turn");
    let parsed = uuid::Uuid::parse_str(&id).unwrap();
    assert_eq!(parsed.get_version_num(), 8);
    assert_eq!(id, id.to_lowercase());
}

#[test]
fn ids_and_harnesses_go_out_as_the_server_takes_them() {
    assert_eq!(wire_id("ses_01:a.b-c"), "ses_01:a.b-c");
    for odd in [".", "..", "", "has space", "path/with/slash", &"x".repeat(129)] {
        let sent = wire_id(odd);
        assert!(sent.starts_with("h:") && sent.len() == 34, "{odd:?} -> {sent}");
        assert_eq!(sent, wire_id(odd));
    }
    assert_eq!(wire_harness("claude"), Some("claude"));
    assert_eq!(wire_harness("opencode"), Some("opencode"));
    assert_eq!(wire_harness("gemini"), Some("gemini"));
    assert_eq!(wire_harness("antigravity-acp"), Some("antigravity"), "as Bridge stores it");
    assert_eq!(wire_harness("antigravity"), Some("antigravity"), "as the importer stores it");
    assert_eq!(wire_harness("my-registry-agent"), Some("other"));
    assert_eq!(wire_harness("shell"), None);
}

// The filter.

#[test]
fn the_filter_builds_each_kind_only_at_its_level_and_in_scope() {
    let telemetry = |level: u8, repositories: Option<Vec<&str>>| crate::cloud_sync::EffectiveTelemetry {
        org_id: Some(ORG.into()),
        org_name: Some("Acme".into()),
        level,
        repositories: repositories.map(|list| list.into_iter().map(str::to_owned).collect()),
    };
    let kinds = [Kind::TurnUsage, Kind::ToolCompleted, Kind::Prompt, Kind::Reply];
    for level in 0..=4_u8 {
        for scope in [None, Some(vec!["acme/*"]), Some(vec![])] {
            for repo in [Some("acme/api"), Some("other/repo"), None] {
                let policy = telemetry(level, scope.clone());
                for kind in kinds {
                    let in_scope = match (&scope, repo) {
                        (None, _) => true,
                        (Some(list), Some(repo)) => list.iter().any(|glob| *glob == "acme/*" && repo.starts_with("acme/")),
                        (Some(_), None) => false,
                    };
                    let expected = level >= kind.level() && level > 0 && (kind.level() < 2 || in_scope);
                    assert_eq!(admits(&policy, kind, repo), expected, "level {level} scope {scope:?} repo {repo:?} {kind:?}");
                }
            }
        }
    }
}

#[test]
fn text_loses_its_secrets_and_paths_and_is_capped() {
    let clean = clean_text(&format!("deploy with {KEY} please"), None).unwrap();
    assert!(!clean.text.contains(KEY), "{}", clean.text);
    assert!(clean.sanitized);
    let plain = clean_text("nothing secret here", None).unwrap();
    assert_eq!(plain.text, "nothing secret here");
    assert!(!plain.sanitized);

    let long = "é".repeat(MAX_TEXT_BYTES); // two bytes each
    let capped = clean_text(&long, None).unwrap().text;
    assert!(capped.len() <= MAX_TEXT_BYTES && capped.len() > MAX_TEXT_BYTES - 2);
    assert!(capped.chars().all(|char| char == 'é'));

    let paths = Paths { workspace: Some("/Users/ada/work/api".into()), home: Some("/Users/ada".into()) };
    let shown = clean_text("error in /Users/ada/work/api/src/main.rs, see /Users/ada/notes.md", Some(&paths)).unwrap().text;
    assert_eq!(shown, "error in ./src/main.rs, see ~/notes.md");
    assert_eq!(clean_text("   ", None), None);
}

#[test]
fn tool_kinds_and_decisions_are_named_as_the_contract_names_them() {
    let cases = [
        ("mcp__github__create_issue", json!({}), ("mcp", Some("github"))),
        ("Read", json!({ "data": { "server": "linear" } }), ("mcp", Some("linear"))),
        ("Task", json!({}), ("subagent", None)),
        ("Skill", json!({}), ("skill", None)),
        ("Bash", json!({}), ("builtin", None)),
    ];
    for (name, payload, (kind, server)) in cases {
        let (got_kind, got_server) = super::sources::tool_kind(name, &payload);
        assert_eq!((got_kind, got_server.as_deref()), (kind, server), "{name}");
    }
    let decision = |data: Value| super::sources::decision_of(&json!({ "data": data }));
    assert_eq!(decision(json!({ "decision": "accept", "resolvedBy": "human" })), Some("allow"));
    assert_eq!(decision(json!({ "decision": "acceptForSession", "resolvedBy": "human" })), Some("allow"));
    assert_eq!(decision(json!({ "decision": "decline", "resolvedBy": "human" })), Some("deny"));
    assert_eq!(decision(json!({ "decision": "cancel", "resolvedBy": "human" })), Some("deny"));
    assert_eq!(decision(json!({ "decision": "accept", "resolvedBy": "policy" })), Some("auto"));
    assert_eq!(decision(json!({ "decision": "accept", "failure": "gone" })), None);
}

// When it runs.

#[test]
fn signed_out_a_guest_or_level_0_builds_nothing_and_sends_nothing() {
    let cloud = FakeIngest::start();
    let mac = Mac::new();
    let busy = |mac: &Mac, minute: i64| {
        mac.session(&format!("s{minute}"), "claude", Some(&mac.acme), t(minute));
        mac.turn(&format!("s{minute}"), "claude", t(minute), 10, None, None);
        mac.entry(&format!("s{minute}"), "user.message", json!({ "text": "hi" }), t(minute));
    };
    assert_eq!(mac.tick(Some(&cloud), t(0)), Tick::Off);
    busy(&mac, 1);
    assert_eq!(mac.tick(Some(&cloud), t(2)), Tick::Off);
    // Signed in, but no organization manages them: a guest.
    mac.sign_in(PERSON);
    busy(&mac, 3);
    assert_eq!(mac.tick(Some(&cloud), t(4)), Tick::Off);
    // Managed, at Off.
    mac.policy(PERSON, 0, None, "read-1");
    busy(&mac, 5);
    assert_eq!(mac.tick(Some(&cloud), t(6)), Tick::Off);
    for table in ["telemetry_outbox", "team_telemetry_cursors", "team_telemetry_state"] {
        assert_eq!(mac.count(table), 0, "{table}");
    }
    assert_eq!(cloud.requests(), 0);
}

#[test]
fn nothing_from_before_capture_turned_on_is_ever_sent() {
    let mac = Mac::new();
    mac.sign_in(PERSON);
    mac.session("old", "claude", Some(&mac.acme), t(0));
    mac.turn("old", "claude", t(1), 10, None, None);
    mac.imported("terminal-old", "claude", t(1), 5);
    mac.policy(PERSON, 4, None, "read-1");
    assert!(matches!(mac.tick(None, t(10)), Tick::Capturing { enqueued: 0, .. }));
    // A row written late with an old time is still from before capture.
    mac.turn("old", "claude", t(5), 10, None, None);
    mac.turn("old", "claude", t(11), 20, None, None);
    mac.tick(None, t(12));
    let events = mac.outbox();
    assert_eq!(kinds(&events), ["turn.usage"]);
    assert_eq!(events[0]["tokens"]["output"], 20);
}

/// A day's work on every harness, after capture started at `t(0)`.
fn a_day(mac: &Mac) {
    for (index, harness) in ["claude", "codex", "opencode"].iter().enumerate() {
        let id = format!("chat-{harness}");
        let at = i64::try_from(index).unwrap() * 10 + 1;
        mac.session(&id, harness, Some(&mac.acme), t(at));
        mac.turn(&id, harness, t(at + 1), 500, Some(2000), Some((1234, "model_priced")));
        mac.entry(&id, "user.message", json!({ "text": format!("fix it, the key is {KEY}") }), t(at + 1));
        mac.entry(&id, "tool.started", json!({ "itemId": format!("item-{harness}"), "data": { "name": "Bash" } }), t(at + 2));
        mac.entry(&id, "tool.completed", json!({ "itemId": format!("item-{harness}"), "data": { "type": "tool_result", "is_error": true }, "text": format!("ls {}", mac.acme.display()) }), t(at + 2));
        mac.entry(&id, "permission.resolved", json!({ "data": { "decision": "decline", "resolvedBy": "human" } }), t(at + 3));
        mac.entry(&id, "error", json!({ "status": "failed", "text": format!("usage limit reached for {KEY}"), "data": { "failure": { "category": "usage_limit", "code": "billing_error", "explanation": "Upgrade your plan" } } }), t(at + 3));
        mac.entry(&id, "assistant.message", json!({ "text": "done" }), t(at + 4));
        mac.end(&id, t(at + 5));
    }
    mac.session("shell-1", "shell", Some(&mac.acme), t(40));
    mac.turn("shell-1", "shell", t(41), 1, None, None);
    mac.imported("terminal-1", "claude", t(42), 77);
}

#[test]
fn usage_sends_sessions_and_turns_on_every_harness_and_nothing_more() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    a_day(&mac);
    mac.tick(None, t(60));
    let events = mac.outbox();
    for harness in ["claude", "codex", "opencode"] {
        let mine: Vec<String> = events.iter().filter(|event| event["harness"] == harness && event["origin"] == "bridge").map(|event| event["kind"].as_str().unwrap().to_owned()).collect();
        assert_eq!(mine, ["session.started", "turn.usage", "session.ended"], "{harness}");
    }
    let terminal: Vec<&Value> = events.iter().filter(|event| event["origin"] == "import").collect();
    assert_eq!(kinds(&terminal.iter().map(|event| (*event).clone()).collect::<Vec<_>>()), ["session.started", "turn.usage", "session.ended"]);
    assert_eq!(terminal[1]["session_id"], "terminal-1");
    assert_eq!(terminal[1]["tokens"], json!({ "uncached_input": 40, "output": 77 }));
    // The importer stores no price: list price, 40 input at $2/M and 77 output at $10/M (#1540).
    assert_eq!(terminal[1]["cost"], json!({ "estimated_microusd": 850, "price_source": "model_priced" }));
    assert!(terminal.iter().all(|event| event.get("repo").is_none()));

    let turn = of_kind(&events, "turn.usage").into_iter().find(|event| event["harness"] == "claude").unwrap();
    assert_eq!(turn["tokens"], json!({ "uncached_input": 100, "cache_read": 2000, "output": 500 }));
    assert_eq!(turn["cost"], json!({ "estimated_microusd": 1234, "price_source": "model_priced" }));
    assert_eq!(turn["repo"], "acme/api");
    assert_eq!(turn["billing_mode"], "unknown");
    assert_eq!(turn["model"], "claude-opus-5-5");
    assert!(turn["turn_id"].as_str().unwrap().starts_with("turn-"));
    assert!(events.iter().all(|event| event["harness"] != "shell"));

    let all = serde_json::to_string(&events).unwrap();
    for absent in ["\"failure\"", "\"tool\"", "\"text\"", "\"approval\"", "\"pr\"", "person_id", "org_id", "device_id", mac.dir.path().to_str().unwrap(), "bridge/"] {
        assert!(!all.contains(absent), "{absent} in {all}");
    }
}

#[test]
fn a_turn_bridge_ran_is_never_counted_again_from_its_transcript() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    mac.turn("chat", "claude", t(2), 50, None, None);
    // The importer also read the transcript Bridge's own run wrote.
    mac.imported("native-chat", "claude", t(2), 50);
    mac.tick(None, t(10));
    let turns = of_kind(&mac.outbox(), "turn.usage").into_iter().cloned().collect::<Vec<_>>();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["origin"], "bridge");
}

#[test]
fn each_level_adds_its_own_kinds_with_secrets_stripped() {
    let expected = [
        (2, vec!["tool.completed", "approval.decided", "turn.failed"]),
        (3, vec!["prompt", "tool.completed", "approval.decided", "turn.failed"]),
        (4, vec!["prompt", "tool.completed", "tool.io", "approval.decided", "turn.failed", "reply"]),
    ];
    for (level, extra) in expected {
        let mac = Mac::managed(level);
        mac.tick(None, t(0));
        a_day(&mac);
        mac.tick(None, t(60));
        let events = mac.outbox();
        let claude: Vec<String> = events
            .iter()
            .filter(|event| event["harness"] == "claude" && event["origin"] == "bridge")
            .map(|event| event["kind"].as_str().unwrap().to_owned())
            .filter(|kind| !matches!(kind.as_str(), "session.started" | "session.ended" | "turn.usage"))
            .collect();
        assert_eq!(claude, extra, "level {level}");
        let tool = of_kind(&events, "tool.completed")[0];
        assert_eq!(tool["tool"], json!({ "name": "Bash", "kind": "builtin", "success": false }));
        assert_eq!(of_kind(&events, "approval.decided")[0]["approval"], json!({ "decision": "deny" }));
        assert_eq!(of_kind(&events, "turn.failed")[0]["failure"], json!({ "reason": "usage_limit" }));
        let all = serde_json::to_string(&events).unwrap();
        assert!(!all.contains(KEY), "level {level} sent the key");
        for private in ["usage limit reached", "billing_error", "Upgrade your plan"] {
            assert!(!all.contains(private), "level {level} sent the failure's own words: {private}");
        }
        assert!(!all.contains(mac.dir.path().to_str().unwrap()), "level {level} sent a path");
        if level >= 3 {
            let prompt = of_kind(&events, "prompt")[0];
            assert!(prompt["text"].as_str().unwrap().starts_with("fix it, the key is "));
            assert_eq!(mac.state().sanitized, 3, "one per harness");
        }
        if level == 4 {
            assert_eq!(of_kind(&events, "tool.io")[0]["text"], "ls .");
            assert_eq!(of_kind(&events, "reply")[0]["text"], "done");
        }
    }
}

#[test]
fn a_failed_turn_is_sent_once_with_why_and_nothing_else_is_a_failed_turn() {
    let mac = Mac::managed(2);
    mac.tick(None, t(0));
    mac.session("codex", "codex", Some(&mac.acme), t(1));
    mac.session("claude", "claude", Some(&mac.acme), t(1));
    // Codex writes one failure as an error and again as the failed turn.
    let typed = json!({ "message": "You've hit your usage limit.", "codexErrorInfo": "usageLimitExceeded" });
    mac.entry("codex", "error", json!({ "status": "failed", "text": "You've hit your usage limit.", "data": { "error": typed, "willRetry": false, "threadId": "x", "turnId": "turn-1" } }), t(2));
    mac.entry("codex", "error", json!({ "status": "failed", "text": "You've hit your usage limit.", "data": { "threadId": "x", "turn": { "id": "turn-1", "error": typed } } }), t(2));
    // An entry from before Bridge stamped the class is read by the classifier.
    mac.entry("claude", "error", json!({ "status": "failed", "text": "Invalid API key · Please run /login", "data": { "is_error": true } }), t(3));
    mac.entry("claude", "error", json!({ "status": "failed", "text": "Something odd", "data": { "failure": { "category": "a_class_from_the_future" } } }), t(4));
    let failure = |category: &str| json!({ "category": category });
    for (payload, why) in [
        (json!({ "status": "retrying", "data": { "willRetry": true, "failure": failure("connection") } }), "the provider retries it"),
        (json!({ "status": "failed", "data": { "willRetry": true, "failure": failure("connection") } }), "Bridge retries it"),
        (json!({ "status": "failed", "data": { "subagent": { "id": "s" }, "failure": failure("auth") } }), "a subagent's"),
        (json!({ "status": "warning", "data": { "failure": failure("unknown") } }), "a warning"),
        (json!({ "status": "rejected", "data": { "failure": failure("auth") } }), "a message never sent"),
        (json!({ "status": "failed", "data": { "failure": failure("aborted") } }), "someone stopped it"),
    ] {
        assert_eq!(super::sources::failure_of("claude", &payload), None, "{why}");
        mac.entry("claude", "error", payload, t(5));
    }
    mac.tick(None, t(10));
    let events = mac.outbox();
    let failed: Vec<(&str, &str, Option<&str>)> = of_kind(&events, "turn.failed")
        .into_iter()
        .map(|event| (event["session_id"].as_str().unwrap(), event["failure"]["reason"].as_str().unwrap(), event["turn_id"].as_str()))
        .collect();
    assert_eq!(failed, [("codex", "usage_limit", Some("turn-1")), ("claude", "auth", None), ("claude", "unknown", None)]);
    assert!(of_kind(&events, "turn.failed").iter().all(|event| event["harness"] == event["session_id"] && event["failure"].as_object().unwrap().len() == 1));
}

#[test]
fn outside_the_scope_a_session_sends_usage_only() {
    let mac = Mac::new();
    mac.sign_in(PERSON);
    mac.policy(PERSON, 4, Some(&["acme/*"]), "read-1");
    mac.tick(None, t(0));
    mac.session("in", "claude", Some(&mac.acme), t(1));
    mac.session("out", "claude", Some(&mac.other), t(1));
    mac.session("nowhere", "claude", None, t(1));
    for id in ["in", "out", "nowhere"] {
        mac.turn(id, "claude", t(2), 5, None, None);
        mac.entry(id, "user.message", json!({ "text": "hello" }), t(2));
        mac.entry(id, "error", json!({ "status": "failed", "data": { "failure": { "category": "auth" } } }), t(3));
    }
    mac.tick(None, t(10));
    let events = mac.outbox();
    let session = |event: &Value| event["session_id"].as_str().unwrap().to_owned();
    let prompts: Vec<String> = of_kind(&events, "prompt").into_iter().map(session).collect();
    assert_eq!(prompts, ["in"]);
    let failed: Vec<String> = of_kind(&events, "turn.failed").into_iter().map(session).collect();
    assert_eq!(failed, ["in"]);
    let turns: Vec<String> = of_kind(&events, "turn.usage").into_iter().map(session).collect();
    assert_eq!(turns, ["in", "out", "nowhere"]);
    assert_eq!(of_kind(&events, "turn.usage")[1]["repo"], "other/repo");
}

#[test]
fn lowering_the_level_or_narrowing_the_scope_purges_the_outbox_first() {
    let mac = Mac::managed(3);
    mac.tick(None, t(0));
    a_day(&mac);
    mac.tick(None, t(60));
    assert!(kinds(&mac.outbox()).contains(&"prompt".to_owned()));
    mac.policy(PERSON, 1, None, "read-2");
    mac.tick(None, t(61));
    assert!(mac.outbox().iter().all(|event| level_of(event) == 1));

    let mac = Mac::managed(4);
    mac.tick(None, t(0));
    a_day(&mac);
    mac.tick(None, t(60));
    mac.policy(PERSON, 4, Some(&["other/*"]), "read-2");
    mac.tick(None, t(61));
    let events = mac.outbox();
    assert!(events.iter().all(|event| level_of(event) == 1));
    assert!(!of_kind(&events, "turn.usage").is_empty());
}

#[test]
fn level_0_forgets_everything_and_raising_it_again_starts_from_then() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.session("a", "claude", Some(&mac.acme), t(1));
    mac.tick(None, t(2));
    assert_eq!(mac.outbox().len(), 1);
    mac.policy(PERSON, 0, None, "read-2");
    mac.tick(None, t(3));
    assert_eq!(mac.count("telemetry_outbox"), 0);
    mac.turn("a", "claude", t(4), 9, None, None);
    mac.policy(PERSON, 1, None, "read-3");
    mac.tick(None, t(5));
    mac.turn("a", "claude", t(6), 11, None, None);
    mac.tick(None, t(7));
    let turns = of_kind(&mac.outbox(), "turn.usage").into_iter().map(|event| event["tokens"]["output"].clone()).collect::<Vec<_>>();
    assert_eq!(turns, [json!(11)]);
}

#[test]
fn the_cap_drops_transcripts_then_prompts_then_activity_never_usage() {
    let mac = Mac::managed(4);
    mac.tick(None, t(0));
    let db = mac.core.db.lock().unwrap();
    let insert = |level: u8, n: usize| {
        for index in 0..n {
            db.execute(
                "INSERT INTO telemetry_outbox (event_id, person_id, org_id, level, payload, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'now')",
                params![format!("{level}-{index}"), PERSON, ORG, level, "x".repeat(100)],
            )
            .unwrap();
        }
    };
    for level in [1, 2, 3, 4] {
        insert(level, 10);
    }
    let level_counts = |db: &rusqlite::Connection| -> Vec<i64> {
        (1..=4).map(|level| db.query_row("SELECT COUNT(*) FROM telemetry_outbox WHERE level = ?1", [level], |row| row.get(0)).unwrap()).collect()
    };
    outbox::enforce_cap(&db, 2500).unwrap();
    assert_eq!(level_counts(&db), [10, 10, 5, 0]);
    outbox::enforce_cap(&db, 500).unwrap();
    assert_eq!(level_counts(&db), [10, 0, 0, 0]);
}

#[test]
fn rows_of_another_person_are_dropped_before_any_upload() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.sql(
        "INSERT INTO telemetry_outbox (event_id, person_id, org_id, level, payload, created_at) VALUES ('x', 'user_bob', ?1, 1, '{}', 'now')",
        [ORG],
    );
    mac.tick(None, t(1));
    assert_eq!(mac.count("telemetry_outbox"), 0);
}

#[test]
fn plan_readings_are_sent_on_change_at_most_every_15_minutes() {
    use bridge_protocol::messages::{UsageMetric, UsageMetricStatus, UsageQuotaWindow};
    let mac = Mac::managed(1);
    let cache = |mac: &Mac, at: DateTime<Utc>, used: f64| {
        let window = |id: &str, used: f64| UsageQuotaWindow {
            id: id.into(),
            label: id.into(),
            used_percent: UsageMetric { value: Some(used), source: None, status: UsageMetricStatus::Current },
            resets_at: Some(t(0).timestamp() + 3600),
            window_minutes: None,
        };
        let usage = crate::provider_usage::AccountUsage {
            plan: Some("max".into()),
            observed_at: at.timestamp(),
            windows: vec![window("session", used), window("weekly", 10.0), window("weekly-opus", 3.0), window("hourly", 1.0)],
            ..Default::default()
        };
        let payload = serde_json::to_string(&crate::usage_overview::CachedProvider { usage: Some(usage), error: None }).unwrap();
        mac.sql(
            "INSERT INTO configuration_entries(kind, id, payload, created_at, updated_at) VALUES ('usage_overview', 'claude', ?1, 'now', 'now')
             ON CONFLICT(kind, id) DO UPDATE SET payload = excluded.payload",
            [payload],
        );
    };
    cache(&mac, t(0), 40.0);
    mac.tick(None, t(0));
    assert!(mac.outbox().is_empty(), "the reading at capture start is the baseline");
    cache(&mac, t(5), 41.0);
    mac.tick(None, t(5));
    assert!(mac.outbox().is_empty(), "changed, but within 15 minutes");
    cache(&mac, t(16), 45.0);
    mac.tick(None, t(16));
    let events = mac.outbox();
    assert_eq!(kinds(&events), ["quota.reading"]);
    assert_eq!(events[0]["harness"], "claude");
    assert_eq!(events[0]["quota"]["window"], "5h");
    assert_eq!(events[0]["quota"]["used_percent"], 45.0);
    assert_eq!(events[0]["quota"]["plan"], "max");
    assert!(events[0]["quota"]["resets_at"].as_str().unwrap().ends_with('Z'));
    cache(&mac, t(40), 45.0);
    mac.tick(None, t(40));
    assert_eq!(mac.outbox().len(), 1, "unchanged readings are not sent again");
}

#[test]
fn active_minutes_go_once_their_hour_has_ended() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.session("chat", "codex", Some(&mac.acme), t(1));
    for minute in [1, 2, 30] {
        mac.sql("INSERT INTO human_activity_chats (minute, session_id) VALUES (?1, 'chat')", [t(minute).timestamp() / 60]);
    }
    mac.tick(None, t(45));
    assert!(of_kind(&mac.outbox(), "presence.minute").is_empty());
    mac.tick(None, t(61));
    let minutes = mac.outbox().into_iter().filter(|event| event["kind"] == "presence.minute").collect::<Vec<_>>();
    assert_eq!(minutes.len(), 3);
    assert!(minutes.iter().all(|event| event["harness"] == "codex"));
    mac.tick(None, t(130));
    assert_eq!(of_kind(&mac.outbox(), "presence.minute").len(), 3);
}

#[test]
fn a_linked_pull_request_is_sent_again_only_when_its_state_changes() {
    let mac = Mac::managed(2);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    let link = |state: &str, at: DateTime<Utc>| {
        mac.sql(
            "INSERT INTO session_pull_requests (session_id, workspace_id, repo_host, repo_owner, repo_name, number, url, title,
               head_branch, head_sha, attribution, snapshot, fetched_at, created_at)
             VALUES ('chat', 'w', 'github.com', 'Acme', 'API', 7, 'u', 't', 'feature/secret-branch', 'sha', 'opened', ?1, ?2, ?2)
             ON CONFLICT DO UPDATE SET snapshot = excluded.snapshot, fetched_at = excluded.fetched_at",
            params![json!({ "state": state }).to_string(), at.to_rfc3339()],
        );
    };
    link("open", t(2));
    mac.tick(None, t(3));
    link("open", t(4));
    mac.tick(None, t(5));
    link("merged", t(6));
    mac.tick(None, t(7));
    let prs: Vec<Value> = of_kind(&mac.outbox(), "pr.linked").into_iter().map(|event| event["pr"].clone()).collect();
    assert_eq!(prs, [json!({ "repo": "acme/api", "number": 7, "state": "open" }), json!({ "repo": "acme/api", "number": 7, "state": "merged" })]);
    assert!(!serde_json::to_string(&mac.outbox()).unwrap().contains("secret-branch"));
}

#[test]
fn a_reviewed_pull_request_carries_its_findings_and_an_unreviewed_one_none() {
    let mac = Mac::managed(2);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    let link = |number: i64, at: DateTime<Utc>| {
        mac.sql(
            "INSERT INTO session_pull_requests (session_id, workspace_id, repo_host, repo_owner, repo_name, number, url, title,
               head_branch, head_sha, attribution, snapshot, fetched_at, created_at)
             VALUES ('chat', 'w', 'github.com', 'Acme', 'API', ?1, 'u', 't', 'b', 'sha', 'opened', ?2, ?3, ?3)
             ON CONFLICT DO UPDATE SET snapshot = excluded.snapshot, fetched_at = excluded.fetched_at",
            params![number, json!({ "state": "open" }).to_string(), at.to_rfc3339()],
        );
    };
    let job = |id: &str, number: i64, status: &str| {
        mac.sql(
            "INSERT INTO review_jobs (id, workspace_id, repo_owner, repo_name, pr_number, head_sha, trigger_kind, post_mode, harnesses,
               dedupe_key, publication_key, status, created_at)
             VALUES (?1, 'w', 'acme', 'api', ?2, 'sha', 'manual', 'draft', '[]', ?1, ?1, ?3, '2026-12-01T00:00:00Z')",
            params![id, number, status],
        );
        mac.sql(
            "INSERT INTO review_passes (id, job_id, harness, status, created_at) VALUES (?1 || '_pass', ?1, 'claude', 'done', '2026-12-01T00:00:00Z')",
            params![id],
        );
    };
    let finding = |id: &str, job: &str, fingerprint: &str, decision: &str| {
        mac.sql(
            "INSERT INTO review_findings (id, job_id, pass_id, path, line, side, severity, title, body, fingerprint, decision, created_at)
             VALUES (?1, ?2, ?2 || '_pass', 'src/a.rs', 1, 'RIGHT', 'major', 't', 'b', ?3, ?4, '2026-12-01T00:00:00Z')",
            params![id, job, fingerprint, decision],
        );
    };
    // PR 7: two finished reviews; one finding was found by both, one was dropped.
    job("j1", 7, "posted");
    job("j2", 7, "drafted");
    finding("f1", "j1", "same", "kept");
    finding("f2", "j2", "same", "pending");
    finding("f3", "j2", "other", "edited");
    finding("f4", "j2", "noise", "dropped");
    // PR 8: a review that never finished counts as no review.
    job("j3", 8, "failed");
    finding("f5", "j3", "x", "kept");
    link(7, t(2));
    link(8, t(2));
    mac.tick(None, t(3));
    let prs = |mac: &Mac| -> Vec<Value> { of_kind(&mac.outbox(), "pr.linked").into_iter().map(|event| event["pr"].clone()).collect() };
    assert_eq!(
        prs(&mac),
        [
            json!({ "repo": "acme/api", "number": 7, "state": "open", "findings": 2 }),
            json!({ "repo": "acme/api", "number": 8, "state": "open" }),
        ]
    );
    // A later review on PR 8 is a new event when Bridge next sees the PR.
    job("j4", 8, "posted");
    finding("f6", "j4", "y", "kept");
    link(8, t(4));
    mac.tick(None, t(5));
    assert_eq!(prs(&mac).last(), Some(&json!({ "repo": "acme/api", "number": 8, "state": "open", "findings": 1 })));
    assert_eq!(prs(&mac).len(), 3);
}

/// The person's directory: `owners` with the organization each belongs to.
fn directory(mac: &Mac, owners: &[(&str, &str)]) {
    let rows: Vec<crate::cloud_sync::store::CloudOwnerRow> = owners
        .iter()
        .map(|(owner, org)| crate::cloud_sync::store::CloudOwnerRow {
            owner_id: (*owner).into(),
            kind: "team".into(),
            name: (*owner).into(),
            org_id: Some((*org).into()),
            parent_owner_id: None,
            role: "member".into(),
            workos_organization_id: None,
        })
        .collect();
    let db = mac.core.db.lock().unwrap();
    let tx = db.unchecked_transaction().unwrap();
    crate::cloud_sync::store::replace_owners(&tx, PERSON, &rows, Utc::now()).unwrap();
    tx.commit().unwrap();
}

/// A memory packet that went to `session`, as its retrieval audit records it:
/// `team` rules an admin set, then one of the person's own.
fn packet_audit(mac: &Mac, id: &str, session: &str, team: usize, at: DateTime<Utc>) {
    let mut selected: Vec<Value> = (0..team)
        .map(|n| json!({ "id": format!("pbk_{n:03}"), "body": format!("Secret team body {n}"), "kind": "code_prefer", "reason": "your team's rule", "owner_id": "own_team" }))
        .collect();
    selected.push(json!({ "id": "mem_own", "body": "Personal fact", "kind": "fact", "reason": "you pinned this" }));
    let rules: Vec<Value> = (0..team).map(|n| json!({ "owner_id": "own_team", "record_id": format!("pbk_{n:03}") })).collect();
    mac.sql(
        "INSERT INTO memory_retrieval_audits (id, scope_key, recipient_session_id, objective_hash, candidate_count, selected_ids, exclusions,
           token_estimate, created_at, team_rules) VALUES (?1, 'account:local', ?2, 'h', 1, ?3, '[]', 10, ?4, ?5)",
        params![id, session, serde_json::to_string(&selected).unwrap(), at.to_rfc3339(), (team > 0).then(|| Value::Array(rules).to_string())],
    );
}

#[test]
fn a_packet_with_team_rules_sends_rule_delivered_at_level_two() {
    let mac = Mac::managed(2);
    directory(&mac, &[("own_team", ORG)]);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    packet_audit(&mac, "audit-1", "chat", 2, t(2));
    packet_audit(&mac, "audit-none", "chat", 0, t(3));
    mac.tick(None, t(4));
    mac.tick(None, t(5));
    let outbox = mac.outbox();
    let delivered = of_kind(&outbox, "rule.delivered");
    assert_eq!(delivered.len(), 1, "once per packet with team rules, never again: {delivered:?}");
    let event = delivered[0];
    assert_eq!(event["rules"], json!([{ "owner_id": "own_team", "record_id": "pbk_000" }, { "owner_id": "own_team", "record_id": "pbk_001" }]));
    assert_eq!(event["session_id"], "chat");
    assert_eq!(event["harness"], "claude");
    assert_eq!(event["repo"], "acme/api");
    assert!(!serde_json::to_string(&mac.outbox()).unwrap().contains("Secret team body"), "ids only, never the rule's words");
}

#[test]
fn rule_delivered_names_only_this_organizations_rules_and_owners_still_in_the_directory() {
    // Review of #1589: a person in two organizations got both's rules in one
    // packet, and every id went to the managing organization's collector.
    let mac = Mac::managed(2);
    directory(&mac, &[("own_team", ORG), ("own_beta_team", "org_beta")]);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    let mut rules: Vec<Value> =
        (0..40).map(|n| json!({ "owner_id": "own_beta_team", "record_id": format!("pbk_beta_{n:02}") })).collect();
    rules.push(json!({ "owner_id": "own_team", "record_id": "pbk_ours" }));
    rules.push(json!({ "owner_id": "own_left", "record_id": "pbk_left" }));
    mac.sql(
        "INSERT INTO memory_retrieval_audits (id, scope_key, recipient_session_id, objective_hash, candidate_count, selected_ids, exclusions,
           token_estimate, created_at, team_rules) VALUES ('audit-mixed', 'account:local', 'chat', 'h', 1, '[]', '[]', 10, ?1, ?2)",
        params![t(2).to_rfc3339(), Value::Array(rules).to_string()],
    );
    // Only another organization's rules, or an owner since left: nothing to send.
    mac.sql(
        "INSERT INTO memory_retrieval_audits (id, scope_key, recipient_session_id, objective_hash, candidate_count, selected_ids, exclusions,
           token_estimate, created_at, team_rules) VALUES ('audit-theirs', 'account:local', 'chat', 'h', 1, '[]', '[]', 10, ?1, ?2)",
        params![
            t(3).to_rfc3339(),
            json!([{ "owner_id": "own_beta_team", "record_id": "pbk_beta" }, { "owner_id": "own_left", "record_id": "pbk_left" }]).to_string()
        ],
    );
    mac.tick(None, t(4));
    let outbox = mac.outbox();
    let delivered = of_kind(&outbox, "rule.delivered");
    assert_eq!(delivered.len(), 1, "{delivered:?}");
    assert_eq!(delivered[0]["rules"], json!([{ "owner_id": "own_team", "record_id": "pbk_ours" }]), "the cap applies after the filter");
    assert!(!serde_json::to_string(&outbox).unwrap().contains("beta"));
}

#[test]
fn below_level_two_no_rule_delivered_is_sent() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    packet_audit(&mac, "audit-1", "chat", 3, t(2));
    mac.tick(None, t(3));
    assert!(of_kind(&mac.outbox(), "rule.delivered").is_empty());
    assert!(!of_kind(&mac.outbox(), "session.started").is_empty(), "usage still goes");
}

#[test]
fn rule_delivered_carries_at_most_32_rules() {
    let mac = Mac::managed(2);
    directory(&mac, &[("own_team", ORG)]);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    packet_audit(&mac, "audit-1", "chat", 40, t(2));
    mac.tick(None, t(3));
    let outbox = mac.outbox();
    let delivered = of_kind(&outbox, "rule.delivered");
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0]["rules"].as_array().unwrap().len(), 32);
    assert_eq!(level_of(delivered[0]), 2);

    let mut odd = Event::new(Kind::RuleDelivered, "k", t(0));
    odd.rules = Some(vec![DeliveredRule { owner_id: "own team".into(), record_id: "pbk_1".into() }]);
    assert!(odd.conformed(t(0)).is_none(), "an id the server would refuse leaves nothing worth sending");
}

#[test]
fn the_ledger_and_the_events_add_up_to_the_same_tokens_and_cost() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    let mut state: u64 = 42;
    let mut next = |below: u64| {
        state = state.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (state >> 33) % below
    };
    let sessions = [("a", "claude"), ("b", "codex"), ("c", "claude")];
    for (id, harness) in sessions {
        mac.session(id, harness, Some(&mac.acme), t(1));
    }
    for index in 0..200 {
        let (id, harness) = sessions[usize::try_from(next(3)).unwrap()];
        let cost = match next(3) {
            0 => None,
            1 => Some((i64::try_from(next(5000)).unwrap(), "model_priced")),
            _ => Some((i64::try_from(next(5000)).unwrap(), "provider_reported")),
        };
        mac.turn(id, harness, t(2 + index / 10), i64::try_from(next(10_000)).unwrap(), Some(i64::try_from(next(50_000)).unwrap()), cost);
    }
    for minute in [30, 31] {
        mac.tick(None, t(minute));
    }
    let events = mac.outbox();
    let turns = of_kind(&events, "turn.usage");
    assert_eq!(turns.len(), 200);
    let sum = |pick: &dyn Fn(&Value) -> Option<i64>| turns.iter().filter_map(|event| pick(event)).sum::<i64>();
    let db = mac.core.db.lock().unwrap();
    let ledger = |sql: &str| -> i64 { db.query_row(sql, [], |row| row.get(0)).unwrap() };
    assert_eq!(sum(&|event| event["tokens"]["output"].as_i64()), ledger("SELECT SUM(output_tokens) FROM usage_ledger"));
    assert_eq!(sum(&|event| event["tokens"]["cache_read"].as_i64()), ledger("SELECT SUM(cache_read_tokens) FROM usage_ledger"));
    assert_eq!(
        sum(&|event| event["cost"]["estimated_microusd"].as_i64()),
        ledger("SELECT COALESCE(SUM(cost_microusd), 0) FROM usage_ledger WHERE cost_source = 'model_priced'")
    );
    assert_eq!(
        sum(&|event| event["cost"]["reported_microusd"].as_i64()),
        ledger("SELECT COALESCE(SUM(cost_microusd), 0) FROM usage_ledger WHERE cost_source = 'provider_reported'")
    );
}

// Uploads.

fn queued(mac: &Mac, n: usize) {
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    for index in 0..n {
        mac.turn("chat", "claude", t(2) + chrono::Duration::seconds(i64::try_from(index).unwrap()), 1, None, None);
    }
}

#[test]
fn an_accepted_batch_leaves_the_outbox_and_a_large_outbox_goes_in_batches() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 600);
    let ended = mac.tick(Some(&cloud), t(30));
    assert!(matches!(ended, Tick::Capturing { uploaded: Some(upload::Ended::Done { sent: 601 }), .. }), "{ended:?}");
    assert_eq!(mac.count("telemetry_outbox"), 0);
    let batches = cloud.state.lock().unwrap().batches.iter().map(|batch| batch["events"].as_array().unwrap().len()).collect::<Vec<_>>();
    assert_eq!(batches, [500, 101]);
    assert!(cloud.state.lock().unwrap().batches.iter().all(|batch| batch["schema"] == 1));
    assert!(mac.state().last_upload_at.is_some());
    assert_eq!(super::telemetry_status(&mac.core).unwrap().pending, 0);
}

#[test]
fn telemetry_off_clears_the_outbox_and_stops_until_the_policy_is_read_again() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 3);
    cloud.reply_next(Reply::Refuse(409, "telemetry_off"));
    assert_eq!(mac.tick(Some(&cloud), t(5)), Tick::Paused);
    assert_eq!(mac.count("telemetry_outbox"), 0);
    queued_more(&mac, t(6));
    mac.entry("chat", "user.message", json!({ "text": "while paused" }), t(6));
    assert_eq!(mac.tick(Some(&cloud), t(7)), Tick::Paused);
    assert_eq!(mac.count("telemetry_outbox"), 0);
    assert_eq!(mac.count("team_telemetry_entry_log"), 0, "nothing piles up while paused");
    assert_eq!(cloud.uploads(), 1, "nothing is sent while paused");
    // The next sync pass reads the policy again: capture resumes from then.
    mac.policy(PERSON, 1, None, "read-2");
    mac.tick(Some(&cloud), t(8));
    queued_more(&mac, t(9));
    mac.tick(Some(&cloud), t(10));
    let sent = cloud.events();
    assert_eq!(sent.len(), 1, "only what happened after the policy came back: {sent:?}");
}

#[test]
fn an_off_answer_reads_the_policy_at_once() {
    for (status, code) in [(409, "telemetry_off"), (403, "not_managed")] {
        let cloud = FakeIngest::start();
        cloud.me(0);
        let mac = Mac::managed(1);
        mac.tick(None, t(0));
        queued(&mac, 2);
        mac.core.team_telemetry.take_woken();
        cloud.reply_next(Reply::Refuse(status, code));
        assert_eq!(mac.tick(Some(&cloud), t(5)), Tick::Paused, "{status}");
        assert_eq!(cloud.policy_reads(), 1, "{status}: read through the upload's own session");
        assert!(!mac.core.sync.take_woken(), "{status}: no sync pass for it");
        assert_eq!(crate::cloud_sync::effective_telemetry(&mac.core).unwrap().level, 0, "{status}: recorded");
        assert!(mac.core.team_telemetry.take_woken(), "{status}: the collector ticks again at once");
        assert_eq!(mac.tick(Some(&cloud), t(6)), Tick::Off, "{status}");
        for table in ["team_telemetry_state", "team_telemetry_cursors", "telemetry_outbox", "team_telemetry_entry_log"] {
            assert_eq!(mac.count(table), 0, "{status}: {table}");
        }
        assert_eq!(cloud.policy_reads(), 1, "{status}: off, nothing more is read");
    }
}

#[test]
fn only_an_off_answer_reads_the_policy() {
    let answers = [
        ("accepted", None),
        ("400", Some(Reply::Refuse(400, "bad_request"))),
        ("413", Some(Reply::Refuse(413, "body_too_large"))),
        ("503", Some(Reply::Refuse(503, "unavailable"))),
        ("408", Some(Reply::Refuse(408, "timeout"))),
        ("proxy 403", Some(Reply::Refuse(403, "forbidden"))),
        ("404", Some(Reply::Refuse(404, "not_found"))),
        ("401", Some(Reply::Refuse(401, "unauthorized"))),
        // Registers the Mac through /v1/me, as before, and records nothing.
        ("device_not_registered", Some(Reply::Refuse(403, "device_not_registered"))),
    ];
    for (label, reply) in answers {
        let cloud = FakeIngest::start();
        cloud.me(0);
        let mac = Mac::managed(1);
        mac.tick(None, t(0));
        queued(&mac, 2);
        mac.core.sync.take_woken();
        if let Some(reply) = reply {
            cloud.reply_next(reply);
        }
        let ended = mac.tick(Some(&cloud), t(5));
        assert!(matches!(ended, Tick::Capturing { uploaded: Some(_), .. }), "{label}: {ended:?}");
        assert_eq!(mac.policy_read_at(), "read-1", "{label}: the policy is not read again for an upload");
        assert!(!mac.core.sync.take_woken(), "{label}: no sync pass for an upload");
    }

    // Nobody answers at all.
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let nowhere = Config::parse(&format!("http://{}", closed.local_addr().unwrap())).unwrap();
    drop(closed);
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 2);
    mac.core.sync.take_woken();
    mac.core.team_telemetry.signal().last_upload = None;
    let ended = tick(&mac.core, Some(&nowhere), &mac.auth, t(5)).unwrap();
    assert!(matches!(ended, Tick::Capturing { uploaded: Some(upload::Ended::Backoff), .. }), "{ended:?}");
    assert_eq!(mac.policy_read_at(), "read-1");
    assert!(!mac.core.sync.take_woken(), "unreachable: no sync pass");
}

#[test]
fn an_early_read_happens_at_most_once_every_five_minutes() {
    // The server's ingest says off while its /v1/me says on.
    let cloud = FakeIngest::start();
    cloud.me(1);
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 2);
    cloud.reply_next(Reply::Refuse(409, "telemetry_off"));
    assert_eq!(mac.tick(Some(&cloud), t(5)), Tick::Paused);
    assert_eq!(cloud.policy_reads(), 1);
    assert_ne!(mac.policy_read_at(), "read-1", "read again");
    // It says on: capture resumes, and is refused again.
    assert!(matches!(mac.tick(Some(&cloud), t(6)), Tick::Capturing { .. }));
    queued_more(&mac, t(7));
    cloud.reply_next(Reply::Refuse(409, "telemetry_off"));
    assert_eq!(mac.tick(Some(&cloud), t(8)), Tick::Paused);
    assert_eq!(cloud.policy_reads(), 1, "no second read within five minutes of the first");
    assert_eq!(mac.tick(Some(&cloud), t(9)), Tick::Paused, "paused until the policy is read again");
    // Sync's own pass reads it; five minutes after the first early read, a
    // refusal may read again.
    mac.policy(PERSON, 1, None, "read-3");
    assert!(matches!(mac.tick(Some(&cloud), t(10)), Tick::Capturing { .. }));
    queued_more(&mac, t(11));
    cloud.reply_next(Reply::Refuse(409, "telemetry_off"));
    assert_eq!(mac.tick(Some(&cloud), t(12)), Tick::Paused);
    assert_eq!(cloud.policy_reads(), 2);
}

#[test]
fn a_paused_collector_ticks_every_minute() {
    let runtime = TeamTelemetryRuntime::default();
    runtime.ticked(&Ok(Tick::Paused));
    assert_eq!(runtime.next_wait(), ON_TICK, "a new read of the policy resumes capture within a minute");
    runtime.ticked(&Ok(Tick::Off));
    assert_eq!(runtime.next_wait(), OFF_TICK);
    runtime.ticked(&Ok(Tick::Capturing { enqueued: 0, uploaded: None }));
    assert_eq!(runtime.next_wait(), ON_TICK);
    runtime.ticked(&Err(BridgeError::Invalid("no database".into())));
    assert_eq!(runtime.next_wait(), OFF_TICK);
}

#[test]
fn an_off_answer_for_an_old_capture_reads_nothing() {
    let cloud = FakeIngest::start();
    cloud.me(0);
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 1);
    mac.tick(None, t(2));
    let current = mac.state().capture_id;
    let waiting = mac.count("telemetry_outbox");
    cloud.reply_next(Reply::Refuse(409, "telemetry_off"));
    // The answer to an upload still out for a capture that has ended.
    let ended = upload::run(&upload::Upload {
        core: &mac.core,
        config: &cloud.config,
        auth: &mac.auth,
        person_id: PERSON,
        org_id: ORG,
        capture_id: "an-old-capture",
        policy_at: "read-1",
        deadline: None,
        max_batches: 1,
        read_policy_when_off: true,
    })
    .unwrap();
    assert_eq!(ended, upload::Ended::Paused);
    assert_eq!(cloud.policy_reads(), 0, "an old capture's answer reads nothing");
    assert_eq!(mac.state().capture_id, current);
    assert_eq!(mac.state().paused_policy_at, None, "and pauses nothing");
    assert_eq!(mac.count("telemetry_outbox"), waiting);
}

#[test]
fn a_flush_never_reads_the_policy_or_wakes_sync() {
    let cloud = FakeIngest::start();
    cloud.me(0);
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 1);
    mac.tick(None, t(2));
    mac.core.sync.take_woken();
    cloud.reply_next(Reply::Refuse(409, "telemetry_off"));
    assert_eq!(super::flush(&mac.core, Some(&cloud.config), &mac.auth, Duration::from_secs(2)).unwrap(), Some(upload::Ended::Paused));
    assert_eq!(mac.count("telemetry_outbox"), 0, "paused all the same");
    assert_eq!(cloud.policy_reads(), 0, "quitting reads nothing more");
    assert!(!mac.core.sync.take_woken(), "quitting starts no sync pass");

    let cloud = FakeIngest::start();
    cloud.me(0);
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 1);
    mac.core.sync.take_woken();
    cloud.reply_next(Reply::Refuse(403, "not_managed"));
    let flushed = super::flush_signing_out(&mac.core, Some(&cloud.config), &mac.auth, Duration::from_secs(2), t(2)).unwrap();
    assert_eq!(flushed, Some(upload::Ended::Paused));
    assert_eq!(mac.count("telemetry_outbox"), 0, "paused all the same");
    assert_eq!(cloud.policy_reads(), 0, "signing out reads nothing more");
    assert_eq!(mac.policy_read_at(), "read-1");
    assert!(!mac.core.sync.take_woken(), "signing out starts no sync pass");
}

fn queued_more(mac: &Mac, at: DateTime<Utc>) {
    mac.turn("chat", "claude", at, 2, None, None);
}

#[test]
fn a_refused_batch_is_halved_until_only_the_event_at_fault_goes_and_a_too_large_one_is_halved() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 3);
    // The server refuses the batch of 4 for one event, then its half, then
    // that event alone: only it is dropped.
    for _ in 0..3 {
        cloud.reply_next(Reply::Refuse(400, "bad_request"));
    }
    mac.tick(Some(&cloud), t(5));
    assert_eq!(mac.count("telemetry_outbox"), 0);
    assert_eq!(cloud.state.lock().unwrap().stored.len(), 3, "the other three still arrive");
    assert_eq!(cloud.requests(), 4, "4, 2, 1 refused, then the other three at once");
    assert_eq!(mac.state().last_error.as_deref(), Some("Bridge Cloud refused a batch of agent telemetry (bad_request)."));

    queued_more(&mac, t(6));
    queued_more(&mac, t(7));
    cloud.reply_next(Reply::Refuse(413, "body_too_large"));
    mac.tick(Some(&cloud), t(8));
    assert_eq!(mac.count("telemetry_outbox"), 0);
    let sizes = cloud.state.lock().unwrap().batches.iter().skip(1).map(|batch| batch["events"].as_array().unwrap().len()).collect::<Vec<_>>();
    assert_eq!(sizes, [1, 1], "halved from 2 to 1 and sent, then the other one");
    assert_eq!(mac.state().last_error, None, "the next clean pass clears the drop");
}

#[test]
fn a_timeout_a_proxy_refusal_or_a_missing_route_keeps_the_batch() {
    for (status, code) in [(408, "timeout"), (403, "forbidden"), (404, "not_found")] {
        let cloud = FakeIngest::start();
        let mac = Mac::managed(1);
        mac.tick(None, t(0));
        queued(&mac, 2);
        cloud.reply_next(Reply::Refuse(status, code));
        let ended = mac.tick(Some(&cloud), t(5));
        assert!(matches!(ended, Tick::Capturing { uploaded: Some(upload::Ended::Backoff), .. }), "{status}: {ended:?}");
        assert_eq!(mac.count("telemetry_outbox"), 3, "{status}");
    }
}

#[test]
fn a_row_that_does_not_read_back_is_dropped_and_the_rest_still_go() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.sql(
        "INSERT INTO telemetry_outbox (event_id, person_id, org_id, level, payload, created_at) VALUES ('broken', ?1, ?2, 1, 'not json', 'now')",
        params![PERSON, ORG],
    );
    queued(&mac, 2);
    let ended = mac.tick(Some(&cloud), t(5));
    assert!(matches!(ended, Tick::Capturing { uploaded: Some(upload::Ended::Done { sent: 3 }), .. }), "{ended:?}");
    assert_eq!(mac.count("telemetry_outbox"), 0);
}

#[test]
fn a_server_failure_keeps_the_rows_and_backs_off() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 2);
    cloud.reply_next(Reply::Refuse(503, "unavailable"));
    let ended = mac.tick(Some(&cloud), t(5));
    assert!(matches!(ended, Tick::Capturing { uploaded: Some(upload::Ended::Backoff), .. }));
    assert_eq!(mac.count("telemetry_outbox"), 3);
    let state = mac.state();
    assert_eq!(state.failures, 1);
    assert!(state.next_upload_at.unwrap() > Utc::now());
    let attempts: i64 = mac.core.db.lock().unwrap().query_row("SELECT MIN(attempt_count) FROM telemetry_outbox", [], |row| row.get(0)).unwrap();
    assert_eq!(attempts, 1);
    // Still waiting out the backoff: no request.
    mac.tick(Some(&cloud), Utc::now());
    assert_eq!(cloud.requests(), 1);
}

#[test]
fn a_busy_cloud_holds_the_batch_for_its_retry_after_and_says_it_is_busy() {
    // Retry-After as given, none (30 s), and one past the cap (10 min).
    for (retry_after, waits) in [(Some(42), 42), (None, 30), (Some(3600), 600)] {
        let cloud = FakeIngest::start();
        let mac = Mac::managed(1);
        mac.tick(None, t(0));
        queued(&mac, 2);
        cloud.reply_next(Reply::Busy(retry_after));
        let before = Utc::now();
        let ended = mac.tick(Some(&cloud), t(5));
        assert!(matches!(ended, Tick::Capturing { uploaded: Some(upload::Ended::Backoff), .. }), "{retry_after:?}: {ended:?}");
        assert_eq!(mac.count("telemetry_outbox"), 3, "{retry_after:?}: kept");
        assert!(cloud.state.lock().unwrap().stored.is_empty(), "{retry_after:?}: nothing stored");
        let state = mac.state();
        assert_eq!(state.last_error.as_deref(), Some(upload::BUSY), "{retry_after:?}");
        let next = state.next_upload_at.unwrap();
        let waited = (next - before).num_seconds();
        assert!((waits - 1..=waits + 1).contains(&waited), "{retry_after:?}: waits {waited} s");
        assert_eq!(cloud.uploads(), 1, "{retry_after:?}: one try, no halving");
    }
}

#[test]
fn a_batch_cloud_does_not_answer_in_time_goes_again_at_half_the_size() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 3);
    // Stored, but answered after the Mac's timeout.
    cloud.reply_next(Reply::Slow(Duration::from_secs(5)));
    let ended = mac.tick(Some(&cloud), t(5));
    assert!(matches!(ended, Tick::Capturing { uploaded: Some(upload::Ended::Done { sent: 4 }), .. }), "{ended:?}");
    assert_eq!(mac.count("telemetry_outbox"), 0);
    let sizes = cloud.state.lock().unwrap().batches.iter().map(|batch| batch["events"].as_array().unwrap().len()).collect::<Vec<_>>();
    assert_eq!(sizes, [4, 2, 2], "the timed-out batch of 4, then halves");
    assert_eq!(cloud.state.lock().unwrap().stored.len(), 4, "each event stored once");
    assert_eq!(mac.state().last_error, None);
}

#[test]
fn a_second_timeout_waits_and_says_cloud_is_busy_not_unreachable() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 3);
    cloud.reply_next(Reply::Slow(Duration::from_secs(5)));
    cloud.reply_next(Reply::Slow(Duration::from_secs(5)));
    let ended = mac.tick(Some(&cloud), t(5));
    assert!(matches!(ended, Tick::Capturing { uploaded: Some(upload::Ended::Backoff), .. }), "{ended:?}");
    assert_eq!(cloud.uploads(), 2, "4, then 2, then it waits");
    let state = mac.state();
    assert_eq!(state.last_error.as_deref(), Some(upload::BUSY));
    assert!(!state.last_error.unwrap().contains("could not reach"));
    assert_eq!(state.failures, 1);
    assert_eq!(mac.count("telemetry_outbox"), 4, "kept; resending is harmless");
}

#[test]
fn a_lost_answer_resends_after_a_restart_and_nothing_is_stored_twice() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 4);
    cloud.reply_next(Reply::StoreThenFail);
    mac.tick(Some(&cloud), t(5));
    assert_eq!(cloud.state.lock().unwrap().stored.len(), 5);
    let mac = mac.reopen();
    mac.sql("UPDATE team_telemetry_state SET next_upload_at = NULL", []);
    mac.tick(Some(&cloud), t(6));
    assert_eq!(mac.count("telemetry_outbox"), 0);
    let state = cloud.state.lock().unwrap();
    assert_eq!(state.stored.len(), 5, "nothing lost, nothing stored twice");
    assert_eq!(state.batches.len(), 2);
    assert_eq!(state.batches[0]["events"], state.batches[1]["events"]);
}

#[test]
fn an_upload_never_holds_the_database() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 2);
    mac.tick(None, t(3));
    cloud.state.lock().unwrap().hold = Some(Duration::from_millis(1500));
    let core = mac.core.clone();
    let config = cloud.config.clone();
    let uploading = std::thread::spawn(move || {
        let auth = FakeAuth { token: Mutex::new(Some("token".into())) };
        super::tick(&core, Some(&config), &auth, t(4)).unwrap()
    });
    while cloud.requests() == 0 {
        std::thread::sleep(Duration::from_millis(5));
    }
    let started = Instant::now();
    drop(mac.core.try_db().unwrap());
    assert!(started.elapsed() < Duration::from_millis(500), "the writer waited {:?}", started.elapsed());
    assert!(matches!(uploading.join().unwrap(), Tick::Capturing { uploaded: Some(upload::Ended::Done { sent: 3 }), .. }));
}

#[test]
fn the_quit_flush_returns_within_its_budget_whatever_the_server_does() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 2);
    mac.tick(None, t(3));
    cloud.state.lock().unwrap().hold = Some(Duration::from_secs(10));
    let started = Instant::now();
    let flushed = super::flush(&mac.core, Some(&cloud.config), &mac.auth, Duration::from_millis(800)).unwrap();
    assert!(started.elapsed() < Duration::from_secs(2), "took {:?}", started.elapsed());
    assert_eq!(flushed, Some(upload::Ended::Backoff));
    assert_eq!(mac.count("telemetry_outbox"), 3, "kept for the next run");
}

#[test]
fn the_status_names_the_level_scope_and_what_waits() {
    let mac = Mac::new();
    assert_eq!(super::telemetry_status(&mac.core).unwrap(), bridge_protocol::messages::TeamTelemetryStatus::default());
    mac.sign_in(PERSON);
    mac.policy(PERSON, 2, Some(&["acme/*"]), "read-1");
    mac.tick(None, t(0));
    queued(&mac, 2);
    mac.tick(None, t(3));
    let status = super::telemetry_status(&mac.core).unwrap();
    assert_eq!(status.level, 2);
    assert_eq!(status.scope.repositories, Some(vec!["acme/*".to_owned()]));
    assert_eq!(status.pending, 3);
    assert_eq!(status.last_upload_at, None);
    assert_eq!(status.last_error, None);
}

#[test]
fn my_usage_links_to_the_organization_that_records_the_person() {
    let recorded = |org_id: Option<&str>, level: u8| EffectiveTelemetry { org_id: org_id.map(str::to_owned), org_name: Some("Acme".into()), level, repositories: None };
    let console = Some("https://admin.example");
    assert_eq!(
        super::my_usage_url(console, &recorded(Some("org_0123abcd"), 1)),
        Some("https://admin.example/org_0123abcd/me".to_owned())
    );
    assert_eq!(super::my_usage_url(Some("https://admin.example/"), &recorded(Some("org_1"), 4)), Some("https://admin.example/org_1/me".to_owned()));
    assert_eq!(super::my_usage_url(console, &recorded(Some("org_1"), 0)), None, "nothing recorded: nothing to open");
    assert_eq!(super::my_usage_url(console, &recorded(None, 2)), None, "no managing organization");
    assert_eq!(super::my_usage_url(None, &recorded(Some("org_1"), 2)), None, "a build that does not know its console");
    for odd in ["org_1/../x", "org_1?y", "", "org 1"] {
        assert_eq!(super::my_usage_url(console, &recorded(Some(odd), 2)), None, "{odd:?}");
    }
}

// The review of #1451.

#[test]
fn two_macs_whose_rows_share_local_ids_never_share_an_event_id() {
    let cloud = FakeIngest::start();
    let ada = Mac::managed(4);
    let ben = Mac::new();
    ben.sign_in("user_ben");
    ben.policy("user_ben", 4, None, "read-1");
    for mac in [&ada, &ben] {
        mac.tick(None, t(0));
        mac.session("chat", "claude", Some(&mac.acme), t(1));
        mac.turn("chat", "claude", t(2), 7, None, None);
        mac.turn("chat", "claude", t(3), 9, None, None);
        mac.entry("chat", "user.message", json!({ "text": "hello" }), t(3));
        for minute in [2, 3] {
            mac.sql("INSERT INTO human_activity_chats (minute, session_id) VALUES (?1, 'chat')", [t(minute).timestamp() / 60]);
        }
    }
    let mut sent = 0;
    for mac in [&ada, &ben] {
        mac.tick(None, t(61));
        sent += mac.count("telemetry_outbox");
        mac.tick(Some(&cloud), t(62));
        assert_eq!(mac.count("telemetry_outbox"), 0);
    }
    // Same ledger ids, entry ids, session ids and active minutes on both:
    // a start, two turns, a prompt and two minutes each.
    assert_eq!(sent, 2 * 6);
    assert_eq!(i64::try_from(cloud.state.lock().unwrap().stored.len()).unwrap(), sent, "every event of both people is stored");
}

#[test]
fn nothing_done_while_signed_out_is_sent_after_signing_back_in() {
    let mac = Mac::managed(3);
    mac.tick(None, t(0));
    crate::bridge_account::clear_user(&mac.core.db.lock().unwrap()).unwrap();
    assert_eq!(mac.count("team_telemetry_state"), 0, "signing out forgets the capture at once");
    mac.session("personal", "claude", Some(&mac.other), t(1));
    mac.turn("personal", "claude", t(2), 5, None, None);
    mac.entry("personal", "user.message", json!({ "text": "PERSONAL: my side project" }), t(2));
    mac.sign_in(PERSON);
    mac.tick(None, t(3));
    mac.turn("personal", "claude", t(4), 6, None, None);
    mac.tick(None, t(5));
    let events = mac.outbox();
    assert_eq!(kinds(&events), ["turn.usage"], "only what came after the new capture");
    assert!(!serde_json::to_string(&events).unwrap().contains("PERSONAL"));

    // Signed out without the sign-out call (the row just went): the next
    // tick forgets everything too.
    mac.sql("DELETE FROM bridge_account", []);
    assert_eq!(mac.tick(None, t(6)), Tick::Off);
    for table in ["telemetry_outbox", "team_telemetry_cursors", "team_telemetry_state", "team_telemetry_entry_log"] {
        assert_eq!(mac.count(table), 0, "{table}");
    }
}

#[test]
fn a_sign_in_that_ran_out_leaves_no_gap_once_the_person_is_back() {
    let mac = Mac::managed(3);
    let expire = |mac: &Mac, at| crate::bridge_account::expire_user(&mac.core.db.lock().unwrap(), at).unwrap();
    mac.tick(None, t(0));
    let since = mac.state().capture_since;
    expire(&mac, t(1));
    mac.session("chat", "claude", Some(&mac.acme), t(2));
    mac.turn("chat", "claude", t(3), 5, None, None);
    assert_eq!(mac.tick(None, t(4)), Tick::Off, "nothing is built or sent while signed out");
    assert_eq!(mac.count("telemetry_outbox"), 0);
    // Bridge is restarted, as it is by an update.
    let mac = mac.reopen();
    assert_eq!(mac.tick(None, t(5)), Tick::Off);
    mac.sign_in(PERSON);
    mac.tick(None, t(6));
    assert_eq!(mac.state().capture_since, since, "the same capture goes on");
    assert!(!mac.state().held);
    assert!(kinds(&mac.outbox()).contains(&"turn.usage".to_owned()), "{:?}", kinds(&mac.outbox()));

    // The next time someone else signs in: nothing of either crosses over.
    expire(&mac, t(7));
    mac.turn("chat", "claude", t(8), 6, None, None);
    mac.sign_in("user_ben");
    mac.policy("user_ben", 3, None, "read-1");
    mac.tick(None, t(9));
    assert!(mac.outbox().is_empty());
    mac.sign_in(PERSON);
    mac.tick(None, t(10));
    assert_eq!(mac.state().capture_since, t(10));
}

#[test]
fn a_capture_does_not_wait_longer_than_a_week() {
    let late = t(1) + chrono::Duration::days(outbox::HOLD_DAYS) + chrono::Duration::minutes(1);
    for tick_while_signed_out in [true, false] {
        let mac = Mac::managed(1);
        mac.tick(None, t(0));
        crate::bridge_account::expire_user(&mac.core.db.lock().unwrap(), t(1)).unwrap();
        mac.session("chat", "claude", Some(&mac.acme), t(2));
        mac.turn("chat", "claude", t(3), 5, None, None);
        if tick_while_signed_out {
            mac.tick(None, late);
            assert_eq!(mac.count("team_telemetry_state"), 0);
        }
        mac.sign_in(PERSON);
        mac.tick(None, late);
        assert_eq!(mac.state().capture_since, late);
        assert_eq!(mac.count("telemetry_outbox"), 0);
    }
}

#[test]
fn a_second_person_never_inherits_or_leaves_behind_a_capture() {
    let mac = Mac::managed(3);
    mac.tick(None, t(0));
    let first = mac.state().capture_since;
    // Ben signs in over Ada without a sign-out and works.
    mac.sign_in("user_ben");
    mac.policy("user_ben", 1, None, "read-1");
    mac.tick(None, t(5));
    mac.session("bens", "claude", Some(&mac.acme), t(6));
    mac.entry("bens", "user.message", json!({ "text": "BEN's prompt" }), t(6));
    mac.tick(None, t(7));
    assert_eq!(mac.core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM team_telemetry_state WHERE person_id = ?1", [PERSON], |row| row.get::<_, i64>(0)).unwrap(), 0);
    // Ada comes back: a new capture from now, nothing of Ben's.
    mac.sign_in(PERSON);
    mac.tick(None, t(10));
    assert!(mac.state().capture_since > first);
    mac.tick(None, t(11));
    assert!(!serde_json::to_string(&mac.outbox()).unwrap().contains("BEN"));
}

#[test]
fn a_workflow_progress_row_and_its_final_row_are_one_turn() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    mac.sql(
        "INSERT INTO usage_ledger (workspace_id, session_id, turn_id, output_tokens, harness, source, created_at)
         VALUES ('w', 'chat', 'step', 60, 'claude', 'provider.claude.progress', ?1)",
        [t(2).to_rfc3339()],
    );
    mac.tick(None, t(3));
    mac.sql("DELETE FROM usage_ledger WHERE source = 'provider.claude.progress'", []);
    mac.sql(
        "INSERT INTO usage_ledger (workspace_id, session_id, turn_id, output_tokens, harness, source, created_at)
         VALUES ('w', 'chat', 'step', 150, 'claude', 'provider.claude', ?1)",
        [t(4).to_rfc3339()],
    );
    mac.tick(None, t(5));
    let turns = of_kind(&mac.outbox(), "turn.usage").into_iter().map(|event| event["tokens"]["output"].clone()).collect::<Vec<_>>();
    assert_eq!(turns, [json!(150)]);
}

#[test]
fn sessions_bridge_runs_on_its_own_are_spend_but_never_the_persons_sessions() {
    let mac = Mac::managed(4);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    for (minute, (id, kind, parent)) in
        [("brief", "briefing", None), ("suggest", "suggestion", None), ("sub", "harness_subagent", Some("chat"))].into_iter().enumerate()
    {
        mac.sql(
            "INSERT INTO sessions(id, harness, label, status, metric_source, kind, cwd, started_at, parent_session_id)
             VALUES (?1, 'claude', 'Bg', 'running', 'reported', ?2, ?3, ?4, ?5)",
            params![id, kind, mac.acme.to_string_lossy(), t(1).to_rfc3339(), parent],
        );
        mac.turn(id, "claude", t(2), 3, None, None);
        mac.entry(id, "user.message", json!({ "text": "background prompt" }), t(2));
        let minute = t(2 + i64::try_from(minute).unwrap()).timestamp() / 60;
        mac.sql("INSERT INTO human_activity_chats (minute, session_id) VALUES (?1, ?2)", params![minute, id]);
        mac.end(id, t(3));
    }
    mac.tick(None, t(61));
    let events = mac.outbox();
    let with_session: Vec<String> = events.iter().filter_map(|event| event["session_id"].as_str()).map(str::to_owned).collect();
    assert!(with_session.iter().all(|id| id == "chat"), "{with_session:?}");
    assert_eq!(of_kind(&events, "turn.usage").len(), 3, "their turns still count as spend");
    assert!(of_kind(&events, "turn.usage").iter().all(|event| event.get("session_id").is_none()));
    assert!(of_kind(&events, "prompt").is_empty());
    assert!(of_kind(&events, "presence.minute").is_empty());
}

#[test]
fn a_tool_name_is_a_tool_name_never_a_command_line() {
    let mac = Mac::managed(2);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    let command = format!("cd {}/.worktrees/fix-billing && GITHUB_TOKEN=ghp_notreal cargo test 2>&1 | tail -5", mac.acme.display());
    mac.entry("chat", "tool.completed", json!({ "itemId": "background-task:b1", "title": command, "data": { "type": "tool_result" } }), t(2));
    mac.entry("chat", "tool.completed", json!({ "itemId": "x2", "title": "Read the file", "data": { "name": "Read /etc/hosts" } }), t(2));
    mac.entry("chat", "tool.completed", json!({ "itemId": "x3", "data": { "name": "mcp__linear__create_issue" } }), t(2));
    mac.tick(None, t(3));
    let tools: Vec<Value> = of_kind(&mac.outbox(), "tool.completed").into_iter().map(|event| event["tool"].clone()).collect();
    assert_eq!(
        tools,
        [
            json!({ "name": "command", "kind": "builtin", "success": true }),
            json!({ "kind": "builtin", "success": true }),
            json!({ "name": "mcp__linear__create_issue", "kind": "mcp", "mcp_server": "linear", "success": true }),
        ]
    );
}

#[test]
fn prompts_and_replies_carry_no_absolute_path() {
    let mac = Mac::managed(4);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    let home = std::env::var("HOME").unwrap();
    let prompt = format!("look at {}/src/main.rs and {home}/secret-notes/plan.md", mac.acme.display());
    mac.entry("chat", "user.message", json!({ "text": prompt }), t(2));
    mac.entry("chat", "assistant.message", json!({ "text": "fixed (see /etc/nginx/nginx.conf), docs at https://example.com/a/b" }), t(2));
    mac.tick(None, t(3));
    let events = mac.outbox();
    assert_eq!(of_kind(&events, "prompt")[0]["text"], "look at ./src/main.rs and ~/secret-notes/plan.md");
    assert_eq!(of_kind(&events, "reply")[0]["text"], "fixed (see …/nginx.conf), docs at https://example.com/a/b");
}

#[test]
fn deleting_the_newest_entries_never_hides_the_next_ones() {
    let mac = Mac::managed(3);
    mac.tick(None, t(0));
    mac.session("old", "claude", Some(&mac.acme), t(1));
    for _ in 0..5 {
        mac.entry("old", "user.message", json!({ "text": "worktree chat" }), t(1));
    }
    mac.tick(None, t(2));
    assert_eq!(of_kind(&mac.outbox(), "prompt").len(), 5);
    // Archiving the worktree deletes its entries, the newest in the table.
    mac.sql("DELETE FROM session_entries WHERE session_id = 'old'", []);
    mac.session("next", "claude", Some(&mac.acme), t(3));
    for n in 0..3 {
        mac.entry("next", "user.message", json!({ "text": format!("next {n}") }), t(3));
    }
    let reused: i64 = mac.core.db.lock().unwrap().query_row("SELECT MIN(rowid) FROM session_entries", [], |row| row.get(0)).unwrap();
    assert!(reused <= 5, "SQLite reused the deleted rowids ({reused})");
    mac.tick(None, t(4));
    let prompts: Vec<Value> = of_kind(&mac.outbox(), "prompt").into_iter().map(|event| event["text"].clone()).collect();
    assert_eq!(prompts[5..], [json!("next 0"), json!("next 1"), json!("next 2")]);
    assert_eq!(mac.count("team_telemetry_entry_log"), 0, "read log rows go");
}

/// A Claude Code transcript with one turn on each model, written where the
/// importer looks, after the capture started.
fn transcript_turns(dir: &Path, models: &[&str]) -> crate::usage_import::SourceEnv {
    let project = dir.join("claude/projects/proj");
    std::fs::create_dir_all(&project).unwrap();
    let lines: Vec<String> = models
        .iter()
        .enumerate()
        .map(|(index, model)| {
            crate::usage_import::claude::fixtures::assistant_line(
                "terminal-sess",
                &format!("msg_{index}"),
                &format!("req_{index}"),
                model,
                &t(10 + i64::try_from(index).unwrap()).to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                10,
                100,
                1000,
                50,
                "",
            )
        })
        .collect();
    std::fs::write(project.join("terminal-sess.jsonl"), lines.join("\n") + "\n").unwrap();
    crate::usage_import::SourceEnv {
        home: dir.join("home"),
        claude_config_dir: Some(dir.join("claude")),
        codex_home: Some(dir.join("codex")),
        xdg_data_home: Some(dir.join("xdg")),
    }
}

#[test]
fn a_turn_from_a_transcript_goes_at_list_price_whatever_the_persons_own_rates() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    // The person priced this model themselves; their organization still sees list price.
    crate::usage_pricing::set_price_override(&mac.core.db.lock().unwrap(), "claude-sonnet-5", 1, 1, Some(1), Some(1)).unwrap();
    let transcripts = tempfile::tempdir().unwrap();
    let env = transcript_turns(transcripts.path(), &["claude-sonnet-5", "claude-not-a-real-model"]);
    assert_eq!(super::scan_in_chunks(&mac.core, &env), 2, "imported through the importer, not by hand");
    mac.tick(None, t(60));
    let turns: Vec<Value> = mac.outbox().into_iter().filter(|event| event["kind"] == "turn.usage" && event["origin"] == "import").collect();
    assert_eq!(turns.len(), 2);
    let priced = turns.iter().find(|event| event["model"] == "claude-sonnet-5").unwrap();
    // 10 input at $2/M, 100 cache writes at $2.50/M, 1,000 cache reads at $0.20/M, 50 output at $10/M.
    assert_eq!(priced["cost"], json!({ "estimated_microusd": 970, "price_source": "model_priced" }));
    let unknown = turns.iter().find(|event| event["model"] == "claude-not-a-real-model").unwrap();
    assert!(unknown.get("cost").is_none(), "no rate, no price: {unknown}");
    assert!(unknown.get("tokens").is_some(), "its tokens still go");
}

#[test]
fn the_transcript_scan_never_holds_the_database_long() {
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests_on_disk(dir.path(), true));
    let project = dir.path().join("claude/projects/proj");
    std::fs::create_dir_all(&project).unwrap();
    let lines: Vec<String> = (0..10_000)
        .map(|index| {
            crate::usage_import::claude::fixtures::assistant_line(
                "sess-1",
                &format!("msg_{index}"),
                &format!("req_{index}"),
                "claude-sonnet-5",
                &format!("2026-12-08T{:02}:{:02}:03.000Z", index / 600 % 24, index / 10 % 60),
                10,
                100,
                1000,
                50,
                "",
            )
        })
        .collect();
    std::fs::write(project.join("sess-1.jsonl"), lines.join("\n") + "\n").unwrap();
    let env = crate::usage_import::SourceEnv {
        home: dir.path().join("home"),
        claude_config_dir: Some(dir.path().join("claude")),
        codex_home: Some(dir.path().join("codex")),
        xdg_data_home: Some(dir.path().join("xdg")),
    };
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let waiter = {
        let (core, done) = (core.clone(), done.clone());
        std::thread::spawn(move || {
            let mut longest = Duration::ZERO;
            while !done.load(Ordering::SeqCst) {
                let started = Instant::now();
                drop(core.db.lock().unwrap());
                longest = longest.max(started.elapsed());
                std::thread::sleep(Duration::from_millis(2));
            }
            longest
        })
    };
    let started = Instant::now();
    let imported = super::scan_in_chunks(&core, &env);
    let took = started.elapsed();
    done.store(true, Ordering::SeqCst);
    let longest = waiter.join().unwrap();
    eprintln!("scan imported {imported} in {took:?}; longest wait for the database {longest:?}");
    assert_eq!(imported, 10_000);
    // Against the scan's own time, so a loaded machine does not fail it: one
    // lock held for the whole scan would make a writer wait about all of it.
    assert!(longest < took / 4, "a writer waited {longest:?} of a {took:?} scan");
}

// The second review of #1451.

#[test]
fn a_capture_covers_everything_after_its_start_however_long_its_first_read_waits() {
    let mac = Mac::managed(4);
    {
        // A tick starts the capture, then scans the transcript backlog
        // before it first reads any source.
        let db = mac.core.db.lock().unwrap();
        let telemetry = effective_telemetry_in(&db).unwrap();
        assert!(begin_capture(&db, PERSON, &telemetry, t(0)).unwrap());
    }
    assert_eq!(mac.count("team_telemetry_cursors"), i64::try_from(Source::ALL.len() + 1).unwrap(), "every cursor and the policy start with the capture");
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    mac.turn("chat", "claude", t(1), 7, None, None);
    mac.entry("chat", "user.message", json!({ "text": "typed during the scan" }), t(1));
    mac.imported("terminal", "claude", t(1), 3);
    mac.tick(None, t(2));
    let events = mac.outbox();
    assert_eq!(of_kind(&events, "session.started").len(), 2, "{events:?}");
    assert_eq!(of_kind(&events, "turn.usage").len(), 2);
    assert_eq!(of_kind(&events, "prompt").len(), 1);
}

#[test]
fn a_chat_that_was_only_opened_starts_no_session() {
    let mac = Mac::managed(1);
    mac.session("chat", "claude", Some(&mac.acme), t(-60));
    mac.tick(None, t(0));
    mac.sql("UPDATE sessions SET listed_at = started_at, started_at = ?1", [t(1).to_rfc3339()]);
    mac.tick(None, t(2));
    assert!(of_kind(&mac.outbox(), "session.started").is_empty());

    mac.sql("UPDATE sessions SET listed_at = ?1", [t(3).to_rfc3339()]);
    mac.tick(None, t(4));
    let events = mac.outbox();
    let started = of_kind(&events, "session.started");
    assert_eq!(started.len(), 1, "its first message starts it: {events:?}");
    assert_eq!(started[0]["at"], wire_time(t(3)));
}

#[test]
fn signing_in_starts_the_capture_at_once_when_the_organization_already_records_them() {
    let mac = Mac::new();
    // A guest: nothing starts, nothing is written.
    mac.sign_in(PERSON);
    assert!(!begin_on_sign_in(&mac.core, &mac.core.db.lock().unwrap(), t(0)).unwrap());
    assert_eq!(mac.count("team_telemetry_state"), 0);
    assert!(!mac.core.team_telemetry.signal().woken);
    // Managed at level 3 here when they last signed in.
    mac.policy(PERSON, 3, None, "read-1");
    assert!(begin_on_sign_in(&mac.core, &mac.core.db.lock().unwrap(), t(1)).unwrap());
    assert!(mac.core.team_telemetry.signal().woken, "the collector reads it now, not after its idle wait");
    mac.session("chat", "claude", Some(&mac.acme), t(1) + chrono::Duration::seconds(1));
    mac.entry("chat", "user.message", json!({ "text": "a second after signing in" }), t(1) + chrono::Duration::seconds(1));
    mac.tick(None, t(2));
    assert_eq!(of_kind(&mac.outbox(), "prompt").len(), 1);
    assert_eq!(of_kind(&mac.outbox(), "session.started").len(), 1);
}

#[test]
fn a_tick_that_raced_a_sign_out_never_revives_its_capture() {
    let mac = Mac::managed(3);
    mac.tick(None, t(0));
    let capture = mac.state().capture_id;
    let telemetry = effective_telemetry_in(&mac.core.db.lock().unwrap()).unwrap();
    crate::bridge_account::clear_user(&mac.core.db.lock().unwrap()).unwrap();
    // The tick read the policy and a batch before the sign-out, and writes after it.
    let db = mac.core.db.lock().unwrap();
    assert!(!begin_capture(&db, PERSON, &telemetry, t(1)).unwrap(), "not signed in");
    let built = outbox::Built { event: super::event::Event::new(Kind::TurnUsage, "ledger:1", t(1)), sanitized: false };
    assert_eq!(outbox::commit(&db, PERSON, ORG, &capture, "ledger", "9", &[built], t(1)).unwrap(), 0);
    drop(db);
    for table in ["telemetry_outbox", "team_telemetry_cursors", "team_telemetry_state"] {
        assert_eq!(mac.count(table), 0, "{table}");
    }
}

#[test]
fn absolute_paths_leave_in_no_shape_the_review_found() {
    let shorten = |text: &str| clean_text(text, None).unwrap().text;
    for (text, sent) in [
        ("synced it with scp db:/srv/clients/acme-merger/dump.sql", "synced it with scp db:…/dump.sql"),
        ("rsync -a /src/x/ backup:/srv/clients/acme/", "rsync -a …/x backup:…/acme"),
        ("the deck is **/opt/clients/acme-merger/deck.key**", "the deck is **…/deck.key**"),
        ("see file:///opt/clients/acme-merger/plan.md", "see file://…/plan.md"),
        ("[plan](file:///opt/clients/acme-merger/plan.md)", "[plan](file://…/plan.md)"),
        ("open /Volumes/Client Share/acme-merger/term-sheet.pdf now", "open …/term-sheet.pdf now"),
        ("open \"/Volumes/Client Share/acme-merger/term-sheet.pdf\"", "open \"…/term-sheet.pdf\""),
        ("open '/Volumes/Client Share/acme-merger/term-sheet.pdf'", "open '…/term-sheet.pdf'"),
        ("open `/Volumes/Client Share/acme-merger/term-sheet.pdf`", "open `…/term-sheet.pdf`"),
        ("open /Volumes/Client\\ Share/acme-merger/term-sheet.pdf", "open …/term-sheet.pdf"),
        ("in /Users/Shared/My Client Files/acme/a.pdf", "in …/a.pdf"),
        ("cat: /Volumes/Google Drive/acme/x.csv: No such file", "cat: …/x.csv: No such file"),
        // Left alone: URLs, relative paths, prose and arithmetic.
        ("docs at https://example.com/a/b and http://localhost:8080/api/v1", "docs at https://example.com/a/b and http://localhost:8080/api/v1"),
        ("edit src/main.rs and ./tests/a.rs, 3/4 done, and/or later", "edit src/main.rs and ./tests/a.rs, 3/4 done, and/or later"),
        // A spaced word may be prose: it goes with the path rather than
        // leave a path behind.
        ("I edited /tmp/a/b and then src/c.rs", "I edited …/c.rs"),
        ("open /Volumes/client share/acme-merger/term-sheet.pdf now", "open …/term-sheet.pdf now"),
        ("open /Volumes/Client and Co/acme-merger/deck.pdf now", "open …/deck.pdf now"),
        ("see _/opt/clients/acme-merger/deck.key_ please", "see _…/deck.key_ please"),
        ("was ~~/opt/clients/acme-merger/deck.key~~", "was ~~…/deck.key~~"),
        ("gcc -I/opt/clients/acme-merger/include main.c", "gcc -I…/include main.c"),
        ("see file://localhost/opt/clients/acme-merger/plan.md", "see file://localhost…/plan.md"),
        ("run `cat /Volumes/client share/acme-merger/deck.pdf` now", "run `cat …/deck.pdf` now"),
        ("home is ~/notes/plan.md", "home is ~/notes/plan.md"),
        ("\"/ is the root\" and 'it's /'", "\"/ is the root\" and 'it's /'"),
    ] {
        assert_eq!(shorten(text), sent, "{text}");
    }
}

#[test]
fn signing_out_sends_what_was_captured_first_within_its_budget() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(3);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    mac.turn("chat", "claude", t(1), 7, None, None);
    mac.entry("chat", "user.message", json!({ "text": "TAIL-4410" }), t(1));
    // An earlier upload failed: the next would wait half an hour.
    mac.sql("UPDATE team_telemetry_state SET next_upload_at = ?1", [super::event::wire_time(Utc::now() + chrono::Duration::minutes(30))]);
    assert_eq!(super::flush(&mac.core, Some(&cloud.config), &mac.auth, Duration::from_secs(2)).unwrap(), None, "the quit flush waits");
    let flushed = super::flush_signing_out(&mac.core, Some(&cloud.config), &mac.auth, Duration::from_secs(2), t(2)).unwrap();
    assert_eq!(flushed, Some(upload::Ended::Done { sent: 3 }));
    crate::bridge_account::clear_user(&mac.core.db.lock().unwrap()).unwrap();
    let sent = serde_json::to_string(&cloud.state.lock().unwrap().batches).unwrap();
    assert!(sent.contains("TAIL-4410"), "{sent}");

    // A server that hangs never holds the sign-out past the budget.
    let slow = FakeIngest::start();
    let mac = Mac::managed(3);
    mac.tick(None, t(0));
    queued(&mac, 2);
    slow.state.lock().unwrap().hold = Some(Duration::from_secs(10));
    let started = Instant::now();
    let flushed = super::flush_signing_out(&mac.core, Some(&slow.config), &mac.auth, Duration::from_millis(800), t(3)).unwrap();
    assert!(started.elapsed() < Duration::from_millis(1500), "took {:?}", started.elapsed());
    assert_eq!(flushed, Some(upload::Ended::Backoff));
}

#[test]
fn a_crashed_workflow_step_sends_the_spend_its_progress_rows_kept() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.sql(
        "INSERT INTO sessions(id, harness, label, status, metric_source, kind, started_at, active_turn_id)
         VALUES ('step', 'claude', 'Step', 'working', 'reported', ?1, ?2, 'turn-1')",
        params![crate::workflow_run::WORKFLOW_SESSION_KIND, t(1).to_rfc3339()],
    );
    let progress = |output: i64, at: DateTime<Utc>| {
        let data = json!({ "messageId": "m1", "requestId": "workflow-progress", "model": "claude-sonnet-5-5", "usage": { "input_tokens": 5, "output_tokens": output } });
        crate::workflow_run::record_claude_usage(&mac.core.db.lock().unwrap(), "step", Some("turn-1"), &data, true).unwrap();
        // The ledger stamps the wall clock, but these passes run on `t()`. A
        // row a day ahead of the pass is dropped as a bad clock, so the test
        // would start failing 23 hours after `t(0)`.
        mac.sql("UPDATE usage_ledger SET created_at = ?1 WHERE session_id = 'step'", [at.to_rfc3339()]);
    };
    let turns = |mac: &Mac| of_kind(&mac.outbox(), "turn.usage").into_iter().map(|event| event["tokens"]["output"].clone()).collect::<Vec<_>>();
    progress(20, t(2));
    mac.tick(None, t(2));
    progress(60, t(3));
    mac.tick(None, t(3));
    assert!(turns(&mac).is_empty(), "nothing while the step runs");
    // The step crashes: its result reports zeroes and keeps the progress row.
    let zero = json!({ "usage": { "input_tokens": 0, "output_tokens": 0 }, "totalCostUsd": 0 });
    assert!(!crate::workflow_run::record_claude_usage(&mac.core.db.lock().unwrap(), "step", Some("turn-1"), &zero, false).unwrap());
    mac.sql("UPDATE sessions SET status = 'failed', active_turn_id = NULL WHERE id = 'step'", []);
    mac.tick(None, t(4));
    assert!(turns(&mac).is_empty(), "a final row may still land");
    mac.tick(None, t(6));
    mac.tick(None, t(8));
    let ledger: i64 = mac.core.db.lock().unwrap().query_row("SELECT SUM(output_tokens) FROM usage_ledger WHERE session_id = 'step'", [], |row| row.get(0)).unwrap();
    assert_eq!(turns(&mac), [json!(ledger)], "the events add up to the ledger, once");
    assert_eq!(ledger, 60);
}

#[test]
fn an_acp_tool_is_sent_under_its_protocol_kind_never_its_title() {
    let mac = Mac::managed(2);
    mac.tick(None, t(0));
    mac.session("chat", "cursor", Some(&mac.acme), t(1));
    let command = "cd ~/clients/acme-merger && GITHUB_TOKEN=ghp_notreal rm -rf build";
    for (item, kind) in [("call-1", "execute"), ("call-2", "read"), ("call-3", "a kind from a newer protocol")] {
        mac.entry("chat", "tool.started", json!({ "itemId": item, "title": command, "status": "pending", "data": { "kind": kind, "update": {} } }), t(2));
        mac.entry("chat", "tool.completed", json!({ "itemId": item, "title": command, "status": "completed", "data": {} }), t(2));
    }
    mac.tick(None, t(3));
    let events = mac.outbox();
    let names: Vec<Value> = of_kind(&events, "tool.completed").into_iter().map(|event| event["tool"]["name"].clone()).collect();
    assert_eq!(names, [json!("execute"), json!("read"), Value::Null]);
    assert!(!serde_json::to_string(&events).unwrap().contains("rm -rf"));
}

// The third review of #1451.

#[test]
fn a_batch_carries_at_most_64_long_texts_as_the_server_takes() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(4);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    for n in 0..70 {
        mac.entry("chat", "assistant.message", json!({ "text": format!("reply {n} {}", "lorem ipsum ".repeat(180)) }), t(2));
    }
    mac.tick(Some(&cloud), t(3));
    let state = cloud.state.lock().unwrap();
    assert_eq!(state.arrived.iter().filter(|line| *line == "POST /v1/telemetry:ingest").count(), state.batches.len(), "no batch was refused");
    let long = |batch: &Value| batch["events"].as_array().unwrap().iter().filter(|event| event["text"].as_str().is_some_and(|text| text.len() > 2048)).count();
    assert_eq!(state.batches.iter().map(long).collect::<Vec<_>>(), [64, 6]);
    assert_eq!(state.stored.len(), 71, "every reply and the session start");
}

#[test]
fn raising_the_level_or_widening_the_scope_never_reaches_back() {
    // 1 to 4: nothing from level 1's time is read at level 4.
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    mac.entry("chat", "user.message", json!({ "text": "PRIVATE-AT-LEVEL-1" }), t(2));
    mac.entry("chat", "assistant.message", json!({ "text": "a reply at level 1" }), t(2));
    mac.sql(
        "INSERT INTO session_pull_requests (session_id, workspace_id, repo_host, repo_owner, repo_name, number, url, title,
           head_branch, head_sha, attribution, snapshot, fetched_at, created_at)
         VALUES ('chat', 'w', 'github.com', 'acme', 'api', 7, 'u', 't', 'b', 'sha', 'opened', '{\"state\":\"open\"}', ?1, ?1)",
        [t(2).to_rfc3339()],
    );
    mac.policy(PERSON, 4, None, "read-2");
    mac.tick(None, t(3));
    mac.entry("chat", "user.message", json!({ "text": "after the raise" }), t(4));
    mac.tick(None, t(5));
    let events = mac.outbox();
    assert!(!serde_json::to_string(&events).unwrap().contains("LEVEL-1"));
    assert_eq!(of_kind(&events, "prompt").iter().map(|event| event["text"].clone()).collect::<Vec<_>>(), [json!("after the raise")]);
    assert!(of_kind(&events, "reply").is_empty() && of_kind(&events, "pr.linked").is_empty());

    // 2 to 3: what level 2 allowed then still goes; the prompt from then does not.
    let mac = Mac::managed(2);
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    mac.entry("chat", "tool.completed", json!({ "itemId": "x1", "data": { "name": "Read" } }), t(2));
    mac.entry("chat", "user.message", json!({ "text": "PRIVATE-AT-LEVEL-2" }), t(2));
    mac.policy(PERSON, 3, None, "read-2");
    mac.tick(None, t(3));
    let events = mac.outbox();
    assert_eq!(of_kind(&events, "tool.completed").len(), 1);
    assert!(of_kind(&events, "prompt").is_empty());

    // A wider scope: a repository that came into scope sends only what follows.
    let mac = Mac::managed(2);
    mac.policy(PERSON, 2, Some(&["other/*"]), "read-1");
    mac.tick(None, t(0));
    mac.session("chat", "claude", Some(&mac.acme), t(1));
    mac.entry("chat", "tool.completed", json!({ "itemId": "x1", "data": { "name": "Read" } }), t(2));
    mac.policy(PERSON, 2, Some(&["other/*", "acme/*"]), "read-2");
    mac.tick(None, t(3));
    mac.entry("chat", "tool.completed", json!({ "itemId": "x2", "data": { "name": "Edit" } }), t(4));
    mac.tick(None, t(5));
    let tools: Vec<Value> = of_kind(&mac.outbox(), "tool.completed").into_iter().map(|event| event["tool"]["name"].clone()).collect();
    assert_eq!(tools, [json!("Edit")]);
}

#[test]
fn work_done_while_paused_never_leaves_whichever_upload_heard_it() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(3);
    mac.tick(None, t(0));
    queued(&mac, 1);
    mac.tick(None, t(2));
    // The quit flush is the one that hears it.
    cloud.reply_next(Reply::Refuse(409, "telemetry_off"));
    assert_eq!(super::flush(&mac.core, Some(&cloud.config), &mac.auth, Duration::from_secs(2)).unwrap(), Some(upload::Ended::Paused));
    assert_eq!(mac.count("team_telemetry_cursors"), 0);
    assert_eq!(mac.count("telemetry_outbox"), 0);
    mac.turn("chat", "claude", t(3), 99, None, None);
    mac.entry("chat", "user.message", json!({ "text": "PAUSED-WORK" }), t(3));
    mac.sql("INSERT INTO human_activity_chats (minute, session_id) VALUES (?1, 'chat')", [t(10).timestamp() / 60]);
    assert_eq!(mac.tick(None, t(15)), Tick::Paused);
    // The policy is read again: capture starts over from then.
    mac.policy(PERSON, 3, None, "read-2");
    mac.tick(None, t(20));
    assert_eq!(mac.state().capture_since, t(20));
    mac.tick(None, t(61));
    let events = mac.outbox();
    assert!(!serde_json::to_string(&events).unwrap().contains("PAUSED-WORK"));
    assert!(of_kind(&events, "turn.usage").is_empty(), "{events:?}");
    assert!(of_kind(&events, "presence.minute").is_empty(), "{events:?}");
}

#[test]
fn an_answer_for_an_old_capture_never_touches_the_next_ones_rows() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    queued(&mac, 1);
    mac.tick(None, t(2));
    let old = mac.state().capture_id;
    let (old_ids, old_rows): (Vec<String>, Vec<i64>) = {
        let db = mac.core.db.lock().unwrap();
        let mut statement = db.prepare("SELECT event_id, id FROM telemetry_outbox ORDER BY id").unwrap();
        statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))).unwrap().map(Result::unwrap).unzip()
    };
    // Signed out mid-upload; the same person signs back in and works.
    crate::bridge_account::clear_user(&mac.core.db.lock().unwrap()).unwrap();
    mac.sign_in(PERSON);
    mac.tick(None, t(3));
    mac.turn("chat", "claude", t(4), 5, None, None);
    mac.turn("chat", "claude", t(4), 6, None, None);
    mac.tick(None, t(5));
    let new_rows: Vec<i64> = {
        let db = mac.core.db.lock().unwrap();
        let mut statement = db.prepare("SELECT id FROM telemetry_outbox ORDER BY id").unwrap();
        statement.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
    };
    assert_eq!(new_rows, old_rows, "SQLite gave the new rows the old ids");
    // The old upload's answers land now.
    let db = mac.core.db.lock().unwrap();
    assert_eq!(outbox::delete(&db, &old_ids).unwrap(), 0);
    assert!(!outbox::pause(&db, PERSON, &old, "read-1", t(60)).unwrap());
    outbox::record(&db, PERSON, &old, outbox::Uploaded::Failed { error: "late", next: t(60) }).unwrap();
    drop(db);
    assert_eq!(mac.count("telemetry_outbox"), 2);
    assert_eq!(mac.state().failures, 0);
    assert_eq!(mac.state().last_error, None);
}

#[test]
fn a_field_the_server_would_refuse_is_left_out_not_sent() {
    use super::event::{Cost, Event, PullRequest};
    let mut turn = Event::new(Kind::TurnUsage, "k", t(0));
    turn.model = Some(String::new());
    turn.serving_model = Some("m".repeat(150));
    turn.repo = Some("acme/bad repo!".into());
    turn.cost = Some(Cost { reported_microusd: Some(5), estimated_microusd: None, price_source: Some("\u{7}bell".into()) });
    let sent = turn.conformed(t(0)).unwrap();
    assert_eq!((sent.model, sent.serving_model, sent.repo), (None, None, None));
    assert_eq!(sent.cost, Some(Cost { reported_microusd: Some(5), estimated_microusd: None, price_source: None }));
    let mut pr = Event::new(Kind::PrLinked, "k", t(0));
    pr.pr = Some(PullRequest { repo: "acme/api".into(), number: 0, state: Some("open"), findings: None });
    assert!(pr.conformed(t(0)).is_none(), "a pull request numbered 0 is not one");
    assert!(Event::new(Kind::TurnUsage, "k", t(0) + chrono::Duration::days(2)).conformed(t(0)).is_none());

    // Through the collector, the turn still goes.
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    let id = mac.turn("chat", "claude", t(1), 3, None, None);
    mac.sql("UPDATE usage_ledger SET model = '', serving_model = ?2 WHERE id = ?1", params![id, "m".repeat(150)]);
    mac.tick(Some(&cloud), t(2));
    let turns = cloud.events();
    assert_eq!(turns.len(), 1);
    assert!(turns[0].get("model").is_none() && turns[0].get("serving_model").is_none());
}

#[test]
fn a_terminal_session_found_by_a_later_scan_still_starts() {
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    mac.imported("codex-later", "codex", t(5), 3);
    mac.tick(None, t(6));
    // A later scan finds a session that started earlier.
    mac.imported("claude-earlier", "claude", t(1), 4);
    mac.tick(None, t(7));
    let events = mac.outbox();
    let mut started: Vec<&str> = of_kind(&events, "session.started").iter().filter_map(|event| event["session_id"].as_str()).collect();
    started.sort_unstable();
    assert_eq!(started, ["claude-earlier", "codex-later"]);
    assert_eq!(of_kind(&events, "session.ended").len(), 2);
}

fn setup_account_telemetry() -> (Mac, tempfile::TempDir, crate::provider_accounts::HostHomes, EffectiveTelemetry) {
    let mac = Mac::managed(1);
    let home = tempfile::tempdir().unwrap();
    let personal_dir = home.path().join(".claude_personal");
    std::fs::create_dir_all(&personal_dir).unwrap();
    // Deliberately swapped emails relative to the labels.
    std::fs::write(home.path().join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"Personal@Example.com"}}"#).unwrap();
    std::fs::write(personal_dir.join(".claude.json"), r#"{"oauthAccount":{"emailAddress":"work@rimo.app"}}"#).unwrap();
    let host = crate::provider_accounts::HostHomes {
        home: home.path().to_path_buf(),
        claude_config_dir: None,
        codex_home: None,
        xdg_data_home: None,
    };
    let save_harness = |id: &str, accounts: Value| {
        let payload = json!({
            "id": id,
            "label": id,
            "enabled": true,
            "defaultModel": null,
            "effort": null,
            "systemPrompt": "",
            "advanced": { "accounts": accounts },
            "isOverride": true
        })
        .to_string();
        mac.sql(
            "INSERT INTO configuration_entries(kind, id, payload, created_at, updated_at) VALUES ('harness', ?1, ?2, 'now', 'now')
             ON CONFLICT(kind, id) DO UPDATE SET payload = excluded.payload",
            params![id, payload],
        );
    };
    save_harness("claude", json!([{ "id": "personal", "label": "Personal", "homePath": "~/.claude_personal" }]));
    save_harness("acme-acp", json!([{ "id": "team", "label": "Team" }]));
    let telemetry = EffectiveTelemetry { org_id: Some(ORG.into()), org_name: Some("Acme".into()), level: 1, repositories: None };
    (mac, home, host, telemetry)
}

#[test]
fn telemetry_attributes_turns_per_account() {
    let (mac, _home, host, telemetry) = setup_account_telemetry();
    mac.session("chat-claude", "claude", Some(&mac.acme), t(1));
    mac.sql("UPDATE sessions SET account = 'personal' WHERE id = 'chat-claude'", []);
    let id_default = mac.turn("chat-claude", "claude", t(2), 5, None, None);
    let id_personal = mac.turn("chat-claude", "claude", t(3), 6, None, None);
    let id_legacy = mac.turn("chat-claude", "claude", t(4), 7, None, None);
    mac.sql("UPDATE usage_ledger SET account = '' WHERE id = ?1", [id_default]);
    mac.sql("UPDATE usage_ledger SET account = 'personal' WHERE id = ?1", [id_personal]);
    mac.sql("UPDATE usage_ledger SET account = NULL WHERE id = ?1", [id_legacy]);

    mac.session("chat-acp", "acme-acp", Some(&mac.acme), t(5));
    mac.sql("UPDATE sessions SET account = 'team' WHERE id = 'chat-acp'", []);
    let id_acp = mac.turn("chat-acp", "acme-acp", t(6), 8, None, None);
    mac.sql("UPDATE usage_ledger SET account = 'team' WHERE id = ?1", [id_acp]);

    // Store cached account email fallback for acme-acp:account:team.
    let acp_cache = serde_json::to_string(&crate::usage_overview::CachedProvider {
        usage: Some(crate::provider_usage::AccountUsage { account: Some("team@acme.dev".into()), observed_at: t(6).timestamp(), ..Default::default() }),
        error: None,
    })
    .unwrap();
    mac.sql(
        "INSERT INTO configuration_entries(kind, id, payload, created_at, updated_at) VALUES ('usage_overview', 'acme-acp:account:team', ?1, 'now', 'now')",
        [acp_cache],
    );

    let pass = sources::Pass { telemetry: &telemetry, since: t(0), now: t(10) };
    let mut sessions = sources::Sessions::with_host(host);
    let db = mac.core.db.lock().unwrap();
    let batch = sources::ledger(&db, &pass, &mut sessions, Some("0")).unwrap();
    let by_key: std::collections::HashMap<String, Value> = batch
        .events
        .into_iter()
        .map(|built| {
            let conformed = built.event.conformed(t(10)).unwrap();
            (conformed.key.clone(), serde_json::to_value(conformed).unwrap())
        })
        .collect();
    assert_eq!(by_key[&format!("ledger:{id_default}")]["account"], json!({ "id": "default", "label": "Your own login", "email": "personal@example.com" }));
    assert_eq!(by_key[&format!("ledger:{id_personal}")]["account"], json!({ "id": "personal", "label": "Personal", "email": "work@rimo.app" }));
    assert_eq!(by_key[&format!("ledger:{id_legacy}")]["account"], json!({ "id": "personal", "label": "Personal", "email": "work@rimo.app" }));
    let acp_event = &by_key[&format!("ledger:{id_acp}")];
    assert_eq!(acp_event["harness"], "other");
    assert_eq!(acp_event["billing_mode"], "api_key");
    assert_eq!(acp_event["account"], json!({ "id": "team", "label": "Team", "email": "team@acme.dev" }));
}

#[test]
fn a_turn_on_a_plan_says_so_and_an_unread_login_stays_unknown() {
    let (mac, _home, host, telemetry) = setup_account_telemetry();
    for (at, harness) in [(1, "claude"), (2, "codex"), (3, "opencode"), (4, "cursor")] {
        mac.session(&format!("chat-{harness}"), harness, Some(&mac.acme), t(at));
    }
    let turn = |harness: &str, account: &str, model: &str| {
        let id = mac.turn(&format!("chat-{harness}"), harness, t(5), 5, None, None);
        mac.sql("UPDATE usage_ledger SET account = ?2, model = ?3 WHERE id = ?1", params![id, account, model]);
        format!("ledger:{id}")
    };
    let own = turn("claude", "", "claude-opus-5-5");
    let extra = turn("claude", "personal", "claude-opus-5-5");
    let codex = turn("codex", "", "gpt-6-luna");
    let go = turn("opencode", "", "opencode-go/glm-5.3-flash");
    let other_provider = turn("opencode", "", "openrouter/some-model");
    let cursor = turn("cursor", "", "auto");
    let modes = |login: crate::credential_policy::AuthSource| -> std::collections::HashMap<String, Value> {
        let pass = sources::Pass { telemetry: &telemetry, since: t(0), now: t(10) };
        let mut sessions = sources::Sessions::with_host(host.clone());
        sessions.claude_login = login;
        let batch = sources::ledger(&mac.core.db.lock().unwrap(), &pass, &mut sessions, Some("0")).unwrap();
        batch.events.into_iter().map(|built| (built.event.key.clone(), json!(built.event.billing_mode))).collect()
    };
    use crate::credential_policy::AuthSource;
    let unread = modes(AuthSource::Subscription);
    for key in [&own, &extra, &codex, &other_provider, &cursor] {
        assert_eq!(unread[key], "unknown", "no plan was read for {key}");
    }
    assert_eq!(unread[&go], "subscription");

    let cached = |id: &str, plan: &str| {
        let usage = crate::provider_usage::AccountUsage { plan: Some(plan.into()), observed_at: t(5).timestamp(), ..Default::default() };
        let payload = serde_json::to_string(&crate::usage_overview::CachedProvider { usage: Some(usage), error: None }).unwrap();
        mac.sql("INSERT INTO configuration_entries(kind, id, payload, created_at, updated_at) VALUES ('usage_overview', ?1, ?2, 'now', 'now')", params![id, payload]);
    };
    cached("claude", "Claude Team");
    let read = modes(AuthSource::Subscription);
    assert_eq!((&read[&own], &read[&extra]), (&json!("subscription"), &json!("unknown")), "one account's plan says nothing about another");
    cached("claude:account:personal", "Claude Max");
    let keyed = modes(AuthSource::ApiKey);
    assert_eq!((&keyed[&own], &keyed[&extra]), (&json!("api_key"), &json!("subscription")), "an inherited key pays for the own login only");
    assert_eq!(modes(AuthSource::CloudProvider)[&own], "unknown");
}

#[test]
fn telemetry_attributes_quotas_per_account() {
    use bridge_protocol::messages::{UsageMetric, UsageMetricStatus, UsageQuotaWindow};
    let (mac, _home, host, telemetry) = setup_account_telemetry();
    let put_quota = |key: &str, plan: &str, used: f64, at: DateTime<Utc>| {
        let usage = crate::provider_usage::AccountUsage {
            plan: Some(plan.into()),
            observed_at: at.timestamp(),
            windows: vec![UsageQuotaWindow {
                id: "session".into(),
                label: "session".into(),
                used_percent: UsageMetric { value: Some(used), source: None, status: UsageMetricStatus::Current },
                resets_at: Some(t(0).timestamp() + 3600),
                window_minutes: None,
            }],
            ..Default::default()
        };
        let payload = serde_json::to_string(&crate::usage_overview::CachedProvider { usage: Some(usage), error: None }).unwrap();
        mac.sql(
            "INSERT INTO configuration_entries(kind, id, payload, created_at, updated_at) VALUES ('usage_overview', ?1, ?2, 'now', 'now')
             ON CONFLICT(kind, id) DO UPDATE SET payload = excluded.payload",
            params![key, payload],
        );
    };
    put_quota("claude", "max", 10.0, t(0));
    put_quota("claude:account:personal", "team", 20.0, t(0));
    let db = mac.core.db.lock().unwrap();
    let baseline = sources::quota_with_host(&db, &sources::Pass { telemetry: &telemetry, since: t(0), now: t(0) }, None, &host).unwrap();
    assert!(baseline.events.is_empty());
    drop(db);

    put_quota("claude", "max", 25.0, t(20));
    put_quota("claude:account:personal", "team", 55.0, t(20));
    let db = mac.core.db.lock().unwrap();
    let readings = sources::quota_with_host(
        &db,
        &sources::Pass { telemetry: &telemetry, since: t(0), now: t(20) },
        Some(&baseline.position),
        &host,
    )
    .unwrap();
    let pairs: Vec<(String, String, f64)> = readings
        .events
        .into_iter()
        .map(|built| {
            let e = built.event.conformed(t(20)).unwrap();
            let acct = e.account.unwrap();
            (acct.id.unwrap(), acct.email.unwrap(), e.quota.unwrap().used_percent.unwrap())
        })
        .collect();
    assert_eq!(
        pairs,
        vec![
            ("default".into(), "personal@example.com".into(), 25.0),
            ("personal".into(), "work@rimo.app".into(), 55.0),
        ]
    );
}


// Budgets (#1434).

fn budget_answer(budgets: Value) -> Value {
    json!({ "month": "2026-12", "budgets": budgets })
}

fn budget_item(kind: &str, name: &str, percent: u32, state: &str) -> Value {
    json!({ "target_kind": kind, "name": name, "percent": percent, "state": state, "month_microusd": 50_000_000, "spent_microusd": 41_000_000 })
}

#[test]
fn the_budget_is_read_with_an_upload_and_shown_from_80_percent() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(2);
    mac.tick(None, t(0));
    assert_eq!(cloud.budget_reads(), 0, "no cloud, no read");
    cloud.budget(budget_answer(json!([budget_item("org", "Acme", 50, "ok"), budget_item("team", "Platform", 82, "warning"), budget_item("person", "Ada", 104, "over")])));
    mac.tick(Some(&cloud), t(1));
    assert_eq!(cloud.budget_reads(), 1);
    let budget = super::telemetry_status(&mac.core).unwrap().budget.expect("a notice");
    assert_eq!(
        budget,
        bridge_protocol::messages::TeamBudget {
            target_kind: bridge_protocol::messages::TeamBudgetTarget::Person,
            name: "Ada".into(),
            percent: 104,
            state: bridge_protocol::messages::TeamBudgetState::Over,
            month_microusd: Some(50_000_000),
            spent_microusd: Some(41_000_000),
            month: "2026-12".into(),
        },
        "the budget closest to its limit"
    );
    // Below 80% there is nothing to say.
    cloud.budget(budget_answer(json!([budget_item("org", "Acme", 79, "ok")])));
    mac.tick(Some(&cloud), t(20));
    assert_eq!(cloud.budget_reads(), 2);
    assert_eq!(super::telemetry_status(&mac.core).unwrap().budget, None);
}

#[test]
fn the_budget_is_read_at_most_every_15_minutes_and_a_failed_read_keeps_the_last() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    cloud.budget(budget_answer(json!([budget_item("team", "Platform", 85, "warning")])));
    mac.tick(Some(&cloud), t(1));
    mac.tick(Some(&cloud), t(10));
    assert_eq!(cloud.budget_reads(), 1, "read once in 15 minutes");
    cloud.state.lock().unwrap().budget = None;
    mac.tick(Some(&cloud), t(16));
    assert_eq!(cloud.budget_reads(), 2);
    let budget = super::telemetry_status(&mac.core).unwrap().budget.expect("the last answer stays");
    assert_eq!((budget.name.as_str(), budget.percent), ("Platform", 85));
    mac.tick(Some(&cloud), t(20));
    assert_eq!(cloud.budget_reads(), 2, "a failed read waits 15 minutes too");
    // A body that does not read as an answer is not stored.
    cloud.budget(json!({ "budgets": "no" }));
    mac.tick(Some(&cloud), t(32));
    assert_eq!(cloud.budget_reads(), 3);
    assert!(super::telemetry_status(&mac.core).unwrap().budget.is_some());
}

#[test]
fn a_percent_past_u32_still_loads_the_other_budgets() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(1);
    mac.tick(None, t(0));
    // A $0.000001 budget with $51 spent, and a fractional percent.
    let mut over = budget_item("person", "Ada", 0, "over");
    over["percent"] = json!(5_100_000_000_u64);
    let mut warning = budget_item("team", "Platform", 0, "warning");
    warning["percent"] = json!(85.5);
    cloud.budget(budget_answer(json!([warning.clone(), over])));
    mac.tick(Some(&cloud), t(1));
    assert_eq!(cloud.budget_reads(), 1);
    let budget = super::telemetry_status(&mac.core).unwrap().budget.expect("the answer loads");
    assert_eq!((budget.name.as_str(), budget.percent), ("Ada", u32::MAX));
    cloud.budget(budget_answer(json!([warning])));
    mac.tick(Some(&cloud), t(16));
    assert_eq!(cloud.budget_reads(), 2);
    let budget = super::telemetry_status(&mac.core).unwrap().budget.expect("a fresh answer replaces it");
    assert_eq!((budget.name.as_str(), budget.percent), ("Platform", 85));
}

#[test]
fn turning_capture_off_or_another_person_signing_in_forgets_the_budget() {
    let cloud = FakeIngest::start();
    let mac = Mac::managed(2);
    mac.tick(None, t(0));
    cloud.budget(budget_answer(json!([budget_item("org", "Acme", 90, "warning")])));
    mac.tick(Some(&cloud), t(1));
    assert_eq!(mac.count("team_telemetry_budget"), 1);
    mac.policy(PERSON, 0, None, "read-2");
    assert_eq!(super::telemetry_status(&mac.core).unwrap().budget, None, "nothing shown once capture is off");
    mac.tick(Some(&cloud), t(2));
    assert_eq!(mac.count("team_telemetry_budget"), 0);

    mac.policy(PERSON, 2, None, "read-3");
    mac.tick(Some(&cloud), t(3));
    assert_eq!(mac.count("team_telemetry_budget"), 1);
    mac.sign_in("user_ben");
    mac.tick(Some(&cloud), t(4));
    assert_eq!(mac.count("team_telemetry_budget"), 0, "Ada's budget never shows for Ben");
}
