use std::io::Write as _;
use std::path::Path;
use std::process::Command;

use bridge_protocol::messages::{
    AutoDeliverable, AutoEvidenceRequest, AutoGoalKind, AutoGoalSpec, AutoResourceRequest,
    DeliverableKind, EvidenceKind,
};
use ring::digest::{Context as Sha256Context, SHA256};

use super::*;
use crate::auto::toolchain::{PackageManager, ToolchainEntry, ToolchainLedger};
use crate::completion::{self, CheckStatus, CompletionVerdict, EvalKind};
use crate::factory::egress::EgressPolicy;
use crate::factory::git_tokens::{RepoSlug, TaskBranch};
use crate::factory::sandbox::{
    LocalWorktreeSandboxProvider, Redactor, SandboxProvider, ScopedSecretGrant, TaskSpec, REDACTED,
};

fn git_sh(dir: &Path, script: &str) {
    let out = Command::new("sh")
        .args(["-lc", script])
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .unwrap();
    assert!(out.status.success(), "{script}: {}", String::from_utf8_lossy(&out.stderr));
}

fn prepare_local_sandbox(root: &Path) -> (LocalWorktreeSandboxProvider, SandboxHandle, PathBuf) {
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_sh(&repo, "git init -q -b main && echo hello > README.md && git add . && git commit -qm init");
    let provider = LocalWorktreeSandboxProvider::new(root.join("worktrees"));
    let task = TaskSpec {
        owner_id: "local:test".into(),
        org_id: None,
        run_id: "run-ev-1".into(),
        task_id: "task-ev-1".into(),
        repo: RepoSlug::parse("acme/demo").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("bridge/auto-ev-1").unwrap(),
        snapshot: None,
        local_repo: Some(repo),
        resources: None,
    };
    let handle = provider
        .prepare(&task, &EgressPolicy::guardrail(), &ScopedSecretGrant::default())
        .unwrap();
    // Locate the prepared worktree by asking git via exec.
    let pwd = provider
        .exec(
            &handle,
            &crate::factory::sandbox::ExecSpec {
                argv: vec!["pwd".into()],
                timeout: std::time::Duration::from_secs(10),
                ..Default::default()
            },
        )
        .unwrap();
    let wt = PathBuf::from(pwd.stdout.trim());
    (provider, handle, wt)
}

fn sample_ledger() -> ToolchainLedger {
    ToolchainLedger::from_entries(vec![ToolchainEntry {
        manager: PackageManager::Pip,
        name: "scikit-learn".into(),
        version: "1.5.1".into(),
        source: None,
        sha256: None,
        flags: Vec::new(),
    }])
}

fn sample_goal_spec() -> AutoGoalSpec {
    AutoGoalSpec {
        goal_kind: AutoGoalKind::MlModel,
        deliverables: vec![
            AutoDeliverable {
                id: "branch".into(),
                kind: DeliverableKind::Branch,
                path: None,
                in_git: true,
            },
            AutoDeliverable {
                id: "weights".into(),
                kind: DeliverableKind::ModelWeights,
                path: Some("artifacts/model.bin".into()),
                in_git: false,
            },
        ],
        evidence: vec![
            AutoEvidenceRequest {
                id: "metrics".into(),
                criterion: "Held-out accuracy table".into(),
                kinds: vec![EvidenceKind::Metrics],
                hint: None,
            },
            AutoEvidenceRequest {
                id: "ui-shot".into(),
                criterion: "Dashboard screenshot".into(),
                kinds: vec![EvidenceKind::Screenshot],
                hint: None,
            },
            AutoEvidenceRequest {
                id: "unaddressed".into(),
                criterion: "Reproduce script".into(),
                kinds: vec![EvidenceKind::ReproduceScript],
                hint: None,
            },
        ],
        resources: AutoResourceRequest::default(),
    }
}

fn write_large_weights(path: &Path, mib: u8) -> String {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    let mut hasher = Sha256Context::new(&SHA256);
    let mut f = std::fs::File::create(path).unwrap();
    let block = vec![0u8; 1024 * 1024];
    for i in 0..mib {
        let mut chunk = block.clone();
        chunk[0] = i;
        hasher.update(&chunk);
        f.write_all(&chunk).unwrap();
    }
    hasher.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn assert_non_gating_completion_db(db_path: &Path) {
    let db = crate::store::open(db_path).unwrap();
    for sql in [
        "INSERT INTO projects(id,name,path,created_at) VALUES('p1','P','/tmp/p','2026-12-07T00:00:00Z')",
        "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w1','p1','x','W','main','/tmp/w','idle','2026-12-07T00:00:00Z')",
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,continuation_fidelity) VALUES('s1','w1','claude','Auto','idle','estimated','direct','native')",
        "INSERT INTO completion_contracts(id,workspace_id,session_id,schema_version,acceptance_criteria,markdown_committed,status,created_at,updated_at) VALUES('c1','w1','s1',1,'[]',0,'active','2026-12-07T00:00:00Z','2026-12-07T00:00:00Z')",
        "INSERT INTO eval_plans(id,contract_id,schema_version,risk,plan,created_at) VALUES('pl1','c1',1,'low','{}','2026-12-07T00:00:00Z')",
        "INSERT INTO eval_attempts(id,plan_id,session_id,repository_head,dirty_digest,repository_path,status,started_at) VALUES('a1','pl1','s1','head','dirty','/tmp/w','verifying','2026-12-07T00:00:00Z')",
    ] {
        db.execute(sql, []).unwrap();
    }
    assert!(!completion::completion_allows_ready(&db, "s1").unwrap());
    let status: String = db
        .query_row("SELECT status FROM eval_attempts WHERE id = 'a1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(status, "verifying");
    assert_ne!(status, serde_json::to_value(CompletionVerdict::Verified).unwrap().as_str().unwrap());
}

fn collect_for_test(
    provider: &dyn SandboxProvider,
    handle: &SandboxHandle,
    data_dir: &Path,
    run_id: &str,
    harness_id: &str,
    redactor: &Redactor,
) -> Result<EvidenceCollectionResult, SandboxError> {
    let ledger = sample_ledger();
    let spec = sample_goal_spec();
    collect_evidence(
        provider,
        handle,
        &CollectEvidenceParams {
            data_dir,
            run_id,
            harness_id,
            base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            goal_spec: &spec,
            ledger: &ledger,
            redactor,
            export_max_bytes: DEFAULT_EXPORT_MAX_BYTES,
            run_budget_bytes: 0,
        },
    )
}

fn assert_manifest_and_check_runs(res: &EvidenceCollectionResult, secret: &str, expected_weights_sha: &str) {
    assert_eq!(res.manifest.reported_by, "agent");
    assert!(res.manifest_path.exists());
    let manifest_disk = std::fs::read_to_string(&res.manifest_path).unwrap();
    assert!(!manifest_disk.contains(secret));
    assert_eq!(res.manifest_sha256, sha256_hex(manifest_disk.as_bytes()));

    let metrics_item = res.manifest.items.iter().find(|i| i.request_id == "metrics").unwrap();
    assert_eq!(metrics_item.status, HostEvidenceStatus::Passed);
    assert!(metrics_item.summary.as_deref().unwrap().contains(REDACTED));
    let stored_metrics = std::fs::read(res.bundle_dir.join(&metrics_item.files[0].stored_path)).unwrap();
    let stored_text = String::from_utf8(stored_metrics.clone()).unwrap();
    assert!(!stored_text.contains(secret) && stored_text.contains(REDACTED));
    assert_eq!(metrics_item.files[0].sha256, sha256_hex(&stored_metrics));

    let shot_item = res.manifest.items.iter().find(|i| i.request_id == "ui-shot").unwrap();
    assert_eq!(shot_item.status, HostEvidenceStatus::Failed);
    let missing_req = res.manifest.items.iter().find(|i| i.request_id == "unaddressed").unwrap();
    assert_eq!(missing_req.status, HostEvidenceStatus::NotProvided);

    let ledger_item = res.manifest.items.iter().find(|i| i.kind == EvidenceKind::ToolchainLedger).unwrap();
    assert_eq!(ledger_item.status, HostEvidenceStatus::Passed);
    let ledger_disk = std::fs::read(res.bundle_dir.join(TOOLCHAIN_LEDGER_NAME)).unwrap();
    assert_eq!(ledger_item.files[0].sha256, sha256_hex(&ledger_disk));

    let weights = res.manifest.deliverables.iter().find(|d| d.id == "weights").unwrap();
    assert!(!weights.in_git);
    assert_eq!(weights.bytes, Some(51 * 1024 * 1024));
    assert_eq!(weights.sha256.as_deref(), Some(expected_weights_sha));
    assert!(res.bundle_dir.join(weights.stored_path.as_deref().unwrap()).exists());

    let find_cr = |id: &str| res.check_runs.iter().find(|c| c.check_id == id).expect(id);
    assert!(res.check_runs.iter().all(|c| !c.required && c.executor == "agent:claude"));
    assert_eq!(find_cr("auto:metrics").kind, EvalKind::Deterministic);
    assert_eq!(find_cr("auto:metrics").status, CheckStatus::Passed);
    assert_eq!(find_cr("auto:ui-shot").kind, EvalKind::UserTesting);
    assert_eq!(find_cr("auto:ui-shot").status, CheckStatus::Failed);
    assert_eq!(find_cr("auto:extra-skip").kind, EvalKind::Scrutiny);
    assert_eq!(find_cr("auto:extra-skip").status, CheckStatus::Skipped);
    assert_eq!(find_cr("auto:unaddressed").status, CheckStatus::Skipped);
}

#[test]
fn collects_valid_manifest_scrubs_secrets_exports_large_file_and_maps_check_runs() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let (provider, handle, wt) = prepare_local_sandbox(dir.path());
    let secret = "top-secret-api-key-0123456789";

    std::fs::create_dir_all(wt.join("results")).unwrap();
    std::fs::write(wt.join("results/metrics.json"), format!("{{\"acc\":0.94,\"token\":\"{secret}\"}}")).unwrap();
    std::fs::write(wt.join("results/shot.png"), [0x89u8, 0x50, 0x4E, 0x47, 0x00, 0x01]).unwrap();
    let expected_weights_sha = write_large_weights(&wt.join("artifacts/model.bin"), 51);

    std::fs::create_dir_all(wt.join(".bridge/evidence")).unwrap();
    let manifest_json = serde_json::json!({
        "items": [
            {
                "request_id": "metrics",
                "kind": "metrics",
                "paths": ["results/metrics.json"],
                "summary": format!("Accuracy 0.94 using {secret}"),
                "status": "passed",
                "command": "python3 eval.py"
            },
            {
                "request_id": "ui-shot",
                "kind": "screenshot",
                "paths": ["results/shot.png"],
                "summary": "Captured failure state",
                "status": "failed"
            },
            {
                "request_id": "extra-skip",
                "kind": "command_log",
                "paths": [],
                "summary": "Skipped optional benchmark",
                "status": "not_run"
            }
        ],
        "notes": format!("Run complete (key {secret})")
    });
    std::fs::write(wt.join(AGENT_MANIFEST_PATH), manifest_json.to_string()).unwrap();

    let redactor = Redactor::new([secret.to_string()]);
    let res = collect_for_test(&provider, &handle, &data_dir, "run-ev-1", "claude", &redactor).unwrap();
    assert_eq!(res.manifest.ledger_digest, sample_ledger().digest);
    assert_manifest_and_check_runs(&res, secret, &expected_weights_sha);
    assert_non_gating_completion_db(&dir.path().join("bridge.db"));
    provider.teardown(&handle).unwrap();
}

#[test]
fn missing_manifest_invalid_json_missing_file_and_path_escapes_become_not_provided() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let (provider, handle, wt) = prepare_local_sandbox(dir.path());
    let spec = sample_goal_spec();
    let redactor = Redactor::default();

    // 1. Missing manifest -> all requests not_provided, run does not fail.
    let res_missing = collect_for_test(&provider, &handle, &data_dir, "run-missing", "codex", &redactor).unwrap();
    for req in &spec.evidence {
        let item = res_missing.manifest.items.iter().find(|i| i.request_id == req.id).unwrap();
        assert_eq!(item.status, HostEvidenceStatus::NotProvided);
    }

    // 2. Invalid JSON manifest -> all requests not_provided + note recorded.
    std::fs::create_dir_all(wt.join(".bridge/evidence")).unwrap();
    std::fs::write(wt.join(AGENT_MANIFEST_PATH), "{ not valid json").unwrap();
    let res_bad = collect_for_test(&provider, &handle, &data_dir, "run-bad-json", "codex", &redactor).unwrap();
    assert!(res_bad.manifest.notes.iter().any(|n| n.contains("Invalid agent evidence manifest JSON")));
    for req in &spec.evidence {
        let item = res_bad.manifest.items.iter().find(|i| i.request_id == req.id).unwrap();
        assert_eq!(item.status, HostEvidenceStatus::NotProvided);
    }

    // 3. Path escapes & missing files refused without reading outside workspace or writing outside bundle_dir.
    std::fs::write(dir.path().join("outside-secret.txt"), "DO_NOT_READ").unwrap();
    let escape_manifest = serde_json::json!({
        "items": [
            {
                "request_id": "metrics",
                "kind": "metrics",
                "paths": ["../outside-secret.txt", "/etc/passwd", "a\\b", "a\0b"],
                "summary": "Attempted escape",
                "status": "passed"
            },
            {
                "request_id": "ui-shot",
                "kind": "screenshot",
                "paths": ["does/not/exist.png"],
                "summary": "Missing file",
                "status": "passed"
            }
        ]
    });
    std::fs::write(wt.join(AGENT_MANIFEST_PATH), escape_manifest.to_string()).unwrap();
    let res_escape = collect_for_test(&provider, &handle, &data_dir, "run-escape", "opencode", &redactor).unwrap();
    let esc_item = res_escape.manifest.items.iter().find(|i| i.request_id == "metrics").unwrap();
    assert_eq!(esc_item.status, HostEvidenceStatus::NotProvided);
    assert!(esc_item.files.is_empty());
    assert!(esc_item.note.as_deref().unwrap().contains("Refused unsafe path"));
    assert!(!data_dir.join(AUTO_ARTIFACTS_DIR).join("outside-secret.txt").exists());

    let miss_item = res_escape.manifest.items.iter().find(|i| i.request_id == "ui-shot").unwrap();
    assert_eq!(miss_item.status, HostEvidenceStatus::NotProvided);
    assert!(miss_item.files.is_empty());

    let bad_run_id = collect_for_test(&provider, &handle, &data_dir, "../escape", "claude", &redactor).unwrap_err();
    assert_eq!(bad_run_id.code(), "invalid_run_id");
    provider.teardown(&handle).unwrap();
}

#[test]
fn enforces_per_run_artifact_budget_and_prunes_run_directories_safely() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let (provider, handle, wt) = prepare_local_sandbox(dir.path());

    std::fs::create_dir_all(wt.join("results")).unwrap();
    std::fs::create_dir_all(wt.join("artifacts")).unwrap();
    std::fs::create_dir_all(wt.join(".bridge/evidence")).unwrap();
    std::fs::write(wt.join("results/small.json"), br#"{"ok":true}"#).unwrap();
    std::fs::write(wt.join("results/big.png"), vec![b'P'; 4096]).unwrap();
    std::fs::write(wt.join("artifacts/model.pt"), vec![b'W'; 4096]).unwrap();
    let manifest = serde_json::json!({
        "items": [
            {
                "request_id": "metrics",
                "kind": "metrics",
                "paths": ["results/small.json"],
                "summary": "Small metrics",
                "status": "passed"
            },
            {
                "request_id": "ui-shot",
                "kind": "screenshot",
                "paths": ["results/big.png"],
                "summary": "Big screenshot exceeding budget",
                "status": "passed"
            }
        ]
    });
    std::fs::write(wt.join(AGENT_MANIFEST_PATH), manifest.to_string()).unwrap();

    let ledger = sample_ledger();
    let ledger_len = serde_json::to_vec_pretty(&ledger).unwrap().len() as u64;
    let tight_budget = ledger_len + 200;
    let spec = sample_goal_spec();
    let redactor = Redactor::default();
    let res = collect_evidence(
        &provider,
        &handle,
        &CollectEvidenceParams {
            data_dir: &data_dir,
            run_id: "run-budget",
            harness_id: "claude",
            base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            goal_spec: &spec,
            ledger: &ledger,
            redactor: &redactor,
            export_max_bytes: DEFAULT_EXPORT_MAX_BYTES,
            run_budget_bytes: tight_budget,
        },
    )
    .unwrap();

    let metrics = res.manifest.items.iter().find(|i| i.request_id == "metrics").unwrap();
    assert_eq!(metrics.status, HostEvidenceStatus::Passed);
    assert_eq!(metrics.files.len(), 1);

    let shot = res.manifest.items.iter().find(|i| i.request_id == "ui-shot").unwrap();
    assert_eq!(shot.status, HostEvidenceStatus::NotProvided);
    assert!(shot.files.is_empty());
    assert!(shot.note.as_deref().unwrap_or("").to_ascii_lowercase().contains("budget"));
    assert!(!res.bundle_dir.join("files/results/big.png").exists());
    assert!(!res.bundle_dir.join("files/artifacts/model.pt").exists());

    // Prune ignores traversal IDs and deletes valid run directories.
    let sentinel = data_dir.join("keep-me.txt");
    std::fs::write(&sentinel, "safe").unwrap();
    let removed = prune_run_artifacts(&data_dir, &["../keep-me.txt".to_string(), "run-budget".to_string()]);
    assert_eq!(removed, 1);
    assert!(sentinel.exists());
    assert!(!res.bundle_dir.exists());

    provider.teardown(&handle).unwrap();
}
