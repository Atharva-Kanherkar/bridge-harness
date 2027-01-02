//! The aggregate application snapshot: `state/get_state`'s result, and the
//! result of every mutation that returns the refreshed state. Mirrors the
//! `bridge_core::model` DTOs field for field; the drift gate in bridge-core's
//! `protocol_mirror` keeps the two in wire-value lockstep.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::common::{JsSafeI64, StoredHarnessId};

/// Session kinds Bridge runs for itself rather than for a person to open from
/// the chat list.
///
/// Single source of truth: `bridge-core` filters app-state reads and chat
/// search against this list, and `tsgen` exports `HIDDEN_SESSION_KINDS` and
/// `HiddenSessionKind` so clients never mirror it by hand.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HiddenSessionKind {
    Briefing,
    Suggestion,
    Extraction,
    OutcomeEvaluation,
    Consolidation,
    Connector,
    ChatSearch,
    Workflow,
    WorkflowDraft,
}

impl HiddenSessionKind {
    /// Every hidden session kind, in canonical order.
    pub const ALL: &'static [Self] = &[
        Self::Briefing,
        Self::Suggestion,
        Self::Extraction,
        Self::OutcomeEvaluation,
        Self::Consolidation,
        Self::Connector,
        Self::ChatSearch,
        Self::Workflow,
        Self::WorkflowDraft,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Briefing => "briefing",
            Self::Suggestion => "suggestion",
            Self::Extraction => "extraction",
            Self::OutcomeEvaluation => "outcome_evaluation",
            Self::Consolidation => "consolidation",
            Self::Connector => "connector",
            Self::ChatSearch => "chat_search",
            Self::Workflow => "workflow",
            Self::WorkflowDraft => "workflow_draft",
        }
    }
}

/// Wire names of every session kind omitted from `state/get_app_state`.
pub const HIDDEN_SESSION_KINDS: [&str; 9] = [
    HiddenSessionKind::Briefing.as_str(),
    HiddenSessionKind::Suggestion.as_str(),
    HiddenSessionKind::Extraction.as_str(),
    HiddenSessionKind::OutcomeEvaluation.as_str(),
    HiddenSessionKind::Consolidation.as_str(),
    HiddenSessionKind::Connector.as_str(),
    HiddenSessionKind::ChatSearch.as_str(),
    HiddenSessionKind::Workflow.as_str(),
    HiddenSessionKind::WorkflowDraft.as_str(),
];

/// Whether `kind` belongs to Bridge's own background runs.
pub fn is_hidden_session_kind(kind: Option<&str>) -> bool {
    kind.is_some_and(|kind| HIDDEN_SESSION_KINDS.contains(&kind))
}

/// Mirrors `bridge_core::model::SessionStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Idle,
    Starting,
    Working,
    Waiting,
    Warm,
    Checkpointing,
    Ready,
    Stopped,
    Resuming,
    Restored,
    Failed,
    Completed,
    Cancelled,
}

/// Mirrors `bridge_core::model::CapabilityTier`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum CapabilityTier {
    Fast,
    Standard,
    Strong,
}

/// Mirrors `bridge_core::model::RestorationMode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RestorationMode {
    Hot,
    Native,
    /// The session forks a source provider thread on its first cold start
    /// instead of resuming it (Codex-native side chat).
    NativeFork,
    CheckpointRestored,
    Fresh,
}

/// Mirrors `bridge_core::model::ContinuationFidelity`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ContinuationFidelity {
    Native,
    ProjectedAtBoundary,
    ProjectedMidTurn,
}

/// Mirrors `bridge_core::model::ResumeEligibility`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResumeEligibility {
    Native,
    CheckpointRestored,
    Fresh,
}

/// Mirrors `bridge_core::model::Project`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub created_at: String,
}

/// Mirrors `bridge_core::model::Workspace`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub project_id: Option<String>,
    pub city: Option<String>,
    pub title: String,
    pub branch: Option<String>,
    pub path: Option<String>,
    pub status: SessionStatus,
    pub dirty_files: JsSafeI64,
    pub additions: JsSafeI64,
    pub deletions: JsSafeI64,
    pub created_at: String,
}

/// Mirrors `bridge_core::model::Session`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub workspace_id: Option<String>,
    /// Tolerant on purpose: a session whose agent this build cannot interpret
    /// still reports the id it was stored with. See [`StoredHarnessId`].
    pub harness: StoredHarnessId,
    pub label: String,
    pub status: SessionStatus,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub context_percent: Option<JsSafeI64>,
    pub usage_percent: Option<JsSafeI64>,
    pub metric_source: String,
    pub provider_session_id: Option<String>,
    pub active_turn_id: Option<String>,
    pub model: Option<String>,
    pub requested_tier: Option<CapabilityTier>,
    pub effort: Option<String>,
    pub parent_session_id: Option<String>,
    pub depth: Option<JsSafeI64>,
    pub restoration_mode: RestorationMode,
    pub continuation_fidelity: ContinuationFidelity,
    pub title: Option<String>,
    pub kind: String,
    pub cwd: Option<String>,
    /// Conversation lineage, not agent lineage. A fork is a top-level chat:
    /// `parent_session_id` stays null and `depth` stays the source's, so these
    /// are what distinguishes a fork from a delegated worker.
    pub fork_parent_session_id: Option<String>,
    pub fork_parent_entry_id: Option<String>,
    /// The extra Claude or Codex account this chat signs in with, by its id in
    /// the harness's `advanced.accounts`. Null is the user's own login.
    #[serde(default)]
    pub account: Option<String>,
    /// The chat's speed tier, by a `ModelOption::speed_tiers` id. Absent is the
    /// provider's standard speed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
    /// `title` at several lengths, shortest first, all naming the same task, so
    /// a list can show the longest one that fits. Empty when the chat has none,
    /// or its title changed since they were written.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub title_ladder: Vec<String>,
    /// Why a `stopped` chat stopped when nobody stopped it. Present only while
    /// `status` is `stopped`; absent for a chat a person stopped. The status
    /// itself stays `stopped`, so a client that ignores this field still shows
    /// a stopped chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<SessionStopReason>,
    /// True when the chat runs in Auto mode (plan-approval gate followed by an
    /// unattended run). Absent on normal chats.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_mode: Option<bool>,
    /// Current lifecycle phase of an Auto mode chat. Absent on normal chats.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_run_state: Option<AutoRunState>,
    /// True after the human approves the Auto plan so downstream execution
    /// runs without further confirmation prompts. Absent before approval and
    /// on normal chats.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_non_interactive: Option<bool>,
    /// How many background tasks the chat's agent left running: a shell it
    /// backgrounded, a watcher it armed, a process it yielded. They outlive
    /// the turn, so a chat can be busy while `status` is `ready`. Absent when
    /// there are none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_tasks: Option<u32>,
    /// True for an incognito chat: Bridge erases it when it ends. Absent on
    /// ordinary chats.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incognito: Option<bool>,
    /// True for a chat whose agent works on a cloud computer. Absent on chats
    /// that run here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud: Option<bool>,
}

/// Lifecycle phase of an Auto mode chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AutoRunState {
    Planning,
    AwaitingPlanApproval,
    Running,
    Verifying,
    Completed,
    Failed,
    Cancelled,
}

/// Why a chat stopped without anyone stopping it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionStopReason {
    /// Bridge closed while the chat was working or waiting: the last turn did
    /// not finish, and files it was changing may be half-written. Bridge
    /// cannot tell a quit from a crash here.
    Interrupted,
}

/// Mirrors `bridge_core::model::BridgeEvent` — the audit/event feed rows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BridgeEvent {
    pub id: JsSafeI64,
    pub source: String,
    pub kind: String,
    pub entity_id: String,
    pub body: String,
    pub created_at: String,
}

/// Mirrors `bridge_core::model::BridgeState` — the aggregate snapshot most
/// mutations return so clients render without a follow-up read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BridgeState {
    pub projects: Vec<Project>,
    pub workspaces: Vec<Workspace>,
    pub sessions: Vec<Session>,
    pub events: Vec<BridgeEvent>,
}

/// Read `state/get_app_state`'s document as a change since a revision this
/// client already holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetAppStateDeltaParams {
    /// The `revision` of the last answer this client applied. Absent, or a
    /// revision the host no longer remembers (it keeps a few, and forgets them
    /// all when it restarts), answers with the whole document in `full`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    /// Read a window of the document instead of all of it: every chat that
    /// runs, waits on the person or is pinned, the newest `settledLimit`
    /// other chats, and each of those chats' subagent sessions. The answer's
    /// `window` counts the chats left out. Each limit is its own series of
    /// revisions, so send `since` only from an answer to the same limit.
    /// Absent reads the whole document.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_limit: Option<u32>,
}

/// The most finished chats one window may hold.
pub const MAX_SETTLED_LIMIT: u32 = 5_000;

/// What a windowed read left out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppStateWindow {
    /// The limit the host applied, after clamping the one asked for.
    pub settled_limit: u32,
    /// Finished top-level chats older than the window, counted per workspace
    /// and sorted by workspace id, the chats outside any workspace first.
    pub older_settled: Vec<OlderSettledChats>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OlderSettledChats {
    pub workspace_id: Option<String>,
    pub count: u32,
}

/// `state/get_app_state`'s document, whole or as a change.
///
/// With `full`, that is the document and every other field is empty. Without
/// it, the document is the one at `since` with these changes: each session in
/// `sessions` replaces the one with its id, or, when new, is appended in the
/// order given; every id in `removedSessionIds` is dropped; and `projects`,
/// `workspaces` and `events`, when present, replace their list. Sessions keep
/// their order; the host answers in full whenever applying a change would not
/// reproduce its order exactly.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppStateDelta {
    /// Names this document. Send it back as `since` on the next read.
    pub revision: String,
    /// The revision this change applies to; absent with `full`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full: Option<BridgeState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<Vec<Project>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspaces: Option<Vec<Workspace>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<BridgeEvent>>,
    /// New and changed sessions.
    pub sessions: Vec<Session>,
    pub removed_session_ids: Vec<String>,
    /// On every answer to a read with `settledLimit`, whole or as a change:
    /// what the window left out. Absent, the document holds every chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<AppStateWindow>,
}

/// Mirrors `bridge_core::model::ModelOption`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub id: String,
    pub label: String,
    pub tier: CapabilityTier,
    #[serde(default = "model_option_default_true")]
    pub available: bool,
    #[serde(default = "model_option_default_true")]
    pub compatible: bool,
    #[serde(default)]
    pub lifecycle: ModelLifecycle,
    #[serde(default)]
    pub source: ModelCatalogSource,
    #[serde(default)]
    pub supported_effort_levels: Vec<String>,
    /// Faster service tiers beyond standard speed, as the provider listed them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub speed_tiers: Vec<SpeedTier>,
    pub default_for_tier: bool,
}

/// Mirrors `bridge_core::model::SpeedTier`: one faster service tier. `id` is
/// what the provider takes back on launch (Claude `fast`, Codex `priority`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SpeedTier {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

fn model_option_default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ModelLifecycle {
    Stable,
    Preview,
    Deprecated,
    Unknown,
}

impl Default for ModelLifecycle {
    fn default() -> Self {
        Self::Unknown
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ModelCatalogSource {
    RuntimeApi,
    LastKnownGood,
    CuratedFallback,
}

impl Default for ModelCatalogSource {
    fn default() -> Self {
        Self::CuratedFallback
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogDiagnostics {
    pub source: ModelCatalogSource,
    pub fetched_at: Option<String>,
    pub expires_at: Option<String>,
    pub stale: bool,
    pub last_error: Option<String>,
}

impl Default for ModelCatalogDiagnostics {
    fn default() -> Self {
        Self {
            source: ModelCatalogSource::CuratedFallback,
            fetched_at: None,
            expires_at: None,
            stale: false,
            last_error: None,
        }
    }
}

/// Mirrors `bridge_core::model::SandboxMode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxMode {
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

/// Mirrors `bridge_core::model::AuthState`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AuthState {
    SignedIn,
    SignedOut,
    Unknown,
}

/// Mirrors `bridge_core::model::UnavailableKind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UnavailableKind {
    /// The agent cannot start whatever the person signs in to: no
    /// executable, an unusable version or runtime, a failed probe, or
    /// disabled in Settings.
    CannotStart,
    /// The agent starts but is not ready to chat yet (signed out, no
    /// connected or usable models, still starting); signing in may be the
    /// repair.
    NotReady,
}

/// Mirrors `bridge_core::model::AdapterDescriptor`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AdapterDescriptor {
    pub id: String,
    pub label: String,
    pub available: bool,
    pub auth_state: AuthState,
    pub version: Option<String>,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub sandbox_modes: Vec<SandboxMode>,
    pub unavailable_reason: Option<String>,
    /// Which kind of problem `unavailable_reason` names, set exactly when it
    /// is. Absent only from daemons older than this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_kind: Option<UnavailableKind>,
    pub models: Vec<ModelOption>,
    pub default_model: Option<String>,
    #[serde(default)]
    pub model_catalog: ModelCatalogDiagnostics,
}

/// One actionable environment warning on the health response. Mirrors
/// `bridge_core::health::HealthWarning`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthWarning {
    /// Stable kebab-case id, e.g. `macos-tcc-protected-path`.
    pub id: String,
    pub title: String,
    /// Actionable guidance: the symptom, the cause, and where the fix is.
    pub detail: String,
    /// The offending registered paths; empty when the warning is not about paths.
    pub paths: Vec<String>,
}

/// Where the runtime that owns a data directory runs. Informational: it says
/// nothing about billing, which is [`CredentialPolicy`]'s job — location must
/// not decide who pays.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum ExecutionTopology {
    /// Inside the desktop app's own process.
    #[default]
    Embedded,
    /// The `bridged` daemon on the user's machine.
    LocalDaemon,
    /// A runner executing on someone else's machine or a sandbox.
    RemoteRunner,
}

/// Which credentials a deployment lets harnesses run on. Independent of
/// [`ExecutionTopology`]: any topology can carry any policy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum CredentialPolicy {
    /// Whatever the user signed the harness in with, subscription included.
    #[default]
    UserManaged,
    /// Metered credentials only: an API key or a cloud-provider account. A
    /// consumer-subscription login is refused before the session starts.
    ApiKeyOnly,
    /// Only credentials the deployment's operator provisions through a cloud
    /// provider account. Gateway-issued credentials are not yet recognised.
    EnterpriseManaged,
}

impl CredentialPolicy {
    /// The kebab-case wire name, also the flag and environment spelling.
    pub const fn name(self) -> &'static str {
        match self {
            CredentialPolicy::UserManaged => "user-managed",
            CredentialPolicy::ApiKeyOnly => "api-key-only",
            CredentialPolicy::EnterpriseManaged => "enterprise-managed",
        }
    }

    pub fn parse(value: &str) -> Option<CredentialPolicy> {
        [
            CredentialPolicy::UserManaged,
            CredentialPolicy::ApiKeyOnly,
            CredentialPolicy::EnterpriseManaged,
        ]
        .into_iter()
        .find(|policy| policy.name() == value.trim().to_ascii_lowercase())
    }

    /// Whether the policy refuses any credential at all.
    pub const fn restricts(self) -> bool {
        !matches!(self, CredentialPolicy::UserManaged)
    }
}

impl ExecutionTopology {
    pub const fn name(self) -> &'static str {
        match self {
            ExecutionTopology::Embedded => "embedded",
            ExecutionTopology::LocalDaemon => "local-daemon",
            ExecutionTopology::RemoteRunner => "remote-runner",
        }
    }

    pub fn parse(value: &str) -> Option<ExecutionTopology> {
        [
            ExecutionTopology::Embedded,
            ExecutionTopology::LocalDaemon,
            ExecutionTopology::RemoteRunner,
        ]
        .into_iter()
        .find(|topology| topology.name() == value.trim().to_ascii_lowercase())
    }
}

/// The deployment a daemon is running as, reported on `health/health`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentInfo {
    pub topology: ExecutionTopology,
    pub credential_policy: CredentialPolicy,
}

/// `health/health`'s result. Mirrors `bridge_core::api::Health`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthResult {
    pub ok: bool,
    pub version: String,
    /// Harness id → binary availability.
    pub harnesses: std::collections::BTreeMap<String, bool>,
    pub database: String,
    #[serde(rename = "telemetry_database")]
    pub telemetry_database: String,
    #[serde(rename = "snapshot_directory")]
    pub snapshot_directory: String,
    #[serde(rename = "snapshot_count")]
    pub snapshot_count: u64,
    #[serde(rename = "snapshot_total_bytes")]
    pub snapshot_total_bytes: u64,
    pub adapters: Vec<AdapterDescriptor>,
    /// Actionable environment warnings (today: macOS TCC-protected project
    /// paths and ad-hoc code signing). Defaulted so a document from an older
    /// daemon still parses.
    #[serde(default)]
    pub warnings: Vec<HealthWarning>,
    /// The active execution topology and credential policy. Defaulted so a
    /// document from an older daemon still parses.
    #[serde(default)]
    pub deployment: DeploymentInfo,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    #[test]
    fn the_state_snapshot_round_trips_with_camel_case_wire_names() {
        let state = BridgeState {
            projects: vec![Project {
                id: "p-1".into(),
                name: "Demo".into(),
                path: "/repos/demo".into(),
                created_at: "now".into(),
            }],
            workspaces: vec![Workspace {
                id: "w-1".into(),
                project_id: Some("p-1".into()),
                city: Some("Kyoto".into()),
                title: "Payments".into(),
                branch: Some("bridge/payments".into()),
                path: Some("/repos/demo".into()),
                status: SessionStatus::Working,
                dirty_files: JsSafeI64::new(2).unwrap(),
                additions: JsSafeI64::new(40).unwrap(),
                deletions: JsSafeI64::new(3).unwrap(),
                created_at: "now".into(),
            }],
            sessions: vec![Session {
                id: "s-1".into(),
                workspace_id: Some("w-1".into()),
                harness: StoredHarnessId::new("codex"),
                label: "Orchestrator".into(),
                status: SessionStatus::Waiting,
                started_at: Some("now".into()),
                ended_at: None,
                context_percent: Some(JsSafeI64::new(41).unwrap()),
                usage_percent: Some(JsSafeI64::new(12).unwrap()),
                metric_source: "reported".into(),
                provider_session_id: Some("prov-1".into()),
                active_turn_id: Some("turn-1".into()),
                model: Some("gpt-5".into()),
                requested_tier: Some(CapabilityTier::Standard),
                effort: Some("high".into()),
                parent_session_id: None,
                depth: Some(JsSafeI64::new(0).unwrap()),
                restoration_mode: RestorationMode::Fresh,
                continuation_fidelity: ContinuationFidelity::Native,
                title: None,
                kind: "orchestrator".into(),
                cwd: Some("/repos/demo".into()),
                fork_parent_session_id: None,
                fork_parent_entry_id: None,
                account: None,
                title_ladder: Vec::new(),
                stop_reason: None,
                speed: None,
                auto_mode: None,
                auto_run_state: None,
                auto_non_interactive: None,
                background_tasks: None,
                incognito: None,
                cloud: None,
            }],
            events: vec![BridgeEvent {
                id: JsSafeI64::new(9).unwrap(),
                source: "supervisor".into(),
                kind: "workspace.created".into(),
                entity_id: "w-1".into(),
                body: "Created workspace Payments".into(),
                created_at: "now".into(),
            }],
        };
        let wire = serde_json::to_value(&state).unwrap();
        assert_eq!(wire["workspaces"][0]["projectId"], json!("p-1"));
        assert_eq!(wire["workspaces"][0]["dirtyFiles"], json!(2));
        assert_eq!(wire["sessions"][0]["harness"], json!("codex"));
        assert_eq!(wire["sessions"][0]["status"], json!("waiting"));
        assert_eq!(wire["sessions"][0]["restorationMode"], json!("fresh"));
        assert_eq!(wire["sessions"][0]["continuationFidelity"], json!("native"));
        assert_eq!(wire["events"][0]["entityId"], json!("w-1"));
        assert_eq!(round_trip(&state), state);
    }

    #[test]
    fn snapshot_enums_carry_their_pinned_wire_values() {
        assert_eq!(
            serde_json::to_value(SessionStatus::Checkpointing).unwrap(),
            json!("checkpointing")
        );
        assert_eq!(
            serde_json::to_value(RestorationMode::CheckpointRestored).unwrap(),
            json!("checkpoint_restored")
        );
        assert_eq!(
            serde_json::to_value(ContinuationFidelity::ProjectedMidTurn).unwrap(),
            json!("projected_mid_turn")
        );
        assert_eq!(
            serde_json::to_value(ResumeEligibility::Native).unwrap(),
            json!("native")
        );
        assert!(serde_json::from_value::<SessionStatus>(json!("Working")).is_err());
        assert!(serde_json::from_value::<CapabilityTier>(json!("premium")).is_err());
        assert_eq!(serde_json::to_value(AuthState::SignedIn).unwrap(), json!("signed_in"));
        assert_eq!(serde_json::to_value(AuthState::SignedOut).unwrap(), json!("signed_out"));
        assert_eq!(serde_json::to_value(AuthState::Unknown).unwrap(), json!("unknown"));
    }

    #[test]
    fn deployment_names_match_the_wire_spelling() {
        for policy in [
            CredentialPolicy::UserManaged,
            CredentialPolicy::ApiKeyOnly,
            CredentialPolicy::EnterpriseManaged,
        ] {
            assert_eq!(serde_json::to_value(policy).unwrap(), json!(policy.name()));
            assert_eq!(CredentialPolicy::parse(policy.name()), Some(policy));
        }
        for topology in [
            ExecutionTopology::Embedded,
            ExecutionTopology::LocalDaemon,
            ExecutionTopology::RemoteRunner,
        ] {
            assert_eq!(serde_json::to_value(topology).unwrap(), json!(topology.name()));
            assert_eq!(ExecutionTopology::parse(topology.name()), Some(topology));
        }
        assert_eq!(CredentialPolicy::parse("apikey"), None);
        assert!(!CredentialPolicy::UserManaged.restricts());
        assert!(CredentialPolicy::ApiKeyOnly.restricts());
    }

    #[test]
    fn health_results_round_trip() {
        let health = HealthResult {
            ok: true,
            version: "0.1.0".into(),
            harnesses: [("claude".to_owned(), true), ("shell".to_owned(), true)].into(),
            database: "/data/bridge.db".into(),
            telemetry_database: "/data/bridge-telemetry.db".into(),
            snapshot_directory: "/data/history-snapshots".into(),
            snapshot_count: 9,
            snapshot_total_bytes: 4_096,
            adapters: vec![AdapterDescriptor {
                id: "codex".into(),
                label: "Codex".into(),
                available: true,
                auth_state: AuthState::SignedIn,
                version: Some("1.0".into()),
                capabilities: vec!["shell".into()],
                sandbox_modes: vec![SandboxMode::ReadOnly, SandboxMode::WorkspaceWrite],
                unavailable_reason: None,
                unavailable_kind: None,
                models: vec![ModelOption {
                    id: "gpt-5".into(),
                    label: "GPT-5".into(),
                    tier: CapabilityTier::Strong,
                    available: true,
                    compatible: true,
                    lifecycle: ModelLifecycle::Stable,
                    source: ModelCatalogSource::CuratedFallback,
                    supported_effort_levels: Vec::new(),
                    speed_tiers: Vec::new(),
                    default_for_tier: true,
                }],
                default_model: Some("gpt-5".into()),
                model_catalog: ModelCatalogDiagnostics {
                    source: ModelCatalogSource::CuratedFallback,
                    fetched_at: None,
                    expires_at: None,
                    stale: false,
                    last_error: None,
                },
            }],
            warnings: vec![HealthWarning {
                id: "macos-tcc-protected-path".into(),
                title: "Project folders sit inside macOS-protected locations".into(),
                detail: "See \u{201c}macOS file access prompts\u{201d} in README.md.".into(),
                paths: vec!["/Users/dev/Documents/app".into()],
            }],
            deployment: DeploymentInfo {
                topology: ExecutionTopology::LocalDaemon,
                credential_policy: CredentialPolicy::ApiKeyOnly,
            },
        };
        let wire = serde_json::to_value(&health).unwrap();
        assert_eq!(
            wire["deployment"],
            json!({"topology": "local-daemon", "credentialPolicy": "api-key-only"})
        );
        assert_eq!(wire["adapters"][0]["authState"], json!("signed_in"));
        assert_eq!(wire["adapters"][0]["models"][0]["defaultForTier"], json!(true));
        assert_eq!(wire["harnesses"]["claude"], json!(true));
        assert_eq!(wire["telemetry_database"], json!("/data/bridge-telemetry.db"));
        assert_eq!(wire["snapshot_directory"], json!("/data/history-snapshots"));
        assert!(wire.get("telemetryDatabase").is_none());
        assert!(wire.get("snapshotDirectory").is_none());
        assert_eq!(wire["warnings"][0]["id"], json!("macos-tcc-protected-path"));
        assert_eq!(round_trip(&health), health);
        // A ready agent sends no kind at all.
        assert!(wire["adapters"][0].get("unavailableKind").is_none());
    }

    #[test]
    fn an_unavailable_kind_is_optional_on_the_wire() {
        let mut descriptor = json!({
            "id": "opencode", "label": "OpenCode", "available": false, "authState": "signed_out",
            "version": "1.20.0", "capabilities": [], "unavailableReason": "OpenCode has not finished starting",
            "models": [], "defaultModel": null,
        });
        // A daemon from before the kind: the field is absent and decodes as none.
        let older: AdapterDescriptor = serde_json::from_value(descriptor.clone()).unwrap();
        assert_eq!(older.unavailable_kind, None);
        for (wire, kind) in [("cannot_start", UnavailableKind::CannotStart), ("not_ready", UnavailableKind::NotReady)] {
            descriptor["unavailableKind"] = json!(wire);
            let parsed: AdapterDescriptor = serde_json::from_value(descriptor.clone()).unwrap();
            assert_eq!(parsed.unavailable_kind, Some(kind));
            assert_eq!(serde_json::to_value(&parsed).unwrap()["unavailableKind"], json!(wire));
        }
    }

    #[test]
    fn a_health_document_from_an_older_daemon_parses_without_warnings() {
        let mut wire = serde_json::to_value(&HealthResult {
            ok: true,
            version: "0.1.0".into(),
            harnesses: Default::default(),
            database: "/data/bridge.db".into(),
            telemetry_database: "/data/bridge-telemetry.db".into(),
            snapshot_directory: "/data/history-snapshots".into(),
            snapshot_count: 0,
            snapshot_total_bytes: 0,
            adapters: vec![],
            warnings: vec![],
            deployment: DeploymentInfo::default(),
        })
        .unwrap();
        wire.as_object_mut().unwrap().remove("warnings");
        wire.as_object_mut().unwrap().remove("deployment");
        let parsed: HealthResult = serde_json::from_value(wire).unwrap();
        assert!(parsed.warnings.is_empty());
        assert_eq!(parsed.deployment, DeploymentInfo::default());
    }

    #[test]
    fn hidden_session_kinds_round_trip_and_match_the_const_list() {
        assert_eq!(HiddenSessionKind::ALL.len(), HIDDEN_SESSION_KINDS.len());
        for (variant, expected) in HiddenSessionKind::ALL.iter().zip(HIDDEN_SESSION_KINDS) {
            assert_eq!(variant.as_str(), expected);
            let encoded = serde_json::to_value(variant).unwrap();
            assert_eq!(encoded, json!(expected));
            assert_eq!(serde_json::from_value::<HiddenSessionKind>(encoded).unwrap(), *variant);
            assert!(is_hidden_session_kind(Some(expected)));
        }
        for visible in [
            None,
            Some(""),
            Some("direct"),
            Some("orchestrator"),
            Some("worker"),
            Some("harness_subagent"),
            Some("imported"),
        ] {
            assert!(!is_hidden_session_kind(visible), "{visible:?} must stay visible");
        }
    }
}
