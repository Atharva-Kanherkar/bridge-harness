use crate::{
    adapters::{
        AdapterRuntime, LaunchFingerprint, ResumeRequest, ShutdownReason, StartRequest, StartedAdapter, TurnContext, UnopenedChat,
    },
    tool_selection::ToolLaunch,
    binary,
    context_inventory::{
        AdapterContextInventory, ContextInventoryScope, ContextLifecyclePhase, ContextSegmentClass,
        ContextSegmentObservation,
    },
    delegation::WriteMode,
    model::AuthState,
    BridgeError,
};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicI64, Ordering},
        Arc, Mutex, MutexGuard, OnceLock,
    },
};
use uuid::Uuid;

const MINIMUM_VERSION: (u64, u64, u64) = (0, 153, 4);

pub mod account;
mod connectors_off;
pub(crate) mod failure;
pub mod lookup;

/// `turn/start` ids live in their own band so a rejected start is recognisable
/// from its response alone (see `agent::codex_turn_start_rejection`).
pub const TURN_START_REQUEST_ID_BASE: i64 = 1 << 40;
pub const TURN_STEER_REQUEST_ID_BASE: i64 = 1 << 41;

pub struct CodexRuntime {
    pub writer: Arc<Mutex<ChildStdin>>,
    pub child: Child,
    pub thread_id: String,
    /// The folder of the thread, for the `skills/list` and `config/read`
    /// reads of the tool picker.
    cwd: String,
    pub current_turn: Arc<Mutex<Option<String>>>,
    request_id: AtomicI64,
    turn_start_id: AtomicI64,
    turn_steer_id: AtomicI64,
    sandbox_policy: Option<Value>,
    context_inventory: Mutex<Vec<AdapterContextInventory>>,
    /// The chat's speed (`StartRequest::speed`), re-stated on every turn.
    service_tier: Option<String>,
    stopped: bool,
    stderr_tail: crate::adapters::StderrTail,
    /// The chat's team rules for Bridge's commit hook, when the hook is on
    /// (`taste::commit_hook`).
    commit_rules: Option<crate::taste::commit_hook::RulesFile>,
}

pub struct StartedCodex {
    pub runtime: CodexRuntime,
    pub reader: BufReader<ChildStdout>,
    pub startup_messages: Vec<Value>,
    /// True when the launch dropped the skills part of its tool launch.
    pub skills_dropped: bool,
}

/// One `codex app-server` process before its thread request.
struct Spawned {
    child: SpawnedChildGuard,
    writer: Arc<Mutex<ChildStdin>>,
    reader: BufReader<ChildStdout>,
    stderr_tail: crate::adapters::StderrTail,
    spawned_at: std::time::Instant,
}

impl Spawned {
    fn new(child: Child, spawned_at: std::time::Instant) -> Result<Self, BridgeError> {
        let mut child = SpawnedChildGuard::new(child);
        let stderr_tail = crate::adapters::StderrTail::capture(child.child_mut());
        let stdin = child
            .child_mut()
            .stdin
            .take()
            .ok_or_else(|| BridgeError::Invalid("Codex app-server stdin unavailable".into()))?;
        let stdout = child
            .child_mut()
            .stdout
            .take()
            .ok_or_else(|| BridgeError::Invalid("Codex app-server stdout unavailable".into()))?;
        Ok(Self { child, writer: Arc::new(Mutex::new(stdin)), reader: BufReader::new(stdout), stderr_tail, spawned_at })
    }
}

/// A process past every check that comes before its thread request.
struct Ready {
    spawned: Spawned,
    startup_messages: Vec<Value>,
    skills_dropped: bool,
    /// The process runs with Bridge's commit hook.
    hooked: bool,
}

impl Ready {
    /// Send `thread_request` (id 2) and wait for its reply.
    fn open(self, thread_request: &Value) -> Result<Opened, BridgeError> {
        let Self { mut spawned, mut startup_messages, skills_dropped, hooked } = self;
        write_value(&spawned.writer, thread_request)?;
        let (response, mut later_messages) = wait_for_response(&mut spawned.reader, 2)?;
        startup_messages.append(&mut later_messages);
        Ok(Opened { spawned, response, startup_messages, skills_dropped, hooked })
    }
}

/// A process whose thread request has its reply.
struct Opened {
    spawned: Spawned,
    response: Value,
    startup_messages: Vec<Value>,
    skills_dropped: bool,
    /// The process runs with Bridge's commit hook.
    hooked: bool,
}

struct SpawnedChildGuard {
    child: Option<Child>,
}

impl SpawnedChildGuard {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
    }

    fn child_mut(&mut self) -> &mut Child {
        self.child.as_mut().expect("spawn guard owns child")
    }

    fn disarm(mut self) -> Child {
        self.child.take().expect("spawn guard owns child")
    }
}

impl Drop for SpawnedChildGuard {
    fn drop(&mut self) {
        if let Some(child) = self.child.as_mut() {
            let _ = crate::adapters::terminate_process_group(child.id());
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub fn start(request: StartRequest<'_>) -> Result<StartedCodex, BridgeError> {
    launch(request, None, false, None)
}

pub fn resume(request: ResumeRequest<'_>) -> Result<StartedCodex, BridgeError> {
    launch(
        request.as_start(),
        Some(request.provider_session_id),
        request.fork,
        None,
    )
}

/// Set once Codex refused to start with [`lookup::text_only`]: a Codex that
/// does not know one of the settings ends at once.
static TEXT_ONLY_REFUSED: AtomicBool = AtomicBool::new(false);

/// `start` for a short text Bridge asks for itself, such as a chat title: the
/// request carries the caller's instructions and nothing of Codex's own coding
/// prompt, skills or agents, and next to none of its tools. Any trouble falls
/// back to [`start`].
pub fn start_completion(request: StartRequest<'_>) -> Result<StartedCodex, BridgeError> {
    if request.read_only_sandbox.is_some() {
        return start(request);
    }
    let mut launcher = Launcher::new(request)?;
    match open_text_only(&mut launcher, &TEXT_ONLY_REFUSED) {
        Some(opened) => started(opened, &request, ContextLifecyclePhase::Start, None, None),
        None => start(request),
    }
}

/// The thread of a text completion, or `None` when Codex would not open it.
fn open_text_only(launcher: &mut Launcher<'_>, refused: &AtomicBool) -> Option<Opened> {
    if refused.load(Ordering::Relaxed) {
        return None;
    }
    let cwd = launcher.request.cwd;
    // The first process only reports the config, which names the servers to
    // turn off: each of them would start for a run that never calls it.
    let mut first = launcher.spawn(None, false).ok()?;
    handshake(&mut first, None).ok()?;
    let (first, read, _) = request_within(first, &config_read_request(cwd), CONFIG_READ_ID, CONFIG_READ_WAIT).ok()?;
    drop(first);
    let servers = connectors_off::inventory(read.get("result").unwrap_or(&Value::Null)).ok()?.servers;

    launcher.switches = lookup::text_only(&servers);
    let mut spawned = launcher.spawn(None, false).ok()?;
    let startup_messages = match handshake(&mut spawned, launcher.request.on_progress) {
        Ok(messages) => messages,
        Err(error) => {
            refused.store(true, Ordering::Relaxed);
            crate::diagnostics::record(&format!("bridge: Codex did not start for text only, using its normal start: {error}"));
            return None;
        }
    };
    let ready = Ready { spawned, startup_messages, skills_dropped: false, hooked: false };
    ready.open(&thread_request("thread/start", completion_thread_params(&launcher.request))).ok()
}

/// The `thread/start` parameters of a text completion. `baseInstructions`
/// takes the place of Codex's coding prompt.
fn completion_thread_params(request: &StartRequest<'_>) -> Value {
    const PLAIN: &str = "Answer the request with text only.";
    let mut params = new_thread_params(request);
    let instructions = request.instructions.map(str::trim).filter(|value| !value.is_empty()).unwrap_or(PLAIN);
    if let Some(fields) = params.as_object_mut() {
        fields.remove("developerInstructions");
    }
    params["baseInstructions"] = json!(instructions);
    params["approvalPolicy"] = json!("never");
    params["sandbox"] = json!("read-only");
    params
}

/// `start` for an interactive chat, with the tool launch of the chat.
pub fn start_chat(request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedCodex, BridgeError> {
    launch(request, None, false, tools)
}

/// `resume` for an interactive chat, with the tool launch of the chat.
pub fn resume_chat(request: ResumeRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedCodex, BridgeError> {
    launch(request.as_start(), Some(request.provider_session_id), request.fork, tools)
}

/// One `model/list` row. Hidden rows are skipped. An omitted effort ladder is
/// `None` so curated levels survive; an explicit list, including `[]`, is kept.
pub(crate) fn discovered_model_from_row(row: &Value) -> Option<crate::adapters::DiscoveredModel> {
    if row.get("hidden").and_then(Value::as_bool).unwrap_or(false) {
        return None;
    }
    let id = row.get("id").or_else(|| row.get("model")).and_then(Value::as_str)?.trim();
    let label = row.get("displayName").or_else(|| row.get("name")).and_then(Value::as_str).unwrap_or(id).trim();
    if id.is_empty() || label.is_empty() {
        return None;
    }
    Some(crate::adapters::DiscoveredModel {
        id: id.to_owned(),
        label: label.to_owned(),
        is_default: row.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
        supported_effort_levels: reasoning_efforts_from_row(row),
        speed_tiers: speed_tiers_from_row(row),
    })
}

/// `serviceTiers` as the provider listed them (`{id,name,description}`), in
/// its order. `priority` is what Codex labels Fast. Codex 0.170 also names an
/// `ultrafast` speed in `additionalSpeedTiers`; one listed there without a
/// matching tier row is offered under its own id.
fn speed_tiers_from_row(row: &Value) -> Vec<crate::model::SpeedTier> {
    let mut tiers: Vec<crate::model::SpeedTier> = row.get("serviceTiers").or_else(|| row.get("service_tiers"))
        .and_then(Value::as_array)
        .map(|tiers| tiers.iter().filter_map(|tier| {
            let id = tier.get("id").and_then(Value::as_str).map(str::trim).filter(|id| !id.is_empty() && *id != STANDARD_SPEED && *id != "default")?;
            let label = tier.get("name").and_then(Value::as_str).map(str::trim).filter(|name| !name.is_empty()).unwrap_or(id);
            Some(crate::model::SpeedTier {
                id: id.to_owned(),
                label: label.to_owned(),
                description: tier.get("description").and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned),
            })
        }).collect())
        .unwrap_or_default();
    let extra = row.get("additionalSpeedTiers").or_else(|| row.get("additional_speed_tiers")).and_then(Value::as_array);
    if extra.is_some_and(|extra| extra.iter().any(|tier| tier.as_str() == Some("ultrafast")))
        && !tiers.iter().any(|tier| tier.id == "ultrafast" || tier.label.eq_ignore_ascii_case("ultrafast"))
    {
        tiers.push(crate::model::SpeedTier {
            id: "ultrafast".into(),
            label: "Ultrafast".into(),
            description: Some("The fastest available responses for latency-sensitive work".into()),
        });
    }
    tiers
}

/// `supportedReasoningEfforts` (and the snake_case alias) as the provider sent
/// them. Each entry is `{ "reasoningEffort": "high" }` or a bare string.
fn reasoning_efforts_from_row(row: &Value) -> Option<Vec<String>> {
    let raw = row.get("supportedReasoningEfforts").or_else(|| row.get("supported_reasoning_efforts"))?;
    let efforts = raw.as_array()?;
    Some(efforts.iter().filter_map(|effort| {
        effort.get("reasoningEffort").and_then(Value::as_str)
            .or_else(|| effort.get("reasoning_effort").and_then(Value::as_str))
            .or_else(|| effort.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    }).collect())
}

pub fn discover_models() -> Result<Vec<crate::adapters::DiscoveredModel>, BridgeError> {
    let binary = resolve_runtime().ok_or_else(|| BridgeError::Invalid(NOT_INSTALLED.into()))?;
    ensure_supported_version(&binary)?;
    let mut command = crate::adapters::supervised_command(&binary, ["app-server", "--listen", "stdio://"]);
    binary::hydrate_command_path(&mut command);
    crate::adapters::configure_process_group(&mut command);
    let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let stdin = child.stdin.take().ok_or_else(|| BridgeError::Adapter("Codex catalogue stdin unavailable".into()))?;
    let stdout = child.stdout.take().ok_or_else(|| BridgeError::Adapter("Codex catalogue stdout unavailable".into()))?;
    let writer = Arc::new(Mutex::new(stdin));
    let mut reader = BufReader::new(stdout);
    let result = (|| {
        write_value(&writer, &json!({"method":"initialize","id":1,"params":{"clientInfo":{"name":"bridge","title":"Bridge","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":false}}}))?;
        wait_for_response(&mut reader, 1)?;
        write_value(&writer, &json!({"method":"initialized"}))?;
        // Empty params: the server excludes hidden models by default.
        write_value(&writer, &json!({"method":"model/list","id":2,"params":{}}))?;
        let (response, _) = wait_for_response(&mut reader, 2)?;
        let rows = response.pointer("/result/data").or_else(|| response.pointer("/result/models")).and_then(Value::as_array)
            .ok_or_else(|| BridgeError::Adapter("Codex returned no model catalogue".into()))?;
        let models = rows.iter().filter_map(discovered_model_from_row).collect::<Vec<_>>();
        if models.is_empty() { Err(BridgeError::Adapter("Codex returned an empty model catalogue".into())) } else { Ok(models) }
    })();
    let _ = crate::adapters::terminate_process_group(child.id());
    let _ = child.kill();
    let _ = child.wait();
    result
}

/// Does this Codex executable speak the app-server protocol Bridge drives?
///
/// Starts `app-server` and asks `initialize`, the first thing every Codex
/// session does, and nothing after it: no thread, no model call, no sign-in.
/// Bounded by `timeout`, so a build that starts and never answers is refused
/// rather than waited on. Used on a staged update before it may replace a copy
/// that works, because a newer Codex that changed its protocol would otherwise
/// pass a `--version` check and fail every chat.
pub(crate) fn probe_app_server(binary: &std::path::Path, timeout: std::time::Duration) -> Result<(), BridgeError> {
    let mut command = crate::adapters::supervised_command(binary, ["app-server", "--listen", "stdio://"]);
    binary::hydrate_command_path(&mut command);
    crate::adapters::configure_process_group(&mut command);
    let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let pid = child.id();
    let done = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let watchdog = {
        let done = Arc::clone(&done);
        std::thread::spawn(move || {
            let (lock, signal) = &*done;
            let guard = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let (guard, _) = signal
                .wait_timeout_while(guard, timeout, |finished| !*finished)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if *guard {
                return false;
            }
            drop(guard);
            crate::adapters::terminate_process_group(pid);
            true
        })
    };
    let result = (|| {
        let stdin = child.stdin.take().ok_or_else(|| BridgeError::Adapter("Codex app-server stdin unavailable".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| BridgeError::Adapter("Codex app-server stdout unavailable".into()))?;
        let writer = Arc::new(Mutex::new(stdin));
        let mut reader = BufReader::new(stdout);
        write_value(&writer, &json!({"method":"initialize","id":1,"params":{"clientInfo":{"name":"bridge","title":"Bridge","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":false}}}))?;
        let (response, _) = wait_for_response(&mut reader, 1)?;
        if response.get("result").is_none() {
            return Err(BridgeError::Invalid(format!("Codex app-server refused initialize: {}", response.get("error").cloned().unwrap_or(Value::Null))));
        }
        Ok(())
    })();
    {
        let (lock, signal) = &*done;
        let mut finished = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        *finished = true;
        signal.notify_one();
    }
    let timed_out = watchdog.join().unwrap_or(false);
    // Best effort: the probe's whole group goes, whatever it answered.
    crate::adapters::terminate_process_group(pid);
    child.kill().ok();
    child.wait().ok();
    if result.is_err() && timed_out {
        let waited = if timeout.as_secs() > 0 {
            format!("{} s", timeout.as_secs())
        } else {
            format!("{} ms", timeout.as_millis())
        };
        return Err(BridgeError::Invalid(format!("Codex app-server did not answer initialize within {waited}")));
    }
    result
}

/// Which layer enforces a read-only Codex worker's OS boundary.
///
/// Two Seatbelts cannot nest: the inner `sandbox_apply` is rejected with EPERM
/// on macOS, so the command never starts. Exactly one layer is chosen instead.
/// `nested_provider_sandbox` means Codex's own `workspaceWrite` policy is the
/// boundary; when it is false the outer Bridge profile is, and Codex must be
/// told not to apply its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct IsolationComposition {
    outer_bridge_sandbox: bool,
    nested_provider_sandbox: bool,
}

/// A replay takes the outer layer alone everywhere: Codex's policy cannot say
/// which paths are unreadable, and the agent needs its whole directory.
fn isolation_composition(macos: bool, runtime_network_denied: bool, replay: bool) -> IsolationComposition {
    if replay || (macos && runtime_network_denied) {
        // Only the outer Seatbelt can deny all egress; Codex must not nest.
        IsolationComposition { outer_bridge_sandbox: true, nested_provider_sandbox: false }
    } else if macos {
        IsolationComposition { outer_bridge_sandbox: false, nested_provider_sandbox: true }
    } else {
        // Landlock stacks; keep both layers on Linux.
        IsolationComposition { outer_bridge_sandbox: true, nested_provider_sandbox: true }
    }
}

/// What a launch settles before it spawns: the binary, the sandbox layers,
/// Bridge's own server and the commit hook for team rules.
struct Launcher<'a> {
    request: StartRequest<'a>,
    binary: PathBuf,
    composition: IsolationComposition,
    bridge_server: Option<crate::mcp_apps::ServerLaunch>,
    commit_hook: Option<(crate::taste::commit_hook::CodexHook, crate::taste::commit_hook::RulesFile)>,
    /// More root `-c` values, for a text completion ([`lookup::text_only`]).
    switches: Vec<String>,
}

impl<'a> Launcher<'a> {
    fn new(request: StartRequest<'a>) -> Result<Self, BridgeError> {
        let StartRequest { session_id, write_mode, read_only_sandbox, briefing, interactive, .. } = request;
        // Codex cannot express one connector tool's exact identity, so a briefing
        // policy here would be decoration. Refused at the boundary with the reason,
        // never accepted-and-ignored.
        if briefing.is_some() {
            return Err(BridgeError::Invalid(
                crate::briefing_policy::adapter_may_brief("codex")
                    .err()
                    .map(|error| error.reason())
                    .unwrap_or_else(|| "Codex cannot enforce briefing authority".into()),
            ));
        }
        let binary = resolve_runtime()
            .ok_or_else(|| BridgeError::Invalid(NOT_INSTALLED.into()))?;
        ensure_supported_version(&binary)?;
        // macOS cannot apply a second Seatbelt inside Bridge's: the inner
        // `sandbox_apply` is rejected with EPERM before the command starts. Compose
        // exactly one OS boundary instead of two. Normally that boundary is Codex's
        // own `workspaceWrite` policy, which enforces the same workspace immutability
        // and the per-delegation network flag. When the opt-in total egress denial is
        // on, only the outer Bridge profile can express "deny all network", so the
        // outer layer is kept and Codex's own sandbox is turned off rather than nested.
        let composition = isolation_composition(
            cfg!(target_os = "macos"),
            read_only_sandbox.is_some_and(|sandbox| sandbox.runtime_network_denied()),
            read_only_sandbox.is_some_and(|sandbox| sandbox.is_replay()),
        );
        // An interactive chat gets Bridge's `bridge` server alongside the
        // user's own servers.
        let bridge_server = crate::mcp_apps::server_for(session_id, interactive, write_mode, read_only_sandbox, briefing);
        // A chat whose rules file was prepared at launch (team rules with paths
        // apply to it) gets Bridge's team-rule commit hook; its rules come
        // through that file, named in the environment (`taste::commit_hook`).
        let commit_hook = (interactive && read_only_sandbox.is_none())
            .then(|| crate::taste::commit_hook::CodexHook::for_chat(session_id))
            .flatten();
        Ok(Self { request, binary, composition, bridge_server, commit_hook, switches: Vec::new() })
    }

    fn hook(&self) -> Option<&crate::taste::commit_hook::CodexHook> {
        self.commit_hook.as_ref().map(|(hook, _)| hook)
    }

    fn sandbox_policy(&self) -> Option<Value> {
        self.request.read_only_sandbox.map(|sandbox| {
            if self.composition.nested_provider_sandbox {
                json!({
                    "type": "workspaceWrite",
                    "writableRoots": [sandbox.output_dir().to_string_lossy()],
                    "networkAccess": sandbox.network_allowed(),
                })
            } else {
                json!({ "type": "dangerFullAccess" })
            }
        })
    }

    /// The app-server command. `hooked` false is a process with no part of
    /// the hook: no overrides, no rules file, as if the chat had no team rules.
    fn command(&self, tools: Option<&ToolLaunch>, hooked: bool) -> Result<Command, BridgeError> {
        let StartRequest { cwd, read_only_sandbox, account, .. } = self.request;
        let commit_hook = self.commit_hook.as_ref().filter(|_| hooked);
        let mut overrides = commit_hook.map(|(hook, _)| hook.overrides()).unwrap_or_default();
        overrides.extend_from_slice(&self.switches);
        let outer_sandbox = read_only_sandbox.filter(|_| self.composition.outer_bridge_sandbox);
        let mut command = app_server_command(&self.binary, cwd, outer_sandbox, self.bridge_server.as_ref(), tools, &overrides)?;
        if let Some((hook, file)) = commit_hook {
            command
                .env(crate::taste::commit_hook::RULES_ENV, file.path())
                .env(crate::taste::commit_hook::NODE_ENV, &hook.node);
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Piped and tail-captured: a worker that dies before its typed result
            // reports the provider's own error, not a generic exit.
            .stderr(Stdio::piped());
        // An extra account signs in from its own Codex home. A read-only sandbox
        // below replaces it with its own isolated one.
        crate::provider_accounts::apply_account(&mut command, account);
        if let Some(sandbox) = read_only_sandbox {
            let codex_home = prepare_isolated_codex_home(sandbox)?;
            command
                .env("CODEX_HOME", codex_home)
                .env("HOME", sandbox.output_dir())
                .env("TMPDIR", sandbox.output_dir())
                .env("BRIDGE_WORKER_OUTPUT_DIR", sandbox.output_dir());
            // The seatbelt cannot use the host keychain; a networked worker (e.g. a
            // PR review) needs the host token or every `gh` call returns 401.
            if sandbox.network_allowed() {
                if let Some(token) = crate::worker_sandbox::github_cli_token() {
                    command.env("GH_TOKEN", token);
                }
            }
        }
        // Build output belongs to the repository, not to this checkout. Skipped for
        // a read-only worker: its seatbelt permits writes only under its own output
        // directory, and widening that to reach a shared cache would trade away part
        // of the read-only guarantee for the speed of a worker that is not meant to
        // be building.
        if read_only_sandbox.is_none() {
            crate::build_cache::apply(&mut command, std::path::Path::new(cwd));
        }
        if !read_only_sandbox.is_some_and(|sandbox| sandbox.is_replay()) {
            crate::credential_broker::apply_proxy_pass(&mut command);
        }
        crate::adapters::configure_process_group(&mut command);
        command.env(crate::continue_command::CHAT_ENV, "1");
        Ok(command)
    }

    fn spawn(&self, tools: Option<&ToolLaunch>, hooked: bool) -> Result<Spawned, BridgeError> {
        let mut command = self.command(tools, hooked)?;
        if let Some(on_progress) = self.request.on_progress {
            on_progress(crate::adapters::StartupPhase::Spawning);
        }
        let spawned_at = std::time::Instant::now();
        Spawned::new(command.spawn()?, spawned_at)
    }

    /// The adoption key of a warm process (`crate::chat_prewarm`): the
    /// command, every parameter of the thread it will open, and `settings`
    /// ([`settings_stamp`]).
    fn fingerprint(&self, tools: Option<&ToolLaunch>, hooked: bool, settings: &str) -> Result<LaunchFingerprint, BridgeError> {
        let mut fingerprint = LaunchFingerprint::of_command(&self.command(tools, hooked)?, self.request.account, &[]);
        for (name, value) in new_thread_params(&self.request).as_object().into_iter().flatten() {
            fingerprint.insert(name, value.to_string());
        }
        fingerprint.insert("settingsStamp", settings);
        Ok(fingerprint)
    }
}

/// The `thread/start` parameters of a launch.
fn new_thread_params(request: &StartRequest<'_>) -> Value {
    let mut params = thread_start_params(request.cwd, request.model, request.effort, request.instructions, request.write_mode);
    apply_thread_service_tier(&mut params, request.speed);
    keep_no_rollout(&mut params, crate::incognito::launch_is_incognito(request.session_id));
    params
}

fn thread_request(method: &str, params: Value) -> Value {
    json!({"method":method,"id":2,"params":params})
}

fn launch(
    request: StartRequest<'_>,
    resume_thread_id: Option<&str>,
    fork: bool,
    tools: Option<&ToolLaunch>,
) -> Result<StartedCodex, BridgeError> {
    let StartRequest { session_id, cwd, model, effort, speed, instructions, write_mode, on_progress, .. } = request;
    let launcher = Launcher::new(request)?;
    let (method, mut params, lifecycle_phase) = if let Some(thread_id) = resume_thread_id.filter(|_| fork) {
        (
            "thread/fork",
            thread_fork_params(thread_id, cwd, model, instructions, write_mode),
            ContextLifecyclePhase::Resume,
        )
    } else if let Some(thread_id) = resume_thread_id {
        (
            "thread/resume",
            thread_resume_params(thread_id, cwd, model, effort, instructions, write_mode),
            ContextLifecyclePhase::Resume,
        )
    } else {
        ("thread/start", new_thread_params(&request), ContextLifecyclePhase::Start)
    };
    if resume_thread_id.is_some() {
        apply_thread_service_tier(&mut params, speed);
        keep_no_rollout(&mut params, crate::incognito::launch_is_incognito(session_id));
    }
    let opened = open_thread(
        |tools, hooked| launcher.spawn(tools, hooked),
        tools,
        cwd,
        &thread_request(method, params),
        on_progress,
        CONFIG_READ_WAIT,
        launcher.hook(),
        &HOOKS_UNSUPPORTED,
    );
    let hooked = opened.as_ref().is_ok_and(|opened| opened.hooked);
    let sandbox_policy = launcher.sandbox_policy();
    // A chat that ended up without the hook keeps no rules file.
    let commit_rules = match launcher.commit_hook {
        Some((_, file)) if hooked => Some(file),
        Some((_, file)) => {
            file.remove();
            None
        }
        None => None,
    };
    started(opened?, &request, lifecycle_phase, sandbox_policy, commit_rules)
}

/// The runtime of a process whose thread is open.
fn started(
    opened: Opened,
    request: &StartRequest<'_>,
    lifecycle_phase: ContextLifecyclePhase,
    sandbox_policy: Option<Value>,
    commit_rules: Option<crate::taste::commit_hook::RulesFile>,
) -> Result<StartedCodex, BridgeError> {
    let Opened { spawned, response, startup_messages, skills_dropped, .. } = opened;
    let Spawned { child, writer, reader, stderr_tail, .. } = spawned;
    let thread_id = response
        .pointer("/result/thread/id")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            BridgeError::Invalid(format!(
                "Codex app-server returned no thread id: {response}"
            ))
        })?
        .to_owned();
    if let Some(on_progress) = request.on_progress {
        on_progress(crate::adapters::StartupPhase::SessionOpen);
    }
    Ok(StartedCodex {
        runtime: CodexRuntime {
            writer,
            child: child.disarm(),
            thread_id,
            cwd: request.cwd.to_owned(),
            current_turn: Arc::new(Mutex::new(None)),
            request_id: AtomicI64::new(10),
            turn_start_id: AtomicI64::new(TURN_START_REQUEST_ID_BASE),
            turn_steer_id: AtomicI64::new(TURN_STEER_REQUEST_ID_BASE),
            sandbox_policy,
            context_inventory: Mutex::new(codex_context_inventory(lifecycle_phase)?),
            service_tier: request.speed.map(str::trim).filter(|value| !value.is_empty()).map(str::to_owned),
            stopped: false,
            stderr_tail,
            commit_rules,
        },
        reader,
        startup_messages,
        skills_dropped,
    })
}

/// A `codex app-server` past its handshake, with no thread in it. Codex marks
/// the chat's folder trusted in the person's `config.toml` when a thread
/// starts there, so the thread waits for the chat.
pub struct WarmCodex {
    ready: Ready,
    /// The rules file its commit hook reads. It stays when this drops: a chat
    /// that starts cold instead reads the same one.
    commit_rules: Option<crate::taste::commit_hook::RulesFile>,
}

/// The process [`start_chat`] would spawn for `request`, up to its thread, and
/// its fingerprint. `None` for a launch that has to check its connectors.
pub fn prewarm_chat(request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<Option<(WarmCodex, LaunchFingerprint)>, BridgeError> {
    if request.read_only_sandbox.is_some() || tools.is_some_and(|tools| tools.connectors_off) {
        return Ok(None);
    }
    let launcher = Launcher::new(request)?;
    // Before the process reads them.
    let settings = settings_stamp(&request);
    let ready = open_process(
        &mut |tools, hooked| launcher.spawn(tools, hooked),
        tools,
        request.cwd,
        None,
        CONFIG_READ_WAIT,
        launcher.hook(),
        &HOOKS_UNSUPPORTED,
    )?;
    let fingerprint = launcher.fingerprint(tools, ready.hooked, &settings)?;
    let commit_rules = launcher.commit_hook.filter(|_| ready.hooked).map(|(_, file)| file);
    Ok(Some((WarmCodex { ready, commit_rules }, fingerprint)))
}

/// The fingerprint of the launch [`start_chat`] would make. Spawns nothing.
pub fn chat_fingerprint(request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<Option<LaunchFingerprint>, BridgeError> {
    if request.read_only_sandbox.is_some() || tools.is_some_and(|tools| tools.connectors_off) {
        return Ok(None);
    }
    let launcher = Launcher::new(request)?;
    let hooked = launcher.hook().is_some() && !HOOKS_UNSUPPORTED.load(Ordering::Relaxed);
    launcher.fingerprint(tools, hooked, &settings_stamp(&request)).map(Some)
}

/// The settings and the login Codex reads as it starts: its home's (the
/// account's own, when the chat has one) and the project's.
fn settings_stamp(request: &StartRequest<'_>) -> String {
    let home = request
        .account
        .and_then(|account| account.value("CODEX_HOME"))
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")));
    let mut files: Vec<PathBuf> = home.iter().flat_map(|home| ["config.toml", "hooks.json", "auth.json"].map(|name| home.join(name))).collect();
    for folder in crate::adapters::project_folders(std::path::Path::new(request.cwd)) {
        files.extend(["config.toml", "hooks.json"].map(|name| folder.join(".codex").join(name)));
    }
    crate::adapters::files_stamp(&files)
}

impl UnopenedChat for WarmCodex {
    fn process_id(&self) -> u32 {
        self.ready.spawned.child.child.as_ref().map_or(0, Child::id)
    }

    fn exited(&mut self) -> bool {
        !matches!(self.ready.spawned.child.child_mut().try_wait(), Ok(None))
    }

    fn open(self: Box<Self>, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        let Self { ready, commit_rules } = *self;
        let opened = ready.open(&thread_request("thread/start", new_thread_params(&request)))?;
        if commit_rules.is_none() {
            crate::taste::commit_hook::discard_prepared(request.session_id);
        }
        started(opened, &request, ContextLifecyclePhase::Start, None, commit_rules).map(StartedAdapter::from)
    }
}

impl From<StartedCodex> for StartedAdapter {
    fn from(started: StartedCodex) -> Self {
        Self {
            runtime: Box::new(started.runtime),
            reader: Box::new(started.reader),
            startup_messages: started.startup_messages,
            skills_dropped: started.skills_dropped,
        }
    }
}

/// The longest wait of a launch for the `config/read` reply of its process.
const CONFIG_READ_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// `initialize`, `initialized` and the credential check of one process. The
/// result is the unrelated frames that came first.
fn handshake(spawned: &mut Spawned, on_progress: Option<crate::adapters::StartupProgress<'_>>) -> Result<Vec<Value>, BridgeError> {
    let mut messages =
        initialize(spawned.child.child_mut(), &spawned.writer, &mut spawned.reader, &spawned.stderr_tail, on_progress)?;
    crate::process_ledger::log_spawn_to_ready("codex", "initialize_response", spawned.spawned_at);
    write_value(&spawned.writer, &json!({"method":"initialized"}))?;
    messages.append(&mut verify_credential_policy(
        &spawned.writer,
        &mut spawned.reader,
        crate::credential_policy::active().credential_policy,
    )?);
    Ok(messages)
}

/// The id of the `config/read` request of the skills check.
const CONFIG_READ_ID: i64 = 4;

/// [`open_process`] and `thread_request` (id 2) in it.
#[allow(clippy::too_many_arguments)]
fn open_thread(
    mut spawn: impl FnMut(Option<&ToolLaunch>, bool) -> Result<Spawned, BridgeError>,
    tools: Option<&ToolLaunch>,
    cwd: &str,
    thread_request: &Value,
    on_progress: Option<crate::adapters::StartupProgress<'_>>,
    wait: std::time::Duration,
    commit_hook: Option<&crate::taste::commit_hook::CodexHook>,
    unsupported: &AtomicBool,
) -> Result<Opened, BridgeError> {
    if tools.is_some_and(|tools| tools.connectors_off) {
        return open_connectors_off(|tools| spawn(tools, false), cwd, thread_request, on_progress, wait);
    }
    open_process(&mut spawn, tools, cwd, on_progress, wait, commit_hook, unsupported)?.open(thread_request)
}

/// Spawn the app-server with `tools` and run its handshake. A `skills.config`
/// value replaces a `skills` key of the user, so a launch with a skills part
/// first reads the config of its own process. When the reply does not show
/// that no such key exists, the process stops before a thread starts, and one
/// more process starts with no skills part. The result reports the drop.
///
/// `spawn` takes whether the process gets Bridge's commit hook. Any trouble
/// with the hook leaves the chat on a fresh process without any of it, never
/// without a chat; a Codex that cannot take it at all sets `unsupported`, so
/// later launches start without it at once.
fn open_process(
    spawn: &mut dyn FnMut(Option<&ToolLaunch>, bool) -> Result<Spawned, BridgeError>,
    tools: Option<&ToolLaunch>,
    cwd: &str,
    on_progress: Option<crate::adapters::StartupProgress<'_>>,
    wait: std::time::Duration,
    commit_hook: Option<&crate::taste::commit_hook::CodexHook>,
    unsupported: &AtomicBool,
) -> Result<Ready, BridgeError> {
    let commit_hook = commit_hook.filter(|_| !unsupported.load(Ordering::Relaxed));
    let mut hooked = commit_hook.is_some();
    let started = spawn(tools, hooked).and_then(|mut spawned| Ok((handshake(&mut spawned, on_progress)?, spawned)));
    let (mut startup_messages, mut spawned) = match started {
        Ok(started) => started,
        // A Codex that refuses the hook's `-c` values fails here. Only a
        // launch that then works without them says so for the next ones.
        Err(error) if hooked => {
            eprintln!("[bridge] Codex did not start with the commit hook for team rules, starting it without: {error}");
            hooked = false;
            let mut spawned = spawn(tools, false)?;
            let messages = handshake(&mut spawned, on_progress)?;
            unsupported.store(true, Ordering::Relaxed);
            (messages, spawned)
        }
        Err(error) => return Err(error),
    };
    // Before the thread: Codex reads hook trust when a thread starts, so trust
    // written later waits for the next launch.
    if let Some(hook) = commit_hook.filter(|_| hooked) {
        match trust_commit_hook(spawned, hook, cwd, wait) {
            Ok((trusted, mut frames)) => {
                spawned = trusted;
                startup_messages.append(&mut frames);
            }
            Err(failure) => {
                eprintln!("[bridge] Codex commit hook for team rules is off for this chat: {}", failure.reason);
                if failure.unsupported {
                    unsupported.store(true, Ordering::Relaxed);
                }
                hooked = false;
                spawned = spawn(tools, false)?;
                startup_messages = handshake(&mut spawned, on_progress)?;
            }
        }
    }
    let mut skills_dropped = false;
    if tools.is_some_and(ToolLaunch::has_codex_skills) {
        match checked_config(spawned, cwd, wait) {
            Some((checked, mut frames)) => {
                spawned = checked;
                startup_messages.append(&mut frames);
            }
            None => {
                let without = tools.map(ToolLaunch::without_codex_skills);
                spawned = spawn(without.as_ref(), hooked)?;
                startup_messages = handshake(&mut spawned, on_progress)?;
                skills_dropped = true;
            }
        }
    }
    Ok(Ready { spawned, startup_messages, skills_dropped, hooked })
}

/// The id of the `mcpServerStatus/list` request of a connectors-off launch.
const STATUS_ID: i64 = 6;
/// The longest wait for that list: servers that are off report at once.
const STATUS_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// The ids of the `hooks/list` and `config/value/write` requests of a launch
/// with Bridge's commit hook.
const HOOKS_LIST_ID: i64 = 7;
const TRUST_WRITE_ID: i64 = 8;

/// Set once a Codex could not take the hook or answer for it (an older
/// Codex), so later launches start without it instead of starting Codex
/// twice each time.
static HOOKS_UNSUPPORTED: AtomicBool = AtomicBool::new(false);

/// Why the hook is off for one launch.
struct TrustFailure {
    reason: String,
    /// This Codex cannot list or trust hooks at all, not only this time.
    unsupported: bool,
}

/// Make Codex trust Bridge's commit hook: `hooks/list`, and when the hook is
/// not trusted yet, one `config/value/write` of its hash into the person's
/// Codex config. The only change Bridge makes there, said in
/// `docs/team-rules.md`.
fn trust_commit_hook(
    spawned: Spawned,
    hook: &crate::taste::commit_hook::CodexHook,
    cwd: &str,
    wait: std::time::Duration,
) -> Result<(Spawned, Vec<Value>), TrustFailure> {
    let unsupported = |reason: String| TrustFailure { reason, unsupported: true };
    let list = json!({"method": "hooks/list", "id": HOOKS_LIST_ID, "params": {"cwds": [cwd]}});
    let (spawned, listed, mut frames) = request_within(spawned, &list, HOOKS_LIST_ID, wait).map_err(unsupported)?;
    // A list without one clear entry of Bridge's is about this launch only.
    let Some(params) = hook
        .trust_params(listed.get("result").unwrap_or(&Value::Null))
        .map_err(|reason| TrustFailure { reason, unsupported: false })?
    else {
        return Ok((spawned, frames));
    };
    let write = json!({"method": "config/value/write", "id": TRUST_WRITE_ID, "params": params});
    let (spawned, _, mut more) = request_within(spawned, &write, TRUST_WRITE_ID, wait).map_err(unsupported)?;
    frames.append(&mut more);
    Ok((spawned, frames))
}

fn config_read_request(cwd: &str) -> Value {
    json!({"method": "config/read", "id": CONFIG_READ_ID, "params": {"cwd": cwd, "includeLayers": true}})
}

/// Launch a workflow step with every connector off (see [`connectors_off`]).
/// A first process reports the config of `cwd`; it stops before any thread.
/// The second launches with every server, plugin and app off, and must show
/// that in its own config before its thread starts, and report no MCP tool
/// once it has. Any doubt refuses the launch with the reason.
fn open_connectors_off(
    mut spawn: impl FnMut(Option<&ToolLaunch>) -> Result<Spawned, BridgeError>,
    cwd: &str,
    thread_request: &Value,
    on_progress: Option<crate::adapters::StartupProgress<'_>>,
    wait: std::time::Duration,
) -> Result<Opened, BridgeError> {
    let refuse = |reason: String| {
        BridgeError::Invalid(format!("Bridge could not turn off Codex's connectors for this workflow step: {reason}"))
    };
    let mut first = spawn(None)?;
    handshake(&mut first, on_progress)?;
    let (first, read, _) = request_within(first, &config_read_request(cwd), CONFIG_READ_ID, wait).map_err(refuse)?;
    drop(first);
    let inventory = connectors_off::inventory(read.get("result").unwrap_or(&Value::Null)).map_err(refuse)?;
    let launch = ToolLaunch { servers_off: inventory.servers, ..ToolLaunch::connectors_off("codex") };

    let mut spawned = spawn(Some(&launch))?;
    let mut startup_messages = handshake(&mut spawned, on_progress)?;
    let (mut spawned, read, mut frames) =
        request_within(spawned, &config_read_request(cwd), CONFIG_READ_ID, wait).map_err(refuse)?;
    startup_messages.append(&mut frames);
    connectors_off::isolation_holds(read.get("result").unwrap_or(&Value::Null)).map_err(refuse)?;

    write_value(&spawned.writer, thread_request)?;
    let (response, mut later_messages) = wait_for_response(&mut spawned.reader, 2)?;
    startup_messages.append(&mut later_messages);
    let thread_id = response
        .pointer("/result/thread/id")
        .and_then(Value::as_str)
        .ok_or_else(|| BridgeError::Invalid(format!("Codex app-server returned no thread id: {response}")))?
        .to_owned();
    let status_request = json!({
        "method": "mcpServerStatus/list",
        "id": STATUS_ID,
        "params": {"threadId": thread_id, "detail": "toolsAndAuthOnly"},
    });
    let (spawned, status, mut frames) = request_within(spawned, &status_request, STATUS_ID, wait.max(STATUS_WAIT)).map_err(refuse)?;
    startup_messages.append(&mut frames);
    let reachable = connectors_off::reachable_tools(status.get("result").unwrap_or(&Value::Null)).map_err(refuse)?;
    if !reachable.is_empty() {
        return Err(refuse(format!("{} still offer tools", reachable.join(", "))));
    }
    Ok(Opened { spawned, response, startup_messages, skills_dropped: false, hooked: false })
}

/// Everywhere's Codex lookup, which the person allowed at their own risk (see
/// [`lookup`]): only the switched-on servers, Codex's own tools off, a
/// read-only, ephemeral thread, each checked before it is returned. `wait`
/// bounds the whole launch. Any doubt refuses with the reason.
pub fn start_lookup(request: StartRequest<'_>, scope: &[String], wait: std::time::Duration) -> Result<StartedCodex, BridgeError> {
    let StartRequest { cwd, model, instructions, account, on_progress, .. } = request;
    let deadline = std::time::Instant::now() + wait;
    let left = || deadline.saturating_duration_since(std::time::Instant::now());
    let refuse = |reason: String| {
        BridgeError::Invalid(format!("Bridge could not limit Codex to the connectors switched on for this lookup: {reason}"))
    };
    if scope.is_empty() {
        return Err(refuse("no connector is switched on".into()));
    }
    let binary = resolve_runtime().ok_or_else(|| BridgeError::Invalid(NOT_INSTALLED.into()))?;
    ensure_supported_version(&binary)?;
    let spawn = |values: &[String]| -> Result<Spawned, BridgeError> {
        let mut command = crate::worker_sandbox::command(&binary, None)?;
        binary::hydrate_command_path(&mut command);
        for value in values {
            command.args(["-c", value]);
        }
        command
            .args(["app-server", "--listen", "stdio://"])
            .current_dir(std::path::Path::new(cwd))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::provider_accounts::apply_account(&mut command, account);
        crate::credential_broker::apply_proxy_pass(&mut command);
        crate::adapters::configure_process_group(&mut command);
        if let Some(on_progress) = on_progress {
            on_progress(crate::adapters::StartupPhase::Spawning);
        }
        let spawned_at = std::time::Instant::now();
        Spawned::new(command.spawn()?, spawned_at)
    };
    // The first process only reports the config of the lookup folder, which
    // names every server to turn off.
    let mut first = spawn(&[])?;
    handshake(&mut first, on_progress)?;
    let (first, read, _) = request_within(first, &config_read_request(cwd), CONFIG_READ_ID, left()).map_err(refuse)?;
    drop(first);
    let inventory = connectors_off::inventory(read.get("result").unwrap_or(&Value::Null)).map_err(refuse)?;

    let mut spawned = spawn(&lookup::overrides(&inventory.servers, scope))?;
    let mut startup_messages = handshake(&mut spawned, on_progress)?;
    let (spawned, read, mut frames) =
        request_within(spawned, &config_read_request(cwd), CONFIG_READ_ID, left()).map_err(refuse)?;
    startup_messages.append(&mut frames);
    lookup::scope_holds(read.get("result").unwrap_or(&Value::Null), scope).map_err(refuse)?;

    let thread_request =
        json!({"method": "thread/start", "id": 2, "params": lookup::thread_params(cwd, model, instructions.unwrap_or_default())});
    let (spawned, response, mut frames) = request_within(spawned, &thread_request, 2, left()).map_err(refuse)?;
    startup_messages.append(&mut frames);
    let thread_id = response
        .pointer("/result/thread/id")
        .and_then(Value::as_str)
        .ok_or_else(|| refuse(format!("Codex returned no thread id: {response}")))?
        .to_owned();
    let status_request = json!({
        "method": "mcpServerStatus/list",
        "id": STATUS_ID,
        "params": {"threadId": thread_id, "detail": "toolsAndAuthOnly"},
    });
    let (spawned, status, mut frames) = request_within(spawned, &status_request, STATUS_ID, left()).map_err(refuse)?;
    startup_messages.append(&mut frames);
    let outside = lookup::outside_scope(status.get("result").unwrap_or(&Value::Null), scope).map_err(refuse)?;
    if !outside.is_empty() {
        return Err(refuse(format!("{} still offer tools", outside.join(", "))));
    }
    if let Some(on_progress) = on_progress {
        on_progress(crate::adapters::StartupPhase::SessionOpen);
    }
    let Spawned { child, writer, reader, stderr_tail, .. } = spawned;
    Ok(StartedCodex {
        runtime: CodexRuntime {
            writer,
            child: child.disarm(),
            thread_id,
            cwd: cwd.to_owned(),
            current_turn: Arc::new(Mutex::new(None)),
            request_id: AtomicI64::new(10),
            turn_start_id: AtomicI64::new(TURN_START_REQUEST_ID_BASE),
            turn_steer_id: AtomicI64::new(TURN_STEER_REQUEST_ID_BASE),
            sandbox_policy: None,
            context_inventory: Mutex::new(codex_context_inventory(ContextLifecyclePhase::Start)?),
            service_tier: None,
            stopped: false,
            stderr_tail,
            commit_rules: None,
        },
        reader,
        startup_messages,
        skills_dropped: false,
    })
}

/// Send one request and wait at most `wait` for its reply. The process comes
/// back with the reply and the frames before it. An error reply, a reply
/// Bridge cannot read and no reply in time are errors; then the process
/// drops, and its guard stops and reaps it.
fn request_within(
    spawned: Spawned,
    request: &Value,
    id: i64,
    wait: std::time::Duration,
) -> Result<(Spawned, Value, Vec<Value>), String> {
    write_value(&spawned.writer, request).map_err(|error| error.to_string())?;
    let Spawned { child, writer, mut reader, stderr_tail, spawned_at } = spawned;
    // The read runs on its own thread, so the wait has a limit. The thread
    // ends at the end of the output when the guard stops the process.
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("codex-request".into())
        .spawn(move || {
            // A request of the server is not the reply, also with the same id.
            // It stays with the startup frames.
            let mut frames = Vec::new();
            let reply = loop {
                match wait_for_response(&mut reader, id) {
                    Ok((frame, mut before)) => {
                        frames.append(&mut before);
                        if frame.get("method").is_none() {
                            break Ok((frame, frames));
                        }
                        frames.push(frame);
                    }
                    Err(error) => break Err(error),
                }
            };
            // The send fails only when the launch stopped the wait.
            sender.send((reader, reply))
        })
        .map_err(|error| error.to_string())?;
    let (reader, reply) = receiver.recv_timeout(wait).map_err(|_| "Codex did not answer in time".to_owned())?;
    let (response, frames) = reply.map_err(|error| error.to_string())?;
    // A frame with an `error` member is an error reply, also beside a `result`.
    if let Some(error) = response.get("error") {
        return Err(format!("Codex refused the request: {error}"));
    }
    Ok((Spawned { child, writer, reader, stderr_tail, spawned_at }, response, frames))
}

/// Send `config/read` to a process before its thread request. The result is
/// the process and the frames that came before the reply, only when the reply
/// shows no `skills` key of the user. A user key, an error reply, a reply that
/// Bridge cannot read and no reply in `wait` give `None`. Then the process
/// drops, and its guard stops and reaps it.
fn checked_config(spawned: Spawned, cwd: &str, wait: std::time::Duration) -> Option<(Spawned, Vec<Value>)> {
    let request = config_read_request(cwd);
    write_value(&spawned.writer, &request).ok()?;
    let Spawned { child, writer, mut reader, stderr_tail, spawned_at } = spawned;
    // The read runs on its own thread, so the wait has a limit. The thread
    // ends at the end of the output when the guard stops the process.
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("codex-config-read".into())
        .spawn(move || {
            // A request of the server is not the reply, also with the same id.
            // It stays with the startup frames.
            let mut frames = Vec::new();
            let reply = loop {
                match wait_for_response(&mut reader, CONFIG_READ_ID) {
                    Ok((frame, mut before)) => {
                        frames.append(&mut before);
                        if frame.get("method").is_none() {
                            break Ok((frame, frames));
                        }
                        frames.push(frame);
                    }
                    Err(error) => break Err(error),
                }
            };
            // The send fails only when the launch stopped the wait.
            sender.send((reader, reply))
        })
        .ok()?;
    let (reader, reply) = receiver.recv_timeout(wait).ok()?;
    let (response, frames) = reply.ok()?;
    // A frame with an `error` member is an error reply, also beside a `result`.
    let no_user_key = response.get("error").is_none()
        && response.get("result").and_then(crate::apps::codex::user_skills_key) == Some(false);
    no_user_key.then(|| (Spawned { child, writer, reader, stderr_tail, spawned_at }, frames))
}

/// The `codex app-server` command before its pipes and environment. Root
/// `-c` values come ahead of the subcommand: Bridge's own values first, then
/// the tool choice of the chat. The choice only turns things off and never
/// names the Bridge server, so it cannot replace a Bridge value.
fn app_server_command(
    program: &std::path::Path,
    cwd: &str,
    outer_sandbox: Option<&crate::worker_sandbox::ReadOnlySandbox>,
    bridge_server: Option<&crate::mcp_apps::ServerLaunch>,
    tools: Option<&ToolLaunch>,
    hook_overrides: &[String],
) -> Result<Command, BridgeError> {
    let mut command = crate::worker_sandbox::command(program, outer_sandbox)?;
    binary::hydrate_command_path(&mut command);
    let selection = tools.map(crate::tool_selection::codex_overrides).unwrap_or_default();
    for value in chat_config_overrides(bridge_server).iter().chain(&selection).chain(hook_overrides) {
        command.args(["-c", value]);
    }
    command.args(["app-server", "--listen", "stdio://"]).current_dir(std::path::Path::new(cwd));
    Ok(command)
}

fn prepare_isolated_codex_home(
    sandbox: &crate::worker_sandbox::ReadOnlySandbox,
) -> Result<PathBuf, BridgeError> {
    let isolated_root = sandbox.output_dir().join(".codex");
    std::fs::create_dir_all(&isolated_root)?;
    let Some(home) = std::env::var_os("HOME") else {
        return Ok(isolated_root);
    };
    crate::capability_projection::project_read_only_capabilities(
        crate::capability_projection::CapabilityHarness::Codex,
        &PathBuf::from(home),
        sandbox.output_dir(),
    )?;
    Ok(isolated_root)
}

/// Codex's bundled `visualize` plugin draws by writing an HTML file and
/// emitting a directive only Codex Desktop renders; in Bridge it shows as
/// stray text. With Bridge's own server attached, a chat should not have two
/// tools competing for one decision.
const CODEX_BUNDLED_VISUALIZE_OFF: &str = "plugins.visualize@openai-bundled.enabled=false";

/// `-c` values for a session: none for a worker, Bridge's `bridge` server
/// (and the bundled plugin it supersedes switched off) for a chat that has it.
fn chat_config_overrides(bridge_server: Option<&crate::mcp_apps::ServerLaunch>) -> Vec<String> {
    let Some(launch) = bridge_server else {
        return Vec::new();
    };
    let mut overrides = launch.codex_overrides();
    overrides.push(CODEX_BUNDLED_VISUALIZE_OFF.to_owned());
    overrides
}

fn sandbox_settings(write_mode: Option<WriteMode>) -> (&'static str, &'static str) {
    match write_mode {
        None => ("never", "danger-full-access"),
        Some(WriteMode::ReadOnly) => ("on-request", "workspace-write"),
        Some(WriteMode::Shared | WriteMode::Isolated) => ("on-request", "workspace-write"),
        Some(WriteMode::Full) => ("never", "danger-full-access"),
    }
}

/// An incognito chat's thread is ephemeral: Codex writes no rollout for it,
/// so nothing of it is left under `~/.codex/sessions`. Bridge never resumes
/// one natively; a restart restores it from Bridge's own copy.
fn keep_no_rollout(params: &mut Value, incognito: bool) {
    if incognito {
        params["ephemeral"] = json!(true);
    }
}

fn thread_start_params(
    cwd: &str,
    model: Option<&str>,
    effort: Option<&str>,
    instructions: Option<&str>,
    write_mode: Option<WriteMode>,
) -> Value {
    let (approval_policy, sandbox) = sandbox_settings(write_mode);
    let mut params = json!({"cwd":cwd,"approvalPolicy":approval_policy,"sandbox":sandbox,"ephemeral":false,"serviceName":"Bridge"});
    if let Some(model) = model.map(str::trim).filter(|value| !value.is_empty()) {
        params["model"] = json!(model);
    }
    if let Some(effort) = effort.map(str::trim).filter(|value| !value.is_empty()) {
        // Reasoning-effort override. Field names accepted by current Codex
        // app-server builds; unknown fields are ignored safely on older ones,
        // and the worker briefing also states the effort so behavior follows.
        // The generated schema for codex-cli 0.153.4 has no top-level `effort`
        // on either ThreadStartParams or ThreadResumeParams, but both accept
        // a permissive `config` map — and `model_reasoning_effort` is the
        // Codex config key for it — so carry it there too. Start and resume
        // agree on this shape; the top-level fields stay for any build that
        // did read them.
        params["effort"] = json!(effort);
        params["model_reasoning_effort"] = json!(effort);
        params["config"] = json!({ "model_reasoning_effort": effort });
    }
    if let Some(instructions) = instructions
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        // `developerInstructions` is the only channel the app-server reads.
        // ThreadStartParams declares no `instructions` field (codex-cli 0.159.3),
        // and a thread started with only that field never saw its text.
        params["developerInstructions"] = json!(instructions);
    }
    params
}

fn thread_resume_params(
    thread_id: &str,
    cwd: &str,
    model: Option<&str>,
    effort: Option<&str>,
    instructions: Option<&str>,
    write_mode: Option<WriteMode>,
) -> Value {
    let (approval_policy, sandbox) = sandbox_settings(write_mode);
    let mut params = json!({
        "threadId": thread_id,
        "cwd": cwd,
        "approvalPolicy": approval_policy,
        "sandbox": sandbox,
    });
    if let Some(model) = model.map(str::trim).filter(|value| !value.is_empty()) {
        params["model"] = json!(model);
    }
    if let Some(effort) = effort.map(str::trim).filter(|value| !value.is_empty()) {
        // Resume previously sent no effort at all, so a switch that changed
        // model *and* effort resumed at the thread's previous effort. The
        // app-server schema has no top-level `effort` on ThreadResumeParams,
        // but it accepts a permissive `config` map, and
        // `model_reasoning_effort` is the Codex config key for it.
        params["config"] = json!({ "model_reasoning_effort": effort });
    }
    if let Some(instructions) = instructions
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        params["developerInstructions"] = json!(instructions);
    }
    params
}

/// Fork params mirror resume's, with one different verb: `thread/fork` loads
/// the source thread from disk and continues into a NEW thread, so the aside
/// reads the source's full history while every write lands on the fork. The
/// aside's own compiled instructions ride along as developer instructions.
fn thread_fork_params(
    thread_id: &str,
    cwd: &str,
    model: Option<&str>,
    instructions: Option<&str>,
    write_mode: Option<WriteMode>,
) -> Value {
    let mut params = thread_resume_params(thread_id, cwd, model, None, instructions, write_mode);
    params["threadSource"] = json!("bridge_side_chat");
    params
}

pub fn supports_native_resume() -> bool {
    static SUPPORTS: OnceLock<bool> = OnceLock::new();
    *SUPPORTS.get_or_init(|| schema_declares(schema_supports_resume))
}

/// Whether this Codex build exposes `thread/fork` — the native side-chat verb:
/// fork the source thread into a new one, read its full history, and never
/// write to the source. Discovered from the app-server schema the same way
/// native resume is, and cached for the process lifetime.
pub fn supports_native_fork() -> bool {
    static SUPPORTS: OnceLock<bool> = OnceLock::new();
    *SUPPORTS.get_or_init(|| schema_declares(schema_supports_fork))
}

/// Whether the installed Codex's app-server schema declares a capability.
///
/// One probe, shared: generating the schema costs a process launch, and three
/// near-copies of this walk is how the next capability ends up reading a
/// different file than the others. Each caller supplies only the predicate,
/// and caches its own answer for the process lifetime.
fn schema_declares(predicate: fn(&str) -> bool) -> bool {
    let Some(binary) = resolve_runtime() else {
        return false;
    };
    let output_dir = std::env::temp_dir().join(format!("bridge-codex-schema-{}", Uuid::new_v4()));
    let generated = Command::new(binary)
        .args([
            "app-server",
            "generate-json-schema",
            "--experimental",
            "--out",
        ])
        .arg(&output_dir)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    let supported = generated
        && std::fs::read_to_string(output_dir.join("ClientRequest.json"))
            .is_ok_and(|schema| predicate(&schema));
    let _ = std::fs::remove_dir_all(output_dir);
    supported
}

/// Whether this Codex build exposes `thread/compact/start`, its own
/// compaction verb. Under the ownership split in
/// `docs/compaction-and-resume.md` this is what `/compact` reaches on a Codex
/// chat; the params carry a thread id and nothing else, so a focus cannot be
/// forwarded.
pub fn supports_native_compaction() -> bool {
    static SUPPORTS: OnceLock<bool> = OnceLock::new();
    *SUPPORTS.get_or_init(|| schema_declares(schema_supports_compact))
}

/// Whether this Codex build can stop one of a thread's background processes.
pub fn supports_background_terminate() -> bool {
    static SUPPORTS: OnceLock<bool> = OnceLock::new();
    *SUPPORTS.get_or_init(|| schema_declares(schema_supports_background_terminate))
}

fn schema_supports_background_terminate(schema: &str) -> bool {
    schema.contains("thread/backgroundTerminals/terminate")
        && schema.contains("ThreadBackgroundTerminalsTerminateParams")
}

pub(crate) const BACKGROUND_TERMINATE_UNSUPPORTED: &str =
    "This version of Codex cannot stop background processes. Update Codex to stop them from Bridge.";

/// The request id names the task it stops, so the reply (Codex answers on
/// the event stream, not to this call) can be reported against its row.
pub(crate) const BACKGROUND_TERMINATE_REQUEST_PREFIX: &str = "bridge-stop-background:";

fn background_terminate_request(own_thread: &str, task: &crate::adapters::BackgroundTaskTarget) -> Value {
    json!({
        "method": "thread/backgroundTerminals/terminate",
        "id": format!("{BACKGROUND_TERMINATE_REQUEST_PREFIX}{}", task.item_id),
        "params": {
            "threadId": task.thread_id.as_deref().unwrap_or(own_thread),
            "processId": task.provider_id,
        },
    })
}

fn schema_supports_compact(schema: &str) -> bool {
    schema.contains("thread/compact/start") && schema.contains("ThreadCompactStartParams")
}

fn schema_supports_fork(schema: &str) -> bool {
    schema.contains("thread/fork") && schema.contains("ThreadForkParams")
}

fn schema_supports_resume(schema: &str) -> bool {
    schema.contains("thread/resume") && schema.contains("ThreadResumeParams")
}

impl CodexRuntime {
    fn terminate(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        let _ = crate::adapters::terminate_process_group(self.child.id());
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(file) = &self.commit_rules {
            file.remove();
        }
    }
    pub fn start_turn(&self, text: &str, context: TurnContext<'_>) -> Result<(), BridgeError> {
        self.start_turn_with_images(text, context, &[])
    }
    fn start_turn_with_images(&self, text: &str, context: TurnContext<'_>, images: &[bridge_protocol::messages::TurnImage]) -> Result<(), BridgeError> {
        let mut params = turn_start_params(&self.thread_id, text, context, self.sandbox_policy.as_ref());
        apply_turn_service_tier(&mut params, self.service_tier.as_deref());
        append_images(&mut params, images);
        // `additionalContext` is gated behind the experimental API: without the
        // capability Codex answers `-32600` and the turn never starts.
        let id = self.turn_start_id.fetch_add(1, Ordering::Relaxed);
        write_value(&self.writer, &json!({"method":"turn/start","id":id,"params":params}))?;
        crate::context_inventory::record_runtime_inventory(
            &self.context_inventory,
            codex_context_inventory(ContextLifecyclePhase::PerTurn)?,
        );
        Ok(())
    }
    pub fn interrupt(&self) -> Result<(), BridgeError> {
        let turn_id = self
            .current_turn
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| BridgeError::Invalid("No active turn to stop".into()))?;
        self.request(
            "turn/interrupt",
            json!({"threadId":self.thread_id,"turnId":turn_id}),
        )
    }
    pub fn respond(&self, request_id: Value, decision: &str) -> Result<(), BridgeError> {
        write_value(
            &self.writer,
            &json!({"id":request_id,"result":{"decision":decision}}),
        )
    }
    fn request(&self, method: &str, params: Value) -> Result<(), BridgeError> {
        let id = self.request_id.fetch_add(1, Ordering::Relaxed);
        write_value(
            &self.writer,
            &json!({"method":method,"id":id,"params":params}),
        )
    }
}

/// Inline image bytes keep clipboard content independent of local file paths.
fn append_images(params: &mut Value, images: &[bridge_protocol::messages::TurnImage]) {
    params["input"].as_array_mut().expect("turn input array").extend(images.iter().map(|image| {
        json!({"type": "image", "url": format!("data:{};base64,{}", image.media_type, image.base64_data)})
    }));
}

/// The whole of `thread/compact/start`: Codex compacts the thread it is given
/// and takes no focus, no target size, and no summary instruction.
fn compact_start_params(thread_id: &str) -> Value {
    json!({"threadId": thread_id})
}

/// The speed a chat chose that is not standard: a `serviceTiers` id from
/// `model/list` (`priority` is Fast, `ultrafast` when listed).
const STANDARD_SPEED: &str = "standard";

/// A faster tier is set on the thread itself, so a resumed or forked thread
/// keeps it. Standard sends nothing here: the app-server's thread-level field
/// has no documented "standard" value.
fn apply_thread_service_tier(params: &mut Value, speed: Option<&str>) {
    if let Some(tier) = speed.map(str::trim).filter(|value| !value.is_empty() && *value != STANDARD_SPEED) {
        params["serviceTier"] = json!(tier);
    }
}

/// Every turn re-states the chat's speed. A chat switched back to standard
/// asks for it per turn (`serviceTierForTurn: "default"`, as the app-server
/// documents), because its thread may still carry the faster tier.
fn apply_turn_service_tier(params: &mut Value, speed: Option<&str>) {
    match speed.map(str::trim).filter(|value| !value.is_empty()) {
        Some(STANDARD_SPEED) => params["serviceTierForTurn"] = json!("default"),
        Some(tier) => params["serviceTier"] = json!(tier),
        None => {}
    }
}

fn turn_start_params(
    thread_id: &str,
    text: &str,
    context: TurnContext<'_>,
    sandbox_policy: Option<&Value>,
) -> Value {
    // The session frame is a leading `input` item, not `additionalContext`.
    //
    // `TurnStartParams` documents eleven fields as applying "for this turn and
    // subsequent turns"; `additionalContext` is deliberately not one of them —
    // it is "context fragments" scoped to the turn that carries them. A
    // standing contract delivered there once would be gone by the next turn,
    // and the delivery ledger would still believe the thread held it. `input`
    // items are the turn's user message, so they persist in the thread exactly
    // like Claude's content blocks and OpenCode's parts, which is what
    // deliver-once needs.
    let mut input = Vec::new();
    if let Some(frame) = context.session.map(str::trim).filter(|f| !f.is_empty()) {
        input.push(json!({"type":"text","text":frame,"text_elements":[]}));
    }
    input.push(json!({"type":"text","text":text,"text_elements":[]}));
    let mut params = json!({"threadId":thread_id,"input":input});
    // Per-turn credential context keeps its existing home: it is re-sent on
    // every turn whose text carries a registered marker, so a turn-scoped
    // fragment is exactly right for it.
    if let Some(credentials) = context
        .credentials
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        params["additionalContext"] = json!({
            "bridge.credentials": {"kind": "application", "value": credentials}
        });
    }
    if let Some(sandbox_policy) = sandbox_policy {
        params["sandboxPolicy"] = sandbox_policy.clone();
    }
    params
}

fn turn_steer_params(thread_id: &str, turn_id: &str, text: &str, context: TurnContext<'_>, images: &[bridge_protocol::messages::TurnImage]) -> Value {
    // Steer accepts input and application context, but no turn-level overrides.
    let mut params = turn_start_params(thread_id, text, context, None);
    params["expectedTurnId"] = json!(turn_id);
    append_images(&mut params, images);
    params
}

impl AdapterRuntime for CodexRuntime {
    fn process_id(&self) -> u32 {
        self.child.id()
    }
    /// Inventory or a read on this thread's MCP connection, with no model turn.
    /// Written for Bridge's commit hook (`commit-check.mjs`), which Codex runs
    /// in a process of its own. Nothing to do when the hook is off.
    fn set_commit_rules(&self, rules: &[Value]) -> Result<(), BridgeError> {
        match &self.commit_rules {
            Some(file) => file.write(rules),
            None => Ok(()),
        }
    }
    fn app_control(&self, id: &str, request: &Value) -> Result<(), BridgeError> {
        write_value(&self.writer, &crate::apps::codex::request_frame(id, &self.thread_id, &self.cwd, request)?)
    }
    fn provider_session_id(&self) -> &str {
        &self.thread_id
    }
    fn current_turn(&self) -> Arc<Mutex<Option<String>>> {
        self.current_turn.clone()
    }
    fn context_inventory(&self) -> Vec<AdapterContextInventory> {
        self.context_inventory.lock().unwrap().clone()
    }
    fn send_turn(&self, text: &str) -> Result<(), BridgeError> {
        self.start_turn(text, TurnContext::default())
    }
    fn send_turn_with_context(
        &self,
        text: &str,
        context: TurnContext<'_>,
    ) -> Result<(), BridgeError> {
        self.start_turn(text, context)
    }
    fn supports_images(&self) -> bool { true }
    fn supports_active_turn_steering(&self) -> bool { true }
    /// `turn/steer` carries `expectedTurnId`, which only `turn/started` supplies.
    fn steer_requires_acknowledged_turn(&self) -> bool { true }
    fn steer_turn(&self, text: &str, context: TurnContext<'_>, images: &[bridge_protocol::messages::TurnImage]) -> Result<(), BridgeError> {
        let turn_id = self.current_turn.lock().unwrap().clone()
            .ok_or_else(|| BridgeError::Invalid("The turn has finished; send the guidance again to start the next turn".into()))?;
        let id = self.turn_steer_id.fetch_add(1, Ordering::Relaxed);
        write_value(&self.writer, &json!({"method":"turn/steer","id":id,"params":turn_steer_params(&self.thread_id, &turn_id, text, context, images)}))
    }
    fn send_turn_with_images(&self, text: &str, context: TurnContext<'_>, images: &[bridge_protocol::messages::TurnImage]) -> Result<(), BridgeError> {
        self.start_turn_with_images(text, context, images)
    }
    fn interrupt(&self) -> Result<(), BridgeError> {
        CodexRuntime::interrupt(self)
    }
    fn stop_subagent(&self, provider_id: &str, turn_id: Option<&str>) -> Result<(), BridgeError> {
        let turn_id = turn_id.ok_or_else(|| BridgeError::Invalid("Subagent has no live turn to interrupt".into()))?;
        self.request("turn/interrupt", json!({"threadId":provider_id,"turnId":turn_id}))
    }
    fn stop_background_task(&self, task: &crate::adapters::BackgroundTaskTarget) -> Result<(), BridgeError> {
        match self.stop_background_task_request(task) {
            Some(request) => request(),
            None => Err(BridgeError::Invalid(BACKGROUND_TERMINATE_UNSUPPORTED.into())),
        }
    }
    /// `thread/backgroundTerminals/terminate` is experimental: absent from the
    /// stable schema, present under `--experimental`, which the session
    /// runtime initializes with. An older Codex has no such call at all.
    fn stop_background_task_request(&self, task: &crate::adapters::BackgroundTaskTarget) -> Option<crate::adapters::InterruptRequest> {
        if !supports_background_terminate() {
            return None;
        }
        let writer = self.writer.clone();
        let request = background_terminate_request(&self.thread_id, task);
        Some(Box::new(move || write_value(&writer, &request)))
    }
    fn interrupt_request(&self) -> Option<crate::adapters::InterruptRequest> {
        let turn_id = self.current_turn.lock().unwrap().clone()?;
        let writer = self.writer.clone();
        let request = json!({"method":"turn/interrupt","id":self.request_id.fetch_add(1, Ordering::Relaxed),"params":{"threadId":self.thread_id,"turnId":turn_id}});
        Some(Box::new(move || write_value(&writer, &request)))
    }
    /// `thread/compact/start` takes a thread id and nothing else, so Codex
    /// compacts the whole conversation and a focus cannot ride along.
    fn native_compaction(&self) -> crate::adapters::NativeCompaction {
        if supports_native_compaction() {
            crate::adapters::NativeCompaction::WholeConversation
        } else {
            crate::adapters::NativeCompaction::Unsupported
        }
    }
    fn compact_native(&self, _focus: Option<&str>) -> Result<(), BridgeError> {
        self.request("thread/compact/start", compact_start_params(&self.thread_id))
    }
    fn respond(&self, request_id: Value, decision: &str) -> Result<(), BridgeError> {
        CodexRuntime::respond(self, request_id, decision)
    }
    fn answer_question(&self, request_id: Value, result: Value) -> Result<(), BridgeError> {
        write_value(&self.writer, &json!({"id":request_id,"result":result}))
    }
    fn read_usage(&self) -> Result<(), BridgeError> {
        // `account/rateLimits/read` is a read-only account query (no quota cost).
        // Its response lands on the event stream and is normalized to usage.updated.
        // The protocol requires a null params field.
        self.request("account/rateLimits/read", Value::Null)
    }
    fn failure_context(&mut self) -> Option<String> {
        crate::adapters::process_failure_context(&mut self.child, &self.stderr_tail)
    }
    fn stop(&mut self, _reason: ShutdownReason) {
        self.terminate();
    }
}

pub(crate) fn codex_context_inventory(
    lifecycle_phase: ContextLifecyclePhase,
) -> Result<Vec<AdapterContextInventory>, BridgeError> {
    let observations = || {
        vec![
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::ProviderBaseInstructions,
                match lifecycle_phase {
                    ContextLifecyclePhase::Start => "Codex app-server does not expose the provider base instructions combined with thread/start",
                    ContextLifecyclePhase::Resume => "Codex app-server does not expose the provider base instructions retained or recomputed by thread/resume",
                    ContextLifecyclePhase::PerTurn => "Codex app-server does not expose the provider base instructions presented to turn/start",
                },
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::ToolSchemas,
                "Codex app-server does not report provider-owned tool schemas presented to the model",
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::McpDynamicTools,
                "Codex app-server does not report which MCP or dynamic tools are presented to this turn",
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::SkillsPlugins,
                "Codex app-server does not report which skills or plugins contribute model context",
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::AgentDefinitions,
                "Codex app-server does not report provider-owned agent definitions presented to the model",
            ),
        ]
    };
    let mut inventories = Vec::new();
    if lifecycle_phase != ContextLifecyclePhase::PerTurn {
        inventories.push(AdapterContextInventory::new(
            "codex",
            ContextInventoryScope::Catalog,
            lifecycle_phase,
            observations(),
        )?);
    }
    inventories.push(AdapterContextInventory::new(
        "codex",
        ContextInventoryScope::TurnPresented,
        lifecycle_phase,
        observations(),
    )?);
    Ok(inventories)
}

impl Drop for CodexRuntime {
    fn drop(&mut self) {
        self.terminate();
    }
}

/// Prefer a Bridge-managed payload, falling back to whatever the user already
/// has on PATH.
///
/// A user-managed `codex` keeps working exactly as before when no managed
/// payload is installed, and is never claimed or removed by Bridge.
pub fn resolve_runtime() -> Option<std::path::PathBuf> {
    crate::managed_runtime::managed_entrypoint("codex").or_else(unmanaged_runtime)
}

/// The person's own Codex: the one on PATH, else the CLI inside Codex.app.
pub fn unmanaged_runtime() -> Option<std::path::PathBuf> {
    binary::resolve("codex").or_else(bundled_app_runtime)
}

/// Finder launches do not inherit the Codex desktop app's augmented PATH.
/// Resolve its already-installed CLI centrally so account reads and sessions
/// use the same runtime. Explicit managed/PATH installations retain priority.
fn bundled_app_runtime() -> Option<PathBuf> {
    if binary::agent_search::limit("codex").is_some() {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut roots = vec![PathBuf::from("/Applications")];
        if let Some(home) = std::env::var_os("HOME") { roots.push(PathBuf::from(home).join("Applications")); }
        return roots.into_iter().flat_map(|root| [root.join("Codex.app/Contents/Resources/codex"), root.join("ChatGPT.app/Contents/Resources/codex")])
            .find(|path| path.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0));
    }
    #[cfg(not(target_os = "macos"))]
    None
}

pub(crate) const NOT_INSTALLED: &str = "Codex binary is not installed";

/// The sentence for a Codex older than Bridge supports. The frontend's Update
/// Codex action recognises it (`isCodexVersionError`), so the descriptor and
/// the spawn gate both build it here.
pub(crate) fn incompatible_version_message(version: &str) -> String {
    let (major, minor, patch) = MINIMUM_VERSION;
    format!("Codex {version} is incompatible with Bridge. Upgrade to Codex {major}.{minor}.{patch} or newer.")
}

pub(crate) fn unreadable_version_message(executable: &std::path::Path) -> String {
    format!("Bridge found Codex at {} but could not read its version.", executable.display())
}

/// Whether Codex can start, and its version, decided once for the copy
/// [`resolve_runtime`] would launch: the version is the launching copy's, so a
/// managed payload is not described by whatever happens to be on PATH.
/// `binary::version_at` is memoized per executable file, so a repeat call
/// starts no process.
pub fn availability() -> crate::agent_availability::AgentAvailability {
    availability_of(resolve_runtime(), binary::version_at)
}

/// [`availability`] with the runtime and the version probe passed in.
pub(crate) fn availability_of(
    runtime: Option<PathBuf>,
    version_at: impl FnOnce(&std::path::Path) -> Option<String>,
) -> crate::agent_availability::AgentAvailability {
    use crate::agent_availability::AgentAvailability;
    let Some(runtime) = runtime else {
        return AgentAvailability::blocked(NOT_INSTALLED, None);
    };
    let Some(version) = version_at(&runtime) else {
        return AgentAvailability::blocked(unreadable_version_message(&runtime), None);
    };
    if is_supported_version(&version) {
        AgentAvailability::ready(Some(version))
    } else {
        AgentAvailability::blocked(incompatible_version_message(&version), Some(version))
    }
}

fn valid_version_suffix(value: &str) -> bool {
    !value.is_empty()
        && value.split('.').all(|part| {
            !part.is_empty()
                && part
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || character == '-')
        })
}

pub fn is_supported_version(version: &str) -> bool {
    version
        .split_whitespace()
        .find_map(|token| {
            let token = token.strip_prefix('v').unwrap_or(token);
            let (without_build, build) = token
                .split_once('+')
                .map_or((token, None), |(version, build)| (version, Some(build)));
            if build.is_some_and(|suffix| !valid_version_suffix(suffix)) {
                return None;
            }
            let (numeric, prerelease) = match without_build.split_once('-') {
                Some((numeric, suffix)) if valid_version_suffix(suffix) => (numeric, true),
                Some(_) => return None,
                None => (without_build, false),
            };
            let parts = numeric.split('.').collect::<Vec<_>>();
            if parts.len() != 3
                || parts.iter().any(|part| {
                    part.is_empty()
                        || !part
                            .chars()
                            .all(|character| character.is_ascii_digit())
                })
            {
                return None;
            }
            Some((
                (
                    parts[0].parse::<u64>().ok()?,
                    parts[1].parse::<u64>().ok()?,
                    parts[2].parse::<u64>().ok()?,
                ),
                prerelease,
            ))
        })
        .is_some_and(|(version, prerelease)| {
            version > MINIMUM_VERSION || (version == MINIMUM_VERSION && !prerelease)
        })
}

/// The spawn gate: the same decision, and the same sentence, as the descriptor.
fn ensure_supported_version(executable: &std::path::Path) -> Result<(), BridgeError> {
    match availability_of(Some(executable.to_path_buf()), binary::version_at).unavailable_reason {
        Some(reason) => Err(BridgeError::Invalid(reason)),
        None => Ok(()),
    }
}

/// Whether `~/.codex/auth.json` parses with a non-empty token payload —
/// independent of whether the `codex` binary itself resolves.
pub fn auth_state() -> AuthState {
    auth_state_from_environment(
        std::env::var_os("HOME").map(PathBuf::from),
        &crate::capability_projection::CapabilityEnvironment::from_process(),
    )
}

#[cfg(test)]
pub(crate) fn auth_state_from_home(home: Option<PathBuf>) -> AuthState {
    auth_state_from_environment(
        home,
        &crate::capability_projection::CapabilityEnvironment::default(),
    )
}

fn auth_state_from_environment(
    home: Option<PathBuf>,
    environment: &crate::capability_projection::CapabilityEnvironment,
) -> AuthState {
    let Some(home) = home else {
        return AuthState::Unknown;
    };
    let config = crate::capability_projection::user_config_root(
        crate::capability_projection::CapabilityHarness::Codex,
        &home,
        environment,
    );
    // Metadata only: Bridge never opens or parses credential contents.
    let Ok(metadata) = std::fs::metadata(config.join("auth.json")) else {
        return AuthState::SignedOut;
    };
    if metadata.len() > 0 {
        AuthState::SignedIn
    } else {
        AuthState::SignedOut
    }
}

/// Enforce a restrictive credential policy before a thread opens, from what
/// Codex itself reports via `account/read`. The default policy costs no extra
/// round trip. Returns the unrelated frames read while waiting.
fn verify_credential_policy(
    writer: &Arc<Mutex<ChildStdin>>,
    reader: &mut BufReader<ChildStdout>,
    policy: crate::credential_policy::CredentialPolicy,
) -> Result<Vec<Value>, BridgeError> {
    if !policy.restricts() {
        return Ok(Vec::new());
    }
    write_value(
        writer,
        &json!({"method":"account/read","id":3,"params":{"refreshToken":false}}),
    )?;
    let (response, skipped) = wait_for_response(reader, 3)?;
    if response.get("error").is_some() {
        return Err(BridgeError::Adapter(
            "Codex could not report its account, so this deployment's credential policy cannot be \
             verified. Check Codex's sign-in and start the session again."
                .into(),
        ));
    }
    let source = crate::credential_policy::codex_auth_source(
        response.get("result").unwrap_or(&Value::Null),
    );
    crate::credential_policy::admit("Codex", policy, source)?;
    Ok(skipped)
}

/// Send `initialize` and wait for its reply. A config that Codex refuses ends
/// the process before this reply, or before the write, and only stderr names
/// the reason.
fn initialize(
    child: &mut Child,
    writer: &Arc<Mutex<ChildStdin>>,
    reader: &mut BufReader<ChildStdout>,
    stderr_tail: &crate::adapters::StderrTail,
    on_progress: Option<crate::adapters::StartupProgress<'_>>,
) -> Result<Vec<Value>, BridgeError> {
    write_value(
        writer,
        &json!({"method":"initialize","id":1,"params":{"clientInfo":{"name":"bridge","title":"Bridge","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true,"requestAttestation":false}}}),
    )
    .map_err(|error| crate::adapters::with_startup_stderr(error, child, stderr_tail))?;
    if let Some(on_progress) = on_progress {
        on_progress(crate::adapters::StartupPhase::Handshake);
    }
    let (_, messages) =
        wait_for_response(reader, 1).map_err(|error| crate::adapters::with_startup_stderr(error, child, stderr_tail))?;
    Ok(messages)
}

fn write_value(writer: &Arc<Mutex<ChildStdin>>, value: &Value) -> Result<(), BridgeError> {
    let mut writer = lock_writer(writer, "Codex")?;
    serde_json::to_writer(&mut *writer, value)
        .map_err(|e| BridgeError::Invalid(format!("Cannot encode adapter request: {e}")))?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(())
}
fn lock_writer<'a, T>(
    writer: &'a Mutex<T>,
    provider: &str,
) -> Result<MutexGuard<'a, T>, BridgeError> {
    writer.lock().map_err(|_| {
        BridgeError::Adapter(format!(
            "{provider} stdin lock was poisoned; restart the session"
        ))
    })
}
fn wait_for_response(
    reader: &mut BufReader<ChildStdout>,
    id: i64,
) -> Result<(Value, Vec<Value>), BridgeError> {
    let mut skipped = Vec::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Err(BridgeError::Invalid(
                "Codex app-server closed during initialization".into(),
            ));
        }
        let value: Value = serde_json::from_str(line.trim())
            .map_err(|e| BridgeError::Invalid(format!("Invalid Codex app-server frame: {e}")))?;
        if value.get("id").and_then(Value::as_i64) == Some(id) {
            return Ok((value, skipped));
        }
        skipped.push(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat_request(cwd: &str) -> StartRequest<'_> {
        StartRequest {
            session_id: Some("chat"),
            cwd,
            model: Some("gpt-5"),
            effort: Some("high"),
            speed: None,
            instructions: Some("Be brief."),
            write_mode: Some(WriteMode::Isolated),
            read_only_sandbox: None,
            briefing: None,
            interactive: true,
            account: None,
            on_progress: None,
        }
    }

    /// A Codex that logs its arguments and requests, reports one MCP server,
    /// and ends at once on a text-only launch while `refuse` exists.
    fn text_only_launcher<'a>(folder: &std::path::Path, request: StartRequest<'a>) -> Launcher<'a> {
        let binary = folder.join("codex");
        let log = folder.join("log");
        let refuse = folder.join("refuse");
        crate::test_exec::write_executable(
            &binary,
            format!(
                r#"#!/bin/sh
echo "args $*" >> '{log}'
case "$*" in *agents.enabled=false*) [ -e '{refuse}' ] && exit 1;; esac
while IFS= read -r line; do
  echo "$line" >> '{log}'
  case "$line" in
    *'"method":"initialize"'*) echo '{{"id":1,"result":{{}}}}';;
    *config/read*) echo '{{"id":4,"result":{{"config":{{"mcp_servers":{{"github":{{}}}}}}}}}}';;
    *thread/start*) echo '{{"id":2,"result":{{"thread":{{"id":"titles"}}}}}}';;
  esac
done
"#,
                log = log.display(),
                refuse = refuse.display(),
            ),
        )
        .unwrap();
        Launcher {
            request,
            binary,
            composition: isolation_composition(cfg!(target_os = "macos"), false, false),
            bridge_server: None,
            commit_hook: None,
            switches: Vec::new(),
        }
    }

    #[test]
    fn a_chat_knows_it_is_in_bridge() {
        let folder = tempfile::tempdir().unwrap();
        let cwd = folder.path().to_string_lossy().into_owned();
        let command = text_only_launcher(folder.path(), chat_request(&cwd)).command(None, false).unwrap();
        assert!(command.get_envs().any(|(name, value)| name == crate::continue_command::CHAT_ENV && value == Some("1".as_ref())));
    }

    #[test]
    fn a_text_completion_opens_with_the_servers_off_and_its_own_instructions() {
        let folder = tempfile::tempdir().unwrap();
        let cwd = folder.path().to_string_lossy().into_owned();
        let mut launcher = text_only_launcher(folder.path(), chat_request(&cwd));
        let refused = AtomicBool::new(false);
        let opened = open_text_only(&mut launcher, &refused).expect("the thread opens");
        assert_eq!(opened.response["result"]["thread"]["id"], "titles");
        drop(opened);
        assert!(!refused.load(Ordering::Relaxed));
        let log = std::fs::read_to_string(folder.path().join("log")).unwrap();
        let launches: Vec<&str> = log.lines().filter(|line| line.starts_with("args ")).collect();
        assert_eq!(launches.len(), 2, "{log}");
        assert_eq!(launches[0], "args app-server --listen stdio://");
        assert!(launches[1].contains("-c mcp_servers.github.enabled=false"), "{}", launches[1]);
        let thread: Value = log.lines().find(|line| line.contains("thread/start")).map(|line| serde_json::from_str(line).unwrap()).unwrap();
        assert_eq!(thread["params"]["baseInstructions"], "Be brief.");
        assert_eq!(thread["params"]["sandbox"], "read-only");
        assert_eq!(thread["params"]["approvalPolicy"], "never");
        assert!(thread["params"].get("developerInstructions").is_none());
    }

    #[test]
    fn a_codex_that_refuses_the_settings_is_asked_once() {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("refuse"), "").unwrap();
        let cwd = folder.path().to_string_lossy().into_owned();
        let mut launcher = text_only_launcher(folder.path(), chat_request(&cwd));
        let refused = AtomicBool::new(false);
        assert!(open_text_only(&mut launcher, &refused).is_none());
        assert!(refused.load(Ordering::Relaxed));
        assert!(open_text_only(&mut launcher, &refused).is_none());
        let log = std::fs::read_to_string(folder.path().join("log")).unwrap();
        assert_eq!(log.lines().filter(|line| line.starts_with("args ")).count(), 2, "the second try starts nothing: {log}");
    }

    #[test]
    fn a_warm_process_is_the_launch_of_the_same_request_and_of_no_other() {
        let folder = tempfile::tempdir().unwrap();
        let request = chat_request(folder.path().to_str().unwrap());
        let launcher = |request| Launcher {
            request,
            binary: "/bin/codex".into(),
            composition: isolation_composition(true, false, false),
            bridge_server: None,
            commit_hook: None,
            switches: Vec::new(),
        };
        let key = |request| launcher(request).fingerprint(None, false, "stamp").unwrap();
        let warm = key(request);
        assert!(warm.diff(&key(request)).is_empty());
        assert_eq!(warm.diff(&launcher(request).fingerprint(None, false, "other").unwrap()), ["settingsStamp"]);
        assert_eq!(warm.diff(&key(StartRequest { model: Some("gpt-5-mini"), ..request })), ["model"]);
        assert!(!warm.diff(&key(StartRequest { write_mode: Some(WriteMode::Full), ..request })).is_empty());
        assert!(!warm.diff(&key(StartRequest { instructions: None, ..request })).is_empty());
        assert!(!warm.diff(&key(StartRequest { speed: Some("fast"), ..request })).is_empty());
        let work = crate::provider_accounts::AccountLaunch::for_tests("codex", &[("CODEX_HOME", "/work")]);
        assert_eq!(warm.diff(&key(StartRequest { account: Some(&work), ..request })), ["account"]);
        let tools = ToolLaunch { harness: "codex".into(), ..gate_tools(&["review"]) };
        assert_eq!(warm.diff(&launcher(request).fingerprint(Some(&tools), false, "stamp").unwrap()), ["args"]);
    }

    /// The process a draft warms hears the handshake only; `thread/start`,
    /// which makes Codex write to the person's settings, waits for the chat.
    #[cfg(unix)]
    #[test]
    fn a_warm_process_opens_its_thread_when_the_chat_starts() {
        let folder = tempfile::tempdir().unwrap();
        let log = folder.path().join("log");
        let script = r#"while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG"
  case "$line" in
    *'"method":"initialize"'*) printf '%s\n' '{"id":1,"result":{}}' ;;
    *'"method":"thread/start"'*) printf '%s\n' '{"method":"noise"}' '{"id":2,"result":{"thread":{"id":"thread-1"}}}' ;;
  esac
done"#;
        let mut spawn = |_: Option<&ToolLaunch>, _: bool| {
            let mut command = Command::new("sh");
            command.args(["-c", script]).env("LOG", &log).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
            Spawned::new(command.spawn()?, std::time::Instant::now())
        };
        let methods = || -> Vec<String> {
            let sent = std::fs::read_to_string(&log).unwrap();
            sent.lines().map(|line| serde_json::from_str::<Value>(line).unwrap()["method"].as_str().unwrap().to_owned()).collect()
        };
        let cwd = folder.path().to_str().unwrap();
        let ready = open_process(&mut spawn, None, cwd, None, GATE_WAIT, None, &AtomicBool::new(false)).unwrap();
        let mut warm = Box::new(WarmCodex { ready, commit_rules: None });
        assert!(!warm.exited() && warm.process_id() > 0);
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert_eq!(methods(), ["initialize", "initialized"]);

        let mut started = warm.open(chat_request(cwd)).unwrap();
        assert_eq!(methods(), ["initialize", "initialized", "thread/start"]);
        assert_eq!(started.runtime.provider_session_id(), "thread-1");
        assert!(started.startup_messages.contains(&json!({"method": "noise"})));
        started.runtime.stop(ShutdownReason::Completed);
    }

    #[test]
    fn a_read_only_worker_gets_exactly_one_os_sandbox_layer() {
        // macOS cannot apply a second Seatbelt inside Bridge's: the inner
        // sandbox_apply is rejected and the tool never starts. The default
        // composition therefore leaves Codex's own policy as the one boundary.
        let macos = isolation_composition(true, false, false);
        assert!(!macos.outer_bridge_sandbox);
        assert!(macos.nested_provider_sandbox);

        // The opt-in total egress denial can only be expressed by the outer
        // profile, so Codex's own sandbox is turned off instead of nested.
        let macos_hard_deny = isolation_composition(true, true, false);
        assert!(macos_hard_deny.outer_bridge_sandbox);
        assert!(!macos_hard_deny.nested_provider_sandbox);

        // Landlock stacks, so Linux keeps both layers.
        let linux = isolation_composition(false, false, false);
        assert!(linux.outer_bridge_sandbox);
        assert!(linux.nested_provider_sandbox);

        // A replay hides paths, which only the outer profile can.
        let replays = [isolation_composition(true, false, true), isolation_composition(false, false, true)];
        assert!(replays.iter().all(|replay| replay.outer_bridge_sandbox && !replay.nested_provider_sandbox));

        // Whatever the composition, at least one OS boundary remains.
        for composition in [macos, macos_hard_deny, linux, replays[0], replays[1]] {
            assert!(
                composition.outer_bridge_sandbox || composition.nested_provider_sandbox,
                "a read-only worker must never start without an OS boundary"
            );
        }
    }

    #[test]
    fn native_steer_binds_the_existing_turn_without_starting_another() {
        let mut child = Command::new("cat").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let writer = Arc::new(Mutex::new(child.stdin.take().unwrap()));
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let runtime = CodexRuntime {
            writer, child, thread_id: "thread".into(), cwd: "/w".into(),
            current_turn: Arc::new(Mutex::new(Some("running".into()))),
            request_id: AtomicI64::new(10),
            turn_start_id: AtomicI64::new(TURN_START_REQUEST_ID_BASE),
            turn_steer_id: AtomicI64::new(TURN_STEER_REQUEST_ID_BASE),
            sandbox_policy: None, context_inventory: Mutex::new(vec![]),
            stopped: false, stderr_tail: Default::default(), service_tier: None, commit_rules: None,
        };
        assert!(runtime.supports_active_turn_steering());
        let images = [bridge_protocol::messages::TurnImage { media_type: "image/png".into(), base64_data: "cG5n".into() }];
        runtime.steer_turn("focus here", TurnContext { session: Some("session frame"), credentials: Some("capability") }, &images).unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(request["method"], "turn/steer");
        assert_eq!(request["id"], TURN_STEER_REQUEST_ID_BASE);
        assert_eq!(request["params"]["expectedTurnId"], "running");
        assert_eq!(request["params"]["threadId"], "thread");
        assert_eq!(request["params"]["input"][0]["text"], "session frame");
        assert_eq!(request["params"]["input"][1]["text"], "focus here");
        assert_eq!(request["params"]["input"][2]["url"], "data:image/png;base64,cG5n");
        assert_eq!(request["params"]["additionalContext"]["bridge.credentials"]["value"], "capability");
        assert!(request["params"].get("sandboxPolicy").is_none());
        *runtime.current_turn.lock().unwrap() = None;
        assert!(runtime.steer_turn("too late", TurnContext::default(), &[]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_write_of_initialize_carries_the_last_stderr_line() {
        let mut child = Command::new("sh")
            .args(["-c", "echo 'Error: invalid transport in mcp_servers.github' >&2; exit 1"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let tail = crate::adapters::StderrTail::capture(&mut child);
        let writer = Arc::new(Mutex::new(child.stdin.take().unwrap()));
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        // The process is gone before the write, so the write fails. The wait
        // for the tail keeps the check free of the 1 s limit.
        child.wait().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        while !tail.is_closed() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let error = initialize(&mut child, &writer, &mut reader, &tail, None).unwrap_err().to_string();
        assert!(error.contains("exit status: 1"), "{error}");
        assert!(error.contains("invalid transport in mcp_servers.github"), "{error}");
    }

    /// A stand-in app-server: answers `account/read` (id 3) with `reply` after
    /// first emitting an unrelated notification.
    fn fake_app_server(reply: &str) -> (Arc<Mutex<ChildStdin>>, BufReader<ChildStdout>, Child) {
        let script = format!(
            "read request; printf '%s\\n' '{{\"method\":\"noise\"}}'; printf '%s\\n' '{reply}'"
        );
        let mut child = Command::new("sh")
            .args(["-c", &script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let writer = Arc::new(Mutex::new(child.stdin.take().unwrap()));
        let reader = BufReader::new(child.stdout.take().unwrap());
        (writer, reader, child)
    }

    fn verdict(reply: &str, policy: crate::credential_policy::CredentialPolicy) -> Result<usize, BridgeError> {
        let (writer, mut reader, mut child) = fake_app_server(reply);
        let result = verify_credential_policy(&writer, &mut reader, policy).map(|skipped| skipped.len());
        let _ = child.wait();
        result
    }

    #[test]
    fn a_subscription_login_is_refused_under_api_key_only_before_a_thread_opens() {
        use crate::credential_policy::CredentialPolicy;
        let chatgpt = r#"{"id":3,"result":{"account":{"type":"chatgpt","email":"a@b.c","planType":"plus"}}}"#;
        let error = verdict(chatgpt, CredentialPolicy::ApiKeyOnly).unwrap_err();
        assert!(matches!(error, BridgeError::CredentialPolicy(_)), "{error}");
        assert!(error.to_string().contains("a subscription login"));
        // An API key passes and the unrelated frame is carried through.
        let api_key = r#"{"id":3,"result":{"account":{"type":"apiKey"}}}"#;
        assert_eq!(verdict(api_key, CredentialPolicy::ApiKeyOnly).unwrap(), 1);
        // Signed out and a failed read both fail closed.
        let signed_out = r#"{"id":3,"result":{"account":null}}"#;
        assert!(matches!(
            verdict(signed_out, CredentialPolicy::ApiKeyOnly),
            Err(BridgeError::CredentialPolicy(_))
        ));
        let failed = r#"{"id":3,"error":{"code":-1,"message":"boom"}}"#;
        assert!(matches!(
            verdict(failed, CredentialPolicy::ApiKeyOnly),
            Err(BridgeError::Adapter(_))
        ));
    }

    #[test]
    fn the_default_policy_asks_codex_nothing() {
        use crate::credential_policy::CredentialPolicy;
        // A server that never answers would hang a check that was not skipped.
        let mut child = Command::new("sh")
            .args(["-c", "sleep 5"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let writer = Arc::new(Mutex::new(child.stdin.take().unwrap()));
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let skipped =
            verify_credential_policy(&writer, &mut reader, CredentialPolicy::UserManaged).unwrap();
        assert!(skipped.is_empty());
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn image_attachments_keep_native_shapes_and_order() {
        let images = vec![
            bridge_protocol::messages::TurnImage { media_type: "image/png".into(), base64_data: "cG5n".into() },
            bridge_protocol::messages::TurnImage { media_type: "image/jpeg".into(), base64_data: "anBlZw==".into() },
        ];
        let mut payload = turn_start_params("thread", "describe", TurnContext::default(), None);
        append_images(&mut payload, &images);
        assert_eq!(payload["input"][0]["text"], "describe");
        assert_eq!(payload["input"][1], json!({"type":"image", "url":"data:image/png;base64,cG5n"}));
        assert_eq!(payload["input"][2], json!({"type":"image", "url":"data:image/jpeg;base64,anBlZw=="}));
    }

    use crate::context_inventory::{ContextInventoryScope, ContextObservationProvenance};
    #[test]
    fn poisoned_writer_is_a_typed_adapter_error() {
        let writer = Mutex::new(());
        let _ = std::panic::catch_unwind(|| {
            let _guard = writer.lock().unwrap();
            panic!("provider thread failed");
        });
        assert!(matches!(
            lock_writer(&writer, "Codex"),
            Err(BridgeError::Adapter(_))
        ));
    }

    #[test]
    fn an_incognito_thread_is_ephemeral_and_an_ordinary_one_is_not() {
        let mut ordinary = thread_start_params("/tmp/work", None, None, None, None);
        keep_no_rollout(&mut ordinary, false);
        assert_eq!(ordinary["ephemeral"], false);
        let mut incognito = thread_start_params("/tmp/work", None, None, None, None);
        keep_no_rollout(&mut incognito, true);
        assert_eq!(incognito["ephemeral"], true);
    }

    #[test]
    fn codex_context_inventory_covers_start_resume_and_per_turn() {
        let start = thread_start_params("/tmp/work", None, None, Some("bridge"), None);
        assert!(start.get("instructions").is_none());
        assert_eq!(start["developerInstructions"], "bridge");
        let resume = thread_resume_params("thread", "/tmp/work", None, None, Some("bridge"), None);
        assert!(resume.get("instructions").is_none());
        assert_eq!(resume["developerInstructions"], "bridge");

        for phase in [
            ContextLifecyclePhase::Start,
            ContextLifecyclePhase::Resume,
            ContextLifecyclePhase::PerTurn,
        ] {
            let inventories = codex_context_inventory(phase).unwrap();
            assert!(inventories
                .iter()
                .any(|item| item.scope == ContextInventoryScope::TurnPresented));
            assert!(inventories.iter().flat_map(|item| &item.observations).all(
                |observation| matches!(
                    observation.provenance,
                    ContextObservationProvenance::Unavailable { ref reason }
                        if !reason.is_empty()
                )
            ));
        }
    }

    #[test]
    fn worker_sandbox_and_approval_follow_write_mode() {
        for mode in [
            WriteMode::ReadOnly,
            WriteMode::Shared,
            WriteMode::Isolated,
            WriteMode::Full,
        ] {
            let params = thread_start_params("/tmp/work", None, None, None, Some(mode));
            if mode == WriteMode::Full {
                assert_eq!(params["sandbox"], "danger-full-access");
                assert_eq!(params["approvalPolicy"], "never");
            } else {
                assert_eq!(params["sandbox"], "workspace-write");
                assert_eq!(params["approvalPolicy"], "on-request");
            }
        }
        let orchestrator = thread_start_params("/tmp/work", None, None, None, None);
        assert_eq!(orchestrator["sandbox"], "danger-full-access");
        assert_eq!(orchestrator["approvalPolicy"], "never");
    }

    #[test]
    fn codex_version_gate_is_strict_and_matches_the_certified_runtime() {
        assert!(!is_supported_version("codex-cli 0.153.3"));
        assert!(is_supported_version("codex-cli 0.153.4"));
        assert!(is_supported_version("codex-cli 0.153.4+bridge.1"));
        assert!(is_supported_version("codex-cli 0.155.0-alpha.9.2"));
        assert!(is_supported_version("codex-cli 0.200.0"));
        assert!(is_supported_version("codex-cli 1.0.0"));
        assert!(!is_supported_version("build 9"));
        assert!(!is_supported_version("codex-cli 0.153"));
        assert!(!is_supported_version("codex-cli 0.153.3-alpha.9"));
        assert!(!is_supported_version("codex-cli 0.153.4-beta.1"));
        assert!(!is_supported_version("codex-cli 0.155.0-"));
        assert!(!is_supported_version("codex-cli 0.155.0+"));
    }

    #[test]
    fn thread_params_preserve_runtime_configuration() {
        let params = thread_start_params(
            "/tmp/work",
            Some("runtime-model"),
            Some("high"),
            Some("worker rules"),
            Some(WriteMode::ReadOnly),
        );
        assert_eq!(params["model"], "runtime-model");
        assert_eq!(params["effort"], "high");
        assert_eq!(params["model_reasoning_effort"], "high");
        assert_eq!(params["config"]["model_reasoning_effort"], "high");
        assert_eq!(params["developerInstructions"], "worker rules");
    }

    #[test]
    fn thread_resume_carries_effort_as_config_and_omits_it_when_absent() {
        // A switch that changes model *and* effort resumes the stored thread,
        // so the resume must carry the effort — via the permissive `config`
        // map, the only place the 0.153.4 schema accepts it.
        let with_effort = thread_resume_params(
            "thread-existing",
            "/tmp/work",
            Some("runtime-model"),
            Some("high"),
            None,
            None,
        );
        assert_eq!(with_effort["config"]["model_reasoning_effort"], "high");

        let without_effort =
            thread_resume_params("thread-existing", "/tmp/work", None, None, None, None);
        assert!(without_effort.get("config").is_none());

        // Start and resume agree; the top-level fields stay for any build that
        // did read them.
        let start = thread_start_params("/tmp/work", None, Some("high"), None, None);
        assert_eq!(start["config"]["model_reasoning_effort"], "high");
        assert_eq!(start["effort"], "high");
        let start_without = thread_start_params("/tmp/work", None, None, None, None);
        assert!(start_without.get("config").is_none());

        // A fork is an aside, not a model switch — its effort is out of scope
        // and stays untouched.
        let fork = thread_fork_params(
            "thread-existing",
            "/tmp/work",
            Some("runtime-model"),
            None,
            None,
        );
        assert!(fork.get("config").is_none());
    }

    #[test]
    fn codex_receives_the_compiled_stable_prefix_before_variable_context() {
        let compile = |evidence: &str| {
            crate::prompt_compiler::PromptCompiler::new("worker:verification")
                .stable_section("contract", "stable-provider-contract")
                .variable_section("evidence", evidence)
                .compile()
                .unwrap()
        };
        let first = compile("variable-task-evidence-one");
        let second = compile("variable-task-evidence-two");
        assert_eq!(first.metadata.prefix_hash, second.metadata.prefix_hash);
        assert_eq!(first.stable_prefix, second.stable_prefix);
        assert_ne!(first.variable_suffix, second.variable_suffix);
        for prompt in [first, second] {
            let params = thread_start_params(
                "/tmp/work",
                Some("runtime-model"),
                None,
                Some(prompt.instructions()),
                Some(WriteMode::ReadOnly),
            );
            let instructions = params["developerInstructions"].as_str().unwrap();
            assert!(params.get("instructions").is_none());
            assert!(instructions.starts_with("<bridge-stable-prompt"));
            assert!(
                instructions.find("stable-provider-contract").unwrap()
                    < instructions.find("variable-task-evidence").unwrap()
            );
        }
    }

    #[test]
    fn native_resume_capability_is_discovered_from_protocol_schema() {
        assert!(schema_supports_resume(
            r#"{"method":"thread/resume","params":{"$ref":"ThreadResumeParams"}}"#
        ));
        assert!(!schema_supports_resume(
            r#"{"method":"thread/start","params":{"$ref":"ThreadStartParams"}}"#
        ));
    }

    #[test]
    fn compact_start_request_carries_the_thread_id_and_nothing_else() {
        let params = compact_start_params("thread-existing");
        assert_eq!(params["threadId"], "thread-existing");
        assert_eq!(
            params.as_object().unwrap().len(),
            1,
            "a focus, a target size or a summary instruction would be invented: {params}"
        );
    }

    #[test]
    fn native_compaction_capability_is_discovered_from_protocol_schema() {
        // Read off the same generated `ClientRequest.json` the fork and resume
        // probes read, so a Codex without the verb falls back to a Bridge
        // checkpoint rather than writing a request it will not answer.
        assert!(schema_supports_compact(
            r#"{"method":"thread/compact/start","params":{"$ref":"ThreadCompactStartParams"}}"#
        ));
        assert!(!schema_supports_compact(
            r#"{"method":"thread/compacted","params":{"$ref":"ContextCompactedNotification"}}"#
        ));
        // The method name alone is not the capability: a schema that mentions
        // it without the params type is not one Bridge can call.
        assert!(!schema_supports_compact(r#"{"method":"thread/compact/start"}"#));
        assert!(schema_supports_background_terminate(
            r#"{"method":"thread/backgroundTerminals/terminate","params":{"$ref":"ThreadBackgroundTerminalsTerminateParams"}}"#
        ));
        assert!(!schema_supports_background_terminate(r#"{"method":"thread/backgroundTerminals/list"}"#));
    }

    #[test]
    fn resume_request_uses_stored_thread_and_current_enforcement() {
        let params = thread_resume_params(
            "thread-existing",
            "/tmp/work",
            Some("runtime-model"),
            None,
            Some("restored rules"),
            Some(WriteMode::ReadOnly),
        );
        assert_eq!(params["threadId"], "thread-existing");
        assert_eq!(params["sandbox"], "workspace-write");
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["developerInstructions"], "restored rules");
        assert!(params.get("ephemeral").is_none());
    }

    #[test]
    fn turn_request_attaches_bridge_context_without_changing_user_text() {
        let params = turn_start_params(
            "thread-existing",
            "verify [secret:sec_reference]",
            TurnContext {
                session: Some("<bridge-session-context schema=\"1\">frame</bridge-session-context>"),
                credentials: Some("trusted broker capability"),
            },
            None,
        );
        // The session frame leads the turn's own input items, so it is part of
        // the user message and persists in the thread. The user's words follow
        // it, unedited.
        let input = params["input"].as_array().unwrap();
        assert_eq!(input.len(), 2);
        assert_eq!(
            input[0]["text"],
            "<bridge-session-context schema=\"1\">frame</bridge-session-context>"
        );
        assert_eq!(input[0]["type"], "text");
        assert_eq!(input[1]["text"], "verify [secret:sec_reference]");

        // Per-turn credential context keeps its turn-scoped home.
        assert_eq!(
            params["additionalContext"]["bridge.credentials"]["kind"],
            "application"
        );
        assert_eq!(
            params["additionalContext"]["bridge.credentials"]["value"],
            "trusted broker capability"
        );
        assert!(
            params["additionalContext"].get("bridge.session").is_none(),
            "a standing contract must not live in a turn-scoped fragment"
        );
    }

    /// `TurnStartParams` marks eleven fields as applying "for this turn and
    /// subsequent turns". `additionalContext` is not one of them, so anything
    /// the delivery ledger expects the thread to still hold next turn cannot
    /// go there.
    #[test]
    fn a_standing_frame_rides_input_while_per_turn_context_rides_additional_context() {
        let frame_only = turn_start_params(
            "thread",
            "hello",
            TurnContext {
                session: Some("frame"),
                credentials: None,
            },
            None,
        );
        assert_eq!(frame_only["input"].as_array().unwrap().len(), 2);
        assert!(
            frame_only.get("additionalContext").is_none(),
            "no per-turn fragment means no additionalContext at all"
        );

        let credentials_only = turn_start_params(
            "thread",
            "verify",
            TurnContext {
                session: None,
                credentials: Some("trusted broker capability"),
            },
            None,
        );
        let input = credentials_only["input"].as_array().unwrap();
        assert_eq!(input.len(), 1, "no frame means the user text stands alone");
        assert_eq!(input[0]["text"], "verify");
        let additional = credentials_only["additionalContext"].as_object().unwrap();
        assert_eq!(additional.len(), 1);
        assert!(additional.contains_key("bridge.credentials"));
    }

    #[test]
    fn a_blank_context_value_is_absence_not_an_empty_claim() {
        let blank = turn_start_params(
            "thread",
            "verify",
            TurnContext {
                session: Some("   "),
                credentials: Some("  \n "),
            },
            None,
        );
        assert!(blank.get("additionalContext").is_none());
        assert_eq!(blank["input"].as_array().unwrap().len(), 1);

        // A context-free turn is byte-identical to the wire before #528.
        let plain = turn_start_params("thread", "verify", TurnContext::default(), None);
        assert_eq!(
            plain,
            json!({"threadId":"thread","input":[{"type":"text","text":"verify","text_elements":[]}]})
        );
    }

    #[test]
    fn read_only_turn_adds_only_the_assigned_output_root() {
        let policy = json!({
            "type": "workspaceWrite",
            "writableRoots": ["/tmp/bridge-output"],
            "networkAccess": false,
        });
        let params = turn_start_params("thread", "verify", TurnContext::default(), Some(&policy));
        assert_eq!(params["sandboxPolicy"], policy);
        assert_eq!(
            params["sandboxPolicy"]["writableRoots"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    #[ignore = "requires an installed, authenticated Codex binary"]
    fn live_app_server_emits_a_structured_turn() {
        use std::{sync::mpsc, thread, time::Duration};
        let cwd = std::env::current_dir().unwrap();
        let started = start(StartRequest {
            session_id: None,
            cwd: cwd.to_str().unwrap(),
            model: None,
            effort: None,
            speed: None,
            instructions: None,
            write_mode: None,
            read_only_sandbox: None,
            briefing: None,
            interactive: false,
            account: None,
            on_progress: None,
        })
        .unwrap();
        let mut runtime = started.runtime;
        let mut reader = started.reader;
        runtime
            .start_turn(
                "Reply exactly BRIDGE_SMOKE_OK. Do not use tools.",
                TurnContext::default(),
            )
            .unwrap();
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                break;
            }
            if let Ok(value) = serde_json::from_str::<Value>(line.trim()) {
                let completed =
                    value.get("method").and_then(Value::as_str) == Some("turn/completed");
                let _ = sender.send(value);
                if completed {
                    break;
                }
            }
        });
        let mut methods = Vec::new();
        loop {
            let value = receiver
                .recv_timeout(Duration::from_secs(90))
                .expect("Codex turn timed out");
            if let Some(method) = value.get("method").and_then(Value::as_str) {
                methods.push(method.to_owned());
            }
            if value.get("method").and_then(Value::as_str) == Some("turn/completed") {
                break;
            }
        }
        runtime.stop(ShutdownReason::Completed);
        assert!(methods.iter().any(|method| method == "turn/started"));
        assert!(methods
            .iter()
            .any(|method| method == "item/agentMessage/delta" || method == "item/completed"));
        assert!(methods.iter().any(|method| method == "turn/completed"));
    }

    #[test]
    #[ignore = "requires an installed, authenticated Codex binary and persists a provider thread"]
    fn live_codex_thread_survives_process_restart() {
        fn run_turn(started: &mut StartedCodex, prompt: &str) -> String {
            started
                .runtime
                .start_turn(prompt, TurnContext::default())
                .unwrap();
            let mut transcript = String::new();
            loop {
                let mut line = String::new();
                assert_ne!(started.reader.read_line(&mut line).unwrap(), 0);
                transcript.push_str(&line);
                let frame: Value = serde_json::from_str(line.trim()).unwrap();
                if frame.get("method").and_then(Value::as_str) == Some("turn/completed") {
                    return transcript;
                }
            }
        }

        let cwd = std::env::current_dir().unwrap();
        let cwd = cwd.to_str().unwrap();
        let mut started = start(StartRequest {
            session_id: None,
            cwd,
            model: None,
            effort: None,
            speed: None,
            instructions: None,
            write_mode: None,
            read_only_sandbox: None,
            briefing: None,
            interactive: false,
            account: None,
            on_progress: None,
        })
        .unwrap();
        run_turn(&mut started, "Remember this exact token for the next turn: BRIDGE_CODEX_RESUME_8F31. Reply only SAVED.");
        let thread_id = started.runtime.thread_id.clone();
        started.runtime.stop(ShutdownReason::AppShutdown);

        let mut resumed = resume(ResumeRequest {
            session_id: None,
            fork: false,
            cwd,
            model: None,
            effort: None,
            speed: None,
            instructions: None,
            write_mode: None,
            read_only_sandbox: None,
            briefing: None,
            provider_session_id: &thread_id,
            interactive: false,
            account: None,
            on_progress: None,
        })
        .unwrap();
        let transcript = run_turn(
            &mut resumed,
            "What exact token did I ask you to remember? Reply with only the token.",
        );
        resumed.runtime.stop(ShutdownReason::Completed);
        assert!(transcript.contains("BRIDGE_CODEX_RESUME_8F31"));
    }

    #[test]
    fn auth_probe_reports_signed_in_for_any_nonempty_store_without_reading_contents() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join(".codex")).unwrap();
        std::fs::write(home.path().join(".codex/auth.json"), "{not valid json").unwrap();
        assert_eq!(
            auth_state_from_home(Some(home.path().to_path_buf())),
            AuthState::SignedIn
        );
    }

    #[test]
    fn auth_probe_reports_signed_out_when_cli_present_but_store_absent() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(
            auth_state_from_home(Some(home.path().to_path_buf())),
            AuthState::SignedOut
        );
    }

    #[test]
    fn auth_probe_reports_signed_out_when_store_is_empty() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join(".codex")).unwrap();
        std::fs::write(home.path().join(".codex/auth.json"), "").unwrap();
        assert_eq!(
            auth_state_from_home(Some(home.path().to_path_buf())),
            AuthState::SignedOut
        );
    }

    #[test]
    fn auth_probe_reports_unknown_when_home_is_missing() {
        assert_eq!(auth_state_from_home(None), AuthState::Unknown);
    }

    #[test]
    fn auth_probe_respects_codex_home() {
        let home = tempfile::tempdir().unwrap();
        let configured = tempfile::tempdir().unwrap();
        std::fs::write(configured.path().join("auth.json"), "opaque").unwrap();
        let environment = crate::capability_projection::CapabilityEnvironment {
            codex_home: Some(configured.path().to_path_buf()),
            ..Default::default()
        };
        assert_eq!(
            auth_state_from_environment(Some(home.path().to_path_buf()), &environment),
            AuthState::SignedIn
        );
    }

    #[test]
    fn model_list_rows_keep_reasoning_efforts_in_provider_order() {
        let row = json!({
            "id": "gpt-5.6-sol",
            "model": "gpt-5.6-sol",
            "displayName": "GPT-5.6-Sol",
            "hidden": false,
            "isDefault": true,
            "defaultReasoningEffort": "medium",
            "supportedReasoningEfforts": [
                { "reasoningEffort": "low", "description": "Faster" },
                { "reasoningEffort": "medium", "description": "Balanced" },
                { "reasoningEffort": "high", "description": "Deeper" },
                { "reasoningEffort": "xhigh", "description": "Longest" },
                { "reasoningEffort": "max", "description": "Ceiling" },
                { "reasoningEffort": "ultra", "description": "Slowest" }
            ]
        });
        let model = discovered_model_from_row(&row).unwrap();
        assert_eq!(model.id, "gpt-5.6-sol");
        assert_eq!(model.label, "GPT-5.6-Sol");
        assert!(model.is_default);
        assert_eq!(model.supported_effort_levels.unwrap(), ["low", "medium", "high", "xhigh", "max", "ultra"]);
    }

    #[test]
    fn model_list_service_tiers_become_speed_tiers() {
        // Live 0.159 row shape: Fast is the `priority` tier.
        let row = json!({
            "id": "gpt-6.1-sol", "displayName": "GPT-6.1 Sol",
            "serviceTiers": [{ "id": "priority", "name": "Fast", "description": "2x speed, increased usage" }],
            "additionalSpeedTiers": ["fast"]
        });
        let tiers = discovered_model_from_row(&row).unwrap().speed_tiers;
        assert_eq!(tiers.len(), 1);
        assert_eq!((tiers[0].id.as_str(), tiers[0].label.as_str()), ("priority", "Fast"));
        assert_eq!(tiers[0].description.as_deref(), Some("2x speed, increased usage"));
        // Ultrafast named only as an extra speed is still offered.
        let ultra = discovered_model_from_row(&json!({
            "id": "gpt-6-astra", "displayName": "GPT-6 Astra",
            "serviceTiers": [{ "id": "priority", "name": "Fast", "description": "" }],
            "additionalSpeedTiers": ["fast", "ultrafast"]
        })).unwrap().speed_tiers;
        assert_eq!(ultra.iter().map(|tier| tier.id.as_str()).collect::<Vec<_>>(), ["priority", "ultrafast"]);
        assert!(ultra[0].description.is_none());
        // Listed once, not twice.
        let listed = discovered_model_from_row(&json!({
            "id": "gpt-6-astra", "displayName": "GPT-6 Astra",
            "serviceTiers": [{ "id": "ultrafast", "name": "Ultrafast", "description": "Fastest" }],
            "additionalSpeedTiers": ["ultrafast"]
        })).unwrap().speed_tiers;
        assert_eq!(listed.len(), 1);
        assert!(discovered_model_from_row(&json!({"id": "gpt-reserve", "displayName": "Reserve"})).unwrap().speed_tiers.is_empty());
    }

    #[test]
    fn a_chosen_speed_rides_the_thread_and_every_turn() {
        let mut start = thread_start_params("/tmp", Some("gpt-6.1-sol"), None, None, None);
        apply_thread_service_tier(&mut start, Some("priority"));
        assert_eq!(start["serviceTier"], "priority");
        let mut resume = thread_resume_params("thread", "/tmp", None, None, None, None);
        apply_thread_service_tier(&mut resume, Some("standard"));
        assert!(resume.get("serviceTier").is_none(), "standard has no thread-level value");
        apply_thread_service_tier(&mut resume, None);
        assert!(resume.get("serviceTier").is_none());

        let mut fast = turn_start_params("thread", "go", TurnContext::default(), None);
        apply_turn_service_tier(&mut fast, Some("ultrafast"));
        assert_eq!(fast["serviceTier"], "ultrafast");
        let mut standard = turn_start_params("thread", "go", TurnContext::default(), None);
        apply_turn_service_tier(&mut standard, Some("standard"));
        assert_eq!(standard["serviceTierForTurn"], "default");
        assert!(standard.get("serviceTier").is_none());
        let mut untouched = turn_start_params("thread", "go", TurnContext::default(), None);
        apply_turn_service_tier(&mut untouched, None);
        assert!(untouched.get("serviceTier").is_none() && untouched.get("serviceTierForTurn").is_none());
    }

    #[test]
    fn model_list_rows_accept_snake_case_and_bare_effort_strings() {
        let row = json!({
            "model": "gpt-5.3-codex",
            "name": "GPT-5.3 Codex",
            "supported_reasoning_efforts": ["low", { "reasoning_effort": "high" }, ""]
        });
        let model = discovered_model_from_row(&row).unwrap();
        assert_eq!(model.supported_effort_levels.unwrap(), ["low", "high"]);
    }

    #[test]
    fn model_list_rows_distinguish_an_omitted_ladder_from_an_empty_one() {
        let omitted = discovered_model_from_row(&json!({"id": "gpt-5.6-sol", "displayName": "GPT Sol"})).unwrap();
        assert!(omitted.supported_effort_levels.is_none());
        let empty = discovered_model_from_row(&json!({
            "id": "gpt-5.6-sol",
            "displayName": "GPT Sol",
            "supportedReasoningEfforts": []
        })).unwrap();
        assert!(empty.supported_effort_levels.unwrap().is_empty());
        assert!(discovered_model_from_row(&json!({"id": "hidden", "displayName": "Hidden", "hidden": true})).is_none());
    }

    #[test]
    fn codex_chat_sessions_get_mcp_servers_bridge_overrides() {
        let launch = crate::mcp_apps::ServerLaunch {
            command: std::path::PathBuf::from("/Applications/Bridge.app/Contents/MacOS/bridged"),
            args: vec![crate::mcp_apps::HELPER_FLAG.to_owned()],
            env: Vec::new(),
            org: false,
        };
        let overrides = chat_config_overrides(Some(&launch));
        assert_eq!(
            overrides,
            vec![
                r#"mcp_servers.bridge.command="/Applications/Bridge.app/Contents/MacOS/bridged""#.to_owned(),
                r#"mcp_servers.bridge.args=["--bridge-mcp-visualize"]"#.to_owned(),
                "plugins.visualize@openai-bundled.enabled=false".to_owned(),
            ]
        );
    }

    #[test]
    fn codex_workers_do_not_get_the_overrides() {
        assert!(chat_config_overrides(None).is_empty());
        assert!(!crate::mcp_apps::attaches_to(false, Some(WriteMode::Isolated), None, None));
    }

    const FAKE_CODEX: &str = "/opt/fake/bin/codex";

    fn bridge_launch() -> crate::mcp_apps::ServerLaunch {
        crate::mcp_apps::ServerLaunch {
            command: std::path::PathBuf::from("/Applications/Bridge.app/Contents/MacOS/bridged"),
            args: vec![crate::mcp_apps::HELPER_FLAG.to_owned()],
            env: Vec::new(),
            org: false,
        }
    }

    fn fake_command(bridge_server: Option<&crate::mcp_apps::ServerLaunch>, tools: Option<&ToolLaunch>) -> Command {
        app_server_command(std::path::Path::new(FAKE_CODEX), "/w", None, bridge_server, tools, &[]).unwrap()
    }

    /// The arguments of the real `codex app-server` command after the program
    /// path, with or without the watchdog wrapper.
    fn launch_args(bridge_server: Option<&crate::mcp_apps::ServerLaunch>, tools: Option<&ToolLaunch>) -> Vec<String> {
        let command = fake_command(bridge_server, tools);
        let args: Vec<String> = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        let start = if command.get_program() == FAKE_CODEX { 0 } else { args.iter().position(|arg| arg == FAKE_CODEX).unwrap() + 1 };
        args[start..].to_vec()
    }

    /// The `-c` values ahead of the subcommand.
    fn config_values(args: &[String]) -> Vec<String> {
        args.chunks(2).take_while(|pair| pair[0] == "-c").map(|pair| pair[1].clone()).collect()
    }

    #[test]
    fn the_commit_hook_overrides_follow_the_chats_own() {
        let hook = vec!["features.hooks=true".to_owned(), "hooks.PreToolUse=[]".to_owned()];
        let launch = bridge_launch();
        let command = app_server_command(std::path::Path::new(FAKE_CODEX), "/w", None, Some(&launch), None, &hook).unwrap();
        let args: Vec<String> = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        let start = if command.get_program() == FAKE_CODEX { 0 } else { args.iter().position(|arg| arg == FAKE_CODEX).unwrap() + 1 };
        let values = config_values(&args[start..]);
        assert_eq!(values[values.len() - 2..], hook[..], "the hook comes last, after Bridge's server");
        assert!(values.iter().any(|value| value.starts_with("mcp_servers.bridge")));
        assert!(!config_values(&launch_args(Some(&launch), None)).iter().any(|value| value.starts_with("hooks.")), "none without it");
    }

    fn codex_tools(servers_off: &[&str], codex_apps_off: bool, codex_skills_off: &[&str]) -> ToolLaunch {
        let owned = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect();
        ToolLaunch::from_row(&crate::tool_selection::ToolSelectionRow {
            revision: 1,
            harness: "codex".into(),
            account: None,
            servers_off: owned(servers_off),
            codex_apps_off,
            claude_skills: None,
            codex_skills_off: owned(codex_skills_off),
        })
    }

    const SUBCOMMAND: [&str; 3] = ["app-server", "--listen", "stdio://"];

    #[test]
    fn a_chat_without_a_selection_launches_with_the_same_arguments() {
        let today = [
            "-c", r#"mcp_servers.bridge.command="/Applications/Bridge.app/Contents/MacOS/bridged""#,
            "-c", r#"mcp_servers.bridge.args=["--bridge-mcp-visualize"]"#,
            "-c", "plugins.visualize@openai-bundled.enabled=false",
            "app-server", "--listen", "stdio://",
        ];
        assert_eq!(launch_args(Some(&bridge_launch()), None), today);
        assert_eq!(launch_args(None, None), SUBCOMMAND);
        // A stored choice that leaves nothing out, and a choice for another
        // harness, add no value either.
        let nothing_off = codex_tools(&[], false, &[]);
        let claude = ToolLaunch { harness: "claude".into(), ..codex_tools(&["github"], true, &["review"]) };
        for tools in [&nothing_off, &claude] {
            assert_eq!(launch_args(Some(&bridge_launch()), Some(tools)), today);
            assert_eq!(launch_args(None, Some(tools)), SUBCOMMAND);
            let (before, after) = (fake_command(Some(&bridge_launch()), None), fake_command(Some(&bridge_launch()), Some(tools)));
            assert_eq!(before.get_program(), after.get_program());
            assert_eq!(before.get_current_dir(), after.get_current_dir());
            assert_eq!(before.get_envs().collect::<Vec<_>>(), after.get_envs().collect::<Vec<_>>());
        }
    }

    #[test]
    fn the_launch_arguments_turn_off_only_the_selected_servers() {
        let base = config_values(&launch_args(Some(&bridge_launch()), None));
        let args = launch_args(Some(&bridge_launch()), Some(&codex_tools(&["sentry", "github"], false, &[])));
        let values = config_values(&args);
        assert_eq!(values[..base.len()], base[..]);
        assert_eq!(values[base.len()..], ["mcp_servers.github.enabled=false", "mcp_servers.sentry.enabled=false"]);
        assert_eq!(args[values.len() * 2..], SUBCOMMAND);
        // The Bridge server, `codex_apps` and a key outside the safe set never
        // become a server value, even in a launch that skipped the checks.
        let forged = ToolLaunch {
            servers_off: vec!["bridge".into(), "codex_apps".into(), "my.server".into(), "a\"b".into(), "github".into()],
            ..codex_tools(&[], false, &[])
        };
        assert_eq!(config_values(&launch_args(None, Some(&forged))), ["mcp_servers.github.enabled=false"]);
    }

    #[test]
    fn the_launch_arguments_never_turn_a_server_on_or_touch_approvals_or_sandbox() {
        use crate::tool_selection::{parse_codex_off, CodexOff};
        let base = launch_args(Some(&bridge_launch()), None);
        let base_values = config_values(&base);
        let choices = [
            codex_tools(&["github"], false, &[]),
            codex_tools(&[], true, &[]),
            codex_tools(&[], false, &["review"]),
            codex_tools(&["github", "sentry", "linear"], true, &["review", "say \"hi\"", "back\\slash", "tab\tname", "x\",enabled=true}"]),
        ];
        for tools in &choices {
            let args = launch_args(Some(&bridge_launch()), Some(tools));
            let values = config_values(&args);
            assert_eq!(values[..base_values.len()], base_values[..]);
            assert_eq!(args[values.len() * 2..], base[base_values.len() * 2..]);
            for value in &values[base_values.len()..] {
                let key = value.split_once('=').map_or(value.as_str(), |(key, _)| key);
                for prefix in ["approval", "sandbox", "permissions", "mcp_servers.bridge"] {
                    assert!(!key.starts_with(prefix), "{value}");
                }
                match parse_codex_off(value) {
                    Some(CodexOff::Server(key)) => assert!(tools.servers_off.contains(&key) && value.ends_with(".enabled=false"), "{value}"),
                    Some(CodexOff::Apps) => assert!(tools.codex_apps_off && value == "features.apps=false"),
                    Some(CodexOff::Skills(names)) => assert_eq!(names, tools.codex_skills_off, "{value}"),
                    None => panic!("{value} has none of the three forms"),
                }
            }
        }
    }

    #[test]
    fn codex_apps_off_is_one_features_switch() {
        let base = config_values(&launch_args(Some(&bridge_launch()), None));
        let values = config_values(&launch_args(Some(&bridge_launch()), Some(&codex_tools(&[], true, &[]))));
        assert_eq!(values[base.len()..], ["features.apps=false"]);
        // An off entry for `codex_apps` in a forged launch adds no second value.
        let forged = ToolLaunch { servers_off: vec!["codex_apps".into()], ..codex_tools(&[], true, &[]) };
        assert_eq!(config_values(&launch_args(None, Some(&forged))), ["features.apps=false"]);
        // With the apps on, no `features` value appears.
        let apps_on = config_values(&launch_args(None, Some(&codex_tools(&["github"], false, &["review"]))));
        assert!(apps_on.iter().all(|value| !value.starts_with("features.")), "{apps_on:?}");
    }

    /// A stand-in app-server for the launch gate. It writes its pid and each
    /// line that it reads to `$LOG`, and it answers `initialize`, the thread
    /// request and `config/read`. An empty `$CONFIG_REPLY` gives no answer.
    #[cfg(unix)]
    const GATE_SCRIPT: &str = r#"while IFS= read -r line; do
  printf '%s %s\n' "$$" "$line" >> "$LOG"
  case "$line" in
    *'"method":"initialize"'*) printf '%s\n' '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) if [ -n "$CONFIG_REPLY" ]; then printf '%s\n' "$CONFIG_REPLY"; fi ;;
    *'"method":"thread/'*) printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread-1"}}}' ;;
  esac
done"#;

    /// One process of [`gate_launch`]: its pid, the `-c` values that the
    /// launch gives it and the requests that it read, in order.
    #[cfg(unix)]
    #[derive(Debug)]
    struct GateProcess {
        pid: u32,
        values: Vec<String>,
        requests: Vec<Value>,
    }

    #[cfg(unix)]
    impl GateProcess {
        fn methods(&self) -> Vec<&str> {
            self.requests.iter().filter_map(|request| request["method"].as_str()).collect()
        }

        fn skills_value(&self) -> Option<&String> {
            self.values.iter().find(|value| value.starts_with("skills."))
        }
    }

    #[cfg(unix)]
    const GATE_CWD: &str = "/work/repo";

    /// Run [`open_thread`] on stand-in app-servers that answer `config/read`
    /// with `config_reply`.
    #[cfg(unix)]
    fn gate_launch(tools: Option<&ToolLaunch>, config_reply: &str, wait: std::time::Duration) -> (Result<Opened, BridgeError>, Vec<GateProcess>) {
        let folder = tempfile::tempdir().unwrap();
        let log = folder.path().join("requests.log");
        let spawned = Mutex::new(Vec::new());
        let spawn = |tools: Option<&ToolLaunch>, _hooked: bool| -> Result<Spawned, BridgeError> {
            let mut command = Command::new("sh");
            command.args(["-c", GATE_SCRIPT]).env("LOG", &log).env("CONFIG_REPLY", config_reply);
            command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
            crate::adapters::configure_process_group(&mut command);
            let child = command.spawn()?;
            spawned.lock().unwrap().push((child.id(), config_values(&launch_args(None, tools))));
            Spawned::new(child, std::time::Instant::now())
        };
        let thread_request = json!({"method": "thread/start", "id": 2, "params": {"cwd": GATE_CWD}});
        let opened = open_thread(spawn, tools, GATE_CWD, &thread_request, None, wait, None, &AtomicBool::new(false));
        let log = std::fs::read_to_string(&log).unwrap_or_default();
        let processes = spawned
            .into_inner()
            .unwrap()
            .into_iter()
            .map(|(pid, values)| {
                let requests = log
                    .lines()
                    .filter_map(|line| line.split_once(' '))
                    .filter(|(id, _)| id.parse() == Ok(pid))
                    .map(|(_, request)| serde_json::from_str(request).unwrap())
                    .collect();
                GateProcess { pid, values, requests }
            })
            .collect();
        (opened, processes)
    }

    /// True when the child `pid` of this process is gone and reaped.
    #[cfg(unix)]
    fn reaped(pid: u32) -> bool {
        // SAFETY: `waitpid` with WNOHANG and a null status pointer only asks the kernel.
        unsafe { libc::waitpid(pid as libc::pid_t, std::ptr::null_mut(), libc::WNOHANG) == -1 }
    }

    /// A `config/read` reply (id 4) with the `sessionFlags` layer of the
    /// `-c` values and one more layer.
    #[cfg(unix)]
    fn config_reply(user_layer: Value) -> String {
        json!({"id": 4, "result": {
            "config": {"model": "gpt", "skills": {"config": []}},
            "origins": {},
            "layers": [
                {"name": {"type": "sessionFlags"}, "version": "v1", "config": {"skills": {"config": []}}},
                {"name": {"type": "user", "file": "/home/a/.codex/config.toml"}, "version": "v1", "config": user_layer}
            ]
        }})
        .to_string()
    }

    #[cfg(unix)]
    const GATE_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

    #[cfg(unix)]
    #[test]
    fn a_launch_with_a_skills_part_reads_the_config_before_the_thread_request() {
        let tools = gate_tools(&["review"]);
        let (opened, processes) = gate_launch(Some(&tools), &config_reply(json!({"model": "gpt"})), GATE_WAIT);
        let opened = opened.unwrap();
        assert!(!opened.skills_dropped);
        assert_eq!(opened.response["result"]["thread"]["id"], "thread-1");
        assert_eq!(processes.len(), 1, "{processes:#?}");
        assert_eq!(processes[0].methods(), ["initialize", "initialized", "config/read", "thread/start"]);
        assert_eq!(processes[0].requests[2], json!({"method": "config/read", "id": 4, "params": {"cwd": GATE_CWD, "includeLayers": true}}));
        assert_eq!(processes[0].skills_value().map(String::as_str), Some(r#"skills.config=[{name="review",enabled=false}]"#));
    }

    /// A choice that leaves out the `github` server and `skills`.
    #[cfg(unix)]
    fn gate_tools(skills: &[&str]) -> ToolLaunch {
        codex_tools(&["github"], false, skills)
    }

    /// The checks of a launch whose first process did not confirm the config:
    /// that process starts no thread and is reaped, and one more process
    /// starts the thread with the same values but no skills part.
    #[cfg(unix)]
    fn assert_dropped(opened: Result<Opened, BridgeError>, processes: &[GateProcess], case: &str) {
        let opened = opened.unwrap_or_else(|error| panic!("{case}: {error}"));
        assert!(opened.skills_dropped, "{case}");
        assert_eq!(processes.len(), 2, "{case}: {processes:#?}");
        let (first, second) = (&processes[0], &processes[1]);
        assert_eq!(first.methods(), ["initialize", "initialized", "config/read"], "{case}: no thread on the first process");
        assert!(first.skills_value().is_some(), "{case}");
        assert!(reaped(first.pid), "{case}: the first process is reaped");
        assert_eq!(second.methods(), ["initialize", "initialized", "thread/start"], "{case}");
        assert_eq!(second.skills_value(), None, "{case}");
        let kept: Vec<&String> = first.values.iter().filter(|value| !value.starts_with("skills.")).collect();
        assert_eq!(second.values.iter().collect::<Vec<_>>(), kept, "{case}: the other values stay");
        assert_eq!(opened.response["result"]["thread"]["id"], "thread-1", "{case}");
    }

    #[cfg(unix)]
    #[test]
    fn the_skills_override_is_absent_when_the_config_has_a_skills_key() {
        let tools = gate_tools(&["review", "deploy"]);
        let key = config_reply(json!({"skills": {"config": [{"path": "/s", "enabled": false}]}}));
        let (opened, processes) = gate_launch(Some(&tools), &key, GATE_WAIT);
        assert_dropped(opened, &processes, "a skills key of the user");
        // A layer config that is not an object counts as a key too.
        let (opened, processes) = gate_launch(Some(&tools), &config_reply(json!("unreadable")), GATE_WAIT);
        assert_dropped(opened, &processes, "a layer config that is not an object");
    }

    #[cfg(unix)]
    #[test]
    fn an_error_an_unreadable_reply_or_no_reply_drops_the_skills_part() {
        let tools = gate_tools(&["review"]);
        let cases = [
            ("an error reply", json!({"id": 4, "error": {"code": -32600, "message": "config/read failed"}}).to_string()),
            ("a reply with no config", json!({"id": 4, "result": {"origins": {}}}).to_string()),
            ("a reply that is not JSON", "not json".to_owned()),
        ];
        for (case, reply) in cases {
            let (opened, processes) = gate_launch(Some(&tools), &reply, GATE_WAIT);
            assert_dropped(opened, &processes, case);
        }
        // No reply: the wait ends the first process.
        let (opened, processes) = gate_launch(Some(&tools), "", std::time::Duration::from_millis(300));
        assert_dropped(opened, &processes, "no reply");
    }

    #[cfg(unix)]
    #[test]
    fn an_empty_layer_list_or_an_error_beside_a_result_drops_the_skills_part() {
        let tools = gate_tools(&["review"]);
        // The effective config holds the own value of Bridge. With no layers, it can only count too much.
        let no_layers = json!({"id": 4, "result": {"config": {"model": "gpt", "skills": {"config": []}}, "origins": {}, "layers": []}});
        let (opened, processes) = gate_launch(Some(&tools), &no_layers.to_string(), GATE_WAIT);
        assert_dropped(opened, &processes, "an empty layer list");
        let mut both: Value = serde_json::from_str(&config_reply(json!({"model": "gpt"}))).unwrap();
        both["error"] = json!({"code": -32603, "message": "config/read failed"});
        let (opened, processes) = gate_launch(Some(&tools), &both.to_string(), GATE_WAIT);
        assert_dropped(opened, &processes, "an error beside a result");
    }

    #[cfg(unix)]
    #[test]
    fn a_server_request_with_the_id_of_the_config_read_is_not_its_reply() {
        let tools = gate_tools(&["review"]);
        let request = json!({"id": 4, "method": "item/tool/requestUserInput", "params": {}});
        let replies = format!("{request}\n{}", config_reply(json!({"model": "gpt"})));
        let (opened, processes) = gate_launch(Some(&tools), &replies, GATE_WAIT);
        let opened = opened.unwrap();
        assert!(!opened.skills_dropped);
        assert_eq!(processes.len(), 1, "{processes:#?}");
        // The request stays in the startup frames.
        assert!(opened.startup_messages.contains(&request), "{:?}", opened.startup_messages);
    }

    #[cfg(unix)]
    #[test]
    fn a_launch_with_no_skills_part_sends_no_config_read() {
        let thread_request = json!({"method": "thread/start", "id": 2, "params": {"cwd": GATE_CWD}});
        let claude = ToolLaunch { harness: "claude".into(), ..gate_tools(&["review"]) };
        for tools in [None, Some(gate_tools(&[])), Some(claude)] {
            let (opened, processes) = gate_launch(tools.as_ref(), &config_reply(json!({})), GATE_WAIT);
            assert!(!opened.unwrap().skills_dropped, "{tools:?}");
            assert_eq!(processes.len(), 1, "{tools:?}");
            // The same requests in the same order as a launch before the gate.
            assert_eq!(processes[0].methods(), ["initialize", "initialized", "thread/start"], "{tools:?}");
            assert_eq!(processes[0].requests[1], json!({"method": "initialized"}));
            assert_eq!(processes[0].requests[2], thread_request);
            assert_eq!(processes[0].skills_value(), None, "{tools:?}");
        }
    }

    #[test]
    fn the_bridge_server_override_stays_after_the_selection() {
        let base = config_values(&launch_args(Some(&bridge_launch()), None));
        let bridge = bridge_launch().codex_overrides();
        let forged = ToolLaunch { servers_off: vec!["Bridge".into(), "bridge".into(), "github".into()], ..codex_tools(&[], true, &["review"]) };
        let values = config_values(&launch_args(Some(&bridge_launch()), Some(&forged)));
        // The values of Bridge stay first and unchanged.
        assert_eq!(values[..base.len()], base[..]);
        assert_eq!(values[..bridge.len()], bridge[..]);
        assert!(values.contains(&"plugins.visualize@openai-bundled.enabled=false".to_owned()));
        // No value of the choice names the Bridge server, so no later value replaces it.
        let selection = &values[base.len()..];
        assert_eq!(selection, ["mcp_servers.github.enabled=false", "features.apps=false", r#"skills.config=[{name="review",enabled=false}]"#]);
        assert!(selection.iter().all(|value| !value.to_ascii_lowercase().contains("bridge")), "{selection:?}");
    }

    #[test]
    fn app_control_sends_the_tool_reads_with_the_folder_of_the_chat() {
        let mut child = Command::new("cat").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let writer = Arc::new(Mutex::new(child.stdin.take().unwrap()));
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let runtime = CodexRuntime {
            writer, child, thread_id: "thread".into(), cwd: "/work/repo".into(),
            current_turn: Arc::new(Mutex::new(None)),
            request_id: AtomicI64::new(10),
            turn_start_id: AtomicI64::new(TURN_START_REQUEST_ID_BASE),
            turn_steer_id: AtomicI64::new(TURN_STEER_REQUEST_ID_BASE),
            sandbox_policy: None, context_inventory: Mutex::new(vec![]),
            stopped: false, stderr_tail: Default::default(), service_tier: None, commit_rules: None,
        };
        let mut next = || {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            serde_json::from_str::<Value>(&line).unwrap()
        };
        runtime.app_control("k1", &json!({"kind": "skills"})).unwrap();
        assert_eq!(next(), json!({"id": "bridge-app:skills:k1", "method": "skills/list", "params": {"cwds": ["/work/repo"]}}));
        runtime.app_control("c1", &json!({"kind": "config"})).unwrap();
        assert_eq!(next(), json!({"id": "bridge-app:config:c1", "method": "config/read", "params": {"cwd": "/work/repo", "includeLayers": true}}));
    }

    /// A stand-in app-server for launches with the commit hook. A process
    /// started with the hook (`$HOOKED` 1) exits at `initialize` when
    /// `$REFUSE` is `start`, and answers `hooks/list` with an error when it
    /// is `list`; otherwise `hooks/list` shows the hook, trusted.
    #[cfg(unix)]
    const HOOK_SCRIPT: &str = r#"while IFS= read -r line; do
  printf '%s %s\n' "$$" "$line" >> "$LOG"
  case "$line" in
    *'"method":"initialize"'*) if [ "$HOOKED" = 1 ] && [ "$REFUSE" = start ]; then exit 1; fi; printf '%s\n' '{"id":1,"result":{}}' ;;
    *'"method":"hooks/list"'*) if [ "$REFUSE" = list ]; then printf '%s\n' '{"id":7,"error":{"code":-32601,"message":"unknown method"}}'; else printf '%s\n' "$LISTED"; fi ;;
    *'"method":"thread/'*) printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread-1"}}}' ;;
  esac
done"#;

    /// One launch with the commit hook on [`HOOK_SCRIPT`]: whether it opened
    /// with the hook, and for each process whether it got the hook and the
    /// methods it read.
    #[cfg(unix)]
    fn hook_launch(refuse: &str, unsupported: &AtomicBool) -> (bool, Vec<(bool, Vec<String>)>) {
        let hook = crate::taste::commit_hook::CodexHook { command: "/bin/sh '/b/commit-check.sh'".into(), node: "/usr/bin/node".into() };
        let listed = json!({"id": 7, "result": {"data": [{"hooks": [{"key": "/<session-flags>/config.toml:pre_tool_use:0:0", "eventName": "preToolUse", "source": "sessionFlags", "command": hook.command, "trustStatus": "trusted", "currentHash": "sha256:b"}]}]}});
        let folder = tempfile::tempdir().unwrap();
        let log = folder.path().join("requests.log");
        let spawned = Mutex::new(Vec::new());
        let spawn = |_tools: Option<&ToolLaunch>, hooked: bool| -> Result<Spawned, BridgeError> {
            let mut command = Command::new("sh");
            command
                .args(["-c", HOOK_SCRIPT])
                .env("LOG", &log)
                .env("HOOKED", if hooked { "1" } else { "0" })
                .env("REFUSE", refuse)
                .env("LISTED", listed.to_string());
            command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
            crate::adapters::configure_process_group(&mut command);
            let child = command.spawn()?;
            spawned.lock().unwrap().push((child.id(), hooked));
            Spawned::new(child, std::time::Instant::now())
        };
        let thread_request = json!({"method": "thread/start", "id": 2, "params": {"cwd": GATE_CWD}});
        let opened = open_thread(spawn, None, GATE_CWD, &thread_request, None, GATE_WAIT, Some(&hook), unsupported).unwrap();
        assert_eq!(opened.response["result"]["thread"]["id"], "thread-1", "a chat either way");
        let log = std::fs::read_to_string(&log).unwrap_or_default();
        let processes = spawned
            .into_inner()
            .unwrap()
            .into_iter()
            .map(|(pid, hooked)| {
                let methods = log
                    .lines()
                    .filter_map(|line| line.split_once(' '))
                    .filter(|(id, _)| id.parse() == Ok(pid))
                    .filter_map(|(_, request)| serde_json::from_str::<Value>(request).ok()?["method"].as_str().map(str::to_owned))
                    .collect();
                (hooked, methods)
            })
            .collect();
        (opened.hooked, processes)
    }

    #[cfg(unix)]
    #[test]
    fn a_codex_that_takes_the_hook_starts_once_with_it() {
        let unsupported = AtomicBool::new(false);
        let (hooked, processes) = hook_launch("none", &unsupported);
        assert!(hooked);
        assert_eq!(processes, [(true, vec!["initialize".into(), "initialized".into(), "hooks/list".into(), "thread/start".into()])]);
        assert!(!unsupported.load(Ordering::Relaxed));
    }

    #[cfg(unix)]
    #[test]
    fn a_codex_that_refuses_the_hook_at_start_gets_a_chat_without_any_of_it() {
        let unsupported = AtomicBool::new(false);
        let (hooked, processes) = hook_launch("start", &unsupported);
        assert!(!hooked, "the chat runs without the hook");
        assert_eq!(processes.len(), 2, "{processes:?}");
        assert!(processes[0].0 && !processes[1].0, "the retry is started without the hook: {processes:?}");
        assert_eq!(processes[1].1, ["initialize", "initialized", "thread/start"]);
        assert!(unsupported.load(Ordering::Relaxed), "the retry worked, so this Codex cannot take it");

        let (hooked, processes) = hook_launch("start", &unsupported);
        assert!(!hooked);
        assert_eq!(processes, [(false, vec!["initialize".into(), "initialized".into(), "thread/start".into()])], "the next launch starts once, without it");
    }

    #[cfg(unix)]
    #[test]
    fn a_codex_that_cannot_list_hooks_gets_a_chat_without_any_of_it() {
        let unsupported = AtomicBool::new(false);
        let (hooked, processes) = hook_launch("list", &unsupported);
        assert!(!hooked);
        assert_eq!(processes.len(), 2, "{processes:?}");
        assert_eq!(processes[0], (true, vec!["initialize".into(), "initialized".into(), "hooks/list".into()]), "no thread on the hooked process");
        assert_eq!(processes[1], (false, vec!["initialize".into(), "initialized".into(), "thread/start".into()]), "a fresh process without the hook");
        assert!(unsupported.load(Ordering::Relaxed));

        let (_, processes) = hook_launch("list", &unsupported);
        assert_eq!(processes, [(false, vec!["initialize".into(), "initialized".into(), "thread/start".into()])], "the next launch starts once, without it");
    }

    /// A stand-in app-server for a connectors-off launch: like [`GATE_SCRIPT`],
    /// and it answers `mcpServerStatus/list` with `$STATUS_REPLY`.
    #[cfg(unix)]
    const OFF_SCRIPT: &str = r#"while IFS= read -r line; do
  printf '%s %s\n' "$$" "$line" >> "$LOG"
  case "$line" in
    *'"method":"initialize"'*) printf '%s\n' '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) if [ -n "$CONFIG_REPLY" ]; then printf '%s\n' "$CONFIG_REPLY"; fi ;;
    *'"method":"thread/'*) printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread-1"}}}' ;;
    *'"method":"mcpServerStatus/list"'*) printf '%s\n' "$STATUS_REPLY" ;;
  esac
done"#;

    /// Run a connectors-off launch on stand-ins. The first process answers
    /// `config/read` with `first`; the one launched with values, with `second`.
    #[cfg(unix)]
    fn off_launch(first: &Value, second: &Value, status: &Value, wait: std::time::Duration) -> (Result<Opened, BridgeError>, Vec<GateProcess>) {
        let folder = tempfile::tempdir().unwrap();
        let log = folder.path().join("requests.log");
        let spawned = Mutex::new(Vec::new());
        let reply = |result: &Value| if result.is_null() { String::new() } else { json!({"id": 4, "result": result}).to_string() };
        let spawn = |tools: Option<&ToolLaunch>, _hooked: bool| -> Result<Spawned, BridgeError> {
            let mut command = Command::new("sh");
            command
                .args(["-c", OFF_SCRIPT])
                .env("LOG", &log)
                .env("CONFIG_REPLY", reply(if tools.is_some() { second } else { first }))
                .env("STATUS_REPLY", json!({"id": 6, "result": status}).to_string());
            command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
            crate::adapters::configure_process_group(&mut command);
            let child = command.spawn()?;
            spawned.lock().unwrap().push((child.id(), config_values(&launch_args(None, tools))));
            Spawned::new(child, std::time::Instant::now())
        };
        let thread_request = json!({"method": "thread/start", "id": 2, "params": {"cwd": GATE_CWD}});
        let off = ToolLaunch::connectors_off("codex");
        let opened = open_thread(spawn, Some(&off), GATE_CWD, &thread_request, None, wait, None, &AtomicBool::new(false));
        let log = std::fs::read_to_string(&log).unwrap_or_default();
        let processes = spawned
            .into_inner()
            .unwrap()
            .into_iter()
            .map(|(pid, values)| {
                let requests = log
                    .lines()
                    .filter_map(|line| line.split_once(' '))
                    .filter(|(id, _)| id.parse() == Ok(pid))
                    .map(|(_, request)| serde_json::from_str(request).unwrap())
                    .collect();
                GateProcess { pid, values, requests }
            })
            .collect();
        (opened, processes)
    }

    #[cfg(unix)]
    fn holding() -> Value {
        json!({"config": {
            "mcp_servers": {"railway": {"enabled": true}, "computer-use": {"enabled": false}},
            "plugins": {"slack@openai-curated": {"enabled": true}},
            "features": {"apps": true}
        }, "layers": []})
    }

    #[cfg(unix)]
    fn all_off() -> Value {
        json!({"config": {
            "mcp_servers": {"railway": {"enabled": false}, "computer-use": {"enabled": false}},
            "plugins": {"slack@openai-curated": {"enabled": true}},
            "features": {"apps": false, "plugins": false, "remote_plugin": false, "skill_mcp_dependency_install": false}
        }, "layers": []})
    }

    #[cfg(unix)]
    fn no_tools() -> Value {
        json!({"data": [{"name": "railway", "tools": {}}, {"name": "computer-use", "tools": {}}], "nextCursor": null})
    }

    #[cfg(unix)]
    #[test]
    fn a_workflow_step_launches_with_every_connector_off_and_checked() {
        let (opened, processes) = off_launch(&holding(), &all_off(), &no_tools(), GATE_WAIT);
        let opened = opened.unwrap();
        assert_eq!(opened.response["result"]["thread"]["id"], "thread-1");
        assert_eq!(processes.len(), 2, "{processes:#?}");
        let (first, second) = (&processes[0], &processes[1]);
        assert_eq!(first.methods(), ["initialize", "initialized", "config/read"], "the inventory process starts no thread");
        assert!(first.values.is_empty(), "it launches as configured, to read what is there");
        assert!(reaped(first.pid), "and it is reaped");
        assert_eq!(
            second.values,
            [
                "mcp_servers.computer-use.enabled=false",
                "mcp_servers.railway.enabled=false",
                "features.apps=false",
                "features.plugins=false",
                "features.remote_plugin=false",
                "features.skill_mcp_dependency_install=false",
            ]
        );
        assert_eq!(second.methods(), ["initialize", "initialized", "config/read", "thread/start", "mcpServerStatus/list"]);
        assert_eq!(second.requests[4]["params"], json!({"threadId": "thread-1", "detail": "toolsAndAuthOnly"}));
    }

    #[cfg(unix)]
    #[test]
    fn a_connector_bridge_cannot_turn_off_refuses_the_launch() {
        let mut unsafe_key = holding();
        unsafe_key["config"]["mcp_servers"]["my.server"] = json!({"enabled": true});
        let (opened, processes) = off_launch(&unsafe_key, &all_off(), &no_tools(), GATE_WAIT);
        let error = opened.err().expect("refused").to_string();
        assert!(error.contains("cannot turn off safely") && error.contains("my.server"), "{error}");
        assert_eq!(processes.len(), 1, "nothing launches after the inventory");
        assert!(reaped(processes[0].pid));
    }

    #[cfg(unix)]
    #[test]
    fn a_connector_still_on_refuses_the_launch_before_any_thread() {
        let mut still_on = all_off();
        still_on["config"]["features"]["remote_plugin"] = json!(true);
        let mut late = all_off();
        late["config"]["mcp_servers"]["project-server"] = json!({"command": "x"});
        let mut apps = all_off();
        apps["config"]["features"] = json!({});
        for (case, second, needle) in [("remote plugins", still_on, "remote_plugin"), ("a project server", late, "project-server"), ("apps", apps, "apps")] {
            let (opened, processes) = off_launch(&holding(), &second, &no_tools(), GATE_WAIT);
            let error = opened.err().unwrap_or_else(|| panic!("{case}: refused")).to_string();
            assert!(error.contains(needle) && error.contains("Bridge could not turn off Codex's connectors"), "{case}: {error}");
            assert_eq!(processes[1].methods(), ["initialize", "initialized", "config/read"], "{case}: no thread starts");
            assert!(reaped(processes[1].pid), "{case}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_tool_still_offered_after_the_thread_starts_refuses_the_launch() {
        let status = json!({"data": [{"name": "railway", "tools": {}}, {"name": "codex_apps", "tools": {"slack_send": {}}}], "nextCursor": null});
        let (opened, processes) = off_launch(&holding(), &all_off(), &status, GATE_WAIT);
        let error = opened.err().expect("refused").to_string();
        assert!(error.contains("codex_apps still offer tools"), "{error}");
        assert!(reaped(processes[1].pid), "the process that offered a tool is stopped");
    }

    #[cfg(unix)]
    #[test]
    fn no_config_reply_refuses_the_launch_in_time() {
        let started = std::time::Instant::now();
        let (opened, processes) = off_launch(&Value::Null, &all_off(), &no_tools(), std::time::Duration::from_millis(300));
        let error = opened.err().expect("refused").to_string();
        assert!(error.contains("did not answer in time"), "{error}");
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
        assert_eq!(processes.len(), 1);
    }


    #[test]
    fn a_background_stop_terminates_one_process_on_its_own_thread() {
        let task = crate::adapters::BackgroundTaskTarget { item_id: "exec".into(), provider_id: "4242".into(), thread_id: None };
        assert_eq!(
            background_terminate_request("root", &task),
            json!({"method":"thread/backgroundTerminals/terminate","id":"bridge-stop-background:exec","params":{"threadId":"root","processId":"4242"}})
        );
        let child = crate::adapters::BackgroundTaskTarget { thread_id: Some("kid".into()), ..task };
        assert_eq!(background_terminate_request("root", &child)["params"]["threadId"], "kid");
    }
}
