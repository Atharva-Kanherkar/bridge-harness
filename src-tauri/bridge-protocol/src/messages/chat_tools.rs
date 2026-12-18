use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatToolSelection {
    pub harness: String,
    #[serde(default)]
    pub account: Option<String>,
    #[serde(default)]
    pub servers_off: Vec<String>,
    #[serde(default)]
    pub codex_apps_off: bool,
    #[serde(default)]
    pub claude_skills: Option<ClaudeSkillChoice>,
    #[serde(default)]
    pub codex_skills_off: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClaudeSkillChoice {
    pub only: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChatToolKind {
    Server,
    Apps,
    App,
    Skill,
    AllSkills,
    Plugin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChatToolState {
    On,
    Off,
    Fixed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatToolTokens {
    pub value: u64,
    pub source: String,
    pub at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatToolItem {
    pub kind: ChatToolKind,
    pub id: String,
    pub label: String,
    pub group: String,
    pub state: ChatToolState,
    pub fixed_reason: Option<String>,
    pub seen: bool,
    pub tokens: Option<ChatToolTokens>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatToolSelectionStatus {
    pub revision: u32,
    pub harness: String,
    pub account: Option<String>,
    pub applies: bool,
    pub not_applied_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatToolsDraft {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub harness: String,
    #[serde(default)]
    pub account: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetChatToolsParams {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub draft: Option<ChatToolsDraft>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChatToolSourceKind {
    Catalog,
    ClaudeInit,
    ContextReading,
    Runtime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatToolSource {
    pub kind: ChatToolSourceKind,
    pub label: String,
    pub at: Option<String>,
    pub available: bool,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GetChatToolsResult {
    pub harness: String,
    pub account: Option<String>,
    pub items: Vec<ChatToolItem>,
    pub choice: Option<ChatToolSelection>,
    pub selection: ChatToolSelectionStatus,
    pub sources: Vec<ChatToolSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateChatToolsParams {
    pub session_id: String,
    pub expected_revision: u32,
    pub selection: ChatToolSelection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateChatToolsResult {
    pub revision: Option<u32>,
    pub refusal: Option<String>,
}
