//! `state/get_app_state`, `state/get_state`, `sessions/get_session`, and
//! `sessions/list_sessions` over the daemon Unix socket.

use bridged::{Daemon, DaemonConfig};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

fn seed(data_dir: &Path) {
    let db = bridge_core::store::open(&data_dir.join("bridge.db")).unwrap();
    for kind in bridge_protocol::HIDDEN_SESSION_KINDS {
        let id = format!("hidden-{kind}");
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind)
             VALUES(?1,NULL,'claude','Background','ready','reported',?2)",
            rusqlite::params![id, kind],
        )
        .unwrap();
    }
    // Add two extra workflow runs plus an archived one to exercise pagination.
    for (id, archived) in [
        ("wf-run-2", None),
        ("wf-run-3", None),
        ("wf-run-archived", Some("2026-11-01T00:00:00Z")),
    ] {
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,archived_at)
             VALUES(?1,NULL,'claude','Workflow','completed','reported','workflow',?2)",
            rusqlite::params![id, archived],
        )
        .unwrap();
    }
    for (id, kind, parent, provider_id) in [
        ("chat-direct", "direct", None, None),
        ("chat-orch", "orchestrator", None, None),
        ("chat-worker", "worker", Some("chat-orch"), None),
        ("chat-subagent", "harness_subagent", Some("chat-orch"), Some("prov-sub-1")),
        ("chat-imported", "imported", None, None),
    ] {
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,parent_session_id,provider_session_id)
             VALUES(?1,NULL,'claude','Chat','ready','reported',?2,?3,?4)",
            rusqlite::params![id, kind, parent, provider_id],
        )
        .unwrap();
    }
}

struct Client {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
    next_id: i64,
}

impl Client {
    fn connect(socket_path: &Path, token: &str, minor: u32) -> Client {
        let stream = UnixStream::connect(socket_path).expect("client connects");
        stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        let mut client = Client {
            reader: BufReader::new(stream.try_clone().unwrap()),
            writer: stream,
            next_id: 0,
        };
        let handshake = client.call(
            "protocol/handshake",
            Some(json!({
                "protocolVersion": {
                    "major": bridge_protocol::PROTOCOL_VERSION.major,
                    "minor": minor,
                },
                "client": {"name": "app-state-test", "version": "0"},
                "authToken": token,
            })),
        );
        assert!(handshake.get("result").is_some(), "handshake failed: {handshake}");
        client
    }

    fn call(&mut self, method: &str, params: Option<Value>) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        let payload = match params {
            Some(params) => json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
            None => json!({"jsonrpc": "2.0", "id": id, "method": method}),
        };
        let mut line = serde_json::to_vec(&payload).unwrap();
        line.push(b'\n');
        self.writer.write_all(&line).unwrap();
        self.writer.flush().unwrap();
        loop {
            let mut frame = String::new();
            self.reader.read_line(&mut frame).expect("a frame arrives");
            assert!(!frame.is_empty(), "the daemon closed the connection");
            let frame: Value = serde_json::from_str(&frame).unwrap();
            if frame.get("id") == Some(&json!(id)) {
                return frame;
            }
        }
    }
}

fn session_ids(state_reply: &Value) -> Vec<String> {
    assert!(state_reply.get("error").is_none(), "{state_reply}");
    state_reply["result"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|session| session["id"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn app_state_omits_all_hidden_kinds_while_get_state_and_session_reads_keep_them() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    seed(&data_dir);

    let (daemon, listener) = Daemon::start(DaemonConfig {
        data_dir,
        socket_path: None,
        health_addr: None,
        browser_extension_path: dir.path().join("no-extension"),
        handshake_timeout: Duration::from_millis(400),
    })
    .unwrap();
    let daemon = std::sync::Arc::new(daemon);
    let serve_daemon = daemon.clone();
    let accept_loop = std::thread::spawn(move || {
        bridged::serve(&serve_daemon, listener).expect("accept loop serves");
    });

    // A 1.65 client still pairs and receives every session on state/get_state.
    let mut legacy = Client::connect(&daemon.socket_path, &daemon.state.auth_token, 65);
    let legacy_ids = session_ids(&legacy.call("state/get_state", None));
    for kind in bridge_protocol::HIDDEN_SESSION_KINDS {
        assert!(
            legacy_ids.contains(&format!("hidden-{kind}")),
            "state/get_state dropped hidden kind {kind}: {legacy_ids:?}"
        );
    }
    assert!(legacy_ids.contains(&"chat-worker".into()));
    assert!(legacy_ids.contains(&"chat-subagent".into()));

    // A 1.66 client reads state/get_app_state without any hidden kinds, keeping
    // workers and harness subagents.
    let mut client = Client::connect(
        &daemon.socket_path,
        &daemon.state.auth_token,
        bridge_protocol::PROTOCOL_VERSION.minor,
    );
    let app_ids = session_ids(&client.call("state/get_app_state", None));
    assert_eq!(
        app_ids,
        vec![
            "chat-direct",
            "chat-orch",
            "chat-worker",
            "chat-subagent",
            "chat-imported"
        ]
    );

    // sessions/get_session retrieves hidden and archived runs on demand.
    let fetched = client.call(
        "sessions/get_session",
        Some(json!({"sessionId": "hidden-workflow"})),
    );
    assert!(fetched.get("error").is_none(), "{fetched}");
    assert_eq!(fetched["result"]["session"]["id"], "hidden-workflow");
    assert_eq!(fetched["result"]["session"]["kind"], "workflow");

    let archived = client.call(
        "sessions/get_session",
        Some(json!({"sessionId": "wf-run-archived"})),
    );
    assert_eq!(archived["result"]["session"]["id"], "wf-run-archived");

    let missing = client.call(
        "sessions/get_session",
        Some(json!({"sessionId": "does-not-exist"})),
    );
    assert!(missing.get("error").is_none(), "{missing}");
    assert!(missing["result"]["session"].is_null());

    // Strict params reject unknown fields.
    let bad = client.call(
        "sessions/get_session",
        Some(json!({"sessionId": "hidden-workflow", "extra": 1})),
    );
    assert!(bad.get("error").is_some(), "expected InvalidParams: {bad}");

    // sessions/list_sessions pages one hidden kind newest-first.
    let page1 = client.call(
        "sessions/list_sessions",
        Some(json!({"kind": "workflow", "limit": 2})),
    );
    assert!(page1.get("error").is_none(), "{page1}");
    assert_eq!(page1["result"]["total"], 3);
    assert_eq!(
        page1["result"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["wf-run-3", "wf-run-2"]
    );
    let cursor = page1["result"]["nextCursor"].as_str().unwrap().to_owned();

    let page2 = client.call(
        "sessions/list_sessions",
        Some(json!({"kind": "workflow", "limit": 2, "cursor": cursor})),
    );
    assert!(page2.get("error").is_none(), "{page2}");
    assert_eq!(
        page2["result"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["hidden-workflow"]
    );
    assert!(page2["result"].get("nextCursor").is_none());

    // Corrupted cursor is refused rather than silently returning page 1.
    let bad_cursor = client.call(
        "sessions/list_sessions",
        Some(json!({"kind": "workflow", "cursor": "bogus"})),
    );
    assert!(bad_cursor.get("error").is_some(), "{bad_cursor}");

    drop(client);
    drop(legacy);
    daemon
        .state
        .shutting_down
        .store(true, std::sync::atomic::Ordering::SeqCst);
    accept_loop.join().unwrap();
    daemon.shutdown(Duration::from_secs(5));
}
