use super::*;
use crate::runtime::BridgeCore;
use std::fs;

pub(crate) fn git(dir: &Path, args: &[&str]) {
    // Through the counted constructor, like every git Bridge starts.
    let out = crate::git::git_command(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@t")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@t")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// A repository with one commit, at `root/<name>`.
pub(crate) fn repo(root: &Path, name: &str) -> PathBuf {
    let path = root.join(name);
    fs::create_dir_all(&path).unwrap();
    git(&path, &["init", "-q", "-b", "main"]);
    // A commit starts `git maintenance run --auto --detach`, which can write
    // into `.git` after the commit returns. Tests here compare snapshots of
    // every file, so nothing may write in the background.
    git(&path, &["config", "maintenance.auto", "false"]);
    git(&path, &["config", "gc.auto", "0"]);
    fs::write(path.join("README.md"), "hello\n").unwrap();
    git(&path, &["add", "-A"]);
    git(&path, &["commit", "-q", "-m", "first"]);
    real_path(&path)
}

/// A worktree of `repo` at `path` on a new branch.
pub(crate) fn worktree(repo: &Path, path: &Path, branch: &str) -> PathBuf {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    git(repo, &["worktree", "add", "-q", "-b", branch, &path.to_string_lossy()]);
    real_path(path)
}

pub(crate) fn candidate(path: &Path) -> Candidate {
    let name = path.file_name().unwrap().to_string_lossy().into_owned();
    Candidate {
        tool: "conductor",
        path: path.to_path_buf(),
        name: name.clone(),
        title: None,
        archived: false,
        source_ref: format!("conductor:{name}"),
        scripts: None,
    }
}

#[test]
fn git_says_what_each_folder_is() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let tokyo = worktree(&main, &dir.path().join("ws/app/tokyo"), "tokyo-branch");
    let detached = dir.path().join("ws/app/oslo");
    git(&main, &["worktree", "add", "-q", "--detach", &detached.to_string_lossy()]);
    let plain = dir.path().join("plain");
    fs::create_dir_all(&plain).unwrap();
    let copied = dir.path().join("copy");
    git(dir.path(), &["clone", "-q", &main.to_string_lossy(), &copied.to_string_lossy()]);

    assert_eq!(probe(&tokyo), Probe::OnBranch { root: main.clone(), branch: "tokyo-branch".into() });
    assert_eq!(probe(&detached), Probe::Detached { root: main.clone() });
    assert_eq!(probe(&main), Probe::MainCheckout);
    assert_eq!(probe(&plain), Probe::NotGit);
    assert_eq!(probe(&dir.path().join("gone")), Probe::Missing);
    assert_eq!(probe(&copied), Probe::MainCheckout, "a clone is its own main checkout");
}

#[test]
fn a_worktree_with_spaces_and_non_ascii_in_its_path_is_found() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "my app");
    let path = worktree(&main, &dir.path().join("work spaces/my app/são paulo"), "são-paulo");

    assert_eq!(probe(&path), Probe::OnBranch { root: main, branch: "são-paulo".into() });
}

#[test]
fn every_candidate_gets_one_outcome_and_nothing_is_adopted_twice() {
    let root = PathBuf::from("/r");
    let at = |path: &str| (candidate(Path::new(path)), Probe::OnBranch { root: root.clone(), branch: "b".into() });
    let mut archived = at("/w/archived");
    archived.0.archived = true;
    let candidates = vec![
        at("/w/a"),
        at("/w/a"),
        archived,
        (candidate(Path::new("/w/gone")), Probe::Missing),
        (candidate(Path::new("/w/plain")), Probe::NotGit),
        (candidate(Path::new("/w/stray")), Probe::Unregistered),
        (candidate(Path::new("/w/detached")), Probe::Detached { root: root.clone() }),
        (candidate(Path::new("/r")), Probe::MainCheckout),
        at("/w/known"),
    ];
    let in_bridge = HashSet::from([PathBuf::from("/w/known")]);

    let outcomes = plan(&candidates, &in_bridge);

    assert_eq!(outcomes, vec![
        Outcome::Adopt { root: root.clone(), branch: "b".into() },
        Outcome::LeftOut(Reason::Duplicate),
        Outcome::LeftOut(Reason::ArchivedInTool),
        Outcome::LeftOut(Reason::Missing),
        Outcome::LeftOut(Reason::NotAWorktree),
        Outcome::LeftOut(Reason::NotAWorktree),
        Outcome::LeftOut(Reason::NeedsBranch),
        Outcome::LeftOut(Reason::MainCheckout),
        Outcome::AlreadyInBridge,
    ]);
}

fn core(scratch: &Path) -> BridgeCore {
    BridgeCore::for_tests(scratch)
}

fn workspace(db: &Connection, path: &Path) -> Option<(String, String, String, String, Option<String>)> {
    db.query_row(
        "SELECT w.id, w.title, w.branch, p.path, w.city FROM workspaces w JOIN projects p ON p.id=w.project_id WHERE w.path=?1",
        params![path.to_string_lossy()],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    )
    .optional()
    .unwrap()
}

#[test]
fn an_adopted_worktree_keeps_its_folder_branch_name_and_changes() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let tokyo = worktree(&main, &dir.path().join("ws/app/tokyo"), "fix-login");
    fs::write(tokyo.join("README.md"), "changed\n").unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    let mut named = candidate(&tokyo);
    named.title = Some("Fix the login".into());
    named.scripts = Some(Scripts { setup: Some("pnpm install".into()), ..Scripts::default() });

    let report = adopt(&core.db, vec![named]).unwrap();

    assert_eq!(report.adopted.len(), 1);
    assert_eq!(report.with_scripts, 1);
    let db = core.db.lock().unwrap();
    let (id, title, branch, project, city) = workspace(&db, &tokyo).unwrap();
    assert_eq!((title.as_str(), branch.as_str(), city.as_deref()), ("Fix the login", "fix-login", Some("tokyo")));
    assert_eq!(PathBuf::from(project), main);
    assert!(is_external(&db, &id).unwrap());
    assert_eq!(fs::read_to_string(tokyo.join("README.md")).unwrap(), "changed\n", "uncommitted work is untouched");
    let scripts: String = db.query_row("SELECT scripts FROM adopted_worktrees WHERE workspace_id=?1", params![id], |row| row.get(0)).unwrap();
    assert!(scripts.contains("pnpm install"));
}

#[test]
fn adopting_again_changes_nothing_and_one_project_holds_every_worktree() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let a = worktree(&main, &dir.path().join("ws/app/a"), "a");
    let b = worktree(&main, &dir.path().join("ws/app/b"), "b");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());

    let first = adopt(&core.db, vec![candidate(&a), candidate(&b)]).unwrap();
    let second = adopt(&core.db, vec![candidate(&a), candidate(&b)]).unwrap();

    assert_eq!((first.adopted.len(), second.adopted.len(), second.already_in_bridge), (2, 0, 2));
    let db = core.db.lock().unwrap();
    let projects: i64 = db.query_row("SELECT COUNT(*) FROM projects WHERE path=?1", params![main.to_string_lossy()], |row| row.get(0)).unwrap();
    assert_eq!(projects, 1);
}

#[test]
fn a_bridge_workspace_at_the_same_folder_is_already_in_bridge_and_stays_bridges() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let a = worktree(&main, &dir.path().join("ws/app/a"), "a");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    core.db.lock().unwrap().execute(
        "INSERT INTO workspaces(id,city,title,branch,path,status,created_at) VALUES('mine','Oslo','Mine','a',?1,'idle','now')",
        params![a.to_string_lossy()],
    ).unwrap();

    let report = adopt(&core.db, vec![candidate(&a)]).unwrap();

    assert_eq!((report.adopted.len(), report.already_in_bridge), (0, 1));
    assert!(!is_external(&core.db.lock().unwrap(), "mine").unwrap());
}

#[test]
fn imported_chats_from_the_folder_move_under_the_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let a = worktree(&main, &dir.path().join("ws/app/a"), "a");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    {
        let db = core.db.lock().unwrap();
        for (id, kind, cwd) in [("imp", "imported", a.to_string_lossy().into_owned()), ("other", "imported", "/elsewhere".into()), ("live", "direct", a.to_string_lossy().into_owned())] {
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd) VALUES(?1,NULL,'claude','x','stopped','reported',?2,?3)",
                params![id, kind, cwd],
            ).unwrap();
        }
    }

    let report = adopt(&core.db, vec![candidate(&a)]).unwrap();

    assert_eq!(report.relinked_chats, 1);
    let db = core.db.lock().unwrap();
    let under: Vec<String> = db
        .prepare("SELECT id FROM sessions WHERE workspace_id=?1")
        .unwrap()
        .query_map(params![report.adopted[0].0], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(under, vec!["imp"], "only imported chats from that folder move");
}

#[test]
fn archiving_an_adopted_workspace_in_bridge_forgets_it_and_leaves_its_folder() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let a = worktree(&main, &dir.path().join("ws/app/a"), "a");
    fs::write(a.join("notes.txt"), "uncommitted\n").unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    let report = adopt(&core.db, vec![candidate(&a)]).unwrap();
    let id = report.adopted[0].0.clone();

    core.archive_workspace(&id).unwrap();

    assert_eq!(fs::read_to_string(a.join("notes.txt")).unwrap(), "uncommitted\n");
    assert_eq!(probe(&a), Probe::OnBranch { root: main, branch: "a".into() }, "still the other tool's worktree");
    let db = core.db.lock().unwrap();
    assert!(workspace(&db, &a).is_none());
    assert!(!is_external(&db, &id).unwrap());
}

#[test]
fn archiving_a_bridge_workspace_still_removes_its_worktree() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let mine = worktree(&main, &dir.path().join("bridge/app/mine"), "mine");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    {
        let db = core.db.lock().unwrap();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','app',?1,'now')", params![main.to_string_lossy()]).unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Oslo','Mine','mine',?1,'idle','now')",
            params![mine.to_string_lossy()],
        ).unwrap();
    }

    core.archive_workspace("w").unwrap();

    assert!(!mine.exists(), "Bridge's own worktree is reclaimed as before");
}

#[test]
fn a_worktree_entry_is_on_a_branch_only_when_git_says_so_and_it_is_not_detached() {
    let entry = |branch: Option<&str>, detached: bool| git::GitWorktreeEntry {
        path: PathBuf::from("/w"),
        head: None,
        branch: branch.map(str::to_owned),
        bare: false,
        detached,
        prunable: false,
    };
    assert_eq!(branch_of(&entry(Some("fix"), false)), Some("fix".into()));
    assert_eq!(branch_of(&entry(Some("fix"), true)), None, "detached wins over a stray branch line");
    assert_eq!(branch_of(&entry(None, false)), None);
    assert_eq!(branch_of(&entry(Some(""), false)), None);
}

#[test]
fn empty_scripts_are_not_kept() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let a = worktree(&main, &dir.path().join("ws/app/a"), "a");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    let mut empty = candidate(&a);
    empty.scripts = Some(Scripts { run_mode: Some("concurrent".into()), ..Scripts::default() });

    let report = adopt(&core.db, vec![empty]).unwrap();

    assert_eq!(report.with_scripts, 0, "a run mode with no scripts is nothing to keep");
    let scripts: Option<String> = core.db.lock().unwrap().query_row("SELECT scripts FROM adopted_worktrees", [], |row| row.get(0)).unwrap();
    assert_eq!(scripts, None);
    assert!(Scripts::default().is_empty());
    assert!(!Scripts { archive: Some("rm -rf build".into()), ..Scripts::default() }.is_empty());
}

#[test]
fn an_adoption_changed_bridge_only_when_a_workspace_came_or_a_chat_moved() {
    let mut report = Report::default();
    assert!(!report.imported_any());
    report.already_in_bridge = 3;
    report.left_out.insert(Reason::Missing, 2);
    assert!(!report.imported_any(), "nothing new");
    report.relinked_chats = 1;
    assert!(report.imported_any());
    report.relinked_chats = 0;
    report.adopted.push(("w".into(), PathBuf::from("/w")));
    assert!(report.imported_any());
}

#[test]
fn left_out_reasons_are_counted_each() {
    let candidates = [candidate(Path::new("/w/a")), candidate(Path::new("/w/b")), candidate(Path::new("/w/c"))];
    let outcomes = [Outcome::LeftOut(Reason::Missing), Outcome::LeftOut(Reason::Missing), Outcome::LeftOut(Reason::NeedsBranch)];
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());

    let report = write(&core.db.lock().unwrap(), &candidates, &outcomes).unwrap();

    assert_eq!(report.left_out, BTreeMap::from([(Reason::Missing, 2), (Reason::NeedsBranch, 1)]));
    assert!(report.adopted.is_empty());
}

#[test]
fn discovers_and_adopts_worktrees_across_every_ade_root_layout_and_skips_tool_owned_dirs() {
    let dir = tempfile::tempdir().unwrap();
    let home = real_path(dir.path());
    let main = repo(&home.join("code"), "shop");

    // Conductor: standard workspace + nested <repo>/.conductor/<ws> + skipped cloud/sync/repos clones.
    let cond_ws = worktree(&main, &home.join("conductor/workspaces/shop/tokyo"), "feat/tokyo");
    fs::write(cond_ws.join("dirty.txt"), "wip conductor\n").unwrap();
    let nested_repo = repo(&home.join("conductor/repos"), "nested");
    let cond_nested = worktree(&nested_repo, &nested_repo.join(".conductor/oslo"), "feat/oslo");
    let cloud_ws = worktree(&main, &home.join("conductor/cloud-workspaces/shop/cloud-1"), "feat/cloud");
    let sync_ws = worktree(&main, &home.join("conductor/remote-workspace-sync/shop/sync-1"), "feat/sync");

    // T3 Code: ~/.t3/worktrees/<repo>/<ws>
    let t3_ws = worktree(&main, &home.join(".t3/worktrees/shop/feat-t3"), "feat/t3");
    // Orca: ~/orca/workspaces/<repo>/<ws>
    let orca_ws = worktree(&main, &home.join("orca/workspaces/shop/feat-orca"), "feat/orca");
    // Superset: ~/.paradev/worktrees/<repo>/<ws> and legacy ~/.superset/worktrees/<repo>/<ws>
    let paradev_ws = worktree(&main, &home.join(".paradev/worktrees/shop/feat-paradev"), "feat/paradev");
    let legacy_superset_ws = worktree(&main, &home.join(".superset/worktrees/shop/feat-legacy"), "feat/legacy");
    // Detached HEAD under T3 Code root: discovered on disk, reported as needing a branch, never adopted.
    let detached_ws = home.join(".t3/worktrees/shop/detached-one");
    fs::create_dir_all(detached_ws.parent().unwrap()).unwrap();
    git(&main, &["worktree", "add", "-q", "--detach", &detached_ws.to_string_lossy()]);

    assert!(is_skipped_tool_path(&home, &cloud_ws));
    assert!(is_skipped_tool_path(&home, &sync_ws));
    assert!(is_skipped_tool_path(&home, &nested_repo));
    assert!(!is_skipped_tool_path(&home, &cond_nested), "nested <repo>/.conductor/<ws> is adoptable");

    let discovered = discover_on_disk(&home, &[]);
    let discovered_paths: HashSet<PathBuf> = discovered.iter().map(|c| real_path(&c.path)).collect();
    for expected in [&cond_ws, &cond_nested, &t3_ws, &orca_ws, &paradev_ws, &legacy_superset_ws] {
        assert!(discovered_paths.contains(expected), "expected {} to be discovered", expected.display());
    }
    assert!(!discovered_paths.contains(&cloud_ws), "cloud-workspaces must be skipped");
    assert!(!discovered_paths.contains(&sync_ws), "remote-workspace-sync must be skipped");
    assert!(!discovered_paths.contains(&nested_repo), "conductor/repos clones must be skipped");

    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    let report = adopt(&core.db, discovered).unwrap();

    assert_eq!(report.adopted.len(), 6);
    assert_eq!(report.left_out.get(&Reason::NeedsBranch), Some(&1), "detached HEAD reported, not adopted");
    assert_eq!(fs::read_to_string(cond_ws.join("dirty.txt")).unwrap(), "wip conductor\n");
    assert_eq!(report.warnings.len(), 4, "one warning per adopted tool on first adoption");
    let db = core.db.lock().unwrap();
    let (_, _, branch, project, _) = workspace(&db, &cond_ws).unwrap();
    assert_eq!(branch, "feat/tokyo");
    assert_eq!(PathBuf::from(project), main);
    let (_, _, nested_branch, nested_project, _) = workspace(&db, &cond_nested).unwrap();
    assert_eq!(nested_branch, "feat/oslo");
    assert_eq!(PathBuf::from(nested_project), nested_repo);
}

#[test]
fn reclaim_and_sweep_never_delete_an_external_worktree_even_with_force_or_zero_caps() {
    use crate::worktree_registry::{self, PushedUnmergedPolicy, WorktreeRetention};
    use std::time::Duration;

    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let namespace = dir.path().join("bridge-worktrees");
    // Place one adopted worktree outside namespace and one even inside namespace
    // to prove ownership=external blocks reclaim independent of path location.
    let outside = worktree(&main, &dir.path().join("conductor/workspaces/app/ext-out"), "ext-out");
    let inside_ns = worktree(&main, &namespace.join("orchestrators/ws/ext-in"), "ext-in");
    fs::write(outside.join("keep.txt"), "untouched outside\n").unwrap();
    fs::write(inside_ns.join("keep.txt"), "untouched inside\n").unwrap();

    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    let report = adopt(&core.db, vec![candidate(&outside), candidate(&inside_ns)]).unwrap();
    assert_eq!(report.adopted.len(), 2);

    // Both rows must be registered as `external` in the `worktrees` inventory.
    let records = {
        let db = core.db.lock().unwrap();
        worktree_registry::records(&db).unwrap()
    };
    let ext_records: Vec<_> = records
        .iter()
        .filter(|r| {
            let p = real_path(Path::new(&r.path));
            p == outside || p == inside_ns
        })
        .collect();
    assert_eq!(ext_records.len(), 2);
    for rec in &ext_records {
        assert_eq!(rec.kind, worktree_registry::KIND_EXTERNAL);
        assert_eq!(rec.state, worktree_registry::STATE_EXTERNAL);
    }

    // Reconcile + aggressive sweep (0 TTL, 0 byte cap, 0 count cap) must remove nothing.
    let aggressive = WorktreeRetention {
        max_total_bytes: 0,
        max_per_repo: 0,
        worker_idle_ttl: Duration::ZERO,
        orchestrator_idle_ttl: Duration::ZERO,
        github_idle_ttl: Duration::ZERO,
        pushed_unmerged: PushedUnmergedPolicy::Delete,
    };
    worktree_registry::reconcile(&core.db, &namespace).unwrap();
    let swept = worktree_registry::sweep(&core.db, &namespace, &aggressive).unwrap();
    assert_eq!(swept.removed, 0);

    // Explicit reclaim — both force=false and force=true — must refuse every external row.
    for rec in &ext_records {
        for force in [false, true] {
            let result = worktree_registry::reclaim(&core.db, &namespace, &rec.id, &aggressive, force).unwrap();
            assert!(!result.reclaimed, "force={force} must never reclaim external worktree {}", rec.path);
            assert_eq!(result.disposition, worktree_registry::STATE_EXTERNAL);
        }
    }

    // Even if a stale DB update tried to mark an adopted row `idle` with a Bridge kind,
    // `is_external_path` still blocks sweep and forced reclaim.
    {
        let db = core.db.lock().unwrap();
        db.execute(
            "UPDATE worktrees SET kind='orchestrator', state='idle' WHERE path=?1",
            params![inside_ns.to_string_lossy()],
        )
        .unwrap();
    }
    let swept_again = worktree_registry::sweep(&core.db, &namespace, &aggressive).unwrap();
    assert_eq!(swept_again.removed, 0);
    let inside_id = ext_records
        .iter()
        .find(|r| real_path(Path::new(&r.path)) == inside_ns)
        .unwrap()
        .id
        .clone();
    let forced = worktree_registry::reclaim(&core.db, &namespace, &inside_id, &aggressive, true).unwrap();
    assert!(!forced.reclaimed);
    assert_eq!(forced.disposition, worktree_registry::STATE_EXTERNAL);

    assert_eq!(fs::read_to_string(outside.join("keep.txt")).unwrap(), "untouched outside\n");
    assert_eq!(fs::read_to_string(inside_ns.join("keep.txt")).unwrap(), "untouched inside\n");
}

#[test]
fn archive_warning_is_emitted_once_per_tool() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let c1 = worktree(&main, &dir.path().join("conductor/workspaces/app/c1"), "c1");
    let c2 = worktree(&main, &dir.path().join("conductor/workspaces/app/c2"), "c2");
    let t1 = worktree(&main, &dir.path().join(".t3/worktrees/app/t1"), "t1");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());

    let first = adopt(&core.db, vec![candidate(&c1)]).unwrap();
    assert_eq!(first.warnings.len(), 1);
    assert!(first.warnings[0].contains("Conductor"));
    assert!(first.warnings[0].contains("deletes the directory"));

    // Second Conductor adoption: no repeat warning.
    let second = adopt(&core.db, vec![candidate(&c2)]).unwrap();
    assert_eq!(second.adopted.len(), 1);
    assert!(second.warnings.is_empty(), "warning is one-time per tool");

    // First T3 Code adoption: emits T3 Code's warning once.
    let mut t3_cand = candidate(&t1);
    t3_cand.tool = "t3code";
    let third = adopt(&core.db, vec![t3_cand]).unwrap();
    assert_eq!(third.warnings.len(), 1);
    assert!(third.warnings[0].contains("T3 Code"));
}

fn write_polyglot_script_fixtures(main: &Path) {
    fs::write(
        main.join("conductor.json"),
        r#"{
            "scripts": {
                "setup": "cp \"$CONDUCTOR_ROOT_PATH/.env\" \"$CONDUCTOR_WORKSPACE_PATH/.env\" && echo \"$CONDUCTOR_WORKSPACE_NAME\"",
                "run": "bun dev --port $CONDUCTOR_PORT",
                "archive": "rm -rf .next"
            },
            "runScriptMode": "nonconcurrent"
        }"#,
    )
    .unwrap();
    fs::create_dir_all(main.join(".conductor")).unwrap();
    fs::write(
        main.join(".conductor/settings.toml"),
        "[scripts]\nsetup = \"ln -sf $CONDUCTOR_ROOT_PATH/.env .env\"\nrun = \"npm run dev -- --port ${CONDUCTOR_PORT}\"\n",
    )
    .unwrap();
    fs::write(
        main.join("t3.json"),
        r#"{"scripts":[
            {"id":"setup","name":"Install","command":"cp $T3CODE_PROJECT_ROOT/.env $T3CODE_WORKTREE_PATH/.env && bun install","runOnWorktreeCreate":true},
            {"id":"dev","name":"Dev","command":"bun dev","runOnWorktreeCreate":false}
        ]}"#,
    )
    .unwrap();
    fs::write(
        main.join("orca.yaml"),
        "scripts:\n  setup: |\n    cp \"$ORCA_ROOT_PATH/.env\" \"$ORCA_WORKTREE_PATH/.env\"\n    bun install\n  run: bun dev\n  archive: rm -rf dist\n",
    )
    .unwrap();
    fs::create_dir_all(main.join(".paradev")).unwrap();
    fs::write(
        main.join(".paradev/config.json"),
        r#"{"setup":["cp $PARADEV_ROOT_PATH/.env .env","bun install"],"run":["bun dev --port $PARADEV_PORT"],"teardown":["rm -rf .turbo"]}"#,
    )
    .unwrap();
    fs::write(
        main.join(".paradev/config.local.json"),
        r#"{"setup":["echo local override in $PARADEV_WORKSPACE_NAME"]}"#,
    )
    .unwrap();
    fs::create_dir_all(main.join(".superset")).unwrap();
    fs::write(
        main.join(".superset/config.json"),
        r#"{"setup":["cp $SUPERSET_ROOT_PATH/.env $SUPERSET_WORKSPACE_PATH/.env"],"teardown":["echo bye"]}"#,
    )
    .unwrap();
}

#[test]
fn script_mapping_covers_every_tool_format_with_variable_diffs_and_conductor_port_warning() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "polyglot");
    write_polyglot_script_fixtures(&main);

    let all = scripts::discover_project_script_files(&main, None);
    let labels: HashSet<&str> = all.iter().map(|s| s.source_label.as_str()).collect();
    for expected in [
        "conductor.json",
        ".conductor/settings.toml",
        "t3.json",
        "orca.yaml",
        ".paradev/config.json",
        ".paradev/config.local.json",
        ".superset/config.json",
    ] {
        assert!(labels.contains(expected), "missing discovered script file {expected}");
    }

    let cond_json = all.iter().find(|s| s.source_label == "conductor.json").unwrap();
    let mapped = scripts::map_scripts(&cond_json.source_label, &cond_json.scripts);
    let setup = mapped.iter().find(|m| m.phase == "setup").unwrap();
    assert!(setup.mapped.contains("BRIDGE_PROJECT_ROOT"));
    assert!(setup.mapped.contains("BRIDGE_WORKSPACE_PATH"));
    assert!(setup.mapped.contains("BRIDGE_WORKSPACE_NAME"));
    assert!(!setup.mapped.contains("CONDUCTOR_ROOT_PATH"));
    assert!(setup.diff.contains("- cp \"$CONDUCTOR_ROOT_PATH/.env\""));
    assert!(setup.diff.contains("+ cp \"$BRIDGE_PROJECT_ROOT/.env\""));

    let run = mapped.iter().find(|m| m.phase == "run").unwrap();
    assert!(run.mapped.contains("$CONDUCTOR_PORT"), "unmapped variable stays verbatim");
    assert_eq!(run.unmapped.len(), 1);
    assert_eq!(run.unmapped[0].name, "CONDUCTOR_PORT");
    assert!(run.warnings[0].contains("no Bridge equivalent"));
    assert!(run.diff.contains("CONDUCTOR_PORT has no Bridge equivalent"));

    // T3 Code's own names (`projectScriptRuntimeEnv` in its shared package).
    let t3_file = all.iter().find(|s| s.source_label == "t3.json").unwrap();
    let t3_setup = scripts::map_scripts(&t3_file.source_label, &t3_file.scripts)
        .into_iter()
        .find(|m| m.phase == "setup")
        .unwrap();
    assert_eq!(t3_setup.mapped, "cp $BRIDGE_PROJECT_ROOT/.env $BRIDGE_WORKSPACE_PATH/.env && bun install");

    let t3_db = scripts::parse_t3_json(
        r#"[{"id":"s","command":"cp $T3CODE_PROJECT_ROOT/.env .env","runOnWorktreeCreate":true},{"id":"r","command":"bun dev","runOnWorktreeCreate":false}]"#,
    )
    .unwrap();
    assert_eq!(t3_db.setup.as_deref(), Some("cp $T3CODE_PROJECT_ROOT/.env .env"));
    assert_eq!(t3_db.run.as_deref(), Some("bun dev"));

    let superset_merged = crate::superset_import::store::project_scripts(&main).unwrap();
    assert_eq!(superset_merged.setup.as_deref(), Some("echo local override in $PARADEV_WORKSPACE_NAME"));
    assert_eq!(superset_merged.run.as_deref(), Some("bun dev --port $PARADEV_PORT"));
    assert_eq!(superset_merged.archive.as_deref(), Some("rm -rf .turbo"));
}

#[test]
fn adopting_conductor_worktree_commits_disabled_script_setup_candidates() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "polyglot");
    write_polyglot_script_fixtures(&main);
    let ws = worktree(&main, &dir.path().join("conductor/workspaces/polyglot/ws1"), "feat/ws1");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());

    let report = adopt(&core.db, vec![candidate(&ws)]).unwrap();
    assert!(report.script_candidates >= 5, "conductor.json (3) + .conductor/settings.toml (2)");

    let db = core.db.lock().unwrap();
    let mut stmt = db
        .prepare("SELECT candidate_kind, title, activation_state, payload FROM import_setup_candidates")
        .unwrap();
    let rows: Vec<(String, String, String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(rows.len(), report.script_candidates);
    for (kind, _, state, payload) in &rows {
        assert_eq!(kind, "script");
        assert_eq!(state, "disabled", "scripts stay inert");
        let parsed: serde_json::Value = serde_json::from_str(payload).unwrap();
        assert_eq!(parsed["inert"], serde_json::json!(true));
        assert!(parsed["config"]["diff"].as_str().is_some_and(|d| d.contains("--- ")));
    }
}

#[test]
fn conformance_suite_green_on_fixture_repos() {
    use crate::external_import::{
        commit_import, ConflictPolicy, DiscoveryRequest, DiscoverySelection,
        ExternalHarnessImporter, ImportPlan, SchemaGate, SetupActivationPolicy,
    };

    let dir = tempfile::tempdir().unwrap();
    let root = repo(dir.path(), "fixture-app");
    fs::write(
        root.join("conductor.json"),
        r#"{"scripts":{"setup":"cp $CONDUCTOR_ROOT_PATH/.env .env","run":"bun dev --port $CONDUCTOR_PORT"}}"#,
    )
    .unwrap();
    fs::write(root.join("orca.yaml"), "scripts:\n  setup: cp $ORCA_ROOT_PATH/.env .env\n  archive: rm -rf tmp\n").unwrap();
    fs::create_dir_all(root.join(".paradev")).unwrap();
    fs::write(root.join(".paradev/config.json"), r#"{"setup":["bun install"],"teardown":["echo done"]}"#).unwrap();

    let importer = WorktreeScriptsImporter;
    let manifest = importer.fixture_manifest();
    assert_eq!(manifest.provider, IMPORTER_PROVIDER);
    assert!(!manifest.formats.is_empty());

    let discovery = importer
        .discover(&DiscoveryRequest {
            provider: IMPORTER_PROVIDER.into(),
            approved_roots: vec![root.to_string_lossy().into_owned()],
            selected_export: None,
            source_version: None,
            schema_version: None,
            format_versions: BTreeMap::new(),
        })
        .unwrap();
    assert_eq!(discovery.artifacts.len(), 3);

    let selection = DiscoverySelection {
        artifact_ids: discovery.artifacts.iter().map(|a| a.artifact_id.clone()).collect(),
    };
    let candidates = importer.preview(&discovery, &selection).unwrap();
    assert_eq!(candidates.len(), 6);

    let gate = SchemaGate {
        format: IMPORTER_SCHEMA_GATE.into(),
        allowed_versions: vec![IMPORTER_SCHEMA_GATE.into()],
    };
    let bad_gate = SchemaGate {
        format: IMPORTER_SCHEMA_GATE.into(),
        allowed_versions: vec!["worktree-scripts-v999".into()],
    };

    let mut normalized = Vec::new();
    for candidate in candidates {
        assert_eq!(candidate.kind, CandidateKind::Script);
        assert!(importer.validate(&candidate, &gate).accepted);
        assert!(!importer.validate(&candidate, &bad_gate).accepted, "unknown schema version fails closed");
        let n1 = importer.normalize(candidate.clone()).unwrap();
        let n2 = importer.normalize(candidate).unwrap();
        assert_eq!(n1.deterministic_bridge_id, n2.deterministic_bridge_id, "deterministic id");
        normalized.push(n1);
    }

    // Rejects wrong provider and unapproved roots.
    let mut wrong_provider = discovery.clone();
    wrong_provider.provider = "codex".into();
    assert!(importer.preview(&wrong_provider, &selection).is_err());
    let mut outside = discovery.clone();
    outside.approved_roots = vec![dir.path().join("other-root").to_string_lossy().into_owned()];
    let refused = importer.preview(&outside, &selection).unwrap();
    assert!(refused.iter().all(|c| c.kind == CandidateKind::Unsupported));

    // Commit through I0 writer: disabled/inert, idempotent on re-import.
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    let plan = ImportPlan {
        selected_candidate_ids: normalized.iter().map(|n| n.candidate.candidate_id.clone()).collect(),
        conflict_policy: ConflictPolicy::Skip,
        setup_activation_policy: SetupActivationPolicy::Disabled,
        memory_scope: None,
        dry_run: false,
        created_at: Utc::now().to_rfc3339(),
    };
    let db = core.db.lock().unwrap();
    let first = commit_import(&db, &normalized, &plan).unwrap();
    assert_eq!(first.imported, 6);
    assert_eq!(first.rollback_state, "committed");
    let second = commit_import(&db, &normalized, &plan).unwrap();
    assert_eq!(second.imported, 0);
    assert_eq!(second.skipped, 6, "re-importing unchanged scripts is a no-op");
}

fn script_titles(db: &Connection) -> Vec<String> {
    let mut statement = db.prepare("SELECT title FROM import_setup_candidates ORDER BY title").unwrap();
    let titles = statement.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
    titles
}

#[test]
fn a_script_the_tool_reads_from_a_project_file_is_offered_once() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    let yaml = "scripts:\n  setup: bun install\n  archive: rm -rf dist\n";
    fs::write(main.join("orca.yaml"), yaml).unwrap();
    fs::create_dir_all(main.join(".paradev")).unwrap();
    fs::write(main.join(".paradev/config.json"), r#"{"setup":["bun install"],"teardown":["echo done"]}"#).unwrap();
    fs::write(main.join(".paradev/config.local.json"), r#"{"setup":["echo mine"]}"#).unwrap();
    let orca = worktree(&main, &dir.path().join("orca/workspaces/app/o1"), "o1");
    let superset = worktree(&main, &dir.path().join(".paradev/worktrees/app/s1"), "s1");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());

    // As the Orca and Superset adapters build their candidates: the scripts
    // they carry are these same project files, read by the adapter.
    let mut from_orca = candidate(&orca);
    from_orca.tool = "orca";
    from_orca.scripts = crate::orca_import::store::yaml_scripts(yaml);
    let mut from_superset = candidate(&superset);
    from_superset.tool = "superset";
    from_superset.scripts = crate::superset_import::store::project_scripts(&main);
    assert!(from_orca.scripts.is_some() && from_superset.scripts.is_some());

    let report = adopt(&core.db, vec![from_orca, from_superset]).unwrap();

    let titles = script_titles(&core.db.lock().unwrap());
    assert_eq!(
        titles,
        vec![
            ".paradev/config.json (archive)",
            ".paradev/config.json (setup)",
            ".paradev/config.local.json (setup)",
            "orca.yaml (archive)",
            "orca.yaml (setup)",
        ],
        "each script once, under the file it is in"
    );
    assert_eq!(report.script_candidates, titles.len());
}

#[test]
fn scripts_the_tool_keeps_in_its_own_store_still_come_over_beside_the_project_files() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    fs::write(main.join("conductor.json"), r#"{"scripts":{"setup":"bun install"}}"#).unwrap();
    let ws = worktree(&main, &dir.path().join("conductor/workspaces/app/c1"), "c1");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    let mut from_store = candidate(&ws);
    from_store.scripts = Some(Scripts { setup: Some("bun install".into()), run: Some("bun dev".into()), ..Scripts::default() });

    adopt(&core.db, vec![from_store]).unwrap();

    assert_eq!(
        script_titles(&core.db.lock().unwrap()),
        vec!["Conductor project scripts (run)", "Conductor project scripts (setup)", "conductor.json (setup)"],
        "the store says more than the file does, so it is kept"
    );
}

#[test]
fn scripts_that_could_not_be_written_do_not_fail_the_adoption_and_come_over_on_the_next_import() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    fs::write(main.join("conductor.json"), r#"{"scripts":{"setup":"bun install","run":"bun dev"}}"#).unwrap();
    let ws = worktree(&main, &dir.path().join("conductor/workspaces/app/c1"), "c1");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    core.db
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER refuse_scripts BEFORE INSERT ON import_setup_candidates
             BEGIN SELECT RAISE(ABORT, 'no room'); END;",
        )
        .unwrap();

    let first = adopt(&core.db, vec![candidate(&ws)]).expect("the workspace is in Bridge, so the adoption did not fail");

    assert_eq!((first.adopted.len(), first.script_candidates), (1, 0));
    assert_eq!(first.warnings, vec![tool_archive_warning("conductor"), SCRIPTS_NOT_WRITTEN.to_owned()]);
    assert!(workspace(&core.db.lock().unwrap(), &ws).is_some());

    core.db.lock().unwrap().execute_batch("DROP TRIGGER refuse_scripts").unwrap();
    let second = adopt(&core.db, vec![candidate(&ws)]).unwrap();

    assert_eq!((second.adopted.len(), second.already_in_bridge, second.script_candidates), (0, 1, 2));
    assert!(second.warnings.is_empty());
    let third = adopt(&core.db, vec![candidate(&ws)]).unwrap();
    assert_eq!(third.script_candidates, 0, "and only once");
    assert_eq!(script_titles(&core.db.lock().unwrap()).len(), 2);
}

#[test]
fn a_bridge_workspace_the_tool_also_lists_brings_no_scripts() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "app");
    fs::write(main.join("conductor.json"), r#"{"scripts":{"setup":"bun install"}}"#).unwrap();
    let ws = worktree(&main, &dir.path().join("ws/app/a"), "a");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    core.db.lock().unwrap().execute(
        "INSERT INTO workspaces(id,city,title,branch,path,status,created_at) VALUES('mine','Oslo','Mine','a',?1,'idle','now')",
        params![ws.to_string_lossy()],
    ).unwrap();

    let report = adopt(&core.db, vec![candidate(&ws)]).unwrap();

    assert_eq!((report.already_in_bridge, report.script_candidates), (1, 0));
}

/// A workspace's row as opening a folder leaves it: title, path, branch,
/// project name and folder, events.
fn opened_row(db: &Connection, id: &str) -> (String, Option<String>, Option<String>, Option<(String, String)>, Vec<(String, String, String)>) {
    let (title, path, branch, project): (String, Option<String>, Option<String>, Option<String>) =
        db.query_row("SELECT title, path, branch, project_id FROM workspaces WHERE id=?1", [id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).unwrap();
    let project = project.map(|project| db.query_row("SELECT name, path FROM projects WHERE id=?1", [project], |row| Ok((row.get(0)?, row.get(1)?))).unwrap());
    let mut statement = db.prepare("SELECT source, kind, body FROM events WHERE entity_id=?1 ORDER BY rowid").unwrap();
    let events = statement.query_map([id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap().map(Result::unwrap).collect();
    (title, path, branch, project, events)
}

#[test]
fn opening_a_repository_makes_what_opening_its_folder_makes_and_never_an_external_worktree() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "web-app");
    let notes = dir.path().join("Notes");
    fs::create_dir_all(&notes).unwrap();
    // Bridge's own flow, on one Bridge.
    let ours = tempfile::tempdir().unwrap();
    let ours = core(ours.path());
    let made = |title: &str, path: &Path| -> String {
        let before: HashSet<String> = ours.state_snapshot().unwrap().workspaces.into_iter().map(|workspace| workspace.id).collect();
        let state = ours.create_workspace(title).unwrap();
        let id = state.workspaces.into_iter().map(|workspace| workspace.id).find(|id| !before.contains(id)).unwrap();
        ours.connect_workspace_folder(&id, &path.to_string_lossy()).unwrap();
        id
    };
    let expected_repo = made("web-app", &main);
    let expected_notes = made("Notes", &notes);
    // The import's, on another.
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());
    let openings = [
        Opening { path: main.clone(), title: "web-app".into() },
        Opening { path: notes.clone(), title: "Notes".into() },
        Opening { path: dir.path().join("gone"), title: "gone".into() },
    ];

    let first = open_folders(&core.db, &openings).unwrap();

    let [Opened::Made { workspace: repo_ws, project: Some(_) }, Opened::Made { workspace: notes_ws, project: None }, Opened::Missing] = first.as_slice() else {
        panic!("{first:?}")
    };
    {
        let (theirs, ours_db) = (core.db.lock().unwrap(), ours.db.lock().unwrap());
        assert_eq!(opened_row(&theirs, repo_ws), opened_row(&ours_db, &expected_repo), "the same row and events as opening the folder");
        assert_eq!(opened_row(&theirs, notes_ws), opened_row(&ours_db, &expected_notes));
        assert!(!is_external(&theirs, repo_ws).unwrap() && !is_external(&theirs, notes_ws).unwrap(), "a main checkout or folder is never another tool's worktree");
        let branch: Option<String> = theirs.query_row("SELECT branch FROM workspaces WHERE id=?1", [repo_ws], |row| row.get(0)).unwrap();
        assert_eq!(branch.as_deref(), Some("main"));
    }

    // Again: the same workspaces, nothing new.
    let second = open_folders(&core.db, &openings).unwrap();
    assert_eq!(second[0].place().map(|(workspace, _)| workspace.to_owned()), Some(repo_ws.clone()));
    assert!(matches!(&second[1], Opened::Existing { workspace, project: None } if workspace == notes_ws));
    // Archived in Bridge: left archived.
    core.db.lock().unwrap().execute("UPDATE workspaces SET archived_at='2026-01-01' WHERE id=?1", [notes_ws]).unwrap();
    let third = open_folders(&core.db, &openings).unwrap();
    assert_eq!(third[1], Opened::Archived { workspace: notes_ws.clone(), project: None });
    let count: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM workspaces", [], |row| row.get(0)).unwrap();
    assert_eq!(count, 2);
}

#[test]
fn worktrees_adopted_after_their_main_checkout_was_opened_join_its_project() {
    let dir = tempfile::tempdir().unwrap();
    let main = repo(dir.path(), "web-app");
    let login = worktree(&main, &dir.path().join("ws/web-app/login"), "login");
    let scratch = tempfile::tempdir().unwrap();
    let core = core(scratch.path());

    let opened = open_folders(&core.db, &[Opening { path: main.clone(), title: "web-app".into() }]).unwrap();
    let report = adopt(&core.db, vec![candidate(&login), candidate(&main)]).unwrap();

    let Some((main_ws, Some(project))) = opened[0].place() else { panic!("{opened:?}") };
    assert_eq!(report.adopted.len(), 1);
    assert_eq!(report.left_out.get(&Reason::MainCheckout), Some(&1), "the main checkout is never adopted");
    let db = core.db.lock().unwrap();
    let projects: Vec<Option<String>> = db.prepare("SELECT project_id FROM workspaces ORDER BY created_at").unwrap().query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
    assert_eq!(projects, vec![Some(project.to_owned()), Some(project.to_owned())], "one project holds both");
    assert!(!is_external(&db, main_ws).unwrap());
    assert!(is_external(&db, &report.adopted[0].0).unwrap());
}
