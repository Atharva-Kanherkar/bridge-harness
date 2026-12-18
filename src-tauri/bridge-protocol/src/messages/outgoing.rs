use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const MAX_OUTGOING_BODY_CHARS: usize = 8000;

pub const SLACK_MAX_ELEMENT_CHARS: usize = 5000;
pub const MAX_OUTGOING_ATTACHMENTS: usize = 4;
pub const MAX_OUTGOING_ATTACHMENT_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum OutgoingFormat {
    SlackMarkdown,
    Slack,
    Github,
    Plain,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OutgoingDestination {
    SlackChannel { channel: String },
    SlackThread { channel: String, thread: String },
    SlackDm { user: String },
    GithubComment { repo: String, number: u64 },
    GithubReviewReply {
        repo: String,
        number: u64,
        #[serde(rename = "commentId")]
        comment_id: u64,
    },
    Clipboard { format: OutgoingFormat },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum OutgoingState {
    Draft,
    Copied,
    Discarded,
    Sending,
    Sent,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingLintFinding {
    pub rule: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub fixable: bool,
    pub fixed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingAttachment {
    pub path: String,
    pub name: String,
    pub mime: String,
    pub bytes: u64,
    #[serde(default)]
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingMessage {
    pub id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    pub destination: OutgoingDestination,
    pub label: String,
    pub format: OutgoingFormat,
    pub body: String,
    pub rendered: String,
    pub lint: Vec<OutgoingLintFinding>,
    #[serde(default)]
    pub attachments: Vec<OutgoingAttachment>,
    pub state: OutgoingState,
    pub revision: u32,
    pub reason: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permalink: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListOutgoingParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListOutgoingResult {
    pub items: Vec<OutgoingMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateOutgoingParams {
    pub id: String,
    pub revision: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default)]
    pub apply_fixes: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOutgoingResult {
    pub item: OutgoingMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CopyOutgoingParams {
    pub id: String,
    pub revision: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CopyOutgoingResult {
    pub text: String,
    pub item: OutgoingMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiscardOutgoingParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiscardOutgoingResult {
    pub item: OutgoingMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadOutgoingAttachmentParams {
    pub id: String,
    pub index: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadOutgoingAttachmentResult {
    pub mime: String,
    pub data_base64: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn destinations_are_camel_case_on_the_wire() {
        let reply = OutgoingDestination::GithubReviewReply { repo: "o/r".into(), number: 3, comment_id: 9 };
        assert_eq!(
            serde_json::to_value(&reply).unwrap(),
            serde_json::json!({"kind": "githubReviewReply", "repo": "o/r", "number": 3, "commentId": 9})
        );
        let clip = OutgoingDestination::Clipboard { format: OutgoingFormat::Slack };
        assert_eq!(serde_json::to_value(&clip).unwrap(), serde_json::json!({"kind": "clipboard", "format": "slack"}));
    }

    #[test]
    fn update_params_refuse_unknown_fields() {
        let error = serde_json::from_value::<UpdateOutgoingParams>(serde_json::json!({"id": "a", "revision": 1, "state": "sent"}));
        assert!(error.is_err());
        let ok: UpdateOutgoingParams = serde_json::from_value(serde_json::json!({"id": "a", "revision": 1})).unwrap();
        assert!(!ok.apply_fixes && ok.body.is_none());
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SendOutgoingParams {
    pub id: String,
    pub revision: u32,
    pub approved: Option<bool>,
    pub approval_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SendOutgoingResult {
    ApprovalRequired {
        effect: String,
        rendered: String,
        #[serde(rename = "approvalToken")]
        approval_token: String,
        item: OutgoingMessage,
    },
    Refused { detail: String },
    Sent { item: OutgoingMessage },
    Failed { item: OutgoingMessage },
}

#[cfg(test)]
mod send_tests {
    use super::*;
    #[test]
    fn send_params_reject_unknown_fields_and_approval_token_is_optional_only_for_preview() {
        assert!(serde_json::from_value::<SendOutgoingParams>(serde_json::json!({"id":"a","revision":1,"state":"sent"})).is_err());
        let preview: SendOutgoingParams = serde_json::from_value(serde_json::json!({"id":"a","revision":1})).unwrap();
        assert!(preview.approved.is_none() && preview.approval_token.is_none());
    }
}
