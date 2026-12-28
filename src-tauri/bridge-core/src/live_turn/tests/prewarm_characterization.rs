//! Characterization of a cold Claude chat launch as it is today, before any
//! prewarm exists (`testing/perf-prewarm-claude-launch.md`, C1 and C3).
//!
//! These pin what a Send with no warm process does: the start request and
//! tool launch the adapter is handed, the rows, forest entries, events and
//! published events the launch leaves, and what the reader does with frames
//! that arrive before any turn. They must pass unchanged on every later
//! commit of the branch.

use super::*;
use crate::adapters::{AdapterRuntime, StartupPhase};
use crate::harness_lifecycle::{LaunchKind, PreparedLaunch};

/// Every field of one start request, owned.
#[derive(Debug, Clone, PartialEq)]
struct Request {
    session_id: Option<String>,
    cwd: String,
    model: Option<String>,
    effort: Option<String>,
    speed: Option<String>,
    instructions: Option<String>,
    write_mode: Option<crate::delegation::WriteMode>,
    read_only_sandbox: bool,
    briefing: bool,
    interactive: bool,
    /// The account's harness, the variables it sets and the ones it removes.
    account: Option<(String, Vec<(String, String)>, Vec<String>)>,
    on_progress: bool,
}

impl Request {
    fn of(request: &StartRequest<'_>) -> Self {
        Self {
            session_id: request.session_id.map(str::to_owned),
            cwd: request.cwd.to_owned(),
            model: request.model.map(str::to_owned),
            effort: request.effort.map(str::to_owned),
            speed: request.speed.map(str::to_owned),
            instructions: request.instructions.map(str::to_owned),
            write_mode: request.write_mode,
            read_only_sandbox: request.read_only_sandbox.is_some(),
            briefing: request.briefing.is_some(),
            interactive: request.interactive,
            account: request.account.map(|account| {
                (
                    account.harness().to_owned(),
                    account.set().map(|(name, value)| (name.to_owned(), value.to_owned())).collect(),
                    account.removed().map(str::to_owned).collect(),
                )
            }),
            on_progress: request.on_progress.is_some(),
        }
    }
}

#[derive(Default)]
struct Record {
    /// The kind of each plan the registry prepared for this adapter.
    prepared: Vec<String>,
    /// Each start: the request and the tool launch beside it.
    started: Vec<(Request, Option<ToolLaunch>)>,
    /// Lines the reader of the next launch reads before it waits.
    output: Vec<Value>,
}

type Recorded = Arc<Mutex<Record>>;

/// A Claude adapter that records every launch and answers it the way the
/// real one does: two startup phases, a `session_ready` startup message, and
/// a reader that never ends.
struct ColdClaude(Recorded);

fn plan_kind(kind: LaunchKind<'_>) -> &'static str {
    match kind {
        LaunchKind::Start => "Start",
        LaunchKind::Chat { .. } => "Chat",
        LaunchKind::Resume => "Resume",
        LaunchKind::ResumeChat { .. } => "ResumeChat",
        LaunchKind::Reviewer => "Reviewer",
        LaunchKind::Completion => "Completion",
        LaunchKind::AppCourier { .. } => "AppCourier",
    }
}

impl HarnessAdapter for ColdClaude {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
    fn descriptor(&self) -> AdapterDescriptor {
        serde_json::from_value(json!({
            "id": "claude", "label": "Claude", "available": true, "authState": "unknown",
            "capabilities": ["messages", "briefings"],
            "sandboxModes": ["read_only", "workspace_write", "danger_full_access"],
            "defaultModel": "sonnet",
            "models": [
                {"id": "sonnet", "label": "Sonnet", "tier": "standard", "defaultForTier": true,
                 "supportedEffortLevels": ["low", "medium", "high"],
                 "speedTiers": [{"id": "fast", "label": "Fast"}]},
                {"id": "haiku", "label": "Haiku", "tier": "fast", "defaultForTier": true, "supportedEffortLevels": []}
            ]
        }))
        .unwrap()
    }
    fn prepare(&self, launch: &PreparedLaunch<'_>) -> Result<(), BridgeError> {
        self.0.lock().unwrap().prepared.push(plan_kind(launch.kind()).to_owned());
        Ok(())
    }
    fn start(&self, _: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        Err(BridgeError::Invalid("a chat starts through start_chat".into()))
    }
    fn resume(&self, _: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        Err(BridgeError::Invalid("a fresh chat does not resume".into()))
    }
    fn start_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        if let Some(progress) = request.on_progress {
            progress(StartupPhase::Spawning);
            progress(StartupPhase::Handshake);
        }
        let mut record = self.0.lock().unwrap();
        record.started.push((Request::of(&request), tools.cloned()));
        let provider = format!("provider-{}", record.started.len());
        let lines: String = std::mem::take(&mut record.output).iter().map(|line| format!("{line}\n")).collect();
        Ok(StartedAdapter {
            runtime: Box::new(ColdRuntime { provider: provider.clone(), turn: Arc::default() }),
            reader: Box::new(std::io::BufReader::new(std::io::Read::chain(std::io::Cursor::new(lines.into_bytes()), Idle))),
            startup_messages: vec![json!({
                "type": "system",
                "subtype": "session_ready",
                "session_id": provider,
                "cwd": request.cwd,
                "model": request.model.unwrap_or(crate::claude_adapter::DEFAULT_MODEL),
                "resumed": false,
            })],
            skills_dropped: false,
        })
    }
    fn resume_chat(&self, _: ResumeRequest<'_>, _: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        Err(BridgeError::Invalid("a fresh chat does not resume".into()))
    }
    fn supports_native_resume(&self) -> bool {
        true
    }
    fn normalize(&self, value: &Value) -> Vec<agent::NormalizedEvent> {
        agent::normalize_claude_message(value)
    }
}

struct ColdRuntime {
    provider: String,
    turn: Arc<Mutex<Option<String>>>,
}

impl AdapterRuntime for ColdRuntime {
    /// The pid of the test: a launch records the identity of a real process.
    fn process_id(&self) -> u32 {
        std::process::id()
    }
    fn provider_session_id(&self) -> &str {
        &self.provider
    }
    fn current_turn(&self) -> Arc<Mutex<Option<String>>> {
        Arc::clone(&self.turn)
    }
    fn send_turn(&self, _: &str) -> Result<(), BridgeError> {
        Ok(())
    }
    fn interrupt(&self) -> Result<(), BridgeError> {
        Ok(())
    }
    fn respond(&self, _: Value, _: &str) -> Result<(), BridgeError> {
        Ok(())
    }
    fn stop(&mut self, _: crate::adapters::ShutdownReason) {}
}

struct World {
    dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
    record: Recorded,
}

fn fresh_world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let mut core = BridgeCore::for_tests(dir.path());
    let record = Recorded::default();
    let mut registry = AdapterRegistry::empty();
    registry.register(Box::new(ColdClaude(record.clone()))).unwrap();
    core.adapter_registry = Arc::new(registry);
    let workspace = dir.path().join("project");
    {
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','p',?1,'now')",
            params![workspace.to_string_lossy()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Kyoto','w','main',?1,'idle','now')",
            params![workspace.to_string_lossy()],
        )
        .unwrap();
    }
    World { dir, core: Arc::new(core), record }
}

/// How one variant creates its chat.
struct Draft {
    workspace: Option<&'static str>,
    overrides: Value,
    tools: Option<Value>,
    speed: Option<&'static str>,
}

/// Create the chat the way the app does on Send: resolve, then
/// `create_configured_chat_session`, then the draft speed.
fn create(world: &World, draft: &Draft) -> String {
    let overrides: wire::ChatDefaults = serde_json::from_value(draft.overrides.clone()).unwrap();
    let resolved = crate::chat_defaults::resolve(
        &world.core.db.lock().unwrap(),
        &world.core.adapter_registry,
        &wire::ResolveChatSettingsParams {
            workspace_id: draft.workspace.map(str::to_owned),
            overrides: overrides.clone(),
            expected_revision: None,
        },
    )
    .unwrap();
    let params = wire::CreateConfiguredChatParams {
        workspace_id: draft.workspace.map(str::to_owned),
        overrides,
        expected_revision: resolved.revision,
        title: None,
        tool_selection: draft.tools.clone().map(|tools| serde_json::from_value(tools).unwrap()),
        auto_mode: None,
        incognito: None,
        cloud: None,
    };
    let created = crate::api::create_configured_chat_session(&world.core, &params).unwrap();
    let id = created.session.id;
    if let Some(speed) = draft.speed {
        crate::api::update_chat_selection(&world.core, &id, &Harness::Claude, Some("sonnet"), Some("high"), None, Some(speed)).unwrap();
    }
    id
}

/// A compact name for each published event.
fn label(event: &CoreEvent) -> String {
    match event {
        CoreEvent::StateChanged | CoreEvent::StateChangedScoped(_) => "StateChanged".into(),
        CoreEvent::SessionStartup { phase, .. } => format!("SessionStartup:{phase:?}"),
        CoreEvent::Agent(agent) => format!("Agent:{}:{}", agent.kind, if agent.sequence > 0 { "durable" } else { "transient" }),
        other => {
            let debug = format!("{other:?}");
            debug.split(['(', ' ', '{']).next().unwrap_or_default().to_owned()
        }
    }
}

fn drain(receiver: &mut crate::events::EventReceiver) -> Vec<String> {
    let mut labels = Vec::new();
    while let Ok(event) = receiver.try_recv() {
        labels.push(label(&event));
    }
    labels
}

fn kinds(core: &BridgeCore, sql: &str, id: &str) -> Vec<String> {
    let db = core.db.lock().unwrap();
    let mut statement = db.prepare(sql).unwrap();
    let rows = statement.query_map([id], |row| row.get::<_, String>(0)).unwrap();
    rows.map(Result::unwrap).collect()
}

fn entry_kinds(core: &BridgeCore, id: &str) -> Vec<String> {
    kinds(core, "SELECT kind FROM session_entries WHERE session_id=?1 ORDER BY sequence", id)
}

fn event_kinds(core: &BridgeCore, id: &str) -> Vec<String> {
    kinds(core, "SELECT kind FROM events WHERE entity_id=?1 ORDER BY id", id)
}

/// What the launch of one variant must look like.
struct Expected {
    cwd: String,
    kind: &'static str,
    effort: Option<&'static str>,
    speed: Option<&'static str>,
    write_mode: crate::delegation::WriteMode,
    account: Option<(String, Vec<(String, String)>, Vec<String>)>,
    servers_off: Option<Vec<String>>,
}

/// The instructions a fresh chat of this kind is compiled with today.
fn compiled(core: &BridgeCore, kind: &str) -> prompt_compiler::CompiledPrompt {
    let db = core.db.lock().unwrap();
    if kind == "orchestrator" {
        let stack = prompt_sections::resolve(&db, prompts::PromptTarget::Orchestrator, 0).unwrap();
        compile_orchestrator_prompt(&stack, &agent_config::orchestrator_prompt(&db, "claude"), None).unwrap()
    } else {
        let stack = prompt_sections::resolve(&db, prompts::PromptTarget::DirectSession, 0).unwrap();
        compile_purposed_session_prompt(&stack, &agent_config::session_prompt(&db, "claude"), None, None).unwrap()
    }
}

/// Create and start one chat, and check every observable effect of the
/// launch against today's.
fn check_cold_launch(world: &World, draft: Draft, expected: impl FnOnce(&str) -> Expected) {
    let core = &world.core;
    let id = create(world, &draft);
    let expected = expected(&id);
    assert_eq!(event_kinds(core, &id), ["chat.created"], "the create leaves only its event");
    assert!(entry_kinds(core, &id).is_empty(), "the create writes no forest entry");

    let mut published = core.events.subscribe();
    let started = crate::api::start_chat_session(core, id.clone()).unwrap();
    let published = drain(&mut published);

    // The registry prepared one chat plan, and the adapter got one start.
    let record = std::mem::take(&mut *world.record.lock().unwrap());
    assert_eq!(record.prepared, ["Chat"]);
    assert_eq!(record.started.len(), 1);
    let (request, tools) = &record.started[0];
    let prompt = compiled(core, expected.kind);
    assert_eq!(
        request,
        &Request {
            session_id: Some(id.clone()),
            cwd: expected.cwd.clone(),
            model: Some("sonnet".into()),
            effort: expected.effort.map(str::to_owned),
            speed: expected.speed.map(str::to_owned),
            instructions: Some(prompt.instructions().to_owned()),
            write_mode: Some(expected.write_mode),
            read_only_sandbox: false,
            briefing: false,
            interactive: true,
            account: expected.account.clone(),
            on_progress: true,
        }
    );
    // A chat with no tool choice launches with none; a chosen one with its
    // first revision.
    match (&expected.servers_off, tools) {
        (None, None) => {}
        (Some(off), Some(tools)) => {
            assert_eq!((tools.harness.as_str(), tools.revision, &tools.servers_off), ("claude", 1, off));
        }
        other => panic!("tool launch {other:?}"),
    }
    assert!(Path::new(&expected.cwd).is_dir(), "the start makes the folder");

    assert_eq!(started.session.id, id);
    check_rows_after_start(core, &id, &expected, &prompt);
    check_forest_and_events(core, &id, &expected);

    // What was published, in order. The startup entry is persisted and not
    // published: the closing state hint covers it.
    assert_eq!(published, ["SessionStartup:Spawning", "SessionStartup:Handshake", "StateChanged"]);

    // The runtime is the one the adapter returned.
    assert_eq!(warm_thread(core, &id).as_deref(), Some("provider-1"));
}

/// The chat row, the prompt compilation and the head a cold start leaves.
fn check_rows_after_start(core: &BridgeCore, id: &str, expected: &Expected, prompt: &prompt_compiler::CompiledPrompt) {
    // The row after the start.
    let row: (String, Option<String>, String, Option<String>, Option<i64>, Option<String>, Option<String>, String) = core
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT status,provider_session_id,cwd,model,adapter_pid,adapter_process_identity,continuation_fidelity,kind FROM sessions WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
        )
        .unwrap();
    assert_eq!(row.0, STARTED_IDLE_STATUS);
    assert_eq!(row.1.as_deref(), Some("provider-1"));
    assert_eq!(row.2, expected.cwd);
    assert_eq!(row.3.as_deref(), Some("sonnet"));
    assert_eq!(row.4, Some(i64::from(std::process::id())), "the process is claimed on the row");
    assert!(row.5.is_some_and(|identity| !identity.is_empty()));
    assert_eq!(row.6.as_deref(), Some(ContinuationFidelity::Native.as_str()));
    assert_eq!(row.7, expected.kind);

    // One prompt compilation, of a fresh start.
    let compilations: Vec<(Option<String>, String, String, Option<String>, String, String, String)> = {
        let db = core.db.lock().unwrap();
        let mut statement = db
            .prepare("SELECT turn_id,prefix_hash,harness,model,role,task_family,restoration_mode FROM prompt_compilations WHERE session_id=?1 ORDER BY id")
            .unwrap();
        let rows = statement
            .query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))
            .unwrap();
        rows.map(Result::unwrap).collect()
    };
    let (role, family) = if expected.kind == "orchestrator" { ("orchestrator", "orchestration") } else { ("session", "direct") };
    assert_eq!(
        compilations,
        [(None, prompt.metadata.prefix_hash.clone(), "claude".into(), Some("sonnet".into()), role.into(), family.into(), RestorationMode::Fresh.as_str().into())]
    );

    // The head: a fresh start on the new provider thread.
    let head: (Option<String>, String, String) = core
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT native_provider_session_id,restoration_mode,resume_eligibility FROM session_heads WHERE session_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(head, (Some("provider-1".into()), RestorationMode::Fresh.as_str().into(), ResumeEligibility::Fresh.as_str().into()));
}

/// The forest entries and the events a cold start leaves.
fn check_forest_and_events(core: &BridgeCore, id: &str, expected: &Expected) {
    // The forest holds what the startup message became, after the hidden
    // context entry of an orchestrator.
    let entries: &[&str] = if expected.kind == "orchestrator" { &["session.context", "session.started"] } else { &["session.started"] };
    assert_eq!(entry_kinds(core, id), entries);
    let ready: Value = {
        let payload: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT payload FROM session_entries WHERE session_id=?1 AND kind='session.started'", [id], |r| r.get(0))
            .unwrap();
        serde_json::from_str(&payload).unwrap()
    };
    assert_eq!(ready["status"], "ready");
    assert_eq!(ready["traceId"], id);
    assert_eq!(ready["providerMeta"], json!({"adapter": "claude", "method": null}));
    assert_eq!(
        ready["data"],
        json!({"type": "system", "subtype": "session_ready", "session_id": "provider-1", "cwd": expected.cwd, "model": "sonnet", "resumed": false})
    );

    // Events: the create, the start and one launch timing row.
    assert_eq!(event_kinds(core, id), ["chat.created", "session.started", "latency.launch"]);
    let launch: Value = {
        let body: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT body FROM events WHERE entity_id=?1 AND kind='latency.launch'", [id], |r| r.get(0))
            .unwrap();
        serde_json::from_str(&body).unwrap()
    };
    let keys: Vec<&str> = launch.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["totalMs", "steps", "harness"]);
    assert_eq!(launch["harness"], "claude");
    let steps: Vec<&str> = launch["steps"].as_array().unwrap().iter().map(|step| step[0].as_str().unwrap()).collect();
    assert_eq!(steps, ["resolve", "prompt", "context", "spawn", "persist"]);
}

#[test]
fn a_cold_claude_chat_launch() {
    // Direct, no project: the scratch folder, ask access.
    let world = fresh_world();
    check_cold_launch(
        &world,
        Draft { workspace: None, overrides: json!({"target": {"kind": "direct"}, "model": {"harness": "claude", "model": "sonnet"}, "access": "ask"}), tools: None, speed: None },
        |id| Expected {
            cwd: world.core.chat_scratch_dir(id).to_string_lossy().into_owned(),
            kind: "direct",
            effort: None,
            speed: None,
            write_mode: crate::delegation::WriteMode::Shared,
            account: None,
            servers_off: None,
        },
    );

    // A workspace orchestrator: the workspace path, full access, an effort.
    let world = fresh_world();
    let path = world.dir.path().join("project").to_string_lossy().into_owned();
    check_cold_launch(
        &world,
        Draft {
            workspace: Some("w"),
            overrides: json!({"target": {"kind": "orchestrator"}, "model": {"harness": "claude", "model": "sonnet"}, "effort": {"value": "high"}, "access": "full"}),
            tools: None,
            speed: None,
        },
        |_| Expected { cwd: path.clone(), kind: "orchestrator", effort: Some("high"), speed: None, write_mode: crate::delegation::WriteMode::Full, account: None, servers_off: None },
    );

    // An account: its folder rides on the request.
    let world = fresh_world();
    let homes = tempfile::tempdir().unwrap();
    let home = homes.path().join("claude-work");
    {
        let db = world.core.db.lock().unwrap();
        let mut config = agent_config::state(&db).unwrap().harnesses.into_iter().find(|item| item.id == "claude").unwrap();
        config.advanced = json!({"accounts": [{"id": "work", "label": "Work", "homePath": home}]});
        agent_config::save_harness(&db, config).unwrap();
    }
    let account = crate::provider_accounts::prepare_launch(
        "claude",
        &agent_config::account(&world.core.db.lock().unwrap(), "claude", "work").unwrap(),
        &crate::provider_accounts::HostHomes::from_env(),
    )
    .unwrap();
    let expected_account = Some((
        "claude".to_owned(),
        account.set().map(|(name, value)| (name.to_owned(), value.to_owned())).collect::<Vec<_>>(),
        account.removed().map(str::to_owned).collect::<Vec<_>>(),
    ));
    assert_eq!(account.value("CLAUDE_CONFIG_DIR").map(PathBuf::from), Some(home.clone()));
    check_cold_launch(
        &world,
        Draft { workspace: None, overrides: json!({"target": {"kind": "direct"}, "model": {"harness": "claude", "model": "sonnet", "account": "work"}, "access": "ask"}), tools: None, speed: None },
        |id| Expected {
            cwd: world.core.chat_scratch_dir(id).to_string_lossy().into_owned(),
            kind: "direct",
            effort: None,
            speed: None,
            write_mode: crate::delegation::WriteMode::Shared,
            account: expected_account.clone(),
            servers_off: None,
        },
    );

    // A first tool choice: launched beside the request at revision 1.
    let world = fresh_world();
    check_cold_launch(
        &world,
        Draft {
            workspace: None,
            overrides: json!({"target": {"kind": "direct"}, "model": {"harness": "claude", "model": "sonnet"}, "access": "ask"}),
            tools: Some(json!({"harness": "claude", "serversOff": ["github"]})),
            speed: None,
        },
        |id| Expected {
            cwd: world.core.chat_scratch_dir(id).to_string_lossy().into_owned(),
            kind: "direct",
            effort: None,
            speed: None,
            write_mode: crate::delegation::WriteMode::Shared,
            account: None,
            servers_off: Some(vec!["github".into()]),
        },
    );

    // Fast mode, set after create the way the app sets the draft speed.
    let world = fresh_world();
    check_cold_launch(
        &world,
        Draft { workspace: None, overrides: json!({"target": {"kind": "direct"}, "model": {"harness": "claude", "model": "sonnet"}, "access": "ask"}), tools: None, speed: Some("fast") },
        |id| Expected {
            cwd: world.core.chat_scratch_dir(id).to_string_lossy().into_owned(),
            kind: "direct",
            effort: Some("high"),
            speed: Some("fast"),
            write_mode: crate::delegation::WriteMode::Shared,
            account: None,
            servers_off: None,
        },
    );
}

/// Wait until the reader has handled the sentinel frame, which it handles
/// after every frame before it.
fn wait_for_sentinel(core: &BridgeCore, id: &str) {
    for _ in 0..500 {
        let seen: bool = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE entity_id=?1 AND kind='latency.harness' AND body LIKE '%sentinel%')",
                [id],
                |r| r.get(0),
            )
            .unwrap();
        if seen {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("the reader never reached the sentinel");
}

/// What a fresh reader with no turn does today with the frames a warm process
/// would emit before its first user frame. This names what a leak is.
#[test]
fn frames_with_no_turn_today() {
    let world = fresh_world();
    let core = &world.core;
    let id = create(
        &world,
        &Draft { workspace: None, overrides: json!({"target": {"kind": "direct"}, "model": {"harness": "claude", "model": "sonnet"}, "access": "ask"}), tools: None, speed: None },
    );
    world.record.lock().unwrap().output = vec![
        json!({"type": "system", "subtype": "hook_started", "hook_name": "SessionStart:startup", "session_id": "provider-1"}),
        json!({"type": "system", "subtype": "hook_response", "hook_name": "SessionStart:startup", "output": "", "exit_code": 0, "session_id": "provider-1"}),
        json!({"type": "system", "subtype": "status", "status": "idle", "session_id": "provider-1"}),
        json!({"type": "system", "subtype": "status", "status": "requesting", "session_id": "provider-1"}),
        json!({"type": "result", "subtype": "success", "result": "done", "session_id": "provider-1",
               "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
               "total_cost_usd": 0.01}),
        json!({"type": "system", "subtype": "bridge_timing", "sentinel": true}),
    ];
    let mut published = core.events.subscribe();
    crate::api::start_chat_session(core, id.clone()).unwrap();
    wait_for_sentinel(core, &id);
    let published = drain(&mut published);

    assert_eq!(
        entry_kinds(core, &id),
        ["session.started", "session.status", "session.status", "turn.started", "turn.completed", "usage.updated"]
    );
    // The result's timing frame is the sentinel; the frames themselves leave
    // no event row.
    assert_eq!(event_kinds(core, &id), ["chat.created", "session.started", "latency.launch", "latency.harness"]);
    let usage: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM usage_ledger WHERE session_id=?1", [&id], |r| r.get(0)).unwrap();
    assert_eq!(usage, 1, "the result's usage is billed to the chat");
    // Every frame is published as a durable agent event. The reader runs
    // beside the end of the start, so the state hints are only counted.
    let hints = published.iter().filter(|label| *label == "StateChanged").count();
    let rest: Vec<&str> = published.iter().map(String::as_str).filter(|label| *label != "StateChanged").collect();
    assert_eq!(
        rest,
        [
            "SessionStartup:Spawning",
            "SessionStartup:Handshake",
            "Agent:session.status:durable",
            "Agent:session.status:durable",
            "Agent:turn.started:durable",
            "Agent:turn.completed:durable",
            "AttentionChanged",
            "Agent:usage.updated:durable",
        ]
    );
    assert_eq!(hints, 3, "{published:?}");
}
