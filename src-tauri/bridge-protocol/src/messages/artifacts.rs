//! Artifacts: a Bridge note page shared with people, teams, an organization,
//! or anyone holding a public link (epic #1455, contract in
//! `docs/artifacts.md`).
//!
//! Access is a union, never a single dropdown: named grants (person, team,
//! organization, each with a role), the role a page's space confers on its
//! members, and an independent public-link switch. The highest matching role
//! wins. `visibility` is derived for display and is never written back.
//!
//! Until a slice ships its behavior, every `artifacts/*` method answers error
//! 3100 `artifact_not_available` with [`ArtifactErrorDetail::NotAvailable`] in
//! the error's `data`.
//!
//! `rename_all` on a tagged enum renames the tags only, and schemars 0.8 cannot
//! read `rename_all_fields`, so multi-word fields in struct variants carry an
//! explicit rename to stay camelCase on the wire.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// `art_` followed by 24 base62 characters (about 142 bits). Never a page id.
pub const ARTIFACT_ID_PATTERN: &str = "^art_[A-Za-z0-9]{24}$";
/// `pub_` followed by 43 base64url characters: 32 random bytes.
pub const PUBLIC_TOKEN_PATTERN: &str = "^pub_[A-Za-z0-9_-]{43}$";
/// An external email invite.
pub const ARTIFACT_INVITE_ID_PATTERN: &str = "^ainv_[A-Za-z0-9]{24}$";
/// A full lowercase SHA-256: version bundles, snapshots, preview cards, assets.
pub const CONTENT_HASH_PATTERN: &str = "^[0-9a-f]{64}$";

/// The most artifacts or versions one list call returns.
pub const MAX_ARTIFACT_PAGE: u32 = 200;
/// The longest name a version may carry, in characters.
pub const MAX_ARTIFACT_VERSION_NAME_CHARS: usize = 120;

/// What a reader sees as the artifact's reach. Derived from the grants, the
/// space and the public link; never stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactVisibility {
    /// Only the owner (and the owner's space, for a personal page).
    Private,
    /// Named people or teams, or a team space.
    Shared,
    /// The whole organization.
    Organization,
    /// Anyone with the public link.
    Public,
}

/// A caller's effective role on an artifact, highest first:
/// `owner > editor > commenter > viewer`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactRole {
    Viewer,
    Commenter,
    Editor,
    Owner,
}

/// A role a grant can give. `owner` comes only from owning the page or
/// administering its space, never from a grant.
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

/// Who a grant names. Team grants count direct membership only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPrincipalKind {
    Person,
    Team,
    Organization,
}

/// The kind of Bridge Cloud owner a page belongs to, as in `owners.kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactOwnerKind {
    Person,
    Team,
    Org,
}

/// What a public link lets anyone holding it do. Only reading, for now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPublicLinkRole {
    Viewer,
}

/// One named grant on an artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactGrant {
    pub principal_kind: ArtifactPrincipalKind,
    pub principal_id: String,
    /// The person's, team's or organization's name, for display.
    pub display_name: String,
    pub role: ArtifactGrantRole,
    pub granted_at: String,
    /// For a person, the address WorkOS verified for them, so the owner sees
    /// who a grant really belongs to. Absent when Bridge Cloud has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// The governing organization's policy no longer allows this grant, so it
    /// gives no access until the policy allows it again.
    #[serde(default)]
    pub suspended: bool,
}

/// An invite to one artifact for an address outside the organization. It
/// never makes anyone a member of the organization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactEmailInvite {
    pub id: String,
    pub email: String,
    pub role: ArtifactGrantRole,
    pub expires_at: String,
    pub created_at: String,
    /// The link to send. Present only in the answer of the share that made
    /// the invite: Bridge Cloud keeps invite tokens hashed, so copying a link
    /// again means inviting the address again, which replaces the old link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite_url: Option<String>,
}

/// A same-organization person asking the owner for access to an artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactAccessRequest {
    pub id: String,
    pub person_id: String,
    /// Their name, else their verified address, for display.
    pub display_name: String,
    /// The address WorkOS verified for them, when Bridge Cloud has it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// The role they asked for. Approving grants the role the owner picks.
    pub role: ArtifactGrantRole,
    /// What they wrote, at most 500 characters.
    pub note: String,
    pub created_at: String,
}

/// Who an organization lets its members share a page with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactAudience {
    People,
    Team,
    Organization,
    PublicLink,
}

/// Whether an organization lets its members publish and share pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPublishing {
    On,
    Off,
}

/// The part of the governing organization's policy the share dialog explains.
/// Bridge Cloud enforces it; this only lets the app say why an option is off.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactSharingPolicy {
    pub artifacts: ArtifactPublishing,
    pub audiences: Vec<ArtifactAudience>,
    pub people_outside_org: bool,
}

/// The owner's answer to an [`ArtifactAccessRequest`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactAccessDecision {
    Approve,
    Deny,
}

/// An organization admin took the artifact down. The owner cannot republish
/// until an admin clears it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactTakedown {
    pub at: String,
    /// The admin's person id.
    pub by: String,
    pub reason: String,
}

/// One published version: a frozen, content-addressed JSON bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersion {
    /// The SHA-256 of the canonical bundle bytes, 64 lowercase hex.
    pub hash: String,
    /// The room sequence the bundle was built from.
    pub room_seq: u64,
    pub size_bytes: u64,
    pub og_image_hash: Option<String>,
    /// A milestone name. Named versions are never pruned.
    pub name: Option<String>,
    pub author_person_id: String,
    /// Who published it, with no local session id (`agent:claude`, `person`).
    pub actor: String,
    pub created_at: String,
    pub is_current: bool,
    pub is_pinned: bool,
}

/// Where an artifact opens. `publicUrl` and `embedUrl` are present only while
/// the public link is on, and only for a caller who may share.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactLink {
    /// `https://<pages-host>/a/<art_id>`, always signed in.
    pub web_url: String,
    /// `bridge://a/<art_id>`.
    pub app_url: String,
    /// `https://<pages-host>/p/<pub_token>`.
    pub public_url: Option<String>,
    /// `https://<pages-host>/p/<pub_token>/embed`.
    pub embed_url: Option<String>,
}

/// A shared page, as one caller sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub id: String,
    pub page_id: String,
    pub owner_id: String,
    pub owner_kind: ArtifactOwnerKind,
    pub org_id: Option<String>,
    /// The title and summary of the current published version.
    pub title: String,
    pub summary: String,
    pub visibility: ArtifactVisibility,
    /// Named grants. Empty for a caller who cannot share.
    pub grants: Vec<ArtifactGrant>,
    /// Open external invites. Empty for a caller who cannot share.
    pub pending_invites: Vec<ArtifactEmailInvite>,
    /// Pending access requests. Empty for a caller who cannot share.
    #[serde(default)]
    pub access_requests: Vec<ArtifactAccessRequest>,
    /// What the governing organization allows, for a caller who can share.
    /// None when no organization governs the page, or for anyone else.
    #[serde(default)]
    pub sharing_policy: Option<ArtifactSharingPolicy>,
    /// The role the page's space gives its members, when it gives one.
    pub inherited_role: Option<ArtifactRole>,
    pub public_link_role: Option<ArtifactPublicLinkRole>,
    /// The governing organization's policy no longer allows public links, so
    /// the link opens nothing until the policy allows it again.
    #[serde(default)]
    pub public_link_suspended: bool,
    pub links: ArtifactLink,
    pub current_version: Option<String>,
    pub current_version_room_seq: u64,
    pub pinned_version: Option<String>,
    /// Publish automatically after typing pauses.
    pub share_latest: bool,
    pub allow_viewer_history: bool,
    pub allow_viewer_shared_storage: bool,
    /// Bumped on every access change; a viewer ticket minted before it is void.
    pub grant_epoch: u64,
    pub takedown: Option<ArtifactTakedown>,
    pub last_published_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    /// The caller's own effective role.
    pub viewer_role: ArtifactRole,
}

/// Why an `artifacts/*` call was refused, carried in the JSON-RPC error's
/// `data`. Each kind has its own error code (3100 to 3104).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ArtifactErrorDetail {
    /// This build, or this Bridge Cloud, cannot do it yet.
    NotAvailable,
    /// The write was based on an older revision.
    Stale {
        #[serde(rename = "currentRev")]
        current_rev: u64,
    },
    /// A per-owner quota refused it.
    QuotaExceeded { resource: ArtifactQuotaResource, limit: u64, used: u64 },
    /// The organization's policy refused it.
    PolicyRefused { reason: String },
    /// An organization admin took the artifact down.
    TakedownActive { reason: String },
    /// An interactive block's `ifRev` no longer matched (A9). Comes with code
    /// `artifact_stale`; the block gets the value that is there now.
    StorageConflict {
        #[serde(rename = "currentRev")]
        current_rev: u64,
        #[serde(rename = "currentValue")]
        current_value: Option<String>,
    },
}

/// The quota an [`ArtifactErrorDetail::QuotaExceeded`] names, as in
/// `owner_quotas`, and per page for interactive blocks' state (A9).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactQuotaResource {
    Artifacts,
    TotalBytes,
    VersionsPerArtifact,
    AssetBytes,
    PendingUploads,
    /// Keys a page's blocks hold, at most 5,000.
    StorageKeys,
    /// Bytes of keys and values a page's blocks hold, at most 20 MiB.
    StorageBytes,
    /// One person's `personal` bytes on a page, at most 512 KiB.
    PersonalBytes,
}

/// Why `artifacts/changed` fired.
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

/// Delivered as `artifacts/changed`. A refetch hint: the artifact itself comes
/// from `artifacts/get_artifact`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactsChanged {
    pub artifact_id: String,
    pub page_id: String,
    pub reason: ArtifactChangeReason,
}

// ---- params and results, in registry order ----

/// Publish a page: freeze its current state into a version bundle and point
/// the artifact's link at it, creating the artifact on first publish.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishArtifactParams {
    pub page_id: String,
    /// Name the new version as a milestone.
    #[serde(default)]
    pub name: Option<String>,
    /// The room sequence the caller built from. A publish older than the
    /// current version is skipped rather than rolling it back.
    #[serde(default)]
    pub base_room_seq: Option<u64>,
}

/// What a publish did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPublishOutcome {
    /// A new version is current.
    Published,
    /// The bundle hashed the same as the current version; nothing changed.
    Unchanged,
    /// `baseRoomSeq` was older than the current version; nothing changed.
    SkippedStale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublishArtifactResult {
    pub outcome: ArtifactPublishOutcome,
    pub artifact: Artifact,
    /// The version now current, absent when nothing was published.
    pub version: Option<ArtifactVersion>,
}

/// A grant to add, or a role to change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactGrantChange {
    pub principal_kind: ArtifactPrincipalKind,
    pub principal_id: String,
    pub role: ArtifactGrantRole,
}

/// A grant to remove.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactPrincipalRef {
    pub principal_kind: ArtifactPrincipalKind,
    pub principal_id: String,
}

/// An external email to invite to this one artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactInviteChange {
    pub email: String,
    pub role: ArtifactGrantRole,
}

/// Turn the public link on or off. Turning it off keeps every named grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactPublicLinkSetting {
    Off,
    Viewer,
}

/// Change who can reach an artifact. Every field is optional and a field left
/// out is left alone. Widening access asks the person first in every
/// permission mode (D8).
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
    /// Open invites to revoke, by id, in the same all-or-nothing change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoke_invites: Option<Vec<String>>,
    #[serde(default)]
    pub share_latest: Option<bool>,
    #[serde(default)]
    pub allow_viewer_history: Option<bool>,
    #[serde(default)]
    pub allow_viewer_shared_storage: Option<bool>,
}

/// Take the link down. The grants stay, so publishing again restores access.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnpublishArtifactParams {
    pub artifact_id: String,
}

/// Delete the artifact. The page itself stays in Notes.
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

/// Which artifacts a list returns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactListFilter {
    /// Artifacts the caller owns or administers.
    Mine,
    /// Artifacts someone else shared with the caller.
    SharedWithMe,
    /// The artifact for one page (`pageId` required).
    Page,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListArtifactsParams {
    pub filter: ArtifactListFilter,
    #[serde(default)]
    pub page_id: Option<String>,
    /// `nextCursor` from the previous page.
    #[serde(default)]
    pub cursor: Option<String>,
    /// 1 to [`MAX_ARTIFACT_PAGE`].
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

/// Name a version as a milestone, or clear its name with `null`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NameArtifactVersionParams {
    pub artifact_id: String,
    pub hash: String,
    #[serde(default)]
    pub name: Option<String>,
}

/// Delete one historical version, for a version that leaked something. The
/// current and pinned versions cannot be deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteArtifactVersionParams {
    pub artifact_id: String,
    pub hash: String,
}

/// Make an older version current again, in the link and in the live page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreArtifactVersionParams {
    pub artifact_id: String,
    pub hash: String,
}

/// Replace the public token. Every earlier public URL and embed stops working;
/// `/a/` links are untouched.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResetArtifactLinkParams {
    pub artifact_id: String,
}

/// Set the public link's preview image (A10): a PNG card of at most 500 KB,
/// shown when the link unfurls. Only while the public link is on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutArtifactOgImageParams {
    pub artifact_id: String,
    /// Base64 PNG bytes.
    pub png: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokeArtifactInviteParams {
    pub artifact_id: String,
    pub invite_id: String,
}

/// Approve or deny a pending access request. Approving grants the person the
/// role they asked for, or `role` when the owner picks another.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideArtifactAccessRequestParams {
    pub artifact_id: String,
    pub request_id: String,
    pub decision: ArtifactAccessDecision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ArtifactGrantRole>,
}

/// Resolve a pasted `/a/<art_id>`, `/p/<pub_token>` or `bridge://a/<art_id>`
/// link to the artifact it names, at the caller's role.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenArtifactLinkParams {
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OpenArtifactLinkResult {
    pub artifact: Artifact,
    /// The local page that mirrors it, once one exists on this install.
    pub local_page_id: Option<String>,
}

/// Copy an artifact into the caller's personal space as an independent page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DuplicateArtifactParams {
    pub artifact_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateArtifactResult {
    /// The new personal page.
    pub page_id: String,
}

/// Read an artifact's current version, read-only (A5). Nothing is written to
/// `notes.db`: a grantee reads through Bridge Cloud, a public-link reader
/// through the pages host, for a link opened this run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadArtifactParams {
    pub artifact_id: String,
}

/// One image a version shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReadingImage {
    /// The full SHA-256 that `artifacts/read_artifact_image` takes.
    pub sha256: String,
    /// The 16 hex the Markdown names it by, as `assets/<shortHash>.<ext>`.
    pub short_hash: String,
    pub mime: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReading {
    pub artifact: Artifact,
    /// The version read, a 64-hex hash.
    pub version: String,
    pub title: String,
    /// The version's Markdown, each embedded database as a Markdown table.
    pub markdown: String,
    pub images: Vec<ArtifactReadingImage>,
    /// The version's personal-app blocks (A9), stripped of the author's
    /// connection. Empty for a version without any.
    #[serde(default)]
    pub apps: Vec<PublishedAppBlock>,
}

/// One image of the version `artifacts/read_artifact` last read.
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
    /// Base64 bytes, checked against `sha256`.
    pub data: String,
}

/// A change to an artifact's access that an agent asked for and only the
/// person can approve (A6): every widening, in every permission mode. Held
/// in memory for 30 minutes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentArtifactChange {
    pub id: String,
    /// The chat that asked.
    pub session_id: String,
    pub page_id: String,
    pub page_title: String,
    pub artifact_id: String,
    /// The agent's harness, for "Claude asks to share".
    pub harness: String,
    /// Each change in words, widening first ("Team Eng can edit").
    pub changes: Vec<String>,
    /// `pending`, `approved`, `declined`, `expired`, `moved` (sharing changed
    /// since the agent asked, so nothing was sent) or `failed`.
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

/// The person's answer to an [`AgentArtifactChange`]. Approve sends the
/// stored change once; deny drops it. A decided change cannot be decided
/// again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideAgentArtifactChangeParams {
    pub id: String,
    pub decision: ArtifactAccessDecision,
}

/// Where an editable copy of a shared page stands on this Mac (A5b).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SharedPageState {
    /// In step with Bridge Cloud as of the last sync.
    Live,
    /// Bridge Cloud did not answer: this is the copy from `lastSyncedAt`,
    /// and edits wait on this Mac.
    Offline,
    /// The owner ended this person's access. The copy is read only until it
    /// is saved as a personal page or removed.
    Revoked,
}

/// A page shared with this person, opened for editing (A5b). An organization's
/// page is wiped from this Mac when access ends; a person's page is locked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedPage {
    pub artifact_id: String,
    /// The page to open: the copy in the `shared` space, or the page itself
    /// when it lives in one of this install's own spaces.
    pub page_id: String,
    pub role: ArtifactRole,
    /// False when `pageId` is in one of this install's own spaces, so there
    /// is no copy to pin, save or remove.
    pub mirrored: bool,
    /// An organization governs the page, so ending access wipes the copy.
    pub org_owned: bool,
    pub pinned: bool,
    pub state: SharedPageState,
    pub last_synced_at: Option<String>,
}

/// Open a shared page for editing: make or reuse its copy in the `shared`
/// space, send this Mac's unsent edits, and bring in the room's. Only for an
/// `editor` or `owner`; a page already in one of this install's own spaces
/// answers that page and syncs nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyncSharedPageParams {
    pub artifact_id: String,
}

/// Keep a shared page's copy in step in the background, for offline use. At
/// most 25 pages per Mac.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PinSharedPageParams {
    pub page_id: String,
    pub pinned: bool,
}

/// Remove a shared page's copy from this Mac. Pages in other spaces are refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveSharedPageParams {
    pub page_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RemoveSharedPageResult {
    /// False when there was no copy to remove.
    pub removed: bool,
}

/// Save a shared page's copy, unsent edits included, as a new personal page
/// with no link back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CopySharedPageParams {
    pub page_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CopySharedPageResult {
    /// The new personal page.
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

// ---------------------------------------------------------------- block storage (A9)

/// Whose state an interactive block's key is: the reader's own, or everyone's
/// who can open the page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum BlockStorageScope {
    Personal,
    Shared,
}

/// Read one key of an HTML block's state on a synced page. `blockId` is the
/// block's id in the page (`id=` on its fence, or `html-<n>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetArtifactStorageParams {
    pub page_id: String,
    pub block_id: String,
    pub scope: BlockStorageScope,
    pub key: String,
}

/// A key's value and revision; `null` and `0` when it is not set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageValue {
    pub value: Option<String>,
    pub rev: u64,
}

/// Write one key. `ifRev` writes only over that revision; `0` only when the
/// key is not set. A mismatch is `artifact_stale` with a `storage_conflict`
/// detail.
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

/// The key's revision after a write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageWritten {
    pub rev: u64,
}

/// Remove one key, with the same `ifRev` rule as a write.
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

/// Whether there was a key to remove.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageDeleted {
    pub deleted: bool,
}

/// A page of a block's keys in key order, at most `limit` (1 to 100, 100 by
/// default), after `cursor`, starting with `prefix`.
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

/// One key of a block's state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageItem {
    pub key: String,
    pub value: String,
    pub rev: u64,
}

/// A page of keys; `cursor` asks for the next one, `null` when there is none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactStorageList {
    pub items: Vec<ArtifactStorageItem>,
    pub cursor: Option<String>,
}

// ---------------------------------------------------------------- app blocks (A9)

/// A personal-app block as a published version carries it: the app's view and
/// what it may call, never the author's `harness`, `account` or `cwd`.
/// `blockContentHash` is the SHA-256 of canonical JSON of `{server, reads
/// (sorted), writes (sorted), viewHtml, sampleArgs}`; a reader's approval is
/// bound to it.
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
    /// The author's reads as they were when kept, only when the author chose
    /// to include them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<PublishedAppSnapshot>,
}

/// Reads the author's block made, kept with their consent, and when.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublishedAppSnapshot {
    /// RFC 3339 time of the newest call kept.
    pub at: String,
    pub calls: Vec<PublishedAppCall>,
}

/// One kept read: the tool, its arguments, and its MCP result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublishedAppCall {
    pub tool: String,
    pub arguments: serde_json::Value,
    pub result: serde_json::Value,
}

/// Whether this reader may run an app block of an artifact they read, through
/// which of their own connections. The block comes from the artifact's last
/// reading on this Mac.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetArtifactAppConnectionParams {
    pub artifact_id: String,
    pub block_id: String,
    pub block_content_hash: String,
    /// List the reader's connections even when one is approved, so they can
    /// switch. Nothing changes until they approve one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask: Option<bool>,
}

/// `approved`: the reader agreed to this exact block through `connection`;
/// calls go through `openId`. `needsApproval`: nothing runs until they pick
/// one of `connections`. `notConnected`: none of their agents has `server`.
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

/// The reader agrees to let this exact block (by its hash) call its tools
/// through one of their own connections.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApproveArtifactAppConnectionParams {
    pub artifact_id: String,
    pub block_id: String,
    pub block_content_hash: String,
    pub connection: crate::messages::PersonalAppConnection,
}

/// The open the block's calls go through.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApproveArtifactAppConnectionResult {
    pub open_id: String,
    pub connection: crate::messages::PersonalAppConnection,
}

/// One call from an approved app block's view. Reads run; a write first
/// answers `approvalRequired` and runs only with that token, as for personal
/// apps.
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
