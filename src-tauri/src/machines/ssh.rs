//! Running the system `ssh`, so a person's own config, keys and agent apply.
//!
//! The argument rules and the host key guidance are ported from T3 Code
//! (`packages/ssh/src/command.ts` and `tunnel.ts`, MIT; see
//! THIRD_PARTY_NOTICES.md).

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// The part of a failed command's stderr worth keeping.
const STDERR_TAIL: usize = 8 * 1024;

/// Where a machine is: what comes after `ssh`, and a port when it is not the
/// one the person's SSH config gives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    /// `host`, `user@host`, or a name from the person's SSH config.
    pub host: String,
    pub port: Option<u16>,
}

impl Target {
    /// Read what a person types or pastes: `me@host`, `me@host:2222`, or the
    /// command a provider shows, `ssh -p 2222 me@host`.
    pub fn parse(input: &str) -> Result<Target, String> {
        const HELP: &str = "Type an address like user@host, or a name from your SSH config.";
        let mut words = input.split_whitespace().peekable();
        if words.peek() == Some(&"ssh") {
            words.next();
        }
        let mut host = None;
        let mut port = None;
        while let Some(word) = words.next() {
            if let Some(attached) = word.strip_prefix("-p") {
                let value = if attached.is_empty() { words.next().unwrap_or_default() } else { attached };
                port = Some(parse_port(value)?);
            } else if word.starts_with('-') {
                return Err(format!("Bridge cannot use the SSH option {word}. Put it in your SSH config, then type that name here."));
            } else if host.replace(word).is_some() {
                return Err(HELP.into());
            }
        }
        let mut host = host.ok_or(HELP)?.to_owned();
        // One colon is a port; more than one is an IPv6 address.
        if host.matches(':').count() == 1 {
            let (name, value) = host.split_once(':').unwrap_or_default();
            port = Some(parse_port(value)?);
            host = name.to_owned();
        }
        let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '@' | ':' | '%' | '+');
        if host.is_empty() || host.starts_with('-') || host.starts_with('@') || host.ends_with('@') || !host.chars().all(allowed) {
            return Err(HELP.into());
        }
        Ok(Target { host, port })
    }

    /// What a person would type in a terminal to reach it.
    pub fn command(&self) -> String {
        match self.port {
            Some(port) => format!("ssh -p {port} {}", self.host),
            None => format!("ssh {}", self.host),
        }
    }
}

fn parse_port(value: &str) -> Result<u16, String> {
    value.parse::<u16>().ok().filter(|port| *port > 0).ok_or_else(|| format!("{value} is not a valid port."))
}

/// The `ssh` to run. `config` replaces the person's own SSH config (tests).
#[derive(Debug, Clone)]
pub struct Ssh {
    pub program: PathBuf,
    pub config: Option<PathBuf>,
}

impl Ssh {
    pub fn system() -> Ssh {
        Ssh { program: "ssh".into(), config: std::env::var_os("BRIDGE_SSH_CONFIG").map(PathBuf::from) }
    }

    fn command(&self, target: &Target, options: &[&str], forward: Option<&str>, remote: &str) -> Command {
        let mut command = Command::new(&self.program);
        if let Some(config) = &self.config {
            command.arg("-F").arg(config);
        }
        // Bridge always brings its own remote command, so a config entry's
        // RemoteCommand or RequestTTY must not take over the session. A lost
        // connection fails within a minute instead of hanging. ssh keeps the
        // first value it reads for an option, so a caller's own come first.
        for option in options.iter().chain(&[
            "BatchMode=yes",
            "ConnectTimeout=10",
            // A connection shared with a terminal ends with it, and ignores
            // the time limits here.
            "ControlMaster=no",
            "ControlPath=none",
            "RemoteCommand=none",
            "RequestTTY=no",
            "ServerAliveInterval=15",
            "ServerAliveCountMax=3",
        ])
        {
            command.args(["-o", option]);
        }
        if let Some(forward) = forward {
            command.args(["-L", forward]);
        }
        if let Some(port) = target.port {
            command.args(["-p", &port.to_string()]);
        }
        command.args(["--", &target.host, remote]);
        command
    }

    /// Run one remote command, feeding it `input` and passing each line it
    /// prints to `on_line`. Stops early when `stop` is set.
    pub fn run(
        &self,
        target: &Target,
        remote: &str,
        input: impl Read + Send + 'static,
        timeout: Duration,
        stop: &AtomicBool,
        mut on_line: impl FnMut(&str),
    ) -> Result<(), String> {
        let mut child = self
            .command(target, &["ClearAllForwardings=yes"], None, remote)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("Bridge could not run ssh: {error}"))?;
        let (Some(mut stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
            end(&mut child);
            return Err("Bridge could not talk to ssh.".into());
        };
        // The remote side may stop reading before the input ends; its exit
        // status and stderr then say why, so a failed write is not reported.
        std::thread::spawn(move || {
            let mut input = input;
            std::io::copy(&mut input, &mut stdin).and_then(|_| stdin.flush()).ok();
        });
        let errors = Tail::of(stderr);
        let (lines, received) = std::sync::mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut stdout = BufReader::new(stdout);
            let mut line = Vec::new();
            // Read as bytes: a login banner in another encoding must not hide
            // what comes after it.
            while matches!(stdout.read_until(b'\n', &mut line), Ok(1..)) {
                if lines.send(String::from_utf8_lossy(&line).trim_end_matches(['\r', '\n']).to_owned()).is_err() {
                    return;
                }
                line.clear();
            }
        });
        let deadline = Instant::now() + timeout;
        let status = loop {
            match received.recv_timeout(Duration::from_millis(100)) {
                Ok(line) => on_line(&line),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                // All output is in, so only the exit is left to wait for.
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    if let Some(status) = child.try_wait().map_err(|error| format!("Bridge lost track of ssh: {error}"))? {
                        break status;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            if stop.load(Ordering::SeqCst) {
                end(&mut child);
                return Err("Connecting was stopped.".into());
            }
            if Instant::now() >= deadline {
                end(&mut child);
                return Err(format!("{} did not answer in time.", target.host));
            }
        };
        let stderr = errors.take();
        if status.success() {
            Ok(())
        } else {
            Err(explain(target, &stderr, status.code()))
        }
    }

    /// Forward `local` to the socket at `remote` on the machine, for as long
    /// as the returned process lives.
    pub fn forward(&self, target: &Target, local: &Path, remote: &str) -> Result<Tunnel, String> {
        let forward = format!("{}:{remote}", local.display());
        let mut command = self.command(
            target,
            // A window waits on this one, so a line that froze is given up
            // after about 15 seconds. A forward in the person's own config
            // whose port is taken must not end it; a missing socket shows
            // when Bridge's own forward failed.
            &["ServerAliveInterval=5", "ExitOnForwardFailure=no", "StreamLocalBindUnlink=yes"],
            Some(&forward),
            // Reading stdin ties the tunnel to this process: when Bridge ends,
            // however it ends, the pipe closes and ssh exits with it.
            "exec cat >/dev/null",
        );
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("Bridge could not run ssh: {error}"))?;
        // Read all the time: a full pipe would stop ssh, and the tunnel with it.
        let errors = child.stderr.take().map(Tail::of);
        Ok(Tunnel { child, target: target.clone(), errors })
    }
}

/// A running port forward. Dropping it closes the connection.
pub struct Tunnel {
    child: Child,
    target: Target,
    errors: Option<Tail>,
}

impl Tunnel {
    /// Why the tunnel ended, or `None` while it is up.
    pub fn failure(&mut self) -> Option<String> {
        let status = self.child.try_wait().ok()??;
        let stderr = self.errors.take().map(Tail::take).unwrap_or_default();
        Some(explain(&self.target, &stderr, status.code()))
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        end(&mut self.child);
    }
}

fn end(child: &mut Child) {
    if let Err(error) = child.kill().and_then(|()| child.wait()) {
        eprintln!("bridge: an ssh process could not be stopped: {error}");
    }
}

/// The end of what a process writes, read in the background until it closes.
struct Tail(std::sync::mpsc::Receiver<String>);

impl Tail {
    fn of(mut stream: impl Read + Send + 'static) -> Tail {
        let (done, received) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut kept = Vec::new();
            let mut buffer = [0; 4096];
            while let Ok(count @ 1..) = stream.read(&mut buffer) {
                kept.extend_from_slice(&buffer[..count]);
                let extra = kept.len().saturating_sub(STDERR_TAIL);
                kept.drain(..extra);
            }
            done.send(String::from_utf8_lossy(&kept).into_owned()).ok();
        });
        Tail(received)
    }

    /// For a process that has ended. A program it started can still hold the
    /// pipe open, and is not waited for.
    fn take(self) -> String {
        self.0.recv_timeout(Duration::from_secs(1)).unwrap_or_default()
    }
}

/// What to tell a person about an `ssh` that failed.
fn explain(target: &Target, stderr: &str, code: Option<i32>) -> String {
    let command = target.command();
    if stderr.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") {
        return format!(
            "The host key of {} has changed since you trusted it. If you expected that, remove the old key with ssh-keygen -R, run `{command}` in a terminal, check the new fingerprint, then try again.",
            target.host
        );
    }
    if stderr.contains("Host key verification failed") {
        return format!("This computer has not trusted {} yet. Run `{command}` in a terminal, check the fingerprint and answer yes, then try again.", target.host);
    }
    if stderr.contains("Permission denied") {
        return format!("{} did not accept your SSH key. Run `ssh-copy-id{}` in a terminal to add it, then try again.", target.host, command.trim_start_matches("ssh"));
    }
    if stderr.contains("Could not resolve hostname") {
        return format!("This computer cannot find {}. Check the address.", target.host);
    }
    let last = stderr.lines().rev().map(str::trim).find(|line| !line.is_empty());
    match (last, code) {
        (Some(line), _) => format!("SSH to {} failed: {line}", target.host),
        (None, Some(code)) => format!("SSH to {} failed (exit {code}).", target.host),
        (None, None) => format!("SSH to {} was stopped.", target.host),
    }
}

/// One argument for the remote shell.
pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(host: &str, port: Option<u16>) -> Target {
        Target { host: host.into(), port }
    }

    #[test]
    fn addresses_are_read_the_way_people_paste_them() {
        for (input, expected) in [
            ("devbox", target("devbox", None)),
            (" me@10.0.0.4 ", target("me@10.0.0.4", None)),
            ("me@host.example:2222", target("me@host.example", Some(2222))),
            ("ssh -p 2222 me@host", target("me@host", Some(2222))),
            ("ssh me@host -p2200", target("me@host", Some(2200))),
            ("me@fe80::1", target("me@fe80::1", None)),
        ] {
            assert_eq!(Target::parse(input).unwrap(), expected, "{input}");
        }
    }

    #[test]
    fn an_address_cannot_smuggle_ssh_options_or_shell_text() {
        for input in ["", "ssh", "-oProxyCommand=touch", "ssh -i key me@host", "me@host rm", "me@host;id", "$(id)", "@host", "me@", "me@host:0", "me@host:x"] {
            assert!(Target::parse(input).is_err(), "{input}");
        }
    }

    #[test]
    fn every_command_is_unattended_and_ends_its_options_before_the_host() {
        let ssh = Ssh { program: "ssh".into(), config: None };
        let command = ssh.command(&target("me@host", Some(2222)), &["ClearAllForwardings=yes"], None, "true");
        let args: Vec<_> = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert!(args.windows(2).any(|pair| pair == ["-o", "BatchMode=yes"]));
        for option in ["RemoteCommand=none", "ControlMaster=no", "ControlPath=none"] {
            assert!(args.windows(2).any(|pair| pair == ["-o", option]), "{option}");
        }
        assert_eq!(args[args.len() - 5..], ["-p", "2222", "--", "me@host", "true"]);
    }

    #[test]
    fn failures_say_what_to_do_next() {
        let here = target("me@host", Some(2222));
        assert!(explain(&here, "Host key verification failed.", Some(255)).contains("`ssh -p 2222 me@host`"));
        assert!(explain(&here, "@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@\nHost key verification failed.", Some(255)).contains("has changed"));
        assert!(explain(&here, "me@host: Permission denied (publickey).", Some(255)).contains("`ssh-copy-id -p 2222 me@host`"));
        assert_eq!(explain(&here, "noise\nConnection refused\n\n", Some(255)), "SSH to me@host failed: Connection refused");
    }

    #[test]
    fn quoting_survives_the_remote_shell() {
        assert_eq!(quote("it's $HOME"), r"'it'\''s $HOME'");
    }

    /// An `ssh` that runs `script` here instead.
    fn fake(folder: &Path, script: &str) -> Ssh {
        use std::os::unix::fs::PermissionsExt;
        let program = folder.join("ssh");
        std::fs::write(&program, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        Ssh { program, config: None }
    }

    #[test]
    fn other_encodings_do_not_end_the_output() {
        let folder = tempfile::tempdir().unwrap();
        let ssh = fake(folder.path(), "printf 'gr\\374ezi\\r\\n@bridge ready v1\\n'");
        let mut lines = Vec::new();
        ssh.run(&target("host", None), "", std::io::empty(), Duration::from_secs(10), &AtomicBool::new(false), |line| lines.push(line.to_owned())).unwrap();
        assert_eq!(lines, ["gr\u{fffd}ezi", "@bridge ready v1"]);
    }

    #[test]
    fn a_command_that_hangs_after_its_output_can_be_stopped() {
        let folder = tempfile::tempdir().unwrap();
        let ssh = fake(folder.path(), "echo done; exec >&-; exec sleep 30");
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        std::thread::spawn({
            let stop = stop.clone();
            move || {
                std::thread::sleep(Duration::from_millis(500));
                stop.store(true, Ordering::SeqCst);
            }
        });
        let started = Instant::now();
        assert!(ssh.run(&target("host", None), "", std::io::empty(), Duration::from_secs(60), &stop, |_| {}).is_err());
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_noisy_tunnel_does_not_block() {
        let folder = tempfile::tempdir().unwrap();
        // Far more than a pipe holds, then a sign that it got past it.
        let ssh = fake(folder.path(), "head -c 1000000 /dev/zero | tr '\\0' x >&2; echo 'last words' >&2; exit 1");
        let mut tunnel = ssh.forward(&target("host", None), Path::new("/tmp/none"), "/none").unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        let reason = loop {
            if let Some(reason) = tunnel.failure() {
                break reason;
            }
            assert!(Instant::now() < deadline, "the tunnel is stuck on its own output");
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(reason.ends_with("last words"), "{}", &reason[reason.len() - 40..]);
    }
}
