//! End-to-end Auto sandbox runner, session run lock, and Direct/Orchestrator
//! executors.
//!
//! Runs approved Auto goals unattended inside an isolated sandbox with
//! `EgressPolicy::guardrail()` or a closed network ([`ClosedRun`]), placeholder-only [`ScopedSecretGrant`]
//! injection, before/after host toolchain inventory diffing, wall-clock
//! stopping, immediate cancellation teardown, streaming evidence collection,
//! best-effort snapshot caching, local-only repo bootstrapping, and safe
//! task-branch PR creation/update.
//!
//! Bridge never judges or gates completion on evidence content and never emits
//! `CompletionVerdict::Verified`.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use bridge_protocol::messages::{WorkspaceSessionKind, AutoGoalSpec, AutoResourceRequest};
use chrono::Utc;
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};

use super::closed::{self, ClosedRun, ClosedRunReport};
use super::delivery::{
    commit_subjects, deliver_or_update, pr_title, render_evidence_pr_body, DeliveredPullRequest,
    GithubPulls, PullRequestDraft, PushTarget,
};
use super::evidence::{
    collect_evidence, CollectEvidenceParams, EvidenceCollectionResult, AGENT_MANIFEST_PATH,
    DEFAULT_EXPORT_MAX_BYTES, REPORTED_BY_AGENT,
};
use super::host_delivery::derive_pr_title;
use super::memory_queue::{MemoryQueue, MemoryShare};
use super::sandbox_run::RunHost;
use super::recipes::{
    default_base_snapshot_recipe, recipe_for_harness, snapshot_cache_digest,
    DEFAULT_AUTO_BASE_IMAGE,
};
use super::toolchain::{
    diff_inventories, extract_observed_installs, parse_inventory, RegistryMetadataLookup,
    ToolchainInventory, ToolchainLedger, INVENTORY_SCRIPT,
};
use crate::auto_run::{self, AutoRunRecord};
use crate::factory::egress::EgressPolicy;
use crate::factory::git_tokens::{RepoSlug, TaskBranch, AUTO_BRANCH_PREFIX};
use crate::factory::sandbox::{
    run_process, ExecOutput, ExecSpec, ExportedBranch, PreflightReport, PreflightRequest, Redactor,
    SandboxError, SandboxHandle, SandboxProvider, SandboxProviderKind, ScopedSecretGrant,
    SnapshotHandle, SnapshotKey, TaskSpec,
};
use crate::github_surface::{GithubRepository, Mergeability, PullRequestBrief, PullRequestState};
use crate::runtime::BridgeCore;
use crate::session_prs;

const INVENTORY_TIMEOUT: Duration = Duration::from_secs(60);
const LOCAL_GIT_TIMEOUT: Duration = Duration::from_secs(60);

struct ActiveAutoRun {
    run_id: String,
    cancel_flag: Arc<AtomicBool>,
    teardown_cb: Option<Box<dyn FnOnce() + Send>>,
}

/// Process-wide per-session run lock and cancellation coordinator for active
/// Auto sandbox runs.
#[derive(Default)]
pub struct AutoRunRegistry {
    active: Mutex<HashMap<String, ActiveAutoRun>>,
    memory: Arc<MemoryQueue>,
    host: OnceLock<Arc<dyn RunHost>>,
}

impl std::fmt::Debug for AutoRunRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len();
        f.debug_struct("AutoRunRegistry")
            .field("active_runs", &count)
            .finish()
    }
}

/// RAII lock guard returned by [`AutoRunRegistry::acquire`]. Removes the entry
/// automatically on drop if the same `run_id` is still registered.
pub struct AutoRunGuard {
    registry: Arc<AutoRunRegistry>,
    session_id: String,
    run_id: String,
    cancel_flag: Arc<AtomicBool>,
}

impl AutoRunGuard {
    pub fn cancel_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancel_flag)
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel_flag.load(Ordering::SeqCst)
    }

    pub fn attach_teardown(&self, cb: Box<dyn FnOnce() + Send>) {
        self.registry
            .attach_teardown(&self.session_id, &self.run_id, cb);
    }
}

impl Drop for AutoRunGuard {
    fn drop(&mut self) {
        let mut map = self
            .registry
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if map
            .get(&self.session_id)
            .is_some_and(|entry| entry.run_id == self.run_id)
        {
            map.remove(&self.session_id);
        }
    }
}

impl AutoRunRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// A registry whose sandboxes share `memory` instead of half this
    /// computer's.
    pub fn with_memory(memory: MemoryQueue) -> Self {
        Self { memory: Arc::new(memory), ..Self::default() }
    }

    /// The runs waiting for memory.
    pub fn memory(&self) -> &Arc<MemoryQueue> {
        &self.memory
    }

    /// Acquires the exclusive run lock for `session_id`. Refuses concurrent
    /// runs on the same session with error code `auto.run_already_active`.
    pub fn acquire(
        self: &Arc<Self>,
        session_id: impl Into<String>,
        run_id: impl Into<String>,
    ) -> Result<AutoRunGuard, SandboxError> {
        let session_id = session_id.into();
        let run_id = run_id.into();
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let mut map = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(existing) = map.get(&session_id) {
            return Err(SandboxError::invalid(
                "auto.run_already_active",
                format!(
                    "Session `{session_id}` already has an active Auto sandbox run (`{}`).",
                    existing.run_id
                ),
            ));
        }
        map.insert(
            session_id.clone(),
            ActiveAutoRun {
                run_id: run_id.clone(),
                cancel_flag: Arc::clone(&cancel_flag),
                teardown_cb: None,
            },
        );
        Ok(AutoRunGuard {
            registry: Arc::clone(self),
            session_id,
            run_id,
            cancel_flag,
        })
    }

    /// Registers a sandbox teardown callback for the currently active `run_id`.
    /// If the run was already cancelled, runs `cb` immediately outside the lock.
    pub fn attach_teardown(&self, session_id: &str, run_id: &str, cb: Box<dyn FnOnce() + Send>) {
        let run_now = {
            let mut map = self
                .active
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match map.get_mut(session_id) {
                Some(entry) if entry.run_id == run_id => {
                    if entry.cancel_flag.load(Ordering::SeqCst) {
                        true
                    } else {
                        entry.teardown_cb = Some(cb);
                        return;
                    }
                }
                _ => true,
            }
        };
        if run_now {
            cb();
        }
    }

    /// Cancels the active Auto run for `session_id` and invokes its sandbox
    /// teardown callback immediately. The session lock entry stays registered
    /// until the running thread drops its [`AutoRunGuard`], preventing a second
    /// run from starting while the cancelled run unwinds.
    pub fn cancel(&self, session_id: &str) -> bool {
        let teardown = {
            let mut map = self
                .active
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some(entry) = map.get_mut(session_id) else {
                return false;
            };
            if entry.cancel_flag.swap(true, Ordering::SeqCst) {
                return false;
            }
            entry.teardown_cb.take()
        };
        if let Some(cb) = teardown {
            cb();
        }
        true
    }

    /// Cancels every run and removes its sandbox, for a Bridge that quits.
    pub fn cancel_all(&self) {
        let sessions: Vec<String> = self.active.lock().unwrap_or_else(std::sync::PoisonError::into_inner).keys().cloned().collect();
        std::thread::scope(|scope| {
            for session_id in &sessions {
                scope.spawn(move || self.cancel(session_id));
            }
        });
    }

    /// What runs use of this computer, built on first use.
    pub(super) fn host(&self, build: impl FnOnce() -> Arc<dyn RunHost>) -> Arc<dyn RunHost> {
        self.host.get_or_init(build).clone()
    }

    /// Returns `true` when `session_id` currently holds the active run lock.
    pub fn is_active(&self, session_id: &str) -> bool {
        self.active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(session_id)
    }
}

/// Ensures `provider.teardown(&handle)` executes at most once across both
/// normal/error unwind and out-of-band cancellation.
struct TeardownGuard {
    provider: Arc<dyn SandboxProvider>,
    handle: SandboxHandle,
    torn_down: Arc<AtomicBool>,
}

impl TeardownGuard {
    fn new(provider: Arc<dyn SandboxProvider>, handle: SandboxHandle) -> Self {
        Self {
            provider,
            handle,
            torn_down: Arc::new(AtomicBool::new(false)),
        }
    }

    fn cancel_callback(&self) -> Box<dyn FnOnce() + Send> {
        let provider = Arc::clone(&self.provider);
        let handle = self.handle.clone();
        let torn_down = Arc::clone(&self.torn_down);
        Box::new(move || {
            if !torn_down.swap(true, Ordering::SeqCst) {
                provider.teardown(&handle).ok();
            }
        })
    }

    fn teardown_now(&self) -> Result<(), SandboxError> {
        if !self.torn_down.swap(true, Ordering::SeqCst) {
            self.provider.teardown(&self.handle)?;
        }
        Ok(())
    }
}

impl Drop for TeardownGuard {
    fn drop(&mut self) {
        if !self.torn_down.swap(true, Ordering::SeqCst) {
            self.provider.teardown(&self.handle).ok();
        }
    }
}

/// Terminal state of one Auto sandbox run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoRunStatus {
    Completed,
    Failed,
    TimedOut,
    Cancelled,
}

impl AutoRunStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::TimedOut => "timed_out",
            Self::Cancelled => "cancelled",
        }
    }
}

/// Result returned by an [`AutoExecutor`].
#[derive(Debug, Clone, Default)]
pub struct AutoExecOutcome {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub redactions: usize,
    pub delegated_steps: usize,
}

/// Mutable execution context handed to an [`AutoExecutor`] inside a prepared
/// sandbox. Enforces cancellation, wall-clock clamping, secret scrubbing, and
/// command recording for [`extract_observed_installs`].
pub struct AutoExecContext<'a> {
    pub provider: &'a dyn SandboxProvider,
    pub handle: &'a SandboxHandle,
    pub goal_title: &'a str,
    pub steps: &'a [String],
    pub goal_spec: &'a AutoGoalSpec,
    pub harness_id: &'a str,
    pub model: Option<&'a str>,
    pub prompt: String,
    cancel_flag: Arc<AtomicBool>,
    deadline: Instant,
    observed_commands: Vec<String>,
    timed_out: bool,
    cancelled: bool,
    redactor: &'a Redactor,
}

impl<'a> AutoExecContext<'a> {
    pub fn is_cancelled(&self) -> bool {
        if self.cancel_flag.load(Ordering::SeqCst) {
            return true;
        }
        self.cancelled
    }

    pub fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    pub fn is_timed_out(&self) -> bool {
        self.timed_out || self.remaining().is_zero()
    }

    pub fn was_timed_out(&self) -> bool {
        self.timed_out
    }

    pub fn was_cancelled(&self) -> bool {
        self.cancelled || self.cancel_flag.load(Ordering::SeqCst)
    }

    pub fn record_command(&mut self, command: impl Into<String>) {
        self.observed_commands.push(command.into());
    }

    pub fn observed_commands(&self) -> &[String] {
        &self.observed_commands
    }

    /// Like [`Self::run_command`], but running past the command's own timeout
    /// does not end the run.
    pub(super) fn run_step(&mut self, spec: ExecSpec) -> Result<ExecOutput, SandboxError> {
        let output = self.run_command(spec)?;
        self.timed_out = self.remaining().is_zero();
        Ok(output)
    }

    /// Runs a command inside the prepared sandbox, clamping its timeout to the
    /// remaining wall-clock budget, checking cancellation, recording the
    /// command for toolchain install extraction, and scrubbing output secrets.
    pub fn run_command(&mut self, mut spec: ExecSpec) -> Result<ExecOutput, SandboxError> {
        if self.cancel_flag.load(Ordering::SeqCst) {
            self.cancelled = true;
            return Ok(ExecOutput {
                exit_code: None,
                stdout: String::new(),
                stderr: "auto run cancelled".into(),
                timed_out: false,
                truncated: false,
                redactions: 0,
            });
        }
        let remaining = self.remaining();
        if remaining.is_zero() {
            self.timed_out = true;
            return Ok(ExecOutput {
                exit_code: None,
                stdout: String::new(),
                stderr: "auto run wall-clock budget exceeded".into(),
                timed_out: true,
                truncated: false,
                redactions: 0,
            });
        }
        if spec.timeout.is_zero() || spec.timeout > remaining {
            spec.timeout = remaining;
        }
        let recorded = command_string_for_ledger(&spec.argv);
        if !recorded.is_empty() {
            self.observed_commands.push(recorded);
        }

        let mut output = match self.provider.exec(self.handle, &spec) {
            Ok(out) => out,
            Err(err) => {
                if self.cancel_flag.load(Ordering::SeqCst) {
                    self.cancelled = true;
                    return Ok(ExecOutput {
                        exit_code: None,
                        stdout: String::new(),
                        stderr: "auto run cancelled".into(),
                        timed_out: false,
                        truncated: false,
                        redactions: 0,
                    });
                }
                return Err(err);
            }
        };
        let (clean_out, out_redactions) = self.redactor.text(&output.stdout);
        let (clean_err, err_redactions) = self.redactor.text(&output.stderr);
        output.stdout = clean_out;
        output.stderr = clean_err;
        output.redactions = output.redactions.saturating_add(out_redactions + err_redactions);
        if output.timed_out || self.remaining().is_zero() {
            self.timed_out = true;
        }
        if self.cancel_flag.load(Ordering::SeqCst) {
            self.cancelled = true;
        }
        Ok(output)
    }
}

fn command_string_for_ledger(argv: &[String]) -> String {
    if argv.len() >= 3
        && matches!(argv[0].as_str(), "sh" | "bash" | "/bin/sh" | "/bin/bash")
        && (argv[1] == "-c" || argv[1] == "-lc")
    {
        return argv[2].clone();
    }
    argv.join(" ")
}

/// Strategy that drives the agent inside an already-prepared sandbox.
pub trait AutoExecutor: Send + Sync {
    fn mode(&self) -> WorkspaceSessionKind;
    fn execute(&self, ctx: &mut AutoExecContext<'_>) -> Result<AutoExecOutcome, SandboxError>;
}

type DirectHook =
    Box<dyn Fn(&mut AutoExecContext<'_>) -> Result<AutoExecOutcome, SandboxError> + Send + Sync>;

/// Direct execution: launches the single harness recipe unattended inside the
/// sandbox with `$FACTORY_PROMPT` set.
#[derive(Default)]
pub struct DirectExecutor {
    custom: Option<DirectHook>,
}

impl DirectExecutor {
    pub fn new() -> Self {
        Self { custom: None }
    }

    pub fn with_hook(
        hook: impl Fn(&mut AutoExecContext<'_>) -> Result<AutoExecOutcome, SandboxError>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        Self {
            custom: Some(Box::new(hook)),
        }
    }
}

impl AutoExecutor for DirectExecutor {
    fn mode(&self) -> WorkspaceSessionKind {
        WorkspaceSessionKind::Direct
    }

    fn execute(&self, ctx: &mut AutoExecContext<'_>) -> Result<AutoExecOutcome, SandboxError> {
        if let Some(hook) = &self.custom {
            return hook(ctx);
        }
        let recipe = recipe_for_harness(ctx.harness_id, ctx.model).ok_or_else(|| {
            SandboxError::invalid(
                "auto.unsupported_harness",
                format!(
                    "No unattended sandbox launch recipe is registered for harness `{}`.",
                    ctx.harness_id
                ),
            )
        })?;
        let install = ctx.run_command(ExecSpec {
            argv: vec!["sh".into(), "-lc".into(), recipe.install_cmd],
            env: BTreeMap::new(),
            workdir: None,
            timeout: ctx.remaining(),
        })?;
        if ctx.was_cancelled() || ctx.was_timed_out() || install.exit_code != Some(0) {
            return Ok(AutoExecOutcome {
                exit_code: install.exit_code,
                stdout: install.stdout,
                stderr: install.stderr,
                redactions: install.redactions,
                delegated_steps: 0,
            });
        }
        let mut env = recipe.env;
        env.insert("FACTORY_PROMPT".into(), ctx.prompt.clone());
        let launch = ctx.run_command(ExecSpec {
            argv: vec!["sh".into(), "-lc".into(), recipe.launch_cmd],
            env,
            workdir: None,
            timeout: ctx.remaining(),
        })?;
        Ok(AutoExecOutcome {
            exit_code: launch.exit_code,
            stdout: launch.stdout,
            stderr: launch.stderr,
            redactions: install.redactions.saturating_add(launch.redactions),
            delegated_steps: 0,
        })
    }
}

type OrchestratorWorker = Box<
    dyn Fn(&str, &mut AutoExecContext<'_>) -> Result<AutoExecOutcome, SandboxError> + Send + Sync,
>;

/// Orchestrator execution: delegates each approved step to a worker inside the
/// same prepared sandbox, checking cancellation and wall-clock timeout between
/// delegations.
pub struct OrchestratorExecutor {
    worker: OrchestratorWorker,
}

impl OrchestratorExecutor {
    pub fn new(
        worker: impl Fn(&str, &mut AutoExecContext<'_>) -> Result<AutoExecOutcome, SandboxError>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        Self {
            worker: Box::new(worker),
        }
    }
}

impl AutoExecutor for OrchestratorExecutor {
    fn mode(&self) -> WorkspaceSessionKind {
        WorkspaceSessionKind::Orchestrator
    }

    fn execute(&self, ctx: &mut AutoExecContext<'_>) -> Result<AutoExecOutcome, SandboxError> {
        let work_items: Vec<String> = if ctx.steps.is_empty() {
            vec![ctx.goal_title.to_string()]
        } else {
            ctx.steps.to_vec()
        };
        let mut combined = AutoExecOutcome::default();
        for step in &work_items {
            if ctx.was_cancelled() || ctx.is_timed_out() {
                if ctx.remaining().is_zero() {
                    ctx.timed_out = true;
                }
                if ctx.cancel_flag.load(Ordering::SeqCst) {
                    ctx.cancelled = true;
                }
                break;
            }
            let part = (self.worker)(step, ctx)?;
            combined.delegated_steps += 1;
            combined.exit_code = part.exit_code;
            if !part.stdout.is_empty() {
                if !combined.stdout.is_empty() {
                    combined.stdout.push('\n');
                }
                combined.stdout.push_str(&part.stdout);
            }
            if !part.stderr.is_empty() {
                if !combined.stderr.is_empty() {
                    combined.stderr.push('\n');
                }
                combined.stderr.push_str(&part.stderr);
            }
            combined.redactions = combined.redactions.saturating_add(part.redactions);
        }
        Ok(combined)
    }
}

/// Optional GitHub PR delivery configuration. Absent for local-only goals.
pub struct RemoteDeliveryConfig<'a> {
    pub slug: RepoSlug,
    pub base_branch: String,
    pub token: &'a str,
    pub target: PushTarget,
    pub pulls: &'a dyn GithubPulls,
    pub allow_workflow_changes: bool,
    pub bridge_core: Option<&'a Arc<BridgeCore>>,
    pub workspace_id: Option<&'a str>,
}

/// Inputs to [`execute_auto_run`].
pub struct ExecuteAutoRunParams<'a> {
    pub registry: Arc<AutoRunRegistry>,
    pub provider: Arc<dyn SandboxProvider>,
    pub executor: &'a dyn AutoExecutor,
    pub session_id: &'a str,
    pub run_id: &'a str,
    pub owner_id: &'a str,
    pub harness_id: &'a str,
    pub model: Option<&'a str>,
    pub goal_title: &'a str,
    pub steps: &'a [String],
    pub goal_spec: &'a AutoGoalSpec,
    /// Optional follow-up user reply when resuming a prior run.
    pub follow_up_instruction: Option<&'a str>,
    /// Existing local git repo path, or `None` to bootstrap a local-only repo
    /// under `workspace_root/<run_id>`.
    pub local_repo: Option<PathBuf>,
    /// Parent directory used when bootstrapping a local-only repository.
    pub workspace_root: &'a Path,
    /// Base data directory where `<data_dir>/auto-artifacts/<run_id>/` lives.
    pub data_dir: &'a Path,
    pub base_ref: &'a str,
    pub repo_slug: RepoSlug,
    pub secrets: ScopedSecretGrant,
    /// Extra secret values scrubbed from exec output and collected text files.
    pub extra_redaction_values: Vec<String>,
    pub export_max_bytes: u64,
    pub pinned_base_image: Option<&'a str>,
    pub registry_lookup: Option<&'a dyn RegistryMetadataLookup>,
    /// Prior run record to resume on the same task branch, snapshot digest,
    /// and pull request.
    pub resume_from: Option<&'a AutoRunRecord>,
    /// Optional SQLite connection for persisting `auto_runs` rows.
    pub db: Option<&'a Connection>,
    /// Optional remote PR delivery settings (skipped automatically for
    /// local-only bootstrapped repositories).
    pub delivery: Option<RemoteDeliveryConfig<'a>>,
    /// Closes the network before the agent starts. `None` leaves it open to
    /// every public address.
    pub closed: Option<ClosedRun<'a>>,
    /// Told each [`RunStage`] as it begins.
    pub on_stage: Option<&'a (dyn Fn(RunStage) + Sync)>,
}

impl ExecuteAutoRunParams<'_> {
    fn stage(&self, stage: RunStage) {
        if let Some(tell) = self.on_stage {
            tell(stage);
        }
    }
}

/// What a run is doing, in order. A run with an open network skips two.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RunStage {
    WaitingForMemory,
    Creating,
    Installing,
    Closing,
    Working,
    Saving,
}

/// Event payloads suitable for emission on Bridge's session event stream.
#[derive(Debug, Clone)]
pub struct AutoRunEventPayloads {
    pub evidence_collected: Option<Value>,
    pub run_completed: Value,
}

/// Outcome of one [`execute_auto_run`] invocation.
#[derive(Debug, Clone)]
pub struct AutoRunOutcome {
    pub status: AutoRunStatus,
    pub mode: WorkspaceSessionKind,
    pub run_id: String,
    pub session_id: String,
    pub branch: String,
    pub base_ref: String,
    pub repo_path: PathBuf,
    pub is_local_only: bool,
    pub exec: AutoExecOutcome,
    pub ledger: Option<ToolchainLedger>,
    pub exported: Option<ExportedBranch>,
    pub evidence: Option<EvidenceCollectionResult>,
    pub snapshot_cache_key: Option<String>,
    pub snapshot_built: Option<SnapshotHandle>,
    pub delivered_pr: Option<DeliveredPullRequest>,
    /// Why there is no pull request for work that has one coming. The branch
    /// is in the repository either way.
    pub delivery_error: Option<String>,
    pub record: AutoRunRecord,
    /// `None` for a run with an open network, or one that never closed.
    pub closed: Option<ClosedRunReport>,
    pub events: AutoRunEventPayloads,
}

/// Verifies that `provider` is available and satisfies `resources` BEFORE any
/// sandbox VM is prepared.
pub fn preflight_provider_resources(
    provider: &dyn SandboxProvider,
    resources: &AutoResourceRequest,
) -> Result<PreflightReport, SandboxError> {
    let report = provider.preflight(&PreflightRequest::default())?;
    if !report.available {
        let reason = report
            .checks
            .iter()
            .find(|check| !check.ok)
            .map(|check| check.detail.clone())
            .unwrap_or_else(|| "Sandbox provider is not available.".into());
        return Err(SandboxError::Unavailable {
            provider: provider.kind().as_str(),
            reason,
        });
    }
    let caps = &report.capabilities;
    if let Some(gpu_req) = &resources.gpu {
        let satisfied = caps
            .gpu
            .is_some_and(|avail| avail.satisfies(gpu_req.kind));
        if !satisfied {
            let vram = gpu_req
                .min_vram_gib
                .map(|gib| format!(" with at least {gib} GiB VRAM"))
                .unwrap_or_default();
            return Err(SandboxError::invalid(
                "sandbox.gpu_unavailable",
                format!(
                    "Requested {}x {} GPU{vram}, but sandbox provider `{}` has no matching GPU. Configure a GPU-capable sandbox provider or remove the GPU request.",
                    gpu_req.count,
                    gpu_req.kind.as_str(),
                    provider.kind().as_str(),
                ),
            ));
        }
    }
    let mut shortages = Vec::new();
    if resources.cpus > caps.max_cpus {
        shortages.push(format!(
            "cpus ({} requested > {} max)",
            resources.cpus, caps.max_cpus
        ));
    }
    if resources.memory_mib > caps.max_memory_mib {
        shortages.push(format!(
            "memory_mib ({} requested > {} max)",
            resources.memory_mib, caps.max_memory_mib
        ));
    }
    if resources.disk_gib > caps.max_disk_gib {
        shortages.push(format!(
            "disk_gib ({} requested > {} max)",
            resources.disk_gib, caps.max_disk_gib
        ));
    }
    if !shortages.is_empty() {
        return Err(SandboxError::invalid(
            "sandbox.resources_unavailable",
            format!(
                "Sandbox provider `{}` cannot satisfy requested resources: {}.",
                provider.kind().as_str(),
                shortages.join(", "),
            ),
        ));
    }
    Ok(report)
}

/// Returns `(repo_path, is_local_only)`. When `local_repo` is `None`, creates a
/// fresh local git repository under `workspace_root/<run_id>` with an initial
/// commit on `main` so sandbox branching works without any GitHub remote.
pub fn bootstrap_local_repo_if_needed(
    local_repo: Option<PathBuf>,
    workspace_root: &Path,
    run_id: &str,
) -> Result<(PathBuf, bool), SandboxError> {
    if let Some(path) = local_repo {
        return Ok((path, false));
    }
    if run_id.is_empty()
        || run_id.contains('/')
        || run_id.contains('\\')
        || run_id.contains("..")
        || run_id.contains('\0')
    {
        return Err(SandboxError::invalid(
            "invalid_run_id",
            format!("`{run_id}` is not a safe run identifier."),
        ));
    }
    let repo_dir = workspace_root.join(run_id);
    std::fs::create_dir_all(&repo_dir).map_err(|error| {
        SandboxError::Runtime(format!("create local repo {}: {error}", repo_dir.display()))
    })?;
    if !repo_dir.join(".git").exists() {
        run_local_git(&repo_dir, &["init", "-b", "main"])?;
        run_local_git(&repo_dir, &["config", "user.name", "Bridge Auto"])?;
        run_local_git(
            &repo_dir,
            &["config", "user.email", "auto@bridge.local"],
        )?;
        let keep = repo_dir.join(".gitkeep");
        if !keep.exists() {
            std::fs::write(&keep, b"").map_err(|error| {
                SandboxError::Runtime(format!("write {}: {error}", keep.display()))
            })?;
        }
        run_local_git(&repo_dir, &["add", ".gitkeep"])?;
        run_local_git(
            &repo_dir,
            &["commit", "-m", "chore: initialize Auto workspace"],
        )?;
    }
    Ok((repo_dir, true))
}

fn run_local_git(repo: &Path, args: &[&str]) -> Result<String, SandboxError> {
    let mut command = crate::git::git_command(repo);
    command
        .args(["-c", "core.hooksPath=/dev/null"])
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0");
    let out = run_process(command, None, LOCAL_GIT_TIMEOUT, 1024 * 1024)
        .map_err(|error| SandboxError::Runtime(format!("git failed to launch: {error}")))?;
    if !out.success() {
        return Err(SandboxError::Runtime(format!(
            "git {} failed: {}",
            args.first().unwrap_or(&""),
            out.stderr_text()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Builds the unattended prompt injected into the sandboxed harness via
/// `$FACTORY_PROMPT`.
pub fn build_sandbox_prompt(
    goal_title: &str,
    steps: &[String],
    goal_spec: &AutoGoalSpec,
    follow_up: Option<&str>,
    max_wall_clock_secs: u64,
) -> String {
    let mut prompt = format!(
        "Goal: {goal_title}\n\
        Execution contract: unattended Auto sandbox run (zero interactive prompts).\n\
        Hard wall-clock budget: {max_wall_clock_secs} seconds.\n\
        Install any required tools/packages directly inside this sandbox.\n"
    );
    if !steps.is_empty() {
        prompt.push_str("\nApproved steps:\n");
        for (idx, step) in steps.iter().enumerate() {
            prompt.push_str(&format!("{}. {step}\n", idx + 1));
        }
    }
    if let Some(reply) = follow_up.filter(|s| !s.trim().is_empty()) {
        prompt.push_str(&format!("\nFollow-up instruction on existing branch:\n{reply}\n"));
    }
    if !goal_spec.deliverables.is_empty() {
        prompt.push_str("\nExpected deliverables:\n");
        for deliv in &goal_spec.deliverables {
            let placement = if deliv.in_git {
                "commit to git branch"
            } else {
                "leave on disk outside git (host hashes and exports)"
            };
            let path = deliv.path.as_deref().unwrap_or("(choose appropriate path)");
            prompt.push_str(&format!("- {} [{placement}] (path: {path})\n", deliv.id));
        }
    }
    if !goal_spec.evidence.is_empty() {
        prompt.push_str(&format!(
            "\nWrite `{AGENT_MANIFEST_PATH}` with JSON `{{\"items\":[{{\"request_id\",\"kind\",\"paths\",\"summary\",\"status\":\"passed|failed|not_run\",\"command\"}}],\"notes\"}}` covering:\n"
        ));
        for req in &goal_spec.evidence {
            let kinds: Vec<String> = req
                .kinds
                .iter()
                .filter_map(|k| serde_json::to_value(k).ok().and_then(|v| v.as_str().map(str::to_string)))
                .collect();
            let kind_note = if kinds.is_empty() {
                String::new()
            } else {
                format!(" [kind: {}]", kinds.join("|"))
            };
            let hint = req
                .hint
                .as_deref()
                .map(|h| format!(" (hint: {h})"))
                .unwrap_or_default();
            prompt.push_str(&format!("- {}{kind_note}: {}{hint}\n", req.id, req.criterion));
        }
    }
    prompt
}

fn capture_inventory(
    provider: &dyn SandboxProvider,
    handle: &SandboxHandle,
) -> ToolchainInventory {
    let spec = ExecSpec {
        argv: vec!["sh".into(), "-c".into(), INVENTORY_SCRIPT.to_string()],
        env: BTreeMap::new(),
        workdir: None,
        timeout: INVENTORY_TIMEOUT,
    };
    match provider.exec(handle, &spec) {
        Ok(out) => parse_inventory(&out.stdout),
        Err(_) => ToolchainInventory::default(),
    }
}

fn build_redactor(params: &ExecuteAutoRunParams<'_>, door_pass: &str) -> Redactor {
    let mut values = vec![door_pass.to_string()];
    for secret in &params.secrets.injected {
        if !secret.value.is_empty() {
            values.push(secret.value.as_str().to_string());
        }
    }
    if let Some(delivery) = &params.delivery {
        if !delivery.token.is_empty() {
            values.push(delivery.token.to_string());
        }
    }
    for extra in &params.extra_redaction_values {
        if !extra.is_empty() {
            values.push(extra.clone());
        }
    }
    Redactor::new(values)
}

fn sanitize_branch_suffix(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "run".to_string()
    } else {
        trimmed.to_string()
    }
}

struct ResolvedRunTarget {
    repo_path: PathBuf,
    is_local_only: bool,
    branch: TaskBranch,
    /// Original PR base branch/ref preserved across resumes.
    base_ref: String,
    /// Commit or ref used to seed the sandbox VM (`prior.head_sha` when resuming).
    seed_ref: String,
    prior_head_sha: Option<String>,
    prior_snapshot: Option<SnapshotHandle>,
    existing_pr_number: Option<u64>,
}

fn resolve_run_target(params: &ExecuteAutoRunParams<'_>) -> Result<ResolvedRunTarget, SandboxError> {
    if let Some(prior) = params.resume_from {
        if let Some(db) = params.db {
            // Transition completed Auto session back to running when resuming.
            auto_run::resume_completed_run(db, params.session_id).ok();
        }
        let branch = TaskBranch::new(&prior.branch)
            .map_err(|err| SandboxError::invalid("invalid_branch", err.to_string()))?;
        let prior_repo = PathBuf::from(&prior.repo_path);
        let local_only = params.local_repo.is_none() && params.delivery.is_none();
        let prior_head_sha = prior.head_sha.clone().filter(|s| !s.trim().is_empty());
        let seed_ref = prior_head_sha
            .as_deref()
            .filter(|sha| {
                run_local_git(&prior_repo, &["rev-parse", "--verify", "--quiet", &format!("{sha}^{{commit}}")]).is_ok()
            })
            .map_or_else(|| prior.base_ref.clone(), str::to_string);
        let prior_snapshot = prior.snapshot_digest.as_ref().map(|digest| SnapshotHandle {
            key_digest: digest.clone(),
            image: format!("bridge-auto:{digest}"),
            image_id: format!("sha256:{digest}"),
            hit: true,
        });
        return Ok(ResolvedRunTarget {
            repo_path: prior_repo,
            is_local_only: local_only,
            branch,
            base_ref: prior.base_ref.clone(),
            seed_ref,
            prior_head_sha,
            prior_snapshot,
            existing_pr_number: prior.pr_number,
        });
    }
    let (repo_path, local_only) = bootstrap_local_repo_if_needed(
        params.local_repo.clone(),
        params.workspace_root,
        params.run_id,
    )?;
    let branch_name = format!("{AUTO_BRANCH_PREFIX}{}", sanitize_branch_suffix(params.run_id));
    let branch = TaskBranch::new(&branch_name)
        .map_err(|err| SandboxError::invalid("invalid_branch", err.to_string()))?;
    Ok(ResolvedRunTarget {
        repo_path,
        is_local_only: local_only,
        branch,
        base_ref: params.base_ref.to_string(),
        seed_ref: params.base_ref.to_string(),
        prior_head_sha: None,
        prior_snapshot: None,
        existing_pr_number: None,
    })
}

/// Ensures `.bridge/` is ignored locally inside the VM repo so agent `git add -A`
/// calls never commit Bridge bookkeeping files into the user's pull request.
fn ensure_bridge_git_exclude(provider: &dyn SandboxProvider, handle: &SandboxHandle) {
    let script = concat!(
        "ex=$(git rev-parse --git-path info/exclude 2>/dev/null || echo .git/info/exclude); ",
        "mkdir -p \"$(dirname \"$ex\")\" && ",
        "(grep -qxF '.bridge/' \"$ex\" 2>/dev/null || printf '.bridge/\\n' >> \"$ex\")"
    );
    let spec = ExecSpec {
        argv: vec!["sh".into(), "-c".into(), script.to_string()],
        env: BTreeMap::new(),
        workdir: None,
        timeout: Duration::from_secs(15),
    };
    provider.exec(handle, &spec).ok();
}

/// The name and email git signs this person's commits with in `repo`. `None`
/// when they set none: git's guess from the host name is not an identity.
fn git_identity(repo: &Path) -> Option<(String, String)> {
    let out = crate::git::git_command(repo).args(["-c", "user.useConfigOnly=true", "var", "GIT_AUTHOR_IDENT"]).output().ok()?;
    let ident = String::from_utf8(out.stdout).ok().filter(|_| out.status.success())?;
    let (name, rest) = ident.trim().split_once(" <")?;
    let (email, _) = rest.split_once('>')?;
    let usable = |value: &str| !value.is_empty() && !value.starts_with('-') && !value.chars().any(char::is_control);
    (usable(name) && usable(email)).then(|| (name.to_owned(), email.to_owned()))
}

/// The commits land on the person's branch, so they carry their name. Without
/// one, the sandbox keeps its own.
fn commit_as_the_person(provider: &dyn SandboxProvider, handle: &SandboxHandle, repo: &Path) {
    let Some((name, email)) = git_identity(repo) else { return };
    for (key, value) in [("user.name", name), ("user.email", email)] {
        let spec = ExecSpec {
            argv: ["git", "config", key, &value].map(String::from).to_vec(),
            env: BTreeMap::new(),
            workdir: None,
            timeout: Duration::from_secs(15),
        };
        provider.exec(handle, &spec).ok();
    }
}

/// Expands a resumed branch export (`prior_head..new_head`) back to the original
/// PR base (`base_ref..new_head`) so workflow guards and PR commit listings cover
/// the full branch rather than only the follow-up slice.
fn expand_exported_for_pr(
    repo_path: &Path,
    exported: &ExportedBranch,
    original_base_ref: &str,
) -> ExportedBranch {
    let Ok(orig_base) = run_local_git(
        repo_path,
        &["rev-parse", "--verify", "--quiet", &format!("{original_base_ref}^{{commit}}")],
    ) else {
        return exported.clone();
    };
    if orig_base == exported.base {
        return exported.clone();
    }
    let range = format!("{orig_base}..{}", exported.head);
    let total = run_local_git(repo_path, &["rev-list", "--count", &range])
        .ok()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(exported.commits);
    ExportedBranch {
        branch: exported.branch.clone(),
        head: exported.head.clone(),
        base: orig_base,
        commits: total,
    }
}

fn last_output_line(exec: &AutoExecOutcome) -> Option<String> {
    let candidate = [exec.stderr.as_str(), exec.stdout.as_str()]
        .into_iter()
        .find_map(|stream| stream.lines().rev().map(str::trim).find(|line| !line.is_empty()))?;
    Some(candidate.chars().take(400).collect())
}

fn determine_run_status(
    timed_out: bool,
    exec: &AutoExecOutcome,
    exported: Option<&ExportedBranch>,
    evidence: &EvidenceCollectionResult,
) -> AutoRunStatus {
    if timed_out {
        return AutoRunStatus::TimedOut;
    }
    let has_commits = exported.is_some_and(|exp| exp.commits > 0);
    let has_off_git_deliverable = evidence
        .manifest
        .deliverables
        .iter()
        .any(|d| !d.in_git && d.sha256.is_some());
    if exec.exit_code.is_some_and(|code| code != 0) && !has_commits && !has_off_git_deliverable {
        return AutoRunStatus::Failed;
    }
    AutoRunStatus::Completed
}

fn build_cancelled_outcome(
    params: &ExecuteAutoRunParams<'_>,
    target: ResolvedRunTarget,
    started_at: String,
    exec: AutoExecOutcome,
    teardown: Option<&TeardownGuard>,
) -> AutoRunOutcome {
    if let Some(teardown) = teardown {
        teardown.teardown_now().ok();
    }
    let now = Utc::now().to_rfc3339();
    let record = AutoRunRecord {
        run_id: params.run_id.to_string(),
        session_id: params.session_id.to_string(),
        branch: target.branch.as_str().to_string(),
        base_ref: target.base_ref.clone(),
        head_sha: target.prior_head_sha,
        repo_path: target.repo_path.to_string_lossy().to_string(),
        snapshot_digest: params.resume_from.and_then(|r| r.snapshot_digest.clone()),
        ledger_digest: None,
        manifest_path: None,
        pr_number: target.existing_pr_number,
        pr_url: params.resume_from.and_then(|r| r.pr_url.clone()),
        status: AutoRunStatus::Cancelled.as_str().to_string(),
        created_at: started_at,
        updated_at: now,
    };
    if let Some(db) = params.db {
        auto_run::upsert_auto_run(db, &record).ok();
    }
    let run_completed = json!({
        "type": "auto.run_completed",
        "sessionId": params.session_id,
        "runId": params.run_id,
        "status": AutoRunStatus::Cancelled.as_str(),
        "branch": target.branch.as_str(),
        "reportedBy": REPORTED_BY_AGENT,
    });
    AutoRunOutcome {
        status: AutoRunStatus::Cancelled,
        mode: params.executor.mode(),
        run_id: params.run_id.to_string(),
        session_id: params.session_id.to_string(),
        branch: target.branch.as_str().to_string(),
        base_ref: target.base_ref,
        repo_path: target.repo_path,
        is_local_only: target.is_local_only,
        exec,
        ledger: None,
        exported: None,
        evidence: None,
        snapshot_cache_key: None,
        snapshot_built: None,
        delivered_pr: None,
        delivery_error: None,
        record,
        closed: None,
        events: AutoRunEventPayloads {
            evidence_collected: None,
            run_completed,
        },
    }
}

fn try_build_snapshot(
    params: &ExecuteAutoRunParams<'_>,
    ledger: &ToolchainLedger,
) -> (String, Option<SnapshotHandle>) {
    let pinned = params.pinned_base_image.unwrap_or(DEFAULT_AUTO_BASE_IMAGE);
    let recipe = default_base_snapshot_recipe(pinned);
    let recipe_digest = crate::factory::canonical::sha256_hex(
        crate::factory::canonical::canonical_json(&json!({
            "baseImage": recipe.base_image,
            "install": recipe.install,
            "registries": recipe.registries,
        }))
        .as_bytes(),
    );
    let cache_digest = snapshot_cache_digest(&recipe_digest, &ledger.digest);
    let snapshot_key = SnapshotKey {
        owner_id: params.owner_id.to_string(),
        repo_id: params.repo_slug.to_string(),
        lockfile_digest: ledger.digest.clone(),
        base_image_digest: pinned.to_string(),
        recipe_digest: cache_digest.clone(),
    };
    let built = params.provider.snapshot_build(&snapshot_key, &recipe).ok();
    (cache_digest, built)
}

fn maybe_deliver_pr(
    params: &ExecuteAutoRunParams<'_>,
    target: &ResolvedRunTarget,
    handle: &SandboxHandle,
    exported: Option<&ExportedBranch>,
    evidence: &EvidenceCollectionResult,
    ledger: &ToolchainLedger,
) -> Result<Option<DeliveredPullRequest>, SandboxError> {
    let (Some(delivery_cfg), Some(exp)) = (&params.delivery, exported) else {
        return Ok(None);
    };
    if target.is_local_only || exp.commits == 0 {
        return Ok(None);
    }
    let pr_exp = if params.resume_from.is_some() {
        expand_exported_for_pr(&target.repo_path, exp, &target.base_ref)
    } else {
        exp.clone()
    };
    let commits = commit_subjects(&target.repo_path, &pr_exp)
        .map_err(|err| SandboxError::Runtime(format!("read commit subjects: {err}")))?;
    let sandbox_label = handle
        .sandbox_digest
        .as_deref()
        .unwrap_or(params.provider.kind().as_str());
    // The first commit is what the branch is about; a reply only adds to it.
    let first_subject = commits.iter().map(|(_, subject)| subject.as_str()).find(|subject| !subject.trim().is_empty());
    let title = pr_title(&derive_pr_title(None, Some(params.goal_title), first_subject, pr_exp.branch.as_str()));
    let body = render_evidence_pr_body(
        params.goal_title,
        sandbox_label,
        &pr_exp,
        &commits,
        &evidence.manifest,
        ledger,
    );
    let draft = PullRequestDraft {
        title: title.clone(),
        body,
        base: delivery_cfg.base_branch.clone(),
        allow_workflow_changes: delivery_cfg.allow_workflow_changes,
    };
    let pr = deliver_or_update(
        &target.repo_path,
        &delivery_cfg.slug,
        &pr_exp,
        &draft,
        target.existing_pr_number,
        // Only a pull request says that the earlier head was ever pushed.
        target.existing_pr_number.and(target.prior_head_sha.as_deref()),
        delivery_cfg.token,
        &delivery_cfg.target,
        delivery_cfg.pulls,
    )
    .map_err(|err| SandboxError::invalid(err.code(), err.to_string()))?;

    if let (Some(core), Some(workspace_id)) = (delivery_cfg.bridge_core, delivery_cfg.workspace_id) {
        let brief = PullRequestBrief {
            number: pr.number,
            title,
            state: PullRequestState::Open,
            is_draft: true,
            head_branch: pr.branch.clone(),
            head_sha: pr.head.clone(),
            url: pr.url.clone(),
            mergeability: Mergeability::Unknown,
            repository: GithubRepository {
                host: "github.com".into(),
                owner: delivery_cfg.slug.owner().to_string(),
                name: delivery_cfg.slug.name().to_string(),
            },
        };
        session_prs::link_opened(core, params.session_id, workspace_id, &target.repo_path, &brief, pr.created).ok();
    }
    Ok(Some(pr))
}

struct CompletedRunArtifacts {
    target: ResolvedRunTarget,
    started_at: String,
    head_sha: String,
    timed_out: bool,
    exec_outcome: AutoExecOutcome,
    ledger: ToolchainLedger,
    exported: Option<ExportedBranch>,
    evidence: EvidenceCollectionResult,
    cache_digest: String,
    snapshot_built: Option<SnapshotHandle>,
    delivered_pr: Option<DeliveredPullRequest>,
    delivery_error: Option<String>,
    closed: Option<ClosedRunReport>,
}

fn finalize_auto_run(
    params: &ExecuteAutoRunParams<'_>,
    done: CompletedRunArtifacts,
) -> Result<AutoRunOutcome, SandboxError> {
    let status = determine_run_status(
        done.timed_out,
        &done.exec_outcome,
        done.exported.as_ref(),
        &done.evidence,
    );
    let last_message = last_output_line(&done.exec_outcome);
    let persisted_snapshot_digest = done.snapshot_built.as_ref().map(|s| s.key_digest.clone());
    let now = Utc::now().to_rfc3339();
    let pr_number = done
        .delivered_pr
        .as_ref()
        .map(|p| p.number)
        .or(done.target.existing_pr_number);
    let pr_url = done
        .delivered_pr
        .as_ref()
        .map(|p| p.url.clone())
        .or_else(|| params.resume_from.and_then(|r| r.pr_url.clone()));
    let record = AutoRunRecord {
        run_id: params.run_id.to_string(),
        session_id: params.session_id.to_string(),
        branch: done.target.branch.as_str().to_string(),
        base_ref: done.target.base_ref.clone(),
        head_sha: Some(done.head_sha.clone()),
        repo_path: done.target.repo_path.to_string_lossy().to_string(),
        snapshot_digest: persisted_snapshot_digest.clone(),
        ledger_digest: Some(done.ledger.digest.clone()),
        manifest_path: Some(done.evidence.manifest_path.to_string_lossy().to_string()),
        pr_number,
        pr_url: pr_url.clone(),
        status: status.as_str().to_string(),
        created_at: done.started_at,
        updated_at: now,
    };
    if let Some(db) = params.db {
        auto_run::upsert_auto_run(db, &record)
            .map_err(|err| SandboxError::Runtime(format!("persist auto_runs row: {err}")))?;
    }

    let evidence_collected = json!({
        "type": "auto.evidence_collected",
        "sessionId": params.session_id,
        "runId": params.run_id,
        "reportedBy": REPORTED_BY_AGENT,
        "manifestPath": done.evidence.manifest_path.to_string_lossy(),
        "manifestSha256": done.evidence.manifest_sha256,
        "ledgerDigest": done.ledger.digest,
        "itemCount": done.evidence.manifest.items.len(),
        "checkRunCount": done.evidence.check_runs.len(),
    });
    let run_completed = json!({
        "type": "auto.run_completed",
        "sessionId": params.session_id,
        "runId": params.run_id,
        "status": status.as_str(),
        "branch": done.target.branch.as_str(),
        "headSha": done.head_sha,
        "snapshotDigest": persisted_snapshot_digest,
        "ledgerDigest": done.ledger.digest,
        "prNumber": pr_number,
        "prUrl": pr_url,
        "deliveryError": done.delivery_error,
        "isLocalOnly": done.target.is_local_only,
        "lastMessage": last_message,
        "closedNetwork": done.closed,
        "reportedBy": REPORTED_BY_AGENT,
    });

    Ok(AutoRunOutcome {
        status,
        mode: params.executor.mode(),
        run_id: params.run_id.to_string(),
        session_id: params.session_id.to_string(),
        branch: done.target.branch.as_str().to_string(),
        base_ref: done.target.base_ref,
        repo_path: done.target.repo_path,
        is_local_only: done.target.is_local_only,
        exec: done.exec_outcome,
        ledger: Some(done.ledger),
        exported: done.exported,
        evidence: Some(done.evidence),
        snapshot_cache_key: done.snapshot_built.as_ref().map(|_| done.cache_digest),
        snapshot_built: done.snapshot_built,
        delivered_pr: done.delivered_pr,
        delivery_error: done.delivery_error,
        record,
        closed: done.closed,
        events: AutoRunEventPayloads {
            evidence_collected: Some(evidence_collected),
            run_completed,
        },
    })
}

fn prepare_auto_sandbox(
    params: &ExecuteAutoRunParams<'_>,
    target: &ResolvedRunTarget,
) -> Result<(SandboxHandle, TeardownGuard), SandboxError> {
    let task = TaskSpec {
        owner_id: params.owner_id.to_string(),
        org_id: None,
        run_id: params.run_id.to_string(),
        task_id: params.session_id.to_string(),
        repo: params.repo_slug.clone(),
        base_ref: target.seed_ref.clone(),
        branch: target.branch.clone(),
        snapshot: target.prior_snapshot.clone(),
        local_repo: Some(target.repo_path.clone()),
        resources: Some(params.goal_spec.resources.clone()),
    };
    let egress = params.closed.as_ref().map_or_else(EgressPolicy::guardrail, |closed| closed.install_network.clone());
    let handle = params.provider.prepare(&task, &egress, &params.secrets)?;
    let teardown = TeardownGuard::new(Arc::clone(&params.provider), handle.clone());
    Ok((handle, teardown))
}

fn export_branch_and_refs(
    params: &ExecuteAutoRunParams<'_>,
    handle: &SandboxHandle,
    target: &ResolvedRunTarget,
    timed_out: bool,
) -> Result<(Option<ExportedBranch>, String, String), SandboxError> {
    let exported = match params.provider.export_branch(handle) {
        Ok(exp) => Some(exp),
        Err(SandboxError::Unsupported(_)) => None,
        Err(_) if timed_out => None,
        Err(err) => return Err(err),
    };
    let (base_sha, head_sha) = match &exported {
        Some(exp) => (exp.base.clone(), exp.head.clone()),
        None => {
            let head = run_local_git(&target.repo_path, &["rev-parse", "HEAD"])
                .unwrap_or_else(|_| target.base_ref.clone());
            (target.base_ref.clone(), head)
        }
    };
    Ok((exported, base_sha, head_sha))
}

fn collect_run_evidence(
    params: &ExecuteAutoRunParams<'_>,
    handle: &SandboxHandle,
    base_sha: &str,
    head_sha: &str,
    ledger: &ToolchainLedger,
    redactor: &Redactor,
) -> Result<EvidenceCollectionResult, SandboxError> {
    let export_max_bytes = if params.export_max_bytes == 0 {
        DEFAULT_EXPORT_MAX_BYTES
    } else {
        params.export_max_bytes
    };
    let ev_params = CollectEvidenceParams {
        data_dir: params.data_dir,
        run_id: params.run_id,
        harness_id: params.harness_id,
        base: base_sha,
        head: head_sha,
        goal_spec: params.goal_spec,
        ledger,
        redactor,
        export_max_bytes,
    };
    collect_evidence(params.provider.as_ref(), handle, &ev_params)
}

struct CancelledWhileWaiting;

/// Waits for room on this computer. A sandbox hosted elsewhere needs none.
fn wait_for_memory(params: &ExecuteAutoRunParams<'_>, guard: &AutoRunGuard) -> Result<Option<MemoryShare>, CancelledWhileWaiting> {
    if !matches!(params.provider.kind(), SandboxProviderKind::Microsandbox | SandboxProviderKind::Container) {
        return Ok(None);
    }
    params.stage(RunStage::WaitingForMemory);
    let mib = params.goal_spec.resources.memory_mib.into();
    params.registry.memory().wait(mib, || guard.is_cancelled()).map(Some).ok_or(CancelledWhileWaiting)
}

/// What can be refused before a sandbox exists.
fn check_run(params: &ExecuteAutoRunParams<'_>) -> Result<(), SandboxError> {
    if params.delivery.is_some() && params.provider.kind() == SandboxProviderKind::Container {
        return Err(SandboxError::invalid(
            "sandbox.delivery_unsupported",
            "The container sandbox provider does not support host branch export for Auto PR delivery. Use microsandbox or e2b instead.",
        ));
    }
    closed::check(params)?;
    preflight_provider_resources(params.provider.as_ref(), &params.goal_spec.resources)?;
    Ok(())
}

/// Runs an approved Auto goal end to end inside a sandbox.
pub fn execute_auto_run(params: ExecuteAutoRunParams<'_>) -> Result<AutoRunOutcome, SandboxError> {
    let guard = params.registry.acquire(params.session_id, params.run_id)?;
    execute_acquired_run(params, &guard)
}

/// [`execute_auto_run`] for a caller that took the session's run lock itself,
/// so that a cancel in between is not lost.
pub fn execute_acquired_run(params: ExecuteAutoRunParams<'_>, guard: &AutoRunGuard) -> Result<AutoRunOutcome, SandboxError> {
    check_run(&params)?;

    let target = resolve_run_target(&params)?;
    let door_pass = closed::new_pass();
    let redactor = build_redactor(&params, &door_pass);
    let wall_clock_secs = params.goal_spec.resources.max_wall_clock_secs.max(1);
    // Declared before the sandbox, so it is given back after the sandbox is gone.
    let Ok(_memory) = wait_for_memory(&params, guard) else {
        return Ok(build_cancelled_outcome(&params, target, Utc::now().to_rfc3339(), AutoExecOutcome::default(), None));
    };
    params.stage(RunStage::Creating);
    let (handle, teardown) = prepare_auto_sandbox(&params, &target)?;
    guard.attach_teardown(teardown.cancel_callback());

    let started_at = Utc::now().to_rfc3339();
    if guard.is_cancelled() {
        return Ok(build_cancelled_outcome(&params, target, started_at, AutoExecOutcome::default(), Some(&teardown)));
    }

    ensure_bridge_git_exclude(params.provider.as_ref(), &handle);
    commit_as_the_person(params.provider.as_ref(), &handle, &target.repo_path);
    let base_inventory = capture_inventory(params.provider.as_ref(), &handle);
    let prompt = build_sandbox_prompt(
        params.goal_title,
        params.steps,
        params.goal_spec,
        params.follow_up_instruction,
        wall_clock_secs,
    );
    let mut exec_ctx = AutoExecContext {
        provider: params.provider.as_ref(),
        handle: &handle,
        goal_title: params.goal_title,
        steps: params.steps,
        goal_spec: params.goal_spec,
        harness_id: params.harness_id,
        model: params.model,
        prompt,
        cancel_flag: guard.cancel_flag(),
        deadline: Instant::now() + Duration::from_secs(wall_clock_secs),
        observed_commands: Vec::new(),
        timed_out: false,
        cancelled: false,
        redactor: &redactor,
    };

    // Before anything else runs, so the agent cannot start in an open sandbox.
    let doors = match params.closed.as_ref().filter(|_| !guard.is_cancelled()) {
        Some(run) => match closed::close(run, &door_pass, &mut exec_ctx, &|stage| params.stage(stage)) {
            Ok(doors) => Some(doors),
            Err(_) if guard.is_cancelled() => None,
            Err(err) => return Err(err),
        },
        None => None,
    };
    let exec_outcome = if guard.is_cancelled() {
        AutoExecOutcome::default()
    } else {
        params.stage(RunStage::Working);
        params.executor.execute(&mut exec_ctx)?
    };
    if exec_ctx.was_cancelled() || guard.is_cancelled() {
        return Ok(build_cancelled_outcome(&params, target, started_at, exec_outcome, Some(&teardown)));
    }

    params.stage(RunStage::Saving);
    let timed_out = exec_ctx.was_timed_out();
    let after_inventory = capture_inventory(params.provider.as_ref(), &handle);
    let observed = extract_observed_installs(exec_ctx.observed_commands());
    let ledger = diff_inventories(&base_inventory, &after_inventory, &observed, Utc::now(), params.registry_lookup);
    if guard.is_cancelled() {
        return Ok(build_cancelled_outcome(&params, target, started_at, exec_outcome, Some(&teardown)));
    }

    let (exported, base_sha, head_sha) = match export_branch_and_refs(&params, &handle, &target, timed_out) {
        Ok(res) if !guard.is_cancelled() => res,
        Ok(_) => return Ok(build_cancelled_outcome(&params, target, started_at, exec_outcome, Some(&teardown))),
        Err(_) if guard.is_cancelled() => return Ok(build_cancelled_outcome(&params, target, started_at, exec_outcome, Some(&teardown))),
        Err(err) => return Err(err),
    };
    let evidence = match collect_run_evidence(&params, &handle, &base_sha, &head_sha, &ledger, &redactor) {
        Ok(ev) if !guard.is_cancelled() => ev,
        Ok(_) => return Ok(build_cancelled_outcome(&params, target, started_at, exec_outcome, Some(&teardown))),
        Err(_) if guard.is_cancelled() => return Ok(build_cancelled_outcome(&params, target, started_at, exec_outcome, Some(&teardown))),
        Err(err) => return Err(err),
    };
    let (cache_digest, snapshot_built) = try_build_snapshot(&params, &ledger);
    if guard.is_cancelled() {
        return Ok(build_cancelled_outcome(&params, target, started_at, exec_outcome, Some(&teardown)));
    }
    let delivery = maybe_deliver_pr(&params, &target, &handle, exported.as_ref(), &evidence, &ledger);
    let delivery_error = delivery.as_ref().err().map(|error| redactor.text(&error.to_string()).0);
    let delivered_pr = delivery.ok().flatten();
    if guard.is_cancelled() {
        return Ok(build_cancelled_outcome(&params, target, started_at, exec_outcome, Some(&teardown)));
    }

    let closed = doors.as_ref().map(closed::OpenDoors::report);
    teardown.teardown_now()?;
    finalize_auto_run(&params, CompletedRunArtifacts {
        target, started_at, head_sha, timed_out, exec_outcome, ledger,
        exported, evidence, cache_digest, snapshot_built, delivered_pr, delivery_error, closed,
    })
}

#[cfg(test)]
#[path = "runner_tests.rs"]
mod tests;
