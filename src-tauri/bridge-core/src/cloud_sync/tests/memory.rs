//! The `memory` collection (opt-in "About me" memory sync) between two Macs
//! through the fake Cloud API.

use super::*;
use crate::cloud_sync::memory::Memory;
use crate::events::CoreEvent;
use crate::memory_consolidation;
use crate::memory_dream;
use crate::memory_ledger;
use crate::memory_packet::{self, Retrieval};
use crate::memory_retention;
use bridge_protocol::messages::{
    MemoryModelSettings, MemoryModelSource, MemoryRecord, ResolvedMemoryModel, ACCOUNT_MEMORY_SCOPE,
};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection};
use std::collections::BTreeSet;

/// One Mac with the `memory` collection enabled for `person`.
struct Mac {
    _dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
    auth: FakeAuth,
    memory: Arc<Memory>,
}

impl Mac {
    fn new(person: &str, token: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        let mac = Self {
            _dir: dir,
            core,
            auth: FakeAuth::with(token),
            memory: Arc::default(),
        };
        {
            let db = mac.db();
            db.execute(
                "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, ?2, 'Test Person', 'now')",
                params![person, format!("{person}@example.com")],
            )
            .unwrap();
            store::set_enabled(&db, person, "memory", true).unwrap();
        }
        mac
    }

    fn db(&self) -> crate::runtime::DbGuard<'_> {
        self.core.db.lock().unwrap()
    }

    fn collections(&self) -> Vec<Arc<dyn Collection>> {
        vec![self.memory.clone() as Arc<dyn Collection>]
    }

    fn sync(&self, cloud: &FakeCloud) {
        let outcome = engine::run(&self.core, Some(&cloud.config), &self.auth, &self.collections(), Utc::now());
        assert!(matches!(outcome, Ok(Outcome::Synced { .. })), "{outcome:?}");
    }

    fn save(&self, body: &str, kind: Option<&str>) -> MemoryRecord {
        memory_ledger::save(&self.db(), body, kind, None).unwrap()
    }

    fn record(&self, id: &str) -> Option<MemoryRecord> {
        memory_ledger::load_record(&self.db(), id).unwrap()
    }

    fn active_memories(&self) -> Vec<MemoryRecord> {
        memory_ledger::list(&self.db(), ACCOUNT_MEMORY_SCOPE, Some("active")).unwrap().records
    }

    fn retired_memories(&self) -> Vec<MemoryRecord> {
        memory_ledger::list(&self.db(), ACCOUNT_MEMORY_SCOPE, Some("expired")).unwrap().records
    }

    fn error(&self, person: &str) -> Option<String> {
        store::switches(&self.db(), person)
            .unwrap()
            .into_iter()
            .find(|switch| switch.collection == "memory")
            .and_then(|switch| switch.last_error)
    }

    fn outbox(&self) -> usize {
        self.db()
            .query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get::<_, i64>(0))
            .unwrap() as usize
    }
}

fn two_macs() -> (FakeCloud, Mac, Mac) {
    let cloud = cloud_with(&[("ana", "tok_a"), ("ana", "tok_b")]);
    (cloud, Mac::new("ana", "tok_a"), Mac::new("ana", "tok_b"))
}

fn payload_of(cloud: &FakeCloud, id: &str) -> Value {
    cloud
        .records(&owner_of("ana"))
        .get(id)
        .unwrap_or_else(|| panic!("{id} is not in the cloud"))
        .payload
        .clone()
}

fn pushes(cloud: &FakeCloud) -> usize {
    cloud.requests_matching("records:push")
}

fn memory_changes(db: &Connection) -> Vec<(String, i64)> {
    let mut statement = db
        .prepare("SELECT record_id, seq FROM sync_local_changes WHERE collection='memory' ORDER BY seq")
        .unwrap();
    statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

fn resolved_memory_model() -> MemoryModelSettings {
    MemoryModelSettings {
        pinned: None,
        resolved: Some(ResolvedMemoryModel {
            harness: "codex".into(),
            model: Some("gpt-5.4-mini".into()),
            source: MemoryModelSource::Standard,
        }),
        skipped: Vec::new(),
    }
}

/// Every row of a table as text, sorted.
fn dump(db: &Connection, table: &str) -> Vec<Vec<String>> {
    let mut statement = db.prepare(&format!("SELECT * FROM {table}")).unwrap();
    let width = statement.column_count();
    let mut rows: Vec<Vec<String>> = statement
        .query_map([], |row| {
            (0..width)
                .map(|index| row.get::<_, rusqlite::types::Value>(index).map(|value| format!("{value:?}")))
                .collect()
        })
        .unwrap()
        .map(Result::unwrap)
        .collect();
    rows.sort();
    rows
}

#[test]
fn migration_119_adds_memory_triggers_and_synced_from_remote() {
    let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
    let columns: Vec<String> = db
        .prepare("SELECT name FROM pragma_table_info('memory_records')")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(columns.contains(&"synced_from_remote".to_owned()));
    let triggers: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'sync_log_memory_%' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(
        triggers,
        ["sync_log_memory_delete", "sync_log_memory_insert", "sync_log_memory_update"]
    );
    // An existing install upgrading starts with `memory` off and an empty outbox.
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(dir.path()));
    {
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, 'ana', 'ana@example.com', 'Ana', 'now')",
            [],
        )
        .unwrap();
        memory_ledger::save(&db, "I prefer short answers", None, None).unwrap();
    }
    for collection in worker::builtin_collections() {
        register_collection(&core, collection).unwrap();
    }
    let config = Config::parse("http://127.0.0.1:9").unwrap();
    let status = status::status_with(&core, Some(&config), true).unwrap();
    let memory = status
        .collections
        .iter()
        .find(|item| item.collection == "memory")
        .expect("memory collection registered");
    assert!(!memory.enabled, "memory starts off on upgrade");
    let outbox: i64 = core
        .db
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get(0))
        .unwrap();
    assert_eq!(outbox, 0);
}

#[test]
fn memory_change_log_catches_writes_and_ignores_local_only_columns() {
    let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
    let saved = memory_ledger::save(&db, "Use Bun instead of npm", Some("preference"), None).unwrap();
    assert!(memory_changes(&db).iter().any(|(id, _)| id == &saved.id));

    let after_save = store::latest_change(&db, "memory").unwrap();
    // Local-only usage stamp (`last_used_at`) logs nothing.
    memory_retention::stamp_used(&db, [saved.id.as_str()], Utc::now()).unwrap();
    assert_eq!(store::latest_change(&db, "memory").unwrap(), after_save);

    // Local-only columns (`confidence_bps`, `rationale`, `expires_at`) log nothing.
    db.execute(
        "UPDATE memory_records SET confidence_bps=9500, rationale='local note', expires_at='2099-01-01T00:00:00Z' WHERE id=?1",
        params![saved.id],
    )
    .unwrap();
    assert_eq!(store::latest_change(&db, "memory").unwrap(), after_save);

    // Taste writes and non-account scopes log nothing for `memory`.
    memory_ledger::save_taste_rule(&db, ACCOUNT_MEMORY_SCOPE, "review_prefer", "Keep functions short", None).unwrap();
    db.execute(
        "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status, valid_from, created_at, updated_at, layer)
         VALUES('ws_mem', 'workspace:local', 'fact', 'Workspace only', 'user_explicit', 'active', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 'memory')",
        [],
    )
    .unwrap();
    assert_eq!(store::latest_change(&db, "memory").unwrap(), after_save);

    // Approve, supersede, conflict group, retire, and forget all log for `memory`.
    let proposal = memory_ledger::insert_proposal(
        &db,
        ACCOUNT_MEMORY_SCOPE,
        "I live in Pune",
        "fact",
        Some(9000),
        Some("mentioned in chat"),
        "s1",
    )
    .unwrap();
    let seq_before_approve = store::latest_change(&db, "memory").unwrap();
    memory_ledger::approve(&db, &proposal.id).unwrap();
    assert!(store::latest_change(&db, "memory").unwrap() > seq_before_approve);

    let seq_before_edit = store::latest_change(&db, "memory").unwrap();
    let edited = memory_ledger::supersede(&db, &proposal.id, "I live in Bengaluru", Some("fact")).unwrap();
    assert!(store::latest_change(&db, "memory").unwrap() > seq_before_edit);

    let seq_before_group = store::latest_change(&db, "memory").unwrap();
    memory_ledger::assign_conflict_group(
        &db,
        ACCOUNT_MEMORY_SCOPE,
        "home_city",
        &[edited.clone()],
        &Utc::now().to_rfc3339(),
    )
    .unwrap();
    assert!(store::latest_change(&db, "memory").unwrap() > seq_before_group);

    let seq_before_retire = store::latest_change(&db, "memory").unwrap();
    let retire_at = (Utc::now() + Duration::seconds(1)).to_rfc3339();
    assert!(memory_ledger::retire(&db, &edited.id, &retire_at).unwrap());
    assert!(store::latest_change(&db, "memory").unwrap() > seq_before_retire);

    let seq_before_forget = store::latest_change(&db, "memory").unwrap();
    memory_ledger::forget(&db, &saved.id).unwrap();
    assert!(store::latest_change(&db, "memory").unwrap() > seq_before_forget);
}

#[test]
fn memories_converge_save_approve_edit_retire_and_forget() {
    let (cloud, a, b) = two_macs();
    // 1) Explicit save and approved proposal.
    let pinned = a.save("Use Tailwind CSS v4 only", Some("constraint"));
    let proposed = memory_ledger::insert_proposal(
        &a.db(),
        ACCOUNT_MEMORY_SCOPE,
        "I work on Bridge desktop",
        "fact",
        Some(9200),
        Some("stated in chat"),
        "s_local",
    )
    .unwrap();
    let approved = memory_ledger::approve(&a.db(), &proposed.id).unwrap();
    a.sync(&cloud);
    b.sync(&cloud);

    assert_eq!(b.record(&pinned.id).unwrap().body, "Use Tailwind CSS v4 only");
    assert_eq!(b.record(&approved.id).unwrap().body, "I work on Bridge desktop");
    assert_eq!(b.active_memories().len(), 2);

    // 2) Supersede (edit) preserves walkable as-of history across Macs.
    let before_edit = DateTime::parse_from_rfc3339(&pinned.valid_from).unwrap().with_timezone(&Utc)
        + Duration::milliseconds(1);
    std::thread::sleep(std::time::Duration::from_millis(5));
    let edited = memory_ledger::supersede(&a.db(), &pinned.id, "Use Tailwind CSS v4 everywhere", None).unwrap();
    a.sync(&cloud);
    b.sync(&cloud);

    assert_eq!(b.record(&pinned.id).unwrap().status, "superseded");
    assert_eq!(b.record(&edited.id).unwrap().status, "active");
    let as_of_before = memory_ledger::list_as_of(&b.db(), ACCOUNT_MEMORY_SCOPE, before_edit).unwrap();
    assert!(
        as_of_before.records.iter().any(|record| record.id == pinned.id),
        "history before edit still holds original pin: {:?}",
        as_of_before.records
    );
    let as_of_after = memory_ledger::list_as_of(&b.db(), ACCOUNT_MEMORY_SCOPE, Utc::now() + Duration::seconds(1)).unwrap();
    assert!(as_of_after.records.iter().any(|record| record.id == edited.id));
    assert!(!as_of_after.records.iter().any(|record| record.id == pinned.id));

    // 3) Retire lands in Retired on Mac B and is restorable.
    let retire_at = (Utc::now() + Duration::seconds(2)).to_rfc3339();
    assert!(memory_ledger::retire(&a.db(), &approved.id, &retire_at).unwrap());
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(b.record(&approved.id).unwrap().status, "expired");
    assert!(b.retired_memories().iter().any(|record| record.id == approved.id));
    let restored = memory_retention::restore(&b.db(), &approved.id).unwrap();
    assert_eq!(restored.status, "active");
    assert_eq!(restored.body, "I work on Bridge desktop");

    // 4) Forget removes from active, FTS search, and as-of reads on Mac B.
    memory_ledger::forget(&a.db(), &edited.id).unwrap();
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(b.record(&edited.id).unwrap().status, "deleted");
    assert!(!b.active_memories().iter().any(|record| record.id == edited.id));
    let search_hits = memory_ledger::search(&b.db(), ACCOUNT_MEMORY_SCOPE, "Tailwind", None, 0).unwrap();
    assert!(!search_hits.iter().any(|record| record.id == edited.id));
    let as_of_now = memory_ledger::list_as_of(&b.db(), ACCOUNT_MEMORY_SCOPE, Utc::now() + Duration::seconds(5)).unwrap();
    assert!(!as_of_now.records.iter().any(|record| record.id == edited.id));
}

#[test]
fn proposals_rejections_swept_proposals_and_non_account_memories_never_leave() {
    let (cloud, a, _b) = two_macs();
    let proposal = memory_ledger::insert_proposal(
        &a.db(),
        ACCOUNT_MEMORY_SCOPE,
        "Waiting for review",
        "preference",
        Some(8500),
        Some("rationale"),
        "s1",
    )
    .unwrap();
    let rejected = memory_ledger::insert_proposal(
        &a.db(),
        ACCOUNT_MEMORY_SCOPE,
        "Rejected idea",
        "preference",
        Some(8000),
        Some("rationale"),
        "s1",
    )
    .unwrap();
    memory_ledger::reject(&a.db(), &rejected.id).unwrap();
    let swept = memory_ledger::insert_proposal(
        &a.db(),
        ACCOUNT_MEMORY_SCOPE,
        "Stale unreviewed proposal",
        "fact",
        Some(8000),
        None,
        "s1",
    )
    .unwrap();
    memory_ledger::sweep_proposals_older_than(&a.db(), Utc::now() + Duration::days(30), Duration::days(1)).unwrap();
    let merge_src_a = memory_ledger::insert_proposal(&a.db(), ACCOUNT_MEMORY_SCOPE, "Merge A", "fact", None, None, "s1").unwrap();
    let merge_src_b = memory_ledger::insert_proposal(&a.db(), ACCOUNT_MEMORY_SCOPE, "Merge B", "fact", None, None, "s1").unwrap();
    let merged = memory_ledger::merge_proposals(&a.db(), &[merge_src_a.clone(), merge_src_b.clone()], "Merged proposal", "fact", &Utc::now().to_rfc3339()).unwrap();
    a.db()
        .execute(
            "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status, valid_from, created_at, updated_at, layer)
             VALUES('ws_only', 'workspace:local', 'fact', 'Workspace fact', 'user_explicit', 'active', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 'memory')",
            [],
        )
        .unwrap();
    let kept = a.save("Approved account memory", Some("fact"));
    a.sync(&cloud);

    let mut ids: Vec<String> = cloud.records(&owner_of("ana")).keys().cloned().collect();
    ids.sort();
    assert_eq!(
        ids,
        [kept.id.clone()],
        "proposal {}, rejected {}, swept {}, merged {}, merge sources {}/{}, and workspace memory must stay local",
        proposal.id,
        rejected.id,
        swept.id,
        merged,
        merge_src_a.id,
        merge_src_b.id
    );
}

#[test]
fn memory_payload_contains_no_session_rationale_evidence_path_or_token() {
    let (cloud, a, _b) = two_macs();
    let proposal = memory_ledger::insert_proposal(
        &a.db(),
        ACCOUNT_MEMORY_SCOPE,
        "Keep PR summaries concise",
        "preference",
        Some(9100),
        Some("Secret local rationale quoting /Users/alice/private.rs"),
        "sess_private_123",
    )
    .unwrap();
    let approved = memory_ledger::approve(&a.db(), &proposal.id).unwrap();
    memory_ledger::add_evidence(&a.db(), &approved.id, "sig_private_1", 1.0, "2026-11-01T00:00:00Z").unwrap();
    memory_retention::stamp_used(&a.db(), [approved.id.as_str()], Utc::now()).unwrap();
    a.db()
        .execute(
            "UPDATE memory_records SET expires_at='2099-01-01T00:00:00Z', path_globs='[\"src/**\"]', outcome_score=4.5, pinned=1, paused_reason='local pause' WHERE id=?1",
            params![approved.id],
        )
        .unwrap();

    a.sync(&cloud);
    let payload = payload_of(&cloud, &approved.id);
    let keys: BTreeSet<&str> = payload.as_object().unwrap().keys().map(String::as_str).collect();
    let expected: BTreeSet<&str> = [
        "kind",
        "body",
        "status",
        "provenance",
        "supersedes",
        "superseded_by",
        "valid_from",
        "valid_to",
        "conflict_group",
        "created_at",
    ]
    .into_iter()
    .collect();
    assert_eq!(keys, expected);

    let raw = payload.to_string();
    for forbidden in [
        "sess_private_123",
        "Secret local rationale",
        "/Users/alice/private.rs",
        "sig_private_1",
        "2099-01-01",
        "src/**",
        "local pause",
        "tok_a",
    ] {
        assert!(!raw.contains(forbidden), "payload leaked {forbidden}: {raw}");
    }
    // The confidence and the outcome score are numbers, so they are checked as
    // values: their digits can turn up inside a timestamp's fractional seconds.
    for forbidden in [9100.0, 4.5] {
        assert!(!holds_number(&payload, forbidden), "payload leaked {forbidden}: {raw}");
    }
}

fn holds_number(value: &serde_json::Value, wanted: f64) -> bool {
    match value {
        serde_json::Value::Number(number) => number.as_f64() == Some(wanted),
        serde_json::Value::String(text) => text.parse::<f64>().ok() == Some(wanted),
        serde_json::Value::Array(items) => items.iter().any(|item| holds_number(item, wanted)),
        serde_json::Value::Object(fields) => fields.values().any(|field| holds_number(field, wanted)),
        _ => false,
    }
}

#[test]
fn a_timestamp_with_the_forbidden_digits_is_not_a_leak() {
    let payload = serde_json::json!({ "valid_from": "2026-12-05T05:11:24.557347705+00:00", "created_at": "2026-12-05T05:11:24.349100123+00:00" });
    assert!(!holds_number(&payload, 4.5));
    assert!(!holds_number(&payload, 9100.0));
    assert!(holds_number(&serde_json::json!({ "outcome_score": 4.5 }), 4.5));
    assert!(holds_number(&serde_json::json!({ "nested": ["9100"] }), 9100.0));

    // Random timestamps, many with the forbidden digits in their fractional
    // seconds, never count; the number buried at a random depth always does.
    let mut seed: u64 = 0x5eed;
    let mut next = |n: u64| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) % n
    };
    for _ in 0..5000 {
        // Seconds ending in 4 then a fraction starting with 5 spell "4.5", as
        // in the run that failed ("…:24.557…").
        let (second, fraction) = match next(3) {
            0 => (4 + 10 * next(6), format!("5{:08}", next(100_000_000))),
            1 => (next(60), format!("{:02}9100{:03}", next(100), next(1000))),
            _ => (next(60), format!("{:09}", next(1_000_000_000))),
        };
        let stamp = format!("2026-{:02}-{:02}T{:02}:{:02}:{second:02}.{fraction}+00:00", 1 + next(12), 1 + next(28), next(24), next(60));
        let payload = serde_json::json!({ "valid_from": stamp, "created_at": [stamp.clone()], "body": format!("score 4.5 at {stamp}") });
        assert!(!holds_number(&payload, 4.5), "{payload}");
        assert!(!holds_number(&payload, 9100.0), "{payload}");
        let mut buried = if next(2) == 0 { serde_json::json!(4.5) } else { serde_json::json!("4.5") };
        for _ in 0..next(4) {
            buried = if next(2) == 0 { serde_json::json!([stamp.clone(), buried]) } else { serde_json::json!({ "at": stamp.clone(), "inner": buried }) };
        }
        assert!(holds_number(&buried, 4.5), "{buried}");
    }
}

#[test]
fn applied_memory_is_not_pushed_back() {
    let (cloud, a, b) = two_macs();
    let mem = a.save("Prefer concise commit messages", Some("preference"));
    a.sync(&cloud);
    b.sync(&cloud);
    let before = pushes(&cloud);
    b.sync(&cloud);
    a.sync(&cloud);
    assert_eq!(pushes(&cloud), before, "no echo pushes on repeat syncs");
    assert_eq!(b.outbox(), 0);
    assert_eq!(cloud.records(&owner_of("ana")).get(&mem.id).unwrap().rev, 1);

    // Retiring on A and pulling on B also produces zero echoes.
    let retire_at = (Utc::now() + Duration::seconds(2)).to_rfc3339();
    assert!(memory_ledger::retire(&a.db(), &mem.id, &retire_at).unwrap());
    a.sync(&cloud);
    b.sync(&cloud);
    let before_retire_repeat = pushes(&cloud);
    b.sync(&cloud);
    assert_eq!(pushes(&cloud), before_retire_repeat, "no echo after pulling retired memory");
    assert_eq!(cloud.records(&owner_of("ana")).get(&mem.id).unwrap().rev, 2);
}

#[test]
fn pulled_memory_joins_local_conflict_group_and_closes_local_active() {
    let (cloud, a, b) = two_macs();
    let local_b = b.save("Primary editor is Vim", Some("preference"));
    memory_ledger::assign_conflict_group(
        &b.db(),
        ACCOUNT_MEMORY_SCOPE,
        "primary_editor",
        &[local_b.clone()],
        &Utc::now().to_rfc3339(),
    )
    .unwrap();
    // B has a local active memory in `primary_editor`; A writes a newer active
    // member in the same conflict group and pushes it first.
    std::thread::sleep(std::time::Duration::from_millis(5));
    let newer_a = a.save("Primary editor is Neovim", Some("preference"));
    memory_ledger::assign_conflict_group(
        &a.db(),
        ACCOUNT_MEMORY_SCOPE,
        "primary_editor",
        &[newer_a.clone()],
        &Utc::now().to_rfc3339(),
    )
    .unwrap();
    a.sync(&cloud);

    // B pulls A's active member in `primary_editor`: B's older local active member closes contiguously.
    b.sync(&cloud);
    let closed_b = b.record(&local_b.id).unwrap();
    let pulled_a = b.record(&newer_a.id).unwrap();
    assert_eq!(closed_b.status, "superseded");
    assert_eq!(closed_b.valid_to.as_deref(), Some(pulled_a.valid_from.as_str()));
    let superseded_by: Option<String> = b
        .db()
        .query_row("SELECT superseded_by FROM memory_records WHERE id=?1", params![local_b.id], |row| row.get(0))
        .unwrap();
    assert_eq!(superseded_by.as_deref(), Some(newer_a.id.as_str()));
    assert_eq!(pulled_a.status, "active");

    // FTS search and memory packet on B see only Neovim, not Vim.
    let search_vim = memory_ledger::search(&b.db(), ACCOUNT_MEMORY_SCOPE, "Vim", None, 0).unwrap();
    assert!(!search_vim.iter().any(|r| r.id == local_b.id));
    let search_neovim = memory_ledger::search(&b.db(), ACCOUNT_MEMORY_SCOPE, "Neovim", None, 0).unwrap();
    assert!(search_neovim.iter().any(|r| r.id == newer_a.id));
    memory_packet::set_injection(&b.db(), ACCOUNT_MEMORY_SCOPE, true).unwrap();
    let packet = memory_packet::for_session(&b.db(), ACCOUNT_MEMORY_SCOPE, "s1", Retrieval::PacketOnly)
        .unwrap()
        .expect("packet built");
    assert!(packet.text.contains("Neovim"));
    assert!(!packet.text.contains("Primary editor is Vim"));

    // B's closure propagates back to A so both Macs converge.
    b.sync(&cloud);
    a.sync(&cloud);
    assert_eq!(a.record(&local_b.id).unwrap().status, "superseded");
    assert_eq!(a.active_memories().iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), [newer_a.id.as_str()]);
}

#[test]
fn pulled_memory_over_scope_budget_refuses_without_evicting() {
    let (cloud, a, b) = two_macs();
    memory_consolidation::update_settings(&b.db(), ACCOUNT_MEMORY_SCOPE, "off", Some(1), None, None).unwrap();
    let existing_b = b.save("I live in Pune", Some("fact"));
    memory_ledger::assign_conflict_group(
        &b.db(),
        ACCOUNT_MEMORY_SCOPE,
        "home_city",
        &[existing_b.clone()],
        &Utc::now().to_rfc3339(),
    )
    .unwrap();
    assert!(memory_consolidation::scope_full(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap());

    // A creates a brand-new unrelated active memory that would overflow B's budget of 1.
    let overflow = a.save("I drink espresso", Some("preference"));
    a.sync(&cloud);
    b.sync(&cloud);

    assert!(b.record(&overflow.id).is_none(), "overflow memory refused, not written");
    assert_eq!(b.record(&existing_b.id).unwrap().status, "active", "nothing evicted");
    assert_eq!(memory_consolidation::held_records(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap(), 1);
    let err = b.error("ana").expect("budget refusal surfaced on memory collection");
    assert!(err.contains("1 of 1"), "{err}");
    assert!(cloud.records(&owner_of("ana")).contains_key(&overflow.id), "cloud record left intact");

    // On a page containing BOTH another overflow and a conflict-group replacement (does not grow scope),
    // the overflow is refused while the replacement applies cleanly.
    let overflow2 = json!({
        "kind": "fact",
        "body": "Another overflow",
        "status": "active",
        "provenance": "user_explicit",
        "valid_from": "2026-11-02T00:00:00Z",
        "created_at": "2026-11-02T00:00:00Z",
    });
    let replacement = json!({
        "kind": "fact",
        "body": "I live in Bengaluru",
        "status": "active",
        "provenance": "user_explicit",
        "conflict_group": "home_city",
        "valid_from": "2099-01-01T00:00:00Z",
        "created_at": "2099-01-01T00:00:00Z",
    });
    let retired_history = json!({
        "kind": "fact",
        "body": "Old retired fact",
        "status": "expired",
        "provenance": "user_explicit",
        "valid_from": "2026-01-01T00:00:00Z",
        "valid_to": "2026-02-01T00:00:00Z",
        "created_at": "2026-01-01T00:00:00Z",
    });
    cloud.seed_in(&owner_of("ana"), "memory", "overflow_2", "account", overflow2);
    cloud.seed_in(&owner_of("ana"), "memory", "replace_city", "account", replacement);
    cloud.seed_in(&owner_of("ana"), "memory", "retired_hist", "account", retired_history);
    b.sync(&cloud);

    assert!(b.record("overflow_2").is_none(), "second overflow still refused");
    assert_eq!(b.record("replace_city").unwrap().status, "active", "conflict-group replacement allowed at budget");
    assert_eq!(b.record(&existing_b.id).unwrap().status, "superseded");
    assert_eq!(b.record("retired_hist").unwrap().status, "expired", "retired record allowed at budget");
    assert_eq!(memory_consolidation::held_records(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap(), 1);

    // Another pass while still full keeps the budget error visible instead of clearing it.
    b.sync(&cloud);
    assert!(b.record(&overflow.id).is_none());
    assert!(b.error("ana").is_some(), "budget refusal stays visible while deferred memories wait");

    // Forgetting the active memory opens one slot: `overflow` arrives on the next pass,
    // while `overflow_2` stays deferred until more space opens.
    memory_ledger::forget(&b.db(), "replace_city").unwrap();
    b.sync(&cloud);
    assert_eq!(b.record(&overflow.id).unwrap().status, "active", "deferred overflow memory arrives once space opens");
    assert!(b.record("overflow_2").is_none(), "second overflow still waits at budget 1");
    assert!(b.error("ana").is_some());

    // Raising max_records lets `overflow_2` arrive and clears the collection error.
    memory_consolidation::update_settings(&b.db(), ACCOUNT_MEMORY_SCOPE, "off", Some(2), None, None).unwrap();
    b.sync(&cloud);
    assert_eq!(b.record("overflow_2").unwrap().status, "active", "second overflow arrives after budget raised");
    assert_eq!(memory_consolidation::held_records(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap(), 2);
    assert_eq!(b.error("ana"), None, "collection error clears once all deferred records land");
}

#[test]
fn same_memory_pinned_on_two_macs_folds_into_one() {
    let (cloud, a, b) = two_macs();
    let on_a = a.save("Prefer dark mode", Some("preference"));
    let on_b = b.save("  prefer DARK mode! ", Some("preference"));
    a.sync(&cloud);
    b.sync(&cloud);

    let active_b: Vec<String> = b.active_memories().into_iter().map(|r| r.id).collect();
    assert_eq!(active_b, [on_a.id.clone()]);
    assert_eq!(b.record(&on_b.id).unwrap().status, "superseded");
    let superseded_by: Option<String> = b
        .db()
        .query_row("SELECT superseded_by FROM memory_records WHERE id=?1", params![on_b.id], |row| row.get(0))
        .unwrap();
    assert_eq!(superseded_by.as_deref(), Some(on_a.id.as_str()));

    a.sync(&cloud);
    assert_eq!(a.active_memories().len(), 1);
}

#[test]
fn pulled_memory_never_touches_taste_rule_with_same_id() {
    let (cloud, _a, b) = two_macs();
    let rule = memory_ledger::save_taste_rule(&b.db(), ACCOUNT_MEMORY_SCOPE, "review_prefer", "Prefer early returns", None).unwrap();
    let memory = json!({
        "kind": "preference",
        "body": "Overwrite taste rule",
        "status": "active",
        "provenance": "user_explicit",
        "valid_from": "2026-11-01T00:00:00Z",
        "created_at": "2026-11-01T00:00:00Z",
    });
    cloud.seed_in(&owner_of("ana"), "memory", &rule.id, "account", memory);
    b.sync(&cloud);

    let after = b.record(&rule.id).unwrap();
    assert_eq!((after.layer.as_str(), after.body.as_str()), ("taste", "Prefer early returns"));
    assert!(b.error("ana").is_some());
}

#[test]
fn invalid_pulled_memory_is_refused_and_rest_of_page_applies() {
    let (cloud, _a, b) = two_macs();
    let good = json!({
        "kind": "fact",
        "body": "Valid pulled memory",
        "status": "active",
        "provenance": "claude_code:auto_memory",
        "valid_from": "2026-11-01T00:00:00Z",
        "from_a_newer_mac": { "extra": 42 },
    });
    let mut bad = Vec::new();
    for (id, broken) in [
        ("bad_kind", json!({ "kind": "review_prefer" })),
        ("bad_proposed", json!({ "status": "proposed" })),
        ("bad_rejected", json!({ "status": "rejected" })),
        ("bad_active_valid_to", json!({ "status": "active", "valid_to": "2026-11-02T00:00:00Z" })),
        ("bad_empty_expired", json!({ "status": "expired", "valid_to": "2026-11-01T00:00:00Z" })),
        ("bad_missing_valid_to", json!({ "status": "expired" })),
        ("bad_body", json!({ "body": "   " })),
        ("bad_secret", json!({ "body": "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH" })),
        ("bad_time", json!({ "valid_from": "yesterday" })),
        ("bad_prov", json!({ "provenance": "BAD PROV!" })),
    ] {
        let mut payload = good.clone();
        payload.as_object_mut().unwrap().extend(broken.as_object().unwrap().clone());
        cloud.seed_in(&owner_of("ana"), "memory", id, "account", payload);
        bad.push(id);
    }
    cloud.seed_in(&owner_of("ana"), "memory", "bad_scope", "workspace:local", good.clone());
    cloud.seed_in(&owner_of("ana"), "memory", "good_mem", "account", good);
    b.sync(&cloud);

    let applied = b.record("good_mem").expect("valid record with unknown field and omitted created_at applied");
    assert_eq!(applied.body, "Valid pulled memory");
    assert_eq!(applied.provenance, "claude_code:auto_memory");
    assert_eq!(applied.created_at, "2026-11-01T00:00:00Z");
    for id in bad.iter().chain(&["bad_scope"]) {
        assert!(b.record(id).is_none(), "{id} should have been refused");
    }
    assert!(b.error("ana").unwrap().contains("could not be used"));
}

#[test]
fn pulled_memory_never_triggers_dream_or_consolidation_and_stays_out_of_dream_records() {
    let (cloud, a, b) = two_macs();
    memory_consolidation::update_settings(&b.db(), ACCOUNT_MEMORY_SCOPE, "propose", Some(2), None, None).unwrap();
    let m1 = a.save("Pulled fact one", Some("fact"));
    let m2 = a.save("Pulled fact two", Some("fact"));
    a.sync(&cloud);
    b.sync(&cloud);

    assert_eq!(b.active_memories().len(), 2);
    let model = resolved_memory_model();
    let now = Utc::now();
    assert!(!memory_consolidation::changed_since_last_dream(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap());
    assert!(!memory_consolidation::enqueue_nightly(&b.db(), &now, &model).unwrap());
    assert!(!memory_consolidation::enqueue_when_full(&b.db(), now, &model).unwrap());
    assert!(memory_dream::dream_records(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap().is_empty());

    // Record a settled dream in the past, then pull a third memory (after raising budget) and verify
    // dream triggers still ignore pulled rows while including a newly created local memory.
    memory_consolidation::update_settings(&b.db(), ACCOUNT_MEMORY_SCOPE, "propose", Some(5), None, None).unwrap();
    let settled_at = (now - Duration::hours(24)).to_rfc3339();
    b.db()
        .execute(
            "INSERT INTO memory_consolidation_runs(id, scope_key, status, trigger, due_at, created_at, updated_at)
             VALUES('dream_1', ?1, 'applied', 'nightly', ?2, ?2, ?2)",
            params![ACCOUNT_MEMORY_SCOPE, settled_at],
        )
        .unwrap();
    let m3 = a.save("Pulled fact three", Some("fact"));
    a.sync(&cloud);
    b.sync(&cloud);
    assert!(b.record(&m3.id).is_some());
    assert!(!memory_consolidation::changed_since_last_dream(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap());
    assert!(!memory_consolidation::enqueue_nightly(&b.db(), &now, &model).unwrap());

    // A local memory on B IS seen by `changed_since_last_dream` and `dream_records`, while m1/m2/m3 stay excluded.
    let local = b.save("Local memory on B", Some("preference"));
    assert!(memory_consolidation::changed_since_last_dream(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap());
    let dream_ids: Vec<String> = memory_dream::dream_records(&b.db(), ACCOUNT_MEMORY_SCOPE)
        .unwrap()
        .into_iter()
        .map(|record| record.record.id)
        .collect();
    assert_eq!(dream_ids, [local.id]);
    assert!(!dream_ids.contains(&m1.id) && !dream_ids.contains(&m2.id) && !dream_ids.contains(&m3.id));
}

#[test]
fn applied_memory_publishes_memory_changed_event() {
    let (cloud, a, b) = two_macs();
    a.save("Keep explanations direct", Some("preference"));
    a.sync(&cloud);
    let mut events = b.core.events.subscribe();
    b.sync(&cloud);
    let mut seen = Vec::new();
    while let Ok(event) = events.try_recv() {
        seen.push(event);
    }
    assert!(
        seen.iter()
            .any(|event| matches!(event, CoreEvent::MemoryChanged { scope_key } if scope_key == ACCOUNT_MEMORY_SCOPE)),
        "{seen:?}"
    );
}

#[test]
fn deleting_cloud_data_leaves_local_memories_untouched() {
    let (cloud, a, _) = two_macs();
    let mem = a.save("Local memory survives cloud delete", Some("fact"));
    a.sync(&cloud);
    assert!(cloud.records(&owner_of("ana")).contains_key(&mem.id));
    let before = dump(&a.db(), "memory_records");

    let status = crate::cloud_sync::devices::delete_cloud_data_with(&a.core, Some(&cloud.config), true, &a.auth).unwrap();
    assert!(status.available);
    assert_eq!(dump(&a.db(), "memory_records"), before);
    assert_eq!(a.record(&mem.id).unwrap().status, "active");
    assert!(store::switches(&a.db(), "ana").unwrap().iter().all(|switch| !switch.enabled));
    assert_eq!(a.outbox(), 0);
    assert!(cloud.records(&owner_of("ana")).is_empty());
}

#[test]
fn worker_wakes_when_a_memory_is_saved() {
    let (cloud, a, _b) = two_macs();
    for collection in a.collections() {
        register_collection(&a.core, collection).unwrap();
    }
    let config = cloud.config.clone();
    worker::start_with(a.core.clone(), Arc::new(move || Some(config.clone())), Arc::new(FakeAuth::with("tok_a")));
    wait_until("the first pass", || a.core.sync.passes() >= 1);

    let saved = crate::api::save_memory_record(&a.core, "Always run bun run test", Some("constraint"), None).unwrap();
    wait_until("the memory reaches the cloud", || cloud.records(&owner_of("ana")).contains_key(&saved.id));
}

#[test]
fn sweep_unused_ignores_pulled_memories_and_only_origin_retires_them() {
    let (cloud, a, b) = two_macs();
    let old = (Utc::now() - Duration::days(100)).to_rfc3339();
    let payload = json!({
        "kind": "fact",
        "body": "Uses Neovim with tmux",
        "status": "active",
        "provenance": "model_proposal",
        "valid_from": old,
        "created_at": old,
    });
    cloud.seed_in(&owner_of("ana"), "memory", "old_model_mem", "account", payload);
    b.sync(&cloud);
    assert_eq!(b.record("old_model_mem").unwrap().status, "active");

    let changes_before = store::latest_change(&b.db(), "memory").unwrap();
    let swept_b = memory_retention::sweep_unused(&b.db(), Utc::now()).unwrap();
    assert!(swept_b.is_empty(), "pulled memory must not be retired by receiving Mac: {swept_b:?}");
    assert_eq!(b.record("old_model_mem").unwrap().status, "active");
    assert_eq!(b.outbox(), 0);
    assert_eq!(store::latest_change(&b.db(), "memory").unwrap(), changes_before);

    // An origin Mac's own 100-day-old model_proposal memory STILL retires locally and syncs.
    let prop = memory_ledger::insert_proposal(
        &a.db(),
        ACCOUNT_MEMORY_SCOPE,
        "Prefers light background in daytime",
        "preference",
        Some(9000),
        None,
        "s1",
    )
    .unwrap();
    let approved = memory_ledger::approve(&a.db(), &prop.id).unwrap();
    a.db()
        .execute(
            "UPDATE memory_records SET created_at=?1, valid_from=?1, last_used_at=NULL WHERE id=?2",
            params![old, approved.id],
        )
        .unwrap();
    a.sync(&cloud);
    b.sync(&cloud);
    assert!(memory_retention::sweep_unused(&b.db(), Utc::now()).unwrap().is_empty());

    let swept_a = memory_retention::sweep_unused(&a.db(), Utc::now()).unwrap();
    assert_eq!(swept_a, [approved.id.clone()]);
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(b.record(&approved.id).unwrap().status, "expired");
}

#[test]
fn origin_mac_memory_stays_dreamable_after_repeat_syncs_and_remote_updates() {
    let (cloud, a, b) = two_macs();
    let saved = a.save("Prefer explicit error handling", Some("preference"));
    a.sync(&cloud);
    a.sync(&cloud);

    let dream_ids = |mac: &Mac| -> Vec<String> {
        memory_dream::dream_records(&mac.db(), ACCOUNT_MEMORY_SCOPE)
            .unwrap()
            .into_iter()
            .map(|row| row.record.id)
            .collect()
    };
    assert!(
        dream_ids(&a).contains(&saved.id),
        "origin Mac's own memory must stay in dream_records after repeat syncs"
    );
    let flag: i64 = a
        .db()
        .query_row("SELECT synced_from_remote FROM memory_records WHERE id=?1", params![saved.id], |row| row.get(0))
        .unwrap();
    assert_eq!(flag, 0);

    // Even when Mac B updates metadata (conflict_group) on Mac A's memory and A pulls it back,
    // A still owns the row (`synced_from_remote=0`) so it stays eligible for dreaming on A.
    b.sync(&cloud);
    let on_b = b.record(&saved.id).unwrap();
    memory_ledger::assign_conflict_group(
        &b.db(),
        ACCOUNT_MEMORY_SCOPE,
        "error_style",
        &[on_b],
        &Utc::now().to_rfc3339(),
    )
    .unwrap();
    b.sync(&cloud);
    a.sync(&cloud);

    assert_eq!(a.record(&saved.id).unwrap().conflict_group.as_deref(), Some("error_style"));
    assert!(dream_ids(&a).contains(&saved.id));
    let flag_after: i64 = a
        .db()
        .query_row("SELECT synced_from_remote FROM memory_records WHERE id=?1", params![saved.id], |row| row.get(0))
        .unwrap();
    assert_eq!(flag_after, 0);
}

#[test]
fn concurrent_conflict_group_edits_on_two_macs_converge_to_one_active_member() {
    for newer_on_b in [true, false] {
        let (cloud, a, b) = two_macs();
        let seed = a.save("Primary language is TypeScript", Some("preference"));
        memory_ledger::assign_conflict_group(
            &a.db(),
            ACCOUNT_MEMORY_SCOPE,
            "primary_lang",
            &[seed.clone()],
            &Utc::now().to_rfc3339(),
        )
        .unwrap();
        a.sync(&cloud);
        b.sync(&cloud);

        let (edit_a, edit_b, expected_winner) = if newer_on_b {
            let ea = memory_ledger::supersede(&a.db(), &seed.id, "Primary language is Rust", None).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(5));
            let eb = memory_ledger::supersede(&b.db(), &seed.id, "Primary language is Go", None).unwrap();
            (ea.clone(), eb.clone(), eb.id)
        } else {
            let eb = memory_ledger::supersede(&b.db(), &seed.id, "Primary language is Go", None).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(5));
            let ea = memory_ledger::supersede(&a.db(), &seed.id, "Primary language is Rust", None).unwrap();
            (ea.clone(), eb.clone(), ea.id)
        };

        a.sync(&cloud);
        b.sync(&cloud);
        a.sync(&cloud);
        b.sync(&cloud);

        let active_in_group = |mac: &Mac| -> Vec<String> {
            mac.active_memories()
                .into_iter()
                .filter(|record| record.conflict_group.as_deref() == Some("primary_lang"))
                .map(|record| record.id)
                .collect()
        };
        assert_eq!(
            active_in_group(&a),
            [expected_winner.clone()],
            "newer_on_b={newer_on_b}: Mac A must converge to the single deterministic winner"
        );
        assert_eq!(
            active_in_group(&b),
            [expected_winner.clone()],
            "newer_on_b={newer_on_b}: Mac B must converge to the single deterministic winner"
        );
        let loser = if expected_winner == edit_a.id { &edit_b.id } else { &edit_a.id };
        assert_eq!(a.record(loser).unwrap().status, "superseded");
        assert_eq!(b.record(loser).unwrap().status, "superseded");
        assert_eq!(a.record(&seed.id).unwrap().status, "superseded");
        assert_eq!(b.record(&seed.id).unwrap().status, "superseded");
    }
}

thread_local! {
    static FUZZ_DB: std::cell::RefCell<Connection> =
        std::cell::RefCell::new(crate::store::open(std::path::Path::new(":memory:")).unwrap());
}

fn with_fuzz_db<R>(f: impl FnOnce(&mut Connection) -> R) -> R {
    FUZZ_DB.with(|cell| {
        let mut db = cell.borrow_mut();
        db.execute_batch("DELETE FROM memory_records; DELETE FROM sync_local_changes;")
            .unwrap();
        f(&mut db)
    })
}

proptest::proptest! {
    #![proptest_config(proptest::prelude::ProptestConfig::with_cases(256))]

    #[test]
    fn fuzz_pulled_memory_validation_never_panics_and_enforces_invariants(
        scope in "account|workspace:local|[a-z:]{0,16}",
        kind in "preference|fact|decision|constraint|review_prefer|[a-z_]{0,16}",
        body in ".{0,120}",
        status in "active|superseded|expired|proposed|rejected|deleted|[a-z]{0,12}",
        provenance in "[a-zA-Z0-9_:\\-! ]{0,72}",
        valid_from_secs in 1_700_000_000i64..1_800_000_000i64,
        valid_to_delta in proptest::option::of(-1000i64..1000i64),
        conflict_group in proptest::option::of(".{0,140}"),
        supersedes in proptest::option::of("[a-zA-Z0-9._:\\-! ]{0,40}"),
    ) {
        let valid_from = DateTime::<Utc>::from_timestamp(valid_from_secs, 0).unwrap().to_rfc3339();
        let valid_to = valid_to_delta
            .map(|delta| DateTime::<Utc>::from_timestamp(valid_from_secs + delta, 0).unwrap().to_rfc3339());
        let payload = json!({
            "kind": kind,
            "body": body,
            "status": status,
            "provenance": provenance,
            "valid_from": valid_from,
            "valid_to": valid_to,
            "conflict_group": conflict_group,
            "supersedes": supersedes,
        });
        let (outcome, stored) = with_fuzz_db(|db| {
            let collection = Memory::default();
            let tx = db.transaction().unwrap();
            let outcome = collection
                .apply_record(
                    &tx,
                    &PulledRecord {
                        record_id: "fuzz_mem_1",
                        scope_key: &scope,
                        schema_version: 1,
                        rev: 1,
                        payload: &payload,
                    },
                )
                .unwrap();
            tx.commit().unwrap();
            let stored = memory_ledger::load_record(db, "fuzz_mem_1").unwrap();
            (outcome, stored)
        });
        if outcome == Applied::Done {
            let stored = stored.expect("applied row exists");
            proptest::prop_assert_eq!(stored.scope_key.as_str(), ACCOUNT_MEMORY_SCOPE);
            proptest::prop_assert_eq!(stored.layer.as_str(), "memory");
            proptest::prop_assert!(["preference", "fact", "decision", "constraint"].contains(&stored.kind.as_str()));
            proptest::prop_assert!(["active", "superseded", "expired"].contains(&stored.status.as_str()));
            if stored.status == "active" {
                proptest::prop_assert!(stored.valid_to.is_none());
            } else {
                let to = stored.valid_to.as_deref().expect("closed record has valid_to");
                let from_dt = DateTime::parse_from_rfc3339(&stored.valid_from).unwrap();
                let to_dt = DateTime::parse_from_rfc3339(to).unwrap();
                proptest::prop_assert!(to_dt > from_dt);
            }
        }
    }

    #[test]
    fn fuzz_conflict_group_resolution_is_order_independent_and_leaves_one_active(
        id_a in "[a-z][a-z0-9_]{3,12}",
        id_b in "[a-z][a-z0-9_]{3,12}",
        ts_a in 1_750_000_000i64..1_750_000_020i64,
        ts_b in 1_750_000_000i64..1_750_000_020i64,
    ) {
        proptest::prop_assume!(id_a != id_b);
        let at = DateTime::<Utc>::from_timestamp(1_760_000_000, 0).unwrap().to_rfc3339();
        let make = |body: &str, ts: i64| {
            let stamp = DateTime::<Utc>::from_timestamp(ts, 0).unwrap().to_rfc3339();
            memory_ledger::SyncedMemory {
                scope_key: ACCOUNT_MEMORY_SCOPE.to_owned(),
                kind: "preference".to_owned(),
                body: body.to_owned(),
                status: "active".to_owned(),
                provenance: "user_explicit".to_owned(),
                supersedes: None,
                superseded_by: None,
                valid_from: stamp.clone(),
                valid_to: None,
                conflict_group: Some("fuzz_group".to_owned()),
                created_at: stamp,
            }
        };
        let mem_a = make("Variant alpha", ts_a);
        let mem_b = make("Variant beta", ts_b);

        let run_order = |first: (&str, &memory_ledger::SyncedMemory), second: (&str, &memory_ledger::SyncedMemory)| {
            with_fuzz_db(|db| {
                memory_ledger::apply_synced_memory(db, first.0, first.1, &at, &[]).unwrap();
                memory_ledger::apply_synced_memory(db, second.0, second.1, &at, &[]).unwrap();
                let active: Vec<String> = memory_ledger::list(db, ACCOUNT_MEMORY_SCOPE, Some("active"))
                    .unwrap()
                    .records
                    .into_iter()
                    .map(|r| r.id)
                    .collect();
                let mut closed: Vec<(String, Option<String>, String)> = [first.0, second.0]
                    .into_iter()
                    .filter_map(|id| memory_ledger::load_record(db, id).unwrap())
                    .filter(|r| r.status == "superseded")
                    .map(|r| (r.id, r.valid_to, r.valid_from))
                    .collect();
                closed.sort();
                (active, closed)
            })
        };

        let (active_ab, closed_ab) = run_order((&id_a, &mem_a), (&id_b, &mem_b));
        let (active_ba, closed_ba) = run_order((&id_b, &mem_b), (&id_a, &mem_a));
        proptest::prop_assert_eq!(active_ab.len(), 1);
        proptest::prop_assert_eq!(&active_ab, &active_ba);
        proptest::prop_assert_eq!(closed_ab.len(), 1);
        proptest::prop_assert_eq!(&closed_ab, &closed_ba);
        let (_, valid_to, valid_from) = &closed_ab[0];
        let to_dt = DateTime::parse_from_rfc3339(valid_to.as_deref().unwrap()).unwrap();
        let from_dt = DateTime::parse_from_rfc3339(valid_from).unwrap();
        proptest::prop_assert!(to_dt > from_dt);
    }
}

/// An active memory this Mac keeps for a project, not for the account.
fn insert_project_memory(db: &Connection, id: &str, body: &str) {
    db.execute(
        "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status, valid_from, created_at, updated_at, layer)
         VALUES(?1, 'project:team/repo', 'fact', ?2, 'user_explicit', 'active', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 'memory')",
        params![id, body],
    )
    .unwrap();
}

fn account_memory(body: &str, valid_from: &str) -> Value {
    json!({
        "kind": "fact",
        "body": body,
        "status": "active",
        "provenance": "user_explicit",
        "valid_from": valid_from,
        "created_at": valid_from,
    })
}

fn superseded_by(mac: &Mac, id: &str) -> Option<String> {
    mac.db()
        .query_row("SELECT superseded_by FROM memory_records WHERE id=?1", params![id], |row| row.get(0))
        .unwrap()
}

#[test]
fn pulled_memory_never_moves_overwrites_forgets_or_links_another_scopes_row() {
    let (cloud, _a, b) = two_macs();
    memory_consolidation::update_settings(&b.db(), ACCOUNT_MEMORY_SCOPE, "off", Some(1), None, None).unwrap();
    let mine = b.save("I live in Pune", Some("fact"));
    insert_project_memory(&b.db(), "proj_mem", "Repo uses pnpm");
    insert_project_memory(&b.db(), "proj_gone", "Repo targets Node 20");
    assert_eq!(memory_consolidation::held_records(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap(), 1);

    // At a full account budget, a pull sharing the project row's id must not
    // move it into the account scope, and a tombstone must not forget one.
    let owner = owner_of("ana");
    cloud.seed_in(&owner, "memory", "proj_mem", "account", account_memory("Overwrite the project memory", "2026-11-02T00:00:00Z"));
    cloud.seed_in(&owner, "memory", "proj_gone", "account", account_memory("Soon gone", "2026-11-02T00:00:00Z"));
    cloud.tombstone(&owner, "memory", "proj_gone");
    b.sync(&cloud);

    let kept = b.record("proj_mem").unwrap();
    assert_eq!(
        (kept.scope_key.as_str(), kept.body.as_str(), kept.status.as_str()),
        ("project:team/repo", "Repo uses pnpm", "active"),
        "the project memory is neither moved nor overwritten"
    );
    let gone = b.record("proj_gone").unwrap();
    assert_eq!((gone.scope_key.as_str(), gone.status.as_str()), ("project:team/repo", "active"), "the tombstone is ignored");
    assert_eq!(memory_consolidation::held_records(&b.db(), ACCOUNT_MEMORY_SCOPE).unwrap(), 1, "the account stays within its budget");
    assert_eq!(b.record(&mine.id).unwrap().status, "active");
    let error = b.error("ana").expect("the collision is shown on the collection");
    assert!(error.contains("same id"), "{error}");

    // With room to spare, an account memory that names the project row as its
    // predecessor leaves that row active and unlinked.
    memory_consolidation::update_settings(&b.db(), ACCOUNT_MEMORY_SCOPE, "off", Some(5), None, None).unwrap();
    let mut successor = account_memory("Repo uses yarn now", "2026-11-03T00:00:00Z");
    successor["supersedes"] = json!("proj_mem");
    cloud.seed_in(&owner, "memory", "names_project", "account", successor);
    b.sync(&cloud);
    assert_eq!(b.record("names_project").unwrap().status, "active");
    assert_eq!(b.record("proj_mem").unwrap().status, "active");
    assert_eq!(superseded_by(&b, "proj_mem"), None);
}

#[test]
fn memory_naming_a_local_path_is_not_synced_and_says_why() {
    let (cloud, a, _b) = two_macs();
    let clean = a.save("Prefer short commit messages", Some("preference"));
    let mut path_ids = Vec::new();
    for body in [
        "Keep drafts in /Users/ana/client-notes",
        "Scratch work lives in /home/ana/scratch",
        "Notes are under ~/notes/clients",
        r"Backups go to C:\Users\ana\backup",
    ] {
        path_ids.push(a.save(body, Some("fact")).id);
    }
    let grouped = a.save("Drafts folder is fixed", Some("fact"));
    memory_ledger::assign_conflict_group(&a.db(), ACCOUNT_MEMORY_SCOPE, "~/drafts/folder", &[grouped.clone()], &Utc::now().to_rfc3339())
        .unwrap();
    path_ids.push(grouped.id);
    a.sync(&cloud);

    let sent = cloud.records(&owner_of("ana"));
    assert!(sent.contains_key(&clean.id), "a memory without a path still syncs");
    for id in &path_ids {
        assert!(!sent.contains_key(id), "{id} names a local path and must stay on this Mac");
    }
    let error = a.error("ana").expect("the refusal is shown on the collection");
    assert!(error.contains("path"), "{error}");
}

#[test]
fn a_path_refusal_names_the_memory_and_an_edit_clears_it() {
    let (cloud, a, _b) = two_macs();
    let pathed = a.save("Keep drafts in /Users/ana/client-notes and back them up to the office drive every Friday", Some("fact"));
    a.sync(&cloud);
    let error = a.error("ana").expect("the refusal is shown");
    assert!(error.starts_with("The memory “Keep drafts in /Users/ana/client-notes"), "{error}");
    assert!(error.contains("…”") && !error.contains("Friday"), "a long memory is cut: {error}");

    let edited = memory_ledger::supersede(&a.db(), &pathed.id, "Keep drafts in the client notes folder", None).unwrap();
    a.sync(&cloud);
    assert_eq!(a.error("ana"), None, "the old text is history and asks for nothing");
    let sent = cloud.records(&owner_of("ana"));
    assert!(sent.contains_key(&edited.id));
    assert!(!sent.contains_key(&pathed.id), "the old text stays on this Mac");
}

#[test]
fn retiring_a_memory_that_names_a_path_clears_its_refusal() {
    let (cloud, a, _b) = two_macs();
    let pathed = a.save("Scratch files live in /tmp", Some("fact"));
    a.sync(&cloud);
    assert!(a.error("ana").is_some());

    let at = (Utc::now() + Duration::seconds(2)).to_rfc3339();
    assert!(memory_ledger::retire(&a.db(), &pathed.id, &at).unwrap());
    a.sync(&cloud);
    assert_eq!(a.error("ana"), None);
    assert!(!cloud.records(&owner_of("ana")).contains_key(&pathed.id));
    assert_eq!(a.record(&pathed.id).unwrap().status, "expired", "it stays in Retired here");
}

#[test]
fn a_refusal_an_earlier_version_left_on_a_retired_memory_clears() {
    let (cloud, a, _b) = two_macs();
    let pathed = a.save("Scratch files live in /tmp", Some("fact"));
    let at = (Utc::now() + Duration::seconds(2)).to_rfc3339();
    assert!(memory_ledger::retire(&a.db(), &pathed.id, &at).unwrap());
    a.sync(&cloud);
    // The change was gathered long ago, so only the refusal still names it.
    store::refuse_locally(&a.db(), &owner_of("ana"), "memory", &pathed.id, "A memory names a file or folder on this Mac.").unwrap();
    store::mark_error(&a.db(), "ana", "memory", "A memory names a file or folder on this Mac.").unwrap();

    a.sync(&cloud);
    assert_eq!(a.error("ana"), None);
    assert!(!cloud.records(&owner_of("ana")).contains_key(&pathed.id));
}

#[test]
fn a_closed_memory_that_names_a_path_leaves_the_cloud_if_it_was_there() {
    let (cloud, a, b) = two_macs();
    let mem = a.save("Scratch files live in a folder", Some("fact"));
    a.sync(&cloud);
    b.sync(&cloud);
    // As a version that did not check for paths would have left it.
    a.db().execute("UPDATE memory_records SET body='Scratch files live in /tmp' WHERE id=?1", params![mem.id]).unwrap();
    let at = (Utc::now() + Duration::seconds(2)).to_rfc3339();
    assert!(memory_ledger::retire(&a.db(), &mem.id, &at).unwrap());

    a.sync(&cloud);
    b.sync(&cloud);
    a.sync(&cloud);
    assert!(cloud.records(&owner_of("ana")).get(&mem.id).unwrap().deleted);
    assert!(b.active_memories().is_empty(), "the other Mac stops using it");
    assert_eq!(a.record(&mem.id).unwrap().status, "expired", "this Mac keeps its history");
    assert_eq!(a.error("ana"), None);
}

#[test]
fn pulled_memory_with_a_secret_in_any_stored_field_is_refused() {
    let (cloud, _a, b) = two_macs();
    let token = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH";
    let mut in_group = account_memory("Group holds a token", "2026-11-01T00:00:00Z");
    in_group["conflict_group"] = json!(format!("group {token}"));
    cloud.seed_in(&owner_of("ana"), "memory", "secret_group", "account", in_group);
    cloud.seed_in(&owner_of("ana"), "memory", "clean_mem", "account", account_memory("Nothing secret here", "2026-11-01T00:00:00Z"));
    b.sync(&cloud);

    assert!(b.record("secret_group").is_none(), "a token in conflict_group is refused");
    assert!(b.record("clean_mem").is_some());
    assert!(b.error("ana").is_some());
}

#[test]
fn restoring_into_a_group_with_an_active_member_leaves_one_active() {
    let (_cloud, a, _b) = two_macs();
    let first = a.save("Primary shell is bash", Some("preference"));
    memory_ledger::assign_conflict_group(&a.db(), ACCOUNT_MEMORY_SCOPE, "primary_shell", &[first.clone()], &Utc::now().to_rfc3339()).unwrap();
    assert!(memory_ledger::retire(&a.db(), &first.id, &Utc::now().to_rfc3339()).unwrap());
    std::thread::sleep(std::time::Duration::from_millis(5));
    let second = a.save("Primary shell is zsh", Some("preference"));
    memory_ledger::assign_conflict_group(&a.db(), ACCOUNT_MEMORY_SCOPE, "primary_shell", &[second.clone()], &Utc::now().to_rfc3339()).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));

    let restored = memory_retention::restore(&a.db(), &first.id).unwrap();
    let active: Vec<String> = a
        .active_memories()
        .into_iter()
        .filter(|record| record.conflict_group.as_deref() == Some("primary_shell"))
        .map(|record| record.id)
        .collect();
    assert_eq!(active, [restored.id.clone()], "the later restored member wins, as on a pull");
    let closed = a.record(&second.id).unwrap();
    assert_eq!(closed.status, "superseded");
    assert_eq!(superseded_by(&a, &second.id).as_deref(), Some(restored.id.as_str()));
    assert_eq!(closed.valid_to.as_deref(), Some(restored.valid_from.as_str()));
}

#[test]
fn two_successors_of_one_memory_leave_the_same_backlink_in_any_arrival_order() {
    let mut backlinks = Vec::new();
    for order in [["succ_x", "succ_y"], ["succ_y", "succ_x"]] {
        let (cloud, _a, b) = two_macs();
        let owner = owner_of("ana");
        cloud.seed_in(&owner, "memory", "pred_p", "account", account_memory("Editor is Vim", "2026-11-01T00:00:00Z"));
        b.sync(&cloud);
        for id in order {
            let from = if id == "succ_x" { "2026-11-02T00:00:00Z" } else { "2026-11-03T00:00:00Z" };
            let mut successor = account_memory(&format!("Editor update {id}"), from);
            successor["supersedes"] = json!("pred_p");
            cloud.seed_in(&owner, "memory", id, "account", successor);
            b.sync(&cloud);
        }
        assert_eq!(b.record("pred_p").unwrap().status, "superseded");
        backlinks.push(superseded_by(&b, "pred_p"));
    }
    assert_eq!(backlinks[0], backlinks[1], "arrival order must not decide the backlink");
    assert_eq!(backlinks[0].as_deref(), Some("succ_y"), "the later successor wins, as in a conflict group");
}
