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

#[test]
fn collects_valid_manifest_scrubs_secrets_exports_large_file_and_maps_check_runs() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let (provider, handle, wt) = prepare_local_sandbox(dir.path());
    let secret = "top-secret-api-key-0123456789";

    // Write evidence files including one containing a secret.
    std::fs::create_dir_all(wt.join("results")).unwrap();
    std::fs::write(wt.join("results/metrics.json"), format!("{{\"acc\":0.94,\"token\":\"{secret}\"}}")).unwrap();
    std::fs::write(wt.join("results/shot.png"), [0x89u8, 0x50, 0x4E, 0x47, 0x00, 0x01]).unwrap();

    // Write a >50 MiB non-git deliverable binary (51 MiB) to exercise streaming export_file.
    std::fs::create_dir_all(wt.join("artifacts")).unwrap();
    let mut hasher = Sha256Context::new(&SHA256);
    {
        let mut f = std::fs::File::create(wt.join("artifacts/model.bin")).unwrap();
        let block = vec![0u8; 1024 * 1024];
        for i in 0..51u8 {
            let mut chunk = block.clone();
            chunk[0] = i;
            hasher.update(&chunk);
            f.write_all(&chunk).unwrap();
        }
    }
    let expected_weights_sha: String = hasher.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect();

    // Write agent manifest with passed + failed + not_run items.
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
    let ledger = sample_ledger();
    let spec = sample_goal_spec();
    let res = collect_evidence(
        &provider,
        &handle,
        &CollectEvidenceParams {
            data_dir: &data_dir,
            run_id: "run-ev-1",
            harness_id: "claude",
            base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            goal_spec: &spec,
            ledger: &ledger,
            redactor: &redactor,
            export_max_bytes: DEFAULT_EXPORT_MAX_BYTES,
        },
    )
    .unwrap();

    assert_eq!(res.manifest.reported_by, "agent");
    assert_eq!(res.manifest.ledger_digest, ledger.digest);
    assert!(res.manifest_path.exists());
    let manifest_disk = std::fs::read_to_string(&res.manifest_path).unwrap();
    assert!(!manifest_disk.contains(secret));
    assert_eq!(res.manifest_sha256, sha256_hex(manifest_disk.as_bytes()));

    // Metrics file scrubbed on disk and SHA-256 matches scrubbed bytes.
    let metrics_item = res.manifest.items.iter().find(|i| i.request_id == "metrics").unwrap();
    assert_eq!(metrics_item.status, HostEvidenceStatus::Passed);
    assert!(metrics_item.summary.as_deref().unwrap().contains(REDACTED));
    let stored_metrics = std::fs::read(res.bundle_dir.join(&metrics_item.files[0].stored_path)).unwrap();
    let stored_text = String::from_utf8(stored_metrics.clone()).unwrap();
    assert!(!stored_text.contains(secret));
    assert!(stored_text.contains(REDACTED));
    assert_eq!(metrics_item.files[0].sha256, sha256_hex(&stored_metrics));

    // Agent-reported `failed` passes through unchanged without failing collection.
    let shot_item = res.manifest.items.iter().find(|i| i.request_id == "ui-shot").unwrap();
    assert_eq!(shot_item.status, HostEvidenceStatus::Failed);

    // Unaddressed planned request becomes `not_provided`.
    let missing_req = res.manifest.items.iter().find(|i| i.request_id == "unaddressed").unwrap();
    assert_eq!(missing_req.status, HostEvidenceStatus::NotProvided);

    // Host toolchain ledger item added with host SHA-256.
    let ledger_item = res.manifest.items.iter().find(|i| i.kind == EvidenceKind::ToolchainLedger).unwrap();
    assert_eq!(ledger_item.status, HostEvidenceStatus::Passed);
    assert_eq!(ledger_item.files.len(), 1);
    let ledger_disk = std::fs::read(res.bundle_dir.join(TOOLCHAIN_LEDGER_NAME)).unwrap();
    assert_eq!(ledger_item.files[0].sha256, sha256_hex(&ledger_disk));

    // Non-git >50 MiB deliverable streamed via export_file and hashed on host.
    let weights = res.manifest.deliverables.iter().find(|d| d.id == "weights").unwrap();
    assert!(!weights.in_git);
    assert_eq!(weights.bytes, Some(51 * 1024 * 1024));
    assert_eq!(weights.sha256.as_deref(), Some(expected_weights_sha.as_str()));
    assert!(res.bundle_dir.join(weights.stored_path.as_deref().unwrap()).exists());

    // CheckRun mapping: required == false, executor == agent:claude, kind & status rules.
    let find_cr = |id: &str| res.check_runs.iter().find(|c| c.check_id == id).expect(id);
    assert!(res.check_runs.iter().all(|c| !c.required && c.executor == "agent:claude"));
    assert_eq!(find_cr("auto:metrics").kind, EvalKind::Deterministic);
    assert_eq!(find_cr("auto:metrics").status, CheckStatus::Passed);
    assert_eq!(find_cr("auto:ui-shot").kind, EvalKind::UserTesting);
    assert_eq!(find_cr("auto:ui-shot").status, CheckStatus::Failed);
    assert_eq!(find_cr("auto:extra-skip").kind, EvalKind::Scrutiny);
    assert_eq!(find_cr("auto:extra-skip").status, CheckStatus::Skipped);
    assert_eq!(find_cr("auto:unaddressed").status, CheckStatus::Skipped);

    // Assert completion_allows_ready stays false when a session records non-gating agent checks.
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    db.execute(
        "INSERT INTO projects(id,name,path,created_at) VALUES('p1','P','/tmp/p','2026-12-07T00:00:00Z')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at)
         VALUES('w1','p1','x','W','main','/tmp/w','idle','2026-12-07T00:00:00Z')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,continuation_fidelity)
         VALUES('s1','w1','claude','Auto','idle','estimated','direct','native')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO completion_contracts(id,workspace_id,session_id,schema_version,acceptance_criteria,markdown_committed,status,created_at,updated_at)
         VALUES('c1','w1','s1',1,'[]',0,'active','2026-12-07T00:00:00Z','2026-12-07T00:00:00Z')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO eval_plans(id,contract_id,schema_version,risk,plan,created_at)
         VALUES('pl1','c1',1,'low','{}','2026-12-07T00:00:00Z')",
        [],
    )
    .unwrap();
    db.execute(
        "INSERT INTO eval_attempts(id,plan_id,session_id,repository_head,dirty_digest,repository_path,status,started_at)
         VALUES('a1','pl1','s1','head','dirty','/tmp/w','verifying','2026-12-07T00:00:00Z')",
        [],
    )
    .unwrap();
    assert!(!completion::completion_allows_ready(&db, "s1").unwrap());
    let status: String = db
        .query_row("SELECT status FROM eval_attempts WHERE id = 'a1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(status, "verifying");
    assert_ne!(status, serde_json::to_value(CompletionVerdict::Verified).unwrap().as_str().unwrap());

    provider.teardown(&handle).unwrap();
}

#[test]
fn missing_manifest_invalid_json_missing_file_and_path_escapes_become_not_provided() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let (provider, handle, wt) = prepare_local_sandbox(dir.path());
    let ledger = sample_ledger();
    let spec = sample_goal_spec();
    let redactor = Redactor::default();

    // 1. Missing manifest -> all requests not_provided, run does not fail.
    let res_missing = collect_evidence(
        &provider,
        &handle,
        &CollectEvidenceParams {
            data_dir: &data_dir,
            run_id: "run-missing",
            harness_id: "codex",
            base: "a",
            head: "b",
            goal_spec: &spec,
            ledger: &ledger,
            redactor: &redactor,
            export_max_bytes: DEFAULT_EXPORT_MAX_BYTES,
        },
    )
    .unwrap();
    for req in &spec.evidence {
        let item = res_missing.manifest.items.iter().find(|i| i.request_id == req.id).unwrap();
        assert_eq!(item.status, HostEvidenceStatus::NotProvided);
    }

    // 2. Invalid JSON manifest -> all requests not_provided + note recorded.
    std::fs::create_dir_all(wt.join(".bridge/evidence")).unwrap();
    std::fs::write(wt.join(AGENT_MANIFEST_PATH), "{ not valid json").unwrap();
    let res_bad_json = collect_evidence(
        &provider,
        &handle,
        &CollectEvidenceParams {
            data_dir: &data_dir,
            run_id: "run-bad-json",
            harness_id: "codex",
            base: "a",
            head: "b",
            goal_spec: &spec,
            ledger: &ledger,
            redactor: &redactor,
            export_max_bytes: DEFAULT_EXPORT_MAX_BYTES,
        },
    )
    .unwrap();
    assert!(res_bad_json.manifest.notes.iter().any(|n| n.contains("Invalid agent evidence manifest JSON")));
    for req in &spec.evidence {
        let item = res_bad_json.manifest.items.iter().find(|i| i.request_id == req.id).unwrap();
        assert_eq!(item.status, HostEvidenceStatus::NotProvided);
    }

    // 3. Path escapes & missing files refused without reading outside workspace or writing outside bundle_dir.
    let outside_secret = dir.path().join("outside-secret.txt");
    std::fs::write(&outside_secret, "DO_NOT_READ").unwrap();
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
    let res_escape = collect_evidence(
        &provider,
        &handle,
        &CollectEvidenceParams {
            data_dir: &data_dir,
            run_id: "run-escape",
            harness_id: "opencode",
            base: "a",
            head: "b",
            goal_spec: &spec,
            ledger: &ledger,
            redactor: &redactor,
            export_max_bytes: DEFAULT_EXPORT_MAX_BYTES,
        },
    )
    .unwrap();
    let esc_item = res_escape.manifest.items.iter().find(|i| i.request_id == "metrics").unwrap();
    assert_eq!(esc_item.status, HostEvidenceStatus::NotProvided);
    assert!(esc_item.files.is_empty());
    assert!(esc_item.note.as_deref().unwrap().contains("Refused unsafe path"));
    assert!(!data_dir.join(AUTO_ARTIFACTS_DIR).join("outside-secret.txt").exists());

    let miss_item = res_escape.manifest.items.iter().find(|i| i.request_id == "ui-shot").unwrap();
    assert_eq!(miss_item.status, HostEvidenceStatus::NotProvided);
    assert!(miss_item.files.is_empty());

    // Unsafe run_id itself is rejected.
    let bad_run_id = collect_evidence(
        &provider,
        &handle,
        &CollectEvidenceParams {
            data_dir: &data_dir,
            run_id: "../escape",
            harness_id: "claude",
            base: "a",
            head: "b",
            goal_spec: &spec,
            ledger: &ledger,
            redactor: &redactor,
            export_max_bytes: DEFAULT_EXPORT_MAX_BYTES,
        },
    )
    .unwrap_err();
    assert_eq!(bad_run_id.code(), "invalid_run_id");

    provider.teardown(&handle).unwrap();
}
