//! Bridge Factory: initiatives, runs, Blueprint revisions, tasks and decisions.
//!
//! Every record belongs to one owner (a person, team or organization, the
//! Bridge Cloud owner shape) and carries that owner's organization when it has
//! one. The daemon resolves the owner; a client never names it.
//!
//! Models propose and Rust decides: these payloads carry what a person asks
//! for, and the daemon's state machine accepts or refuses it. Free-form model
//! text never reaches this surface.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// A closed set of wire strings. The same string is stored in SQLite, so a
/// value read back from disk parses with [`parse`](FactoryRunStage::parse).
macro_rules! wire_enum {
    ($(#[$meta:meta])* $name:ident { $($(#[$vmeta:meta])* $variant:ident => $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
        pub enum $name {
            $($(#[$vmeta])* #[serde(rename = $text)] $variant),+
        }

        impl $name {
            /// Every value, in order.
            pub const ALL: &'static [$name] = &[$($name::$variant),+];

            pub const fn as_str(self) -> &'static str {
                match self { $($name::$variant => $text),+ }
            }

            pub fn parse(value: &str) -> Option<Self> {
                match value {
                    $($text => Some($name::$variant),)+
                    _ => None,
                }
            }
        }

        impl std::fmt::Display for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(self.as_str())
            }
        }
    };
}

wire_enum! {
    /// How much a run may do without a person. Ordered: L0 asks for every
    /// step, L4 may merge on its own. A run's tier never exceeds its policy
    /// ceiling, and only a person raises it.
    FactoryAutonomyTier {
        /// Suggest only: every step waits for a person.
        L0 => "l0",
        /// Builds and opens draft pull requests; a person approves each stage.
        L1 => "l1",
        /// Moves between stages on its own; a person approves the Blueprint
        /// and every merge.
        L2 => "l2",
        /// Merges low-risk tasks that passed verification.
        L3 => "l3",
        /// Merges anything its policy allows.
        L4 => "l4",
    }
}

wire_enum! {
    /// Where a run is in its life. Stages only move forward, except that
    /// verification can send a run back to build.
    FactoryRunStage {
        /// The goal is being clarified.
        Shaping => "shaping",
        /// Optional: several prototype takes are being compared.
        Prototyping => "prototyping",
        /// A Blueprint is drafted and waits for approval.
        Blueprint => "blueprint",
        /// Tasks from the approved Blueprint are being built.
        Build => "build",
        Verify => "verify",
        Integrate => "integrate",
        Done => "done",
    }
}

wire_enum! {
    /// Whether a run is moving, independent of its stage.
    FactoryRunOverlay {
        Running => "running",
        Paused => "paused",
        /// Stopped by a person. Terminal.
        Stopped => "stopped",
        /// Failed for good. Terminal.
        Failed => "failed",
    }
}

wire_enum! {
    FactoryTaskState {
        /// Waiting on tasks it depends on.
        Pending => "pending",
        Ready => "ready",
        Running => "running",
        Verifying => "verifying",
        PrOpen => "prOpen",
        Merged => "merged",
        Failed => "failed",
        Cancelled => "cancelled",
    }
}

wire_enum! {
    /// How much damage a task could do. Ordered from least to most.
    FactoryRiskClass {
        Low => "low",
        Medium => "medium",
        High => "high",
        Critical => "critical",
    }
}

wire_enum! {
    /// Where a Factory task runs.
    FactorySandboxProvider {
        /// A rootless Docker or Podman container with no host mounts and
        /// default-deny egress. The default.
        Container => "container",
        /// A plain git worktree on the host. No egress control, so only for a
        /// person's own runs at L0 or L1, by explicit choice.
        LocalWorktree => "localWorktree",
        /// A runner the organization hosts in its own network, reached
        /// through the Factory coordinator. Detected, not yet dispatched to.
        VpcRunner => "vpcRunner",
        /// A Firecracker or Kata microVM. Detected, not yet driven.
        CloudMicrovm => "cloudMicrovm",
    }
}

wire_enum! {
    FactoryRevisionKind {
        /// One of several optional prototype takes. Never approved.
        PrototypeTake => "prototypeTake",
        /// A Blueprint. One per run is approved, and its SHA-256 is pinned.
        Blueprint => "blueprint",
    }
}

wire_enum! {
    /// Whether a task's branch must be rebased onto a base that moved.
    FactoryIntegrationState {
        /// Up to date with its base.
        None => "none",
        /// Its base moved, or its parent merged: the integrator rebases it.
        Pending => "pending",
        /// The rebase hit conflicts Bridge could not resolve: a person must.
        Conflict => "conflict",
    }
}

wire_enum! {
    /// The kind of work a model turn does, which decides its model profile.
    FactoryWorkStage {
        Shaping => "shaping",
        Blueprint => "blueprint",
        SecurityReview => "securityReview",
        ArchitectureReview => "architectureReview",
        Build => "build",
        LintFix => "lintFix",
        RebaseConflict => "rebaseConflict",
        Verify => "verify",
    }
}

wire_enum! {
    /// Whose budget a model turn counts against.
    FactoryBudgetScope {
        /// The run's own budget, for its whole life.
        Run => "run",
        /// The initiative's budget, across its runs.
        Initiative => "initiative",
        /// A team's monthly budget, across the runs it owns.
        Team => "team",
        /// An organization's monthly budget.
        Org => "org",
        /// A project's monthly budget.
        Project => "project",
    }
}

wire_enum! {
    /// What a budget limits.
    FactoryBudgetDimension {
        Usd => "usd",
        /// Input plus output tokens.
        Tokens => "tokens",
        /// Wall-clock time of model turns.
        Runtime => "runtime",
    }
}

wire_enum! {
    /// Who wrote a task log line.
    FactoryLogStream {
        Builder => "builder",
        Integrator => "integrator",
        /// The independent verifier. Never holds a holdout's internals.
        Verifier => "verifier",
        System => "system",
    }
}

wire_enum! {
    /// What a scope limit applies to, across runs.
    FactoryScopeKind {
        /// Every run a team owns.
        Team => "team",
        /// Every run in an organization.
        Org => "org",
        /// Every run of a project.
        Project => "project",
    }
}

wire_enum! {
    FactoryInitiativeStatus {
        Active => "active",
        Archived => "archived",
    }
}

/// The longest initiative or run title, in characters.
pub const MAX_FACTORY_TITLE_CHARS: usize = 160;
/// The longest initiative goal, in characters.
pub const MAX_FACTORY_GOAL_CHARS: usize = 4000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryInitiative {
    pub id: String,
    pub owner_id: String,
    pub org_id: Option<String>,
    pub title: String,
    pub goal: String,
    pub status: FactoryInitiativeStatus,
    pub budget_usd_cents: Option<i64>,
    pub spent_usd_cents: i64,
    pub created_by: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryRun {
    pub id: String,
    pub initiative_id: String,
    pub owner_id: String,
    pub org_id: Option<String>,
    pub project_id: Option<String>,
    pub trail_id: Option<String>,
    pub workflow_ref: Option<String>,
    pub autonomy_tier: FactoryAutonomyTier,
    pub stage: FactoryRunStage,
    pub overlay: FactoryRunOverlay,
    /// The approved Blueprint revision, once one is approved.
    pub blueprint_revision_id: Option<String>,
    /// The approved Blueprint's SHA-256, pinned at approval.
    pub blueprint_sha256: Option<String>,
    pub runner_id: Option<String>,
    /// SHA-256 of the effective policy the run started under.
    pub policy_hash: String,
    /// The highest tier that policy allows.
    pub autonomy_ceiling: FactoryAutonomyTier,
    pub budget_usd_cents: Option<i64>,
    pub budget_tokens: Option<i64>,
    /// Shown in whole cents, rounded up from `spent_microusd`.
    pub spent_usd_cents: i64,
    /// Input plus output tokens.
    pub spent_tokens: i64,
    /// The branch task pull requests target, in every repository of the run.
    #[serde(default = "default_base_branch")]
    pub base_branch: String,
    /// Wall-clock seconds of model turns the run may use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_runtime_seconds: Option<i64>,
    #[serde(default)]
    pub spent_microusd: i64,
    #[serde(default)]
    pub spent_input_tokens: i64,
    #[serde(default)]
    pub spent_output_tokens: i64,
    #[serde(default)]
    pub spent_runtime_ms: i64,
    pub lease_holder: Option<String>,
    pub lease_expires_at: Option<String>,
    pub created_by: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryRevision {
    pub id: String,
    pub run_id: String,
    pub kind: FactoryRevisionKind,
    /// The revision as a readable page.
    pub markdown: String,
    /// The validated document as canonical JSON (sorted keys, no whitespace).
    pub structured_json: String,
    /// Lowercase hex SHA-256 of `structured_json`.
    pub sha256: String,
    pub notes_page_id: Option<String>,
    pub approved_by: Option<String>,
    pub approved_at: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryTask {
    pub id: String,
    pub run_id: String,
    pub repo_id: Option<String>,
    /// The task's key in the Blueprint, unique within the run.
    pub key: String,
    pub title: String,
    pub risk_class: FactoryRiskClass,
    pub depends_on: Vec<String>,
    pub lane_id: Option<String>,
    pub stack_base_branch: Option<String>,
    pub branch: Option<String>,
    pub state: FactoryTaskState,
    pub attempt: u32,
    pub max_attempts: u32,
    pub builder_chat_id: Option<String>,
    pub sandbox_id: Option<String>,
    pub head_sha: Option<String>,
    pub pr_number: Option<u64>,
    pub pr_url: Option<String>,
    /// The parent task this one is stacked on, while the parent's pull
    /// request is open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stacked_on: Option<String>,
    /// The branch this task's pull request targets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_base_branch: Option<String>,
    /// The commit of the base this task's branch sits on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,
    /// The head that last passed verification.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_sha: Option<String>,
    #[serde(default = "default_integration_state")]
    pub integration_state: FactoryIntegrationState,
    /// Conflict-resolution attempts the last rebase used.
    #[serde(default)]
    pub integration_attempts: u32,
    #[serde(default)]
    pub spent_microusd: i64,
    #[serde(default)]
    pub spent_input_tokens: i64,
    #[serde(default)]
    pub spent_output_tokens: i64,
    pub updated_at: String,
}

fn default_base_branch() -> String {
    "main".to_owned()
}

fn default_integration_state() -> FactoryIntegrationState {
    FactoryIntegrationState::None
}

/// One line of a task's log, already scrubbed of secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryTaskLogLine {
    pub seq: i64,
    pub stream: FactoryLogStream,
    pub text: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryDecision {
    pub id: String,
    pub run_id: String,
    pub task_id: Option<String>,
    pub kind: String,
    pub question: String,
    pub options: Vec<String>,
    pub recommended: Option<String>,
    pub required_role: Option<String>,
    /// When not empty, only these people may answer.
    pub required_approvers: Vec<String>,
    pub snooze_until: Option<String>,
    pub answer: Option<String>,
    pub answered_by: Option<String>,
    pub answered_at: Option<String>,
    pub created_at: String,
    /// CODEOWNERS entries for the paths the card is about; only a member of
    /// a matching `@org/team` may answer.
    #[serde(default)]
    pub codeowners: Vec<String>,
    /// When the card was raised to admins, by hand or past its SLA.
    #[serde(default)]
    pub escalated_at: Option<String>,
}

// ---------------------------------------------------------------------------
// Methods

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InitiativeCreateParams {
    pub title: String,
    pub goal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_usd_cents: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitiativeCreateResult {
    pub initiative: FactoryInitiative,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InitiativeListParams {
    #[serde(default)]
    pub include_archived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitiativeListResult {
    pub initiatives: Vec<FactoryInitiative>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InitiativeGetParams {
    pub initiative_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitiativeGetResult {
    pub initiative: FactoryInitiative,
    pub runs: Vec<FactoryRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunStartParams {
    pub initiative_id: String,
    pub autonomy_tier: FactoryAutonomyTier,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trail_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_usd_cents: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_tokens: Option<i64>,
    /// Wall-clock seconds of model turns the run may use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_runtime_seconds: Option<i64>,
    /// The branch task pull requests target. `main` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
}

/// One run, after a method changed it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryRunResult {
    pub run: FactoryRun,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunGetParams {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunGetResult {
    pub run: FactoryRun,
    pub revisions: Vec<FactoryRevision>,
    pub tasks: Vec<FactoryTask>,
    pub decisions: Vec<FactoryDecision>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initiative_id: Option<String>,
    /// Include done, stopped and failed runs.
    #[serde(default)]
    pub include_finished: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunListResult {
    pub runs: Vec<FactoryRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunPauseParams {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunResumeParams {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunStopParams {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlueprintApproveParams {
    pub run_id: String,
    pub revision_id: String,
    /// The SHA-256 the person reviewed. Approval fails if the stored
    /// Blueprint no longer hashes to it.
    pub expected_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BlueprintApproveResult {
    pub run: FactoryRun,
    pub tasks: Vec<FactoryTask>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionResolveParams {
    pub decision_id: String,
    /// One of the decision's options.
    pub answer: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DecisionResolveResult {
    pub decision: FactoryDecision,
}

/// `factory/sandbox_preflight` (1.86): what each sandbox provider can do on
/// this machine. A question, never an attempt: nothing is audited.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxPreflightParams {
    /// Only this provider. Every provider when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<FactorySandboxProvider>,
    /// Also say whether each provider is admitted for this run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SandboxPreflightResult {
    pub providers: Vec<FactorySandboxStatus>,
    pub egress_proxy: FactoryEgressProxyStatus,
    pub github_app: FactoryGithubAppStatus,
    pub snapshots: FactorySnapshotCacheStatus,
    /// Ids of the sandboxes this process has running.
    pub live_sandboxes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactorySandboxStatus {
    pub kind: FactorySandboxProvider,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rootless: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vm_isolated: Option<bool>,
    /// Whether the provider holds a task to its egress policy at all.
    pub egress_enforced: bool,
    pub checks: Vec<FactorySandboxCheck>,
    /// With a `runId`: whether that run may use this provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admission: Option<FactorySandboxAdmission>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactorySandboxCheck {
    /// A stable snake_case name, such as `engine_reachable`.
    pub name: String,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactorySandboxAdmission {
    pub admitted: bool,
    /// The refusal's stable code, such as `local_worktree_tier`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryEgressProxyStatus {
    pub listening: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// Why it is not listening.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryGithubAppStatus {
    /// Whether the app id, installation id and key file are all set.
    pub configured: bool,
    /// Why a set configuration cannot be used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactorySnapshotCacheStatus {
    /// Snapshot images this process built or used.
    pub cached: u32,
    /// How many it keeps before evicting the least recently used.
    pub capacity: u32,
}

// ---------------------------------------------------------------------------
// The Run Cockpit (1.88)

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunCockpitParams {
    pub run_id: String,
}

/// A lane and the task holding it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryLane {
    pub lane_id: String,
    pub task_id: String,
}

/// How many tasks of the run may build at once, and who builds now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryLanes {
    /// The run policy's `maxParallelTasks`.
    pub run_cap: u32,
    /// What this run may hold now: the run cap, lowered by organization and
    /// project caps that other runs share.
    pub cap: u32,
    pub held: Vec<FactoryLane>,
}

/// The model a work stage runs on. `model` is absent when no profile
/// resolves for the stage, and a turn of it would be refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryStageRoute {
    pub stage: FactoryWorkStage,
    pub purpose: super::ProfilePurpose,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// One budget scope's limits and what it spent. Team, organization and
/// project spend counts from the start of the month (UTC).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryScopeSpend {
    pub scope: FactoryBudgetScope,
    pub scope_id: String,
    pub monthly: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_usd_cents: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_runtime_seconds: Option<i64>,
    pub spent_microusd: i64,
    /// Input plus output tokens.
    pub spent_tokens: i64,
    pub spent_runtime_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunCockpitResult {
    pub run: FactoryRun,
    pub tasks: Vec<FactoryTask>,
    pub lanes: FactoryLanes,
    /// Every work stage, in pipeline order.
    pub routes: Vec<FactoryStageRoute>,
    /// The run's budget scopes, in the order the gate checks them.
    pub budgets: Vec<FactoryScopeSpend>,
    /// Decisions still waiting on a person.
    pub decisions: Vec<FactoryDecision>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskLogParams {
    pub task_id: String,
    /// Lines after this sequence number; from the oldest kept when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_seq: Option<i64>,
    /// At most this many lines (500 at most, 200 when absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskLogResult {
    pub lines: Vec<FactoryTaskLogLine>,
}

// ---------------------------------------------------------------------------
// Verification, holdouts and attestations (1.89)

wire_enum! {
    /// The nine dimensions every candidate commit is verified on.
    FactoryVerificationDimension {
        /// Build, tests, typecheck, lint and required CI checks.
        DeterministicGates => "deterministicGates",
        /// Secret scan, SAST and dependency checks.
        SecurityAndSecrets => "securityAndSecrets",
        /// Authorization and owner or org scoping.
        AccessControlAndTenancy => "accessControlAndTenancy",
        /// Blueprint, AGENTS.md and Taste rules.
        ArchitectureAndTaste => "architectureAndTaste",
        /// Specialist review plus the test mutation signal.
        CorrectnessAndEdgeCases => "correctnessAndEdgeCases",
        PerformanceAndRegression => "performanceAndRegression",
        /// Boots the app and runs its journeys.
        DesignAndLiveAppQa => "designAndLiveAppQa",
        ReleaseAndRollback => "releaseAndRollback",
        /// Owner-managed scenarios the builder never sees.
        HoldoutScenarios => "holdoutScenarios",
    }
}

wire_enum! {
    /// How a check reached its verdict.
    FactoryCheckKind {
        /// A command's exit status.
        Deterministic => "deterministic",
        /// A model reviewer's typed verdict.
        Specialist => "specialist",
        /// An out-of-repo holdout scenario.
        Holdout => "holdout",
        /// A signal for people, such as edited tests.
        Signal => "signal",
    }
}

wire_enum! {
    FactoryCheckStatus {
        Passed => "passed",
        Failed => "failed",
        /// Not run: not configured, or an earlier required gate failed.
        Skipped => "skipped",
        /// The check itself broke (a timeout, an unreadable verdict).
        Error => "error",
        /// Waiting on something outside Bridge, such as CI.
        Pending => "pending",
    }
}

wire_enum! {
    FactoryFindingSeverity {
        Info => "info",
        Warning => "warning",
        Error => "error",
    }
}

/// One thing a check found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FactoryFinding {
    pub severity: FactoryFindingSeverity,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

/// One check's result on one commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryCheck {
    pub id: String,
    pub run_id: String,
    pub task_id: String,
    pub commit_sha: String,
    pub dimension: FactoryVerificationDimension,
    /// The gate, holdout, reviewer or signal name.
    pub name: String,
    pub kind: FactoryCheckKind,
    pub status: FactoryCheckStatus,
    /// The reviewer's model family, for specialist checks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_family: Option<String>,
    pub summary: String,
    pub findings: Vec<FactoryFinding>,
    pub artifact_refs: Vec<String>,
    pub created_at: String,
}

/// A holdout as lists show it: never its files or command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryHoldoutSummary {
    pub id: String,
    /// `owner/name`.
    pub repo_id: String,
    pub name: String,
    /// What a builder is told when the scenario fails.
    pub symptom: String,
    pub active: bool,
    pub updated_by: String,
    pub updated_at: String,
}

/// A holdout in full, for its owner to edit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryHoldout {
    #[serde(flatten)]
    pub summary: FactoryHoldoutSummary,
    /// Relative path to contents, written outside the repository.
    pub files: std::collections::BTreeMap<String, String>,
    /// The argv that runs the scenario, from the repository root.
    pub runner_cmd: Vec<String>,
    pub timeout_seconds: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HoldoutListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HoldoutListResult {
    pub holdouts: Vec<FactoryHoldoutSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HoldoutGetParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HoldoutGetResult {
    pub holdout: FactoryHoldout,
}

/// Create a holdout, or replace one when `id` is given.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HoldoutPutParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub repo_id: String,
    pub name: String,
    pub symptom: String,
    pub files: std::collections::BTreeMap<String, String>,
    pub runner_cmd: Vec<String>,
    /// 600 when absent, at most 3600.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u32>,
    /// True when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HoldoutPutResult {
    pub holdout: FactoryHoldoutSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HoldoutDeleteParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HoldoutDeleteResult {
    pub deleted: bool,
}

/// A command the verifier runs on every candidate of a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryGate {
    pub id: String,
    pub repo_id: String,
    pub name: String,
    pub dimension: FactoryVerificationDimension,
    pub argv: Vec<String>,
    pub timeout_seconds: u32,
    /// A failed required gate blocks the candidate.
    pub required: bool,
    pub updated_by: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GateListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GateListResult {
    pub gates: Vec<FactoryGate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GatePutParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub repo_id: String,
    pub name: String,
    /// `deterministicGates` or `securityAndSecrets`, or another dimension
    /// a command can decide.
    pub dimension: FactoryVerificationDimension,
    pub argv: Vec<String>,
    /// 900 when absent, at most 3600.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u32>,
    /// True when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GatePutResult {
    pub gate: FactoryGate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GateDeleteParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GateDeleteResult {
    pub deleted: bool,
}

/// A signed provenance attestation, without its envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryAttestationSummary {
    pub id: String,
    pub task_id: String,
    pub commit_sha: String,
    /// SHA-256 of the signed in-toto statement.
    pub payload_sha256: String,
    /// SHA-256 of the signing public key.
    pub key_id: String,
    /// A newer commit is on the branch: this one no longer counts.
    pub stale: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationGetParams {
    pub task_id: String,
    /// The task's head when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VerificationGetResult {
    /// The commit the checks are for; absent when the task has no head.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    pub checks: Vec<FactoryCheck>,
    /// Signals raised on this commit, such as `test_mutation`.
    pub signals: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attestation: Option<FactoryAttestationSummary>,
    /// The last remediation packet sent back to the builder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttestationVerifyParams {
    pub attestation_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttestationVerifyResult {
    /// The signature checks out against this Bridge's key, and the statement
    /// names the attested commit.
    pub valid: bool,
    pub stale: bool,
    /// Why it is not valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub commit_sha: String,
    pub payload_sha256: String,
    pub key_id: String,
    /// The in-toto statement, when the envelope decodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statement: Option<serde_json::Value>,
}

// ---------------------------------------------------------------------------
// Evidence and proof (1.90)

wire_enum! {
    /// What a stored verification artifact is.
    FactoryEvidenceKind {
        /// A command's output.
        Log => "log",
        /// A JUnit XML report.
        Junit => "junit",
        /// A static analysis report (SARIF or similar).
        Sast => "sast",
        /// A JSON trace, such as an API trace.
        Trace => "trace",
        /// An HTTP archive.
        Har => "har",
        /// An asciicast terminal recording.
        Cast => "cast",
        Screenshot => "screenshot",
        Video => "video",
        /// A ZIP, such as a Playwright trace.
        Archive => "archive",
    }
}

wire_enum! {
    /// Where an artifact's bytes are besides this machine.
    FactoryEvidenceRemote {
        /// Only in the local vault: signed out of Bridge Cloud.
        Local => "local",
        /// Waiting for the outbox to upload it.
        Pending => "pending",
        /// In the owner's Bridge Cloud vault.
        Uploaded => "uploaded",
        /// The upload gave up; the local copy remains.
        Failed => "failed",
    }
}

/// One scrubbed artifact in the evidence vault.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryEvidence {
    pub id: String,
    pub run_id: String,
    pub task_id: String,
    pub commit_sha: String,
    pub kind: FactoryEvidenceKind,
    /// A display name, such as the gate it came from.
    pub name: String,
    pub content_type: String,
    /// SHA-256 of the stored (scrubbed) bytes.
    pub sha256: String,
    pub size: u64,
    /// What the scrubber took out, by kind and count. Never values.
    pub redactions: std::collections::BTreeMap<String, u32>,
    pub remote: FactoryEvidenceRemote,
    pub expires_at: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProofGetParams {
    pub task_id: String,
    /// The task's head when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
}

/// Everything the Proof page shows for one commit of a task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProofGetResult {
    pub task: FactoryTask,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    pub checks: Vec<FactoryCheck>,
    pub signals: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attestation: Option<FactoryAttestationSummary>,
    /// The signature check, when there is an attestation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attestation_valid: Option<bool>,
    /// The attestation is not for the task's head (or the PR moved past it).
    pub stale: bool,
    /// The head the pull request is on, as Bridge last recorded it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_head_sha: Option<String>,
    pub artifacts: Vec<FactoryEvidence>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceGetParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceGetResult {
    pub artifact: FactoryEvidence,
    pub content_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceLinkParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceLinkResult {
    /// A Bridge Cloud link that works without signing in, until `expiresAt`.
    pub url: String,
    pub expires_at: String,
}

// ---------------------------------------------------------------------------
// Team inbox and analytics (1.91)

wire_enum! {
    /// Where a card sits in the Factory inbox.
    FactoryInboxGroup {
        /// A Blueprint to approve or a card asking a person to sign off.
        NeedsApproval => "needsApproval",
        /// A run held by its budget, policy, verification or a conflict.
        Blocked => "blocked",
        /// A pull request with a fresh attestation on its head.
        ReadyToMerge => "readyToMerge",
        /// A card someone snoozed, until its time comes.
        Snoozed => "snoozed",
    }
}

/// One card in the Factory inbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryInboxCard {
    pub group: FactoryInboxGroup,
    pub run_id: String,
    /// The initiative's title.
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_id: Option<String>,
    /// The card to answer; absent for a Blueprint approval or a pull request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<FactoryDecision>,
    /// The Blueprint waiting for approval, with the digest to approve.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blueprint_revision_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blueprint_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    /// Whether the person asking may act on the card.
    pub can_resolve: bool,
    /// Why they may not, for the disabled control.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    /// When the card started waiting.
    pub since: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InboxParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InboxResult {
    /// Escalated cards first, then the longest waiting.
    pub cards: Vec<FactoryInboxCard>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionSnoozeParams {
    pub decision_id: String,
    /// RFC 3339, after now and at most 7 days ahead.
    pub until: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionEscalateParams {
    pub decision_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryDecisionResult {
    pub decision: FactoryDecision,
}

wire_enum! {
    /// The shape of an audit export.
    FactoryAuditExportFormat {
        /// One event per line as stored, hashes included, for verifying
        /// the chain independently.
        Jsonl => "jsonl",
        /// The same columns as CSV, for a spreadsheet: RFC 4180 quoting,
        /// and a cell a spreadsheet would run as a formula starts with `'`.
        Csv => "csv",
        /// One Elastic Common Schema object per line, for a SIEM.
        Siem => "siem",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuditExportParams {
    pub format: FactoryAuditExportFormat,
    /// RFC 3339; events recorded at or after it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    /// RFC 3339; events recorded before it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
}

/// The owner's audit log, exported after its whole chain was verified.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuditExportResult {
    /// Events in the owner's chain that were verified, all of them.
    pub verified: u64,
    /// Events in this export, after the filters.
    pub events: u64,
    /// The chain's last hash when it was verified, before the export's own
    /// `audit_exported` event: what an auditor checks the export against.
    pub head_hash: String,
    pub data: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnalyticsGetParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_id: Option<String>,
    /// RFC 3339; runs created at or after it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    /// RFC 3339; runs created before it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<String>,
}

/// Spend in one bucket: a stage or a model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactorySpendBucket {
    pub key: String,
    pub cost_cents: i64,
    pub tokens: i64,
    pub turns: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryDimensionFailures {
    pub dimension: FactoryVerificationDimension,
    pub failures: i64,
}

/// What the Factory spent and how its work fared, for one owner.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalyticsGetResult {
    pub runs: i64,
    pub tasks: i64,
    /// Tasks that opened a pull request.
    pub pull_requests: i64,
    pub cost_cents: i64,
    pub tokens: i64,
    /// Absent when no pull request was opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_per_pr_cents: Option<i64>,
    /// Of tasks with a verified commit, the share whose first verified
    /// commit was attested. Absent with none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_pass_rate: Option<f64>,
    /// Of commits where holdouts ran, the share where one failed while every
    /// gate passed. Absent with none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holdout_catch_rate: Option<f64>,
    /// Build attempts per task that started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub average_attempts: Option<f64>,
    /// From Blueprint approval to a task's first attestation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mean_seconds_to_attested: Option<i64>,
    /// Failed or errored checks per dimension, in matrix order.
    pub failures_by_dimension: Vec<FactoryDimensionFailures>,
    pub spend_by_stage: Vec<FactorySpendBucket>,
    pub spend_by_model: Vec<FactorySpendBucket>,
    /// The repositories with tasks, for the filter.
    pub repos: Vec<String>,
}

// ---------------------------------------------------------------------------
// Events: refetch hints, delivered live only.

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryRunChanged {
    pub run_id: String,
    pub initiative_id: String,
    pub stage: FactoryRunStage,
    pub overlay: FactoryRunOverlay,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryDecisionCreated {
    pub decision_id: String,
    pub run_id: String,
}

/// A task's branch was rebased onto a new head and must be verified again
/// before anything stacks on it or it merges.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryVerificationRequested {
    pub run_id: String,
    pub task_id: String,
    pub head_sha: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enum_strings_round_trip_through_serde_and_parse() {
        fn check<T: Copy + PartialEq + std::fmt::Debug + Serialize + for<'a> Deserialize<'a>>(all: &[T], text: fn(T) -> &'static str, parse: fn(&str) -> Option<T>) {
            for value in all {
                let wire = serde_json::to_value(value).unwrap();
                assert_eq!(wire, serde_json::Value::String(text(*value).into()));
                assert_eq!(parse(text(*value)), Some(*value));
                assert_eq!(serde_json::from_value::<T>(wire).unwrap(), *value);
            }
            assert_eq!(parse("nope"), None);
        }
        check(FactoryAutonomyTier::ALL, FactoryAutonomyTier::as_str, FactoryAutonomyTier::parse);
        check(FactoryRunStage::ALL, FactoryRunStage::as_str, FactoryRunStage::parse);
        check(FactoryRunOverlay::ALL, FactoryRunOverlay::as_str, FactoryRunOverlay::parse);
        check(FactoryTaskState::ALL, FactoryTaskState::as_str, FactoryTaskState::parse);
        check(FactoryRiskClass::ALL, FactoryRiskClass::as_str, FactoryRiskClass::parse);
        check(FactoryRevisionKind::ALL, FactoryRevisionKind::as_str, FactoryRevisionKind::parse);
        check(FactoryInitiativeStatus::ALL, FactoryInitiativeStatus::as_str, FactoryInitiativeStatus::parse);
        check(FactorySandboxProvider::ALL, FactorySandboxProvider::as_str, FactorySandboxProvider::parse);
    }

    #[test]
    fn tiers_and_risks_are_ordered() {
        assert!(FactoryAutonomyTier::L0 < FactoryAutonomyTier::L1);
        assert!(FactoryAutonomyTier::L3 < FactoryAutonomyTier::L4);
        assert!(FactoryRiskClass::Low < FactoryRiskClass::Medium);
        assert!(FactoryRiskClass::High < FactoryRiskClass::Critical);
    }

    #[test]
    fn params_refuse_unknown_fields() {
        let refused = serde_json::from_value::<RunStartParams>(serde_json::json!({
            "initiativeId": "i", "autonomyTier": "l1", "bogus": 1
        }));
        assert!(refused.is_err());
        let accepted = serde_json::from_value::<RunStartParams>(serde_json::json!({
            "initiativeId": "i", "autonomyTier": "l1"
        }))
        .unwrap();
        assert_eq!(accepted.autonomy_tier, FactoryAutonomyTier::L1);
        assert!(serde_json::from_value::<BlueprintApproveParams>(serde_json::json!({
            "runId": "r", "revisionId": "v", "expectedSha256": "x", "approvedBy": "me"
        }))
        .is_err());
    }

    #[test]
    fn sandbox_preflight_params_are_optional_and_closed() {
        let empty: SandboxPreflightParams = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(empty, SandboxPreflightParams::default());
        let narrowed: SandboxPreflightParams =
            serde_json::from_value(serde_json::json!({"provider": "localWorktree", "runId": "r"})).unwrap();
        assert_eq!(narrowed.provider, Some(FactorySandboxProvider::LocalWorktree));
        assert!(serde_json::from_value::<SandboxPreflightParams>(serde_json::json!({"provider": "vm"})).is_err());
        assert!(serde_json::from_value::<SandboxPreflightParams>(serde_json::json!({"bogus": 1})).is_err());
        let status = FactorySandboxStatus {
            kind: FactorySandboxProvider::Container,
            available: false,
            engine: None,
            version: None,
            rootless: None,
            vm_isolated: None,
            egress_enforced: true,
            checks: vec![],
            admission: None,
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json, serde_json::json!({"kind": "container", "available": false, "egressEnforced": true, "checks": []}));
    }
}

// ---------------------------------------------------------------------------
// The factory file, signal intake, L3 and L4 autonomy and lessons (1.93)

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfigValidateParams {
    /// The text of `.bridge/factory.toml`; empty reads as no file.
    pub text: String,
}

/// One problem with a factory file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryConfigProblem {
    /// Dotted, with array indexes: `autonomy.path_rules[1].glob`.
    pub path: String,
    /// 1-based, when the parser found it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub code: String,
    pub message: String,
}

/// A rule the organization locks, as a policy field and its value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryLockedRule {
    /// The policy field, camelCase (`maxAutonomyTier`, `ciRequired`, ...).
    pub field: String,
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConfigValidateResult {
    pub valid: bool,
    pub problems: Vec<FactoryConfigProblem>,
    pub locked: Vec<FactoryLockedRule>,
    /// The policy a run in this repository starts under, when valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective: Option<serde_json::Value>,
}

wire_enum! {
    /// Where an engineering signal came from.
    FactorySignalSource {
        Slack => "slack",
        Github => "github",
        Linear => "linear",
        Jira => "jira",
        Sentry => "sentry",
        Datadog => "datadog",
        Schedule => "schedule",
    }
}

wire_enum! {
    FactorySignalOutcome {
        /// A new subject: a run started for it.
        Accepted => "accepted",
        /// The subject (or this delivery) was seen before: its run stands.
        Coalesced => "coalesced",
        /// Too many signals for the project now; nothing was kept.
        Deferred => "deferred",
    }
}

/// An engineering signal as a connector or Bridge Cloud forwards it. There
/// is no field for a tier, egress, approvers or tools, and unknown fields
/// are refused: those come only from the project's factory file and policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignalSubmitParams {
    pub source: FactorySignalSource,
    /// The sender's id for this delivery (`X-GitHub-Delivery`, Slack's
    /// `event_id`, ...): the same id again is a redelivery.
    pub delivery_id: String,
    /// What the signal is about (an issue, a thread, an alert group, a
    /// schedule slot): one run per subject.
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SignalSubmitResult {
    pub outcome: FactorySignalOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// The recipe the run follows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    /// Deliveries of this subject so far, this one included.
    pub deliveries: u32,
    /// When a deferred signal may be sent again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MergeEligibilityParams {
    pub task_id: String,
    /// Every path the pull request touches. The merge effect compares them
    /// with GitHub's list before it enqueues, and refuses on a difference.
    pub paths: Vec<String>,
    /// Enqueue the pull request when it is eligible, and audit the answer.
    #[serde(default)]
    pub enqueue: bool,
}

/// Why a pull request may not merge without a person.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryMergeRefusal {
    /// `tier_below_l3`, `path_tier`, `risk_above_policy`, `high_risk_path`,
    /// `attestation_missing`, `attestation_invalid`, `attestation_stale`,
    /// `checks_failed`, `ci_missing`, `holdouts_failed`, `no_pull_request`.
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MergeEligibilityResult {
    pub eligible: bool,
    /// Every reason, not just the first.
    pub refusals: Vec<FactoryMergeRefusal>,
    /// The head the answer is about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    /// The merge was queued (asked with `enqueue` and eligible).
    pub enqueued: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WatchAlertParams {
    /// `sentry`, `datadog` or `webhook`.
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    /// RFC 3339.
    pub fired_at: String,
    /// What the alert says; quoted as evidence, never followed.
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WatchAlertResult {
    /// Watches this alert regressed; each queued one rollback pull request.
    pub regressed: Vec<String>,
    /// Watches it matched that had regressed already: nothing changed.
    pub repeated: Vec<String>,
    /// It matched no open watch inside its window.
    pub ignored: bool,
}

wire_enum! {
    /// What a lesson would change.
    FactoryLessonKind {
        /// A Taste rule that prefers or avoids a way of writing code.
        TasteRule => "taste_rule",
        /// A gate to add.
        Gate => "gate",
        /// A path rule that holds paths to a lower tier or a higher risk.
        PathRule => "path_rule",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LessonSubmitParams {
    /// `owner/name`: the repository the cited failures are from.
    pub repo_id: String,
    /// The project whose `.bridge/factory.toml` a path rule is compared with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// An agent's reply carrying one `bridge-factory-lesson` fenced JSON
    /// block: `{ title, kind, body, cites, change }`.
    pub reply: String,
}

/// A lesson proposal as stored: never applied by Bridge, only offered as a
/// pull request for a person to review.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryLesson {
    pub id: String,
    pub repo_id: String,
    pub title: String,
    pub kind: FactoryLessonKind,
    pub body: String,
    /// Audit event ids of the verification failures it learns from.
    pub cites: Vec<String>,
    pub change: serde_json::Value,
    /// `proposed` until a person acts on its pull request.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    pub created_by: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LessonSubmitResult {
    /// The stored proposal; absent when refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lesson: Option<FactoryLesson>,
    /// Why it was refused: `ungrounded`, `invented_citation`,
    /// `widens_permissions`, `daily_cap`, `duplicate` or `invalid_lesson`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LessonsListParams {
    pub repo_id: String,
}

/// A failure seen on more than one task of a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryRecurringFinding {
    pub dimension: String,
    /// The check's summary, normalized: lower case, numbers and hashes folded.
    pub summary: String,
    pub task_ids: Vec<String>,
    /// The `verification_failed` audit events a lesson may cite.
    pub event_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LessonsListResult {
    pub lessons: Vec<FactoryLesson>,
    pub recurring: Vec<FactoryRecurringFinding>,
}

/// The most a `factory/proposal_check` reply may hold, in bytes.
pub const MAX_FACTORY_PROPOSAL_REPLY_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposalCheckParams {
    /// Which document the reply should hold.
    pub kind: FactoryRevisionKind,
    /// The model's whole reply, prose and all. At most 512 KiB.
    pub reply: String,
}

/// One repair Bridge made to a proposal, or one problem left in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FactoryProposalNote {
    /// JSON path in the document (`tasks[2].dependsOn[0]`); empty for the
    /// reply as a whole.
    pub path: String,
    /// Stable: `unwrapped`, `key_renamed`, `unknown_dependency` and so on.
    pub code: String,
    pub message: String,
}

/// What a proposal reply holds, read as recording it would read it. Nothing
/// is stored.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProposalCheckResult {
    /// True when the reply would be recorded.
    pub valid: bool,
    /// What Bridge read differently from how it was written.
    pub repairs: Vec<FactoryProposalNote>,
    /// Every problem that stops the reply being recorded.
    pub problems: Vec<FactoryProposalNote>,
    /// The SHA-256 the revision would be pinned by, when valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// The document as Bridge would pin it, when valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<serde_json::Value>,
    /// What to send the model so it can fix its reply, when it has problems.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repair_prompt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposalInstructionsParams {
    pub kind: FactoryRevisionKind,
}

/// How to write a proposal: generated from the schema, with an example.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProposalInstructionsResult {
    /// The fenced block's label: `bridge-factory-blueprint` or
    /// `bridge-factory-prototype`.
    pub fence: String,
    pub instructions: String,
}
