use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    env,
    ffi::{OsStr, OsString},
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Condvar, Mutex, MutexGuard, OnceLock, PoisonError},
    time::{Instant, SystemTime},
};

/// Where a person's tools live, as far as lookup needs to know. Read from the
/// process environment in production; tests build one by hand so they never
/// touch the real environment.
#[derive(Debug, Clone)]
struct UserEnvironment {
    home: Option<PathBuf>,
    /// Homebrew and system directories, searched after the home directories.
    /// Fixed outside tests.
    system_directories: Vec<PathBuf>,
}

impl Default for UserEnvironment {
    fn default() -> Self {
        Self {
            home: None,
            system_directories: ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from).to_vec(),
        }
    }
}

impl UserEnvironment {
    fn from_process() -> Self {
        Self {
            home: env::var_os("HOME").filter(|value| !value.is_empty()).map(PathBuf::from),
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
/// managers, Homebrew and the system. Child processes get these on their
/// `PATH`.
fn install_directories(user: &UserEnvironment) -> Vec<PathBuf> {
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
    directories
}

/// What [`resolve`] searches after the process `PATH`: the install
/// directories, then the default locations of the Node version managers.
///
/// The version managers come last so that nothing found before they were
/// searched resolves differently: a Homebrew `node` keeps winning over an old
/// nvm install.
fn known_directories(user: &UserEnvironment) -> Vec<PathBuf> {
    let mut directories = install_directories(user);
    directories.extend(node_version_manager_directories(user));
    directories
}

/// nvm's per-version `bin` directories (newest first), fnm's install and
/// default-alias directories, then nodenv's shims, all at their default
/// locations under the home directory. An agent installed with `npm -g` lands
/// in the active version's `bin`, which only the rc file puts on `PATH`. nvm's
/// `default` alias is not read: the newest version wins.
///
/// nodenv has a shim for every executable of every installed version, and a
/// shim fails at run time when the selected version lacks that executable, so
/// the shims come last and never shadow a copy that runs.
fn node_version_manager_directories(user: &UserEnvironment) -> Vec<PathBuf> {
    let Some(home) = user.home.as_deref() else {
        return Vec::new();
    };
    let mut directories = nvm_version_directories(&home.join(".nvm/versions/node"));
    for root in [
        home.join(".fnm"),
        home.join("Library/Application Support/fnm"),
        home.join(".local/share/fnm"),
    ] {
        directories.push(root.join("aliases/default/bin"));
        directories.push(root);
    }
    directories.push(home.join(".nodenv/shims"));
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

/// Order nvm directory names by version. Only a plain numeric version
/// (`v22.1.0`) counts as one; anything else (`system`, a prerelease) sorts
/// below every version, and two such names fall back to text order.
fn compare_node_versions(left: &str, right: &str) -> Ordering {
    fn parse(name: &str) -> Option<Vec<u64>> {
        let name = name.strip_prefix('v').unwrap_or(name);
        name.split('.').map(|part| part.parse::<u64>().ok()).collect()
    }
    match (parse(left), parse(right)) {
        (Some(left), Some(right)) => left.cmp(&right),
        (Some(_), None) => Ordering::Greater,
        (None, Some(_)) => Ordering::Less,
        (None, None) => left.cmp(right),
    }
}

/// The PATH Bridge gives child processes when launched from a desktop shell.
/// `portable_pty::CommandBuilder` is not a `std::process::Command`, so login
/// PTYs need this value directly to share normal adapters' reachability.
pub(crate) fn hydrated_command_path() -> Option<OsString> {
    hydrated_command_path_for(None)
}

/// [`hydrated_command_path`] for a child that runs `binary`: the directory the
/// binary came from goes right after the process `PATH`, so a launcher's
/// `#!/usr/bin/env node` finds the `node` installed next to it.
///
/// The login-shell directories are added only when a read has already
/// finished. Building a child's `PATH` never starts one.
fn hydrated_command_path_for(binary: Option<&Path>) -> Option<OsString> {
    hydrated_path_from(
        env::var_os("PATH").as_deref(),
        binary.and_then(binary_directory),
        LOGIN_SHELL.finished(),
        &UserEnvironment::from_process(),
    )
}

/// The directory of an absolute executable path; `None` for a bare name.
fn binary_directory(binary: &Path) -> Option<&Path> {
    binary.is_absolute().then(|| binary.parent()).flatten()
}

/// The process `PATH`, then the binary's directory, then the login-shell
/// directories, then the install directories, each directory once.
fn hydrated_path_from(
    existing: Option<&OsStr>,
    binary_directory: Option<&Path>,
    login: &[PathBuf],
    user: &UserEnvironment,
) -> Option<OsString> {
    let mut directories = existing
        .map(env::split_paths)
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    directories.extend(binary_directory.map(Path::to_path_buf));
    directories.extend(login.iter().cloned());
    directories.extend(install_directories(user));
    let mut seen = HashSet::new();
    directories.retain(|directory| seen.insert(directory.clone()));
    env::join_paths(directories).ok()
}

/// Give provider children the same executable reachability Bridge uses itself.
/// Existing PATH order wins; the directory of the program being run and the
/// standard GUI-missing locations are appended once.
pub fn hydrate_command_path(command: &mut Command) {
    let program = PathBuf::from(command.get_program());
    if let Some(path) = hydrated_command_path_for(Some(&program)) {
        command.env("PATH", path);
    }
}

/// Resolve a CLI binary even when Bridge is launched as a macOS .app without a
/// login-shell PATH: the process `PATH` first, then the known install
/// directories, and only when neither has it, the person's login-shell `PATH`.
pub fn resolve(name: &str) -> Option<PathBuf> {
    if let Some(directories) = agent_search::limit(name) {
        return first_executable(&directories, name);
    }
    if let Ok(path) = which::which(name) {
        return Some(path);
    }
    resolve_in(name, &UserEnvironment::from_process(), || LOGIN_SHELL.get_or_read(read_login_shell))
}

/// Where the agents and `gh` may be found. `BRIDGE_AGENT_PATH`, a list like
/// `PATH`, limits them to its directories, and an empty one to none.
///
/// The tests set it. A test core used to find the person's own agents and start
/// each one, with their sign-ins, on every boot: most of the suite's CPU time,
/// and results that changed with the Mac.
pub mod agent_search {
    use std::{env, path::PathBuf};

    pub const VARIABLE: &str = "BRIDGE_AGENT_PATH";

    const PROGRAMS: [&str; 9] = ["agent", "agy", "claude", "codex", "cursor-agent", "gh", "grok", "opencode", "pi"];

    /// The only directories to search for `name`; `None` when nothing limits it.
    pub(crate) fn limit(name: &str) -> Option<Vec<PathBuf>> {
        if !PROGRAMS.contains(&name) {
            return None;
        }
        match env::var_os(VARIABLE) {
            Some(list) => Some(env::split_paths(&list).filter(|directory| directory.is_absolute()).collect()),
            None => unit_test().then(Vec::new),
        }
    }

    /// bridge-core's own tests find none, except the live ones: those are
    /// ignored by default and need the real programs.
    fn unit_test() -> bool {
        cfg!(test) && !env::args().any(|argument| argument == "--ignored" || argument == "--include-ignored")
    }
}

/// The part of [`resolve`] after the process `PATH`, with its inputs passed in.
/// `login` is called only when no known directory has `name`.
fn resolve_in<'a>(name: &str, user: &UserEnvironment, login: impl FnOnce() -> &'a [PathBuf]) -> Option<PathBuf> {
    first_executable(&known_directories(user), name).or_else(|| first_executable(login(), name))
}

fn first_executable(directories: &[PathBuf], name: &str) -> Option<PathBuf> {
    directories
        .iter()
        .map(|directory| directory.join(name))
        .find(|path| is_executable(path))
}

/// This process's login-shell `PATH`, read at most once.
static LOGIN_SHELL: LoginShellRead = LoginShellRead::new();

/// Read the login-shell `PATH` for this process.
///
/// Only a macOS build reads it, and only when the process `PATH` holds nothing
/// but system directories, which is what a Finder or launchd start hands over.
/// A start from a terminal, `tauri dev`, `bridge exec` or a test harness already
/// carries a `PATH` a shell built, so the read is skipped there and no rc file
/// runs. bridge-core's own unit tests never read it.
fn read_login_shell() -> LoginShellOutcome {
    #[cfg(all(target_os = "macos", not(test)))]
    {
        login_shell::probe_for_this_process(UserEnvironment::from_process().home.as_deref())
    }
    #[cfg(not(all(target_os = "macos", not(test))))]
    {
        LoginShellOutcome::Skipped(None)
    }
}

/// What reading the login-shell `PATH` came to.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
enum LoginShellOutcome {
    /// The directories of the login shell's `PATH`.
    Found(Vec<PathBuf>),
    /// Not attempted: the `PATH` is already a shell's, or no allowed shell is
    /// known. The reason, when there is one, becomes a diagnostics line.
    Skipped(Option<String>),
    /// The shell ran and gave no `PATH`: it failed to start, timed out, or
    /// printed no markers.
    Failed(String),
}

/// The login-shell directories of one process. The first lookup that misses
/// every known directory reads them; whatever that read comes to, found,
/// skipped or failed, is the answer until the process ends. Relaunching Bridge
/// reads again.
///
/// Lookups that arrive while that first read runs wait for it; once it has
/// finished nothing waits. [`Self::finished`] never waits and never reads.
struct LoginShellRead {
    directories: OnceLock<Vec<PathBuf>>,
}

impl LoginShellRead {
    const fn new() -> Self {
        Self { directories: OnceLock::new() }
    }

    fn get_or_read(&self, read: impl FnOnce() -> LoginShellOutcome) -> &[PathBuf] {
        self.directories.get_or_init(|| match read() {
            LoginShellOutcome::Found(directories) => directories,
            LoginShellOutcome::Skipped(None) => Vec::new(),
            LoginShellOutcome::Skipped(Some(reason)) => {
                crate::diagnostics::record(&format!(
                    "bridge: login shell PATH not read, using the known install directories: {reason}"
                ));
                Vec::new()
            }
            LoginShellOutcome::Failed(reason) => {
                crate::diagnostics::record(&format!(
                    "bridge: login shell PATH unavailable until Bridge is relaunched, using the known install directories: {reason}"
                ));
                Vec::new()
            }
        })
    }

    /// The directories if a read has finished, otherwise none.
    fn finished(&self) -> &[PathBuf] {
        self.directories.get().map_or(&[], Vec::as_slice)
    }
}

/// Reading `PATH` from the person's login shell. Compiled where it runs (the
/// macOS app) and where it is tested.
#[cfg(all(unix, any(target_os = "macos", test)))]
mod login_shell;

/// A build identity for an executable: an FNV-style 64-bit hash over the
/// file, eight bytes a step, hex-encoded.
///
/// Exists because `ServerInfo.version` cannot tell two dev builds apart — the
/// workspace version is a constant — and a desktop app attaching to a daemon
/// built hours earlier silently runs stale code behind a fresh UI. Hand-rolled
/// FNV rather than `DefaultHasher` because the comparison crosses process and
/// toolchain boundaries, and `DefaultHasher` guarantees stability across
/// neither. Not cryptographic on purpose: this distinguishes builds, it does
/// not authenticate them (the socket token does that). Every launch waits for
/// it twice, on a file of about 60 MB, so it reads words and not bytes.
pub fn file_identity(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = FNV_OFFSET;
    // The rotation carries a word's high bits back down; multiplying alone
    // only ever moves them up.
    let mut mix = |value: u64| hash = (hash.rotate_left(5) ^ value).wrapping_mul(FNV_PRIME);
    let mut file = fs::File::open(path)?;
    let mut buffer = vec![0u8; 256 * 1024];
    let mut length = 0u64;
    loop {
        // Fill the buffer, so where a read happens to stop never changes the id.
        let mut filled = 0;
        while filled < buffer.len() {
            match file.read(&mut buffer[filled..])? {
                0 => break,
                read => filled += read,
            }
        }
        let mut words = buffer[..filled].chunks_exact(8);
        for word in &mut words {
            mix(word.iter().rev().fold(0, |word, byte| word << 8 | u64::from(*byte)));
        }
        words.remainder().iter().for_each(|byte| mix(u64::from(*byte)));
        length += filled as u64;
        if filled < buffer.len() {
            break;
        }
    }
    mix(length);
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
/// A replaced binary has a new fingerprint and is probed again. Explicit
/// refresh also invalidates successful probes: launchers and shims can keep
/// the same file while the runtime they invoke changes.
pub fn version_at(binary: &Path) -> Option<String> {
    version_probes().read_with(binary, |binary| {
        version_at_with_path(binary, hydrated_command_path_for(Some(binary)), VERSION_PROBE_TIMEOUT)
    })
}

/// Size and modification time notice replaced provider payloads.
fn file_fingerprint(path: &Path) -> Option<(u64, Option<SystemTime>)> {
    let metadata = fs::metadata(path).ok()?;
    Some((metadata.len(), metadata.modified().ok()))
}

struct VersionProbe {
    fingerprint: (u64, Option<SystemTime>),
    generation: u64,
    // None is in flight; Some(None) is a completed, unreadable version.
    version: Option<Option<String>>,
}

#[derive(Default)]
struct VersionCacheState {
    generation: u64,
    probes: HashMap<PathBuf, VersionProbe>,
}

/// Shared by agent and Node probes. No process runs under the cache lock, and
/// a probe begun before a refresh cannot overwrite the refreshed observation.
/// Callers that meet a probe in flight wait for its answer.
#[derive(Default)]
pub(crate) struct VersionCache {
    state: Mutex<VersionCacheState>,
    changed: Condvar,
}

impl VersionCache {
    pub(crate) fn read_with(&self, binary: &Path, probe: impl FnOnce(&Path) -> Option<String>) -> Option<String> {
        let fingerprint = file_fingerprint(binary)?;
        let waiting_since = Instant::now();
        let mut state = self.lock();
        let generation = loop {
            let Some(cached) = state.probes.get(binary).filter(|cached| cached.fingerprint == fingerprint) else {
                state.generation = state.generation.wrapping_add(1);
                let generation = state.generation;
                state.probes.insert(binary.to_path_buf(), VersionProbe { fingerprint, generation, version: None });
                break generation;
            };
            if let Some(version) = &cached.version {
                return version.clone();
            }
            let left = VERSION_PROBE_TIMEOUT.saturating_sub(waiting_since.elapsed());
            if left.is_zero() {
                break cached.generation;
            }
            state = self.changed.wait_timeout(state, left).unwrap_or_else(PoisonError::into_inner).0;
        };
        drop(state);
        let version = probe(binary);
        let mut state = self.lock();
        if let Some(cached) = state.probes.get_mut(binary).filter(|cached| cached.generation == generation) {
            cached.version = Some(version.clone());
        }
        drop(state);
        self.changed.notify_all();
        version
    }

    fn lock(&self) -> MutexGuard<'_, VersionCacheState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn forget(&self, binary: &Path) {
        self.lock().probes.remove(binary);
        self.changed.notify_all();
    }

    pub(crate) fn clear(&self) {
        self.lock().probes.clear();
        self.changed.notify_all();
    }
}

fn version_probes() -> &'static VersionCache {
    static PROBES: OnceLock<VersionCache> = OnceLock::new();
    PROBES.get_or_init(VersionCache::default)
}

/// Re-probe this executable on its next check, including a successful but
/// outdated version from an unchanged shim. Other agents keep their caches.
pub(crate) fn forget_version(binary: &Path) {
    version_probes().forget(binary);
}

/// How long `--version` may take before it counts as unreadable.
const VERSION_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// `--version` from an executable that is not launched yet, such as a staged
/// update, never cached: the file is about to move, and a cached answer for a
/// path that later holds different bytes would be wrong.
pub(crate) fn probe_version_uncached(binary: &Path, timeout: std::time::Duration) -> Option<String> {
    version_at_with_path(binary, hydrated_command_path_for(Some(binary)), timeout)
}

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

pub(crate) fn is_executable(path: &Path) -> bool {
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
            None,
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
        let hydrated = hydrated_path_from(Some(OsStr::new("/bin")), None, &[], &UserEnvironment::default()).unwrap();
        let directories = env::split_paths(&hydrated).collect::<Vec<_>>();
        assert_eq!(directories[0], PathBuf::from("/bin"));
        assert!(directories.contains(&PathBuf::from("/usr/local/bin")));
        assert!(directories.contains(&PathBuf::from("/usr/bin")));
    }

    #[test]
    fn fallbacks_include_common_user_package_manager_bins() {
        let directories = install_directories(&UserEnvironment::with_home(Some(Path::new("/Users/test"))));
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
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        // Mirrors npm's Codex launcher: the executable resolves, but its
        // env-based interpreter does not exist on a desktop app's sparse PATH.
        let node = bin.join("node");
        crate::test_exec::write_executable(&node, "#!/bin/sh\nprintf 'codex-cli 1.2.3\\n'\n").unwrap();
        let launcher = home.path().join("codex");
        crate::test_exec::write_executable(&launcher, "#!/usr/bin/env node\n").unwrap();

        let sparse_path = home.path().join("desktop-bin");
        fs::create_dir(&sparse_path).unwrap();
        assert_eq!(
            version_at_with_path(
                &launcher,
                hydrated_path_from(Some(sparse_path.as_os_str()), None, &[], &UserEnvironment::with_home(Some(home.path()))),
                VERSION_PROBE_TIMEOUT,
            )
            .as_deref(),
            Some("codex-cli 1.2.3")
        );
    }

    #[cfg(unix)]
    #[test]
    fn version_probe_runs_once_per_binary_file() {
        let dir = tempfile::tempdir().unwrap();
        let counter = dir.path().join("probes");
        let binary = dir.path().join("codex-fixture");
        let script = |version: &str| format!(
            "#!/bin/sh\nprintf x >> '{}'\nprintf '{version}\\n'\n",
            counter.display(),
        );
        crate::test_exec::write_executable(&binary, script("codex-cli 1.0.0")).unwrap();

        // Descriptors are built several times per new chat; the probe must be
        // paid once, not once per read.
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));
        assert_eq!(fs::read_to_string(&counter).unwrap(), "x");
    }

    #[cfg(unix)]
    #[test]
    fn version_probe_rereads_a_replaced_binary() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("codex-fixture");
        let script = |version: &str| format!("#!/bin/sh\nprintf '{version}\\n'\n");
        crate::test_exec::write_executable(&binary, script("codex-cli 1.0.0")).unwrap();
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));

        // An in-place upgrade replaces the payload; the new fingerprint has to
        // win over the recorded answer.
        fs::write(&binary, script("codex-cli 2.0.0-beta")).unwrap();
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 2.0.0-beta"));
    }

    #[cfg(unix)]
    #[test]
    fn an_explicit_refresh_rechecks_failed_and_successful_versions() {
        let dir = tempfile::tempdir().unwrap();
        let answer = dir.path().join("answer");
        let binary = dir.path().join("codex-fixture");
        // The executable's own file never changes; what it prints does.
        crate::test_exec::write_executable(&binary, format!("#!/bin/sh\ncat '{}' || exit 1\n", answer.display())).unwrap();

        assert_eq!(version_at(&binary), None);
        fs::write(&answer, "codex-cli 1.0.0\n").unwrap();
        forget_version(&binary);
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));
        // A shim can switch versions without its own file changing.
        fs::write(&answer, "codex-cli 2.0.0\n").unwrap();
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 1.0.0"));
        forget_version(&binary);
        assert_eq!(version_at(&binary).as_deref(), Some("codex-cli 2.0.0"));
    }

    #[test]
    fn callers_that_meet_a_probe_in_flight_share_its_answer() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let cache = VersionCache::default();
        let probes = std::sync::atomic::AtomicUsize::new(0);
        let started = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    started.wait();
                    let version = cache.read_with(file.path(), |_| {
                        probes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(100));
                        Some("1.0.0".into())
                    });
                    assert_eq!(version.as_deref(), Some("1.0.0"));
                });
            }
        });
        assert_eq!(probes.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn a_refresh_sends_a_waiting_caller_to_a_probe_of_its_own() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let cache = VersionCache::default();
        std::thread::scope(|scope| {
            let (inside, reached) = std::sync::mpsc::channel();
            let (finish, may_finish) = std::sync::mpsc::channel::<()>();
            let cache = &cache;
            let path = file.path();
            let old = scope.spawn(move || cache.read_with(path, |_| {
                inside.send(()).unwrap();
                may_finish.recv().unwrap();
                Some("old".into())
            }));
            reached.recv().unwrap();
            let waiting = scope.spawn(move || cache.read_with(path, |_| Some("new".into())));
            cache.forget(path);
            assert_eq!(waiting.join().unwrap().as_deref(), Some("new"), "answered while the old probe still runs");
            finish.send(()).unwrap();
            assert_eq!(old.join().unwrap().as_deref(), Some("old"));
        });
        assert_eq!(cache.read_with(file.path(), |_| panic!("the newer answer stays")).as_deref(), Some("new"));
    }

    #[test]
    fn a_probe_started_before_refresh_cannot_repopulate_the_cache() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let cache = VersionCache::default();
        let old = cache.read_with(file.path(), |path| {
            cache.forget(path);
            assert_eq!(cache.read_with(path, |_| Some("new".into())).as_deref(), Some("new"));
            Some("old".into())
        });
        assert_eq!(old.as_deref(), Some("old"));
        assert_eq!(cache.read_with(file.path(), |_| panic!("fresh result must stay cached")).as_deref(), Some("new"));
        cache.clear();
        assert_eq!(cache.read_with(file.path(), |_| Some("after clear".into())).as_deref(), Some("after clear"));
    }

    #[test]
    fn refreshing_another_executable_keeps_an_inflight_probe_cached() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let other = tempfile::NamedTempFile::new().unwrap();
        let cache = VersionCache::default();
        assert_eq!(cache.read_with(file.path(), |_| {
            cache.forget(other.path());
            Some("unchanged".into())
        }).as_deref(), Some("unchanged"));
        assert_eq!(cache.read_with(file.path(), |_| panic!("another executable's refresh must not invalidate this probe")).as_deref(), Some("unchanged"));
    }

    #[test]
    fn a_replaced_file_keeps_the_newer_probe_when_an_old_probe_finishes() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let cache = VersionCache::default();
        cache.read_with(file.path(), |path| {
            fs::write(path, "replacement").unwrap();
            assert_eq!(cache.read_with(path, |_| Some("new".into())).as_deref(), Some("new"));
            Some("old".into())
        });
        assert_eq!(cache.read_with(file.path(), |_| panic!("a replaced file's observation must win")).as_deref(), Some("new"));
    }

    #[cfg(unix)]
    #[test]
    fn a_version_probe_that_hangs_is_unreadable_at_its_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("codex-fixture");
        crate::test_exec::write_executable(&binary, "#!/bin/sh\nsleep 30\nprintf 'codex-cli 1.0.0\\n'\n").unwrap();

        let started = std::time::Instant::now();
        assert_eq!(version_at_with_path(&binary, None, std::time::Duration::from_millis(300)), None);
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn a_bare_child_command_resolves_from_the_hydrated_gui_path() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        let fixture = bin.join("bridge-path-probe");
        crate::test_exec::write_executable(&fixture, "#!/bin/sh\nprintf hydrated").unwrap();

        let path = hydrated_path_from(Some(OsStr::new("/usr/bin:/bin")), None, &[], &UserEnvironment::with_home(Some(home.path()))).unwrap();
        let output = Command::new("bridge-path-probe")
            .env("PATH", path)
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"hydrated");
    }

    #[test]
    fn a_test_never_starts_an_agent_installed_on_this_machine() {
        if agent_search::limit("claude").is_none() {
            return;
        }
        assert_eq!(crate::codex_adapter::unmanaged_runtime(), None);
        assert!(crate::claude_adapter::discover_models().is_err());
        assert_eq!(crate::github_surface::GithubSurface::discover().availability(), crate::github_surface::GithubAvailability::NotInstalled);
        // Claude's own state is about Node and the sidecar, which tests do run.
        for agent in crate::adapters::AdapterRegistry::built_in().unwrap().descriptors() {
            assert!(agent.id == "claude" || !agent.available, "{} was found; add its program to `agent_search`", agent.id);
        }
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

    #[test]
    fn file_identity_covers_every_byte_and_the_length() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("daemon");
        // Longer than one buffer, and no multiple of eight.
        let original: Vec<u8> = (0..300_003u32).map(|index| (index % 251) as u8).collect();
        let identity = |bytes: &[u8]| {
            fs::write(&path, bytes).unwrap();
            file_identity(&path).unwrap()
        };
        let mut seen = std::collections::HashSet::from([identity(&original)]);
        for index in [0, 7, 8, 150_000, 262_143, 262_144, 299_999, 300_000, 300_002] {
            let mut changed = original.clone();
            changed[index] ^= 0x80;
            assert!(seen.insert(identity(&changed)), "byte {index} is part of the id");
        }
        assert!(seen.insert(identity(&original[..300_002])), "one byte shorter");
        assert!(seen.insert(identity(&[&original[..], &[0]].concat())), "one zero byte longer");
    }

    #[cfg(unix)]
    fn executable(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        crate::test_exec::write_executable(path, "#!/bin/sh\n").unwrap();
    }

    /// A login directory list for `resolve_in` that fails the test if read.
    fn never_read<'a>() -> &'a [PathBuf] {
        panic!("the login shell must not be read")
    }

    #[test]
    fn node_versions_compare_as_numbers_and_anything_else_sorts_last() {
        use std::cmp::Ordering::{Greater, Less};
        assert_eq!(compare_node_versions("v22.1.0", "v9.11.2"), Greater);
        assert_eq!(compare_node_versions("v18.20.4", "v18.3.0"), Greater);
        assert_eq!(compare_node_versions("v18.3.0", "v18.3.1"), Less);
        assert_eq!(compare_node_versions("v9.0.0", "system"), Greater, "a non-version sorts last");
        assert_eq!(compare_node_versions("v9.0.0", "v23.0.0-rc.1"), Greater, "a prerelease is not a plain version");
    }

    #[test]
    fn nvm_versions_are_searched_newest_first() {
        let home = tempfile::tempdir().unwrap();
        let versions = home.path().join(".nvm/versions/node");
        for version in ["v9.11.2", "system", "v22.1.0", "v18.3.0", "v23.0.0-rc.1", "v18.20.4"] {
            fs::create_dir_all(versions.join(version).join("bin")).unwrap();
        }
        fs::write(versions.join("a-stray-file"), "").unwrap();
        assert_eq!(
            nvm_version_directories(&versions),
            ["v22.1.0", "v18.20.4", "v18.3.0", "v9.11.2", "v23.0.0-rc.1", "system"]
                .map(|version| versions.join(version).join("bin"))
        );
    }

    #[test]
    fn known_directories_include_the_default_fnm_and_nodenv_locations() {
        let directories = known_directories(&UserEnvironment::with_home(Some(Path::new("/Users/test"))));
        for expected in [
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

    #[cfg(unix)]
    #[test]
    fn resolve_finds_an_npm_global_under_the_newest_nvm_node() {
        let home = tempfile::tempdir().unwrap();
        let versions = home.path().join(".nvm/versions/node");
        executable(&versions.join("v9.11.2/bin/bridge-nvm-agent"));
        executable(&versions.join("v22.1.0/bin/bridge-nvm-agent"));
        executable(&versions.join("v9.11.2/bin/bridge-old-only"));
        let user = UserEnvironment::with_home(Some(home.path()));
        assert_eq!(resolve_in("bridge-nvm-agent", &user, never_read), Some(versions.join("v22.1.0/bin/bridge-nvm-agent")));
        assert_eq!(resolve_in("bridge-old-only", &user, never_read), Some(versions.join("v9.11.2/bin/bridge-old-only")));
    }

    /// The ordering the boot path depends on: a tool in a Homebrew-style known
    /// directory (`gh`, `node`) is found there, ahead of an nvm copy and of a
    /// login-shell copy, and no login shell is started to find it.
    #[cfg(unix)]
    #[test]
    fn a_known_directory_wins_and_no_login_shell_is_read() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let homebrew = root.path().join("opt/homebrew/bin");
        let login_bin = root.path().join("login-bin");
        for directory in [&homebrew, &login_bin, &home.join(".nvm/versions/node/v16.0.0/bin")] {
            executable(&directory.join("node"));
        }
        executable(&homebrew.join("gh"));
        let user = UserEnvironment {
            system_directories: vec![homebrew.clone(), root.path().join("usr/local/bin"), root.path().join("usr/bin")],
            ..UserEnvironment::with_home(Some(&home))
        };
        let runs = std::sync::atomic::AtomicU32::new(0);
        let read = LoginShellRead::new();
        let login = || {
            read.get_or_read(|| {
                runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                LoginShellOutcome::Found(vec![login_bin.clone()])
            })
        };
        assert_eq!(resolve_in("gh", &user, login), Some(homebrew.join("gh")));
        assert_eq!(resolve_in("node", &user, login), Some(homebrew.join("node")));
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 0, "a known directory had it, so no shell ran");
        assert!(read.finished().is_empty());

        // The real list keeps Homebrew and the system ahead of nvm.
        let directories = known_directories(&UserEnvironment::with_home(Some(&home)));
        let position = |directory: &Path| directories.iter().position(|candidate| candidate == directory).unwrap();
        let nvm = home.join(".nvm/versions/node/v16.0.0/bin");
        for system in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            assert!(position(Path::new(system)) < position(&nvm), "{system} must come before nvm");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_login_shell_is_read_only_when_no_known_directory_has_the_tool() {
        let root = tempfile::tempdir().unwrap();
        let login_bin = root.path().join("login-bin");
        executable(&login_bin.join("bridge-login-only"));
        let user = UserEnvironment {
            system_directories: Vec::new(),
            ..UserEnvironment::with_home(Some(&root.path().join("home")))
        };
        let runs = std::sync::atomic::AtomicU32::new(0);
        let read = LoginShellRead::new();
        let login = || {
            read.get_or_read(|| {
                runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                LoginShellOutcome::Found(vec![login_bin.clone()])
            })
        };
        assert_eq!(resolve_in("bridge-login-only", &user, login), Some(login_bin.join("bridge-login-only")));
        assert_eq!(resolve_in("bridge-missing-everywhere", &user, login), None);
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    /// A probe that counts its runs and answers `outcome`.
    fn counting(runs: &std::sync::atomic::AtomicU32, outcome: LoginShellOutcome) -> impl FnOnce() -> LoginShellOutcome + '_ {
        move || {
            runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            outcome
        }
    }

    #[test]
    fn the_login_shell_is_read_once_per_process_whatever_the_first_read_came_to() {
        let login = vec![PathBuf::from("/login/bin")];
        for first in [
            LoginShellOutcome::Found(login.clone()),
            LoginShellOutcome::Failed("timed out".into()),
            LoginShellOutcome::Skipped(None),
            LoginShellOutcome::Skipped(Some("SHELL is not set".into())),
        ] {
            let runs = std::sync::atomic::AtomicU32::new(0);
            let read = LoginShellRead::new();
            let expected = match &first {
                LoginShellOutcome::Found(directories) => directories.clone(),
                _ => Vec::new(),
            };
            assert_eq!(read.get_or_read(counting(&runs, first)), expected);
            let other = LoginShellOutcome::Found(vec![PathBuf::from("/second/bin")]);
            assert_eq!(read.get_or_read(counting(&runs, other)), expected, "the first answer stays");
            assert_eq!(read.finished(), expected);
            assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);
        }
    }

    #[test]
    fn lookups_racing_the_first_read_share_it() {
        let runs = std::sync::atomic::AtomicU32::new(0);
        let read = LoginShellRead::new();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    let directories = read.get_or_read(|| {
                        runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(50));
                        LoginShellOutcome::Found(vec![PathBuf::from("/login/bin")])
                    });
                    assert_eq!(directories, [PathBuf::from("/login/bin")]);
                });
            }
        });
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn building_a_child_path_never_starts_a_read() {
        let read = LoginShellRead::new();
        let user = UserEnvironment::with_home(Some(Path::new("/Users/test")));
        // Before any read: the child PATH has no login directories, and
        // building it left the read unstarted.
        let before = hydrated_path_from(Some(OsStr::new("/usr/bin:/bin")), None, read.finished(), &user).unwrap();
        assert!(!env::split_paths(&before).any(|directory| directory == Path::new("/login/bin")));
        assert!(read.directories.get().is_none(), "a child PATH started a read");

        // After a read finished elsewhere, children get its directories.
        read.get_or_read(|| LoginShellOutcome::Found(vec![PathBuf::from("/login/bin")]));
        let after = hydrated_path_from(Some(OsStr::new("/usr/bin:/bin")), None, read.finished(), &user).unwrap();
        let directories = env::split_paths(&after).collect::<Vec<_>>();
        assert_eq!(&directories[..3], &[PathBuf::from("/usr/bin"), PathBuf::from("/bin"), PathBuf::from("/login/bin")]);
    }

    #[test]
    fn a_child_path_gets_the_binary_directory_and_no_other_version_manager_directory() {
        let home = tempfile::tempdir().unwrap();
        let versions = home.path().join(".nvm/versions/node");
        for version in ["v18.20.4", "v20.0.0", "v22.1.0"] {
            fs::create_dir_all(versions.join(version).join("bin")).unwrap();
        }
        let user = UserEnvironment::with_home(Some(home.path()));
        let agent_directory = versions.join("v20.0.0/bin");
        let hydrated = hydrated_path_from(Some(OsStr::new("/usr/bin:/bin")), Some(&agent_directory), &[], &user).unwrap();
        let directories = env::split_paths(&hydrated).collect::<Vec<_>>();
        assert_eq!(directories[2], agent_directory, "the binary's own directory follows the process PATH");
        let managed = directories
            .iter()
            .filter(|directory| directory.starts_with(home.path().join(".nvm")) || directory.starts_with(home.path().join(".fnm")) || directory.ends_with(".nodenv/shims"))
            .collect::<Vec<_>>();
        assert_eq!(managed, [&agent_directory], "only the binary's own version manager directory is added");

        let without = hydrated_path_from(Some(OsStr::new("/usr/bin:/bin")), None, &[], &user).unwrap();
        assert!(
            !env::split_paths(&without).any(|directory| directory.starts_with(home.path().join(".nvm"))),
            "without a binary no nvm directory is added"
        );
    }

    #[test]
    fn only_an_absolute_program_adds_its_directory() {
        assert_eq!(
            binary_directory(Path::new("/Users/test/.nvm/versions/node/v22.1.0/bin/codex")),
            Some(Path::new("/Users/test/.nvm/versions/node/v22.1.0/bin"))
        );
        assert_eq!(binary_directory(Path::new("codex")), None);
        assert_eq!(binary_directory(Path::new("relative/bin/codex")), None);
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
