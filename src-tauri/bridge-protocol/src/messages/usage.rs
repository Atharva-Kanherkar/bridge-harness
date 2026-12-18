use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum UsageResolution {
    Day,
    Hour,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageCostSource {
    ProviderReported,
    ModelPriced,
    Unpriced,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SummaryParams {
    pub since_day: String,
    pub until_day: String,
    pub resolution: UsageResolution,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub include_imported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_dashboard: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_time: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucketTotals {
    pub uncached_input_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub output_tokens: i64,
    pub reasoning_tokens: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub day: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hour_start: Option<String>,
    pub harness: String,
    pub model: String,
    pub totals: UsageBucketTotals,
    pub cost_microusd: i64,
    pub cache_savings_microusd: i64,
    pub cost_source: UsageCostSource,
    pub records: i64,
    pub unpriced_records: i64,
    pub sessions: Option<i64>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageHistoryOrigin {
    #[default]
    Local,
    Dashboard,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummarySource {
    pub id: String,
    #[serde(default)]
    pub origin: UsageHistoryOrigin,
    pub agent: String,
    pub provider: String,
    pub coverage_state: String,
    pub coverage_reason: Option<String>,
    pub records_imported: i64,
    pub records_skipped: i64,
    pub last_successful_scan_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsagePricingStatus {
    pub status: String,
    pub fetched_at: Option<String>,
    pub snapshot_date: String,
    pub source: String,
    pub known_models: i64,
    pub overrides: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryResult {
    pub since_day: String,
    pub until_day: String,
    pub time_zone: String,
    pub resolution: UsageResolution,
    pub buckets: Vec<UsageBucket>,
    pub sources: Vec<UsageSummarySource>,
    pub pricing: UsagePricingStatus,
    pub scan_duration_ms: i64,
    pub duplicates_dropped: i64,
    pub live_records: i64,
    pub imported_records: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsagePriceOverride {
    pub model: String,
    pub input_microusd_per_mtok: i64,
    pub output_microusd_per_mtok: i64,
    pub cache_read_microusd_per_mtok: Option<i64>,
    pub cache_write_microusd_per_mtok: Option<i64>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct ListUsagePriceOverridesResult(pub Vec<UsagePriceOverride>);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetPriceOverrideParams {
    pub model: String,
    pub input_microusd_per_mtok: i64,
    pub output_microusd_per_mtok: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_microusd_per_mtok: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_microusd_per_mtok: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClearPriceOverrideParams {
    pub model: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageImporterCapability {
    Supported,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageCoverageState {
    Complete,
    Partial,
    Stale,
    Unsupported,
    Unreadable,
    Empty,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageHistorySource {
    pub id: String,
    #[serde(default)]
    pub origin: UsageHistoryOrigin,
    pub agent: String,
    pub provider: String,
    pub location: String,
    pub detected_version: Option<String>,
    pub capability: UsageImporterCapability,
    pub coverage_state: UsageCoverageState,
    pub coverage_reason: Option<String>,
    pub coverage_start_at: Option<String>,
    pub coverage_end_at: Option<String>,
    pub records_imported: i64,
    pub records_skipped: i64,
    pub last_successful_scan_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct ListHistorySourcesResult(pub Vec<UsageHistorySource>);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScanHistoryParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_records: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageHistoryScanOutcome {
    pub source_id: String,
    pub agent: String,
    pub provider: String,
    pub location: String,
    pub capability: UsageImporterCapability,
    pub coverage: UsageCoverageState,
    pub records_imported: i64,
    pub records_skipped: i64,
    pub next_cursor: Option<String>,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScanHistoryResult {
    pub sources: Vec<UsageHistoryScanOutcome>,
    pub records_imported: i64,
    pub records_skipped: i64,
    pub duration_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InsightsParams {
    pub window_days: i64,
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageInsightsStatus {
    Ready,
    Unavailable,
    Failed,
    Empty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageInsightTone {
    Neutral,
    Good,
    Watch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightHighlight {
    pub title: String,
    pub detail: String,
    pub tone: UsageInsightTone,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightTheme {
    pub label: String,
    pub share: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightHarness {
    pub harness: String,
    pub processed_tokens: i64,
    pub cost_microusd: i64,
    pub records: i64,
    pub sessions: i64,
    pub prompts: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightHour {
    pub hour: i64,
    pub prompts: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightDay {
    pub day: String,
    pub processed_tokens: i64,
    pub prompts: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightGithub {
    pub repositories: i64,
    pub open_prs: i64,
    pub draft_prs: i64,
    pub failing_checks: i64,
    pub awaiting_review: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightsReport {
    pub headline: String,
    pub summary: String,
    pub highlights: Vec<UsageInsightHighlight>,
    pub themes: Vec<UsageInsightTheme>,
    pub recommendations: Vec<String>,
    pub harnesses: Vec<UsageInsightHarness>,
    pub hours: Vec<UsageInsightHour>,
    pub days: Vec<UsageInsightDay>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github: Option<UsageInsightGithub>,
    pub prompts_analysed: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightsResult {
    pub status: UsageInsightsStatus,
    pub window_days: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<UsageInsightsReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum OrgInsightScope {
    Org,
    #[serde(rename_all = "camelCase")]
    Team { team_id: String },
    #[serde(rename_all = "camelCase")]
    Person {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        person_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunOrgInsightParams {
    pub org_id: String,
    pub scope: OrgInsightScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListOrgInsightsParams {
    pub org_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<OrgInsightScope>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OrgInsightRunStatus {
    Ready,
    Failed,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgInsightRisk {
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgInsightRecommendation {
    pub title: String,
    pub why: String,
    pub action: String,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgInsightReport {
    pub headline: String,
    pub summary: String,
    pub highlights: Vec<UsageInsightHighlight>,
    pub risks: Vec<OrgInsightRisk>,
    pub recommendations: Vec<OrgInsightRecommendation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgInsightPeriod {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgInsightPerson {
    pub person_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgInsight {
    pub insight_id: String,
    pub scope: String,
    pub scope_name: String,
    pub period: OrgInsightPeriod,
    pub harness: String,
    pub model: String,
    pub report: OrgInsightReport,
    pub names: std::collections::BTreeMap<String, OrgInsightPerson>,
    pub created_by: OrgInsightPerson,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageRunOrgInsightResult {
    pub status: OrgInsightRunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insight: Option<OrgInsight>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftOrgPlaybookParams {
    pub org_id: String,
    pub target_owner_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finding_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OrgPlaybookDraftStatus {
    Ready,
    Nothing,
    Failed,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageDraftOrgPlaybookResult {
    pub status: OrgPlaybookDraftStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playbook: Option<super::sync::Playbook>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgInsightMayGenerate {
    pub org: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub teams: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageListOrgInsightsResult {
    pub level: i64,
    pub may_generate: OrgInsightMayGenerate,
    pub insights: Vec<OrgInsight>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub console_url: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    #[test]
    fn usage_params_refuse_unknown_fields_and_spell_enums_on_the_wire() {
        let params: SummaryParams = serde_json::from_value(json!({
            "sinceDay": "2026-01-01", "untilDay": "2026-01-07", "resolution": "day", "includeImported": true
        }))
        .unwrap();
        assert_eq!(params.resolution, UsageResolution::Day);
        assert_eq!(round_trip(&params), params);
        assert!(serde_json::from_value::<SummaryParams>(json!({
            "sinceDay": "2026-01-01", "untilDay": "2026-01-07", "resolution": "day", "includeImported": true, "extra": 1
        }))
        .is_err());
        assert_eq!(serde_json::to_value(UsageCostSource::ProviderReported).unwrap(), json!("provider_reported"));
        assert_eq!(serde_json::to_value(UsageResolution::Hour).unwrap(), json!("hour"));
    }

    #[test]
    fn a_day_bucket_omits_hour_start() {
        let bucket = UsageBucket {
            day: "2026-01-01".into(),
            hour_start: None,
            harness: "codex".into(),
            model: "gpt-5".into(),
            totals: UsageBucketTotals {
                uncached_input_tokens: 1,
                cache_read_tokens: 2,
                cache_write_tokens: 3,
                output_tokens: 4,
                reasoning_tokens: 1,
            },
            cost_microusd: 5,
            cache_savings_microusd: 1,
            cost_source: UsageCostSource::ModelPriced,
            records: 1,
            unpriced_records: 0,
            sessions: Some(1),
        };
        let wire = serde_json::to_value(&bucket).unwrap();
        assert!(wire.get("hourStart").is_none());
        assert_eq!(wire["costSource"], json!("model_priced"));
        assert_eq!(round_trip(&bucket), bucket);
    }

    #[test]
    fn insights_params_are_strict_and_a_result_round_trips() {
        let params: InsightsParams = serde_json::from_value(json!({ "windowDays": 30 })).unwrap();
        assert!(!params.refresh);
        assert!(serde_json::from_value::<InsightsParams>(json!({ "windowDays": 30, "extra": 1 })).is_err());
        let result = UsageInsightsResult {
            status: UsageInsightsStatus::Ready,
            window_days: 30,
            generated_at: Some("2026-09-10T00:00:00Z".into()),
            harness: Some("claude".into()),
            model: Some("sonnet".into()),
            report: Some(UsageInsightsReport {
                headline: "Steady week".into(),
                summary: "Most work landed in the afternoons.".into(),
                highlights: vec![UsageInsightHighlight { title: "Cache".into(), detail: "Two thirds of input was cached.".into(), tone: UsageInsightTone::Good }],
                themes: vec![UsageInsightTheme { label: "Refactors".into(), share: 0.4, example: None }],
                recommendations: vec!["Batch small edits.".into()],
                harnesses: vec![UsageInsightHarness { harness: "codex".into(), processed_tokens: 10, cost_microusd: 5, records: 2, sessions: 1, prompts: 3 }],
                hours: vec![UsageInsightHour { hour: 14, prompts: 3 }],
                days: vec![UsageInsightDay { day: "2026-09-09".into(), processed_tokens: 10, prompts: 3 }],
                github: None,
                prompts_analysed: 3,
            }),
            detail: None,
        };
        assert_eq!(round_trip(&result), result);
        assert_eq!(serde_json::to_value(UsageInsightsStatus::Unavailable).unwrap(), json!("unavailable"));
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordPresenceParams {
    pub minutes: Vec<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chats: Option<Vec<PresenceChat>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PresenceChat {
    pub session_id: String,
    pub minutes: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecordPresenceResult {
    pub recorded: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScreenTimeParams {
    pub since_day: String,
    pub until_day: String,
    #[serde(default)]
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeDay {
    pub day: String,
    pub human_seconds: i64,
    pub agent_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeTotals {
    pub human_seconds: i64,
    pub agent_seconds: i64,
    pub human_since_day: Option<String>,
    pub agent_since_day: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenTimeAgentHistory {
    Complete,
    Counting,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageScreenTimeResult {
    pub since_day: String,
    pub until_day: String,
    pub time_zone: String,
    pub days: Vec<ScreenTimeDay>,
    pub all_time: ScreenTimeTotals,
    pub agent_history: ScreenTimeAgentHistory,
    pub projects: Vec<ScreenTimeProject>,
    pub pull_requests: ScreenTimePullRequests,
    pub hours: Vec<ScreenTimeHour>,
    pub harnesses: Vec<ScreenTimeHarness>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeProject {
    pub project_id: Option<String>,
    pub name: String,
    pub human_seconds: i64,
    pub agent_seconds: i64,
    pub chats: i64,
    pub pull_requests: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimePullRequests {
    pub opened: i64,
    pub merged: i64,
    pub open: i64,
    pub closed: i64,
    pub repos: Vec<ScreenTimeRepo>,
    pub recent: Vec<ScreenTimePullRequest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeRepo {
    pub repo: String,
    pub opened: i64,
    pub merged: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimePullRequest {
    pub repo: String,
    pub number: i64,
    pub title: String,
    pub url: String,
    pub state: ScreenTimePullRequestState,
    pub opened_day: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenTimePullRequestState {
    Open,
    Merged,
    Closed,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeHour {
    pub hour: u8,
    pub human_seconds: i64,
    pub agent_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeHarness {
    pub harness: String,
    pub agent_seconds: i64,
    pub chats: i64,
}
