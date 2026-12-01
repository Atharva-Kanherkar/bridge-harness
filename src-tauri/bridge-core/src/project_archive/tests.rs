use super::*;
use crate::api;
use std::path::{Path, PathBuf};

fn git(cwd: &Path, args: &[&str]) {
    // Through the counted constructor, like every git Bridge starts.
    let output = crate::git::git_command(cwd).args(args).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

struct Fixture {
    _scratch: tempfile::TempDir,
    core: Arc<BridgeCore>,
    repo: PathBuf,
    clean: PathBuf,
    dirty: PathBuf,
}

/// Project `w` at a real repository, with:
/// - `a`: a chat owning a clean worktree (reclaimable),
/// - `b`: a chat owning a worktree with an untracked file (kept), and its
///   worker `b-worker`,
/// - `earlier`: a chat the person archived on their own before,
/// - `brief`: a background run in the project.
///
/// Project `w2` holds `elsewhere`, which nothing here may touch.
fn fixture() -> Fixture {
    let scratch = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(scratch.path()));
    let root = std::fs::canonicalize(scratch.path()).unwrap();
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.email", "t@example.invalid"]);
    git(&repo, &["config", "user.name", "Bridge Test"]);
    git(&repo, &["config", "commit.gpgsign", "false"]);
    std::fs::write(repo.join("base.txt"), "base\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "base"]);
    let other = root.join("other");
    std::fs::create_dir_all(&other).unwrap();

    let worktree = |name: &str| {
        let path = core.worktrees.join("orchestrators").join("task").join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        git(&repo, &["worktree", "add", "-q", "-b", &format!("bridge/task-{name}"), path.to_str().unwrap(), "HEAD"]);
        path
    };
    let clean = worktree("a");
    let dirty = worktree("b");
    std::fs::write(dirty.join("unsaved.txt"), "work in progress\n").unwrap();

    {
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
            params![repo.to_string_lossy()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,title,branch,path,status,created_at)
             VALUES('w','p','Demo','main',?1,'idle','1'),('w2',NULL,'Other',NULL,?2,'idle','2')",
            params![repo.to_string_lossy(), other.to_string_lossy()],
        )
        .unwrap();
        let session = |id: &str, workspace: &str, cwd: &Path, kind: &str, parent: Option<&str>, archived: Option<&str>| {
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth,parent_session_id,archived_at)
                 VALUES(?1,?2,'claude',?1,'idle','estimated',?3,?4,?5,?6,?7)",
                params![id, workspace, kind, cwd.to_string_lossy(), i64::from(parent.is_some()), parent, archived],
            )
            .unwrap();
        };
        session("a", "w", &clean, "orchestrator", None, None);
        session("b", "w", &dirty, "orchestrator", None, None);
        session("b-worker", "w", &dirty, "direct", Some("b"), None);
        session("earlier", "w", &repo, "direct", None, Some("2026-01-01T00:00:00Z"));
        session("brief", "w", &repo, "briefing", None, None);
        session("elsewhere", "w2", &other, "direct", None, None);
        for (owner, path) in [("a", &clean), ("b", &dirty)] {
            crate::worktree_registry::register(
                &db,
                &crate::worktree_registry::NewWorktree {
                    kind: crate::worktree_registry::KIND_ORCHESTRATOR.to_owned(),
                    repo_root: repo.to_string_lossy().to_string(),
                    path: path.to_string_lossy().to_string(),
                    branch: Some(format!("bridge/task-{owner}")),
                    owner_session_id: Some(owner.to_owned()),
                    owner_workspace_id: Some("w".to_owned()),
                    base_commit: None,
                },
            )
            .unwrap();
        }
    }
    Fixture { _scratch: scratch, core, repo, clean, dirty }
}

fn visible(core: &BridgeCore) -> (Vec<String>, Vec<String>) {
    let state = store::state(&core.db.lock().unwrap()).unwrap();
    let mut workspaces: Vec<String> = state.workspaces.into_iter().map(|w| w.id).collect();
    let mut sessions: Vec<String> = state.sessions.into_iter().map(|s| s.id).collect();
    workspaces.sort();
    sessions.sort();
    (workspaces, sessions)
}

fn archived(core: &BridgeCore, id: &str) -> (Option<String>, Option<String>) {
    core.db
        .lock()
        .unwrap()
        .query_row(
            "SELECT archived_at,archived_with_workspace FROM sessions WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap()
}

#[test]
fn archiving_a_project_puts_its_chats_away_and_keeps_their_history() {
    let fixture = fixture();
    let core = &fixture.core;
    let sessions_before: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0)).unwrap();

    let result = archive_project(core, "w").unwrap();

    assert_eq!(result.archived_chats, 2, "a and b; the worker goes with b, earlier was already archived");
    assert_eq!(result.worktrees_kept, 1, "b's worktree holds unsaved work");
    assert!(result.bytes_freed >= 0);
    let (workspaces, sessions) = visible(core);
    assert_eq!(workspaces, vec!["w2"]);
    assert_eq!(sessions, vec!["elsewhere"]);
    // Nothing is deleted: every row is still there, and the project's own folder too.
    let sessions_after: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0)).unwrap();
    assert_eq!(sessions_after, sessions_before);
    assert!(fixture.repo.join("base.txt").exists());
    assert!(!fixture.clean.exists(), "the clean worktree is reclaimed");
    assert!(fixture.dirty.join("unsaved.txt").exists(), "the dirty worktree is kept");
    assert_eq!(archived(core, "a").1.as_deref(), Some("w"));
    assert_eq!(archived(core, "b").1.as_deref(), Some("w"));
    assert_eq!(archived(core, "earlier").1, None, "an earlier archive is not the project's");
    assert_eq!(archived(core, "brief").0, None, "background runs are not chats");
    assert_eq!(archived(core, "elsewhere").0, None);
}

#[test]
fn restoring_a_project_brings_back_only_the_chats_its_archive_put_away() {
    let fixture = fixture();
    let core = &fixture.core;
    archive_project(core, "w").unwrap();

    let listed = list_archived_projects(&core.db.lock().unwrap()).unwrap();
    assert_eq!(listed.projects.len(), 1);
    assert_eq!(listed.projects[0].id, "w");
    assert_eq!(listed.projects[0].title, "Demo");
    assert_eq!(listed.projects[0].chats, 2);
    assert_eq!(listed.projects[0].path.as_deref(), Some(fixture.repo.to_string_lossy().as_ref()));

    let restored = unarchive_project(core, "w").unwrap();

    assert_eq!(restored.restored_chats, 2);
    let (workspaces, sessions) = visible(core);
    assert_eq!(workspaces, vec!["w", "w2"]);
    assert_eq!(sessions, vec!["a", "b", "b-worker", "elsewhere"]);
    assert!(archived(core, "earlier").0.is_some());
    assert_eq!(archived(core, "a"), (None, None));
    assert!(list_archived_projects(&core.db.lock().unwrap()).unwrap().projects.is_empty());
}

#[test]
fn archiving_twice_changes_nothing_and_an_unknown_project_is_an_error() {
    let fixture = fixture();
    let core = &fixture.core;
    archive_project(core, "w").unwrap();
    let first = archived(core, "a");

    assert_eq!(archive_project(core, "w").unwrap(), wire::ArchiveProjectResult::default());
    assert_eq!(archived(core, "a"), first);
    assert!(archive_project(core, "missing").is_err());
    assert!(unarchive_project(core, "missing").is_err());
    let (workspaces, _) = visible(core);
    assert_eq!(workspaces, vec!["w2"]);
}

#[test]
fn a_chat_that_cannot_be_archived_leaves_the_project_in_view_and_a_retry_finishes() {
    let fixture = fixture();
    let core = &fixture.core;
    {
        let _busy = core.claim_session_lifecycle("b", "test launch").unwrap();
        let error = archive_project(core, "w").unwrap_err().to_string();
        assert!(error.contains("already in progress"), "{error}");
        let (workspaces, sessions) = visible(core);
        assert!(workspaces.contains(&"w".to_owned()), "the project is not marked while a chat is left");
        assert!(sessions.contains(&"b".to_owned()));
        assert_eq!(archived(core, "a").1.as_deref(), Some("w"), "what was archived stays archived");
    }

    let retry = archive_project(core, "w").unwrap();

    assert_eq!(retry.archived_chats, 1);
    assert_eq!(unarchive_project(core, "w").unwrap().restored_chats, 2);
}

#[test]
fn no_chat_starts_in_an_archived_project() {
    let fixture = fixture();
    let core = &fixture.core;
    archive_project(core, "w").unwrap();

    let created = api::create_workspace_session(core, "w", false).unwrap_err().to_string();
    let started = api::start_session(core, "w".into(), None, None).unwrap_err().to_string();

    assert!(created.contains("archived"), "{created}");
    assert!(started.contains("archived"), "{started}");
}

#[test]
fn restoring_one_chat_brings_its_project_back_without_its_siblings() {
    let fixture = fixture();
    let core = &fixture.core;
    archive_project(core, "w").unwrap();

    api::unarchive_chat(core, "a").unwrap();

    let (workspaces, sessions) = visible(core);
    assert_eq!(workspaces, vec!["w", "w2"]);
    assert_eq!(sessions, vec!["a", "elsewhere"]);
    assert_eq!(archived(core, "a"), (None, None));
    // The project is back, so restoring it now brings only what is still away.
    assert_eq!(unarchive_project(core, "w").unwrap().restored_chats, 1);
}

#[test]
fn a_folder_held_by_an_archived_project_names_it() {
    let fixture = fixture();
    let core = &fixture.core;
    archive_project(core, "w").unwrap();
    core.create_workspace("Again").unwrap();
    let again: String = core
        .db
        .lock()
        .unwrap()
        .query_row("SELECT id FROM workspaces WHERE title='Again'", [], |row| row.get(0))
        .unwrap();

    let error = core
        .connect_workspace_folder(&again, fixture.repo.to_str().unwrap())
        .unwrap_err()
        .to_string();

    assert!(error.contains("archived project \"Demo\""), "{error}");
    assert!(error.contains("Settings > Archived chats"), "{error}");
}

#[test]
fn an_imported_chat_filed_under_an_archived_project_brings_it_back() {
    let fixture = fixture();
    let core = &fixture.core;
    archive_project(core, "w").unwrap();
    {
        let db = core.db.lock().unwrap();
        // Filing an archived chat does not.
        restore_for_import(&db, "w2").unwrap();
        restore_for_import(&db, "w").unwrap();
    }

    let (workspaces, _) = visible(core);

    assert_eq!(workspaces, vec!["w", "w2"]);
    assert!(archived(core, "a").0.is_some(), "the project's chats stay archived");
}

#[test]
fn import_placement_restores_an_archived_project_only_for_a_visible_chat() {
    let fixture = fixture();
    let core = &fixture.core;
    archive_project(core, "w").unwrap();
    let repo = fixture.repo.to_string_lossy().to_string();
    let rules = crate::import_placement::Rules::new(&fixture.repo.join("no-bridge-data"), &fixture.repo.join("no-home"));
    {
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth,archived_at)
             VALUES('old-import',NULL,'claude','old','stopped','imported','imported',?1,0,'2026-01-01T00:00:00Z')",
            [&repo],
        )
        .unwrap();
    }
    crate::import_placement::place(&core.db, &rules).unwrap();
    assert_eq!(visible(core).0, vec!["w2"], "an archived import leaves the project away");

    core.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth)
             VALUES('new-import',NULL,'claude','new','stopped','imported','imported',?1,0)",
            [&repo],
        )
        .unwrap();
    crate::import_placement::place(&core.db, &rules).unwrap();

    let (workspaces, sessions) = visible(core);
    assert_eq!(workspaces, vec!["w", "w2"]);
    assert!(sessions.contains(&"new-import".to_owned()));
}
