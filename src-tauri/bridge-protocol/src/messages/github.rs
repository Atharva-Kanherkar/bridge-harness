//! Read-only GitHub pull-request surface payloads.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubStatusParams {
    pub workspace_id: String,
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum GithubAvailability {
    Available,
    NotInstalled,
    NotAuthenticated { remediation: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepository {
    pub host: String,
    pub owner: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubStatusResult {
    pub availability: GithubAvailability,
    pub repository: Option<GithubRepository>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubPrsParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubPrParams {
    pub workspace_id: String,
    pub number: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubChecksParams {
    pub workspace_id: String,
    pub number: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PullRequestState {
    Open,
    Closed,
    Merged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ReviewDecision {
    None,
    Approved,
    ChangesRequested,
    ReviewRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Mergeability {
    Mergeable,
    Conflicting,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubActor {
    pub login: String,
    /// The account's avatar, present on reads that asked GitHub for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubLabel {
    pub name: String,
    pub color: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubComment {
    pub id: String,
    pub author: Option<GithubActor>,
    pub body: String,
    pub created_at: String,
    pub url: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CheckRollup {
    pub total: u32,
    pub queued: u32,
    pub in_progress: u32,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    pub cancelled: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestSummary {
    pub number: u64,
    pub title: String,
    pub state: PullRequestState,
    pub is_draft: bool,
    pub author: Option<GithubActor>,
    pub head_branch: String,
    pub review_decision: ReviewDecision,
    pub mergeability: Mergeability,
    pub merge_state_status: String,
    pub checks: CheckRollup,
    pub url: String,
}

/// One commit on a pull request's head branch. `abbreviated_oid` is derived
/// here rather than in the client so every surface shortens a SHA the same way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCommit {
    pub oid: String,
    pub abbreviated_oid: String,
    pub message_headline: String,
    pub message_body: String,
    pub committed_at: String,
    pub authors: Vec<GithubActor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestDetail {
    pub summary: PullRequestSummary,
    pub body: String,
    pub base_branch: String,
    pub comments: Vec<GithubComment>,
    pub labels: Vec<GithubLabel>,
    pub commits: Vec<PullRequestCommit>,
    pub additions: u64,
    pub deletions: u64,
    pub changed_files: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestFile {
    pub path: String,
    pub previous_path: Option<String>,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
    pub patch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewComment {
    pub id: String,
    pub database_id: Option<u64>,
    pub author: Option<GithubActor>,
    pub body: String,
    pub created_at: String,
    pub url: String,
    pub reply_to_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewThread {
    pub id: String,
    pub is_resolved: bool,
    pub is_outdated: bool,
    pub path: String,
    pub line: Option<u64>,
    pub original_line: Option<u64>,
    /// The diff hunk the conversation was opened on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_hunk: Option<String>,
    /// Whether the signed-in account may resolve this conversation.
    #[serde(default)]
    pub viewer_can_resolve: bool,
    /// Whether the signed-in account may reopen this conversation.
    #[serde(default)]
    pub viewer_can_unresolve: bool,
    /// Whether the signed-in account may reply in this conversation.
    #[serde(default)]
    pub viewer_can_reply: bool,
    pub comments: Vec<ReviewComment>,
}

/// Which side of a diff a new review comment sits on: the old file or the new.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum GithubDiffSide {
    Left,
    Right,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubMediaParams {
    pub workspace_id: String,
    /// An https address on a GitHub-owned host. Anything else is refused.
    pub url: String,
}

/// One image or video, fetched with the signed-in account so an attachment on
/// a private repository can be shown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubMediaResult {
    /// Sniffed from the bytes; always `image/*` or `video/*`.
    pub mime_type: String,
    /// The file, base64-encoded.
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubPullRequestsResult {
    pub pull_requests: Vec<PullRequestSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubPullRequestResult {
    pub pull_request: PullRequestDetail,
    pub review_threads: Vec<ReviewThread>,
    pub files: Vec<PullRequestFile>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum IssueState {
    Open,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct IssueSummary {
    pub number: u64,
    pub title: String,
    pub state: IssueState,
    pub author: Option<GithubActor>,
    pub labels: Vec<GithubLabel>,
    pub created_at: String,
    pub updated_at: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct IssueDetail {
    pub summary: IssueSummary,
    pub body: String,
    pub comments: Vec<GithubComment>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubIssuesParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubIssuesResult {
    pub issues: Vec<IssueSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubIssueParams {
    pub workspace_id: String,
    pub number: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubIssueResult {
    pub issue: IssueDetail,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubRepositoryParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepositoryResult {
    pub name_with_owner: String,
    pub description: String,
    pub visibility: String,
    pub default_branch: String,
    pub primary_language: Option<String>,
    pub url: String,
    pub open_issues: u64,
    pub open_pull_requests: u64,
    pub labels: Vec<GithubLabel>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum GithubCheckStatus {
    Queued,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum GithubCheckConclusion {
    Success,
    Failure,
    Cancelled,
    Skipped,
    Neutral,
    TimedOut,
    ActionRequired,
    StartupFailure,
    Stale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCheck {
    pub name: String,
    pub status: GithubCheckStatus,
    pub conclusion: Option<GithubCheckConclusion>,
    pub log_url: String,
    pub workflow: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubChecksResult {
    pub checks: Vec<PullRequestCheck>,
}

// --- mutating actions (slice 4) --------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubMergeConfigParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum MergeStrategy {
    Merge,
    Squash,
    Rebase,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MergeStrategies {
    pub merge: bool,
    pub squash: bool,
    pub rebase: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubMergeConfigResult {
    pub strategies: MergeStrategies,
    pub default_strategy: MergeStrategy,
    /// The viewer administers the repository, so a merge may bypass its
    /// branch rules (`admin` on the merge action). GitHub can still refuse.
    #[serde(default)]
    pub viewer_can_bypass: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ReviewEvent {
    Approve,
    RequestChanges,
    Comment,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum GithubTarget {
    PullRequest,
    Issue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum LabelOperation {
    Add,
    Remove,
}

/// Open/closed transitions. Marking a draft ready for review is a separate
/// action because `gh` spells it `pr ready`, not a state edit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum StateOperation {
    Close,
    Reopen,
}

/// One mutating GitHub action. The `kind` tag selects the variant; every write
/// path is expressed here so a client cannot smuggle a free-form `gh` argument.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum GithubAction {
    Merge {
        number: u64,
        strategy: MergeStrategy,
        /// The squash/merge commit subject; `gh`'s default when absent.
        #[serde(skip_serializing_if = "Option::is_none")]
        subject: Option<String>,
        /// The commit body; `gh`'s default when absent.
        #[serde(skip_serializing_if = "Option::is_none")]
        body: Option<String>,
        /// Delete the head branch after the merge (slice 5 of issue #1028).
        // `rename_all` does not reach struct-variant fields; name it explicitly.
        #[serde(rename = "deleteBranch", skip_serializing_if = "Option::is_none")]
        delete_branch: Option<bool>,
        /// Merge with administrator rights, bypassing branch rules
        /// (`gh pr merge --admin`). Added in protocol 1.96.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        admin: Option<bool>,
    },
    Review { number: u64, event: ReviewEvent, body: String },
    Reply {
        number: u64,
        // `rename_all` does not reach struct-variant fields; name it explicitly
        // so the wire stays camelCase like every other payload.
        #[serde(rename = "commentId")]
        comment_id: u64,
        body: String,
    },
    Rerun { number: u64 },
    Label {
        target: GithubTarget,
        number: u64,
        label: String,
        operation: LabelOperation,
    },
    Comment {
        target: GithubTarget,
        number: u64,
        body: String,
    },
    SetState {
        target: GithubTarget,
        number: u64,
        operation: StateOperation,
    },
    Ready { number: u64 },
    /// Recreate a deleted pull-request head branch at its merge SHA (the
    /// receipt's "Restore branch"; issue #1028 slice 5).
    RestoreBranch {
        number: u64,
        /// The branch name to recreate.
        branch: String,
    },
    /// Resolve (`resolved: true`) or reopen one review conversation.
    ResolveThread {
        number: u64,
        /// The conversation's node id, as returned with the pull request.
        #[serde(rename = "threadId")]
        thread_id: String,
        resolved: bool,
    },
    /// Open a new review conversation on one line of the diff.
    ReviewComment {
        number: u64,
        path: String,
        /// The line in the file: the new file for `right`, the old for `left`.
        line: u64,
        side: GithubDiffSide,
        body: String,
    },
}

/// Record one mutating action and get a short-lived, single-use approval for
/// it. Nothing is written to GitHub; `github/github_act` runs it later.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubPrepareActParams {
    pub workspace_id: String,
    pub action: GithubAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubPrepareActResult {
    /// The server-issued approval `github/github_act` must send back.
    pub approval_id: String,
    /// RFC 3339; the approval is refused after this moment.
    pub expires_at: String,
    /// The exact operation and target, e.g. `merge PR #5 (squash) on o/r`.
    pub statement: String,
}

/// Run the action recorded by `github/github_prepare_act`. The approval is
/// spent on first use; the action that runs is the stored one, so a client
/// cannot change it after preparing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubActParams {
    pub workspace_id: String,
    pub approval_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubActResult {
    /// Whether the action actually ran. `false` when the approval was denied.
    pub executed: bool,
    /// A short outcome statement, or the reason it did not run.
    pub message: String,
}

// --- subagent PR review (slice 6) -------------------------------------------

/// Review a pull request. A local harness queues a review job, the same as
/// `reviews/start_review`: Bridge prepares the PR, the reviewer drafts
/// findings, and the person triages and posts them. `bugbot` asks Cursor
/// Bugbot to review on GitHub instead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubReviewParams {
    pub workspace_id: String,
    pub number: u64,
    /// The harness that reviews (`claude` | `codex` | `opencode`), or `bugbot`
    /// to post `cursor review` and summon Cursor Bugbot on GitHub.
    pub harness: String,
    /// Deprecated and ignored: a review is a standalone job with no parent
    /// chat. Still accepted so older clients keep working.
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubReviewResult {
    /// For a local harness, the review job's status: `queued`, `preparing`,
    /// `reviewing`, `drafted` or `posting`. A live job that already reviews
    /// this head with this harness is returned rather than a second one, so
    /// `drafted` means a draft is waiting for triage. `launched` or `failed`
    /// for Cursor Bugbot. Older daemons also answered `awaitingApproval`.
    pub status: String,
    /// Always absent now: a review job has no session. Kept for older clients.
    pub session_id: Option<String>,
    /// The review job, for `reviews/get_review`. Absent for Cursor Bugbot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    /// A short human statement of the outcome.
    pub message: String,
}

// --- checkout into a task worktree (slice 5) --------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubCheckoutParams {
    pub workspace_id: String,
    pub number: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubCheckoutResult {
    /// The workspace node the checkout registered (or found) — always distinct
    /// from the source workspace the PR was viewed from.
    pub workspace_id: String,
    pub path: String,
    pub branch: String,
    /// `true` when a previous checkout's worktree/node was reused.
    pub reused: bool,
}

// --- connecting a workspace to a GitHub repository -------------------------

/// Point a workspace at a GitHub repository. The pane offers this instead of
/// reporting a resolution failure: a folder that is not a git repository yet,
/// or one with no GitHub remote, is a setup step rather than an error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubConnectParams {
    pub workspace_id: String,
    /// A GitHub HTTPS or SSH remote URL. Validated before any git call runs.
    pub remote_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubConnectResult {
    /// The repository the workspace now resolves to — proof the connection
    /// took, not just that the git commands exited zero.
    pub repository: GithubRepository,
    /// `true` when the folder had no git repository and one was initialized.
    pub initialized: bool,
    /// `true` when an existing `origin` was repointed rather than added.
    pub replaced_remote: bool,
    /// What happened to the repository's files, when the folder had no commits
    /// of its own. Absent when it had: its history is left alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<GithubConnectHistory>,
}

/// What became of a connected repository's files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GithubConnectHistoryOutcome {
    /// Its default branch is checked out, beside the files already here.
    CheckedOut,
    /// The repository has no commits yet, so there was nothing to bring down.
    Empty,
    /// Files already here have the same names. None was touched.
    Blocked,
    /// The files could not be fetched or written. The connection stands.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubConnectHistory {
    pub outcome: GithubConnectHistoryOutcome,
    /// The repository's default branch, once known.
    pub branch: Option<String>,
    /// The first local files in the way, when `blocked`.
    pub blocked_paths: Vec<String>,
    /// How many there are in all.
    pub blocked_total: u32,
    /// Why, when `failed`.
    pub message: Option<String>,
}

// --- chat-attached pull requests --------------------------------------------

/// The pull requests linked to one chat. Sessions attach through a verified
/// `gh pr create` completion or the explicit Attach PR action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubSessionPrsParams {
    pub session_id: String,
    /// Bypass the short `gh` caches (chat reopened, manual retry).
    #[serde(default)]
    pub refresh: bool,
}

/// One chat-attached pull request with live state. `stale` marks a last-known
/// snapshot kept through a transient `gh` failure; `checkDetails` feeds the
/// card's collapsible check list, including failure log links.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionPullRequest {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: PullRequestState,
    pub is_draft: bool,
    /// `conflicting` when the PR cannot merge cleanly. GitHub computes it
    /// lazily, so `unknown` is normal right after a push and never a conflict.
    #[serde(default = "unknown_mergeability")]
    pub mergeability: Mergeability,
    pub head_branch: String,
    pub head_sha: String,
    pub checks: CheckRollup,
    pub check_details: Vec<PullRequestCheck>,
    /// `toolCompletion` (verified `gh pr create`), `manual` (Attach PR) or
    /// `bridgeOpened` (Bridge opened it at a person's request).
    pub attribution: String,
    pub attached_at: String,
    pub fetched_at: Option<String>,
    pub stale: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubSessionPrsResult {
    pub pull_requests: Vec<SessionPullRequest>,
}

fn unknown_mergeability() -> Mergeability {
    Mergeability::Unknown
}

/// Every chat's linked pull requests in one read, for the chat list. Without
/// `refresh` the daemon answers from stored snapshots and makes no `gh` call;
/// with it, only open pull requests are re-read live.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubSidebarPrsParams {
    #[serde(default)]
    pub refresh: bool,
}

/// One chat's linked pull requests, newest first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatPullRequests {
    pub session_id: String,
    pub pull_requests: Vec<SessionPullRequest>,
}

/// Only chats with at least one linked pull request appear.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubSidebarPrsResult {
    pub chats: Vec<ChatPullRequests>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubAttachPrParams {
    pub session_id: String,
    /// A pull request URL, or a bare number (`341` or `#341`) read against the
    /// repository the session's workspace resolves to.
    pub reference: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GithubAttachPrResult {
    pub attached: bool,
    pub message: String,
    pub pull_request: Option<SessionPullRequest>,
}

// --- opening a pull request for a chat's branch ------------------------------

/// `github/github_prepare_open_pull_request`: record a pull request for the chat's own
/// branch and issue a single-use approval for it. Nothing is written here.
/// Person-initiated; never offered to an agent as a tool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubPrepareOpenPullRequestParams {
    pub session_id: String,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub draft: bool,
    /// The branch to merge into. Absent: the remote's default branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
}

/// Why a pull request was not prepared or not opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OpenPullRequestRefusalReason {
    NoCheckout,
    /// The session is a worker; its branch is not opened from here.
    WorkerCheckout,
    DetachedHead,
    EmptyTitle,
    TitleTooLong,
    /// The title has a line break or another control character.
    InvalidTitle,
    BodyTooLong,
    /// The base is not a valid branch name, or it holds a Unicode format
    /// character (a bidirectional override, a zero-width space) that could
    /// make it read as another name. A default branch GitHub names is checked
    /// the same way.
    InvalidBase,
    /// The chat's branch name holds a Unicode format character that could
    /// make it read as another name.
    InvalidHead,
    /// `gh` is not installed or not signed in; see `availability`.
    GithubUnavailable,
    NoRemote,
    AmbiguousRemote,
    /// The remote a push goes to has several push URLs or is a mirror.
    UnsupportedRemote,
    /// The remote's push URL does not name a GitHub repository (a local path,
    /// another host's alias). Bridge does not guess a repository for it.
    RemoteNotGithub,
    /// The remote reads from one GitHub repository and pushes to another.
    RepositoryMismatch,
    AuthFailed,
    RemoteUnreachable,
    TimedOut,
    /// The remote has no branch of that name: push first.
    BranchNotOnRemote,
    /// The remote branch is not at the local head: push first.
    RemoteBranchNotAtHead,
    DefaultBranchUnknown,
    BaseMissing,
    HeadIsBase,
    /// The head has no commit the base lacks.
    NothingToOpen,
    ApprovalUnknown,
    ApprovalExpired,
    ApprovalWrongSession,
    TitleChanged,
    BodyChanged,
    BaseChanged,
    DraftChanged,
    BranchChanged,
    HeadMoved,
    /// The branch now pushes to another remote or another address of the
    /// same repository.
    RemoteChanged,
    /// The branch now pushes to another GitHub repository.
    RepositoryChanged,
    /// An open pull request for the branch merges into another base; `detail`
    /// carries its address. Nothing was linked or opened.
    AlreadyOpenIntoAnotherBase,
    /// `gh pr create` failed for another reason; see `detail`.
    GithubRefused,
}

/// What GitHub says the pull request it just opened is, read back after the
/// create, against what was approved. A read-back that names another commit
/// or base is not a read-back state: the answer is `openedDiffers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum OpenedPullRequestReadBack {
    /// GitHub's head commit and base are the approved ones.
    Confirmed {
        #[serde(rename = "headSha")]
        head_sha: String,
        base: String,
    },
    /// The read-back failed, so the head commit is not confirmed and none was
    /// recorded.
    Unconfirmed {
        #[serde(rename = "approvedHeadSha")]
        approved_head_sha: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum GithubPrepareOpenPullRequestResult {
    Prepared {
        #[serde(rename = "approvalId")]
        approval_id: String,
        /// RFC 3339.
        #[serde(rename = "expiresAt")]
        expires_at: String,
        /// The host's own sentence naming what will be opened where.
        statement: String,
        /// `owner/repo`, or `host/owner/repo` off github.com.
        repository: String,
        head: String,
        #[serde(rename = "headSha")]
        head_sha: String,
        base: String,
        draft: bool,
    },
    Refused {
        reason: OpenPullRequestRefusalReason,
        message: String,
        /// Git's or `gh`'s own words, when the refusal came from them.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        /// Why `gh` cannot be used, for `github_unavailable`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        availability: Option<GithubAvailability>,
    },
}

/// `github/github_open_pull_request`: open the pull request prepared by
/// `github/github_prepare_open_pull_request`, once. The title, body, base and draft
/// flag must be the ones approved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubOpenPullRequestParams {
    pub session_id: String,
    pub approval_id: String,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub draft: bool,
    pub base: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum GithubOpenPullRequestResult {
    /// GitHub opened the pull request. It is linked to the chat unless
    /// `recorded` is false.
    Created {
        #[serde(rename = "pullRequest")]
        pull_request: SessionPullRequest,
        /// GitHub's head commit and base, read back after the create.
        #[serde(rename = "readBack")]
        read_back: OpenedPullRequestReadBack,
        /// False: the pull request exists but Bridge could not record the
        /// link on this chat.
        recorded: bool,
        /// What the person should know when the read-back did not confirm
        /// the approval or the link was not recorded.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        notice: Option<String>,
    },
    /// An open pull request for the branch into the same base already
    /// existed; it was linked with GitHub's head commit and nothing was created.
    Existing {
        #[serde(rename = "pullRequest")]
        pull_request: SessionPullRequest,
    },
    /// `gh pr create` succeeded but named no pull request, and none into the
    /// approved base could be found afterwards. A pull request very likely
    /// exists; nothing was linked. The person checks GitHub before preparing
    /// again.
    OpenedUnconfirmed {
        /// The repository the create was sent to, host-qualified.
        repository: String,
        head: String,
        base: String,
        /// Always `unconfirmed`: GitHub's head commit could not be read.
        #[serde(rename = "readBack")]
        read_back: OpenedPullRequestReadBack,
        /// Always false: there was no pull request to link.
        recorded: bool,
        notice: String,
        /// What `gh` printed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    /// `gh pr create` succeeded and named a pull request in a repository other
    /// than the approved one. It is never linked.
    OpenedElsewhere {
        /// The address `gh` printed.
        url: String,
        /// The repository that address names, host-qualified.
        repository: String,
        /// The approved repository, host-qualified.
        #[serde(rename = "approvedRepository")]
        approved_repository: String,
        notice: String,
    },
    /// GitHub opened the pull request, but reading it back shows a head
    /// commit or base other than the approved one: the branch moved between
    /// Bridge's check and the create. It is not linked as opened by Bridge;
    /// the person reviews it on GitHub. It is not turned into a draft.
    OpenedDiffers {
        /// The pull request's address.
        url: String,
        /// The approved repository, host-qualified.
        repository: String,
        head: String,
        #[serde(rename = "approvedHeadSha")]
        approved_head_sha: String,
        #[serde(rename = "githubHeadSha")]
        github_head_sha: String,
        #[serde(rename = "approvedBase")]
        approved_base: String,
        #[serde(rename = "githubBase")]
        github_base: String,
        /// Always false: Bridge does not link a pull request it cannot
        /// confirm it opened as approved.
        recorded: bool,
        notice: String,
    },
    Refused {
        reason: OpenPullRequestRefusalReason,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        availability: Option<GithubAvailability>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    #[test]
    fn open_pull_request_prepare_payloads_carry_camel_case_fields_under_a_status_tag() {
        let prepare = GithubPrepareOpenPullRequestParams {
            session_id: "chat".into(),
            title: "Add the thing".into(),
            body: "Body".into(),
            draft: true,
            base: None,
        };
        assert_eq!(
            serde_json::to_value(&prepare).unwrap(),
            json!({"sessionId": "chat", "title": "Add the thing", "body": "Body", "draft": true})
        );
        assert_eq!(round_trip(&prepare), prepare);
        let defaults: GithubPrepareOpenPullRequestParams =
            serde_json::from_value(json!({"sessionId": "chat", "title": "t", "body": ""})).unwrap();
        assert!(!defaults.draft);
        // The head is never the client's to name.
        assert!(serde_json::from_value::<GithubPrepareOpenPullRequestParams>(
            json!({"sessionId": "chat", "title": "t", "body": "", "head": "main"})
        )
        .is_err());
        let prepared = serde_json::to_value(GithubPrepareOpenPullRequestResult::Prepared {
            approval_id: "a".into(),
            expires_at: "2026-12-01T00:02:00+00:00".into(),
            statement: "s".into(),
            repository: "o/r".into(),
            head: "feat/x".into(),
            head_sha: "abc".into(),
            base: "main".into(),
            draft: false,
        })
        .unwrap();
        assert_eq!(prepared["status"], "prepared");
        assert_eq!(prepared["approvalId"], "a");
        assert_eq!(prepared["headSha"], "abc");
        let refused = serde_json::to_value(GithubPrepareOpenPullRequestResult::Refused {
            reason: OpenPullRequestRefusalReason::GithubUnavailable,
            message: "m".into(),
            detail: None,
            availability: Some(GithubAvailability::NotAuthenticated { remediation: "gh auth login".into() }),
        })
        .unwrap();
        assert_eq!(
            refused,
            json!({"status": "refused", "reason": "github_unavailable", "message": "m",
                   "availability": {"status": "notAuthenticated", "remediation": "gh auth login"}})
        );
    }

    #[test]
    fn open_pull_request_act_payloads_carry_camel_case_fields_under_a_status_tag() {
        let act = GithubOpenPullRequestParams {
            session_id: "chat".into(),
            approval_id: "a".into(),
            title: "t".into(),
            body: "b".into(),
            draft: false,
            base: "main".into(),
        };
        assert_eq!(
            serde_json::to_value(&act).unwrap(),
            json!({"sessionId": "chat", "approvalId": "a", "title": "t", "body": "b", "draft": false, "base": "main"})
        );
        assert_eq!(round_trip(&act), act);
        let refused = serde_json::to_value(GithubOpenPullRequestResult::Refused {
            reason: OpenPullRequestRefusalReason::RemoteBranchNotAtHead,
            message: "m".into(),
            detail: None,
            availability: None,
        })
        .unwrap();
        assert_eq!(refused, json!({"status": "refused", "reason": "remote_branch_not_at_head", "message": "m"}));
        let differs = GithubOpenPullRequestResult::OpenedDiffers {
            url: "https://github.com/o/r/pull/7".into(),
            repository: "github.com/o/r".into(),
            head: "feat/x".into(),
            approved_head_sha: "a".into(),
            github_head_sha: "g".into(),
            approved_base: "main".into(),
            github_base: "main".into(),
            recorded: false,
            notice: "n".into(),
        };
        assert_eq!(
            serde_json::to_value(&differs).unwrap(),
            json!({"status": "openedDiffers", "url": "https://github.com/o/r/pull/7", "repository": "github.com/o/r", "head": "feat/x",
                   "approvedHeadSha": "a", "githubHeadSha": "g", "approvedBase": "main", "githubBase": "main", "recorded": false, "notice": "n"})
        );
        assert_eq!(round_trip(&differs), differs);
        assert!(
            serde_json::from_value::<OpenedPullRequestReadBack>(json!({"status": "differs", "approvedHeadSha": "a"})).is_err(),
            "a moved head is its own outcome, never a read-back of a created pull request"
        );
        assert_eq!(serde_json::to_value(OpenPullRequestRefusalReason::InvalidHead).unwrap(), json!("invalid_head"));
        assert_eq!(
            serde_json::to_value(OpenedPullRequestReadBack::Unconfirmed { approved_head_sha: "a".into() }).unwrap(),
            json!({"status": "unconfirmed", "approvedHeadSha": "a"})
        );
        assert_eq!(
            serde_json::to_value(OpenPullRequestRefusalReason::AlreadyOpenIntoAnotherBase).unwrap(),
            json!("already_open_into_another_base")
        );
        assert_eq!(serde_json::to_value(OpenPullRequestRefusalReason::RemoteNotGithub).unwrap(), json!("remote_not_github"));
        let unconfirmed = GithubOpenPullRequestResult::OpenedUnconfirmed {
            repository: "github.com/o/r".into(),
            head: "feat/x".into(),
            base: "main".into(),
            read_back: OpenedPullRequestReadBack::Unconfirmed { approved_head_sha: "a".into() },
            recorded: false,
            notice: "n".into(),
            detail: None,
        };
        assert_eq!(
            serde_json::to_value(&unconfirmed).unwrap(),
            json!({"status": "openedUnconfirmed", "repository": "github.com/o/r", "head": "feat/x", "base": "main",
                   "readBack": {"status": "unconfirmed", "approvedHeadSha": "a"}, "recorded": false, "notice": "n"})
        );
        assert_eq!(round_trip(&unconfirmed), unconfirmed);
        let elsewhere = GithubOpenPullRequestResult::OpenedElsewhere {
            url: "https://github.com/x/y/pull/1".into(),
            repository: "github.com/x/y".into(),
            approved_repository: "github.com/o/r".into(),
            notice: "n".into(),
        };
        assert_eq!(
            serde_json::to_value(&elsewhere).unwrap(),
            json!({"status": "openedElsewhere", "url": "https://github.com/x/y/pull/1", "repository": "github.com/x/y",
                   "approvedRepository": "github.com/o/r", "notice": "n"})
        );
        assert_eq!(round_trip(&elsewhere), elsewhere);
    }

    #[test]
    fn github_checkout_payloads_round_trip_camel_case_and_reject_unknown_fields() {
        let params = GithubCheckoutParams {
            workspace_id: "workspace-1".into(),
            number: 344,
        };
        assert_eq!(
            serde_json::to_value(&params).unwrap(),
            json!({"workspaceId": "workspace-1", "number": 344})
        );
        assert_eq!(round_trip(&params), params);
        assert!(serde_json::from_value::<GithubCheckoutParams>(
            json!({"workspaceId": "w", "number": 1, "extra": true})
        )
        .is_err());
        let result = GithubCheckoutResult {
            workspace_id: "workspace-2".into(),
            path: "/data/worktrees/github/pr-344-feat-x".into(),
            branch: "feat/x".into(),
            reused: true,
        };
        assert_eq!(round_trip(&result), result);
    }

    #[test]
    fn github_connect_payloads_round_trip_camel_case_and_reject_unknown_fields() {
        let params = GithubConnectParams {
            workspace_id: "workspace-1".into(),
            remote_url: "https://github.com/bridge/harness".into(),
        };
        assert_eq!(
            serde_json::to_value(&params).unwrap(),
            json!({"workspaceId": "workspace-1", "remoteUrl": "https://github.com/bridge/harness"})
        );
        assert_eq!(round_trip(&params), params);
        assert!(serde_json::from_value::<GithubConnectParams>(
            json!({"workspaceId": "w", "remoteUrl": "https://github.com/a/b", "extra": true})
        )
        .is_err());
        let result = GithubConnectResult {
            repository: GithubRepository {
                host: "github.com".into(),
                owner: "bridge".into(),
                name: "harness".into(),
            },
            initialized: true,
            replaced_remote: false,
            history: None,
        };
        assert_eq!(round_trip(&result), result);
        assert!(serde_json::to_value(&result).unwrap().get("history").is_none(), "an absent history is left off the wire");
        let blocked = GithubConnectResult {
            history: Some(GithubConnectHistory {
                outcome: GithubConnectHistoryOutcome::Blocked,
                branch: Some("main".into()),
                blocked_paths: vec!["README.md".into()],
                blocked_total: 1,
                message: None,
            }),
            ..result
        };
        assert_eq!(
            serde_json::to_value(&blocked).unwrap()["history"],
            json!({"outcome": "blocked", "branch": "main", "blockedPaths": ["README.md"], "blockedTotal": 1, "message": null})
        );
        assert_eq!(round_trip(&blocked), blocked);
    }

    #[test]
    fn github_read_payloads_use_camel_case_and_inert_data_shapes() {
        let status_params = GithubStatusParams { workspace_id: "workspace-1".into(), refresh: true };
        assert_eq!(serde_json::to_value(&status_params).unwrap(), json!({"workspaceId": "workspace-1", "refresh": true}));
        assert_eq!(round_trip(&status_params), status_params);
        assert_eq!(serde_json::from_value::<GithubStatusParams>(json!({"workspaceId": "workspace-1"})).unwrap().refresh, false);
        let params = GithubPrParams {
            workspace_id: "workspace-1".into(),
            number: 341,
        };
        assert_eq!(
            serde_json::to_value(&params).unwrap(),
            json!({"workspaceId": "workspace-1", "number": 341})
        );
        assert_eq!(round_trip(&params), params);
        assert!(serde_json::from_value::<GithubChecksParams>(
            json!({"workspaceId": "w", "number": 1, "extra": true})
        )
        .is_err());
        let status = GithubStatusResult {
            availability: GithubAvailability::NotAuthenticated {
                remediation: "gh auth login".into(),
            },
            repository: None,
        };
        assert_eq!(round_trip(&status), status);

        let issue = GithubIssueParams { workspace_id: "workspace-1".into(), number: 17 };
        assert_eq!(serde_json::to_value(&issue).unwrap(), json!({"workspaceId": "workspace-1", "number": 17}));
        assert_eq!(round_trip(&issue), issue);
        assert!(serde_json::from_value::<GithubRepositoryParams>(
            json!({"workspaceId": "w", "extra": true})
        ).is_err());
    }

    #[test]
    fn github_act_payloads_round_trip_camel_case_and_reject_unknown_fields() {
        let prepare = GithubPrepareActParams {
            workspace_id: "workspace-1".into(),
            action: GithubAction::Merge {
                number: 328,
                strategy: MergeStrategy::Squash,
                subject: None,
                body: None,
                delete_branch: Some(true),
                admin: None,
            },
        };
        // Optional merge fields ride the same camelCase wire; absent options
        // serialize away so an old payload still round-trips.
        assert_eq!(
            serde_json::to_value(&prepare).unwrap(),
            json!({
                "workspaceId": "workspace-1",
                "action": {"kind": "merge", "number": 328, "strategy": "squash", "deleteBranch": true},
            })
        );
        assert_eq!(round_trip(&prepare), prepare);

        let prepared = GithubPrepareActResult {
            approval_id: "a-1".into(),
            expires_at: "2026-12-01T00:02:00+00:00".into(),
            statement: "merge PR #328 (squash) on o/r".into(),
        };
        assert_eq!(
            serde_json::to_value(&prepared).unwrap(),
            json!({"approvalId": "a-1", "expiresAt": "2026-12-01T00:02:00+00:00", "statement": "merge PR #328 (squash) on o/r"})
        );
        assert_eq!(round_trip(&prepared), prepared);

        let params = GithubActParams { workspace_id: "w".into(), approval_id: "a-1".into() };
        assert_eq!(serde_json::to_value(&params).unwrap(), json!({"workspaceId": "w", "approvalId": "a-1"}));
        assert_eq!(round_trip(&params), params);
        // The caller can no longer assert its own approval or pick the action.
        assert!(serde_json::from_value::<GithubActParams>(
            json!({"workspaceId": "w", "approvalId": "a-1", "confirmed": true})
        )
        .is_err());
        assert!(serde_json::from_value::<GithubActParams>(
            json!({"workspaceId": "w", "approvalId": "a-1", "action": {"kind": "rerun", "number": 1}})
        )
        .is_err());
        assert!(serde_json::from_value::<GithubActParams>(
            json!({"workspaceId": "w", "action": {"kind": "rerun", "number": 1}, "confirmed": true})
        )
        .is_err());

        let reply = GithubPrepareActParams {
            workspace_id: "w".into(),
            action: GithubAction::Reply {
                number: 341,
                comment_id: 7,
                body: "thanks".into(),
            },
        };
        assert_eq!(round_trip(&reply), reply);

        let label = GithubAction::Label {
            target: GithubTarget::PullRequest,
            number: 341,
            label: "bug".into(),
            operation: LabelOperation::Add,
        };
        assert_eq!(
            serde_json::to_value(&label).unwrap(),
            json!({"kind": "label", "target": "pullRequest", "number": 341, "label": "bug", "operation": "add"})
        );
        assert_eq!(round_trip(&label), label);

        // Unknown fields are rejected at both the params and the action level.
        assert!(serde_json::from_value::<GithubPrepareActParams>(
            json!({"workspaceId": "w", "action": {"kind": "rerun", "number": 1}, "extra": 1})
        )
        .is_err());
        assert!(serde_json::from_value::<GithubAction>(
            json!({"kind": "rerun", "number": 1, "extra": 1})
        )
        .is_err());

        let config = GithubMergeConfigResult {
            strategies: MergeStrategies {
                merge: true,
                squash: true,
                rebase: false,
            },
            default_strategy: MergeStrategy::Squash,
            viewer_can_bypass: true,
        };
        assert_eq!(round_trip(&config), config);
        assert_eq!(serde_json::to_value(config).unwrap()["viewerCanBypass"], json!(true));

        let acted = GithubActResult {
            executed: false,
            message: "Declined: merge PR #328 (squash)".into(),
        };
        assert_eq!(round_trip(&acted), acted);
    }

    #[test]
    fn an_admin_merge_is_optional_on_the_wire() {
        // Without `admin` (every client before 1.96) the field decodes to None
        // and serializes away, so the old payload is unchanged.
        let plain: GithubAction =
            serde_json::from_value(json!({"kind": "merge", "number": 7, "strategy": "squash"})).unwrap();
        assert!(matches!(plain, GithubAction::Merge { admin: None, .. }));
        assert_eq!(
            serde_json::to_value(&plain).unwrap(),
            json!({"kind": "merge", "number": 7, "strategy": "squash"})
        );

        let admin: GithubAction =
            serde_json::from_value(json!({"kind": "merge", "number": 7, "strategy": "rebase", "admin": true})).unwrap();
        assert!(matches!(admin, GithubAction::Merge { admin: Some(true), .. }));
        assert_eq!(round_trip(&admin), admin);
        assert_eq!(serde_json::to_value(&admin).unwrap()["admin"], json!(true));

        // A config from a daemon that never reports the field reads as "cannot bypass".
        let config: GithubMergeConfigResult = serde_json::from_value(json!({
            "strategies": {"merge": true, "squash": true, "rebase": false},
            "defaultStrategy": "squash",
        }))
        .unwrap();
        assert!(!config.viewer_can_bypass);
    }

    #[test]
    fn conversation_and_state_actions_round_trip_camel_case() {
        let comment = GithubAction::Comment {
            target: GithubTarget::PullRequest,
            number: 341,
            body: "looks good".into(),
        };
        assert_eq!(
            serde_json::to_value(&comment).unwrap(),
            json!({"kind": "comment", "target": "pullRequest", "number": 341, "body": "looks good"})
        );
        assert_eq!(round_trip(&comment), comment);

        let close = GithubAction::SetState {
            target: GithubTarget::Issue,
            number: 17,
            operation: StateOperation::Close,
        };
        assert_eq!(
            serde_json::to_value(&close).unwrap(),
            json!({"kind": "setState", "target": "issue", "number": 17, "operation": "close"})
        );
        assert_eq!(round_trip(&close), close);

        let ready = GithubAction::Ready { number: 341 };
        assert_eq!(
            serde_json::to_value(&ready).unwrap(),
            json!({"kind": "ready", "number": 341})
        );
        assert_eq!(round_trip(&ready), ready);
    }

    #[test]
    fn a_pull_request_commit_keeps_its_abbreviated_oid_on_the_wire() {
        let commit = PullRequestCommit {
            oid: "8f2a1c9d4e5b6a7c8d9e0f1a2b3c4d5e6f708192".into(),
            abbreviated_oid: "8f2a1c9".into(),
            message_headline: "feat(github): show commits".into(),
            message_body: "The pane never listed them.".into(),
            committed_at: "2026-09-09T10:00:00Z".into(),
            authors: vec![GithubActor { login: "atharva".into(), avatar_url: None }],
        };
        assert_eq!(
            serde_json::to_value(&commit).unwrap()["abbreviatedOid"],
            json!("8f2a1c9")
        );
        assert_eq!(round_trip(&commit), commit);
    }
}
