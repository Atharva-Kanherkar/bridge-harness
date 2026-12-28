//! Deterministic, read-only access to GitHub data through the user's `gh` CLI.
//!
//! The surface deliberately owns no credentials. `gh auth status` is the
//! availability boundary, repository identity comes from the workspace's Git
//! configuration, and every later GitHub operation is launched as an argv
//! array rather than through a shell.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use thiserror::Error;
use zeroize::Zeroizing;

pub(crate) mod budget;
use budget::{graphql_errors, latest_checks, GraphqlBudget, GraphqlErrors, ReportedCheck};

pub const AUTH_REMEDIATION: &str = "gh auth login";
pub const DEFAULT_CACHE_TTL: Duration = Duration::from_secs(15);
const GRAPHQL_PR_BATCH_SIZE: usize = 25;
const AUTH_TOKEN_TTL: Duration = Duration::from_secs(300);
const AUTH_TOKEN_NEGATIVE_TTL: Duration = Duration::from_secs(30);
const AUTH_TOKEN_TIMEOUT: Duration = Duration::from_secs(10);
const GRAPHQL_TIMEOUT: Duration = Duration::from_secs(20);

/// Hard ceiling on any single `gh` invocation. A hung `gh` (credential
/// prompt, stuck network read) otherwise blocks a daemon connection forever —
/// the desktop shell round-robins unrelated invokes onto that connection and
/// the whole app appears to hang.
pub const GH_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

/// How many of the newest pull requests get the expensive computed fields.
/// GitHub prices `statusCheckRollup`/`mergeable`/`reviewDecision` per PR. Even
/// successful queries become visibly slow on check-heavy repositories: 25 PRs
/// took six seconds in the reported case, while five kept the read interactive.
/// The cheap list still returns 100 PRs, and opening one loads its full detail.
const PR_ENRICH_LIMIT: &str = "5";
const PR_ENRICH_TIMEOUT: Duration = Duration::from_secs(3);

/// CI completion notifications previously covered the newest 25 pull requests.
/// Keep that wider query off the interactive pane path so reducing UI latency
/// cannot silently reduce the poller's coverage.
const PR_POLL_LIMIT: &str = "25";

/// Cheap identity fields only — reliable at `--limit 100` on any repository.
const PR_LIST_BASE_FIELDS: &str = "number,title,state,isDraft,author,headRefName,url";
const PR_LIST_FIELDS: &str = "number,title,state,isDraft,author,headRefName,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,url";
const PR_DETAIL_FIELDS: &str = "number,title,body,state,isDraft,author,headRefName,baseRefName,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,url,comments,labels,commits,additions,deletions,changedFiles";
const PR_CHECK_FIELDS: &str = "name,state,bucket,link,workflow,startedAt";
const PR_BRIEF_FIELDS: &str = "number,title,state,isDraft,headRefName,headRefOid,url,mergeable";
const PR_HEAD_FIELDS: &str = "headRefOid";
/// What auto-review reads of each open pull request.
const PR_OPEN_HEAD_FIELDS: &str = "number,headRefOid,isDraft,author";
/// Most open pull requests auto-review reads per listing (`gh` pages through
/// them). A listing this long may have left some out.
pub const OPEN_HEADS_LIMIT: usize = 1000;
const PR_RESTORE_FIELDS: &str = "headRefName,headRefOid,isCrossRepository";
const ISSUE_LIST_FIELDS: &str = "number,title,state,author,labels,createdAt,updatedAt,url";
const ISSUE_DETAIL_FIELDS: &str = "number,title,body,state,author,labels,comments,createdAt,updatedAt,url";
/// What a trail keeps of an issue: the detail, how and when it closed, and
/// the pull requests GitHub says closed it.
const ISSUE_READ_FIELDS: &str =
    "number,title,body,state,stateReason,author,labels,comments,createdAt,updatedAt,closedAt,url,closedByPullRequestsReferences";
/// Asked on its own, never added to `PR_BRIEF_FIELDS`: `gh` refuses an unknown
/// `--json` field, and an older `gh` must not lose every PR card over a trail.
const PR_CLOSING_FIELDS: &str = "closingIssuesReferences";
const REPOSITORY_FIELDS: &str = "nameWithOwner,description,visibility,defaultBranchRef,primaryLanguage,url,issues,pullRequests";
const RESOLVE_THREAD_MUTATION: &str = "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id,isResolved}}}";
const UNRESOLVE_THREAD_MUTATION: &str = "mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{id,isResolved}}}";
/// The largest image or video the pane will pull through the backend.
const MEDIA_BYTE_LIMIT: usize = 48 * 1024 * 1024;
const MEDIA_TIMEOUT: Duration = Duration::from_secs(45);
const REVIEW_THREADS_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id,isResolved,isOutdated,viewerCanResolve,viewerCanUnresolve,viewerCanReply,path,line,originalLine,comments(first:100){nodes{id,databaseId,author{login,avatarUrl},body,diffHunk,createdAt,url,replyTo{id}}}}}}}}";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum GithubAvailability {
    Available,
    NotInstalled,
    NotAuthenticated { remediation: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepository {
    pub host: String,
    pub owner: String,
    pub name: String,
}

impl GithubRepository {
    /// Repository selector accepted by `gh --repo`.
    pub fn selector(&self) -> String {
        if self.host.eq_ignore_ascii_case("github.com") {
            format!("{}/{}", self.owner, self.name)
        } else {
            format!("{}/{}/{}", self.host, self.owner, self.name)
        }
    }

    /// `host/owner/name` whatever the host, so `gh` never resolves the
    /// repository against `GH_HOST`.
    pub fn qualified_selector(&self) -> String {
        format!("{}/{}/{}", self.host, self.owner, self.name)
    }
}

/// The repository a remote URL names when its host is GitHub itself
/// (`github.com`, or `ssh.github.com` for SSH over port 443), with the host
/// written `github.com`. Any other host, look-alikes included, is `None`.
/// Bridge has no configured list of GitHub Enterprise hosts, so none is
/// accepted here.
pub(crate) fn github_dot_com_repository(url: &str) -> Option<GithubRepository> {
    let repository = parse_remote_url(url)?;
    let host = repository.host.to_ascii_lowercase();
    (host == "github.com" || host == "ssh.github.com").then(|| GithubRepository { host: "github.com".into(), ..repository })
}

/// A branch name as one URL path segment: everything but unreserved
/// characters is percent-encoded, `/` included.
fn path_segment(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (byte as char).to_string(),
            other => format!("%{other:02X}"),
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PullRequestState {
    Open,
    Closed,
    Merged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewDecision {
    None,
    Approved,
    ChangesRequested,
    ReviewRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mergeability {
    Mergeable,
    Conflicting,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CheckStatus {
    Queued,
    InProgress,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CheckConclusion {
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubActor {
    pub login: String,
    /// The account's avatar, when the read that produced it asked for one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubLabel {
    pub name: String,
    pub color: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubComment {
    pub id: String,
    pub author: Option<GithubActor>,
    pub body: String,
    pub created_at: String,
    pub url: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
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

/// An open pull request as auto-review sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenPullRequestHead {
    pub number: u64,
    pub head_sha: String,
    pub is_draft: bool,
    /// The author's login; absent for a deleted account.
    pub author: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCommit {
    pub oid: String,
    pub abbreviated_oid: String,
    pub message_headline: String,
    pub message_body: String,
    pub committed_at: String,
    pub authors: Vec<GithubActor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

/// A pull request's head and base, read fresh. See [`GithubSurface::pr_head`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestHead {
    pub repository: GithubRepository,
    pub head_sha: String,
    pub base_sha: Option<String>,
    pub head_ref: String,
    pub base_ref: String,
    pub is_draft: bool,
    pub author: Option<String>,
    /// Open, rather than closed or merged.
    pub is_open: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestFile {
    pub path: String,
    pub previous_path: Option<String>,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
    pub patch: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IssueState {
    Open,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueDetail {
    pub summary: IssueSummary,
    pub body: String,
    pub comments: Vec<GithubComment>,
}

/// One issue as [`GithubSurface::read_issue`] returns it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IssueRead {
    pub detail: IssueDetail,
    /// `COMPLETED`, `NOT_PLANNED`, `REOPENED`; `None` while it never closed.
    pub state_reason: Option<String>,
    pub closed_at: Option<String>,
    /// URLs of the pull requests that closed (or will close) it.
    pub closed_by: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryOverview {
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestCheck {
    pub name: String,
    pub status: CheckStatus,
    pub conclusion: Option<CheckConclusion>,
    pub log_url: String,
    pub workflow: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewThread {
    pub id: String,
    pub is_resolved: bool,
    pub is_outdated: bool,
    pub path: String,
    pub line: Option<u64>,
    pub original_line: Option<u64>,
    /// The diff hunk the thread was opened on, as GitHub reports it for the
    /// thread's first comment.
    #[serde(default)]
    pub diff_hunk: Option<String>,
    /// What the signed-in account may do to this thread. Absent on an old
    /// cached read means "not allowed", so the pane never offers a button
    /// GitHub would refuse.
    #[serde(default)]
    pub viewer_can_resolve: bool,
    #[serde(default)]
    pub viewer_can_unresolve: bool,
    #[serde(default)]
    pub viewer_can_reply: bool,
    pub comments: Vec<ReviewComment>,
}

/// Which side of a diff a new review comment sits on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DiffSide {
    Left,
    Right,
}

impl DiffSide {
    /// GitHub's REST spelling.
    fn api_value(self) -> &'static str {
        match self {
            DiffSide::Left => "LEFT",
            DiffSide::Right => "RIGHT",
        }
    }
}

/// One image or video fetched for the pane, already checked to be media.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubMedia {
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

/// The merge strategies a repository permits, plus the one Bridge preselects.
///
/// GitHub's REST API exposes which strategies are *allowed* but not a per-repo
/// *default* merge method, so [`MergeConfig::default_strategy`] is Bridge's
/// choice: squash when allowed, else merge, else rebase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeStrategies {
    pub merge: bool,
    pub squash: bool,
    pub rebase: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeConfig {
    pub strategies: MergeStrategies,
    pub default_strategy: MergeStrategy,
    /// The viewer administers the repository, so `gh pr merge --admin` may
    /// bypass its branch rules. "May": protection that also binds admins
    /// still refuses, and that refusal surfaces verbatim.
    pub viewer_can_bypass: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MergeStrategy {
    Merge,
    Squash,
    Rebase,
}

impl MergeStrategy {
    /// The `gh pr merge` flag that selects this strategy.
    fn flag(self) -> &'static str {
        match self {
            MergeStrategy::Merge => "--merge",
            MergeStrategy::Squash => "--squash",
            MergeStrategy::Rebase => "--rebase",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewEvent {
    Approve,
    RequestChanges,
    Comment,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GithubTarget {
    PullRequest,
    Issue,
}

impl GithubTarget {
    /// The `gh` noun for this target — `gh pr …` or `gh issue …`.
    fn noun(self) -> &'static str {
        match self {
            GithubTarget::PullRequest => "pr",
            GithubTarget::Issue => "issue",
        }
    }

    /// How a confirmation statement names this target.
    pub fn label(self) -> &'static str {
        match self {
            GithubTarget::PullRequest => "PR",
            GithubTarget::Issue => "issue",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LabelOperation {
    Add,
    Remove,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StateOperation {
    Close,
    Reopen,
}

impl StateOperation {
    /// The `gh pr`/`gh issue` subcommand that performs this transition.
    fn subcommand(self) -> &'static str {
        match self {
            StateOperation::Close => "close",
            StateOperation::Reopen => "reopen",
        }
    }
}

/// One mutating GitHub action. The tag mirrors the protocol payload so the api
/// layer can convert a wire action into this by a JSON round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum GithubAction {
    Merge {
        number: u64,
        strategy: MergeStrategy,
        // Optional squash/merge commit text; `gh`'s defaults when absent.
        subject: Option<String>,
        body: Option<String>,
        #[serde(rename = "deleteBranch")]
        delete_branch: Option<bool>,
        /// Merge with administrator rights, bypassing branch rules (`--admin`).
        #[serde(default)]
        admin: Option<bool>,
    },
    Review {
        number: u64,
        event: ReviewEvent,
        body: String,
    },
    Reply {
        number: u64,
        // Keep the wire name camelCase; `rename_all` skips struct-variant fields.
        #[serde(rename = "commentId")]
        comment_id: u64,
        body: String,
    },
    Rerun {
        number: u64,
    },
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
    Ready {
        number: u64,
    },
    RestoreBranch {
        number: u64,
        branch: String,
    },
    /// Resolve or reopen one review conversation.
    ResolveThread {
        number: u64,
        #[serde(rename = "threadId")]
        thread_id: String,
        resolved: bool,
    },
    /// Open a new review conversation on one line of the pull request's diff.
    ReviewComment {
        number: u64,
        path: String,
        line: u64,
        side: DiffSide,
        body: String,
    },
}

impl GithubAction {
    /// The pull request this action targets.
    pub fn number(&self) -> u64 {
        match self {
            GithubAction::Merge { number, .. }
            | GithubAction::Review { number, .. }
            | GithubAction::Reply { number, .. }
            | GithubAction::Rerun { number }
            | GithubAction::Label { number, .. }
            | GithubAction::Comment { number, .. }
            | GithubAction::SetState { number, .. }
            | GithubAction::Ready { number }
            | GithubAction::RestoreBranch { number, .. }
            | GithubAction::ResolveThread { number, .. }
            | GithubAction::ReviewComment { number, .. } => *number,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Resource {
    PullRequests,
    PollingPullRequests,
    PullRequest(u64),
    PullRequestFiles(u64),
    PullRequestBrief(u64),
    Checks(u64),
    ReviewThreads(u64),
    Issues,
    Issue(u64),
    RepositoryOverview,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    repository: String,
    resource: Resource,
}

#[derive(Debug, Clone)]
enum CachedResource {
    PullRequests(Vec<PullRequestSummary>),
    PullRequest(PullRequestDetail),
    PullRequestFiles(Vec<PullRequestFile>),
    PullRequestBrief(Box<PullRequestBrief>),
    Checks(Vec<PullRequestCheck>),
    ReviewThreads(Vec<ReviewThread>),
    Issues(Vec<IssueSummary>),
    Issue(IssueDetail),
    RepositoryOverview(RepositoryOverview),
}

/// The cheap identity-plus-state read behind the in-chat PR card. Unlike the
/// list reads, `pr view` answers for open, closed, and merged pull requests,
/// which is what lets a card survive its PR leaving the open list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestBrief {
    pub number: u64,
    pub title: String,
    pub state: PullRequestState,
    pub is_draft: bool,
    pub head_branch: String,
    pub head_sha: String,
    pub url: String,
    /// GitHub computes this lazily: `unknown` right after a push is normal and
    /// never reads as a conflict.
    #[serde(default = "unknown_mergeability")]
    pub mergeability: Mergeability,
    pub repository: GithubRepository,
}

fn unknown_mergeability() -> Mergeability {
    Mergeability::Unknown
}

const OPEN_HEAD_FIELDS: &str = "number,title,url,isDraft,headRefName,headRefOid,baseRefName,isCrossRepository";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawOpenPullRequest {
    number: u64,
    #[serde(default)]
    title: String,
    url: String,
    #[serde(default)]
    is_draft: bool,
    head_ref_name: String,
    #[serde(default)]
    head_ref_oid: String,
    #[serde(default)]
    base_ref_name: String,
    #[serde(default)]
    is_cross_repository: bool,
}

/// An open pull request found for a head branch of the repository itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchPullRequest {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub is_draft: bool,
    pub head_branch: String,
    /// GitHub's head commit; empty when it did not say.
    pub head_sha: String,
    pub base: String,
}

/// A pull request's head commit and base as GitHub reports them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestReadBack {
    #[serde(rename = "headRefOid")]
    pub head_sha: String,
    #[serde(rename = "baseRefName")]
    pub base: String,
}

/// What [`GithubSurface::create_pull_request`] opens.
#[derive(Debug, Clone, Copy)]
pub struct PullRequestCreate<'a> {
    pub head: &'a str,
    pub base: &'a str,
    pub title: &'a str,
    pub body: &'a str,
    pub draft: bool,
}

/// Why `gh pr create` did not open a pull request. The text is `gh`'s own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PullRequestCreateFailure {
    /// It ran out of time and was stopped; whether GitHub opened one is unknown.
    TimedOut,
    NoCommits(String),
    AlreadyExists(String),
    Refused(String),
}

#[derive(Debug, Clone)]
struct CacheEntry {
    stored_at: Instant,
    resource: CachedResource,
}

/// What [`GithubSurface::connect_repository`] did, beyond succeeding.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedRepository {
    pub repository: GithubRepository,
    pub initialized: bool,
    pub replaced_remote: bool,
}

#[derive(Debug, Error)]
pub enum GithubSurfaceError {
    #[error("GitHub CLI is unavailable: {status:?}")]
    Unavailable { status: GithubAvailability },
    #[error("GitHub command {operation} failed: {stderr}")]
    CommandFailed {
        operation: &'static str,
        stderr: String,
    },
    #[error("GitHub returned a malformed {resource} response: {detail}")]
    MalformedResponse {
        resource: &'static str,
        detail: String,
    },
    #[error("could not resolve a GitHub repository for {workspace}: {detail}")]
    RepositoryResolution { workspace: String, detail: String },
    /// GitHub throttled the call; try again after `retry_after`.
    #[error("GitHub rate limit during {operation}: {message}")]
    RateLimited {
        operation: &'static str,
        message: String,
        retry_after: Duration,
    },
    #[error("I/O while invoking GitHub tooling: {0}")]
    Io(#[from] std::io::Error),
}

impl GithubSurfaceError {
    /// What a person reads about this failure. The Display form names the
    /// `gh` operation and quotes its stderr, which is what a log wants and
    /// not what a dashboard should show.
    pub fn user_message(&self) -> String {
        const SIGN_IN: &str = "GitHub needs you to sign in again. Run gh auth login in a terminal, then try again.";
        match self {
            GithubSurfaceError::Unavailable { status: GithubAvailability::NotAuthenticated { .. } } => SIGN_IN.into(),
            GithubSurfaceError::Unavailable { .. } => {
                "The GitHub CLI (gh) isn't installed. Install it, sign in with gh auth login, then try again.".into()
            }
            GithubSurfaceError::CommandFailed { stderr, .. } => {
                let lower = stderr.to_lowercase();
                let says = |needles: &[&str]| needles.iter().any(|needle| lower.contains(needle));
                if says(&["http 401", "bad credentials", "gh auth login", "not logged", "authentication"]) {
                    SIGN_IN.into()
                } else if says(&["http 403", "resource not accessible", "must have", "permission"]) {
                    "GitHub says your account can't do that on this repository.".into()
                } else if says(&["http 404", "could not resolve to", "not found"]) {
                    "GitHub couldn't find that pull request or repository.".into()
                } else if says(&["http 422"]) {
                    "GitHub refused the request.".into()
                } else {
                    "GitHub couldn't complete the request. Try again in a few minutes.".into()
                }
            }
            GithubSurfaceError::MalformedResponse { .. } => "GitHub sent a response Bridge couldn't read. Try again.".into(),
            GithubSurfaceError::RepositoryResolution { .. } => {
                "Bridge couldn't tell which GitHub repository this folder belongs to.".into()
            }
            GithubSurfaceError::RateLimited { .. } => "GitHub is rate limiting requests. Try again in a few minutes.".into(),
            GithubSurfaceError::Io(_) => "Bridge couldn't run the GitHub CLI (gh).".into(),
        }
    }
}

/// A discovered `gh` installation and its current authentication state.
///
/// The status is retained so normal reads do not rerun `gh auth status` on
/// every panel refresh. Call [`GithubSurface::refresh_availability`] when the
/// user completes `gh auth login` or asks to probe again.
pub struct GithubSurface {
    binary: Option<PathBuf>,
    availability: Mutex<GithubAvailability>,
    cache_ttl: Duration,
    cache: Mutex<HashMap<CacheKey, CacheEntry>>,
    /// Repository resolution per workspace path, bounded by the same TTL as
    /// the read caches. Resolution spawns several `git` subprocesses and
    /// sometimes `gh repo set-default --view`; every surface read resolves,
    /// so an uncached resolution made each pane open pay that several times.
    resolutions: Mutex<ResolutionCache>,
    /// Cached `gh auth token` answers per host, used for batched GraphQL reads
    /// over a pooled HTTPS connection. Cleared on `refresh_availability` or 401.
    tokens: Mutex<HashMap<String, CachedAuthToken>>,
    http: OnceLock<Option<reqwest::blocking::Client>>,
    /// Hosts whose GraphQL budget is spent, and until when. See [`budget`].
    graphql_paused: Mutex<HashMap<String, Instant>>,
    command_timeout: Duration,
    #[cfg(test)]
    graphql_endpoint_override: Option<String>,
}

struct CachedAuthToken {
    stored_at: Instant,
    token: Option<Zeroizing<String>>,
}

struct Resolution {
    stored_at: Instant,
    repository: GithubRepository,
}

#[derive(Default)]
struct ResolutionCache {
    generation: u64,
    entries: HashMap<PathBuf, Resolution>,
}

impl std::fmt::Debug for GithubSurface {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GithubSurface")
            .field("binary", &self.binary)
            .field("availability", &self.availability())
            .field("cache_ttl", &self.cache_ttl)
            .finish()
    }
}

impl Default for GithubSurface {
    fn default() -> Self {
        Self::discover()
    }
}

impl GithubSurface {
    pub fn discover() -> Self {
        Self::from_binary(crate::binary::resolve("gh"), DEFAULT_CACHE_TTL)
    }

    pub fn discover_with_ttl(cache_ttl: Duration) -> Self {
        Self::from_binary(crate::binary::resolve("gh"), cache_ttl)
    }

    #[cfg(test)]
    pub(crate) fn unavailable_for_tests() -> Self {
        Self::from_binary(None, DEFAULT_CACHE_TTL)
    }

    fn from_binary(binary: Option<PathBuf>, cache_ttl: Duration) -> Self {
        let availability = probe_availability(binary.as_deref());
        Self {
            binary,
            availability: Mutex::new(availability),
            cache_ttl,
            cache: Mutex::new(HashMap::new()),
            resolutions: Mutex::new(ResolutionCache::default()),
            tokens: Mutex::new(HashMap::new()),
            http: OnceLock::new(),
            graphql_paused: Mutex::new(HashMap::new()),
            command_timeout: GH_COMMAND_TIMEOUT,
            #[cfg(test)]
            graphql_endpoint_override: None,
        }
    }

    pub fn availability(&self) -> GithubAvailability {
        self.availability
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn refresh_availability(&self) -> GithubAvailability {
        let refreshed = probe_availability(self.binary.as_deref());
        *self
            .availability
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = refreshed.clone();
        self.tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        refreshed
    }

    pub fn invalidate_repository(&self, workspace: &Path) {
        // Drop the resolution first: the re-resolve below must read the
        // workspace's remotes as they are now, not serve the cached answer.
        if let Ok(repository) = self.resolve_repository_fresh(workspace) {
            let selector = repository.selector();
            self.cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .retain(|key, _| key.repository != selector);
        }
    }

    /// Point a workspace at `remote_url` so the GitHub surface can resolve it.
    ///
    /// Two setups reach here, and both are ordinary rather than exceptional: a
    /// folder that was never a git repository, and a repository with no GitHub
    /// remote. The caller validates the URL before this runs — nothing here
    /// interpolates user text into a git flag position.
    ///
    /// The workspace must be the repository root itself, not merely inside
    /// one: a folder nested in someone else's checkout gets its own
    /// repository rather than repointing that checkout's `origin`.
    ///
    /// Returns the resolved repository, so a caller can only report success
    /// once the surface genuinely sees the repository it asked for.
    pub fn connect_repository(
        &self,
        workspace: &Path,
        remote_url: &str,
    ) -> Result<ConnectedRepository, GithubSurfaceError> {
        let initialized = !is_git_root(workspace);
        if initialized {
            let output = run_git(workspace, ["init", "-b", "main"])?;
            if !output.status.success() {
                return Err(GithubSurfaceError::RepositoryResolution {
                    workspace: workspace.display().to_string(),
                    detail: stderr_or_status(&output),
                });
            }
        }

        let replaced_remote = git_stdout(workspace, ["remote", "get-url", "origin"]).is_some();
        let args: [&str; 5] = if replaced_remote {
            ["remote", "set-url", "origin", "--", remote_url]
        } else {
            ["remote", "add", "origin", "--", remote_url]
        };
        let output = run_git(workspace, args)?;
        if !output.status.success() {
            return Err(GithubSurfaceError::RepositoryResolution {
                workspace: workspace.display().to_string(),
                detail: stderr_or_status(&output),
            });
        }

        // A stale negative is the failure mode this guards: the pane would keep
        // reporting "not connected" against a workspace that now resolves.
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        let generation = self.invalidate_resolutions(None);
        let repository = self.resolve_and_store_repository(workspace, generation)?;
        Ok(ConnectedRepository {
            repository,
            initialized,
            replaced_remote,
        })
    }

    fn require_binary(&self) -> Result<&Path, GithubSurfaceError> {
        let status = self.availability();
        if status != GithubAvailability::Available {
            return Err(GithubSurfaceError::Unavailable { status });
        }
        self.binary
            .as_deref()
            .ok_or(GithubSurfaceError::Unavailable {
                status: GithubAvailability::NotInstalled,
            })
    }

    /// Resolve the repository from the workspace itself; callers cannot supply
    /// an arbitrary `owner/repo` string.
    ///
    /// Successful resolutions are cached per workspace for the cache TTL: the
    /// resolution itself spawns `git` subprocesses and sometimes
    /// `gh repo set-default --view`, and every surface read resolves first.
    /// [`Self::invalidate_repository`] and [`Self::connect_repository`] drop
    /// the cached resolution so a refresh or a reconnect is genuinely fresh.
    pub fn resolve_repository(
        &self,
        workspace: &Path,
    ) -> Result<GithubRepository, GithubSurfaceError> {
        let (resolution, generation) = self.resolution_snapshot(workspace);
        if let Some(resolution) = resolution {
            return Ok(resolution);
        }
        self.resolve_and_store_repository(workspace, generation)
    }

    /// Writes must use the workspace's current Git configuration. Advancing
    /// the generation also prevents an older read from restoring stale identity.
    fn resolve_repository_fresh(
        &self,
        workspace: &Path,
    ) -> Result<GithubRepository, GithubSurfaceError> {
        let generation = self.invalidate_resolutions(Some(workspace));
        self.resolve_and_store_repository(workspace, generation)
    }

    fn resolve_and_store_repository(
        &self,
        workspace: &Path,
        generation: u64,
    ) -> Result<GithubRepository, GithubSurfaceError> {
        let repository = self.resolve_repository_uncached(workspace)?;
        self.store_resolution(workspace, repository.clone(), generation);
        Ok(repository)
    }

    fn resolution_snapshot(&self, workspace: &Path) -> (Option<GithubRepository>, u64) {
        let mut resolutions = self
            .resolutions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = resolutions.entries.get(workspace) {
            if entry.stored_at.elapsed() < self.cache_ttl {
                return (Some(entry.repository.clone()), resolutions.generation);
            }
            resolutions.entries.remove(workspace);
        }
        (None, resolutions.generation)
    }

    fn invalidate_resolutions(&self, workspace: Option<&Path>) -> u64 {
        let mut resolutions = self.resolutions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        resolutions.generation = resolutions.generation.wrapping_add(1);
        if let Some(workspace) = workspace {
            resolutions.entries.remove(workspace);
        } else {
            resolutions.entries.clear();
        }
        resolutions.generation
    }

    fn store_resolution(&self, workspace: &Path, repository: GithubRepository, generation: u64) {
        let mut resolutions = self.resolutions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if resolutions.generation == generation {
            resolutions.entries.insert(
                workspace.to_path_buf(),
                Resolution {
                    stored_at: Instant::now(),
                    repository,
                },
            );
        }
    }

    fn resolve_repository_uncached(
        &self,
        workspace: &Path,
    ) -> Result<GithubRepository, GithubSurfaceError> {
        ensure_git_repository(workspace)?;

        for remote in branch_remote_candidates(workspace) {
            if let Some(repository) = repository_for_remote(workspace, &remote) {
                return Ok(repository);
            }
        }

        if let Some(repository) = self.default_repository(workspace) {
            return Ok(repository);
        }

        if let Some(repository) = repository_for_remote(workspace, "origin") {
            return Ok(repository);
        }

        Err(GithubSurfaceError::RepositoryResolution {
            workspace: workspace.display().to_string(),
            detail: "no GitHub push/upstream remote, gh default, or origin remote was available"
                .into(),
        })
    }

    fn default_repository(&self, workspace: &Path) -> Option<GithubRepository> {
        let binary = self.require_binary().ok()?;
        let mut command = Command::new(binary);
        command
            .current_dir(workspace)
            .args(["repo", "set-default", "--view"]);
        let output = run_with_timeout(command, self.command_timeout).ok().flatten()?;
        if !output.status.success() {
            return None;
        }
        parse_repository_selector(String::from_utf8_lossy(&output.stdout).trim())
    }

    pub fn list_prs(
        &self,
        workspace: &Path,
    ) -> Result<Vec<PullRequestSummary>, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::PullRequests,
        };
        if let Some(CachedResource::PullRequests(pull_requests)) = self.cached(&key) {
            return Ok(pull_requests);
        }
        let bytes = self.run_gh(
            workspace,
            "pr list",
            &pr_list_args(&repository, PR_LIST_BASE_FIELDS, "100"),
            false,
        )?;
        let raw: Vec<RawPullRequestSummary> = parse_json("pull-request list", &bytes)?;
        let mut pull_requests = raw
            .into_iter()
            .map(PullRequestSummary::try_from)
            .collect::<Result<Vec<_>, _>>()?;
        self.enrich_prs(workspace, &repository, &mut pull_requests);
        self.store(key, CachedResource::PullRequests(pull_requests.clone()));
        Ok(pull_requests)
    }

    /// Load the wider rich slice used to arm background CI notifications.
    /// This stays separate from [`Self::list_prs`] so the interactive GitHub
    /// pane never waits for the notification poller's larger GraphQL query.
    pub fn list_prs_for_polling(
        &self,
        workspace: &Path,
    ) -> Result<Vec<PullRequestSummary>, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::PollingPullRequests,
        };
        if let Some(CachedResource::PullRequests(pull_requests)) = self.cached(&key) {
            return Ok(pull_requests);
        }
        let bytes = self.run_gh(
            workspace,
            "pr list",
            &pr_list_args(&repository, PR_LIST_FIELDS, PR_POLL_LIMIT),
            false,
        )?;
        let pull_requests = parse_json::<Vec<RawPullRequestSummary>>(
            "pull-request polling list",
            &bytes,
        )?
        .into_iter()
        .map(PullRequestSummary::try_from)
        .collect::<Result<Vec<_>, _>>()?;
        self.store(key, CachedResource::PullRequests(pull_requests.clone()));
        Ok(pull_requests)
    }

    /// Overlay the expensive computed fields (review decision, mergeability,
    /// merge-state, check rollup) onto the newest [`PR_ENRICH_LIMIT`] pull
    /// requests. GitHub prices these per PR in its GraphQL budget and answers
    /// 502/504 once enough pull requests carry checks, so the rich read is
    /// bounded and its failure degrades the list instead of erroring it.
    fn enrich_prs(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        pull_requests: &mut [PullRequestSummary],
    ) {
        if pull_requests.is_empty() {
            return;
        }
        let Ok(bytes) = self.run_gh_with_timeout(
            workspace,
            "pr list",
            &pr_list_args(repository, PR_LIST_FIELDS, PR_ENRICH_LIMIT),
            false,
            self.command_timeout.min(PR_ENRICH_TIMEOUT),
        ) else {
            return;
        };
        let Ok(raw) = parse_json::<Vec<RawPullRequestSummary>>("pull-request list", &bytes) else {
            return;
        };
        let mut rich = HashMap::new();
        for entry in raw {
            if let Ok(summary) = PullRequestSummary::try_from(entry) {
                rich.insert(summary.number, summary);
            }
        }
        for pull_request in pull_requests {
            if let Some(summary) = rich.remove(&pull_request.number) {
                *pull_request = summary;
            }
        }
    }

    pub fn pr_detail(
        &self,
        workspace: &Path,
        number: u64,
    ) -> Result<PullRequestDetail, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        self.pr_detail_in(workspace, &repository, number)
    }

    /// [`Self::pr_detail`] of a named repository rather than the one the
    /// workspace resolves to now. A review job reads the PR it was started for
    /// even after the checkout switches to a fork.
    pub fn pr_detail_in(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        number: u64,
    ) -> Result<PullRequestDetail, GithubSurfaceError> {
        self.require_binary()?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::PullRequest(number),
        };
        if let Some(CachedResource::PullRequest(pull_request)) = self.cached(&key) {
            return Ok(pull_request);
        }
        let bytes = self.run_gh(
            workspace,
            "pr view",
            &[
                "pr".into(),
                "view".into(),
                number.to_string(),
                "--repo".into(),
                repository.selector(),
                "--json".into(),
                PR_DETAIL_FIELDS.into(),
            ],
            false,
        )?;
        let pull_request = PullRequestDetail::try_from(parse_json::<RawPullRequestDetail>(
            "pull-request detail",
            &bytes,
        )?)?;
        self.store(key, CachedResource::PullRequest(pull_request.clone()));
        Ok(pull_request)
    }

    /// Where a pull request's head and base point right now. Never cached: a
    /// review job is keyed by the head it reviews, so a stale head would
    /// review the wrong commit.
    /// Each open pull request's head, draft state and author: what
    /// auto-review compares between polls. Never cached, so a push shows up
    /// on the next read.
    pub fn list_open_heads(&self, workspace: &Path) -> Result<Vec<OpenPullRequestHead>, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let bytes = self.run_gh(workspace, "pr list", &pr_list_args(&repository, PR_OPEN_HEAD_FIELDS, &OPEN_HEADS_LIMIT.to_string()), false)?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            number: u64,
            head_ref_oid: String,
            #[serde(default)]
            is_draft: bool,
            #[serde(default)]
            author: Option<RawActor>,
        }
        let raw: Vec<Raw> = parse_json("open pull-request heads", &bytes)?;
        Ok(raw
            .into_iter()
            .filter(|pull_request| !pull_request.head_ref_oid.trim().is_empty())
            .map(|pull_request| OpenPullRequestHead {
                number: pull_request.number,
                head_sha: pull_request.head_ref_oid,
                is_draft: pull_request.is_draft,
                author: pull_request.author.map(|author| author.login),
            })
            .collect())
    }

    /// The login of the account `gh` is signed in as, on the workspace's host.
    pub fn viewer_login(&self, workspace: &Path) -> Result<String, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let mut args: Vec<String> = vec!["api".into()];
        if !repository.host.eq_ignore_ascii_case("github.com") {
            args.push("--hostname".into());
            args.push(repository.host.clone());
        }
        args.push("user".into());
        let bytes = self.run_gh(workspace, "viewer", &args, false)?;
        #[derive(Deserialize)]
        struct Raw {
            login: String,
        }
        let raw: Raw = parse_json("signed-in account", &bytes)?;
        if raw.login.trim().is_empty() {
            return Err(malformed("signed-in account", "login is empty"));
        }
        Ok(raw.login)
    }

    pub fn pr_head(&self, workspace: &Path, number: u64) -> Result<PullRequestHead, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let bytes = self.run_gh(
            workspace,
            "pr view",
            &[
                "pr".into(),
                "view".into(),
                number.to_string(),
                "--repo".into(),
                repository.selector(),
                "--json".into(),
                "number,headRefOid,baseRefOid,headRefName,baseRefName,isDraft,author,state".into(),
            ],
            false,
        )?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            head_ref_oid: String,
            #[serde(default)]
            base_ref_oid: Option<String>,
            #[serde(default)]
            head_ref_name: String,
            #[serde(default)]
            base_ref_name: String,
            #[serde(default)]
            is_draft: bool,
            #[serde(default)]
            author: Option<RawActorLogin>,
            #[serde(default)]
            state: Option<String>,
        }
        #[derive(Deserialize)]
        struct RawActorLogin {
            login: String,
        }
        let raw = parse_json::<Raw>("pull-request head", &bytes)?;
        if raw.head_ref_oid.trim().is_empty() {
            return Err(malformed("pull-request head", "headRefOid is empty"));
        }
        Ok(PullRequestHead {
            repository,
            head_sha: raw.head_ref_oid,
            base_sha: raw.base_ref_oid.filter(|sha| !sha.trim().is_empty()),
            head_ref: raw.head_ref_name,
            base_ref: raw.base_ref_name,
            is_draft: raw.is_draft,
            author: raw.author.map(|author| author.login),
            // Only an explicit CLOSED or MERGED closes it: an older read
            // without the field stays open, as before.
            is_open: !raw.state.is_some_and(|state| matches!(state.to_ascii_uppercase().as_str(), "CLOSED" | "MERGED")),
        })
    }

    pub fn pr_files(
        &self,
        workspace: &Path,
        number: u64,
    ) -> Result<Vec<PullRequestFile>, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::PullRequestFiles(number),
        };
        if let Some(CachedResource::PullRequestFiles(files)) = self.cached(&key) {
            return Ok(files);
        }
        let mut args = vec!["api".into()];
        if !repository.host.eq_ignore_ascii_case("github.com") {
            args.push("--hostname".into());
            args.push(repository.host.clone());
        }
        args.extend([
            "--paginate".into(),
            "--slurp".into(),
            format!(
                "repos/{}/{}/pulls/{number}/files?per_page=100",
                repository.owner, repository.name
            ),
        ]);
        let bytes = self.run_gh(workspace, "pull-request files", &args, false)?;
        let pages: Vec<Vec<RawPullRequestFile>> = parse_json("pull-request files", &bytes)?;
        let files = pages
            .into_iter()
            .flatten()
            .map(PullRequestFile::from)
            .collect::<Vec<_>>();
        self.store(key, CachedResource::PullRequestFiles(files.clone()));
        Ok(files)
    }

    pub fn list_issues(&self, workspace: &Path) -> Result<Vec<IssueSummary>, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::Issues,
        };
        if let Some(CachedResource::Issues(issues)) = self.cached(&key) {
            return Ok(issues);
        }
        let bytes = self.run_gh(
            workspace,
            "issue list",
            &[
                "issue".into(),
                "list".into(),
                "--repo".into(),
                repository.selector(),
                "--state".into(),
                "open".into(),
                "--limit".into(),
                "100".into(),
                "--json".into(),
                ISSUE_LIST_FIELDS.into(),
            ],
            false,
        )?;
        let issues = parse_json::<Vec<RawIssueSummary>>("issue list", &bytes)?
            .into_iter()
            .map(IssueSummary::try_from)
            .collect::<Result<Vec<_>, _>>()?;
        self.store(key, CachedResource::Issues(issues.clone()));
        Ok(issues)
    }

    pub fn issue_detail(
        &self,
        workspace: &Path,
        number: u64,
    ) -> Result<IssueDetail, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::Issue(number),
        };
        if let Some(CachedResource::Issue(issue)) = self.cached(&key) {
            return Ok(issue);
        }
        let bytes = self.run_gh(
            workspace,
            "issue view",
            &[
                "issue".into(),
                "view".into(),
                number.to_string(),
                "--repo".into(),
                repository.selector(),
                "--json".into(),
                ISSUE_DETAIL_FIELDS.into(),
            ],
            false,
        )?;
        let issue = IssueDetail::try_from(parse_json::<RawIssueDetail>("issue detail", &bytes)?)?;
        self.store(key, CachedResource::Issue(issue.clone()));
        Ok(issue)
    }

    /// One issue by repository, from any directory: a trail's issue need not
    /// belong to an open project. Not cached; callers decide when to re-read.
    pub fn read_issue(&self, cwd: &Path, repository: &GithubRepository, number: u64) -> Result<IssueRead, GithubSurfaceError> {
        self.require_binary()?;
        let bytes = self.run_gh(
            cwd,
            "issue read",
            &[
                "issue".into(),
                "view".into(),
                number.to_string(),
                "--repo".into(),
                repository.selector(),
                "--json".into(),
                ISSUE_READ_FIELDS.into(),
            ],
            false,
        )?;
        parse_issue_read(&bytes)
    }

    /// The issues a pull request closes when it merges, as URLs.
    pub fn pr_closing_issues(&self, cwd: &Path, repository: &GithubRepository, number: u64) -> Result<Vec<String>, GithubSurfaceError> {
        self.require_binary()?;
        let bytes = self.run_gh(
            cwd,
            "pr closing issues",
            &[
                "pr".into(),
                "view".into(),
                number.to_string(),
                "--repo".into(),
                repository.selector(),
                "--json".into(),
                PR_CLOSING_FIELDS.into(),
            ],
            false,
        )?;
        Ok(urls(parse_json::<RawClosingReferences>("pr closing issues", &bytes)?.closing_issues_references))
    }

    pub fn repository_overview(
        &self,
        workspace: &Path,
    ) -> Result<RepositoryOverview, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::RepositoryOverview,
        };
        if let Some(CachedResource::RepositoryOverview(overview)) = self.cached(&key) {
            return Ok(overview);
        }
        let bytes = self.run_gh(
            workspace,
            "repository overview",
            &[
                "repo".into(),
                "view".into(),
                repository.selector(),
                "--json".into(),
                REPOSITORY_FIELDS.into(),
            ],
            false,
        )?;
        let raw: RawRepositoryOverview = parse_json("repository overview", &bytes)?;
        let labels_bytes = self.run_gh(
            workspace,
            "label list",
            &[
                "label".into(),
                "list".into(),
                "--repo".into(),
                repository.selector(),
                "--limit".into(),
                "100".into(),
                "--json".into(),
                "name,color,description".into(),
            ],
            false,
        )?;
        let labels = parse_json::<Vec<RawLabel>>("label list", &labels_bytes)?
            .into_iter()
            .map(GithubLabel::from)
            .collect();
        let overview = RepositoryOverview::from_raw(raw, labels);
        self.store(key, CachedResource::RepositoryOverview(overview.clone()));
        Ok(overview)
    }

    /// The light per-PR read for attached-chat cards: identity, state, and
    /// head. `gh pr view` covers open, closed, and merged pull requests, so a
    /// card never depends on the open-only list.
    pub fn pr_brief(
        &self,
        workspace: &Path,
        number: u64,
    ) -> Result<PullRequestBrief, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        self.pr_brief_in(workspace, &repository, number)
    }

    fn pr_brief_in(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        number: u64,
    ) -> Result<PullRequestBrief, GithubSurfaceError> {
        if let Some(CachedResource::PullRequestBrief(brief)) =
            self.cached_pull_request(repository, Resource::PullRequestBrief(number))
        {
            return Ok(*brief);
        }
        let brief = self.graphql_or_rest(
            repository,
            || self.pr_brief_over_gh(workspace, repository, number),
            || self.pr_brief_over_rest(workspace, repository, number),
        )?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::PullRequestBrief(number),
        };
        self.store(key, CachedResource::PullRequestBrief(Box::new(brief.clone())));
        Ok(brief)
    }

    fn pr_brief_over_gh(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        number: u64,
    ) -> Result<PullRequestBrief, GithubSurfaceError> {
        let bytes = self.run_gh(
            workspace,
            "pr brief",
            &[
                "pr".into(),
                "view".into(),
                number.to_string(),
                "--repo".into(),
                repository.selector(),
                "--json".into(),
                PR_BRIEF_FIELDS.into(),
            ],
            false,
        )?;
        let raw: RawPullRequestBrief = parse_json("pull-request brief", &bytes)?;
        if raw.number == 0 {
            return Err(malformed("pull-request brief", "number was missing"));
        }
        Ok(PullRequestBrief {
            number: raw.number,
            title: raw.title,
            state: parse_pull_request_state(&raw.state)?,
            is_draft: raw.is_draft,
            head_branch: raw.head_ref_name,
            head_sha: raw.head_ref_oid,
            url: raw.url,
            // A value this build does not know is not a conflict either.
            mergeability: raw.mergeable.as_deref().and_then(|value| parse_mergeability(value).ok()).unwrap_or(Mergeability::Unknown),
            repository: repository.clone(),
        })
    }

    pub fn invalidate_brief(&self, workspace: &Path, number: u64) {
        if let Ok(repository) = self.resolve_repository(workspace) {
            self.cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&CacheKey {
                repository: repository.selector(), resource: Resource::PullRequestBrief(number),
            });
        }
    }

    pub fn pr_checks(
        &self,
        workspace: &Path,
        number: u64,
    ) -> Result<Vec<PullRequestCheck>, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        if let Some(CachedResource::Checks(checks)) =
            self.cached_pull_request(&repository, Resource::Checks(number))
        {
            return Ok(checks);
        }
        let checks = self.graphql_or_rest(
            &repository,
            || self.pr_checks_over_gh(workspace, &repository, number),
            || self.pr_checks_over_rest(workspace, &repository, number),
        )?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::Checks(number),
        };
        self.store(key, CachedResource::Checks(checks.clone()));
        Ok(checks)
    }

    fn pr_checks_over_gh(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        number: u64,
    ) -> Result<Vec<PullRequestCheck>, GithubSurfaceError> {
        // `gh pr checks` intentionally exits nonzero when checks are pending or
        // failing. A nonempty JSON document is still a successful read, and a
        // branch with no checks at all is an empty result, not an error.
        let bytes = match self.run_gh(
            workspace,
            "pr checks",
            &[
                "pr".into(),
                "checks".into(),
                number.to_string(),
                "--repo".into(),
                repository.selector(),
                "--json".into(),
                PR_CHECK_FIELDS.into(),
            ],
            true,
        ) {
            Ok(bytes) => bytes,
            Err(GithubSurfaceError::CommandFailed { stderr, .. })
                if stderr.starts_with("no checks reported") =>
            {
                return Ok(Vec::new());
            }
            Err(error) => return Err(error),
        };
        let raw: Vec<RawPullRequestCheck> = parse_json("pull-request checks", &bytes)?;
        // `gh` already dropped superseded runs; the index keeps it from
        // happening twice, for a check it kept because its event differs.
        let reported = raw
            .into_iter()
            .enumerate()
            .map(|(index, mut raw)| {
                let started_at = raw.started_at.take().unwrap_or_default();
                Ok(ReportedCheck { check: raw.try_into()?, started_at, event: index.to_string(), is_status: false })
            })
            .collect::<Result<Vec<_>, GithubSurfaceError>>()?;
        Ok(latest_checks(reported))
    }

    pub fn invalidate_checks(&self, workspace: &Path, number: u64) {
        if let Ok(repository) = self.resolve_repository(workspace) {
            self.cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&CacheKey {
                repository: repository.selector(), resource: Resource::Checks(number),
            });
        }
    }

    /// Fetch briefs and check details for a set of pull requests in one
    /// repository, serving fresh cache hits first and batching uncached
    /// numbers into GraphQL requests over a pooled HTTP client. Any number
    /// omitted from the returned map (missing token, HTTP/GraphQL error, or
    /// truncated check pagination) can be read via `pr_brief` and `pr_checks`.
    pub fn pr_briefs_and_checks(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        numbers: &[u64],
    ) -> Result<HashMap<u64, (PullRequestBrief, Vec<PullRequestCheck>)>, GithubSurfaceError> {
        self.require_binary()?;
        if numbers.is_empty() {
            return Ok(HashMap::new());
        }
        let unique: Vec<u64> = numbers.iter().copied().collect::<BTreeSet<_>>().into_iter().collect();
        let selector = repository.selector();
        let mut results = HashMap::with_capacity(unique.len());
        let mut missing = Vec::new();
        for number in unique {
            let brief = self.cached_pull_request(repository, Resource::PullRequestBrief(number));
            let checks = self.cached_pull_request(repository, Resource::Checks(number));
            if let (
                Some(CachedResource::PullRequestBrief(brief)),
                Some(CachedResource::Checks(checks)),
            ) = (brief, checks)
            {
                results.insert(number, (*brief, checks));
            } else {
                missing.push(number);
            }
        }
        if missing.is_empty() {
            return Ok(results);
        }
        for chunk in missing.chunks(GRAPHQL_PR_BATCH_SIZE) {
            let Some(batch) = self.fetch_pr_batch_graphql(workspace, repository, chunk) else {
                break;
            };
            for (number, (brief, checks)) in batch {
                self.store(
                    CacheKey {
                        repository: selector.clone(),
                        resource: Resource::PullRequestBrief(number),
                    },
                    CachedResource::PullRequestBrief(Box::new(brief.clone())),
                );
                self.store(
                    CacheKey {
                        repository: selector.clone(),
                        resource: Resource::Checks(number),
                    },
                    CachedResource::Checks(checks.clone()),
                );
                results.insert(number, (brief, checks));
            }
        }
        Ok(results)
    }

    fn http_client(&self) -> Option<&reqwest::blocking::Client> {
        self.http
            .get_or_init(|| {
                reqwest::blocking::Client::builder()
                    .timeout(self.command_timeout.min(GRAPHQL_TIMEOUT))
                    // The API answers directly; the token follows no redirect.
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .ok()
            })
            .as_ref()
    }

    /// Where GraphQL is served, the way `gh` works it out. `None` in a test
    /// that names no endpoint, so no test reaches GitHub.
    fn graphql_endpoint(&self, host: &str) -> Option<String> {
        #[cfg(test)]
        {
            let _ = host;
            self.graphql_endpoint_override.clone()
        }
        #[cfg(not(test))]
        Some(graphql_url(host))
    }

    fn auth_token(&self, workspace: &Path, host: &str) -> Option<(Zeroizing<String>, bool)> {
        let key = host.to_ascii_lowercase();
        {
            let mut tokens = self
                .tokens
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(entry) = tokens.get(&key) {
                let ttl = if entry.token.is_some() {
                    AUTH_TOKEN_TTL
                } else {
                    AUTH_TOKEN_NEGATIVE_TTL
                };
                if entry.stored_at.elapsed() < ttl {
                    return entry.token.clone().map(|token| (token, true));
                }
                tokens.remove(&key);
            }
        }
        let fetched = self.fetch_auth_token(workspace, host);
        self.tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                key,
                CachedAuthToken {
                    stored_at: Instant::now(),
                    token: fetched.clone(),
                },
            );
        fetched.map(|token| (token, false))
    }

    fn fetch_auth_token(&self, workspace: &Path, host: &str) -> Option<Zeroizing<String>> {
        let binary = self.require_binary().ok()?;
        let mut command = Command::new(binary);
        command
            .current_dir(workspace)
            .env("GH_PROMPT_DISABLED", "1")
            .env_remove("GH_HOST")
            .env_remove("GH_REPO")
            .args(["auth", "token", "--hostname", host]);
        let output = run_with_timeout(command, AUTH_TOKEN_TIMEOUT).ok()??;
        if !output.status.success() {
            return None;
        }
        let token = String::from_utf8(output.stdout).ok()?;
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return None;
        }
        Some(Zeroizing::new(trimmed.to_owned()))
    }

    fn invalidate_auth_token(&self, host: &str) {
        self.tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&host.to_ascii_lowercase());
    }

    fn fetch_pr_batch_graphql(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        numbers: &[u64],
    ) -> Option<HashMap<u64, (PullRequestBrief, Vec<PullRequestCheck>)>> {
        if self.graphql_limited(&repository.host) {
            return None;
        }
        let client = self.http_client()?;
        let endpoint = self.graphql_endpoint(&repository.host)?;
        let payload = serde_json::json!({
            "query": build_pr_batch_query(numbers),
            "variables": {
                "owner": repository.owner,
                "name": repository.name,
            }
        });
        let (token, from_cache) = self.auth_token(workspace, &repository.host)?;
        let response = post_graphql(client, &endpoint, &token, &payload)?;
        let response = if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            self.invalidate_auth_token(&repository.host);
            if !from_cache {
                return None;
            }
            let (fresh_token, _) = self.auth_token(workspace, &repository.host)?;
            post_graphql(client, &endpoint, &fresh_token, &payload)?
        } else {
            response
        };
        let budget = GraphqlBudget::of(response.headers());
        let status = response.status();
        let now = u64::try_from(chrono::Utc::now().timestamp()).unwrap_or_default();
        if !status.is_success() {
            let refused = matches!(status.as_u16(), 403 | 429);
            if refused && (budget.explains_refusal() || response.text().is_ok_and(|text| text.to_ascii_lowercase().contains("rate limit"))) {
                self.pause_graphql(&repository.host, budget.pause(now));
            }
            return None;
        }
        let body: serde_json::Value = response.json().ok()?;
        // GitHub answers a spent budget with 200 and an error.
        let incomplete = match graphql_errors(&body) {
            GraphqlErrors::RateLimited => {
                self.pause_graphql(&repository.host, budget.pause(now));
                return None;
            }
            GraphqlErrors::Whole => return None,
            GraphqlErrors::Aliases(aliases) => aliases,
        };
        if budget.nearly_spent() {
            self.pause_graphql(&repository.host, budget.pause(now));
        }
        let repo_obj = body
            .get("data")
            .and_then(|data| data.get("repository"))
            .and_then(serde_json::Value::as_object)?;
        let mut parsed = HashMap::with_capacity(numbers.len());
        for &number in numbers {
            let alias = format!("pr_{number}");
            if incomplete.contains(&alias) {
                continue;
            }
            let Some(node) = repo_obj.get(&alias) else {
                continue;
            };
            if let Some(entry) = parse_graphql_pr_brief_and_checks(node, number, repository) {
                parsed.insert(number, entry);
            }
        }
        Some(parsed)
    }

    pub fn pr_review_threads(
        &self,
        workspace: &Path,
        number: u64,
    ) -> Result<Vec<ReviewThread>, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        self.pr_review_threads_in(workspace, &repository, number)
    }

    /// Every review on a pull request: id, URL and body. Never cached: a
    /// post retry reads it to find a review that already went through.
    pub fn pr_reviews(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        number: u64,
    ) -> Result<Vec<crate::reviews::post::FoundReview>, GithubSurfaceError> {
        let endpoint = format!("repos/{}/{}/pulls/{number}/reviews", repository.owner, repository.name);
        Ok(self
            .review_api_pages::<RawPostedReview>(workspace, repository, "list reviews", &endpoint)?
            .into_iter()
            .map(RawPostedReview::found)
            .collect())
    }

    /// Post one pull-request review. Only a
    /// [`crate::reviews::post::ReviewPayload`] can be posted, and its event is
    /// always `COMMENT`: approving or requesting changes cannot be expressed
    /// here. The payload goes through a private temporary file.
    pub fn create_pr_review(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        number: u64,
        payload: &crate::reviews::post::ReviewPayload,
    ) -> Result<crate::reviews::post::FoundReview, GithubSurfaceError> {
        use std::io::Write;
        self.require_binary()?;
        let mut file = tempfile::Builder::new()
            .prefix("bridge-review-")
            .suffix(".json")
            .tempfile()?;
        serde_json::to_writer(&mut file, payload).map_err(std::io::Error::other)?;
        file.flush()?;
        let endpoint = format!("repos/{}/{}/pulls/{number}/reviews", repository.owner, repository.name);
        let posted = self.review_api(workspace, repository, "post review", "POST", &endpoint, Some(file.path()));
        // Whatever happened, the pull request's threads may have changed.
        self.invalidate_action_resources(repository, number);
        Ok(parse_json::<RawPostedReview>("posted review", &posted?)?.found())
    }

    /// The inline comments of one review, with the lines they sit on. The
    /// review's own comments endpoint leaves out `line` and `side`, so this
    /// reads the pull request's comments and keeps that review's.
    pub fn pr_review_comments(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        number: u64,
        review_id: &str,
    ) -> Result<Vec<crate::reviews::post::ReturnedComment>, GithubSurfaceError> {
        let endpoint = format!("repos/{}/{}/pulls/{number}/comments", repository.owner, repository.name);
        Ok(self
            .review_api_pages::<RawPostedReviewComment>(workspace, repository, "list review comments", &endpoint)?
            .into_iter()
            .filter(|comment| comment.pull_request_review_id.is_some_and(|id| id.to_string() == review_id))
            .map(|comment| crate::reviews::post::ReturnedComment {
                id: comment.id.to_string(),
                path: comment.path,
                line: comment.original_line.or(comment.line),
                side: comment
                    .side
                    .as_deref()
                    .and_then(bridge_protocol::messages::ReviewSide::parse),
                body: comment.body,
            })
            .collect())
    }

    /// One `gh api --include` call for posting reviews: the body of a 2xx
    /// answer. A rate limit comes back as [`GithubSurfaceError::RateLimited`]
    /// with the wait GitHub asked for, any other HTTP error as
    /// `CommandFailed` naming its status.
    fn review_api(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        operation: &'static str,
        method: &str,
        endpoint: &str,
        input: Option<&Path>,
    ) -> Result<Vec<u8>, GithubSurfaceError> {
        self.require_binary()?;
        let mut args = vec![
            "api".to_owned(),
            "--hostname".to_owned(),
            repository.host.clone(),
            "--method".to_owned(),
            method.to_owned(),
            endpoint.to_owned(),
            "--include".to_owned(),
        ];
        if let Some(input) = input {
            args.push("--input".to_owned());
            args.push(input.to_string_lossy().into_owned());
        }
        // `--include` prints the status and headers even for an error, so a
        // failed call still says why; only a call with no answer at all (no
        // network, a timeout) fails as a command.
        let output = self.run_gh(workspace, operation, &args, true)?;
        http_body(operation, &output, unix_now())
    }

    /// Every page of a list, 100 at a time. Pages are read one by one rather
    /// than with `--paginate`, so each page's headers are seen.
    fn review_api_pages<T: serde::de::DeserializeOwned>(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        operation: &'static str,
        endpoint: &str,
    ) -> Result<Vec<T>, GithubSurfaceError> {
        const PER_PAGE: usize = 100;
        const MAX_PAGES: usize = 50;
        let mut items = Vec::new();
        for page in 1..=MAX_PAGES {
            let body = self.review_api(
                workspace,
                repository,
                operation,
                "GET",
                &format!("{endpoint}?per_page={PER_PAGE}&page={page}"),
                None,
            )?;
            let batch: Vec<T> = parse_json(operation, &body)?;
            let full = batch.len() == PER_PAGE;
            items.extend(batch);
            if !full {
                break;
            }
        }
        Ok(items)
    }

    /// [`Self::pr_review_threads`] of a named repository. See
    /// [`Self::pr_detail_in`].
    pub fn pr_review_threads_in(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        number: u64,
    ) -> Result<Vec<ReviewThread>, GithubSurfaceError> {
        self.require_binary()?;
        let key = CacheKey {
            repository: repository.selector(),
            resource: Resource::ReviewThreads(number),
        };
        if let Some(CachedResource::ReviewThreads(threads)) = self.cached(&key) {
            return Ok(threads);
        }
        let bytes = self.run_gh(
            workspace,
            "review threads",
            &[
                "api".into(),
                "graphql".into(),
                "--hostname".into(),
                repository.host.clone(),
                "-f".into(),
                format!("query={REVIEW_THREADS_QUERY}"),
                "-f".into(),
                format!("owner={}", repository.owner),
                "-f".into(),
                format!("name={}", repository.name),
                "-F".into(),
                format!("number={number}"),
            ],
            false,
        )?;
        let envelope: RawReviewThreadsEnvelope = parse_json("review threads", &bytes)?;
        let pull_request = envelope
            .data
            .repository
            .pull_request
            .ok_or_else(|| malformed("review threads", "pull request was null"))?;
        let threads = pull_request
            .review_threads
            .nodes
            .into_iter()
            .map(ReviewThread::try_from)
            .collect::<Result<Vec<_>, _>>()?;
        self.store(key, CachedResource::ReviewThreads(threads.clone()));
        Ok(threads)
    }

    /// Fetch one image or video a GitHub body refers to.
    ///
    /// The webview loads public media itself; this is the path for what it
    /// cannot: an attachment on a private repository, or a video GitHub serves
    /// as `application/octet-stream`. See [`media_access`] for which hosts are
    /// reachable and which ever see the token.
    pub fn media(&self, workspace: &Path, url: &str) -> Result<GithubMedia, GithubSurfaceError> {
        let refused = |detail: &str| GithubSurfaceError::CommandFailed {
            operation: "load media",
            stderr: detail.to_string(),
        };
        let binary = self.require_binary()?.to_path_buf();
        let repository = self.resolve_repository(workspace)?;
        let parsed = reqwest::Url::parse(url).map_err(|_| refused("That is not a media address."))?;
        let Some(send_token) = media_access(&parsed, &repository.host) else {
            return Err(refused("Only media hosted by GitHub is loaded here."));
        };
        let token = if send_token {
            let mut command = Command::new(&binary);
            command.current_dir(workspace).args(["auth", "token", "--hostname", &repository.host]);
            run_with_timeout(command, self.command_timeout)?
                .filter(|output| output.status.success())
                .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
                .filter(|token| !token.is_empty())
        } else {
            None
        };
        let repository_host = repository.host.clone();
        let client = reqwest::blocking::Client::builder()
            .timeout(MEDIA_TIMEOUT)
            // Every hop is held to the same host rule as the first address.
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() > 5 || media_access(attempt.url(), &repository_host).is_none() {
                    attempt.stop()
                } else {
                    attempt.follow()
                }
            }))
            .build()
            .map_err(|error| refused(&error.to_string()))?;
        let mut request = client.get(parsed).header("User-Agent", "bridge-github-pane");
        if let Some(token) = token {
            request = request.header("Authorization", format!("token {token}"));
        }
        let mut response = request.send().map_err(|error| refused(&format!("GitHub did not answer: {error}")))?;
        if !response.status().is_success() {
            return Err(refused(&format!("GitHub answered {} for that file.", response.status().as_u16())));
        }
        if response.content_length().is_some_and(|length| length > MEDIA_BYTE_LIMIT as u64) {
            return Err(refused("That file is too large to show here."));
        }
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut std::io::Read::take(&mut response, MEDIA_BYTE_LIMIT as u64 + 1), &mut bytes)
            .map_err(|error| refused(&error.to_string()))?;
        if bytes.len() > MEDIA_BYTE_LIMIT {
            return Err(refused("That file is too large to show here."));
        }
        let mime_type = sniff_media_type(&bytes).ok_or_else(|| refused("That file is not an image or a video."))?;
        Ok(GithubMedia { mime_type: mime_type.into(), bytes })
    }

    /// The merge strategies the repository permits. A separate `gh api` read so
    /// the merge confirmation can offer only the allowed choices; the reader
    /// never widens what `gh pr merge` will actually accept.
    pub fn merge_config(&self, workspace: &Path) -> Result<MergeConfig, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository(workspace)?;
        let mut args: Vec<String> = vec!["api".into()];
        if !repository.host.eq_ignore_ascii_case("github.com") {
            args.push("--hostname".into());
            args.push(repository.host.clone());
        }
        args.push(format!("repos/{}/{}", repository.owner, repository.name));
        let bytes = self.run_gh(workspace, "repo settings", &args, false)?;
        let raw: RawRepositorySettings = parse_json("repository settings", &bytes)?;
        let strategies = MergeStrategies {
            merge: raw.allow_merge_commit,
            squash: raw.allow_squash_merge,
            rebase: raw.allow_rebase_merge,
        };
        // GitHub does not report a default merge method; squash is the
        // community-common default, so prefer it when the repo allows it.
        let default_strategy = if strategies.squash {
            MergeStrategy::Squash
        } else if strategies.merge {
            MergeStrategy::Merge
        } else if strategies.rebase {
            MergeStrategy::Rebase
        } else {
            return Err(malformed("repository settings", "no merge strategies are enabled"));
        };
        Ok(MergeConfig {
            strategies,
            default_strategy,
            viewer_can_bypass: raw.permissions.is_some_and(|permissions| permissions.admin),
        })
    }

    pub fn comment_on_pull_request(
        &self,
        workspace: &Path,
        number: u64,
        body: &str,
    ) -> Result<String, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository_fresh(workspace)?;
        let selector = repository.selector();
        self.run_gh(
            workspace,
            "pr comment",
            &[
                "pr".into(),
                "comment".into(),
                number.to_string(),
                "--repo".into(),
                selector,
                "--body".into(),
                body.into(),
            ],
            false,
        )?;
        self.invalidate_action_resources(&repository, number);
        Ok(format!("Commented on PR #{number}."))
    }

    /// Execute one mutating action through `gh`. Every invocation is an argv
    /// array; a `gh` refusal (branch protection, required reviews, conflicts)
    /// propagates verbatim and is never retried.
    pub fn act(&self, workspace: &Path, action: &GithubAction) -> Result<String, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository_fresh(workspace)?;
        self.act_in(workspace, repository, action)
    }

    /// The repository a write would target right now, resolved fresh from the
    /// workspace's Git configuration. `github_policy` binds an approval to it.
    pub fn approval_repository(&self, workspace: &Path) -> Result<GithubRepository, GithubSurfaceError> {
        self.resolve_repository_fresh(workspace)
    }

    /// The open pull requests whose head is `branch` in `repository` itself,
    /// oldest first, whatever their base. A pull request from a fork with the
    /// same branch name is not one of them.
    pub fn open_pull_requests_for_head(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        branch: &str,
    ) -> Result<Vec<BranchPullRequest>, GithubSurfaceError> {
        let bytes = self.run_gh_pinned(
            workspace,
            "pr list by head",
            &[
                "pr".into(),
                "list".into(),
                "--repo".into(),
                repository.qualified_selector(),
                format!("--head={branch}"),
                "--state".into(),
                "open".into(),
                "--json".into(),
                OPEN_HEAD_FIELDS.into(),
                "--limit".into(),
                "20".into(),
            ],
            false,
        )?;
        let found: Vec<RawOpenPullRequest> = parse_json("open pull requests", &bytes)?;
        let mut own: Vec<BranchPullRequest> = found
            .into_iter()
            .filter(|pull| !pull.is_cross_repository && pull.head_ref_name == branch)
            .map(|pull| BranchPullRequest {
                number: pull.number,
                title: pull.title,
                url: pull.url,
                is_draft: pull.is_draft,
                head_branch: pull.head_ref_name,
                head_sha: pull.head_ref_oid,
                base: pull.base_ref_name,
            })
            .collect();
        own.sort_by_key(|pull| pull.number);
        Ok(own)
    }

    /// GitHub's head commit and base for pull request `number` in
    /// `repository`, read with `gh pr view`.
    pub fn pull_request_read_back(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        number: u64,
    ) -> Result<PullRequestReadBack, GithubSurfaceError> {
        let bytes = self.run_gh_pinned(
            workspace,
            "pr view",
            &[
                "pr".into(),
                "view".into(),
                number.to_string(),
                "--repo".into(),
                repository.qualified_selector(),
                "--json".into(),
                "headRefOid,baseRefName".into(),
            ],
            false,
        )?;
        parse_json("pull request head", &bytes)
    }

    /// The commit `branch` is at in `repository` on GitHub, read with
    /// `gh api`, or `None` when GitHub has no such branch. GitHub answers this,
    /// not the checkout's Git configuration.
    pub fn branch_head(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        branch: &str,
    ) -> Result<Option<String>, GithubSurfaceError> {
        #[derive(Deserialize)]
        struct Commit {
            sha: String,
        }
        #[derive(Deserialize)]
        struct Branch {
            commit: Commit,
        }
        let args = [
            "api".into(),
            "--hostname".into(),
            repository.host.clone(),
            format!("repos/{}/{}/branches/{}", path_segment(&repository.owner), path_segment(&repository.name), path_segment(branch)),
        ];
        match self.run_gh_pinned(workspace, "branch head", &args, false) {
            Ok(bytes) => {
                let sha = parse_json::<Branch>("branch head", &bytes)?.commit.sha;
                if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                    return Err(GithubSurfaceError::CommandFailed { operation: "branch head", stderr: format!("GitHub answered {sha:?}, which is not a commit id") });
                }
                Ok(Some(sha))
            }
            Err(GithubSurfaceError::CommandFailed { stderr, .. }) if stderr.contains("HTTP 404") => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// The default branch of `repository` as GitHub names it, read with
    /// `gh api repos/{owner}/{repo}`, or `None` when GitHub names none (an
    /// empty repository). The caller checks the name before using it.
    pub fn default_branch(&self, workspace: &Path, repository: &GithubRepository) -> Result<Option<String>, GithubSurfaceError> {
        #[derive(Deserialize)]
        struct Repository {
            #[serde(default)]
            default_branch: Option<String>,
        }
        let args = [
            "api".into(),
            "--hostname".into(),
            repository.host.clone(),
            format!("repos/{}/{}", path_segment(&repository.owner), path_segment(&repository.name)),
        ];
        let bytes = self.run_gh_pinned(workspace, "default branch", &args, false)?;
        Ok(parse_json::<Repository>("default branch", &bytes)?.default_branch.filter(|name| !name.is_empty()))
    }

    /// `gh pr create` for a head branch of `repository` itself. The title is one
    /// argument and the body goes on stdin; no shell is involved. Answers what
    /// `gh` printed on success.
    pub fn create_pull_request(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        request: &PullRequestCreate<'_>,
    ) -> Result<Result<String, PullRequestCreateFailure>, GithubSurfaceError> {
        let mut command = Command::new(self.require_binary()?);
        command
            .current_dir(workspace)
            .env("GH_PROMPT_DISABLED", "1")
            .env_remove("GH_HOST")
            .env_remove("GH_REPO")
            .args(["pr", "create", "--repo"])
            .arg(repository.qualified_selector())
            .arg(format!("--head={}", request.head))
            .arg(format!("--base={}", request.base))
            .arg(format!("--title={}", request.title))
            .args(["--body-file", "-"]);
        if request.draft {
            command.arg("--draft");
        }
        let Some(output) =
            run_with_timeout_and_input(command, Some(request.body.as_bytes().to_vec()), self.command_timeout)?
        else {
            return Ok(Err(PullRequestCreateFailure::TimedOut));
        };
        if output.status.success() {
            return Ok(Ok(String::from_utf8_lossy(&output.stdout).into_owned()));
        }
        let said = stderr_or_status(&output);
        let lower = said.to_ascii_lowercase();
        Ok(Err(if lower.contains("no commits between") {
            PullRequestCreateFailure::NoCommits(said)
        } else if lower.contains("already exists") {
            PullRequestCreateFailure::AlreadyExists(said)
        } else {
            PullRequestCreateFailure::Refused(said)
        }))
    }

    /// [`Self::act`] for an approved action: the workspace must still resolve
    /// to the repository the approval named, or nothing runs.
    pub fn act_approved(
        &self,
        workspace: &Path,
        action: &GithubAction,
        approved: &GithubRepository,
    ) -> Result<String, GithubSurfaceError> {
        self.require_binary()?;
        let repository = self.resolve_repository_fresh(workspace)?;
        if repository != *approved {
            return Err(GithubSurfaceError::CommandFailed {
                operation: "approved action",
                stderr: format!(
                    "the workspace now points at {} instead of {}; review the action again",
                    repository.selector(),
                    approved.selector()
                ),
            });
        }
        self.act_in(workspace, repository, action)
    }

    fn act_in(
        &self,
        workspace: &Path,
        repository: GithubRepository,
        action: &GithubAction,
    ) -> Result<String, GithubSurfaceError> {
        let selector = repository.selector();
        let result = match action {
            GithubAction::Merge {
                number,
                strategy,
                subject,
                body,
                delete_branch,
                admin,
            } => {
                // Optional commit text rides `--subject`/`--body`; the branch
                // cleanup rides `--delete-branch` (issue #1028 slice 5).
                let mut args = vec![
                    "pr".into(),
                    "merge".into(),
                    number.to_string(),
                    "--repo".into(),
                    selector.clone(),
                    strategy.flag().into(),
                ];
                if let Some(subject) = subject.as_deref().filter(|value| !value.is_empty()) {
                    args.push("--subject".into());
                    args.push(subject.into());
                }
                if let Some(body) = body.as_deref().filter(|value| !value.is_empty()) {
                    args.push("--body".into());
                    args.push(body.into());
                }
                if *delete_branch == Some(true) {
                    args.push("--delete-branch".into());
                }
                let admin = *admin == Some(true);
                if admin {
                    args.push("--admin".into());
                }
                self.run_gh(workspace, "pr merge", &args, false)?;
                if admin {
                    Ok(format!(
                        "Merge requested for PR #{number} ({}), bypassing branch rules.",
                        strategy_label(*strategy)
                    ))
                } else {
                    Ok(format!("Merge requested for PR #{number} ({}).", strategy_label(*strategy)))
                }
            }
            GithubAction::Review {
                number,
                event,
                body,
            } => {
                let mut args = vec![
                    "pr".into(),
                    "review".into(),
                    number.to_string(),
                    "--repo".into(),
                    selector.clone(),
                ];
                match event {
                    ReviewEvent::Approve => {
                        args.push("--approve".into());
                        if !body.is_empty() {
                            args.push("--body".into());
                            args.push(body.clone());
                        }
                    }
                    ReviewEvent::RequestChanges => {
                        args.push("--request-changes".into());
                        args.push("--body".into());
                        args.push(body.clone());
                    }
                    ReviewEvent::Comment => {
                        args.push("--comment".into());
                        args.push("--body".into());
                        args.push(body.clone());
                    }
                }
                self.run_gh(workspace, "pr review", &args, false)?;
                Ok(format!("Submitted {} on PR #{number}.", review_label(*event)))
            }
            GithubAction::Reply { number, .. } => {
                self.write_comment(workspace, &repository, action)?;
                Ok(format!("Replied on PR #{number}."))
            }
            GithubAction::Rerun { number } => self.rerun_failed(workspace, &selector, *number),
            GithubAction::Label {
                target,
                number,
                label,
                operation,
            } => {
                let noun = target.noun();
                let flag = match operation {
                    LabelOperation::Add => "--add-label",
                    LabelOperation::Remove => "--remove-label",
                };
                self.run_gh(
                    workspace,
                    "edit labels",
                    &[
                        noun.to_string(),
                        "edit".into(),
                        number.to_string(),
                        "--repo".into(),
                        selector.clone(),
                        flag.into(),
                        label.clone(),
                    ],
                    false,
                )?;
                Ok(format!(
                    "{} label {label:?} {} #{number}.",
                    match operation {
                        LabelOperation::Add => "Added",
                        LabelOperation::Remove => "Removed",
                    },
                    match operation {
                        LabelOperation::Add => "to",
                        LabelOperation::Remove => "from",
                    }
                ))
            }
            GithubAction::Comment { target, number, .. } => {
                self.write_comment(workspace, &repository, action)?;
                Ok(format!("Commented on {} #{number}.", target.label()))
            }
            GithubAction::SetState {
                target,
                number,
                operation,
            } => {
                self.run_gh(
                    workspace,
                    "set state",
                    &[
                        target.noun().to_string(),
                        operation.subcommand().into(),
                        number.to_string(),
                        "--repo".into(),
                        selector.clone(),
                    ],
                    false,
                )?;
                Ok(format!(
                    "{} {} #{number}.",
                    match operation {
                        StateOperation::Close => "Closed",
                        StateOperation::Reopen => "Reopened",
                    },
                    target.label()
                ))
            }
            GithubAction::Ready { number } => {
                self.run_gh(
                    workspace,
                    "pr ready",
                    &[
                        "pr".into(),
                        "ready".into(),
                        number.to_string(),
                        "--repo".into(),
                        selector.clone(),
                    ],
                    false,
                )?;
                Ok(format!("Marked PR #{number} ready for review."))
            }
            GithubAction::RestoreBranch { number, branch } => {
                // Recreate the head branch at its head SHA, the same call
                // GitHub's own "Restore branch" button makes. Only the PR's own
                // same-repository head branch may be recreated: the name comes
                // from the client, so it is checked against what GitHub reports.
                let head = self.pr_restorable_head(workspace, &selector, *number)?;
                if head.is_cross_repository {
                    return Err(GithubSurfaceError::CommandFailed {
                        operation: "restore branch",
                        stderr: format!("PR #{number} comes from a fork; its branch lives in the fork."),
                    });
                }
                if head.head_ref_name != *branch {
                    return Err(GithubSurfaceError::CommandFailed {
                        operation: "restore branch",
                        stderr: format!("{branch} is not the head branch of PR #{number}."),
                    });
                }
                let head_sha = head.head_ref_oid;
                self.run_gh(
                    workspace,
                    "restore branch",
                    &[
                        "api".into(),
                        "--hostname".into(),
                        repository.host.clone(),
                        "--method".into(),
                        "POST".into(),
                        format!("repos/{}/{}/git/refs", repository.owner, repository.name),
                        "-f".into(),
                        format!("ref=refs/heads/{branch}"),
                        "-f".into(),
                        format!("sha={head_sha}"),
                    ],
                    false,
                )?;
                Ok(format!("Restored branch {branch}."))
            }
            GithubAction::ResolveThread { number, thread_id, resolved } => {
                // The id is a GraphQL node id handed back by the thread read.
                // It travels as a variable, never spliced into the query, and
                // anything that is not an opaque id is refused before `gh` runs.
                if !valid_node_id(thread_id) {
                    return Err(GithubSurfaceError::CommandFailed {
                        operation: "resolve conversation",
                        stderr: "That conversation id is not one GitHub issued.".into(),
                    });
                }
                let mutation = if *resolved { RESOLVE_THREAD_MUTATION } else { UNRESOLVE_THREAD_MUTATION };
                self.run_gh(
                    workspace,
                    "resolve conversation",
                    &[
                        "api".into(),
                        "graphql".into(),
                        "--hostname".into(),
                        repository.host.clone(),
                        "-f".into(),
                        format!("query={mutation}"),
                        "-f".into(),
                        format!("id={thread_id}"),
                    ],
                    false,
                )?;
                Ok(format!(
                    "{} a conversation on PR #{number}.",
                    if *resolved { "Resolved" } else { "Reopened" }
                ))
            }
            GithubAction::ReviewComment { number, path, line, side, body } => {
                if path.trim().is_empty() || *line == 0 {
                    return Err(GithubSurfaceError::CommandFailed {
                        operation: "review comment",
                        stderr: "A review comment needs a file and a line.".into(),
                    });
                }
                // A line comment is anchored to a commit; use the head GitHub
                // reports right now so the comment lands on the current diff.
                let head_sha = self.pr_head_sha(workspace, &selector, *number)?;
                self.run_gh(
                    workspace,
                    "review comment",
                    &[
                        "api".into(),
                        "--hostname".into(),
                        repository.host.clone(),
                        "--method".into(),
                        "POST".into(),
                        format!("repos/{}/{}/pulls/{number}/comments", repository.owner, repository.name),
                        "-f".into(),
                        format!("body={body}"),
                        "-f".into(),
                        format!("commit_id={head_sha}"),
                        "-f".into(),
                        format!("path={path}"),
                        "-F".into(),
                        format!("line={line}"),
                        "-f".into(),
                        format!("side={}", side.api_value()),
                    ],
                    false,
                )?;
                Ok(format!("Commented on {path}:{line} in PR #{number}."))
            }
        };
        if result.is_ok() {
            self.invalidate_action_resources(&repository, action.number());
        }
        result
    }

    /// Re-run only the failed workflow runs on the pull request's head branch.
    fn rerun_failed(
        &self,
        workspace: &Path,
        selector: &str,
        number: u64,
    ) -> Result<String, GithubSurfaceError> {
        let head_sha = self.pr_head_sha(workspace, selector, number)?;
        let bytes = self.run_gh(
            workspace,
            "run list",
            &[
                "run".into(),
                "list".into(),
                "--repo".into(),
                selector.to_string(),
                "--commit".into(),
                head_sha,
                "--limit".into(),
                "20".into(),
                "--json".into(),
                "databaseId,status,conclusion".into(),
            ],
            false,
        )?;
        let runs: Vec<RawWorkflowRun> = parse_json("workflow runs", &bytes)?;
        let failed: Vec<u64> = runs
            .into_iter()
            .filter(|run| run.is_failed())
            .map(|run| run.database_id)
            .collect();
        if failed.is_empty() {
            return Ok("No failed runs to re-run.".into());
        }
        for id in &failed {
            self.run_gh(
                workspace,
                "run rerun",
                &[
                    "run".into(),
                    "rerun".into(),
                    id.to_string(),
                    "--repo".into(),
                    selector.to_string(),
                    "--failed".into(),
                ],
                false,
            )?;
            // A later rerun may still fail, but this one has already queued
            // work. Drop every stale PR view before returning that refusal.
            self.invalidate_action_resources_for_selector(selector, number);
        }
        // The re-run makes the checks queue again; drop the stale cached rollup
        // so the very next read (and the poller re-arm in the api layer) sees
        // the runs return to "running".
        self.invalidate_checks(workspace, number);
        let count = failed.len();
        Ok(format!(
            "Re-running {count} failed {} on PR #{number}.",
            if count == 1 { "run" } else { "runs" }
        ))
    }

    /// Resolve the current workspace host before Outgoing asks for approval.
    pub(crate) fn outgoing_host(&self, workspace: &Path) -> Result<String, GithubSurfaceError> {
        self.resolve_repository_fresh(workspace)
            .map(|repository| repository.host)
    }

    /// Outgoing names an explicit repository and pins its host in the approval.
    /// The same request builder handles comments from the GitHub pane.
    ///
    /// Callable only after Outgoing's own approval: `outgoing::send` holds the
    /// approved, digest-checked record and is the gate for this write.
    pub fn post_outgoing(
        &self,
        host: &str,
        repo: &str,
        action: &GithubAction,
    ) -> Result<(crate::outgoing::send::Receipt, Option<String>), GithubSurfaceError> {
        if !crate::outgoing::valid_repo(repo)
            || host.is_empty()
            || !host
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
        {
            return Err(malformed(
                "outgoing repository",
                "expected a host and owner/name",
            ));
        }
        let (owner, name) = repo.split_once('/').expect("validated repository");
        let repository = GithubRepository {
            host: host.into(),
            owner: owner.into(),
            name: name.into(),
        };
        let bytes = self.write_comment(&std::env::temp_dir(), &repository, action);
        // Even an ambiguous failure can invalidate cached comment lists.
        self.invalidate_action_resources_for_selector(&repository.selector(), action.number());
        let value: serde_json::Value = parse_json("created comment", &bytes?)?;
        let id = value
            .get("id")
            .and_then(serde_json::Value::as_u64)
            .filter(|id| *id > 0)
            .ok_or_else(|| {
                malformed(
                    "created comment",
                    "no comment id; check GitHub before retrying",
                )
            })?;
        // Exit 0 and a positive id prove the write. A renamed/transferred repo
        // can change html_url; missing/unsafe URLs must not enable a duplicate.
        let reply = matches!(action, GithubAction::Reply { .. });
        let (permalink, warning) = match value.get("html_url").and_then(serde_json::Value::as_str) {
            Some(url) if valid_comment_url(url, &repository, id, reply) => (url.to_owned(), None),
            _ => (
                format!("https://{host}/{repo}/{}/{}#{}{}", if reply { "pull" } else { "issues" }, action.number(), if reply { "discussion_r" } else { "issuecomment-" }, id),
                Some("Comment sent. GitHub did not return a usable permalink; this link uses the approved repository.".into()),
            ),
        };
        Ok((
            crate::outgoing::send::Receipt {
                remote_ref: id.to_string(),
                permalink,
            },
            warning,
        ))
    }

    fn write_comment(
        &self,
        workspace: &Path,
        repository: &GithubRepository,
        action: &GithubAction,
    ) -> Result<Vec<u8>, GithubSurfaceError> {
        let (endpoint, body) = match action {
            GithubAction::Comment { number, body, .. } => (
                format!(
                    "repos/{}/{}/issues/{number}/comments",
                    repository.owner, repository.name
                ),
                body,
            ),
            GithubAction::Reply {
                number,
                comment_id,
                body,
            } => (
                format!(
                    "repos/{}/{}/pulls/{number}/comments/{comment_id}/replies",
                    repository.owner, repository.name
                ),
                body,
            ),
            _ => {
                return Err(GithubSurfaceError::MalformedResponse {
                    resource: "outgoing action",
                    detail: "only comments and review replies are supported".into(),
                })
            }
        };
        let args = vec![
            "api".into(),
            "--hostname".into(),
            repository.host.clone(),
            "--method".into(),
            "POST".into(),
            endpoint,
            "-f".into(),
            format!("body={body}"),
        ];
        self.run_gh(workspace, "post comment", &args, false)
    }

    fn run_gh(
        &self,
        workspace: &Path,
        operation: &'static str,
        args: &[String],
        accept_nonzero_json: bool,
    ) -> Result<Vec<u8>, GithubSurfaceError> {
        self.run_gh_with_timeout(
            workspace,
            operation,
            args,
            accept_nonzero_json,
            self.command_timeout,
        )
    }

    fn run_gh_with_timeout(
        &self,
        workspace: &Path,
        operation: &'static str,
        args: &[String],
        accept_nonzero_json: bool,
        timeout: Duration,
    ) -> Result<Vec<u8>, GithubSurfaceError> {
        let mut command = Command::new(self.require_binary()?);
        command.current_dir(workspace).args(args);
        Self::finish_gh(command, operation, accept_nonzero_json, timeout)
    }

    /// [`Self::run_gh`] for a call that names its repository host-qualified:
    /// `GH_HOST` and `GH_REPO` are removed from the child's environment so
    /// nothing outside the arguments picks the repository.
    fn run_gh_pinned(
        &self,
        workspace: &Path,
        operation: &'static str,
        args: &[String],
        accept_nonzero_json: bool,
    ) -> Result<Vec<u8>, GithubSurfaceError> {
        let mut command = Command::new(self.require_binary()?);
        command
            .current_dir(workspace)
            .env("GH_PROMPT_DISABLED", "1")
            .env_remove("GH_HOST")
            .env_remove("GH_REPO")
            .args(args);
        Self::finish_gh(command, operation, accept_nonzero_json, self.command_timeout)
    }

    fn finish_gh(
        command: Command,
        operation: &'static str,
        accept_nonzero_json: bool,
        timeout: Duration,
    ) -> Result<Vec<u8>, GithubSurfaceError> {
        let Some(output) = run_with_timeout(command, timeout)? else {
            return Err(GithubSurfaceError::CommandFailed {
                operation,
                stderr: format!(
                    "timed out after {}s and was killed",
                    timeout.as_secs_f64()
                ),
            });
        };
        if output.status.success() || (accept_nonzero_json && !output.stdout.is_empty()) {
            return Ok(output.stdout);
        }
        Err(GithubSurfaceError::CommandFailed {
            operation,
            stderr: stderr_or_status(&output),
        })
    }

    fn cached(&self, key: &CacheKey) -> Option<CachedResource> {
        self.cached_within(key, self.cache_ttl)
    }

    fn cached_within(&self, key: &CacheKey, ttl: Duration) -> Option<CachedResource> {
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = cache.get(key)?;
        if entry.stored_at.elapsed() < ttl {
            return Some(entry.resource.clone());
        }
        cache.remove(key);
        None
    }

    fn store(&self, key: CacheKey, resource: CachedResource) {
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                key,
                CacheEntry {
                    stored_at: Instant::now(),
                    resource,
                },
            );
    }

    /// A completed write changes every cached view of its pull request. Clear
    /// them together so the UI's immediate refresh and a re-run's poller
    /// re-arm observe GitHub instead of a pre-write 15-second cache entry.
    fn invalidate_action_resources(&self, repository: &GithubRepository, number: u64) {
        self.invalidate_action_resources_for_selector(&repository.selector(), number);
    }

    fn invalidate_action_resources_for_selector(&self, selector: &str, number: u64) {
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for resource in [
            Resource::PullRequests,
            Resource::PollingPullRequests,
            Resource::PullRequest(number),
            Resource::PullRequestFiles(number),
            Resource::PullRequestBrief(number),
            Resource::Checks(number),
            Resource::ReviewThreads(number),
            Resource::Issues,
            Resource::Issue(number),
            Resource::RepositoryOverview,
        ] {
            cache.remove(&CacheKey {
                repository: selector.into(),
                resource,
            });
        }
    }

    fn pr_head_sha(
        &self,
        workspace: &Path,
        selector: &str,
        number: u64,
    ) -> Result<String, GithubSurfaceError> {
        let bytes = self.run_gh(
            workspace,
            "pr head SHA",
            &[
                "pr".into(),
                "view".into(),
                number.to_string(),
                "--repo".into(),
                selector.into(),
                "--json".into(),
                PR_HEAD_FIELDS.into(),
            ],
            false,
        )?;
        let head: RawPullRequestHead = parse_json("pull-request head", &bytes)?;
        if head.head_ref_oid.is_empty() {
            return Err(malformed("pull-request head", "headRefOid was empty"));
        }
        Ok(head.head_ref_oid)
    }

    fn pr_restorable_head(
        &self,
        workspace: &Path,
        selector: &str,
        number: u64,
    ) -> Result<RawRestorableHead, GithubSurfaceError> {
        let bytes = self.run_gh(
            workspace,
            "pr head branch",
            &[
                "pr".into(),
                "view".into(),
                number.to_string(),
                "--repo".into(),
                selector.into(),
                "--json".into(),
                PR_RESTORE_FIELDS.into(),
            ],
            false,
        )?;
        let head: RawRestorableHead = parse_json("pull-request head", &bytes)?;
        if head.head_ref_oid.is_empty() || head.head_ref_name.is_empty() {
            return Err(malformed("pull-request head", "headRefName or headRefOid was empty"));
        }
        Ok(head)
    }

    #[cfg(test)]
    pub(crate) fn discover_on_path(path: &Path) -> Self {
        let binary = which::which_in("gh", Some(std::ffi::OsString::from(path)), ".").ok();
        Self::from_binary(binary, DEFAULT_CACHE_TTL)
    }

    #[cfg(test)]
    pub(crate) fn with_command_timeout(mut self, timeout: Duration) -> Self {
        self.command_timeout = timeout;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_graphql_endpoint(mut self, url: impl Into<String>) -> Self {
        self.graphql_endpoint_override = Some(url.into());
        self
    }
}

/// GitHub.com and `*.ghe.com` serve the API from an `api.` host, Enterprise
/// Server from a path.
#[cfg_attr(test, allow(dead_code))]
fn graphql_url(host: &str) -> String {
    let host = host.to_ascii_lowercase();
    if host == "github.com" || host.ends_with(".ghe.com") {
        format!("https://api.{host}/graphql")
    } else {
        format!("https://{host}/api/graphql")
    }
}

fn post_graphql(
    client: &reqwest::blocking::Client,
    endpoint: &str,
    token: &str,
    payload: &serde_json::Value,
) -> Option<reqwest::blocking::Response> {
    client
        .post(endpoint)
        .bearer_auth(token)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header(reqwest::header::USER_AGENT, "bridge-harness")
        .json(payload)
        .send()
        .ok()
}

fn build_pr_batch_query(numbers: &[u64]) -> String {
    use std::fmt::Write;
    let mut fields = String::new();
    for &number in numbers {
        write!(
            fields,
            "pr_{number}:pullRequest(number:{number}){{number title state isDraft headRefName headRefOid url mergeable commits(last:1){{nodes{{commit{{statusCheckRollup{{contexts(first:100){{pageInfo{{hasNextPage}} nodes{{__typename ... on CheckRun{{name status conclusion startedAt detailsUrl checkSuite{{workflowRun{{event workflow{{name}}}}}}}} ... on StatusContext{{context state targetUrl}}}}}}}}}}}}}}}} "
        )
        .ok();
    }
    format!(
        "query($owner:String!,$name:String!){{repository(owner:$owner,name:$name){{{fields}}}}}"
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawGraphqlPullRequest {
    number: u64,
    title: String,
    state: String,
    #[serde(default)]
    is_draft: bool,
    head_ref_name: String,
    head_ref_oid: String,
    url: String,
    #[serde(default)]
    mergeable: Option<String>,
    #[serde(default)]
    commits: Option<RawGraphqlCommitConnection>,
}

#[derive(Debug, Deserialize)]
struct RawGraphqlCommitConnection {
    #[serde(default)]
    nodes: Vec<RawGraphqlCommitNode>,
}

#[derive(Debug, Deserialize)]
struct RawGraphqlCommitNode {
    commit: Option<RawGraphqlCommit>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawGraphqlCommit {
    status_check_rollup: Option<RawGraphqlStatusCheckRollup>,
}

#[derive(Debug, Deserialize)]
struct RawGraphqlStatusCheckRollup {
    contexts: Option<RawGraphqlContextConnection>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawGraphqlContextConnection {
    #[serde(default)]
    page_info: RawGraphqlPageInfo,
    #[serde(default)]
    nodes: Vec<RawGraphqlCheckContext>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawGraphqlPageInfo {
    #[serde(default)]
    has_next_page: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawGraphqlCheckContext {
    #[serde(rename = "__typename", default)]
    typename: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    started_at: Option<String>,
    #[serde(default)]
    details_url: Option<String>,
    #[serde(default)]
    check_suite: Option<RawGraphqlCheckSuite>,
    #[serde(default)]
    context: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    target_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawGraphqlCheckSuite {
    workflow_run: Option<RawGraphqlWorkflowRun>,
}

#[derive(Debug, Deserialize)]
struct RawGraphqlWorkflowRun {
    #[serde(default)]
    event: Option<String>,
    workflow: Option<RawGraphqlWorkflow>,
}

#[derive(Debug, Deserialize)]
struct RawGraphqlWorkflow {
    name: Option<String>,
}

fn parse_graphql_pr_brief_and_checks(
    node: &serde_json::Value,
    expected_number: u64,
    repository: &GithubRepository,
) -> Option<(PullRequestBrief, Vec<PullRequestCheck>)> {
    if node.is_null() {
        return None;
    }
    let raw: RawGraphqlPullRequest = serde_json::from_value(node.clone()).ok()?;
    if raw.number == 0 || raw.number != expected_number {
        return None;
    }
    let state = parse_pull_request_state(&raw.state).ok()?;
    let mergeability = raw
        .mergeable
        .as_deref()
        .and_then(|value| parse_mergeability(value).ok())
        .unwrap_or(Mergeability::Unknown);
    let checks = parse_graphql_checks(raw.commits)?;
    let brief = PullRequestBrief {
        number: raw.number,
        title: raw.title,
        state,
        is_draft: raw.is_draft,
        head_branch: raw.head_ref_name,
        head_sha: raw.head_ref_oid,
        url: raw.url,
        mergeability,
        repository: repository.clone(),
    };
    Some((brief, checks))
}

fn parse_graphql_checks(commits: Option<RawGraphqlCommitConnection>) -> Option<Vec<PullRequestCheck>> {
    let Some(contexts) = commits
        .and_then(|conn| conn.nodes.into_iter().next())
        .and_then(|node| node.commit)
        .and_then(|commit| commit.status_check_rollup)
        .and_then(|rollup| rollup.contexts)
    else {
        return Some(Vec::new());
    };
    if contexts.page_info.has_next_page {
        return None;
    }
    let mut checks = Vec::with_capacity(contexts.nodes.len());
    for node in contexts.nodes {
        checks.push(parse_graphql_check_node(node)?);
    }
    Some(latest_checks(checks))
}

fn parse_graphql_check_node(node: RawGraphqlCheckContext) -> Option<ReportedCheck> {
    match node.typename.as_str() {
        "CheckRun" => {
            let name = node.name?;
            let status_raw = node.status?;
            let (status, conclusion) =
                normalize_status_and_conclusion(&status_raw, node.conclusion.as_deref()).ok()?;
            let run = node.check_suite.and_then(|suite| suite.workflow_run);
            let (workflow, event) = run.map_or_else(Default::default, |run| {
                (run.workflow.and_then(|workflow| workflow.name).unwrap_or_default(), run.event.unwrap_or_default())
            });
            Some(ReportedCheck {
                check: PullRequestCheck {
                    name,
                    status,
                    conclusion,
                    log_url: node.details_url.unwrap_or_default(),
                    workflow,
                },
                started_at: node.started_at.unwrap_or_default(),
                event,
                is_status: false,
            })
        }
        "StatusContext" => {
            let name = node.context?;
            let state_raw = node.state?;
            let (status, conclusion) = normalize_check_state(&state_raw, "").ok()?;
            Some(ReportedCheck {
                check: PullRequestCheck {
                    name,
                    status,
                    conclusion,
                    log_url: node.target_url.unwrap_or_default(),
                    workflow: String::new(),
                },
                started_at: String::new(),
                event: String::new(),
                is_status: true,
            })
        }
        _ => None,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawActor {
    login: String,
    #[serde(default)]
    avatar_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawLabel {
    name: String,
    color: String,
    #[serde(default)]
    description: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawComment {
    id: String,
    author: Option<RawActor>,
    body: String,
    created_at: String,
    url: String,
}

/// `gh pr view --json commits` names the author fields `login`/`name`, and a
/// commit whose email GitHub cannot map to an account carries an empty login.
/// Falling back to the git name keeps the row attributed instead of blank.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCommitAuthor {
    #[serde(default)]
    login: String,
    #[serde(default)]
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPullRequestCommit {
    oid: String,
    #[serde(default)]
    message_headline: String,
    #[serde(default)]
    message_body: String,
    #[serde(default)]
    committed_date: String,
    #[serde(default)]
    authors: Vec<RawCommitAuthor>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCheckRollup {
    #[serde(rename = "__typename")]
    _type_name: Option<String>,
    status: Option<String>,
    conclusion: Option<String>,
    state: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPullRequestSummary {
    number: u64,
    title: String,
    state: String,
    is_draft: bool,
    author: Option<RawActor>,
    head_ref_name: String,
    // The computed fields are absent from the cheap base list read; their
    // defaults are the honest "not fetched" readings.
    #[serde(default)]
    review_decision: String,
    #[serde(default)]
    mergeable: Option<String>,
    #[serde(default)]
    merge_state_status: String,
    #[serde(default)]
    status_check_rollup: Vec<RawCheckRollup>,
    url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPullRequestDetail {
    number: u64,
    title: String,
    body: String,
    state: String,
    is_draft: bool,
    author: Option<RawActor>,
    head_ref_name: String,
    base_ref_name: String,
    review_decision: String,
    mergeable: String,
    merge_state_status: String,
    status_check_rollup: Vec<RawCheckRollup>,
    url: String,
    #[serde(default)]
    comments: Vec<RawComment>,
    #[serde(default)]
    labels: Vec<RawLabel>,
    #[serde(default)]
    commits: Vec<RawPullRequestCommit>,
    additions: u64,
    deletions: u64,
    changed_files: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPullRequestBrief {
    #[serde(default)]
    number: u64,
    #[serde(default)]
    title: String,
    state: String,
    #[serde(default)]
    is_draft: bool,
    #[serde(default)]
    head_ref_name: String,
    #[serde(default)]
    head_ref_oid: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    mergeable: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawPullRequestFile {
    filename: String,
    previous_filename: Option<String>,
    status: String,
    additions: u64,
    deletions: u64,
    patch: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawIssueSummary {
    number: u64,
    title: String,
    state: String,
    author: Option<RawActor>,
    #[serde(default)]
    labels: Vec<RawLabel>,
    created_at: String,
    updated_at: String,
    url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawIssueDetail {
    number: u64,
    title: String,
    body: String,
    state: String,
    author: Option<RawActor>,
    #[serde(default)]
    labels: Vec<RawLabel>,
    #[serde(default)]
    comments: Vec<RawComment>,
    created_at: String,
    updated_at: String,
    url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawIssueRead {
    #[serde(flatten)]
    detail: RawIssueDetail,
    #[serde(default)]
    state_reason: Option<String>,
    #[serde(default)]
    closed_at: Option<String>,
    #[serde(default)]
    closed_by_pull_requests_references: Vec<RawUrlRef>,
}

#[derive(Debug, Deserialize)]
struct RawUrlRef {
    #[serde(default)]
    url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawClosingReferences {
    #[serde(default)]
    closing_issues_references: Vec<RawUrlRef>,
}

fn urls(refs: Vec<RawUrlRef>) -> Vec<String> {
    refs.into_iter().map(|reference| reference.url).filter(|url| !url.is_empty()).collect()
}

pub(crate) fn parse_issue_read(bytes: &[u8]) -> Result<IssueRead, GithubSurfaceError> {
    let raw: RawIssueRead = parse_json("issue read", bytes)?;
    let state_reason = raw.state_reason.filter(|reason| !reason.is_empty());
    let closed_at = raw.closed_at.filter(|at| !at.is_empty() && !at.starts_with("0001-"));
    Ok(IssueRead {
        detail: IssueDetail::try_from(raw.detail)?,
        state_reason,
        closed_at,
        closed_by: urls(raw.closed_by_pull_requests_references),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawNamedRef {
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCountConnection {
    total_count: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRepositoryOverview {
    name_with_owner: String,
    #[serde(default)]
    description: String,
    visibility: String,
    default_branch_ref: RawNamedRef,
    primary_language: Option<RawNamedRef>,
    url: String,
    issues: RawCountConnection,
    pull_requests: RawCountConnection,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPullRequestHead {
    head_ref_oid: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRestorableHead {
    head_ref_name: String,
    head_ref_oid: String,
    #[serde(default)]
    is_cross_repository: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPullRequestCheck {
    name: String,
    state: String,
    bucket: String,
    link: String,
    workflow: String,
    #[serde(default)]
    started_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawReviewThreadsEnvelope {
    data: RawReviewThreadsData,
}

#[derive(Debug, Deserialize)]
struct RawReviewThreadsData {
    repository: RawReviewThreadsRepository,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawReviewThreadsRepository {
    pull_request: Option<RawReviewThreadsPullRequest>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawReviewThreadsPullRequest {
    review_threads: RawReviewThreadConnection,
}

#[derive(Debug, Deserialize)]
struct RawReviewThreadConnection {
    nodes: Vec<RawReviewThread>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawReviewThread {
    id: String,
    is_resolved: bool,
    is_outdated: bool,
    #[serde(default)]
    viewer_can_resolve: bool,
    #[serde(default)]
    viewer_can_unresolve: bool,
    #[serde(default)]
    viewer_can_reply: bool,
    path: String,
    line: Option<u64>,
    original_line: Option<u64>,
    comments: RawReviewCommentConnection,
}

#[derive(Debug, Deserialize)]
struct RawReviewCommentConnection {
    nodes: Vec<RawReviewComment>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawReviewComment {
    id: String,
    database_id: Option<u64>,
    author: Option<RawActor>,
    body: String,
    #[serde(default)]
    diff_hunk: Option<String>,
    created_at: String,
    url: String,
    reply_to: Option<RawReviewReply>,
}

#[derive(Debug, Deserialize)]
struct RawReviewReply {
    id: String,
}

// GitHub's REST API returns snake_case, unlike the `gh --json` reads elsewhere
// in this module, so these field names map directly with no rename.
#[derive(Debug, Default, Deserialize)]
struct RawRepositorySettings {
    #[serde(default)]
    allow_merge_commit: bool,
    #[serde(default)]
    allow_squash_merge: bool,
    #[serde(default)]
    allow_rebase_merge: bool,
    /// Present only for an authenticated viewer.
    #[serde(default)]
    permissions: Option<RawRepositoryPermissions>,
}

#[derive(Debug, Default, Deserialize)]
struct RawRepositoryPermissions {
    #[serde(default)]
    admin: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawWorkflowRun {
    database_id: u64,
    #[serde(default)]
    conclusion: Option<String>,
}

impl RawWorkflowRun {
    /// A completed run counts as "failed" for re-run purposes when GitHub gave
    /// it a non-success terminal conclusion. Runs still in flight (empty
    /// conclusion) are left alone — there is nothing to re-run yet.
    fn is_failed(&self) -> bool {
        matches!(
            self.conclusion.as_deref(),
            Some("failure" | "timed_out" | "startup_failure")
        )
    }
}

impl TryFrom<RawPullRequestSummary> for PullRequestSummary {
    type Error = GithubSurfaceError;

    fn try_from(raw: RawPullRequestSummary) -> Result<Self, Self::Error> {
        Ok(Self {
            number: raw.number,
            title: raw.title,
            state: parse_pull_request_state(&raw.state)?,
            is_draft: raw.is_draft,
            author: raw.author.map(|author| GithubActor {
                login: author.login,
                avatar_url: author.avatar_url,
            }),
            head_branch: raw.head_ref_name,
            review_decision: parse_review_decision(&raw.review_decision)?,
            mergeability: raw
                .mergeable
                .as_deref()
                .map_or(Ok(Mergeability::Unknown), parse_mergeability)?,
            merge_state_status: raw.merge_state_status,
            checks: normalize_rollup(raw.status_check_rollup)?,
            url: raw.url,
        })
    }
}

impl TryFrom<RawPullRequestDetail> for PullRequestDetail {
    type Error = GithubSurfaceError;

    fn try_from(raw: RawPullRequestDetail) -> Result<Self, Self::Error> {
        Ok(Self {
            summary: PullRequestSummary {
                number: raw.number,
                title: raw.title,
                state: parse_pull_request_state(&raw.state)?,
                is_draft: raw.is_draft,
                author: raw.author.map(|author| GithubActor {
                    login: author.login,
                    avatar_url: author.avatar_url,
                }),
                head_branch: raw.head_ref_name,
                review_decision: parse_review_decision(&raw.review_decision)?,
                mergeability: parse_mergeability(&raw.mergeable)?,
                merge_state_status: raw.merge_state_status,
                checks: normalize_rollup(raw.status_check_rollup)?,
                url: raw.url,
            },
            body: raw.body,
            base_branch: raw.base_ref_name,
            comments: raw.comments.into_iter().map(GithubComment::from).collect(),
            labels: raw.labels.into_iter().map(GithubLabel::from).collect(),
            commits: raw
                .commits
                .into_iter()
                .map(PullRequestCommit::from)
                .collect(),
            additions: raw.additions,
            deletions: raw.deletions,
            changed_files: raw.changed_files,
        })
    }
}

impl From<RawActor> for GithubActor {
    fn from(raw: RawActor) -> Self {
        Self { login: raw.login, avatar_url: raw.avatar_url }
    }
}

impl From<RawPullRequestCommit> for PullRequestCommit {
    fn from(raw: RawPullRequestCommit) -> Self {
        // Seven is what GitHub's own UI shows, and `git log --abbrev-commit`
        // agrees on every repository small enough to matter here.
        let abbreviated_oid = raw.oid.chars().take(7).collect();
        Self {
            oid: raw.oid,
            abbreviated_oid,
            message_headline: raw.message_headline,
            message_body: raw.message_body,
            committed_at: raw.committed_date,
            authors: raw
                .authors
                .into_iter()
                .filter_map(|author| {
                    let login = if author.login.is_empty() { author.name } else { author.login };
                    (!login.is_empty()).then_some(GithubActor { login, avatar_url: None })
                })
                .collect(),
        }
    }
}

impl From<RawLabel> for GithubLabel {
    fn from(raw: RawLabel) -> Self {
        Self {
            name: raw.name,
            color: raw.color,
            description: raw.description,
        }
    }
}

impl From<RawComment> for GithubComment {
    fn from(raw: RawComment) -> Self {
        Self {
            id: raw.id,
            author: raw.author.map(GithubActor::from),
            body: raw.body,
            created_at: raw.created_at,
            url: raw.url,
        }
    }
}

impl From<RawPullRequestFile> for PullRequestFile {
    fn from(raw: RawPullRequestFile) -> Self {
        Self {
            path: raw.filename,
            previous_path: raw.previous_filename,
            status: raw.status,
            additions: raw.additions,
            deletions: raw.deletions,
            patch: raw.patch,
        }
    }
}

impl TryFrom<RawIssueSummary> for IssueSummary {
    type Error = GithubSurfaceError;

    fn try_from(raw: RawIssueSummary) -> Result<Self, Self::Error> {
        Ok(Self {
            number: raw.number,
            title: raw.title,
            state: parse_issue_state(&raw.state)?,
            author: raw.author.map(GithubActor::from),
            labels: raw.labels.into_iter().map(GithubLabel::from).collect(),
            created_at: raw.created_at,
            updated_at: raw.updated_at,
            url: raw.url,
        })
    }
}

impl TryFrom<RawIssueDetail> for IssueDetail {
    type Error = GithubSurfaceError;

    fn try_from(raw: RawIssueDetail) -> Result<Self, Self::Error> {
        Ok(Self {
            summary: IssueSummary {
                number: raw.number,
                title: raw.title,
                state: parse_issue_state(&raw.state)?,
                author: raw.author.map(GithubActor::from),
                labels: raw.labels.into_iter().map(GithubLabel::from).collect(),
                created_at: raw.created_at,
                updated_at: raw.updated_at,
                url: raw.url,
            },
            body: raw.body,
            comments: raw.comments.into_iter().map(GithubComment::from).collect(),
        })
    }
}

impl RepositoryOverview {
    fn from_raw(raw: RawRepositoryOverview, labels: Vec<GithubLabel>) -> Self {
        Self {
            name_with_owner: raw.name_with_owner,
            description: raw.description,
            visibility: raw.visibility,
            default_branch: raw.default_branch_ref.name,
            primary_language: raw.primary_language.map(|language| language.name),
            url: raw.url,
            open_issues: raw.issues.total_count,
            open_pull_requests: raw.pull_requests.total_count,
            labels,
        }
    }
}

impl TryFrom<RawPullRequestCheck> for PullRequestCheck {
    type Error = GithubSurfaceError;

    fn try_from(raw: RawPullRequestCheck) -> Result<Self, Self::Error> {
        let (status, conclusion) = normalize_check_state(&raw.state, &raw.bucket)?;
        Ok(Self {
            name: raw.name,
            status,
            conclusion,
            log_url: raw.link,
            workflow: raw.workflow,
        })
    }
}

impl TryFrom<RawReviewThread> for ReviewThread {
    type Error = GithubSurfaceError;

    fn try_from(raw: RawReviewThread) -> Result<Self, Self::Error> {
        let diff_hunk = raw
            .comments
            .nodes
            .first()
            .and_then(|comment| comment.diff_hunk.clone())
            .filter(|hunk| !hunk.trim().is_empty());
        let comments = raw
            .comments
            .nodes
            .into_iter()
            .map(|comment| ReviewComment {
                id: comment.id,
                database_id: comment.database_id,
                author: comment.author.map(|author| GithubActor {
                    login: author.login,
                    avatar_url: author.avatar_url,
                }),
                body: comment.body,
                created_at: comment.created_at,
                url: comment.url,
                reply_to_id: comment.reply_to.map(|reply| reply.id),
            })
            .collect();
        Ok(Self {
            id: raw.id,
            is_resolved: raw.is_resolved,
            is_outdated: raw.is_outdated,
            path: raw.path,
            line: raw.line,
            original_line: raw.original_line,
            diff_hunk,
            viewer_can_resolve: raw.viewer_can_resolve,
            viewer_can_unresolve: raw.viewer_can_unresolve,
            viewer_can_reply: raw.viewer_can_reply,
            comments,
        })
    }
}

/// A GraphQL node id: opaque, but only ever base64-ish characters.
fn valid_node_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '=' | '+' | '/'))
}

/// Whether the pane may pull `url` through the backend, and whether the
/// signed-in token may ride along.
///
/// Only https on a GitHub-owned host is fetched at all, so the method is not a
/// general proxy. The token is narrower still: it goes to the repository's own
/// host and to `raw.githubusercontent.com`, never to a storage or CDN host,
/// which are reached through signed redirects instead.
fn media_access(url: &reqwest::Url, repository_host: &str) -> Option<bool> {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.port().is_some_and(|port| port != 443) {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let repository_host = repository_host.to_ascii_lowercase();
    if host == repository_host {
        return Some(true);
    }
    if repository_host == "github.com" && host == "raw.githubusercontent.com" {
        return Some(true);
    }
    if host == "github.com" || host.ends_with(".githubusercontent.com") || host.ends_with(".githubassets.com") {
        return Some(false);
    }
    // Where github.com redirects a public attachment: GitHub's own storage
    // buckets, named `github-production-…`.
    if host.starts_with("github-production-") && host.ends_with(".s3.amazonaws.com") {
        return Some(false);
    }
    None
}

/// The media type of `bytes`, from its own leading bytes rather than a header
/// or a file name. `None` means "not an image or video the pane shows", which
/// is what keeps an HTML or SVG payload out of a blob URL.
pub fn sniff_media_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"\x1a\x45\xdf\xa3") {
        return Some("video/webm");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        return Some(match &bytes[8..12] {
            b"avif" | b"avis" => "image/avif",
            b"qt  " => "video/quicktime",
            _ => "video/mp4",
        });
    }
    None
}

fn parse_json<T: serde::de::DeserializeOwned>(
    resource: &'static str,
    bytes: &[u8],
) -> Result<T, GithubSurfaceError> {
    serde_json::from_slice(bytes).map_err(|error| malformed(resource, error.to_string()))
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

/// What `gh api --include` printed: the status line, the headers, a blank
/// line, then the body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HttpReply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpReply {
    pub(crate) fn parse(output: &[u8]) -> Option<HttpReply> {
        let mut rest = output;
        let mut next_line = || -> Option<String> {
            let end = rest.iter().position(|byte| *byte == b'\n')?;
            let line = String::from_utf8_lossy(&rest[..end]).trim_end_matches('\r').to_owned();
            rest = &rest[end + 1..];
            Some(line)
        };
        let status_line = next_line()?;
        if !status_line.starts_with("HTTP/") {
            return None;
        }
        let status = status_line.split_whitespace().nth(1)?.parse().ok()?;
        let mut headers = Vec::new();
        loop {
            let line = next_line()?;
            if line.is_empty() {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                headers.push((name.trim().to_ascii_lowercase(), value.trim().to_owned()));
            }
        }
        Some(HttpReply { status, headers, body: rest.to_vec() })
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }

    /// How long GitHub asked to wait, when this is a rate limit: a 403 or
    /// 429 with `Retry-After`, with no requests left (wait for the reset), or
    /// saying so (at least a minute, as GitHub documents). A 403 that is none
    /// of those is a refusal.
    pub(crate) fn rate_limit_wait(&self, message: &str, now: u64) -> Option<Duration> {
        if !matches!(self.status, 403 | 429) {
            return None;
        }
        let number = |name: &str| self.header(name).and_then(|value| value.parse::<u64>().ok());
        if let Some(seconds) = number("retry-after") {
            return Some(Duration::from_secs(seconds.max(1)));
        }
        if number("x-ratelimit-remaining") == Some(0) {
            let seconds = number("x-ratelimit-reset").map_or(60, |reset| reset.saturating_sub(now).max(1));
            return Some(Duration::from_secs(seconds));
        }
        if self.status == 429 || message.to_ascii_lowercase().contains("rate limit") {
            return Some(Duration::from_secs(60));
        }
        None
    }
}

/// The body of a 2xx reply, or the error it is.
pub(crate) fn http_body(operation: &'static str, output: &[u8], now: u64) -> Result<Vec<u8>, GithubSurfaceError> {
    let reply = HttpReply::parse(output).ok_or_else(|| malformed(operation, "gh printed no HTTP status"))?;
    if (200..300).contains(&reply.status) {
        return Ok(reply.body);
    }
    let json = serde_json::from_slice::<serde_json::Value>(&reply.body).ok();
    let mut message = json
        .as_ref()
        .and_then(|value| value.get("message"))
        .and_then(|message| message.as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| String::from_utf8_lossy(&reply.body).trim().to_owned());
    // A 422 says which comment GitHub could not place.
    let details: Vec<String> = json
        .as_ref()
        .and_then(|value| value.get("errors"))
        .and_then(|errors| errors.as_array())
        .map(|errors| {
            errors
                .iter()
                .filter_map(|error| error.as_str().map(str::to_owned).or_else(|| error.get("message")?.as_str().map(str::to_owned)))
                .collect()
        })
        .unwrap_or_default();
    if !details.is_empty() {
        message = format!("{message} ({})", details.join("; "));
    }
    let text = format!("HTTP {}: {message}", reply.status);
    match reply.rate_limit_wait(&message, now) {
        Some(retry_after) => Err(GithubSurfaceError::RateLimited { operation, message: text, retry_after }),
        None => Err(GithubSurfaceError::CommandFailed { operation, stderr: text }),
    }
}

#[derive(Debug, Deserialize)]
struct RawPostedReview {
    id: u64,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    commit_id: Option<String>,
}

impl RawPostedReview {
    fn found(self) -> crate::reviews::post::FoundReview {
        crate::reviews::post::FoundReview {
            id: self.id.to_string(),
            url: self.html_url,
            body: self.body.unwrap_or_default(),
            commit_id: self.commit_id.filter(|commit| !commit.is_empty()),
        }
    }
}

#[derive(Debug, Deserialize)]
struct RawPostedReviewComment {
    id: u64,
    #[serde(default)]
    pull_request_review_id: Option<u64>,
    path: String,
    #[serde(default)]
    line: Option<u32>,
    #[serde(default)]
    original_line: Option<u32>,
    #[serde(default)]
    side: Option<String>,
    #[serde(default)]
    body: String,
}

fn malformed(resource: &'static str, detail: impl Into<String>) -> GithubSurfaceError {
    GithubSurfaceError::MalformedResponse {
        resource,
        detail: detail.into(),
    }
}

/// A provider-issued comment link may use a renamed or transferred repository.
fn valid_comment_url(url: &str, repository: &GithubRepository, id: u64, reply: bool) -> bool {
    let Ok(url) = reqwest::Url::parse(url) else {
        return false;
    };
    let expected_fragment = format!(
        "{}{}",
        if reply {
            "discussion_r"
        } else {
            "issuecomment-"
        },
        id
    );
    let parts: Vec<_> = url.path().trim_start_matches('/').split('/').collect();
    let valid_path = parts.len() == 4
        && crate::outgoing::valid_repo(&format!("{}/{}", parts[0], parts[1]))
        && matches!(parts[2], "issues" | "pull")
        && parts[3].parse::<u64>().is_ok_and(|number| number > 0);
    url.scheme() == "https"
        && url
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case(&repository.host))
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment() == Some(expected_fragment.as_str())
        && valid_path
}

/// The lowercase word for a merge strategy, used in confirmation statements.
pub fn strategy_label(strategy: MergeStrategy) -> &'static str {
    match strategy {
        MergeStrategy::Merge => "merge",
        MergeStrategy::Squash => "squash",
        MergeStrategy::Rebase => "rebase",
    }
}

/// The human phrase for a review event, used in confirmation statements.
pub fn review_label(event: ReviewEvent) -> &'static str {
    match event {
        ReviewEvent::Approve => "approval",
        ReviewEvent::RequestChanges => "requested changes",
        ReviewEvent::Comment => "a review comment",
    }
}

fn parse_pull_request_state(value: &str) -> Result<PullRequestState, GithubSurfaceError> {
    match value {
        "OPEN" => Ok(PullRequestState::Open),
        "CLOSED" => Ok(PullRequestState::Closed),
        "MERGED" => Ok(PullRequestState::Merged),
        other => Err(malformed(
            "pull request",
            format!("unknown state {other:?}"),
        )),
    }
}

fn parse_issue_state(value: &str) -> Result<IssueState, GithubSurfaceError> {
    match value {
        "OPEN" => Ok(IssueState::Open),
        "CLOSED" => Ok(IssueState::Closed),
        other => Err(malformed("issue", format!("unknown state {other:?}"))),
    }
}

fn parse_review_decision(value: &str) -> Result<ReviewDecision, GithubSurfaceError> {
    match value {
        "" => Ok(ReviewDecision::None),
        "APPROVED" => Ok(ReviewDecision::Approved),
        "CHANGES_REQUESTED" => Ok(ReviewDecision::ChangesRequested),
        "REVIEW_REQUIRED" => Ok(ReviewDecision::ReviewRequired),
        other => Err(malformed(
            "pull request",
            format!("unknown review decision {other:?}"),
        )),
    }
}

fn parse_mergeability(value: &str) -> Result<Mergeability, GithubSurfaceError> {
    match value {
        "MERGEABLE" => Ok(Mergeability::Mergeable),
        "CONFLICTING" => Ok(Mergeability::Conflicting),
        "UNKNOWN" => Ok(Mergeability::Unknown),
        other => Err(malformed(
            "pull request",
            format!("unknown mergeability {other:?}"),
        )),
    }
}

fn normalize_rollup(raw: Vec<RawCheckRollup>) -> Result<CheckRollup, GithubSurfaceError> {
    let mut rollup = CheckRollup::default();
    for check in raw {
        let (status, conclusion) = if let Some(status) = check.status.as_deref() {
            normalize_status_and_conclusion(status, check.conclusion.as_deref())?
        } else if let Some(state) = check.state.as_deref() {
            normalize_check_state(state, "")?
        } else {
            return Err(malformed(
                "pull-request check rollup",
                "check has neither status nor state",
            ));
        };
        rollup.total += 1;
        match (status, conclusion) {
            (CheckStatus::Queued, _) => rollup.queued += 1,
            (CheckStatus::InProgress, _) => rollup.in_progress += 1,
            (CheckStatus::Completed, Some(CheckConclusion::Success)) => rollup.passed += 1,
            (CheckStatus::Completed, Some(CheckConclusion::Skipped | CheckConclusion::Neutral)) => {
                rollup.skipped += 1
            }
            (CheckStatus::Completed, Some(CheckConclusion::Cancelled)) => rollup.cancelled += 1,
            (CheckStatus::Completed, Some(_)) => rollup.failed += 1,
            (CheckStatus::Completed, None) => {
                return Err(malformed(
                    "pull-request check rollup",
                    "completed check has no conclusion",
                ))
            }
        }
    }
    Ok(rollup)
}

fn normalize_status_and_conclusion(
    status: &str,
    conclusion: Option<&str>,
) -> Result<(CheckStatus, Option<CheckConclusion>), GithubSurfaceError> {
    match status {
        "QUEUED" | "PENDING" | "WAITING" | "EXPECTED" | "REQUESTED" => {
            Ok((CheckStatus::Queued, None))
        }
        "IN_PROGRESS" => Ok((CheckStatus::InProgress, None)),
        "COMPLETED" => {
            let conclusion = conclusion
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    malformed("pull-request check", "completed check has no conclusion")
                })?;
            Ok((CheckStatus::Completed, Some(parse_conclusion(conclusion)?)))
        }
        other => Err(malformed(
            "pull-request check",
            format!("unknown execution status {other:?}"),
        )),
    }
}

fn normalize_check_state(
    state: &str,
    bucket: &str,
) -> Result<(CheckStatus, Option<CheckConclusion>), GithubSurfaceError> {
    match state {
        "QUEUED" | "PENDING" | "WAITING" | "EXPECTED" | "REQUESTED" => {
            Ok((CheckStatus::Queued, None))
        }
        "IN_PROGRESS" => Ok((CheckStatus::InProgress, None)),
        "SUCCESS" | "PASS" => Ok((CheckStatus::Completed, Some(CheckConclusion::Success))),
        "FAILURE" | "ERROR" | "FAIL" => {
            Ok((CheckStatus::Completed, Some(CheckConclusion::Failure)))
        }
        "CANCEL" | "CANCELLED" | "CANCELED" => {
            Ok((CheckStatus::Completed, Some(CheckConclusion::Cancelled)))
        }
        "SKIPPED" | "SKIPPING" => Ok((CheckStatus::Completed, Some(CheckConclusion::Skipped))),
        "NEUTRAL" => Ok((CheckStatus::Completed, Some(CheckConclusion::Neutral))),
        "TIMED_OUT" => Ok((CheckStatus::Completed, Some(CheckConclusion::TimedOut))),
        "ACTION_REQUIRED" => Ok((
            CheckStatus::Completed,
            Some(CheckConclusion::ActionRequired),
        )),
        "STARTUP_FAILURE" => Ok((
            CheckStatus::Completed,
            Some(CheckConclusion::StartupFailure),
        )),
        "STALE" => Ok((CheckStatus::Completed, Some(CheckConclusion::Stale))),
        other => Err(malformed(
            "pull-request check",
            format!("unknown state {other:?} in bucket {bucket:?}"),
        )),
    }
}

fn parse_conclusion(value: &str) -> Result<CheckConclusion, GithubSurfaceError> {
    match value {
        "SUCCESS" => Ok(CheckConclusion::Success),
        "FAILURE" => Ok(CheckConclusion::Failure),
        "CANCEL" | "CANCELLED" | "CANCELED" => Ok(CheckConclusion::Cancelled),
        "SKIPPED" => Ok(CheckConclusion::Skipped),
        "NEUTRAL" => Ok(CheckConclusion::Neutral),
        "TIMED_OUT" => Ok(CheckConclusion::TimedOut),
        "ACTION_REQUIRED" => Ok(CheckConclusion::ActionRequired),
        "STARTUP_FAILURE" => Ok(CheckConclusion::StartupFailure),
        "STALE" => Ok(CheckConclusion::Stale),
        other => Err(malformed(
            "pull-request check",
            format!("unknown conclusion {other:?}"),
        )),
    }
}

fn pr_list_args(repository: &GithubRepository, fields: &str, limit: &str) -> Vec<String> {
    vec![
        "pr".into(),
        "list".into(),
        "--repo".into(),
        repository.selector(),
        "--state".into(),
        "open".into(),
        "--limit".into(),
        limit.into(),
        "--json".into(),
        fields.into(),
    ]
}

/// Run a command to completion within `timeout`, capturing output. `Ok(None)`
/// means the deadline expired and the child was killed. Readers drain the
/// pipes on their own threads so a chatty child cannot deadlock the wait.
fn run_with_timeout(command: Command, timeout: Duration) -> std::io::Result<Option<Output>> {
    run_with_timeout_and_input(command, None, timeout)
}

/// [`run_with_timeout`] with `input` written to the child's stdin from its own
/// thread, then closed. Without input, stdin is null.
fn run_with_timeout_and_input(
    mut command: Command,
    input: Option<Vec<u8>>,
    timeout: Duration,
) -> std::io::Result<Option<Output>> {
    use std::io::{Read, Write};
    use std::process::Stdio;
    crate::runtime::assert_not_holding_db_for_process("gh");
    let mut child = command
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
        // A child that never reads must not block the deadline below. A failed
        // write means the child closed its input; its exit status and stderr
        // say why, so the write error itself adds nothing.
        std::thread::spawn(move || stdin.write_all(&input).unwrap_or_default());
    }
    let mut stdout_pipe = child.stdout.take().expect("stdout is piped");
    let mut stderr_pipe = child.stderr.take().expect("stderr is piped");
    let stdout_reader = std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buffer);
        buffer
    });
    let stderr_reader = std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buffer);
        buffer
    });
    let deadline = Instant::now() + timeout;
    let mut poll_ms = 1u64;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            // The readers are deliberately not joined: a grandchild that
            // inherited the pipe (credential helper, `sleep` in tests) keeps
            // it open past the kill, and the whole point here is to return at
            // the deadline. The threads end when the pipe finally closes.
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(poll_ms));
        poll_ms = (poll_ms * 2).min(25);
    };
    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();
    Ok(Some(Output {
        status,
        stdout,
        stderr,
    }))
}

fn probe_availability(binary: Option<&Path>) -> GithubAvailability {
    let Some(binary) = binary else {
        return GithubAvailability::NotInstalled;
    };
    let mut command = Command::new(binary);
    command.args(["auth", "status"]);
    match run_with_timeout(command, GH_COMMAND_TIMEOUT) {
        Ok(Some(output)) if output.status.success() => GithubAvailability::Available,
        Ok(_) => GithubAvailability::NotAuthenticated {
            remediation: AUTH_REMEDIATION.into(),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            GithubAvailability::NotInstalled
        }
        Err(_) => GithubAvailability::NotAuthenticated {
            remediation: AUTH_REMEDIATION.into(),
        },
    }
}

fn ensure_git_repository(workspace: &Path) -> Result<(), GithubSurfaceError> {
    let output = run_git(workspace, ["rev-parse", "--git-dir"])?;
    if output.status.success() {
        Ok(())
    } else {
        Err(GithubSurfaceError::RepositoryResolution {
            workspace: workspace.display().to_string(),
            detail: stderr_or_status(&output),
        })
    }
}

/// Git's push destination precedence is branch.pushRemote, then
/// remote.pushDefault, then the branch's upstream remote. Keep that ordering
/// before consulting `gh`'s per-repository default.
fn branch_remote_candidates(workspace: &Path) -> Vec<String> {
    let Some(branch) = git_stdout(workspace, ["symbolic-ref", "--quiet", "--short", "HEAD"]) else {
        return Vec::new();
    };
    let keys = [
        format!("branch.{branch}.pushRemote"),
        "remote.pushDefault".to_owned(),
        format!("branch.{branch}.remote"),
    ];
    let mut remotes = Vec::new();
    for key in keys {
        if let Some(remote) = git_stdout(workspace, ["config", "--get", key.as_str()]) {
            if remote != "." && !remotes.contains(&remote) {
                remotes.push(remote);
            }
        }
    }
    remotes
}

/// The remote a PR checkout fetches from: the branch's push/upstream remote
/// when one is configured, falling back to `origin`.
pub fn resolve_remote_name(workspace: &Path) -> String {
    branch_remote_candidates(workspace)
        .into_iter()
        .next()
        .unwrap_or_else(|| "origin".to_owned())
}

/// `owner/name` of the workspace's repository, when that is on github.com.
/// An SSH alias such as `github.com-work` is github.com under another key.
pub(crate) fn github_repository_name(workspace: &Path) -> Option<String> {
    let found = repository_for_remote(workspace, &resolve_remote_name(workspace))?;
    (found.host == "github.com" || found.host.starts_with("github.com-")).then(|| format!("{}/{}", found.owner, found.name))
}

fn repository_for_remote(workspace: &Path, remote: &str) -> Option<GithubRepository> {
    let url = git_stdout(workspace, ["remote", "get-url", "--push", remote])
        .or_else(|| git_stdout(workspace, ["remote", "get-url", remote]))?;
    parse_remote_url(&url)
}

/// `true` when `workspace` is itself a repository root.
///
/// `rev-parse --git-dir` succeeds from any subdirectory by walking up, which
/// is right for reads and wrong for writes — `connect_workspace_folder` stores
/// a non-root selection as a plain folder, so treating an ancestor's
/// repository as this workspace's would mutate a different project. Mirrors
/// `git::validate_repo`.
fn is_git_root(workspace: &Path) -> bool {
    let Some(root) = git_stdout(workspace, ["rev-parse", "--show-toplevel"]) else {
        return false;
    };
    match (std::fs::canonicalize(root), std::fs::canonicalize(workspace)) {
        (Ok(root), Ok(workspace)) => root == workspace,
        _ => false,
    }
}

fn run_git<I, S>(workspace: &Path, args: I) -> Result<Output, GithubSurfaceError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    crate::runtime::assert_not_holding_db_for_process("git");
    Ok(Command::new("git")
        .current_dir(workspace)
        .args(args)
        .output()?)
}

fn git_stdout<I, S>(workspace: &Path, args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let output = run_git(workspace, args).ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (!value.is_empty()).then_some(value)
}

fn stderr_or_status(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if stderr.is_empty() {
        format!("process exited with {}", output.status)
    } else {
        stderr
    }
}

fn parse_repository_selector(value: &str) -> Option<GithubRepository> {
    let parts = value
        .trim()
        .trim_end_matches(".git")
        .split('/')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    let (host, owner, name) = match parts.as_slice() {
        [owner, name] => ("github.com", *owner, *name),
        [host, owner, name] => (*host, *owner, *name),
        _ => return None,
    };
    valid_repository_parts(host, owner, name).then(|| GithubRepository {
        host: host.to_owned(),
        owner: owner.to_owned(),
        name: name.to_owned(),
    })
}

pub(crate) fn parse_remote_url(value: &str) -> Option<GithubRepository> {
    let value = value.trim().trim_end_matches('/').trim_end_matches(".git");
    if let Some((_, rest)) = value.split_once("://") {
        let (authority, path) = rest.split_once('/')?;
        // An empty authority is a local URL such as file:///path/to/repo.
        if authority.is_empty() {
            return None;
        }
        let host = strip_port(authority.rsplit('@').next()?);
        return parse_repository_selector(&format!("{host}/{path}"));
    }

    // scp-style Git URL: git@github.com:owner/repository.git
    if let Some((authority, path)) = value.split_once(':') {
        if authority.contains('@') && !path.starts_with('/') {
            let host = authority.rsplit('@').next()?;
            return parse_repository_selector(&format!("{host}/{path}"));
        }
    }
    None
}

fn strip_port(host: &str) -> &str {
    match host.rsplit_once(':') {
        Some((bare, port))
            if !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            bare
        }
        _ => host,
    }
}

fn valid_repository_parts(host: &str, owner: &str, name: &str) -> bool {
    !host.is_empty()
        && !owner.is_empty()
        && !name.is_empty()
        && ![host, owner, name]
            .iter()
            .any(|part| part.contains(char::is_whitespace) || *part == "." || *part == "..")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink, process::Command};
    use tempfile::TempDir;

    #[test]
    fn only_github_itself_names_a_repository_to_open_a_pull_request_in() {
        let named = |url: &str| github_dot_com_repository(url).map(|repository| repository.qualified_selector());
        for url in [
            "git@github.com:o/r.git",
            "https://github.com/o/r",
            "ssh://git@github.com/o/r.git",
            "ssh://git@ssh.github.com:443/o/r.git",
            "HTTPS://GitHub.COM/o/r.git",
            "git@GITHUB.COM:o/r.git",
        ] {
            assert_eq!(named(url).as_deref(), Some("github.com/o/r"), "{url}");
        }
        for url in [
            "https://evil.example/o/r",
            "https://github.com.evil.example/o/r",
            "git@github.com.evil.example:o/r.git",
            "https://evil.example/github.com/o/r",
            "https://github.com@evil.example/o/r",
            "https://github.com:x@evil.example/o/r",
            "https://github.com./o/r",
            "https://notgithub.com/o/r",
            "https://git.corp.example/o/r",
            "/srv/git/r.git",
            "file:///srv/git/r.git",
        ] {
            assert_eq!(named(url), None, "{url}");
        }
    }

    #[test]
    fn a_branch_name_is_one_encoded_path_segment() {
        assert_eq!(path_segment("feat/x y#1?"), "feat%2Fx%20y%231%3F");
        assert_eq!(path_segment("release-1.2_rc~1"), "release-1.2_rc~1");
        assert_eq!(path_segment("é"), "%C3%A9");
    }

    fn fake_gh(authenticated: bool, default_repository: Option<&str>) -> TempDir {
        let directory = tempfile::tempdir().unwrap();
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../testing/fixtures/github")
            .canonicalize()
            .unwrap();
        fs::write(directory.path().join("fixture-root"), fixtures.to_str().unwrap()).unwrap();
        fs::write(directory.path().join("auth-exit"), if authenticated { "0" } else { "1" }).unwrap();
        fs::write(directory.path().join("default-repository"), default_repository.unwrap_or("")).unwrap();
        // A newly written executable can race another test's fork on Linux:
        // an inherited writer briefly prevents exec even after fs::write
        // returned. Keep executable bytes immutable; only this test's data
        // and invocation log live in its temporary directory.
        symlink(fixtures.join("fake-gh.sh"), directory.path().join("gh")).unwrap();
        directory
    }

    fn repository_with_origin() -> TempDir {
        let repository = repository();
        git(
            repository.path(),
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/fixture/project.git",
            ],
        );
        repository
    }

    fn invocation_count(fake: &TempDir, prefix: &str) -> usize {
        fs::read_to_string(fake.path().join("invocations.log"))
            .unwrap_or_default()
            .lines()
            .filter(|line| line.starts_with(prefix))
            .count()
    }

    fn git(repository: &Path, args: &[&str]) {
        let output = Command::new("git")
            .current_dir(repository)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Bridge Test")
            .env("GIT_AUTHOR_EMAIL", "bridge@example.com")
            .env("GIT_COMMITTER_NAME", "Bridge Test")
            .env("GIT_COMMITTER_EMAIL", "bridge@example.com")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn repository() -> TempDir {
        let directory = tempfile::tempdir().unwrap();
        git(directory.path(), &["init", "-b", "main"]);
        fs::write(directory.path().join("README.md"), "fixture\n").unwrap();
        git(directory.path(), &["add", "README.md"]);
        git(directory.path(), &["commit", "-m", "fixture"]);
        directory
    }

    fn expected(owner: &str, name: &str) -> GithubRepository {
        GithubRepository {
            host: "github.com".into(),
            owner: owner.into(),
            name: name.into(),
        }
    }

    #[test]
    fn discovery_reports_available_for_an_authenticated_gh() {
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        assert_eq!(surface.availability(), GithubAvailability::Available);
    }

    #[test]
    fn discovery_reports_not_installed_without_gh() {
        let empty_path = tempfile::tempdir().unwrap();
        let surface = GithubSurface::discover_on_path(empty_path.path());
        assert_eq!(surface.availability(), GithubAvailability::NotInstalled);
        assert!(matches!(
            surface.require_binary(),
            Err(GithubSurfaceError::Unavailable {
                status: GithubAvailability::NotInstalled
            })
        ));
    }

    #[test]
    fn discovery_reports_signed_out_with_exact_remediation() {
        let fake = fake_gh(false, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        assert_eq!(
            surface.availability(),
            GithubAvailability::NotAuthenticated {
                remediation: "gh auth login".into()
            }
        );
    }

    #[test]
    fn connect_initializes_a_plain_folder_and_resolves_it() {
        let folder = tempfile::tempdir().unwrap();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        // The reported failure: a folder that was never a git repository.
        assert!(surface.resolve_repository(folder.path()).is_err());

        let connected = surface
            .connect_repository(folder.path(), "https://github.com/bridge/harness.git")
            .unwrap();
        assert!(connected.initialized);
        assert!(!connected.replaced_remote);
        assert_eq!(connected.repository, expected("bridge", "harness"));
        assert_eq!(
            surface.resolve_repository(folder.path()).unwrap(),
            expected("bridge", "harness")
        );
    }

    #[test]
    fn connect_never_repoints_an_ancestor_repository() {
        let outer = repository();
        git(
            outer.path(),
            &["remote", "add", "origin", "https://github.com/outer/project.git"],
        );
        let nested = outer.path().join("vendor/thing");
        std::fs::create_dir_all(&nested).unwrap();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());

        // `rev-parse --git-dir` walks up and would hand back the outer repo.
        let connected = surface
            .connect_repository(&nested, "https://github.com/inner/thing.git")
            .unwrap();
        assert!(connected.initialized);
        assert_eq!(connected.repository, expected("inner", "thing"));
        // The outer project keeps the remote it had.
        assert_eq!(
            surface.resolve_repository(outer.path()).unwrap(),
            expected("outer", "project")
        );
    }

    #[test]
    fn connect_repoints_an_existing_origin_without_reinitializing() {
        let repository = repository();
        git(
            repository.path(),
            &["remote", "add", "origin", "https://github.com/old/name.git"],
        );
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());

        let connected = surface
            .connect_repository(repository.path(), "git@github.com:new/name.git")
            .unwrap();
        assert!(!connected.initialized);
        assert!(connected.replaced_remote);
        assert_eq!(connected.repository, expected("new", "name"));
        // A stale cached resolution here would keep the pane on the old repo.
        assert_eq!(
            surface.resolve_repository(repository.path()).unwrap(),
            expected("new", "name")
        );
    }

    #[test]
    fn repository_resolution_follows_push_default_origin_order() {
        let repository = repository();
        git(
            repository.path(),
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/origin/project.git",
            ],
        );
        git(
            repository.path(),
            &[
                "remote",
                "add",
                "upstream",
                "git@github.com:push/project.git",
            ],
        );
        git(
            repository.path(),
            &["config", "branch.main.pushRemote", "upstream"],
        );
        let fake = fake_gh(true, Some("default/project"));
        let surface = GithubSurface::discover_on_path(fake.path());
        assert_eq!(
            surface.resolve_repository(repository.path()).unwrap(),
            expected("push", "project")
        );

        git(
            repository.path(),
            &["config", "--unset", "branch.main.pushRemote"],
        );
        // Within the TTL the resolution is cached; the explicit refresh path
        // is what makes a config change visible without waiting for expiry.
        surface.invalidate_repository(repository.path());
        assert_eq!(
            surface.resolve_repository(repository.path()).unwrap(),
            expected("default", "project")
        );

        let no_default = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(no_default.path());
        assert_eq!(
            surface.resolve_repository(repository.path()).unwrap(),
            expected("origin", "project")
        );
    }

    #[test]
    fn upstream_remote_is_used_when_no_push_remote_is_configured() {
        let repository = repository();
        git(
            repository.path(),
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/upstream/project.git",
            ],
        );
        git(
            repository.path(),
            &["config", "branch.main.remote", "origin"],
        );
        let fake = fake_gh(true, Some("default/project"));
        let surface = GithubSurface::discover_on_path(fake.path());
        assert_eq!(
            surface.resolve_repository(repository.path()).unwrap(),
            expected("upstream", "project")
        );
    }

    #[test]
    fn linked_worktree_resolves_like_its_parent() {
        let repository = repository();
        git(
            repository.path(),
            &[
                "remote",
                "add",
                "origin",
                "ssh://git@github.com/shared/project.git",
            ],
        );
        let worktree_root = tempfile::tempdir().unwrap();
        let worktree = worktree_root.path().join("linked");
        git(
            repository.path(),
            &[
                "worktree",
                "add",
                "-b",
                "linked",
                worktree.to_str().unwrap(),
            ],
        );
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        assert_eq!(
            surface.resolve_repository(repository.path()).unwrap(),
            surface.resolve_repository(&worktree).unwrap()
        );
    }

    #[test]
    fn remote_url_formats_are_normalized_without_accepting_local_paths() {
        assert_eq!(
            parse_remote_url("https://github.com/owner/repo.git"),
            Some(expected("owner", "repo"))
        );
        assert_eq!(
            parse_remote_url("git@github.com:owner/repo.git"),
            Some(expected("owner", "repo"))
        );
        assert_eq!(
            parse_remote_url("ssh://git@github.example.com/owner/repo.git")
                .unwrap()
                .selector(),
            "github.example.com/owner/repo"
        );
        assert_eq!(
            parse_remote_url("ssh://git@github.com:22/owner/repo.git"),
            Some(expected("owner", "repo"))
        );
        assert_eq!(parse_remote_url("../local/repo"), None);
        assert_eq!(parse_remote_url("file:///Users/fixture/repo"), None);
    }

    #[test]
    fn unavailable_reads_return_a_typed_error_before_repository_work() {
        let empty_path = tempfile::tempdir().unwrap();
        let surface = GithubSurface::discover_on_path(empty_path.path());
        let error = surface.list_prs(Path::new("/definitely/not/a/repository"));
        assert!(matches!(
            error,
            Err(GithubSurfaceError::Unavailable {
                status: GithubAvailability::NotInstalled
            })
        ));
    }

    #[test]
    fn list_prs_parses_every_interesting_state() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let pull_requests = surface.list_prs(repository.path()).unwrap();
        assert_eq!(pull_requests.len(), 5);
        assert_eq!(pull_requests[0].state, PullRequestState::Open);
        assert_eq!(pull_requests[0].review_decision, ReviewDecision::Approved);
        assert_eq!(pull_requests[0].checks.passed, 1);
        assert!(pull_requests[1].is_draft);
        assert_eq!(pull_requests[1].checks.in_progress, 1);
        assert_eq!(
            pull_requests[2].review_decision,
            ReviewDecision::ChangesRequested
        );
        assert_eq!(pull_requests[3].checks.failed, 1);
        assert_eq!(pull_requests[3].checks.passed, 1);
        assert_eq!(pull_requests[4].mergeability, Mergeability::Conflicting);
        assert_eq!(pull_requests[4].author, None);
    }

    #[test]
    fn pr_detail_parses_body_review_and_mergeability() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let detail = surface.pr_detail(repository.path(), 103).unwrap();
        assert_eq!(detail.summary.number, 103);
        assert_eq!(detail.base_branch, "main");
        assert_eq!(
            detail.summary.review_decision,
            ReviewDecision::ChangesRequested
        );
        assert_eq!(detail.summary.mergeability, Mergeability::Conflicting);
        assert!(detail.body.contains("typed GitHub surface"));
        assert_eq!(detail.comments[0].author.as_ref().unwrap().login, "maintainer");
        assert_eq!(detail.labels[0].name, "bug");
        assert_eq!((detail.additions, detail.deletions, detail.changed_files), (18, 4, 2));
        // Commits ride the same `pr view` read the pane already pays for.
        assert_eq!(detail.commits.len(), 2);
        assert_eq!(detail.commits[0].abbreviated_oid, "8f2a1c9");
        assert_eq!(detail.commits[0].message_headline, "fix(review): honour the requested changes");
        assert_eq!(detail.commits[0].authors[0].login, "review-author");
        // A commit GitHub cannot map to an account falls back to its git name
        // rather than rendering an unattributed row.
        assert_eq!(detail.commits[1].authors[0].login, "Local Committer");
    }

    #[test]
    fn a_failed_enrichment_degrades_to_the_base_list() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        // The rich read answers what GitHub answers on large repositories.
        fs::write(fake.path().join("pr-list-rich-fail"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        let pull_requests = surface.list_prs(repository.path()).unwrap();
        assert_eq!(pull_requests.len(), 5, "the list itself still loads");
        for pull_request in &pull_requests {
            assert_eq!(pull_request.review_decision, ReviewDecision::None);
            assert_eq!(pull_request.mergeability, Mergeability::Unknown);
            assert_eq!(pull_request.checks, CheckRollup::default());
        }
        assert_eq!(invocation_count(&fake, "pr list"), 2);
    }

    #[test]
    fn a_hung_gh_is_killed_and_reported_instead_of_blocking() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        fs::write(fake.path().join("hang"), "").unwrap();
        let mut surface = GithubSurface::discover_on_path(fake.path());
        surface.command_timeout = Duration::from_millis(200);
        let started = Instant::now();
        let error = surface.list_prs(repository.path()).unwrap_err();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the call returns at the deadline, not when the child feels like it"
        );
        match error {
            GithubSurfaceError::CommandFailed { operation, stderr } => {
                assert_eq!(operation, "pr list");
                assert!(stderr.contains("timed out"), "got: {stderr}");
            }
            other => panic!("expected CommandFailed, got {other:?}"),
        }
    }

    #[test]
    fn pr_files_parse_text_and_binary_changes() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let files = surface.pr_files(repository.path(), 103).unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].path, "src/githubSurface.ts");
        assert!(files[0].patch.as_deref().unwrap().contains("+new line"));
        assert_eq!(files[1].path, "assets/github.png");
        assert_eq!(files[1].patch, None, "binary files have no textual patch");
        assert!(invocations(&fake).contains(
            "api --paginate --slurp repos/fixture/project/pulls/103/files?per_page=100"
        ));
    }

    #[test]
    fn issues_and_repository_overview_are_typed() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());

        let issues = surface.list_issues(repository.path()).unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].state, IssueState::Open);
        assert_eq!(issues[0].labels[0].name, "enhancement");

        let detail = surface.issue_detail(repository.path(), 17).unwrap();
        assert!(detail.body.contains("<script>"));
        assert_eq!(detail.comments[0].body, "Issue comment");

        let overview = surface.repository_overview(repository.path()).unwrap();
        assert_eq!(overview.name_with_owner, "fixture/project");
        assert_eq!(overview.default_branch, "main");
        assert_eq!(overview.primary_language.as_deref(), Some("TypeScript"));
        assert_eq!((overview.open_issues, overview.open_pull_requests), (3, 2));
        assert_eq!(overview.labels.len(), 2);
    }

    #[test]
    fn label_actions_use_exact_argv_and_invalidate_reads() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.list_issues(repository.path()).unwrap();
        surface.issue_detail(repository.path(), 17).unwrap();

        surface.act(repository.path(), &GithubAction::Label {
            target: GithubTarget::Issue,
            number: 17,
            label: "bug".into(),
            operation: LabelOperation::Add,
        }).unwrap();
        surface.list_issues(repository.path()).unwrap();
        surface.issue_detail(repository.path(), 17).unwrap();
        assert!(invocations(&fake).contains(
            "issue edit 17 --repo fixture/project --add-label bug"
        ));
        assert_eq!(invocation_count(&fake, "issue list"), 2);
        assert_eq!(invocation_count(&fake, "issue view"), 2);

        surface.act(repository.path(), &GithubAction::Label {
            target: GithubTarget::PullRequest,
            number: 103,
            label: "bug".into(),
            operation: LabelOperation::Remove,
        }).unwrap();
        assert!(invocations(&fake).contains(
            "pr edit 103 --repo fixture/project --remove-label bug"
        ));
    }

    #[test]
    fn pr_checks_normalize_states_and_log_urls() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let checks = surface.pr_checks(repository.path(), 103).unwrap();
        assert_eq!(checks.len(), 3);
        let with = |conclusion| checks.iter().find(|check| check.conclusion == conclusion).unwrap();
        assert_eq!(with(None).status, CheckStatus::Queued);
        assert_eq!(with(Some(CheckConclusion::Success)).status, CheckStatus::Completed);
        assert_eq!(
            with(Some(CheckConclusion::Failure)).log_url,
            "https://github.com/fixture/project/actions/runs/3"
        );
        assert_eq!(
            invocation_count(&fake, "pr checks"),
            1,
            "a nonzero checks rollup exit still yielded valid JSON"
        );
    }

    #[test]
    fn pr_checks_on_a_branch_without_checks_are_an_empty_list() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        fs::write(fake.path().join("pr-checks-empty"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        assert_eq!(surface.pr_checks(repository.path(), 103).unwrap(), vec![]);
        assert_eq!(surface.pr_checks(repository.path(), 103).unwrap(), vec![]);
        assert_eq!(
            invocation_count(&fake, "pr checks"),
            1,
            "an empty checks result is cacheable"
        );
    }

    #[test]
    fn requested_checks_count_as_queued() {
        let raw = br#"[{"number":1,"title":"Requested","state":"OPEN","isDraft":false,"author":null,"headRefName":"requested","reviewDecision":"","mergeable":"UNKNOWN","mergeStateStatus":"UNKNOWN","statusCheckRollup":[{"__typename":"CheckRun","status":"REQUESTED","conclusion":""}],"url":"https://example.invalid"}]"#;
        let raw: Vec<RawPullRequestSummary> = parse_json("pull-request list", raw).unwrap();
        let summary = PullRequestSummary::try_from(raw.into_iter().next().unwrap()).unwrap();
        assert_eq!(summary.checks.queued, 1);
        assert_eq!(summary.checks.total, 1);
    }

    #[test]
    fn pr_review_threads_parse_comments_and_replies() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let threads = surface.pr_review_threads(repository.path(), 103).unwrap();
        assert_eq!(threads.len(), 2);
        assert_eq!(threads[0].path, "src/lib.rs");
        assert_eq!(threads[0].line, Some(42));
        assert!(!threads[0].is_resolved);
        assert_eq!(threads[0].comments.len(), 2);
        assert_eq!(
            threads[0].comments[1].reply_to_id.as_deref(),
            Some("PRRC_comment_1")
        );
        assert!(threads[1].is_resolved);
        assert!(threads[1].is_outdated);
    }

    #[test]
    fn pr_head_reads_fresh_head_and_base_shas() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let head = surface.pr_head(repository.path(), 103).unwrap();
        assert_eq!(head.repository, expected("fixture", "project"));
        assert_eq!(head.head_sha, "current-head-sha");
        assert_eq!(head.base_sha, None, "a missing base oid is absent, not empty");
        assert_eq!((head.head_ref.as_str(), head.base_ref.as_str()), ("fix/review", "main"));
        assert_eq!(head.author.as_deref(), Some("review-author"));
        surface.pr_head(repository.path(), 103).unwrap();
        let reads: Vec<String> = fs::read_to_string(fake.path().join("invocations.log"))
            .unwrap()
            .lines()
            .filter(|line| line.starts_with("pr view 103"))
            .map(String::from)
            .collect();
        assert_eq!(reads.len(), 2, "the head is never served from cache");
        assert!(reads[0].contains("headRefOid") && reads[0].contains("--repo fixture/project"), "{}", reads[0]);
    }

    #[test]
    fn malformed_or_partial_json_is_a_typed_error() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        fs::write(fake.path().join("pr-list-fixture"), "malformed.json").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        assert!(matches!(
            surface.list_prs(repository.path()),
            Err(GithubSurfaceError::MalformedResponse { .. })
        ));

        fs::write(fake.path().join("pr-list-fixture"), "partial.json").unwrap();
        assert!(matches!(
            surface.list_prs(repository.path()),
            Err(GithubSurfaceError::MalformedResponse { .. })
        ));
        assert_eq!(
            invocation_count(&fake, "pr list"),
            2,
            "failed reads must not enter the cache"
        );

        let unknown_state = br#"[{"number":1,"title":"Future","state":"FUTURE","isDraft":false,"author":null,"headRefName":"future","reviewDecision":"","mergeable":"UNKNOWN","mergeStateStatus":"UNKNOWN","statusCheckRollup":[],"url":"https://example.invalid"}]"#;
        let raw: Vec<RawPullRequestSummary> =
            parse_json("pull-request list", unknown_state).unwrap();
        assert!(matches!(
            PullRequestSummary::try_from(raw.into_iter().next().unwrap()),
            Err(GithubSurfaceError::MalformedResponse { .. })
        ));

        let null_thread =
            br#"{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[null]}}}}}"#;
        assert!(matches!(
            parse_json::<RawReviewThreadsEnvelope>("review threads", null_thread),
            Err(GithubSurfaceError::MalformedResponse { .. })
        ));
    }

    #[test]
    fn same_resource_is_spawned_once_inside_the_ttl() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let first = surface.list_prs(repository.path()).unwrap();
        let second = surface.list_prs(repository.path()).unwrap();
        assert_eq!(first, second);
        // One fresh load is two spawns: the cheap base list plus the bounded
        // rich enrichment.
        assert_eq!(invocation_count(&fake, "pr list"), 2);

        surface.pr_detail(repository.path(), 103).unwrap();
        assert_eq!(invocation_count(&fake, "pr view"), 1);
        assert_eq!(invocation_count(&fake, "pr list"), 2);

        let log = fs::read_to_string(fake.path().join("invocations.log")).unwrap();
        assert!(log.contains(&format!("--limit 100 --json {PR_LIST_BASE_FIELDS}")));
        assert!(log.contains(&format!("--limit {PR_ENRICH_LIMIT} --json {PR_LIST_FIELDS}")));
        assert!(log.contains(&format!("--json {PR_DETAIL_FIELDS}")));
    }

    #[test]
    fn list_prs_enrichment_is_bounded_for_interactive_loading() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());

        surface.list_prs(repository.path()).unwrap();

        let log = invocations(&fake);
        assert!(
            log.contains(&format!("--limit 100 --json {PR_LIST_BASE_FIELDS}")),
            "the complete cheap list must remain available"
        );
        assert!(
            log.contains(&format!("--limit 5 --json {PR_LIST_FIELDS}")),
            "rich CI and review fields must stay within the interactive budget"
        );
    }

    #[test]
    fn slow_interactive_enrichment_returns_the_base_list_at_its_deadline() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        fs::write(fake.path().join("pr-list-rich-slow"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());

        let started = Instant::now();
        let pull_requests = surface.list_prs(repository.path()).unwrap();

        assert!(
            started.elapsed() < Duration::from_secs(5),
            "slow enrichment must not make the pane look frozen"
        );
        assert_eq!(pull_requests.len(), 5, "the complete base fixture still loads");
        assert!(
            pull_requests
                .iter()
                .all(|pull_request| pull_request.checks == CheckRollup::default()),
            "timed-out enrichment degrades to honest not-fetched rollups"
        );
    }

    #[test]
    fn polling_prs_keep_the_previous_notification_coverage() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());

        surface.list_prs_for_polling(repository.path()).unwrap();

        let log = invocations(&fake);
        assert!(
            log.contains(&format!("--limit 25 --json {PR_LIST_FIELDS}")),
            "background CI polling must keep its previous 25-PR coverage"
        );
    }

    #[test]
    fn interactive_and_polling_pr_lists_have_independent_caches() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());

        surface.list_prs(repository.path()).unwrap();
        surface.list_prs_for_polling(repository.path()).unwrap();
        surface.list_prs(repository.path()).unwrap();
        surface.list_prs_for_polling(repository.path()).unwrap();

        let log = invocations(&fake);
        assert!(log.contains(&format!("--limit 5 --json {PR_LIST_FIELDS}")));
        assert!(log.contains(&format!("--limit 25 --json {PR_LIST_FIELDS}")));
        assert_eq!(
            invocation_count(&fake, "pr list"),
            3,
            "base, interactive-rich, and polling-rich reads cache independently"
        );
    }

    #[test]
    fn explicit_repository_refresh_bypasses_the_ttl_cache() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.list_prs(repository.path()).unwrap();
        surface.list_prs(repository.path()).unwrap();
        assert_eq!(invocation_count(&fake, "pr list"), 2);
        surface.invalidate_repository(repository.path());
        surface.list_prs(repository.path()).unwrap();
        assert_eq!(invocation_count(&fake, "pr list"), 4);
    }

    #[test]
    fn repository_resolution_is_cached_within_the_ttl() {
        // No origin remote: resolution falls through to
        // `gh repo set-default --view`, a logged fake invocation, so the
        // resolution cache is observable by invocation count.
        let repository = repository();
        let fake = fake_gh(true, Some("fixture/project"));
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.resolve_repository(repository.path()).unwrap();
        surface.resolve_repository(repository.path()).unwrap();
        assert_eq!(
            invocation_count(&fake, "repo set-default"),
            1,
            "the second resolution must come from the cache"
        );
    }

    #[test]
    fn an_expired_resolution_resolves_again() {
        let repository = repository();
        let fake = fake_gh(true, Some("fixture/project"));
        let mut surface = GithubSurface::discover_on_path(fake.path());
        surface.cache_ttl = Duration::ZERO;
        surface.resolve_repository(repository.path()).unwrap();
        surface.resolve_repository(repository.path()).unwrap();
        assert_eq!(invocation_count(&fake, "repo set-default"), 2);
    }

    #[test]
    fn explicit_repository_refresh_re_resolves_the_workspace() {
        let repository = repository();
        let fake = fake_gh(true, Some("fixture/project"));
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.resolve_repository(repository.path()).unwrap();
        surface.invalidate_repository(repository.path());
        assert_eq!(
            invocation_count(&fake, "repo set-default"),
            2,
            "invalidation drops the cached resolution and re-resolves fresh"
        );
        surface.resolve_repository(repository.path()).unwrap();
        assert_eq!(
            invocation_count(&fake, "repo set-default"),
            2,
            "the refreshed resolution is cached again"
        );
    }

    #[test]
    fn a_failed_resolution_is_never_cached() {
        let repository = repository(); // no origin remote
        let fake = fake_gh(true, None); // and no gh default repository
        let surface = GithubSurface::discover_on_path(fake.path());
        assert!(surface.resolve_repository(repository.path()).is_err());
        assert!(surface.resolve_repository(repository.path()).is_err());
        assert_eq!(
            invocation_count(&fake, "repo set-default"),
            2,
            "failed reads must not enter the cache"
        );
    }

    #[test]
    fn connect_repository_drops_the_cached_resolution() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let resolved = surface.resolve_repository(repository.path()).unwrap();
        assert_eq!(resolved, expected("fixture", "project"));
        surface
            .connect_repository(repository.path(), "https://github.com/fixture/other.git")
            .unwrap();
        let resolved = surface.resolve_repository(repository.path()).unwrap();
        assert_eq!(
            resolved,
            expected("fixture", "other"),
            "a reconnect must be visible immediately, not masked by the cache"
        );
    }

    /// Hold an actual resolution's completed subprocess result at the cache
    /// insertion boundary, so invalidation races are deterministic without sleeps.
    fn defer_resolution_completion<'a>(
        surface: &'a GithubSurface,
        workspace: &'a Path,
    ) -> impl FnOnce() + 'a {
        let (_, generation) = surface.resolution_snapshot(workspace);
        let repository = surface.resolve_repository_uncached(workspace).unwrap();
        move || surface.store_resolution(workspace, repository, generation)
    }

    #[test]
    fn an_in_flight_resolution_cannot_replace_an_explicit_refresh() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let complete_old_read = defer_resolution_completion(&surface, repository.path());
        git(repository.path(), &["remote", "set-url", "origin", "https://github.com/fixture/other.git"]);

        surface.invalidate_repository(repository.path());
        complete_old_read();

        assert_eq!(surface.resolve_repository(repository.path()).unwrap(), expected("fixture", "other"));
    }

    #[test]
    fn an_in_flight_resolution_cannot_replace_a_reconnect() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let complete_old_read = defer_resolution_completion(&surface, repository.path());

        let connected = surface.connect_repository(repository.path(), "https://github.com/fixture/other.git").unwrap();
        assert_eq!(connected.repository, expected("fixture", "other"));
        complete_old_read();

        assert_eq!(surface.resolve_repository(repository.path()).unwrap(), connected.repository);
    }

    #[test]
    fn writes_resolve_current_remotes_and_prevent_old_reads_from_restoring_them() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.resolve_repository(repository.path()).unwrap();
        let complete_old_read = defer_resolution_completion(&surface, repository.path());
        git(repository.path(), &["remote", "set-url", "origin", "https://github.com/fixture/other.git"]);

        surface.act(repository.path(), &GithubAction::Merge { number: 103, strategy: MergeStrategy::Squash, subject: None, body: None, delete_branch: None, admin: None }).unwrap();
        complete_old_read();
        assert_eq!(surface.resolve_repository(repository.path()).unwrap(), expected("fixture", "other"));
        assert!(invocations(&fake).contains("pr merge 103 --repo fixture/other --squash"));

        let complete_old_read = defer_resolution_completion(&surface, repository.path());
        git(repository.path(), &["remote", "set-url", "origin", "https://github.com/fixture/latest.git"]);
        surface.comment_on_pull_request(repository.path(), 103, "cursor review").unwrap();
        complete_old_read();
        assert_eq!(surface.resolve_repository(repository.path()).unwrap(), expected("fixture", "latest"));
        assert!(invocations(&fake).contains("pr comment 103 --repo fixture/latest --body cursor review"));
    }

    fn invocations(fake: &TempDir) -> String {
        fs::read_to_string(fake.path().join("invocations.log")).unwrap_or_default()
    }

    #[test]
    fn merge_config_reports_allowed_strategies_and_default() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let config = surface.merge_config(repository.path()).unwrap();
        assert_eq!(
            config.strategies,
            MergeStrategies {
                merge: true,
                squash: true,
                rebase: false,
            }
        );
        // Squash is allowed, so it is the preselected default.
        assert_eq!(config.default_strategy, MergeStrategy::Squash);
        assert!(invocations(&fake).contains("api repos/fixture/project"));
    }

    #[test]
    fn merge_config_refuses_a_repository_without_any_merge_strategy() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        fs::write(fake.path().join("no-merge-strategies"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        assert!(matches!(
            surface.merge_config(repository.path()),
            Err(GithubSurfaceError::MalformedResponse { resource: "repository settings", .. })
        ));
    }

    #[test]
    fn merge_sends_the_selected_strategy_flag() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        for strategy in [MergeStrategy::Merge, MergeStrategy::Squash, MergeStrategy::Rebase] {
            let message = surface
                .act(
                    repository.path(),
                    &GithubAction::Merge { number: 103, strategy, subject: None, body: None, delete_branch: None, admin: None },
                )
                .unwrap();
            assert!(message.contains("Merge requested for PR #103"));
        }
        let log = invocations(&fake);
        assert!(log.contains("pr merge 103 --repo fixture/project --merge"));
        assert!(log.contains("pr merge 103 --repo fixture/project --squash"));
        assert!(log.contains("pr merge 103 --repo fixture/project --rebase"));
    }

    #[test]
    fn merge_propagates_a_branch_protection_refusal_verbatim() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        // Steer the shim to refuse the merge the way branch protection would.
        fs::write(fake.path().join("pr-merge-blocked"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        let error = surface
            .act(
                repository.path(),
                &GithubAction::Merge {
                    number: 103,
                    strategy: MergeStrategy::Squash,
                    subject: None,
                    body: None,
                    delete_branch: None,
                    admin: None,
                },
            )
            .unwrap_err();
        match error {
            GithubSurfaceError::CommandFailed { operation, stderr } => {
                assert_eq!(operation, "pr merge");
                assert_eq!(
                    stderr,
                    "GraphQL: Branch protections: at least 1 approving review is required (mergePullRequest)"
                );
            }
            other => panic!("expected a verbatim command failure, got {other:?}"),
        }
        // The refusal is never retried: exactly one merge attempt was spawned.
        assert_eq!(invocation_count(&fake, "pr merge"), 1);
    }

    fn merge_action(admin: Option<bool>) -> GithubAction {
        GithubAction::Merge {
            number: 103,
            strategy: MergeStrategy::Squash,
            subject: None,
            body: None,
            delete_branch: None,
            admin,
        }
    }

    #[test]
    fn merge_with_admin_sends_the_admin_flag() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let message = surface.act(repository.path(), &merge_action(Some(true))).unwrap();
        assert_eq!(message, "Merge requested for PR #103 (squash), bypassing branch rules.");
        assert!(invocations(&fake).contains("pr merge 103 --repo fixture/project --squash --admin"));
    }

    #[test]
    fn merge_without_admin_omits_the_admin_flag() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        for admin in [None, Some(false)] {
            let message = surface.act(repository.path(), &merge_action(admin)).unwrap();
            assert_eq!(message, "Merge requested for PR #103 (squash).");
        }
        let log = invocations(&fake);
        assert_eq!(invocation_count(&fake, "pr merge"), 2);
        assert!(!log.contains("--admin"), "{log}");
    }

    #[test]
    fn merge_config_reports_whether_the_viewer_can_bypass() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        assert!(surface.merge_config(repository.path()).unwrap().viewer_can_bypass);

        let fake = fake_gh(true, None);
        fs::write(fake.path().join("no-admin"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        let config = surface.merge_config(repository.path()).unwrap();
        assert!(!config.viewer_can_bypass);
        // The strategies still come from the same read.
        assert_eq!(config.default_strategy, MergeStrategy::Squash);
    }

    #[test]
    fn merge_config_without_a_permissions_object_cannot_bypass() {
        let raw: RawRepositorySettings =
            serde_json::from_str(r#"{"allow_merge_commit":true,"allow_squash_merge":true,"allow_rebase_merge":false}"#).unwrap();
        assert!(raw.permissions.is_none());
    }

    #[test]
    fn admin_merge_succeeds_where_a_plain_merge_is_blocked() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        fs::write(fake.path().join("pr-merge-blocked"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        assert!(matches!(
            surface.act(repository.path(), &merge_action(None)),
            Err(GithubSurfaceError::CommandFailed { .. })
        ));
        surface.act(repository.path(), &merge_action(Some(true))).unwrap();
        assert_eq!(invocation_count(&fake, "pr merge"), 2);
    }

    #[test]
    fn a_conversation_comment_uses_pr_comment_argv_and_invalidates_the_pr() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.pr_detail(repository.path(), 103).unwrap();
        surface
            .comment_on_pull_request(repository.path(), 103, "cursor review")
            .unwrap();
        surface.pr_detail(repository.path(), 103).unwrap();
        assert!(invocations(&fake).contains(
            "pr comment 103 --repo fixture/project --body cursor review"
        ));
        assert_eq!(invocation_count(&fake, "pr view"), 2);
    }

    #[test]
    fn outgoing_comments_require_policy_and_return_the_created_receipt() {
        assert!(valid_comment_url("https://github.com/Explicit/Repository/issues/17#issuecomment-42", &expected("explicit", "repository"), 42, false));

        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let action = GithubAction::Comment { target: GithubTarget::Issue, number: 17, body: "literal `body` with $(text)\nand a newline".into() };
        fs::write(fake.path().join("comment-response.json"), r#"{"id":42,"html_url":"https://github.com/explicit/repository/issues/17#issuecomment-42"}"#).unwrap();
        let (receipt, _) = surface.post_outgoing("github.com", "explicit/repository", &action).unwrap();
        assert_eq!(receipt.remote_ref, "42");
        assert!(invocations(&fake).contains("api --hostname github.com --method POST repos/explicit/repository/issues/17/comments -f body=literal `body` with $(text)"));
        fs::write(fake.path().join("comment-response.json"), r#"{"id":42,"html_url":"https://github.com/other/repository/issues/17#issuecomment-42"}"#).unwrap();
        assert_eq!(surface.post_outgoing("github.com", "explicit/repository", &action).unwrap().0.remote_ref, "42");
        fs::write(fake.path().join("comment-response.json"), "{}").unwrap();
        assert!(surface.post_outgoing("github.com", "explicit/repository", &action).is_err());
        assert!(surface.post_outgoing("github.com", "../repository", &action).is_err());
        let reply = GithubAction::Reply { number: 17, comment_id: 8, body: "reply".into() };
        fs::write(fake.path().join("comment-response.json"), r#"{"id":43,"html_url":"https://github.com/explicit/repository/pull/17#discussion_r43"}"#).unwrap();
        assert_eq!(surface.post_outgoing("github.com", "explicit/repository", &reply).unwrap().0.remote_ref, "43");
        assert!(invocations(&fake).contains("repos/explicit/repository/pulls/17/comments/8/replies -f body=reply"));
    }

    #[test]
    fn outgoing_redirects_and_missing_links_still_record_a_successful_comment() {
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let action = GithubAction::Comment { target: GithubTarget::Issue, number: 17, body: "once".into() };
        let redirected = "https://github.com/transferred/renamed/issues/19#issuecomment-42";
        fs::write(fake.path().join("comment-response.json"), serde_json::json!({"id":42,"html_url":redirected}).to_string()).unwrap();
        let (receipt, warning) = surface.post_outgoing("github.com", "explicit/repository", &action).unwrap();
        assert_eq!(receipt.permalink, redirected);
        assert!(warning.is_none());
        for response in [r#"{"id":42}"#, r#"{"id":42,"html_url":"https://evil.test/x"}"#] {
            fs::write(fake.path().join("comment-response.json"), response).unwrap();
            let (receipt, warning) = surface.post_outgoing("github.com", "explicit/repository", &action).unwrap();
            assert_eq!(receipt.remote_ref, "42");
            assert_eq!(receipt.permalink, "https://github.com/explicit/repository/issues/17#issuecomment-42");
            assert!(warning.unwrap().contains("Comment sent"));
        }
        fs::write(fake.path().join("comment-response.json"), r#"{"id":43,"html_url":"https://github.enterprise.test/corp/api/issues/17#issuecomment-43"}"#).unwrap();
        let (receipt, _) = surface.post_outgoing("github.enterprise.test", "corp/api", &action).unwrap();
        assert!(receipt.permalink.starts_with("https://github.enterprise.test/"));
        assert!(invocations(&fake).contains("api --hostname github.enterprise.test --method POST repos/corp/api/issues/17/comments"));
    }

    #[test]
    fn an_outgoing_timeout_explicitly_requires_checking_before_retry() {
        let fake = fake_gh(true, None);
        let mut surface = GithubSurface::discover_on_path(fake.path());
        surface.command_timeout = Duration::from_millis(50);
        fs::write(fake.path().join("hang"), "").unwrap();
        let action = GithubAction::Comment { target: GithubTarget::Issue, number: 17, body: "once".into() };
        let error = surface.post_outgoing("github.com", "explicit/repository", &action).unwrap_err();
        assert!(error.to_string().contains("timed out"));
        assert_eq!(invocation_count(&fake, "api --hostname"), 1);
    }

    #[test]
    fn conversation_and_state_actions_build_the_gh_argv_for_each_target() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        for (action, expected) in [
            (
                GithubAction::Comment {
                    target: GithubTarget::PullRequest,
                    number: 103,
                    body: "looks good".into(),
                },
                "api --hostname github.com --method POST repos/fixture/project/issues/103/comments -f body=looks good",
            ),
            (
                GithubAction::Comment {
                    target: GithubTarget::Issue,
                    number: 17,
                    body: "on it".into(),
                },
                "api --hostname github.com --method POST repos/fixture/project/issues/17/comments -f body=on it",
            ),
            (
                GithubAction::SetState {
                    target: GithubTarget::PullRequest,
                    number: 103,
                    operation: StateOperation::Close,
                },
                "pr close 103 --repo fixture/project",
            ),
            (
                GithubAction::SetState {
                    target: GithubTarget::Issue,
                    number: 17,
                    operation: StateOperation::Reopen,
                },
                "issue reopen 17 --repo fixture/project",
            ),
            (GithubAction::Ready { number: 103 }, "pr ready 103 --repo fixture/project"),
        ] {
            surface.act(repository.path(), &action).unwrap();
            assert!(
                invocations(&fake).contains(expected),
                "expected {expected:?} in the invocation log"
            );
        }
    }

    #[test]
    fn a_state_change_invalidates_the_cached_views_of_its_target() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.pr_detail(repository.path(), 103).unwrap();
        surface.pr_detail(repository.path(), 103).unwrap();
        assert_eq!(invocation_count(&fake, "pr view"), 1, "the second read is cached");
        surface
            .act(
                repository.path(),
                &GithubAction::SetState {
                    target: GithubTarget::PullRequest,
                    number: 103,
                    operation: StateOperation::Close,
                },
            )
            .unwrap();
        surface.pr_detail(repository.path(), 103).unwrap();
        assert_eq!(invocation_count(&fake, "pr view"), 2, "the write dropped the cached view");
    }

    #[test]
    fn review_builds_the_correct_event_argv() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        // Approve with no body omits --body entirely.
        surface
            .act(
                repository.path(),
                &GithubAction::Review {
                    number: 103,
                    event: ReviewEvent::Approve,
                    body: String::new(),
                },
            )
            .unwrap();
        surface
            .act(
                repository.path(),
                &GithubAction::Review {
                    number: 103,
                    event: ReviewEvent::RequestChanges,
                    body: "please fix".into(),
                },
            )
            .unwrap();
        surface
            .act(
                repository.path(),
                &GithubAction::Review {
                    number: 103,
                    event: ReviewEvent::Comment,
                    body: "a note".into(),
                },
            )
            .unwrap();
        let log = invocations(&fake);
        assert!(log.contains("pr review 103 --repo fixture/project --approve\n"));
        assert!(!log.contains("--approve --body"));
        assert!(log.contains("pr review 103 --repo fixture/project --request-changes --body please fix"));
        assert!(log.contains("pr review 103 --repo fixture/project --comment --body a note"));
    }

    #[test]
    fn reply_posts_to_the_review_comment_replies_endpoint() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        surface
            .act(
                repository.path(),
                &GithubAction::Reply {
                    number: 103,
                    comment_id: 55,
                    body: "thanks".into(),
                },
            )
            .unwrap();
        let log = invocations(&fake);
        assert!(log.contains(
            "api --hostname github.com --method POST repos/fixture/project/pulls/103/comments/55/replies -f body=thanks"
        ));
    }

    #[test]
    fn reply_uses_workspace_hostname_for_github_enterprise() {
        let repository = repository();
        git(
            repository.path(),
            &[
                "remote",
                "add",
                "origin",
                "https://github.example.test/fixture/project.git",
            ],
        );
        let fake = fake_gh(true, None);
        fs::write(fake.path().join("allow-all"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        surface
            .act(
                repository.path(),
                &GithubAction::Reply {
                    number: 103,
                    comment_id: 55,
                    body: "thanks".into(),
                },
            )
            .unwrap();
        assert!(invocations(&fake).contains(
            "api --hostname github.example.test --method POST repos/fixture/project/pulls/103/comments/55/replies -f body=thanks"
        ));
    }

    #[test]
    fn completed_action_invalidates_all_cached_pull_request_resources() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.list_prs(repository.path()).unwrap();
        surface.list_prs_for_polling(repository.path()).unwrap();
        surface.pr_detail(repository.path(), 103).unwrap();
        surface.pr_checks(repository.path(), 103).unwrap();
        surface.pr_review_threads(repository.path(), 103).unwrap();

        surface
            .act(
                repository.path(),
                &GithubAction::Review {
                    number: 103,
                    event: ReviewEvent::Approve,
                    body: String::new(),
                },
            )
            .unwrap();

        surface.list_prs(repository.path()).unwrap();
        surface.list_prs_for_polling(repository.path()).unwrap();
        surface.pr_detail(repository.path(), 103).unwrap();
        surface.pr_checks(repository.path(), 103).unwrap();
        surface.pr_review_threads(repository.path(), 103).unwrap();
        assert_eq!(invocation_count(&fake, "pr list"), 6);
        assert_eq!(invocation_count(&fake, "pr view"), 2);
        assert_eq!(invocation_count(&fake, "pr checks"), 2);
        assert_eq!(invocation_count(&fake, "api graphql"), 2);
    }

    #[test]
    fn resolving_a_conversation_sends_the_thread_id_as_a_graphql_variable() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.pr_review_threads(repository.path(), 103).unwrap();

        let resolved = surface
            .act(
                repository.path(),
                &GithubAction::ResolveThread { number: 103, thread_id: "PRRT_kwDOabc-123".into(), resolved: true },
            )
            .unwrap();
        assert_eq!(resolved, "Resolved a conversation on PR #103.");
        let reopened = surface
            .act(
                repository.path(),
                &GithubAction::ResolveThread { number: 103, thread_id: "PRRT_kwDOabc-123".into(), resolved: false },
            )
            .unwrap();
        assert_eq!(reopened, "Reopened a conversation on PR #103.");
        let log = invocations(&fake);
        assert!(log.contains("resolveReviewThread(input:{threadId:$id}){thread{id,isResolved}}} -f id=PRRT_kwDOabc-123"), "{log}");
        assert!(log.contains("unresolveReviewThread(input:{threadId:$id}){thread{id,isResolved}}} -f id=PRRT_kwDOabc-123"), "{log}");

        // The write dropped the cached threads, so the next read asks again.
        let before = invocation_count(&fake, "api graphql");
        surface.pr_review_threads(repository.path(), 103).unwrap();
        assert_eq!(invocation_count(&fake, "api graphql"), before + 1);
    }

    #[test]
    fn a_forged_conversation_id_never_reaches_gh() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        for id in ["", "x\"}){evil", "id with space", "a;b"] {
            let refused = surface
                .act(
                    repository.path(),
                    &GithubAction::ResolveThread { number: 103, thread_id: id.into(), resolved: true },
                )
                .unwrap_err();
            assert!(refused.to_string().contains("not one GitHub issued"), "{refused}");
        }
        assert_eq!(invocation_count(&fake, "api graphql"), 0);
    }

    #[test]
    fn a_line_comment_is_anchored_to_the_current_head_commit() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let message = surface
            .act(
                repository.path(),
                &GithubAction::ReviewComment {
                    number: 103,
                    path: "src/lib.rs".into(),
                    line: 42,
                    side: DiffSide::Right,
                    body: "why this?".into(),
                },
            )
            .unwrap();
        assert_eq!(message, "Commented on src/lib.rs:42 in PR #103.");
        let log = invocations(&fake);
        assert!(
            log.contains("api --hostname github.com --method POST repos/fixture/project/pulls/103/comments -f body=why this? -f commit_id=current-head-sha -f path=src/lib.rs -F line=42 -f side=RIGHT"),
            "{log}"
        );

        let refused = surface
            .act(
                repository.path(),
                &GithubAction::ReviewComment { number: 103, path: " ".into(), line: 0, side: DiffSide::Left, body: "x".into() },
            )
            .unwrap_err();
        assert!(refused.to_string().contains("needs a file and a line"), "{refused}");
    }

    #[test]
    fn review_threads_carry_the_hunk_avatar_and_viewer_permissions() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let threads = surface.pr_review_threads(repository.path(), 103).unwrap();
        let thread = &threads[0];
        assert!(thread.viewer_can_resolve && thread.viewer_can_reply);
        assert!(!thread.viewer_can_unresolve);
        assert_eq!(thread.diff_hunk.as_deref(), Some("@@ -1,2 +1,3 @@\n fn main() {\n+    run();"));
        assert_eq!(
            thread.comments[0].author.as_ref().and_then(|author| author.avatar_url.as_deref()),
            Some("https://avatars.githubusercontent.com/u/1?v=4")
        );
    }

    #[test]
    fn media_is_fetched_only_from_github_and_the_token_stays_on_the_repository_host() {
        let access = |url: &str, host: &str| media_access(&reqwest::Url::parse(url).unwrap(), host);
        // The repository's own host and raw files may carry the token.
        assert_eq!(access("https://github.com/user-attachments/assets/abc", "github.com"), Some(true));
        assert_eq!(access("https://raw.githubusercontent.com/o/r/main/a.png", "github.com"), Some(true));
        assert_eq!(access("https://github.example.test/o/r/assets/1/abc", "github.example.test"), Some(true));
        // Storage and CDN hosts are reachable, without the token.
        assert_eq!(access("https://private-user-images.githubusercontent.com/1/a.png?jwt=x", "github.com"), Some(false));
        assert_eq!(access("https://camo.githubusercontent.com/abc", "github.com"), Some(false));
        assert_eq!(access("https://github-production-user-asset-6210df.s3.amazonaws.com/1/a.mp4?X-Amz-Signature=x", "github.com"), Some(false));
        assert_eq!(access("https://raw.githubusercontent.com/o/r/main/a.png", "github.example.test"), Some(false));
        // Everything else is not fetched at all.
        for url in [
            "http://github.com/user-attachments/assets/abc",
            "https://example.com/a.png",
            "https://githubusercontent.com.evil.test/a.png",
            "https://evilgithubusercontent.com/a.png",
            "https://someone-else.s3.amazonaws.com/a.png",
            "https://github-production-x.s3.amazonaws.com.evil.test/a.png",
            "https://user:pw@github.com/a.png",
            "https://github.com:8443/a.png",
            "https://127.0.0.1/a.png",
        ] {
            assert_eq!(access(url, "github.com"), None, "{url}");
        }
    }

    #[test]
    fn media_type_comes_from_the_bytes_and_refuses_markup() {
        assert_eq!(sniff_media_type(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
        assert_eq!(sniff_media_type(b"\xff\xd8\xff\xe0"), Some("image/jpeg"));
        assert_eq!(sniff_media_type(b"GIF89a...."), Some("image/gif"));
        assert_eq!(sniff_media_type(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff_media_type(b"\0\0\0\x20ftypisom...."), Some("video/mp4"));
        assert_eq!(sniff_media_type(b"\0\0\0\x14ftypqt  ...."), Some("video/quicktime"));
        assert_eq!(sniff_media_type(b"\x1a\x45\xdf\xa3...."), Some("video/webm"));
        assert_eq!(sniff_media_type(b"<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"), None);
        assert_eq!(sniff_media_type(b"<!doctype html><script>alert(1)</script>"), None);
        assert_eq!(sniff_media_type(b""), None);
    }

    #[test]
    fn restore_branch_only_recreates_the_pull_requests_own_head_branch() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let refused = surface
            .act(
                repository.path(),
                &GithubAction::RestoreBranch { number: 103, branch: "main".into() },
            )
            .unwrap_err();
        assert!(refused.to_string().contains("not the head branch of PR #103"), "{refused}");
        assert!(!invocations(&fake).contains("git/refs"), "a mismatched name never reaches the API");

        let message = surface
            .act(
                repository.path(),
                &GithubAction::RestoreBranch { number: 103, branch: "fix/review".into() },
            )
            .unwrap();
        assert_eq!(message, "Restored branch fix/review.");
        let log = invocations(&fake);
        assert!(log.contains("pr view 103 --repo fixture/project --json headRefName,headRefOid,isCrossRepository"));
        assert!(log.contains("repos/fixture/project/git/refs -f ref=refs/heads/fix/review -f sha=current-head-sha"), "{log}");
    }

    #[test]
    fn rerun_acts_only_on_failed_runs() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        let surface = GithubSurface::discover_on_path(fake.path());
        let message = surface
            .act(repository.path(), &GithubAction::Rerun { number: 103 })
            .unwrap();
        assert!(message.contains("Re-running 1 failed run"));
        let log = invocations(&fake);
        // Only the failed run (42) is re-run — the passing (43) and in-progress
        // (44) runs are left alone.
        assert!(log.contains("run rerun 42 --repo fixture/project --failed"));
        assert!(!log.contains("run rerun 43"));
        assert!(!log.contains("run rerun 44"));
        assert_eq!(invocation_count(&fake, "run rerun"), 1);
        assert!(log.contains("pr view 103 --repo fixture/project --json headRefOid"));
        assert!(log.contains("run list --repo fixture/project --commit current-head-sha"));
    }

    #[test]
    fn partial_rerun_failure_still_invalidates_cached_pull_request_resources() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        fs::write(fake.path().join("partial-rerun-failure"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        surface.list_prs(repository.path()).unwrap();
        surface.pr_detail(repository.path(), 103).unwrap();
        surface.pr_checks(repository.path(), 103).unwrap();
        surface.pr_review_threads(repository.path(), 103).unwrap();

        assert!(surface
            .act(repository.path(), &GithubAction::Rerun { number: 103 })
            .is_err());

        surface.list_prs(repository.path()).unwrap();
        surface.pr_detail(repository.path(), 103).unwrap();
        surface.pr_checks(repository.path(), 103).unwrap();
        surface.pr_review_threads(repository.path(), 103).unwrap();
        assert_eq!(invocation_count(&fake, "pr list"), 4);
        assert_eq!(invocation_count(&fake, "pr view"), 3);
        assert_eq!(invocation_count(&fake, "pr checks"), 2);
        assert_eq!(invocation_count(&fake, "api graphql"), 2);
    }

    #[test]
    fn rerun_with_no_failed_runs_spawns_no_rerun() {
        let repository = repository_with_origin();
        let fake = fake_gh(true, None);
        fs::write(fake.path().join("run-list-clean"), "").unwrap();
        let surface = GithubSurface::discover_on_path(fake.path());
        let message = surface
            .act(repository.path(), &GithubAction::Rerun { number: 103 })
            .unwrap();
        assert_eq!(message, "No failed runs to re-run.");
        assert_eq!(invocation_count(&fake, "run rerun"), 0);
    }

    /// Timing eval, not a correctness gate: measures what a pane open pays
    /// against a real checkout with a real, authenticated `gh`. Run with
    ///
    /// ```text
    /// BRIDGE_GITHUB_EVAL_WORKSPACE=/path/to/checkout \
    ///   cargo test -p bridge-core --lib eval_surface_open_latency -- --ignored --nocapture
    /// ```
    ///
    /// The first sequence is a cold open (empty caches); the second is the
    /// warm open a reader gets when they come back within the TTL. Without
    /// the env var the test does nothing, so ordinary `cargo test` runs stay
    /// hermetic.
    #[test]
    #[ignore = "measures a real gh against a real checkout; run with --ignored"]
    fn eval_surface_open_latency() {
        let workspace = match std::env::var("BRIDGE_GITHUB_EVAL_WORKSPACE") {
            Ok(path) if !path.is_empty() => PathBuf::from(path),
            _ => return,
        };
        let surface = GithubSurface::discover();
        assert_eq!(surface.availability(), GithubAvailability::Available, "the eval needs an authenticated gh");

        let open = |surface: &GithubSurface, label: &str| {
            let started = Instant::now();
            let repository = surface.resolve_repository(&workspace).expect("resolvable");
            let resolved = started.elapsed();
            let started = Instant::now();
            let _ = surface.list_prs(&workspace).expect("prs");
            let _ = surface.list_issues(&workspace).expect("issues");
            let _ = surface.repository_overview(&workspace).expect("overview");
            let lists = started.elapsed();
            println!("{label}: resolve {resolved:?} + lists {lists:?} = {:?}", resolved + lists);
            repository
        };

        open(&surface, "cold open (empty caches)");
        open(&surface, "warm open (within the TTL)");
    }

    #[test]
    fn issue_reads_parse_open_and_closed_issues() {
        let open = parse_issue_read(br#"{"number":988,"title":"One sidebar","body":"","state":"OPEN","stateReason":"","author":{"login":"a"},
            "labels":[],"comments":[],"createdAt":"2026-11-14T07:27:47Z","updatedAt":"2026-11-14T07:27:47Z","closedAt":null,
            "url":"https://github.com/o/r/issues/988","closedByPullRequestsReferences":[]}"#).unwrap();
        assert_eq!(open.detail.summary.state, IssueState::Open);
        assert_eq!((open.state_reason, open.closed_at, open.closed_by.len()), (None, None, 0));
        let closed = parse_issue_read(br#"{"number":987,"title":"Trails","body":"b","state":"CLOSED","stateReason":"COMPLETED","author":null,
            "labels":[{"name":"ux","color":"fff","description":""}],"comments":[{"id":"c1","author":{"login":"m"},"body":"lgtm","createdAt":"2026-11-14T08:00:00Z","url":"u"}],
            "createdAt":"2026-11-13T00:00:00Z","updatedAt":"2026-11-14T11:59:10Z","closedAt":"2026-11-14T11:59:10Z","url":"https://github.com/o/r/issues/987",
            "closedByPullRequestsReferences":[{"id":"x","number":993,"url":"https://github.com/o/r/pull/993"}]}"#).unwrap();
        assert_eq!(closed.state_reason.as_deref(), Some("COMPLETED"));
        assert_eq!(closed.closed_at.as_deref(), Some("2026-11-14T11:59:10Z"));
        assert_eq!(closed.closed_by, vec!["https://github.com/o/r/pull/993".to_owned()]);
        assert_eq!(closed.detail.comments.len(), 1);
        assert_eq!(closed.detail.summary.labels[0].name, "ux");
    }
}
