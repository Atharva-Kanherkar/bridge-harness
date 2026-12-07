//! Projects & workspaces domain: the state logic behind the `projects/*`
//! and `workspaces/*` protocol methods, as [`BridgeCore`] methods.
//!
//! Host shells keep only transport concerns — which threads run blocking Git
//! or filesystem scans, and event emission after a mutation. Everything that
//! reads or writes runtime state lives here.

use crate::model::{BridgeState, Workspace};
use crate::runtime::BridgeCore;
use crate::{git, store, BridgeError};
use chrono::Utc;
use rusqlite::{params, Connection};
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// `workspaces/refresh_workspace_stats`'s result: the workspace as stored
/// after the read, absent when it was archived while Git ran.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshedWorkspace {
    pub workspace: Option<Workspace>,
}

impl BridgeCore {
    /// Clone a GitHub repository, then deliberately reuse the normal folder
    /// connection path so all downstream workspace/session semantics stay identical.
    pub fn clone_workspace_repo(&self, url: &str, destination: Option<&str>) -> Result<BridgeState, BridgeError> {
        let name = crate::project_onboarding::validate_github_url(url)?
            .trim_end_matches('/').rsplit(['/', ':']).next().unwrap_or("project").trim_end_matches(".git").to_string();
        let target = destination.map(PathBuf::from).unwrap_or_else(|| self.database_path.parent().unwrap_or(Path::new(".")).join("projects").join(&name));
        let cloned = crate::project_onboarding::clone_repo(url, &target)?;
        let existing_ids: std::collections::HashSet<_> = self.state_snapshot()?.workspaces.into_iter().map(|workspace| workspace.id).collect();
        let state = self.create_workspace(&name)?;
        let workspace = state.workspaces.iter().find(|workspace| !existing_ids.contains(&workspace.id))
            .ok_or_else(|| BridgeError::Invalid("Bridge could not register the cloned project".into()))?;
        self.connect_workspace_folder(&workspace.id, cloned.to_str().ok_or_else(|| BridgeError::Invalid("Clone path is not valid UTF-8".into()))?)
    }
    pub fn add_project(&self, path: &str) -> Result<BridgeState, BridgeError> {
        let clean = git::validate_repo(Path::new(path))?;
        let name = Path::new(&clean)
            .file_name()
            .and_then(|x| x.to_str())
            .unwrap_or("Repository")
            .to_string();
        let id = Uuid::new_v4().to_string();
        let db = self.db.lock().unwrap();
        db.execute(
            "INSERT OR IGNORE INTO projects(id,name,path,created_at) VALUES(?1,?2,?3,?4)",
            params![id, name, clean, Utc::now().to_rfc3339()],
        )?;
        store::event(
            &db,
            "project",
            "project.added",
            &id,
            &format!("Added {name}"),
        )?;
        store::state(&db)
    }

    /// Create a repo-less workspace. A folder/git repo can be connected later.
    pub fn create_workspace(&self, title: &str) -> Result<BridgeState, BridgeError> {
        let name = title.trim();
        if name.is_empty() {
            return Err(BridgeError::Invalid("Workspace name is required".into()));
        }
        let id = Uuid::new_v4().to_string();
        let db = self.db.lock().unwrap();
        db.execute(
            "INSERT INTO workspaces(id,title,status,created_at) VALUES(?1,?2,'idle',?3)",
            params![id, name, Utc::now().to_rfc3339()],
        )?;
        store::event(
            &db,
            "supervisor",
            "workspace.created",
            &id,
            &format!("Created workspace {name}"),
        )?;
        store::state(&db)
    }

    pub fn connect_workspace_folder(
        &self,
        workspace_id: &str,
        path: &str,
    ) -> Result<BridgeState, BridgeError> {
        let folder = Path::new(path);
        if !folder.is_dir() {
            return Err(BridgeError::Invalid("That folder no longer exists".into()));
        }
        // Probe Git before taking the database lock so subprocess I/O never
        // blocks the send path.
        let repo_info = git::validate_repo(folder)
            .ok()
            .map(|root| (root, git::current_branch(folder)));
        let db = self.db.lock().unwrap();
        let (resolved_path, project_id, branch) = match repo_info {
            Some((root, branch)) => {
                let name = Path::new(&root)
                    .file_name()
                    .and_then(|value| value.to_str())
                    .unwrap_or("Repository")
                    .to_string();
                db.execute(
                    "INSERT OR IGNORE INTO projects(id,name,path,created_at) VALUES(?1,?2,?3,?4)",
                    params![
                        Uuid::new_v4().to_string(),
                        name,
                        root,
                        Utc::now().to_rfc3339()
                    ],
                )?;
                let project_id: Option<String> = db
                    .query_row(
                        "SELECT id FROM projects WHERE path=?1",
                        params![root],
                        |r| r.get(0),
                    )
                    .ok();
                (root, project_id, branch)
            }
            None => (folder.to_string_lossy().to_string(), None, None),
        };
        crate::project_archive::refuse_folder_of_archived(&db, workspace_id, &resolved_path)?;
        db.execute(
            "UPDATE workspaces SET path=?2,project_id=?3,branch=?4 WHERE id=?1",
            params![workspace_id, resolved_path, project_id, branch],
        )?;
        store::event(
            &db,
            "supervisor",
            "workspace.connected",
            workspace_id,
            &format!("Connected {resolved_path}"),
        )?;
        store::state(&db)
    }

    /// Resolve a session's workspace root (`s.cwd` falling back to the
    /// connected workspace's `path`). Returns `None` for chats with no folder
    /// — e.g. direct chats — or when the recorded path no longer exists on
    /// disk.
    pub fn session_workspace_root(&self, session_id: &str) -> Option<PathBuf> {
        let path: Option<String> = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT COALESCE(s.cwd, w.path) FROM sessions s LEFT JOIN workspaces w ON w.id=s.workspace_id WHERE s.id=?1",
                params![session_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten();
        let candidate = PathBuf::from(path?);
        candidate.is_dir().then_some(candidate)
    }

    /// The workspace's recorded path. Hosts resolve this under the lock, then
    /// run Git scans outside it so a slow status scan cannot delay message
    /// submission or streaming writes.
    pub fn workspace_path(&self, workspace_id: &str) -> Result<String, BridgeError> {
        let db = self.db.lock().unwrap();
        let path: Option<String> = db.query_row(
            "SELECT path FROM workspaces WHERE id=?1",
            params![workspace_id],
            |r| r.get(0),
        )?;
        path.ok_or_else(|| BridgeError::Invalid("Connect a folder to this project first".into()))
    }

    /// Record the result of a Git status scan produced by [`git::stats`].
    /// When `branch` is set, the stored checkout name is refreshed too so a
    /// switch made in the terminal is not stuck on the previous chip.
    /// Store a workspace's Git counts and branch, and return the workspace.
    /// `None` when it was archived between the path read and this write.
    /// Writes only when something moved: the app polls this every few seconds.
    pub fn record_workspace_git_stats(
        &self,
        workspace_id: &str,
        (dirty, additions, deletions): (i64, i64, i64),
        branch: Option<&str>,
    ) -> Result<Option<Workspace>, BridgeError> {
        let db = self.db.lock().unwrap();
        db.execute(
            "UPDATE workspaces SET dirty_files=?2,additions=?3,deletions=?4,branch=COALESCE(?5,branch)
             WHERE id=?1 AND (dirty_files IS NOT ?2 OR additions IS NOT ?3 OR deletions IS NOT ?4
                              OR (?5 IS NOT NULL AND branch IS NOT ?5))",
            params![workspace_id, dirty, additions, deletions, branch],
        )?;
        store::workspace(&db, workspace_id)
    }

    /// Archive a clean, fully-stopped workspace: delete its dependent records
    /// in one transaction and remove the worktree. Returns without building a
    /// snapshot so the host can emit its state-changed notification as soon
    /// as the mutation lands — a snapshot failure afterwards must not
    /// suppress the notification for an archive that already happened.
    ///
    /// The caller holds the workspace's operation lock
    /// ([`BridgeCore::workspace_operation`]), as [`crate::api::archive_workspace`]
    /// does: Git runs here with the database released, and that lock is what
    /// keeps a session from starting in the workspace between the checks and
    /// the commit. It is not taken here because it is not reentrant.
    pub fn archive_workspace(&self, workspace_id: &str) -> Result<(), BridgeError> {
        let (path, repo, external, workers) = {
            let db = self.try_db()?;
            let (path, repo): (String, String) = db.query_row(
                "SELECT w.path,p.path FROM workspaces w JOIN projects p ON p.id=w.project_id WHERE w.id=?1",
                params![workspace_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let active: i64 = db.query_row(
                "SELECT COUNT(*) FROM sessions WHERE workspace_id=?1 AND status IN ('working','waiting','ready') AND ended_at IS NULL",
                params![workspace_id],
                |r| r.get(0),
            )?;
            if active > 0 {
                return Err(BridgeError::Invalid(
                    "Stop every running session before archiving this workspace".into(),
                ));
            }
            // Another tool's worktree, adopted in place: archiving it here only
            // forgets it. Its folder, and any uncommitted work in it, stay as they
            // are, so there is nothing to protect by refusing.
            let external = crate::import_worktrees::is_external(&db, workspace_id)?;
            // Enumerate before mutating: the worker rows cascade away with the
            // sessions this archive deletes, so anything missed here becomes an
            // orphan nothing can locate afterwards.
            let workers = worker_worktrees(&db, workspace_id)?;
            (path, repo, external, workers)
        };
        if !external {
            let (dirty, _, _) = git::stats(Path::new(&path))?;
            if dirty > 0 {
                return Err(BridgeError::Invalid(format!(
                    "Workspace has {dirty} uncommitted file(s). Commit or discard them before archiving"
                )));
            }
        }
        let at_risk = worker_worktrees_at_risk(&workers);
        if !at_risk.is_empty() {
            return Err(BridgeError::Invalid(format!(
                "{} worker worktree(s) have uncommitted changes. Commit, discard, or integrate them before archiving this workspace",
                at_risk.len()
            )));
        }
        let reclaimed_worktrees = workers.len() + usize::from(!external);
        // Dry-run the database mutations and audit write before deleting any
        // directory on disk, so a constraint or audit failure leaves worktrees
        // intact while keeping `git worktree remove` off the database lock.
        {
            let db = self.try_db()?;
            let active: i64 = db.query_row(
                "SELECT COUNT(*) FROM sessions WHERE workspace_id=?1 AND status IN ('working','waiting','ready') AND ended_at IS NULL",
                params![workspace_id],
                |r| r.get(0),
            )?;
            if active > 0 {
                return Err(BridgeError::Invalid(
                    "Stop every running session before archiving this workspace".into(),
                ));
            }
            let transaction = db.unchecked_transaction()?;
            archive_workspace_records_tx(&transaction, workspace_id, reclaimed_worktrees)?;
            transaction.rollback()?;
        }
        // Workers first: if one of these fails the archive stops before the
        // task worktree or database rows are removed.
        for worker in &workers {
            if worker.exists() {
                git::remove_worktree(Path::new(&repo), worker)?;
            }
        }
        if !external {
            git::remove_worktree(Path::new(&repo), Path::new(&path))?;
        }
        let auto_run_ids = {
            let db = self.try_db()?;
            let ids = crate::auto_run::run_ids_for_workspace(&db, workspace_id).unwrap_or_default();
            archive_workspace_records(&db, workspace_id, reclaimed_worktrees, || Ok(()))?;
            ids
        };
        if !auto_run_ids.is_empty() {
            if let Some(data_dir) = self.database_path.parent() {
                crate::auto::evidence::prune_run_artifacts(data_dir, &auto_run_ids);
            }
        }
        // The archive is committed; publish only now so a rolled-back
        // transaction can never announce itself.
        self.events.publish(crate::events::CoreEvent::StateChanged);
        Ok(())
    }
}

/// Every worker (child) worktree the workspace owns.
///
/// Worker worktrees are siblings of the task worktree, not children of it
/// (`git::worker_worktree_path`), so removing the task worktree leaves them
/// behind. Their rows reference `sessions(id) ON DELETE CASCADE`, which the
/// archive deletes — so a worktree this query does not find here can never be
/// found again: the directory stays on disk, still registered in the repo, with
/// nothing left pointing at it. Enumerating them is what makes the archive's
/// reclamation complete instead of a slow leak.
///
/// Both the live runtime table and the durable adoption table are consulted: a
/// worker that finished and was adopted is recorded in one, a worker that never
/// got that far in the other.
fn worker_worktrees(db: &Connection, workspace_id: &str) -> Result<Vec<PathBuf>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT DISTINCT path FROM (
             SELECT r.worktree_path AS path
               FROM worker_runtime r JOIN sessions s ON s.id = r.session_id
              WHERE s.workspace_id = ?1
             UNION
             SELECT a.worktree_path AS path
               FROM worker_worktree_adoptions a
              WHERE a.workspace_id = ?1
         )
         WHERE path IS NOT NULL AND TRIM(path) <> ''
         ORDER BY path",
    )?;
    let paths = statement
        .query_map(params![workspace_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(paths.into_iter().map(PathBuf::from).collect())
}

/// Which of a workspace's worker worktrees still hold uncommitted work.
///
/// A path that is no longer on disk is already reclaimed, not a problem. A path
/// git cannot read is reported as at-risk rather than assumed clean: the archive
/// refuses on doubt instead of deleting something it failed to inspect.
fn worker_worktrees_at_risk(worktrees: &[PathBuf]) -> Vec<PathBuf> {
    worktrees
        .iter()
        .filter(|path| path.exists())
        .filter(|path| git::worktree_is_dirty(path).unwrap_or(true))
        .cloned()
        .collect()
}

/// Delete every record that depends on a workspace, then the workspace row
/// itself, in one transaction; `remove_worktrees` runs inside it so a failed
/// worktree removal rolls everything back — and it runs strictly after the audit
/// write, because a rollback can undo rows but never a deleted directory.
/// `reclaimed_worktrees` is what the audit entry records as freed.
fn archive_workspace_records_tx(
    transaction: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    reclaimed_worktrees: usize,
) -> Result<(), BridgeError> {
    crate::prompt_mutations::deny_pending_for_workspace_tx(transaction, workspace_id)?;
    transaction.execute(
        "DELETE FROM worker_leases WHERE workspace_id=?1",
        params![workspace_id],
    )?;
    crate::external_import::detach_imported_from_workspace(transaction, workspace_id)?;
    transaction.execute(
        "DELETE FROM session_heads WHERE session_id IN (SELECT id FROM sessions WHERE workspace_id=?1)",
        params![workspace_id],
    )?;
    transaction.execute(
        "DELETE FROM session_provider_threads WHERE session_id IN (SELECT id FROM sessions WHERE workspace_id=?1)",
        params![workspace_id],
    )?;
    transaction.execute(
        "DELETE FROM session_entries WHERE session_id IN (SELECT id FROM sessions WHERE workspace_id=?1)",
        params![workspace_id],
    )?;
    transaction.execute(
        "DELETE FROM usage_ledger WHERE workspace_id=?1",
        params![workspace_id],
    )?;
    transaction.execute(
        "DELETE FROM auto_runs WHERE session_id IN (SELECT id FROM sessions WHERE workspace_id=?1)",
        params![workspace_id],
    )?;
    transaction.execute(
        "DELETE FROM sessions WHERE workspace_id=?1",
        params![workspace_id],
    )?;
    // The Work fact cache is keyed by workspace id but carries no foreign key,
    // because its key is kind-defined. Clean it up here so an archived
    // workspace's last observation does not linger.
    transaction.execute(
        "DELETE FROM work_fact_cache WHERE kind=?1 AND cache_key=?2",
        params![crate::work::FACT_CACHE_BASE_DIVERGENCE, workspace_id],
    )?;
    crate::import_worktrees::forget(transaction, workspace_id)?;
    transaction.execute("DELETE FROM workspaces WHERE id=?1", params![workspace_id])?;
    store::event(
        transaction,
        "supervisor",
        "workspace.archived",
        workspace_id,
        &format!(
            "Archived clean workspace; branch preserved; reclaimed {reclaimed_worktrees} worktree(s)"
        ),
    )?;
    Ok(())
}

pub fn archive_workspace_records(
    db: &Connection,
    workspace_id: &str,
    reclaimed_worktrees: usize,
    remove_worktrees: impl FnOnce() -> Result<(), BridgeError>,
) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    archive_workspace_records_tx(&transaction, workspace_id, reclaimed_worktrees)?;
    // Strictly after the audit write: a rollback can undo rows but not a deleted
    // directory, so anything that can fail on its own must fail before this.
    remove_worktrees()?;
    transaction.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(cwd: &Path, args: &[&str]) {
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
    }

    fn repository(root: &Path) -> PathBuf {
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q"]);
        git(
            &repo,
            &["config", "user.email", "bridge-test@example.invalid"],
        );
        git(&repo, &["config", "commit.gpgsign", "false"]);
        git(&repo, &["config", "user.name", "Bridge Test"]);
        std::fs::write(repo.join("shared.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "fixture", "-q"]);
        repo
    }

    fn fixture() -> (tempfile::TempDir, BridgeCore) {
        let scratch = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(scratch.path());
        (scratch, core)
    }

    fn count(core: &BridgeCore, table: &str) -> i64 {
        core.db
            .lock()
            .unwrap()
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
    }

    fn event_exists(core: &BridgeCore, kind: &str, entity_id: &str) -> bool {
        core.db
            .lock()
            .unwrap()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE kind=?1 AND entity_id=?2)",
                params![kind, entity_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    #[test]
    fn add_project_registers_a_repository_and_rejects_plain_folders() {
        let (scratch, core) = fixture();
        let repo = repository(scratch.path());

        let plain = scratch.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        assert!(core.add_project(plain.to_str().unwrap()).is_err());
        assert_eq!(count(&core, "projects"), 0);

        let snapshot = core.add_project(repo.to_str().unwrap()).unwrap();
        assert_eq!(snapshot.projects.len(), 1);
        assert_eq!(snapshot.projects[0].name, "repo");
        // Registering the same repository again is idempotent.
        let snapshot = core.add_project(repo.to_str().unwrap()).unwrap();
        assert_eq!(snapshot.projects.len(), 1);
    }

    #[test]
    fn create_workspace_requires_a_name_and_persists_the_row() {
        let (_scratch, core) = fixture();
        assert!(core.create_workspace("   ").is_err());
        assert_eq!(count(&core, "workspaces"), 0);

        let snapshot = core.create_workspace("  Payments  ").unwrap();
        assert_eq!(snapshot.workspaces.len(), 1);
        assert_eq!(snapshot.workspaces[0].title, "Payments");
        let workspace_id = snapshot.workspaces[0].id.clone();
        assert!(event_exists(&core, "workspace.created", &workspace_id));
    }

    #[test]
    fn connect_workspace_folder_links_repos_and_accepts_plain_folders() {
        let (scratch, core) = fixture();
        let repo = repository(scratch.path());
        core.create_workspace("Task").unwrap();
        let workspace_id: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM workspaces", [], |row| row.get(0))
            .unwrap();

        assert!(core
            .connect_workspace_folder(&workspace_id, scratch.path().join("gone").to_str().unwrap())
            .is_err());

        // A plain folder connects as-is: no project link, no branch.
        let plain = scratch.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        core.connect_workspace_folder(&workspace_id, plain.to_str().unwrap())
            .unwrap();
        let (path, project_id, branch): (String, Option<String>, Option<String>) = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT path,project_id,branch FROM workspaces WHERE id=?1",
                params![workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(path, plain.to_string_lossy());
        assert_eq!((project_id, branch), (None, None));

        // A repository resolves to its root, registers a project, records the branch.
        core.connect_workspace_folder(&workspace_id, repo.to_str().unwrap())
            .unwrap();
        let (project_id, branch): (Option<String>, Option<String>) = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT project_id,branch FROM workspaces WHERE id=?1",
                params![workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert!(project_id.is_some());
        assert!(branch.is_some());
        assert_eq!(count(&core, "projects"), 1);
        assert!(event_exists(&core, "workspace.connected", &workspace_id));
    }

    #[test]
    fn session_workspace_root_prefers_cwd_and_requires_the_directory_to_exist() {
        let (scratch, core) = fixture();
        let existing = scratch.path().join("cwd");
        std::fs::create_dir(&existing).unwrap();
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO workspaces(id,title,status,created_at) VALUES('w','Task','idle','now')", []).unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,cwd) VALUES('with-cwd','w','codex','S','idle','reported',?1)",
                params![existing.to_string_lossy()],
            ).unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,cwd) VALUES('missing-cwd','w','codex','S','idle','reported','/nonexistent/path')",
                [],
            ).unwrap();
        }
        assert_eq!(core.session_workspace_root("with-cwd"), Some(existing));
        assert_eq!(core.session_workspace_root("missing-cwd"), None);
        assert_eq!(core.session_workspace_root("unknown-session"), None);
    }

    #[test]
    fn workspace_path_errors_for_unknown_workspaces() {
        let (_scratch, core) = fixture();
        assert!(matches!(
            core.workspace_path("missing"),
            Err(BridgeError::Db(_))
        ));
    }

    #[test]
    fn workspace_path_distinguishes_folderless_and_connected_workspaces() {
        let (scratch, core) = fixture();
        let snapshot = core.create_workspace("Task").unwrap();
        let workspace_id = &snapshot.workspaces[0].id;

        let error = core.workspace_path(workspace_id).unwrap_err();
        assert!(matches!(error, BridgeError::Invalid(_)));
        assert_eq!(error.to_string(), "Connect a folder to this project first");

        core.connect_workspace_folder(workspace_id, scratch.path().to_str().unwrap())
            .unwrap();
        assert_eq!(
            core.workspace_path(workspace_id).unwrap(),
            scratch.path().to_string_lossy()
        );
    }

    #[test]
    fn recording_git_stats_updates_counts_and_tolerates_a_vanished_workspace() {
        let (_scratch, core) = fixture();
        core.create_workspace("Task").unwrap();
        let workspace_id: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM workspaces", [], |row| row.get(0))
            .unwrap();
        let recorded = core
            .record_workspace_git_stats(&workspace_id, (3, 10, 2), None)
            .unwrap()
            .expect("the workspace exists");
        assert_eq!(
            (recorded.dirty_files, recorded.additions, recorded.deletions),
            (3, 10, 2)
        );
        let (dirty, adds, dels): (i64, i64, i64) = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT dirty_files,additions,deletions FROM workspaces WHERE id=?1",
                params![workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!((dirty, adds, dels), (3, 10, 2));
        // The refresh race: a workspace archived between the path resolve and
        // the stats write updates zero rows and is reported as gone, not as an error.
        assert!(core
            .record_workspace_git_stats("already-archived", (1, 1, 1), None)
            .unwrap()
            .is_none());
    }

    /// Workspace 'w' backed by a real worktree of a real repository.
    fn archive_fixture(core: &BridgeCore, root: &Path) -> (PathBuf, PathBuf) {
        let repo = repository(root);
        let worktree = root.join("worktree");
        git::create_worktree(&repo, &worktree, "bridge/task").unwrap();
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
            params![repo.to_string_lossy()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,title,branch,path,status,created_at) VALUES('w','p','Task','bridge/task',?1,'stopped','now')",
            params![worktree.to_string_lossy()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,ended_at) VALUES('s','w','codex','S','stopped','reported','now')",
            [],
        )
        .unwrap();
        (repo, worktree)
    }

    /// Add `count` worker worktrees to the archive fixture's workspace, each a
    /// real child checkout of the same repository with its own session row.
    fn with_worker_worktrees(
        core: &BridgeCore,
        repo: &Path,
        root: &Path,
        count: usize,
    ) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        for index in 0..count {
            let path = root.join(format!("worker-{index}"));
            git::create_worktree(repo, &path, &format!("bridge/worker-{index}")).unwrap();
            let session = format!("worker-{index}");
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,parent_session_id,harness,label,status,metric_source,ended_at) VALUES(?1,'w','s','codex','W','stopped','reported','now')",
                params![session],
            )
            .unwrap();
            db.execute(
                "INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,worktree_path,worktree_branch,updated_at) VALUES(?1,'s','stopped','fam','key',?2,?3,'now')",
                params![session, path.to_string_lossy(), format!("bridge/worker-{index}")],
            )
            .unwrap();
            paths.push(path);
        }
        paths
    }

    #[test]
    fn archiving_through_the_api_finishes_under_the_operation_lock_it_already_holds() {
        let (scratch, core) = fixture();
        let (_repo, worktree) = archive_fixture(&core, scratch.path());
        let core = std::sync::Arc::new(core);
        let (sender, receiver) = std::sync::mpsc::channel();
        let archiving = core.clone();
        std::thread::spawn(move || {
            let archived = crate::api::archive_workspace(&archiving, "w").map(|_| ());
            sender.send(archived.map_err(|error| error.to_string())).ok();
        });

        let archived = receiver
            .recv_timeout(std::time::Duration::from_secs(30))
            .expect("the archive never returned: it waits on the workspace operation lock its caller holds");

        assert_eq!(archived, Ok(()));
        assert!(!worktree.exists());
    }

    #[test]
    fn archive_refuses_when_a_worker_worktree_has_uncommitted_work() {
        let (scratch, core) = fixture();
        let (repo, worktree) = archive_fixture(&core, scratch.path());
        let workers = with_worker_worktrees(&core, &repo, scratch.path(), 2);
        // One worker still holds work nobody committed.
        std::fs::write(workers[1].join("scratch.txt"), "unsaved\n").unwrap();

        let mut events = core.events.subscribe();
        let error = core.archive_workspace("w").unwrap_err();
        assert!(
            error.to_string().contains("uncommitted"),
            "the refusal names uncommitted work: {error}"
        );
        assert!(
            events.try_recv().is_err(),
            "a refused archive announces nothing"
        );
        // Nothing at all was destroyed — not the rows, not the clean worker.
        assert_eq!(count(&core, "workspaces"), 1);
        assert_eq!(count(&core, "sessions"), 3);
        assert!(worktree.exists(), "the task worktree survives");
        assert!(workers[0].exists(), "the clean worker survives the refusal");
        assert!(workers[1].exists(), "the dirty worker is never discarded");
    }

    #[test]
    fn archive_workspace_removes_records_and_the_worktree() {
        let (scratch, core) = fixture();
        let (_repo, worktree) = archive_fixture(&core, scratch.path());
        let mut events = core.events.subscribe();
        core.archive_workspace("w").unwrap();
        // Exactly one state-changed refetch hint, published after the commit.
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::StateChanged
        ));
        assert!(events.try_recv().is_err(), "exactly one event per archive");
        assert_eq!(count(&core, "workspaces"), 0);
        assert_eq!(count(&core, "sessions"), 0);
        assert!(!worktree.exists(), "worktree directory must be removed");
        assert!(event_exists(&core, "workspace.archived", "w"));
    }

    #[test]
    fn archive_reclaims_worker_worktrees_alongside_the_task_worktree() {
        let (scratch, core) = fixture();
        let (repo, worktree) = archive_fixture(&core, scratch.path());
        let workers = with_worker_worktrees(&core, &repo, scratch.path(), 2);

        core.archive_workspace("w").unwrap();

        assert_eq!(count(&core, "workspaces"), 0);
        assert!(!worktree.exists(), "the task worktree is reclaimed");
        for worker in &workers {
            assert!(!worker.exists(), "worker worktree {worker:?} is reclaimed");
        }
        // Git must not be left holding registrations for directories we removed.
        let registered = std::process::Command::new("git")
            .args(["worktree", "list"])
            .current_dir(&repo)
            .output()
            .unwrap();
        let listing = String::from_utf8_lossy(&registered.stdout);
        assert!(
            !listing.contains("worker-0") && !listing.contains("worker-1"),
            "no stale worktree registrations remain: {listing}"
        );
    }

    #[test]
    fn archive_tolerates_a_worker_worktree_that_is_already_gone() {
        let (scratch, core) = fixture();
        let (repo, _worktree) = archive_fixture(&core, scratch.path());
        let workers = with_worker_worktrees(&core, &repo, scratch.path(), 1);
        // The directory vanished (manual cleanup, a previous partial archive):
        // its record still exists, and that must not block the archive.
        std::fs::remove_dir_all(&workers[0]).unwrap();

        core.archive_workspace("w").unwrap();
        assert_eq!(count(&core, "workspaces"), 0);
    }

    #[test]
    fn archive_records_what_it_reclaimed() {
        let (scratch, core) = fixture();
        let (repo, _worktree) = archive_fixture(&core, scratch.path());
        with_worker_worktrees(&core, &repo, scratch.path(), 2);

        core.archive_workspace("w").unwrap();

        let body: String = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT body FROM events WHERE kind='workspace.archived' AND entity_id='w'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            body.contains("reclaimed 3 worktree(s)"),
            "two workers plus the task worktree: {body}"
        );
    }

    #[test]
    fn archive_workspace_refuses_active_sessions_and_dirty_worktrees() {
        let (scratch, core) = fixture();
        let (_repo, worktree) = archive_fixture(&core, scratch.path());

        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET status='working',ended_at=NULL WHERE id='s'",
                [],
            )
            .unwrap();
        let error = core.archive_workspace("w").unwrap_err();
        assert!(
            error.to_string().contains("Stop every running session"),
            "{error}"
        );

        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET status='stopped',ended_at='now' WHERE id='s'",
                [],
            )
            .unwrap();
        std::fs::write(worktree.join("shared.txt"), "dirty\n").unwrap();
        let error = core.archive_workspace("w").unwrap_err();
        assert!(error.to_string().contains("uncommitted"), "{error}");
        assert_eq!(
            count(&core, "workspaces"),
            1,
            "refusals must not delete anything"
        );
        assert_eq!(count(&core, "sessions"), 1);
        assert!(worktree.exists());
    }

    #[test]
    fn archive_workspace_rolls_back_when_worktree_removal_fails() {
        let (scratch, core) = fixture();
        let (_repo, worktree) = archive_fixture(&core, scratch.path());
        // Replace the worktree with a clean plain repository at the same
        // path: the pre-checks pass, but `git worktree remove` fails because
        // the path is not a worktree of the project repository.
        std::fs::remove_dir_all(&worktree).unwrap();
        let imposter = repository(scratch.path().join("elsewhere").as_path());
        std::fs::create_dir_all(worktree.parent().unwrap()).unwrap();
        std::fs::rename(&imposter, &worktree).unwrap();

        let mut events = core.events.subscribe();
        let error = core.archive_workspace("w").unwrap_err();
        assert!(matches!(error, BridgeError::Git(_)), "{error}");
        assert!(
            events.try_recv().is_err(),
            "a rolled-back archive must emit nothing"
        );
        assert_eq!(
            count(&core, "workspaces"),
            1,
            "failed archive must roll back"
        );
        assert_eq!(count(&core, "sessions"), 1);
        assert!(!event_exists(&core, "workspace.archived", "w"));
    }

    #[test]
    fn archive_workspace_does_not_remove_the_worktree_when_audit_fails() {
        let (scratch, core) = fixture();
        let (_repo, worktree) = archive_fixture(&core, scratch.path());
        core.db
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER fail_archive_audit BEFORE INSERT ON events
                 WHEN NEW.kind='workspace.archived'
                 BEGIN SELECT RAISE(FAIL, 'injected audit failure'); END;",
            )
            .unwrap();

        let mut events = core.events.subscribe();
        assert!(core.archive_workspace("w").is_err());
        assert!(
            events.try_recv().is_err(),
            "a rolled-back archive must publish nothing"
        );
        assert_eq!(count(&core, "workspaces"), 1);
        assert_eq!(count(&core, "sessions"), 1);
        assert!(
            worktree.exists(),
            "audit failure must happen before worktree removal"
        );
    }
}
