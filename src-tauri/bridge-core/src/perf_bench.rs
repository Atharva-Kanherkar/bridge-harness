//! Load benchmarks for "many chats at once", run by hand against real data.
//!
//! Every benchmark here is `#[ignore]` and skips unless its input is named, so
//! the normal suite never pays for them. Only `perf_bench_build_profile_smoke`
//! runs by default, against a tiny fixture, to keep the benchmark compiling and
//! its rollback honest:
//!
//! ```text
//! BRIDGE_PERF_DB=<copy of bridge.db> \
//! BRIDGE_PERF_REPOS=<git clone>:<git clone>:... \
//! cargo test -p bridge-core --lib perf_bench -- --ignored --nocapture --test-threads=1
//! ```
//!
//! For the offline build-profile comparison (dev vs optimized deps vs release):
//!
//! ```text
//! BRIDGE_PERF_DB=<copy of bridge.db> \
//! cargo test --manifest-path src-tauri/Cargo.toml --locked -p bridge-core --lib \
//!   perf_bench::perf_bench_build_profile -- --exact --ignored --nocapture --test-threads=1
//! ```
//!
//! `BRIDGE_PERF_DB` must be a copy (`sqlite3 -readonly live.db ".backup copy.db"`,
//! or a clone of a history snapshot), never the live file. Every write a bench
//! makes to it is rolled back. Nothing here boots a core, so a copy's recorded
//! adapter PIDs are never signalled.
//! `BRIDGE_PERF_REPOS` should be scratch clones: every chat runs `git status`
//! in them, which may refresh their index.

use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::time::{Duration, Instant};

use rusqlite::{params, Connection};

use crate::store;

const CONCURRENT_CHATS: usize = 12;
const ENTRIES_PER_CHAT: usize = 40;

fn perf_db() -> Option<PathBuf> {
    std::env::var_os("BRIDGE_PERF_DB").map(PathBuf::from)
}

fn perf_repos() -> Vec<PathBuf> {
    std::env::var("BRIDGE_PERF_REPOS")
        .map(|value| {
            value
                .split(':')
                .filter(|part| !part.is_empty())
                .map(PathBuf::from)
                .collect()
        })
        .unwrap_or_default()
}

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

fn percentile(sorted: &[f64], fraction: f64) -> f64 {
    if sorted.is_empty() {
        return f64::NAN;
    }
    let index = ((sorted.len() - 1) as f64 * fraction).round() as usize;
    sorted[index]
}

fn summary(label: &str, mut samples: Vec<f64>) {
    samples.sort_by(f64::total_cmp);
    let total: f64 = samples.iter().sum();
    println!(
        "{label:<44} n={:<5} p50={:>9.2} p95={:>9.2} p99={:>9.2} max={:>9.2} sum={:>10.1} (ms)",
        samples.len(),
        percentile(&samples, 0.5),
        percentile(&samples, 0.95),
        percentile(&samples, 0.99),
        samples.last().copied().unwrap_or(f64::NAN),
        total,
    );
}

/// Best of `runs` wall-clock timings, so one scheduling hiccup on a loaded
/// machine does not become the number.
fn best_of<T>(runs: usize, mut run: impl FnMut() -> T) -> (f64, T) {
    let mut best = f64::INFINITY;
    let mut last = None;
    for _ in 0..runs {
        let started = Instant::now();
        let value = run();
        best = best.min(ms(started.elapsed()));
        last = Some(value);
    }
    (best, last.expect("at least one run"))
}

/// B1: what one app state read costs on this database: the build under the
/// lock, then the serialization every response pays. `full` is the document
/// the app read before (`state/get_state`, background runs included); `app`
/// is what it reads now (`state/get_app_state`).
#[test]
#[ignore = "benchmark: set BRIDGE_PERF_DB to a copy of bridge.db"]
fn perf_bench_app_state() {
    let Some(path) = perf_db() else { return };
    let db = Connection::open(&path).unwrap();
    type Read = fn(&Connection) -> Result<crate::model::BridgeState, crate::BridgeError>;
    for (label, read) in [
        ("full", store::state_with_background_runs as Read),
        ("app ", store::state as Read),
    ] {
        let (build_ms, state) = best_of(3, || read(&db).unwrap());
        let (encode_ms, bytes) = best_of(3, || serde_json::to_vec(&state).unwrap());
        println!(
            "B1 state ({label})         sessions={:>6} build={build_ms:>8.1} ms  serialize={encode_ms:>8.1} ms  bytes={:>6.1} MB",
            state.sessions.len(),
            bytes.len() as f64 / 1_048_576.0,
        );
    }
}

/// B2: the worker pool's once-a-second terminal-outcome read, which runs under
/// the database lock. Read-only: the bench rolls its transaction back.
#[test]
#[ignore = "benchmark: set BRIDGE_PERF_DB to a copy of bridge.db"]
fn perf_bench_worker_pool_pass() {
    let Some(path) = perf_db() else { return };
    let db = Connection::open(&path).unwrap();
    // DDL is transactional in SQLite: the index exists for the second half of
    // this run only, and the copy is left as it was.
    let transaction = db.unchecked_transaction().unwrap();
    for label in ["without index", "with index   "] {
        if label.starts_with("with ") {
            transaction
                .execute_batch("CREATE INDEX IF NOT EXISTS idx_events_kind_entity ON events(kind, entity_id)")
                .unwrap();
        }
        let (best, reported) = best_of(5, || {
            transaction.execute_batch("SAVEPOINT pass").unwrap();
            let reported =
                crate::worker_pool::WorkerPool::report_terminal_queue_outcomes(&transaction)
                    .unwrap();
            transaction.execute_batch("ROLLBACK TO pass; RELEASE pass").unwrap();
            reported.len()
        });
        println!("B2 worker pool terminal pass, {label}  best={best:>8.2} ms  reported={reported}");
    }
    transaction.rollback().unwrap();
}

/// B4: the app's every-5-seconds workspace poll, minus the Git scan both
/// versions share. Before, the write was followed by the whole app state;
/// now it returns the one workspace row. Rolled back.
#[test]
#[ignore = "benchmark: set BRIDGE_PERF_DB to a copy of bridge.db"]
fn perf_bench_workspace_poll() {
    let Some(path) = perf_db() else { return };
    let db = Connection::open(&path).unwrap();
    let Some(workspace_id): Option<String> = db
        .query_row("SELECT id FROM workspaces ORDER BY created_at DESC LIMIT 1", [], |row| row.get(0))
        .ok()
    else {
        return;
    };
    let transaction = db.unchecked_transaction().unwrap();
    let (before_ms, before_bytes) = best_of(3, || {
        transaction
            .execute("UPDATE workspaces SET dirty_files=dirty_files WHERE id=?1", params![workspace_id])
            .unwrap();
        serde_json::to_vec(&store::state_with_background_runs(&transaction).unwrap()).unwrap().len()
    });
    let (after_ms, after_bytes) = best_of(3, || {
        serde_json::to_vec(&store::workspace(&transaction, &workspace_id).unwrap()).unwrap().len()
    });
    transaction.rollback().unwrap();
    println!(
        "B4 workspace poll, store+encode  whole state={before_ms:>8.1} ms ({:.1} MB)  one workspace={after_ms:>6.2} ms ({before_bytes} -> {after_bytes} bytes)",
        before_bytes as f64 / 1_048_576.0,
    );
}

/// B3: twelve chats streaming at once, each storing entries for a chat in a
/// git repository, all through one shared database lock as in the core. The
/// numbers that matter: how long each entry holds the lock, and how long the
/// others wait for it.
#[test]
#[ignore = "benchmark: set BRIDGE_PERF_REPOS to scratch git clones"]
fn perf_bench_concurrent_chat_streams() {
    let repos = perf_repos();
    if repos.is_empty() {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let db = store::open(&home.path().join("bridge.db")).unwrap();
    let mut sessions = Vec::new();
    for index in 0..CONCURRENT_CHATS {
        let id = format!("perf-chat-{index}");
        let cwd = repos[index % repos.len()].display().to_string();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,cwd) VALUES(?1,NULL,'claude','Chat','working','reported',?2)",
            params![id, cwd],
        )
        .unwrap();
        sessions.push(id);
    }
    let db = Arc::new(crate::runtime::DbLock::new(db));
    let barrier = Arc::new(Barrier::new(CONCURRENT_CHATS));
    let started = Instant::now();
    let handles: Vec<_> = sessions
        .into_iter()
        .map(|session_id| {
            let db = db.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                let mut timings = Vec::new();
                let mut locked_git = 0;
                let git_before = crate::git::git_processes_started_on_this_thread();
                for index in 0..ENTRIES_PER_CHAT {
                    let kind = match index % 8 {
                        0 => "turn.completed",
                        1..=3 => "file_change.completed",
                        _ => "command.completed",
                    };
                    let event = crate::agent::NormalizedEvent {
                        kind: kind.into(),
                        item_id: Some(format!("item-{index}")),
                        role: Some("tool".into()),
                        status: Some("completed".into()),
                        title: Some("Bash".into()),
                        text: Some("ok".into()),
                        data: serde_json::json!({"command": "true", "exitCode": 0}),
                    };
                    let preparation_started = Instant::now();
                    let prepared = crate::repo_stamp::exact_kind(kind)
                        .then(|| crate::repo_stamp::Prepared::for_session(&db, &session_id).unwrap());
                    let requested = Instant::now();
                    let (guard, prepared) = match prepared {
                        Some(prepared) => {
                            let (guard, prepared) = prepared.lock_current(&db, &session_id).unwrap();
                            (guard, Some(prepared))
                        }
                        None => (db.lock().unwrap(), None),
                    };
                    let acquired = Instant::now();
                    let before_locked_git = crate::git::git_processes_started_on_this_thread();
                    store::session_event_with_repository_state(
                        &guard, &session_id, &event, &serde_json::json!({}),
                        prepared.as_ref().map(crate::repo_stamp::Prepared::value),
                    ).unwrap();
                    drop(guard);
                    let finished = Instant::now();
                    locked_git += crate::git::git_processes_started_on_this_thread() - before_locked_git;
                    timings.push((index == 0, kind == "turn.completed", [
                        ms(requested - preparation_started),
                        ms(acquired - requested),
                        ms(finished - acquired),
                        ms(finished - preparation_started),
                    ]));
                    // A provider frame arrives every few milliseconds while a
                    // chat streams; do not let one thread monopolize the lock.
                    std::thread::sleep(Duration::from_millis(5));
                }
                let git = crate::git::git_processes_started_on_this_thread() - git_before;
                (timings, git, locked_git)
            })
        })
        .collect();
    let mut samples = Vec::new();
    let mut git = 0;
    let mut locked_git = 0;
    for handle in handles {
        let (thread_timings, thread_git, thread_locked_git) = handle.join().unwrap();
        samples.extend(thread_timings);
        git += thread_git;
        locked_git += thread_locked_git;
    }
    let wall = ms(started.elapsed());
    report_concurrent_chat_streams(&samples, git, locked_git, wall, repos.len());
}

fn report_concurrent_chat_streams(
    samples: &[(bool, bool, [f64; 4])],
    git: u64,
    locked_git: u64,
    wall: f64,
    repos: usize,
) {
    println!(
        "B3 {CONCURRENT_CHATS} chats x {ENTRIES_PER_CHAT} entries over {repos} repos: wall={wall:.0} ms, git processes on the entry path={git}, while locked={locked_git}",
    );
    for (index, label) in [
        "B3 prepare before the lock",
        "B3 wait for the lock",
        "B3 lock held",
        "B3 total per stored entry",
    ].into_iter().enumerate() {
        summary(label, samples.iter().map(|(_, _, timings)| timings[index]).collect());
    }
    summary("B3 first entry in each chat", samples.iter().filter(|(first, _, _)| *first)
        .map(|(_, _, timings)| timings[3]).collect());
    summary("B3 subsequent turn boundaries", samples.iter().filter(|(first, boundary, _)| !first && *boundary)
        .map(|(_, _, timings)| timings[3]).collect());
    summary("B3 mid-turn entries", samples.iter().filter(|(_, boundary, _)| !boundary)
        .map(|(_, _, timings)| timings[3]).collect());
}

/// B5: SHA-256 throughput as a history snapshot pays it, over a 512 MiB file.
#[test]
#[ignore = "benchmark: set BRIDGE_PERF_HASH=1"]
fn perf_bench_snapshot_hash() {
    if std::env::var_os("BRIDGE_PERF_HASH").is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("blob");
    let chunk: Vec<u8> = (0..1_048_576u32).map(|index| (index % 251) as u8).collect();
    {
        use std::io::Write;
        let mut file = std::fs::File::create(&path).unwrap();
        for _ in 0..512 {
            file.write_all(&chunk).unwrap();
        }
    }
    let (best, _) = best_of(2, || store::hash_file_streaming(&path).unwrap());
    println!(
        "B5 snapshot hash 512 MiB   best={best:>8.0} ms  throughput={:>7.1} MB/s",
        512.0 / (best / 1000.0)
    );
}

type BenchResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

const BUILD_PROFILE_APPENDS: usize = 100;
const BUILD_PROFILE_NORMALIZE_ROUNDS: usize = 500;
const SYNTHETIC_CHATS: i64 = 1_500;
const SYNTHETIC_BACKGROUND: i64 = 50_000;
const SYNTHETIC_CHAT_ENTRIES: i64 = 100;
const SYNTHETIC_DEEP_CHAT_ENTRIES: i64 = 1_000;
const SYNTHETIC_BACKGROUND_KINDS: [&str; 7] = [
    "connector",
    "suggestion",
    "briefing",
    "extraction",
    "outcome_evaluation",
    "consolidation",
    "chat_search",
];

struct BuildProfileMetrics {
    app_state_sessions: usize,
    app_state_build_ms: f64,
    app_state_encode_ms: f64,
    full_state_sessions: usize,
    full_state_build_ms: f64,
    full_state_encode_ms: f64,
    snapshot_entries: usize,
    snapshot_ms: f64,
    snapshot_encode_ms: f64,
    append_p50_ms: f64,
    append_p95_ms: f64,
    normalize_frames: usize,
    /// Events produced per provider (Claude, Codex, OpenCode). A provider at
    /// zero means its sample frames no longer parse, and the timing would only
    /// measure the reject path.
    normalize_events: [usize; 3],
    normalize_total_ms: f64,
}

fn best_of_result<T>(
    runs: usize,
    mut run: impl FnMut() -> BenchResult<T>,
) -> BenchResult<(f64, T)> {
    let mut best = f64::INFINITY;
    let mut last = None;
    for _ in 0..runs {
        let started = Instant::now();
        let value = run()?;
        best = best.min(ms(started.elapsed()));
        last = Some(value);
    }
    let value = last.ok_or("best_of_result requires at least one run")?;
    Ok((best, value))
}

fn pick_heaviest_session(db: &Connection) -> BenchResult<String> {
    let session_id: String = db.query_row(
        "SELECT session_id FROM session_entries GROUP BY session_id ORDER BY COUNT(*) DESC, session_id ASC LIMIT 1",
        [],
        |row| row.get(0),
    )?;
    Ok(session_id)
}

fn claude_sample_frames() -> Vec<serde_json::Value> {
    vec![
        serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_delta",
                "index": 0,
                "delta": { "type": "text_delta", "text": "Checking the parser entry point in src/parser.rs." }
            }
        }),
        serde_json::json!({
            "type": "assistant",
            "message": {
                "id": "msg_bench_1",
                "content": [{
                    "type": "tool_use",
                    "id": "toolu_bench_1",
                    "name": "Bash",
                    "input": { "command": "cargo test -p bridge-core --lib" }
                }]
            }
        }),
        serde_json::json!({
            "type": "user",
            "message": {
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "toolu_bench_1",
                    "content": "test result: ok. 42 passed; 0 failed",
                    "is_error": false
                }]
            }
        }),
        serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "result": "All parser checks pass.",
            "session_id": "claude-bench-session"
        }),
    ]
}

fn codex_sample_frames() -> Vec<serde_json::Value> {
    vec![
        serde_json::json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "thread-bench-1",
                "turnId": "turn-bench-1",
                "itemId": "item-msg-1",
                "delta": "Inspecting src/parser.rs for malformed token handling."
            }
        }),
        serde_json::json!({
            "method": "item/started",
            "params": {
                "threadId": "thread-bench-1",
                "turnId": "turn-bench-1",
                "item": {
                    "type": "commandExecution",
                    "id": "item-cmd-1",
                    "command": "cargo check --workspace",
                    "status": "inProgress"
                }
            }
        }),
        serde_json::json!({
            "method": "item/completed",
            "params": {
                "threadId": "thread-bench-1",
                "turnId": "turn-bench-1",
                "item": {
                    "type": "commandExecution",
                    "id": "item-cmd-1",
                    "command": "cargo check --workspace",
                    "status": "completed",
                    "exitCode": 0,
                    "aggregatedOutput": "Finished dev profile in 1.2s"
                }
            }
        }),
        serde_json::json!({
            "method": "turn/completed",
            "params": {
                "threadId": "thread-bench-1",
                "turn": { "id": "turn-bench-1", "status": "completed" }
            }
        }),
    ]
}

fn opencode_sample_frames() -> Vec<serde_json::Value> {
    vec![
        serde_json::json!({
            "type": "message.part.updated",
            "properties": {
                "part": {
                    "id": "prt_text_1",
                    "sessionID": "ses_bench_1",
                    "messageID": "msg_oc_1",
                    "type": "text",
                    "text": "Reviewing build profiles and compile times."
                },
                "delta": "Reviewing build profiles and compile times."
            }
        }),
        serde_json::json!({
            "type": "message.part.updated",
            "properties": {
                "part": {
                    "id": "prt_tool_1",
                    "sessionID": "ses_bench_1",
                    "messageID": "msg_oc_1",
                    "type": "tool",
                    "callID": "call_oc_1",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": { "command": "git status -sb" },
                        "output": "## main"
                    }
                }
            }
        }),
        serde_json::json!({
            "type": "session.status",
            "properties": {
                "sessionID": "ses_bench_1",
                "status": { "type": "idle" }
            }
        }),
        serde_json::json!({
            "type": "session.idle",
            "properties": { "sessionID": "ses_bench_1" }
        }),
    ]
}

fn sample_frames() -> (Vec<serde_json::Value>, Vec<serde_json::Value>, Vec<serde_json::Value>) {
    (
        claude_sample_frames(),
        codex_sample_frames(),
        opencode_sample_frames(),
    )
}

fn bench_entry_appends(db: &Connection, session_id: &str, count: usize) -> BenchResult<(f64, f64)> {
    let tx = db.unchecked_transaction()?;
    let stamp = serde_json::json!({
        "status": "dirty",
        "branch": "main",
        "head": "0123456789abcdef0123456789abcdef01234567",
        "dirtyFiles": 2
    });
    let raw = serde_json::json!({ "source": "perf_bench" });
    let mut samples = Vec::with_capacity(count);
    let warmups = count.min(5);
    for index in 0..warmups + count {
        let event = crate::agent::NormalizedEvent {
            kind: "command.completed".into(),
            item_id: Some(format!("bench-item-{index}")),
            role: Some("tool".into()),
            status: Some("completed".into()),
            title: Some("Bash".into()),
            text: Some("ok".into()),
            data: serde_json::json!({ "command": "cargo check", "exitCode": 0 }),
        };
        tx.execute_batch("SAVEPOINT bench_append")?;
        let started = Instant::now();
        store::session_event_in_transaction_with_repository_state(
            &tx,
            session_id,
            &event,
            &raw,
            Some(&stamp),
        )?;
        let elapsed = ms(started.elapsed());
        tx.execute_batch("ROLLBACK TO bench_append; RELEASE bench_append")?;
        if index >= warmups {
            samples.push(elapsed);
        }
    }
    tx.rollback()?;
    samples.sort_by(f64::total_cmp);
    Ok((percentile(&samples, 0.5), percentile(&samples, 0.95)))
}

fn bench_frame_normalization(rounds: usize) -> (usize, [usize; 3], f64) {
    let (claude, codex, opencode) = sample_frames();
    let per_round = claude.len() + codex.len() + opencode.len();
    let mut events = [0usize; 3];
    let started = Instant::now();
    for _ in 0..rounds {
        let mut claude_state = crate::agent::ClaudeStreamState::default();
        for frame in &claude {
            events[0] += crate::agent::normalize_claude_message_with_state(frame, &mut claude_state).len();
        }
        let mut codex_state = crate::agent::CodexStreamState::default();
        for frame in &codex {
            events[1] += crate::agent::normalize_codex_message_with_state(frame, &mut codex_state).len();
        }
        let mut opencode_state = crate::agent::OpenCodeStreamState::default();
        for frame in &opencode {
            events[2] += crate::agent::normalize_opencode_message_with_state(frame, &mut opencode_state).len();
        }
    }
    (rounds * per_round, events, ms(started.elapsed()))
}

fn measure_build_profile(
    db: &Connection,
    append_samples: usize,
    normalize_rounds: usize,
) -> BenchResult<BuildProfileMetrics> {
    let (app_state_build_ms, app_state) = best_of_result(3, || Ok(store::state(db)?))?;
    let (app_state_encode_ms, _app_bytes) =
        best_of_result(3, || Ok(serde_json::to_vec(&app_state)?))?;
    let (full_state_build_ms, full_state) =
        best_of_result(3, || Ok(store::state_with_background_runs(db)?))?;
    let (full_state_encode_ms, _full_bytes) =
        best_of_result(3, || Ok(serde_json::to_vec(&full_state)?))?;

    let session_id = pick_heaviest_session(db)?;
    let (snapshot_ms, snapshot) = best_of_result(5, || {
        Ok(crate::sessions::session_forest_snapshot_with_repository_state(
            db,
            &session_id,
            serde_json::json!({}),
        )?)
    })?;
    let (snapshot_encode_ms, _snap_bytes) =
        best_of_result(5, || Ok(serde_json::to_vec(&snapshot)?))?;

    let (append_p50_ms, append_p95_ms) = bench_entry_appends(db, &session_id, append_samples)?;
    let (normalize_frames, normalize_events, normalize_total_ms) =
        bench_frame_normalization(normalize_rounds);

    Ok(BuildProfileMetrics {
        app_state_sessions: app_state.sessions.len(),
        app_state_build_ms,
        app_state_encode_ms,
        full_state_sessions: full_state.sessions.len(),
        full_state_build_ms,
        full_state_encode_ms,
        snapshot_entries: snapshot.entries.len(),
        snapshot_ms,
        snapshot_encode_ms,
        append_p50_ms,
        append_p95_ms,
        normalize_frames,
        normalize_events,
        normalize_total_ms,
    })
}

fn synthetic_entry_payload(sequence: i64, entries: i64) -> (&'static str, &'static str) {
    match (sequence % 4, sequence == entries) {
        (_, true) => (
            "turn.completed",
            r#"{"status":"completed","data":{"turnId":"fixture"}}"#,
        ),
        (1, _) => (
            "user.message",
            r#"{"role":"user","text":"Follow the parser from the caller and check how malformed input is handled."}"#,
        ),
        (2, _) => (
            "turn.started",
            r#"{"status":"inProgress","data":{"turnId":"fixture"}}"#,
        ),
        _ => (
            "assistant.message",
            r#"{"role":"assistant","text":"The parser returns a typed error from the input boundary and preserves its original location."}"#,
        ),
    }
}

fn seed_synthetic_db(
    db: &Connection,
    chats: i64,
    background: i64,
    chat_entries: i64,
    deep_chat_entries: i64,
) -> BenchResult {
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT OR IGNORE INTO projects (id,name,path,created_at)
         VALUES ('perf-project','Bridge','/tmp/bridge-perf','2026-01-01T00:00:00Z')",
        [],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO workspaces (id,project_id,city,title,branch,path,status,created_at)
         VALUES ('perf-workspace','perf-project','Workspace','Profile bench','main','/tmp/bridge-perf','ready','2026-01-01T00:00:00Z')",
        [],
    )?;
    {
        let mut session = tx.prepare(
            "INSERT INTO sessions (id,workspace_id,harness,label,status,kind,model,cwd,depth,started_at,ended_at)
             VALUES (?1,'perf-workspace','codex',?2,?3,?4,'standard','/tmp/bridge-perf',0,'2026-01-01T00:00:00Z','2026-01-01T00:02:00Z')",
        )?;
        let mut entry = tx.prepare(
            "INSERT INTO session_entries (id,session_id,parent_entry_id,sequence,semantic_schema_version,
                    kind,payload,context_visibility,token_estimate,created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'2026-01-01T00:00:00Z')",
        )?;
        let mut head = tx.prepare(
            "INSERT INTO session_heads (session_id,active_entry_id,updated_at)
             VALUES (?1,?2,'2026-01-01T00:02:00Z')",
        )?;
        for index in 0..chats + background {
            let (id, kind, label, status, entries) = if index == 0 {
                (
                    "chat-0".to_owned(),
                    "direct",
                    "Deep chat",
                    "stopped",
                    deep_chat_entries,
                )
            } else if index < chats {
                (
                    format!("chat-{index}"),
                    "direct",
                    "Parser investigation",
                    "stopped",
                    chat_entries,
                )
            } else {
                let bg = index - chats;
                let kind = SYNTHETIC_BACKGROUND_KINDS[bg as usize % SYNTHETIC_BACKGROUND_KINDS.len()];
                (format!("run-{bg}"), kind, "Background run", "completed", 3)
            };
            session.execute(params![id, label, status, kind])?;
            let mut parent: Option<String> = None;
            for seq in 1..=entries {
                let (entry_kind, payload) = synthetic_entry_payload(seq, entries);
                let entry_id = format!("{id}-{seq}");
                let visible = if matches!(entry_kind, "user.message" | "assistant.message") {
                    "eligible"
                } else {
                    "hidden"
                };
                entry.execute(params![
                    entry_id,
                    id,
                    parent,
                    seq,
                    crate::model::SEMANTIC_EVENT_SCHEMA_VERSION,
                    entry_kind,
                    payload,
                    visible,
                    (visible == "eligible").then_some(22),
                ])?;
                parent = Some(entry_id);
            }
            head.execute(params![id, parent])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// Seeds a new `bridge.db` at `path`. Refuses an existing file: a mistyped
/// path could be a live `bridge.db`, and a leftover `-wal` would be replayed
/// into the new database.
fn write_synthetic_fixture(
    path: &std::path::Path,
    chats: i64,
    background: i64,
    chat_entries: i64,
    deep_chat_entries: i64,
) -> BenchResult {
    for suffix in ["", "-wal", "-shm"] {
        let mut candidate = path.as_os_str().to_owned();
        candidate.push(suffix);
        let candidate = PathBuf::from(candidate);
        if candidate.exists() {
            return Err(format!(
                "{} already exists; BRIDGE_PERF_OUT must name a new file",
                candidate.display()
            )
            .into());
        }
    }
    let db = store::open(path)?;
    seed_synthetic_db(&db, chats, background, chat_entries, deep_chat_entries)
}

/// Generates a deterministic large synthetic `bridge.db` for offline
/// build-profile benchmarks when no copied live database is available.
#[test]
#[ignore = "benchmark helper: set BRIDGE_PERF_OUT to a new scratch bridge.db path"]
fn perf_bench_generate_fixture() -> BenchResult {
    let Some(path) = std::env::var_os("BRIDGE_PERF_OUT").map(PathBuf::from) else {
        return Ok(());
    };
    write_synthetic_fixture(
        &path,
        SYNTHETIC_CHATS,
        SYNTHETIC_BACKGROUND,
        SYNTHETIC_CHAT_ENTRIES,
        SYNTHETIC_DEEP_CHAT_ENTRIES,
    )?;
    println!("Generated synthetic bridge.db at {}", path.display());
    Ok(())
}

/// Offline build-profile benchmark: opens a copied `bridge.db` through
/// `store::open` (never booting `BridgeCore` or signalling adapters) and times
/// `store::state`, forest snapshot, rolled-back entry append, and frame
/// normalization.
#[test]
#[ignore = "benchmark: set BRIDGE_PERF_DB to a copy of bridge.db"]
fn perf_bench_build_profile() -> BenchResult {
    let Some(path) = perf_db() else {
        return Ok(());
    };
    let db = store::open(&path)?;
    let metrics = measure_build_profile(&db, BUILD_PROFILE_APPENDS, BUILD_PROFILE_NORMALIZE_ROUNDS)?;
    let us_per_frame = (metrics.normalize_total_ms * 1000.0) / metrics.normalize_frames as f64;
    println!(
        "P1 store::state (app)      sessions={:>6} build={:>8.2} ms  encode={:>8.2} ms",
        metrics.app_state_sessions, metrics.app_state_build_ms, metrics.app_state_encode_ms
    );
    println!(
        "P1 store::state (full)     sessions={:>6} build={:>8.2} ms  encode={:>8.2} ms",
        metrics.full_state_sessions, metrics.full_state_build_ms, metrics.full_state_encode_ms
    );
    println!(
        "P2 forest snapshot         entries={:>7} build={:>8.2} ms  encode={:>8.2} ms",
        metrics.snapshot_entries, metrics.snapshot_ms, metrics.snapshot_encode_ms
    );
    println!(
        "P3 entry append            n={:<13} p50={:>8.3} ms  p95={:>8.3} ms",
        BUILD_PROFILE_APPENDS, metrics.append_p50_ms, metrics.append_p95_ms
    );
    println!(
        "P4 frame normalization     frames={:<8} total={:>8.2} ms  per_frame={:>6.2} us  events={:?}",
        metrics.normalize_frames, metrics.normalize_total_ms, us_per_frame, metrics.normalize_events
    );
    Ok(())
}

#[test]
fn perf_bench_build_profile_smoke() -> BenchResult {
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("bridge.db");
    write_synthetic_fixture(&db_path, 2, 3, 4, 8)?;
    let db = store::open(&db_path)?;
    let fingerprint = |db: &Connection| -> rusqlite::Result<(i64, String)> {
        let entries = db.query_row("SELECT COUNT(*) FROM session_entries", [], |row| row.get(0))?;
        let heads = db.query_row(
            "SELECT group_concat(session_id || '=' || active_entry_id, ',') FROM
               (SELECT session_id, active_entry_id FROM session_heads ORDER BY session_id)",
            [],
            |row| row.get(0),
        )?;
        Ok((entries, heads))
    };
    let before = fingerprint(&db)?;
    let metrics = measure_build_profile(&db, 3, 2)?;
    assert_eq!(fingerprint(&db)?, before, "append benchmark must roll back");
    assert_eq!(metrics.app_state_sessions, 2);
    assert_eq!(metrics.full_state_sessions, 5);
    assert_eq!(metrics.snapshot_entries, 8);
    for (provider, events) in ["claude", "codex", "opencode"].iter().zip(metrics.normalize_events) {
        assert!(events > 0, "{provider} sample frames produced no events");
    }

    let error = write_synthetic_fixture(&db_path, 1, 0, 1, 1)
        .expect_err("an existing database must not be overwritten");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(fingerprint(&db)?, before, "a refused fixture leaves the file alone");
    Ok(())
}

/// B7: the one-time purge of imported runs (Bridge's own background runs and
/// slash-command probes an early import brought in as chats) on a copy of a
/// real database, and what it does to the app state read. Destructive: point
/// BRIDGE_PERF_DB at a throwaway copy. BRIDGE_PERF_DATA_DIR names the data
/// folder the copy came from, so its runs are recognized as Bridge's.
#[test]
#[ignore = "benchmark: set BRIDGE_PERF_DB to a throwaway copy of bridge.db"]
fn perf_bench_purge_imported_runs() {
    let Some(path) = perf_db() else { return };
    let data_dir = std::env::var_os("BRIDGE_PERF_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| path.parent().unwrap().to_path_buf());
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    let rules = crate::import_placement::Rules::new(&data_dir, &home);
    let db = crate::runtime::DbLock::new(Connection::open(&path).unwrap());
    let measure = |label: &str| {
        let started = Instant::now();
        let state = store::state(&db.lock().unwrap()).unwrap();
        let build = started.elapsed();
        let bytes = serde_json::to_vec(&state).unwrap().len();
        let imported = state.sessions.iter().filter(|s| s.kind == "imported").count();
        println!(
            "B7 {label} sessions={:>6} imported={imported:>6} build={:>8.1} ms bytes={:>6.2} MB",
            state.sessions.len(),
            ms(build),
            bytes as f64 / 1_048_576.0
        );
    };
    measure("before");
    let started = Instant::now();
    let purge = crate::import_placement::purge_background(&db, &rules).unwrap();
    println!(
        "B7 purge removed={} batches={} longest_hold={:.1} ms total={:.1} s",
        purge.removed,
        purge.batches,
        ms(purge.longest_hold),
        started.elapsed().as_secs_f64()
    );
    measure("after ");
    // What a state read costs with deltas: the first read whole, then a read
    // after one chat changed.
    let revisions = crate::app_state_delta::AppStateRevisions::default();
    let state = store::state(&db.lock().unwrap()).unwrap();
    let started = Instant::now();
    let first = revisions.answer(state.clone(), None).unwrap();
    let first_ms = ms(started.elapsed());
    let mut changed = state;
    if let Some(session) = changed.sessions.last_mut() {
        session.title = Some("renamed by the bench".into());
    }
    let started = Instant::now();
    let delta = revisions.answer(changed, Some(&first.revision)).unwrap();
    let delta_ms = ms(started.elapsed());
    println!(
        "B7 delta first={:>8.2} MB ({first_ms:.1} ms)  one change={:>8.1} KB ({delta_ms:.1} ms) sessions={}",
        serde_json::to_vec(&first).unwrap().len() as f64 / 1_048_576.0,
        serde_json::to_vec(&delta).unwrap().len() as f64 / 1024.0,
        delta.sessions.len()
    );
}
