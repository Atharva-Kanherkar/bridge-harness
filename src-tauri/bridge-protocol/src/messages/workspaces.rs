use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkspaceParams {
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectWorkspaceFolderParams {
    pub workspace_id: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloneWorkspaceRepoParams {
    pub url: String,
    pub destination: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchGithubReposParams {
    pub query: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepoCandidate {
    pub name_with_owner: String,
    pub url: String,
    pub ssh_url: String,
    pub is_private: bool,
    pub pushed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchGithubReposResult {
    pub repositories: Vec<GithubRepoCandidate>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocateWorkspaceFoldersParams {
    pub query: String,
    pub search_roots: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocateWorkspaceFoldersResult {
    pub candidates: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListWorkspaceFilesParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct ListWorkspaceFilesResult(pub Vec<String>);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListWorkspaceTreeParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct ListWorkspaceTreeResult(pub Vec<String>);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadWorkspaceFileParams {
    pub workspace_id: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadWorkspaceFileResult {
    pub path: String,
    pub content: String,
    pub sha256: String,
    pub too_large: bool,
    pub binary: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteWorkspaceFileParams {
    pub workspace_id: String,
    pub path: String,
    pub content: String,
    pub base_sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WriteWorkspaceFileResult {
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RefreshWorkspaceParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RefreshWorkspaceStatsParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RefreshWorkspaceStatsResult {
    pub workspace: Option<super::state::Workspace>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListWorkspaceBranchesParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListWorkspaceBranchesResult {
    pub current: Option<String>,
    pub branches: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckoutWorkspaceBranchParams {
    pub workspace_id: String,
    pub branch: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveWorkspaceParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveProjectParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveProjectResult {
    pub archived_chats: u32,
    pub bytes_freed: i64,
    pub worktrees_kept: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnarchiveProjectParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnarchiveProjectResult {
    pub restored_chats: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedProject {
    pub id: String,
    pub title: String,
    pub path: Option<String>,
    pub archived_at: String,
    pub chats: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedProjectsResult {
    pub projects: Vec<ArchivedProject>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceChangesParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RiskTier {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceRepositoryState {
    Normal,
    Unborn,
    NotGit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    ModeOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileChange {
    pub path: String,
    pub previous_path: Option<String>,
    pub change_kind: WorkspaceChangeKind,
    pub additions: i64,
    pub deletions: i64,
    pub patch: String,
    pub patch_truncated: bool,
    pub binary: bool,
    pub importance: RiskTier,
    pub labels: Vec<String>,
    pub low_signal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChangesResult {
    pub base_commit: Option<String>,
    pub repository_state: WorkspaceRepositoryState,
    pub files: Vec<WorkspaceFileChange>,
    pub total_files: Option<usize>,
    pub files_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceSourceControlParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SourceControlArea {
    Staged,
    Unstaged,
    Untracked,
    Committed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SourceControlStatus {
    Modified,
    Added,
    Deleted,
    Renamed,
    Copied,
    Untracked,
    Conflicted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlEntry {
    pub path: String,
    pub previous_path: Option<String>,
    pub area: SourceControlArea,
    pub status: SourceControlStatus,
    pub additions: Option<i64>,
    pub deletions: Option<i64>,
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlCompare {
    pub base_ref: String,
    pub merge_base: String,
    pub ahead: i64,
    pub behind: i64,
    pub entries: Vec<SourceControlEntry>,
    pub entries_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSourceControlResult {
    pub repository_state: WorkspaceRepositoryState,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub upstream: Option<String>,
    pub entries: Vec<SourceControlEntry>,
    pub entries_truncated: bool,
    pub compare: Option<SourceControlCompare>,
    pub compare_unavailable: Option<String>,
    pub ignored: Vec<String>,
    pub ignored_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceFileDiffParams {
    pub workspace_id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub area: SourceControlArea,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileDiffResult {
    pub patch: String,
    pub truncated: bool,
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionChangesParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_patches: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionChangesUnavailable {
    NoFolder,
    NotGit,
    NoTurns,
    SnapshotFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionChangesResult {
    pub available: bool,
    pub unavailable_reason: Option<SessionChangesUnavailable>,
    pub turns: usize,
    pub since: Option<String>,
    pub additions: i64,
    pub deletions: i64,
    pub changes: Option<WorkspaceChangesResult>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitSessionChangesParams {
    pub session_id: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommitRefusalReason {
    NoCheckout,
    WorkerCheckout,
    TurnActive,
    DetachedHead,
    NothingToCommit,
    EmptyMessage,
    PathOutsideCheckout,
    IdentityMissing,
    RepositoryBusy,
    SigningFailed,
    HookFailed,
    TimedOut,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum CommitSessionChangesResult {
    Committed {
        sha: String,
        branch: String,
        #[serde(rename = "filesChanged")]
        files_changed: i64,
        insertions: i64,
        deletions: i64,
    },
    Refused {
        reason: CommitRefusalReason,
        message: String,
        #[serde(rename = "hookOutput", default, skip_serializing_if = "Option::is_none")]
        hook_output: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreparePushSessionBranchParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PushRefusalReason {
    NoCheckout,
    WorkerCheckout,
    TurnActive,
    DetachedHead,
    NoRemote,
    AmbiguousRemote,
    MultiplePushUrls,
    MirrorRemote,
    DefaultBranch,
    DefaultBranchUnknown,
    ApprovalUnknown,
    ApprovalExpired,
    ApprovalWrongSession,
    BranchChanged,
    HeadMoved,
    RemoteChanged,
    NonFastForward,
    AuthFailed,
    TimedOut,
    RemoteUnreachable,
    RemoteRejected,
    HookFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum PreparePushSessionBranchResult {
    Prepared {
        #[serde(rename = "approvalId")]
        approval_id: String,
        #[serde(rename = "expiresAt")]
        expires_at: String,
        statement: String,
        remote: String,
        branch: String,
        #[serde(rename = "headSha")]
        head_sha: String,
    },
    Refused {
        reason: PushRefusalReason,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushSessionBranchParams {
    pub session_id: String,
    pub approval_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum PushSessionBranchResult {
    Pushed {
        remote: String,
        branch: String,
        #[serde(rename = "headSha")]
        head_sha: String,
        #[serde(rename = "upToDate")]
        up_to_date: bool,
        #[serde(rename = "setUpstream")]
        set_upstream: bool,
    },
    Refused {
        reason: PushRefusalReason,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        #[serde(rename = "hookOutput", default, skip_serializing_if = "Option::is_none")]
        hook_output: Option<String>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;

    #[test]
    fn commit_and_push_results_carry_camel_case_fields_under_a_status_tag() {
        let committed = serde_json::to_value(CommitSessionChangesResult::Committed {
            sha: "abc".into(),
            branch: "feat/x".into(),
            files_changed: 2,
            insertions: 3,
            deletions: 0,
        })
        .unwrap();
        assert_eq!(committed["status"], "committed");
        assert_eq!(committed["filesChanged"], 2);
        let refused = serde_json::to_value(PushSessionBranchResult::Refused {
            reason: PushRefusalReason::NonFastForward,
            message: "m".into(),
            detail: None,
            hook_output: None,
        })
        .unwrap();
        assert_eq!(refused, json!({"status": "refused", "reason": "non_fast_forward", "message": "m"}));
        let pushed = serde_json::to_value(PushSessionBranchResult::Pushed {
            remote: "origin".into(),
            branch: "feat/x".into(),
            head_sha: "abc".into(),
            up_to_date: true,
            set_upstream: false,
        })
        .unwrap();
        assert_eq!(pushed["upToDate"], true);
        assert_eq!(pushed["setUpstream"], false);
        assert!(serde_json::from_value::<PushSessionBranchParams>(json!({"sessionId": "s", "approvalId": "a", "force": true})).is_err());
    }
    use serde_json::json;

    #[test]
    fn params_round_trip_with_camel_case_wire_names() {
        let connect = ConnectWorkspaceFolderParams {
            workspace_id: "w-1".into(),
            path: "/repos/demo".into(),
        };
        let wire = serde_json::to_value(&connect).unwrap();
        assert_eq!(wire, json!({"workspaceId": "w-1", "path": "/repos/demo"}));
        assert_eq!(round_trip(&connect), connect);

        assert_eq!(
            serde_json::to_value(ListWorkspaceFilesParams {
                session_id: "s".into()
            })
            .unwrap(),
            json!({"sessionId": "s"})
        );
        let create = CreateWorkspaceParams {
            title: "Payments".into(),
        };
        assert_eq!(round_trip(&create), create);
        let refresh = RefreshWorkspaceParams {
            workspace_id: "w-1".into(),
        };
        assert_eq!(round_trip(&refresh), refresh);
        let list_branches = ListWorkspaceBranchesParams {
            workspace_id: "w-1".into(),
        };
        assert_eq!(round_trip(&list_branches), list_branches);
        let checkout = CheckoutWorkspaceBranchParams {
            workspace_id: "w-1".into(),
            branch: "feat/real-branch-menu".into(),
        };
        assert_eq!(
            serde_json::to_value(&checkout).unwrap(),
            json!({"workspaceId": "w-1", "branch": "feat/real-branch-menu"})
        );
        assert_eq!(round_trip(&checkout), checkout);
        let archive = ArchiveWorkspaceParams {
            workspace_id: "w-1".into(),
        };
        assert_eq!(round_trip(&archive), archive);
        let changes = WorkspaceChangesParams {
            workspace_id: "w-1".into(),
        };
        assert_eq!(round_trip(&changes), changes);
    }

    #[test]
    fn workspace_change_serializes_with_snake_case_importance() {
        let change = WorkspaceFileChange {
            path: "src/App.tsx".into(),
            previous_path: Some("src/OldApp.tsx".into()),
            change_kind: WorkspaceChangeKind::Renamed,
            additions: 4,
            deletions: 1,
            patch: "@@ -1 +1,4 @@".into(),
            patch_truncated: true,
            binary: false,
            importance: RiskTier::Medium,
            labels: vec!["frontend".into()],
            low_signal: false,
        };
        let wire = serde_json::to_value(&change).unwrap();
        assert_eq!(
            wire,
            json!({
                "path": "src/App.tsx",
                "previousPath": "src/OldApp.tsx",
                "changeKind": "renamed",
                "additions": 4,
                "deletions": 1,
                "patch": "@@ -1 +1,4 @@",
                "patchTruncated": true,
                "binary": false,
                "importance": "medium",
                "labels": ["frontend"],
                "lowSignal": false,
            })
        );
        assert_eq!(round_trip(&change), change);

        let result = WorkspaceChangesResult {
            base_commit: Some("abc123".into()),
            repository_state: WorkspaceRepositoryState::Normal,
            files: vec![change],
            total_files: Some(1),
            files_truncated: false,
        };
        assert_eq!(round_trip(&result), result);
    }

    #[test]
    fn file_listing_result_is_a_bare_array_on_the_wire() {
        let result = ListWorkspaceFilesResult(vec!["src/main.rs".into(), "README.md".into()]);
        assert_eq!(
            serde_json::to_value(&result).unwrap(),
            json!(["src/main.rs", "README.md"])
        );
        assert_eq!(round_trip(&result), result);
    }

    #[test]
    fn params_reject_payloads_missing_their_required_fields() {
        assert!(serde_json::from_value::<CreateWorkspaceParams>(json!({})).is_err());
        assert!(serde_json::from_value::<ConnectWorkspaceFolderParams>(json!({})).is_err());
        assert!(
            serde_json::from_value::<ConnectWorkspaceFolderParams>(json!({"path": "/x"})).is_err(),
            "workspaceId is required"
        );
        assert!(serde_json::from_value::<ListWorkspaceFilesParams>(json!({})).is_err());
        assert!(serde_json::from_value::<RefreshWorkspaceParams>(json!({})).is_err());
        assert!(serde_json::from_value::<ListWorkspaceBranchesParams>(json!({})).is_err());
        assert!(serde_json::from_value::<CheckoutWorkspaceBranchParams>(
            json!({"workspaceId": "w-1"})
        )
        .is_err());
        assert!(serde_json::from_value::<ArchiveWorkspaceParams>(json!({})).is_err());
        assert!(
            serde_json::from_value::<ArchiveWorkspaceParams>(json!({"workspace_id": "w-1"}))
                .is_err()
        );
        assert!(serde_json::from_value::<WorkspaceChangesParams>(json!({})).is_err());
        assert!(serde_json::from_value::<WorkspaceChangesParams>(
            json!({"workspaceId": "w-1", "unexpected": true})
        )
        .is_err());
    }
}
