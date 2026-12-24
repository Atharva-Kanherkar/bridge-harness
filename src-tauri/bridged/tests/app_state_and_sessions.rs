//! `state/get_app_state`, `state/get_state`, `sessions/get_session`, and
//! `sessions/list_sessions` over the daemon Unix socket.

use bridged::{Daemon, DaemonConfig};
use serde_json::{json, Value};
use std::error::Error;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

fn seed(data_dir: &Path) -> TestResult {
    let db = bridge_core::store::open(&data_dir.join("bridge.db"))?;
    for kind in bridge_protocol::HIDDEN_SESSION_KINDS {
        let id = format!("hidden-{kind}");
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind)
             VALUES(?1,NULL,'claude','Background','ready','reported',?2)",
            rusqlite::params![id, kind],
        )?;
    }
    for (id, archived) in [
        ("wf-run-2", None),
        ("wf-run-3", None),
        ("wf-run-archived", Some("2026-11-01T00:00:00Z")),
    ] {
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,archived_at)
             VALUES(?1,NULL,'claude','Workflow','completed','reported','workflow',?2)",
            rusqlite::params![id, archived],
        )?;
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
        )?;
    }
    Ok(())
}

struct RunningDaemon {
    _dir: tempfile::TempDir,
    daemon: Arc<Daemon>,
    accept_loop: Option<JoinHandle<std::io::Result<()>>>,
}

impl RunningDaemon {
    fn start() -> TestResult<Self> {
        let dir = tempfile::tempdir()?;
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir)?;
        seed(&data_dir)?;
        let (daemon, listener) = Daemon::start(DaemonConfig {
            data_dir,
            socket_path: None,
            health_addr: None,
            browser_extension_path: dir.path().join("no-extension"),
            handshake_timeout: Duration::from_millis(400),
        })?;
        let daemon = Arc::new(daemon);
        let serve_daemon = daemon.clone();
        let accept_loop = std::thread::spawn(move || bridged::serve(&serve_daemon, listener));
        Ok(Self {
            _dir: dir,
            daemon,
            accept_loop: Some(accept_loop),
        })
    }

    fn connect(&self, minor: u32) -> TestResult<Client> {
        Client::connect(&self.daemon.socket_path, &self.daemon.state.auth_token, minor)
    }

    fn stop(mut self) -> TestResult {
        self.daemon
            .state
            .shutting_down
            .store(true, std::sync::atomic::Ordering::SeqCst);
        if let Some(handle) = self.accept_loop.take() {
            match handle.join() {
                Ok(result) => result?,
                Err(_) => return Err("accept loop thread panicked".into()),
            }
        }
        self.daemon.shutdown(Duration::from_secs(5));
        Ok(())
    }
}

struct Client {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
    next_id: i64,
}

impl Client {
    fn connect(socket_path: &Path, token: &str, minor: u32) -> TestResult<Self> {
        let stream = UnixStream::connect(socket_path)?;
        stream.set_read_timeout(Some(Duration::from_secs(30)))?;
        let mut client = Self {
            reader: BufReader::new(stream.try_clone()?),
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
        )?;
        assert!(handshake.get("result").is_some(), "handshake failed: {handshake}");
        Ok(client)
    }

    fn call(&mut self, method: &str, params: Option<Value>) -> TestResult<Value> {
        self.next_id += 1;
        let id = self.next_id;
        let payload = match params {
            Some(params) => json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
            None => json!({"jsonrpc": "2.0", "id": id, "method": method}),
        };
        let mut line = serde_json::to_vec(&payload)?;
        line.push(b'\n');
        self.writer.write_all(&line)?;
        self.writer.flush()?;
        loop {
            let mut frame = String::new();
            self.reader.read_line(&mut frame)?;
            assert!(!frame.is_empty(), "the daemon closed the connection");
            let frame: Value = serde_json::from_str(&frame)?;
            if frame.get("id") == Some(&json!(id)) {
                return Ok(frame);
            }
        }
    }
}

fn session_ids(reply: &Value) -> TestResult<Vec<String>> {
    assert!(reply.get("error").is_none(), "{reply}");
    let sessions = reply["result"]["sessions"]
        .as_array()
        .ok_or("sessions array missing")?;
    sessions
        .iter()
        .map(|session| {
            session["id"]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| "session id missing".into())
        })
        .collect()
}

/// The oldest client the daemon still pairs with.
fn oldest_minor() -> u32 {
    let now = bridge_protocol::PROTOCOL_VERSION;
    (0..=now.minor)
        .find(|minor| now.accepts(bridge_protocol::ProtocolVersion { minor: *minor, ..now }))
        .expect("the daemon pairs with its own version")
}

#[test]
fn app_state_omits_all_hidden_kinds_while_get_state_keeps_them() -> TestResult {
    let running = RunningDaemon::start()?;

    // The oldest client that pairs receives every session on state/get_state.
    let mut legacy = running.connect(oldest_minor())?;
    let legacy_ids = session_ids(&legacy.call("state/get_state", None)?)?;
    for kind in bridge_protocol::HIDDEN_SESSION_KINDS {
        assert!(
            legacy_ids.contains(&format!("hidden-{kind}")),
            "state/get_state dropped hidden kind {kind}: {legacy_ids:?}"
        );
    }
    assert!(legacy_ids.contains(&"chat-worker".into()));
    assert!(legacy_ids.contains(&"chat-subagent".into()));

    // A current client reads state/get_app_state without any hidden kinds, keeping
    // workers and harness subagents.
    let mut client = running.connect(bridge_protocol::PROTOCOL_VERSION.minor)?;
    let app_ids = session_ids(&client.call("state/get_app_state", None)?)?;
    assert_eq!(
        app_ids,
        vec![
            "chat-direct",
            "chat-orch",
            "chat-worker",
            "chat-subagent",
            "chat-imported",
        ]
    );

    drop(client);
    drop(legacy);
    running.stop()
}

#[test]
fn get_session_and_list_sessions_read_background_runs_on_demand() -> TestResult {
    let running = RunningDaemon::start()?;
    let mut client = running.connect(bridge_protocol::PROTOCOL_VERSION.minor)?;

    let fetched = client.call(
        "sessions/get_session",
        Some(json!({"sessionId": "hidden-workflow"})),
    )?;
    assert!(fetched.get("error").is_none(), "{fetched}");
    assert_eq!(fetched["result"]["session"]["id"], "hidden-workflow");
    assert_eq!(fetched["result"]["session"]["kind"], "workflow");

    let archived = client.call(
        "sessions/get_session",
        Some(json!({"sessionId": "wf-run-archived"})),
    )?;
    assert_eq!(archived["result"]["session"]["id"], "wf-run-archived");

    let missing = client.call(
        "sessions/get_session",
        Some(json!({"sessionId": "does-not-exist"})),
    )?;
    assert!(missing.get("error").is_none(), "{missing}");
    assert!(missing["result"]["session"].is_null());

    let bad = client.call(
        "sessions/get_session",
        Some(json!({"sessionId": "hidden-workflow", "extra": 1})),
    )?;
    assert!(bad.get("error").is_some(), "expected InvalidParams: {bad}");

    let page1 = client.call(
        "sessions/list_sessions",
        Some(json!({"kind": "workflow", "limit": 2})),
    )?;
    assert_eq!(page1["result"]["total"], 3);
    assert_eq!(session_ids(&page1)?, vec!["wf-run-3", "wf-run-2"]);
    let cursor = page1["result"]["nextCursor"]
        .as_str()
        .ok_or("page 1 nextCursor missing")?
        .to_owned();

    let page2 = client.call(
        "sessions/list_sessions",
        Some(json!({"kind": "workflow", "limit": 2, "cursor": cursor})),
    )?;
    assert_eq!(session_ids(&page2)?, vec!["hidden-workflow"]);
    assert!(page2["result"].get("nextCursor").is_none());

    let bad_cursor = client.call(
        "sessions/list_sessions",
        Some(json!({"kind": "workflow", "cursor": "bogus"})),
    )?;
    assert!(bad_cursor.get("error").is_some(), "{bad_cursor}");

    drop(client);
    running.stop()
}
