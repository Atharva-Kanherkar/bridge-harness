//! One live Agent Client Protocol session: launch, handshake, turn, cancel,
//! reload, shutdown.
//!
//! **Bridge speaks ACP through the protocol's own crate, not a hand-rolled
//! JSON-RPC layer.** Writing the framing by hand would mean re-deriving a
//! versioned schema, a request/response router, batch handling, and
//! cancellation semantics that are already published, tested, and versioned
//! upstream. What is *not* upstream is what any of it means to Bridge, and that
//! is all this module is: capability gating, the normalized event stream, the
//! permission round trip, and a child whose whole process group Bridge owns.
//!
//! **No async runtime, because `bridge-core` does not have one.** The crate is
//! `Send` throughout and pulls in `futures` rather than tokio, so one
//! connection future driven with [`futures::executor::block_on`] on a dedicated
//! thread is the entire executor — the same thread-per-adapter shape
//! `codex_adapter` and `opencode_adapter` already use. The thread is created
//! with an explicit stack size: an unoptimized build needs roughly half a
//! mebibyte of stack for the dispatch chain of a single inbound message, which
//! is more than the fixed stack a platform worker thread would give it, so a
//! debug build would crash on the agent's first message.
//!
//! **The child belongs to Bridge even though the crate can supervise one.** The
//! crate's own `AcpAgent` transport terminates its process group when the
//! connection future drops, which is the right default and the wrong fit here:
//! Bridge needs a shutdown it can call, that closes the input stream first,
//! that allows a grace period, that is idempotent, and whose process id a
//! caller can see. So the spawn comes from the crate — it already makes the
//! child a group leader so a wrapper launcher cannot orphan the real agent —
//! and the teardown comes from [`crate::adapters::terminate_process_group`],
//! the same primitive every other adapter here is reaped by.
//!
//! **Bridge reads the agent's stdout, the crate parses it.** Two lines of
//! defence the crate cannot provide from inside: incoming lines are bounded
//! before they are allocated, and a line that is not shaped like a JSON message
//! is dropped into a bounded noise tail rather than handed to the parser. The
//! second one matters more than it looks — the transport answers a malformed
//! line with a parse error, so an agent whose launcher prints a shell banner
//! would otherwise get one error response per banner line, forever.
//!
//! **An advertised capability is recorded, never assumed.** `session/load` and
//! `session/resume` are gated on what the agent said at initialization, and
//! asking for one it did not advertise fails here rather than on the wire. The
//! session sub-capabilities are presence-signalled empty objects, so support is
//! decided by presence and a capability object that fails to parse degrades to
//! absent instead of failing the handshake — which is the crate's own
//! `DefaultOnError` behaviour, relied on rather than re-implemented.

use crate::{
    acp_events::{
        approval_settled_event, permission_request_event, runtime_failed_event,
        session_update_event, turn_completed_event, turn_cut_short_event, turn_usage_event,
        unknown_frame_event, AcpReplayLedger, AcpThoughtRun, AcpTurnOutcome,
    },
    acp_tools::AcpToolLedger,
    adapters::{supervised_acp_parts, terminate_process_group, ShutdownReason},
    agent::NormalizedEvent,
};
use agent_client_protocol::{
    is_incoming_transport_closed,
    schema::{
        v1::{
            AuthCapabilities, CancelNotification, ClientCapabilities, ContentBlock, ImageContent,
            Implementation, InitializeRequest, InitializeResponse,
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
    channel::{mpsc as futures_mpsc, oneshot},
    future::{select, Either, FutureExt, Shared as SharedFuture},
    io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    StreamExt,
};
use std::{
    collections::{BTreeMap, VecDeque},
    path::PathBuf,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex, OnceLock, PoisonError,
    },
    task::Poll,
    thread,
    time::Duration,
};
use uuid::Uuid;

/// Zed measured roughly half a mebibyte of stack per inbound message in an
/// unoptimized build, which overflows the fixed stacks the platform gives its
/// own worker threads. Bridge drives the connection on a thread it sizes
/// itself, so the number is stated here rather than inherited.
const CONNECTION_STACK_BYTES: usize = 8 * 1024 * 1024;

/// How long an agent may take to answer `initialize` before Bridge gives up on
/// it. Generous, because a first launch may be paying for a package manager
/// fetching the agent, and bounded, because an executable that accepts the
/// connection and then says nothing must not hang a session start.
pub const DEFAULT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);

/// After a failed handshake, wait this long for the child to exit before
/// reporting. A crash on startup reports as an exit status with its stderr
/// rather than as an opaque transport error, which is the difference between a
/// legible failure and a confusing one.
const EXIT_OBSERVATION_GRACE: Duration = Duration::from_millis(250);

/// A single incoming line larger than this is refused rather than buffered. The
/// crate's transport reads a whole line before parsing it, so without a bound
/// here an agent that never emits a newline would grow the desktop process
/// without limit.
const MAX_INCOMING_LINE_BYTES: usize = 32 * 1024 * 1024;

/// Bounded rolling tails. stderr gets the larger budget because it is the only
/// thing a crashed agent leaves behind; the noise tail only has to show enough
/// non-protocol output to recognize what the executable actually was.
const STDERR_TAIL_BYTES: usize = 64 * 1024;
const NOISE_TAIL_BYTES: usize = 4 * 1024;

/// How much of the stderr tail a failure shown to a person carries.
const STDERR_REPORTED_BYTES: usize = 4 * 1024;

/// The most of an agent's error `data` that is appended to its message.
const ERROR_DETAIL_CHARS: usize = 1_000;

/// How long an agent gets to end its turn after a session is asked to shut
/// down. The cancel is sent at once; this only bounds the wait for its answer
/// before the process group is killed.
const SHUTDOWN_CANCEL_GRACE: Duration = Duration::from_secs(1);

/// How long an agent may ignore `session/cancel` before Bridge closes it. ACP
/// allows one prompt at a time, so a turn that never ends holds back every
/// message after it.
const CANCEL_DEADLINE: Duration = Duration::from_secs(10);

/// How long a dead agent's exit status is waited for, so the failure it is
/// reported with can name it.
const EXIT_STATUS_WAIT: Duration = Duration::from_millis(250);

/// Events buffered for a caller that has not drained yet. Overflow evicts
/// streaming deltas first — their terminal event carries the full content — and
/// counts every eviction, because a silently shortened stream is worse than a
/// reported one.
const EVENT_QUEUE_CAPACITY: usize = 4_096;

/// The event kinds that may be evicted under pressure.
const TRANSIENT_EVENT_KINDS: [&str; 3] = ["message.delta", "reasoning.delta", "tool.progress"];

/// The most assistant text one assembled message may carry. Bounded like every
/// other sink here, and for a sharper reason: the assembled event is not
/// evictable, is written whole into a forest payload, and is fanned out to every
/// subscriber, so an agent that dumps a large file as message chunks would
/// otherwise hold all of it in the accumulator while the queue evicts the very
/// deltas it was built from.
const TURN_MESSAGE_BYTES: usize = 1024 * 1024;

/// What an assembled message ends with when the agent said more than the cap.
const TURN_MESSAGE_TRUNCATED: &str = "\n[truncated]";

/// How long a caller waits for the connection thread to finish its own teardown
/// before reaping the process group out from under it. Bounded rather than an
/// open-ended join, so a wedged transport cannot hold a shutdown open.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);

/// The same wait on the failed-handshake path, where there is nothing left to
/// drain and the child is already being killed.
const REAP_TIMEOUT: Duration = Duration::from_secs(5);

/// What a caller asks for when starting an ACP agent. Data only: nothing here
/// is a shell command, and the executable is resolved by the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpLaunch {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// The working directory of the *session*, sent in `session/new`. ACP has
    /// no way to set the child's own working directory, which is why this is
    /// not a spawn parameter.
    pub cwd: PathBuf,
    /// Reported to the agent at initialization so its logs name the client.
    pub client_name: String,
    /// Durable ownership category written before the child can outlive Bridge.
    pub ledger_kind: &'static str,
    pub handshake_timeout: Duration,
    /// MCP servers the agent attaches for this session, sent in
    /// `session/new`: Bridge's own tools for an interactive chat. Their
    /// environment travels over the protocol pipe, never in an argv.
    pub mcp_servers: Vec<McpServer>,
}

impl AcpLaunch {
    pub fn new(executable: impl Into<PathBuf>, cwd: impl Into<PathBuf>) -> Self {
        let cwd = cwd.into();
        Self {
            executable: executable.into(),
            args: Vec::new(),
            // Shared per-repository build caches, so an ACP harness building in
            // a worktree does not fill it. Set before any explicit `env` call,
            // which therefore still wins.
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

    /// The same launch inside Bridge's read-only `sandbox`: the agent starts
    /// under the sandbox's wrapper ([`crate::worker_sandbox::acp_parts`]),
    /// keeps its own home so its sign-in still reads, and gets the sandbox's
    /// output directory for temporary files. The shared build caches go: they
    /// live in Bridge's data directory, which the sandbox cannot write.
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

/// One authentication method an agent offered at initialization.
///
/// Recorded so a caller can tell "not signed in" from "cannot sign in here"
/// without a second round trip, and so a client can offer the flow the agent
/// actually declared: the agent's own `authenticate`, a key in its environment,
/// or a login command run in a terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpAuthMethod {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub kind: AcpAuthKind,
}

/// How a method is carried out, as the agent declared it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcpAuthKind {
    /// The agent runs the flow itself when asked through `authenticate`,
    /// typically by opening a browser. Some agents also name a terminal
    /// command for the same method in `_meta["terminal-auth"]`; that command
    /// is carried so a client can run it instead.
    Agent { terminal: Option<AcpTerminalCommand> },
    /// The agent reads a credential from these environment variables.
    EnvVar {
        variables: Vec<String>,
        link: Option<String>,
    },
    /// The agent's own executable, started with these arguments in a terminal,
    /// runs an interactive login.
    Terminal {
        args: Vec<String>,
        env: BTreeMap<String, String>,
    },
}

/// A login command an agent asked a client to run in a terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpTerminalCommand {
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub label: Option<String>,
}

impl AcpTerminalCommand {
    /// The legacy `_meta["terminal-auth"]` shape several agents publish:
    /// `{ "command": "...", "args": [...], "env": {...}, "label": "..." }`.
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

/// What the agent said it can do.
///
/// Every field is evidence from the handshake. Bridge never widens it, and the
/// two reload paths are gated on it before a request is built.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AcpCapabilities {
    pub protocol_version: u16,
    /// `session/load`, still carried by the top-level flag rather than the
    /// session sub-capabilities, exactly as the protocol spells it.
    pub load_session: bool,
    /// The presence-signalled session sub-capabilities. An absent object and a
    /// malformed one both mean "not advertised".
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

/// The mode and configuration state a session was opened with.
///
/// Held as the protocol crate's own types rather than a Bridge shape. Models,
/// modes and thought levels are advertised through one generic selector
/// mechanism whose meaning is entirely the agent's: the identifier namespaces
/// differ per agent, several selectors can share a category, and a client that
/// normalizes them into its own vocabulary loses the one thing it must send
/// back unchanged. So this module records what arrived and leaves reading it to
/// the harness that knows the agent.
///
/// Both fields degrade to empty rather than failing the handshake — the crate
/// deserializes them with `DefaultOnError`, so an agent whose selector shape
/// this build cannot parse still opens a session.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AcpSessionState {
    pub modes: Option<SessionModeState>,
    pub config_options: Vec<SessionConfigOption>,
}

/// Why an ACP session could not do what was asked. One code per condition, so a
/// caller can act on them without matching on prose — the same shape
/// [`crate::agent_integration::IntegrationError`] already uses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcpError {
    /// The executable could not be started at all.
    Launch { reason: String },
    /// The agent accepted the connection and then failed to complete the
    /// handshake in time. Carries whatever non-protocol output it did produce.
    HandshakeTimeout { millis: u64, output: Option<String> },
    /// The handshake reached the agent and came back wrong, or the child died
    /// during it.
    HandshakeFailed {
        reason: String,
        output: Option<String>,
    },
    /// The agent answered with a protocol version Bridge did not ask for.
    ProtocolVersion { requested: u16, offered: u16 },
    /// The agent is installed and talking, and refused to open a session until
    /// someone signs in. Separated from [`Self::HandshakeFailed`] because the
    /// remedy is entirely different and the protocol reserves a code for it:
    /// reported as a crash, a signed-out agent sends a user to look for a bug
    /// that is not there.
    AuthenticationRequired { reason: String },
    /// A method whose capability the agent never advertised. Refused here
    /// rather than sent and rejected: an advertisement is the whole contract,
    /// and speculatively calling past it is how a client learns to guess.
    Unsupported {
        capability: &'static str,
        method: &'static str,
    },
    /// The agent refused to reload a provider session it does not know.
    UnknownProviderSession {
        provider_session_id: String,
        reason: String,
    },
    /// An approval Bridge is not holding a responder for. Answering twice, or
    /// answering one a cancel already settled.
    UnknownApproval { request_id: u64 },
    /// An option id the agent did not offer. Bridge echoes back one of the ids
    /// it was given and never invents one.
    UnknownApprovalOption { request_id: u64, option_id: String },
    /// The connection is gone. Carries the bounded failure context.
    Closed { reason: String },
    /// The agent answered a request with a JSON-RPC error.
    Agent { code: i32, message: String },
    /// The agent kept its turn open after being asked to stop, so the
    /// connection was closed: no later prompt could have been served.
    CancelIgnored,
    /// The transport failed. Carries a bounded reason, never a transcript.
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
            Self::CancelIgnored => "acp_cancel_ignored",
            Self::Transport { .. } => "acp_transport_failed",
        }
    }
}

/// An agent's JSON-RPC error with the detail its `data` carries. Agents often
/// answer "Internal error" and put the cause, a rate limit or a refused model,
/// only there.
fn error_text(error: &agent_client_protocol::Error) -> String {
    let detail = error.data.as_ref().and_then(|data| {
        data.as_str().or_else(|| {
            ["details", "detail", "message", "error"]
                .iter()
                .find_map(|key| data.get(key).and_then(serde_json::Value::as_str))
        })
    });
    match detail.map(str::trim) {
        Some(detail) if !detail.is_empty() && !error.message.contains(detail) => {
            let detail: String = detail.chars().take(ERROR_DETAIL_CHARS).collect();
            format!("{}: {detail}", error.message)
        }
        _ => error.message.clone(),
    }
}

/// The error an agent answered a request with, told apart by the one code the
/// protocol reserves for "sign in first".
fn agent_error(error: &agent_client_protocol::Error) -> AcpError {
    let message = error_text(error);
    if i32::from(error.code) == i32::from(ErrorCode::AuthRequired) {
        AcpError::AuthenticationRequired { reason: message }
    } else {
        AcpError::Agent {
            code: error.code.into(),
            message,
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
            Self::CancelIgnored => write!(
                formatter,
                "the agent did not stop when asked, so Bridge closed it. Send a message to start it again"
            ),
            Self::Transport { reason } => write!(formatter, "the ACP transport failed: {reason}"),
        }
    }
}

impl std::error::Error for AcpError {}

/// What a reload contributed, after reconciling against the session forest.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AcpReplay {
    /// Events the forest does not already hold, in replay order.
    pub events: Vec<NormalizedEvent>,
    /// Events the forest already had, counted rather than returned.
    pub suppressed: usize,
}

/// Which reload the caller asked for. Two methods, two capabilities, and no
/// substituting one for the other: a reload replays history, a resume does not.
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

/// Work the connection thread must do, because it needs the connection's own
/// task to await a response on.
///
/// Cancelling and answering a permission are deliberately *not* here: both must
/// land while a prompt is in flight, and a command queue behind a blocked
/// prompt would deliver them after the turn they were meant to interrupt.
enum AcpCommand {
    Prompt {
        /// Bridge's id for the turn, when the caller announced one.
        turn_id: Option<String>,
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

/// A permission the agent is blocked on, and the option ids it offered.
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

    fn extend(&mut self, events: impl IntoIterator<Item = NormalizedEvent>) {
        for event in events {
            self.push(event);
        }
    }

    fn drain(&mut self) -> Vec<NormalizedEvent> {
        self.events.drain(..).collect()
    }
}

/// A rolling byte tail with a truncation marker, for output that is evidence
/// rather than content.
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

/// Everything the connection thread and the caller both touch.
#[derive(Default)]
struct Shared {
    events: Mutex<EventQueue>,
    /// `Some` while a reload is in flight, so replayed updates are collected
    /// for reconciliation instead of being published as live output.
    replay: Mutex<Option<Vec<NormalizedEvent>>>,
    approvals: Mutex<BTreeMap<u64, ParkedApproval>>,
    next_approval_id: AtomicU64,
    stderr: Mutex<BoundedTail>,
    /// Output the agent wrote to stdout that is not shaped like a protocol
    /// message. Kept because it is usually the reason the handshake failed.
    noise: Mutex<BoundedTail>,
    exit: Mutex<Option<String>>,
    /// Set the moment a caller asks for shutdown, so the connection ending is
    /// reported as a stop rather than as the agent falling over.
    stopping: Mutex<Option<ShutdownReason>>,
    /// Assistant text accumulated from the live deltas of the turn in flight.
    ///
    /// ACP streams a reply only as `agent_message_chunk` updates and then ends
    /// the prompt request; there is no terminal message on the wire. The forest
    /// stores deltas as transient, so without an assembled `message.completed`
    /// at turn end the reply would stream once and never persist.
    turn_message: Mutex<TurnMessage>,
    /// The thought being streamed, if one is. ACP never says a thought is
    /// finished, so the run is closed here — see [`AcpThoughtRun`].
    turn_thought: Mutex<AcpThoughtRun>,
    /// The tool calls in flight, with every field their updates have shown.
    tools: Mutex<AcpToolLedger>,
    /// The session this connection opened. Updates naming another one are not
    /// this chat's.
    session_id: OnceLock<String>,
    /// The latest turn a caller announced. A turn that ends after a newer one
    /// was announced must not end the newer one.
    announced_turn: Mutex<Option<String>>,
    closed: AtomicBool,
}

#[derive(Default)]
struct TurnMessage {
    text: String,
    /// The agent's wire `messageId`, used to detect ACP message boundaries and
    /// preserved verbatim on `session/load` replay so [`AcpReplayLedger`]
    /// fingerprints stay deterministic across reloads.
    provider_id: Option<String>,
    /// Bridge's unique identity for one live assembled message, shared by its
    /// streamed `message.delta` frames and closing `message.completed`.
    /// Always minted per live message so providers that share a `messageId`
    /// between thoughts and prose, or restart per-process counters (`step-1`,
    /// `step-5`) after a crash/restart, never collide in the transcript or the
    /// delegation ledger.
    live_id: Option<String>,
    truncated: bool,
}

impl TurnMessage {
    /// Append one delta, stopping at the cap rather than growing past it. The
    /// cut lands on a character boundary, because the text is persisted and
    /// replayed to a model rather than only shown.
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

    /// Whether a delta belongs to the message being assembled. ACP states that a
    /// change of `messageId` starts a new message, so a chunk carrying a
    /// different one ends this one instead of being concatenated onto it.
    ///
    /// Agent-provided ids are the only ones that participate: a live identity
    /// stamped onto chunks must not look like a `messageId` change, or the next
    /// chunk would close the message it belongs to.
    fn continues(&self, provider_id: Option<&str>) -> bool {
        self.text.is_empty() || self.provider_id.as_deref() == provider_id
    }

    /// Identity the live stream and the assembled completion share. Always
    /// minted per live message so deltas and their assembled completion share
    /// one globally unique id without inheriting per-process wire counters.
    fn live_identity(&mut self) -> String {
        if let Some(id) = &self.live_id {
            return id.clone();
        }
        let id = format!("acp-message-{}", Uuid::new_v4());
        self.live_id = Some(id.clone());
        id
    }

    /// The assembled live event, or `None` when nothing streamed. Taking it
    /// resets the accumulator for whatever comes next.
    fn take_live(&mut self, status: &str) -> Option<NormalizedEvent> {
        let taken = std::mem::take(self);
        let item_id = Some(
            taken
                .live_id
                .unwrap_or_else(|| format!("acp-message-{}", Uuid::new_v4())),
        );
        Self::finish(taken.text, taken.truncated, item_id, status)
    }

    /// The assembled replay event, keeping the agent's wire `messageId`
    /// verbatim so `session/load` reconciliation fingerprints stay stable.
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
    /// Route one event: into the replay buffer while a reload is in flight,
    /// into the live queue otherwise. The buffer is armed before the reload
    /// request is published, so no replayed update can miss it.
    fn publish_event(&self, mut event: NormalizedEvent) {
        let mut replay = self.replay.lock().expect("acp replay buffer poisoned");
        if let Some(buffer) = replay.as_mut() {
            buffer.push(event);
            return;
        }
        drop(replay);
        self.tools
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .absorb(&mut event);
        let ended_message = self.accumulate(&mut event);
        // Prose first, then the thought: a delta of either kind closes an open
        // thought run, so a thought still open when this event arrives started
        // after whatever prose is being assembled.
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

    /// Fold an assistant delta into the message being assembled, returning the
    /// message this event ended, if any.
    ///
    /// Two things end a message. A chunk carrying a different `messageId` is a
    /// new message by ACP's own rule, so the previous one is emitted rather than
    /// concatenated onto — otherwise two replies persist as one, running
    /// together at the seam with the second id lost. And a tool call is the
    /// agent breaking off to act, so the prose before it is emitted before the
    /// call rather than after the whole turn, which is the order every surface
    /// renders. A thought ends it for the same reason: prose on either side of
    /// one is two messages, even from an agent that names neither.
    fn accumulate(&self, event: &mut NormalizedEvent) -> Option<NormalizedEvent> {
        let delta = event.kind == "message.delta" && event.role.as_deref() == Some("assistant");
        if !delta && !matches!(event.kind.as_str(), "tool.started" | "reasoning.delta") {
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
        let opening = message.text.chars().all(|character| matches!(character, '\n' | '\r'));
        if let Some(text) = event.text.as_deref() {
            message.push(text);
        }
        // Antigravity opens every message with blank lines, which drew an
        // empty bubble before the first word. Only the live frame drops them:
        // the assembled message keeps the agent's text as sent, so a reload's
        // replay fingerprints still match what the forest holds.
        if opening {
            if let Some(text) = event.text.as_mut() {
                let trimmed = text.trim_start_matches(['\n', '\r']);
                if trimmed.len() != text.len() {
                    *text = trimmed.to_owned();
                }
            }
        }
        ended
    }

    /// Arm the accumulator for a turn about to start.
    ///
    /// Deltas can arrive with no prompt outstanding — this module accepts the
    /// updates an agent flushes after a cancel — so the accumulator is cleared
    /// at the start of a turn rather than only drained at the end of one.
    /// Without the barrier the tail of a cancelled turn opens the next turn's
    /// persisted message and latches its id.
    fn begin_turn(&self) {
        *self.turn_message.lock().expect("acp turn message poisoned") = TurnMessage::default();
        self.turn_thought
            .lock()
            .expect("acp turn thought poisoned")
            .reset();
        self.tools.lock().unwrap_or_else(PoisonError::into_inner).reset();
    }

    /// Whether a newer turn was announced while `turn_id` was still ending.
    fn superseded(&self, turn_id: Option<&str>) -> bool {
        let announced = self.announced_turn.lock().unwrap_or_else(PoisonError::into_inner);
        matches!((turn_id, announced.as_deref()), (Some(own), Some(latest)) if own != latest)
    }

    /// The assembled assistant message of the turn that just ended, if any text
    /// streamed. Taking it resets the accumulator.
    ///
    /// The status is the turn's own ending rather than a fixed "completed": a
    /// reply the user interrupted, one the agent refused, and one that ran out
    /// of tokens are each persisted for what they are, because context
    /// projection replays this text to the model as history and delegation
    /// parsing runs over it.
    fn take_turn_message(&self, status: &str) -> Option<NormalizedEvent> {
        self.turn_message
            .lock()
            .expect("acp turn message poisoned")
            .take_live(status)
    }

    /// The thought the turn ended mid-way through, if one was open. ACP has no
    /// terminal reasoning frame, so a turn that ends while the agent is still
    /// thinking would otherwise leave a card shimmering with nothing to settle
    /// it and nothing durable behind it.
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
            .snapshot()
            .map(|text| reported_tail(&text));
        let noise = self
            .noise
            .lock()
            .expect("acp noise tail poisoned")
            .snapshot();
        let parts: Vec<String> = [exit, stderr, noise].into_iter().flatten().collect();
        (!parts.is_empty()).then(|| parts.join("; "))
    }
}

/// The end of a stderr tail, cut on a character boundary.
fn reported_tail(text: &str) -> String {
    if text.len() <= STDERR_REPORTED_BYTES {
        return text.to_owned();
    }
    let mut start = text.len() - STDERR_REPORTED_BYTES;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("[truncated] {}", text[start..].trim_start())
}

/// Resolves once a caller asks for the session to end.
type Halt = SharedFuture<oneshot::Receiver<()>>;

/// The two ways a caller interrupts a turn in flight. Neither can travel the
/// command queue, which is behind the turn it is meant to interrupt.
struct Interrupts {
    halt: Halt,
    cancels: futures_mpsc::UnboundedReceiver<()>,
}

/// A running ACP agent.
///
/// Cheap to hold and safe to share: everything the caller can ask for either
/// reads shared state or posts to the connection thread, and the child is
/// reaped exactly once however the handle goes away.
pub struct AcpSession {
    process_id: Option<u32>,
    provider_session_id: String,
    capabilities: AcpCapabilities,
    session_state: AcpSessionState,
    shared: Arc<Shared>,
    connection: ConnectionTo<Agent>,
    commands: futures_mpsc::UnboundedSender<AcpCommand>,
    halt: Mutex<Option<oneshot::Sender<()>>>,
    cancels: futures_mpsc::UnboundedSender<()>,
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
    /// Launch an agent and negotiate only ACP `initialize`.
    ///
    /// This is deliberately separate from [`Self::connect`]: provider
    /// discovery needs executable identity and advertised capabilities, while
    /// `session/new` is an interactive side effect that may authenticate and
    /// start every provider-configured MCP server. The temporary process is
    /// still covered by the watchdog and durable ledger, then reaped before
    /// this method returns.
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

    /// Launch an agent, negotiate `initialize`, and ask it to run one of the
    /// authentication methods it advertised.
    ///
    /// The agent carries out the flow itself (typically by opening a browser),
    /// so `timeout` bounds the whole sign-in rather than the handshake. A method
    /// id the agent did not advertise is refused before it is sent. The process
    /// is reaped before this returns, exactly as for [`Self::probe`].
    pub fn authenticate(
        launch: AcpLaunch,
        method_id: &str,
        timeout: Duration,
    ) -> Result<AcpCapabilities, AcpError> {
        Self::spawn_probe(launch, Some((method_id.to_owned(), timeout)))
    }

    /// Launch an agent, negotiate protocol version 1, and open a session.
    ///
    /// Blocks until the agent has answered `initialize` and `session/new`, or
    /// until the handshake timeout expires. Either way the child is accounted
    /// for: a failed handshake reaps the process group before returning.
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

    /// The transport-generic body of [`Self::probe`]. Keeping this beside
    /// [`Self::start`] makes the side-effect boundary testable without a real
    /// provider executable.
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
        // The probe owns no live session. Once its one response has been
        // observed, reap its complete group even if the provider ignores EOF.
        if let Some(process_id) = process_id {
            terminate_process_group(process_id);
        }
        if finished_rx.recv_timeout(REAP_TIMEOUT).is_ok() {
            let _ = thread.join();
        }
        result
    }

    /// The body of [`Self::connect`], over any transport the protocol crate can
    /// connect through.
    ///
    /// Split out because everything above the pipes — the handshake, the
    /// capability capture, the command loop, the teardown order — is the same
    /// whether the agent is a child process or the far end of an in-process
    /// channel, and only one of those can be driven deterministically.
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
        let (halt_tx, halt_rx) = oneshot::channel();
        let (cancels_tx, cancels_rx) = futures_mpsc::unbounded();
        let interrupts = Interrupts {
            halt: halt_rx.shared(),
            cancels: cancels_rx,
        };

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
                        interrupts,
                        stderr,
                        supervision.as_mut(),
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
                halt: Mutex::new(Some(halt_tx)),
                cancels: cancels_tx,
                finished: Mutex::new(Some(finished_rx)),
                thread: Mutex::new(Some(thread)),
                shutdown: AtomicBool::new(false),
            }),
            Err(error) => {
                drop(commands_tx);
                if let Some(process_id) = process_id {
                    terminate_process_group(process_id);
                }
                // Join only a thread that said it finished. The wait is
                // bounded precisely because the transport may be wedged, and
                // joining one that never answered would block a failed
                // handshake forever on exactly the condition the timeout
                // exists to survive — the same reason `shutdown` leaves a
                // wedged connection thread detached.
                if finished_rx.recv_timeout(REAP_TIMEOUT).is_ok() {
                    drop(thread.join());
                }
                Err(error)
            }
        }
    }

    /// The child's process id, or `None` for a session driven over an
    /// in-process transport rather than a spawned agent.
    pub const fn process_id(&self) -> Option<u32> {
        self.process_id
    }

    pub fn provider_session_id(&self) -> &str {
        &self.provider_session_id
    }

    pub const fn capabilities(&self) -> &AcpCapabilities {
        &self.capabilities
    }

    /// What the agent said the session itself starts out offering.
    ///
    /// Separate from [`Self::capabilities`] because it comes from a different
    /// answer: capabilities are what the *agent* can do, session state is what
    /// *this session* was opened with. Recorded verbatim rather than
    /// interpreted — an agent's model and mode identifiers are its own
    /// namespace, and a caller that reconstructs one instead of echoing it
    /// back is inventing a value the agent never offered.
    pub const fn session_state(&self) -> &AcpSessionState {
        &self.session_state
    }

    /// Whether the connection has ended. Exposed so a caller can decide to
    /// relaunch; this module has no reconnection policy of its own.
    pub fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::Acquire)
    }

    /// Everything the agent has emitted since the last drain.
    pub fn drain(&self) -> Vec<NormalizedEvent> {
        self.shared
            .events
            .lock()
            .expect("acp event queue poisoned")
            .drain()
    }

    /// Events evicted under queue pressure, so a caller that fell behind can
    /// say so rather than showing a stream with holes in it.
    pub fn evicted_events(&self) -> u64 {
        self.shared
            .events
            .lock()
            .expect("acp event queue poisoned")
            .evicted
    }

    /// What the queue holds and what it has dropped, in the shape the adapter
    /// registry's health surface already reads from every other harness.
    ///
    /// The byte fields stay zero because this queue bounds by item count
    /// rather than bytes — reporting a fabricated size would be worse than
    /// reporting none, and the number that matters here is the eviction count.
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

    /// Why the runtime is in trouble: the exit status when it has one, its
    /// bounded stderr tail, and any non-protocol output it wrote to stdout.
    pub fn failure_context(&self) -> Option<String> {
        self.shared.failure_context()
    }

    /// Send one user turn and wait for the agent to finish it.
    ///
    /// Returns the stop reason. A cancelled turn returns
    /// [`AcpTurnOutcome::Cancelled`] rather than an error: it is the answer the
    /// protocol requires to a cancel Bridge itself sent.
    pub fn prompt(&self, text: &str) -> Result<AcpTurnOutcome, AcpError> {
        self.prompt_with_images(text, &[])
    }

    pub fn prompt_with_images(&self, text: &str, images: &[bridge_protocol::messages::TurnImage]) -> Result<AcpTurnOutcome, AcpError> {
        self.prompt_blocks(&[text.to_owned()], images)
    }

    /// One prompt of several text blocks, in order, then any images. See
    /// [`crate::adapters::folded_prompt`] for why a turn has more than one.
    pub fn prompt_blocks(&self, texts: &[String], images: &[bridge_protocol::messages::TurnImage]) -> Result<AcpTurnOutcome, AcpError> {
        self.prompt_turn(None, texts, images)
    }

    /// Record the turn about to be prompted, before the caller shows it as
    /// started. See [`Shared::superseded`].
    pub fn announce_turn(&self, turn_id: &str) {
        *self
            .shared
            .announced_turn
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(turn_id.to_owned());
    }

    /// [`Self::prompt_blocks`] for a turn the caller announced.
    pub fn prompt_turn(&self, turn_id: Option<&str>, texts: &[String], images: &[bridge_protocol::messages::TurnImage]) -> Result<AcpTurnOutcome, AcpError> {
        if !images.is_empty() && !self.capabilities().prompt_images {
            return Err(AcpError::Unsupported { capability: "promptCapabilities.image", method: "session/prompt" });
        }
        let content = image_prompt(texts, images);
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.commands
            .unbounded_send(AcpCommand::Prompt {
                turn_id: turn_id.map(str::to_owned),
                content,
                reply: reply_tx,
            })
            .map_err(|_| self.closed_error())?;
        reply_rx.recv().map_err(|_| self.closed_error())?
    }

    /// Ask the agent to abandon the turn in flight.
    ///
    /// Sends the protocol's cancel notification and answers every outstanding
    /// permission with a cancelled outcome — an agent blocked on one would
    /// never see the cancel otherwise. The process is left alone unless the
    /// agent ignores the cancel past [`CANCEL_DEADLINE`]: cancelling a turn is
    /// not ending a session.
    pub fn cancel(&self) -> Result<(), AcpError> {
        let outcome = self
            .connection
            .send_notification(CancelNotification::new(SessionId::from(
                self.provider_session_id.clone(),
            )))
            .map_err(|error| AcpError::Transport {
                reason: error.message,
            });
        drop(self.cancels.unbounded_send(()));
        self.cancel_outstanding_approvals();
        outcome
    }

    /// The reply and thought the agent had not finished, taken out of the
    /// session. For a caller about to stop it: once the reader is gone,
    /// nothing the session publishes is stored, and the deltas never are.
    pub fn take_unfinished(&self) -> Vec<NormalizedEvent> {
        let mut unfinished: Vec<NormalizedEvent> = self
            .drain()
            .into_iter()
            .filter(|event| matches!(event.kind.as_str(), "message.completed" | "reasoning.completed"))
            .collect();
        let status = AcpTurnOutcome::Cancelled.as_str();
        unfinished.extend(self.shared.take_turn_message(status));
        unfinished.extend(self.shared.take_turn_thought());
        unfinished
    }

    /// Report a turn that failed, in order with everything the agent sent
    /// before it. A closed connection reports itself when it is torn down, and
    /// a turn a newer one replaced has nobody left to tell.
    pub fn publish_turn_failure(&self, turn_id: &str, error: &AcpError) {
        if matches!(error, AcpError::Closed { .. } | AcpError::CancelIgnored) || self.shared.superseded(Some(turn_id)) {
            return;
        }
        self.shared
            .events
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(runtime_failed_event(error.code(), &error.to_string()));
    }

    /// Answer a permission with one of the option ids the agent offered.
    ///
    /// The id is echoed back verbatim. An id the agent did not offer is refused
    /// here rather than sent, because a client that can invent an option id can
    /// invent a decision.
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

    /// Set one of the session configuration options the agent advertised.
    ///
    /// The option id and the value are the agent's own: a selector's values
    /// live in a namespace this crate has no model of, so both are passed
    /// through untouched. A caller that has not read the option off
    /// [`Self::session_state`] has nothing legitimate to send here.
    ///
    /// Returns the full option set the agent answered with. One selector can
    /// reshape another (a model that offers fewer thinking levels), and this
    /// reply is the only place the protocol says so.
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

    /// Reload a prior provider session, replaying its history.
    ///
    /// Only called when the agent advertised `loadSession`. The replay arrives
    /// as notifications *before* this call returns, so the events it produces
    /// are collected by routing that was installed before the request went out.
    /// They are then reconciled against what the session forest already holds:
    /// history has one owner, and a reload is a re-read of it rather than a
    /// second source of truth.
    pub fn load(
        &self,
        provider_session_id: &str,
        ledger: &mut AcpReplayLedger,
    ) -> Result<AcpReplay, AcpError> {
        self.reload(ReloadMode::Load, provider_session_id, ledger)
    }

    /// Reconnect to a prior provider session without replaying its history.
    ///
    /// A separate capability from [`Self::load`] and never a substitute for it.
    pub fn resume(
        &self,
        provider_session_id: &str,
        ledger: &mut AcpReplayLedger,
    ) -> Result<AcpReplay, AcpError> {
        self.reload(ReloadMode::Resume, provider_session_id, ledger)
    }

    /// Cancel the turn in flight, close the input stream, allow a grace period,
    /// and terminate the whole process group.
    ///
    /// Idempotent, and the only path that reaps the child — [`Drop`] calls it
    /// too, so a handle that goes out of scope cannot leave an agent running.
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
        if let Some(halt) = self.halt.lock().unwrap_or_else(PoisonError::into_inner).take() {
            drop(halt.send(()));
        }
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
            // The connection thread did not finish its own teardown in time.
            // Reap the group directly so no agent survives, and leave the
            // thread detached rather than joining it: a wedged transport must
            // not be able to hold a shutdown open forever.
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

/// The child a launched session owns beyond its protocol connection: a process
/// group that has to be reaped exactly once, and the stderr that explains why
/// it died.
///
/// Absent for a session driven over an in-process transport, where signalling a
/// process id would mean signalling one that is not ours.
struct SupervisedChild {
    process_id: u32,
    child: Box<async_process::Child>,
    stderr: Pin<Box<dyn AsyncRead + Send>>,
    _ledger: crate::process_ledger::LaunchGuard,
}

impl SupervisedChild {
    /// Hand the stderr stream to the connection future, which is the only place
    /// that can drain it concurrently with the protocol.
    fn take_stderr(&mut self) -> Pin<Box<dyn AsyncRead + Send>> {
        std::mem::replace(&mut self.stderr, Box::pin(futures::io::empty()))
    }

    /// Terminate the process group and record the exit status.
    ///
    /// Reached only after the connection future has returned, which is what
    /// drops the outgoing sink and closes the agent's stdin. The signal
    /// sequence that follows is Bridge's usual one: SIGTERM, a grace period,
    /// then SIGKILL to the whole group so a wrapper launcher's real agent goes
    /// with it.
    fn reap(&mut self, shared: Option<&Arc<Shared>>) {
        terminate_process_group(self.process_id);
        if let Some(shared) = shared {
            self.record_exit(shared);
        }
    }

    /// Whether the child has exited, keeping its status for the failure text.
    fn record_exit(&mut self, shared: &Shared) -> bool {
        let Ok(Some(status)) = self.child.try_status() else {
            return false;
        };
        let mut exit = shared.exit.lock().expect("acp exit slot poisoned");
        if exit.is_none() {
            *exit = Some(format!("the agent exited with {status}"));
        }
        true
    }

    /// Give a child whose connection just ended a moment to become a status.
    async fn observe_exit(&mut self, shared: &Shared) {
        const STEP: Duration = Duration::from_millis(10);
        let mut waited = Duration::ZERO;
        while !self.record_exit(shared) && waited < EXIT_STATUS_WAIT {
            async_io::Timer::after(STEP).await;
            waited += STEP;
        }
    }
}

impl Drop for SupervisedChild {
    fn drop(&mut self) {
        // A thread-creation failure or panic happens before the regular reap
        // path. `async_process::Child` alone does not kill on drop, so make
        // this last-resort ownership explicit as well.
        terminate_process_group(self.process_id);
    }
}

/// What the connection thread hands back once the agent is usable.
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
    interrupts: Interrupts,
    stderr: Option<Pin<Box<dyn AsyncRead + Send>>>,
    supervision: Option<&mut SupervisedChild>,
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
            serve(&launch, &shared, &ready, commands, interrupts, cx).await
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
    if let (None, Some(child)) = (stopping, supervision) {
        child.observe_exit(&shared).await;
    }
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
    // The terminal event is queued before `closed` flips: a consumer whose
    // exit condition is "closed and the queue drained empty" must never be
    // able to observe closed-and-empty while the terminal event is still on
    // its way.
    shared.closed.store(true, Ordering::Release);
}

/// Drive the deliberately small discovery protocol: only `initialize`, then
/// close. In particular, this must never grow into a convenience wrapper for
/// `session/new`; that request has provider-visible startup side effects.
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

/// The connection ended because a caller asked it to. Distinguished from a
/// runtime failure so a deliberate stop does not read as a crash.
fn stopped_event(reason: ShutdownReason) -> NormalizedEvent {
    let mut event = NormalizedEvent::new("session.status");
    event.status = Some(reason.as_str().into());
    event.data = serde_json::json!({"shutdownReason": reason.as_str()});
    event
}

/// Handshake, open a session, then serve commands until the caller stops.
async fn serve(
    launch: &AcpLaunch,
    shared: &Arc<Shared>,
    ready: &mpsc::SyncSender<Result<AcpReady, AcpError>>,
    mut commands: futures_mpsc::UnboundedReceiver<AcpCommand>,
    mut interrupts: Interrupts,
    cx: ConnectionTo<Agent>,
) -> Result<(), agent_client_protocol::Error> {
    let opened = match open_session(launch, shared, &cx).await {
        Ok(opened) => opened,
        Err(error) => {
            drop(ready.send(Err(error)));
            return Ok(());
        }
    };
    drop(shared.session_id.set(opened.session_id.0.to_string()));
    drop(ready.send(Ok(AcpReady {
        capabilities: opened.capabilities,
        session_state: opened.session_state,
        provider_session_id: opened.session_id.0.to_string(),
        connection: cx.clone(),
    })));

    // The loop ends on either of the two things that can end a session: the
    // caller asking, or the agent's incoming stream reaching EOF. Racing the
    // second one is what stops a dead child from leaving this future parked on
    // a command that will never come -- the crate closes the connection's
    // incoming side but deliberately does not cancel this future for us.
    loop {
        let command = {
            let next = commands.next();
            let closed = cx.incoming_closed();
            match select(std::pin::pin!(next), std::pin::pin!(closed)).await {
                Either::Left((Some(command), _)) => command,
                Either::Left((None, _)) | Either::Right(((), _)) => break,
            }
        };
        // A stop overtakes whatever was still queued: nothing starts after it.
        if shared.stopping.lock().unwrap_or_else(PoisonError::into_inner).is_some() {
            break;
        }
        match command {
            AcpCommand::Prompt { turn_id, content, reply } => {
                let outcome =
                    run_turn(shared, &cx, &opened.session_id, turn_id.as_deref(), content, &mut interrupts).await;
                let unresponsive = matches!(outcome, Err(AcpError::CancelIgnored));
                drop(reply.send(outcome));
                if unresponsive {
                    break;
                }
            }
            AcpCommand::Reload {
                mode,
                provider_session_id,
                reply,
            } => {
                let reload = run_reload(launch, shared, &cx, mode, &provider_session_id);
                let halt = interrupts.halt.clone();
                let replayed = match select(std::pin::pin!(reload), halt).await {
                    Either::Left((replayed, _)) => replayed,
                    Either::Right(_) => break,
                };
                drop(reply.send(replayed));
            }
            AcpCommand::SetConfigOption {
                option_id,
                value,
                reply,
            } => {
                let change = run_set_config_option(
                    &cx,
                    &opened.session_id,
                    &option_id,
                    value,
                    launch.handshake_timeout,
                );
                let halt = interrupts.halt.clone();
                let outcome = match select(std::pin::pin!(change), halt).await {
                    Either::Left((outcome, _)) => outcome,
                    Either::Right(_) => break,
                };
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
    timeout: Duration,
) -> Result<Vec<SessionConfigOption>, AcpError> {
    let change = cx
        .send_request(SetSessionConfigOptionRequest::new(
            session_id.clone(),
            option_id.to_owned(),
            value,
        ))
        .block_task();
    match select(std::pin::pin!(change), async_io::Timer::after(timeout)).await {
        Either::Left((Ok(response), _)) => Ok(response.config_options),
        Either::Left((Err(error), _)) => Err(agent_error(&error)),
        Either::Right(_) => Err(AcpError::Transport {
            reason: format!(
                "the agent did not answer session/set_config_option for {option_id} within {}s",
                timeout.as_secs()
            ),
        }),
    }
}

/// What Bridge tells an agent about itself. `auth.terminal` is what lets an
/// agent offer a sign-in that runs in a terminal, which Bridge can open.
fn initialize_request(launch: &AcpLaunch) -> InitializeRequest {
    InitializeRequest::new(ProtocolVersion::V1)
        .client_capabilities(ClientCapabilities::new().auth(AuthCapabilities::new().terminal(true)))
        .client_info(Implementation::new(
            launch.client_name.clone(),
            env!("CARGO_PKG_VERSION"),
        ))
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
        .send_request(initialize_request(launch))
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
        // The protocol reserves one code for "sign in first", and the
        // message beside it is the agent's own prose. Keyed on the code so
        // a caller can act on the condition rather than pattern-match
        // sentences.
        match agent_error(&error) {
            AcpError::Agent { message, .. } => AcpError::HandshakeFailed {
                reason: message,
                output: shared.failure_context(),
            },
            signed_out => signed_out,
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

/// Negotiate protocol capabilities without authenticating or opening a
/// provider session. Used only by the discovery probe above.
async fn initialize_only(
    launch: &AcpLaunch,
    shared: &Arc<Shared>,
    cx: &ConnectionTo<Agent>,
) -> Result<AcpCapabilities, AcpError> {
    let initialize = cx
        .send_request(initialize_request(launch))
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

/// Ask the agent to run one advertised authentication method, bounded by
/// `timeout` because the agent may be waiting on a person in a browser.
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
        Either::Left((Err(error), _)) => Err(agent_error(&error)),
        Either::Right((_, _)) => Err(AcpError::HandshakeTimeout {
            millis: u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX),
            output: shared.failure_context(),
        }),
    }
}

fn image_prompt(texts: &[String], images: &[bridge_protocol::messages::TurnImage]) -> Vec<ContentBlock> {
    let mut content: Vec<ContentBlock> = texts
        .iter()
        .map(|text| ContentBlock::Text(TextContent::new(text.as_str())))
        .collect();
    content.extend(images.iter().map(|image| ContentBlock::Image(ImageContent::new(image.base64_data.clone(), image.media_type.clone()))));
    content
}

async fn run_turn(
    shared: &Arc<Shared>,
    cx: &ConnectionTo<Agent>,
    session_id: &SessionId,
    turn_id: Option<&str>,
    content: Vec<ContentBlock>,
    interrupts: &mut Interrupts,
) -> Result<AcpTurnOutcome, AcpError> {
    shared.begin_turn();
    // A cancel asked for before this turn was meant for an earlier one.
    while interrupts.cancels.try_recv().is_ok() {}
    let mut prompt = std::pin::pin!(cx
        .send_request(PromptRequest::new(
            session_id.clone(),
            content,
        ))
        .block_task());
    let response = 'turn: {
        let interrupt = select(interrupts.halt.clone(), interrupts.cancels.next());
        let cancelled = match select(prompt.as_mut(), interrupt).await {
            Either::Left((response, _)) => break 'turn response,
            Either::Right((interrupt, _)) => matches!(interrupt, Either::Right(_)),
        };
        if cancelled {
            // A stop can still arrive while the cancel is being waited out.
            let settled = select(interrupts.halt.clone(), async_io::Timer::after(CANCEL_DEADLINE));
            match select(prompt.as_mut(), settled).await {
                Either::Left((response, _)) => break 'turn response,
                Either::Right((Either::Right(_), _)) => {
                    publish_turn_message(shared, INTERRUPTED_STATUS);
                    let error = AcpError::CancelIgnored;
                    shared
                        .exit
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .get_or_insert_with(|| error.to_string());
                    return Err(error);
                }
                Either::Right((Either::Left(_), _)) => {}
            }
        }
        drop(cx.send_notification(CancelNotification::new(session_id.clone())));
        let grace = async_io::Timer::after(SHUTDOWN_CANCEL_GRACE);
        match select(prompt.as_mut(), grace).await {
            Either::Left((response, _)) => response,
            Either::Right(_) => {
                publish_turn_message(shared, INTERRUPTED_STATUS);
                return Err(AcpError::Closed {
                    reason: "the session was stopped".into(),
                });
            }
        }
    };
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
            if !shared.superseded(turn_id) {
                events.extend(turn_cut_short_event(outcome));
                events.push(turn_completed_event(outcome));
            }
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
            Err(agent_error(&error))
        }
    }
}

/// The status an assembled reply carries for a turn that ended this way.
const fn turn_message_status(outcome: AcpTurnOutcome) -> &'static str {
    match outcome {
        AcpTurnOutcome::EndTurn => "completed",
        other => other.as_str(),
    }
}

/// What a reply is when the turn under it failed rather than ended.
const INTERRUPTED_STATUS: &str = "interrupted";

/// Publish whatever the agent streamed before the turn failed.
///
/// The deltas already reached the caller and the store keeps none of them, so
/// dropping the assembly on this path is the difference between a reply the user
/// watched arrive and a reload that shows nothing — the same gap the assembly
/// exists to close, on the side that is easier to forget.
fn publish_turn_message(shared: &Arc<Shared>, status: &str) {
    let message = shared.take_turn_message(status);
    // The thought the interruption cut short travels with it, for the same
    // reason: an assembly dropped on this path is the one the reader watched
    // arrive and then could not find again.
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
    // Routing before publication: the replay sink is armed before the request
    // leaves, so history that arrives while the call is still outstanding lands
    // in it rather than in the live stream or in nothing at all.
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

/// Fold replayed assistant deltas into the assembled messages a caller can
/// persist.
///
/// A live turn assembles as it publishes, but a replay lands in a buffer and
/// never passes through that path, so the same fold runs over it here. Without
/// it a reload yields deltas alone — which the forest drops as transient while
/// the replay ledger records their fingerprints as held, so the history is lost
/// on the first read and suppressed on every one after it. The deltas
/// themselves are not carried through: there is no stream left to render, and
/// the assembled message is what a live turn would have stored.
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

/// Give a child that failed the handshake a moment to exit on its own.
///
/// The stderr drain runs concurrently with this future, so the pause is what
/// turns a crash on startup into an exit status with its last words attached
/// rather than an opaque transport error.
async fn observe_exit() {
    async_io::Timer::after(EXIT_OBSERVATION_GRACE).await;
}

fn handle_notification(
    shared: &Arc<Shared>,
    notification: UntypedMessage,
    cx: ConnectionTo<Agent>,
) -> Handled<(UntypedMessage, ConnectionTo<Agent>)> {
    if notification.method != "session/update" {
        // JSON-RPC's own reserved namespace is infrastructure, not agent
        // output; everything else is reported so a vendor notification Bridge
        // has no handler for is visible rather than invisible.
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
        Ok(parsed) if names_another_session(shared, &parsed.session_id) => return Handled::Yes,
        Ok(parsed) => session_update_event(&parsed.update),
        Err(_) => unknown_frame_event(notification.params.clone()),
    };
    shared.publish_event(event);
    Handled::Yes
}

/// Whether an update belongs to a session other than the one this chat opened,
/// such as an agent's own child session. A reload reads another session on
/// purpose, so nothing is filtered while one is in flight.
fn names_another_session(shared: &Shared, session_id: &SessionId) -> bool {
    let reloading = shared.replay.lock().unwrap_or_else(PoisonError::into_inner).is_some();
    !reloading
        && shared
            .session_id
            .get()
            .is_some_and(|own| own.as_str() != &*session_id.0)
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
    // Straight to the live queue, never the replay buffer: a parked responder
    // is live state the agent is blocked on, and an approval diverted into a
    // reload's replay would be returned as history — or deduplicated away —
    // while the agent waits forever for an answer no surface ever showed.
    let id = request.tool_call.tool_call_id.0.to_string();
    let tool_call = serde_json::to_value(&request.tool_call).unwrap_or(serde_json::Value::Null);
    let (announced, completed) = {
        let mut tools = shared.tools.lock().unwrap_or_else(PoisonError::into_inner);
        (tools.announce(&id, &tool_call), tools.complete(&id, &tool_call))
    };
    let ended = announced.as_ref().map(|_| {
        (shared.take_turn_message("completed"), shared.take_turn_thought())
    });
    let completed = serde_json::from_value(completed).map(|tool_call| {
        let mut request = request.clone();
        request.tool_call = tool_call;
        request
    });
    let event = permission_request_event(request_id, completed.as_ref().unwrap_or(request));
    let mut events = shared.events.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((message, thought)) = ended {
        events.extend(message.into_iter().chain(thought));
    }
    events.extend(announced);
    events.push(event);
}

/// Write one JSON-RPC message per line. Newline-delimited JSON, not
/// `Content-Length` framing.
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

/// Read the agent's stdout as bounded lines, dropping anything that is not
/// shaped like a JSON message.
///
/// Two problems the parser cannot solve from inside. A line is refused once it
/// exceeds [`MAX_INCOMING_LINE_BYTES`], so an agent that never writes a newline
/// cannot grow the process without limit. And a line that does not open with
/// `{` or `[` never reaches the parser at all: the transport answers a
/// malformed line with a parse error, so a launcher that prints a shell banner
/// would otherwise draw one error response per banner line. The dropped output
/// is kept in a bounded tail, because it is usually the explanation for
/// whatever went wrong next.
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

/// Whether one complete stdout line is a protocol message, recording it in the
/// noise tail when it is not.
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

/// Drain stderr continuously into a bounded rolling tail, so a chatty agent
/// cannot deadlock on a full pipe and a crashed one still leaves evidence.
async fn drain_stderr<R>(reader: R, shared: Arc<Shared>)
where
    R: AsyncRead + Send + Unpin + 'static,
{
    let mut lines = BufReader::new(reader).lines();
    while let Some(line) = lines.next().await {
        // A line that is not valid UTF-8 is an Err item, and the stream stays
        // readable after it. Stopping the drain on one would refill the pipe
        // and block the agent in write(2) — the exact deadlock this loop
        // exists to prevent — so the bad line is recorded as such and the
        // drain keeps going. A real I/O error still ends it: that pipe is
        // gone, and spinning on it would busy-loop the connection thread.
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
        let payload = serde_json::to_value(image_prompt(&["describe".to_owned()], &images)).unwrap();
        assert_eq!(payload[0]["text"], "describe");
        assert_eq!(payload[1], json!({"type":"image", "mimeType":"image/png", "data":"cG5n"}));
        assert_eq!(payload[2]["mimeType"], "image/jpeg");
    }

    #[test]
    fn a_command_turn_sends_the_command_as_the_first_text_block() {
        let blocks = ["/goal ship it".to_owned(), "Bridge preamble".to_owned()];
        let payload = serde_json::to_value(image_prompt(&blocks, &[])).unwrap();
        assert_eq!(payload[0], json!({"type":"text", "text":"/goal ship it"}));
        assert_eq!(payload[1], json!({"type":"text", "text":"Bridge preamble"}));
        assert_eq!(payload.as_array().unwrap().len(), 2);
    }

    use agent_client_protocol::{Channel, TransportFrame};
    use serde_json::{json, Value};

    /// The provider session id every scripted agent hands back.
    const SESSION: &str = "provider-session-1";

    /// The one thing these tests wait on.
    ///
    /// Nothing here asserts how long anything took. The connection runs on its
    /// own thread by design, so an assertion made from the test thread has to
    /// wait for delivery; the bound is generous and a miss fails loudly with
    /// what was actually seen rather than passing quietly.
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

    /// The agent end of an in-process channel, spelled as raw JSON-RPC so a
    /// test can assert on the bytes Bridge actually put on the wire.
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
            // Hang up but do not join: the agent loop only ends once the client
            // half of the channel is dropped, which happens when the session
            // that owns it goes away. Joining here would deadlock on exactly
            // the teardown these tests are trying to reach.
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

    /// Answer the two handshake methods, and say whether this message was one.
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

    /// Drain until `count` events of `kind` have arrived, keeping everything
    /// drained along the way so a later assertion can still see it.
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
        // agy 1.5.2's second turn of a live probe, verbatim.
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
                // A malformed usage is dropped, never a failed turn.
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
                // ACP never says a thought is finished, so the thought run is
                // closed where it actually ended: at the first update that is
                // not a thought chunk.
                "reasoning.completed",
                "message.delta",
                // The prose lands before the call it broke off for, not after
                // the whole turn.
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
        // By kind rather than by index: an assembled frame arriving one slot
        // earlier or later is the subject of the sequence assertion above, not
        // of these.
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
    fn opening_blank_lines_never_stream_but_the_assembled_reply_keeps_them() {
        let shared = Arc::new(Shared::default());
        for chunk in ["\n\n", "\nReading the skill.", "\n\nThen the tests."] {
            let mut delta = NormalizedEvent::new("message.delta");
            delta.role = Some("assistant".into());
            delta.text = Some(chunk.into());
            shared.publish_event(delta);
        }
        let streamed: Vec<Option<String>> = {
            let mut events = shared.events.lock().expect("acp event queue poisoned");
            events.drain().into_iter().map(|event| event.text).collect()
        };
        assert_eq!(
            streamed,
            [Some(String::new()), Some("Reading the skill.".into()), Some("\n\nThen the tests.".into())],
            "only the blank lines before the first word are dropped from the live stream"
        );
        let assembled = shared.take_turn_message("completed").expect("the reply assembled");
        assert_eq!(
            assembled.text.as_deref(),
            Some("\n\n\nReading the skill.\n\nThen the tests."),
            "the persisted reply is the agent's text as sent, so replay fingerprints still match"
        );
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

        // A cut never lands inside a character, because this text is persisted
        // and replayed to a model rather than only shown.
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

    /// A prompt that raises one permission and finishes once Bridge answers it.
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
        // Replayed deltas are assembled the way a live turn assembles them, or
        // the forest would drop every one of them as transient while the ledger
        // recorded them as held.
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

    /// An agent that starts streaming and then never ends its turn.
    fn endless_turn(message: &Value, wire: &AgentWire) {
        if answer_handshake(message, wire, &json!({})) {
            return;
        }
        if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
            wire.update(json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "half an ans"},
            }));
        }
    }

    #[test]
    fn a_stop_mid_turn_cancels_the_agent_without_waiting_out_the_turn() {
        let (session, agent) = connect_scripted(endless_turn);
        thread::scope(|scope| {
            let turn = scope.spawn(|| session.prompt("go"));
            drain_until(&session, "message.delta", 1);
            let asked = std::time::Instant::now();
            session.shutdown(ShutdownReason::UserStopped);
            assert!(
                asked.elapsed() < SHUTDOWN_TIMEOUT,
                "an agent that ignores the cancel cannot hold the stop open"
            );
            assert!(turn.join().expect("turn thread").is_err());
        });
        assert!(
            agent.methods().iter().any(|method| method == "session/cancel"),
            "the agent is told to stop, saw {:?}",
            agent.methods()
        );
        assert!(session.is_closed());
    }

    #[test]
    fn a_stop_can_take_the_reply_the_agent_had_not_finished() {
        let (session, _agent) = connect_scripted(endless_turn);
        thread::scope(|scope| {
            let turn = scope.spawn(|| session.prompt("go"));
            let streamed = drain_until(&session, "message.delta", 1);
            let unfinished = session.take_unfinished();
            assert_eq!(unfinished.len(), 1, "{unfinished:?}");
            assert_eq!(unfinished[0].kind, "message.completed");
            assert_eq!(unfinished[0].text.as_deref(), Some("half an ans"));
            assert_eq!(unfinished[0].status.as_deref(), Some("cancelled"));
            let delta = streamed.iter().find(|event| event.kind == "message.delta").expect("a delta");
            assert_eq!(unfinished[0].item_id, delta.item_id, "it settles the row already on screen");
            assert!(session.take_unfinished().is_empty(), "it is stored once");
            session.shutdown(ShutdownReason::UserStopped);
            drop(turn.join().expect("turn thread"));
        });
    }

    #[test]
    fn an_agents_error_keeps_the_cause_it_put_in_data() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.send(json!({
                    "jsonrpc": "2.0",
                    "id": message["id"].clone(),
                    "error": {"code": -32603, "message": "Internal error", "data": {"details": "rate limit exceeded"}},
                }));
            }
        });
        let error = session.prompt("go").expect_err("the turn failed");
        assert_eq!(error.code(), "acp_agent_error");
        assert!(error.to_string().contains("Internal error: rate limit exceeded"), "{error}");
    }

    #[test]
    fn a_sign_in_that_expires_mid_chat_is_reported_as_one() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.error(message, -32000, "Authentication required");
            }
        });
        let error = session.prompt("go").expect_err("the turn failed");
        assert_eq!(error.code(), "acp_authentication_required");
    }

    #[test]
    fn a_refused_turn_says_so_before_it_ends() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.result(message, json!({"stopReason": "refusal"}));
            }
        });
        assert_eq!(session.prompt("go").expect("an answer"), AcpTurnOutcome::Refusal);
        let kinds: Vec<String> = session.drain().into_iter().map(|event| event.kind).collect();
        assert_eq!(kinds, ["error", "turn.completed"]);
    }

    #[test]
    fn a_late_ending_does_not_end_the_turn_that_replaced_it() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });
        session.announce_turn("turn-2");
        session.prompt_turn(Some("turn-1"), &["old".into()], &[]).expect("the old turn ends");
        assert!(session.drain().iter().all(|event| event.kind != "turn.completed"));
        session.prompt_turn(Some("turn-2"), &["new".into()], &[]).expect("the new turn ends");
        assert!(session.drain().iter().any(|event| event.kind == "turn.completed"));
    }

    #[test]
    fn an_update_for_another_session_stays_out_of_this_chat() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                let chunk = |text: &str| json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": text},
                });
                wire.notify("session/update", json!({"sessionId": "a-child-session", "update": chunk("child")}));
                wire.update(chunk("mine"));
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });
        session.prompt("go").expect("the turn completes");
        let texts: Vec<String> = session.drain().into_iter().filter_map(|event| event.text).collect();
        assert!(texts.iter().all(|text| text == "mine"), "{texts:?}");
        assert!(!texts.is_empty());
    }

    #[test]
    fn a_config_change_the_agent_never_answers_fails_instead_of_hanging() {
        let (session, _agent) = try_connect_scripted(
            test_launch().handshake_timeout(Duration::from_millis(500)),
            |message, wire| {
                answer_handshake(message, wire, &json!({}));
            },
        );
        let session = session.expect("the handshake completes");
        let error = session
            .set_config_option("model", SessionConfigOptionValue::value_id("a-model"))
            .expect_err("no answer is an error");
        assert_eq!(error.code(), "acp_transport_failed");
        assert!(!session.is_closed(), "the session itself is still usable");
    }

    #[test]
    fn a_thought_between_two_unnamed_chunks_makes_two_messages() {
        let (session, _agent) = connect_scripted(|message, wire| {
            if answer_handshake(message, wire, &json!({})) {
                return;
            }
            if message.get("method").and_then(Value::as_str) == Some("session/prompt") {
                for (kind, text) in [
                    ("agent_message_chunk", "First."),
                    ("agent_thought_chunk", "Hmm."),
                    ("agent_message_chunk", "Second."),
                ] {
                    wire.update(json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}}));
                }
                wire.result(message, json!({"stopReason": "end_turn"}));
            }
        });
        session.prompt("go").expect("the turn completes");
        let ended: Vec<String> = session
            .drain()
            .into_iter()
            .filter(|event| event.kind.ends_with(".completed") && event.text.is_some())
            .filter_map(|event| event.text)
            .collect();
        assert_eq!(ended, ["First.", "Hmm.", "Second."]);
    }

    #[test]
    fn the_client_offers_terminal_sign_in_and_names_itself() {
        let (_session, agent) = connect_with_capabilities(json!({}));
        let params = agent.params_of("initialize").expect("initialize reached the agent");
        assert_eq!(params.pointer("/clientCapabilities/auth/terminal"), Some(&json!(true)));
        assert_eq!(params.pointer("/clientInfo/name"), Some(&json!("bridge")));
    }

    #[test]
    fn a_reported_stderr_tail_keeps_the_end() {
        let long = format!("{}the cause", "é".repeat(STDERR_REPORTED_BYTES));
        let tail = reported_tail(&long);
        assert!(tail.starts_with("[truncated] "));
        assert!(tail.ends_with("the cause"));
        assert!(tail.len() <= STDERR_REPORTED_BYTES + "[truncated] ".len());
        assert_eq!(reported_tail("short"), "short");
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
        // The eviction preference is transient-first, not transient-only: a
        // queue with nothing streaming in it has to drop the oldest durable
        // event rather than refuse the newest one, and the count is what turns
        // a shortened stream into a reported one instead of a silent hole.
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

        // A method the agent never advertised is refused before it is sent.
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

    /// A number unique to this test binary and call, used as a sleep duration
    /// so the group mate it spawns can be found by its command line alone.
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

    /// Whether a pid names a live process. A zombie is not alive: it has been
    /// killed and is only waiting to be collected.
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
