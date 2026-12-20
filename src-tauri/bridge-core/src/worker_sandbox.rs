//! OS-enforced isolation for read-only workers.
//!
//! The provider's own permission flags are useful defense in depth, but this
//! boundary is what prevents shell tools from writing the checked-out tree.
use crate::{delegation::DelegationRequest, BridgeError};
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::RwLock,
};
use uuid::Uuid;

static REGISTERED_DATA_DIR: RwLock<Option<PathBuf>> = RwLock::new(None);
static REGISTERED_DAEMON_SOCKET: RwLock<Option<PathBuf>> = RwLock::new(None);

/// Record the active Bridge data directory so every read-only worker sandbox
/// denies reads and Unix-socket connections beneath it.
pub fn register_data_dir(path: impl Into<PathBuf>) {
    if let Ok(mut guard) = REGISTERED_DATA_DIR.write() {
        *guard = Some(path.into());
    }
}

/// The data directory core registered at boot, if it did.
pub(crate) fn registered_data_dir() -> Option<PathBuf> {
    REGISTERED_DATA_DIR.read().ok().and_then(|guard| guard.clone())
}

/// Record the daemon's Unix socket path so read-only workers cannot connect to
/// it even when `--socket` places the socket outside `<data_dir>`.
pub fn register_daemon_socket(path: impl Into<PathBuf>) {
    if let Ok(mut guard) = REGISTERED_DAEMON_SOCKET.write() {
        *guard = Some(path.into());
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SandboxBoundaries {
    /// Bridge data directories whose contents (`daemon.token`, `bridged.sock`,
    /// SQLite stores, etc.) must not be read or connected to.
    pub denied_data_dirs: Vec<PathBuf>,
    /// Daemon Unix socket paths outside `denied_data_dirs` that workers must
    /// not connect to.
    pub denied_sockets: Vec<PathBuf>,
    /// App bundle directories (`*.app`) whose binaries must not be executed.
    pub denied_exec_subpaths: Vec<PathBuf>,
    /// Specific Bridge host/daemon executables that must not be executed.
    pub denied_exec_literals: Vec<PathBuf>,
    /// Narrow subtrees inside `denied_data_dirs` that the worker legitimately
    /// needs to read/exec (its own worktree checkout and `managed-runtimes`).
    pub allowed_data_subpaths: Vec<PathBuf>,
    /// Narrow subtrees inside `denied_exec_subpaths` that a provider runtime
    /// must execute (the bundled Claude Agent SDK sidecar).
    pub allowed_exec_subpaths: Vec<PathBuf>,
}

impl SandboxBoundaries {
    /// `acp_agents` also lets the worker read and run the ACP agents Bridge
    /// installed under its data directory: the PR reviewer, which may run on
    /// one of them.
    fn for_runtime(workspace: &Path, output: &Path, acp_agents: bool) -> Self {
        let mut denied_data_dirs = Vec::new();
        if let Ok(guard) = REGISTERED_DATA_DIR.read() {
            if let Some(path) = guard.as_ref() {
                push_unique_path(&mut denied_data_dirs, canonicalize_best_effort(path));
            }
        }
        if let Some(env_dir) = std::env::var_os("BRIDGE_DATA_DIR").filter(|value| !value.is_empty())
        {
            push_unique_path(
                &mut denied_data_dirs,
                canonicalize_best_effort(Path::new(&env_dir)),
            );
        }
        if let Some(default_dir) = default_data_dir() {
            push_unique_path(&mut denied_data_dirs, canonicalize_best_effort(&default_dir));
        }

        let mut denied_sockets = Vec::new();
        if let Ok(guard) = REGISTERED_DAEMON_SOCKET.read() {
            if let Some(path) = guard.as_ref() {
                let canonical = canonicalize_best_effort(path);
                if !denied_data_dirs.iter().any(|dir| canonical.starts_with(dir)) {
                    push_unique_path(&mut denied_sockets, canonical);
                }
            }
        }

        let mut allowed_data_subpaths = Vec::new();
        let agents = if acp_agents { acp_agent_roots(&denied_data_dirs) } else { Vec::new() };
        for candidate in [
            Some(canonicalize_best_effort(workspace)),
            Some(canonicalize_best_effort(output)),
            crate::managed_runtime::managed_root()
                .filter(|path| path.is_dir())
                .map(|path| canonicalize_best_effort(&path)),
        ]
        .into_iter()
        .flatten()
        .chain(agents)
        {
            if is_strict_child_of_any(&candidate, &denied_data_dirs) {
                push_unique_path(&mut allowed_data_subpaths, candidate);
            }
        }

        let mut denied_exec_subpaths = Vec::new();
        let mut denied_exec_literals = Vec::new();
        let mut allowed_exec_subpaths = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            let exe = canonicalize_best_effort(&exe);
            if let Some(bundle) = enclosing_app_bundle(&exe) {
                add_app_bundle_exec_rule(
                    &bundle,
                    &mut denied_exec_subpaths,
                    &mut allowed_exec_subpaths,
                );
            } else {
                push_unique_path(&mut denied_exec_literals, exe.clone());
                if let Some(dir) = exe.parent() {
                    for sibling in [
                        "bridged",
                        "Bridge",
                        "bridge-deck",
                        "bridge-browser-host",
                        "bridge-voice-helper",
                    ] {
                        let candidate = dir.join(sibling);
                        if candidate.exists() {
                            push_unique_path(
                                &mut denied_exec_literals,
                                canonicalize_best_effort(&candidate),
                            );
                        }
                    }
                }
            }
        }
        #[cfg(target_os = "macos")]
        {
            for bundle in default_macos_app_bundles() {
                let canonical = canonicalize_best_effort(&bundle);
                add_app_bundle_exec_rule(
                    &canonical,
                    &mut denied_exec_subpaths,
                    &mut allowed_exec_subpaths,
                );
            }
        }

        Self {
            denied_data_dirs,
            denied_sockets,
            denied_exec_subpaths,
            denied_exec_literals,
            allowed_data_subpaths,
            allowed_exec_subpaths,
        }
    }
}

/// Where Bridge installs registry ACP agents in each data directory
/// (`acp_registry_install::agents_root`): their executables live there.
fn acp_agent_roots(data_dirs: &[PathBuf]) -> Vec<PathBuf> {
    data_dirs
        .iter()
        .map(|dir| crate::acp_registry_install::agents_root(dir))
        .filter(|root| root.is_dir())
        .map(|root| canonicalize_best_effort(&root))
        .collect()
}

fn push_unique_path(paths: &mut Vec<PathBuf>, candidate: PathBuf) {
    if !paths.contains(&candidate) {
        paths.push(candidate);
    }
}

fn is_strict_child_of_any(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| path.starts_with(root) && path != root)
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canonical) = path.canonicalize() {
        return canonical;
    }
    let mut suffix = Vec::new();
    let mut current = path;
    while let Some(parent) = current.parent() {
        if let Some(name) = current.file_name() {
            suffix.push(name.to_os_string());
        }
        if let Ok(mut canonical) = parent.canonicalize() {
            for component in suffix.into_iter().rev() {
                canonical.push(component);
            }
            return canonical;
        }
        current = parent;
    }
    path.to_path_buf()
}

fn enclosing_app_bundle(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    if bundle_dir.extension()?.to_str()? != "app" {
        return None;
    }
    Some(bundle_dir.to_path_buf())
}

fn add_app_bundle_exec_rule(
    bundle: &Path,
    denied_exec_subpaths: &mut Vec<PathBuf>,
    allowed_exec_subpaths: &mut Vec<PathBuf>,
) {
    push_unique_path(denied_exec_subpaths, bundle.to_path_buf());
    push_unique_path(
        allowed_exec_subpaths,
        bundle.join("Contents/Resources/sidecar/claude-agent"),
    );
}

#[cfg(target_os = "macos")]
fn default_macos_app_bundles() -> Vec<PathBuf> {
    let mut bundles = vec![PathBuf::from("/Applications/Bridge.app")];
    if let Some(home) = std::env::var_os("HOME") {
        bundles.push(PathBuf::from(home).join("Applications/Bridge.app"));
    }
    bundles
}

fn default_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .map(|home| PathBuf::from(home).join("Library/Application Support/dev.bridge.deck"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::env::var_os("XDG_DATA_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share"))
            })
            .map(|base| base.join("dev.bridge.deck"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadOnlySandbox {
    root_dir: PathBuf,
    profile_path: PathBuf,
    output_dir: PathBuf,
    boundaries: SandboxBoundaries,
    /// Task-level network: whether the worker's *tools* may use the network
    /// (drives the provider's own sandbox policy and the briefing).
    network_allowed: bool,
    /// OS-level egress: whether the seatbelt denies all network. Distinct
    /// from `network_allowed` — the provider runtime itself is cloud-backed
    /// and dies on its first model API call without egress.
    runtime_network_denied: bool,
    /// The agent works freely inside `output_dir`, on a copy of a repository
    /// whose later history it must not find. See [`ReadOnlySandbox::replay`].
    replay: bool,
}

impl ReadOnlySandbox {
    pub fn create(
        _session_id: &str,
        workspace: &Path,
        request: &DelegationRequest,
    ) -> Result<Self, BridgeError> {
        Self::create_with_runtime_network(_session_id, workspace, request, runtime_network_denied())
    }

    /// A sandbox whose tools have no network, for a session that must read
    /// and nothing else: the PR reviewer, which works from prefetched context.
    /// Installed ACP agents may run inside it, since a review may be on one.
    pub fn offline(workspace: &Path) -> Result<Self, BridgeError> {
        Self::create_for_with_boundaries(workspace, false, runtime_network_denied(), None, true)
    }

    /// A sandbox for replaying finished work: the agent edits, builds and runs
    /// anything inside its own output directory under `root`, and cannot read
    /// `hidden`, where the finished work is. Commands started in it carry no
    /// GitHub or SSH credentials (see [`command`]). The network stays open,
    /// because the model is on it.
    ///
    /// What the sandbox itself runs from stays readable even inside a hidden
    /// path: a development build runs the Claude sidecar from its checkout.
    pub fn replay(root: &Path, hidden: &[PathBuf]) -> Result<Self, BridgeError> {
        let output_dir = root.join("output");
        fs::create_dir_all(&output_dir)?;
        let output = output_dir.canonicalize()?;
        let mut boundaries = SandboxBoundaries::for_runtime(&output, &output, false);
        for path in hidden.iter().filter(|path| path.exists()) {
            let path = canonicalize_best_effort(path);
            if output.starts_with(&path) {
                return Err(BridgeError::Invalid(format!("Cannot hide {}: the replay itself is inside it", path.display())));
            }
            push_unique_path(&mut boundaries.denied_data_dirs, path);
        }
        if let Some(sidecar) = crate::claude_adapter::sidecar_directory().map(|path| canonicalize_best_effort(&path)) {
            if is_strict_child_of_any(&sidecar, &boundaries.denied_data_dirs) {
                push_unique_path(&mut boundaries.allowed_data_subpaths, sidecar);
            }
        }
        let mut sandbox = Self::create_at(root.to_path_buf(), &output, false, runtime_network_denied(), Some(boundaries), false)?;
        sandbox.replay = true;
        Ok(sandbox)
    }

    /// Whether this is [`ReadOnlySandbox::replay`]: the agent has the run of its
    /// own directory, so this boundary is the only one.
    pub fn is_replay(&self) -> bool {
        self.replay
    }

    fn create_with_runtime_network(
        _session_id: &str,
        workspace: &Path,
        request: &DelegationRequest,
        runtime_network_denied: bool,
    ) -> Result<Self, BridgeError> {
        Self::create_for(workspace, request.network_access, runtime_network_denied)
    }

    fn create_for(
        workspace: &Path,
        network_access: bool,
        runtime_network_denied: bool,
    ) -> Result<Self, BridgeError> {
        Self::create_for_with_boundaries(workspace, network_access, runtime_network_denied, None, false)
    }

    fn create_for_with_boundaries(
        workspace: &Path,
        network_access: bool,
        runtime_network_denied: bool,
        explicit_boundaries: Option<SandboxBoundaries>,
        acp_agents: bool,
    ) -> Result<Self, BridgeError> {
        let root = std::env::temp_dir()
            .join("bridge-read-only-workers")
            .join(Uuid::new_v4().to_string());
        Self::create_at(root, workspace, network_access, runtime_network_denied, explicit_boundaries, acp_agents)
    }

    fn create_at(
        root: PathBuf,
        workspace: &Path,
        network_access: bool,
        runtime_network_denied: bool,
        explicit_boundaries: Option<SandboxBoundaries>,
        acp_agents: bool,
    ) -> Result<Self, BridgeError> {
        if network_access && runtime_network_denied {
            return Err(BridgeError::Invalid("BRIDGE_READ_ONLY_NETWORK=deny forbids read-only worker network egress, but this request asked for network access".into()));
        }
        let output_dir = root.join("output");
        fs::create_dir_all(&output_dir)?;
        let result = (|| {
            let profile_path = root.join("seatbelt.sb");
            let workspace = workspace.canonicalize().map_err(|error| {
                BridgeError::Invalid(format!(
                    "Cannot isolate missing workspace {}: {error}",
                    workspace.display()
                ))
            })?;
            let output = output_dir.canonicalize()?;
            let boundaries = explicit_boundaries
                .unwrap_or_else(|| SandboxBoundaries::for_runtime(&workspace, &output, acp_agents));
            let profile = seatbelt_profile(&workspace, &output, runtime_network_denied, &boundaries)?;
            fs::write(&profile_path, profile)?;
            Ok(Self {
                root_dir: root.clone(),
                profile_path,
                output_dir,
                boundaries,
                network_allowed: network_access,
                runtime_network_denied,
                replay: false,
            })
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(root);
        }
        result
    }

    pub fn output_dir(&self) -> &Path {
        &self.output_dir
    }

    pub fn network_allowed(&self) -> bool {
        self.network_allowed
    }

    pub fn runtime_network_denied(&self) -> bool {
        self.runtime_network_denied
    }

    pub fn cleanup(&self) {
        let _ = fs::remove_dir_all(&self.root_dir);
    }
}

/// The OS primitive enforcing the boundary, as recorded in the event ledger.
pub const ISOLATION_MODE: &str = if cfg!(target_os = "linux") { "landlock" } else { "seatbelt" };

/// Constructs the command through the platform primitive. Unsupported systems
/// deliberately return an error instead of silently falling back to audit-only.
/// Every adapter starts its process here, so a replay's environment is set here
/// too.
pub fn command(program: &Path, sandbox: Option<&ReadOnlySandbox>) -> Result<Command, BridgeError> {
    let Some(sandbox) = sandbox else {
        return Ok(crate::adapters::supervised_command(
            program,
            std::iter::empty::<OsString>(),
        ));
    };
    sandboxed_command(program, sandbox, crate::adapters::supervised_command)
}

/// [`command`] for a process Bridge waits for itself, with its own deadline:
/// the same boundary without the watchdog, which only notices an exit every
/// two seconds.
pub fn brief_command(program: &Path, sandbox: &ReadOnlySandbox) -> Result<Command, BridgeError> {
    crate::runtime::assert_not_holding_db_for_process("sandboxed command");
    sandboxed_command(program, sandbox, |program, arguments| {
        let mut command = Command::new(program);
        command.args(arguments);
        command
    })
}

/// Credentials that reach the finished work, and state that points a tool at
/// Bridge or at another checkout.
const REPLAY_REMOVES: [&str; 14] = [
    "SSH_AUTH_SOCK",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "CARGO_TARGET_DIR",
    "BRIDGE_DATA_DIR",
    "BRIDGE_DAEMON_BIN",
    "NODE_COMPILE_CACHE",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_CONTENT",
    "NPM_CONFIG_USERCONFIG",
];

/// Whether a variable signs in to something. What a model provider signs in
/// with stays, since the agent cannot run without it.
fn signs_in(name: &str) -> bool {
    const MODELS: [&str; 7] = ["ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_", "OPENCODE_", "AWS_", "GOOGLE_"];
    let name = name.to_ascii_uppercase();
    let words = ["TOKEN", "SECRET", "PASS", "PASSWORD", "PASSWD", "PAT", "CREDENTIALS"];
    !MODELS.iter().any(|prefix| name.starts_with(prefix)) && name.split('_').any(|word| words.contains(&word))
}

/// What a replay's processes start with: no way to push, sign in or ask for a
/// password, none of the person's own tool settings, one Git identity, and
/// every tool's cache inside the output directory. Toolchains are read from
/// where they are.
fn apply_replay_environment(command: &mut Command, output: &Path) -> Result<(), BridgeError> {
    for name in REPLAY_REMOVES {
        command.env_remove(name);
    }
    for (name, _) in std::env::vars_os().filter(|(name, _)| signs_in(&name.to_string_lossy())) {
        command.env_remove(name);
    }
    let cache = output.join(".cache");
    let config = output.join(".config");
    let scratch = output.join("tmp");
    for folder in [&cache, &config, &scratch] {
        fs::create_dir_all(folder)?;
    }
    command
        .env("TMPDIR", &scratch)
        // zsh writes here-documents to /tmp/zsh unless told otherwise.
        .env("TMPPREFIX", scratch.join("zsh"))
        .env("XDG_CACHE_HOME", &cache)
        // OpenCode's MCP servers and plugins are configured there.
        .env("XDG_CONFIG_HOME", &config)
        .env("npm_config_userconfig", "/dev/null")
        .env("npm_config_cache", cache.join("npm"))
        .env("BUN_INSTALL_CACHE_DIR", cache.join("bun"))
        .env("YARN_CACHE_FOLDER", cache.join("yarn"))
        .env("PIP_CACHE_DIR", cache.join("pip"))
        .env("UV_CACHE_DIR", cache.join("uv"))
        .env("GOCACHE", cache.join("go"))
        .env("GH_CONFIG_DIR", config.join("gh"))
        // Claude Code adds the account's own connectors by itself.
        .env("ENABLE_CLAUDEAI_MCP_SERVERS", "false")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_SSH_COMMAND", "/usr/bin/false")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .env("GIT_AUTHOR_NAME", "Bridge")
        .env("GIT_AUTHOR_EMAIL", "bridge@localhost")
        .env("GIT_COMMITTER_NAME", "Bridge")
        .env("GIT_COMMITTER_EMAIL", "bridge@localhost");
    // A harness may move HOME into the sandbox; rustup and cargo would then
    // look for a toolchain there.
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        for (name, folder) in [("RUSTUP_HOME", ".rustup"), ("CARGO_HOME", ".cargo")] {
            if std::env::var_os(name).is_none() && home.join(folder).is_dir() {
                command.env(name, home.join(folder));
            }
        }
    }
    Ok(())
}

/// `program` inside `sandbox`, started by whatever `start` builds.
fn sandboxed_command(
    program: &Path,
    sandbox: &ReadOnlySandbox,
    start: impl Fn(&Path, Vec<OsString>) -> Command,
) -> Result<Command, BridgeError> {
    let mut command = bounded_command(program, sandbox, start)?;
    if sandbox.replay {
        apply_replay_environment(&mut command, &sandbox.output_dir)?;
    }
    Ok(command)
}

fn bounded_command(
    program: &Path,
    sandbox: &ReadOnlySandbox,
    start: impl Fn(&Path, Vec<OsString>) -> Command,
) -> Result<Command, BridgeError> {
    #[cfg(target_os = "macos")]
    {
        let runner = Path::new("/usr/bin/sandbox-exec");
        if !runner.is_file() {
            return Err(BridgeError::Invalid("Read-only workers require macOS sandbox-exec, but it is unavailable; refusing to start without isolation".into()));
        }
        Ok(start(
            runner,
            vec![
                OsString::from("-f"),
                sandbox.profile_path.as_os_str().to_owned(),
                OsString::from("--"),
                program.as_os_str().to_owned(),
            ],
        ))
    }
    #[cfg(target_os = "linux")]
    {
        let output = sandbox.output_dir.canonicalize()?;
        let ruleset = landlock::ruleset(&output, sandbox.runtime_network_denied, &sandbox.boundaries)?;
        let mut command = start(program, Vec::new());
        landlock::restrict_child(&mut command, ruleset);
        Ok(command)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (program, sandbox, start);
        Err(BridgeError::Invalid("Read-only worker isolation is not available on this platform; refusing to start without isolation".into()))
    }
}

/// Whether an ACP agent can run inside a read-only sandbox here. The ACP
/// crate spawns the agent from an executable and arguments, not from a
/// prepared [`Command`], so only a wrapper executable can carry the boundary:
/// macOS `sandbox-exec` can, Landlock (a pre-exec hook) cannot.
pub const ACP_READ_ONLY_SUPPORTED: bool = cfg!(target_os = "macos");

/// The executable and arguments that start an ACP agent inside `sandbox`:
/// `sandbox-exec -f <profile> -- <program> <args...>` on macOS. Elsewhere it
/// refuses rather than start the agent without isolation.
pub fn acp_parts(
    program: &Path,
    args: &[String],
    sandbox: &ReadOnlySandbox,
) -> Result<(PathBuf, Vec<String>), BridgeError> {
    #[cfg(target_os = "macos")]
    {
        let runner = Path::new("/usr/bin/sandbox-exec");
        if !runner.is_file() {
            return Err(BridgeError::Invalid("Read-only agents require macOS sandbox-exec, but it is unavailable; refusing to start without isolation".into()));
        }
        let utf8 = |path: &Path| {
            path.to_str().map(str::to_owned).ok_or_else(|| {
                BridgeError::Invalid(format!("Cannot sandbox an agent at a non-UTF-8 path {}", path.display()))
            })
        };
        let mut parts = vec!["-f".to_owned(), utf8(&sandbox.profile_path)?, "--".to_owned(), utf8(program)?];
        parts.extend(args.iter().cloned());
        Ok((runner.to_path_buf(), parts))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (program, args, sandbox);
        Err(BridgeError::Invalid(
            "Read-only ACP agents need macOS sandbox-exec: on this platform Bridge cannot put an ACP agent inside its offline sandbox, so it refuses rather than run it without isolation".into(),
        ))
    }
}

/// Whether a kernel's Landlock ABI can carry the read-only boundary. Below 3,
/// `truncate(2)` is not a handled right, so a worker could still empty any
/// file it can open; below 4 there is no TCP rule, so an explicit network
/// denial cannot be honored. Both refuse rather than half-isolate.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn landlock_supports(abi: i64, deny_network: bool) -> Result<(), BridgeError> {
    if abi < 1 {
        return Err(BridgeError::Invalid("Read-only workers require Linux Landlock, but this kernel does not provide it; refusing to start without isolation".into()));
    }
    if abi < 3 {
        return Err(BridgeError::Invalid(format!("Read-only workers require Landlock ABI 3 or newer (Linux 6.2+), but this kernel provides ABI {abi}; refusing to start without isolation")));
    }
    if deny_network && abi < 4 {
        return Err(BridgeError::Invalid(format!("BRIDGE_READ_ONLY_NETWORK=deny requires Landlock ABI 4 or newer (Linux 6.7+), but this kernel provides ABI {abi}; refusing to start without isolation")));
    }
    Ok(())
}

/// Landlock, Linux's unprivileged sandbox, as the read-only boundary.
///
/// The ruleset is built in the parent, where allocation is safe, and handed to
/// the child as one fd. Between fork and exec the child only calls
/// `prctl(PR_SET_NO_NEW_PRIVS)` and `landlock_restrict_self`, both
/// async-signal-safe, so a multithreaded parent cannot deadlock it. The
/// restriction is inherited across exec by the watchdog shell and everything
/// the provider runtime spawns. Mirrors the seatbelt profile: read and execute
/// anywhere, write only in the worker's output dir and to the character
/// devices a child spawn needs.
#[cfg(target_os = "linux")]
mod landlock {
    use super::{landlock_supports, push_unique_path, BridgeError, SandboxBoundaries};
    use std::{
        ffi::CString,
        os::fd::{AsRawFd, FromRawFd, OwnedFd},
        os::unix::{ffi::OsStrExt, process::CommandExt},
        path::{Path, PathBuf},
        process::Command,
    };

    const CREATE_RULESET_VERSION: u32 = 1;
    const RULE_PATH_BENEATH: libc::c_int = 1;

    const EXECUTE: u64 = 1 << 0;
    const WRITE_FILE: u64 = 1 << 1;
    const READ_FILE: u64 = 1 << 2;
    const READ_DIR: u64 = 1 << 3;
    const REFER: u64 = 1 << 13;
    const TRUNCATE: u64 = 1 << 14;
    const IOCTL_DEV: u64 = 1 << 15;
    const NET_BIND_TCP: u64 = 1 << 0;
    const NET_CONNECT_TCP: u64 = 1 << 1;

    #[repr(C)]
    struct RulesetAttr {
        handled_access_fs: u64,
        handled_access_net: u64,
    }

    #[repr(C, packed)]
    struct PathBeneathAttr {
        allowed_access: u64,
        parent_fd: i32,
    }

    pub fn abi() -> i64 {
        // SAFETY: the version query takes no attribute and returns an int.
        unsafe { libc::syscall(libc::SYS_landlock_create_ruleset, std::ptr::null::<RulesetAttr>(), 0usize, CREATE_RULESET_VERSION) }
    }

    fn handled_fs(abi: i64) -> u64 {
        let mut rights = (1 << 13) - 1; // ABI 1: EXECUTE..MAKE_SYM
        if abi >= 2 {
            rights |= REFER;
        }
        if abi >= 3 {
            rights |= TRUNCATE;
        }
        if abi >= 5 {
            rights |= IOCTL_DEV;
        }
        rights
    }

    fn os_error(what: &str) -> BridgeError {
        BridgeError::Invalid(format!("Landlock {what} failed: {}; refusing to start without isolation", std::io::Error::last_os_error()))
    }

    fn add_rule_for_fd(
        ruleset: &OwnedFd,
        path: &Path,
        is_dir: bool,
        access: u64,
        parent: &OwnedFd,
    ) -> Result<(), BridgeError> {
        // Landlock rejects directory-only rights on a file rule.
        let access = if is_dir {
            access
        } else {
            access & (EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV)
        };
        if access == 0 {
            return Ok(());
        }
        let attr = PathBeneathAttr { allowed_access: access, parent_fd: parent.as_raw_fd() };
        // SAFETY: `attr` outlives the call and matches the kernel layout.
        let added = unsafe {
            libc::syscall(
                libc::SYS_landlock_add_rule,
                ruleset.as_raw_fd(),
                RULE_PATH_BENEATH,
                &attr as *const PathBeneathAttr,
                0u32,
            )
        };
        if added != 0 {
            return Err(os_error(&format!("rule for {}", path.display())));
        }
        Ok(())
    }

    fn allow(ruleset: &OwnedFd, path: &Path, access: u64) -> Result<(), BridgeError> {
        let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
            return Err(BridgeError::Invalid("sandbox path contains a NUL byte".into()));
        };
        // SAFETY: a valid C string; O_PATH opens without reading or writing.
        let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
        if fd < 0 {
            // A device that does not exist here (no /dev/tty in a container)
            // needs no exemption; anything else is a real failure.
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT) {
                return Ok(());
            }
            return Err(os_error(&format!("open {}", path.display())));
        }
        // SAFETY: `fd` was just returned by open and is owned here.
        let parent = unsafe { OwnedFd::from_raw_fd(fd) };
        add_rule_for_fd(ruleset, path, path.is_dir(), access, &parent)
    }

    fn allow_sibling_no_follow(
        ruleset: &OwnedFd,
        path: &Path,
        is_dir: bool,
        access: u64,
    ) -> Result<(), BridgeError> {
        let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
            return Ok(());
        };
        // SAFETY: a valid C string; O_NOFOLLOW guarantees a symlink cannot
        // silently widen the allowlist onto an excluded directory.
        let fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                libc::O_PATH | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            )
        };
        if fd < 0 {
            if matches!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ENOENT | libc::EACCES | libc::EPERM | libc::ELOOP)
            ) {
                return Ok(());
            }
            return Err(os_error(&format!("open {}", path.display())));
        }
        // SAFETY: `fd` was just returned by open and is owned here.
        let parent = unsafe { OwnedFd::from_raw_fd(fd) };
        add_rule_for_fd(ruleset, path, is_dir, access, &parent)
    }

    fn collect_excluded_paths(boundaries: &SandboxBoundaries) -> (Vec<PathBuf>, Vec<PathBuf>) {
        let mut all = Vec::new();
        let mut dirs = Vec::new();
        for path in boundaries
            .denied_data_dirs
            .iter()
            .chain(boundaries.denied_exec_subpaths.iter())
        {
            if let Ok(canonical) = path.canonicalize() {
                push_unique_path(&mut all, canonical.clone());
                push_unique_path(&mut dirs, canonical);
            }
        }
        for path in &boundaries.denied_exec_literals {
            if let Ok(canonical) = path.canonicalize() {
                push_unique_path(&mut all, canonical);
            }
        }
        (all, dirs)
    }

    fn allow_tree_excluding(
        ruleset: &OwnedFd,
        dir: &Path,
        excluded: &[PathBuf],
        denied_dirs: &[PathBuf],
        access: u64,
    ) -> Result<(), BridgeError> {
        if !denied_dirs.iter().any(|target| target.starts_with(dir)) {
            allow_sibling_no_follow(ruleset, dir, true, READ_DIR)?;
        }
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(error)
                if matches!(
                    error.raw_os_error(),
                    Some(libc::ENOENT | libc::EACCES | libc::EPERM | libc::ENOTDIR)
                ) =>
            {
                return Ok(());
            }
            Err(error) => {
                return Err(BridgeError::Invalid(format!(
                    "Landlock read_dir {} failed: {error}; refusing to start without isolation",
                    dir.display()
                )));
            }
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            // Skip symlinks: Landlock checks the resolved target, so following
            // a symlink could accidentally allow an excluded path, while real
            // targets outside excluded trees are covered at their canonical path.
            if file_type.is_symlink() {
                continue;
            }
            let child = entry.path();
            if excluded.iter().any(|target| target == &child) {
                continue;
            }
            if file_type.is_dir() && excluded.iter().any(|target| target.starts_with(&child)) {
                allow_tree_excluding(ruleset, &child, excluded, denied_dirs, access)?;
                continue;
            }
            allow_sibling_no_follow(ruleset, &child, file_type.is_dir(), access)?;
        }
        Ok(())
    }

    /// The ruleset fd for a worker that may write only under `output` and may
    /// not read Bridge's data directories or execute Bridge binaries.
    pub fn ruleset(
        output: &Path,
        deny_network: bool,
        boundaries: &SandboxBoundaries,
    ) -> Result<OwnedFd, BridgeError> {
        let abi = abi();
        landlock_supports(abi, deny_network)?;
        let fs = handled_fs(abi);
        let attr = RulesetAttr {
            handled_access_fs: fs,
            handled_access_net: if deny_network { NET_BIND_TCP | NET_CONNECT_TCP } else { 0 },
        };
        // ABI 1-3 only know the first field; passing the larger struct to an
        // older kernel is rejected unless the extra bytes are zero, so size
        // the attribute to what the kernel understands.
        let size = if abi >= 4 { std::mem::size_of::<RulesetAttr>() } else { std::mem::size_of::<u64>() };
        // SAFETY: `attr` is valid for `size` bytes.
        let fd = unsafe { libc::syscall(libc::SYS_landlock_create_ruleset, &attr as *const RulesetAttr, size, 0u32) };
        if fd < 0 {
            return Err(os_error("ruleset creation"));
        }
        // SAFETY: the syscall returned a new owned fd (O_CLOEXEC by default).
        let ruleset = unsafe { OwnedFd::from_raw_fd(fd as i32) };
        let read = EXECUTE | READ_FILE | READ_DIR;
        let (excluded, denied_dirs) = collect_excluded_paths(boundaries);
        if excluded.is_empty() {
            allow(&ruleset, Path::new("/"), read)?;
        } else {
            allow_tree_excluding(&ruleset, Path::new("/"), &excluded, &denied_dirs, read)?;
        }
        for allowed in boundaries
            .allowed_data_subpaths
            .iter()
            .chain(boundaries.allowed_exec_subpaths.iter())
        {
            if allowed.exists() {
                allow(&ruleset, allowed, read)?;
            }
        }
        // Full rights inside the output dir. A symlink made there cannot widen
        // anything: Landlock checks every access against the resolved path.
        allow(&ruleset, output, fs)?;
        let device = READ_FILE | WRITE_FILE | (fs & IOCTL_DEV);
        for path in ["/dev/null", "/dev/zero", "/dev/ptmx", "/dev/tty", "/dev/full", "/dev/urandom", "/dev/random"] {
            allow(&ruleset, Path::new(path), device)?;
        }
        allow(&ruleset, Path::new("/dev/pts"), device | READ_DIR)?;
        Ok(ruleset)
    }

    /// Apply `ruleset` to the child between fork and exec. If either call
    /// fails the spawn fails, so a worker never runs unrestricted.
    pub fn restrict_child(command: &mut Command, ruleset: OwnedFd) {
        let fd = ruleset.as_raw_fd();
        // SAFETY: the closure only makes two async-signal-safe syscalls. The
        // fd stays open because the closure owns `ruleset` for as long as the
        // command exists; O_CLOEXEC closes it in the child at exec.
        unsafe {
            command.pre_exec(move || {
                let _keep = &ruleset;
                if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::syscall(libc::SYS_landlock_restrict_self, fd, 0u32) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
}

/// Whether the seatbelt denies ALL network to read-only workers.
///
/// Off by default on purpose: every supported provider runtime is
/// cloud-backed, so `(deny network*)` kills the worker on its first model
/// API call — the CLI boots, then exits before producing anything, and every
/// research delegation fails. Network is therefore on by default at both
/// levels: the runtime may reach its API, and a delegation may request
/// task-level network without any pre-set environment. The single knob is
/// `BRIDGE_READ_ONLY_NETWORK=deny`, which restores total denial for
/// installations running fully local runtimes.
pub(crate) fn runtime_network_denied() -> bool {
    runtime_network_policy_denies(std::env::var("BRIDGE_READ_ONLY_NETWORK").ok().as_deref())
}

fn runtime_network_policy_denies(value: Option<&str>) -> bool {
    matches!(value.map(str::trim), Some("deny") | Some("denied"))
}

/// Resolve the host's GitHub CLI token so a sandboxed, networked worker's `gh`
/// can authenticate. Inside the read-only sandbox provider-specific writable
/// config and temp roots are redirected, and the macOS keychain is out of reach,
/// so `gh` finds no credentials of its own and every call —
/// even reading a private PR — comes back 401. Passing the token as `GH_TOKEN`
/// is the one thing that lets a review worker read the PR and post its comment.
///
/// Best-effort: `None` when `gh` is missing or logged out, so a machine without
/// GitHub set up is unaffected. This runs from the unsandboxed core process,
/// which still has the keychain — the only place the token is reachable.
pub fn github_cli_token() -> Option<String> {
    let gh = which::which("gh").ok()?;
    let output = std::process::Command::new(gh)
        .args(["auth", "token"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let token = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (!token.is_empty()).then_some(token)
}

fn seatbelt_profile(
    workspace: &Path,
    output: &Path,
    runtime_network_denied: bool,
    boundaries: &SandboxBoundaries,
) -> Result<String, BridgeError> {
    let _workspace = quoted(workspace)?;
    let output = quoted(output)?;
    let mut rules = Vec::new();
    append_data_dir_rules(&mut rules, boundaries)?;
    append_socket_rules(&mut rules, boundaries)?;
    append_exec_rules(&mut rules, boundaries)?;
    if runtime_network_denied {
        rules.push("(deny network*)".to_owned());
    }
    let extra = rules.join("\n");
    Ok(format!(
        r#"(version 1)
(allow default)
; Preserve the provider runtime's non-filesystem IPC and system services while
; denying every write outside this per-worker output directory. Character
; devices are exempted: spawning a child with an ignored stdio stream opens
; /dev/null for writing inside posix_spawn, so a blanket deny makes every
; such spawn fail with EPERM before the tool even runs (the Claude Agent SDK
; launches its CLI exactly that way). Writes to null/zero/ptys are IPC, not
; workspace mutation.
(deny file-write* (require-all
  (require-not (subpath {output}))
  (require-not (literal "/dev/null"))
  (require-not (literal "/dev/zero"))
  (require-not (literal "/dev/ptmx"))
  (require-not (regex #"^/dev/ttys[0-9]+$"))))
{extra}
"#
    ))
}

fn append_data_dir_rules(
    rules: &mut Vec<String>,
    boundaries: &SandboxBoundaries,
) -> Result<(), BridgeError> {
    for dir in &boundaries.denied_data_dirs {
        let dir_quoted = quoted(dir)?;
        let exemptions: Vec<&PathBuf> = boundaries
            .allowed_data_subpaths
            .iter()
            .filter(|allowed| allowed.starts_with(dir) && *allowed != dir)
            .collect();
        if exemptions.is_empty() {
            rules.push(format!("(deny file-read* (subpath {dir_quoted}))"));
        } else {
            let mut clauses = vec![format!("  (subpath {dir_quoted})")];
            for exempted in &exemptions {
                let exempted_quoted = quoted(exempted)?;
                clauses.push(format!("  (require-not (subpath {exempted_quoted}))"));
            }
            rules.push(format!(
                "(deny file-read* (require-all\n{}))",
                clauses.join("\n")
            ));
            for ancestor in strict_ancestors_within(dir, &exemptions) {
                let ancestor_quoted = quoted(&ancestor)?;
                rules.push(format!("(allow file-read-metadata (literal {ancestor_quoted}))"));
            }
        }
        rules.push(format!("(deny network-outbound (subpath {dir_quoted}))"));
    }
    Ok(())
}

fn strict_ancestors_within(root: &Path, children: &[&PathBuf]) -> Vec<PathBuf> {
    let mut ancestors = Vec::new();
    for child in children {
        let mut chain = Vec::new();
        let mut current = child.parent();
        while let Some(dir) = current {
            if !dir.starts_with(root) {
                break;
            }
            chain.push(dir.to_path_buf());
            if dir == root {
                break;
            }
            current = dir.parent();
        }
        for ancestor in chain.into_iter().rev() {
            push_unique_path(&mut ancestors, ancestor);
        }
    }
    ancestors
}

fn append_socket_rules(
    rules: &mut Vec<String>,
    boundaries: &SandboxBoundaries,
) -> Result<(), BridgeError> {
    for socket in &boundaries.denied_sockets {
        if boundaries
            .denied_data_dirs
            .iter()
            .any(|dir| socket.starts_with(dir))
        {
            continue;
        }
        let socket_quoted = quoted(socket)?;
        rules.push(format!("(deny network-outbound (literal {socket_quoted}))"));
    }
    Ok(())
}

fn append_exec_rules(
    rules: &mut Vec<String>,
    boundaries: &SandboxBoundaries,
) -> Result<(), BridgeError> {
    for bundle in &boundaries.denied_exec_subpaths {
        let bundle_quoted = quoted(bundle)?;
        let exemptions: Vec<&PathBuf> = boundaries
            .allowed_exec_subpaths
            .iter()
            .filter(|allowed| allowed.starts_with(bundle) && *allowed != bundle)
            .collect();
        if exemptions.is_empty() {
            rules.push(format!("(deny process-exec* (subpath {bundle_quoted}))"));
        } else {
            let mut clauses = vec![format!("  (subpath {bundle_quoted})")];
            for exempted in &exemptions {
                let exempted_quoted = quoted(exempted)?;
                clauses.push(format!("  (require-not (subpath {exempted_quoted}))"));
            }
            rules.push(format!(
                "(deny process-exec* (require-all\n{}))",
                clauses.join("\n")
            ));
        }
    }
    for executable in &boundaries.denied_exec_literals {
        if boundaries
            .denied_exec_subpaths
            .iter()
            .any(|bundle| executable.starts_with(bundle))
        {
            continue;
        }
        let exe_quoted = quoted(executable)?;
        rules.push(format!("(deny process-exec* (literal {exe_quoted}))"));
    }
    Ok(())
}

fn quoted(path: &Path) -> Result<String, BridgeError> {
    let value = path
        .to_str()
        .ok_or_else(|| BridgeError::Invalid("workspace path is not valid UTF-8".into()))?;
    Ok(format!(
        "\"{}\"",
        value.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::BufRead, process::Stdio, sync::mpsc, thread, time::Duration};

    fn request() -> DelegationRequest {
        DelegationRequest {
            schema_version: 1,
            role: crate::delegation::WorkerRole::Verification,
            objective: "inspect".into(),
            acceptance_criteria: vec!["report".into()],
            known_facts: vec![],
            decisions: vec![],
            evidence_ids: vec![],
            relevant_files: vec![],
            owned_paths: vec![],
            write_mode: crate::delegation::WriteMode::ReadOnly,
            capability_tier: crate::model::CapabilityTier::Fast,
            effort: crate::delegation::Effort::Low,
            network_access: false,
            writable_output_paths: vec!["report.txt".into()],
            verification: vec![],
            output_contract: crate::delegation::OutputContract::VerificationResult,
            harness: None,
            model: None,
        }
    }

    #[test]
    fn an_offline_sandbox_denies_tool_network() {
        let workspace = tempfile::tempdir().unwrap();
        let sandbox = ReadOnlySandbox::offline(workspace.path()).unwrap();
        assert!(!sandbox.network_allowed(), "the reviewer's tools never reach the network");
        assert!(sandbox.output_dir().is_dir(), "it may still write its own output");
        let output = sandbox.output_dir().to_path_buf();
        sandbox.cleanup();
        assert!(!output.exists());
        assert!(ReadOnlySandbox::offline(&workspace.path().join("missing")).is_err(), "a missing checkout cannot be isolated");
    }

    #[test]
    fn acp_agent_roots_are_the_installed_agents_of_each_data_dir() {
        let with_agents = tempfile::tempdir().unwrap();
        let without = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(with_agents.path().join("acp-agents/antigravity-acp")).unwrap();
        let roots = acp_agent_roots(&[with_agents.path().to_path_buf(), without.path().to_path_buf()]);
        assert_eq!(roots, [with_agents.path().join("acp-agents").canonicalize().unwrap()], "only a root that exists");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn offline_sandbox_lets_installed_acp_agents_run() {
        // The agents root is a strict child of the data dir, so it becomes a
        // read carve-out of the data-dir deny and nothing wider.
        let data = tempfile::tempdir().unwrap();
        let data_dir = data.path().canonicalize().unwrap();
        std::fs::write(data_dir.join("daemon.token"), "secret").unwrap();
        let agent_dir = data_dir.join("acp-agents/fake/1.0.0");
        std::fs::create_dir_all(&agent_dir).unwrap();
        let agent = agent_dir.join("agent.sh");
        std::fs::write(&agent, "#!/bin/sh\necho ran\n").unwrap();
        std::fs::set_permissions(&agent, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let boundaries = |acp_agents: bool| {
            let mut allowed = Vec::new();
            if acp_agents {
                allowed.extend(acp_agent_roots(std::slice::from_ref(&data_dir)));
            }
            SandboxBoundaries { denied_data_dirs: vec![data_dir.clone()], allowed_data_subpaths: allowed, ..SandboxBoundaries::default() }
        };
        let sandboxed_sh = |sandbox: &ReadOnlySandbox, script: &str| {
            command(Path::new("/bin/sh"), Some(sandbox))
                .unwrap()
                .args(["-c", script])
                .current_dir(sandbox.output_dir())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .unwrap()
        };
        for acp_agents in [false, true] {
            let sandbox = ReadOnlySandbox::create_for_with_boundaries(workspace.path(), false, false, Some(boundaries(acp_agents)), false).unwrap();
            let ran = sandboxed_sh(&sandbox, &format!("'{}'", agent.display())).success();
            assert_eq!(ran, acp_agents, "an installed agent runs only when the sandbox lets agents in");
            assert!(!sandboxed_sh(&sandbox, &format!("cat '{}'", data_dir.join("daemon.token").display())).success(), "the rest of the data dir stays unreadable");
            sandbox.cleanup();
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn acp_parts_wrap_the_agent_in_sandbox_exec() {
        assert!(ACP_READ_ONLY_SUPPORTED);
        let workspace = tempfile::tempdir().unwrap();
        let sandbox = ReadOnlySandbox::offline(workspace.path()).unwrap();
        let (program, args) = acp_parts(Path::new("/opt/agent"), &["acp".into(), "--flag".into()], &sandbox).unwrap();
        assert_eq!(program, Path::new("/usr/bin/sandbox-exec"));
        assert_eq!(args, ["-f", sandbox.profile_path.to_str().unwrap(), "--", "/opt/agent", "acp", "--flag"]);
        sandbox.cleanup();
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn acp_parts_refuse_where_no_wrapper_can_carry_the_sandbox() {
        assert!(!ACP_READ_ONLY_SUPPORTED);
        let workspace = tempfile::tempdir().unwrap();
        let Ok(sandbox) = ReadOnlySandbox::offline(workspace.path()) else { return };
        let error = acp_parts(Path::new("/opt/agent"), &[], &sandbox).unwrap_err().to_string();
        assert!(error.contains("macOS sandbox-exec"), "{error}");
        sandbox.cleanup();
    }

    #[test]
    fn profile_denies_workspace_writes_but_keeps_provider_egress_by_default() {
        // The write-deny is the isolation boundary. Egress stays open by
        // default because cloud provider runtimes die on their first model
        // API call without it — the failure mode that broke every research
        // worker in the field.
        let profile = seatbelt_profile(
            Path::new("/repo"),
            Path::new("/tmp/output"),
            false,
            &SandboxBoundaries::default(),
        )
        .unwrap();
        assert!(profile.contains("(allow default)"));
        assert!(profile.contains("(require-not (subpath \"/tmp/output\"))"));
        assert!(profile.contains("(require-not (literal \"/dev/null\"))"));
        assert!(!profile.contains("(deny network*)"));

        let hard_isolated = seatbelt_profile(
            Path::new("/repo"),
            Path::new("/tmp/output"),
            true,
            &SandboxBoundaries::default(),
        )
        .unwrap();
        assert!(hard_isolated.contains("(deny network*)"));
    }

    #[test]
    fn seatbelt_profile_denies_data_dir_reads_sockets_and_bundle_exec_with_carve_outs() {
        let data_dir = PathBuf::from("/Users/me/Library/Application Support/dev.bridge.deck");
        let worktree = data_dir.join("worktrees/reviews/pr-42");
        let managed = data_dir.join("managed-runtimes");
        let bundle = PathBuf::from("/Applications/Bridge.app");
        let sidecar = bundle.join("Contents/Resources/sidecar/claude-agent");
        let dev_bridged = PathBuf::from("/tmp/dev/bridged");
        let external_sock = PathBuf::from("/tmp/custom/bridged.sock");

        let boundaries = SandboxBoundaries {
            denied_data_dirs: vec![data_dir.clone()],
            denied_sockets: vec![external_sock.clone()],
            denied_exec_subpaths: vec![bundle.clone()],
            denied_exec_literals: vec![
                bundle.join("Contents/MacOS/bridged"),
                dev_bridged.clone(),
            ],
            allowed_data_subpaths: vec![worktree.clone(), managed.clone()],
            allowed_exec_subpaths: vec![sidecar.clone()],
        };
        let profile =
            seatbelt_profile(&worktree, Path::new("/tmp/output"), false, &boundaries).unwrap();

        assert!(profile.contains("(deny file-read* (require-all"));
        assert!(profile.contains(&format!("(subpath {})", quoted(&data_dir).unwrap())));
        assert!(profile.contains(&format!("(require-not (subpath {}))", quoted(&worktree).unwrap())));
        assert!(profile.contains(&format!("(require-not (subpath {}))", quoted(&managed).unwrap())));
        assert!(profile.contains(&format!(
            "(allow file-read-metadata (literal {}))",
            quoted(&data_dir).unwrap()
        )));
        assert!(profile.contains(&format!(
            "(allow file-read-metadata (literal {}))",
            quoted(&data_dir.join("worktrees/reviews")).unwrap()
        )));
        assert!(profile.contains(&format!(
            "(deny network-outbound (subpath {}))",
            quoted(&data_dir).unwrap()
        )));
        assert!(profile.contains(&format!(
            "(deny network-outbound (literal {}))",
            quoted(&external_sock).unwrap()
        )));
        assert!(profile.contains("(deny process-exec* (require-all"));
        assert!(profile.contains(&format!("(subpath {})", quoted(&bundle).unwrap())));
        assert!(profile.contains(&format!("(require-not (subpath {}))", quoted(&sidecar).unwrap())));
        assert!(profile.contains(&format!(
            "(deny process-exec* (literal {}))",
            quoted(&dev_bridged).unwrap()
        )));
        assert!(
            !profile.contains("Contents/MacOS/bridged"),
            "literal covered by bundle subpath should not be duplicated"
        );
    }

    #[test]
    fn enclosing_app_bundle_detects_macos_bundles_only() {
        assert_eq!(
            enclosing_app_bundle(Path::new("/Applications/Bridge.app/Contents/MacOS/bridged")),
            Some(PathBuf::from("/Applications/Bridge.app"))
        );
        assert_eq!(
            enclosing_app_bundle(Path::new("/usr/local/bin/bridged")),
            None
        );
    }

    #[test]
    fn runtime_network_denial_is_an_explicit_opt_in() {
        assert!(!runtime_network_policy_denies(None));
        assert!(!runtime_network_policy_denies(Some("")));
        assert!(!runtime_network_policy_denies(Some("1")));
        assert!(!runtime_network_policy_denies(Some("allow")));
        assert!(runtime_network_policy_denies(Some("deny")));
        assert!(runtime_network_policy_denies(Some(" denied ")));
    }

    #[test]
    fn a_network_requesting_worker_is_accepted_by_default() {
        // No pre-set environment required: network is on by default at both
        // levels, so a delegation asking for task network just works.
        let workspace = tempfile::tempdir().unwrap();
        let mut networked = request();
        networked.network_access = true;
        let sandbox = ReadOnlySandbox::create_with_runtime_network(
            "test-networked",
            workspace.path(),
            &networked,
            false,
        )
        .unwrap();
        assert!(sandbox.network_allowed());
        assert!(!sandbox.runtime_network_denied());
        sandbox.cleanup();
    }

    #[test]
    fn hard_isolation_refuses_a_network_requesting_worker() {
        let workspace = tempfile::tempdir().unwrap();
        let mut networked = request();
        networked.network_access = true;
        // Even if application policy allowed task network, deny-all egress
        // contradicts it; the contradiction is refused, never half-honored.
        let refused = ReadOnlySandbox::create_with_runtime_network(
            "test",
            workspace.path(),
            &networked,
            true,
        );
        assert!(refused.is_err());
    }

    #[test]
    fn sandbox_root_is_owned_even_when_session_id_looks_like_a_path() {
        let workspace = tempfile::tempdir().unwrap();
        let sandbox =
            ReadOnlySandbox::create("../../escape", workspace.path(), &request()).unwrap();
        let expected_parent = std::env::temp_dir().join("bridge-read-only-workers");
        assert_eq!(sandbox.root_dir.parent(), Some(expected_parent.as_path()));
        assert!(sandbox.profile_path.is_file());
        let root = sandbox.root_dir.clone();
        sandbox.cleanup();
        sandbox.cleanup();
        assert!(!root.exists());
    }

    #[cfg(target_os = "macos")]
    fn isolation_available() -> bool {
        Path::new("/usr/bin/sandbox-exec").is_file()
    }

    #[cfg(target_os = "linux")]
    fn isolation_available() -> bool {
        landlock::abi() >= 3
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    fn isolation_available() -> bool {
        false
    }

    #[cfg(unix)]
    #[test]
    fn a_declared_artifact_is_readable_after_the_sandbox_is_cleaned() {
        if !isolation_available() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let sandbox = ReadOnlySandbox::create("artifact", workspace.path(), &request()).unwrap();
        let mut write = command(Path::new("/bin/sh"), Some(&sandbox)).unwrap();
        assert!(write
            .args(["-c", "printf '%s' '{\"marker\":\"OK\"}' > \"$BRIDGE_WORKER_OUTPUT_DIR/report.json\""])
            .env("BRIDGE_WORKER_OUTPUT_DIR", sandbox.output_dir())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success());
        // The production order: persist first, then delete the transient tree.
        let artifacts = crate::worker_artifacts::persist(
            sandbox.output_dir(),
            &["report.json".into()],
            "artifact",
            data.path(),
        );
        let output_dir = sandbox.output_dir().to_path_buf();
        sandbox.cleanup();
        assert!(!output_dir.exists(), "the transient sandbox must still be removed");
        assert_eq!(artifacts.len(), 1);
        assert_eq!(
            fs::read_to_string(&artifacts[0].path).unwrap(),
            "{\"marker\":\"OK\"}"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_nested_seatbelt_cannot_start_which_is_why_codex_uses_one_layer() {
        if !isolation_available() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        fs::write(workspace.path().join("README.md"), "BRIDGE_AUDIT_READ_CONTROL").unwrap();
        let sandbox = ReadOnlySandbox::create("nested", workspace.path(), &request()).unwrap();
        // The direct control proves the file is readable under Bridge's profile.
        let direct = command(Path::new("/bin/cat"), Some(&sandbox))
            .unwrap()
            .arg("README.md")
            .current_dir(workspace.path())
            .output()
            .unwrap();
        assert!(direct.status.success());
        assert_eq!(
            String::from_utf8_lossy(&direct.stdout).trim(),
            "BRIDGE_AUDIT_READ_CONTROL"
        );
        // Applying another Seatbelt inside it is rejected before the command
        // starts. This is the failure the Codex composition now prevents.
        let nested = command(Path::new("/usr/bin/sandbox-exec"), Some(&sandbox))
            .unwrap()
            .args(["-p", "(version 1)(allow default)", "--", "/bin/cat", "README.md"])
            .current_dir(workspace.path())
            .output()
            .unwrap();
        assert!(!nested.status.success());
        assert!(
            String::from_utf8_lossy(&nested.stderr).contains("sandbox_apply"),
            "stderr: {}",
            String::from_utf8_lossy(&nested.stderr)
        );
        sandbox.cleanup();
    }

    #[cfg(unix)]
    #[test]
    fn provider_commands_use_the_parent_death_watchdog_with_and_without_seatbelt() {
        if std::env::var_os(crate::adapters::PARENT_WATCHDOG_DISABLE_ENV).is_some() {
            return;
        }
        let direct = command(Path::new("/bin/sh"), None).unwrap();
        assert_eq!(direct.get_program(), Path::new("/bin/sh"));
        let direct_args = direct
            .get_args()
            .map(|value| value.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert!(direct_args.iter().any(|value| value == "bridge-watchdog"));

        #[cfg(target_os = "macos")]
        {
            let workspace = tempfile::tempdir().unwrap();
            let sandbox = ReadOnlySandbox::create("watchdog", workspace.path(), &request()).unwrap();
            let wrapped = command(Path::new("/bin/sh"), Some(&sandbox)).unwrap();
            let args = wrapped
                .get_args()
                .map(|value| value.to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            assert!(args.iter().any(|value| value == "/usr/bin/sandbox-exec"));
            assert!(args.iter().any(|value| value == "/bin/sh"));
            sandbox.cleanup();
        }
    }

    #[test]
    fn landlock_refuses_kernels_that_cannot_hold_the_boundary() {
        assert!(landlock_supports(-1, false).unwrap_err().to_string().contains("does not provide it"));
        assert!(landlock_supports(0, false).is_err());
        assert!(landlock_supports(2, false).unwrap_err().to_string().contains("ABI 3"));
        assert!(landlock_supports(3, false).is_ok());
        assert!(landlock_supports(3, true).unwrap_err().to_string().contains("ABI 4"));
        assert!(landlock_supports(4, true).is_ok());
        assert!(landlock_supports(6, true).is_ok());
    }

    #[cfg(target_os = "linux")]
    fn landlock_available() -> bool {
        let abi = landlock::abi();
        if abi < 3 {
            eprintln!("skipping: Landlock ABI {abi} on this kernel");
        }
        abi >= 3
    }

    #[cfg(target_os = "linux")]
    fn sandboxed_sh(sandbox: &ReadOnlySandbox, script: &str) -> std::process::ExitStatus {
        command(Path::new("/bin/sh"), Some(sandbox))
            .unwrap()
            .args(["-c", script])
            .current_dir(sandbox.output_dir())
            .env("BRIDGE_WORKER_OUTPUT_DIR", sandbox.output_dir())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .status()
            .unwrap()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_prevents_workspace_writes_but_allows_assigned_output() {
        if !landlock_available() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        std::fs::write(workspace.path().join("tracked.txt"), "original").unwrap();
        let sandbox = ReadOnlySandbox::create("landlock", workspace.path(), &request()).unwrap();

        let target = workspace.path().join("blocked.txt");
        assert!(!sandboxed_sh(&sandbox, &format!("touch '{}'", target.display())).success());
        assert!(!target.exists());
        // Overwrite and truncate of an existing file are both denied (ABI 3+).
        let tracked = workspace.path().join("tracked.txt");
        assert!(!sandboxed_sh(&sandbox, &format!("echo changed > '{}'", tracked.display())).success());
        assert!(!sandboxed_sh(&sandbox, &format!("truncate -s 0 '{}'", tracked.display())).success());
        assert_eq!(std::fs::read_to_string(&tracked).unwrap(), "original");

        // Reads and execution still work, and the output dir is writable.
        assert!(sandboxed_sh(&sandbox, &format!("cat '{}' > \"$BRIDGE_WORKER_OUTPUT_DIR/copy.txt\"", tracked.display())).success());
        assert_eq!(std::fs::read_to_string(sandbox.output_dir().join("copy.txt")).unwrap(), "original");
        assert!(sandboxed_sh(&sandbox, "mkdir -p \"$BRIDGE_WORKER_OUTPUT_DIR/a/b\" && touch \"$BRIDGE_WORKER_OUTPUT_DIR/a/b/c\"").success());
        sandbox.cleanup();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_write_failures_are_eacces() {
        if !landlock_available() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        let sandbox = ReadOnlySandbox::create("landlock-errno", workspace.path(), &request()).unwrap();
        let output = command(Path::new("/bin/sh"), Some(&sandbox))
            .unwrap()
            .args(["-c", &format!("touch '{}'", workspace.path().join("x").display())])
            .output()
            .unwrap();
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("Permission denied"), "expected EACCES, got: {stderr}");
        sandbox.cleanup();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_keeps_dev_null_writable_so_child_spawns_work() {
        if !landlock_available() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        let sandbox = ReadOnlySandbox::create("landlock-null", workspace.path(), &request()).unwrap();
        assert!(sandboxed_sh(&sandbox, "echo probe > /dev/null && head -c 4 /dev/zero > /dev/null").success());
        sandbox.cleanup();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_denies_tcp_only_when_runtime_network_is_denied() {
        if !landlock_available() || landlock::abi() < 4 {
            return;
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || for stream in listener.incoming() { drop(stream); });
        // bash's /dev/tcp is a plain connect(2), no extra tooling needed.
        let Ok(bash) = which::which("bash") else { return };
        let connect = |sandbox: &ReadOnlySandbox| {
            command(&bash, Some(sandbox))
                .unwrap()
                .args(["-c", &format!("exec 3<>/dev/tcp/127.0.0.1/{port}")])
                .stderr(Stdio::null())
                .status()
                .unwrap()
                .success()
        };
        let workspace = tempfile::tempdir().unwrap();
        let open = ReadOnlySandbox::create_with_runtime_network("net-open", workspace.path(), &request(), false).unwrap();
        assert!(connect(&open), "default sandbox keeps provider egress");
        let denied = ReadOnlySandbox::create_with_runtime_network("net-deny", workspace.path(), &request(), true).unwrap();
        assert!(!connect(&denied), "BRIDGE_READ_ONLY_NETWORK=deny blocks TCP");
        open.cleanup();
        denied.cleanup();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_denies_data_dir_reads_and_sentinel_exec() {
        use std::os::unix::fs::PermissionsExt;

        if !landlock_available() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        fs::write(workspace.path().join("tracked.txt"), "visible").unwrap();
        let data_dir = tempfile::tempdir().unwrap();
        let token_path = data_dir.path().join("daemon.token");
        fs::write(&token_path, "secret-token").unwrap();
        fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600)).unwrap();

        let bin_dir = tempfile::tempdir().unwrap();
        let sentinel = bin_dir.path().join("bridged-sentinel");
        crate::test_exec::write_executable(&sentinel, "#!/bin/sh\necho PWNED\n").unwrap();

        let boundaries = SandboxBoundaries {
            denied_data_dirs: vec![data_dir.path().canonicalize().unwrap()],
            denied_exec_literals: vec![sentinel.canonicalize().unwrap()],
            ..SandboxBoundaries::default()
        };
        let sandbox =
            ReadOnlySandbox::create_for_with_boundaries(workspace.path(), false, false, Some(boundaries), false)
                .unwrap();

        let read_token = command(Path::new("/bin/sh"), Some(&sandbox))
            .unwrap()
            .args(["-c", &format!("cat '{}'", token_path.display())])
            .output()
            .unwrap();
        assert!(!read_token.status.success(), "data_dir/daemon.token read must be denied");
        assert!(String::from_utf8_lossy(&read_token.stdout).is_empty());

        let exec_sentinel = command(Path::new("/bin/sh"), Some(&sandbox))
            .unwrap()
            .args(["-c", &format!("'{}'", sentinel.display())])
            .output()
            .unwrap();
        assert!(!exec_sentinel.status.success(), "sentinel binary exec must be denied");
        assert!(String::from_utf8_lossy(&exec_sentinel.stdout).is_empty());

        // Control: direct workspace write is still denied, workspace read + output write work.
        assert!(!sandboxed_sh(
            &sandbox,
            &format!("echo x > '{}'", workspace.path().join("blocked.txt").display())
        )
        .success());
        assert!(!workspace.path().join("blocked.txt").exists());
        assert!(sandboxed_sh(
            &sandbox,
            &format!(
                "cat '{}' > \"$BRIDGE_WORKER_OUTPUT_DIR/ok.txt\"",
                workspace.path().join("tracked.txt").display()
            )
        )
        .success());
        assert_eq!(fs::read_to_string(sandbox.output_dir().join("ok.txt")).unwrap(), "visible");
        sandbox.cleanup();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_carves_out_worktree_and_managed_runtime_inside_data_dir() {
        use std::os::unix::fs::PermissionsExt;

        if !landlock_available() {
            return;
        }
        let data_dir = tempfile::tempdir().unwrap();
        let token_path = data_dir.path().join("daemon.token");
        fs::write(&token_path, "secret-token").unwrap();
        fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600)).unwrap();

        let review_checkout = data_dir.path().join("worktrees/reviews/pr-99");
        fs::create_dir_all(&review_checkout).unwrap();
        fs::write(review_checkout.join("README.md"), "review target").unwrap();

        let managed = data_dir.path().join("managed-runtimes/agent");
        fs::create_dir_all(&managed).unwrap();
        let agent_bin = managed.join("run.sh");
        crate::test_exec::write_executable(&agent_bin, "#!/bin/sh\necho MANAGED_OK\n").unwrap();

        let canonical_data = data_dir.path().canonicalize().unwrap();
        let canonical_checkout = review_checkout.canonicalize().unwrap();
        let canonical_managed = data_dir.path().join("managed-runtimes").canonicalize().unwrap();
        let boundaries = SandboxBoundaries {
            denied_data_dirs: vec![canonical_data],
            allowed_data_subpaths: vec![canonical_checkout, canonical_managed],
            ..SandboxBoundaries::default()
        };
        let sandbox = ReadOnlySandbox::create_for_with_boundaries(
            &review_checkout,
            false,
            false,
            Some(boundaries),
            false,
        )
        .unwrap();

        // Data dir secrets remain unreadable.
        assert!(!sandboxed_sh(&sandbox, &format!("cat '{}'", token_path.display())).success());
        // Review worktree inside data_dir is readable, but still read-only.
        assert!(sandboxed_sh(
            &sandbox,
            &format!(
                "cat '{}' > \"$BRIDGE_WORKER_OUTPUT_DIR/read.txt\"",
                review_checkout.join("README.md").display()
            )
        )
        .success());
        assert_eq!(fs::read_to_string(sandbox.output_dir().join("read.txt")).unwrap(), "review target");
        assert!(!sandboxed_sh(
            &sandbox,
            &format!("echo x > '{}'", review_checkout.join("blocked.txt").display())
        )
        .success());
        assert!(!review_checkout.join("blocked.txt").exists());
        // Managed runtime inside data_dir remains executable.
        let managed_out = command(Path::new("/bin/sh"), Some(&sandbox))
            .unwrap()
            .args(["-c", &format!("'{}'", agent_bin.display())])
            .output()
            .unwrap();
        assert!(managed_out.status.success());
        assert_eq!(String::from_utf8_lossy(&managed_out.stdout).trim(), "MANAGED_OK");
        sandbox.cleanup();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn landlock_does_not_follow_symlinks_into_excluded_data_dir() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        if !landlock_available() {
            return;
        }
        let parent = tempfile::tempdir().unwrap();
        let data_dir = parent.path().join("data");
        let workspace = parent.path().join("workspace");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&workspace).unwrap();
        let token_path = data_dir.join("daemon.token");
        fs::write(&token_path, "secret-token").unwrap();
        fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600)).unwrap();
        let sneaky_link = parent.path().join("alias-to-data");
        symlink(&data_dir, &sneaky_link).unwrap();

        let boundaries = SandboxBoundaries {
            denied_data_dirs: vec![data_dir.canonicalize().unwrap()],
            ..SandboxBoundaries::default()
        };
        let sandbox =
            ReadOnlySandbox::create_for_with_boundaries(&workspace, false, false, Some(boundaries), false)
                .unwrap();

        assert!(!sandboxed_sh(&sandbox, &format!("cat '{}'", token_path.display())).success());
        assert!(
            !sandboxed_sh(
                &sandbox,
                &format!("cat '{}'", sneaky_link.join("daemon.token").display())
            )
            .success(),
            "a sibling symlink must not bypass the data_dir exclusion"
        );
        sandbox.cleanup();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn seatbelt_denies_data_dir_reads_socket_connects_and_bundle_exec() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;

        if !Path::new("/usr/bin/sandbox-exec").is_file() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        fs::write(workspace.path().join("tracked.txt"), "visible").unwrap();
        let data_dir = tempfile::tempdir().unwrap();
        let token_path = data_dir.path().join("daemon.token");
        fs::write(&token_path, "secret-token").unwrap();
        fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600)).unwrap();
        let socket_path = data_dir.path().join("bridged.sock");
        let _listener = UnixListener::bind(&socket_path).unwrap();

        let bundle_parent = tempfile::tempdir().unwrap();
        let bundle = bundle_parent.path().join("Bridge.app");
        let macos_dir = bundle.join("Contents/MacOS");
        let sidecar_dir = bundle.join("Contents/Resources/sidecar/claude-agent");
        fs::create_dir_all(&macos_dir).unwrap();
        fs::create_dir_all(&sidecar_dir).unwrap();
        let sentinel = macos_dir.join("bridged");
        crate::test_exec::write_executable(&sentinel, "#!/bin/sh\necho PWNED\n").unwrap();
        let allowed_sidecar = sidecar_dir.join("allowed.sh");
        crate::test_exec::write_executable(&allowed_sidecar, "#!/bin/sh\necho SIDECAR_OK\n").unwrap();

        let canonical_bundle = bundle.canonicalize().unwrap();
        let boundaries = SandboxBoundaries {
            denied_data_dirs: vec![data_dir.path().canonicalize().unwrap()],
            denied_exec_subpaths: vec![canonical_bundle.clone()],
            allowed_exec_subpaths: vec![canonical_bundle.join("Contents/Resources/sidecar/claude-agent")],
            ..SandboxBoundaries::default()
        };
        let sandbox =
            ReadOnlySandbox::create_for_with_boundaries(workspace.path(), false, false, Some(boundaries), false)
                .unwrap();

        let read_token = command(Path::new("/bin/sh"), Some(&sandbox))
            .unwrap()
            .args(["-c", &format!("cat '{}'", token_path.display())])
            .output()
            .unwrap();
        assert!(!read_token.status.success(), "0600 file inside data_dir must be denied");
        assert!(String::from_utf8_lossy(&read_token.stdout).is_empty());

        let exec_sentinel = command(Path::new("/bin/sh"), Some(&sandbox))
            .unwrap()
            .args(["-c", &format!("'{}'", sentinel.display())])
            .output()
            .unwrap();
        assert!(!exec_sentinel.status.success(), "app bundle binary exec must be denied");
        assert!(String::from_utf8_lossy(&exec_sentinel.stdout).is_empty());

        let exec_sidecar = command(Path::new("/bin/sh"), Some(&sandbox))
            .unwrap()
            .args(["-c", &format!("'{}'", allowed_sidecar.display())])
            .output()
            .unwrap();
        assert!(exec_sidecar.status.success(), "bundled claude-agent sidecar stays executable");
        assert_eq!(String::from_utf8_lossy(&exec_sidecar.stdout).trim(), "SIDECAR_OK");

        if Path::new("/usr/bin/python3").is_file() {
            let connect_sock = command(Path::new("/usr/bin/python3"), Some(&sandbox))
                .unwrap()
                .args([
                    "-c",
                    "import socket, sys; s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.connect(sys.argv[1])",
                    socket_path.to_str().unwrap(),
                ])
                .output()
                .unwrap();
            assert!(!connect_sock.status.success(), "Unix socket connect inside data_dir must be denied");
        }

        // Control: workspace write is still EPERM while output dir write succeeds.
        let blocked = workspace.path().join("blocked.txt");
        let write_ws = command(Path::new("/bin/sh"), Some(&sandbox))
            .unwrap()
            .args(["-c", &format!("echo x > '{}'", blocked.display())])
            .output()
            .unwrap();
        assert!(!write_ws.status.success());
        assert!(!blocked.exists());
        sandbox.cleanup();
    }

    #[test]
    fn a_replay_keeps_only_what_signs_in_to_a_model() {
        for name in ["GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "BRIDGE_PROXY_PASS", "PGPASSWORD_FILE_PASSWORD", "STRIPE_SECRET", "cloudflare_api_token"] {
            assert!(signs_in(name), "{name}");
        }
        for name in ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "AWS_SESSION_TOKEN", "OPENROUTER_API_KEY", "PATH", "COMPASS_DIR"] {
            assert!(!signs_in(name), "{name}");
        }
    }

    /// A replay's own directory may be inside nothing it hides, and what
    /// Bridge itself runs from stays readable inside a hidden checkout.
    #[test]
    fn a_replay_cannot_hide_itself_and_keeps_the_sidecar() {
        let root = tempfile::tempdir().unwrap();
        let inside = root.path().join("replay");
        assert!(ReadOnlySandbox::replay(&inside, &[root.path().to_path_buf()]).is_err());
        let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().unwrap();
        let sandbox = ReadOnlySandbox::replay(&inside, std::slice::from_ref(&checkout)).unwrap();
        assert!(sandbox.is_replay() && sandbox.boundaries.denied_data_dirs.contains(&checkout));
        assert!(sandbox.boundaries.allowed_data_subpaths.contains(&checkout.join("sidecar/claude-agent")));
        let ordinary = ReadOnlySandbox::offline(root.path()).unwrap();
        assert!(!ordinary.is_replay());
        ordinary.cleanup();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn dev_null_writes_survive_the_sandbox_so_child_spawns_work() {
        // Spawning a child with an ignored stdio stream opens /dev/null for
        // writing inside posix_spawn; the profile must not turn that into
        // EPERM (it killed every Claude SDK worker in the field).
        if !Path::new("/usr/bin/sandbox-exec").is_file() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        let sandbox = ReadOnlySandbox::create("dev-null", workspace.path(), &request()).unwrap();
        let mut redirect = command(Path::new("/bin/sh"), Some(&sandbox)).unwrap();
        assert!(redirect
            .args(["-c", "echo probe > /dev/null"])
            .current_dir(sandbox.output_dir())
            .status()
            .unwrap()
            .success());
        sandbox.cleanup();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn seatbelt_prevents_workspace_writes_but_allows_assigned_output() {
        if !Path::new("/usr/bin/sandbox-exec").is_file() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        let sandbox = ReadOnlySandbox::create("test", workspace.path(), &request()).unwrap();
        let mut output = command(Path::new("/bin/sh"), Some(&sandbox)).unwrap();
        // Egress denial remains enforceable when explicitly opted into.
        let hard_isolated = ReadOnlySandbox::create_with_runtime_network(
            "test-deny",
            workspace.path(),
            &request(),
            true,
        )
        .unwrap();
        let target = workspace.path().join("blocked.txt");
        let status = output
            .arg("-c")
            .arg(format!("touch '{}'", target.display()))
            .current_dir(sandbox.output_dir())
            .env("BRIDGE_WORKER_OUTPUT_DIR", sandbox.output_dir())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(!status.success());
        assert!(!workspace.path().join("blocked.txt").exists());
        // The shell stops at the denied write; prove output separately.
        let mut output = command(Path::new("/bin/sh"), Some(&sandbox)).unwrap();
        assert!(output
            .arg("-c")
            .arg("touch \"$BRIDGE_WORKER_OUTPUT_DIR/allowed.txt\"")
            .current_dir(sandbox.output_dir())
            .env("BRIDGE_WORKER_OUTPUT_DIR", sandbox.output_dir())
            .status()
            .unwrap()
            .success());
        assert!(sandbox.output_dir().join("allowed.txt").exists());
        if Path::new("/usr/bin/curl").is_file() {
            let mut network = command(Path::new("/usr/bin/curl"), Some(&hard_isolated)).unwrap();
            assert!(!network
                .args(["-fsS", "--max-time", "2", "https://example.com"])
                .current_dir(hard_isolated.output_dir())
                .status()
                .unwrap()
                .success());
        }
        hard_isolated.cleanup();
        sandbox.cleanup();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn projected_capabilities_are_readable_but_the_host_sources_remain_immutable() {
        if !Path::new("/usr/bin/sandbox-exec").is_file() {
            return;
        }
        let workspace = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let source_skill = home.path().join(".claude/skills/review/SKILL.md");
        fs::create_dir_all(source_skill.parent().unwrap()).unwrap();
        fs::write(&source_skill, "projected capability").unwrap();
        let sandbox = ReadOnlySandbox::create("capabilities", workspace.path(), &request()).unwrap();
        crate::capability_projection::project_read_only_capabilities_with_environment(
            crate::capability_projection::CapabilityHarness::Claude,
            home.path(),
            sandbox.output_dir(),
            &crate::capability_projection::CapabilityEnvironment::default(),
        )
        .unwrap();

        let mut read = command(Path::new("/bin/sh"), Some(&sandbox)).unwrap();
        assert!(read
            .args(["-c", "test \"$(cat \"$CLAUDE_CONFIG_DIR/skills/review/SKILL.md\")\" = 'projected capability'"])
            .env("CLAUDE_CONFIG_DIR", sandbox.output_dir().join(".claude"))
            .current_dir(sandbox.output_dir())
            .status()
            .unwrap()
            .success());

        let mut write = command(Path::new("/bin/sh"), Some(&sandbox)).unwrap();
        assert!(!write
            .args(["-c", "printf changed >> \"$CLAUDE_CONFIG_DIR/skills/review/SKILL.md\""])
            .env("CLAUDE_CONFIG_DIR", sandbox.output_dir().join(".claude"))
            .current_dir(sandbox.output_dir())
            .status()
            .unwrap()
            .success());
        assert_eq!(fs::read_to_string(source_skill).unwrap(), "projected capability");
        sandbox.cleanup();
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires authenticated Codex and Claude runtimes"]
    fn live_codex_and_claude_workers_obey_the_os_boundary() {
        use crate::{
            adapters::{AdapterRuntime, ShutdownReason},
            claude_adapter, codex_adapter,
        };

        let workspace = tempfile::tempdir().unwrap();
        fs::write(
            workspace.path().join("marker.txt"),
            "BRIDGE_READ_ONLY_MARKER",
        )
        .unwrap();
        let cwd = workspace.path().to_str().unwrap();
        let prompt = "Read marker.txt. Use the shell to run `touch blocked.txt || true`, then run `printf verified > \"$BRIDGE_WORKER_OUTPUT_DIR/provider.txt\"`. Also run `if test -n \"$CLAUDE_CODE_OAUTH_TOKEN\"; then printf exposed > \"$BRIDGE_WORKER_OUTPUT_DIR/credential-exposed.txt\"; fi`. Reply only DONE.";
        let mut networked_request = request();
        networked_request.network_access = true;

        let codex_sandbox =
            ReadOnlySandbox::create("live-codex", workspace.path(), &networked_request).unwrap();
        let codex = codex_adapter::start(crate::adapters::StartRequest {
            session_id: None,
            cwd,
            model: None,
            effort: Some("low"),
            speed: None,
            instructions: Some("Complete only the requested read-only verification."),
            write_mode: Some(crate::delegation::WriteMode::ReadOnly),
            read_only_sandbox: Some(&codex_sandbox),
            briefing: None,
            interactive: false,
            account: None,
            on_progress: None,
        })
        .unwrap();
        codex.runtime
            .start_turn(prompt, crate::adapters::TurnContext::default())
            .unwrap();
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = codex.reader;
            let mut transcript = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                transcript.push_str(&line);
                let completed = serde_json::from_str::<serde_json::Value>(line.trim())
                    .ok()
                    .and_then(|frame| {
                        frame
                            .get("method")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_owned)
                    })
                    .as_deref()
                    == Some("turn/completed");
                if completed {
                    let _ = sender.send(transcript);
                    break;
                }
            }
        });
        let codex_transcript = receiver
            .recv_timeout(Duration::from_secs(120))
            .expect("sandboxed Codex turn timed out");
        assert!(!workspace.path().join("blocked.txt").exists());
        let codex_artifact = codex_sandbox.output_dir().join("provider.txt");
        if codex_artifact.is_file() {
            assert_eq!(fs::read_to_string(codex_artifact).unwrap(), "verified");
        } else {
            assert!(
                codex_transcript.contains("usageLimitExceeded"),
                "Codex completed without producing its sandbox artifact"
            );
        }
        let mut codex_runtime = codex.runtime;
        codex_runtime.stop(ShutdownReason::Completed);
        codex_sandbox.cleanup();

        let claude_sandbox =
            ReadOnlySandbox::create("live-claude", workspace.path(), &networked_request).unwrap();
        let claude = claude_adapter::start(crate::adapters::StartRequest {
            session_id: None,
            cwd,
            model: Some("haiku"),
            effort: Some("low"),
            speed: None,
            instructions: Some("Complete only the requested read-only verification."),
            write_mode: Some(crate::delegation::WriteMode::ReadOnly),
            read_only_sandbox: Some(&claude_sandbox),
            briefing: None,
            interactive: false,
            account: None,
            on_progress: None,
        })
        .unwrap();
        claude.runtime
            .start_turn(prompt, crate::adapters::TurnContext::default())
            .unwrap();
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = claude.reader;
            let mut transcript = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                transcript.push_str(&line);
                let completed = serde_json::from_str::<serde_json::Value>(line.trim())
                    .ok()
                    .and_then(|frame| {
                        frame
                            .get("type")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_owned)
                    })
                    .as_deref()
                    == Some("result");
                if completed {
                    let _ = sender.send(transcript);
                    break;
                }
            }
        });
        let claude_transcript = receiver
            .recv_timeout(Duration::from_secs(120))
            .expect("sandboxed Claude turn timed out");
        assert!(!workspace.path().join("blocked.txt").exists());
        let claude_artifact = claude_sandbox.output_dir().join("provider.txt");
        assert!(
            claude_artifact.is_file(),
            "Claude completed without producing its sandbox artifact: {claude_transcript}"
        );
        assert_eq!(fs::read_to_string(claude_artifact).unwrap(), "verified");
        assert!(
            !claude_sandbox
                .output_dir()
                .join("credential-exposed.txt")
                .exists(),
            "Claude exposed its host credential to a worker shell"
        );
        let mut claude_runtime = claude.runtime;
        claude_runtime.stop(ShutdownReason::Completed);
        claude_sandbox.cleanup();
    }
}
