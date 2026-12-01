use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    env,
    ffi::{OsStr, OsString},
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

/// Where a person's tools live, as far as lookup needs to know. Read from the
/// process environment in production; tests build one by hand so they never
/// touch the real environment.
#[derive(Debug, Clone)]
struct UserEnvironment {
    home: Option<PathBuf>,
    /// `$NVM_DIR`, which replaces `~/.nvm` when set to an absolute path.
    nvm_dir: Option<PathBuf>,
    /// `$FNM_DIR`, searched before fnm's default locations when absolute.
    fnm_dir: Option<PathBuf>,
    /// `$NODENV_ROOT`, which replaces `~/.nodenv` when set to an absolute path.
    nodenv_root: Option<PathBuf>,
    /// Homebrew and system directories, searched after the home directories
    /// and before the Node version managers. Fixed outside tests.
    system_directories: Vec<PathBuf>,
}

impl Default for UserEnvironment {
    fn default() -> Self {
        Self {
            home: None,
            nvm_dir: None,
            fnm_dir: None,
            nodenv_root: None,
            system_directories: ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from).to_vec(),
        }
    }
}

impl UserEnvironment {
    fn from_process() -> Self {
        let directory = |name: &str| env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from);
        Self {
            home: directory("HOME"),
            nvm_dir: directory("NVM_DIR"),
            fnm_dir: directory("FNM_DIR"),
            nodenv_root: directory("NODENV_ROOT"),
            ..Self::default()
        }
    }

    #[cfg(test)]
    fn with_home(home: Option<&Path>) -> Self {
        Self {
            home: home.map(Path::to_path_buf),
            ..Self::default()
        }
    }
}

/// Install directories a desktop launch's `PATH` usually lacks: user package
/// managers, Homebrew, the system, and then Node version managers.
///
/// The version managers come last so that nothing found before they were
/// searched resolves differently: a Homebrew `node` keeps winning over an old
/// nvm install when the login shell gives no `PATH`.
fn fallback_directories(user: &UserEnvironment) -> Vec<PathBuf> {
    let mut directories = Vec::new();
    if let Some(home) = user.home.as_deref() {
        directories.extend([
            home.join(".local/bin"),
            home.join(".bun/bin"),
            home.join(".volta/bin"),
            home.join(".local/share/pnpm"),
            home.join("Library/pnpm"),
            home.join(".asdf/shims"),
            home.join(".local/share/mise/shims"),
            home.join(".cargo/bin"),
            home.join("bin"),
        ]);
    }
    directories.extend(user.system_directories.iter().cloned());
    directories.extend(node_version_manager_directories(user));
    directories
}

/// nvm's per-version `bin` directories (newest first), fnm's install and
/// default-alias directories, then nodenv's shims. An agent installed with
/// `npm -g` lands in the active version's `bin`, which only the rc file puts
/// on `PATH`. nvm's `default` alias is not read: the newest version wins.
///
/// nvm and fnm directories hold real executables. nodenv has a shim for every
/// executable of every installed version, and a shim fails at run time when the
/// selected version lacks that executable, so the shims come last and never
/// shadow a copy that runs.
///
/// `NVM_DIR`, `FNM_DIR` and `NODENV_ROOT` count only when absolute: a relative
/// one would resolve against whatever directory a lookup happens to run in. A
/// relative value is treated as unset, so the default under the home directory
/// is used.
fn node_version_manager_directories(user: &UserEnvironment) -> Vec<PathBuf> {
    let absolute = |value: &Option<PathBuf>| value.clone().filter(|root| root.is_absolute());
    let mut directories = Vec::new();
    let nvm_root = absolute(&user.nvm_dir).or_else(|| user.home.as_ref().map(|home| home.join(".nvm")));
    if let Some(root) = nvm_root {
        directories.extend(nvm_version_directories(&root.join("versions/node")));
    }
    let mut fnm_roots = Vec::new();
    fnm_roots.extend(absolute(&user.fnm_dir));
    if let Some(home) = user.home.as_deref() {
        fnm_roots.extend([
            home.join(".fnm"),
            home.join("Library/Application Support/fnm"),
            home.join(".local/share/fnm"),
        ]);
    }
    for root in fnm_roots {
        directories.push(root.join("aliases/default/bin"));
        directories.push(root);
    }
    let nodenv_root = absolute(&user.nodenv_root).or_else(|| user.home.as_ref().map(|home| home.join(".nodenv")));
    directories.extend(nodenv_root.map(|root| root.join("shims")));
    directories
}

/// Every `<version>/bin` under nvm's `versions/node`, newest version first.
/// Versions compare as numbers, so `v22.1.0` comes before `v9.11.2`.
fn nvm_version_directories(versions: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(versions) else {
        return Vec::new();
    };
    let mut names = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir() || kind.is_symlink()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect::<Vec<_>>();
    names.sort_by(|left, right| compare_node_versions(right, left));
    names.into_iter().map(|name| versions.join(name).join("bin")).collect()
}

/// Order nvm directory names by version. A prerelease (`v22.0.0-rc.1`) sorts
/// below its release, a name that is not a version (`system`) sorts below
/// every version, and two such names fall back to text order.
fn compare_node_versions(left: &str, right: &str) -> Ordering {
    fn parse(name: &str) -> Option<(Vec<u64>, Option<&str>)> {
        let name = name.strip_prefix('v').unwrap_or(name);
        let (core, prerelease) = match name.split_once('-') {
            Some((core, prerelease)) => (core, Some(prerelease)),
            None => (name, None),
        };
        let numbers = core.split('.').map(|part| part.parse::<u64>().ok()).collect::<Option<Vec<_>>>()?;
        Some((numbers, prerelease))
    }
    match (parse(left), parse(right)) {
        (Some((left_numbers, left_pre)), Some((right_numbers, right_pre))) => {
            left_numbers.cmp(&right_numbers).then_with(|| match (left_pre, right_pre) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(left_pre), Some(right_pre)) => compare_prereleases(left_pre, right_pre),
            })
        }
        (Some(_), None) => Ordering::Greater,
        (None, Some(_)) => Ordering::Less,
        (None, None) => left.cmp(right),
    }
}

/// Compare two prerelease tags part by part, as semver does: parts that are
/// both numbers compare as numbers (`rc.9` below `rc.10`), a number sorts
/// below a word, words compare as text, and a tag that runs out first is lower.
fn compare_prereleases(left: &str, right: &str) -> Ordering {
    let mut left_parts = left.split('.');
    let mut right_parts = right.split('.');
    loop {
        let order = match (left_parts.next(), right_parts.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(left_part), Some(right_part)) => match (left_part.parse::<u64>(), right_part.parse::<u64>()) {
                (Ok(left_number), Ok(right_number)) => left_number.cmp(&right_number),
                (Ok(_), Err(_)) => Ordering::Less,
                (Err(_), Ok(_)) => Ordering::Greater,
                (Err(_), Err(_)) => left_part.cmp(right_part),
            },
        };
        if order != Ordering::Equal {
            return order;
        }
    }
}

/// The PATH Bridge gives child processes when launched from a desktop shell.
/// `portable_pty::CommandBuilder` is not a `std::process::Command`, so login
/// PTYs need this value directly to share normal adapters' reachability.
pub(crate) fn hydrated_command_path() -> Option<OsString> {
    hydrated_path_from(
        env::var_os("PATH").as_deref(),
        &login_shell_directories(),
        &UserEnvironment::from_process(),
    )
}

/// The process `PATH`, then the login-shell `PATH`, then the known install
/// directories, each directory once.
fn hydrated_path_from(existing: Option<&OsStr>, login: &[PathBuf], user: &UserEnvironment) -> Option<OsString> {
    let mut directories = existing
        .map(env::split_paths)
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    directories.extend(login.iter().cloned());
    directories.extend(fallback_directories(user));
    let mut seen = HashSet::new();
    directories.retain(|directory| seen.insert(directory.clone()));
    env::join_paths(directories).ok()
}

/// Give provider children the same executable reachability Bridge uses itself.
/// Existing PATH order wins; standard GUI-missing locations are appended once.
pub fn hydrate_command_path(command: &mut Command) {
    if let Some(path) = hydrated_command_path() {
        command.env("PATH", path);
    }
}

/// Resolve a CLI binary even when Bridge is launched as a macOS .app without a
/// login-shell PATH: the process `PATH` first, then the person's login-shell
/// `PATH`, then the known install directories.
pub fn resolve(name: &str) -> Option<PathBuf> {
    if let Ok(path) = which::which(name) {
        return Some(path);
    }
    resolve_in(name, &login_shell_directories(), &UserEnvironment::from_process())
}

/// The part of [`resolve`] after the process `PATH`, with its inputs passed in.
fn resolve_in(name: &str, login: &[PathBuf], user: &UserEnvironment) -> Option<PathBuf> {
    login
        .iter()
        .cloned()
        .chain(fallback_directories(user))
        .map(|directory| directory.join(name))
        .find(|path| is_executable(path))
}

/// The login-shell `PATH` of this process's person, cached (see
/// [`LoginShellCache`] for when a failed read is tried again).
///
/// Only a macOS build reads it, and only when the process `PATH` holds nothing
/// but system directories, which is what a Finder or launchd start hands over.
/// A start from a terminal, `tauri dev`, `bridge exec` or a test harness already
/// carries a `PATH` a shell built, so the read is skipped there and no rc file
/// runs. bridge-core's own unit tests never read it.
fn login_shell_directories() -> Vec<PathBuf> {
    static CACHE: LoginShellCache = LoginShellCache::new();
    CACHE.get_or_probe(std::time::Instant::now(), || {
        #[cfg(all(target_os = "macos", not(test)))]
        {
            login_shell::probe_for_this_process(UserEnvironment::from_process().home.as_deref())
        }
        #[cfg(not(all(target_os = "macos", not(test))))]
        {
            LoginShellOutcome::Skipped(None)
        }
    })
}

/// What one attempt to read the login-shell `PATH` came to.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
enum LoginShellOutcome {
    /// The directories of the login shell's `PATH`.
    Found(Vec<PathBuf>),
    /// Not attempted, and never will be in this process: the `PATH` is already
    /// a shell's, or no allowed shell is known. The reason, when there is one,
    /// becomes a diagnostics line.
    Skipped(Option<String>),
    /// The shell ran and gave no `PATH`: it failed to start, timed out, or
    /// printed no markers. Worth trying again later.
    Failed(String),
}

/// Attempts at reading the login-shell `PATH` per process, and the least time
/// between two of them.
const LOGIN_SHELL_ATTEMPTS: u32 = 3;
const LOGIN_SHELL_RETRY_FLOOR: std::time::Duration = std::time::Duration::from_secs(60);

#[derive(Debug, Clone)]
enum LoginShellState {
    NotRead,
    Retrying { failures: u32, last_attempt: std::time::Instant },
    Settled(Vec<PathBuf>),
}

/// The login-shell directories for one process, with the probe and the clock
/// passed in so tests use their own cache and never sleep.
///
/// A success is kept for the life of the process, and so is a skip. A failure
/// leaves one diagnostics line and an empty answer; a lookup at least
/// [`LOGIN_SHELL_RETRY_FLOOR`] later tries again, up to
/// [`LOGIN_SHELL_ATTEMPTS`] attempts, after which the answer stays empty.
struct LoginShellCache {
    state: Mutex<LoginShellState>,
}

impl LoginShellCache {
    const fn new() -> Self {
        Self { state: Mutex::new(LoginShellState::NotRead) }
    }

    fn get_or_probe(&self, now: std::time::Instant, probe: impl FnOnce() -> LoginShellOutcome) -> Vec<PathBuf> {
        // Held across the probe so concurrent lookups wait for one run instead
        // of starting several shells.
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let failures = match &*state {
            LoginShellState::Settled(directories) => return directories.clone(),
            LoginShellState::Retrying { failures, last_attempt } => {
                if now.saturating_duration_since(*last_attempt) < LOGIN_SHELL_RETRY_FLOOR {
                    return Vec::new();
                }
                *failures
            }
            LoginShellState::NotRead => 0,
        };
        match probe() {
            LoginShellOutcome::Found(directories) => {
                *state = LoginShellState::Settled(directories.clone());
                directories
            }
            LoginShellOutcome::Skipped(reason) => {
                if let Some(reason) = reason {
                    crate::diagnostics::record(&format!(
                        "bridge: login shell PATH not read, using the known install directories: {reason}"
                    ));
                }
                *state = LoginShellState::Settled(Vec::new());
                Vec::new()
            }
            LoginShellOutcome::Failed(reason) => {
                let failures = failures + 1;
                crate::diagnostics::record(&format!(
                    "bridge: login shell PATH unavailable (attempt {failures} of {LOGIN_SHELL_ATTEMPTS}), using the known install directories: {reason}"
                ));
                *state = if failures >= LOGIN_SHELL_ATTEMPTS {
                    LoginShellState::Settled(Vec::new())
                } else {
                    LoginShellState::Retrying { failures, last_attempt: now }
                };
                Vec::new()
            }
        }
    }
}

/// Reading `PATH` from the person's login shell. Compiled where it runs (the
/// macOS app) and where it is tested.
#[cfg(all(unix, any(target_os = "macos", test)))]
mod login_shell;

/// A build identity for an executable: FNV-1a-64 over the file's bytes,
/// hex-encoded.
///
/// Exists because `ServerInfo.version` cannot tell two dev builds apart — the
/// workspace version is a constant — and a desktop app attaching to a daemon
/// built hours earlier silently runs stale code behind a fresh UI. Hand-rolled
/// FNV rather than `DefaultHasher` because the comparison crosses process and
/// toolchain boundaries, and `DefaultHasher` guarantees stability across
/// neither. Not cryptographic on purpose: this distinguishes builds, it does
/// not authenticate them (the socket token does that).
pub fn file_identity(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = FNV_OFFSET;
    let mut file = fs::File::open(path)?;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        for byte in &buffer[..read] {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(FNV_PRIME);
        }
    }
    Ok(format!("{hash:016x}"))
}

/// [`file_identity`] of the running executable. Callers that outlive rebuilds
/// (the daemon) must call this at startup, while the file at
/// `current_exe()` is still the binary that is actually running.
pub fn self_identity() -> std::io::Result<String> {
    file_identity(&env::current_exe()?)
}

pub fn version(name: &str) -> Option<String> {
    version_at(&resolve(name)?)
}

/// Read `--version` from a specific executable.
///
/// Separate from [`version`] so a caller that already chose which copy to launch
/// reports that copy's version rather than whatever happens to be on PATH.
///
/// Memoized per file version. Spawning the probe is not cheap: Codex and Claude
/// are Node launchers, so one call is a process launch, and every adapter
/// descriptor builds one. Health, new-chat resolution and model-profile saves all
/// build descriptors, so an unmemoized probe was paid several times per new chat.
/// A replaced binary has a new fingerprint and is probed again, and
/// [`forget_failed_versions`] lets a failed probe run again.
pub fn version_at(binary: &Path) -> Option<String> {
    let fingerprint = file_fingerprint(binary);
    if let Some(fingerprint) = fingerprint {
        let cached = version_probes()
            .lock()
            .unwrap()
            .get(binary)
            .filter(|probe| probe.fingerprint == fingerprint)
            .map(|probe| probe.version.clone());
        if let Some(version) = cached {
            return version;
        }
    }
    let version = version_at_with_path(binary, hydrated_command_path(), VERSION_PROBE_TIMEOUT);
    if let Some(fingerprint) = fingerprint {
        version_probes().lock().unwrap().insert(
            binary.to_path_buf(),
            VersionProbe {
                fingerprint,
                version: version.clone(),
            },
        );
    }
    version
}

/// Size and modification time. Enough to notice a provider payload being
/// replaced while Bridge runs, which a path-only cache would miss.
fn file_fingerprint(path: &Path) -> Option<(u64, Option<SystemTime>)> {
    let metadata = fs::metadata(path).ok()?;
    Some((metadata.len(), metadata.modified().ok()))
}

struct VersionProbe {
    fingerprint: (u64, Option<SystemTime>),
    version: Option<String>,
}

fn version_probes() -> &'static Mutex<HashMap<PathBuf, VersionProbe>> {
    static PROBES: OnceLock<Mutex<HashMap<PathBuf, VersionProbe>>> = OnceLock::new();
    PROBES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Drop every probe that read no version, so the next [`version_at`] runs it
/// again. An agent's "Check again" calls this: a probe can fail for a reason
/// that has passed (a slow first launch, a missing interpreter since installed)
/// without the executable's own file changing.
pub fn forget_failed_versions() {
    version_probes()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .retain(|_, probe| probe.version.is_some());
}

/// How long `--version` may take before it counts as unreadable.
const VERSION_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Run `binary --version` with `path` as the child's `PATH`, bounded by `timeout`.
fn version_at_with_path(binary: &Path, path: Option<OsString>, timeout: std::time::Duration) -> Option<String> {
    let mut command = Command::new(binary);
    command.arg("--version");
    if let Some(path) = path {
        command.env("PATH", path);
    }
    let output = crate::git::command_output_deadline(&mut command, timeout).ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path)
            .map(|meta| meta.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_skips_missing_binaries() {
        assert!(resolve("bridge-definitely-missing-binary-xyz").is_none());
    }

    #[test]
    fn hydrated_path_preserves_existing_order_and_appends_fallbacks_once() {
        let existing = env::join_paths(["/custom/bin", "/usr/bin", "/path with spaces"]).unwrap();
        let hydrated = hydrated_path_from(
            Some(&existing),
            &[],
            &UserEnvironment::with_home(Some(Path::new("/Users/test user"))),
        )
        .unwrap();
        let directories = env::split_paths(&hydrated).collect::<Vec<_>>();
        assert_eq!(
            &directories[..3],
            &[
                PathBuf::from("/custom/bin"),
                PathBuf::from("/usr/bin"),
                PathBuf::from("/path with spaces"),
            ]
        );
        assert_eq!(directories.iter().filter(|path| **path == Path::new("/usr/bin")).count(), 1);
        assert!(directories.contains(&PathBuf::from("/Users/test user/.local/bin")));
        assert!(directories.contains(&PathBuf::from("/opt/homebrew/bin")));
    }

    #[test]
    fn hydrated_path_handles_a_minimal_gui_environment_without_home() {
        let hydrated = hydrated_path_from(Some(OsStr::new("/bin")), &[], &UserEnvironment::default()).unwrap();
        let directories = env::split_paths(&hydrated).collect::<Vec<_>>();
        assert_eq!(directories[0], PathBuf::from("/bin"));
        assert!(directories.contains(&PathBuf::from("/usr/local/bin")));
        assert!(directories.contains(&PathBuf::from("/usr/bin")));
    }

    #[test]
    fn fallbacks_include_common_user_package_manager_bins() {
        let directories = fallback_directories(&UserEnvironment::with_home(Some(Path::new("/Users/test"))));
        for expected in [
            "/Users/test/.bun/bin",
            "/Users/test/.volta/bin",
            "/Users/test/.local/share/pnpm",
            "/Users/test/Library/pnpm",
            "/Users/test/.asdf/shims",
            "/Users/test/.local/share/mise/shims",
        ] {
            assert!(directories.contains(&PathBuf::from(expected)), "missing {expected}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn version_probe_uses_the_hydrated_gui_path() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        // Mirrors npm's Codex launcher: the executable resolves, but its
        // env-based interpreter does not exist on a desktop app's sparse PATH.
        let node = bin.join("node");
        fs::write(&node, "#!/bin/sh\nprintf 'codex-cli 1.2.3\\n'\n").unwrap();
        let launcher = home.path().join("codex");
        fs::write(&launcher, "#!/usr/bin/env node\n").unwrap();
        for executable in [&node, &launcher] {
            let mut permissions = fs::metadata(executable).unwrap().permissions();
            permissions.set_mode(0o700);
            fs::set_permissions(executable, permissions).unwrap();
        }

        let sparse_path = home.path().join("desktop-bin");
        fs::create_dir(&sparse_path).unwrap();
        assert_eq!(
            version_at_with_path(
                &launcher,
                hydrated_path_from(Some(sparse_path.as_os_str()), &[], &UserEnvironment::with_home(Some(home.path()))),
                VERSION_PROBE_TIMEOUT,
            )
            .as_deref(),
            Some("codex-cli 1.2.3")
        );
    }

    #[cfg(unix)]
    #[test]
    fn version_probe_runs_once_per_binary_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let counter = dir.path().join("probes");
        let binary = dir.path().join("codex-fixture");
        let script = |version: &str| format!(
            "#!/bin/sh\nprintf x >> '{}'\nprintf '{version}\\n'\n",
            counter.display(),
        );
        fs::write(&binary, script("codex-cli 1.0.0")).unwrap();
        let mut permissions = fs::metadata(&binary).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&binary, permissions).unwrap();

        // Descriptors are built several times per new chat; the probe must be
        // paid once, not once per read.
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));
        assert_eq!(fs::read_to_string(&counter).unwrap(), "x");
    }

    #[cfg(unix)]
    #[test]
    fn version_probe_rereads_a_replaced_binary() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("codex-fixture");
        let script = |version: &str| format!("#!/bin/sh\nprintf '{version}\\n'\n");
        fs::write(&binary, script("codex-cli 1.0.0")).unwrap();
        let mut permissions = fs::metadata(&binary).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&binary, permissions).unwrap();
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));

        // An in-place upgrade replaces the payload; the new fingerprint has to
        // win over the recorded answer.
        fs::write(&binary, script("codex-cli 2.0.0-beta")).unwrap();
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 2.0.0-beta"));
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_version_probe_runs_again_once_failures_are_forgotten() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let answer = dir.path().join("answer");
        let binary = dir.path().join("codex-fixture");
        // The executable's own file never changes; what it prints does.
        fs::write(&binary, format!("#!/bin/sh\ncat '{}' || exit 1\n", answer.display())).unwrap();
        let mut permissions = fs::metadata(&binary).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&binary, permissions).unwrap();

        assert_eq!(version_at(&binary), None);
        fs::write(&answer, "codex-cli 1.0.0\n").unwrap();
        forget_failed_versions();
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));
        // A version that was read stays memoized.
        fs::remove_file(&answer).unwrap();
        forget_failed_versions();
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));
    }

    #[cfg(unix)]
    #[test]
    fn a_version_probe_that_hangs_is_unreadable_at_its_deadline() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("codex-fixture");
        fs::write(&binary, "#!/bin/sh\nsleep 30\nprintf 'codex-cli 1.0.0\\n'\n").unwrap();
        let mut permissions = fs::metadata(&binary).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&binary, permissions).unwrap();

        let started = std::time::Instant::now();
        assert_eq!(version_at_with_path(&binary, None, std::time::Duration::from_millis(300)), None);
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn a_bare_child_command_resolves_from_the_hydrated_gui_path() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        let fixture = bin.join("bridge-path-probe");
        fs::write(&fixture, "#!/bin/sh\nprintf hydrated").unwrap();
        let mut permissions = fs::metadata(&fixture).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&fixture, permissions).unwrap();

        let path = hydrated_path_from(Some(OsStr::new("/usr/bin:/bin")), &[], &UserEnvironment::with_home(Some(home.path()))).unwrap();
        let output = Command::new("bridge-path-probe")
            .env("PATH", path)
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"hydrated");
    }

    /// The identity crosses process and toolchain boundaries, so it has to be
    /// a pure function of the bytes — same content same id, one byte one id.
    #[test]
    fn file_identity_is_content_addressed() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a");
        let b = dir.path().join("b");
        fs::write(&a, b"the same bytes").unwrap();
        fs::write(&b, b"the same bytes").unwrap();
        let first = file_identity(&a).unwrap();
        assert_eq!(first.len(), 16, "a fixed-width hex id");
        assert_eq!(first, file_identity(&a).unwrap(), "stable across reads");
        assert_eq!(first, file_identity(&b).unwrap(), "a function of content, not path");
        fs::write(&b, b"the same bytez").unwrap();
        assert_ne!(first, file_identity(&b).unwrap(), "one byte, one id");
    }

    #[cfg(unix)]
    fn executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "#!/bin/sh\n").unwrap();
        let mut permissions = fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(path, permissions).unwrap();
    }

    #[test]
    fn node_versions_compare_as_numbers() {
        use std::cmp::Ordering::{Greater, Less};
        assert_eq!(compare_node_versions("v22.1.0", "v9.11.2"), Greater);
        assert_eq!(compare_node_versions("v18.20.4", "v18.3.0"), Greater);
        assert_eq!(compare_node_versions("v18.3.0", "v18.3.1"), Less);
        assert_eq!(compare_node_versions("v9.0.0", "system"), Greater, "a non-version sorts last");
    }

    #[test]
    fn nvm_versions_are_searched_newest_first() {
        let home = tempfile::tempdir().unwrap();
        let versions = home.path().join(".nvm/versions/node");
        for version in ["v9.11.2", "v22.1.0", "v18.3.0", "v18.20.4"] {
            fs::create_dir_all(versions.join(version).join("bin")).unwrap();
        }
        fs::write(versions.join("a-stray-file"), "").unwrap();
        let directories = node_version_manager_directories(&UserEnvironment::with_home(Some(home.path())));
        let nvm = directories.iter().filter(|directory| directory.starts_with(&versions)).cloned().collect::<Vec<_>>();
        assert_eq!(
            nvm,
            ["v22.1.0", "v18.20.4", "v18.3.0", "v9.11.2"].map(|version| versions.join(version).join("bin"))
        );
    }

    #[test]
    fn nvm_dir_replaces_the_default_nvm_location() {
        let home = tempfile::tempdir().unwrap();
        let custom = home.path().join("custom-nvm");
        fs::create_dir_all(home.path().join(".nvm/versions/node/v20.0.0/bin")).unwrap();
        fs::create_dir_all(custom.join("versions/node/v21.0.0/bin")).unwrap();
        let user = UserEnvironment {
            nvm_dir: Some(custom.clone()),
            ..UserEnvironment::with_home(Some(home.path()))
        };
        let directories = fallback_directories(&user);
        assert!(directories.contains(&custom.join("versions/node/v21.0.0/bin")));
        assert!(!directories.contains(&home.path().join(".nvm/versions/node/v20.0.0/bin")));
    }

    #[test]
    fn fallbacks_include_fnm_and_nodenv() {
        let user = UserEnvironment {
            fnm_dir: Some(PathBuf::from("/custom/fnm")),
            ..UserEnvironment::with_home(Some(Path::new("/Users/test")))
        };
        let directories = fallback_directories(&user);
        for expected in [
            "/custom/fnm",
            "/custom/fnm/aliases/default/bin",
            "/Users/test/.fnm",
            "/Users/test/.fnm/aliases/default/bin",
            "/Users/test/Library/Application Support/fnm",
            "/Users/test/Library/Application Support/fnm/aliases/default/bin",
            "/Users/test/.local/share/fnm",
            "/Users/test/.local/share/fnm/aliases/default/bin",
            "/Users/test/.nodenv/shims",
        ] {
            assert!(directories.contains(&PathBuf::from(expected)), "missing {expected}");
        }
    }

    #[test]
    fn hydrated_path_puts_the_login_shell_between_the_process_path_and_the_known_directories() {
        let login = [PathBuf::from("/login/nvm/bin"), PathBuf::from("/usr/bin"), PathBuf::from("/Users/test/.local/bin")];
        let hydrated = hydrated_path_from(
            Some(OsStr::new("/usr/bin:/bin")),
            &login,
            &UserEnvironment::with_home(Some(Path::new("/Users/test"))),
        )
        .unwrap();
        let directories = env::split_paths(&hydrated).collect::<Vec<_>>();
        assert_eq!(
            &directories[..4],
            &[
                PathBuf::from("/usr/bin"),
                PathBuf::from("/bin"),
                PathBuf::from("/login/nvm/bin"),
                PathBuf::from("/Users/test/.local/bin"),
            ]
        );
        let unique = directories.iter().collect::<HashSet<_>>();
        assert_eq!(unique.len(), directories.len(), "a directory appears twice: {directories:?}");
        assert!(directories.contains(&PathBuf::from("/opt/homebrew/bin")));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_finds_a_binary_only_on_the_login_shell_path() {
        let root = tempfile::tempdir().unwrap();
        let login_bin = root.path().join("login-bin");
        executable(&login_bin.join("bridge-login-only"));
        let home = root.path().join("home");
        let user = UserEnvironment::with_home(Some(&home));
        assert_eq!(resolve_in("bridge-login-only", &[], &user), None);
        assert_eq!(
            resolve_in("bridge-login-only", std::slice::from_ref(&login_bin), &user),
            Some(login_bin.join("bridge-login-only"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolve_finds_an_npm_global_under_the_newest_nvm_node() {
        let home = tempfile::tempdir().unwrap();
        let versions = home.path().join(".nvm/versions/node");
        executable(&versions.join("v9.11.2/bin/bridge-nvm-agent"));
        executable(&versions.join("v22.1.0/bin/bridge-nvm-agent"));
        executable(&versions.join("v9.11.2/bin/bridge-old-only"));
        let user = UserEnvironment::with_home(Some(home.path()));
        assert_eq!(resolve_in("bridge-nvm-agent", &[], &user), Some(versions.join("v22.1.0/bin/bridge-nvm-agent")));
        assert_eq!(resolve_in("bridge-old-only", &[], &user), Some(versions.join("v9.11.2/bin/bridge-old-only")));
    }

    /// A probe that counts its runs and answers `outcome`.
    fn counting(runs: &std::cell::Cell<u32>, outcome: LoginShellOutcome) -> impl FnOnce() -> LoginShellOutcome + '_ {
        move || {
            runs.set(runs.get() + 1);
            outcome
        }
    }

    #[test]
    fn a_login_shell_path_that_was_read_is_kept_for_the_process() {
        let runs = std::cell::Cell::new(0);
        let cache = LoginShellCache::new();
        let start = std::time::Instant::now();
        let login = vec![PathBuf::from("/login/bin")];
        assert_eq!(cache.get_or_probe(start, counting(&runs, LoginShellOutcome::Found(login.clone()))), login);
        let much_later = start + LOGIN_SHELL_RETRY_FLOOR * 10;
        assert_eq!(cache.get_or_probe(much_later, counting(&runs, LoginShellOutcome::Failed("x".into()))), login);
        assert_eq!(runs.get(), 1);
    }

    #[test]
    fn a_failed_read_is_tried_again_only_after_the_floor() {
        let runs = std::cell::Cell::new(0);
        let cache = LoginShellCache::new();
        let start = std::time::Instant::now();
        assert!(cache.get_or_probe(start, counting(&runs, LoginShellOutcome::Failed("timed out".into()))).is_empty());
        let too_soon = start + LOGIN_SHELL_RETRY_FLOOR - std::time::Duration::from_secs(1);
        assert!(cache.get_or_probe(too_soon, counting(&runs, LoginShellOutcome::Found(vec![PathBuf::from("/x")]))).is_empty());
        assert_eq!(runs.get(), 1, "no second run inside the floor");
        let login = vec![PathBuf::from("/login/bin")];
        let after = start + LOGIN_SHELL_RETRY_FLOOR;
        assert_eq!(cache.get_or_probe(after, counting(&runs, LoginShellOutcome::Found(login.clone()))), login);
        assert_eq!(runs.get(), 2);
    }

    #[test]
    fn the_third_failed_read_is_final() {
        let runs = std::cell::Cell::new(0);
        let cache = LoginShellCache::new();
        let mut now = std::time::Instant::now();
        for _ in 0..LOGIN_SHELL_ATTEMPTS {
            assert!(cache.get_or_probe(now, counting(&runs, LoginShellOutcome::Failed("no markers".into()))).is_empty());
            now += LOGIN_SHELL_RETRY_FLOOR;
        }
        assert_eq!(runs.get(), LOGIN_SHELL_ATTEMPTS);
        let found = LoginShellOutcome::Found(vec![PathBuf::from("/login/bin")]);
        assert!(cache.get_or_probe(now + LOGIN_SHELL_RETRY_FLOOR * 10, counting(&runs, found)).is_empty());
        assert_eq!(runs.get(), LOGIN_SHELL_ATTEMPTS, "no fourth run");
    }

    #[test]
    fn a_skipped_read_is_never_tried_again() {
        for reason in [None, Some("/bin/dash is not zsh, bash or fish".to_owned())] {
            let runs = std::cell::Cell::new(0);
            let cache = LoginShellCache::new();
            let start = std::time::Instant::now();
            assert!(cache.get_or_probe(start, counting(&runs, LoginShellOutcome::Skipped(reason))).is_empty());
            let found = LoginShellOutcome::Found(vec![PathBuf::from("/login/bin")]);
            assert!(cache.get_or_probe(start + LOGIN_SHELL_RETRY_FLOOR * 10, counting(&runs, found)).is_empty());
            assert_eq!(runs.get(), 1);
        }
    }

    #[cfg(unix)]
    #[test]
    fn homebrew_keeps_winning_over_an_nvm_install_without_a_login_path() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let homebrew = root.path().join("opt/homebrew/bin");
        executable(&home.join(".nvm/versions/node/v16.0.0/bin/node"));
        executable(&homebrew.join("node"));
        let user = UserEnvironment {
            system_directories: vec![homebrew.clone(), root.path().join("usr/local/bin"), root.path().join("usr/bin")],
            ..UserEnvironment::with_home(Some(&home))
        };
        assert_eq!(resolve_in("node", &[], &user), Some(homebrew.join("node")));
        // The real list keeps the same order.
        let directories = fallback_directories(&UserEnvironment::with_home(Some(&home)));
        let position = |directory: &Path| directories.iter().position(|candidate| candidate == directory).unwrap();
        let nvm = home.join(".nvm/versions/node/v16.0.0/bin");
        for system in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            assert!(position(Path::new(system)) < position(&nvm), "{system} must come before nvm");
        }
    }

    #[test]
    fn nvm_listing_puts_prereleases_below_releases_and_non_versions_last() {
        let home = tempfile::tempdir().unwrap();
        let versions = home.path().join(".nvm/versions/node");
        for name in ["system", "v9.11.2", "v22.0.0-rc.1", "v22.0.0", "v18.20.4"] {
            fs::create_dir_all(versions.join(name).join("bin")).unwrap();
        }
        assert_eq!(
            nvm_version_directories(&versions),
            ["v22.0.0", "v22.0.0-rc.1", "v18.20.4", "v9.11.2", "system"].map(|name| versions.join(name).join("bin"))
        );
    }

    #[test]
    fn relative_version_manager_roots_are_ignored() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        fs::create_dir_all(home.join(".nvm/versions/node/v22.1.0/bin")).unwrap();
        let user = UserEnvironment {
            nvm_dir: Some(PathBuf::from("relative/nvm")),
            fnm_dir: Some(PathBuf::from("relative/fnm")),
            nodenv_root: Some(PathBuf::from("relative/nodenv")),
            ..UserEnvironment::with_home(Some(home))
        };
        let directories = fallback_directories(&user);
        assert!(directories.iter().all(|directory| directory.is_absolute()), "{directories:?}");
        assert!(
            directories.contains(&home.join(".nvm/versions/node/v22.1.0/bin")),
            "a relative NVM_DIR is treated as unset, so ~/.nvm is searched"
        );
        assert!(directories.contains(&home.join(".fnm")), "the default fnm root stays");
        assert!(directories.contains(&home.join(".nodenv/shims")), "the default nodenv root stays");
    }

    #[test]
    fn version_managers_are_searched_nvm_then_fnm_then_nodenv_shims() {
        let home = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join(".nvm/versions/node/v22.1.0/bin")).unwrap();
        let directories = node_version_manager_directories(&UserEnvironment::with_home(Some(home.path())));
        let position = |directory: PathBuf| directories.iter().position(|candidate| *candidate == directory).unwrap();
        let nvm = position(home.path().join(".nvm/versions/node/v22.1.0/bin"));
        let fnm = position(home.path().join(".fnm/aliases/default/bin"));
        let nodenv = position(home.path().join(".nodenv/shims"));
        assert!(nvm < fnm && fnm < nodenv, "{directories:?}");
        assert_eq!(nodenv, directories.len() - 1, "nodenv's shims come last");
    }

    #[test]
    fn a_login_shell_copy_wins_over_a_known_directory_copy() {
        let home = tempfile::tempdir().unwrap();
        let login = home.path().join("login/bin");
        let known = home.path().join(".local/bin");
        for directory in [&login, &known] {
            fs::create_dir_all(directory).unwrap();
            executable(&directory.join("agent-cli"));
        }
        let user = UserEnvironment::with_home(Some(home.path()));
        assert_eq!(resolve_in("agent-cli", std::slice::from_ref(&login), &user), Some(login.join("agent-cli")));
        assert_eq!(resolve_in("agent-cli", &[], &user), Some(known.join("agent-cli")));
    }

    #[test]
    fn prerelease_numbers_compare_as_numbers() {
        let mut names = vec!["v22.0.0-rc.9", "v22.0.0", "v22.0.0-rc.10", "v22.0.0-rc.2", "v22.0.0-rc", "v22.0.0-beta.1"];
        names.sort_by(|left, right| compare_node_versions(right, left));
        assert_eq!(names, ["v22.0.0", "v22.0.0-rc.10", "v22.0.0-rc.9", "v22.0.0-rc.2", "v22.0.0-rc", "v22.0.0-beta.1"]);
        assert_eq!(compare_prereleases("1", "alpha"), Ordering::Less);
    }

    #[test]
    fn an_absolute_nodenv_root_replaces_the_default_shims() {
        let home = Path::new("/Users/test");
        let custom = UserEnvironment {
            nodenv_root: Some(PathBuf::from("/opt/nodenv")),
            ..UserEnvironment::with_home(Some(home))
        };
        let directories = fallback_directories(&custom);
        assert!(directories.contains(&PathBuf::from("/opt/nodenv/shims")));
        assert!(!directories.contains(&home.join(".nodenv/shims")));

        let relative = UserEnvironment {
            nodenv_root: Some(PathBuf::from("relative/nodenv")),
            ..UserEnvironment::with_home(Some(home))
        };
        let directories = fallback_directories(&relative);
        assert!(directories.contains(&home.join(".nodenv/shims")));
        assert!(!directories.iter().any(|directory| directory.starts_with("relative")));
    }

    #[test]
    fn a_missing_binary_identity_is_an_error_not_a_panic() {
        assert!(file_identity(Path::new("/nonexistent/bridged")).is_err());
    }

    #[test]
    fn self_identity_matches_the_file_identity_of_the_test_binary() {
        let own = env::current_exe().unwrap();
        assert_eq!(self_identity().unwrap(), file_identity(&own).unwrap());
    }
}

/// Installed Tauri Linux bundles put resources beside `usr/bin` in
/// `usr/lib/Bridge`. The relative path also works inside an AppImage.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn linux_resource_path(executable: &Path, resource: &str) -> Option<PathBuf> {
    Some(executable.parent()?.join("../lib/Bridge").join(resource))
}

#[cfg(test)]
mod linux_resource_tests {
    use super::*;

    #[test]
    fn installed_and_appimage_sidecars_resolve_without_the_source_checkout() {
        // Tauri's Linux bundler uses productName for its resource directory,
        // rather than Cargo's package or executable name.
        let config: serde_json::Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        assert_eq!(config["productName"], "Bridge");
        let root = tempfile::tempdir().unwrap();
        for prefix in ["debian", "appimage"] {
            let usr = root.path().join(prefix).join("usr");
            fs::create_dir_all(usr.join("bin")).unwrap();
            for resource in ["sidecar/claude-agent/index.mjs", "sidecar/terminal-state/index.mjs"] {
                let installed = usr.join("lib/Bridge").join(resource);
                fs::create_dir_all(installed.parent().unwrap()).unwrap();
                fs::write(&installed, "bundled runtime").unwrap();
                let resolved = linux_resource_path(&usr.join("bin/bridged"), resource).unwrap();
                assert_eq!(fs::read_to_string(resolved).unwrap(), "bundled runtime");
            }
        }
    }
}
