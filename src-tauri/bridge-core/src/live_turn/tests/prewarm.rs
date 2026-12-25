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
    // The mismatched process ends beside the cold launch.
    settle(&world);
    {
        let log = world.log.lock().unwrap();
        assert_eq!(log.count("warm-1 stop"), 1, "{}: stopped exactly once", case.name);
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
        // The replaced one ends beside the spawn, so only the counts are fixed.
        assert_eq!((log.count("warm-1 spawn"), log.count("warm-1 stop"), log.count("warm-2 spawn"), log.events.len()), (1, 1, 1, 3), "{:?}", log.events);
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

/// S2, one step earlier: the draft's request is still waiting behind another
/// draft's spawn at Send. The start waits for it and adopts it.
#[test]
fn adoption_waits_for_a_request_of_its_own_id_still_queued() {
    let world = world();
    world.gate.close();
    prewarm(&world, &direct().with("effort", json!({"value": "low"})), None);
    world.gate.wait_entered(1);
    let reserved = prewarm(&world, &direct(), None).reserved_id.unwrap();
    let id = create(&world, &direct(), Some(&reserved));
    let core = world.core.clone();
    let start = std::thread::spawn(move || crate::api::start_chat_session(&core, id).map(|_| ()));
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert!(!start.is_finished(), "the start waits for the request of its own id");
    world.gate.open();
    start.join().unwrap().unwrap();
    assert_eq!(runtime_of(&world, &reserved).as_deref(), Some("warm-2"));
    assert_eq!(prewarm_report(&world, &reserved)["outcome"], "adopted");
}

/// S2's bound: a spawn of its own id that never lands holds the start for
/// `ADOPTION_WAIT` at most, then the chat launches cold.
#[test]
fn a_spawn_that_never_lands_holds_the_start_for_the_adoption_wait_only() {
    let world = world();
    world.gate.close();
    let reserved = prewarm(&world, &direct(), None).reserved_id.unwrap();
    world.gate.wait_entered(1);
    let id = create(&world, &direct(), Some(&reserved));
    let begun = std::time::Instant::now();
    crate::api::start_chat_session(&world.core, id).unwrap();
    let waited = begun.elapsed();
    assert!(waited >= std::time::Duration::from_secs(19), "{waited:?}");
    assert!(waited < std::time::Duration::from_secs(40), "{waited:?}");
    assert_eq!(runtime_of(&world, &reserved).as_deref(), Some("cold-1"));
    assert_eq!(prewarm_report(&world, &reserved)["outcome"], "gone");
    world.gate.open();
    settle(&world);
}

/// A spawn of its own id that fails while the start waits for it releases
/// the start at once, not at the end of the adoption wait.
#[test]
fn a_failed_spawn_releases_a_waiting_start_at_once() {
    let world = world();
    world.log.lock().unwrap().fail_warm = true;
    world.gate.close();
    let reserved = prewarm(&world, &direct(), None).reserved_id.unwrap();
    world.gate.wait_entered(1);
    let id = create(&world, &direct(), Some(&reserved));
    let core = world.core.clone();
    let start = std::thread::spawn(move || crate::api::start_chat_session(&core, id).map(|_| ()));
    std::thread::sleep(std::time::Duration::from_millis(300));
    assert!(!start.is_finished(), "the start waits for the spawn of its own id");
    let released = std::time::Instant::now();
    world.gate.open();
    start.join().unwrap().unwrap();
    assert!(released.elapsed() < std::time::Duration::from_secs(10), "{:?}", released.elapsed());
    assert_eq!(runtime_of(&world, &reserved).as_deref(), Some("cold-1"));
    assert_eq!(prewarm_report(&world, &reserved)["outcome"], "gone");
}

/// An empty provider id is no provider id: the chat is still fresh, so it
/// adopts its warm process rather than resuming.
#[test]
fn an_empty_provider_id_still_adopts() {
    let world = world();
    let reserved = warm(&world, &direct());
    let id = create(&world, &direct(), Some(&reserved));
    world.core.db.lock().unwrap().execute("UPDATE sessions SET provider_session_id='' WHERE id=?1", [&id]).unwrap();
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    assert_eq!(runtime_of(&world, &id).as_deref(), Some("warm-1"));
    assert_eq!(prewarm_report(&world, &id)["outcome"], "adopted");
}

/// The launch row's cwd, as before the `LaunchRow` refactor: an empty one is
/// no cwd, so the chat launches in its scratch folder.
#[test]
fn an_empty_cwd_launches_in_the_scratch_folder() {
    let world = world();
    let id = create(&world, &direct(), None);
    world.core.db.lock().unwrap().execute("UPDATE sessions SET cwd='' WHERE id=?1", [&id]).unwrap();
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    let log = world.log.lock().unwrap();
    assert_eq!(log.cold[0].0.cwd, world.core.chat_scratch_dir(&id).to_string_lossy());
}

/// A chat with forest entries never adopts, even when nothing in them
/// projects into a restoration (so its plan is still `Fresh`).
#[test]
fn a_chat_with_entries_never_adopts() {
    let world = world();
    let reserved = warm(&world, &direct());
    let id = create(&world, &direct(), Some(&reserved));
    world
        .core
        .db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO session_entries(id,session_id,sequence,kind,payload,created_at) VALUES('entry-1',?1,1,'note','{}','now')",
            [&id],
        )
        .unwrap();
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    let runtime = runtime_of(&world, &id).unwrap();
    assert!(runtime.starts_with("cold-"), "{runtime}");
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

/// T8 at the gate itself: a candidate whose process exited is reported dead
/// and stopped, and never fingerprinted. The start-level race test cannot pin
/// this, because the worker usually clears a dead process first.
#[test]
fn the_gate_reports_a_dead_candidate_without_fingerprinting_it() {
    let world = world();
    let id = warm(&world, &direct());
    let mut candidate = world.core.chat_prewarm.take(&id).unwrap();
    world.log.lock().unwrap().feeds.remove("warm-1");
    eventually("the pump sees the exit", || candidate.exited());
    let cwd = world.dir.path().to_string_lossy().into_owned();
    let request = adapters::StartRequest {
        session_id: Some(&id),
        cwd: &cwd,
        model: None,
        effort: None,
        speed: None,
        instructions: None,
        write_mode: None,
        read_only_sandbox: None,
        briefing: None,
        interactive: true,
        account: None,
        on_progress: None,
    };
    let prompt = {
        let db = world.core.db.lock().unwrap();
        let stack = prompt_sections::resolve(&db, prompts::PromptTarget::DirectSession, 0).unwrap();
        compile_purposed_session_prompt(&stack, &agent_config::session_prompt(&db, "claude"), None, None).unwrap()
    };
    let mut timing = LaunchTiming::start();
    let adopted = adopt_warm_launch(&world.core, candidate, &mut timing, "claude", request, None, &prompt);
    assert!(adopted.is_none());
    assert_eq!(timing.prewarm.map(|report| report.outcome), Some("dead"));
    assert_eq!(world.core.chat_prewarm.counters().fingerprints, 0, "a dead process is not fingerprinted");
    assert!(world.log.lock().unwrap().fingerprinted.is_empty());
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

/// O2: an adoption claims the chat row before it removes the ledger file.
/// At each point a crash could land (before the claim, between the claim and
/// the file removal, after both), what is on disk lets boot recovery
/// (`recover_tracked_adapter_processes`, then `recover_in_dir`) kill the
/// process exactly once, with no error.
#[test]
fn adoption_claims_the_row_before_dropping_the_ledger_file() {
    use std::{cell::RefCell, rc::Rc};
    let world = world();
    let reserved = warm(&world, &direct());
    let id = create(&world, &direct(), Some(&reserved));
    let seen = Rc::new(RefCell::new(Vec::new()));
    {
        let seen = seen.clone();
        let ledger_dir = world.dir.path().join("process-ledger");
        adoption_points::observe(move |point, db, session| {
            let claimed: bool =
                db.query_row("SELECT adapter_pid IS NOT NULL FROM sessions WHERE id=?1", [session], |row| row.get(0)).unwrap();
            let ledgered = std::fs::read_dir(&ledger_dir).map(|entries| entries.count()).unwrap_or(0) > 0;
            seen.borrow_mut().push((point, claimed, ledgered));
        });
    }
    let started = crate::api::start_chat_session(&world.core, id.clone());
    adoption_points::clear();
    started.unwrap();
    assert_eq!(runtime_of(&world, &id).as_deref(), Some("warm-1"));
    let seen = seen.borrow().clone();
    assert_eq!(seen, [("before_claim", false, true), ("claimed", true, true), ("released", true, false)]);
    for (point, claimed, ledgered) in seen {
        assert_eq!(crash_and_recover(claimed, ledgered), (1, 0), "a crash at {point}");
    }
}

/// What a crash leaves at one adoption point, recovered at the next boot: a
/// live process in its own group, claimed by its chat row or not, with its
/// ledger file or not, and its supervisor gone. Returns the kills and the
/// identity mismatches recovery recorded, after checking the process is gone
/// and no ledger file is left.
fn crash_and_recover(claimed: bool, ledgered: bool) -> (i64, i64) {
    let world = world();
    let id = create(&world, &direct(), None);
    let mut command = std::process::Command::new("sleep");
    command.arg("30").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null());
    crate::adapters::configure_process_group(&mut command);
    let mut child = command.spawn().unwrap();
    let pid = child.id();
    // Reap it the moment it dies, as launchd does for an orphan.
    let reaper = std::thread::spawn(move || child.wait());
    let root = world.dir.path().join("process-ledger");
    let db = world.core.db.lock().unwrap();
    if claimed {
        session_supervisor::SessionSupervisor::track_adapter_process(&db, &id, pid).unwrap();
    }
    if ledgered {
        let guard = crate::process_ledger::record_launch_in_dir(&root, crate::chat_prewarm::LEDGER_KIND, &id, pid);
        for entry in std::fs::read_dir(&root).unwrap().flatten() {
            let mut record: crate::process_ledger::LaunchRecord = serde_json::from_slice(&std::fs::read(entry.path()).unwrap()).unwrap();
            record.supervisor_pid = u32::MAX - 1;
            record.supervisor_identity = "long gone".into();
            std::fs::write(entry.path(), serde_json::to_vec(&record).unwrap()).unwrap();
        }
        // The supervisor died: its guard never ran.
        let _never_dropped = std::mem::ManuallyDrop::new(guard);
    }
    session_supervisor::SessionSupervisor::recover_tracked_adapter_processes(&db).unwrap();
    crate::process_ledger::recover_in_dir(&db, &root).unwrap();
    let count = |kind: &str| -> i64 { db.query_row("SELECT COUNT(*) FROM events WHERE kind=?1", [kind], |row| row.get(0)).unwrap() };
    let kills = count("adapter.orphan_killed") + count("process.orphan_killed");
    let mismatches = count("adapter.orphan_identity_mismatch") + count("process.orphan_identity_mismatch");
    drop(db);
    let status = reaper.join().unwrap().unwrap();
    assert!(!status.success(), "the process was killed, not left to finish");
    assert_eq!(std::fs::read_dir(&root).map(|entries| entries.count()).unwrap_or(0), 0, "no ledger file is left");
    (kills, mismatches)
}

proptest::proptest! {
    #![proptest_config(proptest::prelude::ProptestConfig {
        cases: std::env::var("BRIDGE_PREWARM_A4_CASES").ok().and_then(|cases| cases.parse().ok()).unwrap_or(24),
        ..proptest::prelude::ProptestConfig::default()
    })]

    /// A4: whatever the draft's model, effort, speed, access, account, target,
    /// tool choice and workspace, the launch warmed from the draft is the
    /// launch its created chat makes from its row, so it is adopted.
    #[test]
    fn a_draft_and_its_created_chat_agree(
        haiku in proptest::bool::ANY,
        effort in 0usize..4,
        fast in proptest::bool::ANY,
        full in proptest::bool::ANY,
        account in proptest::bool::ANY,
        orchestrator in proptest::bool::ANY,
        tools in proptest::bool::ANY,
        workspace in proptest::bool::ANY,
    ) {
        let model = if haiku { "haiku" } else { "sonnet" };
        let mut choice = json!({"harness": "claude", "model": model});
        if account {
            choice["account"] = json!("work");
        }
        let mut draft = Draft {
            workspace: (workspace || orchestrator).then_some("w"),
            // A tool choice is made for the account the chat runs on.
            tools: tools.then(|| json!({"harness": "claude", "account": account.then_some("work"), "serversOff": ["github"]})),
            // Only Sonnet lists a speed tier and effort levels here.
            speed: (fast && !haiku).then_some("fast"),
            ..direct()
        }
        .with("model", choice)
        .with("access", json!(if full { "full" } else { "ask" }))
        .with("target", json!({"kind": if orchestrator { "orchestrator" } else { "direct" }}));
        if !haiku {
            if let Some(level) = [None, Some("low"), Some("medium"), Some("high")][effort] {
                draft = draft.with("effort", json!({"value": level}));
            }
        }
        let world = world();
        with_account(&world);
        let reserved = warm(&world, &draft);
        let id = create(&world, &draft, Some(&reserved));
        proptest::prop_assert_eq!(&id, &reserved);
        crate::api::start_chat_session(&world.core, id.clone()).unwrap();
        let report = prewarm_report(&world, &id);
        proptest::prop_assert_eq!(&report["outcome"], "adopted", "{}: {}", draft.overrides, report);
        let log = world.log.lock().unwrap();
        proptest::prop_assert_eq!(&log.fingerprinted, &log.warm, "{}", draft.overrides);
    }
}
