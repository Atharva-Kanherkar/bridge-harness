//! Bridge Cloud sync: whether this host syncs, and the person's switch per
//! collection. Nothing here carries a token or a record's payload.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    /// A cloud address exists, this host can sign in, and someone is signed
    /// in. False leaves Bridge working exactly as it does without sync.
    pub available: bool,
    /// Why it is not available, in words a person can act on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// A pass is running now.
    pub syncing: bool,
    /// What went wrong with the last pass, in plain words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Every collection this build can sync, on or off.
    pub collections: Vec<SyncCollectionStatus>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncCollectionStatus {
    pub collection: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<String>,
    /// Local changes still to send.
    pub pending: u32,
    /// A problem with this collection: a change that was refused, or one that
    /// could not be applied. In plain words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Turn one collection on or off for the signed-in person. Off stops pushing
/// and pulling it and clears nothing.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetSyncCollectionParams {
    pub collection: String,
    pub enabled: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_status_is_camel_case_and_leaves_out_what_is_absent() {
        let status = SyncStatus {
            available: true,
            syncing: false,
            collections: vec![SyncCollectionStatus {
                collection: "settings".into(),
                enabled: true,
                last_synced_at: Some("2026-11-30T00:00:00.000Z".into()),
                pending: 2,
                last_error: None,
            }],
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({
                "available": true,
                "syncing": false,
                "collections": [{ "collection": "settings", "enabled": true, "lastSyncedAt": "2026-11-30T00:00:00.000Z", "pending": 2 }],
            })
        );
        let unavailable = SyncStatus { reason: Some("Sign in to Bridge to sync.".into()), ..Default::default() };
        assert_eq!(serde_json::to_value(&unavailable).unwrap()["reason"], "Sign in to Bridge to sync.");
    }

    #[test]
    fn the_switch_refuses_unknown_fields() {
        let ok: SetSyncCollectionParams = serde_json::from_value(json!({ "collection": "settings", "enabled": true })).unwrap();
        assert!(ok.enabled);
        assert!(serde_json::from_value::<SetSyncCollectionParams>(json!({ "collection": "settings", "enabled": true, "ownerId": "own_x" })).is_err());
        assert!(serde_json::from_value::<SetSyncCollectionParams>(json!({ "collection": "settings" })).is_err());
    }
}
