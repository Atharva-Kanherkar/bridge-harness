use super::*;
use crate::adapters;
use crate::model::AdapterDescriptor;
use bridge_protocol::messages::{ChatDefaults, CreateConfiguredChatParams, ResolveChatSettingsParams};
use serde_json::{json, Value};

struct Stub;

fn descriptor() -> AdapterDescriptor {
    serde_json::from_value(json!({"id":"codex","label":"Codex","available":true,"authState":"unknown","capabilities":[],"sandboxModes":["read_only","workspace_write","danger_full_access"],"defaultModel":"standard","models":[{"id":"standard","label":"Standard","tier":"standard","defaultForTier":true,"supportedEffortLevels":[]}]})).unwrap()
}

impl adapters::HarnessAdapter for Stub {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
    fn descriptor(&self) -> AdapterDescriptor {
        descriptor()
    }
    fn start(&self, _: adapters::StartRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
        panic!("these tests never start a provider")
    }
    fn resume(&self, _: adapters::ResumeRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
        panic!("these tests never resume a provider")
    }
    fn supports_native_resume(&self) -> bool {
        false
    }
    fn normalize(&self, _: &Value) -> Vec<crate::agent::NormalizedEvent> {
        vec![]
    }
}

/// A core over a store file, so the file itself can be read.
fn fixture() -> (tempfile::TempDir, Arc<BridgeCore>) {
    let dir = tempfile::tempdir().unwrap();
    let mut core = BridgeCore::for_tests_on_disk(dir.path(), false);
    let mut registry = adapters::AdapterRegistry::empty();
    registry.register(Box::new(Stub)).unwrap();
    core.adapter_registry = Arc::new(registry);
    (dir, Arc::new(core))
}

fn direct() -> ChatDefaults {
    serde_json::from_value(json!({"target":{"kind":"direct"}})).unwrap()
}

fn params(core: &Arc<BridgeCore>, overrides: ChatDefaults, incognito: Option<bool>) -> CreateConfiguredChatParams {
    let settings = crate::api::resolve_chat_settings(
        core,
        &ResolveChatSettingsParams { workspace_id: None, overrides: overrides.clone(), expected_revision: None },
    )
    .unwrap();
    CreateConfiguredChatParams {
        workspace_id: None,
        overrides,
        expected_revision: settings.revision,
        title: None,
        tool_selection: None,
        auto_mode: None,
        incognito,
        cloud: None,
    }
}

fn create(core: &Arc<BridgeCore>, incognito: bool) -> String {
    let made = crate::chat_defaults::create_for_app(core, &params(core, direct(), Some(incognito)), None).unwrap();
    assert_eq!(made.session.incognito, incognito.then_some(true), "the wire says which chat is incognito");
    made.session.id
}

/// A conversation with `marker` in it, plus the rows a chat collects as it
/// runs: a turn's usage, queued input, an audit event, a title job.
fn converse(core: &Arc<BridgeCore>, session_id: &str, marker: &str) {
    let db = core.db.lock().unwrap();
    for (kind, text) in [("user.message", format!("tell me about {marker}")), ("assistant.message", format!("{marker} is a secret"))] {
        crate::store::append_session_entry(&db, session_id, None, kind, &json!({"text": text}), None, "visible", None).unwrap();
    }
    db.execute(
        "INSERT INTO usage_ledger(workspace_id,session_id,turn_id,source,created_at) VALUES('',?1,'turn-1','test','now')",
        params![session_id],
    )
    .unwrap();
    crate::session_input::enqueue(&db, session_id, &format!("later: {marker}"), "later").unwrap();
    crate::store::event(&db, "user", "session.note", session_id, "a note").unwrap();
    db.execute(
        "INSERT INTO session_title_jobs(session_id,status,reason,available_at,created_at,updated_at) VALUES(?1,'pending','turn','now','now','now')",
        params![session_id],
    )
    .unwrap();
}

/// How many rows, in every table, name `session_id`.
fn rows_naming(db: &Connection, session_id: &str) -> usize {
    let mut total = 0;
    for table in tables(db).unwrap() {
        for (column, target) in reference_columns(db, &table).unwrap() {
            if target != Target::Sessions {
                continue;
            }
            let count: i64 = db
                .query_row(&format!("SELECT COUNT(*) FROM \"{table}\" WHERE \"{column}\"=?1"), params![session_id], |row| row.get(0))
                .unwrap();
            total += count as usize;
        }
    }
    let events: i64 = db.query_row("SELECT COUNT(*) FROM events WHERE entity_id=?1", params![session_id], |row| row.get(0)).unwrap();
    let sessions: i64 = db.query_row("SELECT COUNT(*) FROM sessions WHERE id=?1", params![session_id], |row| row.get(0)).unwrap();
    total + events as usize + sessions as usize
}

fn file_contains(path: &Path, needle: &str) -> bool {
    let Ok(bytes) = std::fs::read(path) else { return false };
    bytes.windows(needle.len()).any(|window| window == needle.as_bytes())
}

fn store_files(core: &BridgeCore) -> Vec<std::path::PathBuf> {
    let base = core.database_path.to_string_lossy().into_owned();
    vec![core.database_path.clone(), format!("{base}-wal").into(), format!("{base}-shm").into()]
}

fn fts_rows(db: &Connection, session_id: &str) -> i64 {
    db.query_row("SELECT COUNT(*) FROM session_entry_fts WHERE session_id=?1", params![session_id], |row| row.get(0)).unwrap()
}

fn digests(db: &Connection, session_id: &str) -> i64 {
    db.query_row("SELECT COUNT(*) FROM chat_digests WHERE session_id=?1", params![session_id], |row| row.get(0)).unwrap()
}

#[test]
fn an_incognito_chat_is_never_indexed_for_search_and_an_ordinary_chat_still_is() {
    let (_dir, core) = fixture();
    let secret = create(&core, true);
    let ordinary = create(&core, false);
    converse(&core, &secret, "zanzibar");
    converse(&core, &ordinary, "quokka");
    let db = core.db.lock().unwrap();
    assert_eq!(fts_rows(&db, &secret), 0);
    assert_eq!(digests(&db, &secret), 0);
    assert!(fts_rows(&db, &ordinary) > 0);
    assert_eq!(digests(&db, &ordinary), 1);
    let found: i64 = db
        .query_row("SELECT COUNT(*) FROM session_entry_fts WHERE session_entry_fts MATCH 'zanzibar'", [], |row| row.get(0))
        .unwrap();
    assert_eq!(found, 0, "no other chat can find it");
}

#[test]
fn ending_an_incognito_chat_erases_every_row_and_leaves_ordinary_chats_alone() {
    let (_dir, core) = fixture();
    let secret = create(&core, true);
    let ordinary = create(&core, false);
    converse(&core, &secret, "zanzibar");
    converse(&core, &ordinary, "quokka");
    // A harness subagent under the incognito chat goes with it.
    {
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,parent_session_id,depth)
             VALUES('child-of-secret',NULL,'codex','Sub','idle','estimated','harness_subagent',?1,1)",
            params![secret],
        )
        .unwrap();
        crate::store::append_session_entry(&db, "child-of-secret", None, "assistant.message", &json!({"text": "zanzibar from below"}), None, "visible", None).unwrap();
    }
    assert!(is_incognito(&secret));
    let ordinary_rows = rows_naming(&core.db.lock().unwrap(), &ordinary);

    let archived = crate::api::archive_chat(&core, &secret).unwrap();

    assert!(archived.archived);
    let db = core.db.lock().unwrap();
    assert_eq!(rows_naming(&db, &secret), 0, "nothing names the chat");
    assert_eq!(rows_naming(&db, "child-of-secret"), 0, "nothing names the chat under it");
    assert_eq!(rows_naming(&db, &ordinary), ordinary_rows, "the ordinary chat keeps every row");
    assert!(!is_incognito(&secret));
    let archived_list: i64 = db.query_row("SELECT COUNT(*) FROM sessions WHERE archived_at IS NOT NULL", [], |row| row.get(0)).unwrap();
    assert_eq!(archived_list, 0, "it is erased, not put in the archive");
    drop(db);
    assert!(!end(&core, &secret).unwrap(), "ending it again finds nothing");
}

#[test]
fn an_erased_chat_leaves_no_text_in_the_database_or_its_wal() {
    let (_dir, core) = fixture();
    let secret = create(&core, true);
    let marker = format!("marker-{}", uuid::Uuid::new_v4().simple());
    converse(&core, &secret, &marker);
    {
        let db = core.db.lock().unwrap();
        db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get::<_, i64>(0)).unwrap();
    }
    assert!(file_contains(&core.database_path, &marker), "the test reads the right file");

    end(&core, &secret).unwrap();

    for file in store_files(&core) {
        assert!(!file_contains(&file, &marker), "{} still holds the chat", file.display());
    }
    // The connection's own settings come back as they were.
    let db = core.db.lock().unwrap();
    let secure: i64 = db.query_row("PRAGMA secure_delete", [], |row| row.get(0)).unwrap();
    let keys: i64 = db.query_row("PRAGMA foreign_keys", [], |row| row.get(0)).unwrap();
    assert_eq!((secure, keys), (0, 1));
}

#[test]
fn ending_an_incognito_chat_removes_its_scratch_folder() {
    let (_dir, core) = fixture();
    let secret = create(&core, true);
    let folder = core.chat_scratch_dir(&secret);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("notes.txt"), "zanzibar").unwrap();
    end(&core, &secret).unwrap();
    assert!(!folder.exists());
}

#[test]
fn a_store_reopened_after_a_crash_erases_the_incognito_chats_left_in_it() {
    let (dir, core) = fixture();
    let secret = create(&core, true);
    let ordinary = create(&core, false);
    let marker = format!("marker-{}", uuid::Uuid::new_v4().simple());
    converse(&core, &secret, &marker);
    converse(&core, &ordinary, "quokka");
    let folder = core.chat_scratch_dir(&secret);
    std::fs::create_dir_all(&folder).unwrap();
    let path = core.database_path.clone();
    drop(core);

    let db = crate::store::open(&path).unwrap();

    assert_eq!(rows_naming(&db, &secret), 0);
    assert!(rows_naming(&db, &ordinary) > 0);
    assert!(!folder.exists());
    drop(db);
    for file in [path.clone(), dir.path().join("bridge.db-wal")] {
        assert!(!file_contains(&file, &marker), "{} still holds the chat", file.display());
    }
}

#[test]
fn a_history_snapshot_taken_while_an_incognito_chat_is_open_does_not_hold_it() {
    let (dir, core) = fixture();
    let secret = create(&core, true);
    let ordinary = create(&core, false);
    let marker = format!("marker-{}", uuid::Uuid::new_v4().simple());
    converse(&core, &secret, &marker);
    converse(&core, &ordinary, "quokka");
    let (snapshot, _) = {
        let db = core.db.lock().unwrap();
        crate::store::export_history_snapshot(&db, &dir.path().join("history-snapshots")).unwrap()
    };
    assert!(!file_contains(&snapshot, &marker));
    let copy = Connection::open(&snapshot).unwrap();
    assert_eq!(rows_naming(&copy, &secret), 0);
    assert!(rows_naming(&copy, &ordinary) > 0);
    // The live chat is untouched.
    assert!(rows_naming(&core.db.lock().unwrap(), &secret) > 0);
}

#[test]
fn an_incognito_chat_is_a_direct_chat_outside_a_project() {
    let (_dir, core) = fixture();
    {
        let db = core.db.lock().unwrap();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','p','/tmp/p','now')", []).unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Kyoto','w','main','/tmp/p','idle','now')", []).unwrap();
    }
    let mut in_project = params(&core, direct(), Some(true));
    in_project.workspace_id = Some("w".into());
    let refused = crate::chat_defaults::create_for_app(&core, &in_project, None).unwrap_err();
    assert!(refused.to_string().contains("outside a project"), "{refused}");
    let mut auto = params(&core, direct(), Some(true));
    auto.auto_mode = Some(true);
    assert!(crate::chat_defaults::create_for_app(&core, &auto, None).is_err());
    let sessions: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0)).unwrap();
    assert_eq!(sessions, 0, "a refused create makes nothing");
}

#[test]
fn an_incognito_chat_queues_no_title_or_memory_work_and_proposes_no_memory() {
    let (_dir, core) = fixture();
    let secret = create(&core, true);
    let ordinary = create(&core, false);
    converse(&core, &ordinary, "quokka");
    let db = core.db.lock().unwrap();
    db.execute("DELETE FROM session_title_jobs", []).unwrap();
    let now = chrono::Utc::now();
    assert!(!crate::title_jobs::enqueue_after_turn(&db, &secret, now).unwrap());
    assert!(crate::title_jobs::enqueue_after_turn(&db, &ordinary, now).unwrap());
    assert_eq!(crate::title_jobs::enqueue_backfill(&db, now).unwrap(), 0, "backfill skips it too");
    let memory = bridge_protocol::messages::MemoryModelSettings { pinned: None, resolved: None, skipped: vec![] };
    assert!(!crate::memory_extraction::enqueue_after_turn(&db, &secret, &memory, now).unwrap());
    let refused = crate::memory_tools::run(
        &db,
        &secret,
        true,
        crate::memory_tools::PROPOSE,
        &json!({"body": "likes zanzibar", "kind": "preference", "rationale": "said so"}),
    )
    .err()
    .expect("an incognito chat proposes nothing");
    assert_eq!(refused.status, 403);
    assert!(refused.message.contains("incognito"), "{}", refused.message);
}

#[test]
fn an_incognito_chat_cannot_be_carried_into_another_chat() {
    let (_dir, core) = fixture();
    let secret = create(&core, true);
    let ordinary = create(&core, false);
    converse(&core, &secret, "zanzibar");
    let refused = crate::api::carry_session_handoff(&core, &ordinary, &secret).unwrap_err();
    assert!(refused.to_string().contains(NOT_CARRIED));
}

#[test]
fn install_guards_triggers_a_migration_put_back_without_the_guard() {
    let (_dir, core) = fixture();
    let mut db = core.db.lock().unwrap();
    {
        let transaction = db.transaction().unwrap();
        crate::session_recall::install_fts(&transaction).unwrap();
        transaction.commit().unwrap();
    }
    let unguarded = trigger_sql(&db, "session_entries_ai_fts").unwrap().unwrap();
    assert!(!unguarded.contains("incognito"));
    install(&mut db).unwrap();
    for name in ["session_entries_ai_fts", "session_entries_au_fts", "chat_digest_entries_ai", "chat_digest_sessions_ai"] {
        assert!(trigger_sql(&db, name).unwrap().unwrap().contains("incognito"), "{name}");
    }
    // Idempotent: a second open changes nothing.
    let before = trigger_sql(&db, "session_entries_ai_fts").unwrap();
    install(&mut db).unwrap();
    assert_eq!(trigger_sql(&db, "session_entries_ai_fts").unwrap(), before);
}
