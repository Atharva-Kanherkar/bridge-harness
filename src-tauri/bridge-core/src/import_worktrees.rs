//! Another tool's git worktrees, adopted as Bridge workspaces where they are
//! (#1056). Bridge never moves, changes or deletes an adopted folder: it is
//! marked as the other tool's (`external`), and archiving it in Bridge only
//! forgets it.
//!
//! Three steps, kept apart so the middle one can be fuzzed without git:
//! [`probe`] asks git what each folder is (no database held), [`plan`] decides
//! what to do with every candidate (pure), and [`write`] records the result in
//! one transaction (plus inert `script` setup candidates through the I0
//! writer).

pub mod scripts;

use crate::external_import::{
    canonicalize_approved_path, deterministic_identity, source_now, validate_schema_version,
    CandidateKind, DiscoveredArtifact, DiscoveryRequest, DiscoveryResult, DiscoverySelection,
    ExternalHarnessImporter, FixtureFormat, FixtureManifest, ImportCandidate, ImportDiagnostic,
    NormalizedImportCandidate, RedactionSummary, SchemaGate, SourceClassification, Stability,
    ValidationResult,
};
use crate::{git, import_bundle, store, worktree_registry, BridgeError};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};

/// The table that marks a workspace as another tool's.
const TABLE: &str = "adopted_worktrees";
/// The table that records which tools have already shown their one-time
/// archive warning.
const WARNINGS_TABLE: &str = "adopted_worktree_warnings";

/// Provider id for the standalone external worktree/script importer.
pub const IMPORTER_PROVIDER: &str = "external_worktrees";
pub const IMPORTER_ADAPTER_VERSION: &str = "1";
pub const IMPORTER_SCHEMA_GATE: &str = "worktree-scripts-v1";

/// ADEs whose worktrees and project scripts Bridge knows how to adopt in place.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Tool {
    Conductor,
    T3Code,
    Orca,
    Superset,
}

impl Tool {
    pub const ALL: [Self; 4] = [Self::Conductor, Self::T3Code, Self::Orca, Self::Superset];

    pub fn id(self) -> &'static str {
        match self {
            Self::Conductor => "conductor",
            Self::T3Code => "t3code",
            Self::Orca => "orca",
            Self::Superset => "superset",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Conductor => "Conductor",
            Self::T3Code => "T3 Code",
            Self::Orca => "Orca",
            Self::Superset => "Superset",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        match id {
            "conductor" => Some(Self::Conductor),
            "t3code" => Some(Self::T3Code),
            "orca" => Some(Self::Orca),
            "superset" => Some(Self::Superset),
            _ => None,
        }
    }
}

/// Human-readable display name for a tool id.
pub fn tool_label(tool: &str) -> &str {
    Tool::from_id(tool).map(Tool::label).unwrap_or(tool)
}

/// One-time warning explaining the shared-folder hazard with the source app.
pub fn tool_archive_warning(tool: &str) -> String {
    format!(
        "Archiving a workspace in {} deletes the directory Bridge now uses. Archive it in Bridge instead to only forget it.",
        tool_label(tool)
    )
}

/// Setup, run and archive scripts a tool keeps for a repository. Kept with
/// the adopted workspace and lowered into inert `script` setup candidates;
/// Bridge never runs them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scripts {
    pub setup: Option<String>,
    pub run: Option<String>,
    pub run_mode: Option<String>,
    pub archive: Option<String>,
}

impl Scripts {
    pub fn is_empty(&self) -> bool {
        self.setup.is_none() && self.run.is_none() && self.archive.is_none()
    }
}

/// A folder another tool made a workspace of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    /// The tool's import id (`conductor`, `t3code`, `orca`, `superset`).
    pub tool: &'static str,
    pub path: PathBuf,
    /// The folder's own name, used when the tool gives none.
    pub name: String,
    /// What the tool called the workspace.
    pub title: Option<String>,
    /// Archived in the tool: left out.
    pub archived: bool,
    /// Where the record came from, for provenance (`conductor:<id>`, or the
    /// folder for one found on disk only).
    pub source_ref: String,
    pub scripts: Option<Scripts>,
}

/// What git says a candidate folder is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Probe {
    /// No folder there.
    Missing,
    /// A folder git does not know.
    NotGit,
    /// The repository's main checkout, not a workspace.
    MainCheckout,
    /// A checkout its main repository does not list as a worktree.
    Unregistered,
    /// A worktree on a detached HEAD: it needs a branch first.
    Detached { root: PathBuf },
    OnBranch { root: PathBuf, branch: String },
}

/// Why a candidate was not adopted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    ArchivedInTool,
    Missing,
    NotAWorktree,
    NeedsBranch,
    MainCheckout,
    Duplicate,
}

impl Reason {
    /// How the import summary says it.
    pub fn text(self) -> &'static str {
        match self {
            Self::ArchivedInTool => "workspaces archived there",
            Self::Missing => "workspaces whose folder is gone",
            Self::NotAWorktree => "folders that are not git worktrees",
            Self::NeedsBranch => "workspaces on a detached HEAD, which need a branch first",
            Self::MainCheckout => "repository checkouts, which are projects, not workspaces",
            Self::Duplicate => "workspaces listed twice",
        }
    }
}

/// What happens to one candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Adopt { root: PathBuf, branch: String },
    AlreadyInBridge,
    LeftOut(Reason),
}

/// Each repository's worktrees as git lists them, asked once per repository.
type Listings = std::collections::HashMap<PathBuf, Option<Vec<git::GitWorktreeEntry>>>;

/// Tool-owned directories under `home` that are never adoptable local worktrees:
/// - `~/conductor/cloud-workspaces`
/// - `~/conductor/remote-workspace-sync`
/// - `~/conductor/repos` clones themselves (though an older nested
///   `<repo>/.conductor/<ws>` inside one IS a worktree)
pub fn is_skipped_tool_path(home: &Path, path: &Path) -> bool {
    let real_home = real_path(home);
    let real_target = real_path(path);
    let skipped_trees = [
        real_home.join("conductor/cloud-workspaces"),
        real_home.join("conductor/remote-workspace-sync"),
    ];
    if skipped_trees.iter().any(|root| real_target.starts_with(root)) {
        return true;
    }
    let repos_root = real_home.join("conductor/repos");
    if let Ok(rel) = real_target.strip_prefix(&repos_root) {
        // `~/conductor/repos` itself and direct repo clones (`~/conductor/repos/<repo>`)
        // are main repositories, not worktrees. Nested `<repo>/.conductor/<ws>` is allowed.
        let mut parts = rel.components();
        let first = parts.next();
        let second = parts.next();
        let third = parts.next();
        let is_nested_conductor_ws = first.is_some()
            && second.is_some_and(|c| c.as_os_str() == ".conductor")
            && third.is_some();
        return !is_nested_conductor_ws;
    }
    false
}

fn non_hidden_subdirs(path: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(path) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
        .map(|entry| entry.path())
        .collect();
    out.sort();
    out
}

/// Collect candidate worktree folders under a standard ADE worktree root
/// (`<root>/<repo>/<ws>`, or a direct `<root>/<ws>` if it already carries a
/// `.git` entry). Never recurses into repository working trees.
fn collect_two_level_worktrees(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for first in non_hidden_subdirs(root) {
        if first.join(".git").exists() {
            out.push(first);
        } else {
            out.extend(non_hidden_subdirs(&first));
        }
    }
    out
}

fn disk_candidate(tool: Tool, folder: PathBuf) -> Candidate {
    let name = folder
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let source_ref = format!("{}-folder:{}", tool.id(), folder.display());
    Candidate {
        tool: tool.id(),
        path: folder,
        name,
        title: None,
        archived: false,
        source_ref,
        scripts: None,
    }
}

/// Scan the default on-disk worktree roots for one ADE under `home`:
/// - Conductor: `~/conductor/workspaces/<repo>/<ws>`, older `<repo>/.conductor/<ws>`
///   (skipping `cloud-workspaces`, `remote-workspace-sync`, and `repos` clones)
/// - T3 Code: `~/.t3/worktrees`
/// - Orca: `~/orca/workspaces`
/// - Superset: `~/.paradev/worktrees`, legacy `~/.superset/worktrees`
pub fn discover_tool_on_disk(
    tool: Tool,
    home: &Path,
    extra_repo_roots: &[PathBuf],
) -> Vec<Candidate> {
    let mut folders = Vec::new();
    match tool {
        Tool::Conductor => {
            folders.extend(collect_two_level_worktrees(&home.join("conductor/workspaces")));
            let mut repo_roots: Vec<PathBuf> = extra_repo_roots.to_vec();
            repo_roots.extend(non_hidden_subdirs(&home.join("conductor/repos")));
            repo_roots.sort();
            repo_roots.dedup();
            for repo_root in repo_roots {
                folders.extend(non_hidden_subdirs(&repo_root.join(".conductor")));
            }
        }
        Tool::T3Code => {
            folders.extend(collect_two_level_worktrees(&home.join(".t3/worktrees")));
        }
        Tool::Orca => {
            folders.extend(collect_two_level_worktrees(&home.join("orca/workspaces")));
        }
        Tool::Superset => {
            folders.extend(collect_two_level_worktrees(&home.join(".paradev/worktrees")));
            folders.extend(collect_two_level_worktrees(&home.join(".superset/worktrees")));
        }
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for folder in folders {
        if is_skipped_tool_path(home, &folder) {
            continue;
        }
        let key = real_path(&folder);
        if seen.insert(key) {
            out.push(disk_candidate(tool, folder));
        }
    }
    out
}

/// Scan default on-disk worktree roots for all supported ADEs under `home`.
pub fn discover_on_disk(home: &Path, extra_repo_roots: &[PathBuf]) -> Vec<Candidate> {
    let mut out = Vec::new();
    for tool in Tool::ALL {
        out.extend(discover_tool_on_disk(tool, home, extra_repo_roots));
    }
    out
}

/// Ask git what `path` is. Runs git; never call it while the database is held.
pub fn probe(path: &Path) -> Probe {
    probe_with(path, &mut Listings::new())
}

/// [`probe`], reusing each repository's worktree list. A linked worktree
/// names its repository in its `.git` file, read without starting git; git
/// answers for anything else.
fn probe_with(path: &Path, listings: &mut Listings) -> Probe {
    if !path.is_dir() {
        return Probe::Missing;
    }
    let Some(root) = git::linked_worktree_repo_root(path).or_else(|| git::main_worktree_root(path)) else {
        return Probe::NotGit;
    };
    let real = real_path(path);
    let root = real_path(&root);
    if real == root {
        return Probe::MainCheckout;
    }
    let Some(entries) = listings.entry(root.clone()).or_insert_with(|| git::list_worktrees(&root).ok()) else {
        return Probe::NotGit;
    };
    match entries.iter().find(|entry| real_path(&entry.path) == real) {
        None => Probe::Unregistered,
        Some(entry) => match branch_of(entry) {
            Some(branch) => Probe::OnBranch { root, branch },
            None => Probe::Detached { root },
        },
    }
}

/// The branch a worktree is on, by `git worktree list --porcelain`: none when
/// detached, even if a branch line came with it.
fn branch_of(entry: &git::GitWorktreeEntry) -> Option<String> {
    if entry.detached {
        return None;
    }
    entry.branch.clone().filter(|branch| !branch.is_empty())
}

/// A folder's real path, or the path as given when it does not resolve.
pub fn real_path(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

/// Decide every candidate's outcome, given what git said about it and the
/// folders Bridge already has. Pure: every candidate gets exactly one outcome,
/// no folder is adopted twice, and nothing archived in the tool is adopted.
pub fn plan(candidates: &[(Candidate, Probe)], in_bridge: &HashSet<PathBuf>) -> Vec<Outcome> {
    let mut seen = HashSet::new();
    candidates
        .iter()
        .map(|(candidate, probe)| {
            let path = real_path(&candidate.path);
            if !seen.insert(path.clone()) {
                return Outcome::LeftOut(Reason::Duplicate);
            }
            if candidate.archived {
                return Outcome::LeftOut(Reason::ArchivedInTool);
            }
            match probe {
                Probe::Missing => Outcome::LeftOut(Reason::Missing),
                Probe::NotGit | Probe::Unregistered => Outcome::LeftOut(Reason::NotAWorktree),
                Probe::MainCheckout => Outcome::LeftOut(Reason::MainCheckout),
                Probe::Detached { .. } => Outcome::LeftOut(Reason::NeedsBranch),
                Probe::OnBranch { .. } if in_bridge.contains(&path) => Outcome::AlreadyInBridge,
                Probe::OnBranch { root, branch } => Outcome::Adopt { root: root.clone(), branch: branch.clone() },
            }
        })
        .collect()
}

/// What an adoption did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Report {
    /// The new workspaces, with their folders.
    pub adopted: Vec<(String, PathBuf)>,
    pub already_in_bridge: usize,
    pub left_out: BTreeMap<Reason, usize>,
    /// Imported chats that moved under an adopted workspace.
    pub relinked_chats: usize,
    /// Adopted workspaces that brought scripts with them.
    pub with_scripts: usize,
    /// Inert `CandidateKind::Script` setup candidates written through the I0 writer.
    pub script_candidates: usize,
    /// One-time per-tool warnings emitted on this run (e.g. archiving in the
    /// other app deletes the directory Bridge now uses).
    pub warnings: Vec<String>,
}

impl Report {
    /// Bridge's state changed: a workspace was added or a chat moved.
    pub fn imported_any(&self) -> bool {
        !self.adopted.is_empty() || self.relinked_chats > 0
    }
}

fn install(db: &Connection) -> Result<(), BridgeError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS adopted_worktrees (
            workspace_id TEXT PRIMARY KEY,
            tool TEXT NOT NULL,
            path TEXT NOT NULL,
            source_ref TEXT NOT NULL,
            scripts TEXT,
            adopted_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS adopted_worktree_warnings (
            tool TEXT PRIMARY KEY,
            shown_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

fn table_exists_named(db: &Connection, name: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        params![name],
        |row| row.get(0),
    )?)
}

fn table_exists(db: &Connection) -> Result<bool, BridgeError> {
    table_exists_named(db, TABLE)
}

/// Whether a workspace's folder belongs to another tool. Bridge must never
/// delete such a folder.
pub fn is_external(db: &Connection, workspace_id: &str) -> Result<bool, BridgeError> {
    if !table_exists(db)? {
        return Ok(false);
    }
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM adopted_worktrees WHERE workspace_id=?1)",
        params![workspace_id],
        |row| row.get(0),
    )?)
}

/// Whether a directory path belongs to an adopted external worktree. Bridge's
/// reclaim and sweep paths consult this so an adopted worktree is never deleted.
pub fn is_external_path(db: &Connection, path: &Path) -> Result<bool, BridgeError> {
    if !table_exists(db)? {
        return Ok(false);
    }
    let resolved = real_path(path).to_string_lossy().into_owned();
    let raw = path.to_string_lossy().into_owned();
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM adopted_worktrees WHERE path=?1 OR path=?2)",
        params![resolved, raw],
        |row| row.get(0),
    )?)
}

/// Forget that a workspace was adopted, when Bridge archives it.
pub(crate) fn forget(db: &Connection, workspace_id: &str) -> Result<(), BridgeError> {
    if table_exists(db)? {
        db.execute("DELETE FROM adopted_worktrees WHERE workspace_id=?1", params![workspace_id])?;
    }
    worktree_registry::detach_external_workspace(db, workspace_id)?;
    Ok(())
}

/// The folders Bridge already has as workspaces, by real path.
pub fn workspace_paths(db: &Connection) -> Result<HashSet<PathBuf>, BridgeError> {
    let mut statement = db.prepare("SELECT path FROM workspaces WHERE path IS NOT NULL")?;
    let paths = statement.query_map([], |row| row.get::<_, String>(0))?;
    let mut out = HashSet::new();
    for path in paths {
        out.insert(real_path(Path::new(&path?)));
    }
    Ok(out)
}

/// Record the plan: a project per main checkout, a workspace per adopted
/// worktree, marked as `external` in `adopted_worktrees` and `worktrees`,
/// imported chats from that folder moved under it, one-time per-tool warnings
/// emitted, and any scripts written as inert `script` setup candidates through
/// the I0 writer.
pub fn write(db: &Connection, candidates: &[Candidate], outcomes: &[Outcome]) -> Result<Report, BridgeError> {
    write_with_script_sources(db, candidates, outcomes, &[], &[])
}

struct AdoptedRow {
    id: String,
    path: String,
    relinked_chats: usize,
    script_source: Option<scripts::ProjectScriptSource>,
}

/// The scripts the tool itself holds for a candidate's repository, as a source
/// for the script writer.
fn tool_script_source(candidate: &Candidate, root: &Path) -> Option<scripts::ProjectScriptSource> {
    let scripts = candidate.scripts.as_ref().filter(|scripts| !scripts.is_empty())?;
    Some(scripts::ProjectScriptSource {
        tool: candidate.tool,
        repo_root: root.to_path_buf(),
        source_ref: format!("{}:{}", candidate.tool, root.to_string_lossy()),
        source_label: format!("{} project scripts", tool_label(candidate.tool)),
        scripts: scripts.clone(),
    })
}

/// Whether an earlier import adopted this folder for the same tool.
fn adopted_for_tool(db: &Connection, candidate: &Candidate) -> Result<bool, BridgeError> {
    let path = real_path(&candidate.path).to_string_lossy().into_owned();
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM adopted_worktrees WHERE path=?1 AND tool=?2)",
        params![path, candidate.tool],
        |row| row.get(0),
    )?)
}

/// Whether the project files already say everything a tool's own record of a
/// repository's scripts says. Orca and Superset keep no record of their own:
/// their adapters read these same files, so writing both would offer every
/// script twice.
fn said_by_files(source: &scripts::ProjectScriptSource, files: &[scripts::ProjectScriptSource]) -> bool {
    let phases = |scripts: &Scripts| [scripts.setup.clone(), scripts.run.clone(), scripts.archive.clone()];
    let text = |phase: &Option<String>| phase.as_deref().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned);
    let files: Vec<[Option<String>; 3]> = files
        .iter()
        .filter(|file| file.tool == source.tool && file.repo_root == source.repo_root)
        .map(|file| phases(&file.scripts).map(|phase| text(&phase)))
        .collect();
    phases(&source.scripts).iter().enumerate().all(|(index, phase)| match text(phase) {
        None => true,
        Some(wanted) => files.iter().any(|file| file[index].as_deref() == Some(wanted.as_str())),
    })
}

/// What the import summary says when the workspaces came over and their
/// scripts did not.
const SCRIPTS_NOT_WRITTEN: &str =
    "The workspaces came over, but their setup and run scripts did not. Import again to bring the scripts.";

fn insert_adopted_workspace(
    transaction: &rusqlite::Transaction<'_>,
    candidate: &Candidate,
    root: &Path,
    branch: &str,
    now: &str,
    has_worktrees_table: bool,
) -> Result<AdoptedRow, BridgeError> {
    let path = real_path(&candidate.path).to_string_lossy().into_owned();
    let root_str = root.to_string_lossy().into_owned();
    let project_name = Path::new(&root_str)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("Repository")
        .to_owned();
    transaction.execute(
        "INSERT OR IGNORE INTO projects(id,name,path,created_at) VALUES(?1,?2,?3,?4)",
        params![uuid::Uuid::new_v4().to_string(), project_name, root_str, now],
    )?;
    let project_id: Option<String> = transaction
        .query_row("SELECT id FROM projects WHERE path=?1", params![root_str], |row| row.get(0))
        .optional()?;
    let id = uuid::Uuid::new_v4().to_string();
    let title = candidate
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or(&candidate.name);
    transaction.execute(
        "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES(?1,?2,?3,?4,?5,?6,'idle',?7)",
        params![id, project_id, candidate.name, title, branch, path, now],
    )?;
    let script_source = tool_script_source(candidate, root);
    let scripts_json = script_source
        .as_ref()
        .map(|source| serde_json::to_string(&source.scripts))
        .transpose()
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    transaction.execute(
        "INSERT INTO adopted_worktrees(workspace_id,tool,path,source_ref,scripts,adopted_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![id, candidate.tool, path, candidate.source_ref, scripts_json, now],
    )?;
    if has_worktrees_table {
        let reason = format!(
            "adopted from {}; owned externally and never reclaimed by Bridge",
            tool_label(candidate.tool)
        );
        worktree_registry::register_external(
            transaction,
            root,
            Path::new(&path),
            Some(branch),
            Some(&id),
            &reason,
        )?;
    }
    let relinked_chats = transaction.execute(
        "UPDATE sessions SET workspace_id=?1 WHERE kind='imported' AND cwd=?2
           AND (workspace_id IS NULL OR workspace_id IN (SELECT id FROM workspaces WHERE path IS NOT ?2))",
        params![id, path],
    )?;
    store::event(
        transaction,
        "import",
        "workspace.adopted",
        &id,
        &format!("Adopted {title} from {}", candidate.tool),
    )?;
    Ok(AdoptedRow { id, path, relinked_chats, script_source })
}

/// [`write`], with what [`adopt`] learned before the database was held:
/// `roots` is each candidate's repository when git put it on a branch, and
/// `discovered_scripts` the project script files read from those repositories.
fn write_with_script_sources(
    db: &Connection,
    candidates: &[Candidate],
    outcomes: &[Outcome],
    roots: &[Option<PathBuf>],
    discovered_scripts: &[scripts::ProjectScriptSource],
) -> Result<Report, BridgeError> {
    install(db)?;
    let has_worktrees_table = table_exists_named(db, "worktrees")?;
    let transaction = db.unchecked_transaction()?;
    let now = Utc::now().to_rfc3339();
    let mut report = Report::default();
    let mut adopted_tools: BTreeSet<&'static str> = BTreeSet::new();
    // Repositories whose scripts are written: one with a worktree adopted now,
    // or adopted by an earlier import of the same tool. The second is what
    // lets importing again bring scripts an earlier run could not write; the
    // writer skips the ones it already has.
    let mut script_roots: BTreeSet<(String, PathBuf)> = BTreeSet::new();
    let mut tool_sources: Vec<scripts::ProjectScriptSource> = Vec::new();
    let mut seen_script_keys: HashSet<(String, PathBuf, String)> = HashSet::new();
    let mut keep_tool_source = |source: scripts::ProjectScriptSource, sources: &mut Vec<scripts::ProjectScriptSource>| {
        let key = (source.tool.to_owned(), source.repo_root.clone(), source.source_label.clone());
        if seen_script_keys.insert(key) {
            sources.push(source);
        }
    };

    for (index, (candidate, outcome)) in candidates.iter().zip(outcomes).enumerate() {
        let (root, branch) = match outcome {
            Outcome::Adopt { root, branch } => (root, branch),
            Outcome::AlreadyInBridge => {
                report.already_in_bridge += 1;
                if let Some(root) = roots.get(index).and_then(Option::as_ref) {
                    if adopted_for_tool(&transaction, candidate)? {
                        script_roots.insert((candidate.tool.to_owned(), root.clone()));
                        if let Some(source) = tool_script_source(candidate, root) {
                            keep_tool_source(source, &mut tool_sources);
                        }
                    }
                }
                continue;
            }
            Outcome::LeftOut(reason) => {
                *report.left_out.entry(*reason).or_insert(0) += 1;
                continue;
            }
        };
        let row = insert_adopted_workspace(&transaction, candidate, root, branch, &now, has_worktrees_table)?;
        if let Some(source) = row.script_source {
            report.with_scripts += 1;
            keep_tool_source(source, &mut tool_sources);
        }
        report.relinked_chats += row.relinked_chats;
        adopted_tools.insert(candidate.tool);
        script_roots.insert((candidate.tool.to_owned(), root.clone()));
        report.adopted.push((row.id, PathBuf::from(row.path)));
    }

    for tool in adopted_tools {
        let inserted = transaction.execute(
            &format!("INSERT OR IGNORE INTO {WARNINGS_TABLE}(tool,shown_at) VALUES(?1,?2)"),
            params![tool, now],
        )?;
        if inserted > 0 {
            report.warnings.push(tool_archive_warning(tool));
        }
    }

    transaction.commit()?;

    let mut seen_files = HashSet::new();
    let file_sources: Vec<scripts::ProjectScriptSource> = discovered_scripts
        .iter()
        .filter(|source| script_roots.contains(&(source.tool.to_owned(), source.repo_root.clone())))
        .filter(|source| seen_files.insert((source.tool, source.repo_root.clone(), source.source_label.clone())))
        .cloned()
        .collect();
    tool_sources.retain(|source| !said_by_files(source, &file_sources));
    let script_sources = [tool_sources, file_sources].concat();
    // The workspaces are committed. The script writer has its own transaction,
    // and its failure must not report the adoption as failed or lose the
    // one-time warnings recorded as shown above.
    match scripts::commit_project_scripts(db, &script_sources) {
        Ok(Some(commit)) => report.script_candidates = commit.imported as usize,
        Ok(None) => {}
        Err(error) => {
            eprintln!("bridge: adopted worktrees, but their project scripts were not written: {error}");
            report.warnings.push(SCRIPTS_NOT_WRITTEN.into());
        }
    }

    Ok(report)
}

/// Probe every candidate and read project script files without the database
/// held, then plan and write under it.
pub fn adopt(db: &crate::runtime::DbLock, candidates: Vec<Candidate>) -> Result<Report, BridgeError> {
    let mut listings = Listings::new();
    let probed: Vec<(Candidate, Probe)> = candidates
        .into_iter()
        .map(|candidate| {
            let probe = probe_with(&candidate.path, &mut listings);
            (candidate, probe)
        })
        .collect();
    // Read the project script files before taking the database lock: neither
    // git nor a file read of another tool's config runs while `core.db` is held.
    let mut seen_repos: BTreeSet<(Tool, PathBuf)> = BTreeSet::new();
    let mut discovered_scripts = Vec::new();
    let mut roots = Vec::with_capacity(probed.len());
    for (candidate, probe) in &probed {
        let Probe::OnBranch { root, .. } = probe else {
            roots.push(None);
            continue;
        };
        roots.push(Some(root.clone()));
        if let Some(tool) = Tool::from_id(candidate.tool) {
            if seen_repos.insert((tool, root.clone())) {
                discovered_scripts.extend(scripts::discover_project_script_files(root, Some(tool)));
            }
        }
    }
    let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let in_bridge = workspace_paths(&db)?;
    let outcomes = plan(&probed, &in_bridge);
    let candidates: Vec<Candidate> = probed.into_iter().map(|(candidate, _)| candidate).collect();
    write_with_script_sources(&db, &candidates, &outcomes, &roots, &discovered_scripts)
}

/// A folder another tool shows as a place of its own, opened in Bridge as
/// opening a folder does: a repository's main checkout becomes a workspace of
/// its project, any other folder a workspace with no project. Never
/// `external`: Bridge did not adopt someone else's worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opening {
    pub path: PathBuf,
    /// The new workspace's title.
    pub title: String,
}

/// What opening one folder came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Opened {
    /// A workspace made now, with its project for a repository.
    Made { workspace: String, project: Option<String> },
    /// Bridge already had the folder.
    Existing { workspace: String, project: Option<String> },
    /// Bridge has the folder archived: left as it is. With its project when
    /// that is still in use through another checkout: only this one is put
    /// away, not the project.
    Archived { workspace: String, project: Option<String> },
    /// No folder there.
    Missing,
}

impl Opened {
    /// The workspace and project the folder is now, unless archived or gone.
    pub fn place(&self) -> Option<(&str, Option<&str>)> {
        match self {
            Self::Made { workspace, project } | Self::Existing { workspace, project } => Some((workspace, project.as_deref())),
            Self::Archived { .. } | Self::Missing => None,
        }
    }

    /// The project the folder is in, while anything of it is in use.
    pub fn project(&self) -> Option<&str> {
        match self {
            Self::Made { project, .. } | Self::Existing { project, .. } | Self::Archived { project, .. } => project.as_deref(),
            Self::Missing => None,
        }
    }

    /// Archived, with nothing of its project still in use.
    pub fn is_closed(&self) -> bool {
        matches!(self, Self::Archived { project: None, .. })
    }
}

/// Open each folder: Git is asked what it is without the database held,
/// then a folder Bridge already has (archived or not) is kept as it is, and
/// the rest made in one transaction, each exactly as
/// [`BridgeCore::create_workspace`](crate::runtime::BridgeCore::create_workspace)
/// then `connect_workspace_folder` would.
pub fn open_folders(db: &crate::runtime::DbLock, folders: &[Opening]) -> Result<Vec<Opened>, BridgeError> {
    let probed: Vec<Option<(PathBuf, Option<(String, Option<String>)>)>> = folders
        .iter()
        .map(|folder| {
            folder.path.is_dir().then(|| {
                let repo = crate::workspaces::probe_folder(&folder.path);
                let resolved = repo.as_ref().map_or_else(|| real_path(&folder.path), |(root, _)| PathBuf::from(root));
                (resolved, repo)
            })
        })
        .collect();
    let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let transaction = db.unchecked_transaction()?;
    let mut held: BTreeMap<PathBuf, (String, Option<String>, bool)> = BTreeMap::new();
    let mut in_use: BTreeSet<String> = BTreeSet::new();
    {
        let mut statement = transaction.prepare("SELECT id, project_id, path, archived_at IS NOT NULL FROM workspaces WHERE path IS NOT NULL ORDER BY created_at, id")?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, String>(2)?, row.get::<_, bool>(3)?)))?;
        for row in rows {
            let (id, project, path, archived) = row?;
            if !archived {
                in_use.extend(project.clone());
            }
            held.entry(real_path(Path::new(&path))).or_insert((id, project, archived));
        }
    }
    let mut out = Vec::with_capacity(folders.len());
    for (folder, probe) in folders.iter().zip(probed) {
        let Some((resolved, repo)) = probe else {
            out.push(Opened::Missing);
            continue;
        };
        if let Some((workspace, project, archived)) = held.get(&resolved) {
            out.push(if *archived {
                Opened::Archived { workspace: workspace.clone(), project: project.clone().filter(|project| in_use.contains(project)) }
            } else {
                Opened::Existing { workspace: workspace.clone(), project: project.clone() }
            });
            continue;
        }
        let workspace = crate::workspaces::insert_workspace(&transaction, &folder.title)?;
        crate::workspaces::connect_folder(&transaction, &workspace, &folder.path, repo)?;
        let project: Option<String> = transaction.query_row("SELECT project_id FROM workspaces WHERE id=?1", [&workspace], |row| row.get(0))?;
        held.insert(resolved, (workspace.clone(), project.clone(), false));
        out.push(Opened::Made { workspace, project });
    }
    transaction.commit()?;
    Ok(out)
}

/// `ExternalHarnessImporter` for external ADE project script files (Conductor
/// `conductor.json` / `.conductor/settings.toml`, T3 `t3.json`, Orca
/// `orca.yaml`, Superset `.paradev/config.json` / `.paradev/config.local.json`
/// / `.superset/config.json`), wired into the I0 discover/preview/validate/
/// normalize/commit conformance pipeline.
#[derive(Debug, Default, Clone, Copy)]
pub struct WorktreeScriptsImporter;

fn outside_approved_roots_candidate(artifact: &DiscoveredArtifact) -> ImportCandidate {
    let payload = serde_json::json!({});
    ImportCandidate {
        candidate_id: deterministic_identity(
            IMPORTER_PROVIDER,
            &artifact.canonical_source_ref,
            None,
            "outside-approved-roots",
            &CandidateKind::Unsupported,
        ),
        source: source_now(
            IMPORTER_PROVIDER,
            IMPORTER_ADAPTER_VERSION,
            Path::new(&artifact.canonical_source_ref),
            None,
            Some(IMPORTER_SCHEMA_GATE.into()),
        ),
        source_native_id: None,
        kind: CandidateKind::Unsupported,
        title: artifact.source_label.clone(),
        created_at: None,
        updated_at: None,
        project_hint: None,
        content_hash: crate::external_import::content_hash(&payload),
        stability: Stability::Unavailable,
        confidence_bps: 0,
        selected_by_default: false,
        redaction_summary: RedactionSummary {
            structured_fields_excluded: 0,
            text_values_redacted: 0,
            categories: Vec::new(),
            safely_representable: false,
        },
        diagnostics: vec![ImportDiagnostic {
            code: "outside_approved_roots".into(),
            severity: "error".into(),
            classification: SourceClassification::Documented,
            message: "Script file sits outside the user-approved roots".into(),
            recovery: None,
            source_label: Some(artifact.source_label.clone()),
        }],
        normalized_payload: payload,
    }
}

fn script_repo_root(canonical: &Path) -> Option<&Path> {
    if canonical
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|dir| dir == ".conductor" || dir == ".paradev" || dir == ".superset")
    {
        canonical.parent().and_then(Path::parent)
    } else {
        canonical.parent()
    }
}

impl ExternalHarnessImporter for WorktreeScriptsImporter {
    fn discover(&self, request: &DiscoveryRequest) -> Result<DiscoveryResult, BridgeError> {
        let mut artifacts = Vec::new();
        let mut diagnostics = Vec::new();
        let mut seen = HashSet::new();
        for root_str in &request.approved_roots {
            let root = Path::new(root_str);
            let canonical_root = match root.canonicalize() {
                Ok(path) if path.is_dir() => path,
                _ => {
                    diagnostics.push(ImportDiagnostic {
                        code: "missing_root".into(),
                        severity: "warning".into(),
                        classification: SourceClassification::Documented,
                        message: format!("Approved root {} does not exist", root.display()),
                        recovery: None,
                        source_label: Some(root_str.clone()),
                    });
                    continue;
                }
            };
            for source in scripts::discover_project_script_files(&canonical_root, None) {
                if !seen.insert(source.source_ref.clone()) {
                    continue;
                }
                let estimated_bytes = std::fs::metadata(&source.source_ref).map_or(0, |m| m.len());
                let artifact_id = deterministic_identity(
                    IMPORTER_PROVIDER,
                    &source.source_ref,
                    Some(source.tool),
                    &source.source_label,
                    &CandidateKind::Script,
                );
                artifacts.push(DiscoveredArtifact {
                    artifact_id,
                    canonical_source_ref: source.source_ref,
                    source_label: format!("{} ({})", source.source_label, tool_label(source.tool)),
                    kind: CandidateKind::Script,
                    classification: SourceClassification::Documented,
                    stability: Stability::Stable,
                    estimated_bytes,
                    modified_at: None,
                    required_schema_gate: Some(IMPORTER_SCHEMA_GATE.into()),
                    title: Some(source.tool.into()),
                    project_path: Some(canonical_root.to_string_lossy().into_owned()),
                    started_at: None,
                });
            }
        }
        Ok(DiscoveryResult {
            discovery_id: uuid::Uuid::new_v4().to_string(),
            provider: IMPORTER_PROVIDER.into(),
            approved_roots: request.approved_roots.clone(),
            source_version: request.source_version.clone(),
            format_versions: BTreeMap::from([(
                IMPORTER_SCHEMA_GATE.into(),
                IMPORTER_SCHEMA_GATE.into(),
            )]),
            artifacts,
            diagnostics,
            discovered_at: Utc::now().to_rfc3339(),
        })
    }

    fn preview(
        &self,
        discovery: &DiscoveryResult,
        selection: &DiscoverySelection,
    ) -> Result<Vec<ImportCandidate>, BridgeError> {
        if discovery.provider != IMPORTER_PROVIDER {
            return Err(BridgeError::Invalid(format!(
                "Discovery belongs to '{}', not '{IMPORTER_PROVIDER}'",
                discovery.provider
            )));
        }
        if !discovery.format_versions.contains_key(IMPORTER_SCHEMA_GATE) {
            return Err(BridgeError::Invalid(
                "Discovery did not pass the worktree scripts schema gate".into(),
            ));
        }
        let wanted: HashSet<&str> = selection.artifact_ids.iter().map(String::as_str).collect();
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let approved_roots: Vec<PathBuf> = discovery.approved_roots.iter().map(PathBuf::from).collect();
        let mut out = Vec::new();
        for artifact in discovery
            .artifacts
            .iter()
            .filter(|artifact| wanted.contains(artifact.artifact_id.as_str()))
        {
            let Ok(canonical) =
                canonicalize_approved_path(&approved_roots, Path::new(&artifact.canonical_source_ref))
            else {
                out.push(outside_approved_roots_candidate(artifact));
                continue;
            };
            let tool = artifact.title.as_deref().and_then(Tool::from_id);
            let Some(repo_root) = script_repo_root(&canonical) else {
                continue;
            };
            let matched: Vec<scripts::ProjectScriptSource> =
                scripts::discover_project_script_files(repo_root, tool)
                    .into_iter()
                    .filter(|source| real_path(Path::new(&source.source_ref)) == canonical)
                    .collect();
            if matched.is_empty() {
                continue;
            }
            let bundle = scripts::build_script_bundle(IMPORTER_PROVIDER, &matched);
            let resolved = import_bundle::resolve(vec![bundle])?;
            let lowered = import_bundle::lower(&resolved);
            out.extend(lowered.candidates);
        }
        Ok(out)
    }

    fn validate(&self, candidate: &ImportCandidate, schema_gate: &SchemaGate) -> ValidationResult {
        let mut result = validate_schema_version(schema_gate, candidate.source.schema_version.as_deref());
        if candidate.source.provider != IMPORTER_PROVIDER {
            result.accepted = false;
            result.diagnostics.push(ImportDiagnostic {
                code: "wrong_provider".into(),
                severity: "error".into(),
                classification: SourceClassification::Documented,
                message: format!(
                    "Expected provider '{IMPORTER_PROVIDER}', got '{}'",
                    candidate.source.provider
                ),
                recovery: None,
                source_label: Some(candidate.title.clone()),
            });
        }
        if !candidate.redaction_summary.safely_representable {
            result.accepted = false;
            result.diagnostics.push(ImportDiagnostic {
                code: "not_safely_representable".into(),
                severity: "error".into(),
                classification: SourceClassification::Documented,
                message: "Candidate is not safely representable".into(),
                recovery: None,
                source_label: Some(candidate.title.clone()),
            });
        }
        result
    }

    fn normalize(
        &self,
        candidate: ImportCandidate,
    ) -> Result<NormalizedImportCandidate, BridgeError> {
        if candidate.source.provider != IMPORTER_PROVIDER {
            return Err(BridgeError::Invalid(format!(
                "Expected provider '{IMPORTER_PROVIDER}', got '{}'",
                candidate.source.provider
            )));
        }
        if !candidate.redaction_summary.safely_representable {
            return Err(BridgeError::Invalid(
                "Import candidate is not safely representable".into(),
            ));
        }
        let deterministic_bridge_id = deterministic_identity(
            &candidate.source.provider,
            &candidate.source.canonical_source_ref,
            candidate.source_native_id.as_deref(),
            &candidate.content_hash,
            &candidate.kind,
        );
        Ok(NormalizedImportCandidate {
            deterministic_bridge_id,
            candidate,
        })
    }

    fn fixture_manifest(&self) -> FixtureManifest {
        FixtureManifest {
            provider: IMPORTER_PROVIDER.into(),
            adapter_version: IMPORTER_ADAPTER_VERSION.into(),
            formats: vec![FixtureFormat {
                source: IMPORTER_SCHEMA_GATE.into(),
                classification: SourceClassification::Documented,
                versions: vec![IMPORTER_SCHEMA_GATE.into()],
            }],
        }
    }
}

#[cfg(test)]
#[path = "import_worktrees/tests.rs"]
pub(crate) mod tests;
