use bridge_protocol::messages::{HarnessId, HarnessIdError, StoredHarnessId};
use serde::ser::Error as _;
use serde::{Deserialize, Serialize, Serializer};
use std::borrow::Cow;

pub(crate) fn serialize_js_safe_i64<S: Serializer>(
    value: &i64,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    if (-bridge_protocol::MAX_SAFE_INTEGER..=bridge_protocol::MAX_SAFE_INTEGER).contains(value) {
        serializer.serialize_i64(*value)
    } else {
        Err(S::Error::custom(
            "integer exceeds JavaScript's safe integer range",
        ))
    }
}

pub(crate) fn serialize_optional_js_safe_i64<S: Serializer>(
    value: &Option<i64>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Some(value)
            if !(-bridge_protocol::MAX_SAFE_INTEGER..=bridge_protocol::MAX_SAFE_INTEGER)
                .contains(value) =>
        {
            Err(S::Error::custom(
                "integer exceeds JavaScript's safe integer range",
            ))
        }
        Some(value) => serializer.serialize_some(value),
        None => serializer.serialize_none(),
    }
}

pub(crate) fn serialize_js_safe_usize<S: Serializer>(
    value: &usize,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    if (*value as u64) <= bridge_protocol::MAX_SAFE_INTEGER as u64 {
        serializer.serialize_u64(*value as u64)
    } else {
        Err(S::Error::custom(
            "integer exceeds JavaScript's safe integer range",
        ))
    }
}

pub const SEMANTIC_EVENT_SCHEMA_VERSION: i64 = 2;
pub const MIN_SUPPORTED_SEMANTIC_EVENT_SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum CapabilityTier {
    Fast,
    Standard,
    Strong,
}

impl CapabilityTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Standard => "standard",
            Self::Strong => "strong",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum RestorationMode {
    Hot,
    Native,
    NativeFork,
    CheckpointRestored,
    #[default]
    Fresh,
}

impl RestorationMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hot => "hot",
            Self::Native => "native",
            Self::NativeFork => "native_fork",
            Self::CheckpointRestored => "checkpoint_restored",
            Self::Fresh => "fresh",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ResumeEligibility {
    Native,
    CheckpointRestored,
    #[default]
    Fresh,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ContinuationFidelity {
    #[default]
    Native,
    ProjectedAtBoundary,
    ProjectedMidTurn,
}

impl ContinuationFidelity {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::ProjectedAtBoundary => "projected_at_boundary",
            Self::ProjectedMidTurn => "projected_mid_turn",
        }
    }
}

impl ResumeEligibility {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::CheckpointRestored => "checkpoint_restored",
            Self::Fresh => "fresh",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Harness {
    Claude,
    Codex,
    Cursor,
    Grok,
    OpenCode,
    Pi,
    Shell,
    Agent(HarnessId),
    Unknown(String),
}

impl Harness {
    pub fn id(&self) -> Cow<'static, str> {
        match self {
            Self::Claude => Cow::Borrowed("claude"),
            Self::Codex => Cow::Borrowed("codex"),
            Self::Cursor => Cow::Borrowed("cursor"),
            Self::Grok => Cow::Borrowed("grok"),
            Self::OpenCode => Cow::Borrowed("opencode"),
            Self::Pi => Cow::Borrowed("pi"),
            Self::Shell => Cow::Borrowed("shell"),
            Self::Agent(agent) => Cow::Owned(agent.as_str().to_owned()),
            Self::Unknown(raw) => Cow::Owned(raw.clone()),
        }
    }

    pub fn parse(value: &str) -> Result<Self, HarnessIdError> {
        HarnessId::parse(value).map(Self::from)
    }

    pub fn from_stored(value: &str) -> Self {
        Self::parse(value).unwrap_or_else(|_| Self::Unknown(value.to_owned()))
    }

    pub fn label(&self) -> Cow<'static, str> {
        match self {
            Self::Claude => Cow::Borrowed("Claude"),
            Self::Codex => Cow::Borrowed("Codex"),
            Self::Cursor => Cow::Borrowed("Cursor"),
            Self::Grok => Cow::Borrowed("Grok Build"),
            Self::OpenCode => Cow::Borrowed("OpenCode"),
            Self::Pi => Cow::Borrowed("Pi"),
            Self::Shell => Cow::Borrowed("Shell"),
            Self::Agent(agent) => Cow::Owned(agent.as_str().to_owned()),
            Self::Unknown(raw) => Cow::Owned(raw.clone()),
        }
    }
}

impl From<HarnessId> for Harness {
    fn from(id: HarnessId) -> Self {
        match id.as_str() {
            "claude" => Self::Claude,
            "codex" => Self::Codex,
            "cursor" => Self::Cursor,
            "grok" => Self::Grok,
            "opencode" => Self::OpenCode,
            "pi" => Self::Pi,
            "shell" => Self::Shell,
            _ => Self::Agent(id),
        }
    }
}

impl TryFrom<&Harness> for HarnessId {
    type Error = HarnessIdError;

    fn try_from(harness: &Harness) -> Result<Self, Self::Error> {
        HarnessId::parse(&harness.id())
    }
}

impl From<&Harness> for StoredHarnessId {
    fn from(harness: &Harness) -> Self {
        StoredHarnessId::new(harness.id().into_owned())
    }
}

impl Serialize for Harness {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.id())
    }
}

impl<'de> Deserialize<'de> for Harness {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::parse(&String::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub project_id: Option<String>,
    pub city: Option<String>,
    pub title: String,
    pub branch: Option<String>,
    pub path: Option<String>,
    pub status: SessionStatus,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub dirty_files: i64,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub additions: i64,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub deletions: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub speed_tiers: Vec<SpeedTier>,
    pub default_for_tier: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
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

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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
        Self::curated()
    }
}

impl ModelCatalogDiagnostics {
    pub fn curated() -> Self {
        Self {
            source: ModelCatalogSource::CuratedFallback,
            fetched_at: None,
            expires_at: None,
            stale: false,
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxMode {
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

impl SandboxMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::WorkspaceWrite => "workspace_write",
            Self::DangerFullAccess => "danger_full_access",
        }
    }

    pub const ALL: [Self; 3] = [Self::ReadOnly, Self::WorkspaceWrite, Self::DangerFullAccess];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthState {
    SignedIn,
    SignedOut,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnavailableKind {
    CannotStart,
    NotReady,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_kind: Option<UnavailableKind>,
    pub models: Vec<ModelOption>,
    pub default_model: Option<String>,
    #[serde(default)]
    pub model_catalog: ModelCatalogDiagnostics,
}

impl AdapterDescriptor {
    pub fn supports_sandbox(&self, mode: SandboxMode) -> bool {
        self.sandbox_modes.is_empty() || self.sandbox_modes.contains(&mode)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub workspace_id: Option<String>,
    pub harness: Harness,
    pub label: String,
    pub status: SessionStatus,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub context_percent: Option<i64>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub usage_percent: Option<i64>,
    pub metric_source: String,
    pub provider_session_id: Option<String>,
    pub active_turn_id: Option<String>,
    pub model: Option<String>,
    pub requested_tier: Option<CapabilityTier>,
    pub effort: Option<String>,
    pub parent_session_id: Option<String>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub depth: Option<i64>,
    pub restoration_mode: RestorationMode,
    pub continuation_fidelity: ContinuationFidelity,
    pub title: Option<String>,
    pub kind: String,
    pub cwd: Option<String>,
    pub fork_parent_session_id: Option<String>,
    pub fork_parent_entry_id: Option<String>,
    pub account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub title_ladder: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<crate::session_interruption::ServedStopReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_mode: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_run_state: Option<bridge_protocol::messages::AutoRunState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_non_interactive: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_tasks: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incognito: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeEvent {
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub id: i64,
    pub source: String,
    pub kind: String,
    pub entity_id: String,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeState {
    pub projects: Vec<Project>,
    pub workspaces: Vec<Workspace>,
    pub sessions: Vec<Session>,
    pub events: Vec<BridgeEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEvent {
    pub id: i64,
    pub session_id: String,
    pub sequence: i64,
    pub protocol_version: i64,
    pub kind: String,
    pub item_id: Option<String>,
    pub role: Option<String>,
    pub status: Option<String>,
    pub title: Option<String>,
    pub text: Option<String>,
    pub data: serde_json::Value,
    pub provider_meta: serde_json::Value,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionEntry {
    pub id: String,
    pub session_id: String,
    pub parent_entry_id: Option<String>,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub sequence: i64,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub semantic_schema_version: i64,
    pub kind: String,
    pub payload: serde_json::Value,
    pub provider_event_id: Option<String>,
    pub context_visibility: String,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub token_estimate: Option<i64>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionHead {
    pub session_id: String,
    pub active_entry_id: Option<String>,
    pub native_provider_session_id: Option<String>,
    pub restoration_mode: RestorationMode,
    pub resume_eligibility: ResumeEligibility,
    pub latest_checkpoint_entry_id: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerLease {
    pub session_id: String,
    pub workspace_id: String,
    pub role: String,
    pub capability_tier: String,
    pub task_family: String,
    pub owned_paths: serde_json::Value,
    pub write_mode: String,
    pub lease_status: String,
    pub expires_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerRuntimeRecord {
    pub session_id: String,
    pub parent_session_id: String,
    pub lifecycle_state: String,
    pub task_family: String,
    pub compatibility_key: String,
    pub result_status: String,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub retry_count: i64,
    pub warm_until: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub last_result: Option<serde_json::Value>,
    pub last_activity_at: Option<String>,
    #[serde(default)]
    pub waiting_since: Option<String>,
    #[serde(default)]
    pub waiting_reason: Option<String>,
    #[serde(default)]
    pub progress_summary: Option<String>,
    #[serde(default)]
    pub failure_class: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueuedWorkerRequest {
    pub id: String,
    pub parent_session_id: String,
    pub workspace_id: String,
    pub turn_id: String,
    pub request: serde_json::Value,
    pub actual_model: String,
    pub queue_status: String,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub sequence: i64,
    pub dispatched_session_id: Option<String>,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub attempt_count: i64,
    pub expires_at: String,
    pub blocked_at: Option<String>,
    pub claimed_at: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutboxMessage {
    pub id: String,
    pub destination: String,
    pub event_type: String,
    pub payload: serde_json::Value,
    pub idempotency_key: String,
    pub status: String,
    pub attempt_count: i64,
    pub next_attempt_at: String,
    pub last_error: Option<String>,
    pub created_at: String,
    pub delivered_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerRow {
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub id: i64,
    pub workspace_id: String,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub input_tokens: Option<i64>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub output_tokens: Option<i64>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub cache_read_tokens: Option<i64>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub cache_write_tokens: Option<i64>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub uncached_input_tokens: Option<i64>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub context_percent: Option<i64>,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub capability_units: i64,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub runtime_ms: Option<i64>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub cost_microusd: Option<i64>,
    pub cost_source: Option<String>,
    pub stable_prefix_id: Option<String>,
    pub stable_prefix_hash: Option<String>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub prompt_schema_version: Option<i64>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub prefix_token_estimate: Option<i64>,
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    pub model: Option<String>,
    pub role: Option<String>,
    pub task_family: Option<String>,
    pub restoration_mode: Option<String>,
    pub cross_harness_reuse: Option<String>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub reasoning_tokens: Option<i64>,
    pub serving_model: Option<String>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub context_window_tokens: Option<i64>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub context_used_tokens: Option<i64>,
    pub provider_record_id: Option<String>,
    #[serde(serialize_with = "serialize_optional_js_safe_i64")]
    pub cache_savings_microusd: Option<i64>,
    pub source: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptCompilationRecord {
    pub id: i64,
    pub session_id: String,
    pub turn_id: Option<String>,
    pub prefix_id: String,
    pub prefix_hash: String,
    pub schema_version: i64,
    pub prefix_bytes: i64,
    pub prefix_token_estimate: i64,
    pub harness: String,
    pub model: Option<String>,
    pub role: String,
    pub task_family: String,
    pub restoration_mode: String,
    pub cross_harness_reuse: String,
    pub created_at: String,
    pub sections_json: Option<String>,
    pub stable_bytes: Option<i64>,
    pub variable_bytes: Option<i64>,
    pub stable_token_estimate: Option<i64>,
    pub variable_token_estimate: Option<i64>,
    pub token_estimate_source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PolicyLimits {
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub max_workers_per_turn: i64,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub max_strong_workers_per_turn: i64,
    #[serde(serialize_with = "serialize_js_safe_i64")]
    pub max_capability_units_per_turn: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionForestSnapshot {
    pub session_id: String,
    pub entries: Vec<SessionEntry>,
    #[serde(default)]
    pub active_process_entries: Vec<SessionEntry>,
    pub head: Option<SessionHead>,
    pub leaves: Vec<SessionEntry>,
    pub worker_leases: Vec<WorkerLease>,
    pub worker_runtimes: Vec<WorkerRuntimeRecord>,
    pub worker_queue: Vec<QueuedWorkerRequest>,
    pub usage: Vec<UsageLedgerRow>,
    pub reasons: Vec<BridgeEvent>,
    pub policy_limits: PolicyLimits,
    pub repository_divergence: RepositoryDivergence,
    pub completion: Option<crate::completion::CompletionSummary>,
    pub entry_window: SessionEntryWindowSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EarlierSessionEntries {
    pub entries: Vec<SessionEntry>,
    pub has_more: bool,
    pub trimmed_payloads: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEntryWindowSummary {
    pub returned: i64,
    pub total: i64,
    pub trimmed_payloads: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryDivergence {
    pub status: String,
    pub selected_state: Option<serde_json::Value>,
    pub current_state: serde_json::Value,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Serialize)]
    struct SnapshotNumbers {
        #[serde(serialize_with = "serialize_js_safe_i64")]
        signed: i64,
        #[serde(serialize_with = "serialize_optional_js_safe_i64")]
        optional: Option<i64>,
        #[serde(serialize_with = "serialize_js_safe_usize")]
        count: usize,
    }

    #[test]
    fn snapshot_serialization_rejects_javascript_unsafe_integers() {
        let safe = SnapshotNumbers {
            signed: bridge_protocol::MAX_SAFE_INTEGER,
            optional: Some(-bridge_protocol::MAX_SAFE_INTEGER),
            count: 3,
        };
        assert!(serde_json::to_value(safe).is_ok());

        for unsafe_number in [
            bridge_protocol::MAX_SAFE_INTEGER + 1,
            -(bridge_protocol::MAX_SAFE_INTEGER + 1),
        ] {
            let value = SnapshotNumbers {
                signed: unsafe_number,
                optional: None,
                count: 0,
            };
            let error = serde_json::to_value(value).unwrap_err();
            assert!(error.to_string().contains("safe integer"), "{error}");
        }

        let value = SnapshotNumbers {
            signed: 0,
            optional: Some(bridge_protocol::MAX_SAFE_INTEGER + 1),
            count: 0,
        };
        let error = serde_json::to_value(value).unwrap_err();
        assert!(error.to_string().contains("safe integer"), "{error}");

        if usize::BITS > 53 {
            let value = SnapshotNumbers {
                signed: 0,
                optional: None,
                count: bridge_protocol::MAX_SAFE_INTEGER as usize + 1,
            };
            let error = serde_json::to_value(value).unwrap_err();
            assert!(error.to_string().contains("safe integer"), "{error}");
        }
    }
}
