use crate::{completion, completion::RiskTier, policy, BridgeError};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
};

pub const CITIES: &[&str] = &[
    "Kyoto",
    "Lisbon",
    "Reykjavik",
    "Oslo",
    "Seoul",
    "Tallinn",
    "Nairobi",
    "Prague",
    "Jaipur",
    "Helsinki",
    "Medellin",
    "Valencia",
    "Taipei",
    "Dublin",
    "Zurich",
    "Austin",
    "Kigali",
    "Naples",
    "Vienna",
    "Busan",
];

pub fn validate_repo(path: &Path) -> Result<String, BridgeError> {
    let root = run(path, ["rev-parse", "--show-toplevel"])?;
    let canonical = std::fs::canonicalize(root.trim())?;
    if canonical != std::fs::canonicalize(path)? {
        return Err(BridgeError::Invalid(
            "Choose the repository root, not a subdirectory".into(),
        ));
    }
    Ok(canonical.to_string_lossy().to_string())
}
/// Current branch name for a repo, if resolvable and not detached.
pub fn current_branch(path: &Path) -> Option<String> {
    run(path, ["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty() && value != "HEAD")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBranches {
    pub current: Option<String>,
    pub branches: Vec<String>,
}

/// Local branches available to the workspace checkout. Remote-only refs are
/// intentionally excluded: choosing one would need explicit tracking-branch
/// creation rather than silently inventing local state.
pub fn list_branches(path: &Path) -> Result<WorkspaceBranches, BridgeError> {
    if !is_repository(path) {
        return Err(BridgeError::Invalid(
            "this workspace directory is not a Git repository".into(),
        ));
    }
    let mut branches = nonempty_lines(&run(
        path,
        ["for-each-ref", "--format=%(refname:short)", "refs/heads/"],
    )?);
    branches.sort();
    branches.dedup();
    Ok(WorkspaceBranches {
        current: current_branch(path),
        branches,
    })
}

/// Switch a clean, inactive workspace to an existing local branch. The branch
/// must come from Git's own ref list, which also prevents option injection.
pub fn checkout_branch(
    worktree: &Path,
    branch: &str,
    session_active: bool,
) -> Result<WorkspaceBranches, BridgeError> {
    ensure_inactive(session_active, "switch branches")?;
    if !is_repository(worktree) {
        return Err(BridgeError::Invalid(
            "this workspace directory is not a Git repository".into(),
        ));
    }
    ensure_clean(worktree, "switch branches")?;
    let available = list_branches(worktree)?;
    if !available.branches.iter().any(|candidate| candidate == branch) {
        return Err(BridgeError::Invalid(format!(
            "branch '{branch}' is not an existing local branch"
        )));
    }
    if available.current.as_deref() != Some(branch) {
        run(worktree, ["switch", "--", branch])?;
    }
    list_branches(worktree)
}

pub fn slug(value: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in value.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true
        }
    }
    out.trim_matches('-').chars().take(42).collect()
}
pub fn create_worktree(repo: &Path, path: &Path, branch: &str) -> Result<(), BridgeError> {
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p)?;
    }
    run(
        repo,
        [
            "worktree",
            "add",
            "-b",
            branch,
            &path.to_string_lossy(),
            "HEAD",
        ],
    )?;
    Ok(())
}

pub fn remove_worktree(repo: &Path, path: &Path) -> Result<(), BridgeError> {
    run(repo, ["worktree", "remove", &path.to_string_lossy()])?;
    Ok(())
}

pub fn fetch_branch(repo: &Path, remote: &str, branch: &str) -> Result<(), BridgeError> {
    run(
        repo,
        [
            "fetch",
            "--quiet",
            remote,
            &format!("+refs/heads/{branch}:refs/remotes/{remote}/{branch}"),
        ],
    )?;
    Ok(())
}

/// Add a worktree on an already-fetched branch — the PR-checkout shape, unlike
/// [`create_worktree`] which cuts a *new* branch from HEAD. Reuses the local
/// branch when one exists (git itself refuses if it is checked out elsewhere,
/// which is exactly the isolation we want to keep); otherwise creates it
/// tracking `remote/branch`.
pub fn create_worktree_on_branch(
    repo: &Path,
    path: &Path,
    branch: &str,
    remote: &str,
) -> Result<(), BridgeError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let local = format!("refs/heads/{branch}");
    if run(repo, ["show-ref", "--verify", "--quiet", &local]).is_ok() {
        run(repo, ["worktree", "add", &path.to_string_lossy(), branch])?;
    } else {
        run(
            repo,
            [
                "worktree",
                "add",
                "--track",
                "-b",
                branch,
                &path.to_string_lossy(),
                &format!("{remote}/{branch}"),
            ],
        )?;
    }
    Ok(())
}

// --- review checkouts --------------------------------------------------------
//
// A review job reads a pull request's head in a detached checkout of its own:
// fetched into Bridge's ref namespace, never onto a local branch, so the
// person's checkout and branches are never touched.

/// How long a fetch may take. A first fetch of a large pull request can move a
/// lot of objects; every other git call keeps the 30 s default.
const FETCH_DEADLINE: std::time::Duration = std::time::Duration::from_secs(300);

/// Fetch `source` from `remote` into the local ref `destination` (forced), and
/// return the commit it now names. Touches no branch and no working tree.
pub fn fetch_ref(repo: &Path, remote: &str, source: &str, destination: &str) -> Result<String, BridgeError> {
    let refspec = format!("+{source}:{destination}");
    let output = command_output_deadline(
        git_command(repo).args(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, &refspec]),
        FETCH_DEADLINE,
    )?;
    if !output.status.success() {
        return Err(BridgeError::Git(String::from_utf8_lossy(&output.stderr).trim().into()));
    }
    resolve_commit(repo, destination)
}

/// How much history a deepening fetch adds to a shallow clone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Deepen {
    By(u32),
    /// Fetch everything: the clone stops being shallow.
    Unshallow,
}

/// Fetch several refspecs at once, deepening a shallow clone's history for
/// them. Touches no branch and no working tree.
pub fn fetch_deepening(repo: &Path, remote: &str, refspecs: &[String], deepen: Deepen) -> Result<(), BridgeError> {
    let depth = match deepen {
        Deepen::By(commits) => format!("--deepen={commits}"),
        Deepen::Unshallow => "--unshallow".to_owned(),
    };
    let mut command = git_command(repo);
    command.args(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", &depth, remote]).args(refspecs);
    let output = command_output_deadline(&mut command, FETCH_DEADLINE)?;
    if !output.status.success() {
        return Err(BridgeError::Git(String::from_utf8_lossy(&output.stderr).trim().into()));
    }
    Ok(())
}

/// Whether the repository is a shallow clone.
pub fn is_shallow(repo: &Path) -> bool {
    run(repo, ["rev-parse", "--is-shallow-repository"]).is_ok_and(|answer| answer.trim() == "true")
}

/// Every ref under `prefix` (for example `refs/bridge/reviews/abc-`).
pub fn refs_with_prefix(repo: &Path, prefix: &str) -> Result<Vec<String>, BridgeError> {
    // for-each-ref matches whole path components, so list the parent and
    // filter by the full prefix.
    let parent = prefix.rsplit_once('/').map_or(prefix, |(parent, _)| parent);
    Ok(run(repo, ["for-each-ref", "--format=%(refname)", parent])?
        .lines()
        .map(str::trim)
        .filter(|name| name.starts_with(prefix))
        .map(str::to_owned)
        .collect())
}

/// Delete a ref if it exists.
pub fn delete_ref(repo: &Path, name: &str) -> Result<(), BridgeError> {
    if resolve_commit(repo, name).is_err() {
        return Ok(());
    }
    run(repo, ["update-ref", "-d", name])?;
    Ok(())
}

/// Every remote and the URL it fetches from.
pub fn remote_urls(repo: &Path) -> Result<Vec<(String, String)>, BridgeError> {
    let mut remotes = Vec::new();
    for name in run(repo, ["remote"])?.lines().map(str::trim).filter(|name| !name.is_empty()) {
        if let Ok(url) = run(repo, ["remote", "get-url", name]) {
            remotes.push((name.to_owned(), url.trim().to_owned()));
        }
    }
    Ok(remotes)
}

/// The commit a revision names, or an error when it names none.
pub fn resolve_commit(repo: &Path, revision: &str) -> Result<String, BridgeError> {
    Ok(run(repo, ["rev-parse", "--verify", "--quiet", &format!("{revision}^{{commit}}")])?.trim().to_owned())
}

/// The best common ancestor of two commits.
pub fn merge_base(repo: &Path, left: &str, right: &str) -> Result<String, BridgeError> {
    Ok(run(repo, ["merge-base", left, right])?.trim().to_owned())
}

/// A checkout of `commit` with no branch: `git worktree add --detach`.
pub fn add_detached_worktree(repo: &Path, path: &Path, commit: &str) -> Result<(), BridgeError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    run(repo, ["worktree", "add", "--detach", "--quiet", &path.to_string_lossy(), commit])?;
    Ok(())
}

/// Remove a checkout Bridge owns even when it holds changes, and its
/// registration with it.
pub fn force_remove_worktree(repo: &Path, path: &Path) -> Result<(), BridgeError> {
    run(repo, ["worktree", "remove", "--force", &path.to_string_lossy()])?;
    Ok(())
}

/// One changed path between two commits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffFile {
    pub path: String,
    /// The path before a rename or copy.
    pub previous_path: Option<String>,
    /// `added`, `modified`, `deleted`, `renamed`, `copied` or `typechange`.
    pub status: &'static str,
    /// `None` for a binary file.
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
}

fn diff_status(code: &str) -> &'static str {
    match code.chars().next() {
        Some('A') => "added",
        Some('D') => "deleted",
        Some('R') => "renamed",
        Some('C') => "copied",
        Some('T') => "typechange",
        _ => "modified",
    }
}

/// Every changed path from `from` to `to`, in the order `git diff` prints
/// them, with rename detection on, as [`diff_patch`] uses.
pub fn diff_files(repo: &Path, from: &str, to: &str) -> Result<Vec<DiffFile>, BridgeError> {
    let names = run_bytes(repo, ["diff", "-M", "--no-ext-diff", "--name-status", "-z", from, to])?;
    let stats = run_bytes(repo, ["diff", "-M", "--no-ext-diff", "--numstat", "-z", from, to])?;
    let mut files = Vec::new();
    let mut fields = names.split(|byte| *byte == 0).map(|field| String::from_utf8_lossy(field).into_owned());
    while let Some(code) = fields.next() {
        if code.is_empty() {
            continue;
        }
        let status = diff_status(&code);
        let (previous_path, path) = if matches!(status, "renamed" | "copied") {
            (fields.next(), fields.next().unwrap_or_default())
        } else {
            (None, fields.next().unwrap_or_default())
        };
        files.push(DiffFile { path, previous_path, status, additions: None, deletions: None });
    }
    // numstat -z: "<add>\t<del>\t<path>\0", or for a rename
    // "<add>\t<del>\t\0<old>\0<new>\0". Same order as name-status.
    let mut records = stats.split(|byte| *byte == 0).map(|field| String::from_utf8_lossy(field).into_owned());
    let mut index = 0;
    while let Some(record) = records.next() {
        if record.is_empty() {
            continue;
        }
        let mut parts = record.splitn(3, '\t');
        let additions = parts.next().and_then(|count| count.parse().ok());
        let deletions = parts.next().and_then(|count| count.parse().ok());
        if parts.next().is_some_and(str::is_empty) {
            // A rename: the two paths follow as their own fields.
            records.next();
            records.next();
        }
        if let Some(file) = files.get_mut(index) {
            file.additions = additions;
            file.deletions = deletions;
        }
        index += 1;
    }
    Ok(files)
}

/// The patch from `from` to `to`, read up to `limit` bytes. The flag is true
/// when there was more.
pub fn diff_patch(repo: &Path, from: &str, to: &str, limit: usize) -> Result<(Vec<u8>, bool), BridgeError> {
    let output = run_bounded_bytes(
        repo,
        ["diff", "-M", "--no-color", "--no-ext-diff", "--no-textconv", from, to],
        limit,
        &[0],
    )?;
    Ok((output.stdout, output.truncated))
}

/// One entry of `git worktree list --porcelain`. `prunable` is git's own
/// verdict that the registration outlived its directory — the state a
/// reconcile pass exists to clear.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitWorktreeEntry {
    pub path: PathBuf,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub bare: bool,
    pub detached: bool,
    pub prunable: bool,
}

/// Every worktree git knows about for this repository, main worktree included.
/// The inventory needs git's own answer rather than a directory walk: a
/// registration can outlive its directory, and a directory can outlive its
/// registration, and only the two together say which.
pub fn list_worktrees(repo: &Path) -> Result<Vec<GitWorktreeEntry>, BridgeError> {
    let output = run(repo, ["worktree", "list", "--porcelain"])?;
    let mut entries = Vec::new();
    let mut current: Option<GitWorktreeEntry> = None;
    for line in output.lines() {
        let line = line.trim_end();
        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(entry) = current.take() {
                entries.push(entry);
            }
            current = Some(GitWorktreeEntry {
                path: PathBuf::from(path),
                head: None,
                branch: None,
                bare: false,
                detached: false,
                prunable: false,
            });
            continue;
        }
        let Some(entry) = current.as_mut() else {
            continue;
        };
        if let Some(head) = line.strip_prefix("HEAD ") {
            entry.head = Some(head.to_owned());
        } else if let Some(branch) = line.strip_prefix("branch ") {
            entry.branch = Some(branch.trim_start_matches("refs/heads/").to_owned());
        } else if line == "bare" {
            entry.bare = true;
        } else if line == "detached" {
            entry.detached = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            entry.prunable = true;
        }
    }
    if let Some(entry) = current.take() {
        entries.push(entry);
    }
    Ok(entries)
}

/// Clear registrations whose directories are gone. Safe by construction: git
/// prunes administrative state only, and only where the checkout it named no
/// longer exists.
pub fn prune_worktrees(repo: &Path) -> Result<(), BridgeError> {
    run(repo, ["worktree", "prune"])?;
    Ok(())
}

/// The main checkout backing a linked worktree — where `git worktree remove`
/// and `git worktree prune` have to run. Derived from the common git dir, so it
/// holds for a path that is itself a linked worktree.
pub fn main_worktree_root(path: &Path) -> Option<PathBuf> {
    let common = run(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).ok()?;
    let common = PathBuf::from(common.trim());
    if common.as_os_str().is_empty() {
        return None;
    }
    // `<root>/.git` for a normal checkout; a bare repo has no working root.
    common
        .parent()
        .filter(|_| common.file_name().is_some_and(|name| name == ".git"))
        .map(Path::to_path_buf)
}

/// The repository a linked worktree belongs to, read straight from its `.git`
/// pointer file rather than by asking git.
///
/// This is the fallback for a checkout whose administrative directory has been
/// pruned out from under it: every git command in it fails, but the pointer
/// file still names where it came from. Without this such a checkout has no
/// attributable repository at all, so it would not count against any budget and
/// a storage view could not say which repository it belongs to.
pub fn linked_worktree_repo_root(worktree: &Path) -> Option<PathBuf> {
    let pointer = std::fs::read_to_string(worktree.join(".git")).ok()?;
    let gitdir = pointer
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))?
        .trim();
    // `<repo>/.git/worktrees/<name>` — walk back up to `<repo>`.
    let admin = Path::new(gitdir);
    let git_dir = admin.parent()?.parent()?;
    if git_dir.file_name()? != ".git" {
        return None;
    }
    git_dir.parent().map(Path::to_path_buf)
}

/// HEAD of a checkout, when it resolves at all.
pub fn head_commit(worktree: &Path) -> Option<String> {
    run(worktree, ["rev-parse", "HEAD"])
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// When `rev` was committed (committer time), if it resolves.
pub fn commit_time(repo: &Path, rev: &str) -> Option<chrono::DateTime<Utc>> {
    run(repo, ["log", "-1", "--format=%ct", rev])
        .ok()
        .and_then(|value| value.trim().parse::<i64>().ok())
        .and_then(|seconds| chrono::DateTime::from_timestamp(seconds, 0))
}

/// The top of the working tree that contains `path`, when it is in one.
pub fn checkout_root(path: &Path) -> Option<PathBuf> {
    run(path, ["rev-parse", "--show-toplevel"])
        .ok()
        .map(|value| PathBuf::from(value.trim()))
        .filter(|value| !value.as_os_str().is_empty())
}

/// The commit a branch points at, if the branch exists.
pub fn branch_commit(repo: &Path, branch: &str) -> Option<String> {
    run(repo, ["rev-parse", "--verify", &format!("refs/heads/{branch}")])
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// Whether every commit on `branch` is already reachable from `target`.
pub fn branch_is_contained_in(
    repo: &Path,
    branch: &str,
    target: &str,
) -> Result<bool, BridgeError> {
    is_ancestor(repo, branch, target)
}

/// Delete a branch ref, refusing anything not already merged.
///
/// `-d`, never `-D`: git's own refusal to drop an unmerged branch is the last
/// line of defence behind the containment check callers make first, and a
/// forced delete would discard commits that exist nowhere else.
pub fn delete_merged_branch(repo: &Path, branch: &str) -> Result<(), BridgeError> {
    run(repo, ["branch", "-d", branch])?;
    Ok(())
}

/// Commits in this checkout that are not reachable from `base`. Zero means
/// nothing would be lost by discarding the checkout — the precise question a
/// reclaim decision turns on, answered without consulting any remote.
pub fn commits_ahead_of(worktree: &Path, base: &str) -> Result<i64, BridgeError> {
    let range = format!("{base}..HEAD");
    run(worktree, ["rev-list", "--count", range.as_str()])?
        .trim()
        .parse::<i64>()
        .map_err(|error| BridgeError::Git(format!("could not count commits past {base}: {error}")))
}

/// Whether any remote-tracking ref contains this commit — the question that
/// separates "recoverable from the remote" from "exists only on this disk".
pub fn remote_refs_contain(worktree: &Path, commit: &str) -> Result<bool, BridgeError> {
    let output = run(
        worktree,
        ["branch", "--remotes", "--contains", commit, "--format=%(refname)"],
    )?;
    Ok(!output.trim().is_empty())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckpoint {
    pub session_id: String,
    pub forest_entry_id: String,
    pub commit: String,
    pub branch: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveWriter {
    pub session_id: String,
    pub owned_paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerWorktree {
    pub session_id: String,
    pub branch: String,
    pub path: PathBuf,
    pub owned_paths: Vec<String>,
    pub base_commit: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerChangeSet {
    pub base_commit: String,
    pub worker_commit: String,
    pub commits: Vec<String>,
    pub changed_paths: Vec<String>,
    pub patch: String,
}

/// Hard bounds for the Changes-tab snapshot. The response is an interactive
/// review aid, not an archive format: callers receive explicit truncation
/// metadata and can open the underlying file when a patch exceeds the budget.
pub const MAX_WORKSPACE_CHANGE_FILES: usize = 100;
pub const MAX_WORKSPACE_PATCH_BYTES: usize = 64 * 1024;
pub const MAX_WORKSPACE_TOTAL_PATCH_BYTES: usize = 512 * 1024;
const MAX_WORKSPACE_METADATA_BYTES: usize = 2 * 1024 * 1024;
const MAX_GIT_ERROR_BYTES: usize = 64 * 1024;
/// SHA-1 empty-tree OID, used only as a last-resort fallback: an
/// `--object-format=sha256` repository has no object with this name, so an
/// unborn-HEAD diff against it fails. [`empty_tree_oid`] computes the
/// object-format-correct OID instead.
const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// The empty tree's OID for `worktree`'s object format (SHA-1 or SHA-256), so
/// diffing an unborn HEAD against it doesn't fail in a SHA-256 repository.
fn empty_tree_oid(worktree: &Path) -> String {
    run(worktree, ["hash-object", "-t", "tree", "/dev/null"])
        .map(|value| value.trim().to_owned())
        .unwrap_or_else(|_| EMPTY_TREE_OID.to_owned())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceRepositoryState {
    Normal,
    Unborn,
    NotGit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    ModeOnly,
}

/// One file's working-tree diff against `HEAD`, with the importance signal an
/// importance-first review UI needs to triage it without opening every file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
    /// Lockfiles, generated output, vendored trees: real changes, low review
    /// signal. A UI may collapse these by default, but never omit them.
    pub low_signal: bool,
}

/// The workspace's uncommitted changeset: every path that differs from
/// `HEAD`, tracked or not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChangeset {
    pub base_commit: Option<String>,
    pub repository_state: WorkspaceRepositoryState,
    pub files: Vec<WorkspaceFileChange>,
    /// Exact when present. `None` means Git metadata itself exceeded its bound,
    /// so `files.len()` is only a lower bound.
    pub total_files: Option<usize>,
    pub files_truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntegrationResult {
    Integrated,
    AlreadyIntegrated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceOperation {
    ConversationBranchOnly,
    ConversationBranchWithChildWorktree,
    RestoreRecordedGitCheckpoint,
    ExtractWorkerChanges,
}

impl WorkspaceOperation {
    pub fn mutates_filesystem(self) -> bool {
        matches!(
            self,
            Self::ConversationBranchWithChildWorktree | Self::RestoreRecordedGitCheckpoint
        )
    }
}

/// Marks the explicit conversation-only operation. This deliberately performs no
/// repository lookup or filesystem operation.
pub fn branch_conversation_only() -> WorkspaceOperation {
    WorkspaceOperation::ConversationBranchOnly
}

pub fn owned_paths_overlap(left: &[String], right: &[String]) -> Result<bool, BridgeError> {
    policy::owned_path_sets_overlap(left, right).map_err(BridgeError::Invalid)
}

pub fn authorize_disjoint_writer(
    requested_paths: &[String],
    active_writers: &[ActiveWriter],
) -> Result<(), BridgeError> {
    policy::normalize_owned_paths(requested_paths).map_err(BridgeError::Invalid)?;
    for writer in active_writers {
        if owned_paths_overlap(requested_paths, &writer.owned_paths)? {
            return Err(BridgeError::Invalid(format!(
                "owned paths overlap active writer session {}",
                writer.session_id
            )));
        }
    }
    Ok(())
}

pub fn worker_worktree_path(
    namespace_root: &Path,
    task_worktree: &Path,
    session_id: &str,
) -> Result<PathBuf, BridgeError> {
    let task = task_worktree
        .file_name()
        .and_then(|value| value.to_str())
        .map(slug)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| BridgeError::Invalid("task worktree needs a safe name".into()))?;
    let worker = slug(session_id);
    if worker.is_empty() {
        return Err(BridgeError::Invalid(
            "worker session needs a safe identifier".into(),
        ));
    }
    Ok(namespace_root.join(task).join(worker))
}

pub fn create_child_worktree(
    task_worktree: &Path,
    namespace_root: &Path,
    session_id: &str,
    branch: &str,
    requested_paths: &[String],
    active_writers: &[ActiveWriter],
) -> Result<WorkerWorktree, BridgeError> {
    authorize_disjoint_writer(requested_paths, active_writers)?;
    if branch.trim().is_empty() || branch.starts_with('-') {
        return Err(BridgeError::Invalid("worker branch is invalid".into()));
    }
    let path = worker_worktree_path(namespace_root, task_worktree, session_id)?;
    if path.exists() {
        return Err(BridgeError::Invalid(format!(
            "worker worktree already exists: {}",
            path.display()
        )));
    }
    let base_commit = run(task_worktree, ["rev-parse", "HEAD"])?.trim().to_owned();
    create_worktree(task_worktree, &path, branch)?;
    Ok(WorkerWorktree {
        session_id: session_id.to_owned(),
        branch: branch.to_owned(),
        path,
        owned_paths: policy::normalize_owned_paths(requested_paths)
            .map_err(BridgeError::Invalid)?,
        base_commit,
    })
}

/// How far a checkout has drifted from the branch it is meant to build on.
///
/// This is *not* the same question as `RepositoryDivergence`, which compares a
/// conversation entry's saved local stamp with the current local tree: both sides
/// of that comparison can be months behind the default branch and still look
/// "aligned". This measures the checkout against the best available fetched ref
/// for the default branch, and reports how stale that ref itself is, so an
/// offline stale ref is never presented as current truth.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseBranchDivergence {
    /// The ref compared against, e.g. `origin/main`. `None` when the repository
    /// has no upstream or default branch to compare with.
    pub base_ref: Option<String>,
    pub base_commit: Option<String>,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    /// Age of the compared ref's newest commit, in seconds. A large value means
    /// the local copy of the base branch is itself stale.
    pub ref_age_seconds: Option<i64>,
    pub fetch_attempted: bool,
    pub fetched: bool,
    pub dirty: bool,
    /// Why no comparison was possible, when `base_ref` is `None`.
    pub unavailable_reason: Option<String>,
    /// Commits ahead of the default branch "Verify these changes" measures
    /// from ([`default_base_divergence`]), which skips the branch's own remote
    /// copy. Filled only by the Work pane's read; `None` when no default branch
    /// resolves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_base_ahead: Option<i64>,
}

impl BaseBranchDivergence {
    /// How far behind is far enough to be worth interrupting for. One or two
    /// commits behind is normal; dozens means the work is being done against
    /// code nobody else is running.
    pub const WARN_BEHIND: i64 = 20;

    pub fn should_warn(&self) -> bool {
        self.base_ref.is_some() && self.behind >= Self::WARN_BEHIND
    }

    pub fn summary(&self) -> String {
        let Some(base_ref) = &self.base_ref else {
            return self
                .unavailable_reason
                .clone()
                .unwrap_or_else(|| "no base branch could be resolved".into());
        };
        let mut summary = format!(
            "this workspace is {} commit(s) behind and {} ahead of {base_ref}",
            self.behind, self.ahead
        );
        match (self.fetch_attempted, self.fetched) {
            (true, true) => summary.push_str(", measured against a freshly fetched ref"),
            (true, false) => summary.push_str(
                ", measured against the last fetched ref because fetching failed (possibly offline)",
            ),
            (false, _) => summary.push_str(", measured against the last fetched ref"),
        }
        if let Some(age) = self.ref_age_seconds {
            summary.push_str(&format!(
                "; that ref's newest commit is {} day(s) old",
                age / 86_400
            ));
        }
        summary
    }
}

/// Measure `worktree` against its default/upstream branch.
///
/// `allow_fetch` controls whether a network fetch is attempted; when it fails or
/// is skipped, the comparison still happens against the last fetched ref and says
/// so. This never mutates the working tree.
pub fn base_branch_divergence(worktree: &Path, allow_fetch: bool) -> BaseBranchDivergence {
    divergence_against(worktree, allow_fetch, resolve_base_ref)
}

/// Measure `worktree` against the branch its work will merge into, for a
/// person's "Verify these changes". Unlike [`base_branch_divergence`], an
/// upstream that is only this branch's own copy on the remote is skipped: after
/// `git push -u` that copy holds the same commits, so measuring against it would
/// hide everything already pushed. Never fetches.
pub fn default_base_divergence(worktree: &Path) -> BaseBranchDivergence {
    divergence_against(worktree, false, resolve_default_base_ref)
}

fn divergence_against(
    worktree: &Path,
    allow_fetch: bool,
    resolve: fn(&Path) -> Option<String>,
) -> BaseBranchDivergence {
    let unavailable = |reason: &str| BaseBranchDivergence {
        base_ref: None,
        base_commit: None,
        head: None,
        branch: None,
        ahead: 0,
        behind: 0,
        ref_age_seconds: None,
        fetch_attempted: false,
        fetched: false,
        dirty: false,
        unavailable_reason: Some(reason.to_owned()),
        default_base_ahead: None,
    };
    let Ok(head) = run(worktree, ["rev-parse", "HEAD"]) else {
        return unavailable("the workspace has no resolvable Git HEAD");
    };
    let head = head.trim().to_owned();
    let dirty = run(worktree, ["status", "--porcelain"])
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    let branch = current_branch(worktree);
    let (fetch_attempted, fetched) = if allow_fetch {
        (true, run(worktree, ["fetch", "--quiet"]).is_ok())
    } else {
        (false, false)
    };
    let Some(base_ref) = resolve(worktree) else {
        let mut result = unavailable("no upstream or default branch ref is available to compare against; fetch the remote or set an upstream");
        result.head = Some(head);
        result.branch = branch;
        result.dirty = dirty;
        result.fetch_attempted = fetch_attempted;
        result.fetched = fetched;
        return result;
    };
    let base_commit = run(worktree, ["rev-parse", base_ref.as_str()])
        .ok()
        .map(|value| value.trim().to_owned());
    let range = format!("{base_ref}...HEAD");
    let (behind, ahead) = run(
        worktree,
        ["rev-list", "--left-right", "--count", range.as_str()],
    )
    .ok()
    .and_then(|counts| {
        let mut parts = counts.split_whitespace();
        Some((
            parts.next()?.parse::<i64>().ok()?,
            parts.next()?.parse::<i64>().ok()?,
        ))
    })
    .unwrap_or((0, 0));
    let ref_age_seconds = run(worktree, ["log", "-1", "--format=%ct", base_ref.as_str()])
        .ok()
        .and_then(|value| value.trim().parse::<i64>().ok())
        .map(|committed| (Utc::now().timestamp() - committed).max(0));
    BaseBranchDivergence {
        base_ref: Some(base_ref),
        base_commit,
        head: Some(head),
        branch,
        ahead,
        behind,
        ref_age_seconds,
        fetch_attempted,
        fetched,
        dirty,
        unavailable_reason: None,
        default_base_ahead: None,
    }
}

/// The "refresh" half of the stale-base choice: fast-forward the workspace onto
/// its base ref.
///
/// Deliberately conservative. A dirty tree, an active session, or any history
/// that is not a pure fast-forward is refused with an explanation instead of
/// rebased or reset — losing uncommitted work to a background warning would be
/// far worse than staying behind.
pub fn fast_forward_to_base(
    worktree: &Path,
    session_active: bool,
) -> Result<BaseBranchDivergence, BridgeError> {
    fast_forward_to_base_fetching(worktree, session_active, true)
}

/// Same as [`fast_forward_to_base`], but `allow_fetch` controls whether this
/// call hits the network. Callers that already fetched outside a workspace
/// lock should pass `false`.
pub fn fast_forward_to_base_fetching(
    worktree: &Path,
    session_active: bool,
    allow_fetch: bool,
) -> Result<BaseBranchDivergence, BridgeError> {
    ensure_inactive(session_active, "refresh the workspace")?;
    if !is_repository(worktree) {
        // Before ensure_clean, whose raw git stderr ("fatal: not a git
        // repository…") is the error a user should never have to read. The
        // workspace the board described is gone or was never a checkout.
        return Err(BridgeError::Invalid(
            "this workspace directory is not a Git repository, so there is nothing to refresh. Re-create the workspace from its repository, or remove it from Work.".into(),
        ));
    }
    ensure_clean(worktree, "refresh the workspace")?;
    let divergence = base_branch_divergence(worktree, allow_fetch);
    let Some(base_ref) = divergence.base_ref.clone() else {
        return Err(BridgeError::Invalid(
            divergence
                .unavailable_reason
                .unwrap_or_else(|| "no base branch could be resolved".into()),
        ));
    };
    if divergence.behind == 0 {
        return Ok(divergence);
    }
    if divergence.ahead > 0 {
        return Err(BridgeError::Invalid(format!(
            "this workspace has {} local commit(s) that {base_ref} does not, so it cannot be fast-forwarded. Rebase or merge deliberately instead.",
            divergence.ahead
        )));
    }
    run(worktree, ["merge", "--ff-only", base_ref.as_str()])?;
    Ok(base_branch_divergence(worktree, false))
}

/// Best available ref for "the branch this work should build on": the tracked
/// upstream first, then the remote's advertised default branch, then a local
/// conventional default. Only refs that actually exist are returned.
fn resolve_base_ref(worktree: &Path) -> Option<String> {
    let exists = |candidate: &str| {
        run(worktree, ["rev-parse", "--verify", "--quiet", candidate])
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    };
    let upstream = run(worktree, ["rev-parse", "--abbrev-ref", "@{upstream}"])
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    if let Some(upstream) = upstream.filter(|candidate| exists(candidate)) {
        return Some(upstream);
    }
    let remote_head = run(
        worktree,
        ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .ok()
    .map(|value| value.trim().to_owned())
    .filter(|value| !value.is_empty());
    if let Some(remote_head) = remote_head.filter(|candidate| exists(candidate)) {
        return Some(remote_head);
    }
    ["origin/main", "origin/master", "main", "master"]
        .into_iter()
        .find(|candidate| exists(candidate))
        .map(str::to_owned)
}

/// [`resolve_base_ref`] without the branch's own remote copy: an upstream named
/// `<remote>/<current branch>` is where this branch was pushed, not what it
/// builds on. Any other upstream (a branch tracking `origin/main`, say) is kept.
///
/// After the upstream, every remote is asked (`origin` first, then the rest by
/// name): its advertised `HEAD`, then `<remote>/<name>` for the configured
/// `init.defaultBranch`, `main` and `master`. A remote-tracking ref always wins
/// over a local branch; local branches of those names come last.
fn resolve_default_base_ref(worktree: &Path) -> Option<String> {
    let exists = |candidate: &str| {
        run(worktree, ["rev-parse", "--verify", "--quiet", candidate])
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    };
    let branch = current_branch(worktree);
    let own_copy = |upstream: &str| {
        branch.as_deref().is_some_and(|branch| {
            upstream
                .split_once('/')
                .is_some_and(|(_, name)| name == branch)
        })
    };
    let upstream = run(worktree, ["rev-parse", "--abbrev-ref", "@{upstream}"])
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty() && !own_copy(value));
    if let Some(upstream) = upstream.filter(|candidate| exists(candidate)) {
        return Some(upstream);
    }
    let mut remotes = run(worktree, ["remote"])
        .map(|value| value.lines().map(|line| line.trim().to_owned()).filter(|line| !line.is_empty()).collect::<Vec<_>>())
        .unwrap_or_default();
    remotes.sort_by_key(|remote| (remote != "origin", remote.clone()));
    for remote in &remotes {
        let head = format!("refs/remotes/{remote}/HEAD");
        let advertised = run(worktree, ["symbolic-ref", "--short", head.as_str()])
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        if let Some(advertised) = advertised.filter(|candidate| exists(candidate)) {
            return Some(advertised);
        }
    }
    let configured = run(worktree, ["config", "--get", "init.defaultBranch"])
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let mut names = configured.into_iter().collect::<Vec<_>>();
    for name in ["main", "master"] {
        if !names.iter().any(|known| known == name) {
            names.push(name.to_owned());
        }
    }
    remotes
        .iter()
        .flat_map(|remote| names.iter().map(move |name| format!("{remote}/{name}")))
        .chain(names.iter().cloned())
        .find(|candidate| exists(candidate))
}

/// What the repository actually shows for a worker's checkout: the revision it
/// produced, what it is relative to, and every path it touched — committed or
/// still dirty. This is derived from Git, never from what a worker claimed.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryEvidence {
    pub head: String,
    pub branch: Option<String>,
    pub base_commit: Option<String>,
    pub commits: Vec<String>,
    pub committed_paths: Vec<String>,
    pub dirty_paths: Vec<String>,
    pub files_changed: i64,
    pub insertions: i64,
    pub deletions: i64,
}

impl RepositoryEvidence {
    /// Union of committed and uncommitted paths, sorted and deduplicated.
    pub fn changed_paths(&self) -> Vec<String> {
        let mut paths = self.committed_paths.clone();
        paths.extend(self.dirty_paths.iter().cloned());
        paths.sort();
        paths.dedup();
        paths
    }

    /// True when Git shows no change at all: no commits past the base and a
    /// clean tree. A `completed` write-mode result with empty evidence is a
    /// claim the repository does not support.
    pub fn is_empty(&self) -> bool {
        self.commits.is_empty() && self.dirty_paths.is_empty() && self.committed_paths.is_empty()
    }

    pub fn dirty(&self) -> bool {
        !self.dirty_paths.is_empty()
    }

    pub fn diffstat(&self) -> String {
        format!(
            "{} file(s) changed, {} insertion(s), {} deletion(s)",
            self.files_changed, self.insertions, self.deletions
        )
    }
}

/// Derive [`RepositoryEvidence`] for a checkout. `base_commit` is the revision
/// the worker started from; when known, commits and the diffstat cover
/// `base..HEAD` plus the working tree, so committed work is not invisible.
pub fn derive_repository_evidence(
    worktree: &Path,
    base_commit: Option<&str>,
) -> Result<RepositoryEvidence, BridgeError> {
    let head = run(worktree, ["rev-parse", "HEAD"])?.trim().to_owned();
    // `--untracked-files=all` matters: the default collapses a new directory to
    // `src/`, which is neither a path the worker reported nor one the owned-path
    // lease can be checked against file by file.
    let dirty_paths = porcelain_paths(&run(
        worktree,
        [
            "-c",
            "core.quotePath=false",
            "status",
            "--porcelain",
            "--untracked-files=all",
        ],
    )?);
    let base = base_commit
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .filter(|value| commit_exists(worktree, value))
        .map(str::to_owned);
    let (commits, committed_paths) = match base.as_deref() {
        Some(base) if base != head => {
            let range = format!("{base}..{head}");
            (
                nonempty_lines(&run(worktree, ["rev-list", "--reverse", range.as_str()])?),
                nonempty_lines(&run(
                    worktree,
                    [
                        "-c",
                        "core.quotePath=false",
                        "diff",
                        "--name-only",
                        range.as_str(),
                    ],
                )?),
            )
        }
        _ => (Vec::new(), Vec::new()),
    };
    // Numstat against the base when known, otherwise against HEAD, so the
    // diffstat matches the same range the paths came from.
    let numstat = run(
        worktree,
        ["diff", "--numstat", base.as_deref().unwrap_or("HEAD")],
    )?;
    let mut insertions = 0;
    let mut deletions = 0;
    let mut files = 0;
    for line in numstat.lines().filter(|line| !line.trim().is_empty()) {
        let columns: Vec<_> = line.split('\t').collect();
        if columns.len() > 1 {
            files += 1;
            insertions += columns[0].parse::<i64>().unwrap_or(0);
            deletions += columns[1].parse::<i64>().unwrap_or(0);
        }
    }
    let mut evidence = RepositoryEvidence {
        head,
        branch: current_branch(worktree),
        base_commit: base,
        commits,
        committed_paths,
        dirty_paths,
        files_changed: files,
        insertions,
        deletions,
    };
    // Untracked files never appear in `git diff --numstat`; count them so the
    // file total matches the path list callers compare against `filesChanged`.
    let counted = evidence.changed_paths().len() as i64;
    evidence.files_changed = evidence.files_changed.max(counted);
    Ok(evidence)
}

fn commit_exists(worktree: &Path, commit: &str) -> bool {
    run(
        worktree,
        ["cat-file", "-e", &format!("{commit}^{{commit}}")],
    )
    .is_ok()
}

/// Paths from `git status --porcelain`, including the destination half of a
/// rename (`R old -> new`).
fn porcelain_paths(porcelain: &str) -> Vec<String> {
    let mut paths = porcelain
        .lines()
        .filter(|line| line.len() > 3)
        .map(|line| {
            let path = line[3..].trim();
            path.rsplit(" -> ").next().unwrap_or(path).trim()
        })
        .map(|path| path.trim_matches('"').to_owned())
        .filter(|path| !path.is_empty())
        .collect::<Vec<_>>();
    paths.sort();
    paths.dedup();
    paths
}

pub fn record_clean_checkpoint(
    worktree: &Path,
    session_id: &str,
    forest_entry_id: &str,
) -> Result<GitCheckpoint, BridgeError> {
    if session_id.trim().is_empty() || forest_entry_id.trim().is_empty() {
        return Err(BridgeError::Invalid(
            "checkpoint requires session and forest entry identifiers".into(),
        ));
    }
    ensure_clean(worktree, "record Git checkpoint")?;
    Ok(GitCheckpoint {
        session_id: session_id.to_owned(),
        forest_entry_id: forest_entry_id.to_owned(),
        commit: run(worktree, ["rev-parse", "HEAD"])?.trim().to_owned(),
        branch: run(worktree, ["branch", "--show-current"])?
            .trim()
            .to_owned(),
        created_at: Utc::now().to_rfc3339(),
    })
}

pub fn extract_worker_changes(
    task_worktree: &Path,
    worker_worktree: &Path,
) -> Result<WorkerChangeSet, BridgeError> {
    ensure_clean(worker_worktree, "extract worker changes")?;
    let task_commit = run(task_worktree, ["rev-parse", "HEAD"])?.trim().to_owned();
    let worker_commit = run(worker_worktree, ["rev-parse", "HEAD"])?
        .trim()
        .to_owned();
    let base_commit = run(
        task_worktree,
        ["merge-base", task_commit.as_str(), worker_commit.as_str()],
    )?
    .trim()
    .to_owned();
    let range = format!("{base_commit}..{worker_commit}");
    let commits = nonempty_lines(&run(
        task_worktree,
        ["rev-list", "--reverse", range.as_str()],
    )?);
    let changed_paths = nonempty_lines(&run(
        task_worktree,
        ["diff", "--name-only", range.as_str()],
    )?);
    let patch = run(task_worktree, ["diff", "--binary", range.as_str()])?;
    Ok(WorkerChangeSet {
        base_commit,
        worker_commit,
        commits,
        changed_paths,
        patch,
    })
}

/// Commit whatever the worker left uncommitted onto its own branch, so its work
/// can be integrated. A coding harness routinely edits without committing, and
/// `integrate_worker_changes` requires a clean worker tree — without this, the
/// normal case would be permanently unadoptable and the only exit would be
/// discarding verified work. Returns the new commit, or `None` if already clean.
pub fn commit_worker_worktree(
    worker_worktree: &Path,
    message: &str,
) -> Result<Option<String>, BridgeError> {
    if run(worker_worktree, ["status", "--porcelain"])?
        .trim()
        .is_empty()
    {
        return Ok(None);
    }
    run(worker_worktree, ["add", "--all", "."])?;
    // `--no-verify` keeps a repository hook from blocking adoption of work the
    // user has already chosen to keep; the checks that matter are the completion
    // gate's, which ran against this same tree.
    run(
        worker_worktree,
        ["commit", "--no-verify", "--no-gpg-sign", "-m", message],
    )?;
    Ok(Some(
        run(worker_worktree, ["rev-parse", "HEAD"])?
            .trim()
            .to_owned(),
    ))
}

/// Would integrating this worker be a pure fast-forward? True when the task
/// worktree's HEAD is already an ancestor of the worker's commit, i.e. the task
/// branch has not advanced since the worker branched.
pub fn integration_is_fast_forward(
    task_worktree: &Path,
    worker_worktree: &Path,
) -> Result<bool, BridgeError> {
    let worker_commit = run(worker_worktree, ["rev-parse", "HEAD"])?
        .trim()
        .to_owned();
    let task_commit = run(task_worktree, ["rev-parse", "HEAD"])?.trim().to_owned();
    is_ancestor(task_worktree, &task_commit, &worker_commit)
}

pub fn integrate_worker_changes(
    task_worktree: &Path,
    worker_worktree: &Path,
    task_has_active_session: bool,
) -> Result<IntegrationResult, BridgeError> {
    ensure_inactive(task_has_active_session, "integrate worker changes")?;
    ensure_clean(task_worktree, "integrate worker changes")?;
    ensure_clean(worker_worktree, "integrate worker changes")?;
    let worker_commit = run(worker_worktree, ["rev-parse", "HEAD"])?
        .trim()
        .to_owned();
    if is_ancestor(task_worktree, &worker_commit, "HEAD")? {
        return Ok(IntegrationResult::AlreadyIntegrated);
    }
    match command_output_deadline(
        git_command(task_worktree).args(["merge", "--no-ff", "--no-edit", worker_commit.as_str()]),
        git_deadline_or(task_worktree, MERGE_DEADLINE),
    ) {
        Ok(output) if output.status.success() => Ok(IntegrationResult::Integrated),
        other => {
            let _ = command_output_deadline(
                git_command(task_worktree).args(["merge", "--abort"]),
                git_deadline_or(task_worktree, MERGE_DEADLINE),
            );
            match other {
                Ok(output) => Err(BridgeError::Git(format!(
                    "worker integration failed and was aborted: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ))),
                Err(error) => Err(error),
            }
        }
    }
}

pub(crate) fn is_ancestor(worktree: &Path, ancestor: &str, descendant: &str) -> Result<bool, BridgeError> {
    let output = command_output_deadline(
        git_command(worktree).args(["merge-base", "--is-ancestor", ancestor, descendant]),
        git_deadline(worktree),
    )?;
    match output.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(BridgeError::Git(format!(
            "could not compare commits: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))),
    }
}

pub fn restore_recorded_checkpoint(
    task_worktree: &Path,
    checkpoint: &GitCheckpoint,
    task_has_active_session: bool,
) -> Result<(), BridgeError> {
    ensure_inactive(task_has_active_session, "restore Git checkpoint")?;
    ensure_clean(task_worktree, "restore Git checkpoint")?;
    let object = format!("{}^{{commit}}", checkpoint.commit);
    run(task_worktree, ["cat-file", "-e", object.as_str()])?;
    run(
        task_worktree,
        [
            "restore",
            "--source",
            checkpoint.commit.as_str(),
            "--staged",
            "--worktree",
            "--",
            ".",
        ],
    )?;
    Ok(())
}

pub fn safe_remove_worker_worktree(
    repo: &Path,
    worker_worktree: &Path,
    worker_session_active: bool,
) -> Result<(), BridgeError> {
    ensure_inactive(worker_session_active, "remove worker worktree")?;
    ensure_clean(worker_worktree, "remove worker worktree")?;
    remove_worktree(repo, worker_worktree)
}

/// Remove a worktree a person chose to delete despite what it holds:
/// uncommitted changes, or commits that exist nowhere else. The inactive
/// check is not optional here — a worktree a live session still owns is never
/// something a "force" flag may touch, only the dirty-tree guard is skipped.
pub fn force_remove_worker_worktree(
    repo: &Path,
    worker_worktree: &Path,
    worker_session_active: bool,
) -> Result<(), BridgeError> {
    ensure_inactive(worker_session_active, "remove worker worktree")?;
    run(
        repo,
        ["worktree", "remove", "--force", &worker_worktree.to_string_lossy()],
    )?;
    Ok(())
}

fn ensure_inactive(active: bool, operation: &str) -> Result<(), BridgeError> {
    if active {
        return Err(BridgeError::Invalid(format!(
            "cannot {operation} while a session is active"
        )));
    }
    Ok(())
}

/// Whether git recognizes the directory as a repository at all — the cheapest
/// question to answer before any operation that would otherwise fail with raw
/// stderr deep in its first command.
pub(crate) fn is_repository(path: &Path) -> bool {
    run(path, ["rev-parse", "--git-dir"]).is_ok()
}

/// Whether a worktree has any uncommitted change, tracked or not — the same
/// question [`ensure_clean`] asks, as a value instead of a refusal. Callers that
/// must classify several worktrees *before* mutating any of them need the answer
/// without the error, so a refusal can name every problem at once and leave the
/// filesystem untouched.
pub fn worktree_is_dirty(worktree: &Path) -> Result<bool, BridgeError> {
    Ok(!run(worktree, ["status", "--porcelain"])?.trim().is_empty())
}

fn ensure_clean(worktree: &Path, operation: &str) -> Result<(), BridgeError> {
    if !run(worktree, ["status", "--porcelain"])?.trim().is_empty() {
        return Err(BridgeError::Invalid(format!(
            "cannot {operation} with a dirty worktree"
        )));
    }
    Ok(())
}

fn nonempty_lines(value: &str) -> Vec<String> {
    value
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}
/// The workspace's uncommitted changeset — every path that differs from
/// `HEAD`, tracked or not — with per-file importance for an importance-first
/// review UI. Working-tree diff vs `HEAD`, the same scope [`stats`] covers.
pub fn workspace_changeset(path: &Path) -> Result<WorkspaceChangeset, BridgeError> {
    if !is_repository(path) {
        return Ok(WorkspaceChangeset {
            base_commit: None,
            repository_state: WorkspaceRepositoryState::NotGit,
            files: Vec::new(),
            total_files: Some(0),
            files_truncated: false,
        });
    }

    let base_commit = run(path, ["rev-parse", "--verify", "HEAD"])
        .ok()
        .map(|value| value.trim().to_owned());
    let repository_state = if base_commit.is_some() {
        WorkspaceRepositoryState::Normal
    } else {
        WorkspaceRepositoryState::Unborn
    };
    let computed_empty_tree;
    let base = match base_commit.as_deref() {
        Some(base) => base,
        None => {
            computed_empty_tree = empty_tree_oid(path);
            &computed_empty_tree
        }
    };

    // Both metadata streams are NUL-delimited. Git's quoted line format cannot
    // represent tabs/newlines/backslashes without a second decoding pass, and
    // feeding that display spelling back to Git targets the wrong path.
    let raw = run_bounded_bytes(
        path,
        [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--raw",
            "-z",
            "--find-renames",
            base,
        ],
        MAX_WORKSPACE_METADATA_BYTES,
        &[0],
    )?;
    let numstat = run_bounded_bytes(
        path,
        [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--numstat",
            "-z",
            "--find-renames",
            base,
        ],
        MAX_WORKSPACE_METADATA_BYTES,
        &[0],
    )?;
    let porcelain = run_bounded_bytes(
        path,
        ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        MAX_WORKSPACE_METADATA_BYTES,
        &[0],
    )?;

    let mut descriptors = parse_raw_changes(complete_nul_records(&raw));
    let stats = parse_numstat(complete_nul_records(&numstat));
    for descriptor in &mut descriptors {
        if let Some((additions, deletions, binary)) = stats.get(&descriptor.path) {
            descriptor.additions = *additions;
            descriptor.deletions = *deletions;
            descriptor.binary = *binary;
        }
    }

    let mut seen: HashSet<String> = descriptors
        .iter()
        .map(|descriptor| descriptor.path.clone())
        .collect();
    for file_path in parse_untracked_paths(complete_nul_records(&porcelain)) {
        if !file_path.is_empty() && seen.insert(file_path.clone()) {
            let (additions, binary) = inspect_untracked_file(path, &file_path);
            descriptors.push(ChangeDescriptor {
                path: file_path,
                previous_path: None,
                change_kind: WorkspaceChangeKind::Added,
                additions,
                deletions: 0,
                binary,
            });
        }
    }

    // Apply the row budget after importance ranking so a generated tree cannot
    // push auth/policy/migration changes out of the transported review window.
    descriptors.sort_by(|left, right| {
        risk_rank(completion::risk_tier_for_path(&left.path))
            .cmp(&risk_rank(completion::risk_tier_for_path(&right.path)))
            .then_with(|| left.path.cmp(&right.path))
    });
    let metadata_truncated = raw.truncated || numstat.truncated || porcelain.truncated;
    let total_files = (!metadata_truncated).then_some(descriptors.len());
    let files_truncated = metadata_truncated || descriptors.len() > MAX_WORKSPACE_CHANGE_FILES;

    let mut remaining_patch_bytes = MAX_WORKSPACE_TOTAL_PATCH_BYTES;
    let mut files = Vec::new();
    for mut descriptor in descriptors.into_iter().take(MAX_WORKSPACE_CHANGE_FILES) {
        let patch_budget = remaining_patch_bytes.min(MAX_WORKSPACE_PATCH_BYTES);
        let (patch, patch_truncated) = if descriptor.binary {
            (String::new(), false)
        } else if descriptor.change_kind == WorkspaceChangeKind::Added
            && descriptor.previous_path.is_none()
        {
            untracked_file_patch(path, &descriptor.path, patch_budget)
        } else {
            tracked_file_patch(
                path,
                base,
                &descriptor.path,
                descriptor.previous_path.as_deref(),
                patch_budget,
            )?
        };
        if descriptor.change_kind == WorkspaceChangeKind::Modified
            && descriptor.additions == 0
            && descriptor.deletions == 0
            && patch.lines().any(|line| line.starts_with("old mode "))
        {
            descriptor.change_kind = WorkspaceChangeKind::ModeOnly;
        }
        remaining_patch_bytes = remaining_patch_bytes.saturating_sub(patch.len());
        files.push(workspace_file_change(descriptor, patch, patch_truncated));
    }
    // Preserve the longstanding stable wire order. The frontend applies the
    // visible importance sort, while pre-cap selection above ensures the
    // bounded response still contains the highest-risk paths.
    files.sort_by(|left, right| left.path.cmp(&right.path));

    Ok(WorkspaceChangeset {
        base_commit,
        repository_state,
        files,
        total_files,
        files_truncated,
    })
}

/// The changeset between two snapshot trees, keeping only the paths `keep`
/// accepts, in the shape the Changes pane already renders, so a chat's own
/// changes and the folder's uncommitted ones read the same way.
///
/// Gitlinks are ignored: a nested repository snapshotted inside the tree is
/// another checkout, not this chat's edit. Without `include_patches` only the
/// counts are computed, which is what a badge polls for.
pub(crate) fn tree_changeset(
    repo: &Path,
    from: &str,
    to: &str,
    keep: &dyn Fn(&str) -> bool,
    include_patches: bool,
) -> Result<(WorkspaceChangeset, (i64, i64)), BridgeError> {
    let diff = |format: &'static str| {
        run_bounded_bytes(
            repo,
            [
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=all",
                format,
                "-z",
                "--find-renames",
                from,
                to,
            ],
            MAX_WORKSPACE_METADATA_BYTES,
            &[0],
        )
    };
    let raw = diff("--raw")?;
    let numstat = diff("--numstat")?;
    let stats = parse_numstat(complete_nul_records(&numstat));
    let mut descriptors: Vec<_> = parse_raw_changes(complete_nul_records(&raw))
        .into_iter()
        .filter(|descriptor| {
            keep(&descriptor.path) || descriptor.previous_path.as_deref().is_some_and(keep)
        })
        .collect();
    for descriptor in &mut descriptors {
        if let Some((additions, deletions, binary)) = stats.get(&descriptor.path) {
            descriptor.additions = *additions;
            descriptor.deletions = *deletions;
            descriptor.binary = *binary;
        }
    }
    descriptors.sort_by(|left, right| {
        risk_rank(completion::risk_tier_for_path(&left.path))
            .cmp(&risk_rank(completion::risk_tier_for_path(&right.path)))
            .then_with(|| left.path.cmp(&right.path))
    });
    // Totals over every kept file, not just the bounded window below: the
    // badge reads them, and a sum of the first hundred would undercount.
    let totals = descriptors.iter().fold((0, 0), |(additions, deletions), descriptor| {
        (additions + descriptor.additions, deletions + descriptor.deletions)
    });
    let metadata_truncated = raw.truncated || numstat.truncated;
    let total_files = (!metadata_truncated).then_some(descriptors.len());
    let files_truncated = metadata_truncated || descriptors.len() > MAX_WORKSPACE_CHANGE_FILES;
    let mut remaining_patch_bytes = MAX_WORKSPACE_TOTAL_PATCH_BYTES;
    let mut files = Vec::new();
    for mut descriptor in descriptors.into_iter().take(MAX_WORKSPACE_CHANGE_FILES) {
        let (patch, patch_truncated) = if descriptor.binary || !include_patches {
            (String::new(), false)
        } else {
            file_patch(
                repo,
                &[from, to],
                &descriptor.path,
                descriptor.previous_path.as_deref(),
                remaining_patch_bytes.min(MAX_WORKSPACE_PATCH_BYTES),
            )?
        };
        if descriptor.change_kind == WorkspaceChangeKind::Modified
            && descriptor.additions == 0
            && descriptor.deletions == 0
            && patch.lines().any(|line| line.starts_with("old mode "))
        {
            descriptor.change_kind = WorkspaceChangeKind::ModeOnly;
        }
        remaining_patch_bytes = remaining_patch_bytes.saturating_sub(patch.len());
        files.push(workspace_file_change(descriptor, patch, patch_truncated));
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    let changeset = WorkspaceChangeset {
        base_commit: None,
        repository_state: WorkspaceRepositoryState::Normal,
        files,
        total_files,
        files_truncated,
    };
    Ok((changeset, totals))
}

#[derive(Debug)]
struct ChangeDescriptor {
    path: String,
    previous_path: Option<String>,
    change_kind: WorkspaceChangeKind,
    additions: i64,
    deletions: i64,
    binary: bool,
}

fn workspace_file_change(
    descriptor: ChangeDescriptor,
    patch: String,
    patch_truncated: bool,
) -> WorkspaceFileChange {
    let importance = completion::risk_tier_for_path(&descriptor.path);
    let labels = completion::labels_for_paths(std::slice::from_ref(&descriptor.path));
    let low_signal = completion::is_low_signal_path(&descriptor.path);
    WorkspaceFileChange {
        path: descriptor.path,
        previous_path: descriptor.previous_path,
        change_kind: descriptor.change_kind,
        additions: descriptor.additions,
        deletions: descriptor.deletions,
        patch,
        patch_truncated,
        binary: descriptor.binary,
        importance,
        labels,
        low_signal,
    }
}

/// Drop the `diff --git`/`index`/`--- a/…`/`+++ b/…` file-header block that
/// precedes the first `@@` hunk. Mode and rename metadata has no hunk, but is
/// itself review content and must survive.
fn strip_diff_header(patch: &str) -> String {
    if patch.starts_with("@@") {
        return patch.to_owned();
    }
    match patch.find("\n@@") {
        Some(index) => patch[index + 1..].to_owned(),
        None => patch
            .lines()
            .filter(|line| {
                [
                    "old mode ",
                    "new mode ",
                    "new file mode ",
                    "deleted file mode ",
                    "similarity index ",
                    "rename from ",
                    "rename to ",
                ]
                .iter()
                .any(|prefix| line.starts_with(prefix))
            })
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

/// A new, untracked file has nothing in `HEAD` to diff against; synthesize an
/// "entirely added" patch via `git diff --no-index` instead of touching the
/// index (`--intent-to-add` would mutate state this read-only view must not).
fn untracked_file_patch(worktree: &Path, relative_path: &str, budget: usize) -> (String, bool) {
    if budget == 0 {
        return (String::new(), true);
    }
    let output = run_bounded_bytes(
        worktree,
        [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-index",
            "--no-renames",
            "--",
            "/dev/null",
            relative_path,
        ],
        budget.saturating_add(8192),
        &[0, 1],
    );
    match output {
        Ok(output) => bounded_patch(output, budget),
        Err(_) => (String::new(), true),
    }
}

fn tracked_file_patch(
    worktree: &Path,
    base: &str,
    relative_path: &str,
    previous_path: Option<&str>,
    budget: usize,
) -> Result<(String, bool), BridgeError> {
    file_patch(worktree, &[base], relative_path, previous_path, budget)
}

/// One file's patch between `revisions`: a single base (against the working
/// tree) or a `from`/`to` pair of trees.
fn file_patch(
    worktree: &Path,
    revisions: &[&str],
    relative_path: &str,
    previous_path: Option<&str>,
    budget: usize,
) -> Result<(String, bool), BridgeError> {
    if budget == 0 {
        return Ok((String::new(), true));
    }
    // A pathspec of only the new name hides the old name's deletion from git,
    // so it has nothing to pair the addition with and can't detect the rename
    // — it emits a full "file added" patch instead of a rename+modify one.
    // Literal: a path is a path, not a glob. `app/[id].tsx` as a pattern also
    // matches `app/i.tsx`, and that file's whole diff rendered under this row.
    let mut args = vec![
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
    ];
    args.extend_from_slice(revisions);
    args.push("--");
    if let Some(previous_path) = previous_path {
        args.push(previous_path);
    }
    args.push(relative_path);
    let output = run_bounded_bytes(worktree, args, budget.saturating_add(8192), &[0])?;
    Ok(bounded_patch(output, budget))
}

fn bounded_patch(output: BoundedOutput, budget: usize) -> (String, bool) {
    let patch = strip_diff_header(&String::from_utf8_lossy(&output.stdout));
    let truncated = output.truncated || patch.len() > budget;
    (truncate_utf8(patch, budget), truncated)
}

fn truncate_utf8(mut value: String, limit: usize) -> String {
    if value.len() <= limit {
        return value;
    }
    let mut end = limit;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    value.truncate(end);
    value
}

fn inspect_untracked_file(worktree: &Path, relative_path: &str) -> (i64, bool) {
    let full = worktree.join(relative_path);
    // Git diffs a symlink as its target path (one added line), never as the
    // file it points at. Following it counted the target's lines instead, and
    // flagged links to directories or nowhere as binary.
    if std::fs::symlink_metadata(&full).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
        return (1, false);
    }
    let mut file = match std::fs::File::open(&full) {
        Ok(file) => file,
        Err(_) => return (0, true),
    };
    let mut buffer = [0_u8; 8192];
    let mut additions = 0_i64;
    let mut any = false;
    let mut last = 0_u8;
    let mut offset = 0_usize;
    loop {
        let remaining = MAX_UNTRACKED_INSPECT_BYTES.saturating_sub(offset);
        if remaining == 0 {
            break;
        }
        let chunk = remaining.min(buffer.len());
        let read = match file.read(&mut buffer[..chunk]) {
            Ok(0) => break,
            Ok(read) => read,
            Err(_) => return (0, true),
        };
        any = true;
        last = buffer[read - 1];
        // Git's binary sniff looks at the first 8000 bytes only; a NUL deeper
        // in is still a text file to `git diff`, so it must be one here too.
        let sniff = GIT_BINARY_SNIFF_BYTES.saturating_sub(offset).min(read);
        if buffer[..sniff].contains(&0) {
            return (0, true);
        }
        offset += read;
        additions += buffer[..read].iter().filter(|byte| **byte == b'\n').count() as i64;
    }
    if any && last != b'\n' {
        additions += 1;
    }
    (additions, false)
}

fn parse_raw_changes(bytes: &[u8]) -> Vec<ChangeDescriptor> {
    let fields: Vec<&[u8]> = bytes.split(|byte| *byte == 0).collect();
    let mut changes = Vec::new();
    let mut index = 0;
    while index < fields.len() {
        let header = fields[index];
        index += 1;
        if header.is_empty() || !header.starts_with(b":") || index >= fields.len() {
            continue;
        }
        if fields[index].is_empty() {
            break;
        }
        let header_text = String::from_utf8_lossy(header);
        let status = header_text.split_ascii_whitespace().last().unwrap_or("M");
        let first_path = path_string(fields[index]);
        index += 1;
        // A mode change alone (no content change) is reclassified to
        // `ModeOnly` further down once the numstat merge shows zero
        // additions/deletions — a chmod bundled with real edits must stay
        // `Modified`, and that later pass is where content is known.
        let (path, previous_path, change_kind) = match status.as_bytes().first().copied() {
            Some(b'R') | Some(b'C') if index < fields.len() && !fields[index].is_empty() => {
                let new_path = path_string(fields[index]);
                index += 1;
                (new_path, Some(first_path), WorkspaceChangeKind::Renamed)
            }
            Some(b'R') | Some(b'C') => break,
            Some(b'A') => (first_path, None, WorkspaceChangeKind::Added),
            Some(b'D') => (first_path, None, WorkspaceChangeKind::Deleted),
            _ => (first_path, None, WorkspaceChangeKind::Modified),
        };
        changes.push(ChangeDescriptor {
            path,
            previous_path,
            change_kind,
            additions: 0,
            deletions: 0,
            binary: false,
        });
    }
    changes
}

fn parse_numstat(bytes: &[u8]) -> HashMap<String, (i64, i64, bool)> {
    let fields: Vec<&[u8]> = bytes.split(|byte| *byte == 0).collect();
    let mut stats = HashMap::new();
    let mut index = 0;
    while index < fields.len() {
        let record = fields[index];
        index += 1;
        if record.is_empty() {
            continue;
        }
        let Some(first_tab) = record.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let Some(second_offset) = record[first_tab + 1..]
            .iter()
            .position(|byte| *byte == b'\t')
        else {
            continue;
        };
        let second_tab = first_tab + 1 + second_offset;
        let additions_text = String::from_utf8_lossy(&record[..first_tab]);
        let deletions_text = String::from_utf8_lossy(&record[first_tab + 1..second_tab]);
        let binary = additions_text == "-" || deletions_text == "-";
        let additions = additions_text.parse().unwrap_or(0);
        let deletions = deletions_text.parse().unwrap_or(0);
        let inline_path = &record[second_tab + 1..];
        let path = if inline_path.is_empty()
            && index + 1 < fields.len()
            && !fields[index].is_empty()
            && !fields[index + 1].is_empty()
        {
            // Rename/copy records carry old and new paths as two following
            // NUL fields. The new path is the identity shown by the review.
            index += 1;
            let new_path = path_string(fields[index]);
            index += 1;
            new_path
        } else if !inline_path.is_empty() {
            path_string(inline_path)
        } else {
            break;
        };
        stats.insert(path, (additions, deletions, binary));
    }
    stats
}

/// How far into a file git looks for a NUL before calling it binary.
const GIT_BINARY_SNIFF_BYTES: usize = 8000;

/// An untracked entry git would not descend into: with `--untracked-files=all`
/// the only directory-shaped (`dir/`) entries left are nested repositories:
/// other checkouts, agent worktrees parked inside the repo, vendored clones.
/// They are not this repository's changes, have no diff, and cannot be opened;
/// counted, a folder of worktrees turned the header into "241 files".
fn is_nested_repository_entry(path: &[u8]) -> bool {
    path.last() == Some(&b'/')
}

fn parse_untracked_paths(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|byte| *byte == 0)
        .filter_map(|record| record.strip_prefix(b"?? "))
        .filter(|path| !is_nested_repository_entry(path))
        .map(path_string)
        .collect()
}

/// Count entries in `git status --porcelain=v1 -z` output. A rename/copy
/// entry is `XY new_path\0orig_path\0`: the orig path is a second
/// NUL-delimited record with no `XY ` prefix of its own, so a naive count of
/// non-empty records double-counts every rename/copy.
fn count_porcelain_entries(bytes: &[u8]) -> i64 {
    let mut records = bytes.split(|byte| *byte == 0).filter(|record| !record.is_empty());
    let mut count = 0_i64;
    while let Some(record) = records.next() {
        if record.strip_prefix(b"?? ").is_some_and(is_nested_repository_entry) {
            continue;
        }
        count += 1;
        if matches!(record.first(), Some(b'R') | Some(b'C'))
            || matches!(record.get(1), Some(b'R') | Some(b'C'))
        {
            records.next();
        }
    }
    count
}

fn path_string(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn risk_rank(tier: RiskTier) -> u8 {
    match tier {
        RiskTier::High => 0,
        RiskTier::Medium => 1,
        RiskTier::Low => 2,
    }
}

/// How many lines an untracked file contributes as additions, or 0 when it is
/// binary or unreadable. Mirrors `untracked_file_patch`'s count without paying
/// for the extra `git diff --no-index` the patch view needs.
fn untracked_addition_count(worktree: &Path, relative_path: &str) -> i64 {
    let (additions, binary) = inspect_untracked_file(worktree, relative_path);
    if binary {
        0
    } else {
        additions
    }
}

pub fn stats(path: &Path) -> Result<(i64, i64, i64), BridgeError> {
    // `git diff --numstat HEAD` only sees tracked changes, and plain
    // `--porcelain` collapses a new directory to one line. Enumerate untracked
    // files in full so brand-new files (the common case when an agent writes
    // code) count toward both the file total and additions — matching
    // `workspace_changeset`, which the Changes panel reads. Without this the
    // chip reads "N files +0 −0".
    if !is_repository(path) {
        return Ok((0, 0, 0));
    }
    let base = run(path, ["rev-parse", "--verify", "HEAD"])
        .ok()
        .map(|value| value.trim().to_owned())
        .unwrap_or_else(|| empty_tree_oid(path));
    let porcelain = run_bytes(
        path,
        ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    )?;
    let dirty = count_porcelain_entries(&porcelain);

    let diff = run_bytes(
        path,
        [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--numstat",
            "-z",
            "--find-renames",
            &base,
        ],
    )?;
    let tracked = parse_numstat(&diff);
    let mut adds = tracked.values().map(|(adds, _, _)| *adds).sum();
    let dels = tracked.values().map(|(_, dels, _)| *dels).sum();

    for file_path in parse_untracked_paths(&porcelain) {
        adds += untracked_addition_count(path, &file_path);
    }

    Ok((dirty, adds, dels))
}
thread_local! {
    /// How many `git` processes this thread has started. Per-thread rather than
    /// global so a test can assert on it while the rest of the suite runs in
    /// parallel and spawns git of its own.
    static GIT_PROCESSES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

const DEFAULT_GIT_DEADLINE: std::time::Duration = std::time::Duration::from_secs(30);
/// `git merge` into the task worktree runs the repository's own hooks and may
/// sign the merge commit, and it already runs with no database lock held. The
/// 30-second observation bound would SIGKILL a legitimate merge mid-checkout and
/// leave a stale `index.lock` in the person's checkout that `merge --abort`
/// cannot clear, so the merge gets the fetch-length bound instead.
const MERGE_DEADLINE: std::time::Duration = FETCH_DEADLINE;
const MAX_GIT_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_UNTRACKED_INSPECT_BYTES: usize = 16 * 1024 * 1024;

/// Production has no Git overrides. The test build's version of this module
/// sits below the production code, with the other test-only items, so the
/// source scans in `tests`, which stop at the first test-only attribute, still
/// cover `git_command` and the deadline runners.
#[cfg(not(test))]
mod test_overrides {
    use std::path::{Path, PathBuf};

    pub(super) fn binary_for(_cwd: &Path) -> Option<PathBuf> {
        None
    }

    pub(super) fn deadline_for(_cwd: &Path) -> Option<std::time::Duration> {
        None
    }
}

fn git_deadline(cwd: &Path) -> std::time::Duration {
    git_deadline_or(cwd, DEFAULT_GIT_DEADLINE)
}

fn git_deadline_or(cwd: &Path, deadline: std::time::Duration) -> std::time::Duration {
    test_overrides::deadline_for(cwd).unwrap_or(deadline)
}

/// Every `git` process Bridge starts goes through here, so "this code path runs
/// no git" is a thing a test can measure instead of a thing a comment asserts.
/// See `work::tests` for the read path that depends on it.
pub(crate) fn git_command(cwd: &Path) -> Command {
    crate::runtime::assert_not_holding_db_for_process("git");
    GIT_PROCESSES.with(|count| count.set(count.get() + 1));
    if let Some(binary) = test_overrides::binary_for(cwd) {
        let mut command = Command::new(binary);
        command.current_dir(cwd);
        return command;
    }
    let mut command = Command::new("git");
    command.current_dir(cwd);
    command
}

struct BoundedOutput {
    stdout: Vec<u8>,
    truncated: bool,
}

fn complete_nul_records(output: &BoundedOutput) -> &[u8] {
    if !output.truncated {
        return &output.stdout;
    }
    let completed = output
        .stdout
        .iter()
        .rposition(|byte| *byte == 0)
        .map_or(0, |index| index + 1);
    &output.stdout[..completed]
}

/// Read stdout only through the configured byte budget. stderr is drained on
/// a sibling thread so Git cannot deadlock when a command fails verbosely.
fn run_bounded_bytes<'a, I>(
    cwd: &Path,
    args: I,
    limit: usize,
    accepted_statuses: &[i32],
) -> Result<BoundedOutput, BridgeError>
where
    I: IntoIterator<Item = &'a str>,
{
    let output = command_output_prefix_deadline(
        git_command(cwd).args(args),
        git_deadline(cwd),
        limit,
    )?;
    let mut stdout = output.stdout;
    let truncated = stdout.len() > limit;
    if truncated {
        stdout.truncate(limit);
    }
    if !truncated
        && !output.status
            .code()
            .is_some_and(|code| accepted_statuses.contains(&code))
    {
        return Err(BridgeError::Git(
            String::from_utf8_lossy(&output.stderr).trim().into(),
        ));
    }
    Ok(BoundedOutput { stdout, truncated })
}

fn read_capped(mut reader: impl Read, limit: usize) -> Vec<u8> {
    let mut retained = Vec::with_capacity(limit.min(8192));
    let mut buffer = [0_u8; 8192];
    loop {
        let Ok(read) = reader.read(&mut buffer) else {
            break;
        };
        if read == 0 {
            break;
        }
        let available = limit.saturating_sub(retained.len());
        retained.extend_from_slice(&buffer[..read.min(available)]);
    }
    retained
}

fn run_bytes<'a, I>(cwd: &Path, args: I) -> Result<Vec<u8>, BridgeError>
where
    I: IntoIterator<Item = &'a str>,
{
    let output = command_output_deadline(git_command(cwd).args(args), git_deadline(cwd))?;
    if !output.status.success() {
        return Err(BridgeError::Git(
            String::from_utf8_lossy(&output.stderr).trim().into(),
        ));
    }
    Ok(output.stdout)
}

/// How many `git` processes the calling thread has started. Compare two readings
/// around a call to prove it shelled out — or that it did not.
pub fn git_processes_started_on_this_thread() -> u64 {
    GIT_PROCESSES.with(std::cell::Cell::get)
}

fn run<'a, I>(cwd: &Path, args: I) -> Result<String, BridgeError>
where
    I: IntoIterator<Item = &'a str>,
{
    Ok(String::from_utf8_lossy(&run_bytes(cwd, args)?).into())
}

/// Bound wall time as well as output, including a child that keeps a pipe open.
/// The caller never joins a blocked reader after its deadline.
pub(crate) fn command_output_deadline(command: &mut Command, timeout: std::time::Duration) -> Result<std::process::Output, BridgeError> {
    let output = command_output_prefix_deadline(command, timeout, MAX_GIT_OUTPUT_BYTES)?;
    if output.stdout.len() > MAX_GIT_OUTPUT_BYTES {
        return Err(BridgeError::Git("repository observation exceeded its output limit".into()));
    }
    Ok(output)
}

// Keep one extra byte so prefix callers can distinguish exact output from
// truncation. Pipes are still drained even after the retention budget is spent.
fn command_output_prefix_deadline(command: &mut Command, timeout: std::time::Duration, limit: usize) -> Result<std::process::Output, BridgeError> {
    command_output_with_input(command, None, timeout, limit)?.ok_or_else(|| {
        BridgeError::Git(format!("repository command timed out after {} ms", timeout.as_millis()))
    })
}

/// The deadline runner, optionally writing `input` to the child's stdin.
/// `None` means the deadline passed and the child's process group was killed.
fn command_output_with_input(
    command: &mut Command,
    input: Option<Vec<u8>>,
    timeout: std::time::Duration,
    limit: usize,
) -> Result<Option<std::process::Output>, BridgeError> {
    #[cfg(unix)]
    { use std::os::unix::process::CommandExt; command.process_group(0); }
    let stdin = if input.is_some() { Stdio::piped() } else { Stdio::null() };
    let mut child = command.stdin(stdin).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    if let (Some(input), Some(mut pipe)) = (input, child.stdin.take()) {
        // A child that exits without reading must not block the caller.
        thread::spawn(move || {
            use std::io::Write as _;
            // A child that exits early closes the pipe; that is not an error here.
            if pipe.write_all(&input).is_err() {}
        });
    }
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let (send_out, receive_out) = std::sync::mpsc::channel();
    let (send_err, receive_err) = std::sync::mpsc::channel();
    thread::spawn(move || { let _ = send_out.send(read_capped(stdout, limit.saturating_add(1))); });
    thread::spawn(move || { let _ = send_err.send(read_capped(stderr, MAX_GIT_ERROR_BYTES)); });
    let start = std::time::Instant::now();
    let mut out = None;
    let mut err = None;
    loop {
        if out.is_none() { out = receive_out.try_recv().ok(); }
        if err.is_none() { err = receive_err.try_recv().ok(); }
        if let Some(status) = child.try_wait()? {
            if out.is_some() && err.is_some() {
                let stdout = out.unwrap();
                return Ok(Some(std::process::Output { status, stdout, stderr: err.unwrap() }));
            }
        }
        if start.elapsed() >= timeout {
            #[cfg(unix)]
            unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL); }
            let _ = child.kill();
            // Reap off the caller: an uninterruptible filesystem must not hold it.
            thread::spawn(move || { let _ = child.wait(); });
            return Ok(None);
        }
        thread::sleep(std::time::Duration::from_millis(2));
    }
}
pub fn workspace_path(base: &Path, project: &str, city: &str) -> PathBuf {
    base.join(slug(project)).join(city)
}

// --- committing and pushing a chat's checkout --------------------------------

/// A commit runs the person's hooks, which may lint or test; a push talks to a
/// remote and runs `pre-push`. Both get the same bound.
const COMMIT_DEADLINE: std::time::Duration = std::time::Duration::from_secs(120);
const PUSH_DEADLINE: std::time::Duration = std::time::Duration::from_secs(120);
/// Asking a remote for its default branch is one round trip.
const REMOTE_HEAD_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15);
/// How much of a failing hook's output a refusal carries: the end, where the
/// reason usually is.
pub const HOOK_OUTPUT_LIMIT: usize = 4 * 1024;
/// How much of a remote's own refusal text a push refusal carries.
const REMOTE_REASON_LIMIT: usize = 1024;
/// How much of each output stream a hook-running command keeps: the end.
const HOOK_RUN_TAIL: usize = 64 * 1024;
/// After git exits, how long to wait for its output pipes to close. A hook may
/// leave a background child holding them open; that must not hold the caller.
const READER_GRACE: std::time::Duration = std::time::Duration::from_millis(300);
/// After SIGTERM, how long git gets to remove its lock files before SIGKILL.
const TERMINATE_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// What a hook-running git command left behind.
struct HookRun {
    /// `None` when the deadline passed and the process group was stopped.
    status: Option<std::process::ExitStatus>,
    /// The end of stdout, or of stdout and stderr together in arrival order
    /// when they shared one pipe.
    stdout: Vec<u8>,
    /// The end of stderr; empty when it shared stdout's pipe.
    stderr: Vec<u8>,
}

fn keep_tail(buffer: &std::sync::Mutex<Vec<u8>>, bytes: &[u8]) {
    let mut buffer = buffer.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    buffer.extend_from_slice(bytes);
    if buffer.len() > HOOK_RUN_TAIL {
        let excess = buffer.len() - HOOK_RUN_TAIL;
        buffer.drain(..excess);
    }
}

fn read_tail_into(
    mut reader: impl Read + Send + 'static,
    buffer: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    done: std::sync::mpsc::Sender<()>,
) {
    thread::spawn(move || {
        let mut chunk = [0_u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => keep_tail(&buffer, &chunk[..read]),
            }
        }
        // The receiver may have stopped listening; that is fine.
        if done.send(()).is_err() {}
    });
}

/// Stop a timed-out command: SIGTERM to its process group so git can remove
/// its lock files, a short grace, then SIGKILL to whatever is left.
fn terminate_process_group(mut child: std::process::Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGTERM);
    }
    let grace = std::time::Instant::now();
    while grace.elapsed() < TERMINATE_GRACE {
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        thread::sleep(std::time::Duration::from_millis(20));
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    // Already gone is fine: the group kill above may have reaped it.
    if child.kill().is_err() {}
    // Reap off the caller: an uninterruptible filesystem must not hold it.
    thread::spawn(move || if child.wait().is_err() {});
}

/// Run a git command that runs the person's hooks, which may print a lot, keep
/// pipes open from a background child, or never finish. Keeps the end of the
/// output, not the start. `merge_output` sends stdout and stderr down one pipe
/// so their tail keeps arrival order; use it only when nothing parses stdout.
fn run_with_hooks(
    mut command: Command,
    input: Option<Vec<u8>>,
    timeout: std::time::Duration,
    merge_output: bool,
) -> Result<HookRun, BridgeError> {
    use std::sync::{mpsc, Arc, Mutex};
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() });
    let merged = if merge_output {
        let (reader, writer) = std::io::pipe()?;
        let second_writer = writer.try_clone()?;
        command.stdout(writer).stderr(second_writer);
        Some(reader)
    } else {
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        None
    };
    let mut child = command.spawn()?;
    // The command holds this process's copies of the shared pipe's write end;
    // drop them so the reader sees end-of-file when git and its hooks exit.
    drop(command);
    if let (Some(input), Some(mut pipe)) = (input, child.stdin.take()) {
        thread::spawn(move || {
            use std::io::Write as _;
            // A child that exits early closes the pipe; that is not an error here.
            if pipe.write_all(&input).is_err() {}
        });
    }
    let stdout = Arc::new(Mutex::new(Vec::new()));
    let stderr = Arc::new(Mutex::new(Vec::new()));
    let (done, finished) = mpsc::channel();
    let readers = if let Some(reader) = merged {
        read_tail_into(reader, Arc::clone(&stdout), done);
        1
    } else {
        let (Some(out), Some(err)) = (child.stdout.take(), child.stderr.take()) else {
            terminate_process_group(child);
            return Err(BridgeError::Git("git started without output pipes".into()));
        };
        read_tail_into(out, Arc::clone(&stdout), done.clone());
        read_tail_into(err, Arc::clone(&stderr), done);
        2
    };
    let snapshot = |status| HookRun {
        status,
        stdout: stdout.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone(),
        stderr: stderr.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone(),
    };
    let start = std::time::Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            let grace = std::time::Instant::now();
            let mut closed = 0;
            while closed < readers {
                let left = READER_GRACE.saturating_sub(grace.elapsed());
                if left.is_zero() || finished.recv_timeout(left).is_err() {
                    break;
                }
                closed += 1;
            }
            return Ok(snapshot(Some(status)));
        }
        if start.elapsed() >= timeout {
            terminate_process_group(child);
            return Ok(snapshot(None));
        }
        thread::sleep(std::time::Duration::from_millis(5));
    }
}

/// Why a commit was not made. None of these leaves a commit behind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitRefusal {
    EmptyMessage,
    DetachedHead,
    PathOutsideCheckout(String),
    IdentityMissing,
    NothingToCommit,
    RepositoryBusy,
    SigningFailed,
    HookFailed(String),
    TimedOut,
}

impl CommitRefusal {
    pub fn reason(&self) -> &'static str {
        match self {
            Self::EmptyMessage => "empty_message",
            Self::DetachedHead => "detached_head",
            Self::PathOutsideCheckout(_) => "path_outside_checkout",
            Self::IdentityMissing => "identity_missing",
            Self::NothingToCommit => "nothing_to_commit",
            Self::RepositoryBusy => "repository_busy",
            Self::SigningFailed => "signing_failed",
            Self::HookFailed(_) => "hook_failed",
            Self::TimedOut => "timed_out",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::EmptyMessage => "Write a commit message first.".into(),
            Self::DetachedHead => "The checkout is not on a branch (detached HEAD), so there is nothing to commit onto.".into(),
            Self::PathOutsideCheckout(path) => format!("`{path}` is not inside this chat's checkout."),
            Self::IdentityMissing => "Git does not know who you are: set user.name and user.email, then commit again.".into(),
            Self::NothingToCommit => "There is nothing to commit.".into(),
            Self::RepositoryBusy => "Another Git process is using this repository (its index is locked). Wait for it to finish, then commit again.".into(),
            Self::SigningFailed => "Git could not sign the commit. Check your signing key and agent, then commit again.".into(),
            Self::HookFailed(_) => "A Git hook refused the commit. Its output is below.".into(),
            Self::TimedOut => format!(
                "The commit did not finish within {} seconds and was stopped. No commit was made.",
                COMMIT_DEADLINE.as_secs()
            ),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitOutcome {
    pub sha: String,
    pub branch: String,
    pub files_changed: i64,
    pub insertions: i64,
    pub deletions: i64,
}

/// The branch HEAD is on, or `None` when HEAD is detached. Read as the full
/// ref so a branch whose short name is also a tag or remote name stays exact.
fn symbolic_branch(worktree: &Path) -> Option<String> {
    run(worktree, ["symbolic-ref", "-q", "HEAD"])
        .ok()
        .and_then(|full| full.trim().strip_prefix("refs/heads/").map(str::to_owned))
        .filter(|branch| !branch.is_empty())
}

/// `path` as a checkout-relative, `/`-joined path, or `None` when it is
/// absolute, climbs with `..`, points into `.git`, or reaches outside the
/// checkout through a symlinked directory.
fn checkout_relative_path(root: &Path, path: &str) -> Option<String> {
    use std::path::Component;
    let candidate = Path::new(path);
    if path.trim().is_empty() || candidate.is_absolute() {
        return None;
    }
    let mut parts = Vec::new();
    for component in candidate.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_str()?.to_owned()),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if parts.is_empty() || parts[0].eq_ignore_ascii_case(".git") {
        return None;
    }
    let canonical_root = std::fs::canonicalize(root).ok()?;
    // The file itself may be new or deleted; its directory must resolve inside.
    let mut directory = parts[..parts.len() - 1].iter().fold(root.to_path_buf(), |acc, part| acc.join(part));
    while !directory.exists() {
        directory = directory.parent()?.to_path_buf();
    }
    let resolved = std::fs::canonicalize(&directory).ok()?;
    if !resolved.starts_with(&canonical_root) {
        return None;
    }
    let mut inside_git = resolved.strip_prefix(&canonical_root).ok()?.components();
    if inside_git.next().is_some_and(|first| first.as_os_str().eq_ignore_ascii_case(".git")) {
        return None;
    }
    Some(parts.join("/"))
}

/// Whether Git can name the author and committer from configuration alone,
/// without guessing an address from the host name.
fn identity_is_set(worktree: &Path) -> bool {
    ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]
        .into_iter()
        .all(|variable| run(worktree, ["-c", "user.useConfigOnly=true", "var", variable]).is_ok())
}

/// An executable hook among `names`, honouring `core.hooksPath`.
fn has_hook(worktree: &Path, names: &[&str]) -> bool {
    let Ok(hooks) = run(worktree, ["rev-parse", "--git-path", "hooks"]) else {
        return false;
    };
    let hooks = worktree.join(hooks.trim());
    names.iter().any(|name| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(hooks.join(name)).is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        }
        #[cfg(not(unix))]
        {
            hooks.join(name).is_file()
        }
    })
}

/// The last `limit` bytes of `bytes` as text, cut on a character boundary.
fn tail_text(bytes: &[u8], limit: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim_end();
    if trimmed.len() <= limit {
        return trimmed.to_owned();
    }
    let mut start = trimmed.len() - limit;
    while !trimmed.is_char_boundary(start) {
        start += 1;
    }
    trimmed[start..].to_owned()
}

/// The end of two separately captured streams within `limit` bytes: stdout's
/// tail takes at most half, stderr's tail the rest.
fn two_tails(stdout: &[u8], stderr: &[u8], limit: usize) -> String {
    let out = tail_text(stdout, limit / 2);
    let budget = limit.saturating_sub(out.len() + 1);
    let err = tail_text(stderr, budget);
    match (out.is_empty(), err.is_empty()) {
        (true, _) => err,
        (false, true) => out,
        (false, false) => format!("{out}\n{err}"),
    }
}

/// Remove `user[:password]@` from every URL in `text`.
fn strip_credentials(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find("://") {
        let authority_start = index + 3;
        result.push_str(&rest[..authority_start]);
        let after = &rest[authority_start..];
        let authority_end = after
            .find(|character: char| character == '/' || character.is_whitespace() || character == '\'' || character == '"')
            .unwrap_or(after.len());
        let authority = &after[..authority_end];
        match authority.rfind('@') {
            Some(at) => result.push_str(&after[at + 1..authority_end]),
            None => result.push_str(authority),
        }
        rest = &after[authority_end..];
    }
    result.push_str(rest);
    result
}

/// Causes a failed `git add` or `git commit` shares with every command, ruled
/// out before a hook is blamed.
fn classify_commit_failure(output: &str) -> Option<CommitRefusal> {
    if output.contains("Author identity unknown")
        || output.contains("Committer identity unknown")
        || output.contains("empty ident name")
    {
        return Some(CommitRefusal::IdentityMissing);
    }
    if output.contains("Another git process seems to be running") || output.contains("index.lock") {
        return Some(CommitRefusal::RepositoryBusy);
    }
    let lower = output.to_ascii_lowercase();
    if [
        "gpg failed to sign the data",
        "failed to sign the data",
        "user.signingkey needs to be set",
        "ssh-keygen -y sign is needed",
        "couldn't load public key",
        "failed writing ssh signing key",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return Some(CommitRefusal::SigningFailed);
    }
    None
}

/// A checkout staged for a commit, with what [`commit_staged`] needs to finish.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedCommit {
    branch: String,
    /// Checkout-relative paths to commit, or `None` for everything.
    paths: Option<Vec<String>>,
    /// HEAD before the commit, `None` on an unborn branch.
    head_before: Option<String>,
}

fn literal_pathspec(paths: Option<&[String]>) -> Vec<&str> {
    paths
        .map(|paths| std::iter::once("--").chain(paths.iter().map(String::as_str)).collect())
        .unwrap_or_default()
}

/// Check a commit can be made and stage it: everything (`git add -A`), or
/// exactly `paths`. Pathspec magic is off, so a file named `:!x` is that file.
pub fn stage_checkout(
    worktree: &Path,
    message: &str,
    paths: Option<&[String]>,
) -> Result<Result<StagedCommit, CommitRefusal>, BridgeError> {
    if message.trim().is_empty() {
        return Ok(Err(CommitRefusal::EmptyMessage));
    }
    let Some(branch) = symbolic_branch(worktree) else {
        return Ok(Err(CommitRefusal::DetachedHead));
    };
    let selected = match paths {
        None => None,
        Some(paths) => {
            let mut selected = Vec::with_capacity(paths.len());
            for path in paths {
                match checkout_relative_path(worktree, path) {
                    Some(relative) => selected.push(relative),
                    None => return Ok(Err(CommitRefusal::PathOutsideCheckout(path.clone()))),
                }
            }
            if selected.is_empty() {
                return Ok(Err(CommitRefusal::NothingToCommit));
            }
            Some(selected)
        }
    };
    if !identity_is_set(worktree) {
        return Ok(Err(CommitRefusal::IdentityMissing));
    }
    let pathspec = literal_pathspec(selected.as_deref());
    let mut status = vec!["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--untracked-files=all"];
    status.extend(&pathspec);
    if run_bytes(worktree, status)?.is_empty() {
        return Ok(Err(CommitRefusal::NothingToCommit));
    }
    let mut add = vec!["--literal-pathspecs", "add", "-A"];
    add.extend(&pathspec);
    let output = command_output_deadline(git_command(worktree).args(&add), git_deadline(worktree))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return match classify_commit_failure(&stderr) {
            Some(refusal) => Ok(Err(refusal)),
            None => Err(BridgeError::Git(stderr.trim().into())),
        };
    }
    let head_before = run(worktree, ["rev-parse", "-q", "--verify", "HEAD"]).ok().map(|sha| sha.trim().to_owned());
    Ok(Ok(StagedCommit { branch, paths: selected, head_before }))
}

/// Make the commit [`stage_checkout`] prepared. The message goes in on stdin,
/// verbatim; the person's hooks, identity and signing apply. Takes no lock: a
/// slow hook must not stall the rest of Bridge.
pub fn commit_staged(
    worktree: &Path,
    staged: &StagedCommit,
    message: &str,
) -> Result<Result<CommitOutcome, CommitRefusal>, BridgeError> {
    let pathspec = literal_pathspec(staged.paths.as_deref());
    let mut command = git_command(worktree);
    command.args(["--literal-pathspecs", "commit", "--quiet", "-F", "-"]).args(&pathspec);
    let ran = run_with_hooks(
        command,
        Some(message.as_bytes().to_vec()),
        git_deadline_or(worktree, COMMIT_DEADLINE),
        true,
    )?;
    let head_after = run(worktree, ["rev-parse", "-q", "--verify", "HEAD"]).ok().map(|sha| sha.trim().to_owned());
    let made_commit = head_after.is_some() && head_after != staged.head_before;
    match ran.status {
        Some(status) if status.success() => {}
        // Stopped after the commit was written (a slow post-commit hook): it stands.
        None if made_commit => {}
        None => return Ok(Err(CommitRefusal::TimedOut)),
        Some(_) => {
            let output = String::from_utf8_lossy(&ran.stdout);
            if let Some(refusal) = classify_commit_failure(&output) {
                return Ok(Err(refusal));
            }
            if has_hook(worktree, &["pre-commit", "prepare-commit-msg", "commit-msg"]) {
                return Ok(Err(CommitRefusal::HookFailed(tail_text(&ran.stdout, HOOK_OUTPUT_LIMIT))));
            }
            return Err(BridgeError::Git(tail_text(&ran.stdout, HOOK_OUTPUT_LIMIT)));
        }
    }
    let sha = head_after.ok_or_else(|| BridgeError::Git("the commit left no HEAD".into()))?;
    let numstat = run(worktree, ["diff-tree", "--root", "--no-commit-id", "--numstat", "-r", &sha])?;
    let (mut files_changed, mut insertions, mut deletions) = (0, 0, 0);
    for line in numstat.lines().filter(|line| !line.trim().is_empty()) {
        let mut fields = line.split('\t');
        files_changed += 1;
        insertions += fields.next().and_then(|value| value.parse::<i64>().ok()).unwrap_or(0);
        deletions += fields.next().and_then(|value| value.parse::<i64>().ok()).unwrap_or(0);
    }
    Ok(Ok(CommitOutcome { sha, branch: staged.branch.clone(), files_changed, insertions, deletions }))
}

/// Stage and commit in one call, for callers that hold no lock between them.
pub fn commit_checkout(
    worktree: &Path,
    message: &str,
    paths: Option<&[String]>,
) -> Result<Result<CommitOutcome, CommitRefusal>, BridgeError> {
    match stage_checkout(worktree, message, paths)? {
        Ok(staged) => commit_staged(worktree, &staged, message),
        Err(refusal) => Ok(Err(refusal)),
    }
}

/// What a push approval fixes: the push sends exactly `head_sha` to
/// `refs/heads/<branch>` on `remote`, and runs only if the branch, its head
/// and the remote's single push URL are all still these.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushTarget {
    pub branch: String,
    pub head_sha: String,
    pub remote: String,
    /// The remote's only push URL as configured. Compared, never shown.
    pub remote_url: String,
    /// The branch pulls from another remote and pushes here by
    /// `pushRemote` or `remote.pushDefault`: its upstream is left alone.
    pub keep_upstream: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushPlan {
    pub target: PushTarget,
    /// The push URL with any credentials removed.
    pub display_url: String,
    /// Commits the remote does not have yet, when a remote ref to count from is known.
    pub commits_ahead: Option<i64>,
    /// The branch's current upstream, when the push will replace it.
    pub previous_upstream: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushOutcome {
    pub up_to_date: bool,
    pub set_upstream: bool,
}

/// Why a push was not prepared or not run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushRefusal {
    DetachedHead,
    NoRemote,
    AmbiguousRemote(Vec<String>),
    MultiplePushUrls { remote: String },
    MirrorRemote { remote: String },
    DefaultBranch { remote: String, branch: String },
    DefaultBranchUnknown { remote: String },
    BranchChanged { approved: String, current: Option<String> },
    HeadMoved { approved: String, current: String },
    RemoteChanged { remote: String },
    NonFastForward(String),
    AuthFailed(String),
    /// The push itself ran out of time; whether the remote took it is unknown.
    TimedOut,
    /// Asking the remote for its default branch ran out of time; nothing was sent.
    RemoteQueryTimedOut,
    RemoteUnreachable(String),
    RemoteRejected(String),
    HookFailed(String),
}

fn short_sha(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

impl PushRefusal {
    pub fn reason(&self) -> &'static str {
        match self {
            Self::DetachedHead => "detached_head",
            Self::NoRemote => "no_remote",
            Self::AmbiguousRemote(_) => "ambiguous_remote",
            Self::MultiplePushUrls { .. } => "multiple_push_urls",
            Self::MirrorRemote { .. } => "mirror_remote",
            Self::DefaultBranch { .. } => "default_branch",
            Self::DefaultBranchUnknown { .. } => "default_branch_unknown",
            Self::BranchChanged { .. } => "branch_changed",
            Self::HeadMoved { .. } => "head_moved",
            Self::RemoteChanged { .. } => "remote_changed",
            Self::NonFastForward(_) => "non_fast_forward",
            Self::AuthFailed(_) => "auth_failed",
            Self::TimedOut | Self::RemoteQueryTimedOut => "timed_out",
            Self::RemoteUnreachable(_) => "remote_unreachable",
            Self::RemoteRejected(_) => "remote_rejected",
            Self::HookFailed(_) => "hook_failed",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::DetachedHead => "The checkout is not on a branch (detached HEAD), so there is no branch to push.".into(),
            Self::NoRemote => "This repository has no remote to push to.".into(),
            Self::AmbiguousRemote(remotes) => format!(
                "This branch has no upstream and there is no `origin`, so Bridge will not guess between {}.",
                remotes.iter().map(|remote| format!("`{remote}`")).collect::<Vec<_>>().join(", ")
            ),
            Self::MultiplePushUrls { remote } => format!(
                "`{remote}` pushes to more than one address, so one approval would cover several destinations. Bridge does not push to it."
            ),
            Self::MirrorRemote { remote } => format!(
                "`{remote}` is a mirror remote, which pushes every branch and tag. Bridge does not push to it."
            ),
            Self::DefaultBranch { remote, branch } => format!(
                "`{branch}` is the default branch of `{remote}`; Bridge does not push to it. Move the work to its own branch first."
            ),
            Self::DefaultBranchUnknown { remote } => format!(
                "`{remote}` did not say which branch is its default, so Bridge cannot tell whether this push would land on it."
            ),
            Self::BranchChanged { approved, current } => match current {
                Some(current) => format!("The checkout moved from `{approved}` to `{current}` after you approved the push."),
                None => format!("The checkout left `{approved}` (detached HEAD) after you approved the push."),
            },
            Self::HeadMoved { approved, current } => format!(
                "The branch head moved from {} to {} after you approved the push.",
                short_sha(approved),
                short_sha(current)
            ),
            Self::RemoteChanged { remote } => format!("The address of `{remote}` changed after you approved the push."),
            Self::NonFastForward(_) => "The remote branch has commits this checkout does not have. Pull or rebase first; Bridge never force-pushes.".into(),
            Self::AuthFailed(_) => "The remote refused the credentials, or none were available without a prompt.".into(),
            Self::TimedOut => format!(
                "The push did not finish within {} seconds and was stopped. Whether the remote received it is unknown: check the remote branch before pushing again.",
                PUSH_DEADLINE.as_secs()
            ),
            Self::RemoteQueryTimedOut => format!(
                "The remote did not answer within {} seconds when asked for its default branch. Nothing was pushed.",
                REMOTE_HEAD_DEADLINE.as_secs()
            ),
            Self::RemoteUnreachable(_) => "The remote could not be reached.".into(),
            Self::RemoteRejected(_) => "The remote refused the push. Its reason is below.".into(),
            Self::HookFailed(_) => "The pre-push hook refused the push. Its output is below.".into(),
        }
    }

    /// Git's or the remote's own words, when the refusal came from them.
    pub fn detail(&self) -> Option<&str> {
        match self {
            Self::NonFastForward(detail)
            | Self::AuthFailed(detail)
            | Self::RemoteUnreachable(detail)
            | Self::RemoteRejected(detail) => Some(detail),
            _ => None,
        }
    }

    /// A failing `pre-push` hook's output.
    pub fn hook_output(&self) -> Option<&str> {
        match self {
            Self::HookFailed(output) => Some(output),
            _ => None,
        }
    }
}

/// A remote URL fit to show: no scheme, no `user[:password]@`, no query or
/// fragment, no trailing `.git`. `git@host:owner/repo.git` reads `host/owner/repo`.
pub fn display_remote_url(url: &str) -> String {
    let url = url.trim();
    let without_scheme = url.split_once("://").map_or(url, |(_, rest)| rest);
    let has_scheme = without_scheme.len() != url.len();
    let rest = without_scheme.split(['?', '#']).next().unwrap_or_default();
    let (authority, path) = match rest.find('/') {
        Some(index) if has_scheme => (&rest[..index], &rest[index..]),
        _ => (rest, ""),
    };
    let host_and_path = match authority.rfind('@') {
        Some(index) => format!("{}{path}", &authority[index + 1..]),
        None => format!("{authority}{path}"),
    };
    // scp-like `host:owner/repo` (no scheme, no slash before the colon).
    let display = if !has_scheme && !url.starts_with('/') && !url.starts_with('.') {
        match host_and_path.split_once(':') {
            Some((host, path)) if !host.contains('/') => format!("{host}/{}", path.trim_start_matches('/')),
            _ => host_and_path,
        }
    } else {
        host_and_path
    };
    display.strip_suffix(".git").unwrap_or(&display).trim_end_matches('/').to_owned()
}

/// Every push URL of `remote`, in Git's order.
fn remote_push_urls(worktree: &Path, remote: &str) -> Vec<String> {
    run(worktree, ["remote", "get-url", "--push", "--all", "--", remote])
        .map(|urls| urls.lines().map(str::trim).filter(|url| !url.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default()
}

fn remote_is_mirror(worktree: &Path, remote: &str) -> bool {
    run(worktree, ["config", "--type=bool", "--get", &format!("remote.{remote}.mirror")])
        .is_ok_and(|value| value.trim() == "true")
}

fn config_value(worktree: &Path, key: &str) -> Option<String> {
    run(worktree, ["config", "--get", key]).ok().map(|value| value.trim().to_owned()).filter(|value| !value.is_empty())
}

fn ref_exists(worktree: &Path, name: &str) -> bool {
    run(worktree, ["show-ref", "--verify", "--quiet", name]).is_ok()
}

/// The remote's default branch from `refs/remotes/<remote>/HEAD`, when recorded.
fn recorded_default_branch(worktree: &Path, remote: &str) -> Option<String> {
    let head = run(worktree, ["symbolic-ref", "-q", &format!("refs/remotes/{remote}/HEAD")]).ok()?;
    head.trim().strip_prefix(&format!("refs/remotes/{remote}/")).map(str::to_owned)
}

/// A git command that talks to a remote and must never wait on a person.
fn no_prompt_git(worktree: &Path) -> Command {
    let mut command = git_command(worktree);
    command
        .args(["-c", "core.askPass="])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env_remove("GIT_ASKPASS")
        .env_remove("SSH_ASKPASS");
    command
}

/// Ask the remote which branch its HEAD names, without recording the answer.
/// `Ok(None)`: it answered but named none.
fn ask_remote_default_branch(worktree: &Path, remote: &str) -> Result<Result<Option<String>, PushRefusal>, BridgeError> {
    let mut command = no_prompt_git(worktree);
    command.args(["ls-remote", "--symref", "--", remote, "HEAD"]);
    let Some(output) = command_output_with_input(
        &mut command,
        None,
        git_deadline_or(worktree, REMOTE_HEAD_DEADLINE),
        MAX_GIT_OUTPUT_BYTES,
    )?
    else {
        return Ok(Err(PushRefusal::RemoteQueryTimedOut));
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Ok(Err(classify_push_failure("", &stderr)
            .unwrap_or_else(|| PushRefusal::RemoteUnreachable(strip_credentials(&tail_text(stderr.as_bytes(), HOOK_OUTPUT_LIMIT))))));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(Ok(stdout.lines().find_map(|line| {
        let (target, name) = line.strip_prefix("ref: ")?.split_once('\t')?;
        if name.trim() != "HEAD" {
            return None;
        }
        target.trim().strip_prefix("refs/heads/").map(str::to_owned)
    })))
}

/// How a branch's upstream reads to a person: `origin/main`.
fn upstream_name(remote: &str, merge: &str) -> String {
    let branch = merge.strip_prefix("refs/heads/").unwrap_or(merge);
    if remote == "." {
        branch.to_owned()
    } else {
        format!("{remote}/{branch}")
    }
}

/// Decide what a push of this checkout's branch would send, or why not.
/// Nothing is fetched or pushed and nothing is written; when no default branch
/// is recorded the remote is asked for one.
pub fn plan_push(worktree: &Path) -> Result<Result<PushPlan, PushRefusal>, BridgeError> {
    let Some(branch) = symbolic_branch(worktree) else {
        return Ok(Err(PushRefusal::DetachedHead));
    };
    let head_sha = run(worktree, ["rev-parse", "--verify", "HEAD"])?.trim().to_owned();
    let upstream_remote = config_value(worktree, &format!("branch.{branch}.remote"));
    let (remote, configured) = match choose_remote(worktree, &branch)? {
        Ok(chosen) => chosen,
        Err(refusal) => return Ok(Err(refusal)),
    };
    // A push remote configured apart from the upstream (a fork workflow)
    // leaves the upstream where it is.
    let keep_upstream = configured && upstream_remote.as_ref().is_some_and(|pull| *pull != remote);
    let urls = remote_push_urls(worktree, &remote);
    let remote_url = match urls.as_slice() {
        [] => return Err(BridgeError::Git(format!("remote `{remote}` has no URL"))),
        [url] => url.clone(),
        _ => return Ok(Err(PushRefusal::MultiplePushUrls { remote })),
    };
    if remote_is_mirror(worktree, &remote) {
        return Ok(Err(PushRefusal::MirrorRemote { remote }));
    }
    if branch == "main" || branch == "master" {
        return Ok(Err(PushRefusal::DefaultBranch { remote, branch }));
    }
    let default_branch = match recorded_default_branch(worktree, &remote) {
        Some(default) => default,
        None => match ask_remote_default_branch(worktree, &remote)? {
            Ok(Some(default)) => default,
            Ok(None) => return Ok(Err(PushRefusal::DefaultBranchUnknown { remote })),
            Err(refusal) => return Ok(Err(refusal)),
        },
    };
    if default_branch == branch {
        return Ok(Err(PushRefusal::DefaultBranch { remote, branch }));
    }
    let merge_ref = format!("refs/heads/{branch}");
    let previous_upstream = match (upstream_remote, config_value(worktree, &format!("branch.{branch}.merge"))) {
        (Some(old_remote), Some(old_merge)) if !keep_upstream && (old_remote != remote || old_merge != merge_ref) => {
            Some(upstream_name(&old_remote, &old_merge))
        }
        _ => None,
    };
    let tracking = format!("refs/remotes/{remote}/{branch}");
    let base = if ref_exists(worktree, &tracking) {
        Some(tracking)
    } else {
        [default_branch, "main".to_owned(), "master".to_owned()]
            .into_iter()
            .map(|name| format!("refs/remotes/{remote}/{name}"))
            .find(|name| ref_exists(worktree, name))
    };
    let commits_ahead = base.and_then(|base| {
        run(worktree, ["rev-list", "--count", &format!("{base}..{head_sha}")]).ok()?.trim().parse().ok()
    });
    Ok(Ok(PushPlan {
        display_url: display_remote_url(&remote_url),
        target: PushTarget { branch, head_sha, remote, remote_url, keep_upstream },
        commits_ahead,
        previous_upstream,
    }))
}

/// The host's own sentence for a push approval.
pub fn describe_push(plan: &PushPlan) -> String {
    let PushTarget { branch, head_sha, remote, .. } = &plan.target;
    let what = match plan.commits_ahead {
        Some(1) => format!("Push 1 commit on `{branch}`"),
        Some(count) => format!("Push {count} commits on `{branch}`"),
        None => format!("Push the branch `{branch}`"),
    };
    let mut statement = format!("{what} (head {}) to `{remote}` at {}.", short_sha(head_sha), plan.display_url);
    if let Some(previous) = &plan.previous_upstream {
        statement.push_str(&format!(" Its upstream changes from `{previous}` to `{remote}/{branch}`."));
    }
    statement
}

/// The remote a push of `branch` goes to, in Git's own order: the branch's
/// `pushRemote`, else `remote.pushDefault`, else its upstream remote, when
/// that remote still exists; else `origin`, else the only remote. Never
/// guesses between several. The flag says the remote came from configuration.
fn choose_remote(worktree: &Path, branch: &str) -> Result<Result<(String, bool), PushRefusal>, BridgeError> {
    let remotes: Vec<String> = run(worktree, ["remote"])?
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect();
    if remotes.is_empty() {
        return Ok(Err(PushRefusal::NoRemote));
    }
    // In a fork workflow the upstream remote is the repository pulled from,
    // not the one the person pushes to.
    let push_remote = config_value(worktree, &format!("branch.{branch}.pushRemote"))
        .or_else(|| config_value(worktree, "remote.pushDefault"))
        .or_else(|| config_value(worktree, &format!("branch.{branch}.remote")));
    Ok(match push_remote.filter(|remote| remotes.contains(remote)) {
        Some(remote) => Ok((remote, true)),
        None if remotes.iter().any(|remote| remote == "origin") => Ok(("origin".to_owned(), false)),
        None if remotes.len() == 1 => Ok((remotes[0].clone(), false)),
        None => Err(PushRefusal::AmbiguousRemote(remotes)),
    })
}

/// The chat's own branch and its head commit. `None`: detached HEAD.
pub fn branch_and_head(worktree: &Path) -> Result<Option<(String, String)>, BridgeError> {
    let Some(branch) = symbolic_branch(worktree) else {
        return Ok(None);
    };
    let head = run(worktree, ["rev-parse", "--verify", "HEAD"])?.trim().to_owned();
    Ok(Some((branch, head)))
}

/// Whether `name` is a branch name Git accepts and no command line could read
/// as an option.
pub fn valid_branch_name(worktree: &Path, name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && run(worktree, ["check-ref-format", &format!("refs/heads/{name}")]).is_ok()
}

/// The remote a pull request's head branch was pushed to, and its address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestRemote {
    pub name: String,
    /// Its one push URL, after Git's own rewriting: the address a push of the
    /// branch actually reaches.
    pub push_url: String,
    /// Its fetch URL, when it has one.
    pub fetch_url: Option<String>,
}

/// The remote a pull request for `branch` is opened from: exactly the remote
/// and push URL [`plan_push`] picks, with the same refusals for several push
/// URLs and for a mirror.
pub fn pull_request_remote(worktree: &Path, branch: &str) -> Result<Result<PullRequestRemote, PushRefusal>, BridgeError> {
    let name = match choose_remote(worktree, branch)? {
        Ok((name, _)) => name,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let push_url = match remote_push_urls(worktree, &name).as_slice() {
        [] => return Err(BridgeError::Git(format!("remote `{name}` has no URL"))),
        [url] => url.clone(),
        _ => return Ok(Err(PushRefusal::MultiplePushUrls { remote: name })),
    };
    if remote_is_mirror(worktree, &name) {
        return Ok(Err(PushRefusal::MirrorRemote { remote: name }));
    }
    let fetch_url = run(worktree, ["remote", "get-url", "--", &name])
        .ok()
        .map(|url| url.trim().to_owned())
        .filter(|url| !url.is_empty());
    Ok(Ok(PullRequestRemote { name, push_url, fetch_url }))
}

/// What one `git ls-remote` said about a remote: the branch its HEAD names and
/// the commit of each branch asked for that it has.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RemoteBranches {
    pub default_branch: Option<String>,
    /// The commit the remote's HEAD is at.
    pub default_sha: Option<String>,
    pub heads: std::collections::BTreeMap<String, String>,
}

impl RemoteBranches {
    /// The commit of `branch` on the remote, if it has that branch.
    pub fn branch_sha(&self, branch: &str) -> Option<&str> {
        self.heads.get(branch).map(String::as_str).or_else(|| {
            (self.default_branch.as_deref() == Some(branch)).then_some(self.default_sha.as_deref()).flatten()
        })
    }
}

/// Read the default branch and the named branches at `address` (a remote URL)
/// in one `git ls-remote --symref`, without a prompt and within 15 seconds.
/// Nothing is fetched or recorded.
pub fn read_remote_branches(
    worktree: &Path,
    address: &str,
    branches: &[&str],
) -> Result<Result<RemoteBranches, PushRefusal>, BridgeError> {
    let mut command = no_prompt_git(worktree);
    command.args(["ls-remote", "--symref", "--", address, "HEAD"]);
    for branch in branches {
        command.arg(format!("refs/heads/{branch}"));
    }
    let Some(output) = command_output_with_input(
        &mut command,
        None,
        git_deadline_or(worktree, REMOTE_HEAD_DEADLINE),
        MAX_GIT_OUTPUT_BYTES,
    )?
    else {
        return Ok(Err(PushRefusal::RemoteQueryTimedOut));
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Ok(Err(classify_push_failure("", &stderr)
            .unwrap_or_else(|| PushRefusal::RemoteUnreachable(strip_credentials(&tail_text(stderr.as_bytes(), HOOK_OUTPUT_LIMIT))))));
    }
    let mut read = RemoteBranches::default();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if let Some(symref) = line.strip_prefix("ref: ") {
            if let Some((target, "HEAD")) = symref.split_once('\t').map(|(target, name)| (target, name.trim())) {
                read.default_branch = target.trim().strip_prefix("refs/heads/").map(str::to_owned);
            }
            continue;
        }
        let Some((sha, name)) = line.split_once('\t') else { continue };
        if name.trim() == "HEAD" {
            read.default_sha = Some(sha.trim().to_owned());
            continue;
        }
        // A pattern matches a ref's tail, so keep exact names only.
        if let Some(branch) = name.trim().strip_prefix("refs/heads/") {
            if branches.contains(&branch) {
                read.heads.insert(branch.to_owned(), sha.trim().to_owned());
            }
        }
    }
    Ok(Ok(read))
}

/// A tool's own words fit to show: the last `limit` bytes, without credentials.
pub(crate) fn bounded_detail(text: &str, limit: usize) -> String {
    strip_credentials(&tail_text(text.as_bytes(), limit))
}

/// How many commits `head` has that `base` lacks, when `base` is a commit
/// this repository has. `None`: the base was never fetched here.
pub fn commits_not_in(worktree: &Path, base_sha: &str, head_sha: &str) -> Option<i64> {
    run(worktree, ["cat-file", "-e", &format!("{base_sha}^{{commit}}")]).ok()?;
    run(worktree, ["rev-list", "--count", &format!("{base_sha}..{head_sha}")]).ok()?.trim().parse().ok()
}

/// The remote's reason from a porcelain `[remote rejected] (reason)` summary,
/// with any `remote:` lines it printed, bounded and without credentials.
fn remote_rejection_text(summary: &str, stderr: &str) -> String {
    let reason = summary
        .split_once('(')
        .and_then(|(_, rest)| rest.rsplit_once(')'))
        .map_or(summary, |(reason, _)| reason)
        .trim();
    let mut text = reason.to_owned();
    let said: Vec<&str> = stderr
        .lines()
        .filter_map(|line| line.strip_prefix("remote:"))
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if !said.is_empty() {
        text.push('\n');
        text.push_str(&said.join("\n"));
    }
    strip_credentials(&tail_text(text.as_bytes(), REMOTE_REASON_LIMIT))
}

fn classify_push_failure(stdout: &str, stderr: &str) -> Option<PushRefusal> {
    let rejected = stdout
        .lines()
        .find(|line| line.starts_with("!\t"))
        .map(|line| line.rsplit('\t').next().unwrap_or(line).to_owned());
    if let Some(summary) = &rejected {
        if summary.starts_with("[remote rejected]") {
            return Some(PushRefusal::RemoteRejected(remote_rejection_text(summary, stderr)));
        }
        if ["non-fast-forward", "fetch first", "stale info"].iter().any(|marker| summary.contains(marker)) {
            return Some(PushRefusal::NonFastForward(summary.clone()));
        }
    }
    let lower = stderr.to_ascii_lowercase();
    let detail = strip_credentials(&tail_text(stderr.as_bytes(), HOOK_OUTPUT_LIMIT));
    if [
        "authentication failed",
        "could not read username",
        "could not read password",
        "terminal prompts disabled",
        "permission denied",
        "access denied",
        "returned error: 401",
        "returned error: 403",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return Some(PushRefusal::AuthFailed(detail));
    }
    if [
        "could not resolve host",
        "connection refused",
        "connection timed out",
        "network is unreachable",
        "does not appear to be a git repository",
        "could not read from remote repository",
        "unable to access",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return Some(PushRefusal::RemoteUnreachable(detail));
    }
    None
}

/// Push the approved commit, refusing if the branch, its head, or the remote's
/// push URLs moved since approval. Never forces; never prompts.
pub fn push_target(worktree: &Path, target: &PushTarget) -> Result<Result<PushOutcome, PushRefusal>, BridgeError> {
    let current = symbolic_branch(worktree);
    if current.as_deref() != Some(target.branch.as_str()) {
        return Ok(Err(PushRefusal::BranchChanged { approved: target.branch.clone(), current }));
    }
    let head = run(worktree, ["rev-parse", "--verify", "HEAD"])?.trim().to_owned();
    if head != target.head_sha {
        return Ok(Err(PushRefusal::HeadMoved { approved: target.head_sha.clone(), current: head }));
    }
    if remote_is_mirror(worktree, &target.remote) {
        return Ok(Err(PushRefusal::MirrorRemote { remote: target.remote.clone() }));
    }
    if remote_push_urls(worktree, &target.remote) != [target.remote_url.clone()] {
        return Ok(Err(PushRefusal::RemoteChanged { remote: target.remote.clone() }));
    }
    send_push(worktree, target)
}

/// Send `head_sha` (not whatever the branch points at by now) to the branch on
/// the remote, alone: no tags, no submodules. Then record the upstream.
fn send_push(worktree: &Path, target: &PushTarget) -> Result<Result<PushOutcome, PushRefusal>, BridgeError> {
    let merge_ref = format!("refs/heads/{}", target.branch);
    let had_upstream = config_value(worktree, &format!("branch.{}.remote", target.branch)).as_deref() == Some(target.remote.as_str())
        && config_value(worktree, &format!("branch.{}.merge", target.branch)).as_deref() == Some(merge_ref.as_str());
    let refspec = format!("{}:{merge_ref}", target.head_sha);
    let mut command = no_prompt_git(worktree);
    command.args([
        "push",
        "--porcelain",
        "--no-follow-tags",
        "--recurse-submodules=no",
        // A remote may be named like an option (`--force`); it is never read as one.
        "--",
        target.remote.as_str(),
        refspec.as_str(),
    ]);
    let ran = run_with_hooks(command, None, git_deadline_or(worktree, PUSH_DEADLINE), false)?;
    let Some(status) = ran.status else {
        return Ok(Err(PushRefusal::TimedOut));
    };
    let stdout = String::from_utf8_lossy(&ran.stdout);
    let stderr = String::from_utf8_lossy(&ran.stderr);
    // A `!` line is a refused ref whatever the exit status says.
    let any_rejected = stdout.lines().any(|line| line.starts_with("!\t"));
    if !status.success() || any_rejected {
        if let Some(refusal) = classify_push_failure(&stdout, &stderr) {
            return Ok(Err(refusal));
        }
        if has_hook(worktree, &["pre-push"]) {
            return Ok(Err(PushRefusal::HookFailed(two_tails(&ran.stdout, &ran.stderr, HOOK_OUTPUT_LIMIT))));
        }
        return Err(BridgeError::Git(strip_credentials(&tail_text(stderr.as_bytes(), HOOK_OUTPUT_LIMIT))));
    }
    let up_to_date = stdout.lines().any(|line| line.starts_with("=\t"));
    let set_upstream = !target.keep_upstream && !had_upstream && record_upstream(worktree, &target.remote, &target.branch);
    Ok(Ok(PushOutcome { up_to_date, set_upstream }))
}

/// Point the branch's upstream at the pushed remote branch. A failure here
/// leaves the push standing; the caller reports the upstream as not set.
fn record_upstream(worktree: &Path, remote: &str, branch: &str) -> bool {
    if ref_exists(worktree, &format!("refs/remotes/{remote}/{branch}")) {
        let upstream = format!("--set-upstream-to={remote}/{branch}");
        return run(worktree, ["branch", upstream.as_str(), branch]).is_ok();
    }
    run(worktree, ["config", &format!("branch.{branch}.remote"), remote]).is_ok()
        && run(worktree, ["config", &format!("branch.{branch}.merge"), &format!("refs/heads/{branch}")]).is_ok()
}

#[cfg(test)]
pub(crate) mod test_overrides {
    use std::path::{Path, PathBuf};
    use std::sync::{LazyLock, Mutex};
    use std::time::Duration;

    struct Entry {
        id: u64,
        root: PathBuf,
        binary: Option<PathBuf>,
        deadline: Option<Duration>,
    }

    struct State {
        next_id: u64,
        entries: Vec<Entry>,
    }

    static OVERRIDES: LazyLock<Mutex<State>> = LazyLock::new(|| {
        Mutex::new(State {
            next_id: 1,
            entries: Vec::new(),
        })
    });

    pub(crate) struct Guard {
        id: u64,
    }

    impl Drop for Guard {
        fn drop(&mut self) {
            let mut state = OVERRIDES
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.entries.retain(|entry| entry.id != self.id);
        }
    }

    fn normalize(path: &Path) -> PathBuf {
        std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    }

    pub(crate) fn install(
        root: &Path,
        binary: Option<PathBuf>,
        deadline: Option<Duration>,
    ) -> Guard {
        let mut state = OVERRIDES
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let id = state.next_id;
        state.next_id += 1;
        state.entries.push(Entry {
            id,
            root: normalize(root),
            binary,
            deadline,
        });
        Guard { id }
    }

    pub(crate) fn binary_for(cwd: &Path) -> Option<PathBuf> {
        let normalized = normalize(cwd);
        let state = OVERRIDES
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .entries
            .iter()
            .rev()
            .find(|entry| normalized.starts_with(&entry.root) && entry.binary.is_some())
            .and_then(|entry| entry.binary.clone())
    }

    pub(crate) fn deadline_for(cwd: &Path) -> Option<Duration> {
        let normalized = normalize(cwd);
        let state = OVERRIDES
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .entries
            .iter()
            .rev()
            .find(|entry| normalized.starts_with(&entry.root) && entry.deadline.is_some())
            .and_then(|entry| entry.deadline)
    }

    /// RAII helper that creates the release trigger file on drop so a panicking
    /// test never leaves a background thread blocked inside a slow-Git wrapper.
    #[cfg(unix)]
    pub(crate) struct GateRelease {
        path: PathBuf,
    }

    #[cfg(unix)]
    impl GateRelease {
        pub(crate) fn release(&self) {
            if std::fs::write(&self.path, b"go\n").is_err() {}
        }
    }

    #[cfg(unix)]
    impl Drop for GateRelease {
        fn drop(&mut self) {
            self.release();
        }
    }

    /// Create an executable Git wrapper script in `script_dir` that signals
    /// `entered` and blocks until `release` exists whenever any argument equals
    /// `match_arg`, then execs the real `git`.
    #[cfg(unix)]
    pub(crate) fn write_gated_git_wrapper(
        script_dir: &Path,
        name: &str,
        match_arg: &str,
    ) -> (PathBuf, PathBuf, GateRelease) {
        use std::os::unix::fs::PermissionsExt;
        let script = script_dir.join(format!("slow-git-{name}.sh"));
        let entered = script_dir.join(format!("slow-git-{name}.entered"));
        let release = script_dir.join(format!("slow-git-{name}.release"));
        let body = format!(
            "#!/bin/sh\nmatched=0\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"{match_arg}\" ]; then\n    matched=1\n    break\n  fi\ndone\nif [ \"$matched\" = \"1\" ] && [ ! -f \"{release}\" ]; then\n  : > \"{entered}\"\n  while [ ! -f \"{release}\" ]; do\n    sleep 0.01\n  done\nfi\nexec git \"$@\"\n",
            match_arg = match_arg,
            entered = entered.display(),
            release = release.display(),
        );
        std::fs::write(&script, body).unwrap();
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();
        (script, entered, GateRelease { path: release })
    }

    /// Poll until `path` exists or fail after `timeout`.
    #[cfg(unix)]
    pub(crate) fn wait_for_marker(path: &Path, timeout: Duration) {
        let deadline = std::time::Instant::now() + timeout;
        while !path.exists() {
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for slow-Git marker {}",
                path.display()
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(unix)]
    fn slow_repository_process_and_inherited_pipes_have_a_deadline() {
        let started = std::time::Instant::now();
        let result = command_output_deadline(Command::new("sh").args(["-c", "sleep 10 & wait"]), std::time::Duration::from_millis(50));
        assert!(result.unwrap_err().to_string().contains("timed out"));
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        let output = command_output_deadline(Command::new("git").arg("--version"), std::time::Duration::from_secs(2)).unwrap();
        assert!(output.status.success());
    }

    #[test]
    #[cfg(unix)]
    fn oversized_git_output_preserves_the_callers_truncated_prefix() {
        let root = tempfile::tempdir().unwrap();
        let args = ["-c", "alias.large-output=!dd if=/dev/zero bs=1048576 count=17 2>/dev/null", "large-output"];
        let prefix = run_bounded_bytes(root.path(), args, 64 * 1024, &[0]).unwrap();
        assert!(prefix.truncated);
        assert_eq!(prefix.stdout, vec![0; 64 * 1024]);
        let whole = command_output_deadline(git_command(root.path()).args(args), std::time::Duration::from_secs(10));
        assert!(whole.unwrap_err().to_string().contains("output limit"));
        let empty = run_bounded_bytes(root.path(), ["--version"], 0, &[0]).unwrap();
        assert!(empty.truncated);
        assert!(empty.stdout.is_empty());
    }

    fn review_fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(root.path()).unwrap();
        let remote = base.join("github.git");
        let local = base.join("local");
        std::fs::create_dir(&local).unwrap();
        git(&local, &["init", "-q", "-b", "main"]);
        git(&local, &["config", "user.email", "t@example.invalid"]);
        git(&local, &["config", "user.name", "T"]);
        git(&local, &["config", "commit.gpgsign", "false"]);
        std::fs::write(local.join("a.txt"), "a\n").unwrap();
        git(&local, &["add", "."]);
        git(&local, &["commit", "-q", "-m", "base"]);
        git(&base, &["init", "-q", "--bare", "-b", "main", remote.to_str().unwrap()]);
        git(&local, &["remote", "add", "origin", remote.to_str().unwrap()]);
        git(&local, &["push", "-q", "origin", "main"]);
        // The PR: a commit pushed to refs/pull/7/head and to no branch.
        git(&local, &["checkout", "-q", "-b", "feature"]);
        std::fs::write(local.join("new.txt"), "only in the PR\n").unwrap();
        git(&local, &["add", "."]);
        git(&local, &["commit", "-q", "-m", "pr"]);
        git(&local, &["push", "-q", "origin", "HEAD:refs/pull/7/head"]);
        git(&local, &["checkout", "-q", "main"]);
        git(&local, &["branch", "-q", "-D", "feature"]);
        (root, local, base)
    }

    #[test]
    fn fetching_a_pull_ref_returns_its_head_and_never_touches_the_checkout() {
        let (_root, local, _base) = review_fixture();
        let head_before = git(&local, &["rev-parse", "HEAD"]);
        let fetched = fetch_ref(&local, "origin", "refs/pull/7/head", "refs/bridge/reviews/pr-7").unwrap();
        assert_eq!(fetched.len(), 40);
        assert_eq!(resolve_commit(&local, "refs/bridge/reviews/pr-7").unwrap(), fetched);
        assert_eq!(git(&local, &["rev-parse", "HEAD"]), head_before, "HEAD is unchanged");
        assert_eq!(git(&local, &["symbolic-ref", "--short", "HEAD"]), "main");
        assert_eq!(git(&local, &["status", "--porcelain"]), "", "the checkout is clean");
        assert!(!local.join("new.txt").exists());
        assert!(fetch_ref(&local, "origin", "refs/pull/99/head", "refs/bridge/reviews/pr-99").is_err());
        assert!(resolve_commit(&local, "refs/bridge/nothing").is_err());
        assert_eq!(merge_base(&local, "main", &fetched).unwrap(), head_before);
    }

    #[test]
    fn a_detached_worktree_has_no_branch_and_force_removal_unregisters_it() {
        let (_root, local, base) = review_fixture();
        let head = fetch_ref(&local, "origin", "refs/pull/7/head", "refs/bridge/reviews/pr-7").unwrap();
        let path = base.join("worktrees/reviews/pr-7-0123456789ab-1");
        add_detached_worktree(&local, &path, &head).unwrap();
        assert_eq!(std::fs::read_to_string(path.join("new.txt")).unwrap(), "only in the PR\n");
        let entry = list_worktrees(&local).unwrap().into_iter().find(|entry| entry.path == path).unwrap();
        assert!(entry.detached && entry.branch.is_none());
        assert_eq!(git(&local, &["branch", "--list"]), "* main", "no branch was created");
        std::fs::write(path.join("scratch.txt"), "dirty\n").unwrap();
        force_remove_worktree(&local, &path).unwrap();
        assert!(!path.exists());
        assert!(list_worktrees(&local).unwrap().iter().all(|entry| entry.path != path));
        let files = diff_files(&local, "main", &head).unwrap();
        assert_eq!(files, [DiffFile { path: "new.txt".into(), previous_path: None, status: "added", additions: Some(1), deletions: Some(0) }]);
        let (patch, truncated) = diff_patch(&local, "main", &head, 1 << 20).unwrap();
        assert!(!truncated && String::from_utf8_lossy(&patch).contains("+only in the PR"));
        let (_, truncated) = diff_patch(&local, "main", &head, 10).unwrap();
        assert!(truncated);
    }

    #[test]
    fn no_production_git_spawn_bypasses_the_counted_constructor() {
        // The counter in `work` is only as good as this being true, and it is the
        // kind of thing a later helper reintroduces by accident. Walking the
        // crate is cheap and catches the next one.
        let source_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut offenders = Vec::new();
        let mut pending = vec![source_root.clone()];
        while let Some(directory) = pending.pop() {
            for entry in std::fs::read_dir(&directory).expect("the crate source is readable") {
                let path = entry.expect("a readable entry").path();
                if path.is_dir() {
                    pending.push(path);
                    continue;
                }
                if path.extension().is_none_or(|extension| extension != "rs") {
                    continue;
                }
                let source = std::fs::read_to_string(&path).expect("a readable module");
                // Test scaffolding is allowed to shell out however it likes, so
                // only the text above `#[cfg(test)]` is held to this.
                let production = &source[..source.find("#[cfg(test)]").unwrap_or(source.len())];
                let is_the_funnel = path.file_name().is_some_and(|name| name == "git.rs");
                for (number, line) in production.lines().enumerate() {
                    if !line.contains(r#"Command::new("git")"#) {
                        continue;
                    }
                    // git.rs declares the one permitted spawn.
                    if is_the_funnel && line.contains("let mut command") {
                        continue;
                    }
                    offenders.push(format!(
                        "{}:{}",
                        path.file_name().unwrap().to_string_lossy(),
                        number + 1
                    ));
                }
            }
        }
        assert!(
            offenders.is_empty(),
            "these spawn git outside git_command, so the store-only counter cannot see them: {offenders:?}"
        );
    }

    fn git(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn repository() -> (tempfile::TempDir, PathBuf) {
        let fixture = tempfile::tempdir().unwrap();
        let repo = fixture.path().join("task");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q"]);
        git(
            &repo,
            &["config", "user.email", "bridge-test@example.invalid"],
        );
        git(
            &repo,
            &["config", "commit.gpgsign", "false"],
        );
        git(&repo, &["config", "user.name", "Bridge Test"]);
        std::fs::write(repo.join("shared.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "fixture", "-q"]);
        (fixture, repo)
    }

    fn commit_file(worktree: &Path, path: &str, contents: &str, message: &str) {
        let file = worktree.join(path);
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(file, contents).unwrap();
        git(worktree, &["add", "."]);
        git(worktree, &["commit", "-m", message, "-q"]);
    }

    fn paths(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn lists_and_switches_only_existing_local_branches() {
        let (_fixture, repo) = repository();
        let initial = current_branch(&repo).unwrap();
        git(&repo, &["branch", "feature"]);

        let listed = list_branches(&repo).unwrap();
        assert_eq!(listed.current.as_deref(), Some(initial.as_str()));
        assert!(listed.branches.contains(&initial));
        assert!(listed.branches.contains(&"feature".to_owned()));

        let switched = checkout_branch(&repo, "feature", false).unwrap();
        assert_eq!(switched.current.as_deref(), Some("feature"));
        assert!(checkout_branch(&repo, "--detach", false).is_err());
    }

    #[test]
    fn branch_switch_treats_an_option_shaped_ref_as_a_branch() {
        let (_fixture, repo) = repository();
        git(&repo, &["update-ref", "refs/heads/--detach", "HEAD"]);

        let switched = checkout_branch(&repo, "--detach", false).unwrap();
        assert_eq!(switched.current.as_deref(), Some("--detach"));
    }

    #[test]
    fn branch_switch_refuses_active_or_dirty_workspaces() {
        let (_fixture, repo) = repository();
        git(&repo, &["branch", "feature"]);

        let active = checkout_branch(&repo, "feature", true).unwrap_err();
        assert!(active.to_string().contains("session is active"), "{active}");

        std::fs::write(repo.join("shared.txt"), "dirty\n").unwrap();
        let dirty = checkout_branch(&repo, "feature", false).unwrap_err();
        assert!(dirty.to_string().contains("dirty worktree"), "{dirty}");
        assert_ne!(current_branch(&repo).as_deref(), Some("feature"));
    }

    #[test]
    fn creates_safe_slug() {
        assert_eq!(slug(" Add OAuth / callbacks! "), "add-oauth-callbacks");
    }
    #[test]
    fn city_pool_is_unique() {
        let mut v = CITIES.to_vec();
        v.sort();
        v.dedup();
        assert_eq!(v.len(), CITIES.len());
    }
    #[test]
    fn clean_worktree_can_be_created_and_archived() {
        let (fixture, repo) = repository();
        let worktree = fixture.path().join("Kyoto");
        create_worktree(&repo, &worktree, "bridge/archive-test").unwrap();
        assert!(worktree.exists());
        remove_worktree(&repo, &worktree).unwrap();
        assert!(!worktree.exists());
    }

    #[test]
    fn normalized_overlap_is_shared_with_policy() {
        assert!(owned_paths_overlap(&paths(&["src/**"]), &paths(&["src/auth/store.rs"])).unwrap());
        assert!(owned_paths_overlap(&paths(&["src/auth/*.rs"]), &paths(&["src/auth/**"])).unwrap());
        assert!(!owned_paths_overlap(&paths(&["src/**"]), &paths(&["tests/**"])).unwrap());
        assert!(owned_paths_overlap(&paths(&["../secret"]), &paths(&["src/**"])).is_err());
    }

    #[test]
    fn checkpoint_metadata_requires_clean_tree_and_forest_entry() {
        let (_fixture, repo) = repository();
        let checkpoint = record_clean_checkpoint(&repo, "session-1", "entry-checkpoint").unwrap();
        assert_eq!(checkpoint.session_id, "session-1");
        assert_eq!(checkpoint.forest_entry_id, "entry-checkpoint");
        assert_eq!(checkpoint.commit, git(&repo, &["rev-parse", "HEAD"]));
        assert!(!checkpoint.branch.is_empty());
        assert!(record_clean_checkpoint(&repo, "session-1", "").is_err());

        std::fs::write(repo.join("dirty.txt"), "dirty\n").unwrap();
        assert!(record_clean_checkpoint(&repo, "session-1", "entry-2").is_err());
    }

    #[test]
    fn conversation_branch_only_has_no_filesystem_effect() {
        let (_fixture, repo) = repository();
        let head = git(&repo, &["rev-parse", "HEAD"]);
        let status = git(&repo, &["status", "--porcelain"]);
        let contents = std::fs::read_to_string(repo.join("shared.txt")).unwrap();

        let operation = branch_conversation_only();

        assert_eq!(operation, WorkspaceOperation::ConversationBranchOnly);
        assert!(!operation.mutates_filesystem());
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(git(&repo, &["status", "--porcelain"]), status);
        assert_eq!(
            std::fs::read_to_string(repo.join("shared.txt")).unwrap(),
            contents
        );
        assert!(WorkspaceOperation::ConversationBranchWithChildWorktree.mutates_filesystem());
        assert!(WorkspaceOperation::RestoreRecordedGitCheckpoint.mutates_filesystem());
        assert!(!WorkspaceOperation::ExtractWorkerChanges.mutates_filesystem());
    }

    #[test]
    fn disjoint_workers_create_integrate_and_remove_round_trip() {
        let (fixture, repo) = repository();
        let namespace = fixture.path().join("worker-worktrees");
        let worker_a = create_child_worktree(
            &repo,
            &namespace,
            "session-a",
            "bridge/worker-a",
            &paths(&["src/a/**"]),
            &[],
        )
        .unwrap();
        let worker_b = create_child_worktree(
            &repo,
            &namespace,
            "session-b",
            "bridge/worker-b",
            &paths(&["src/b/**"]),
            &[ActiveWriter {
                session_id: worker_a.session_id.clone(),
                owned_paths: worker_a.owned_paths.clone(),
            }],
        )
        .unwrap();
        assert_eq!(worker_a.base_commit, worker_b.base_commit);
        assert_ne!(worker_a.path, worker_b.path);

        commit_file(&worker_a.path, "src/a/result.txt", "worker a\n", "worker a");
        commit_file(&worker_b.path, "src/b/result.txt", "worker b\n", "worker b");
        let extracted_a = extract_worker_changes(&repo, &worker_a.path).unwrap();
        let extracted_b = extract_worker_changes(&repo, &worker_b.path).unwrap();
        assert_eq!(extracted_a.changed_paths, vec!["src/a/result.txt"]);
        assert_eq!(extracted_b.changed_paths, vec!["src/b/result.txt"]);
        assert_eq!(extracted_a.commits.len(), 1);
        assert!(extracted_a.patch.contains("worker a"));

        assert_eq!(
            integrate_worker_changes(&repo, &worker_a.path, false).unwrap(),
            IntegrationResult::Integrated
        );
        assert_eq!(
            integrate_worker_changes(&repo, &worker_b.path, false).unwrap(),
            IntegrationResult::Integrated
        );
        assert_eq!(
            std::fs::read_to_string(repo.join("src/a/result.txt")).unwrap(),
            "worker a\n"
        );
        assert_eq!(
            std::fs::read_to_string(repo.join("src/b/result.txt")).unwrap(),
            "worker b\n"
        );

        safe_remove_worker_worktree(&repo, &worker_a.path, false).unwrap();
        safe_remove_worker_worktree(&repo, &worker_b.path, false).unwrap();
        assert!(!worker_a.path.exists());
        assert!(!worker_b.path.exists());
    }

    #[test]
    fn overlapping_workers_are_rejected_before_creation() {
        let (fixture, repo) = repository();
        let namespace = fixture.path().join("worker-worktrees");
        let active = ActiveWriter {
            session_id: "active-writer".into(),
            owned_paths: paths(&["src/auth/**"]),
        };
        let rejected_path = worker_worktree_path(&namespace, &repo, "overlap").unwrap();
        let result = create_child_worktree(
            &repo,
            &namespace,
            "overlap",
            "bridge/overlap",
            &paths(&["src/auth/store.rs"]),
            std::slice::from_ref(&active),
        );
        assert!(result.is_err());
        assert!(!rejected_path.exists());

        let disjoint = create_child_worktree(
            &repo,
            &namespace,
            "disjoint",
            "bridge/disjoint",
            &paths(&["tests/**"]),
            &[active],
        )
        .unwrap();
        safe_remove_worker_worktree(&repo, &disjoint.path, false).unwrap();
    }

    #[test]
    fn dirty_or_active_worker_removal_is_blocked() {
        let (fixture, repo) = repository();
        let worker = create_child_worktree(
            &repo,
            &fixture.path().join("workers"),
            "worker",
            "bridge/removal-worker",
            &paths(&["src/**"]),
            &[],
        )
        .unwrap();
        assert!(safe_remove_worker_worktree(&repo, &worker.path, true).is_err());
        assert!(worker.path.exists());

        std::fs::write(worker.path.join("dirty.txt"), "dirty\n").unwrap();
        assert!(safe_remove_worker_worktree(&repo, &worker.path, false).is_err());
        assert!(worker.path.exists());
        std::fs::remove_file(worker.path.join("dirty.txt")).unwrap();
        safe_remove_worker_worktree(&repo, &worker.path, false).unwrap();
    }

    #[test]
    fn restore_checkpoint_requires_clean_inactive_tree() {
        let (_fixture, repo) = repository();
        let checkpoint = record_clean_checkpoint(&repo, "session", "checkpoint-entry").unwrap();
        commit_file(&repo, "shared.txt", "new state\n", "new state");
        let current_head = git(&repo, &["rev-parse", "HEAD"]);
        assert!(restore_recorded_checkpoint(&repo, &checkpoint, true).is_err());
        assert_eq!(
            std::fs::read_to_string(repo.join("shared.txt")).unwrap(),
            "new state\n"
        );

        std::fs::write(repo.join("dirty.txt"), "dirty\n").unwrap();
        assert!(restore_recorded_checkpoint(&repo, &checkpoint, false).is_err());
        std::fs::remove_file(repo.join("dirty.txt")).unwrap();

        restore_recorded_checkpoint(&repo, &checkpoint, false).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.join("shared.txt")).unwrap(),
            "base\n"
        );
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), current_head);
        assert!(!git(&repo, &["status", "--porcelain"]).is_empty());
    }

    /// Git quotes non-ASCII paths by default (`"src/caf\303\251.rs"`), which would
    /// make every comparison against an owned-path lease fail and downgrade a
    /// correct result. Untracked directories are also collapsed to `dir/` unless
    /// asked for every file.
    #[test]
    fn derived_paths_are_unquoted_and_listed_file_by_file() {
        let (_fixture, repo) = repository();
        let base = git(&repo, &["rev-parse", "HEAD"]);
        std::fs::create_dir_all(repo.join("src/nested")).unwrap();
        std::fs::write(repo.join("src/café.rs").to_str().unwrap(), "unicode\n").unwrap();
        std::fs::write(repo.join("src/nested/deep.rs"), "deep\n").unwrap();

        let dirty = derive_repository_evidence(&repo, Some(&base)).unwrap();
        assert_eq!(
            dirty.dirty_paths,
            vec!["src/café.rs", "src/nested/deep.rs"],
            "untracked files must be listed individually and unquoted"
        );
        assert!(dirty.commits.is_empty());
        assert!(!dirty.is_empty());
        assert!(dirty.dirty());

        commit_file(&repo, "src/committed.rs", "committed\n", "add files");
        let committed = derive_repository_evidence(&repo, Some(&base)).unwrap();
        assert_eq!(committed.commits.len(), 1);
        assert!(committed
            .committed_paths
            .iter()
            .all(|path| !path.contains('\\') && !path.starts_with('"')));
        assert!(committed
            .committed_paths
            .contains(&"src/café.rs".to_owned()));
        assert!(committed
            .changed_paths()
            .contains(&"src/nested/deep.rs".to_owned()));
        assert_eq!(committed.base_commit.as_deref(), Some(base.as_str()));
        assert!(committed.diffstat().contains("insertion(s)"));
    }

    /// A "clone" whose `origin` is a local bare repository, so divergence can be
    /// exercised end to end without a network.
    fn cloned_repository() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let fixture = tempfile::tempdir().unwrap();
        let origin = fixture.path().join("origin.git");
        let seed = fixture.path().join("seed");
        std::fs::create_dir(&seed).unwrap();
        git(&seed, &["init", "-q", "-b", "main"]);
        git(
            &seed,
            &["config", "user.email", "bridge-test@example.invalid"],
        );
        git(
            &seed,
            &["config", "commit.gpgsign", "false"],
        );
        git(&seed, &["config", "user.name", "Bridge Test"]);
        std::fs::write(seed.join("shared.txt"), "base\n").unwrap();
        git(&seed, &["add", "."]);
        git(&seed, &["commit", "-q", "-m", "base"]);
        git(
            &seed,
            &["clone", "-q", "--bare", ".", origin.to_str().unwrap()],
        );
        // `seed` was the clone source, so it has no `origin` of its own.
        git(
            &seed,
            &["remote", "add", "origin", origin.to_str().unwrap()],
        );
        let clone = fixture.path().join("clone");
        git(
            fixture.path(),
            &[
                "clone",
                "-q",
                origin.to_str().unwrap(),
                clone.to_str().unwrap(),
            ],
        );
        git(
            &clone,
            &["config", "user.email", "bridge-test@example.invalid"],
        );
        git(
            &clone,
            &["config", "commit.gpgsign", "false"],
        );
        git(&clone, &["config", "user.name", "Bridge Test"]);
        (fixture, clone, seed)
    }

    /// After `git push -u` the upstream is the branch's own remote copy. The
    /// Work pane still measures against it; the gate's default base skips it and
    /// measures against `origin/main`, so pushed commits stay in view.
    #[test]
    fn default_base_divergence_skips_the_branchs_own_remote_copy() {
        let (_fixture, clone, _seed) = cloned_repository();
        git(&clone, &["checkout", "-q", "-b", "feature"]);
        std::fs::write(clone.join("feature.txt"), "one\n").unwrap();
        git(&clone, &["add", "."]);
        git(&clone, &["commit", "-q", "-m", "feature one"]);
        git(&clone, &["push", "-q", "-u", "origin", "feature"]);
        let pushed = base_branch_divergence(&clone, false);
        assert_eq!(pushed.base_ref.as_deref(), Some("origin/feature"));
        assert_eq!(pushed.ahead, 0);
        let gate = default_base_divergence(&clone);
        assert_eq!(gate.base_ref.as_deref(), Some("origin/main"));
        assert_eq!(gate.ahead, 1);
        std::fs::write(clone.join("feature.txt"), "two\n").unwrap();
        git(&clone, &["commit", "-q", "-am", "feature two"]);
        assert_eq!(default_base_divergence(&clone).ahead, 2);
        // An upstream that is another branch is still the base.
        git(&clone, &["branch", "-q", "--set-upstream-to", "origin/main"]);
        assert_eq!(default_base_divergence(&clone).base_ref.as_deref(), Some("origin/main"));
    }

    /// A remote named `upstream` whose default branch is `develop`: its
    /// advertised HEAD is the base, and without one the configured default
    /// branch on that remote is.
    #[test]
    fn default_base_reads_a_remote_not_named_origin() {
        let fixture = tempfile::tempdir().unwrap();
        let seed = fixture.path().join("seed");
        let bare = fixture.path().join("shared.git");
        let clone = fixture.path().join("clone");
        std::fs::create_dir(&seed).unwrap();
        git(&seed, &["init", "-q", "-b", "develop"]);
        git(&seed, &["config", "user.email", "bridge-test@example.invalid"]);
        git(&seed, &["config", "user.name", "Bridge Test"]);
        git(&seed, &["config", "commit.gpgsign", "false"]);
        commit_file(&seed, "shared.txt", "base\n", "base");
        git(&seed, &["clone", "-q", "--bare", ".", bare.to_str().unwrap()]);
        git(fixture.path(), &["clone", "-q", "-o", "upstream", bare.to_str().unwrap(), clone.to_str().unwrap()]);
        git(&clone, &["config", "user.email", "bridge-test@example.invalid"]);
        git(&clone, &["config", "user.name", "Bridge Test"]);
        git(&clone, &["config", "commit.gpgsign", "false"]);
        git(&clone, &["config", "init.defaultBranch", "no-such-branch"]);
        git(&clone, &["checkout", "-q", "-b", "feature"]);
        commit_file(&clone, "feature.txt", "one\n", "feature one");
        let advertised = default_base_divergence(&clone);
        assert_eq!(advertised.base_ref.as_deref(), Some("upstream/develop"));
        assert_eq!(advertised.ahead, 1);

        git(&clone, &["remote", "set-head", "upstream", "-d"]);
        assert_eq!(default_base_divergence(&clone).base_ref, None, "no HEAD, no configured name, no main");
        git(&clone, &["config", "init.defaultBranch", "develop"]);
        let configured = default_base_divergence(&clone);
        assert_eq!(configured.base_ref.as_deref(), Some("upstream/develop"), "the remote's copy beats local develop");
        assert_eq!(configured.ahead, 1);
    }

    /// No remote at all: the local default branch is the base, and a branch
    /// with nothing to measure against resolves none.
    #[test]
    fn default_base_without_a_remote_is_the_local_default_branch() {
        let (_fixture, repo) = repository();
        git(&repo, &["config", "init.defaultBranch", "no-such-branch"]);
        git(&repo, &["branch", "-M", "main"]);
        git(&repo, &["checkout", "-q", "-b", "feature"]);
        commit_file(&repo, "feature.txt", "one\n", "feature one");
        let local = default_base_divergence(&repo);
        assert_eq!(local.base_ref.as_deref(), Some("main"));
        assert_eq!(local.ahead, 1);

        git(&repo, &["branch", "-q", "-D", "main"]);
        let none = default_base_divergence(&repo);
        assert_eq!(none.base_ref, None);
        assert!(none.unavailable_reason.is_some());
    }

    /// The incident ran 67 commits behind `origin/main`, and the existing
    /// `RepositoryDivergence` could not see it: both sides of that comparison were
    /// equally stale.
    #[test]
    fn divergence_counts_commits_against_the_upstream_default_branch() {
        let (_fixture, clone, seed) = cloned_repository();
        let aligned = base_branch_divergence(&clone, false);
        assert_eq!(aligned.base_ref.as_deref(), Some("origin/main"));
        assert_eq!((aligned.behind, aligned.ahead), (0, 0));
        assert!(!aligned.should_warn());
        assert!(aligned.ref_age_seconds.is_some());

        // Upstream moves well past the workspace.
        for index in 0..BaseBranchDivergence::WARN_BEHIND + 5 {
            commit_file(
                &seed,
                "shared.txt",
                &format!("upstream {index}\n"),
                "upstream",
            );
        }
        git(&seed, &["push", "-q", "origin", "main"]);
        // And the workspace has one local commit of its own.
        commit_file(&clone, "local.txt", "local\n", "local work");

        let behind = base_branch_divergence(&clone, true);
        assert!(behind.fetch_attempted && behind.fetched);
        assert_eq!(behind.behind, BaseBranchDivergence::WARN_BEHIND + 5);
        assert_eq!(behind.ahead, 1);
        assert!(behind.should_warn());
        let summary = behind.summary();
        assert!(summary.contains("commit(s) behind"), "{summary}");
        assert!(summary.contains("origin/main"), "{summary}");
        assert!(summary.contains("freshly fetched"), "{summary}");
    }

    /// An offline check must still report numbers, and must say the ref it used
    /// was not refreshed rather than presenting it as current truth.
    #[test]
    fn a_failed_fetch_is_reported_instead_of_being_presented_as_current() {
        let (_fixture, clone, _seed) = cloned_repository();
        git(
            &clone,
            &[
                "remote",
                "set-url",
                "origin",
                "/bridge/definitely-not-a-remote",
            ],
        );
        let divergence = base_branch_divergence(&clone, true);
        assert!(divergence.fetch_attempted);
        assert!(!divergence.fetched);
        assert_eq!(divergence.base_ref.as_deref(), Some("origin/main"));
        assert!(divergence.summary().contains("fetching failed"));
    }

    #[test]
    fn a_repository_with_no_base_ref_explains_itself_instead_of_reporting_zero() {
        let fixture = tempfile::tempdir().unwrap();
        let repo = fixture.path().join("solo");
        std::fs::create_dir(&repo).unwrap();
        // No remote and no conventionally-named default branch: there is nothing
        // to compare against, and saying "0 behind" would be a false all-clear.
        git(&repo, &["init", "-q", "-b", "bridge/task"]);
        git(
            &repo,
            &["config", "user.email", "bridge-test@example.invalid"],
        );
        git(
            &repo,
            &["config", "commit.gpgsign", "false"],
        );
        git(&repo, &["config", "user.name", "Bridge Test"]);
        std::fs::write(repo.join("only.txt"), "solo\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "solo"]);
        let divergence = base_branch_divergence(&repo, false);
        assert!(divergence.base_ref.is_none());
        assert!(!divergence.should_warn());
        assert!(divergence
            .unavailable_reason
            .unwrap()
            .contains("no upstream or default branch"));
    }

    #[test]
    fn refresh_fast_forwards_but_never_touches_dirty_active_or_diverged_work() {
        let (_fixture, clone, seed) = cloned_repository();
        commit_file(&seed, "shared.txt", "upstream\n", "upstream");
        git(&seed, &["push", "-q", "origin", "main"]);

        // An active session must never have its checkout moved underneath it.
        assert!(fast_forward_to_base(&clone, true).is_err());
        // Nor may uncommitted work be discarded by a background warning.
        std::fs::write(clone.join("dirty.txt"), "wip\n").unwrap();
        assert!(fast_forward_to_base(&clone, false).is_err());
        std::fs::remove_file(clone.join("dirty.txt")).unwrap();

        let refreshed = fast_forward_to_base(&clone, false).unwrap();
        assert_eq!((refreshed.behind, refreshed.ahead), (0, 0));
        assert_eq!(
            std::fs::read_to_string(clone.join("shared.txt")).unwrap(),
            "upstream\n"
        );

        // Local history that upstream does not have is a deliberate decision, not
        // something to fast-forward away.
        commit_file(&seed, "shared.txt", "upstream two\n", "upstream two");
        git(&seed, &["push", "-q", "origin", "main"]);
        commit_file(&clone, "local.txt", "local\n", "local work");
        let error = fast_forward_to_base(&clone, false).unwrap_err().to_string();
        assert!(error.contains("cannot be fast-forwarded"), "{error}");
        assert!(clone.join("local.txt").exists());
    }

    /// A workspace directory that is not a checkout must be refused with an
    /// explanation, not git's raw stderr (issue #306 showed both a fresh
    /// measurement and "fatal: not a git repository" in one card).
    #[test]
    fn a_fast_forward_refuses_a_directory_that_is_not_a_repository() {
        let fixture = tempfile::tempdir().unwrap();
        let plain = fixture.path().join("not-a-repo");
        std::fs::create_dir(&plain).unwrap();

        let error = fast_forward_to_base(&plain, false).unwrap_err();
        assert!(matches!(error, BridgeError::Invalid(_)), "{error}");
        assert!(
            error.to_string().contains("not a Git repository"),
            "the refusal should name the condition: {error}"
        );
        assert!(
            !error.to_string().contains("fatal:"),
            "raw git stderr must not reach the user: {error}"
        );
    }

    #[test]
    fn conflicting_integration_aborts_cleanly() {
        let (fixture, repo) = repository();
        let worker = create_child_worktree(
            &repo,
            &fixture.path().join("workers"),
            "conflict-worker",
            "bridge/conflict-worker",
            &paths(&["shared.txt"]),
            &[],
        )
        .unwrap();
        commit_file(
            &worker.path,
            "shared.txt",
            "worker version\n",
            "worker edit",
        );
        commit_file(&repo, "shared.txt", "task version\n", "task edit");
        let original_head = git(&repo, &["rev-parse", "HEAD"]);

        assert!(integrate_worker_changes(&repo, &worker.path, false).is_err());
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), original_head);
        assert_eq!(
            std::fs::read_to_string(repo.join("shared.txt")).unwrap(),
            "task version\n"
        );
        assert!(git(&repo, &["status", "--porcelain"]).is_empty());
        assert!(!repo.join(".git/MERGE_HEAD").exists());
    }

    #[test]
    fn workspace_changeset_covers_tracked_and_untracked_files_with_importance() {
        let (_fixture, repo) = repository();
        std::fs::write(repo.join("shared.txt"), "base\nedited\n").unwrap();
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::write(repo.join("src/policy.rs"), "fn guard() {}\n").unwrap();
        std::fs::write(repo.join("bun.lock"), "{}\n").unwrap();

        let changeset = workspace_changeset(&repo).unwrap();
        assert!(changeset.base_commit.is_some());
        let by_path = |path: &str| {
            changeset
                .files
                .iter()
                .find(|file| file.path == path)
                .unwrap()
        };

        let shared = by_path("shared.txt");
        assert_eq!(shared.additions, 1);
        assert!(shared.patch.contains("edited"));
        assert!(!shared.binary);

        let policy = by_path("src/policy.rs");
        assert_eq!(policy.importance, crate::completion::RiskTier::High);
        assert!(policy.patch.contains("fn guard"));
        assert!(!policy.low_signal);

        let lock = by_path("bun.lock");
        assert!(lock.low_signal);

        let mut sorted_paths: Vec<_> = changeset
            .files
            .iter()
            .map(|file| file.path.clone())
            .collect();
        let mut expected = sorted_paths.clone();
        expected.sort();
        assert_eq!(sorted_paths, expected, "files are sorted by path");
        sorted_paths.dedup();
        assert_eq!(
            sorted_paths.len(),
            changeset.files.len(),
            "no duplicate paths"
        );
    }

    #[test]
    fn workspace_changeset_reports_deletions_against_head() {
        let (_fixture, repo) = repository();
        std::fs::remove_file(repo.join("shared.txt")).unwrap();
        let changeset = workspace_changeset(&repo).unwrap();
        let shared = changeset
            .files
            .iter()
            .find(|file| file.path == "shared.txt")
            .unwrap();
        assert_eq!(shared.deletions, 1);
        assert_eq!(shared.additions, 0);
    }

    #[test]
    fn workspace_changeset_strips_git_file_headers_from_patches() {
        let (_fixture, repo) = repository();
        // A tracked edit and a brand-new untracked file: both patches used to
        // carry `diff --git`/`--- a/…`/`+++ b/…`/`/dev/null` header lines that
        // rendered as duplicated paths above the diff.
        std::fs::write(repo.join("shared.txt"), "base\nedited\n").unwrap();
        std::fs::write(repo.join("fresh.txt"), "one\ntwo\n").unwrap();

        let changeset = workspace_changeset(&repo).unwrap();
        for name in ["shared.txt", "fresh.txt"] {
            let file = changeset.files.iter().find(|f| f.path == name).unwrap();
            assert!(
                file.patch.starts_with("@@"),
                "{name} patch keeps its header: {:?}",
                file.patch
            );
            for noise in ["diff --git", "--- a/", "+++ b/", "/dev/null"] {
                assert!(
                    !file.patch.contains(noise),
                    "{name} patch still shows `{noise}`"
                );
            }
        }
        // Content survives the strip.
        assert!(changeset
            .files
            .iter()
            .find(|f| f.path == "fresh.txt")
            .unwrap()
            .patch
            .contains("+one"));
    }

    #[test]
    fn workspace_changeset_handles_non_repository() {
        let fixture = tempfile::tempdir().unwrap();
        std::fs::write(fixture.path().join("plain.txt"), "not a repository\n").unwrap();

        let changeset = workspace_changeset(fixture.path()).unwrap();

        assert_eq!(changeset.repository_state, WorkspaceRepositoryState::NotGit);
        assert_eq!(changeset.base_commit, None);
        assert_eq!(changeset.total_files, Some(0));
        assert!(changeset.files.is_empty());
        assert!(!changeset.files_truncated);
        assert_eq!(stats(fixture.path()).unwrap(), (0, 0, 0));
    }

    #[test]
    fn workspace_changeset_handles_unborn_repository() {
        let fixture = tempfile::tempdir().unwrap();
        git(fixture.path(), &["init", "-q"]);
        std::fs::write(fixture.path().join("staged.txt"), "staged\n").unwrap();
        std::fs::write(fixture.path().join("loose.txt"), "one\ntwo\n").unwrap();
        git(fixture.path(), &["add", "staged.txt"]);

        let changeset = workspace_changeset(fixture.path()).unwrap();

        assert_eq!(changeset.repository_state, WorkspaceRepositoryState::Unborn);
        assert_eq!(changeset.base_commit, None);
        assert_eq!(changeset.total_files, Some(2));
        let staged = changeset
            .files
            .iter()
            .find(|file| file.path == "staged.txt")
            .unwrap();
        let loose = changeset
            .files
            .iter()
            .find(|file| file.path == "loose.txt")
            .unwrap();
        assert_eq!(staged.change_kind, WorkspaceChangeKind::Added);
        assert_eq!(loose.change_kind, WorkspaceChangeKind::Added);
        assert!(staged.patch.contains("+staged"));
        assert!(loose.patch.contains("+one"));
        assert_eq!(stats(fixture.path()).unwrap(), (2, 3, 0));
    }

    #[cfg(unix)]
    #[test]
    fn workspace_changeset_preserves_mode_only_changes() {
        use std::os::unix::fs::PermissionsExt;

        let (_fixture, repo) = repository();
        let script = repo.join("shared.txt");
        let mut permissions = std::fs::metadata(&script).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&script, permissions).unwrap();

        let changeset = workspace_changeset(&repo).unwrap();
        let change = changeset
            .files
            .iter()
            .find(|file| file.path == "shared.txt")
            .unwrap();

        assert_eq!(change.change_kind, WorkspaceChangeKind::ModeOnly);
        assert_eq!((change.additions, change.deletions), (0, 0));
        assert!(change.patch.contains("old mode 100644"));
        assert!(change.patch.contains("new mode 100755"));
        assert!(!change.patch_truncated);
    }

    #[test]
    fn workspace_changeset_parses_unusual_filenames() {
        let (_fixture, repo) = repository();
        let paths = [
            "tab\tname.txt",
            "line\nbreak.txt",
            "quote\"name.txt",
            "back\\slash.txt",
            "snowman-☃.txt",
        ];
        for (index, path) in paths.iter().enumerate() {
            std::fs::write(repo.join(path), format!("unusual-{index}\n")).unwrap();
        }

        let changeset = workspace_changeset(&repo).unwrap();

        for (index, path) in paths.iter().enumerate() {
            let change = changeset
                .files
                .iter()
                .find(|file| file.path == *path)
                .unwrap();
            assert_eq!(change.change_kind, WorkspaceChangeKind::Added);
            assert!(change.patch.contains(&format!("+unusual-{index}")));
        }
        assert_eq!(
            stats(&repo).unwrap(),
            (paths.len() as i64, paths.len() as i64, 0)
        );
    }

    #[test]
    fn workspace_changeset_reports_rename_once() {
        let (_fixture, repo) = repository();
        git(&repo, &["mv", "shared.txt", "renamed.txt"]);

        let changeset = workspace_changeset(&repo).unwrap();

        assert_eq!(changeset.total_files, Some(1));
        assert_eq!(changeset.files.len(), 1);
        let rename = &changeset.files[0];
        assert_eq!(rename.path, "renamed.txt");
        assert_eq!(rename.previous_path.as_deref(), Some("shared.txt"));
        assert_eq!(rename.change_kind, WorkspaceChangeKind::Renamed);
        // A pathspec of only the new path hides the old path's deletion from
        // git, so it can't pair the two sides and falls back to a full-file
        // "added" patch instead of a compact rename diff.
        assert!(
            !rename.patch.contains("+base"),
            "rename patch should not re-render unchanged content as an addition: {}",
            rename.patch
        );
        assert_eq!(stats(&repo).unwrap().0, 1);
    }

    #[test]
    fn workspace_changeset_reports_rename_with_edit() {
        let (_fixture, repo) = repository();
        // A one-line file edited to two lines drops below git's rename
        // similarity threshold and is reported as a plain add+delete, not a
        // rename — give it enough shared content to stay a detected rename.
        let base_lines: String = (1..=20).map(|n| format!("line-{n}\n")).collect();
        commit_file(&repo, "shared.txt", &base_lines, "grow shared.txt");
        git(&repo, &["mv", "shared.txt", "renamed.txt"]);
        std::fs::write(repo.join("renamed.txt"), format!("{base_lines}extra\n")).unwrap();

        let changeset = workspace_changeset(&repo).unwrap();

        assert_eq!(changeset.files.len(), 1);
        let rename = &changeset.files[0];
        assert_eq!(rename.change_kind, WorkspaceChangeKind::Renamed);
        assert_eq!(rename.additions, 1);
        assert_eq!(rename.deletions, 0);
        assert!(
            rename.patch.contains("+extra"),
            "rename+edit patch should show the small edit, not a full-file add: {}",
            rename.patch
        );
        assert!(
            !rename.patch.contains("+line-1\n"),
            "unchanged content should not appear as an addition: {}",
            rename.patch
        );
    }

    #[cfg(unix)]
    #[test]
    fn workspace_changeset_keeps_chmod_with_edit_as_modified() {
        use std::os::unix::fs::PermissionsExt;

        let (_fixture, repo) = repository();
        std::fs::write(repo.join("shared.txt"), "base\nextra\n").unwrap();
        let mut permissions = std::fs::metadata(repo.join("shared.txt"))
            .unwrap()
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(repo.join("shared.txt"), permissions).unwrap();

        let changeset = workspace_changeset(&repo).unwrap();
        let change = changeset
            .files
            .iter()
            .find(|file| file.path == "shared.txt")
            .unwrap();

        assert_eq!(
            change.change_kind,
            WorkspaceChangeKind::Modified,
            "a chmod bundled with a real content edit must not be hidden as mode_only"
        );
        assert_eq!((change.additions, change.deletions), (1, 0));
    }

    #[test]
    fn stats_counts_rename_once_with_awkward_old_path() {
        let (_fixture, repo) = repository();
        // A space at byte offset 2 of the old path used to be misread as an
        // `XY ` status prefix on the rename's orig-path continuation record,
        // double-counting this single rename as two dirty files.
        std::fs::rename(repo.join("shared.txt"), repo.join("ab cdef.txt")).unwrap();
        git(&repo, &["add", "-A"]);

        let (dirty, _, _) = stats(&repo).unwrap();
        assert_eq!(dirty, 1);
    }

    #[test]
    fn workspace_changeset_bounds_file_and_patch_payloads() {
        let (_fixture, repo) = repository();
        let large = "bounded payload line\n".repeat(MAX_WORKSPACE_PATCH_BYTES / 10);
        for index in 0..9 {
            std::fs::write(repo.join(format!("000-large-{index}.txt")), &large).unwrap();
        }
        for index in 0..(MAX_WORKSPACE_CHANGE_FILES - 8) {
            std::fs::write(repo.join(format!("z-{index:03}.txt")), "").unwrap();
        }

        let processes_before = git_processes_started_on_this_thread();
        let changeset = workspace_changeset(&repo).unwrap();
        let processes_used = git_processes_started_on_this_thread() - processes_before;

        assert_eq!(changeset.total_files, Some(MAX_WORKSPACE_CHANGE_FILES + 1));
        assert!(changeset.files_truncated);
        assert_eq!(changeset.files.len(), MAX_WORKSPACE_CHANGE_FILES);
        let large = changeset
            .files
            .iter()
            .find(|file| file.path == "000-large-0.txt")
            .unwrap();
        assert!(large.patch_truncated);
        assert!(large.patch.len() <= MAX_WORKSPACE_PATCH_BYTES);
        assert!(
            changeset
                .files
                .iter()
                .map(|file| file.patch.len())
                .sum::<usize>()
                <= MAX_WORKSPACE_TOTAL_PATCH_BYTES
        );
        assert!(processes_used <= MAX_WORKSPACE_CHANGE_FILES as u64 + 5);
    }

    #[test]
    fn workspace_changeset_marks_deleted_files() {
        let (_fixture, repo) = repository();
        std::fs::remove_file(repo.join("shared.txt")).unwrap();

        let changeset = workspace_changeset(&repo).unwrap();
        assert_eq!(changeset.files[0].change_kind, WorkspaceChangeKind::Deleted);
    }

    #[test]
    fn stats_counts_untracked_file_additions() {
        let (_fixture, repo) = repository();
        // Two brand-new files git's `diff --numstat HEAD` never sees. The chip
        // used to read "N files +0 −0" because only tracked diffs were counted.
        std::fs::write(repo.join("alpha.txt"), "a\nb\nc\n").unwrap();
        std::fs::create_dir_all(repo.join("nested")).unwrap();
        std::fs::write(repo.join("nested/beta.txt"), "x\ny\n").unwrap();

        let (dirty, adds, dels) = stats(&repo).unwrap();
        assert_eq!(
            dirty, 2,
            "both new files count, even inside a new directory"
        );
        assert_eq!(adds, 5, "3 + 2 added lines from untracked files");
        assert_eq!(dels, 0);
    }

    #[test]
    fn nested_repositories_are_not_counted_as_changed_files() {
        // Agent worktrees parked inside the repo show up as `?? .worktrees/x/`.
        // They are other repositories: no diff, nothing to open, and counting
        // them turned the header badge into "241 files".
        let (_fixture, repo) = repository();
        let nested = repo.join(".worktrees/other");
        std::fs::create_dir_all(&nested).unwrap();
        git(&nested, &["init", "-q"]);
        std::fs::write(nested.join("inside.txt"), "x\n").unwrap();
        std::fs::write(repo.join("real.txt"), "one\ntwo\n").unwrap();

        assert_eq!(stats(&repo).unwrap(), (1, 2, 0));
        let changeset = workspace_changeset(&repo).unwrap();
        let paths: Vec<_> = changeset.files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(paths, ["real.txt"]);
        assert_eq!(changeset.total_files, Some(1));
    }

    #[test]
    fn file_patch_treats_its_path_literally() {
        let (_fixture, repo) = repository();
        commit_file(&repo, "app/i.tsx", "i\n", "seed i");
        commit_file(&repo, "app/[id].tsx", "id\n", "seed id");
        std::fs::write(repo.join("app/i.tsx"), "i changed\n").unwrap();
        std::fs::write(repo.join("app/[id].tsx"), "id changed\n").unwrap();

        let changeset = workspace_changeset(&repo).unwrap();
        let bracket = changeset.files.iter().find(|file| file.path == "app/[id].tsx").unwrap();
        assert!(bracket.patch.contains("id changed"));
        assert!(!bracket.patch.contains("i changed"), "glob matched app/i.tsx: {}", bracket.patch);
    }

    #[test]
    fn untracked_counts_follow_git_for_late_nuls_and_symlinks() {
        let (_fixture, repo) = repository();
        let mut late_nul = vec![b'a'; 9000];
        late_nul.push(b'\n');
        late_nul[8500] = 0;
        std::fs::write(repo.join("late.txt"), &late_nul).unwrap();
        assert_eq!(inspect_untracked_file(&repo, "late.txt"), (1, false));

        std::fs::write(repo.join("early.bin"), b"\0abc\n").unwrap();
        assert_eq!(inspect_untracked_file(&repo, "early.bin"), (0, true));

        #[cfg(unix)]
        {
            std::fs::write(repo.join("target.txt"), "a\nb\nc\nd\n").unwrap();
            std::os::unix::fs::symlink("target.txt", repo.join("link.txt")).unwrap();
            std::os::unix::fs::symlink("missing", repo.join("dangling")).unwrap();
            assert_eq!(inspect_untracked_file(&repo, "link.txt"), (1, false));
            assert_eq!(inspect_untracked_file(&repo, "dangling"), (1, false));
        }
    }

    #[test]
    fn no_production_git_call_in_git_rs_bypasses_deadlines() {
        let source = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/git.rs"),
        )
        .expect("git.rs is readable");
        let production = &source[..source.find("#[cfg(test)]").unwrap_or(source.len())];
        assert!(
            production.contains("fn command_output_prefix_deadline"),
            "a #[cfg(test)] item above the runners cut this scan short; keep test-only code below the production code"
        );
        let mut offenders = Vec::new();
        for (number, line) in production.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.starts_with("//") {
                continue;
            }
            if trimmed.contains(".output()") || trimmed.contains(".status()") {
                offenders.push(format!("git.rs:{}", number + 1));
            }
        }
        assert!(
            offenders.is_empty(),
            "production git calls must go through command_output_deadline: {offenders:?}"
        );
    }

    #[test]
    #[cfg(unix)]
    fn is_ancestor_and_integrate_worker_changes_enforce_explicit_deadlines() {
        use std::os::unix::fs::PermissionsExt;
        let (fixture, repo) = repository();
        let worker = create_child_worktree(
            &repo,
            &fixture.path().join("workers"),
            "deadline-worker",
            "bridge/deadline-worker",
            &paths(&["src/**"]),
            &[],
        )
        .unwrap();
        commit_file(&worker.path, "src/a.txt", "a\n", "worker change");
        let base = git(&repo, &["rev-parse", "HEAD"]);
        let worker_head = git(&worker.path, &["rev-parse", "HEAD"]);

        let wrapper_dir = tempfile::tempdir().unwrap();
        let slow_merge_base = wrapper_dir.path().join("slow-merge-base.sh");
        std::fs::write(
            &slow_merge_base,
            "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"merge-base\" ]; then\n    sleep 10\n  fi\ndone\nexec git \"$@\"\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&slow_merge_base).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&slow_merge_base, perms).unwrap();

        let _guard = test_overrides::install(
            fixture.path(),
            Some(slow_merge_base),
            Some(std::time::Duration::from_millis(120)),
        );
        let started = std::time::Instant::now();
        let err = is_ancestor(&repo, &base, &worker_head).unwrap_err();
        assert!(err.to_string().contains("timed out"), "{err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        drop(_guard);

        let slow_merge = wrapper_dir.path().join("slow-merge.sh");
        std::fs::write(
            &slow_merge,
            "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"--no-ff\" ]; then\n    sleep 10\n  fi\ndone\nexec git \"$@\"\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&slow_merge).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&slow_merge, perms).unwrap();

        let _guard = test_overrides::install(
            fixture.path(),
            Some(slow_merge),
            Some(std::time::Duration::from_millis(120)),
        );
        let started = std::time::Instant::now();
        let err = integrate_worker_changes(&repo, &worker.path, false).unwrap_err();
        assert!(err.to_string().contains("timed out"), "{err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    #[cfg(unix)]
    fn derive_repository_evidence_enforces_deadline_and_output_bound() {
        use std::os::unix::fs::PermissionsExt;
        let (fixture, repo) = repository();
        let wrapper_dir = tempfile::tempdir().unwrap();

        let slow_status = wrapper_dir.path().join("slow-status.sh");
        std::fs::write(
            &slow_status,
            "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"status\" ]; then\n    sleep 10\n  fi\ndone\nexec git \"$@\"\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&slow_status).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&slow_status, perms).unwrap();

        let _guard = test_overrides::install(
            fixture.path(),
            Some(slow_status),
            Some(std::time::Duration::from_millis(120)),
        );
        let started = std::time::Instant::now();
        let err = derive_repository_evidence(&repo, None).unwrap_err();
        assert!(err.to_string().contains("timed out"), "{err}");
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        drop(_guard);

        let huge_status = wrapper_dir.path().join("huge-status.sh");
        std::fs::write(
            &huge_status,
            "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"status\" ]; then\n    dd if=/dev/zero bs=1048576 count=17 2>/dev/null\n    exit 0\n  fi\ndone\nexec git \"$@\"\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&huge_status).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&huge_status, perms).unwrap();

        let _guard = test_overrides::install(fixture.path(), Some(huge_status), None);
        let err = derive_repository_evidence(&repo, None).unwrap_err();
        assert!(err.to_string().contains("output limit"), "{err}");
    }

    #[test]
    fn inspect_untracked_file_caps_reads_at_max_untracked_inspect_bytes() {
        let (_fixture, repo) = repository();
        let oversized = vec![b'\n'; MAX_UNTRACKED_INSPECT_BYTES + 4096];
        std::fs::write(repo.join("huge.txt"), oversized).unwrap();
        assert_eq!(
            inspect_untracked_file(&repo, "huge.txt"),
            (MAX_UNTRACKED_INSPECT_BYTES as i64, false)
        );
    }
}

#[cfg(test)]
mod chat_commit_and_push_tests {
    use super::*;
    use std::process::Command as StdCommand;
    use std::time::{Duration, Instant};

    /// The fixture's own git: no global or system configuration, so nothing on
    /// the machine shapes the setup. The code under test reads the person's
    /// configuration as usual; each repository sets the keys that matter locally.
    fn fixture_git(cwd: &Path, args: &[&str]) -> std::process::Output {
        StdCommand::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap()
    }

    fn git(cwd: &Path, args: &[&str]) -> String {
        let output = fixture_git(cwd, args);
        assert!(output.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn has_object(repo: &Path, sha: &str) -> bool {
        fixture_git(repo, &["cat-file", "-e", &format!("{sha}^{{commit}}")]).status.success()
    }

    /// Local settings that override anything in the person's global
    /// configuration: identity, no signing, no tag following, and hooks read
    /// from the repository's own folder.
    fn isolate(repo: &Path, hooks: &Path) {
        std::fs::create_dir_all(hooks).unwrap();
        for (key, value) in [
            ("core.hooksPath", hooks.to_str().unwrap()),
            ("commit.gpgsign", "false"),
            ("tag.gpgsign", "false"),
            ("push.followTags", "false"),
            ("user.name", "Bridge Test"),
            ("user.email", "bridge-test@example.invalid"),
        ] {
            git(repo, &["config", key, value]);
        }
    }

    /// A checkout on `feat/x` with one commit, and a local bare `origin` whose
    /// default branch is `main` and recorded. Nothing here touches the network.
    fn checkout() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let fixture = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(fixture.path()).unwrap();
        let repo = base.join("chat");
        let remote = base.join("remote.git");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        isolate(&repo, &repo.join(".git").join("hooks"));
        std::fs::write(repo.join("a.txt"), "a\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-q", "-m", "base"]);
        git(&base, &["init", "-q", "--bare", "-b", "main", remote.to_str().unwrap()]);
        isolate(&remote, &remote.join("hooks"));
        git(&repo, &["remote", "add", "origin", remote.to_str().unwrap()]);
        git(&repo, &["push", "-q", "origin", "main"]);
        git(&repo, &["remote", "set-head", "origin", "main"]);
        git(&repo, &["checkout", "-q", "-b", "feat/x"]);
        (fixture, repo, remote)
    }

    /// Write an executable hook into the repository's own hooks folder, never
    /// anywhere outside the fixture.
    #[cfg(unix)]
    fn write_hook(repo: &Path, name: &str, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        let hooks = PathBuf::from(git(repo, &["config", "--get", "core.hooksPath"]));
        assert!(hooks.starts_with(repo), "hooks stay inside the fixture: {}", hooks.display());
        let hook = hooks.join(name);
        std::fs::write(&hook, body).unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn committed(result: Result<Result<CommitOutcome, CommitRefusal>, BridgeError>) -> CommitOutcome {
        result.unwrap().unwrap()
    }

    fn refused(result: Result<Result<CommitOutcome, CommitRefusal>, BridgeError>) -> CommitRefusal {
        result.unwrap().unwrap_err()
    }

    fn commit_count(repo: &Path) -> String {
        git(repo, &["rev-list", "--count", "HEAD"])
    }

    #[test]
    fn committing_everything_stages_new_and_changed_files_and_keeps_the_message() {
        let (_fixture, repo, _) = checkout();
        std::fs::write(repo.join("a.txt"), "a\nb\n").unwrap();
        std::fs::write(repo.join("new.txt"), "one\ntwo\n").unwrap();
        let message = "feat: add things\n\nBody with $(echo not run) and `ticks`.\n";
        let outcome = committed(commit_checkout(&repo, message, None));
        assert_eq!(outcome.branch, "feat/x");
        assert_eq!(outcome.sha, git(&repo, &["rev-parse", "HEAD"]));
        assert_eq!((outcome.files_changed, outcome.insertions, outcome.deletions), (2, 3, 0));
        assert_eq!(git(&repo, &["log", "-1", "--format=%B"]), message.trim_end());
        assert_eq!(git(&repo, &["status", "--porcelain"]), "");
    }

    #[test]
    fn committing_selected_paths_leaves_every_other_change_out() {
        let (_fixture, repo, _) = checkout();
        std::fs::create_dir(repo.join("dir")).unwrap();
        std::fs::write(repo.join("dir/keep.txt"), "keep\n").unwrap();
        std::fs::write(repo.join("other.txt"), "other\n").unwrap();
        std::fs::write(repo.join("a.txt"), "changed\n").unwrap();
        git(&repo, &["add", "a.txt"]);
        let outcome = committed(commit_checkout(&repo, "only one", Some(&["./dir/keep.txt".to_owned()])));
        assert_eq!(outcome.files_changed, 1);
        assert_eq!(git(&repo, &["show", "--name-only", "--format=", "HEAD"]), "dir/keep.txt");
        let status = git(&repo, &["status", "--porcelain"]);
        assert!(status.contains("M  a.txt") && status.contains("?? other.txt"), "{status}");
    }

    #[test]
    fn a_path_that_looks_like_pathspec_magic_is_only_that_file() {
        let (_fixture, repo, _) = checkout();
        // With pathspec magic on, `:!x` would mean "everything but x" and
        // `:(top)x` would mean `x`; each selection would sweep in other files.
        for name in [":!x", ":(top)x", "-dash", "x", "other.txt"] {
            std::fs::write(repo.join(name), format!("{name}\n")).unwrap();
        }
        for name in [":!x", ":(top)x", "-dash"] {
            let outcome = committed(commit_checkout(&repo, "one file", Some(&[name.to_owned()])));
            assert_eq!(outcome.files_changed, 1, "{name}");
            assert_eq!(git(&repo, &["show", "--name-only", "--format=", "HEAD"]), name);
        }
        let status = git(&repo, &["status", "--porcelain"]);
        assert!(status.contains("?? x") && status.contains("?? other.txt"), "{status}");
    }

    #[test]
    fn an_empty_message_a_clean_tree_and_a_detached_head_are_refused() {
        let (_fixture, repo, _) = checkout();
        assert_eq!(refused(commit_checkout(&repo, "  \n\t", None)), CommitRefusal::EmptyMessage);
        assert_eq!(refused(commit_checkout(&repo, "m", None)), CommitRefusal::NothingToCommit);
        std::fs::write(repo.join("other.txt"), "x\n").unwrap();
        assert_eq!(refused(commit_checkout(&repo, "m", Some(&["a.txt".to_owned()]))), CommitRefusal::NothingToCommit);
        git(&repo, &["checkout", "-q", "--detach"]);
        assert_eq!(refused(commit_checkout(&repo, "m", None)), CommitRefusal::DetachedHead);
    }

    #[test]
    fn a_branch_is_read_as_its_full_ref() {
        let (_fixture, repo, _) = checkout();
        // With a tag of the same name, `--short` would answer `heads/feat/x`.
        git(&repo, &["tag", "feat/x"]);
        assert_eq!(symbolic_branch(&repo).as_deref(), Some("feat/x"));
    }

    #[test]
    fn paths_outside_the_checkout_are_refused_before_anything_is_staged() {
        let (fixture, repo, _) = checkout();
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        let outside = fixture.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "s\n").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, repo.join("escape")).unwrap();
        let absolute = repo.join("b.txt").to_string_lossy().into_owned();
        for path in [absolute.as_str(), "../outside/secret.txt", "dir/../../x", ".git/config", "escape/secret.txt", ""] {
            if path.starts_with("escape") && !cfg!(unix) {
                continue;
            }
            assert_eq!(
                refused(commit_checkout(&repo, "m", Some(&[path.to_owned()]))),
                CommitRefusal::PathOutsideCheckout(path.to_owned()),
                "{path}"
            );
        }
        assert_eq!(git(&repo, &["diff", "--cached", "--name-only"]), "", "nothing was staged");
    }

    #[test]
    fn a_missing_identity_is_refused() {
        let (_fixture, repo, _) = checkout();
        // Empty local values override any global identity on the machine.
        git(&repo, &["config", "user.name", ""]);
        git(&repo, &["config", "user.email", ""]);
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        assert_eq!(refused(commit_checkout(&repo, "m", None)), CommitRefusal::IdentityMissing);
        assert_eq!(commit_count(&repo), "1");
    }

    #[test]
    #[cfg(unix)]
    fn a_failing_hook_refuses_with_the_end_of_its_output() {
        let (_fixture, repo, _) = checkout();
        write_hook(
            &repo,
            "pre-commit",
            "#!/bin/sh\ni=0\nwhile [ $i -lt 2000 ]; do echo \"noise line $i\"; i=$((i+1)); done\necho 'lint failed: missing semicolon' >&2\nexit 1\n",
        );
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        let CommitRefusal::HookFailed(output) = refused(commit_checkout(&repo, "m", None)) else {
            panic!("expected a hook refusal");
        };
        assert!(output.len() <= HOOK_OUTPUT_LIMIT, "{}", output.len());
        assert!(output.ends_with("lint failed: missing semicolon"), "{output}");
        assert!(output.contains("noise line 1999"), "stdout and stderr in arrival order: {output}");
        assert!(!output.contains("noise line 0\n"), "the start is cut");
        assert_eq!(commit_count(&repo), "1");
    }

    #[test]
    fn a_held_index_lock_is_repository_busy_not_a_hook() {
        let (_fixture, repo, _) = checkout();
        #[cfg(unix)]
        write_hook(&repo, "pre-commit", "#!/bin/sh\nexit 0\n");
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        let lock = repo.join(".git").join("index.lock");
        // Held before staging.
        std::fs::write(&lock, "").unwrap();
        assert_eq!(refused(commit_checkout(&repo, "m", None)), CommitRefusal::RepositoryBusy);
        std::fs::remove_file(&lock).unwrap();
        // Taken between staging and the commit, with a hook installed.
        let staged = stage_checkout(&repo, "m", None).unwrap().unwrap();
        std::fs::write(&lock, "").unwrap();
        assert_eq!(commit_staged(&repo, &staged, "m").unwrap().unwrap_err(), CommitRefusal::RepositoryBusy);
        std::fs::remove_file(&lock).unwrap();
        assert_eq!(commit_count(&repo), "1");
    }

    #[test]
    #[cfg(unix)]
    fn a_signer_that_fails_is_signing_failed_not_a_hook() {
        let (fixture, repo, _) = checkout();
        write_hook(&repo, "pre-commit", "#!/bin/sh\nexit 0\n");
        let signer = fixture.path().join("failing-signer.sh");
        std::fs::write(&signer, "#!/bin/sh\nexit 1\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&signer, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        git(&repo, &["config", "gpg.format", "openpgp"]);
        git(&repo, &["config", "gpg.program", signer.to_str().unwrap()]);
        git(&repo, &["config", "commit.gpgsign", "true"]);
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        assert_eq!(refused(commit_checkout(&repo, "m", None)), CommitRefusal::SigningFailed);
        assert_eq!(commit_count(&repo), "1");
    }

    #[test]
    #[cfg(unix)]
    fn a_commit_past_its_deadline_is_stopped_and_leaves_no_index_lock() {
        let (_fixture, repo, _) = checkout();
        write_hook(&repo, "pre-commit", "#!/bin/sh\nsleep 30\n");
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        let staged = stage_checkout(&repo, "m", None).unwrap().unwrap();
        let _deadline = test_overrides::install(&repo, None, Some(Duration::from_secs(2)));
        let started = Instant::now();
        assert_eq!(commit_staged(&repo, &staged, "m").unwrap().unwrap_err(), CommitRefusal::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(15), "{:?}", started.elapsed());
        assert!(!repo.join(".git").join("index.lock").exists(), "git removed its lock on SIGTERM");
        assert_eq!(commit_count(&repo), "1");
    }

    #[test]
    #[cfg(unix)]
    fn a_commit_that_exists_when_the_deadline_passes_is_reported_committed() {
        let (_fixture, repo, _) = checkout();
        write_hook(&repo, "post-commit", "#!/bin/sh\nsleep 30\n");
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        let staged = stage_checkout(&repo, "late hook", None).unwrap().unwrap();
        let _deadline = test_overrides::install(&repo, None, Some(Duration::from_secs(2)));
        let outcome = committed(commit_staged(&repo, &staged, "late hook"));
        assert_eq!(outcome.sha, git(&repo, &["rev-parse", "HEAD"]));
        assert_eq!(commit_count(&repo), "2");
    }

    #[test]
    #[cfg(unix)]
    fn a_hook_child_holding_the_output_open_does_not_hold_the_commit() {
        let (_fixture, repo, _) = checkout();
        write_hook(&repo, "post-commit", "#!/bin/sh\nsleep 30 &\nexit 0\n");
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        let started = Instant::now();
        committed(commit_checkout(&repo, "m", None));
        assert!(started.elapsed() < Duration::from_secs(15), "{:?}", started.elapsed());
    }

    fn planned(repo: &Path) -> PushPlan {
        plan_push(repo).unwrap().unwrap()
    }

    fn plan_refusal(repo: &Path) -> PushRefusal {
        plan_push(repo).unwrap().unwrap_err()
    }

    #[test]
    fn a_first_push_sets_the_upstream_and_a_second_is_already_up_to_date() {
        let (_fixture, repo, remote) = checkout();
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        committed(commit_checkout(&repo, "one", None));
        std::fs::write(repo.join("c.txt"), "c\n").unwrap();
        committed(commit_checkout(&repo, "two", None));
        let plan = planned(&repo);
        assert_eq!(plan.target.remote, "origin");
        assert_eq!(plan.target.branch, "feat/x");
        assert_eq!(plan.commits_ahead, Some(2), "counted from origin's default branch");
        assert_eq!(plan.previous_upstream, None);
        let statement = describe_push(&plan);
        assert!(statement.starts_with("Push 2 commits on `feat/x` (head "), "{statement}");
        let shown = remote.to_string_lossy().trim_end_matches(".git").to_owned();
        assert!(statement.ends_with(&format!("to `origin` at {shown}.")), "{statement}");
        let pushed = push_target(&repo, &plan.target).unwrap().unwrap();
        assert_eq!(pushed, PushOutcome { up_to_date: false, set_upstream: true });
        assert_eq!(git(&remote, &["rev-parse", "refs/heads/feat/x"]), plan.target.head_sha);
        assert_eq!(git(&repo, &["rev-parse", "--abbrev-ref", "feat/x@{upstream}"]), "origin/feat/x");
        let again = planned(&repo);
        assert_eq!(again.commits_ahead, Some(0));
        let pushed = push_target(&repo, &again.target).unwrap().unwrap();
        assert_eq!(pushed, PushOutcome { up_to_date: true, set_upstream: false });
    }

    #[test]
    fn the_approved_commit_is_sent_even_when_a_newer_one_lands_after_the_head_check() {
        let (_fixture, repo, remote) = checkout();
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        committed(commit_checkout(&repo, "approved", None));
        let plan = planned(&repo);
        // The head check in `push_target` has passed; a commit lands before git pushes.
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "landed after the check"]);
        let newer = git(&repo, &["rev-parse", "HEAD"]);
        send_push(&repo, &plan.target).unwrap().unwrap();
        assert_eq!(git(&remote, &["rev-parse", "refs/heads/feat/x"]), plan.target.head_sha);
        assert!(!has_object(&remote, &newer), "the newer commit was not sent");
    }

    #[test]
    fn a_branch_tracking_another_remote_branch_is_told_its_upstream_changes() {
        let (_fixture, repo, _) = checkout();
        git(&repo, &["branch", "--set-upstream-to=origin/main", "feat/x"]);
        let plan = planned(&repo);
        assert_eq!(plan.previous_upstream.as_deref(), Some("origin/main"));
        let statement = describe_push(&plan);
        assert!(statement.ends_with("Its upstream changes from `origin/main` to `origin/feat/x`."), "{statement}");
        let pushed = push_target(&repo, &plan.target).unwrap().unwrap();
        assert!(pushed.set_upstream);
        assert_eq!(git(&repo, &["rev-parse", "--abbrev-ref", "feat/x@{upstream}"]), "origin/feat/x");
    }

    #[test]
    fn follow_tags_in_the_persons_config_sends_no_tag() {
        let (_fixture, repo, remote) = checkout();
        git(&repo, &["config", "push.followTags", "true"]);
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        committed(commit_checkout(&repo, "tagged", None));
        git(&repo, &["tag", "-a", "v1", "-m", "release"]);
        let plan = planned(&repo);
        push_target(&repo, &plan.target).unwrap().unwrap();
        assert_eq!(git(&remote, &["rev-parse", "refs/heads/feat/x"]), plan.target.head_sha);
        assert_eq!(git(&remote, &["tag", "--list"]), "", "the annotated tag did not arrive");
    }

    #[test]
    fn recurse_submodules_in_the_persons_config_sends_only_the_branch() {
        let (fixture, repo, _) = checkout();
        let base = std::fs::canonicalize(fixture.path()).unwrap();
        let source = base.join("sub-source");
        let sub_remote = base.join("sub.git");
        std::fs::create_dir(&source).unwrap();
        git(&source, &["init", "-q", "-b", "main"]);
        isolate(&source, &source.join(".git").join("hooks"));
        git(&source, &["commit", "-q", "--allow-empty", "-m", "sub base"]);
        git(&base, &["init", "-q", "--bare", "-b", "main", sub_remote.to_str().unwrap()]);
        isolate(&sub_remote, &sub_remote.join("hooks"));
        git(&source, &["push", "-q", sub_remote.to_str().unwrap(), "main"]);
        git(&repo, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub_remote.to_str().unwrap(), "sub"]);
        git(&repo, &["commit", "-q", "-m", "add submodule"]);
        let sub = repo.join("sub");
        isolate(&sub, &base.join("sub-hooks"));
        git(&sub, &["commit", "-q", "--allow-empty", "-m", "unpushed sub commit"]);
        let unpushed = git(&sub, &["rev-parse", "HEAD"]);
        git(&repo, &["add", "sub"]);
        git(&repo, &["commit", "-q", "-m", "bump submodule"]);
        git(&repo, &["config", "push.recurseSubmodules", "on-demand"]);
        let plan = planned(&repo);
        push_target(&repo, &plan.target).unwrap().unwrap();
        assert!(!has_object(&sub_remote, &unpushed), "the submodule commit was not pushed");
    }

    #[test]
    fn a_diverged_remote_branch_is_a_non_fast_forward_refusal() {
        let (fixture, repo, remote) = checkout();
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        committed(commit_checkout(&repo, "mine", None));
        let plan = planned(&repo);
        push_target(&repo, &plan.target).unwrap().unwrap();
        // Someone else pushes to the same branch from another clone.
        let other = fixture.path().join("other");
        git(fixture.path(), &["clone", "-q", "-b", "feat/x", remote.to_str().unwrap(), other.to_str().unwrap()]);
        isolate(&other, &other.join(".git").join("hooks"));
        std::fs::write(other.join("theirs.txt"), "t\n").unwrap();
        git(&other, &["add", "."]);
        git(&other, &["commit", "-q", "-m", "theirs"]);
        git(&other, &["push", "-q", "origin", "feat/x"]);
        git(&repo, &["commit", "-q", "--amend", "-m", "rewritten"]);
        let plan = planned(&repo);
        let refusal = push_target(&repo, &plan.target).unwrap().unwrap_err();
        assert!(matches!(refusal, PushRefusal::NonFastForward(_)), "{refusal:?}");
        assert_ne!(git(&remote, &["rev-parse", "refs/heads/feat/x"]), plan.target.head_sha, "nothing was forced");
    }

    #[test]
    fn no_remote_several_remotes_and_the_default_branch_are_refused() {
        let (_fixture, repo, remote) = checkout();
        git(&repo, &["remote", "rename", "origin", "upstream"]);
        git(&repo, &["remote", "add", "fork", remote.to_str().unwrap()]);
        assert_eq!(plan_refusal(&repo), PushRefusal::AmbiguousRemote(vec!["fork".into(), "upstream".into()]));
        git(&repo, &["remote", "remove", "fork"]);
        assert_eq!(planned(&repo).target.remote, "upstream", "the only remote");
        git(&repo, &["checkout", "-q", "main"]);
        assert_eq!(plan_refusal(&repo), PushRefusal::DefaultBranch { remote: "upstream".into(), branch: "main".into() });
        // When the recorded HEAD names another default, that one is refused and `main` still is.
        git(&repo, &["checkout", "-q", "-b", "trunk"]);
        git(&repo, &["update-ref", "refs/remotes/upstream/trunk", "HEAD"]);
        git(&repo, &["symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/trunk"]);
        assert_eq!(plan_refusal(&repo), PushRefusal::DefaultBranch { remote: "upstream".into(), branch: "trunk".into() });
        git(&repo, &["checkout", "-q", "main"]);
        assert_eq!(plan_refusal(&repo), PushRefusal::DefaultBranch { remote: "upstream".into(), branch: "main".into() });
        git(&repo, &["remote", "remove", "upstream"]);
        assert_eq!(plan_refusal(&repo), PushRefusal::NoRemote);
        git(&repo, &["checkout", "-q", "--detach"]);
        assert_eq!(plan_refusal(&repo), PushRefusal::DetachedHead);
    }

    #[test]
    fn the_push_remote_git_itself_would_use_is_chosen_over_the_upstream_remote() {
        let (fixture, repo, remote) = checkout();
        let fork = fixture.path().canonicalize().unwrap().join("fork.git");
        git(&repo, &["init", "-q", "--bare", "-b", "main", fork.to_str().unwrap()]);
        git(&repo, &["remote", "add", "fork", fork.to_str().unwrap()]);
        git(&repo, &["update-ref", "refs/remotes/fork/main", "main"]);
        git(&repo, &["symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/main"]);
        git(&repo, &["config", "branch.feat/x.remote", "origin"]);
        git(&repo, &["config", "branch.feat/x.merge", "refs/heads/feat/x"]);
        assert_eq!(planned(&repo).target.remote, "origin", "no push remote: the upstream remote");
        git(&repo, &["config", "remote.pushDefault", "fork"]);
        assert_eq!(planned(&repo).target.remote, "fork");
        git(&repo, &["config", "branch.feat/x.pushRemote", "origin"]);
        assert_eq!(planned(&repo).target.remote, "origin", "the branch's own push remote wins");
        git(&repo, &["config", "branch.feat/x.pushRemote", "fork"]);
        let plan = planned(&repo);
        assert!(plan.previous_upstream.is_none(), "the upstream is not replaced");
        let pushed = push_target(&repo, &plan.target).unwrap().unwrap();
        assert!(!pushed.set_upstream);
        assert!(has_object(&fork, &plan.target.head_sha));
        assert!(git(&remote, &["branch", "--list", "feat/x"]).is_empty(), "nothing reached the upstream remote");
        assert_eq!(git(&repo, &["config", "branch.feat/x.remote"]).trim(), "origin", "pulls still come from the upstream remote");
    }

    #[test]
    fn a_remote_named_like_an_option_is_pushed_to_as_a_remote() {
        let (_fixture, repo, remote) = checkout();
        git(&repo, &["remote", "rename", "--", "origin", "--force"]);
        let plan = planned(&repo);
        assert_eq!(plan.target.remote, "--force");
        assert!(push_target(&repo, &plan.target).unwrap().is_ok());
        assert!(!git(&remote, &["branch", "--list", "feat/x"]).is_empty());
    }

    #[test]
    fn with_no_recorded_default_the_remote_is_asked_and_nothing_is_written() {
        let (fixture, repo, remote) = checkout();
        git(&repo, &["remote", "set-head", "origin", "-d"]);
        let recorded = || fixture_git(&repo, &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).status.success();
        assert!(!recorded());
        // `main` and `master` are refused without asking.
        git(&repo, &["checkout", "-q", "main"]);
        assert_eq!(plan_refusal(&repo), PushRefusal::DefaultBranch { remote: "origin".into(), branch: "main".into() });
        git(&repo, &["checkout", "-q", "-b", "master"]);
        assert_eq!(plan_refusal(&repo), PushRefusal::DefaultBranch { remote: "origin".into(), branch: "master".into() });
        // A branch the remote does not name as its HEAD is allowed.
        git(&repo, &["checkout", "-q", "feat/x"]);
        assert_eq!(planned(&repo).target.branch, "feat/x");
        assert!(!recorded(), "the answer was not written to the repository");
        // The remote names `feat/x` as its default.
        git(&repo, &["push", "-q", "origin", "feat/x"]);
        git(&remote, &["symbolic-ref", "HEAD", "refs/heads/feat/x"]);
        assert_eq!(plan_refusal(&repo), PushRefusal::DefaultBranch { remote: "origin".into(), branch: "feat/x".into() });
        // The remote answers without a symref.
        let main = git(&remote, &["rev-parse", "refs/heads/main"]);
        git(&remote, &["update-ref", "--no-deref", "HEAD", &main]);
        assert_eq!(plan_refusal(&repo), PushRefusal::DefaultBranchUnknown { remote: "origin".into() });
        // The remote cannot be asked.
        let missing = fixture.path().join("missing.git");
        git(&repo, &["remote", "set-url", "origin", missing.to_str().unwrap()]);
        assert!(matches!(plan_refusal(&repo), PushRefusal::RemoteUnreachable(_)), "{:?}", plan_refusal(&repo));
        assert!(!recorded());
    }

    #[test]
    fn several_push_urls_or_a_mirror_remote_are_refused_at_prepare_and_at_push() {
        let (fixture, repo, remote) = checkout();
        let second = fixture.path().join("second.git");
        git(fixture.path(), &["init", "-q", "--bare", second.to_str().unwrap()]);
        git(&repo, &["remote", "set-url", "--add", "--push", "origin", remote.to_str().unwrap()]);
        assert!(plan_push(&repo).unwrap().is_ok(), "one explicit push URL is fine");
        git(&repo, &["remote", "set-url", "--add", "--push", "origin", second.to_str().unwrap()]);
        assert_eq!(plan_refusal(&repo), PushRefusal::MultiplePushUrls { remote: "origin".into() });
        git(&repo, &["config", "--unset-all", "remote.origin.pushurl"]);
        git(&repo, &["config", "remote.origin.mirror", "true"]);
        assert_eq!(plan_refusal(&repo), PushRefusal::MirrorRemote { remote: "origin".into() });
        git(&repo, &["config", "--unset", "remote.origin.mirror"]);

        let plan = planned(&repo);
        git(&repo, &["config", "remote.origin.mirror", "true"]);
        assert_eq!(push_target(&repo, &plan.target).unwrap().unwrap_err(), PushRefusal::MirrorRemote { remote: "origin".into() });
        git(&repo, &["config", "--unset", "remote.origin.mirror"]);
        git(&repo, &["remote", "set-url", "--add", "--push", "origin", remote.to_str().unwrap()]);
        git(&repo, &["remote", "set-url", "--add", "--push", "origin", second.to_str().unwrap()]);
        assert_eq!(push_target(&repo, &plan.target).unwrap().unwrap_err(), PushRefusal::RemoteChanged { remote: "origin".into() });
        assert!(git(&remote, &["branch", "--list", "feat/x"]).is_empty(), "nothing was pushed");
        assert!(git(&second, &["branch", "--list"]).is_empty(), "nothing was pushed");
    }

    #[test]
    fn a_push_refuses_when_the_branch_head_or_remote_moved_after_planning() {
        let (fixture, repo, _) = checkout();
        let plan = planned(&repo);
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "later"]);
        assert!(matches!(push_target(&repo, &plan.target).unwrap(), Err(PushRefusal::HeadMoved { .. })));
        let plan = planned(&repo);
        let elsewhere = fixture.path().join("elsewhere.git");
        git(fixture.path(), &["init", "-q", "--bare", elsewhere.to_str().unwrap()]);
        git(&repo, &["remote", "set-url", "origin", elsewhere.to_str().unwrap()]);
        assert_eq!(
            push_target(&repo, &plan.target).unwrap().unwrap_err(),
            PushRefusal::RemoteChanged { remote: "origin".into() }
        );
        git(&repo, &["checkout", "-q", "-b", "feat/y"]);
        assert!(matches!(push_target(&repo, &plan.target).unwrap(), Err(PushRefusal::BranchChanged { .. })));
    }

    #[test]
    #[cfg(unix)]
    fn a_push_past_its_deadline_is_stopped_and_says_the_result_is_unknown() {
        let (_fixture, repo, remote) = checkout();
        write_hook(&repo, "pre-push", "#!/bin/sh\nsleep 30\n");
        let plan = planned(&repo);
        let _deadline = test_overrides::install(&repo, None, Some(Duration::from_secs(2)));
        let started = Instant::now();
        let refusal = push_target(&repo, &plan.target).unwrap().unwrap_err();
        assert_eq!(refusal, PushRefusal::TimedOut);
        assert_eq!(refusal.reason(), "timed_out");
        assert!(refusal.message().contains("unknown"), "{}", refusal.message());
        assert!(started.elapsed() < Duration::from_secs(15), "{:?}", started.elapsed());
        assert!(git(&remote, &["branch", "--list", "feat/x"]).is_empty());
    }

    #[test]
    #[cfg(unix)]
    fn a_failing_pre_push_hook_is_hook_failed_with_its_output() {
        let (_fixture, repo, remote) = checkout();
        write_hook(&repo, "pre-push", "#!/bin/sh\necho 'push blocked: run the tests first' >&2\nexit 1\n");
        let plan = planned(&repo);
        let refusal = push_target(&repo, &plan.target).unwrap().unwrap_err();
        let PushRefusal::HookFailed(output) = &refusal else {
            panic!("expected a hook refusal, got {refusal:?}");
        };
        assert!(output.contains("push blocked: run the tests first"), "{output}");
        assert_eq!(refusal.hook_output(), Some(output.as_str()));
        assert!(git(&remote, &["branch", "--list", "feat/x"]).is_empty());
    }

    #[test]
    #[cfg(unix)]
    fn a_remote_that_rejects_the_update_is_remote_rejected_with_its_reason() {
        let (_fixture, repo, remote) = checkout();
        write_hook(&remote, "pre-receive", "#!/bin/sh\necho 'feat/x is protected'\nexit 1\n");
        let plan = planned(&repo);
        let refusal = push_target(&repo, &plan.target).unwrap().unwrap_err();
        let PushRefusal::RemoteRejected(reason) = &refusal else {
            panic!("expected a remote rejection, got {refusal:?}");
        };
        assert!(reason.starts_with("pre-receive hook declined"), "{reason}");
        assert!(reason.contains("feat/x is protected"), "{reason}");
        assert_eq!(refusal.detail(), Some(reason.as_str()));
    }

    #[test]
    fn push_failures_are_classified_and_carry_no_credentials() {
        let auth = classify_push_failure("", "fatal: Authentication failed for 'https://user:s3cret@example.com/o/r.git/'\n");
        let Some(PushRefusal::AuthFailed(detail)) = auth else {
            panic!("{auth:?}");
        };
        assert!(!detail.contains("s3cret") && detail.contains("https://example.com/o/r.git/"), "{detail}");
        assert!(matches!(
            classify_push_failure("", "fatal: unable to access 'https://example.com/': Could not resolve host: example.com\n"),
            Some(PushRefusal::RemoteUnreachable(_))
        ));
        let rejected = classify_push_failure(
            "To https://example.com/o/r\n!\tabc:refs/heads/feat/x\t[remote rejected] (protected branch hook declined)\nDone\n",
            "remote: see https://token:x@example.com/rules        \nerror: failed to push some refs\n",
        );
        let Some(PushRefusal::RemoteRejected(reason)) = rejected else {
            panic!("{rejected:?}");
        };
        assert_eq!(reason, "protected branch hook declined\nsee https://example.com/rules");
        assert!(matches!(
            classify_push_failure("!\tabc:refs/heads/x\t[rejected] (fetch first)\n", ""),
            Some(PushRefusal::NonFastForward(_))
        ));
        assert_eq!(classify_push_failure("", "error: failed to push some refs\n"), None, "left to the hook check");
        let long = "x".repeat(5000);
        let rejected = classify_push_failure(&format!("!\ta:b\t[remote rejected] ({long})\n"), "");
        let Some(PushRefusal::RemoteRejected(reason)) = rejected else {
            panic!("{rejected:?}");
        };
        assert!(reason.len() <= REMOTE_REASON_LIMIT);
    }

    #[test]
    fn credentials_are_stripped_from_free_text() {
        assert_eq!(strip_credentials("to 'https://u:p@h.example/x' and ssh://git@h2/y"), "to 'https://h.example/x' and ssh://h2/y");
        assert_eq!(strip_credentials("no url here"), "no url here");
    }

    #[test]
    fn a_remote_url_is_shown_without_credentials() {
        assert_eq!(display_remote_url("https://user:s3cret@github.com/owner/repo.git"), "github.com/owner/repo");
        assert_eq!(display_remote_url("https://x-access-token:ghp_abc@github.com/owner/repo"), "github.com/owner/repo");
        assert_eq!(display_remote_url("git@github.com:owner/repo.git"), "github.com/owner/repo");
        assert_eq!(display_remote_url("ssh://git@example.com:22/owner/repo.git"), "example.com:22/owner/repo");
        assert_eq!(display_remote_url("https://github.com/owner/repo?token=abc"), "github.com/owner/repo");
        assert_eq!(display_remote_url("/srv/git/repo.git"), "/srv/git/repo");
    }
}
