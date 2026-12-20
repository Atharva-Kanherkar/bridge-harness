use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageCursor {
    pub anchor_utf16: u32,
    pub head_utf16: u32,
    #[serde(default)]
    pub block_hint: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetActivePageParams {
    #[serde(default)]
    pub page_id: Option<String>,
    #[serde(default)]
    pub cursor: Option<PageCursor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LivePageState {
    Off,
    Connecting,
    Live,
    Offline,
    Refused,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActivePage {
    pub page_id: Option<String>,
    pub live: LivePageState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotePeer {
    pub person_id: String,
    pub display_name: String,
    pub color: String,
    pub anchor_utf16: Option<u32>,
    pub head_utf16: Option<u32>,
    pub block_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotePresenceChanged {
    pub page_id: String,
    pub live: LivePageState,
    pub peers: Vec<NotePeer>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommentAnchor {
    pub exact: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    pub start_utf16: u32,
    pub end_utf16: u32,
    #[serde(default)]
    pub version_hash: Option<String>,
    #[serde(default)]
    pub heading_slug: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommentPlacement {
    Page,
    Anchored,
    Detached,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommentDispatchStatus {
    Queued,
    WaitingForOwner,
    Claimed,
    Running,
    Replied,
    Failed,
    Canceled,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommentDispatch {
    pub id: String,
    pub comment_id: String,
    pub status: CommentDispatchStatus,
    pub requested_by: String,
    pub requested_by_name: String,
    pub waiting_for_you: bool,
    pub error_code: Option<String>,
    pub reply_comment_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageComment {
    pub id: String,
    pub parent_id: Option<String>,
    pub body: String,
    pub author_person_id: String,
    pub author_name: String,
    pub actor: String,
    pub label: String,
    pub mine: bool,
    pub deleted: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommentThread {
    pub thread_id: String,
    pub placement: CommentPlacement,
    pub start_utf16: Option<u32>,
    pub end_utf16: Option<u32>,
    pub anchor: Option<CommentAnchor>,
    pub resolved: bool,
    pub resolved_by_name: Option<String>,
    pub comments: Vec<PageComment>,
    pub dispatch: Option<CommentDispatch>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommentRole {
    Viewer,
    Commenter,
    Editor,
    Owner,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageComments {
    pub page_id: String,
    pub role: CommentRole,
    pub can_comment: bool,
    pub can_resolve_any: bool,
    pub can_send_to_agent: bool,
    pub threads: Vec<CommentThread>,
    pub notice: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListPageCommentsParams {
    pub page_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddPageCommentParams {
    pub page_id: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub anchor: Option<CommentAnchor>,
    pub body: String,
    #[serde(default)]
    pub send_to_agent: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvePageCommentParams {
    pub page_id: String,
    pub thread_id: String,
    pub resolved: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DispatchCommentToAgentParams {
    pub page_id: String,
    pub comment_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommentDispatchDecision {
    PageOnly,
    LinkedChat,
    Dismiss,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideCommentDispatchParams {
    pub page_id: String,
    pub dispatch_id: String,
    pub decision: CommentDispatchDecision,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NoteCommentsChanged {
    pub page_id: String,
    pub thread_id: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn params_take_only_their_required_fields_and_refuse_unknown_ones() {
        let active: SetActivePageParams = serde_json::from_str("{}").unwrap();
        assert_eq!(active.page_id, None);
        let add: AddPageCommentParams = serde_json::from_str(r#"{"pageId":"p1","body":"hi"}"#).unwrap();
        assert_eq!((add.thread_id, add.anchor, add.send_to_agent), (None, None, None));
        let anchor: CommentAnchor = serde_json::from_str(r#"{"exact":"x","startUtf16":1,"endUtf16":2}"#).unwrap();
        assert_eq!((anchor.prefix.as_str(), anchor.suffix.as_str()), ("", ""));
        assert!(serde_json::from_str::<AddPageCommentParams>(r#"{"pageId":"p1","body":"hi","approved":true}"#).is_err());
        assert!(serde_json::from_str::<DecideCommentDispatchParams>(r#"{"pageId":"p","dispatchId":"d","decision":"full_access"}"#).is_err());
    }

    #[test]
    fn enums_are_snake_case_on_the_wire() {
        assert_eq!(serde_json::to_value(CommentDispatchStatus::WaitingForOwner).unwrap(), "waiting_for_owner");
        assert_eq!(serde_json::to_value(CommentDispatchDecision::LinkedChat).unwrap(), "linked_chat");
        assert_eq!(serde_json::to_value(LivePageState::Refused).unwrap(), "refused");
    }
}
