//! Lean create and start over the daemon socket (issue #1040).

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
                "client": {"name": "chat-session-test", "version": "0"},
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

/// The oldest client the daemon still pairs with.
fn oldest_minor() -> u32 {
    let now = bridge_protocol::PROTOCOL_VERSION;
    (0..=now.minor)
        .find(|minor| now.accepts(bridge_protocol::ProtocolVersion { minor: *minor, ..now }))
        .expect("the daemon pairs with its own version")
}

#[test]
fn legacy_create_and_start_still_return_aggregate_state() -> TestResult {
    let running = RunningDaemon::start()?;
    let mut client = running.connect(oldest_minor())?;
    let create = client.call(
        "sessions/create_configured_chat",
        Some(json!({
            "workspaceId": null,
            "overrides": {"target": {"kind": "direct"}},
            "expectedRevision": {"application": 0, "project": 0},
            "title": null,
        })),
    )?;
    assert!(create.get("error").is_none(), "{create}");
    assert!(create["result"]["state"].get("sessions").is_some());
    let session_id = create["result"]["sessionId"].as_str().unwrap();
    let start = client.call(
        "sessions/start_chat",
        Some(json!({"sessionId": session_id})),
    )?;
    assert!(start.get("error").is_none(), "{start}");
    assert!(start["result"].get("sessions").is_some());
    running.stop()
}

#[test]
fn lean_create_and_start_return_one_session_each() -> TestResult {
    let running = RunningDaemon::start()?;
    let mut client = running.connect(bridge_protocol::PROTOCOL_VERSION.minor)?;
    let create = client.call(
        "sessions/create_configured_chat_session",
        Some(json!({
            "workspaceId": null,
            "overrides": {"target": {"kind": "direct"}},
            "expectedRevision": {"application": 0, "project": 0},
            "title": null,
        })),
    )?;
    assert!(create.get("error").is_none(), "{create}");
    assert!(create["result"].get("state").is_none());
    let session_id = create["result"]["session"]["id"].as_str().unwrap();
    let encoded = serde_json::to_vec(&create["result"])?;
    assert!(
        encoded.len() < 10_000,
        "lean create result should stay small: {} bytes",
        encoded.len()
    );
    let start = client.call(
        "sessions/start_chat_session",
        Some(json!({"sessionId": session_id})),
    )?;
    assert!(start.get("error").is_none(), "{start}");
    assert!(start["result"].get("sessions").is_none());
    assert_eq!(start["result"]["session"]["id"], session_id);
    let start_bytes = serde_json::to_vec(&start["result"])?;
    assert!(start_bytes.len() < 10_000, "lean start: {} bytes", start_bytes.len());
    running.stop()
}

/// The send path is measured per call. The lean methods are what the app
/// calls now, so they leave the same `latency.rpc` rows the legacy ones do.
#[test]
fn lean_create_and_start_leave_send_path_latency_rows() -> TestResult {
    let running = RunningDaemon::start()?;
    let mut client = running.connect(bridge_protocol::PROTOCOL_VERSION.minor)?;
    let create = client.call(
        "sessions/create_configured_chat_session",
        Some(json!({
            "workspaceId": null,
            "overrides": {"target": {"kind": "direct"}},
            "expectedRevision": {"application": 0, "project": 0},
            "title": null,
        })),
    )?;
    let session_id = create["result"]["session"]["id"].as_str().ok_or("no session id")?;
    client.call("sessions/start_chat_session", Some(json!({"sessionId": session_id})))?;
    // A row is written after its response, before the next request is read.
    client.call("state/get_app_state", None)?;
    let methods: Vec<String> = {
        let db = running.daemon.core.db.lock().map_err(|_| "store lock poisoned")?;
        let mut rows = db.prepare(
            "SELECT json_extract(body,'$.method') FROM events WHERE kind='latency.rpc' ORDER BY id",
        )?;
        let found = rows.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
        found
    };
    assert_eq!(
        methods,
        ["sessions/create_configured_chat_session", "sessions/start_chat_session"]
    );
    running.stop()
}

/// The oldest client that pairs creates and starts a chat without prewarm:
/// the create needs no `reservedId`.
#[test]
fn the_oldest_client_creates_and_starts_a_chat_without_prewarm() -> TestResult {
    let running = RunningDaemon::start()?;
    let mut client = running.connect(oldest_minor())?;
    let create = client.call(
        "sessions/create_configured_chat_session",
        Some(json!({
            "workspaceId": null,
            "overrides": {"target": {"kind": "direct"}},
            "expectedRevision": {"application": 0, "project": 0},
            "title": null,
        })),
    )?;
    assert!(create.get("error").is_none(), "{create}");
    let session_id = create["result"]["session"]["id"].as_str().ok_or("no session id")?;
    let start = client.call("sessions/start_chat_session", Some(json!({"sessionId": session_id})))?;
    assert!(start.get("error").is_none(), "{start}");
    running.stop()
}

/// The prewarm methods validate their params against the contract, and a
/// cancel of an id the daemon never issued does nothing.
#[test]
fn prewarm_methods_validate_their_params() -> TestResult {
    let running = RunningDaemon::start()?;
    let mut client = running.connect(bridge_protocol::PROTOCOL_VERSION.minor)?;
    let invalid = |frame: &Value| frame["error"]["code"] == json!(-32602);
    let missing = client.call("sessions/prewarm_chat", Some(json!({})))?;
    assert!(invalid(&missing), "{missing}");
    let unknown = client.call(
        "sessions/prewarm_chat",
        Some(json!({
            "workspaceId": null,
            "overrides": {},
            "expectedRevision": {"application": 0, "project": 0},
            "title": null,
        })),
    )?;
    assert!(invalid(&unknown), "{unknown}");
    let snake = client.call("sessions/cancel_chat_prewarm", Some(json!({"reserved_id": "r"})))?;
    assert!(invalid(&snake), "{snake}");
    let cancel = client.call("sessions/cancel_chat_prewarm", Some(json!({"reservedId": "never-issued"})))?;
    assert_eq!(cancel["result"], json!({"cancelled": false}), "{cancel}");
    // A reserved id the daemon never issued is ignored by the create.
    let create = client.call(
        "sessions/create_configured_chat_session",
        Some(json!({
            "workspaceId": null,
            "overrides": {"target": {"kind": "direct"}},
            "expectedRevision": {"application": 0, "project": 0},
            "title": null,
            "reservedId": "00000000-0000-4000-8000-000000000001",
        })),
    )?;
    assert!(create.get("error").is_none(), "{create}");
    assert_ne!(create["result"]["session"]["id"], "00000000-0000-4000-8000-000000000001");
    running.stop()
}
