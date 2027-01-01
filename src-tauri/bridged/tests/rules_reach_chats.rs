//! What the person taught Bridge reaches a chat, through the daemon: when the
//! chat starts, after Bridge restarts, and after the agent compacts.
//!
//! The data folder is one that an early build of migration 45 changed, with a
//! full account of memories. A new and empty one hides both ways this broke:
//! a restarted chat got nothing, and taste rules never had room.
//!
//! Only the model is fake: Bridge's real Claude sidecar runs against
//! `testing/fixtures/prewarm-e2e/fake-sdk.mjs`, which writes down every prompt.

#![allow(clippy::unwrap_used, clippy::expect_used)]

mod test_agents;

use bridge_protocol::messages::{AttributionSettings, SaveAttributionSettingsParams};
use bridged::{Daemon, DaemonConfig};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const MEMORY: &str = "Never pushes to main on a Friday";
const TASTE: &str = "Prefer early returns over nested conditions";
const LATER_TASTE: &str = "Name a test after the behavior it checks";
const INSTRUCTIONS: &str = "Answer in one short sentence.";

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures")
}

/// A data folder of a person who has used Bridge for a while.
fn seed(data_dir: &Path) {
    let db = bridge_core::store::open(&data_dir.join("bridge.db")).unwrap();
    for harness in bridge_core::agent_config::state(&db).unwrap().harnesses {
        let mut harness = harness;
        match harness.id.as_str() {
            "bridge" => harness.system_prompt = INSTRUCTIONS.into(),
            // Fails at once instead of starting a real OpenCode server.
            "opencode" => harness.advanced = json!({ "executablePath": data_dir.join("missing").to_string_lossy() }),
            _ => continue,
        }
        bridge_core::agent_config::save_harness(&db, harness).unwrap();
    }
    let settings = AttributionSettings { hide_ai_attribution: true };
    bridge_core::attribution_settings::save(&db, &SaveAttributionSettingsParams { settings }).unwrap();
    for index in 0..60 {
        let body = format!("Fact {index}: {}", format!("topic{index} detail{index} ").repeat(8));
        bridge_core::memory_ledger::save(&db, &body, None, None).unwrap();
    }
    bridge_core::memory_ledger::save(&db, MEMORY, Some("constraint"), None).unwrap();
    teach(&db, TASTE);
    db.execute_batch(
        "DROP TRIGGER memory_retrieval_audits_compact_previous;
         DROP TRIGGER memory_retrieval_audits_delete_with_session;
         DROP INDEX idx_memory_retrieval_audits_recipient;
         CREATE UNIQUE INDEX idx_memory_retrieval_audits_one_per_recipient
             ON memory_retrieval_audits(recipient_session_id);
         DELETE FROM schema_version WHERE version >= 155;",
    )
    .unwrap();
}

fn instruct(db: &rusqlite::Connection, instructions: &str) {
    let mut harness = bridge_core::agent_config::state(db).unwrap().harnesses.into_iter().find(|harness| harness.id == "bridge").unwrap();
    harness.system_prompt = instructions.into();
    bridge_core::agent_config::save_harness(db, harness).unwrap();
}

fn teach(db: &rusqlite::Connection, rule: &str) {
    bridge_core::memory_ledger::save_taste_rule(db, "account:local", "code_prefer", rule, None).unwrap();
}

#[test]
fn what_the_person_taught_bridge_reaches_a_chat_at_the_start_after_a_restart_and_after_a_compaction() {
    let mut paths = vec![fixtures().join("workflow-e2e/bin")];
    paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
    std::env::set_var("PATH", std::env::join_paths(paths).unwrap());
    std::env::set_var("BRIDGE_CLAUDE_SIDECAR", fixtures().join("prewarm-e2e/sidecar.mjs"));
    test_agents::allow_only(&[fixtures().join("workflow-e2e/bin")]);
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    seed(&data_dir);

    let bridge = RunningBridge::start(&data_dir);
    let mut rpc = bridge.rpc();
    let chat = rpc.create_chat();
    let first = rpc.turn(&data_dir, &chat, "hello");
    assert_told("the first message", &first["prompt"], &[MEMORY, TASTE]);
    assert_launched_with_the_persons_settings(&data_dir, 1);
    teach(&bridge.daemon.core.db.lock().unwrap(), LATER_TASTE);
    drop(rpc);
    bridge.stop();

    let bridge = RunningBridge::start(&data_dir);
    let mut rpc = bridge.rpc();
    let restarted = rpc.turn(&data_dir, &chat, "hello again");
    assert_told("the first message after a restart", &restarted["prompt"], &[MEMORY, TASTE, LATER_TASTE]);
    assert_launched_with_the_persons_settings(&data_dir, 2);

    let quiet = rpc.turn(&data_dir, &chat, "and again");
    assert!(!quiet["prompt"].as_str().unwrap().contains(TASTE), "told once, not with every message: {quiet}");

    let compacted = rpc.turn(&data_dir, &chat, "long work /compact");
    assert_told("the rest of a turn that compacted", &compacted["restored"], &[MEMORY, TASTE, LATER_TASTE]);

    // A changed setting starts the agent again on the same conversation. That
    // conversation holds the rules already, but the new process never saw them.
    rpc.turn(&data_dir, &chat, "told again after the compaction");
    instruct(&bridge.daemon.core.db.lock().unwrap(), "Answer in two short sentences.");
    let relaunched = rpc.turn(&data_dir, &chat, "more long work /compact");
    assert_ne!(relaunched["pid"], compacted["pid"], "the changed setting started a new process");
    assert!(!relaunched["prompt"].as_str().unwrap().contains(TASTE), "the conversation holds them already: {relaunched}");
    assert_told("a compacted turn of a relaunched agent", &relaunched["restored"], &[MEMORY, TASTE, LATER_TASTE]);
    drop(rpc);
    bridge.stop();
}

fn assert_told(when: &str, text: &Value, expected: &[&str]) {
    let text = text.as_str().unwrap();
    for part in expected {
        assert!(text.contains(part), "{when} is missing {part:?}: {text}");
    }
}

/// Every launch of the chat so far had the person's instructions and the rule
/// that keeps agents out of commits.
fn assert_launched_with_the_persons_settings(data_dir: &Path, launches: usize) {
    let configs: Vec<Value> = std::fs::read_dir(data_dir.join("prewarm-e2e"))
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().is_some_and(|extension| extension == "json"))
        .map(|entry| serde_json::from_slice::<Value>(&std::fs::read(entry.path()).unwrap()).unwrap()["config"].clone())
        .collect();
    assert_eq!(configs.len(), launches);
    for config in configs {
        let instructions = config["instructions"].as_str().unwrap();
        assert!(instructions.contains(INSTRUCTIONS), "{instructions}");
        assert!(instructions.contains(&bridge_core::prompts::ATTRIBUTION_HIDING_RULE.replace('"', "\\\"")), "{instructions}");
    }
}

struct RunningBridge {
    daemon: Arc<Daemon>,
    accept_loop: std::thread::JoinHandle<()>,
}

impl RunningBridge {
    fn start(data_dir: &Path) -> Self {
        let (daemon, listener) = Daemon::start(DaemonConfig {
            data_dir: data_dir.to_path_buf(),
            socket_path: None,
            health_addr: None,
            browser_extension_path: data_dir.join("no-extension"),
            handshake_timeout: Duration::from_millis(400),
        })
        .expect("daemon starts");
        let daemon = Arc::new(daemon);
        let serving = daemon.clone();
        let accept_loop = std::thread::spawn(move || bridged::serve(&serving, listener).expect("accept loop serves"));
        Self { daemon, accept_loop }
    }

    fn rpc(&self) -> Rpc {
        Rpc::connect(&self.daemon.socket_path, &self.daemon.state.auth_token)
    }

    fn stop(self) {
        self.daemon.state.shutting_down.request();
        self.accept_loop.join().unwrap();
        self.daemon.shutdown(Duration::from_secs(5));
    }
}

/// A JSON-RPC client over the daemon's socket.
struct Rpc {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
    next: i64,
}

impl Rpc {
    fn connect(socket_path: &Path, token: &str) -> Self {
        let stream = UnixStream::connect(socket_path).expect("client connects");
        stream.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
        let mut rpc = Self { reader: BufReader::new(stream.try_clone().unwrap()), writer: stream, next: 0 };
        let version = bridge_protocol::PROTOCOL_VERSION;
        rpc.call("protocol/handshake", json!({
            "protocolVersion": { "major": version.major, "minor": version.minor },
            "client": { "name": "rules-e2e", "version": "0" },
            "authToken": token,
        }));
        rpc
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        self.next += 1;
        writeln!(self.writer, "{}", json!({ "jsonrpc": "2.0", "id": self.next, "method": method, "params": params })).unwrap();
        loop {
            let mut text = String::new();
            assert!(self.reader.read_line(&mut text).expect("a frame arrives") > 0, "the daemon closed the connection");
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["id"] == json!(self.next) {
                return if frame["error"].is_null() { Ok(frame["result"].clone()) } else { Err(frame["error"].clone()) };
            }
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        self.request(method, params).map_err(|error| format!("{method} failed: {error}")).unwrap()
    }

    fn create_chat(&mut self) -> String {
        let overrides = json!({ "target": { "kind": "direct" }, "model": { "harness": "claude", "model": "sonnet" } });
        let settings = self.call("sessions/resolve_chat_settings", json!({ "workspaceId": null, "overrides": overrides }));
        let params = json!({ "workspaceId": null, "overrides": overrides, "expectedRevision": settings["revision"], "title": null });
        self.call("sessions/create_configured_chat_session", params)["session"]["id"].as_str().unwrap().to_owned()
    }

    /// Send one message, and return what the model was handed for it.
    fn turn(&mut self, data_dir: &Path, chat: &str, text: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(60);
        // Claude's discovery may still be running on a fresh daemon.
        while let Err(error) = self.request("sessions/start_chat_session", json!({ "sessionId": chat })) {
            assert!(Instant::now() < deadline && error.to_string().contains("unavailable"), "start failed: {error}");
            std::thread::sleep(Duration::from_millis(200));
        }
        self.call("sessions/submit_input", json!({ "sessionId": chat, "text": text }));
        loop {
            let turns = std::fs::read_to_string(data_dir.join("prewarm-e2e/turns.jsonl")).unwrap_or_default();
            let mine = turns.lines().map(|line| serde_json::from_str::<Value>(line).unwrap()).find(|turn| turn["prompt"].as_str().unwrap().ends_with(text));
            if let Some(turn) = mine {
                return turn;
            }
            assert!(Instant::now() < deadline, "the model never got {text:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
