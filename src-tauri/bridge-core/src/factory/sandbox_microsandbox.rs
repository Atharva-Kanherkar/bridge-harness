//! Local microVMs through microsandbox (`msb`).
//!
//! Each task gets its own microVM (libkrun on Apple Silicon's
//! Hypervisor.framework, or Linux KVM) with root and open internet inside.
//! The edge refuses private networks, the host and cloud metadata, and msb
//! terminates every packet in a user-space stack on the host, so there is no
//! route around it.
//!
//! Bridge drives the `msb` CLI instead of linking the `microsandbox` crate:
//! that crate's sqlx and Bridge's rusqlite need different `libsqlite3-sys`
//! versions, and Cargo links only one. Every call runs with a cleared
//! environment, a Bridge-owned `MSB_HOME`, and an empty Bridge-owned
//! `DOCKER_CONFIG`. Without that, image pulls run the person's Docker
//! credential helper, which never returns without Docker Desktop and would
//! hand the pull their registry logins. `MSB_HOME` must stay short: msb puts
//! Unix sockets under it, and macOS caps a socket path at 104 bytes.
//!
//! The repository goes in and the task branch comes out as git bundles, as
//! for E2B. No GitHub token enters the VM. An injected secret reaches `msb
//! create` only through its environment (`--secret ENV@host`): the VM sees a
//! placeholder, and msb's host-side proxy swaps in the value on requests to
//! the allowed hosts and refuses the placeholder anywhere else.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use chrono::Utc;

use super::egress::{EgressMode, EgressPolicy};
use super::git_tokens::TaskBranch;
use super::sandbox::{
    fetch_bundled_branch, is_ancestor, is_object_id, new_sandbox_id, resolve_base, run_process, scrubbed_artifact, scrubbed_exec, validate_artifact_paths, validate_exec,
    write_base_bundle, CollectedArtifact, ExecOutput, ExecSpec, ExportedBranch, PreflightCheck, PreflightReport, PreflightRequest, ProcessOutput,
    Redactor, SandboxError, SandboxHandle, SandboxProvider, SandboxProviderKind, ScopedSecretGrant, TaskSpec, DEFAULT_EXEC_OUTPUT_BYTES,
    FALLBACK_COMMITTER, MAX_ARTIFACT_CALL_BYTES, MAX_ARTIFACT_FILE_BYTES, MAX_BUNDLE_BYTES,
};

/// A path to `msb`, or a name on PATH. Default: `msb` on PATH.
pub const MSB_BIN_ENV: &str = "BRIDGE_FACTORY_MSB_BIN";
/// The OCI image tasks boot from.
pub const MSB_IMAGE_ENV: &str = "BRIDGE_FACTORY_MSB_IMAGE";
/// Where msb keeps its state. Default: `~/.bridge/msb/<first 6 of instance>`.
pub const MSB_HOME_ENV: &str = "BRIDGE_FACTORY_MSB_HOME";
/// git, node and python3: enough for the agent harnesses to install.
pub const DEFAULT_MSB_IMAGE: &str = "node:22-bookworm";
/// The task's repository inside the VM.
pub const MSB_WORKSPACE: &str = "/workspace";
/// Where bundles land inside the VM.
const MSB_BUNDLES: &str = "/var/lib/bridge-factory";
const INSTALL_HINT: &str = "Install microsandbox (`brew install superradcompany/tap/microsandbox`) or set BRIDGE_FACTORY_MSB_BIN.";
const QUICK_TIMEOUT: Duration = Duration::from_secs(60);
const SETUP_TIMEOUT: Duration = Duration::from_secs(600);
/// Creating a VM may pull its image first.
const CREATE_TIMEOUT: Duration = Duration::from_secs(900);
/// Extra time Bridge waits past a command's own timeout for msb to report it.
const EXEC_GRACE: Duration = Duration::from_secs(30);
/// Headroom added to `max_wall_clock_secs` when computing `msb create --max-duration`
/// so the host wall-clock deadline fires before the VM is hard-killed and post-run
/// evidence/branch export can finish cleanly.
pub const MSB_DURATION_MARGIN_SECS: u64 = 300;
/// A label on every Factory VM, so they can be found after a crash.
pub const MSB_LABEL: &str = "bridge-factory";

/// One `msb` invocation.
pub struct MsbCall<'a> {
    pub args: Vec<String>,
    /// Extra environment for this call only: the values of injected secrets,
    /// which must never be in `args`.
    pub env: Vec<(&'a str, &'a str)>,
    pub timeout: Duration,
    pub max_output: usize,
}

/// The `msb` CLI. Tests substitute a fake VM.
pub trait MsbCli: Send + Sync {
    fn run(&self, call: MsbCall<'_>) -> std::io::Result<ProcessOutput>;

    /// The `MSB_HOME` msb runs with, when Bridge chose it.
    fn msb_home(&self) -> Option<PathBuf> {
        None
    }
}

/// What msb adds under `MSB_HOME` for a VM's control socket:
/// `/run/sandboxes/<24 hex>/control.sock`.
const SOCKET_SUFFIX_BYTES: usize = 52;
/// The longest Unix socket path, less its terminating NUL.
const MAX_SOCKET_PATH_BYTES: usize = if cfg!(target_os = "macos") { 103 } else { 107 };

/// Whether msb's sockets fit under `home`.
fn socket_room(home: &Path) -> Result<(), String> {
    let len = home.as_os_str().len() + SOCKET_SUFFIX_BYTES;
    if len <= MAX_SOCKET_PATH_BYTES {
        Ok(())
    } else {
        Err(format!(
            "msb's state directory {} is too long for its Unix sockets ({len} of {MAX_SOCKET_PATH_BYTES} bytes); set {MSB_HOME_ENV} to a shorter path",
            home.display()
        ))
    }
}

/// The real `msb`, run with a cleared environment.
pub struct ProcessMsb {
    program: PathBuf,
    /// Holds `home` (msb's `MSB_HOME`) and `docker` (an empty Docker config).
    state: PathBuf,
}

impl ProcessMsb {
    /// `BRIDGE_FACTORY_MSB_BIN` (a path or a name on PATH), else `msb` on
    /// PATH. `state` must be a short path (see the module docs).
    pub fn detect(read_env: impl Fn(&str) -> Option<String>, state: PathBuf) -> Result<Self, String> {
        let program = match read_env(MSB_BIN_ENV).map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) {
            Some(chosen) => which::which(&chosen).map_err(|_| format!("{MSB_BIN_ENV}={chosen} is not an executable"))?,
            None => which::which("msb").map_err(|_| format!("msb is not on PATH. {INSTALL_HINT}"))?,
        };
        Ok(Self { program, state })
    }

    /// One letter, to leave msb's socket paths room.
    fn home_dir(&self) -> PathBuf {
        self.state.join("m")
    }

    fn docker_config(&self) -> PathBuf {
        self.state.join("d")
    }
}

impl MsbCli for ProcessMsb {
    fn run(&self, call: MsbCall<'_>) -> std::io::Result<ProcessOutput> {
        let home = self.home_dir();
        let docker = self.docker_config();
        // msb's database, sockets and VM disks live here: this user only. A
        // state directory the person chose keeps its own mode.
        if !self.state.exists() {
            private_dir(&self.state, false)?;
        }
        private_dir(&home, true)?;
        private_dir(&docker, true)?;
        let config = docker.join("config.json");
        if !config.exists() {
            // Written aside and linked into place, so a concurrent msb never
            // reads a half-written file and an existing one is never touched.
            let mut staged = tempfile::NamedTempFile::new_in(&docker)?;
            std::io::Write::write_all(&mut staged, b"{}\n")?;
            match staged.persist_noclobber(&config) {
                Ok(_) => {}
                Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.error),
            }
        }
        let mut command = Command::new(&self.program);
        // The call's variables first, so Bridge's own always win.
        command
            .args(&call.args)
            .env_clear()
            .envs(call.env.iter().copied())
            .env("PATH", std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()))
            .env("HOME", &self.state)
            .env("TMPDIR", std::env::temp_dir())
            .env("MSB_HOME", &home)
            .env("DOCKER_CONFIG", &docker);
        run_process(command, None, call.timeout, call.max_output)
    }

    fn msb_home(&self) -> Option<PathBuf> {
        Some(self.home_dir())
    }
}

/// The default `MSB_HOME` parent for the Bridge whose instance label is
/// `instance`: short enough for msb's sockets.
pub fn default_state_dir(read_env: impl Fn(&str) -> Option<String>, instance: &str) -> Option<PathBuf> {
    if let Some(chosen) = read_env(MSB_HOME_ENV).map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(chosen));
    }
    let home = read_env("HOME").filter(|value| !value.is_empty())?;
    let short: String = instance.chars().take(6).collect();
    Some(Path::new(&home).join(".bridge").join("msb").join(short))
}

/// Whether this machine can run microsandbox VMs at all.
pub fn host_support() -> Result<(), String> {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Ok(())
    } else if cfg!(target_os = "macos") {
        Err("microsandbox needs Apple Silicon; this is an Intel Mac".into())
    } else if cfg!(target_os = "linux") {
        if Path::new("/dev/kvm").exists() {
            Ok(())
        } else {
            Err("microsandbox needs KVM, and /dev/kvm does not exist".into())
        }
    } else {
        Err("microsandbox runs on Apple Silicon Macs and Linux with KVM".into())
    }
}

#[derive(Debug, Clone)]
pub struct MicrosandboxConfig {
    pub image: String,
    pub cpus: u32,
    /// msb's size syntax, such as `4G`.
    pub memory: String,
    /// msb's duration syntax, such as `6h`: the VM is killed after this even
    /// if Bridge is gone.
    pub max_duration: String,
}

impl MicrosandboxConfig {
    pub fn from_env(read_env: impl Fn(&str) -> Option<String>) -> Self {
        let image = read_env(MSB_IMAGE_ENV).map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
        Self { image: image.unwrap_or_else(|| DEFAULT_MSB_IMAGE.into()), cpus: 4, memory: "4G".into(), max_duration: "6h".into() }
    }
}

/// Metadata endpoints outside msb's `meta` group, which is only
/// 169.254.169.254: Alibaba Cloud, Oracle Cloud and AWS over IPv6, as
/// `egress::classify` names them.
const EXTRA_METADATA: [&str; 3] = ["100.100.100.200/32", "192.0.0.192/32", "[fd00:ec2::254/128]"];

/// The `msb create` flags for an egress policy.
///
/// Explicit rules run before the `--net` profile and the first match wins,
/// so every policy starts with the same refusals, ahead of any `allow@`:
/// gateway DNS is allowed first (msb's `host` group also matches DNS queries
/// to the gateway, so `deny@host` before it would end all DNS), then cloud
/// metadata and the host are denied. An opened private network that covers
/// the gateway or the host's LAN address therefore still cannot reach them.
///
/// - Guardrail: msb's `public` profile (public addresses only) plus the
///   policy's private networks.
/// - Allowlist: nothing but gateway DNS, the policy's host rules and its
///   private networks. With `--net-strict` (msb's default) a host rule needs
///   TLS interception on its port, so every distinct port is passed with
///   `--tls-intercept-port` (an explicit list replaces msb's default 443).
///   Private networks alone need no interception.
/// - An allowlist with no rules and no private networks: no network.
pub fn msb_network_args(egress: &EgressPolicy) -> Vec<String> {
    let private = egress.private_networks().iter().map(|net| format!("allow@{}", msb_cidr(net)));
    let mut rules: Vec<String> = vec!["allow@dns".into(), "deny@meta".into()];
    rules.extend(EXTRA_METADATA.iter().map(|cidr| format!("deny@{cidr}")));
    rules.push("deny@host".into());
    let mut intercept_ports = std::collections::BTreeSet::new();
    let profile = match egress.mode() {
        EgressMode::Guardrail => {
            rules.extend(private);
            "public"
        }
        EgressMode::Allowlist if egress.rules().is_empty() && egress.private_networks().is_empty() => return vec!["--no-net".into()],
        EgressMode::Allowlist => {
            for host in egress.rules() {
                // `HostRule` displays as `name:port` or `*.name:port`.
                let text = host.to_string();
                let name = text.rsplit_once(':').map_or(text.as_str(), |(name, _)| name);
                rules.push(format!("allow@{name}:tcp:{}", host.port()));
                intercept_ports.insert(host.port());
            }
            rules.extend(private);
            "none"
        }
    };
    let mut args = vec!["--net".to_string(), profile.to_string()];
    for rule in rules {
        args.push("--net-rule".into());
        args.push(rule);
    }
    if !intercept_ports.is_empty() {
        args.push("--tls-intercept".into());
        for port in intercept_ports {
            args.push("--tls-intercept-port".into());
            args.push(port.to_string());
        }
    }
    args
}

/// A network as an msb rule target: msb splits a rule on `:`, so an IPv6
/// network goes in brackets.
fn msb_cidr(net: &ipnet::IpNet) -> String {
    match net {
        ipnet::IpNet::V6(_) => format!("[{net}]"),
        ipnet::IpNet::V4(_) => net.to_string(),
    }
}

struct LiveVm {
    name: String,
    redactor: Redactor,
    repo: PathBuf,
    base: String,
    branch: TaskBranch,
    /// A host directory for bundles and artifacts on their way in or out.
    staging: PathBuf,
}

/// Upper resource bounds probed from the local host for microsandbox preflight.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostResourceLimits {
    pub max_cpus: u32,
    pub max_memory_mib: u32,
    pub max_disk_gib: u32,
}

const MIN_PROBED_MEMORY_MIB: u32 = 512;
const SNAPSHOT_GROUP_PREFIX: &str = "bridge-snap-";

/// Probes local host CPU, RAM (capped at 75% to leave headroom for the host OS),
/// and available disk space on the filesystem backing `disk_path`.
pub fn probe_host_limits(disk_path: &Path) -> HostResourceLimits {
    let max_cpus = std::thread::available_parallelism()
        .map(|count| u32::try_from(count.get()).unwrap_or(u32::MAX))
        .unwrap_or(1)
        .max(1);
    let max_memory_mib = probe_host_memory_mib().unwrap_or(4096).max(MIN_PROBED_MEMORY_MIB);
    let max_disk_gib = probe_available_disk_gib(disk_path)
        .unwrap_or(super::sandbox::DEFAULT_AUTO_DISK_GIB)
        .max(1);
    HostResourceLimits { max_cpus, max_memory_mib, max_disk_gib }
}

#[cfg(target_os = "macos")]
fn probe_host_memory_mib() -> Option<u32> {
    let mut bytes: u64 = 0;
    let mut size = std::mem::size_of::<u64>();
    let name = c"hw.memsize";
    // SAFETY: sysctlbyname writes at most `size` bytes into `bytes`.
    let rc = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            (&raw mut bytes).cast::<libc::c_void>(),
            &raw mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || bytes == 0 {
        return None;
    }
    let mib = (bytes / (1024 * 1024)) * 3 / 4;
    Some(u32::try_from(mib).unwrap_or(u32::MAX))
}

#[cfg(target_os = "linux")]
fn probe_host_memory_mib() -> Option<u32> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kib: u64 = text
        .lines()
        .find_map(|line| line.strip_prefix("MemTotal:"))?
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    let mib = (kib / 1024) * 3 / 4;
    Some(u32::try_from(mib).unwrap_or(u32::MAX))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn probe_host_memory_mib() -> Option<u32> {
    None
}

#[cfg(unix)]
fn probe_available_disk_gib(path: &Path) -> Option<u32> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt as _;
    let mut candidate = path;
    while !candidate.exists() {
        candidate = candidate.parent()?;
    }
    let c_path = CString::new(candidate.as_os_str().as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::zeroed();
    // SAFETY: `c_path` is NUL-terminated and `stat` is valid writable storage.
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), stat.as_mut_ptr()) };
    if rc != 0 {
        return None;
    }
    // SAFETY: `statvfs` returned 0, initializing `stat`.
    let stat = unsafe { stat.assume_init() };
    let block_size = if stat.f_frsize > 0 { u128::from(stat.f_frsize) } else { u128::from(stat.f_bsize) };
    let avail_bytes = u128::from(stat.f_bavail).saturating_mul(block_size);
    let gib = avail_bytes / (1024 * 1024 * 1024);
    Some(u32::try_from(gib).unwrap_or(u32::MAX))
}

#[cfg(not(unix))]
fn probe_available_disk_gib(_path: &Path) -> Option<u32> {
    None
}

/// Finds `msb`, or says why it cannot.
pub type DetectMsb = Box<dyn Fn() -> Result<Arc<dyn MsbCli>, String> + Send + Sync>;

/// Factory sandbox provider backed by microsandbox microVMs.
pub struct MicrosandboxProvider {
    cli: Mutex<Result<Arc<dyn MsbCli>, String>>,
    /// Looks for `msb` again while it is missing, so installing it needs no
    /// restart.
    detect: Option<DetectMsb>,
    host: Result<(), String>,
    config: MicrosandboxConfig,
    /// Optional explicit host limits for deterministic tests.
    host_limits: Option<HostResourceLimits>,
    /// Each VM behind its own `Arc`: the lock is held only to look one up,
    /// never across an `msb` call, so one task's long command blocks no
    /// other task, `prepare`, `teardown` or `live_ids`.
    live: Mutex<BTreeMap<String, Arc<LiveVm>>>,
}

impl MicrosandboxProvider {
    pub fn new(cli: Result<Arc<dyn MsbCli>, String>, host: Result<(), String>, config: MicrosandboxConfig) -> Self {
        Self { cli: Mutex::new(cli), detect: None, host, config, host_limits: None, live: Mutex::default() }
    }

    /// A provider that runs `detect` now, and again on each preflight or
    /// prepare until it finds `msb`.
    pub fn detecting(detect: DetectMsb, host: Result<(), String>, config: MicrosandboxConfig) -> Self {
        Self { cli: Mutex::new(detect()), detect: Some(detect), host, config, host_limits: None, live: Mutex::default() }
    }

    /// Overrides the host resource probe used by `preflight` (intended for tests).
    #[must_use]
    pub fn with_host_limits(mut self, limits: HostResourceLimits) -> Self {
        self.host_limits = Some(limits);
        self
    }

    /// The real provider for the Bridge whose instance label is `instance`.
    pub fn from_env(read_env: impl Fn(&str) -> Option<String> + Copy + Send + Sync + 'static, instance: &str) -> Self {
        let state = default_state_dir(read_env, instance);
        let detect: DetectMsb = Box::new(move || {
            let state = state.clone().ok_or_else(|| format!("neither {MSB_HOME_ENV} nor HOME is set"))?;
            ProcessMsb::detect(read_env, state).map(|msb| Arc::new(msb) as Arc<dyn MsbCli>)
        });
        Self::detecting(detect, host_support(), MicrosandboxConfig::from_env(read_env))
    }

    /// The `msb` found so far, looking again if it was missing.
    fn current_cli(&self) -> Result<Arc<dyn MsbCli>, String> {
        let mut cli = self.cli.lock().unwrap_or_else(PoisonError::into_inner);
        if let (Err(_), Some(detect)) = (&*cli, &self.detect) {
            *cli = detect();
        }
        cli.clone()
    }

    pub fn live_ids(&self) -> Vec<String> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect()
    }

    fn cli(&self) -> Result<Arc<dyn MsbCli>, SandboxError> {
        self.host.as_ref().map_err(|reason| SandboxError::Unavailable { provider: "microsandbox", reason: reason.clone() })?;
        self.current_cli().map_err(|reason| SandboxError::Unavailable { provider: "microsandbox", reason })
    }

    fn msb(&self, args: Vec<String>, timeout: Duration) -> Result<ProcessOutput, SandboxError> {
        self.cli()?
            .run(MsbCall { args, env: Vec::new(), timeout, max_output: DEFAULT_EXEC_OUTPUT_BYTES })
            .map_err(|error| SandboxError::Runtime(format!("msb could not run: {error}")))
    }

    /// Runs `argv` in the VM, in `workdir` (absolute, inside the VM).
    fn exec_in(&self, name: &str, argv: &[String], env: &BTreeMap<String, String>, workdir: &str, timeout: Duration) -> Result<ProcessOutput, SandboxError> {
        let mut args = vec!["exec".to_string(), "--no-tty".into(), "--no-stdin".into(), "--timeout".into(), format!("{}s", timeout.as_secs().max(1)), "-w".into(), workdir.into()];
        for (key, value) in env {
            args.push("-e".into());
            args.push(format!("{key}={value}"));
        }
        args.push(name.to_string());
        args.push("--".into());
        args.extend(argv.iter().cloned());
        let started = Instant::now();
        let mut out = self.msb(args, timeout.saturating_add(EXEC_GRACE))?;
        // msb reports its own timeout as exit 1 with this line. A command
        // that floods stderr can push that line past the output cap, so a
        // truncated exit 1 that took the whole timeout counts too.
        let reported = String::from_utf8_lossy(&out.stderr).contains("exec timed out after");
        let ran_out = out.truncated && started.elapsed() >= Duration::from_secs(timeout.as_secs().max(1));
        if out.status == Some(1) && (reported || ran_out) {
            out.status = None;
            out.timed_out = true;
        }
        Ok(out)
    }

    /// Bundles the task branch past its base in the VM, copies the bundle to
    /// `local` and fetches it into the source repository.
    fn bundle_out(&self, vm: &LiveVm, refname: &str, remote: &str, local: &Path, head: String) -> Result<ExportedBranch, SandboxError> {
        // The agent may have removed the directory.
        self.setup(vm, &["mkdir", "-p", MSB_BUNDLES], "/")?;
        let not_base = format!("^{}", vm.base);
        self.setup(vm, &["git", "bundle", "create", "--quiet", remote, refname, &not_base], MSB_WORKSPACE)?;
        if self.file_size(vm, remote, "the branch bundle")? > MAX_BUNDLE_BYTES {
            return Err(SandboxError::invalid("branch_too_large", "The task branch bundle is larger than 2 GiB."));
        }
        self.copy(vm, format!("{}:{remote}", vm.name), local.to_string_lossy().to_string())?;
        fetch_bundled_branch(&vm.repo, local, &vm.branch, &vm.base, head)
    }

    /// A setup step: fails on a non-zero exit, with the output scrubbed.
    fn setup(&self, vm: &LiveVm, argv: &[&str], workdir: &str) -> Result<ProcessOutput, SandboxError> {
        let argv: Vec<String> = argv.iter().map(|arg| (*arg).to_string()).collect();
        let out = self.exec_in(&vm.name, &argv, &BTreeMap::new(), workdir, SETUP_TIMEOUT)?;
        if out.success() {
            Ok(out)
        } else {
            Err(SandboxError::Runtime(format!("`{}` failed in the VM: {}", argv.join(" "), scrubbed_stderr(&out, &vm.redactor))))
        }
    }

    fn copy(&self, vm: &LiveVm, from: String, to: String) -> Result<(), SandboxError> {
        let out = self.msb(vec!["copy".into(), "--quiet".into(), from.clone(), to.clone()], SETUP_TIMEOUT)?;
        if out.success() {
            Ok(())
        } else {
            Err(SandboxError::Runtime(format!("msb copy {from} {to} failed: {}", scrubbed_stderr(&out, &vm.redactor))))
        }
    }

    /// A regular file's size in the VM, or an error naming `shown`. The path
    /// must resolve to itself, so neither it nor any parent is a link that
    /// could point outside the workspace. A path that does not exist is the
    /// caller's mistake (`invalid_artifact_path`); a check that could not
    /// run (a stopped VM, a timeout) is a runtime error.
    fn file_size(&self, vm: &LiveVm, path: &str, shown: &str) -> Result<u64, SandboxError> {
        let not_a_file = || SandboxError::invalid("invalid_artifact_path", format!("`{shown}` is not a file in the sandbox."));
        // msb's own failures (a stopped VM, a lost agent) start with
        // `error:`; anything else is the tool saying the path is not there
        // (GNU `readlink -f` says nothing at all).
        let failed = |what: &str, out: &ProcessOutput| {
            let detail = scrubbed_stderr(out, &vm.redactor);
            if out.timed_out || detail.starts_with("error:") {
                SandboxError::Runtime(format!("{what} `{shown}` failed in the VM: {}", if out.timed_out { "timed out" } else { detail.as_str() }))
            } else {
                not_a_file()
            }
        };
        let resolved = self.exec_in(&vm.name, &["readlink".into(), "-f".into(), "--".into(), path.into()], &BTreeMap::new(), "/", QUICK_TIMEOUT)?;
        if !resolved.success() {
            return Err(failed("resolving", &resolved));
        }
        if String::from_utf8_lossy(&resolved.stdout).trim_end_matches('\n') != path {
            return Err(SandboxError::invalid("invalid_artifact_path", format!("`{shown}` leaves the workspace or goes through a link.")));
        }
        let out = self.exec_in(&vm.name, &["stat".into(), "-c".into(), "%F|%s".into(), "--".into(), path.into()], &BTreeMap::new(), "/", QUICK_TIMEOUT)?;
        if !out.success() {
            return Err(failed("stat on", &out));
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        match text.split_once('|') {
            Some(("regular file" | "regular empty file", size)) => size.parse().map_err(|_| SandboxError::Runtime(format!("stat gave `{text}` for `{shown}`"))),
            _ => Err(not_a_file()),
        }
    }

    fn remove_vm(&self, name: &str, redactor: &Redactor) -> Result<(), String> {
        let out = self.msb(vec!["remove".into(), "--force".into(), name.to_string()], QUICK_TIMEOUT).map_err(|error| error.to_string())?;
        let stderr = scrubbed_stderr(&out, redactor);
        let lower = stderr.to_ascii_lowercase();
        if out.success() || lower.contains("not found") || lower.contains("no such") {
            Ok(())
        } else {
            Err(format!("msb remove {name}: {stderr}"))
        }
    }

    fn seed(&self, vm: &LiveVm, bundle: &Path) -> Result<(), SandboxError> {
        let remote = format!("{MSB_BUNDLES}/base.bundle");
        self.setup(vm, &["mkdir", "-p", MSB_BUNDLES, MSB_WORKSPACE], "/")?;
        self.copy(vm, bundle.to_string_lossy().to_string(), format!("{}:{remote}", vm.name))?;
        self.setup(vm, &["git", "init", "--quiet", MSB_WORKSPACE], "/")?;
        self.setup(vm, &["git", "fetch", "--quiet", "--no-tags", &remote, "+refs/bridge-factory/*:refs/bridge-factory/*"], MSB_WORKSPACE)?;
        self.setup(vm, &["git", "checkout", "-q", "-B", vm.branch.as_str(), &vm.base], MSB_WORKSPACE)?;
        self.setup(vm, &["git", "config", "user.name", FALLBACK_COMMITTER.0], MSB_WORKSPACE)?;
        self.setup(vm, &["git", "config", "user.email", FALLBACK_COMMITTER.1], MSB_WORKSPACE)?;
        self.setup(vm, &["rm", "-f", &remote], "/")?;
        Ok(())
    }

    fn with_live<T>(&self, handle: &SandboxHandle, f: impl FnOnce(&LiveVm) -> Result<T, SandboxError>) -> Result<T, SandboxError> {
        let vm = self.live.lock().unwrap_or_else(PoisonError::into_inner).get(&handle.id).cloned();
        let vm = vm.ok_or_else(|| SandboxError::NotFound(handle.id.clone()))?;
        f(&vm)
    }
}

/// A copied artifact's bytes: a regular file, read no further than the
/// per-file cap.
fn read_copied(local: &Path, rel: &str) -> Result<Vec<u8>, SandboxError> {
    use std::io::Read as _;
    let too_large = || SandboxError::invalid("artifact_too_large", format!("`{rel}` is larger than 50 MiB."));
    let meta = std::fs::symlink_metadata(local).map_err(|error| SandboxError::Runtime(format!("read the copied `{rel}`: {error}")))?;
    if !meta.is_file() {
        return Err(SandboxError::invalid("invalid_artifact_path", format!("`{rel}` stopped being a file while it was copied.")));
    }
    if meta.len() > MAX_ARTIFACT_FILE_BYTES {
        return Err(too_large());
    }
    let file = std::fs::File::open(local).map_err(|error| SandboxError::Runtime(format!("read the copied `{rel}`: {error}")))?;
    let mut bytes = Vec::new();
    file.take(MAX_ARTIFACT_FILE_BYTES + 1).read_to_end(&mut bytes).map_err(|error| SandboxError::Runtime(format!("read the copied `{rel}`: {error}")))?;
    if bytes.len() as u64 > MAX_ARTIFACT_FILE_BYTES {
        return Err(too_large());
    }
    Ok(bytes)
}

/// Removes whatever a copy left at `local`, file or directory.
fn remove_staged(local: &Path) {
    match std::fs::symlink_metadata(local) {
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(local).ok(),
        Ok(_) => std::fs::remove_file(local).ok(),
        Err(_) => None,
    };
}

/// A failed call's stderr, scrubbed in full and only then shortened: cutting
/// first could split a secret so the redactor no longer matches it.
fn scrubbed_stderr(out: &ProcessOutput, redactor: &Redactor) -> String {
    let (text, _) = redactor.text(String::from_utf8_lossy(&out.stderr).trim());
    text.chars().take(600).collect()
}

/// A directory only this user can read: it holds the repository bundle, and
/// on Linux the temp directory is shared.
fn create_private_dir(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// Writes a 0600 file in staging for `msb --secret-conf` (references env vars only, never values).
fn write_private_file(path: &Path, contents: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(contents.as_bytes())
}

/// Builds `msb --secret-conf` JSON with `$msb_env` references and optional custom placeholders.
pub fn secret_conf(secrets: &ScopedSecretGrant) -> serde_json::Value {
    let entries = secrets.injected.iter().map(|secret| {
        let mut entry = serde_json::json!({ "value": { "$msb_env": secret.env }, "allow": secret.hosts });
        if let Some(placeholder) = &secret.placeholder {
            entry["placeholder"] = serde_json::Value::String(placeholder.clone());
        }
        (secret.env.clone(), entry)
    });
    serde_json::Value::Object(entries.collect())
}

/// The manifest digest msb recorded for `image`, if it reports a
/// well-formed one.
fn image_digest(cli: &dyn MsbCli, image: &str) -> Option<String> {
    let args = ["image", "inspect", "--format", "json", "--", image].iter().map(|arg| (*arg).to_string()).collect();
    let out = cli.run(MsbCall { args, env: Vec::new(), timeout: QUICK_TIMEOUT, max_output: 1024 * 1024 }).ok()?;
    if !out.success() {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    let digest = value.get("digest")?.as_str()?;
    let hex = digest.strip_prefix("sha256:")?;
    (hex.len() == 64 && hex.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))).then(|| digest.to_string())
}

/// Creates `path` and any missing parents `0700`. With `tighten`, an
/// existing `path` is made `0700` too.
fn private_dir(path: &Path, tighten: bool) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)?;
    #[cfg(unix)]
    if tighten {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// `msb --version` prints `msb 0.8.4`. Only its first line counts, and the
/// version must be dotted and start with a digit.
fn parse_version(stdout: &str) -> Option<String> {
    let token = stdout.lines().next()?.split_whitespace().last()?.trim_start_matches('v');
    let dotted = token.contains('.') && token.starts_with(|c: char| c.is_ascii_digit());
    let parts_ok = token.split('.').all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
    (dotted && parts_ok).then(|| token.to_string())
}

impl MicrosandboxProvider {
    fn resolved_capabilities(&self, cli: Option<&Arc<dyn MsbCli>>) -> super::sandbox::SandboxCapabilities {
        let limits = match self.host_limits {
            Some(explicit) => explicit,
            None => {
                let disk_root = cli
                    .and_then(|c| c.msb_home())
                    .unwrap_or_else(std::env::temp_dir);
                let probed = probe_host_limits(&disk_root);
                HostResourceLimits {
                    max_cpus: probed.max_cpus.max(self.config.cpus),
                    max_memory_mib: probed.max_memory_mib.max(super::sandbox::parse_memory_mib(&self.config.memory)),
                    max_disk_gib: probed.max_disk_gib.max(super::sandbox::DEFAULT_AUTO_DISK_GIB),
                }
            }
        };
        super::sandbox::SandboxCapabilities {
            max_cpus: limits.max_cpus,
            max_memory_mib: limits.max_memory_mib,
            max_disk_gib: limits.max_disk_gib,
            gpu: None,
        }
    }

    fn run_snapshot_install(
        &self,
        vm_name: &str,
        recipe: &super::sandbox::SnapshotRecipe,
        staging: &Path,
        redactor: &Redactor,
    ) -> Result<(), SandboxError> {
        if !recipe.lockfiles.is_empty() {
            let paths: Vec<String> = recipe.lockfiles.iter().map(|lock| lock.path.clone()).collect();
            validate_artifact_paths(&paths)?;
            let mkdir = self.exec_in(
                vm_name,
                &["mkdir".into(), "-p".into(), MSB_WORKSPACE.into()],
                &BTreeMap::new(),
                "/",
                SETUP_TIMEOUT,
            )?;
            if !mkdir.success() {
                return Err(SandboxError::Runtime(format!(
                    "snapshot mkdir failed: {}",
                    scrubbed_stderr(&mkdir, redactor)
                )));
            }
            for (idx, lock) in recipe.lockfiles.iter().enumerate() {
                let local = staging.join(format!("lock-{idx}"));
                std::fs::write(&local, &lock.contents)
                    .map_err(|error| SandboxError::Runtime(format!("write {}: {error}", local.display())))?;
                let remote = format!("{MSB_WORKSPACE}/{}", lock.path);
                if let Some(parent) = Path::new(&remote).parent().and_then(Path::to_str) {
                    let mk = self.exec_in(
                        vm_name,
                        &["mkdir".into(), "-p".into(), parent.to_string()],
                        &BTreeMap::new(),
                        "/",
                        SETUP_TIMEOUT,
                    )?;
                    if !mk.success() {
                        return Err(SandboxError::Runtime(format!(
                            "snapshot lockfile mkdir failed: {}",
                            scrubbed_stderr(&mk, redactor)
                        )));
                    }
                }
                let cp = self.msb(
                    vec!["copy".into(), "--quiet".into(), local.to_string_lossy().to_string(), format!("{vm_name}:{remote}")],
                    SETUP_TIMEOUT,
                )?;
                if !cp.success() {
                    return Err(SandboxError::Runtime(format!(
                        "snapshot copy `{}` failed: {}",
                        lock.path,
                        scrubbed_stderr(&cp, redactor)
                    )));
                }
            }
        }
        if !recipe.install.is_empty() {
            let workdir = if recipe.lockfiles.is_empty() { "/" } else { MSB_WORKSPACE };
            let out = self.exec_in(vm_name, &recipe.install, &BTreeMap::new(), workdir, CREATE_TIMEOUT)?;
            if !out.success() {
                return Err(SandboxError::Runtime(format!(
                    "snapshot install failed (exit {:?}): {}",
                    out.status,
                    scrubbed_stderr(&out, redactor)
                )));
            }
        }
        Ok(())
    }

    fn build_create_args(
        &self,
        vm: &LiveVm,
        task: &TaskSpec,
        from_snapshot: Option<&super::sandbox::SnapshotHandle>,
        egress: &EgressPolicy,
        secrets: &ScopedSecretGrant,
    ) -> Result<(Vec<String>, Option<PathBuf>), SandboxError> {
        let cpus = task.resources.as_ref().map_or(self.config.cpus, |res| res.cpus);
        let memory = task
            .resources
            .as_ref()
            .map_or_else(|| self.config.memory.clone(), |res| format!("{}M", res.memory_mib));
        let root_disk = task
            .resources
            .as_ref()
            .filter(|res| res.disk_gib > 0)
            .map(|res| format!("{}G", res.disk_gib));
        // Reserve headroom beyond the host wall-clock budget for VM seeding and
        // post-run inventory, branch export, and evidence collection so the VM
        // is never hard-killed before the host deadline fires.
        let max_duration = task.resources.as_ref().map_or_else(
            || self.config.max_duration.clone(),
            |res| format!("{}s", res.max_wall_clock_secs.saturating_add(MSB_DURATION_MARGIN_SECS)),
        );
        let mut args = vec!["create".to_string(), "--name".into(), vm.name.clone()];
        if let Some(snap) = from_snapshot {
            args.push("--from-snapshot".into());
            args.push(snap.image.clone());
            args.push("--disk-only".into());
        } else {
            args.push("--pull".into());
            args.push("if-missing".into());
        }
        args.extend([
            "--quiet".to_string(),
            "--cpus".into(),
            cpus.to_string(),
            "--memory".into(),
            memory,
            "--max-duration".into(),
            max_duration,
            "--label".into(),
            MSB_LABEL.into(),
        ]);
        if let Some(disk_spec) = root_disk {
            args.push("--root-disk".into());
            args.push(disk_spec);
        }
        args.extend(msb_network_args(egress));
        let secret_conf_path = secrets
            .injected
            .iter()
            .any(|secret| secret.placeholder.is_some())
            .then(|| vm.staging.join("secrets.json"));
        if let Some(conf) = &secret_conf_path {
            write_private_file(conf, &secret_conf(secrets).to_string())
                .map_err(|error| SandboxError::Runtime(format!("write {}: {error}", conf.display())))?;
            args.push("--secret-conf".into());
            args.push(conf.to_string_lossy().to_string());
        } else {
            for secret in &secrets.injected {
                args.push("--secret".into());
                args.push(format!("{}@{}", secret.env, secret.hosts.join(",")));
            }
        }
        if from_snapshot.is_none() {
            // After `--`, an image name can never be read as a flag.
            args.push("--".into());
            args.push(self.config.image.clone());
        }
        Ok((args, secret_conf_path))
    }
}

fn snapshot_group_name(key_digest: &str) -> String {
    let prefix: String = key_digest
        .chars()
        .filter(char::is_ascii_hexdigit)
        .take(24)
        .collect();
    format!("{SNAPSHOT_GROUP_PREFIX}{prefix}")
}

impl SandboxProvider for MicrosandboxProvider {
    fn kind(&self) -> SandboxProviderKind {
        SandboxProviderKind::Microsandbox
    }

    fn preflight(&self, _request: &PreflightRequest) -> Result<PreflightReport, SandboxError> {
        let mut report = PreflightReport {
            kind: self.kind(),
            available: false,
            engine: Some("microsandbox".into()),
            version: None,
            rootless: Some(true),
            vm_isolated: Some(true),
            egress_enforced: true,
            checks: Vec::new(),
            capabilities: self.resolved_capabilities(None),
        };
        if let Err(reason) = &self.host {
            report.checks.push(PreflightCheck::new("host_supported", false, reason.clone()));
            return Ok(report);
        }
        report.checks.push(PreflightCheck::new("host_supported", true, "Apple Silicon or Linux with KVM"));
        let cli = match self.current_cli() {
            Ok(cli) => cli,
            Err(reason) => {
                report.checks.push(PreflightCheck::new("msb_found", false, reason));
                return Ok(report);
            }
        };
        report.capabilities = self.resolved_capabilities(Some(&cli));
        let call = |args: &[&str]| cli.run(MsbCall { args: args.iter().map(|arg| (*arg).to_string()).collect(), env: Vec::new(), timeout: QUICK_TIMEOUT, max_output: 64 * 1024 });
        match call(&["--version"]) {
            Ok(out) if out.success() => {
                report.version = parse_version(&String::from_utf8_lossy(&out.stdout));
                report.checks.push(PreflightCheck::new("msb_found", true, String::from_utf8_lossy(&out.stdout).trim().to_string()));
            }
            Ok(out) => {
                report.checks.push(PreflightCheck::new("msb_found", false, format!("msb --version failed: {}", out.stderr_text().trim())));
                return Ok(report);
            }
            Err(error) => {
                report.checks.push(PreflightCheck::new("msb_found", false, format!("msb could not run: {error}. {INSTALL_HINT}")));
                return Ok(report);
            }
        }
        if let Some(home) = cli.msb_home() {
            match socket_room(&home) {
                Ok(()) => report.checks.push(PreflightCheck::new("socket_path", true, format!("msb's sockets fit under {}", home.display()))),
                Err(reason) => {
                    report.checks.push(PreflightCheck::new("socket_path", false, reason));
                    return Ok(report);
                }
            }
        }
        let doctor = call(&["doctor"]);
        let (ok, detail) = match &doctor {
            Ok(out) if out.success() => (true, "msb doctor: host setup is ready".to_string()),
            Ok(out) => {
                let text = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), out.stderr_text());
                let tail: Vec<&str> = text.lines().map(str::trim).filter(|line| !line.is_empty()).rev().take(4).collect();
                (false, format!("msb doctor failed: {}", tail.into_iter().rev().collect::<Vec<_>>().join(" | ")))
            }
            Err(error) => (false, format!("msb doctor could not run: {error}")),
        };
        report.checks.push(PreflightCheck::new("msb_doctor", ok, detail));
        report.checks.push(PreflightCheck::new("egress_enforced", true, "msb's host-side network stack refuses private networks, the host and cloud metadata"));
        report.available = ok;
        Ok(report)
    }

    fn snapshot_build(
        &self,
        key: &super::sandbox::SnapshotKey,
        recipe: &super::sandbox::SnapshotRecipe,
    ) -> Result<super::sandbox::SnapshotHandle, SandboxError> {
        let base_image = recipe.base_image.trim();
        if base_image.is_empty() {
            return Err(SandboxError::invalid("invalid_base_image", "Snapshot recipe base image cannot be empty."));
        }
        let cli = self.cli()?;
        if let Some(home) = cli.msb_home() {
            socket_room(&home).map_err(|reason| SandboxError::Unavailable { provider: "microsandbox", reason })?;
        }
        let digest = key.digest();
        let group = snapshot_group_name(&digest);
        let image_id = format!("sha256:{digest}");

        let inspect = self.msb(vec!["snapshot".into(), "inspect".into(), group.clone()], QUICK_TIMEOUT)?;
        if inspect.success() {
            return Ok(super::sandbox::SnapshotHandle { key_digest: digest, image: group, image_id, hit: true });
        }

        let egress = if recipe.registries.is_empty() {
            EgressPolicy::guardrail()
        } else {
            EgressPolicy::parse(&recipe.registries, &[])
                .map_err(|error| SandboxError::invalid("invalid_egress_rule", error.to_string()))?
        };
        let id = new_sandbox_id()?;
        let vm_name = format!("bridge-snapbuild-{id}");
        let staging = std::env::temp_dir().join(format!("bridge-msb-snap-{id}"));
        create_private_dir(&staging)
            .map_err(|error| SandboxError::Runtime(format!("create {}: {error}", staging.display())))?;
        let redactor = Redactor::new(Vec::<String>::new());

        let mut args = vec![
            "create".to_string(),
            "--name".into(),
            vm_name.clone(),
            "--pull".into(),
            "if-missing".into(),
            "--quiet".into(),
            "--cpus".into(),
            self.config.cpus.to_string(),
            "--memory".into(),
            self.config.memory.clone(),
            "--max-duration".into(),
            self.config.max_duration.clone(),
            "--label".into(),
            MSB_LABEL.into(),
        ];
        args.extend(msb_network_args(&egress));
        args.push("--".into());
        args.push(base_image.to_string());

        let result = self
            .msb(args, CREATE_TIMEOUT)
            .and_then(|out| {
                if out.success() {
                    Ok(())
                } else {
                    Err(SandboxError::Runtime(format!(
                        "snapshot builder create failed: {}",
                        scrubbed_stderr(&out, &redactor)
                    )))
                }
            })
            .and_then(|()| self.run_snapshot_install(&vm_name, recipe, &staging, &redactor))
            .and_then(|()| {
                let snap = self.msb(
                    vec!["snapshot".into(), "create".into(), "--sandbox".into(), vm_name.clone(), group.clone()],
                    CREATE_TIMEOUT,
                )?;
                if snap.success() {
                    Ok(())
                } else {
                    Err(SandboxError::Runtime(format!(
                        "msb snapshot create failed: {}",
                        scrubbed_stderr(&snap, &redactor)
                    )))
                }
            });

        self.remove_vm(&vm_name, &redactor).ok();
        std::fs::remove_dir_all(&staging).ok();
        result?;
        Ok(super::sandbox::SnapshotHandle { key_digest: digest, image: group, image_id, hit: false })
    }

    fn prepare(&self, task: &TaskSpec, egress: &EgressPolicy, secrets: &ScopedSecretGrant) -> Result<SandboxHandle, SandboxError> {
        let cli = self.cli()?;
        if let Some(home) = cli.msb_home() {
            socket_room(&home).map_err(|reason| SandboxError::Unavailable { provider: "microsandbox", reason })?;
        }
        if secrets.git_token.is_some() {
            return Err(SandboxError::invalid("token_not_allowed", "A microsandbox VM never holds a Factory GitHub token: the branch comes out as a bundle."));
        }
        secrets.validate_injected()?;
        let repo = task.local_repo.clone().ok_or_else(|| SandboxError::invalid("no_local_repo", "A microsandbox VM is seeded from a local repository."))?;
        let base = resolve_base(&repo, &task.base_ref)?;
        let id = new_sandbox_id()?;
        let staging = std::env::temp_dir().join(format!("bridge-msb-{id}"));
        create_private_dir(&staging).map_err(|error| SandboxError::Runtime(format!("create {}: {error}", staging.display())))?;
        let bundle = staging.join("base.bundle");
        if let Err(error) = write_base_bundle(&repo, &base, &bundle) {
            std::fs::remove_dir_all(&staging).ok();
            return Err(error);
        }

        let vm = LiveVm {
            name: format!("bridge-{id}"),
            redactor: Redactor::new(secrets.injected_values()),
            repo,
            base,
            branch: task.branch.clone(),
            staging,
        };
        let from_snapshot = task
            .snapshot
            .as_ref()
            .filter(|snap| snap.image.starts_with(SNAPSHOT_GROUP_PREFIX));
        let (args, secret_conf_path) = match self.build_create_args(&vm, task, from_snapshot, egress, secrets) {
            Ok(built) => built,
            Err(error) => {
                std::fs::remove_dir_all(&vm.staging).ok();
                return Err(error);
            }
        };
        let env: Vec<(&str, &str)> = secrets.injected.iter().map(|secret| (secret.env.as_str(), secret.value.as_str())).collect();
        let created = cli
            .run(MsbCall { args, env, timeout: CREATE_TIMEOUT, max_output: DEFAULT_EXEC_OUTPUT_BYTES })
            .map_err(|error| SandboxError::Runtime(format!("msb could not run: {error}")));
        if let Some(conf) = &secret_conf_path {
            std::fs::remove_file(conf).ok();
        }
        let created = match created {
            Ok(out) if out.success() => Ok(()),
            Ok(out) if out.timed_out => Err(SandboxError::Runtime(format!(
                "msb create timed out after {} s (pulling the image or booting the VM): {}",
                CREATE_TIMEOUT.as_secs(),
                scrubbed_stderr(&out, &vm.redactor)
            ))),
            Ok(out) => Err(SandboxError::Runtime(format!("msb create failed: {}", scrubbed_stderr(&out, &vm.redactor)))),
            Err(error) => Err(error),
        };
        // Seed the VM; any failure removes it.
        let seeded = created.and_then(|()| self.seed(&vm, &bundle));
        std::fs::remove_file(&bundle).ok();
        if let Err(error) = seeded {
            self.remove_vm(&vm.name, &vm.redactor).ok();
            std::fs::remove_dir_all(&vm.staging).ok();
            return Err(error);
        }

        // A tag names different root filesystems on different machines and
        // days: the attestation carries the content digest when msb has it.
        let digest = Some(if let Some(snap) = from_snapshot {
            format!("microsandbox:snapshot:{}@{}", snap.image, snap.image_id)
        } else {
            match image_digest(cli.as_ref(), &self.config.image) {
                Some(digest) => format!("microsandbox:{}@{digest}", self.config.image),
                None => format!("microsandbox:{}", self.config.image),
            }
        });
        self.live.lock().unwrap_or_else(PoisonError::into_inner).insert(id.clone(), Arc::new(vm));
        Ok(SandboxHandle { id, kind: self.kind(), run_id: task.run_id.clone(), task_id: task.task_id.clone(), sandbox_digest: digest, created_at: Utc::now() })
    }

    fn exec(&self, handle: &SandboxHandle, spec: &ExecSpec) -> Result<ExecOutput, SandboxError> {
        validate_exec(spec)?;
        self.with_live(handle, |vm| {
            let workdir = match &spec.workdir {
                Some(rel) => format!("{MSB_WORKSPACE}/{rel}"),
                None => MSB_WORKSPACE.to_string(),
            };
            let out = self.exec_in(&vm.name, &spec.argv, &spec.env, &workdir, spec.timeout)?;
            Ok(scrubbed_exec(out, &vm.redactor))
        })
    }

    fn collect_artifacts(&self, handle: &SandboxHandle, paths: &[String]) -> Result<Vec<CollectedArtifact>, SandboxError> {
        validate_artifact_paths(paths)?;
        self.with_live(handle, |vm| {
            let mut total = 0u64;
            let mut artifacts = Vec::with_capacity(paths.len());
            for (index, rel) in paths.iter().enumerate() {
                let remote = format!("{MSB_WORKSPACE}/{rel}");
                let size = self.file_size(vm, &remote, rel)?;
                if size > MAX_ARTIFACT_FILE_BYTES {
                    return Err(SandboxError::invalid("artifact_too_large", format!("`{rel}` is larger than 50 MiB.")));
                }
                if total.saturating_add(size) > MAX_ARTIFACT_CALL_BYTES {
                    return Err(SandboxError::invalid("artifact_too_large", "The artifacts are larger than 200 MiB together."));
                }
                let local = vm.staging.join(format!("artifact-{index}"));
                let copied = self.copy(vm, format!("{}:{remote}", vm.name), local.to_string_lossy().to_string()).and_then(|()| read_copied(&local, rel));
                remove_staged(&local);
                let bytes = copied?;
                // The file may have grown between `stat` and the copy: the
                // cap counts what actually arrived.
                total = total.saturating_add(bytes.len() as u64);
                if total > MAX_ARTIFACT_CALL_BYTES {
                    return Err(SandboxError::invalid("artifact_too_large", "The artifacts are larger than 200 MiB together."));
                }
                artifacts.push(scrubbed_artifact(rel.clone(), &bytes, &vm.redactor));
            }
            Ok(artifacts)
        })
    }

    fn export_file(&self, handle: &SandboxHandle, path: &str, dest: &Path, max_bytes: u64) -> Result<super::sandbox::ExportedFile, SandboxError> {
        super::sandbox::validate_export_request(path, max_bytes)?;
        self.with_live(handle, |vm| {
            let remote = format!("{MSB_WORKSPACE}/{path}");
            let size = self.file_size(vm, &remote, path)?;
            if size > max_bytes {
                return Err(SandboxError::invalid(
                    "artifact_too_large",
                    format!("`{path}` ({size} bytes) exceeds the export limit of {max_bytes} bytes."),
                ));
            }
            let staged = vm.staging.join(format!("export-{}", new_sandbox_id()?));
            let result = self
                .copy(vm, format!("{}:{remote}", vm.name), staged.to_string_lossy().to_string())
                .and_then(|()| {
                    let meta = std::fs::symlink_metadata(&staged)
                        .map_err(|error| SandboxError::Runtime(format!("read the copied `{path}`: {error}")))?;
                    if !meta.is_file() {
                        return Err(SandboxError::invalid("invalid_artifact_path", format!("`{path}` is not a regular file.")));
                    }
                    if meta.len() > max_bytes {
                        return Err(SandboxError::invalid(
                            "artifact_too_large",
                            format!("`{path}` exceeds the export limit of {max_bytes} bytes."),
                        ));
                    }
                    let mut file = std::fs::File::open(&staged)
                        .map_err(|error| SandboxError::Runtime(format!("open the copied `{path}`: {error}")))?;
                    super::sandbox::stream_scrub_and_hash(&mut file, path, dest, max_bytes, &vm.redactor)
                });
            remove_staged(&staged);
            result
        })
    }

    /// Bundles the task branch inside the VM, copies it out, and fetches only
    /// that ref into the source repository. A branch with no new commits has
    /// nothing to bundle and is reported as such, with no ref written.
    fn export_branch(&self, handle: &SandboxHandle) -> Result<ExportedBranch, SandboxError> {
        self.with_live(handle, |vm| {
            let branch = vm.branch.as_str();
            let refname = format!("refs/heads/{branch}");
            let argv = ["git", "rev-parse", "--verify", "--quiet", refname.as_str()].map(String::from);
            let out = self.exec_in(&vm.name, &argv, &BTreeMap::new(), MSB_WORKSPACE, SETUP_TIMEOUT)?;
            // msb's own failure is not the agent's doing; git exiting
            // non-zero here means the ref is gone.
            if out.timed_out || String::from_utf8_lossy(&out.stderr).trim_start().starts_with("error:") {
                return Err(SandboxError::Runtime(format!("reading {branch} in the VM failed: {}", if out.timed_out { "timed out".to_string() } else { scrubbed_stderr(&out, &vm.redactor) })));
            }
            if !out.success() {
                return Err(SandboxError::invalid("branch_missing", format!("The VM has no {branch} branch.")));
            }
            // The agent is root in the VM and can make git print anything.
            let head = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !is_object_id(&head) {
                return Err(SandboxError::invalid("bad_branch_head", format!("The VM did not report a commit id for {branch}.")));
            }
            if head == vm.base || is_ancestor(&vm.repo, &head, &vm.base) {
                return Ok(ExportedBranch { branch: branch.to_string(), head, base: vm.base.clone(), commits: 0 });
            }
            let remote = format!("{MSB_BUNDLES}/out.bundle");
            let local = vm.staging.join("out.bundle");
            let exported = self.bundle_out(vm, &refname, &remote, &local, head);
            remove_staged(&local);
            self.setup(vm, &["rm", "-f", "--", &remote], "/").ok();
            exported
        })
    }

    fn teardown(&self, handle: &SandboxHandle) -> Result<(), SandboxError> {
        let removed = self.live.lock().unwrap_or_else(PoisonError::into_inner).remove(&handle.id);
        let Some(vm) = removed else {
            return Ok(());
        };
        let mut failures = Vec::new();
        if let Err(error) = self.remove_vm(&vm.name, &vm.redactor) {
            failures.push(error);
        }
        if vm.staging.exists() {
            if let Err(error) = std::fs::remove_dir_all(&vm.staging) {
                failures.push(format!("remove {}: {error}", vm.staging.display()));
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
#[path = "sandbox_microsandbox_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "sandbox_msb_live_tests.rs"]
mod live_tests;
