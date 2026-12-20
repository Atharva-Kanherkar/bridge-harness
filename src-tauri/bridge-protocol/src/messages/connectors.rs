use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorListParams {
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConnectorUnavailableReason {
    AuthRequired,
    Unreachable,
    NotConfigured,
    NoResolver,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorDescriptor {
    pub family: String,
    pub display_name: String,
    pub server: Option<String>,
    pub harness: Option<String>,
    pub has_inbox: bool,
    pub available: bool,
    pub reason: Option<ConnectorUnavailableReason>,
    pub explanation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorListResult {
    pub connectors: Vec<ConnectorDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorInboxParams {
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub viewing: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConnectorItemKind {
    DirectMessage,
    Mention,
    ThreadReply,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConnectorItemState {
    Pending,
    Rendered,
    Resolved,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ConnectorCardBlock {
    Message { author: String, text: String, timestamp: Option<String> },
    Context { text: String },
    Summary { text: String },
    Fact { label: String, value: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorCardPayload {
    pub item_key: String,
    pub headline: String,
    pub blocks: Vec<ConnectorCardBlock>,
    pub suggested_replies: Vec<String>,
    pub harness_rendered: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorInboxItem {
    pub item_key: String,
    pub family: String,
    pub channel_id: String,
    pub channel_label: String,
    pub author: String,
    pub kind: ConnectorItemKind,
    pub text: String,
    pub permalink: Option<String>,
    pub received_at: String,
    pub state: ConnectorItemState,
    pub card: Option<ConnectorCardPayload>,
    pub render_rejection: Option<String>,
    pub resolution: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorPollStatus {
    pub family: String,
    pub last_attempt_at: Option<String>,
    pub last_success_at: Option<String>,
    pub degraded: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorInboxResult {
    pub items: Vec<ConnectorInboxItem>,
    pub unread_count: u32,
    pub poll: Vec<ConnectorPollStatus>,
    pub include_read_mentions: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorSetSettingsParams {
    pub include_read_mentions: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorSetSettingsResult {
    pub include_read_mentions: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ConnectorActionRequest {
    Reply { text: String },
    React { emoji: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorActParams {
    pub item_key: String,
    pub action: ConnectorActionRequest,
    #[serde(default)]
    pub approved: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum ConnectorActResult {
    ApprovalRequired { effect: String },
    Sent {
        #[serde(rename = "itemKey")]
        item_key: String,
    },
    Refused { reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorDismissParams {
    pub item_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorDismissResult {
    pub dismissed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorRefreshParams {
    pub family: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorRefreshResult {
    pub announced: u32,
}
