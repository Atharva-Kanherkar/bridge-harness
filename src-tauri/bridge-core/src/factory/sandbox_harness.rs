//! Harness-native Factory sandbox provider: a private clone on the host for
//! an agent harness that sandboxes itself (Codex `workspace-write`, Claude
//! Code's sandbox, OpenCode).
//!
//! Bridge enforces nothing here. [`SandboxProvider::exec`] runs its argv on
//! the host, so whether the task is confined depends entirely on the harness
//! being started with its own sandbox on. That is why admission holds this
//! provider to the same L0/L1 limit as a local worktree, and why its
//! preflight reports isolation as not enforced.
//!
//! What it does give a harness: a clone (see [`prepare_clone`]) instead of a
//! worktree, so a harness confined to its working directory can still
//! commit, since the clone's `.git` is inside it, and
//! [`SandboxProvider::export_branch`] to hand the task branch back.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, PoisonError};

use chrono::Utc;

use super::egress::EgressPolicy;
use super::sandbox::{
    collect_local_artifacts, export_clone_branch, git_version, host_path, prepare_clone, remove_clone, run_process, scrubbed_exec,
    validate_exec, CollectedArtifact, ExecOutput, ExecSpec, ExportedBranch, PreflightCheck, PreflightReport, PreflightRequest, Redactor,
    SandboxError, SandboxHandle, SandboxProvider, SandboxProviderKind, ScopedSecretGrant, TaskSpec, WorktreeCheckout,
    DEFAULT_EXEC_OUTPUT_BYTES,
};

/// A private clone on the host; isolation is the harness's own job.
pub struct HarnessNativeSandboxProvider {
    root: PathBuf,
    live: Mutex<BTreeMap<String, WorktreeCheckout>>,
}

impl HarnessNativeSandboxProvider {
    pub fn new(root: PathBuf) -> Self {
        Self { root, live: Mutex::default() }
    }

    fn with_live<T>(
        &self,
        handle: &SandboxHandle,
        f: impl FnOnce(&WorktreeCheckout) -> Result<T, SandboxError>,
    ) -> Result<T, SandboxError> {
        let live = self.live.lock().unwrap_or_else(PoisonError::into_inner);
        let sandbox = live.get(&handle.id).ok_or_else(|| SandboxError::NotFound(handle.id.clone()))?;
        f(sandbox)
    }

    pub fn live_ids(&self) -> Vec<String> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect()
    }

    /// The live worktree path for a prepared handle, so agent adapters can run
    /// directly inside it with their own native sandbox enabled.
    pub fn worktree_path(&self, handle: &SandboxHandle) -> Result<PathBuf, SandboxError> {
        self.with_live(handle, |sandbox| Ok(sandbox.worktree.clone()))
    }
}

impl SandboxProvider for HarnessNativeSandboxProvider {
    fn kind(&self) -> SandboxProviderKind {
        SandboxProviderKind::HarnessNative
    }

    fn preflight(&self, _request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        let version = git_version();
        let git_found = version.is_some();
        let checks = vec![
            PreflightCheck::new(
                "git_available",
                git_found,
                version.clone().unwrap_or_else(|| "git was not found on PATH".to_string()),
            ),
            PreflightCheck::new(
                "isolation_enforced",
                false,
                "Bridge does not confine this sandbox: the agent harness must run with its own sandbox on. Admitted for L0 and L1 runs only.",
            ),
        ];
        Ok(PreflightReport {
            kind: self.kind(),
            available: git_found,
            engine: Some("harness-native".into()),
            version,
            rootless: Some(true),
            vm_isolated: Some(false),
            egress_enforced: false,
            checks,
        })
    }

    fn prepare(&self, task: &TaskSpec, _egress: &EgressPolicy, secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError> {
        if secrets.git_token.is_some() {
            return Err(SandboxError::invalid("token_not_allowed", "A harness-native sandbox never holds a Factory GitHub token."));
        }
        let (id, checkout) = prepare_clone(&self.root, task, Redactor::default())?;
        self.live.lock().unwrap_or_else(PoisonError::into_inner).insert(id.clone(), checkout);
        Ok(SandboxHandle {
            id,
            kind: self.kind(),
            run_id: task.run_id.clone(),
            task_id: task.task_id.clone(),
            sandbox_digest: None,
            created_at: Utc::now(),
        })
    }

    fn exec(&self, handle: &SandboxHandle, spec: &ExecSpec) -> Result<ExecOutput, SandboxError> {
        validate_exec(spec)?;
        self.with_live(handle, |sandbox| {
            let dir = spec.workdir.as_ref().map_or_else(|| sandbox.worktree.clone(), |workdir| sandbox.worktree.join(workdir));
            let mut command = Command::new(&spec.argv[0]);
            command
                .args(&spec.argv[1..])
                .current_dir(dir)
                .env_clear()
                .env("PATH", host_path())
                .env("HOME", &sandbox.home)
                .env("TMPDIR", sandbox.home.join("tmp"))
                .env("LANG", "C.UTF-8")
                .env("GIT_TERMINAL_PROMPT", "0")
                .envs(&spec.env);
            let output = run_process(command, None, spec.timeout, DEFAULT_EXEC_OUTPUT_BYTES)
                .map_err(|error| SandboxError::Runtime(format!("{} could not run: {error}", spec.argv[0])))?;
            Ok(scrubbed_exec(output, &sandbox.redactor))
        })
    }

    fn collect_artifacts(&self, handle: &SandboxHandle, paths: &[String]) -> Result<Vec<CollectedArtifact>, SandboxError> {
        self.with_live(handle, |sandbox| collect_local_artifacts(&sandbox.worktree, paths, &sandbox.redactor))
    }

    fn export_branch(&self, handle: &SandboxHandle) -> Result<ExportedBranch, SandboxError> {
        self.with_live(handle, export_clone_branch)
    }

    fn teardown(&self, handle: &SandboxHandle) -> Result<(), SandboxError> {
        let Some(sandbox) = self.live.lock().unwrap_or_else(PoisonError::into_inner).remove(&handle.id) else { return Ok(()) };
        let failures = remove_clone(&sandbox);
        if failures.is_empty() {
            Ok(())
        } else {
            Err(SandboxError::Teardown(failures))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::factory::git_tokens::{RepoSlug, TaskBranch};
    use crate::factory::test_git::seed_repo;

    fn task(repo: PathBuf) -> TaskSpec {
        TaskSpec {
            owner_id: "o".into(),
            org_id: None,
            run_id: "r".into(),
            task_id: "t".into(),
            repo: RepoSlug::parse("acme/widget").unwrap(),
            base_ref: "main".into(),
            branch: TaskBranch::new("factory/t1").unwrap(),
            snapshot: None,
            local_repo: Some(repo),
        }
    }

    #[test]
    fn harness_native_lifecycle_and_scrubbing() {
        let dir = tempfile::tempdir().unwrap();
        let (_, _, repo) = seed_repo(dir.path());
        let provider = HarnessNativeSandboxProvider::new(dir.path().join("worktrees"));

        let report = provider.preflight(&PreflightRequest::default()).unwrap();
        assert_eq!(report.kind, SandboxProviderKind::HarnessNative);
        assert!(report.available);
        assert!(!report.egress_enforced);

        let handle = provider.prepare(&task(repo), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
        assert!(provider.worktree_path(&handle).unwrap().is_dir());
        assert_eq!(provider.live_ids(), vec![handle.id.clone()]);

        let out = provider
            .exec(
                &handle,
                &ExecSpec {
                    argv: vec!["sh".into(), "-c".into(), "echo ghp_012345678901234567890123456789012345 > out.txt && cat out.txt".into()],
                    timeout: Duration::from_secs(10),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(out.exit_code, Some(0));
        assert!(!out.stdout.contains("ghp_012345678901234567890123456789012345"));
        assert!(out.redactions >= 1);

        let artifacts = provider.collect_artifacts(&handle, &["out.txt".into()]).unwrap();
        assert_eq!(artifacts.len(), 1);
        assert!(artifacts[0].redactions >= 1);

        provider.teardown(&handle).unwrap();
        provider.teardown(&handle).unwrap();
        assert!(provider.live_ids().is_empty());
    }

    #[test]
    fn harness_native_preflight_admits_it_enforces_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let report = HarnessNativeSandboxProvider::new(dir.path().to_path_buf()).preflight(&PreflightRequest::default()).unwrap();
        assert!(report.checks.iter().any(|check| check.name == "isolation_enforced" && !check.ok));
    }

    #[test]
    fn a_harness_native_task_commits_in_its_clone_and_its_branch_comes_back() {
        let dir = tempfile::tempdir().unwrap();
        let (_, home, repo) = seed_repo(dir.path());
        let provider = HarnessNativeSandboxProvider::new(dir.path().join("worktrees"));
        let handle = provider.prepare(&task(repo.clone()), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
        let spec = ExecSpec {
            argv: vec!["sh".into(), "-c".into(), "echo x > x.txt && git add x.txt && git commit -qm x".into()],
            timeout: Duration::from_secs(10),
            ..Default::default()
        };
        assert_eq!(provider.exec(&handle, &spec).unwrap().exit_code, Some(0));
        let exported = provider.export_branch(&handle).unwrap();
        assert_eq!((exported.branch.as_str(), exported.commits), ("factory/t1", 1));
        let out = crate::factory::test_git::git(&repo, &home, &["rev-parse", "refs/heads/factory/t1"]);
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), exported.head);
        provider.teardown(&handle).unwrap();
    }
}
