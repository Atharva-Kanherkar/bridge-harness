//! Lab only: what a chat start spends before its spawn, suspect by suspect.
use super::*;
use crate::api;
use crate::managed_payload::{source_digest, ManagedPayloadStore, PayloadRecipe, PayloadShape};
use std::collections::BTreeMap;
use std::time::{Duration, Instant, SystemTime};

/// A fake launch behind the availability check the real Claude adapter makes.
struct ClaudeLike(Live);

impl HarnessAdapter for ClaudeLike {
    fn as_any(&self) -> &dyn std::any::Any { self }
    fn descriptor(&self) -> AdapterDescriptor {
        let availability = crate::claude_adapter::availability();
        let mut descriptor = self.0.descriptor();
        descriptor.version = availability.version;
        descriptor
    }
    fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> { self.0.start(request) }
    fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> { self.0.resume(request) }
    fn start_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> { self.0.start_chat(request, tools) }
    fn resume_chat(&self, request: ResumeRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> { self.0.resume_chat(request, tools) }
    fn supports_native_resume(&self) -> bool { true }
    fn supports_native_fork(&self) -> bool { true }
    fn normalize(&self, value: &Value) -> Vec<agent::NormalizedEvent> { self.0.normalize(value) }
}

#[derive(Clone, Copy)]
struct Suspects { database: bool, runtime: bool, memories: bool }

struct Bench { core: Arc<BridgeCore>, _scratch: tempfile::TempDir }

fn words(seed: usize, count: usize) -> String {
    const WORDS: [&str; 24] = ["parser", "ledger", "window", "branch", "commit", "review", "schema", "socket", "render", "budget", "worker", "thread",
        "column", "handle", "launch", "record", "packet", "bundle", "signal", "module", "policy", "cursor", "anchor", "margin"];
    (0..count).map(|i| format!("{}{}", WORDS[(seed * 7 + i * 5) % 24], (seed * 31 + i) % 97)).collect::<Vec<_>>().join(" ")
}

fn seed_database(db: &Connection) {
    let blob = words(3, 400);
    let tx = db.unchecked_transaction().unwrap();
    {
        let mut session = tx.prepare("INSERT INTO sessions(id,harness,label,status,kind,model,depth,started_at,ended_at) VALUES(?1,'codex','Chat','stopped',?2,'standard',0,'2026-01-01T00:00:00Z','2026-01-01T00:02:00Z')").unwrap();
        let mut entry = tx.prepare("INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,semantic_schema_version,kind,payload,context_visibility,created_at) VALUES(?1,?2,?3,?4,?5,'assistant.message',?6,'eligible','2026-01-01T00:00:00Z')").unwrap();
        let mut head = tx.prepare("INSERT INTO session_heads(session_id,active_entry_id,updated_at) VALUES(?1,?2,'2026-01-01T00:02:00Z')").unwrap();
        for index in 0..21_000usize {
            let (kind, entries) = if index < 3_000 { ("direct", 100) } else { (["briefing", "suggestion", "extraction"][index % 3], 3) };
            let id = format!("seed-{index}");
            session.execute(params![id, kind]).unwrap();
            let mut parent: Option<String> = None;
            for sequence in 1..=entries {
                let entry_id = format!("{id}-{sequence}");
                let payload = json!({"role": "assistant", "text": format!("{sequence} {blob}")}).to_string();
                entry.execute(params![entry_id, id, parent, sequence, crate::model::SEMANTIC_EVENT_SCHEMA_VERSION, payload]).unwrap();
                parent = Some(entry_id);
            }
            head.execute(params![id, parent]).unwrap();
        }
        let mut event = tx.prepare("INSERT INTO events(source,kind,entity_id,body,created_at) VALUES('lab','lab.row',?1,'{}','2026-01-01T00:00:00Z')").unwrap();
        for index in 0..300_000usize { event.execute([format!("seed-{}", index % 21_000)]).unwrap(); }
    }
    tx.commit().unwrap();
}

fn seed_memories(db: &Connection) {
    for (status, count) in [("active", 33), ("expired", 383), ("superseded", 91), ("proposed", 53)] {
        for index in 0..count {
            db.execute(
                "INSERT INTO memory_records(id,scope_key,kind,body,provenance,status,confidence_bps,valid_from,created_at,updated_at) VALUES(?1,'account:local','fact',?2,'model_proposal',?3,8000,'now',?4,?4)",
                params![format!("{status}-{index}"), words(index * 13 + 1, 60), status, format!("2026-01-01T00:00:{:02}Z", index % 60)],
            ).unwrap();
        }
    }
}

/// A runtime the size of an installed Claude one: 5,600 files in 650 folders.
fn install_runtime(root: &Path, scratch: &Path) {
    let source = scratch.join("runtime-source");
    let binary = PathBuf::from("node_modules/@anthropic-ai/claude-agent-sdk-lab/claude");
    let sdk = source.join("node_modules/@anthropic-ai/claude-agent-sdk");
    std::fs::create_dir_all(source.join(binary.parent().unwrap())).unwrap();
    std::fs::create_dir_all(&sdk).unwrap();
    crate::test_exec::write_executable(source.join(&binary), b"#!/bin/sh\nexit 0\n").unwrap();
    std::fs::write(sdk.join("sdk.mjs"), "export {}\n").unwrap();
    std::fs::write(sdk.join("package.json"), "{\"version\":\"0.3.400\"}").unwrap();
    for folder in 0..650 {
        let dir = source.join(format!("node_modules/pkg-{}/dist/part-{}", folder / 10, folder % 10));
        std::fs::create_dir_all(&dir).unwrap();
        for file in 0..(if folder < 390 { 9 } else { 8 }) { std::fs::write(dir.join(format!("module-{file}.js")), "export {}\n").unwrap(); }
    }
    let store = ManagedPayloadStore::new(root);
    let receipt = store.install(&PayloadRecipe {
        agent_id: "claude".into(), version: "9.9.9".into(), platform: "lab".into(), source: "fixture://claude".into(),
        expected_sha256: source_digest(&source, PayloadShape::Directory, &binary).unwrap(),
        source_path: source, shape: PayloadShape::Directory, entrypoint: binary,
    }).unwrap().receipt().clone();
    let old = SystemTime::now() - Duration::from_secs(3600);
    fn age(path: &Path, old: SystemTime) {
        for entry in std::fs::read_dir(path).unwrap() {
            let child = entry.unwrap().path();
            if child.is_dir() { age(&child, old) } else { std::fs::File::open(&child).unwrap().set_modified(old).unwrap() }
        }
    }
    age(&root.join(receipt.owned_root().unwrap()).join("payload"), old);
}

fn bench(suspects: Suspects) -> Bench {
    let scratch = tempfile::tempdir().unwrap();
    let mut core = BridgeCore::for_tests(scratch.path());
    let db = store::open(&core.database_path).unwrap();
    if suspects.database { seed_database(&db); }
    if suspects.memories { seed_memories(&db); }
    *core.db.lock().unwrap() = db;
    let reads = crate::read_pool::ReadPool::for_primary_enabled(&core.db.lock().unwrap(), true);
    core.reads = reads;
    let root = scratch.path().join("managed-runtimes");
    if suspects.runtime { install_runtime(&root, scratch.path()); }
    crate::managed_runtime::register_managed_root(&root);
    let mut registry = AdapterRegistry::empty();
    registry.register(Box::new(ClaudeLike(Live { id: "claude", script: Shared::default() }))).unwrap();
    registry.register(Box::new(Live { id: "codex", script: Shared::default() })).unwrap();
    core.adapter_registry = Arc::new(registry);
    Bench { core: Arc::new(core), _scratch: scratch }
}

impl Bench {
    fn create(&self, harness: &str) -> String {
        let resolve: bridge_protocol::messages::ResolveChatSettingsParams = serde_json::from_value(json!({
            "overrides": {"target": {"kind": "direct"}, "model": {"harness": harness, "model": "standard"}, "createWorktree": false},
        })).unwrap();
        let settings = api::resolve_chat_settings(&self.core, &resolve).unwrap();
        let params = bridge_protocol::messages::CreateConfiguredChatParams {
            workspace_id: None, overrides: resolve.overrides, expected_revision: settings.revision, title: None, tool_selection: None, auto_mode: None, incognito: None,
        };
        api::create_configured_chat_session(&self.core, &params).unwrap().session.id
    }

    fn start(&self, chat: &str, steps: &mut BTreeMap<String, Vec<f64>>) {
        let started = Instant::now();
        api::start_chat_session(&self.core, chat.to_owned()).unwrap();
        steps.entry("whole start".into()).or_default().push(started.elapsed().as_secs_f64() * 1000.0);
        let body: String = self.core.db.lock().unwrap()
            .query_row("SELECT body FROM events WHERE kind='latency.launch' AND entity_id=?1 ORDER BY id DESC LIMIT 1", [chat], |row| row.get(0)).unwrap();
        let body: Value = serde_json::from_str(&body).unwrap();
        let mut prepared = 0.0;
        for step in body["steps"].as_array().unwrap() {
            let (name, took) = (step[0].as_str().unwrap(), step[2].as_f64().unwrap());
            if matches!(name, "resolve" | "prompt" | "context") { prepared += took; }
            steps.entry(name.to_owned()).or_default().push(took);
        }
        steps.entry("PREPARE".into()).or_default().push(prepared);
        self.core.adapters.lock().unwrap().remove(chat);
    }

    /// A chat with a stored thread and `entries` entries of about 5 KB.
    fn long_chat(&self, entries: i64) -> String {
        let chat = self.create("claude");
        let blob = words(5, 550);
        let db = self.core.db.lock().unwrap();
        let tx = db.unchecked_transaction().unwrap();
        let mut parent: Option<String> = None;
        for sequence in 1_001..=1_000 + entries {
            let id = format!("{chat}-{sequence}");
            let (kind, visibility, payload) = if sequence % 10 == 1 {
                ("user.message", "eligible", json!({"role": "user", "text": format!("Ask {sequence}")}))
            } else {
                ("command.completed", "hidden", json!({"title": "ls", "status": "completed", "text": blob, "data": {"exitCode": 0, "output": "done"}}))
            };
            tx.execute(
                "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,semantic_schema_version,kind,payload,context_visibility,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'2026-01-01T00:00:00Z')",
                params![id, chat, parent, sequence, crate::model::SEMANTIC_EVENT_SCHEMA_VERSION, kind, payload.to_string(), visibility],
            ).unwrap();
            parent = Some(id);
        }
        tx.execute("INSERT INTO session_heads(session_id,active_entry_id,updated_at) VALUES(?1,?2,'now') ON CONFLICT(session_id) DO UPDATE SET active_entry_id=excluded.active_entry_id", params![chat, parent]).unwrap();
        tx.execute("UPDATE sessions SET provider_session_id='thread-old' WHERE id=?1", [&chat]).unwrap();
        tx.commit().unwrap();
        drop(db);
        chat
    }
}

fn report(scenario: &str, chat: &str, steps: BTreeMap<String, Vec<f64>>) {
    let mut line = format!("LAB | {scenario:<22} | {chat:<14}");
    for name in ["resolve", "prompt", "context", "PREPARE", "whole start"] {
        let mut series = steps.get(name).cloned().unwrap_or_default();
        series.sort_by(f64::total_cmp);
        let at = |f: f64| series[((series.len() - 1) as f64 * f).round() as usize];
        line.push_str(&format!(" | {name} {:.0}/{:.0}", at(0.5), at(0.95)));
    }
    println!("{line}");
}

#[test]
#[ignore = "lab benchmark"]
fn launch_scale() {
    let _root = crate::managed_runtime::MANAGED_ROOT_TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    const ROUNDS: usize = 40;
    let none = Suspects { database: false, runtime: false, memories: false };
    for (name, suspects) in [
        ("nothing", none),
        ("21k sessions, 1 GB", Suspects { database: true, ..none }),
        ("managed runtime", Suspects { runtime: true, ..none }),
        ("33 memories", Suspects { memories: true, ..none }),
        ("all three", Suspects { database: true, runtime: true, memories: true }),
    ] {
        let bench = bench(suspects);
        let size = std::fs::metadata(&bench.core.database_path).map(|m| m.len() / 1_000_000).unwrap_or(0);
        println!("\nLAB database {size} MB");
        for harness in ["claude", "codex"] {
            for _ in 0..3 { let chat = bench.create(harness); bench.start(&chat, &mut BTreeMap::new()); }
            let mut steps = BTreeMap::new();
            for _ in 0..ROUNDS { let chat = bench.create(harness); bench.start(&chat, &mut steps); }
            report(name, &format!("new {harness}"), steps);
        }
        if suspects.runtime == suspects.memories {
            let chat = bench.long_chat(1_500);
            let mut steps = BTreeMap::new();
            for _ in 0..ROUNDS { bench.start(&chat, &mut steps); }
            report(name, "resume 7 MB", steps);
        }
    }
    crate::managed_runtime::clear_managed_root();
}
