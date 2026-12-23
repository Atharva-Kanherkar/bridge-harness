//! Where a Factory task runs: the sandbox contract, the local worktree
//! provider, and the git and scrubbing helpers the providers share.
//!
//! A [`SandboxProvider`] prepares a task, runs commands in it, hands back
//! artifacts and the task branch, and tears it down. Auto mode
//! (`sandbox_service`) picks the first that is available and admitted:
//! - `sandbox_container`: a rootless container with no host mounts and no
//!   route out except Bridge's egress proxy; pushes through the git gateway.
//! - `sandbox_e2b`: an E2B microVM, seeded and drained with git bundles.
//! - [`LocalWorktreeSandboxProvider`]: a plain worktree, by explicit choice,
//!   for a person's own L0 and L1 runs.
//!
//! No GitHub token enters an E2B sandbox: its task branch comes back through
//! [`SandboxProvider::export_branch`] and Bridge pushes it.
//!
//! Everything a sandbox returns (exec output, artifacts) is scrubbed: the
//! sandbox's own pass and any token Bridge holds for it are replaced, then
//! `secret_interception` runs over text. Providers never write to the
//! database; the task runner records what they did.

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use ring::digest::{Context as Sha256Context, SHA256};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::json;
use zeroize::Zeroizing;

pub use bridge_protocol::messages::{
    AutoResourceRequest, FactorySandboxProvider as SandboxProviderKind, GpuKind, GpuRequest, SandboxCapabilities,
    DEFAULT_AUTO_CPUS, DEFAULT_AUTO_DISK_GIB, DEFAULT_AUTO_MEMORY_MIB,
};

use super::canonical::{canonical_json, sha256_hex};
use super::egress::{EgressPolicy, HostRule};
use super::git_tokens::{EphemeralToken, RepoSlug, TaskBranch};

/// The workspace path inside a container.
pub const WORKSPACE: &str = "/workspace";
pub const MAX_ARTIFACT_FILE_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_ARTIFACT_CALL_BYTES: u64 = 200 * 1024 * 1024;
pub const MAX_ARTIFACT_PATHS: usize = 64;
const MAX_ARGS: usize = 256;
const MAX_ARG_BYTES: usize = 32 * 1024;
const MAX_ENV: usize = 64;
const MAX_LOCKFILES: usize = 32;
const MAX_LOCKFILE_BYTES: usize = 16 * 1024 * 1024;
const MAX_PATH_CHARS: usize = 1024;
/// Exec output kept per stream; the rest is dropped and flagged.
pub const DEFAULT_EXEC_OUTPUT_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SandboxError {
    /// The request itself is wrong. `code` is stable.
    #[error("{message}")]
    Invalid { code: &'static str, message: String },
    #[error("The {provider} sandbox provider is not available: {reason}")]
    Unavailable { provider: &'static str, reason: String },
    #[error("The container runtime failed: {0}")]
    Runtime(String),
    #[error("No live sandbox has the id {0}.")]
    NotFound(String),
    #[error("Teardown left something behind: {}", .0.join("; "))]
    Teardown(Vec<String>),
    #[error("{0}")]
    Unsupported(&'static str),
}

impl SandboxError {
    pub fn invalid(code: &'static str, message: impl Into<String>) -> Self {
        Self::Invalid { code, message: message.into() }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid { code, .. } => code,
            Self::Unavailable { .. } => "provider_unavailable",
            Self::Runtime(_) => "runtime_failed",
            Self::NotFound(_) => "sandbox_not_found",
            Self::Teardown(_) => "teardown_incomplete",
            Self::Unsupported(_) => "unsupported",
        }
    }
}

// ---------------------------------------------------------------------------
// Snapshots

/// One file the install step depends on, read from the repository at the
/// task's base.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lockfile {
    pub path: String,
    pub contents: Vec<u8>,
}

/// How to build a dependency snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotRecipe {
    /// `name@sha256:<64 hex>`. A tag alone is refused: it can move.
    pub base_image: String,
    pub lockfiles: Vec<Lockfile>,
    /// The install command, as an argv.
    pub install: Vec<String>,
    /// Host rules the install may reach (package registries).
    pub registries: Vec<String>,
}

/// What a snapshot is cached by. The issue's key is
/// `(repo_id, lockfile_digest, base_image_digest)`; the owner joins it
/// because a snapshot holds private dependencies, and the recipe digest
/// because a changed install command must rebuild.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SnapshotKey {
    pub owner_id: String,
    pub repo_id: String,
    pub lockfile_digest: String,
    pub base_image_digest: String,
    pub recipe_digest: String,
}

impl SnapshotKey {
    /// SHA-256 of the key's canonical JSON.
    pub fn digest(&self) -> String {
        let value = json!({
            "schema": 1,
            "ownerId": self.owner_id,
            "repoId": self.repo_id,
            "lockfileDigest": self.lockfile_digest,
            "baseImageDigest": self.base_image_digest,
            "recipeDigest": self.recipe_digest,
        });
        sha256_hex(canonical_json(&value).as_bytes())
    }

    /// The image tag the snapshot is stored under.
    pub fn tag(&self) -> String {
        format!("bridge-factory-snapshot:{}", &self.digest()[..32])
    }
}

/// `sha256:<64 lowercase hex>` from `name@sha256:...`.
pub fn pinned_digest(image: &str) -> Option<&str> {
    let (name, digest) = image.rsplit_once('@')?;
    let hex = digest.strip_prefix("sha256:")?;
    let valid_name = !name.is_empty()
        && name.len() <= 255
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-/:".contains(&b));
    (valid_name && hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))).then_some(digest)
}

/// A relative path that stays inside its root: no `..`, no root, no empty or
/// `.` components, no NUL.
pub fn is_contained_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= MAX_PATH_CHARS
        && !path.contains('\0')
        && !path.contains('\\')
        && Path::new(path).components().all(|part| matches!(part, Component::Normal(_)))
        && !path.split('/').any(|part| part.is_empty() || part == ".")
}

impl SnapshotRecipe {
    pub fn validate(&self) -> Result<(), SandboxError> {
        if pinned_digest(&self.base_image).is_none() {
            return Err(SandboxError::invalid(
                "unpinned_base_image",
                format!("The base image `{}` must be pinned as name@sha256:<digest>.", self.base_image),
            ));
        }
        if self.lockfiles.is_empty() || self.lockfiles.len() > MAX_LOCKFILES {
            return Err(SandboxError::invalid("invalid_lockfiles", format!("A snapshot needs 1 to {MAX_LOCKFILES} lockfiles.")));
        }
        let mut seen = std::collections::BTreeSet::new();
        for lockfile in &self.lockfiles {
            if !is_contained_path(&lockfile.path) || !seen.insert(lockfile.path.as_str()) {
                return Err(SandboxError::invalid("invalid_lockfiles", format!("`{}` is not a unique relative path.", lockfile.path)));
            }
            if lockfile.contents.len() > MAX_LOCKFILE_BYTES {
                return Err(SandboxError::invalid("invalid_lockfiles", format!("`{}` is larger than 16 MiB.", lockfile.path)));
            }
        }
        validate_argv(&self.install)?;
        for rule in &self.registries {
            HostRule::parse(rule).map_err(|error| SandboxError::invalid(error.code(), error.to_string()))?;
        }
        Ok(())
    }

    /// SHA-256 over the lockfiles, sorted by path: each path and the digest
    /// of its contents.
    pub fn lockfile_digest(&self) -> String {
        let mut files: Vec<_> = self.lockfiles.iter().map(|file| (file.path.as_str(), sha256_hex(&file.contents))).collect();
        files.sort();
        let value = json!(files.iter().map(|(path, digest)| json!([path, digest])).collect::<Vec<_>>());
        sha256_hex(canonical_json(&value).as_bytes())
    }

    /// SHA-256 over the install argv and the sorted registries.
    pub fn recipe_digest(&self) -> String {
        let mut registries = self.registries.clone();
        registries.sort();
        sha256_hex(canonical_json(&json!({"install": self.install, "registries": registries})).as_bytes())
    }

    pub fn key(&self, owner_id: &str, repo_id: &str) -> SnapshotKey {
        SnapshotKey {
            owner_id: owner_id.to_string(),
            repo_id: repo_id.to_string(),
            lockfile_digest: self.lockfile_digest(),
            base_image_digest: pinned_digest(&self.base_image).unwrap_or_default().to_string(),
            recipe_digest: self.recipe_digest(),
        }
    }

    pub fn egress(&self) -> Result<EgressPolicy, SandboxError> {
        EgressPolicy::parse(&self.registries, &[]).map_err(|error| SandboxError::invalid(error.code(), error.to_string()))
    }
}

/// A built (or found) snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotHandle {
    pub key_digest: String,
    /// The image tag.
    pub image: String,
    /// The image id (`sha256:...`): the `sandbox_digest` an attestation names.
    pub image_id: String,
    /// Whether the cache already had it.
    pub hit: bool,
}

// ---------------------------------------------------------------------------
// The contract

#[derive(Debug, Clone, Default)]
pub struct PreflightRequest {
    /// Also check the images a sandbox needs are present locally.
    pub check_images: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreflightCheck {
    pub name: &'static str,
    pub ok: bool,
    pub detail: String,
}

impl PreflightCheck {
    pub fn new(name: &'static str, ok: bool, detail: impl Into<String>) -> Self {
        Self { name, ok, detail: detail.into() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreflightReport {
    pub kind: SandboxProviderKind,
    pub available: bool,
    pub engine: Option<String>,
    pub version: Option<String>,
    pub rootless: Option<bool>,
    pub vm_isolated: Option<bool>,
    /// Whether the provider can hold a task to its egress policy at all.
    pub egress_enforced: bool,
    pub checks: Vec<PreflightCheck>,
    /// Resource ceiling advertised by the provider during preflight.
    pub capabilities: SandboxCapabilities,
}

/// The task a sandbox is for.
#[derive(Debug, Clone)]
pub struct TaskSpec {
    pub owner_id: String,
    pub org_id: Option<String>,
    pub run_id: String,
    pub task_id: String,
    pub repo: RepoSlug,
    /// The branch or commit to start from.
    pub base_ref: String,
    pub branch: TaskBranch,
    /// The container provider boots from this snapshot.
    pub snapshot: Option<SnapshotHandle>,
    /// The local worktree provider branches off this repository.
    pub local_repo: Option<PathBuf>,
    /// Optional compute and wall-clock limits applied by supporting providers.
    pub resources: Option<AutoResourceRequest>,
}

/// Secrets a sandbox's calls may use. None of them enters the sandbox.
#[derive(Default, Clone)]
pub struct ScopedSecretGrant {
    /// The repository token the git gateway adds upstream. Revoked at
    /// teardown.
    pub git_token: Option<Arc<EphemeralToken>>,
    /// Secrets the sandbox's commands may use without holding them, such as
    /// a model API key. Only a provider that swaps the value in outside the
    /// sandbox accepts these; the rest refuse them.
    pub injected: Vec<InjectedSecret>,
}

/// A secret the sandbox sees only as a placeholder under `env`. The provider
/// substitutes `value` on requests to `hosts`, outside the sandbox, and
/// refuses the placeholder anywhere else.
#[derive(Clone)]
pub struct InjectedSecret {
    pub env: String,
    pub value: Zeroizing<String>,
    /// Hostnames or `*.` wildcards, without ports.
    pub hosts: Vec<String>,
    /// Custom placeholder shown inside the sandbox (`None` lets the provider pick).
    pub placeholder: Option<String>,
}

impl std::fmt::Debug for InjectedSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InjectedSecret")
            .field("env", &self.env)
            .field("value", &REDACTED)
            .field("hosts", &self.hosts)
            .field("placeholder", &self.placeholder)
            .finish()
    }
}

/// Name prefixes an injected secret may not use.
const RESERVED_SECRET_PREFIXES: [&str; 14] =
    ["GIT_", "BRIDGE_", "MSB_", "SSL_", "NODE_", "DOCKER_", "LD_", "DYLD_", "RUST_", "OPENSSL_", "XDG_", "KRUN_", "LIBKRUN_", "MALLOC_"];
/// Names that steer the process carrying an injected secret on the host:
/// its user and shell, temp directories, TLS trust, the resolver and
/// character conversion.
const RESERVED_SECRET_NAMES: [&str; 17] = [
    "PATH",
    "HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SHELL",
    "USER",
    "ENV",
    "BASH_ENV",
    "IFS",
    "TZDIR",
    "CURL_CA_BUNDLE",
    "REQUESTS_CA_BUNDLE",
    "HOSTALIASES",
    "RES_OPTIONS",
    "LOCALDOMAIN",
    "GCONV_PATH",
];

/// The most injected secrets one sandbox takes.
pub const MAX_INJECTED_SECRETS: usize = 8;
/// The most hosts one injected secret may reach.
pub const MAX_SECRET_HOSTS: usize = 8;
/// Custom placeholder length bounds (long enough not to collide, within msb's 1024-byte cap).
pub const MIN_PLACEHOLDER_BYTES: usize = 16;
pub const MAX_PLACEHOLDER_BYTES: usize = 1024;

impl ScopedSecretGrant {
    /// Every injected secret is well formed: an env-shaped, unreserved name
    /// used once, a value long enough to scrub, and real host names.
    pub fn validate_injected(&self) -> Result<(), SandboxError> {
        let invalid = |message: String| SandboxError::invalid("invalid_secret", message);
        if self.injected.len() > MAX_INJECTED_SECRETS {
            return Err(invalid(format!("At most {MAX_INJECTED_SECRETS} injected secrets.")));
        }
        let mut seen = std::collections::BTreeSet::new();
        let mut placeholders = std::collections::BTreeSet::new();
        for secret in &self.injected {
            let name = secret.env.as_str();
            let shaped = name.starts_with(|c: char| c.is_ascii_uppercase() || c == '_')
                && name.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
            // The value travels in the environment of the provider's own
            // process on the host (`msb create`), so nothing that steers that
            // process (its loader, HOME, Docker config, msb state) is a name.
            let reserved = RESERVED_ENV.contains(&name)
                || RESERVED_SECRET_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
                || RESERVED_SECRET_NAMES.contains(&name);
            if !shaped || reserved || name.len() > 64 {
                return Err(invalid(format!("`{name}` cannot be the name of an injected secret.")));
            }
            if !seen.insert(name) {
                return Err(invalid(format!("`{name}` is injected twice.")));
            }
            // msb writes the value into HTTP headers: a CR or LF would end
            // the header and start another.
            if secret.value.len() < 8 || secret.value.len() > MAX_ARG_BYTES || secret.value.chars().any(char::is_control) {
                return Err(invalid(format!("The value of `{name}` must be 8 to {MAX_ARG_BYTES} bytes with no control characters.")));
            }
            if secret.hosts.is_empty() || secret.hosts.len() > MAX_SECRET_HOSTS {
                return Err(invalid(format!("`{name}` needs 1 to {MAX_SECRET_HOSTS} hosts.")));
            }
            for host in &secret.hosts {
                // Hosts go to the provider as written, so they must already be
                // in the form a rule prints: trimmed, lowercase, no trailing dot.
                let canonical = !host.contains(':')
                    && !host.contains(',')
                    && HostRule::parse(host).is_ok_and(|rule| rule.to_string() == format!("{host}:{}", rule.port()));
                if !canonical {
                    return Err(invalid(format!("`{}` is not a host name `{name}` may be sent to.", host.escape_debug())));
                }
            }
            if let Some(placeholder) = &secret.placeholder {
                let printable = placeholder.bytes().all(|b| b.is_ascii_graphic());
                let sized = (MIN_PLACEHOLDER_BYTES..=MAX_PLACEHOLDER_BYTES).contains(&placeholder.len());
                let overlaps = placeholder.contains(secret.value.as_str()) || secret.value.contains(placeholder.as_str());
                if !printable || !sized || overlaps {
                    return Err(invalid(format!(
                        "The placeholder for `{name}` must be {MIN_PLACEHOLDER_BYTES} to {MAX_PLACEHOLDER_BYTES} printable ASCII bytes, distinct from the value."
                    )));
                }
                if !placeholders.insert(placeholder.as_str()) {
                    return Err(invalid(format!("The placeholder for `{name}` is used twice.")));
                }
            }
        }
        Ok(())
    }

    /// For a provider that would have to put an injected secret inside the
    /// sandbox: refuse rather than leak it.
    pub fn refuse_injected(&self, provider: &str) -> Result<(), SandboxError> {
        if self.injected.is_empty() {
            Ok(())
        } else {
            Err(SandboxError::invalid(
                "secret_injection_unsupported",
                format!("A {provider} sandbox cannot keep an injected secret outside the sandbox. Use the microsandbox provider."),
            ))
        }
    }

    /// The injected values, for a provider's scrubber.
    pub fn injected_values(&self) -> impl Iterator<Item = String> + '_ {
        self.injected.iter().map(|secret| secret.value.as_str().to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxHandle {
    pub id: String,
    pub kind: SandboxProviderKind,
    pub run_id: String,
    pub task_id: String,
    /// The snapshot image id, for attestation. `None` for a local worktree.
    pub sandbox_digest: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default)]
pub struct ExecSpec {
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// Relative to the workspace.
    pub workdir: Option<String>,
    pub timeout: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// The command ran past its timeout and was killed. Tear the sandbox
    /// down: what it left running is unknown.
    pub timed_out: bool,
    /// Output past the limit was dropped.
    pub truncated: bool,
    /// How many secret values were replaced.
    pub redactions: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CollectedArtifact {
    pub path: String,
    pub bytes: Vec<u8>,
    /// SHA-256 of `bytes`, after scrubbing.
    pub sha256: String,
    pub redactions: usize,
}

/// A single workspace file streamed to disk on the host via
/// [`SandboxProvider::export_file`], scrubbed and hashed while streaming.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportedFile {
    pub path: String,
    pub dest: PathBuf,
    /// Host-computed SHA-256 hex digest of the bytes written to `dest`.
    pub sha256: String,
    /// Bytes written to `dest` after scrubbing.
    pub bytes: u64,
    pub redactions: usize,
}

/// A task branch handed back by [`SandboxProvider::export_branch`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportedBranch {
    pub branch: String,
    /// The branch head, now present in the source repository.
    pub head: String,
    /// The commit the task started from.
    pub base: String,
    /// Commits on the branch past `base`.
    pub commits: u32,
}

/// A sandbox whose network [`SandboxProvider::close_network`] closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClosedNetwork {
    /// Where the open port answers inside the sandbox; `None` when nothing is
    /// open. The sandbox reported it, so use it only for commands sent there.
    pub door: Option<std::net::SocketAddrV4>,
}

/// The plug-and-play sandbox provider contract.
pub trait SandboxProvider: Send + Sync {
    fn kind(&self) -> SandboxProviderKind;
    /// Never an error for "not available": that is a report.
    fn preflight(&self, request: &PreflightRequest) -> Result<PreflightReport, SandboxError>;
    fn snapshot_build(&self, _key: &SnapshotKey, _recipe: &SnapshotRecipe) -> Result<SnapshotHandle, SandboxError> {
        Err(SandboxError::Unsupported("This sandbox provider does not build local container snapshots."))
    }
    fn prepare(&self, task: &TaskSpec, egress: &EgressPolicy, secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError>;
    /// Cuts a prepared sandbox off from everything but `door_port` on this
    /// computer, or from everything. Files and running services survive;
    /// injected secrets do not. On an error the sandbox can no longer run
    /// anything, so a caller cannot carry on with the network open.
    fn close_network(&self, _handle: &SandboxHandle, _door_port: Option<u16>) -> Result<ClosedNetwork, SandboxError> {
        Err(SandboxError::Unsupported("This sandbox provider cannot close a running sandbox's network."))
    }
    fn exec(&self, handle: &SandboxHandle, command: &ExecSpec) -> Result<ExecOutput, SandboxError>;
    fn collect_artifacts(&self, handle: &SandboxHandle, paths: &[String]) -> Result<Vec<CollectedArtifact>, SandboxError>;
    /// Streams a single workspace-relative file to `dest` on the host,
    /// enforcing `max_bytes`, scrubbing secrets, and computing SHA-256 on the
    /// host without holding large files (>50 MiB) in memory.
    fn export_file(&self, _handle: &SandboxHandle, _path: &str, _dest: &Path, _max_bytes: u64) -> Result<ExportedFile, SandboxError> {
        Err(SandboxError::Unsupported("This sandbox provider does not support streaming file export."))
    }
    /// Hands the task branch back to the source repository so Bridge, not the
    /// sandbox, pushes it. Only `refs/heads/<task branch>` is copied, so a
    /// sandbox can never move another ref. The container provider pushes
    /// through Bridge's git gateway instead and has nothing to export.
    fn export_branch(&self, _handle: &SandboxHandle) -> Result<ExportedBranch, SandboxError> {
        Err(SandboxError::Unsupported("This sandbox pushes through Bridge's git gateway; it has no branch to export."))
    }
    /// Removes everything the sandbox holds and revokes its token. Tries
    /// every step, reports failures together, and succeeds on a sandbox that
    /// is already gone.
    fn teardown(&self, handle: &SandboxHandle) -> Result<(), SandboxError>;
}

// ---------------------------------------------------------------------------
// Validation

fn validate_argv(argv: &[String]) -> Result<(), SandboxError> {
    if argv.is_empty() || argv.len() > MAX_ARGS {
        return Err(SandboxError::invalid("invalid_exec", format!("A command is 1 to {MAX_ARGS} arguments.")));
    }
    if argv[0].trim().is_empty() || argv.iter().any(|arg| arg.len() > MAX_ARG_BYTES || arg.contains('\0')) {
        return Err(SandboxError::invalid("invalid_exec", "An argument is empty, too long or holds a NUL."));
    }
    Ok(())
}

/// Names Bridge sets itself, or that would point git at a credential.
const RESERVED_ENV: [&str; 14] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_PROXY_COMMAND",
    "GIT_TERMINAL_PROMPT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_PARAMETERS",
    "HOME",
];

pub fn validate_exec(spec: &ExecSpec) -> Result<(), SandboxError> {
    validate_argv(&spec.argv)?;
    if spec.env.len() > MAX_ENV {
        return Err(SandboxError::invalid("invalid_exec", format!("At most {MAX_ENV} environment variables.")));
    }
    for (name, value) in &spec.env {
        let shaped = name.starts_with(|c: char| c.is_ascii_uppercase() || c == '_')
            && name.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
        let reserved = RESERVED_ENV.contains(&name.as_str()) || name.starts_with("GIT_CONFIG_") || name.starts_with("BRIDGE_");
        if !shaped || reserved {
            return Err(SandboxError::invalid("invalid_exec", format!("`{name}` cannot be set on a sandbox command.")));
        }
        if value.len() > MAX_ARG_BYTES || value.contains('\0') {
            return Err(SandboxError::invalid("invalid_exec", format!("`{name}` is too long or holds a NUL.")));
        }
    }
    if spec.timeout.is_zero() {
        return Err(SandboxError::invalid("invalid_exec", "A command needs a timeout."));
    }
    if let Some(workdir) = &spec.workdir {
        if !is_contained_path(workdir) {
            return Err(SandboxError::invalid("invalid_exec", format!("`{workdir}` is not a path inside the workspace.")));
        }
    }
    Ok(())
}

pub fn validate_artifact_paths(paths: &[String]) -> Result<(), SandboxError> {
    if paths.is_empty() || paths.len() > MAX_ARTIFACT_PATHS {
        return Err(SandboxError::invalid("invalid_artifact_path", format!("Collect 1 to {MAX_ARTIFACT_PATHS} paths.")));
    }
    for path in paths {
        if !is_contained_path(path) {
            return Err(SandboxError::invalid("invalid_artifact_path", format!("`{path}` is not a path inside the workspace.")));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Scrubbing

/// Replaces a sandbox's known secret values, then credential-shaped text.
#[derive(Default)]
pub struct Redactor {
    values: Vec<Zeroizing<String>>,
}

pub const REDACTED: &str = "[redacted]";

impl Redactor {
    /// Values shorter than 8 characters are ignored: replacing them would
    /// shred ordinary output and they are not secrets Bridge issues.
    pub fn new(values: impl IntoIterator<Item = String>) -> Self {
        let mut values: Vec<Zeroizing<String>> = values.into_iter().filter(|value| value.len() >= 8).map(Zeroizing::new).collect();
        // Longest first, so a value containing another is replaced whole.
        values.sort_by_key(|value| std::cmp::Reverse(value.len()));
        values.dedup_by(|a, b| a.as_str() == b.as_str());
        Self { values }
    }

    /// Also replace the Basic-auth form of `id:pass`, which `curl -v` and
    /// friends print.
    pub fn for_sandbox(id: &str, pass: &str, token: Option<&EphemeralToken>) -> Self {
        let mut values = vec![pass.to_string(), STANDARD.encode(format!("{id}:{pass}"))];
        if let Some(token) = token {
            values.push(token.expose().to_string());
            values.push(STANDARD.encode(format!("x-access-token:{}", token.expose())));
        }
        Self::new(values)
    }

    pub fn text(&self, text: &str) -> (String, usize) {
        let mut out = text.to_string();
        let mut count = 0;
        for value in &self.values {
            let hits = out.matches(value.as_str()).count();
            if hits > 0 {
                count += hits;
                out = out.replace(value.as_str(), REDACTED);
            }
        }
        let sanitized = crate::secret_interception::sanitize(&out);
        (sanitized.text, count + sanitized.interceptions.len())
    }

    /// Text is scrubbed as text. Anything else has known values masked byte
    /// for byte, so its layout survives.
    pub fn bytes(&self, bytes: &[u8]) -> (Vec<u8>, usize) {
        if let Ok(text) = std::str::from_utf8(bytes) {
            let (text, count) = self.text(text);
            return (text.into_bytes(), count);
        }
        let mut out = bytes.to_vec();
        let count = self.mask_bytes_in_place(&mut out);
        (out, count)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.values.is_empty()
    }

    pub(crate) fn max_value_len(&self) -> usize {
        self.values.first().map_or(0, |v| v.len())
    }

    fn mask_bytes_in_place(&self, buf: &mut [u8]) -> usize {
        let mut count = 0;
        for value in &self.values {
            let needle = value.as_bytes();
            if needle.is_empty() || buf.len() < needle.len() {
                continue;
            }
            let mut at = 0;
            while let Some(found) = buf[at..].windows(needle.len()).position(|window| window == needle) {
                let start = at + found;
                buf[start..start + needle.len()].fill(b'*');
                count += 1;
                at = start + needle.len();
            }
        }
        count
    }
}

/// Validates a streaming file export path and byte cap before any provider I/O.
pub fn validate_export_request(path: &str, max_bytes: u64) -> Result<(), SandboxError> {
    if !is_contained_path(path) {
        return Err(SandboxError::invalid("invalid_artifact_path", format!("`{path}` is not a path inside the workspace.")));
    }
    if max_bytes == 0 {
        return Err(SandboxError::invalid("invalid_export_limit", "max_bytes must be greater than zero."));
    }
    Ok(())
}

/// Parses a memory size string such as `4G`, `4096M`, `8GiB`, or `4g` into MiB.
/// Falls back to [`DEFAULT_AUTO_MEMORY_MIB`] if the string is unparseable or zero.
pub fn parse_memory_mib(raw: &str) -> u32 {
    let trimmed = raw.trim();
    let split = trimmed.find(|c: char| !c.is_ascii_digit()).unwrap_or(trimmed.len());
    let Ok(num) = trimmed[..split].parse::<u64>() else {
        return DEFAULT_AUTO_MEMORY_MIB;
    };
    if num == 0 {
        return DEFAULT_AUTO_MEMORY_MIB;
    }
    let unit = trimmed[split..].trim().to_ascii_lowercase();
    let mib = match unit.as_str() {
        "" | "m" | "mb" | "mib" => num,
        "g" | "gb" | "gib" => num.saturating_mul(1024),
        "t" | "tb" | "tib" => num.saturating_mul(1024 * 1024),
        "k" | "kb" | "kib" => (num / 1024).max(1),
        _ => return DEFAULT_AUTO_MEMORY_MIB,
    };
    u32::try_from(mib).unwrap_or(u32::MAX)
}

const STREAM_CHUNK_BYTES: usize = 256 * 1024;
const TEXT_FALLBACK_OVERLAP_BYTES: usize = 256;

/// Streams bytes from `reader` to `dest`, enforcing `max_bytes`, scrubbing
/// known secrets (and credential-shaped text on UTF-8 files), and computing
/// SHA-256 on the host. Removes any partial `dest` on error.
pub fn stream_scrub_and_hash<R: Read>(
    reader: &mut R,
    path: &str,
    dest: &Path,
    max_bytes: u64,
    redactor: &Redactor,
) -> Result<ExportedFile, SandboxError> {
    validate_export_request(path, max_bytes)?;
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|error| SandboxError::Runtime(format!("create {}: {error}", parent.display())))?;
        }
    }
    let file = std::fs::File::create(dest)
        .map_err(|error| SandboxError::Runtime(format!("create {}: {error}", dest.display())))?;
    let mut writer = io::BufWriter::with_capacity(STREAM_CHUNK_BYTES, file);
    let outcome = stream_scrub_inner(reader, path, max_bytes, redactor, &mut writer)
        .and_then(|res| {
            writer
                .flush()
                .map_err(|error| SandboxError::Runtime(format!("flush {}: {error}", dest.display())))?;
            Ok(res)
        });
    drop(writer);
    match outcome {
        Ok((sha256, bytes, redactions)) => Ok(ExportedFile {
            path: path.to_string(),
            dest: dest.to_path_buf(),
            sha256,
            bytes,
            redactions,
        }),
        Err(error) => {
            std::fs::remove_file(dest).ok();
            Err(error)
        }
    }
}

struct HashSink<'a, W: Write> {
    path: &'a str,
    hasher: Sha256Context,
    writer: &'a mut W,
    written: u64,
}

impl<'a, W: Write> HashSink<'a, W> {
    fn new(path: &'a str, writer: &'a mut W) -> Self {
        Self { path, hasher: Sha256Context::new(&SHA256), writer, written: 0 }
    }

    fn emit(&mut self, bytes: &[u8]) -> Result<(), SandboxError> {
        if bytes.is_empty() {
            return Ok(());
        }
        self.hasher.update(bytes);
        self.writer
            .write_all(bytes)
            .map_err(|error| SandboxError::Runtime(format!("write exported `{}`: {error}", self.path)))?;
        self.written = self.written.saturating_add(bytes.len() as u64);
        Ok(())
    }

    fn finish(self) -> (String, u64) {
        let digest = self.hasher.finish();
        let hex: String = digest.as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
        (hex, self.written)
    }
}

fn flush_binary_pending<W: Write>(
    pending: &mut Vec<u8>,
    secret_overlap: usize,
    redactor: &Redactor,
    sink: &mut HashSink<'_, W>,
) -> Result<usize, SandboxError> {
    if redactor.is_empty() {
        sink.emit(pending)?;
        pending.clear();
        return Ok(0);
    }
    let hits = redactor.mask_bytes_in_place(pending);
    if pending.len() > secret_overlap {
        let cut = pending.len() - secret_overlap;
        sink.emit(&pending[..cut])?;
        pending.drain(..cut);
    }
    Ok(hits)
}

/// Scrubs the complete valid UTF-8 prefix `pending[..valid]` *before* splitting
/// off the trailing overlap, so a secret straddling the flush cut is redacted
/// instead of being emitted in two unscrubbed halves. Any incomplete trailing
/// multi-byte UTF-8 sequence in `pending[valid..]` is preserved verbatim.
fn flush_text_pending<W: Write>(
    pending: &mut Vec<u8>,
    valid: usize,
    secret_overlap: usize,
    redactor: &Redactor,
    sink: &mut HashSink<'_, W>,
) -> Result<usize, SandboxError> {
    let keep = secret_overlap.max(TEXT_FALLBACK_OVERLAP_BYTES);
    if valid <= keep {
        return Ok(0);
    }
    if !pending[..valid].contains(&b'\n') && valid <= STREAM_CHUNK_BYTES {
        return Ok(0);
    }
    let Ok(valid_text) = std::str::from_utf8(&pending[..valid]) else {
        return Ok(0);
    };
    let (scrubbed, hits) = redactor.text(valid_text);
    let cut = text_flush_cut(scrubbed.as_bytes(), keep);
    let trailing_incomplete = pending[valid..].to_vec();
    pending.clear();
    if cut > 0 {
        sink.emit(&scrubbed.as_bytes()[..cut])?;
        pending.extend_from_slice(&scrubbed.as_bytes()[cut..]);
    } else {
        pending.extend_from_slice(scrubbed.as_bytes());
    }
    pending.extend_from_slice(&trailing_incomplete);
    Ok(hits)
}

fn stream_scrub_inner<R: Read, W: Write>(
    reader: &mut R,
    path: &str,
    max_bytes: u64,
    redactor: &Redactor,
    writer: &mut W,
) -> Result<(String, u64, usize), SandboxError> {
    let mut sink = HashSink::new(path, writer);
    let mut read_buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut pending: Vec<u8> = Vec::new();
    let mut read_total: u64 = 0;
    let mut redactions: usize = 0;
    let mut is_binary = false;
    let secret_overlap = redactor.max_value_len().saturating_sub(1);

    loop {
        let n = reader
            .read(&mut read_buf)
            .map_err(|error| SandboxError::Runtime(format!("read `{path}`: {error}")))?;
        if n == 0 {
            break;
        }
        read_total = read_total.saturating_add(n as u64);
        if read_total > max_bytes {
            return Err(SandboxError::invalid(
                "artifact_too_large",
                format!("`{path}` exceeds the export limit of {max_bytes} bytes."),
            ));
        }
        let chunk = &read_buf[..n];
        if !is_binary && chunk.contains(&0) {
            is_binary = true;
        }
        if is_binary && redactor.is_empty() && pending.is_empty() {
            sink.emit(chunk)?;
            continue;
        }
        pending.extend_from_slice(chunk);
        if is_binary {
            redactions += flush_binary_pending(&mut pending, secret_overlap, redactor, &mut sink)?;
            continue;
        }
        match std::str::from_utf8(&pending) {
            Ok(_) => {
                let valid = pending.len();
                redactions += flush_text_pending(&mut pending, valid, secret_overlap, redactor, &mut sink)?;
            }
            Err(err) if err.error_len().is_none() => {
                let valid = err.valid_up_to();
                redactions += flush_text_pending(&mut pending, valid, secret_overlap, redactor, &mut sink)?;
            }
            Err(_) => {
                is_binary = true;
                redactions += flush_binary_pending(&mut pending, secret_overlap, redactor, &mut sink)?;
            }
        }
    }

    if !pending.is_empty() {
        if !is_binary {
            if let Ok(text) = std::str::from_utf8(&pending) {
                let (scrubbed, hits) = redactor.text(text);
                redactions += hits;
                sink.emit(scrubbed.as_bytes())?;
            } else {
                redactions += redactor.mask_bytes_in_place(&mut pending);
                sink.emit(&pending)?;
            }
        } else {
            if !redactor.is_empty() {
                redactions += redactor.mask_bytes_in_place(&mut pending);
            }
            sink.emit(&pending)?;
        }
    }

    let (hex, written_total) = sink.finish();
    Ok((hex, written_total, redactions))
}

fn text_flush_cut(valid_utf8: &[u8], keep: usize) -> usize {
    if valid_utf8.len() <= keep {
        return 0;
    }
    let safe_limit = valid_utf8.len() - keep;
    if let Some(pos) = valid_utf8[..safe_limit].iter().rposition(|&b| b == b'\n') {
        return pos + 1;
    }
    let mut cut = safe_limit;
    // Step back to a UTF-8 character boundary.
    while cut > 0 && (valid_utf8[cut] & 0b1100_0000) == 0b1000_0000 {
        cut -= 1;
    }
    cut
}

/// 32 random bytes as hex: a sandbox's pass.
pub fn random_hex(bytes: usize) -> Result<String, SandboxError> {
    let mut buf = vec![0u8; bytes];
    SystemRandom::new().fill(&mut buf).map_err(|_| SandboxError::Runtime("the system random source failed".into()))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// A sandbox id: `fx` and 16 hex characters.
pub fn new_sandbox_id() -> Result<String, SandboxError> {
    Ok(format!("fx{}", random_hex(8)?))
}

// ---------------------------------------------------------------------------
// Processes

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessOutput {
    pub status: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub timed_out: bool,
    pub truncated: bool,
}

impl ProcessOutput {
    pub fn success(&self) -> bool {
        self.status == Some(0) && !self.timed_out
    }

    pub fn stderr_text(&self) -> String {
        String::from_utf8_lossy(&self.stderr).trim().chars().take(600).collect()
    }
}

fn read_capped(mut from: impl Read, cap: usize) -> (Vec<u8>, bool) {
    let mut kept = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 16 * 1024];
    loop {
        match from.read(&mut buf) {
            Ok(0) | Err(_) => return (kept, truncated),
            Ok(n) => {
                let room = cap.saturating_sub(kept.len());
                kept.extend_from_slice(&buf[..n.min(room)]);
                truncated |= n > room;
            }
        }
    }
}

/// Run `command` with optional stdin, a timeout and capped output. On
/// timeout the process (and on Unix its whole process group) is killed.
pub fn run_process(mut command: Command, stdin: Option<&[u8]>, timeout: Duration, cap: usize) -> io::Result<ProcessOutput> {
    command.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn()?;
    let writer = match (stdin, child.stdin.take()) {
        (Some(input), Some(mut pipe)) => {
            let input = input.to_vec();
            Some(std::thread::spawn(move || {
                pipe.write_all(&input).ok();
            }))
        }
        _ => None,
    };
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        child.kill().ok();
        child.wait().ok();
        return Err(io::Error::other("the child's output pipes were not opened"));
    };
    let out_reader = std::thread::spawn(move || read_capped(stdout, cap));
    let err_reader = std::thread::spawn(move || read_capped(stderr, cap));
    // A timeout too large to add to the clock means no deadline.
    let deadline = Instant::now().checked_add(timeout);
    let mut timed_out = false;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            timed_out = true;
            #[cfg(unix)]
            if let Ok(pid) = i32::try_from(child.id()) {
                // SAFETY: signalling a process group this process created.
                unsafe {
                    libc::killpg(pid, libc::SIGKILL);
                }
            }
            child.kill().ok();
            break child.wait().ok();
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    if let Some(writer) = writer {
        writer.join().ok();
    }
    let (stdout, out_truncated) = out_reader.join().unwrap_or_default();
    let (stderr, err_truncated) = err_reader.join().unwrap_or_default();
    Ok(ProcessOutput {
        status: status.and_then(|status| status.code()),
        stdout,
        stderr,
        timed_out,
        truncated: out_truncated || err_truncated,
    })
}

/// Scrub a finished command's output.
pub fn scrubbed_exec(output: ProcessOutput, redactor: &Redactor) -> ExecOutput {
    let (stdout, out_hits) = redactor.text(&String::from_utf8_lossy(&output.stdout));
    let (stderr, err_hits) = redactor.text(&String::from_utf8_lossy(&output.stderr));
    ExecOutput {
        exit_code: output.status,
        stdout,
        stderr,
        timed_out: output.timed_out,
        truncated: output.truncated,
        redactions: out_hits + err_hits,
    }
}

/// Scrub and digest raw artifact bytes.
pub fn scrubbed_artifact(path: String, bytes: &[u8], redactor: &Redactor) -> CollectedArtifact {
    let (bytes, redactions) = redactor.bytes(bytes);
    CollectedArtifact { sha256: sha256_hex(&bytes), path, bytes, redactions }
}

// ---------------------------------------------------------------------------
// Shared local git worktree helpers

pub(super) struct WorktreeCheckout {
    /// The source repository the task came from.
    pub repo: PathBuf,
    /// The task's worktree of `repo`.
    pub worktree: PathBuf,
    pub home: PathBuf,
    pub redactor: Redactor,
    /// The commit the task branch started from.
    pub base: String,
    pub branch: TaskBranch,
}

/// The host's `PATH`: a local worktree uses the host's own toolchain.
pub(super) fn host_path() -> String {
    std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into())
}

pub(super) fn git(dir: &Path, args: &[&str], timeout: Duration) -> Result<ProcessOutput, SandboxError> {
    let mut command = crate::git::git_command(dir);
    command
        .args(["-c", "credential.helper="])
        .args(args)
        .env_clear()
        .env("PATH", host_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1");
    if let Ok(home) = std::env::var("HOME") {
        // The user's identity for commits; the worktree is theirs.
        command.env("HOME", home);
    }
    run_process(command, None, timeout, 1024 * 1024).map_err(|error| SandboxError::Runtime(format!("git could not run: {error}")))
}

pub(super) fn git_version() -> Option<String> {
    git(&std::env::temp_dir(), &["--version"], Duration::from_secs(10))
        .ok()
        .filter(ProcessOutput::success)
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

const GIT_TIMEOUT: Duration = Duration::from_secs(120);

/// `base_ref` as a commit of `repo`.
pub(super) fn resolve_base(repo: &Path, base_ref: &str) -> Result<String, SandboxError> {
    if base_ref.starts_with('-') || base_ref.is_empty() {
        return Err(SandboxError::invalid("invalid_base_ref", "The base ref is not a ref."));
    }
    let spec = format!("{base_ref}^{{commit}}");
    let out = git(repo, &["rev-parse", "--verify", "--quiet", "--end-of-options", &spec], GIT_TIMEOUT)?;
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.success() || sha.is_empty() {
        return Err(SandboxError::invalid("invalid_base_ref", format!("`{base_ref}` is not a commit in the repository.")));
    }
    Ok(sha)
}

fn local_repo(task: &TaskSpec) -> Result<&PathBuf, SandboxError> {
    task.local_repo
        .as_ref()
        .ok_or_else(|| SandboxError::invalid("no_local_repo", "A local sandbox needs the repository's path."))
}

pub(super) fn prepare_worktree(root: &Path, task: &TaskSpec, redactor: Redactor) -> Result<(String, WorktreeCheckout), SandboxError> {
    let repo = local_repo(task)?;
    let base = resolve_base(repo, &task.base_ref)?;
    let id = new_sandbox_id()?;
    let worktree = root.join(&id);
    let home = root.join(format!("{id}.home"));
    std::fs::create_dir_all(&home).map_err(|error| SandboxError::Runtime(error.to_string()))?;
    let path = worktree.to_string_lossy().to_string();
    let added = git(repo, &["worktree", "add", "--detach", "--", &path, &base], GIT_TIMEOUT)?;
    if !added.success() {
        std::fs::remove_dir_all(&home).ok();
        return Err(SandboxError::Runtime(format!("git worktree add failed: {}", added.stderr_text())));
    }
    let switched = git(&worktree, &["checkout", "-q", "-B", task.branch.as_str()], GIT_TIMEOUT)?;
    let checkout = WorktreeCheckout { repo: repo.clone(), worktree, home, redactor, base, branch: task.branch.clone() };
    if !switched.success() {
        remove_worktree(&checkout);
        return Err(SandboxError::Runtime(format!("git checkout failed: {}", switched.stderr_text())));
    }
    Ok((id, checkout))
}

/// Who commits inside a sandbox that has no git identity of its own.
pub(super) const FALLBACK_COMMITTER: (&str, &str) = ("Bridge Factory", "factory@bridge.invalid");

/// The largest repository bundle Bridge moves into or out of a VM.
pub const MAX_BUNDLE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Writes a bundle of `base` from the host repository to `path`, through a
/// short-lived hidden ref (a bundle records refs, not bare commits). A VM
/// inits a repository and fetches `refs/bridge-factory/*` from it: a plain
/// `git clone` of the bundle would copy nothing, its one ref being outside
/// `refs/heads`.
pub(super) fn write_base_bundle(repo: &Path, base: &str, path: &Path) -> Result<(), SandboxError> {
    write_base_bundle_within(repo, base, path, BUNDLE_TIMEOUT)
}

/// Packing or fsck-fetching a repository near the 2 GiB bundle cap takes
/// minutes, not seconds.
const BUNDLE_TIMEOUT: Duration = Duration::from_secs(600);

/// `write_base_bundle` with its own timeout. Any failure removes the
/// bundle and git's lock file, which a killed git leaves behind.
fn write_base_bundle_within(repo: &Path, base: &str, path: &Path, timeout: Duration) -> Result<(), SandboxError> {
    let written = bundle_base_ref(repo, base, path, timeout);
    if written.is_err() {
        let mut lock = path.as_os_str().to_owned();
        lock.push(".lock");
        std::fs::remove_file(path).ok();
        std::fs::remove_file(lock).ok();
    }
    written
}

fn bundle_base_ref(repo: &Path, base: &str, path: &Path, timeout: Duration) -> Result<(), SandboxError> {
    let refname = format!("refs/bridge-factory/{}", new_sandbox_id()?);
    let created = git(repo, &["update-ref", &refname, base], GIT_TIMEOUT)?;
    if !created.success() {
        return Err(SandboxError::Runtime(format!("git update-ref failed: {}", created.stderr_text())));
    }
    let target = path.to_string_lossy().to_string();
    let bundled = git(repo, &["bundle", "create", "--quiet", &target, &refname], timeout);
    git(repo, &["update-ref", "-d", &refname], GIT_TIMEOUT).ok();
    let bundled = bundled?;
    if bundled.timed_out {
        return Err(SandboxError::Runtime(format!("git bundle timed out after {} s", timeout.as_secs())));
    }
    if !bundled.success() {
        return Err(SandboxError::Runtime(format!("git bundle failed: {}", bundled.stderr_text())));
    }
    let size = std::fs::metadata(path).map_err(|error| SandboxError::Runtime(error.to_string()))?.len();
    if size > MAX_BUNDLE_BYTES {
        return Err(SandboxError::invalid("repository_too_large", "The repository bundle is larger than 2 GiB."));
    }
    Ok(())
}

/// Fetches only `refs/heads/<branch>` from a bundle a VM made into the
/// source repository, with objects checked as they arrive and hooks off, and
/// counts the commits past `base`. `head` is what the VM reported. The
/// bundle lands on a temporary ref first: the task branch moves only once
/// that ref is `head` and the commits are counted.
pub(super) fn fetch_bundled_branch(repo: &Path, bundle: &Path, branch: &TaskBranch, base: &str, head: String) -> Result<ExportedBranch, SandboxError> {
    let size = std::fs::metadata(bundle).map_err(|error| SandboxError::Runtime(error.to_string()))?.len();
    if size > MAX_BUNDLE_BYTES {
        return Err(SandboxError::invalid("branch_too_large", "The task branch bundle is larger than 2 GiB."));
    }
    let landing = format!("refs/bridge-factory/{}", new_sandbox_id()?);
    let commits = land_bundled_branch(repo, bundle, branch, base, &head, &landing);
    git(repo, &["update-ref", "-d", &landing], GIT_TIMEOUT).ok();
    let commits = commits?;
    let refname = format!("refs/heads/{}", branch.as_str());
    let moved = git(repo, &["update-ref", &refname, &head], GIT_TIMEOUT)?;
    if !moved.success() {
        return Err(SandboxError::Runtime(format!("git update-ref {refname} failed: {}", moved.stderr_text())));
    }
    Ok(ExportedBranch { branch: branch.as_str().to_string(), head, base: base.to_string(), commits })
}

/// Fetches the bundle's task branch to `landing`, checks it is `head`, and
/// counts the commits past `base`.
fn land_bundled_branch(repo: &Path, bundle: &Path, branch: &TaskBranch, base: &str, head: &str, landing: &str) -> Result<u32, SandboxError> {
    let source = bundle.to_string_lossy().to_string();
    let refspec = format!("+refs/heads/{}:{landing}", branch.as_str());
    let fetched = git(
        repo,
        &["-c", "fetch.fsckObjects=true", "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", &source, &refspec],
        BUNDLE_TIMEOUT,
    )?;
    if !fetched.success() {
        return Err(SandboxError::Runtime(format!("git fetch from the VM's bundle failed: {}", fetched.stderr_text())));
    }
    let landed = git(repo, &["rev-parse", "--verify", "--quiet", landing], GIT_TIMEOUT)?;
    if String::from_utf8_lossy(&landed.stdout).trim() != head {
        return Err(SandboxError::Runtime(format!("The VM's bundle did not carry {} at {head}.", branch.as_str())));
    }
    let range = format!("{base}..{head}");
    let counted = git(repo, &["rev-list", "--count", &range], GIT_TIMEOUT)?;
    let commits = counted.success().then(|| String::from_utf8_lossy(&counted.stdout).trim().parse().ok()).flatten();
    commits.ok_or_else(|| SandboxError::Runtime(format!("counting the commits in {range} failed: {}", counted.stderr_text())))
}

/// A full git object id: 40 (SHA-1) or 64 (SHA-256) lowercase hex digits.
pub(super) fn is_object_id(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Whether `head` is already in `repo` and reachable from `base`: a branch
/// reset back past its base, with nothing new to bring out.
pub(super) fn is_ancestor(repo: &Path, head: &str, base: &str) -> bool {
    git(repo, &["merge-base", "--is-ancestor", head, base], GIT_TIMEOUT).is_ok_and(|out| out.success())
}

/// The exported branch's commit count past its base, read from the source.
pub(super) fn exported(checkout: &WorktreeCheckout, head: String) -> Result<ExportedBranch, SandboxError> {
    let range = format!("{}..{head}", checkout.base);
    let counted = git(&checkout.repo, &["rev-list", "--count", &range], GIT_TIMEOUT)?;
    let commits = String::from_utf8_lossy(&counted.stdout).trim().parse().unwrap_or(0);
    Ok(ExportedBranch { branch: checkout.branch.as_str().to_string(), head, base: checkout.base.clone(), commits })
}

pub(super) fn collect_local_artifacts(
    worktree: &Path,
    paths: &[String],
    redactor: &Redactor,
) -> Result<Vec<CollectedArtifact>, SandboxError> {
    validate_artifact_paths(paths)?;
    let mut total = 0;
    let mut raw = Vec::new();
    for path in paths {
        collect_local(worktree, path, &mut total, &mut raw)?;
    }
    Ok(raw.into_iter().map(|(path, bytes)| scrubbed_artifact(path, &bytes, redactor)).collect())
}

pub(super) fn remove_worktree(checkout: &WorktreeCheckout) -> Vec<String> {
    let mut failures = Vec::new();
    let path = checkout.worktree.to_string_lossy().to_string();
    match git(&checkout.repo, &["worktree", "remove", "--force", "--", &path], GIT_TIMEOUT) {
        Ok(output) if output.success() || !checkout.worktree.exists() => {}
        Ok(output) => failures.push(format!("git worktree remove: {}", output.stderr_text())),
        Err(error) => failures.push(error.to_string()),
    }
    if checkout.worktree.exists() {
        if let Err(error) = std::fs::remove_dir_all(&checkout.worktree) {
            failures.push(format!("remove {}: {error}", checkout.worktree.display()));
        }
    }
    git(&checkout.repo, &["worktree", "prune"], GIT_TIMEOUT).ok();
    if checkout.home.exists() {
        if let Err(error) = std::fs::remove_dir_all(&checkout.home) {
            failures.push(format!("remove {}: {error}", checkout.home.display()));
        }
    }
    failures
}

fn collect_local(worktree: &Path, path: &str, total: &mut u64, out: &mut Vec<(String, Vec<u8>)>) -> Result<(), SandboxError> {
    let root = worktree.canonicalize().map_err(|error| SandboxError::Runtime(error.to_string()))?;
    let target = worktree.join(path);
    let refused = |reason: &str| SandboxError::invalid("invalid_artifact_path", format!("`{path}` {reason}."));
    let meta = std::fs::symlink_metadata(&target).map_err(|_| refused("does not exist"))?;
    let resolved = target.canonicalize().map_err(|_| refused("does not exist"))?;
    if meta.file_type().is_symlink() || !resolved.starts_with(&root) || resolved == root {
        return Err(refused("leaves the workspace or is a link"));
    }
    if meta.is_dir() {
        let mut entries: Vec<_> = std::fs::read_dir(&target).map_err(|error| SandboxError::Runtime(error.to_string()))?.flatten().collect();
        entries.sort_by_key(std::fs::DirEntry::file_name);
        for entry in entries {
            let name = entry.file_name().to_string_lossy().to_string();
            if entry.file_type().is_ok_and(|kind| kind.is_symlink()) {
                continue;
            }
            collect_local(worktree, &format!("{path}/{name}"), total, out)?;
        }
        return Ok(());
    }
    if meta.len() > MAX_ARTIFACT_FILE_BYTES {
        return Err(SandboxError::invalid("artifact_too_large", format!("`{path}` is larger than 50 MiB.")));
    }
    *total += meta.len();
    if *total > MAX_ARTIFACT_CALL_BYTES {
        return Err(SandboxError::invalid("artifact_too_large", "The artifacts are larger than 200 MiB together."));
    }
    let bytes = std::fs::read(&resolved).map_err(|error| SandboxError::Runtime(error.to_string()))?;
    out.push((path.to_string(), bytes));
    Ok(())
}

pub(super) fn export_local_file(
    worktree: &Path,
    path: &str,
    dest: &Path,
    max_bytes: u64,
    redactor: &Redactor,
) -> Result<ExportedFile, SandboxError> {
    validate_export_request(path, max_bytes)?;
    let root = worktree.canonicalize().map_err(|error| SandboxError::Runtime(error.to_string()))?;
    let refused = |reason: &str| SandboxError::invalid("invalid_artifact_path", format!("`{path}` {reason}."));
    let mut cursor = worktree.to_path_buf();
    for part in path.split('/') {
        cursor.push(part);
        let meta = std::fs::symlink_metadata(&cursor).map_err(|_| refused("does not exist"))?;
        if meta.file_type().is_symlink() {
            return Err(refused("leaves the workspace or is a link"));
        }
    }
    let meta = std::fs::symlink_metadata(&cursor).map_err(|_| refused("does not exist"))?;
    if !meta.is_file() {
        return Err(refused("is not a regular file"));
    }
    let resolved = cursor.canonicalize().map_err(|_| refused("does not exist"))?;
    if !resolved.starts_with(&root) || resolved == root {
        return Err(refused("leaves the workspace or is a link"));
    }
    if meta.len() > max_bytes {
        return Err(SandboxError::invalid(
            "artifact_too_large",
            format!("`{path}` ({} bytes) exceeds the export limit of {max_bytes} bytes.", meta.len()),
        ));
    }
    let mut file = std::fs::File::open(&resolved).map_err(|error| SandboxError::Runtime(error.to_string()))?;
    stream_scrub_and_hash(&mut file, path, dest, max_bytes, redactor)
}

// ---------------------------------------------------------------------------
// Local worktree

/// A detached `git worktree` on the host. Opt-in for a person's own L0 and
/// L1 runs only: it enforces neither egress nor branch scope.
pub struct LocalWorktreeSandboxProvider {
    root: PathBuf,
    live: Mutex<BTreeMap<String, WorktreeCheckout>>,
}

impl LocalWorktreeSandboxProvider {
    /// Worktrees live under `root` (Bridge's data directory).
    pub fn new(root: PathBuf) -> Self {
        Self { root, live: Mutex::default() }
    }

    fn with_live<T>(&self, handle: &SandboxHandle, f: impl FnOnce(&WorktreeCheckout) -> Result<T, SandboxError>) -> Result<T, SandboxError> {
        let live = self.live.lock().unwrap_or_else(PoisonError::into_inner);
        let sandbox = live.get(&handle.id).ok_or_else(|| SandboxError::NotFound(handle.id.clone()))?;
        f(sandbox)
    }

    pub fn live_ids(&self) -> Vec<String> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect()
    }
}

impl SandboxProvider for LocalWorktreeSandboxProvider {
    fn kind(&self) -> SandboxProviderKind {
        SandboxProviderKind::LocalWorktree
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
            PreflightCheck::new("egress_enforced", false, "A local worktree runs on the host: egress and branch scope are not enforced."),
        ];
        Ok(PreflightReport {
            kind: self.kind(),
            available: git_found,
            engine: Some("git worktree".into()),
            version,
            rootless: None,
            vm_isolated: Some(false),
            egress_enforced: false,
            checks,
            capabilities: SandboxCapabilities::default(),
        })
    }

    fn prepare(&self, task: &TaskSpec, _egress: &EgressPolicy, secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError> {
        if secrets.git_token.is_some() {
            return Err(SandboxError::invalid("token_not_allowed", "A local worktree never holds a Factory GitHub token."));
        }
        secrets.refuse_injected("local worktree")?;
        let (id, checkout) = prepare_worktree(&self.root, task, Redactor::default())?;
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

    fn export_file(&self, handle: &SandboxHandle, path: &str, dest: &Path, max_bytes: u64) -> Result<ExportedFile, SandboxError> {
        validate_export_request(path, max_bytes)?;
        self.with_live(handle, |sandbox| export_local_file(&sandbox.worktree, path, dest, max_bytes, &sandbox.redactor))
    }

    /// A worktree shares the source repository's refs: the branch is already
    /// there, so this only reads its head.
    fn export_branch(&self, handle: &SandboxHandle) -> Result<ExportedBranch, SandboxError> {
        self.with_live(handle, |sandbox| {
            let refname = format!("refs/heads/{}", sandbox.branch.as_str());
            let out = git(&sandbox.repo, &["rev-parse", "--verify", "--quiet", &refname], GIT_TIMEOUT)?;
            let head = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !out.success() || head.is_empty() {
                return Err(SandboxError::invalid("branch_missing", format!("The worktree has no {} branch.", sandbox.branch.as_str())));
            }
            exported(sandbox, head)
        })
    }

    fn teardown(&self, handle: &SandboxHandle) -> Result<(), SandboxError> {
        let Some(sandbox) = self.live.lock().unwrap_or_else(PoisonError::into_inner).remove(&handle.id) else { return Ok(()) };
        let failures = remove_worktree(&sandbox);
        if failures.is_empty() {
            Ok(())
        } else {
            Err(SandboxError::Teardown(failures))
        }
    }
}

#[cfg(test)]
#[path = "sandbox_tests.rs"]
pub(crate) mod tests;
