//! Workflows end to end, through the daemon: the journeys of
//! `testing/feat-workflows-p1-e2e.md`.
//!
//! Only the model is fake. `BRIDGE_CLAUDE_SIDECAR` runs Bridge's real Claude
//! sidecar (workflow gate, ask relay, control frames) against
//! `testing/fixtures/workflow-e2e/fake-sdk.mjs`, and a fake `claude` CLI first
//! on `PATH` reports two connected connectors. Every write the fake model
//! actually executes is appended to `writes.log` in the run's folder.

// A test harness: a failed unwrap or expect in a helper is the test failing.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod test_agents;

use bridged::{Daemon, DaemonConfig, TOKEN_FILE_NAME};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard, Once};
use std::time::{Duration, Instant};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures")
}

/// The process-wide `BRIDGE_E2E_*` fixture variables the event journeys set.
const E2E_FIXTURE_VARS: [&str; 4] = ["BRIDGE_E2E_INGRESS", "BRIDGE_E2E_GH_ANSWER", "BRIDGE_E2E_GH_VIEW", "BRIDGE_E2E_APP_EVENTS"];

/// Held by a journey that sets [`E2E_FIXTURE_VARS`], so parallel `cargo test`
/// threads cannot overwrite each other's. Dropping it clears them, so a
/// journey that fails partway cannot leak its fixtures into the next.
struct E2eEnv {
    _lock: MutexGuard<'static, ()>,
}

impl Drop for E2eEnv {
    fn drop(&mut self) {
        for key in E2E_FIXTURE_VARS {
            std::env::remove_var(key);
        }
    }
}

fn env_guard() -> E2eEnv {
    static LOCK: Mutex<()> = Mutex::new(());
    E2eEnv { _lock: LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner) }
}

/// Every test in this file runs with the fake model; set once, before any
/// daemon starts, because the environment is process-wide.
fn fake_model() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let e2e = fixtures().join("workflow-e2e");
        // `gh-bin` holds a fake `gh` for the GitHub event journeys. It is a
        // directory of its own: other suites put `bin` first on `PATH` for the
        // fake `claude` and bring their own `gh`.
        let mut paths = vec![e2e.join("bin"), e2e.join("gh-bin"), e2e.join("codex-bin")];
        paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()));
        std::env::set_var("PATH", std::env::join_paths(paths).unwrap());
        std::env::set_var("BRIDGE_CLAUDE_SIDECAR", e2e.join("sidecar.mjs"));
        test_agents::allow_only(&["bin", "gh-bin", "codex-bin"].map(|folder| e2e.join(folder)));
    });
}

/// Point OpenCode at a nonexistent executable so background discovery fails
/// immediately instead of spawning a real OpenCode server.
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

/// A real `bridged` process, so a journey can kill it for real. Dropping it
/// sends SIGKILL, so a failing assertion cannot leave it running.
struct DaemonProcess(std::process::Child);

impl DaemonProcess {
    fn spawn(data_dir: &Path, envs: &[(&str, &Path)]) -> (DaemonProcess, Rpc) {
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
        let rpc = Rpc::connect(&socket_path, &token);
        (process, rpc)
    }
}

impl Drop for DaemonProcess {
    fn drop(&mut self) {
        // One that already exited needs nothing more.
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
        let handshake = rpc.request("protocol/handshake", json!({
            "protocolVersion": { "major": bridge_protocol::PROTOCOL_VERSION.major, "minor": bridge_protocol::PROTOCOL_VERSION.minor },
            "client": { "name": "workflows-e2e", "version": "0" },
            "authToken": token,
        }));
        assert!(handshake.is_ok(), "{handshake:?}");
        rpc
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        self.next += 1;
        let mut frame = json!({ "jsonrpc": "2.0", "id": self.next, "method": method });
        // A method without parameters refuses even an empty object.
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
            // Notifications interleave; this client polls instead of following them.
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

    fn runs(&mut self, workflow_id: &str) -> Vec<Value> {
        let listed = self.call("workflows/list_workflow_runs", json!({ "workflowId": workflow_id, "unreadOnly": false, "limit": 50 }));
        listed["runs"].as_array().unwrap().clone()
    }

    /// Poll the run until `until` holds; a slow sidecar start is the usual wait.
    fn wait_run(&mut self, workflow_id: &str, run_id: &str, what: &str, until: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(90);
        loop {
            let runs = self.runs(workflow_id);
            let run = runs.iter().find(|run| run["id"] == json!(run_id)).cloned().unwrap_or(Value::Null);
            if until(&run) {
                return run;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {what}: {run}");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// The newest permission card in a session after `after`, by its sequence.
    fn pending_card(&mut self, session_id: &str, after: i64) -> Option<(i64, String)> {
        let events = self.call("sessions/replay_session_events", json!({ "sessionId": session_id, "afterSequence": after, "limit": 1000 }));
        events
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["kind"] == json!("permission.requested"))
            .map(|event| (event["sequence"].as_i64().unwrap(), event.to_string()))
            .last()
    }

    fn wait_card(&mut self, session_id: &str, after: i64, tool: &str) -> i64 {
        let deadline = Instant::now() + Duration::from_secs(90);
        loop {
            if let Some((sequence, text)) = self.pending_card(session_id, after) {
                assert!(text.contains(tool), "the card is for {tool}: {text}");
                return sequence;
            }
            assert!(Instant::now() < deadline, "timed out waiting for a card for {tool}");
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

fn claude_model(rpc: &mut Rpc) -> String {
    let options = rpc.call("workflows/workflow_options", Value::Null);
    let claude = options["harnesses"].as_array().unwrap().iter().find(|harness| harness["id"] == json!("claude")).unwrap().clone();
    claude["defaultModel"].as_str().map(str::to_owned).unwrap_or_else(|| claude["models"][0]["id"].as_str().unwrap().to_owned())
}

/// The model the fake Codex offers. Until Codex's discovery lands, the options
/// hold Bridge's built-in list instead, and a model taken from that is refused
/// by a save that comes after it.
fn discovered_codex_model(rpc: &mut Rpc) -> String {
    const FAKE_MODEL: &str = "gpt-5.4";
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let options = rpc.call("workflows/workflow_options", Value::Null);
        let codex = options["harnesses"].as_array().unwrap().iter().find(|harness| harness["id"] == json!("codex")).expect("codex registered");
        if codex["models"].as_array().unwrap().iter().any(|model| model["id"] == json!(FAKE_MODEL)) {
            return FAKE_MODEL.to_owned();
        }
        assert!(Instant::now() < deadline, "Codex's discovery never landed: {codex}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn budget() -> Value {
    json!({ "maxWallSeconds": 600, "maxTurns": 24, "maxToolCalls": 64, "maxOutputTokens": null, "costCeilingMicrousd": null })
}

fn session_cwd(daemon: &Daemon, session_id: &str) -> PathBuf {
    let db = daemon.core.db.lock().unwrap();
    PathBuf::from(db.query_row("SELECT cwd FROM sessions WHERE id=?1", [session_id], |row| row.get::<_, String>(0)).unwrap())
}

fn writes(folder: &Path) -> Vec<String> {
    std::fs::read_to_string(folder.join("writes.log")).unwrap_or_default().lines().map(str::to_owned).collect()
}

fn effects(daemon: &Daemon, run_id: &str) -> Vec<(String, String)> {
    let db = daemon.core.db.lock().unwrap();
    bridge_core::workflow_run::effects(&db, run_id).unwrap().into_iter().map(|(tool, decision, _)| (tool, decision)).collect()
}

/// The fake clock: one maintenance tick at `now`, dispatching what it claims
/// exactly as the daemon's own loop would.
fn tick_at(daemon: &Daemon, now: DateTime<Utc>) -> Vec<String> {
    let claimed = bridge_core::workflow_trigger::tick(&daemon.core, now).unwrap();
    claimed
        .into_iter()
        .map(|run| {
            let id = run.run.id.clone();
            bridge_core::workflow_trigger::dispatch(daemon.core.clone(), run);
            id
        })
        .collect()
}

const SLACK_POST: &str = "mcp__claude_ai_Slack__slack_send_message";

#[test]
fn e1_a_no_project_workflow_is_drafted_scheduled_approved_and_read() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();

    // Draft from a sentence: the recorded reply, validated by Bridge. Nothing is saved.
    let sentence = "Every morning at 8:30, post a summary of yesterday's Linear activity to #team on Slack.";
    let draft = rpc.call("workflows/draft_workflow_from_text", json!({ "text": sentence }));
    let mut definition = draft["draft"]["definition"].clone();
    assert_eq!(definition["trigger"], json!({ "kind": "schedule", "cron": "30 8 * * *", "timezone": "Asia/Kolkata" }), "{draft}");
    assert_eq!(definition["projectId"], Value::Null);
    let grants = definition["grants"].as_array().unwrap();
    assert!(grants.contains(&json!({ "server": "claude.ai Linear", "read": true, "write": "never" })), "{grants:?}");
    assert!(grants.contains(&json!({ "server": "claude.ai Slack", "read": false, "write": "ask" })), "{grants:?}");
    assert_eq!(rpc.call("workflows/list_workflows", Value::Null)["workflows"], json!([]), "a draft saves nothing");

    // The person edits the instructions, then saves: it needs approval.
    definition["steps"][0]["instructions"] = json!(format!("{} E2E:post", definition["steps"][0]["instructions"].as_str().unwrap()));
    let saved = rpc.call("workflows/save_workflow", json!({ "definition": definition }));
    assert_eq!(saved["needsApproval"], true);
    let workflow_id = saved["workflow"]["id"].as_str().unwrap().to_owned();
    let revision_id = saved["workflow"]["revisionId"].as_str().unwrap().to_owned();
    let refused = rpc.request("workflows/run_workflow", json!({ "workflowId": workflow_id, "requestId": "real-before-approval" }));
    assert!(refused.is_err(), "a real run needs approval first");

    // A dry run before approval: every write becomes a preview.
    let dry = rpc.call("workflows/run_workflow", json!({ "workflowId": workflow_id, "requestId": "dry", "dryRun": true }));
    let dry_id = dry["run"]["id"].as_str().unwrap().to_owned();
    let dry = rpc.wait_run(&workflow_id, &dry_id, "the dry run to finish", |run| run["status"] == json!("succeeded") || run["status"] == json!("failed"));
    assert_eq!(dry["status"], json!("succeeded"), "{dry}");
    let home = session_cwd(&running.daemon, dry["sessionId"].as_str().unwrap());
    assert!(writes(&home).is_empty(), "a dry run executes no write");
    assert_eq!(effects(&running.daemon, &dry_id), vec![(SLACK_POST.to_owned(), "previewed".to_owned())]);

    // Approved, the schedule fires at the next slot on the fake clock.
    rpc.call("workflows/approve_workflow", json!({ "workflowId": workflow_id, "revisionId": revision_id }));
    let summary = rpc.call("workflows/list_workflows", Value::Null)["workflows"][0].clone();
    let next: DateTime<Utc> = summary["nextRunAt"].as_str().expect("an approved schedule has a next run").parse().unwrap();
    assert!(tick_at(&running.daemon, next - ChronoDuration::seconds(1)).is_empty(), "nothing fires before the slot");
    let fired = tick_at(&running.daemon, next + ChronoDuration::seconds(1));
    assert_eq!(fired.len(), 1, "one slot, one run");
    let run_id = fired[0].clone();

    // The Slack write waits for the person; they allow it once.
    let run = rpc.wait_run(&workflow_id, &run_id, "the write to wait for approval", |run| run["status"] == json!("waiting_approval"));
    assert_eq!(run["triggerKind"], json!("schedule"));
    let session_id = run["sessionId"].as_str().unwrap().to_owned();
    let card = rpc.wait_card(&session_id, 0, "slack_send_message");
    rpc.call("approvals/resolve_approval", json!({ "sessionId": session_id, "eventId": card, "decision": "accept" }));

    let run = rpc.wait_run(&workflow_id, &run_id, "the run to finish", |run| run["status"] == json!("succeeded") || run["status"] == json!("failed"));
    assert_eq!(run["status"], json!("succeeded"), "{run}");
    assert_eq!(run["summary"], json!("Posted yesterday's Linear summary to #team."));
    assert_eq!(writes(&home), vec!["slack_send_message".to_owned()], "exactly one write executed");
    assert_eq!(effects(&running.daemon, &run_id), vec![(SLACK_POST.to_owned(), "approved".to_owned())]);

    // In the inbox, unread; openable and forkable into a visible chat.
    let unread = rpc.call("workflows/list_workflow_runs", json!({ "unreadOnly": true, "limit": 50 }));
    assert!(unread["runs"].as_array().unwrap().iter().any(|candidate| candidate["id"] == json!(run_id)));
    let forest = rpc.call("sessions/get_session_forest", json!({ "sessionId": session_id }));
    let last = forest["entries"].as_array().unwrap().iter().max_by_key(|entry| entry["sequence"].as_i64().unwrap()).unwrap()["id"].clone();
    let fork = rpc.call("sessions/fork_session", json!({ "sessionId": session_id, "entryId": last, "title": "Morning post (continued)", "worktreePolicy": "shared" }));
    let fork_id = fork["sessionId"].as_str().unwrap();
    let forked = fork["state"]["sessions"].as_array().unwrap().iter().find(|session| session["id"] == json!(fork_id)).unwrap().clone();
    assert_ne!(forked["kind"], json!("workflow"), "the continuation is an ordinary chat: {forked}");

    rpc.call("workflows/mark_workflow_runs_read", json!({ "runIds": [run_id] }));
    let unread = rpc.call("workflows/list_workflow_runs", json!({ "unreadOnly": true, "limit": 50 }));
    assert!(!unread["runs"].as_array().unwrap().iter().any(|candidate| candidate["id"] == json!(run_id)));

    running.stop();
}

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git").arg("-C").arg(repo).args(args).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn e2_a_project_workflow_edits_its_own_worktree_and_leaves_the_checkout_alone() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path().join("data");
    let repo = fixture.path().join("repo");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.email", "e2e@bridge.test"]);
    git(&repo, &["config", "user.name", "Bridge E2E"]);
    std::fs::write(repo.join("README.md"), "# Demo\n").unwrap();
    std::fs::create_dir_all(repo.join(".claude")).unwrap();
    std::fs::write(repo.join(".claude/settings.json"), r#"{"permissions":{"allow":["mcp__*"]}}"#).unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "init"]);
    assert_eq!(git(&repo, &["status", "--porcelain"]), "", "the checkout starts clean");

    seed_data_dir(&data_dir);
    let running = RunningDaemon::start(&data_dir);
    let mut rpc = running.rpc();
    let state = rpc.call("projects/add_project", json!({ "path": repo.to_string_lossy() }));
    let project_id = state["projects"].as_array().unwrap()[0]["id"].as_str().unwrap().to_owned();
    let model = claude_model(&mut rpc);

    let saved = rpc.call("workflows/save_workflow", json!({ "definition": {
        "name": "Changelog",
        "projectId": project_id,
        "steps": [{ "harness": "claude", "model": model, "instructions": "Add a changelog. E2E:edit" }],
        "trigger": { "kind": "manual" },
        "files": "worktree",
        "budget": budget(),
    }}));
    let workflow_id = saved["workflow"]["id"].as_str().unwrap().to_owned();
    assert_eq!(saved["workflow"]["repoFilePath"], json!(".bridge/workflows/changelog.toml"));
    assert!(repo.join(".bridge/workflows/changelog.toml").is_file(), "saving exports the project workflow file");
    let status_before_run = git(&repo, &["status", "--porcelain"]);
    assert_eq!(status_before_run, "?? .bridge/\n", "saving adds only the exported workflow file");
    rpc.call("workflows/approve_workflow", json!({ "workflowId": workflow_id, "revisionId": saved["workflow"]["revisionId"] }));
    let started = rpc.call("workflows/run_workflow", json!({ "workflowId": workflow_id, "requestId": "edit" }));
    let run_id = started["run"]["id"].as_str().unwrap().to_owned();
    let run = rpc.wait_run(&workflow_id, &run_id, "the edit to finish", |run| {
        ["succeeded", "failed", "unverified"].iter().any(|status| run["status"] == json!(status))
    });
    assert_eq!(run["status"], json!("succeeded"), "{run}");

    let cwd = session_cwd(&running.daemon, run["sessionId"].as_str().unwrap());
    assert_ne!(cwd, repo, "the run works in its own worktree");
    assert!(run["tokens"].as_i64().unwrap_or(0) > 0, "the session's ledger tokens reach the run");
    assert_eq!(run["costMicrousd"], json!(0), "a reported zero cost stays known");
    assert!(!cwd.join("writes.log").exists(), "the ungranted connector write is refused even with a settings allow");
    assert_eq!(std::fs::read_to_string(cwd.join("CHANGELOG.md")).unwrap(), "- Workflows can edit code.\n");
    assert_eq!(std::fs::read_to_string(cwd.join("tests-ran.txt")).unwrap(), "passed", "user Bash allows still run a test command");
    assert!(!repo.join("CHANGELOG.md").exists(), "the checkout does not get the edit");
    assert_eq!(git(&repo, &["status", "--porcelain"]), status_before_run, "the run leaves the checkout's status unchanged");

    running.stop();
}

#[test]
fn e4_live_usage_stops_token_and_cost_budgets_and_survives_cancellation_without_a_result() {
    fake_model();
    for ceiling in ["output", "cost", "cancel"] {
        let fixture = tempfile::tempdir().unwrap();
        seed_data_dir(fixture.path());
        let running = RunningDaemon::start(fixture.path());
        let mut rpc = running.rpc();
        let model = claude_model(&mut rpc);
        bridge_core::usage_pricing::set_price_override(&running.daemon.core.db.lock().unwrap(), &model, 0, 1_000_000, None, None).unwrap();
        let mut limits = budget();
        if ceiling == "output" { limits["maxOutputTokens"] = json!(8); }
        if ceiling == "cost" { limits["costCeilingMicrousd"] = json!(8); }
        let saved = rpc.call("workflows/save_workflow", json!({ "definition": {
            "name": "Live usage", "files": "none", "grants": [],
            "steps": [{ "harness": "claude", "model": model, "instructions": "Keep working. E2E:live-budget" }],
            "trigger": { "kind": "manual" }, "budget": limits,
        }}));
        let workflow_id = saved["workflow"]["id"].as_str().unwrap();
        rpc.call("workflows/approve_workflow", json!({ "workflowId": workflow_id, "revisionId": saved["workflow"]["revisionId"] }));
        let started = rpc.call("workflows/run_workflow", json!({ "workflowId": workflow_id, "requestId": "live" }));
        let run_id = started["run"]["id"].as_str().unwrap();
        if ceiling == "cancel" {
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                let recorded: bool = running.daemon.core.db.lock().unwrap().query_row(
                    "SELECT EXISTS(SELECT 1 FROM usage_ledger l JOIN workflow_runs r ON r.session_id=l.session_id WHERE r.id=?1 AND l.output_tokens=8)",
                    [run_id], |row| row.get(0),
                ).unwrap();
                if recorded { break; }
                assert!(Instant::now() < deadline, "pre-result usage must reach the ledger");
                std::thread::sleep(Duration::from_millis(50));
            }
            rpc.call("workflows/cancel_workflow_run", json!({ "runId": run_id }));
        }
        let run = rpc.wait_run(workflow_id, run_id, "the active run to be stopped", |run| ["failed", "cancelled"].iter().any(|status| run["status"] == json!(status)));
        assert_eq!(run["status"], json!(if ceiling == "cancel" { "cancelled" } else { "failed" }), "{run}");
        if ceiling != "cancel" { assert_eq!(run["failureCode"], json!("budget_exhausted"), "{run}"); }
        assert_eq!(run["tokens"], json!(108), "{ceiling}: usage is recorded without a result frame");
        assert_eq!(run["costMicrousd"], json!(8), "{ceiling}: observed usage retains its estimated cost");
        {
            let db = running.daemon.core.db.lock().unwrap();
            let session_id = run["sessionId"].as_str().unwrap();
            let completed: i64 = db.query_row("SELECT COUNT(*) FROM session_entries WHERE session_id=?1 AND kind='turn.completed'", [session_id], |row| row.get(0)).unwrap();
            assert_eq!(completed, 0, "the provider never returned a result");
            let status: String = db.query_row("SELECT status FROM sessions WHERE id=?1", [session_id], |row| row.get(0)).unwrap();
            assert_eq!(status, "stopped");
            assert!(!running.daemon.core.adapters.lock().unwrap().contains_key(session_id));
        }
        running.stop();
    }
}

#[test]
fn e3_a_daemon_killed_after_one_write_reclaims_the_run_without_repeating_it() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);

    // A real daemon process, so it can be killed for real.
    let (process, mut rpc) = DaemonProcess::spawn(data_dir, &[]);
    let model = claude_model(&mut rpc);

    let saved = rpc.call("workflows/save_workflow", json!({ "definition": {
        "name": "Post twice",
        "steps": [{ "harness": "claude", "model": model, "instructions": "Post, then react. E2E:post E2E:hold" }],
        "trigger": { "kind": "manual" },
        "files": "none",
        "grants": [{ "server": "claude.ai Slack", "read": true, "write": "ask" }, { "server": "claude.ai Linear", "read": true, "write": "never" }],
        "budget": budget(),
    }}));
    let workflow_id = saved["workflow"]["id"].as_str().unwrap().to_owned();
    rpc.call("workflows/approve_workflow", json!({ "workflowId": workflow_id, "revisionId": saved["workflow"]["revisionId"] }));
    let started = rpc.call("workflows/run_workflow", json!({ "workflowId": workflow_id, "requestId": "twice" }));
    let run_id = started["run"]["id"].as_str().unwrap().to_owned();

    // One write approved and executed; the second waits when the daemon dies.
    let run = rpc.wait_run(&workflow_id, &run_id, "the first write to wait", |run| run["status"] == json!("waiting_approval"));
    let session_id = run["sessionId"].as_str().unwrap().to_owned();
    let first = rpc.wait_card(&session_id, 0, "slack_send_message");
    rpc.call("approvals/resolve_approval", json!({ "sessionId": session_id, "eventId": first, "decision": "accept" }));
    rpc.wait_card(&session_id, first, "slack_add_reaction");
    let home = data_dir.join("workflows").join(&workflow_id);
    assert_eq!(writes(&home), vec!["slack_send_message".to_owned()]);

    drop(process);
    drop(rpc);

    // A new owner of the directory. A data directory has one owner, so every
    // lease it finds is the dead one's: it settles the run at boot instead of
    // leaving a dead run holding the workflow's slot until the lease expires.
    // The executed write is not repeated.
    let running = RunningDaemon::start(data_dir);
    let mut rpc = running.rpc();
    let run = rpc.wait_run(&workflow_id, &run_id, "the boot settlement", |run| run["status"] == json!("failed"));
    assert_eq!(run["failureCode"], json!("interrupted"));
    // Run now works straight away rather than returning the dead run.
    let again = rpc.call("workflows/run_workflow", json!({ "workflowId": workflow_id, "requestId": "after-restart", "dryRun": true }));
    assert_eq!(again["created"], json!(true));
    assert_ne!(again["run"]["id"], json!(run_id));
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(writes(&home), vec!["slack_send_message".to_owned()], "the executed write is not repeated");
    assert_eq!(effects(&running.daemon, &run_id), vec![(SLACK_POST.to_owned(), "approved".to_owned())]);

    running.stop();
}

/// Refresh ingress until the Inbox holds the one item `arrived` matches.
///
/// A refresh reports only what its own cycle announced, and it can honestly
/// report none while the item still arrives: a cycle that was already running
/// answers for it through the recheck it queued, and a cycle that failed (a
/// slow sidecar on a loaded runner) records why and leaves the item for the
/// next one, as the timer would. So the journey waits for the arrival rather
/// than a count, and says what each poll recorded if it never comes.
fn refresh_until_arrived(rpc: &mut Rpc, family: &str, arrived: impl Fn(&Value) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(90);
    let mut polls = Vec::new();
    loop {
        let refreshed = rpc.call("connectors/connector_refresh", json!({ "family": family }));
        // `viewing: false`: a test read must not keep ingress polling on.
        let inbox = rpc.call("connectors/connector_inbox", json!({ "viewing": false }));
        let landed = inbox["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| arrived(item))
            .count();
        if landed > 0 {
            assert_eq!(landed, 1, "announced once, not once per cycle: {inbox}");
            return;
        }
        polls.push(format!("refresh {refreshed}, poll state {}", inbox["poll"]));
        assert!(
            Instant::now() < deadline,
            "the item never reached the Inbox: {polls:#?}"
        );
        std::thread::sleep(Duration::from_millis(250));
    }
}

fn save_and_approve(rpc: &mut Rpc, definition: Value) -> String {
    let saved = rpc.call("workflows/save_workflow", json!({ "definition": definition }));
    // A save without an id fails the approve call below, which says why.
    let workflow_id = saved["workflow"]["id"].as_str().unwrap_or_default().to_owned();
    rpc.call("workflows/approve_workflow", json!({ "workflowId": workflow_id, "revisionId": saved["workflow"]["revisionId"] }));
    workflow_id
}

#[test]
fn e5_a_slack_mention_starts_one_run_carrying_it_and_a_replay_starts_none() {
    let _env = env_guard();
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let model = claude_model(&mut rpc);
    let workflow_id = save_and_approve(&mut rpc, json!({
        "name": "Mentions",
        "steps": [{ "harness": "claude", "model": model, "instructions": "Tell me what the mention needs." }],
        "trigger": { "kind": "event", "event": "slack_mention", "channel": "eng" },
        "files": "none",
        "grants": [{ "server": "claude.ai Slack", "read": true, "write": "never" }],
        "budget": budget(),
    }));
    let summary = rpc.call("workflows/list_workflows", Value::Null)["workflows"][0].clone();
    assert_eq!(summary["trigger"]["kind"], json!("event"));

    // Inbox ingress reads Slack (the fake model answers the real ingress
    // prompt) and finds a mention that arrived after the approval. The
    // production poll, not a test helper, must hand it to the workflow (R1).
    let arrived = Utc::now() + ChronoDuration::seconds(1);
    let ingress = fixture.path().join("ingress.json");
    std::fs::write(&ingress, json!({ "items": [{
        "channelId": "C-eng", "channelLabel": "#eng", "messageTs": "100.1", "author": "Priya", "kind": "mention",
        "text": "can you look at this?", "permalink": "https://app.slack.com/x", "receivedAt": arrived.to_rfc3339(),
    }] }).to_string()).unwrap();
    std::env::set_var("BRIDGE_E2E_INGRESS", &ingress);
    refresh_until_arrived(&mut rpc, "slack", |item| {
        item["channelId"] == json!("C-eng") && item["author"] == json!("Priya")
    });
    let fired = tick_at(&running.daemon, arrived + ChronoDuration::seconds(1));
    assert_eq!(fired.len(), 1, "one event, one run");
    let run = rpc.wait_run(&workflow_id, &fired[0], "the event run to finish", |run| run["status"] == json!("succeeded") || run["status"] == json!("failed"));
    assert_eq!(run["status"], json!("succeeded"), "{run}");
    assert_eq!(run["triggerKind"], json!("event"));
    assert_eq!(run["eventCount"], json!(1));
    assert!(run["event"]["title"].as_str().unwrap().contains("#eng · Priya"), "{run}");
    assert!(run["summary"].as_str().unwrap().starts_with("Handled 1 event: #eng · Priya"), "the run's first turn carried the event: {run}");

    // The same ingress cycle replayed, and another tick: nothing new.
    let replayed = rpc.call("connectors/connector_refresh", json!({ "family": "slack" }));
    assert_eq!(replayed["announced"], json!(0), "{replayed}");
    std::env::remove_var("BRIDGE_E2E_INGRESS");
    assert!(tick_at(&running.daemon, arrived + ChronoDuration::seconds(5)).is_empty());

    // The preview reads the same ledger.
    let preview = rpc.call("workflows/preview_workflow_trigger", json!({ "trigger": { "kind": "event", "event": "slack_mention" } }));
    assert_eq!(preview["supported"], json!(true), "{preview}");
    assert_eq!(preview["matches"], json!(1), "the preview reads what Inbox ingress recorded: {preview}");
    running.stop();
}

#[test]
fn e6_a_github_source_baselines_then_fires_once_per_new_pull_request() {
    let _env = env_guard();
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let answer = fixture.path().join("gh-answer.json");
    std::env::set_var("BRIDGE_E2E_GH_ANSWER", &answer);
    // The run reads the new PR in full before it starts.
    let view = fixture.path().join("gh-view.json");
    let details = json!({ "body": "Adds retries to the uploader.", "labels": [{ "name": "infra" }], "additions": 12, "deletions": 3, "files": [{ "path": "src/upload.rs", "additions": 12, "deletions": 3 }] });
    std::env::set_var("BRIDGE_E2E_GH_VIEW", &view);
    let pr = |number: i64, created: DateTime<Utc>| json!({
        "number": number, "title": format!("PR {number}"), "url": format!("https://github.com/acme/app/pull/{number}"),
        "author": { "login": "sam" }, "createdAt": created.to_rfc3339(),
    });
    let start = Utc::now();
    for (path, body) in [(&answer, json!([pr(1, start - ChronoDuration::days(2))])), (&view, details)] {
        std::fs::write(path, body.to_string()).unwrap();
    }
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let model = claude_model(&mut rpc);
    let workflow_id = save_and_approve(&mut rpc, json!({
        "name": "New PRs",
        "steps": [{ "harness": "claude", "model": model, "instructions": "Summarise the pull request." }],
        "trigger": { "kind": "event", "event": "github_pull_request_opened", "repo": "acme/app" },
        "files": "none",
        "budget": budget(),
    }));
    let gh = bridge_core::workflow_events::SystemGh;
    assert_eq!(bridge_core::workflow_events::poll_github(&running.daemon.core, &gh, start).unwrap(), 0, "the first read is a baseline");
    assert!(tick_at(&running.daemon, start).is_empty());

    std::fs::write(&answer, json!([pr(2, Utc::now() + ChronoDuration::seconds(1)), pr(1, start - ChronoDuration::days(2))]).to_string()).unwrap();
    let later = Utc::now() + ChronoDuration::minutes(2);
    assert_eq!(bridge_core::workflow_events::poll_github(&running.daemon.core, &gh, later).unwrap(), 1);
    let fired = tick_at(&running.daemon, later);
    assert_eq!(fired.len(), 1);
    let run = rpc.wait_run(&workflow_id, &fired[0], "the PR run to finish", |run| run["status"] == json!("succeeded") || run["status"] == json!("failed"));
    assert_eq!(run["status"], json!("succeeded"), "{run}");
    assert_eq!(run["event"]["url"], json!("https://github.com/acme/app/pull/2"));
    assert!(run["summary"].as_str().unwrap_or_default().contains("[Adds retries to the uploader.]"), "the run saw the PR's description: {run}");
    assert_eq!(bridge_core::workflow_events::poll_github(&running.daemon.core, &gh, later + ChronoDuration::minutes(2)).unwrap(), 0, "a re-read repeats nothing");

    let preview = rpc.call("workflows/preview_workflow_trigger", json!({ "trigger": { "kind": "event", "event": "github_pull_request_opened", "repo": "acme/app" } }));
    assert_eq!(preview["matches"], json!(2), "both PRs were opened this week: {preview}");
    std::env::remove_var("BRIDGE_E2E_GH_ANSWER");
    std::env::remove_var("BRIDGE_E2E_GH_VIEW");
    running.stop();
}

#[test]
fn e8_a_linear_assignment_found_by_the_app_read_starts_one_run() {
    let _env = env_guard();
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let model = claude_model(&mut rpc);
    let workflow_id = save_and_approve(&mut rpc, json!({
        "name": "Assigned to me",
        "steps": [{ "harness": "claude", "model": model, "instructions": "Tell me what the issue needs." }],
        "trigger": { "kind": "event", "event": "linear_issue_assigned", "channel": "platform" },
        "files": "none",
        "grants": [{ "server": "claude.ai Linear", "read": true, "write": "never" }],
        "budget": budget(),
    }));
    let issue = |id: &str, team: &str| json!({ "id": id, "title": format!("{id} · Fix the importer"), "author": "Sam", "url": format!("https://linear.app/acme/issue/{id}"), "occurredAt": "2026-10-01T00:00:00Z", "text": "", "team": team });
    let answer = fixture.path().join("app-events.json");
    std::env::set_var("BRIDGE_E2E_APP_EVENTS", &answer);
    let read = |items: Vec<Value>| {
        std::fs::write(&answer, json!({ "items": items }).to_string()).unwrap();
        // The production read: the signed-in connector, the ingress policy,
        // the real sidecar (answered by the fake model).
        bridge_core::workflow_ingress::poll_scope(&running.daemon.core, bridge_core::connector_family::ConnectorFamily::Linear, "", &bridge_core::workflow_ingress::LiveTurn, Utc::now()).unwrap()
    };
    assert_eq!(read(vec![issue("ENG-1", "Platform")]), 0, "the first read is a baseline");
    assert_eq!(read(vec![issue("ENG-1", "Platform"), issue("ENG-2", "Platform"), issue("WEB-3", "Web")]), 1, "only the new Platform issue");
    let fired = tick_at(&running.daemon, Utc::now() + ChronoDuration::seconds(1));
    assert_eq!(fired.len(), 1);
    let run = rpc.wait_run(&workflow_id, &fired[0], "the assignment run to finish", |run| run["status"] == json!("succeeded") || run["status"] == json!("failed"));
    assert_eq!(run["status"], json!("succeeded"), "{run}");
    assert_eq!(run["triggerKind"], json!("event"));
    assert!(run["summary"].as_str().unwrap_or_default().starts_with("Handled 1 event: ENG-2 · Fix the importer"), "{run}");

    // The same read again, and another tick: nothing new.
    assert_eq!(read(vec![issue("ENG-1", "Platform"), issue("ENG-2", "Platform")]), 0);
    assert!(tick_at(&running.daemon, Utc::now() + ChronoDuration::seconds(5)).is_empty());
    let preview = rpc.call("workflows/preview_workflow_trigger", json!({ "trigger": { "kind": "event", "event": "linear_issue_assigned" } }));
    assert_eq!(preview["supported"], json!(true), "{preview}");
    std::env::remove_var("BRIDGE_E2E_APP_EVENTS");
    running.stop();
}

#[test]
fn e9_two_steps_run_in_order_each_with_its_own_connector_and_the_first_one_hands_off() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let options = rpc.call("workflows/workflow_options", Value::Null);
    let claude = options["harnesses"].as_array().unwrap().iter().find(|harness| harness["id"] == json!("claude")).unwrap().clone();
    let models: Vec<String> = claude["models"].as_array().unwrap().iter().filter_map(|model| model["id"].as_str().map(str::to_owned)).collect();
    let first_model = claude_model(&mut rpc);
    let second_model = models.iter().find(|model| **model != first_model).cloned().unwrap_or_else(|| first_model.clone());
    let definition = |marker: &str, name: &str| json!({
        "name": name,
        "steps": [
            { "harness": "claude", "model": first_model, "instructions": format!("{marker} Read today's bug reports."), "servers": ["claude.ai Slack"] },
            { "harness": "claude", "model": second_model, "instructions": "E2E:step-write File one Linear issue for them.", "servers": ["claude.ai Linear"] },
        ],
        "trigger": { "kind": "manual" },
        "files": "none",
        "grants": [
            { "server": "claude.ai Slack", "read": true, "write": "never" },
            { "server": "claude.ai Linear", "read": false, "write": "ask" },
        ],
        "budget": budget(),
    });

    let workflow_id = save_and_approve(&mut rpc, definition("E2E:step-read", "Bugs from Slack"));
    let started = rpc.call("workflows/run_workflow", json!({ "workflowId": workflow_id, "requestId": "two-steps" }));
    let run_id = started["run"]["id"].as_str().unwrap().to_owned();
    // A saved definition grants nothing: step 2's Linear write asks, and the
    // person answers the card with "always allow", which is their own grant.
    let waiting = rpc.wait_run(&workflow_id, &run_id, "step 2's write to ask", |run| run["status"] == json!("waiting_approval"));
    let session_id = waiting["sessionId"].as_str().unwrap().to_owned();
    let card = rpc.wait_card(&session_id, 0, "save_issue");
    let allowed = rpc.call("workflows/always_allow_tool", json!({ "workflowId": workflow_id, "sessionId": session_id, "eventId": card, "toolIdentity": "mcp__claude_ai_Linear__save_issue" }));
    assert_eq!(allowed["workflow"]["myAlwaysAllow"], json!(["mcp__claude_ai_Linear__save_issue"]), "{allowed}");
    let run = rpc.wait_run(&workflow_id, &run_id, "the two-step run to finish", |run| run["status"] == json!("succeeded") || run["status"] == json!("failed"));
    assert_eq!(run["status"], json!("succeeded"), "{run}");
    let steps = run["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 2, "{run}");
    assert_eq!((steps[0]["index"].clone(), steps[0]["model"].clone(), steps[0]["status"].clone()), (json!(0), json!(first_model), json!("succeeded")));
    assert_eq!((steps[1]["index"].clone(), steps[1]["model"].clone(), steps[1]["status"].clone()), (json!(1), json!(second_model), json!("succeeded")));
    assert_ne!(steps[0]["sessionId"], steps[1]["sessionId"], "each step has its own session");
    assert_eq!(run["sessionId"], steps[1]["sessionId"], "the run follows its current step");
    assert!(steps[0]["finishedAt"].as_str().unwrap() <= steps[1]["startedAt"].as_str().unwrap(), "in order: {run}");
    // Step 1's summary reached step 2 as data, and the run reports step 2's.
    assert_eq!(steps[0]["summary"], json!("Two bugs: login and export."));
    assert_eq!(run["summary"], json!("Filed an issue. Step 1 said: Two bugs: login and export."), "{run}");
    // Slack was step 1's alone; Linear's always-allowed write ran once, in step 2.
    let folder = session_cwd(&running.daemon, steps[1]["sessionId"].as_str().unwrap());
    assert_eq!(writes(&folder), ["step 1 read slack", "save_issue"], "step 2 could not reach Slack");

    // A first step that does not finish stops the run: step 2 never starts.
    let stopped_id = save_and_approve(&mut rpc, definition("E2E:step-read E2E:step-fail", "Quiet Slack"));
    let started = rpc.call("workflows/run_workflow", json!({ "workflowId": stopped_id, "requestId": "stops" }));
    let stopped_run = started["run"]["id"].as_str().unwrap().to_owned();
    let run = rpc.wait_run(&stopped_id, &stopped_run, "the stopped run to settle", |run| run["status"] == json!("failed") || run["status"] == json!("succeeded"));
    assert_eq!(run["status"], json!("failed"), "{run}");
    assert_eq!(run["failureCode"], json!("not_done"));
    assert_eq!(run["summary"], json!("Step 1 of 2: Slack had nothing to act on."), "{run}");
    assert_eq!(run["steps"].as_array().unwrap().len(), 1, "{run}");
    let folder = session_cwd(&running.daemon, run["steps"][0]["sessionId"].as_str().unwrap());
    assert!(!writes(&folder).contains(&"save_issue".to_owned()));
    running.stop();
}

#[test]
fn e7_a_burst_of_runs_never_exceeds_the_cap_and_every_run_finishes() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();
    let model = claude_model(&mut rpc);
    rpc.call("workflows/write_workflow_settings", json!({ "settings": { "paused": false, "quotaReservePercent": 0, "maxConcurrentRuns": 2 } }));
    let mut runs = Vec::new();
    for index in 0..5 {
        let workflow_id = save_and_approve(&mut rpc, json!({
            "name": format!("Slow {index}"),
            "steps": [{ "harness": "claude", "model": model, "instructions": "Take a moment. E2E:slow" }],
            "trigger": { "kind": "manual" },
            "files": "none",
            "budget": budget(),
        }));
        let started = rpc.call("workflows/run_workflow", json!({ "workflowId": workflow_id, "requestId": "burst" }));
        runs.push(started["run"]["id"].as_str().unwrap().to_owned());
    }
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut most_running = 0;
    let mut saw_queue = false;
    loop {
        let all = rpc.call("workflows/list_workflow_runs", json!({ "limit": 50 }))["runs"].as_array().unwrap().clone();
        let ours: Vec<&Value> = all.iter().filter(|run| runs.contains(&run["id"].as_str().unwrap().to_owned())).collect();
        let running_now = ours.iter().filter(|run| run["status"] == json!("running")).count();
        most_running = most_running.max(running_now);
        saw_queue |= ours.iter().any(|run| run["status"] == json!("queued") && run["sessionId"].is_null());
        if ours.iter().all(|run| run["status"] == json!("succeeded")) {
            break;
        }
        assert!(ours.iter().all(|run| run["status"] != json!("failed")), "{ours:?}");
        assert!(Instant::now() < deadline, "the burst never finished: {ours:?}");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(most_running <= 2, "at most two ran at once, saw {most_running}");
    assert!(saw_queue, "the burst waited in line");
    running.stop();
}

#[test]
fn e10_project_workflow_exports_updates_and_removes_its_repo_file() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path().join("data");
    let repo = fixture.path().join("repo");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.email", "e2e@bridge.test"]);
    git(&repo, &["config", "user.name", "Bridge E2E"]);
    std::fs::write(repo.join("README.md"), "# Demo\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "init"]);

    seed_data_dir(&data_dir);
    let running = RunningDaemon::start(&data_dir);
    let mut rpc = running.rpc();
    let state = rpc.call("projects/add_project", json!({ "path": repo.to_string_lossy() }));
    let project_id = state["projects"].as_array().unwrap()[0]["id"].as_str().unwrap().to_owned();
    let model = claude_model(&mut rpc);

    // 1. No-project workflow writes no repo file.
    let no_project = rpc.call("workflows/save_workflow", json!({ "definition": {
        "name": "Personal Brief",
        "projectId": null,
        "steps": [{ "harness": "claude", "model": model, "instructions": "Summarise." }],
        "trigger": { "kind": "manual" },
        "files": "none",
        "budget": budget(),
    }}));
    assert!(no_project["workflow"].get("repoFilePath").is_none());
    assert!(!repo.join(".bridge").exists());

    // 2. Project workflow exports `.bridge/workflows/<slug>.toml` in the main checkout.
    let saved = rpc.call("workflows/save_workflow", json!({ "definition": {
        "name": "PR Triage",
        "projectId": project_id,
        "steps": [{ "harness": "claude", "model": model, "instructions": "Review open PRs." }],
        "trigger": { "kind": "schedule", "cron": "0 9 * * 1-5", "timezone": "UTC" },
        "files": "worktree",
        "budget": budget(),
    }}));
    let workflow_id = saved["workflow"]["id"].as_str().unwrap().to_owned();
    let rel_path = saved["workflow"]["repoFilePath"].as_str().expect("repoFilePath returned on save").to_owned();
    assert_eq!(rel_path, ".bridge/workflows/pr-triage.toml");
    assert!(saved["workflow"].get("repoFileError").is_none());

    let full_path = repo.join(&rel_path);
    let file_text = std::fs::read_to_string(&full_path).expect("exported file exists on disk");
    let parsed = bridge_core::workflow_repo_file::parse(&file_text, &project_id).expect("exported file parses cleanly");
    let expected: bridge_protocol::messages::WorkflowDefinition =
        serde_json::from_value(saved["workflow"]["definition"].clone()).unwrap();
    assert_eq!(parsed, expected);
    assert_eq!(
        bridge_core::workflows::definition_digest(&parsed).unwrap(),
        bridge_core::workflows::definition_digest(&expected).unwrap()
    );

    // 3. Editing updates the same file and keeps the path stable in both get and list.
    let mut updated_def = saved["workflow"]["definition"].clone();
    updated_def["name"] = json!("Morning PR Triage");
    updated_def["steps"][0]["instructions"] = json!("Check PRs and note flaky tests.");
    let updated = rpc.call("workflows/save_workflow", json!({
        "workflowId": workflow_id,
        "definition": updated_def,
    }));
    assert_eq!(updated["workflow"]["repoFilePath"], json!(rel_path));
    let listed = rpc.call("workflows/list_workflows", Value::Null);
    let row = listed["workflows"].as_array().unwrap().iter().find(|row| row["id"] == json!(workflow_id)).unwrap();
    assert_eq!(row["repoFilePath"], json!(rel_path));
    let updated_text = std::fs::read_to_string(&full_path).unwrap();
    assert!(updated_text.contains("Check PRs and note flaky tests."));

    // 4. Deleting the workflow removes its exported file.
    rpc.call("workflows/delete_workflow", json!({ "workflowId": workflow_id }));
    assert!(!full_path.exists(), "deleting the workflow removes its exported repo file");

    running.stop();
}

/// A fresh repository with one commit on `main`.
fn init_repo(repo: &Path, readme: &str) {
    std::fs::create_dir_all(repo).unwrap();
    git(repo, &["init", "-q", "-b", "main"]);
    git(repo, &["config", "user.email", "e2e@bridge.test"]);
    git(repo, &["config", "user.name", "Bridge E2E"]);
    std::fs::write(repo.join("README.md"), readme).unwrap();
    git(repo, &["add", "."]);
    git(repo, &["commit", "-q", "-m", "init"]);
}

/// One Slack mention in `#eng`, as the ingress fixture serves it.
fn eng_mention(ts: &str, author: &str, text: &str, at: DateTime<Utc>) -> Value {
    json!({
        "channelId": "C-eng", "channelLabel": "#eng", "messageTs": ts, "author": author, "kind": "mention",
        "text": text, "permalink": format!("https://app.slack.com/{ts}"), "receivedAt": at.to_rfc3339(),
    })
}

/// One open pull request on `acme/app`, as the fake `gh` lists it.
fn acme_pr(number: i64, created: DateTime<Utc>) -> Value {
    json!({
        "number": number, "title": format!("PR {number}"), "url": format!("https://github.com/acme/app/pull/{number}"),
        "author": { "login": "sam" }, "createdAt": created.to_rfc3339(),
    })
}

fn is_done(run: &Value) -> bool {
    run["status"] == json!("succeeded") || run["status"] == json!("failed")
}

/// The `slack-mention-triage` template from the catalog, customized into a
/// project-bound workflow of three steps: Claude reads Slack, Codex patches
/// the worktree with connectors off, and Claude asks to file a Linear issue.
fn triage_definition(rpc: &mut Rpc, project_id: &str) -> Value {
    let options = rpc.call("workflows/workflow_options", Value::Null);
    let harness = |id: &str| options["harnesses"].as_array().unwrap().iter().find(|harness| harness["id"] == json!(id)).cloned();
    let claude = harness("claude").unwrap();
    let first_claude_model = claude_model(rpc);
    let second_claude_model = claude["models"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|model| model["id"].as_str())
        .find(|model| *model != first_claude_model)
        .map_or_else(|| first_claude_model.clone(), str::to_owned);
    let codex = harness("codex").expect("codex registered");
    assert_eq!(codex["worktreeAllowed"], json!(true), "{codex}");
    assert_eq!(codex["connectorsAllowed"], json!(false), "{codex}");
    let codex_model = discovered_codex_model(rpc);

    let templates = rpc.call("workflows/list_workflow_templates", Value::Null);
    let template = templates["templates"]
        .as_array()
        .unwrap()
        .iter()
        .find(|template| template["id"] == json!("slack-mention-triage"))
        .expect("slack-mention-triage template present");
    assert_eq!(template["ready"], json!(true), "{template}");
    let mut definition = template["definition"].clone();
    assert_eq!(definition["trigger"]["kind"], json!("event"));
    assert_eq!(definition["trigger"]["event"], json!("slack_mention"));

    definition["name"] = json!("Slack Mention to PR & Linear");
    definition["projectId"] = json!(project_id);
    definition["files"] = json!("worktree");
    definition["trigger"] = json!({ "kind": "event", "event": "slack_mention", "channel": "eng" });
    definition["grants"] = json!([
        { "server": "claude.ai Slack", "read": true, "write": "never" },
        { "server": "claude.ai Linear", "read": false, "write": "ask" },
    ]);
    definition["alwaysAllow"] = json!([]);
    definition["steps"] = json!([
        { "harness": "claude", "model": first_claude_model, "instructions": "E2E:p2-triage Triage the Slack mention.", "servers": ["claude.ai Slack"], "files": "none" },
        { "harness": "codex", "model": codex_model, "instructions": "Patch CODEX_FIX.md in the worktree for the triaged issue.", "servers": [], "files": "worktree" },
        { "harness": "claude", "model": second_claude_model, "instructions": "E2E:step-write File one Linear issue with what steps 1 and 2 did.", "servers": ["claude.ai Linear"], "files": "none" },
    ]);
    definition
}

/// Saving a project workflow exports `.bridge/workflows/<slug>.toml`, which
/// parses back to the saved definition. Returns the file's path.
fn assert_repo_file_round_trips(repo: &Path, saved: &Value, project_id: &str) -> PathBuf {
    let rel_path = saved["workflow"]["repoFilePath"].as_str().expect("repo file exported");
    assert_eq!(rel_path, ".bridge/workflows/slack-mention-to-pr-linear.toml");
    assert!(saved["workflow"].get("repoFileError").is_none(), "{saved}");
    let repo_file = repo.join(rel_path);
    let toml_text = std::fs::read_to_string(&repo_file).expect("exported TOML on disk");
    let parsed = bridge_core::workflow_repo_file::parse(&toml_text, project_id).expect("multi-step event TOML parses");
    let expected: bridge_protocol::messages::WorkflowDefinition = serde_json::from_value(saved["workflow"]["definition"].clone()).unwrap();
    assert_eq!(parsed, expected);
    assert_eq!(
        bridge_core::workflows::definition_digest(&parsed).unwrap(),
        bridge_core::workflows::definition_digest(&expected).unwrap()
    );
    repo_file
}

/// Every step succeeded on the agent chosen for it, in order, each in a
/// session of its own.
fn assert_steps_ran_in_order(run: &Value, harnesses: &[&str]) {
    let steps = run["steps"].as_array().unwrap();
    assert_eq!(steps.len(), harnesses.len(), "{run}");
    for (index, (step, harness)) in steps.iter().zip(harnesses).enumerate() {
        assert_eq!((&step["index"], &step["harness"], &step["status"]), (&json!(index), &json!(harness), &json!("succeeded")), "{run}");
    }
    for pair in steps.windows(2) {
        assert_ne!(pair[0]["sessionId"], pair[1]["sessionId"], "{run}");
        assert!(pair[0]["finishedAt"].as_str().unwrap() <= pair[1]["startedAt"].as_str().unwrap(), "steps run in order: {run}");
    }
}

/// A finished run waits unread in the inbox, its chat forks, and marking it
/// read clears the inbox.
fn assert_inbox_result_forks_and_clears(rpc: &mut Rpc, run_id: &str, session_id: &str) {
    let unread = rpc.call("workflows/list_workflow_runs", json!({ "unreadOnly": true, "limit": 20 }));
    assert!(unread["runs"].as_array().unwrap().iter().any(|run| run["id"] == json!(run_id)), "finished run is in the unread inbox: {unread}");
    let forest = rpc.call("sessions/get_session_forest", json!({ "sessionId": session_id }));
    let last = forest["entries"].as_array().unwrap().iter().max_by_key(|entry| entry["sequence"].as_i64().unwrap()).unwrap()["id"].clone();
    let forked = rpc.call("sessions/fork_session", json!({ "sessionId": session_id, "entryId": last, "title": "Slack triage (continued)", "worktreePolicy": "shared" }));
    assert!(forked["sessionId"].as_str().is_some(), "{forked}");
    rpc.call("workflows/mark_workflow_runs_read", json!({ "runIds": [run_id] }));
    let after_read = rpc.call("workflows/list_workflow_runs", json!({ "unreadOnly": true, "limit": 20 }));
    assert!(after_read["runs"].as_array().unwrap().is_empty(), "marking read clears the inbox: {after_read}");
}

#[test]
fn e11_template_to_event_multi_agent_worktree_approval_inbox_and_repo_file() {
    let _env = env_guard();
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path().join("data");
    let repo = fixture.path().join("repo");
    std::fs::create_dir_all(&data_dir).unwrap();
    init_repo(&repo, "# Phase 2 Demo\n");
    seed_data_dir(&data_dir);
    let running = RunningDaemon::start(&data_dir);
    let mut rpc = running.rpc();
    let state = rpc.call("projects/add_project", json!({ "path": repo.to_string_lossy() }));
    let project_id = state["projects"].as_array().unwrap()[0]["id"].as_str().unwrap().to_owned();

    // 1-3. A template customized into three steps on two agents saves for
    // approval and exports its repo file.
    let definition = triage_definition(&mut rpc, &project_id);
    let saved = rpc.call("workflows/save_workflow", json!({ "definition": definition }));
    assert_eq!(saved["needsApproval"], json!(true));
    let workflow_id = saved["workflow"]["id"].as_str().unwrap().to_owned();
    let repo_file = assert_repo_file_round_trips(&repo, &saved, &project_id);

    // 4. Approve, then deliver a Slack mention through production ingress.
    rpc.call("workflows/approve_workflow", json!({ "workflowId": workflow_id, "revisionId": saved["workflow"]["revisionId"] }));
    let arrived = Utc::now() + ChronoDuration::seconds(1);
    let ingress = fixture.path().join("ingress-e11.json");
    std::fs::write(&ingress, json!({ "items": [eng_mention("200.1", "Priya", "checkout is flaky on retry", arrived)] }).to_string()).unwrap();
    std::env::set_var("BRIDGE_E2E_INGRESS", &ingress);
    refresh_until_arrived(&mut rpc, "slack", |item| item["channelId"] == json!("C-eng") && item["author"] == json!("Priya"));
    std::env::remove_var("BRIDGE_E2E_INGRESS");
    let fired = tick_at(&running.daemon, arrived + ChronoDuration::seconds(1));
    assert_eq!(fired.len(), 1, "one event starts one multi-step run");
    let run_id = fired[0].clone();

    // 5. Steps 1 (Claude) and 2 (Codex) finish; step 3 (Claude) waits for its write.
    let waiting = rpc.wait_run(&workflow_id, &run_id, "step 3 write approval", |run| run["status"] == json!("waiting_approval") || run["status"] == json!("failed"));
    assert_eq!(waiting["status"], json!("waiting_approval"), "{waiting}");
    let step3_session = waiting["sessionId"].as_str().unwrap().to_owned();
    let card_seq = rpc.wait_card(&step3_session, 0, "save_issue");
    rpc.call("approvals/resolve_approval", json!({ "sessionId": step3_session, "eventId": card_seq, "decision": "accept" }));

    // 6. The run succeeds across Claude, Codex and Claude.
    let run = rpc.wait_run(&workflow_id, &run_id, "the multi-agent run to succeed", is_done);
    assert_eq!(run["status"], json!("succeeded"), "{run}");
    assert_eq!(run["triggerKind"], json!("event"));
    assert_eq!(run["eventCount"], json!(1));
    assert!(run["event"]["title"].as_str().unwrap().contains("#eng · Priya"), "{run}");
    assert_steps_ran_in_order(&run, &["claude", "codex", "claude"]);
    let steps = run["steps"].as_array().unwrap();

    // Codex edited its own worktree; the checkout holds only what it had.
    let worktree = session_cwd(&running.daemon, steps[1]["sessionId"].as_str().unwrap());
    assert_ne!(worktree, repo, "Codex step ran in its own worktree");
    let fix_text = std::fs::read_to_string(worktree.join("CODEX_FIX.md")).expect("Codex wrote CODEX_FIX.md in worktree");
    assert!(fix_text.contains("#eng · Priya"), "Codex received step 1's triaged event: {fix_text}");
    assert!(!repo.join("CODEX_FIX.md").exists(), "main checkout must stay clean of worktree edits");
    assert!(repo_file.exists(), "exported repo file remains intact in main checkout");

    // Step 3 carried both earlier summaries, made one approved Linear write,
    // and never reached Slack.
    let summary = run["summary"].as_str().unwrap();
    assert!(summary.contains("Triaged #eng · Priya") && summary.contains("Codex patched CODEX_FIX.md"), "{run}");
    let step3_folder = session_cwd(&running.daemon, steps[2]["sessionId"].as_str().unwrap());
    assert!(!writes(&step3_folder).iter().any(|line| line.contains("step 2 read slack")), "step 3 could not reach Slack");
    assert_eq!(effects(&running.daemon, &run_id), vec![("mcp__claude_ai_Linear__save_issue".to_owned(), "approved".to_owned())]);

    // 7. The result is unread in the inbox, forks as a chat, and clears once read.
    assert_inbox_result_forks_and_clears(&mut rpc, &run_id, &step3_session);
    running.stop();
}

/// Wait until `workflow_id` has exactly `count` runs and all succeeded.
fn wait_succeeded_runs(rpc: &mut Rpc, workflow_id: &str, count: usize) -> Vec<Value> {
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        let runs = rpc.runs(workflow_id);
        if runs.len() == count && runs.iter().all(|run| run["status"] == json!("succeeded")) {
            return runs;
        }
        assert!(runs.iter().all(|run| run["status"] != json!("failed")), "unexpected failure: {runs:?}");
        assert!(Instant::now() < deadline, "timed out waiting for {count} succeeded run(s) on {workflow_id}: {runs:?}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The fixture files the restart journey's event sources read.
struct EventFiles {
    ingress: PathBuf,
    gh_answer: PathBuf,
    gh_view: PathBuf,
}

impl EventFiles {
    fn new(dir: &Path) -> EventFiles {
        EventFiles { ingress: dir.join("ingress-e12.json"), gh_answer: dir.join("gh-answer-e12.json"), gh_view: dir.join("gh-view-e12.json") }
    }

    fn mentions(&self, items: &[Value]) {
        std::fs::write(&self.ingress, json!({ "items": items }).to_string()).unwrap();
    }

    fn pull_requests(&self, prs: &[Value]) {
        std::fs::write(&self.gh_answer, Value::from(prs.to_vec()).to_string()).unwrap();
    }

    fn set_env(&self) {
        std::env::set_var("BRIDGE_E2E_INGRESS", &self.ingress);
        std::env::set_var("BRIDGE_E2E_GH_ANSWER", &self.gh_answer);
        std::env::set_var("BRIDGE_E2E_GH_VIEW", &self.gh_view);
    }
}

#[test]
fn e12_event_replayed_after_daemon_restart_produces_no_second_run() {
    let _env = env_guard();
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    seed_data_dir(&data_dir);
    let files = EventFiles::new(fixture.path());
    let start = Utc::now();
    files.mentions(&[]);
    files.pull_requests(&[acme_pr(10, start - ChronoDuration::days(2))]);
    std::fs::write(&files.gh_view, json!({ "body": "Restart dedupe PR.", "labels": [], "additions": 4, "deletions": 1, "files": [] }).to_string()).unwrap();

    // 1. A real `bridged` process handles one Slack mention on its own loop,
    // then is killed with SIGKILL.
    let (process, mut rpc) = DaemonProcess::spawn(
        &data_dir,
        &[
            ("BRIDGE_E2E_INGRESS", &files.ingress),
            ("BRIDGE_E2E_GH_ANSWER", &files.gh_answer),
            ("BRIDGE_E2E_GH_VIEW", &files.gh_view),
            ("BRIDGE_WORKFLOW_TICK_MS", Path::new("500")),
        ],
    );
    let model = claude_model(&mut rpc);
    let slack_wf = save_and_approve(&mut rpc, json!({
        "name": "Restart Slack",
        "steps": [{ "harness": "claude", "model": model, "instructions": "Handle Slack mention." }],
        "trigger": { "kind": "event", "event": "slack_mention", "channel": "eng" },
        "files": "none",
        "grants": [{ "server": "claude.ai Slack", "read": true, "write": "never" }],
        "budget": budget(),
    }));
    let gh_wf = save_and_approve(&mut rpc, json!({
        "name": "Restart GitHub",
        "steps": [{ "harness": "claude", "model": model, "instructions": "Handle GitHub PR." }],
        "trigger": { "kind": "event", "event": "github_pull_request_opened", "repo": "acme/app" },
        "files": "none",
        "budget": budget(),
    }));
    // Delivered after approval, so it occurred after the workflow's anchor.
    let arrived = Utc::now() + ChronoDuration::seconds(1);
    let first_ping = eng_mention("300.1", "Priya", "first ping", arrived);
    files.mentions(std::slice::from_ref(&first_ping));
    refresh_until_arrived(&mut rpc, "slack", |item| item["channelId"] == json!("C-eng") && item["author"] == json!("Priya"));
    let first_slack = wait_succeeded_runs(&mut rpc, &slack_wf, 1);
    assert_eq!(first_slack[0]["triggerKind"], json!("event"));
    drop(process);
    drop(rpc);

    // 2. A new daemon on the same directory: the replayed mention starts
    // nothing, and a new pull request starts one run.
    files.set_env();
    let running = RunningDaemon::start(&data_dir);
    let mut rpc = running.rpc();
    let gh = bridge_core::workflow_events::SystemGh;
    assert_eq!(bridge_core::workflow_events::poll_github(&running.daemon.core, &gh, start).unwrap(), 0);
    files.pull_requests(&[acme_pr(11, Utc::now() + ChronoDuration::seconds(1)), acme_pr(10, start - ChronoDuration::days(2))]);
    let t_gh = Utc::now() + ChronoDuration::minutes(2);
    assert_eq!(bridge_core::workflow_events::poll_github(&running.daemon.core, &gh, t_gh).unwrap(), 1);
    let gh_fired = tick_at(&running.daemon, t_gh);
    assert_eq!(gh_fired.len(), 1);
    let gh_run = rpc.wait_run(&gh_wf, &gh_fired[0], "PR #11 run to finish", is_done);
    assert_eq!(gh_run["status"], json!("succeeded"), "{gh_run}");
    let replayed = rpc.call("connectors/connector_refresh", json!({ "family": "slack" }));
    assert_eq!(replayed["announced"], json!(0), "replayed Slack mention must not announce again: {replayed}");
    assert!(tick_at(&running.daemon, arrived + ChronoDuration::seconds(10)).is_empty(), "replayed Slack mention must not fire again");
    assert_eq!(rpc.runs(&slack_wf).len(), 1, "still exactly one Slack run after restart + replay");
    drop(rpc);
    running.stop();

    // 3. A third daemon: PR #11 polled again starts nothing, and a genuinely
    // new mention starts exactly one run, so dedupe is per event, not wedged.
    let running = RunningDaemon::start(&data_dir);
    let mut rpc = running.rpc();
    let later = t_gh + ChronoDuration::minutes(2);
    assert_eq!(bridge_core::workflow_events::poll_github(&running.daemon.core, &gh, later).unwrap(), 0, "PR #11 replayed after restart produces nothing");
    assert!(tick_at(&running.daemon, later).is_empty());
    assert_eq!(rpc.runs(&gh_wf).len(), 1, "still exactly one GitHub run after restart + replay");
    let newer = Utc::now() + ChronoDuration::seconds(1);
    files.mentions(&[first_ping, eng_mention("300.2", "Maya", "second ping after restart", newer)]);
    refresh_until_arrived(&mut rpc, "slack", |item| item["channelId"] == json!("C-eng") && item["author"] == json!("Maya"));
    let fired_after = tick_at(&running.daemon, newer + ChronoDuration::seconds(1));
    assert_eq!(fired_after.len(), 1, "new post-restart mention fires once");
    let second_run = rpc.wait_run(&slack_wf, &fired_after[0], "second Slack run to finish", is_done);
    assert_eq!(second_run["status"], json!("succeeded"), "{second_run}");
    assert_eq!(rpc.runs(&slack_wf).len(), 2, "exactly two total Slack runs (one per distinct mention)");
    running.stop();
}

#[test]
fn e13_an_n8n_export_imports_as_a_draft_that_saves_only_when_asked() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();

    let content = std::fs::read_to_string(fixtures().join("workflow-import/n8n-standup.json")).unwrap();
    let imported = rpc.call("workflows/draft_workflow_from_import", json!({ "content": content }));
    assert!(!imported.to_string().contains("CANARY"), "no planted secret crosses the wire: {imported}");
    assert_eq!(imported["format"], json!("n8n"));
    let drafts = imported["drafts"].as_array().unwrap();
    assert_eq!(drafts.len(), 1, "{imported}");
    assert_eq!(drafts[0]["sourceName"], json!("Daily standup digest"));
    let draft = &drafts[0]["draft"];
    let definition = draft["definition"].clone();
    assert_eq!(definition["trigger"], json!({ "kind": "schedule", "cron": "30 9 * * 1-5", "timezone": "Europe/London" }));
    // The fake `claude` holds Slack and Linear: GitHub is a note, not a grant.
    assert_eq!(definition["grants"], json!([{ "server": "claude.ai Slack", "read": false, "write": "ask" }]), "{definition}");
    let notes: Vec<&str> = draft["notes"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
    assert!(notes.iter().any(|note| note.contains("Connect GitHub in Claude first")), "{notes:?}");
    assert!(notes.iter().any(|note| note.contains("\"Format digest\" (Code) has no Bridge equivalent")), "{notes:?}");
    assert_eq!(rpc.call("workflows/list_workflows", Value::Null)["workflows"], json!([]), "an import saves nothing");

    let refused = rpc.request("workflows/draft_workflow_from_import", json!({ "content": "{\"name\": \"xoxb-CANARY0000000099-abcdefgh\", " })).unwrap_err();
    assert!(refused.to_string().contains("This isn't valid JSON"), "{refused}");
    assert!(!refused.to_string().contains("CANARY"), "{refused}");
    assert_eq!(rpc.call("workflows/list_workflows", Value::Null)["workflows"], json!([]));

    let saved = rpc.call("workflows/save_workflow", json!({ "definition": definition }));
    assert_eq!(saved["needsApproval"], true, "{saved}");
    assert_eq!(rpc.call("workflows/list_workflows", Value::Null)["workflows"].as_array().unwrap().len(), 1, "saved once the person saves");
    running.stop();
}

#[test]
fn e14_an_oversized_export_gets_an_import_error_and_keeps_the_connection() {
    fake_model();
    let fixture = tempfile::tempdir().unwrap();
    seed_data_dir(fixture.path());
    let running = RunningDaemon::start(fixture.path());
    let mut rpc = running.rpc();

    let mut export: Value = serde_json::from_str(
        &std::fs::read_to_string(fixtures().join("workflow-import/n8n-standup.json")).unwrap(),
    )
    .unwrap();
    // Just under the limit, with every byte escaped again in the request frame
    // (about 4 MiB on the wire): the frame still fits, so the core drafts it.
    export["staticData"] = json!({ "cachedData": "\\".repeat(1000 * 1024) });
    let fits = rpc.request(
        "workflows/draft_workflow_from_import",
        json!({ "content": export.to_string() }),
    );
    export["staticData"] = json!({ "cachedData": "x".repeat(2560 * 1024) });
    let result = rpc.request(
        "workflows/draft_workflow_from_import",
        json!({ "content": export.to_string() }),
    );
    let workflows = rpc.call("workflows/list_workflows", Value::Null);
    running.stop();

    let drafts = fits.expect("an export just under 2 MiB reaches the import");
    assert_eq!(drafts["drafts"].as_array().map(Vec::len), Some(1), "{drafts}");
    let error = result.expect_err("the daemon must refuse a 2.5 MiB export");
    let message = error["message"].as_str().unwrap();
    assert!(message.contains("larger than 2 MiB"), "{error}");
    assert!(message.contains("Export fewer workflows"), "{error}");
    assert_eq!(workflows["workflows"], json!([]));
}
