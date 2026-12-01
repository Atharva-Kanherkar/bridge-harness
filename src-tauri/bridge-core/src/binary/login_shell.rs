//! Read the `PATH` a person's own terminal would have.
//!
//! A Finder launch hands Bridge a minimal `PATH`. Node version managers (nvm in
//! particular) only put their directories on `PATH` from an rc file, so the
//! person's shell is run as an interactive login shell and asked to print its
//! `PATH` between two markers.
//!
//! The run is defensive: it only happens when the process `PATH` holds nothing
//! but system directories, standard input is closed, the shell gets its own
//! session (no controlling terminal), only zsh, bash and fish listed in
//! `/etc/shells` are run, the command is a constant that calls the shell's
//! builtins, everything outside the markers is ignored, output is capped, and
//! the whole process group is ended when the run finishes or times out.

use std::{
    collections::HashSet,
    env,
    ffi::{CStr, OsStr},
    io::Read,
    os::unix::{ffi::OsStrExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    time::{Duration, Instant},
};

use super::LoginShellOutcome;

/// How long the login shell may take to print its `PATH` before it is ended.
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(3);
/// The most login-shell output read; a `PATH` is far smaller than this.
const OUTPUT_CAP: usize = 1024 * 1024;
/// How long background jobs an rc file started get to finish after SIGHUP.
const HANGUP_GRACE: Duration = Duration::from_millis(200);
/// How long a shell that printed its `PATH` gets to finish exiting by itself.
const EXIT_GRACE: Duration = Duration::from_millis(500);
const PATH_START: &[u8] = b"__BRIDGE_LOGIN_PATH_START__";
const PATH_END: &[u8] = b"__BRIDGE_LOGIN_PATH_END__";
// Each marker is printed as two halves, so the whole marker never appears in
// the command text: a shell that echoes its commands (`set -x`, `setopt
// verbose`) cannot print a false marker. `builtin` keeps an alias or function
// named `printf` or `string` from hiding the markers.
const POSIX_PRINT_PATH: &str =
    "builtin printf '\\n%s%s\\n%s\\n%s%s\\n' __BRIDGE_LOGIN_PATH _START__ \"$PATH\" __BRIDGE_LOGIN_PATH _END__";
// fish keeps PATH as a list, so it joins the entries itself.
const FISH_PRINT_PATH: &str = "builtin printf '\\n%s%s\\n' __BRIDGE_LOGIN_PATH _START__; builtin string join -- : $PATH; builtin printf '%s%s\\n' __BRIDGE_LOGIN_PATH _END__";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShellKind {
    Posix,
    Fish,
}

/// One run of a login shell, with everything it depends on passed in.
#[derive(Debug)]
pub(super) struct LoginShellRun<'a> {
    pub(super) shell: Option<PathBuf>,
    /// The contents of `/etc/shells`.
    pub(super) allowed_shells: Option<&'a str>,
    /// Replaces `HOME` for the run when given.
    pub(super) home: Option<&'a Path>,
    pub(super) timeout: Duration,
    /// Start the shell with an empty environment plus `HOME` and a system
    /// `PATH`, so a test cannot pick up a developer's `ZDOTDIR`, `BASH_ENV` or
    /// version-manager settings. Production inherits the environment.
    pub(super) clean_environment: bool,
}

/// Read this process's login-shell `PATH`, if its own `PATH` says it needs one.
/// Reads the real values and hands them to [`plan_probe`].
#[cfg_attr(test, allow(dead_code))]
pub(super) fn probe_for_this_process(home: Option<&Path>) -> LoginShellOutcome {
    let allowed_shells = std::fs::read_to_string("/etc/shells").ok();
    match plan_probe(
        env::var_os("PATH").as_deref(),
        env::var_os("SHELL").as_deref(),
        account_shell,
        allowed_shells.as_deref(),
        home,
    ) {
        Ok(run) => login_shell_path(&run),
        Err(skipped) => skipped,
    }
}

/// The run [`probe_for_this_process`] would make for these values, or why it
/// makes none. The account's shell is only looked up when the `PATH` calls for
/// a probe and `SHELL` is unset or empty.
fn plan_probe<'a>(
    path: Option<&OsStr>,
    shell_variable: Option<&OsStr>,
    account_shell: impl FnOnce() -> Option<PathBuf>,
    allowed_shells: Option<&'a str>,
    home: Option<&'a Path>,
) -> Result<LoginShellRun<'a>, LoginShellOutcome> {
    if !path_is_system_only(path) {
        return Err(LoginShellOutcome::Skipped(None));
    }
    let Some(shell) = choose_shell(shell_variable, account_shell).filter(|shell| !shell.as_os_str().is_empty()) else {
        return Err(LoginShellOutcome::Skipped(Some("no login shell is known".into())));
    };
    if let Err(reason) = shell_kind(&shell, allowed_shells) {
        return Err(LoginShellOutcome::Skipped(Some(reason)));
    }
    Ok(LoginShellRun {
        shell: Some(shell),
        allowed_shells,
        home,
        timeout: LOGIN_SHELL_TIMEOUT,
        clean_environment: false,
    })
}

/// Whether `path` holds nothing but system directories, as the `PATH` launchd
/// gives a Finder launch does. Any other entry (a home directory, Homebrew, a
/// cargo or node directory) means a shell built this `PATH` already. A `PATH`
/// with no non-empty entry (unset, `""`, `"::"`) counts as system-only: nothing
/// of the person's is in it. Entries are compared as written, not normalised.
fn path_is_system_only(path: Option<&OsStr>) -> bool {
    let Some(path) = path else {
        return true;
    };
    env::split_paths(path)
        .filter(|directory| !directory.as_os_str().is_empty())
        .all(|directory| is_system_directory(&directory))
}

fn is_system_directory(directory: &Path) -> bool {
    let bytes = directory.as_os_str().as_bytes();
    bytes == b"/bin"
        || bytes == b"/sbin"
        || [&b"/usr/"[..], b"/System/", b"/Library/", b"/var/run/"]
            .iter()
            .any(|prefix| bytes.starts_with(prefix))
}

/// `$SHELL` when it is set and not empty, otherwise the account's shell from
/// the user database. The allow-list applies to either.
fn choose_shell(shell_variable: Option<&OsStr>, account_shell: impl FnOnce() -> Option<PathBuf>) -> Option<PathBuf> {
    match shell_variable {
        Some(shell) if !shell.is_empty() => Some(PathBuf::from(shell)),
        _ => account_shell(),
    }
}

/// The login shell recorded for this process's user. Reads only the user
/// database.
fn account_shell() -> Option<PathBuf> {
    // SAFETY: getuid takes no arguments, cannot fail and touches no memory of ours.
    let uid = unsafe { libc::getuid() };
    let mut size = 4096usize;
    while size <= 1024 * 1024 {
        let mut buffer = vec![0 as libc::c_char; size];
        // SAFETY: `passwd` is plain old data (integers and raw pointers), so the
        // all-zero bit pattern is a valid value.
        let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
        let mut found: *mut libc::passwd = std::ptr::null_mut();
        // SAFETY: `entry` and `found` are valid for writes; the buffer pointer and
        // length describe the same live allocation, and `buffer` outlives every
        // use of `entry`, whose strings point into it.
        let status = unsafe { libc::getpwuid_r(uid, &mut entry, buffer.as_mut_ptr(), buffer.len(), &mut found) };
        if status == libc::ERANGE {
            size *= 2;
            continue;
        }
        if status != 0 || found.is_null() || entry.pw_shell.is_null() {
            return None;
        }
        // SAFETY: on success `pw_shell` is a NUL-terminated string inside
        // `buffer`, which is still alive here and not written again.
        let shell = unsafe { CStr::from_ptr(entry.pw_shell) };
        return (!shell.to_bytes().is_empty()).then(|| PathBuf::from(OsStr::from_bytes(shell.to_bytes())));
    }
    None
}

/// Which supported shell `shell` is: zsh, bash or fish, and listed in
/// `allowed_shells` (the contents of `/etc/shells`).
fn shell_kind(shell: &Path, allowed_shells: Option<&str>) -> Result<ShellKind, String> {
    let kind = match shell.file_name().and_then(OsStr::to_str) {
        Some("zsh" | "bash") => ShellKind::Posix,
        Some("fish") => ShellKind::Fish,
        _ => return Err(format!("{} is not zsh, bash or fish", shell.display())),
    };
    let listed = allowed_shells.is_some_and(|contents| {
        contents
            .lines()
            .map(str::trim)
            .filter(|line| !line.starts_with('#'))
            .any(|line| Path::new(line) == shell)
    });
    if !listed {
        return Err(format!("{} is not listed in /etc/shells", shell.display()));
    }
    Ok(kind)
}

/// Run the shell as an interactive login shell and return the directories of
/// the `PATH` it ends up with.
///
/// A missing, unknown or unlisted shell is skipped without running anything.
pub(super) fn login_shell_path(run: &LoginShellRun<'_>) -> LoginShellOutcome {
    let Some(shell) = run.shell.as_deref().filter(|shell| !shell.as_os_str().is_empty()) else {
        return LoginShellOutcome::Skipped(Some("no login shell is known".into()));
    };
    let script = match shell_kind(shell, run.allowed_shells) {
        Ok(ShellKind::Posix) => POSIX_PRINT_PATH,
        Ok(ShellKind::Fish) => FISH_PRINT_PATH,
        Err(reason) => return LoginShellOutcome::Skipped(Some(reason)),
    };
    let mut command = Command::new(shell);
    command
        .arg("-ilc")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if run.clean_environment {
        command.env_clear().env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    }
    if let Some(home) = run.home {
        command.env("HOME", home).current_dir(home);
    }
    // A new session: no controlling terminal for an rc file to wait on, and one
    // process group to end, including anything the rc file started.
    // SAFETY: the closure runs in the child between fork and exec, where only
    // async-signal-safe calls are allowed; it calls setsid, which is one, and
    // reads errno. It allocates nothing and takes no locks.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = match spawn_retrying_busy_text(&mut command) {
        Ok(child) => child,
        Err(error) => return LoginShellOutcome::Failed(format!("{} could not start: {error}", shell.display())),
    };
    let Some(mut stdout) = child.stdout.take() else {
        end_process_group(&mut child);
        return LoginShellOutcome::Failed(format!("{} gave no output pipe", shell.display()));
    };
    let (sender, receiver) = mpsc::channel::<Vec<u8>>();
    // This reader can outlive the probe if an rc file left a daemon (in another
    // session) holding stdout open; it then blocks until that daemon exits. That
    // is accepted: it holds one small buffer and nothing waits on it.
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(count) = stdout.read(&mut buffer) {
            if count == 0 || sender.send(buffer[..count].to_vec()).is_err() {
                break;
            }
        }
    });
    let deadline = Instant::now() + run.timeout;
    let mut scanner = MarkerScanner::default();
    let outcome = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match receiver.recv_timeout(remaining) {
            Ok(chunk) => match scanner.push(&chunk) {
                Scan::Found(value) => {
                    let directories = absolute_directories(OsStr::from_bytes(&value));
                    await_own_exit(&receiver, deadline);
                    break LoginShellOutcome::Found(directories);
                }
                Scan::Full => {
                    break LoginShellOutcome::Failed(format!(
                        "{} printed more than {OUTPUT_CAP} bytes without a PATH",
                        shell.display()
                    ))
                }
                Scan::Pending => {}
            },
            Err(RecvTimeoutError::Timeout) => {
                break LoginShellOutcome::Failed(format!("{} did not print PATH within {:?}", shell.display(), run.timeout));
            }
            Err(RecvTimeoutError::Disconnected) => {
                break LoginShellOutcome::Failed(format!("{} exited without printing PATH", shell.display()));
            }
        }
    };
    // Nothing queues in memory while the group is being ended, even from a
    // shell that ignores SIGHUP and keeps printing.
    drop(receiver);
    // Nothing the run started may outlive it, whether it finished or not.
    end_process_group(&mut child);
    outcome
}

/// After the end marker the shell still runs the rest of its normal exit
/// (logout files, exit traps, history save). Give it until its output closes,
/// which happens when it exits, bounded by [`EXIT_GRACE`] and by what is left
/// of the timeout, before the group is ended. The exit is observed through the
/// pipe, not by reaping: the shell must stay unreaped until the group has been
/// signalled, so its pid cannot be reused. A background job that still holds
/// the pipe simply runs into the bound.
fn await_own_exit(receiver: &mpsc::Receiver<Vec<u8>>, deadline: Instant) {
    let until = deadline.min(Instant::now() + EXIT_GRACE);
    loop {
        match receiver.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok(_) => {}
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => return,
        }
    }
}

/// Hang up the shell's whole process group, give it [`HANGUP_GRACE`] so a
/// background job an rc file started is not cut mid-write, then kill what is
/// left and reap the shell. Reaping last keeps the group id from being reused
/// before the kill lands.
fn end_process_group(child: &mut Child) {
    if let Ok(group) = libc::pid_t::try_from(child.id()) {
        // SAFETY: kill takes plain integers and touches no memory of ours. The
        // group id is the pid of the shell, which called setsid and is not yet
        // reaped, so the id cannot have been reused by another group.
        unsafe {
            libc::kill(-group, libc::SIGHUP);
        }
        std::thread::sleep(HANGUP_GRACE);
        // SAFETY: as above; the shell is still unreaped until `wait` below.
        unsafe {
            libc::kill(-group, libc::SIGKILL);
        }
    }
    child.kill().ok();
    child.wait().ok();
}

/// Spawn, trying once more after a short pause if the executable is busy
/// (`ETXTBSY`). That happens when the file was written moments ago and another
/// thread's fork still holds the write descriptor; a fake shell in a test is
/// the usual case, and an rc-managed shell being replaced is the rare one.
fn spawn_retrying_busy_text(command: &mut Command) -> std::io::Result<Child> {
    match command.spawn() {
        Err(error) if error.raw_os_error() == Some(libc::ETXTBSY) => {
            std::thread::sleep(Duration::from_millis(100));
            command.spawn()
        }
        result => result,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Scan {
    /// The bytes between the markers, without surrounding line breaks.
    Found(Vec<u8>),
    /// No complete marker pair yet.
    Pending,
    /// [`OUTPUT_CAP`] bytes arrived without a marker pair; nothing more is read.
    Full,
}

/// Finds the marker pair in output that arrives in pieces, looking only at the
/// new bytes plus enough earlier bytes to catch a marker split across pieces.
#[derive(Default)]
struct MarkerScanner {
    output: Vec<u8>,
    /// Where the `PATH` starts, once the start marker has been seen.
    value_start: Option<usize>,
}

impl MarkerScanner {
    fn push(&mut self, chunk: &[u8]) -> Scan {
        let previous = self.output.len();
        let room = OUTPUT_CAP.saturating_sub(previous);
        self.output.extend_from_slice(&chunk[..chunk.len().min(room)]);
        if self.value_start.is_none() {
            let from = previous.saturating_sub(PATH_START.len() - 1);
            self.value_start = find(&self.output[from..], PATH_START).map(|at| from + at + PATH_START.len());
        }
        if let Some(start) = self.value_start {
            let from = previous.saturating_sub(PATH_END.len() - 1).max(start);
            if let Some(at) = find(&self.output[from..], PATH_END) {
                return Scan::Found(trim_line_breaks(&self.output[start..from + at]).to_vec());
            }
        }
        if self.output.len() >= OUTPUT_CAP {
            Scan::Full
        } else {
            Scan::Pending
        }
    }
}

/// `bytes` without leading or trailing `\r` and `\n`.
fn trim_line_breaks(bytes: &[u8]) -> &[u8] {
    let is_break = |byte: &u8| *byte == b'\r' || *byte == b'\n';
    let start = bytes.iter().position(|byte| !is_break(byte)).unwrap_or(bytes.len());
    let end = bytes.iter().rposition(|byte| !is_break(byte)).map_or(start, |at| at + 1);
    &bytes[start..end]
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

/// The absolute directories of a colon-joined `PATH`, each once. Relative
/// entries such as `.` are dropped: they would resolve against whatever
/// directory a lookup happens to run in. Entries are kept as bytes, so a
/// directory whose name is not UTF-8 stays the same directory.
fn absolute_directories(value: &OsStr) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    env::split_paths(value)
        .filter(|directory| directory.is_absolute())
        .filter(|directory| seen.insert(directory.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt};

    /// A fake shell named `name` in `directory`, running `body` under `/bin/sh`.
    fn fake_shell(directory: &Path, name: &str, body: &str) -> PathBuf {
        let shell = directory.join(name);
        fs::write(&shell, format!("#!/bin/sh\n{body}\n")).unwrap();
        let mut permissions = fs::metadata(&shell).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&shell, permissions).unwrap();
        shell
    }

    fn listed(shell: &Path) -> String {
        format!("# List of acceptable shells\n/bin/sh\n{}\n", shell.display())
    }

    fn run<'a>(shell: &'a Path, allowed: &'a str, home: &'a Path, timeout: Duration) -> LoginShellRun<'a> {
        LoginShellRun {
            shell: Some(shell.to_path_buf()),
            allowed_shells: Some(allowed),
            home: Some(home),
            timeout,
            clean_environment: true,
        }
    }

    /// Wait up to ten seconds for the process whose pid `home/<name>` holds to
    /// be gone. An orphan is reaped by init, which can take a moment.
    fn assert_gone(home: &Path, name: &str) {
        let pid = fs::read_to_string(home.join(name))
            .unwrap_or_else(|error| panic!("{name} was not written: {error}"))
            .trim()
            .parse::<libc::pid_t>()
            .unwrap();
        let limit = Instant::now() + Duration::from_secs(10);
        // SAFETY: kill with signal 0 only checks that the pid exists; it takes
        // plain integers, sends nothing and touches no memory of ours.
        while unsafe { libc::kill(pid, 0) } == 0 {
            assert!(Instant::now() < limit, "{name} ({pid}) is still running");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Shell lines that record `$$` or `$!` in `$HOME/<name>` atomically.
    fn record_pid(variable: &str, name: &str) -> String {
        format!("echo {variable} > \"$HOME/{name}.tmp\" && mv \"$HOME/{name}.tmp\" \"$HOME/{name}\"")
    }

    /// A bash for fake shells to hand the command to: `builtin` is not in every
    /// `/bin/sh` (dash has none).
    fn bash() -> PathBuf {
        ["/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"]
            .into_iter()
            .map(PathBuf::from)
            .find(|path| path.is_file())
            .expect("bash is needed to run the POSIX command in a fake shell")
    }

    fn found(outcome: LoginShellOutcome) -> Vec<PathBuf> {
        match outcome {
            LoginShellOutcome::Found(directories) => directories,
            other => panic!("expected a PATH, got {other:?}"),
        }
    }

    fn failed(outcome: LoginShellOutcome) -> String {
        match outcome {
            LoginShellOutcome::Failed(reason) => reason,
            other => panic!("expected a failure, got {other:?}"),
        }
    }

    fn skipped(outcome: LoginShellOutcome) -> String {
        match outcome {
            LoginShellOutcome::Skipped(Some(reason)) => reason,
            other => panic!("expected a skip with a reason, got {other:?}"),
        }
    }

    #[test]
    fn only_a_system_only_path_asks_the_login_shell() {
        for (path, probes) in [
            (None, true),
            (Some(""), true),
            (Some("/usr/bin:/bin:/usr/sbin:/sbin"), true),
            (Some("/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/System/Cryptexes/App/usr/bin"), true),
            (Some("/Library/Apple/usr/bin:/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/bin:/usr/bin"), true),
            (Some("/usr/bin::/bin"), true),
            (Some("/opt/homebrew/bin:/usr/bin:/bin"), false),
            (Some("/Users/someone/.nvm/versions/node/v22.1.0/bin:/usr/bin:/bin"), false),
            (Some("/usr/bin:/bin:/home/someone/.cargo/bin"), false),
            (Some("/usr/bin:."), false),
            (Some("/binaries"), false),
            // No non-empty entry: nothing of the person's is in it.
            (Some("::"), true),
            // Entries are compared as written. A trailing slash under `/usr/`
            // still starts with `/usr/`; `/bin/` is not `/bin`; a doubled
            // leading slash matches no system prefix.
            (Some("/usr/bin/"), true),
            (Some("/bin/"), false),
            (Some("//usr/bin"), false),
        ] {
            assert_eq!(path_is_system_only(path.map(OsStr::new)), probes, "{path:?}");
        }
    }

    #[test]
    fn the_account_shell_stands_in_for_an_unset_or_empty_shell_variable() {
        let account = || Some(PathBuf::from("/bin/zsh"));
        assert_eq!(
            choose_shell(Some(OsStr::new("/opt/homebrew/bin/fish")), || panic!("the account is not read when SHELL is set")),
            Some(PathBuf::from("/opt/homebrew/bin/fish"))
        );
        assert_eq!(choose_shell(None, account), Some(PathBuf::from("/bin/zsh")));
        assert_eq!(choose_shell(Some(OsStr::new("")), account), Some(PathBuf::from("/bin/zsh")));
        assert_eq!(choose_shell(None, || None), None);
        // The account's shell still has to pass the allow-list.
        let directory = tempfile::tempdir().unwrap();
        let shell = choose_shell(None, || Some(PathBuf::from("/bin/dash"))).unwrap();
        let reason = skipped(login_shell_path(&run(&shell, "/bin/dash\n", directory.path(), Duration::from_secs(1))));
        assert!(reason.contains("is not zsh, bash or fish"), "{reason}");
    }

    #[test]
    fn only_the_text_between_the_markers_is_the_path() {
        let mut scanner = MarkerScanner::default();
        assert_eq!(scanner.push(b"Last login: today\nwelcome banner\n\n__BRIDGE_LOGIN_PA"), Scan::Pending);
        assert_eq!(scanner.push(b"TH_START__\n/a/bin:/b/bin\n__BRIDGE_LOGIN"), Scan::Pending, "a marker split across pieces");
        assert_eq!(scanner.push(b"_PATH_END__\nlogout noise\n"), Scan::Found(b"/a/bin:/b/bin".to_vec()));

        let mut no_start = MarkerScanner::default();
        assert_eq!(no_start.push(b"/a/bin\n__BRIDGE_LOGIN_PATH_END__\n"), Scan::Pending, "no start marker");
        let mut whole = MarkerScanner::default();
        assert_eq!(
            whole.push(b"noise __BRIDGE_LOGIN_PATH_START__\r\n/a/bin\r\n__BRIDGE_LOGIN_PATH_END__"),
            Scan::Found(b"/a/bin".to_vec())
        );
    }

    #[test]
    fn output_past_the_cap_stops_the_scan() {
        let mut scanner = MarkerScanner::default();
        let noise = vec![b'x'; OUTPUT_CAP / 2];
        assert_eq!(scanner.push(&noise), Scan::Pending);
        assert_eq!(scanner.push(&noise), Scan::Full);
        // Markers that arrive after the cap are never read.
        assert_eq!(scanner.push(b"__BRIDGE_LOGIN_PATH_START__\n/a\n__BRIDGE_LOGIN_PATH_END__"), Scan::Full);
        assert_eq!(scanner.output.len(), OUTPUT_CAP);
    }

    #[test]
    fn the_command_never_contains_a_whole_marker() {
        for script in [POSIX_PRINT_PATH, FISH_PRINT_PATH] {
            assert!(find(script.as_bytes(), PATH_START).is_none() && find(script.as_bytes(), PATH_END).is_none(), "{script}");
            assert!(script.starts_with("builtin printf"), "{script}");
        }
    }

    #[test]
    fn only_absolute_directories_are_kept_once() {
        assert_eq!(
            absolute_directories(OsStr::new("/a/bin::.:relative/bin:/b/bin:/a/bin")),
            [PathBuf::from("/a/bin"), PathBuf::from("/b/bin")]
        );
    }

    #[test]
    fn an_unset_unknown_or_unlisted_shell_is_skipped() {
        let all = "/bin/zsh\n/bin/bash\n/bin/dash\n/usr/local/bin/fish\n";
        let directory = tempfile::tempdir().unwrap();
        let timeout = Duration::from_secs(1);
        let unset = LoginShellRun { shell: None, allowed_shells: Some(all), home: None, timeout, clean_environment: true };
        assert!(skipped(login_shell_path(&unset)).contains("no login shell is known"));
        let empty = LoginShellRun { shell: Some(PathBuf::new()), ..unset };
        assert!(skipped(login_shell_path(&empty)).contains("no login shell is known"));
        let unknown = skipped(login_shell_path(&run(Path::new("/bin/dash"), all, directory.path(), timeout)));
        assert!(unknown.contains("is not zsh, bash or fish"), "{unknown}");

        // A shell that would leave a trace if it ran proves the skip runs nothing.
        let ran = directory.path().join("ran");
        let shell = fake_shell(directory.path(), "zsh", &format!("touch '{}'", ran.display()));
        for allowed in [None, Some(all), Some("# a comment naming nothing\n")] {
            let unlisted = LoginShellRun { shell: Some(shell.clone()), allowed_shells: allowed, home: None, timeout, clean_environment: true };
            let reason = skipped(login_shell_path(&unlisted));
            assert!(reason.contains("is not listed in /etc/shells"), "{reason}");
        }
        let commented = format!("# {}\n", shell.display());
        skipped(login_shell_path(&run(&shell, &commented, directory.path(), timeout)));
        assert!(!ran.exists(), "a skipped shell must not run");

        assert_eq!(shell_kind(Path::new("/opt/homebrew/bin/fish"), Some("/opt/homebrew/bin/fish")), Ok(ShellKind::Fish));
        assert_eq!(shell_kind(Path::new("/bin/bash"), Some(" /bin/bash \n")), Ok(ShellKind::Posix));
    }

    #[test]
    fn a_noisy_login_shell_yields_the_path_it_was_given() {
        let home = tempfile::tempdir().unwrap();
        // Behaves like `zsh -ilc <command>`: rc noise first (including half a
        // marker and a `printf` function that would swallow the markers), then
        // the requested command under the rc file's PATH, then logout noise.
        let shell = fake_shell(
            home.path(),
            "zsh",
            &format!(
                "[ \"$1\" = \"-ilc\" ] || exit 9\n\
                 echo 'rc noise __BRIDGE_LOGIN_PATH'\n\
                 echo 'Last login: today'\n\
                 PATH=\"$HOME/.nvm/versions/node/v22.1.0/bin:relative:/usr/bin:/bin:$HOME/.nvm/versions/node/v22.1.0/bin\"\n\
                 export PATH\n\
                 '{}' -c \"printf() {{ :; }}; $2\"\n\
                 echo 'logout noise /evil/bin'",
                bash().display()
            ),
        );
        let directories = found(login_shell_path(&run(&shell, &listed(&shell), home.path(), Duration::from_secs(20))));
        assert_eq!(
            directories,
            [home.path().join(".nvm/versions/node/v22.1.0/bin"), PathBuf::from("/usr/bin"), PathBuf::from("/bin")]
        );
    }

    #[test]
    fn a_shell_that_exits_without_markers_is_a_failure() {
        let directory = tempfile::tempdir().unwrap();
        let shell = fake_shell(directory.path(), "bash", "echo 'an rc file that exits early'\nexit 1");
        let reason = failed(login_shell_path(&run(&shell, &listed(&shell), directory.path(), Duration::from_secs(20))));
        assert!(reason.contains("exited without printing PATH"), "{reason}");
    }

    #[test]
    fn markers_after_more_noise_than_the_cap_are_a_bounded_failure() {
        let directory = tempfile::tempdir().unwrap();
        let shell = fake_shell(
            directory.path(),
            "zsh",
            &format!(
                "head -c {} /dev/zero | tr '\\0' x\n'{}' -c \"$2\"",
                OUTPUT_CAP + 4096,
                bash().display()
            ),
        );
        let started = Instant::now();
        let reason = failed(login_shell_path(&run(&shell, &listed(&shell), directory.path(), Duration::from_secs(20))));
        assert!(reason.contains("without a PATH"), "{reason}");
        assert!(started.elapsed() < Duration::from_secs(15), "the capped read did not stop early");
    }

    #[test]
    fn a_hanging_login_shell_is_ended_with_its_children_at_the_timeout() {
        let home = tempfile::tempdir().unwrap();
        // An rc file that starts a long job and waits on it, holding the
        // output pipe open the whole time.
        let shell = fake_shell(
            home.path(),
            "zsh",
            &format!(
                "{}\nsleep 300 &\n{}\nwait",
                record_pid("$$", "shell.pid"),
                record_pid("$!", "child.pid")
            ),
        );
        // A test-only timeout, longer than production's so a loaded machine
        // still writes both pid files before it.
        let timeout = Duration::from_secs(5);
        let started = Instant::now();
        let reason = failed(login_shell_path(&run(&shell, &listed(&shell), home.path(), timeout)));
        let elapsed = started.elapsed();
        assert!(reason.contains("did not print PATH"), "{reason}");
        assert!(elapsed >= timeout, "returned before the timeout: {elapsed:?}");
        assert!(elapsed < timeout + Duration::from_secs(10), "the timeout did not hold: {elapsed:?}");
        // The shell is reaped by the probe; the orphaned job is reaped by init.
        assert_gone(home.path(), "shell.pid");
        assert_gone(home.path(), "child.pid");
    }

    #[test]
    fn a_job_an_rc_file_left_behind_is_ended_after_a_successful_read() {
        let home = tempfile::tempdir().unwrap();
        let shell = fake_shell(
            home.path(),
            "zsh",
            &format!("sleep 300 &\n{}\n'{}' -c \"$2\"", record_pid("$!", "job.pid"), bash().display()),
        );
        let directories = found(login_shell_path(&run(&shell, &listed(&shell), home.path(), Duration::from_secs(20))));
        assert!(!directories.is_empty());
        assert_gone(home.path(), "job.pid");
    }

    #[test]
    fn the_shell_finishes_its_own_exit_after_printing_the_path() {
        let home = tempfile::tempdir().unwrap();
        // A logout step that takes about 100 ms to finish writing its file.
        let shell = fake_shell(
            home.path(),
            "zsh",
            &format!(
                "'{}' -c \"$2\"\nprintf started > \"$HOME/logout\"\nsleep 0.1\nprintf ' and finished' >> \"$HOME/logout\"",
                bash().display()
            ),
        );
        found(login_shell_path(&run(&shell, &listed(&shell), home.path(), Duration::from_secs(20))));
        assert_eq!(fs::read_to_string(home.path().join("logout")).unwrap(), "started and finished");
    }

    #[test]
    fn a_shell_that_never_exits_after_the_path_is_ended_within_the_bound() {
        let home = tempfile::tempdir().unwrap();
        let shell = fake_shell(
            home.path(),
            "zsh",
            &format!("{}\n'{}' -c \"$2\"\nwhile :; do sleep 1; done", record_pid("$$", "shell.pid"), bash().display()),
        );
        let started = Instant::now();
        let directories = found(login_shell_path(&run(&shell, &listed(&shell), home.path(), Duration::from_secs(20))));
        let elapsed = started.elapsed();
        assert!(!directories.is_empty());
        // The exit wait is bounded well below the 20-second timeout.
        assert!(elapsed < Duration::from_secs(8), "the read waited too long for the shell to exit: {elapsed:?}");
        assert_gone(home.path(), "shell.pid");
    }

    #[test]
    fn a_directory_whose_name_is_not_utf8_comes_back_intact() {
        let home = tempfile::tempdir().unwrap();
        let shell = fake_shell(
            home.path(),
            "zsh",
            &format!("PATH=\"$(printf '/opt/caf\\351/bin'):/usr/bin:/bin\"\nexport PATH\n'{}' -c \"$2\"", bash().display()),
        );
        let directories = found(login_shell_path(&run(&shell, &listed(&shell), home.path(), Duration::from_secs(20))));
        assert_eq!(
            directories,
            [PathBuf::from(OsStr::from_bytes(b"/opt/caf\xe9/bin")), PathBuf::from("/usr/bin"), PathBuf::from("/bin")]
        );
    }

    #[test]
    fn standard_input_is_closed() {
        let home = tempfile::tempdir().unwrap();
        // An rc file that reads standard input gets end of file at once instead
        // of waiting for a line that never comes.
        let shell = fake_shell(
            home.path(),
            "zsh",
            &format!("read line\nprintf '%s' \"$?\" > \"$HOME/read-status\"\n'{}' -c \"$2\"", bash().display()),
        );
        let started = Instant::now();
        found(login_shell_path(&run(&shell, &listed(&shell), home.path(), Duration::from_secs(20))));
        assert!(started.elapsed() < Duration::from_secs(10), "the shell waited on standard input");
        assert_ne!(fs::read_to_string(home.path().join("read-status")).unwrap(), "0", "read got a line");
    }

    #[test]
    fn the_shell_runs_from_the_home_directory() {
        let home = tempfile::tempdir().unwrap();
        let shell = fake_shell(
            home.path(),
            "zsh",
            &format!("pwd -P > \"$HOME/cwd\"\n'{}' -c \"$2\"", bash().display()),
        );
        found(login_shell_path(&run(&shell, &listed(&shell), home.path(), Duration::from_secs(20))));
        let recorded = fs::read_to_string(home.path().join("cwd")).unwrap();
        assert_eq!(Path::new(recorded.trim_end()), home.path().canonicalize().unwrap());
    }

    #[test]
    fn a_job_that_ignores_hangup_is_killed_at_the_timeout() {
        let home = tempfile::tempdir().unwrap();
        let shell = fake_shell(
            home.path(),
            "zsh",
            &format!("(trap '' HUP; exec sleep 300) &\n{}\nwait", record_pid("$!", "stubborn.pid")),
        );
        let reason = failed(login_shell_path(&run(&shell, &listed(&shell), home.path(), Duration::from_secs(5))));
        assert!(reason.contains("did not print PATH"), "{reason}");
        assert_gone(home.path(), "stubborn.pid");
    }

    #[test]
    fn the_account_shell_is_absolute_when_the_user_database_has_one() {
        if let Some(shell) = account_shell() {
            assert!(shell.is_absolute(), "{}", shell.display());
        }
    }

    #[test]
    fn the_plan_runs_a_listed_shell_only_for_a_system_only_path() {
        let directory = tempfile::tempdir().unwrap();
        let shell = fake_shell(directory.path(), "zsh", "exit 0");
        let allowed = listed(&shell);
        let system = Some(OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin"));
        let never = || -> Option<PathBuf> { panic!("the account shell must not be read") };

        let planned = plan_probe(system, Some(shell.as_os_str()), never, Some(&allowed), Some(directory.path()))
            .unwrap_or_else(|outcome| panic!("expected a run, got {outcome:?}"));
        assert_eq!(planned.shell.as_deref(), Some(shell.as_path()));
        assert_eq!(planned.timeout, LOGIN_SHELL_TIMEOUT);
        assert!(!planned.clean_environment);
        assert_eq!(planned.home, Some(directory.path()));

        let personal = Some(OsStr::new("/opt/homebrew/bin:/usr/bin:/bin"));
        assert!(matches!(
            plan_probe(personal, None, never, Some(&allowed), None),
            Err(LoginShellOutcome::Skipped(None))
        ));

        for unset in [None, Some(OsStr::new(""))] {
            let planned = plan_probe(system, unset, || Some(shell.clone()), Some(&allowed), None)
                .unwrap_or_else(|outcome| panic!("expected a run, got {outcome:?}"));
            assert_eq!(planned.shell.as_deref(), Some(shell.as_path()));
            assert!(matches!(
                plan_probe(system, unset, || None, Some(&allowed), None),
                Err(LoginShellOutcome::Skipped(Some(_)))
            ));
        }

        match plan_probe(system, Some(shell.as_os_str()), never, Some("/bin/zsh\n/bin/bash\n"), None) {
            Err(LoginShellOutcome::Skipped(Some(reason))) => {
                assert!(reason.contains("is not listed in /etc/shells"), "{reason}");
            }
            other => panic!("expected an unlisted skip, got {other:?}"),
        }
    }

    /// The real system shells, with an empty home and a cleared environment so
    /// no personal rc file runs.
    #[test]
    fn a_real_login_shell_reports_an_absolute_path() {
        let home = tempfile::tempdir().unwrap();
        for shell in ["/bin/zsh", "/bin/bash"].map(Path::new).into_iter().filter(|shell| shell.is_file()) {
            let directories = found(login_shell_path(&run(shell, &listed(shell), home.path(), Duration::from_secs(20))));
            assert!(!directories.is_empty(), "{} printed an empty PATH", shell.display());
            assert!(directories.iter().all(|directory| directory.is_absolute()), "{directories:?}");
        }
    }

    #[test]
    fn a_real_fish_prints_its_path_list_colon_joined() {
        let Some(fish) = ["/opt/homebrew/bin/fish", "/usr/local/bin/fish", "/usr/bin/fish", "/bin/fish"]
            .into_iter()
            .map(Path::new)
            .find(|path| path.is_file())
        else {
            eprintln!("skipped: no fish shell is installed in a standard location");
            return;
        };
        let home = tempfile::tempdir().unwrap();
        let directories = found(login_shell_path(&run(fish, &listed(fish), home.path(), Duration::from_secs(20))));
        assert!(directories.contains(&PathBuf::from("/usr/bin")), "{directories:?}");
    }
}
