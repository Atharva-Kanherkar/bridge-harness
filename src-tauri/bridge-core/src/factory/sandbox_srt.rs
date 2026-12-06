//! Plug-and-play OS guardrail sandbox backed by Anthropic's open-source
//! `@anthropic-ai/sandbox-runtime` (`srt`, Apache-2.0).
//!
//! Instead of hand-rolling Seatbelt profiles or bubblewrap invocations in
//! Bridge, this provider generates a per-task guardrail settings file and
//! delegates enforcement to `srt --settings <file> -- <cmd>`:
//! - **Filesystem:** writable only inside the task worktree, its temporary
//!   `HOME`, and `/tmp` (`/private/tmp` on macOS); sensitive host credential
//!   paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, etc.) are denied read.
//! - **Network:** in guardrail mode (default), public internet works (web
//!   search, docs, installs) while localhost/metadata targets are blocked. In
//!   strict allowlist mode, `EgressPolicy` host rules pass through to
//!   `network.allowedDomains`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use chrono::Utc;
use serde_json::{json, Value};

use super::egress::{EgressMode, EgressPolicy};
use super::sandbox::{
    collect_local_artifacts, git_version, host_path, prepare_worktree, remove_worktree, run_process, scrubbed_exec,
    validate_exec, CollectedArtifact, ExecOutput, ExecSpec, PreflightCheck, PreflightReport, PreflightRequest,
    ProcessOutput, Redactor, SandboxError, SandboxHandle, SandboxProvider, SandboxProviderKind, ScopedSecretGrant,
    TaskSpec, WorktreeCheckout, DEFAULT_EXEC_OUTPUT_BYTES,
};

/// Sensitive host paths blocked from reading inside an `srt` sandbox.
const DEFAULT_DENY_READ: &[&str] = &[
    "~/.ssh",
    "~/.aws",
    "~/.gnupg",
    "~/.kube",
    "~/.config/gh",
    "~/.netrc",
    "~/.npmrc",
    "~/.pypirc",
    "~/.docker/config.json",
];

/// Hostnames always denied in guardrail mode (loopback & cloud metadata).
const GUARDRAIL_DENY_DOMAINS: &[&str] = &[
    "localhost",
    "*.localhost",
    "metadata.google.internal",
    "metadata.goog",
];

/// Abstraction over invoking the `srt` CLI so unit tests run without needing
/// `@anthropic-ai/sandbox-runtime` installed on the machine.
pub trait SrtRunner: Send + Sync {
    /// Returns the `srt` version string if the binary is installed and runnable.
    fn version(&self) -> Option<String>;
    /// Runs `srt --settings <settings_path> -- <argv...>` in `workdir`.
    fn run(
        &self,
        settings_path: &Path,
        workdir: &Path,
        home: &Path,
        argv: &[String],
        env: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> Result<ProcessOutput, SandboxError>;
}

/// Invokes the real `srt` binary on `PATH` (or `BRIDGE_FACTORY_SRT_BIN`).
pub struct ProcessSrtRunner {
    binary: PathBuf,
}

impl ProcessSrtRunner {
    pub fn detect(read_env: impl Fn(&str) -> Option<String>) -> Option<Self> {
        if let Some(explicit) = read_env("BRIDGE_FACTORY_SRT_BIN").filter(|v| !v.trim().is_empty()) {
            let path = PathBuf::from(explicit);
            return path.is_file().then_some(Self { binary: path });
        }
        which::which("srt").ok().map(|binary| Self { binary })
    }
}

impl SrtRunner for ProcessSrtRunner {
    fn version(&self) -> Option<String> {
        let mut cmd = Command::new(&self.binary);
        cmd.arg("--version").env_clear().env("PATH", host_path());
        let out = run_process(cmd, None, Duration::from_secs(10), 16 * 1024).ok()?;
        if !out.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if text.is_empty() {
            Some("srt".into())
        } else {
            Some(text)
        }
    }

    fn run(
        &self,
        settings_path: &Path,
        workdir: &Path,
        home: &Path,
        argv: &[String],
        env: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> Result<ProcessOutput, SandboxError> {
        let mut cmd = Command::new(&self.binary);
        cmd.arg("--settings")
            .arg(settings_path)
            .arg("--")
            .args(argv)
            .current_dir(workdir)
            .env_clear()
            .env("PATH", host_path())
            .env("HOME", home)
            .env("LANG", "C.UTF-8")
            .env("GIT_TERMINAL_PROMPT", "0")
            .envs(env);
        run_process(cmd, None, timeout, DEFAULT_EXEC_OUTPUT_BYTES)
            .map_err(|error| SandboxError::Runtime(format!("srt could not run: {error}")))
    }
}

struct LiveSrtSandbox {
    checkout: WorktreeCheckout,
    settings_path: PathBuf,
}

/// Build the `@anthropic-ai/sandbox-runtime` JSON settings for a task.
pub fn render_srt_settings(worktree: &Path, home: &Path, egress: &EgressPolicy) -> Value {
    let worktree_str = worktree.canonicalize().unwrap_or_else(|_| worktree.to_path_buf()).to_string_lossy().to_string();
    let home_str = home.canonicalize().unwrap_or_else(|_| home.to_path_buf()).to_string_lossy().to_string();

    let mut allow_write = vec![worktree_str, home_str, "/tmp".to_string()];
    if cfg!(target_os = "macos") {
        allow_write.push("/private/tmp".to_string());
    }

    let (allowed_domains, denied_domains): (Vec<String>, Vec<String>) = match egress.mode() {
        EgressMode::Guardrail => (
            vec!["*".to_string()],
            GUARDRAIL_DENY_DOMAINS.iter().map(|d| (*d).to_string()).collect(),
        ),
        EgressMode::Allowlist => (
            egress.rules().iter().map(ToString::to_string).collect(),
            GUARDRAIL_DENY_DOMAINS.iter().map(|d| (*d).to_string()).collect(),
        ),
    };

    json!({
        "network": {
            "allowedDomains": allowed_domains,
            "deniedDomains": denied_domains,
            "allowLocalBinding": false,
            "allowAllUnixSockets": false
        },
        "filesystem": {
            "denyRead": DEFAULT_DENY_READ,
            "allowRead": [],
            "allowWrite": allow_write,
            "denyWrite": []
        }
    })
}

/// Factory sandbox provider powered by Anthropic's open-source `srt` CLI.
pub struct SandboxRuntimeProvider {
    root: PathBuf,
    runner: Option<Arc<dyn SrtRunner>>,
    live: Mutex<BTreeMap<String, LiveSrtSandbox>>,
}

impl SandboxRuntimeProvider {
    pub fn new(root: PathBuf, runner: Option<Arc<dyn SrtRunner>>) -> Self {
        Self { root, runner, live: Mutex::default() }
    }

    fn with_live<T>(
        &self,
        handle: &SandboxHandle,
        f: impl FnOnce(&LiveSrtSandbox) -> Result<T, SandboxError>,
    ) -> Result<T, SandboxError> {
        let live = self.live.lock().unwrap_or_else(PoisonError::into_inner);
        let sandbox = live.get(&handle.id).ok_or_else(|| SandboxError::NotFound(handle.id.clone()))?;
        f(sandbox)
    }

    pub fn live_ids(&self) -> Vec<String> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect()
    }
}

impl SandboxProvider for SandboxRuntimeProvider {
    fn kind(&self) -> SandboxProviderKind {
        SandboxProviderKind::SandboxRuntime
    }

    fn preflight(&self, _request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        let git_ok = git_version().is_some();
        let srt_version = self.runner.as_ref().and_then(|runner| runner.version());
        let srt_ok = srt_version.is_some();
        let checks = vec![
            PreflightCheck::new(
                "srt_found",
                srt_ok,
                srt_version.clone().unwrap_or_else(|| {
                    "srt was not found on PATH (install: npm i -g @anthropic-ai/sandbox-runtime)".to_string()
                }),
            ),
            PreflightCheck::new(
                "git_available",
                git_ok,
                if git_ok { "git is available".to_string() } else { "git was not found on PATH".to_string() },
            ),
        ];
        Ok(PreflightReport {
            kind: self.kind(),
            available: srt_ok && git_ok,
            engine: Some("srt".into()),
            version: srt_version,
            rootless: Some(true),
            vm_isolated: Some(false),
            egress_enforced: true,
            checks,
        })
    }

    fn prepare(&self, task: &TaskSpec, egress: &EgressPolicy, secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError> {
        if self.runner.is_none() {
            return Err(SandboxError::Unavailable {
                provider: "sandboxRuntime",
                reason: "srt is not installed (npm i -g @anthropic-ai/sandbox-runtime)".into(),
            });
        }
        if secrets.git_token.is_some() {
            return Err(SandboxError::invalid("token_not_allowed", "An srt sandbox never holds a Factory GitHub token."));
        }
        let (id, checkout) = prepare_worktree(&self.root, task, Redactor::default())?;
        let settings_path = self.root.join(format!("{id}.srt.json"));
        let settings = render_srt_settings(&checkout.worktree, &checkout.home, egress);
        let json = serde_json::to_vec_pretty(&settings).map_err(|error| SandboxError::Runtime(error.to_string()))?;
        if let Err(error) = std::fs::write(&settings_path, json) {
            remove_worktree(&checkout);
            return Err(SandboxError::Runtime(format!("could not write srt settings: {error}")));
        }
        self.live.lock().unwrap_or_else(PoisonError::into_inner).insert(
            id.clone(),
            LiveSrtSandbox { checkout, settings_path },
        );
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
        let runner = self.runner.as_ref().ok_or_else(|| SandboxError::Unavailable {
            provider: "sandboxRuntime",
            reason: "srt is not installed".into(),
        })?;
        self.with_live(handle, |sandbox| {
            let dir = spec
                .workdir
                .as_ref()
                .map_or_else(|| sandbox.checkout.worktree.clone(), |workdir| sandbox.checkout.worktree.join(workdir));
            let output = runner.run(&sandbox.settings_path, &dir, &sandbox.checkout.home, &spec.argv, &spec.env, spec.timeout)?;
            Ok(scrubbed_exec(output, &sandbox.checkout.redactor))
        })
    }

    fn collect_artifacts(&self, handle: &SandboxHandle, paths: &[String]) -> Result<Vec<CollectedArtifact>, SandboxError> {
        self.with_live(handle, |sandbox| collect_local_artifacts(&sandbox.checkout.worktree, paths, &sandbox.checkout.redactor))
    }

    fn teardown(&self, handle: &SandboxHandle) -> Result<(), SandboxError> {
        let Some(sandbox) = self.live.lock().unwrap_or_else(PoisonError::into_inner).remove(&handle.id) else {
            return Ok(());
        };
        let mut failures = remove_worktree(&sandbox.checkout);
        if sandbox.settings_path.exists() {
            if let Err(error) = std::fs::remove_file(&sandbox.settings_path) {
                failures.push(format!("remove {}: {error}", sandbox.settings_path.display()));
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(SandboxError::Teardown(failures))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::factory::git_tokens::{RepoSlug, TaskBranch};
    use crate::factory::test_git::seed_repo;

    struct FakeSrt {
        version: Option<String>,
        last_settings: Mutex<Option<Value>>,
        last_argv: Mutex<Vec<String>>,
    }

    impl FakeSrt {
        fn new(version: Option<&str>) -> Self {
            Self {
                version: version.map(ToOwned::to_owned),
                last_settings: Mutex::default(),
                last_argv: Mutex::default(),
            }
        }
    }

    impl SrtRunner for FakeSrt {
        fn version(&self) -> Option<String> {
            self.version.clone()
        }

        fn run(
            &self,
            settings_path: &Path,
            _workdir: &Path,
            _home: &Path,
            argv: &[String],
            _env: &BTreeMap<String, String>,
            _timeout: Duration,
        ) -> Result<ProcessOutput, SandboxError> {
            let raw = std::fs::read(settings_path).map_err(|e| SandboxError::Runtime(e.to_string()))?;
            let parsed: Value = serde_json::from_slice(&raw).map_err(|e| SandboxError::Runtime(e.to_string()))?;
            *self.last_settings.lock().unwrap() = Some(parsed);
            *self.last_argv.lock().unwrap() = argv.to_vec();
            Ok(ProcessOutput {
                status: Some(0),
                stdout: b"ok ghp_012345678901234567890123456789012345".to_vec(),
                stderr: Vec::new(),
                timed_out: false,
                truncated: false,
            })
        }
    }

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
    fn srt_preflight_unavailable_when_missing() {
        let dir = tempfile::tempdir().unwrap();
        let provider = SandboxRuntimeProvider::new(dir.path().to_path_buf(), None);
        let report = provider.preflight(&PreflightRequest::default()).unwrap();
        assert_eq!(report.kind, SandboxProviderKind::SandboxRuntime);
        assert!(!report.available);
        assert!(report.egress_enforced);
        assert!(report.checks.iter().any(|c| c.name == "srt_found" && !c.ok));
    }

    #[test]
    fn srt_guardrail_settings_and_exec_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let (_, _, repo) = seed_repo(dir.path());
        let runner = Arc::new(FakeSrt::new(Some("0.1.2")));
        let provider = SandboxRuntimeProvider::new(dir.path().join("worktrees"), Some(runner.clone()));

        let report = provider.preflight(&PreflightRequest::default()).unwrap();
        assert!(report.available);
        assert_eq!(report.version.as_deref(), Some("0.1.2"));

        let handle = provider.prepare(&task(repo), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
        let out = provider
            .exec(&handle, &ExecSpec { argv: vec!["echo".into(), "hi".into()], timeout: Duration::from_secs(5), ..Default::default() })
            .unwrap();
        assert_eq!(out.exit_code, Some(0));
        assert!(!out.stdout.contains("ghp_012345678901234567890123456789012345"));
        assert!(out.redactions >= 1);

        let settings = runner.last_settings.lock().unwrap().clone().unwrap();
        assert_eq!(settings["network"]["allowedDomains"], json!(["*"]));
        assert!(settings["network"]["deniedDomains"].as_array().unwrap().contains(&json!("localhost")));
        assert!(settings["filesystem"]["denyRead"].as_array().unwrap().contains(&json!("~/.ssh")));
        assert_eq!(*runner.last_argv.lock().unwrap(), vec!["echo", "hi"]);

        provider.teardown(&handle).unwrap();
        assert!(!dir.path().join("worktrees").join(format!("{}.srt.json", handle.id)).exists());
        provider.teardown(&handle).unwrap();
    }

    #[test]
    fn srt_allowlist_policy_passes_declared_rules() {
        let dir = tempfile::tempdir().unwrap();
        let policy = EgressPolicy::parse(&["registry.npmjs.org".into(), "*.github.com:443".into()], &[]).unwrap();
        let settings = render_srt_settings(dir.path(), dir.path(), &policy);
        let allowed = settings["network"]["allowedDomains"].as_array().unwrap();
        assert!(allowed.contains(&json!("registry.npmjs.org:443")));
        assert!(allowed.contains(&json!("*.github.com:443")));
    }
}
