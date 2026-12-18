use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AttentionKind {
    Finished,
    Failed,
    NeedsYou,
    Escalation,
    Posted,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AttentionSeverity {
    Informational,
    Actionable,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AttentionItem {
    pub sequence: i64,
    pub id: String,
    pub kind: AttentionKind,
    pub severity: AttentionSeverity,
    pub session_id: Option<String>,
    pub approval_event_id: Option<i64>,
    pub title: String,
    pub body: Option<String>,
    pub created_at: String,
    pub resolved_at: Option<String>,
    pub seen_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ListAttentionParams {
    pub after_sequence: Option<i64>,
    pub limit: Option<u32>,
    pub unseen_only: bool,
}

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
    pub updated: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeliverQueuedInputParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum QueuedInputDelivery {
    Delivered,
    NothingQueued,
    AfterCurrentTurn,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeliverQueuedInputResult {
    pub disposition: QueuedInputDelivery,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnreadSummary {
    pub total: u32,
    pub needs_you: u32,
    pub by_chat: BTreeMap<String, AttentionKind>,
    pub by_session: BTreeMap<String, AttentionKind>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PresenceClientKind {
    Desktop,
    Web,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReportPresenceParams {
    pub client_id: String,
    pub client_kind: PresenceClientKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_post_banners: Option<bool>,
    pub focused: bool,
    #[serde(default)]
    pub gone: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReportPresenceResult {
    pub banner_owner: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WaitState {
    Finished,
    Failed,
    NeedsYou,
    Idle,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitParams {
    pub session_id: String,
    pub until: Vec<WaitState>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub after_sequence: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WaitResult {
    pub state: WaitState,
    pub matched: bool,
    pub item: Option<AttentionItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PostParams {
    pub session_id: String,
    pub title: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub severity: Option<AttentionSeverity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PostReason {
    Shown,
    RateLimited,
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
}
