use crate::{
    acp_events::{
        approval_settled_event, permission_request_event, runtime_failed_event,
        session_update_event, turn_completed_event, turn_usage_event, unknown_frame_event, AcpReplayLedger,
        AcpThoughtRun, AcpTurnOutcome,
    },
    adapters::{supervised_acp_parts, terminate_process_group, ShutdownReason},
    agent::NormalizedEvent,
};
use agent_client_protocol::{
    is_incoming_transport_closed,
    schema::{
        v1::{
            CancelNotification, ContentBlock, ImageContent, InitializeRequest, InitializeResponse,
            LoadSessionRequest, McpServer, NewSessionRequest, PromptRequest, RequestPermissionOutcome,
            RequestPermissionRequest, RequestPermissionResponse, ResumeSessionRequest,
            SelectedPermissionOutcome, SessionConfigOption, SessionConfigOptionValue, SessionId,
            SessionModeState, SessionNotification, SetSessionConfigOptionRequest, TextContent,
        },
        ProtocolVersion,
    },
    AcpAgent, AcpAgentConfig, Agent, Client, ConnectionTo, ErrorCode, Handled, Lines, Responder,
    UntypedMessage,
};
use futures::{
    channel::mpsc as futures_mpsc,
    future::{select, Either},
    io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    StreamExt,
};
use std::{
    collections::{BTreeMap, VecDeque},
    path::PathBuf,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    task::Poll,
    thread,
    time::Duration,
};
use uuid::Uuid;

const CONNECTION_STACK_BYTES: usize = 8 * 1024 * 1024;

pub const DEFAULT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);

const EXIT_OBSERVATION_GRACE: Duration = Duration::from_millis(250);

const MAX_INCOMING_LINE_BYTES: usize = 8 * 1024 * 1024;

const STDERR_TAIL_BYTES: usize = 64 * 1024;
const NOISE_TAIL_BYTES: usize = 4 * 1024;

const EVENT_QUEUE_CAPACITY: usize = 4_096;

const TRANSIENT_EVENT_KINDS: [&str; 3] = ["message.delta", "reasoning.delta", "tool.progress"];

const TURN_MESSAGE_BYTES: usize = 1024 * 1024;

const TURN_MESSAGE_TRUNCATED: &str = "\n[truncated]";

const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);

const REAP_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpLaunch {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: PathBuf,
    pub client_name: String,
    pub ledger_kind: &'static str,
    pub handshake_timeout: Duration,
    pub mcp_servers: Vec<McpServer>,
}

impl AcpLaunch {
    pub fn new(executable: impl Into<PathBuf>, cwd: impl Into<PathBuf>) -> Self {
        let cwd = cwd.into();
        Self {
            executable: executable.into(),
            args: Vec::new(),
            env: crate::build_cache::env_for(&cwd)
                .into_iter()
                .map(|(key, value)| (key.to_owned(), value.to_string_lossy().into_owned()))
                .collect(),
            cwd,
            client_name: "bridge".into(),
            ledger_kind: "acp.session",
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
            mcp_servers: Vec::new(),
        }
    }

    #[must_use]
    pub fn mcp_server(mut self, server: McpServer) -> Self {
        self.mcp_servers.push(server);
        self
    }

    #[must_use]
    pub fn arg(mut self, arg: impl Into<String>) -> Self {
        self.args.push(arg.into());
        self
    }

    #[must_use]
    pub fn env(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(name.into(), value.into());
        self
    }

    #[must_use]
    pub fn handshake_timeout(mut self, timeout: Duration) -> Self {
        self.handshake_timeout = timeout;
        self
    }

    #[must_use]
    pub fn ledger_kind(mut self, kind: &'static str) -> Self {
        self.ledger_kind = kind;
        self
    }

    pub fn read_only(mut self, sandbox: &crate::worker_sandbox::ReadOnlySandbox) -> Result<Self, crate::BridgeError> {
        let (executable, args) = crate::worker_sandbox::acp_parts(&self.executable, &self.args, sandbox)?;
        self.executable = executable;
        self.args = args;
        for (name, _) in crate::build_cache::env_for(&self.cwd) {
            self.env.remove(name);
        }
        let output = sandbox.output_dir().to_string_lossy().into_owned();
        self.env.insert("TMPDIR".into(), output.clone());
        self.env.insert("BRIDGE_WORKER_OUTPUT_DIR".into(), output);
        Ok(self)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpAuthMethod {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub kind: AcpAuthKind,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcpAuthKind {
    Agent { terminal: Option<AcpTerminalCommand> },
    EnvVar {
        variables: Vec<String>,
        link: Option<String>,
    },
    Terminal {
        args: Vec<String>,
        env: BTreeMap<String, String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpTerminalCommand {
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub label: Option<String>,
}

impl AcpTerminalCommand {
    fn from_meta(meta: Option<&serde_json::Map<String, serde_json::Value>>) -> Option<Self> {
        let value = meta?.get("terminal-auth")?;
        let command = value.get("command")?.as_str()?.trim();
        if command.is_empty() {
            return None;
        }
        let strings = |key: &str| {
            value
                .get(key)
                .and_then(serde_json::Value::as_array)
                .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect())
                .unwrap_or_default()
        };
        let env = value
            .get("env")
            .and_then(serde_json::Value::as_object)
            .map(|map| {
                map.iter()
                    .filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())))
                    .collect()
            })
            .unwrap_or_default();
        Some(Self {
            command: command.to_owned(),
            args: strings("args"),
            env,
            label: value.get("label").and_then(serde_json::Value::as_str).map(str::to_owned),
        })
    }
}

impl AcpAuthMethod {
    fn from_protocol(method: &agent_client_protocol::schema::v1::AuthMethod) -> Self {
        use agent_client_protocol::schema::v1::AuthMethod;
        let kind = match method {
            AuthMethod::Agent(agent) => AcpAuthKind::Agent {
                terminal: AcpTerminalCommand::from_meta(agent.meta.as_ref()),
            },
            AuthMethod::EnvVar(env) => AcpAuthKind::EnvVar {
                variables: env.vars.iter().map(|var| var.name.clone()).collect(),
                link: env.link.clone(),
            },
            AuthMethod::Terminal(terminal) => AcpAuthKind::Terminal {
                args: terminal.args.clone(),
                env: terminal.env.iter().map(|(key, value)| (key.clone(), value.clone())).collect(),
            },
            _ => AcpAuthKind::Agent { terminal: None },
        };
        Self {
            id: method.id().0.to_string(),
            name: method.name().to_owned(),
            description: method.description().map(str::to_owned),
            kind,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AcpCapabilities {
    pub protocol_version: u16,
    pub load_session: bool,
    pub resume_session: bool,
    pub list_sessions: bool,
    pub delete_sessions: bool,
    pub close_sessions: bool,
    pub additional_directories: bool,
    pub prompt_images: bool,
    pub prompt_audio: bool,
    pub prompt_embedded_context: bool,
    pub auth_methods: Vec<AcpAuthMethod>,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
}

impl AcpCapabilities {
    fn from_initialize(response: &InitializeResponse) -> Self {
        let agent = &response.agent_capabilities;
        let sessions = &agent.session_capabilities;
        Self {
            protocol_version: response.protocol_version.as_u16(),
            load_session: agent.load_session,
            resume_session: sessions.resume.is_some(),
            list_sessions: sessions.list.is_some(),
            delete_sessions: sessions.delete.is_some(),
            close_sessions: sessions.close.is_some(),
            additional_directories: sessions.additional_directories.is_some(),
            prompt_images: agent.prompt_capabilities.image,
            prompt_audio: agent.prompt_capabilities.audio,
            prompt_embedded_context: agent.prompt_capabilities.embedded_context,
            auth_methods: response
                .auth_methods
                .iter()
                .map(AcpAuthMethod::from_protocol)
                .collect(),
            agent_name: response
                .agent_info
                .as_ref()
                .map(|info| info.name.to_string()),
            agent_version: response
                .agent_info
                .as_ref()
                .map(|info| info.version.to_string()),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AcpSessionState {
    pub modes: Option<SessionModeState>,
    pub config_options: Vec<SessionConfigOption>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcpError {
    Launch { reason: String },
    HandshakeTimeout { millis: u64, output: Option<String> },
    HandshakeFailed {
        reason: String,
        output: Option<String>,
    },
    ProtocolVersion { requested: u16, offered: u16 },
    AuthenticationRequired { reason: String },
    Unsupported {
        capability: &'static str,
        method: &'static str,
    },
    UnknownProviderSession {
        provider_session_id: String,
        reason: String,
    },
    UnknownApproval { request_id: u64 },
    UnknownApprovalOption { request_id: u64, option_id: String },
    Closed { reason: String },
    Agent { code: i32, message: String },
    Transport { reason: String },
}

impl AcpError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Launch { .. } => "acp_launch_failed",
            Self::HandshakeTimeout { .. } => "acp_handshake_timeout",
            Self::HandshakeFailed { .. } => "acp_handshake_failed",
            Self::ProtocolVersion { .. } => "acp_protocol_version",
            Self::AuthenticationRequired { .. } => "acp_authentication_required",
            Self::Unsupported { .. } => "acp_capability_unsupported",
            Self::UnknownProviderSession { .. } => "acp_unknown_provider_session",
            Self::UnknownApproval { .. } => "acp_unknown_approval",
            Self::UnknownApprovalOption { .. } => "acp_unknown_approval_option",
            Self::Closed { .. } => "acp_connection_closed",
            Self::Agent { .. } => "acp_agent_error",
            Self::Transport { .. } => "acp_transport_failed",
        }
    }
}

impl std::fmt::Display for AcpError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Launch { reason } => write!(formatter, "the agent could not start: {reason}"),
            Self::HandshakeTimeout { millis, output } => {
                write!(formatter, "the agent did not initialize within {millis}ms")?;
                match output {
                    Some(output) => write!(formatter, "; it said: {output}"),
                    None => Ok(()),
                }
            }
            Self::HandshakeFailed { reason, output } => {
                write!(formatter, "the agent failed to initialize: {reason}")?;
                match output {
                    Some(output) => write!(formatter, "; it said: {output}"),
                    None => Ok(()),
                }
            }
            Self::ProtocolVersion {
                requested,
                offered,
            } => write!(
                formatter,
                "Bridge asked for protocol version {requested} and the agent answered with {offered}"
            ),
            Self::AuthenticationRequired { reason } => {
                write!(formatter, "the agent requires authentication: {reason}")
            }
            Self::Unsupported { capability, method } => write!(
                formatter,
                "the agent did not advertise {capability}, so {method} was not called"
            ),
            Self::UnknownProviderSession {
                provider_session_id,
                reason,
            } => write!(
                formatter,
                "the agent does not have the session {provider_session_id}: {reason}"
            ),
            Self::UnknownApproval { request_id } => {
                write!(formatter, "approval {request_id} is no longer outstanding")
            }
            Self::UnknownApprovalOption {
                request_id,
                option_id,
            } => write!(
                formatter,
                "approval {request_id} was not offered the option {option_id}"
            ),
            Self::Closed { reason } => write!(formatter, "the agent is gone: {reason}"),
            Self::Agent { code, message } => {
                write!(formatter, "the agent returned error {code}: {message}")
            }
            Self::Transport { reason } => write!(formatter, "the ACP transport failed: {reason}"),
        }
    }
}

impl std::error::Error for AcpError {}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AcpReplay {
    pub events: Vec<NormalizedEvent>,
    pub suppressed: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReloadMode {
    Load,
    Resume,
}

impl ReloadMode {
    const fn capability(self) -> &'static str {
        match self {
            Self::Load => "agentCapabilities.loadSession",
            Self::Resume => "sessionCapabilities.resume",
        }
    }

    const fn method(self) -> &'static str {
        match self {
            Self::Load => "session/load",
            Self::Resume => "session/resume",
        }
    }
}

enum AcpCommand {
    Prompt {
        content: Vec<ContentBlock>,
        reply: mpsc::SyncSender<Result<AcpTurnOutcome, AcpError>>,
    },
    Reload {
        mode: ReloadMode,
        provider_session_id: String,
        reply: mpsc::SyncSender<Result<Vec<NormalizedEvent>, AcpError>>,
    },
    SetConfigOption {
        option_id: String,
        value: SessionConfigOptionValue,
        reply: mpsc::SyncSender<Result<Vec<SessionConfigOption>, AcpError>>,
    },
    Shutdown,
}

struct ParkedApproval {
    responder: Responder<RequestPermissionResponse>,
    options: Vec<String>,
}

#[derive(Default)]
struct EventQueue {
    events: VecDeque<NormalizedEvent>,
    evicted: u64,
}

impl EventQueue {
    fn push(&mut self, event: NormalizedEvent) {
        if self.events.len() >= EVENT_QUEUE_CAPACITY {
            let transient = self
                .events
                .iter()
                .position(|event| TRANSIENT_EVENT_KINDS.contains(&event.kind.as_str()));
            match transient {
                Some(index) => drop(self.events.remove(index)),
                None => drop(self.events.pop_front()),
            }
            self.evicted += 1;
        }
        self.events.push_back(event);
    }

    fn drain(&mut self) -> Vec<NormalizedEvent> {
        self.events.drain(..).collect()
    }
}

#[derive(Default)]
struct BoundedTail {
    bytes: VecDeque<u8>,
    truncated: bool,
}

impl BoundedTail {
    fn push(&mut self, bytes: &[u8], limit: usize) {
        for &byte in bytes {
            if self.bytes.len() == limit {
                self.bytes.pop_front();
                self.truncated = true;
            }
            self.bytes.push_back(byte);
        }
    }

    fn snapshot(&self) -> Option<String> {
        if self.bytes.is_empty() {
            return None;
        }
        let text = String::from_utf8_lossy(&self.bytes.iter().copied().collect::<Vec<_>>())
            .trim()
            .to_owned();
        if text.is_empty() {
            return None;
        }
        Some(if self.truncated {
            format!("[truncated] {text}")
        } else {
            text
        })
    }
}

#[derive(Default)]
struct Shared {
    events: Mutex<EventQueue>,
    replay: Mutex<Option<Vec<NormalizedEvent>>>,
    approvals: Mutex<BTreeMap<u64, ParkedApproval>>,
    next_approval_id: AtomicU64,
    stderr: Mutex<BoundedTail>,
    noise: Mutex<BoundedTail>,
    exit: Mutex<Option<String>>,
    stopping: Mutex<Option<ShutdownReason>>,
    turn_message: Mutex<TurnMessage>,
    turn_thought: Mutex<AcpThoughtRun>,
    closed: AtomicBool,
}

#[derive(Default)]
struct TurnMessage {
    text: String,
    provider_id: Option<String>,
    live_id: Option<String>,
    truncated: bool,
}

impl TurnMessage {
    fn push(&mut self, text: &str) {
        let room = TURN_MESSAGE_BYTES.saturating_sub(self.text.len());
        if text.len() <= room {
            self.text.push_str(text);
            return;
        }
        let mut cut = room;
        while cut > 0 && !text.is_char_boundary(cut) {
            cut -= 1;
        }
        self.text.push_str(&text[..cut]);
        self.truncated = true;
    }

    fn continues(&self, provider_id: Option<&str>) -> bool {
        self.text.is_empty() || self.provider_id.as_deref() == provider_id
    }

    fn live_identity(&mut self) -> String {
        if let Some(id) = &self.live_id {
            return id.clone();
        }
        let id = format!("acp-message-{}", Uuid::new_v4());
        self.live_id = Some(id.clone());
        id
    }

    fn take_live(&mut self, status: &str) -> Option<NormalizedEvent> {
        let taken = std::mem::take(self);
        let item_id = Some(
            taken
                .live_id
                .unwrap_or_else(|| format!("acp-message-{}", Uuid::new_v4())),
        );
        Self::finish(taken.text, taken.truncated, item_id, status)
    }

    fn take_replay(&mut self, status: &str) -> Option<NormalizedEvent> {
        let taken = std::mem::take(self);
        Self::finish(taken.text, taken.truncated, taken.provider_id, status)
    }

    fn finish(
        text: String,
        truncated: bool,
        item_id: Option<String>,
        status: &str,
    ) -> Option<NormalizedEvent> {
        if text.is_empty() {
            return None;
        }
        let mut event = NormalizedEvent::new("message.completed");
        event.item_id = item_id;
        event.role = Some("assistant".into());
        event.status = Some(status.to_owned());
        event.text = Some(if truncated {
            format!("{text}{TURN_MESSAGE_TRUNCATED}")
        } else {
            text
        });
        event.data = serde_json::json!({"assembledFrom": "message.delta"});
        Some(event)
    }
}

impl Shared {
    fn publish_event(&self, mut event: NormalizedEvent) {
        let mut replay = self.replay.lock().expect("acp replay buffer poisoned");
        if let Some(buffer) = replay.as_mut() {
            buffer.push(event);
            return;
        }
        drop(replay);
        let ended_message = self.accumulate(&mut event);
        let ended_thought = self
            .turn_thought
            .lock()
            .expect("acp turn thought poisoned")
            .absorb(&mut event);
        let mut events = self.events.lock().expect("acp event queue poisoned");
        if let Some(ended) = ended_message {
            events.push(ended);
        }
        if let Some(ended) = ended_thought {
            events.push(ended);
        }
        events.push(event);
    }

    fn accumulate(&self, event: &mut NormalizedEvent) -> Option<NormalizedEvent> {
        let delta = event.kind == "message.delta" && event.role.as_deref() == Some("assistant");
        if !delta && event.kind != "tool.started" {
            return None;
        }
        let mut message = self.turn_message.lock().expect("acp turn message poisoned");
        if !delta {
            return message.take_live("completed");
        }
        let incoming_id = event.item_id.clone();
        let ended = (!message.continues(incoming_id.as_deref()))
            .then(|| message.take_live("completed"))
            .flatten();
        if message.text.is_empty() {
            message.provider_id.clone_from(&incoming_id);
        }
        event.item_id = Some(message.live_identity());
        if let Some(text) = event.text.as_deref() {
            message.push(text);
        }
        ended
    }

    fn begin_turn(&self) {
        *self.turn_message.lock().expect("acp turn message poisoned") = TurnMessage::default();
        self.turn_thought
            .lock()
            .expect("acp turn thought poisoned")
            .reset();
    }

    fn take_turn_message(&self, status: &str) -> Option<NormalizedEvent> {
        self.turn_message
            .lock()
            .expect("acp turn message poisoned")
            .take_live(status)
    }

    fn take_turn_thought(&self) -> Option<NormalizedEvent> {
        self.turn_thought
            .lock()
            .expect("acp turn thought poisoned")
            .close()
    }

    fn failure_context(&self) -> Option<String> {
        let exit = self.exit.lock().expect("acp exit slot poisoned").clone();
        let stderr = self
            .stderr
            .lock()
            .expect("acp stderr tail poisoned")
            .snapshot();
        let noise = self
            .noise
            .lock()
            .expect("acp noise tail poisoned")
            .snapshot();
        let parts: Vec<String> = [exit, stderr, noise].into_iter().flatten().collect();
        (!parts.is_empty()).then(|| parts.join("; "))
    }
}

pub struct AcpSession {
    process_id: Option<u32>,
    provider_session_id: String,
    capabilities: AcpCapabilities,
    session_state: AcpSessionState,
    shared: Arc<Shared>,
    connection: ConnectionTo<Agent>,
    commands: futures_mpsc::UnboundedSender<AcpCommand>,
    finished: Mutex<Option<mpsc::Receiver<()>>>,
    thread: Mutex<Option<thread::JoinHandle<()>>>,
    shutdown: AtomicBool,
}

impl std::fmt::Debug for AcpSession {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AcpSession")
            .field("process_id", &self.process_id)
            .field("provider_session_id", &self.provider_session_id)
            .field("capabilities", &self.capabilities)
            .field("closed", &self.is_closed())
            .finish()
    }
}

impl AcpSession {
    pub fn probe(launch: AcpLaunch) -> Result<AcpCapabilities, AcpError> {
        Self::spawn_probe(launch, None)
    }

    fn spawn_probe(
        launch: AcpLaunch,
        authenticate: Option<(String, Duration)>,
    ) -> Result<AcpCapabilities, AcpError> {
        let ledger_label = launch.executable.to_string_lossy().into_owned();
        let (executable, args) = supervised_acp_parts(&launch.executable, &launch.args);
        let mut config = AcpAgentConfig::new(executable).args(args);
        for (name, value) in &launch.env {
            config = config.env(name.clone(), value.clone());
        }
        let (stdin, stdout, stderr, child) =
            AcpAgent::new(config)
                .spawn_process()
                .map_err(|error| AcpError::Launch {
                    reason: error.message,
                })?;
        let process_id = child.id();
        let ledger =
            crate::process_ledger::record_launch(launch.ledger_kind, &ledger_label, process_id);
        let shared = Arc::new(Shared::default());
        let transport = Lines::new(
            outgoing_lines(stdin),
            incoming_lines(stdout, shared.clone()),
        );
        Self::probe_start(
            launch,
            transport,
            shared,
            authenticate,
            Some(SupervisedChild {
                process_id,
                child: Box::new(child),
                stderr: Box::pin(stderr),
                _ledger: ledger,
            }),
        )
    }

    pub fn authenticate(
        launch: AcpLaunch,
        method_id: &str,
        timeout: Duration,
    ) -> Result<AcpCapabilities, AcpError> {
        Self::spawn_probe(launch, Some((method_id.to_owned(), timeout)))
    }

    pub fn connect(launch: AcpLaunch) -> Result<Self, AcpError> {
        let ledger_label = launch.executable.to_string_lossy().into_owned();
        let (executable, args) = supervised_acp_parts(&launch.executable, &launch.args);
        let mut config = AcpAgentConfig::new(executable).args(args);
        for (name, value) in &launch.env {
            config = config.env(name.clone(), value.clone());
        }
        let (stdin, stdout, stderr, child) =
            AcpAgent::new(config)
                .spawn_process()
                .map_err(|error| AcpError::Launch {
                    reason: error.message,
                })?;
        let process_id = child.id();
        let ledger =
            crate::process_ledger::record_launch(launch.ledger_kind, &ledger_label, process_id);
        let shared = Arc::new(Shared::default());
        let transport = Lines::new(
            outgoing_lines(stdin),
            incoming_lines(stdout, shared.clone()),
        );
        Self::start(
            launch,
            transport,
            shared,
            Some(SupervisedChild {
                process_id,
                child: Box::new(child),
                stderr: Box::pin(stderr),
                _ledger: ledger,
            }),
        )
    }

    fn probe_start<T>(
        launch: AcpLaunch,
        transport: T,
        shared: Arc<Shared>,
        authenticate: Option<(String, Duration)>,
        supervision: Option<SupervisedChild>,
    ) -> Result<AcpCapabilities, AcpError>
    where
        T: agent_client_protocol::ConnectTo<Client> + Send + 'static,
    {
        let process_id = supervision.as_ref().map(|child| child.process_id);
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<AcpCapabilities, AcpError>>(1);
        let (finished_tx, finished_rx) = mpsc::sync_channel::<()>(1);
        let thread = thread::Builder::new()
            .name("acp-probe".into())
            .stack_size(CONNECTION_STACK_BYTES)
            .spawn({
                move || {
                    let mut supervision = supervision;
                    let stderr = supervision.as_mut().map(SupervisedChild::take_stderr);
                    futures::executor::block_on(drive_probe(
                        launch,
                        transport,
                        shared,
                        authenticate,
                        ready_tx,
                        stderr,
                    ));
                    if let Some(child) = supervision.as_mut() {
                        child.reap(None);
                    }
                    let _ = finished_tx.send(());
                }
            })
            .map_err(|error| AcpError::Launch {
                reason: error.to_string(),
            })?;
        let result = ready_rx.recv().unwrap_or_else(|_| {
            Err(AcpError::HandshakeFailed {
                reason: "the connection ended before initialization completed".into(),
                output: None,
            })
        });
        if let Some(process_id) = process_id {
            terminate_process_group(process_id);
        }
        if finished_rx.recv_timeout(REAP_TIMEOUT).is_ok() {
            let _ = thread.join();
        }
        result
    }

    fn start<T>(
        launch: AcpLaunch,
        transport: T,
        shared: Arc<Shared>,
        supervision: Option<SupervisedChild>,
    ) -> Result<Self, AcpError>
    where
        T: agent_client_protocol::ConnectTo<Client> + Send + 'static,
    {
        let process_id = supervision.as_ref().map(|child| child.process_id);
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<AcpReady, AcpError>>(1);
        let (finished_tx, finished_rx) = mpsc::sync_channel::<()>(1);
        let (commands_tx, commands_rx) = futures_mpsc::unbounded();

        let thread = thread::Builder::new()
            .name("acp-connection".into())
            .stack_size(CONNECTION_STACK_BYTES)
            .spawn({
                let shared = shared.clone();
                move || {
                    let mut supervision = supervision;
                    let stderr = supervision.as_mut().map(SupervisedChild::take_stderr);
                    futures::executor::block_on(drive_connection(
                        launch,
                        transport,
                        shared.clone(),
                        ready_tx,
                        commands_rx,
                        stderr,
                    ));
                    shared.closed.store(true, Ordering::Release);
                    if let Some(child) = supervision.as_mut() {
                        child.reap(Some(&shared));
                    }
                    let _ = finished_tx.send(());
                }
            })
            .map_err(|error| AcpError::Launch {
                reason: error.to_string(),
            })?;

        let ready = match ready_rx.recv() {
            Ok(ready) => ready,
            Err(_) => Err(AcpError::HandshakeFailed {
                reason: "the connection ended before the handshake completed".into(),
                output: shared.failure_context(),
            }),
        };
        match ready {
            Ok(ready) => Ok(Self {
                process_id,
                provider_session_id: ready.provider_session_id,
                capabilities: ready.capabilities,
                session_state: ready.session_state,
                shared,
                connection: ready.connection,
                commands: commands_tx,
                finished: Mutex::new(Some(finished_rx)),
                thread: Mutex::new(Some(thread)),
                shutdown: AtomicBool::new(false),
            }),
            Err(error) => {
                drop(commands_tx);
                if let Some(process_id) = process_id {
                    terminate_process_group(process_id);
                }
                if finished_rx.recv_timeout(REAP_TIMEOUT).is_ok() {
                    drop(thread.join());
                }
                Err(error)
            }
        }
    }

    pub const fn process_id(&self) -> Option<u32> {
        self.process_id
    }

    pub fn provider_session_id(&self) -> &str {
        &self.provider_session_id
    }

    pub const fn capabilities(&self) -> &AcpCapabilities {
        &self.capabilities
    }

    pub const fn session_state(&self) -> &AcpSessionState {
        &self.session_state
    }

    pub fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::Acquire)
    }

    pub fn drain(&self) -> Vec<NormalizedEvent> {
        self.shared
            .events
            .lock()
            .expect("acp event queue poisoned")
            .drain()
    }

    pub fn evicted_events(&self) -> u64 {
        self.shared
            .events
            .lock()
            .expect("acp event queue poisoned")
            .evicted
    }

    pub fn queue_metrics(&self) -> crate::frame_queue::QueueMetricsSnapshot {
        let queue = self.shared.events.lock().expect("acp event queue poisoned");
        crate::frame_queue::QueueMetricsSnapshot {
            depth: queue.events.len(),
            bytes: 0,
            high_water_bytes: 0,
            dropped_transient: queue.evicted,
            dropped_foreign: 0,
        }
    }

    pub fn failure_context(&self) -> Option<String> {
        self.shared.failure_context()
    }

    pub fn prompt(&self, text: &str) -> Result<AcpTurnOutcome, AcpError> {
        self.prompt_with_images(text, &[])
    }

    pub fn prompt_with_images(&self, text: &str, images: &[bridge_protocol::messages::TurnImage]) -> Result<AcpTurnOutcome, AcpError> {
        if !images.is_empty() && !self.capabilities().prompt_images {
            return Err(AcpError::Unsupported { capability: "promptCapabilities.image", method: "session/prompt" });
        }
        let content = image_prompt(text, images);
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.commands
            .unbounded_send(AcpCommand::Prompt {
                content,
                reply: reply_tx,
            })
            .map_err(|_| self.closed_error())?;
        reply_rx.recv().map_err(|_| self.closed_error())?
    }

    pub fn cancel(&self) -> Result<(), AcpError> {
        let outcome = self
            .connection
            .send_notification(CancelNotification::new(SessionId::from(
                self.provider_session_id.clone(),
            )))
            .map_err(|error| AcpError::Transport {
                reason: error.message,
            });
        self.cancel_outstanding_approvals();
        outcome
    }

    pub fn answer_approval(&self, request_id: u64, option_id: &str) -> Result<(), AcpError> {
        let parked = {
            let mut approvals = self
                .shared
                .approvals
                .lock()
                .expect("acp approvals poisoned");
            let Some(parked) = approvals.get(&request_id) else {
                return Err(AcpError::UnknownApproval { request_id });
            };
            if !parked.options.iter().any(|offered| offered == option_id) {
                return Err(AcpError::UnknownApprovalOption {
                    request_id,
                    option_id: option_id.to_owned(),
                });
            }
            approvals.remove(&request_id).expect("approval was present")
        };
        parked
            .responder
            .respond(RequestPermissionResponse::new(
                RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
                    option_id.to_owned(),
                )),
            ))
            .map_err(|error| AcpError::Transport {
                reason: error.message,
            })?;
        self.shared
            .events
            .lock()
            .expect("acp event queue poisoned")
            .push(approval_settled_event(request_id, "selected"));
        Ok(())
    }

    pub fn set_config_option(
        &self,
        option_id: &str,
        value: SessionConfigOptionValue,
    ) -> Result<Vec<SessionConfigOption>, AcpError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.commands
            .unbounded_send(AcpCommand::SetConfigOption {
                option_id: option_id.to_owned(),
                value,
                reply: reply_tx,
            })
            .map_err(|_| self.closed_error())?;
        reply_rx.recv().map_err(|_| self.closed_error())?
    }

    pub fn load(
        &self,
        provider_session_id: &str,
        ledger: &mut AcpReplayLedger,
    ) -> Result<AcpReplay, AcpError> {
        self.reload(ReloadMode::Load, provider_session_id, ledger)
    }

    pub fn resume(
        &self,
        provider_session_id: &str,
        ledger: &mut AcpReplayLedger,
    ) -> Result<AcpReplay, AcpError> {
        self.reload(ReloadMode::Resume, provider_session_id, ledger)
    }

    pub fn shutdown(&self, reason: ShutdownReason) {
        if self.shutdown.swap(true, Ordering::AcqRel) {
            return;
        }
        *self
            .shared
            .stopping
            .lock()
            .expect("acp stopping slot poisoned") = Some(reason);
        self.cancel_outstanding_approvals();
        drop(self.commands.unbounded_send(AcpCommand::Shutdown));
        self.commands.close_channel();
        let finished = self
            .finished
            .lock()
            .expect("acp finished slot poisoned")
            .take();
        let torn_down =
            finished.is_some_and(|finished| finished.recv_timeout(SHUTDOWN_TIMEOUT).is_ok());
        let thread = self.thread.lock().expect("acp thread slot poisoned").take();
        if torn_down {
            if let Some(thread) = thread {
                drop(thread.join());
            }
        } else {
            if let Some(process_id) = self.process_id {
                terminate_process_group(process_id);
            }
        }
        self.shared.closed.store(true, Ordering::Release);
    }

    fn reload(
        &self,
        mode: ReloadMode,
        provider_session_id: &str,
        ledger: &mut AcpReplayLedger,
    ) -> Result<AcpReplay, AcpError> {
        let advertised = match mode {
            ReloadMode::Load => self.capabilities.load_session,
            ReloadMode::Resume => self.capabilities.resume_session,
        };
        if !advertised {
            return Err(AcpError::Unsupported {
                capability: mode.capability(),
                method: mode.method(),
            });
        }
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.commands
            .unbounded_send(AcpCommand::Reload {
                mode,
                provider_session_id: provider_session_id.to_owned(),
                reply: reply_tx,
            })
            .map_err(|_| self.closed_error())?;
        let replayed = reply_rx.recv().map_err(|_| self.closed_error())??;
        let before = ledger.suppressed();
        ledger.begin_replay();
        let events = replayed
            .into_iter()
            .filter(|event| ledger.admit(event))
            .collect();
        Ok(AcpReplay {
            events,
            suppressed: ledger.suppressed() - before,
        })
    }

    fn cancel_outstanding_approvals(&self) {
        let outstanding = std::mem::take(
            &mut *self
                .shared
                .approvals
                .lock()
                .expect("acp approvals poisoned"),
        );
        for (request_id, parked) in outstanding {
            drop(parked.responder.respond(RequestPermissionResponse::new(
                RequestPermissionOutcome::Cancelled,
            )));
            self.shared
                .events
                .lock()
                .expect("acp event queue poisoned")
                .push(approval_settled_event(request_id, "cancelled"));
        }
    }

    fn closed_error(&self) -> AcpError {
        AcpError::Closed {
            reason: self
                .shared
                .failure_context()
                .unwrap_or_else(|| "the connection ended".into()),
        }
    }
}

impl Drop for AcpSession {
    fn drop(&mut self) {
        self.shutdown(ShutdownReason::AppShutdown);
    }
}

struct SupervisedChild {
    process_id: u32,
    child: Box<async_process::Child>,
    stderr: Pin<Box<dyn AsyncRead + Send>>,
    _ledger: crate::process_ledger::LaunchGuard,
}

impl SupervisedChild {
    fn take_stderr(&mut self) -> Pin<Box<dyn AsyncRead + Send>> {
        std::mem::replace(&mut self.stderr, Box::pin(futures::io::empty()))
    }

    fn reap(&mut self, shared: Option<&Arc<Shared>>) {
        terminate_process_group(self.process_id);
        if let (Some(shared), Ok(Some(status))) = (shared, self.child.try_status()) {
            let mut exit = shared.exit.lock().expect("acp exit slot poisoned");
            if exit.is_none() {
                *exit = Some(format!("the agent exited with {status}"));
            }
        }
    }
}

impl Drop for SupervisedChild {
    fn drop(&mut self) {
        terminate_process_group(self.process_id);
    }
}

struct AcpReady {
    capabilities: AcpCapabilities,
    session_state: AcpSessionState,
    provider_session_id: String,
    connection: ConnectionTo<Agent>,
}

async fn drive_connection<T>(
    launch: AcpLaunch,
    transport: T,
    shared: Arc<Shared>,
    ready: mpsc::SyncSender<Result<AcpReady, AcpError>>,
    commands: futures_mpsc::UnboundedReceiver<AcpCommand>,
    stderr: Option<Pin<Box<dyn AsyncRead + Send>>>,
) where
    T: agent_client_protocol::ConnectTo<Client> + Send + 'static,
{
    let protocol = Client
        .builder()
        .name(launch.client_name.clone())
        .on_receive_notification(
            {
                let shared = shared.clone();
                async move |notification: UntypedMessage, cx| {
                    Ok(handle_notification(&shared, notification, cx))
                }
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            {
                let shared = shared.clone();
                async move |request: RequestPermissionRequest, responder, _cx| {
                    park_approval(&shared, &request, responder);
                    Ok(())
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(transport, async |cx: ConnectionTo<Agent>| {
            serve(&launch, &shared, &ready, commands, cx).await
        });

    let drain = async {
        if let Some(stderr) = stderr {
            drain_stderr(stderr, shared.clone()).await;
        }
    };
    let outcome = match select(std::pin::pin!(protocol), std::pin::pin!(drain)).await {
        Either::Left((outcome, _)) => outcome,
        Either::Right(((), protocol)) => protocol.await,
    };
    if let Err(error) = outcome {
        let mut exit = shared.exit.lock().expect("acp exit slot poisoned");
        if exit.is_none() && !is_incoming_transport_closed(&error) {
            *exit = Some(error.message);
        }
    }
    let stopping = *shared.stopping.lock().expect("acp stopping slot poisoned");
    let terminal = match stopping {
        Some(reason) => stopped_event(reason),
        None => runtime_failed_event(
            "acp_connection_closed",
            &shared
                .failure_context()
                .unwrap_or_else(|| "the agent connection ended".into()),
        ),
    };
    shared
        .events
        .lock()
        .expect("acp event queue poisoned")
        .push(terminal);
    shared.closed.store(true, Ordering::Release);
}

async fn drive_probe<T>(
    launch: AcpLaunch,
    transport: T,
    shared: Arc<Shared>,
    authenticate: Option<(String, Duration)>,
    ready: mpsc::SyncSender<Result<AcpCapabilities, AcpError>>,
    stderr: Option<Pin<Box<dyn AsyncRead + Send>>>,
) where
    T: agent_client_protocol::ConnectTo<Client> + Send + 'static,
{
    let delivered = Arc::new(AtomicBool::new(false));
    let protocol = Client
        .builder()
        .name(launch.client_name.clone())
        .connect_with(transport, {
            let shared = shared.clone();
            let ready = ready.clone();
            let delivered = delivered.clone();
            async move |cx: ConnectionTo<Agent>| {
                let mut result = initialize_only(&launch, &shared, &cx).await;
                if let (Ok(capabilities), Some((method_id, timeout))) = (&result, &authenticate) {
                    if let Err(error) =
                        authenticate_with(&shared, &cx, capabilities, method_id, *timeout).await
                    {
                        result = Err(error);
                    }
                }
                delivered.store(true, Ordering::Release);
                let _ = ready.send(result);
                Ok(())
            }
        });
    let drain = async {
        if let Some(stderr) = stderr {
            drain_stderr(stderr, shared.clone()).await;
        }
    };
    let outcome = match select(std::pin::pin!(protocol), std::pin::pin!(drain)).await {
        Either::Left((outcome, _)) => outcome,
        Either::Right(((), protocol)) => protocol.await,
    };
    if let Err(error) = outcome {
        if !delivered.swap(true, Ordering::AcqRel) {
            let _ = ready.send(Err(AcpError::HandshakeFailed {
                reason: error.message,
                output: shared.failure_context(),
            }));
        }
    }
}

fn stopped_event(reason: ShutdownReason) -> NormalizedEvent {
    let mut event = NormalizedEvent::new("session.status");
    event.status = Some(reason.as_str().into());
    event.data = serde_json::json!({"shutdownReason": reason.as_str()});
    event
}

async fn serve(
    launch: &AcpLaunch,
    shared: &Arc<Shared>,
    ready: &mpsc::SyncSender<Result<AcpReady, AcpError>>,
    mut commands: futures_mpsc::UnboundedReceiver<AcpCommand>,
    cx: ConnectionTo<Agent>,
) -> Result<(), agent_client_protocol::Error> {
    let opened = match open_session(launch, shared, &cx).await {
        Ok(opened) => opened,
        Err(error) => {
            drop(ready.send(Err(error)));
            return Ok(());
        }
    };
    drop(ready.send(Ok(AcpReady {
        capabilities: opened.capabilities,
        session_state: opened.session_state,
        provider_session_id: opened.session_id.0.to_string(),
        connection: cx.clone(),
    })));

    loop {
        let command = {
            let next = commands.next();
            let closed = cx.incoming_closed();
            match select(std::pin::pin!(next), std::pin::pin!(closed)).await {
                Either::Left((Some(command), _)) => command,
                Either::Left((None, _)) | Either::Right(((), _)) => break,
            }
        };
        match command {
            AcpCommand::Prompt { content, reply } => {
                let outcome = run_turn(shared, &cx, &opened.session_id, content).await;
                drop(reply.send(outcome));
            }
            AcpCommand::Reload {
                mode,
                provider_session_id,
                reply,
            } => {
                let replayed = run_reload(launch, shared, &cx, mode, &provider_session_id).await;
                drop(reply.send(replayed));
            }
            AcpCommand::SetConfigOption {
                option_id,
                value,
                reply,
            } => {
                let outcome =
                    run_set_config_option(&cx, &opened.session_id, &option_id, value).await;
                drop(reply.send(outcome));
            }
            AcpCommand::Shutdown => break,
        }
    }
    Ok(())
}

async fn run_set_config_option(
    cx: &ConnectionTo<Agent>,
    session_id: &SessionId,
    option_id: &str,
    value: SessionConfigOptionValue,
) -> Result<Vec<SessionConfigOption>, AcpError> {
    cx.send_request(SetSessionConfigOptionRequest::new(
        session_id.clone(),
        option_id.to_owned(),
        value,
    ))
    .block_task()
    .await
    .map(|response| response.config_options)
    .map_err(|error| AcpError::Agent {
        code: error.code.into(),
        message: error.message,
    })
}

struct OpenedSession {
    capabilities: AcpCapabilities,
    session_state: AcpSessionState,
    session_id: SessionId,
}

async fn open_session(
    launch: &AcpLaunch,
    shared: &Arc<Shared>,
    cx: &ConnectionTo<Agent>,
) -> Result<OpenedSession, AcpError> {
    let initialize = cx
        .send_request(InitializeRequest::new(ProtocolVersion::V1))
        .block_task();
    let deadline = async_io::Timer::after(launch.handshake_timeout);
    let (response, deadline) = match select(std::pin::pin!(initialize), deadline).await {
        Either::Left((response, deadline)) => (response, deadline),
        Either::Right((_, _)) => {
            observe_exit().await;
            return Err(AcpError::HandshakeTimeout {
                millis: u64::try_from(launch.handshake_timeout.as_millis()).unwrap_or(u64::MAX),
                output: shared.failure_context(),
            });
        }
    };
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            observe_exit().await;
            return Err(AcpError::HandshakeFailed {
                reason: error.message,
                output: shared.failure_context(),
            });
        }
    };
    let capabilities = AcpCapabilities::from_initialize(&response);
    if capabilities.protocol_version != ProtocolVersion::V1.as_u16() {
        return Err(AcpError::ProtocolVersion {
            requested: ProtocolVersion::V1.as_u16(),
            offered: capabilities.protocol_version,
        });
    }
    let open = cx
        .send_request(NewSessionRequest::new(launch.cwd.clone()).mcp_servers(launch.mcp_servers.clone()))
        .block_task();
    let opened = match select(std::pin::pin!(open), deadline).await {
        Either::Left((opened, _)) => opened,
        Either::Right((_, _)) => {
            observe_exit().await;
            return Err(AcpError::HandshakeTimeout {
                millis: u64::try_from(launch.handshake_timeout.as_millis()).unwrap_or(u64::MAX),
                output: shared.failure_context(),
            });
        }
    }
    .map_err(|error| {
        if i32::from(error.code) == i32::from(ErrorCode::AuthRequired) {
            AcpError::AuthenticationRequired {
                reason: error.message,
            }
        } else {
            AcpError::HandshakeFailed {
                reason: error.message,
                output: shared.failure_context(),
            }
        }
    })?;
    Ok(OpenedSession {
        capabilities,
        session_state: AcpSessionState {
            modes: opened.modes,
            config_options: opened.config_options.unwrap_or_default(),
        },
        session_id: opened.session_id,
    })
}

async fn initialize_only(
    launch: &AcpLaunch,
    shared: &Arc<Shared>,
    cx: &ConnectionTo<Agent>,
) -> Result<AcpCapabilities, AcpError> {
    let initialize = cx
        .send_request(InitializeRequest::new(ProtocolVersion::V1))
        .block_task();
    let deadline = async_io::Timer::after(launch.handshake_timeout);
    let response = match select(std::pin::pin!(initialize), deadline).await {
        Either::Left((response, _)) => response,
        Either::Right((_, _)) => {
            observe_exit().await;
            return Err(AcpError::HandshakeTimeout {
                millis: u64::try_from(launch.handshake_timeout.as_millis()).unwrap_or(u64::MAX),
                output: shared.failure_context(),
            });
        }
    };
    let response = response.map_err(|error| AcpError::HandshakeFailed {
        reason: error.message,
        output: shared.failure_context(),
    })?;
    let capabilities = AcpCapabilities::from_initialize(&response);
    if capabilities.protocol_version != ProtocolVersion::V1.as_u16() {
        return Err(AcpError::ProtocolVersion {
            requested: ProtocolVersion::V1.as_u16(),
            offered: capabilities.protocol_version,
        });
    }
    Ok(capabilities)
}

async fn authenticate_with(
    shared: &Arc<Shared>,
    cx: &ConnectionTo<Agent>,
    capabilities: &AcpCapabilities,
    method_id: &str,
    timeout: Duration,
) -> Result<(), AcpError> {
    if !capabilities.auth_methods.iter().any(|method| method.id == method_id) {
        return Err(AcpError::Unsupported {
            capability: "authMethods",
            method: "authenticate",
        });
    }
    let request = cx
        .send_request(agent_client_protocol::schema::v1::AuthenticateRequest::new(
            method_id.to_owned(),
        ))
        .block_task();
    let deadline = async_io::Timer::after(timeout);
    match select(std::pin::pin!(request), deadline).await {
        Either::Left((Ok(_), _)) => Ok(()),
        Either::Left((Err(error), _)) => Err(AcpError::Agent {
            code: error.code.into(),
            message: error.message,
        }),
        Either::Right((_, _)) => Err(AcpError::HandshakeTimeout {
            millis: u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX),
            output: shared.failure_context(),
        }),
    }
}

fn image_prompt(text: &str, images: &[bridge_protocol::messages::TurnImage]) -> Vec<ContentBlock> {
    let mut content = vec![ContentBlock::Text(TextContent::new(text))];
    content.extend(images.iter().map(|image| ContentBlock::Image(ImageContent::new(image.base64_data.clone(), image.media_type.clone()))));
    content
}

async fn run_turn(
    shared: &Arc<Shared>,
    cx: &ConnectionTo<Agent>,
    session_id: &SessionId,
    content: Vec<ContentBlock>,
) -> Result<AcpTurnOutcome, AcpError> {
    shared.begin_turn();
    let response = cx
        .send_request(PromptRequest::new(
            session_id.clone(),
            content,
        ))
        .block_task()
        .await;
    match response {
        Ok(response) => {
            let outcome = AcpTurnOutcome::from_stop_reason(response.stop_reason);
            let completed = shared.take_turn_message(turn_message_status(outcome));
            let thought = shared.take_turn_thought();
            let mut events = shared.events.lock().expect("acp event queue poisoned");
            if let Some(completed) = completed {
                events.push(completed);
            }
            if let Some(thought) = thought {
                events.push(thought);
            }
            if let Some(usage) = response.usage.as_ref() {
                events.push(turn_usage_event(usage));
            }
            events.push(turn_completed_event(outcome));
            Ok(outcome)
        }
        Err(error) if is_incoming_transport_closed(&error) => {
            publish_turn_message(shared, INTERRUPTED_STATUS);
            Err(AcpError::Closed {
                reason: shared
                    .failure_context()
                    .unwrap_or_else(|| error.message.clone()),
            })
        }
        Err(error) => {
            publish_turn_message(shared, INTERRUPTED_STATUS);
            Err(AcpError::Agent {
                code: error.code.into(),
                message: error.message,
            })
        }
    }
}

const fn turn_message_status(outcome: AcpTurnOutcome) -> &'static str {
    match outcome {
        AcpTurnOutcome::EndTurn => "completed",
        other => other.as_str(),
    }
}

const INTERRUPTED_STATUS: &str = "interrupted";

fn publish_turn_message(shared: &Arc<Shared>, status: &str) {
    let message = shared.take_turn_message(status);
    let thought = shared.take_turn_thought();
    if message.is_none() && thought.is_none() {
        return;
    }
    let mut events = shared.events.lock().expect("acp event queue poisoned");
    if let Some(message) = message {
        events.push(message);
    }
    if let Some(thought) = thought {
        events.push(thought);
    }
}

async fn run_reload(
    launch: &AcpLaunch,
    shared: &Arc<Shared>,
    cx: &ConnectionTo<Agent>,
    mode: ReloadMode,
    provider_session_id: &str,
) -> Result<Vec<NormalizedEvent>, AcpError> {
    *shared.replay.lock().expect("acp replay buffer poisoned") = Some(Vec::new());
    let session_id = SessionId::from(provider_session_id.to_owned());
    let outcome = match mode {
        ReloadMode::Load => cx
            .send_request(LoadSessionRequest::new(session_id, launch.cwd.clone()))
            .block_task()
            .await
            .map(drop),
        ReloadMode::Resume => cx
            .send_request(ResumeSessionRequest::new(session_id, launch.cwd.clone()))
            .block_task()
            .await
            .map(drop),
    };
    let replayed = shared
        .replay
        .lock()
        .expect("acp replay buffer poisoned")
        .take()
        .unwrap_or_default();
    match outcome {
        Ok(()) => Ok(assemble_replay(replayed)),
        Err(error) if is_incoming_transport_closed(&error) => Err(AcpError::Closed {
            reason: shared
                .failure_context()
                .unwrap_or_else(|| error.message.clone()),
        }),
        Err(error) => Err(AcpError::UnknownProviderSession {
            provider_session_id: provider_session_id.to_owned(),
            reason: error.message,
        }),
    }
}

fn assemble_replay(replayed: Vec<NormalizedEvent>) -> Vec<NormalizedEvent> {
    let mut assembled = Vec::with_capacity(replayed.len());
    let mut message = TurnMessage::default();
    for event in replayed {
        if event.kind != "message.delta" || event.role.as_deref() != Some("assistant") {
            assembled.extend(message.take_replay("completed"));
            assembled.push(event);
            continue;
        }
        if !message.continues(event.item_id.as_deref()) {
            assembled.extend(message.take_replay("completed"));
        }
        if message.text.is_empty() {
            message.provider_id.clone_from(&event.item_id);
        }
        if let Some(text) = event.text.as_deref() {
            message.push(text);
        }
    }
    assembled.extend(message.take_replay("completed"));
    assembled
}

async fn observe_exit() {
    async_io::Timer::after(EXIT_OBSERVATION_GRACE).await;
}

fn handle_notification(
    shared: &Arc<Shared>,
    notification: UntypedMessage,
    cx: ConnectionTo<Agent>,
) -> Handled<(UntypedMessage, ConnectionTo<Agent>)> {
    if notification.method != "session/update" {
        if !notification.method.starts_with("$/") {
            shared.publish_event(unknown_frame_event(serde_json::json!({
                "method": notification.method,
                "params": notification.params,
            })));
        }
        return Handled::No {
            message: (notification, cx),
            retry: false,
        };
    }
    let event = match serde_json::from_value::<SessionNotification>(notification.params.clone()) {
        Ok(parsed) => session_update_event(&parsed.update),
        Err(_) => unknown_frame_event(notification.params.clone()),
    };
    shared.publish_event(event);
    Handled::Yes
}

fn park_approval(
    shared: &Arc<Shared>,
    request: &RequestPermissionRequest,
    responder: Responder<RequestPermissionResponse>,
) {
    let request_id = shared.next_approval_id.fetch_add(1, Ordering::Relaxed);
    let options = request
        .options
        .iter()
        .map(|option| option.option_id.0.to_string())
        .collect();
    shared
        .approvals
        .lock()
        .expect("acp approvals poisoned")
        .insert(request_id, ParkedApproval { responder, options });
    shared
        .events
        .lock()
        .expect("acp event queue poisoned")
        .push(permission_request_event(request_id, request));
}

fn outgoing_lines<W>(
    writer: W,
) -> impl futures::Sink<String, Error = std::io::Error> + Send + 'static
where
    W: AsyncWrite + Send + Unpin + 'static,
{
    futures::sink::unfold(writer, async move |mut writer: W, line: String| {
        let mut bytes = line.into_bytes();
        bytes.push(b'\n');
        writer.write_all(&bytes).await?;
        writer.flush().await?;
        Ok::<_, std::io::Error>(writer)
    })
}

fn incoming_lines<R>(
    reader: R,
    shared: Arc<Shared>,
) -> impl futures::Stream<Item = std::io::Result<String>> + Send + 'static
where
    R: AsyncRead + Send + Unpin + 'static,
{
    let mut reader = Box::pin(BufReader::new(reader));
    let mut pending: Vec<u8> = Vec::new();
    let mut overlong = false;
    futures::stream::poll_fn(move |context| loop {
        let (chunk, consumed, complete) = {
            let buffer = match Pin::new(&mut reader).poll_fill_buf(context) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Ok(buffer)) => buffer,
                Poll::Ready(Err(error)) => return Poll::Ready(Some(Err(error))),
            };
            if buffer.is_empty() {
                let last = std::mem::take(&mut pending);
                return match admit_line(&shared, last, std::mem::take(&mut overlong)) {
                    Some(line) => Poll::Ready(Some(Ok(line))),
                    None => Poll::Ready(None),
                };
            }
            match buffer.iter().position(|byte| *byte == b'\n') {
                Some(index) => (buffer[..index].to_vec(), index + 1, true),
                None => (buffer.to_vec(), buffer.len(), false),
            }
        };
        Pin::new(&mut reader).consume(consumed);
        if pending.len() + chunk.len() > MAX_INCOMING_LINE_BYTES {
            overlong = true;
            pending.clear();
        } else {
            pending.extend_from_slice(&chunk);
        }
        if !complete {
            continue;
        }
        let line = std::mem::take(&mut pending);
        let was_overlong = std::mem::take(&mut overlong);
        if let Some(line) = admit_line(&shared, line, was_overlong) {
            return Poll::Ready(Some(Ok(line)));
        }
    })
}

fn admit_line(shared: &Arc<Shared>, line: Vec<u8>, overlong: bool) -> Option<String> {
    if overlong {
        shared.noise.lock().expect("acp noise tail poisoned").push(
            b"[a stdout line over the size limit was refused]\n",
            NOISE_TAIL_BYTES,
        );
        return None;
    }
    if line.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&line).into_owned();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.starts_with('{') && !trimmed.starts_with('[') {
        let mut noise = shared.noise.lock().expect("acp noise tail poisoned");
        noise.push(trimmed.as_bytes(), NOISE_TAIL_BYTES);
        noise.push(b"\n", NOISE_TAIL_BYTES);
        return None;
    }
    Some(text)
}

async fn drain_stderr<R>(reader: R, shared: Arc<Shared>)
where
    R: AsyncRead + Send + Unpin + 'static,
{
    let mut lines = BufReader::new(reader).lines();
    while let Some(line) = lines.next().await {
        let line = match line {
            Ok(line) => line,
            Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
                "[a stderr line that was not valid UTF-8 was dropped]".to_owned()
            }
            Err(_) => break,
        };
        let mut tail = shared.stderr.lock().expect("acp stderr tail poisoned");
        tail.push(line.as_bytes(), STDERR_TAIL_BYTES);
        tail.push(b"\n", STDERR_TAIL_BYTES);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn images_reach_the_acp_agent_only_when_advertised() {
        let image = bridge_protocol::messages::TurnImage { media_type: "image/png".into(), base64_data: "cG5n".into() };
        let (session, agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({"promptCapabilities": {"image": true}})) { return; }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });
        session.prompt_with_images("describe", std::slice::from_ref(&image)).unwrap();
        let params = agent.params_of("session/prompt").unwrap();
        assert_eq!(params["prompt"][1], json!({"type":"image", "mimeType":"image/png", "data":"cG5n"}));
        let (unsupported, agent) = connect_with_capabilities(json!({}));
        assert!(matches!(unsupported.prompt_with_images("describe", &[image]), Err(AcpError::Unsupported { .. })));
        assert!(agent.params_of("session/prompt").is_none());
    }

    #[test]
    fn a_read_only_launch_runs_the_agent_under_the_sandbox_wrapper() {
        let workspace = tempfile::tempdir().unwrap();
        let sandbox = crate::worker_sandbox::ReadOnlySandbox::offline(workspace.path()).unwrap();
        let plain = AcpLaunch::new("/opt/agent", workspace.path()).arg("acp").env("KEY", "value");
        let launch = plain.clone().read_only(&sandbox);
        if !crate::worker_sandbox::ACP_READ_ONLY_SUPPORTED {
            assert!(launch.is_err(), "no wrapper can carry the sandbox here");
            sandbox.cleanup();
            return;
        }
        let launch = launch.unwrap();
        assert_eq!(launch.executable, std::path::Path::new("/usr/bin/sandbox-exec"));
        assert_eq!(launch.args[2..], ["--", "/opt/agent", "acp"], "the agent and its own arguments, unchanged");
        let output = sandbox.output_dir().to_string_lossy().into_owned();
        assert_eq!(launch.env.get("TMPDIR"), Some(&output));
        assert_eq!(launch.env.get("KEY").map(String::as_str), Some("value"), "the agent's own environment rides along");
        for (name, _) in crate::build_cache::env_for(workspace.path()) {
            assert!(!launch.env.contains_key(name), "{name}: the shared caches are outside the sandbox");
        }
        assert_eq!((launch.cwd, launch.mcp_servers), (plain.cwd, plain.mcp_servers));
        sandbox.cleanup();
    }

    #[test]
    fn image_attachments_keep_native_shapes_and_order() {
        let images = vec![
            bridge_protocol::messages::TurnImage { media_type: "image/png".into(), base64_data: "cG5n".into() },
            bridge_protocol::messages::TurnImage { media_type: "image/jpeg".into(), base64_data: "anBlZw==".into() },
        ];
        let payload = serde_json::to_value(image_prompt("describe", &images)).unwrap();
        assert_eq!(payload[0]["text"], "describe");
        assert_eq!(payload[1], json!({"type":"image", "mimeType":"image/png", "data":"cG5n"}));
        assert_eq!(payload[2]["mimeType"], "image/jpeg");
    }

    use agent_client_protocol::{Channel, TransportFrame};
    use serde_json::{json, Value};

    const SESSION: &str = "provider-session-1";

    const OBSERVATION_TIMEOUT: Duration = Duration::from_secs(20);

    fn wait_until(mut predicate: impl FnMut() -> bool) -> bool {
        let deadline = std::time::Instant::now() + OBSERVATION_TIMEOUT;
        loop {
            if predicate() {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[derive(Clone)]
    struct AgentWire {
        tx: futures_mpsc::UnboundedSender<TransportFrame>,
    }

    impl AgentWire {
        fn send(&self, message: Value) {
            drop(
                self.tx
                    .unbounded_send(TransportFrame::parse_json(&message.to_string())),
            );
        }

        fn result(&self, request: &Value, result: Value) {
            self.send(json!({"jsonrpc": "2.0", "id": request["id"].clone(), "result": result}));
        }

        fn error(&self, request: &Value, code: i32, message: &str) {
            self.send(json!({
                "jsonrpc": "2.0",
                "id": request["id"].clone(),
                "error": {"code": code, "message": message},
            }));
        }

        fn request(&self, id: &str, method: &str, params: Value) {
            self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        }

        fn notify(&self, method: &str, params: Value) {
            self.send(json!({"jsonrpc": "2.0", "method": method, "params": params}));
        }

        fn update(&self, update: Value) {
            self.notify(
                "session/update",
                json!({"sessionId": SESSION, "update": update}),
            );
        }

        fn hang_up(&self) {
            self.tx.close_channel();
        }
    }

    struct ScriptedAgent {
        seen: Arc<Mutex<Vec<Value>>>,
        wire: AgentWire,
        thread: Option<thread::JoinHandle<()>>,
    }

    impl ScriptedAgent {
        fn messages(&self) -> Vec<Value> {
            self.seen
                .lock()
                .expect("scripted agent log poisoned")
                .clone()
        }

        fn methods(&self) -> Vec<String> {
            self.messages()
                .iter()
                .filter_map(|message| {
                    message
                        .get("method")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .collect()
        }

        fn params_of(&self, method: &str) -> Option<Value> {
            self.messages()
                .into_iter()
                .find(|message| message.get("method").and_then(Value::as_str) == Some(method))
                .and_then(|message| message.get("params").cloned())
        }

        fn response_to(&self, id: &str) -> Option<Value> {
            self.messages().into_iter().find(|message| {
                message.get("id").and_then(Value::as_str) == Some(id)
                    && (message.get("result").is_some() || message.get("error").is_some())
            })
        }
    }

    impl Drop for ScriptedAgent {
        fn drop(&mut self) {
            self.wire.hang_up();
            drop(self.thread.take());
        }
    }

    fn scripted_agent<F>(handler: F) -> (Channel, ScriptedAgent)
    where
        F: FnMut(&Value, &AgentWire) + Send + 'static,
    {
        let (client_side, agent_side) = Channel::duplex();
        let Channel { mut rx, tx } = agent_side;
        let wire = AgentWire { tx };
        let seen = Arc::new(Mutex::new(Vec::new()));
        let thread = thread::Builder::new()
            .name("acp-scripted-agent".into())
            .spawn({
                let wire = wire.clone();
                let seen = seen.clone();
                let mut handler = handler;
                move || {
                    futures::executor::block_on(async move {
                        while let Some(frame) = rx.next().await {
                            let Ok(text) = frame.to_json() else { continue };
                            let Ok(message) = serde_json::from_str::<Value>(&text) else {
                                continue;
                            };
                            seen.lock()
                                .expect("scripted agent log poisoned")
                                .push(message.clone());
                            handler(&message, &wire);
                        }
                    });
                }
            })
            .expect("scripted agent thread");
        (
            client_side,
            ScriptedAgent {
                seen,
                wire,
                thread: Some(thread),
            },
        )
    }

    fn test_launch() -> AcpLaunch {
        AcpLaunch::new("/nonexistent/agent", "/tmp").handshake_timeout(Duration::from_secs(20))
    }

    fn try_connect_scripted<F>(
        launch: AcpLaunch,
        handler: F,
    ) -> (Result<AcpSession, AcpError>, ScriptedAgent)
    where
        F: FnMut(&Value, &AgentWire) + Send + 'static,
    {
        let (transport, agent) = scripted_agent(handler);
        let session = AcpSession::start(launch, transport, Arc::new(Shared::default()), None);
        (session, agent)
    }

    fn try_probe_scripted<F>(
        launch: AcpLaunch,
        handler: F,
    ) -> (Result<AcpCapabilities, AcpError>, ScriptedAgent)
    where
        F: FnMut(&Value, &AgentWire) + Send + 'static,
    {
        let (transport, agent) = scripted_agent(handler);
        let capabilities =
            AcpSession::probe_start(launch, transport, Arc::new(Shared::default()), None, None);
        (capabilities, agent)
    }

    fn connect_with_capabilities(capabilities: Value) -> (AcpSession, ScriptedAgent) {
        let (session, agent) = try_connect_scripted(test_launch(), move |message, wire| {
            answer_handshake(message, wire, &capabilities);
        });
        (
            session.expect("the scripted agent completes the handshake"),
            agent,
        )
    }

    fn connect_scripted<F>(handler: F) -> (AcpSession, ScriptedAgent)
    where
        F: FnMut(&Value, &AgentWire) + Send + 'static,
    {
        let (session, agent) = try_connect_scripted(test_launch(), handler);
        (
            session.expect("the scripted agent completes the handshake"),
            agent,
        )
    }

    fn answer_handshake(message: &Value, wire: &AgentWire, capabilities: &Value) -> bool {
        match message.get("method").and_then(Value::as_str) {
            Some("initialize") => {
                wire.result(
                    message,
                    json!({
                        "protocolVersion": 1,
                        "agentCapabilities": capabilities,
                        "authMethods": [],
                    }),
                );
                true
            }
            Some("session/new") => {
                wire.result(message, json!({"sessionId": SESSION}));
                true
            }
            _ => false,
        }
    }

    fn drain_until(session: &AcpSession, kind: &str, count: usize) -> Vec<NormalizedEvent> {
        let mut collected: Vec<NormalizedEvent> = Vec::new();
        let found = wait_until(|| {
            collected.extend(session.drain());
            collected.iter().filter(|event| event.kind == kind).count() >= count
        });
        assert!(found, "expected {count} {kind} events, saw {collected:?}");
        collected
    }

    fn approvals(events: &[NormalizedEvent]) -> Vec<&NormalizedEvent> {
        events
            .iter()
            .filter(|event| event.kind == "permission.requested")
            .collect()
    }

    fn approval_id(event: &NormalizedEvent) -> u64 {
        event
            .data
            .pointer("/requestId")
            .and_then(Value::as_u64)
            .expect("an approval carries its Bridge request id")
    }

    fn approval_options(event: &NormalizedEvent) -> Vec<String> {
        event
            .data
            .pointer("/options")
            .and_then(Value::as_array)
            .expect("an approval carries the offered options")
            .iter()
            .filter_map(|option| option.get("id").and_then(Value::as_str))
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn a_session_handle_can_be_shared_across_the_threads_that_use_it() {
        const fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<AcpSession>();
    }

    #[test]
    fn discovery_probe_sends_initialize_and_never_opens_a_session() {
        let (capabilities, agent) = try_probe_scripted(test_launch(), |message, wire| {
            if message.get("method").and_then(Value::as_str) == Some("initialize") {
                wire.result(
                    message,
                    json!({
                        "protocolVersion": 1,
                        "agentCapabilities": {"loadSession": true},
                        "authMethods": [],
                        "agentInfo": {"name": "probe-agent", "version": "1.0"},
                    }),
                );
            }
        });
        let capabilities = capabilities.expect("initialize completes");
        assert!(capabilities.load_session);
        assert_eq!(capabilities.agent_name.as_deref(), Some("probe-agent"));
        assert_eq!(
            agent
                .messages()
                .iter()
                .filter_map(|message| message.get("method").and_then(Value::as_str))
                .collect::<Vec<_>>(),
            ["initialize"],
            "availability discovery must not send session/new"
        );
    }

    #[test]
    fn initialization_records_exactly_what_the_agent_advertised() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if message.get("method").and_then(Value::as_str) == Some("initialize") {
                wire.result(
                    message,
                    json!({
                        "protocolVersion": 1,
                        "agentCapabilities": {
                            "loadSession": true,
                            "promptCapabilities": {"image": true, "embeddedContext": true},
                            "sessionCapabilities": {"resume": {}, "list": {}},
                        },
                        "authMethods": [
                            {"id": "oauth", "name": "Sign in", "description": "in a browser"}
                        ],
                        "agentInfo": {"name": "scripted-agent", "version": "9.9.9"},
                    }),
                );
            } else {
                answer_handshake(message, wire, &json!({}));
            }
        });

        let recorded = session.capabilities();
        assert_eq!(recorded.protocol_version, 1);
        assert!(recorded.load_session);
        assert!(recorded.resume_session);
        assert!(recorded.list_sessions);
        assert!(!recorded.delete_sessions);
        assert!(!recorded.close_sessions);
        assert!(!recorded.additional_directories);
        assert!(recorded.prompt_images);
        assert!(!recorded.prompt_audio);
        assert!(recorded.prompt_embedded_context);
        assert_eq!(recorded.agent_name.as_deref(), Some("scripted-agent"));
        assert_eq!(recorded.agent_version.as_deref(), Some("9.9.9"));
        assert_eq!(recorded.auth_methods.len(), 1);
        assert_eq!(recorded.auth_methods[0].id, "oauth");
        assert_eq!(recorded.auth_methods[0].name, "Sign in");
        assert_eq!(
            recorded.auth_methods[0].description.as_deref(),
            Some("in a browser")
        );
        assert_eq!(session.provider_session_id(), SESSION);
        assert_eq!(session.process_id(), None);
    }

    #[test]
    fn only_protocol_version_one_is_ever_requested() {
        let (_session, agent) = connect_with_capabilities(json!({}));
        let params = agent
            .params_of("initialize")
            .expect("initialize reached the agent");
        assert_eq!(
            params.pointer("/protocolVersion").and_then(Value::as_u64),
            Some(1),
            "a draft protocol version must never be requested"
        );
    }

    #[test]
    fn session_sub_capabilities_are_decided_by_presence_not_truthiness() {
        let (session, _agent) = connect_with_capabilities(json!({
            "sessionCapabilities": {"resume": {}, "list": null, "delete": {}},
        }));
        let recorded = session.capabilities();
        assert!(
            recorded.resume_session,
            "an empty object advertises support"
        );
        assert!(!recorded.list_sessions, "null is not an advertisement");
        assert!(recorded.delete_sessions);
        assert!(
            !recorded.close_sessions,
            "an omitted sub-capability is absent"
        );
    }

    #[test]
    fn a_capability_object_that_fails_to_parse_degrades_to_absent() {
        let (session, _agent) = connect_with_capabilities(json!({
            "sessionCapabilities": {"resume": 7, "close": {}},
        }));
        let recorded = session.capabilities();
        assert!(
            !recorded.resume_session,
            "an unparseable capability is absent, not an error"
        );
        assert!(
            recorded.close_sessions,
            "one bad sibling must not take the rest of the handshake down"
        );
    }

    #[test]
    fn a_method_whose_capability_is_absent_never_reaches_the_wire() {
        let (session, agent) = connect_with_capabilities(json!({}));
        let mut ledger = AcpReplayLedger::default();

        assert_eq!(
            session.load("older", &mut ledger),
            Err(AcpError::Unsupported {
                capability: "agentCapabilities.loadSession",
                method: "session/load",
            })
        );
        assert_eq!(
            session.resume("older", &mut ledger),
            Err(AcpError::Unsupported {
                capability: "sessionCapabilities.resume",
                method: "session/resume",
            })
        );
        let methods = agent.methods();
        assert!(
            !methods
                .iter()
                .any(|method| method.starts_with("session/load")
                    || method.starts_with("session/resume")),
            "a refused capability must not produce a wire round trip, saw {methods:?}"
        );
    }

    #[test]
    fn an_agent_that_never_answers_initialize_times_out() {
        let launch = test_launch().handshake_timeout(Duration::from_millis(250));
        let (session, _agent) = try_connect_scripted(launch, |_message, _wire| {});
        match session {
            Err(AcpError::HandshakeTimeout { millis, .. }) => assert_eq!(millis, 250),
            other => panic!("expected a bounded handshake, got {other:?}"),
        }
    }

    #[test]
    fn session_new_shares_the_initialize_deadline() {
        let launch = test_launch().handshake_timeout(Duration::from_millis(250));
        let (session, agent) = try_connect_scripted(launch, |message, wire| {
            if message.get("method").and_then(Value::as_str) == Some("initialize") {
                wire.result(
                    message,
                    json!({"protocolVersion": 1, "agentCapabilities": {}, "authMethods": []}),
                );
            }
        });
        match session {
            Err(AcpError::HandshakeTimeout { millis, .. }) => assert_eq!(millis, 250),
            other => panic!("expected session/new to time out, got {other:?}"),
        }
        assert!(agent.methods().iter().any(|method| method == "session/new"));
    }

    #[test]
    fn a_prompt_response_with_usage_records_the_turn_before_it_completes() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.update(json!({"sessionUpdate": "usage_update", "used": 13176, "size": 1048576}));
                wire.result(message, json!({"stopReason": "end_turn", "usage": {
                    "totalTokens": 13176, "inputTokens": 2170, "outputTokens": 29,
                    "thoughtTokens": 27, "cachedReadTokens": 10977, "cachedWriteTokens": 0,
                }}));
            }
        });
        assert_eq!(session.prompt("go").expect("the turn completes"), AcpTurnOutcome::EndTurn);
        let events = session.drain();
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(kinds, ["usage.updated", "usage.updated", "turn.completed"]);
        assert_eq!(events[0].data.pointer("/usage/used_tokens").and_then(Value::as_u64), Some(13176));
        assert_eq!(
            events[1].data,
            json!({"turn_usage": {
                "totalTokens": 13176, "inputTokens": 2170, "outputTokens": 29,
                "thoughtTokens": 27, "cachedReadTokens": 10977, "cachedWriteTokens": 0,
            }})
        );
    }

    #[test]
    fn a_prompt_response_without_usage_records_nothing_extra() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.result(message, json!({"stopReason": "end_turn", "usage": {"totalTokens": "lots"}}));
            }
        });
        assert_eq!(session.prompt("go").expect("the turn completes"), AcpTurnOutcome::EndTurn);
        let kinds: Vec<String> = session.drain().into_iter().map(|event| event.kind).collect();
        assert_eq!(kinds, ["turn.completed"]);
    }

    #[test]
    fn a_streamed_turn_becomes_normalized_events_in_order() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.update(json!({
                    "sessionUpdate": "agent_thought_chunk",
                    "content": {"type": "text", "text": "thinking"},
                }));
                wire.update(json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "hello"},
                }));
                wire.update(json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "t1",
                    "title": "Read main.rs",
                    "kind": "read",
                    "status": "in_progress",
                }));
                wire.update(json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "t1",
                    "status": "completed",
                }));
                wire.update(json!({
                    "sessionUpdate": "plan",
                    "entries": [{"content": "step", "priority": "medium", "status": "pending"}],
                }));
                wire.update(
                    json!({"sessionUpdate": "current_mode_update", "currentModeId": "architect"}),
                );
                wire.update(json!({
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [{"name": "plan", "description": "make one"}],
                }));
                wire.update(json!({"sessionUpdate": "usage_update", "used": 12, "size": 200}));
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });

        assert_eq!(
            session.prompt("go").expect("the turn completes"),
            AcpTurnOutcome::EndTurn
        );
        let events = session.drain();
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(
            kinds,
            [
                "reasoning.delta",
                "reasoning.completed",
                "message.delta",
                "message.completed",
                "tool.started",
                "tool.completed",
                "plan.updated",
                "mode.updated",
                "commands.updated",
                "usage.updated",
                "turn.completed",
            ]
        );
        let only = |kind: &str| {
            let mut found = events.iter().filter(|event| event.kind == kind);
            let one = found.next().unwrap_or_else(|| panic!("no {kind}"));
            assert!(found.next().is_none(), "more than one {kind}");
            one
        };
        let thought = only("reasoning.completed");
        assert_eq!(thought.text.as_deref(), Some("thinking"));
        assert_eq!(thought.status.as_deref(), Some("completed"));
        let delta = only("message.delta");
        assert_eq!(delta.text.as_deref(), Some("hello"));
        assert_eq!(delta.role.as_deref(), Some("assistant"));
        let completed = only("message.completed");
        assert_eq!(completed.text.as_deref(), Some("hello"));
        assert_eq!(completed.role.as_deref(), Some("assistant"));
        assert_eq!(completed.status.as_deref(), Some("completed"));
        assert!(
            completed.item_id.is_some(),
            "an assembled message the agent left unnamed still needs an identity"
        );
        assert_eq!(
            delta.item_id.as_deref(),
            completed.item_id.as_deref(),
            "the streamed chunks and the assembled reply must share one identity"
        );
        assert_eq!(only("tool.started").item_id.as_deref(), Some("t1"));
        assert_eq!(only("tool.started").status.as_deref(), Some("inProgress"));
        assert_eq!(only("tool.completed").status.as_deref(), Some("completed"));
        assert_eq!(
            only("usage.updated")
                .data
                .pointer("/usage/used_tokens")
                .and_then(Value::as_u64),
            Some(12)
        );
        let prompt = _agent
            .params_of("session/prompt")
            .expect("the prompt reached the agent");
        assert_eq!(
            prompt.pointer("/prompt/0/text").and_then(Value::as_str),
            Some("go")
        );
        assert_eq!(
            prompt.pointer("/sessionId").and_then(Value::as_str),
            Some(SESSION)
        );
    }

    #[test]
    fn two_messages_in_one_turn_are_persisted_as_two() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                for (id, text) in [
                    ("m1", "Let me check "),
                    ("m1", "the file."),
                    ("m2", "The bug is on line 42."),
                ] {
                    wire.update(json!({
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": id,
                        "content": {"type": "text", "text": text},
                    }));
                }
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });

        assert_eq!(
            session.prompt("go").expect("the turn completes"),
            AcpTurnOutcome::EndTurn
        );
        let assembled: Vec<NormalizedEvent> = session
            .drain()
            .into_iter()
            .filter(|event| event.kind == "message.completed")
            .collect();
        assert_eq!(
            assembled.len(),
            2,
            "a changed messageId starts a new message"
        );
        assert_eq!(assembled[0].text.as_deref(), Some("Let me check the file."));
        assert_eq!(assembled[1].text.as_deref(), Some("The bug is on line 42."));
        let first_id = assembled[0].item_id.as_deref().expect("first message id");
        let second_id = assembled[1].item_id.as_deref().expect("second message id");
        assert!(first_id.starts_with("acp-message-"));
        assert!(second_id.starts_with("acp-message-"));
        assert_ne!(
            first_id, second_id,
            "distinct provider messageIds mint distinct Bridge message ids"
        );
    }

    #[test]
    fn reused_provider_message_id_across_thought_and_turns_gets_unique_bridge_ids() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                let prompt = message
                    .pointer("/prompt/0/text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                wire.update(json!({
                    "sessionUpdate": "agent_thought_chunk",
                    "messageId": "step-5",
                    "content": {"type": "text", "text": format!("thinking for {prompt}")},
                }));
                wire.update(json!({
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": "step-5",
                    "content": {"type": "text", "text": format!("reply for {prompt}")},
                }));
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });

        let mut thought_ids = Vec::new();
        let mut message_ids = Vec::new();
        for prompt in ["turn-1", "turn-2"] {
            assert_eq!(
                session.prompt(prompt).expect("turn completes"),
                AcpTurnOutcome::EndTurn
            );
            let drained = session.drain();
            let thought = drained
                .iter()
                .find(|event| event.kind == "reasoning.completed")
                .expect("thought completed");
            let reply = drained
                .iter()
                .find(|event| event.kind == "message.completed")
                .expect("message completed");
            let thought_id = thought.item_id.clone().expect("thought id");
            let reply_id = reply.item_id.clone().expect("reply id");
            assert!(thought_id.starts_with("acp-thought-"));
            assert!(reply_id.starts_with("acp-message-"));
            assert_ne!(thought_id, reply_id);
            thought_ids.push(thought_id);
            message_ids.push(reply_id);
        }
        assert_ne!(thought_ids[0], thought_ids[1]);
        assert_ne!(message_ids[0], message_ids[1]);
    }

    #[test]
    fn an_unnamed_message_gets_an_identity_of_its_own_every_turn() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.update(json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "same words"},
                }));
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });

        let mut identities = Vec::new();
        for _ in 0..2 {
            session.prompt("go").expect("the turn completes");
            identities.extend(
                session
                    .drain()
                    .into_iter()
                    .filter(|event| event.kind == "message.completed")
                    .map(|event| event.item_id.expect("an assembled message is identified")),
            );
        }
        assert_eq!(identities.len(), 2);
        assert_ne!(
            identities[0], identities[1],
            "a shared identity collapses the delegation dedupe key for every later turn"
        );
    }

    #[test]
    fn unnamed_chunks_keep_the_identity_the_assembled_reply_will_use() {
        let shared = Arc::new(Shared::default());
        let mut first = NormalizedEvent::new("message.delta");
        first.role = Some("assistant".into());
        first.text = Some("Hi — ".into());
        shared.publish_event(first);
        let mut second = NormalizedEvent::new("message.delta");
        second.role = Some("assistant".into());
        second.text = Some("what would you like to work on in Bridge?".into());
        shared.publish_event(second);

        let streamed: Vec<NormalizedEvent> = {
            let mut events = shared.events.lock().expect("acp event queue poisoned");
            events.drain()
        };
        assert_eq!(streamed.len(), 2);
        assert_eq!(streamed[0].item_id, streamed[1].item_id);
        let streamed_id = streamed[0]
            .item_id
            .clone()
            .expect("an unnamed live chunk is identified before it is published");

        let assembled = shared
            .take_turn_message("completed")
            .expect("the unnamed chunks assembled");
        assert_eq!(
            assembled.text.as_deref(),
            Some("Hi — what would you like to work on in Bridge?")
        );
        assert_eq!(assembled.item_id.as_deref(), Some(streamed_id.as_str()));
    }

    #[test]
    fn a_reply_the_turn_never_finished_is_still_persisted_and_says_so() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.update(json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "half an answ"},
                }));
                wire.error(message, -32603, "the agent fell over");
            }
        });

        assert!(matches!(
            session.prompt("go").expect_err("the turn fails"),
            AcpError::Agent { .. }
        ));
        let assembled: Vec<NormalizedEvent> = session
            .drain()
            .into_iter()
            .filter(|event| event.kind == "message.completed")
            .collect();
        assert_eq!(
            assembled.len(),
            1,
            "text the user watched stream must not depend on which side ended the turn"
        );
        assert_eq!(assembled[0].text.as_deref(), Some("half an answ"));
        assert_eq!(assembled[0].status.as_deref(), Some("interrupted"));
    }

    #[test]
    fn a_stop_reason_that_is_not_an_ending_is_not_persisted_as_one() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.update(json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "mid-sen"},
                }));
                let reason = message
                    .pointer("/params/prompt/0/text")
                    .and_then(Value::as_str)
                    .unwrap_or("end_turn");
                wire.result(message, json!({"stopReason": reason}));
            }
        });

        for (reason, expected) in [
            ("end_turn", "completed"),
            ("cancelled", "cancelled"),
            ("refusal", "refusal"),
            ("max_tokens", "max_tokens"),
        ] {
            session.prompt(reason).expect("the turn completes");
            let assembled: Vec<NormalizedEvent> = session
                .drain()
                .into_iter()
                .filter(|event| event.kind == "message.completed")
                .collect();
            assert_eq!(assembled.len(), 1, "{reason}");
            assert_eq!(
                assembled[0].status.as_deref(),
                Some(expected),
                "{reason} must not be persisted as a finished reply"
            );
        }
    }

    #[test]
    fn a_delta_arriving_between_turns_does_not_open_the_next_one() {
        let shared = Arc::new(Shared::default());
        let mut trailing = NormalizedEvent::new("message.delta");
        trailing.role = Some("assistant".into());
        trailing.item_id = Some("stale".into());
        trailing.text = Some("tail of a cancelled turn".into());
        shared.publish_event(trailing);

        shared.begin_turn();
        let mut fresh = NormalizedEvent::new("message.delta");
        fresh.role = Some("assistant".into());
        fresh.text = Some("the new answer".into());
        shared.publish_event(fresh);

        let assembled = shared
            .take_turn_message("completed")
            .expect("the new turn assembled");
        assert_eq!(assembled.text.as_deref(), Some("the new answer"));
        assert_ne!(
            assembled.item_id.as_deref(),
            Some("stale"),
            "a stale id would key the next turn's delegation receipt"
        );
    }

    #[test]
    fn an_assembled_message_is_bounded_like_every_other_sink_here() {
        let mut message = TurnMessage::default();
        for _ in 0..8 {
            message.push(&"n".repeat(TURN_MESSAGE_BYTES / 2));
        }
        let assembled = message.take_live("completed").expect("text streamed");
        let text = assembled.text.expect("an assembled message carries text");
        assert!(
            text.len() <= TURN_MESSAGE_BYTES + TURN_MESSAGE_TRUNCATED.len(),
            "{} bytes accumulated past the cap",
            text.len()
        );
        assert!(text.ends_with(TURN_MESSAGE_TRUNCATED));

        let mut multibyte = TurnMessage::default();
        multibyte.push(&"e".repeat(TURN_MESSAGE_BYTES - 1));
        multibyte.push("\u{00e9}tape");
        let cut = multibyte.take_live("completed").expect("text streamed");
        assert_eq!(
            cut.text.as_deref().map(str::len),
            Some(TURN_MESSAGE_BYTES - 1 + TURN_MESSAGE_TRUNCATED.len())
        );
    }

    #[test]
    fn an_update_this_build_cannot_parse_is_reported_rather_than_dropped() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.update(json!({"sessionUpdate": "from_the_future", "payload": 1}));
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });

        session.prompt("go").expect("the turn completes");
        let events = session.drain();
        let unknown = events
            .iter()
            .find(|event| event.kind == "provider.unknown")
            .expect("an unparseable update is reported");
        assert_eq!(
            unknown
                .data
                .pointer("/frame/update/sessionUpdate")
                .and_then(Value::as_str),
            Some("from_the_future")
        );
    }

    #[test]
    fn a_vendor_notification_is_reported_rather_than_dropped() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.notify("vendor/heartbeat", json!({"beat": 3}));
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });

        session.prompt("go").expect("the turn completes");
        let events = session.drain();
        let unknown = events
            .iter()
            .find(|event| event.kind == "provider.unknown")
            .expect("an unhandled notification is reported");
        assert_eq!(
            unknown
                .data
                .pointer("/frame/method")
                .and_then(Value::as_str),
            Some("vendor/heartbeat")
        );
    }

    #[test]
    fn session_new_carries_the_launch_mcp_servers() {
        let server = crate::mcp_apps::ServerLaunch {
            command: PathBuf::from("/opt/bridged"),
            args: vec!["--visualize-mcp".into()],
            env: vec![("BRIDGE_NOTES_TOKEN".into(), "secret".into())],
            org: false,
        };
        let launch = test_launch().mcp_server(server.acp_entry());
        let (session, agent) = try_connect_scripted(launch, |message, wire| {
            answer_handshake(message, wire, &json!({}));
        });
        let _session = session.expect("handshake");
        let opened = agent
            .messages()
            .into_iter()
            .find(|message| message.get("method").and_then(Value::as_str) == Some("session/new"))
            .expect("session/new was sent");
        let servers = opened.pointer("/params/mcpServers").and_then(Value::as_array).expect("mcpServers");
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["name"], "bridge");
        assert_eq!(servers[0]["command"], "/opt/bridged");
        assert_eq!(servers[0]["args"], json!(["--visualize-mcp"]));
        assert_eq!(servers[0]["env"], json!([{"name": "BRIDGE_NOTES_TOKEN", "value": "secret"}]));
        let plain = try_connect_scripted(test_launch(), |message, wire| { answer_handshake(message, wire, &json!({})); });
        let _plain = plain.0.expect("handshake");
        let opened = plain.1.messages().into_iter().find(|m| m.get("method").and_then(Value::as_str) == Some("session/new")).unwrap();
        assert_eq!(opened.pointer("/params/mcpServers"), Some(&json!([])));
    }

    #[test]
    fn an_unknown_blocking_request_is_answered_method_not_found() {
        let (session, agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({}))
                && message.get("method").and_then(Value::as_str) == Some("session/new")
            {
                wire.request("vendor-1", "vendor/doTheThing", json!({"why": "blocking"}));
            }
        });

        assert!(
            wait_until(|| agent.response_to("vendor-1").is_some()),
            "an unknown incoming request must be answered, never left waiting"
        );
        let response = agent.response_to("vendor-1").expect("an answer arrived");
        assert_eq!(
            response.pointer("/error/code").and_then(Value::as_i64),
            Some(-32601)
        );
        drop(session);
    }

    fn permission_script(options: Value) -> impl FnMut(&Value, &AgentWire) + Send + 'static {
        let mut prompt_request: Option<Value> = None;
        move |message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            match message.get("method").and_then(Value::as_str) {
                Some("session/prompt") => {
                    prompt_request = Some(message.clone());
                    wire.request(
                        "perm-1",
                        "session/request_permission",
                        json!({
                            "sessionId": SESSION,
                            "toolCall": {"toolCallId": "t9", "title": "rm -rf build"},
                            "options": options,
                        }),
                    );
                }
                _ => {
                    if message.get("id").and_then(Value::as_str) == Some("perm-1") {
                        if let Some(request) = prompt_request.take() {
                            wire.result(&request, json!({"stopReason": "end_turn"}));
                        }
                    }
                }
            }
        }
    }

    fn two_option_permission() -> Value {
        json!([
            {"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"},
            {"optionId": "reject-once", "name": "Reject", "kind": "reject_once"},
        ])
    }

    #[test]
    fn a_permission_is_answered_with_an_option_id_the_agent_offered() {
        let (session, agent) = connect_scripted(permission_script(two_option_permission()));

        thread::scope(|scope| {
            let turn = scope.spawn(|| session.prompt("go"));
            let events = drain_until(&session, "permission.requested", 1);
            let approval = approvals(&events)[0];
            assert_eq!(approval.item_id.as_deref(), Some("t9"));
            assert_eq!(approval.title.as_deref(), Some("rm -rf build"));
            assert_eq!(approval_options(approval), ["allow-once", "reject-once"]);
            session
                .answer_approval(approval_id(approval), "allow-once")
                .expect("an offered option id is accepted");
            assert_eq!(
                turn.join()
                    .expect("turn thread")
                    .expect("the turn finishes"),
                AcpTurnOutcome::EndTurn
            );
        });

        let response = agent
            .response_to("perm-1")
            .expect("the client answered the permission");
        assert_eq!(
            response["result"],
            json!({"outcome": {"outcome": "selected", "optionId": "allow-once"}}),
            "the answer is an outcome object carrying the agent's own option id"
        );
    }

    #[test]
    fn an_option_id_the_agent_never_offered_is_refused_before_it_reaches_the_wire() {
        let (session, agent) = connect_scripted(permission_script(two_option_permission()));

        thread::scope(|scope| {
            let turn = scope.spawn(|| session.prompt("go"));
            let events = drain_until(&session, "permission.requested", 1);
            let request_id = approval_id(approvals(&events)[0]);

            assert_eq!(
                session.answer_approval(request_id, "approved"),
                Err(AcpError::UnknownApprovalOption {
                    request_id,
                    option_id: "approved".into(),
                }),
                "Bridge must not substitute its own allow/deny vocabulary"
            );
            assert!(
                agent.response_to("perm-1").is_none(),
                "a refused option id must not have reached the agent"
            );

            session
                .answer_approval(request_id, "reject-once")
                .expect("an offered option id is still accepted afterwards");
            assert_eq!(
                turn.join()
                    .expect("turn thread")
                    .expect("the turn finishes"),
                AcpTurnOutcome::EndTurn
            );
        });

        assert_eq!(
            agent.response_to("perm-1").expect("an answer arrived")["result"],
            json!({"outcome": {"outcome": "selected", "optionId": "reject-once"}})
        );
    }

    #[test]
    fn an_approval_can_only_be_answered_once() {
        let (session, _agent) = connect_scripted(permission_script(two_option_permission()));

        thread::scope(|scope| {
            let turn = scope.spawn(|| session.prompt("go"));
            let events = drain_until(&session, "permission.requested", 1);
            let request_id = approval_id(approvals(&events)[0]);
            session
                .answer_approval(request_id, "allow-once")
                .expect("the first answer lands");
            assert_eq!(
                session.answer_approval(request_id, "reject-once"),
                Err(AcpError::UnknownApproval { request_id })
            );
            drop(turn.join().expect("turn thread"));
        });
    }

    #[test]
    fn cancelling_answers_every_outstanding_permission_and_ends_the_turn_cancelled() {
        let mut prompt_request: Option<Value> = None;
        let mut answered = 0_usize;
        let (session, agent) = connect_scripted(move |message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                prompt_request = Some(message.clone());
                for id in ["perm-1", "perm-2"] {
                    wire.request(
                        id,
                        "session/request_permission",
                        json!({
                            "sessionId": SESSION,
                            "toolCall": {"toolCallId": id, "title": "touch a file"},
                            "options": [
                                {"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"}
                            ],
                        }),
                    );
                }
                return;
            }
            let answered_permission = matches!(
                message.get("id").and_then(Value::as_str),
                Some("perm-1" | "perm-2")
            );
            if answered_permission {
                answered += 1;
                if answered == 2 {
                    wire.update(json!({
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "after the cancel"},
                    }));
                    if let Some(request) = prompt_request.take() {
                        wire.result(&request, json!({"stopReason": "cancelled"}));
                    }
                }
            }
        });

        thread::scope(|scope| {
            let turn = scope.spawn(|| session.prompt("go"));
            drain_until(&session, "permission.requested", 2);
            session.cancel().expect("the cancel is delivered");
            let outcome = turn
                .join()
                .expect("turn thread")
                .expect("a cancelled turn is a completion, not an error");
            assert_eq!(outcome, AcpTurnOutcome::Cancelled);
            assert!(outcome.is_normal_completion());
        });

        assert!(
            agent
                .methods()
                .iter()
                .any(|method| method == "session/cancel"),
            "cancelling sends the protocol notification"
        );
        for id in ["perm-1", "perm-2"] {
            assert_eq!(
                agent.response_to(id).expect("every permission is answered")["result"],
                json!({"outcome": {"outcome": "cancelled"}}),
                "an outstanding permission is settled with a cancelled outcome"
            );
        }
        let after = session.drain();
        assert!(
            after.iter().any(|event| event.kind == "message.delta"
                && event.text.as_deref() == Some("after the cancel")),
            "updates after the cancel are still accepted, saw {after:?}"
        );
        assert!(after
            .iter()
            .any(|event| event.kind == "turn.completed"
                && event.status.as_deref() == Some("cancelled")));
        assert_eq!(
            after
                .iter()
                .filter(|event| event.kind == "approval.settled"
                    && event.status.as_deref() == Some("cancelled"))
                .count(),
            2
        );
        assert!(
            !session.is_closed(),
            "cancelling a turn does not kill the agent"
        );
    }

    #[test]
    fn every_stop_reason_reaches_the_caller_distinctly() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                let reason = message
                    .pointer("/params/prompt/0/text")
                    .and_then(Value::as_str)
                    .unwrap_or("end_turn");
                wire.result(message, json!({"stopReason": reason}));
            }
        });

        let cases = [
            ("end_turn", AcpTurnOutcome::EndTurn),
            ("max_tokens", AcpTurnOutcome::MaxTokens),
            ("max_turn_requests", AcpTurnOutcome::MaxTurnRequests),
            ("refusal", AcpTurnOutcome::Refusal),
            ("cancelled", AcpTurnOutcome::Cancelled),
        ];
        for (reason, expected) in cases {
            assert_eq!(
                session.prompt(reason).expect("the turn completes"),
                expected,
                "{reason} must not be collapsed into another ending"
            );
        }
    }

    #[test]
    fn history_replay_arrives_before_the_reload_returns_and_is_reconciled() {
        let (session, agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({"loadSession": true})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/load") {
                for (id, text) in [
                    ("m1", "do the "),
                    ("m1", "thing"),
                    ("m2", "working"),
                    ("m3", "done"),
                ] {
                    wire.update(json!({
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": id,
                        "content": {"type": "text", "text": text},
                    }));
                }
                wire.result(message, json!({}));
            }
        });

        let mut ledger = AcpReplayLedger::default();
        let replay = session
            .load("older-session", &mut ledger)
            .expect("the reload succeeds");
        assert_eq!(
            replay.events.len(),
            3,
            "no replayed update may be lost to a late subscription"
        );
        assert!(replay
            .events
            .iter()
            .all(|event| event.kind == "message.completed"));
        assert_eq!(replay.suppressed, 0);
        assert_eq!(
            replay.events[0].text.as_deref(),
            Some("do the thing"),
            "chunks of one message assemble rather than persisting separately"
        );
        assert_eq!(
            replay.events[2].text.as_deref(),
            Some("done"),
            "replay keeps its order"
        );
        assert_eq!(
            replay.events[2].item_id.as_deref(),
            Some("m3"),
            "a replayed identity is kept, so a second reload fingerprints the same"
        );
        assert!(
            session
                .drain()
                .iter()
                .all(|event| event.kind != "message.delta"),
            "replayed history must not also appear in the live stream"
        );
        assert_eq!(
            agent
                .params_of("session/load")
                .expect("the reload reached the agent")
                .pointer("/sessionId")
                .and_then(Value::as_str),
            Some("older-session")
        );

        let again = session
            .load("older-session", &mut ledger)
            .expect("a second reload succeeds");
        assert!(
            again.events.is_empty(),
            "a reload of history the forest already holds adds nothing"
        );
        assert_eq!(again.suppressed, 3);
    }

    #[test]
    fn a_reload_of_an_unknown_provider_session_names_the_id() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({"loadSession": true})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/load") {
                wire.error(message, -32602, "no session with that id");
            }
        });

        let mut ledger = AcpReplayLedger::default();
        let error = session
            .load("ghost-session", &mut ledger)
            .expect_err("an unknown session cannot be reloaded");
        match &error {
            AcpError::UnknownProviderSession {
                provider_session_id,
                reason,
            } => {
                assert_eq!(provider_session_id, "ghost-session");
                assert!(reason.contains("no session with that id"), "{reason}");
            }
            other => panic!("expected an unknown-session error, got {other:?}"),
        }
        assert!(error.to_string().contains("ghost-session"));
    }

    #[test]
    fn resume_reconnects_without_replay_and_is_gated_separately_from_load() {
        let (session, agent) = connect_scripted(|message, wire| {
            if answer_handshake(
                message,
                wire,
                &json!({"sessionCapabilities": {"resume": {}}}),
            ) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/resume") {
                wire.result(message, json!({}));
            }
        });

        let mut ledger = AcpReplayLedger::default();
        assert_eq!(
            session.load("older", &mut ledger),
            Err(AcpError::Unsupported {
                capability: "agentCapabilities.loadSession",
                method: "session/load",
            }),
            "resume support does not imply load support"
        );
        let resumed = session
            .resume("older", &mut ledger)
            .expect("resume is advertised");
        assert!(
            resumed.events.is_empty(),
            "a resume reconnects without replaying history"
        );
        assert_eq!(resumed.suppressed, 0);
        assert!(agent
            .methods()
            .iter()
            .any(|method| method == "session/resume"));
    }

    #[test]
    fn a_connection_that_ends_mid_turn_resolves_the_turn_instead_of_erroring_forever() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.hang_up();
            }
        });

        let error = session
            .prompt("go")
            .expect_err("a turn whose agent vanished cannot finish");
        assert_eq!(error.code(), "acp_connection_closed");
        assert!(wait_until(|| session.is_closed()));
    }

    #[test]
    fn a_deliberate_stop_is_not_reported_as_a_runtime_failure() {
        let (session, _agent) = connect_with_capabilities(json!({}));
        session.shutdown(ShutdownReason::UserStopped);
        let events = session.drain();
        assert!(
            events.iter().any(|event| event.kind == "session.status"
                && event.status.as_deref() == Some("user_stopped")),
            "a stop the caller asked for is a status, saw {events:?}"
        );
        assert!(
            !events
                .iter()
                .any(|event| event.kind == "error" || event.kind == "runtime.failed"),
            "a deliberate stop must not read as a crash"
        );
    }

    #[test]
    fn a_connection_that_dies_undeliberately_ends_with_the_supervisors_error_shape() {
        let (session, agent) = connect_with_capabilities(json!({}));
        agent.wire.hang_up();
        assert!(wait_until(|| session.is_closed()));
        let events = session.drain();
        assert!(
            events
                .iter()
                .any(|event| event.kind == "error" && event.status.as_deref() == Some("failed")),
            "provider death must land on the failure arm every adapter shares, saw {events:?}"
        );
    }

    #[test]
    fn non_protocol_stdout_never_reaches_the_parser_and_is_kept_as_evidence() {
        let shared = Arc::new(Shared::default());
        assert_eq!(
            admit_line(&shared, b"loading /etc/profile".to_vec(), false),
            None,
            "a shell banner is not a protocol message"
        );
        assert_eq!(admit_line(&shared, b"   ".to_vec(), false), None);
        assert_eq!(
            admit_line(&shared, b"{\"jsonrpc\":\"2.0\"}".to_vec(), false),
            Some("{\"jsonrpc\":\"2.0\"}".to_owned())
        );
        assert_eq!(
            admit_line(&shared, b"[{\"jsonrpc\":\"2.0\"}]".to_vec(), false),
            Some("[{\"jsonrpc\":\"2.0\"}]".to_owned()),
            "a batch is still a protocol message"
        );
        let noise = shared
            .noise
            .lock()
            .expect("noise tail")
            .snapshot()
            .expect("the banner is kept");
        assert!(noise.contains("loading /etc/profile"), "{noise}");
    }

    #[test]
    fn an_incoming_line_over_the_limit_is_refused_rather_than_buffered() {
        let shared = Arc::new(Shared::default());
        let mut input = Vec::new();
        input.extend_from_slice(b"a launcher banner\n");
        input.extend_from_slice(&vec![b'x'; MAX_INCOMING_LINE_BYTES + 1]);
        input.push(b'\n');
        input.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"method\":\"ping\"}\n");

        let lines: Vec<String> = futures::executor::block_on(
            incoming_lines(futures::io::Cursor::new(input), shared.clone())
                .map(|line| line.expect("the reader does not fail"))
                .collect(),
        );
        assert_eq!(lines, ["{\"jsonrpc\":\"2.0\",\"method\":\"ping\"}"]);
        let noise = shared
            .noise
            .lock()
            .expect("noise tail")
            .snapshot()
            .expect("both refusals are recorded");
        assert!(noise.contains("a launcher banner"), "{noise}");
        assert!(noise.contains("over the size limit"), "{noise}");
    }

    #[test]
    fn the_event_queue_evicts_streaming_deltas_before_durable_events() {
        let mut queue = EventQueue::default();
        queue.push(NormalizedEvent::new("approval.requested"));
        for _ in 0..EVENT_QUEUE_CAPACITY {
            queue.push(NormalizedEvent::new("message.delta"));
        }
        assert_eq!(queue.evicted, 1);
        let drained = queue.drain();
        assert_eq!(drained.len(), EVENT_QUEUE_CAPACITY);
        assert_eq!(
            drained[0].kind, "approval.requested",
            "a durable event outlives the deltas around it"
        );
    }

    #[test]
    fn a_queue_holding_only_durable_events_still_makes_room_and_counts_the_loss() {
        let mut queue = EventQueue::default();
        for index in 0..EVENT_QUEUE_CAPACITY {
            let mut event = NormalizedEvent::new("tool.started");
            event.item_id = Some(index.to_string());
            queue.push(event);
        }
        assert_eq!(
            queue.evicted, 0,
            "nothing was dropped before the queue filled"
        );

        let mut newest = NormalizedEvent::new("tool.started");
        newest.item_id = Some("newest".into());
        queue.push(newest);
        assert_eq!(queue.evicted, 1);

        let drained = queue.drain();
        assert_eq!(drained.len(), EVENT_QUEUE_CAPACITY);
        assert_eq!(
            drained[0].item_id.as_deref(),
            Some("1"),
            "the oldest durable event is the one that made room"
        );
        assert_eq!(
            drained.last().and_then(|event| event.item_id.as_deref()),
            Some("newest"),
            "the newest event is kept, never refused"
        );
    }

    #[test]
    fn a_bounded_tail_keeps_the_last_bytes_and_says_it_truncated() {
        let mut tail = BoundedTail::default();
        assert_eq!(tail.snapshot(), None);
        tail.push(b"first\n", 12);
        tail.push(b"second\n", 12);
        let snapshot = tail.snapshot().expect("the tail has content");
        assert!(snapshot.starts_with("[truncated]"), "{snapshot}");
        assert!(snapshot.contains("second"), "{snapshot}");
        assert!(!snapshot.contains("first"), "{snapshot}");
    }

    fn fake_agent_launch(mode: &str) -> AcpLaunch {
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../testing/fixtures/acp-fake-agent.sh");
        AcpLaunch::new("/bin/sh", std::env::temp_dir())
            .arg(script.to_string_lossy().into_owned())
            .env("BRIDGE_ACP_FAKE_MODE", mode)
    }

    const FAKE_AUTH_METHODS: &str = r#"[{"id":"oauth","name":"Sign in with Google","_meta":{"terminal-auth":{"command":"/opt/agent/bin/agent","args":["login"],"label":"Agent login"}}},{"id":"api-key","name":"API key","type":"env_var","vars":[{"name":"AGENT_API_KEY"}],"link":"https://example.com/keys"},{"id":"tui","name":"Terminal","type":"terminal","args":["--login"],"env":{"AGENT_MODE":"login"}}]"#;

    #[test]
    fn authenticate_sends_the_method_id() {
        let log = tempfile::NamedTempFile::new().unwrap();
        let launch = fake_agent_launch("serve")
            .env("BRIDGE_ACP_FAKE_AUTH_METHODS", FAKE_AUTH_METHODS)
            .env("BRIDGE_ACP_FAKE_AUTH_LOG", log.path().to_string_lossy().into_owned());
        let capabilities = AcpSession::authenticate(launch, "oauth", Duration::from_secs(10)).unwrap();
        assert_eq!(capabilities.auth_methods.len(), 3);
        assert_eq!(std::fs::read_to_string(log.path()).unwrap().trim(), "oauth");

        let launch = fake_agent_launch("serve")
            .env("BRIDGE_ACP_FAKE_AUTH_METHODS", FAKE_AUTH_METHODS)
            .env("BRIDGE_ACP_FAKE_AUTH_LOG", log.path().to_string_lossy().into_owned());
        let refused = AcpSession::authenticate(launch, "made-up", Duration::from_secs(10)).unwrap_err();
        assert_eq!(refused.code(), "acp_capability_unsupported");
        assert_eq!(std::fs::read_to_string(log.path()).unwrap().trim(), "oauth");
    }

    #[test]
    fn terminal_auth_meta_is_recorded() {
        let launch = fake_agent_launch("serve").env("BRIDGE_ACP_FAKE_AUTH_METHODS", FAKE_AUTH_METHODS);
        let capabilities = AcpSession::probe(launch).unwrap();
        let methods = &capabilities.auth_methods;
        assert_eq!(
            methods[0].kind,
            AcpAuthKind::Agent {
                terminal: Some(AcpTerminalCommand {
                    command: "/opt/agent/bin/agent".into(),
                    args: vec!["login".into()],
                    env: BTreeMap::new(),
                    label: Some("Agent login".into()),
                })
            }
        );
        assert_eq!(
            methods[1].kind,
            AcpAuthKind::EnvVar {
                variables: vec!["AGENT_API_KEY".into()],
                link: Some("https://example.com/keys".into()),
            }
        );
        assert_eq!(
            methods[2].kind,
            AcpAuthKind::Terminal {
                args: vec!["--login".into()],
                env: BTreeMap::from([("AGENT_MODE".to_owned(), "login".to_owned())]),
            }
        );
    }

    fn unique_marker() -> u64 {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        600_000 + u64::from(std::process::id() % 997) * 1_000 + NEXT.fetch_add(1, Ordering::Relaxed)
    }

    fn sleeper_is_running(marker: u64) -> bool {
        std::process::Command::new("pgrep")
            .args(["-f", &format!("^/bin/sleep {marker}$")])
            .output()
            .is_ok_and(|output| output.status.success() && !output.stdout.is_empty())
    }

    fn process_is_alive(process_id: u32) -> bool {
        std::process::Command::new("ps")
            .args(["-p", &process_id.to_string(), "-o", "stat="])
            .output()
            .is_ok_and(|output| {
                String::from_utf8_lossy(&output.stdout)
                    .split_whitespace()
                    .next()
                    .is_some_and(|state| !state.starts_with('Z'))
            })
    }

    #[cfg(unix)]
    fn process_group(process_id: u32) -> Option<u32> {
        std::process::Command::new("ps")
            .args(["-p", &process_id.to_string(), "-o", "pgid="])
            .output()
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .and_then(|group| group.trim().parse().ok())
    }

    fn recorded_pid(path: &std::path::Path) -> u32 {
        let mut parsed = None;
        assert!(
            wait_until(|| {
                parsed = std::fs::read_to_string(path)
                    .ok()
                    .and_then(|body| body.trim().parse().ok());
                parsed.is_some()
            }),
            "the fake agent should record its pid"
        );
        parsed.expect("the pid file holds a pid")
    }

    #[test]
    fn shutdown_closes_the_input_stream_and_reaps_the_whole_process_group() {
        let marker = unique_marker();
        let directory = tempfile::tempdir().expect("a temp directory");
        let pid_file = directory.path().join("agent.pid");
        let session = AcpSession::connect(
            fake_agent_launch("serve")
                .env(
                    "BRIDGE_ACP_FAKE_PID_FILE",
                    pid_file.to_string_lossy().into_owned(),
                )
                .env("BRIDGE_ACP_FAKE_GRANDCHILD_SECONDS", marker.to_string()),
        )
        .expect("the fake agent completes the handshake");

        let process_id = session
            .process_id()
            .expect("a spawned agent has a process id");
        let provider_pid = recorded_pid(&pid_file);
        #[cfg(unix)]
        assert_eq!(
            process_group(provider_pid),
            Some(process_id),
            "the provider must be inside the watchdog-led group Bridge owns"
        );
        #[cfg(not(unix))]
        assert_eq!(provider_pid, process_id);
        assert!(
            wait_until(|| sleeper_is_running(marker)),
            "the group mate should be running before shutdown"
        );
        assert_eq!(
            session.prompt("hello").expect("the turn completes"),
            AcpTurnOutcome::EndTurn
        );

        session.shutdown(ShutdownReason::UserStopped);

        assert!(
            !process_is_alive(process_id),
            "the agent must not survive shutdown"
        );
        assert!(
            !sleeper_is_running(marker),
            "no grandchild may survive shutdown"
        );
    }

    #[test]
    fn shutdown_is_idempotent() {
        let session =
            AcpSession::connect(fake_agent_launch("serve")).expect("the handshake completes");
        let process_id = session.process_id().expect("a process id");
        session.shutdown(ShutdownReason::UserStopped);
        session.shutdown(ShutdownReason::Replaced);
        session.shutdown(ShutdownReason::AppShutdown);
        assert!(!process_is_alive(process_id));
        assert!(session.is_closed());
    }

    #[test]
    fn a_failed_initialization_reaps_the_child_and_its_group() {
        let marker = unique_marker();
        let directory = tempfile::tempdir().expect("a temp directory");
        let pid_file = directory.path().join("agent.pid");
        let error = AcpSession::connect(
            fake_agent_launch("silent")
                .env(
                    "BRIDGE_ACP_FAKE_PID_FILE",
                    pid_file.to_string_lossy().into_owned(),
                )
                .env("BRIDGE_ACP_FAKE_GRANDCHILD_SECONDS", marker.to_string())
                .handshake_timeout(Duration::from_millis(500)),
        )
        .expect_err("an agent that says nothing cannot initialize");

        assert_eq!(error.code(), "acp_handshake_timeout");
        let process_id = recorded_pid(&pid_file);
        assert!(
            !process_is_alive(process_id),
            "a failed handshake must not leave the child running"
        );
        assert!(
            !sleeper_is_running(marker),
            "a failed handshake must not leave a grandchild running"
        );
    }

    #[test]
    fn non_protocol_stdout_is_captured_in_the_handshake_failure() {
        let banner = "warning: sourcing /etc/profile";
        let error = AcpSession::connect(
            fake_agent_launch("banner")
                .env("BRIDGE_ACP_FAKE_BANNER", banner)
                .handshake_timeout(Duration::from_millis(500)),
        )
        .expect_err("a banner is not a protocol message");

        match &error {
            AcpError::HandshakeTimeout {
                output: Some(output),
                ..
            } => assert!(output.contains(banner), "{output}"),
            other => panic!("expected the banner in the failure, got {other:?}"),
        }
        assert!(error.to_string().contains(banner));
    }

    #[test]
    fn a_chatty_agent_leaves_a_bounded_stderr_tail_rather_than_a_transcript() {
        let marker = format!("stderr-marker-{}", unique_marker());
        let error = AcpSession::connect(
            fake_agent_launch("noisy_exit")
                .env("BRIDGE_ACP_FAKE_MARKER", marker.clone())
                .env("BRIDGE_ACP_FAKE_STDERR_LINES", "4000")
                .env("BRIDGE_ACP_FAKE_EXIT_CODE", "3")
                .handshake_timeout(Duration::from_secs(20)),
        )
        .expect_err("an agent that exits cannot initialize");

        let output = match &error {
            AcpError::HandshakeFailed {
                output: Some(output),
                ..
            }
            | AcpError::HandshakeTimeout {
                output: Some(output),
                ..
            } => output.clone(),
            other => panic!("expected captured output, got {other:?}"),
        };
        assert!(output.contains(&marker), "the tail keeps the agent's words");
        assert!(
            output.starts_with("[truncated]"),
            "a long stderr is reported as a tail, not a transcript"
        );
        assert!(
            output.len() < STDERR_TAIL_BYTES + 4_096,
            "the failure context stayed bounded at {} bytes",
            output.len()
        );
    }

    #[test]
    fn a_child_that_dies_mid_turn_ends_the_turn_with_its_exit_status_attached() {
        let marker = format!("died-marker-{}", unique_marker());
        let session = AcpSession::connect(
            fake_agent_launch("serve")
                .env("BRIDGE_ACP_FAKE_DIE_ON_PROMPT", "1")
                .env("BRIDGE_ACP_FAKE_MARKER", marker.clone())
                .env("BRIDGE_ACP_FAKE_EXIT_CODE", "9"),
        )
        .expect("the handshake completes before the agent dies");

        let error = session
            .prompt("go")
            .expect_err("a turn cannot finish once the agent is gone");
        assert_eq!(error.code(), "acp_connection_closed");
        assert!(wait_until(|| session.is_closed()));
        assert!(
            wait_until(|| session
                .failure_context()
                .is_some_and(|context| context.contains("exited") && context.contains(&marker))),
            "the failure context should carry the exit status and the stderr tail, got {:?}",
            session.failure_context()
        );
    }
}
