//! The Git state behind the Files tree and the Changes pane: which branch is
//! checked out, what it is measured against, and every changed path sorted
//! into the area it lives in (staged, unstaged, untracked, or committed on
//! the branch since it left its base).
//!
//! Read-only. Every command runs with bounded output, and no revision or path
//! from the caller reaches Git as anything but a literal pathspec after `--`.

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::git::{
    self, complete_nul_records, default_branch_ref, file_patch, inspect_untracked_file,
    is_nested_repository_entry, parse_numstat, parse_raw_changes, path_string, run,
    run_bounded_bytes, untracked_file_patch, WorkspaceChangeKind, WorkspaceRepositoryState,
    MAX_WORKSPACE_METADATA_BYTES,
};
use crate::BridgeError;

/// Uncommitted rows carried in one answer. Past this the list says it was cut.
/// Git lists tracked changes before untracked files, so a stray build folder
/// is what gets cut, not the edits.
pub const MAX_UNCOMMITTED_ENTRIES: usize = 1_000;
/// Files committed on the branch carried in one answer.
pub const MAX_COMMITTED_ENTRIES: usize = 1_000;
/// Gitignored paths for the tree. Wholly ignored folders count once.
pub const MAX_IGNORED_ENTRIES: usize = 1_000;
/// Untracked files whose lines are counted. The rest show no counts rather
/// than a read of every file an agent dumped into the folder.
const MAX_UNTRACKED_INSPECTED: usize = 300;
/// One file's diff, for the row that asked for it.
pub const MAX_FILE_DIFF_BYTES: usize = 256 * 1024;

/// Where a changed path lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceControlArea {
    /// In the index, waiting for the next commit.
    Staged,
    /// Changed in the working tree but not staged, including merge conflicts.
    Unstaged,
    /// New and never added.
    Untracked,
    /// Committed on this branch since it left its base.
    Committed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

/// The branch measured against the branch accepted work lands on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlCompare {
    /// What the branch is compared with, as Git names it: `origin/main`.
    pub base_ref: String,
    pub merge_base: String,
    /// Commits on HEAD that the base does not have.
    pub ahead: i64,
    /// Commits on the base that HEAD does not have.
    pub behind: i64,
    /// Every file that differs between the merge base and HEAD.
    pub entries: Vec<SourceControlEntry>,
    pub entries_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSourceControl {
    pub repository_state: WorkspaceRepositoryState,
    /// The checked-out branch; `None` when HEAD is detached or not a repository.
    pub branch: Option<String>,
    /// The commit HEAD points at; `None` before the first commit.
    pub head: Option<String>,
    /// The branch's upstream, when one is set: `origin/feature`.
    pub upstream: Option<String>,
    /// Staged, unstaged and untracked rows. A path staged and then edited
    /// again appears twice, once per area.
    pub entries: Vec<SourceControlEntry>,
    pub entries_truncated: bool,
    pub compare: Option<SourceControlCompare>,
    /// Why there is no comparison, when `compare` is `None` in a repository.
    pub compare_unavailable: Option<String>,
    /// Gitignored files and folders (`dir/`), for the tree to show dimmed.
    pub ignored: Vec<String>,
    pub ignored_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlFileDiff {
    /// Unified diff without the `diff --git` header; empty for binary files.
    pub patch: String,
    pub truncated: bool,
    pub binary: bool,
}

impl WorkspaceSourceControl {
    fn not_git() -> Self {
        Self {
            repository_state: WorkspaceRepositoryState::NotGit,
            branch: None,
            head: None,
            upstream: None,
            entries: Vec::new(),
            entries_truncated: false,
            compare: None,
            compare_unavailable: None,
            ignored: Vec::new(),
            ignored_truncated: false,
        }
    }
}

/// Read the checkout's branch, its changes by area, the branch compare, and
/// its ignored paths.
pub fn source_control(worktree: &Path) -> Result<WorkspaceSourceControl, BridgeError> {
    if !git::is_repository(worktree) {
        return Ok(WorkspaceSourceControl::not_git());
    }
    let status = run_bounded_bytes(
        worktree,
        ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"],
        MAX_WORKSPACE_METADATA_BYTES,
        &[0],
    )?;
    let parsed = parse_status_v2(complete_nul_records(&status));
    let mut entries = parsed.entries;
    let mut entries_truncated = status.truncated;

    let staged = numstat(worktree, &["diff", "--cached", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "--find-renames"]);
    let unstaged = numstat(worktree, &["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z"]);
    let mut inspected = 0;
    for entry in &mut entries {
        let counts = match entry.area {
            SourceControlArea::Staged => staged.get(&entry.path).copied(),
            SourceControlArea::Unstaged if entry.status != SourceControlStatus::Conflicted => {
                unstaged.get(&entry.path).copied()
            }
            SourceControlArea::Untracked if inspected < MAX_UNTRACKED_INSPECTED => {
                inspected += 1;
                let (additions, binary) = inspect_untracked_file(worktree, &entry.path);
                Some((additions, 0, binary))
            }
            _ => None,
        };
        apply_counts(entry, counts);
    }
    if entries.len() > MAX_UNCOMMITTED_ENTRIES {
        entries.truncate(MAX_UNCOMMITTED_ENTRIES);
        entries_truncated = true;
    }

    let (compare, compare_unavailable) = match parsed.head.as_deref() {
        Some(_) => match branch_compare(worktree) {
            Ok(compare) => (Some(compare), None),
            Err(reason) => (None, Some(reason)),
        },
        None => (None, Some("No commits yet, so there is no branch to compare.".into())),
    };
    let (ignored, ignored_truncated) = ignored_paths(worktree);

    Ok(WorkspaceSourceControl {
        repository_state: if parsed.head.is_some() {
            WorkspaceRepositoryState::Normal
        } else {
            WorkspaceRepositoryState::Unborn
        },
        branch: parsed.branch,
        head: parsed.head,
        upstream: parsed.upstream,
        entries,
        entries_truncated,
        compare,
        compare_unavailable,
        ignored,
        ignored_truncated,
    })
}

/// One file's diff in one area. The committed area is measured from the merge
/// base the server resolves itself; the caller never names a revision.
pub fn file_diff(
    worktree: &Path,
    path: &str,
    previous_path: Option<&str>,
    area: SourceControlArea,
) -> Result<SourceControlFileDiff, BridgeError> {
    crate::workspace_files::check_relative(path)?;
    if let Some(previous_path) = previous_path {
        crate::workspace_files::check_relative(previous_path)?;
    }
    if !git::is_repository(worktree) {
        return Err(BridgeError::Invalid("This folder is not a Git repository.".into()));
    }
    let budget = MAX_FILE_DIFF_BYTES;
    let (patch, truncated) = match area {
        SourceControlArea::Staged => file_patch(worktree, &["--cached"], path, previous_path, budget)?,
        SourceControlArea::Unstaged => file_patch(worktree, &[], path, previous_path, budget)?,
        SourceControlArea::Untracked => untracked_file_patch(worktree, path, budget),
        SourceControlArea::Committed => {
            let base = default_branch_ref(worktree)
                .ok_or_else(|| BridgeError::Invalid("No default branch to compare against.".into()))?;
            let merge_base = merge_base(worktree, &base)
                .ok_or_else(|| BridgeError::Invalid(format!("No shared history with {base}.")))?;
            file_patch(worktree, &[merge_base.as_str(), "HEAD"], path, previous_path, budget)?
        }
    };
    let binary = patch
        .lines()
        .any(|line| line.starts_with("Binary files ") || line == "GIT binary patch");
    Ok(SourceControlFileDiff {
        patch: if binary { String::new() } else { patch },
        truncated,
        binary,
    })
}

fn apply_counts(entry: &mut SourceControlEntry, counts: Option<(i64, i64, bool)>) {
    if let Some((additions, deletions, binary)) = counts {
        entry.binary = binary;
        if !binary {
            entry.additions = Some(additions);
            entry.deletions = Some(deletions);
        }
    }
}

fn numstat(worktree: &Path, args: &[&str]) -> HashMap<String, (i64, i64, bool)> {
    run_bounded_bytes(worktree, args.iter().copied(), MAX_WORKSPACE_METADATA_BYTES, &[0])
        .map(|output| parse_numstat(complete_nul_records(&output)))
        .unwrap_or_default()
}

fn merge_base(worktree: &Path, base: &str) -> Option<String> {
    run(worktree, ["merge-base", base, "HEAD"])
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn branch_compare(worktree: &Path) -> Result<SourceControlCompare, String> {
    let base_ref = default_branch_ref(worktree).ok_or_else(|| {
        "No default branch to compare against. Fetch the remote to see what this branch committed.".to_owned()
    })?;
    let merge_base = merge_base(worktree, &base_ref)
        .ok_or_else(|| format!("No shared history with {base_ref}."))?;
    let range = format!("{base_ref}...HEAD");
    let (behind, ahead) = run(worktree, ["rev-list", "--left-right", "--count", range.as_str()])
        .ok()
        .and_then(|counts| {
            let mut parts = counts.split_whitespace();
            Some((parts.next()?.parse::<i64>().ok()?, parts.next()?.parse::<i64>().ok()?))
        })
        .unwrap_or((0, 0));
    let mut entries = Vec::new();
    let mut entries_truncated = false;
    if ahead > 0 {
        let raw = run_bounded_bytes(
            worktree,
            ["diff", "--no-ext-diff", "--no-textconv", "--raw", "-z", "--find-renames", merge_base.as_str(), "HEAD"],
            MAX_WORKSPACE_METADATA_BYTES,
            &[0],
        )
        .map_err(|error| error.to_string())?;
        let counts = numstat(
            worktree,
            &["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "--find-renames", merge_base.as_str(), "HEAD"],
        );
        entries_truncated = raw.truncated;
        for descriptor in parse_raw_changes(complete_nul_records(&raw)) {
            let status = match descriptor.change_kind {
                WorkspaceChangeKind::Added => SourceControlStatus::Added,
                WorkspaceChangeKind::Deleted => SourceControlStatus::Deleted,
                WorkspaceChangeKind::Renamed => SourceControlStatus::Renamed,
                WorkspaceChangeKind::Modified | WorkspaceChangeKind::ModeOnly => SourceControlStatus::Modified,
            };
            let mut entry = SourceControlEntry {
                path: descriptor.path,
                previous_path: descriptor.previous_path,
                area: SourceControlArea::Committed,
                status,
                additions: None,
                deletions: None,
                binary: false,
            };
            let found = counts.get(&entry.path).copied();
            apply_counts(&mut entry, found);
            entries.push(entry);
        }
        if entries.len() > MAX_COMMITTED_ENTRIES {
            entries.truncate(MAX_COMMITTED_ENTRIES);
            entries_truncated = true;
        }
    }
    Ok(SourceControlCompare { base_ref, merge_base, ahead, behind, entries, entries_truncated })
}

/// Ignored files, and ignored folders once each (`target/`) rather than
/// everything inside them.
fn ignored_paths(worktree: &Path) -> (Vec<String>, bool) {
    let Ok(output) = run_bounded_bytes(
        worktree,
        ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z"],
        MAX_WORKSPACE_METADATA_BYTES,
        &[0],
    ) else {
        return (Vec::new(), false);
    };
    let mut paths: Vec<String> = complete_nul_records(&output)
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
        .map(path_string)
        .collect();
    paths.sort();
    let truncated = output.truncated || paths.len() > MAX_IGNORED_ENTRIES;
    paths.truncate(MAX_IGNORED_ENTRIES);
    (paths, truncated)
}

#[derive(Debug, Default)]
struct ParsedStatus {
    branch: Option<String>,
    head: Option<String>,
    upstream: Option<String>,
    entries: Vec<SourceControlEntry>,
}

fn status_for(code: u8) -> Option<SourceControlStatus> {
    match code {
        b'M' | b'T' => Some(SourceControlStatus::Modified),
        b'A' => Some(SourceControlStatus::Added),
        b'D' => Some(SourceControlStatus::Deleted),
        b'R' => Some(SourceControlStatus::Renamed),
        b'C' => Some(SourceControlStatus::Copied),
        _ => None,
    }
}

fn entry(path: &str, previous_path: Option<String>, area: SourceControlArea, status: SourceControlStatus) -> SourceControlEntry {
    SourceControlEntry {
        path: path.to_owned(),
        previous_path,
        area,
        status,
        additions: None,
        deletions: None,
        binary: false,
    }
}

/// Parse `git status --porcelain=v2 -z --branch`. A path may hold spaces, so
/// each record splits only as many fields as its kind has before the path.
fn parse_status_v2(bytes: &[u8]) -> ParsedStatus {
    let mut parsed = ParsedStatus::default();
    let mut records = bytes.split(|byte| *byte == 0).filter(|record| !record.is_empty());
    while let Some(record) = records.next() {
        let text = path_string(record);
        if let Some(header) = text.strip_prefix("# ") {
            if let Some(oid) = header.strip_prefix("branch.oid ") {
                parsed.head = (oid != "(initial)").then(|| oid.to_owned());
            } else if let Some(head) = header.strip_prefix("branch.head ") {
                parsed.branch = (head != "(detached)").then(|| head.to_owned());
            } else if let Some(upstream) = header.strip_prefix("branch.upstream ") {
                parsed.upstream = Some(upstream.to_owned());
            }
            continue;
        }
        match record.first() {
            Some(b'1') => {
                let fields: Vec<&str> = text.splitn(9, ' ').collect();
                if fields.len() < 9 {
                    continue;
                }
                push_changed(&mut parsed.entries, fields[1].as_bytes(), fields[8], None);
            }
            Some(b'2') => {
                let fields: Vec<&str> = text.splitn(10, ' ').collect();
                // The original path is the next NUL record, whatever it holds.
                let original = records.next().map(path_string);
                if fields.len() < 10 {
                    continue;
                }
                push_changed(&mut parsed.entries, fields[1].as_bytes(), fields[9], original);
            }
            Some(b'u') => {
                let fields: Vec<&str> = text.splitn(11, ' ').collect();
                if fields.len() < 11 {
                    continue;
                }
                parsed.entries.push(entry(fields[10], None, SourceControlArea::Unstaged, SourceControlStatus::Conflicted));
            }
            Some(b'?') => {
                let Some(path) = record.strip_prefix(b"? ") else { continue };
                // A nested repository or parked worktree is not this
                // repository's change and has nothing to diff.
                if is_nested_repository_entry(path) {
                    continue;
                }
                parsed.entries.push(entry(&path_string(path), None, SourceControlArea::Untracked, SourceControlStatus::Untracked));
            }
            _ => {}
        }
    }
    parsed
}

fn push_changed(entries: &mut Vec<SourceControlEntry>, xy: &[u8], path: &str, original: Option<String>) {
    let (Some(&staged), Some(&unstaged)) = (xy.first(), xy.get(1)) else { return };
    if let Some(status) = status_for(staged) {
        let previous = matches!(staged, b'R' | b'C').then(|| original.clone()).flatten();
        entries.push(entry(path, previous, SourceControlArea::Staged, status));
    }
    if let Some(status) = status_for(unstaged) {
        let previous = matches!(unstaged, b'R' | b'C').then(|| original.clone()).flatten();
        entries.push(entry(path, previous, SourceControlArea::Unstaged, status));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"])
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("HOME", dir)
            .status()
            .expect("git runs");
        assert!(status.success(), "git {args:?}");
    }

    /// A repository whose `main` is published as `origin/main`, with a
    /// feature branch checked out on top of it.
    fn repo_with_branch() -> tempfile::TempDir {
        let scratch = tempfile::tempdir().unwrap();
        let dir = scratch.path();
        git(dir, &["init", "-q", "-b", "main"]);
        fs::write(dir.join("README.md"), "one\ntwo\n").unwrap();
        fs::write(dir.join("old.txt"), "keep\nthese\nlines\nfor\nrename\n").unwrap();
        fs::write(dir.join(".gitignore"), "target/\n*.log\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-q", "-m", "init"]);
        git(dir, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        git(dir, &["checkout", "-q", "-b", "feature"]);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/lib.rs"), "fn a() {}\nfn b() {}\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-q", "-m", "add lib"]);
        scratch
    }

    fn find<'a>(entries: &'a [SourceControlEntry], area: SourceControlArea, path: &str) -> Option<&'a SourceControlEntry> {
        entries.iter().find(|entry| entry.area == area && entry.path == path)
    }

    #[test]
    fn sorts_changes_into_staged_unstaged_and_untracked() {
        let scratch = repo_with_branch();
        let dir = scratch.path();
        fs::write(dir.join("README.md"), "one\ntwo\nthree\n").unwrap();
        git(dir, &["add", "README.md"]);
        fs::write(dir.join("README.md"), "one\ntwo\nthree\nfour\n").unwrap();
        fs::write(dir.join("new file.txt"), "a\nb\n").unwrap();

        let state = source_control(dir).unwrap();
        assert_eq!(state.repository_state, WorkspaceRepositoryState::Normal);
        assert_eq!(state.branch.as_deref(), Some("feature"));
        let staged = find(&state.entries, SourceControlArea::Staged, "README.md").expect("staged row");
        assert_eq!((staged.status, staged.additions, staged.deletions), (SourceControlStatus::Modified, Some(1), Some(0)));
        let unstaged = find(&state.entries, SourceControlArea::Unstaged, "README.md").expect("unstaged row");
        assert_eq!((unstaged.additions, unstaged.deletions), (Some(1), Some(0)));
        let untracked = find(&state.entries, SourceControlArea::Untracked, "new file.txt").expect("a path with a space survives");
        assert_eq!((untracked.status, untracked.additions), (SourceControlStatus::Untracked, Some(2)));
    }

    #[test]
    fn a_staged_rename_keeps_its_original_path() {
        let scratch = repo_with_branch();
        let dir = scratch.path();
        git(dir, &["mv", "old.txt", "renamed.txt"]);
        let state = source_control(dir).unwrap();
        let renamed = find(&state.entries, SourceControlArea::Staged, "renamed.txt").expect("rename row");
        assert_eq!(renamed.status, SourceControlStatus::Renamed);
        assert_eq!(renamed.previous_path.as_deref(), Some("old.txt"));
        assert!(find(&state.entries, SourceControlArea::Staged, "old.txt").is_none(), "the original path is not a row of its own");
    }

    #[test]
    fn compares_the_branch_with_the_default_branch() {
        let scratch = repo_with_branch();
        let dir = scratch.path();
        let state = source_control(dir).unwrap();
        let compare = state.compare.expect("compared with origin/main");
        assert_eq!(compare.base_ref, "origin/main");
        assert_eq!((compare.ahead, compare.behind), (1, 0));
        let lib = find(&compare.entries, SourceControlArea::Committed, "src/lib.rs").expect("committed row");
        assert_eq!((lib.status, lib.additions, lib.deletions), (SourceControlStatus::Added, Some(2), Some(0)));
        assert!(state.entries.is_empty(), "a committed file is not also an uncommitted one");

        let diff = file_diff(dir, "src/lib.rs", None, SourceControlArea::Committed).unwrap();
        assert!(diff.patch.contains("+fn b() {}"), "{}", diff.patch);
        assert!(!diff.binary && !diff.truncated);
    }

    #[test]
    fn says_why_there_is_no_compare() {
        let scratch = tempfile::tempdir().unwrap();
        let dir = scratch.path();
        git(dir, &["init", "-q", "-b", "trunk"]);
        let unborn = source_control(dir).unwrap();
        assert_eq!(unborn.repository_state, WorkspaceRepositoryState::Unborn);
        assert!(unborn.compare.is_none() && unborn.compare_unavailable.is_some());

        fs::write(dir.join("a.txt"), "a\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-q", "-m", "a"]);
        let no_remote = source_control(dir).unwrap();
        assert!(no_remote.compare.is_none());
        assert!(no_remote.compare_unavailable.unwrap().contains("No default branch"));
    }

    #[test]
    fn lists_ignored_folders_once_and_ignored_files_by_name() {
        let scratch = repo_with_branch();
        let dir = scratch.path();
        fs::create_dir_all(dir.join("target/debug/deep")).unwrap();
        fs::write(dir.join("target/debug/deep/out.bin"), "x").unwrap();
        fs::write(dir.join("build.log"), "x").unwrap();
        let state = source_control(dir).unwrap();
        assert_eq!(state.ignored, vec!["build.log".to_owned(), "target/".to_owned()]);
        assert!(state.entries.is_empty(), "ignored paths are not changes");
    }

    #[test]
    fn diffs_each_area_and_refuses_paths_outside_the_checkout() {
        let scratch = repo_with_branch();
        let dir = scratch.path();
        fs::write(dir.join("README.md"), "one\ntwo\nstaged\n").unwrap();
        git(dir, &["add", "README.md"]);
        fs::write(dir.join("README.md"), "one\ntwo\nstaged\nworking\n").unwrap();
        fs::write(dir.join("fresh.txt"), "hello\n").unwrap();

        let staged = file_diff(dir, "README.md", None, SourceControlArea::Staged).unwrap();
        assert!(staged.patch.contains("+staged") && !staged.patch.contains("+working"), "{}", staged.patch);
        let unstaged = file_diff(dir, "README.md", None, SourceControlArea::Unstaged).unwrap();
        assert!(unstaged.patch.contains("+working") && !unstaged.patch.contains("+staged"), "{}", unstaged.patch);
        let untracked = file_diff(dir, "fresh.txt", None, SourceControlArea::Untracked).unwrap();
        assert!(untracked.patch.contains("+hello"), "{}", untracked.patch);

        assert!(file_diff(dir, "../escape", None, SourceControlArea::Unstaged).is_err());
        assert!(file_diff(dir, "/etc/passwd", None, SourceControlArea::Unstaged).is_err());
        assert!(file_diff(dir, "README.md", Some("../x"), SourceControlArea::Staged).is_err());
    }

    #[test]
    fn a_folder_that_is_not_a_repository_reports_not_git() {
        let scratch = tempfile::tempdir().unwrap();
        let state = source_control(scratch.path()).unwrap();
        assert_eq!(state.repository_state, WorkspaceRepositoryState::NotGit);
        assert!(state.entries.is_empty() && state.compare.is_none());
    }

    #[test]
    fn parses_conflicts_and_detached_heads() {
        let bytes = b"# branch.oid abc123\0# branch.head (detached)\0u UU N... 100644 100644 100644 100644 a b c src/both.rs\0";
        let parsed = parse_status_v2(bytes);
        assert_eq!(parsed.head.as_deref(), Some("abc123"));
        assert_eq!(parsed.branch, None);
        assert_eq!(parsed.entries.len(), 1);
        assert_eq!(parsed.entries[0].status, SourceControlStatus::Conflicted);
        assert_eq!(parsed.entries[0].path, "src/both.rs");
    }
}
