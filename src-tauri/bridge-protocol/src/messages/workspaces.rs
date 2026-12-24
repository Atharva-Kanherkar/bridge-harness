//! The workspaces domain: the folders and worktrees sessions run in.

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
    /// Folder to connect; a Git repository resolves to its root and links a
    /// project, a plain folder connects as-is.
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloneWorkspaceRepoParams {
    /// GitHub HTTPS or SSH clone URL.
    pub url: String,
    /// Exact destination directory. When absent, Bridge uses its managed projects root.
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

/// Repository-relative file paths; empty for sessions with no workspace root.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct ListWorkspaceFilesResult(pub Vec<String>);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListWorkspaceTreeParams {
    pub workspace_id: String,
}

/// Repository-relative file paths for the editor's tree and file palette.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct ListWorkspaceTreeResult(pub Vec<String>);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadWorkspaceFileParams {
    pub workspace_id: String,
    /// Path relative to the workspace root. Absolute paths and `..` are refused.
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadImageFileParams {
    /// Absolute path of a file the person picked.
    pub path: String,
}

/// The picked file as an image, when its bytes say it is one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadImageFileResult {
    /// Absent for a file that is not a PNG, JPEG, GIF or WebP, or is over 20 MB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<super::TurnImage>,
}

/// One workspace file opened in the editor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadWorkspaceFileResult {
    pub path: String,
    /// Empty when `binary` or `tooLarge` is set.
    pub content: String,
    /// SHA-256 of the bytes on disk. A later write must present this hash, or
    /// it is rejected as a lost update. Empty when `tooLarge` — a file we
    /// declined to read has no write token, and a write carrying an empty
    /// token is refused.
    pub sha256: String,
    /// Over the editor's size ceiling; shown as a notice, not opened.
    pub too_large: bool,
    /// Binary, or text in an encoding editing would rewrite. Read-only: a
    /// write over a file whose bytes are binary is refused server-side.
    pub binary: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteWorkspaceFileParams {
    pub workspace_id: String,
    pub path: String,
    pub content: String,
    /// The hash the editor last read. `null` means "create; must not exist",
    /// which is decided atomically by `O_EXCL`. A mismatch fails the write
    /// rather than clobbering an agent's edit.
    pub base_sha256: Option<String>,
}

/// The hash of the bytes just written, so the editor can keep going without
/// a re-read.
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

/// Re-read one workspace's Git counts and branch: the app's poll for the
/// chat on screen, without the whole app state `refresh_workspace` returns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RefreshWorkspaceStatsParams {
    pub workspace_id: String,
}

/// The workspace as stored after the read; absent when it was archived while
/// Git ran.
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

/// Put a project away with every chat in it. Soft, unlike
/// `workspaces/archive_workspace`: no session, history or folder is deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveProjectParams {
    pub workspace_id: String,
}

/// What archiving a project did. Each chat went through the chat archive, so a
/// worktree it could not prove expendable was kept rather than failing it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveProjectResult {
    /// Top-level chats archived with the project. Their workers and side chats
    /// went with them and are not counted.
    pub archived_chats: u32,
    pub bytes_freed: i64,
    /// Chats whose worktree was kept because it held unsaved work or could not
    /// be inspected.
    pub worktrees_kept: u32,
}

/// Bring an archived project back, with the chats its archive put away.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnarchiveProjectParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnarchiveProjectResult {
    /// Chats returned to history. No worktree is restored and no model starts.
    pub restored_chats: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedProject {
    pub id: String,
    pub title: String,
    pub path: Option<String>,
    pub archived_at: String,
    /// Chats its archive put away that are still archived.
    pub chats: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedProjectsResult {
    /// Newest archive first.
    pub projects: Vec<ArchivedProject>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceChangesParams {
    pub workspace_id: String,
}

/// A file's importance for review triage. Mirrors
/// `bridge_core::completion::RiskTier`.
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

/// One file's working-tree diff against `HEAD`. Mirrors
/// `bridge_core::git::WorkspaceFileChange`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileChange {
    pub path: String,
    pub previous_path: Option<String>,
    pub change_kind: WorkspaceChangeKind,
    pub additions: i64,
    pub deletions: i64,
    /// Unified diff text; empty for files detected as binary.
    pub patch: String,
    pub patch_truncated: bool,
    pub binary: bool,
    pub importance: RiskTier,
    pub labels: Vec<String>,
    /// Lockfiles, generated output, vendored trees: real changes, low review
    /// signal. A UI may collapse these by default, but never omit them.
    pub low_signal: bool,
}

/// `workspaces/workspace_changes`' result: every path that differs from
/// `HEAD` in the workspace's working tree, tracked or not. Mirrors
/// `bridge_core::git::WorkspaceChangeset`.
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

/// Where a changed path lives. Mirrors
/// `bridge_core::source_control::SourceControlArea`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SourceControlArea {
    /// In the index, waiting for the next commit.
    Staged,
    /// Changed in the working tree but not staged, merge conflicts included.
    Unstaged,
    /// New and never added.
    Untracked,
    /// Committed on this branch since it left its base.
    Committed,
}

/// Mirrors `bridge_core::source_control::SourceControlStatus`.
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

/// One changed path in one area. Mirrors
/// `bridge_core::source_control::SourceControlEntry`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlEntry {
    pub path: String,
    pub previous_path: Option<String>,
    pub area: SourceControlArea,
    pub status: SourceControlStatus,
    /// `None` when not counted: binary, or an untracked file past the
    /// inspection budget.
    pub additions: Option<i64>,
    pub deletions: Option<i64>,
    pub binary: bool,
}

/// The branch measured against the branch accepted work lands on. Mirrors
/// `bridge_core::source_control::SourceControlCompare`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlCompare {
    /// As Git names it: `origin/main`.
    pub base_ref: String,
    pub merge_base: String,
    pub ahead: i64,
    pub behind: i64,
    /// Every file that differs between the merge base and HEAD.
    pub entries: Vec<SourceControlEntry>,
    pub entries_truncated: bool,
}

/// `workspaces/workspace_source_control`' result: the checkout's branch, its
/// changes by area, the branch compare, and its gitignored paths. Mirrors
/// `bridge_core::source_control::WorkspaceSourceControl`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSourceControlResult {
    pub repository_state: WorkspaceRepositoryState,
    /// `None` when HEAD is detached.
    pub branch: Option<String>,
    /// `None` before the first commit.
    pub head: Option<String>,
    pub upstream: Option<String>,
    /// Staged, unstaged and untracked rows; a path staged and edited again
    /// appears once per area.
    pub entries: Vec<SourceControlEntry>,
    pub entries_truncated: bool,
    pub compare: Option<SourceControlCompare>,
    pub compare_unavailable: Option<String>,
    /// Gitignored files, and wholly ignored folders once each as `dir/`.
    pub ignored: Vec<String>,
    pub ignored_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceFileDiffParams {
    pub workspace_id: String,
    /// Relative to the workspace root. Absolute paths and `..` are refused.
    pub path: String,
    /// A rename's original path, so the diff pairs the two.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub area: SourceControlArea,
}

/// One file's diff in one area. Mirrors
/// `bridge_core::source_control::SourceControlFileDiff`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileDiffResult {
    /// Unified diff without the `diff --git` header; empty for binary files.
    pub patch: String,
    pub truncated: bool,
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionChangesParams {
    pub session_id: String,
    /// Include each file's patch. Off, only the counts are computed: what a
    /// badge polls for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_patches: Option<bool>,
}

/// Why a chat has no scoped changes view. Mirrors
/// `bridge_core::chat_changes::SessionChangesUnavailable`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionChangesUnavailable {
    NoFolder,
    NotGit,
    NoTurns,
    SnapshotFailed,
}

/// `workspaces/session_changes`' result: what one chat's own turns changed,
/// measured from the snapshot taken before its first turn and kept to the
/// paths its turns touched. Mirrors `bridge_core::chat_changes::SessionChanges`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionChangesResult {
    pub available: bool,
    pub unavailable_reason: Option<SessionChangesUnavailable>,
    /// Turns recorded for the chat.
    pub turns: usize,
    /// When the chat's baseline was taken (RFC 3339).
    pub since: Option<String>,
    /// Line totals across every changed file, including any past the
    /// bounded `changes.files` window.
    pub additions: i64,
    pub deletions: i64,
    pub changes: Option<WorkspaceChangesResult>,
}

/// `workspaces/commit_session_changes`: commit what is in a chat's checkout.
/// Person-initiated; never offered to an agent as a tool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitSessionChangesParams {
    pub session_id: String,
    /// The commit message, committed verbatim.
    pub message: String,
    /// Commit exactly these checkout-relative paths. Absent: commit everything.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
}

/// Why a commit was not made.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CommitRefusalReason {
    NoCheckout,
    /// The session is a worker; its worktree is committed when its result is adopted.
    WorkerCheckout,
    TurnActive,
    DetachedHead,
    NothingToCommit,
    EmptyMessage,
    PathOutsideCheckout,
    IdentityMissing,
    /// Another Git process holds the repository's index lock.
    RepositoryBusy,
    /// Git could not sign the commit (`commit.gpgsign` with GPG or SSH keys).
    SigningFailed,
    HookFailed,
    TimedOut,
}

/// `rename_all` on a tagged enum renames variants, not the fields inside
/// them, so multi-word fields are renamed one by one (see
/// `ResolveReferenceResult`).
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
        /// The end of a failing hook's output, at most 4 KiB.
        #[serde(rename = "hookOutput", default, skip_serializing_if = "Option::is_none")]
        hook_output: Option<String>,
    },
}

/// `workspaces/prepare_push_session_branch`: record a push of the chat's
/// branch and issue a single-use approval for it. Nothing is pushed here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreparePushSessionBranchParams {
    pub session_id: String,
}

/// Why a push was not prepared or not run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PushRefusalReason {
    NoCheckout,
    /// The session is a worker; its branch is not pushed from here.
    WorkerCheckout,
    TurnActive,
    DetachedHead,
    NoRemote,
    AmbiguousRemote,
    /// The remote has more than one push URL, so one approval would cover several destinations.
    MultiplePushUrls,
    /// The remote is configured as a mirror, which pushes every ref.
    MirrorRemote,
    DefaultBranch,
    /// No default branch is recorded and the remote named none when asked.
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
    /// The remote refused the update (for example a protected branch or a server hook).
    RemoteRejected,
    /// The local `pre-push` hook refused the push.
    HookFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum PreparePushSessionBranchResult {
    Prepared {
        #[serde(rename = "approvalId")]
        approval_id: String,
        /// RFC 3339.
        #[serde(rename = "expiresAt")]
        expires_at: String,
        /// The host's own sentence naming what will be pushed where.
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

/// `workspaces/push_session_branch`: run a push prepared by
/// `workspaces/prepare_push_session_branch`, once.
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
        /// Git's own words, when the refusal came from Git.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        /// The end of a failing `pre-push` hook's output, at most 4 KiB.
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
        // Wire names are camelCase; snake_case spellings are not accepted.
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
