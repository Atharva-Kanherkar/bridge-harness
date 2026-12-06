//! The isolated sandbox that needs no Docker and no cloud account:
//! Anthropic's open-source `@anthropic-ai/sandbox-runtime` (`srt`), which
//! wraps a command in macOS Seatbelt or Linux bubblewrap and routes its
//! network through a filtering proxy.
//!
//! What a task gets:
//! - **Its own clone.** A private `git clone --shared` (see
//!   [`prepare_clone`]), so the task can commit without writing a byte of
//!   the source repository. [`SandboxProvider::export_branch`] copies the
//!   task branch back; Bridge pushes it, the sandbox never holds a token.
//! - **Writes** only inside that clone, its own `HOME`, and `/tmp`. The
//!   clone's `.git/config`, `.git/hooks` and alternates stay read-only, so
//!   nothing the task writes runs, or is read, when the host later fetches
//!   from the clone.
//! - **Reads** everywhere except the host's credential stores, shell
//!   history, browser and mail data, the coding agents' own logins, and
//!   Bridge's data directory. The paths are absolute: srt expands `~` from
//!   the sandbox's `HOME`, which is not the person's home.
//! - **Network** by [`EgressMode`]: in guardrail mode the public internet,
//!   and never loopback, private, link-local or metadata destinations; in
//!   allowlist mode only the policy's host rules. srt's CLI cannot express
//!   guardrail mode (its allow list refuses `*`), so commands run through
//!   `srt_run.mjs`, which drives srt as a library with an ask callback.
//!
//! Requirements on the host: Node 18+ and the `srt` package
//! (`npm install -g @anthropic-ai/sandbox-runtime`), plus bubblewrap and
//! socat on Linux. [`SandboxRuntimeProvider::preflight`] runs a real command
//! through the sandbox, so "available" means it works.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use chrono::Utc;
use serde_json::{json, Value};

use super::egress::{EgressMode, EgressPolicy};
use super::sandbox::{
    collect_local_artifacts, export_clone_branch, git_version, host_path, prepare_clone, remove_clone, run_process, scrubbed_exec,
    validate_exec, CollectedArtifact, ExecOutput, ExecSpec, ExportedBranch, PreflightCheck, PreflightReport, PreflightRequest,
    ProcessOutput, Redactor, SandboxError, SandboxHandle, SandboxProvider, SandboxProviderKind, ScopedSecretGrant, TaskSpec,
    WorktreeCheckout, DEFAULT_EXEC_OUTPUT_BYTES,
};

/// The runner script, embedded so a Bridge build always carries the one it
/// was tested with.
pub const SRT_RUN_SCRIPT: &str = include_str!("srt_run.mjs");
const SRT_PACKAGE: &str = "@anthropic-ai/sandbox-runtime";
/// The wrapper's own failure status (bad settings, srt missing).
pub const SRT_SETUP_FAILED: i32 = 125;

/// Paths under the person's real home that a sandboxed task may never read:
/// credentials, the coding agents' logins, shell history, browser, mail and
/// keychain data.
pub const HOME_DENY_READ: &[&str] = &[
    // Keys and cloud credentials.
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".config/gcloud",
    ".kube",
    ".docker",
    ".oci",
    ".terraform.d",
    ".vault-token",
    ".password-store",
    ".config/op",
    // Git, GitHub and package registry tokens.
    ".config/gh",
    ".git-credentials",
    ".config/git/credentials",
    ".netrc",
    ".npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    ".pypirc",
    ".gem/credentials",
    ".cargo/credentials",
    ".cargo/credentials.toml",
    ".m2/settings.xml",
    ".gradle/gradle.properties",
    ".composer/auth.json",
    // Coding agents' own logins and history.
    ".codex",
    ".claude",
    ".claude.json",
    ".config/claude",
    ".config/opencode",
    ".local/share/opencode",
    ".cursor",
    ".gemini",
    ".config/github-copilot",
    // Shell and REPL history.
    ".bash_history",
    ".zsh_history",
    ".zsh_sessions",
    ".local/share/fish",
    ".python_history",
    ".node_repl_history",
    ".psql_history",
    ".mysql_history",
    ".sqlite_history",
    // Keychains, browsers and mail.
    ".local/share/keyrings",
    ".mozilla",
    ".config/google-chrome",
    ".config/chromium",
    "Library/Keychains",
    "Library/Cookies",
    "Library/Safari",
    "Library/Mail",
    "Library/Messages",
    "Library/Application Support/Google/Chrome",
    "Library/Application Support/BraveSoftware",
    "Library/Application Support/Arc",
    "Library/Application Support/Firefox",
    "Library/Application Support/Microsoft Edge",
];

/// Names that always resolve somewhere local. srt also refuses any name
/// that resolves to a local address; listing them gives a clearer refusal.
const DENIED_NAMES: &[&str] = &["localhost", "metadata.google.internal", "metadata.goog"];

/// The system's PEM root bundle, handed to sandboxed commands on macOS.
const MACOS_CA_BUNDLE: Option<&str> = if cfg!(target_os = "macos") { Some("/etc/ssl/cert.pem") } else { None };

/// One sandboxed command.
pub struct SrtCommand<'a> {
    pub script: &'a Path,
    pub settings: &'a Path,
    pub mode: EgressMode,
    /// Private networks the org opened, as CIDRs.
    pub open_cidrs: &'a [String],
    pub workdir: &'a Path,
    pub home: &'a Path,
    pub argv: &'a [String],
    pub env: &'a BTreeMap<String, String>,
    pub timeout: Duration,
}

/// Runs the wrapper, so tests run without srt or Node installed.
pub trait SrtRunner: Send + Sync {
    /// The installed sandbox-runtime version.
    fn version(&self) -> Option<String>;
    /// Validates a settings file the way srt will.
    fn check(&self, script: &Path, settings: &Path) -> Result<(), String>;
    fn run(&self, command: &SrtCommand<'_>) -> Result<ProcessOutput, SandboxError>;
}

/// The real runner: `node srt_run.mjs <package> <settings> <mode> -- argv`.
pub struct ProcessSrtRunner {
    node: PathBuf,
    package_dir: PathBuf,
    version: String,
}

impl ProcessSrtRunner {
    /// Finds `srt` (`BRIDGE_FACTORY_SRT_BIN`, else `PATH`), the package it
    /// belongs to, and `node` (`BRIDGE_FACTORY_NODE_BIN`, else `PATH`).
    pub fn detect(read_env: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let bin = match read_env("BRIDGE_FACTORY_SRT_BIN").filter(|value| !value.trim().is_empty()) {
            Some(explicit) => PathBuf::from(explicit),
            None => which::which("srt").map_err(|_| "srt is not on PATH".to_string())?,
        };
        let (package_dir, version) = package_of(&bin).ok_or_else(|| format!("{} is not part of {SRT_PACKAGE}", bin.display()))?;
        let node = match read_env("BRIDGE_FACTORY_NODE_BIN").filter(|value| !value.trim().is_empty()) {
            Some(explicit) => PathBuf::from(explicit),
            None => which::which("node").map_err(|_| "node is not on PATH; srt needs Node 18 or later".to_string())?,
        };
        if !node.is_file() {
            return Err(format!("{} is not a file", node.display()));
        }
        Ok(Self { node, package_dir, version })
    }

    fn command(&self, script: &Path, settings: &Path) -> Command {
        let mut command = Command::new(&self.node);
        command.arg(script).arg(&self.package_dir).arg(settings);
        command
    }
}

/// The sandbox-runtime package an `srt` executable belongs to, and its
/// version. npm installs `srt` as a link to `<package>/dist/cli.js`.
pub fn package_of(bin: &Path) -> Option<(PathBuf, String)> {
    let resolved = bin.canonicalize().ok()?;
    for dir in resolved.ancestors().skip(1).take(4) {
        let Ok(raw) = std::fs::read(dir.join("package.json")) else { continue };
        let Ok(manifest) = serde_json::from_slice::<Value>(&raw) else { continue };
        if manifest.get("name").and_then(Value::as_str) == Some(SRT_PACKAGE) {
            let version = manifest.get("version").and_then(Value::as_str).unwrap_or("unknown").to_string();
            return Some((dir.to_path_buf(), version));
        }
    }
    None
}

impl SrtRunner for ProcessSrtRunner {
    fn version(&self) -> Option<String> {
        Some(self.version.clone())
    }

    fn check(&self, script: &Path, settings: &Path) -> Result<(), String> {
        let mut command = self.command(script, settings);
        command.arg("check").env_clear().env("PATH", host_path());
        let out = run_process(command, None, Duration::from_secs(30), 64 * 1024).map_err(|error| format!("node could not run: {error}"))?;
        if out.success() {
            Ok(())
        } else {
            Err(out.stderr_text().trim().trim_start_matches("bridge-srt: ").to_string())
        }
    }

    fn run(&self, spec: &SrtCommand<'_>) -> Result<ProcessOutput, SandboxError> {
        let mut command = self.command(spec.script, spec.settings);
        let mode = match spec.mode {
            EgressMode::Guardrail => "guardrail",
            EgressMode::Allowlist => "allowlist",
        };
        // srt puts its proxy sockets under the wrapper's TMPDIR, and a Unix
        // socket path is capped at 104 bytes on macOS: the wrapper keeps the
        // short `/tmp`, and only the sandboxed command gets the task's own.
        let task_tmp = format!("TMPDIR={}", spec.home.join("tmp").display());
        command
            .arg(mode)
            .arg("--")
            .args(["/usr/bin/env", task_tmp.as_str()])
            .args(spec.argv)
            .current_dir(spec.workdir)
            .env_clear()
            .env("PATH", host_path())
            .env("HOME", spec.home)
            .env("TMPDIR", "/tmp")
            .env("LANG", "C.UTF-8")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("BRIDGE_SRT_OPEN_CIDRS", spec.open_cidrs.join(","));
        // Seatbelt blocks macOS's trust daemon (srt keeps it closed: trustd
        // fetches certificate URLs itself, outside the proxy), so tools that
        // verify TLS through Security.framework, Codex among them, fail
        // every HTTPS request. A file bundle works for them and for curl,
        // git, Python and Node alike.
        if let Some(bundle) = MACOS_CA_BUNDLE.filter(|path| Path::new(path).is_file()) {
            command.env("SSL_CERT_FILE", bundle);
        }
        command.envs(spec.env);
        run_process(command, None, spec.timeout, DEFAULT_EXEC_OUTPUT_BYTES)
            .map_err(|error| SandboxError::Runtime(format!("the srt runner could not start: {error}")))
    }
}

/// The person's real home, read once from the Bridge process.
fn real_home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from).filter(|home| home.is_absolute())
}

fn canonical(path: &Path) -> String {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf()).to_string_lossy().to_string()
}

/// The srt settings for one task.
///
/// `real_home` anchors the credential denies; `protected` adds directories
/// such as Bridge's data directory. The task's own clone and home, and the
/// object stores its clone borrows from (`objects/info/alternates`), are
/// re-opened with `allowRead`, which wins over `denyRead`, in case they sit
/// under a protected directory.
pub fn render_srt_settings(clone: &Path, home: &Path, egress: &EgressPolicy, real_home: Option<&Path>, protected: &[PathBuf]) -> Value {
    let clone_str = canonical(clone);
    let home_str = canonical(home);
    let mut allow_read = vec![clone_str.clone(), home_str.clone()];
    allow_read.extend(borrowed_objects(clone).iter().map(|dir| canonical(dir)));

    let mut deny_read: Vec<String> = Vec::new();
    if let Some(real_home) = real_home {
        let real_home = canonical(real_home);
        deny_read.extend(HOME_DENY_READ.iter().map(|rel| format!("{real_home}/{rel}")));
    }
    deny_read.extend(protected.iter().map(|dir| canonical(dir)));

    let mut allow_write = vec![clone_str.clone(), home_str.clone(), "/tmp".to_string()];
    if cfg!(target_os = "macos") {
        allow_write.push("/private/tmp".to_string());
    }

    let allowed_domains: Vec<String> = match egress.mode() {
        // Undecided names go to the runner's ask callback, which opens
        // public destinations: srt has no allow-all entry.
        EgressMode::Guardrail => Vec::new(),
        EgressMode::Allowlist => egress.rules().iter().map(ToString::to_string).collect(),
    };

    json!({
        "network": {
            "allowedDomains": allowed_domains,
            "deniedDomains": DENIED_NAMES,
            "allowLocalBinding": false,
            "allowAllUnixSockets": false
        },
        "filesystem": {
            "denyRead": deny_read,
            "allowRead": allow_read,
            "allowWrite": allow_write,
            // Nothing the task writes may change what the host runs or reads
            // when it later fetches the branch out of the clone.
            "denyWrite": [
                format!("{clone_str}/.git/config"),
                format!("{clone_str}/.git/hooks"),
                format!("{clone_str}/.git/objects/info/alternates")
            ]
        }
    })
}

/// The object directories a `--shared` clone reads through.
fn borrowed_objects(clone: &Path) -> Vec<PathBuf> {
    let Ok(listed) = std::fs::read_to_string(clone.join(".git/objects/info/alternates")) else { return Vec::new() };
    listed
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| if Path::new(line).is_absolute() { PathBuf::from(line) } else { clone.join(".git/objects").join(line) })
        .collect()
}

struct LiveSrtSandbox {
    checkout: WorktreeCheckout,
    settings_path: PathBuf,
    mode: EgressMode,
    open_cidrs: Vec<String>,
}

/// Factory sandbox provider powered by `@anthropic-ai/sandbox-runtime`.
pub struct SandboxRuntimeProvider {
    root: PathBuf,
    runner: Result<Arc<dyn SrtRunner>, String>,
    /// Directories no task may read, such as Bridge's data directory.
    protected: Vec<PathBuf>,
    real_home: Option<PathBuf>,
    live: Mutex<BTreeMap<String, LiveSrtSandbox>>,
}

impl SandboxRuntimeProvider {
    /// `runner` is the detected srt, or why none was found.
    pub fn new(root: PathBuf, runner: Result<Arc<dyn SrtRunner>, String>, protected: Vec<PathBuf>) -> Self {
        Self { root, runner, protected, real_home: real_home(), live: Mutex::default() }
    }

    /// Anchors the credential denies at `home` instead of `$HOME` (tests).
    pub fn with_real_home(mut self, home: Option<PathBuf>) -> Self {
        self.real_home = home;
        self
    }

    fn runner(&self) -> Result<&Arc<dyn SrtRunner>, SandboxError> {
        self.runner.as_ref().map_err(|reason| SandboxError::Unavailable { provider: "sandboxRuntime", reason: reason.clone() })
    }

    /// The runner script, written beside the settings files where no
    /// sandbox may write.
    fn script(&self) -> Result<PathBuf, SandboxError> {
        let path = self.root.join("srt_run.mjs");
        if std::fs::read_to_string(&path).ok().as_deref() != Some(SRT_RUN_SCRIPT) {
            std::fs::create_dir_all(&self.root).map_err(|error| SandboxError::Runtime(error.to_string()))?;
            std::fs::write(&path, SRT_RUN_SCRIPT).map_err(|error| SandboxError::Runtime(format!("could not write the srt runner: {error}")))?;
        }
        Ok(path)
    }

    fn with_live<T>(&self, handle: &SandboxHandle, f: impl FnOnce(&LiveSrtSandbox) -> Result<T, SandboxError>) -> Result<T, SandboxError> {
        let live = self.live.lock().unwrap_or_else(PoisonError::into_inner);
        let sandbox = live.get(&handle.id).ok_or_else(|| SandboxError::NotFound(handle.id.clone()))?;
        f(sandbox)
    }

    pub fn live_ids(&self) -> Vec<String> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect()
    }

    /// Runs `true` through a throwaway sandbox: Seatbelt or bubblewrap,
    /// the proxy and Node all have to work for this to pass.
    fn probe(&self, runner: &dyn SrtRunner) -> Result<(), String> {
        let script = self.script().map_err(|error| error.to_string())?;
        let dir = self.root.join(".probe");
        let home = dir.join("home");
        std::fs::create_dir_all(home.join("tmp")).map_err(|error| error.to_string())?;
        let settings = dir.join("settings.json");
        let rendered = render_srt_settings(&dir, &home, &EgressPolicy::deny_all(), self.real_home.as_deref(), &self.protected);
        std::fs::write(&settings, rendered.to_string()).map_err(|error| error.to_string())?;
        let out = runner
            .run(&SrtCommand {
                script: &script,
                settings: &settings,
                mode: EgressMode::Allowlist,
                open_cidrs: &[],
                workdir: &dir,
                home: &home,
                argv: &["true".to_string()],
                env: &BTreeMap::new(),
                timeout: Duration::from_secs(30),
            })
            .map_err(|error| error.to_string())?;
        if out.success() {
            Ok(())
        } else {
            let detail = out.stderr_text();
            Err(format!("a test command failed in the sandbox: {}", detail.trim().trim_start_matches("bridge-srt: ")))
        }
    }
}

impl SandboxProvider for SandboxRuntimeProvider {
    fn kind(&self) -> SandboxProviderKind {
        SandboxProviderKind::SandboxRuntime
    }

    fn preflight(&self, _request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        let git = git_version();
        let mut checks = Vec::new();
        let (version, runs) = match &self.runner {
            Err(reason) => {
                checks.push(PreflightCheck::new(
                    "srt_found",
                    false,
                    format!("{reason}. Install it with `npm install -g {SRT_PACKAGE}` (Node 18+; on Linux also bubblewrap and socat)."),
                ));
                (None, false)
            }
            Ok(runner) => {
                let version = runner.version();
                checks.push(PreflightCheck::new("srt_found", true, format!("{SRT_PACKAGE} {}", version.as_deref().unwrap_or("unknown"))));
                let probe = self.probe(runner.as_ref());
                checks.push(PreflightCheck::new(
                    "srt_runs",
                    probe.is_ok(),
                    probe.clone().err().unwrap_or_else(|| "a test command ran inside the sandbox".into()),
                ));
                (version, probe.is_ok())
            }
        };
        checks.push(PreflightCheck::new("git_available", git.is_some(), git.clone().unwrap_or_else(|| "git was not found on PATH".into())));
        Ok(PreflightReport {
            kind: self.kind(),
            available: runs && git.is_some(),
            engine: Some("srt".into()),
            version,
            rootless: Some(true),
            vm_isolated: Some(false),
            egress_enforced: true,
            checks,
        })
    }

    fn prepare(&self, task: &TaskSpec, egress: &EgressPolicy, secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError> {
        let runner = self.runner()?;
        if secrets.git_token.is_some() {
            return Err(SandboxError::invalid("token_not_allowed", "An srt sandbox never holds a Factory GitHub token."));
        }
        let script = self.script()?;
        let (id, checkout) = prepare_clone(&self.root, task, Redactor::default())?;
        let settings_path = self.root.join(format!("{id}.srt.json"));
        let rendered = render_srt_settings(&checkout.worktree, &checkout.home, egress, self.real_home.as_deref(), &self.protected);
        let written = serde_json::to_vec_pretty(&rendered)
            .map_err(|error| SandboxError::Runtime(error.to_string()))
            .and_then(|json| std::fs::write(&settings_path, json).map_err(|error| SandboxError::Runtime(format!("could not write srt settings: {error}"))))
            // A settings file srt refuses would fail every command later.
            .and_then(|()| runner.check(&script, &settings_path).map_err(|reason| SandboxError::invalid("invalid_sandbox_settings", reason)));
        if let Err(error) = written {
            remove_clone(&checkout);
            std::fs::remove_file(&settings_path).ok();
            return Err(error);
        }
        let open_cidrs = egress.private_networks().iter().map(ToString::to_string).collect();
        self.live
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(id.clone(), LiveSrtSandbox { checkout, settings_path, mode: egress.mode(), open_cidrs });
        Ok(SandboxHandle { id, kind: self.kind(), run_id: task.run_id.clone(), task_id: task.task_id.clone(), sandbox_digest: None, created_at: Utc::now() })
    }

    fn exec(&self, handle: &SandboxHandle, spec: &ExecSpec) -> Result<ExecOutput, SandboxError> {
        validate_exec(spec)?;
        let runner = self.runner()?;
        let script = self.script()?;
        self.with_live(handle, |sandbox| {
            let dir = spec.workdir.as_ref().map_or_else(|| sandbox.checkout.worktree.clone(), |workdir| sandbox.checkout.worktree.join(workdir));
            let output = runner.run(&SrtCommand {
                script: &script,
                settings: &sandbox.settings_path,
                mode: sandbox.mode,
                open_cidrs: &sandbox.open_cidrs,
                workdir: &dir,
                home: &sandbox.checkout.home,
                argv: &spec.argv,
                env: &spec.env,
                timeout: spec.timeout,
            })?;
            Ok(scrubbed_exec(output, &sandbox.checkout.redactor))
        })
    }

    fn collect_artifacts(&self, handle: &SandboxHandle, paths: &[String]) -> Result<Vec<CollectedArtifact>, SandboxError> {
        self.with_live(handle, |sandbox| collect_local_artifacts(&sandbox.checkout.worktree, paths, &sandbox.checkout.redactor))
    }

    fn export_branch(&self, handle: &SandboxHandle) -> Result<ExportedBranch, SandboxError> {
        self.with_live(handle, |sandbox| export_clone_branch(&sandbox.checkout))
    }

    fn teardown(&self, handle: &SandboxHandle) -> Result<(), SandboxError> {
        let Some(sandbox) = self.live.lock().unwrap_or_else(PoisonError::into_inner).remove(&handle.id) else {
            return Ok(());
        };
        let mut failures = remove_clone(&sandbox.checkout);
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
#[path = "sandbox_srt_tests.rs"]
mod tests;
