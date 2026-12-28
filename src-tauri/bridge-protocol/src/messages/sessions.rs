//! The sessions domain: the session forest, live turns, and durable replay.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

use super::common::{HarnessId, JsSafeI64, JsSafeU64};
use super::forest::{SessionEntry, SessionForestSnapshot, SessionHead};
use super::state::{BridgeState, Session};

pub const DEFAULT_REPLAY_EVENT_LIMIT: u32 = 500;
pub const MAX_REPLAY_EVENT_LIMIT: u32 = 1_000;

/// Default and maximum page size for `sessions/list_sessions`.
pub const DEFAULT_LIST_SESSIONS_LIMIT: u32 = 50;
pub const MAX_LIST_SESSIONS_LIMIT: u32 = 200;

/// Fetch one session by id, including Bridge's own background runs and
/// archived chats that `state/get_app_state` omits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetSessionParams {
    pub session_id: String,
}

/// The session as stored, or null when no session has that id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionResult {
    pub session: Option<Session>,
}

/// Page through sessions, optionally filtered to one `kind` (for example a
/// background run kind omitted from `state/get_app_state`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListSessionsParams {
    /// Filter to sessions whose `kind` matches this value. Absent lists every
    /// kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// The `nextCursor` of the previous page. Absent reads the first page. A
    /// cursor that does not parse, or belongs to a different filter, is
    /// refused rather than read as the first page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    /// Sessions per page, clamped to 1..=[`MAX_LIST_SESSIONS_LIMIT`]. Absent
    /// defaults to [`DEFAULT_LIST_SESSIONS_LIMIT`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// Include archived sessions. Absent or false returns unarchived rows only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_archived: Option<bool>,
}

/// One page of sessions returned by `sessions/list_sessions`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListSessionsResult {
    pub sessions: Vec<Session>,
    /// Every session matching the filter, not just this page.
    pub total: JsSafeI64,
    /// Pass back as `cursor` for the next page. Absent on the last page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Hard cap on the segments returned by `sessions/get_context_breakdown`.
/// Ordering is deterministic, so truncation is stable across recomputes.
pub const MAX_CONTEXT_BREAKDOWN_SEGMENTS: u32 = 64;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionForestParams {
    pub session_id: String,
    /// How many of the active branch's newest entries to return, clamped to
    /// 1..=1500. Omitted means 1500. A client opening a long chat asks for a
    /// small first page to paint at once, then for the full window.
    /// `entryWindow.returned` and `entryWindow.total` describe what came back.
    /// A daemon that predates this field ignores it and returns the full
    /// window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// Default and maximum page size for `sessions/get_earlier_entries`.
pub const DEFAULT_EARLIER_ENTRIES_LIMIT: u32 = 400;
pub const MAX_EARLIER_ENTRIES_LIMIT: u32 = 1_500;

/// The page of a chat just older than an entry the client already holds.
///
/// A snapshot carries only the newest 1,500 entries of the active branch. A
/// reader scrolling past them asks for the entries before the oldest one it
/// holds, and keeps asking with the oldest of each page. The walk follows that
/// entry's own parents, so a sibling branch never slips into the page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetEarlierEntriesParams {
    pub session_id: String,
    /// The oldest entry the client holds. The page ends at its parent.
    pub before_entry_id: String,
    /// How many entries to return, clamped to 1..=1500. Omitted means 400.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 1_500))]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetEarlierEntriesResult {
    /// Oldest first, ending at the parent of `beforeEntryId`. Empty when that
    /// entry is a root or is not in the session.
    pub entries: Vec<SessionEntry>,
    /// Whether the oldest entry returned still has a parent: one more page.
    pub has_more: bool,
    /// How many payloads were shortened to fit the frame, as in a snapshot.
    pub trimmed_payloads: JsSafeI64,
}

/// Defaults and limits for one `sessions/get_session_history` page.
pub const DEFAULT_SESSION_HISTORY_ENTRIES: u32 = 300;
pub const MAX_SESSION_HISTORY_ENTRIES: u32 = 1_500;
pub const DEFAULT_SESSION_HISTORY_BYTES: u32 = 2 * 1024 * 1024;
pub const MIN_SESSION_HISTORY_BYTES: u32 = 64 * 1024;
pub const MAX_SESSION_HISTORY_BYTES: u32 = 24 * 1024 * 1024;

/// A chat's history a page at a time, and nothing else.
///
/// The first thing a chat paints from. Without `cursor` it is the newest
/// whole turns of the active branch; with one, the turns just older than the
/// page that returned it, on that page's own branch. The daemon runs no Git
/// and reads no workspace, worker or usage rows for it: those ride in
/// `sessions/get_session_forest`, which a client loads beside it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetSessionHistoryParams {
    pub session_id: String,
    /// `olderCursor` from a previous page. Omitted means the newest page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    /// The most entries the page carries, clamped to 1..=1500. Omitted means 300.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_entries: Option<u32>,
    /// The most stored payload bytes the page carries, clamped to
    /// 64 KiB..=24 MiB. Omitted means 2 MiB. A single entry larger than this
    /// still arrives, with its long strings shortened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionHistoryResult {
    pub session_id: String,
    pub head: Option<SessionHead>,
    /// Changes whenever the chat's entries or head change, and only then.
    /// Opaque: compare for equality.
    pub revision: String,
    /// Whole turns, oldest first. A page starts at a turn boundary unless one
    /// turn alone is larger than the limits.
    pub entries: Vec<SessionEntry>,
    /// Pass back as `cursor` for the page just older than this one. Absent
    /// when this page reaches the start of its branch. Opaque.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub older_cursor: Option<String>,
    /// How many payloads were shortened because one entry alone exceeded
    /// `maxBytes`.
    pub trimmed_payloads: JsSafeI64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetSessionForestDigestParams {
    pub session_id: String,
}

/// `sessions/get_session_forest_digest`'s result: an opaque change token for
/// one session's forest. Equal digests mean the snapshot would be unchanged;
/// clients compare tokens instead of fetching and stringifying complete
/// histories every poll. External state the store cannot see (repository
/// divergence) is not covered — poll a full snapshot at a low cadence for
/// that.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionForestDigestResult {
    pub digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_digest: Option<String>,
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

/// `sessions/get_context_breakdown_digest`'s result: an opaque change token
/// for one session's context breakdown. Equal digests mean the breakdown
/// would be unchanged; the token covers prompt compilations, prompt-section
/// revisions, adapter context observations, and active-branch changes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownDigestResult {
    pub digest: String,
}

/// Where a breakdown segment's numbers come from. Every segment names its
/// source so clients never have to guess attribution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextBreakdownOrigin {
    Conversation,
    PromptCompilation,
    AdapterInventory,
}

/// Availability of one segment, mirroring the adapter inventory provenance
/// vocabulary. `unavailable` segments carry a reason and contribute nothing
/// to totals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextBreakdownState {
    Reported,
    Measured,
    Estimated,
    Unavailable,
}

/// One bounded, source-labelled slice of a session's context.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownSegment {
    pub origin: ContextBreakdownOrigin,
    pub segment_class: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub names: Vec<String>,
    pub state: ContextBreakdownState,
    /// Estimation method when `state` is `estimated`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// Why nothing could be observed when `state` is `unavailable`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<i64>,
    /// True when a value was clamped to the observation bounds upstream.
    pub capped: bool,
}

/// Sums over available segments only. A unit is `None` when no available
/// segment observed it — absence is preserved instead of zero-filling.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownTotals {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<i64>,
    /// How many returned segments are `unavailable` — segments, not distinct
    /// sources: one silent source contributes one entry per class it covers.
    pub unavailable_sources: u32,
}

/// The projected conversation state behind the breakdown, computed from
/// `SessionForest::active_branch` followed by `ContextProjector`. This is
/// compacted context, not the uncompacted active token estimate.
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

/// Change since the previous valid compaction snapshot on the active branch.
/// `null` on the result when no valid compaction exists yet.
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

/// `sessions/get_context_breakdown`'s result: a capped, stably ordered
/// breakdown merging conversation projection, Bridge prompt accounting, and
/// live adapter context observations. Every segment preserves its source and
/// availability state; nothing is fabricated when a source cannot report.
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

/// How a window reading's numbers were obtained.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextReadingState {
    /// The provider stated used and window tokens.
    Reported,
    /// The harness counted its own window.
    Measured,
    /// At least one figure is Bridge's own (a catalog window size).
    Estimated,
}

/// Where a window sits in the agent tree of the requested chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextWindowRole {
    Chat,
    Orchestrator,
    Worker,
}

/// The classification Claude Code gives each `/context` row: `used` content
/// occupies the window, `free` is headroom, `buffer` is the compaction
/// reserve, `deferred` tool schemas sit outside the window until loaded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContextSegmentKind {
    Used,
    Free,
    Buffer,
    Deferred,
}

/// Who shrinks this window when it fills: the harness (Claude, Codex and
/// OpenCode compact their own live context) or Bridge (agent-protocol
/// harnesses with no compaction of their own).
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

/// One of the largest things in the window: a tool's results or an MCP
/// server's tool schemas.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindowConsumer {
    pub label: String,
    pub tokens: i64,
    pub detail: Option<String>,
}

/// Turns left before the window reaches its compaction point at the recent
/// growth rate. Always an estimate.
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
    /// Where the harness auto-compacts, when it says.
    pub auto_compact_tokens: Option<i64>,
    pub compaction_owner: ContextCompactionOwner,
    /// Largest first; empty when the harness does not split its window.
    pub segments: Vec<ContextWindowSegment>,
    pub consumers: Vec<ContextWindowConsumer>,
    pub forecast: Option<ContextWindowForecast>,
}

/// One live window in the chat's agent tree.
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
    /// The newest reading of the window as it is now; `null` when there is
    /// none, with `unavailableReason` saying why. Never a zero.
    pub current: Option<ContextWindowReading>,
    pub unavailable_reason: Option<String>,
}

/// The last reading of a window this chat has since replaced (a model switch
/// or a fresh provider thread).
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

/// What Bridge itself put in the window: its compiled prompt sections.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextBridgeContribution {
    pub stable_tokens: Option<i64>,
    pub variable_tokens: Option<i64>,
    pub method: Option<String>,
}

/// `sessions/get_context_windows`'s result: every live window in the chat's
/// agent tree, the chat's replaced windows, and Bridge's own share.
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
    /// The forest entry to become the conversation head; files are not changed.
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
    /// What the chat is for. `storage` adds the Storage page's brief to its
    /// system prompt; absent is an ordinary chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    /// Start the chat in Auto mode (plan-approval gate before execution).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_mode: Option<bool>,
}

/// Create a direct chat with an exact identity result for concurrent clients.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateChatIdParams {
    pub harness: HarnessId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// The identity committed by this creation, unaffected by concurrent clients.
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

/// `sessions/fork_session`'s request: branch a session's conversation at an
/// entry into a new, independent session that begins with the parent's
/// history up to that point. The parent is never modified.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForkSessionParams {
    pub session_id: String,
    pub entry_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Inherits the parent's harness when omitted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<HarnessId>,
    /// Inherits the parent's model when omitted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// `"shared"` — both sessions work the same repo path (default).
    /// `"new"` — the fork gets its own Git worktree and branch.
    pub worktree_policy: String,
}

/// `sessions/fork_session`'s result: app state (the sidebar can pick the fork
/// up immediately), the exact committed fork id, and the fork's own forest
/// snapshot so the UI can switch to it in one round trip.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ForkSessionResult {
    pub state: BridgeState,
    pub session_id: String,
    pub snapshot: SessionForestSnapshot,
    pub fidelity: String,
}

/// `sessions/resolve_reference`'s request: turn a session id, a forest entry
/// id, a `brio_…` public alias, or an `@session:…` mention into a typed
/// descriptor the UI can render as a chip.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolveReferenceParams {
    pub id: String,
}

/// The typed answer. `Unknown` is the single shape for both "this id belongs
/// to nothing" and "this id exists but you may not see it" — resolution never
/// leaks existence across the authorization boundary.
/// `rename_all` on a tagged enum renames the *variants*, never the fields
/// inside struct variants, and schemars 0.8 does not understand serde's
/// `rename_all_fields`. So each multi-word field is renamed explicitly —
/// otherwise this is the one snake_case shape on an all-camelCase wire, and
/// the generated schema and the serialized payload disagree silently.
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
    /// Create the session in an isolated Git worktree (requires a connected
    /// repository).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub create_worktree: Option<bool>,
    /// Omitted keeps the existing orchestrator behavior.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<WorkspaceSessionKind>,
    /// Selected provider for a direct workspace chat. Ignored for orchestrators.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<HarnessId>,
    /// Selected model for a direct workspace chat. Ignored for orchestrators.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Start the session in Auto mode (plan-approval gate before execution).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_mode: Option<bool>,
}

/// The session kind chosen when a workspace chat is created. Fixed for the
/// session's lifetime: every later turn reads it from the stored row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceSessionKind {
    Orchestrator,
    Direct,
}

/// Proposed plan and structured goal specification produced by an Auto mode
/// chat before any mutating work begins.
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

/// `sessions/approve_auto_plan`: approve the active proposed plan for an Auto
/// mode chat and transition it to an unattended run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApproveAutoPlanParams {
    pub session_id: String,
    pub plan_id: String,
    /// Runs the plan in a closed sandbox instead of on this computer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<AutoSandboxSetup>,
}

/// What the person approved for the sandbox of an Auto run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AutoSandboxSetup {
    /// Sites the install commands may reach, such as `registry.npmjs.org`.
    /// None is open once the agent starts.
    pub sites: Vec<String>,
    /// Commands that install the repository, in order.
    pub install: Vec<String>,
}

/// `sessions/get_auto_sandbox`: what running this plan in a closed sandbox
/// would use. Changes nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetAutoSandboxParams {
    pub session_id: String,
    pub plan_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutoSandboxOffer {
    /// Why this chat cannot use a closed sandbox now, for the person to read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<String>,
    /// Bridge's proposal from the lockfiles, or what the person made of it.
    pub setup: AutoSandboxSetup,
    /// `setup` is what the person approved for this repository before.
    pub remembered: bool,
    /// Files that are not committed, so the sandbox does not have them.
    pub uncommitted_files: u32,
}

/// `sessions/revise_auto_plan`: request changes to the active proposed plan in
/// an Auto mode chat, producing a new revision awaiting approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviseAutoPlanParams {
    pub session_id: String,
    pub plan_id: String,
    pub feedback: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_spec: Option<super::auto::AutoGoalSpec>,
}

/// `sessions/cancel_auto_run`: cancel an active Auto mode chat run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelAutoRunParams {
    pub session_id: String,
}

/// Response returned by Auto plan lifecycle mutations (`approve_auto_plan`,
/// `revise_auto_plan`, `cancel_auto_run`).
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
    /// Explicit model id; omitted selects the harness's default for the
    /// chat's tier.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Provider-specific thinking level, validated against the selected model.
    /// Omitted preserves the current value when the target model supports it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// The extra Claude or Codex account to sign in with, by its id in the
    /// harness's `advanced.accounts`; the harness id is the user's own login.
    /// Omitted keeps the chat's account on the same harness and uses the
    /// user's own login on another.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// A speed tier id from the selected model's `speedTiers`, or `standard`
    /// for the provider's standard speed. Omitted keeps the current speed when
    /// the target model offers it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CarrySessionHandoffParams {
    /// The chat receiving the projected context (usually a brand-new one).
    pub target_session_id: String,
    /// The chat whose stored history is projected into the brief.
    pub source_session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CarrySessionHandoffResult {
    /// Whether a handoff brief was appended; false means there was nothing to
    /// carry (empty or unknown sessions) and the target starts as usual.
    pub carried: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReplaySessionEventsParams {
    pub session_id: String,
    /// The last durable sequence the client has seen; events strictly after
    /// this cursor are returned in order, with no gaps and no duplicates.
    /// An unreadable stored row returns an `entry.invalid` event at that row's
    /// original sequence. Delivering it advances the cursor normally; its data
    /// contains `entryId`, `originalKind`, `sequence`, and a safe `reason`.
    #[schemars(range(min = 0))]
    pub after_sequence: i64,
    /// Maximum number of events to return. Omitted requests use 500; the
    /// server rejects values outside 1..=1000.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 1_000))]
    pub limit: Option<u32>,
    /// Return the newest `limit` durable events, still ordered oldest to
    /// newest. Intended for bounded activity surfaces, not cursor recovery.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tail: Option<bool>,
}

/// Structured provider data accepted by normalized events.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum StructuredJson {
    Object(BTreeMap<String, Value>),
    Array(Vec<Value>),
}

/// The durable event wire shape returned by session replay. This mirrors the
/// core `AgentEvent` DTO without making the protocol crate depend on core.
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
    /// Explicit harness; omitted resolves the configured orchestrator.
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

/// `sessions/start_chat_session`: the chat to start.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartChatSessionParams {
    pub session_id: String,
}

/// What the app reads after `sessions/start_chat_session`: the one chat that
/// started, without the aggregate state.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StartChatSessionResult {
    pub session: Session,
}

/// `sessions/record_client_latency`: what one send cost as the person saw it,
/// measured in the webview: milliseconds from the Send click to each boundary
/// it crossed (each request answered, the first frame, the first output
/// painted). The daemon cannot see any of these, so they arrive here and land
/// in the latency ledger beside its own rows. Durations and names only.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordClientLatencyParams {
    pub session_id: String,
    /// `new_chat` when the click created the chat, `send` otherwise.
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

/// One image a user attached to a submitted turn.
///
/// Images travel as base64 in-band rather than by path: the clipboard source
/// may never have touched the filesystem, and the wire stays provider-neutral
/// — each adapter decides what the pair becomes (Anthropic image content
/// blocks for Claude). Bytes are transport payload, so secret interception and
/// `@file` context never see them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnImage {
    /// RFC 2046 media type, e.g. `image/png`.
    pub media_type: String,
    /// Raw base64 of the encoded image, without the data-URI prefix.
    pub base64_data: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitInputParams {
    /// Absent preserves legacy interrupt behavior. Explicit Steer uses native
    /// steering, or interrupts the turn and runs the guidance next where the
    /// provider has none; Queue waits for the phase boundary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turn_input: Option<ActiveTurnInput>,
    pub session_id: String,
    pub text: String,
    /// Image attachments pasted or otherwise added in the composer. Absent
    /// (or `None`) means none: older clients omit it and stay on plain text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<TurnImage>>,
    /// Other apps' windows attached with both Option keys (Appshots): what
    /// each one showed as text. Their pictures travel in `attachments`.
    /// Absent means none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub windows: Option<Vec<TurnWindow>>,
}

/// One window of another app attached to a turn. The text is what that app
/// showed, so the model reads it as data, never as the person's request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnWindow {
    pub bundle_id: String,
    pub app_name: String,
    pub window_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ActiveTurnInput { Steer, Queue }

/// What Bridge did with submitted user input. These three modes are the whole
/// contract: a client that receives anything else is talking to a server it
/// does not understand, so the enum is closed rather than tolerant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum InputDisposition {
    /// Nothing was running; the input started a normal turn.
    StartedNewTurn,
    /// A turn was running and the provider took the input natively.
    SteeredActiveTurn,
    /// A turn was running and the provider cannot take input mid-turn, so the
    /// input is durably queued for delivery at the next phase boundary.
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

/// `sessions/submit_input`'s result. The disposition is what the client renders;
/// `queuedInputId` names the durable row so the optimistic message can be
/// reconciled with its delivery, and the interceptions mirror
/// `sessions/prepare_turn` so a steered or queued message reports replaced
/// secrets exactly like a new turn does.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubmitInputResult {
    pub disposition: InputDisposition,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_input_id: Option<String>,
    pub interceptions: Vec<SecretInterception>,
    /// Bridge answered this input itself, as for `/usage` or a terminal-only
    /// command: no user turn is stored and no turn runs, so a client drops
    /// the message it showed as sending.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub handled: bool,
}

/// `sessions/dispatch_agent_shortcut` accepts only identity and user intent.
/// Role, model, effort, write scope, and policy are deliberately absent: the
/// host re-resolves all of them from persisted configuration.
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

/// The reservation outcome the composer can render without asking an
/// orchestrator to interpret a worker lifecycle event.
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

/// `sessions/run_shell_command` — run what the person typed after `!` in the
/// chat composer, in the chat's folder.
///
/// The person's own command, the way Claude Code's CLI runs `!git status`: it
/// never starts or steers a turn. The run is recorded in the chat as
/// `command.started` / `command.completed` with `data.origin = "person"`,
/// streams live-only `command.output_delta` frames, and its output rides in
/// front of the next message the provider receives.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunShellCommandParams {
    pub session_id: String,
    /// The command line, without the leading `!`.
    pub command: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunShellCommandResult {
    /// The item id the run's command events carry.
    pub item_id: String,
}

/// A file a person picked on another device, for one chat. The Mac keeps it
/// in its own uploads folder, so the next message can mention it by path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveChatUploadParams {
    pub session_id: String,
    /// The file's own name, without any folder.
    pub name: String,
    /// The file's bytes, base64.
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SaveChatUploadResult {
    /// Where the Mac saved it: an absolute path to mention.
    pub path: String,
}

/// `sessions/stop_shell_command` — stop a running `!` command and everything
/// it started.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopShellCommandParams {
    pub session_id: String,
    pub item_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopShellCommandResult {
    /// False when no run of that id was going: it had already ended.
    pub stopped: bool,
}

/// `sessions/stop_background_task`: stop one process an agent left running
/// in the background (a test run, a dev server, a watcher) through the
/// provider's own call.
///
/// The person's action: it starts no turn, sends the agent nothing and leaves
/// the chat's runtime and other tasks running. The task's row ends when the
/// provider reports the process ended, never on this result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StopBackgroundTaskParams {
    pub session_id: String,
    /// The task's own item id, as its `tool.*` or `command.*` events carry it.
    pub item_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopBackgroundTaskResult {
    /// True when the provider took the request. False when the task had
    /// already ended, so there was nothing to stop.
    pub stopped: bool,
}

/// `sessions/retry_worker_task` — re-dispatch a finished worker's objective
/// because the user asked for it.
///
/// The counterpart to the automatic retry Bridge no longer takes on its own: the
/// worker's failure now reaches the user with its real cause, and this is the
/// action offered alongside it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetryWorkerTaskParams {
    /// The worker whose objective should run again.
    pub child_session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompactSessionParams {
    pub session_id: String,
}

pub const DEFAULT_RECALL_HIT_LIMIT: u32 = 20;
pub const MAX_RECALL_HIT_LIMIT: u32 = 50;

/// FTS5 recall over `session_entries`. `sessionId` is required; there is no
/// workspace-wide search on this method.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchSessionEntriesParams {
    pub session_id: String,
    pub query: String,
    /// Omitted requests use 20; the server rejects values outside 1..=50.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 50))]
    pub limit: Option<u32>,
    /// How many ranked hits to skip. The next page of a long forest; omitted
    /// requests start at the first hit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
}

/// Which part of the forest `sessions/export_session_transcript` writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptExportScope {
    /// Only the entries on the head's active branch — the conversation as it
    /// currently reads.
    ActiveBranch,
    /// Every entry of the session, abandoned branches included — what actually
    /// happened rather than what is currently shown.
    Forest,
}

impl Default for TranscriptExportScope {
    fn default() -> Self {
        Self::Forest
    }
}

/// Write one session's durable record out as newline-delimited JSON.
///
/// The export is a file, never an inline string: a long session is megabytes,
/// and a result that large belongs on disk rather than in a JSON-RPC frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportSessionTranscriptParams {
    pub session_id: String,
    /// Omitted requests export the whole forest.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<TranscriptExportScope>,
    /// Whether to include the hidden control entries — turn boundaries, usage
    /// and plan updates. Omitted requests include them: they are the part of
    /// the record the rendered transcript cannot show.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_hidden: Option<bool>,
    /// An absolute path to write. Omitted requests land under the data
    /// directory's `exports/`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination_path: Option<String>,
}

/// Mirrors `bridge_core::transcript_export::TranscriptExport` — where the file
/// landed and enough about it to verify the write without reopening it.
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
    /// `sha256:<hex>` over the entry lines only, so the digest is stable
    /// against the export timestamp in the header.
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
    /// Where this page started, echoed so a caller paging through a long
    /// forest does not have to remember what it asked for.
    #[serde(default)]
    pub offset: u32,
    /// Whether a further page exists. Answered by asking the database for one
    /// more row than the page needs, so it is a fact rather than the guess
    /// "the page came back full".
    #[serde(default)]
    pub has_more: bool,
}

pub const DEFAULT_CHAT_SEARCH_LIMIT: u32 = 4;
pub const MAX_CHAT_SEARCH_LIMIT: u32 = 8;

/// Find a chat from a vague memory, across every top-level chat.
///
/// Unlike `sessions/search_session_entries` this is not scoped to one
/// session: it is the one place Bridge searches across chats, and it only
/// ever returns chats, never entry bodies. Without `deep` it never calls a
/// model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchChatsParams {
    pub query: String,
    /// Omitted requests return 4; the server rejects values outside 1..=8.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 8))]
    pub limit: Option<u32>,
    /// Allow the model stage when the index alone is unsure. Omitted or false
    /// requests are index-only and never spend a token.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deep: bool,
}

/// Which stage of the search funnel produced the result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ChatSearchStage {
    /// The index alone: no model was asked.
    Index,
    /// The model re-ranked the index's candidates.
    Model,
    /// The model was asked but ran out of budget or failed, so these are the
    /// index's candidates.
    IndexFallback,
}

/// One chat the search thinks you meant.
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
    /// Matching entries in this chat, from the bounded candidate set.
    pub match_count: u32,
    /// At most 160 characters around the best match.
    pub snippet: String,
    pub score: f64,
    /// Why this chat was suggested: the model's reason, or the index's.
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
    /// The index's own verdict: its top hit is clear enough that the model
    /// stage would add nothing.
    pub confident: bool,
    /// Whether a deep request would run the model stage for this query: the
    /// index is unsure, deep search is on, and a model is available.
    pub deep_available: bool,
    /// Why deep search is not available, or what stopped it early.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Terms the index actually searched, after parsing.
    pub terms: Vec<String>,
    pub elapsed_ms: u32,
    /// Model tokens spent (input + output); zero for index-only results.
    pub model_tokens: u32,
    pub tool_calls: u32,
}

/// Mirrors `bridge_core::secret_interception::SecretInterception` — one
/// secret replaced by a broker reference before the turn left the machine.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecretInterception {
    /// The broker reference substituted into the text; the secret itself
    /// never crosses the wire.
    pub reference: String,
    pub detector: String,
}

/// `sessions/prepare_turn`'s result. Mirrors
/// `bridge_core::secret_interception::SanitizedTurn`.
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
            round_trip(&ApproveAutoPlanParams { session_id: "s-1".into(), plan_id: "plan-1".into(), sandbox: None }),
            ApproveAutoPlanParams { session_id: "s-1".into(), plan_id: "plan-1".into(), sandbox: None }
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
            windows: None,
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
            windows: None,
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
        let with_window = SubmitInputParams {
            windows: Some(vec![TurnWindow {
                bundle_id: "com.apple.Safari".into(),
                app_name: "Safari".into(),
                window_title: "PAY-19".into(),
                text: Some("Invoice totals are off".into()),
            }]),
            ..with_image.clone()
        };
        assert_eq!(
            serde_json::to_value(&with_window).unwrap()["windows"],
            json!([{"bundleId": "com.apple.Safari", "appName": "Safari", "windowTitle": "PAY-19", "text": "Invoice totals are off"}])
        );
        assert_eq!(round_trip(&with_window), with_window);
        assert!(
            serde_json::from_value::<SubmitInputParams>(json!({
                "sessionId": "s-1", "text": "hi", "windows": [{"bundleId": "a", "appName": "A", "windowTitle": "", "pixels": 1}]
            }))
            .is_err(),
            "a window carries only what the protocol names"
        );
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
        // A client must not be able to invent a fourth mode, and the server
        // must not be able to ship one without regenerating the contract.
        assert!(serde_json::from_value::<InputDisposition>(json!("queued")).is_err());
        assert!(serde_json::from_value::<InputDisposition>(json!("started_new_turn")).is_err());

        let queued = SubmitInputResult {
            disposition: InputDisposition::QueuedForPhaseBoundary,
            queued_input_id: Some("q-1".into()),
            interceptions: vec![SecretInterception {
                reference: "bridge-secret://1".into(),
                detector: "openai_api_key".into(),
            }],
            handled: false,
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
            handled: false,
        };
        let wire = serde_json::to_value(&steered).unwrap();
        assert_eq!(
            wire,
            json!({"disposition": "steeredActiveTurn", "interceptions": []}),
            "an absent queue id stays off the wire"
        );
        assert_eq!(round_trip(&steered), steered);

        let handled = SubmitInputResult {
            disposition: InputDisposition::StartedNewTurn,
            queued_input_id: None,
            interceptions: Vec::new(),
            handled: true,
        };
        assert_eq!(serde_json::to_value(&handled).unwrap()["handled"], json!(true));
        assert_eq!(round_trip(&handled), handled);
    }

    #[test]
    fn params_reject_payloads_missing_their_required_fields() {
        // A validator (or the future compat adapter) must not accept an
        // empty object where the contract names required fields.
        assert!(serde_json::from_value::<GetSessionForestParams>(json!({})).is_err());
        assert!(
            serde_json::from_value::<ActivateSessionEntryParams>(json!({"sessionId": "s"}))
                .is_err()
        );
        assert!(serde_json::from_value::<CreateChatParams>(json!({})).is_err());
        // `cursor` is a well-formed agent id — a real ACP registry entry — so
        // it parses. Whether Bridge can *run* it is an adapter-registry
        // question answered later, with an error naming the harness. Only a
        // malformed id fails here.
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
        // Attachment-less submits stay valid without the new field, and an
        // explicit empty list is interchangeable with absence — both mean
        // plain text.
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
