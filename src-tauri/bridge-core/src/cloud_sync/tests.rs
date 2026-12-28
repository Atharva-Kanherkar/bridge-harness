use super::*;
use crate::store::open;
use std::path::Path;

fn db() -> rusqlite::Connection {
    open(Path::new(":memory:")).unwrap()
}

#[test]
fn config_accepts_https_and_loopback_only() {
    let parse = |raw: &str| Config::parse(raw).map(|config| config.base_url);
    assert_eq!(parse("https://bridge-cloud.agentclash.dev"), Some("https://bridge-cloud.agentclash.dev".into()));
    assert_eq!(parse(" https://bridge-cloud.agentclash.dev/ "), Some("https://bridge-cloud.agentclash.dev".into()));
    assert_eq!(parse("https://example.com:8443"), Some("https://example.com:8443".into()));
    assert_eq!(parse("http://127.0.0.1:8787"), Some("http://127.0.0.1:8787".into()));
    for refused in [
        "http://bridge-cloud.agentclash.dev",
        "http://localhost:8787",
        "http://127.0.0.2",
        "ftp://example.com",
        "https://example.com/v1",
        "https://example.com/?x=1",
        "https://example.com/#x",
        "https://user:pass@example.com",
        "example.com",
        "",
    ] {
        assert_eq!(parse(refused), None, "{refused}");
    }
}

#[test]
fn config_prefers_the_run_time_value_and_defaults_to_staging_only_in_debug() {
    let resolve = |env, baked, debug| Config::from_values(env, baked, debug).map(|config| config.base_url);
    assert_eq!(resolve(Some("http://127.0.0.1:9"), Some("https://baked.example"), false), Some("http://127.0.0.1:9".into()));
    assert_eq!(resolve(Some("  "), Some("https://baked.example"), false), Some("https://baked.example".into()));
    assert_eq!(resolve(None, None, false), None, "a release build without an address has no sync");
    assert_eq!(resolve(None, None, true), Some("https://bridge-cloud-staging.agentclash.dev".into()));
    assert_eq!(resolve(Some("http://evil.example"), Some("https://baked.example"), true), None, "a bad override is no address, not a fallback");
}

#[test]
fn the_console_is_the_override_or_the_known_api_s_own() {
    let console = |api: &str, env: Option<&str>| Config::parse(api).unwrap().console_from(env);
    assert_eq!(console("https://bridge-cloud.agentclash.dev", None), Some("https://bridge-admin.agentclash.dev".into()));
    assert_eq!(console("https://bridge-cloud-staging.agentclash.dev", None), Some("https://bridge-admin-staging.agentclash.dev".into()));
    assert_eq!(console("https://cloud.example", None), None, "an unknown API has no known console");
    assert_eq!(console("https://cloud.example", Some("https://admin.example/")), Some("https://admin.example".into()));
    assert_eq!(console("https://bridge-cloud.agentclash.dev", Some("  ")), Some("https://bridge-admin.agentclash.dev".into()));
    assert_eq!(console("https://bridge-cloud.agentclash.dev", Some("http://admin.example")), None, "a bad override is no console");
    assert_eq!(console("https://bridge-cloud.agentclash.dev", Some("https://admin.example/me?x=1")), None);
}

#[test]
fn shared_pages_open_on_the_override_or_the_known_api_s_pages_host() {
    let pages = |api: &str, env: Option<&str>| Config::parse(api).unwrap().pages_from(env);
    assert_eq!(pages("https://bridge-cloud.agentclash.dev", None), Some("https://bridge-pages.agentclash.dev".into()));
    assert_eq!(pages("https://bridge-cloud-staging.agentclash.dev", None), Some("https://bridge-pages-staging.agentclash.dev".into()));
    assert_eq!(pages("https://cloud.example", None), None, "an unknown API has no known pages host");
    assert_eq!(pages("https://cloud.example", Some("https://pages.example/")), Some("https://pages.example".into()));
    assert_eq!(pages("https://bridge-cloud.agentclash.dev", Some("http://pages.example")), None, "a bad override is no pages host");
}

#[test]
fn projects_run_on_the_override_or_the_known_api_s_server() {
    let projects = |api: &str, env: Option<&str>| Config::parse(api).unwrap().projects_from(env).map(|config| config.base_url);
    assert_eq!(projects("https://bridge-cloud-staging.agentclash.dev", None), Some("https://bridge-projects-preview.agentclash.dev".into()));
    assert_eq!(projects("https://bridge-cloud.agentclash.dev", None), None, "production has no projects yet");
    assert_eq!(projects("https://cloud.example", Some("https://projects.example/")), Some("https://projects.example".into()));
    assert_eq!(projects("https://bridge-cloud-staging.agentclash.dev", Some("http://projects.example")), None, "a bad override is no server");
}

#[test]
fn migration_114_creates_the_sync_tables_with_no_token_columns() {
    let db = db();
    let columns = |table: &str| -> Vec<String> {
        db.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    assert_eq!(columns("sync_device"), ["person_id", "id", "name", "created_at"]);
    assert_eq!(columns("sync_collections"), ["person_id", "collection", "enabled", "last_synced_at", "last_error", "updated_at"]);
    assert_eq!(columns("sync_state"), ["owner_id", "owner_kind", "collection", "last_seq", "enabled", "local_watermark", "person_id"]);
    assert_eq!(
        columns("sync_outbox"),
        ["id", "owner_id", "collection", "record_id", "scope_key", "schema_version", "base_rev", "payload", "deleted", "status", "last_error", "attempt_count", "next_attempt_at", "created_at"]
    );
    assert_eq!(columns("sync_record_revs"), ["owner_id", "collection", "record_id", "rev", "synced_hash"]);
    assert_eq!(columns("sync_local_refusals"), ["owner_id", "collection", "record_id", "reason"]);
    // Migration 118.
    assert_eq!(
        columns("sync_shared_records"),
        ["owner_id", "owner_kind", "collection", "record_id", "scope_key", "schema_version", "rev", "locked", "payload", "updated_at"]
    );
    for table in ["sync_device", "sync_collections", "sync_state", "sync_outbox", "sync_record_revs", "sync_local_refusals", "sync_shared_records"] {
        assert!(columns(table).iter().all(|column| !column.contains("token") && !column.contains("secret")), "{table}");
    }
}

#[test]
fn device_row_is_made_once() {
    let db = db();
    let first = store::device(&db, "user_a").unwrap();
    let second = store::device(&db, "user_a").unwrap();
    assert_eq!(first, second);
    assert!(first.id.starts_with("dev_") && first.id.len() == 36, "{}", first.id);
    assert!(!first.name.trim().is_empty() && first.name.chars().count() <= 100);
    let rows: i64 = db.query_row("SELECT COUNT(*) FROM sync_device", [], |row| row.get(0)).unwrap();
    assert_eq!(rows, 1);
}

#[test]
fn two_people_on_one_install_get_their_own_device_ids() {
    let db = db();
    let ana = store::device(&db, "user_a").unwrap();
    let ben = store::device(&db, "user_b").unwrap();
    assert_ne!(ana.id, ben.id, "the cloud binds a device id to one person");
    let replacement = store::new_device_id();
    assert_eq!(store::replace_device(&db, "user_a", &ana.id, &replacement).unwrap().id, replacement);
    assert_eq!(store::replace_device(&db, "user_a", &ana.id, &store::new_device_id()).unwrap().id, replacement, "a stale expected id does not overwrite the winner");
    assert_eq!(store::device(&db, "user_a").unwrap().id, replacement);
    assert_eq!(store::device(&db, "user_b").unwrap(), ben);
}

#[test]
fn switches_are_per_person_and_off_until_set() {
    let db = db();
    assert!(store::switches(&db, "user_a").unwrap().is_empty());
    store::set_enabled(&db, "user_a", "test_items", true).unwrap();
    assert_eq!(store::switches(&db, "user_a").unwrap().len(), 1);
    assert!(store::switches(&db, "user_a").unwrap()[0].enabled);
    assert!(store::switches(&db, "user_b").unwrap().is_empty(), "another person starts with everything off");
    store::set_enabled(&db, "user_a", "test_items", false).unwrap();
    assert!(!store::switches(&db, "user_a").unwrap()[0].enabled);
}

#[test]
fn a_newer_local_change_replaces_the_queued_one_and_keeps_its_base_rev() {
    let db = db();
    let now = chrono::Utc::now();
    let first = serde_json::json!({ "v": 1 });
    let second = serde_json::json!({ "v": 2 });
    let change = |payload, base_rev| store::Queued {
        owner_id: "own_a",
        collection: "test_items",
        record_id: "r1",
        scope_key: "account",
        schema_version: 1,
        base_rev,
        payload,
    };
    store::queue(&db, &change(Some(&first), 3), now).unwrap();
    store::queue(&db, &change(Some(&second), 7), now).unwrap();
    let row = store::queued(&db, "own_a", "test_items", "r1").unwrap().unwrap();
    assert_eq!(row.base_rev, 3);
    assert_eq!(row.payload_value(), Some(second.clone()));
    store::park(&db, &row.id, "payload_too_large").unwrap();
    store::queue(&db, &change(None, 9), now).unwrap();
    let row = store::queued(&db, "own_a", "test_items", "r1").unwrap().unwrap();
    assert_eq!(row.payload, None, "a delete");
    assert_eq!(store::due(&db, "own_a", &["test_items"], now, 10).unwrap().len(), 1, "a parked row is pending again once replaced");
    let rows: i64 = db.query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get(0)).unwrap();
    assert_eq!(rows, 1);
}

#[test]
fn cursors_only_move_forward() {
    let db = db();
    store::track(&db, "own_a", "person", "test_items", "user_a").unwrap();
    store::advance(&db, "own_a", "test_items", 9).unwrap();
    store::advance(&db, "own_a", "test_items", 4).unwrap();
    assert_eq!(store::cursor(&db, "own_a", "test_items").unwrap().unwrap().last_seq, 9);
    assert!(db.execute("INSERT INTO sync_state(owner_id, owner_kind, collection, person_id) VALUES('o', 'group', 'c', 'p')", []).is_err());
}

#[test]
fn the_fingerprint_tells_a_tombstone_from_any_payload_and_one_scope_from_another() {
    let state_hash = |payload: Option<&serde_json::Value>| store::fingerprint("account", payload);
    let payload = serde_json::json!({ "b": 2, "a": 1 });
    assert_eq!(state_hash(Some(&payload)), state_hash(Some(&serde_json::json!({ "a": 1, "b": 2 }))));
    assert_ne!(state_hash(Some(&payload)), state_hash(None));
    assert_ne!(state_hash(Some(&serde_json::Value::Null)), state_hash(None));
    assert_ne!(store::fingerprint("account", Some(&payload)), store::fingerprint("project:acme/api", Some(&payload)), "a scope move is a change");
    let nested = |inner: serde_json::Value| serde_json::json!({ "outer": inner, "list": [inner.clone()] });
    assert_eq!(
        state_hash(Some(&nested(serde_json::json!({ "y": 1, "x": 2 })))),
        state_hash(Some(&nested(serde_json::json!({ "x": 2, "y": 1 })))),
        "nested objects too"
    );
    assert_ne!(state_hash(Some(&serde_json::json!(["a", "b"]))), state_hash(Some(&serde_json::json!(["b", "a"]))), "arrays keep their order");
}

// ---------------------------------------------------------------- engine, against a fake cloud

mod collections;
mod fake;
mod memory;
mod workflows;
mod org;
mod playbooks;
mod projects;
mod mirror;
mod share_latest;
mod shared;
mod shared_skills;
mod shared_themes;
mod theme_lists;

use crate::runtime::BridgeCore;
use engine::{Auth, Idle, Outcome, PassError};
use fake::{owner_of, FakeCloud};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const ITEMS: &str = "test_items";

/// A collection kept in its own table. Every write bumps `seq`, including the
/// ones the engine applies, so the engine's echo check is what keeps a pulled
/// record from going straight back out.
#[derive(Default)]
struct TestItems {
    fail_on: Mutex<Option<String>>,
    /// Schema 2 instead of 1, like a newer install of the same collection.
    newer_schema: std::sync::atomic::AtomicBool,
}

fn next_seq(db: &rusqlite::Connection) -> i64 {
    db.query_row("SELECT COALESCE(MAX(seq), 0) + 1 FROM test_sync_items", [], |row| row.get(0)).unwrap()
}

fn write_item(db: &rusqlite::Connection, id: &str, payload: Option<&Value>) {
    write_item_in(db, id, "account", payload);
}

fn write_item_in(db: &rusqlite::Connection, id: &str, scope_key: &str, payload: Option<&Value>) {
    db.execute(
        "INSERT INTO test_sync_items(id, scope_key, payload, seq) VALUES(?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET scope_key = excluded.scope_key, payload = excluded.payload, seq = excluded.seq",
        rusqlite::params![id, scope_key, payload.map(Value::to_string), next_seq(db)],
    )
    .unwrap();
}

impl Collection for TestItems {
    fn name(&self) -> &'static str {
        ITEMS
    }

    fn schema_version(&self) -> u32 {
        if self.newer_schema.load(Ordering::SeqCst) {
            2
        } else {
            1
        }
    }

    fn changes_since(&self, db: &rusqlite::Connection, watermark: Option<&str>) -> Result<LocalChanges, crate::BridgeError> {
        let after: i64 = watermark.and_then(|mark| mark.parse().ok()).unwrap_or(0);
        let mut statement = db.prepare("SELECT id, scope_key, payload, seq FROM test_sync_items WHERE seq > ?1 ORDER BY seq")?;
        let rows = statement
            .query_map([after], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, i64>(3)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        let watermark = rows.last().map(|row| row.3.to_string());
        Ok(LocalChanges {
            changes: rows
                .into_iter()
                .map(|(record_id, scope_key, payload, _)| LocalChange {
                    record_id,
                    scope_key,
                    payload: payload.and_then(|text| serde_json::from_str(&text).ok()),
                })
                .collect(),
            refused: Vec::new(),
            watermark,
        })
    }

    fn apply_record(&self, tx: &rusqlite::Transaction<'_>, record: &PulledRecord<'_>) -> Result<Applied, crate::BridgeError> {
        if self.fail_on.lock().unwrap().as_deref() == Some(record.record_id) {
            return Err(crate::BridgeError::Invalid("this test record cannot be applied".into()));
        }
        write_item_in(tx, record.record_id, record.scope_key, Some(record.payload));
        Ok(Applied::Done)
    }

    fn apply_tombstone(&self, tx: &rusqlite::Transaction<'_>, record_id: &str) -> Result<Applied, crate::BridgeError> {
        write_item(tx, record_id, None);
        Ok(Applied::Done)
    }
}

/// Hands out a token and counts refreshes. `refreshed` is what a refresh
/// returns (`None`: signed out); `unreachable` makes it fail as if WorkOS were
/// offline. It ignores which person is asked about, like the worst-behaved
/// token source, so the engine's own person checks are what is tested.
struct FakeAuth {
    token: Mutex<Option<String>>,
    refreshed: Mutex<Option<String>>,
    unreachable: std::sync::atomic::AtomicBool,
    refreshes: AtomicUsize,
    /// Organizations the engine asked to scope the session to, in order.
    selected_orgs: Mutex<Vec<String>>,
    /// What scoping to an organization answers: `None` keeps the token.
    org_answer: Mutex<Option<&'static str>>,
}

impl FakeAuth {
    fn with(token: &str) -> Self {
        Self {
            token: Mutex::new(Some(token.into())),
            refreshed: Mutex::new(Some(token.into())),
            unreachable: std::sync::atomic::AtomicBool::new(false),
            refreshes: AtomicUsize::new(0),
            selected_orgs: Mutex::new(Vec::new()),
            org_answer: Mutex::new(None),
        }
    }
}

impl Auth for FakeAuth {
    fn token(&self, _person_id: &str) -> Option<zeroize::Zeroizing<String>> {
        self.token.lock().unwrap().clone().map(zeroize::Zeroizing::new)
    }

    fn refresh(&self, _person_id: &str, _rejected: Option<&str>) -> engine::CloudToken {
        self.refreshes.fetch_add(1, Ordering::SeqCst);
        if self.unreachable.load(Ordering::SeqCst) {
            return engine::CloudToken::Unreachable;
        }
        let fresh = self.refreshed.lock().unwrap().clone();
        *self.token.lock().unwrap() = fresh.clone();
        fresh.map_or(engine::CloudToken::SignedOut, |token| engine::CloudToken::Token(zeroize::Zeroizing::new(token)))
    }

    fn select_org(&self, _person_id: &str, organization_id: &str) -> engine::OrgSession {
        self.selected_orgs.lock().unwrap().push(organization_id.to_owned());
        match *self.org_answer.lock().unwrap() {
            Some("refused") => engine::OrgSession::Refused,
            Some("unreachable") => engine::OrgSession::Unreachable,
            _ => self
                .token
                .lock()
                .unwrap()
                .clone()
                .map_or(engine::OrgSession::SignedOut, |token| engine::OrgSession::Token(zeroize::Zeroizing::new(token))),
        }
    }
}

/// One install: a core with the test collection's table, signed in or not.
struct Install {
    _dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
    items: Arc<TestItems>,
    auth: FakeAuth,
}

impl Install {
    fn new(person: Option<&str>, token: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        core.db
            .lock()
            .unwrap()
            .execute_batch("CREATE TABLE test_sync_items (id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, payload TEXT, seq INTEGER NOT NULL)")
            .unwrap();
        let install = Self { _dir: dir, core, items: Arc::new(TestItems::default()), auth: FakeAuth::with(token) };
        if let Some(person) = person {
            install.sign_in(person);
            install.turn_on(person);
        }
        install
    }

    fn sign_in(&self, person: &str) {
        let db = self.core.db.lock().unwrap();
        db.execute("DELETE FROM bridge_account", []).unwrap();
        db.execute(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, ?2, 'Test Person', 'now')",
            rusqlite::params![person, format!("{person}@example.com")],
        )
        .unwrap();
    }

    fn sign_out(&self) {
        self.core.db.lock().unwrap().execute("DELETE FROM bridge_account", []).unwrap();
    }

    fn turn_on(&self, person: &str) {
        store::set_enabled(&self.core.db.lock().unwrap(), person, ITEMS, true).unwrap();
    }

    fn put(&self, id: &str, payload: Value) {
        write_item(&self.core.db.lock().unwrap(), id, Some(&payload));
    }

    fn delete(&self, id: &str) {
        write_item(&self.core.db.lock().unwrap(), id, None);
    }

    fn items(&self) -> BTreeMap<String, Value> {
        let db = self.core.db.lock().unwrap();
        let mut statement = db.prepare("SELECT id, payload FROM test_sync_items WHERE payload IS NOT NULL").unwrap();
        statement
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .unwrap()
            .map(|row| {
                let (id, payload) = row.unwrap();
                (id, serde_json::from_str(&payload).unwrap())
            })
            .collect()
    }

    fn collections(&self) -> Vec<Arc<dyn Collection>> {
        vec![self.items.clone() as Arc<dyn Collection>]
    }

    fn sync_at(&self, cloud: Option<&FakeCloud>, at: chrono::DateTime<chrono::Utc>) -> Result<Outcome, PassError> {
        engine::run(&self.core, cloud.map(|cloud| &cloud.config), &self.auth, &self.collections(), at)
    }

    fn sync(&self, cloud: &FakeCloud) -> Result<Outcome, PassError> {
        self.sync_at(Some(cloud), chrono::Utc::now())
    }

    fn outbox(&self) -> Vec<(String, String, String)> {
        let db = self.core.db.lock().unwrap();
        let mut statement = db.prepare("SELECT owner_id, record_id, status FROM sync_outbox ORDER BY owner_id, record_id").unwrap();
        statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap().map(Result::unwrap).collect()
    }

    fn collection_error(&self, person: &str) -> Option<String> {
        store::switches(&self.core.db.lock().unwrap(), person).unwrap().into_iter().find(|switch| switch.collection == ITEMS).and_then(|switch| switch.last_error)
    }
}

fn cloud_with(people: &[(&str, &str)]) -> FakeCloud {
    let cloud = FakeCloud::start();
    for (person, token) in people {
        cloud.sign_in(person, token, &format!("session_{token}"));
    }
    cloud
}

fn synced(outcome: Result<Outcome, PassError>) {
    assert!(matches!(outcome, Ok(Outcome::Synced { .. })), "{outcome:?}");
}

fn held(outcome: Result<Outcome, PassError>) {
    assert!(matches!(outcome, Ok(Outcome::Held { .. })), "{outcome:?}");
}

#[test]
fn zero_requests_when_signed_out_or_without_an_address_and_one_a_day_with_everything_off() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let no_address = Install::new(Some("ana"), "tok_ana");
    no_address.put("a", json!({ "v": 1 }));
    assert_eq!(no_address.sync_at(None, chrono::Utc::now()), Ok(Outcome::Idle(Idle::NoAddress)));

    let signed_out = Install::new(None, "tok_ana");
    signed_out.put("a", json!({ "v": 1 }));
    assert_eq!(signed_out.sync(&cloud), Ok(Outcome::Idle(Idle::SignedOut)));

    assert_eq!(cloud.request_count(), 0, "not one request to Bridge Cloud");

    // Everything off: one /v1/me a day finds an organization that manages
    // the person through its directory (#1427), and nothing else is asked.
    let all_off = Install::new(None, "tok_ana");
    all_off.sign_in("ana");
    all_off.put("a", json!({ "v": 1 }));
    assert_eq!(all_off.sync(&cloud), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(cloud.request_count(), 1);
    assert_eq!(cloud.requests_matching("/v1/me"), 1);
    assert_eq!(all_off.sync(&cloud), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(cloud.request_count(), 1, "not again the same day");
    assert_eq!(all_off.auth.refreshes.load(Ordering::SeqCst), 0, "not even a token refresh");
}

#[test]
fn the_daily_management_check_counts_wall_clock_time_and_sync_now_or_a_new_sign_in_asks_at_once() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(None, "tok_ana");
    mac.sign_in("ana");
    let me = || cloud.requests_matching("/v1/me");
    let at = chrono::Utc::now();
    let hours = |hours: i64| at + chrono::Duration::hours(hours);
    assert_eq!(mac.sync_at(Some(&cloud), at), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(me(), 1);
    // A Mac asleep most of the day still counts the hours it slept.
    assert_eq!(mac.sync_at(Some(&cloud), hours(23)), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(me(), 1);
    assert_eq!(mac.sync_at(Some(&cloud), hours(24)), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(me(), 2, "a day later by the wall clock");
    // Sync now asks within the day.
    run_now(&mac.core).unwrap();
    assert_eq!(mac.sync_at(Some(&cloud), hours(25)), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(me(), 3);
    assert_eq!(mac.sync_at(Some(&cloud), hours(26)), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(me(), 3, "only that once");
    // So does signing in again.
    mac.core.db.lock().unwrap().execute("UPDATE bridge_account SET signed_in_at = ?1", [store::stamp(hours(27))]).unwrap();
    assert_eq!(mac.sync_at(Some(&cloud), hours(27) + chrono::Duration::seconds(5)), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(me(), 4);
    // A clock set back asks rather than waiting for a day that already went.
    assert_eq!(mac.sync_at(Some(&cloud), hours(2)), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(me(), 5);
}

#[test]
fn two_stores_converge_after_create_edit_and_delete_on_either_side() {
    let cloud = cloud_with(&[("ana", "tok_mac1"), ("ana", "tok_mac2")]);
    cloud.sign_in("ana", "tok_mac2", "session_mac2");
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    let mac2 = Install::new(Some("ana"), "tok_mac2");

    mac1.put("theme", json!({ "value": "dark" }));
    mac1.put("font", json!({ "size": 13 }));
    synced(mac1.sync(&cloud));
    synced(mac2.sync(&cloud));
    assert_eq!(mac2.items(), mac1.items());

    mac2.put("theme", json!({ "value": "light" }));
    mac2.delete("font");
    mac2.put("density", json!({ "value": "compact" }));
    synced(mac2.sync(&cloud));
    synced(mac1.sync(&cloud));
    assert_eq!(mac1.items(), mac2.items());
    assert_eq!(mac1.items(), BTreeMap::from([("theme".into(), json!({ "value": "light" })), ("density".into(), json!({ "value": "compact" }))]));

    mac1.delete("density");
    synced(mac1.sync(&cloud));
    synced(mac2.sync(&cloud));
    assert_eq!(mac2.items(), BTreeMap::from([("theme".into(), json!({ "value": "light" }))]));
    assert!(mac1.outbox().is_empty() && mac2.outbox().is_empty());
    let records = cloud.records(&owner_of("ana"));
    assert!(records["font"].deleted && records["density"].deleted, "deletes are tombstones in the cloud");
}

#[test]
fn offline_edits_on_both_sides_end_with_one_winner() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.sign_in("ana", "tok_mac2", "session_mac2");
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    let mac2 = Install::new(Some("ana"), "tok_mac2");
    mac1.put("theme", json!({ "value": "dark" }));
    synced(mac1.sync(&cloud));
    synced(mac2.sync(&cloud));

    mac1.put("theme", json!({ "value": "from mac1" }));
    mac2.put("theme", json!({ "value": "from mac2" }));
    synced(mac2.sync(&cloud));
    synced(mac1.sync(&cloud)); // stale, pulls, retries on top: the last to push wins
    synced(mac2.sync(&cloud));
    assert_eq!(mac1.items(), mac2.items());
    assert_eq!(mac1.items()["theme"], json!({ "value": "from mac1" }));
    assert_eq!(cloud.records(&owner_of("ana"))["theme"].rev, 3);
    assert!(mac1.outbox().is_empty() && mac2.outbox().is_empty());
}

#[test]
fn an_offline_delete_against_an_edit_is_not_lost() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.sign_in("ana", "tok_mac2", "session_mac2");
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    let mac2 = Install::new(Some("ana"), "tok_mac2");
    mac1.put("theme", json!({ "value": "dark" }));
    synced(mac1.sync(&cloud));
    synced(mac2.sync(&cloud));

    mac2.put("theme", json!({ "value": "edited" }));
    mac1.delete("theme");
    synced(mac2.sync(&cloud));
    synced(mac1.sync(&cloud)); // the delete is stale, then goes out on top of the edit
    synced(mac2.sync(&cloud));
    assert!(mac1.items().is_empty() && mac2.items().is_empty(), "both end deleted");
    assert!(cloud.records(&owner_of("ana"))["theme"].deleted);
}

#[test]
fn a_crash_between_push_and_ack_does_not_duplicate() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("theme", json!({ "value": "dark" }));
    cloud.with(|state| state.lose_push_acks = true);
    assert_eq!(mac1.sync(&cloud), Err(PassError::Server(500)));
    assert_eq!(mac1.outbox().len(), 1, "unacknowledged, so still queued");

    cloud.with(|state| state.lose_push_acks = false);
    let later = chrono::Utc::now() + chrono::Duration::hours(2);
    synced(mac1.sync_at(Some(&cloud), later));
    let records = cloud.records(&owner_of("ana"));
    assert_eq!(records.len(), 1);
    assert_eq!(records["theme"].rev, 1, "the queued change matched what the cloud had, so it was dropped, not pushed again");
    assert!(mac1.outbox().is_empty());
}

#[test]
fn a_secret_in_a_payload_is_refused_locally_and_never_sent() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    let token = format!("ghp_{}", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ");
    assert!(!crate::secret_interception::sanitize(&token).interceptions.is_empty(), "the fixture is a secret to the detectors");
    mac1.put("leaky", json!({ "note": format!("use {token}") }));
    mac1.put("fine", json!({ "value": 1 }));
    synced(mac1.sync(&cloud));
    let records = cloud.records(&owner_of("ana"));
    assert!(records.contains_key("fine"));
    assert!(!records.contains_key("leaky"));
    assert!(mac1.outbox().is_empty(), "never queued");
    let error = mac1.collection_error("ana").expect("a visible error");
    assert!(error.contains("secret") && !error.contains("ghp_"), "{error}");
    assert_eq!(cloud.with(|state| state.requests.iter().filter(|line| line.contains("leaky")).count()), 0);
}

#[test]
fn an_echo_of_a_pulled_record_is_not_pushed_back() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.sign_in("ana", "tok_mac2", "session_mac2");
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    let mac2 = Install::new(Some("ana"), "tok_mac2");
    mac1.put("theme", json!({ "b": 2, "a": 1 }));
    synced(mac1.sync(&cloud));
    let pushes = cloud.requests_matching("records:push");
    synced(mac2.sync(&cloud));
    synced(mac2.sync(&cloud));
    assert_eq!(cloud.requests_matching("records:push"), pushes, "mac2 applied it and has nothing of its own to send");
    assert_eq!(cloud.records(&owner_of("ana"))["theme"].rev, 1);
}

#[test]
fn the_first_sync_of_a_new_install_keeps_the_cloud_version() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.sign_in("ana", "tok_mac2", "session_mac2");
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("theme", json!({ "value": "chosen on mac1" }));
    synced(mac1.sync(&cloud));

    let mac2 = Install::new(Some("ana"), "tok_mac2");
    mac2.put("theme", json!({ "value": "a new install's default" }));
    mac2.put("only_here", json!({ "value": 7 }));
    synced(mac2.sync(&cloud));
    assert_eq!(mac2.items()["theme"], json!({ "value": "chosen on mac1" }));
    let records = cloud.records(&owner_of("ana"));
    assert_eq!(records["theme"].rev, 1, "the default did not overwrite the cloud");
    assert_eq!(records["only_here"].payload, json!({ "value": 7 }), "what only the new install had still goes up");
}

#[test]
fn a_refused_change_is_parked_and_not_retried() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.with(|state| {
        state.refuse_ids.insert("huge".into());
    });
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("huge", json!({ "value": "x" }));
    synced(mac1.sync(&cloud));
    assert_eq!(mac1.outbox(), vec![(owner_of("ana"), "huge".into(), "parked".into())]);
    assert!(mac1.collection_error("ana").unwrap().contains("larger than Bridge Cloud takes"));
    let pushes = cloud.requests_matching("records:push");
    synced(mac1.sync_at(Some(&cloud), chrono::Utc::now() + chrono::Duration::hours(3)));
    assert_eq!(cloud.requests_matching("records:push"), pushes, "a parked row is not sent again");
    assert!(mac1.collection_error("ana").is_some(), "and its error stays until something replaces it");

    cloud.with(|state| state.refuse_ids.clear());
    mac1.put("huge", json!({ "value": "smaller now" }));
    synced(mac1.sync_at(Some(&cloud), chrono::Utc::now() + chrono::Duration::hours(3)));
    assert!(mac1.outbox().is_empty(), "a newer change replaced it and went out");
    assert_eq!(mac1.collection_error("ana"), None);
}

#[test]
fn a_401_refreshes_once_then_gives_up() {
    let cloud = cloud_with(&[("ana", "tok_good")]);
    let mac1 = Install::new(Some("ana"), "tok_expired");
    *mac1.auth.refreshed.lock().unwrap() = Some("tok_good".into());
    mac1.put("theme", json!({ "value": "dark" }));
    synced(mac1.sync(&cloud));
    assert_eq!(mac1.auth.refreshes.load(Ordering::SeqCst), 1);

    let mac2 = Install::new(Some("ana"), "tok_bad");
    *mac2.auth.refreshed.lock().unwrap() = Some("tok_still_bad".into());
    assert_eq!(mac2.sync(&cloud), Err(PassError::SignInAgain));
    assert_eq!(mac2.auth.refreshes.load(Ordering::SeqCst), 1, "once, then it gives up until the next wake");

    let mac3 = Install::new(Some("ana"), "unused");
    *mac3.auth.token.lock().unwrap() = None;
    *mac3.auth.refreshed.lock().unwrap() = None;
    let before = cloud.request_count();
    assert_eq!(mac3.sync(&cloud), Err(PassError::SignInAgain));
    assert_eq!(cloud.request_count(), before, "no token at all: no request");
}

#[test]
fn a_different_person_never_pushes_the_previous_persons_outbox() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("ben", "tok_ben")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    mac.put("anas", json!({ "value": 1 }));
    // Ana's push lands but its answer is lost: her change stays queued.
    cloud.with(|state| state.lose_push_acks = true);
    assert_eq!(mac.sync(&cloud), Err(PassError::Server(500)));
    cloud.with(|state| state.lose_push_acks = false);
    let anas_rows = mac.outbox();
    assert_eq!(anas_rows, vec![(owner_of("ana"), "anas".into(), "pending".into())]);
    let anas_owner_route = format!("/v1/owners/{}/", owner_of("ana"));
    let before = cloud.requests_matching(&anas_owner_route);

    mac.sign_out();
    mac.sign_in("ben");
    mac.turn_on("ben");
    *mac.auth.token.lock().unwrap() = Some("tok_ben".into());
    *mac.auth.refreshed.lock().unwrap() = Some("tok_ben".into());
    synced(mac.sync_at(Some(&cloud), chrono::Utc::now() + chrono::Duration::hours(2)));

    assert_eq!(cloud.requests_matching(&anas_owner_route), before, "nothing reached Ana's owner while Ben was signed in");
    assert!(mac.outbox().contains(&(owner_of("ana"), "anas".into(), "pending".into())), "her queued change is left as it was");
    let bens = cloud.devices_of("ben");
    assert_eq!(bens.len(), 1, "Ben registered a device of his own");
    assert!(cloud.devices_of("ana").iter().all(|(id, _)| id != &bens[0].0));
}

#[test]
fn a_page_is_applied_with_its_cursor_in_one_transaction() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.sign_in("ana", "tok_mac2", "session_mac2");
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("first", json!({ "value": 1 }));
    mac1.put("second", json!({ "value": 2 }));
    synced(mac1.sync(&cloud));

    let mac2 = Install::new(Some("ana"), "tok_mac2");
    *mac2.items.fail_on.lock().unwrap() = Some("second".into());
    assert!(matches!(mac2.sync(&cloud), Err(PassError::Local(_))));
    assert!(mac2.items().is_empty(), "the first record went back with the failed page");
    let cursor = store::cursor(&mac2.core.db.lock().unwrap(), &owner_of("ana"), ITEMS).unwrap().unwrap();
    assert_eq!(cursor.last_seq, 0, "and so did the cursor");
    assert!(mac2.collection_error("ana").unwrap().contains("could not apply"));

    *mac2.items.fail_on.lock().unwrap() = None;
    synced(mac2.sync(&cloud));
    assert_eq!(mac2.items(), mac1.items());
    assert_eq!(mac2.collection_error("ana"), None, "a clean pass clears it");
}

#[test]
fn turning_a_collection_off_stops_requests_and_clears_nothing() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("theme", json!({ "value": "dark" }));
    synced(mac1.sync(&cloud));
    store::set_enabled(&mac1.core.db.lock().unwrap(), "ana", ITEMS, false).unwrap();
    mac1.put("theme", json!({ "value": "light" }));
    let before = cloud.request_count();
    assert_eq!(mac1.sync(&cloud), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(cloud.request_count(), before);
    let db = mac1.core.db.lock().unwrap();
    assert!(store::cursor(&db, &owner_of("ana"), ITEMS).unwrap().is_some(), "the cursor stays");
    assert!(store::record_rev(&db, &owner_of("ana"), ITEMS, "theme").unwrap().is_some(), "and the revs");
}

#[test]
fn the_device_registers_itself_and_a_revoked_device_comes_back_only_after_a_new_sign_in() {
    let cloud = cloud_with(&[("ana", "tok_first")]);
    let mac1 = Install::new(Some("ana"), "tok_first");
    synced(mac1.sync(&cloud));
    let first = store::device(&mac1.core.db.lock().unwrap(), "ana").unwrap().id;
    assert_eq!(cloud.devices_of("ana"), vec![(first.clone(), false)], "it registered itself, under its own id");

    cloud.revoke_device(&first);
    assert_eq!(mac1.sync(&cloud), Err(PassError::DeviceRevoked), "the revoked device and its session are refused, and told why");
    assert_eq!(store::device(&mac1.core.db.lock().unwrap(), "ana").unwrap().id, first, "no new device without a new sign-in");

    cloud.sign_in("ana", "tok_second", "session_second");
    *mac1.auth.token.lock().unwrap() = Some("tok_second".into());
    *mac1.auth.refreshed.lock().unwrap() = Some("tok_second".into());
    synced(mac1.sync(&cloud));
    let second = store::device(&mac1.core.db.lock().unwrap(), "ana").unwrap().id;
    assert_ne!(second, first);
    assert_eq!(cloud.devices_of("ana").len(), 2);
    assert!(cloud.devices_of("ana").contains(&(second, false)));
}

#[test]
fn backoff_grows_with_jitter_and_is_capped() {
    use std::time::Duration;
    let base = Duration::from_secs(30);
    let cap = Duration::from_secs(1800);
    assert_eq!(engine::backoff(0, base, cap, 1.0), base);
    assert_eq!(engine::backoff(0, base, cap, 0.0), base / 2);
    assert_eq!(engine::backoff(3, base, cap, 1.0), base * 8);
    assert_eq!(engine::backoff(40, base, cap, 1.0), cap);
    for _ in 0..100 {
        let unit = engine::jitter();
        assert!((0.0..=1.0).contains(&unit));
        let delay = engine::backoff(2, base, cap, unit);
        assert!(delay >= base * 2 && delay <= base * 4);
    }
}

// ---------------------------------------------------------------- the worker

fn wait_until(what: &str, done: impl Fn() -> bool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while !done() {
        assert!(std::time::Instant::now() < deadline, "timed out waiting until {what}");
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

impl Install {
    /// Start the worker against `cloud`, with this install's auth.
    fn start_worker(&self, cloud: &FakeCloud) {
        self.start_worker_with_auth(cloud, FakeAuth::with(&self.auth.token.lock().unwrap().clone().unwrap_or_default()));
    }

    fn start_worker_with_auth(&self, cloud: &FakeCloud, auth: FakeAuth) {
        let config = cloud.config.clone();
        register_collection(&self.core, self.items.clone()).unwrap();
        worker::start_with(self.core.clone(), Arc::new(move || Some(config.clone())), Arc::new(auth));
    }
}

#[test]
fn the_worker_runs_on_a_local_change_and_on_the_account_changing() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.start_worker(&cloud);
    mac1.put("theme", json!({ "value": "dark" }));
    notify_local_change(&mac1.core);
    wait_until("the change reaches the cloud", || cloud.records(&owner_of("ana")).contains_key("theme"));

    mac1.put("font", json!({ "size": 13 }));
    notify_local_change(&mac1.core);
    wait_until("the next change follows", || cloud.records(&owner_of("ana")).contains_key("font"));

    // Signing out wakes it too; the pass it runs then makes no request.
    let passes = mac1.core.sync.passes();
    let requests = cloud.request_count();
    crate::bridge_account::sign_out(&mac1.core).ok();
    wait_until("the account change wakes a pass", || mac1.core.sync.passes() > passes);
    assert_eq!(cloud.request_count(), requests, "signed out: no request");
}

#[test]
fn starting_twice_runs_one_worker() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.start_worker(&cloud);
    mac1.start_worker(&cloud);
    wake(&mac1.core);
    wait_until("a pass ran", || mac1.core.sync.passes() >= 1);
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert_eq!(cloud.requests_matching("GET /v1/me"), 1, "one worker, one pass");
}

#[test]
fn a_slow_server_never_blocks_the_database_or_a_wake() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.with(|state| state.delay = std::time::Duration::from_secs(3));
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("theme", json!({ "value": "dark" }));
    let started = std::time::Instant::now();
    mac1.start_worker(&cloud);
    assert!(started.elapsed() < std::time::Duration::from_millis(100), "starting returns at once");
    wake(&mac1.core);
    wait_until("a request is in flight", || cloud.request_count() > 0);
    assert!(mac1.core.sync.state().syncing);
    let reading = std::time::Instant::now();
    let switches = store::switches(&mac1.core.try_db().unwrap(), "ana").unwrap();
    assert!(!switches.is_empty());
    assert!(reading.elapsed() < std::time::Duration::from_millis(200), "the database is free while the cloud is slow");
    let waking = std::time::Instant::now();
    wake(&mac1.core);
    notify_local_change(&mac1.core);
    assert!(waking.elapsed() < std::time::Duration::from_millis(50));
}

#[test]
fn a_failing_server_is_reported_in_plain_words_and_backs_off() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.with(|state| state.fail_with = Some(500));
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    register_collection(&mac1.core, mac1.items.clone()).unwrap();
    let result = worker::run_once(&mac1.core, Some(&cloud.config), &mac1.auth);
    assert_eq!(result, Err(PassError::Server(500)));
    let state = mac1.core.sync.state();
    assert!(!state.syncing);
    assert_eq!(state.last_error.as_deref(), Some("Bridge Cloud had a problem (error 500). Bridge will try again."));
    cloud.with(|state| state.fail_with = None);
    synced(worker::run_once(&mac1.core, Some(&cloud.config), &mac1.auth));
    assert_eq!(mac1.core.sync.state().last_error, None, "a good pass clears it");
}

#[test]
fn a_collection_name_the_cloud_refuses_is_not_registered() {
    struct Bad;
    impl Collection for Bad {
        fn name(&self) -> &'static str {
            "Bad Name"
        }
        fn schema_version(&self) -> u32 {
            1
        }
        fn changes_since(&self, _: &rusqlite::Connection, _: Option<&str>) -> Result<LocalChanges, crate::BridgeError> {
            Ok(LocalChanges::default())
        }
        fn apply_record(&self, _: &rusqlite::Transaction<'_>, _: &PulledRecord<'_>) -> Result<Applied, crate::BridgeError> {
            Ok(Applied::Done)
        }
        fn apply_tombstone(&self, _: &rusqlite::Transaction<'_>, _: &str) -> Result<Applied, crate::BridgeError> {
            Ok(Applied::Done)
        }
    }
    let mac1 = Install::new(None, "tok");
    assert!(register_collection(&mac1.core, Arc::new(Bad)).is_err());
    assert!(mac1.core.sync.collections().is_empty());
}

// ---------------------------------------------------------------- status and the switch

use bridge_protocol::messages::SetSyncCollectionParams;

fn switch(collection: &str, enabled: bool) -> SetSyncCollectionParams {
    SetSyncCollectionParams { collection: collection.into(), enabled }
}

#[test]
fn status_is_unavailable_with_a_reason_when_signed_out_or_without_an_address() {
    let cloud = cloud_with(&[]);
    let mac = Install::new(None, "tok");
    register_collection(&mac.core, mac.items.clone()).unwrap();
    let reason = |config: Option<&Config>, account| status::status_with(&mac.core, config, account).unwrap().reason;
    assert_eq!(reason(None, true).as_deref(), Some("This build of Bridge has no Bridge Cloud address, so it does not sync."));
    assert_eq!(reason(Some(&cloud.config), false).as_deref(), Some("Sync needs a Bridge sign-in, which this build of Bridge does not have."));
    assert_eq!(reason(Some(&cloud.config), true).as_deref(), Some("Sign in to Bridge to sync."));
    let signed_out = status::status_with(&mac.core, Some(&cloud.config), true).unwrap();
    assert!(!signed_out.available);
    assert_eq!(signed_out.collections.len(), 1, "what this build can sync is listed even signed out");
    assert!(!signed_out.collections[0].enabled);

    mac.sign_in("ana");
    let signed_in = status::status_with(&mac.core, Some(&cloud.config), true).unwrap();
    assert!(signed_in.available && signed_in.reason.is_none());
    assert!(!signed_in.collections[0].enabled, "off until the person turns it on");
}

#[test]
fn the_switch_needs_an_available_host_and_a_known_collection() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(None, "tok_mac1");
    register_collection(&mac.core, mac.items.clone()).unwrap();
    let refused = status::set_collection_with(&mac.core, Some(&cloud.config), true, &switch(ITEMS, true)).unwrap_err();
    assert_eq!(refused.to_string(), crate::BridgeError::Invalid("Sign in to Bridge to sync.".into()).to_string());

    mac.sign_in("ana");
    let unknown = status::set_collection_with(&mac.core, Some(&cloud.config), true, &switch("not_synced", true)).unwrap_err();
    assert!(unknown.to_string().contains("does not sync that"));

    let mut events = mac.core.events.subscribe();
    let on = status::set_collection_with(&mac.core, Some(&cloud.config), true, &switch(ITEMS, true)).unwrap();
    assert!(on.collections[0].enabled);
    assert!(matches!(events.blocking_recv(), Ok(crate::events::CoreEvent::SyncChanged)));
    assert_eq!(cloud.request_count(), 0, "turning it on answers at once; the worker does the work");
}

#[test]
fn turning_a_collection_off_through_the_switch_clears_nothing() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    register_collection(&mac.core, mac.items.clone()).unwrap();
    mac.put("theme", json!({ "value": "dark" }));
    cloud.with(|state| state.lose_push_acks = true);
    assert!(mac.sync(&cloud).is_err());
    let off = status::set_collection_with(&mac.core, Some(&cloud.config), true, &switch(ITEMS, false)).unwrap();
    assert!(!off.collections[0].enabled);
    assert_eq!(off.collections[0].pending, 1, "the queued change is still there");
    assert_eq!(mac.outbox().len(), 1);
}

#[test]
fn a_slow_server_never_blocks_status_or_run_now() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.with(|state| state.delay = std::time::Duration::from_secs(3));
    let mac = Install::new(Some("ana"), "tok_mac1");
    mac.put("theme", json!({ "value": "dark" }));
    mac.start_worker(&cloud);
    wake(&mac.core);
    wait_until("a request is in flight", || cloud.request_count() > 0);
    let asking = std::time::Instant::now();
    let during = status::status_with(&mac.core, Some(&cloud.config), true).unwrap();
    assert!(during.syncing);
    let now = run_now(&mac.core).unwrap();
    assert!(asking.elapsed() < std::time::Duration::from_millis(300), "{:?}", asking.elapsed());
    assert!(!now.collections.is_empty());
}

#[test]
fn status_counts_pending_and_explains_a_refused_change() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.with(|state| {
        state.refuse_ids.insert("huge".into());
    });
    let mac = Install::new(Some("ana"), "tok_mac1");
    register_collection(&mac.core, mac.items.clone()).unwrap();
    mac.put("huge", json!({ "value": 1 }));
    synced(mac.sync(&cloud));
    let status = status::status_with(&mac.core, Some(&cloud.config), true).unwrap();
    let items = &status.collections[0];
    assert_eq!(items.pending, 0, "a parked change is not pending");
    assert!(items.last_error.as_deref().unwrap().contains("not synced"), "{:?}", items.last_error);
    assert!(items.last_synced_at.is_some());
}

#[test]
fn a_pass_stops_before_writing_when_someone_else_signs_in_mid_pass() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    cloud.with(|state| state.delay = std::time::Duration::from_millis(600));
    let mac = Arc::new(Install::new(Some("ana"), "tok_ana"));
    mac.put("anas", json!({ "value": 1 }));
    let running = {
        let mac = mac.clone();
        let config = cloud.config.clone();
        std::thread::spawn(move || engine::run(&mac.core, Some(&config), &mac.auth, &mac.collections(), chrono::Utc::now()))
    };
    wait_until("the pass has asked who this is", || cloud.request_count() > 0);
    mac.sign_in("ben");
    assert_eq!(running.join().unwrap(), Err(PassError::PersonChanged));
    let tracked: i64 = mac.core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM sync_state", [], |row| row.get(0)).unwrap();
    assert_eq!(tracked, 0, "no cursor was written for Ana once Ben was signed in");
    assert!(mac.outbox().is_empty(), "and nothing of Ana's was queued");
}

#[test]
fn a_retired_core_runs_no_more_passes() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.start_worker(&cloud);
    wake(&mac1.core);
    wait_until("a pass ran", || mac1.core.sync.passes() >= 1);
    mac1.core.retire();
    let passes = mac1.core.sync.passes();
    wake(&mac1.core);
    std::thread::sleep(std::time::Duration::from_millis(400));
    assert_eq!(mac1.core.sync.passes(), passes, "the worker stopped with its core");
}

// ---------------------------------------------------------------- devices and deleting cloud data

impl Install {
    fn list_devices(&self, cloud: &FakeCloud) -> Result<bridge_protocol::messages::SyncDevices, crate::BridgeError> {
        devices::list_devices_with(&self.core, Some(&cloud.config), true, &self.auth)
    }

    fn revoke(&self, cloud: &FakeCloud, id: &str) -> Result<bridge_protocol::messages::SyncDevices, crate::BridgeError> {
        devices::revoke_device_with(&self.core, Some(&cloud.config), true, &self.auth, id)
    }

    fn delete_cloud_data(&self, cloud: &FakeCloud) -> Result<bridge_protocol::messages::SyncStatus, crate::BridgeError> {
        devices::delete_cloud_data_with(&self.core, Some(&cloud.config), true, &self.auth)
    }

    fn device_id(&self, person: &str) -> String {
        store::device(&self.core.db.lock().unwrap(), person).unwrap().id
    }

    fn count(&self, table: &str) -> i64 {
        self.core.db.lock().unwrap().query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0)).unwrap()
    }
}

fn ids(devices: &bridge_protocol::messages::SyncDevices) -> Vec<&str> {
    devices.devices.iter().map(|device| device.id.as_str()).collect()
}

#[test]
fn listing_devices_marks_this_mac_and_leaves_out_revoked_ones() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    synced(mac.sync(&cloud));
    let this_mac = mac.device_id("ana");
    cloud.add_device("ana", "dev_older", "Old Mac", Some("2026-10-01T00:00:00.000Z"));
    cloud.add_device("ana", "dev_newer", "Studio", Some("2026-11-28T00:00:00.000Z"));
    cloud.add_device("ana", "dev_never", "Unseen", None);
    cloud.add_device("ana", "dev_gone", "Sold Mac", Some("2026-11-29T00:00:00.000Z"));
    cloud.revoke_device("dev_gone");
    cloud.add_device("ben", "dev_ben", "Ben's Mac", Some("2026-11-29T00:00:00.000Z"));

    let listed = mac.list_devices(&cloud).unwrap();
    assert_eq!(ids(&listed), [this_mac.as_str(), "dev_newer", "dev_older", "dev_never"], "this Mac, then the most recently seen");
    let current: Vec<bool> = listed.devices.iter().map(|device| device.current).collect();
    assert_eq!(current, [true, false, false, false]);
    assert_eq!(listed.devices[1].name, "Studio");
    assert_eq!(listed.devices[1].platform, "macos");
    assert_eq!(listed.devices[1].last_seen_at.as_deref(), Some("2026-11-28T00:00:00.000Z"));
    assert_eq!(listed.devices[3].last_seen_at, None);
}

#[test]
fn a_mac_that_never_synced_registers_itself_to_open_a_shared_page() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    let params = bridge_protocol::messages::GetArtifactParams { artifact_id: "art_0123456789abcdefABCDEFgh".into() };
    let artifact = super::artifacts::get_with(&mac.core, &cloud.config, &mac.auth, &params).unwrap();
    assert_eq!(artifact.viewer_role, bridge_protocol::messages::ArtifactRole::Viewer);
    assert_eq!(cloud.requests_matching("POST /v1/devices"), 1);
    assert_eq!(cloud.requests_matching("GET /v1/artifacts/"), 2, "refused once, then read");
    super::artifacts::get_with(&mac.core, &cloud.config, &mac.auth, &params).unwrap();
    assert_eq!(cloud.requests_matching("POST /v1/devices"), 1, "registered once");
    assert_eq!(cloud.requests_matching("GET /v1/artifacts/"), 3);
}

#[test]
fn listing_devices_registers_this_mac_when_it_has_no_device_yet() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    assert_eq!(mac.count("sync_device"), 0);
    let listed = mac.list_devices(&cloud).unwrap();
    let this_mac = mac.device_id("ana");
    assert_eq!(ids(&listed), [this_mac.as_str()]);
    assert!(listed.devices[0].current);
    assert_eq!(cloud.devices_of("ana"), vec![(this_mac.clone(), false)]);
    assert_eq!(cloud.requests_matching("POST /v1/devices"), 1);

    mac.list_devices(&cloud).unwrap();
    assert_eq!(cloud.requests_matching("POST /v1/devices"), 1, "registered once");
    assert_eq!(mac.count("sync_device"), 1);
}

#[test]
fn revoking_this_mac_is_refused_without_a_request() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    let this_mac = mac.device_id("ana");
    let refused = mac.revoke(&cloud, &this_mac).unwrap_err();
    assert_eq!(
        refused.to_string(),
        crate::BridgeError::Invalid("This is the Mac you are using, so it cannot be removed here.".into()).to_string()
    );
    assert_eq!(cloud.request_count(), 0);
    assert_eq!(mac.auth.refreshes.load(Ordering::SeqCst), 0);
}

#[test]
fn revoking_another_device_returns_the_list_without_it() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    cloud.add_device("ana", "dev_other", "Other Mac", Some("2026-11-28T00:00:00.000Z"));
    let this_mac = mac.device_id("ana");
    assert_eq!(ids(&mac.list_devices(&cloud).unwrap()), [this_mac.as_str(), "dev_other"]);

    let mut events = mac.core.events.subscribe();
    let after = mac.revoke(&cloud, "dev_other").unwrap();
    assert_eq!(ids(&after), [this_mac.as_str()]);
    assert!(matches!(events.blocking_recv(), Ok(crate::events::CoreEvent::SyncChanged)));
    assert!(cloud.devices_of("ana").contains(&("dev_other".into(), true)));

    // Already revoked: not an error.
    assert_eq!(ids(&mac.revoke(&cloud, "dev_other").unwrap()), [this_mac.as_str()]);
}

#[test]
fn revoking_a_device_that_is_not_mine_is_an_error() {
    let cloud = cloud_with(&[("ana", "tok_mac1"), ("ben", "tok_ben")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    cloud.add_device("ben", "dev_ben", "Ben's Mac", None);
    let not_mine = mac.revoke(&cloud, "dev_ben").unwrap_err();
    assert!(not_mine.to_string().contains("not one of yours"), "{not_mine}");
    assert_eq!(cloud.devices_of("ben"), vec![("dev_ben".into(), false)], "Ben's device is untouched");
    let nonsense = mac.revoke(&cloud, "../owners/own_ana").unwrap_err();
    assert!(nonsense.to_string().contains("not one of yours"), "{nonsense}");
    assert_eq!(cloud.requests_matching("owners"), 0, "an id that is not an id never reaches a path");
}

#[test]
fn deleting_cloud_data_turns_every_collection_off_and_clears_the_outbox() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    register_collection(&mac.core, mac.items.clone()).unwrap();
    store::set_enabled(&mac.core.db.lock().unwrap(), "ana", "other_items", true).unwrap();
    mac.put("theme", json!({ "value": "dark" }));
    synced(mac.sync(&cloud));
    mac.put("font", json!({ "size": 13 }));
    cloud.with(|state| state.lose_push_acks = true);
    assert!(mac.sync(&cloud).is_err());
    cloud.with(|state| state.lose_push_acks = false);
    // Something queued, a cursor, a watermark and a rev, all for Ana's owner.
    assert_eq!(mac.outbox().len(), 1);
    assert!(mac.count("sync_state") > 0 && mac.count("sync_record_revs") > 0);
    let device_before = mac.device_id("ana");

    let mut events = mac.core.events.subscribe();
    let status = mac.delete_cloud_data(&cloud).unwrap();
    assert!(status.available);
    assert!(status.collections.iter().all(|collection| !collection.enabled && collection.pending == 0), "{status:?}");
    assert!(store::switches(&mac.core.db.lock().unwrap(), "ana").unwrap().iter().all(|switch| !switch.enabled), "every collection, registered or not");
    assert!(mac.outbox().is_empty());
    for table in ["sync_state", "sync_record_revs", "sync_local_refusals"] {
        assert_eq!(mac.count(table), 0, "{table}");
    }
    assert!(matches!(events.blocking_recv(), Ok(crate::events::CoreEvent::SyncChanged)));
    assert!(cloud.records(&owner_of("ana")).is_empty(), "the cloud holds nothing of Ana's");
    assert_eq!(mac.device_id("ana"), device_before, "the device row stays");
    assert_eq!(mac.items().len(), 2, "the local records stay");
}

#[test]
fn a_failed_delete_leaves_the_collections_as_they_were() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    register_collection(&mac.core, mac.items.clone()).unwrap();
    mac.put("theme", json!({ "value": "dark" }));
    synced(mac.sync(&cloud));
    mac.put("font", json!({ "size": 13 }));
    cloud.with(|state| state.lose_push_acks = true);
    assert!(mac.sync(&cloud).is_err());
    cloud.with(|state| state.lose_push_acks = false);
    let snapshot = |mac: &Install| {
        let db = mac.core.db.lock().unwrap();
        (
            store::switches(&db, "ana").unwrap(),
            store::cursor(&db, &owner_of("ana"), ITEMS).unwrap(),
            store::record_rev(&db, &owner_of("ana"), ITEMS, "theme").unwrap(),
        )
    };
    let before = (snapshot(&mac), mac.outbox());
    assert_eq!(before.1.len(), 1);

    cloud.with(|state| state.fail_owner_delete = true);
    let failed = mac.delete_cloud_data(&cloud).unwrap_err();
    assert!(failed.to_string().contains("error 500"), "{failed}");
    assert_eq!((snapshot(&mac), mac.outbox()), before, "nothing local changed");
    assert!(status::status_with(&mac.core, Some(&cloud.config), true).unwrap().collections[0].enabled);
    assert!(!cloud.records(&owner_of("ana")).is_empty(), "and nothing in the cloud");
}

#[test]
fn sync_turned_on_again_after_a_delete_pushes_every_local_record() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    register_collection(&mac.core, mac.items.clone()).unwrap();
    mac.put("theme", json!({ "value": "dark" }));
    mac.put("font", json!({ "size": 13 }));
    synced(mac.sync(&cloud));
    mac.delete_cloud_data(&cloud).unwrap();
    assert_eq!(mac.sync(&cloud), Ok(Outcome::Idle(Idle::NothingOn)), "off after a delete");

    let fresh = cloud.personal_owner("ana");
    assert_ne!(fresh, owner_of("ana"), "the cloud gives Ana a new owner");
    let before = cloud.request_count();
    status::set_collection_with(&mac.core, Some(&cloud.config), true, &switch(ITEMS, true)).unwrap();
    synced(mac.sync(&cloud));
    let records = cloud.records(&fresh);
    assert_eq!(records.keys().map(String::as_str).collect::<Vec<_>>(), ["font", "theme"], "every local record went up again");
    assert!(records.values().all(|record| record.rev == 1));
    assert!(mac.outbox().is_empty());
    let requests: Vec<String> = cloud.with(|state| state.requests[before..].to_vec());
    let pulls: Vec<&String> = requests.iter().filter(|line| line.contains("/records?")).collect();
    assert!(pulls.first().is_some_and(|line| line.contains(&format!("/v1/owners/{fresh}/records?after=0"))), "{pulls:?}");
    assert!(requests.iter().all(|line| !line.contains(&format!("/v1/owners/{}/", owner_of("ana")))), "nothing to the deleted owner: {requests:?}");
}

#[test]
fn the_three_methods_make_no_request_when_sync_is_unavailable() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let signed_in = Install::new(Some("ana"), "tok_mac1");
    let signed_out = Install::new(None, "tok_mac1");
    for (mac, config, account) in [(&signed_in, None, true), (&signed_in, Some(&cloud.config), false), (&signed_out, Some(&cloud.config), true)] {
        let reason = status::status_with(&mac.core, config, account).unwrap().reason.unwrap();
        let expected = crate::BridgeError::Invalid(reason.clone()).to_string();
        let listed = devices::list_devices_with(&mac.core, config, account, &mac.auth).unwrap_err();
        let revoked = devices::revoke_device_with(&mac.core, config, account, &mac.auth, "dev_other").unwrap_err();
        let deleted = devices::delete_cloud_data_with(&mac.core, config, account, &mac.auth).unwrap_err();
        for error in [listed, revoked, deleted] {
            assert_eq!(error.to_string(), expected, "{reason}");
        }
    }
    assert_eq!(cloud.request_count(), 0, "not one request to Bridge Cloud");
    assert_eq!(signed_in.auth.refreshes.load(Ordering::SeqCst) + signed_out.auth.refreshes.load(Ordering::SeqCst), 0, "not even a token refresh");
    assert_eq!(signed_in.count("sync_device"), 0, "and no device row made");
}

#[test]
fn an_expired_token_is_refreshed_once_for_a_device_call() {
    let cloud = cloud_with(&[("ana", "tok_good")]);
    let mac = Install::new(Some("ana"), "tok_expired");
    *mac.auth.refreshed.lock().unwrap() = Some("tok_good".into());
    let listed = mac.list_devices(&cloud).unwrap();
    assert_eq!(listed.devices.len(), 1);
    assert_eq!(mac.auth.refreshes.load(Ordering::SeqCst), 1);

    let refused = Install::new(Some("ana"), "tok_bad");
    *refused.auth.refreshed.lock().unwrap() = Some("tok_still_bad".into());
    assert!(refused.list_devices(&cloud).is_err());
    assert_eq!(refused.auth.refreshes.load(Ordering::SeqCst), 1, "once, then it gives up");
}

const DELETED_THEN_SOMEONE_ELSE: &str = "The cloud data was deleted, and someone else has signed in to Bridge since.";

/// A cloud data delete on another thread.
fn delete_in_background(
    mac: &Arc<Install>,
    cloud: &FakeCloud,
) -> std::thread::JoinHandle<Result<bridge_protocol::messages::SyncStatus, crate::BridgeError>> {
    let mac = mac.clone();
    let config = cloud.config.clone();
    std::thread::spawn(move || devices::delete_cloud_data_with(&mac.core, Some(&config), true, &mac.auth))
}

/// A worker pass on another thread, as the worker runs it.
fn worker_pass_in_background(mac: &Arc<Install>, cloud: &FakeCloud) -> std::thread::JoinHandle<Result<Outcome, PassError>> {
    let mac = mac.clone();
    let config = cloud.config.clone();
    std::thread::spawn(move || worker::run_once(&mac.core, Some(&config), &mac.auth))
}

impl Install {
    fn rows_for_owner(&self, table: &str, owner: &str) -> i64 {
        self.core.db.lock().unwrap().query_row(&format!("SELECT COUNT(*) FROM {table} WHERE owner_id = ?1"), [owner], |row| row.get(0)).unwrap()
    }

    fn bookkeeping(&self) -> Vec<i64> {
        ["sync_state", "sync_outbox", "sync_record_revs", "sync_local_refusals"].iter().map(|table| self.count(table)).collect()
    }
}

#[test]
fn a_delete_racing_a_worker_pass_leaves_nothing_in_the_cloud() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Arc::new(Install::new(Some("ana"), "tok_mac1"));
    register_collection(&mac.core, mac.items.clone()).unwrap();
    mac.put("theme", json!({ "value": "dark" }));
    synced(worker::run_once(&mac.core, Some(&cloud.config), &mac.auth));

    // The cloud has deleted the owner; its answer is still on the way.
    cloud.with(|state| state.hold = Some(("DELETE /v1/owners/".into(), std::time::Duration::from_millis(800))));
    let delete = delete_in_background(&mac, &cloud);
    wait_until("the delete reaches the cloud", || cloud.arrived_matching("DELETE /v1/owners/") == 1);
    mac.put("font", json!({ "size": 13 }));
    let asked = cloud.arrived_matching("GET /v1/me");
    let pass = worker_pass_in_background(&mac, &cloud);
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert_eq!(cloud.arrived_matching("GET /v1/me"), asked, "the pass waits for the delete instead of finding the fresh owner");

    delete.join().unwrap().unwrap();
    assert_eq!(pass.join().unwrap(), Ok(Outcome::Idle(Idle::NothingOn)), "the pass reads the switches the delete left");
    assert_eq!(cloud.all_records(), Vec::<String>::new(), "no record under any owner");
    assert_eq!(mac.items().keys().map(String::as_str).collect::<Vec<_>>(), ["font", "theme"], "the local records stay");
    assert!(store::switches(&mac.core.db.lock().unwrap(), "ana").unwrap().iter().all(|switch| !switch.enabled));
    assert_eq!(mac.bookkeeping(), [0, 0, 0, 0]);
}

#[test]
fn a_pull_in_flight_during_a_delete_applies_nothing_afterwards() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac = Arc::new(Install::new(Some("ana"), "tok_mac1"));
    register_collection(&mac.core, mac.items.clone()).unwrap();
    mac.put("theme", json!({ "value": "dark" }));
    synced(worker::run_once(&mac.core, Some(&cloud.config), &mac.auth));
    cloud.seed(&owner_of("ana"), ITEMS, "remote", json!({ "from": "another Mac" }));

    // The page is read in the cloud; it reaches the pass only later.
    cloud.with(|state| state.hold = Some(("/records?".into(), std::time::Duration::from_millis(800))));
    let pulls = cloud.arrived_matching("/records?");
    let pass = worker_pass_in_background(&mac, &cloud);
    wait_until("the pull reaches the cloud", || cloud.arrived_matching("/records?") > pulls);
    let delete = delete_in_background(&mac, &cloud);
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert_eq!(cloud.arrived_matching("DELETE /v1/owners/"), 0, "the delete waits for the pass");

    synced(pass.join().unwrap());
    delete.join().unwrap().unwrap();
    assert_eq!(mac.bookkeeping(), [0, 0, 0, 0], "nothing the pull brought is recorded after the cleanup");
    assert_eq!(worker::run_once(&mac.core, Some(&cloud.config), &mac.auth), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(mac.bookkeeping(), [0, 0, 0, 0]);
    assert_eq!(cloud.all_records(), Vec::<String>::new());
}

#[test]
fn a_person_change_mid_delete_returns_the_error_and_cleans_up_only_the_first_person() {
    let cloud = cloud_with(&[("ana", "tok_mac1"), ("ben", "tok_ben")]);
    let mac = Arc::new(Install::new(Some("ana"), "tok_mac1"));
    register_collection(&mac.core, mac.items.clone()).unwrap();
    mac.put("theme", json!({ "value": "dark" }));
    synced(worker::run_once(&mac.core, Some(&cloud.config), &mac.auth));
    // Ben has synced on this Mac too.
    mac.sign_in("ben");
    mac.turn_on("ben");
    *mac.auth.token.lock().unwrap() = Some("tok_ben".into());
    synced(worker::run_once(&mac.core, Some(&cloud.config), &mac.auth));
    let bens = mac.rows_for_owner("sync_state", &owner_of("ben"));
    assert!(bens > 0);
    mac.sign_in("ana");
    *mac.auth.token.lock().unwrap() = Some("tok_mac1".into());

    cloud.with(|state| state.hold = Some(("DELETE /v1/owners/".into(), std::time::Duration::from_millis(600))));
    let delete = delete_in_background(&mac, &cloud);
    wait_until("the delete reaches the cloud", || cloud.arrived_matching("DELETE /v1/owners/") == 1);
    mac.sign_in("ben");

    let error = delete.join().unwrap().unwrap_err();
    assert_eq!(error.to_string(), crate::BridgeError::Invalid(DELETED_THEN_SOMEONE_ELSE.into()).to_string(), "not Ben's status");
    let db = mac.core.db.lock().unwrap();
    assert!(store::switches(&db, "ana").unwrap().iter().all(|switch| !switch.enabled), "Ana's cleanup still ran");
    assert!(store::switches(&db, "ben").unwrap().iter().any(|switch| switch.collection == ITEMS && switch.enabled), "Ben's switch is untouched");
    drop(db);
    assert_eq!(mac.rows_for_owner("sync_state", &owner_of("ana")), 0);
    assert_eq!(mac.rows_for_owner("sync_state", &owner_of("ben")), bens);
    assert!(cloud.records(&owner_of("ana")).is_empty());
    assert!(!cloud.records(&owner_of("ben")).is_empty(), "Ben's cloud data stays");
}

#[test]
fn revoking_after_a_person_change_checks_the_sessions_device() {
    let cloud = cloud_with(&[("ana", "tok_mac1"), ("ben", "tok_ben")]);
    let mac = Install::new(Some("ana"), "tok_mac1");
    synced(mac.sync(&cloud));
    let anas = mac.device_id("ana");
    mac.sign_in("ben");
    mac.turn_on("ben");
    *mac.auth.token.lock().unwrap() = Some("tok_ben".into());
    synced(mac.sync(&cloud));
    let bens = mac.device_id("ben");
    assert_ne!(anas, bens);

    let requests = cloud.request_count();
    let refused = mac.revoke(&cloud, &bens).unwrap_err();
    assert!(refused.to_string().contains("This is the Mac you are using"), "{refused}");
    assert_eq!(cloud.request_count(), requests, "refused without a request");
    let not_bens = mac.revoke(&cloud, &anas).unwrap_err();
    assert!(not_bens.to_string().contains("not one of yours"), "{not_bens}");
    assert_eq!(cloud.devices_of("ana"), vec![(anas, false)], "Ana's device is untouched");
    assert_eq!(cloud.devices_of("ben"), vec![(bens, false)]);
}

#[test]
fn relisting_devices_during_a_pass_after_a_revoke_makes_one_new_device() {
    let cloud = cloud_with(&[("ana", "tok_first")]);
    let mac = Install::new(Some("ana"), "tok_first");
    synced(mac.sync(&cloud));
    let first = store::device(&mac.core.db.lock().unwrap(), "ana").unwrap().id;
    cloud.revoke_device(&first);
    cloud.sign_in("ana", "tok_second", "session_second");
    *mac.auth.token.lock().unwrap() = Some("tok_second".into());
    *mac.auth.refreshed.lock().unwrap() = Some("tok_second".into());
    cloud.with(|state| state.delay = std::time::Duration::from_millis(150));
    std::thread::scope(|scope| {
        let pass = scope.spawn(|| mac.sync(&cloud));
        let list = scope.spawn(|| mac.list_devices(&cloud));
        synced(pass.join().unwrap());
        assert_eq!(list.join().unwrap().unwrap().devices.len(), 1);
    });
    let stored = store::device(&mac.core.db.lock().unwrap(), "ana").unwrap().id;
    let live: Vec<_> = cloud.devices_of("ana").into_iter().filter(|(_, revoked)| !revoked).collect();
    assert_eq!(live, vec![(stored, false)], "one live device for this Mac");
}

// ---------------------------------------------------------------- review fixes

/// Run one pass on another thread, so a test can act while a request is in flight.
fn pass_in_background(mac: &Arc<Install>, cloud: &FakeCloud) -> std::thread::JoinHandle<Result<Outcome, PassError>> {
    let mac = mac.clone();
    let config = cloud.config.clone();
    std::thread::spawn(move || engine::run(&mac.core, Some(&config), &mac.auth, &mac.collections(), chrono::Utc::now()))
}

#[test]
fn an_edit_made_while_a_pull_is_in_flight_survives_and_goes_out() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.sign_in("ana", "tok_mac2", "session_mac2");
    let mac1 = Arc::new(Install::new(Some("ana"), "tok_mac1"));
    let mac2 = Install::new(Some("ana"), "tok_mac2");
    mac1.put("theme", json!({ "value": "dark" }));
    synced(mac1.sync(&cloud));
    synced(mac2.sync(&cloud));
    mac2.put("theme", json!({ "value": "from mac2" }));
    synced(mac2.sync(&cloud));

    cloud.with(|state| state.delay = std::time::Duration::from_millis(500));
    let pulls_before = cloud.arrived_matching("/records?");
    let running = pass_in_background(&mac1, &cloud);
    wait_until("mac1's pull is in flight", || cloud.arrived_matching("/records?") > pulls_before);
    mac1.put("theme", json!({ "value": "edited during the pull" }));
    synced(running.join().unwrap());
    cloud.with(|state| state.delay = std::time::Duration::ZERO);

    assert_eq!(mac1.items()["theme"], json!({ "value": "edited during the pull" }), "the pulled record did not overwrite it");
    assert_eq!(cloud.records(&owner_of("ana"))["theme"].payload, json!({ "value": "edited during the pull" }), "and it went out");
    synced(mac2.sync(&cloud));
    assert_eq!(mac2.items(), mac1.items());
}

#[test]
fn a_collection_turned_off_mid_pass_gets_no_more_requests() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Arc::new(Install::new(Some("ana"), "tok_mac1"));
    mac1.put("theme", json!({ "value": "dark" }));
    synced(mac1.sync(&cloud));
    mac1.put("theme", json!({ "value": "light" }));

    cloud.with(|state| state.delay = std::time::Duration::from_millis(500));
    let pulls_before = cloud.arrived_matching("/records?");
    let pushes_before = cloud.arrived_matching("records:push");
    let running = pass_in_background(&mac1, &cloud);
    wait_until("the pull is in flight", || cloud.arrived_matching("/records?") > pulls_before);
    store::set_enabled(&mac1.core.db.lock().unwrap(), "ana", ITEMS, false).unwrap();
    running.join().unwrap().ok();

    assert_eq!(cloud.arrived_matching("records:push"), pushes_before, "no push after it was turned off");
    assert_eq!(mac1.outbox(), vec![(owner_of("ana"), "theme".into(), "pending".into())], "the change is kept for when it is on again");
}

#[test]
fn a_scope_only_move_is_pushed_and_a_schema_version_alone_never_rewrites_a_record() {
    let cloud = cloud_with(&[("ana", "tok_old")]);
    cloud.sign_in("ana", "tok_new", "session_new");
    let old = Install::new(Some("ana"), "tok_old");
    old.put("rule", json!({ "text": "early returns" }));
    synced(old.sync(&cloud));

    // The same payload in another scope is a change.
    write_item_in(&old.core.db.lock().unwrap(), "rule", "project:acme/api", Some(&json!({ "text": "early returns" })));
    synced(old.sync(&cloud));
    let record = cloud.records(&owner_of("ana"))["rule"].clone();
    assert_eq!((record.scope_key.as_str(), record.rev), ("project:acme/api", 2));

    // A newer install with the same payload does not rewrite it to restamp
    // its schema version, and the older one does not either.
    let new = Install::new(Some("ana"), "tok_new");
    new.items.newer_schema.store(true, Ordering::SeqCst);
    synced(new.sync(&cloud));
    synced(new.sync(&cloud));
    synced(old.sync(&cloud));
    assert_eq!(cloud.records(&owner_of("ana"))["rule"].rev, 2, "no install rewrote it");
}

#[test]
fn an_older_install_edit_is_not_overwritten_by_a_newer_one() {
    let cloud = cloud_with(&[("ana", "tok_old")]);
    cloud.sign_in("ana", "tok_new", "session_new");
    let old = Install::new(Some("ana"), "tok_old");
    let new = Install::new(Some("ana"), "tok_new");
    new.items.newer_schema.store(true, Ordering::SeqCst);
    old.put("rule", json!({ "text": "v0" }));
    synced(old.sync(&cloud));
    synced(new.sync(&cloud));
    synced(new.sync(&cloud)); // established

    old.put("rule", json!({ "text": "v1" }));
    synced(old.sync(&cloud));
    synced(new.sync(&cloud)); // takes v1, which the newer install now holds at schema 1
    old.put("rule", json!({ "text": "v2" }));
    synced(old.sync(&cloud));
    synced(new.sync(&cloud)); // must take v2, not push its copy of v1

    let record = cloud.records(&owner_of("ana"))["rule"].clone();
    assert_eq!(record.payload, json!({ "text": "v2" }), "the older install's newer edit stands");
    assert_eq!(record.rev, 3);
    assert_eq!(new.items()["rule"], json!({ "text": "v2" }));
}

#[test]
fn a_fresh_collection_turned_off_mid_pull_stays_fresh() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.sign_in("ana", "tok_mac2", "session_mac2");
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("theme", json!({ "value": "chosen on mac1" }));
    synced(mac1.sync(&cloud));

    let mac2 = Arc::new(Install::new(Some("ana"), "tok_mac2"));
    mac2.put("theme", json!({ "value": "a new install's default" }));
    cloud.with(|state| state.delay = std::time::Duration::from_millis(500));
    let pulls_before = cloud.arrived_matching("/records?");
    let running = pass_in_background(&mac2, &cloud);
    wait_until("mac2's first pull is in flight", || cloud.arrived_matching("/records?") > pulls_before);
    store::set_enabled(&mac2.core.db.lock().unwrap(), "ana", ITEMS, false).unwrap();
    running.join().unwrap().ok();
    cloud.with(|state| state.delay = std::time::Duration::ZERO);

    assert!(mac2.outbox().is_empty(), "its default was not queued");
    let cursor = store::cursor(&mac2.core.db.lock().unwrap(), &owner_of("ana"), ITEMS).unwrap().unwrap();
    assert_eq!(cursor.watermark, None, "it is still a first sync");

    mac2.turn_on("ana");
    synced(mac2.sync(&cloud));
    assert_eq!(mac2.items()["theme"], json!({ "value": "chosen on mac1" }), "the cloud still wins");
    assert_eq!(cloud.records(&owner_of("ana"))["theme"].rev, 1);
}

#[test]
fn a_pulled_record_clears_a_parked_change() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    cloud.sign_in("ana", "tok_mac2", "session_mac2");
    cloud.with(|state| state.refuse_marker = Some("refuse_me".into()));
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    let mac2 = Install::new(Some("ana"), "tok_mac2");
    mac1.put("theme", json!({ "value": "dark" }));
    synced(mac1.sync(&cloud));
    synced(mac2.sync(&cloud));

    mac1.put("theme", json!({ "value": "refuse_me" }));
    synced(mac1.sync(&cloud));
    assert_eq!(mac1.outbox(), vec![(owner_of("ana"), "theme".into(), "parked".into())]);
    mac2.put("theme", json!({ "value": "from mac2" }));
    synced(mac2.sync(&cloud));

    synced(mac1.sync(&cloud));
    synced(mac1.sync(&cloud));
    assert!(mac1.outbox().is_empty(), "the parked change was replaced and removed");
    assert_eq!(mac1.collection_error("ana"), None, "and so was its error");
    assert_eq!(mac1.items()["theme"], json!({ "value": "from mac2" }));
    assert_eq!(cloud.records(&owner_of("ana"))["theme"].rev, 2, "mac1 pushed nothing back");
}

#[test]
fn a_local_refusal_keeps_its_error_until_the_record_is_fixed() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("leaky", json!({ "note": format!("ghp_{}", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ") }));
    synced(mac1.sync(&cloud));
    assert!(mac1.collection_error("ana").is_some());
    synced(mac1.sync_at(Some(&cloud), chrono::Utc::now() + chrono::Duration::hours(1)));
    assert!(mac1.collection_error("ana").is_some(), "a later pass does not forget it");
    mac1.put("leaky", json!({ "note": "nothing secret now" }));
    synced(mac1.sync(&cloud));
    assert_eq!(mac1.collection_error("ana"), None, "fixed, so it is gone");
    assert_eq!(cloud.records(&owner_of("ana"))["leaky"].payload, json!({ "note": "nothing secret now" }));
}

#[test]
fn a_404_on_push_sends_one_request() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    mac1.put("theme", json!({ "value": "dark" }));
    cloud.with(|state| state.push_not_found = true);
    synced(mac1.sync(&cloud));
    assert_eq!(cloud.requests_matching("records:push"), 1, "not one per batch");
}

#[test]
fn a_locally_refused_change_publishes_a_sync_hint() {
    let cloud = cloud_with(&[("ana", "tok_mac1")]);
    let mac1 = Install::new(Some("ana"), "tok_mac1");
    register_collection(&mac1.core, mac1.items.clone()).unwrap();
    let events = mac1.core.events.subscribe();
    mac1.put("leaky", json!({ "note": format!("ghp_{}", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ") }));
    synced(worker::run_once(&mac1.core, Some(&cloud.config), &mac1.auth));
    assert!(mac1.collection_error("ana").is_some());
    assert!(
        events.reconciliation_events().iter().any(|event| matches!(event, crate::events::CoreEvent::SyncChanged)),
        "a client is told to reread the status and finds the error"
    );
}

#[test]
fn after_sign_in_again_local_changes_do_not_start_passes() {
    let cloud = cloud_with(&[]);
    let mac1 = Install::new(Some("ana"), "tok_unknown_to_the_cloud");
    mac1.start_worker(&cloud);
    wake(&mac1.core);
    wait_until("the first pass ran", || mac1.core.sync.passes() >= 1);
    assert_eq!(mac1.core.sync.state().last_error.as_deref(), Some(PassError::SignInAgain.message().as_str()));
    let requests = cloud.request_count();
    for _ in 0..3 {
        mac1.put("theme", json!({ "value": "dark" }));
        notify_local_change(&mac1.core);
    }
    std::thread::sleep(std::time::Duration::from_millis(400));
    assert_eq!(mac1.core.sync.passes(), 1, "local changes wait for the person to sign in again");
    assert_eq!(cloud.request_count(), requests);
    wake(&mac1.core);
    wait_until("an account change or sync now still runs a pass", || mac1.core.sync.passes() >= 2);
}

// ---------------------------------------------------------------- second review

#[test]
fn workos_unreachable_is_a_transient_failure_not_sign_in_again() {
    let cloud = cloud_with(&[("ana", "tok_good")]);
    // Offline at startup: no token, and the refresh cannot reach WorkOS.
    let cold = Install::new(Some("ana"), "unused");
    *cold.auth.token.lock().unwrap() = None;
    cold.auth.unreachable.store(true, Ordering::SeqCst);
    assert_eq!(cold.sync(&cloud), Err(PassError::Unreachable));
    assert!(PassError::Unreachable.transient(), "it backs off and retries");

    // An expired token the cloud refuses, while WorkOS is unreachable.
    let expired = Install::new(Some("ana"), "tok_expired");
    expired.auth.unreachable.store(true, Ordering::SeqCst);
    assert_eq!(expired.sync(&cloud), Err(PassError::Unreachable));

    // And the worker still wakes on a local change afterwards.
    cold.start_worker_with_auth(&cloud, {
        let auth = FakeAuth::with("unused");
        *auth.token.lock().unwrap() = None;
        auth.unreachable.store(true, Ordering::SeqCst);
        auth
    });
    wake(&cold.core);
    wait_until("the first pass ran", || cold.core.sync.passes() >= 1);
    notify_local_change(&cold.core);
    wait_until("a local change still runs a pass", || cold.core.sync.passes() >= 2);
    assert_eq!(cold.core.sync.state().last_error.as_deref(), Some(PassError::Unreachable.message().as_str()));
}

#[test]
fn a_person_change_during_a_401_never_mixes_tokens_and_devices() {
    let cloud = cloud_with(&[("ben", "tok_ben")]);
    let mac = Arc::new(Install::new(Some("ana"), "tok_ana_unknown_to_the_cloud"));
    *mac.auth.refreshed.lock().unwrap() = Some("tok_ben".into());
    let anas_device = store::device(&mac.core.db.lock().unwrap(), "ana").unwrap().id;
    cloud.with(|state| state.delay = std::time::Duration::from_millis(500));
    let running = pass_in_background(&mac, &cloud);
    wait_until("ana's /me is in flight", || cloud.arrived_matching("/v1/me") > 0);
    mac.sign_in("ben");
    assert_eq!(running.join().unwrap(), Err(PassError::PersonChanged));
    let mixed = cloud.with(|state| {
        state.credentials.iter().filter(|(token, device, _)| token.as_deref() == Some("tok_ben") && device.as_deref() == Some(anas_device.as_str())).count()
    });
    assert_eq!(mixed, 0, "Ben's token never went out with Ana's device");
    assert_eq!(mac.auth.refreshes.load(Ordering::SeqCst), 0, "no refresh once the person had changed");
}

/// The cloud's own rules for `X-Bridge-Profile` (cloud/src/validate.ts):
/// at most 4096 characters, and each field within its JavaScript length.
fn cloud_accepts_profile(header: &str) -> Option<serde_json::Map<String, Value>> {
    use base64::Engine;
    if header.len() > 4096 {
        return None;
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(header).ok()?;
    let fields: serde_json::Map<String, Value> = serde_json::from_slice(&bytes).ok()?;
    for (key, value) in &fields {
        let text = value.as_str()?;
        let units = text.encode_utf16().count();
        let limit = match key.as_str() {
            "email" => 320,
            "name" => 200,
            "avatar_url" => 2048,
            _ => return None,
        };
        if units == 0 || units > limit {
            return None;
        }
    }
    Some(fields)
}

#[test]
fn profile_hints_always_fit_the_cloud_limits() {
    let person = |email: String, name: String, avatar: Option<String>| bridge_protocol::messages::AccountUser {
        id: "user_1".into(),
        email,
        name,
        avatar_url: avatar,
        organization_id: None,
    };
    // 199 letters and an emoji: 200 characters, 201 JavaScript units. Left out.
    let long_name = format!("{}\u{1F600}", "a".repeat(199));
    let hints = client::profile_hints(&person("ana@example.com".into(), long_name, None)).unwrap();
    let fields = cloud_accepts_profile(&hints).expect("the cloud accepts it");
    assert!(!fields.contains_key("name"));

    // Exactly 200 units of emoji fits.
    let emoji_name = "\u{1F600}".repeat(100);
    let fields = cloud_accepts_profile(&client::profile_hints(&person("ana@example.com".into(), emoji_name.clone(), None)).unwrap()).unwrap();
    assert_eq!(fields["name"], Value::String(emoji_name));

    // Every field at its limit in wide characters: too long together, so the
    // avatar goes and the rest still fits.
    let email = format!("{}@x.com", "\u{4E2D}".repeat(314));
    let name = "\u{4E2D}".repeat(200);
    let avatar = format!("https://cdn.example/{}", "a".repeat(2028));
    let hints = client::profile_hints(&person(email, name, Some(avatar))).unwrap();
    let fields = cloud_accepts_profile(&hints).expect("never a header the cloud refuses");
    assert!(fields.contains_key("email") && fields.contains_key("name"));
    assert!(!fields.contains_key("avatar_url"));

    // Nothing acceptable at all: no header, not a bad one.
    assert_eq!(client::profile_hints(&person("not an email".into(), String::new(), Some("http://x".into()))), None);
}

/// Against the real staging API, so it is not part of the normal run:
/// `cargo test -p bridge-core --lib cloud_sync::tests::live -- --ignored`
#[test]
#[ignore = "talks to Bridge Cloud staging"]
fn live_staging_refuses_a_forged_token_after_one_refresh() {
    let config = Config::parse("https://bridge-cloud-staging.agentclash.dev").unwrap();
    let mac = Install::new(Some("ana"), "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln");
    *mac.auth.refreshed.lock().unwrap() = Some("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ5In0.c2ln".into());
    mac.put("theme", json!({ "value": "dark" }));
    let outcome = engine::run(&mac.core, Some(&config), &mac.auth, &mac.collections(), chrono::Utc::now());
    assert_eq!(outcome, Err(PassError::SignInAgain));
    assert_eq!(mac.auth.refreshes.load(Ordering::SeqCst), 1, "one refresh, then it gives up");
    assert!(mac.outbox().is_empty(), "nothing was queued before the cloud said who this is");
}
