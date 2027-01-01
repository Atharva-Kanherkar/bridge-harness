//! The #107 verification checklist, client-side: reconnect-and-replay after a
//! daemon restart, deterministic recovery from live-channel lag, a pending
//! approval surviving a reconnect, visible second-owner errors, and the exec
//! one-shot driving a real daemon binary-style flow end to end.

#[path = "../../bridged/tests/test_agents/mod.rs"]
mod test_agents;

use bridge_client::{ClientError, DaemonClient, Endpoint, SessionEventStream};
use bridge_protocol::MethodName;
use serde_json::json;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

fn seed_data_dir(data_dir: &Path) {
    let db = bridge_core::store::open(&data_dir.join("bridge.db")).unwrap();
    let mut opencode = bridge_core::agent_config::state(&db)
        .unwrap()
        .harnesses
        .into_iter()
        .find(|harness| harness.id == "opencode")
        .unwrap();
    opencode.advanced = serde_json::json!({
        "executablePath": data_dir.join("missing-opencode").to_string_lossy(),
    });
    bridge_core::agent_config::save_harness(&db, opencode).unwrap();
}

#[test]
fn tokens_warns_on_stderr_only_for_the_default_database() {
    let dir = tempfile::tempdir().unwrap();
    seed_data_dir(dir.path());
    let database = dir.path().join("bridge.db");
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_bridge"))
            .env("BRIDGE_DATA_DIR", dir.path())
            .args(["tokens", "--json", "--since", "2026-01-01"])
            .args(args)
            .output()
            .unwrap()
    };

    let implicit = run(&[]);
    assert!(implicit.status.success(), "{implicit:?}");
    let report: serde_json::Value = serde_json::from_slice(&implicit.stdout).unwrap();
    assert_eq!(report["cohort"], "orchestrator");
    let note = format!(
        "bridge tokens: using the default database at {}. Use --database <path> to report on a backup copy. A report on a live database can delay WAL checkpoints.\n",
        database.display(),
    );
    assert_eq!(std::str::from_utf8(&implicit.stderr).unwrap(), note);

    for args in [
        ["--database", database.to_str().unwrap()],
        ["--data-dir", dir.path().to_str().unwrap()],
    ] {
        let explicit = run(&args);
        assert!(explicit.status.success(), "{explicit:?}");
        assert_eq!(explicit.stdout, implicit.stdout);
        assert!(explicit.stderr.is_empty(), "{explicit:?}");
    }
}

struct RunningDaemon {
    daemon: std::sync::Arc<bridged::Daemon>,
    accept_loop: Option<std::thread::JoinHandle<()>>,
}

impl RunningDaemon {
    fn start(data_dir: &Path) -> RunningDaemon {
        test_agents::allow_only(&[]);
        let (daemon, listener) = bridged::Daemon::start(bridged::DaemonConfig {
            data_dir: data_dir.to_path_buf(),
            socket_path: None,
            health_addr: None,
            browser_extension_path: data_dir.join("no-extension"),
            handshake_timeout: Duration::from_secs(5),
        })
        .expect("daemon starts");
        let daemon = std::sync::Arc::new(daemon);
        let serve_daemon = daemon.clone();
        let accept_loop = std::thread::spawn(move || {
            bridged::serve(&serve_daemon, listener).expect("accept loop serves");
        });
        RunningDaemon { daemon, accept_loop: Some(accept_loop) }
    }

    fn stop(mut self) {
        self.daemon.state.shutting_down.request();
        if let Some(handle) = self.accept_loop.take() {
            handle.join().unwrap();
        }
        self.daemon.shutdown(Duration::from_secs(5));
    }
}

fn connect(data_dir: &Path) -> DaemonClient {
    let mut client =
        DaemonClient::connect(&Endpoint::for_data_dir(data_dir).unwrap()).expect("client connects");
    client.set_call_timeout(Duration::from_secs(30));
    client
}

fn create_chat(client: &DaemonClient) -> String {
    let created = client
        .call(MethodName::CreateChatId, Some(json!({"harness": "shell"})))
        .unwrap();
    created["sessionId"].as_str().unwrap().to_owned()
}

fn persist_durable(daemon: &bridged::Daemon, session_id: &str, text: &str) -> bridge_core::model::AgentEvent {
    let db = daemon.core.db.lock().unwrap();
    bridge_core::store::session_event(
        &db,
        session_id,
        &bridge_core::agent::NormalizedEvent {
            kind: "message.completed".into(),
            item_id: None,
            role: Some("assistant".into()),
            status: Some("completed".into()),
            title: None,
            text: Some(text.into()),
            data: json!({}),
        },
        &json!({"adapter": "test"}),
    )
    .unwrap()
}

/// Persist a durable event and publish it on the bus, as a live mutation does.
fn publish_durable(daemon: &bridged::Daemon, session_id: &str, text: &str) -> i64 {
    let event = persist_durable(daemon, session_id, text);
    daemon
        .core
        .events
        .publish(bridge_core::events::CoreEvent::Agent(event.clone()));
    event.sequence
}

#[test]
fn a_daemon_restart_is_survived_by_reconnect_and_cursor_replay() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);

    // First daemon: stream the first two events live.
    let first = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let session_id = create_chat(&client);
    let mut stream = SessionEventStream::new(&client, session_id.clone(), 0).unwrap();
    publish_durable(&first.daemon, &session_id, "one");
    publish_durable(&first.daemon, &session_id, "two");
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut seen = Vec::new();
    while seen.len() < 2 {
        let event = stream.next(deadline).unwrap().expect("live events arrive");
        if event.sequence > 0 {
            seen.push(event.sequence);
        }
    }
    let cursor = stream.cursor();

    // The daemon dies and is replaced; the old connection reports itself dead.
    first.stop();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match stream.next(deadline) {
            Err(ClientError::Disconnected) => break,
            Ok(_) => continue,
            Err(other) => panic!("expected a disconnect, got {other}"),
        }
    }
    let second = RunningDaemon::start(data_dir);
    // Events landed while this client was disconnected.
    publish_durable(&second.daemon, &session_id, "three");
    publish_durable(&second.daemon, &session_id, "four");

    // Reconnect and resume from the cursor: replay hands over exactly the
    // missed durable events, in order, no duplicates.
    let client = connect(data_dir);
    let mut resumed = SessionEventStream::new(&client, session_id.clone(), cursor).unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut recovered = Vec::new();
    while recovered.len() < 2 {
        let event = resumed.next(deadline).unwrap().expect("replay recovers missed events");
        recovered.push((event.sequence, event.payload["text"].as_str().unwrap().to_owned()));
    }
    let sequences: Vec<i64> = recovered.iter().map(|(sequence, _)| *sequence).collect();
    assert_eq!(sequences, {
        let mut expected = seen.clone();
        expected.iter_mut().for_each(|sequence| *sequence += 2);
        expected
    }, "contiguous continuation of the pre-restart cursor");
    assert_eq!(
        recovered.iter().map(|(_, text)| text.as_str()).collect::<Vec<_>>(),
        ["three", "four"]
    );

    second.stop();
}

#[test]
fn live_channel_lag_is_recovered_deterministically_with_no_gaps() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let session_id = create_chat(&client);
    let mut stream = SessionEventStream::new(&client, session_id.clone(), 0).unwrap();

    // Far more durable events than the per-connection queue holds, published
    // while this client reads nothing: the daemon must drop live frames and
    // owe a stream-lagged marker.
    const TOTAL: i64 = 3000;
    for index in 0..TOTAL {
        publish_durable(&running.daemon, &session_id, &format!("event {index}"));
    }

    // Now drain: replayed and live events must interleave into exactly
    // 1..=TOTAL with no gaps and no duplicates.
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut next_expected = 1i64;
    while next_expected <= TOTAL {
        let event = stream
            .next(deadline)
            .unwrap()
            .unwrap_or_else(|| panic!("stalled waiting for sequence {next_expected}"));
        if event.sequence == 0 {
            continue;
        }
        assert_eq!(
            event.sequence, next_expected,
            "durable events arrive exactly once, in order"
        );
        next_expected += 1;
    }

    running.stop();
}

#[test]
fn corrupt_history_remains_attachable_and_lag_recovery_advances_past_it() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let session_id = create_chat(&client);

    fn corrupt(daemon: &bridged::Daemon, session_id: &str, sequence: i64) {
        let db = daemon.core.db.lock().unwrap();
        // Simulate on-disk corruption: normal application updates are checked
        // by the FTS trigger. Restore it before exercising daemon recovery.
        let update_trigger: String = db.query_row(
            "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='session_entries_au_fts'",
            [], |row| row.get(0),
        ).unwrap();
        db.execute_batch("DROP TRIGGER session_entries_au_fts").unwrap();
        db.execute(
            "UPDATE session_entries SET payload='not-json-sensitive-payload' WHERE session_id=?1 AND sequence=?2",
            rusqlite::params![session_id, sequence],
        ).unwrap();
        db.execute_batch(&update_trigger).unwrap();
    }

    for text in ["before", "damaged", "after"] {
        persist_durable(&running.daemon, &session_id, text);
    }
    corrupt(&running.daemon, &session_id, 2);

    let mut stream = SessionEventStream::new(&client, session_id.clone(), 0).unwrap();
    assert_eq!(stream.cursor(), 0);
    let deadline = Instant::now() + Duration::from_secs(30);
    for (sequence, kind) in [(1, "assistant.message"), (2, "entry.invalid"), (3, "assistant.message")] {
        let event = stream.next(deadline).unwrap().expect("attach returns every row");
        assert_eq!(event.sequence, sequence);
        assert_eq!(event.payload["kind"], kind);
        assert_eq!(stream.cursor(), sequence, "only delivery advances the cursor");
        if sequence == 2 {
            assert_eq!(event.payload["data"]["sequence"], 2);
            assert!(event.payload["data"]["reason"].as_str().unwrap().contains("JSON object"));
            assert!(!event.payload.to_string().contains("sensitive-payload"));
        }
    }

    // No live durable notification or sequence gap can recover these rows:
    // only the stream-lagged path below can discover them.
    for text in ["missed before", "missed damaged", "missed after"] {
        persist_durable(&running.daemon, &session_id, text);
    }
    corrupt(&running.daemon, &session_id, 5);
    let lag_probe = client.subscribe();
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut saw_lag = false;
    while Instant::now() < deadline {
        // Both subscriptions remain undrained during each burst. The probe
        // confirms a real daemon/client lag marker before recovery begins.
        for _ in 0..4096 {
            running.daemon.core.events.publish(bridge_core::events::CoreEvent::SessionOutput {
                session_id: session_id.clone(), terminal_id: "lag-test".into(), data: "transient".into(),
            });
        }
        if lag_probe.recv_timeout(Duration::from_millis(50)).is_ok_and(|event| event.method == "stream-lagged") {
            saw_lag = true;
            break;
        }
    }
    assert!(saw_lag, "the real notification channel must report lag");
    let deadline = Instant::now() + Duration::from_secs(30);
    for (sequence, kind) in [(4, "assistant.message"), (5, "entry.invalid"), (6, "assistant.message")] {
        let event = stream.next(deadline).unwrap().expect("lag recovery terminates");
        assert_eq!(event.sequence, sequence, "recovery returns each sequence once");
        assert_eq!(event.payload["kind"], kind);
        assert_eq!(stream.cursor(), sequence);
    }
    publish_durable(&running.daemon, &session_id, "live after recovery");
    let event = stream.next(deadline).unwrap().expect("live streaming continues");
    assert_eq!(event.sequence, 7);
    assert_eq!(stream.cursor(), 7);
    assert!(stream.next(Instant::now() + Duration::from_millis(100)).unwrap().is_none());
    assert!(client.replay_session_events(&session_id, stream.cursor()).unwrap().is_empty());
    running.stop();
}

#[test]
fn a_pending_approval_survives_a_reconnect() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);

    let first = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let session_id = create_chat(&client);
    let approval_sequence = {
        let db = first.daemon.core.db.lock().unwrap();
        bridge_core::store::session_event(
            &db,
            &session_id,
            &bridge_core::agent::NormalizedEvent {
                kind: "approval.requested".into(),
                item_id: Some("tool-1".into()),
                role: Some("tool".into()),
                status: Some("pending".into()),
                title: Some("Run cargo test".into()),
                text: None,
                data: json!({"requestId": "approval-1"}),
            },
            &json!({"adapter": "shell"}),
        )
        .unwrap()
        .sequence
    };
    drop(client);
    first.stop();

    // After the restart, the approval is still pending on durable history —
    // recovered, not dropped.
    let second = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let replayed = client.replay_session_events(&session_id, 0).unwrap();
    let pending: Vec<&serde_json::Value> = replayed
        .iter()
        .filter(|event| event["kind"] == json!("approval.requested"))
        .collect();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["sequence"].as_i64().unwrap(), approval_sequence);
    assert!(
        !replayed.iter().any(|event| event["kind"] == json!("approval.resolved")),
        "nothing resolved it behind the operator's back"
    );

    // And it is still actionable: resolving against the restarted daemon
    // reaches the adapter layer (which reports the process is gone — the
    // truthful state after a restart, not a dropped approval).
    let outcome = client.call(
        MethodName::ResolveApproval,
        Some(json!({
            "sessionId": session_id,
            "eventId": approval_sequence,
            "decision": "accept",
        })),
    );
    match outcome {
        Err(ClientError::Rpc(error)) => {
            assert!(
                error.message.contains("not running"),
                "the rejection names the dead adapter, got: {}",
                error.message
            );
        }
        other => panic!("expected the adapter-gone error, got {other:?}"),
    }

    second.stop();
}

#[test]
fn second_owners_are_rejected_with_visible_identity() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);

    let refused = bridged::Daemon::start(bridged::DaemonConfig {
        data_dir: data_dir.to_path_buf(),
        socket_path: Some(data_dir.join("second.sock")),
        health_addr: None,
        browser_extension_path: data_dir.join("no-extension"),
        handshake_timeout: Duration::from_secs(5),
    });
    let message = match refused {
        Err(error) => error.to_string(),
        Ok(_) => panic!("the lease must refuse a second owner"),
    };
    assert!(message.contains("a bridged daemon"), "{message}");
    assert!(message.contains(&std::process::id().to_string()), "{message}");

    running.stop();
}

#[test]
fn an_in_flight_turn_is_surfaced_stopped_after_graceful_shutdown() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);

    let first = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let session_id = create_chat(&client);
    {
        // A turn mid-flight: working status, active turn id.
        let db = first.daemon.core.db.lock().unwrap();
        db.execute(
            "UPDATE sessions SET status='working', active_turn_id='turn-1' WHERE id=?1",
            rusqlite::params![session_id],
        )
        .unwrap();
    }
    drop(client);
    first.stop();

    // The successor surfaces the interrupted turn as stopped — cleanly
    // recoverable, not stuck 'working' with a dead owner.
    let second = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let state = client.call(MethodName::GetState, None).unwrap();
    let session = state["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|session| session["id"] == json!(session_id))
        .unwrap();
    assert_eq!(
        session["status"],
        json!("stopped"),
        "the interrupted turn is surfaced as stopped, not left 'working'"
    );

    second.stop();
}

// --- bridge exec ---------------------------------------------------------------

fn run_exec(data_dir: &Path, extra: &[&str]) -> (std::process::ExitStatus, String, String) {
    test_agents::allow_only(&[]);
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_bridge"))
        .arg("exec")
        .arg("--json")
        .args(["--data-dir", data_dir.to_str().unwrap()])
        .args(extra)
        .output()
        .expect("bridge exec runs");
    (
        output.status,
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

#[test]
fn exec_attaches_to_a_running_daemon_for_a_one_shot_call() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);

    let (status, stdout, stderr) = run_exec(data_dir, &["--method", "health/health"]);
    assert!(status.success(), "stdout: {stdout}\nstderr: {stderr}");
    let line: serde_json::Value = serde_json::from_str(stdout.lines().next().unwrap()).unwrap();
    assert_eq!(line["type"], json!("result"));
    assert_eq!(line["result"]["ok"], json!(true));

    running.stop();
}

#[test]
fn exec_self_hosts_when_no_daemon_is_running_and_leaves_nothing_behind() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);

    let (status, stdout, stderr) = run_exec(
        data_dir,
        &["--method", "workspaces/create_workspace", "--params", r#"{"title":"CI"}"#],
    );
    assert!(status.success(), "stdout: {stdout}\nstderr: {stderr}");
    let line: serde_json::Value = serde_json::from_str(stdout.lines().next().unwrap()).unwrap();
    assert_eq!(line["result"]["workspaces"][0]["title"], json!("CI"));

    // One-shot means one-shot: the lease is free again (a new owner starts
    // instantly) and the state the call created is durable.
    let running = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let state = client.call(MethodName::GetState, None).unwrap();
    assert_eq!(state["workspaces"][0]["title"], json!("CI"));
    running.stop();
}

#[test]
fn exec_reports_rpc_errors_as_json_and_a_nonzero_exit() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);

    let (status, stdout, _) = run_exec(
        data_dir,
        &["--method", "workspaces/create_workspace", "--params", r#"{"nope":true}"#],
    );
    assert!(!status.success());
    let line: serde_json::Value = serde_json::from_str(stdout.lines().next().unwrap()).unwrap();
    assert_eq!(line["type"], json!("error"));
    assert_eq!(line["code"], json!(-32602));
}

#[test]
fn exec_refuses_a_directory_owned_by_another_process_with_identity() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    // An embedded owner (the desktop app) holds the lease with no socket to
    // attach to: exec can neither attach nor self-host, and must say who owns
    // the directory instead of failing opaquely.
    let _embedded = bridge_core::ownership::DataDirLease::acquire(
        data_dir,
        bridge_core::ownership::OwnerKind::Embedded,
    )
    .unwrap();

    let (status, _, stderr) = run_exec(data_dir, &["--method", "health/health"]);
    assert!(!status.success());
    assert!(stderr.contains("desktop app"), "stderr: {stderr}");
    assert!(stderr.contains(&std::process::id().to_string()), "stderr: {stderr}");
}

#[test]
fn the_cursor_reflects_delivery_not_queueing() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let session_id = create_chat(&client);
    for text in ["one", "two", "three"] {
        publish_durable(&running.daemon, &session_id, text);
    }

    // The stream replays all three on subscribe, but has delivered nothing:
    // resuming from cursor() must not skip the queued backlog.
    let mut stream = SessionEventStream::new(&client, session_id.clone(), 0).unwrap();
    assert_eq!(stream.cursor(), 0, "nothing delivered yet");
    let first = stream.next(Instant::now() + Duration::from_secs(10)).unwrap().unwrap();
    assert_eq!(first.sequence, 1);
    assert_eq!(stream.cursor(), 1, "the cursor is the last DELIVERED sequence");

    // A consumer that reconnects from that cursor sees two and three — the
    // queued-but-undelivered events are not lost.
    let mut resumed = SessionEventStream::new(&client, session_id.clone(), stream.cursor()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let texts: Vec<String> = (0..2)
        .map(|_| {
            resumed.next(deadline).unwrap().unwrap().payload["text"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_eq!(texts, ["two", "three"]);

    running.stop();
}

#[test]
fn concurrent_session_streams_do_not_steal_each_others_events() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let session_a = create_chat(&client);
    let session_b = create_chat(&client);

    let mut stream_a = SessionEventStream::new(&client, session_a.clone(), 0).unwrap();
    let mut stream_b = SessionEventStream::new(&client, session_b.clone(), 0).unwrap();
    // Interleave events across both sessions on one connection.
    publish_durable(&running.daemon, &session_a, "a1");
    publish_durable(&running.daemon, &session_b, "b1");
    publish_durable(&running.daemon, &session_a, "a2");
    publish_durable(&running.daemon, &session_b, "b2");

    let deadline = Instant::now() + Duration::from_secs(15);
    let drain = |stream: &mut SessionEventStream| -> Vec<String> {
        (0..2)
            .map(|_| {
                stream.next(deadline).unwrap().expect("both streams see their events").payload
                    ["text"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect()
    };
    // Order matters: stream A drains first — with a shared consumer it would
    // have discarded B's frames while searching for its own.
    assert_eq!(drain(&mut stream_a), ["a1", "a2"]);
    assert_eq!(drain(&mut stream_b), ["b1", "b2"]);

    running.stop();
}

#[test]
fn dropped_clients_release_their_daemon_connection_slots() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);

    // More connect/drop cycles than the daemon has slots: if dropping a
    // client leaked its reader-side socket, the daemon would refuse long
    // before the end.
    for round in 0..(bridged::MAX_CONNECTIONS + 8) {
        let client = connect(data_dir);
        let health = client.call(MethodName::Health, None);
        assert!(health.is_ok(), "round {round}: {health:?}");
        drop(client);
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while running.daemon.state.connections.load(Ordering::SeqCst) > 0 {
        assert!(
            Instant::now() < deadline,
            "{} slot(s) still occupied after every client dropped",
            running.daemon.state.connections.load(Ordering::SeqCst)
        );
        std::thread::sleep(Duration::from_millis(20));
    }

    running.stop();
}

#[test]
fn a_timed_out_call_does_not_desynchronize_the_next_one() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);
    let client = connect(data_dir);

    // A zero budget times out before the (fast) response arrives...
    let timed_out = client.call_with_timeout(MethodName::GetState, None, Duration::ZERO);
    assert!(matches!(timed_out, Err(ClientError::Timeout)), "{timed_out:?}");
    // ...and the stale response is discarded by id: the next call pairs with
    // its own response instead of the leftover one.
    let health = client.call(MethodName::Health, None).unwrap();
    assert_eq!(health["ok"], json!(true));
    let state = client.call(MethodName::GetState, None).unwrap();
    assert!(state["sessions"].is_array());

    running.stop();
}

#[test]
fn concurrent_chat_creators_receive_their_own_committed_identity() {
    let dir = tempfile::tempdir().unwrap();
    seed_data_dir(dir.path());
    let daemon = RunningDaemon::start(dir.path());
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
    let creators: Vec<_> = (0..8).map(|index| {
        let client = connect(dir.path());
        let barrier = barrier.clone();
        std::thread::spawn(move || {
            let title = format!("creator {index}");
            barrier.wait();
            let result = client.call(MethodName::CreateChatId, Some(json!({
                "harness": "shell", "title": title,
            }))).unwrap();
            (result["sessionId"].as_str().unwrap().to_owned(), title)
        })
    }).collect();
    let created: Vec<_> = creators.into_iter().map(|thread| thread.join().unwrap()).collect();
    let client = connect(dir.path());
    let state = client.call(MethodName::GetState, None).unwrap();
    let sessions = state["sessions"].as_array().unwrap();
    let mut ids = std::collections::HashSet::new();
    for (id, title) in created {
        assert!(ids.insert(id.clone()), "creators must receive distinct identities");
        let session = sessions.iter().find(|session| session["id"] == id).unwrap();
        assert_eq!(session["title"], title);
    }
    drop(client);
    daemon.stop();
}

fn run_bridge(data_dir: &Path, args: &[&str]) -> (std::process::ExitStatus, String, String) {
    test_agents::allow_only(&[]);
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_bridge"))
        .args(args)
        .args(["--data-dir", data_dir.to_str().unwrap()])
        .output()
        .expect("bridge runs");
    (output.status, String::from_utf8_lossy(&output.stdout).into_owned(), String::from_utf8_lossy(&output.stderr).into_owned())
}

#[test]
fn status_reports_a_stopped_bridge_without_starting_one() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    let (status, stdout, stderr) = run_bridge(data_dir, &["status", "--json"]);
    assert!(status.success(), "stderr: {stderr}");
    let summary: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(summary, json!({ "running": false, "working": 0, "waiting": 0, "sessions": [] }));
    // A bar polling for counts must not boot the runtime: nothing was hosted.
    assert!(!data_dir.join("bridge.db").exists());
}

#[test]
fn status_and_sessions_read_a_running_daemon() {
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let session_id = create_chat(&client);

    let (status, stdout, stderr) = run_bridge(data_dir, &["status", "--json"]);
    assert!(status.success(), "stderr: {stderr}");
    let summary: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    assert_eq!(summary["running"], json!(true));
    assert!(summary["working"].is_u64() && summary["waiting"].is_u64());

    let (status, stdout, stderr) = run_bridge(data_dir, &["sessions", "--json"]);
    assert!(status.success(), "stderr: {stderr}");
    let sessions: serde_json::Value = serde_json::from_str(stdout.trim()).unwrap();
    assert!(sessions.as_array().unwrap().iter().any(|session| session["id"] == json!(session_id)));

    drop(client);
    running.stop();
}

#[test]
fn the_cli_resolves_approvals_through_the_daemons_own_resolution_path() {
    // The CLI adds no resolution logic of its own: it calls the same
    // approvals/resolve_approval the in-app button does, so the core's
    // atomic claim (tested in bridge-core) is what makes a resolution happen
    // once. Here no adapter is live, and the daemon's refusal must come back
    // as a failure rather than a silent success.
    let fixture = tempfile::tempdir().unwrap();
    let data_dir = fixture.path();
    seed_data_dir(data_dir);
    let running = RunningDaemon::start(data_dir);
    let client = connect(data_dir);
    let session_id = create_chat(&client);
    let sequence = {
        let db = running.daemon.core.db.lock().unwrap();
        bridge_core::store::session_event(
            &db,
            &session_id,
            &bridge_core::agent::NormalizedEvent {
                kind: "approval.requested".into(),
                item_id: Some("tool-1".into()),
                role: Some("tool".into()),
                status: Some("pending".into()),
                title: Some("Run cargo test".into()),
                text: None,
                data: json!({"requestId": "approval-1"}),
            },
            &json!({"adapter": "shell"}),
        )
        .unwrap()
        .sequence
    };
    let event = sequence.to_string();
    let (status, stdout, stderr) = run_bridge(data_dir, &["approval", "decline", &session_id, &event]);
    assert_eq!(status.code(), Some(1), "stdout: {stdout}");
    assert!(stderr.contains("not running"), "the daemon's own reason is surfaced: {stderr}");
    assert!(stdout.is_empty());

    let (bad, _, _) = run_bridge(data_dir, &["approval", "approve", &session_id, &event]);
    assert_eq!(bad.code(), Some(2), "unknown actions are a usage error");
    let (bad_event, _, _) = run_bridge(data_dir, &["approval", "decline", &session_id, "not-a-number"]);
    assert_eq!(bad_event.code(), Some(2));
    drop(client);
    running.stop();
}
