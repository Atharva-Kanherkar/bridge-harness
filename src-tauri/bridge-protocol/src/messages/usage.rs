//! Token and cost usage: day and hour roll-ups of the usage ledger, user
//! price overrides, and the explicit rate-table refresh.
//!
//! Every figure is an integer. Rates are micro-USD per million tokens, costs
//! are micro-USD, and a bucket with no rate is `unpriced` with zero cost while
//! its tokens still count. Summary and source listing read cached data.
//! `usage/refresh_rates` fetches prices; `usage/scan_history` also refreshes
//! enabled dashboard sources through their shared provider collectors.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Mirrors `bridge_core::usage_summary::UsageResolution`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum UsageResolution {
    Day,
    Hour,
}

/// Why a cost is what it is. Mirrors `bridge_core::usage_pricing::CostSource`.
///
/// - `provider_reported` — every row carried the provider's own figure.
/// - `model_priced` — a user override or the rate table priced at least one row.
/// - `unpriced` — tokens are known, rates are not; counted, not costed.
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
    /// Inclusive first day, `YYYY-MM-DD` in `timeZone`.
    pub since_day: String,
    /// Inclusive last day, `YYYY-MM-DD` in `timeZone`.
    pub until_day: String,
    pub resolution: UsageResolution,
    /// IANA zone to bucket days in; UTC when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    /// Restrict live rows to one workspace. Imported observations are
    /// device-wide and are never scoped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    /// Merge observations imported from provider transcripts, de-duplicated
    /// against live rows by provider session.
    pub include_imported: bool,
    /// Opt in to account dashboard history and nullable session counts.
    /// Older clients omit this and retain the original local-only result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_dashboard: Option<bool>,
    /// Inclusive UTC start, RFC 3339. Required for `hour` resolution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_time: Option<String>,
    /// Exclusive UTC end, RFC 3339, at most 24 hours after `sinceTime`.
    /// Required for `hour` resolution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_time: Option<String>,
}

/// Mirrors `bridge_core::usage_summary::UsageBucketTotals`. Mutually
/// exclusive buckets; `reasoningTokens` is a breakdown of `outputTokens`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucketTotals {
    pub uncached_input_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub output_tokens: i64,
    pub reasoning_tokens: i64,
}

/// One `(day, hourStart?, harness, model)` cell. Mirrors
/// `bridge_core::usage_summary::UsageBucket`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub day: String,
    /// UTC start of the hour, present only for hour resolution.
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
    /// Unavailable for account dashboards without session identifiers.
    pub sessions: Option<i64>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageHistoryOrigin {
    #[default]
    Local,
    Dashboard,
}

/// A history importer's standing. Mirrors
/// `bridge_core::usage_summary::UsageSummarySource`.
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

/// Where the rate table came from. Mirrors
/// `bridge_core::usage_pricing::PricingStatus`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsagePricingStatus {
    /// `bundled`, `fresh`, `cached`, or `unavailable`.
    pub status: String,
    pub fetched_at: Option<String>,
    pub snapshot_date: String,
    pub source: String,
    pub known_models: i64,
    pub overrides: i64,
}

/// Mirrors `bridge_core::usage_summary::UsageSummary`.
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

/// A user's rate for one model, micro-USD per million tokens. Mirrors
/// `bridge_core::usage_pricing::PriceOverride`.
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
    /// Defaults to the input rate when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_microusd_per_mtok: Option<i64>,
    /// Defaults to the input rate when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_microusd_per_mtok: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClearPriceOverrideParams {
    pub model: String,
}

/// Mirrors `bridge_core::analytics::ImporterCapability`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageImporterCapability {
    Supported,
    Unsupported,
}

/// Mirrors `bridge_core::analytics::CoverageState`.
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

/// A history source the importers know how to look for, with what has been
/// indexed from it. Mirrors `bridge_core::usage_history::UsageHistorySource`.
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
    /// Indexed local records, or cached events for a dashboard source.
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
    /// Records to import per source this call, clamped to 1..=10000.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_records: Option<u64>,
    /// Only these sources; every id must be one `list_history_sources`
    /// returned. All discovered sources when absent. Dashboard sources use
    /// the shared authenticated provider collector; no transcript is imported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_ids: Option<Vec<String>>,
}

/// Mirrors `bridge_core::usage_import::SourceScanOutcome`.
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

/// Mirrors `bridge_core::usage_import::ScanReport`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScanHistoryResult {
    pub sources: Vec<UsageHistoryScanOutcome>,
    pub records_imported: i64,
    pub records_skipped: i64,
    pub duration_ms: i64,
}

/// Params for `usage/insights`: the window to analyse and whether to run the
/// model again. Without `refresh` the last stored report for any window is
/// returned when one exists, so opening the tab costs nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InsightsParams {
    /// Days of history to read, ending today. Clamped to 1..=90 by the core.
    pub window_days: i64,
    /// Run the analysis again even when a stored report exists.
    #[serde(default)]
    pub refresh: bool,
}

/// How a run ended. `unavailable` means no harness could be asked (nothing
/// installed, or the one configured cannot run headless); `failed` names why
/// the run that started did not produce a report.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsageInsightsStatus {
    Ready,
    Unavailable,
    Failed,
    /// No report has ever been generated; nothing was attempted.
    Empty,
}

/// Emphasis on a highlight card, chosen by the model from a closed set.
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

/// One theme the model found across the prompts it was shown. `share` is the
/// model's estimate of the fraction of prompts it covers, 0–1.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightTheme {
    pub label: String,
    pub share: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example: Option<String>,
}

/// Bridge-computed, never model-authored: one harness's footprint in the window.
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

/// Bridge-computed: prompts sent per local hour of day, 24 entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightHour {
    pub hour: i64,
    pub prompts: i64,
}

/// Bridge-computed: one day's processed tokens, so the model's narrative can
/// be checked against the shape it is describing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightDay {
    pub day: String,
    pub processed_tokens: i64,
    pub prompts: i64,
}

/// Bridge-computed from `gh`, for the workspaces Bridge knows. Absent when the
/// GitHub CLI is missing or signed out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageInsightGithub {
    pub repositories: i64,
    pub open_prs: i64,
    pub draft_prs: i64,
    pub failing_checks: i64,
    pub awaiting_review: i64,
}

/// The report the Insights tab renders. Numbers come from Bridge's own ledgers
/// and are handed to the model as context; the prose comes from the model.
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
    /// The harness and model that wrote the prose.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<UsageInsightsReport>,
    /// Why there is no report, when there is none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Whose usage an org insight reads (#1437): the organization, a team and
/// every team inside it, or one person. A person scope without an id is the
/// caller.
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

/// Params for `usage/run_org_insight`: fetch the scope's digest from Bridge
/// Cloud, have the briefing harness write a report on it, check the report
/// and post it. `from` and `to` are inclusive UTC days; without them the
/// period is the 7 days ending yesterday.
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

/// Params for `usage/list_org_insights`: the reports the caller may read,
/// newest period first, optionally for one scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListOrgInsightsParams {
    pub org_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<OrgInsightScope>,
}

/// How an org insight run ended. `unavailable` means nothing was asked (signed
/// out, no Bridge Cloud, no harness, a scope the caller may not use, or
/// telemetry off); `failed` means a run started and no report was kept.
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
    /// `org`, a team name or a `Person N` label from the digest.
    pub target: String,
}

/// What the model wrote, as Bridge Cloud kept it. People appear as `Person N`.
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

/// A person the reader may name, behind a label or as the report's author.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgInsightPerson {
    pub person_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// One kept report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgInsight {
    pub insight_id: String,
    /// `org`, `team:<team id>` or `person:<person id>`.
    pub scope: String,
    pub scope_name: String,
    pub period: OrgInsightPeriod,
    pub harness: String,
    pub model: String,
    pub report: OrgInsightReport,
    /// Names for the labels whose person the reader may see; any other label
    /// stays `Person N`.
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
    /// Why there is no insight, when there is none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Params for `usage/draft_org_playbook` (#1440): fetch a playbook context
/// for a team or the organization the caller may write for, have the
/// briefing harness draft one rule from it, check it and post it as a
/// candidate for an admin to review. `findingId` puts that open finding
/// first in the context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftOrgPlaybookParams {
    pub org_id: String,
    pub target_owner_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finding_id: Option<String>,
}

/// How a playbook draft ended. `nothing` means the model found nothing worth
/// proposing; `unavailable` means nothing was asked (signed out, no harness,
/// a target the caller may not write for, or telemetry off); `failed` means a
/// run started and no candidate was kept.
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
    /// The candidate Bridge Cloud kept, when `ready`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playbook: Option<super::sync::Playbook>,
    /// Why there is no candidate, or the model's reason for `nothing`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Which scopes the caller may generate: `teams` is absent when any team is
/// theirs to use (an org owner or admin).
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
    /// The organization's capture level; 0 is off.
    pub level: i64,
    pub may_generate: OrgInsightMayGenerate,
    pub insights: Vec<OrgInsight>,
    /// The console's Insights page for the organization, when this build
    /// knows the console.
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

/// Params for `usage/record_presence`: epoch minutes (UTC, seconds / 60) in
/// which the person was active in a Bridge window. Recording a minute twice
/// stores it once, so a retry or a second window never double counts. Minutes
/// beyond the current one or older than 7 days are dropped; more than 1,440
/// in one call is refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordPresenceParams {
    pub minutes: Vec<i64>,
    /// Which chat was open in the window during some of those minutes, so
    /// your time can be split by project. A chat minute is kept only when
    /// the same minute is accepted from `minutes`; a minute keeps the first
    /// chat stored for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chats: Option<Vec<PresenceChat>>,
}

/// Minutes spent with one chat open.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PresenceChat {
    pub session_id: String,
    pub minutes: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecordPresenceResult {
    /// Minutes newly stored by this call.
    pub recorded: i64,
}

/// Params for `usage/screen_time`: an inclusive range of local days, at most
/// 92 of them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScreenTimeParams {
    /// Inclusive first day, `YYYY-MM-DD` in `time_zone`.
    pub since_day: String,
    /// Inclusive last day, `YYYY-MM-DD` in `time_zone`.
    pub until_day: String,
    /// IANA zone the caller lives in; UTC when absent.
    #[serde(default)]
    pub time_zone: Option<String>,
}

/// One local day. Your time is minutes the window was focused and in use;
/// agent time is minutes counted chats spent working, added across chats.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeDay {
    pub day: String,
    pub human_seconds: i64,
    pub agent_seconds: i64,
}

/// Everything ever recorded, regardless of the range asked for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeTotals {
    pub human_seconds: i64,
    pub agent_seconds: i64,
    /// Local day of the first recorded minute of your time.
    pub human_since_day: Option<String>,
    /// Local day of the first recorded minute of agent time.
    pub agent_since_day: Option<String>,
}

/// `counting` while entries written before Screen Time existed are still
/// being read; agent figures grow until it reads `complete`.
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
    /// One entry per day in the range, oldest first, zeros included.
    pub days: Vec<ScreenTimeDay>,
    pub all_time: ScreenTimeTotals,
    pub agent_history: ScreenTimeAgentHistory,
    /// Projects with any time or pull request in the range, busiest first.
    pub projects: Vec<ScreenTimeProject>,
    /// Pull requests agents opened from Bridge chats in the range.
    pub pull_requests: ScreenTimePullRequests,
    /// Hours 0 to 23 in the range's zone, every hour present.
    pub hours: Vec<ScreenTimeHour>,
    /// Agent time per harness in the range, largest first.
    pub harnesses: Vec<ScreenTimeHarness>,
}

/// One project's share of the range. Your time counts only minutes recorded
/// with a chat of this project open; agent time follows the agent-time
/// rules. `chats` is top-level chats that worked in the range.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeProject {
    /// Null for chats with no project.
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
    /// One entry per repository, most opened first.
    pub repos: Vec<ScreenTimeRepo>,
    /// The newest pull requests opened in the range, at most 6.
    pub recent: Vec<ScreenTimePullRequest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimeRepo {
    /// `owner/name`.
    pub repo: String,
    pub opened: i64,
    pub merged: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTimePullRequest {
    /// `owner/name`.
    pub repo: String,
    pub number: i64,
    pub title: String,
    pub url: String,
    pub state: ScreenTimePullRequestState,
    /// Local day it was opened.
    pub opened_day: String,
}

/// The last state Bridge read for the pull request.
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
