//! A Full access chat takes in verified worker changes by itself
//! (`testing/feat-adopt-verified-workers.md`).

use super::*;
use std::path::{Path, PathBuf};

struct World {
    dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
    /// The project's own folder.
    project: PathBuf,
    /// The chat's worktree of it.
    task: PathBuf,
}

fn git(cwd: &Path, args: &[&str]) {
    let output = std::process::Command::new("git").args(args).current_dir(cwd).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

/// A chat with Full access, between turns, in its own worktree.
fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(dir.path()));
    let project = dir.path().join("project");
    let task = dir.path().join("task");
    std::fs::create_dir(&project).unwrap();
    git(&project, &["init", "-q", "-b", "main"]);
    git(&project, &["config", "user.email", "bridge-test@example.invalid"]);
    git(&project, &["config", "user.name", "Bridge Test"]);
    git(&project, &["config", "commit.gpgsign", "false"]);
    std::fs::write(project.join("base.txt"), "base\n").unwrap();
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "base"]);
    git(&project, &["worktree", "add", "-q", "-b", "task", task.to_str().unwrap()]);
    let world = World { dir, core, project, task };
    world.full_access(true);
    {
        let db = world.core.db.lock().unwrap();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')", params![world.project.to_string_lossy()]).unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Oslo','Task','task',?1,'ready','now')",
            params![world.task.to_string_lossy()],
        )
        .unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth) VALUES('parent','w','codex','Parent','waiting','reported',0)", []).unwrap();
    }
    world
}

impl World {
    fn full_access(&self, on: bool) {
        crate::agent_config::save_permission_policy(
            &self.core.db.lock().unwrap(),
            crate::agent_config::PermissionPolicy { auto_approve_provider_permissions: on, ..Default::default() },
        )
        .unwrap();
    }

    /// A finished worker that wrote `text` to `file` in its own worktree of
    /// `task`, with its checks at `status`.
    fn worker(&self, id: &str, task: &Path, file: &str, text: &str, status: &str) -> PathBuf {
        let worktree = crate::git::create_child_worktree(task, &self.dir.path().join("workers"), id, &format!("task-worker-{id}"), &["**".to_owned()], &[]).unwrap();
        let snapshot = worker_adoption::capture_launch_snapshot(&worktree.path, task, true);
        std::fs::write(worktree.path.join(file), text).unwrap();
        let stamp = crate::completion::measure_repository(&worktree.path).unwrap().stamp;
        let db = self.core.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,depth) VALUES(?1,'w','claude','Worker','stopped','reported','parent',1)",
            params![id],
        )
        .unwrap();
        worker_adoption::record_binding_with_snapshot(&db, id, "parent", "w", &worktree.path.to_string_lossy(), &worktree.branch, &task.to_string_lossy(), true, &snapshot).unwrap();
        db.execute("INSERT OR IGNORE INTO completion_contracts(id,workspace_id,session_id,schema_version,acceptance_criteria,status,created_at,updated_at) VALUES('contract','w','parent',1,'[]','active','now','now')", []).unwrap();
        db.execute("INSERT OR IGNORE INTO eval_plans(id,contract_id,schema_version,risk,plan,created_at) VALUES('plan','contract',1,'low','{}','now')", []).unwrap();
        db.execute(
            "INSERT INTO eval_attempts(id,plan_id,session_id,repository_head,dirty_digest,repository_path,status,worker_session_id,started_at) VALUES(?1,'plan','parent',?2,?3,?4,?5,?1,'now')",
            params![id, stamp.head, stamp.dirty_digest, worktree.path.to_string_lossy(), status],
        )
        .unwrap();
        worktree.path
    }

    fn state(&self, id: &str) -> String {
        worker_adoption::binding(&self.core.db.lock().unwrap(), id).unwrap().unwrap().state
    }

    fn notices(&self) -> Vec<String> {
        let db = self.core.db.lock().unwrap();
        let mut statement = db.prepare("SELECT json_extract(payload,'$.text') FROM session_entries WHERE session_id='parent' AND kind='workspace.worker_adopted' ORDER BY sequence").unwrap();
        let rows = statement.query_map([], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
        rows
    }
}

#[test]
fn verified_changes_reach_the_chats_worktree_with_no_click() {
    let world = world();
    world.worker("one", &world.task, "one.txt", "one\n", "verified");
    world.worker("two", &world.task, "two.txt", "two\n", "verified");
    adopt_verified_workers(&world.core);
    assert_eq!((world.state("one"), world.state("two")), ("adopted".into(), "adopted".into()));
    assert_eq!(std::fs::read_to_string(world.task.join("one.txt")).unwrap(), "one\n");
    assert_eq!(std::fs::read_to_string(world.task.join("two.txt")).unwrap(), "two\n");
    assert!(!world.project.join("one.txt").exists(), "the project's own folder is untouched");
    assert_eq!(world.notices().len(), 2, "the chat says what was merged");
    adopt_verified_workers(&world.core);
    assert_eq!(world.notices().len(), 2, "and says it once");
}

#[test]
fn anything_short_of_the_rule_waits_for_the_person() {
    let world = world();
    for status in ["verifying", "changes_requested", "failed", "waived"] {
        world.worker(status, &world.task, &format!("{status}.txt"), "x\n", status);
    }
    world.worker("in-project", &world.project, "project.txt", "x\n", "verified");
    let touched = world.worker("touched", &world.task, "touched.txt", "x\n", "verified");
    std::fs::write(touched.join("touched.txt"), "changed after its checks\n").unwrap();
    world.worker("asks", &world.task, "asks.txt", "x\n", "verified");

    world.full_access(false);
    adopt_verified_workers(&world.core);
    assert_eq!(world.state("asks"), "pending_adoption", "no Full access");
    world.full_access(true);
    let turn = |id: Option<&str>| world.core.db.lock().unwrap().execute("UPDATE sessions SET active_turn_id=?1 WHERE id='parent'", params![id]).unwrap();
    turn(Some("turn"));
    adopt_verified_workers(&world.core);
    assert_eq!(world.state("asks"), "pending_adoption", "a turn is running");
    turn(None);
    adopt_verified_workers(&world.core);
    assert_eq!(world.state("asks"), "adopted");
    for id in ["verifying", "changes_requested", "failed", "waived", "in-project", "touched"] {
        assert_eq!(world.state(id), "pending_adoption", "{id}");
    }
}

#[test]
fn a_conflict_is_tried_once_and_leaves_both_sides_alone() {
    let world = world();
    let worker = world.worker("one", &world.task, "base.txt", "from the worker\n", "verified");
    std::fs::write(world.task.join("base.txt"), "from the chat\n").unwrap();
    git(&world.task, &["commit", "-qam", "the chat's own edit"]);
    for _ in 0..2 {
        adopt_verified_workers(&world.core);
    }
    assert_eq!(world.state("one"), "pending_adoption");
    assert_eq!(std::fs::read_to_string(world.task.join("base.txt")).unwrap(), "from the chat\n");
    assert_eq!(std::fs::read_to_string(worker.join("base.txt")).unwrap(), "from the worker\n");
    assert!(world.notices().is_empty());
    let left: i64 = world.core.db.lock().unwrap()
        .query_row("SELECT COUNT(*) FROM events WHERE kind='worker.adoption_left_to_person' AND entity_id='one'", [], |row| row.get(0)).unwrap();
    assert_eq!(left, 1);
}
