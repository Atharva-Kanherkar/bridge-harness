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
//!
//! A running VM's network rules cannot change, so [`close_network`] saves the
//! VM, removes it, and resumes the copy with only Bridge's port open.
//!
//! [`close_network`]: SandboxProvider::close_network

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use chrono::Utc;

use super::egress::{EgressMode, EgressPolicy};
use super::git_tokens::TaskBranch;
use super::sandbox::{
    fetch_bundled_branch, is_ancestor, is_object_id, new_sandbox_id, resolve_base, run_process, scrubbed_artifact, scrubbed_exec, validate_artifact_paths, validate_exec,
    write_base_bundle, ClosedNetwork, CollectedArtifact, ExecOutput, ExecSpec, ExportedBranch, PreflightCheck, PreflightReport, PreflightRequest, ProcessOutput,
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

/// Plain HTTP: allowed by host without TLS interception.
const PLAIN_HTTP_PORT: u16 = 80;

/// Every host port but DNS. msb's `host` group also answers DNS queries to
/// the gateway, so a bare `deny@host` ahead of the site rules would stop
/// allowed names from resolving too.
const HOST_EXCEPT_DNS: [&str; 4] = ["deny@host:tcp:1-52", "deny@host:tcp:54-65535", "deny@host:udp:1-52", "deny@host:udp:54-65535"];

/// The `msb create` flags for an egress policy.
///
/// Explicit rules run before the `--net` profile and the first match wins,
/// so every policy refuses cloud metadata and the host ahead of any site or
/// private network. An opened private network that covers the gateway or the
/// host's LAN address therefore still cannot reach them.
///
/// - Guardrail: msb's `public` profile (public addresses only) plus the
///   policy's private networks. Any name resolves (`allow@dns`).
/// - Allowlist: nothing but the policy's host rules and its private
///   networks. **There is no `allow@dns`:** it would forward a lookup of any
///   name, and `<secret>.attacker.example` is a way out. msb resolves the
///   names of host rules without it and answers every other name NXDOMAIN
///   itself. With `--net-strict` (msb's default) a host rule needs TLS
///   interception on its port, so every distinct port but 80 (plain HTTP,
///   which interception breaks) is passed with `--tls-intercept-port` (an
///   explicit list replaces msb's default 443). Private networks alone need
///   no interception.
/// - An allowlist with no rules and no private networks: no network.
pub fn msb_network_args(egress: &EgressPolicy) -> Vec<String> {
    let private = egress.private_networks().iter().map(|net| format!("allow@{}", msb_cidr(net)));
    let mut rules: Vec<String> = vec!["deny@meta".into()];
    rules.extend(EXTRA_METADATA.iter().map(|cidr| format!("deny@{cidr}")));
    let mut intercept_ports = std::collections::BTreeSet::new();
    let profile = match egress.mode() {
        EgressMode::Guardrail => {
            // Before `deny@host`, which would end all DNS.
            rules.insert(0, "allow@dns".into());
            rules.push("deny@host".into());
            rules.extend(private);
            "public"
        }
        EgressMode::Allowlist if egress.rules().is_empty() && egress.private_networks().is_empty() => return vec!["--no-net".into()],
        EgressMode::Allowlist => {
            rules.extend(HOST_EXCEPT_DNS.map(String::from));
            for host in egress.rules() {
                // `HostRule` displays as `name:port` or `*.name:port`.
                let text = host.to_string();
                let name = text.rsplit_once(':').map_or(text.as_str(), |(name, _)| name);
                rules.push(format!("allow@{name}:tcp:{}", host.port()));
                // Port 80 is plain HTTP: msb checks its Host header without
                // interception, and intercepting it as TLS breaks every
                // request (apt's default Debian mirrors, for one).
                if host.port() != PLAIN_HTTP_PORT {
                    intercept_ports.insert(host.port());
                }
            }
            rules.push("deny@host".into());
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

const UNUSED_PORT: &str = "1";

/// The `msb create` flags for a VM that reaches only `door_port` on this
/// computer. msb resumes a VM that had HTTPS interception only with
/// interception on again (`intercepted`). It then also opens HTTPS inside a
/// proxy tunnel to an intercepted port, which would break the download door's
/// tunnels to port 443, so interception moves to a port nothing uses.
fn closed_network_args(door_port: Option<u16>, intercepted: bool) -> Vec<String> {
    let mut args = vec!["--net".to_string(), "none".into()];
    let door = door_port.map(|port| format!("allow@host:tcp:{port}"));
    for rule in door.into_iter().chain(["deny@host".to_string()]) {
        args.push("--net-rule".into());
        args.push(rule);
    }
    if intercepted {
        args.extend(["--tls-intercept", "--tls-intercept-port", UNUSED_PORT].map(String::from));
    }
    args
}

/// The default gateway in `/proc/net/route`: msb's address for this computer.
fn default_gateway(routes: &str) -> Option<Ipv4Addr> {
    routes.lines().skip(1).find_map(|line| {
        let mut fields = line.split_whitespace().skip(1);
        let (destination, gateway) = (fields.next()?, fields.next()?);
        // Both are hex in the guest's byte order, little-endian on every
        // machine msb runs on.
        let gateway = u32::from_str_radix(gateway, 16).ok().filter(|gateway| *gateway != 0)?;
        (destination == "00000000").then(|| Ipv4Addr::from(gateway.to_le_bytes()))
    })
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
    /// msb's lifetime limit for this VM, applied again when it is reopened.
    max_duration: String,
    /// Whether msb intercepts this VM's HTTPS.
    intercepted: bool,
    /// Held across a close, so a teardown waits for it and then removes
    /// whatever it left.
    network: Mutex<NetworkState>,
}

#[derive(Default)]
struct NetworkState {
    closed: bool,
    /// A close went wrong. The VM should be gone; if it is not, its network
    /// may be open, so nothing more runs in it.
    failed: bool,
    /// A saved copy that could not be deleted: teardown tries again.
    leftover_copy: Option<String>,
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
    /// Each VM behind its own `Arc`: the lock is held only to look one up,
    /// never across an `msb` call, so one task's long command blocks no
    /// other task, `prepare`, `teardown` or `live_ids`.
    live: Mutex<BTreeMap<String, Arc<LiveVm>>>,
}

impl MicrosandboxProvider {
    /// The `msb create` flags for how big a task's VM is and how long it lives.
    fn size_args(&self, task: &TaskSpec) -> [String; 8] {
        let resources = task.resources.as_ref();
        let cpus = resources.map_or(self.config.cpus, |res| res.cpus);
        let memory = resources.map_or_else(|| self.config.memory.clone(), |res| format!("{}M", res.memory_mib));
        // Without `--root-disk` msb gives the guest a 4 GB writable layer,
        // which a dependency install plus a build overflows.
        let disk_gib = resources.map_or(super::sandbox::DEFAULT_AUTO_DISK_GIB, |res| res.disk_gib);
        [
            "--cpus".into(),
            cpus.to_string(),
            "--memory".into(),
            memory,
            "--root-disk".into(),
            format!("{disk_gib}G"),
            "--max-duration".into(),
            self.max_duration(task),
        ]
    }

    /// Reserves headroom beyond the host wall-clock budget for VM seeding and
    /// post-run inventory, branch export, and evidence collection so the VM
    /// is never hard-killed before the host deadline fires.
    fn max_duration(&self, task: &TaskSpec) -> String {
        task.resources.as_ref().map_or_else(
            || self.config.max_duration.clone(),
            |res| format!("{}s", res.max_wall_clock_secs.saturating_add(MSB_DURATION_MARGIN_SECS)),
        )
    }

    pub fn new(cli: Result<Arc<dyn MsbCli>, String>, host: Result<(), String>, config: MicrosandboxConfig) -> Self {
        Self { cli: Mutex::new(cli), detect: None, host, config, live: Mutex::default() }
    }

    /// A provider that runs `detect` now, and again on each preflight or
    /// prepare until it finds `msb`.
    pub fn detecting(detect: DetectMsb, host: Result<(), String>, config: MicrosandboxConfig) -> Self {
        Self { cli: Mutex::new(detect()), detect: Some(detect), host, config, live: Mutex::default() }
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

    fn delete_copy(&self, copy: &str, redactor: &Redactor) -> Result<(), String> {
        let out = self.msb(["snapshot", "rm", copy, "--all", "--quiet"].map(String::from).to_vec(), QUICK_TIMEOUT).map_err(|error| error.to_string())?;
        let stderr = scrubbed_stderr(&out, redactor);
        if out.success() || stderr.to_ascii_lowercase().contains("not found") {
            Ok(())
        } else {
            Err(format!("msb snapshot rm {copy}: {stderr}"))
        }
    }

    /// Saves the VM as `copy`, removes it, and starts the copy under the same
    /// name with only `door_port` open.
    fn reopen_closed(&self, vm: &LiveVm, copy: &str, door_port: Option<u16>) -> Result<(), SandboxError> {
        let step = |what: &str, args: Vec<String>| {
            let out = self.msb(args, SETUP_TIMEOUT)?;
            if out.success() {
                return Ok(());
            }
            let why = if out.timed_out { "timed out".to_string() } else { scrubbed_stderr(&out, &vm.redactor) };
            Err(SandboxError::Runtime(format!("{what} the VM to close its network failed: {why}")))
        };
        step("saving", ["snapshot", "create", copy, "--sandbox", &vm.name, "--full", "--quiet"].map(String::from).to_vec())?;
        self.remove_vm(&vm.name, &vm.redactor).map_err(SandboxError::Runtime)?;
        let mut args = ["create", "--from-snapshot", copy, "--name", &vm.name, "--quiet", "--max-duration", &vm.max_duration, "--label", MSB_LABEL].map(String::from).to_vec();
        args.extend(closed_network_args(door_port, vm.intercepted));
        step("reopening", args)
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
            capabilities: super::sandbox::SandboxCapabilities {
                max_cpus: self.config.cpus,
                max_memory_mib: super::sandbox::parse_memory_mib(&self.config.memory),
                max_disk_gib: super::sandbox::DEFAULT_AUTO_DISK_GIB,
                gpu: None,
            },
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

        let network = msb_network_args(egress);
        let vm = LiveVm {
            name: format!("bridge-{id}"),
            redactor: Redactor::new(secrets.injected_values()),
            repo,
            base,
            branch: task.branch.clone(),
            staging,
            max_duration: self.max_duration(task),
            intercepted: network.iter().any(|arg| arg == "--tls-intercept") || !secrets.injected.is_empty(),
            network: Mutex::default(),
        };
        let mut args = vec![
            "create".to_string(),
            "--name".into(),
            vm.name.clone(),
            "--pull".into(),
            "if-missing".into(),
            "--quiet".into(),
        ];
        args.extend(self.size_args(task));
        args.extend(["--label".into(), MSB_LABEL.into()]);
        args.extend(network);
        let secret_conf_path = secrets
            .injected
            .iter()
            .any(|secret| secret.placeholder.is_some())
            .then(|| vm.staging.join("secrets.json"));
        if let Some(conf) = &secret_conf_path {
            if let Err(error) = write_private_file(conf, &secret_conf(secrets).to_string()) {
                std::fs::remove_dir_all(&vm.staging).ok();
                return Err(SandboxError::Runtime(format!("write {}: {error}", conf.display())));
            }
            args.push("--secret-conf".into());
            args.push(conf.to_string_lossy().to_string());
        } else {
            for secret in &secrets.injected {
                args.push("--secret".into());
                args.push(format!("{}@{}", secret.env, secret.hosts.join(",")));
            }
        }
        // After `--`, an image name can never be read as a flag.
        args.push("--".into());
        args.push(self.config.image.clone());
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
        let digest = Some(match image_digest(cli.as_ref(), &self.config.image) {
            Some(digest) => format!("microsandbox:{}@{digest}", self.config.image),
            None => format!("microsandbox:{}", self.config.image),
        });
        self.live.lock().unwrap_or_else(PoisonError::into_inner).insert(id.clone(), Arc::new(vm));
        Ok(SandboxHandle { id, kind: self.kind(), run_id: task.run_id.clone(), task_id: task.task_id.clone(), sandbox_digest: digest, created_at: Utc::now() })
    }

    fn close_network(&self, handle: &SandboxHandle, door_port: Option<u16>) -> Result<ClosedNetwork, SandboxError> {
        self.with_live(handle, |vm| {
            let mut network = vm.network.lock().unwrap_or_else(PoisonError::into_inner);
            if network.closed {
                return Err(SandboxError::invalid("network_already_closed", "This sandbox's network is already closed."));
            }
            network.closed = true;
            let copy = format!("{}-close", vm.name);
            let reopened = self.reopen_closed(vm, &copy, door_port);
            // It holds the repository and the VM's memory.
            if self.delete_copy(&copy, &vm.redactor).is_err() {
                network.leftover_copy = Some(copy);
            }
            let door = reopened.and_then(|()| {
                let Some(port) = door_port else { return Ok(None) };
                let routes = self.setup(vm, &["cat", "/proc/net/route"], "/")?;
                let gateway = default_gateway(&String::from_utf8_lossy(&routes.stdout));
                gateway.map(|ip| Some(SocketAddrV4::new(ip, port))).ok_or_else(|| SandboxError::Runtime("the closed VM has no route to Bridge".into()))
            });
            match door {
                Ok(door) => Ok(ClosedNetwork { door }),
                Err(error) => {
                    network.failed = true;
                    match self.remove_vm(&vm.name, &vm.redactor) {
                        Ok(()) => Err(error),
                        Err(also) => Err(SandboxError::Runtime(format!("{error}; the VM may still be running: {also}"))),
                    }
                }
            }
        })
    }

    fn exec(&self, handle: &SandboxHandle, spec: &ExecSpec) -> Result<ExecOutput, SandboxError> {
        validate_exec(spec)?;
        self.with_live(handle, |vm| {
            if vm.network.lock().unwrap_or_else(PoisonError::into_inner).failed {
                return Err(SandboxError::Runtime("this sandbox's network could not be closed, so nothing more runs in it".into()));
            }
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
        let mut network = vm.network.lock().unwrap_or_else(PoisonError::into_inner);
        if let Err(error) = self.remove_vm(&vm.name, &vm.redactor) {
            failures.push(error);
        }
        if let Some(error) = network.leftover_copy.take().and_then(|copy| self.delete_copy(&copy, &vm.redactor).err()) {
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

#[cfg(test)]
#[path = "sandbox_setup_evals.rs"]
mod setup_evals;
