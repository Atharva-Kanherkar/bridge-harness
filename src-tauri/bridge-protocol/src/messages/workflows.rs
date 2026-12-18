use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::{HarnessId, OrgInsightScope, WorkBriefLimits, WorkBriefingModel};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkflowTrigger {
    Manual,
    Schedule { cron: String, timezone: String },
    Event {
        event: WorkflowEventKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repo: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        channel: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        batch: Option<WorkflowBatch>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowEventKind {
    SlackMention,
    SlackDirectMessage,
    SlackThreadReply,
    GithubPullRequestOpened,
    GithubIssueOpened,
    GithubReviewRequested,
    GmailMessageReceived,
    LinearIssueAssigned,
    NotionPageCreated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowBatch {
    pub cron: String,
    pub timezone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowEventSample {
    pub key: String,
    pub kind: WorkflowEventKind,
    pub title: String,
    #[serde(default)]
    pub url: Option<String>,
    pub occurred_at: String,
    #[serde(default)]
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowConnectorState {
    Connected,
    NeedsSignIn,
    Missing,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowConnectorStatus {
    pub server: String,
    pub state: WorkflowConnectorState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowWriteAccess {
    Never,
    Ask,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowFiles {
    None,
    Worktree,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowGrant {
    pub server: String,
    pub read: bool,
    pub write: WorkflowWriteAccess,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowStep {
    pub harness: HarnessId,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub instructions: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<WorkflowFiles>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<WorkflowStepAction>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum WorkflowStepAction {
    #[serde(rename_all = "camelCase")]
    OrgInsight { org_id: String, scope: OrgInsightScope },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowNotify {
    #[serde(default)]
    pub on_success: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowDefinition {
    pub name: String,
    #[serde(default)]
    pub project_id: Option<String>,
    pub steps: Vec<WorkflowStep>,
    pub trigger: WorkflowTrigger,
    #[serde(default)]
    pub grants: Vec<WorkflowGrant>,
    #[serde(default)]
    pub always_allow: Vec<String>,
    pub files: WorkflowFiles,
    pub budget: WorkBriefLimits,
    #[serde(default)]
    pub expected_result: String,
    #[serde(default)]
    pub notify: WorkflowNotify,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    pub id: String,
    pub enabled: bool,
    pub disabled_reason: Option<String>,
    pub revision_id: String,
    pub revision: i64,
    pub approved: bool,
    pub approved_at: Option<String>,
    pub definition: WorkflowDefinition,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_file_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_by_me: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub my_always_allow: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<WorkflowOwner>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowOwner {
    pub id: String,
    pub kind: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSummary {
    pub id: String,
    pub name: String,
    pub project_id: Option<String>,
    pub enabled: bool,
    pub disabled_reason: Option<String>,
    pub approved: bool,
    pub trigger: WorkflowTrigger,
    pub harness: HarnessId,
    pub model: String,
    pub files: WorkflowFiles,
    pub updated_at: String,
    pub next_run_at: Option<String>,
    pub last_run: Option<WorkflowRun>,
    #[serde(default)]
    pub connectors: Vec<WorkflowConnectorStatus>,
    #[serde(default)]
    pub average_run_cost_microusd: Option<i64>,
    #[serde(default)]
    pub monthly_cost_estimate_microusd: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_file_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<WorkflowOwner>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowList {
    pub workflows: Vec<WorkflowSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSnapshot {
    pub workflow: Workflow,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SaveWorkflowResult {
    pub workflow: Workflow,
    pub needs_approval: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowHarnessOption {
    pub id: String,
    pub label: String,
    pub available: bool,
    pub connectors_allowed: bool,
    pub connectors_reason: Option<String>,
    pub worktree_allowed: bool,
    pub default_model: Option<String>,
    pub models: Vec<WorkBriefingModel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowServerOption {
    pub id: String,
    pub family: String,
    pub connected: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowOptions {
    pub harnesses: Vec<WorkflowHarnessOption>,
    pub servers: Vec<WorkflowServerOption>,
    #[serde(default)]
    pub connectors_error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowTriggerKind {
    Manual,
    Schedule,
    CatchUp,
    Event,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowRunStatus {
    Queued,
    WaitingQuota,
    Running,
    WaitingApproval,
    Succeeded,
    Unverified,
    Failed,
    Cancelled,
    Skipped,
}

impl WorkflowRunStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Queued | Self::WaitingQuota | Self::Running | Self::WaitingApproval)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    pub id: String,
    pub workflow_id: String,
    pub revision_id: String,
    pub trigger_kind: WorkflowTriggerKind,
    pub missed_slots: i64,
    pub dry_run: bool,
    pub status: WorkflowRunStatus,
    pub failure_code: Option<String>,
    pub summary: Option<String>,
    pub session_id: Option<String>,
    pub quota_unknown: bool,
    pub cost_microusd: Option<i64>,
    pub tokens: Option<i64>,
    pub unread: bool,
    pub scheduled_for: Option<String>,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub created_at: String,
    #[serde(default)]
    pub event: Option<WorkflowEventSample>,
    #[serde(default)]
    pub event_count: i64,
    #[serde(default)]
    pub steps: Vec<WorkflowRunStep>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunStep {
    pub index: i64,
    pub harness: HarnessId,
    pub model: String,
    pub status: WorkflowRunStatus,
    pub session_id: String,
    pub failure_code: Option<String>,
    pub summary: Option<String>,
    pub tokens: Option<i64>,
    pub cost_microusd: Option<i64>,
    pub started_at: String,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunSnapshot {
    pub run: WorkflowRun,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunList {
    pub runs: Vec<WorkflowRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunWorkflowResult {
    pub run: WorkflowRun,
    pub created: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowSettings {
    pub paused: bool,
    pub quota_reserve_percent: i64,
    #[serde(default = "default_max_concurrent_runs")]
    pub max_concurrent_runs: i64,
}

pub const DEFAULT_MAX_CONCURRENT_RUNS: i64 = 2;

fn default_max_concurrent_runs() -> i64 {
    DEFAULT_MAX_CONCURRENT_RUNS
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSettingsSnapshot {
    pub settings: WorkflowSettings,
    pub configured: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunWorkflowParams {
    pub workflow_id: String,
    pub request_id: String,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub event: Option<WorkflowEventSample>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewWorkflowTriggerParams {
    pub trigger: WorkflowTrigger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTriggerPreview {
    pub supported: bool,
    pub reason: Option<String>,
    pub window_days: i64,
    pub matches: i64,
    pub samples: Vec<WorkflowEventSample>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTemplate {
    pub id: String,
    pub name: String,
    pub description: String,
    pub needs: Vec<String>,
    pub missing: Vec<String>,
    pub needs_project: bool,
    pub ready: bool,
    pub definition: WorkflowDefinition,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTemplateList {
    pub templates: Vec<WorkflowTemplate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelWorkflowRunParams {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListWorkflowRunsParams {
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub unread_only: bool,
    pub limit: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteWorkflowSettingsParams {
    pub settings: WorkflowSettings,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MarkWorkflowRunsReadParams {
    pub run_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDraft {
    pub definition: WorkflowDefinition,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDraftResult {
    pub draft: WorkflowDraft,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftWorkflowFromTextParams {
    pub text: String,
    #[serde(default)]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftWorkflowFromSessionParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftWorkflowFromImportParams {
    pub content: String,
    #[serde(default)]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowImportFormat {
    N8n,
    Zapier,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImportedWorkflowDraft {
    pub source_name: String,
    pub draft: WorkflowDraft,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowImportResult {
    pub format: WorkflowImportFormat,
    pub drafts: Vec<ImportedWorkflowDraft>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AlwaysAllowToolParams {
    pub workflow_id: String,
    pub session_id: String,
    pub event_id: i64,
    pub tool_identity: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AlwaysAllowToolResult {
    pub workflow: Workflow,
    pub resolution: super::InteractionResolutionResult,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetWorkflowParams {
    pub workflow_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveWorkflowParams {
    #[serde(default)]
    pub workflow_id: Option<String>,
    pub definition: WorkflowDefinition,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApproveWorkflowParams {
    pub workflow_id: String,
    pub revision_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteWorkflowParams {
    pub workflow_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetWorkflowEnabledParams {
    pub workflow_id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareWorkflowParams {
    pub workflow_id: String,
    pub team_owner_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareWorkflowResult {
    pub workflow_id: String,
    pub team_owner_id: String,
    pub team_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CopyWorkflowToPersonalParams {
    pub workflow_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokeAlwaysAllowParams {
    pub workflow_id: String,
    pub tool_identity: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn definition() -> serde_json::Value {
        json!({
            "name": "Morning brief",
            "projectId": null,
            "steps": [{ "harness": "claude", "model": "haiku", "instructions": "Summarise my mentions." }],
            "trigger": { "kind": "schedule", "cron": "0 9 * * 1-5", "timezone": "Asia/Kolkata" },
            "grants": [{ "server": "claude_ai_Slack", "read": true, "write": "ask" }],
            "alwaysAllow": ["mcp__claude_ai_Slack__slack_send_message"],
            "files": "none",
            "budget": { "maxWallSeconds": 600, "maxTurns": 24, "maxToolCalls": 64, "maxOutputTokens": null, "costCeilingMicrousd": 500000 },
            "expectedResult": "Five lines or fewer.",
            "notify": { "onSuccess": false }
        })
    }

    #[test]
    fn workflow_definition_round_trips() {
        let value = definition();
        let parsed: WorkflowDefinition = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(parsed.steps.len(), 1);
        assert_eq!(parsed.trigger, WorkflowTrigger::Schedule { cron: "0 9 * * 1-5".into(), timezone: "Asia/Kolkata".into() });
        assert_eq!(parsed.grants[0].write, WorkflowWriteAccess::Ask);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), value);
    }

    #[test]
    fn a_manual_trigger_is_just_its_kind() {
        let trigger: WorkflowTrigger = serde_json::from_value(json!({ "kind": "manual" })).unwrap();
        assert_eq!(trigger, WorkflowTrigger::Manual);
        assert_eq!(serde_json::to_value(WorkflowTrigger::Manual).unwrap(), json!({ "kind": "manual" }));
    }

    #[test]
    fn unknown_fields_are_refused() {
        let mut value = definition();
        value["surprise"] = json!(true);
        assert!(serde_json::from_value::<WorkflowDefinition>(value).is_err());
        assert!(serde_json::from_value::<SaveWorkflowParams>(json!({ "definition": definition(), "extra": 1 })).is_err());
        assert!(serde_json::from_value::<GetWorkflowParams>(json!({ "workflowId": "w", "x": 1 })).is_err());
        assert!(serde_json::from_value::<ApproveWorkflowParams>(json!({ "workflowId": "w", "revisionId": "r", "x": 1 })).is_err());
        assert!(serde_json::from_value::<DeleteWorkflowParams>(json!({ "workflowId": "w", "x": 1 })).is_err());
        assert!(serde_json::from_value::<SetWorkflowEnabledParams>(json!({ "workflowId": "w", "enabled": true, "x": 1 })).is_err());
        assert!(serde_json::from_value::<ShareWorkflowParams>(json!({ "workflowId": "w", "teamOwnerId": "own_t", "alwaysAllow": [] })).is_err());
        assert!(serde_json::from_value::<ShareWorkflowParams>(json!({ "workflowId": "w" })).is_err());
        assert!(serde_json::from_value::<CopyWorkflowToPersonalParams>(json!({ "workflowId": "w", "x": 1 })).is_err());
        assert!(serde_json::from_value::<RevokeAlwaysAllowParams>(json!({ "workflowId": "w", "toolIdentity": "mcp__a__b", "x": 1 })).is_err());
        assert!(serde_json::from_value::<RevokeAlwaysAllowParams>(json!({ "workflowId": "w" })).is_err());
        assert!(serde_json::from_value::<WorkflowTrigger>(json!({ "kind": "schedule", "cron": "* * * * *", "timezone": "UTC", "x": 1 })).is_err());
    }

    #[test]
    fn run_params_default_to_a_real_run_and_refuse_unknown_fields() {
        let params: RunWorkflowParams = serde_json::from_value(json!({ "workflowId": "w", "requestId": "r" })).unwrap();
        assert!(!params.dry_run);
        assert!(serde_json::from_value::<RunWorkflowParams>(json!({ "workflowId": "w", "requestId": "r", "x": 1 })).is_err());
        assert!(serde_json::from_value::<CancelWorkflowRunParams>(json!({ "runId": "r", "x": 1 })).is_err());
        assert!(serde_json::from_value::<ListWorkflowRunsParams>(json!({ "limit": 5, "x": 1 })).is_err());
        assert!(serde_json::from_value::<WriteWorkflowSettingsParams>(json!({ "settings": { "paused": false, "quotaReservePercent": 25, "x": 1 } })).is_err());
        assert_eq!(serde_json::to_value(WorkflowRunStatus::WaitingApproval).unwrap(), json!("waiting_approval"));
        assert_eq!(serde_json::to_value(WorkflowTriggerKind::CatchUp).unwrap(), json!("catch_up"));
    }

    #[test]
    fn a_step_names_its_own_servers_and_files_only_when_set() {
        let mut value = definition();
        value["steps"][0]["servers"] = json!(["claude_ai_Slack"]);
        value["steps"].as_array_mut().unwrap().push(json!({
            "harness": "codex", "model": "gpt-5.5", "instructions": "Fix it.", "servers": [], "files": "worktree"
        }));
        let parsed: WorkflowDefinition = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(parsed.steps[0].servers.as_deref(), Some(&["claude_ai_Slack".to_owned()][..]));
        assert_eq!(parsed.steps[0].files, None);
        assert_eq!(parsed.steps[1].files, Some(WorkflowFiles::Worktree));
        assert_eq!(serde_json::to_value(&parsed).unwrap(), value);
        let plain: WorkflowDefinition = serde_json::from_value(definition()).unwrap();
        assert_eq!(serde_json::to_value(&plain).unwrap(), definition());
        let mut unknown = definition();
        unknown["steps"][0]["grants"] = json!([]);
        assert!(serde_json::from_value::<WorkflowDefinition>(unknown).is_err(), "a step still refuses unknown fields");
    }

    #[test]
    fn a_run_from_before_steps_reads_with_none() {
        let run = json!({
            "id": "r", "workflowId": "w", "revisionId": "v", "triggerKind": "manual", "missedSlots": 0, "dryRun": false,
            "status": "succeeded", "failureCode": null, "summary": null, "sessionId": "s", "quotaUnknown": false,
            "costMicrousd": null, "tokens": null, "unread": false, "scheduledFor": null, "startedAt": null,
            "finishedAt": null, "createdAt": "now"
        });
        let parsed: WorkflowRun = serde_json::from_value(run).unwrap();
        assert!(parsed.steps.is_empty());
    }

    #[test]
    fn save_without_an_id_creates() {
        let params: SaveWorkflowParams = serde_json::from_value(json!({ "definition": definition() })).unwrap();
        assert_eq!(params.workflow_id, None);
    }

    #[test]
    fn workflow_repo_file_fields_are_optional_and_round_trip() {
        let bare = json!({
            "id": "w1", "enabled": true, "disabledReason": null,
            "revisionId": "r1", "revision": 1, "approved": false, "approvedAt": null,
            "definition": definition(), "createdAt": "now", "updatedAt": "now"
        });
        let parsed: Workflow = serde_json::from_value(bare.clone()).unwrap();
        assert_eq!(parsed.repo_file_path, None);
        assert_eq!(parsed.repo_file_error, None);
        assert_eq!(serde_json::to_value(&parsed).unwrap(), bare);

        let mut with_file = bare;
        with_file["repoFilePath"] = json!(".bridge/workflows/morning-brief.toml");
        with_file["repoFileError"] = json!("could not write");
        let parsed: Workflow = serde_json::from_value(with_file.clone()).unwrap();
        assert_eq!(parsed.repo_file_path.as_deref(), Some(".bridge/workflows/morning-brief.toml"));
        assert_eq!(parsed.repo_file_error.as_deref(), Some("could not write"));
        assert_eq!(serde_json::to_value(&parsed).unwrap(), with_file);
    }
}
