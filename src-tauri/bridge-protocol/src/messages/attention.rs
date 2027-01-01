//! The attention ledger: what a person should know about, decided in core.
//! Clients read it with `attention/list_attention` and learn that it moved
//! from the `attention/changed` refetch hint, which carries no rows.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AttentionKind {
    /// A top-level chat finished a turn.
    Finished,
    /// A top-level chat's turn ended in an error.
    Failed,
    /// A visible chat, workers included, is waiting on the person.
    NeedsYou,
    /// Input queued for a chat whose adapter is gone has waited past the
    /// bound. `sessions/deliver_queued_input` delivers it.
    Escalation,
    /// An agent asked for the person (`attention/post`, the `notify_user`
    /// tool). Title and body are the agent's own words.
    Posted,
    /// A kind added after this client was built. The ledger gains kinds slice
    /// by slice; decoding them as `other` keeps an older client's read working
    /// instead of failing it, and a client shows nothing for them.
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AttentionSeverity {
    Informational,
    Actionable,
    /// A severity added after this client was built.
    #[serde(other)]
    Other,
}

/// One ledger row. `title` and `body` are written by core so every client
/// says the same thing; a client that knows the chat may render its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttentionItem {
    /// The ledger cursor. Strictly increasing, never reused.
    pub sequence: i64,
    pub id: String,
    pub kind: AttentionKind,
    pub severity: AttentionSeverity,
    pub session_id: Option<String>,
    /// For `needsYou`: the session-forest sequence of the request, which is
    /// what `approvals/resolve_approval` takes as its event id.
    pub approval_event_id: Option<i64>,
    pub title: String,
    pub body: Option<String>,
    pub created_at: String,
    /// Set when the request was answered, by the person or by policy.
    pub resolved_at: Option<String>,
    pub seen_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ListAttentionParams {
    /// Exclusive cursor; absent reads from the start.
    pub after_sequence: Option<i64>,
    /// Default 100, at most 500.
    pub limit: Option<u32>,
    /// Leave out rows the person has already seen.
    pub unseen_only: bool,
}

/// Rows oldest first, without superseded ones. `latestSequence` is the
/// ledger's newest sequence (0 when empty), so a fresh client can start its
/// cursor without paging.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListAttentionResult {
    pub items: Vec<AttentionItem>,
    pub latest_sequence: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MarkAttentionSeenParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MarkAttentionSeenResult {
    /// How many rows this call stamped.
    pub updated: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MarkAttentionUnreadParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MarkAttentionUnreadResult {
    /// How many rows this call un-stamped: 1, or 0 when the session has no
    /// unanswered row to mark or is unread already.
    pub updated: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeliverQueuedInputParams {
    pub session_id: String,
    /// Send this one follow-up now: it moves to the front of the queue and a
    /// running turn is stopped so it runs next. Absent, the oldest waiting
    /// input is delivered once the chat is between turns, as before 1.147.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_id: Option<String>,
}

/// What Deliver now did. Each value means the queue is handled; a delivery
/// that failed is an error instead, and the input stays queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum QueuedInputDelivery {
    Delivered,
    /// Nothing was queued, or another drain had already claimed it.
    NothingQueued,
    /// The agent is live and mid-turn; its next boundary delivers the input.
    AfterCurrentTurn,
    /// The chosen follow-up is next, and the running turn is being stopped.
    Redirected,
    /// The chosen follow-up is next, after a checkpoint that is never cut short.
    AfterCheckpoint,
    /// A value added after this client was built.
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeliverQueuedInputResult {
    pub disposition: QueuedInputDelivery,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiscardQueuedInputParams {
    pub session_id: String,
    pub queue_id: String,
}

/// What removing one queued follow-up did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum QueuedInputDiscard {
    /// It left the queue and never reaches the agent.
    Removed,
    /// Delivery had already started, so nothing was removed.
    AlreadySent,
    /// A value added after this client was built.
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiscardQueuedInputResult {
    pub outcome: QueuedInputDiscard,
}

/// What is still unread. A chat counts while its newest row is unseen and
/// unanswered; a worker's counts toward the top-level chat above it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnreadSummary {
    /// Marked chats: the length of `byChat`, and the dock badge.
    pub total: u32,
    /// Marked chats whose kind is `needsYou` or `escalation`.
    pub needs_you: u32,
    /// Top-level chat id to the strongest unread kind in its tree:
    /// `needsYou`, then `escalation`, `failed`, `finished`.
    pub by_chat: BTreeMap<String, AttentionKind>,
    /// Session id to its own unread kind, workers included.
    pub by_session: BTreeMap<String, AttentionKind>,
}

/// Which kind of client is reporting. It sets the default for
/// `canPostBanners`: a desktop client posts banners, a web client says so.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PresenceClientKind {
    Desktop,
    Web,
}

/// A client's presence lease, renewed while it runs. A lease expires 30 s
/// after its last report; `gone` ends it at once, as a closing window does.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReportPresenceParams {
    /// One random id per app load.
    pub client_id: String,
    pub client_kind: PresenceClientKind,
    /// Whether this client can post OS banners now. Absent: a desktop client
    /// can and a web client cannot. A browser tab whose person denied
    /// notifications says `false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_post_banners: Option<bool>,
    pub focused: bool,
    #[serde(default)]
    pub gone: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReportPresenceResult {
    /// Whether this client posts OS banners. One client at a time does: the
    /// focused one, otherwise the client that can post them and was focused
    /// last.
    pub banner_owner: bool,
}

/// A state `sessions/wait` can wait for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WaitState {
    /// A turn ended normally.
    Finished,
    /// A turn ended with an error.
    Failed,
    /// The chat waits on the person: an approval, a permission or a question.
    NeedsYou,
    /// No turn is in flight and nothing waits on the person.
    Idle,
    /// A state added after this build; refused in `until`.
    #[serde(other)]
    Other,
}

/// Wait until a chat reaches one of `until`. Returns at once when it already
/// has, or when nothing in `until` can still happen.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitParams {
    pub session_id: String,
    pub until: Vec<WaitState>,
    /// Default 10 minutes, at most 1 hour. A timeout is an error.
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// `latestSequence` read before sending a turn: a turn end after it counts
    /// even though the turn had not started at the call. Without it, only a
    /// turn already in flight can satisfy `finished` or `failed`.
    #[serde(default)]
    pub after_sequence: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WaitResult {
    /// The matched state, or the chat's current one when nothing matched.
    pub state: WaitState,
    pub matched: bool,
    /// The ledger row that matched, when one did.
    pub item: Option<AttentionItem>,
}

/// An agent asks for the person. Text only: posting grants nothing.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PostParams {
    /// The chat the notice is about, and opens.
    pub session_id: String,
    /// At most 80 characters after control characters and extra whitespace go.
    pub title: String,
    /// At most 240 characters, cleaned the same way.
    #[serde(default)]
    pub body: Option<String>,
    /// `informational` unless said otherwise.
    #[serde(default)]
    pub severity: Option<AttentionSeverity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PostReason {
    Shown,
    /// The chat already posted three times in the last five minutes.
    RateLimited,
    /// A value added after this client was built.
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PostResult {
    pub shown: bool,
    pub reason: PostReason,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_attention_kinds_decode_as_other() {
        // A row from a newer daemon, with a kind and severity this build has
        // never heard of, must not fail the whole read.
        let page: ListAttentionResult = serde_json::from_value(serde_json::json!({
            "items": [{
                "sequence": 7, "id": "a", "kind": "somethingNew", "severity": "urgent",
                "title": "t", "createdAt": "2026-11-08T00:00:00Z"
            }],
            "latestSequence": 7
        }))
        .unwrap();
        assert_eq!(page.items[0].kind, AttentionKind::Other);
        assert_eq!(page.items[0].severity, AttentionSeverity::Other);
        assert_eq!(serde_json::to_value(AttentionKind::NeedsYou).unwrap(), "needsYou");
    }

    #[test]
    fn a_1_24_client_decodes_escalation_as_other() {
        // AttentionKind exactly as protocol 1.24 shipped it.
        #[derive(Debug, PartialEq, Deserialize)]
        #[serde(rename_all = "camelCase")]
        enum AttentionKindV124 {
            Finished,
            Failed,
            NeedsYou,
            #[serde(other)]
            Other,
        }
        let wire = serde_json::to_value(AttentionKind::Escalation).unwrap();
        assert_eq!(wire, "escalation");
        assert_eq!(serde_json::from_value::<AttentionKindV124>(wire).unwrap(), AttentionKindV124::Other);
    }

    #[test]
    fn a_1_28_client_decodes_posted_as_other() {
        // AttentionKind exactly as protocol 1.28 shipped it.
        #[derive(Debug, PartialEq, Deserialize)]
        #[serde(rename_all = "camelCase")]
        enum AttentionKindV128 {
            Finished,
            Failed,
            NeedsYou,
            Escalation,
            #[serde(other)]
            Other,
        }
        let wire = serde_json::to_value(AttentionKind::Posted).unwrap();
        assert_eq!(wire, "posted");
        assert_eq!(serde_json::from_value::<AttentionKindV128>(wire).unwrap(), AttentionKindV128::Other);
    }

    #[test]
    fn deliver_now_takes_an_optional_queue_id_and_keeps_the_old_shape() {
        let old: DeliverQueuedInputParams = serde_json::from_str(r#"{"sessionId":"chat"}"#).unwrap();
        assert_eq!(old.queue_id, None);
        assert_eq!(serde_json::to_value(&old).unwrap(), serde_json::json!({ "sessionId": "chat" }), "an old daemon sees what it always saw");
        let chosen: DeliverQueuedInputParams = serde_json::from_str(r#"{"sessionId":"chat","queueId":"q-1"}"#).unwrap();
        assert_eq!(chosen.queue_id.as_deref(), Some("q-1"));
        assert_eq!(serde_json::to_value(QueuedInputDelivery::AfterCheckpoint).unwrap(), "afterCheckpoint");
        assert_eq!(serde_json::from_value::<QueuedInputDelivery>("laterValue".into()).unwrap(), QueuedInputDelivery::Other);
    }

    #[test]
    fn discard_needs_a_queue_id_and_tolerates_a_newer_outcome() {
        assert!(serde_json::from_str::<DiscardQueuedInputParams>(r#"{"sessionId":"chat"}"#).is_err());
        assert!(serde_json::from_str::<DiscardQueuedInputParams>(r#"{"sessionId":"chat","queueId":"q","extra":1}"#).is_err());
        let result: DiscardQueuedInputResult = serde_json::from_str(r#"{"outcome":"alreadySent"}"#).unwrap();
        assert_eq!(result.outcome, QueuedInputDiscard::AlreadySent);
        assert_eq!(serde_json::from_value::<QueuedInputDiscard>("laterValue".into()).unwrap(), QueuedInputDiscard::Other);
    }
}
