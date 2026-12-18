use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::Effort;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LimitRecoveryMode {
    #[default]
    Off,
    Resume,
    Backup,
    Failover,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct LimitRecoveryTarget {
    pub harness: String,
    pub model: Option<String>,
    pub effort: Option<Effort>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct LimitRecoverySettings {
    pub mode: LimitRecoveryMode,
    pub backup: Option<LimitRecoveryTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveLimitRecoverySettingsParams {
    pub settings: LimitRecoverySettings,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LimitRecoveryState {
    Pending,
    Acting,
    Done,
    Cancelled,
    GaveUp,
    Expired,
    Failed,
    Paused,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LimitRecoveryView {
    pub session_id: String,
    pub mode: LimitRecoveryMode,
    pub state: LimitRecoveryState,
    pub signal: String,
    pub reset_at: Option<String>,
    pub due_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<LimitRecoveryTarget>,
    pub target: LimitRecoveryTarget,
    pub switches_model: bool,
    pub attempts: u32,
    pub outcome: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LimitRecoveryStatusParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelLimitRecoveryParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResumeLimitRecoveryParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LimitRecoveryStatus {
    pub recovery: Option<LimitRecoveryView>,
}
