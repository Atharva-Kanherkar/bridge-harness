//! The `bridge` CLI.
//!
//! ```text
//! bridge exec --json --harness <id> [flags] "<prompt>"   run one turn, stream JSONL events
//!           [--wait finished,needsYou,...]               or wait server-side and exit by state
//! bridge exec --json [flags] --method <m> [--params <json>]
//!                                                        call one protocol method
//! bridge bench --json --candidates [--workspace <id>]     list the chats that can be replayed
//! bridge bench --json --harness <id> --model <id> --budget-cents <n>
//!           [--workspace <id>] [--limit <n>] [--effort <level>]
//!                                                        replay the newest of them and grade it
//! bridge learning run --database <bridge.db> --trigger <...>
//! bridge meter --json                                    print the menu-bar meter registry
//! bridge tokens [--database <path> | --data-dir <dir>]   print the token report
//!           [--cohort <orchestrator|direct> | --session <id>] [--since YYYY-MM-DD] [--top <n>] [--json]
//! ```
//!
//! `meter` is the `codexbar serve` equivalent for scripts: the static provider
//! registry (live vs planned) plus the adaptive cadence constants. Live quota
//! windows ride the account-usage event channel, not this command.
//!
//! `exec` is the CI one-shot: it attaches to a running daemon when one owns
//! the data directory, and otherwise hosts the runtime itself for exactly the
//! duration of the command — CI never keeps a user daemon alive. Every event
//! and result is a JSON line on stdout; diagnostics go to stderr. The
//! `--timeout` budget covers the whole command, setup calls included.
//!
//! `bench` connects the same way. It prints the estimate, then a line for each
//! step of each chat, then the finished run. It spends real tokens up to
//! `--budget-cents`, and cancels the run when its `--timeout` is over.

use bridge_client::{ClientError, DaemonClient, Endpoint, SessionEventStream};
use bridge_core::token_report::{self, Cohort, NaiveDate, ReportOptions};
use bridge_protocol::MethodName;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant};

/// After `turn.completed`, how long to keep draining for a trailing failure
/// event — some providers report the turn's failure only after completing it.
const FAILURE_GRACE: Duration = Duration::from_secs(2);

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("exec") => exec(&args[1..]),
        Some("bench") => bench(&args[1..]),
        Some("learning") if args.get(1).map(String::as_str) == Some("run") => {
            learning_run(&args[2..])
        }
        Some("meter") => meter(&args[1..]),
        Some("status") => status(&args[1..]),
        Some("sessions") => sessions(&args[1..]),
        Some("approval") => approval(&args[1..]),
        Some("tokens") => tokens(&args[1..]),
        _ => {
            eprintln!(
                "usage:\n  bridge exec --json [--data-dir <dir>] [--timeout <secs>] \
                 (--harness <id> [--model <id>] [--wait <states>] \"<prompt>\" | --method <name> [--params <json>])\n  \
                 {BENCH_USAGE}\n  \
                 bridge learning run --database <bridge.db> --trigger \
                 <manual|in-app|codex:ID|claude:ID|opencode:ID> [--credential-ref <reference>]\n  \
                 bridge meter --json\n  \
                 bridge status --json [--watch] [--data-dir <dir>]\n  \
                 bridge sessions --json [--data-dir <dir>]\n  \
                 bridge approval <allow-once|allow-session|decline> <sessionId> <eventId> [--data-dir <dir>]\n  \
                 {TOKENS_USAGE}"
            );
            ExitCode::from(2)
        }
    }
}

// --- meter --------------------------------------------------------------------

/// Print the static meter registry as JSON: live vs planned providers plus the
/// adaptive cadence constants CodexBar's `codexbar serve` exposes for bars.
fn meter(args: &[String]) -> ExitCode {
    if args != ["--json"] {
        eprintln!("usage:\n  bridge meter --json");
        return ExitCode::from(2);
    }
    match serde_json::to_string_pretty(&bridge_core::meter::registry_snapshot()) {
        Ok(document) => {
            println!("{document}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("bridge meter: {error}");
            ExitCode::from(1)
        }
    }
}

// --- status, sessions, approval -------------------------------------------------
//
// Read-mostly commands for desktop surfaces such as the Omarchy bar. They
// attach to a running `bridged` and never host one: a bar polling for counts
// must not boot the whole runtime when Bridge is closed.

/// The data dir the desktop app uses by default, so these commands need no
/// flags when run from a bar or a launcher.
fn default_data_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("BRIDGE_DATA_DIR") {
        return Some(PathBuf::from(dir));
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    if cfg!(target_os = "macos") {
        return Some(home.join("Library/Application Support/dev.bridge.deck"));
    }
    let base = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".local/share"));
    Some(base.join("dev.bridge.deck"))
}

#[derive(Debug, PartialEq, Eq)]
struct SurfaceFlags {
    data_dir: PathBuf,
    watch: bool,
    positional: Vec<String>,
}

fn parse_surface_flags(args: &[String], allow_watch: bool) -> Result<SurfaceFlags, String> {
    let mut data_dir = None;
    let mut watch = false;
    let mut json = false;
    let mut positional = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--json" => json = true,
            "--watch" if allow_watch => watch = true,
            "--data-dir" => data_dir = Some(PathBuf::from(iter.next().ok_or("--data-dir requires a value")?)),
            other if other.starts_with("--") => return Err(format!("unknown flag {other}")),
            other => positional.push(other.to_owned()),
        }
    }
    if !json && positional.is_empty() {
        return Err("pass --json".into());
    }
    let data_dir = data_dir.or_else(default_data_dir).ok_or("--data-dir is required (or set BRIDGE_DATA_DIR)")?;
    Ok(SurfaceFlags { data_dir, watch, positional })
}

fn attach(data_dir: &Path) -> Option<DaemonClient> {
    let endpoint = Endpoint::for_data_dir(data_dir).ok()?;
    DaemonClient::connect_with_timeout(&endpoint, bridge_client::DEFAULT_CONNECT_TIMEOUT).ok()
}

/// Statuses that mean an agent is busy, and the one that means it waits on you.
const WORKING: &[&str] = &["working", "starting", "resuming", "checkpointing"];

/// The fleet summary a bar shows. Only live sessions count.
fn summarize(state: &Value) -> Value {
    let live: Vec<&Value> = state["sessions"]
        .as_array()
        .map(|sessions| sessions.iter().filter(|session| session["endedAt"].is_null()).collect())
        .unwrap_or_default();
    let status = |session: &Value| session["status"].as_str().unwrap_or_default().to_owned();
    let working = live.iter().filter(|session| WORKING.contains(&status(session).as_str())).count();
    let waiting = live.iter().filter(|session| status(session) == "waiting").count();
    let sessions: Vec<Value> = live
        .iter()
        .filter(|session| WORKING.contains(&status(session).as_str()) || status(session) == "waiting")
        .map(|session| json!({
            "id": session["id"],
            "label": session["title"].as_str().filter(|title| !title.is_empty()).unwrap_or(session["label"].as_str().unwrap_or_default()),
            "harness": session["harness"],
            "status": session["status"],
            "parentSessionId": session["parentSessionId"],
        }))
        .collect();
    json!({ "running": true, "working": working, "waiting": waiting, "sessions": sessions })
}

fn stopped_summary() -> Value {
    json!({ "running": false, "working": 0, "waiting": 0, "sessions": [] })
}

fn fetch_summary(client: &DaemonClient) -> Option<Value> {
    client.call(MethodName::GetState, None).ok().map(|state| summarize(&state))
}

fn status(args: &[String]) -> ExitCode {
    let flags = match parse_surface_flags(args, true) {
        Ok(flags) => flags,
        Err(message) => {
            eprintln!("bridge status: {message}");
            return ExitCode::from(2);
        }
    };
    if !flags.watch {
        let summary = attach(&flags.data_dir).and_then(|client| fetch_summary(&client)).unwrap_or_else(stopped_summary);
        emit(&summary);
        return ExitCode::SUCCESS;
    }
    // Watch: one line per change. Re-query on every daemon notification,
    // and every few seconds regardless, so a missed event only delays.
    let mut last: Option<Value> = None;
    let mut publish = |summary: Value| {
        if last.as_ref() != Some(&summary) {
            emit(&summary);
            last = Some(summary);
        }
    };
    loop {
        let Some(client) = attach(&flags.data_dir) else {
            publish(stopped_summary());
            std::thread::sleep(Duration::from_secs(5));
            continue;
        };
        let notifications = client.subscribe();
        loop {
            match fetch_summary(&client) {
                Some(summary) => publish(summary),
                None => break,
            }
            let _ = notifications.recv_timeout(Duration::from_secs(5));
            // Coalesce a burst (a streaming turn) into one re-query.
            while notifications.recv_timeout(Duration::from_millis(150)).is_ok() {}
        }
        publish(stopped_summary());
    }
}

fn sessions(args: &[String]) -> ExitCode {
    let flags = match parse_surface_flags(args, false) {
        Ok(flags) => flags,
        Err(message) => {
            eprintln!("bridge sessions: {message}");
            return ExitCode::from(2);
        }
    };
    let Some(client) = attach(&flags.data_dir) else {
        eprintln!("bridge sessions: Bridge is not running");
        return ExitCode::FAILURE;
    };
    match client.call(MethodName::GetState, None) {
        Ok(state) => {
            emit(&state["sessions"]);
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("bridge sessions: {error}");
            ExitCode::FAILURE
        }
    }
}

/// `allow-once` / `allow-session` / `decline` to the wire's decision names.
fn approval_decision(action: &str) -> Option<&'static str> {
    match action {
        "allow-once" => Some("accept"),
        "allow-session" => Some("acceptForSession"),
        "decline" => Some("decline"),
        _ => None,
    }
}

/// Resolve one approval through the same method the in-app button calls, so
/// the policy engine stays the only authority and a second resolution of the
/// same approval comes back as `alreadyResolved` rather than acting twice.
fn approval(args: &[String]) -> ExitCode {
    let flags = match parse_surface_flags(args, false) {
        Ok(flags) => flags,
        Err(message) => {
            eprintln!("bridge approval: {message}");
            return ExitCode::from(2);
        }
    };
    let [action, session_id, event_id] = flags.positional.as_slice() else {
        eprintln!("usage: bridge approval <allow-once|allow-session|decline> <sessionId> <eventId>");
        return ExitCode::from(2);
    };
    let (Some(decision), Ok(event_id)) = (approval_decision(action), event_id.parse::<i64>()) else {
        eprintln!("usage: bridge approval <allow-once|allow-session|decline> <sessionId> <eventId>");
        return ExitCode::from(2);
    };
    let Some(client) = attach(&flags.data_dir) else {
        eprintln!("bridge approval: Bridge is not running");
        return ExitCode::FAILURE;
    };
    let params = json!({ "sessionId": session_id, "eventId": event_id, "decision": decision });
    match client.call(MethodName::ResolveApproval, Some(params)) {
        Ok(result) => {
            emit(&result);
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("bridge approval: {error}");
            ExitCode::FAILURE
        }
    }
}

// --- exec ---------------------------------------------------------------------

#[derive(Debug)]
struct ExecFlags {
    data_dir: PathBuf,
    harness: Option<String>,
    model: Option<String>,
    timeout: Duration,
    method: Option<String>,
    params: Option<Value>,
    prompt: Option<String>,
    /// `sessions/wait` states, in wire spelling, for `--wait`.
    wait: Option<Vec<String>>,
}

/// `--wait finished,needs_you` to wire states. `needs_you` and `needsYou`
/// both read as the request state.
fn parse_wait_states(value: &str) -> Result<Vec<String>, String> {
    let states: Vec<String> = value
        .split(',')
        .map(str::trim)
        .filter(|state| !state.is_empty())
        .map(|state| match state {
            "finished" | "failed" | "idle" => Ok(state.to_owned()),
            "needs_you" | "needsYou" | "needs-you" => Ok("needsYou".to_owned()),
            other => Err(format!("--wait takes finished, failed, needs_you or idle, not {other}")),
        })
        .collect::<Result<_, _>>()?;
    if states.is_empty() {
        return Err("--wait needs at least one state".into());
    }
    Ok(states)
}

/// `bridge exec --wait` exit codes: 0 finished or idle, 3 waiting on the
/// person, 1 failed or nothing matched. A timeout is an error, also 1.
fn wait_exit_code(state: &str, matched: bool) -> u8 {
    match (state, matched) {
        ("finished" | "idle", true) => 0,
        ("needsYou", true) => 3,
        _ => 1,
    }
}

fn parse_exec_flags(args: &[String]) -> Result<ExecFlags, String> {
    let mut data_dir: Option<PathBuf> = None;
    let mut harness = None;
    let mut model = None;
    let mut timeout = Duration::from_secs(600);
    let mut json = false;
    let mut method = None;
    let mut params = None;
    let mut prompt = None;
    let mut wait = None;
    let mut iter = args.iter();
    while let Some(flag) = iter.next() {
        let mut value = |flag: &str| {
            iter.next().cloned().ok_or_else(|| format!("{flag} requires a value"))
        };
        match flag.as_str() {
            "--json" => json = true,
            "--data-dir" => data_dir = Some(PathBuf::from(value("--data-dir")?)),
            "--harness" => harness = Some(value("--harness")?),
            "--model" => model = Some(value("--model")?),
            "--timeout" => {
                timeout = Duration::from_secs(
                    value("--timeout")?
                        .parse()
                        .map_err(|_| "--timeout must be a number of seconds".to_owned())?,
                )
            }
            "--method" => method = Some(value("--method")?),
            "--wait" => wait = Some(parse_wait_states(&value("--wait")?)?),
            "--params" => {
                params = Some(
                    serde_json::from_str(&value("--params")?)
                        .map_err(|error| format!("--params must be JSON: {error}"))?,
                )
            }
            other if !other.starts_with("--") && prompt.is_none() => {
                prompt = Some(other.to_owned())
            }
            other => return Err(format!("unknown flag {other}")),
        }
    }
    let data_dir = data_dir
        .or_else(|| std::env::var_os("BRIDGE_DATA_DIR").map(PathBuf::from))
        .ok_or("--data-dir is required (or set BRIDGE_DATA_DIR)")?;
    if !json {
        return Err("exec emits JSON lines; pass --json explicitly".into());
    }
    match (&method, &prompt) {
        (None, None) => return Err("pass a prompt, or --method for a single call".into()),
        (None, Some(_)) if harness.is_none() => {
            return Err(
                "prompt mode needs --harness naming an available structured adapter \
                 (see health/health adapters)"
                    .into(),
            )
        }
        _ => {}
    }
    if wait.is_some() && method.is_some() {
        return Err("--wait goes with a prompt; for a single call use --method sessions/wait".into());
    }
    Ok(ExecFlags { data_dir, harness, model, timeout, method, params, prompt, wait })
}

/// `--wait`: start the chat, pin the ledger, send, and let the daemon wait.
/// The pin is read before the send, so the turn it sends is the one waited
/// for, with no race against a fast turn.
fn exec_turn_and_wait(client: &DaemonClient, session_id: &str, prompt: &str, until: &[String], budget: &Budget) -> Result<ExitCode, String> {
    budget.call(client, MethodName::StartChat, Some(json!({"sessionId": session_id})))?;
    let page = budget.call(client, MethodName::ListAttention, Some(json!({"limit": 1})))?;
    let pin = page["latestSequence"].as_i64().unwrap_or(0);
    budget.call(client, MethodName::SendTurn, Some(json!({"sessionId": session_id, "text": prompt})))?;
    let timeout_ms = budget.remaining()?.as_millis() as u64;
    let result = budget.call(
        client,
        MethodName::Wait,
        Some(json!({"sessionId": session_id, "until": until, "timeoutMs": timeout_ms, "afterSequence": pin})),
    )?;
    emit(&json!({"type": "exec.wait", "sessionId": session_id, "result": result}));
    let state = result["state"].as_str().unwrap_or("");
    let matched = result["matched"].as_bool().unwrap_or(false);
    Ok(ExitCode::from(wait_exit_code(state, matched)))
}

/// The whole command's time budget, shared by every call.
struct Budget {
    deadline: Instant,
}

impl Budget {
    fn new(timeout: Duration) -> Budget {
        Budget { deadline: Instant::now() + timeout }
    }

    fn deadline(&self) -> Instant {
        self.deadline
    }

    fn remaining(&self) -> Result<Duration, String> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("the --timeout budget is exhausted".into());
        }
        Ok(remaining)
    }

    fn call(
        &self,
        client: &DaemonClient,
        method: MethodName,
        params: Option<Value>,
    ) -> Result<Value, String> {
        client
            .call_with_timeout(method, params, self.remaining()?)
            .map_err(|error| format!("{}: {error}", method.as_str()))
    }
}

/// The daemon this exec talks to: an existing one, or one it hosts itself for
/// the duration of the command.
enum ExecHost {
    Attached,
    SelfHosted { daemon: std::sync::Arc<bridged::Daemon>, accept_loop: std::thread::JoinHandle<()> },
}

impl ExecHost {
    fn finish(self) {
        if let ExecHost::SelfHosted { daemon, accept_loop } = self {
            daemon
                .state
                .shutting_down
                .store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = accept_loop.join();
            // Graceful shutdown stops any adapter this one-shot started.
            daemon.shutdown(bridged::DEFAULT_DRAIN_TIMEOUT);
        }
    }
}

fn connect_or_host(data_dir: &Path, budget: &Budget) -> Result<(ExecHost, DaemonClient), String> {
    // A running daemon owns the directory: attach.
    if let Ok(endpoint) = Endpoint::for_data_dir(data_dir) {
        if let Ok(client) = DaemonClient::connect_with_timeout(
            &endpoint,
            budget.remaining()?.min(bridge_client::DEFAULT_CONNECT_TIMEOUT),
        ) {
            return Ok((ExecHost::Attached, client));
        }
    }
    // Otherwise host the runtime one-shot. The lease arbitrates the race:
    // losing it means someone else owns the directory — report who.
    let (daemon, listener) = bridged::Daemon::start(bridged::DaemonConfig {
        data_dir: data_dir.to_path_buf(),
        socket_path: None,
        health_addr: None,
        browser_extension_path: default_browser_extension(),
        handshake_timeout: bridged::DEFAULT_HANDSHAKE_TIMEOUT,
    })
    .map_err(|error| error.to_string())?;
    let daemon = std::sync::Arc::new(daemon);
    let serve_daemon = daemon.clone();
    let accept_loop = std::thread::Builder::new()
        .name("bridge-exec-daemon".into())
        .spawn(move || {
            let _ = bridged::serve(&serve_daemon, listener);
        })
        .expect("exec daemon thread spawns");
    let endpoint = Endpoint::for_data_dir(data_dir).map_err(|error| error.to_string())?;
    let client = DaemonClient::connect_with_timeout(
        &endpoint,
        budget.remaining()?.min(bridge_client::DEFAULT_CONNECT_TIMEOUT),
    )
    .map_err(|error| error.to_string())?;
    Ok((ExecHost::SelfHosted { daemon, accept_loop }, client))
}

fn default_browser_extension() -> PathBuf {
    std::env::var_os("BRIDGE_BROWSER_EXTENSION")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../browser-extension")
        })
}

fn emit(line: &Value) {
    println!("{line}");
}

fn exec(args: &[String]) -> ExitCode {
    let flags = match parse_exec_flags(args) {
        Ok(flags) => flags,
        Err(message) => {
            eprintln!("bridge exec: {message}");
            return ExitCode::from(2);
        }
    };
    let budget = Budget::new(flags.timeout);
    let (host, client) = match connect_or_host(&flags.data_dir, &budget) {
        Ok(connected) => connected,
        Err(message) => {
            eprintln!("bridge exec: {message}");
            return ExitCode::FAILURE;
        }
    };
    let outcome = if let Some(method) = &flags.method {
        exec_method(&client, method, flags.params.clone(), &budget)
    } else {
        exec_turn(&client, &flags, &budget)
    };
    drop(client);
    host.finish();
    match outcome {
        Ok(code) => code,
        Err(message) => {
            eprintln!("bridge exec: {message}");
            ExitCode::FAILURE
        }
    }
}

/// One method call, result on stdout.
fn exec_method(
    client: &DaemonClient,
    method: &str,
    params: Option<Value>,
    budget: &Budget,
) -> Result<ExitCode, String> {
    match client.call_raw(method, params, budget.remaining()?) {
        Ok(result) => {
            emit(&json!({"type": "result", "method": method, "result": result}));
            Ok(ExitCode::SUCCESS)
        }
        Err(ClientError::Rpc(error)) => {
            emit(&json!({
                "type": "error",
                "method": method,
                "code": error.code,
                "message": error.message,
                "data": error.data,
            }));
            Ok(ExitCode::FAILURE)
        }
        Err(error) => Err(error.to_string()),
    }
}

/// Whether a `turn.completed` event itself reports the turn as failed.
fn completed_turn_failed(payload: &Value) -> bool {
    payload["status"].as_str() == Some("failed")
}

/// Whether an event is a trailing turn failure (providers may report failure
/// after completing the turn).
fn is_failure_event(payload: &Value) -> bool {
    payload["kind"].as_str() == Some("error") && payload["status"].as_str() == Some("failed")
}

/// Codex-exec style: create a chat, run one turn, stream its durable events
/// as JSON lines until the turn completes.
fn exec_turn(client: &DaemonClient, flags: &ExecFlags, budget: &Budget) -> Result<ExitCode, String> {
    let prompt = flags.prompt.as_deref().expect("checked in parse");
    let harness = flags.harness.as_deref().expect("checked in parse");

    // The harness must be an available structured adapter — anything else
    // fails after creating a stray session; fail before instead.
    let health = budget.call(client, MethodName::Health, None)?;
    let adapter = health["adapters"]
        .as_array()
        .and_then(|adapters| {
            adapters
                .iter()
                .find(|adapter| adapter["id"].as_str() == Some(harness))
        })
        .cloned();
    match adapter {
        Some(adapter) if adapter["available"].as_bool() == Some(true) => {}
        other => {
            let available: Vec<String> = health["adapters"]
                .as_array()
                .map(|adapters| {
                    adapters
                        .iter()
                        .filter(|adapter| adapter["available"].as_bool() == Some(true))
                        .filter_map(|adapter| adapter["id"].as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            return Err(format!(
                "harness {harness} is {} — available structured adapters: [{}]",
                if other.is_none() { "not a structured adapter" } else { "not available" },
                available.join(", "),
            ));
        }
    }

    let mut create = json!({"harness": harness, "title": "bridge exec"});
    if let Some(model) = &flags.model {
        create["model"] = json!(model);
    }
    let created = budget.call(client, MethodName::CreateChatId, Some(create))?;
    let created: bridge_protocol::messages::CreateChatIdResult = serde_json::from_value(created)
        .map_err(|error| format!("invalid chat creation result: {error}"))?;
    let session_id = created.session_id;
    emit(&json!({"type": "session", "sessionId": session_id, "harness": harness}));

    if let Some(until) = &flags.wait {
        return exec_turn_and_wait(client, &session_id, prompt, until, budget);
    }

    // Subscribe from cursor 0 before starting, so nothing between start and
    // first poll can be missed; the stream discards replayed duplicates.
    let mut events = SessionEventStream::new(client, session_id.clone(), 0)
        .map_err(|error| error.to_string())?;
    budget.call(client, MethodName::StartChat, Some(json!({"sessionId": session_id})))?;
    budget.call(
        client,
        MethodName::SendTurn,
        Some(json!({"sessionId": session_id, "text": prompt})),
    )?;

    loop {
        match events.next(budget.deadline()).map_err(|error| error.to_string())? {
            None => {
                emit(&json!({
                    "type": "exec.timeout",
                    "sessionId": session_id,
                    "cursor": events.cursor(),
                }));
                // Best-effort domain interrupt for the still-running turn; a
                // failure to interrupt is reported, not swallowed.
                if let Err(error) = client.call_with_timeout(
                    MethodName::InterruptTurn,
                    Some(json!({"sessionId": session_id})),
                    Duration::from_secs(10),
                ) {
                    eprintln!("bridge exec: interrupt after timeout failed: {error}");
                }
                return Ok(ExitCode::from(3));
            }
            Some(event) => {
                emit(&event.payload);
                if is_failure_event(&event.payload) {
                    return finish_turn(&session_id, &events, "failed");
                }
                if event.payload["kind"].as_str() == Some("turn.completed") {
                    if completed_turn_failed(&event.payload) {
                        return finish_turn(&session_id, &events, "failed");
                    }
                    // Some providers complete the turn, then report its
                    // failure: drain a short grace window, then let the
                    // session's own status settle it.
                    let grace = Instant::now() + FAILURE_GRACE;
                    while let Some(trailing) =
                        events.next(grace).map_err(|error| error.to_string())?
                    {
                        emit(&trailing.payload);
                        if is_failure_event(&trailing.payload) {
                            return finish_turn(&session_id, &events, "failed");
                        }
                    }
                    let state = budget.call(client, MethodName::GetState, None)?;
                    let failed = state["sessions"]
                        .as_array()
                        .and_then(|sessions| {
                            sessions
                                .iter()
                                .find(|session| session["id"].as_str() == Some(&session_id))
                        })
                        .is_some_and(|session| session["status"].as_str() == Some("failed"));
                    return finish_turn(
                        &session_id,
                        &events,
                        if failed { "failed" } else { "completed" },
                    );
                }
            }
        }
    }
}

/// Emit the summary and translate the outcome to an exit code. The session is
/// deliberately left alone: an attached daemon owns it (it appears in the app
/// like any chat), and a self-hosted run stops adapters on shutdown — the
/// interactive `stop_session` checkpoint flow is not a one-shot's business.
fn finish_turn(
    session_id: &str,
    events: &SessionEventStream,
    status: &str,
) -> Result<ExitCode, String> {
    emit(&json!({
        "type": "exec.completed",
        "sessionId": session_id,
        "status": status,
        "cursor": events.cursor(),
    }));
    Ok(if status == "failed" { ExitCode::FAILURE } else { ExitCode::SUCCESS })
}

// --- learning run (unchanged behavior, re-homed off the Tauri crate) ----------

// --- bench --------------------------------------------------------------------

const BENCH_USAGE: &str = "bridge bench --json [--data-dir <dir>] [--workspace <id>] \
    (--candidates | --harness <id> --model <id> --budget-cents <n> [--effort <level>] [--limit <n>] [--timeout <secs>])";
const BENCH_POLL: Duration = Duration::from_secs(1);

#[derive(Debug, PartialEq)]
struct BenchFlags {
    data_dir: PathBuf,
    workspace: Option<String>,
    timeout: Duration,
    /// Absent when only the candidates are wanted.
    start: Option<BenchStart>,
}

#[derive(Debug, PartialEq)]
struct BenchStart {
    harness: String,
    model: String,
    effort: Option<String>,
    budget_cents: u32,
    limit: usize,
}

fn parse_bench_flags(args: &[String]) -> Result<BenchFlags, String> {
    let (mut data_dir, mut workspace, mut harness, mut model, mut effort) = (None, None, None, None, None);
    let (mut budget, mut limit) = (None, 5usize);
    let mut timeout = Duration::from_secs(4 * 60 * 60);
    let (mut json, mut candidates) = (false, false);
    let mut iter = args.iter();
    while let Some(flag) = iter.next() {
        let mut number = |flag: &str| flag_value(&mut iter, flag)?.parse::<u32>().map_err(|_| format!("{flag} must be a whole number"));
        match flag.as_str() {
            "--json" => json = true,
            "--candidates" => candidates = true,
            "--budget-cents" => budget = Some(number(flag)?),
            "--limit" => limit = number(flag)? as usize,
            "--timeout" => timeout = Duration::from_secs(number(flag)?.into()),
            "--data-dir" => data_dir = Some(PathBuf::from(flag_value(&mut iter, flag)?)),
            "--workspace" => workspace = Some(flag_value(&mut iter, flag)?.to_owned()),
            "--harness" => harness = Some(flag_value(&mut iter, flag)?.to_owned()),
            "--model" => model = Some(flag_value(&mut iter, flag)?.to_owned()),
            "--effort" => effort = Some(flag_value(&mut iter, flag)?.to_owned()),
            other => return Err(format!("unknown flag {other}")),
        }
    }
    let data_dir = data_dir
        .or_else(|| std::env::var_os("BRIDGE_DATA_DIR").map(PathBuf::from))
        .ok_or("--data-dir is required (or set BRIDGE_DATA_DIR)")?;
    if !json {
        return Err("bench emits JSON lines; pass --json explicitly".into());
    }
    if limit == 0 {
        return Err("--limit must be at least 1".into());
    }
    let start = match (candidates, harness, model, budget) {
        (true, None, None, None) => None,
        (false, Some(harness), Some(model), Some(budget_cents)) => Some(BenchStart { harness, model, effort, budget_cents, limit }),
        (true, ..) => return Err("--candidates only lists; leave out --harness, --model and --budget-cents".into()),
        _ => return Err("a run needs --harness, --model and --budget-cents; --candidates lists the chats it would use".into()),
    };
    Ok(BenchFlags { data_dir, workspace, timeout, start })
}

fn bench(args: &[String]) -> ExitCode {
    let flags = match parse_bench_flags(args) {
        Ok(flags) => flags,
        Err(message) => {
            eprintln!("bridge bench: {message}\nusage: {BENCH_USAGE}");
            return ExitCode::from(2);
        }
    };
    let budget = Budget::new(flags.timeout);
    let outcome = connect_or_host(&flags.data_dir, &budget).and_then(|(host, client)| {
        let outcome = bench_run(&client, &flags, &budget);
        drop(client);
        host.finish();
        outcome
    });
    outcome.unwrap_or_else(|message| {
        eprintln!("bridge bench: {message}");
        ExitCode::FAILURE
    })
}

/// What changed about each chat since `seen`, oldest first.
fn bench_steps(detail: &Value, seen: &mut HashMap<String, Value>) -> Vec<Value> {
    let results = detail["results"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut steps = Vec::new();
    for result in results {
        // Cost and time move while an agent works, so they are not a step.
        let step = json!([result["phase"], result["verdict"], result["tier"], result["error"]]);
        let id = result["task"]["taskId"].as_str().unwrap_or_default().to_owned();
        if result["phase"] != "queued" && seen.insert(id, step.clone()).as_ref() != Some(&step) {
            steps.push(json!({
                "type": "bench.task",
                "taskId": result["task"]["taskId"],
                "title": result["task"]["title"],
                "family": result["task"]["family"],
                "harness": detail["run"]["harness"],
                "model": detail["run"]["model"],
                "phase": result["phase"],
                "verdict": result["verdict"],
                "tier": result["tier"],
                "costMicrousd": result["costMicrousd"],
                "wallMs": result["wallMs"],
                "error": result["error"],
            }));
        }
    }
    steps
}

fn bench_run(client: &DaemonClient, flags: &BenchFlags, budget: &Budget) -> Result<ExitCode, String> {
    let found = budget.call(client, MethodName::BenchCandidates, Some(json!({"workspaceId": flags.workspace})))?;
    let Some(start) = &flags.start else {
        emit(&json!({"type": "bench.candidates", "result": found}));
        return Ok(ExitCode::SUCCESS);
    };
    let tasks: Vec<&Value> = found["tasks"].as_array().into_iter().flatten().take(start.limit).map(|task| &task["taskId"]).collect();
    if tasks.is_empty() {
        return Err("no chat here can be replayed; --candidates says why".into());
    }
    let params = json!({"taskIds": tasks, "harness": start.harness, "model": start.model});
    let estimate = budget.call(client, MethodName::BenchEstimate, Some(params.clone()))?;
    emit(&json!({"type": "bench.estimate", "tasks": tasks.len(), "result": estimate}));
    let mut params = params;
    params["effort"] = json!(start.effort);
    params["budgetCents"] = json!(start.budget_cents);
    let started = budget.call(client, MethodName::StartBench, Some(params))?;
    let run = json!({"runId": started["run"]["runId"]});
    emit(&json!({"type": "bench.started", "runId": run["runId"]}));
    let mut seen = HashMap::new();
    loop {
        let detail = match budget.call(client, MethodName::BenchRun, Some(run.clone())) {
            Ok(detail) => detail,
            Err(message) => {
                // Nobody is left to read the result, so stop paying for it.
                return Err(match client.call_with_timeout(MethodName::CancelBench, Some(run), Duration::from_secs(10)) {
                    Ok(_) => message,
                    Err(cancel) => format!("{message} The benchmark may still be running: {cancel}"),
                });
            }
        };
        bench_steps(&detail, &mut seen).iter().for_each(emit);
        if detail["run"]["status"] != "running" {
            emit(&json!({"type": "bench.run", "result": detail["run"]}));
            return Ok(if detail["run"]["status"] == "completed" { ExitCode::SUCCESS } else { ExitCode::FAILURE });
        }
        std::thread::sleep(BENCH_POLL);
    }
}

fn learning_run(args: &[String]) -> ExitCode {
    let value_after = |flag: &str| {
        args.iter()
            .position(|value| value == flag)
            .and_then(|index| args.get(index + 1))
            .cloned()
    };
    let Some(database) = value_after("--database")
        .or_else(|| std::env::var("BRIDGE_DB").ok())
        .map(PathBuf::from)
    else {
        eprintln!(
            "usage: bridge learning run --database <bridge.db> --trigger \
             <manual|in-app|codex:ID|claude:ID|opencode:ID> [--credential-ref <reference>]"
        );
        return ExitCode::from(2);
    };
    let trigger = value_after("--trigger").unwrap_or_else(|| "manual".into());
    let credential_ref = value_after("--credential-ref");
    match bridge_core::learning_job::run_database(&database, &trigger, credential_ref.as_deref()) {
        Ok(run) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&run).expect("learning run should serialize")
            );
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("Bridge learning run failed: {error}");
            ExitCode::FAILURE
        }
    }
}

// --- tokens -------------------------------------------------------------------
//
// An offline report of the main-window tokens of each chat. It opens the
// database read-only and never attaches to a daemon.

const TOKENS_USAGE: &str = "bridge tokens [--database <path> | --data-dir <dir>] \
    [--cohort <orchestrator|direct> | --session <id>] [--since YYYY-MM-DD] [--top <n>] [--json]\n\
    Use --database <path> to report on a backup copy.\n\
    Each flag may appear once. With --session, Bridge infers the cohort and skips recency filtering.";

#[derive(Debug, PartialEq)]
struct TokensFlags {
    database: PathBuf,
    uses_default_database: bool,
    options: ReportOptions,
    json: bool,
}

/// The value after `flag`, or a usage error.
fn flag_value<'a>(iter: &mut std::slice::Iter<'a, String>, flag: &str) -> Result<&'a str, String> {
    iter.next()
        .map(String::as_str)
        .filter(|value| !value.is_empty() && !value.starts_with("--"))
        .ok_or_else(|| format!("{flag} needs a value"))
}

/// Parses the flags of `bridge tokens`. Each error is a usage error.
fn parse_tokens_flags(args: &[String], today: NaiveDate) -> Result<TokensFlags, String> {
    let mut database: Option<PathBuf> = None;
    let mut options = ReportOptions {
        cohort: Cohort::Orchestrator,
        since: token_report::default_since(today),
        top: 10,
        session: None,
    };
    let mut json = false;
    let mut seen = HashSet::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let flag = arg.as_str();
        if !seen.insert(flag) {
            return Err(format!("pass {flag} once"));
        }
        match flag {
            "--json" => json = true,
            "--database" | "--data-dir" => {
                let value = PathBuf::from(flag_value(&mut iter, flag)?);
                if database.is_some() {
                    return Err("pass one database flag: --database or --data-dir".into());
                }
                database = Some(if flag == "--data-dir" { value.join("bridge.db") } else { value });
            }
            "--cohort" => {
                let value = flag_value(&mut iter, flag)?;
                options.cohort = Cohort::parse(value)
                    .ok_or_else(|| format!("unknown cohort {value}: use orchestrator or direct"))?;
            }
            "--since" => {
                options.since = token_report::parse_since(flag_value(&mut iter, flag)?).map_err(|error| error.to_string())?;
            }
            "--top" => {
                let value = flag_value(&mut iter, flag)?;
                options.top = value
                    .parse::<usize>()
                    .ok()
                    .filter(|top| *top > 0)
                    .ok_or_else(|| format!("--top needs a whole number above 0, not {value}"))?;
            }
            "--session" => options.session = Some(flag_value(&mut iter, flag)?.to_owned()),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    if options.session.is_some() && seen.contains("--cohort") {
        return Err("--cohort and --session conflict".into());
    }
    let uses_default_database = database.is_none();
    let database = match database {
        Some(database) => database,
        None => default_data_dir()
            .map(|dir| dir.join("bridge.db"))
            .ok_or("pass --database or --data-dir, or set BRIDGE_DATA_DIR")?,
    };
    Ok(TokensFlags {
        database,
        uses_default_database,
        options,
        json,
    })
}

/// The output of `bridge tokens`, or an exit code and a message for stderr.
fn run_tokens(args: &[String]) -> Result<String, (u8, String)> {
    let flags = parse_tokens_flags(args, token_report::utc_today())
        .map_err(|error| (2, format!("bridge tokens: {error}\nusage:\n  {TOKENS_USAGE}")))?;
    if flags.uses_default_database {
        eprintln!(
            "bridge tokens: using the default database at {}. Use --database <path> to report on a backup copy. A report on a live database can delay WAL checkpoints.",
            flags.database.display(),
        );
    }
    let failed = |error: bridge_core::BridgeError| (1, format!("bridge tokens: {error}"));
    let db = token_report::open_read_only(&flags.database).map_err(failed)?;
    let report = token_report::report(&db, &flags.options).map_err(failed)?;
    if flags.json {
        token_report::render_json(&report).map(|json| json + "\n").map_err(failed)
    } else {
        Ok(token_report::render_markdown(&report))
    }
}

fn tokens(args: &[String]) -> ExitCode {
    match run_tokens(args) {
        Ok(output) => {
            print!("{output}");
            ExitCode::SUCCESS
        }
        Err((code, message)) => {
            eprintln!("{message}");
            ExitCode::from(code)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|value| value.to_string()).collect()
    }

    fn parse_test_flags(list: &[&str]) -> Result<TokensFlags, String> {
        let today = NaiveDate::from_ymd_opt(2026, 1, 31).unwrap();
        parse_tokens_flags(&strings(list), today)
    }

    /// A migrated store with one recent orchestrator chat and one worker.
    fn seeded_database() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        let db = bridge_core::store::open(&path).unwrap();
        db.execute_batch(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/tokens','2026-06-01T00:00:00Z');
             INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at)
                 VALUES('w','p','Kyoto','Task','main',NULL,'idle','2026-06-01T00:00:00Z');
             INSERT INTO sessions(id,workspace_id,harness,label,status,kind,depth)
                 VALUES('chat-a','w','claude','Secret label','idle','orchestrator',0);
             INSERT INTO sessions(id,workspace_id,harness,label,status,kind,parent_session_id,depth)
                 VALUES('worker-1','w','codex','Worker','idle','orchestrator','chat-a',1);
             INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,updated_at)
                 VALUES('worker-1','chat-a','idle','research','key','2026-06-10T12:00:00Z');
             INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,provider_event_id,token_estimate,created_at)
                 VALUES('e1','chat-a',NULL,1,'user.message','{\"text\":\"Secret text\"}',NULL,12,'2026-06-10T12:00:00Z'),
                       ('e2','chat-a','e1',2,'tool.completed','{\"itemId\":\"t1\",\"data\":{\"name\":\"Read\"}}',NULL,30,'2026-06-10T12:00:01Z'),
                       ('e3','worker-1',NULL,1,'user.message','{\"text\":\"Worker text\"}',NULL,99,'2026-06-10T12:00:00Z');",
        )
        .unwrap();
        let path = path.to_string_lossy().into_owned();
        (dir, path)
    }

    #[test]
    fn tokens_flags_have_defaults() {
        let flags = parse_test_flags(&[]).unwrap();
        assert_eq!(flags.database, default_data_dir().unwrap().join("bridge.db"));
        assert_eq!(flags.options.cohort, Cohort::Orchestrator);
        assert_eq!(flags.options.since, NaiveDate::from_ymd_opt(2026, 1, 1).unwrap());
        assert_eq!(flags.options.top, 10);
        assert_eq!(flags.options.session, None);
        assert!(!flags.json);
    }

    #[test]
    fn tokens_flags_accept_cohort_options() {
        let flags = parse_test_flags(&[
            "--data-dir",
            "data",
            "--cohort",
            "direct",
            "--since",
            "2026-05-01",
            "--top",
            "3",
            "--json",
        ])
        .unwrap();
        let options = ReportOptions {
            cohort: Cohort::Direct,
            since: token_report::parse_since("2026-05-01").unwrap(),
            top: 3,
            session: None,
        };
        assert_eq!(flags.database, Path::new("data").join("bridge.db"));
        assert_eq!(flags.options, options);
        assert!(flags.json);
    }

    #[test]
    fn tokens_flags_accept_session_options() {
        let flags = parse_test_flags(&["--database", "copy.db", "--session", "s1"]).unwrap();
        assert_eq!(flags.database, PathBuf::from("copy.db"));
        assert_eq!(flags.options.cohort, Cohort::Orchestrator);
        assert_eq!(flags.options.session.as_deref(), Some("s1"));
    }

    #[test]
    fn tokens_rejects_an_unknown_cohort() {
        let error = parse_test_flags(&["--cohort", "worker"]).unwrap_err();
        assert!(error.contains("worker"), "{error}");
        let (code, message) = run_tokens(&strings(&["--cohort", "worker"])).unwrap_err();
        assert_eq!(code, 2);
        assert!(message.contains(TOKENS_USAGE), "{message}");
        // An unknown flag and a top of 0 are usage errors too.
        for args in [&["--cohort"][..], &["--verbose"], &["extra"], &["--top", "0"], &["--top", "many"], &["--session", "--bogus"], &["--database", "--json"]] {
            let (code, message) = run_tokens(&strings(args)).unwrap_err();
            assert_eq!(code, 2, "{args:?}");
            assert!(message.contains(TOKENS_USAGE), "{message}");
        }
        for flag in ["--database", "--data-dir", "--session", "--cohort", "--since", "--top"] {
            let (code, message) = run_tokens(&strings(&[flag, ""])).unwrap_err();
            assert_eq!(code, 2, "{flag}");
            assert!(message.contains(TOKENS_USAGE), "{message}");
            assert!(message.contains(&format!("{flag} needs a value")), "{message}");
        }
    }

    #[test]
    fn tokens_rejects_a_bad_since_date() {
        for date in ["2026-02-30", "2026/05/01", "2026-5-1", "yesterday"] {
            let error = parse_test_flags(&["--since", date]).unwrap_err();
            assert!(error.contains(date), "{error}");
            let (code, message) = run_tokens(&strings(&["--since", date])).unwrap_err();
            assert_eq!(code, 2, "{date}");
            assert!(message.contains(TOKENS_USAGE), "{message}");
        }
    }

    #[test]
    fn tokens_rejects_two_database_flags() {
        for args in [
            &["--database", "a.db", "--data-dir", "data"],
            &["--data-dir", "data", "--database", "a.db"],
        ] {
            let error = parse_test_flags(args).unwrap_err();
            assert!(error.contains("one database flag"), "{error}");
            let (code, message) = run_tokens(&strings(args)).unwrap_err();
            assert_eq!(code, 2, "{args:?}");
            assert!(message.contains(TOKENS_USAGE), "{message}");
        }
    }

    #[test]
    fn tokens_rejects_repeated_flags() {
        let mut missed = Vec::new();
        for args in [
            &["--database", "a.db", "--database", "b.db"][..],
            &["--data-dir", "a", "--data-dir", "b"],
            &["--cohort", "orchestrator", "--cohort", "direct"],
            &["--since", "2026-01-01", "--since", "2026-01-02"],
            &["--top", "1", "--top", "2"],
            &["--session", "s1", "--session", "s2"],
            &["--json", "--json"],
        ] {
            let result = run_tokens(&strings(args));
            if !matches!(&result, Err((2, message)) if message.contains(TOKENS_USAGE)) {
                missed.push((args[0], result));
            }
        }
        assert!(missed.is_empty(), "{missed:?}");
    }

    #[test]
    fn tokens_rejects_cohort_with_session() {
        for args in [
            &["--cohort", "orchestrator", "--session", "s1"],
            &["--session", "s1", "--cohort", "orchestrator"],
        ] {
            let (code, message) = run_tokens(&strings(args)).unwrap_err();
            assert_eq!(code, 2, "{args:?}");
            assert!(message.contains(TOKENS_USAGE), "{message}");
        }
    }

    #[test]
    fn tokens_prints_markdown_for_a_seeded_database() {
        let (dir, path) = seeded_database();
        let output = run_tokens(&strings(&["--database", &path, "--since", "2026-01-01"])).unwrap();
        assert!(output.starts_with("Token report: schema "), "{output}");
        assert!(output.contains("cohort orchestrator, since 2026-01-01, eligible 1, shown 1"), "{output}");
        assert!(output.contains("\n| 1 | chat-a | claude | 42 | 30 |"), "{output}");
        assert!(!output.contains("worker-1"), "{output}");
        assert!(!output.contains("Secret"), "{output}");
        // A report error exits 1 with the error text.
        let absent = dir.path().join("absent.db").to_string_lossy().into_owned();
        let (code, message) = run_tokens(&strings(&["--database", &absent])).unwrap_err();
        assert_eq!(code, 1);
        assert!(message.contains("read-only"), "{message}");
        let (code, message) = run_tokens(&strings(&["--database", &path, "--session", "worker-1"])).unwrap_err();
        assert_eq!(code, 1);
        assert!(message.contains("worker-1"), "{message}");
    }

    #[test]
    fn tokens_prints_json_for_a_seeded_database() {
        let (_dir, path) = seeded_database();
        let output = run_tokens(&strings(&["--database", &path, "--since", "2026-01-01", "--top", "5", "--json"])).unwrap();
        let report: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(report["cohort"], "orchestrator");
        assert_eq!(report["since"], "2026-01-01");
        assert_eq!(report["eligible"], 1);
        let sessions = report["sessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["sessionId"], "chat-a");
        assert_eq!(sessions[0]["total"], 42);
        assert_eq!(sessions[0]["classes"]["read"], 30);
        assert_eq!(sessions[0]["classes"]["conversation"], 12);
        assert!(!output.contains("Secret"), "{output}");
        let direct = run_tokens(&strings(&["--database", &path, "--since", "2026-01-01", "--cohort", "direct", "--json"])).unwrap();
        let direct: Value = serde_json::from_str(&direct).unwrap();
        assert_eq!(direct["sessions"], json!([]));
    }

    #[test]
    fn the_fleet_summary_counts_live_working_and_waiting_sessions() {
        let state = json!({ "sessions": [
            { "id": "a", "label": "Chat", "title": "Fix login", "harness": "claude", "status": "working", "endedAt": null },
            { "id": "b", "label": "Research · strong", "harness": "codex", "status": "waiting", "parentSessionId": "a" },
            { "id": "c", "label": "Old", "harness": "codex", "status": "working", "endedAt": "2026-10-01T00:00:00Z" },
            { "id": "d", "label": "Idle", "harness": "claude", "status": "ready" },
            { "id": "e", "label": "Boot", "harness": "opencode", "status": "starting" },
        ]});
        let summary = summarize(&state);
        assert_eq!(summary["running"], true);
        assert_eq!(summary["working"], 2, "a and e; c has ended");
        assert_eq!(summary["waiting"], 1);
        let ids: Vec<_> = summary["sessions"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["a", "b", "e"]);
        assert_eq!(summary["sessions"][0]["label"], "Fix login", "a title wins over the label");
        assert_eq!(summarize(&json!({})), json!({ "running": true, "working": 0, "waiting": 0, "sessions": [] }));
        assert_eq!(stopped_summary()["running"], false);
    }

    #[test]
    fn approval_actions_map_to_wire_decisions() {
        assert_eq!(approval_decision("allow-once"), Some("accept"));
        assert_eq!(approval_decision("allow-session"), Some("acceptForSession"));
        assert_eq!(approval_decision("decline"), Some("decline"));
        assert_eq!(approval_decision("approve"), None);
    }

    #[test]
    fn surface_flags_parse_and_default_the_data_dir() {
        let args = |list: &[&str]| list.iter().map(|value| value.to_string()).collect::<Vec<_>>();
        let flags = parse_surface_flags(&args(&["--json", "--watch", "--data-dir", "/tmp/b"]), true).unwrap();
        assert_eq!(flags, SurfaceFlags { data_dir: PathBuf::from("/tmp/b"), watch: true, positional: vec![] });
        assert!(parse_surface_flags(&args(&["--watch", "--json", "--data-dir", "/tmp/b"]), false).unwrap_err().contains("--watch"));
        assert!(parse_surface_flags(&args(&["--data-dir", "/tmp/b"]), true).unwrap_err().contains("--json"));
        let approval = parse_surface_flags(&args(&["allow-once", "s1", "42", "--data-dir", "/tmp/b"]), false).unwrap();
        assert_eq!(approval.positional, ["allow-once", "s1", "42"]);
    }

    #[test]
    fn turn_failures_are_recognized_in_both_provider_shapes() {
        // Codex: the completion itself carries the failed status.
        assert!(completed_turn_failed(&json!({
            "kind": "turn.completed", "status": "failed",
        })));
        assert!(!completed_turn_failed(&json!({
            "kind": "turn.completed", "status": "completed",
        })));
        // Claude: completion first, failure as a trailing error event.
        assert!(is_failure_event(&json!({"kind": "error", "status": "failed"})));
        assert!(!is_failure_event(&json!({"kind": "error", "status": "recovered"})));
        assert!(!is_failure_event(&json!({"kind": "message.completed", "status": "failed"})));
    }

    #[test]
    fn prompt_mode_requires_a_harness_and_json() {
        let parse = |args: &[&str]| {
            parse_exec_flags(&args.iter().map(|value| value.to_string()).collect::<Vec<_>>())
        };
        let error = parse(&["--json", "--data-dir", "/tmp/x", "do things"]).unwrap_err();
        assert!(error.contains("--harness"), "{error}");
        let error = parse(&["--data-dir", "/tmp/x", "--method", "health/health"]).unwrap_err();
        assert!(error.contains("--json"), "{error}");
        assert!(parse(&["--json", "--data-dir", "/tmp/x", "--method", "health/health"]).is_ok());
        assert!(parse(&["--json", "--data-dir", "/tmp/x", "--harness", "codex", "hi"]).is_ok());
    }

    #[test]
    fn wait_states_parse_and_map_to_exit_codes() {
        let parse = |args: &[&str]| {
            parse_exec_flags(&args.iter().map(|value| value.to_string()).collect::<Vec<_>>())
        };
        assert_eq!(parse_wait_states("finished, needs_you").unwrap(), vec!["finished", "needsYou"]);
        assert_eq!(parse_wait_states("idle,needsYou,failed").unwrap(), vec!["idle", "needsYou", "failed"]);
        assert!(parse_wait_states("done").is_err());
        assert!(parse_wait_states(" , ").is_err());
        assert_eq!(wait_exit_code("finished", true), 0);
        assert_eq!(wait_exit_code("idle", true), 0);
        assert_eq!(wait_exit_code("needsYou", true), 3);
        assert_eq!(wait_exit_code("failed", true), 1);
        assert_eq!(wait_exit_code("idle", false), 1, "nothing matched");
        let flags = parse(&["--json", "--data-dir", "/tmp/x", "--harness", "claude", "--wait", "finished,needs_you", "do it"]).unwrap();
        assert_eq!(flags.wait.unwrap(), vec!["finished", "needsYou"]);
        assert!(parse(&["--json", "--data-dir", "/tmp/x", "--method", "health/health", "--wait", "idle"]).is_err());
    }

    #[test]
    fn a_bench_run_names_its_model_and_its_budget() {
        let parse = |args: &[&str]| parse_bench_flags(&strings(&[&["--json", "--data-dir", "/tmp/x"], args].concat()));
        assert_eq!(parse(&["--candidates", "--workspace", "w"]).unwrap().start, None);
        let run = parse(&["--harness", "claude", "--model", "m", "--budget-cents", "200", "--limit", "1"]).unwrap();
        assert_eq!(
            run.start,
            Some(BenchStart { harness: "claude".into(), model: "m".into(), effort: None, budget_cents: 200, limit: 1 })
        );
        for (args, reason) in [
            (&[][..], "--budget-cents"),
            (&["--harness", "claude", "--model", "m"][..], "--budget-cents"),
            (&["--candidates", "--model", "m"][..], "only lists"),
            (&["--candidates", "--limit", "0"][..], "at least 1"),
            (&["--budget-cents", "two"][..], "whole number"),
            (&["--harness"][..], "needs a value"),
            (&["--skip-sandbox"][..], "unknown flag"),
        ] {
            assert!(parse(args).unwrap_err().contains(reason), "{args:?}");
        }
        assert!(parse_bench_flags(&strings(&["--data-dir", "/tmp/x", "--candidates"])).unwrap_err().contains("--json"));
    }

    #[test]
    fn bench_prints_each_step_once() {
        let detail = |phase: &str, verdict: Value, spent: u64| {
            json!({"run": {"harness": "codex", "model": "gpt-5.1-codex"}, "results": [
                {"task": {"taskId": "a", "title": "A", "family": "fix"}, "phase": phase, "verdict": verdict,
                 "tier": null, "costMicrousd": spent, "wallMs": spent, "error": null},
                {"task": {"taskId": "b", "title": "B", "family": "docs"}, "phase": "queued", "verdict": null},
            ]})
        };
        let mut seen = HashMap::new();
        assert!(bench_steps(&detail("queued", Value::Null, 0), &mut seen).is_empty());
        assert_eq!(bench_steps(&detail("replaying", Value::Null, 0), &mut seen).len(), 1);
        assert!(bench_steps(&detail("replaying", Value::Null, 7), &mut seen).is_empty(), "spending is not a step");
        assert_eq!(
            bench_steps(&detail("done", json!("resolved"), 9), &mut seen),
            [json!({
                "type": "bench.task", "taskId": "a", "title": "A", "family": "fix", "harness": "codex", "model": "gpt-5.1-codex",
                "phase": "done", "verdict": "resolved", "tier": null, "costMicrousd": 9, "wallMs": 9, "error": null,
            })]
        );
    }
}
