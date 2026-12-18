use crate::{
    agent,
    briefing_policy::BriefingRuntimePolicy,
    claude_adapter, codex_adapter, cursor_adapter,
    delegation::WriteMode,
    grok_adapter,
    harness_lifecycle::{
        self, HostCapabilities, LaunchPlan, PreparedLaunch, TerminalSignal, TurnInput, TurnOutcome,
    },
    model::{AdapterDescriptor, CapabilityTier, SandboxMode},
    model_catalog::{self, CatalogCandidate},
    opencode_adapter, pi_adapter,
    tool_selection::ToolLaunch,
    worker_sandbox::ReadOnlySandbox,
    BridgeError,
};
use serde_json::Value;
use std::{
    any::Any,
    collections::{BTreeMap, HashMap},
    ffi::OsStr,
    io::BufRead,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, RwLock},
    thread,
    time::Duration,
};

#[derive(Debug, Clone, Copy, Default)]
pub struct TurnContext<'a> {
    pub session: Option<&'a str>,
    pub credentials: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnContextEntry<'a> {
    pub name: &'static str,
    pub value: &'a str,
}

impl<'a> TurnContext<'a> {
    pub fn entries(&self) -> impl Iterator<Item = TurnContextEntry<'a>> {
        [
            ("bridge.session", self.session),
            ("bridge.credentials", self.credentials),
        ]
        .into_iter()
        .filter_map(|(name, value)| {
            let value = value.map(str::trim).filter(|value| !value.is_empty())?;
            Some(TurnContextEntry { name, value })
        })
    }

    pub fn is_empty(&self) -> bool {
        self.entries().next().is_none()
    }
}

pub fn folded_message(
    pending_instructions: Option<String>,
    context: TurnContext<'_>,
    text: &str,
) -> String {
    let mut parts = Vec::new();
    parts.extend(pending_instructions);
    parts.extend(context.entries().map(|entry| entry.value.to_owned()));
    if parts.is_empty() {
        return text.to_owned();
    }
    parts.push(text.to_owned());
    parts.join("\n\n")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeCompaction {
    Unsupported,
    WithFocus,
    WholeConversation,
}

impl NativeCompaction {
    pub fn is_supported(self) -> bool {
        !matches!(self, Self::Unsupported)
    }

    pub fn accepts_focus(self) -> bool {
        matches!(self, Self::WithFocus)
    }
}

pub type InterruptRequest = Box<dyn FnOnce() -> Result<(), BridgeError> + Send>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackgroundTaskTarget {
    pub item_id: String,
    pub provider_id: String,
    pub thread_id: Option<String>,
}
pub type McpListRequest = Box<dyn FnOnce() -> Result<Value, BridgeError> + Send>;

pub trait AdapterRuntime: Send {
    fn process_id(&self) -> u32;
    fn provider_session_id(&self) -> &str;
    fn event_queue_metrics(&self) -> Option<crate::frame_queue::QueueMetricsSnapshot> {
        None
    }
    fn current_turn(&self) -> Arc<Mutex<Option<String>>>;
    fn context_inventory(&self) -> Vec<crate::context_inventory::AdapterContextInventory> {
        Vec::new()
    }
    fn supports_trusted_turn_context(&self) -> bool { true }
    fn send_turn(&self, text: &str) -> Result<(), BridgeError>;
    fn send_turn_with_context(
        &self,
        text: &str,
        _context: TurnContext<'_>,
    ) -> Result<(), BridgeError> {
        self.send_turn(text)
    }
    fn supports_images(&self) -> bool {
        false
    }
    fn send_turn_with_images(
        &self,
        _text: &str,
        _context: TurnContext<'_>,
        _images: &[bridge_protocol::messages::TurnImage],
    ) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid(
            "This provider does not accept image attachments".into(),
        ))
    }
    fn call_tool(&self, _id: &str, _tool: &str, _arguments: &Value) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid(
            "This provider cannot call a tool without a model turn".into(),
        ))
    }
    fn mcp_status(&self, _server: &str) -> Result<Value, BridgeError> {
        Err(BridgeError::Invalid("This provider cannot report an MCP server's status".into()))
    }
    fn app_control(&self, _id: &str, _request: &Value) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("This provider cannot preview personal apps".into()))
    }
    fn mcp_list_request(&self) -> Option<McpListRequest> {
        None
    }
    fn supports_active_turn_steering(&self) -> bool {
        false
    }
    fn steer_requires_acknowledged_turn(&self) -> bool {
        false
    }
    fn steer_turn(&self, text: &str, context: TurnContext<'_>, images: &[bridge_protocol::messages::TurnImage]) -> Result<(), BridgeError> {
        if images.is_empty() {
            self.send_turn_with_context(text, context)
        } else {
            self.send_turn_with_images(text, context, images)
        }
    }
    fn supports_voice_dictation(&self) -> bool { false }
    fn voice_start(&self) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("This provider does not support voice dictation".into()))
    }
    fn voice_append(&self, _data: &str, _sample_rate: u32, _channels: u16, _samples_per_channel: u32) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("This provider does not support voice dictation".into()))
    }
    fn voice_stop(&self) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("This provider does not support voice dictation".into()))
    }
    fn interrupt(&self) -> Result<(), BridgeError>;
    fn stop_subagent(&self, _provider_id: &str, _turn_id: Option<&str>) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("This harness does not support subagent Stop".into()))
    }
    fn stop_subagent_request(&self, _provider_id: &str, _turn_id: Option<&str>) -> Option<InterruptRequest> { None }
    fn stop_background_task(&self, _task: &BackgroundTaskTarget) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("This agent cannot stop its background processes".into()))
    }
    fn stop_background_task_request(&self, _task: &BackgroundTaskTarget) -> Option<InterruptRequest> { None }
    fn interrupt_request(&self) -> Option<InterruptRequest> { None }
    fn respond(&self, request_id: Value, decision: &str) -> Result<(), BridgeError>;
    fn respond_with_option(
        &self,
        request_id: Value,
        decision: &str,
        _option_id: Option<&str>,
    ) -> Result<(), BridgeError> {
        self.respond(request_id, decision)
    }
    fn answer_question(&self, _request_id: Value, _answers: Value) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid(
            "This provider does not raise question-shaped requests".into(),
        ))
    }
    fn reject_question(&self, _request_id: Value) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid(
            "This provider does not raise question-shaped requests".into(),
        ))
    }
    fn read_usage(&self) -> Result<(), BridgeError> {
        Ok(())
    }
    fn native_compaction(&self) -> NativeCompaction {
        NativeCompaction::Unsupported
    }
    fn compact_native(&self, _focus: Option<&str>) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid(
            "This provider has no compaction command".into(),
        ))
    }
    fn failure_context(&mut self) -> Option<String> {
        None
    }
    fn stop(&mut self, reason: ShutdownReason);
}

const STDERR_TAIL_LINES: usize = 30;
const STDERR_LINE_MAX_BYTES: usize = 500;

#[derive(Clone, Default)]
pub struct StderrTail {
    lines: Arc<Mutex<std::collections::VecDeque<String>>>,
    closed: Arc<std::sync::atomic::AtomicBool>,
}

impl StderrTail {
    pub fn capture(child: &mut std::process::Child) -> StderrTail {
        let tail = StderrTail::default();
        let Some(stderr) = child.stderr.take() else {
            tail.closed.store(true, std::sync::atomic::Ordering::SeqCst);
            return tail;
        };
        let lines = tail.lines.clone();
        let closed = tail.closed.clone();
        let _ = thread::Builder::new()
            .name("adapter-stderr-tail".into())
            .spawn(move || {
                let reader = std::io::BufReader::new(stderr);
                for line in reader.lines() {
                    let Ok(mut line) = line else { break };
                    if line.trim().is_empty() {
                        continue;
                    }
                    if line.len() > STDERR_LINE_MAX_BYTES {
                        let mut cut = STDERR_LINE_MAX_BYTES;
                        while !line.is_char_boundary(cut) {
                            cut -= 1;
                        }
                        line.truncate(cut);
                        line.push('…');
                    }
                    let mut lines = lines.lock().unwrap();
                    if lines.len() == STDERR_TAIL_LINES {
                        lines.pop_front();
                    }
                    lines.push_back(line);
                }
                closed.store(true, std::sync::atomic::Ordering::SeqCst);
            });
        tail
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn snapshot(&self) -> Option<String> {
        let lines = self.lines.lock().unwrap();
        if lines.is_empty() {
            return None;
        }
        Some(lines.iter().cloned().collect::<Vec<_>>().join("\n"))
    }
}

pub fn process_failure_context(
    child: &mut std::process::Child,
    stderr_tail: &StderrTail,
) -> Option<String> {
    let status = match child.try_wait() {
        Ok(Some(status)) => Some(status.to_string()),
        _ => None,
    };
    let tail = stderr_tail.snapshot();
    match (status, tail) {
        (Some(status), Some(tail)) => {
            Some(format!("Provider process {status}. Stderr tail:\n{tail}"))
        }
        (Some(status), None) => Some(format!("Provider process {status} with no stderr output")),
        (None, Some(tail)) => Some(format!("Provider stderr tail:\n{tail}")),
        (None, None) => None,
    }
}

const STARTUP_STDERR_WAIT: Duration = Duration::from_secs(1);

pub fn with_startup_stderr(
    error: BridgeError,
    child: &mut std::process::Child,
    stderr_tail: &StderrTail,
) -> BridgeError {
    with_startup_stderr_within(error, child, stderr_tail, STARTUP_STDERR_WAIT)
}

fn with_startup_stderr_within(
    error: BridgeError,
    child: &mut std::process::Child,
    stderr_tail: &StderrTail,
    wait: Duration,
) -> BridgeError {
    let deadline = std::time::Instant::now() + wait;
    while std::time::Instant::now() < deadline
        && !(stderr_tail.is_closed() && matches!(child.try_wait(), Ok(Some(_))))
    {
        thread::sleep(Duration::from_millis(10));
    }
    match process_failure_context(child, stderr_tail) {
        Some(context) => BridgeError::Invalid(format!("{error}. {context}")),
        None => error,
    }
}

pub const PARENT_WATCHDOG_DISABLE_ENV: &str = "BRIDGE_DISABLE_PARENT_WATCHDOG";

#[cfg(unix)]
const PARENT_WATCHDOG_SCRIPT: &str = r#"cmd="$1"; shift
# POSIX shells may attach /dev/null to an asynchronous command's stdin when
# job control is unavailable. Save the real pipe before spawning: dash applies
# that default before <&0, so duplicating fd 0 in the child just keeps /dev/null.
# Close the extra descriptor in both processes after wiring the child's stdin.
exec 3<&0
"$cmd" "$@" <&3 3<&- &
child=$!
exec 3<&-
trap 'trap "" TERM INT; /bin/kill -TERM -- -$$ 2>/dev/null' TERM INT
while kill -0 "$child" 2>/dev/null; do
  ppid=$(ps -o ppid= -p $$ 2>/dev/null | tr -d ' ')
  if [ -z "$ppid" ] || [ "$ppid" -le 1 ]; then
    trap '' TERM
    /bin/kill -TERM -- -$$ 2>/dev/null
    sleep 2
    /bin/kill -KILL -- -$$ 2>/dev/null
    exit 143
  fi
  sleep 2 &
  wait $! 2>/dev/null
done
wait "$child""#;

#[cfg(unix)]
pub fn supervised_command<I, S>(executable: &Path, args: I) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    crate::runtime::assert_not_holding_db_for_process("adapter");
    if std::env::var_os(PARENT_WATCHDOG_DISABLE_ENV).is_some() {
        let mut command = Command::new(executable);
        command.args(args);
        return command;
    }
    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(PARENT_WATCHDOG_SCRIPT)
        .arg("bridge-watchdog")
        .arg(executable);
    command.args(args);
    command
}

#[cfg(not(unix))]
pub fn supervised_command<I, S>(executable: &Path, args: I) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    crate::runtime::assert_not_holding_db_for_process("adapter");
    let mut command = Command::new(executable);
    command.args(args);
    command
}

#[cfg(unix)]
pub fn supervised_acp_parts(executable: &Path, args: &[String]) -> (PathBuf, Vec<String>) {
    crate::runtime::assert_not_holding_db_for_process("adapter");
    if std::env::var_os(PARENT_WATCHDOG_DISABLE_ENV).is_some() {
        return (executable.to_path_buf(), args.to_vec());
    }
    let mut wrapped = vec![
        "-c".to_owned(),
        PARENT_WATCHDOG_SCRIPT.to_owned(),
        "bridge-watchdog".to_owned(),
        executable.to_string_lossy().into_owned(),
    ];
    wrapped.extend_from_slice(args);
    (PathBuf::from("/bin/sh"), wrapped)
}

#[cfg(not(unix))]
pub fn supervised_acp_parts(executable: &Path, args: &[String]) -> (PathBuf, Vec<String>) {
    crate::runtime::assert_not_holding_db_for_process("adapter");
    (executable.to_path_buf(), args.to_vec())
}

#[cfg(unix)]
pub fn configure_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

#[cfg(not(unix))]
pub fn configure_process_group(_command: &mut Command) {}

pub fn process_identity(pid: u32) -> Option<String> {
    let output = Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "lstart=", "-o", "comm="])
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let identity = String::from_utf8(output.stdout).ok()?.trim().to_owned();
    (output.status.success() && !identity.is_empty()).then_some(identity)
}

fn process_group_is_running(pid: u32) -> bool {
    let output = Command::new("ps")
        .args(["-ax", "-o", "pgid=", "-o", "stat="])
        .stderr(Stdio::null())
        .output();
    let Ok(output) = output else {
        return false;
    };
    output.status.success()
        && String::from_utf8_lossy(&output.stdout).lines().any(|line| {
            let mut fields = line.split_whitespace();
            fields.next().and_then(|value| value.parse::<u32>().ok()) == Some(pid)
                && fields.next().is_some_and(|state| !state.starts_with('Z'))
        })
}

#[cfg(unix)]
pub fn terminate_process_group(pid: u32) -> bool {
    let target = format!("-{pid}");
    let signal = |value: &str| {
        Command::new("kill")
            .args([value, "--", &target])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    };
    let alive = || process_group_is_running(pid);
    let _ = signal("-TERM");
    for _ in 0..20 {
        if !alive() {
            return true;
        }
        thread::sleep(Duration::from_millis(25));
    }
    let _ = signal("-KILL");
    for _ in 0..20 {
        if !alive() {
            return true;
        }
        thread::sleep(Duration::from_millis(25));
    }
    !alive()
}

#[cfg(not(unix))]
pub fn terminate_process_group(pid: u32) -> bool {
    Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownReason {
    UserStopped,
    UserCancelled,
    Replaced,
    Completed,
    Failed,
    AppShutdown,
}

impl ShutdownReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UserStopped => "user_stopped",
            Self::UserCancelled => "user_cancelled",
            Self::Replaced => "replaced",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::AppShutdown => "app_shutdown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupPhase {
    Spawning,
    Handshake,
    SessionOpen,
}

impl StartupPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Spawning => "spawning",
            Self::Handshake => "handshake",
            Self::SessionOpen => "session_open",
        }
    }
}

pub type StartupProgress<'a> = &'a dyn Fn(StartupPhase);

#[derive(Clone, Copy)]
pub struct StartRequest<'a> {
    pub session_id: Option<&'a str>,
    pub cwd: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub speed: Option<&'a str>,
    pub instructions: Option<&'a str>,
    pub write_mode: Option<WriteMode>,
    pub read_only_sandbox: Option<&'a ReadOnlySandbox>,
    pub briefing: Option<&'a BriefingRuntimePolicy>,
    pub interactive: bool,
    pub account: Option<&'a crate::provider_accounts::AccountLaunch>,
    pub on_progress: Option<StartupProgress<'a>>,
}

impl std::fmt::Debug for StartRequest<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StartRequest")
            .field("session_id", &self.session_id)
            .field("cwd", &self.cwd)
            .field("model", &self.model)
            .field("effort", &self.effort)
            .field("speed", &self.speed)
            .field("instructions", &self.instructions)
            .field("write_mode", &self.write_mode)
            .field("read_only_sandbox", &self.read_only_sandbox)
            .field("briefing", &self.briefing)
            .field("interactive", &self.interactive)
            .field("account", &self.account)
            .field("on_progress", &self.on_progress.map(|_| "<fn>"))
            .finish()
    }
}

#[derive(Clone, Copy)]
pub struct ResumeRequest<'a> {
    pub session_id: Option<&'a str>,
    pub provider_session_id: &'a str,
    pub fork: bool,
    pub cwd: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub speed: Option<&'a str>,
    pub instructions: Option<&'a str>,
    pub write_mode: Option<WriteMode>,
    pub read_only_sandbox: Option<&'a ReadOnlySandbox>,
    pub briefing: Option<&'a BriefingRuntimePolicy>,
    pub interactive: bool,
    pub account: Option<&'a crate::provider_accounts::AccountLaunch>,
    pub on_progress: Option<StartupProgress<'a>>,
}

impl std::fmt::Debug for ResumeRequest<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResumeRequest")
            .field("session_id", &self.session_id)
            .field("provider_session_id", &self.provider_session_id)
            .field("fork", &self.fork)
            .field("cwd", &self.cwd)
            .field("model", &self.model)
            .field("effort", &self.effort)
            .field("speed", &self.speed)
            .field("instructions", &self.instructions)
            .field("write_mode", &self.write_mode)
            .field("read_only_sandbox", &self.read_only_sandbox)
            .field("briefing", &self.briefing)
            .field("interactive", &self.interactive)
            .field("account", &self.account)
            .field("on_progress", &self.on_progress.map(|_| "<fn>"))
            .finish()
    }
}

impl<'a> ResumeRequest<'a> {
    pub fn as_start(&self) -> StartRequest<'a> {
        StartRequest {
            session_id: self.session_id,
            cwd: self.cwd,
            model: self.model,
            effort: self.effort,
            speed: self.speed,
            instructions: self.instructions,
            write_mode: self.write_mode,
            read_only_sandbox: self.read_only_sandbox,
            briefing: self.briefing,
            interactive: self.interactive,
            account: self.account,
            on_progress: self.on_progress,
        }
    }
}

pub struct StartedAdapter {
    pub runtime: Box<dyn AdapterRuntime>,
    pub reader: Box<dyn BufRead + Send>,
    pub startup_messages: Vec<Value>,
    pub skills_dropped: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LaunchFingerprint {
    parts: BTreeMap<String, String>,
}

impl LaunchFingerprint {
    pub fn insert(&mut self, component: &str, value: impl AsRef<[u8]>) {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(value.as_ref());
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        self.parts.insert(component.to_owned(), hex);
    }

    pub fn diff(&self, other: &Self) -> Vec<String> {
        let mut names: Vec<String> = self
            .parts
            .iter()
            .filter(|(name, hash)| other.parts.get(*name) != Some(*hash))
            .map(|(name, _)| name.clone())
            .chain(other.parts.keys().filter(|name| !self.parts.contains_key(*name)).cloned())
            .collect();
        names.sort();
        names.dedup();
        names
    }
}

pub struct WarmStart {
    pub started: StartedAdapter,
    pub fingerprint: LaunchFingerprint,
}

pub struct ChannelReader {
    receiver: crate::frame_queue::FrameReceiver,
    buffer: Vec<u8>,
    position: usize,
}

impl ChannelReader {
    pub(crate) fn new(receiver: crate::frame_queue::FrameReceiver) -> Self {
        Self {
            receiver,
            buffer: Vec::new(),
            position: 0,
        }
    }
}

impl std::io::Read for ChannelReader {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        let available = self.fill_buf()?;
        let count = available.len().min(output.len());
        output[..count].copy_from_slice(&available[..count]);
        self.consume(count);
        Ok(count)
    }
}

impl BufRead for ChannelReader {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        if self.position >= self.buffer.len() {
            match self.receiver.recv() {
                Ok(next) => {
                    self.buffer = next.into_bytes();
                    self.position = 0;
                }
                Err(_) => {
                    self.buffer.clear();
                    self.position = 0;
                }
            }
        }
        Ok(&self.buffer[self.position..])
    }

    fn consume(&mut self, amount: usize) {
        self.position = (self.position + amount).min(self.buffer.len());
    }
}

pub trait HarnessAdapter: Send + Sync + Any {
    fn as_any(&self) -> &dyn Any;
    fn descriptor(&self) -> AdapterDescriptor;
    fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError>;
    fn start_completion(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        validate_start_compatibility(&self.descriptor(), &request)?;
        self.start(request)
    }
    fn start_reviewer(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        validate_start_compatibility(&self.descriptor(), &request)?;
        self.start(request)
    }
    fn start_app_courier(&self, _request: StartRequest<'_>, _permission: &str, _server: &str) -> Result<StartedAdapter, BridgeError> {
        Err(BridgeError::Invalid(format!("{} cannot run a personal app courier", self.descriptor().label)))
    }
    fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError>;
    fn start_chat(&self, request: StartRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        self.start(request)
    }
    fn resume_chat(&self, request: ResumeRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        self.resume(request)
    }
    fn prewarm_chat(&self, _request: StartRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<Option<WarmStart>, BridgeError> {
        Ok(None)
    }
    fn chat_fingerprint(&self, _request: StartRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<Option<LaunchFingerprint>, BridgeError> {
        Ok(None)
    }
    fn supports_native_resume(&self) -> bool;
    fn supports_native_fork(&self) -> bool {
        false
    }
    fn supports_native_compaction(&self) -> bool {
        false
    }
    fn supports_cross_account_continuation(&self) -> bool {
        false
    }
    fn normalize(&self, value: &Value) -> Vec<agent::NormalizedEvent>;
    fn forget_session(&self, _provider_session_id: &str) {}
    fn seed_usage_totals(&self, _provider_session_id: &str, _usage_event: &Value) {}
    fn refresh_availability(&self) {}

    fn prepare_setup(&self) -> Result<(), BridgeError> {
        Ok(())
    }

    fn host_capabilities(&self, descriptor: &AdapterDescriptor) -> HostCapabilities {
        HostCapabilities::derive(
            descriptor,
            self.supports_native_resume(),
            self.supports_native_fork(),
            self.supports_native_compaction(),
        )
    }
    fn prepare(&self, _launch: &PreparedLaunch<'_>) -> Result<(), BridgeError> {
        Ok(())
    }
    fn send(&self, runtime: &dyn AdapterRuntime, input: TurnInput<'_>) -> Result<(), BridgeError> {
        harness_lifecycle::send_default(runtime, input)
    }
    fn resolve_outcome(&self, signal: &TerminalSignal<'_>) -> TurnOutcome {
        harness_lifecycle::resolve_default(signal)
    }
    fn cleanup(&self, runtime: &mut dyn AdapterRuntime, reason: ShutdownReason) {
        harness_lifecycle::cleanup_default(self, runtime, reason)
    }
}

pub struct AdapterRegistry {
    adapters: HashMap<String, Box<dyn HarnessAdapter>>,
    registry_agents: RwLock<BTreeMap<String, Arc<dyn HarnessAdapter>>>,
}

enum AdapterRef<'a> {
    Builtin(&'a dyn HarnessAdapter),
    Registry(Arc<dyn HarnessAdapter>),
}

impl std::ops::Deref for AdapterRef<'_> {
    type Target = dyn HarnessAdapter;

    fn deref(&self) -> &Self::Target {
        match self {
            Self::Builtin(adapter) => *adapter,
            Self::Registry(adapter) => adapter.as_ref(),
        }
    }
}

pub fn descriptor_supports_agent_role(descriptor: &AdapterDescriptor, role: &str) -> bool {
    match role {
        "orchestrator" => {
            descriptor
                .capabilities
                .iter()
                .any(|value| value == "briefings")
                && descriptor.supports_sandbox(SandboxMode::WorkspaceWrite)
        }
        "implementation" => descriptor.supports_sandbox(SandboxMode::WorkspaceWrite),
        "research" | "verification" | "planning" | "documentation" => {
            descriptor.supports_sandbox(SandboxMode::ReadOnly)
        }
        _ => false,
    }
}

pub(crate) fn supported_model_speed<'a>(descriptor: &AdapterDescriptor, model: Option<&str>, speed: Option<&'a str>) -> Option<&'a str> {
    let selected = descriptor.models.iter().find(|option|
        Some(option.id.as_str()) == model.or(descriptor.default_model.as_deref()));
    speed.filter(|value| selected.is_some_and(|model|
        model.speed_tiers.iter().any(|tier| tier.id == *value)
            || (*value == STANDARD_SPEED && !model.speed_tiers.is_empty())))
}

pub const STANDARD_SPEED: &str = "standard";

pub(crate) fn supported_model_effort<'a>(descriptor: &AdapterDescriptor, model: Option<&str>, effort: Option<&'a str>) -> Option<&'a str> {
    let selected = descriptor.models.iter().find(|option|
        Some(option.id.as_str()) == model.or(descriptor.default_model.as_deref()));
    effort.filter(|value| selected.is_some_and(|model|
        model.supported_effort_levels.iter().any(|level| level == value)))
}

pub(crate) fn validate_start_compatibility(
    descriptor: &AdapterDescriptor,
    request: &StartRequest<'_>,
) -> Result<(), BridgeError> {
    if request.briefing.is_some()
        && !descriptor
            .capabilities
            .iter()
            .any(|value| value == "briefings")
    {
        return Err(BridgeError::Invalid(format!(
            "{} cannot run orchestrator briefings",
            descriptor.label
        )));
    }
    let sandbox = if request.read_only_sandbox.is_some()
        || matches!(request.write_mode, Some(WriteMode::ReadOnly))
    {
        Some(SandboxMode::ReadOnly)
    } else {
        match request.write_mode {
            Some(WriteMode::Full) => Some(SandboxMode::DangerFullAccess),
            Some(WriteMode::Shared | WriteMode::Isolated) => Some(SandboxMode::WorkspaceWrite),
            None => None,
            Some(WriteMode::ReadOnly) => unreachable!(),
        }
    };
    if sandbox.is_some_and(|mode| !descriptor.supports_sandbox(mode)) {
        return Err(BridgeError::Invalid(format!(
            "{} cannot enforce the requested worker sandbox",
            descriptor.label
        )));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelResolution {
    pub requested_tier: CapabilityTier,
    pub actual_model: String,
    pub warning: Option<String>,
}

impl AdapterRegistry {
    pub fn empty() -> Self {
        Self {
            adapters: HashMap::new(),
            registry_agents: RwLock::new(BTreeMap::new()),
        }
    }

    #[cfg(test)]
    pub(crate) fn claude_only() -> Result<Self, BridgeError> {
        let mut registry = Self::empty();
        registry.register(Box::new(ClaudeAdapter::new(None)))?;
        Ok(registry)
    }

    pub fn built_in() -> Result<Self, BridgeError> {
        Self::built_in_with_opencode(opencode_adapter::OpenCodeSettings::default())
    }

    pub fn built_in_with_opencode(
        opencode_settings: opencode_adapter::OpenCodeSettings,
    ) -> Result<Self, BridgeError> {
        Self::built_in_with_opencode_notify(opencode_settings, None)
    }

    pub fn built_in_with_opencode_notify(
        opencode_settings: opencode_adapter::OpenCodeSettings,
        on_discovered: Option<Box<dyn Fn() + Send + Sync>>,
    ) -> Result<Self, BridgeError> {
        Self::built_in_with_opencode_notify_and_cache(opencode_settings, on_discovered, None)
    }

    pub fn built_in_with_opencode_notify_and_cache(
        opencode_settings: opencode_adapter::OpenCodeSettings,
        on_discovered: Option<Box<dyn Fn() + Send + Sync>>,
        opencode_cache_path: Option<PathBuf>,
    ) -> Result<Self, BridgeError> {
        let mut registry = Self::empty();
        let on_discovered: Option<Arc<dyn Fn() + Send + Sync>> = on_discovered.map(Arc::from);
        registry.register(Box::new(CodexAdapter::new(on_discovered.clone())))?;
        registry.register(Box::new(ClaudeAdapter::new(on_discovered.clone())))?;
        registry.register(Box::new(OpenCodeAdapter::new(
            opencode_settings,
            on_discovered.clone(),
            opencode_cache_path,
        )))?;
        registry.register(Box::new(cursor_adapter::CursorAdapter::new(
            on_discovered.clone(),
        )))?;
        registry.register(Box::new(grok_adapter::GrokAdapter::new(on_discovered.clone())))?;
        registry.register(Box::new(pi_adapter::PiAdapter::new(on_discovered)))?;
        Ok(registry)
    }

    pub fn register(&mut self, adapter: Box<dyn HarnessAdapter>) -> Result<(), BridgeError> {
        let descriptor = adapter.descriptor();
        if descriptor.id.trim().is_empty() {
            return Err(BridgeError::Invalid("Adapter id cannot be empty".into()));
        }
        if self.adapters.contains_key(&descriptor.id) {
            return Err(BridgeError::Invalid(format!(
                "Duplicate adapter id: {}",
                descriptor.id
            )));
        }
        self.adapters.insert(descriptor.id, adapter);
        Ok(())
    }

    fn lookup(&self, id: &str) -> Option<AdapterRef<'_>> {
        if let Some(adapter) = self.adapters.get(id) {
            return Some(AdapterRef::Builtin(adapter.as_ref()));
        }
        self.registry_agents
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(id)
            .cloned()
            .map(AdapterRef::Registry)
    }

    pub fn register_registry_agent(&self, adapter: Arc<dyn HarnessAdapter>) -> Result<(), BridgeError> {
        let id = adapter.descriptor().id;
        bridge_protocol::messages::HarnessId::parse(&id)
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        if self.adapters.contains_key(&id) || crate::acp_registry::builtin_alias(&id).is_some() {
            return Err(BridgeError::Invalid(format!(
                "{id} is a built-in agent and cannot be replaced by a registry install"
            )));
        }
        self.registry_agents
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(id, adapter);
        Ok(())
    }

    pub fn unregister_registry_agent(&self, id: &str) -> bool {
        self.registry_agents
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(id)
            .is_some()
    }

    pub fn with_registry_agent<R>(
        &self,
        id: &str,
        f: impl FnOnce(&crate::registry_acp_adapter::RegistryAcpAdapter) -> R,
    ) -> Option<R> {
        let adapter = self
            .registry_agents
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(id)
            .cloned()?;
        adapter
            .as_any()
            .downcast_ref::<crate::registry_acp_adapter::RegistryAcpAdapter>()
            .map(f)
    }

    pub fn env_var_account_driver(&self, harness: &str) -> Option<(String, String, Vec<String>)> {
        self.with_registry_agent(harness, |adapter| {
            adapter
                .env_var_auth()
                .map(|(primary, overrides)| (adapter.receipt().name.clone(), primary, overrides))
        })
        .flatten()
    }

    fn registry_snapshot(&self) -> Vec<Arc<dyn HarnessAdapter>> {
        self.registry_agents
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect()
    }

    pub fn refresh_availability(&self, id: &str) {
        if let Some(adapter) = self.lookup(id) {
            adapter.refresh_availability();
        }
    }

    pub fn refresh_model_catalogs(&self) {
        for adapter in self.adapters.values() {
            adapter.refresh_availability();
        }
        for adapter in self.registry_snapshot() {
            adapter.refresh_availability();
        }
    }

    pub fn prepare_agent_setup(&self, id: &str) -> Result<AdapterDescriptor, BridgeError> {
        let adapter = self
            .lookup(id)
            .ok_or_else(|| BridgeError::Invalid(format!("Unknown coding agent: {id}")))?;
        adapter.prepare_setup()?;
        Ok(adapter.descriptor())
    }

    pub fn descriptor(&self, id: &str) -> Option<AdapterDescriptor> {
        self.lookup(id).map(|adapter| adapter.descriptor())
    }

    pub fn descriptors(&self) -> Vec<AdapterDescriptor> {
        let mut descriptors: Vec<_> = self
            .adapters
            .values()
            .map(|adapter| adapter.descriptor())
            .chain(self.registry_snapshot().iter().map(|adapter| adapter.descriptor()))
            .collect();
        descriptors.sort_by(|a, b| a.id.cmp(&b.id));
        descriptors
    }

    pub fn start(
        &self,
        id: &str,
        request: StartRequest<'_>,
    ) -> Result<StartedAdapter, BridgeError> {
        self.start_chat(id, request, None)
    }

    pub fn start_chat(
        &self,
        id: &str,
        request: StartRequest<'_>,
        tools: Option<&ToolLaunch>,
    ) -> Result<StartedAdapter, BridgeError> {
        self.launch(self.prepare(id, LaunchPlan::chat(request, tools))?)
    }

    pub fn prewarm_chat(
        &self,
        id: &str,
        request: StartRequest<'_>,
        tools: Option<&ToolLaunch>,
    ) -> Result<Option<WarmStart>, BridgeError> {
        let prepared = self.prepare(id, LaunchPlan::chat(request, tools))?;
        let adapter = self.registered(prepared.adapter_id())?;
        adapter.prewarm_chat(prepared.start_request(), tools)
    }

    pub fn chat_fingerprint(
        &self,
        id: &str,
        request: StartRequest<'_>,
        tools: Option<&ToolLaunch>,
    ) -> Result<Option<LaunchFingerprint>, BridgeError> {
        let prepared = self.prepare(id, LaunchPlan::chat(request, tools))?;
        let adapter = self.registered(prepared.adapter_id())?;
        adapter.chat_fingerprint(prepared.start_request(), tools)
    }

    pub fn start_app_courier(&self, id: &str, request: StartRequest<'_>, permission: &str, server: &str) -> Result<StartedAdapter, BridgeError> {
        self.launch(self.prepare(id, LaunchPlan::app_courier(request, permission, server))?)
    }

    pub fn start_reviewer(&self, id: &str, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.launch(self.prepare(id, LaunchPlan::reviewer(request))?)
    }

    pub fn start_completion(&self, id: &str, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.launch(self.prepare(id, LaunchPlan::completion(request))?)
    }

    pub fn resume(
        &self,
        id: &str,
        request: ResumeRequest<'_>,
    ) -> Result<StartedAdapter, BridgeError> {
        self.resume_chat(id, request, None)
    }

    pub fn resume_chat(
        &self,
        id: &str,
        request: ResumeRequest<'_>,
        tools: Option<&ToolLaunch>,
    ) -> Result<StartedAdapter, BridgeError> {
        self.launch(self.prepare(id, LaunchPlan::resume_chat(request, tools))?)
    }

    fn registered(&self, id: &str) -> Result<AdapterRef<'_>, BridgeError> {
        self.lookup(id)
            .ok_or_else(|| BridgeError::Invalid(format!("No structured adapter is registered for {id}")))
    }

    pub fn prepare<'a>(&self, id: &str, plan: LaunchPlan<'a>) -> Result<PreparedLaunch<'a>, BridgeError> {
        let adapter = self.registered(id)?;
        let prepared = harness_lifecycle::prepare_launch(id, &*adapter, plan)?;
        adapter.prepare(&prepared)?;
        Ok(prepared)
    }

    pub fn launch(&self, prepared: PreparedLaunch<'_>) -> Result<StartedAdapter, BridgeError> {
        let adapter = self.registered(prepared.adapter_id())?;
        harness_lifecycle::start_prepared(&*adapter, prepared)
    }

    pub fn host_capabilities(&self, id: &str) -> Option<HostCapabilities> {
        let adapter = self.lookup(id)?;
        Some(adapter.host_capabilities(&adapter.descriptor()))
    }

    pub fn resolve_outcome(&self, id: &str, signal: &TerminalSignal<'_>) -> TurnOutcome {
        match self.lookup(id) {
            Some(adapter) => adapter.resolve_outcome(signal),
            None => harness_lifecycle::resolve_default(signal),
        }
    }

    pub fn cleanup(&self, id: &str, runtime: &mut dyn AdapterRuntime, reason: ShutdownReason) {
        match self.lookup(id) {
            Some(adapter) => adapter.cleanup(runtime, reason),
            None => runtime.stop(reason),
        }
    }

    pub fn supports_native_resume(&self, id: &str) -> bool {
        self.lookup(id)
            .is_some_and(|adapter| adapter.supports_native_resume())
    }

    pub fn supports_native_fork(&self, id: &str) -> bool {
        self.lookup(id)
            .is_some_and(|adapter| adapter.supports_native_fork())
    }

    pub fn supports_native_compaction(&self, id: &str) -> bool {
        self.lookup(id)
            .is_some_and(|adapter| adapter.supports_native_compaction())
    }

    pub fn supports_cross_account_continuation(&self, id: &str) -> bool {
        self.lookup(id)
            .is_some_and(|adapter| adapter.supports_cross_account_continuation())
    }

    pub fn normalize(&self, id: &str, value: &Value) -> Vec<agent::NormalizedEvent> {
        let mut events = self
            .lookup(id)
            .map(|adapter| adapter.normalize(value))
            .unwrap_or_default();
        crate::provider_failure::stamp(id, &mut events);
        events
    }

    pub fn forget_session(&self, id: &str, provider_session_id: &str) {
        if let Some(adapter) = self.lookup(id) {
            adapter.forget_session(provider_session_id);
        }
    }

    pub fn seed_usage_totals(&self, id: &str, provider_session_id: &str, usage_event: &Value) {
        if let Some(adapter) = self.lookup(id) {
            adapter.seed_usage_totals(provider_session_id, usage_event);
        }
    }

    pub fn refresh_opencode(
        &self,
        settings: opencode_adapter::OpenCodeSettings,
        directory: &str,
    ) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
        self.opencode_adapter()?.refresh(settings, directory)
    }

    pub fn opencode_settings(&self) -> Result<opencode_adapter::OpenCodeSettings, BridgeError> {
        Ok(self.opencode_adapter()?.settings())
    }

    pub fn set_opencode_provider_api_key(
        &self,
        directory: &str,
        provider_id: &str,
        api_key: &str,
    ) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
        let adapter = self.opencode_adapter()?;
        let catalog = opencode_adapter::set_provider_api_key(
            &adapter.settings(),
            directory,
            provider_id,
            api_key,
        )?;
        adapter.replace_catalog(catalog.clone());
        Ok(catalog)
    }

    pub fn remove_opencode_provider_auth(
        &self,
        directory: &str,
        provider_id: &str,
    ) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
        let adapter = self.opencode_adapter()?;
        let catalog =
            opencode_adapter::remove_provider_auth(&adapter.settings(), directory, provider_id)?;
        adapter.replace_catalog(catalog.clone());
        Ok(catalog)
    }

    fn opencode_adapter(&self) -> Result<&OpenCodeAdapter, BridgeError> {
        self.adapters
            .get("opencode")
            .and_then(|adapter| adapter.as_any().downcast_ref::<OpenCodeAdapter>())
            .ok_or_else(|| BridgeError::Invalid("OpenCode adapter is not registered".into()))
    }

    pub fn resolve_model(
        &self,
        id: &str,
        tier: CapabilityTier,
        model_hint: Option<&str>,
    ) -> Result<ModelResolution, BridgeError> {
        let descriptor = self
            .lookup(id)
            .ok_or_else(|| {
                BridgeError::Invalid(format!("No structured adapter is registered for {id}"))
            })?
            .descriptor();
        let selectable = descriptor
            .models
            .iter()
            .filter(|model| model.available && model.compatible)
            .collect::<Vec<_>>();
        let unranked = selectable
            .first()
            .is_some_and(|first| selectable.iter().all(|model| model.tier == first.tier));
        let tier_default = selectable
            .iter()
            .copied()
            .find(|model| model.tier == tier && model.default_for_tier)
            .or_else(|| selectable.iter().copied().find(|model| model.tier == tier))
            .or_else(|| {
                unranked
                    .then(|| {
                        selectable
                            .iter()
                            .copied()
                            .find(|model| model.default_for_tier)
                    })
                    .flatten()
            })
            .or_else(|| unranked.then(|| selectable.first().copied()).flatten())
            .ok_or_else(|| {
                BridgeError::Invalid(format!(
                    "Adapter {id} does not advertise a {} capability model",
                    tier.as_str()
                ))
            })?;
        let hinted = model_hint.and_then(|hint| {
            selectable
                .iter()
                .copied()
                .find(|model| model.id.eq_ignore_ascii_case(hint.trim()))
        });
        let selected = hinted
            .filter(|model| unranked || model.tier == tier)
            .unwrap_or(tier_default);
        let warning = model_hint.and_then(|hint| {
            (hinted.is_none() || hinted.is_some_and(|model| !unranked && model.tier != tier)).then(
                || {
                    format!(
                        "Model hint {hint:?} is unknown or outside tier {}; using {}",
                        tier.as_str(),
                        tier_default.id
                    )
                },
            )
        });
        Ok(ModelResolution {
            requested_tier: tier,
            actual_model: selected.id.clone(),
            warning,
        })
    }

    pub fn resolve_pinned_model(
        &self,
        id: &str,
        model: &str,
    ) -> Result<ModelResolution, BridgeError> {
        let descriptor = self
            .lookup(id)
            .ok_or_else(|| {
                BridgeError::Invalid(format!("No structured adapter is registered for {id}"))
            })?
            .descriptor();
        let tier = descriptor
            .models
            .iter()
            .find(|option| {
                option.id.eq_ignore_ascii_case(model.trim())
                    && option.available
                    && option.compatible
            })
            .map(|option| option.tier)
            .unwrap_or(CapabilityTier::Standard);
        self.resolve_model(id, tier, Some(model))
    }
}

struct OpenCodeAdapter {
    streams: Mutex<HashMap<String, agent::OpenCodeStreamState>>,
    session_roots: Mutex<HashMap<String, String>>,
    settings: RwLock<opencode_adapter::OpenCodeSettings>,
    catalog: Arc<RwLock<Option<opencode_adapter::OpenCodeCatalog>>>,
    catalog_error: Arc<RwLock<Option<String>>>,
    model_catalog: Arc<RwLock<model_catalog::ResolvedCatalog>>,
    cache_path: Option<PathBuf>,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
    refreshing: Arc<AtomicBool>,
    catalog_revision: Arc<Mutex<u64>>,
}
impl OpenCodeAdapter {
    fn new(
        settings: opencode_adapter::OpenCodeSettings,
        on_discovered: Option<Arc<dyn Fn() + Send + Sync>>,
        cache_path: Option<PathBuf>,
    ) -> Self {
        let initial_models = model_catalog::resolve(
            "opencode",
            Err("OpenCode discovery has not completed".into()),
            &[],
            cache_path.as_deref(),
            chrono::Utc::now(),
        );
        let adapter = Self {
            streams: Mutex::new(HashMap::new()),
            session_roots: Mutex::new(HashMap::new()),
            settings: RwLock::new(settings.clone()),
            catalog: Arc::new(RwLock::new(None)),
            catalog_error: Arc::new(RwLock::new(None)),
            model_catalog: Arc::new(RwLock::new(initial_models)),
            cache_path,
            notify: on_discovered,
            refreshing: Arc::new(AtomicBool::new(false)),
            catalog_revision: Arc::new(Mutex::new(0)),
        };
        adapter.refresh_catalog_with(opencode_adapter::discover);
        adapter
    }

    fn refresh_catalog_with(
        &self,
        discover: impl FnOnce(&opencode_adapter::OpenCodeSettings, &str) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> + Send + 'static,
    ) {
        if self.refreshing.swap(true, Ordering::AcqRel) { return; }
        let catalog = self.catalog.clone();
        let catalog_error = self.catalog_error.clone();
        let model_catalog = self.model_catalog.clone();
        let cache_path = self.cache_path.clone();
        let refreshing = self.refreshing.clone();
        let notify = self.notify.clone();
        let revision = self.catalog_revision.clone();
        let (generation, settings) = {
            let mut current = revision.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            *current += 1;
            *self.catalog_error.write().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
            (*current, self.settings())
        };
        let directory = std::env::current_dir()
            .ok()
            .and_then(|path| path.to_str().map(str::to_owned))
            .unwrap_or_else(|| ".".into());
        let spawned = std::thread::Builder::new()
            .name("opencode-discover".into())
            .spawn(move || {
                let discovered = discover(&settings, &directory);
                let current = revision.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if *current == generation {
                    match discovered {
                        Ok(result) => {
                            let raw_options =
                                opencode_adapter::model_options(&result, &settings.visible_models);
                            let candidates = raw_options
                                .into_iter()
                                .map(|model| CatalogCandidate {
                                    id: model.id,
                                    label: model.label,
                                    tier: model.tier,
                                    available: model.available,
                                    compatible: model.compatible,
                                    lifecycle: model.lifecycle,
                                    supported_effort_levels: model.supported_effort_levels,
                                    speed_tiers: model.speed_tiers,
                                    promotion_priority: i64::from(model.default_for_tier),
                                })
                                .collect();
                            *model_catalog.write().unwrap() = model_catalog::resolve(
                                "opencode",
                                Ok(candidates),
                                &[],
                                cache_path.as_deref(),
                                chrono::Utc::now(),
                            );
                            *catalog.write().unwrap() = Some(result);
                            *catalog_error.write().unwrap() = None;
                        }
                        Err(error) => {
                            let message = error.to_string();
                            let failed = model_catalog::resolve(
                                "opencode",
                                Err(message.clone()),
                                &[],
                                cache_path.as_deref(),
                                chrono::Utc::now(),
                            );
                            if !failed.models.is_empty() {
                                *model_catalog.write().unwrap() = failed;
                            } else {
                                let mut current = model_catalog.write().unwrap();
                                current.diagnostics.stale = true;
                                current.diagnostics.last_error = Some(message.clone());
                            }
                            *catalog_error.write().unwrap() = Some(message);
                        }
                    }
                }
                drop(current);
                refreshing.store(false, Ordering::Release);
                if let Some(notify) = notify {
                    notify();
                }
            });
        if let Err(error) = spawned {
            let current = self.catalog_revision.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if *current == generation {
                *self.catalog_error.write().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(format!("Could not check OpenCode: {error}"));
            }
            self.refreshing.store(false, Ordering::Release);
        }
    }

    fn refresh(
        &self,
        settings: opencode_adapter::OpenCodeSettings,
        directory: &str,
    ) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
        let generation = {
            let mut current = self.catalog_revision.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            *current += 1;
            *self.settings.write().unwrap() = settings.clone();
            *current
        };
        let discovered = opencode_adapter::discover(&settings, directory);
        let current = self.catalog_revision.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if *current != generation { return discovered; }
        match discovered {
            Ok(catalog) => {
                let raw_options =
                    opencode_adapter::model_options(&catalog, &settings.visible_models);
                let candidates = raw_options
                    .into_iter()
                    .map(|model| CatalogCandidate {
                        id: model.id,
                        label: model.label,
                        tier: model.tier,
                        available: model.available,
                        compatible: model.compatible,
                        lifecycle: model.lifecycle,
                        supported_effort_levels: model.supported_effort_levels,
                        speed_tiers: model.speed_tiers,
                        promotion_priority: i64::from(model.default_for_tier),
                    })
                    .collect();
                *self.model_catalog.write().unwrap() = model_catalog::resolve(
                    "opencode",
                    Ok(candidates),
                    &[],
                    self.cache_path.as_deref(),
                    chrono::Utc::now(),
                );
                *self.catalog.write().unwrap() = Some(catalog.clone());
                *self.catalog_error.write().unwrap() = None;
                Ok(catalog)
            }
            Err(error) => {
                let message = error.to_string();
                let failed = model_catalog::resolve(
                    "opencode",
                    Err(message.clone()),
                    &[],
                    self.cache_path.as_deref(),
                    chrono::Utc::now(),
                );
                if !failed.models.is_empty() {
                    *self.model_catalog.write().unwrap() = failed;
                } else {
                    let mut current = self.model_catalog.write().unwrap();
                    current.diagnostics.stale = true;
                    current.diagnostics.last_error = Some(message.clone());
                }
                *self.catalog_error.write().unwrap() = Some(message);
                Err(error)
            }
        }
    }

    fn settings(&self) -> opencode_adapter::OpenCodeSettings {
        self.settings.read().unwrap().clone()
    }

    fn ensure_model_is_selectable(&self, model: Option<&str>) -> Result<(), BridgeError> {
        let Some(model) = model else {
            return Ok(());
        };
        let selectable = self
            .descriptor()
            .models
            .into_iter()
            .any(|option| option.id == model && option.available && option.compatible);
        selectable.then_some(()).ok_or_else(|| {
            BridgeError::Invalid(format!(
                "OpenCode model {model:?} is not exposed by a connected provider or is hidden"
            ))
        })
    }

    fn replace_catalog(&self, catalog: opencode_adapter::OpenCodeCatalog) {
        let mut revision = self.catalog_revision.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        *revision += 1;
        let raw_options = opencode_adapter::model_options(
            &catalog,
            &self.settings.read().unwrap().visible_models,
        );
        let candidates = raw_options
            .into_iter()
            .map(|model| CatalogCandidate {
                id: model.id,
                label: model.label,
                tier: model.tier,
                available: model.available,
                compatible: model.compatible,
                lifecycle: model.lifecycle,
                supported_effort_levels: model.supported_effort_levels,
                speed_tiers: model.speed_tiers,
                promotion_priority: i64::from(model.default_for_tier),
            })
            .collect();
        *self.model_catalog.write().unwrap() = model_catalog::resolve(
            "opencode",
            Ok(candidates),
            &[],
            self.cache_path.as_deref(),
            chrono::Utc::now(),
        );
        *self.catalog.write().unwrap() = Some(catalog);
        *self.catalog_error.write().unwrap() = None;
    }
}
pub(crate) const OPENCODE_NO_MODELS: &str = "OpenCode has no connected provider models selected";
pub(crate) const OPENCODE_STARTING: &str = "OpenCode has not finished starting";

pub(crate) fn opencode_availability(
    runtime: &crate::agent_availability::AgentAvailability,
    models_ready: bool,
    catalog_present: bool,
    catalog_error: Option<&str>,
) -> crate::agent_availability::AgentAvailability {
    use crate::agent_availability::AgentAvailability;
    let version = runtime.version.clone();
    if runtime.unavailable_reason.is_some() {
        return runtime.clone();
    }
    if models_ready {
        AgentAvailability::ready(version)
    } else if catalog_present {
        AgentAvailability::not_ready(OPENCODE_NO_MODELS, version)
    } else if let Some(error) = catalog_error {
        AgentAvailability::not_ready(error, version)
    } else {
        AgentAvailability::not_ready(OPENCODE_STARTING, version)
    }
}

impl HarnessAdapter for OpenCodeAdapter {
    fn as_any(&self) -> &dyn Any {
        self
    }
    fn refresh_availability(&self) {
        if let Ok(executable) = opencode_adapter::resolve_executable(&self.settings()) {
            crate::binary::forget_version(&executable);
        }
        self.refresh_catalog_with(opencode_adapter::discover);
    }
    fn descriptor(&self) -> AdapterDescriptor {
        let catalog = self.catalog.read().unwrap().clone();
        let resolved_catalog = self.model_catalog.read().unwrap().clone();
        let models = resolved_catalog.models;
        let default_model = model_catalog::preselected_default(&models).map(|model| model.id.clone());
        let runtime = opencode_adapter::runtime_availability(&self.settings());
        let models_ready = models.iter().any(|model| model.available && model.compatible);
        let catalog_error = self.catalog_error.read().unwrap().clone();
        let availability = opencode_availability(&runtime, models_ready, catalog.is_some(), catalog_error.as_deref());
        AdapterDescriptor {
            id: "opencode".into(),
            label: "OpenCode".into(),
            available: availability.available(),
            auth_state: opencode_adapter::auth_state_with_catalog(catalog.as_ref()),
            version: runtime.version,
            capabilities: [
                "messages",
                "streaming",
                "reasoning",
                "plans",
                "tools",
                "commands",
                "file_changes",
                "approvals",
                "usage",
                "history",
                "interrupt",
                "briefings",
                "reviews",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect(),
            sandbox_modes: crate::opencode_adapter::sandbox_modes(),
            unavailable_kind: availability.unavailable_kind,
            unavailable_reason: availability.unavailable_reason,
            models,
            default_model,
            model_catalog: resolved_catalog.diagnostics,
        }
    }
    fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.start_chat(request, None)
    }
    fn start_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        self.ensure_model_is_selectable(request.model)?;
        let settings = self.settings();
        let started = opencode_adapter::start_chat_with_settings(request, &settings, tools)?;
        Ok(StartedAdapter {
            runtime: Box::new(started.runtime),
            reader: Box::new(started.reader),
            startup_messages: started.startup_messages,
            skills_dropped: false,
        })
    }
    fn start_app_courier(&self, request: StartRequest<'_>, permission: &str, server: &str) -> Result<StartedAdapter, BridgeError> {
        let started = opencode_adapter::start_courier_with_settings(request, &self.settings(), permission, server)?;
        Ok(StartedAdapter {
            runtime: Box::new(started.runtime), reader: Box::new(started.reader), startup_messages: started.startup_messages, skills_dropped: false,
        })
    }
    fn start_reviewer(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.ensure_model_is_selectable(request.model)?;
        let started = opencode_adapter::start_reviewer_with_settings(request, &self.settings())?;
        Ok(StartedAdapter {
            runtime: Box::new(started.runtime), reader: Box::new(started.reader), startup_messages: started.startup_messages, skills_dropped: false,
        })
    }
    fn start_completion(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.ensure_model_is_selectable(request.model)?;
        let started = opencode_adapter::start_completion_with_settings(request, &self.settings())?;
        Ok(StartedAdapter {
            runtime: Box::new(started.runtime), reader: Box::new(started.reader), startup_messages: started.startup_messages, skills_dropped: false,
        })
    }
    fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.resume_chat(request, None)
    }
    fn resume_chat(&self, request: ResumeRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        self.ensure_model_is_selectable(request.model)?;
        let settings = self.settings();
        let started = opencode_adapter::resume_chat_with_settings(request, &settings, tools)?;
        Ok(StartedAdapter {
            runtime: Box::new(started.runtime),
            reader: Box::new(started.reader),
            startup_messages: started.startup_messages,
            skills_dropped: false,
        })
    }
    fn supports_native_resume(&self) -> bool {
        self.catalog.read().unwrap().is_some()
    }
    fn supports_native_compaction(&self) -> bool {
        true
    }
    fn host_capabilities(&self, descriptor: &AdapterDescriptor) -> HostCapabilities {
        HostCapabilities {
            images: Some(true),
            ..HostCapabilities::derive(descriptor, self.supports_native_resume(), self.supports_native_fork(), self.supports_native_compaction())
        }
    }
    fn normalize(&self, value: &Value) -> Vec<agent::NormalizedEvent> {
        let properties = value.get("properties").unwrap_or(&Value::Null);
        let mut roots = self.session_roots.lock().unwrap();
        if matches!(
            value.get("type").and_then(Value::as_str),
            Some("session.created" | "session.updated")
        ) {
            let child = properties.pointer("/info/id").and_then(Value::as_str);
            let parent = properties.pointer("/info/parentID").and_then(Value::as_str);
            if let (Some(child), Some(parent)) = (child, parent) {
                let root = roots.get(parent).cloned().unwrap_or_else(|| parent.to_owned());
                roots.insert(child.to_owned(), root);
            }
        }
        let frame_type = value.get("type").and_then(Value::as_str).unwrap_or("");
        let session_key = agent::opencode_frame_session(frame_type, properties)
            .map(|id| roots.get(id).cloned().unwrap_or_else(|| id.to_owned()))
            .unwrap_or_else(|| "default".to_owned());
        drop(roots);
        let mut streams = self.streams.lock().unwrap();
        let state = streams.entry(session_key).or_default();
        agent::normalize_opencode_message_with_state(value, state)
    }
    fn forget_session(&self, provider_session_id: &str) {
        if provider_session_id == "default" {
            return;
        }
        self.streams.lock().unwrap().remove(provider_session_id);
        self.session_roots
            .lock()
            .unwrap()
            .retain(|_, root| root != provider_session_id);
    }
}

fn inferred_tier(id: &str, label: &str) -> CapabilityTier {
    let name = format!("{id} {label}").to_ascii_lowercase();
    if ["haiku", "mini", "nano", "luna", "fast"]
        .iter()
        .any(|part| name.contains(part))
    {
        CapabilityTier::Fast
    } else if ["opus", "fable", "sol", "astra", "strong", "pro", "max"]
        .iter()
        .any(|part| name.contains(part))
    {
        CapabilityTier::Strong
    } else {
        CapabilityTier::Standard
    }
}

#[derive(Debug, Clone)]
pub struct DiscoveredModel {
    pub id: String,
    pub label: String,
    pub is_default: bool,
    pub supported_effort_levels: Option<Vec<String>>,
    pub speed_tiers: Vec<crate::model::SpeedTier>,
}

const DISCOVERED_DEFAULT_PRIORITY: i64 = 1_000;

fn promoted_default_model(models: &[crate::model::ModelOption], fallback: &str) -> Option<String> {
    model_catalog::preselected_default(models.iter().filter(|model| model.available && model.compatible))
        .map(|model| model.id.clone())
        .or_else(|| Some(fallback.to_owned()))
}

fn runtime_candidates_with_fallbacks(
    models: Vec<DiscoveredModel>,
    fallbacks: &[CatalogCandidate],
) -> Vec<CatalogCandidate> {
    let candidates: Vec<CatalogCandidate> = models
        .into_iter()
        .enumerate()
        .map(|(index, model)| {
            let DiscoveredModel {
                id,
                label,
                is_default,
                supported_effort_levels,
                speed_tiers,
            } = model;
            match fallbacks.iter().find(|fallback| fallback.id == id) {
                Some(fallback) => {
                    let mut merged = fallback.clone();
                    merged.label = label;
                    if let Some(levels) = supported_effort_levels {
                        merged.supported_effort_levels = levels;
                    }
                    merged.speed_tiers = speed_tiers;
                    if is_default {
                        merged.promotion_priority = DISCOVERED_DEFAULT_PRIORITY;
                    }
                    merged
                }
                None => {
                    let mut candidate = CatalogCandidate::stable(
                        id.clone(),
                        label.clone(),
                        inferred_tier(&id, &label),
                        if is_default {
                            DISCOVERED_DEFAULT_PRIORITY
                        } else {
                            -1 - (index as i64)
                        },
                    );
                    candidate.supported_effort_levels = supported_effort_levels.unwrap_or_default();
                    candidate.speed_tiers = speed_tiers;
                    candidate
                }
            }
        })
        .collect();

    candidates
}

struct CodexAdapter {
    streams: Mutex<HashMap<String, agent::CodexStreamState>>,
    models: Arc<RwLock<model_catalog::ResolvedCatalog>>,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
    refreshing: Arc<AtomicBool>,
}

impl CodexAdapter {
    fn new(notify: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        let fallback = codex_fallback_candidates();
        let models = Arc::new(RwLock::new(model_catalog::resolve(
            "codex",
            Err("Codex discovery has not completed".into()),
            &fallback,
            None,
            chrono::Utc::now(),
        )));
        let adapter = Self {
            streams: Mutex::new(HashMap::new()),
            models,
            notify,
            refreshing: Arc::new(AtomicBool::new(false)),
        };
        adapter.refresh_availability();
        adapter
    }
}
const CODEX_CURATED_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max", "ultra"];

fn codex_fallback_model(
    id: &str,
    label: &str,
    tier: CapabilityTier,
    promotion_priority: i64,
) -> CatalogCandidate {
    let mut candidate = CatalogCandidate::stable(id, label, tier, promotion_priority);
    candidate.supported_effort_levels = CODEX_CURATED_EFFORTS.iter().map(|level| (*level).to_owned()).collect();
    candidate
}

fn codex_fallback_candidates() -> Vec<CatalogCandidate> {
    vec![
        codex_fallback_model("gpt-5.6-luna", "GPT Luna", CapabilityTier::Fast, 1),
        codex_fallback_model("gpt-5.6-terra", "GPT Terra", CapabilityTier::Standard, 1),
        codex_fallback_model("gpt-6.1-sol", "GPT-6.1 Sol", CapabilityTier::Strong, 1),
        codex_fallback_model("gpt-5.6-sol", "GPT Sol", CapabilityTier::Strong, 0),
        codex_fallback_model("gpt-5.3-codex", "GPT-5.3 Codex", CapabilityTier::Standard, 0),
    ]
}

impl HarnessAdapter for CodexAdapter {
    fn as_any(&self) -> &dyn Any {
        self
    }
    fn descriptor(&self) -> AdapterDescriptor {
        let availability = codex_adapter::availability();
        let catalog = self.models.read().unwrap().clone();
        let default_model = promoted_default_model(&catalog.models, "gpt-5.6-luna");
        AdapterDescriptor {
            id: "codex".into(),
            label: "Codex".into(),
            available: availability.available(),
            auth_state: codex_adapter::auth_state(),
            version: availability.version,
            capabilities: [
                "messages",
                "streaming",
                "reasoning",
                "plans",
                "steering",
                "tools",
                "commands",
                "file_changes",
                "approvals",
                "usage",
                "history",
                "interrupt",
                "briefings",
                "reviews",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect(),
            sandbox_modes: SandboxMode::ALL.to_vec(),
            unavailable_kind: availability.unavailable_kind,
            unavailable_reason: availability.unavailable_reason,
            models: catalog.models,
            default_model,
            model_catalog: catalog.diagnostics,
        }
    }
    fn refresh_availability(&self) {
        if let Some(executable) = codex_adapter::resolve_runtime() {
            crate::binary::forget_version(&executable);
        }
        if self.refreshing.swap(true, Ordering::AcqRel) { return; }
        let refreshing = self.refreshing.clone();
        let models = self.models.clone();
        let notify = self.notify.clone();
        thread::spawn(move || {
            let fallback = codex_fallback_candidates();
            let discovered = codex_adapter::discover_models()
                .map(|models| runtime_candidates_with_fallbacks(models, &fallback))
                .map_err(|error| error.to_string());
            let mut current = models.write().unwrap();
            if let Err(error) = &discovered {
                if current.diagnostics.source == crate::model::ModelCatalogSource::RuntimeApi {
                    current.diagnostics.stale = true;
                    current.diagnostics.last_error = Some(error.clone());
                    drop(current);
                    refreshing.store(false, Ordering::Release);
                    if let Some(notify) = notify { notify(); }
                    return;
                }
            }
            *current = model_catalog::resolve(
                "codex",
                discovered,
                &fallback,
                None,
                chrono::Utc::now(),
            );
            drop(current);
            refreshing.store(false, Ordering::Release);
            if let Some(notify) = notify {
                notify();
            }
        });
    }
    fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.start_chat(request, None)
    }
    fn start_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        let started = codex_adapter::start_chat(request, tools)?;
        Ok(StartedAdapter {
            runtime: Box::new(started.runtime),
            reader: Box::new(started.reader),
            startup_messages: started.startup_messages,
            skills_dropped: started.skills_dropped,
        })
    }
    fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.resume_chat(request, None)
    }
    fn resume_chat(&self, request: ResumeRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        let started = codex_adapter::resume_chat(request, tools)?;
        Ok(StartedAdapter {
            runtime: Box::new(started.runtime),
            reader: Box::new(started.reader),
            startup_messages: started.startup_messages,
            skills_dropped: started.skills_dropped,
        })
    }
    fn supports_native_resume(&self) -> bool {
        codex_adapter::supports_native_resume()
    }
    fn supports_native_compaction(&self) -> bool {
        codex_adapter::supports_native_compaction()
    }
    fn supports_native_fork(&self) -> bool {
        codex_adapter::supports_native_fork()
    }
    fn supports_cross_account_continuation(&self) -> bool {
        true
    }
    fn host_capabilities(&self, descriptor: &AdapterDescriptor) -> HostCapabilities {
        HostCapabilities {
            images: Some(true),
            typed_failure_codes: true,
            ..HostCapabilities::derive(descriptor, self.supports_native_resume(), self.supports_native_fork(), self.supports_native_compaction())
        }
    }
    fn resolve_outcome(&self, signal: &TerminalSignal<'_>) -> TurnOutcome {
        codex_adapter::failure::resolve_outcome_at(signal, chrono::Utc::now())
    }
    fn normalize(&self, value: &Value) -> Vec<agent::NormalizedEvent> {
        let session_key = value.get("_bridgeRootThreadId")
            .or_else(|| value.pointer("/params/threadId"))
            .and_then(Value::as_str).unwrap_or("default").to_owned();
        let mut streams = self.streams.lock().unwrap();
        agent::normalize_codex_message_with_state(value, streams.entry(session_key).or_default())
    }

    fn forget_session(&self, provider_session_id: &str) {
        if provider_session_id != "default" {
            self.streams.lock().unwrap().remove(provider_session_id);
        }
    }
}

struct ClaudeAdapter {
    streams: Mutex<HashMap<String, agent::ClaudeStreamState>>,
    models: Arc<RwLock<model_catalog::ResolvedCatalog>>,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
    refreshing: Arc<AtomicBool>,
}
impl ClaudeAdapter {
    fn new(notify: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        let fallback = claude_fallback_candidates();
        let models = Arc::new(RwLock::new(model_catalog::resolve(
            "claude",
            Err("Claude discovery has not completed".into()),
            &fallback,
            None,
            chrono::Utc::now(),
        )));
        let adapter = Self {
            streams: Mutex::new(HashMap::new()),
            models,
            notify,
            refreshing: Arc::new(AtomicBool::new(false)),
        };
        adapter.refresh_availability();
        adapter
    }
}
fn claude_fallback_candidates() -> Vec<CatalogCandidate> {
    vec![
        CatalogCandidate::stable("haiku", "Claude Haiku", CapabilityTier::Fast, 1),
        CatalogCandidate::stable("sonnet", "Claude Sonnet", CapabilityTier::Standard, 1),
        CatalogCandidate::stable("opus", "Claude Opus", CapabilityTier::Strong, 1),
    ]
}
impl HarnessAdapter for ClaudeAdapter {
    fn as_any(&self) -> &dyn Any {
        self
    }
    fn descriptor(&self) -> AdapterDescriptor {
        let availability = claude_adapter::availability();
        let catalog = self.models.read().unwrap().clone();
        let default_model = promoted_default_model(&catalog.models, claude_adapter::DEFAULT_MODEL);
        AdapterDescriptor {
            id: "claude".into(),
            label: "Claude Code".into(),
            available: availability.available(),
            auth_state: claude_adapter::auth_state(),
            version: availability.version,
            capabilities: [
                "messages",
                "streaming",
                "reasoning",
                "tools",
                "commands",
                "file_changes",
                "approvals",
                "usage",
                "interrupt",
                "briefings",
                "steering",
                "reviews",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect(),
            sandbox_modes: SandboxMode::ALL.to_vec(),
            unavailable_kind: availability.unavailable_kind,
            unavailable_reason: availability.unavailable_reason,
            models: catalog.models,
            default_model,
            model_catalog: catalog.diagnostics,
        }
    }
    fn refresh_availability(&self) {
        claude_adapter::forget_node_version();
        if self.refreshing.swap(true, Ordering::AcqRel) { return; }
        let refreshing = self.refreshing.clone();
        let models = self.models.clone();
        let notify = self.notify.clone();
        thread::spawn(move || {
            let fallback = claude_fallback_candidates();
            let discovered = claude_adapter::discover_models()
                .map(|models| runtime_candidates_with_fallbacks(models, &fallback))
                .map_err(|error| error.to_string());
            let mut current = models.write().unwrap();
            if let Err(error) = &discovered {
                if current.diagnostics.source == crate::model::ModelCatalogSource::RuntimeApi {
                    current.diagnostics.stale = true;
                    current.diagnostics.last_error = Some(error.clone());
                    drop(current);
                    refreshing.store(false, Ordering::Release);
                    if let Some(notify) = notify { notify(); }
                    return;
                }
            }
            *current = model_catalog::resolve(
                "claude",
                discovered,
                &fallback,
                None,
                chrono::Utc::now(),
            );
            drop(current);
            refreshing.store(false, Ordering::Release);
            if let Some(notify) = notify {
                notify();
            }
        });
    }
    fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.start_chat(request, None)
    }
    fn start_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        let started = claude_adapter::start_chat(request, tools)?;
        Ok(StartedAdapter {
            runtime: Box::new(started.runtime),
            reader: Box::new(started.reader),
            startup_messages: started.startup_messages,
            skills_dropped: false,
        })
    }
    fn prewarm_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<Option<WarmStart>, BridgeError> {
        let (started, fingerprint) = claude_adapter::prewarm_chat(request, tools)?;
        Ok(Some(WarmStart {
            started: StartedAdapter {
                runtime: Box::new(started.runtime),
                reader: Box::new(started.reader),
                startup_messages: started.startup_messages,
                skills_dropped: false,
            },
            fingerprint,
        }))
    }
    fn chat_fingerprint(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<Option<LaunchFingerprint>, BridgeError> {
        claude_adapter::chat_fingerprint(request, tools).map(Some)
    }
    fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.resume_chat(request, None)
    }
    fn resume_chat(&self, request: ResumeRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        let started = claude_adapter::resume_chat(request, tools)?;
        Ok(StartedAdapter {
            runtime: Box::new(started.runtime),
            reader: Box::new(started.reader),
            startup_messages: started.startup_messages,
            skills_dropped: false,
        })
    }
    fn supports_native_resume(&self) -> bool {
        claude_adapter::supports_native_resume()
    }
    fn supports_native_compaction(&self) -> bool {
        true
    }
    fn supports_cross_account_continuation(&self) -> bool {
        true
    }
    fn host_capabilities(&self, descriptor: &AdapterDescriptor) -> HostCapabilities {
        HostCapabilities {
            images: Some(true),
            typed_failure_codes: true,
            ..HostCapabilities::derive(descriptor, self.supports_native_resume(), self.supports_native_fork(), self.supports_native_compaction())
        }
    }
    fn resolve_outcome(&self, signal: &TerminalSignal<'_>) -> TurnOutcome {
        claude_adapter::failure::resolve_outcome_at(signal, chrono::Utc::now())
    }
    fn normalize(&self, value: &Value) -> Vec<agent::NormalizedEvent> {
        let session_key = value
            .get("session_id")
            .and_then(Value::as_str)
            .unwrap_or("default")
            .to_owned();
        let mut streams = self.streams.lock().unwrap();
        let state = streams.entry(session_key).or_default();
        agent::normalize_claude_message_with_state(value, state)
    }
    fn forget_session(&self, provider_session_id: &str) {
        if provider_session_id == "default" {
            return;
        }
        self.streams.lock().unwrap().remove(provider_session_id);
    }
    fn seed_usage_totals(&self, provider_session_id: &str, usage_event: &Value) {
        let Some(seed) = agent::claude_usage_seed(usage_event, provider_session_id) else {
            return;
        };
        self.streams
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entry(provider_session_id.to_owned())
            .or_default()
            .seed_usage_totals(seed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_requests_carry_the_bridge_session_into_launches() {
        let request = ResumeRequest {
            session_id: Some("chat-1"),
            provider_session_id: "provider-thread",
            fork: true,
            cwd: "/tmp/chat",
            model: Some("m"),
            effort: None,
            speed: None,
            instructions: None,
            write_mode: Some(WriteMode::Full),
            read_only_sandbox: None,
            briefing: None,
            interactive: true,
            account: None,
            on_progress: None,
        };
        let start = request.as_start();
        assert_eq!(start.session_id, Some("chat-1"));
        assert!(start.interactive);
        assert_eq!((start.cwd, start.model, start.write_mode), ("/tmp/chat", Some("m"), Some(WriteMode::Full)));
        crate::notes::tool::serve_listener().unwrap();
        let env = crate::notes::tool::launch_env(start.session_id.unwrap());
        assert!(env.iter().any(|(key, value)| key == crate::notes::tool::ENV_URL && value.ends_with("/chat-1")));
        for source in [include_str!("claude_adapter.rs"), include_str!("codex_adapter.rs"), include_str!("opencode_adapter.rs")] {
            let resume = &source[source.find("pub fn resume").expect("a resume entry point")..];
            let body = &resume[..resume.find("\n}\n").unwrap()];
            assert!(body.contains("request.as_start()"), "{body}");
        }
    }
    use crate::model::ModelCatalogDiagnostics;

    fn descriptor_completes_during_catalog_refresh(
        make_adapter: impl FnOnce(Arc<RwLock<model_catalog::ResolvedCatalog>>) -> Box<dyn HarnessAdapter>,
    ) {
        let candidates = (0..model_catalog::MAX_CATALOG_ENTRIES)
            .map(|index| CatalogCandidate::stable(
                format!("test-model-{index}"),
                format!("Test model {index}"),
                CapabilityTier::Standard,
                index as i64,
            ))
            .collect();
        let models = Arc::new(RwLock::new(model_catalog::resolve(
            "test", Ok(candidates), &[], None, chrono::Utc::now(),
        )));
        let adapter = make_adapter(models.clone());
        let stop = Arc::new(AtomicBool::new(false));
        let start = Arc::new(std::sync::Barrier::new(2));
        let writer = {
            let stop = stop.clone();
            let start = start.clone();
            thread::spawn(move || {
                start.wait();
                let mut generation = 0;
                while !stop.load(Ordering::Acquire) {
                    {
                        let mut current = models.write().unwrap();
                        let label = generation.to_string();
                        current.models[0].label = label.clone();
                        current.diagnostics.last_error = Some(label);
                    }
                    generation += 1;
                    thread::yield_now();
                }
            })
        };
        let (done, completed) = std::sync::mpsc::channel();
        let reader = thread::spawn(move || {
            start.wait();
            for _ in 0..64 {
                let descriptor = adapter.descriptor();
                assert_eq!(descriptor.models.len(), model_catalog::MAX_CATALOG_ENTRIES);
                assert!(descriptor.models.iter().any(|model| {
                    Some(&model.id) == descriptor.default_model.as_ref()
                }));
                if let Some(generation) = descriptor.model_catalog.last_error {
                    assert_eq!(descriptor.models[0].label, generation);
                }
            }
            done.send(()).unwrap();
        });
        let result = completed.recv_timeout(Duration::from_secs(30));
        stop.store(true, Ordering::Release);
        result.expect("descriptor reads must complete while the catalog is refreshed");
        reader.join().unwrap();
        writer.join().unwrap();
    }

    #[test]
    fn a_provider_with_no_compaction_command_says_so_at_the_seam() {
        struct Bare;
        impl AdapterRuntime for Bare {
            fn process_id(&self) -> u32 { 0 }
            fn provider_session_id(&self) -> &str { "s" }
            fn current_turn(&self) -> Arc<Mutex<Option<String>>> { Arc::new(Mutex::new(None)) }
            fn send_turn(&self, _text: &str) -> Result<(), BridgeError> { Ok(()) }
            fn interrupt(&self) -> Result<(), BridgeError> { Ok(()) }
            fn respond(&self, _request_id: Value, _decision: &str) -> Result<(), BridgeError> { Ok(()) }
            fn stop(&mut self, _reason: ShutdownReason) {}
        }
        let bare = Bare;
        assert_eq!(bare.native_compaction(), NativeCompaction::Unsupported);
        assert!(!bare.native_compaction().is_supported());
        assert!(!bare.native_compaction().accepts_focus());
        assert!(bare.compact_native(None).is_err());
        assert!(bare.compact_native(Some("the failing test")).is_err());
        assert!(bare.call_tool("c1", "mcp__s__t", &serde_json::json!({})).is_err());
    }

    #[test]
    fn the_static_capability_defaults_to_no_command() {
        struct Bare;
        impl HarnessAdapter for Bare {
            fn as_any(&self) -> &dyn Any {
                self
            }
            fn descriptor(&self) -> AdapterDescriptor {
                AdapterDescriptor {
                    sandbox_modes: crate::model::SandboxMode::ALL.to_vec(),
                    id: "bare".into(),
                    label: "Bare".into(),
                    available: true,
                    auth_state: crate::model::AuthState::Unknown,
                    version: Some("1".into()),
                    capabilities: vec!["messages".into()],
                    unavailable_kind: None,
                    unavailable_reason: None,
                    models: vec![],
                    default_model: None,
                    model_catalog: ModelCatalogDiagnostics::curated(),
                }
            }
            fn start(&self, _request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
                Err(BridgeError::Invalid("not launched".into()))
            }
            fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
                Err(BridgeError::Invalid("not resumed".into()))
            }
            fn supports_native_resume(&self) -> bool {
                false
            }
            fn normalize(&self, _value: &Value) -> Vec<agent::NormalizedEvent> {
                vec![]
            }
        }
        assert!(!Bare.supports_native_compaction());
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(Bare)).unwrap();
        assert!(!registry.supports_native_compaction("bare"));
        assert!(
            !registry.supports_native_compaction("not-registered"),
            "an unknown harness answers no rather than panicking"
        );
    }

    #[test]
    fn a_resume_onto_another_session_is_refused_and_stopped() {
        struct Drifting { reports: &'static str, stopped: Arc<AtomicBool> }
        impl AdapterRuntime for Drifting {
            fn process_id(&self) -> u32 { 0 }
            fn provider_session_id(&self) -> &str { self.reports }
            fn current_turn(&self) -> Arc<Mutex<Option<String>>> { Arc::new(Mutex::new(None)) }
            fn send_turn(&self, _text: &str) -> Result<(), BridgeError> { Ok(()) }
            fn interrupt(&self) -> Result<(), BridgeError> { Ok(()) }
            fn respond(&self, _request_id: Value, _decision: &str) -> Result<(), BridgeError> { Ok(()) }
            fn stop(&mut self, _reason: ShutdownReason) { self.stopped.store(true, Ordering::SeqCst); }
        }
        struct Resumer { reports: &'static str, stopped: Arc<AtomicBool> }
        impl HarnessAdapter for Resumer {
            fn as_any(&self) -> &dyn Any { self }
            fn descriptor(&self) -> AdapterDescriptor {
                AdapterDescriptor {
                    sandbox_modes: crate::model::SandboxMode::ALL.to_vec(),
                    id: "claude".into(),
                    label: "Resumer".into(),
                    available: true,
                    auth_state: crate::model::AuthState::Unknown,
                    version: Some("1".into()),
                    capabilities: vec!["messages".into()],
                    unavailable_kind: None,
                    unavailable_reason: None,
                    models: vec![],
                    default_model: None,
                    model_catalog: ModelCatalogDiagnostics::curated(),
                }
            }
            fn start(&self, _request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
                Err(BridgeError::Invalid("not launched".into()))
            }
            fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
                Ok(StartedAdapter {
                    runtime: Box::new(Drifting { reports: self.reports, stopped: self.stopped.clone() }),
                    reader: Box::new(std::io::Cursor::new(Vec::new())),
                    startup_messages: vec![],
                    skills_dropped: false,
                })
            }
            fn supports_native_resume(&self) -> bool { true }
            fn normalize(&self, _value: &Value) -> Vec<agent::NormalizedEvent> { vec![] }
        }
        let resume = |reports: &'static str, fork: bool| {
            let stopped = Arc::new(AtomicBool::new(false));
            let mut registry = AdapterRegistry::empty();
            registry.register(Box::new(Resumer { reports, stopped: stopped.clone() })).unwrap();
            let result = registry.resume("claude", ResumeRequest {
                session_id: None,
                provider_session_id: "wanted",
                fork,
                cwd: "/tmp",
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
            });
            (result.map(|started| started.runtime.provider_session_id().to_owned()), stopped.load(Ordering::SeqCst))
        };

        let (result, stopped) = resume("someone-else", false);
        let error = result.unwrap_err().to_string();
        assert!(error.contains("someone-else") && error.contains("wanted"), "{error}");
        assert!(stopped, "the process that came up on the wrong session is stopped");

        let (result, stopped) = resume("wanted", false);
        assert_eq!((result.unwrap(), stopped), ("wanted".to_owned(), false));
        let (result, stopped) = resume("", false);
        assert_eq!((result.unwrap(), stopped), (String::new(), false), "an id reported later is not a mismatch");
    }

    struct PlainAdapter {
        calls: Arc<Mutex<Vec<String>>>,
    }

    impl HarnessAdapter for PlainAdapter {
        fn as_any(&self) -> &dyn Any { self }
        fn descriptor(&self) -> AdapterDescriptor {
            AdapterDescriptor {
                sandbox_modes: vec![crate::model::SandboxMode::WorkspaceWrite],
                id: "claude".into(),
                label: "Plain".into(),
                available: true,
                auth_state: crate::model::AuthState::Unknown,
                version: Some("1".into()),
                capabilities: vec!["messages".into()],
                unavailable_kind: None,
                unavailable_reason: None,
                models: vec![],
                default_model: None,
                model_catalog: ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            let call = format!("start {:?} {} {:?} {}", request.session_id, request.cwd, request.instructions, request.interactive);
            self.calls.lock().unwrap().push(call);
            Err(BridgeError::Invalid("plain start".into()))
        }
        fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            let call = format!("resume {:?} {} {} {}", request.session_id, request.provider_session_id, request.fork, request.interactive);
            self.calls.lock().unwrap().push(call);
            Err(BridgeError::Invalid("plain resume".into()))
        }
        fn supports_native_resume(&self) -> bool { true }
        fn supports_native_fork(&self) -> bool { true }
        fn normalize(&self, _value: &Value) -> Vec<agent::NormalizedEvent> { vec![] }
    }

    fn plain_start<'a>(write_mode: Option<WriteMode>) -> StartRequest<'a> {
        StartRequest {
            session_id: Some("chat-1"),
            cwd: "/tmp/chat",
            model: None,
            effort: None,
            speed: None,
            instructions: Some("system"),
            write_mode,
            read_only_sandbox: None,
            briefing: None,
            interactive: true,
            account: None,
            on_progress: None,
        }
    }

    fn plain_resume<'a>(fork: bool) -> ResumeRequest<'a> {
        ResumeRequest {
            session_id: Some("chat-1"),
            provider_session_id: "thread-1",
            fork,
            cwd: "/tmp/chat",
            model: None,
            effort: None,
            speed: None,
            instructions: Some("system"),
            write_mode: None,
            read_only_sandbox: None,
            briefing: None,
            interactive: true,
            account: None,
            on_progress: None,
        }
    }

    #[test]
    fn the_default_start_chat_and_resume_chat_ignore_the_tool_launch() {
        let tools = ToolLaunch {
            revision: 3,
            harness: "claude".into(),
            servers_off: vec!["github".into()],
            codex_apps_off: false,
            claude_skills: Some(vec![]),
            codex_skills_off: vec![],
            effective_hash: "hash".into(),
            stored_hash: "hash".into(),
            connectors_off: false,
        };
        let calls = Arc::new(Mutex::new(Vec::new()));
        let plain = PlainAdapter { calls: calls.clone() };
        let error = |result: Result<StartedAdapter, BridgeError>| result.err().map(|error| error.to_string());
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(PlainAdapter { calls: calls.clone() })).unwrap();

        let with_tools = [
            error(plain.start_chat(plain_start(None), Some(&tools))),
            error(plain.resume_chat(plain_resume(false), Some(&tools))),
            error(registry.start_chat("claude", plain_start(None), Some(&tools))),
            error(registry.resume_chat("claude", plain_resume(true), Some(&tools))),
        ];
        let recorded = std::mem::take(&mut *calls.lock().unwrap());
        let without = [
            error(plain.start(plain_start(None))),
            error(plain.resume(plain_resume(false))),
            error(registry.start("claude", plain_start(None))),
            error(registry.resume("claude", plain_resume(true))),
        ];
        assert_eq!(with_tools, without);
        assert_eq!(*calls.lock().unwrap(), recorded);
        assert_eq!(
            recorded,
            [
                "start Some(\"chat-1\") /tmp/chat Some(\"system\") true",
                "resume Some(\"chat-1\") thread-1 false true",
                "start Some(\"chat-1\") /tmp/chat Some(\"system\") true",
                "resume Some(\"chat-1\") thread-1 true true",
            ]
        );
        assert_eq!(with_tools[0].as_deref(), Some("plain start"));
        assert_eq!(with_tools[3].as_deref(), Some("plain resume"));

        calls.lock().unwrap().clear();
        let refusal = error(registry.start_chat("claude", plain_start(Some(WriteMode::Full)), Some(&tools))).unwrap();
        assert!(refusal.contains("cannot enforce"), "{refusal}");
        assert!(calls.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    fn availability_opencode(executable: &std::path::Path) -> OpenCodeAdapter {
        OpenCodeAdapter {
            streams: Mutex::new(HashMap::new()),
            session_roots: Mutex::new(HashMap::new()),
            settings: RwLock::new(opencode_adapter::OpenCodeSettings {
                executable_path: Some(executable.to_string_lossy().into_owned()),
                visible_models: vec![],
            }),
            catalog: Arc::new(RwLock::new(None)),
            catalog_error: Arc::new(RwLock::new(None)),
            model_catalog: Arc::new(RwLock::new(model_catalog::resolve(
                "opencode", Ok(vec![CatalogCandidate::stable("provider/model", "Model", CapabilityTier::Standard, 1)]),
                &[], None, chrono::Utc::now(),
            ))),
            cache_path: None,
            notify: None,
            refreshing: Arc::new(AtomicBool::new(false)),
            catalog_revision: Arc::new(Mutex::new(0)),
        }
    }

    #[cfg(unix)]
    #[test]
    fn check_again_observes_upgrades_behind_an_unchanged_launcher() {
        let dir = tempfile::tempdir().unwrap();
        let answer = dir.path().join("answer");
        let executable = dir.path().join("opencode");
        crate::test_exec::write_executable(&executable, format!("#!/bin/sh\ncat '{}'\n", answer.display())).unwrap();
        std::fs::write(&answer, "1.0.0\n").unwrap();
        let adapter = availability_opencode(&executable);
        assert!(!adapter.descriptor().available);
        std::fs::write(&answer, "2.1.1\n").unwrap();
        adapter.refreshing.store(true, Ordering::Release);
        adapter.refresh_availability();
        let descriptor = adapter.descriptor();
        assert!(descriptor.available, "{:?}", descriptor.unavailable_reason);
        assert_eq!(descriptor.version.as_deref(), Some("2.1.1"));
    }

    #[cfg(unix)]
    #[test]
    fn opencode_descriptor_reports_the_launching_runtime_not_the_cached_catalog() {
        let dir = tempfile::tempdir().unwrap();
        let executable = crate::agent_availability::tests::script(dir.path(), "opencode", "1.0.0", 0);
        let adapter = availability_opencode(&executable);
        *adapter.catalog.write().unwrap() = Some(opencode_adapter::OpenCodeCatalog {
            executable_path: executable.display().to_string(), version: "2.1.1".into(), providers: vec![],
        });
        let descriptor = adapter.descriptor();
        assert!(!descriptor.available);
        assert_eq!(descriptor.version.as_deref(), Some("1.0.0"));
        std::fs::remove_file(&executable).unwrap();
        assert_eq!(adapter.descriptor().version, None, "a missing runtime has no observed version");
    }

    #[cfg(unix)]
    #[test]
    fn opencode_catalog_refresh_recovers_and_notifies_after_a_failed_start() {
        let dir = tempfile::tempdir().unwrap();
        let executable = crate::agent_availability::tests::script(dir.path(), "opencode", "2.1.1", 0);
        let mut adapter = availability_opencode(&executable);
        *adapter.model_catalog.write().unwrap() = model_catalog::resolve(
            "opencode", Err("old discovery failed".into()), &[], None, chrono::Utc::now(),
        );
        *adapter.catalog_error.write().unwrap() = Some("old discovery failed".into());
        let (notify, notified) = std::sync::mpsc::channel();
        adapter.notify = Some(Arc::new(move || { notify.send(()).unwrap(); }));
        assert!(!adapter.descriptor().available);
        let (release, released) = std::sync::mpsc::channel();
        adapter.refresh_catalog_with(move |settings, _| {
            released.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            Ok(serde_json::from_value(serde_json::json!({
                "executablePath": settings.executable_path, "version": "2.1.1",
                "providers": [{ "id": "provider", "name": "Provider", "connected": true,
                    "source": "api", "environmentVariables": [], "defaultModel": "model", "authMethods": [],
                    "models": [{ "id": "provider/model", "providerId": "provider", "modelId": "model", "label": "Model",
                        "reasoning": false, "toolCall": true, "attachment": false }]
                }]
            })).unwrap())
        });
        assert_eq!(adapter.descriptor().unavailable_reason.as_deref(), Some(OPENCODE_STARTING));
        adapter.refresh_catalog_with(|_, _| panic!("concurrent refresh must be coalesced"));
        release.send(()).unwrap();
        notified.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        let descriptor = adapter.descriptor();
        assert!(descriptor.available, "{:?}", descriptor.unavailable_reason);
        assert_eq!(descriptor.auth_state, crate::model::AuthState::SignedIn);
        assert_eq!(descriptor.models[0].id, "provider/model");
        adapter.refresh_catalog_with(|_, _| Err(BridgeError::Invalid("transient failure".into())));
        notified.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert!(adapter.descriptor().available);
        assert_eq!(adapter.catalog_error.read().unwrap().as_deref(), Some("transient failure"));
        crate::agent_availability::tests::script(dir.path(), "opencode", "1.0.0", 0);
        adapter.refresh_availability();
        notified.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert_eq!(adapter.catalog_error.read().unwrap().as_deref(), Some(opencode_adapter::incompatible_version_message("1.0.0").as_str()));
    }

    #[cfg(unix)]
    #[test]
    fn late_opencode_discovery_cannot_overwrite_a_newer_provider_catalog() {
        for fail in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let executable = crate::agent_availability::tests::script(dir.path(), "opencode", "2.1.1", 0);
            let mut adapter = availability_opencode(&executable);
            let (notify, notified) = std::sync::mpsc::channel();
            adapter.notify = Some(Arc::new(move || { notify.send(()).unwrap(); }));
            let (release, released) = std::sync::mpsc::channel();
            adapter.refresh_catalog_with(move |settings, _| {
                released.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
                if fail { return Err(BridgeError::Invalid("stale error".into())); }
                Ok(opencode_adapter::OpenCodeCatalog {
                    executable_path: settings.executable_path.clone().unwrap(), version: "old".into(), providers: vec![],
                })
            });
            adapter.replace_catalog(opencode_adapter::OpenCodeCatalog {
                executable_path: executable.display().to_string(), version: "new".into(), providers: vec![],
            });
            release.send(()).unwrap();
            notified.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            assert_eq!(adapter.catalog.read().unwrap().as_ref().unwrap().version, "new");
            assert!(adapter.catalog_error.read().unwrap().is_none());
        }
    }

    struct OldCodexAdapter {
        calls: Arc<Mutex<Vec<String>>>,
    }

    impl HarnessAdapter for OldCodexAdapter {
        fn as_any(&self) -> &dyn Any { self }
        fn descriptor(&self) -> AdapterDescriptor {
            AdapterDescriptor {
                sandbox_modes: vec![crate::model::SandboxMode::WorkspaceWrite],
                id: "codex".into(),
                label: "Codex".into(),
                available: false,
                auth_state: crate::model::AuthState::SignedIn,
                version: Some("codex-cli 0.150.0".into()),
                capabilities: vec!["messages".into()],
                unavailable_kind: Some(crate::model::UnavailableKind::CannotStart),
                unavailable_reason: Some(crate::codex_adapter::incompatible_version_message("codex-cli 0.150.0")),
                models: vec![],
                default_model: None,
                model_catalog: ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(&self, _request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            self.calls.lock().unwrap().push("start".into());
            Err(BridgeError::Invalid("started anyway".into()))
        }
        fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            self.calls.lock().unwrap().push("resume".into());
            Err(BridgeError::Invalid("resumed anyway".into()))
        }
        fn supports_native_resume(&self) -> bool { true }
        fn normalize(&self, _value: &Value) -> Vec<agent::NormalizedEvent> { vec![] }
    }

    #[cfg(unix)]
    #[test]
    fn check_again_reads_a_failed_opencode_version_again() {
        let dir = tempfile::tempdir().unwrap();
        let answer = dir.path().join("answer");
        let executable = dir.path().join("opencode");
        crate::test_exec::write_executable(&executable, format!("#!/bin/sh\ncat '{}' || exit 1\n", answer.display())).unwrap();
        let adapter = availability_opencode(&executable);
        adapter.refreshing.store(true, Ordering::Release);
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(adapter)).unwrap();
        let descriptor = |registry: &AdapterRegistry| registry.descriptors().into_iter().find(|d| d.id == "opencode").unwrap();
        let reason = |registry: &AdapterRegistry| descriptor(registry).unavailable_reason;

        let unreadable = opencode_adapter::unreadable_version_message(&executable);
        assert_eq!(reason(&registry).as_deref(), Some(unreadable.as_str()));
        assert_eq!(descriptor(&registry).unavailable_kind, Some(crate::model::UnavailableKind::CannotStart));
        std::fs::write(&answer, "1.0.0\n").unwrap();
        registry.refresh_model_catalogs();
        assert_eq!(
            reason(&registry).as_deref(),
            Some(opencode_adapter::incompatible_version_message("1.0.0").as_str()),
        );
        assert_eq!(descriptor(&registry).unavailable_kind, Some(crate::model::UnavailableKind::CannotStart));
    }

    #[cfg(unix)]
    #[test]
    fn an_opencode_descriptor_is_not_ready_until_a_model_is_usable() {
        use crate::model::UnavailableKind;
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("opencode");
        crate::test_exec::write_executable(&executable, "#!/bin/sh\necho 1.18.3\n").unwrap();
        crate::binary::forget_version(&executable);
        let adapter = availability_opencode(&executable);
        *adapter.model_catalog.write().unwrap() = model_catalog::ResolvedCatalog {
            models: vec![],
            diagnostics: ModelCatalogDiagnostics::curated(),
        };

        let starting = adapter.descriptor();
        assert!(!starting.available);
        assert_eq!(starting.unavailable_reason.as_deref(), Some(OPENCODE_STARTING));
        assert_eq!(starting.unavailable_kind, Some(UnavailableKind::NotReady));

        *adapter.catalog.write().unwrap() = Some(opencode_adapter::OpenCodeCatalog {
            executable_path: executable.to_string_lossy().into_owned(),
            version: "1.18.3".into(),
            providers: vec![],
        });
        let no_models = adapter.descriptor();
        assert_eq!(no_models.unavailable_reason.as_deref(), Some(OPENCODE_NO_MODELS));
        assert_eq!(no_models.unavailable_kind, Some(UnavailableKind::NotReady));

        let model: crate::model::ModelOption = serde_json::from_value(serde_json::json!({
            "id": "provider/model", "label": "Model", "tier": "standard", "defaultForTier": true, "supportedEffortLevels": []
        }))
        .unwrap();
        adapter.model_catalog.write().unwrap().models = vec![model];
        let ready = adapter.descriptor();
        assert!(ready.available, "{:?}", ready.unavailable_reason);
        assert_eq!(ready.unavailable_reason, None);
        assert_eq!(ready.unavailable_kind, None);
    }

    #[test]
    fn a_refused_start_carries_the_adapter_sentence_unchanged() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(OldCodexAdapter { calls: calls.clone() })).unwrap();
        let error = |result: Result<StartedAdapter, BridgeError>| result.err().map(|error| error.to_string());
        let sentence = Some(crate::codex_adapter::incompatible_version_message("codex-cli 0.150.0"));
        assert_eq!(sentence.as_deref(), Some("Codex codex-cli 0.150.0 is incompatible with Bridge. Upgrade to Codex 0.153.4 or newer."));
        assert_eq!(error(registry.start("codex", plain_start(None))), sentence);
        assert_eq!(error(registry.start_chat("codex", plain_start(None), None)), sentence);
        assert_eq!(error(registry.start_reviewer("codex", plain_start(None))), sentence);
        assert_eq!(error(registry.start_completion("codex", plain_start(None))), sentence);
        assert!(calls.lock().unwrap().is_empty(), "an unavailable agent was started");
    }

    #[test]
    fn only_a_focus_accepting_harness_reports_that_it_takes_one() {
        assert!(NativeCompaction::WithFocus.is_supported());
        assert!(NativeCompaction::WithFocus.accepts_focus());
        assert!(NativeCompaction::WholeConversation.is_supported());
        assert!(
            !NativeCompaction::WholeConversation.accepts_focus(),
            "a whole-conversation harness must not claim a focus it cannot honour"
        );
    }

    #[test]
    fn codex_descriptors_complete_during_catalog_refresh() {
        descriptor_completes_during_catalog_refresh(|models| Box::new(CodexAdapter {
            streams: Mutex::new(HashMap::new()),
            models,
            notify: None,
            refreshing: Arc::new(AtomicBool::new(false)),
        }));
    }

    #[test]
    fn claude_descriptors_complete_during_catalog_refresh() {
        descriptor_completes_during_catalog_refresh(|models| Box::new(ClaudeAdapter {
            streams: Mutex::new(HashMap::new()),
            models,
            notify: None,
            refreshing: Arc::new(AtomicBool::new(false)),
        }));
    }

    #[test]
    fn the_claude_seed_sets_totals_only_once_and_other_adapters_ignore_it() {
        let models = |id: &str| Arc::new(RwLock::new(model_catalog::resolve(id, Err("not discovered".into()), &[], None, chrono::Utc::now())));
        let claude = ClaudeAdapter { streams: Mutex::new(HashMap::new()), models: models("claude"), notify: None, refreshing: Arc::new(AtomicBool::new(false)) };
        let result = |input: i64, cost: f64| serde_json::json!({
            "type": "result", "subtype": "success", "session_id": "s", "usage": {"input_tokens": 1},
            "total_cost_usd": cost, "modelUsage": {"m": {"inputTokens": input, "costUSD": cost}}
        });
        let stored = |input: i64, cost: f64| serde_json::json!({
            "data": {"usage": {"input_tokens": 1}, "totalCostUsd": cost, "modelUsage": {"m": {"inputTokens": input, "costUSD": cost}}},
            "providerMeta": {"adapter": "claude"}
        });
        let share = |events: Vec<agent::NormalizedEvent>| {
            let data = events.into_iter().find(|event| event.kind == "usage.updated").unwrap().data;
            (data["modelUsage"]["m"]["inputTokens"].as_i64().unwrap(), data["totalCostUsd"].as_f64().unwrap())
        };
        claude.seed_usage_totals("s", &stored(100, 1.0));
        claude.seed_usage_totals("s", &stored(500, 5.0));
        let (tokens, cost) = share(claude.normalize(&result(130, 1.25)));
        assert_eq!(tokens, 30);
        assert!((cost - 0.25).abs() < 1e-9, "{cost}");
        claude.seed_usage_totals("s", &stored(10, 0.1));
        let (tokens, cost) = share(claude.normalize(&result(150, 1.5)));
        assert_eq!(tokens, 20);
        assert!((cost - 0.25).abs() < 1e-9, "{cost}");
        claude.seed_usage_totals("t", &serde_json::json!({"data": {"totalCostUsd": 1.0}, "providerMeta": {"adapter": "codex"}}));
        assert!(!claude.streams.lock().unwrap().contains_key("t"));

        let codex = CodexAdapter { streams: Mutex::new(HashMap::new()), models: models("codex"), notify: None, refreshing: Arc::new(AtomicBool::new(false)) };
        codex.seed_usage_totals("s", &stored(100, 1.0));
        assert!(codex.streams.lock().unwrap().is_empty());
        let opencode = OpenCodeAdapter {
            streams: Mutex::new(HashMap::new()),
            session_roots: Mutex::new(HashMap::new()),
            settings: RwLock::new(Default::default()),
            catalog: Arc::new(RwLock::new(None)),
            catalog_error: Arc::new(RwLock::new(None)),
            model_catalog: models("opencode"),
            cache_path: None,
            notify: None,
            refreshing: Arc::new(AtomicBool::new(false)),
            catalog_revision: Arc::new(Mutex::new(0)),
        };
        opencode.seed_usage_totals("s", &stored(100, 1.0));
        assert!(opencode.streams.lock().unwrap().is_empty());
    }

    fn discovered(id: &str, label: &str) -> DiscoveredModel {
        DiscoveredModel {
            id: id.into(),
            label: label.into(),
            is_default: false,
            supported_effort_levels: Some(Vec::new()),
            speed_tiers: Vec::new(),
        }
    }

    #[test]
    fn launch_effort_cannot_leak_from_a_different_model() {
        let mut descriptor = Fake.descriptor();
        let mut candidate = CatalogCandidate::stable("test-model", "Test", CapabilityTier::Standard, 1);
        candidate.supported_effort_levels = vec!["ultra".into()];
        descriptor.models = model_catalog::normalize(crate::model::ModelCatalogSource::RuntimeApi, [candidate]);
        let id = descriptor.models[0].id.as_str();
        assert_eq!(supported_model_effort(&descriptor, Some(id), Some("ultra")), Some("ultra"));
        assert_eq!(supported_model_effort(&descriptor, Some(id), Some("high")), None);
        assert_eq!(supported_model_effort(&descriptor, Some("retired"), Some("ultra")), None);
    }

    #[test]
    fn runtime_catalog_excludes_fallback_only_models() {
        let fallback = claude_fallback_candidates();
        let candidates = runtime_candidates_with_fallbacks(
            vec![discovered("claude-fable-5-1", "Claude Fable 5.1 Latest")],
            &fallback,
        );

        assert!(candidates.iter().any(|model| {
            model.id == "claude-fable-5-1" && model.label == "Claude Fable 5.1 Latest"
        }));
        assert_eq!(candidates.len(), 1);
    }

    #[test]
    fn canonical_duplicates_collapse_without_hiding_other_releases() {
        let candidates = runtime_candidates_with_fallbacks(vec![
            discovered("claude-opus-5", "Opus 5"),
            discovered("claude-opus-5", "Opus 5"),
            discovered("claude-opus-4-8", "Opus 4.8"),
        ], &claude_fallback_candidates());
        let models = model_catalog::normalize(crate::model::ModelCatalogSource::RuntimeApi, candidates);
        assert_eq!(models.len(), 2);
        assert!(models.iter().any(|model| model.id == "claude-opus-5"));
        assert!(models.iter().any(|model| model.id == "claude-opus-4-8"));
    }

    fn tier_defaults(models: &[crate::model::ModelOption]) -> Vec<&str> {
        let mut defaults = models
            .iter()
            .filter(|model| model.default_for_tier)
            .map(|model| model.id.as_str())
            .collect::<Vec<_>>();
        defaults.sort_unstable();
        defaults
    }

    #[test]
    fn claude_sdk_catalogue_lists_newest_first() {
        let line = r#"{"models":[
            {"value":"default","resolvedModel":"claude-opus-5-5","displayName":"Default (recommended)","description":"Opus 5.5 · Best for everyday, complex tasks"},
            {"value":"fable","resolvedModel":"claude-fable-5-2","displayName":"Fable 5.2","description":"For your toughest challenges"},
            {"value":"haiku","resolvedModel":"claude-haiku-5-5","displayName":"Haiku 5.5","description":"Fastest for quick answers"},
            {"value":"claude-fable-5-1","displayName":"Fable 5.1"},
            {"value":"claude-opus-4-6","displayName":"Opus 4.6"},
            {"value":"claude-opus-4-7","displayName":"Opus 4.7"},
            {"value":"claude-opus-4-8","displayName":"Opus 4.8"},
            {"value":"claude-opus-5","displayName":"Opus 5"}
        ]}"#
        .replace('\n', "");
        let discovered = claude_adapter::parse_discovered_models(&line).unwrap();
        let resolved = model_catalog::resolve(
            "claude",
            Ok(runtime_candidates_with_fallbacks(discovered, &claude_fallback_candidates())),
            &claude_fallback_candidates(),
            None,
            chrono::Utc::now(),
        );
        let labels = resolved.models.iter().map(|model| model.label.as_str()).collect::<Vec<_>>();
        assert_eq!(
            labels,
            ["Haiku 5.5", "Opus 5.5", "Opus 5", "Opus 4.8", "Opus 4.7", "Opus 4.6", "Fable 5.2", "Fable 5.1"]
        );
        assert_eq!(tier_defaults(&resolved.models), ["claude-haiku-5-5", "claude-opus-5-5"]);
    }

    #[test]
    fn codex_catalogue_lists_newest_first() {
        let curated = model_catalog::resolve(
            "codex",
            Err("Codex discovery has not completed".into()),
            &codex_fallback_candidates(),
            None,
            chrono::Utc::now(),
        );
        let labels = curated.models.iter().map(|model| model.label.as_str()).collect::<Vec<_>>();
        assert_eq!(labels, ["GPT-6.1 Sol", "GPT-5.3 Codex", "GPT Luna", "GPT Sol", "GPT Terra"]);
        assert_eq!(tier_defaults(&curated.models), ["gpt-5.6-luna", "gpt-5.6-terra", "gpt-6.1-sol"]);

        let rows = serde_json::json!([
            {"id": "gpt-5.1-codex-mini", "displayName": "gpt-5.1-codex-mini"},
            {"id": "gpt-5.1-codex", "displayName": "gpt-5.1-codex"},
            {"id": "gpt-5.2", "displayName": "gpt-5.2", "isDefault": true},
            {"id": "gpt-5", "displayName": "gpt-5"},
            {"id": "gpt-5.10", "displayName": "gpt-5.10"},
        ]);
        let discovered = rows
            .as_array()
            .unwrap()
            .iter()
            .filter_map(codex_adapter::discovered_model_from_row)
            .collect::<Vec<_>>();
        let live = model_catalog::resolve(
            "codex",
            Ok(runtime_candidates_with_fallbacks(discovered, &codex_fallback_candidates())),
            &codex_fallback_candidates(),
            None,
            chrono::Utc::now(),
        );
        let labels = live.models.iter().map(|model| model.label.as_str()).collect::<Vec<_>>();
        assert_eq!(labels, ["gpt-5.10", "gpt-5.2", "gpt-5.1-codex", "gpt-5.1-codex-mini", "gpt-5"]);
    }

    #[test]
    fn discovered_effort_levels_flow_onto_the_selectable_model() {
        let fallback = claude_fallback_candidates();
        let mut sonnet = discovered("sonnet", "Claude Sonnet");
        sonnet.supported_effort_levels = Some(vec!["low".into(), "high".into(), "xhigh".into()]);
        let haiku = discovered("haiku", "Claude Haiku");
        let resolved = model_catalog::normalize(
            crate::model::ModelCatalogSource::RuntimeApi,
            runtime_candidates_with_fallbacks(vec![sonnet, haiku], &fallback),
        );
        let sonnet = resolved.iter().find(|model| model.id == "sonnet").unwrap();
        assert_eq!(sonnet.supported_effort_levels, ["low", "high", "xhigh"]);
        let haiku = resolved.iter().find(|model| model.id == "haiku").unwrap();
        assert!(haiku.supported_effort_levels.is_empty());
    }

    #[test]
    fn codex_curated_fallback_advertises_a_reasoning_ladder() {
        let resolved = model_catalog::resolve(
            "codex",
            Err("Codex discovery has not completed".into()),
            &codex_fallback_candidates(),
            None,
            chrono::Utc::now(),
        );
        for id in ["gpt-5.6-luna", "gpt-5.6-terra", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-5.3-codex"] {
            let model = resolved.models.iter().find(|model| model.id == id).unwrap();
            assert_eq!(model.supported_effort_levels, ["low", "medium", "high", "xhigh", "max", "ultra"], "{id}");
        }
    }

    #[test]
    fn a_live_codex_ladder_replaces_curation_and_an_empty_one_clears_it() {
        let fallback = codex_fallback_candidates();
        let mut sol = discovered("gpt-5.6-sol", "GPT-5.6-Sol");
        sol.supported_effort_levels = Some(vec!["low".into(), "high".into()]);
        let mut omitted = discovered("gpt-5.6-terra", "GPT Terra");
        omitted.supported_effort_levels = None;
        let cleared = discovered("gpt-5.6-luna", "GPT Luna");
        let resolved = model_catalog::normalize(
            crate::model::ModelCatalogSource::RuntimeApi,
            runtime_candidates_with_fallbacks(vec![sol, omitted, cleared], &fallback),
        );
        assert_eq!(resolved.iter().find(|model| model.id == "gpt-5.6-sol").unwrap().supported_effort_levels, ["low", "high"]);
        assert_eq!(
            resolved.iter().find(|model| model.id == "gpt-5.6-terra").unwrap().supported_effort_levels,
            ["low", "medium", "high", "xhigh", "max", "ultra"],
        );
        assert!(resolved.iter().find(|model| model.id == "gpt-5.6-luna").unwrap().supported_effort_levels.is_empty());
    }

    #[test]
    fn discovered_models_never_steal_curated_tier_defaults() {
        let fallback = codex_fallback_candidates();
        let candidates = runtime_candidates_with_fallbacks(
            vec![
                discovered("gpt-6-new", "GPT-6 New"),
                discovered("gpt-5.6-terra", "GPT Terra Refreshed"),
            ],
            &fallback,
        );
        let resolved =
            model_catalog::normalize(crate::model::ModelCatalogSource::RuntimeApi, candidates);

        let standard_default = resolved
            .iter()
            .find(|model| model.tier == CapabilityTier::Standard && model.default_for_tier)
            .unwrap();
        assert_eq!(standard_default.id, "gpt-5.6-terra");
        assert_eq!(standard_default.label, "GPT Terra Refreshed");
        assert!(resolved
            .iter()
            .any(|model| model.id == "gpt-6-new" && !model.default_for_tier));
    }

    #[test]
    fn a_discovered_provider_default_becomes_the_tier_default() {
        let fallback = codex_fallback_candidates();
        let mut vega = discovered("gpt-6-vega", "GPT Vega");
        vega.is_default = true;
        let candidates = runtime_candidates_with_fallbacks(
            vec![vega, discovered("gpt-5.6-terra", "GPT Terra")],
            &fallback,
        );
        let resolved =
            model_catalog::normalize(crate::model::ModelCatalogSource::RuntimeApi, candidates);
        let standard_default = resolved
            .iter()
            .find(|model| model.tier == CapabilityTier::Standard && model.default_for_tier)
            .unwrap();
        assert_eq!(standard_default.id, "gpt-6-vega");
        assert!(resolved
            .iter()
            .any(|model| model.id == "gpt-5.6-terra" && !model.default_for_tier));
    }

    #[test]
    fn the_strongest_and_fastest_models_each_provider_ships_infer_their_tier() {
        for (id, label, expected) in [
            ("claude-opus-5-5", "Opus 5.5", CapabilityTier::Strong),
            ("claude-fable-5-1", "Fable", CapabilityTier::Strong),
            ("claude-fable-5-2", "Fable 5.2", CapabilityTier::Strong),
            ("gpt-6-astra", "GPT-6-Astra", CapabilityTier::Strong),
            ("gpt-6-sol", "GPT-6-Sol", CapabilityTier::Strong),
            ("gpt-6-luna", "GPT-6-Luna", CapabilityTier::Fast),
            ("claude-haiku-4-5", "Haiku 4.5", CapabilityTier::Fast),
            ("claude-haiku-5-5", "Haiku 5.5", CapabilityTier::Fast),
            ("claude-sonnet-5", "Sonnet 5", CapabilityTier::Standard),
            ("claude-sonnet-5-5", "Sonnet 5.5", CapabilityTier::Standard),
        ] {
            assert_eq!(inferred_tier(id, label), expected, "{id}");
        }
    }

    struct Fake;
    impl HarnessAdapter for Fake {
        fn as_any(&self) -> &dyn Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            AdapterDescriptor {
                sandbox_modes: crate::model::SandboxMode::ALL.to_vec(),
                id: "fake".into(),
                label: "Fake".into(),
                available: true,
                auth_state: crate::model::AuthState::Unknown,
                version: Some("1".into()),
                capabilities: vec!["messages".into()],
                unavailable_kind: None,
                unavailable_reason: None,
                models: vec![],
                default_model: None,
                model_catalog: ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(&self, _request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            Err(BridgeError::Invalid("not launched in registry test".into()))
        }
        fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            Err(BridgeError::Invalid("not resumed in registry test".into()))
        }
        fn supports_native_resume(&self) -> bool {
            false
        }
        fn normalize(&self, _value: &Value) -> Vec<agent::NormalizedEvent> {
            vec![]
        }
    }
    #[test]
    fn refresh_reaches_the_named_adapter_and_ignores_everything_else() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static REFRESHED: AtomicUsize = AtomicUsize::new(0);
        struct Refreshing;
        impl HarnessAdapter for Refreshing {
            fn as_any(&self) -> &dyn Any {
                self
            }
            fn descriptor(&self) -> AdapterDescriptor {
                AdapterDescriptor {
                    sandbox_modes: crate::model::SandboxMode::ALL.to_vec(),
                    id: "refreshing".into(),
                    label: "Refreshing".into(),
                    available: true,
                    auth_state: crate::model::AuthState::Unknown,
                    version: Some("1".into()),
                    capabilities: vec!["messages".into()],
                    unavailable_kind: None,
                    unavailable_reason: None,
                    models: vec![],
                    default_model: None,
                    model_catalog: ModelCatalogDiagnostics::curated(),
                }
            }
            fn start(&self, _request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
                Err(BridgeError::Invalid("not launched in registry test".into()))
            }
            fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
                Err(BridgeError::Invalid("not resumed in registry test".into()))
            }
            fn supports_native_resume(&self) -> bool {
                false
            }
            fn normalize(&self, _value: &Value) -> Vec<agent::NormalizedEvent> {
                vec![]
            }
            fn refresh_availability(&self) {
                REFRESHED.fetch_add(1, Ordering::SeqCst);
            }
        }
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(Refreshing)).unwrap();
        registry.register(Box::new(Fake)).unwrap();
        registry.refresh_availability("refreshing");
        assert_eq!(REFRESHED.load(Ordering::SeqCst), 1);
        registry.refresh_availability("fake");
        registry.refresh_availability("no-such-provider");
        assert_eq!(REFRESHED.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn registry_agents_register_and_unregister_at_runtime() {
        let registry = Arc::new(AdapterRegistry::empty());
        assert!(registry.descriptor("fake").is_none());
        registry.register_registry_agent(Arc::new(Fake)).unwrap();
        assert_eq!(registry.descriptor("fake").unwrap().label, "Fake");
        assert!(registry.descriptors().iter().any(|descriptor| descriptor.id == "fake"));
        assert!(!registry.supports_native_resume("fake"));
        registry.register_registry_agent(Arc::new(Fake)).unwrap();
        assert_eq!(registry.descriptors().iter().filter(|descriptor| descriptor.id == "fake").count(), 1);
        assert!(registry.unregister_registry_agent("fake"));
        assert!(registry.descriptor("fake").is_none());
        assert!(!registry.unregister_registry_agent("fake"));
    }

    #[test]
    fn the_lifecycle_stages_reach_an_installed_registry_agent() {
        let registry = AdapterRegistry::empty();
        registry.register_registry_agent(Arc::new(Fake)).unwrap();
        let error = |result: Result<StartedAdapter, BridgeError>| result.err().map(|error| error.to_string());

        assert_eq!(error(registry.start("fake", plain_start(None))).as_deref(), Some("not launched in registry test"));
        assert!(registry.prepare("fake", LaunchPlan::reviewer(plain_start(None))).is_ok());
        assert!(registry.host_capabilities("fake").is_some());

        assert!(registry.unregister_registry_agent("fake"));
        assert_eq!(
            error(registry.start("fake", plain_start(None))).as_deref(),
            Some("No structured adapter is registered for fake")
        );
        assert!(registry.host_capabilities("fake").is_none());
    }

    #[test]
    fn a_registry_agent_cannot_shadow_a_builtin() {
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(Fake)).unwrap();
        let error = registry.register_registry_agent(Arc::new(Fake)).unwrap_err();
        assert!(error.to_string().contains("built-in"), "{error}");
        assert_eq!(registry.descriptors().len(), 1);
    }

    #[test]
    fn rejects_duplicate_ids() {
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(Fake)).unwrap();
        let error = registry.register(Box::new(Fake)).unwrap_err();
        assert!(error.to_string().contains("Duplicate adapter id"));
    }
    #[test]
    fn capabilities_are_discovered_through_registry() {
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(Fake)).unwrap();
        assert_eq!(registry.descriptors()[0].capabilities, vec!["messages"]);
    }
    #[test]
    fn agent_role_compatibility_comes_from_descriptor_authority() {
        let mut descriptor = Fake.descriptor();
        descriptor.capabilities = vec!["messages".into()];
        descriptor.sandbox_modes = vec![SandboxMode::WorkspaceWrite, SandboxMode::DangerFullAccess];
        assert!(descriptor_supports_agent_role(
            &descriptor,
            "implementation"
        ));
        assert!(!descriptor_supports_agent_role(&descriptor, "research"));
        assert!(!descriptor_supports_agent_role(&descriptor, "orchestrator"));
        descriptor.capabilities.push("briefings".into());
        assert!(descriptor_supports_agent_role(&descriptor, "orchestrator"));
    }

    #[test]
    fn opencode_advertises_read_only_unless_runtime_network_is_denied() {
        let registry = AdapterRegistry::built_in().unwrap();
        let opencode = registry
            .descriptors()
            .into_iter()
            .find(|descriptor| descriptor.id == "opencode")
            .expect("opencode adapter is registered");
        assert_eq!(
            opencode.supports_sandbox(SandboxMode::ReadOnly),
            !crate::worker_sandbox::runtime_network_denied()
        );
        assert!(opencode.supports_sandbox(SandboxMode::WorkspaceWrite));
        assert!(opencode.supports_sandbox(SandboxMode::DangerFullAccess));
        assert!(crate::opencode_adapter::sandbox_modes_for(false).contains(&SandboxMode::ReadOnly));
        assert_eq!(
            crate::opencode_adapter::sandbox_modes_for(true),
            vec![SandboxMode::WorkspaceWrite, SandboxMode::DangerFullAccess]
        );
        for descriptor in registry.descriptors() {
            assert!(
                !descriptor.sandbox_modes.is_empty(),
                "{} must declare its sandbox modes",
                descriptor.id
            );
        }
        let cursor = registry
            .descriptors()
            .into_iter()
            .find(|descriptor| descriptor.id == "cursor")
            .expect("cursor adapter is registered");
        assert!(!cursor.supports_sandbox(SandboxMode::ReadOnly));
        assert!(cursor.supports_sandbox(SandboxMode::WorkspaceWrite));
        let grok = registry
            .descriptors()
            .into_iter()
            .find(|descriptor| descriptor.id == "grok")
            .expect("grok adapter is registered");
        assert!(!grok.supports_sandbox(SandboxMode::ReadOnly));
        assert!(grok.supports_sandbox(SandboxMode::WorkspaceWrite));
        for other in registry
            .descriptors()
            .into_iter()
            .filter(|descriptor| !matches!(descriptor.id.as_str(), "opencode" | "cursor" | "grok" | "pi"))
        {
            assert!(
                other.supports_sandbox(SandboxMode::ReadOnly),
                "{} runs read-only workers",
                other.id
            );
        }
    }

    #[test]
    fn missing_binary_is_not_reported_as_signed_out() {
        for descriptor in AdapterRegistry::built_in().unwrap().descriptors() {
            if !descriptor.available {
                assert!(
                    descriptor.unavailable_reason.is_some(),
                    "{} is unavailable but names no reason",
                    descriptor.id
                );
            }
        }
        let unavailable_but_signed_in = AdapterDescriptor {
            id: "codex".into(),
            label: "Codex".into(),
            available: false,
            auth_state: crate::model::AuthState::SignedIn,
            version: None,
            capabilities: vec![],
            sandbox_modes: vec![],
            unavailable_kind: Some(crate::model::UnavailableKind::CannotStart),
            unavailable_reason: Some("Codex binary is not installed".into()),
            models: vec![],
            default_model: None,
            model_catalog: ModelCatalogDiagnostics::curated(),
        };
        assert!(!unavailable_but_signed_in.available);
        assert_eq!(
            unavailable_but_signed_in.auth_state,
            crate::model::AuthState::SignedIn
        );
    }

    #[test]
    fn every_advertised_model_has_one_tier_and_each_populated_tier_has_one_default() {
        let registry = AdapterRegistry::built_in().unwrap();
        for descriptor in registry.descriptors() {
            if !descriptor.available {
                continue;
            }
            assert!(!descriptor.models.is_empty());
            for tier in [
                CapabilityTier::Fast,
                CapabilityTier::Standard,
                CapabilityTier::Strong,
            ] {
                let models = descriptor
                    .models
                    .iter()
                    .filter(|model| model.tier == tier)
                    .collect::<Vec<_>>();
                if models.is_empty() {
                    continue;
                }
                assert_eq!(
                    models.iter().filter(|model| model.default_for_tier).count(),
                    1,
                    "{} must have exactly one {} default",
                    descriptor.id,
                    tier.as_str()
                );
            }
        }
    }

    #[test]
    fn tier_resolution_is_deterministic_and_falls_back_safely() {
        let registry = AdapterRegistry::built_in().unwrap();
        let default = registry
            .resolve_model("claude", CapabilityTier::Strong, None)
            .unwrap();
        assert_eq!(default.actual_model, "opus");
        assert!(default.warning.is_none());

        let known = registry
            .resolve_model("claude", CapabilityTier::Strong, Some("opus"))
            .unwrap();
        assert_eq!(known.actual_model, "opus");
        assert!(known.warning.is_none());

        for hint in ["not-installed", "haiku"] {
            let fallback = registry
                .resolve_model("claude", CapabilityTier::Strong, Some(hint))
                .unwrap();
            assert_eq!(fallback.actual_model, "opus");
            assert!(fallback
                .warning
                .as_deref()
                .is_some_and(|text| text.contains(hint)));
        }
    }

    #[test]
    fn a_stale_pinned_model_falls_back_to_the_tier_default_with_a_warning() {
        let registry = AdapterRegistry::built_in().unwrap();
        let stale = registry
            .resolve_pinned_model("claude", "fable-5-1-retired")
            .unwrap();
        assert_eq!(stale.actual_model, "sonnet");
        assert!(stale
            .warning
            .as_deref()
            .is_some_and(|text| text.contains("fable-5-1-retired")));

        let known = registry.resolve_pinned_model("claude", "opus").unwrap();
        assert_eq!(known.actual_model, "opus");
        assert!(known.warning.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn stderr_tail_captures_a_dying_process_last_words() {
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                "echo boot >&2; echo 'API error: connection refused' >&2; exit 7",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let tail = StderrTail::capture(&mut child);
        child.wait().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while tail
            .snapshot()
            .is_none_or(|text| !text.contains("API error: connection refused"))
            && std::time::Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(10));
        }
        let context = process_failure_context(&mut child, &tail).expect("context after exit");
        assert!(context.contains("exit status: 7"), "{context}");
        assert!(
            context.contains("API error: connection refused"),
            "{context}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_handshake_carries_the_last_stderr_line() {
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                "echo boot >&2; sleep 0.2; echo 'Error: invalid transport in mcp_servers.github' >&2; exit 1",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let tail = StderrTail::capture(&mut child);
        let ended = BridgeError::Adapter("the handshake ended".into());
        let error = with_startup_stderr_within(ended, &mut child, &tail, Duration::from_secs(60)).to_string();
        assert!(error.contains("the handshake ended"), "{error}");
        assert!(error.contains("exit status: 1"), "{error}");
        assert!(error.contains("invalid transport in mcp_servers.github"), "{error}");

        let mut silent = Command::new("/bin/sh").args(["-c", "sleep 5"]).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().unwrap();
        let tail = StderrTail::capture(&mut silent);
        let error =
            with_startup_stderr_within(BridgeError::Adapter("no reply".into()), &mut silent, &tail, Duration::from_millis(200))
                .to_string();
        silent.kill().unwrap();
        silent.wait().unwrap();
        assert!(error.contains("no reply") && !error.contains("Stderr tail"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn stderr_tail_is_bounded_to_the_last_lines() {
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                "i=0; while [ $i -lt 100 ]; do echo line-$i >&2; i=$((i+1)); done",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let tail = StderrTail::capture(&mut child);
        child.wait().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while tail
            .snapshot()
            .is_none_or(|snapshot| !snapshot.contains("line-99"))
            && std::time::Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(10));
        }
        let snapshot = tail.snapshot().unwrap();
        assert!(snapshot.contains("line-99"));
        assert!(
            !snapshot.contains("line-69\n"),
            "older lines must be evicted"
        );
        assert_eq!(snapshot.lines().count(), STDERR_TAIL_LINES);
    }

    #[test]
    fn a_running_process_with_silent_stderr_has_no_failure_context() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "sleep 5"])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let tail = StderrTail::capture(&mut child);
        assert!(process_failure_context(&mut child, &tail).is_none());
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn opencode_registry_routes_child_frames_to_the_root_stream_state() {
        let adapter = OpenCodeAdapter {
            streams: Mutex::new(HashMap::new()),
            session_roots: Mutex::new(HashMap::new()),
            settings: RwLock::new(Default::default()),
            catalog: Arc::new(RwLock::new(None)),
            catalog_error: Arc::new(RwLock::new(None)),
            model_catalog: Arc::new(RwLock::new(model_catalog::resolve(
                "opencode",
                Err("not discovered".into()),
                &[],
                None,
                chrono::Utc::now(),
            ))),
            cache_path: None,
            notify: None,
            refreshing: Arc::new(AtomicBool::new(false)),
            catalog_revision: Arc::new(Mutex::new(0)),
        };
        let created = |id: &str, parent: Option<&str>| {
            let mut info = serde_json::json!({"id": id, "title": id});
            if let Some(parent) = parent {
                info["parentID"] = serde_json::json!(parent);
            }
            serde_json::json!({"type": "session.created", "properties": {"sessionID": id, "info": info}})
        };
        assert_eq!(adapter.normalize(&created("root", None))[0].kind, "session.started");
        adapter.normalize(&serde_json::json!({"type": "session.status", "properties": {"sessionID": "root", "status": {"type": "busy"}}}));
        assert_eq!(adapter.normalize(&created("child", Some("root")))[0].kind, "subagent.started");
        assert_eq!(adapter.normalize(&created("grandchild", Some("child")))[0].kind, "subagent.started");
        assert!(adapter.normalize(&serde_json::json!({"type": "session.status", "properties": {"sessionID": "grandchild", "status": {"type": "idle"}}})).is_empty());
        adapter.normalize(&serde_json::json!({"type": "message.updated", "properties": {"sessionID": "grandchild", "info": {"id": "m1", "role": "assistant"}}}));
        let text = adapter.normalize(&serde_json::json!({"type": "message.part.updated", "properties": {"sessionID": "grandchild", "part": {"id": "p1", "messageID": "m1", "type": "text", "text": "nested", "time": {"start": 1, "end": 2}}}}));
        assert_eq!(text[0].kind, "message.completed");
        assert_eq!(text[0].data["subagent"]["sessionId"], "grandchild");
        {
            let streams = adapter.streams.lock().unwrap();
            assert_eq!(streams.len(), 1, "one stream state for the whole tree: {:?}", streams.keys().collect::<Vec<_>>());
            assert!(streams.contains_key("root"));
        }
        let idle = adapter.normalize(&serde_json::json!({"type": "session.status", "properties": {"sessionID": "root", "status": {"type": "idle"}}}));
        assert_eq!(idle[0].kind, "turn.completed");
        adapter.forget_session("root");
        assert!(adapter.session_roots.lock().unwrap().is_empty(), "the tree is forgotten with its root");
        assert!(adapter.streams.lock().unwrap().is_empty());
    }

    #[test]
    fn opencode_registry_routes_an_unattributed_error_to_the_root_stream_state() {
        let adapter = OpenCodeAdapter {
            streams: Mutex::new(HashMap::new()),
            session_roots: Mutex::new(HashMap::new()),
            settings: RwLock::new(Default::default()),
            catalog: Arc::new(RwLock::new(None)),
            catalog_error: Arc::new(RwLock::new(None)),
            model_catalog: Arc::new(RwLock::new(model_catalog::resolve(
                "opencode",
                Err("not discovered".into()),
                &[],
                None,
                chrono::Utc::now(),
            ))),
            cache_path: None,
            notify: None,
            refreshing: Arc::new(AtomicBool::new(false)),
            catalog_revision: Arc::new(Mutex::new(0)),
        };
        assert_eq!(adapter.normalize(&serde_json::json!({"type": "session.created", "properties": {"sessionID": "root", "info": {"id": "root", "title": "root"}}})).first().map(|event| event.kind.as_str()), Some("session.started"));
        let busy = adapter.normalize(&serde_json::json!({"type": "session.status", "properties": {"sessionID": "root", "status": {"type": "busy"}}}));
        assert!(busy.iter().any(|event| event.kind == "turn.started"), "the root turn opens: {busy:?}");
        let stamped = serde_json::json!({"type": "session.error", "properties": {"sessionID": "root", "error": {"message": "plugin died"}}});
        let failed = adapter.normalize(&stamped);
        assert!(failed.iter().any(|event| event.kind == "error" && event.status.as_deref() == Some("failed")), "{failed:?}");
        assert!(failed.iter().any(|event| event.kind == "turn.completed" && event.status.as_deref() == Some("failed")), "{failed:?}");
        assert!(!adapter.streams.lock().unwrap().contains_key("default"), "no shared fallback state is created for a stamped error");
        let next = adapter.normalize(&serde_json::json!({"type": "session.status", "properties": {"sessionID": "root", "status": {"type": "busy"}}}));
        assert!(next.iter().any(|event| event.kind == "turn.started"), "the following turn opens with a fresh turn.started: {next:?}");
    }

    #[test]
    fn forget_session_drops_stream_state_but_never_the_default_key() {
        let adapter = OpenCodeAdapter {
            streams: Mutex::new(HashMap::new()),
            session_roots: Mutex::new(HashMap::new()),
            settings: RwLock::new(Default::default()),
            catalog: Arc::new(RwLock::new(None)),
            catalog_error: Arc::new(RwLock::new(None)),
            model_catalog: Arc::new(RwLock::new(model_catalog::resolve(
                "opencode",
                Err("not discovered".into()),
                &[],
                None,
                chrono::Utc::now(),
            ))),
            cache_path: None,
            notify: None,
            refreshing: Arc::new(AtomicBool::new(false)),
            catalog_revision: Arc::new(Mutex::new(0)),
        };
        let with_session = serde_json::json!({
            "type": "message.updated",
            "properties": {"sessionID": "ses_1", "info": {"id": "m1", "role": "assistant"}}
        });
        let without_session = serde_json::json!({
            "type": "message.updated",
            "properties": {"info": {"id": "m2", "role": "assistant"}}
        });
        let _ = adapter.normalize(&with_session);
        let _ = adapter.normalize(&without_session);
        assert!(adapter.streams.lock().unwrap().contains_key("ses_1"));
        adapter.forget_session("ses_1");
        adapter.forget_session("default");
        let streams = adapter.streams.lock().unwrap();
        assert!(
            !streams.contains_key("ses_1"),
            "the ended session is dropped"
        );
        assert!(
            streams.contains_key("default"),
            "the shared fallback entry survives per-session teardown"
        );
    }

    #[cfg(unix)]
    #[test]
    fn watchdog_preserves_piped_input_in_posix_shells() {
        use std::io::Write;

        let mut shells = vec![PathBuf::from("/bin/sh")];
        if let Ok(dash) = which::which("dash") {
            shells.push(dash);
        }
        for shell in shells {
            let mut command = Command::new(&shell);
            command
                .args(["-c", PARENT_WATCHDOG_SCRIPT, "bridge-watchdog", "/bin/cat"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure_process_group(&mut command);
            let mut child = command.spawn().unwrap();
            let input = b"first protocol frame\nsecond protocol frame\n";
            let write_result = child.stdin.take().unwrap().write_all(input);
            let output = child.wait_with_output().unwrap();
            assert!(write_result.is_ok(), "{} closed its input: {write_result:?}", shell.display());
            assert!(output.status.success(), "{}: {:?}", shell.display(), output);
            assert_eq!(output.stdout, input, "{} discarded the provider's stdin", shell.display());
        }
    }

    #[cfg(unix)]
    #[test]
    fn watchdog_reaps_child_and_group_mates_after_supervisor_sigkill() {
        use std::time::Instant;
        let stamp = std::process::id() % 1000;
        let mate_marker = format!("300.1{stamp:03}");
        let child_marker = format!("300.2{stamp:03}");
        let probe = |marker: &str| {
            let pattern = format!("^/bin/sleep {marker}$");
            Command::new("pgrep")
                .args(["-f", &pattern])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        };
        let mut intermediate = Command::new("/bin/sh");
        intermediate
            .env("BRIDGE_WATCHDOG_UNDER_TEST", PARENT_WATCHDOG_SCRIPT)
            .env(
                "BRIDGE_WATCHDOG_INNER",
                format!("/bin/sleep {mate_marker} & exec /bin/sleep {child_marker}"),
            )
            .args([
                "-c",
                "if command -v setsid >/dev/null 2>&1; then pfx=setsid; else set -m; pfx=; fi; $pfx /bin/sh -c 'eval \"$BRIDGE_WATCHDOG_UNDER_TEST\"' bridge-watchdog /bin/sh -c \"$BRIDGE_WATCHDOG_INNER\" & sleep 600",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_process_group(&mut intermediate);
        let mut supervisor = intermediate
            .spawn()
            .expect("intermediate supervisor spawns");

        let deadline = Instant::now() + Duration::from_secs(8);
        while !(probe(&mate_marker) && probe(&child_marker)) {
            assert!(
                Instant::now() < deadline,
                "the wrapped child and its group-mate never started"
            );
            thread::sleep(Duration::from_millis(100));
        }

        thread::sleep(Duration::from_millis(2_500));
        assert!(
            probe(&mate_marker) && probe(&child_marker),
            "the watchdog must not reap while the supervisor lives"
        );

        let _ = Command::new("kill")
            .args(["-KILL", &supervisor.id().to_string()])
            .status();
        let _ = supervisor.wait();

        let deadline = Instant::now() + Duration::from_secs(12);
        while probe(&mate_marker) || probe(&child_marker) {
            assert!(
                Instant::now() < deadline,
                "the watchdog must reap the whole group once the supervisor dies"
            );
            thread::sleep(Duration::from_millis(200));
        }

        let _ = terminate_process_group(supervisor.id());
    }
    #[test]
    fn launch_fingerprint_is_what_the_claude_adapter_answers() {
        let scratch = tempfile::tempdir().unwrap();
        let cwd = scratch.path().to_string_lossy().into_owned();
        let request = StartRequest {
            session_id: Some("chat-1"),
            cwd: &cwd,
            model: Some("sonnet"),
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
        let adapter = ClaudeAdapter {
            streams: Mutex::new(HashMap::new()),
            models: Arc::new(RwLock::new(model_catalog::resolve(
                "claude",
                Err("not discovered in this test".into()),
                &claude_fallback_candidates(),
                None,
                chrono::Utc::now(),
            ))),
            notify: None,
            refreshing: Arc::new(AtomicBool::new(false)),
        };
        let expected = claude_adapter::chat_fingerprint(request, None).expect("node and the in-repo sidecar resolve");
        let answered = adapter.chat_fingerprint(request, None).unwrap().expect("Claude can be warmed");
        assert_ne!(answered, LaunchFingerprint::default());
        assert_eq!(answered, expected);
    }

}

#[cfg(test)]
mod turn_context_tests {
    use super::*;

    #[test]
    fn entries_are_ordered_and_blank_values_are_absent() {
        let both = TurnContext {
            session: Some("frame"),
            credentials: Some("contract"),
        };
        assert_eq!(
            both.entries().collect::<Vec<_>>(),
            vec![
                TurnContextEntry { name: "bridge.session", value: "frame" },
                TurnContextEntry { name: "bridge.credentials", value: "contract" },
            ]
        );
        assert!(!both.is_empty());

        let blank = TurnContext {
            session: Some("   \n "),
            credentials: None,
        };
        assert!(blank.is_empty(), "whitespace is absence, not an empty claim");
        assert!(TurnContext::default().is_empty());
    }

    #[test]
    fn a_body_only_provider_keeps_the_user_text_last_and_unedited() {
        let context = TurnContext {
            session: Some("<bridge-session-context>frame</bridge-session-context>"),
            credentials: Some("contract"),
        };
        let folded = folded_message(Some("compiled prompt".into()), context, "ship it");
        assert_eq!(
            folded,
            "compiled prompt\n\n<bridge-session-context>frame</bridge-session-context>\n\ncontract\n\nship it"
        );

        assert_eq!(
            folded_message(None, TurnContext::default(), "ship it"),
            "ship it"
        );
        assert_eq!(
            folded_message(None, context, "ship it"),
            "<bridge-session-context>frame</bridge-session-context>\n\ncontract\n\nship it"
        );
    }
    #[test]
    fn registry_normalize_stamps_failures_on_error_events() {
        use bridge_protocol::messages::{ProviderFailure, ProviderFailureCategory};
        let registry = AdapterRegistry::built_in().unwrap();
        let cyber = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. To get authorized for security work, join the Trusted Access for Cyber program: https://chatgpt.com/cyber";
        let codex = registry.normalize("codex", &serde_json::json!({
            "method": "error",
            "params": {"error": {"message": cyber, "codexErrorInfo": "cyberPolicy", "additionalDetails": null, "misalignment": null},
                       "willRetry": false, "threadId": "thread-1", "turnId": "turn-1"}
        }));
        let error = codex.iter().find(|event| event.kind == "error").expect("codex error event");
        let failure: ProviderFailure = serde_json::from_value(error.data["failure"].clone()).unwrap();
        assert_eq!(failure.category, ProviderFailureCategory::SafetyBlock);
        assert_eq!(failure.reason.as_deref(), Some("cyber"));
        assert_eq!(failure.learn_more_url.as_deref(), Some("https://chatgpt.com/cyber"));

        let opencode = registry.normalize("opencode", &serde_json::json!({
            "type": "session.error",
            "properties": {"error": {"name": "ContextOverflowError", "data": {"message": "The conversation is too long for this model."}}}
        }));
        let error = opencode.iter().find(|event| event.kind == "error").expect("opencode error event");
        let failure: ProviderFailure = serde_json::from_value(error.data["failure"].clone()).unwrap();
        assert_eq!(failure.category, ProviderFailureCategory::ContextFull);
        assert!(opencode.iter().filter(|event| event.kind != "error").all(|event| event.data.get("failure").is_none()));
    }
}
