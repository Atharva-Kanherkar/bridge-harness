use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const ARTIFACT_ID_PATTERN: &str = "^art_[A-Za-z0-9]{24}$";
pub const PUBLIC_TOKEN_PATTERN: &str = "^pub_[A-Za-z0-9_-]{43}$";
pub const ARTIFACT_INVITE_ID_PATTERN: &str = "^ainv_[A-Za-z0-9]{24}$";
pub const CONTENT_HASH_PATTERN: &str = "^[0-9a-f]{64}$";

pub const MAX_ARTIFACT_PAGE: u32 = 200;
pub const MAX_ARTIFACT_VERSION_NAME_CHARS: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactVisibility {
    Private,
    Shared,
    Organization,
    Public,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactRole {
    Viewer,
    Commenter,
    Editor,
    Owner,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactGrantRole {
    Viewer,
    Commenter,
    Editor,
}

impl From<ArtifactGrantRole> for ArtifactRole {
    fn from(role: ArtifactGrantRole) -> Self {
        match role {
            ArtifactGrantRole::Viewer => ArtifactRole::Viewer,
            ArtifactGrantRole::Commenter => ArtifactRole::Commenter,
            ArtifactGrantRole::Editor => ArtifactRole::Editor,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPrincipalKind {
    Person,
    Team,
    Organization,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactOwnerKind {
    Person,
    Team,
    Org,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPublicLinkRole {
    Viewer,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactGrant {
    pub principal_kind: ArtifactPrincipalKind,
    pub principal_id: String,
    pub display_name: String,
    pub role: ArtifactGrantRole,
    pub granted_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default)]
    pub suspended: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactEmailInvite {
    pub id: String,
    pub email: String,
    pub role: ArtifactGrantRole,
    pub expires_at: String,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactAccessRequest {
    pub id: String,
    pub person_id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub role: ArtifactGrantRole,
    pub note: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactAudience {
    People,
    Team,
    Organization,
    PublicLink,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPublishing {
    On,
    Off,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactSharingPolicy {
    pub artifacts: ArtifactPublishing,
    pub audiences: Vec<ArtifactAudience>,
    pub people_outside_org: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactAccessDecision {
    Approve,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactTakedown {
    pub at: String,
    pub by: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersion {
    pub hash: String,
    pub room_seq: u64,
    pub size_bytes: u64,
    pub og_image_hash: Option<String>,
    pub name: Option<String>,
    pub author_person_id: String,
    pub actor: String,
    pub created_at: String,
    pub is_current: bool,
    pub is_pinned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactLink {
    pub web_url: String,
    pub app_url: String,
    pub public_url: Option<String>,
    pub embed_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub id: String,
    pub page_id: String,
    pub owner_id: String,
    pub owner_kind: ArtifactOwnerKind,
    pub org_id: Option<String>,
    pub title: String,
    pub summary: String,
    pub visibility: ArtifactVisibility,
    pub grants: Vec<ArtifactGrant>,
    pub pending_invites: Vec<ArtifactEmailInvite>,
    #[serde(default)]
    pub access_requests: Vec<ArtifactAccessRequest>,
    #[serde(default)]
    pub sharing_policy: Option<ArtifactSharingPolicy>,
    pub inherited_role: Option<ArtifactRole>,
    pub public_link_role: Option<ArtifactPublicLinkRole>,
    #[serde(default)]
    pub public_link_suspended: bool,
    pub links: ArtifactLink,
    pub current_version: Option<String>,
    pub current_version_room_seq: u64,
    pub pinned_version: Option<String>,
    pub share_latest: bool,
    pub allow_viewer_history: bool,
    pub allow_viewer_shared_storage: bool,
    pub grant_epoch: u64,
    pub takedown: Option<ArtifactTakedown>,
    pub last_published_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub viewer_role: ArtifactRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ArtifactErrorDetail {
    NotAvailable,
    Stale {
        #[serde(rename = "currentRev")]
        current_rev: u64,
    },
    QuotaExceeded { resource: ArtifactQuotaResource, limit: u64, used: u64 },
    PolicyRefused { reason: String },
    TakedownActive { reason: String },
    StorageConflict {
        #[serde(rename = "currentRev")]
        current_rev: u64,
        #[serde(rename = "currentValue")]
        current_value: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactQuotaResource {
    Artifacts,
    TotalBytes,
    VersionsPerArtifact,
    AssetBytes,
    PendingUploads,
    StorageKeys,
    StorageBytes,
    PersonalBytes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactChangeReason {
    Published,
    Shared,
    Unpublished,
    Deleted,
    VersionsChanged,
    LinkReset,
    Takedown,
    AccessRevoked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactsChanged {
    pub artifact_id: String,
    pub page_id: String,
    pub reason: ArtifactChangeReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishArtifactParams {
    pub page_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub base_room_seq: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPublishOutcome {
    Published,
    Unchanged,
    SkippedStale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublishArtifactResult {
    pub outcome: ArtifactPublishOutcome,
    pub artifact: Artifact,
    pub version: Option<ArtifactVersion>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactGrantChange {
    pub principal_kind: ArtifactPrincipalKind,
    pub principal_id: String,
    pub role: ArtifactGrantRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactPrincipalRef {
    pub principal_kind: ArtifactPrincipalKind,
    pub principal_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactInviteChange {
    pub email: String,
    pub role: ArtifactGrantRole,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPublicLinkSetting {
    Off,
    Viewer,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareArtifactParams {
    pub artifact_id: String,
    #[serde(default)]
    pub grants: Option<Vec<ArtifactGrantChange>>,
    #[serde(default)]
    pub remove_grants: Option<Vec<ArtifactPrincipalRef>>,
    #[serde(default)]
    pub public_link: Option<ArtifactPublicLinkSetting>,
    #[serde(default)]
    pub invites: Option<Vec<ArtifactInviteChange>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoke_invites: Option<Vec<String>>,
    #[serde(default)]
    pub share_latest: Option<bool>,
    #[serde(default)]
    pub allow_viewer_history: Option<bool>,
    #[serde(default)]
    pub allow_viewer_shared_storage: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnpublishArtifactParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteArtifactParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetArtifactParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactListFilter {
    Mine,
    SharedWithMe,
    Page,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListArtifactsParams {
    pub filter: ArtifactListFilter,
    #[serde(default)]
    pub page_id: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactList {
    pub artifacts: Vec<Artifact>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListArtifactVersionsParams {
    pub artifact_id: String,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersionList {
    pub versions: Vec<ArtifactVersion>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NameArtifactVersionParams {
    pub artifact_id: String,
    pub hash: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteArtifactVersionParams {
    pub artifact_id: String,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreArtifactVersionParams {
    pub artifact_id: String,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResetArtifactLinkParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutArtifactOgImageParams {
    pub artifact_id: String,
    pub png: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokeArtifactInviteParams {
    pub artifact_id: String,
    pub invite_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideArtifactAccessRequestParams {
    pub artifact_id: String,
    pub request_id: String,
    pub decision: ArtifactAccessDecision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ArtifactGrantRole>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenArtifactLinkParams {
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OpenArtifactLinkResult {
    pub artifact: Artifact,
    pub local_page_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DuplicateArtifactParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateArtifactResult {
    pub page_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadArtifactParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReadingImage {
    pub sha256: String,
    pub short_hash: String,
    pub mime: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReading {
    pub artifact: Artifact,
    pub version: String,
    pub title: String,
    pub markdown: String,
    pub images: Vec<ArtifactReadingImage>,
    #[serde(default)]
    pub apps: Vec<PublishedAppBlock>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadArtifactImageParams {
    pub artifact_id: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactImage {
    pub sha256: String,
    pub mime: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentArtifactChange {
    pub id: String,
    pub session_id: String,
    pub page_id: String,
    pub page_title: String,
    pub artifact_id: String,
    pub harness: String,
    pub changes: Vec<String>,
    pub status: String,
    pub error: Option<String>,
    pub created_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetAgentArtifactChangeParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideAgentArtifactChangeParams {
    pub id: String,
    pub decision: ArtifactAccessDecision,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SharedPageState {
    Live,
    Offline,
    Revoked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedPage {
    pub artifact_id: String,
    pub page_id: String,
    pub role: ArtifactRole,
    pub mirrored: bool,
    pub org_owned: bool,
    pub pinned: bool,
    pub state: SharedPageState,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyncSharedPageParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PinSharedPageParams {
    pub page_id: String,
    pub pinned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveSharedPageParams {
    pub page_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RemoveSharedPageResult {
    pub removed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CopySharedPageParams {
    pub page_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CopySharedPageResult {
    pub page_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    fn artifact() -> Artifact {
        Artifact {
            id: "art_0123456789abcdefABCDEFgh".into(),
            page_id: "01938a3c-0000-7000-8000-000000000001".into(),
            owner_id: "own_team".into(),
            owner_kind: ArtifactOwnerKind::Team,
            org_id: Some("org_acme".into()),
            title: "Launch plan".into(),
            summary: "What ships when".into(),
            visibility: ArtifactVisibility::Public,
            grants: vec![ArtifactGrant {
                principal_kind: ArtifactPrincipalKind::Organization,
                principal_id: "org_acme".into(),
                display_name: "Acme".into(),
                role: ArtifactGrantRole::Viewer,
                granted_at: "2026-12-10T00:00:00.000Z".into(),
                email: None,
                suspended: true,
            }],
            pending_invites: vec![ArtifactEmailInvite {
                id: "ainv_0123456789abcdefABCDEFgh".into(),
                email: "client@example.com".into(),
                role: ArtifactGrantRole::Commenter,
                expires_at: "2026-12-24T00:00:00.000Z".into(),
                created_at: "2026-12-10T00:00:00.000Z".into(),
                invite_url: Some("https://bridge-pages.agentclash.dev/i/ainv_x".into()),
            }],
            access_requests: vec![ArtifactAccessRequest {
                id: "areq_0123456789abcdefABCDEFgh".into(),
                person_id: "per_ada".into(),
                display_name: "Ada".into(),
                email: Some("ada@example.org".into()),
                role: ArtifactGrantRole::Viewer,
                note: "for the review".into(),
                created_at: "2026-12-11T00:00:00.000Z".into(),
            }],
            sharing_policy: Some(ArtifactSharingPolicy {
                artifacts: ArtifactPublishing::On,
                audiences: vec![ArtifactAudience::People, ArtifactAudience::PublicLink],
                people_outside_org: false,
            }),
            inherited_role: Some(ArtifactRole::Editor),
            public_link_role: Some(ArtifactPublicLinkRole::Viewer),
            public_link_suspended: false,
            links: ArtifactLink {
                web_url: "https://bridge-pages.agentclash.dev/a/art_0123456789abcdefABCDEFgh".into(),
                app_url: "bridge://a/art_0123456789abcdefABCDEFgh".into(),
                public_url: Some("https://bridge-pages.agentclash.dev/p/pub_x".into()),
                embed_url: Some("https://bridge-pages.agentclash.dev/p/pub_x/embed".into()),
            },
            current_version: Some("a".repeat(64)),
            current_version_room_seq: 42,
            pinned_version: None,
            share_latest: true,
            allow_viewer_history: false,
            allow_viewer_shared_storage: false,
            grant_epoch: 3,
            takedown: Some(ArtifactTakedown {
                at: "2026-12-11T00:00:00.000Z".into(),
                by: "per_admin".into(),
                reason: "phishing".into(),
            }),
            last_published_at: Some("2026-12-10T00:00:00.000Z".into()),
            created_at: "2026-12-09T00:00:00.000Z".into(),
            updated_at: "2026-12-10T00:00:00.000Z".into(),
            viewer_role: ArtifactRole::Owner,
        }
    }

    #[test]
    fn an_artifact_round_trips_in_camel_case_with_snake_case_values() {
        let value = artifact();
        assert_eq!(round_trip(&value), value);
        let wire = serde_json::to_value(&value).unwrap();
        assert_eq!(wire["ownerKind"], "team");
        assert_eq!(wire["publicLinkRole"], "viewer");
        assert_eq!(wire["grants"][0]["principalKind"], "organization");
        assert_eq!(wire["links"]["webUrl"], value.links.web_url);
        assert_eq!(wire["currentVersionRoomSeq"], 42);
        assert_eq!(wire["viewerRole"], "owner");
        assert!(wire.get("owner_kind").is_none());
        assert_eq!(wire["pendingInvites"][0]["inviteUrl"], "https://bridge-pages.agentclash.dev/i/ainv_x");
        assert_eq!(wire["accessRequests"][0]["personId"], "per_ada");
        assert_eq!(wire["sharingPolicy"], json!({"artifacts": "on", "audiences": ["people", "public_link"], "peopleOutsideOrg": false}));
    }

    #[test]
    fn an_artifact_from_before_sharing_still_reads() {
        let mut wire = serde_json::to_value(artifact()).unwrap();
        let object = wire.as_object_mut().unwrap();
        object.remove("accessRequests");
        object.remove("sharingPolicy");
        object["pendingInvites"][0].as_object_mut().unwrap().remove("inviteUrl");
        let read: Artifact = serde_json::from_value(wire).unwrap();
        assert!(read.access_requests.is_empty());
        assert_eq!(read.sharing_policy, None);
        assert_eq!(read.pending_invites[0].invite_url, None);
    }

    #[test]
    fn the_highest_role_wins() {
        let mut roles = vec![ArtifactRole::Viewer, ArtifactRole::Owner, ArtifactRole::Commenter, ArtifactRole::Editor];
        roles.sort();
        assert_eq!(roles, [ArtifactRole::Viewer, ArtifactRole::Commenter, ArtifactRole::Editor, ArtifactRole::Owner]);
        assert_eq!(ArtifactRole::from(ArtifactGrantRole::Editor), ArtifactRole::Editor);
        assert!(serde_json::from_value::<ArtifactGrantRole>(json!("owner")).is_err(), "a grant never makes an owner");
        assert!(serde_json::from_value::<ArtifactPublicLinkRole>(json!("editor")).is_err(), "a public link only reads");
    }

    #[test]
    fn error_details_are_tagged_with_camel_case_fields() {
        let cases = [
            (ArtifactErrorDetail::NotAvailable, json!({"kind": "not_available"})),
            (ArtifactErrorDetail::Stale { current_rev: 7 }, json!({"kind": "stale", "currentRev": 7})),
            (
                ArtifactErrorDetail::QuotaExceeded { resource: ArtifactQuotaResource::TotalBytes, limit: 10, used: 11 },
                json!({"kind": "quota_exceeded", "resource": "total_bytes", "limit": 10, "used": 11}),
            ),
            (
                ArtifactErrorDetail::PolicyRefused { reason: "public_link_disabled".into() },
                json!({"kind": "policy_refused", "reason": "public_link_disabled"}),
            ),
            (
                ArtifactErrorDetail::TakedownActive { reason: "phishing".into() },
                json!({"kind": "takedown_active", "reason": "phishing"}),
            ),
        ];
        for (detail, wire) in cases {
            assert_eq!(serde_json::to_value(&detail).unwrap(), wire);
            assert_eq!(round_trip(&detail), detail);
        }
    }

    #[test]
    fn params_refuse_unknown_fields_and_leave_omitted_changes_alone() {
        let share: ShareArtifactParams = serde_json::from_value(json!({
            "artifactId": "art_x",
            "grants": [{"principalKind": "team", "principalId": "own_eng", "role": "editor"}],
            "publicLink": "off"
        }))
        .unwrap();
        assert_eq!(share.public_link, Some(ArtifactPublicLinkSetting::Off));
        assert!(share.remove_grants.is_none() && share.invites.is_none() && share.share_latest.is_none());
        assert!(serde_json::from_value::<ShareArtifactParams>(json!({"artifactId": "a", "audience": "public"})).is_err());
        assert!(serde_json::from_value::<ShareArtifactParams>(json!({
            "artifactId": "a",
            "grants": [{"principalKind": "team", "principalId": "t", "role": "editor", "extra": 1}]
        }))
        .is_err());
        assert!(serde_json::from_value::<PublishArtifactParams>(json!({"pageId": "p", "audience": "x"})).is_err());
        assert!(serde_json::from_value::<ListArtifactsParams>(json!({"filter": "everything"})).is_err());
        let list: ListArtifactsParams = serde_json::from_value(json!({"filter": "shared_with_me"})).unwrap();
        assert_eq!(list.filter, ArtifactListFilter::SharedWithMe);
    }

    #[test]
    fn publish_outcomes_and_change_reasons_are_snake_case() {
        assert_eq!(serde_json::to_value(ArtifactPublishOutcome::SkippedStale).unwrap(), json!("skipped_stale"));
        let changed = ArtifactsChanged {
            artifact_id: "art_x".into(),
            page_id: "p".into(),
            reason: ArtifactChangeReason::AccessRevoked,
        };
        assert_eq!(
            serde_json::to_value(&changed).unwrap(),
            json!({"artifactId": "art_x", "pageId": "p", "reason": "access_revoked"})
        );
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BlockStorageScope {
    Personal,
    Shared,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetArtifactStorageParams {
    pub page_id: String,
    pub block_id: String,
    pub scope: BlockStorageScope,
    pub key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageValue {
    pub value: Option<String>,
    pub rev: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetArtifactStorageParams {
    pub page_id: String,
    pub block_id: String,
    pub scope: BlockStorageScope,
    pub key: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_rev: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageWritten {
    pub rev: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteArtifactStorageParams {
    pub page_id: String,
    pub block_id: String,
    pub scope: BlockStorageScope,
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_rev: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageDeleted {
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListArtifactStorageParams {
    pub page_id: String,
    pub block_id: String,
    pub scope: BlockStorageScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageItem {
    pub key: String,
    pub value: String,
    pub rev: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageList {
    pub items: Vec<ArtifactStorageItem>,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublishedAppBlock {
    pub block_id: String,
    pub app_id: String,
    pub version: u32,
    pub block_content_hash: String,
    pub name: String,
    pub intent: String,
    pub server: String,
    pub reads: Vec<String>,
    pub writes: Vec<String>,
    pub view_html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_args: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<PublishedAppSnapshot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublishedAppSnapshot {
    pub at: String,
    pub calls: Vec<PublishedAppCall>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublishedAppCall {
    pub tool: String,
    pub arguments: serde_json::Value,
    pub result: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetArtifactAppConnectionParams {
    pub artifact_id: String,
    pub block_id: String,
    pub block_content_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ArtifactAppConnection {
    #[serde(rename_all = "camelCase")]
    Approved { open_id: String, connection: crate::messages::PersonalAppConnection },
    #[serde(rename_all = "camelCase")]
    NeedsApproval { connections: Vec<crate::messages::PersonalAppConnection> },
    #[serde(rename_all = "camelCase")]
    NotConnected { server: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApproveArtifactAppConnectionParams {
    pub artifact_id: String,
    pub block_id: String,
    pub block_content_hash: String,
    pub connection: crate::messages::PersonalAppConnection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApproveArtifactAppConnectionResult {
    pub open_id: String,
    pub connection: crate::messages::PersonalAppConnection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallArtifactAppToolParams {
    pub open_id: String,
    pub block_content_hash: String,
    pub tool: String,
    pub arguments: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_token: Option<String>,
}
