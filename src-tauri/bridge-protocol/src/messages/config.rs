use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkerSettings {
    pub default_harness: Option<String>,
    pub max_concurrent_workers: usize,
    pub max_workers_per_turn: usize,
    pub stall_timeout_seconds: u64,
    pub warm_retention_minutes: i64,
    pub automatic_retry: bool,
    pub provider_failover: bool,
}

impl Default for WorkerSettings {
    fn default() -> Self {
        Self { default_harness: None, max_concurrent_workers: 0, max_workers_per_turn: 0,
            stall_timeout_seconds: 600, warm_retention_minutes: 5, automatic_retry: true, provider_failover: true }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetWorkerSettingsParams { pub workspace_id: String }

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ReviewerHarnessSettings {
    pub model: Option<String>,
    pub effort: Option<Effort>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ReviewerSettings {
    pub harnesses: std::collections::BTreeMap<String, ReviewerHarnessSettings>,
    pub system_prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveReviewerSettingsParams { pub settings: ReviewerSettings }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewerSettingsResult {
    pub settings: ReviewerSettings,
    pub default_system_prompt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ChatSearchSettings {
    pub deep_search: bool,
    pub model: Option<String>,
}

impl Default for ChatSearchSettings {
    fn default() -> Self {
        Self {
            deep_search: true,
            model: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveChatSearchSettingsParams {
    pub settings: ChatSearchSettings,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct AttributionSettings {
    pub hide_ai_attribution: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveAttributionSettingsParams {
    pub settings: AttributionSettings,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum DelegationNotifyLevel {
    #[default]
    All,
    Actionable,
    ResultsOnly,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct DelegationNotifySettings {
    pub level: DelegationNotifyLevel,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct GetDelegationNotifySettingsParams {
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct DelegationNotifySettingsView {
    pub level: DelegationNotifyLevel,
    pub global_level: DelegationNotifyLevel,
    pub session_override: Option<DelegationNotifyLevel>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveDelegationNotifySettingsParams {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub level: Option<DelegationNotifyLevel>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct GetEarlyCompactionSettingsParams {
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct EarlyCompactionSettingsView {
    pub enabled: bool,
    pub global_enabled: bool,
    pub session_opted_out: bool,
    pub session_eligible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveEarlyCompactionSettingsParams {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveWorkerSettingsParams { pub workspace_id: String, pub settings: WorkerSettings }
use serde_json::Value;

use super::common::Effort;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessConfig {
    pub id: String,
    pub label: String,
    pub enabled: bool,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub effort: Option<Effort>,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default = "empty_object")]
    pub advanced: Value,
    #[serde(default)]
    pub is_override: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentDefinition {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub role: String,
    pub harness: String,
    #[serde(default)]
    pub model: Option<String>,
    pub effort: Effort,
    #[serde(default)]
    pub system_prompt: String,
    pub enabled: bool,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub is_built_in: bool,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

fn empty_object() -> Value {
    Value::Object(serde_json::Map::new())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveHarnessConfigParams {
    pub config: HarnessConfig,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResetHarnessConfigParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RefreshOpencodeCatalogParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetOpencodeProviderApiKeyParams {
    pub provider_id: String,
    pub api_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetAccountApiKeyParams {
    pub harness: String,
    pub account: String,
    pub api_key: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetSharedCapabilitiesParams {
    pub harness: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdoptSharedCapabilityParams {
    pub harness: String,
    pub account: String,
    pub kind: SharedCapabilityKind,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum SharedCapabilityKind {
    Skill,
    Command,
    Agent,
    OutputStyle,
    Instructions,
    McpServer,
    Plugin,
    Prompt,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SharedCapabilityItem {
    pub kind: SharedCapabilityKind,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum SharedCapabilityLayout {
    Linked,
    ShadowHome,
    OwnFolder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AccountCapabilityStatus {
    Adoptable,
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountOnlyCapability {
    pub kind: SharedCapabilityKind,
    pub name: String,
    pub status: AccountCapabilityStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccountCapabilities {
    pub id: String,
    pub label: String,
    pub home: String,
    pub layout: SharedCapabilityLayout,
    pub only_here: Vec<AccountOnlyCapability>,
    pub kept: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signed_in_as: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SharedCapabilities {
    pub harness: String,
    pub shared_home: String,
    pub shared: Vec<SharedCapabilityItem>,
    pub accounts: Vec<AccountCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signed_in_as: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveOpencodeProviderAuthParams {
    pub provider_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveAgentConfigParams {
    pub agent: AgentDefinition,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteAgentConfigParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetDefaultAgentParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PermissionPolicy {
    #[serde(alias = "bypassAll")]
    pub auto_approve_provider_permissions: bool,
    pub worker_prompt_proposal_roles: Vec<PromptProposalWorkerRole>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PromptProposalWorkerRole {
    Research,
    Implementation,
    Verification,
    Planning,
    Documentation,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavePermissionPolicyParams {
    pub policy: PermissionPolicy,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConfigState {
    pub harnesses: Vec<HarnessConfig>,
    pub agents: Vec<AgentDefinition>,
    pub default_agent_id: String,
    pub permission_policy: PermissionPolicy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum PromptTargetChoice {
    #[serde(rename = "orchestrator")]
    Orchestrator,
    #[serde(rename = "worker:research")]
    WorkerResearch,
    #[serde(rename = "worker:implementation")]
    WorkerImplementation,
    #[serde(rename = "worker:verification")]
    WorkerVerification,
    #[serde(rename = "worker:planning")]
    WorkerPlanning,
    #[serde(rename = "worker:documentation")]
    WorkerDocumentation,
    #[serde(rename = "direct_session")]
    DirectSession,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetPromptStackParams {
    pub target: PromptTargetChoice,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavePromptSectionParams {
    pub target: PromptTargetChoice,
    pub section_id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResetPromptSectionParams {
    pub target: PromptTargetChoice,
    pub section_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestorePromptRevisionParams {
    pub target: PromptTargetChoice,
    pub section_id: String,
    pub revision_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewCompiledPromptParams {
    pub target: PromptTargetChoice,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
pub enum PromptSectionStatePayload {
    Default,
    Overridden { text: String },
    Deleted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PromptRevisionOperation {
    Override,
    Delete,
    Reset,
    Restore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PromptLayerSource {
    Reported,
    Measured,
    Estimated,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptRevisionView {
    pub id: i64,
    pub operation: PromptRevisionOperation,
    pub state: PromptSectionStatePayload,
    pub restored_from_revision_id: Option<i64>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attribution: Option<PromptRevisionAttribution>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptRevisionAttribution {
    pub actor_session_id: String,
    pub actor_turn_id: String,
    pub actor_role: String,
    pub proposal_id: String,
    pub rationale: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptLintWarningView {
    pub marker: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptSectionView {
    pub id: String,
    pub state: PromptSectionStatePayload,
    pub default_text: String,
    pub effective_text: Option<String>,
    pub bytes: u64,
    pub token_estimate: u64,
    pub lint_warnings: Vec<PromptLintWarningView>,
    pub revisions: Vec<PromptRevisionView>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptStackView {
    pub target: String,
    pub depth: i64,
    pub sections: Vec<PromptSectionView>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptSectionMutationResult {
    pub revision: PromptRevisionView,
    pub stack: PromptStackView,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptProviderLayerStatus {
    pub layer: String,
    pub adapter: String,
    pub source: PromptLayerSource,
    pub bytes: Option<u64>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompiledPromptPreviewResult {
    pub target: String,
    pub depth: i64,
    pub stack: PromptStackView,
    pub stable_prefix: String,
    pub variable_suffix: String,
    pub schema_version: u32,
    pub prefix_id: String,
    pub prefix_hash: String,
    pub prefix_bytes: u64,
    pub prefix_token_estimate: u64,
    pub provider_layers: Vec<PromptProviderLayerStatus>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    #[test]
    fn prompt_proposal_permissions_default_closed_and_reject_unknown_roles() {
        let legacy: PermissionPolicy = serde_json::from_value(json!({
            "autoApproveProviderPermissions": true,
            "updatedAt": "before-prompt-proposals"
        })).unwrap();
        assert!(legacy.worker_prompt_proposal_roles.is_empty());
        let policy = PermissionPolicy {
            worker_prompt_proposal_roles: vec![PromptProposalWorkerRole::Research],
            ..PermissionPolicy::default()
        };
        assert_eq!(round_trip(&policy), policy);
        assert_eq!(serde_json::to_value(&policy).unwrap()["workerPromptProposalRoles"], json!(["research"]));
        assert!(serde_json::from_value::<SavePermissionPolicyParams>(json!({
            "policy": {"workerPromptProposalRoles": ["orchestrator"]}
        })).is_err());
    }

    #[test]
    fn prompt_revision_attribution_round_trips_and_legacy_history_still_reads() {
        let mut revision: PromptRevisionView = serde_json::from_value(json!({
            "id": 1, "operation": "override", "state": {"state": "overridden", "text": "Cite sources."},
            "restoredFromRevisionId": null, "createdAt": "now"
        })).unwrap();
        assert!(revision.attribution.is_none());
        revision.attribution = Some(PromptRevisionAttribution {
            actor_session_id: "worker-session".into(),
            actor_turn_id: "turn-1".into(),
            actor_role: "research".into(),
            proposal_id: "proposal-1".into(),
            rationale: "Keep research auditable.".into(),
        });
        assert_eq!(round_trip(&revision), revision);
        assert_eq!(serde_json::to_value(&revision).unwrap()["attribution"]["actorSessionId"], "worker-session");
    }

    #[test]
    fn harness_config_round_trips_and_defaults_its_optional_fields() {
        let save = SaveHarnessConfigParams {
            config: HarnessConfig {
                id: "codex".into(),
                label: "Codex".into(),
                enabled: true,
                default_model: Some("gpt-5".into()),
                effort: Some(Effort::Xhigh),
                system_prompt: String::new(),
                advanced: json!({"sandbox": "workspace-write"}),
                is_override: true,
            },
        };
        let wire = serde_json::to_value(&save).unwrap();
        assert_eq!(wire["config"]["defaultModel"], json!("gpt-5"));
        assert_eq!(wire["config"]["effort"], json!("xhigh"));
        assert_eq!(wire["config"]["isOverride"], json!(true));
        assert_eq!(wire["config"]["advanced"]["sandbox"], json!("workspace-write"));
        assert_eq!(round_trip(&save), save);

        let minimal: HarnessConfig =
            serde_json::from_value(json!({"id": "shell", "label": "Shell", "enabled": false}))
                .unwrap();
        assert_eq!(minimal.default_model, None);
        assert_eq!(minimal.effort, None);
        assert_eq!(minimal.advanced, json!({}), "advanced defaults to an empty object");
        assert!(!minimal.is_override);
    }

    #[test]
    fn agent_definitions_round_trip() {
        let save = SaveAgentConfigParams {
            agent: AgentDefinition {
                id: String::new(),
                name: "Reviewer".into(),
                description: "Reviews diffs".into(),
                role: "review".into(),
                harness: "claude".into(),
                model: None,
                effort: Effort::Medium,
                system_prompt: "Be exacting.".into(),
                enabled: true,
                is_default: false,
                is_built_in: false,
                created_at: String::new(),
                updated_at: String::new(),
            },
        };
        let wire = serde_json::to_value(&save).unwrap();
        assert_eq!(wire["agent"]["systemPrompt"], json!("Be exacting."));
        assert_eq!(wire["agent"]["isBuiltIn"], json!(false));
        assert_eq!(round_trip(&save), save);

        let created: AgentDefinition = serde_json::from_value(json!({
            "name": "Planner", "role": "plan", "harness": "codex", "effort": "low",
            "enabled": true,
        }))
        .unwrap();
        assert!(created.id.is_empty(), "the server assigns ids");
        assert!(created.system_prompt.is_empty());
    }

    #[test]
    fn opencode_and_id_params_round_trip() {
        let key = SetOpencodeProviderApiKeyParams {
            provider_id: "openrouter".into(),
            api_key: "sk-test".into(),
            directory: None,
            account: None,
        };
        assert_eq!(
            serde_json::to_value(&key).unwrap(),
            json!({"providerId": "openrouter", "apiKey": "sk-test"}),
            "absent options stay off the wire"
        );
        assert_eq!(round_trip(&key), key);
        let go = SetOpencodeProviderApiKeyParams { provider_id: "opencode-go".into(), account: Some("go".into()), ..key };
        assert_eq!(
            serde_json::to_value(&go).unwrap(),
            json!({"providerId": "opencode-go", "apiKey": "sk-test", "account": "go"})
        );
        assert_eq!(round_trip(&go), go);

        let cursor = SetAccountApiKeyParams { harness: "cursor".into(), account: "work".into(), api_key: "key_x".into() };
        assert_eq!(
            serde_json::to_value(&cursor).unwrap(),
            json!({"harness": "cursor", "account": "work", "apiKey": "key_x"})
        );
        assert_eq!(round_trip(&cursor), cursor);

        let remove = RemoveOpencodeProviderAuthParams {
            provider_id: "openrouter".into(),
            directory: Some("/repos/demo".into()),
        };
        assert_eq!(
            serde_json::to_value(&remove).unwrap(),
            json!({"providerId": "openrouter", "directory": "/repos/demo"})
        );
        assert_eq!(round_trip(&remove), remove);

        let refresh = RefreshOpencodeCatalogParams { directory: None };
        assert_eq!(serde_json::to_value(&refresh).unwrap(), json!({}));
        assert_eq!(round_trip(&refresh), refresh);

        for wire in [
            serde_json::to_value(ResetHarnessConfigParams { id: "codex".into() }).unwrap(),
            serde_json::to_value(DeleteAgentConfigParams { id: "codex".into() }).unwrap(),
            serde_json::to_value(SetDefaultAgentParams { id: "codex".into() }).unwrap(),
        ] {
            assert_eq!(wire, json!({"id": "codex"}));
        }
    }

    #[test]
    fn config_params_reject_incomplete_and_misspelled_payloads() {
        assert!(serde_json::from_value::<SaveHarnessConfigParams>(json!({})).is_err());
        assert!(serde_json::from_value::<SaveAgentConfigParams>(json!({})).is_err());
        assert!(serde_json::from_value::<ResetHarnessConfigParams>(json!({})).is_err());
        assert!(serde_json::from_value::<DeleteAgentConfigParams>(json!({})).is_err());
        assert!(serde_json::from_value::<SetDefaultAgentParams>(json!({})).is_err());
        assert!(serde_json::from_value::<SetOpencodeProviderApiKeyParams>(
            json!({"providerId": "openrouter"})
        )
        .is_err());
        assert!(
            serde_json::from_value::<SetOpencodeProviderApiKeyParams>(
                json!({"provider_id": "openrouter", "api_key": "sk"})
            )
            .is_err(),
            "wire names are camelCase"
        );
        assert!(
            serde_json::from_value::<HarnessConfig>(json!({
                "id": "codex", "label": "Codex", "enabled": true, "defaultEffort": "high",
            }))
            .is_err(),
            "a harness config refuses fields it does not define"
        );
        assert!(
            serde_json::from_value::<AgentDefinition>(json!({
                "name": "Planner", "role": "plan", "harness": "codex", "effort": "extreme",
                "enabled": true,
            }))
            .is_err(),
            "unknown effort levels must be rejected"
        );
        assert!(
            serde_json::from_value::<RefreshOpencodeCatalogParams>(json!({"cwd": "/x"})).is_err(),
            "params reject arguments the contract does not name"
        );
    }

    #[test]
    fn early_compaction_settings_params_refuse_unknown_fields() {
        let get: GetEarlyCompactionSettingsParams = serde_json::from_value(json!({"sessionId": "chat-1"})).unwrap();
        assert_eq!(get.session_id.as_deref(), Some("chat-1"));
        assert_eq!(serde_json::from_value::<GetEarlyCompactionSettingsParams>(json!({})).unwrap().session_id, None);
        assert!(serde_json::from_value::<GetEarlyCompactionSettingsParams>(json!({"session_id": "chat-1"})).is_err());
        assert!(serde_json::from_value::<GetEarlyCompactionSettingsParams>(json!({"sessionId": "chat-1", "threshold": 1})).is_err());

        let save: SaveEarlyCompactionSettingsParams = serde_json::from_value(json!({"sessionId": "chat-1", "enabled": null})).unwrap();
        assert_eq!((save.session_id.as_deref(), save.enabled), (Some("chat-1"), None));
        let global: SaveEarlyCompactionSettingsParams = serde_json::from_value(json!({"enabled": true})).unwrap();
        assert_eq!((global.session_id, global.enabled), (None, Some(true)));
        assert!(serde_json::from_value::<SaveEarlyCompactionSettingsParams>(json!({"enabled": true, "thresholdTokens": 1})).is_err());
        assert!(serde_json::from_value::<SaveEarlyCompactionSettingsParams>(json!({"session_id": "chat-1", "enabled": false})).is_err());
        assert!(serde_json::from_value::<SaveEarlyCompactionSettingsParams>(json!({"enabled": "yes"})).is_err());

        let view = EarlyCompactionSettingsView { enabled: false, global_enabled: true, session_opted_out: true, session_eligible: true };
        assert_eq!(
            serde_json::to_value(&view).unwrap(),
            json!({"enabled": false, "globalEnabled": true, "sessionOptedOut": true, "sessionEligible": true})
        );
        assert!(serde_json::from_value::<EarlyCompactionSettingsView>(json!({"enabled": true, "extra": 1})).is_err());
        assert_eq!(round_trip(&view), view);
    }

    #[test]
    fn prompt_target_wire_values_are_the_storage_keys() {
        for (wire, expected) in [
            ("orchestrator", PromptTargetChoice::Orchestrator),
            ("worker:research", PromptTargetChoice::WorkerResearch),
            ("worker:implementation", PromptTargetChoice::WorkerImplementation),
            ("worker:verification", PromptTargetChoice::WorkerVerification),
            ("worker:planning", PromptTargetChoice::WorkerPlanning),
            ("worker:documentation", PromptTargetChoice::WorkerDocumentation),
            ("direct_session", PromptTargetChoice::DirectSession),
        ] {
            assert_eq!(
                serde_json::from_value::<PromptTargetChoice>(json!(wire)).unwrap(),
                expected
            );
            assert_eq!(serde_json::to_value(&expected).unwrap(), json!(wire));
        }
        assert!(serde_json::from_value::<PromptTargetChoice>(json!("orchestrator:extra")).is_err());
        assert!(serde_json::from_value::<PromptTargetChoice>(json!("worker")).is_err());
        assert!(serde_json::from_value::<PromptTargetChoice>(json!("Orchestrator")).is_err());
    }

    #[test]
    fn prompt_studio_params_round_trip_and_default_depth() {
        let save = SavePromptSectionParams {
            target: PromptTargetChoice::WorkerResearch,
            section_id: "worker_contract".into(),
            text: "Research only.".into(),
            depth: Some(1),
        };
        let wire = serde_json::to_value(&save).unwrap();
        assert_eq!(
            wire,
            json!({
                "target": "worker:research",
                "sectionId": "worker_contract",
                "text": "Research only.",
                "depth": 1,
            })
        );
        assert_eq!(round_trip(&save), save);

        let minimal: PreviewCompiledPromptParams = serde_json::from_value(json!({
            "target": "direct_session",
        }))
        .unwrap();
        assert_eq!(minimal.depth, None);
        assert_eq!(
            serde_json::to_value(&minimal).unwrap(),
            json!({"target": "direct_session"}),
            "absent options stay off the wire"
        );

        let stack_params = GetPromptStackParams {
            target: PromptTargetChoice::Orchestrator,
            depth: None,
        };
        assert_eq!(round_trip(&stack_params), stack_params);
        let reset_params = ResetPromptSectionParams {
            target: PromptTargetChoice::DirectSession,
            section_id: "bridge_role".into(),
            depth: None,
        };
        assert_eq!(round_trip(&reset_params), reset_params);
        let restore_params = RestorePromptRevisionParams {
            target: PromptTargetChoice::Orchestrator,
            section_id: "bridge_role".into(),
            revision_id: 7,
            depth: Some(0),
        };
        assert_eq!(round_trip(&restore_params), restore_params);
        assert!(
            serde_json::from_value::<GetPromptStackParams>(
                serde_json::to_value(&reset_params).unwrap()
            )
            .is_err(),
            "a stack read refuses a reset's shape"
        );
    }

    #[test]
    fn prompt_studio_params_reject_unknown_and_misspelled_fields() {
        assert!(serde_json::from_value::<GetPromptStackParams>(json!({})).is_err());
        assert!(serde_json::from_value::<GetPromptStackParams>(json!({"target": "nope"})).is_err());
        assert!(
            serde_json::from_value::<GetPromptStackParams>(
                json!({"target": "orchestrator", "workerDepth": 1})
            )
            .is_err(),
            "params deny fields the contract does not name"
        );
        assert!(
            serde_json::from_value::<SavePromptSectionParams>(json!({
                "target": "orchestrator", "sectionId": "bridge_role",
            }))
            .is_err(),
            "save requires text"
        );
        assert!(
            serde_json::from_value::<RestorePromptRevisionParams>(json!({
                "target": "orchestrator", "sectionId": "bridge_role",
            }))
            .is_err(),
            "restore requires revisionId"
        );
        assert!(
            serde_json::from_value::<PreviewCompiledPromptParams>(
                json!({"target": "orchestrator", "revisionId": 1})
            )
            .is_err()
        );
    }

    #[test]
    fn prompt_studio_results_round_trip() {
        let stack = PromptStackView {
            target: "orchestrator".into(),
            depth: 0,
            sections: vec![PromptSectionView {
                id: "bridge_role".into(),
                state: PromptSectionStatePayload::Overridden { text: "Custom.".into() },
                default_text: "Default role text.".into(),
                effective_text: Some("Custom.".into()),
                bytes: 7,
                token_estimate: 2,
                lint_warnings: vec![PromptLintWarningView {
                    marker: "bridge-delegate".into(),
                    message: "Typed delegation may stop working.".into(),
                }],
                revisions: vec![PromptRevisionView {
                    id: 4,
                    operation: PromptRevisionOperation::Override,
                    state: PromptSectionStatePayload::Overridden { text: "Custom.".into() },
                    restored_from_revision_id: None,
                    attribution: None,
                    created_at: "2026-08-23T00:00:00Z".into(),
                }],
            }],
        };
        let result = stack;
        let wire = serde_json::to_value(&result).unwrap();
        assert_eq!(wire["target"], json!("orchestrator"));
        assert_eq!(wire["sections"][0]["state"]["state"], json!("overridden"));
        assert_eq!(wire["sections"][0]["tokenEstimate"], json!(2));
        assert_eq!(
            wire["sections"][0]["revisions"][0]["restoredFromRevisionId"],
            json!(null)
        );
        assert_eq!(round_trip(&result), result);

        let mutation = PromptSectionMutationResult {
            revision: PromptRevisionView {
                id: 5,
                operation: PromptRevisionOperation::Restore,
                state: PromptSectionStatePayload::Deleted,
                restored_from_revision_id: Some(2),
                attribution: None,
                created_at: "2026-08-23T00:00:00Z".into(),
            },
            stack: result.clone(),
        };
        let wire = serde_json::to_value(&mutation).unwrap();
        assert_eq!(wire["revision"]["restoredFromRevisionId"], json!(2));
        assert_eq!(wire["revision"]["operation"], json!("restore"));
        assert_eq!(round_trip(&mutation), mutation);

        for (value, wire) in [
            (PromptRevisionOperation::Override, "override"),
            (PromptRevisionOperation::Delete, "delete"),
            (PromptRevisionOperation::Reset, "reset"),
            (PromptRevisionOperation::Restore, "restore"),
        ] {
            assert_eq!(serde_json::to_value(&value).unwrap(), json!(wire));
        }
        for (value, wire) in [
            (PromptLayerSource::Reported, "reported"),
            (PromptLayerSource::Measured, "measured"),
            (PromptLayerSource::Estimated, "estimated"),
            (PromptLayerSource::Unavailable, "unavailable"),
        ] {
            assert_eq!(serde_json::to_value(&value).unwrap(), json!(wire));
        }
        assert!(serde_json::from_value::<PromptLayerSource>(json!("fabricated")).is_err());

        let deleted_state = PromptSectionStatePayload::Deleted;
        assert_eq!(
            serde_json::to_value(&deleted_state).unwrap(),
            json!({"state": "deleted"})
        );
    }

    #[derive(Debug, Default, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields, default)]
    #[allow(dead_code)]
    struct ReviewerSettings149 {
        harnesses: std::collections::BTreeMap<String, ReviewerHarnessSettings>,
        system_prompt: String,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    #[allow(dead_code)]
    struct ReviewerSettingsResult149 {
        settings: ReviewerSettings149,
        default_system_prompt: String,
    }

    #[test]
    fn a_1_49_client_decodes_the_reviewer_settings_response() {
        let mut custom = ReviewerSettings::default();
        custom.harnesses.insert(
            "codex".into(),
            ReviewerHarnessSettings { model: Some("gpt-5-codex".into()), effort: Some(Effort::High) },
        );
        custom.system_prompt = "Review #{number}.".into();
        for settings in [ReviewerSettings::default(), custom] {
            let response = serde_json::to_value(ReviewerSettingsResult { settings, default_system_prompt: "d".into() }).unwrap();
            if let Err(error) = serde_json::from_value::<ReviewerSettingsResult149>(response.clone()) {
                panic!("a 1.49 client cannot decode {response}: {error}");
            }
        }
    }
}
