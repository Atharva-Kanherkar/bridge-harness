//! The reservation, the warm slot, its cleanup triggers, the kill switch and
//! the pump (`testing/perf-prewarm-claude-launch.md`: K, T, O1, P2, P3, R3).
//! The fake Claude adapter in [`fake`] is shared with
//! `live_turn::tests::prewarm`.

use super::*;
use crate::chat_prewarm::tests::fake::*;
use serde_json::json;

/// A recording Claude adapter that implements the warm verb, and a core
/// that uses it.
pub(crate) mod fake {
    use crate::adapters::{
        AdapterRegistry, AdapterRuntime, HarnessAdapter, LaunchFingerprint, ResumeRequest,
        ShutdownReason, StartRequest, StartedAdapter, StartupPhase, UnopenedChat, WarmProcess, WarmStart,
    };
    use crate::harness_lifecycle::PreparedLaunch;
    use crate::model::AdapterDescriptor;
    use crate::runtime::BridgeCore;
    use crate::tool_selection::ToolLaunch;
    use crate::BridgeError;
    use bridge_protocol::messages as wire;
    use rusqlite::params;
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::io::Read;
    use std::sync::{mpsc, Arc, Condvar, Mutex};
    use std::time::Duration;

    /// Every field of one start request, owned.
    #[derive(Debug, Clone, PartialEq)]
    pub(crate) struct Req {
        pub session_id: Option<String>,
        pub cwd: String,
        pub model: Option<String>,
        pub effort: Option<String>,
        pub speed: Option<String>,
        pub instructions: Option<String>,
        pub write_mode: Option<crate::delegation::WriteMode>,
        pub read_only_sandbox: bool,
        pub briefing: bool,
        pub interactive: bool,
        pub account: Option<(String, Vec<(String, String)>, Vec<String>)>,
        pub on_progress: bool,
    }

    impl Req {
        pub(crate) fn of(request: &StartRequest<'_>) -> Self {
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

        /// The same request with the chat's id written as `<id>`, so two
        /// launches of different chats compare.
        pub(crate) fn without_id(&self) -> Self {
            let mut copy = self.clone();
            if let Some(id) = copy.session_id.take() {
                copy.cwd = copy.cwd.replace(&id, "<id>");
                copy.session_id = Some("<id>".into());
            }
            copy
        }
    }

    /// What the fake saw and did.
    #[derive(Default)]
    pub(crate) struct Log {
        /// `warm-N spawn`, `warm-N stop`, `cold-N spawn`, `cold-N stop`.
        pub events: Vec<String>,
        pub warm: Vec<(Req, Option<ToolLaunch>)>,
        pub cold: Vec<(Req, Option<ToolLaunch>)>,
        /// The requests the cold fingerprint was computed from.
        pub fingerprinted: Vec<(Req, Option<ToolLaunch>)>,
        /// `(provider, text)` of every user frame written.
        pub sent: Vec<(String, String)>,
        /// The stdout of each live process, by provider id.
        pub feeds: HashMap<String, mpsc::Sender<Vec<u8>>>,
        /// Lines a warm process prints as soon as it spawns.
        pub boot: Vec<Value>,
        /// The next warm spawn fails.
        pub fail_warm: bool,
        /// The requests an unopened warm process opened a conversation for.
        pub opened: Vec<Req>,
        /// The next open of an unopened warm process fails.
        pub fail_open: bool,
        /// The prewarm verb answers `None` (a harness with no warm verb).
        pub no_warm_verb: bool,
    }

    impl Log {
        pub(crate) fn count(&self, event: &str) -> usize {
            self.events.iter().filter(|seen| *seen == event).count()
        }
        pub(crate) fn position(&self, event: &str) -> Option<usize> {
            self.events.iter().position(|seen| seen == event)
        }
    }

    pub(crate) type Shared = Arc<Mutex<Log>>;

    /// Holds warm spawns, or stops, in flight while closed.
    #[derive(Default)]
    pub(crate) struct Gate {
        /// Closed, and how many reached the gate.
        state: Mutex<(bool, usize)>,
        changed: Condvar,
    }

    impl Gate {
        pub(crate) fn close(&self) {
            self.state.lock().unwrap().0 = true;
        }
        pub(crate) fn open(&self) {
            self.state.lock().unwrap().0 = false;
            self.changed.notify_all();
        }
        /// Wait until `count` of them reached the gate.
        pub(crate) fn wait_entered(&self, count: usize) {
            let mut state = self.state.lock().unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while state.1 < count {
                assert!(std::time::Instant::now() < deadline, "too few reached the gate");
                state = self.changed.wait_timeout(state, Duration::from_millis(50)).unwrap().0;
            }
        }
        fn pass(&self) {
            let mut state = self.state.lock().unwrap();
            state.1 += 1;
            self.changed.notify_all();
            while state.0 {
                state = self.changed.wait(state).unwrap();
            }
        }
    }

    /// A process's stdout: what the test sends, until the sender is dropped.
    pub(crate) struct Feed {
        receiver: mpsc::Receiver<Vec<u8>>,
        buffer: Vec<u8>,
        at: usize,
    }

    impl Feed {
        pub(crate) fn new() -> (mpsc::Sender<Vec<u8>>, Self) {
            let (sender, receiver) = mpsc::channel();
            (sender, Self { receiver, buffer: Vec::new(), at: 0 })
        }
    }

    impl Read for Feed {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            if self.at >= self.buffer.len() {
                match self.receiver.recv() {
                    Ok(bytes) => {
                        self.buffer = bytes;
                        self.at = 0;
                    }
                    Err(_) => return Ok(0),
                }
            }
            let count = out.len().min(self.buffer.len() - self.at);
            out[..count].copy_from_slice(&self.buffer[self.at..self.at + count]);
            self.at += count;
            Ok(count)
        }
    }

    pub(crate) struct FakeClaude {
        /// The harness it stands for. Claude warms its whole launch, any other
        /// one its process alone.
        pub id: &'static str,
        pub log: Shared,
        pub gate: Arc<Gate>,
        /// Holds processes in their stop while closed.
        pub stops: Arc<Gate>,
        /// The settings stamp both fingerprints read.
        pub stamp: Arc<Mutex<String>>,
    }

    fn fingerprint(request: &StartRequest<'_>, tools: Option<&ToolLaunch>, stamp: &str) -> LaunchFingerprint {
        let req = Req::of(request);
        let mut fingerprint = LaunchFingerprint::default();
        fingerprint.insert("cwd", &req.cwd);
        fingerprint.insert("model", format!("{:?}", req.model));
        fingerprint.insert("effort", format!("{:?}", req.effort));
        fingerprint.insert("speed", format!("{:?}", req.speed));
        fingerprint.insert("instructions", format!("{:?}", req.instructions));
        fingerprint.insert("writeMode", format!("{:?}", req.write_mode));
        fingerprint.insert("interactive", format!("{:?}", req.interactive));
        fingerprint.insert("readOnly", format!("{:?}", req.read_only_sandbox));
        fingerprint.insert("briefing", format!("{:?}", req.briefing));
        fingerprint.insert("account", format!("{:?}", req.account));
        fingerprint.insert("toolSelection", format!("{tools:?}"));
        fingerprint.insert("settingsStamp", stamp);
        fingerprint
    }

    impl FakeClaude {
        fn spawn(&self, kind: &str, lines: Vec<Value>) -> (String, StartedAdapter) {
            let mut log = self.log.lock().unwrap();
            let number = log.events.iter().filter(|event| event.starts_with(kind) && event.ends_with(" spawn")).count() + 1;
            let provider = format!("{kind}-{number}");
            log.events.push(format!("{provider} spawn"));
            let (sender, feed) = Feed::new();
            for line in lines {
                sender.send(format!("{line}\n").into_bytes()).unwrap();
            }
            log.feeds.insert(provider.clone(), sender);
            let runtime = FakeRuntime { provider: provider.clone(), turn: Arc::default(), log: self.log.clone(), stops: self.stops.clone() };
            let started = StartedAdapter {
                runtime: Box::new(runtime),
                reader: Box::new(std::io::BufReader::new(feed)),
                startup_messages: Vec::new(),
                skills_dropped: false,
            };
            (provider, started)
        }

        fn ready(provider: &str, request: &StartRequest<'_>) -> Value {
            json!({
                "type": "system", "subtype": "session_ready", "session_id": provider, "cwd": request.cwd,
                "model": request.model.unwrap_or(crate::claude_adapter::DEFAULT_MODEL), "resumed": false,
            })
        }
    }

    impl HarnessAdapter for FakeClaude {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            serde_json::from_value(json!({
                "id": self.id, "label": self.id, "available": true, "authState": "unknown",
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
        fn prepare(&self, _: &PreparedLaunch<'_>) -> Result<(), BridgeError> {
            Ok(())
        }
        fn start(&self, _: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            Err(BridgeError::Invalid("a chat starts through start_chat".into()))
        }
        fn resume(&self, _: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            Err(BridgeError::Invalid("a chat resumes through resume_chat".into()))
        }
        fn start_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
            if let Some(progress) = request.on_progress {
                progress(StartupPhase::Spawning);
                progress(StartupPhase::Handshake);
            }
            self.log.lock().unwrap().cold.push((Req::of(&request), tools.cloned()));
            let (provider, mut started) = self.spawn("cold", Vec::new());
            started.startup_messages = vec![Self::ready(&provider, &request)];
            Ok(started)
        }
        fn resume_chat(&self, request: ResumeRequest<'_>, _: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
            let (provider, mut started) = self.spawn("cold", Vec::new());
            started.startup_messages = vec![json!({
                "type": "system", "subtype": "session_ready", "session_id": provider, "cwd": request.cwd, "resumed": true,
            })];
            Ok(started)
        }
        fn supports_native_resume(&self) -> bool {
            true
        }
        fn normalize(&self, value: &Value) -> Vec<crate::agent::NormalizedEvent> {
            crate::agent::normalize_claude_message(value)
        }
        fn prewarm_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<Option<WarmStart>, BridgeError> {
            self.gate.pass();
            {
                let mut log = self.log.lock().unwrap();
                if log.no_warm_verb {
                    return Ok(None);
                }
                if std::mem::take(&mut log.fail_warm) {
                    return Err(BridgeError::Invalid("the warm spawn failed".into()));
                }
                log.warm.push((Req::of(&request), tools.cloned()));
            }
            let boot = self.log.lock().unwrap().boot.clone();
            let (provider, mut started) = self.spawn("warm", boot);
            started.startup_messages = vec![Self::ready(&provider, &request)];
            let fingerprint = fingerprint(&request, tools, &self.stamp.lock().unwrap());
            let process = if self.id == "claude" {
                WarmProcess::Started { started, keep_early_frames: false }
            } else {
                WarmProcess::Unopened(Box::new(FakeWaiting { provider, started: Some(started), log: self.log.clone() }))
            };
            Ok(Some(WarmStart { process, fingerprint }))
        }
        fn chat_fingerprint(
            &self,
            request: StartRequest<'_>,
            tools: Option<&ToolLaunch>,
        ) -> Result<Option<LaunchFingerprint>, BridgeError> {
            self.log.lock().unwrap().fingerprinted.push((Req::of(&request), tools.cloned()));
            Ok(Some(fingerprint(&request, tools, &self.stamp.lock().unwrap())))
        }
    }

    /// A warm process with no conversation: it stops when dropped.
    struct FakeWaiting {
        provider: String,
        started: Option<StartedAdapter>,
        log: Shared,
    }

    impl Drop for FakeWaiting {
        fn drop(&mut self) {
            if let Some(mut started) = self.started.take() {
                started.runtime.stop(ShutdownReason::Replaced);
            }
        }
    }

    impl UnopenedChat for FakeWaiting {
        fn process_id(&self) -> u32 {
            std::process::id()
        }
        fn exited(&mut self) -> bool {
            !self.log.lock().unwrap().feeds.contains_key(&self.provider)
        }
        fn open(mut self: Box<Self>, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            {
                let mut log = self.log.lock().unwrap();
                log.opened.push(Req::of(&request));
                if std::mem::take(&mut log.fail_open) {
                    return Err(BridgeError::Adapter("no conversation".into()));
                }
            }
            Ok(self.started.take().unwrap())
        }
    }

    struct FakeRuntime {
        provider: String,
        turn: Arc<Mutex<Option<String>>>,
        log: Shared,
        stops: Arc<Gate>,
    }

    impl AdapterRuntime for FakeRuntime {
        /// The pid of the test: the ledger and the row record the identity of
        /// a real process.
        fn process_id(&self) -> u32 {
            std::process::id()
        }
        fn provider_session_id(&self) -> &str {
            &self.provider
        }
        fn current_turn(&self) -> Arc<Mutex<Option<String>>> {
            Arc::clone(&self.turn)
        }
        fn send_turn(&self, text: &str) -> Result<(), BridgeError> {
            self.log.lock().unwrap().sent.push((self.provider.clone(), text.to_owned()));
            Ok(())
        }
        fn interrupt(&self) -> Result<(), BridgeError> {
            Ok(())
        }
        fn respond(&self, _: Value, _: &str) -> Result<(), BridgeError> {
            Ok(())
        }
        /// Stopping ends the process: its stdout closes.
        fn stop(&mut self, _: ShutdownReason) {
            self.stops.pass();
            let mut log = self.log.lock().unwrap();
            log.events.push(format!("{} stop", self.provider));
            log.feeds.remove(&self.provider);
        }
    }

    pub(crate) struct World {
        pub dir: tempfile::TempDir,
        pub core: Arc<BridgeCore>,
        pub log: Shared,
        pub gate: Arc<Gate>,
        pub stops: Arc<Gate>,
        pub stamp: Arc<Mutex<String>>,
    }

    /// Retire the core and close every fake stdout, so the prewarm worker,
    /// its pumps and the chat readers end and the core is freed. Without it
    /// each test keeps a dozen threads alive and a full run hits the
    /// thread limit.
    impl Drop for World {
        fn drop(&mut self) {
            self.stops.open();
            self.core.retire();
            self.log.lock().unwrap_or_else(std::sync::PoisonError::into_inner).feeds.clear();
        }
    }

    pub(crate) fn world() -> World {
        world_with(true)
    }

    pub(crate) fn world_with(enabled: bool) -> World {
        let dir = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(dir.path());
        core.chat_prewarm = crate::chat_prewarm::ChatPrewarm::new(enabled);
        let log = Shared::default();
        let gate = Arc::new(Gate::default());
        let stops = Arc::new(Gate::default());
        let stamp = Arc::new(Mutex::new("stamp-1".to_owned()));
        let mut registry = AdapterRegistry::empty();
        for id in ["claude", "codex", "opencode"] {
            let fake = FakeClaude { id, log: log.clone(), gate: gate.clone(), stops: stops.clone(), stamp: stamp.clone() };
            registry.register(Box::new(fake)).unwrap();
        }
        core.adapter_registry = Arc::new(registry);
        let workspace = dir.path().join("project");
        std::fs::create_dir_all(&workspace).unwrap();
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','p',?1,'now')", params![workspace.to_string_lossy()])
                .unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Kyoto','w','main',?1,'idle','now')",
                params![workspace.to_string_lossy()],
            )
            .unwrap();
        }
        World { dir, core: Arc::new(core), log, gate, stops, stamp }
    }

    /// One draft as the app holds it.
    #[derive(Clone)]
    pub(crate) struct Draft {
        pub workspace: Option<&'static str>,
        pub overrides: Value,
        pub tools: Option<Value>,
        pub speed: Option<&'static str>,
    }

    /// A direct Claude chat on Sonnet with ask access, no project.
    pub(crate) fn direct() -> Draft {
        Draft {
            workspace: None,
            overrides: json!({"target": {"kind": "direct"}, "model": {"harness": "claude", "model": "sonnet"}, "access": "ask"}),
            tools: None,
            speed: None,
        }
    }

    impl Draft {
        pub(crate) fn with(mut self, key: &str, value: Value) -> Self {
            self.overrides[key] = value;
            self
        }
        fn defaults(&self) -> wire::ChatDefaults {
            serde_json::from_value(self.overrides.clone()).unwrap()
        }
    }

    pub(crate) fn revision(world: &World, draft: &Draft) -> wire::ChatDefaultsRevision {
        crate::chat_defaults::resolve(
            &world.core.db.lock().unwrap(),
            &world.core.adapter_registry,
            &wire::ResolveChatSettingsParams {
                workspace_id: draft.workspace.map(str::to_owned),
                overrides: draft.defaults(),
                expected_revision: None,
            },
        )
        .unwrap()
        .revision
    }

    pub(crate) fn prewarm_params(world: &World, draft: &Draft, reserved: Option<&str>) -> wire::PrewarmChatParams {
        wire::PrewarmChatParams {
            workspace_id: draft.workspace.map(str::to_owned),
            overrides: draft.defaults(),
            expected_revision: revision(world, draft),
            tool_selection: draft.tools.clone().map(|tools| serde_json::from_value(tools).unwrap()),
            speed: draft.speed.map(str::to_owned),
            reserved_id: reserved.map(str::to_owned),
        }
    }

    /// Ask for a warm process for `draft` as connection `owner`.
    pub(crate) fn prewarm_as(world: &World, draft: &Draft, reserved: Option<&str>, owner: Option<&str>) -> wire::PrewarmChatResult {
        crate::api::prewarm_chat(&world.core, &prewarm_params(world, draft, reserved), owner.map(str::to_owned)).unwrap()
    }

    pub(crate) fn prewarm(world: &World, draft: &Draft, reserved: Option<&str>) -> wire::PrewarmChatResult {
        prewarm_as(world, draft, reserved, None)
    }

    /// Prewarm and wait for the spawn: the reserved id.
    pub(crate) fn warm(world: &World, draft: &Draft) -> String {
        let answer = prewarm(world, draft, None);
        assert_eq!(answer.outcome, wire::PrewarmOutcome::Warming, "{answer:?}");
        settle(world);
        answer.reserved_id.unwrap()
    }

    pub(crate) fn settle(world: &World) {
        assert!(world.core.chat_prewarm.wait_idle(Duration::from_secs(10)), "the prewarm worker never settled");
    }

    /// Create the chat the way the app does on Send: the create with the
    /// reserved id, then the draft speed.
    pub(crate) fn create(world: &World, draft: &Draft, reserved: Option<&str>) -> String {
        let params = wire::CreateConfiguredChatSessionParams {
            workspace_id: draft.workspace.map(str::to_owned),
            overrides: draft.defaults(),
            expected_revision: revision(world, draft),
            title: None,
            tool_selection: draft.tools.clone().map(|tools| serde_json::from_value(tools).unwrap()),
            auto_mode: None,
            incognito: None,
            cloud: None,
            reserved_id: reserved.map(str::to_owned),
        };
        let id = crate::api::create_configured_chat_session_reserved(&world.core, params).unwrap().session.id;
        if let Some(speed) = draft.speed {
            let row: (Option<String>, Option<String>) = world
                .core
                .db
                .lock()
                .unwrap()
                .query_row("SELECT model,effort FROM sessions WHERE id=?1", [&id], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap();
            crate::api::update_chat_selection(
                &world.core,
                &id,
                &crate::model::Harness::Claude,
                row.0.as_deref(),
                row.1.as_deref(),
                None,
                Some(speed),
            )
            .unwrap();
        }
        id
    }

    /// The `prewarm` body of the chat's `latency.launch` row.
    pub(crate) fn prewarm_report(world: &World, id: &str) -> Value {
        let body: String = world
            .core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT body FROM events WHERE entity_id=?1 AND kind='latency.launch'", [id], |r| r.get(0))
            .unwrap();
        serde_json::from_str::<Value>(&body).unwrap()["prewarm"].clone()
    }

    /// The provider of the runtime the chat runs on.
    pub(crate) fn runtime_of(world: &World, id: &str) -> Option<String> {
        world.core.adapters.lock().unwrap().get(id).map(|runtime| runtime.provider_session_id().to_owned())
    }

    /// Send `value` as one stdout line of the process `provider`.
    pub(crate) fn emit(world: &World, provider: &str, value: Value) {
        let log = world.log.lock().unwrap();
        log.feeds[provider].send(format!("{value}\n").into_bytes()).unwrap();
    }

    /// The process-ledger records of this core: `(kind, label)`.
    pub(crate) fn ledger(world: &World) -> Vec<(String, String)> {
        let dir = world.dir.path().join("process-ledger");
        let Ok(entries) = std::fs::read_dir(&dir) else { return Vec::new() };
        let mut records: Vec<(String, String)> = entries
            .filter_map(Result::ok)
            .filter_map(|entry| std::fs::read(entry.path()).ok())
            .filter_map(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .map(|record| (record["kind"].as_str().unwrap_or_default().to_owned(), record["label"].as_str().unwrap_or_default().to_owned()))
            .collect();
        records.sort();
        records
    }

    /// Wait for `check`, for up to five seconds.
    pub(crate) fn eventually(what: &str, mut check: impl FnMut() -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !check() {
            assert!(std::time::Instant::now() < deadline, "never: {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

fn skipped(reason: PrewarmSkipReason) -> PrewarmChatResult {
    PrewarmChatResult { reserved_id: None, outcome: PrewarmOutcome::Skipped, reason: Some(reason) }
}

/// K1
#[test]
fn the_kill_switch_reads_off_and_only_off() {
    for off in ["off", "OFF", "Off", "0", "false", "FALSE", "disabled", "Disabled", " off "] {
        assert!(!switch_is_on(Some(off)), "{off:?}");
    }
    for on in [None, Some(""), Some("on"), Some("1"), Some("true"), Some("yes"), Some("offline"), Some("no")] {
        assert!(switch_is_on(on), "{on:?}");
    }
    // A core's slot follows the variable: on unless it says off.
    let expected = switch_is_on(std::env::var("BRIDGE_PREWARM").ok().as_deref());
    assert_eq!(ChatPrewarm::default().enabled, expected);
}

/// K2
#[test]
fn off_skips_everything_and_costs_a_start_nothing() {
    let world = world_with(false);
    assert_eq!(prewarm(&world, &direct(), None), skipped(PrewarmSkipReason::Disabled));
    assert!(world.core.chat_prewarm.wait_idle(Duration::from_millis(100)));
    assert!(world.log.lock().unwrap().warm.is_empty(), "no spawn");
    // A reserved id on the create is ignored: no reservation exists.
    let id = create(&world, &direct(), Some("00000000-0000-4000-8000-000000000001"));
    assert_ne!(id, "00000000-0000-4000-8000-000000000001");
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    assert_eq!(world.core.chat_prewarm.counters(), Counters::default(), "the start consulted nothing");
    assert_eq!(runtime_of(&world, &id).as_deref(), Some("cold-1"));
    assert!(prewarm_report(&world, &id).is_null());
}

/// T1
#[test]
fn an_idle_warm_process_expires_after_three_minutes() {
    let world = world();
    let started = Instant::now();
    let id = warm(&world, &direct());
    let scratch = world.core.chat_scratch_dir(&id);
    assert!(scratch.is_dir(), "the warm-up made the chat's scratch folder");
    assert_eq!(ledger(&world), [(LEDGER_KIND.to_owned(), id.clone())]);

    world.core.chat_prewarm.tick(&world.core, started + IDLE_TTL - Duration::from_secs(5));
    assert_eq!(world.core.chat_prewarm.warm_id().as_deref(), Some(id.as_str()), "not yet");

    world.core.chat_prewarm.tick(&world.core, Instant::now() + IDLE_TTL + Duration::from_secs(1));
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
    assert_eq!(world.log.lock().unwrap().count("warm-1 stop"), 1);
    assert!(ledger(&world).is_empty(), "the ledger file is gone");
    assert!(!scratch.exists(), "the reserved scratch folder is removed");
    // The reservation is released: a create naming it gets a fresh id.
    assert_ne!(create(&world, &direct(), Some(&id)), id);
}

/// T2
#[test]
fn a_touch_keeps_the_process_and_new_settings_replace_it() {
    let world = world();
    let first = Instant::now();
    let id = warm(&world, &direct());
    std::thread::sleep(Duration::from_millis(1200));
    let touch = prewarm(&world, &direct(), Some(&id));
    assert_eq!((touch.outcome, touch.reserved_id.as_deref()), (PrewarmOutcome::Kept, Some(id.as_str())));
    settle(&world);
    assert_eq!(world.core.chat_prewarm.counters().spawns, 1, "a touch spawns nothing");
    // The touch moved the deadline past the first one.
    world.core.chat_prewarm.tick(&world.core, first + IDLE_TTL + Duration::from_millis(100));
    assert_eq!(world.core.chat_prewarm.warm_id().as_deref(), Some(id.as_str()));

    let changed = prewarm(&world, &direct().with("effort", json!({"value": "low"})), Some(&id));
    assert_eq!((changed.outcome, changed.reserved_id.as_deref()), (PrewarmOutcome::Warming, Some(id.as_str())));
    settle(&world);
    let log = world.log.lock().unwrap();
    assert_eq!((log.count("warm-1 stop"), log.count("warm-2 spawn"), log.events.len()), (1, 1, 3), "{:?}", log.events);
    assert_eq!(log.warm[1].0.effort.as_deref(), Some("low"));
}

fn effort(level: &str) -> Draft {
    direct().with("effort", json!({"value": level}))
}

/// T9: the next process is up while the one it replaces is still ending, and
/// a third waits until that one is gone.
#[test]
fn a_replaced_process_ends_while_the_next_one_starts() {
    let world = world();
    let id = warm(&world, &direct());
    world.stops.close();
    prewarm(&world, &effort("low"), Some(&id));
    world.stops.wait_entered(1);
    eventually("the next process is up", || world.log.lock().unwrap().count("warm-2 spawn") == 1 && world.core.chat_prewarm.warm_id().is_some());
    assert_eq!(world.log.lock().unwrap().count("warm-1 stop"), 0, "the old one is still ending");

    // The draft's folder is the new process's now.
    let scratch = world.core.chat_scratch_dir(&id);
    assert!(scratch.is_dir());

    // One at a time: the third does not start before the first is gone.
    prewarm(&world, &effort("high"), Some(&id));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(world.log.lock().unwrap().count("warm-3 spawn"), 0);
    world.stops.open();
    settle(&world);
    {
        let log = world.log.lock().unwrap();
        assert!(log.position("warm-1 stop") < log.position("warm-3 spawn"), "{:?}", log.events);
        assert_eq!((log.count("warm-2 stop"), log.count("warm-3 stop")), (1, 0), "{:?}", log.events);
    }
    assert!(scratch.is_dir(), "a stop never removes the folder of the process that took over");
    assert_eq!(ledger(&world), [("claude.prewarm".to_owned(), id.clone())]);

    // The last one inherited the folder: with the draft gone, so is it.
    assert!(world.core.chat_prewarm.cancel(&world.core, &id));
    assert!(!scratch.exists());
    assert!(ledger(&world).is_empty());
}

/// T9: the shutdown waits for a process that is still ending.
#[test]
fn shutdown_waits_for_a_replaced_process() {
    let world = world();
    let id = warm(&world, &direct());
    world.stops.close();
    prewarm(&world, &effort("low"), Some(&id));
    world.stops.wait_entered(1);
    let core = world.core.clone();
    let retired = std::thread::spawn(move || core.retire());
    std::thread::sleep(Duration::from_millis(300));
    assert!(!retired.is_finished());
    world.stops.open();
    retired.join().unwrap();
    let log = world.log.lock().unwrap();
    assert_eq!(log.count("warm-1 stop"), 1, "{:?}", log.events);
    assert!(log.feeds.is_empty(), "every warm process is gone");
}

/// The shutdown waits for a spawn still in flight, which lands superseded and
/// is stopped before the shutdown returns.
#[test]
fn shutdown_waits_for_a_spawn_in_flight() {
    let world = world();
    world.gate.close();
    prewarm(&world, &direct(), None);
    world.gate.wait_entered(1);
    let core = world.core.clone();
    let retired = std::thread::spawn(move || core.retire());
    std::thread::sleep(Duration::from_millis(300));
    assert!(!retired.is_finished());
    world.gate.open();
    retired.join().unwrap();
    let log = world.log.lock().unwrap();
    assert_eq!(log.count("warm-1 stop"), 1, "{:?}", log.events);
    assert!(log.feeds.is_empty(), "every warm process is gone");
}

/// T3
#[test]
fn cancel_stops_only_its_own_outstanding_reservation() {
    let world = world();
    let id = warm(&world, &direct());
    assert!(!crate::api::cancel_chat_prewarm(&world.core, &wire_cancel("another")).unwrap().cancelled);
    assert_eq!(world.core.chat_prewarm.warm_id().as_deref(), Some(id.as_str()));
    assert!(crate::api::cancel_chat_prewarm(&world.core, &wire_cancel(&id)).unwrap().cancelled);
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
    assert_eq!(world.log.lock().unwrap().count("warm-1 stop"), 1);

    // A consumed reservation: the cancel does nothing.
    let id = warm(&world, &direct());
    assert_eq!(create(&world, &direct(), Some(&id)), id);
    assert!(!crate::api::cancel_chat_prewarm(&world.core, &wire_cancel(&id)).unwrap().cancelled);
    assert_eq!(world.core.chat_prewarm.warm_id().as_deref(), Some(id.as_str()));
}

fn wire_cancel(id: &str) -> bridge_protocol::messages::CancelChatPrewarmParams {
    bridge_protocol::messages::CancelChatPrewarmParams { reserved_id: id.to_owned() }
}

/// T4
#[test]
fn claude_settings_changes_stop_the_warm_process() {
    let world = world();
    let claude = |world: &World| {
        let db = world.core.db.lock().unwrap();
        crate::agent_config::state(&db).unwrap().harnesses.into_iter().find(|item| item.id == "claude").unwrap()
    };
    let stops = |world: &World| world.core.chat_prewarm.counters().stops;

    // A Codex save leaves it.
    warm(&world, &direct());
    let codex = {
        let db = world.core.db.lock().unwrap();
        crate::agent_config::state(&db).unwrap().harnesses.into_iter().find(|item| item.id == "codex").unwrap()
    };
    crate::api::save_harness_config(&world.core, codex).unwrap();
    assert_eq!(stops(&world), 0);
    assert!(world.core.chat_prewarm.warm_id().is_some());

    // A Claude save stops it.
    crate::api::save_harness_config(&world.core, claude(&world)).unwrap();
    assert_eq!((stops(&world), world.core.chat_prewarm.warm_id()), (1, None));

    // A reset stops it.
    warm(&world, &direct());
    crate::api::reset_harness_config(&world.core, "claude").unwrap();
    assert_eq!((stops(&world), world.core.chat_prewarm.warm_id()), (2, None));

    // Disabling Claude stops it, and the next prewarm is refused.
    warm(&world, &direct());
    let params = prewarm_params(&world, &direct(), None);
    let mut disabled = claude(&world);
    disabled.enabled = false;
    crate::api::save_harness_config(&world.core, disabled).unwrap();
    assert_eq!((stops(&world), world.core.chat_prewarm.warm_id()), (3, None));
    assert_eq!(crate::api::prewarm_chat(&world.core, &params, None).unwrap(), skipped(PrewarmSkipReason::HarnessDisabled));
}

/// T6 (core half): retiring the core stops the warm process and refuses more.
#[test]
fn shutdown_stops_the_warm_process() {
    let world = world();
    let id = warm(&world, &direct());
    world.core.retire();
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
    assert_eq!(world.log.lock().unwrap().count("warm-1 stop"), 1);
    assert_eq!(prewarm(&world, &direct(), None), skipped(PrewarmSkipReason::Unavailable));
    assert!(!world.core.chat_prewarm.claim(&id), "an outstanding id is released");
}

/// T7
#[test]
fn a_consumed_warm_process_is_pinned_then_stopped() {
    let world = world();
    let id = warm(&world, &direct());
    assert_eq!(create(&world, &direct(), Some(&id)), id);
    // Another draft cannot take the slot from a chat already sent.
    assert_eq!(prewarm(&world, &direct().with("access", json!("full")), None), skipped(PrewarmSkipReason::Pinned));
    // And the consumed id cannot warm again.
    assert_eq!(prewarm(&world, &direct(), Some(&id)), skipped(PrewarmSkipReason::Consumed));
    world.core.chat_prewarm.tick(&world.core, Instant::now() + PIN - Duration::from_secs(5));
    assert_eq!(world.core.chat_prewarm.warm_id().as_deref(), Some(id.as_str()));
    world.core.chat_prewarm.tick(&world.core, Instant::now() + PIN + Duration::from_secs(1));
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
    assert_eq!(world.log.lock().unwrap().count("warm-1 stop"), 1);
    // The chat's scratch folder belongs to its row now.
    assert!(world.core.chat_scratch_dir(&id).is_dir());
}

/// T8
#[test]
fn a_warm_process_that_exits_clears_the_slot() {
    let world = world();
    let id = warm(&world, &direct());
    world.log.lock().unwrap().feeds.remove("warm-1");
    eventually("the worker clears the dead process", || world.core.chat_prewarm.warm_id().is_none());
    assert_eq!(create(&world, &direct(), Some(&id)), id, "the reservation of a dead process is still the draft's");
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    assert_eq!(runtime_of(&world, &id).as_deref(), Some("cold-1"));
}

/// T8, the race: the process dies after the create and before the start.
#[test]
fn a_dead_warm_process_at_the_start_launches_cold() {
    let world = world();
    let id = warm(&world, &direct());
    assert_eq!(create(&world, &direct(), Some(&id)), id);
    // Take the process's exit into account before the worker's next tick
    // can: hold the slot's lock while its stdout closes.
    {
        let state = world.core.chat_prewarm.shared.lock();
        world.log.lock().unwrap().feeds.remove("warm-1");
        let Process::Started { pump, .. } = &state.warm.as_ref().unwrap().process else { panic!("Claude warms its whole launch") };
        let pump = pump.shared.clone();
        drop(state);
        eventually("the pump sees the exit", || pump.exited.load(Ordering::SeqCst));
    }
    crate::api::start_chat_session(&world.core, id.clone()).unwrap();
    assert_eq!(runtime_of(&world, &id).as_deref(), Some("cold-1"));
    let report = prewarm_report(&world, &id);
    assert!(report["outcome"] == "dead" || report.is_null(), "{report}");
}

/// O1
#[test]
fn a_warm_spawn_is_ledgered_and_unledgered() {
    let world = world();
    let id = warm(&world, &direct());
    assert_eq!(ledger(&world), [("claude.prewarm".to_owned(), id.clone())]);
    world.core.chat_prewarm.cancel(&world.core, &id);
    assert!(ledger(&world).is_empty());

    // A failed or refused spawn leaves no file and no slot.
    world.log.lock().unwrap().fail_warm = true;
    warm(&world, &direct());
    assert_eq!((ledger(&world), world.core.chat_prewarm.warm_id()), (Vec::new(), None));
    world.log.lock().unwrap().no_warm_verb = true;
    let id = warm(&world, &direct());
    assert_eq!((ledger(&world), world.core.chat_prewarm.warm_id()), (Vec::new(), None));
    assert!(!world.core.chat_scratch_dir(&id).exists(), "a refused warm-up leaves no scratch folder");
}

/// T5 (core half): a connection's close stops what it asked for, and only
/// that. The bridged test checks the close is wired.
#[test]
fn an_owner_release_stops_only_its_own() {
    let world = world();
    let answer = prewarm_as(&world, &direct(), None, Some("connection-1"));
    settle(&world);
    let id = answer.reserved_id.unwrap();
    world.core.chat_prewarm.release_owner(&world.core, "connection-2");
    assert_eq!(world.core.chat_prewarm.warm_id().as_deref(), Some(id.as_str()));
    world.core.chat_prewarm.release_owner(&world.core, "connection-1");
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
    assert_ne!(create(&world, &direct(), Some(&id)), id, "the released id is gone");
}

/// R3
#[test]
fn prewarm_refuses_what_it_cannot_warm() {
    let world = world();
    let cases = [
        (direct().with("model", json!({"harness": "cursor", "model": "gpt-5"})), PrewarmSkipReason::NotClaude),
        (direct().with("target", json!({"kind": "agent", "agentId": "reviewer"})), PrewarmSkipReason::Agent),
        (Draft { workspace: Some("w"), ..direct() }.with("createWorktree", json!(true)), PrewarmSkipReason::Worktree),
    ];
    for (draft, reason) in cases {
        let params = prewarm_params_loose(&world, &draft);
        match crate::api::prewarm_chat(&world.core, &params, None) {
            Ok(answer) => assert_eq!(answer, skipped(reason), "{}", draft.overrides),
            // A draft the defaults refuse outright is not warmed either.
            Err(error) => assert!(matches!(reason, PrewarmSkipReason::NotClaude | PrewarmSkipReason::Agent), "{error}"),
        }
    }
    // A stale revision is skipped, not an error.
    let mut stale = prewarm_params(&world, &direct(), None);
    stale.expected_revision.application += 7;
    assert_eq!(crate::api::prewarm_chat(&world.core, &stale, None).unwrap(), skipped(PrewarmSkipReason::StaleDefaults));
    settle(&world);
    assert!(world.log.lock().unwrap().warm.is_empty(), "nothing spawned");
}

/// Prewarm params for a draft the defaults may refuse: the revision of the
/// current defaults, whatever the draft says.
fn prewarm_params_loose(world: &World, draft: &Draft) -> bridge_protocol::messages::PrewarmChatParams {
    let mut params = prewarm_params(world, &direct(), None);
    params.workspace_id = draft.workspace.map(str::to_owned);
    params.overrides = serde_json::from_value(draft.overrides.clone()).unwrap();
    params
}

/// P2
#[test]
fn the_pump_never_splits_a_line_at_adoption() {
    for _ in 0..50 {
        let (sender, feed) = Feed::new();
        let pump = Pump::start(Box::new(std::io::BufReader::new(feed)), false, || {});
        let shared = pump.shared.clone();
        sender.send(b"{\"type\":\"system\",".to_vec()).unwrap();
        let mut reader = pump.forward();
        sender.send(b"\"subtype\":\"half\"}\n".to_vec()).unwrap();
        sender.send(b"{\"type\":\"after\"}\n".to_vec()).unwrap();
        drop(sender);
        let mut lines = Vec::new();
        loop {
            let mut line = String::new();
            if std::io::BufRead::read_line(&mut reader, &mut line).unwrap() == 0 {
                break;
            }
            lines.push(line);
        }
        let dropped = shared.dropped.load(Ordering::SeqCst);
        for line in &lines {
            serde_json::from_str::<Value>(line.trim()).unwrap_or_else(|_| panic!("a split line: {line:?}"));
        }
        let whole = lines.len() as u64 + dropped;
        assert_eq!(whole, 2, "{lines:?}, dropped {dropped}");
        assert_eq!(lines.last().map(String::as_str), Some("{\"type\":\"after\"}\n"));
    }
}

/// E4 (`testing/perf-acp-opt-in-prewarm.md`): a pump that keeps early
/// frames hands every line said before adoption to the chat, whole and in
/// order, then what follows; it drops nothing.
#[test]
fn a_keeping_pump_hands_early_lines_to_the_chat_in_order() {
    let (sender, feed) = Feed::new();
    let pump = Pump::start(Box::new(std::io::BufReader::new(feed)), true, || {});
    let shared = pump.shared.clone();
    sender.send(b"{\"kind\":\"commands.updated\"}\n".to_vec()).unwrap();
    sender.send(b"{\"kind\":\"config.updated\",".to_vec()).unwrap();
    sender.send(b"\"n\":2}\n".to_vec()).unwrap();
    eventually("the early lines are read before adoption", || shared.kept.load(Ordering::SeqCst) == 2);
    let mut reader = pump.forward();
    sender.send(b"{\"kind\":\"turn.started\"}\n".to_vec()).unwrap();
    drop(sender);
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        if std::io::BufRead::read_line(&mut reader, &mut line).unwrap() == 0 {
            break;
        }
        lines.push(line);
    }
    assert_eq!(
        lines,
        ["{\"kind\":\"commands.updated\"}\n", "{\"kind\":\"config.updated\",\"n\":2}\n", "{\"kind\":\"turn.started\"}\n"]
    );
    assert_eq!(shared.dropped.load(Ordering::SeqCst), 0);
}

/// P3
#[test]
fn the_pump_drains_a_noisy_boot() {
    use std::io::Write;
    let (theirs, ours) = std::os::unix::net::UnixStream::pair().unwrap();
    let exited = Arc::new(AtomicBool::new(false));
    let on_exit = exited.clone();
    let pump = Pump::start(Box::new(std::io::BufReader::new(ours)), false, move || on_exit.store(true, Ordering::SeqCst));
    let line = format!("{}\n", json!({"type": "system", "subtype": "noise", "pad": "x".repeat(1000)}));
    let lines = (1 << 20) / line.len() + 1;
    let (done, finished) = std::sync::mpsc::channel();
    let writer = std::thread::spawn(move || {
        let mut child = theirs;
        for _ in 0..lines {
            child.write_all(line.as_bytes()).unwrap();
        }
        done.send(()).unwrap();
        child
    });
    finished.recv_timeout(Duration::from_secs(20)).expect("1 MB of boot output blocked the child");
    let mut child = writer.join().unwrap();
    eventually("every boot line is dropped", || pump.shared.dropped.load(Ordering::SeqCst) == lines as u64);
    let mut reader = pump.forward();
    child.write_all(b"{\"type\":\"sentinel\"}\n").unwrap();
    let mut seen = String::new();
    std::io::BufRead::read_line(&mut reader, &mut seen).unwrap();
    assert_eq!(seen, "{\"type\":\"sentinel\"}\n");
    drop(child);
    eventually("the pump ends with the stream", || exited.load(Ordering::SeqCst));
}

/// A6
#[test]
fn reserved_ids_are_honoured_only_when_issued() {
    let world = world();
    let v4 = |id: &str| assert_eq!(uuid::Uuid::parse_str(id).unwrap().get_version_num(), 4, "{id}");
    for bogus in ["", "unknown", "../escape", "00000000-0000-4000-8000-000000000001", "not a uuid at all"] {
        let id = create(&world, &direct(), Some(bogus));
        assert_ne!(id, bogus);
        v4(&id);
    }
    // Issued and unused: honoured once.
    let id = prewarm(&world, &direct(), None).reserved_id.unwrap();
    settle(&world);
    assert_eq!(create(&world, &direct(), Some(&id)), id);
    let again = create(&world, &direct(), Some(&id));
    assert_ne!(again, id, "a consumed id is never used twice");
    v4(&again);

    // Expired: fresh.
    let expired = prewarm(&world, &direct().with("access", json!("full")), None);
    // The pinned chat above keeps the slot; the reservation is still issued.
    assert_eq!(expired, skipped(PrewarmSkipReason::Pinned));
    world.core.chat_prewarm.tick(&world.core, Instant::now() + PIN + Duration::from_secs(1));
    let expired = prewarm(&world, &direct(), None).reserved_id.unwrap();
    settle(&world);
    world.core.chat_prewarm.tick(&world.core, Instant::now() + IDLE_TTL + Duration::from_secs(1));
    assert_ne!(create(&world, &direct(), Some(&expired)), expired);

    // Two concurrent creates of one reserved id: both succeed, one gets it.
    let id = prewarm(&world, &direct(), None).reserved_id.unwrap();
    settle(&world);
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let ids: Vec<String> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let (world, barrier, id) = (&world, barrier.clone(), id.clone());
                scope.spawn(move || {
                    barrier.wait();
                    create(world, &direct(), Some(&id))
                })
            })
            .collect();
        handles.into_iter().map(|handle| handle.join().unwrap()).collect()
    });
    assert_eq!(ids.iter().filter(|created| **created == id).count(), 1, "{ids:?}");

    // A failed create gives the reservation back.
    world.core.chat_prewarm.tick(&world.core, Instant::now() + PIN + Duration::from_secs(1));
    let id = prewarm(&world, &direct(), None).reserved_id.unwrap();
    settle(&world);
    let mut bad = prewarm_params(&world, &direct(), None);
    bad.expected_revision.application += 9;
    let failed = crate::api::create_configured_chat_session_reserved(
        &world.core,
        bridge_protocol::messages::CreateConfiguredChatSessionParams {
            workspace_id: None,
            overrides: bad.overrides,
            expected_revision: bad.expected_revision,
            title: None,
            tool_selection: None,
            auto_mode: None,
            incognito: None,
            cloud: None,
            reserved_id: Some(id.clone()),
        },
    );
    assert!(failed.is_err());
    assert_eq!(create(&world, &direct(), Some(&id)), id, "the failed create returned the reservation");
}

/// S: a spawn in flight for another draft does not hold the slot (latest
/// wins); a spawn in flight for a chat already created does.
#[test]
fn only_a_spawn_for_a_created_chat_holds_the_slot() {
    let world = world();
    world.gate.close();
    let first = prewarm(&world, &direct(), None).reserved_id.unwrap();
    world.gate.wait_entered(1);
    let other = direct().with("effort", json!({"value": "high"}));
    assert_eq!(prewarm(&world, &other, None).outcome, PrewarmOutcome::Warming, "another draft's spawn holds nothing");
    assert_eq!(create(&world, &direct(), Some(&first)), first);
    assert_eq!(prewarm(&world, &other, None), skipped(PrewarmSkipReason::Pinned), "the created chat's spawn holds the slot");
    world.gate.open();
    settle(&world);
}

/// A touch while the same request is spawning, or waiting behind another
/// spawn, keeps it rather than starting it again.
#[test]
fn a_touch_keeps_a_request_in_flight_or_waiting() {
    let world = world();
    world.gate.close();
    let first = prewarm(&world, &direct(), None).reserved_id.unwrap();
    world.gate.wait_entered(1);
    assert_eq!(prewarm(&world, &direct(), Some(&first)).outcome, PrewarmOutcome::Kept, "spawning");
    let other = direct().with("effort", json!({"value": "high"}));
    let second = prewarm(&world, &other, None).reserved_id.unwrap();
    assert_eq!(prewarm(&world, &other, Some(&second)).outcome, PrewarmOutcome::Kept, "waiting");
    world.gate.open();
    settle(&world);
    assert_eq!(world.core.chat_prewarm.counters().spawns, 2, "each request spawned once");
}

/// Latest wins: a spawn superseded while in flight is stopped when it lands,
/// even when the request that superseded it is cancelled before then.
#[test]
fn a_superseded_spawn_is_stopped_when_it_lands() {
    let world = world();
    world.gate.close();
    prewarm(&world, &direct(), None);
    world.gate.wait_entered(1);
    let other = direct().with("effort", json!({"value": "high"}));
    let second = prewarm(&world, &other, None).reserved_id.unwrap();
    assert!(world.core.chat_prewarm.cancel(&world.core, &second));
    world.gate.open();
    settle(&world);
    eventually("the superseded spawn stops", || world.log.lock().unwrap().events == ["warm-1 spawn", "warm-1 stop"]);
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
}

/// T4: a settings change while a spawn is in flight stops that spawn when it
/// lands, because it was launched with what no longer holds.
#[test]
fn a_spawn_in_flight_at_a_settings_change_is_stopped_when_it_lands() {
    let world = world();
    world.gate.close();
    let id = prewarm(&world, &direct(), None).reserved_id.unwrap();
    world.gate.wait_entered(1);
    world.core.chat_prewarm.stop_all(&world.core);
    world.gate.open();
    settle(&world);
    eventually("the stale spawn stops", || world.log.lock().unwrap().events == ["warm-1 spawn", "warm-1 stop"]);
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
    assert_eq!(create(&world, &direct(), Some(&id)), id, "the reservation stays");
}

/// A chat that starts in a way that cannot adopt (a restore) discards its
/// warm process; one still spawning is stopped when it lands, although its
/// used reservation is still known.
#[test]
fn a_discarded_spawn_in_flight_is_stopped_when_it_lands() {
    let world = world();
    world.gate.close();
    let id = prewarm(&world, &direct(), None).reserved_id.unwrap();
    world.gate.wait_entered(1);
    assert_eq!(create(&world, &direct(), Some(&id)), id);
    world.core.chat_prewarm.discard(&world.core, &id);
    world.gate.open();
    settle(&world);
    eventually("the discarded spawn stops", || world.log.lock().unwrap().events == ["warm-1 spawn", "warm-1 stop"]);
    assert_eq!(world.core.chat_prewarm.warm_id(), None);
}

/// B1: the tool listing the warm process's `bridge` server was answered is
/// what its fingerprint keeps, whatever the spawn computed.
#[test]
fn the_listing_a_warm_process_was_served_is_what_it_is_compared_by() {
    let world = world();
    let id = warm(&world, &direct());
    let stale = {
        let mut state = world.core.chat_prewarm.shared.lock();
        let fingerprint = &mut state.warm.as_mut().unwrap().fingerprint;
        fingerprint.insert(CHAT_TOOLS, "what the spawn saw");
        fingerprint.clone()
    };
    let (status, listing) = crate::notes::tool::serve_for(&world.core, &id, "tools", b"");
    assert_eq!(status, 200, "{listing}");
    let mut expected = stale.clone();
    expected.insert(CHAT_TOOLS, &listing);
    let kept = world.core.chat_prewarm.shared.lock().warm.as_ref().unwrap().fingerprint.clone();
    assert_eq!(kept, expected);
    assert_eq!(kept.diff(&stale), [CHAT_TOOLS]);
}

/// A used id is refused to a late prewarm of its draft for the last
/// `CONSUMED_KEPT` creates, and only the oldest beyond that is forgotten.
#[test]
fn the_last_consumed_ids_stay_refused() {
    let world = world();
    let ids: Vec<String> = (0..=CONSUMED_KEPT).map(|index| format!("00000000-0000-4000-8000-{index:012}")).collect();
    for id in &ids {
        world.core.chat_prewarm.shared.lock().reservations.insert(
            id.clone(),
            Reservation { owner: None, harness: "claude".into(), held: Held::Claimed, deadline: Instant::now() + IDLE_TTL },
        );
        world.core.chat_prewarm.consume(id);
    }
    assert_eq!(world.core.chat_prewarm.shared.lock().reservations.len(), CONSUMED_KEPT);
    assert_eq!(prewarm(&world, &direct(), Some(&ids[1])), skipped(PrewarmSkipReason::Consumed), "the oldest kept id");
    assert_eq!(prewarm(&world, &direct(), Some(&ids[CONSUMED_KEPT])), skipped(PrewarmSkipReason::Consumed));
    assert_ne!(prewarm(&world, &direct(), Some(&ids[0])), skipped(PrewarmSkipReason::Consumed), "the oldest is forgotten");
}

/// A6: a create that fails after it claimed the id (here, making a worktree
/// in a folder that is not a Git repository) gives the reservation back. The
/// stale revision above fails before the claim, so it cannot show this.
#[test]
fn a_create_failing_after_its_claim_gives_the_id_back() {
    let world = world();
    let id = prewarm(&world, &direct(), None).reserved_id.unwrap();
    settle(&world);
    let worktree = Draft { workspace: Some("w"), ..direct() }.with("createWorktree", json!(true));
    let params = prewarm_params(&world, &worktree, None);
    let failed = crate::api::create_configured_chat_session_reserved(
        &world.core,
        bridge_protocol::messages::CreateConfiguredChatSessionParams {
            workspace_id: params.workspace_id,
            overrides: params.overrides,
            expected_revision: params.expected_revision,
            title: None,
            tool_selection: None,
            auto_mode: None,
            incognito: None,
            cloud: None,
            reserved_id: Some(id.clone()),
        },
    );
    assert!(failed.is_err(), "a worktree outside Git cannot be made");
    assert_eq!(create(&world, &direct(), Some(&id)), id, "the failed create returned the reservation");
}

/// The slot against a reference model.
mod model;
