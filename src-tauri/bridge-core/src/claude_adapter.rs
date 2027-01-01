use crate::{
    adapters::{AdapterRuntime, ResumeRequest, ShutdownReason, StartRequest, TurnContext},
    tool_selection::ToolLaunch,
    binary,
    context_inventory::{
        AdapterContextInventory, ContextInventoryScope, ContextLifecyclePhase, ContextObservedSize,
        ContextSegmentClass, ContextSegmentObservation,
    },
    delegation::WriteMode,
    model::AuthState,
    BridgeError,
};
use serde_json::{json, Value};
use std::{
    io::{BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, MutexGuard, RwLock,
    },
};
use uuid::Uuid;

pub(crate) mod failure;

/// Where the Node module-compile cache for the Claude sidecar lives, so its
/// SDK module load warms across launches (Node 22+; `NODE_COMPILE_CACHE`).
/// Unregistered (e.g. in tests) means every launch skips the env var —
/// warm compilation is an optimization, never a launch requirement. The sidecar
/// takes the variable out of its environment again, so nothing it starts
/// writes here.
static NODE_COMPILE_CACHE_ROOT: RwLock<Option<PathBuf>> = RwLock::new(None);

pub fn register_node_compile_cache_root(root: impl Into<PathBuf>) {
    *NODE_COMPILE_CACHE_ROOT
        .write()
        .expect("the node compile cache root lock is never poisoned") = Some(root.into());
}

/// The sidecar's module cache inside the data directory.
pub(crate) const SIDECAR_CACHE_DIR: &str = "claude-sidecar-cache";
/// Where it was while every Node program a Claude chat ran wrote there too.
const SHARED_CACHE_DIR: &str = "node-compile-cache";

/// Delete the cache folder that older versions let grow without a limit.
pub(crate) fn remove_shared_node_cache(data_dir: &Path) {
    if let Err(error) = std::fs::remove_dir_all(data_dir.join(SHARED_CACHE_DIR)) {
        if error.kind() != std::io::ErrorKind::NotFound {
            eprintln!("[bridge] the old Node cache could not be removed: {error}");
        }
    }
}

/// Single source of truth for the Claude adapter's default model id.
/// Referenced by the catalog in `adapters.rs` and by the runtime fallback below.
pub const DEFAULT_MODEL: &str = "sonnet";

/// The effort level Bridge offers for Claude Code's ultracode.
pub const ULTRACODE_EFFORT: &str = "ultracode";
/// The speed tier id for Claude Code's fast mode.
pub const FAST_MODE_SPEED: &str = "fast";

pub fn discover_models() -> Result<Vec<crate::adapters::DiscoveredModel>, BridgeError> {
    #[cfg(test)]
    if binary::agent_search::limit("claude").is_some() {
        return Err(BridgeError::Adapter("Tests do not ask the real Claude for its models".into()));
    }
    crate::runtime::assert_not_holding_db_for_process("adapter");
    let node = node_executable().ok_or_else(|| BridgeError::Invalid(NODE_MISSING.into()))?;
    let sidecar = sidecar_entry()?;
    let mut command = Command::new(node);
    binary::hydrate_command_path(&mut command);
    sidecar_program(&mut command, &sidecar).arg(serde_json::json!({ "catalog": true }).to_string())
        .env_remove("NODE_OPTIONS").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    configure_sdk_environment(&mut command);
    crate::adapters::configure_process_group(&mut command);
    let mut child = command.spawn()
        .map_err(|error| BridgeError::Adapter(format!("Cannot query Claude model catalogue: {error}")))?;
    let stdout = child.stdout.take().expect("catalogue stdout is piped");
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut output = String::new();
        let result = stdout.take(512 * 1024).read_to_string(&mut output).map(|_| output);
        let _ = send.send(result);
    });
    let result = receive.recv_timeout(std::time::Duration::from_secs(15));
    // Also cleans up the SDK child on success or a malformed/oversized response.
    crate::adapters::terminate_process_group(child.id());
    let _ = child.kill();
    let _ = child.wait();
    let output = result.map_err(|_| BridgeError::Adapter("Claude model discovery timed out after 15 seconds".into()))??;
    parse_discovered_models(&output)
}

pub(crate) fn parse_discovered_models(output: &str) -> Result<Vec<crate::adapters::DiscoveredModel>, BridgeError> {
    for line in output.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else { continue };
        let Some(models) = value.get("models").and_then(Value::as_array) else { continue };
        let found = models.iter().filter_map(|model| {
            let alias = model.get("value")?.as_str()?.trim();
            let id = model.get("resolvedModel").and_then(Value::as_str)
                .map(str::trim).filter(|id| !id.is_empty()).unwrap_or(alias);
            let display = model.get("displayName").and_then(Value::as_str).unwrap_or(id).trim();
            let description_name = model.get("description").and_then(Value::as_str)
                .and_then(|description| description.split(" · ").next())
                .filter(|name| ["Opus ", "Sonnet ", "Haiku ", "Fable "].iter().any(|prefix| name.starts_with(prefix))
                    && name.chars().any(|character| character.is_ascii_digit()));
            let label = description_name.unwrap_or(display);
            // Absent or empty supportedEffortLevels means no effort knob (e.g.
            // haiku); the picker then hides the effort control for the model.
            let mut supported_effort_levels: Vec<String> = model.get("supportedEffortLevels")
                .and_then(Value::as_array)
                .map(|levels| levels.iter().filter_map(|level| {
                    level.as_str().map(str::trim).filter(|value| !value.is_empty()).map(str::to_owned)
                }).collect::<Vec<_>>())
                .unwrap_or_default();
            if model.get("supportsEffort").and_then(Value::as_bool) == Some(false) { supported_effort_levels.clear(); }
            // Claude Code runs ultracode (standing workflow orchestration) on
            // exactly the models that take `xhigh` effort, and offers it as an
            // effort level (`/effort ultracode`). The sidecar launches it as the
            // `ultracode` setting.
            if supported_effort_levels.iter().any(|level| level == "xhigh") {
                supported_effort_levels.push(ULTRACODE_EFFORT.to_owned());
            }
            // Fast mode is a speed, not an effort: same model, faster output.
            let speed_tiers = if model.get("supportsFastMode").and_then(Value::as_bool) == Some(true) {
                vec![crate::model::SpeedTier {
                    id: FAST_MODE_SPEED.to_owned(),
                    label: "Fast".to_owned(),
                    description: Some("Faster output on the same model, billed at a higher rate".to_owned()),
                }]
            } else {
                Vec::new()
            };
            // "default" is the CLI's alias for whatever it currently prefers,
            // not a model; Bridge tracks its own per-tier defaults instead.
            (!id.is_empty() && !label.is_empty() && id != "default").then(|| crate::adapters::DiscoveredModel {
                id: id.to_owned(),
                label: label.to_owned(),
                // Canonicalizing the default alias preserves provider preference.
                is_default: alias == "default",
                // Claude treats a missing ladder as "no knob", not "unknown".
                supported_effort_levels: Some(supported_effort_levels),
                speed_tiers,
            })
        }).collect::<Vec<_>>();
        if !found.is_empty() { return Ok(found); }
    }
    Err(BridgeError::Adapter("Claude returned no model catalogue".into()))
}

/// Node's young generation, in MB. The sidecar relays frames and keeps little,
/// so the default of up to 16 MB only costs memory, once per open chat.
const SIDECAR_YOUNG_HEAP: &str = "--max-semi-space-size=1";

/// Point a `node` command at the sidecar. Every launch of it uses the same V8
/// flags: the module cache of one set of flags is not valid for another.
pub(crate) fn sidecar_program<'a>(command: &'a mut Command, sidecar: &Path) -> &'a mut Command {
    command.arg(SIDECAR_YOUNG_HEAP).arg(sidecar)
}

pub(crate) fn configure_sdk_environment(command: &mut Command) {
    match managed_sdk_module() {
        Some(module) => {
            command.env("BRIDGE_CLAUDE_SDK_ENTRY", module);
        }
        None => {
            command.env_remove("BRIDGE_CLAUDE_SDK_ENTRY");
        }
    }
    if let Some(cache_dir) = NODE_COMPILE_CACHE_ROOT
        .read()
        .expect("the node compile cache root lock is never poisoned")
        .clone()
    {
        if std::fs::create_dir_all(&cache_dir).is_ok() {
            command.env("NODE_COMPILE_CACHE", &cache_dir);
        }
    }
}

pub struct ClaudeRuntime {
    pub writer: Arc<Mutex<ChildStdin>>,
    pub child: Child,
    pub session_id: String,
    pub current_turn: Arc<Mutex<Option<String>>>,
    context_inventory: Mutex<Vec<AdapterContextInventory>>,
    request_id: AtomicU64,
    stopped: bool,
    stderr_tail: crate::adapters::StderrTail,
    /// The `commit_rules` frame last written, so an unchanged list is not
    /// written again every turn.
    commit_rules: Mutex<Option<String>>,
    /// The session frame last written by `hold_session_frame`, for the same reason.
    held_frame: Mutex<Option<String>>,
}

pub struct StartedClaude {
    pub runtime: ClaudeRuntime,
    pub reader: BufReader<ChildStdout>,
    pub startup_messages: Vec<Value>,
}

pub fn start(request: StartRequest<'_>) -> Result<StartedClaude, BridgeError> {
    launch(request, None, None)
}

/// The stored session a launch continues.
#[derive(Clone, Copy)]
pub(crate) struct Continued<'a> {
    session_id: &'a str,
    /// Copy it into a new session and never write to it.
    fork: bool,
}

impl<'a> Continued<'a> {
    fn of(request: &ResumeRequest<'a>) -> Self {
        Self { session_id: request.provider_session_id, fork: request.fork }
    }
}

pub fn resume(request: ResumeRequest<'_>) -> Result<StartedClaude, BridgeError> {
    launch(request.as_start(), Some(Continued::of(&request)), None)
}

/// `start` for an interactive chat, with the tool launch of the chat.
pub fn start_chat(request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedClaude, BridgeError> {
    launch(request, None, tools)
}

/// `resume` for an interactive chat, with the tool launch of the chat.
pub fn resume_chat(request: ResumeRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedClaude, BridgeError> {
    launch(request.as_start(), Some(Continued::of(&request)), tools)
}

/// The discovery parts one launch needs, from the authority it runs under.
///
/// - A chat is handed its plugin paths and no explicit connector list.
/// - A briefing is handed connectors and no plugins (`strictMcpConfig` means
///   the compiled list is the only route it has).
/// - A networked read-only worker is handed connectors, like a briefing; a
///   non-networked one has no route to any server and is handed neither.
/// - A briefing that can reach nothing (toolless, or a worktree workflow) is
///   handed neither, so nothing is probed for it.
fn launch_discovery(
    restricted: bool,
    briefing: bool,
    briefing_reaches_nothing: bool,
    networked_read_only: bool,
) -> crate::marketplace::ClaudeDiscovery {
    crate::marketplace::ClaudeDiscovery {
        plugins: !restricted,
        connectors: !briefing_reaches_nothing && (briefing || networked_read_only),
    }
}

/// A briefing launch with no connector to discover or hand over: a toolless run
/// or a worktree workflow reaches none, and a launch with native connectors
/// (a direct call, the Outgoing resolver) has Claude Code load them itself with
/// the account's own sign-in.
///
/// Native loading covers `claude.ai` connectors only. A read scope that also
/// names one of the person's own servers (a plugin's, or one they added) still
/// discovers, so that server's explicit copy is handed over beside them.
fn skips_connector_discovery(policy: &crate::briefing_policy::BriefingRuntimePolicy) -> bool {
    policy.toolless()
        || policy.bridge_tools()
        || policy.workflow_worktree()
        || (policy.native_connectors()
            && policy.read_scope_servers().iter().all(|server| server.starts_with("claude.ai ")))
}

fn sdk_configuration_for_launch(
    discovery: crate::marketplace::ClaudeDiscovery,
    discover: impl FnOnce(crate::marketplace::ClaudeDiscovery) -> crate::marketplace::ClaudeSdkConfiguration,
) -> crate::marketplace::ClaudeSdkConfiguration {
    if !discovery.plugins && !discovery.connectors {
        // There can be no plugin or connector in this run. Discovery invokes
        // CLI commands and connection probes; skip it rather than discarding
        // its output after paying for it on every search.
        return crate::marketplace::ClaudeSdkConfiguration::default();
    }
    discover(discovery)
}

/// The inputs of the sidecar config of one launch.
struct SidecarConfig<'a> {
    session_id: &'a str,
    model: &'a str,
    cwd: &'a str,
    resume: bool,
    /// The session this launch copies into `session_id`.
    fork_from: Option<&'a str>,
    instructions: Option<&'a str>,
    write_mode: Option<WriteMode>,
    network_allowed: bool,
    output_dir: Option<String>,
    plugins: &'a [String],
    mcp_servers: &'a std::collections::BTreeMap<String, Value>,
    briefing: Option<&'a Value>,
    interactive: bool,
    read_only: bool,
    effort: Option<&'a str>,
    speed: Option<&'a str>,
    tools: Option<&'a ToolLaunch>,
    /// An incognito chat (`crate::incognito`): Claude Code writes no
    /// transcript for it.
    incognito: bool,
    /// The person trusted `cwd` in Bridge (`crate::folder_trust`).
    folder_trusted: bool,
}

/// The config JSON that the sidecar reads from its first argument.
fn sidecar_config(launch: &SidecarConfig<'_>) -> Value {
    let top_level_chat = launch.interactive && !launch.read_only && launch.briefing.is_none();
    let mut config = json!({
        "sessionId": launch.session_id,
        "model": launch.model,
        "cwd": launch.cwd,
        "resume": launch.resume,
        // Bridge injects the delegation protocol + worker brief as an appended
        // system prompt so the child agent knows its single typed task.
        "instructions": launch.instructions.map(str::trim).filter(|value| !value.is_empty()),
        "writeMode": launch.write_mode.map(write_mode_label),
        "networkAllowed": launch.network_allowed,
        // Only a read-only worker has an assigned output directory. It is the
        // one place an offline (shell-less) worker may create its declared
        // artifact, so the sidecar policy scopes Write to exactly this root.
        "outputDir": launch.output_dir,
        "plugins": launch.plugins,
        "mcpServers": launch.mcp_servers,
        // Absent for every non-briefing session, so the sidecar's existing
        // write-mode handling is reached by exactly the same path as before.
        "briefing": launch.briefing,
        // A chat the person is waiting on reports where each turn spent its
        // time (`latency.harness`). Background runs keep their exact frames.
        "timing": top_level_chat,
        // The routed reasoning effort. The Claude Agent SDK takes this natively
        // (Options.effort), so low/medium are honoured instead of being silently
        // dropped the way the old thinking-budget mapping dropped them. The
        // sidecar sanitizes it to the levels the SDK accepts.
        "effort": launch.effort.map(str::trim).filter(|value| !value.is_empty()),
        // Fast mode, already checked against the model's catalog row. The
        // sidecar opts in through the SDK's flag settings.
        "speed": launch.speed.map(str::trim).filter(|value| !value.is_empty()),
    });
    // Only a top-level chat applies its tool choice, and a launch that has to
    // run without connectors. The key goes last, so a launch without a choice
    // keeps the config bytes of a chat with none.
    let selection = launch
        .tools
        .filter(|tools| top_level_chat || tools.connectors_off)
        .and_then(crate::tool_selection::claude_sidecar_selection);
    if let (Some(selection), Some(fields)) = (selection, config.as_object_mut()) {
        fields.insert("toolSelection".into(), selection);
    }
    // Only for an incognito chat, so every other launch keeps its bytes. The
    // sidecar turns it into `persistSession: false`.
    if let (true, Some(fields)) = (launch.incognito, config.as_object_mut()) {
        fields.insert("incognito".into(), Value::Bool(true));
    }
    if let (Some(source), Some(fields)) = (launch.fork_from, config.as_object_mut()) {
        fields.insert("forkFrom".into(), Value::String(source.into()));
    }
    // Only for a folder the person trusted in Bridge. The sidecar reads Claude
    // Code's own record itself (see trust.mjs).
    if let (true, Some(fields)) = (launch.folder_trusted, config.as_object_mut()) {
        fields.insert("folderTrusted".into(), Value::Bool(true));
    }
    config
}

fn launch(
    request: StartRequest<'_>,
    continued: Option<Continued<'_>>,
    tools: Option<&ToolLaunch>,
) -> Result<StartedClaude, BridgeError> {
    let on_progress = request.on_progress;
    let prepared = prepare_command(request, continued, tools)?;
    spawn_prepared(prepared, on_progress)
}

/// A warm chat launch: the command [`start_chat`] would spawn for `request`,
/// spawned with no startup narration and sent nothing, and its fingerprint.
pub fn prewarm_chat(
    request: StartRequest<'_>,
    tools: Option<&ToolLaunch>,
) -> Result<(StartedClaude, crate::adapters::LaunchFingerprint), BridgeError> {
    // `prepare_command` ignores `on_progress`; the spawn gets none below.
    let prepared = prepare_command(request, None, tools)?;
    let fingerprint = launch_fingerprint(&prepared.command, request.account, Path::new(request.cwd));
    let started = spawn_prepared(prepared, None)?;
    Ok((started, fingerprint))
}

/// The fingerprint of the launch [`start_chat`] would make for `request`.
/// Prepares the command and spawns nothing.
pub fn chat_fingerprint(
    request: StartRequest<'_>,
    tools: Option<&ToolLaunch>,
) -> Result<crate::adapters::LaunchFingerprint, BridgeError> {
    let prepared = prepare_command(request, None, tools)?;
    Ok(launch_fingerprint(&prepared.command, request.account, Path::new(request.cwd)))
}

/// The sidecar config keys a chat launch writes. Each is its own fingerprint
/// component; `sessionId` is not one, because it is the provider id a launch
/// mints at random.
const CONFIG_COMPONENTS: &[&str] = &[
    "model", "cwd", "resume", "instructions", "writeMode", "networkAllowed", "outputDir", "plugins",
    "mcpServers", "briefing", "timing", "effort", "speed", "toolSelection",
];

/// The variable that picks the SDK module: its own component, `sdk`.
const SDK_ENV: &str = "BRIDGE_CLAUDE_SDK_ENTRY";

/// The plugins the person's organization syncs onto this Mac, apart from
/// `plugins`, the ones installed here. Claude Code downloads, renames and
/// removes the synced folders by itself while Bridge runs, so this component
/// may differ between a warm process and the launch that adopts it: the chat
/// runs the set of a moment ago, as every open chat does.
pub(crate) const SYNCED_PLUGINS: &str = "syncedPlugins";

/// The synced and the installed plugin paths of a launch's `plugins` list.
fn split_synced_plugins(plugins: Option<&Value>) -> (String, String) {
    let Some(paths) = plugins.and_then(Value::as_array) else {
        let whole = plugins.map_or_else(|| "absent".to_owned(), Value::to_string);
        return ("[]".to_owned(), whole);
    };
    let (synced, chosen): (Vec<&Value>, Vec<&Value>) = paths.iter().partition(|path| {
        path.as_str().is_some_and(|path| {
            let parts: Vec<_> = Path::new(path).components().map(|part| part.as_os_str()).collect();
            parts.windows(2).any(|pair| pair[0] == "plugins" && pair[1] == "synced")
        })
    });
    (serde_json::json!(synced).to_string(), serde_json::json!(chosen).to_string())
}

/// What a prepared sidecar command runs, component by component: `program`
/// (node, or the watchdog wrapper and its arguments), `sidecar`, `sdk`, one
/// component per config key, `account` (the variables the account sets and
/// removes), `env` (every other variable the command sets or removes),
/// `currentDir`, and `settingsStamp` (the Claude settings files the CLI
/// reads at boot).
pub(crate) fn launch_fingerprint(
    command: &Command,
    account: Option<&crate::provider_accounts::AccountLaunch>,
    cwd: &Path,
) -> crate::adapters::LaunchFingerprint {
    let mut fingerprint = crate::adapters::LaunchFingerprint::default();
    let args: Vec<String> = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
    let split = args.len().saturating_sub(2);
    let mut program = vec![command.get_program().to_string_lossy().into_owned()];
    program.extend(args[..split].iter().cloned());
    fingerprint.insert("program", program.join("\0"));
    fingerprint.insert("sidecar", args.get(split).map(String::as_str).unwrap_or_default());
    let config: Value = args.get(split + 1).and_then(|text| serde_json::from_str(text).ok()).unwrap_or(Value::Null);
    for key in CONFIG_COMPONENTS {
        fingerprint.insert(key, config.get(*key).map_or_else(|| "absent".to_owned(), Value::to_string));
    }
    let (synced, chosen) = split_synced_plugins(config.get("plugins"));
    fingerprint.insert("plugins", chosen);
    fingerprint.insert(SYNCED_PLUGINS, synced);
    // A key this list does not name still counts, so a new config field can
    // never make two different launches look the same.
    if let Some(fields) = config.as_object() {
        for (key, value) in fields.iter().filter(|(key, _)| key.as_str() != "sessionId" && !CONFIG_COMPONENTS.contains(&key.as_str())) {
            fingerprint.insert(&format!("config.{key}"), value.to_string());
        }
    }
    let account_names: std::collections::BTreeSet<String> = account
        .map(|account| {
            account
                .set()
                .map(|(name, _)| name.to_owned())
                .chain(account.removed().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let mut sdk = String::from("unset");
    let mut account_delta = String::new();
    let mut env = String::new();
    let delta: std::collections::BTreeMap<String, Option<String>> = command
        .get_envs()
        .map(|(key, value)| (key.to_string_lossy().into_owned(), value.map(|value| value.to_string_lossy().into_owned())))
        .collect();
    for (key, value) in &delta {
        let line = format!("{key}={}\n", value.as_deref().map_or_else(|| "<removed>".to_owned(), |value| format!("set:{value}")));
        if key == SDK_ENV {
            sdk = line;
        } else if account_names.contains(key) {
            account_delta.push_str(&line);
        } else {
            env.push_str(&line);
        }
    }
    fingerprint.insert("sdk", sdk);
    fingerprint.insert("account", account_delta);
    fingerprint.insert("env", env);
    fingerprint.insert(
        "currentDir",
        command.get_current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default(),
    );
    let config_dir = delta
        .get("CLAUDE_CONFIG_DIR")
        .cloned()
        .flatten()
        .map(PathBuf::from);
    fingerprint.insert("settingsStamp", settings_stamp(cwd, config_dir.as_deref()));
    fingerprint
}

/// The size and modification time of each Claude settings file the CLI
/// reads when it boots: `settings.json` and `settings.local.json` in the
/// config folder and in the project's `.claude/`, and the project's
/// `.mcp.json`. `~/.claude.json` is left out: the CLI rewrites it constantly.
pub(crate) fn settings_stamp(cwd: &Path, config_dir: Option<&Path>) -> String {
    let config_dir = config_dir
        .map(Path::to_path_buf)
        .or_else(|| std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".claude")));
    let mut files: Vec<PathBuf> = Vec::new();
    if let Some(dir) = config_dir {
        files.push(dir.join("settings.json"));
        files.push(dir.join("settings.local.json"));
    }
    files.push(cwd.join(".claude").join("settings.json"));
    files.push(cwd.join(".claude").join("settings.local.json"));
    files.push(cwd.join(".mcp.json"));
    crate::adapters::files_stamp(&files)
}

/// One Claude launch, built and not yet spawned: the sidecar command, and
/// what the spawn hands back beside the process.
pub(crate) struct PreparedCommand {
    command: Command,
    session_id: String,
    model: String,
    cwd: String,
    resumed: bool,
    context_inventory: Vec<AdapterContextInventory>,
    diagnostics: Vec<crate::marketplace::CapabilityDiscoveryDiagnostic>,
}

/// Everything a launch decides before it spawns: the credential admission,
/// the sidecar config, the argv, the cwd and the environment. Spawns nothing
/// and never calls `on_progress`.
pub(crate) fn prepare_command(
    request: StartRequest<'_>,
    continued: Option<Continued<'_>>,
    tools: Option<&ToolLaunch>,
) -> Result<PreparedCommand, BridgeError> {
    let StartRequest {
        session_id: bridge_session_id,
        cwd,
        model,
        effort,
        speed,
        instructions,
        write_mode,
        read_only_sandbox,
        briefing,
        interactive,
        account,
        on_progress: _,
    } = request;
    // Claude runs through the Claude Agent SDK, driven by a Node sidecar. One
    // long-lived streaming query serves every turn on a single session (fixing
    // the `claude -p` "exit after one turn" behaviour). Provider discovery
    // supplies enabled plugins and credential-free connector endpoints while
    // the sidecar remains isolated from unrelated global hooks and permissions.
    // A restrictive credential policy is checked against the environment the
    // sidecar will inherit, before anything spawns.
    // An account launch signs in from its folder alone (see
    // `provider_accounts::apply_account`), so the policy judges the
    // environment after the overrides it removes are gone.
    crate::credential_policy::admit_claude_environment(
        crate::credential_policy::active().credential_policy,
        |key| crate::provider_accounts::launch_variable("claude", account.is_some(), key, |key| std::env::var(key).ok()),
    )?;
    let node = node_executable().ok_or_else(|| BridgeError::Invalid(NODE_MISSING.into()))?;
    let sidecar = sidecar_entry()?;
    let session_id = continued
        .filter(|continued| !continued.fork)
        .map(|continued| continued.session_id.to_owned())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let chosen_model = model
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_MODEL);
    // A briefing run's authority, if this is one. The boundary refuses rather than
    // ignoring: an adapter that dropped this on the floor would run a briefing
    // with a coding agent's full toolset, which is the one outcome the policy
    // exists to prevent.
    let briefing_config = match briefing {
        Some(policy) => {
            crate::briefing_policy::adapter_may_brief("claude")
                .map_err(|error| BridgeError::Invalid(error.reason()))?;
            policy.check_launch_write_mode(write_mode)
                .map_err(|error| BridgeError::Invalid(error.reason()))?;
            Some(json!({
                "allowedTools": policy.allowed_wire_names(),
                "allowedServers": policy.allowed_servers(),
                // Servers whose read-verb tools are allowed without per-identity
                // review — the harness-run briefing's mode, where the harness's
                // own MCP configuration decides what exists. Empty for an
                // exact-review policy, and the gate treats empty as no scope.
                "readScopeServers": policy.read_scope_servers(),
                // The single approved write, when this run carries one. Absent
                // for every briefing and every connector read; present only
                // after a human approved the literal text being sent.
                "actionScope": policy.action_scope_config().map(|(server, intent, permitted)| json!({
                    "server": server,
                    "intent": intent,
                    "permittedWords": permitted,
                    "forbiddenWords": crate::briefing_policy::BriefingRuntimePolicy::action_forbidden_words(),
                })),
                "exactAction": policy.exact_action_config(),
                // No model turn: the sidecar honours one `mcp_call` frame for
                // the exact action, and Claude Code loads the connector itself.
                "directCall": policy.direct_call(),
                // Claude Code loads claude.ai connectors itself, signed in;
                // the explicit copies below would come up needing auth.
                "nativeConnectors": policy.native_connectors(),
                // A hidden one-turn run nobody resumes: no transcript.
                "ephemeral": policy.ephemeral(),
                // Its turn and cost ceilings, enforced by the SDK itself so a
                // run that wanders stops instead of spending on.
                "budget": policy.limits(),
                // A personal-app connection runtime: app control on this one
                // server, no model turn, no tools. Absent otherwise.
                "appRuntime": policy.app_runtime().map(|server| json!({"server": server})),
                "deniedBuiltins": crate::briefing_policy::BriefingRuntimePolicy::denied_builtin_names(),
                "maxArgumentBytes": policy.max_argument_bytes(),
                // No tool definitions and no coding preset. Present only for a
                // policy compiled toolless, whose scope is empty by construction.
                "toolless": policy.toolless(),
                // A workflow run: the sidecar asks Bridge before any call that
                // is not a read on a read-granted server. Absent otherwise.
                "workflow": policy.workflow_servers().map(|servers| json!({
                    "servers": servers, "worktree": policy.workflow_worktree(), "sandbox": policy.sandboxed_commands(), "budget": policy.limits(),
                })),
            }))
        }
        None => None,
    };
    let sdk_configuration = sdk_configuration_for_launch(
        launch_discovery(
            briefing_config.is_some() || read_only_sandbox.is_some(),
            briefing_config.is_some(),
            briefing.is_some_and(skips_connector_discovery),
            read_only_sandbox.is_some_and(|sandbox| sandbox.network_allowed()),
        ),
        // An account chat lists its own folder's plugins and connector health.
        |discovery| crate::marketplace::cached_claude_sdk_configuration_on(discovery, account),
    );
    let lifecycle_phase = if continued.is_some() {
        ContextLifecyclePhase::Resume
    } else {
        ContextLifecyclePhase::Start
    };
    let restricted_launch = briefing_config.is_some() || read_only_sandbox.is_some();
    let network_allowed = read_only_sandbox
        .map(|sandbox| sandbox.network_allowed())
        .unwrap_or(true);
    let launch_plugins = if restricted_launch {
        Vec::new()
    } else {
        sdk_configuration.plugins.clone()
    };
    // Briefings and networked read-only workers both run under `strictMcpConfig:
    // true` (see read-only.mjs / briefing.mjs), so on-disk MCP config never
    // reaches them — the discovered/connected server map below is the only way
    // they ever see a connector. A non-networked read-only sandbox has no route
    // to reach any MCP server anyway, so it gets none.
    // An interactive chat also gets Bridge's own `bridge` server. It is a
    // local stdio process with no sign-in, so it carries none of the
    // connector handshake cost described on `sidecar_mcp_servers`.
    let bridge_server = crate::mcp_apps::server_for(bridge_session_id, interactive, write_mode, read_only_sandbox, briefing);
    let launch_mcp_servers = sidecar_mcp_servers(
        (briefing_config.is_some() && !briefing.is_some_and(|policy| policy.bridge_tools())) || (read_only_sandbox.is_some() && network_allowed),
        &sdk_configuration.mcp_servers,
        bridge_server.as_ref(),
    );
    let launch_configuration = crate::marketplace::ClaudeSdkConfiguration {
        plugins: launch_plugins.clone(),
        mcp_servers: launch_mcp_servers.clone(),
        connector_health: sdk_configuration
            .connector_health
            .iter()
            .filter(|(name, _)| launch_mcp_servers.contains_key(*name))
            .map(|(name, health)| (name.clone(), *health))
            .collect(),
        diagnostics: sdk_configuration.diagnostics.clone(),
    };
    let context_inventory = claude_context_inventory(lifecycle_phase, &launch_configuration)?;
    let config = sidecar_config(&SidecarConfig {
        session_id: &session_id,
        model: chosen_model,
        cwd,
        resume: continued.is_some(),
        fork_from: continued.filter(|continued| continued.fork).map(|continued| continued.session_id),
        instructions,
        write_mode,
        network_allowed,
        output_dir: read_only_sandbox.map(|sandbox| sandbox.output_dir().to_string_lossy().into_owned()),
        plugins: &launch_plugins,
        mcp_servers: &launch_mcp_servers,
        briefing: briefing_config.as_ref(),
        interactive,
        read_only: read_only_sandbox.is_some(),
        effort,
        speed,
        tools,
        incognito: crate::incognito::launch_is_incognito(bridge_session_id),
        folder_trusted: crate::folder_trust::trusted_in_bridge(Path::new(cwd)),
    });
    let command = sidecar_command(&node, &sidecar, &config, cwd, account, read_only_sandbox)?;
    Ok(PreparedCommand {
        command,
        session_id,
        model: chosen_model.to_owned(),
        cwd: cwd.to_owned(),
        resumed: continued.is_some(),
        context_inventory,
        diagnostics: sdk_configuration.diagnostics,
    })
}

/// The sidecar command of one launch: the program and argv, the cwd, the
/// pipes and the environment delta, applied in the order a launch has always
/// applied them.
fn sidecar_command(
    node: &Path,
    sidecar: &Path,
    config: &Value,
    cwd: &str,
    account: Option<&crate::provider_accounts::AccountLaunch>,
    read_only_sandbox: Option<&crate::worker_sandbox::ReadOnlySandbox>,
) -> Result<Command, BridgeError> {
    let mut command = crate::worker_sandbox::command(node, read_only_sandbox)?;
    binary::hydrate_command_path(&mut command);
    sidecar_program(&mut command, sidecar)
        .arg(config.to_string())
        .current_dir(
            read_only_sandbox
                .map(|sandbox| sandbox.output_dir())
                .unwrap_or_else(|| std::path::Path::new(cwd)),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Piped and tail-captured: when the sidecar dies before producing a
        // typed result, its last words are the failure context the parent
        // sees instead of a generic "ended without reporting".
        .stderr(Stdio::piped());
    // Which copy of the SDK the sidecar loads applies to every launch, not just
    // sandboxed ones: an interactive turn runs the same sidecar. The variable is
    // also cleared when there is no managed payload, so a stale value inherited
    // from the environment can never point the sidecar at something Bridge does
    // not own.
    configure_sdk_environment(&mut command);
    let subscription_allowed = crate::credential_policy::admits(
        crate::credential_policy::active().credential_policy,
        crate::credential_policy::AuthSource::Subscription,
    );
    if !subscription_allowed {
        // An inherited subscription token must not win over the API key the
        // policy was satisfied by.
        command.env_remove("CLAUDE_CODE_OAUTH_TOKEN");
    }
    // An extra account signs in from its own config directory. A read-only
    // sandbox below replaces it with its own isolated one.
    crate::provider_accounts::apply_account(&mut command, account);
    if let Some(sandbox) = read_only_sandbox {
        let config_dir = prepare_isolated_claude_config(sandbox)?;
        // Read-only workers cannot read or write Bridge's data directory.
        command.env_remove("NODE_COMPILE_CACHE");
        command
            .env("CLAUDE_CONFIG_DIR", config_dir)
            .env("CLAUDE_CODE_TMPDIR", sandbox.output_dir())
            .env("TMPDIR", sandbox.output_dir())
            .env("BRIDGE_WORKER_OUTPUT_DIR", sandbox.output_dir());
        // The keychain login is a subscription credential: a deployment that
        // forbids those does not inject it.
        if subscription_allowed && std::env::var_os("CLAUDE_CODE_OAUTH_TOKEN").is_none() {
            if let Some(token) = claude_oauth_token()? {
                command.env("CLAUDE_CODE_OAUTH_TOKEN", token);
            }
        }
        // The redirected config dir leaves `gh` with no credentials or keychain;
        // a networked worker (e.g. a PR review) needs the host token or every
        // `gh` call 401s.
        if sandbox.network_allowed() {
            if let Some(token) = crate::worker_sandbox::github_cli_token() {
                command.env("GH_TOKEN", token);
            }
        }
    }
    // Reasoning effort is passed to the SDK natively through the sidecar config
    // (Options.effort) rather than the deprecated MAX_THINKING_TOKENS budget, so
    // every level — low and medium included — reaches the model.
    // See the note in `codex_adapter`: shared per-repository caches, and never
    // for a read-only worker.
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

/// Spawn a prepared launch and hand back its process, pipes and startup
/// messages. Returns at once: it never waits on the sidecar's boot.
pub(crate) fn spawn_prepared(
    prepared: PreparedCommand,
    on_progress: Option<crate::adapters::StartupProgress<'_>>,
) -> Result<StartedClaude, BridgeError> {
    let PreparedCommand { mut command, session_id, model, cwd, resumed, context_inventory, diagnostics } = prepared;
    if let Some(on_progress) = on_progress {
        on_progress(crate::adapters::StartupPhase::Spawning);
    }
    let spawned_at = std::time::Instant::now();
    let mut child = command.spawn().map_err(|e| {
        BridgeError::Invalid(format!(
            "Failed to launch the Claude Agent SDK sidecar via node: {e}"
        ))
    })?;
    if let Some(on_progress) = on_progress {
        // The sidecar is now booting the Claude Agent SDK. This launch never
        // waits on that boot — it hands the caller a reader and returns — so
        // `handshake` is the last phase Claude can honestly report. No
        // `session_open` follows: nothing here observes one, and the contract
        // is that an unobserved phase is not emitted rather than guessed.
        on_progress(crate::adapters::StartupPhase::Handshake);
    }
    let stderr_tail = crate::adapters::StderrTail::capture(&mut child);
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| BridgeError::Invalid("Claude stdin unavailable".into()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| BridgeError::Invalid("Claude stdout unavailable".into()))?;
    let writer = Arc::new(Mutex::new(stdin));
    let reader = BufReader::new(stdout);
    let mut startup_messages = vec![json!({
        "type": "system",
        "subtype": "session_ready",
        "session_id": session_id,
        "cwd": cwd,
        "model": model,
        "resumed": resumed,
    })];
    if !diagnostics.is_empty() {
        startup_messages.push(json!({
            "type": "system",
            "subtype": "capability_discovery",
            "diagnostics": diagnostics,
        }));
    }
    // Boundary named honestly: this is the fork plus the pipe handoff, not the
    // sidecar becoming usable, which this call never waits for.
    crate::process_ledger::log_spawn_to_ready("claude", "process_spawned", spawned_at);
    Ok(StartedClaude {
        runtime: ClaudeRuntime {
            writer,
            child,
            session_id,
            current_turn: Arc::new(Mutex::new(None)),
            context_inventory: Mutex::new(context_inventory),
            request_id: AtomicU64::new(1),
            stopped: false,
            stderr_tail,
            commit_rules: Mutex::new(None),
            held_frame: Mutex::new(None),
        },
        reader,
        startup_messages,
    })
}

fn prepare_isolated_claude_config(
    sandbox: &crate::worker_sandbox::ReadOnlySandbox,
) -> Result<PathBuf, BridgeError> {
    let isolated_root = sandbox.output_dir().join(".claude");
    std::fs::create_dir_all(&isolated_root)?;
    let Some(home) = std::env::var_os("HOME") else {
        return Ok(isolated_root);
    };
    crate::capability_projection::project_read_only_capabilities(
        crate::capability_projection::CapabilityHarness::Claude,
        &PathBuf::from(home),
        sandbox.output_dir(),
    )?;
    Ok(isolated_root)
}

fn claude_oauth_token() -> Result<Option<String>, BridgeError> {
    Ok(keychain_login()?.and_then(|login| login.pointer("/claudeAiOauth/accessToken").and_then(Value::as_str).map(str::to_owned)))
}

/// Claude Code's own login record from the Keychain, `None` without one.
#[cfg(target_os = "macos")]
pub(crate) fn keychain_login() -> Result<Option<Value>, BridgeError> {
    let output = Command::new("/usr/bin/security")
        .args([
            "find-generic-password",
            "-s",
            "Claude Code-credentials",
            "-w",
        ])
        .output()?;
    if !output.status.success() {
        return Ok(None);
    }
    serde_json::from_slice(&output.stdout).map(Some).map_err(|error| {
        BridgeError::Invalid(format!(
            "Claude Keychain credentials are invalid JSON: {error}"
        ))
    })
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn keychain_login() -> Result<Option<Value>, BridgeError> {
    Ok(None)
}

/// Whether Claude's own credential store holds a usable credential. A
/// presence check only — Bridge never reads the token value out of the
/// Keychain entry, only whether the entry exists.
pub fn auth_state() -> AuthState {
    auth_state_from_environment(
        std::env::var_os("HOME").map(PathBuf::from),
        &crate::capability_projection::CapabilityEnvironment::from_process(),
        claude_keychain_present(),
    )
}

#[cfg(test)]
pub(crate) fn auth_state_from_home(home: Option<PathBuf>, keychain: AuthState) -> AuthState {
    auth_state_from_environment(
        home,
        &crate::capability_projection::CapabilityEnvironment::default(),
        keychain,
    )
}

fn auth_state_from_environment(
    home: Option<PathBuf>,
    environment: &crate::capability_projection::CapabilityEnvironment,
    keychain: AuthState,
) -> AuthState {
    let file_present = home
        .map(|home| {
            crate::capability_projection::user_config_root(
                crate::capability_projection::CapabilityHarness::Claude,
                &home,
                environment,
            )
            .join(".credentials.json")
        })
        .is_some_and(|path| path.is_file());
    if file_present {
        return AuthState::SignedIn;
    }
    keychain
}

#[cfg(target_os = "macos")]
fn claude_keychain_present() -> AuthState {
    match Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", "Claude Code-credentials"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
    {
        Ok(status) if status.success() => AuthState::SignedIn,
        Ok(_) => AuthState::SignedOut,
        Err(_) => AuthState::Unknown,
    }
}

#[cfg(not(target_os = "macos"))]
fn claude_keychain_present() -> AuthState {
    AuthState::SignedOut
}

/// The write-mode label passed to the sidecar, which maps it to SDK permission
/// options (see `permissionOptions` in sidecar/claude-agent/index.mjs).
fn write_mode_label(mode: WriteMode) -> &'static str {
    match mode {
        WriteMode::Full => "Full",
        WriteMode::ReadOnly => "ReadOnly",
        WriteMode::Shared => "Shared",
        WriteMode::Isolated => "Isolated",
    }
}

/// The folder the sidecar and its runtime load from. A sandbox that hides the
/// checkout around it has to leave this readable.
pub(crate) fn sidecar_directory() -> Option<PathBuf> {
    sidecar_entry().ok()?.parent().map(Path::to_path_buf)
}

/// Locate the Claude Agent SDK sidecar entrypoint. Honours an explicit
/// `BRIDGE_CLAUDE_SIDECAR` override, then a bundled copy next to the executable
/// (production), then the in-repo path (development).
pub(crate) fn sidecar_entry() -> Result<PathBuf, BridgeError> {
    if let Ok(path) = std::env::var("BRIDGE_CLAUDE_SIDECAR") {
        let candidate = PathBuf::from(path);
        if candidate.exists() {
            return Ok(candidate);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        #[cfg(target_os = "linux")]
        if let Some(path) = crate::binary::linux_resource_path(
            &exe, "sidecar/claude-agent/index.mjs",
        ) {
            candidates.push(path);
        }
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("sidecar/claude-agent/index.mjs"));
            candidates.push(dir.join("../Resources/sidecar/claude-agent/index.mjs"));
        }
    }
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../sidecar/claude-agent/index.mjs"),
    );
    candidates
        .into_iter()
        .find(|candidate| candidate.exists())
        .ok_or_else(|| {
            BridgeError::Invalid(SIDECAR_MISSING.into())
        })
}

/// Query Claude Code's subscription usage via the headless `/usage` command.
/// This is a read-only, zero-cost account query (no turn, no quota). Returns a
/// `{ "rateLimits": { ... } }` snapshot shaped like the Codex payload so the UI
/// can render both providers uniformly, or None when nothing parses.
pub fn read_usage_snapshot(cwd: &str) -> Option<Value> {
    read_usage_from(&binary::resolve("claude")?, cwd, USAGE_CHECK_TIMEOUT)
}

/// Longer than a slow sign-in with many connectors needs, so only a process
/// that will never answer reaches it.
const USAGE_CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

fn read_usage_from(binary: &Path, cwd: &str, timeout: std::time::Duration) -> Option<Value> {
    // Headless `/usage` only includes the "% used" windows once its network fetch
    // resolves, which is racy. Retry a few times; the frontend keeps the last good
    // snapshot, so returning None just means "no fresh windows this poll". A probe
    // that hung or was stopped by shutdown would only do the same again.
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(1200));
        }
        match read_usage_once(binary, cwd, timeout) {
            Ok(Some(snapshot)) => return Some(snapshot),
            Ok(None) => {}
            Err(reason) => {
                eprintln!("bridge: the Claude usage check was given up: {reason}");
                return None;
            }
        }
    }
    None
}

fn read_usage_once(binary: &Path, cwd: &str, timeout: std::time::Duration) -> Result<Option<Value>, String> {
    let mut command = Command::new(binary);
    command
        .args(["-p", "/usage", "--output-format", "json"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let stdout = crate::provider_usage::probe_output(&mut command, timeout)?;
    let Some(parsed) = parse_json_object(&stdout) else { return Ok(None) };
    if parsed["is_error"] == true {
        return Ok(None);
    }
    let Some(text) = parsed["result"].as_str() else { return Ok(None) };
    let rate_limits = parse_usage_text(text);
    let empty = rate_limits.as_object().is_none_or(|map| map.is_empty());
    Ok((!empty).then(|| json!({ "rateLimits": rate_limits })))
}

/// Lets one usage check run at a time. Its answer goes to every listener, so a
/// second request during a check has nothing to add.
#[derive(Default)]
struct UsageCheckGate(std::sync::atomic::AtomicBool);

pub(crate) struct UsageCheck<'a>(&'a UsageCheckGate);

impl UsageCheckGate {
    fn enter(&self) -> Option<UsageCheck<'_>> {
        (!self.0.swap(true, Ordering::SeqCst)).then_some(UsageCheck(self))
    }
}

impl Drop for UsageCheck<'_> {
    fn drop(&mut self) {
        self.0 .0.store(false, Ordering::SeqCst);
    }
}

/// A turn to check Claude's usage, or None while another check is running.
pub(crate) fn begin_usage_check() -> Option<UsageCheck<'static>> {
    static GATE: UsageCheckGate = UsageCheckGate(std::sync::atomic::AtomicBool::new(false));
    GATE.enter()
}

/// Best-effort extraction of the single JSON object printed by `--output-format json`.
fn parse_json_object(stdout: &str) -> Option<Value> {
    if let Ok(value) = serde_json::from_str::<Value>(stdout.trim()) {
        return Some(value);
    }
    let start = stdout.find('{')?;
    let end = stdout.rfind('}')?;
    serde_json::from_str::<Value>(&stdout[start..=end]).ok()
}

/// Parse Claude's `/usage` report into labeled rate-limit windows. Lines look like:
/// `Current session: 38% used · resets Jul 13 at 7:09pm (Asia/Calcutta)`
fn parse_usage_text(text: &str) -> Value {
    let mut map = serde_json::Map::new();
    let mut order = 1usize;
    for raw in text.lines() {
        let line = raw.trim();
        if !line.contains("% used") {
            continue;
        }
        let Some(colon) = line.find(':') else {
            continue;
        };
        let head = line[..colon].trim();
        let rest = &line[colon + 1..];
        let Some(percent_pos) = rest.find('%') else {
            continue;
        };
        let digits: String = rest[..percent_pos]
            .chars()
            .rev()
            .take_while(|character| character.is_ascii_digit())
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        let Ok(percent) = digits.parse::<i64>() else {
            continue;
        };
        let resets = rest.find("resets").map(|index| {
            let mut phrase = rest[index..].trim().to_string();
            if let Some(timezone) = phrase.rfind(" (") {
                phrase.truncate(timezone);
            }
            phrase.trim().to_string()
        });
        let label = classify_usage_label(head);
        let key = format!("{order}_{}", label.to_lowercase().replace(' ', "_"));
        let mut window = serde_json::Map::new();
        window.insert("label".into(), json!(label));
        window.insert("usedPercent".into(), json!(percent));
        if let Some(resets) = resets.filter(|value| !value.is_empty()) {
            window.insert("resetsLabel".into(), json!(resets));
        }
        map.insert(key, Value::Object(window));
        order += 1;
    }
    Value::Object(map)
}

fn classify_usage_label(head: &str) -> String {
    let lower = head.to_lowercase();
    if lower.contains("session") {
        return "Session".into();
    }
    if let Some(open) = head.find('(') {
        let close = head.rfind(')').unwrap_or(head.len());
        let inside = head[open + 1..close].trim();
        if inside.to_lowercase().contains("all models") {
            return "Week".into();
        }
        if !inside.is_empty() {
            return inside.to_string();
        }
    }
    if lower.contains("week") {
        return "Week".into();
    }
    head.to_string()
}

pub fn supports_native_resume() -> bool {
    node_executable().is_some() && sidecar_entry().is_ok()
}

/// The `commit_rules` frame to write, given the one last written: none when
/// the list is unchanged, or empty and never sent (the sidecar starts with
/// no rules). An emptied list is sent, so the hook stops citing old rules.
fn commit_rules_frame(last: Option<&str>, rules: &[Value]) -> Option<(Value, String)> {
    let frame = json!({ "type": "commit_rules", "rules": rules });
    let encoded = frame.to_string();
    if last == Some(encoded.as_str()) || (last.is_none() && rules.is_empty()) {
        return None;
    }
    Some((frame, encoded))
}

/// The stream-json user frame for a turn: one text block, then one Anthropic
/// image block per attachment, in order. Pure so the exact wire bytes are
/// unit-testable without a provider process.
fn user_turn_frame(
    text: &str,
    context: TurnContext<'_>,
    images: &[bridge_protocol::messages::TurnImage],
) -> serde_json::Value {
    let mut content = Vec::with_capacity(1 + images.len());
    // Bridge's own words first, as their own blocks, so they are never folded
    // into the user's text. This is the tail delivery that lets the compiled
    // prompt — Claude's `systemPrompt.append`, and therefore the head of the
    // cached prefix — stay byte-stable across restarts.
    content.extend(
        context
            .entries()
            .map(|entry| json!({"type": "text", "text": entry.value})),
    );
    content.push(json!({"type": "text", "text": text}));
    content.extend(images.iter().map(|image| {
        json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": image.media_type,
                "data": image.base64_data,
            }
        })
    }));
    json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": content
        }
    })
}

impl ClaudeRuntime {
    fn terminate(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        let _ = crate::adapters::terminate_process_group(self.child.id());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
    pub fn start_turn(&self, text: &str, context: TurnContext<'_>) -> Result<(), BridgeError> {
        self.start_turn_with_images(text, context, &[])
    }

    /// Start a turn whose user message carries image attachments beside the
    /// text. The stream-json input frame already speaks Anthropic content
    /// blocks, so an image is a `{"type":"image"}` block with a base64
    /// source — the sidecar forwards blocks untouched.
    pub fn start_turn_with_images(
        &self,
        text: &str,
        context: TurnContext<'_>,
        images: &[bridge_protocol::messages::TurnImage],
    ) -> Result<(), BridgeError> {
        let turn_id = format!("turn-{}", self.request_id.fetch_add(1, Ordering::Relaxed));
        *self.current_turn.lock().unwrap() = Some(turn_id.clone());
        write_value(&self.writer, &user_turn_frame(text, context, images))?;
        let (mcp_names, plugin_names) = {
            let inventory = self.context_inventory.lock().unwrap();
            let catalog = inventory
                .iter()
                .find(|item| item.scope == ContextInventoryScope::Catalog);
            let names = |class| {
                catalog
                    .and_then(|item| {
                        item.observations
                            .iter()
                            .find(|observation| observation.segment_class == class)
                    })
                    .map(|observation| observation.names.clone())
                    .unwrap_or_default()
            };
            (
                names(ContextSegmentClass::McpDynamicTools),
                names(ContextSegmentClass::SkillsPlugins),
            )
        };
        crate::context_inventory::record_runtime_inventory(
            &self.context_inventory,
            [claude_turn_presented_inventory(
                ContextLifecyclePhase::PerTurn,
                &mcp_names,
                &plugin_names,
            )?],
        );
        Ok(())
    }

    pub fn interrupt(&self) -> Result<(), BridgeError> {
        let request_id = format!("irq-{}", self.request_id.fetch_add(1, Ordering::Relaxed));
        write_value(
            &self.writer,
            &json!({
                "type": "control_request",
                "request_id": request_id,
                "request": {"subtype": "interrupt"}
            }),
        )
    }

    pub fn respond(&self, request_id: Value, decision: &str) -> Result<(), BridgeError> {
        // `decision` keeps the duration the person chose. The sidecar uses it to
        // attach the SDK's scoped permission update for "Allow for session";
        // collapsing both accepts to the same frame made that button a one-shot.
        write_value(&self.writer, &approval_response(request_id, decision))
    }
}

/// The `control_response` frame for one approval decision.
fn approval_response(request_id: Value, decision: &str) -> Value {
    let behavior = match decision {
        "accept" | "acceptForSession" => "allow",
        _ => "deny",
    };
    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": {"behavior": behavior, "decision": decision}
        }
    })
}

/// The `control_response` that answers an `AskUserQuestion` prompt.
///
/// `reply` carries `answers` (question text → chosen label, several joined
/// with ", " the way Claude Code joins a multi-select) and optional
/// `annotations`. The sidecar folds both into the tool's `updatedInput`, which
/// is how the SDK expects a host to answer this tool; a bare allow would run
/// it with no answers at all.
fn question_response(request_id: Value, reply: &Value) -> Value {
    let mut response = json!({"behavior": "allow", "decision": "accept"});
    response["answers"] = reply.get("answers").cloned().unwrap_or_else(|| json!({}));
    if let Some(annotations) = reply.get("annotations").filter(|value| value.as_object().is_some_and(|map| !map.is_empty())) {
        response["annotations"] = annotations.clone();
    }
    json!({
        "type": "control_response",
        "response": {"subtype": "success", "request_id": request_id, "response": response}
    })
}

/// A declined `AskUserQuestion`: the tool is denied with a message Claude
/// reads as the person choosing not to answer, not as silence.
fn question_decline(request_id: Value) -> Value {
    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": {
                "behavior": "deny",
                "decision": "decline",
                "message": "The user declined to answer these questions. Ask how they want to proceed instead of assuming defaults."
            }
        }
    })
}

/// The `/compact` line a harness reads off its input stream.
///
/// A blank focus is dropped rather than sent as a trailing space, so a bare
/// `/compact` and `/compact "   "` are the same request.
fn compact_command(focus: Option<&str>) -> String {
    match focus.map(str::trim).filter(|value| !value.is_empty()) {
        Some(focus) => format!("/compact {focus}"),
        None => "/compact".into(),
    }
}

impl AdapterRuntime for ClaudeRuntime {
    fn process_id(&self) -> u32 {
        self.child.id()
    }
    fn provider_session_id(&self) -> &str {
        &self.session_id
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
    /// See `sidecar/claude-agent/mcp-call.mjs`: the sidecar sends the SDK's
    /// `mcp_call` control request, with the briefing gate applied.
    fn call_tool(&self, id: &str, tool: &str, arguments: &Value) -> Result<(), BridgeError> {
        write_value(&self.writer, &mcp_call_frame(id, tool, arguments))
    }
    fn app_control(&self, id: &str, request: &Value) -> Result<(), BridgeError> {
        write_value(&self.writer, &serde_json::json!({"type": "app_control", "id": id, "request": request}))
    }
    /// See `sidecar/claude-agent/commit-rules.mjs`: the sidecar keeps the
    /// list for its `git commit` and `gh pr create` hook.
    fn set_commit_rules(&self, rules: &[Value]) -> Result<(), BridgeError> {
        let mut last = self.commit_rules.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some((frame, encoded)) = commit_rules_frame(last.as_deref(), rules) else {
            return Ok(());
        };
        write_value(&self.writer, &frame)?;
        *last = Some(encoded);
        Ok(())
    }
    /// See `sidecar/claude-agent/session-frame.mjs`: the sidecar keeps the
    /// frame for its compaction hook. A process that resumed the thread has
    /// not seen the message that carried it.
    fn hold_session_frame(&self, frame: &str) -> Result<(), BridgeError> {
        let mut last = self.held_frame.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if last.as_deref() == Some(frame) {
            return Ok(());
        }
        write_value(&self.writer, &json!({ "type": "session_frame", "text": frame }))?;
        *last = Some(frame.to_owned());
        Ok(())
    }
    /// The streaming-input frame is an array of content blocks, so Bridge's
    /// trusted context rides as its own blocks ahead of the user's text —
    /// the tail channel that keeps `systemPrompt.append` byte-stable.
    fn send_turn_with_context(
        &self,
        text: &str,
        context: TurnContext<'_>,
    ) -> Result<(), BridgeError> {
        self.start_turn(text, context)
    }
    /// Claude Code reads slash commands off its own input stream, and its
    /// `/compact` takes a focus instruction.
    fn native_compaction(&self) -> crate::adapters::NativeCompaction {
        crate::adapters::NativeCompaction::WithFocus
    }
    /// The command travels as an ordinary user frame: the streaming-input
    /// `query()` the sidecar feeds is exactly where the SDK expects to find a
    /// slash command, which is why this needs no control channel of its own.
    fn compact_native(&self, focus: Option<&str>) -> Result<(), BridgeError> {
        self.send_turn(&compact_command(focus))
    }
    /// Vision-capable transport: the SDK message content is a content-block
    /// array, so image blocks ride beside text natively.
    fn supports_images(&self) -> bool {
        true
    }
    fn send_turn_with_images(
        &self,
        text: &str,
        context: TurnContext<'_>,
        images: &[bridge_protocol::messages::TurnImage],
    ) -> Result<(), BridgeError> {
        self.start_turn_with_images(text, context, images)
    }
    /// The sidecar feeds one long-lived streaming-input `query()`, so a user
    /// message written while a turn is running is picked up by that turn — the
    /// SDK's own steering path — instead of starting a competing one.
    fn supports_active_turn_steering(&self) -> bool {
        true
    }
    fn interrupt(&self) -> Result<(), BridgeError> {
        ClaudeRuntime::interrupt(self)
    }
    fn stop_subagent(&self, provider_id: &str, _turn_id: Option<&str>) -> Result<(), BridgeError> {
        write_value(&self.writer, &json!({"type":"stop_task","task_id":provider_id}))
    }
    fn stop_background_task(&self, task: &crate::adapters::BackgroundTaskTarget) -> Result<(), BridgeError> {
        write_value(&self.writer, &stop_background_task_frame(task))
    }
    fn stop_background_task_request(&self, task: &crate::adapters::BackgroundTaskTarget) -> Option<crate::adapters::InterruptRequest> {
        let writer = self.writer.clone();
        let frame = stop_background_task_frame(task);
        Some(Box::new(move || write_value(&writer, &frame)))
    }
    fn interrupt_request(&self) -> Option<crate::adapters::InterruptRequest> {
        let writer = self.writer.clone();
        let request = json!({"type":"control_request","request_id":format!("irq-{}", self.request_id.fetch_add(1, Ordering::Relaxed)),"request":{"subtype":"interrupt"}});
        Some(Box::new(move || write_value(&writer, &request)))
    }
    fn respond(&self, request_id: Value, decision: &str) -> Result<(), BridgeError> {
        ClaudeRuntime::respond(self, request_id, decision)
    }
    fn answer_question(&self, request_id: Value, answers: Value) -> Result<(), BridgeError> {
        write_value(&self.writer, &question_response(request_id, &answers))
    }
    fn reject_question(&self, request_id: Value) -> Result<(), BridgeError> {
        write_value(&self.writer, &question_decline(request_id))
    }
    fn failure_context(&mut self) -> Option<String> {
        crate::adapters::process_failure_context(&mut self.child, &self.stderr_tail)
    }
    fn stop(&mut self, _reason: ShutdownReason) {
        self.terminate();
    }
}

/// The connector list a sidecar session is handed explicitly.
///
/// A chat session gets none. Claude Code already loads every claude.ai
/// connector natively, with the account's own sign-in. A copy handed through
/// `options.mcpServers` is a separate, SDK-scoped instance that never shares
/// that sign-in: the CLI reports it as needing authentication, re-attaches it
/// on every turn, and gives it a 30-second handshake window before the turn may
/// start — a flat 30 seconds of silence after every Send, even for connectors
/// `mcp list` calls connected. Only a briefing run keeps the explicit list: it
/// runs under `strictMcpConfig`, so the declared servers are the only ones it
/// can reach at all.
///
/// `bridge_server` is Bridge's own server, passed only for interactive chats; it
/// never joins a briefing's list.
fn sidecar_mcp_servers(
    briefing: bool,
    discovered: &std::collections::BTreeMap<String, Value>,
    bridge_server: Option<&crate::mcp_apps::ServerLaunch>,
) -> std::collections::BTreeMap<String, Value> {
    if briefing {
        return discovered.clone();
    }
    bridge_server
        .map(|launch| launch.claude_entries().into_iter().collect())
        .unwrap_or_default()
}

pub(crate) fn claude_context_inventory(
    lifecycle_phase: ContextLifecyclePhase,
    configuration: &crate::marketplace::ClaudeSdkConfiguration,
) -> Result<Vec<AdapterContextInventory>, BridgeError> {
    let mcp_names = configuration
        .mcp_servers
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    let plugin_names = configuration.plugins.clone();
    let catalog = AdapterContextInventory::new(
        "claude",
        ContextInventoryScope::Catalog,
        lifecycle_phase,
        vec![
            ContextSegmentObservation::unavailable_with_names(
                ContextSegmentClass::ProviderBaseInstructions,
                ["claude_code"],
                "Claude Agent SDK identifies the provider preset but does not expose its instruction bytes or tokens",
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::ToolSchemas,
                "Claude Agent SDK does not expose the provider-owned tool schemas compiled for the query",
            ),
            ContextSegmentObservation::unavailable_with_names(
                ContextSegmentClass::McpDynamicTools,
                &mcp_names,
                "Claude CLI discovery found these connected native servers, but the SDK does not expose which generated tools were actually presented",
            ),
            ContextSegmentObservation::measured(
                ContextSegmentClass::SkillsPlugins,
                &plugin_names,
                ContextObservedSize::bounded(Some(plugin_names.len() as u64), None, None),
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::AgentDefinitions,
                "Claude Agent SDK does not expose provider-owned agent definitions compiled for the query",
            ),
        ],
    )?;
    Ok(vec![
        catalog,
        claude_turn_presented_inventory(lifecycle_phase, &mcp_names, &plugin_names)?,
    ])
}

fn claude_turn_presented_inventory(
    lifecycle_phase: ContextLifecyclePhase,
    mcp_names: &[String],
    plugin_names: &[String],
) -> Result<AdapterContextInventory, BridgeError> {
    AdapterContextInventory::new(
        "claude",
        ContextInventoryScope::TurnPresented,
        lifecycle_phase,
        vec![
            ContextSegmentObservation::unavailable_with_names(
                ContextSegmentClass::ProviderBaseInstructions,
                ["claude_code"],
                "The claude_code preset is selected for this query, but the SDK does not expose the provider-owned bytes presented to the turn",
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::ToolSchemas,
                "The SDK does not report the provider-owned tool schemas actually presented to this turn",
            ),
            ContextSegmentObservation::unavailable_with_names(
                ContextSegmentClass::McpDynamicTools,
                mcp_names,
                "Configured MCP servers are known, but the SDK does not report which generated tools are actually presented to this turn",
            ),
            ContextSegmentObservation::unavailable_with_names(
                ContextSegmentClass::SkillsPlugins,
                plugin_names,
                "Configured plugins are known, but the SDK does not report their actual per-turn context contribution",
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::AgentDefinitions,
                "The SDK does not report provider-owned agent definitions actually presented to this turn",
            ),
        ],
    )
}

impl Drop for ClaudeRuntime {
    fn drop(&mut self) {
        self.terminate();
    }
}

/// The installed Claude Agent SDK's own version, from its package manifest.
/// The managed payload wins when present, then the bundled sidecar — the same
/// order the sidecar uses to resolve the module it imports.
fn installed_sdk_version() -> Option<String> {
    sdk_version_with(managed_sdk_module())
}

fn sdk_version_with(managed_module: Option<PathBuf>) -> Option<String> {
    let package_manifest = managed_module
        .and_then(|module| Some(module.parent()?.join("package.json")))
        .filter(|manifest| manifest.is_file())
        .or_else(|| {
            let entry = sidecar_entry().ok()?;
            let manifest = entry
                .parent()?
                .join("node_modules/@anthropic-ai/claude-agent-sdk/package.json");
            manifest.is_file().then_some(manifest)
        })?;
    sdk_version_from_manifest(&package_manifest)
}

fn sdk_version_from_manifest(manifest: &Path) -> Option<String> {
    let parsed: Value = serde_json::from_str(&std::fs::read_to_string(manifest).ok()?).ok()?;
    let version = parsed.get("version")?.as_str()?.trim();
    (!version.is_empty()).then(|| version.to_owned())
}

/// The first Agent SDK whose `mcp_call` takes `check_permissions` (Claude Code
/// runs the briefing gate on the call, as for a model's own call) and
/// `result_not_for_model`. 0.3.284 has `mcp_call` without either.
const DIRECT_TOOL_CALL_MIN_SDK: (u64, u64, u64) = (0, 3, 322);

/// Whether the installed SDK can run an approved tool call with no model turn.
/// Decided before anything is sent; an older payload keeps the hidden turn.
pub(crate) fn supports_direct_tool_calls() -> bool {
    sdk_supports_direct_tool_calls(installed_sdk_version().as_deref())
}

fn sdk_supports_direct_tool_calls(version: Option<&str>) -> bool {
    version
        .and_then(release_version)
        .is_some_and(|version| version >= DIRECT_TOOL_CALL_MIN_SDK)
}

/// `major.minor.patch`, ignoring build metadata. A pre-release is refused: it
/// may predate the feature its release number promises.
fn release_version(version: &str) -> Option<(u64, u64, u64)> {
    let version = version.trim().split('+').next()?;
    if version.contains('-') {
        return None;
    }
    let mut parts = version.split('.');
    let parsed = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(parsed)
}

fn mcp_call_frame(id: &str, tool: &str, arguments: &Value) -> Value {
    json!({"type": "mcp_call", "id": id, "tool": tool, "arguments": arguments})
}

/// The managed Claude SDK module to import, if a managed payload is installed.
///
/// Derived from the payload's receipt entrypoint — the platform binary — by
/// walking back to the payload root, so the module and the binary always come
/// from the same installation.
pub fn managed_sdk_module() -> Option<PathBuf> {
    sdk_module_beside(&crate::managed_runtime::managed_entrypoint("claude")?)
}

fn sdk_module_beside(entrypoint: &Path) -> Option<PathBuf> {
    let payload_root = entrypoint
        .components()
        .collect::<Vec<_>>()
        .iter()
        // rposition, not position: the managed root itself may sit under a path
        // containing `node_modules`, and taking the first boundary would re-root
        // onto an unrelated project's SDK.
        .rposition(|component| component.as_os_str() == "node_modules")
        .map(|index| entrypoint.components().take(index).collect::<PathBuf>())?;
    let module = payload_root.join(crate::managed_runtime::claude_sdk_module());
    module.is_file().then_some(module)
}

/// The oldest Node major the Agent SDK sidecar runs on.
const MINIMUM_NODE_MAJOR: u64 = 18;

pub(crate) const SIDECAR_MISSING: &str = "Claude Agent SDK sidecar not found (set BRIDGE_CLAUDE_SIDECAR or ship sidecar/claude-agent/index.mjs next to the app)";
pub(crate) const NODE_MISSING: &str = "Claude Code needs Node.js 18 or newer. No node was found on PATH.";

pub(crate) fn node_unreadable_message(node: &Path) -> String {
    format!("Claude Code needs Node.js 18 or newer. Bridge could not read the version of the node at {}.", node.display())
}

pub(crate) fn node_too_old_message(node: &Path, version: &str) -> String {
    format!("Claude Code needs Node.js 18 or newer. The node at {} is {version}.", node.display())
}

/// The `node` every Claude process runs under: chats, resume, model discovery,
/// the usage probe, and the availability check. One resolver, so the check
/// describes the executable that will run.
pub(crate) fn node_executable() -> Option<PathBuf> {
    binary::resolve("node")
}

/// Whether Claude can start, and the version to report, decided once.
pub fn availability() -> crate::agent_availability::AgentAvailability {
    availability_from(
        sidecar_entry().map_err(|error| error.to_string()),
        || sdk_version_with(crate::managed_runtime::shown_entrypoint("claude").as_deref().and_then(sdk_module_beside)),
        node_executable(),
        node_version,
    )
}

/// [`availability`] with its inputs passed in. Checks stop at the first
/// failure: the sidecar, then `node` present, readable, and 18 or newer.
/// Sign-in is not checked; that is `auth_state`.
pub(crate) fn availability_from(
    sidecar: Result<PathBuf, String>,
    sdk_version: impl FnOnce() -> Option<String>,
    node: Option<PathBuf>,
    node_version: impl FnOnce(&Path) -> Option<String>,
) -> crate::agent_availability::AgentAvailability {
    use crate::agent_availability::AgentAvailability;
    if let Err(reason) = sidecar {
        return AgentAvailability::blocked(reason, None);
    }
    // The version is the certification subject: the Agent SDK actually
    // installed. The Node string is only the fallback for an install whose SDK
    // package cannot be read, where staying uncertified is the right reading.
    let sdk = sdk_version();
    let Some(node) = node else {
        return AgentAvailability::blocked(NODE_MISSING, sdk);
    };
    let Some((node_version, major)) = node_version(&node).and_then(|version| node_major(&version).map(|major| (version, major))) else {
        return AgentAvailability::blocked(node_unreadable_message(&node), sdk);
    };
    let version = sdk.or_else(|| Some(format!("Agent SDK (Node {node_version})")));
    if major < MINIMUM_NODE_MAJOR {
        return AgentAvailability::blocked(node_too_old_message(&node, &node_version), version);
    }
    AgentAvailability::ready(version)
}

/// The major of `node --version` output (`v22.3.0`, `v18.0.0-pre`), as a
/// number. `None` when the output does not start with one.
fn node_major(version: &str) -> Option<u64> {
    let digits: String = version.trim().strip_prefix('v').unwrap_or(version.trim()).chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

fn node_probe() -> &'static binary::VersionCache {
    static PROBE: std::sync::OnceLock<binary::VersionCache> = std::sync::OnceLock::new();
    PROBE.get_or_init(binary::VersionCache::default)
}

fn node_version(node: &Path) -> Option<String> {
    node_version_with(node_probe(), node, probe_node_version)
}

pub(crate) fn node_version_with(memo: &binary::VersionCache, node: &Path, probe: impl FnOnce(&Path) -> Option<String>) -> Option<String> {
    memo.read_with(node, probe)
}

/// Invalidate even an in-flight probe when setup asks to check Node again.
pub(crate) fn forget_node_version() {
    node_probe().clear();
}

/// Run `<node> --version`, bounded at ten seconds.
pub(crate) fn probe_node_version(node: &Path) -> Option<String> {
    let mut command = Command::new(node);
    command.arg("--version").env_remove("NODE_OPTIONS");
    binary::hydrate_command_path(&mut command);
    let output = crate::git::command_output_deadline(&mut command, std::time::Duration::from_secs(10)).ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// The sidecar stops a background process with the same SDK call a
/// subagent Stop uses, but reports a refusal as the process's own failure.
fn stop_background_task_frame(task: &crate::adapters::BackgroundTaskTarget) -> Value {
    json!({"type":"stop_background_task","task_id":task.provider_id})
}

fn write_value(writer: &Arc<Mutex<ChildStdin>>, value: &Value) -> Result<(), BridgeError> {
    let mut writer = lock_writer(writer, "Claude")?;
    serde_json::to_writer(&mut *writer, value)
        .map_err(|e| BridgeError::Invalid(format!("Cannot encode Claude request: {e}")))?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context_inventory::ContextObservationProvenance;
    #[test]
    fn compact_forwards_the_focus_on_the_input_stream() {
        // The SDK reads slash commands off the same streaming-input query that
        // carries user turns, which is why forwarding needs no control frame.
        assert_eq!(compact_command(None), "/compact");
        assert_eq!(compact_command(Some("the auth refactor")), "/compact the auth refactor");
        // A blank focus is the same request as no focus, not a trailing space.
        assert_eq!(compact_command(Some("   ")), "/compact");
        assert_eq!(compact_command(Some("")), "/compact");
        // Surrounding whitespace is the user's typing, not part of the focus.
        assert_eq!(compact_command(Some("  keep the failing test  ")), "/compact keep the failing test");
    }

    #[test]
    fn poisoned_writer_is_a_typed_adapter_error() {
        let writer = Mutex::new(());
        let _ = std::panic::catch_unwind(|| {
            let _guard = writer.lock().unwrap();
            panic!("provider thread failed");
        });
        assert!(matches!(
            lock_writer(&writer, "Claude"),
            Err(BridgeError::Adapter(_))
        ));
    }

    #[test]
    fn a_control_response_preserves_the_chosen_grant_duration() {
        for (decision, behavior) in [
            ("accept", "allow"),
            ("acceptForSession", "allow"),
            ("decline", "deny"),
            ("cancel", "deny"),
        ] {
            let frame = approval_response(json!("root-permission-1"), decision);
            assert_eq!(frame["type"], "control_response");
            assert_eq!(frame["response"]["request_id"], "root-permission-1");
            assert_eq!(frame["response"]["response"]["behavior"], behavior);
            assert_eq!(
                frame["response"]["response"]["decision"], decision,
                "the sidecar needs the duration, not only the behavior"
            );
        }
    }

    #[test]
    fn a_question_answer_rides_the_control_channel_as_answers() {
        let frame = question_response(
            json!("root-permission-3"),
            &json!({"answers": {"Which database?": "Postgres"}, "annotations": {"Which database?": {"preview": "pg"}}}),
        );
        assert_eq!(frame["type"], "control_response");
        assert_eq!(frame["response"]["request_id"], "root-permission-3");
        assert_eq!(frame["response"]["response"]["behavior"], "allow");
        assert_eq!(frame["response"]["response"]["answers"]["Which database?"], "Postgres");
        assert_eq!(frame["response"]["response"]["annotations"]["Which database?"]["preview"], "pg");
        let bare = question_response(json!("r"), &json!({"answers": {"Q?": "A"}, "annotations": {}}));
        assert!(bare["response"]["response"].get("annotations").is_none());

        let declined = question_decline(json!("root-permission-3"));
        assert_eq!(declined["response"]["response"]["behavior"], "deny");
        assert!(declined["response"]["response"]["message"].as_str().unwrap().contains("declined"));
    }

    #[test]
    fn chat_sessions_get_no_explicit_connectors_but_briefings_keep_theirs() {
        // An SDK-scoped connector copy never shares the account sign-in and
        // costs every turn a 30-second handshake timeout; the CLI already
        // loads the same connectors natively for a chat. A briefing runs under
        // strictMcpConfig and would otherwise reach nothing.
        let discovered = std::collections::BTreeMap::from([(
            "claude.ai Notion".to_string(),
            json!({"type": "http", "url": "https://mcp.example/notion"}),
        )]);
        assert!(sidecar_mcp_servers(false, &discovered, None).is_empty());
        assert_eq!(sidecar_mcp_servers(true, &discovered, None), discovered);
    }

    fn bridge_server_launch() -> crate::mcp_apps::ServerLaunch {
        crate::mcp_apps::ServerLaunch {
            command: std::path::PathBuf::from("/Applications/Bridge.app/Contents/MacOS/bridged"),
            args: vec![crate::mcp_apps::HELPER_FLAG.to_owned()],
            env: Vec::new(),
            org: false,
        }
    }

    #[test]
    fn claude_chat_sessions_get_the_bridge_server() {
        let discovered = std::collections::BTreeMap::from([(
            "claude.ai Notion".to_string(),
            json!({"type": "http", "url": "https://mcp.example/notion"}),
        )]);
        let servers = sidecar_mcp_servers(false, &discovered, Some(&bridge_server_launch()));
        assert_eq!(servers.keys().collect::<Vec<_>>(), vec!["bridge"]);
        assert_eq!(servers["bridge"]["type"], "stdio");
        assert_eq!(servers["bridge"]["args"][0], crate::mcp_apps::HELPER_FLAG);
    }

    #[test]
    fn claude_workers_and_briefings_do_not_get_the_bridge_server() {
        let discovered = std::collections::BTreeMap::from([(
            "claude.ai Notion".to_string(),
            json!({"type": "http", "url": "https://mcp.example/notion"}),
        )]);
        // A briefing's list is exactly its discovered connectors.
        assert_eq!(sidecar_mcp_servers(true, &discovered, Some(&bridge_server_launch())), discovered);
        // Workers never resolve a launch: the attach rule refuses them first.
        assert!(!crate::mcp_apps::attaches_to(false, Some(WriteMode::Isolated), None, None));
        assert!(!crate::mcp_apps::attaches_to(false, Some(WriteMode::Shared), None, None));
    }

    #[test]
    fn claude_context_inventory_covers_start_resume_and_per_turn() {
        let secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
        let configuration = crate::marketplace::ClaudeSdkConfiguration {
            plugins: vec![format!("plugin-{secret}")],
            mcp_servers: std::collections::BTreeMap::from([(
                format!("server-{secret}"),
                json!({"type": "http", "url": "http://127.0.0.1"}),
            )]),
            connector_health: Default::default(),
            diagnostics: Vec::new(),
        };
        for phase in [ContextLifecyclePhase::Start, ContextLifecyclePhase::Resume] {
            let inventories = claude_context_inventory(phase, &configuration).unwrap();
            assert_eq!(inventories.len(), 2);
            let catalog = inventories
                .iter()
                .find(|item| item.scope == ContextInventoryScope::Catalog)
                .unwrap();
            let mcp = catalog
                .observations
                .iter()
                .find(|observation| observation.segment_class == ContextSegmentClass::McpDynamicTools)
                .unwrap();
            assert!(matches!(mcp.provenance, ContextObservationProvenance::Unavailable { .. }));
            let plugins = catalog
                .observations
                .iter()
                .find(|observation| observation.segment_class == ContextSegmentClass::SkillsPlugins)
                .unwrap();
            assert!(matches!(plugins.provenance, ContextObservationProvenance::Measured { .. }));
            assert!(mcp.names.iter().chain(&plugins.names).all(|name| !name.contains(secret)));
        }
        let per_turn = claude_turn_presented_inventory(
            ContextLifecyclePhase::PerTurn,
            &["configured-server".into()],
            &["configured-plugin".into()],
        )
        .unwrap();
        assert_eq!(per_turn.scope, ContextInventoryScope::TurnPresented);
        assert!(per_turn.observations.iter().all(|observation| matches!(
            observation.provenance,
            ContextObservationProvenance::Unavailable { .. }
        )));
    }

    #[cfg(unix)]
    fn fake_claude(directory: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = directory.join("claude");
        std::fs::write(&path, format!("#!/bin/sh\necho $$ >> \"$(dirname \"$0\")/pids\"\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    fn started(directory: &Path) -> Vec<i32> {
        let pids = std::fs::read_to_string(directory.join("pids")).unwrap();
        pids.lines().map(|pid| pid.parse().unwrap()).collect()
    }

    #[test]
    #[cfg(unix)]
    fn a_usage_check_that_never_answers_is_stopped_and_not_repeated() {
        let directory = tempfile::tempdir().unwrap();
        let claude = fake_claude(directory.path(), "sleep 60 &\necho $! >> \"$(dirname \"$0\")/pids\"\nwait");
        let cwd = directory.path().to_string_lossy();
        assert!(read_usage_from(&claude, &cwd, std::time::Duration::from_secs(2)).is_none());
        let pids = started(directory.path());
        assert_eq!(pids.len(), 2, "one check and the child it started: {pids:?}");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while pids.iter().any(|pid| unsafe { libc::kill(*pid, 0) } == 0) {
            assert!(std::time::Instant::now() < deadline, "a process outlived its check: {pids:?}");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_usage_check_without_windows_is_asked_again() {
        let directory = tempfile::tempdir().unwrap();
        let claude = fake_claude(
            directory.path(),
            r#"if [ "$(wc -l < "$(dirname "$0")/pids")" -lt 2 ]; then echo '{"result":"Loading"}'; else echo '{"result":"Current session: 38% used"}'; fi"#,
        );
        let cwd = directory.path().to_string_lossy();
        let usage = read_usage_from(&claude, &cwd, std::time::Duration::from_secs(20)).unwrap();
        assert_eq!(usage["rateLimits"]["1_session"]["usedPercent"], 38);
        assert_eq!(started(directory.path()).len(), 2);
    }

    #[test]
    fn only_one_usage_check_runs_at_a_time() {
        let gate = UsageCheckGate::default();
        let first = gate.enter().expect("nothing is running");
        assert!(gate.enter().is_none(), "a second check must wait for the first");
        drop(first);
        assert!(gate.enter().is_some(), "a finished check lets the next one run");
    }

    #[test]
    fn parses_claude_usage_report_into_labeled_windows() {
        let text = "You are currently using your subscription to power your Claude Code usage\n\n\
            Current session: 38% used · resets Jul 13 at 7:09pm (Asia/Calcutta)\n\
            Current week (all models): 60% used · resets Jul 14 at 3:29am (Asia/Calcutta)\n\
            Current week (Fable): 81% used · resets Jul 14 at 3:29am (Asia/Calcutta)\n\n\
            What's contributing to your limits usage?";
        let value = parse_usage_text(text);
        let map = value.as_object().unwrap();
        assert_eq!(map.len(), 3);
        assert_eq!(map["1_session"]["label"], "Session");
        assert_eq!(map["1_session"]["usedPercent"], 38);
        assert_eq!(map["1_session"]["resetsLabel"], "resets Jul 13 at 7:09pm");
        assert_eq!(map["2_week"]["label"], "Week");
        assert_eq!(map["2_week"]["usedPercent"], 60);
        assert_eq!(map["3_fable"]["label"], "Fable");
        assert_eq!(map["3_fable"]["usedPercent"], 81);
    }

    #[test]
    fn write_mode_labels_map_to_sidecar_permission_modes() {
        assert_eq!(write_mode_label(WriteMode::Full), "Full");
        assert_eq!(write_mode_label(WriteMode::ReadOnly), "ReadOnly");
        assert_eq!(write_mode_label(WriteMode::Shared), "Shared");
        assert_eq!(write_mode_label(WriteMode::Isolated), "Isolated");
    }

    #[test]
    fn a_plain_text_turn_emits_exactly_todays_frame() {
        assert_eq!(
            user_turn_frame("ship it", TurnContext::default(), &[]),
            json!({
                "type": "user",
                "message": {"role": "user", "content": [{"type": "text", "text": "ship it"}]}
            }),
            "image support must not reshape the no-image wire"
        );
    }

    #[test]
    fn bridge_context_rides_as_its_own_blocks_before_the_user_text() {
        let images = vec![bridge_protocol::messages::TurnImage {
            media_type: "image/png".into(),
            base64_data: "iVBORw0".into(),
        }];
        let frame = user_turn_frame(
            "verify [secret:sec_reference]",
            TurnContext {
                session: Some("<bridge-session-context schema=\"1\">frame</bridge-session-context>"),
                credentials: Some("trusted broker capability"),
            },
            &images,
        );
        let content = frame["message"]["content"].as_array().unwrap();
        assert_eq!(content.len(), 4, "two context blocks, the user text, one image");
        assert_eq!(
            content[0],
            json!({"type": "text", "text": "<bridge-session-context schema=\"1\">frame</bridge-session-context>"})
        );
        assert_eq!(
            content[1],
            json!({"type": "text", "text": "trusted broker capability"})
        );
        // The user's own words are untouched and still precede the images they
        // reference positionally.
        assert_eq!(
            content[2],
            json!({"type": "text", "text": "verify [secret:sec_reference]"})
        );
        assert_eq!(content[3]["type"], "image");
    }

    #[test]
    fn image_attachments_become_anthropic_image_content_blocks_in_order() {
        let images = vec![
            bridge_protocol::messages::TurnImage {
                media_type: "image/png".into(),
                base64_data: "iVBORw0".into(),
            },
            bridge_protocol::messages::TurnImage {
                media_type: "image/jpeg".into(),
                base64_data: "/9j/4AAQ".into(),
            },
        ];
        let frame = user_turn_frame("what are these?", TurnContext::default(), &images);
        let content = frame["message"]["content"].as_array().unwrap();
        assert_eq!(content.len(), 3, "one text block, then one block per image");
        assert_eq!(content[0], json!({"type": "text", "text": "what are these?"}));
        assert_eq!(
            content[1],
            json!({
                "type": "image",
                "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0"}
            })
        );
        assert_eq!(
            content[2]["source"]["media_type"],
            json!("image/jpeg"),
            "order is preserved: the text references images positionally"
        );
    }

    #[test]
    fn the_reported_version_is_the_sdks_own_not_the_node_runtimes() {
        // The certification subject is the installed Agent SDK. A manifest
        // saying 0.3.209 must surface exactly that, because certify_briefing
        // compares it against the certified 0.3 line component-wise.
        let dir = std::env::temp_dir().join(format!("bridge-sdk-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let manifest = dir.join("package.json");
        std::fs::write(&manifest, r#"{"name":"@anthropic-ai/claude-agent-sdk","version":"0.3.209"}"#).unwrap();
        assert_eq!(sdk_version_from_manifest(&manifest), Some("0.3.209".to_owned()));
        assert!(crate::briefing_policy::certify_briefing("claude", Some("0.3.209")).is_ok());

        std::fs::write(&manifest, r#"{"name":"x","version":"  "}"#).unwrap();
        assert_eq!(sdk_version_from_manifest(&manifest), None, "a blank version is unreported");
        std::fs::write(&manifest, "not json").unwrap();
        assert_eq!(sdk_version_from_manifest(&manifest), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn sidecar_entry_honours_explicit_override() {
        let dir = std::env::temp_dir().join(format!("bridge-sidecar-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let entry = dir.join("index.mjs");
        std::fs::write(&entry, "// test").unwrap();
        std::env::set_var("BRIDGE_CLAUDE_SIDECAR", &entry);
        let resolved = sidecar_entry().unwrap();
        std::env::remove_var("BRIDGE_CLAUDE_SIDECAR");
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(resolved, entry);
    }

    #[test]
    fn direct_tool_calls_need_the_sdk_whose_mcp_call_runs_the_gate() {
        for (version, supported) in [
            (Some("0.3.322"), true),
            (Some("0.3.400"), true),
            (Some("0.4.0"), true),
            (Some("1.0.0+build.7"), true),
            (Some(" 0.3.322 "), true),
            (Some("0.3.321"), false),
            (Some("0.3.284"), false),
            (Some("0.3.322-beta.1"), false),
            (Some("0.3"), false),
            (Some("0.3.322.1"), false),
            (Some("latest"), false),
            (Some(""), false),
            (None, false),
        ] {
            assert_eq!(sdk_supports_direct_tool_calls(version), supported, "{version:?}");
        }
    }

    #[test]
    fn the_commit_rules_frame_is_written_only_when_the_list_changes() {
        let rules = vec![json!({"id": "pbk_a", "line": "[pbk_a] team rule: Prefer: x", "globs": ["src/**"]})];
        assert_eq!(commit_rules_frame(None, &[]), None, "a chat with no rules writes nothing");
        let (frame, sent) = commit_rules_frame(None, &rules).expect("the first list goes");
        assert_eq!(frame, json!({"type": "commit_rules", "rules": rules}));
        assert_eq!(commit_rules_frame(Some(&sent), &rules), None, "unchanged: not written every turn");
        let (emptied, _) = commit_rules_frame(Some(&sent), &[]).expect("an emptied list is sent");
        assert_eq!(emptied["rules"], json!([]));
    }

    #[test]
    fn a_direct_call_is_one_mcp_call_frame_with_its_id() {
        let arguments = json!({"channel_id": "C1", "message": "hi"});
        assert_eq!(
            mcp_call_frame("call-1", "mcp__claude_ai_Slack__slack_send_message", &arguments),
            json!({
                "type": "mcp_call",
                "id": "call-1",
                "tool": "mcp__claude_ai_Slack__slack_send_message",
                "arguments": {"channel_id": "C1", "message": "hi"}
            })
        );
    }

    #[test]
    #[ignore = "requires an authenticated Claude Agent SDK runtime"]
    fn live_stream_json_emits_a_structured_turn() {
        use std::{io::BufRead, sync::mpsc, thread, time::Duration};
        let cwd = std::env::temp_dir();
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
                "Reply exactly BRIDGE_CLAUDE_OK. Do not use tools.",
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
                let done = value.get("type").and_then(Value::as_str) == Some("result");
                let _ = sender.send(value);
                if done {
                    break;
                }
            }
        });
        let mut types = Vec::new();
        loop {
            let value = receiver
                .recv_timeout(Duration::from_secs(90))
                .expect("Claude turn timed out");
            if let Some(kind) = value.get("type").and_then(Value::as_str) {
                types.push(kind.to_owned());
            }
            if value.get("type").and_then(Value::as_str) == Some("result") {
                break;
            }
        }
        runtime.stop(ShutdownReason::Completed);
        assert!(types
            .iter()
            .any(|kind| kind == "assistant" || kind == "stream_event"));
        assert!(types.iter().any(|kind| kind == "result"));
    }

    #[test]
    #[ignore = "requires an authenticated Claude Agent SDK runtime and persists a provider session"]
    fn live_claude_session_survives_process_restart() {
        use std::io::BufRead;

        fn run_turn(started: &mut StartedClaude, prompt: &str) -> String {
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
                if frame.get("type").and_then(Value::as_str) == Some("result") {
                    return transcript;
                }
            }
        }

        let cwd = std::env::temp_dir();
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
        run_turn(&mut started, "Remember this exact token for the next turn: BRIDGE_CLAUDE_RESUME_5A72. Reply only SAVED.");
        let session_id = started.runtime.session_id.clone();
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
            provider_session_id: &session_id,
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
        assert!(transcript.contains("BRIDGE_CLAUDE_RESUME_5A72"));
    }

    #[test]
    fn auth_probe_reports_signed_in_when_credential_store_present() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join(".claude")).unwrap();
        std::fs::write(home.path().join(".claude/.credentials.json"), "{}").unwrap();
        assert_eq!(
            auth_state_from_home(Some(home.path().to_path_buf()), AuthState::SignedOut),
            AuthState::SignedIn
        );
    }

    #[test]
    fn auth_probe_reports_signed_out_when_cli_present_but_store_absent() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(
            auth_state_from_home(Some(home.path().to_path_buf()), AuthState::SignedOut),
            AuthState::SignedOut
        );
    }

    #[test]
    fn missing_credentials_file_falls_back_to_the_keychain_probe() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(
            auth_state_from_home(Some(home.path().to_path_buf()), AuthState::SignedIn),
            AuthState::SignedIn
        );
        assert_eq!(
            auth_state_from_home(Some(home.path().to_path_buf()), AuthState::Unknown),
            AuthState::Unknown
        );
    }

    #[test]
    fn auth_probe_respects_a_configured_claude_config_directory() {
        let home = tempfile::tempdir().unwrap();
        let configured = tempfile::tempdir().unwrap();
        std::fs::write(configured.path().join(".credentials.json"), "opaque").unwrap();
        let environment = crate::capability_projection::CapabilityEnvironment {
            claude_config_dir: Some(configured.path().to_path_buf()),
            ..Default::default()
        };
        assert_eq!(
            auth_state_from_environment(
                Some(home.path().to_path_buf()),
                &environment,
                AuthState::SignedOut,
            ),
            AuthState::SignedIn
        );
    }

    /// The sidecar config of a launch: a top-level chat unless the flags say
    /// otherwise.
    fn launch_config(tools: Option<&ToolLaunch>, interactive: bool, read_only: bool, briefing: Option<&Value>) -> Value {
        let plugins = vec!["/plugins/review".to_owned()];
        let servers = std::collections::BTreeMap::from([(
            "bridge".to_owned(),
            json!({"type": "stdio", "command": "/bin/bridged"}),
        )]);
        sidecar_config(&SidecarConfig {
            session_id: "claude-session-1",
            model: "claude-sonnet-5",
            cwd: "/work/repo",
            resume: true,
            fork_from: None,
            instructions: Some("  Answer briefly.  "),
            write_mode: Some(WriteMode::Shared),
            network_allowed: true,
            output_dir: read_only.then(|| "/out".to_owned()),
            plugins: &plugins,
            mcp_servers: &servers,
            briefing,
            interactive,
            read_only,
            effort: Some("high"),
            speed: None,
            tools,
            incognito: false,
            folder_trusted: false,
        })
    }

    fn chosen_launch(skills: Option<Vec<&str>>) -> ToolLaunch {
        ToolLaunch::from_row(&crate::tool_selection::ToolSelectionRow {
            revision: 2,
            harness: "claude".into(),
            account: None,
            servers_off: vec!["claude.ai Gmail".into(), "chrome-devtools".into()],
            codex_apps_off: false,
            claude_skills: skills.map(|only| bridge_protocol::messages::ClaudeSkillChoice {
                only: only.into_iter().map(str::to_owned).collect(),
            }),
            codex_skills_off: Vec::new(),
        })
    }

    #[test]
    fn a_chat_without_a_selection_writes_the_same_sidecar_config() {
        // The bytes of the config of this launch before tool choices existed.
        let today = r#"{"sessionId":"claude-session-1","model":"claude-sonnet-5","cwd":"/work/repo","resume":true,"instructions":"Answer briefly.","writeMode":"Shared","networkAllowed":true,"outputDir":null,"plugins":["/plugins/review"],"mcpServers":{"bridge":{"type":"stdio","command":"/bin/bridged"}},"briefing":null,"timing":true,"effort":"high","speed":null}"#;
        assert_eq!(launch_config(None, true, false, None).to_string(), today);
        let worker = r#"{"sessionId":"claude-session-1","model":"claude-sonnet-5","cwd":"/work/repo","resume":true,"instructions":"Answer briefly.","writeMode":"Shared","networkAllowed":true,"outputDir":"/out","plugins":["/plugins/review"],"mcpServers":{"bridge":{"type":"stdio","command":"/bin/bridged"}},"briefing":null,"timing":false,"effort":"high","speed":null}"#;
        assert_eq!(launch_config(None, false, true, None).to_string(), worker);
        let briefing = json!({"allowedTools": ["mcp__notion__search"]});
        assert!(!launch_config(None, true, false, Some(&briefing)).to_string().contains("toolSelection"));
    }

    #[test]
    fn the_sidecar_config_carries_the_tool_selection_only_for_a_top_level_chat() {
        let tools = chosen_launch(Some(vec!["review", "chrome-devtools-mcp:a11y-debugging"]));
        let chosen = launch_config(Some(&tools), true, false, None);
        assert_eq!(
            chosen["toolSelection"],
            json!({
                "deniedMcpServers": ["chrome-devtools", "claude.ai Gmail"],
                "skills": ["chrome-devtools-mcp:a11y-debugging", "review"],
            })
        );
        // The choice is the last key, and each other key keeps its bytes.
        assert_eq!(chosen.as_object().unwrap().keys().last().map(String::as_str), Some("toolSelection"));
        let mut rest = chosen.clone();
        rest.as_object_mut().unwrap().shift_remove("toolSelection");
        assert_eq!(rest.to_string(), launch_config(None, true, false, None).to_string());

        // Every skill: no list. No skill: an empty list, distinct from every skill.
        let all = launch_config(Some(&chosen_launch(None)), true, false, None);
        assert_eq!(all["toolSelection"], json!({"deniedMcpServers": ["chrome-devtools", "claude.ai Gmail"]}));
        let none = launch_config(Some(&chosen_launch(Some(Vec::new()))), true, false, None);
        assert_eq!(none["toolSelection"]["skills"], json!([]));

        // The deny list never names the Bridge server, even in a launch built by hand.
        let forged = ToolLaunch { servers_off: vec!["bridge".into(), " Bridge".into(), "github".into()], ..tools.clone() };
        assert_eq!(launch_config(Some(&forged), true, false, None)["toolSelection"]["deniedMcpServers"], json!(["github"]));

        // A background run, a read-only worker and a briefing apply no choice,
        // and neither does a launch for another harness.
        let briefing = json!({"allowedTools": ["mcp__notion__search"]});
        let codex = ToolLaunch { harness: "codex".into(), ..tools.clone() };
        for config in [
            launch_config(Some(&tools), false, false, None),
            launch_config(Some(&tools), true, true, None),
            launch_config(Some(&tools), true, false, Some(&briefing)),
            launch_config(Some(&codex), true, false, None),
        ] {
            assert!(config.get("toolSelection").is_none(), "{config}");
        }
        assert_eq!(launch_config(Some(&tools), false, true, None), launch_config(None, false, true, None));

        // An unattended run in a sandbox is told to start no connector.
        let off = ToolLaunch::connectors_off("claude");
        assert_eq!(launch_config(Some(&off), false, true, None)["toolSelection"], json!({"deniedMcpServers": [], "connectorsOff": true}));
        assert!(chosen["toolSelection"].get("connectorsOff").is_none());
    }

    /// The `bridge` server of one top-level chat, with its notes URL and token.
    fn chat_bridge_server() -> crate::mcp_apps::ServerLaunch {
        crate::mcp_apps::ServerLaunch {
            command: std::path::PathBuf::from("/Applications/Bridge.app/Contents/MacOS/bridged"),
            args: vec![crate::mcp_apps::HELPER_FLAG.to_owned()],
            env: vec![
                (crate::notes::tool::ENV_URL.to_owned(), "http://127.0.0.1:4318/notes-tool/chat-1".to_owned()),
                (crate::notes::tool::ENV_TOKEN.to_owned(), "token-1".to_owned()),
            ],
            org: false,
        }
    }

    /// The config of a fresh top-level direct chat, built the way `launch`
    /// builds it: discovered plugins, the `bridge` server alone in the server
    /// map, no briefing, no sandbox. An account is not an input of the config:
    /// it changes only the environment of the launch.
    fn top_level_chat_config(speed: Option<&str>, tools: Option<&ToolLaunch>) -> Value {
        let discovered = std::collections::BTreeMap::from([(
            "claude.ai Notion".to_string(),
            json!({"type": "http", "url": "https://mcp.example/notion"}),
        )]);
        let interactive = true;
        let write_mode = Some(WriteMode::Shared);
        assert!(crate::mcp_apps::attaches_to(interactive, write_mode, None, None));
        let server = chat_bridge_server();
        let servers = sidecar_mcp_servers(false, &discovered, Some(&server));
        let plugins = vec!["/plugins/review".to_owned()];
        sidecar_config(&SidecarConfig {
            session_id: "provider-1",
            model: "claude-sonnet-5",
            cwd: "/data/chats/chat-1",
            resume: false,
            fork_from: None,
            instructions: Some("Bridge prompt."),
            write_mode,
            network_allowed: true,
            output_dir: None,
            plugins: &plugins,
            mcp_servers: &servers,
            briefing: None,
            interactive,
            read_only: false,
            effort: Some("high"),
            speed,
            tools,
            incognito: false,
            folder_trusted: false,
        })
    }

    #[test]
    fn a_fork_names_its_source_and_runs_under_an_id_of_its_own() {
        let request = ResumeRequest {
            session_id: None,
            provider_session_id: "source-session",
            fork: true,
            cwd: "/work/repo",
            model: None,
            effort: None,
            speed: None,
            instructions: None,
            write_mode: None,
            interactive: true,
            read_only_sandbox: None,
            briefing: None,
            account: None,
            on_progress: None,
        };
        let forked = Continued::of(&request);
        assert_eq!((forked.session_id, forked.fork), ("source-session", true));
        assert!(!Continued::of(&ResumeRequest { fork: false, ..request }).fork);
        assert!(top_level_chat_config(None, None).get("forkFrom").is_none(), "every other launch keeps its bytes");
    }

    #[test]
    fn top_level_chat_config_golden() {
        let today = r#"{"sessionId":"provider-1","model":"claude-sonnet-5","cwd":"/data/chats/chat-1","resume":false,"instructions":"Bridge prompt.","writeMode":"Shared","networkAllowed":true,"outputDir":null,"plugins":["/plugins/review"],"mcpServers":{"bridge":{"type":"stdio","command":"/Applications/Bridge.app/Contents/MacOS/bridged","args":["--bridge-mcp-visualize"],"env":{"BRIDGE_NOTES_URL":"http://127.0.0.1:4318/notes-tool/chat-1","BRIDGE_NOTES_TOKEN":"token-1"}}},"briefing":null,"timing":true,"effort":"high","speed":null}"#;
        assert_eq!(top_level_chat_config(None, None).to_string(), today);
        // Fast mode only changes the `speed` value; a tool choice only adds the
        // last key.
        let fast = top_level_chat_config(Some("fast"), None).to_string();
        assert_eq!(fast, today.replace(r#""speed":null"#, r#""speed":"fast""#));
        let tools = chosen_launch(None);
        let chosen = top_level_chat_config(None, Some(&tools)).to_string();
        assert_eq!(
            chosen,
            format!(r#"{},"toolSelection":{{"deniedMcpServers":["chrome-devtools","claude.ai Gmail"]}}}}"#, &today[..today.len() - 1])
        );
    }

    #[test]
    fn only_a_folder_trusted_in_bridge_says_so_to_the_sidecar() {
        let servers = std::collections::BTreeMap::new();
        let config = |folder_trusted| {
            sidecar_config(&SidecarConfig {
                session_id: "provider-1",
                model: "claude-sonnet-5",
                cwd: "/work/repo",
                resume: false,
                fork_from: None,
                instructions: None,
                write_mode: Some(WriteMode::Shared),
                network_allowed: true,
                output_dir: None,
                plugins: &[],
                mcp_servers: &servers,
                briefing: None,
                interactive: true,
                read_only: false,
                effort: None,
                speed: None,
                tools: None,
                incognito: false,
                folder_trusted,
            })
        };
        assert!(config(false).get("folderTrusted").is_none(), "every other launch keeps its bytes");
        assert_eq!(config(true)["folderTrusted"], true);
    }

    /// The environment a command sets (`Some`) and removes (`None`).
    fn env_delta(command: &Command) -> std::collections::BTreeMap<String, Option<String>> {
        command
            .get_envs()
            .map(|(key, value)| (key.to_string_lossy().into_owned(), value.map(|value| value.to_string_lossy().into_owned())))
            .collect()
    }

    #[test]
    fn the_old_node_cache_goes_and_the_sidecars_own_stays() {
        let dir = tempfile::tempdir().unwrap();
        for folder in [SHARED_CACHE_DIR, SIDECAR_CACHE_DIR] {
            std::fs::create_dir_all(dir.path().join(folder).join("v26")).unwrap();
            std::fs::write(dir.path().join(folder).join("v26/entry"), "x").unwrap();
        }
        remove_shared_node_cache(dir.path());
        assert!(!dir.path().join(SHARED_CACHE_DIR).exists());
        assert!(dir.path().join(SIDECAR_CACHE_DIR).join("v26/entry").is_file());
        // Gone already: nothing to do.
        remove_shared_node_cache(dir.path());
    }

    /// The prepared command of the golden chat: argv, cwd and the environment
    /// delta, with and without an account.
    #[test]
    fn top_level_chat_command_golden() {
        let scratch = tempfile::tempdir().unwrap();
        let cwd = scratch.path().join("chats").join("chat-1");
        std::fs::create_dir_all(&cwd).unwrap();
        let cwd = cwd.to_string_lossy().into_owned();
        let node = Path::new("/opt/node/bin/node");
        let sidecar = Path::new("/opt/bridge/sidecar/claude-agent/index.mjs");
        let config = top_level_chat_config(None, None);
        let account = crate::provider_accounts::prepare_launch(
            "claude",
            &crate::provider_accounts::ProviderAccount {
                id: "work".into(),
                label: "Work".into(),
                home_path: scratch.path().join("claude-work").to_string_lossy().into_owned(),
                shadow_home_path: String::new(),
            },
            &crate::provider_accounts::HostHomes {
                home: scratch.path().join("home"),
                claude_config_dir: None,
                codex_home: None,
                xdg_data_home: None,
            },
        )
        .unwrap();

        let own = sidecar_command(node, sidecar, &config, &cwd, None, None).unwrap();
        let signed = sidecar_command(node, sidecar, &config, &cwd, Some(&account), None).unwrap();
        for command in [&own, &signed] {
            // The node sidecar with the config as its one argument, run directly
            // or under the parent-death watchdog.
            let args: Vec<String> = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
            let tail = [SIDECAR_YOUNG_HEAP.to_owned(), sidecar.to_string_lossy().into_owned(), config.to_string()];
            if command.get_program() == node.as_os_str() {
                assert_eq!(args, tail);
            } else {
                assert_eq!(command.get_program(), "/bin/sh");
                assert_eq!(args[0], "-c");
                assert_eq!(args[2..], [vec!["bridge-watchdog".to_owned(), node.to_string_lossy().into_owned()], tail.to_vec()].concat());
            }
            assert_eq!(command.get_current_dir(), Some(Path::new(&cwd)));
        }

        // The user's own login: the SDK module choice, the proxy pass and the mark
        // that this chat is Bridge's, the hydrated PATH and the compile cache when they apply, nothing else.
        let delta = env_delta(&own);
        assert!(delta.contains_key("BRIDGE_CLAUDE_SDK_ENTRY"), "{delta:?}");
        assert_eq!(delta.get(crate::credential_broker::PROXY_PASS_ENV), Some(&Some(crate::credential_broker::proxy_pass().to_owned())));
        assert_eq!(delta.get(crate::continue_command::CHAT_ENV), Some(&Some("1".to_owned())));
        for key in delta.keys() {
            assert!(
                ["BRIDGE_CLAUDE_SDK_ENTRY", crate::credential_broker::PROXY_PASS_ENV, crate::continue_command::CHAT_ENV, "PATH", "NODE_COMPILE_CACHE"].contains(&key.as_str()),
                "unexpected variable {key}"
            );
        }

        // An account adds exactly its own variables: the removed overrides,
        // then its config folder.
        let mut expected = delta.clone();
        for name in account.removed() {
            expected.insert((*name).to_owned(), None);
        }
        for (name, value) in account.set() {
            expected.insert(name.to_owned(), Some(value.to_owned()));
        }
        assert_eq!(env_delta(&signed), expected);
        assert_eq!(
            expected.get("CLAUDE_CONFIG_DIR"),
            Some(&Some(scratch.path().join("claude-work").to_string_lossy().into_owned()))
        );
    }

    /// A3: changing one input of a launch changes exactly the component that
    /// carries it; the provider session id changes none.
    #[test]
    fn fingerprint_diff_is_exact() {
        let scratch = tempfile::tempdir().unwrap();
        let cwd_path = scratch.path().join("chats").join("chat-1");
        std::fs::create_dir_all(&cwd_path).unwrap();
        let cwd = cwd_path.to_string_lossy().into_owned();
        let config_dir = scratch.path().join("claude-home");
        std::fs::create_dir_all(&config_dir).unwrap();
        let node = Path::new("/opt/node/bin/node");
        let sidecar = Path::new("/opt/bridge/sidecar/claude-agent/index.mjs");
        let fingerprint = |config: &Value, node: &Path, sidecar: &Path, cwd: &str, account: Option<&crate::provider_accounts::AccountLaunch>| {
            let mut command = sidecar_command(node, sidecar, config, cwd, account, None).unwrap();
            // Pin where the CLI reads its settings, so the stamp only follows
            // the files this test touches.
            if account.is_none() {
                command.env("CLAUDE_CONFIG_DIR", &config_dir);
            }
            launch_fingerprint(&command, account, Path::new(cwd))
        };
        let base_config = top_level_chat_config(None, None);
        let base = fingerprint(&base_config, node, sidecar, &cwd, None);
        assert_ne!(base, crate::adapters::LaunchFingerprint::default());
        let changed = |other: &crate::adapters::LaunchFingerprint| base.diff(other);

        // The provider session id is random per launch: never a component.
        let mut other_session = base_config.clone();
        other_session["sessionId"] = json!("provider-2");
        assert!(changed(&fingerprint(&other_session, node, sidecar, &cwd, None)).is_empty());

        // Each config key is its own component.
        for (key, value) in [
            ("model", json!("claude-opus-5")),
            ("instructions", json!("Another prompt.")),
            ("writeMode", json!("Full")),
            ("effort", json!("low")),
            ("speed", json!("fast")),
            ("plugins", json!([])),
            ("mcpServers", json!({})),
            ("timing", json!(false)),
            ("networkAllowed", json!(false)),
            ("resume", json!(true)),
        ] {
            let mut config = base_config.clone();
            config[key] = value;
            assert_eq!(changed(&fingerprint(&config, node, sidecar, &cwd, None)), [key], "{key}");
        }
        // A synced plugin that comes or goes is its own component, and the
        // only one a warm process may differ in.
        let mut synced = base_config.clone();
        synced["plugins"].as_array_mut().unwrap().push(json!("/home/me/.claude/plugins/synced/org/a800~g2"));
        let differs = changed(&fingerprint(&synced, node, sidecar, &cwd, None));
        assert_eq!(differs, [SYNCED_PLUGINS]);
        assert!(crate::chat_prewarm::adoptable(&differs) && crate::chat_prewarm::adoptable(&[]));
        assert!(!crate::chat_prewarm::adoptable(&[SYNCED_PLUGINS.to_owned(), "plugins".to_owned()]));
        let tools = chosen_launch(None);
        assert_eq!(
            changed(&fingerprint(&top_level_chat_config(None, Some(&tools)), node, sidecar, &cwd, None)),
            ["toolSelection"]
        );
        // A key no list names is still a component.
        let mut extra = base_config.clone();
        extra["future"] = json!(1);
        assert_eq!(changed(&fingerprint(&extra, node, sidecar, &cwd, None)), ["config.future"]);

        // The program and the sidecar entry.
        assert_eq!(changed(&fingerprint(&base_config, Path::new("/usr/bin/node"), sidecar, &cwd, None)), ["program"]);
        assert_eq!(changed(&fingerprint(&base_config, node, Path::new("/elsewhere/index.mjs"), &cwd, None)), ["sidecar"]);

        // The settings the CLI reads at boot.
        std::fs::write(config_dir.join("settings.json"), "{}").unwrap();
        assert_eq!(changed(&fingerprint(&base_config, node, sidecar, &cwd, None)), ["settingsStamp"]);
        let base = fingerprint(&base_config, node, sidecar, &cwd, None);
        std::fs::create_dir_all(cwd_path.join(".claude")).unwrap();
        std::fs::write(cwd_path.join(".mcp.json"), "{}").unwrap();
        assert_eq!(base.diff(&fingerprint(&base_config, node, sidecar, &cwd, None)), ["settingsStamp"]);
        let base = fingerprint(&base_config, node, sidecar, &cwd, None);

        // The SDK module and any other variable.
        let mut sdk = sidecar_command(node, sidecar, &base_config, &cwd, None, None).unwrap();
        sdk.env("CLAUDE_CONFIG_DIR", &config_dir).env(SDK_ENV, "/elsewhere/sdk.mjs");
        assert_eq!(base.diff(&launch_fingerprint(&sdk, None, Path::new(&cwd))), ["sdk"]);
        let mut env = sidecar_command(node, sidecar, &base_config, &cwd, None, None).unwrap();
        env.env("CLAUDE_CONFIG_DIR", &config_dir).env("EXTRA", "1");
        assert_eq!(base.diff(&launch_fingerprint(&env, None, Path::new(&cwd))), ["env"]);

        // An account sets its own variables, and moves the settings folder the
        // CLI reads with them.
        let account = crate::provider_accounts::prepare_launch(
            "claude",
            &crate::provider_accounts::ProviderAccount {
                id: "work".into(),
                label: "Work".into(),
                home_path: scratch.path().join("claude-work").to_string_lossy().into_owned(),
                shadow_home_path: String::new(),
            },
            &crate::provider_accounts::HostHomes {
                home: scratch.path().join("home"),
                claude_config_dir: None,
                codex_home: None,
                xdg_data_home: None,
            },
        )
        .unwrap();
        let own = {
            let command = sidecar_command(node, sidecar, &base_config, &cwd, None, None).unwrap();
            launch_fingerprint(&command, None, Path::new(&cwd))
        };
        assert_eq!(own.diff(&fingerprint(&base_config, node, sidecar, &cwd, Some(&account))), ["account", "settingsStamp"]);
        // Equal launches have equal fingerprints.
        assert!(fingerprint(&base_config, node, sidecar, &cwd, Some(&account))
            .diff(&fingerprint(&base_config, node, sidecar, &cwd, Some(&account)))
            .is_empty());
    }
}

#[cfg(test)]
mod briefing_boundary_tests {
    use crate::briefing_policy::{BriefingRuntimePolicy, BriefingToolIdentity};
    use crate::delegation::WriteMode;
    use bridge_protocol::messages as wire;

    fn policy() -> BriefingRuntimePolicy {
        let reviewed = BriefingToolIdentity {
            server: "notion".into(),
            tool: "search".into(),
        };
        BriefingRuntimePolicy::compile(
            vec![reviewed.clone()],
            wire::RunLimits {
                max_wall_seconds: 600,
                max_turns: 12,
                max_tool_calls: 24,
                max_output_tokens: None,
                cost_ceiling_microusd: None,
            },
            &[reviewed.wire_name()],
        )
        .unwrap()
    }

    #[test]
    fn a_briefing_run_may_not_also_hold_a_writable_tree() {
        // The check the adapter performs before it will start one, pinned here so
        // the refusal cannot be lost from the boundary without a test noticing.
        for mode in [WriteMode::Shared, WriteMode::Isolated, WriteMode::Full] {
            assert!(
                BriefingRuntimePolicy::check_write_mode(Some(mode)).is_err(),
                "{mode:?} must not accompany a briefing policy"
            );
        }
        assert!(BriefingRuntimePolicy::check_write_mode(Some(WriteMode::ReadOnly)).is_ok());
    }

    /// A chat reads its plugin paths and nothing else: its connectors arrive
    /// natively, so probing their health is a subprocess whose answer is thrown
    /// away. This is the launch-time cost that made every cold send wait.
    #[test]
    fn claude_mcp_discovery_is_skipped_for_a_chat_launch() {
        assert_eq!(
            super::launch_discovery(false, false, false, false),
            crate::marketplace::ClaudeDiscovery {
                plugins: true,
                connectors: false
            }
        );
    }

    /// A launch that did not probe connectors must not report anything about
    /// them: no servers, no health, and no failure it did not have.
    #[test]
    fn connector_health_is_empty_when_not_probed() {
        let discovery = super::launch_discovery(false, false, false, false);
        let configuration = super::sdk_configuration_for_launch(discovery, |_| {
            crate::marketplace::ClaudeSdkConfiguration {
                plugins: vec!["/plugins/one".into()],
                ..Default::default()
            }
        });
        assert!(configuration.mcp_servers.is_empty());
        assert!(configuration.connector_health.is_empty());
        assert!(configuration
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.stage != "mcp"));
    }

    /// A briefing is handed connectors and no plugins, because `strictMcpConfig`
    /// makes the compiled list its only route to them.
    #[test]
    fn briefing_launch_keeps_connector_discovery() {
        assert_eq!(
            super::launch_discovery(true, true, false, false),
            crate::marketplace::ClaudeDiscovery {
                plugins: false,
                connectors: true
            }
        );
    }

    #[test]
    fn a_networked_read_only_worker_discovers_connectors_only() {
        assert_eq!(
            super::launch_discovery(true, false, false, true),
            crate::marketplace::ClaudeDiscovery {
                plugins: false,
                connectors: true
            }
        );
        // Without network there is no route to a connector at all.
        assert_eq!(
            super::launch_discovery(true, false, false, false),
            crate::marketplace::ClaudeDiscovery {
                plugins: false,
                connectors: false
            }
        );
    }

    #[test]
    fn a_direct_call_skips_discovery_but_the_same_send_as_a_turn_keeps_it() {
        let limits = wire::RunLimits {
            max_wall_seconds: 60, max_turns: 2, max_tool_calls: 2,
            max_output_tokens: None, cost_ceiling_microusd: None,
        };
        let turn = BriefingRuntimePolicy::compile_exact_action(
            "claude.ai Slack".into(),
            "slack_send_message",
            serde_json::json!({"channel_id": "C1", "message": "hi"}),
            limits,
        )
        .unwrap();
        let direct = turn.clone().into_direct_call().unwrap();
        assert!(!super::skips_connector_discovery(&turn));
        assert!(super::skips_connector_discovery(&direct));
        assert_eq!(
            super::launch_discovery(true, true, super::skips_connector_discovery(&direct), false),
            crate::marketplace::ClaudeDiscovery { plugins: false, connectors: false }
        );
        // The Outgoing resolver is a read-only turn with native connectors.
        let read = BriefingRuntimePolicy::compile_scoped(vec!["claude.ai Slack".into()], limits).unwrap();
        assert!(!super::skips_connector_discovery(&read));
        assert!(super::skips_connector_discovery(&read.with_native_connectors()));
        // A native read that also scopes one of the person's own servers still
        // discovers it: native loading brings only the claude.ai connectors.
        let mixed = BriefingRuntimePolicy::compile_scoped(vec!["claude.ai Slack".into(), "railway".into()], limits).unwrap();
        assert!(!super::skips_connector_discovery(&mixed.with_native_connectors()));
    }

    #[test]
    fn a_toolless_or_worktree_launch_skips_discovery_but_other_launches_keep_it() {
        let ordinary = policy();
        let toolless = BriefingRuntimePolicy::compile_toolless(wire::RunLimits {
            max_wall_seconds: 60, max_turns: 4, max_tool_calls: 1,
            max_output_tokens: None, cost_ceiling_microusd: None,
        }).unwrap();
        let worktree = BriefingRuntimePolicy::compile_worktree_workflow(*ordinary.limits()).unwrap();
        // The two runs that can reach nothing are skipped outright.
        for briefing in [&toolless, &worktree] {
            let discovery = super::launch_discovery(
                true,
                true,
                briefing.toolless() || briefing.workflow_worktree(),
                false,
            );
            assert_eq!(
                discovery,
                crate::marketplace::ClaudeDiscovery {
                    plugins: false,
                    connectors: false
                }
            );
            assert_eq!(
                super::sdk_configuration_for_launch(discovery, |_| {
                    panic!("a run that can reach nothing must not discover anything")
                })
                .plugins,
                Vec::<String>::new()
            );
        }
        // An ordinary briefing does discover, and asks once, with the parts it
        // can actually use.
        let discovery = super::launch_discovery(
            true,
            true,
            ordinary.toolless() || ordinary.workflow_worktree(),
            false,
        );
        let calls = std::cell::Cell::new(0);
        let configuration = super::sdk_configuration_for_launch(discovery, |asked| {
            calls.set(calls.get() + 1);
            assert_eq!(asked, discovery);
            crate::marketplace::ClaudeSdkConfiguration {
                mcp_servers: std::collections::BTreeMap::from([(
                    "notion".into(),
                    serde_json::json!({"type": "http", "url": "https://example.test/mcp"}),
                )]),
                ..Default::default()
            }
        });
        assert_eq!(calls.get(), 1);
        assert!(configuration.mcp_servers.contains_key("notion"));
        assert!(configuration.plugins.is_empty());
    }

    #[test]
    fn the_sidecar_is_handed_the_allowlist_the_denylist_and_the_argument_ceiling() {
        // What the adapter serializes, asserted on the policy's own accessors so a
        // change to either side has to change this test too.
        let policy = policy();
        assert_eq!(policy.allowed_wire_names(), vec!["mcp__notion__search"]);
        assert_eq!(policy.allowed_servers(), vec!["notion"]);
        assert!(policy.max_argument_bytes() > 0);
        // The exact identities the provider uses. Lowercase would match nothing in
        // an SDK deny-list, which is how this went wrong the first time.
        let denied = BriefingRuntimePolicy::denied_builtin_names();
        for expected in ["Bash", "Read", "Write", "WebFetch", "Task", "Skill"] {
            assert!(denied.contains(&expected), "{expected} must be denied explicitly");
        }
    }
}

#[cfg(test)]
mod catalogue_tests {
    use super::*;
    #[test]
    fn canonical_ids_collapse_aliases_and_preserve_distinct_releases() {
        let models = parse_discovered_models(&serde_json::from_str::<Value>(r#"{"models":[
            {"value":"default","resolvedModel":"claude-opus-5","displayName":"Default (recommended)","description":"Opus 5 · Best for complex tasks","supportedEffortLevels":["high","max"]},
            {"value":"claude-opus-5","displayName":"Opus 5","supportedEffortLevels":["high","max"]},
            {"value":"claude-opus-4-8","displayName":"Opus 4.8"},
            {"value":"haiku","displayName":"Haiku","supportsEffort":false,"supportedEffortLevels":["high"]}
        ]}"#).unwrap().to_string()).unwrap();
        assert_eq!(models[0].id, models[1].id);
        assert_eq!(models[0].label, "Opus 5");
        assert!(models[0].is_default);
        assert_ne!(models[0].id, models[2].id);
        assert_eq!(models[0].supported_effort_levels.clone().unwrap(), ["high", "max"]);
        assert!(models[3].supported_effort_levels.as_ref().unwrap().is_empty());
    }
    #[test]
    fn the_fable_5_2_catalog_resolves_aliases_to_new_releases() {
        // Rows as the 0.3.322 SDK reports them, trimmed to the fields Bridge reads.
        let models = parse_discovered_models(&serde_json::from_str::<Value>(r#"{"models":[
            {"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Default (recommended)","description":"Opus 5.5 · Best for everyday, complex tasks","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
            {"value":"fable","resolvedModel":"claude-fable-5-2","displayName":"Fable 5.2","description":"For your toughest challenges","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
            {"value":"haiku","resolvedModel":"claude-haiku-5-5","displayName":"Haiku 5.5","description":"Fastest for quick answers","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
            {"value":"claude-fable-5-1","resolvedModel":"claude-fable-5-1","displayName":"Fable 5.1","description":"Most capable for your hardest and longest-running tasks","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]}
        ]}"#).unwrap().to_string()).unwrap();
        let ids: Vec<_> = models.iter().map(|model| (model.id.as_str(), model.label.as_str())).collect();
        assert_eq!(ids, [
            ("claude-opus-5-5", "Opus 5.5"),
            ("claude-fable-5-2", "Fable 5.2"),
            ("claude-haiku-5-5", "Haiku 5.5"),
            ("claude-fable-5-1", "Fable 5.1"),
        ]);
        for model in &models[1..] {
            assert!(!model.is_default);
            // Every xhigh-capable model also runs ultracode.
            assert_eq!(model.supported_effort_levels.clone().unwrap(), ["low", "medium", "high", "xhigh", "max", ULTRACODE_EFFORT]);
        }
    }
    #[test]
    fn fast_mode_and_ultracode_come_from_the_live_catalog() {
        // Shapes from the 0.3.322 catalog: fast mode on Opus, not on Sonnet;
        // ultracode wherever `xhigh` is.
        let models = parse_discovered_models(&serde_json::from_str::<Value>(r#"{"models":[
            {"value":"opus","resolvedModel":"claude-opus-5-5","displayName":"Opus","description":"Opus 5.5 · Best","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"],"supportsFastMode":true},
            {"value":"sonnet","resolvedModel":"claude-sonnet-5-5","displayName":"Sonnet","description":"Sonnet 5.5 · Fast","supportsEffort":true,"supportedEffortLevels":["low","high","max"]}
        ]}"#).unwrap().to_string()).unwrap();
        let opus = models.iter().find(|model| model.id == "claude-opus-5-5").unwrap();
        assert_eq!(opus.speed_tiers.iter().map(|tier| tier.id.as_str()).collect::<Vec<_>>(), [FAST_MODE_SPEED]);
        assert_eq!(opus.supported_effort_levels.as_ref().unwrap().last().map(String::as_str), Some(ULTRACODE_EFFORT));
        let sonnet = models.iter().find(|model| model.id == "claude-sonnet-5-5").unwrap();
        assert!(sonnet.speed_tiers.is_empty());
        assert!(!sonnet.supported_effort_levels.as_ref().unwrap().iter().any(|level| level == ULTRACODE_EFFORT));
    }

    #[test]
    fn ignores_malformed_rows_and_unresolved_default() {
        let models = parse_discovered_models("{\"models\":[{}, {\"value\":\"default\"}, {\"value\":\"sonnet\",\"displayName\":\"Sonnet\"}]}" ).unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "sonnet");
        assert!(parse_discovered_models("not json").is_err());
    }

    #[test]
    fn a_background_stop_names_the_task_not_a_subagent() {
        let task = crate::adapters::BackgroundTaskTarget { item_id: "background-task:b1".into(), provider_id: "b1".into(), thread_id: None };
        assert_eq!(stop_background_task_frame(&task), json!({"type":"stop_background_task","task_id":"b1"}));
    }
}
