use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

use super::common::{HarnessId, JsSafeI64, JsSafeU64};
use super::forest::{SessionEntry, SessionForestSnapshot};
use super::state::{BridgeState, Session};

pub const DEFAULT_REPLAY_EVENT_LIMIT: u32 = 500;
pub const MAX_REPLAY_EVENT_LIMIT: u32 = 1_000;

pub const DEFAULT_LIST_SESSIONS_LIMIT: u32 = 50;
pub const MAX_LIST_SESSIONS_LIMIT: u32 = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetSessionParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionResult {
    pub session: Option<Session>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListSessionsParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_archived: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSessionsResult {
    pub sessions: Vec<Session>,
    pub total: JsSafeI64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

pub const MAX_CONTEXT_BREAKDOWN_SEGMENTS: u32 = 64;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionForestParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

pub const DEFAULT_EARLIER_ENTRIES_LIMIT: u32 = 400;
pub const MAX_EARLIER_ENTRIES_LIMIT: u32 = 1_500;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetEarlierEntriesParams {
    pub session_id: String,
    pub before_entry_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 1_500))]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetEarlierEntriesResult {
    pub entries: Vec<SessionEntry>,
    pub has_more: bool,
    pub trimmed_payloads: JsSafeI64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetSessionForestDigestParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionForestDigestResult {
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetContextBreakdownParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetContextBreakdownDigestParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownDigestResult {
    pub digest: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextBreakdownOrigin {
    Conversation,
    PromptCompilation,
    AdapterInventory,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextBreakdownState {
    Reported,
    Measured,
    Estimated,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownSegment {
    pub origin: ContextBreakdownOrigin,
    pub segment_class: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub names: Vec<String>,
    pub state: ContextBreakdownState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<i64>,
    pub capped: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownTotals {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<i64>,
    pub unavailable_sources: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownConversation {
    pub entry_count: u32,
    pub rendered_entry_count: u32,
    pub token_estimate: i64,
    pub context_pressure: i64,
    pub context_window_tokens: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restoration_boundary_entry_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownDelta {
    pub boundary_entry_id: String,
    pub first_retained_entry_id: String,
    pub source_agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub tokens_before: i64,
    pub current_token_estimate: i64,
    pub growth_tokens: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownResult {
    pub session_id: String,
    pub segments: Vec<ContextBreakdownSegment>,
    pub totals: ContextBreakdownTotals,
    pub conversation: ContextBreakdownConversation,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction_delta: Option<ContextBreakdownDelta>,
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetContextWindowsParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextReadingState {
    Reported,
    Measured,
    Estimated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextWindowRole {
    Chat,
    Orchestrator,
    Worker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextSegmentKind {
    Used,
    Free,
    Buffer,
    Deferred,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextCompactionOwner {
    Harness,
    Bridge,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindowSegment {
    pub name: String,
    pub tokens: i64,
    pub kind: ContextSegmentKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindowConsumer {
    pub label: String,
    pub tokens: i64,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindowForecast {
    pub growth_per_turn: i64,
    pub turns_remaining: i64,
    pub samples: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindowReading {
    pub used_tokens: i64,
    pub window_tokens: i64,
    pub percent: i64,
    pub state: ContextReadingState,
    pub source: String,
    pub observed_at: String,
    pub turn_id: Option<String>,
    pub auto_compact_tokens: Option<i64>,
    pub compaction_owner: ContextCompactionOwner,
    pub segments: Vec<ContextWindowSegment>,
    pub consumers: Vec<ContextWindowConsumer>,
    pub forecast: Option<ContextWindowForecast>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindow {
    pub session_id: String,
    pub label: String,
    pub kind: String,
    pub role: ContextWindowRole,
    pub harness: String,
    pub model: Option<String>,
    pub status: String,
    pub depth: i64,
    pub current: Option<ContextWindowReading>,
    pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EarlierContextWindow {
    pub harness: String,
    pub model: Option<String>,
    pub used_tokens: i64,
    pub window_tokens: i64,
    pub percent: i64,
    pub state: ContextReadingState,
    pub observed_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBridgeContribution {
    pub stable_tokens: Option<i64>,
    pub variable_tokens: Option<i64>,
    pub method: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindowsResult {
    pub session_id: String,
    pub windows: Vec<ContextWindow>,
    pub earlier: Vec<EarlierContextWindow>,
    pub bridge: Option<ContextBridgeContribution>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActivateSessionEntryParams {
    pub session_id: String,
    pub entry_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateChatParams {
    pub harness: HarnessId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_mode: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateChatIdParams {
    pub harness: HarnessId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateChatIdResult {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateAsideChatParams {
    pub source_session_id: String,
    pub harness: HarnessId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateAsideChatResult {
    pub state: BridgeState,
    pub source_session_id: String,
    pub session_id: String,
    pub handoff_status: String,
    pub fidelity: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForkSessionParams {
    pub session_id: String,
    pub entry_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<HarnessId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub worktree_policy: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForkSessionResult {
    pub state: BridgeState,
    pub session_id: String,
    pub snapshot: SessionForestSnapshot,
    pub fidelity: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolveReferenceParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[schemars(rename_all = "snake_case")]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ResolveReferenceResult {
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
        label: String,
        harness: String,
        #[serde(rename = "workspaceId")]
        workspace_id: Option<String>,
        #[serde(rename = "parentSessionId")]
        parent_session_id: Option<String>,
        depth: i64,
        #[serde(rename = "restorationMode")]
        restoration_mode: String,
        #[serde(rename = "continuationFidelity")]
        continuation_fidelity: String,
        #[serde(rename = "activeEntryId")]
        active_entry_id: Option<String>,
        #[serde(rename = "latestCheckpointEntryId")]
        latest_checkpoint_entry_id: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: Option<String>,
        authorized: bool,
    },
    Entry {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "entryId")]
        entry_id: String,
        #[serde(rename = "entryKind")]
        entry_kind: String,
        sequence: i64,
        summary: String,
        #[serde(rename = "createdAt")]
        created_at: String,
        authorized: bool,
    },
    Unknown {
        authorized: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkspaceSessionParams {
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub create_worktree: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<WorkspaceSessionKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<HarnessId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_mode: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceSessionKind {
    Orchestrator,
    Direct,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutoPlanProposal {
    pub plan_id: String,
    pub summary: String,
    pub steps: Vec<String>,
    pub goal_spec: super::auto::AutoGoalSpec,
    pub revision: u32,
    pub execution_mode: WorkspaceSessionKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApproveAutoPlanParams {
    pub session_id: String,
    pub plan_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviseAutoPlanParams {
    pub session_id: String,
    pub plan_id: String,
    pub feedback: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec: Option<super::auto::AutoGoalSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelAutoRunParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutoRunActionResult {
    pub session: Session,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposal: Option<AutoPlanProposal>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateChatModelParams {
    pub session_id: String,
    pub harness: HarnessId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CarrySessionHandoffParams {
    pub target_session_id: String,
    pub source_session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CarrySessionHandoffResult {
    pub carried: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReplaySessionEventsParams {
    pub session_id: String,
    #[schemars(range(min = 0))]
    pub after_sequence: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 1_000))]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tail: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum StructuredJson {
    Object(BTreeMap<String, Value>),
    Array(Vec<Value>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReplaySessionEvent {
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
    pub data: StructuredJson,
    pub provider_meta: Value,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct ReplaySessionEventsResult(pub Vec<ReplaySessionEvent>);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StartSessionParams {
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<HarnessId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StartChatParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartChatSessionParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StartChatSessionResult {
    pub session: Session,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordClientLatencyParams {
    pub session_id: String,
    pub flow: String,
    pub steps: Vec<ClientLatencyStep>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClientLatencyStep {
    pub name: String,
    pub at_ms: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrepareTurnParams {
    pub session_id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnParams {
    pub session_id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnImage {
    pub media_type: String,
    pub base64_data: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitInputParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turn_input: Option<ActiveTurnInput>,
    pub session_id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<TurnImage>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ActiveTurnInput { Steer, Queue }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum InputDisposition {
    StartedNewTurn,
    SteeredActiveTurn,
    QueuedForPhaseBoundary,
}

impl InputDisposition {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::StartedNewTurn => "startedNewTurn",
            Self::SteeredActiveTurn => "steeredActiveTurn",
            Self::QueuedForPhaseBoundary => "queuedForPhaseBoundary",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubmitInputResult {
    pub disposition: InputDisposition,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_input_id: Option<String>,
    pub interceptions: Vec<SecretInterception>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DispatchAgentShortcutParams {
    pub session_id: String,
    pub token: String,
    pub objective: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AgentShortcutDisposition {
    Launched,
    Queued,
    AwaitingApproval,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DispatchAgentShortcutResult {
    pub disposition: AgentShortcutDisposition,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_session_id: Option<String>,
    pub agent_id: String,
    pub agent_name: String,
    pub role: String,
    pub interceptions: Vec<SecretInterception>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopSessionParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InterruptTurnParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunShellCommandParams {
    pub session_id: String,
    pub command: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunShellCommandResult {
    pub item_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopShellCommandParams {
    pub session_id: String,
    pub item_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopShellCommandResult {
    pub stopped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopBackgroundTaskParams {
    pub session_id: String,
    pub item_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopBackgroundTaskResult {
    pub stopped: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetryWorkerTaskParams {
    pub child_session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompactSessionParams {
    pub session_id: String,
}

pub const DEFAULT_RECALL_HIT_LIMIT: u32 = 20;
pub const MAX_RECALL_HIT_LIMIT: u32 = 50;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchSessionEntriesParams {
    pub session_id: String,
    pub query: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 50))]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptExportScope {
    ActiveBranch,
    Forest,
}

impl Default for TranscriptExportScope {
    fn default() -> Self {
        Self::Forest
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportSessionTranscriptParams {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<TranscriptExportScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExportSessionTranscriptResult {
    pub session_id: String,
    pub path: String,
    pub scope: TranscriptExportScope,
    pub schema_version: JsSafeU64,
    pub line_count: JsSafeU64,
    pub entry_count: JsSafeU64,
    pub bytes: JsSafeU64,
    pub digest: String,
    pub exported_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecallHit {
    pub entry_id: String,
    pub kind: String,
    pub sequence: i64,
    pub snippet: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchSessionEntriesResult {
    pub session_id: String,
    pub query: String,
    pub hits: Vec<SessionRecallHit>,
    #[serde(default)]
    pub offset: u32,
    #[serde(default)]
    pub has_more: bool,
}

pub const DEFAULT_CHAT_SEARCH_LIMIT: u32 = 4;
pub const MAX_CHAT_SEARCH_LIMIT: u32 = 8;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchChatsParams {
    pub query: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 8))]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deep: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ChatSearchStage {
    Index,
    Model,
    IndexFallback,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatSearchHit {
    pub session_id: String,
    pub title: String,
    pub harness: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_title: Option<String>,
    pub last_active_at: String,
    pub match_count: u32,
    pub snippet: String,
    pub score: f64,
    pub why: String,
    pub archived: bool,
    pub ended: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchChatsResult {
    pub query: String,
    pub hits: Vec<ChatSearchHit>,
    pub stage: ChatSearchStage,
    pub confident: bool,
    pub deep_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub terms: Vec<String>,
    pub elapsed_ms: u32,
    pub model_tokens: u32,
    pub tool_calls: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecretInterception {
    pub reference: String,
    pub detector: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedTurn {
    pub text: String,
    pub interceptions: Vec<SecretInterception>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    #[test]
    fn replay_result_accepts_array_event_data() {
        let result = ReplaySessionEventsResult(vec![ReplaySessionEvent {
            id: 1,
            session_id: "s".into(),
            sequence: 1,
            protocol_version: 1,
            kind: "tool.completed".into(),
            item_id: Some("tool-1".into()),
            role: Some("tool".into()),
            status: Some("completed".into()),
            title: None,
            text: None,
            data: StructuredJson::Array(vec![json!({"line": 1})]),
            provider_meta: json!({"adapter": "codex"}),
            created_at: "now".into(),
        }]);
        assert_eq!(serde_json::to_value(&result).unwrap()[0]["data"][0]["line"], 1);
        assert_eq!(round_trip(&result), result);
    }

    #[test]
    fn context_breakdown_payloads_round_trip_and_reject_unknown_fields() {
        let params = GetContextBreakdownParams { session_id: "s-1".into() };
        assert_eq!(
            serde_json::to_value(&params).unwrap(),
            json!({"sessionId": "s-1"})
        );
        assert_eq!(round_trip(&params), params);
        assert!(serde_json::from_value::<GetContextBreakdownParams>(json!({
            "sessionId": "s-1",
            "session_id": "s-1"
        }))
        .is_err());

        let digest_params = GetContextBreakdownDigestParams { session_id: "s-1".into() };
        assert_eq!(round_trip(&digest_params), digest_params);

        let segment = ContextBreakdownSegment {
            origin: ContextBreakdownOrigin::AdapterInventory,
            segment_class: "toolSchemas".into(),
            names: vec!["shell".into()],
            state: ContextBreakdownState::Estimated,
            method: Some("catalog".into()),
            reason: None,
            item_count: Some(12),
            bytes: None,
            tokens: Some(340),
            capped: false,
        };
        let wire = serde_json::to_value(&segment).unwrap();
        assert_eq!(wire["state"], "estimated");
        assert_eq!(wire["origin"], "adapterInventory");
        assert!(wire.get("bytes").is_none(), "absent units stay off the wire");
        assert_eq!(round_trip(&segment), segment);

        let unavailable = ContextBreakdownSegment {
            names: Vec::new(),
            state: ContextBreakdownState::Unavailable,
            reason: Some("no prompt compilation recorded".into()),
            method: None,
            ..segment.clone()
        };
        assert_eq!(
            serde_json::to_value(&unavailable).unwrap()["reason"],
            "no prompt compilation recorded"
        );

        let result = ContextBreakdownResult {
            session_id: "s-1".into(),
            segments: vec![segment],
            totals: ContextBreakdownTotals {
                item_count: Some(12),
                bytes: None,
                tokens: Some(340),
                unavailable_sources: 1,
            },
            conversation: ContextBreakdownConversation {
                entry_count: 7,
                rendered_entry_count: 5,
                token_estimate: 900,
                context_pressure: 3,
                context_window_tokens: 128_000,
                model: Some("stub-standard".into()),
                effort: None,
                restoration_boundary_entry_id: None,
            },
            compaction_delta: Some(ContextBreakdownDelta {
                boundary_entry_id: "b-1".into(),
                first_retained_entry_id: "r-1".into(),
                source_agent: "orchestrator".into(),
                reason: Some("manual".into()),
                tokens_before: 500,
                current_token_estimate: 900,
                growth_tokens: 400,
            }),
            digest: "v1:test".into(),
        };
        let wire = serde_json::to_value(&result).unwrap();
        assert_eq!(wire["compactionDelta"]["tokensBefore"], 500);
        assert_eq!(wire["conversation"]["contextWindowTokens"], 128_000);
        assert_eq!(round_trip(&result), result);
    }

    #[test]
    fn context_breakdown_segment_cap_constant_is_stable() {
        assert_eq!(MAX_CONTEXT_BREAKDOWN_SEGMENTS, 64);
    }

    #[test]
    fn session_params_round_trip_and_omit_absent_options() {
        let create = CreateChatParams { harness: HarnessId::parse("codex").unwrap(), model: None, title: None, purpose: None, auto_mode: None };
        let wire = serde_json::to_value(&create).unwrap();
        assert_eq!(wire, json!({"harness": "codex"}), "absent options stay off the wire");
        assert_eq!(round_trip(&create), create);

        for level in ["max", "ultra"] {
            let value = json!({"sessionId":"s-1", "harness":"codex", "model":"live-model", "effort":level});
            let params: UpdateChatModelParams = serde_json::from_value(value.clone()).unwrap();
            assert_eq!(serde_json::to_value(params).unwrap(), value);
        }
        let update = UpdateChatModelParams {
            session_id: "s-1".into(),
            harness: HarnessId::parse("opencode").unwrap(),
            model: Some("kimi-k2.5".into()),
            effort: Some("high".into()),
            account: None,
            speed: None,
        };
        let wire = serde_json::to_value(&update).unwrap();
        assert_eq!(
            wire,
            json!({"sessionId": "s-1", "harness": "opencode", "model": "kimi-k2.5", "effort": "high"})
        );
        assert_eq!(round_trip(&update), update);
        let personal = UpdateChatModelParams { harness: HarnessId::parse("claude").unwrap(), account: Some("personal".into()), ..update };
        assert_eq!(
            serde_json::to_value(&personal).unwrap(),
            json!({"sessionId": "s-1", "harness": "claude", "model": "kimi-k2.5", "effort": "high", "account": "personal"})
        );
        assert_eq!(round_trip(&personal), personal);

        let session = CreateWorkspaceSessionParams {
            workspace_id: "w-1".into(),
            create_worktree: Some(true),
            kind: None,
            harness: None,
            model: None,
            auto_mode: None,
        };
        assert_eq!(
            serde_json::to_value(&session).unwrap(),
            json!({"workspaceId": "w-1", "createWorktree": true})
        );
        let direct = CreateWorkspaceSessionParams {
            workspace_id: "w-1".into(),
            create_worktree: None,
            kind: Some(WorkspaceSessionKind::Direct),
            harness: Some(HarnessId::parse("codex").unwrap()),
            model: Some("gpt-5".into()),
            auto_mode: None,
        };
        assert_eq!(serde_json::to_value(&direct).unwrap(), json!({"workspaceId": "w-1", "kind": "direct", "harness": "codex", "model": "gpt-5"}));
        assert_eq!(round_trip(&direct), direct);
        let auto = CreateWorkspaceSessionParams { auto_mode: Some(true), ..direct };
        assert_eq!(serde_json::to_value(&auto).unwrap()["autoMode"], json!(true));
        assert_eq!(round_trip(&auto), auto);
        let proposal = AutoPlanProposal {
            plan_id: "plan-1".into(),
            summary: "Add feature".into(),
            steps: vec!["Inspect files".into(), "Write code".into()],
            goal_spec: crate::messages::AutoGoalSpec {
                goal_kind: crate::messages::AutoGoalKind::CodeChange,
                deliverables: vec![crate::messages::AutoDeliverable {
                    id: "branch".into(),
                    kind: crate::messages::DeliverableKind::Branch,
                    path: None,
                    in_git: true,
                }],
                evidence: vec![crate::messages::AutoEvidenceRequest {
                    id: "tests".into(),
                    criterion: "Run tests".into(),
                    kinds: vec![crate::messages::EvidenceKind::TestReport],
                    hint: None,
                }],
                resources: crate::messages::AutoResourceRequest::default(),
            },
            revision: 1,
            execution_mode: WorkspaceSessionKind::Direct,
        };
        let proposal_wire = serde_json::to_value(&proposal).unwrap();
        assert!(proposal_wire.get("verificationChecklist").is_none());
        assert_eq!(proposal_wire["goalSpec"]["goalKind"], json!("code_change"));
        assert_eq!(round_trip(&proposal), proposal);
        assert_eq!(
            round_trip(&ApproveAutoPlanParams { session_id: "s-1".into(), plan_id: "plan-1".into() }),
            ApproveAutoPlanParams { session_id: "s-1".into(), plan_id: "plan-1".into() }
        );
        assert_eq!(
            round_trip(&ReviseAutoPlanParams {
                session_id: "s-1".into(),
                plan_id: "plan-1".into(),
                feedback: "Add unit test".into(),
                goal_spec: None,
            }),
            ReviseAutoPlanParams {
                session_id: "s-1".into(),
                plan_id: "plan-1".into(),
                feedback: "Add unit test".into(),
                goal_spec: None,
            }
        );
        assert_eq!(
            round_trip(&CancelAutoRunParams { session_id: "s-1".into() }),
            CancelAutoRunParams { session_id: "s-1".into() }
        );
        assert!(serde_json::from_value::<CreateWorkspaceSessionParams>(json!({"workspaceId": "w-1", "kind": "worker"})).is_err());
        let activate =
            ActivateSessionEntryParams { session_id: "s-1".into(), entry_id: "e-9".into() };
        assert_eq!(round_trip(&activate), activate);
        let forest = GetSessionForestParams { session_id: "s-1".into(), limit: None };
        assert_eq!(round_trip(&forest), forest);
        assert_eq!(serde_json::to_value(&forest).unwrap(), json!({"sessionId": "s-1"}));
        let page = GetSessionForestParams { session_id: "s-1".into(), limit: Some(160) };
        assert_eq!(round_trip(&page), page);
        assert_eq!(
            serde_json::from_value::<GetSessionForestParams>(json!({"sessionId": "s-1", "limit": 160})).unwrap(),
            page
        );

        let start = StartSessionParams {
            workspace_id: "w-1".into(),
            harness: Some(HarnessId::parse("claude").unwrap()),
            model: None,
        };
        assert_eq!(
            serde_json::to_value(&start).unwrap(),
            json!({"workspaceId": "w-1", "harness": "claude"})
        );
        let submit = SubmitInputParams {
            active_turn_input: None,
            session_id: "s-1".into(),
            text: "steer left".into(),
            attachments: None,
        };
        assert_eq!(
            serde_json::to_value(&submit).unwrap(),
            json!({"sessionId": "s-1", "text": "steer left"}),
            "empty attachments stay off the wire"
        );
        assert_eq!(round_trip(&submit), submit);
        for preference in [ActiveTurnInput::Steer, ActiveTurnInput::Queue] {
            let preferred = SubmitInputParams { active_turn_input: Some(preference), ..submit.clone() };
            assert_eq!(round_trip(&preferred), preferred);
        }
        assert!(serde_json::from_value::<SubmitInputParams>(json!({
            "sessionId": "s-1", "text": "hi", "activeTurnInput": "invalid"
        })).is_err());
        let with_image = SubmitInputParams {
            active_turn_input: None,
            session_id: "s-1".into(),
            text: "what is this?".into(),
            attachments: Some(vec![TurnImage { media_type: "image/png".into(), base64_data: "iVBORw0".into() }]),
        };
        assert_eq!(
            serde_json::to_value(&with_image).unwrap(),
            json!({
                "sessionId": "s-1",
                "text": "what is this?",
                "attachments": [{"mediaType": "image/png", "base64Data": "iVBORw0"}]
            })
        );
        assert_eq!(round_trip(&with_image), with_image);
        let turn = SendTurnParams { session_id: "s-1".into(), text: "ship it".into() };
        assert_eq!(
            serde_json::to_value(&turn).unwrap(),
            json!({"sessionId": "s-1", "text": "ship it"})
        );
        for params in [
            serde_json::to_value(PrepareTurnParams {
                session_id: "s".into(),
                text: "t".into(),
            })
            .unwrap(),
            serde_json::to_value(StartChatParams { session_id: "s".into() }).unwrap(),
            serde_json::to_value(StopSessionParams { session_id: "s".into() }).unwrap(),
        ] {
            assert_eq!(params["sessionId"], json!("s"));
        }
    }

    #[test]
    fn submit_input_dispositions_are_a_closed_set() {
        for (disposition, wire) in [
            (InputDisposition::StartedNewTurn, "startedNewTurn"),
            (InputDisposition::SteeredActiveTurn, "steeredActiveTurn"),
            (InputDisposition::QueuedForPhaseBoundary, "queuedForPhaseBoundary"),
        ] {
            assert_eq!(serde_json::to_value(disposition).unwrap(), json!(wire));
            assert_eq!(disposition.as_str(), wire);
        }
        assert!(serde_json::from_value::<InputDisposition>(json!("queued")).is_err());
        assert!(serde_json::from_value::<InputDisposition>(json!("started_new_turn")).is_err());

        let queued = SubmitInputResult {
            disposition: InputDisposition::QueuedForPhaseBoundary,
            queued_input_id: Some("q-1".into()),
            interceptions: vec![SecretInterception {
                reference: "bridge-secret://1".into(),
                detector: "openai_api_key".into(),
            }],
        };
        assert_eq!(
            serde_json::to_value(&queued).unwrap()["disposition"],
            json!("queuedForPhaseBoundary")
        );
        assert_eq!(round_trip(&queued), queued);

        let steered = SubmitInputResult {
            disposition: InputDisposition::SteeredActiveTurn,
            queued_input_id: None,
            interceptions: Vec::new(),
        };
        let wire = serde_json::to_value(&steered).unwrap();
        assert_eq!(
            wire,
            json!({"disposition": "steeredActiveTurn", "interceptions": []}),
            "an absent queue id stays off the wire"
        );
        assert_eq!(round_trip(&steered), steered);
    }

    #[test]
    fn params_reject_payloads_missing_their_required_fields() {
        assert!(serde_json::from_value::<GetSessionForestParams>(json!({})).is_err());
        assert!(
            serde_json::from_value::<ActivateSessionEntryParams>(json!({"sessionId": "s"}))
                .is_err()
        );
        assert!(serde_json::from_value::<CreateChatParams>(json!({})).is_err());
        assert!(serde_json::from_value::<CreateChatParams>(json!({"harness": "cursor"})).is_ok());
        assert!(
            serde_json::from_value::<CreateChatParams>(json!({"harness": "Cursor"})).is_err(),
            "malformed harness ids must be rejected"
        );
        assert!(serde_json::from_value::<CreateWorkspaceSessionParams>(json!({})).is_err());
        assert!(serde_json::from_value::<UpdateChatModelParams>(json!({"sessionId": "s"})).is_err());
        assert!(serde_json::from_value::<InterruptTurnParams>(json!({})).is_err());
        assert!(serde_json::from_value::<RetryWorkerTaskParams>(json!({})).is_err());
        assert!(
            serde_json::from_value::<RetryWorkerTaskParams>(json!({"sessionId": "s"})).is_err(),
            "a retry names the worker, not the session asking"
        );
        assert_eq!(
            serde_json::to_value(RetryWorkerTaskParams { child_session_id: "w-1".into() }).unwrap(),
            json!({"childSessionId": "w-1"})
        );
        assert!(serde_json::from_value::<StartSessionParams>(json!({})).is_err());
        assert!(serde_json::from_value::<StartChatParams>(json!({})).is_err());
        assert!(serde_json::from_value::<StopSessionParams>(json!({})).is_err());
        assert!(
            serde_json::from_value::<PrepareTurnParams>(json!({"sessionId": "s"})).is_err(),
            "text is required"
        );
        assert!(
            serde_json::from_value::<SendTurnParams>(json!({"sessionId": "s"})).is_err(),
            "text is required"
        );
        assert!(
            serde_json::from_value::<SubmitInputParams>(json!({"sessionId": "s"})).is_err(),
            "text is required"
        );
        let no_attachments =
            serde_json::from_value::<SubmitInputParams>(json!({"sessionId": "s", "text": "hi"}))
                .expect("older clients omit attachments");
        assert!(no_attachments.attachments.is_none());
        let empty_attachments = serde_json::from_value::<SubmitInputParams>(json!(
            {"sessionId": "s", "text": "hi", "attachments": []}
        ))
        .expect("an explicit empty list is accepted");
        assert!(empty_attachments.attachments.unwrap().is_empty());
        assert!(
            serde_json::from_value::<SubmitInputParams>(
                json!({"sessionId": "s", "text": "hi", "attachments": [{"mediaType": "image/png"}]})
            )
            .is_err(),
            "a half-formed attachment is a contract violation, not a silent drop"
        );
        assert!(
            serde_json::from_value::<SubmitInputParams>(
                json!({"sessionId": "s", "text": "t", "mode": "steer"})
            )
            .is_err(),
            "the disposition is the server's decision, never a client hint"
        );
        assert!(
            serde_json::from_value::<ReplaySessionEventsParams>(json!({"sessionId": "s"}))
                .is_err(),
            "afterSequence is required"
        );
        assert!(serde_json::from_value::<CompactSessionParams>(json!({"session_id": "s"})).is_err());
        assert!(
            serde_json::from_value::<SearchSessionEntriesParams>(json!({"sessionId": "s"}))
                .is_err(),
            "query is required"
        );
        assert!(
            serde_json::from_value::<SearchSessionEntriesParams>(json!({
                "sessionId": "s",
                "query": "decide",
                "workspaceId": "w"
            }))
            .is_err(),
            "recall cannot take a workspace scope"
        );
        assert!(
            serde_json::from_value::<SearchSessionEntriesParams>(json!({
                "sessionId": "s",
                "query": "decide"
            }))
            .is_ok()
        );
    }

    #[test]
    fn get_session_and_list_sessions_params_are_strict_and_camel_case() {
        let get = serde_json::from_value::<GetSessionParams>(json!({"sessionId": "run-1"})).unwrap();
        assert_eq!(get.session_id, "run-1");
        assert!(serde_json::from_value::<GetSessionParams>(json!({"session_id": "run-1"})).is_err());
        assert!(
            serde_json::from_value::<GetSessionParams>(json!({"sessionId": "run-1", "extra": true}))
                .is_err()
        );

        let empty_list = serde_json::from_value::<ListSessionsParams>(json!({})).unwrap();
        assert_eq!(
            empty_list,
            ListSessionsParams { kind: None, cursor: None, limit: None, include_archived: None }
        );
        let filtered = serde_json::from_value::<ListSessionsParams>(json!({
            "kind": "workflow",
            "cursor": "c1",
            "limit": 25,
            "includeArchived": true
        }))
        .unwrap();
        assert_eq!(filtered.kind.as_deref(), Some("workflow"));
        assert_eq!(filtered.cursor.as_deref(), Some("c1"));
        assert_eq!(filtered.limit, Some(25));
        assert_eq!(filtered.include_archived, Some(true));
        assert!(
            serde_json::from_value::<ListSessionsParams>(json!({"include_archived": true})).is_err()
        );
        assert!(serde_json::from_value::<ListSessionsParams>(json!({"unknown": 1})).is_err());
    }

    #[test]
    fn stop_background_task_params_are_strict_and_camel_case() {
        let params = serde_json::from_value::<StopBackgroundTaskParams>(json!({
            "sessionId": "chat",
            "itemId": "background-task:b1"
        }))
        .unwrap();
        assert_eq!(params.item_id, "background-task:b1");
        assert!(serde_json::from_value::<StopBackgroundTaskParams>(json!({"session_id": "chat", "item_id": "x"})).is_err());
        assert!(serde_json::from_value::<StopBackgroundTaskParams>(json!({"sessionId": "chat"})).is_err());
        assert!(serde_json::from_value::<StopBackgroundTaskParams>(json!({"sessionId": "chat", "itemId": "x", "pid": 4})).is_err());
        assert_eq!(serde_json::to_value(StopBackgroundTaskResult { stopped: false }).unwrap(), json!({"stopped": false}));
    }
}
