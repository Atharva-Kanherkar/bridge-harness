use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiskVolume {
    pub mount_point: String,
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub used_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiskEntry {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size_bytes: Option<u64>,
    pub item_count: Option<u64>,
    pub measuring: bool,
    pub partial: bool,
    pub modified_at: Option<String>,
    pub protected_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScanDirectoryParams {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiskListing {
    pub path: String,
    pub parent: Option<String>,
    pub size_bytes: u64,
    pub measuring: bool,
    pub unreadable: Option<String>,
    pub entries: Vec<DiskEntry>,
    pub omitted_count: u64,
    pub omitted_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiskSuggestion {
    pub id: String,
    pub label: String,
    pub group: String,
    pub description: String,
    pub path: String,
    pub size_bytes: Option<u64>,
    pub measuring: bool,
    pub safety: String,
    #[serde(default)]
    pub protected_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiskOverview {
    pub volume: Option<DiskVolume>,
    pub home: String,
    pub suggestions: Vec<DiskSuggestion>,
    pub measuring: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeletePathsParams {
    pub paths: Vec<String>,
    #[serde(default)]
    pub permanent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiskDeleteFailure {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiskDeleteResult {
    pub deleted: Vec<String>,
    pub failed: Vec<DiskDeleteFailure>,
    pub bytes_freed: u64,
    pub trashed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmptyTrashResult {
    pub emptied: bool,
    pub detail: Option<String>,
}
