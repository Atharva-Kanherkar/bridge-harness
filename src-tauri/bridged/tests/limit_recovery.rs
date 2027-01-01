//! Usage-limit recovery end to end, through the daemon: the journeys of
//! `testing/feat-limit-auto-resume.md`.
//!
//! Only the model is fake. `BRIDGE_CLAUDE_SIDECAR` runs Bridge's real Claude
//! sidecar against `testing/fixtures/limit-recovery-e2e/fake-sdk.mjs`, which
//! fails a turn with Claude's recorded limit banner when the message says
//! `E2E:limit`, and logs every turn's model and prompt. The daemon's own
//! recovery loop does the acting; the test only moves a row's due time into
//! the past to stand in for hours passing.

// A test harness: a failed unwrap or expect in a helper is the test failing,
// which is the behavior wanted. Clippy's in-tests allowances cover `#[test]`
// fns but not this file's helpers.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod test_agents;

use bridged::{Daemon, DaemonConfig};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};

const RESUME_PROMPT: &str = bridge_core::limit_recovery::CONTINUE_PROMPT;
const BACKUP_PROMPT: &str = bridge_core::limit_recovery::CONTINUE_ON_BACKUP_PROMPT;
const FAILOVER_PROMPT: &str = bridge_core::limit_recovery::CONTINUE_ON_FAILOVER_PROMPT;
const BANNER: &str = "You've hit your session limit · resets 7:50pm (Asia/Tokyo)";

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures")
}

fn fake_model() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // The workflow fixture's fake `claude` CLI answers discovery.
        let mut paths = vec![fixtures().join("workflow-e2e/bin")];
        paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
        std::env::set_var("PATH", std::env::join_paths(paths).unwrap());
        std::env::set_var("BRIDGE_CLAUDE_SIDECAR", fixtures().join("limit-recovery-e2e/sidecar.mjs"));
        test_agents::allow_only(&[fixtures().join("workflow-e2e/bin")]);
        std::env::set_var("BRIDGE_LIMIT_RECOVERY_TICK_MS", "150");
        std::env::set_var("BRIDGE_LIMIT_RECOVERY_NO_CAFFEINATE", "1");
    });
}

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
    daemon: Arc<Daemon>,
    accept_loop: Option<std::thread::JoinHandle<()>>,
}

impl RunningDaemon {
    fn start(data_dir: &Path) -> RunningDaemon {
        let (daemon, listener) = Daemon::start(DaemonConfig {
            data_dir: data_dir.to_path_buf(),
            socket_path: None,
            health_addr: None,
            browser_extension_path: data_dir.join("no-extension"),
            handshake_timeout: Duration::from_millis(400),
        })
        .expect("daemon starts");
        let daemon = Arc::new(daemon);
        let serve_daemon = daemon.clone();
        let accept_loop = std::thread::spawn(move || {
            bridged::serve(&serve_daemon, listener).expect("accept loop serves");
        });
        RunningDaemon { daemon, accept_loop: Some(accept_loop) }
    }

    fn rpc(&self) -> Rpc {
        Rpc::connect(&self.daemon.socket_path, &self.daemon.state.auth_token)
    }

    fn stop(mut self) {
        self.daemon.state.shutting_down.request();
        if let Some(handle) = self.accept_loop.take() {
            handle.join().unwrap();
        }
        self.daemon.shutdown(Duration::from_secs(5));
    }
}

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
        let handshake = rpc.request("protocol/handshake", json!({
            "protocolVersion": { "major": bridge_protocol::PROTOCOL_VERSION.major, "minor": bridge_protocol::PROTOCOL_VERSION.minor },
            "client": { "name": "limit-recovery-e2e", "version": "0" },
            "authToken": token,
        }));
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
        self.request(method, params).unwrap_or_else(|error| panic!("{method} failed: {error}"))
    }

    fn recovery(&mut self, session_id: &str) -> Value {
        self.call("sessions/limit_recovery_status", json!({ "sessionId": session_id }))["recovery"].clone()
    }

    fn wait_recovery(&mut self, session_id: &str, what: &str, until: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(90);
        loop {
            let recovery = self.recovery(session_id);
            if until(&recovery) {
                return recovery;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {what}: {recovery}");
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Two distinct Claude models from the catalog the daemon advertises.
fn claude_models(rpc: &mut Rpc) -> (String, String) {
    let options = rpc.call("workflows/workflow_options", Value::Null);
    let claude = options["harnesses"].as_array().unwrap().iter().find(|harness| harness["id"] == json!("claude")).unwrap().clone();
    let models: Vec<String> = claude["models"].as_array().unwrap().iter().map(|model| model["id"].as_str().unwrap().to_owned()).collect();
    assert!(models.len() >= 2, "the catalog lists two Claude models: {models:?}");
    (models[0].clone(), models[1].clone())
}

fn supported_efforts(daemon: &Daemon, model: &str) -> Vec<String> {
    daemon.core.adapter_registry.descriptors().into_iter()
        .find(|adapter| adapter.id == "claude").unwrap()
        .models.into_iter().find(|option| option.id == model).unwrap()
        .supported_effort_levels
}

/// The chat this journey made, by the id its creation returns: never the
/// first new id in a session list, which another session could win.
fn create_chat(rpc: &mut Rpc, model: &str) -> String {
    let created = rpc.call("sessions/create_chat_id", json!({ "harness": "claude", "model": model }));
    created["sessionId"].as_str().expect("a new chat").to_owned()
}

fn send(rpc: &mut Rpc, session_id: &str, text: &str) {
    rpc.call("sessions/submit_input", json!({ "sessionId": session_id, "text": text }));
}

fn turn_log(daemon: &Daemon, session_id: &str) -> Vec<(String, String)> {
    let cwd: String = daemon.core.db.lock().unwrap().query_row("SELECT cwd FROM sessions WHERE id=?1", [session_id], |row| row.get(0)).unwrap();
    std::fs::read_to_string(Path::new(&cwd).join("limit-e2e.log"))
        .unwrap_or_default()
        .lines()
        .filter_map(|line| line.split_once('\t').map(|(model, prompt)| (model.to_owned(), prompt.to_owned())))
        .collect()
}

fn wait_log(daemon: &Daemon, session_id: &str, what: &str, until: impl Fn(&[(String, String)]) -> bool) -> Vec<(String, String)> {
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        let log = turn_log(daemon, session_id);
        if until(&log) {
            return log;
        }
        if Instant::now() >= deadline {
            // Say why: the recovery row and whether the chat looks busy.
            let db = daemon.core.db.lock().unwrap();
            let recovery: Option<String> = db.query_row(
                "SELECT state || ' | ' || COALESCE(outcome,'') || ' | due ' || due_at FROM limit_recoveries WHERE session_id=?1",
                [session_id], |row| row.get(0),
            ).ok();
            let chat: Option<String> = db.query_row(
                "SELECT COALESCE(status,'') || ' | turn ' || COALESCE(active_turn_id,'none') FROM sessions WHERE id=?1",
                [session_id], |row| row.get(0),
            ).ok();
            panic!("timed out waiting for {what}: {log:?}; recovery: {recovery:?}; chat: {chat:?}");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn session_model(daemon: &Daemon, session_id: &str) -> (String, Option<String>, Option<String>) {
    daemon.core.db.lock().unwrap().query_row("SELECT harness,model,effort FROM sessions WHERE id=?1", [session_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap()
}

/// Hours pass: the pending row is due now. The daemon's loop does the rest.
fn fast_forward(daemon: &Daemon, session_id: &str) {
    daemon.core.db.lock().unwrap().execute(
        "UPDATE limit_recoveries SET due_at=?2 WHERE session_id=?1 AND state='pending'",
        rusqlite::params![session_id, (Utc::now() - chrono::Duration::seconds(1)).to_rfc3339()],
    ).unwrap();
}

#[test]
fn j1_resume_waits_for_the_stated_reset_then_continues_on_the_same_model() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let (model, _) = claude_models(&mut rpc);

    let saved = rpc.call("config/save_limit_recovery_settings", json!({ "settings": { "mode": "resume" } }));
    assert_eq!(saved["mode"], json!("resume"));
    let session = create_chat(&mut rpc, &model);
    let observed_at = Utc::now();
    send(&mut rpc, &session, "Refactor the parser. E2E:limit");

    // The limit is read from Claude's own banner, reset in Asia/Tokyo.
    let pending = rpc.wait_recovery(&session, "a pending recovery", |recovery| recovery["state"] == json!("pending"));
    let expected = bridge_core::provider_limit::detect_at(BANNER, observed_at).unwrap().reset_at.unwrap();
    let reset: DateTime<Utc> = pending["resetAt"].as_str().unwrap().parse().unwrap();
    assert!((reset - expected).num_seconds().abs() <= 60, "{reset} vs {expected}");
    let due: DateTime<Utc> = pending["dueAt"].as_str().unwrap().parse().unwrap();
    assert_eq!(due - reset, bridge_core::limit_recovery::RESET_GRACE);
    assert_eq!(pending["switchesModel"], json!(false));
    assert_eq!(pending["target"]["model"], json!(model));

    // Before the reset, nothing is sent.
    std::thread::sleep(Duration::from_millis(800));
    assert_eq!(turn_log(&running.daemon, &session).len(), 1, "only the person's turn ran");

    fast_forward(&running.daemon, &session);
    let log = wait_log(&running.daemon, &session, "the continue turn", |log| log.len() >= 2);
    assert_eq!(log[1].0, model, "{log:?}");
    assert!(log[1].1.ends_with(RESUME_PROMPT), "{log:?}");
    let done = rpc.wait_recovery(&session, "the row to finish", |recovery| recovery["state"] == json!("done"));
    assert_eq!(done["outcome"], json!("continued after the reset"));
    assert_eq!(session_model(&running.daemon, &session).1.as_deref(), Some(model.as_str()));

    // Exactly once.
    std::thread::sleep(Duration::from_millis(800));
    assert_eq!(turn_log(&running.daemon, &session).len(), 2);
    running.stop();
}

#[test]
fn j2_backup_switches_model_and_effort_now_and_continues() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let (primary, backup) = claude_models(&mut rpc);

    let refused = rpc.request("config/save_limit_recovery_settings", json!({ "settings": { "mode": "backup" } }));
    assert!(refused.is_err(), "backup mode needs a backup");
    let refused = rpc.request("config/save_limit_recovery_settings", json!({ "settings": { "mode": "backup", "backup": { "harness": "claude", "model": "not-a-model" } } }));
    assert!(refused.is_err(), "a backup model must be one the harness lists");
    // Prefer a backup that takes an effort, so the switch carries one.
    let models: Vec<String> = running.daemon.core.adapter_registry.descriptors().into_iter()
        .find(|adapter| adapter.id == "claude").unwrap().models.into_iter().map(|option| option.id).collect();
    let backup = models.iter().find(|model| **model != primary && !supported_efforts(&running.daemon, model).is_empty()).cloned().unwrap_or(backup);
    let efforts = supported_efforts(&running.daemon, &backup);
    let effort = efforts.last().cloned();
    let unsupported = ["low", "medium", "high", "xhigh"].into_iter().find(|level| !efforts.iter().any(|supported| supported == level));
    if let Some(level) = unsupported {
        let refused = rpc.request("config/save_limit_recovery_settings", json!({ "settings": { "mode": "backup", "backup": { "harness": "claude", "model": backup, "effort": level } } }));
        assert!(refused.is_err(), "an effort the backup model does not support is refused at save");
    }
    rpc.call("config/save_limit_recovery_settings", json!({ "settings": { "mode": "backup", "backup": { "harness": "claude", "model": backup, "effort": effort } } }));

    let session = create_chat(&mut rpc, &primary);
    send(&mut rpc, &session, "Write the migration. E2E:limit");

    let done = rpc.wait_recovery(&session, "the row to finish", |recovery| {
        !recovery.is_null() && recovery["state"] != json!("pending") && recovery["state"] != json!("acting")
    });
    assert_eq!(done["state"], json!("done"), "{done}");
    let log = wait_log(&running.daemon, &session, "the turn on the backup", |log| log.len() >= 2);
    assert_eq!(log[0].0, primary);
    assert_eq!(log[1].0, backup, "{log:?}");
    assert!(log[1].1.ends_with(BACKUP_PROMPT), "{log:?}");
    assert_eq!(done["switchesModel"], json!(true));
    let (harness, model, effort_now) = session_model(&running.daemon, &session);
    assert_eq!((harness.as_str(), model.as_deref()), ("claude", Some(backup.as_str())));
    assert_eq!(effort_now, effort);

    // The backup runs out too: it waits for its own reset, on the backup.
    send(&mut rpc, &session, "Keep going. E2E:limit");
    let pending = rpc.wait_recovery(&session, "a resume on the backup", |recovery| recovery["state"] == json!("pending"));
    assert_eq!(pending["switchesModel"], json!(false));
    assert_eq!(pending["target"]["model"], json!(backup));
    assert_eq!(pending["attempts"], json!(1), "a person's own message starts a new count");
    running.stop();
}

#[test]
fn j3_a_person_writing_first_cancels_and_resume_now_acts_at_once() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let (model, _) = claude_models(&mut rpc);
    rpc.call("config/save_limit_recovery_settings", json!({ "settings": { "mode": "resume" } }));

    // Cancelled by the person's own message.
    let session = create_chat(&mut rpc, &model);
    send(&mut rpc, &session, "First try. E2E:limit");
    rpc.wait_recovery(&session, "a pending recovery", |recovery| recovery["state"] == json!("pending"));
    send(&mut rpc, &session, "Never mind, do this instead.");
    let cancelled = rpc.wait_recovery(&session, "the cancel", |recovery| recovery["state"] == json!("cancelled"));
    assert_eq!(cancelled["outcome"], json!("you sent a message"));
    fast_forward(&running.daemon, &session);
    std::thread::sleep(Duration::from_millis(800));
    let log = turn_log(&running.daemon, &session);
    assert!(log.iter().all(|(_, prompt)| !prompt.ends_with(RESUME_PROMPT)), "{log:?}");

    // Cancelled from the banner.
    let other = create_chat(&mut rpc, &model);
    send(&mut rpc, &other, "Second. E2E:limit");
    rpc.wait_recovery(&other, "a pending recovery", |recovery| recovery["state"] == json!("pending"));
    let cancelled = rpc.call("sessions/cancel_limit_recovery", json!({ "sessionId": other }));
    assert_eq!(cancelled["recovery"]["state"], json!("cancelled"));

    // "Resume now" from the banner, without waiting for the reset.
    let third = create_chat(&mut rpc, &model);
    send(&mut rpc, &third, "Third. E2E:limit");
    rpc.wait_recovery(&third, "a pending recovery", |recovery| recovery["state"] == json!("pending"));
    let resumed = rpc.call("sessions/resume_limit_recovery", json!({ "sessionId": third }));
    assert_eq!(resumed["recovery"]["state"], json!("done"));
    let log = wait_log(&running.daemon, &third, "the continue turn", |log| log.len() >= 2);
    assert!(log[1].1.ends_with(RESUME_PROMPT), "{log:?}");
    assert!(rpc.request("sessions/resume_limit_recovery", json!({ "sessionId": third })).is_err(), "nothing left to resume");
    running.stop();
}

#[test]
fn j4_off_by_default_changes_nothing() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let (model, _) = claude_models(&mut rpc);
    assert_eq!(rpc.call("config/get_limit_recovery_settings", Value::Null)["mode"], json!("off"));
    let session = create_chat(&mut rpc, &model);
    send(&mut rpc, &session, "E2E:limit");
    wait_log(&running.daemon, &session, "the limited turn", |log| !log.is_empty());
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(rpc.recovery(&session), Value::Null);
    // Name the turns on failure: a second line is a prompt Bridge sent on its
    // own, and which prompt it was is the only clue to who sent it.
    let log = turn_log(&running.daemon, &session);
    assert_eq!(log.len(), 1, "with recovery off nothing follows the limited turn: {log:?}");
    running.stop();
}

#[test]
fn j5_a_pending_recovery_survives_a_restart_and_fires_after_it() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let (model, _) = claude_models(&mut rpc);
    rpc.call("config/save_limit_recovery_settings", json!({ "settings": { "mode": "resume" } }));
    let session = create_chat(&mut rpc, &model);
    send(&mut rpc, &session, "Long task. E2E:limit");
    rpc.wait_recovery(&session, "a pending recovery", |recovery| recovery["state"] == json!("pending"));
    drop(rpc);
    running.stop();

    // Bridge quit and came back before the reset.
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    assert_eq!(rpc.recovery(&session)["state"], json!("pending"));
    fast_forward(&running.daemon, &session);
    let log = wait_log(&running.daemon, &session, "the continue turn after restart", |log| log.len() >= 2);
    assert!(log[1].1.ends_with(RESUME_PROMPT), "{log:?}");
    rpc.wait_recovery(&session, "the row to finish", |recovery| recovery["state"] == json!("done"));
    running.stop();
}

/// Configure harness enablement and optional fake Grok CLI for failover journeys.
fn configure_failover_harnesses(data_dir: &Path, enable_grok: bool) {
    let db = bridge_core::store::open(&data_dir.join("bridge.db")).unwrap();
    let harnesses = bridge_core::agent_config::state(&db).unwrap().harnesses;
    let fake_grok = fixtures().join("grok-fake-cli.sh");
    for mut harness in harnesses {
        match harness.id.as_str() {
            "claude" => harness.enabled = true,
            "grok" if enable_grok => {
                harness.enabled = true;
                harness.advanced = json!({ "executablePath": fake_grok.to_string_lossy() });
            }
            _ => {
                harness.enabled = false;
                harness.advanced = json!({ "executablePath": data_dir.join(format!("missing-{}", harness.id)).to_string_lossy() });
            }
        }
        bridge_core::agent_config::save_harness(&db, harness).unwrap();
    }
}

fn install_fake_grok_wrapper(dir: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let trace_path = dir.join("grok-failover-trace.log");
    let fake_grok_bin = dir.join("grok-fake-wrapper.sh");
    std::fs::write(
        &fake_grok_bin,
        format!(
            "#!/bin/sh\nBRIDGE_GROK_FAKE_MODE=protocol BRIDGE_GROK_FAKE_TRACE='{}' exec /bin/sh '{}' \"$@\"\n",
            trace_path.display(),
            fixtures().join("grok-fake-cli.sh").display()
        ),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_grok_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    (fake_grok_bin, trace_path)
}

fn wait_for_grok_available(running: &RunningDaemon) {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let grok_ready = running
            .daemon
            .core
            .adapter_registry
            .descriptors()
            .into_iter()
            .any(|adapter| adapter.id == "grok" && adapter.available);
        if grok_ready {
            return;
        }
        assert!(Instant::now() < deadline, "timed out waiting for fake grok adapter to become available");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn wait_for_trace_prompt(trace_path: &Path) -> String {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let text = std::fs::read_to_string(trace_path).unwrap_or_default();
        if text.contains("session/prompt") {
            return text;
        }
        assert!(Instant::now() < deadline, "timed out waiting for Grok prompt: {text}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn session_cwd(running: &RunningDaemon, session: &str) -> String {
    running
        .daemon
        .core
        .db
        .lock()
        .unwrap()
        .query_row("SELECT cwd FROM sessions WHERE id=?1", [session], |row| row.get(0))
        .unwrap()
}

#[test]
fn j6_auto_failover_switches_to_eligible_alternate_harness_preserving_context_and_files() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    configure_failover_harnesses(fixture.path(), true);
    let (fake_grok_bin, trace_path) = install_fake_grok_wrapper(fixture.path());
    std::env::set_var("BRIDGE_GROK_BIN", &fake_grok_bin);

    let running = RunningDaemon::start(fixture.path());
    wait_for_grok_available(&running);

    let mut rpc = running.rpc();
    let (primary, _) = claude_models(&mut rpc);
    let saved = rpc.call("config/save_limit_recovery_settings", json!({ "settings": { "mode": "failover" } }));
    assert_eq!(saved["mode"], json!("failover"));

    let session = create_chat(&mut rpc, &primary);
    let cwd = session_cwd(&running, &session);
    std::fs::create_dir_all(&cwd).unwrap();
    let active_file = Path::new(&cwd).join("in-progress.txt");
    std::fs::write(&active_file, "step-1-done\n").unwrap();

    send(&mut rpc, &session, "Finish implementing parser-v2 in in-progress.txt. E2E:limit");

    let done = rpc.wait_recovery(&session, "cross-harness failover to finish", |recovery| {
        !recovery.is_null() && recovery["state"] != json!("pending") && recovery["state"] != json!("acting")
    });
    assert_eq!(done["state"], json!("done"), "{done}");
    assert_eq!(done["mode"], json!("failover"));
    assert_eq!(done["switchesModel"], json!(true));
    assert_eq!(done["from"]["harness"], json!("claude"));
    assert_eq!(done["target"]["harness"], json!("grok"));

    let trace = wait_for_trace_prompt(&trace_path);
    assert!(
        trace.contains("Finish implementing parser-v2 in in-progress.txt"),
        "fallback harness must receive the original active task context: {trace}"
    );
    assert!(
        trace.contains(FAILOVER_PROMPT),
        "fallback harness must receive the automatic failover continuation prompt: {trace}"
    );

    let (harness_now, _, _) = session_model(&running.daemon, &session);
    assert_eq!(harness_now, "grok");
    assert_eq!(session_cwd(&running, &session), cwd);
    assert_eq!(std::fs::read_to_string(&active_file).unwrap(), "step-1-done\n");

    let selected_events: i64 = running
        .daemon
        .core
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM events WHERE entity_id=?1 AND kind='limit_recovery.failover_selected'",
            [&session],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(selected_events, 1);

    std::env::remove_var("BRIDGE_GROK_BIN");
    running.stop();
}

#[test]
fn j7_auto_failover_pauses_cleanly_when_no_eligible_fallback_exists() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    configure_failover_harnesses(fixture.path(), false);

    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let (primary, _) = claude_models(&mut rpc);

    rpc.call("config/save_limit_recovery_settings", json!({ "settings": { "mode": "failover" } }));
    let session = create_chat(&mut rpc, &primary);
    send(&mut rpc, &session, "Build the index. E2E:limit");

    let paused = rpc.wait_recovery(&session, "a clean pause with no fallback", |recovery| {
        recovery["state"] == json!("paused")
    });
    assert_eq!(paused["mode"], json!("failover"));
    assert_eq!(paused["switchesModel"], json!(false));
    assert_eq!(paused["from"]["harness"], json!("claude"));
    let outcome = paused["outcome"].as_str().expect("paused must explain what action is needed");
    assert!(!outcome.trim().is_empty(), "{paused}");

    // Stays on claude and sends zero extra turns.
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(session_model(&running.daemon, &session).0, "claude");
    assert_eq!(turn_log(&running.daemon, &session).len(), 1);

    let paused_events: i64 = running
        .daemon
        .core
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM events WHERE entity_id=?1 AND kind='limit_recovery.paused'",
            [&session],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(paused_events, 1);

    // User sending a manual message clears the paused state cleanly.
    send(&mut rpc, &session, "I'll switch manually.");
    let cancelled = rpc.wait_recovery(&session, "user input clears paused state", |recovery| {
        recovery["state"] == json!("cancelled")
    });
    assert_eq!(cancelled["outcome"], json!("you sent a message"));
    running.stop();
}
