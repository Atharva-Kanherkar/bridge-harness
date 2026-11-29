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
fn migration_113_creates_the_sync_tables_with_no_token_columns() {
    let db = db();
    let columns = |table: &str| -> Vec<String> {
        db.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    assert_eq!(columns("sync_device"), ["id", "name", "created_at", "singleton"]);
    assert_eq!(columns("sync_collections"), ["person_id", "collection", "enabled", "last_synced_at", "last_error", "updated_at"]);
    assert_eq!(columns("sync_state"), ["owner_id", "owner_kind", "collection", "last_seq", "enabled", "local_watermark", "person_id"]);
    assert_eq!(
        columns("sync_outbox"),
        ["id", "owner_id", "collection", "record_id", "scope_key", "schema_version", "base_rev", "payload", "deleted", "status", "last_error", "attempt_count", "next_attempt_at", "created_at"]
    );
    assert_eq!(columns("sync_record_revs"), ["owner_id", "collection", "record_id", "rev", "synced_hash"]);
    for table in ["sync_device", "sync_collections", "sync_state", "sync_outbox", "sync_record_revs"] {
        assert!(columns(table).iter().all(|column| !column.contains("token") && !column.contains("secret")), "{table}");
    }
}

#[test]
fn device_row_is_made_once() {
    let db = db();
    let first = store::device(&db).unwrap();
    let second = store::device(&db).unwrap();
    assert_eq!(first, second);
    assert!(first.id.starts_with("dev_") && first.id.len() == 36, "{}", first.id);
    assert!(!first.name.trim().is_empty() && first.name.chars().count() <= 100);
    let rows: i64 = db.query_row("SELECT COUNT(*) FROM sync_device", [], |row| row.get(0)).unwrap();
    assert_eq!(rows, 1);
    assert!(db.execute("INSERT INTO sync_device(id, name, created_at) VALUES('dev_x', 'x', 'now')", []).is_err(), "one row only");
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
fn the_state_hash_tells_a_tombstone_from_any_payload() {
    let payload = serde_json::json!({ "b": 2, "a": 1 });
    assert_eq!(store::state_hash(Some(&payload)), store::state_hash(Some(&serde_json::json!({ "a": 1, "b": 2 }))));
    assert_ne!(store::state_hash(Some(&payload)), store::state_hash(None));
    assert_ne!(store::state_hash(Some(&serde_json::Value::Null)), store::state_hash(None));
    let nested = |inner: serde_json::Value| serde_json::json!({ "outer": inner, "list": [inner.clone()] });
    assert_eq!(
        store::state_hash(Some(&nested(serde_json::json!({ "y": 1, "x": 2 })))),
        store::state_hash(Some(&nested(serde_json::json!({ "x": 2, "y": 1 })))),
        "nested objects too"
    );
    assert_ne!(store::state_hash(Some(&serde_json::json!(["a", "b"]))), store::state_hash(Some(&serde_json::json!(["b", "a"]))), "arrays keep their order");
}
