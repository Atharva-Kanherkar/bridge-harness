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
    /// The company that manages the signed-in person's cloud copy, once
    /// Bridge Cloud says one does. Absent for everyone else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed: Option<SyncManagedNotice>,
    /// What the company that manages the signed-in person records of their
    /// agent work, as Bridge Cloud last said. Absent for everyone else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<SyncTelemetry>,
}

/// The capture level the managing organization set, after the ceilings of
/// the person's teams. Read only: the organization's admins set it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncTelemetry {
    pub organization_name: String,
    /// 0 Off, 1 Usage, 2 Activity, 3 Prompts, 4 Transcripts. Each level
    /// records everything below it.
    pub level: u8,
    /// `owner/name` patterns Activity and above are recorded in. Absent is
    /// every repository; empty is none. Usage is never limited by it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repositories: Option<Vec<String>>,
    /// The level rose since the person last read about it, so the Account
    /// page says what is now recorded. Lowering it never sets this.
    pub notice_pending: bool,
}

/// A company manages this account: people who sign in with a company
/// identity, or whom its directory provisioned. Until `acknowledged`, sync
/// holds and the Account page explains what that means.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncManagedNotice {
    pub organization_name: String,
    /// The person read the notice; sync runs again.
    pub acknowledged: bool,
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
    /// Set when the organization that manages the signed-in person keeps
    /// this collection off: why, in plain words. The collection is off and
    /// cannot be turned on while this is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_reason: Option<String>,
}

/// Turn one collection on or off for the signed-in person. Off stops pushing
/// and pulling it and clears nothing.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetSyncCollectionParams {
    pub collection: String,
    pub enabled: bool,
}

/// The signed-in person's devices that can still sync. The current device
/// comes first, the rest by most recent `lastSeenAt`; a revoked one is left
/// out.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncDevices {
    pub devices: Vec<SyncDevice>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncDevice {
    pub id: String,
    pub name: String,
    pub platform: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<String>,
    /// This install's device for the signed-in person.
    pub current: bool,
}

/// Remove one of the person's other devices from sync. The current device is
/// refused.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokeSyncDeviceParams {
    pub device_id: String,
}

/// The organizations and teams the signed-in person belongs to. Personal
/// owners are left out; no tokens or provider ids cross this boundary.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloudOwners {
    pub owners: Vec<CloudOwner>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloudOwner {
    pub id: String,
    /// `"org"` or `"team"`.
    pub kind: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_owner_id: Option<String>,
    /// `"org_owner"`, `"org_admin"`, `"team_admin"`, or `"member"`.
    pub role: String,
}

/// Leave an organization or team owner. Leaving an organization drops its
/// teams too; personal owners and sole `org_owner` memberships are refused.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaveCloudOwnerParams {
    pub owner_id: String,
}

/// Share one of the person's personal taste rules with a team they belong to.
/// Leaves the personal rule untouched and creates a team-owned copy.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareTasteRuleParams {
    pub record_id: String,
    pub team_owner_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareTasteRuleResult {
    /// The new record id created under the team owner.
    pub record_id: String,
    pub team_owner_id: String,
    pub team_name: String,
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
                policy_reason: None,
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
        let managed = SyncStatus {
            available: true,
            managed: Some(SyncManagedNotice { organization_name: "Acme".into(), acknowledged: false }),
            ..Default::default()
        };
        assert_eq!(serde_json::to_value(&managed).unwrap()["managed"], json!({ "organizationName": "Acme", "acknowledged": false }));
        let recorded = SyncStatus {
            available: true,
            telemetry: Some(SyncTelemetry { organization_name: "Acme".into(), level: 3, repositories: Some(vec!["acme/*".into()]), notice_pending: true }),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&recorded).unwrap()["telemetry"],
            json!({ "organizationName": "Acme", "level": 3, "repositories": ["acme/*"], "noticePending": true })
        );
        let everywhere = SyncTelemetry { organization_name: "Acme".into(), level: 1, repositories: None, notice_pending: false };
        assert_eq!(serde_json::to_value(&everywhere).unwrap(), json!({ "organizationName": "Acme", "level": 1, "noticePending": false }));
    }

    #[test]
    fn the_switch_refuses_unknown_fields() {
        let ok: SetSyncCollectionParams = serde_json::from_value(json!({ "collection": "settings", "enabled": true })).unwrap();
        assert!(ok.enabled);
        assert!(serde_json::from_value::<SetSyncCollectionParams>(json!({ "collection": "settings", "enabled": true, "ownerId": "own_x" })).is_err());
        assert!(serde_json::from_value::<SetSyncCollectionParams>(json!({ "collection": "settings" })).is_err());
    }

    #[test]
    fn revoke_sync_device_params_deny_unknown_fields() {
        let ok: RevokeSyncDeviceParams = serde_json::from_value(json!({ "deviceId": "dev_x" })).unwrap();
        assert_eq!(ok.device_id, "dev_x");
        assert!(serde_json::from_value::<RevokeSyncDeviceParams>(json!({ "deviceId": "dev_x", "ownerId": "own_x" })).is_err());
        assert!(serde_json::from_value::<RevokeSyncDeviceParams>(json!({})).is_err());
        assert!(serde_json::from_value::<RevokeSyncDeviceParams>(json!({ "device_id": "dev_x" })).is_err());
    }

    #[test]
    fn a_device_is_camel_case_and_leaves_out_an_unknown_last_seen() {
        let devices = SyncDevices {
            devices: vec![SyncDevice { id: "dev_a".into(), name: "Mac".into(), platform: "macos".into(), last_seen_at: None, current: true }],
        };
        assert_eq!(
            serde_json::to_value(&devices).unwrap(),
            json!({ "devices": [{ "id": "dev_a", "name": "Mac", "platform": "macos", "current": true }] })
        );
    }

    #[test]
    fn cloud_owner_and_share_params_are_strict_and_camel_case() {
        let owners = CloudOwners {
            owners: vec![CloudOwner {
                id: "own_org".into(),
                kind: "org".into(),
                name: "Acme".into(),
                org_id: Some("org_1".into()),
                parent_owner_id: None,
                role: "org_owner".into(),
            }],
        };
        assert_eq!(
            serde_json::to_value(&owners).unwrap(),
            json!({ "owners": [{ "id": "own_org", "kind": "org", "name": "Acme", "orgId": "org_1", "role": "org_owner" }] })
        );
        let leave: LeaveCloudOwnerParams = serde_json::from_value(json!({ "ownerId": "own_team" })).unwrap();
        assert_eq!(leave.owner_id, "own_team");
        assert!(serde_json::from_value::<LeaveCloudOwnerParams>(json!({ "ownerId": "own_team", "extra": true })).is_err());
        assert!(serde_json::from_value::<LeaveCloudOwnerParams>(json!({})).is_err());

        let share: ShareTasteRuleParams =
            serde_json::from_value(json!({ "recordId": "mem_1", "teamOwnerId": "own_team" })).unwrap();
        assert_eq!((share.record_id.as_str(), share.team_owner_id.as_str()), ("mem_1", "own_team"));
        assert!(serde_json::from_value::<ShareTasteRuleParams>(json!({ "recordId": "mem_1", "teamOwnerId": "own_team", "locked": true })).is_err());
        assert!(serde_json::from_value::<ShareTasteRuleParams>(json!({ "recordId": "mem_1" })).is_err());
    }
}
