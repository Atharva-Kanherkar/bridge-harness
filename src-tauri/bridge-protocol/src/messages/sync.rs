use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub syncing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub collections: Vec<SyncCollectionStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed: Option<SyncManagedNotice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<SyncTelemetry>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncTelemetry {
    pub organization_name: String,
    pub level: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repositories: Option<Vec<String>>,
    pub notice_pending: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncManagedNotice {
    pub organization_name: String,
    pub acknowledged: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SyncCollectionStatus {
    pub collection: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<String>,
    pub pending: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetSyncCollectionParams {
    pub collection: String,
    pub enabled: bool,
}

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
    pub current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokeSyncDeviceParams {
    pub device_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloudOwners {
    pub owners: Vec<CloudOwner>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloudOwner {
    pub id: String,
    pub kind: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_owner_id: Option<String>,
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaveCloudOwnerParams {
    pub owner_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareTasteRuleParams {
    pub record_id: String,
    pub team_owner_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareTasteRuleResult {
    pub record_id: String,
    pub team_owner_id: String,
    pub team_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", default)]
pub struct Playbook {
    pub playbook_id: String,
    pub kind: String,
    pub status: String,
    pub target_owner_id: String,
    pub target_kind: String,
    pub title: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_kind: Option<String>,
    pub path_globs: Vec<String>,
    pub required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposePlaybookParams {
    pub org_id: String,
    pub target_owner_id: String,
    pub title: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path_globs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListMyPlaybooksParams {
    pub org_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MyPlaybooks {
    pub proposals: Vec<Playbook>,
    pub active: Vec<Playbook>,
    pub max_open_proposals: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlaybookDraft {
    pub draft_id: String,
    pub org_id: String,
    pub org_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_owner_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_name: Option<String>,
    pub title: String,
    pub text: String,
    pub rule_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub session_id: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlaybookDrafts {
    pub drafts: Vec<PlaybookDraft>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PlaybookDraftAction {
    Send,
    Discard,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvePlaybookDraftParams {
    pub draft_id: String,
    pub action: PlaybookDraftAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_owner_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResolvePlaybookDraftResult {
    pub drafts: Vec<PlaybookDraft>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposed: Option<Playbook>,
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

    #[test]
    fn playbook_params_round_trip_and_refuse_unknown_keys() {
        let propose: ProposePlaybookParams = serde_json::from_value(json!({
            "orgId": "org_1", "targetOwnerId": "own_team", "title": "Lint", "text": "Run the linter.", "ruleKind": "code_prefer"
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&propose).unwrap(),
            json!({ "orgId": "org_1", "targetOwnerId": "own_team", "title": "Lint", "text": "Run the linter.", "ruleKind": "code_prefer" })
        );
        assert!(serde_json::from_value::<ProposePlaybookParams>(json!({
            "orgId": "org_1", "targetOwnerId": "own_team", "title": "Lint", "text": "x", "required": true
        }))
        .is_err());
        assert!(serde_json::from_value::<ListMyPlaybooksParams>(json!({ "orgId": "org_1", "extra": 1 })).is_err());

        let resolve: ResolvePlaybookDraftParams = serde_json::from_value(json!({ "draftId": "pd_1", "action": "send", "targetOwnerId": "own_team" })).unwrap();
        assert_eq!(resolve.action, PlaybookDraftAction::Send);
        assert!(serde_json::from_value::<ResolvePlaybookDraftParams>(json!({ "draftId": "pd_1", "action": "publish" })).is_err());
        assert!(serde_json::from_value::<ResolvePlaybookDraftParams>(json!({ "draftId": "pd_1", "action": "discard", "via": "chat" })).is_err());

        let playbook: Playbook = serde_json::from_value(json!({
            "playbookId": "pb_1", "kind": "rule", "status": "dismissed", "title": "Lint", "comment": "Covered by CI", "future": true
        }))
        .unwrap();
        assert_eq!((playbook.status.as_str(), playbook.comment.as_deref()), ("dismissed", Some("Covered by CI")));
        assert!(serde_json::to_value(&playbook).unwrap().get("ruleKind").is_none());
    }
}
