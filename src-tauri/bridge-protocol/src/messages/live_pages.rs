//! Live co-editing and comments on synced pages (artifacts A7 and A8,
//! `docs/artifacts.md`, protocol 1.112).
//!
//! A7: the page a person has open (`notes/set_active_page`) gets a live lane
//! to its room, and the people editing it with them arrive as
//! `notes/presence_changed`. Offsets are UTF-16 code units into the page's
//! Markdown body, the unit both the editor and the web viewer count in.
//!
//! A8: comment threads on a synced page, and requests that the page owner's
//! agent answer one (`notes/*_comment*`). A comment by someone else is
//! untrusted text; nothing here runs an agent without the owner's decision
//! unless their organization chose `page_only`.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------- A7

/// Where the person's caret is in the page they have open.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageCursor {
    pub anchor_utf16: u32,
    pub head_utf16: u32,
    /// A short hint of the block the caret is in (`drawing`, `math`,
    /// `database`, `image`) when that block shows no text caret.
    #[serde(default)]
    pub block_hint: Option<String>,
}

/// `notes/set_active_page`: the page on screen, or none, and the caret in it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetActivePageParams {
    #[serde(default)]
    pub page_id: Option<String>,
    #[serde(default)]
    pub cursor: Option<PageCursor>,
}

/// The state of a page's live lane.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LivePageState {
    /// Not a page that goes live: not synced, read only, or signed out.
    Off,
    Connecting,
    Live,
    /// Lost the connection; trying again.
    Offline,
    /// Cloud refused the lane (access ended or lowered).
    Refused,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ActivePage {
    pub page_id: Option<String>,
    pub live: LivePageState,
}

/// Someone else editing the page now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotePeer {
    pub person_id: String,
    pub display_name: String,
    /// `#rrggbb`, the same for this person on every install.
    pub color: String,
    /// Null when the peer's caret could not be placed in this copy yet.
    pub anchor_utf16: Option<u32>,
    pub head_utf16: Option<u32>,
    pub block_hint: Option<String>,
}

/// Delivered as `notes/presence_changed` whenever a peer moves, joins or
/// leaves, the lane's state changes, or the page changes under the carets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotePresenceChanged {
    pub page_id: String,
    pub live: LivePageState,
    pub peers: Vec<NotePeer>,
}

// ---------------------------------------------------------------- A8

/// A W3C Web Annotation `TextQuoteSelector` over the page's Markdown, with
/// where it was when written.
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
    /// The published version the quote was taken from (the web viewer).
    #[serde(default)]
    pub version_hash: Option<String>,
    #[serde(default)]
    pub heading_slug: Option<String>,
}

/// Where a thread sits in the page as this install reads it now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommentPlacement {
    /// On the page as a whole.
    Page,
    /// On a passage, at `startUtf16..endUtf16`.
    Anchored,
    /// Its passage is gone; the thread keeps its quote.
    Detached,
}

/// What became of a request that the owner's agent answer a thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommentDispatchStatus {
    Queued,
    /// Queued, and the agent's person has to decide first.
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
    /// The signed-in person is the one who decides (`waiting_for_owner`).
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
    /// `person` or `agent:<harness>`.
    pub actor: String,
    /// How Bridge names the author: "Alice", or "Claude via Alice".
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
    /// The passage now, when `anchored`.
    pub start_utf16: Option<u32>,
    pub end_utf16: Option<u32>,
    /// The quote as written, for a detached thread and for the web.
    pub anchor: Option<CommentAnchor>,
    pub resolved: bool,
    pub resolved_by_name: Option<String>,
    pub comments: Vec<PageComment>,
    /// The thread's newest request to the agent, if any.
    pub dispatch: Option<CommentDispatch>,
}

/// The reader's role on the page as Cloud sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommentRole {
    Viewer,
    Commenter,
    Editor,
    Owner,
}

/// `notes/list_page_comments` and every comment change answer this.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageComments {
    pub page_id: String,
    pub role: CommentRole,
    pub can_comment: bool,
    pub can_resolve_any: bool,
    pub can_send_to_agent: bool,
    pub threads: Vec<CommentThread>,
    /// Something the person should read, such as a refused agent request.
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
    /// Reply in this thread; none starts a new one.
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    /// The passage a new thread is on; none is a page comment.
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

/// The owner's answer to a teammate's request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommentDispatchDecision {
    /// Run with this page only: no shell, files, memory, connectors or sharing.
    PageOnly,
    /// Send it to the chat this page is linked to, with that chat's access.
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

/// Delivered as `notes/comments_changed`: reread `notes/list_page_comments`.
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
