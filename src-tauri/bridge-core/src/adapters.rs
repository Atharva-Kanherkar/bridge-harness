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

/// Trusted, application-owned context for one turn: Bridge's own words, never
/// folded into the visible user message.
///
/// Two named things rather than one blob, because they are owed for different
/// reasons and a provider that can name its context entries must not label one
/// as the other. `session` is the launch's session-context frame
/// (`session_context.rs`) — capabilities and memory, delivered in the
/// conversation tail so the system prompt stays byte-stable across restarts.
/// `credentials` is the per-turn capability contract, present only when the
/// visible text carries a `[secret:]` marker registered to this session.
#[derive(Debug, Clone, Copy, Default)]
pub struct TurnContext<'a> {
    pub session: Option<&'a str>,
    pub credentials: Option<&'a str>,
}

/// One present context entry. `name` is the wire key for providers that carry
/// named context entries (Codex's `additionalContext`); providers whose only
/// channel is the message body use `value` alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnContextEntry<'a> {
    pub name: &'static str,
    pub value: &'a str,
}

impl<'a> TurnContext<'a> {
    /// The entries actually present, in delivery order: the session frame
    /// first, because it is the standing contract the per-turn note refines.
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

/// The message a provider gets when the message body is its only channel.
///
/// ACP has no system prompt: Cursor and Grok already receive the compiled
/// prompt folded into their first user message, so Bridge's per-turn context
/// has nowhere else to go either. Order matters — the launch's instructions,
/// then the session frame, then the per-turn note, then the user's words,
/// which stay last and unedited.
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

/// [`folded_message`] as the text blocks of one agent-protocol prompt.
///
/// An agent runs a command only when the prompt starts with `/name` (the
/// Agent Client Protocol's slash command rule), and the preamble folded in
/// front of the user's words hid every command the person typed. A turn that
/// opens with `/` therefore keeps the user's words as the first block, exactly
/// as typed, with Bridge's instructions and context in a second block after
/// it. Every other turn is the single folded block, unchanged.
pub fn folded_prompt(
    pending_instructions: Option<String>,
    context: TurnContext<'_>,
    text: &str,
) -> Vec<String> {
    if !text.trim_start().starts_with('/') {
        return vec![folded_message(pending_instructions, context, text)];
    }
    let mut preamble = Vec::new();
    preamble.extend(pending_instructions);
    preamble.extend(context.entries().map(|entry| entry.value.to_owned()));
    let mut blocks = vec![text.to_owned()];
    if !preamble.is_empty() {
        blocks.push(preamble.join("\n\n"));
    }
    blocks
}

/// What a harness can do with a `/compact` Bridge hands it.
///
/// Three states rather than a bool, because the difference between the two
/// supported ones is something the reply has to say out loud: a harness that
/// compacts the whole conversation cannot honour a focus, and dropping the
/// focus in silence would leave the user believing it was applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeCompaction {
    /// No command exists. Bridge writes its own checkpoint instead.
    Unsupported,
    /// The harness compacts its context and takes a focus instruction.
    WithFocus,
    /// The harness compacts its whole context. A focus cannot be forwarded.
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

/// The provider's own name for one background process, resolved from the
/// task's latest stored snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackgroundTaskTarget {
    /// The task's item id in Bridge, which a stop failure is reported against.
    pub item_id: String,
    /// Claude's task id, or Codex's process id.
    pub provider_id: String,
    /// The provider thread the process belongs to, when it is not the
    /// runtime's own (a Codex subagent's thread).
    pub thread_id: Option<String>,
}
/// One read of the MCP servers of a warm chat, run after the adapter map is
/// released.
pub type McpListRequest = Box<dyn FnOnce() -> Result<Value, BridgeError> + Send>;

pub trait AdapterRuntime: Send {
    fn process_id(&self) -> u32;
    fn provider_session_id(&self) -> &str;
    /// Live event-queue pressure for diagnostics; `None` for providers
    /// without a bounded frame queue.
    fn event_queue_metrics(&self) -> Option<crate::frame_queue::QueueMetricsSnapshot> {
        None
    }
    fn current_turn(&self) -> Arc<Mutex<Option<String>>>;
    /// Adapter-owned observations recorded at the provider injection points.
    /// The inventory is deliberately separate from Bridge prompt accounting.
    fn context_inventory(&self) -> Vec<crate::context_inventory::AdapterContextInventory> {
        Vec::new()
    }
    /// Whether hidden application context can be delivered without exposing it
    /// as visible user text. Hosts omit optional capabilities and do not record
    /// delivery when a runtime opts out; actual credential turns still refuse.
    fn supports_trusted_turn_context(&self) -> bool { true }
    fn send_turn(&self, text: &str) -> Result<(), BridgeError>;
    /// Send a user turn with trusted, application-owned context that must not
    /// be folded into the visible user message. Providers that cannot attach
    /// per-turn context retain their startup instructions and send normally.
    fn send_turn_with_context(
        &self,
        text: &str,
        _context: TurnContext<'_>,
    ) -> Result<(), BridgeError> {
        self.send_turn(text)
    }
    /// Whether this provider can receive base64 image content blocks beside
    /// the user's text. Kept in step with a `send_turn_with_images` override:
    /// advertising `true` while keeping the default delivery would route
    /// image turns straight into the refusal below.
    fn supports_images(&self) -> bool {
        false
    }
    /// Send a turn whose message carries image attachments as provider-shaped
    /// content. `application_context` matches `send_turn_with_context`'s
    /// trusted-context contract. The default errs rather than dropping: a
    /// provider without the capability must fail loudly at the routing seam,
    /// never quietly on the wire.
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
    /// Call one MCP tool through the provider's own MCP client, with no model
    /// turn. The answer arrives on the output stream as an `mcp_call_result`
    /// frame carrying `id`. Only a launch whose briefing carries an exact
    /// approved action honours it, and only for that action. The default
    /// refuses, so a provider without the capability fails at this seam and
    /// never on the wire.
    fn call_tool(&self, _id: &str, _tool: &str, _arguments: &Value) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid(
            "This provider cannot call a tool without a model turn".into(),
        ))
    }
    /// One MCP server's connection status, for agents with no tool inventory
    /// to read (OpenCode). `{name, status}`.
    fn mcp_status(&self, _server: &str) -> Result<Value, BridgeError> {
        Err(BridgeError::Invalid("This provider cannot report an MCP server's status".into()))
    }
    /// The team rules a pre-tool hook checks `git commit` and `gh pr create`
    /// against (`chat_rules::commit_rules`). Only a harness Bridge drives
    /// such a hook in takes them (Claude, through its sidecar); the others
    /// have none, and keep only the turn-start reminder.
    fn set_commit_rules(&self, _rules: &[Value]) -> Result<(), BridgeError> {
        Ok(())
    }
    /// The session frame this chat's thread already holds, for a runtime that
    /// puts it back when the harness compacts in the middle of a turn (Claude,
    /// through its sidecar). Nothing is shown to the model now.
    fn hold_session_frame(&self, _frame: &str) -> Result<(), BridgeError> {
        Ok(())
    }
    /// Inventory or a preview read on this chat's existing MCP connection.
    fn app_control(&self, _id: &str, _request: &Value) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("This provider cannot preview personal apps".into()))
    }
    /// A snapshot read of the MCP server list of this chat, for the tools
    /// picker. It runs without the adapter map. `None` when the provider has
    /// no such list.
    fn mcp_list_request(&self) -> Option<McpListRequest> {
        None
    }
    /// Whether this provider can take a user message while one of its own
    /// turns is still running, and fold it into that turn.
    ///
    /// The default is `false` on purpose: for most providers a second
    /// `turn/start` against a live turn is either rejected or silently races the
    /// one in flight, so Bridge queues instead of guessing. A provider only
    /// advertises `true` where its transport is genuinely a stream of user
    /// messages the running turn consumes.
    ///
    /// Keep this in step with the `steering` capability on the harness
    /// descriptor — that string is how the UI knows to offer Steer instead of
    /// Queue before the input is submitted.
    fn supports_active_turn_steering(&self) -> bool {
        false
    }
    /// Native steering that names the provider's turn cannot be sent between
    /// asking for a turn and the provider acknowledging it.
    fn steer_requires_acknowledged_turn(&self) -> bool {
        false
    }
    /// Deliver to the existing turn. Streaming transports share their input
    /// channel; request/response transports override this with a native verb.
    fn steer_turn(&self, text: &str, context: TurnContext<'_>, images: &[bridge_protocol::messages::TurnImage]) -> Result<(), BridgeError> {
        if images.is_empty() {
            self.send_turn_with_context(text, context)
        } else {
            self.send_turn_with_images(text, context, images)
        }
    }
    fn interrupt(&self) -> Result<(), BridgeError>;
    fn stop_subagent(&self, _provider_id: &str, _turn_id: Option<&str>) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("This harness does not support subagent Stop".into()))
    }
    /// Snapshot a subagent Stop that can run without retaining the adapter map.
    fn stop_subagent_request(&self, _provider_id: &str, _turn_id: Option<&str>) -> Option<InterruptRequest> { None }
    /// Stop one process this runtime reports as a background task, through
    /// the provider's own call. The default says why nothing can happen, so a
    /// Stop on a provider without the call is never a silent no-op.
    fn stop_background_task(&self, _task: &BackgroundTaskTarget) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid("This agent cannot stop its background processes".into()))
    }
    /// Snapshot a background-task Stop that can run without retaining the
    /// adapter map. `None` falls back to [`Self::stop_background_task`].
    fn stop_background_task_request(&self, _task: &BackgroundTaskTarget) -> Option<InterruptRequest> { None }
    /// Snapshot an interrupt that can run without retaining the adapter map.
    /// Unsupported transports use the host's bounded process fallback.
    fn interrupt_request(&self) -> Option<InterruptRequest> { None }
    fn respond(&self, request_id: Value, decision: &str) -> Result<(), BridgeError>;
    /// Resolve a permission with the exact provider option advertised on the
    /// request. Providers without option ids use the decision vocabulary.
    fn respond_with_option(
        &self,
        request_id: Value,
        decision: &str,
        _option_id: Option<&str>,
    ) -> Result<(), BridgeError> {
        self.respond(request_id, decision)
    }
    /// Answer a pending question this provider raised on its own channel —
    /// distinct from `respond`, which grants or denies a permission decision.
    /// `answers` is provider-shaped (OpenCode expects one array of chosen
    /// values per question asked); callers that build it own that shape.
    ///
    /// The default errs: only a provider that actually raises question-shaped
    /// requests overrides this, so routing a typed reply here for any other
    /// provider fails loudly instead of silently doing nothing.
    fn answer_question(&self, _request_id: Value, _answers: Value) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid(
            "This provider does not raise question-shaped requests".into(),
        ))
    }
    /// Reject a pending question this provider raised, as a dedicated channel
    /// from `respond`'s permission decline. See `answer_question`.
    fn reject_question(&self, _request_id: Value) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid(
            "This provider does not raise question-shaped requests".into(),
        ))
    }
    /// Ask the provider to report current subscription rate-limit usage.
    /// The response arrives asynchronously on the session's event stream.
    /// Providers without an on-demand usage query keep the default no-op.
    fn read_usage(&self) -> Result<(), BridgeError> {
        Ok(())
    }
    /// What this harness does with a compaction request Bridge forwards.
    ///
    /// The harness owns its live context window, so `/compact` belongs to it
    /// wherever it has a command for the job. The default is `Unsupported`,
    /// which is what routes the request to a Bridge checkpoint instead. See
    /// `docs/compaction-and-resume.md`.
    fn native_compaction(&self) -> NativeCompaction {
        NativeCompaction::Unsupported
    }
    /// Ask the harness to compact its own context.
    ///
    /// `focus` is only ever passed to a runtime that answered
    /// [`NativeCompaction::WithFocus`]. The default errs rather than returning
    /// `Ok`: a provider with no compaction command must fail at this seam, not
    /// report success for a compaction that never happened.
    fn compact_native(&self, _focus: Option<&str>) -> Result<(), BridgeError> {
        Err(BridgeError::Invalid(
            "This provider has no compaction command".into(),
        ))
    }
    /// Why the provider process died, once it has: exit status plus a bounded
    /// stderr tail. `None` while it is still running or when nothing useful
    /// was captured. Supervisors attach this to the synthetic failure they
    /// report when a worker exits without a typed result — the difference
    /// between "ended without reporting" and the provider's actual error.
    fn failure_context(&mut self) -> Option<String> {
        None
    }
    fn stop(&mut self, reason: ShutdownReason);
}

/// How much of a provider's stderr is retained for failure reporting. Enough
/// for a CLI's final error paragraph; never an unbounded transcript.
const STDERR_TAIL_LINES: usize = 30;
const STDERR_LINE_MAX_BYTES: usize = 500;

/// A bounded rolling tail of a child process's stderr, filled by a detached
/// reader thread so the pipe never backpressures the provider.
#[derive(Clone, Default)]
pub struct StderrTail {
    lines: Arc<Mutex<std::collections::VecDeque<String>>>,
    /// True when the reader thread read the end of the pipe.
    closed: Arc<std::sync::atomic::AtomicBool>,
}

impl StderrTail {
    /// Start capturing `child`'s stderr, if it was piped. Always returns a
    /// tail handle — an empty one when there is nothing to read.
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

    /// True when the tail holds the last line that the process wrote.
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

/// The standard [`AdapterRuntime::failure_context`] body for process-backed
/// runtimes: exit status (when the child has exited) plus the stderr tail.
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

/// The longest wait of [`with_startup_stderr`] for the exit and for the
/// last stderr lines.
const STARTUP_STDERR_WAIT: Duration = Duration::from_secs(1);

/// The error of a handshake that failed, with the exit status and the stderr
/// tail of the process. A config that a provider refuses shows only on
/// stderr, for example a Codex server key that left the config.
pub fn with_startup_stderr(
    error: BridgeError,
    child: &mut std::process::Child,
    stderr_tail: &StderrTail,
) -> BridgeError {
    with_startup_stderr_within(error, child, stderr_tail, STARTUP_STDERR_WAIT)
}

/// [`with_startup_stderr`] with `wait` as the longest wait.
fn with_startup_stderr_within(
    error: BridgeError,
    child: &mut std::process::Child,
    stderr_tail: &StderrTail,
    wait: Duration,
) -> BridgeError {
    let deadline = std::time::Instant::now() + wait;
    // The first line can arrive before the line that names the reason. The
    // pipe closes only after the last line.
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

/// Kills the wrapped child when the supervisor that spawned it dies. `Drop`
/// never runs after SIGKILL, a crash, or an aborted test binary, and boot
/// recovery only helps once something boots again — this monitor closes the
/// window in between by tearing the child down the moment the supervisor's
/// [`watchdog_script`] lifeline closes.
// The wrapper is its own process-group leader (configure_process_group runs
// on it), so `-$$` names the whole group: the child and anything it forked.
// Killing only `$child` would leave forked helpers as the very PID-1 orphans
// this monitor exists to prevent. TERM is ignored first so the group signal
// does not interrupt the wrapper's own escalation.
//
// `/bin/kill` is invoked by full path rather than as a bare `kill`: dash's
// builtin (the `/bin/sh` on Debian/Ubuntu, unlike bash on macOS) rejects
// `-- -$$` with "Illegal number: -" and silently no-ops behind the
// `2>/dev/null` redirect, so the group was never actually signaled on Linux.
//
// The watcher is killed with KILL: a TERM that lands before the subshell has
// dropped the inherited trap is lost. A failed `exec` redirection would end the
// shell, hence the test before it; `command exec` is no way around that, the
// bash 3.2 of macOS spins forever when a script that used it exits.
#[cfg(unix)]
const PARENT_WATCHDOG_SCRIPT: &str = r#"cmd="$1"; shift
if [ -p "/dev/fd/$bridge_lifeline" ]; then exec 4<"/dev/fd/$bridge_lifeline"; else bridge_lifeline=; fi
# POSIX shells may attach /dev/null to an asynchronous command's stdin when
# job control is unavailable. Save the real pipe before spawning: dash applies
# that default before <&0, so duplicating fd 0 in the child just keeps /dev/null.
# Close the extra descriptors in both processes after wiring the child's stdin.
exec 3<&0
"$cmd" "$@" <&3 3<&- 4<&- &
child=$!
exec 3<&-
trap 'trap "" TERM INT; /bin/kill -TERM -- -$$ 2>/dev/null' TERM INT
stop_group() {
  trap '' TERM
  /bin/kill -TERM -- -$$ 2>/dev/null
  sleep 2
  /bin/kill -KILL -- -$$ 2>/dev/null
  exit 143
}
if [ -n "$bridge_lifeline" ]; then
  # Nothing is ever written to the lifeline, so this read ends when the
  # supervisor does.
  { read -r _ <&4; stop_group; } </dev/null >/dev/null 2>&1 &
  watcher=$!
  exec 4<&-
  while :; do
    wait "$child"; status=$?
    # A signal ends the wait early; then the child is still there.
    kill -0 "$child" 2>/dev/null || break
  done
  # A signal can end the wait just as the child exits, and then the status is
  # the signal's. Asking again gives the child's own, or 127 if already given.
  if [ "$status" -gt 128 ]; then
    wait "$child" 2>/dev/null; own=$?
    [ "$own" -eq 127 ] || status=$own
  fi
  kill -KILL "$watcher" 2>/dev/null
  exit "$status"
fi
while kill -0 "$child" 2>/dev/null; do
  ppid=$(ps -o ppid= -p $$ 2>/dev/null | tr -d ' ')
  if [ -z "$ppid" ] || [ "$ppid" -le 1 ]; then stop_group; fi
  sleep 2 &
  wait $! 2>/dev/null
done
wait "$child""#;

/// [`PARENT_WATCHDOG_SCRIPT`] holding on to this process: the script inherits
/// the read end of a pipe whose write end only this process has, so the pipe
/// closes when the process ends, however it ends. Without a pipe the script
/// polls its parentage instead.
#[cfg(unix)]
fn watchdog_script() -> &'static str {
    use std::os::fd::AsRawFd;
    type Lifeline = (std::io::PipeReader, std::io::PipeWriter);
    // A static is never dropped, so both ends stay open until the process ends.
    static SCRIPT: std::sync::OnceLock<(String, Option<Lifeline>)> = std::sync::OnceLock::new();
    let (script, _) = SCRIPT.get_or_init(|| match lifeline_pipe() {
        Ok(lifeline) => (watchdog_script_on(lifeline.0.as_raw_fd()), Some(lifeline)),
        Err(_) => (PARENT_WATCHDOG_SCRIPT.to_owned(), None),
    });
    script
}

#[cfg(unix)]
fn watchdog_script_on(lifeline: std::os::fd::RawFd) -> String {
    format!("bridge_lifeline={lifeline}\n{PARENT_WATCHDOG_SCRIPT}")
}

/// A pipe whose read end children inherit and whose write end they do not.
#[cfg(unix)]
fn lifeline_pipe() -> std::io::Result<(std::io::PipeReader, std::io::PipeWriter)> {
    use std::os::fd::AsRawFd;
    let (reader, writer) = std::io::pipe()?;
    // SAFETY: `reader` owns the descriptor for the whole call.
    if unsafe { libc::fcntl(reader.as_raw_fd(), libc::F_SETFD, 0) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((reader, writer))
}

/// A `Command` for `executable` wrapped in the parent-death watchdog. The
/// wrapper shares the child's process group, so group termination and the
/// existing identity/tracking primitives keep working against the returned
/// process id; the child's exit status propagates through the wrapper.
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
        .arg(watchdog_script())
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

/// The executable and argument vector for an ACP child protected by the same
/// parent-death watchdog as Bridge's `std::process::Command` children.
///
/// `agent-client-protocol` owns ACP spawning and accepts command parts rather
/// than a prepared [`Command`], so this adapts the shared watchdog to that
/// boundary. ACP arguments are already UTF-8 by the protocol crate contract.
#[cfg(unix)]
pub fn supervised_acp_parts(executable: &Path, args: &[String]) -> (PathBuf, Vec<String>) {
    crate::runtime::assert_not_holding_db_for_process("adapter");
    if std::env::var_os(PARENT_WATCHDOG_DISABLE_ENV).is_some() {
        return (executable.to_path_buf(), args.to_vec());
    }
    let mut wrapped = vec![
        "-c".to_owned(),
        watchdog_script().to_owned(),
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
    // The "--" is load-bearing on Linux: procps kill otherwise treats the
    // negative pid as another option token and exits 0 without signalling
    // anything. macOS's kill happens to tolerate the bare form.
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

/// A cold-start phase observed at a real launch boundary — never emitted on a
/// timer, and never emitted for a harness where the boundary was not actually
/// reached. See [`crate::events::CoreEvent::SessionStartup`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupPhase {
    /// The provider's child process is about to be spawned (or has just been).
    Spawning,
    /// Waiting on the provider to become responsive: an OpenCode health poll,
    /// a Codex `initialize` round trip, the Claude Node sidecar booting.
    Handshake,
    /// The provider session itself (create or resume) has completed.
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

/// A launch-progress sink. Adapters call it at the real boundaries they
/// observe; callers with nothing to narrate (worker delegation, briefings,
/// suggestions) pass `None` rather than a no-op closure.
pub type StartupProgress<'a> = &'a dyn Fn(StartupPhase);

#[derive(Clone, Copy)]
pub struct StartRequest<'a> {
    /// The Bridge session this process serves, when there is one. Lets an
    /// interactive chat's tool server act for that chat (the notes tools).
    pub session_id: Option<&'a str>,
    pub cwd: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    /// The chat's speed tier, by the id the model's catalog row listed it
    /// under (`ModelOption::speed_tiers`): Claude `fast`, Codex `priority` or
    /// `ultrafast`. `None` is the provider's standard speed. Adapters without
    /// speed tiers ignore it.
    pub speed: Option<&'a str>,
    pub instructions: Option<&'a str>,
    pub write_mode: Option<WriteMode>,
    pub read_only_sandbox: Option<&'a ReadOnlySandbox>,
    /// Briefing authority, when this session is a briefing run.
    ///
    /// A separate axis from `write_mode`, not a rung of it: see
    /// [`crate::briefing_policy`]. Stated at every start site rather than
    /// defaulted, because an adapter that silently ignores it would run a
    /// briefing with a coding agent's tools.
    pub briefing: Option<&'a BriefingRuntimePolicy>,
    /// A top-level chat a person reads, as opposed to a worker or a background
    /// job. Decides attachments such as the `bridge` server. A separate axis from
    /// `write_mode`: configured chats carry an explicit write authority too.
    pub interactive: bool,
    /// The extra account this chat signs in with: the variables to set and to
    /// remove, prepared by [`crate::provider_accounts::prepare_launch`].
    /// `None` inherits the user's own login. Adapters without accounts ignore
    /// it; the others hand it to [`crate::provider_accounts::apply_account`].
    pub account: Option<&'a crate::provider_accounts::AccountLaunch>,
    /// See [`StartupProgress`].
    pub on_progress: Option<StartupProgress<'a>>,
}

// Manual, not derived: `on_progress` is a `&dyn Fn`, which has no `Debug` impl
// to derive against. Everything else prints as it always did.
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
    /// See [`StartRequest::session_id`]. A resumed or forked chat keeps its
    /// notes tools only if this is carried.
    pub session_id: Option<&'a str>,
    pub provider_session_id: &'a str,
    /// Fork `provider_session_id` into a NEW thread instead of resuming it in
    /// place. The native-fork restoration plan refuses an adapter without
    /// [`HarnessAdapter::supports_native_fork`] before ever building this
    /// request.
    pub fork: bool,
    pub cwd: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    /// See [`StartRequest::speed`].
    pub speed: Option<&'a str>,
    pub instructions: Option<&'a str>,
    pub write_mode: Option<WriteMode>,
    pub read_only_sandbox: Option<&'a ReadOnlySandbox>,
    /// See [`StartRequest::briefing`].
    pub briefing: Option<&'a BriefingRuntimePolicy>,
    /// See [`StartRequest::interactive`].
    pub interactive: bool,
    /// See [`StartRequest::account`].
    pub account: Option<&'a crate::provider_accounts::AccountLaunch>,
    /// See [`StartupProgress`].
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
    /// The launch a resume makes: every start field, the Bridge session
    /// included. Adapters resume through this so no field is dropped.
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
    /// True when the launch dropped the skills part of its tool launch. Only
    /// a Codex launch drops it, when its config has a `skills` key of the
    /// user or Bridge cannot read that config.
    pub skills_dropped: bool,
}

/// What one chat launch would run, one SHA-256 per named component: the
/// adoption key of a warm process (`crate::chat_prewarm`). Built from the
/// prepared command, never from the request that asked for it. Values are
/// hashed, never kept.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LaunchFingerprint {
    parts: BTreeMap<String, String>,
}

impl LaunchFingerprint {
    /// What `command` runs: `program`, `args`, `currentDir`, `account` (the
    /// variables the account sets and removes) and `env` (every other one).
    /// `minted` names the variables that hold a fresh value on every launch.
    pub(crate) fn of_command(command: &Command, account: Option<&crate::provider_accounts::AccountLaunch>, minted: &[&str]) -> Self {
        let mut fingerprint = Self::default();
        let args: Vec<_> = command.get_args().map(|arg| arg.to_string_lossy()).collect();
        fingerprint.insert("program", command.get_program().to_string_lossy().as_ref());
        fingerprint.insert("args", args.join("\0"));
        let folder = command.get_current_dir().map(|folder| folder.to_string_lossy().into_owned());
        fingerprint.insert("currentDir", folder.unwrap_or_default());
        let names: Vec<&str> =
            account.into_iter().flat_map(|account| account.set().map(|(name, _)| name).chain(account.removed())).collect();
        let (mut accounts, mut others) = (Vec::new(), Vec::new());
        for (name, value) in command.get_envs() {
            let name = name.to_string_lossy();
            if minted.contains(&name.as_ref()) {
                continue;
            }
            let line = format!("{name}={:?}", value.map(|value| value.to_string_lossy()));
            if names.contains(&name.as_ref()) { accounts.push(line) } else { others.push(line) }
        }
        accounts.sort();
        others.sort();
        fingerprint.insert("account", accounts.join("\n"));
        fingerprint.insert("env", others.join("\n"));
        fingerprint
    }

    /// Set one component to the hash of `value`.
    pub fn insert(&mut self, component: &str, value: impl AsRef<[u8]>) {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(value.as_ref());
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        self.parts.insert(component.to_owned(), hex);
    }

    /// The names of the components that differ, present on one side only
    /// included. Empty when the two launches are the same.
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

/// A warm chat launch: the process a chat start would spawn, spawned before
/// the chat exists and sent nothing, with the fingerprint of what it runs.
pub struct WarmStart {
    pub process: WarmProcess,
    pub fingerprint: LaunchFingerprint,
}

/// What a warm-up leaves running until its chat starts.
pub enum WarmProcess {
    /// The whole launch: nothing is left to do but send the first message.
    Started {
        started: StartedAdapter,
        /// Keep what the process says before adoption and hand it to the
        /// chat, instead of dropping it. Only for a harness that says nothing
        /// a chat must not see before its first prompt (an ACP agent's
        /// command list and config options).
        keep_early_frames: bool,
    },
    /// The process alone, with no conversation in it.
    Unopened(Box<dyn UnopenedChat>),
}

/// An agent process that is up and has no conversation yet, for an agent that
/// writes to its own history or settings when one opens: a draft never sent
/// must leave nothing there. The start that adopts it opens the conversation.
/// Dropping it stops the process.
pub trait UnopenedChat: Send {
    fn process_id(&self) -> u32;
    fn exited(&mut self) -> bool;
    /// Open the conversation of `request` in it, as a cold launch does right
    /// after its own spawn. An error leaves no process behind.
    fn open(self: Box<Self>, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError>;
}

/// The size and modification time of each of `files`, for a fingerprint: an
/// agent reads them when it starts, so a change after a warm-up makes the warm
/// process a different launch.
pub(crate) fn files_stamp(files: &[PathBuf]) -> String {
    files
        .iter()
        .map(|path| match std::fs::metadata(path) {
            Ok(metadata) => {
                let modified = metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0, |since| since.as_nanos());
                format!("{}\t{}\t{modified}\n", path.display(), metadata.len())
            }
            Err(_) => format!("{}\tmissing\n", path.display()),
        })
        .collect()
}

/// `folder` and each folder above it, up to the checkout it is in: where an
/// agent looks for a project's settings.
pub(crate) fn project_folders(folder: &Path) -> Vec<PathBuf> {
    let mut folders = Vec::new();
    for folder in folder.ancestors() {
        folders.push(folder.to_path_buf());
        if folder.join(".git").exists() {
            break;
        }
    }
    folders
}

/// A `BufRead` over lines handed through a frame queue: the reader a session
/// gets when another thread owns its process's stdout (an OpenCode event
/// stream, a prewarm pump). An empty read is the end of the stream.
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
    /// The id in [`Self::descriptor`]. An adapter whose descriptor starts a
    /// process overrides this, so naming the harness stays free.
    fn id(&self) -> String {
        self.descriptor().id
    }
    fn descriptor(&self) -> AdapterDescriptor;
    /// [`Self::descriptor`] for a launch, which checks the models and the
    /// sandboxes and never the sign-in: a harness that has to start a process
    /// to learn that leaves `auth_state` unknown here.
    fn launch_descriptor(&self) -> AdapterDescriptor {
        self.descriptor()
    }
    fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError>;
    /// Text completion has no workspace tools. Adapters with a separate
    /// transport/tool policy can override this without changing worker modes.
    fn start_completion(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        validate_start_compatibility(&self.descriptor(), &request)?;
        self.start(request)
    }
    /// A hidden PR reviewer: read-only file tools, no shell and no network,
    /// every permission request answered by Bridge. The default is a
    /// read-only start inside the caller's offline sandbox; an adapter whose
    /// read-only mode still asks before a shell (OpenCode) overrides it.
    fn start_reviewer(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        validate_start_compatibility(&self.descriptor(), &request)?;
        self.start(request)
    }
    /// A personal-app courier session that may ask for exactly one MCP tool
    /// (see `apps::courier`). Unsupported unless an adapter overrides it.
    fn start_app_courier(&self, _request: StartRequest<'_>, _permission: &str, _server: &str) -> Result<StartedAdapter, BridgeError> {
        Err(BridgeError::Invalid(format!("{} cannot run a personal app courier", self.descriptor().label)))
    }
    fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError>;
    /// Start an interactive chat. The tool launch travels beside the request.
    /// The default ignores it, so an adapter without tool levers starts as
    /// before.
    fn start_chat(&self, request: StartRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        self.start(request)
    }
    /// Resume an interactive chat, with its tool launch beside the request.
    fn resume_chat(&self, request: ResumeRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        self.resume(request)
    }
    /// Spawn exactly what [`Self::start_chat`] would spawn for `request`,
    /// say nothing of the person's to it, and say what it runs. `None` for a
    /// harness that cannot be warmed.
    fn prewarm_chat(&self, _request: StartRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<Option<WarmStart>, BridgeError> {
        Ok(None)
    }
    /// The fingerprint of the launch [`Self::start_chat`] would make for
    /// `request`, without spawning anything. `None` where
    /// [`Self::prewarm_chat`] is.
    fn chat_fingerprint(&self, _request: StartRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<Option<LaunchFingerprint>, BridgeError> {
        Ok(None)
    }
    fn supports_native_resume(&self) -> bool;
    /// Whether [`ResumeRequest::fork`] can fork a stored provider thread into
    /// a new one. Defaults to false: only harnesses with an explicit fork verb
    /// (Codex `thread/fork`, Claude's `forkSession`, OpenCode's
    /// `session/{id}/fork`) opt in.
    fn supports_native_fork(&self) -> bool {
        false
    }
    /// Whether this harness has a compaction command at all.
    ///
    /// The static half of the capability, asked without the adapters mutex
    /// held, because answering it can cost a process launch: Codex reads its
    /// app-server schema exactly as it does for resume and fork. The runtime's
    /// [`AdapterRuntime::native_compaction`] refines this with per-session
    /// state that only the live process knows.
    fn supports_native_compaction(&self) -> bool {
        false
    }
    /// Whether a thread of this harness can move to another account's home
    /// and resume there: its transcript is one file Bridge can copy
    /// ([`crate::thread_carry`]). Defaults to false.
    fn supports_cross_account_continuation(&self) -> bool {
        false
    }
    fn normalize(&self, value: &Value) -> Vec<agent::NormalizedEvent>;
    /// Drop any normalization state kept for `provider_session_id`. Called
    /// when the session's runtime is gone; adapters without per-session state
    /// ignore it.
    fn forget_session(&self, _provider_session_id: &str) {}
    /// Give the normalization state of `provider_session_id` the session
    /// totals of a stored `usage.updated` entry. `usage_event` is the stored
    /// payload of that entry. A native resume calls this before the first
    /// frame. Adapters whose usage needs no earlier totals ignore it.
    fn seed_usage_totals(&self, _provider_session_id: &str, _usage_event: &Value) {}
    /// Look again at whatever decides this harness's availability.
    ///
    /// A default no-op, because most adapters read availability fresh on every
    /// descriptor and have nothing recorded to go stale. An adapter that proves
    /// availability with a handshake and records the answer overrides this to
    /// take the probe again — off-thread, announcing through the discovery
    /// notify when it lands — because the recorded answer can be changed by
    /// things Bridge does not observe, a sign-in above all.
    fn refresh_availability(&self) {}

    /// Explicit first-run check for agents whose auth/catalog require session/new.
    /// Discovery remains passive; this check must not send a prompt.
    fn prepare_setup(&self) -> Result<(), BridgeError> {
        Ok(())
    }

    // The shared lifecycle (`harness_lifecycle`, `docs/harness-lifecycle.md`).
    // Each stage defaults to what Bridge did before the contract existed, so
    // an adapter that overrides none of them behaves as it always has. The
    // start stage is the launch verbs above, reached through a
    // [`PreparedLaunch`].

    /// What the host may rely on from this harness. `descriptor` is this
    /// adapter's own, read once by the caller.
    fn host_capabilities(&self, descriptor: &AdapterDescriptor) -> HostCapabilities {
        HostCapabilities::derive(
            descriptor,
            self.supports_native_resume(),
            self.supports_native_fork(),
            self.supports_native_compaction(),
        )
    }
    /// The adapter's own look at a launch the host has already gated. It may
    /// refuse; it cannot change the launch. It must not start a process or
    /// touch a provider session: failover prepares candidates it never starts.
    fn prepare(&self, _launch: &PreparedLaunch<'_>) -> Result<(), BridgeError> {
        Ok(())
    }
    /// Deliver one user turn to a running session of this harness.
    fn send(&self, runtime: &dyn AdapterRuntime, input: TurnInput<'_>) -> Result<(), BridgeError> {
        harness_lifecycle::send_default(runtime, input)
    }
    /// Say how a turn ended. The default reads a safety block first, then the
    /// provider's limit wording, then the failure class.
    fn resolve_outcome(&self, signal: &TerminalSignal<'_>) -> TurnOutcome {
        harness_lifecycle::resolve_default(signal)
    }
    /// Let go of a session: forget its normalization state, stop its process.
    fn cleanup(&self, runtime: &mut dyn AdapterRuntime, reason: ShutdownReason) {
        harness_lifecycle::cleanup_default(self, runtime, reason)
    }
}

pub struct AdapterRegistry {
    adapters: HashMap<String, Box<dyn HarnessAdapter>>,
    /// Agents installed from the ACP Registry. Separate from the built-ins
    /// because they come and go while Bridge runs (install, update, remove)
    /// and the built-ins never do; one [`AdapterRegistry::lookup`] serves both.
    registry_agents: RwLock<BTreeMap<String, Arc<dyn HarnessAdapter>>>,
}

/// An adapter found by [`AdapterRegistry::lookup`]: borrowed for a built-in,
/// shared for a registry agent so a concurrent removal cannot pull it out from
/// under a call in flight.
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

/// One compatibility contract for settings, routing, and adapter startup.
/// Roles map to the authority they require; descriptors state what the runtime
/// can enforce. Orchestrators additionally require the briefing boundary.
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

/// A speed the launch model does not list is dropped, not sent: a provider
/// can refuse an unknown service tier outright, and a stale choice must not
/// fail a turn after a model change.
pub(crate) fn supported_model_speed<'a>(descriptor: &AdapterDescriptor, model: Option<&str>, speed: Option<&'a str>) -> Option<&'a str> {
    let selected = descriptor.models.iter().find(|option|
        Some(option.id.as_str()) == model.or(descriptor.default_model.as_deref()));
    speed.filter(|value| selected.is_some_and(|model|
        model.speed_tiers.iter().any(|tier| tier.id == *value)
            // An explicit return to standard matters only where a faster tier
            // exists to return from.
            || (*value == STANDARD_SPEED && !model.speed_tiers.is_empty())))
}

/// The speed a person chose to go back to after a faster tier. Distinct from
/// no choice at all (`None`), which leaves the provider's own default alone.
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
    /// A registry with no adapters and no background discovery. For hosts and
    /// tests that need a `BridgeCore` without spawning provider processes.
    pub fn empty() -> Self {
        Self {
            adapters: HashMap::new(),
            registry_agents: RwLock::new(BTreeMap::new()),
        }
    }

    /// Claude alone, for the live chat-search measurement: no Codex or
    /// OpenCode discovery processes.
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

    /// `on_discovered` fires once a background adapter discovery finishes
    /// (successfully or not), so the host can tell the frontend to re-read
    /// adapter availability. Every adapter that discovers itself off-thread
    /// gets one: a probe that lands silently leaves its harness greyed out in
    /// the picker until some unrelated read happens to refresh health.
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
        // Cursor discovers itself the same way, and for a stronger reason: its
        // protocol support cannot be read off the filesystem and has to be
        // proved with a handshake, which is not something application setup can
        // wait on. It keeps the shared notify rather than a one-shot: its probe
        // is retaken after a sign-in, and each retake announces itself too.
        registry.register(Box::new(cursor_adapter::CursorAdapter::new(
            on_discovered.clone(),
        )))?;
        registry.register(Box::new(grok_adapter::GrokAdapter::new(on_discovered.clone())))?;
        registry.register(Box::new(pi_adapter::PiAdapter::new(on_discovered)))?;
        Ok(registry)
    }

    pub fn register(&mut self, adapter: Box<dyn HarnessAdapter>) -> Result<(), BridgeError> {
        let id = adapter.id();
        if id.trim().is_empty() {
            return Err(BridgeError::Invalid("Adapter id cannot be empty".into()));
        }
        if self.adapters.contains_key(&id) {
            return Err(BridgeError::Invalid(format!("Duplicate adapter id: {id}")));
        }
        self.adapters.insert(id, adapter);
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

    /// Add, or replace after an update, an agent installed from the ACP
    /// Registry. A registry agent can never take a built-in's id: the
    /// built-in always wins, so an install cannot shadow Claude or Codex.
    pub fn register_registry_agent(&self, adapter: Arc<dyn HarnessAdapter>) -> Result<(), BridgeError> {
        let id = adapter.id();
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

    /// Remove a registry agent. Returns whether one was registered.
    pub fn unregister_registry_agent(&self, id: &str) -> bool {
        self.registry_agents
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(id)
            .is_some()
    }

    /// Run `f` against an installed registry agent's adapter.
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

    /// Display label, primary variable, and override variables for an installed
    /// registry ACP agent that authenticates with an environment variable.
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

    /// Ask one adapter to re-establish its availability.
    ///
    /// A no-op for an unknown id: the caller names whichever provider just
    /// finished a sign-in, and not every provider has a structured adapter.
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

    /// One adapter's descriptor. Building a descriptor can run the harness's
    /// `--version` or a Keychain lookup, so a caller that needs one harness
    /// must not pay for all of them.
    pub fn descriptor(&self, id: &str) -> Option<AdapterDescriptor> {
        self.lookup(id).map(|adapter| adapter.descriptor())
    }

    /// What a launch on `id` is checked against. See
    /// [`HarnessAdapter::launch_descriptor`].
    pub fn launch_descriptor(&self, id: &str) -> Option<AdapterDescriptor> {
        self.lookup(id).map(|adapter| adapter.launch_descriptor())
    }

    /// [`Self::launch_descriptor`] of every adapter, for choosing one to
    /// launch on. No sign-in is read.
    pub fn launch_descriptors(&self) -> Vec<AdapterDescriptor> {
        let mut descriptors: Vec<_> = self
            .adapters
            .values()
            .map(|adapter| adapter.launch_descriptor())
            .chain(self.registry_snapshot().iter().map(|adapter| adapter.launch_descriptor()))
            .collect();
        descriptors.sort_by(|a, b| a.id.cmp(&b.id));
        descriptors
    }

    /// Every adapter's descriptor, by id. The adapters are asked side by side:
    /// one that waits for its harness's `--version` does not hold up the rest.
    pub fn descriptors(&self) -> Vec<AdapterDescriptor> {
        let installed = self.registry_snapshot();
        let adapters: Vec<&dyn HarnessAdapter> = self
            .adapters
            .values()
            .map(|adapter| &**adapter)
            .chain(installed.iter().map(|adapter| &**adapter))
            .collect();
        let mut descriptors: Vec<_> = thread::scope(|scope| {
            let asked: Vec<_> = adapters
                .iter()
                .map(|adapter| scope.spawn(move || adapter.descriptor()))
                .collect();
            asked
                .into_iter()
                .map(|asked| asked.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic)))
                .collect()
        });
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

    /// `start` for an interactive chat, with its tool launch beside the
    /// request.
    pub fn start_chat(
        &self,
        id: &str,
        request: StartRequest<'_>,
        tools: Option<&ToolLaunch>,
    ) -> Result<StartedAdapter, BridgeError> {
        self.launch(self.prepare(id, LaunchPlan::chat(request, tools))?)
    }

    /// A warm chat launch on `id`, through the same gates and narrowing as
    /// [`Self::start_chat`]. `None` when the harness cannot be warmed.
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

    /// The fingerprint of the chat launch [`Self::start_chat`] would make on
    /// `id`, after the same gates and narrowing. Spawns nothing.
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

    /// `resume` for an interactive chat, with its tool launch beside the
    /// request.
    pub fn resume_chat(
        &self,
        id: &str,
        request: ResumeRequest<'_>,
        tools: Option<&ToolLaunch>,
    ) -> Result<StartedAdapter, BridgeError> {
        self.launch(self.prepare(id, LaunchPlan::resume_chat(request, tools))?)
    }

    /// A built-in or an installed registry agent, as [`Self::lookup`] finds it.
    fn registered(&self, id: &str) -> Result<AdapterRef<'_>, BridgeError> {
        self.lookup(id)
            .ok_or_else(|| BridgeError::Invalid(format!("No structured adapter is registered for {id}")))
    }

    /// The prepare stage: run the host gates for a launch on `id`, then let
    /// the adapter refuse it. Starts nothing, so failover can ask it of every
    /// candidate before choosing one. Every launch verb goes through here.
    pub fn prepare<'a>(&self, id: &str, plan: LaunchPlan<'a>) -> Result<PreparedLaunch<'a>, BridgeError> {
        let adapter = self.registered(id)?;
        let prepared = harness_lifecycle::prepare_launch(id, &*adapter, plan)?;
        adapter.prepare(&prepared)?;
        Ok(prepared)
    }

    /// The start stage: launch what [`Self::prepare`] passed, on the adapter
    /// it was prepared for.
    pub fn launch(&self, prepared: PreparedLaunch<'_>) -> Result<StartedAdapter, BridgeError> {
        let adapter = self.registered(prepared.adapter_id())?;
        harness_lifecycle::start_prepared(&*adapter, prepared)
    }

    /// What the host may rely on from `id`, or `None` for an unknown id.
    /// Reads the descriptor, which can cost a `--version` run.
    pub fn host_capabilities(&self, id: &str) -> Option<HostCapabilities> {
        let adapter = self.lookup(id)?;
        Some(adapter.host_capabilities(&adapter.descriptor()))
    }

    /// The resolve stage for `id`. An unknown id gets the default reading.
    pub fn resolve_outcome(&self, id: &str, signal: &TerminalSignal<'_>) -> TurnOutcome {
        match self.lookup(id) {
            Some(adapter) => adapter.resolve_outcome(signal),
            None => harness_lifecycle::resolve_default(signal),
        }
    }

    /// The cleanup stage for `id`. An unknown id still has its process
    /// stopped.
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

    /// Every provider frame passes through here, so this is where each
    /// `error` event gets its failure class (`data.failure`), once, for every
    /// adapter alike.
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
            .launch_descriptor();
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

    /// Resolve a model a session pinned itself to, preserving the pinned model's
    /// own tier when it is still selectable. A pin that has dropped out of the
    /// live catalogue (a renamed or retired id, e.g. an old `fable-5-1`) falls
    /// back to the Standard tier default with a warning rather than failing the
    /// session start with a raw provider "unknown model" error.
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
    /// Child session id → root session id. The `task` tool's subagent
    /// sessions are normalized in their root's stream, so a child's frames
    /// never open a second turn and can be tagged as subagent work.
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
        // An old discovery error must not keep reporting a repaired runtime's
        // start blocker while its new catalog is being loaded.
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
                // A settings edit or provider sign-in may have published a newer
                // catalog while this process was running. Never overwrite it.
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
                // Keep the last known-good catalog so a transient discovery
                // failure does not degrade a working setup; the error is
                // surfaced alongside it.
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

/// Whether OpenCode can start, and if not why and which kind of problem it
/// is. The runtime comes first (not installed, a configured path that is gone,
/// a version that cannot be read or is too old: it cannot start), then the
/// catalog (no connected models, still starting, or the error discovery
/// reported: it starts but is not ready, and a signed-out OpenCode reports
/// these too, so signing in may be the repair).
///
/// Every unavailable state names a reason: install status must be
/// distinguishable from auth status, and "unavailable" with no reason reads as
/// a signed-out problem to the usage widget.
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
    fn id(&self) -> String {
        "opencode".into()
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
        // The executable a start would run, checked before the models: a
        // cached model list must not make an OpenCode that cannot start read
        // as available.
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
            // A read-only worker runs `opencode serve` inside the read-only
            // sandbox; only `BRIDGE_READ_ONLY_NETWORK=deny`, which takes its
            // loopback socket away, removes that mode.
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
        opencode_adapter::start_chat_with_settings(request, &settings, tools).map(StartedAdapter::from)
    }
    /// The server with no session in it ([`opencode_adapter::Server`]).
    fn prewarm_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<Option<WarmStart>, BridgeError> {
        self.ensure_model_is_selectable(request.model)?;
        let warmed = opencode_adapter::prewarm_chat(request, &self.settings(), tools)?;
        Ok(warmed.map(|(server, fingerprint)| WarmStart { process: WarmProcess::Unopened(Box::new(server)), fingerprint }))
    }
    fn chat_fingerprint(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<Option<LaunchFingerprint>, BridgeError> {
        self.ensure_model_is_selectable(request.model)?;
        opencode_adapter::chat_fingerprint(request, &self.settings(), tools)
    }
    fn start_app_courier(&self, request: StartRequest<'_>, permission: &str, server: &str) -> Result<StartedAdapter, BridgeError> {
        opencode_adapter::start_courier_with_settings(request, &self.settings(), permission, server).map(StartedAdapter::from)
    }
    fn start_reviewer(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.ensure_model_is_selectable(request.model)?;
        opencode_adapter::start_reviewer_with_settings(request, &self.settings()).map(StartedAdapter::from)
    }
    fn start_completion(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.ensure_model_is_selectable(request.model)?;
        opencode_adapter::start_completion_with_settings(request, &self.settings()).map(StartedAdapter::from)
    }
    fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.resume_chat(request, None)
    }
    fn resume_chat(&self, request: ResumeRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        self.ensure_model_is_selectable(request.model)?;
        let settings = self.settings();
        opencode_adapter::resume_chat_with_settings(request, &settings, tools).map(StartedAdapter::from)
    }
    fn supports_native_resume(&self) -> bool {
        self.catalog.read().unwrap().is_some()
    }
    fn supports_native_fork(&self) -> bool {
        true
    }
    fn supports_native_compaction(&self) -> bool {
        true
    }
    /// Every session takes image attachments: the runtime's
    /// `supports_images` is a constant `true`.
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
        // "default" aggregates events that arrive without a session id;
        // per-session teardown must not evict it.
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
    // `astra` is OpenAI's top Codex tier (GPT-6-Astra, "our most capable model
    // for complex, demanding work"). Without it the strongest model a provider
    // offers falls through to standard, which is the one mistake this heuristic
    // must not make.
    } else if ["opus", "fable", "sol", "astra", "strong", "pro", "max"]
        .iter()
        .any(|part| name.contains(part))
    {
        CapabilityTier::Strong
    } else {
        CapabilityTier::Standard
    }
}

/// One model a provider reports at discovery time, before Bridge's promotion
/// policy runs. Adapters supply facts only; `is_default` and the effort levels
/// come straight off the provider's own catalogue row.
#[derive(Debug, Clone)]
pub struct DiscoveredModel {
    pub id: String,
    pub label: String,
    /// The provider marks this as its own default for the (inferred) tier.
    pub is_default: bool,
    /// Reasoning effort levels the provider says this model accepts.
    /// `None` means the row omitted the ladder, so a curated ladder can stay.
    /// `Some`, including an empty list, is the provider's answer.
    pub supported_effort_levels: Option<Vec<String>>,
    /// Faster service tiers the provider lists for this model.
    pub speed_tiers: Vec<crate::model::SpeedTier>,
}

/// Priority handed to a discovered model the provider marks as its default. Set
/// far above any curated priority so the provider's newest default wins its tier
/// promotion over Bridge's curated fallback.
const DISCOVERED_DEFAULT_PRIORITY: i64 = 1_000;

/// The id a descriptor advertises as its default: Bridge's promoted Standard
/// model, else any promoted tier default, else the provider's own fallback id.
/// Reflects a live catalogue whose promoted default outran the curated one,
/// rather than a hardcoded model that discovery has since superseded.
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
                // Curated entries stay authoritative for tier; discovery
                // refreshes the display name and effort levels. A model the
                // provider now marks default outranks the curated priority so
                // the live default wins its tier, otherwise curation holds. This
                // keeps tier defaults deterministic across machines whatever
                // order a live provider lists its models in.
                Some(fallback) => {
                    let mut merged = fallback.clone();
                    merged.label = label;
                    // An omitted ladder keeps curation. An explicit list,
                    // including an empty one, replaces it — a model that
                    // reports no effort knob must not inherit a false control.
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
                        // A provider default wins its tier; every other
                        // discovery stays strictly below curated priority so it
                        // never steals a tier default.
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
/// Reasoning efforts the curated Codex catalog advertises until live discovery
/// reports `supportedReasoningEfforts`. Order is the picker's low-to-ceiling
/// ladder; a live list replaces it, and an explicit empty list clears it.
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
    fn id(&self) -> String {
        "codex".into()
    }
    fn descriptor(&self) -> AdapterDescriptor {
        let availability = codex_adapter::availability();
        // One owned snapshot releases the read lock before building the
        // descriptor. Re-entering it can deadlock behind a pending refresh
        // writer while an earlier field's temporary guard is still alive.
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
        codex_adapter::start_chat(request, tools).map(StartedAdapter::from)
    }
    fn start_completion(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        validate_start_compatibility(&self.descriptor(), &request)?;
        codex_adapter::start_completion(request).map(StartedAdapter::from)
    }
    /// The process with no thread in it ([`codex_adapter::WarmCodex`]).
    fn prewarm_chat(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<Option<WarmStart>, BridgeError> {
        let warmed = codex_adapter::prewarm_chat(request, tools)?;
        Ok(warmed.map(|(warm, fingerprint)| WarmStart { process: WarmProcess::Unopened(Box::new(warm)), fingerprint }))
    }
    fn chat_fingerprint(&self, request: StartRequest<'_>, tools: Option<&ToolLaunch>) -> Result<Option<LaunchFingerprint>, BridgeError> {
        codex_adapter::chat_fingerprint(request, tools)
    }
    fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
        self.resume_chat(request, None)
    }
    fn resume_chat(&self, request: ResumeRequest<'_>, tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
        codex_adapter::resume_chat(request, tools).map(StartedAdapter::from)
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
    /// Every session takes image attachments: the runtime's
    /// `supports_images` is a constant `true`. Its failures carry typed
    /// codes, which `codex_adapter::failure::read` reads.
    fn host_capabilities(&self, descriptor: &AdapterDescriptor) -> HostCapabilities {
        HostCapabilities {
            images: Some(true),
            typed_failure_codes: true,
            ..HostCapabilities::derive(descriptor, self.supports_native_resume(), self.supports_native_fork(), self.supports_native_compaction())
        }
    }
    /// Codex's own typed codes decide a limit; see `codex_adapter::failure`.
    fn resolve_outcome(&self, signal: &TerminalSignal<'_>) -> TurnOutcome {
        codex_adapter::failure::resolve_outcome_at(signal, chrono::Utc::now())
    }
    // `cleanup` stays on the default: Codex's normalization state is keyed by
    // the session's provider id, so forgetting that id and then stopping the
    // process is already its whole teardown.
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
impl ClaudeAdapter {
    fn described(&self, auth_state: crate::model::AuthState) -> AdapterDescriptor {
        let availability = claude_adapter::availability();
        // Keep the model list, default, and diagnostics from the same read,
        // without recursively locking against a concurrent discovery writer.
        let catalog = self.models.read().unwrap().clone();
        let default_model = promoted_default_model(&catalog.models, claude_adapter::DEFAULT_MODEL);
        AdapterDescriptor {
            id: "claude".into(),
            label: "Claude Code".into(),
            available: availability.available(),
            auth_state,
            version: availability.version,
            capabilities: [
                "messages",
                "streaming",
                "reasoning",
                "tools",
                "commands",
                // Edit/Write/MultiEdit/NotebookEdit normalize to file_change.*
                // events with a synthesized diff, so Claude advertises the same
                // file_changes surface as Codex/OpenCode.
                "file_changes",
                "approvals",
                "usage",
                "interrupt",
                "briefings",
                // The sidecar drives one streaming-input query, so a user
                // message written mid-turn is consumed by the turn in flight
                // rather than starting a second one.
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
}

impl HarnessAdapter for ClaudeAdapter {
    fn as_any(&self) -> &dyn Any {
        self
    }
    fn id(&self) -> String {
        "claude".into()
    }
    fn descriptor(&self) -> AdapterDescriptor {
        self.described(claude_adapter::auth_state())
    }
    /// The sign-in is a Keychain read, which starts `security` on macOS.
    fn launch_descriptor(&self) -> AdapterDescriptor {
        self.described(crate::model::AuthState::Unknown)
    }
    fn refresh_availability(&self) {
        // "Check again" lands here: read `node --version` afresh, since a
        // version-manager shim changes version without its file changing.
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
            process: WarmProcess::Started {
                started: StartedAdapter {
                    runtime: Box::new(started.runtime),
                    reader: Box::new(started.reader),
                    startup_messages: started.startup_messages,
                    skills_dropped: false,
                },
                keep_early_frames: false,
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
    fn supports_native_fork(&self) -> bool {
        true
    }
    fn supports_native_compaction(&self) -> bool {
        true
    }
    fn supports_cross_account_continuation(&self) -> bool {
        true
    }
    /// Every session takes image attachments: the runtime's
    /// `supports_images` is a constant `true`. Its failures carry typed
    /// codes, which `claude_adapter::failure::read` reads.
    fn host_capabilities(&self, descriptor: &AdapterDescriptor) -> HostCapabilities {
        HostCapabilities {
            images: Some(true),
            typed_failure_codes: true,
            ..HostCapabilities::derive(descriptor, self.supports_native_resume(), self.supports_native_fork(), self.supports_native_compaction())
        }
    }
    /// Claude's own typed codes decide a limit; see `claude_adapter::failure`.
    fn resolve_outcome(&self, signal: &TerminalSignal<'_>) -> TurnOutcome {
        claude_adapter::failure::resolve_outcome_at(signal, chrono::Utc::now())
    }
    // `cleanup` stays on the default: Claude's normalization state is keyed by
    // the session's provider id, so forgetting that id and then stopping the
    // process is already its whole teardown.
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
    /// The SDK restores the session totals at a resume, so the first result
    /// of the new process is a share of one turn only after this seed.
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
        // Every adapter resumes through `as_start`, so none can drop the session.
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
        // A recursive read can deadlock behind the pending refresh writer on
        // Linux. Bound the regression itself so it fails instead of hanging CI.
        let result = completed.recv_timeout(Duration::from_secs(30));
        stop.store(true, Ordering::Release);
        result.expect("descriptor reads must complete while the catalog is refreshed");
        reader.join().unwrap();
        writer.join().unwrap();
    }

    #[test]
    fn a_provider_with_no_compaction_command_says_so_at_the_seam() {
        // The default must not be a silent Ok: reporting success for a
        // compaction that never happened would leave the reader believing a
        // full context had been relieved.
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
        // Same rule for a direct tool call: a provider without one refuses at
        // the seam rather than writing a frame nothing will ever answer.
        assert!(bare.call_tool("c1", "mcp__s__t", &serde_json::json!({})).is_err());
    }

    #[test]
    fn the_static_capability_defaults_to_no_command() {
        // Read through the registry, off the adapters mutex, because a harness
        // may have to launch a process to answer. A harness that has not opted
        // in must answer no without being asked to prove it.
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

    /// A native resume that comes back on another session is not a resume:
    /// the new process is stopped and the caller's fallback runs, so a chat
    /// never quietly carries on in someone else's conversation.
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

    /// A harness without tool levers that records each start and resume.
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

    /// A harness without tool levers starts and resumes as before: the default
    /// `start_chat` and `resume_chat` hand the same request to `start` and
    /// `resume`, and the registry keeps each of its checks.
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

        // A tool launch does not skip a registry check: a sandbox that the
        // harness cannot enforce still refuses before the adapter runs.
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
        // Keep this test focused on the version refresh, without a server.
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
        // A subsequent failed discovery keeps the usable catalog and notifies again.
        adapter.refresh_catalog_with(|_, _| Err(BridgeError::Invalid("transient failure".into())));
        notified.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        assert!(adapter.descriptor().available);
        assert_eq!(adapter.catalog_error.read().unwrap().as_deref(), Some("transient failure"));
        // The public Check again hook must actually schedule discovery too.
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

    /// Codex whose installed copy is too old: every start is refused with the
    /// adapter's own sentence, word for word, and the adapter never runs.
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

    /// "Check again" reaches every adapter through `refresh_model_catalogs`,
    /// and for OpenCode that reads a failed `--version` again.
    #[cfg(unix)]
    #[test]
    fn check_again_reads_a_failed_opencode_version_again() {
        let dir = tempfile::tempdir().unwrap();
        let answer = dir.path().join("answer");
        let executable = dir.path().join("opencode");
        // The executable's file never changes; what it prints does.
        crate::test_exec::write_executable(&executable, format!("#!/bin/sh\ncat '{}' || exit 1\n", answer.display())).unwrap();
        let adapter = availability_opencode(&executable);
        adapter.refreshing.store(true, Ordering::Release);
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(adapter)).unwrap();
        let descriptor = |registry: &AdapterRegistry| registry.descriptors().into_iter().find(|d| d.id == "opencode").unwrap();
        let reason = |registry: &AdapterRegistry| descriptor(registry).unavailable_reason;

        let unreadable = opencode_adapter::unreadable_version_message(&executable);
        assert_eq!(reason(&registry).as_deref(), Some(unreadable.as_str()));
        // The descriptor copies the kind from the same answer as the sentence.
        assert_eq!(descriptor(&registry).unavailable_kind, Some(crate::model::UnavailableKind::CannotStart));
        std::fs::write(&answer, "1.0.0\n").unwrap();
        registry.refresh_model_catalogs();
        assert_eq!(
            reason(&registry).as_deref(),
            Some(opencode_adapter::incompatible_version_message("1.0.0").as_str()),
        );
        assert_eq!(descriptor(&registry).unavailable_kind, Some(crate::model::UnavailableKind::CannotStart));
    }

    /// An OpenCode that starts but has no models yet sends the readiness
    /// sentence with `NotReady`; once a usable model arrives it sends neither.
    #[cfg(unix)]
    #[test]
    fn an_opencode_descriptor_is_not_ready_until_a_model_is_usable() {
        use crate::model::UnavailableKind;
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("opencode");
        crate::test_exec::write_executable(&executable, "#!/bin/sh\necho 1.18.3\n").unwrap();
        crate::binary::forget_version(&executable);
        // Built by hand: `new` starts a real discovery in the background,
        // which would race the states this test sets.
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
        // The first seed sets the totals. A second seed finds them and changes nothing.
        claude.seed_usage_totals("s", &stored(100, 1.0));
        claude.seed_usage_totals("s", &stored(500, 5.0));
        let (tokens, cost) = share(claude.normalize(&result(130, 1.25)));
        assert_eq!(tokens, 30);
        assert!((cost - 0.25).abs() < 1e-9, "{cost}");
        // A seed after a result of this process keeps the totals of the process.
        claude.seed_usage_totals("s", &stored(10, 0.1));
        let (tokens, cost) = share(claude.normalize(&result(150, 1.5)));
        assert_eq!(tokens, 20);
        assert!((cost - 0.25).abs() < 1e-9, "{cost}");
        // A refused seed makes no state.
        claude.seed_usage_totals("t", &serde_json::json!({"data": {"totalCostUsd": 1.0}, "providerMeta": {"adapter": "codex"}}));
        assert!(!claude.streams.lock().unwrap().contains_key("t"));

        // Codex and OpenCode keep the default, which does nothing.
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
        // The SDK's own order: its default first, then aliases, then older
        // releases oldest first.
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
        // Promotion is untouched: the SDK default still wins Strong.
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
        // A model that reports no effort levels stays empty — the picker hides
        // the control rather than offering a fixed list it does not accept.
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
        // A discovery the provider does not mark default keeps curation
        // authoritative; discovery only refreshed the display name and added the
        // new release alongside it.
        assert_eq!(standard_default.id, "gpt-5.6-terra");
        assert_eq!(standard_default.label, "GPT Terra Refreshed");
        assert!(resolved
            .iter()
            .any(|model| model.id == "gpt-6-new" && !model.default_for_tier));
    }

    #[test]
    fn a_discovered_provider_default_becomes_the_tier_default() {
        let fallback = codex_fallback_candidates();
        // A brand-new model the provider now marks as its own default. Its name
        // carries no tier keyword, so it infers to Standard and must outrank the
        // curated Standard default.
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
        // The curated model is still selectable, just no longer the default.
        assert!(resolved
            .iter()
            .any(|model| model.id == "gpt-5.6-terra" && !model.default_for_tier));
    }

    /// Every tier keyword earns its place by naming a model a provider actually
    /// ships, and the strongest model on offer must never fall through to
    /// standard — `gpt-6-astra` is OpenAI's top Codex tier and did exactly that.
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
        // The default is a no-op and an unknown id has nothing to do — both
        // must be safe to call with whatever provider a login pane just ran.
        registry.refresh_availability("fake");
        registry.refresh_availability("no-such-provider");
        assert_eq!(REFRESHED.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn registry_agents_register_and_unregister_at_runtime() {
        // A shared registry, the way the core holds it: no `&mut` after boot.
        let registry = Arc::new(AdapterRegistry::empty());
        assert!(registry.descriptor("fake").is_none());
        registry.register_registry_agent(Arc::new(Fake)).unwrap();
        assert_eq!(registry.descriptor("fake").unwrap().label, "Fake");
        assert!(registry.descriptors().iter().any(|descriptor| descriptor.id == "fake"));
        assert!(!registry.supports_native_resume("fake"));
        // An update replaces it in place.
        registry.register_registry_agent(Arc::new(Fake)).unwrap();
        assert_eq!(registry.descriptors().iter().filter(|descriptor| descriptor.id == "fake").count(), 1);
        assert!(registry.unregister_registry_agent("fake"));
        assert!(registry.descriptor("fake").is_none());
        assert!(!registry.unregister_registry_agent("fake"));
    }

    /// The lifecycle stages find an installed ACP agent the way every other
    /// registry call does: a launch reaches its adapter rather than failing as
    /// unregistered, and it has capabilities. Once removed, it is unknown again.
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
    fn registering_an_adapter_never_builds_its_descriptor() {
        struct Named;
        impl HarnessAdapter for Named {
            fn as_any(&self) -> &dyn Any {
                self
            }
            fn id(&self) -> String {
                "named".into()
            }
            fn descriptor(&self) -> AdapterDescriptor {
                panic!("a descriptor can start a process; registration must not")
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
            fn normalize(&self, _message: &Value) -> Vec<agent::NormalizedEvent> {
                Vec::new()
            }
        }
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(Named)).unwrap();
        assert!(registry.adapters.contains_key("named"));
    }

    #[test]
    fn every_built_in_id_is_its_descriptor_id() {
        let registry = AdapterRegistry::built_in().unwrap();
        for (id, adapter) in &registry.adapters {
            assert_eq!(id, &adapter.descriptor().id);
        }
    }

    /// Each adapter waits for the other, so asking them in turn would time out.
    #[test]
    fn descriptors_ask_the_adapters_side_by_side() {
        struct Meeting(&'static str, Arc<(Mutex<usize>, std::sync::Condvar)>);
        impl HarnessAdapter for Meeting {
            fn as_any(&self) -> &dyn Any {
                self
            }
            fn id(&self) -> String {
                self.0.into()
            }
            fn descriptor(&self) -> AdapterDescriptor {
                let (arrived, bell) = &*self.1;
                let mut arrived = arrived.lock().unwrap();
                *arrived += 1;
                bell.notify_all();
                let (_arrived, waited) = bell
                    .wait_timeout_while(arrived, Duration::from_secs(20), |arrived| *arrived < 2)
                    .unwrap();
                assert!(!waited.timed_out(), "{} was asked alone", self.0);
                AdapterDescriptor { id: self.0.into(), ..Fake.descriptor() }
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
            fn normalize(&self, _message: &Value) -> Vec<agent::NormalizedEvent> {
                Vec::new()
            }
        }
        let meeting = Arc::new((Mutex::new(0), std::sync::Condvar::new()));
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(Meeting("b", meeting.clone()))).unwrap();
        registry.register(Box::new(Meeting("a", meeting))).unwrap();
        let ids: Vec<_> = registry.descriptors().into_iter().map(|descriptor| descriptor.id).collect();
        assert_eq!(ids, ["a", "b"]);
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

    /// The descriptor is the router's only source of truth about what a harness
    /// can start. OpenCode runs read-only workers inside the sandbox, and only
    /// a deny-all network setting (no loopback for its own server) takes that
    /// mode away, so the descriptor advertises exactly that.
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

    /// Install status and auth status are reported through separate fields:
    /// an unresolved binary must never coerce the credential probe into
    /// `SignedOut`, since the two can genuinely disagree (a user can sign in
    /// once and later uninstall the CLI).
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
        // A model id that has dropped out of the live catalogue must not fail the
        // session start; it resolves to the Standard tier default and warns.
        let stale = registry
            .resolve_pinned_model("claude", "fable-5-1-retired")
            .unwrap();
        assert_eq!(stale.actual_model, "sonnet");
        assert!(stale
            .warning
            .as_deref()
            .is_some_and(|text| text.contains("fable-5-1-retired")));

        // A model still in the catalogue keeps its own tier and never warns.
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
        // Waiting for the child does not drain the capture thread. Seeing the
        // first line ("boot") is not evidence that its final error arrived.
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
        // The reason comes after a pause, so a wait for the first line alone
        // would lose it.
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
        // A long limit: the wait ends when the pipe closes and the child
        // exits, so a slow machine cannot cut the tail.
        let ended = BridgeError::Adapter("the handshake ended".into());
        let error = with_startup_stderr_within(ended, &mut child, &tail, Duration::from_secs(60)).to_string();
        assert!(error.contains("the handshake ended"), "{error}");
        assert!(error.contains("exit status: 1"), "{error}");
        assert!(error.contains("invalid transport in mcp_servers.github"), "{error}");

        // A process that does not stop keeps the first error after the wait.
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
        // A child's completion must not close the root's turn, and its text is
        // tagged as subagent work inside the root's stream.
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
        // Open a root turn.
        assert_eq!(adapter.normalize(&serde_json::json!({"type": "session.created", "properties": {"sessionID": "root", "info": {"id": "root", "title": "root"}}})).first().map(|event| event.kind.as_str()), Some("session.started"));
        let busy = adapter.normalize(&serde_json::json!({"type": "session.status", "properties": {"sessionID": "root", "status": {"type": "busy"}}}));
        assert!(busy.iter().any(|event| event.kind == "turn.started"), "the root turn opens: {busy:?}");
        // The reader stamps an id-less `session.error` with the root id before
        // it reaches the queue; the registry must then fail the *root* turn —
        // not a shared "default" state — so the next busy opens a fresh turn.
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
        // macOS's /bin/sh is bash; exercise dash there too when available.
        // Linux CI already exercises dash through /bin/sh.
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
            // Drop the writer before waiting so the real child observes EOF.
            let write_result = child.stdin.take().unwrap().write_all(input);
            let output = child.wait_with_output().unwrap();
            assert!(write_result.is_ok(), "{} closed its input: {write_result:?}", shell.display());
            assert!(output.status.success(), "{}: {:?}", shell.display(), output);
            assert_eq!(output.stdout, input, "{} discarded the provider's stdin", shell.display());
        }
    }

    /// The lifeline form of the script: input and exit status pass through, an
    /// exit is reported at once, and closing the pipe takes the whole group
    /// down even when it ignores TERM.
    #[cfg(unix)]
    #[test]
    fn watchdog_on_a_lifeline_passes_the_exit_through_and_reaps_when_it_closes() {
        use std::io::Write;
        use std::os::fd::AsRawFd;
        use std::time::Instant;

        let mut shells = vec![PathBuf::from("/bin/sh")];
        if let Ok(dash) = which::which("dash") {
            shells.push(dash);
        }
        for shell in shells {
            let (reader, writer) = lifeline_pipe().unwrap();
            let script = watchdog_script_on(reader.as_raw_fd());
            let wrap = |inner: &str| {
                let mut command = Command::new(&shell);
                command
                    .args(["-c", &script, "bridge-watchdog", "/bin/sh", "-c", inner])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                configure_process_group(&mut command);
                command.spawn().unwrap()
            };

            let mut child = wrap("cat; exit 7");
            child.stdin.take().unwrap().write_all(b"one frame\n").unwrap();
            let started = Instant::now();
            let output = child.wait_with_output().unwrap();
            assert_eq!(output.status.code(), Some(7), "{}: {output:?}", shell.display());
            assert_eq!(output.stdout, b"one frame\n", "{}", shell.display());
            assert_eq!(output.stderr, b"", "{}", shell.display());
            assert!(started.elapsed() < Duration::from_secs(2), "the exit is reported without a poll");

            // A status that looks like a signal's is still the child's own.
            assert_eq!(wrap("exit 200").wait().unwrap().code(), Some(200), "{}", shell.display());

            // Asked to stop, the child's own exit is reported, not the signal
            // that interrupted the wrapper's wait. Only a child that exits at
            // once meets the race; a shell is too slow.
            for _ in 0..5 {
                let mut stopped = wrap(r#"exec perl -e '$| = 1; $SIG{TERM} = sub { exit 0 }; print "up\n"; sleep 5 while 1'"#);
                let mut up = [0; 3];
                std::io::Read::read_exact(stopped.stdout.as_mut().unwrap(), &mut up).unwrap();
                assert_eq!(unsafe { libc::killpg(stopped.id() as i32, libc::SIGTERM) }, 0);
                let status = stopped.wait().unwrap();
                assert_eq!(status.code(), Some(0), "{}: {status:?}", shell.display());
            }

            let mut orphan = wrap("trap '' TERM; echo up; sleep 300 & sleep 300; sleep 300");
            let mut up = [0; 3];
            std::io::Read::read_exact(orphan.stdout.as_mut().unwrap(), &mut up).unwrap();
            thread::sleep(Duration::from_millis(300));
            assert!(orphan.try_wait().unwrap().is_none(), "nothing is reaped while the lifeline is open");
            drop(writer);
            let deadline = Instant::now() + Duration::from_secs(12);
            while process_group_is_running(orphan.id()) {
                assert!(Instant::now() < deadline, "{} left the group running", shell.display());
                thread::sleep(Duration::from_millis(50));
            }
            drop(orphan.wait());
        }
    }

    /// The wrapped child — and anything it forked into the group — must die
    /// when the supervisor is SIGKILLed, the path where no destructor, drain,
    /// or boot recovery can help; and everything must stay up while the
    /// supervisor lives.
    #[cfg(unix)]
    #[test]
    fn watchdog_reaps_child_and_group_mates_after_supervisor_sigkill() {
        use std::time::Instant;
        let stamp = std::process::id() % 1000;
        let mate_marker = format!("300.1{stamp:03}");
        let child_marker = format!("300.2{stamp:03}");
        // Exact-command patterns so neither the shells nor the intermediate
        // supervisor (whose argv carries the markers) satisfy the probes.
        let probe = |marker: &str| {
            let pattern = format!("^/bin/sleep {marker}$");
            Command::new("pgrep")
                .args(["-f", &pattern])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        };
        // The wrapped command forks a group-mate, then execs into the pid the
        // watchdog tracks — killing only that pid would leave the mate as a
        // PID-1 orphan. `setsid` (Linux, always present via util-linux)
        // gives the watchdog its own process group, as configure_process_group
        // does in production. `set -m` (shell job control) does the same on
        // an interactive shell, but silently no-ops without a controlling
        // TTY — which a CI runner never has and macOS's setsid-less coreutils
        // never provide either — so prefer setsid where it exists and fall
        // back to job control for local development.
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

        // Longer than a watchdog poll interval: a false trigger would have
        // reaped by now.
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

        // The intermediate's own `sleep 600` shares its group; sweep it so
        // the test leaves nothing behind.
        let _ = terminate_process_group(supervisor.id());
    }
    /// Adoption compares against what the Claude adapter answers, so it must
    /// answer with the fingerprint of the launch it would make: never `None`
    /// (no warm process could ever be adopted) and never an empty one.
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
        // Built directly: `ClaudeAdapter::new` would start a model refresh.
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

        // Nothing to prepend must not reshape the message at all: that is the
        // wire every turn after the first one takes.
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
    fn a_leading_slash_command_reaches_the_agent_first_and_unedited() {
        let context = TurnContext {
            session: Some("<bridge-session-context>frame</bridge-session-context>"),
            credentials: None,
        };
        assert_eq!(
            folded_prompt(Some("compiled prompt".into()), context, "/goal ship the release"),
            [
                "/goal ship the release".to_owned(),
                "compiled prompt\n\n<bridge-session-context>frame</bridge-session-context>".to_owned(),
            ]
        );
        assert_eq!(folded_prompt(None, TurnContext::default(), "  /plan"), ["  /plan".to_owned()]);
        assert_eq!(
            folded_prompt(Some("compiled prompt".into()), TurnContext::default(), "ship it"),
            [folded_message(Some("compiled prompt".into()), TurnContext::default(), "ship it")],
            "a turn that is not a command keeps the single folded block"
        );
    }

    /// The registry is the one place every provider frame passes, so it is
    /// where an `error` event gets its failure class. The class must survive
    /// the wire as the generated type, not as a hand-built object.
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
        // Nothing but errors is touched.
        assert!(opencode.iter().filter(|event| event.kind != "error").all(|event| event.data.get("failure").is_none()));
    }
}
