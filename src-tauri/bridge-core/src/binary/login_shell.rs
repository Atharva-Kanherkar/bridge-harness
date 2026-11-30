//! Read the `PATH` a person's own terminal would have.
//!
//! A Finder launch hands Bridge a minimal `PATH`. Node version managers (nvm in
//! particular) only put their directories on `PATH` from an rc file, so the
//! person's shell is run once as an interactive login shell and asked to print
//! its `PATH` between two markers.
//!
//! The run is defensive: standard input is closed, the shell gets its own
//! session (no controlling terminal), only zsh, bash and fish listed in
//! `/etc/shells` are run, the command is a constant, everything outside the
//! markers is ignored, and the whole process group is killed when the run ends
//! or times out.

use std::{
    collections::HashSet,
    env,
    ffi::OsStr,
    io::Read,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    time::{Duration, Instant},
};

/// How long the login shell may take to print its `PATH` before it is killed.
#[cfg_attr(test, allow(dead_code))]
pub(super) const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(3);
/// The most login-shell output kept; a `PATH` is far smaller than this.
const OUTPUT_CAP: usize = 1024 * 1024;
const PATH_START: &str = "__BRIDGE_LOGIN_PATH_START__";
const PATH_END: &str = "__BRIDGE_LOGIN_PATH_END__";
// Each marker is printed as two halves, so the whole marker never appears in
// the command text: a shell that echoes its commands (`set -x`, `setopt
// verbose`) cannot print a false marker.
const POSIX_PRINT_PATH: &str =
    "printf '\\n%s%s\\n%s\\n%s%s\\n' __BRIDGE_LOGIN_PATH _START__ \"$PATH\" __BRIDGE_LOGIN_PATH _END__";
// fish keeps PATH as a list, so it joins the entries itself.
const FISH_PRINT_PATH: &str =
    "printf '\\n%s%s\\n' __BRIDGE_LOGIN_PATH _START__; string join -- : $PATH; printf '%s%s\\n' __BRIDGE_LOGIN_PATH _END__";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShellKind {
    Posix,
    Fish,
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

/// Run `shell` as an interactive login shell and return the directories of the
/// `PATH` it ends up with. `home` replaces `HOME` for the run when given.
///
/// An unset, unknown or unlisted shell is an error without running anything.
pub(super) fn login_shell_path(
    shell: Option<&Path>,
    allowed_shells: Option<&str>,
    home: Option<&Path>,
    timeout: Duration,
) -> Result<Vec<PathBuf>, String> {
    let shell = shell.filter(|shell| !shell.as_os_str().is_empty()).ok_or("SHELL is not set")?;
    let script = match shell_kind(shell, allowed_shells)? {
        ShellKind::Posix => POSIX_PRINT_PATH,
        ShellKind::Fish => FISH_PRINT_PATH,
    };
    let mut command = Command::new(shell);
    command
        .arg("-ilc")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(home) = home {
        command.env("HOME", home);
    }
    // A new session: no controlling terminal for an rc file to wait on, and one
    // process group to kill, including anything the rc file started.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("{} could not start: {error}", shell.display()))?;
    let Some(mut stdout) = child.stdout.take() else {
        kill_process_group(&mut child);
        return Err(format!("{} gave no output pipe", shell.display()));
    };
    let (sender, receiver) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(count) = stdout.read(&mut buffer) {
            if count == 0 || sender.send(buffer[..count].to_vec()).is_err() {
                break;
            }
        }
    });
    let deadline = Instant::now() + timeout;
    let mut output = Vec::new();
    let value = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match receiver.recv_timeout(remaining) {
            Ok(chunk) => {
                let room = OUTPUT_CAP.saturating_sub(output.len());
                output.extend_from_slice(&chunk[..chunk.len().min(room)]);
                if let Some(value) = between_markers(&String::from_utf8_lossy(&output)) {
                    break Ok(value);
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                break Err(format!("{} did not print PATH within {:?}", shell.display(), timeout));
            }
            Err(RecvTimeoutError::Disconnected) => {
                break Err(format!("{} exited without printing PATH", shell.display()));
            }
        }
    };
    // Nothing the run started may outlive it, whether it finished or not.
    kill_process_group(&mut child);
    value.map(|value| absolute_directories(&value))
}

/// Kill the shell's whole process group, then reap the shell. Reaping last
/// keeps the group id from being reused before the kill lands.
fn kill_process_group(child: &mut Child) {
    if let Ok(group) = libc::pid_t::try_from(child.id()) {
        unsafe {
            libc::kill(-group, libc::SIGKILL);
        }
    }
    child.kill().ok();
    child.wait().ok();
}

/// The text between the markers, or `None` until both have been printed.
/// Everything an rc file prints before or after them is ignored.
fn between_markers(output: &str) -> Option<String> {
    let start = output.find(PATH_START)? + PATH_START.len();
    let length = output[start..].find(PATH_END)?;
    Some(output[start..start + length].trim_matches(['\r', '\n']).to_owned())
}

/// The absolute directories of a colon-joined `PATH`, each once. Relative
/// entries such as `.` are dropped: they would resolve against whatever
/// directory a lookup happens to run in.
fn absolute_directories(value: &str) -> Vec<PathBuf> {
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

    fn process_is_gone(pid: libc::pid_t) -> bool {
        // The shell is reaped by the probe; an orphaned grandchild is reaped by
        // init, which can take a moment.
        for _ in 0..100 {
            if unsafe { libc::kill(pid, 0) } != 0 {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn only_the_text_between_the_markers_is_the_path() {
        let output = format!(
            "Last login: today\nwelcome banner\n\n{PATH_START}\n/a/bin:/b/bin\n{PATH_END}\nlogout noise\n"
        );
        assert_eq!(between_markers(&output).as_deref(), Some("/a/bin:/b/bin"));
        assert_eq!(between_markers(&format!("noise {PATH_START}\n/a/bin")), None, "no end marker yet");
        assert_eq!(between_markers(&format!("/a/bin\n{PATH_END}\n")), None, "no start marker");
        assert_eq!(between_markers("plain rc noise"), None);
    }

    #[test]
    fn the_command_never_contains_a_whole_marker() {
        for script in [POSIX_PRINT_PATH, FISH_PRINT_PATH] {
            assert!(!script.contains(PATH_START) && !script.contains(PATH_END), "{script}");
        }
    }

    #[test]
    fn only_absolute_directories_are_kept_once() {
        assert_eq!(
            absolute_directories("/a/bin::.:relative/bin:/b/bin:/a/bin"),
            [PathBuf::from("/a/bin"), PathBuf::from("/b/bin")]
        );
    }

    #[test]
    fn an_unset_unknown_or_unlisted_shell_is_skipped() {
        let all = "/bin/zsh\n/bin/bash\n/bin/dash\n/usr/local/bin/fish\n";
        let timeout = Duration::from_secs(1);
        let unset = login_shell_path(None, Some(all), None, timeout).unwrap_err();
        assert!(unset.contains("SHELL is not set"), "{unset}");
        let empty = login_shell_path(Some(Path::new("")), Some(all), None, timeout).unwrap_err();
        assert!(empty.contains("SHELL is not set"), "{empty}");
        let unknown = login_shell_path(Some(Path::new("/bin/dash")), Some(all), None, timeout).unwrap_err();
        assert!(unknown.contains("is not zsh, bash or fish"), "{unknown}");

        // A shell that would print a PATH if it ran proves the skip runs nothing.
        let directory = tempfile::tempdir().unwrap();
        let ran = directory.path().join("ran");
        let shell = fake_shell(directory.path(), "zsh", &format!("touch '{}'", ran.display()));
        for allowed in [None, Some(all), Some("# a comment naming nothing\n")] {
            let unlisted = login_shell_path(Some(&shell), allowed, None, timeout).unwrap_err();
            assert!(unlisted.contains("is not listed in /etc/shells"), "{unlisted}");
        }
        let commented = format!("# {}\n", shell.display());
        assert!(login_shell_path(Some(&shell), Some(&commented), None, timeout).is_err());
        assert!(!ran.exists(), "a skipped shell must not run");

        assert_eq!(shell_kind(Path::new("/opt/homebrew/bin/fish"), Some("/opt/homebrew/bin/fish")), Ok(ShellKind::Fish));
        assert_eq!(shell_kind(Path::new("/bin/bash"), Some(" /bin/bash \n")), Ok(ShellKind::Posix));
    }

    #[test]
    fn a_noisy_login_shell_yields_the_path_it_was_given() {
        let home = tempfile::tempdir().unwrap();
        // Behaves like `zsh -ilc <command>`: rc noise first (including half a
        // marker), then the requested command under the rc file's PATH, then
        // logout noise.
        let shell = fake_shell(
            home.path(),
            "zsh",
            "[ \"$1\" = \"-ilc\" ] || exit 9\n\
             echo 'rc noise __BRIDGE_LOGIN_PATH'\n\
             printf 'Last login: today\\n' >&1\n\
             PATH=\"$HOME/.nvm/versions/node/v22.1.0/bin:relative:/usr/bin:/bin:$HOME/.nvm/versions/node/v22.1.0/bin\"\n\
             export PATH\n\
             /bin/sh -c \"$2\"\n\
             echo 'logout noise /evil/bin'",
        );
        let directories = login_shell_path(Some(&shell), Some(&listed(&shell)), Some(home.path()), Duration::from_secs(20)).unwrap();
        assert_eq!(
            directories,
            [home.path().join(".nvm/versions/node/v22.1.0/bin"), PathBuf::from("/usr/bin"), PathBuf::from("/bin")]
        );
    }

    #[test]
    fn a_shell_that_exits_without_markers_is_an_error() {
        let directory = tempfile::tempdir().unwrap();
        let shell = fake_shell(directory.path(), "bash", "echo 'an rc file that exits early'\nexit 1");
        let error = login_shell_path(Some(&shell), Some(&listed(&shell)), Some(directory.path()), Duration::from_secs(20)).unwrap_err();
        assert!(error.contains("exited without printing PATH"), "{error}");
    }

    #[test]
    fn a_hanging_login_shell_is_killed_with_its_children_at_the_timeout() {
        let home = tempfile::tempdir().unwrap();
        let shell_pid = home.path().join("shell.pid");
        let child_pid = home.path().join("child.pid");
        // An rc file that starts a long job and waits on it, holding the
        // output pipe open the whole time.
        let shell = fake_shell(
            home.path(),
            "zsh",
            "echo $$ > \"$HOME/shell.pid\"\nsleep 30 &\necho $! > \"$HOME/child.pid\"\nwait",
        );
        let timeout = Duration::from_millis(1500);
        let started = Instant::now();
        let error = login_shell_path(Some(&shell), Some(&listed(&shell)), Some(home.path()), timeout).unwrap_err();
        let elapsed = started.elapsed();
        assert!(error.contains("did not print PATH"), "{error}");
        assert!(elapsed >= timeout, "returned before the timeout: {elapsed:?}");
        assert!(elapsed < timeout + Duration::from_secs(5), "the timeout did not hold: {elapsed:?}");

        for pid_file in [&shell_pid, &child_pid] {
            let pid = fs::read_to_string(pid_file)
                .unwrap_or_else(|error| panic!("{} was not written: {error}", pid_file.display()))
                .trim()
                .parse::<libc::pid_t>()
                .unwrap();
            assert!(process_is_gone(pid), "{} ({pid}) is still running", pid_file.display());
        }
    }

    /// The real system shells, with an empty home so no personal rc file runs.
    #[test]
    fn a_real_login_shell_reports_an_absolute_path() {
        let home = tempfile::tempdir().unwrap();
        for shell in ["/bin/zsh", "/bin/bash"].map(Path::new).into_iter().filter(|shell| shell.is_file()) {
            let directories = login_shell_path(Some(shell), Some(&listed(shell)), Some(home.path()), Duration::from_secs(20))
                .unwrap_or_else(|error| panic!("{}: {error}", shell.display()));
            assert!(!directories.is_empty(), "{} printed an empty PATH", shell.display());
            assert!(directories.iter().all(|directory| directory.is_absolute()), "{directories:?}");
        }
    }
}
