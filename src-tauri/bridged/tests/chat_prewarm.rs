//! The chat prewarm end to end, through the daemon
//! (`testing/perf-prewarm-claude-launch.md`: E2, P4, S3, U1, K3, O3, T5, T6).
//!
//! Only the model is fake. `BRIDGE_CLAUDE_SIDECAR` runs Bridge's real Claude
//! sidecar against `testing/fixtures/prewarm-e2e/fake-sdk.mjs`, through a
//! wrapper that records what each process was launched with
//! (`<data dir>/prewarm-e2e/<pid>.json`), and the fake SDK logs each turn's
//! pid, model and prompt in `turns.jsonl` beside them.

// A test harness: a failed unwrap or expect in a helper is the test failing.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod test_agents;

use bridged::{Daemon, DaemonConfig, TOKEN_FILE_NAME};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures")
}

/// Every test here runs with the fake model; set once, before any daemon
/// starts, because the environment is process-wide.
fn fake_model() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // The workflow suite's fake `claude` CLI answers discovery.
        let mut paths = vec![fixtures().join("workflow-e2e/bin")];
        paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
        std::env::set_var("PATH", std::env::join_paths(paths).unwrap());
        std::env::set_var("BRIDGE_CLAUDE_SIDECAR", fixtures().join("prewarm-e2e/sidecar.mjs"));
        test_agents::allow_only(&[fixtures().join("workflow-e2e/bin")]);
    });
}

/// Point OpenCode at a nonexistent executable so background discovery fails
/// at once instead of spawning a real OpenCode server.
fn seed_data_dir(data_dir: &Path) {
    let db = bridge_core::store::open(&data_dir.join("bridge.db")).unwrap();
    let mut opencode = bridge_core::agent_config::state(&db)
        .unwrap()
        .harnesses
        .into_iter()
        .find(|harness| harness.id == "opencode")
        .unwrap();
    opencode.advanced = json!({ "executablePath": data_dir.join("missing-opencode").to_string_lossy() });
    bridge_core::agent_config::save_harness(&db, opencode).unwrap();
}

struct RunningDaemon {
    _dir: tempfile::TempDir,
    data_dir: PathBuf,
    daemon: Arc<Daemon>,
    accept_loop: Option<std::thread::JoinHandle<()>>,
}

impl RunningDaemon {
    fn start() -> RunningDaemon {
        fake_model();
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        seed_data_dir(&data_dir);
        let (daemon, listener) = Daemon::start(DaemonConfig {
            data_dir: data_dir.clone(),
            socket_path: None,
            health_addr: None,
            browser_extension_path: dir.path().join("no-extension"),
            handshake_timeout: Duration::from_millis(400),
        })
        .expect("daemon starts");
        let daemon = Arc::new(daemon);
        let serve_daemon = daemon.clone();
        let accept_loop = std::thread::spawn(move || {
            bridged::serve(&serve_daemon, listener).expect("accept loop serves");
        });
        RunningDaemon { _dir: dir, data_dir, daemon, accept_loop: Some(accept_loop) }
    }

    fn rpc(&self) -> Rpc {
        Rpc::connect(&self.daemon.socket_path, &self.daemon.state.auth_token)
    }

    fn query<T>(&self, sql: &str, id: &str, read: impl Fn(&rusqlite::Row<'_>) -> rusqlite::Result<T>) -> Vec<T> {
        let db = self.daemon.core.db.lock().unwrap();
        let mut statement = db.prepare(sql).unwrap();
        let rows = statement.query_map([id], read).unwrap();
        rows.map(Result::unwrap).collect()
    }

    fn stop(mut self) {
        self.daemon.state.shutting_down.request();
        if let Some(handle) = self.accept_loop.take() {
            handle.join().unwrap();
        }
        self.daemon.shutdown(Duration::from_secs(5));
    }
}

/// A real `bridged` process. Dropping it sends SIGKILL, so a failing
/// assertion cannot leave it running.
struct DaemonProcess(std::process::Child);

impl DaemonProcess {
    fn spawn(data_dir: &Path, envs: &[(&str, &str)]) -> (DaemonProcess, Rpc) {
        fake_model();
        let child = Command::new(env!("CARGO_BIN_EXE_bridged"))
            .args(["--data-dir", data_dir.to_str().unwrap(), "--health-addr", "none"])
            .envs(envs.iter().copied())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let process = DaemonProcess(child);
        let socket_path = data_dir.join(bridged::SOCKET_FILE_NAME);
        let token_path = data_dir.join(TOKEN_FILE_NAME);
        let deadline = Instant::now() + Duration::from_secs(60);
        while !socket_path.exists() || !token_path.exists() {
            assert!(Instant::now() < deadline, "the daemon process never came up");
            std::thread::sleep(Duration::from_millis(50));
        }
        let token = std::fs::read_to_string(&token_path).unwrap().trim().to_owned();
        (process, Rpc::connect(&socket_path, &token))
    }

    fn kill(&mut self) {
        self.0.kill().unwrap();
        self.0.wait().unwrap();
    }
}

impl Drop for DaemonProcess {
    fn drop(&mut self) {
        if self.0.kill().is_ok() {
            self.0.wait().ok();
        }
    }
}

/// A JSON-RPC client over the daemon's socket.
struct Rpc {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
    next: i64,
}

impl Rpc {
    fn connect(socket_path: &Path, token: &str) -> Rpc {
        let stream = UnixStream::connect(socket_path).expect("client connects");
        stream.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
        let mut rpc = Rpc { reader: BufReader::new(stream.try_clone().unwrap()), writer: stream, next: 0 };
        let handshake = rpc.request(
            "protocol/handshake",
            json!({
                "protocolVersion": { "major": bridge_protocol::PROTOCOL_VERSION.major, "minor": bridge_protocol::PROTOCOL_VERSION.minor },
                "client": { "name": "prewarm-e2e", "version": "0" },
                "authToken": token,
            }),
        );
        assert!(handshake.is_ok(), "{handshake:?}");
        rpc
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        self.next += 1;
        let mut frame = json!({ "jsonrpc": "2.0", "id": self.next, "method": method });
        if !params.is_null() {
            frame["params"] = params;
        }
        let mut line = serde_json::to_vec(&frame).unwrap();
        line.push(b'\n');
        self.writer.write_all(&line).unwrap();
        loop {
            let mut text = String::new();
            self.reader.read_line(&mut text).expect("a frame arrives");
            assert!(!text.is_empty(), "the daemon closed the connection");
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame.get("id") != Some(&json!(self.next)) {
                continue;
            }
            return match frame.get("error") {
                Some(error) => Err(error.clone()),
                None => Ok(frame["result"].clone()),
            };
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        self.request(method, params).map_err(|error| format!("{method} failed: {error}")).unwrap()
    }

    /// A direct Claude chat's overrides on `model`.
    fn overrides(model: &str) -> Value {
        json!({ "target": { "kind": "direct" }, "model": { "harness": "claude", "model": model } })
    }

    fn revision(&mut self, model: &str) -> Value {
        self.call("sessions/resolve_chat_settings", json!({ "workspaceId": null, "overrides": Self::overrides(model) }))["revision"].clone()
    }

    /// Ask for a warm process, waiting out Claude's discovery: `None` when the
    /// daemon answers `skipped` for a reason other than availability.
    fn prewarm(&mut self, model: &str, reserved: Option<&str>) -> Value {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let revision = self.revision(model);
            let mut params = json!({ "workspaceId": null, "overrides": Self::overrides(model), "expectedRevision": revision });
            if let Some(id) = reserved {
                params["reservedId"] = json!(id);
            }
            let answer = self.call("sessions/prewarm_chat", params);
            if answer["reason"] != "unavailable" || Instant::now() >= deadline {
                return answer;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    /// Create a direct Claude chat on `model`, under `reserved` when given.
    fn create(&mut self, model: &str, reserved: Option<&str>) -> String {
        let revision = self.revision(model);
        let mut params = json!({ "workspaceId": null, "overrides": Self::overrides(model), "expectedRevision": revision, "title": null });
        if let Some(id) = reserved {
            params["reservedId"] = json!(id);
        }
        self.call("sessions/create_configured_chat_session", params)["session"]["id"].as_str().unwrap().to_owned()
    }

    /// Start the chat and send it one message.
    fn start_and_send(&mut self, id: &str, text: &str) {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let started = self.request("sessions/start_chat_session", json!({ "sessionId": id }));
            // Claude's discovery may still be running on a fresh daemon.
            let discovering =
                started.as_ref().is_err_and(|error| Instant::now() < deadline && error.to_string().contains("unavailable"));
            if !discovering {
                started.map_err(|error| format!("start failed: {error}")).unwrap();
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        self.call("sessions/submit_input", json!({ "sessionId": id, "text": text }));
    }
}

/// What one sidecar process was launched with.
#[derive(Debug, Clone)]
struct Record {
    pid: u32,
    config: Value,
    cwd: String,
    env: BTreeMap<String, String>,
}

fn records(data_dir: &Path) -> Vec<Record> {
    let Ok(entries) = std::fs::read_dir(data_dir.join("prewarm-e2e")) else { return Vec::new() };
    let mut records: Vec<Record> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().is_some_and(|extension| extension == "json"))
        .filter_map(|entry| serde_json::from_slice::<Value>(&std::fs::read(entry.path()).ok()?).ok())
        .map(|value| Record {
            pid: value["pid"].as_u64().unwrap() as u32,
            config: value["config"].clone(),
            cwd: value["cwd"].as_str().unwrap().to_owned(),
            env: serde_json::from_value(value["env"].clone()).unwrap(),
        })
        .collect();
    records.sort_by_key(|record| record.pid);
    records
}

/// `(pid, model, prompt)` of every turn the fake SDK ran.
fn turns(data_dir: &Path) -> Vec<(u32, String, String)> {
    std::fs::read_to_string(data_dir.join("prewarm-e2e/turns.jsonl"))
        .unwrap_or_default()
        .lines()
        .map(|line| {
            let turn: Value = serde_json::from_str(line).unwrap();
            (turn["pid"].as_u64().unwrap() as u32, turn["model"].as_str().unwrap().to_owned(), turn["prompt"].as_str().unwrap().to_owned())
        })
        .collect()
}

fn eventually<T>(what: &str, timeout: Duration, mut check: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(value) = check() {
            return value;
        }
        assert!(Instant::now() < deadline, "never: {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The record of the one sidecar started for `id`.
fn record_of(data_dir: &Path, id: &str) -> Record {
    eventually("the chat's sidecar recorded its launch", Duration::from_secs(30), || {
        records(data_dir).into_iter().find(|record| record.cwd.ends_with(id))
    })
}

fn alive(pid: u32) -> bool {
    Command::new("kill").args(["-0", &pid.to_string()]).status().is_ok_and(|status| status.success())
}

/// Wait until the chat's first turn completed and its harness timing, which
/// follows the result, is recorded.
fn turn_done(daemon: &RunningDaemon, id: &str) {
    eventually("the first turn completes", Duration::from_secs(30), || {
        let kinds = daemon.query("SELECT kind FROM session_entries WHERE session_id=?1", id, |row| row.get::<_, String>(0));
        let timed = daemon.query("SELECT COUNT(*) FROM events WHERE entity_id=?1 AND kind='latency.harness'", id, |row| row.get::<_, i64>(0));
        (kinds.iter().any(|kind| kind == "turn.completed") && timed == [1]).then_some(())
    });
}

fn launch_report(daemon: &RunningDaemon, id: &str) -> Value {
    let bodies = daemon.query("SELECT body FROM events WHERE entity_id=?1 AND kind='latency.launch'", id, |row| row.get::<_, String>(0));
    serde_json::from_str::<Value>(&bodies[0]).unwrap()["prewarm"].clone()
}

/// A record with the chat's id and its data dir written as placeholders and
/// the provider's random session id removed, so two chats' launches compare.
fn normalized(record: &Record, id: &str, data_dir: &Path) -> (String, String) {
    let mut config = record.config.clone();
    config.as_object_mut().unwrap().remove("sessionId");
    let dir = data_dir.to_string_lossy().into_owned();
    let text = |value: String| value.replace(id, "<id>").replace(&dir, "<data>");
    (text(config.to_string()), text(record.cwd.clone()))
}

/// E2, P4 and U1: an adopted launch spawned exactly what a cold launch of the
/// same settings spawns, its boot frames left no trace, and only its turn was
/// billed.
#[test]
fn an_adopted_launch_spawns_what_a_cold_one_spawns() {
    let daemon = RunningDaemon::start();
    let mut rpc = daemon.rpc();

    // A cold chat, as today.
    let cold = rpc.create("sonnet", None);
    rpc.start_and_send(&cold, "hello");
    turn_done(&daemon, &cold);
    let cold_record = record_of(&daemon.data_dir, &cold);
    assert!(launch_report(&daemon, &cold).is_null(), "a chat with no warm process reports none");

    // A warm one: the process starts before the chat exists.
    let answer = rpc.prewarm("sonnet", None);
    assert_eq!(answer["outcome"], "warming", "{answer}");
    let reserved = answer["reservedId"].as_str().unwrap().to_owned();
    let warm_record = record_of(&daemon.data_dir, &reserved);
    assert!(daemon.query("SELECT id FROM sessions WHERE id=?1", &reserved, |row| row.get::<_, String>(0)).is_empty(), "no row before Send");
    // Its boot hook frames have arrived and been dropped.
    eventually("the warm boot is drained", Duration::from_secs(10), || {
        (daemon.daemon.core.chat_prewarm.dropped_kinds().get("system/hook_response").copied() == Some(1)).then_some(())
    });

    let warm = rpc.create("sonnet", Some(&reserved));
    assert_eq!(warm, reserved);
    rpc.start_and_send(&warm, "hello");
    turn_done(&daemon, &warm);
    let report = launch_report(&daemon, &warm);
    assert_eq!(report["outcome"], "adopted", "{report}");
    assert!(report["droppedFrames"].as_u64().unwrap() >= 2, "{report}");

    // E2: one process per chat, and the adopted one ran the turn.
    let all = records(&daemon.data_dir);
    assert_eq!(all.len(), 2, "{all:?}");
    let turns = turns(&daemon.data_dir);
    // The prompt carries Bridge's own framing around the person's words.
    assert_eq!(
        turns.iter().map(|(pid, _, text)| (*pid, text.contains("hello"))).collect::<Vec<_>>(),
        [(cold_record.pid, true), (warm_record.pid, true)]
    );
    assert_eq!(normalized(&warm_record, &warm, &daemon.data_dir), normalized(&cold_record, &cold, &daemon.data_dir));
    // `PWD` is the cwd, compared above with the chat id written out.
    let differing: Vec<&String> = cold_record
        .env
        .keys()
        .chain(warm_record.env.keys())
        .filter(|name| *name != "PWD" && cold_record.env.get(*name) != warm_record.env.get(*name))
        .collect();
    assert!(differing.is_empty(), "the environments differ in {differing:?}");

    // P4: the boot left nothing; both chats' forests and events read alike.
    // The person's message and the timings are written by the thread that sends
    // the turn, everything else by the one that reads the agent. Only their
    // number is fixed, not where they land between the agent's own rows.
    let kinds = |sql: &str, id: &str| {
        let kinds = daemon.query(sql, id, |row| row.get::<_, String>(0));
        let (mut sender, agent): (Vec<String>, Vec<String>) =
            kinds.into_iter().partition(|kind| kind == "user.message" || kind.starts_with("latency."));
        sender.sort();
        (agent, sender)
    };
    for sql in [
        "SELECT kind FROM session_entries WHERE session_id=?1 ORDER BY sequence",
        "SELECT kind FROM events WHERE entity_id=?1 ORDER BY id",
    ] {
        assert_eq!(kinds(sql, &warm), kinds(sql, &cold));
    }
    let hooks = daemon.query("SELECT COUNT(*) FROM session_entries WHERE session_id=?1 AND payload LIKE '%SessionStart%'", &warm, |row| row.get::<_, i64>(0));
    assert_eq!(hooks, [0]);

    // U1: one usage row per turn, none from a warm process.
    let usage = |id: &str| daemon.query("SELECT COUNT(*) FROM usage_ledger WHERE session_id=?1", id, |row| row.get::<_, i64>(0))[0];
    assert_eq!((usage(&cold), usage(&warm)), (1, 1));
    let stray = daemon.query("SELECT COUNT(*) FROM usage_ledger WHERE session_id NOT IN (SELECT id FROM sessions) AND ?1=?1", "", |row| row.get::<_, i64>(0));
    assert_eq!(stray, [0]);
    daemon.stop();
}

/// S3: a setting changed between warm-up and Send is never sent with the old
/// value: the first turn runs on a process launched with the new one.
#[test]
fn a_setting_changed_before_send_runs_on_the_new_one() {
    let daemon = RunningDaemon::start();
    let mut rpc = daemon.rpc();
    let answer = rpc.prewarm("sonnet", None);
    assert_eq!(answer["outcome"], "warming", "{answer}");
    let reserved = answer["reservedId"].as_str().unwrap().to_owned();
    let warm_pid = record_of(&daemon.data_dir, &reserved).pid;

    let id = rpc.create("haiku", Some(&reserved));
    assert_eq!(id, reserved);
    rpc.start_and_send(&id, "on haiku");
    turn_done(&daemon, &id);
    let report = launch_report(&daemon, &id);
    assert_eq!(report["outcome"], "mismatch", "{report}");
    assert!(report["mismatch"].as_array().unwrap().iter().any(|name| name == "model"), "{report}");

    let turns = turns(&daemon.data_dir);
    assert_eq!(turns.len(), 1, "{turns:?}");
    let (pid, model, text) = &turns[0];
    assert_ne!(*pid, warm_pid, "the turn did not go to the process warmed on the old model");
    assert_eq!(model, "haiku");
    assert!(text.contains("on haiku"), "{text}");
    eventually("the old warm process is stopped", Duration::from_secs(10), || (!alive(warm_pid)).then_some(()));
    daemon.stop();
}

/// T5: the connection that asked owns the warm process. Another connection
/// closing leaves it; its own closing stops it.
#[test]
fn the_owning_connection_closing_stops_the_warm_process() {
    let daemon = RunningDaemon::start();
    let mut owner = daemon.rpc();
    let answer = owner.prewarm("sonnet", None);
    assert_eq!(answer["outcome"], "warming", "{answer}");
    let reserved = answer["reservedId"].as_str().unwrap().to_owned();
    let pid = record_of(&daemon.data_dir, &reserved).pid;

    let other = daemon.rpc();
    drop(other);
    std::thread::sleep(Duration::from_millis(500));
    assert!(alive(pid), "another connection's close left it");
    assert_eq!(daemon.daemon.core.chat_prewarm.warm_id().as_deref(), Some(reserved.as_str()));

    drop(owner);
    eventually("the owner's close stops the warm process", Duration::from_secs(10), || (!alive(pid)).then_some(()));
    assert_eq!(daemon.daemon.core.chat_prewarm.warm_id(), None);
    daemon.stop();
}

/// T6: daemon shutdown stops the warm process.
#[test]
fn daemon_shutdown_stops_the_warm_process() {
    let daemon = RunningDaemon::start();
    let mut rpc = daemon.rpc();
    let answer = rpc.prewarm("sonnet", None);
    assert_eq!(answer["outcome"], "warming", "{answer}");
    let pid = record_of(&daemon.data_dir, answer["reservedId"].as_str().unwrap()).pid;
    assert!(alive(pid));
    let data_dir = daemon.data_dir.clone();
    drop(rpc);
    daemon.stop();
    eventually("shutdown stops the warm process", Duration::from_secs(10), || (!alive(pid)).then_some(()));
    assert!(std::fs::read_dir(data_dir.join("process-ledger")).map(|entries| entries.count()).unwrap_or(0) == 0, "no ledger file is left");
}

/// K3: with `BRIDGE_PREWARM=off`, prewarm calls start nothing and the first
/// send is a cold launch.
#[test]
fn the_kill_switch_starts_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    seed_data_dir(&data_dir);
    let (_daemon, mut rpc) = DaemonProcess::spawn(&data_dir, &[("BRIDGE_PREWARM", "off")]);
    for _ in 0..3 {
        let answer = rpc.prewarm("sonnet", None);
        assert_eq!(answer, json!({ "outcome": "skipped", "reason": "disabled" }));
    }
    std::thread::sleep(Duration::from_millis(500));
    assert!(records(&data_dir).is_empty(), "no sidecar started");
    let id = rpc.create("sonnet", None);
    rpc.start_and_send(&id, "cold");
    eventually("the cold turn ran", Duration::from_secs(30), || (turns(&data_dir).len() == 1).then_some(()));
    assert_eq!(records(&data_dir).len(), 1, "one process: the chat's own");
}

/// O3: a warm process outlives a SIGKILLed daemon; the next daemon on the
/// directory kills it and says so once.
#[test]
fn a_warm_process_orphaned_by_a_killed_daemon_is_reaped_at_the_next_boot() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    seed_data_dir(&data_dir);
    // The fake boot outlives its stdin, as one stuck in a slow SessionStart
    // hook would; a real sidecar whose boot is done exits on stdin's EOF.
    // The parent-death watchdog is off: it ends the orphan within about 2
    // seconds, before a slow machine's next boot can, and a boot that finds
    // nothing alive rightly records no kill.
    let (mut daemon, mut rpc) =
        DaemonProcess::spawn(&data_dir, &[("PREWARM_E2E_HOLD", "1"), (bridge_core::adapters::PARENT_WATCHDOG_DISABLE_ENV, "1")]);
    let answer = rpc.prewarm("sonnet", None);
    assert_eq!(answer["outcome"], "warming", "{answer}");
    let pid = record_of(&data_dir, answer["reservedId"].as_str().unwrap()).pid;
    // The launch record is written before the sidecar loads the SDK; a kill
    // before the fake SDK holds would end the boot on stdin's EOF.
    let holding = data_dir.join("prewarm-e2e").join(format!("{pid}.holding"));
    eventually("the warm boot holds", Duration::from_secs(30), || holding.exists().then_some(()));
    daemon.kill();
    drop(rpc);
    std::thread::sleep(Duration::from_millis(300));
    assert!(alive(pid), "the warm process outlived the SIGKILLed daemon");
    // The dead daemon's socket and token are stale; the next one writes its own.
    drop(std::fs::remove_file(data_dir.join(bridged::SOCKET_FILE_NAME)));
    drop(std::fs::remove_file(data_dir.join(TOKEN_FILE_NAME)));

    let (_next, _rpc) = DaemonProcess::spawn(&data_dir, &[]);
    eventually("the next boot kills the orphan", Duration::from_secs(30), || (!alive(pid)).then_some(()));
    // The kill lands before its event is written: wait for the row.
    let killed = || -> Vec<String> {
        let db = rusqlite::Connection::open(data_dir.join("bridge.db")).unwrap();
        let mut statement = db.prepare("SELECT entity_id FROM events WHERE kind='process.orphan_killed'").unwrap();
        let rows = statement.query_map([], |row| row.get::<_, String>(0)).unwrap();
        rows.map(Result::unwrap).collect()
    };
    eventually("the boot records the orphan it killed", Duration::from_secs(30), || (!killed().is_empty()).then_some(()));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(killed(), ["process:claude.prewarm"], "said once");
}
