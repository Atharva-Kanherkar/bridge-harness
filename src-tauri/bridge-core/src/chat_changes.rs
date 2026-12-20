use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::git::{self, WorkspaceChangeset};
use crate::BridgeError;

const REF_PREFIX: &str = "refs/bridge/chats/";
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_SNAPSHOT_FILE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_UNTRACKED_LISTING_BYTES: usize = 8 * 1024 * 1024;
const MAX_CHAIN_BYTES: usize = 16 * 1024 * 1024;
const SNAPSHOT_IDENTITY: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "Bridge"),
    ("GIT_AUTHOR_EMAIL", "bridge@localhost"),
    ("GIT_COMMITTER_NAME", "Bridge"),
    ("GIT_COMMITTER_EMAIL", "bridge@localhost"),
];

static SNAPSHOTS: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Start,
    End,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Record {
    phase: Phase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    paths: Vec<String>,
}

#[derive(Debug, Clone)]
struct Snapshot {
    commit: String,
    tree: String,
    committed_at: String,
    record: Record,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionChangesUnavailable {
    NoFolder,
    NotGit,
    NoTurns,
    SnapshotFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionChanges {
    pub available: bool,
    pub unavailable_reason: Option<SessionChangesUnavailable>,
    pub turns: usize,
    pub since: Option<String>,
    pub additions: i64,
    pub deletions: i64,
    pub changes: Option<WorkspaceChangeset>,
}

impl SessionChanges {
    pub fn unavailable(reason: SessionChangesUnavailable) -> Self {
        Self { available: false, unavailable_reason: Some(reason), turns: 0, since: None, additions: 0, deletions: 0, changes: None }
    }
}

pub struct Job {
    pub repo: PathBuf,
    pub session_id: String,
    pub phase: Phase,
    pub turn: Option<String>,
}

pub fn enqueue(job: Job) {
    static QUEUE: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
    let sender = QUEUE.get_or_init(|| {
        let (sender, receiver) = mpsc::channel::<Job>();
        let worker = std::thread::Builder::new()
            .name("bridge-chat-snapshots".into())
            .spawn(move || {
                for job in receiver {
                    if let Err(error) = record(&job.repo, &job.session_id, job.phase, job.turn.as_deref()) {
                        eprintln!("[bridge] chat snapshot for {} failed: {error}", job.session_id);
                    }
                }
            });
        if let Err(error) = worker {
            eprintln!("[bridge] chat snapshots are off: {error}");
        }
        Mutex::new(sender)
    });
    let queued = sender.lock().unwrap_or_else(std::sync::PoisonError::into_inner).send(job);
    if let Err(unsent) = queued {
        eprintln!("[bridge] chat snapshot for {} skipped: no snapshot worker", unsent.0.session_id);
    }
}

pub fn enqueue_for_session(db: &rusqlite::Connection, session_id: &str, phase: Phase, turn: Option<&str>) {
    let root: Option<String> = db
        .query_row(
            "SELECT COALESCE(s.cwd, w.path) FROM sessions s LEFT JOIN workspaces w ON w.id=s.workspace_id WHERE s.id=?1",
            rusqlite::params![session_id],
            |row| row.get(0),
        )
        .ok()
        .flatten();
    let Some(repo) = root.map(PathBuf::from).filter(|path| path.is_dir()) else { return };
    enqueue(Job { repo, session_id: session_id.to_owned(), phase, turn: turn.map(str::to_owned) });
}

pub fn record(repo: &Path, session_id: &str, phase: Phase, turn: Option<&str>) -> Result<(), BridgeError> {
    if !git::is_repository(repo) {
        return Ok(());
    }
    let reference = ref_name(session_id);
    let _guard = SNAPSHOTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let head = rev_parse(repo, &reference);
    let tree = write_tree(repo, session_id)?;
    let paths = match (phase, &head) {
        (Phase::End, Some(head)) => changed_paths(repo, &format!("{head}^{{tree}}"), &tree)?,
        _ => Vec::new(),
    };
    let record = Record { phase, turn: turn.map(str::to_owned), paths };
    let message = format!("Bridge chat snapshot\n\n{}\n", serde_json::to_string(&record).map_err(|error| BridgeError::Invalid(error.to_string()))?);
    let mut commit = git::git_command(repo);
    commit.envs(SNAPSHOT_IDENTITY).args(["-c", "commit.gpgsign=false", "commit-tree", &tree, "-m", &message]);
    if let Some(head) = &head {
        commit.args(["-p", head]);
    }
    let commit = output(&mut commit)?;
    let mut update = git::git_command(repo);
    update.args(["update-ref", "-m", "bridge chat snapshot", &reference, &commit]);
    if let Some(head) = &head {
        update.arg(head);
    }
    output(&mut update)?;
    Ok(())
}

pub fn session_changes(repo: &Path, session_id: &str, include_patches: bool) -> Result<SessionChanges, BridgeError> {
    if !git::is_repository(repo) {
        return Ok(SessionChanges::unavailable(SessionChangesUnavailable::NotGit));
    }
    let chain = read_chain(repo, session_id)?;
    let Some(first) = chain.first() else {
        return Ok(SessionChanges::unavailable(SessionChangesUnavailable::NoTurns));
    };
    let live = {
        let _guard = SNAPSHOTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        match write_tree(repo, session_id) {
            Ok(tree) => tree,
            Err(_) => return Ok(SessionChanges::unavailable(SessionChangesUnavailable::SnapshotFailed)),
        }
    };
    let mut paths: HashSet<String> = chain
        .iter()
        .filter(|snapshot| snapshot.record.phase == Phase::End)
        .flat_map(|snapshot| snapshot.record.paths.iter().cloned())
        .collect();
    let last = chain.last().unwrap_or(first);
    if last.record.phase == Phase::Start {
        paths.extend(changed_paths(repo, &last.tree, &live)?);
    }
    let (changes, (additions, deletions)) =
        git::tree_changeset(repo, &first.tree, &live, &|path| paths.contains(path), include_patches)?;
    Ok(SessionChanges {
        available: true,
        unavailable_reason: None,
        turns: chain.iter().filter(|snapshot| snapshot.record.phase == Phase::Start).count(),
        since: Some(first.committed_at.clone()),
        additions,
        deletions,
        changes: Some(changes),
    })
}

fn ref_name(session_id: &str) -> String {
    format!("{REF_PREFIX}{}", safe_component(session_id))
}

fn safe_component(session_id: &str) -> String {
    let cleaned: String = session_id
        .chars()
        .map(|character| if character.is_ascii_alphanumeric() || matches!(character, '-' | '_') { character } else { '-' })
        .collect();
    if cleaned.is_empty() { "unnamed".into() } else { cleaned }
}

fn index_path(repo: &Path, session_id: &str) -> Result<PathBuf, BridgeError> {
    let relative = format!("bridge-checkpoints/{}.index", safe_component(session_id));
    Ok(repo.join(output(git::git_command(repo).args(["rev-parse", "--git-path", &relative]))?))
}

fn write_tree(repo: &Path, session_id: &str) -> Result<String, BridgeError> {
    let index = index_path(repo, session_id)?;
    if let Some(parent) = index.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if !index.exists() {
        if let Ok(own) = output(git::git_command(repo).args(["rev-parse", "--git-path", "index"])) {
            let _copied = std::fs::copy(repo.join(own), &index);
        }
    }
    let oversized = oversized_untracked(repo)?;
    let mut add = git::git_command(repo);
    add.env("GIT_INDEX_FILE", &index).args(["-c", "advice.addEmbeddedRepo=false", "add", "-A"]);
    let pathspec_file = if oversized.is_empty() {
        None
    } else {
        let file = index.with_extension("pathspec");
        let mut body = b".\0".to_vec();
        for path in &oversized {
            body.extend_from_slice(format!(":(exclude,literal){path}").as_bytes());
            body.push(0);
        }
        std::fs::write(&file, body)?;
        add.arg(format!("--pathspec-from-file={}", file.display())).arg("--pathspec-file-nul");
        Some(file)
    };
    let added = output_within(&mut add, SNAPSHOT_TIMEOUT);
    if let Some(file) = pathspec_file {
        let _removed = std::fs::remove_file(file);
    }
    added?;
    output(git::git_command(repo).env("GIT_INDEX_FILE", &index).arg("write-tree"))
}

fn oversized_untracked(repo: &Path) -> Result<Vec<String>, BridgeError> {
    let mut list = git::git_command(repo);
    list.args(["ls-files", "--others", "--exclude-standard", "-z"]);
    let listing = git::command_output_deadline(&mut list, SNAPSHOT_TIMEOUT)?;
    if !listing.status.success() {
        return Err(BridgeError::Git(String::from_utf8_lossy(&listing.stderr).trim().into()));
    }
    if listing.stdout.len() > MAX_UNTRACKED_LISTING_BYTES {
        return Err(BridgeError::Git("too many untracked files to snapshot".into()));
    }
    Ok(listing
        .stdout
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| String::from_utf8_lossy(path).into_owned())
        .filter(|path| {
            std::fs::symlink_metadata(repo.join(path))
                .is_ok_and(|metadata| metadata.is_file() && metadata.len() > MAX_SNAPSHOT_FILE_BYTES)
        })
        .collect())
}

fn changed_paths(repo: &Path, from: &str, to: &str) -> Result<Vec<String>, BridgeError> {
    let names = output_bytes(git::git_command(repo).args([
        "diff-tree", "-r", "-z", "--name-only", "--no-renames", "--ignore-submodules=all", from, to,
    ]))?;
    Ok(names
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .map(|path| String::from_utf8_lossy(path).into_owned())
        .collect())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedChange {
    pub start: String,
    pub end: String,
    pub paths: Vec<String>,
    pub ended_at: String,
}

pub(crate) fn recorded_chats(repo: &Path) -> HashMap<String, String> {
    git::run(repo, ["for-each-ref", "--format=%(refname) %(objectname)", REF_PREFIX.trim_end_matches('/')])
        .unwrap_or_default()
        .lines()
        .filter_map(|line| line.split_once(' '))
        .map(|(name, commit)| (name.to_owned(), commit.to_owned()))
        .collect()
}

pub(crate) fn recorded_tip<'a>(recorded: &'a HashMap<String, String>, session_id: &str) -> Option<&'a str> {
    recorded.get(&ref_name(session_id)).map(String::as_str)
}

pub(crate) fn recorded_change(repo: &Path, session_id: &str) -> Result<Option<RecordedChange>, BridgeError> {
    let chain = read_chain(repo, session_id)?;
    let (Some(first), Some(last)) = (chain.first(), chain.last()) else { return Ok(None) };
    if first.record.phase != Phase::Start || last.record.phase != Phase::End {
        return Ok(None);
    }
    let mut paths: Vec<String> = chain.iter().flat_map(|snapshot| snapshot.record.paths.iter().cloned()).collect();
    paths.sort_unstable();
    paths.dedup();
    Ok((!paths.is_empty()).then(|| RecordedChange {
        start: first.commit.clone(),
        end: last.commit.clone(),
        paths,
        ended_at: last.committed_at.clone(),
    }))
}

fn read_chain(repo: &Path, session_id: &str) -> Result<Vec<Snapshot>, BridgeError> {
    let reference = ref_name(session_id);
    if rev_parse(repo, &reference).is_none() {
        return Ok(Vec::new());
    }
    let mut log = git::git_command(repo);
    log.args(["log", "--reverse", "--first-parent", "-z", "--format=%H%x1f%T%x1f%cI%x1f%B", &reference, "--"]);
    let listing = git::command_output_deadline(&mut log, SNAPSHOT_TIMEOUT)?;
    if !listing.status.success() || listing.stdout.len() > MAX_CHAIN_BYTES {
        return Err(BridgeError::Git("could not read this chat's snapshots".into()));
    }
    Ok(listing
        .stdout
        .split(|byte| *byte == 0)
        .filter_map(|entry| {
            let text = String::from_utf8_lossy(entry);
            let mut fields = text.splitn(4, '\u{1f}');
            let commit = fields.next()?.trim().to_owned();
            let tree = fields.next()?.trim().to_owned();
            let committed_at = fields.next()?.trim().to_owned();
            let body = fields.next()?;
            let record = body.lines().rev().find_map(|line| serde_json::from_str::<Record>(line.trim()).ok())?;
            (!tree.is_empty()).then_some(Snapshot { commit, tree, committed_at, record })
        })
        .collect())
}

fn rev_parse(repo: &Path, reference: &str) -> Option<String> {
    output(git::git_command(repo).args(["rev-parse", "--verify", "--quiet", reference])).ok()
}

fn output(command: &mut std::process::Command) -> Result<String, BridgeError> {
    Ok(String::from_utf8_lossy(&output_bytes(command)?).trim().to_owned())
}

fn output_bytes(command: &mut std::process::Command) -> Result<Vec<u8>, BridgeError> {
    output_within(command, SNAPSHOT_TIMEOUT)
}

fn output_within(command: &mut std::process::Command, timeout: Duration) -> Result<Vec<u8>, BridgeError> {
    let result = git::command_output_deadline(command, timeout)?;
    if !result.status.success() {
        return Err(BridgeError::Git(String::from_utf8_lossy(&result.stderr).trim().into()));
    }
    Ok(result.stdout)
}

#[cfg(test)]
mod tests;
