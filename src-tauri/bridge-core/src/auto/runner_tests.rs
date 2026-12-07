use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::time::Duration;

use bridge_protocol::messages::{
    AutoDeliverable, AutoEvidenceRequest, WorkspaceSessionKind, AutoGoalKind, AutoGoalSpec,
    AutoResourceRequest, DeliverableKind, EvidenceKind, GpuKind, GpuRequest, SandboxCapabilities,
};
use chrono::Utc;
use rusqlite::{params, Connection};
use zeroize::Zeroizing;

use super::*;
use crate::auto::delivery::{Created, DeliveryError, NewPull, PullRef};
use crate::auto::evidence::HostEvidenceStatus;
use crate::auto::toolchain::INVENTORY_SCRIPT;
use crate::factory::egress::EgressMode;
use crate::factory::sandbox::{
    CollectedArtifact, ExportedFile, InjectedSecret, PreflightCheck, SandboxProviderKind,
    SnapshotRecipe,
};
use crate::store;

fn init_git_repo_with_remote(root: &Path) -> (PathBuf, PathBuf, String) {
    let bare = root.join("remote.git");
    std::fs::create_dir_all(&bare).unwrap();
    run_local_git(&bare, &["init", "--bare", "-b", "main"]).unwrap();

    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    run_local_git(&repo, &["init", "-b", "main"]).unwrap();
    run_local_git(&repo, &["config", "user.name", "Tester"]).unwrap();
    run_local_git(&repo, &["config", "user.email", "tester@example.com"]).unwrap();
    std::fs::write(repo.join("README.md"), "hello\n").unwrap();
    run_local_git(&repo, &["add", "README.md"]).unwrap();
    run_local_git(&repo, &["commit", "-m", "initial commit"]).unwrap();
    let base_sha = run_local_git(&repo, &["rev-parse", "HEAD"]).unwrap();
    run_local_git(
        &repo,
        &["remote", "add", "origin", bare.to_string_lossy().as_ref()],
    )
    .unwrap();
    run_local_git(&repo, &["push", "origin", "main"]).unwrap();
    (repo, bare, base_sha)
}

fn setup_db(path: &Path, session_id: &str) -> Connection {
    let db = store::open(path).unwrap();
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth,auto_mode,auto_run_state,auto_non_interactive)
         VALUES(?1,NULL,'claude','Auto','idle','estimated','direct',0,1,'running',1)",
        params![session_id],
    )
    .unwrap();
    db
}

fn sample_spec(goal_kind: AutoGoalKind) -> AutoGoalSpec {
    AutoGoalSpec {
        goal_kind,
        deliverables: vec![
            AutoDeliverable {
                id: "code".into(),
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
        evidence: vec![AutoEvidenceRequest {
            id: "tests".into(),
            criterion: "Run unit tests".into(),
            kinds: vec![EvidenceKind::TestReport],
            hint: Some("pytest".into()),
        }],
        resources: AutoResourceRequest::default(),
    }
}

#[derive(Default)]
struct FakePulls {
    created: Mutex<Vec<(String, String, String, String)>>,
    updated: Mutex<Vec<(u64, String, String)>>,
    next_number: AtomicUsize,
}

impl FakePulls {
    fn new() -> Self {
        Self {
            created: Mutex::new(Vec::new()),
            updated: Mutex::new(Vec::new()),
            next_number: AtomicUsize::new(42),
        }
    }
}

impl GithubPulls for FakePulls {
    fn create(
        &self,
        slug: &RepoSlug,
        _token: &str,
        pull: &NewPull<'_>,
    ) -> Result<Created, DeliveryError> {
        let num = self.next_number.fetch_add(1, Ordering::SeqCst) as u64;
        self.created.lock().unwrap().push((
            pull.title.to_string(),
            pull.body.to_string(),
            pull.head.to_string(),
            pull.base.to_string(),
        ));
        Ok(Created::Opened(PullRef {
            number: num,
            url: format!("https://github.com/{}/{}/pull/{num}", slug.owner(), slug.name()),
        }))
    }

    fn find_open(
        &self,
        slug: &RepoSlug,
        _token: &str,
        _branch: &str,
    ) -> Result<Option<PullRef>, DeliveryError> {
        Ok(Some(PullRef {
            number: 42,
            url: format!("https://github.com/{}/{}/pull/42", slug.owner(), slug.name()),
        }))
    }

    fn update(
        &self,
        slug: &RepoSlug,
        _token: &str,
        number: u64,
        title: &str,
        body: &str,
    ) -> Result<PullRef, DeliveryError> {
        self.updated
            .lock()
            .unwrap()
            .push((number, title.to_string(), body.to_string()));
        Ok(PullRef {
            number,
            url: format!("https://github.com/{}/{}/pull/{number}", slug.owner(), slug.name()),
        })
    }
}

struct PreparedState {
    repo: PathBuf,
    branch: String,
    base_sha: String,
}

struct FakeSandboxProvider {
    capabilities: SandboxCapabilities,
    prepare_calls: AtomicUsize,
    teardown_calls: AtomicUsize,
    snapshot_calls: AtomicUsize,
    inventory_calls: AtomicUsize,
    before_inventory: String,
    after_inventory: String,
    last_egress: Mutex<Option<EgressMode>>,
    last_task: Mutex<Option<TaskSpec>>,
    last_injected_envs: Mutex<Vec<String>>,
    prepared: Mutex<Option<PreparedState>>,
    force_timeout: AtomicBool,
    secret_to_echo: Mutex<Option<String>>,
}

impl FakeSandboxProvider {
    fn new(capabilities: SandboxCapabilities) -> Self {
        Self {
            capabilities,
            prepare_calls: AtomicUsize::new(0),
            teardown_calls: AtomicUsize::new(0),
            snapshot_calls: AtomicUsize::new(0),
            inventory_calls: AtomicUsize::new(0),
            before_inventory: "SECTION:pip\npip==24.0\n".into(),
            after_inventory: "SECTION:pip\npip==24.0\nscikit-learn==1.5.1\n".into(),
            last_egress: Mutex::new(None),
            last_task: Mutex::new(None),
            last_injected_envs: Mutex::new(Vec::new()),
            prepared: Mutex::new(None),
            force_timeout: AtomicBool::new(false),
            secret_to_echo: Mutex::new(None),
        }
    }

    fn workdir(&self) -> PathBuf {
        self.prepared.lock().unwrap().as_ref().unwrap().repo.clone()
    }
}

impl SandboxProvider for FakeSandboxProvider {
    fn kind(&self) -> SandboxProviderKind {
        SandboxProviderKind::Microsandbox
    }

    fn preflight(&self, _request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        Ok(PreflightReport {
            kind: SandboxProviderKind::Microsandbox,
            available: true,
            engine: Some("fake-msb".into()),
            version: Some("0.1.0".into()),
            rootless: Some(true),
            vm_isolated: Some(true),
            egress_enforced: true,
            checks: vec![PreflightCheck::new("engine", true, "ready")],
            capabilities: self.capabilities.clone(),
        })
    }

    fn snapshot_build(
        &self,
        key: &SnapshotKey,
        _recipe: &SnapshotRecipe,
    ) -> Result<SnapshotHandle, SandboxError> {
        self.snapshot_calls.fetch_add(1, Ordering::SeqCst);
        Ok(SnapshotHandle {
            key_digest: key.recipe_digest.clone(),
            image: format!("bridge-auto:{}", key.recipe_digest),
            image_id: format!("sha256:{}", key.recipe_digest),
            hit: false,
        })
    }

    fn prepare(
        &self,
        task: &TaskSpec,
        egress: &EgressPolicy,
        secrets: &ScopedSecretGrant,
    ) -> Result<SandboxHandle, SandboxError> {
        self.prepare_calls.fetch_add(1, Ordering::SeqCst);
        *self.last_egress.lock().unwrap() = Some(egress.mode());
        *self.last_task.lock().unwrap() = Some(task.clone());
        *self.last_injected_envs.lock().unwrap() =
            secrets.injected.iter().map(|s| s.env.clone()).collect();

        let repo = task.local_repo.clone().expect("local_repo");
        let base_sha = run_local_git(&repo, &["rev-parse", &task.base_ref])?;
        // Create or switch to the task branch inside the repo.
        let refname = format!("refs/heads/{}", task.branch.as_str());
        let exists = run_local_git(&repo, &["rev-parse", "--verify", &refname]).is_ok();
        if exists {
            run_local_git(&repo, &["checkout", task.branch.as_str()])?;
        } else {
            run_local_git(&repo, &["checkout", "-b", task.branch.as_str(), &base_sha])?;
        }
        *self.prepared.lock().unwrap() = Some(PreparedState {
            repo,
            branch: task.branch.as_str().to_string(),
            base_sha,
        });
        Ok(SandboxHandle {
            id: format!("sb-{}", task.run_id),
            kind: SandboxProviderKind::Microsandbox,
            run_id: task.run_id.clone(),
            task_id: task.task_id.clone(),
            sandbox_digest: Some("sha256:fake-sandbox".into()),
            created_at: Utc::now(),
        })
    }

    fn exec(&self, _handle: &SandboxHandle, command: &ExecSpec) -> Result<ExecOutput, SandboxError> {
        if command.argv.get(2).is_some_and(|s| s == INVENTORY_SCRIPT) {
            let n = self.inventory_calls.fetch_add(1, Ordering::SeqCst);
            let out = if n % 2 == 0 {
                self.before_inventory.clone()
            } else {
                self.after_inventory.clone()
            };
            return Ok(ExecOutput {
                exit_code: Some(0),
                stdout: out,
                stderr: String::new(),
                timed_out: false,
                truncated: false,
                redactions: 0,
            });
        }
        if self.force_timeout.load(Ordering::SeqCst) {
            return Ok(ExecOutput {
                exit_code: None,
                stdout: "partial output".into(),
                stderr: "killed on timeout".into(),
                timed_out: true,
                truncated: false,
                redactions: 0,
            });
        }
        let mut stdout = format!("ran: {}", command.argv.join(" "));
        if let Some(secret) = self.secret_to_echo.lock().unwrap().as_ref() {
            stdout.push_str(&format!(" leaked={secret}"));
        }
        Ok(ExecOutput {
            exit_code: Some(0),
            stdout,
            stderr: String::new(),
            timed_out: false,
            truncated: false,
            redactions: 0,
        })
    }

    fn collect_artifacts(
        &self,
        _handle: &SandboxHandle,
        paths: &[String],
    ) -> Result<Vec<CollectedArtifact>, SandboxError> {
        let root = self.workdir();
        let mut out = Vec::new();
        for rel in paths {
            let full = root.join(rel);
            let bytes = std::fs::read(&full).map_err(|_| {
                SandboxError::invalid("missing_artifact", format!("missing `{rel}`"))
            })?;
            let sha256 = crate::factory::canonical::sha256_hex(&bytes);
            out.push(CollectedArtifact {
                path: rel.clone(),
                bytes,
                sha256,
                redactions: 0,
            });
        }
        Ok(out)
    }

    fn export_file(
        &self,
        _handle: &SandboxHandle,
        path: &str,
        dest: &Path,
        max_bytes: u64,
    ) -> Result<ExportedFile, SandboxError> {
        let full = self.workdir().join(path);
        let bytes = std::fs::read(&full)
            .map_err(|_| SandboxError::invalid("missing_artifact", format!("missing `{path}`")))?;
        if bytes.len() as u64 > max_bytes {
            return Err(SandboxError::invalid("artifact_too_large", "exceeds max_bytes"));
        }
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(dest, &bytes).unwrap();
        let sha256 = crate::factory::canonical::sha256_hex(&bytes);
        Ok(ExportedFile {
            path: path.to_string(),
            dest: dest.to_path_buf(),
            sha256,
            bytes: bytes.len() as u64,
            redactions: 0,
        })
    }

    fn export_branch(&self, _handle: &SandboxHandle) -> Result<ExportedBranch, SandboxError> {
        let guard = self.prepared.lock().unwrap();
        let state = guard.as_ref().expect("prepared");
        let head = run_local_git(&state.repo, &["rev-parse", "HEAD"])?;
        let count_str = run_local_git(
            &state.repo,
            &["rev-list", "--count", &format!("{}..{head}", state.base_sha)],
        )?;
        let commits: u32 = count_str.parse().unwrap_or(0);
        Ok(ExportedBranch {
            branch: state.branch.clone(),
            head,
            base: state.base_sha.clone(),
            commits,
        })
    }

    fn teardown(&self, _handle: &SandboxHandle) -> Result<(), SandboxError> {
        self.teardown_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

fn default_caps() -> SandboxCapabilities {
    SandboxCapabilities {
        max_cpus: 8,
        max_memory_mib: 16_384,
        max_disk_gib: 100,
        gpu: None,
    }
}

fn commit_file(repo: &Path, rel: &str, content: &str, message: &str) {
    let full = repo.join(rel);
    if let Some(parent) = full.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(&full, content).unwrap();
    run_local_git(repo, &["add", rel]).unwrap();
    run_local_git(repo, &["commit", "-m", message]).unwrap();
}

#[test]
fn direct_e2e_runs_inside_sandbox_and_opens_pr_with_evidence_summary() {
    let dir = tempfile::tempdir().unwrap();
    let (repo, bare, _base) = init_git_repo_with_remote(dir.path());
    let db = setup_db(&dir.path().join("bridge.db"), "sess-direct");
    let data_dir = dir.path().join("data");
    let ws_root = dir.path().join("workspaces");

    let provider = Arc::new(FakeSandboxProvider::new(default_caps()));
    let secret = "sk-ant-super-secret-value-12345";
    *provider.secret_to_echo.lock().unwrap() = Some(secret.to_string());

    let repo_clone = repo.clone();
    let executor = DirectExecutor::with_hook(move |ctx| {
        let out = ctx.run_command(ExecSpec {
            argv: vec![
                "sh".into(),
                "-lc".into(),
                "pip install scikit-learn==1.5.1".into(),
            ],
            env: BTreeMap::new(),
            workdir: None,
            timeout: Duration::from_secs(30),
        })?;
        // Write evidence + non-git deliverable + commit with unsafe mention/keyword.
        std::fs::create_dir_all(repo_clone.join(".bridge/evidence")).unwrap();
        std::fs::create_dir_all(repo_clone.join("artifacts")).unwrap();
        std::fs::write(
            repo_clone.join("artifacts/model.bin"),
            b"fake-model-weights-bytes",
        )
        .unwrap();
        std::fs::write(
            repo_clone.join(".bridge/evidence/report.txt"),
            format!("all passed token={secret}\n"),
        )
        .unwrap();
        std::fs::write(
            repo_clone.join(".bridge/evidence/manifest.json"),
            serde_json::json!({
                "items": [{
                    "request_id": "tests",
                    "kind": "test_report",
                    "paths": [".bridge/evidence/report.txt"],
                    "summary": "42 passed",
                    "status": "passed",
                    "command": "pytest -q"
                }],
                "notes": "Completed unattended"
            })
            .to_string(),
        )
        .unwrap();
        commit_file(
            &repo_clone,
            "src/feature.py",
            "print('ok')\n",
            "feat: add model @everyone closes #99",
        );
        Ok(AutoExecOutcome {
            exit_code: out.exit_code,
            stdout: out.stdout,
            stderr: out.stderr,
            redactions: out.redactions,
            delegated_steps: 0,
        })
    });

    let pulls = FakePulls::new();
    let slug = RepoSlug::parse("acme/demo").unwrap();
    let registry = Arc::new(AutoRunRegistry::new());
    let spec = sample_spec(AutoGoalKind::MlModel);
    let secrets = ScopedSecretGrant {
        git_token: None,
        injected: vec![InjectedSecret {
            env: "CLAUDE_CODE_OAUTH_TOKEN".into(),
            value: Zeroizing::new(secret.into()),
            hosts: vec!["api.anthropic.com".into()],
            placeholder: None,
        }],
    };

    let outcome = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::clone(&registry),
        provider: provider.clone(),
        executor: &executor,
        session_id: "sess-direct",
        run_id: "run-1",
        owner_id: "owner-1",
        harness_id: "claude",
        model: Some("sonnet"),
        goal_title: "Train classifier model",
        steps: &["Install scikit-learn".into(), "Train and report".into()],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: Some(repo.clone()),
        workspace_root: &ws_root,
        data_dir: &data_dir,
        base_ref: "main",
        repo_slug: slug.clone(),
        secrets,
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: Some(&db),
        delivery: Some(RemoteDeliveryConfig {
            slug,
            base_branch: "main".into(),
            token: "ghp_testtoken1234567890",
            target: PushTarget::local(&bare),
            pulls: &pulls,
            allow_workflow_changes: false,
            bridge_core: None,
            workspace_id: None,
        }),
    })
    .unwrap();

    assert_eq!(outcome.status, AutoRunStatus::Completed);
    assert_eq!(outcome.mode, WorkspaceSessionKind::Direct);
    assert_eq!(outcome.branch, "bridge/auto-run-1");
    assert_eq!(*provider.last_egress.lock().unwrap(), Some(EgressMode::Guardrail));
    assert_eq!(
        *provider.last_injected_envs.lock().unwrap(),
        vec!["CLAUDE_CODE_OAUTH_TOKEN".to_string()]
    );
    assert_eq!(provider.teardown_calls.load(Ordering::SeqCst), 1);
    assert_eq!(provider.snapshot_calls.load(Ordering::SeqCst), 1);
    assert!(!registry.is_active("sess-direct"));

    // Secret scrubbed from exec output and collected evidence file.
    assert!(!outcome.exec.stdout.contains(secret));
    assert!(outcome.exec.redactions >= 1);
    let ev = outcome.evidence.as_ref().unwrap();
    let tests_item = ev.manifest.items.iter().find(|i| i.request_id == "tests").unwrap();
    assert_eq!(tests_item.status, HostEvidenceStatus::Passed);
    let stored = std::fs::read_to_string(ev.bundle_dir.join(&tests_item.files[0].stored_path)).unwrap();
    assert!(!stored.contains(secret));

    // Toolchain ledger captured scikit-learn.
    let ledger = outcome.ledger.as_ref().unwrap();
    assert!(ledger.entries.iter().any(|e| e.name == "scikit-learn"));

    // PR opened with agent-reported label, evidence summary, off-git digest, escaped subject.
    let pr = outcome.delivered_pr.as_ref().unwrap();
    assert!(pr.created && !pr.updated);
    assert_eq!(pr.number, 42);
    let created = pulls.created.lock().unwrap();
    assert_eq!(created.len(), 1);
    let body = &created[0].1;
    assert!(body.contains("reported by agent"));
    assert!(body.contains("not Bridge-verified"));
    assert!(body.contains("`tests`"));
    assert!(body.contains("**passed**"));
    assert!(body.contains("`weights`"));
    assert!(body.contains("`feat: add model @everyone closes #99`"));
    assert!(!body.contains(secret));

    // Persisted in auto_runs table.
    let persisted = auto_run::latest_auto_run(&db, "sess-direct").unwrap().unwrap();
    assert_eq!(persisted.run_id, "run-1");
    assert_eq!(persisted.pr_number, Some(42));
    assert_eq!(persisted.branch, "bridge/auto-run-1");
    assert_eq!(
        outcome.events.run_completed.get("reportedBy").and_then(|v| v.as_str()),
        Some("agent")
    );
}

#[test]
fn orchestrator_e2e_delegates_steps_and_opens_pr() {
    let dir = tempfile::tempdir().unwrap();
    let (repo, bare, _) = init_git_repo_with_remote(dir.path());
    let provider = Arc::new(FakeSandboxProvider::new(default_caps()));
    let delegated = Arc::new(Mutex::new(Vec::<String>::new()));
    let delegated_clone = Arc::clone(&delegated);
    let repo_clone = repo.clone();

    let executor = OrchestratorExecutor::new(move |step, ctx| {
        delegated_clone.lock().unwrap().push(step.to_string());
        ctx.run_command(ExecSpec {
            argv: vec!["echo".into(), step.to_string()],
            env: BTreeMap::new(),
            workdir: None,
            timeout: Duration::from_secs(10),
        })?;
        if step.contains("implement") {
            commit_file(&repo_clone, "app.txt", "done\n", "feat: implement step");
        }
        Ok(AutoExecOutcome {
            exit_code: Some(0),
            stdout: format!("done {step}"),
            ..Default::default()
        })
    });

    let pulls = FakePulls::new();
    let slug = RepoSlug::parse("acme/demo").unwrap();
    let spec = sample_spec(AutoGoalKind::CodeChange);
    let outcome = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: provider.clone(),
        executor: &executor,
        session_id: "sess-orch",
        run_id: "run-orch",
        owner_id: "owner-1",
        harness_id: "codex",
        model: None,
        goal_title: "Ship orchestrator change",
        steps: &["implement feature".into(), "review and QA".into()],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: Some(repo),
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: slug.clone(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: Some(RemoteDeliveryConfig {
            slug,
            base_branch: "main".into(),
            token: "ghp_testtoken",
            target: PushTarget::local(&bare),
            pulls: &pulls,
            allow_workflow_changes: false,
            bridge_core: None,
            workspace_id: None,
        }),
    })
    .unwrap();

    assert_eq!(outcome.mode, WorkspaceSessionKind::Orchestrator);
    assert_eq!(outcome.status, AutoRunStatus::Completed);
    assert_eq!(outcome.exec.delegated_steps, 2);
    assert_eq!(
        *delegated.lock().unwrap(),
        vec!["implement feature".to_string(), "review and QA".to_string()]
    );
    assert!(outcome.delivered_pr.as_ref().is_some_and(|p| p.created));
    assert_eq!(provider.teardown_calls.load(Ordering::SeqCst), 1);
}

#[test]
fn agent_reported_failure_and_missing_manifest_still_complete_and_open_pr() {
    let dir = tempfile::tempdir().unwrap();
    // Case A: agent reports failed status.
    let (repo_a, bare_a, _) = init_git_repo_with_remote(&dir.path().join("a"));
    let provider_a = Arc::new(FakeSandboxProvider::new(default_caps()));
    let repo_a_clone = repo_a.clone();
    let exec_fail = DirectExecutor::with_hook(move |_ctx| {
        std::fs::create_dir_all(repo_a_clone.join(".bridge/evidence")).unwrap();
        std::fs::write(
            repo_a_clone.join(".bridge/evidence/manifest.json"),
            serde_json::json!({
                "items": [{
                    "request_id": "tests",
                    "kind": "test_report",
                    "paths": [],
                    "summary": "2 failed",
                    "status": "failed"
                }]
            })
            .to_string(),
        )
        .unwrap();
        commit_file(&repo_a_clone, "a.txt", "change\n", "fix: partial");
        Ok(AutoExecOutcome::default())
    });
    let pulls_a = FakePulls::new();
    let slug = RepoSlug::parse("acme/demo").unwrap();
    let spec = sample_spec(AutoGoalKind::CodeChange);
    let out_a = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: provider_a,
        executor: &exec_fail,
        session_id: "s-fail",
        run_id: "run-fail",
        owner_id: "o",
        harness_id: "claude",
        model: None,
        goal_title: "Partial fix",
        steps: &[],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: Some(repo_a),
        workspace_root: &dir.path().join("ws-a"),
        data_dir: &dir.path().join("data-a"),
        base_ref: "main",
        repo_slug: slug.clone(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: Some(RemoteDeliveryConfig {
            slug: slug.clone(),
            base_branch: "main".into(),
            token: "ghp_tok",
            target: PushTarget::local(&bare_a),
            pulls: &pulls_a,
            allow_workflow_changes: false,
            bridge_core: None,
            workspace_id: None,
        }),
    })
    .unwrap();
    assert_eq!(out_a.status, AutoRunStatus::Completed);
    assert!(out_a.delivered_pr.is_some());
    assert!(pulls_a.created.lock().unwrap()[0].1.contains("**failed**"));

    // Case B: missing manifest -> not_provided, still completes and opens PR.
    let (repo_b, bare_b, _) = init_git_repo_with_remote(&dir.path().join("b"));
    let provider_b = Arc::new(FakeSandboxProvider::new(default_caps()));
    let repo_b_clone = repo_b.clone();
    let exec_missing = DirectExecutor::with_hook(move |_ctx| {
        commit_file(&repo_b_clone, "b.txt", "change\n", "feat: no manifest");
        Ok(AutoExecOutcome::default())
    });
    let pulls_b = FakePulls::new();
    let out_b = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: provider_b,
        executor: &exec_missing,
        session_id: "s-miss",
        run_id: "run-miss",
        owner_id: "o",
        harness_id: "claude",
        model: None,
        goal_title: "No manifest run",
        steps: &[],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: Some(repo_b),
        workspace_root: &dir.path().join("ws-b"),
        data_dir: &dir.path().join("data-b"),
        base_ref: "main",
        repo_slug: slug.clone(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: Some(RemoteDeliveryConfig {
            slug,
            base_branch: "main".into(),
            token: "ghp_tok",
            target: PushTarget::local(&bare_b),
            pulls: &pulls_b,
            allow_workflow_changes: false,
            bridge_core: None,
            workspace_id: None,
        }),
    })
    .unwrap();
    assert_eq!(out_b.status, AutoRunStatus::Completed);
    assert!(out_b.delivered_pr.is_some());
    assert!(pulls_b.created.lock().unwrap()[0].1.contains("**not_provided**"));
}

#[test]
fn gpu_and_oversized_resource_requests_fail_preflight_before_prepare() {
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(FakeSandboxProvider::new(default_caps()));
    let executor = DirectExecutor::with_hook(|_| Ok(AutoExecOutcome::default()));
    let slug = RepoSlug::parse("acme/demo").unwrap();

    let mut gpu_spec = sample_spec(AutoGoalKind::MlModel);
    gpu_spec.resources.gpu = Some(GpuRequest {
        kind: GpuKind::Cuda,
        count: 1,
        min_vram_gib: Some(40),
    });
    let err = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: provider.clone(),
        executor: &executor,
        session_id: "s-gpu",
        run_id: "r-gpu",
        owner_id: "o",
        harness_id: "claude",
        model: None,
        goal_title: "GPU run",
        steps: &[],
        goal_spec: &gpu_spec,
        follow_up_instruction: None,
        local_repo: None,
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: slug.clone(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: None,
    })
    .unwrap_err();
    assert_eq!(err.code(), "sandbox.gpu_unavailable");
    assert_eq!(provider.prepare_calls.load(Ordering::SeqCst), 0);

    let mut big_spec = sample_spec(AutoGoalKind::CodeChange);
    big_spec.resources.cpus = 64;
    let err = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: provider.clone(),
        executor: &executor,
        session_id: "s-cpu",
        run_id: "r-cpu",
        owner_id: "o",
        harness_id: "claude",
        model: None,
        goal_title: "Huge CPU run",
        steps: &[],
        goal_spec: &big_spec,
        follow_up_instruction: None,
        local_repo: None,
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: slug,
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: None,
    })
    .unwrap_err();
    assert_eq!(err.code(), "sandbox.resources_unavailable");
    assert_eq!(provider.prepare_calls.load(Ordering::SeqCst), 0);
}

#[test]
fn wall_clock_timeout_stops_execution_collects_evidence_and_tears_down() {
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(FakeSandboxProvider::new(default_caps()));
    provider.force_timeout.store(true, Ordering::SeqCst);
    let steps_ran = Arc::new(AtomicUsize::new(0));
    let steps_ran_clone = Arc::clone(&steps_ran);
    let executor = OrchestratorExecutor::new(move |_step, ctx| {
        steps_ran_clone.fetch_add(1, Ordering::SeqCst);
        let out = ctx.run_command(ExecSpec {
            argv: vec!["sleep".into(), "999".into()],
            env: BTreeMap::new(),
            workdir: None,
            timeout: Duration::from_secs(60),
        })?;
        Ok(AutoExecOutcome {
            exit_code: out.exit_code,
            stdout: out.stdout,
            stderr: out.stderr,
            ..Default::default()
        })
    });
    let registry = Arc::new(AutoRunRegistry::new());
    let spec = sample_spec(AutoGoalKind::CodeChange);
    let outcome = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::clone(&registry),
        provider: provider.clone(),
        executor: &executor,
        session_id: "s-to",
        run_id: "r-to",
        owner_id: "o",
        harness_id: "claude",
        model: None,
        goal_title: "Long run",
        steps: &["step 1".into(), "step 2".into(), "step 3".into()],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: None,
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: RepoSlug::parse("acme/demo").unwrap(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: None,
    })
    .unwrap();

    assert_eq!(outcome.status, AutoRunStatus::TimedOut);
    assert_eq!(steps_ran.load(Ordering::SeqCst), 1);
    assert!(outcome.evidence.is_some());
    assert!(outcome.ledger.is_some());
    assert_eq!(provider.teardown_calls.load(Ordering::SeqCst), 1);
    assert!(!registry.is_active("s-to"));
}

#[test]
fn cancel_stops_execution_tears_down_vm_and_releases_lock() {
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(FakeSandboxProvider::new(default_caps()));
    let registry = Arc::new(AutoRunRegistry::new());
    let entered = Arc::new(Barrier::new(2));
    let cancelled_sig = Arc::new(Barrier::new(2));

    let entered_t = Arc::clone(&entered);
    let cancelled_t = Arc::clone(&cancelled_sig);
    let provider_t = provider.clone();
    let registry_t = Arc::clone(&registry);
    let ws = dir.path().join("ws");
    let data = dir.path().join("data");

    let handle = std::thread::spawn(move || {
        let executor = DirectExecutor::with_hook(move |ctx| {
            entered_t.wait();
            cancelled_t.wait();
            let _ = ctx.run_command(ExecSpec {
                argv: vec!["echo".into(), "should-not-run".into()],
                env: BTreeMap::new(),
                workdir: None,
                timeout: Duration::from_secs(5),
            })?;
            Ok(AutoExecOutcome::default())
        });
        let spec = sample_spec(AutoGoalKind::CodeChange);
        execute_auto_run(ExecuteAutoRunParams {
            registry: registry_t,
            provider: provider_t,
            executor: &executor,
            session_id: "s-cancel",
            run_id: "r-cancel",
            owner_id: "o",
            harness_id: "claude",
            model: None,
            goal_title: "Cancel me",
            steps: &[],
            goal_spec: &spec,
            follow_up_instruction: None,
            local_repo: None,
            workspace_root: &ws,
            data_dir: &data,
            base_ref: "main",
            repo_slug: RepoSlug::parse("acme/demo").unwrap(),
            secrets: ScopedSecretGrant::default(),
            extra_redaction_values: vec![],
            export_max_bytes: 0,
            pinned_base_image: None,
            registry_lookup: None,
            resume_from: None,
            db: None,
            delivery: None,
        })
    });

    entered.wait();
    assert!(registry.is_active("s-cancel"));
    assert!(registry.cancel("s-cancel"));
    assert!(!registry.is_active("s-cancel"));
    assert_eq!(provider.teardown_calls.load(Ordering::SeqCst), 1);
    cancelled_sig.wait();

    let outcome = handle.join().unwrap().unwrap();
    assert_eq!(outcome.status, AutoRunStatus::Cancelled);
    assert!(outcome.delivered_pr.is_none());
    // Teardown ran exactly once (idempotent between cancel callback and RAII guard).
    assert_eq!(provider.teardown_calls.load(Ordering::SeqCst), 1);
    assert!(!registry.is_active("s-cancel"));
}

#[test]
fn cancel_with_events_triggers_active_sandbox_cancellation() {
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(dir.path()));
    {
        let db = core.try_db().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth,auto_mode,auto_run_state,auto_non_interactive)
             VALUES('s-ev',NULL,'codex','Auto','idle','estimated','direct',0,1,'running',1)",
            [],
        )
        .unwrap();
    }
    let torn_down = Arc::new(AtomicBool::new(false));
    let torn_down_cb = Arc::clone(&torn_down);
    let _guard = core.auto_runs.acquire("s-ev", "r-ev").unwrap();
    _guard.attach_teardown(Box::new(move || {
        torn_down_cb.store(true, Ordering::SeqCst);
    }));

    assert!(core.auto_runs.is_active("s-ev"));
    auto_run::cancel_with_events(&core, "s-ev").unwrap();
    assert!(torn_down.load(Ordering::SeqCst));
    assert!(!core.auto_runs.is_active("s-ev"));
    assert!(_guard.is_cancelled());
}

#[test]
fn local_only_goals_bootstrap_local_git_repo_without_pushing() {
    let dir = tempfile::tempdir().unwrap();
    let ws_root = dir.path().join("workspaces");
    let data_dir = dir.path().join("data");
    let pulls = FakePulls::new();
    let bare = dir.path().join("unused.git");

    for (kind, run_id) in [
        (AutoGoalKind::NewProject, "new-proj-1"),
        (AutoGoalKind::ResearchDocument, "paper-1"),
    ] {
        let provider = Arc::new(FakeSandboxProvider::new(default_caps()));
        let provider_ref = provider.clone();
        let executor = DirectExecutor::with_hook(move |_ctx| {
            let wd = provider_ref.workdir();
            commit_file(&wd, "output.md", "# Draft\n", "feat: write output");
            Ok(AutoExecOutcome::default())
        });
        let slug = RepoSlug::parse("local/scratch").unwrap();
        let spec = sample_spec(kind);
        let outcome = execute_auto_run(ExecuteAutoRunParams {
            registry: Arc::new(AutoRunRegistry::new()),
            provider,
            executor: &executor,
            session_id: run_id,
            run_id,
            owner_id: "o",
            harness_id: "claude",
            model: None,
            goal_title: "Local goal",
            steps: &[],
            goal_spec: &spec,
            follow_up_instruction: None,
            local_repo: None,
            workspace_root: &ws_root,
            data_dir: &data_dir,
            base_ref: "main",
            repo_slug: slug.clone(),
            secrets: ScopedSecretGrant::default(),
            extra_redaction_values: vec![],
            export_max_bytes: 0,
            pinned_base_image: None,
            registry_lookup: None,
            resume_from: None,
            db: None,
            // Even if delivery is passed, local-only repo must NEVER push.
            delivery: Some(RemoteDeliveryConfig {
                slug,
                base_branch: "main".into(),
                token: "ghp_unused",
                target: PushTarget::local(&bare),
                pulls: &pulls,
                allow_workflow_changes: false,
                bridge_core: None,
                workspace_id: None,
            }),
        })
        .unwrap();

        assert!(outcome.is_local_only);
        assert!(outcome.repo_path.join(".git").exists());
        assert!(outcome.delivered_pr.is_none());
    }
    assert!(pulls.created.lock().unwrap().is_empty());
}

#[test]
fn follow_up_reply_resumes_same_branch_snapshot_and_updates_existing_pr() {
    let dir = tempfile::tempdir().unwrap();
    let (repo, bare, _) = init_git_repo_with_remote(dir.path());
    let db = setup_db(&dir.path().join("bridge.db"), "sess-resume");
    let data_dir = dir.path().join("data");
    let ws_root = dir.path().join("ws");
    let pulls = FakePulls::new();
    let slug = RepoSlug::parse("acme/demo").unwrap();
    let spec = sample_spec(AutoGoalKind::CodeChange);

    // First run opens PR #42.
    let provider1 = Arc::new(FakeSandboxProvider::new(default_caps()));
    let repo1 = repo.clone();
    let exec1 = DirectExecutor::with_hook(move |_ctx| {
        commit_file(&repo1, "one.txt", "v1\n", "feat: initial version");
        Ok(AutoExecOutcome::default())
    });
    let first = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: provider1,
        executor: &exec1,
        session_id: "sess-resume",
        run_id: "run-a",
        owner_id: "o",
        harness_id: "claude",
        model: None,
        goal_title: "Build feature",
        steps: &["step 1".into()],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: Some(repo.clone()),
        workspace_root: &ws_root,
        data_dir: &data_dir,
        base_ref: "main",
        repo_slug: slug.clone(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: Some(&db),
        delivery: Some(RemoteDeliveryConfig {
            slug: slug.clone(),
            base_branch: "main".into(),
            token: "ghp_tok",
            target: PushTarget::local(&bare),
            pulls: &pulls,
            allow_workflow_changes: false,
            bridge_core: None,
            workspace_id: None,
        }),
    })
    .unwrap();
    let prior = first.record.clone();
    assert_eq!(prior.pr_number, Some(42));
    assert!(prior.snapshot_digest.is_some());

    // Mark session completed before follow-up resume.
    db.execute(
        "UPDATE sessions SET auto_run_state = 'completed' WHERE id = 'sess-resume'",
        [],
    )
    .unwrap();

    // Follow-up reply reuses branch + snapshot digest and updates PR #42.
    let provider2 = Arc::new(FakeSandboxProvider::new(default_caps()));
    let repo2 = repo.clone();
    let seen_prompt = Arc::new(Mutex::new(String::new()));
    let seen_prompt_t = Arc::clone(&seen_prompt);
    let exec2 = DirectExecutor::with_hook(move |ctx| {
        *seen_prompt_t.lock().unwrap() = ctx.prompt.clone();
        commit_file(&repo2, "two.txt", "v2\n", "fix: apply review note");
        Ok(AutoExecOutcome::default())
    });
    let second = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: provider2.clone(),
        executor: &exec2,
        session_id: "sess-resume",
        run_id: "run-b",
        owner_id: "o",
        harness_id: "claude",
        model: None,
        goal_title: "Build feature",
        steps: &["step 1".into()],
        goal_spec: &spec,
        follow_up_instruction: Some("Also add edge case handling"),
        local_repo: Some(repo),
        workspace_root: &ws_root,
        data_dir: &data_dir,
        base_ref: "main",
        repo_slug: slug.clone(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: Some(&prior),
        db: Some(&db),
        delivery: Some(RemoteDeliveryConfig {
            slug,
            base_branch: "main".into(),
            token: "ghp_tok",
            target: PushTarget::local(&bare),
            pulls: &pulls,
            allow_workflow_changes: false,
            bridge_core: None,
            workspace_id: None,
        }),
    })
    .unwrap();

    assert_eq!(second.branch, prior.branch);
    let prepared_task = provider2.last_task.lock().unwrap().clone().unwrap();
    assert_eq!(
        prepared_task.snapshot.as_ref().map(|s| s.key_digest.as_str()),
        prior.snapshot_digest.as_deref()
    );
    assert!(seen_prompt.lock().unwrap().contains("Also add edge case handling"));

    let pr2 = second.delivered_pr.as_ref().unwrap();
    assert!(!pr2.created && pr2.updated);
    assert_eq!(pr2.number, 42);
    assert_eq!(pulls.created.lock().unwrap().len(), 1);
    assert_eq!(pulls.updated.lock().unwrap().len(), 1);
    assert_eq!(pulls.updated.lock().unwrap()[0].0, 42);

    let latest = auto_run::latest_auto_run(&db, "sess-resume").unwrap().unwrap();
    assert_eq!(latest.run_id, "run-b");
    assert_eq!(latest.pr_number, Some(42));
}

#[test]
fn run_lock_prevents_concurrent_duplicate_runs_and_releases_on_drop() {
    let registry = Arc::new(AutoRunRegistry::new());
    let g1 = registry.acquire("s1", "r1").unwrap();
    let dup = registry.acquire("s1", "r2").err().expect("must fail");
    assert_eq!(dup.code(), "auto.run_already_active");
    // Different session is unaffected.
    let _other = registry.acquire("s2", "r3").unwrap();
    drop(g1);
    assert!(!registry.is_active("s1"));
    let _g2 = registry.acquire("s1", "r2").unwrap();
}

#[test]
fn workflow_changes_refused_unless_explicitly_allowed() {
    let dir = tempfile::tempdir().unwrap();
    let (repo, bare, _) = init_git_repo_with_remote(dir.path());
    let slug = RepoSlug::parse("acme/demo").unwrap();
    let spec = sample_spec(AutoGoalKind::CodeChange);
    let pulls = FakePulls::new();

    let provider = Arc::new(FakeSandboxProvider::new(default_caps()));
    let repo_clone = repo.clone();
    let exec = DirectExecutor::with_hook(move |_ctx| {
        commit_file(
            &repo_clone,
            ".github/workflows/ci.yml",
            "name: ci\n",
            "ci: add workflow",
        );
        Ok(AutoExecOutcome::default())
    });

    let err = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: provider.clone(),
        executor: &exec,
        session_id: "s-wf",
        run_id: "r-wf-deny",
        owner_id: "o",
        harness_id: "claude",
        model: None,
        goal_title: "Workflow edit",
        steps: &[],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: Some(repo.clone()),
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: slug.clone(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: Some(RemoteDeliveryConfig {
            slug: slug.clone(),
            base_branch: "main".into(),
            token: "ghp_tok",
            target: PushTarget::local(&bare),
            pulls: &pulls,
            allow_workflow_changes: false,
            bridge_core: None,
            workspace_id: None,
        }),
    })
    .unwrap_err();
    assert_eq!(err.code(), "workflow_change");
    // RAII teardown still cleaned up the VM on delivery error.
    assert_eq!(provider.teardown_calls.load(Ordering::SeqCst), 1);

    // Retry with allow_workflow_changes = true succeeds.
    run_local_git(&repo, &["checkout", "main"]).unwrap();
    let provider_ok = Arc::new(FakeSandboxProvider::new(default_caps()));
    let repo_clone2 = repo.clone();
    let exec_ok = DirectExecutor::with_hook(move |_ctx| {
        commit_file(
            &repo_clone2,
            ".github/workflows/ci.yml",
            "name: ci\n",
            "ci: add workflow",
        );
        Ok(AutoExecOutcome::default())
    });
    let ok = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: provider_ok,
        executor: &exec_ok,
        session_id: "s-wf",
        run_id: "r-wf-allow",
        owner_id: "o",
        harness_id: "claude",
        model: None,
        goal_title: "Workflow edit",
        steps: &[],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: Some(repo),
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: slug.clone(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: Some(RemoteDeliveryConfig {
            slug,
            base_branch: "main".into(),
            token: "ghp_tok",
            target: PushTarget::local(&bare),
            pulls: &pulls,
            allow_workflow_changes: true,
            bridge_core: None,
            workspace_id: None,
        }),
    })
    .unwrap();
    assert!(ok.delivered_pr.is_some());
}

#[test]
fn auto_runs_persistence_round_trip_updates_and_returns_latest() {
    let dir = tempfile::tempdir().unwrap();
    let db = setup_db(&dir.path().join("bridge.db"), "s-db");
    assert!(auto_run::latest_auto_run(&db, "s-db").unwrap().is_none());

    let mut r1 = AutoRunRecord {
        run_id: "r1".into(),
        session_id: "s-db".into(),
        branch: "bridge/auto-r1".into(),
        base_ref: "main".into(),
        head_sha: Some("aaa".into()),
        repo_path: "/tmp/repo".into(),
        snapshot_digest: Some("snap1".into()),
        ledger_digest: Some("led1".into()),
        manifest_path: Some("/tmp/m1.json".into()),
        pr_number: None,
        pr_url: None,
        status: "running".into(),
        created_at: "2026-12-07T00:00:00Z".into(),
        updated_at: "2026-12-07T00:00:00Z".into(),
    };
    auto_run::upsert_auto_run(&db, &r1).unwrap();
    r1.pr_number = Some(7);
    r1.pr_url = Some("https://github.com/acme/demo/pull/7".into());
    r1.status = "completed".into();
    r1.updated_at = "2026-12-07T00:01:00Z".into();
    auto_run::upsert_auto_run(&db, &r1).unwrap();
    assert_eq!(auto_run::latest_auto_run(&db, "s-db").unwrap(), Some(r1));

    let r2 = AutoRunRecord {
        run_id: "r2".into(),
        session_id: "s-db".into(),
        branch: "bridge/auto-r1".into(),
        base_ref: "main".into(),
        head_sha: Some("bbb".into()),
        repo_path: "/tmp/repo".into(),
        snapshot_digest: Some("snap2".into()),
        ledger_digest: Some("led2".into()),
        manifest_path: Some("/tmp/m2.json".into()),
        pr_number: Some(7),
        pr_url: Some("https://github.com/acme/demo/pull/7".into()),
        status: "completed".into(),
        created_at: "2026-12-07T00:05:00Z".into(),
        updated_at: "2026-12-07T00:05:00Z".into(),
    };
    auto_run::upsert_auto_run(&db, &r2).unwrap();
    assert_eq!(auto_run::latest_auto_run(&db, "s-db").unwrap(), Some(r2));
}

#[test]
fn direct_executor_runs_all_registered_harness_recipes() {
    let executor = DirectExecutor::new();
    for (harness, expected_cmd) in [
        ("claude", "claude -p \"$FACTORY_PROMPT\""),
        ("codex", "codex exec --skip-git-repo-check"),
        ("opencode", "opencode run -m"),
        ("antigravity", "agy -p \"$FACTORY_PROMPT\" --dangerously-skip-permissions"),
        ("antigravity-acp", "agy -p \"$FACTORY_PROMPT\" --dangerously-skip-permissions"),
        ("agy", "agy -p \"$FACTORY_PROMPT\" --dangerously-skip-permissions"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let provider = Arc::new(FakeSandboxProvider::new(default_caps()));
        let registry = Arc::new(AutoRunRegistry::new());
        let spec = sample_spec(AutoGoalKind::CodeChange);
        let outcome = execute_auto_run(ExecuteAutoRunParams {
            registry,
            provider,
            executor: &executor,
            session_id: &format!("s-{harness}"),
            run_id: &format!("r-{harness}"),
            owner_id: "owner-1",
            harness_id: harness,
            model: None,
            goal_title: "Add helper",
            steps: &["Implement helper".into()],
            goal_spec: &spec,
            follow_up_instruction: None,
            local_repo: None,
            workspace_root: &dir.path().join("ws"),
            data_dir: &dir.path().join("data"),
            base_ref: "main",
            repo_slug: RepoSlug::parse("acme/demo").unwrap(),
            secrets: ScopedSecretGrant::default(),
            extra_redaction_values: vec![],
            export_max_bytes: 0,
            pinned_base_image: None,
            registry_lookup: None,
            resume_from: None,
            db: None,
            delivery: None,
        })
        .unwrap_or_else(|e| panic!("harness `{harness}` failed: {e}"));
        assert_eq!(outcome.status, AutoRunStatus::Completed, "{harness}");
        assert!(
            outcome.exec.stdout.contains(expected_cmd),
            "harness `{harness}` stdout did not contain `{expected_cmd}`: {}",
            outcome.exec.stdout
        );
    }

    let dir = tempfile::tempdir().unwrap();
    let err = execute_auto_run(ExecuteAutoRunParams {
        registry: Arc::new(AutoRunRegistry::new()),
        provider: Arc::new(FakeSandboxProvider::new(default_caps())),
        executor: &executor,
        session_id: "s-bad",
        run_id: "r-bad",
        owner_id: "owner-1",
        harness_id: "unknown-harness",
        model: None,
        goal_title: "Add helper",
        steps: &[],
        goal_spec: &sample_spec(AutoGoalKind::CodeChange),
        follow_up_instruction: None,
        local_repo: None,
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: RepoSlug::parse("acme/demo").unwrap(),
        secrets: ScopedSecretGrant::default(),
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: None,
    })
    .unwrap_err();
    assert_eq!(err.code(), "auto.unsupported_harness");
}
