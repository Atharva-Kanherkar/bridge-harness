use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const ACCOUNT_MEMORY_SCOPE: &str = "account:local";
pub const MAX_MEMORY_BODY_CHARS: usize = 4000;
pub const MAX_MEMORY_LIST_LIMIT: u32 = 50;
pub const MEMORY_KINDS: [&str; 4] = ["preference", "fact", "decision", "constraint"];
pub const MEMORY_LAYER: &str = "memory";
pub const TASTE_LAYER: &str = "taste";
pub const MEMORY_LAYERS: [&str; 2] = [MEMORY_LAYER, TASTE_LAYER];

fn memory_layer() -> String {
    MEMORY_LAYER.to_string()
}

fn is_memory_layer(layer: &str) -> bool {
    layer == MEMORY_LAYER
}

fn is_zero_score(score: &f64) -> bool {
    *score == 0.0
}

fn is_zero_count(count: &u32) -> bool {
    *count == 0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveMemoryRecordParams {
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListMemoryRecordsParams {
    pub scope_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteMemoryRecordParams {
    pub record_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecord {
    pub id: String,
    pub scope_key: String,
    pub kind: String,
    pub body: String,
    pub provenance: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence_bps: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supersedes: Option<String>,
    pub valid_from: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict_group: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default = "memory_layer", skip_serializing_if = "is_memory_layer")]
    pub layer: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_globs: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "is_zero_score")]
    pub outcome_score: f64,
    #[serde(default, skip_serializing_if = "is_zero_count")]
    pub evidence_count: u32,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_reason: Option<String>,
    #[serde(default = "private_visibility", skip_serializing_if = "is_private_visibility")]
    pub visibility: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_owner_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_owner_name: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub locked: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
}

fn private_visibility() -> String {
    "private".to_string()
}

fn is_private_visibility(visibility: &str) -> bool {
    visibility.is_empty() || visibility == "private"
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListMemoryRecordsAsOfParams {
    pub scope_key: String,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListMemoryRecordsResult {
    pub scope_key: String,
    pub records: Vec<MemoryRecord>,
    #[serde(default)]
    pub total: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupersedeMemoryRecordParams {
    pub record_id: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApproveMemoryRecordParams {
    pub record_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RejectMemoryRecordParams {
    pub record_id: String,
}

pub const MAX_MEMORY_REVIEW_BATCH: usize = 200;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewMemoryRecordsParams {
    pub scope_key: String,
    #[serde(default)]
    pub approve: Vec<String>,
    #[serde(default)]
    pub reject: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryReviewRefusal {
    pub id: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewMemoryRecordsResult {
    pub scope_key: String,
    pub approved: Vec<String>,
    pub rejected: Vec<String>,
    pub refused: Vec<MemoryReviewRefusal>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateExtractionSettingsParams {
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryExtractionRun {
    pub status: String,
    pub proposal_count: i64,
    #[serde(default)]
    pub known_count: i64,
    pub observed_tokens: i64,
    pub spend_microusd: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryExtractionSettings {
    pub scope_key: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run: Option<MemoryExtractionRun>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateConsolidationSettingsParams {
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_records: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_removal: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub debounce_seconds: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dream_hour: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConsolidationRun {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    pub status: String,
    pub applied_count: i64,
    pub refused_count: i64,
    pub observed_tokens: i64,
    pub spend_microusd: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConsolidationSettings {
    pub scope_key: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub max_records: i64,
    pub allow_removal: bool,
    pub debounce_seconds: i64,
    #[serde(default = "default_dream_hour")]
    pub dream_hour: i64,
    pub held_records: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run: Option<MemoryConsolidationRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryModelChoice {
    pub harness: String,
    pub model: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemoryModelSource {
    User,
    ChatDefault,
    Standard,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedMemoryModel {
    pub harness: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub source: MemoryModelSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SkippedMemoryModel {
    pub harness: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub source: MemoryModelSource,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryModelSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned: Option<MemoryModelChoice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved: Option<ResolvedMemoryModel>,
    pub skipped: Vec<SkippedMemoryModel>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetMemoryModelParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryInjectionSettings {
    pub scope_key: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetMemoryInjectionParams {
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetPacketAuditParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryPacketItem {
    pub record_id: String,
    pub body: String,
    pub kind: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryPacketAudit {
    pub session_id: String,
    pub selected: Vec<MemoryPacketItem>,
    pub token_estimate: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecallStat {
    pub id: String,
    pub recalls: i64,
    pub last_recalled_day: i64,
    pub in_packet_ratio: f64,
    pub daily: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryExclusionCount {
    pub code: String,
    pub count: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryKindUse {
    pub kind: String,
    pub active: i64,
    pub recalled: i64,
    pub recalls: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecallStats {
    pub per_record: Vec<MemoryRecallStat>,
    pub injections_per_day: Vec<i64>,
    pub budget_chars_used: i64,
    pub budget_chars_max: i64,
    pub packets: i64,
    pub packets_with_memories: i64,
    pub active_records: i64,
    pub recalled_records: i64,
    pub by_kind: Vec<MemoryKindUse>,
    pub exclusions: Vec<MemoryExclusionCount>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryActivityEntry {
    pub source: String,
    pub status: String,
    pub applied: i64,
    pub refused: i64,
    #[serde(default)]
    pub known: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default)]
    pub spend_microusd: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dream: Option<MemoryDreamTally>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDreamTally {
    pub merged: i64,
    pub corrected: i64,
    pub expired: i64,
    pub grouped: i64,
    pub retired: i64,
    pub approved: i64,
    pub rejected: i64,
    pub kept: i64,
    pub undone: i64,
    #[serde(default)]
    pub sorted: i64,
    #[serde(default)]
    pub topics: i64,
}

fn default_dream_hour() -> i64 {
    3
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDreamStarted {
    pub run_id: String,
    pub already_open: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetDreamReportParams {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UndoDreamParams {
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UndoDreamOperationParams {
    pub run_id: String,
    pub op_index: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDreamRecord {
    pub id: String,
    pub body: String,
    pub kind: String,
    pub status: String,
    pub pin: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDreamOperation {
    pub index: i64,
    pub operation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub before: Vec<MemoryDreamRecord>,
    pub after: Vec<MemoryDreamRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undone_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDreamReport {
    pub run_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    pub status: String,
    pub at: String,
    pub spend_microusd: i64,
    pub operations: Vec<MemoryDreamOperation>,
    pub kept: i64,
    pub refused: i64,
    pub deferred: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDreamSkip {
    pub index: i64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDreamUndoResult {
    pub report: MemoryDreamReport,
    pub skipped: Vec<MemoryDreamSkip>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCleanupSuggestion {
    pub record: MemoryRecord,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duplicate_of: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCleanupSuggestions {
    pub scope_key: String,
    pub suggestions: Vec<MemoryCleanupSuggestion>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CleanUpParams {
    #[serde(default)]
    pub retire: Vec<String>,
    #[serde(default)]
    pub keep: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCleanUpResult {
    pub retired: Vec<String>,
    pub kept: Vec<String>,
    pub refused: Vec<MemoryReviewRefusal>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryTopicRecord {
    pub id: String,
    pub status: String,
    pub kind: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryTopic {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub records: Vec<MemoryTopicRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryTopics {
    pub scope_key: String,
    pub topics: Vec<MemoryTopic>,
    pub unsorted: Vec<MemoryTopicRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sorted_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryActivityLog {
    pub entries: Vec<MemoryActivityEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetInsightsParams {
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryInsightsReport {
    pub headline: String,
    pub summary: String,
    pub highlights: Vec<crate::messages::UsageInsightHighlight>,
    pub themes: Vec<crate::messages::UsageInsightTheme>,
    pub recommendations: Vec<String>,
    pub stats: MemoryRecallStats,
    pub memories_analysed: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryInsightsResult {
    pub status: crate::messages::UsageInsightsStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<MemoryInsightsReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCapabilities {
    pub ledger: MemoryLedgerCapability,
    pub provider_native: Vec<ProviderMemoryCommand>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryLedgerCapability {
    pub exists: bool,
    pub scope_key: String,
    pub max_body_chars: u32,
    pub kinds: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderMemoryCommand {
    pub harness: String,
    pub command: String,
    pub description: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record_json() -> serde_json::Value {
        json!({
            "id": "r", "scopeKey": "account:local", "kind": "preference", "body": "Uses bun",
            "provenance": "user_explicit", "status": "active", "validFrom": "t",
            "createdAt": "t", "updatedAt": "t"
        })
    }

    #[test]
    fn a_memory_reads_and_writes_as_it_did_before_layers() {
        let record: MemoryRecord = serde_json::from_value(record_json()).unwrap();
        assert_eq!((record.layer.as_str(), record.path_globs.clone(), record.outcome_score, record.evidence_count), (MEMORY_LAYER, None, 0.0, 0));
        assert_eq!(serde_json::to_value(&record).unwrap(), record_json(), "no new keys on a memory");
    }

    #[test]
    fn a_taste_rule_carries_its_layer_paths_trust_and_evidence() {
        let mut wire = record_json();
        wire["layer"] = json!("taste");
        wire["pathGlobs"] = json!(["src/**"]);
        wire["outcomeScore"] = json!(2.5);
        wire["evidenceCount"] = json!(4);
        let record: MemoryRecord = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(record.layer, TASTE_LAYER);
        assert_eq!(record.path_globs.as_deref(), Some(&["src/**".to_string()][..]));
        assert_eq!((record.outcome_score, record.evidence_count), (2.5, 4));
        assert_eq!(serde_json::to_value(&record).unwrap(), wire);
        let params: ListMemoryRecordsParams =
            serde_json::from_value(json!({"scopeKey": "project:a/b", "layer": "taste"})).unwrap();
        assert_eq!(params.layer.as_deref(), Some("taste"));
    }

    #[test]
    fn list_pages_and_review_batches_have_camel_case_wire_shapes() {
        let params: ListMemoryRecordsParams = serde_json::from_value(json!({
            "scopeKey": "account:local",
            "status": "proposed",
            "cursor": "abc",
            "limit": 25
        }))
        .unwrap();
        assert_eq!(params.cursor.as_deref(), Some("abc"));
        assert_eq!(params.limit, Some(25));
        let result = ListMemoryRecordsResult {
            scope_key: "account:local".into(),
            records: Vec::new(),
            total: 138,
            next_cursor: Some("next".into()),
        };
        let wire = serde_json::to_value(&result).unwrap();
        assert_eq!(wire["total"], json!(138));
        assert_eq!(wire["nextCursor"], json!("next"));
        let last = ListMemoryRecordsResult { next_cursor: None, ..result };
        assert!(serde_json::to_value(&last).unwrap().get("nextCursor").is_none());

        let review: ReviewMemoryRecordsParams =
            serde_json::from_value(json!({ "scopeKey": "account:local", "approve": ["a"] })).unwrap();
        assert_eq!(review.approve, vec!["a".to_string()]);
        assert!(review.reject.is_empty(), "an omitted list is empty");
        assert!(serde_json::from_value::<ReviewMemoryRecordsParams>(json!({
            "scopeKey": "account:local",
            "approveAll": true
        }))
        .is_err());
    }

    #[test]
    fn memory_model_settings_have_camel_case_wire_shapes() {
        let settings = MemoryModelSettings {
            pinned: None,
            resolved: Some(ResolvedMemoryModel {
                harness: "claude".into(),
                model: Some("claude-haiku-5-5".into()),
                source: MemoryModelSource::ChatDefault,
            }),
            skipped: vec![SkippedMemoryModel {
                harness: "codex".into(),
                model: None,
                source: MemoryModelSource::User,
                reason: "no per-tool authority".into(),
            }],
        };
        let wire = serde_json::to_value(&settings).unwrap();
        assert!(wire.get("pinned").is_none(), "no pin is absent, not null");
        assert_eq!(wire["resolved"]["source"], json!("chat_default"));
        assert_eq!(wire["resolved"]["model"], json!("claude-haiku-5-5"));
        assert_eq!(wire["skipped"][0]["source"], json!("user"));
        assert!(wire["skipped"][0].get("model").is_none());

        let clear: SetMemoryModelParams = serde_json::from_value(json!({})).unwrap();
        assert_eq!(clear, SetMemoryModelParams { harness: None, model: None });
        let pin: SetMemoryModelParams =
            serde_json::from_value(json!({ "harness": "claude", "model": "claude-haiku-5-5" })).unwrap();
        assert_eq!(pin.model.as_deref(), Some("claude-haiku-5-5"));
        assert!(serde_json::from_value::<SetMemoryModelParams>(json!({ "account": "x" })).is_err());
    }

    #[test]
    fn already_known_counts_default_to_zero_from_an_older_daemon() {
        let run: MemoryExtractionRun = serde_json::from_value(json!({
            "status": "completed", "proposalCount": 1, "observedTokens": 10, "spendMicrousd": 5, "updatedAt": "now"
        }))
        .unwrap();
        assert_eq!(run.known_count, 0);
        let wire = serde_json::to_value(MemoryExtractionRun { known_count: 3, ..run }).unwrap();
        assert_eq!(wire["knownCount"], json!(3));
        let entry: MemoryActivityEntry = serde_json::from_value(json!({
            "source": "extraction", "status": "completed", "applied": 2, "refused": 0, "at": "now"
        }))
        .unwrap();
        assert_eq!(entry.known, 0);
        assert_eq!(serde_json::to_value(MemoryActivityEntry { known: 4, ..entry }).unwrap()["known"], json!(4));
    }

    #[test]
    fn cleanup_and_topic_shapes_are_camel_case() {
        let params: CleanUpParams = serde_json::from_value(json!({ "retire": ["a"] })).unwrap();
        assert_eq!((params.retire.len(), params.keep.len()), (1, 0));
        assert!(serde_json::from_value::<CleanUpParams>(json!({ "remove": ["a"] })).is_err());
        let topics = MemoryTopics {
            scope_key: "account:local".into(),
            topics: vec![MemoryTopic {
                id: "t".into(),
                name: "Shipping code".into(),
                summary: None,
                records: vec![MemoryTopicRecord { id: "m".into(), status: "active".into(), kind: "fact".into(), body: "b".into() }],
            }],
            unsorted: Vec::new(),
            sorted_at: None,
        };
        assert_eq!(
            serde_json::to_value(topics).unwrap(),
            json!({ "scopeKey": "account:local", "unsorted": [], "topics": [{ "id": "t", "name": "Shipping code",
                "records": [{ "id": "m", "status": "active", "kind": "fact", "body": "b" }] }] })
        );
        let tally: MemoryDreamTally = serde_json::from_value(json!({
            "merged": 1, "corrected": 0, "expired": 0, "grouped": 0, "retired": 0, "approved": 0, "rejected": 0, "kept": 0, "undone": 0
        }))
        .unwrap();
        assert_eq!((tally.sorted, tally.topics), (0, 0), "a pre-1.112 daemon never sorted");
    }

    #[test]
    fn dream_shapes_are_camel_case_and_default_from_an_older_daemon() {
        let entry: MemoryActivityEntry = serde_json::from_value(json!({
            "source": "consolidation", "status": "completed", "applied": 2, "refused": 0, "at": "now"
        }))
        .unwrap();
        assert_eq!((entry.run_id.as_deref(), entry.spend_microusd, entry.dream.as_ref()), (None, 0, None));
        let wire = serde_json::to_value(MemoryActivityEntry {
            run_id: Some("r".into()),
            spend_microusd: 40_000,
            dream: Some(MemoryDreamTally { merged: 6, approved: 4, sorted: 12, topics: 5, ..MemoryDreamTally::default() }),
            ..entry
        })
        .unwrap();
        assert_eq!(wire["runId"], json!("r"));
        assert_eq!(wire["spendMicrousd"], json!(40_000));
        assert_eq!(wire["dream"]["merged"], json!(6));
        assert_eq!(wire["dream"]["undone"], json!(0));

        let settings: MemoryConsolidationSettings = serde_json::from_value(json!({
            "scopeKey": "account:local", "mode": "propose", "maxRecords": 200, "allowRemoval": false,
            "debounceSeconds": 600, "heldRecords": 3
        }))
        .unwrap();
        assert_eq!(settings.dream_hour, 3, "a pre-1.63 daemon dreams at 03:00");
        let update: UpdateConsolidationSettingsParams =
            serde_json::from_value(json!({ "mode": "off", "dreamHour": 5 })).unwrap();
        assert_eq!(update.dream_hour, Some(5));

        let undo: UndoDreamOperationParams = serde_json::from_value(json!({ "runId": "r", "opIndex": 2 })).unwrap();
        assert_eq!(undo.op_index, 2);
        assert!(serde_json::from_value::<UndoDreamParams>(json!({ "runId": "r", "x": 1 })).is_err());
        let report = MemoryDreamReport {
            run_id: "r".into(),
            trigger: Some("nightly".into()),
            status: "completed".into(),
            at: "now".into(),
            spend_microusd: 1,
            operations: vec![MemoryDreamOperation {
                index: 0,
                operation: "merge".into(),
                reason: None,
                before: vec![MemoryDreamRecord { id: "a".into(), body: "b".into(), kind: "fact".into(), status: "active".into(), pin: false, expires_at: None }],
                after: vec![],
                undone_at: None,
            }],
            kept: 1,
            refused: 0,
            deferred: 0,
        };
        let wire = serde_json::to_value(MemoryDreamUndoResult { report, skipped: vec![MemoryDreamSkip { index: 0, reason: "changed".into() }] }).unwrap();
        assert_eq!(wire["report"]["runId"], json!("r"));
        assert_eq!(wire["report"]["spendMicrousd"], json!(1));
        assert!(wire["report"]["operations"][0].get("undoneAt").is_none());
        assert!(wire["report"]["operations"][0]["before"][0].get("expiresAt").is_none());
        assert_eq!(wire["skipped"][0]["index"], json!(0));
        let started = serde_json::to_value(MemoryDreamStarted { run_id: "r".into(), already_open: true }).unwrap();
        assert_eq!(started["alreadyOpen"], json!(true));
    }

    #[test]
    fn save_and_list_refuse_unknown_fields_and_null_scope() {
        assert!(
            serde_json::from_value::<SaveMemoryRecordParams>(json!({})).is_err(),
            "body is required"
        );
        assert!(serde_json::from_value::<SaveMemoryRecordParams>(json!({
            "body": "pin",
            "scopeKey": "account:local"
        }))
        .is_err());
        assert!(serde_json::from_value::<SaveMemoryRecordParams>(json!({
            "body": "pin",
            "workspaceId": "w"
        }))
        .is_err());
        assert!(
            serde_json::from_value::<ListMemoryRecordsParams>(json!({})).is_err(),
            "scopeKey is required"
        );
        assert!(serde_json::from_value::<ListMemoryRecordsParams>(json!({
            "scopeKey": "account:local",
            "includeDeleted": true
        }))
        .is_err());
        assert!(serde_json::from_value::<SaveMemoryRecordParams>(json!({ "body": "pin" })).is_ok());
        assert!(serde_json::from_value::<ListMemoryRecordsParams>(json!({
            "scopeKey": "account:local"
        }))
        .is_ok());
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRetentionSettings {
    pub scope_key: String,
    pub proposal_ttl_days: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retire_unused_after_days: Option<i64>,
    pub max_proposals: i64,
    pub max_active: i64,
    pub held_active: i64,
    pub held_proposals: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetRetentionSettingsParams {
    pub proposal_ttl_days: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retire_unused_after_days: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_proposals: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreMemoryRecordParams {
    pub record_id: String,
}
