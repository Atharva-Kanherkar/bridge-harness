//! Superseded proofs never release readiness, and one stored plan opens at most
//! one replacement attempt while respecting the attempt budget.
#![no_main]

use bridge_core::{completion, store};
use libfuzzer_sys::fuzz_target;
use rusqlite::params;
use std::path::Path;

fuzz_target!(|data: &[u8]| {
    if data.len() < 3 { return; }
    let db = store::open(Path::new(":memory:")).unwrap();
    db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','p','/tmp/p','now')", []).unwrap();
    db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','x','w','main','/tmp/w','idle','now')", []).unwrap();
    db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,continuation_fidelity) VALUES('s','w','codex','s','waiting','estimated','orchestrator','native')", []).unwrap();
    let criterion = String::from_utf8_lossy(&data[3..data.len().min(67)]).into_owned();
    let contract = completion::CompletionContract { id: "contract".into(), workspace_id: "w".into(), session_id: "s".into(), schema_version: 1, acceptance_criteria: vec![criterion], markdown_projection: None, markdown_committed: false };
    let plan = completion::plan(completion::PlanInput { contract_id: contract.id.clone(), acceptance_criteria: contract.acceptance_criteria.clone(), changed_paths: vec![], repository_commands: vec![], repository_root: None });
    let stamp = completion::RepositoryStamp { head: "head".into(), dirty_digest: "digest".into() };
    let mut attempt = completion::create_flow(&db, &contract, &plan, "s", "/tmp/w", &stamp, None).unwrap();
    let count = usize::from(data[0] % 4) + 1;
    for _ in 1..count {
        attempt = completion::begin_attempt(&db, &plan, "s", "/tmp/w", &stamp, None).unwrap();
    }
    let marker = i64::from(data[1] % 3);
    db.execute("UPDATE eval_attempts SET status='superseded',adoption_reverify=?2 WHERE id=?1", params![attempt, marker]).unwrap();
    let pending_worker = data[2] & 1 != 0;
    let pending_adoption = data[2] & 2 != 0;
    if pending_worker || pending_adoption {
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,continuation_fidelity) VALUES('child','w','codex','child','idle','estimated','orchestrator','native')", []).unwrap();
        if pending_worker {
            db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,retry_count,updated_at) VALUES('child','s','working','implementation','key','pending',0,'now')", []).unwrap();
        }
        if pending_adoption {
            db.execute("INSERT INTO worker_worktree_adoptions(session_id,parent_session_id,workspace_id,worktree_path,worktree_branch,task_worktree_path,state,created_at,updated_at) VALUES('child','s','w','/child','branch','/tmp/w','pending_adoption','now','now')", []).unwrap();
        }
    }
    assert!(!completion::completion_allows_ready(&db, "s").unwrap());
    let result = completion::reverify_superseded(&db, &attempt, Path::new("/tmp/w"), &stamp);
    if marker == 2 || count >= 3 || pending_worker || pending_adoption {
        assert!(result.is_err());
    } else {
        let summary = result.unwrap();
        assert_eq!(summary.contract_id, contract.id);
        assert_eq!(summary.checks.len(), plan.checks.len());
        assert!(completion::reverify_superseded(&db, &attempt, Path::new("/tmp/w"), &stamp).is_err());
    }
    // A blocked replacement check still reaches the normal deadline, while a
    // blocked legacy attempt and optional checks retain their old behavior.
    let deadline_db = store::open(Path::new(":memory:")).unwrap();
    deadline_db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','p','/tmp/p','now')", []).unwrap();
    deadline_db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','x','w','main','/tmp/w','idle','now')", []).unwrap();
    deadline_db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,continuation_fidelity) VALUES('s','w','codex','s','waiting','estimated','orchestrator','native')", []).unwrap();
    let current = completion::create_flow(&deadline_db, &contract, &plan, "s", "/tmp/w", &stamp, None).unwrap();
    let claimed = data[0] & 1 != 0;
    let expired = data[1] & 1 != 0;
    let required = data[2] & 4 != 0;
    deadline_db.execute("INSERT INTO eval_attempts(id,plan_id,session_id,repository_head,dirty_digest,repository_path,status,adoption_reverify,started_at) SELECT 'old',plan_id,session_id,repository_head,dirty_digest,repository_path,'superseded',?2,'2000-01-01T00:00:00Z' FROM eval_attempts WHERE id=?1", params![current, if claimed {2} else {0}]).unwrap();
    deadline_db.execute("UPDATE eval_attempts SET started_at=?2 WHERE id=?1", params![current, if expired {"2000-01-01T00:00:00Z"} else {"2999-01-01T00:00:00Z"}]).unwrap();
    deadline_db.execute("UPDATE eval_check_runs SET status='blocked',required=?2 WHERE attempt_id=?1", params![current, required]).unwrap();
    let stalled = bridge_core::check_runner::stalled_attempts(&deadline_db).unwrap();
    assert_eq!(stalled.iter().any(|(id, _, _)| id == &current), claimed && expired && required);
});
