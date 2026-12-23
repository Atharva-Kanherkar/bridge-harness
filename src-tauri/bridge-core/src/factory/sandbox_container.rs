//! The container sandbox provider: Docker or Podman, through the CLI.
//!
//! Each sandbox gets three things, all labelled `dev.bridge.factory.sandbox`:
//!
//! - an `--internal` network, which has no route out;
//! - a forwarder sidecar (a pinned socat image) on that network and the
//!   default one, relaying TCP from `egress:3128` to Bridge's egress proxy;
//! - the task container, from the snapshot image, on the internal network
//!   only, as uid 1000 with every capability dropped and no mounts.
//!
//! So the task's only way out is the proxy, which decides every connection,
//! and its git remote is the proxy's gateway, which holds the token. A direct
//! connection to any address fails for want of a route.
//!
//! Snapshots are images tagged and labelled by their key digest. A build
//! runs on the same kind of network, with egress limited to the recipe's
//! registries, and is committed as the snapshot.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use chrono::Utc;
use serde_json::Value;
use zeroize::Zeroizing;

use super::egress::EgressPolicy;
use super::egress_proxy::{EgressProxy, GitRoute, SandboxGrant};
use super::git_tokens::{EphemeralToken, TokenMinter};
use super::sandbox::{
    is_contained_path, new_sandbox_id, random_hex, run_process, scrubbed_artifact, scrubbed_exec, validate_artifact_paths, validate_exec,
    CollectedArtifact, ExecOutput, ExecSpec, PreflightCheck, PreflightReport, PreflightRequest, ProcessOutput, Redactor,
    SandboxError, SandboxHandle, SandboxProvider, SandboxProviderKind, ScopedSecretGrant, SnapshotHandle, SnapshotKey,
    SnapshotRecipe, TaskSpec, MAX_ARTIFACT_CALL_BYTES, MAX_ARTIFACT_FILE_BYTES, WORKSPACE,
};

pub const LABEL_SANDBOX: &str = "dev.bridge.factory.sandbox";
pub const LABEL_SNAPSHOT: &str = "dev.bridge.factory.snapshot";
/// Which Bridge started a sandbox. Orphan reaping only touches its own, so
/// two Bridges on one engine never remove each other's live sandboxes.
pub const LABEL_INSTANCE: &str = "dev.bridge.factory.instance";
/// socat 1.8.1.3, the multi-arch index. Pinned: the forwarder sees every
/// byte a sandbox sends.
pub const DEFAULT_FORWARDER_IMAGE: &str =
    "alpine/socat:1.8.1.3@sha256:0e7fa20211dba39c1759e602901c4b0121a17ab626cdce7f2c001ad73a5f6771";
pub const ENGINE_ENV: &str = "BRIDGE_FACTORY_CONTAINER_ENGINE";
/// The port the forwarder listens on inside the sandbox network.
pub const EGRESS_PORT: u16 = 3128;
/// The forwarder's name on the sandbox network.
pub const EGRESS_ALIAS: &str = "egress";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Engine {
    Docker,
    Podman,
}

impl Engine {
    pub fn name(self) -> &'static str {
        match self {
            Self::Docker => "docker",
            Self::Podman => "podman",
        }
    }

    /// How a container reaches the host.
    pub fn host_alias(self) -> &'static str {
        match self {
            Self::Docker => "host.docker.internal",
            Self::Podman => "host.containers.internal",
        }
    }
}

/// One CLI invocation.
pub struct CliCall<'a> {
    pub args: Vec<String>,
    pub stdin: Option<&'a [u8]>,
    pub timeout: Duration,
    pub max_output: usize,
}

/// The container engine's CLI. Tests substitute a recorder.
pub trait ContainerCli: Send + Sync {
    fn engine(&self) -> Engine;
    fn run(&self, call: CliCall<'_>) -> std::io::Result<ProcessOutput>;
}

pub struct ProcessCli {
    program: PathBuf,
    engine: Engine,
}

impl ProcessCli {
    /// `BRIDGE_FACTORY_CONTAINER_ENGINE` (`docker`, `podman` or a path),
    /// else `docker` on `PATH`, else `podman`.
    pub fn detect(read: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let pick = |program: PathBuf| {
            let name = program.file_name().map(|name| name.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
            let engine = if name.contains("podman") { Engine::Podman } else { Engine::Docker };
            Self { program, engine }
        };
        if let Some(chosen) = read(ENGINE_ENV).map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) {
            return which::which(&chosen).ok().map(pick);
        }
        which::which("docker").or_else(|_| which::which("podman")).ok().map(pick)
    }
}

impl ContainerCli for ProcessCli {
    fn engine(&self) -> Engine {
        self.engine
    }

    fn run(&self, call: CliCall<'_>) -> std::io::Result<ProcessOutput> {
        let mut command = Command::new(&self.program);
        command.args(&call.args);
        run_process(command, call.stdin, call.timeout, call.max_output)
    }
}

#[derive(Debug, Clone)]
pub struct ContainerConfig {
    pub forwarder_image: String,
    /// The egress proxy's port on the host.
    pub proxy_port: u16,
    pub uid: u32,
    pub memory: String,
    pub pids_limit: u32,
    pub snapshot_capacity: usize,
    /// Where the git gateway forwards: `https://github.com`.
    pub git_upstream: String,
    pub exec_output_bytes: usize,
    /// Housekeeping calls (create, rm, inspect).
    pub cli_timeout: Duration,
    /// The snapshot install step.
    pub build_timeout: Duration,
    /// How deep the task checkout fetches.
    pub fetch_depth: u32,
    /// This Bridge's [`LABEL_INSTANCE`] value: stable across restarts so a
    /// restart reaps what a crash left behind.
    pub instance: String,
}

impl ContainerConfig {
    pub fn new(proxy_port: u16) -> Self {
        Self {
            forwarder_image: DEFAULT_FORWARDER_IMAGE.to_string(),
            proxy_port,
            uid: 1000,
            memory: "4g".into(),
            pids_limit: 1024,
            snapshot_capacity: 8,
            git_upstream: "https://github.com".into(),
            exec_output_bytes: super::sandbox::DEFAULT_EXEC_OUTPUT_BYTES,
            cli_timeout: Duration::from_secs(120),
            build_timeout: Duration::from_secs(30 * 60),
            fetch_depth: 50,
            instance: "default".into(),
        }
    }
}

struct CacheEntry {
    tag: String,
    last_used: u64,
}

/// Least-recently-used snapshot tags. The engine's image store is the truth
/// for what exists; this only orders eviction.
struct SnapshotCache {
    capacity: usize,
    clock: u64,
    loaded: bool,
    entries: Vec<CacheEntry>,
}

impl SnapshotCache {
    fn touch(&mut self, tag: &str) {
        self.clock += 1;
        match self.entries.iter_mut().find(|entry| entry.tag == tag) {
            Some(entry) => entry.last_used = self.clock,
            None => self.entries.push(CacheEntry { tag: tag.to_string(), last_used: self.clock }),
        }
    }

    /// Drop the least recently used tags beyond capacity, never one in use.
    fn evict(&mut self, in_use: &BTreeSet<String>) -> Vec<String> {
        let mut evicted = Vec::new();
        while self.entries.len() > self.capacity {
            let candidate = self
                .entries
                .iter()
                .enumerate()
                .filter(|(_, entry)| !in_use.contains(&entry.tag))
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(index, _)| index);
            let Some(index) = candidate else { break };
            evicted.push(self.entries.remove(index).tag);
        }
        evicted
    }
}

struct LiveContainer {
    image: String,
    redactor: Arc<Redactor>,
    token: Option<Arc<EphemeralToken>>,
}

pub struct ContainerSandboxProvider {
    cli: Arc<dyn ContainerCli>,
    proxy: Arc<EgressProxy>,
    minter: Option<Arc<dyn TokenMinter>>,
    config: ContainerConfig,
    cache: Mutex<SnapshotCache>,
    live: Mutex<BTreeMap<String, LiveContainer>>,
}

/// The names one sandbox's pieces go by.
pub fn names(id: &str) -> (String, String, String) {
    (format!("bridge-fx-{id}"), format!("bridge-fx-{id}-egress"), format!("bridge-fx-{id}-net"))
}

fn strings(parts: &[&str]) -> Vec<String> {
    parts.iter().map(ToString::to_string).collect()
}

/// A base ref git will take as a ref, not an option.
fn valid_base_ref(base: &str) -> bool {
    !base.is_empty()
        && base.len() <= 200
        && !base.starts_with('-')
        && !base.contains("..")
        && base.bytes().all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
}

fn already_gone(output: &ProcessOutput) -> bool {
    let stderr = output.stderr_text().to_ascii_lowercase();
    stderr.contains("no such") || stderr.contains("not found") || stderr.contains("does not exist")
}

/// Where the egress proxy must listen for the forwarder to reach it:
/// loopback when the engine runs in a VM (Docker Desktop, a Podman machine),
/// the default bridge's gateway for Docker on Linux. Rootless Podman on
/// Linux reaches the host through pasta, which Bridge does not drive yet.
pub fn proxy_bind_address(cli: &dyn ContainerCli) -> Result<IpAddr, SandboxError> {
    if !cfg!(target_os = "linux") {
        return Ok(IpAddr::V4(Ipv4Addr::LOCALHOST));
    }
    if cli.engine() == Engine::Podman {
        return Err(SandboxError::Unsupported("Podman on Linux is not supported yet: use Docker."));
    }
    let output = cli
        .run(CliCall {
            args: strings(&["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"]),
            stdin: None,
            timeout: Duration::from_secs(30),
            max_output: 4096,
        })
        .map_err(|error| SandboxError::Runtime(format!("docker could not run: {error}")))?;
    let text = String::from_utf8_lossy(&output.stdout);
    match text.trim().parse::<IpAddr>() {
        Ok(address) if output.success() => Ok(address),
        _ => Err(SandboxError::Runtime(format!("the default bridge network has no gateway: {}", output.stderr_text()))),
    }
}

impl ContainerSandboxProvider {
    pub fn new(cli: Arc<dyn ContainerCli>, proxy: Arc<EgressProxy>, minter: Option<Arc<dyn TokenMinter>>, config: ContainerConfig) -> Self {
        let cache = SnapshotCache { capacity: config.snapshot_capacity.max(1), clock: 0, loaded: false, entries: Vec::new() };
        Self { cli, proxy, minter, config, cache: Mutex::new(cache), live: Mutex::default() }
    }

    pub fn live_ids(&self) -> Vec<String> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect()
    }

    /// How many snapshot images the engine holds for Bridge, and how many
    /// the cache keeps before evicting.
    pub fn snapshot_counts(&self) -> (usize, usize) {
        self.load_cache();
        let cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        (cache.entries.len(), cache.capacity)
    }

    fn call(&self, args: Vec<String>, stdin: Option<&[u8]>, timeout: Duration, max_output: usize) -> Result<ProcessOutput, SandboxError> {
        self.cli
            .run(CliCall { args, stdin, timeout, max_output })
            .map_err(|error| SandboxError::Runtime(format!("{} could not run: {error}", self.cli.engine().name())))
    }

    fn housekeeping(&self, args: Vec<String>) -> Result<ProcessOutput, SandboxError> {
        self.call(args, None, self.config.cli_timeout, 1024 * 1024)
    }

    fn checked(&self, what: &str, args: Vec<String>, stdin: Option<&[u8]>) -> Result<ProcessOutput, SandboxError> {
        let output = self.call(args, stdin, self.config.cli_timeout, 1024 * 1024)?;
        if output.success() {
            Ok(output)
        } else if output.timed_out {
            Err(SandboxError::Runtime(format!("{what} timed out after {:?}", self.config.cli_timeout)))
        } else {
            Err(SandboxError::Runtime(format!("{what} failed: {}", output.stderr_text())))
        }
    }

    /// Pull `image` unless it is already present. Pulls get the build
    /// timeout, not the housekeeping one: a first pull can be slow.
    fn ensure_image(&self, image: &str) -> Result<(), SandboxError> {
        let present = self.housekeeping(vec!["image".into(), "inspect".into(), "--format".into(), "{{.Id}}".into(), image.to_string()])?;
        if present.success() {
            return Ok(());
        }
        let pulled = self.call(vec!["pull".into(), "--quiet".into(), image.to_string()], None, self.config.build_timeout, 1024 * 1024)?;
        if pulled.success() {
            Ok(())
        } else if pulled.timed_out {
            Err(SandboxError::Runtime(format!("pulling {image} timed out")))
        } else {
            Err(SandboxError::Runtime(format!("pulling {image} failed: {}", pulled.stderr_text())))
        }
    }

    /// Flags every container this provider starts carries.
    pub fn hardening(&self) -> Vec<String> {
        let mut flags = strings(&["--cap-drop", "ALL", "--security-opt", "no-new-privileges"]);
        flags.extend(["--pids-limit".into(), self.config.pids_limit.to_string(), "--memory".into(), self.config.memory.clone()]);
        flags
    }

    fn labels(&self, id: &str, run: &str, task: &str) -> Vec<String> {
        vec![
            "--label".into(),
            format!("{LABEL_SANDBOX}={id}"),
            "--label".into(),
            format!("{LABEL_INSTANCE}={}", self.config.instance),
            "--label".into(),
            format!("dev.bridge.factory.run={run}"),
            "--label".into(),
            format!("dev.bridge.factory.task={task}"),
        ]
    }

    /// The environment a sandbox container starts with. Nothing else from the
    /// host reaches it: the CLI passes only what `-e` names.
    fn sandbox_env(id: &str, pass: &str) -> Vec<String> {
        let proxy = format!("http://{id}:{pass}@{EGRESS_ALIAS}:{EGRESS_PORT}");
        let mut env = Vec::new();
        for (name, value) in [
            ("HTTPS_PROXY", proxy.as_str()),
            ("HTTP_PROXY", proxy.as_str()),
            ("https_proxy", proxy.as_str()),
            ("http_proxy", proxy.as_str()),
            // The gateway is spoken to directly, not through the proxy.
            ("NO_PROXY", EGRESS_ALIAS),
            ("no_proxy", EGRESS_ALIAS),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("HOME", "/tmp"),
        ] {
            env.push("-e".into());
            env.push(format!("{name}={value}"));
        }
        env
    }

    /// Create the internal network and the forwarder, and register the
    /// proxy grant.
    fn open_network(&self, id: &str, run: &str, task: &str, grant: SandboxGrant) -> Result<(), SandboxError> {
        let (_, sidecar, network) = names(id);
        let mut create = strings(&["network", "create", "--internal"]);
        create.extend(self.labels(id, run, task));
        create.push(network.clone());
        self.ensure_image(&self.config.forwarder_image)?;
        self.checked("network create", create, None)?;

        let mut forwarder = strings(&["run", "-d", "--name"]);
        forwarder.push(sidecar.clone());
        forwarder.extend(self.labels(id, run, task));
        forwarder.extend(strings(&["--network", "bridge", "--read-only", "--user", "65534:65534"]));
        forwarder.extend(strings(&["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "64m"]));
        if self.cli.engine() == Engine::Docker {
            forwarder.extend(strings(&["--add-host", "host.docker.internal:host-gateway"]));
        }
        forwarder.push(self.config.forwarder_image.clone());
        forwarder.push(format!("TCP-LISTEN:{EGRESS_PORT},fork,reuseaddr"));
        forwarder.push(format!("TCP:{}:{}", self.cli.engine().host_alias(), self.config.proxy_port));
        self.checked("start the egress forwarder", forwarder, None)?;

        let mut connect = strings(&["network", "connect", "--alias", EGRESS_ALIAS]);
        connect.push(network);
        connect.push(sidecar);
        self.checked("network connect", connect, None)?;
        self.proxy.register(grant);
        Ok(())
    }

    /// Remove a sandbox's containers and network. Missing pieces count as
    /// removed.
    fn remove_pieces(&self, id: &str) -> Vec<String> {
        let (container, sidecar, network) = names(id);
        let mut failures = Vec::new();
        for (what, args) in [
            ("remove the task container", vec!["rm".to_string(), "-f".into(), "-v".into(), container]),
            ("remove the forwarder", vec!["rm".to_string(), "-f".into(), sidecar]),
            ("remove the network", vec!["network".to_string(), "rm".into(), network]),
        ] {
            match self.housekeeping(args) {
                Ok(output) if output.success() || already_gone(&output) => {}
                Ok(output) => failures.push(format!("{what}: {}", output.stderr_text())),
                Err(error) => failures.push(format!("{what}: {error}")),
            }
        }
        failures
    }

    fn exec_args(&self, container: &str, spec_env: &BTreeMap<String, String>, workdir: &str, argv: &[String]) -> Vec<String> {
        let mut args = strings(&["exec", "--user"]);
        args.push(format!("{0}:{0}", self.config.uid));
        args.push("--workdir".into());
        args.push(workdir.to_string());
        for (name, value) in spec_env {
            args.push("-e".into());
            args.push(format!("{name}={value}"));
        }
        args.push(container.to_string());
        args.extend(argv.iter().cloned());
        args
    }

    /// Run a step inside a container and require success. Output is
    /// scrubbed before it can land in an error.
    fn step(&self, container: &str, argv: &[&str], timeout: Duration, redactor: &Redactor) -> Result<ProcessOutput, SandboxError> {
        let argv: Vec<String> = strings(argv);
        let output = self.call(self.exec_args(container, &BTreeMap::new(), WORKSPACE, &argv), None, timeout, 1024 * 1024)?;
        if output.success() {
            return Ok(output);
        }
        let (stderr, _) = redactor.text(&output.stderr_text());
        let what = if output.timed_out { "timed out" } else { "failed" };
        Err(SandboxError::Runtime(format!("`{}` {what}: {stderr}", argv.join(" "))))
    }

    fn prepare_inner(&self, id: &str, pass: &str, task: &TaskSpec, secrets: &ScopedSecretGrant, egress: &EgressPolicy, redactor: &Redactor) -> Result<(), SandboxError> {
        let image = task.snapshot.as_ref().map(|snapshot| snapshot.image.clone()).unwrap_or_default();
        let route = GitRoute {
            repo: task.repo.clone(),
            branch: task.branch.clone(),
            upstream: self.config.git_upstream.clone(),
            token: secrets.git_token.clone(),
        };
        let grant = SandboxGrant { sandbox_id: id.to_string(), pass: Zeroizing::new(pass.to_string()), policy: egress.clone(), git: Some(route), doors: None };
        self.open_network(id, &task.run_id, &task.task_id, grant)?;
        let (container, _, network) = names(id);
        let mut run = strings(&["run", "-d", "--init", "--name"]);
        run.push(container.clone());
        run.extend(self.labels(id, &task.run_id, &task.task_id));
        run.extend(self.hardening());
        run.extend(["--network".into(), network, "--user".into(), format!("{0}:{0}", self.config.uid)]);
        run.extend(["--workdir".into(), WORKSPACE.into(), "--entrypoint".into(), "tail".into()]);
        run.extend(Self::sandbox_env(id, pass));
        run.extend([image, "-f".into(), "/dev/null".into()]);
        self.checked("start the task container", run, None)?;

        let remote = format!("http://{id}:{pass}@{EGRESS_ALIAS}:{EGRESS_PORT}/git/{}/{}.git", task.repo.owner(), task.repo.name());
        let depth = format!("--depth={}", self.config.fetch_depth);
        let timeout = self.config.build_timeout;
        self.step(&container, &["git", "init", "-q"], timeout, redactor)?;
        self.step(&container, &["git", "remote", "add", "origin", &remote], timeout, redactor)?;
        self.step(&container, &["git", "fetch", "-q", &depth, "origin", &task.base_ref], timeout, redactor)?;
        self.step(&container, &["git", "checkout", "-q", "-B", task.branch.as_str(), "FETCH_HEAD"], timeout, redactor)?;
        Ok(())
    }

    fn live_redactor(&self, handle: &SandboxHandle) -> Result<Arc<Redactor>, SandboxError> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner).get(&handle.id).map(|live| live.redactor.clone()).ok_or_else(|| SandboxError::NotFound(handle.id.clone()))
    }

    // -- snapshots --------------------------------------------------------

    fn load_cache(&self) {
        if self.cache.lock().unwrap_or_else(PoisonError::into_inner).loaded {
            return;
        }
        let mut args = strings(&["image", "ls", "--filter"]);
        args.push(format!("label={LABEL_SNAPSHOT}"));
        args.extend(strings(&["--format", "{{.Repository}}:{{.Tag}}"]));
        let listed = self.housekeeping(args).ok().filter(ProcessOutput::success);
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(listed) = listed {
            for tag in String::from_utf8_lossy(&listed.stdout).lines().map(str::trim).filter(|tag| tag.starts_with("bridge-factory-snapshot:")) {
                if !cache.entries.iter().any(|entry| entry.tag == tag) {
                    // Found on disk: older than anything used this session.
                    cache.entries.push(CacheEntry { tag: tag.to_string(), last_used: 0 });
                }
            }
        }
        cache.loaded = true;
    }

    /// The image id of `tag` if it is the snapshot for `digest`.
    fn inspect_snapshot(&self, tag: &str, digest: &str) -> Result<Option<String>, SandboxError> {
        let format = format!("{{{{.Id}}}} {{{{index .Config.Labels \"{LABEL_SNAPSHOT}\"}}}}");
        let output = self.housekeeping(vec!["image".into(), "inspect".into(), "--format".into(), format, tag.to_string()])?;
        if !output.success() {
            return Ok(None);
        }
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let mut parts = text.split_whitespace();
        let (Some(id), Some(label)) = (parts.next(), parts.next()) else { return Ok(None) };
        let id = if id.starts_with("sha256:") { id.to_string() } else { format!("sha256:{id}") };
        Ok((label == digest).then_some(id))
    }

    fn in_use(&self) -> BTreeSet<String> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner).values().map(|live| live.image.clone()).collect()
    }

    fn remember(&self, tag: &str) {
        let evicted = {
            let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
            cache.touch(tag);
            cache.evict(&self.in_use())
        };
        for old in evicted {
            self.housekeeping(vec!["image".into(), "rm".into(), old]).ok();
        }
    }

    fn snapshot_tar(&self, recipe: &SnapshotRecipe) -> Result<Vec<u8>, SandboxError> {
        let mut builder = tar::Builder::new(Vec::new());
        let uid = u64::from(self.config.uid);
        let mut dirs = BTreeSet::from(["workspace".to_string()]);
        for lockfile in &recipe.lockfiles {
            let mut parent = std::path::Path::new(&lockfile.path).parent();
            while let Some(dir) = parent.filter(|dir| !dir.as_os_str().is_empty()) {
                dirs.insert(format!("workspace/{}", dir.to_string_lossy()));
                parent = dir.parent();
            }
        }
        let fail = |error: std::io::Error| SandboxError::Runtime(format!("could not pack the lockfiles: {error}"));
        for dir in dirs {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Directory);
            header.set_mode(0o755);
            header.set_uid(uid);
            header.set_gid(uid);
            header.set_size(0);
            builder.append_data(&mut header, format!("{dir}/"), std::io::empty()).map_err(fail)?;
        }
        for lockfile in &recipe.lockfiles {
            let mut header = tar::Header::new_gnu();
            header.set_mode(0o644);
            header.set_uid(uid);
            header.set_gid(uid);
            header.set_size(lockfile.contents.len() as u64);
            builder.append_data(&mut header, format!("workspace/{}", lockfile.path), lockfile.contents.as_slice()).map_err(fail)?;
        }
        builder.into_inner().map_err(fail)
    }

    fn build_snapshot(&self, id: &str, pass: &str, key: &SnapshotKey, recipe: &SnapshotRecipe, redactor: &Redactor) -> Result<String, SandboxError> {
        let digest = key.digest();
        self.ensure_image(&recipe.base_image)?;
        let grant = SandboxGrant { sandbox_id: id.to_string(), pass: Zeroizing::new(pass.to_string()), policy: recipe.egress()?, git: None, doors: None };
        self.open_network(id, "snapshot", &digest[..16], grant)?;
        let (container, _, network) = names(id);
        let mut create = strings(&["create", "--init", "--name"]);
        create.push(container.clone());
        create.extend(self.labels(id, "snapshot", &digest[..16]));
        create.extend(self.hardening());
        create.extend(["--network".into(), network, "--user".into(), format!("{0}:{0}", self.config.uid)]);
        create.extend(["--workdir".into(), WORKSPACE.into(), "--entrypoint".into(), "tail".into()]);
        create.extend(Self::sandbox_env(id, pass));
        create.extend([recipe.base_image.clone(), "-f".into(), "/dev/null".into()]);
        self.checked("create the snapshot container", create, None)?;
        let tar = self.snapshot_tar(recipe)?;
        self.checked("copy the lockfiles", vec!["cp".into(), "-a".into(), "-".into(), format!("{container}:/")], Some(&tar))?;
        self.checked("start the snapshot container", vec!["start".into(), container.clone()], None)?;
        let install: Vec<&str> = recipe.install.iter().map(String::as_str).collect();
        self.step(&container, &install, self.config.build_timeout, redactor)?;
        self.step(&container, &["git", "--version"], self.config.cli_timeout, redactor)
            .map_err(|_| SandboxError::invalid("snapshot_without_git", "The snapshot image has no git, which the task checkout needs."))?;
        let tag = key.tag();
        let mut commit = strings(&["commit", "--change"]);
        commit.push(format!("LABEL {LABEL_SNAPSHOT}={digest}"));
        commit.extend(["--change".into(), format!("USER {0}:{0}", self.config.uid)]);
        commit.extend(["--change".into(), format!("WORKDIR {WORKSPACE}")]);
        commit.extend([container, tag.clone()]);
        self.checked("commit the snapshot", commit, None)?;
        self.inspect_snapshot(&tag, &digest)?
            .ok_or_else(|| SandboxError::Runtime("the committed snapshot could not be inspected".into()))
    }

    /// Remove labelled containers and networks no live sandbox owns, as a
    /// crash leaves them. Returns how many pieces were removed.
    pub fn reap_orphans(&self) -> Result<usize, SandboxError> {
        let live: BTreeSet<String> = self.live_ids().into_iter().collect();
        let owner = |name: &str| -> Option<String> {
            let rest = name.strip_prefix("bridge-fx-")?;
            let id = rest.strip_suffix("-egress").or_else(|| rest.strip_suffix("-net")).unwrap_or(rest);
            Some(id.to_string())
        };
        let mut removed = 0;
        let filter = format!("label={LABEL_INSTANCE}={}", self.config.instance);
        let containers = self.checked("list containers", vec!["ps".into(), "-a".into(), "--filter".into(), filter.clone(), "--format".into(), "{{.Names}}".into()], None)?;
        for name in String::from_utf8_lossy(&containers.stdout).lines().map(str::trim) {
            if owner(name).is_some_and(|id| !live.contains(&id)) {
                let output = self.housekeeping(vec!["rm".into(), "-f".into(), "-v".into(), name.to_string()])?;
                removed += usize::from(output.success());
            }
        }
        let networks = self.checked("list networks", vec!["network".into(), "ls".into(), "--filter".into(), filter, "--format".into(), "{{.Name}}".into()], None)?;
        for name in String::from_utf8_lossy(&networks.stdout).lines().map(str::trim) {
            if let Some(id) = owner(name).filter(|id| !live.contains(id)) {
                let output = self.housekeeping(vec!["network".into(), "rm".into(), name.to_string()])?;
                removed += usize::from(output.success());
                self.proxy.unregister(&id);
            }
        }
        Ok(removed)
    }

    fn info_checks(&self, info: &Value) -> (Option<String>, Option<bool>, bool) {
        let engine = self.cli.engine();
        let version = match engine {
            Engine::Docker => info.get("ServerVersion"),
            Engine::Podman => info.pointer("/version/Version"),
        }
        .and_then(Value::as_str)
        .map(str::to_string);
        let rootless = match engine {
            Engine::Docker => info
                .get("SecurityOptions")
                .and_then(Value::as_array)
                .map(|options| options.iter().filter_map(Value::as_str).any(|option| option.contains("name=rootless"))),
            Engine::Podman => info.pointer("/host/security/rootless").and_then(Value::as_bool),
        };
        let os = info.get("OperatingSystem").and_then(Value::as_str).unwrap_or_default();
        let vm = cfg!(any(target_os = "macos", target_os = "windows")) || os.contains("Docker Desktop");
        (version, rootless, vm)
    }
}

impl SandboxProvider for ContainerSandboxProvider {
    fn kind(&self) -> SandboxProviderKind {
        SandboxProviderKind::Container
    }

    fn preflight(&self, request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        let engine = self.cli.engine();
        let mut checks = Vec::new();
        let info = self.housekeeping(vec!["info".into(), "--format".into(), "{{json .}}".into()]);
        let info = match info {
            Ok(output) if output.success() => serde_json::from_slice::<Value>(&output.stdout).ok(),
            Ok(output) => {
                checks.push(PreflightCheck::new("engine_reachable", false, output.stderr_text()));
                None
            }
            Err(error) => {
                checks.push(PreflightCheck::new("engine_reachable", false, error.to_string()));
                None
            }
        };
        let default_caps = super::sandbox::SandboxCapabilities {
            max_cpus: super::sandbox::DEFAULT_AUTO_CPUS,
            max_memory_mib: super::sandbox::parse_memory_mib(&self.config.memory),
            max_disk_gib: super::sandbox::DEFAULT_AUTO_DISK_GIB,
            gpu: None,
        };
        let Some(info) = info else {
            return Ok(PreflightReport {
                kind: self.kind(),
                available: false,
                engine: Some(engine.name().into()),
                version: None,
                rootless: None,
                vm_isolated: None,
                egress_enforced: true,
                checks,
                capabilities: default_caps,
            });
        };
        checks.push(PreflightCheck::new("engine_reachable", true, format!("{} answered", engine.name())));
        let (version, rootless, vm) = self.info_checks(&info);
        let contained = rootless == Some(true) || vm;
        checks.push(PreflightCheck::new(
            "rootless_or_vm",
            contained,
            if contained {
                "the engine runs rootless or inside a VM"
            } else {
                "the engine runs as root on this host: containers still drop every capability and run as uid 1000"
            },
        ));
        checks.push(PreflightCheck::new("egress_proxy", true, format!("listening on port {}", self.config.proxy_port)));
        if request.check_images {
            let present = self
                .housekeeping(vec!["image".into(), "inspect".into(), "--format".into(), "{{.Id}}".into(), self.config.forwarder_image.clone()])
                .is_ok_and(|output| output.success());
            checks.push(PreflightCheck::new(
                "forwarder_image",
                present,
                if present { "present" } else { "not pulled yet: the first sandbox pulls it" },
            ));
        }
        let max_cpus = info
            .get("NCPU")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v > 0)
            .unwrap_or(default_caps.max_cpus);
        let max_memory_mib = info
            .get("MemTotal")
            .and_then(Value::as_u64)
            .map(|bytes| bytes / (1024 * 1024))
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v > 0)
            .unwrap_or(default_caps.max_memory_mib);
        Ok(PreflightReport {
            kind: self.kind(),
            available: true,
            engine: Some(engine.name().into()),
            version,
            rootless,
            vm_isolated: Some(vm),
            egress_enforced: true,
            checks,
            capabilities: super::sandbox::SandboxCapabilities {
                max_cpus,
                max_memory_mib,
                max_disk_gib: default_caps.max_disk_gib,
                gpu: None,
            },
        })
    }

    fn snapshot_build(&self, key: &SnapshotKey, recipe: &SnapshotRecipe) -> Result<SnapshotHandle, SandboxError> {
        recipe.validate()?;
        if *key != recipe.key(&key.owner_id, &key.repo_id) {
            return Err(SandboxError::invalid("snapshot_key_mismatch", "The snapshot key does not match the recipe."));
        }
        self.load_cache();
        let (tag, digest) = (key.tag(), key.digest());
        if let Some(image_id) = self.inspect_snapshot(&tag, &digest)? {
            self.remember(&tag);
            return Ok(SnapshotHandle { key_digest: digest, image: tag, image_id, hit: true });
        }
        let id = new_sandbox_id()?;
        let pass = random_hex(32)?;
        let redactor = Redactor::for_sandbox(&id, &pass, None);
        let built = self.build_snapshot(&id, &pass, key, recipe, &redactor);
        let leftovers = self.remove_pieces(&id);
        self.proxy.unregister(&id);
        let image_id = built?;
        if !leftovers.is_empty() {
            return Err(SandboxError::Teardown(leftovers));
        }
        self.remember(&tag);
        Ok(SnapshotHandle { key_digest: digest, image: tag, image_id, hit: false })
    }

    fn prepare(&self, task: &TaskSpec, egress: &EgressPolicy, secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError> {
        secrets.refuse_injected("container")?;
        let snapshot = task.snapshot.as_ref().ok_or_else(|| SandboxError::invalid("no_snapshot", "A container sandbox boots from a snapshot."))?;
        if !valid_base_ref(&task.base_ref) {
            return Err(SandboxError::invalid("invalid_base_ref", format!("`{}` is not a branch or commit name.", task.base_ref)));
        }
        if let Some(token) = &secrets.git_token {
            if token.repo != task.repo {
                return Err(SandboxError::invalid("token_repo_mismatch", "The token was minted for another repository."));
            }
        }
        let id = new_sandbox_id()?;
        let pass = random_hex(32)?;
        let redactor = Arc::new(Redactor::for_sandbox(&id, &pass, secrets.git_token.as_deref()));
        // Count the image in use before it boots, so eviction cannot race it.
        self.live.lock().unwrap_or_else(PoisonError::into_inner).insert(
            id.clone(),
            LiveContainer { image: snapshot.image.clone(), redactor: redactor.clone(), token: secrets.git_token.clone() },
        );
        let handle = SandboxHandle {
            id: id.clone(),
            kind: self.kind(),
            run_id: task.run_id.clone(),
            task_id: task.task_id.clone(),
            sandbox_digest: Some(snapshot.image_id.clone()),
            created_at: Utc::now(),
        };
        if let Err(error) = self.prepare_inner(&id, &pass, task, secrets, egress, &redactor) {
            // Whatever started is removed and the token revoked.
            self.teardown(&handle).ok();
            return Err(error);
        }
        Ok(handle)
    }

    fn exec(&self, handle: &SandboxHandle, spec: &ExecSpec) -> Result<ExecOutput, SandboxError> {
        validate_exec(spec)?;
        let redactor = self.live_redactor(handle)?;
        let (container, _, _) = names(&handle.id);
        let workdir = spec.workdir.as_ref().map_or_else(|| WORKSPACE.to_string(), |dir| format!("{WORKSPACE}/{dir}"));
        let args = self.exec_args(&container, &spec.env, &workdir, &spec.argv);
        let output = self.call(args, None, spec.timeout, self.config.exec_output_bytes)?;
        Ok(scrubbed_exec(output, &redactor))
    }

    fn collect_artifacts(&self, handle: &SandboxHandle, paths: &[String]) -> Result<Vec<CollectedArtifact>, SandboxError> {
        validate_artifact_paths(paths)?;
        let redactor = self.live_redactor(handle)?;
        let (container, _, _) = names(&handle.id);
        let mut total = 0u64;
        let mut artifacts = Vec::new();
        for path in paths {
            let requested = format!("{WORKSPACE}/{path}");
            let resolved = self.step(&container, &["readlink", "-f", "--", &requested], self.config.cli_timeout, &redactor)?;
            let resolved = String::from_utf8_lossy(&resolved.stdout).trim().to_string();
            if resolved != requested {
                return Err(SandboxError::invalid("invalid_artifact_path", format!("`{path}` leaves the workspace or goes through a link.")));
            }
            let output = self.call(
                vec!["cp".into(), format!("{container}:{requested}"), "-".into()],
                None,
                self.config.cli_timeout,
                usize::try_from(MAX_ARTIFACT_CALL_BYTES).unwrap_or(usize::MAX) + 1024 * 1024,
            )?;
            if !output.success() {
                return Err(SandboxError::invalid("invalid_artifact_path", format!("`{path}` could not be copied: {}", output.stderr_text())));
            }
            if output.truncated {
                return Err(SandboxError::invalid("artifact_too_large", "The artifacts are larger than 200 MiB together."));
            }
            let parent = std::path::Path::new(path).parent().map(|dir| dir.to_string_lossy().to_string()).unwrap_or_default();
            for (inner, bytes) in read_artifact_tar(&output.stdout, &mut total)? {
                let full = if parent.is_empty() { inner } else { format!("{parent}/{inner}") };
                artifacts.push(scrubbed_artifact(full, &bytes, &redactor));
            }
        }
        Ok(artifacts)
    }

    fn export_file(&self, handle: &SandboxHandle, path: &str, dest: &std::path::Path, max_bytes: u64) -> Result<super::sandbox::ExportedFile, SandboxError> {
        super::sandbox::validate_export_request(path, max_bytes)?;
        let redactor = self.live_redactor(handle)?;
        let (container, _, _) = names(&handle.id);
        let requested = format!("{WORKSPACE}/{path}");
        let resolved = self.step(&container, &["readlink", "-f", "--", &requested], self.config.cli_timeout, &redactor)?;
        let resolved = String::from_utf8_lossy(&resolved.stdout).trim().to_string();
        if resolved != requested {
            return Err(SandboxError::invalid("invalid_artifact_path", format!("`{path}` leaves the workspace or goes through a link.")));
        }
        let stat = self.step(&container, &["stat", "-c", "%F:%s", "--", &requested], self.config.cli_timeout, &redactor)?;
        let stat_text = String::from_utf8_lossy(&stat.stdout).trim().to_string();
        let (kind, size_str) = stat_text
            .rsplit_once(':')
            .ok_or_else(|| SandboxError::invalid("invalid_artifact_path", format!("`{path}` could not be inspected.")))?;
        if kind != "regular file" && kind != "regular empty file" {
            return Err(SandboxError::invalid("invalid_artifact_path", format!("`{path}` is not a regular file.")));
        }
        let size: u64 = size_str
            .parse()
            .map_err(|_| SandboxError::invalid("invalid_artifact_path", format!("`{path}` size is invalid.")))?;
        if size > max_bytes {
            return Err(SandboxError::invalid(
                "artifact_too_large",
                format!("`{path}` ({size} bytes) exceeds the export limit of {max_bytes} bytes."),
            ));
        }
        let staged = std::env::temp_dir().join(format!("bridge-ctr-export-{}", new_sandbox_id()?));
        let output = self.call(
            vec!["cp".into(), format!("{container}:{requested}"), staged.to_string_lossy().to_string()],
            None,
            self.config.cli_timeout,
            64 * 1024,
        );
        let result = match output {
            Ok(out) if out.success() => std::fs::symlink_metadata(&staged)
                .map_err(|error| SandboxError::Runtime(format!("stat copied `{path}`: {error}")))
                .and_then(|meta| {
                    if !meta.is_file() {
                        return Err(SandboxError::invalid("invalid_artifact_path", format!("`{path}` is not a regular file.")));
                    }
                    let mut file = std::fs::File::open(&staged)
                        .map_err(|error| SandboxError::Runtime(format!("open copied `{path}`: {error}")))?;
                    super::sandbox::stream_scrub_and_hash(&mut file, path, dest, max_bytes, &redactor)
                }),
            Ok(out) => Err(SandboxError::invalid("invalid_artifact_path", format!("`{path}` could not be copied: {}", out.stderr_text()))),
            Err(error) => Err(error),
        };
        if staged.is_dir() {
            std::fs::remove_dir_all(&staged).ok();
        } else {
            std::fs::remove_file(&staged).ok();
        }
        result
    }

    fn teardown(&self, handle: &SandboxHandle) -> Result<(), SandboxError> {
        let live = self.live.lock().unwrap_or_else(PoisonError::into_inner).remove(&handle.id);
        let mut failures = self.remove_pieces(&handle.id);
        self.proxy.unregister(&handle.id);
        if let Some(token) = live.and_then(|live| live.token) {
            match &self.minter {
                Some(minter) => {
                    if let Err(error) = minter.revoke(&token) {
                        failures.push(format!("revoke the GitHub token: {error}"));
                    }
                }
                None => failures.push("revoke the GitHub token: no minter is configured".into()),
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(SandboxError::Teardown(failures))
        }
    }
}

/// Regular files from a `cp ... -` tar stream. Links and anything that is
/// not a file or directory are refused; sizes are bounded.
pub fn read_artifact_tar(bytes: &[u8], total: &mut u64) -> Result<Vec<(String, Vec<u8>)>, SandboxError> {
    let refused = |reason: String| SandboxError::invalid("invalid_artifact_path", reason);
    let mut archive = tar::Archive::new(bytes);
    let mut files = Vec::new();
    let entries = archive.entries().map_err(|error| refused(format!("the copy is not a tar stream: {error}")))?;
    for entry in entries {
        let mut entry = entry.map_err(|error| refused(format!("the copy is not a tar stream: {error}")))?;
        let path = entry.path().map_err(|_| refused("an entry has no path".into()))?.to_string_lossy().trim_end_matches('/').to_string();
        match entry.header().entry_type() {
            tar::EntryType::Directory => continue,
            tar::EntryType::Regular | tar::EntryType::Continuous => {}
            _ => return Err(refused(format!("`{path}` is a link or special file"))),
        }
        if !is_contained_path(&path) {
            return Err(refused(format!("`{path}` leaves the workspace")));
        }
        let size = entry.size();
        if size > MAX_ARTIFACT_FILE_BYTES {
            return Err(SandboxError::invalid("artifact_too_large", format!("`{path}` is larger than 50 MiB.")));
        }
        *total += size;
        if *total > MAX_ARTIFACT_CALL_BYTES {
            return Err(SandboxError::invalid("artifact_too_large", "The artifacts are larger than 200 MiB together."));
        }
        let mut data = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
        entry.read_to_end(&mut data).map_err(|error| refused(format!("`{path}` could not be read: {error}")))?;
        files.push((path, data));
    }
    Ok(files)
}

#[cfg(test)]
#[path = "sandbox_container_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "sandbox_docker_tests.rs"]
mod docker_tests;
