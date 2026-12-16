//! A person's Stop of a background process, against the real providers.
//!
//! Drives real Claude and Codex processes with the machine's own sign-in, so
//! it is `#[ignore]` by default:
//!
//! ```sh
//! LIVE_HARNESS=claude cargo test -p bridge-core --test background_stop_live -- --ignored --nocapture
//! LIVE_HARNESS=codex  cargo test ...
//! ```
//!
//! The agent leaves two processes running after its reply: a shell with a
//! child web server and a sleep, and a lone sleep. Stopping the first must
//! end the shell and its children and free the port, leave the second
//! running, keep the runtime, and let the next message continue the same
//! conversation. Stopping the second while a turn runs must not interrupt
//! that turn. Contract: `testing/feat-stop-background-tasks.md`.

use bridge_core::{api, model::Harness, BootConfig, BridgeCore};
use bridge_protocol::messages::StopBackgroundTaskParams;
use std::{
    process::Command,
    sync::Arc,
    time::{Duration, Instant},
};

type LiveResult<T> = Result<T, Box<dyn std::error::Error>>;

const PORT: u16 = 61_071;

fn harness() -> String {
    std::env::var("LIVE_HARNESS").unwrap_or_else(|_| "claude".into())
}

fn pids(pattern: &str) -> Vec<String> {
    let output = Command::new("pgrep").args(["-f", pattern]).output();
    output
        .map(|out| String::from_utf8_lossy(&out.stdout).split_whitespace().map(str::to_owned).collect())
        .unwrap_or_default()
}

fn listening(port: u16) -> bool {
    Command::new("lsof")
        .args(["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN"])
        .output()
        .map(|out| !out.stdout.is_empty())
        .unwrap_or(false)
}

fn query<T: rusqlite::types::FromSql>(core: &Arc<BridgeCore>, sql: &str, params: &[&dyn rusqlite::ToSql]) -> Option<T> {
    core.db
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .query_row(sql, params, |row| row.get(0))
        .ok()
}

fn status(core: &Arc<BridgeCore>, session: &str) -> String {
    query(core, "SELECT status FROM sessions WHERE id=?1", &[&session]).unwrap_or_default()
}

/// The chat's last entries, for a failure that needs explaining.
fn dump(core: &Arc<BridgeCore>, session: &str) {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let status: String = db.query_row("SELECT status||' turn='||COALESCE(active_turn_id,'-') FROM sessions WHERE id=?1", [session], |row| row.get(0)).unwrap_or_default();
    eprintln!("session {session}: {status}");
    let Ok(mut statement) = db.prepare(
        "SELECT sequence,kind,COALESCE(json_extract(payload,'$.status'),''),COALESCE(json_extract(payload,'$.role'),''),substr(COALESCE(json_extract(payload,'$.title'),'')||' '||COALESCE(json_extract(payload,'$.text'),''),1,140)
         FROM session_entries WHERE session_id=?1 ORDER BY sequence DESC LIMIT 25",
    ) else { return };
    let mut lines: Vec<String> = statement
        .query_map([session], |row| Ok(format!("{:>4} {:<22} {:<11} {:<9} {}", row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?)))
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default();
    drop(statement);
    lines.reverse();
    for line in lines { eprintln!("  {line}"); }
    let events: Vec<String> = match db.prepare("SELECT kind,COALESCE(body,'') FROM events WHERE entity_id=?1 ORDER BY id DESC LIMIT 10") {
        Ok(mut statement) => statement
            .query_map([session], |row| Ok(format!("{} {}", row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    for line in events { eprintln!("  event {line}"); }
}

fn wait_until(what: &str, seconds: u64, mut done: impl FnMut() -> bool) -> LiveResult<()> {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    while Instant::now() < deadline {
        if done() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err(format!("timed out waiting for {what}").into())
}

/// The open background task whose command mentions `needle`: its item id.
fn open_task(core: &Arc<BridgeCore>, session: &str, needle: &str) -> Option<String> {
    query(
        core,
        "SELECT task.item_id FROM session_background_tasks task
         JOIN session_entries e ON e.session_id=task.session_id AND e.sequence=task.sequence
         WHERE task.session_id=?1 AND task.in_progress=1
           AND json_extract(e.payload,'$.status')='inProgress'
           AND (COALESCE(json_extract(e.payload,'$.data.command'),'') || COALESCE(json_extract(e.payload,'$.title'),'')) LIKE '%' || ?2 || '%'
         ORDER BY e.sequence DESC LIMIT 1",
        &[&session, &needle],
    )
}

fn latest_payload(core: &Arc<BridgeCore>, session: &str, item: &str) -> serde_json::Value {
    let raw: String = query(
        core,
        "SELECT payload FROM session_entries WHERE session_id=?1 AND json_extract(payload,'$.itemId')=?2 ORDER BY sequence DESC LIMIT 1",
        &[&session, &item],
    )
    .unwrap_or_default();
    serde_json::from_str(&raw).unwrap_or_default()
}

fn last_assistant_text(core: &Arc<BridgeCore>, session: &str) -> String {
    query(
        core,
        "SELECT COALESCE(json_extract(payload,'$.text'),'') FROM session_entries
         WHERE session_id=?1 AND kind IN ('assistant.message','message.completed') AND json_extract(payload,'$.role')='assistant'
         ORDER BY sequence DESC LIMIT 1",
        &[&session],
    )
    .unwrap_or_default()
}

fn stop(core: &Arc<BridgeCore>, session: &str, item: &str) -> LiveResult<bool> {
    let started = Instant::now();
    let result = api::stop_background_task(
        core,
        &StopBackgroundTaskParams { session_id: session.into(), item_id: item.into() },
    )?;
    eprintln!("stop {item}: {result:?} in {:?}", started.elapsed());
    Ok(result.stopped)
}

#[test]
#[ignore = "drives real provider processes and needs local sign-in"]
fn a_person_stops_a_background_process_and_the_chat_carries_on() -> LiveResult<()> {
    let harness = harness();
    let fixture = tempfile::tempdir()?;
    let mut session = String::new();
    let result = run(&harness, fixture.path(), &mut session);
    if result.is_err() && !session.is_empty() {
        if let Some(core) = CORE.get() { dump(core, &session); }
    }
    for pattern in ["sleep 6107", "sleep 6108"] {
        for pid in pids(pattern) { drop(Command::new("kill").arg(&pid).status()); }
    }
    result
}

static CORE: std::sync::OnceLock<Arc<BridgeCore>> = std::sync::OnceLock::new();

fn run(harness: &str, data_dir: &std::path::Path, out_session: &mut String) -> LiveResult<()> {
    let harness = harness.to_owned();
    let core = Arc::new(BridgeCore::boot(BootConfig {
        data_dir: data_dir.to_path_buf(),
        browser_extension_path: data_dir.join("no-extension"),
        events: None,
    })?);
    let core = CORE.get_or_init(|| core).clone();
    {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        bridge_core::agent_config::save_permission_policy(
            &db,
            bridge_core::agent_config::PermissionPolicy {
                auto_approve_provider_permissions: true,
                worker_prompt_proposal_roles: Vec::new(),
                updated_at: String::new(),
            },
        )?;
    }
    std::thread::sleep(Duration::from_secs(2));
    let parsed = Harness::parse(&harness)?;
    let model = std::env::var("LIVE_MODEL").ok();
    let session = api::create_chat_id(&core, &parsed, model.as_deref(), Some("background stop"))?.session_id;
    *out_session = session.clone();
    api::start_chat(&core, session.clone())?;
    let server = format!("http.server {PORT}");
    api::submit_input(
        &core,
        session.clone(),
        format!(
            "Start these two shell commands as background processes that keep running after you reply. \
             Run each exactly as written, one tool call each, and do not wait for them or read their output:\n\
             1. sh -c 'python3 -m http.server {PORT} --bind 127.0.0.1 >/dev/null 2>&1 & sleep 6107; wait'\n\
             2. sleep 6108\n\
             Then reply with exactly STARTED."
        ),
    )?;
    wait_until("the first turn to end", 240, || !matches!(status(&core, &session).as_str(), "working" | "starting" | "waiting"))?;
    wait_until("both background tasks", 60, || {
        open_task(&core, &session, "6107").is_some() && open_task(&core, &session, "6108").is_some()
    })?;
    wait_until("the web server to listen", 30, || listening(PORT))?;
    let first = open_task(&core, &session, "6107").ok_or("no first task")?;
    let second = open_task(&core, &session, "6108").ok_or("no second task")?;
    let provider_session: Option<String> = query(&core, "SELECT provider_session_id FROM sessions WHERE id=?1", &[&session]);
    eprintln!("{harness}: tasks {first} and {second}; pids {:?} {:?} {:?}", pids("sleep 6107"), pids(&server), pids("sleep 6108"));
    assert!(!pids("sleep 6107").is_empty());
    assert!(!pids(&server).is_empty());

    // Stop the shell and everything it started.
    assert!(stop(&core, &session, &first)?);
    wait_until("the first task's row to close", 60, || open_task(&core, &session, "6107").is_none())?;
    let ended = latest_payload(&core, &session, &first);
    eprintln!("first ended: status={} data.stopped={}", ended["status"], ended["data"]["stopped"]);
    assert_eq!(ended["status"], "stopped", "{ended}");
    wait_until("the processes to exit", 20, || pids("sleep 6107").is_empty() && pids(&server).is_empty())?;
    wait_until("the port to free", 20, || !listening(PORT))?;
    assert!(!pids("sleep 6108").is_empty(), "the other task keeps running");
    assert!(open_task(&core, &session, "6108").is_some(), "the other row stays");
    // A second Stop finds nothing to stop.
    assert!(!stop(&core, &session, &first)?);

    // The conversation goes on, in the same provider session.
    api::submit_input(&core, session.clone(), "Reply with exactly CONTINUED.".into())?;
    wait_until("the reply", 300, || last_assistant_text(&core, &session).contains("CONTINUED"))?;
    let still: Option<String> = query(&core, "SELECT provider_session_id FROM sessions WHERE id=?1", &[&session]);
    assert_eq!(still, provider_session);

    // Stop the other one while a turn is in flight: the turn finishes.
    api::submit_input(
        &core,
        session.clone(),
        "Run the shell command `sleep 12` in the foreground and wait for it, then reply with exactly TURN_DONE.".into(),
    )?;
    wait_until("the turn to start", 60, || status(&core, &session) == "working")?;
    std::thread::sleep(Duration::from_secs(3));
    assert!(stop(&core, &session, &second)?);
    wait_until("the second task's row to close", 60, || open_task(&core, &session, "6108").is_none())?;
    assert_eq!(latest_payload(&core, &session, &second)["status"], "stopped");
    wait_until("the processes to exit", 20, || pids("sleep 6108").is_empty())?;
    wait_until("the turn to finish", 180, || last_assistant_text(&core, &session).contains("TURN_DONE"))?;

    drop(api::stop_session(&core, session));
    Ok(())
}
