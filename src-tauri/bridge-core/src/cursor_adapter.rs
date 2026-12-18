use crate::{
    acp_session::{AcpCapabilities, AcpError, AcpLaunch, AcpSession, AcpSessionState},
    adapters::{
        AdapterRuntime, ResumeRequest, ShutdownReason, StartRequest, StartedAdapter, StartupPhase,
    },
    agent::NormalizedEvent,
    binary,
    context_inventory::{
        AdapterContextInventory, ContextInventoryScope, ContextLifecyclePhase, ContextSegmentClass,
        ContextSegmentObservation,
    },
    delegation::WriteMode,
    model::{
        AdapterDescriptor, AuthState, CapabilityTier, ModelCatalogDiagnostics, ModelCatalogSource,
        ModelLifecycle, ModelOption, UnavailableKind,
    },
    model_catalog::{self, CatalogCandidate},
    BridgeError,
};
use agent_client_protocol::schema::v1::{
    SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelect,
    SessionConfigSelectOptions,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{BufRead, Read},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, RwLock,
    },
    thread,
    time::Duration,
};

pub const HARNESS_ID: &str = "cursor";
pub const HARNESS_LABEL: &str = "Cursor";

const PUBLISHED_EXECUTABLE: &str = "cursor-agent";
const AMBIGUOUS_EXECUTABLE: &str = "agent";

const ACP_SUBCOMMAND: &str = "acp";

const KEY_VARIABLES: [&str; 2] = ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"];

const SIGN_IN_COMMAND: &str = "cursor-agent login";

const PROBE_TIMEOUT: Duration = Duration::from_secs(12);

const VENDOR_MARKER: &str = "cursor";

const EVENT_POLL_INTERVAL: Duration = Duration::from_millis(15);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CursorExecutable {
    pub path: PathBuf,
    pub ambiguous_name: bool,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CursorUnavailable {
    NotInstalled,
    UnreadableVersion {
        path: PathBuf,
    },
    NotProtocol {
        version: String,
        output: Option<String>,
    },
    Unidentified {
        version: String,
        reported: Option<String>,
    },
    NeedsSignIn {
        version: String,
    },
    ProbeFailed {
        version: String,
        reason: String,
    },
}

impl CursorUnavailable {
    pub fn reason(&self) -> String {
        match self {
            Self::NotInstalled => format!(
                "Cursor is not installed; Bridge looked for {PUBLISHED_EXECUTABLE} and \
                 {AMBIGUOUS_EXECUTABLE} on PATH"
            ),
            Self::UnreadableVersion { path } => format!(
                "Cursor at {} did not report a version, so Bridge cannot tell whether this \
                 build speaks the agent protocol",
                path.display()
            ),
            Self::NotProtocol { version, output } => {
                let detail = output
                    .as_deref()
                    .map(|output| format!("; it printed: {output}"))
                    .unwrap_or_default();
                format!(
                    "Cursor {version} answered {ACP_SUBCOMMAND} with terminal output instead of \
                     the agent protocol, so this build cannot be driven{detail}"
                )
            }
            Self::Unidentified { version, reported } => match reported {
                Some(name) => format!(
                    "The executable found as {AMBIGUOUS_EXECUTABLE} ({version}) identified \
                     itself as {name:?}, not as Cursor; install {PUBLISHED_EXECUTABLE} so \
                     Bridge can tell the two apart"
                ),
                None => format!(
                    "The executable found as {AMBIGUOUS_EXECUTABLE} ({version}) has not \
                     identified itself as Cursor; install {PUBLISHED_EXECUTABLE} so Bridge can \
                     tell the two apart"
                ),
            },
            Self::NeedsSignIn { version } => {
                format!("Cursor {version} is installed but not signed in; run {SIGN_IN_COMMAND}")
            }
            Self::ProbeFailed { version, reason } => {
                format!("Cursor {version} could not start an agent session: {reason}")
            }
        }
    }

    pub const fn kind(&self) -> UnavailableKind {
        match self {
            Self::NeedsSignIn { .. } => UnavailableKind::NotReady,
            Self::NotInstalled
            | Self::UnreadableVersion { .. }
            | Self::NotProtocol { .. }
            | Self::Unidentified { .. }
            | Self::ProbeFailed { .. } => UnavailableKind::CannotStart,
        }
    }

    const fn auth_state(&self) -> AuthState {
        match self {
            Self::NeedsSignIn { .. } => AuthState::SignedOut,
            _ => AuthState::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CursorProfile {
    pub executable: PathBuf,
    pub version: String,
    pub agent_name: Option<String>,
    pub load_session: bool,
    pub resume_session: bool,
    pub additional_directories: bool,
    pub prompt_images: bool,
    pub auth_methods: Vec<String>,
    pub session_opened: bool,
    pub modes: Vec<String>,
    pub current_mode: Option<String>,
    pub models: Vec<ModelOption>,
    pub default_model: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedProbe {
    executable: PathBuf,
    version: String,
    outcome: Result<CursorProfile, CursorUnavailable>,
}

impl CachedProbe {
    fn describes(&self, executable: &CursorExecutable) -> bool {
        self.executable == executable.path && self.version == executable.version
    }
}

fn locate_with(
    managed: &dyn Fn() -> Option<PathBuf>,
    resolve: &dyn Fn(&str) -> Option<PathBuf>,
    version_at: &dyn Fn(&Path) -> Option<String>,
) -> Result<CursorExecutable, CursorUnavailable> {
    let (path, ambiguous_name) = managed()
        .map(|path| (path, false))
        .or_else(|| resolve(PUBLISHED_EXECUTABLE).map(|path| (path, false)))
        .or_else(|| resolve(AMBIGUOUS_EXECUTABLE).map(|path| (path, true)))
        .ok_or(CursorUnavailable::NotInstalled)?;
    let version = version_at(&path)
        .map(|version| version.trim().to_owned())
        .filter(|version| !version.is_empty())
        .ok_or_else(|| CursorUnavailable::UnreadableVersion { path: path.clone() })?;
    Ok(CursorExecutable {
        path,
        ambiguous_name,
        version,
    })
}

pub fn locate() -> Result<CursorExecutable, CursorUnavailable> {
    locate_with(
        &|| crate::managed_runtime::managed_entrypoint(HARNESS_ID),
        &binary::resolve,
        &binary::version_at,
    )
}

pub fn system_executable() -> Option<PathBuf> {
    binary::resolve(PUBLISHED_EXECUTABLE).or_else(|| binary::resolve(AMBIGUOUS_EXECUTABLE))
}

pub fn login_executable() -> Result<PathBuf, CursorUnavailable> {
    login_executable_of(locate()?)
}

fn login_executable_of(executable: CursorExecutable) -> Result<PathBuf, CursorUnavailable> {
    if executable.ambiguous_name {
        return Err(CursorUnavailable::Unidentified {
            version: executable.version,
            reported: None,
        });
    }
    Ok(executable.path)
}

fn configured_key() -> Option<String> {
    KEY_VARIABLES.iter().find_map(|name| {
        std::env::var(name)
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    })
}

fn launch_for(executable: &Path, cwd: &Path, key: Option<&str>, timeout: Duration) -> AcpLaunch {
    let mut launch = AcpLaunch::new(executable, cwd)
        .arg(ACP_SUBCOMMAND)
        .handshake_timeout(timeout);
    if let Some(key) = key {
        launch = launch.env(KEY_VARIABLES[0], key);
    }
    launch
}

fn redact(text: &str, key: Option<&str>) -> String {
    match key.filter(|key| !key.is_empty()) {
        Some(key) => text.replace(key, "[redacted]"),
        None => text.to_owned(),
    }
}

fn probe(
    executable: &CursorExecutable,
    timeout: Duration,
) -> Result<CursorProfile, CursorUnavailable> {
    let key = configured_key();
    let launch = launch_for(
        &executable.path,
        &std::env::temp_dir(),
        key.as_deref(),
        timeout,
    )
    .ledger_kind("acp.discovery");
    let capabilities = match AcpSession::probe(launch) {
        Ok(capabilities) => capabilities,
        Err(error) => {
            return Err(classify_probe_failure(
                &executable.version,
                &error,
                key.as_deref(),
            ))
        }
    };
    let profile = read_profile(executable, &capabilities, &AcpSessionState::default());
    let profile = profile?;
    if executable.ambiguous_name && !identifies_as_cursor(profile.agent_name.as_deref()) {
        return Err(CursorUnavailable::Unidentified {
            version: executable.version.clone(),
            reported: profile.agent_name,
        });
    }
    Ok(profile)
}

fn setup_profile(executable: &CursorExecutable) -> Result<CursorProfile, CursorUnavailable> {
    let profile = probe(executable, PROBE_TIMEOUT)?;
    let directory = tempfile::tempdir().map_err(|error| CursorUnavailable::ProbeFailed {
        version: executable.version.clone(),
        reason: error.to_string(),
    })?;
    let key = configured_key();
    let session = AcpSession::connect(
        launch_for(
            &executable.path,
            directory.path(),
            key.as_deref(),
            crate::acp_session::DEFAULT_HANDSHAKE_TIMEOUT,
        )
        .ledger_kind("acp.setup"),
    )
    .map_err(|error| classify_probe_failure(&executable.version, &error, key.as_deref()))?;
    let established = profile_after_session(&profile, &session);
    session.shutdown(ShutdownReason::Completed);
    Ok(established)
}

fn setup_and_record(
    cache: &Arc<RwLock<Option<CachedProbe>>>,
    gate: &Arc<Mutex<()>>,
    located: Result<CursorExecutable, CursorUnavailable>,
) -> Result<CursorProfile, CursorUnavailable> {
    let _in_flight = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (executable, version, outcome) = match located {
        Ok(executable) => {
            let outcome = setup_profile(&executable);
            (executable.path, executable.version, outcome)
        }
        Err(reason) => (PathBuf::new(), String::new(), Err(reason)),
    };
    *cache.write().unwrap() = Some(CachedProbe {
        executable,
        version,
        outcome: outcome.clone(),
    });
    outcome
}

fn identifies_as_cursor(agent_name: Option<&str>) -> bool {
    agent_name.is_some_and(|name| name.to_ascii_lowercase().contains(VENDOR_MARKER))
}

fn classify_probe_failure(version: &str, error: &AcpError, key: Option<&str>) -> CursorUnavailable {
    match error {
        AcpError::Launch { reason } => CursorUnavailable::ProbeFailed {
            version: version.to_owned(),
            reason: redact(reason, key),
        },
        AcpError::HandshakeTimeout { output, .. } | AcpError::HandshakeFailed { output, .. } => {
            CursorUnavailable::NotProtocol {
                version: version.to_owned(),
                output: output.as_deref().map(|output| redact(output, key)),
            }
        }
        AcpError::AuthenticationRequired { .. } => CursorUnavailable::NeedsSignIn {
            version: version.to_owned(),
        },
        other => CursorUnavailable::ProbeFailed {
            version: version.to_owned(),
            reason: redact(&other.to_string(), key),
        },
    }
}

fn read_profile(
    executable: &CursorExecutable,
    capabilities: &AcpCapabilities,
    state: &AcpSessionState,
) -> Result<CursorProfile, CursorUnavailable> {
    let models = model_options(&state.config_options);
    let default_model = model_catalog::preselected_default(&models).map(|model| model.id.clone());
    Ok(CursorProfile {
        executable: executable.path.clone(),
        version: executable.version.clone(),
        agent_name: capabilities.agent_name.clone(),
        load_session: capabilities.load_session,
        resume_session: capabilities.resume_session,
        additional_directories: capabilities.additional_directories,
        prompt_images: capabilities.prompt_images,
        auth_methods: capabilities
            .auth_methods
            .iter()
            .map(|method| method.id.clone())
            .collect(),
        session_opened: false,
        modes: state
            .modes
            .as_ref()
            .map(|modes| {
                modes
                    .available_modes
                    .iter()
                    .map(|mode| mode.id.0.to_string())
                    .collect()
            })
            .unwrap_or_default(),
        current_mode: state
            .modes
            .as_ref()
            .map(|modes| modes.current_mode_id.0.to_string()),
        models,
        default_model,
    })
}

fn profile_after_session(profile: &CursorProfile, session: &AcpSession) -> CursorProfile {
    let mut refreshed = profile.clone();
    refreshed.session_opened = true;
    refreshed.modes = session
        .session_state()
        .modes
        .as_ref()
        .map(|modes| {
            modes
                .available_modes
                .iter()
                .map(|mode| mode.id.0.to_string())
                .collect()
        })
        .unwrap_or_default();
    refreshed.current_mode = session
        .session_state()
        .modes
        .as_ref()
        .map(|modes| modes.current_mode_id.0.to_string());
    refreshed.models = model_options(&session.session_state().config_options);
    refreshed.default_model =
        model_catalog::preselected_default(&refreshed.models).map(|model| model.id.clone());
    refreshed
}

pub fn advertised_auth_method(profile: &CursorProfile) -> Option<&str> {
    profile.auth_methods.first().map(String::as_str)
}

fn model_options(options: &[SessionConfigOption]) -> Vec<ModelOption> {
    let Some(select) = model_selector(options) else {
        return Vec::new();
    };
    let values = flatten_options(&select.options);
    let current = select.current_value.0.to_string();
    let models: Vec<ModelOption> = values
        .into_iter()
        .map(|(id, label)| ModelOption {
            id,
            label,
            tier: CapabilityTier::Standard,
            available: true,
            compatible: true,
            lifecycle: ModelLifecycle::Unknown,
            source: ModelCatalogSource::RuntimeApi,
            supported_effort_levels: Vec::new(),
            speed_tiers: Vec::new(),
            default_for_tier: false,
        })
        .collect();
    model_catalog::normalize(
        ModelCatalogSource::RuntimeApi,
        models.into_iter().map(|model| {
            let provider_default = model.id == current;
            CatalogCandidate {
                id: model.id,
                label: model.label,
                tier: model.tier,
                available: model.available,
                compatible: model.compatible,
                lifecycle: if provider_default {
                    ModelLifecycle::Stable
                } else {
                    model.lifecycle
                },
                supported_effort_levels: model.supported_effort_levels,
                speed_tiers: model.speed_tiers,
                promotion_priority: i64::from(provider_default),
            }
        }),
    )
}

fn model_selector(options: &[SessionConfigOption]) -> Option<&SessionConfigSelect> {
    options.iter().find_map(|option| {
        matches!(option.category, Some(SessionConfigOptionCategory::Model))
            .then(|| match &option.kind {
                SessionConfigKind::Select(select) => Some(select),
                _ => None,
            })
            .flatten()
    })
}

fn flatten_options(options: &SessionConfigSelectOptions) -> Vec<(String, String)> {
    match options {
        SessionConfigSelectOptions::Ungrouped(values) => values
            .iter()
            .map(|value| (value.value.0.to_string(), value.name.clone()))
            .collect(),
        SessionConfigSelectOptions::Grouped(groups) => groups
            .iter()
            .flat_map(|group| {
                group.options.iter().map(move |value| {
                    (
                        value.value.0.to_string(),
                        format!("{} · {}", group.name, value.name),
                    )
                })
            })
            .collect(),
        _ => Vec::new(),
    }
}

pub(crate) fn cursor_context_inventory(
    lifecycle_phase: ContextLifecyclePhase,
) -> Result<Vec<AdapterContextInventory>, BridgeError> {
    let observations = || {
        vec![
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::ProviderBaseInstructions,
                match lifecycle_phase {
                    ContextLifecyclePhase::Start => "The agent protocol has no field in which Cursor reports the base instructions it opens a session with",
                    ContextLifecyclePhase::Resume => "The agent protocol has no field in which Cursor reports the base instructions retained for a reloaded session",
                    ContextLifecyclePhase::PerTurn => "A prompt carries content blocks and nothing about the provider instructions Cursor prepends to them",
                },
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::ToolSchemas,
                "Cursor reports tool calls as they happen and never the schemas it presented to the model",
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::McpDynamicTools,
                "Bridge names the connectors a session may use and Cursor does not report which of them reached the model",
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::SkillsPlugins,
                "Cursor advertises slash commands without saying which skills or plugins contribute context behind them",
            ),
            ContextSegmentObservation::unavailable(
                ContextSegmentClass::AgentDefinitions,
                "Cursor runs its own sub-agents and the protocol carries no definition of them",
            ),
        ]
    };
    let mut inventories = Vec::new();
    if lifecycle_phase != ContextLifecyclePhase::PerTurn {
        inventories.push(AdapterContextInventory::new(
            HARNESS_ID,
            ContextInventoryScope::Catalog,
            lifecycle_phase,
            observations(),
        )?);
    }
    inventories.push(AdapterContextInventory::new(
        HARNESS_ID,
        ContextInventoryScope::TurnPresented,
        lifecycle_phase,
        observations(),
    )?);
    Ok(inventories)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct OfferedOption {
    id: String,
    kind: String,
}

fn option_for_decision<'a>(decision: &str, options: &'a [OfferedOption]) -> Option<&'a str> {
    let by_kind = |wanted: &str| {
        options
            .iter()
            .find(|option| option.kind == wanted)
            .map(|option| option.id.as_str())
    };
    match decision {
        "accept" => by_kind("allow_once"),
        "acceptForSession" => by_kind("allow_always").or_else(|| by_kind("allow_once")),
        "decline" | "cancel" => by_kind("reject_once").or_else(|| by_kind("reject_always")),
        _ => None,
    }
}

pub struct CursorRuntime {
    session: Arc<AcpSession>,
    provider_session_id: String,
    current_turn: Arc<Mutex<Option<String>>>,
    approvals: Arc<Mutex<BTreeMap<u64, Vec<OfferedOption>>>>,
    events: Arc<Mutex<Option<Arc<crate::frame_queue::FrameSender>>>>,
    pending_instructions: Mutex<Option<String>>,
    pumping: Arc<AtomicBool>,
    context_inventory: Mutex<Vec<AdapterContextInventory>>,
    stopped: bool,
}

impl CursorRuntime {
    fn closed(&self) -> BridgeError {
        BridgeError::Invalid(format!(
            "The Cursor session is no longer running{}",
            self.session
                .failure_context()
                .map(|context| format!(": {}", redact(&context, configured_key().as_deref())))
                .unwrap_or_default()
        ))
    }
}

impl AdapterRuntime for CursorRuntime {
    fn process_id(&self) -> u32 {
        self.session.process_id().unwrap_or_default()
    }

    fn provider_session_id(&self) -> &str {
        &self.provider_session_id
    }

    fn current_turn(&self) -> Arc<Mutex<Option<String>>> {
        self.current_turn.clone()
    }

    fn event_queue_metrics(&self) -> Option<crate::frame_queue::QueueMetricsSnapshot> {
        Some(self.session.queue_metrics())
    }

    fn context_inventory(&self) -> Vec<AdapterContextInventory> {
        self.context_inventory.lock().unwrap().clone()
    }

    fn send_turn(&self, text: &str) -> Result<(), BridgeError> {
        self.send_turn_with_context(text, crate::adapters::TurnContext::default())
    }

    fn send_turn_with_context(
        &self,
        text: &str,
        context: crate::adapters::TurnContext<'_>,
    ) -> Result<(), BridgeError> {
        self.send_turn_with_images(text, context, &[])
    }

    fn supports_images(&self) -> bool { self.session.capabilities().prompt_images }

    fn send_turn_with_images(&self, text: &str, context: crate::adapters::TurnContext<'_>, images: &[bridge_protocol::messages::TurnImage]) -> Result<(), BridgeError> {
        if !images.is_empty() && !self.supports_images() {
            return Err(BridgeError::Invalid("This Cursor runtime does not accept image attachments".into()));
        }
        let images = images.to_vec();
        if self.session.is_closed() {
            return Err(self.closed());
        }
        let events = self
            .events
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| self.closed())?;
        let turn_id = format!("turn-{}", uuid::Uuid::new_v4());
        let mut started = NormalizedEvent::new("turn.started");
        started.data = json!({"turnId": turn_id});
        let text = crate::adapters::folded_message(
            self.pending_instructions.lock().unwrap().take(),
            context,
            text,
        );
        let session = self.session.clone();
        thread::Builder::new()
            .name("cursor-turn".into())
            .spawn(move || {
                if events.send_durable(encode_event(&started)).is_err() { return; }
                if let Err(error) = session.prompt_with_images(&text, &images) {
                    let reason = redact(&error.to_string(), configured_key().as_deref());
                    let event = crate::acp_events::runtime_failed_event(error.code(), &reason);
                    drop(events.send_durable(encode_event(&event)));
                }
            })
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        crate::context_inventory::record_runtime_inventory(
            &self.context_inventory,
            cursor_context_inventory(ContextLifecyclePhase::PerTurn)?,
        );
        Ok(())
    }

    fn interrupt(&self) -> Result<(), BridgeError> {
        self.session
            .cancel()
            .map_err(|error| BridgeError::Invalid(error.to_string()))
    }

    fn respond(&self, request_id: Value, decision: &str) -> Result<(), BridgeError> {
        self.respond_with_option(request_id, decision, None)
    }

    fn respond_with_option(
        &self,
        request_id: Value,
        decision: &str,
        exact_option_id: Option<&str>,
    ) -> Result<(), BridgeError> {
        let request_id = request_id.as_u64().ok_or_else(|| {
            BridgeError::Invalid(format!("Cursor approval id {request_id} is not a number"))
        })?;
        let options = self
            .approvals
            .lock()
            .unwrap()
            .get(&request_id)
            .cloned()
            .ok_or_else(|| {
                BridgeError::Invalid("This Cursor approval is no longer outstanding".into())
            })?;
        let option_id = if let Some(exact) = exact_option_id {
            let offered = options
                .iter()
                .find(|option| option.id == exact)
                .ok_or_else(|| {
                    BridgeError::Invalid(format!("Cursor did not offer option {exact:?}"))
                })?;
            let compatible = option_for_decision(decision, std::slice::from_ref(offered));
            compatible.ok_or_else(|| {
                BridgeError::Invalid(format!(
                    "Cursor option {exact:?} does not represent decision {decision:?}"
                ))
            })?
        } else {
            option_for_decision(decision, &options).ok_or_else(|| {
                BridgeError::Invalid(format!(
                    "Cursor did not offer an option for the decision {decision:?}"
                ))
            })?
        };
        self.session
            .answer_approval(request_id, option_id)
            .map_err(|error| BridgeError::Invalid(error.to_string()))
    }

    fn failure_context(&mut self) -> Option<String> {
        self.session
            .failure_context()
            .map(|context| redact(&context, configured_key().as_deref()))
    }

    fn stop(&mut self, reason: ShutdownReason) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.session.shutdown(reason);
        self.pumping.store(false, Ordering::Release);
        drop(self.events.lock().unwrap().take());
    }
}

impl Drop for CursorRuntime {
    fn drop(&mut self) {
        self.stop(ShutdownReason::AppShutdown);
    }
}

struct CursorEventReader {
    lines: crate::frame_queue::FrameReceiver,
    pending: Vec<u8>,
    consumed: usize,
}

impl Read for CursorEventReader {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let taken = {
            let available = self.fill_buf()?;
            let taken = available.len().min(buffer.len());
            buffer[..taken].copy_from_slice(&available[..taken]);
            taken
        };
        self.consume(taken);
        Ok(taken)
    }
}

impl BufRead for CursorEventReader {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        if self.consumed == self.pending.len() {
            match self.lines.recv() {
                Ok(line) => {
                    self.pending = line.into_bytes();
                    self.pending.push(b'\n');
                    self.consumed = 0;
                }
                Err(_) => {
                    self.pending.clear();
                    self.consumed = 0;
                }
            }
        }
        Ok(&self.pending[self.consumed..])
    }

    fn consume(&mut self, amount: usize) {
        self.consumed = (self.consumed + amount).min(self.pending.len());
    }
}

fn encode_event(event: &NormalizedEvent) -> String {
    json!({
        "kind": event.kind,
        "itemId": event.item_id,
        "role": event.role,
        "status": event.status,
        "title": event.title,
        "text": event.text,
        "data": event.data,
    })
    .to_string()
}

fn decode_event(value: &Value) -> Option<NormalizedEvent> {
    let text_at = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    Some(NormalizedEvent {
        kind: value.get("kind").and_then(Value::as_str)?.to_owned(),
        item_id: text_at("itemId"),
        role: text_at("role"),
        status: text_at("status"),
        title: text_at("title"),
        text: text_at("text"),
        data: value.get("data").cloned().unwrap_or(Value::Null),
    })
}

fn send_cursor_event(sender: &crate::frame_queue::FrameSender, event: &NormalizedEvent) -> Result<(), crate::frame_queue::Disconnected> {
    if event.kind == "reasoning.delta" {
        sender.send_transient(encode_event(event)).map(|_| ())
    } else {
        sender.send_durable(encode_event(event))
    }
}

fn pump_events(
    session: Arc<AcpSession>,
    events: Arc<crate::frame_queue::FrameSender>,
    runtime_sender: Arc<Mutex<Option<Arc<crate::frame_queue::FrameSender>>>>,
    approvals: Arc<Mutex<BTreeMap<u64, Vec<OfferedOption>>>>,
    pumping: Arc<AtomicBool>,
) {
    'pump: loop {
        let drained = session.drain();
        let idle = drained.is_empty();
        for event in &drained {
            record_approval(&approvals, event);
            if send_cursor_event(&events, event).is_err() {
                break 'pump;
            }
        }
        if idle {
            if session.is_closed() || !pumping.load(Ordering::Acquire) {
                for event in session.drain() {
                    record_approval(&approvals, &event);
                    if send_cursor_event(&events, &event).is_err() {
                        break 'pump;
                    }
                }
                break 'pump;
            }
            thread::sleep(EVENT_POLL_INTERVAL);
        }
    }
    drop(runtime_sender.lock().unwrap().take());
}

fn record_approval(
    approvals: &Arc<Mutex<BTreeMap<u64, Vec<OfferedOption>>>>,
    event: &NormalizedEvent,
) {
    let Some(request_id) = event.data.pointer("/requestId").and_then(Value::as_u64) else {
        return;
    };
    match event.kind.as_str() {
        "permission.requested" => {
            let offered = event
                .data
                .pointer("/options")
                .and_then(Value::as_array)
                .map(|options| {
                    options
                        .iter()
                        .filter_map(|option| {
                            Some(OfferedOption {
                                id: option.get("id").and_then(Value::as_str)?.to_owned(),
                                kind: option
                                    .get("kind")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default()
                                    .to_owned(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            approvals.lock().unwrap().insert(request_id, offered);
        }
        "approval.settled" => {
            approvals.lock().unwrap().remove(&request_id);
        }
        _ => {}
    }
}

fn launch(
    profile: &CursorProfile,
    cwd: &str,
    model: Option<&str>,
    instructions: Option<&str>,
    account: Option<&crate::provider_accounts::AccountLaunch>,
    on_progress: Option<crate::adapters::StartupProgress<'_>>,
    bridge_server: Option<crate::mcp_apps::ServerLaunch>,
    sandbox: Option<&crate::worker_sandbox::ReadOnlySandbox>,
) -> Result<(StartedAdapter, CursorProfile), BridgeError> {
    let key = match account {
        Some(account) => account.value(KEY_VARIABLES[0]).map(str::to_owned),
        None => configured_key(),
    };
    if let Some(on_progress) = on_progress {
        on_progress(StartupPhase::Spawning);
    }
    let mut spawn = launch_for(
        &profile.executable,
        Path::new(cwd),
        key.as_deref(),
        crate::acp_session::DEFAULT_HANDSHAKE_TIMEOUT,
    );
    for (name, value) in crate::provider_accounts::account_env(account) {
        spawn = spawn.env(name, value);
    }
    if let Some(server) = bridge_server {
        for entry in server.acp_entries() {
            spawn = spawn.mcp_server(entry);
        }
    }
    if let Some(sandbox) = sandbox {
        spawn = spawn.read_only(sandbox)?;
    }
    let session = AcpSession::connect(spawn).map_err(|error| launch_error(&error, key.as_deref()))?;
    let established_profile = profile_after_session(profile, &session);
    if let Some(on_progress) = on_progress {
        on_progress(StartupPhase::Handshake);
    }
    if let Some(model) = model {
        if let Err(error) = apply_model(&session, model) {
            session.shutdown(ShutdownReason::Failed);
            return Err(error);
        }
    }
    let session = Arc::new(session);
    if let Some(on_progress) = on_progress {
        on_progress(StartupPhase::SessionOpen);
    }
    let (sender, receiver, _) = crate::frame_queue::bounded_frame_queue(crate::frame_queue::QueueBudget::default());
    let sender = Arc::new(sender);
    let approvals = Arc::new(Mutex::new(BTreeMap::new()));
    let pumping = Arc::new(AtomicBool::new(true));
    let runtime_sender = Arc::new(Mutex::new(Some(sender.clone())));
    thread::Builder::new()
        .name("cursor-events".into())
        .spawn({
            let session = session.clone();
            let sender = sender.clone();
            let runtime_sender = runtime_sender.clone();
            let approvals = approvals.clone();
            let pumping = pumping.clone();
            move || pump_events(session, sender, runtime_sender, approvals, pumping)
        })
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let runtime = CursorRuntime {
        provider_session_id: session.provider_session_id().to_owned(),
        session,
        current_turn: Arc::new(Mutex::new(None)),
        approvals,
        events: runtime_sender,
        pending_instructions: Mutex::new(
            instructions
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned),
        ),
        pumping,
        context_inventory: Mutex::new(cursor_context_inventory(ContextLifecyclePhase::Start)?),
        stopped: false,
    };
    Ok((
        StartedAdapter {
            runtime: Box::new(runtime),
            reader: Box::new(CursorEventReader {
                lines: receiver,
                pending: Vec::new(),
                consumed: 0,
            }),
            startup_messages: Vec::new(),
            skills_dropped: false,
        },
        established_profile,
    ))
}

fn apply_model(session: &AcpSession, model: &str) -> Result<(), BridgeError> {
    let models = model_options(&session.session_state().config_options);
    let advertised = models
        .iter()
        .find(|option| option.id == model)
        .ok_or_else(|| {
            BridgeError::Invalid(format!(
                "Cursor model {model:?} is not one this build of the agent offers"
            ))
        })?;
    let Some(option_id) = model_selector_id(&session.session_state().config_options) else {
        return Err(BridgeError::Invalid(
            "Cursor did not advertise a model selector for this session".into(),
        ));
    };
    session
        .set_config_option(
            &option_id,
            agent_client_protocol::schema::v1::SessionConfigOptionValue::value_id(
                advertised.id.clone(),
            ),
        )
        .map(drop)
        .map_err(|error| BridgeError::Invalid(error.to_string()))
}

fn model_selector_id(options: &[SessionConfigOption]) -> Option<String> {
    options
        .iter()
        .find(|option| {
            matches!(option.category, Some(SessionConfigOptionCategory::Model))
                && matches!(option.kind, SessionConfigKind::Select(_))
        })
        .map(|option| option.id.0.to_string())
}

fn launch_error(error: &AcpError, key: Option<&str>) -> BridgeError {
    match error {
        AcpError::AuthenticationRequired { .. } => {
            BridgeError::Invalid(format!("Cursor is not signed in; run {SIGN_IN_COMMAND}"))
        }
        other => BridgeError::Invalid(redact(&other.to_string(), key)),
    }
}

pub struct CursorAdapter {
    probe: Arc<RwLock<Option<CachedProbe>>>,
    probing: Arc<Mutex<()>>,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl CursorAdapter {
    pub fn new(on_discovered: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        let adapter = Self {
            probe: Arc::new(RwLock::new(None)),
            probing: Arc::new(Mutex::new(())),
            notify: on_discovered,
        };
        let probe = adapter.probe.clone();
        let probing = adapter.probing.clone();
        let notify = adapter.notify.clone();
        let _ = thread::Builder::new()
            .name("cursor-discover".into())
            .spawn(move || {
                drop(store_probe(&probe, &probing));
                if let Some(notify) = notify {
                    notify();
                }
            });
        adapter
    }

    fn profile(&self) -> Result<CursorProfile, CursorUnavailable> {
        let executable = locate()?;
        if let Some(cached) = self.probe.read().unwrap().as_ref() {
            if cached.describes(&executable) {
                return cached.outcome.clone();
            }
        }
        store_probe(&self.probe, &self.probing)
    }
}

#[cfg(test)]
impl CursorAdapter {
    fn with_probe(outcome: Result<CursorProfile, CursorUnavailable>) -> Self {
        let executable = outcome
            .as_ref()
            .map(|profile| profile.executable.clone())
            .unwrap_or_default();
        let version = outcome
            .as_ref()
            .map(|profile| profile.version.clone())
            .unwrap_or_default();
        Self {
            probe: Arc::new(RwLock::new(Some(CachedProbe {
                executable,
                version,
                outcome,
            }))),
            probing: Arc::new(Mutex::new(())),
            notify: None,
        }
    }
}

fn store_probe(
    cache: &Arc<RwLock<Option<CachedProbe>>>,
    gate: &Arc<Mutex<()>>,
) -> Result<CursorProfile, CursorUnavailable> {
    let _in_flight = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let located = locate();
    if let Ok(executable) = located.as_ref() {
        if let Some(cached) = cache.read().unwrap().as_ref() {
            if cached.describes(executable) {
                return cached.outcome.clone();
            }
        }
    }
    probe_and_record(cache, located)
}

fn refresh_probe(
    cache: &Arc<RwLock<Option<CachedProbe>>>,
    gate: &Arc<Mutex<()>>,
) -> Result<CursorProfile, CursorUnavailable> {
    let _in_flight = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    probe_and_record(cache, locate())
}

fn probe_and_record(
    cache: &Arc<RwLock<Option<CachedProbe>>>,
    located: Result<CursorExecutable, CursorUnavailable>,
) -> Result<CursorProfile, CursorUnavailable> {
    let (executable, version, outcome) = match located {
        Ok(executable) => {
            let mut outcome = probe(&executable, PROBE_TIMEOUT);
            {
                let previous = cache.read().unwrap();
                if let (Ok(fresh), Some(cached)) = (&mut outcome, previous.as_ref()) {
                    if cached.describes(&executable) {
                        if let Ok(established) = &cached.outcome {
                            if established.session_opened {
                                fresh.session_opened = true;
                                fresh.models = established.models.clone();
                                fresh.default_model = established.default_model.clone();
                                fresh.modes = established.modes.clone();
                                fresh.current_mode = established.current_mode.clone();
                            }
                        }
                    }
                }
            }
            (executable.path.clone(), executable.version.clone(), outcome)
        }
        Err(reason) => (PathBuf::new(), String::new(), Err(reason)),
    };
    *cache.write().unwrap() = Some(CachedProbe {
        executable,
        version,
        outcome: outcome.clone(),
    });
    outcome
}

impl crate::adapters::HarnessAdapter for CursorAdapter {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn prepare_setup(&self) -> Result<(), BridgeError> {
        let result = setup_and_record(&self.probe, &self.probing, locate());
        if let Some(notify) = &self.notify {
            notify();
        }
        result
            .map(|_| ())
            .map_err(|reason| BridgeError::Invalid(reason.reason()))
    }

    fn refresh_availability(&self) {
        let probe = self.probe.clone();
        let probing = self.probing.clone();
        let notify = self.notify.clone();
        let _ = thread::Builder::new()
            .name("cursor-refresh".into())
            .spawn(move || {
                drop(refresh_probe(&probe, &probing));
                if let Some(notify) = notify {
                    notify();
                }
            });
    }

    fn descriptor(&self) -> AdapterDescriptor {
        let cached = self.probe.read().unwrap().clone();
        let outcome = cached.as_ref().map(|cached| &cached.outcome);
        let profile = outcome.and_then(|outcome| outcome.as_ref().ok());
        let unavailable = outcome.and_then(|outcome| outcome.as_ref().err());
        let blocked = profile.is_none().then(|| match unavailable {
            Some(reason) => (reason.kind(), reason.reason()),
            None if binary::resolve(PUBLISHED_EXECUTABLE).is_none()
                && binary::resolve(AMBIGUOUS_EXECUTABLE).is_none() =>
            {
                (UnavailableKind::CannotStart, CursorUnavailable::NotInstalled.reason())
            }
            None => (UnavailableKind::NotReady, "Cursor has not finished starting".into()),
        });
        AdapterDescriptor {
            id: HARNESS_ID.into(),
            label: HARNESS_LABEL.into(),
            available: profile.is_some(),
            auth_state: match (profile, unavailable) {
                (Some(profile), _) if profile.session_opened => AuthState::SignedIn,
                (Some(_), _) => AuthState::Unknown,
                (None, Some(reason)) => reason.auth_state(),
                (None, None) => AuthState::Unknown,
            },
            version: cached
                .as_ref()
                .filter(|cached| !cached.version.is_empty())
                .map(|cached| cached.version.clone()),
            capabilities: crate::builtin_compatibility::acp_descriptor_capabilities(),
            sandbox_modes: crate::builtin_compatibility::CURSOR_SANDBOXES.to_vec(),
            unavailable_kind: blocked.as_ref().map(|(kind, _)| *kind),
            unavailable_reason: blocked.map(|(_, reason)| reason),
            models: profile
                .map(|profile| profile.models.clone())
                .unwrap_or_default(),
            default_model: profile.and_then(|profile| profile.default_model.clone()),
            model_catalog: ModelCatalogDiagnostics {
                source: ModelCatalogSource::RuntimeApi,
                fetched_at: None,
                expires_at: None,
                stale: false,
                last_error: unavailable.map(|reason| reason.reason()),
            },
        }
    }

    fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        if request.read_only_sandbox.is_some()
            || matches!(request.write_mode, Some(WriteMode::ReadOnly))
        {
            return Err(BridgeError::Invalid(
                "Cursor read-only workers are unsupported because its CLI is spawned by the agent \
                 protocol client rather than inside the offline sandbox; refusing to start without \
                 isolation"
                    .into(),
            ));
        }
        if request.briefing.is_some() {
            return Err(BridgeError::Invalid(
                "Cursor cannot run a briefing: it has no certified permission representation, so \
                 an empty tool scope cannot be enforced on it"
                    .into(),
            ));
        }
        let profile = self
            .profile()
            .map_err(|reason| BridgeError::Invalid(reason.reason()))?;
        let (started, established_profile) = launch(
            &profile,
            request.cwd,
            request.model,
            request.instructions,
            request.account,
            request.on_progress,
            crate::mcp_apps::attaches_to(request.interactive, request.write_mode, request.read_only_sandbox, request.briefing)
                .then(|| crate::mcp_apps::ServerLaunch::for_session(request.session_id))
                .flatten(),
            None,
        )?;
        *self.probe.write().unwrap() = Some(CachedProbe {
            executable: established_profile.executable.clone(),
            version: established_profile.version.clone(),
            outcome: Ok(established_profile),
        });
        if let Some(notify) = &self.notify {
            notify();
        }
        Ok(started)
    }

    fn start_reviewer(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        let sandbox = crate::acp_harness::reviewer_sandbox("Cursor", &request)?;
        let profile = self
            .profile()
            .map_err(|reason| BridgeError::Invalid(reason.reason()))?;
        let (started, _) = launch(
            &profile,
            request.cwd,
            request.model,
            request.instructions,
            request.account,
            request.on_progress,
            None,
            Some(sandbox),
        )?;
        Ok(started)
    }

    fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        Err(BridgeError::Invalid(RESUME_UNAVAILABLE.into()))
    }

    fn supports_native_resume(&self) -> bool {
        false
    }

    fn normalize(&self, value: &Value) -> Vec<NormalizedEvent> {
        decode_event(value).into_iter().collect()
    }
}

const RESUME_UNAVAILABLE: &str =
    "Cursor advertises history replay and not resumption, so Bridge restores its sessions from \
     a checkpoint rather than resuming them natively";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp_events::AcpTurnOutcome;
    use crate::adapters::HarnessAdapter;
    use agent_client_protocol::schema::v1::{SessionConfigSelectGroup, SessionConfigSelectOption};

    struct FakeCli {
        mode: &'static str,
        version: &'static str,
        agent_name: &'static str,
    }

    impl FakeCli {
        const fn speaking_protocol() -> Self {
            Self {
                mode: "protocol",
                version: "2026.07.23-e383d2b",
                agent_name: "Cursor Agent",
            }
        }

        const fn mode(mut self, mode: &'static str) -> Self {
            self.mode = mode;
            self
        }

        const fn version(mut self, version: &'static str) -> Self {
            self.version = version;
            self
        }

        const fn agent_name(mut self, agent_name: &'static str) -> Self {
            self.agent_name = agent_name;
            self
        }

        fn install(&self, directory: &Path, name: &str) -> PathBuf {
            let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../testing/fixtures/cursor-fake-cli.sh");
            let path = directory.join(name);
            std::fs::write(
                directory.join(format!("{name}.fixture-config")),
                format!("{}\n{}\n{}\n", self.version, self.mode, self.agent_name),
            )
            .expect("the fake CLI data is written");
            std::os::unix::fs::symlink(&fixture, &path)
                .expect("the stable fake CLI is published");
            path
        }
    }

    fn search_path(directory: &Path) -> impl Fn(&str) -> Option<PathBuf> + '_ {
        move |name| {
            let path = directory.join(name);
            path.is_file().then_some(path)
        }
    }

    fn locate_in(directory: &Path) -> Result<CursorExecutable, CursorUnavailable> {
        locate_with(&|| None, &search_path(directory), &binary::version_at)
    }

    fn locate_managed(
        managed: &Path,
        directory: &Path,
    ) -> Result<CursorExecutable, CursorUnavailable> {
        locate_with(
            &|| Some(managed.to_path_buf()),
            &search_path(directory),
            &binary::version_at,
        )
    }

    fn temp_directory() -> tempfile::TempDir {
        tempfile::tempdir().expect("a temp directory")
    }

    fn select_option(value: &str, name: &str) -> SessionConfigSelectOption {
        SessionConfigSelectOption::new(value.to_owned(), name.to_owned())
    }

    fn model_selector_option(
        current: &str,
        options: SessionConfigSelectOptions,
    ) -> SessionConfigOption {
        let mut option = SessionConfigOption::new(
            "model".to_owned(),
            "Model".to_owned(),
            SessionConfigKind::Select(SessionConfigSelect::new(current.to_owned(), options)),
        );
        option.category = Some(SessionConfigOptionCategory::Model);
        option
    }

    fn offered(id: &str, kind: &str) -> OfferedOption {
        OfferedOption {
            id: id.to_owned(),
            kind: kind.to_owned(),
        }
    }

    #[test]
    fn setup_check_learns_session_facts_without_a_prompt_and_refresh_preserves_them() {
        let directory = temp_directory();
        let path = FakeCli::speaking_protocol().install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).unwrap();
        let adapter = CursorAdapter::with_probe(probe(&executable, PROBE_TIMEOUT));
        assert_eq!(adapter.descriptor().auth_state, AuthState::Unknown);
        assert!(adapter.descriptor().models.is_empty());

        setup_and_record(&adapter.probe, &adapter.probing, Ok(executable.clone())).unwrap();
        let established = adapter.descriptor();
        assert_eq!(established.auth_state, AuthState::SignedIn);
        assert!(!established.models.is_empty());
        assert!(established.default_model.is_some());
        let trace_path = PathBuf::from(format!("{}.requests", path.display()));
        let trace = std::fs::read_to_string(&trace_path).unwrap();
        assert_eq!(trace.matches("\"method\":\"session/new\"").count(), 1);
        assert!(!trace.contains("session/prompt"));

        probe_and_record(&adapter.probe, Ok(executable)).unwrap();
        let refreshed = adapter.descriptor();
        assert_eq!(refreshed.auth_state, AuthState::SignedIn);
        assert_eq!(refreshed.models, established.models);
        assert_eq!(refreshed.default_model, established.default_model);
        let trace = std::fs::read_to_string(trace_path).unwrap();
        assert_eq!(
            trace.matches("\"method\":\"session/new\"").count(),
            1,
            "ordinary discovery never opens another session"
        );
        assert!(!trace.contains("session/prompt"));
    }

    #[test]
    fn setup_proof_is_cleared_when_the_build_changes_or_discovery_fails() {
        let directory = temp_directory();
        let _path = FakeCli::speaking_protocol().install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).unwrap();
        let adapter = CursorAdapter::with_probe(probe(&executable, PROBE_TIMEOUT));
        setup_and_record(&adapter.probe, &adapter.probing, Ok(executable.clone())).unwrap();
        let changed = CursorExecutable {
            version: "2026.08.01-aaaaaaa".into(),
            ..executable.clone()
        };
        probe_and_record(&adapter.probe, Ok(changed)).unwrap();
        assert_eq!(adapter.descriptor().auth_state, AuthState::Unknown);
        assert!(adapter.descriptor().models.is_empty());

        setup_and_record(&adapter.probe, &adapter.probing, Ok(executable)).unwrap();
        assert_eq!(adapter.descriptor().auth_state, AuthState::SignedIn);
        assert!(probe_and_record(&adapter.probe, Err(CursorUnavailable::NotInstalled)).is_err());
        assert!(!adapter.descriptor().available);
        assert!(adapter.descriptor().models.is_empty());
        assert_ne!(adapter.descriptor().auth_state, AuthState::SignedIn);
    }

    #[test]
    fn setup_sign_in_failure_replaces_old_proof_but_retains_installation_version() {
        let directory = temp_directory();
        let _path = FakeCli::speaking_protocol().install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).unwrap();
        let adapter = CursorAdapter::with_probe(probe(&executable, PROBE_TIMEOUT));
        setup_and_record(&adapter.probe, &adapter.probing, Ok(executable.clone())).unwrap();
        std::fs::write(
            directory
                .path()
                .join(format!("{PUBLISHED_EXECUTABLE}.fixture-config")),
            format!("{}\nneeds_login\nCursor Agent\n", executable.version),
        )
        .unwrap();
        assert!(matches!(
            setup_and_record(&adapter.probe, &adapter.probing, Ok(executable.clone())),
            Err(CursorUnavailable::NeedsSignIn { .. })
        ));
        let descriptor = adapter.descriptor();
        assert_eq!(descriptor.auth_state, AuthState::SignedOut);
        assert!(!descriptor.available);
        assert!(descriptor.models.is_empty());
        assert_eq!(descriptor.version, Some(executable.version));
    }

    #[test]
    fn the_published_name_wins_over_the_one_another_vendor_also_claims() {
        let directory = temp_directory();
        FakeCli::speaking_protocol().install(directory.path(), PUBLISHED_EXECUTABLE);
        FakeCli::speaking_protocol().install(directory.path(), AMBIGUOUS_EXECUTABLE);

        let found = locate_in(directory.path()).expect("both names resolve");
        assert_eq!(found.path, directory.path().join(PUBLISHED_EXECUTABLE));
        assert!(
            !found.ambiguous_name,
            "the published name needs no corroboration"
        );
        assert_eq!(found.version, "2026.07.23-e383d2b");
    }

    #[test]
    fn the_bare_name_is_taken_only_when_the_published_one_is_missing() {
        let directory = temp_directory();
        FakeCli::speaking_protocol().install(directory.path(), AMBIGUOUS_EXECUTABLE);

        let found = locate_in(directory.path()).expect("the bare name resolves");
        assert_eq!(found.path, directory.path().join(AMBIGUOUS_EXECUTABLE));
        assert!(
            found.ambiguous_name,
            "finding the shared name is not on its own evidence of the vendor"
        );
    }

    #[test]
    fn a_managed_payload_outranks_both_names_on_path() {
        let directory = temp_directory();
        FakeCli::speaking_protocol().install(directory.path(), PUBLISHED_EXECUTABLE);
        let managed_directory = temp_directory();
        let managed =
            FakeCli::speaking_protocol().install(managed_directory.path(), PUBLISHED_EXECUTABLE);

        let found = locate_managed(&managed, directory.path()).expect("the payload resolves");
        assert_eq!(
            found.path, managed,
            "an installed payload is the copy Bridge was asked to run"
        );
        assert!(
            !found.ambiguous_name,
            "Bridge extracted the payload from its own pinned recipe"
        );
    }

    #[test]
    fn a_sign_in_is_never_spawned_against_the_shared_name() {
        let directory = temp_directory();
        FakeCli::speaking_protocol().install(directory.path(), AMBIGUOUS_EXECUTABLE);
        let ambiguous = locate_in(directory.path()).expect("the bare name resolves");

        let refused = login_executable_of(ambiguous).unwrap_err();
        assert!(matches!(refused, CursorUnavailable::Unidentified { .. }));
        assert!(refused.reason().contains(PUBLISHED_EXECUTABLE));

        let published = temp_directory();
        FakeCli::speaking_protocol().install(published.path(), PUBLISHED_EXECUTABLE);
        let unambiguous = locate_in(published.path()).expect("the published name resolves");
        assert_eq!(
            login_executable_of(unambiguous).unwrap(),
            published.path().join(PUBLISHED_EXECUTABLE)
        );
    }

    #[test]
    fn a_refresh_takes_a_new_probe_even_when_the_build_is_unchanged() {
        let directory = temp_directory();
        FakeCli::speaking_protocol().install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).expect("the fake resolves");
        let stale = CachedProbe {
            executable: executable.path.clone(),
            version: executable.version.clone(),
            outcome: Err(CursorUnavailable::NeedsSignIn {
                version: executable.version.clone(),
            }),
        };
        assert!(
            stale.describes(&executable),
            "the stale record is exactly what the shortcut would serve"
        );
        let cache = Arc::new(RwLock::new(Some(stale)));
        let refreshed = probe_and_record(&cache, Ok(executable));
        assert!(
            refreshed.is_ok(),
            "a fresh handshake replaces the recorded sign-out: {refreshed:?}"
        );
        let recorded = cache
            .read()
            .unwrap()
            .as_ref()
            .expect("the cache is never emptied mid-refresh")
            .outcome
            .clone();
        assert!(
            recorded.is_ok(),
            "the replacement is what later reads serve"
        );
    }

    #[test]
    fn an_absent_executable_says_what_was_looked_for() {
        let directory = temp_directory();
        let reason = locate_in(directory.path()).unwrap_err();
        assert_eq!(reason, CursorUnavailable::NotInstalled);
        let sentence = reason.reason();
        assert!(sentence.contains(PUBLISHED_EXECUTABLE), "{sentence}");
        assert!(sentence.contains(AMBIGUOUS_EXECUTABLE), "{sentence}");
    }

    #[test]
    fn a_version_that_cannot_be_read_is_not_treated_as_new_enough() {
        let directory = temp_directory();
        let path = FakeCli::speaking_protocol()
            .version("")
            .install(directory.path(), PUBLISHED_EXECUTABLE);

        let reason = locate_in(directory.path()).unwrap_err();
        assert_eq!(reason, CursorUnavailable::UnreadableVersion { path });
        assert!(reason.reason().contains("did not report a version"));
    }

    #[test]
    fn a_probe_reads_capabilities_without_opening_a_session() {
        let directory = temp_directory();
        FakeCli::speaking_protocol().install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).expect("the fake CLI resolves");

        let profile =
            probe(&executable, PROBE_TIMEOUT).expect("the fake CLI completes a handshake");
        assert_eq!(profile.agent_name.as_deref(), Some("Cursor Agent"));
        assert!(profile.load_session, "history replay was advertised");
        assert!(
            !profile.resume_session,
            "resumption was not advertised and must not be inferred from replay"
        );
        assert!(!profile.additional_directories);
        assert_eq!(profile.auth_methods, ["cursor_login"]);
        assert!(!profile.session_opened);
        assert!(profile.modes.is_empty());
        assert!(profile.current_mode.is_none());
        assert!(profile.models.is_empty());
        assert!(profile.default_model.is_none());
    }

    #[test]
    fn a_build_that_answers_the_subcommand_with_terminal_output_fails_the_probe() {
        let directory = temp_directory();
        FakeCli::speaking_protocol()
            .mode("terminal")
            .install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).expect("the fake CLI resolves");

        let reason = probe(&executable, PROBE_TIMEOUT).unwrap_err();
        let CursorUnavailable::NotProtocol { version, output } = &reason else {
            panic!("a terminal-painting build is a failed probe, saw {reason:?}");
        };
        assert_eq!(version, "2026.07.23-e383d2b");
        let output = output
            .as_deref()
            .expect("what it printed is kept as evidence");
        assert!(
            output.contains("Cursor Agent"),
            "the non-protocol output is the explanation: {output}"
        );
        assert!(reason.reason().contains("terminal output"));
    }

    #[test]
    fn the_bare_name_counts_only_once_the_agent_says_who_it_is() {
        let directory = temp_directory();
        FakeCli::speaking_protocol()
            .agent_name("Other Vendor Agent")
            .install(directory.path(), AMBIGUOUS_EXECUTABLE);
        let ambiguous = locate_in(directory.path()).expect("the bare name resolves");

        let reason = probe(&ambiguous, PROBE_TIMEOUT).unwrap_err();
        assert_eq!(
            reason,
            CursorUnavailable::Unidentified {
                version: "2026.07.23-e383d2b".into(),
                reported: Some("Other Vendor Agent".into()),
            },
            "an unrelated agent under the shared name is not this harness"
        );
        assert!(reason.reason().contains(PUBLISHED_EXECUTABLE));

        let published = temp_directory();
        FakeCli::speaking_protocol()
            .agent_name("Other Vendor Agent")
            .install(published.path(), PUBLISHED_EXECUTABLE);
        let unambiguous = locate_in(published.path()).expect("the published name resolves");
        assert!(probe(&unambiguous, PROBE_TIMEOUT).is_ok());
    }

    #[test]
    fn a_probe_does_not_open_a_session_to_check_login() {
        let directory = temp_directory();
        FakeCli::speaking_protocol()
            .mode("needs_login")
            .install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).expect("the fake CLI resolves");

        let profile = probe(&executable, PROBE_TIMEOUT).unwrap();
        assert!(!profile.session_opened);
    }

    #[test]
    fn discovery_never_reaches_vendor_session_traffic() {
        let directory = temp_directory();
        FakeCli::speaking_protocol()
            .mode("vendor_traffic")
            .install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).expect("the fake CLI resolves");

        let profile = probe(&executable, PROBE_TIMEOUT).expect("initialize succeeds");
        assert!(!profile.session_opened);
        assert!(profile.modes.is_empty());
    }

    #[test]
    fn a_probe_is_reused_for_its_own_build_and_dropped_when_the_build_moves() {
        let directory = temp_directory();
        FakeCli::speaking_protocol().install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).expect("the fake CLI resolves");
        let cached = CachedProbe {
            executable: executable.path.clone(),
            version: executable.version.clone(),
            outcome: probe(&executable, PROBE_TIMEOUT),
        };

        assert!(cached.describes(&executable));
        assert!(
            !cached.describes(&CursorExecutable {
                version: "2026.08.01-aaaaaaa".into(),
                ..executable.clone()
            }),
            "a version that moved is a different build"
        );
        assert!(
            !cached.describes(&CursorExecutable {
                path: PathBuf::from("/somewhere/else/cursor-agent"),
                ..executable
            }),
            "a different path is a different install"
        );
    }

    #[test]
    fn a_configured_key_travels_in_the_environment_and_never_on_the_command_line() {
        let launch = launch_for(
            Path::new("/opt/cursor-agent"),
            Path::new("/workspace"),
            Some("sk-cursor-secret"),
            PROBE_TIMEOUT,
        );
        assert_eq!(
            launch.args,
            [ACP_SUBCOMMAND],
            "the subcommand is the whole argument vector"
        );
        assert!(
            !launch
                .args
                .iter()
                .any(|arg| arg.contains("sk-cursor-secret")),
            "an argument vector is readable by every process on the machine"
        );
        assert_eq!(
            launch.env.get(KEY_VARIABLES[0]).map(String::as_str),
            Some("sk-cursor-secret")
        );
        assert_eq!(
            launch_for(
                Path::new("/opt/cursor-agent"),
                Path::new("/workspace"),
                None,
                PROBE_TIMEOUT
            )
            .env
            .len(),
            0,
            "no key configured means nothing added to the child environment"
        );
    }

    #[test]
    fn a_configured_key_never_reaches_anything_that_gets_reported() {
        let key = Some("sk-cursor-secret");
        let leaked = "the agent said: token sk-cursor-secret was rejected";
        let redacted = redact(leaked, key);
        assert!(!redacted.contains("sk-cursor-secret"), "{redacted}");
        assert!(redacted.contains("[redacted]"), "{redacted}");
        assert_eq!(
            redact(leaked, None),
            leaked,
            "nothing configured, nothing to hide"
        );

        let reason = classify_probe_failure(
            "2026.07.23-e383d2b",
            &AcpError::HandshakeFailed {
                reason: "closed".into(),
                output: Some(leaked.into()),
            },
            key,
        );
        assert!(!format!("{reason:?}").contains("sk-cursor-secret"));
        assert!(!reason.reason().contains("sk-cursor-secret"));
    }

    #[test]
    fn every_probe_failure_names_its_own_remedy() {
        let version = "2026.07.23-e383d2b";
        let cases = [
            (
                AcpError::Launch {
                    reason: "permission denied".into(),
                },
                CursorUnavailable::ProbeFailed {
                    version: version.into(),
                    reason: "permission denied".into(),
                },
            ),
            (
                AcpError::HandshakeTimeout {
                    millis: 12_000,
                    output: Some("[?1049h".into()),
                },
                CursorUnavailable::NotProtocol {
                    version: version.into(),
                    output: Some("[?1049h".into()),
                },
            ),
            (
                AcpError::AuthenticationRequired {
                    reason: "Authentication required".into(),
                },
                CursorUnavailable::NeedsSignIn {
                    version: version.into(),
                },
            ),
            (
                AcpError::ProtocolVersion {
                    requested: 1,
                    offered: 2,
                },
                CursorUnavailable::ProbeFailed {
                    version: version.into(),
                    reason: AcpError::ProtocolVersion {
                        requested: 1,
                        offered: 2,
                    }
                    .to_string(),
                },
            ),
        ];
        for (error, expected) in cases {
            assert_eq!(
                classify_probe_failure(version, &error, None),
                expected,
                "{error:?}"
            );
        }
        let sentences: Vec<String> = [
            CursorUnavailable::NotInstalled,
            CursorUnavailable::UnreadableVersion {
                path: PathBuf::from("/opt/cursor-agent"),
            },
            CursorUnavailable::NotProtocol {
                version: version.into(),
                output: None,
            },
            CursorUnavailable::Unidentified {
                version: version.into(),
                reported: None,
            },
            CursorUnavailable::NeedsSignIn {
                version: version.into(),
            },
            CursorUnavailable::ProbeFailed {
                version: version.into(),
                reason: "broke".into(),
            },
        ]
        .iter()
        .map(CursorUnavailable::reason)
        .collect();
        let unique: std::collections::BTreeSet<&String> = sentences.iter().collect();
        assert_eq!(unique.len(), sentences.len(), "{sentences:?}");
    }

    #[test]
    fn model_identifiers_are_echoed_and_never_rebuilt_from_a_label() {
        let options = model_options(&[model_selector_option(
            "composer-1",
            vec![
                select_option("cheetah", "Cheetah"),
                select_option("composer-1", "Composer 1"),
                select_option("claude-4.5-sonnet", "Claude 4.5 Sonnet"),
            ]
            .into(),
        )]);
        assert_eq!(
            options
                .iter()
                .map(|model| (model.id.as_str(), model.label.as_str()))
                .collect::<Vec<_>>(),
            [
                ("claude-4.5-sonnet", "Claude 4.5 Sonnet"),
                ("composer-1", "Composer 1"),
                ("cheetah", "Cheetah"),
            ]
        );
    }

    #[test]
    fn vendor_order_never_becomes_a_capability_ranking() {
        let options = model_options(&[model_selector_option(
            "b",
            vec![
                select_option("a", "A"),
                select_option("b", "B"),
                select_option("c", "C"),
            ]
            .into(),
        )]);
        assert!(options
            .iter()
            .all(|model| model.tier == CapabilityTier::Standard));
        let selected = options
            .iter()
            .find(|model| model.default_for_tier)
            .expect("a catalog default");
        assert_eq!(selected.id, "b");
        assert_eq!(
            options
                .iter()
                .filter(|model| model.default_for_tier)
                .count(),
            1
        );

        let single = model_options(&[model_selector_option(
            "only",
            vec![select_option("only", "Only")].into(),
        )]);
        assert_eq!(single[0].tier, CapabilityTier::Standard);
        assert!(single[0].default_for_tier);
    }

    #[test]
    fn a_selector_that_is_not_the_model_selector_offers_no_models() {
        let mut mode_selector = SessionConfigOption::new(
            "mode".to_owned(),
            "Mode".to_owned(),
            SessionConfigKind::Select(SessionConfigSelect::new(
                "plan".to_owned(),
                SessionConfigSelectOptions::Ungrouped(vec![
                    select_option("agent", "Agent"),
                    select_option("plan", "Plan"),
                ]),
            )),
        );
        mode_selector.category = Some(SessionConfigOptionCategory::Mode);
        assert!(model_options(&[mode_selector]).is_empty());

        let mut thought = SessionConfigOption::new(
            "model".to_owned(),
            "Thinking".to_owned(),
            SessionConfigKind::Select(SessionConfigSelect::new(
                "high".to_owned(),
                SessionConfigSelectOptions::Ungrouped(vec![select_option("high", "High")]),
            )),
        );
        thought.category = Some(SessionConfigOptionCategory::ThoughtLevel);
        assert!(
            model_options(&[thought]).is_empty(),
            "the declared category decides, not the option's id"
        );

        let uncategorized = SessionConfigOption::new(
            "model".to_owned(),
            "Model".to_owned(),
            SessionConfigKind::Select(SessionConfigSelect::new(
                "one".to_owned(),
                SessionConfigSelectOptions::Ungrouped(vec![select_option("one", "One")]),
            )),
        );
        assert!(
            model_options(&[uncategorized]).is_empty(),
            "an undeclared category is not a model selector by inference"
        );
    }

    #[test]
    fn grouped_selector_values_keep_their_own_identifiers() {
        let options = model_options(&[model_selector_option(
            "anthropic/one",
            vec![
                SessionConfigSelectGroup::new(
                    "anthropic".to_owned(),
                    "Anthropic".to_owned(),
                    vec![select_option("anthropic/one", "One")],
                ),
                SessionConfigSelectGroup::new(
                    "openai".to_owned(),
                    "OpenAI".to_owned(),
                    vec![select_option("openai/two", "Two")],
                ),
            ]
            .into(),
        )]);
        assert_eq!(
            options
                .iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            ["anthropic/one", "openai/two"],
            "the group name is a label, never part of the identifier"
        );
        assert_eq!(options[0].label, "Anthropic \u{b7} One");
    }

    #[test]
    fn an_approval_is_answered_with_the_identifier_the_vendor_offered() {
        let offered_options = [
            offered("allow-once", "allow_once"),
            offered("allow-always", "allow_always"),
            offered("reject-once", "reject_once"),
        ];
        assert_eq!(
            option_for_decision("accept", &offered_options),
            Some("allow-once")
        );
        assert_eq!(
            option_for_decision("acceptForSession", &offered_options),
            Some("allow-always")
        );
        assert_eq!(
            option_for_decision("decline", &offered_options),
            Some("reject-once")
        );
        assert_eq!(
            option_for_decision("cancel", &offered_options),
            Some("reject-once")
        );
    }

    #[test]
    fn a_decision_no_offered_option_covers_is_refused_rather_than_approximated() {
        let only_rejection = [offered("reject-once", "reject_once")];
        assert_eq!(option_for_decision("accept", &only_rejection), None);

        let single_use = [offered("allow-once", "allow_once")];
        assert_eq!(
            option_for_decision("acceptForSession", &single_use),
            Some("allow-once")
        );
        assert_eq!(option_for_decision("shipit", &single_use), None);

        let standing_only = [
            offered("allow-always", "allow_always"),
            offered("reject-once", "reject_once"),
        ];
        assert_eq!(option_for_decision("accept", &standing_only), None);
        assert_eq!(
            option_for_decision("acceptForSession", &standing_only),
            Some("allow-always")
        );

        let unknown_kind = [offered("allow-once", "some_future_kind")];
        assert_eq!(option_for_decision("accept", &unknown_kind), None);
    }

    #[test]
    fn a_permission_is_recorded_as_it_passes_and_retired_when_it_settles() {
        let approvals: Arc<Mutex<BTreeMap<u64, Vec<OfferedOption>>>> = Arc::default();
        let mut requested = NormalizedEvent::new("permission.requested");
        requested.data = json!({
            "requestId": 7,
            "options": [
                {"id": "allow-once", "name": "Allow once", "kind": "allow_once"},
                {"id": "reject-once", "name": "Reject", "kind": "reject_once"},
            ],
        });
        record_approval(&approvals, &requested);
        assert_eq!(
            approvals.lock().unwrap().get(&7).cloned(),
            Some(vec![
                offered("allow-once", "allow_once"),
                offered("reject-once", "reject_once"),
            ])
        );

        let mut settled = NormalizedEvent::new("approval.settled");
        settled.data = json!({"requestId": 7, "outcome": "selected"});
        record_approval(&approvals, &settled);
        assert!(approvals.lock().unwrap().is_empty());
    }

    #[test]
    fn an_event_survives_the_round_trip_the_reader_puts_it_through() {
        let mut event = NormalizedEvent::new("tool.progress");
        event.item_id = Some("call-1".into());
        event.status = Some("in_progress".into());
        event.title = Some("Read file".into());
        event.text = Some("src/lib.rs".into());
        event.data = json!({"toolCall": {"toolCallId": "call-1"}});

        let line = encode_event(&event);
        let parsed: Value = serde_json::from_str(&line).expect("the line is one JSON object");
        assert_eq!(decode_event(&parsed), Some(event));
        assert_eq!(
            decode_event(&json!({"data": {}})),
            None,
            "a line with no kind is not an event"
        );
    }

    #[test]
    fn stalled_cursor_reader_preserves_every_acp_message_chunk() {
        use std::sync::mpsc;
        let chunk = |index: usize| crate::acp_events::session_update_event(
            &serde_json::from_value(json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": format!("chunk-{index};") }
            })).unwrap(),
        );
        let (sender, receiver, metrics) = crate::frame_queue::bounded_frame_queue(
            crate::frame_queue::QueueBudget { max_items: 4, max_bytes: 4096 },
        );
        for index in 0..4 { send_cursor_event(&sender, &chunk(index)).unwrap(); }
        let (done_tx, done_rx) = mpsc::channel();
        let producer = thread::spawn(move || {
            for index in 4..1000 { send_cursor_event(&sender, &chunk(index)).unwrap(); }
            done_tx.send(()).unwrap();
        });
        assert!(matches!(done_rx.recv_timeout(Duration::from_millis(100)), Err(mpsc::RecvTimeoutError::Timeout)));
        assert!(metrics.snapshot().bytes <= 4096);
        let mut received = Vec::new();
        while let Ok(line) = receiver.recv() {
            let event = decode_event(&serde_json::from_str(&line).unwrap()).unwrap();
            assert_eq!(event.kind, "message.delta");
            received.push(event.text.unwrap());
        }
        producer.join().unwrap();
        assert_eq!(received, (0..1000).map(|index| format!("chunk-{index};")).collect::<Vec<_>>());
        assert_eq!(metrics.snapshot().dropped_transient, 0);
    }

    #[test]
    fn stalled_cursor_reader_sheds_only_recoverable_thinking() {
        let (sender, receiver, metrics) = crate::frame_queue::bounded_frame_queue(
            crate::frame_queue::QueueBudget { max_items: 4, max_bytes: 2048 },
        );
        let mut run = crate::acp_events::AcpThoughtRun::default();
        for _ in 0..100 {
            let mut delta = crate::acp_events::session_update_event(
                &serde_json::from_value(json!({
                    "sessionUpdate": "agent_thought_chunk",
                    "content": { "type": "text", "text": "thinking;" }
                })).unwrap(),
            );
            assert!(run.absorb(&mut delta).is_none());
            send_cursor_event(&sender, &delta).unwrap();
        }
        let terminal = run.close().unwrap();
        send_cursor_event(&sender, &terminal).unwrap();
        drop(sender);
        let mut last = None;
        while let Ok(line) = receiver.recv() {
            last = decode_event(&serde_json::from_str(&line).unwrap());
        }
        assert_eq!(last, Some(terminal));
        assert!(metrics.snapshot().dropped_transient > 0);
    }

    #[test]
    fn the_reader_yields_one_line_per_event_and_then_end_of_file() {
        let (sender, receiver, _) =
            crate::frame_queue::bounded_frame_queue(crate::frame_queue::QueueBudget::default());
        let sender = Arc::new(sender);
        let mut reader = CursorEventReader {
            lines: receiver,
            pending: Vec::new(),
            consumed: 0,
        };
        sender
            .send_durable(encode_event(&NormalizedEvent::new("turn.started")))
            .unwrap();
        sender
            .send_durable(encode_event(&NormalizedEvent::new("turn.completed")))
            .unwrap();
        drop(sender);

        let mut kinds = Vec::new();
        loop {
            let mut line = String::new();
            if reader
                .read_line(&mut line)
                .expect("the reader never errors")
                == 0
            {
                break;
            }
            let value: Value = serde_json::from_str(line.trim()).expect("one event per line");
            kinds.push(decode_event(&value).expect("a decodable event").kind);
        }
        assert_eq!(kinds, ["turn.started", "turn.completed"]);
    }

    #[test]
    fn the_advertised_authentication_method_is_read_rather_than_assumed() {
        let directory = temp_directory();
        FakeCli::speaking_protocol().install(directory.path(), PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory.path()).expect("the fake CLI resolves");
        let profile = probe(&executable, PROBE_TIMEOUT).expect("a handshake");
        assert_eq!(advertised_auth_method(&profile), Some("cursor_login"));

        let unadvertised = CursorProfile {
            auth_methods: Vec::new(),
            ..profile
        };
        assert_eq!(
            advertised_auth_method(&unadvertised),
            None,
            "a method the agent did not advertise is unavailable, not assumed"
        );
    }

    #[test]
    fn a_vendor_notification_is_recorded_as_an_unknown_event() {
        let directory = temp_directory();
        let executable = FakeCli::speaking_protocol()
            .mode("vendor_traffic")
            .install(directory.path(), PUBLISHED_EXECUTABLE);
        let session = AcpSession::connect(launch_for(
            &executable,
            &std::env::temp_dir(),
            None,
            PROBE_TIMEOUT,
        ))
        .expect("the fake CLI completes a handshake");

        let events = session.drain();
        session.shutdown(ShutdownReason::Completed);
        let unknown = events
            .iter()
            .find(|event| event.kind == "provider.unknown")
            .unwrap_or_else(|| panic!("a vendor notification is reported, saw {events:?}"));
        assert_eq!(
            unknown
                .data
                .pointer("/frame/method")
                .and_then(Value::as_str),
            Some("cursor/update_todos")
        );
    }

    fn probed_in(directory: &Path) -> CursorProfile {
        FakeCli::speaking_protocol().install(directory, PUBLISHED_EXECUTABLE);
        let executable = locate_in(directory).expect("the fake CLI resolves");
        probe(&executable, PROBE_TIMEOUT).expect("a handshake")
    }

    fn probed_profile() -> CursorProfile {
        probed_in(temp_directory().path())
    }

    fn read_until(reader: &mut dyn BufRead, kind: &str) -> Vec<NormalizedEvent> {
        let mut seen = Vec::new();
        loop {
            let mut line = String::new();
            if reader
                .read_line(&mut line)
                .expect("the reader never errors")
                == 0
            {
                panic!("the stream ended before a {kind} event; saw {seen:?}");
            }
            let value: Value = serde_json::from_str(line.trim()).expect("one event per line");
            let event = decode_event(&value).expect("a decodable event");
            let matched = event.kind == kind;
            seen.push(event);
            if matched {
                return seen;
            }
        }
    }

    #[test]
    fn history_replay_is_reported_as_a_checkpoint_handoff_rather_than_as_resume() {
        let profile = probed_profile();
        assert!(profile.load_session && !profile.resume_session);
        let adapter = CursorAdapter::with_probe(Ok(profile.clone()));
        assert!(
            !adapter.supports_native_resume(),
            "replaying history is not resuming a conversation"
        );
        assert!(
            adapter
                .descriptor()
                .capabilities
                .contains(&"history".into()),
            "the replay it does have is still advertised"
        );
        drop(profile);
    }

    #[test]
    fn an_available_descriptor_carries_what_the_session_reported() {
        let profile = probed_profile();
        let descriptor = CursorAdapter::with_probe(Ok(profile.clone())).descriptor();
        assert_eq!(descriptor.id, HARNESS_ID);
        assert_eq!(descriptor.label, HARNESS_LABEL);
        assert!(descriptor.available);
        assert!(descriptor.unavailable_reason.is_none());
        assert!(descriptor.unavailable_kind.is_none());
        assert_eq!(descriptor.auth_state, AuthState::Unknown);
        assert_eq!(
            descriptor.version.as_deref(),
            Some(profile.version.as_str())
        );
        assert_eq!(descriptor.models, profile.models);
        assert_eq!(descriptor.default_model, profile.default_model);
        assert!(
            !descriptor.capabilities.contains(&"steering".into()),
            "a second prompt against a live turn would be a second turn"
        );
    }

    #[test]
    fn an_unavailable_harness_is_never_selectable_and_always_says_why() {
        for reason in [
            CursorUnavailable::NotInstalled,
            CursorUnavailable::NotProtocol {
                version: "2026.01.01-aaaaaaa".into(),
                output: None,
            },
            CursorUnavailable::NeedsSignIn {
                version: "2026.01.01-aaaaaaa".into(),
            },
        ] {
            let descriptor = CursorAdapter::with_probe(Err(reason.clone())).descriptor();
            assert!(!descriptor.available, "{reason:?}");
            assert_eq!(descriptor.unavailable_reason, Some(reason.reason()));
            let kind = if matches!(reason, CursorUnavailable::NeedsSignIn { .. }) { UnavailableKind::NotReady } else { UnavailableKind::CannotStart };
            assert_eq!(descriptor.unavailable_kind, Some(kind), "{reason:?}");
            assert!(descriptor.models.is_empty(), "{reason:?}");
            assert!(descriptor.default_model.is_none(), "{reason:?}");
            assert!(descriptor.version.is_none(), "{reason:?}");
            assert_eq!(descriptor.auth_state, reason.auth_state());
        }
    }

    #[test]
    fn a_scope_this_harness_cannot_enforce_is_refused_rather_than_run_without_it() {
        let adapter = CursorAdapter::with_probe(Ok(probed_profile()));
        let request = |write_mode, briefing| StartRequest {
            session_id: None,
            cwd: "/workspace",
            model: None,
            effort: None,
            speed: None,
            instructions: None,
            write_mode,
            read_only_sandbox: None,
            briefing,
            interactive: false,
            account: None,
            on_progress: None,
        };
        let Err(error) = adapter.start(request(Some(WriteMode::ReadOnly), None)) else {
            panic!("a read-only worker must not run unsandboxed");
        };
        assert!(
            error
                .to_string()
                .contains("refusing to start without isolation"),
            "{error}"
        );

        let policy =
            crate::briefing_policy::BriefingRuntimePolicy::compile_scoped(Vec::new(), limits())
                .expect("an empty scope compiles");
        let Err(error) = adapter.start(request(None, Some(&policy))) else {
            panic!("a briefing needs an authority cursor does not have");
        };
        assert!(
            error.to_string().contains("cannot run a briefing"),
            "{error}"
        );
    }

    #[test]
    fn only_a_sandboxed_reviewer_gets_a_read_only_start() {
        let directory = temp_directory();
        let profile = probed_in(directory.path());
        let adapter = CursorAdapter::with_probe(Ok(profile.clone()));
        let workspace = temp_directory();
        let cwd = workspace.path().to_str().expect("a utf-8 workspace path").to_owned();
        let sandbox = crate::worker_sandbox::ReadOnlySandbox::offline(workspace.path()).unwrap();
        let request = |read_only_sandbox| StartRequest {
            session_id: None,
            cwd: &cwd,
            model: None,
            effort: None,
            speed: None,
            instructions: None,
            write_mode: Some(WriteMode::ReadOnly),
            read_only_sandbox,
            briefing: None,
            interactive: false,
            account: None,
            on_progress: None,
        };
        let Err(error) = adapter.start_reviewer(request(None)) else {
            panic!("a reviewer must not run unsandboxed");
        };
        assert!(error.to_string().contains("offline read-only sandbox"), "{error}");
        let Err(error) = adapter.start(request(Some(&sandbox))) else {
            panic!("an ordinary read-only worker stays refused");
        };
        assert!(error.to_string().contains("refusing to start without isolation"), "{error}");
        if crate::worker_sandbox::ACP_READ_ONLY_SUPPORTED {
            let (mut started, _) = launch(&profile, &cwd, None, None, None, None, None, Some(&sandbox))
                .expect("the fake CLI starts inside the sandbox");
            started.runtime.stop(ShutdownReason::Completed);
        } else {
            let Err(error) = adapter.start_reviewer(request(Some(&sandbox))) else {
                panic!("no sandbox can hold an ACP agent here");
            };
            assert!(error.to_string().contains("cannot review on this platform"), "{error}");
        }
        sandbox.cleanup();
    }

    fn limits() -> bridge_protocol::messages::WorkBriefLimits {
        bridge_protocol::messages::WorkBriefLimits {
            max_wall_seconds: 60,
            max_turns: 1,
            max_tool_calls: 1,
            max_output_tokens: None,
            cost_ceiling_microusd: None,
        }
    }

    #[test]
    fn a_started_session_selects_its_model_by_the_identifier_it_was_given() {
        let directory = temp_directory();
        let profile = probed_in(directory.path());
        let workspace = temp_directory();
        let (started, established_profile) = launch(
            &profile,
            workspace.path().to_str().expect("a utf-8 workspace path"),
            Some("claude-4.5-sonnet"),
            None,
            None,
            None,
            None,
            None,
        )
        .expect("the fake CLI starts a session");
        assert!(established_profile.session_opened);
        assert!(established_profile
            .models
            .iter()
            .any(|model| model.id == "claude-4.5-sonnet"));
        let mut reader = started.reader;

        let echoed = read_until(reader.as_mut(), "provider.unknown")
            .into_iter()
            .find(|event| {
                event.data.pointer("/frame/method").and_then(Value::as_str)
                    == Some("cursor/config_echo")
            })
            .expect("the agent echoes back what it was sent");
        assert_eq!(
            echoed
                .data
                .pointer("/frame/params/value")
                .and_then(Value::as_str),
            Some("claude-4.5-sonnet"),
            "the identifier goes out exactly as the session advertised it"
        );

        started.runtime.send_turn("hello").expect("a turn is sent");
        let completed = read_until(reader.as_mut(), "turn.completed");
        assert_eq!(
            completed
                .last()
                .and_then(|event| event.status.clone())
                .as_deref(),
            Some(AcpTurnOutcome::EndTurn.as_str())
        );

        drop(started.runtime);
        let mut trailing = String::new();
        while reader
            .read_line(&mut trailing)
            .expect("the reader never errors")
            != 0
        {
            trailing.clear();
        }
    }

    #[test]
    fn a_model_the_session_never_advertised_never_reaches_the_wire() {
        let directory = temp_directory();
        let profile = probed_in(directory.path());
        let workspace = temp_directory();
        let Err(error) = launch(
            &profile,
            workspace.path().to_str().expect("a utf-8 workspace path"),
            Some("cursor-fast"),
            None,
            None,
            None,
            None,
            None,
        ) else {
            panic!("a model the session never advertised must not start one");
        };
        assert!(
            error.to_string().contains("cursor-fast"),
            "the refused identifier is named: {error}"
        );
    }

    #[test]
    fn a_session_is_never_resumed_natively_and_says_so_when_asked() {
        let adapter = CursorAdapter::with_probe(Ok(probed_profile()));
        assert!(!adapter.supports_native_resume());
        let Err(error) = adapter.resume(ResumeRequest {
            session_id: None,
            provider_session_id: "cursor-session",
            fork: false,
            cwd: "/workspace",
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
        }) else {
            panic!("a harness that does not resume must not pretend to");
        };
        assert_eq!(error.to_string(), RESUME_UNAVAILABLE);
    }

    #[test]
    fn a_descriptor_never_carries_a_configured_key() {
        let profile = probed_profile();
        for descriptor in [
            CursorAdapter::with_probe(Ok(profile)).descriptor(),
            CursorAdapter::with_probe(Err(CursorUnavailable::NeedsSignIn {
                version: "2026.01.01-aaaaaaa".into(),
            }))
            .descriptor(),
        ] {
            let rendered = serde_json::to_string(&descriptor).expect("a serializable descriptor");
            for variable in KEY_VARIABLES {
                assert!(!rendered.contains(variable), "{rendered}");
            }
            for secret_shaped in ["apiKey", "api_key", "token", "Bearer"] {
                assert!(!rendered.contains(secret_shaped), "{rendered}");
            }
        }
    }
}
