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

/// A team playbook (#1440) as the person sees it: one they proposed, or a
/// live one that reaches them. Read from Bridge Cloud; fields it adds later
/// are ignored.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", default)]
pub struct Playbook {
    pub playbook_id: String,
    /// `rule`, `mcp_setup` or `model_default`.
    pub kind: String,
    /// `candidate`, `active`, `flagged`, `dismissed`, `withdrawn` or `retired`.
    pub status: String,
    pub target_owner_id: String,
    /// `org` or `team`.
    pub target_kind: String,
    pub title: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_kind: Option<String>,
    pub path_globs: Vec<String>,
    pub required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// What the admin said when deciding it, which its author sees.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
}

/// Propose a rule to a team or the organization for an admin to decide.
/// Sent to Bridge Cloud as the signed-in person, marked as from Bridge.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposePlaybookParams {
    pub org_id: String,
    pub target_owner_id: String,
    pub title: String,
    pub text: String,
    /// `code_prefer` (the default), `review_prefer` or `review_avoid`.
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

/// The person's proposals in one organization and the live playbooks that
/// reach them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MyPlaybooks {
    pub proposals: Vec<Playbook>,
    pub active: Vec<Playbook>,
    /// How many proposals may wait at once.
    pub max_open_proposals: u32,
}

/// A proposal a chat wrote down (`playbook_propose`). It stays on this Mac
/// until the person sends or discards it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlaybookDraft {
    pub draft_id: String,
    pub org_id: String,
    pub org_name: String,
    /// The team the chat named, when it named one the person belongs to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_owner_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_name: Option<String>,
    pub title: String,
    pub text: String,
    pub rule_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The chat it came from.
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

/// Send a chat's draft to Bridge Cloud as a proposal, or discard it.
/// `targetOwnerId` picks the team when the draft has none, or another one.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvePlaybookDraftParams {
    pub draft_id: String,
    pub action: PlaybookDraftAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_owner_id: Option<String>,
}

/// The drafts left, and the proposal when one was sent.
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

        // A playbook from the cloud keeps what it knows and ignores the rest.
        let playbook: Playbook = serde_json::from_value(json!({
            "playbookId": "pb_1", "kind": "rule", "status": "dismissed", "title": "Lint", "comment": "Covered by CI", "future": true
        }))
        .unwrap();
        assert_eq!((playbook.status.as_str(), playbook.comment.as_deref()), ("dismissed", Some("Covered by CI")));
        assert!(serde_json::to_value(&playbook).unwrap().get("ruleKind").is_none());
    }
}

/// One value an agent's organization change sets: what it is now and what it
/// becomes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgChangeRow {
    pub label: String,
    pub before: String,
    pub after: String,
}

/// A change to the organization an agent asked for through a `bridge-org`
/// write tool. Nothing reached Bridge Cloud: only the person's
/// Approve in Bridge sends it, with their own token, to the route the
/// console uses. Held in memory for 10 minutes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgChange {
    pub id: String,
    /// The chat that asked.
    pub session_id: String,
    pub org_id: String,
    pub org_name: String,
    /// The `bridge-org` tool, such as `policy_change`.
    pub tool: String,
    /// The change in a few words ("Create the team Payments").
    pub title: String,
    /// The agent's harness, for "Claude asks to change Acme".
    pub harness: String,
    /// Each value before and after, read from Bridge Cloud when the agent asked.
    pub rows: Vec<OrgChangeRow>,
    /// `pending`, `approved`, `declined`, `expired`, `moved` (the value
    /// changed since the card was shown, so nothing was sent) or `failed`.
    pub status: String,
    pub error: Option<String>,
    pub created_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetOrgChangeParams {
    pub id: String,
}

/// The person's answer to an [`OrgChange`]. Approve sends it once; deny
/// drops it. A decided change cannot be decided again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideOrgChangeParams {
    pub id: String,
    pub decision: super::ArtifactAccessDecision,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CloudProjectsVerb {
    Get,
    Post,
    Delete,
}

/// One call to the Bridge Cloud projects server as the signed-in person. The
/// token never leaves the core, and the path stays under the server's `/v1/`.
/// A body can hold keys the person pasted: it is passed on and never kept or
/// logged here.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallCloudProjectsParams {
    pub verb: CloudProjectsVerb,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<serde_json::Value>,
}

impl std::fmt::Debug for CallCloudProjectsParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CallCloudProjectsParams").field("verb", &self.verb).field("path", &self.path).finish_non_exhaustive()
    }
}

/// What the server answered, refusals included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloudProjectsAnswer {
    pub status: u16,
    pub body: serde_json::Value,
}

/// Sign an agent in for cloud chats with the person's own plan: `claude` or
/// `codex`. The agent's program opens the person's browser; the sign-in goes
/// from the core to the projects server and is never part of an answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignInCloudAgentParams {
    pub agent: String,
    /// Starts over. Without it, the answer says how the running sign-in goes.
    pub start: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CloudAgentSignInState {
    /// The person has to finish in the browser.
    Waiting,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloudAgentSignIn {
    pub state: CloudAgentSignInState,
    /// Why it failed, in words for the person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}
