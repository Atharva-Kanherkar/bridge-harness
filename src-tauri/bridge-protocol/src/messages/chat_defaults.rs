//! Personal defaults are preferences, never imported execution authority.
use super::{ActiveTurnInput, BridgeState, ChatToolSelection};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ChatLaunchTarget {
    Direct,
    Orchestrator,
    Agent {
        #[serde(rename = "agentId")]
        agent_id: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ChatAccess {
    Ask,
    Full,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatModelChoice {
    pub harness: String,
    pub model: Option<String>,
    /// The extra Claude or Codex account the chat signs in with, by its id in
    /// the harness's `advanced.accounts`. Absent is the user's own login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// Absent inherits; an explicit object containing null uses provider defaults.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatEffortChoice {
    pub value: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ChatDefaults {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<ChatLaunchTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<ChatModelChoice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<ChatEffortChoice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<ChatAccess>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub create_worktree: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_turn_input: Option<ActiveTurnInput>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatDefaultsRecord {
    pub revision: u32,
    pub defaults: ChatDefaults,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatDefaultsView {
    pub application: ChatDefaultsRecord,
    pub project: Option<ChatDefaultsRecord>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatDefaultsRevision {
    pub application: u32,
    pub project: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedChatSettings {
    pub workspace_id: Option<String>,
    pub project_id: Option<String>,
    pub revision: ChatDefaultsRevision,
    pub target: ChatLaunchTarget,
    pub model: ChatModelChoice,
    pub effort: Option<String>,
    pub access: ChatAccess,
    pub create_worktree: bool,
    pub active_turn_input: ActiveTurnInput,
    pub sources: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetChatDefaultsParams {
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveChatDefaultsParams {
    pub project_id: Option<String>,
    pub expected_revision: u32,
    pub defaults: ChatDefaults,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolveChatSettingsParams {
    pub workspace_id: Option<String>,
    pub overrides: ChatDefaults,
    pub expected_revision: Option<ChatDefaultsRevision>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateConfiguredChatParams {
    pub workspace_id: Option<String>,
    pub overrides: ChatDefaults,
    pub expected_revision: ChatDefaultsRevision,
    pub title: Option<String>,
    /// The first tool choice of the new chat. Absent keeps every tool.
    #[serde(default)]
    pub tool_selection: Option<ChatToolSelection>,
    /// Start the chat in Auto mode (plan-approval gate before execution).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_mode: Option<bool>,
    /// A temporary chat: Bridge erases everything it kept of it when it ends
    /// (archived, Bridge quits, or the next start after a crash), and asks the
    /// harness to keep nothing where the harness can. Direct chats outside a
    /// project only. Absent is an ordinary chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incognito: Option<bool>,
    /// The agent works on a cloud computer Bridge runs for the project's
    /// GitHub repository, not on this one. Direct Claude chats in a project
    /// only. Absent is a chat that runs here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatSessionSettings {
    pub revision: u32,
    pub settings: ResolvedChatSettings,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConfiguredChatResult {
    pub session_id: String,
    pub state: BridgeState,
    pub configuration: ChatSessionSettings,
}

/// `sessions/create_configured_chat_session`: the same request as
/// `sessions/create_configured_chat`, answered with the one chat it made.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateConfiguredChatSessionParams {
    pub workspace_id: Option<String>,
    pub overrides: ChatDefaults,
    pub expected_revision: ChatDefaultsRevision,
    pub title: Option<String>,
    /// The first tool choice of the new chat. Absent keeps every tool.
    #[serde(default)]
    pub tool_selection: Option<ChatToolSelection>,
    /// Start the chat in Auto mode (plan-approval gate before execution).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_mode: Option<bool>,
    /// The `reservedId` a `sessions/prewarm_chat` returned for this draft.
    /// Used as the chat's id only when it is an outstanding reservation of
    /// this daemon; anything else is ignored and a fresh id is used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reserved_id: Option<String>,
    /// A temporary chat: Bridge erases everything it kept of it when it ends
    /// (archived, Bridge quits, or the next start after a crash), and asks the
    /// harness to keep nothing where the harness can. Direct chats outside a
    /// project only. Absent is an ordinary chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incognito: Option<bool>,
    /// The agent works on a cloud computer Bridge runs for the project's
    /// GitHub repository, not on this one. Direct Claude chats in a project
    /// only. Absent is a chat that runs here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud: Option<bool>,
}

impl From<CreateConfiguredChatSessionParams> for CreateConfiguredChatParams {
    fn from(params: CreateConfiguredChatSessionParams) -> Self {
        Self {
            workspace_id: params.workspace_id,
            overrides: params.overrides,
            expected_revision: params.expected_revision,
            title: params.title,
            tool_selection: params.tool_selection,
            auto_mode: params.auto_mode,
            incognito: params.incognito,
            cloud: params.cloud,
        }
    }
}

/// What the app reads after `sessions/create_configured_chat_session`: the new
/// chat and its reviewed configuration, without the aggregate state.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConfiguredChatSessionResult {
    pub session: super::state::Session,
    pub configuration: ChatSessionSettings,
}

/// `sessions/prewarm_chat`: start the Claude harness for a new chat draft
/// while the person types. Answers at once; the spawn happens in the
/// background. The draft passes its `reservedId` back on every later call.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrewarmChatParams {
    pub workspace_id: Option<String>,
    pub overrides: ChatDefaults,
    pub expected_revision: ChatDefaultsRevision,
    /// The draft's first tool choice, as the create will carry it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_selection: Option<ChatToolSelection>,
    /// The draft's speed tier, as the app applies it right after the create.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
    /// The id an earlier call returned for this draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reserved_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PrewarmOutcome {
    /// A warm process for these settings is being started.
    Warming,
    /// A warm process (or its start) for these settings already exists; its
    /// idle deadline moved.
    Kept,
    /// Nothing was started; `reason` says why.
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PrewarmSkipReason {
    /// `BRIDGE_PREWARM=off`.
    Disabled,
    /// A harness Bridge cannot start ahead of the first message.
    NotClaude,
    /// An agent Bridge starts ahead only when the person chose it
    /// (`warmStart`), and they have not.
    NotOptedIn,
    Worktree,
    Agent,
    HarnessDisabled,
    Unavailable,
    /// The chat defaults changed since the draft resolved them.
    StaleDefaults,
    /// The `reservedId` already belongs to a created chat.
    Consumed,
    /// A chat just sent is still waiting for its warm process.
    Pinned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrewarmChatResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reserved_id: Option<String>,
    pub outcome: PrewarmOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<PrewarmSkipReason>,
}

/// `sessions/cancel_chat_prewarm`: the draft closed. Naming another id, or
/// one a chat already took, does nothing.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelChatPrewarmParams {
    pub reserved_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CancelChatPrewarmResult {
    pub cancelled: bool,
}

/// `sessions/warm_chat`: the person is typing in this chat. Starts its
/// stopped agent in the background, so the send does not wait for it. Answers
/// at once, and sends nothing to the model.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WarmChatParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetChatSettingsParams {
    pub session_id: String,
}

/// An agent a new chat can run as: only what a picker shows, never its
/// prompt. Enabled, not the orchestrator, and on an enabled harness.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatAgent {
    pub id: String,
    pub name: String,
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatAgentsResult {
    pub agents: Vec<ChatAgent>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateChatOptionsParams {
    pub session_id: String,
    pub expected_revision: u32,
    pub access: ChatAccess,
    pub active_turn_input: ActiveTurnInput,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn create_configured_chat_params_accept_an_optional_tool_selection() {
        let base = json!({"workspaceId": null, "overrides": {}, "expectedRevision": {"application": 0, "project": 0}, "title": null});
        let without: CreateConfiguredChatParams = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(without.tool_selection, None, "a 1.45 client never sends the field");
        let mut with = base;
        with["toolSelection"] = json!({"harness": "codex", "serversOff": ["github"], "codexAppsOff": true});
        let parsed: CreateConfiguredChatParams = serde_json::from_value(with.clone()).unwrap();
        let choice = parsed.tool_selection.unwrap();
        assert_eq!(choice.harness, "codex");
        assert_eq!(choice.servers_off, vec!["github".to_string()]);
        assert!(choice.codex_apps_off);
        with["toolSelection"]["grant"] = json!(true);
        assert!(serde_json::from_value::<CreateConfiguredChatParams>(with).is_err(), "an unknown key in the choice is refused");
    }

    /// The bytes both create params serialize to today. A later optional
    /// field that is absent must leave them unchanged, and an unknown field
    /// must still be refused.
    #[test]
    fn create_configured_chat_params_serialize_as_today() {
        let direct = json!({
            "workspaceId": null,
            "overrides": {"model": {"harness": "claude", "model": "sonnet"}, "access": "ask"},
            "expectedRevision": {"application": 3, "project": 0},
            "title": null,
        });
        let workspace = json!({
            "workspaceId": "ws-1",
            "overrides": {"target": {"kind": "orchestrator"}, "effort": {"value": "high"}},
            "expectedRevision": {"application": 3, "project": 2},
            "title": "Plan",
            "toolSelection": {"harness": "claude", "serversOff": ["github"]},
            "autoMode": true,
        });
        let today = [
            (
                &direct,
                r#"{"workspaceId":null,"overrides":{"model":{"harness":"claude","model":"sonnet"},"access":"ask"},"expectedRevision":{"application":3,"project":0},"title":null,"toolSelection":null}"#,
            ),
            (
                &workspace,
                r#"{"workspaceId":"ws-1","overrides":{"target":{"kind":"orchestrator"},"effort":{"value":"high"}},"expectedRevision":{"application":3,"project":2},"title":"Plan","toolSelection":{"harness":"claude","account":null,"serversOff":["github"],"codexAppsOff":false,"claudeSkills":null,"codexSkillsOff":[]},"autoMode":true}"#,
            ),
        ];
        for (value, bytes) in today {
            let chat: CreateConfiguredChatParams = serde_json::from_value(value.clone()).unwrap();
            assert_eq!(serde_json::to_string(&chat).unwrap(), bytes);
            let session: CreateConfiguredChatSessionParams = serde_json::from_value(value.clone()).unwrap();
            assert_eq!(serde_json::to_string(&session).unwrap(), bytes);
            assert_eq!(serde_json::to_string(&CreateConfiguredChatParams::from(session)).unwrap(), bytes);
            let mut unknown = value.clone();
            unknown["reservedIdentity"] = json!("x");
            assert!(serde_json::from_value::<CreateConfiguredChatParams>(unknown.clone()).is_err());
            assert!(serde_json::from_value::<CreateConfiguredChatSessionParams>(unknown).is_err());
        }
    }

    /// PR2: the create params round-trip with and without a `reservedId`;
    /// without it the bytes are today's.
    #[test]
    fn create_params_round_trip_a_reserved_id() {
        let base = json!({
            "workspaceId": null,
            "overrides": {},
            "expectedRevision": {"application": 1, "project": 0},
            "title": null,
        });
        let without: CreateConfiguredChatSessionParams = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(without.reserved_id, None);
        assert!(!serde_json::to_string(&without).unwrap().contains("reservedId"));
        let mut with = base;
        with["reservedId"] = json!("0b6f1c2e-6a0f-4f4f-8f53-0a6c2b0e9d11");
        let parsed: CreateConfiguredChatSessionParams = serde_json::from_value(with.clone()).unwrap();
        assert_eq!(parsed.reserved_id.as_deref(), Some("0b6f1c2e-6a0f-4f4f-8f53-0a6c2b0e9d11"));
        assert_eq!(serde_json::to_value(&parsed).unwrap()["reservedId"], with["reservedId"]);
        let round: CreateConfiguredChatSessionParams = serde_json::from_str(&serde_json::to_string(&parsed).unwrap()).unwrap();
        assert_eq!(round.reserved_id, parsed.reserved_id);
        // The legacy create, which answers the whole state, takes no
        // reservation: the app's Send uses the session variant.
        assert!(serde_json::from_value::<CreateConfiguredChatParams>(with).is_err());
    }

    /// The prewarm methods' params and results: optional fields stay off the
    /// wire when absent, and unknown fields are refused.
    #[test]
    fn prewarm_params_and_results_round_trip() {
        let minimal = json!({"workspaceId": null, "overrides": {}, "expectedRevision": {"application": 1, "project": 0}});
        let params: PrewarmChatParams = serde_json::from_value(minimal.clone()).unwrap();
        assert_eq!(serde_json::to_value(&params).unwrap(), minimal);
        let mut full = minimal.clone();
        full["speed"] = json!("fast");
        full["reservedId"] = json!("r-1");
        full["toolSelection"] = json!({"harness": "claude", "account": null, "serversOff": [], "codexAppsOff": false, "claudeSkills": null, "codexSkillsOff": []});
        let params: PrewarmChatParams = serde_json::from_value(full.clone()).unwrap();
        assert_eq!(serde_json::to_value(&params).unwrap(), full);
        let mut unknown = minimal;
        unknown["autoMode"] = json!(true);
        assert!(serde_json::from_value::<PrewarmChatParams>(unknown).is_err());

        let skipped = PrewarmChatResult { reserved_id: None, outcome: PrewarmOutcome::Skipped, reason: Some(PrewarmSkipReason::NotClaude) };
        assert_eq!(serde_json::to_value(&skipped).unwrap(), json!({"outcome": "skipped", "reason": "not_claude"}));
        let warming = PrewarmChatResult { reserved_id: Some("r-1".into()), outcome: PrewarmOutcome::Warming, reason: None };
        assert_eq!(serde_json::to_value(&warming).unwrap(), json!({"reservedId": "r-1", "outcome": "warming"}));

        let cancel: CancelChatPrewarmParams = serde_json::from_value(json!({"reservedId": "r-1"})).unwrap();
        assert_eq!(cancel.reserved_id, "r-1");
        assert!(serde_json::from_value::<CancelChatPrewarmParams>(json!({"reservedId": "r-1", "x": 1})).is_err());
    }
}
