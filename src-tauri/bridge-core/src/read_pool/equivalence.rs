//! Every read that runs on the pool answers exactly as it did on the writer.
//!
//! Two cores share one store file: `pooled` reads through the read pool,
//! `writer` has it switched off (`BRIDGE_READ_POOL=off`) and reads under the
//! primary lock. Each case runs the same read on both and compares. Reads
//! that take a connection are also run on one core's reader and writer.

use std::fmt::Debug;
use std::sync::Arc;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::runtime::BridgeCore;
use crate::session_forest::{EntryKind, SessionForest};

struct Pair {
    pooled: Arc<BridgeCore>,
    writer: Arc<BridgeCore>,
    chat: String,
    _scratch: (tempfile::TempDir, tempfile::TempDir),
}

impl Pair {
    fn new() -> Self {
        let pooled_dir = tempfile::tempdir().unwrap();
        let writer_dir = tempfile::tempdir().unwrap();
        let mut pooled = BridgeCore::for_tests_on_disk(pooled_dir.path(), true);
        assert!(pooled.reads.path().is_some(), "the pool reads a file");
        let mut writer = BridgeCore::for_tests_over_store(writer_dir.path(), &pooled.database_path, false);
        assert!(writer.reads.path().is_none(), "the switched-off pool reads nothing itself");
        let registry = claude_registry();
        pooled.adapter_registry = Arc::clone(&registry);
        writer.adapter_registry = registry;
        let pooled = Arc::new(pooled);
        let chat = seed(&pooled);
        Self { pooled, writer: Arc::new(writer), chat, _scratch: (pooled_dir, writer_dir) }
    }

    /// The same read on both cores; both must succeed alike and agree.
    fn agree<T: Debug>(&self, what: &str, read: impl Fn(&Arc<BridgeCore>) -> T) {
        let pooled = format!("{:?}", read(&self.pooled));
        let writer = format!("{:?}", read(&self.writer));
        assert_eq!(pooled, writer, "{what}: the pool and the writer disagree");
    }

    /// The same read on the pooled core's reader and on its writer. Returns
    /// what both answered.
    fn agree_on_connection<T: Debug>(&self, what: &str, read: impl Fn(&Connection) -> T) -> String {
        let pooled = self.pooled.with_read(|db| format!("{:?}", read(db)));
        let writer = format!("{:?}", read(&self.pooled.db.lock().unwrap()));
        assert_eq!(pooled, writer, "{what}: the pool and the writer disagree");
        pooled
    }
}

fn claude_registry() -> Arc<crate::adapters::AdapterRegistry> {
    let mut registry = crate::adapters::AdapterRegistry::empty();
    registry
        .register(Box::new(crate::workflows::test_support::StubAdapter { id: "claude" }))
        .unwrap();
    Arc::new(registry)
}

/// A chat with a short conversation, a background run, usage, a trail with
/// the chat in it, and an imported Claude transcript.
fn seed(core: &Arc<BridgeCore>) -> String {
    let chat = core
        .create_chat_id(&crate::model::Harness::Claude, Some("sonnet"), Some("equivalence"))
        .unwrap();
    let now = chrono::Utc::now().to_rfc3339();
    {
        let db = core.db.lock().unwrap();
        let forest = SessionForest::new(&db);
        forest.append(&chat, EntryKind::UserMessage, json!({"text": "where is the parser"})).unwrap();
        forest.append(&chat, EntryKind::AssistantMessage, json!({"text": "src/parser.rs"})).unwrap();
        forest.append(&chat, EntryKind::UserMessage, json!({"text": "and the errors"})).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('run-1',NULL,'claude','Brief','idle','estimated','briefing')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO usage_ledger(workspace_id,session_id,input_tokens,output_tokens,cost_microusd,source,created_at) VALUES(?1,?1,1200,300,450,'reported',?2)",
            rusqlite::params![chat, now],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('codex-live',NULL,'codex','Codex','idle','estimated','direct')",
            [],
        )
        .unwrap();
        let trail = crate::trails::store::create(&db, "Parser work", None, &now).unwrap();
        use bridge_protocol::messages::{TrailAddedBy, TrailMemberKind, TrailMemberRef};
        crate::trails::store::add_member(
            &db,
            &trail.id,
            &TrailMemberRef { kind: TrailMemberKind::Session, reference: chat.clone() },
            TrailAddedBy::Person,
            &now,
        )
        .unwrap();
    }
    chat
}

#[test]
fn app_state_reads_agree() {
    let pair = Pair::new();
    pair.agree("state_snapshot", |core| {
        let state = core.state_snapshot().unwrap();
        serde_json::to_value(state).unwrap()
    });
    pair.agree("full_state_snapshot", |core| {
        let state = core.full_state_snapshot().unwrap();
        let value = serde_json::to_value(state).unwrap();
        assert!(value.to_string().contains("run-1"), "the full state keeps background runs");
        value
    });
}

#[test]
fn forest_reads_agree() {
    let pair = Pair::new();
    let chat = pair.chat.clone();
    pair.agree("session_forest_page_with_repository_state", |core| {
        serde_json::to_value(
            core.session_forest_page_with_repository_state(&chat, crate::repo_stamp::unavailable(), 2)
                .unwrap(),
        )
        .unwrap()
    });
    pair.agree("session_forest_digest", |core| core.session_forest_digest(&chat).unwrap());
    pair.agree("session_forest_digest of an unknown chat", |core| {
        core.session_forest_digest("no-such-chat").map_err(|error| error.to_string())
    });
}

#[test]
fn event_replay_agrees() {
    let pair = Pair::new();
    let chat = pair.chat.clone();
    for (after, limit, tail) in [(0, None, None), (1, Some(2), None), (0, Some(2), Some(true)), (0, None, Some(true))] {
        pair.agree(&format!("replay_session_events({after}, {limit:?}, {tail:?})"), |core| {
            let events = core.replay_session_events(&chat, after, limit, tail).unwrap();
            serde_json::to_value(events).unwrap()
        });
    }
}

#[test]
fn usage_reads_agree() {
    let pair = Pair::new();
    pair.agree("request_codex_usage", |core| core.request_codex_usage().unwrap());
    pair.agree("usage_overview::snapshot", |core| {
        without_clock(serde_json::to_value(crate::usage_overview::snapshot(core).unwrap()).unwrap())
    });
    pair.agree("usage_overview::provider_snapshots", |core| {
        without_clock(serde_json::to_value(crate::usage_overview::provider_snapshots(core).unwrap()).unwrap())
    });
}

#[test]
fn trail_reads_agree() {
    let pair = Pair::new();
    pair.agree_on_connection("trails::store::list", |db| crate::trails::store::list(db, false).unwrap());
    let notes = pair.pooled.notes.clone();
    pair.agree_on_connection("trails::auto::has_pending", |db| {
        crate::trails::auto::has_pending(db, notes.as_ref()).unwrap()
    });
}

#[test]
fn memory_model_resolution_agrees() {
    let pair = Pair::new();
    let registry = claude_registry();
    pair.agree_on_connection("memory_model::resolve", |db| crate::memory_model::resolve(db, &registry).unwrap());
    pair.agree_on_connection("taste::learn::due_scope", |db| {
        crate::taste::learn::due_scope(db, &chrono::Local::now()).unwrap()
    });
}

#[test]
fn chat_settings_resolution_agrees() {
    let pair = Pair::new();
    for params in [
        json!({"workspaceId": null, "overrides": {}, "expectedRevision": null}),
        json!({"workspaceId": null, "overrides": {"model": {"harness": "claude", "model": "haiku"}}, "expectedRevision": null}),
        // Refused: a project-only target with no project.
        json!({"workspaceId": null, "overrides": {"target": {"kind": "orchestrator"}}, "expectedRevision": null}),
        json!({"workspaceId": "no-such-workspace", "overrides": {}, "expectedRevision": null}),
    ] {
        let params: bridge_protocol::messages::ResolveChatSettingsParams = serde_json::from_value(params).unwrap();
        pair.agree(&format!("resolve_chat_settings {params:?}"), |core| {
            crate::api::resolve_chat_settings(core, &params).map_err(|error| error.to_string())
        });
    }
}

#[test]
fn queued_input_and_terminal_queue_reads_agree() {
    let pair = Pair::new();
    let chat = pair.chat.clone();
    let deliverable = |what: &str| {
        pair.agree_on_connection(what, |db| crate::live_turn::deliverable_queued_input(db, &chat).map(|row| row.id))
    };
    assert_eq!(deliverable("nothing queued"), "None");
    let queued = {
        let db = pair.pooled.db.lock().unwrap();
        crate::session_input::enqueue(&db, &chat, "provider text", "display text").unwrap().id
    };
    assert_eq!(deliverable("queued and idle"), format!("Some({queued:?})"));
    let set = |sql: &str| pair.pooled.db.lock().unwrap().execute(sql, [&chat]).unwrap();
    set("UPDATE sessions SET status='working' WHERE id=?1");
    assert_eq!(deliverable("mid-turn"), "None");
    set("UPDATE sessions SET status='checkpointing' WHERE id=?1");
    assert_eq!(deliverable("checkpointing"), "None");
    set("UPDATE sessions SET status='idle', active_turn_id='turn-1' WHERE id=?1");
    assert_eq!(deliverable("a turn still active"), "None");
    set("UPDATE sessions SET active_turn_id=NULL WHERE id=?1");
    assert_eq!(deliverable("between turns again"), format!("Some({queued:?})"));
    set("UPDATE sessions SET archived_at='2026-01-01T00:00:00Z' WHERE id=?1");
    assert_eq!(deliverable("archived"), "None");
    pair.agree_on_connection("deliverable_queued_input of an unknown chat", |db| {
        crate::live_turn::deliverable_queued_input(db, "no-such-chat").map(|row| row.id)
    });

    pair.agree_on_connection("has_terminal_queue_outcomes, none", |db| {
        crate::worker_pool::WorkerPool::has_terminal_queue_outcomes(db).unwrap()
    });
    {
        let db = pair.pooled.db.lock().unwrap();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/eq','now')", []).unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Oslo','Task','bridge/task','/tmp/eq','idle','now')", []).unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('parent','w','codex','Parent','ready','reported')", []).unwrap();
        db.execute(
            "INSERT INTO worker_queue(id,parent_session_id,workspace_id,turn_id,request,actual_model,queue_status,attempt_count,expires_at,created_at,updated_at)
             VALUES('q1','parent','w','turn','{}','model','expired',0,'2000-01-01T00:00:00Z','now','now')",
            [],
        )
        .unwrap();
    }
    pair.agree_on_connection("has_terminal_queue_outcomes, one", |db| {
        let due = crate::worker_pool::WorkerPool::has_terminal_queue_outcomes(db).unwrap();
        assert!(due);
        due
    });
}

/// Reads that stamp the moment they were made cannot agree on it.
fn without_clock(mut value: Value) -> Value {
    fn strip(value: &mut Value) {
        match value {
            Value::Object(map) => {
                for key in ["generatedAt", "refreshedAt", "asOf", "now"] {
                    map.remove(key);
                }
                map.values_mut().for_each(strip);
            }
            Value::Array(items) => items.iter_mut().for_each(strip),
            _ => {}
        }
    }
    strip(&mut value);
    value
}
