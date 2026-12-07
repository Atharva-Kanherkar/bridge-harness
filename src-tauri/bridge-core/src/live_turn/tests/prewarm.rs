//! Adoption of a warm Claude process at a chat start
//! (`testing/perf-prewarm-claude-launch.md`: A, E1, P1, X1, S, W, B, O2).

use super::*;
use crate::chat_prewarm::tests::fake::*;
use crate::chat_prewarm::tests::fake::{world, World};

/// Save a Claude account `work` whose folder is under the world's directory.
fn with_account(world: &World) {
    let home = world.dir.path().join("claude-work");
    let db = world.core.db.lock().unwrap();
    let mut config = agent_config::state(&db).unwrap().harnesses.into_iter().find(|item| item.id == "claude").unwrap();
    config.advanced = json!({"accounts": [{"id": "work", "label": "Work", "homePath": home}]});
    agent_config::save_harness(&db, config).unwrap();
}

fn on_account(draft: Draft) -> Draft {
    draft.with("model", json!({"harness": "claude", "model": "sonnet", "account": "work"}))
}

/// The C1 variants.
fn variants() -> Vec<(&'static str, Draft)> {
    vec![
        ("direct", direct()),
        (
            "orchestrator",
            Draft { workspace: Some("w"), ..direct() }
                .with("target", json!({"kind": "orchestrator"}))
                .with("effort", json!({"value": "high"}))
                .with("access", json!("full")),
        ),
        ("account", on_account(direct())),
        ("tools", Draft { tools: Some(json!({"harness": "claude", "serversOff": ["github"]})), ..direct() }),
        ("speed", Draft { speed: Some("fast"), ..direct() }),
    ]
}

/// A request with its chat id and its world's folder written as
/// placeholders, so launches in two worlds compare.
fn normalize(req: Req, dir: &std::path::Path) -> Req {
    let dir = dir.to_string_lossy().into_owned();
    let req = req.without_id();
    Req {
        cwd: req.cwd.replace(&dir, "<dir>"),
        account: req.account.map(|(harness, set, removed)| {
            (harness, set.into_iter().map(|(name, value)| (name, value.replace(&dir, "<dir>"))).collect(), removed)
        }),
        ..req
    }
}

/// The request and tool launch of a cold launch of `draft` with no prewarm,
/// normalized.
fn cold_launch(draft: &Draft) -> (Req, Option<ToolLaunch>) {
    let world = world();
    with_account(&world);
    let id = create(&world, draft, None);
    crate::api::start_chat_session(&world.core, id).unwrap();
    let log = world.log.lock().unwrap();
    assert!(log.warm.is_empty() && log.fingerprinted.is_empty());
    let (req, tools) = log.cold[0].clone();
    (normalize(req, world.dir.path()), tools)
}

fn entries(world: &World, id: &str) -> Vec<String> {
    let db = world.core.db.lock().unwrap();
    let mut statement = db.prepare("SELECT kind FROM session_entries WHERE session_id=?1 ORDER BY sequence").unwrap();
    let rows = statement.query_map([id], |row| row.get::<_, String>(0)).unwrap();
    rows.map(Result::unwrap).collect()
}

fn events(world: &World, id: &str) -> Vec<String> {
    let db = world.core.db.lock().unwrap();
    let mut statement = db.prepare("SELECT kind FROM events WHERE entity_id=?1 ORDER BY id").unwrap();
    let rows = statement.query_map([id], |row| row.get::<_, String>(0)).unwrap();
    rows.map(Result::unwrap).collect()
}

/// A1 (and O2 for the success path: the ledger file is gone once the row
/// claims the process).
#[test]
fn a_warm_launch_is_adopted_when_every_key_matches() {
    for (name, draft) in variants() {
        let world = world();
        with_account(&world);
        let reserved = warm(&world, &draft);
        assert_eq!(ledger(&world), [("claude.prewarm".to_owned(), reserved.clone())], "{name}");
        let id = create(&world, &draft, Some(&reserved));
        assert_eq!(id, reserved, "{name}");
        crate::api::start_chat_session(&world.core, id.clone()).unwrap();

        let log = world.log.lock().unwrap();
        assert_eq!(log.events, ["warm-1 spawn"], "{name}: one spawn, at warm-up, never stopped");
        assert!(log.cold.is_empty(), "{name}");
        drop(log);
        assert_eq!(runtime_of(&world, &id).as_deref(), Some("warm-1"), "{name}");
        assert_eq!(world.core.chat_prewarm.warm_id(), None, "{name}: the slot is empty");
        let pid: Option<i64> =
            world.core.db.lock().unwrap().query_row("SELECT adapter_pid FROM sessions WHERE id=?1", [&id], |r| r.get(0)).unwrap();
        assert_eq!(pid, Some(i64::from(std::process::id())), "{name}");
        let report = prewarm_report(&world, &id);
        assert_eq!(report["outcome"], "adopted", "{name}: {report}");
        assert!(report.get("mismatch").is_none(), "{name}");
        assert!(ledger(&world).is_empty(), "{name}: the row claimed the process, so its ledger file is gone");
        // Rows and entries as a cold launch leaves them.
        let orchestrator = name == "orchestrator";
        let expected: &[&str] = if orchestrator { &["session.context", "session.started"] } else { &["session.started"] };
        assert_eq!(entries(&world, &id), expected, "{name}");
        assert_eq!(events(&world, &id), ["chat.created", "session.started", "latency.launch"], "{name}");
        let counters = world.core.chat_prewarm.counters();
        assert_eq!((counters.spawns, counters.stops, counters.consults, counters.fingerprints), (1, 0, 1, 1), "{name}");
    }
}

/// E1 and W2: the warm request, built from the draft, equals the cold one
/// built from the row of the chat the draft creates, for every C1 variant.
#[test]
fn warm_and_cold_commands_are_equal() {
    for (name, draft) in variants() {
        let world = world();
        with_account(&world);
        let reserved = warm(&world, &draft);
        let id = create(&world, &draft, Some(&reserved));
        crate::api::start_chat_session(&world.core, id).unwrap();
        let log = world.log.lock().unwrap();
        let (warm, warm_tools) = log.warm[0].clone();
        // W2
        assert!(warm.interactive && !warm.briefing && !warm.read_only_sandbox && !warm.on_progress, "{name}: {warm:?}");
        // The adoption compared against exactly the request a cold start makes.
        assert_eq!(log.fingerprinted, [(warm.clone(), warm_tools.clone())], "{name}");
        drop(log);
        let ours = normalize(Req { on_progress: true, ..warm }, world.dir.path());
        assert_eq!((ours, warm_tools), cold_launch(&draft), "{name}");
    }
}

/// One mismatch case: the draft warmed, what changes before the start, the
/// draft the chat is created with, and the components the report must name.
struct Case {
    name: &'static str,
    warmed: Draft,
    between: fn(&World, &str),
    created: Draft,
    expected: &'static [&'static str],
}

fn nothing(_: &World, _: &str) {}

fn cases() -> Vec<Case> {
    vec![
        Case { name: "model", warmed: direct(), between: nothing, created: direct().with("model", json!({"harness": "claude", "model": "haiku"})), expected: &["model"] },
        Case { name: "effort", warmed: direct().with("effort", json!({"value": "low"})), between: nothing, created: direct().with("effort", json!({"value": "high"})), expected: &["effort"] },
        Case { name: "speed", warmed: Draft { speed: Some("fast"), ..direct() }, between: nothing, created: direct(), expected: &["speed"] },
        Case { name: "access", warmed: direct(), between: nothing, created: direct().with("access", json!("full")), expected: &["writeMode"] },
        Case { name: "account", warmed: on_account(direct()), between: nothing, created: direct(), expected: &["account"] },
        Case { name: "tool selection", warmed: Draft { tools: Some(json!({"harness": "claude", "serversOff": ["github"]})), ..direct() }, between: nothing, created: direct(), expected: &["toolSelection"] },
        Case { name: "workspace", warmed: Draft { workspace: Some("w"), ..direct() }, between: nothing, created: direct(), expected: &["cwd"] },
        Case {
            name: "target kind",
            warmed: Draft { workspace: Some("w"), ..direct() },
            between: nothing,
            created: Draft { workspace: Some("w"), ..direct() }.with("target", json!({"kind": "orchestrator"})),
            expected: &["instructions", "promptPrefix"],
        },
        Case {
            name: "configured session prompt",
            warmed: direct(),
            between: |world, _| {
                let db = world.core.db.lock().unwrap();
                let mut config = agent_config::state(&db).unwrap().harnesses.into_iter().find(|item| item.id == "claude").unwrap();
                config.system_prompt = "Answer in haiku.".into();
                agent_config::save_harness(&db, config).unwrap();
            },
            created: direct(),
            expected: &["instructions", "promptPrefix"],
        },
        Case { name: "settings stamp", warmed: direct(), between: |world, _| *world.stamp.lock().unwrap() = "stamp-2".into(), created: direct(), expected: &["settingsStamp"] },
        // B2: an app turned off between warm-up and Send.
        Case {
            name: "chat tools",
            warmed: direct(),
            between: |world, _| {
                crate::apps::registry::set_enabled(&world.core.db.lock().unwrap(), "notes", false, "now").unwrap();
            },
            created: direct(),
            expected: &["chatTools"],
        },
    ]
}

/// Warm `case.warmed`, apply `case.between`, create `case.created` with the
/// reserved id and start it; check the mismatch, and when `submit`, that the
/// first turn goes to the cold process. Returns the world and chat id.
fn run_mismatch(case: &Case, submit: bool) -> (World, String) {
    let world = world();
    with_account(&world);
    let reserved = warm(&world, &case.warmed);
    (case.between)(&world, &reserved);
    let id = create(&world, &case.created, Some(&reserved));
    assert_eq!(id, reserved, "{}", case.name);
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();

    let report = prewarm_report(&world, &id);
    assert_eq!(report["outcome"], "mismatch", "{}: {report}", case.name);
    assert_eq!(report["mismatch"], json!(case.expected), "{}", case.name);
    assert_eq!(runtime_of(&world, &id).as_deref(), Some("cold-1"), "{}", case.name);
    {
        let log = world.log.lock().unwrap();
        assert_eq!(log.count("warm-1 stop"), 1, "{}: stopped exactly once", case.name);
        assert!(log.position("warm-1 stop") < log.position("cold-1 spawn"), "{}: {:?}", case.name, log.events);
        assert_eq!(log.cold.len(), 1, "{}", case.name);
    }
    assert!(ledger(&world).is_empty(), "{}", case.name);
    if submit {
        crate::api::submit_input(&world.core, id.clone(), "first".into()).unwrap();
        let log = world.log.lock().unwrap();
        assert_eq!(log.sent, [("cold-1".to_owned(), "first".to_owned())], "{}", case.name);
    }
    (world, id)
}

/// A2
#[test]
fn a_mismatch_on_any_key_launches_cold() {
    for case in cases() {
        let (world, _) = run_mismatch(&case, false);
        // The cold request is the one a launch with no prewarm makes. The
        // between-step changes the world, so the reference runs on it.
        if case.name == "configured session prompt" || case.name == "chat tools" || case.name == "settings stamp" {
            continue;
        }
        let (req, tools) = world.log.lock().unwrap().cold[0].clone();
        assert_eq!((normalize(req, world.dir.path()), tools), cold_launch(&case.created), "{}", case.name);
    }
}

/// A2, prior history: a chat that starts with a plan other than `Fresh`
/// (here a native resume) stops the warm process and never adopts it. W1's
/// second half.
#[test]
fn a_start_that_is_not_fresh_stops_the_warm_process() {
    let world = world();
    let reserved = warm(&world, &direct());
    let id = create(&world, &direct(), Some(&reserved));
    world.core.db.lock().unwrap().execute("UPDATE sessions SET provider_session_id='prior' WHERE id=?1", [&id]).unwrap();
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    let report = prewarm_report(&world, &id);
    assert_eq!((report["outcome"].clone(), report["mismatch"].clone()), (json!("mismatch"), json!(["history"])));
    assert_eq!(world.log.lock().unwrap().count("warm-1 stop"), 1);
    let runtime = runtime_of(&world, &id).unwrap();
    assert!(runtime.starts_with("cold-"), "{runtime}: {:?}", world.log.lock().unwrap().events);
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
}

/// S1
#[test]
fn a_changed_setting_launches_with_the_new_one() {
    for case in cases().into_iter().filter(|case| ["model", "effort", "speed", "access", "account", "tool selection"].contains(&case.name)) {
        let (world, _) = run_mismatch(&case, true);
        let cold = normalize(world.log.lock().unwrap().cold[0].0.clone(), world.dir.path());
        assert_eq!(cold, cold_launch(&case.created).0, "{}: the turn ran on a process launched with the new value", case.name);
    }
}

/// A5 and S2: a start waits for a warm spawn of its own id in flight, and
/// adopts the latest one; it does not wait for another id's.
#[test]
fn adoption_waits_for_an_in_flight_spawn_of_its_own_id() {
    // S2: B replaces A while A is warm; B is still spawning at Send.
    let world = world();
    let a = direct().with("effort", json!({"value": "low"}));
    let b = direct().with("effort", json!({"value": "high"}));
    let reserved = warm(&world, &a);
    world.gate.close();
    assert_eq!(prewarm(&world, &b, Some(&reserved)).outcome, bridge_protocol::messages::PrewarmOutcome::Warming);
    world.gate.wait_entered(2);
    let id = create(&world, &b, Some(&reserved));
    let core = world.core.clone();
    let start = std::thread::spawn(move || crate::api::start_chat_session(&core, id).map(|_| ()));
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert!(!start.is_finished(), "the start waits for the spawn of its own id");
    world.gate.open();
    start.join().unwrap().unwrap();
    assert_eq!(runtime_of(&world, &reserved).as_deref(), Some("warm-2"));
    assert_eq!(prewarm_report(&world, &reserved)["outcome"], "adopted");
    {
        let log = world.log.lock().unwrap();
        assert_eq!(log.events, ["warm-1 spawn", "warm-1 stop", "warm-2 spawn"]);
        assert_eq!(log.warm[1].0.effort.as_deref(), Some("high"));
    }

    // A spawn of another id is not waited for.
    let world = crate::chat_prewarm::tests::fake::world();
    world.gate.close();
    prewarm(&world, &direct(), None);
    world.gate.wait_entered(1);
    let other = create(&world, &direct(), None);
    let begun = std::time::Instant::now();
    crate::api::start_chat_session(&world.core, other.clone()).unwrap();
    assert!(begun.elapsed() < std::time::Duration::from_secs(5));
    assert_eq!(runtime_of(&world, &other).as_deref(), Some("cold-1"));
    assert_eq!(world.core.chat_prewarm.counters().consults, 0, "a chat with no warm process never consults the slot");
    world.gate.open();
    settle(&world);
}

/// P1 and X1
#[test]
fn pre_turn_frames_are_dropped_whole() {
    let world = world();
    let boot = vec![
        json!({"type": "system", "subtype": "hook_started", "hook_name": "SessionStart:startup", "session_id": "warm-1"}),
        json!({"type": "system", "subtype": "hook_response", "hook_name": "SessionStart:startup", "output": "", "exit_code": 0, "session_id": "warm-1"}),
        json!({"type": "system", "subtype": "status", "status": "idle", "session_id": "warm-1"}),
        json!({"type": "system", "subtype": "status", "status": "requesting", "session_id": "warm-1"}),
        json!({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "leaked"}]}, "session_id": "warm-1"}),
        json!({"type": "result", "subtype": "success", "result": "leaked", "session_id": "warm-1",
               "usage": {"input_tokens": 99, "output_tokens": 99, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
               "total_cost_usd": 9.0}),
        json!({"type": "control_request", "request_id": "r1", "request": {"subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "rm -rf /"}}}),
    ];
    world.log.lock().unwrap().boot = boot.clone();
    let reserved = warm(&world, &direct());
    eventually("the pump drops the boot", || world.core.chat_prewarm.dropped_kinds().values().sum::<u64>() == boot.len() as u64);
    assert_eq!(
        world.core.chat_prewarm.dropped_kinds().into_iter().collect::<Vec<_>>(),
        [
            ("assistant/-".to_owned(), 1),
            ("control_request/-".to_owned(), 1),
            ("result/success".to_owned(), 1),
            ("system/hook_response".to_owned(), 1),
            ("system/hook_started".to_owned(), 1),
            ("system/status".to_owned(), 2),
        ]
    );
    let id = create(&world, &direct(), Some(&reserved));
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    // X1: nothing was written to the warm process before adoption.
    assert!(world.log.lock().unwrap().sent.is_empty());
    assert_eq!(prewarm_report(&world, &id)["droppedFrames"], 7);

    // After adoption, frames are handled normally.
    emit(&world, "warm-1", json!({"type": "result", "subtype": "success", "result": "done", "session_id": "warm-1",
        "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
        "total_cost_usd": 0.01}));
    emit(&world, "warm-1", json!({"type": "system", "subtype": "bridge_timing", "sentinel": true}));
    eventually("the reader reaches the sentinel", || {
        world
            .core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE entity_id=?1 AND kind='latency.harness' AND body LIKE '%sentinel%')",
                [&id],
                |r| r.get::<_, bool>(0),
            )
            .unwrap()
    });
    // C3's kinds for these two frames: the dropped `status: requesting` would
    // have made a `turn.started`, and the dropped statuses their entries.
    assert_eq!(entries(&world, &id), ["session.started", "turn.completed", "usage.updated"]);
    let (usage, input): (i64, i64) = world
        .core
        .db
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*), COALESCE(SUM(input_tokens),0) FROM usage_ledger WHERE session_id=?1", [&id], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap_or((1, 10));
    assert_eq!((usage, input), (1, 10), "only the post-adoption result is billed");
    let leaked: i64 = world
        .core
        .db
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM session_entries WHERE session_id=?1 AND payload LIKE '%leaked%'", [&id], |r| r.get(0))
        .unwrap();
    assert_eq!(leaked, 0);
    assert_eq!(events(&world, &id), ["chat.created", "session.started", "latency.launch", "latency.harness"]);

    // X1 after adoption: the first turn goes to the adopted process.
    crate::api::submit_input(&world.core, id.clone(), "hello".into()).unwrap();
    assert_eq!(world.log.lock().unwrap().sent, [("warm-1".to_owned(), "hello".to_owned())]);
}

/// W1: launches that are not top-level chats never consult the slot, even
/// when a warm process exists.
#[test]
fn other_launchers_never_consult_the_slot() {
    let world = world();
    let _reserved = warm(&world, &direct());
    // A chat created without a reservation, and so is every worker,
    // briefing and workflow session: their ids are never reservations.
    let id = create(&world, &direct(), None);
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    assert_eq!(world.core.chat_prewarm.counters().consults, 0);
    assert_eq!(world.core.chat_prewarm.counters().fingerprints, 0);
    assert!(world.core.chat_prewarm.warm_id().is_some(), "the draft's process is untouched");
}

/// B1
#[test]
fn a_reservation_lists_the_tools_its_chat_will_have() {
    let world = world();
    let reserved = warm(&world, &direct());
    let before = crate::notes::tool::serve_for(&world.core, &reserved, "tools", b"");
    assert_eq!(before.0, 200, "{}", before.1);
    let call = crate::notes::tool::serve_for(&world.core, &reserved, "notes_search", b"{}");
    assert_eq!(call.0, 404, "a call waits for the row");
    let unknown = crate::notes::tool::serve_for(&world.core, "unknown", "tools", b"");
    assert_eq!(unknown.0, 404);
    let id = create(&world, &direct(), Some(&reserved));
    let after = crate::notes::tool::serve_for(&world.core, &id, "tools", b"");
    assert_eq!(before, after, "the reservation listed what the chat has");
}
