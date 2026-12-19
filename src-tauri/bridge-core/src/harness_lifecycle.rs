//! The shared lifecycle every harness runs through: prepare, start, send,
//! resolve the outcome, clean up.
//!
//! Bridge supervises six harnesses (Codex, Claude, OpenCode, Cursor, Grok,
//! Pi). Each already had its launch verbs and its runtime; what was missing is
//! one shape the host can drive without knowing which harness it is talking
//! to. Failover is the reason it matters: moving a chat that hit a usage limit
//! to another harness needs the host to ask "what can you do", "could you take
//! this launch", "how did that turn end" and "let go of that session" in the
//! same words for every harness. `docs/harness-lifecycle.md` describes the
//! contract; this module holds its types.
//!
//! Ownership is fixed in one direction. The host decides authority (write
//! mode, read-only sandbox, briefing, account), runs every gate and owns every
//! approval. A [`PreparedLaunch`] is built only here, after the gates pass,
//! and nothing outside this module can change it: an adapter reads it, may
//! refuse it, and never widens it.
//!
//! The stages are default methods on [`HarnessAdapter`], each delegating to
//! the behaviour Bridge had before the contract existed, so a harness that
//! overrides none of them behaves exactly as it did.

use crate::{
    adapters::{
        self, AdapterRuntime, HarnessAdapter, ResumeRequest, ShutdownReason, StartRequest,
        StartedAdapter, TurnContext,
    },
    agent::NormalizedEvent,
    briefing_policy::BriefingRuntimePolicy,
    delegation::WriteMode,
    model::{AdapterDescriptor, SandboxMode},
    provider_accounts::AccountLaunch,
    provider_failure,
    provider_limit::{self, LimitKind},
    tool_selection::ToolLaunch,
    worker_sandbox::ReadOnlySandbox,
    BridgeError,
};
use bridge_protocol::messages::{ProviderFailure, ProviderFailureCategory, TurnImage};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

/// What the host may rely on from one harness.
///
/// Advertised by the harness, read by the host: failover filters candidates
/// on it, and nothing here grants authority. A harness that says it enforces
/// a sandbox mode still goes through the host's sandbox gate on every launch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostCapabilities {
    /// Can reopen a stored provider session in place.
    pub native_resume: bool,
    /// Can fork a stored provider session into a new one.
    pub native_fork: bool,
    /// Has a compaction command of its own.
    pub native_compaction: bool,
    /// Accepts input into a turn that is still running.
    pub steering: bool,
    /// `Some(true)` when every session of this harness takes image
    /// attachments; `None` when a session states it at its handshake, and
    /// only the live runtime's `supports_images` can answer.
    pub images: Option<bool>,
    /// Can run an orchestrator briefing under its runtime policy.
    pub briefings: bool,
    /// Routes permission requests to the host for an answer.
    pub approvals: bool,
    /// The sandbox modes this harness can enforce.
    pub sandbox_modes: Vec<SandboxMode>,
    /// Its failures carry machine-readable codes that
    /// [`provider_failure::classify`] reads before the wording.
    pub typed_failure_codes: bool,
}

impl HostCapabilities {
    /// The capabilities a harness has by what it already declares: its
    /// descriptor and its `supports_native_*` answers. This is the default
    /// every harness gets; an adapter overrides
    /// [`HarnessAdapter::host_capabilities`] only to state more than that.
    pub fn derive(
        descriptor: &AdapterDescriptor,
        native_resume: bool,
        native_fork: bool,
        native_compaction: bool,
    ) -> Self {
        let has = |name: &str| descriptor.capabilities.iter().any(|value| value == name);
        let sandbox_modes = if descriptor.sandbox_modes.is_empty() {
            // An empty list is "every mode" to `supports_sandbox`.
            SandboxMode::ALL.to_vec()
        } else {
            descriptor.sandbox_modes.clone()
        };
        Self {
            native_resume,
            native_fork,
            native_compaction,
            steering: has("steering"),
            images: None,
            briefings: has("briefings"),
            approvals: has("approvals"),
            sandbox_modes,
            typed_failure_codes: provider_failure::reads_typed_codes(&descriptor.id),
        }
    }

    pub fn supports_sandbox(&self, mode: SandboxMode) -> bool {
        self.sandbox_modes.contains(&mode)
    }
}

/// Which of the seven launch verbs a launch uses.
#[derive(Debug, Clone, Copy)]
pub enum LaunchKind<'a> {
    /// A plain start. Runs as a chat start with no tool launch, as
    /// `AdapterRegistry::start` always has.
    Start,
    /// An interactive chat, with its tool launch beside the request.
    Chat { tools: Option<&'a ToolLaunch> },
    /// Reopen a stored provider session.
    Resume,
    /// Reopen an interactive chat, with its tool launch.
    ResumeChat { tools: Option<&'a ToolLaunch> },
    /// A hidden, read-only PR reviewer.
    Reviewer,
    /// A text completion with no workspace tools.
    Completion,
    /// A personal-app courier that may ask for exactly one MCP tool.
    AppCourier { permission: &'a str, server: &'a str },
}

/// A launch the host wants to make, before any gate has run.
///
/// Built through one constructor per verb, so the verb and its request always
/// agree. Reuses [`StartRequest`] and [`ResumeRequest`] rather than restating
/// their fields.
#[derive(Debug, Clone, Copy)]
pub struct LaunchPlan<'a> {
    repr: Plan<'a>,
}

#[derive(Debug, Clone, Copy)]
enum Plan<'a> {
    Start(StartRequest<'a>),
    Chat(StartRequest<'a>, Option<&'a ToolLaunch>),
    Reviewer(StartRequest<'a>),
    Completion(StartRequest<'a>),
    AppCourier(StartRequest<'a>, &'a str, &'a str),
    Resume(ResumeRequest<'a>),
    ResumeChat(ResumeRequest<'a>, Option<&'a ToolLaunch>),
}

impl<'a> LaunchPlan<'a> {
    pub fn start(request: StartRequest<'a>) -> Self {
        Self { repr: Plan::Start(request) }
    }
    pub fn chat(request: StartRequest<'a>, tools: Option<&'a ToolLaunch>) -> Self {
        Self { repr: Plan::Chat(request, tools) }
    }
    pub fn reviewer(request: StartRequest<'a>) -> Self {
        Self { repr: Plan::Reviewer(request) }
    }
    pub fn completion(request: StartRequest<'a>) -> Self {
        Self { repr: Plan::Completion(request) }
    }
    pub fn app_courier(request: StartRequest<'a>, permission: &'a str, server: &'a str) -> Self {
        Self { repr: Plan::AppCourier(request, permission, server) }
    }
    pub fn resume(request: ResumeRequest<'a>) -> Self {
        Self { repr: Plan::Resume(request) }
    }
    pub fn resume_chat(request: ResumeRequest<'a>, tools: Option<&'a ToolLaunch>) -> Self {
        Self { repr: Plan::ResumeChat(request, tools) }
    }

    pub fn kind(&self) -> LaunchKind<'a> {
        match self.repr {
            Plan::Start(_) => LaunchKind::Start,
            Plan::Chat(_, tools) => LaunchKind::Chat { tools },
            Plan::Reviewer(_) => LaunchKind::Reviewer,
            Plan::Completion(_) => LaunchKind::Completion,
            Plan::AppCourier(_, permission, server) => LaunchKind::AppCourier { permission, server },
            Plan::Resume(_) => LaunchKind::Resume,
            Plan::ResumeChat(_, tools) => LaunchKind::ResumeChat { tools },
        }
    }

    /// The launch as a start: a resume's every start field, the Bridge
    /// session included.
    pub fn start_request(&self) -> StartRequest<'a> {
        match self.repr {
            Plan::Start(request)
            | Plan::Chat(request, _)
            | Plan::Reviewer(request)
            | Plan::Completion(request)
            | Plan::AppCourier(request, _, _) => request,
            Plan::Resume(request) | Plan::ResumeChat(request, _) => request.as_start(),
        }
    }

    /// The resume request, for the two resume verbs.
    pub fn resume_request(&self) -> Option<ResumeRequest<'a>> {
        match self.repr {
            Plan::Resume(request) | Plan::ResumeChat(request, _) => Some(request),
            _ => None,
        }
    }

    pub fn authority(&self) -> LaunchAuthority<'a> {
        LaunchAuthority::of(&self.start_request())
    }
}

/// The authority a launch carries. Decided by the host; an adapter reads it
/// and never changes it.
#[derive(Debug, Clone, Copy)]
pub struct LaunchAuthority<'a> {
    pub write_mode: Option<WriteMode>,
    pub read_only_sandbox: Option<&'a ReadOnlySandbox>,
    pub briefing: Option<&'a BriefingRuntimePolicy>,
    pub account: Option<&'a AccountLaunch>,
}

impl<'a> LaunchAuthority<'a> {
    pub fn of(request: &StartRequest<'a>) -> Self {
        Self {
            write_mode: request.write_mode,
            read_only_sandbox: request.read_only_sandbox,
            briefing: request.briefing,
            account: request.account,
        }
    }
}

/// Equal when the write mode is equal and each reference is the very object
/// the host prepared, not merely an equal-looking one.
impl PartialEq for LaunchAuthority<'_> {
    fn eq(&self, other: &Self) -> bool {
        fn same<T>(a: Option<&T>, b: Option<&T>) -> bool {
            match (a, b) {
                (None, None) => true,
                (Some(a), Some(b)) => std::ptr::eq(a, b),
                _ => false,
            }
        }
        self.write_mode == other.write_mode
            && same(self.read_only_sandbox, other.read_only_sandbox)
            && same(self.briefing, other.briefing)
            && same(self.account, other.account)
    }
}

impl Eq for LaunchAuthority<'_> {}

/// A launch that passed the host's gates.
///
/// Only [`crate::adapters::AdapterRegistry::prepare`] makes one. Its fields
/// are private and it has no setters, so an adapter handed one in
/// [`HarnessAdapter::prepare`] can read it and refuse it, never widen it.
/// The effort and speed may differ from the plan: the host drops a choice the
/// model does not list, which only ever narrows.
///
/// ```compile_fail
/// fn widen(launch: &mut bridge_core::harness_lifecycle::PreparedLaunch<'_>) {
///     launch.plan = bridge_core::harness_lifecycle::LaunchPlan::start(launch.start_request());
/// }
/// ```
#[derive(Debug)]
pub struct PreparedLaunch<'a> {
    adapter_id: String,
    plan: LaunchPlan<'a>,
    descriptor: AdapterDescriptor,
}

impl<'a> PreparedLaunch<'a> {
    pub fn adapter_id(&self) -> &str {
        &self.adapter_id
    }
    pub fn kind(&self) -> LaunchKind<'a> {
        self.plan.kind()
    }
    /// The descriptor the gates were run against.
    pub fn descriptor(&self) -> &AdapterDescriptor {
        &self.descriptor
    }
    pub fn authority(&self) -> LaunchAuthority<'a> {
        self.plan.authority()
    }
    /// A copy of the start fields. Changing the copy changes nothing here.
    pub fn start_request(&self) -> StartRequest<'a> {
        self.plan.start_request()
    }
    pub fn resume_request(&self) -> Option<ResumeRequest<'a>> {
        self.plan.resume_request()
    }
}

/// The host gates for one launch, as `AdapterRegistry` has always run them,
/// verb by verb. No provider process is started and no session is touched;
/// a descriptor read and the cached `supports_native_*` probes are all an
/// adapter is asked for.
pub(crate) fn prepare_launch<'a>(
    id: &str,
    adapter: &dyn HarnessAdapter,
    plan: LaunchPlan<'a>,
) -> Result<PreparedLaunch<'a>, BridgeError> {
    let mut plan = plan;
    crate::credential_policy::gate_adapter(id)?;
    let descriptor = match &mut plan.repr {
        Plan::Resume(request) | Plan::ResumeChat(request, _) => {
            if request.fork && !adapter.supports_native_fork() {
                return Err(BridgeError::Invalid(format!(
                    "Adapter {id} does not support native thread forks"
                )));
            }
            if !adapter.supports_native_resume() {
                return Err(BridgeError::Invalid(format!(
                    "Adapter {id} does not support native resume"
                )));
            }
            let descriptor = adapter.descriptor();
            request.effort = adapters::supported_model_effort(&descriptor, request.model, request.effort);
            request.speed = adapters::supported_model_speed(&descriptor, request.model, request.speed);
            descriptor
        }
        repr => {
            let descriptor = adapter.descriptor();
            if !descriptor.available {
                return Err(BridgeError::Invalid(
                    descriptor
                        .unavailable_reason
                        .clone()
                        .unwrap_or_else(|| format!("{} is unavailable", descriptor.label)),
                ));
            }
            match repr {
                Plan::Start(request) | Plan::Chat(request, _) => {
                    adapters::validate_start_compatibility(&descriptor, request)?;
                    narrow_effort_and_speed(&descriptor, request);
                }
                // The reviewer and completion defaults check compatibility
                // inside the adapter, where an override (OpenCode) can apply
                // its own rule.
                Plan::Reviewer(request) | Plan::Completion(request) => {
                    narrow_effort_and_speed(&descriptor, request);
                }
                // A courier keeps its request as given.
                Plan::AppCourier(..) | Plan::Resume(_) | Plan::ResumeChat(..) => {}
            }
            descriptor
        }
    };
    Ok(PreparedLaunch {
        adapter_id: id.to_owned(),
        plan,
        descriptor,
    })
}

fn narrow_effort_and_speed(descriptor: &AdapterDescriptor, request: &mut StartRequest<'_>) {
    request.effort = adapters::supported_model_effort(descriptor, request.model, request.effort);
    request.speed = adapters::supported_model_speed(descriptor, request.model, request.speed);
}

struct HomeInitGate {
    initialized: AtomicBool,
    in_progress: Mutex<bool>,
    ready: std::sync::Condvar,
}

const HOME_INIT_WAIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

static HOME_INIT_GATES: LazyLock<Mutex<HashMap<(String, Option<String>), Arc<HomeInitGate>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn home_exists_on_disk(home_dir: Option<&str>) -> bool {
    match home_dir {
        Some(path) => std::path::Path::new(path).exists(),
        None => true,
    }
}

fn home_init_gate(adapter_id: &str, account: Option<&AccountLaunch>) -> Arc<HomeInitGate> {
    let home_dir = account.and_then(|acc| acc.home_dir().map(str::to_owned));
    let key = (adapter_id.to_owned(), home_dir);
    let mut map = HOME_INIT_GATES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    Arc::clone(map.entry(key).or_insert_with(|| {
        let initialized = home_exists_on_disk(account.and_then(AccountLaunch::home_dir));
        Arc::new(HomeInitGate {
            initialized: AtomicBool::new(initialized),
            in_progress: Mutex::new(false),
            ready: std::sync::Condvar::new(),
        })
    }))
}

pub(crate) fn is_home_initialized(adapter_id: &str, account: Option<&AccountLaunch>) -> bool {
    home_init_gate(adapter_id, account)
        .initialized
        .load(Ordering::Acquire)
}

struct InitSlotGuard<'a> {
    gate: &'a HomeInitGate,
}

impl Drop for InitSlotGuard<'_> {
    fn drop(&mut self) {
        let mut busy = self
            .gate
            .in_progress
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *busy = false;
        self.gate.ready.notify_all();
    }
}

/// Serializes only the first successful start per process for a fresh
/// `(adapter_id, resolved_home)` so concurrent launches on a brand-new
/// provider home do not race to initialize its state database. Seeded from
/// disk so existing folders skip the gate on app restart, and bounded by
/// `HOME_INIT_WAIT_TIMEOUT` so a hung first start cannot stall other starts
/// indefinitely.
fn with_first_home_launch<T>(
    adapter_id: &str,
    account: Option<&AccountLaunch>,
    launch: impl FnOnce() -> Result<T, BridgeError>,
) -> Result<T, BridgeError> {
    let gate = home_init_gate(adapter_id, account);
    if gate.initialized.load(Ordering::Acquire) {
        return launch();
    }
    let busy = gate
        .in_progress
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (mut busy, _) = gate
        .ready
        .wait_timeout_while(busy, HOME_INIT_WAIT_TIMEOUT, |in_progress| {
            *in_progress && !gate.initialized.load(Ordering::Acquire)
        })
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if gate.initialized.load(Ordering::Acquire) {
        drop(busy);
        return launch();
    }
    if *busy {
        drop(busy);
        let result = launch();
        if result.is_ok() {
            gate.initialized.store(true, Ordering::Release);
            gate.ready.notify_all();
        }
        return result;
    }
    *busy = true;
    drop(busy);
    let _slot = InitSlotGuard { gate: &gate };
    let result = launch();
    if result.is_ok() {
        gate.initialized.store(true, Ordering::Release);
    }
    result
}

/// The start stage: hand a prepared launch to the adapter verb it names.
///
/// A plain resume must come back on the session it asked for. Anything else
/// would carry the chat on in another conversation: stop it, and let the
/// caller's fallback restore from Bridge's own history. A fork gets a new id
/// by design, and an empty id is one reported later.
pub(crate) fn start_prepared(
    adapter: &dyn HarnessAdapter,
    launch: PreparedLaunch<'_>,
) -> Result<StartedAdapter, BridgeError> {
    let adapter_id = launch.adapter_id.clone();
    let account = launch.authority().account;
    with_first_home_launch(&adapter_id, account, move || {
        let id = launch.adapter_id;
        let (request, tools) = match launch.plan.repr {
            Plan::Start(request) => return adapter.start_chat(request, None),
            Plan::Chat(request, tools) => return adapter.start_chat(request, tools),
            Plan::Reviewer(request) => return adapter.start_reviewer(request),
            Plan::Completion(request) => return adapter.start_completion(request),
            Plan::AppCourier(request, permission, server) => {
                return adapter.start_app_courier(request, permission, server)
            }
            Plan::Resume(request) => (request, None),
            Plan::ResumeChat(request, tools) => (request, tools),
        };
        let wanted = request.provider_session_id.to_owned();
        let fork = request.fork;
        let mut started = adapter.resume_chat(request, tools)?;
        let reported = started.runtime.provider_session_id().to_owned();
        if !fork && !reported.is_empty() && reported != wanted {
            started.runtime.stop(ShutdownReason::Failed);
            return Err(BridgeError::Invalid(format!(
                "{id} resumed session {reported} instead of {wanted}"
            )));
        }
        Ok(started)
    })
}

/// One user turn, as the send stage receives it.
#[derive(Debug, Clone, Copy)]
pub struct TurnInput<'a> {
    pub text: &'a str,
    pub context: TurnContext<'a>,
    pub images: &'a [TurnImage],
}

impl<'a> TurnInput<'a> {
    pub fn text(text: &'a str) -> Self {
        Self { text, context: TurnContext::default(), images: &[] }
    }
}

/// The send stage as it was before the contract: images through
/// `send_turn_with_images`, trusted context through `send_turn_with_context`,
/// plain text through `send_turn`.
pub fn send_default(runtime: &dyn AdapterRuntime, input: TurnInput<'_>) -> Result<(), BridgeError> {
    if !input.images.is_empty() {
        runtime.send_turn_with_images(input.text, input.context, input.images)
    } else if input.context.is_empty() {
        runtime.send_turn(input.text)
    } else {
        runtime.send_turn_with_context(input.text, input.context)
    }
}

/// The cleanup stage as it was before the contract: drop the normalization
/// state kept for the session, then stop the process.
pub fn cleanup_default<A: HarnessAdapter + ?Sized>(
    adapter: &A,
    runtime: &mut dyn AdapterRuntime,
    reason: ShutdownReason,
) {
    let provider_session_id = runtime.provider_session_id().to_owned();
    if !provider_session_id.is_empty() {
        adapter.forget_session(&provider_session_id);
    }
    runtime.stop(reason);
}

/// The event or exit that ended a turn, as the host hands it to
/// [`HarnessAdapter::resolve_outcome`].
#[derive(Debug, Clone)]
pub enum TerminalSignal<'a> {
    /// A `turn.completed` event. `failure` is present when the status says
    /// the turn failed.
    TurnCompleted {
        status: Option<&'a str>,
        data: &'a Value,
        failure: Option<ProviderFailure>,
    },
    /// An `error` event that ended the turn, with its failure class.
    Error {
        text: Option<&'a str>,
        data: &'a Value,
        failure: ProviderFailure,
    },
    /// The provider process went away before it said how the turn ended.
    ProcessExited { context: Option<&'a str> },
}

impl<'a> TerminalSignal<'a> {
    /// The signal a normalized event carries, if it ends a turn. An `error`
    /// ends one when its status is `failed` or absent, as `live_turn` reads
    /// it. The failure class is the one the registry stamped on the event
    /// (`data.failure`), or a fresh classification when nothing stamped it.
    pub fn from_event(adapter_id: &str, event: &'a NormalizedEvent) -> Option<Self> {
        match event.kind.as_str() {
            "error" if event.status.as_deref().unwrap_or("failed") == "failed" => Some(Self::error(
                adapter_id,
                event.text.as_deref(),
                &event.data,
            )),
            "turn.completed" => {
                let status = event.status.as_deref();
                let failure = matches!(status, Some("failed" | "error")).then(|| {
                    stamped_or_classified(adapter_id, event.text.as_deref(), &event.data)
                });
                Some(Self::TurnCompleted { status, data: &event.data, failure })
            }
            _ => None,
        }
    }

    pub fn error(adapter_id: &str, text: Option<&'a str>, data: &'a Value) -> Self {
        Self::Error {
            text,
            data,
            failure: stamped_or_classified(adapter_id, text, data),
        }
    }
}

fn stamped_or_classified(adapter_id: &str, text: Option<&str>, data: &Value) -> ProviderFailure {
    data.get("failure")
        .and_then(|value| serde_json::from_value(value.clone()).ok())
        .unwrap_or_else(|| provider_failure::classify(adapter_id, text, data))
}

/// How a turn ended, in words the host can act on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnOutcome {
    Completed,
    Interrupted,
    Failed(ProviderFailure),
    /// The provider said the account or the service is out.
    LimitReached {
        kind: LimitKind,
        reset_at: Option<DateTime<Utc>>,
        /// The matched phrase, for the cooldown reason and the ledger.
        signal: String,
    },
    /// The provider's own safety decision. Never retried, never rerouted.
    SafetyBlock(ProviderFailure),
    ProcessExited,
}

impl TurnOutcome {
    /// Whether the host may move this chat to another harness on its own.
    ///
    /// Only a usage limit qualifies. A capacity limit clears in seconds and
    /// is the provider's in-place retry to make, which is why
    /// `limit_recovery::plan` ignores it too. A safety block is the
    /// provider's decision and is never routed around.
    pub fn failover_eligible(&self) -> bool {
        matches!(self, Self::LimitReached { kind: LimitKind::Usage, .. })
    }
}

/// The resolve stage every harness gets: the limit
/// [`provider_limit::detect_from_failure`] reads from the signal's failure
/// class (the one the registry stamped on `data.failure`) and then the
/// provider's wording, then a safety block, then the failure class. A safety
/// block or a typed non-limit code never reads as a limit, so neither can
/// reach cooldown or recovery.
pub fn resolve_default(signal: &TerminalSignal<'_>) -> TurnOutcome {
    resolve_default_at(signal, Utc::now())
}

/// [`resolve_default`] with an explicit "now", for reset parsing in tests.
pub fn resolve_default_at(signal: &TerminalSignal<'_>, now: DateTime<Utc>) -> TurnOutcome {
    match signal {
        TerminalSignal::Error { text, failure, .. } => {
            if let Some(limit) = provider_limit::detect_from_failure(Some(failure), *text, now) {
                return TurnOutcome::LimitReached {
                    kind: limit.kind,
                    reset_at: limit.reset_at,
                    signal: limit.signal,
                };
            }
            if failure.category == ProviderFailureCategory::SafetyBlock {
                TurnOutcome::SafetyBlock(failure.clone())
            } else {
                TurnOutcome::Failed(failure.clone())
            }
        }
        TerminalSignal::TurnCompleted { status, failure, .. } => match *status {
            Some("failed" | "error") => {
                let failure = failure.clone().unwrap_or_else(|| provider_failure::classify_text(""));
                if failure.category == ProviderFailureCategory::SafetyBlock {
                    TurnOutcome::SafetyBlock(failure)
                } else {
                    TurnOutcome::Failed(failure)
                }
            }
            Some("interrupted" | "cancelled" | "canceled" | "aborted") => TurnOutcome::Interrupted,
            _ => TurnOutcome::Completed,
        },
        TerminalSignal::ProcessExited { .. } => TurnOutcome::ProcessExited,
    }
}

/// The resolve stage for a harness whose failures carry a typed limit code.
///
/// The default reading comes first, and a limit it finds stands as it is:
/// same kind, reset and phrase. Only when it finds none does `typed_limit`,
/// the harness's own reading of the failure class, get a say: a limit it
/// names keeps that kind, and takes its reset and phrase from the wording
/// when the wording states them. So a typed code can add a limit the default
/// missed, and never drops one or changes its kind. A safety block is never
/// read as a limit.
pub fn resolve_with_typed_limit_at(
    signal: &TerminalSignal<'_>,
    now: DateTime<Utc>,
    typed_limit: impl Fn(&ProviderFailure) -> Option<LimitKind>,
) -> TurnOutcome {
    let default = resolve_default_at(signal, now);
    if matches!(default, TurnOutcome::LimitReached { .. }) {
        return default;
    }
    if let TerminalSignal::Error { text, failure, .. } = signal {
        if failure.category != ProviderFailureCategory::SafetyBlock {
            if let Some(kind) = typed_limit(failure) {
                let worded = text.and_then(|text| provider_limit::detect_at(text, now));
                let reset_at = worded.as_ref().and_then(|limit| limit.reset_at);
                let signal = match worded {
                    Some(limit) if limit.kind == kind => limit.signal,
                    _ => typed_limit_signal(kind).to_owned(),
                };
                return TurnOutcome::LimitReached { kind, reset_at, signal };
            }
        }
    }
    default
}

/// The phrase a typed limit is recorded under when the wording names none:
/// the same words `provider_limit::detect` reports for each kind.
fn typed_limit_signal(kind: LimitKind) -> &'static str {
    match kind {
        LimitKind::Usage => "usage limit",
        LimitKind::Capacity => "overloaded",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        adapters::{AdapterRegistry, ResumeRequest, StartRequest},
        agent,
        builtin_compatibility::built_in_agent_contracts,
        model::{AuthState, ModelCatalogDiagnostics},
    };
    use chrono::{Local, TimeZone};
    use serde_json::json;
    use std::{
        any::Any,
        sync::{Arc, Mutex},
    };

    type Calls = Arc<Mutex<Vec<String>>>;

    /// What a launch verb was handed, by identity: the write mode, and the
    /// address of each authority object.
    type Seen = (Option<WriteMode>, usize, usize, usize);

    fn address<T>(value: Option<&T>) -> usize {
        value.map_or(0, |value| value as *const T as usize)
    }

    fn seen(request: &StartRequest<'_>) -> Seen {
        (request.write_mode, address(request.read_only_sandbox), address(request.briefing), address(request.account))
    }

    /// A harness that records every stage it is asked for and starts nothing:
    /// each launch verb records its call and fails before any process.
    struct Recording {
        calls: Calls,
        seen: Arc<Mutex<Vec<Seen>>>,
        available: bool,
        unavailable_reason: Option<String>,
        capabilities: Vec<String>,
        sandbox_modes: Vec<SandboxMode>,
        resume: bool,
        fork: bool,
        refuse: Option<&'static str>,
    }

    impl Recording {
        fn new() -> Self {
            Self {
                calls: Calls::default(),
                seen: Arc::default(),
                available: true,
                unavailable_reason: None,
                capabilities: vec!["messages".into(), "approvals".into(), "briefings".into()],
                sandbox_modes: vec![SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite],
                resume: true,
                fork: false,
                refuse: None,
            }
        }

        fn record(&self, call: &str, request: &StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            self.calls.lock().unwrap().push(call.to_owned());
            self.seen.lock().unwrap().push(seen(request));
            Err(BridgeError::Invalid(format!("recorded {call}")))
        }

        fn launches(&self) -> Vec<String> {
            self.calls.lock().unwrap().iter().filter(|call| *call != "prepare").cloned().collect()
        }
    }

    impl HarnessAdapter for Recording {
        fn as_any(&self) -> &dyn Any { self }
        fn descriptor(&self) -> AdapterDescriptor {
            AdapterDescriptor {
                sandbox_modes: self.sandbox_modes.clone(),
                // An id every credential policy lets through, so a parallel
                // test that restricts the policy cannot refuse this one.
                id: "claude".into(),
                label: "Recorder".into(),
                available: self.available,
                auth_state: AuthState::Unknown,
                version: Some("1".into()),
                capabilities: self.capabilities.clone(),
                unavailable_kind: self.unavailable_reason.as_ref().map(|_| crate::model::UnavailableKind::CannotStart),
                unavailable_reason: self.unavailable_reason.clone(),
                models: vec![],
                default_model: None,
                model_catalog: ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            self.record("start", &request)
        }
        fn start_chat(&self, request: StartRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
            self.record("start_chat", &request)
        }
        fn start_reviewer(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            self.record("start_reviewer", &request)
        }
        fn start_completion(&self, request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            self.record("start_completion", &request)
        }
        fn start_app_courier(&self, request: StartRequest<'_>, _permission: &str, _server: &str) -> Result<StartedAdapter, BridgeError> {
            self.record("start_app_courier", &request)
        }
        fn resume(&self, request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            self.record("resume", &request.as_start())
        }
        fn resume_chat(&self, request: ResumeRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
            self.record("resume_chat", &request.as_start())
        }
        fn supports_native_resume(&self) -> bool { self.resume }
        fn supports_native_fork(&self) -> bool { self.fork }
        fn normalize(&self, _value: &Value) -> Vec<agent::NormalizedEvent> { vec![] }
        fn forget_session(&self, provider_session_id: &str) {
            self.calls.lock().unwrap().push(format!("forget {provider_session_id}"));
        }
        fn prepare(&self, launch: &PreparedLaunch<'_>) -> Result<(), BridgeError> {
            self.calls.lock().unwrap().push("prepare".into());
            // All an adapter can do with a prepared launch is read it.
            assert_eq!(launch.authority(), LaunchAuthority::of(&launch.start_request()));
            assert_eq!(launch.descriptor().label, "Recorder");
            match self.refuse {
                Some(reason) => Err(BridgeError::Invalid(reason.into())),
                None => Ok(()),
            }
        }
    }

    fn registered_with(adapter: Recording) -> (AdapterRegistry, Calls, Arc<Mutex<Vec<Seen>>>) {
        let calls = adapter.calls.clone();
        let seen = adapter.seen.clone();
        let mut registry = AdapterRegistry::empty();
        registry.register(Box::new(adapter)).unwrap();
        (registry, calls, seen)
    }

    fn start_request<'a>(write_mode: Option<WriteMode>, briefing: Option<&'a BriefingRuntimePolicy>) -> StartRequest<'a> {
        StartRequest {
            session_id: Some("chat-1"),
            cwd: "/tmp/chat",
            model: None,
            effort: Some("high"),
            speed: Some("fast"),
            instructions: Some("system"),
            write_mode,
            read_only_sandbox: None,
            briefing,
            interactive: true,
            account: None,
            on_progress: None,
        }
    }

    fn resume_request<'a>(fork: bool, write_mode: Option<WriteMode>, briefing: Option<&'a BriefingRuntimePolicy>) -> ResumeRequest<'a> {
        ResumeRequest {
            session_id: Some("chat-1"),
            provider_session_id: "thread-1",
            fork,
            cwd: "/tmp/chat",
            model: None,
            effort: None,
            speed: None,
            instructions: Some("system"),
            write_mode,
            read_only_sandbox: None,
            briefing,
            interactive: true,
            account: None,
            on_progress: None,
        }
    }

    fn briefing() -> BriefingRuntimePolicy {
        BriefingRuntimePolicy::compile_scoped(
            Vec::new(),
            bridge_protocol::messages::WorkBriefLimits {
                max_wall_seconds: 60,
                max_turns: 1,
                max_tool_calls: 1,
                max_output_tokens: None,
                cost_ceiling_microusd: None,
            },
        )
        .expect("an empty scope compiles")
    }

    fn message(result: Result<StartedAdapter, BridgeError>) -> String {
        match result {
            Ok(_) => panic!("the launch should have been refused"),
            Err(error) => error.to_string(),
        }
    }

    fn prepare_message(result: Result<PreparedLaunch<'_>, BridgeError>) -> String {
        match result {
            Ok(_) => panic!("prepare should have refused"),
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn an_adapter_receives_exactly_the_authority_the_host_prepared() {
        let policy = briefing();
        let (registry, _calls, handed) = registered_with(Recording::new());
        let plans = [
            LaunchPlan::start(start_request(Some(WriteMode::Isolated), Some(&policy))),
            LaunchPlan::chat(start_request(Some(WriteMode::Shared), Some(&policy)), None),
            LaunchPlan::reviewer(start_request(Some(WriteMode::ReadOnly), None)),
            LaunchPlan::completion(start_request(Some(WriteMode::ReadOnly), Some(&policy))),
            LaunchPlan::app_courier(start_request(None, None), "read", "notion"),
            LaunchPlan::resume(resume_request(false, Some(WriteMode::Isolated), Some(&policy))),
            LaunchPlan::resume_chat(resume_request(false, Some(WriteMode::ReadOnly), None), None),
        ];
        for plan in plans {
            let authority_in = plan.authority();
            let prepared = registry.prepare("claude", plan).unwrap();
            assert_eq!(prepared.authority(), authority_in, "prepare kept {:?}", plan.kind());
            assert!(registry.launch(prepared).is_err(), "the recorder starts nothing");
            let out = *handed.lock().unwrap().last().unwrap();
            let expected = (
                authority_in.write_mode,
                address(authority_in.read_only_sandbox),
                address(authority_in.briefing),
                address(authority_in.account),
            );
            assert_eq!(out, expected, "authority out equals authority in for {:?}", plan.kind());
        }
        assert_eq!(handed.lock().unwrap().len(), 7);
        // A changed copy of the request changes nothing the host holds.
        let prepared = registry.prepare("claude", LaunchPlan::start(start_request(Some(WriteMode::ReadOnly), None))).unwrap();
        let mut copy = prepared.start_request();
        copy.write_mode = Some(WriteMode::Full);
        copy.briefing = Some(&policy);
        assert_ne!(LaunchAuthority::of(&copy), prepared.authority());
        assert_eq!(prepared.authority().write_mode, Some(WriteMode::ReadOnly));
        assert!(prepared.authority().briefing.is_none());
    }

    #[test]
    fn the_registry_verbs_hand_each_launch_to_its_own_adapter_verb() {
        let (registry, calls, _) = registered_with(Recording::new());
        assert!(registry.start("claude", start_request(None, None)).is_err());
        assert!(registry.start_chat("claude", start_request(None, None), None).is_err());
        assert!(registry.start_reviewer("claude", start_request(None, None)).is_err());
        assert!(registry.start_completion("claude", start_request(None, None)).is_err());
        assert!(registry.start_app_courier("claude", start_request(None, None), "read", "notion").is_err());
        assert!(registry.resume("claude", resume_request(false, None, None)).is_err());
        assert!(registry.resume_chat("claude", resume_request(false, None, None), None).is_err());
        assert_eq!(
            *calls.lock().unwrap(),
            [
                "prepare", "start_chat", "prepare", "start_chat", "prepare", "start_reviewer",
                "prepare", "start_completion", "prepare", "start_app_courier", "prepare",
                "resume_chat", "prepare", "resume_chat",
            ]
        );
    }

    #[test]
    fn prepare_starts_nothing() {
        let policy = briefing();
        let (registry, calls, handed) = registered_with(Recording::new());
        for plan in [
            LaunchPlan::start(start_request(Some(WriteMode::Isolated), Some(&policy))),
            LaunchPlan::chat(start_request(None, None), None),
            LaunchPlan::reviewer(start_request(None, None)),
            LaunchPlan::completion(start_request(None, None)),
            LaunchPlan::app_courier(start_request(None, None), "read", "notion"),
            LaunchPlan::resume(resume_request(false, None, None)),
            LaunchPlan::resume_chat(resume_request(false, None, None), None),
        ] {
            registry.prepare("claude", plan).unwrap();
        }
        let calls = calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 7, "the adapter's prepare hook ran once per plan");
        assert!(calls.iter().all(|call| call == "prepare"), "{calls:?}");
        assert!(handed.lock().unwrap().is_empty(), "no launch verb was reached");
    }

    #[test]
    fn an_adapter_may_refuse_a_prepared_launch_and_nothing_starts() {
        let mut adapter = Recording::new();
        adapter.refuse = Some("Recorder will not take this launch");
        let probe = Recording { calls: adapter.calls.clone(), ..Recording::new() };
        let (registry, _, _) = registered_with(adapter);
        assert_eq!(
            message(registry.start_chat("claude", start_request(None, None), None)),
            "Recorder will not take this launch"
        );
        assert!(probe.launches().is_empty());
    }

    #[test]
    fn prepare_refuses_with_the_messages_the_registry_always_gave() {
        let policy = briefing();
        let empty = AdapterRegistry::empty();
        assert_eq!(
            prepare_message(empty.prepare("nobody", LaunchPlan::start(start_request(None, None)))),
            "No structured adapter is registered for nobody"
        );

        let mut adapter = Recording::new();
        adapter.available = false;
        adapter.unavailable_reason = Some("Recorder is not installed".into());
        let (unavailable, _, _) = registered_with(adapter);
        for plan in [
            LaunchPlan::start(start_request(None, None)),
            LaunchPlan::reviewer(start_request(None, None)),
            LaunchPlan::completion(start_request(None, None)),
            LaunchPlan::app_courier(start_request(None, None), "read", "notion"),
        ] {
            assert_eq!(prepare_message(unavailable.prepare("claude", plan)), "Recorder is not installed");
        }
        let mut adapter = Recording::new();
        adapter.available = false;
        let (unavailable, _, _) = registered_with(adapter);
        assert_eq!(
            prepare_message(unavailable.prepare("claude", LaunchPlan::chat(start_request(None, None), None))),
            "Recorder is unavailable"
        );

        let (registry, calls, _) = registered_with(Recording::new());
        assert_eq!(
            message(registry.start("claude", start_request(Some(WriteMode::Full), None))),
            "Recorder cannot enforce the requested worker sandbox"
        );
        assert_eq!(
            message(registry.resume("claude", resume_request(true, None, None))),
            "Adapter claude does not support native thread forks"
        );
        let mut adapter = Recording::new();
        adapter.capabilities = vec!["messages".into()];
        let (no_briefings, no_briefing_calls, _) = registered_with(adapter);
        assert_eq!(
            message(no_briefings.start_chat("claude", start_request(None, Some(&policy)), None)),
            "Recorder cannot run orchestrator briefings"
        );
        let mut adapter = Recording::new();
        adapter.resume = false;
        let (no_resume, no_resume_calls, _) = registered_with(adapter);
        assert_eq!(
            message(no_resume.resume("claude", resume_request(false, None, None))),
            "Adapter claude does not support native resume"
        );
        for calls in [calls, no_briefing_calls, no_resume_calls] {
            assert!(calls.lock().unwrap().is_empty(), "a refused launch never reaches the adapter");
        }
    }

    #[test]
    fn prepare_narrows_an_effort_and_speed_the_model_does_not_list() {
        let (registry, _, _) = registered_with(Recording::new());
        let prepared = registry.prepare("claude", LaunchPlan::chat(start_request(None, None), None)).unwrap();
        assert_eq!((prepared.start_request().effort, prepared.start_request().speed), (None, None));
        // A courier keeps its request as given, as it always has.
        let courier = registry.prepare("claude", LaunchPlan::app_courier(start_request(None, None), "read", "notion")).unwrap();
        assert_eq!(courier.start_request().effort, Some("high"));
        assert!(matches!(courier.kind(), LaunchKind::AppCourier { permission: "read", server: "notion" }));
    }

    fn failure(category: ProviderFailureCategory) -> ProviderFailure {
        ProviderFailure { category, ..provider_failure::classify_text("") }
    }

    #[test]
    fn only_a_usage_limit_is_eligible_for_failover() {
        let limit = |kind| TurnOutcome::LimitReached { kind, reset_at: None, signal: "usage limit".into() };
        let cases = [
            (limit(LimitKind::Usage), true),
            (limit(LimitKind::Capacity), false),
            (TurnOutcome::SafetyBlock(failure(ProviderFailureCategory::SafetyBlock)), false),
            (TurnOutcome::Failed(failure(ProviderFailureCategory::UsageLimit)), false),
            (TurnOutcome::Failed(failure(ProviderFailureCategory::RateLimit)), false),
            (TurnOutcome::Completed, false),
            (TurnOutcome::Interrupted, false),
            (TurnOutcome::ProcessExited, false),
        ];
        for (outcome, eligible) in cases {
            assert_eq!(outcome.failover_eligible(), eligible, "{outcome:?}");
        }
    }

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 9, 6, 10, 0, 0).unwrap()
    }

    fn codex_error(info: &str, message: &str) -> Value {
        json!({"error": {"message": message, "codexErrorInfo": info, "additionalDetails": null, "misalignment": null}, "willRetry": false, "threadId": "t", "turnId": "u"})
    }

    #[test]
    fn the_default_reading_finds_codex_and_claude_limits_and_their_reset() {
        // The frame provider_limit's tests recorded, on the user's wall clock.
        // A typed class names the limit by its code; the words give the reset.
        let codex_text = "You've hit your usage limit. Try again at Sep 7th, 11:35 AM.";
        let data = codex_error("usageLimitExceeded", codex_text);
        let outcome = resolve_default_at(&TerminalSignal::error("codex", Some(codex_text), &data), now());
        let reset = Local.with_ymd_and_hms(2026, 9, 7, 11, 35, 0).single().map(|at| at.with_timezone(&Utc));
        assert_eq!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Usage, reset_at: reset, signal: "usageLimitExceeded".into() });
        assert!(outcome.failover_eligible());

        // With no typed class, the words alone.
        let outcome = resolve_default_at(&TerminalSignal::error("cursor", Some(codex_text), &json!({})), now());
        assert_eq!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Usage, reset_at: reset, signal: "usage limit".into() });

        // Claude states its reset as an epoch.
        let reset = Utc.with_ymd_and_hms(2026, 9, 6, 15, 0, 0).unwrap();
        let claude_text = format!("{{\"type\":\"rate_limit_error\",\"message\":\"usage limit reached\",\"resets_at\":{}}}", reset.timestamp());
        let data = json!({"apiError": {"error": "rate_limit"}});
        let outcome = resolve_default_at(&TerminalSignal::error("claude", Some(&claude_text), &data), now());
        assert!(matches!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Usage, reset_at: Some(at), .. } if at == reset), "{outcome:?}");

        // A capacity frame is a limit, but not one to fail over on.
        let data = json!({"apiError": {"error": "overloaded"}});
        let outcome = resolve_default_at(&TerminalSignal::error("claude", Some("API Error: overloaded"), &data), now());
        assert!(matches!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Capacity, .. }), "{outcome:?}");
        assert!(!outcome.failover_eligible());
    }

    #[test]
    fn a_safety_block_is_read_first_even_beside_limit_wording() {
        let text = "You've hit your usage limit. This content was flagged for possible cybersecurity risk.";
        let data = codex_error("cyberPolicy", text);
        let outcome = resolve_default_at(&TerminalSignal::error("codex", Some(text), &data), now());
        assert!(matches!(&outcome, TurnOutcome::SafetyBlock(failure) if failure.reason.as_deref() == Some("cyber")), "{outcome:?}");
        assert!(!outcome.failover_eligible());

        // The class the registry stamped wins, as live_turn reads it today.
        let stamped = json!({"failure": serde_json::to_value(failure(ProviderFailureCategory::SafetyBlock)).unwrap()});
        let outcome = resolve_default_at(&TerminalSignal::error("cursor", Some("usage limit reached"), &stamped), now());
        assert!(matches!(outcome, TurnOutcome::SafetyBlock(_)), "{outcome:?}");

        // A failed turn whose class is a block is a block too.
        let data = json!({"turn": {"status": "failed", "error": {"message": "Blocked.", "codexErrorInfo": "cyberPolicy"}}});
        let event = agent::NormalizedEvent { kind: "turn.completed".into(), item_id: None, role: None, status: Some("failed".into()), title: None, text: None, data };
        let outcome = resolve_default_at(&TerminalSignal::from_event("codex", &event).unwrap(), now());
        assert!(matches!(outcome, TurnOutcome::SafetyBlock(_)), "{outcome:?}");
    }

    fn codex_native(text: &str, data: &Value) -> TurnOutcome {
        crate::codex_adapter::failure::resolve_outcome_at(&TerminalSignal::error("codex", Some(text), data), now())
    }

    fn claude_native(text: &str, data: &Value) -> TurnOutcome {
        crate::claude_adapter::failure::resolve_outcome_at(&TerminalSignal::error("claude", Some(text), data), now())
    }

    #[test]
    fn codex_reads_its_limit_from_codex_error_info() {
        // The frame provider_limit's tests recorded: the code says usage, the
        // words carry the reset, on the user's wall clock.
        let text = "You've hit your usage limit. Try again at Sep 7th, 11:35 AM.";
        let outcome = codex_native(text, &codex_error("usageLimitExceeded", text));
        let reset = Local.with_ymd_and_hms(2026, 9, 7, 11, 35, 0).single().map(|at| at.with_timezone(&Utc));
        assert_eq!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Usage, reset_at: reset, signal: "usageLimitExceeded".into() });
        assert!(outcome.failover_eligible());

        // The code alone is enough, and the default reading agrees: it reads
        // the typed class before the words.
        let text = "Upgrade to Pro to keep going.";
        let data = codex_error("usageLimitExceeded", text);
        let outcome = codex_native(text, &data);
        assert_eq!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Usage, reset_at: None, signal: "usageLimitExceeded".into() });
        assert!(outcome.failover_eligible());
        assert_eq!(resolve_default_at(&TerminalSignal::error("codex", Some(text), &data), now()), outcome);

        // A failed turn/completed carries the same code under `turn.error`.
        let data = json!({"turn": {"status": "failed", "error": {"message": text, "codexErrorInfo": "usageLimitExceeded"}}});
        assert!(matches!(codex_native(text, &data), TurnOutcome::LimitReached { kind: LimitKind::Usage, .. }));

        // Busy for everyone: a limit, never a reason to fail over.
        let outcome = codex_native("Codex is busy right now.", &codex_error("serverOverloaded", "Codex is busy right now."));
        assert_eq!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Capacity, reset_at: None, signal: "serverOverloaded".into() });
        assert!(!outcome.failover_eligible());

        // A session budget is classed a usage limit, and the typed reading
        // `provider_limit::detect_from_failure` gives it is the one the host
        // has always acted on, so the resolve stage reads it the same way.
        let text = "This session reached its budget.";
        let outcome = codex_native(text, &codex_error("sessionBudgetExceeded", text));
        assert_eq!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Usage, reset_at: None, signal: "sessionBudgetExceeded".into() });
    }

    #[test]
    fn claude_reads_its_limit_from_the_api_error_code() {
        // The recorded session banner, on the synthetic message's
        // `rate_limit` code. The reset names its own zone.
        let text = "You've hit your session limit · resets 6:20pm (Asia/Calcutta)";
        let outcome = claude_native(text, &json!({"apiError": {"error": "rate_limit", "text": text}}));
        let reset = Utc.with_ymd_and_hms(2026, 9, 6, 12, 50, 0).unwrap();
        assert_eq!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Usage, reset_at: Some(reset), signal: "rate_limit".into() });
        assert!(outcome.failover_eligible());

        // The epoch form of the reset, from the recorded frames.
        let text = "Claude usage limit reached|1788724800";
        let outcome = claude_native(text, &json!({"apiError": {"error": "rate_limit"}}));
        let reset = Utc.timestamp_opt(1_788_724_800, 0).single();
        assert!(matches!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Usage, reset_at, .. } if reset_at == reset), "{outcome:?}");

        // Overloaded is a capacity limit, not one to fail over on.
        let outcome = claude_native("API Error: The service is busy.", &json!({"apiError": {"error": "overloaded"}}));
        assert_eq!(outcome, TurnOutcome::LimitReached { kind: LimitKind::Capacity, reset_at: None, signal: "overloaded".into() });
        assert!(!outcome.failover_eligible());

        // Out of credit is a billing matter: no wait or switch cures it.
        let outcome = claude_native("Credit balance is too low", &json!({"apiError": {"error": "billing_error"}}));
        assert!(matches!(outcome, TurnOutcome::Failed(_)), "{outcome:?}");

        // A throttle the code does not call spent gets the default reading,
        // so a typed code never drops a limit the words state.
        let text = "API Error: Request rejected (429) · too many requests";
        let data = json!({"apiError": {"error": "rate_limit"}});
        assert_eq!(claude_native(text, &data), resolve_default_at(&TerminalSignal::error("claude", Some(text), &data), now()));
    }

    #[test]
    fn a_native_reading_still_puts_a_safety_block_first() {
        let text = "You've hit your usage limit. This content was flagged for possible cybersecurity risk.";
        let outcome = codex_native(text, &codex_error("cyberPolicy", text));
        assert!(matches!(&outcome, TurnOutcome::SafetyBlock(failure) if failure.reason.as_deref() == Some("cyber")), "{outcome:?}");
        assert!(!outcome.failover_eligible());

        let text = "API Error: Claude usage limit reached. Claude can't help with this. Learn more: https://www.anthropic.com/legal/aup";
        let data = json!({"apiError": {"error": "rate_limit", "stopReason": "refusal", "stopDetails": {"type": "refusal", "category": "cyber"}}});
        let outcome = claude_native(text, &data);
        assert!(matches!(&outcome, TurnOutcome::SafetyBlock(failure) if failure.reason.as_deref() == Some("cyber")), "{outcome:?}");
        assert!(!outcome.failover_eligible());
    }

    fn limit_corpus() -> Value {
        serde_json::from_str(include_str!("../../../testing/fixtures/limit-recovery/frames.json")).unwrap()
    }

    /// The recorded limit frames, and the strings the `provider_limit`,
    /// `provider_failure` and lifecycle tests read.
    fn equivalence_texts() -> Vec<String> {
        let mut texts: Vec<String> = limit_corpus()["cases"]
            .as_array()
            .unwrap()
            .iter()
            .map(|case| case["text"].as_str().unwrap().to_owned())
            .collect();
        let reset = Utc.with_ymd_and_hms(2026, 9, 6, 15, 0, 0).unwrap().timestamp();
        texts.extend(
            [
                "You've hit your usage limit. Try again at Sep 7th, 11:35 AM.",
                "Error running remote compact task: You've hit your usage limit. Try again at Sep 7th, 11:35 AM.",
                "You've hit your usage limit. This content was flagged for possible cybersecurity risk.",
                "You've hit your session limit · resets 6:20pm (Asia/Calcutta)",
                "You've hit your usage limit (429 rate limit exceeded, quota)",
                "Claude usage limit reached|1788724800",
                "API Error: Claude usage limit reached. Claude can't help with this. Learn more: https://www.anthropic.com/legal/aup",
                "API Error: Request rejected (429) · too many requests",
                "API Error: The API is at capacity. This is usually temporary.",
                "API Error: overloaded",
                "API Error: The service is busy.",
                "Selected model is at capacity. Please try a different model.",
                "Request failed: 429 Too Many Requests (retry-after: 900)",
                "usage limit reached; retry-after: 9000000 seconds",
                "quota exceeded, contact your administrator",
                "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go",
                "Go usage limit exceeded",
                "Exceeded requests per minute",
                "Insufficient balance. Top up at https://opencode.ai/console/wrk_x/billing?credits=1.",
                "Credit balance is too low",
                "401 unauthorized: 429 usage limit mentioned in body",
                "Account cap reached for this window",
                "Session budget reached",
                "This session reached its budget.",
                "Upgrade to Pro to keep going.",
                "Codex is busy right now.",
                "Please slow down",
                "failed, request id req_4290abc",
                "socket hang up",
                "ECONNRESET while streaming",
                "Flagged for cyber risk; usage limit 429",
                "Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup).",
                "",
            ]
            .map(str::to_owned),
        );
        texts.push(format!("{{\"type\":\"rate_limit_error\",\"message\":\"usage limit reached\",\"resets_at\":{reset}}}"));
        texts.push(format!("Account budget reached; resets_at={reset}"));
        texts
    }

    /// Error `data` shapes: none, Codex and Claude typed codes, and failure
    /// classes stamped by hand.
    fn equivalence_shapes() -> Vec<Box<dyn Fn(&str) -> Value>> {
        let stamped = |category: &str, code: Option<&str>, reason: Option<&str>, source: &str| {
            json!({"failure": {"category": category, "code": code, "reason": reason, "retryable": false, "source": source}})
        };
        let mut shapes: Vec<Box<dyn Fn(&str) -> Value>> = vec![Box::new(|_| json!({}))];
        for info in ["usageLimitExceeded", "serverOverloaded", "rateLimitExceeded", "sessionBudgetExceeded", "cyberPolicy", "unauthorized", "contextWindowExceeded"] {
            shapes.push(Box::new(move |text| codex_error(info, text)));
        }
        for code in ["rate_limit", "overloaded", "billing_error", "authentication_failed", "server_error", "invalid_request"] {
            shapes.push(Box::new(move |text| json!({"apiError": {"error": code, "text": text}})));
        }
        shapes.push(Box::new(|_| json!({"apiError": {"error": "rate_limit", "stopReason": "refusal", "stopDetails": {"type": "refusal", "category": "cyber"}}})));
        for (category, code, reason, source) in [
            ("usage_limit", Some("usageLimitExceeded"), None, "typed"),
            ("usage_limit", Some("sessionBudgetExceeded"), None, "typed"),
            ("usage_limit", None, None, "typed"),
            ("usage_limit", Some("billing_error"), Some("billing"), "typed"),
            ("rate_limit", Some("rateLimitExceeded"), None, "typed"),
            ("capacity", Some("serverOverloaded"), None, "typed"),
            ("auth", Some("unauthorized"), None, "typed"),
            ("server_error", Some("typed_code"), None, "typed"),
            ("unknown", Some("unknown"), None, "typed"),
            ("safety_block", Some("cyberPolicy"), Some("cyber"), "typed"),
            ("safety_block", None, Some("cyber"), "text"),
            ("usage_limit", None, None, "text"),
        ] {
            shapes.push(Box::new(move |_| stamped(category, code, reason, source)));
        }
        shapes
    }

    /// The resolve stage never drops a limit `provider_limit::detect_event`
    /// reads off an error frame, nor changes its kind, reset or phrase. The
    /// frames are stamped first, as the registry stamps every error event
    /// before the host sees it. Only Codex and Claude may add a limit the
    /// event reading misses; every other harness reads exactly what it reads.
    #[test]
    fn every_limit_the_event_reading_finds_resolves_to_the_same_limit() {
        let corpus_now: DateTime<Utc> = limit_corpus()["now"].as_str().unwrap().parse().unwrap();
        let (texts, shapes) = (equivalence_texts(), equivalence_shapes());
        let mut checked = 0;
        for now in [now(), corpus_now] {
            for adapter in ["codex", "claude", "opencode", "cursor", "nobody"] {
                for shape in &shapes {
                    for text in &texts {
                        let mut events = [agent::NormalizedEvent {
                            kind: "error".into(),
                            item_id: None,
                            role: None,
                            status: Some("failed".into()),
                            title: None,
                            text: (!text.is_empty()).then(|| text.clone()),
                            data: shape(text),
                        }];
                        provider_failure::stamp(adapter, &mut events);
                        let event = &events[0];
                        let read = provider_limit::detect_event(&event.data, event.text.as_deref(), now);
                        let signal = TerminalSignal::from_event(adapter, event).unwrap();
                        let outcome = match adapter {
                            "codex" => crate::codex_adapter::failure::resolve_outcome_at(&signal, now),
                            "claude" => crate::claude_adapter::failure::resolve_outcome_at(&signal, now),
                            _ => resolve_default_at(&signal, now),
                        };
                        let context = format!("{adapter} {} {text:?}", event.data);
                        match read {
                            Some(limit) => assert_eq!(
                                outcome,
                                TurnOutcome::LimitReached { kind: limit.kind, reset_at: limit.reset_at, signal: limit.signal },
                                "{context}"
                            ),
                            None => {
                                let added = matches!(outcome, TurnOutcome::LimitReached { .. });
                                assert!(!added || matches!(adapter, "codex" | "claude"), "{context}: {outcome:?}");
                                if event.data["failure"]["category"] == "safety_block" {
                                    assert!(matches!(outcome, TurnOutcome::SafetyBlock(_)), "{context}: {outcome:?}");
                                }
                            }
                        }
                        checked += 1;
                    }
                }
            }
        }
        assert!(checked > 10_000, "{checked}");
    }

    #[test]
    fn the_registry_resolves_codex_and_claude_natively_and_the_rest_by_default() {
        let registry = AdapterRegistry::built_in().unwrap();
        let text = "Upgrade to Pro to keep going.";
        let data = codex_error("usageLimitExceeded", text);
        let signal = TerminalSignal::error("codex", Some(text), &data);
        assert!(registry.resolve_outcome("codex", &signal).failover_eligible());
        let data = json!({"apiError": {"error": "overloaded"}});
        let signal = TerminalSignal::error("claude", Some("busy"), &data);
        assert!(matches!(registry.resolve_outcome("claude", &signal), TurnOutcome::LimitReached { kind: LimitKind::Capacity, .. }));
        // A shim harness reads the words alone, as it always has.
        for id in ["opencode", "cursor", "grok", "pi", "nobody"] {
            let data = codex_error("usageLimitExceeded", text);
            let signal = TerminalSignal::error(id, Some(text), &data);
            assert!(matches!(registry.resolve_outcome(id, &signal), TurnOutcome::Failed(_)), "{id}");
        }
    }

    #[test]
    fn the_default_reading_of_other_endings() {
        let event = |kind: &str, status: Option<&str>, text: Option<&str>| agent::NormalizedEvent {
            kind: kind.into(), item_id: None, role: None, status: status.map(Into::into), title: None, text: text.map(Into::into), data: json!({}),
        };
        let read = |event: &agent::NormalizedEvent| TerminalSignal::from_event("codex", event).map(|signal| resolve_default_at(&signal, now()));
        assert_eq!(read(&event("turn.completed", Some("completed"), None)), Some(TurnOutcome::Completed));
        assert_eq!(read(&event("turn.completed", None, None)), Some(TurnOutcome::Completed));
        assert_eq!(read(&event("turn.completed", Some("interrupted"), None)), Some(TurnOutcome::Interrupted));
        assert!(matches!(read(&event("error", None, Some("socket hang up"))), Some(TurnOutcome::Failed(_))));
        // An error that does not end the turn is not a terminal signal.
        assert_eq!(read(&event("error", Some("retrying"), Some("usage limit"))), None);
        assert_eq!(read(&event("message.completed", None, None)), None);
        assert_eq!(resolve_default(&TerminalSignal::ProcessExited { context: None }), TurnOutcome::ProcessExited);
    }

    #[test]
    fn the_built_in_capabilities_agree_with_their_contracts() {
        let registry = AdapterRegistry::built_in().unwrap();
        for contract in built_in_agent_contracts() {
            let id = contract.id;
            let capabilities = registry.host_capabilities(id).unwrap_or_else(|| panic!("{id} is registered"));
            let declares = |name: &str| contract.capabilities.contains(&name);
            assert_eq!(capabilities.steering, declares("steering"), "{id} steering");
            assert_eq!(capabilities.briefings, declares("briefings"), "{id} briefings");
            assert_eq!(capabilities.approvals, declares("approvals"), "{id} approvals");
            assert_eq!(capabilities.sandbox_modes, contract.sandbox_modes, "{id} sandboxes");
            assert_eq!(capabilities.native_resume, registry.supports_native_resume(id), "{id} resume");
            assert_eq!(capabilities.native_fork, registry.supports_native_fork(id), "{id} fork");
            assert_eq!(capabilities.native_compaction, registry.supports_native_compaction(id), "{id} compaction");
            let typed = matches!(id, "codex" | "claude" | "opencode");
            assert_eq!(capabilities.typed_failure_codes, typed, "{id} typed codes");
            assert_eq!(capabilities.images, typed.then_some(true), "{id} images");
        }
        assert_eq!(registry.host_capabilities("nobody"), None);
    }

    /// A runtime that records what it was sent and how it was stopped.
    #[derive(Default)]
    struct Runtime {
        calls: Calls,
        provider_session_id: String,
    }

    impl AdapterRuntime for Runtime {
        fn process_id(&self) -> u32 { 0 }
        fn provider_session_id(&self) -> &str { &self.provider_session_id }
        fn current_turn(&self) -> Arc<Mutex<Option<String>>> { Arc::default() }
        fn send_turn(&self, text: &str) -> Result<(), BridgeError> {
            self.calls.lock().unwrap().push(format!("send_turn {text}"));
            Ok(())
        }
        fn send_turn_with_context(&self, text: &str, _context: TurnContext<'_>) -> Result<(), BridgeError> {
            self.calls.lock().unwrap().push(format!("send_turn_with_context {text}"));
            Ok(())
        }
        fn send_turn_with_images(&self, text: &str, _context: TurnContext<'_>, images: &[TurnImage]) -> Result<(), BridgeError> {
            self.calls.lock().unwrap().push(format!("send_turn_with_images {text} {}", images.len()));
            Ok(())
        }
        fn interrupt(&self) -> Result<(), BridgeError> { Ok(()) }
        fn respond(&self, _request_id: Value, _decision: &str) -> Result<(), BridgeError> { Ok(()) }
        fn stop(&mut self, reason: ShutdownReason) {
            self.calls.lock().unwrap().push(format!("stop {}", reason.as_str()));
        }
    }

    #[test]
    fn the_default_send_and_cleanup_do_what_the_host_did_before() {
        let adapter = Recording::new();
        let mut runtime = Runtime { provider_session_id: "thread-1".into(), ..Runtime::default() };
        let image = TurnImage { media_type: "image/png".into(), base64_data: "AA==".into() };
        adapter.send(&runtime, TurnInput::text("plain")).unwrap();
        adapter.send(&runtime, TurnInput { context: TurnContext { session: Some("frame"), credentials: None }, ..TurnInput::text("framed") }).unwrap();
        adapter.send(&runtime, TurnInput { images: std::slice::from_ref(&image), ..TurnInput::text("look") }).unwrap();
        adapter.cleanup(&mut runtime, ShutdownReason::Replaced);
        assert_eq!(
            *runtime.calls.lock().unwrap(),
            ["send_turn plain", "send_turn_with_context framed", "send_turn_with_images look 1", "stop replaced"]
        );
        assert_eq!(*adapter.calls.lock().unwrap(), ["forget thread-1"], "the session's state is forgotten before the stop");
    }

    struct ControlledStartAdapter {
        id: String,
        on_start: Arc<dyn Fn() -> Result<StartedAdapter, BridgeError> + Send + Sync>,
        on_prewarm: Option<Arc<dyn Fn() -> Result<Option<adapters::WarmStart>, BridgeError> + Send + Sync>>,
    }

    impl HarnessAdapter for ControlledStartAdapter {
        fn as_any(&self) -> &dyn Any { self }
        fn descriptor(&self) -> AdapterDescriptor {
            AdapterDescriptor {
                id: self.id.clone(),
                label: "Controlled".into(),
                available: true,
                auth_state: AuthState::Unknown,
                version: Some("1".into()),
                capabilities: vec!["messages".into()],
                unavailable_kind: None,
                unavailable_reason: None,
                models: vec![],
                default_model: None,
                sandbox_modes: vec![SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite],
                model_catalog: ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(&self, _request: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            (self.on_start)()
        }
        fn start_chat(&self, _request: StartRequest<'_>, _tools: Option<&ToolLaunch>) -> Result<StartedAdapter, BridgeError> {
            (self.on_start)()
        }
        fn resume(&self, _request: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            (self.on_start)()
        }
        fn supports_native_resume(&self) -> bool { false }
        fn prewarm_chat(
            &self,
            _request: StartRequest<'_>,
            _tools: Option<&ToolLaunch>,
        ) -> Result<Option<adapters::WarmStart>, BridgeError> {
            match &self.on_prewarm {
                Some(hook) => hook(),
                None => Ok(None),
            }
        }
        fn normalize(&self, _value: &Value) -> Vec<agent::NormalizedEvent> { vec![] }
    }

    fn ok_started() -> Result<StartedAdapter, BridgeError> {
        Ok(StartedAdapter {
            runtime: Box::new(Runtime::default()),
            reader: Box::new(std::io::Cursor::new(Vec::new())),
            skills_dropped: false,
            startup_messages: vec![],
        })
    }

    #[test]
    fn start_prepared_serializes_only_the_first_start_per_home_and_never_blocks_on_prewarm() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::mpsc;
        use std::time::Duration;

        let timeout = Duration::from_secs(5);

        // 1. On a brand-new folder, prewarm_chat returns Ok(None) without calling the adapter.
        let fresh_home = format!("/tmp/home-init-fresh-{}", uuid::Uuid::new_v4());
        let prewarm_calls = Arc::new(AtomicUsize::new(0));
        let prewarm_calls_c = Arc::clone(&prewarm_calls);
        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_overlap = Arc::new(AtomicUsize::new(0));
        let in_flight_c = Arc::clone(&in_flight);
        let max_overlap_c = Arc::clone(&max_overlap);
        let mut fresh_registry = AdapterRegistry::empty();
        fresh_registry.register(Box::new(ControlledStartAdapter {
            id: "claude".into(),
            on_start: Arc::new(move || {
                let now = in_flight_c.fetch_add(1, Ordering::SeqCst) + 1;
                max_overlap_c.fetch_max(now, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(40));
                in_flight_c.fetch_sub(1, Ordering::SeqCst);
                ok_started()
            }),
            on_prewarm: Some(Arc::new(move || {
                prewarm_calls_c.fetch_add(1, Ordering::SeqCst);
                Ok(None)
            })),
        })).unwrap();
        let fresh_registry = Arc::new(fresh_registry);

        let acc = AccountLaunch::for_test_home("claude", Some(&fresh_home));
        let mut req = start_request(None, None);
        req.account = Some(&acc);
        assert!(fresh_registry.prewarm_chat("claude", req, None).unwrap().is_none());
        assert_eq!(prewarm_calls.load(Ordering::SeqCst), 0);

        // 2. Two concurrent start_prepared calls on the fresh folder serialize the first start.
        let mut handles = Vec::new();
        for _ in 0..2 {
            let reg = Arc::clone(&fresh_registry);
            let home_c = fresh_home.clone();
            handles.push(std::thread::spawn(move || {
                let acc_c = AccountLaunch::for_test_home("claude", Some(&home_c));
                let mut req = start_request(None, None);
                req.account = Some(&acc_c);
                reg.start_chat("claude", req, None).unwrap();
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        assert_eq!(max_overlap.load(Ordering::SeqCst), 1);

        // 3. Once initialized, a blocked prewarm_chat runs and does not block start_prepared.
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let mut prewarm_registry = AdapterRegistry::empty();
        prewarm_registry.register(Box::new(ControlledStartAdapter {
            id: "claude".into(),
            on_start: Arc::new(ok_started),
            on_prewarm: Some(Arc::new(move || {
                let _ = entered_tx.send(());
                release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(timeout)
                    .expect("prewarm release timed out");
                Ok(None)
            })),
        })).unwrap();
        let prewarm_registry = Arc::new(prewarm_registry);
        let reg_prewarm = Arc::clone(&prewarm_registry);
        let home_prewarm = fresh_home.clone();
        let prewarm_thread = std::thread::spawn(move || {
            let acc_prewarm = AccountLaunch::for_test_home("claude", Some(&home_prewarm));
            let mut req = start_request(None, None);
            req.account = Some(&acc_prewarm);
            reg_prewarm.prewarm_chat("claude", req, None).unwrap()
        });
        entered_rx
            .recv_timeout(timeout)
            .expect("prewarm_chat did not enter adapter after home init");

        let (start_done_tx, start_done_rx) = mpsc::channel();
        let reg_start = Arc::clone(&prewarm_registry);
        let home_start = fresh_home.clone();
        let start_thread = std::thread::spawn(move || {
            let acc_s = AccountLaunch::for_test_home("claude", Some(&home_start));
            let mut req = start_request(None, None);
            req.account = Some(&acc_s);
            reg_start.start_chat("claude", req, None).unwrap();
            let _ = start_done_tx.send(());
        });
        let start_res = start_done_rx.recv_timeout(timeout);
        let _ = release_tx.send(());
        prewarm_thread.join().unwrap();
        start_thread.join().unwrap();
        start_res.expect("start_chat blocked on in-flight prewarm_chat");

        // 4. Subsequent concurrent starts run in parallel (verified with timed channels).
        let (arrived_tx, arrived_rx) = mpsc::channel();
        let (go_tx1, go_rx1) = mpsc::channel();
        let (go_tx2, go_rx2) = mpsc::channel();
        let go_rxs = Arc::new(Mutex::new(vec![go_rx1, go_rx2]));
        let mut post_init_registry = AdapterRegistry::empty();
        post_init_registry.register(Box::new(ControlledStartAdapter {
            id: "claude".into(),
            on_start: Arc::new(move || {
                let _ = arrived_tx.send(());
                let rx = go_rxs.lock().unwrap().pop().unwrap();
                rx.recv_timeout(timeout).expect("parallel start release timed out");
                ok_started()
            }),
            on_prewarm: None,
        })).unwrap();
        let post_init_registry = Arc::new(post_init_registry);
        let mut handles = Vec::new();
        for _ in 0..2 {
            let reg = Arc::clone(&post_init_registry);
            let home_c = fresh_home.clone();
            handles.push(std::thread::spawn(move || {
                let acc_c = AccountLaunch::for_test_home("claude", Some(&home_c));
                let mut req = start_request(None, None);
                req.account = Some(&acc_c);
                reg.start_chat("claude", req, None).unwrap();
            }));
        }
        let first = arrived_rx.recv_timeout(timeout);
        let second = arrived_rx.recv_timeout(timeout);
        let _ = go_tx1.send(());
        let _ = go_tx2.send(());
        for handle in handles {
            handle.join().unwrap();
        }
        first.expect("first parallel start did not enter");
        second.expect("second parallel start was serialized after home init");

        // 5. An already-existing folder on disk is seeded as initialized immediately.
        let existing_dir = tempfile::tempdir().unwrap();
        let existing_home = existing_dir.path().to_string_lossy().into_owned();
        let existing_acc = AccountLaunch::for_test_home("claude", Some(&existing_home));
        assert!(is_home_initialized("claude", Some(&existing_acc)));
    }
}

