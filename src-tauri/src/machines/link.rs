//! The connection to one machine: set its server up, forward the server's
//! private socket here, and connect to it like the local one.

use std::fs::File;
use std::io::Cursor;
use std::os::unix::fs::DirBuilderExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bridge_client::{ClientError, DaemonClient, Endpoint};
use bridge_protocol::{ErrorCode, ProtocolVersion, RpcError, PROTOCOL_VERSION};

use super::ssh::{quote, Ssh, Target, Tunnel};
use crate::daemon_host::{Connector, LaunchError, CONNECTIONS};

const SETUP: &str = include_str!("setup.sh");
/// Longer than the script's own waits: a first download on a slow line.
const SETUP_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const TUNNEL_TIMEOUT: Duration = Duration::from_secs(30);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);

/// The server build this app installs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Build {
    pub version: String,
    pub source: Source,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    /// The machine downloads it from this release.
    Release(String),
    /// Bridge uploads it from this folder (development).
    Folder(PathBuf),
}

/// Why connecting failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkError {
    pub message: String,
    /// The machine runs a server this app cannot talk to; updating it helps.
    pub needs_update: bool,
}

impl From<String> for LinkError {
    fn from(message: String) -> Self {
        LinkError { message, needs_update: false }
    }
}

/// What the setup script answered.
#[derive(Debug, Default, PartialEq, Eq)]
struct Answer {
    socket: Option<String>,
    token: Option<String>,
    upload: Option<String>,
    error: Option<String>,
}

impl Answer {
    /// Take one line of the script's output. Answers the progress to show.
    fn take<'a>(&mut self, line: &'a str) -> Option<&'a str> {
        let (kind, rest) = line.strip_prefix("@bridge ")?.split_once(' ')?;
        let field = match kind {
            "progress" => return Some(rest),
            "socket" => &mut self.socket,
            "token" => &mut self.token,
            "upload" => &mut self.upload,
            "error" => &mut self.error,
            _ => return None,
        };
        *field = Some(rest.to_owned());
        None
    }
}

/// Keeps one machine connected.
pub struct Link {
    ssh: Ssh,
    target: Target,
    build: Build,
    /// Holds the forwarded socket. Short, because a socket path has a limit
    /// of about 100 characters, and private to this person.
    folder: PathBuf,
    tunnel: Option<Tunnel>,
    progress: Box<dyn Fn(&str) + Send>,
}

impl Link {
    pub fn new(ssh: Ssh, target: Target, build: Build, progress: Box<dyn Fn(&str) + Send>) -> Result<Link, String> {
        let folder = std::env::temp_dir().join(format!("bridge-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&folder)
            .map_err(|error| format!("Bridge could not prepare the connection: {error}"))?;
        Ok(Link { ssh, target, build, folder, tunnel: None, progress })
    }

    /// Connect, setting the machine up first when it needs it. `restart`
    /// replaces a running server with this app's version.
    pub fn open(&mut self, restart: bool, stop: &AtomicBool) -> Result<Vec<Arc<DaemonClient>>, LinkError> {
        self.tunnel = None;
        (self.progress)(&format!("Connecting to {}", self.target.host));
        let answer = self.set_up(restart, stop)?;
        let (Some(remote), Some(token)) = (answer.socket, answer.token) else {
            return Err("The machine did not say how to reach its Bridge server.".to_owned().into());
        };
        let local = self.folder.join("s");
        // Removed first, so that its appearance means the new forward is up.
        std::fs::remove_file(&local).ok();
        let mut tunnel = self.ssh.forward(&self.target, &local, &remote)?;
        let deadline = Instant::now() + TUNNEL_TIMEOUT;
        while !local.exists() {
            if let Some(reason) = tunnel.failure() {
                return Err(reason.into());
            }
            if stop.load(Ordering::SeqCst) {
                return Err("Connecting was stopped.".to_owned().into());
            }
            if Instant::now() >= deadline {
                return Err(format!("{} did not open the connection in time.", self.target.host).into());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let clients = self.connect_pool(Endpoint { socket_path: local, auth_token: token }, &mut tunnel, stop)?;
        self.tunnel = Some(tunnel);
        Ok(clients)
    }

    /// The connections, made on a thread of their own: a silent line leaves
    /// them waiting, and only the end of the tunnel cuts that short.
    fn connect_pool(&self, endpoint: Endpoint, tunnel: &mut Tunnel, stop: &AtomicBool) -> Result<Vec<Arc<DaemonClient>>, LinkError> {
        let (done, connected) = std::sync::mpsc::channel();
        std::thread::spawn(move || done.send(connect_pool(&endpoint)).ok());
        loop {
            match connected.recv_timeout(Duration::from_millis(20)) {
                Ok(Ok(clients)) => return Ok(clients),
                Ok(Err(error)) => return Err(self.explain(error, tunnel)),
                Err(RecvTimeoutError::Disconnected) => return Err("Bridge could not open its connections.".to_owned().into()),
                Err(RecvTimeoutError::Timeout) => {}
            }
            if stop.load(Ordering::SeqCst) {
                return Err("Connecting was stopped.".to_owned().into());
            }
            if let Some(reason) = tunnel.failure() {
                return Err(reason.into());
            }
        }
    }

    fn explain(&self, error: ClientError, tunnel: &mut Tunnel) -> LinkError {
        match error {
            ClientError::Handshake(refusal) => refused(&self.target.host, &refusal),
            other => tunnel.failure().unwrap_or_else(|| format!("The Bridge server on {} did not answer: {other}", self.target.host)).into(),
        }
    }

    fn set_up(&self, restart: bool, stop: &AtomicBool) -> Result<Answer, LinkError> {
        let answer = self.ask(restart, stop)?;
        let Some(arch) = answer.upload.as_deref() else { return Ok(answer) };
        self.upload(arch, stop)?;
        let answer = self.ask(restart, stop)?;
        if answer.upload.is_some() {
            return Err(format!("{} did not keep the uploaded Bridge server.", self.target.host).into());
        }
        Ok(answer)
    }

    fn ask(&self, restart: bool, stop: &AtomicBool) -> Result<Answer, LinkError> {
        let source = match &self.build.source {
            Source::Release(url) => url.as_str(),
            Source::Folder(_) => "upload",
        };
        let action = if restart { "restart" } else { "setup" };
        let command = format!("sh -s -- {action} {} {}", quote(&self.build.version), quote(source));
        let mut answer = Answer::default();
        self.ssh.run(&self.target, &command, Cursor::new(SETUP), SETUP_TIMEOUT, stop, |line| {
            if let Some(progress) = answer.take(line) {
                (self.progress)(progress);
            }
        })?;
        match answer.error.take() {
            Some(message) => Err(message.into()),
            None => Ok(answer),
        }
    }

    fn upload(&self, arch: &str, stop: &AtomicBool) -> Result<(), LinkError> {
        let Source::Folder(folder) = &self.build.source else {
            return Err("The machine asked for an upload Bridge does not have.".to_owned().into());
        };
        let name = match arch {
            "x64" | "arm64" => format!("bridge-server-linux-{arch}.tar.gz"),
            _ => return Err(format!("Bridge has no server build for {arch}.").into()),
        };
        let archive = File::open(folder.join(&name)).map_err(|error| format!("Bridge could not read {name}: {error}"))?;
        (self.progress)("Uploading the Bridge server");
        // The version was checked by the script that asked for this upload.
        let target = format!("\"$HOME/.bridge-server/incoming/\"{}", quote(&format!("{}.tar.gz", self.build.version)));
        let command = format!("umask 077 && cat > {target}.part && mv {target}.part {target}");
        self.ssh.run(&self.target, &format!("sh -c {}", quote(&command)), archive, UPLOAD_TIMEOUT, stop, |_| {})?;
        Ok(())
    }
}

/// Only an older server is a reason to replace it, which ends its work.
fn refused(host: &str, refusal: &RpcError) -> LinkError {
    if ErrorCode::from_code(refusal.code) != Some(ErrorCode::IncompatibleProtocol) {
        return format!("The Bridge server on {host} did not take the connection: {}. Try again in a moment.", refusal.message.trim_end_matches('.')).into();
    }
    let server = refusal
        .data
        .as_ref()
        .and_then(|data| serde_json::from_value::<ProtocolVersion>(data.get("serverProtocolVersion")?.clone()).ok());
    match server {
        Some(server) if (server.major, server.minor) < (PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor) => {
            LinkError { message: format!("The Bridge server on {host} is older than this app."), needs_update: true }
        }
        _ => format!("The Bridge server on {host} is newer than this app. Update Bridge on this computer, then try again.").into(),
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.tunnel = None;
        std::fs::remove_dir_all(&self.folder).ok();
    }
}

impl Connector for Link {
    fn connect(&mut self, stop: &AtomicBool) -> Result<Vec<Arc<DaemonClient>>, LaunchError> {
        self.open(false, stop).map_err(|error| LaunchError::Other(error.message))
    }
}

/// Every connection of the pool at once: one after the other, a distant
/// machine would cost two round trips for each. The first is a requirement;
/// the rest only spread the load.
fn connect_pool(endpoint: &Endpoint) -> Result<Vec<Arc<DaemonClient>>, ClientError> {
    let first = DaemonClient::connect_with_timeout(endpoint, HANDSHAKE_TIMEOUT)?;
    let mut clients = vec![Arc::new(first)];
    std::thread::scope(|scope| {
        let others: Vec<_> = (1..CONNECTIONS)
            .map(|_| scope.spawn(|| DaemonClient::connect_with_timeout(endpoint, HANDSHAKE_TIMEOUT)))
            .collect();
        clients.extend(others.into_iter().filter_map(|other| other.join().ok()?.ok()).map(Arc::new));
    });
    Ok(clients)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn the_script_answers_line_by_line_and_other_output_is_ignored() {
        let mut answer = Answer::default();
        assert_eq!(answer.take("Welcome to Ubuntu"), None);
        assert_eq!(answer.take("@bridge progress Downloading the Bridge server"), Some("Downloading the Bridge server"));
        for line in ["@bridge socket /home/a b/s", "@bridge token abc", "@bridge ready v1 started"] {
            assert_eq!(answer.take(line), None);
        }
        assert_eq!(
            answer,
            Answer { socket: Some("/home/a b/s".into()), token: Some("abc".into()), ..Answer::default() }
        );
    }

    /// An `ssh` that runs the remote command here, with `home` as its home.
    fn local_ssh(folder: &std::path::Path, script: &str) -> Ssh {
        let program = folder.join("ssh");
        std::fs::write(&program, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        Ssh { program, config: None }
    }

    fn link(ssh: Ssh) -> Link {
        let build = Build { version: "v1".into(), source: Source::Release("http://127.0.0.1:9".into()) };
        Link::new(ssh, Target::parse("me@host").unwrap(), build, Box::new(|_| {})).unwrap()
    }

    #[test]
    fn a_refusal_from_the_machine_reaches_the_person() {
        let folder = tempfile::tempdir().unwrap();
        let mut link = link(local_ssh(folder.path(), "cat >/dev/null; echo '@bridge error This machine needs git.'"));
        assert_eq!(link.open(false, &AtomicBool::new(false)).err(), Some("This machine needs git.".to_owned().into()));
    }

    #[test]
    fn a_rejected_key_is_explained() {
        let folder = tempfile::tempdir().unwrap();
        let mut link = link(local_ssh(folder.path(), "echo 'me@host: Permission denied (publickey).' >&2; exit 255"));
        let error = link.open(false, &AtomicBool::new(false)).err().unwrap();
        assert!(error.message.contains("ssh-copy-id me@host"), "{}", error.message);
        assert!(!error.needs_update);
    }

    #[test]
    fn stopping_ends_a_connection_attempt_at_once() {
        let folder = tempfile::tempdir().unwrap();
        let mut link = link(local_ssh(folder.path(), "exec sleep 30"));
        let started = Instant::now();
        assert!(link.open(false, &AtomicBool::new(true)).is_err());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn stopping_ends_a_silent_handshake() {
        // The script answers, then the "tunnel" is a socket that never replies.
        let folder = tempfile::tempdir().unwrap();
        let script = r#"for last; do :; done
case "$last" in *cat*) ;; *) cat >/dev/null; echo '@bridge socket /s'; echo '@bridge token t'; exit 0 ;; esac
while [ "$1" != -L ]; do shift; done
exec /usr/bin/perl -MIO::Socket::UNIX -e '$s = IO::Socket::UNIX->new(Local => $ARGV[0], Listen => 20); sleep 60' "${2%%:*}""#;
        let mut link = link(local_ssh(folder.path(), script));
        let stop = Arc::new(AtomicBool::new(false));
        std::thread::spawn({
            let stop = stop.clone();
            move || {
                std::thread::sleep(Duration::from_secs(1));
                stop.store(true, Ordering::SeqCst);
            }
        });
        let started = Instant::now();
        assert_eq!(link.open(false, &stop).err(), Some("Connecting was stopped.".to_owned().into()));
        assert!(started.elapsed() > Duration::from_millis(900), "it must have reached the handshake");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn only_an_older_server_is_offered_an_update() {
        let refusal = |code, server: Option<(u32, u32)>| {
            let data = server.map(|(major, minor)| serde_json::json!({ "serverProtocolVersion": { "major": major, "minor": minor } }));
            refused("box", &RpcError { code: ErrorCode::code(code), message: "no.".into(), data })
        };
        assert!(refusal(ErrorCode::IncompatibleProtocol, Some((PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor - 1))).needs_update);
        let newer = refusal(ErrorCode::IncompatibleProtocol, Some((PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor + 1)));
        assert!(!newer.needs_update && newer.message.contains("Update Bridge on this computer"), "{}", newer.message);
        assert!(!refusal(ErrorCode::IncompatibleProtocol, None).needs_update);
        for code in [ErrorCode::Overloaded, ErrorCode::ShuttingDown, ErrorCode::Unauthorized] {
            assert!(!refusal(code, None).needs_update);
        }
    }

    /// Set a real machine up over real SSH, lose it in three ways and get it
    /// back. `BRIDGE_MACHINE_LIVE` is its address; `BRIDGE_SSH_CONFIG` and
    /// `BRIDGE_SERVER_ARCHIVES` say how to reach it and what to install.
    #[test]
    #[ignore = "needs a machine reachable over SSH"]
    fn live_machine_survives_a_cut_line_a_crash_and_a_closed_app() {
        use crate::daemon_host::{supervise, DaemonProxy};
        use bridge_protocol::MethodName;

        let address = std::env::var("BRIDGE_MACHINE_LIVE").unwrap();
        let archives = std::env::var("BRIDGE_SERVER_ARCHIVES").unwrap();
        let target = Target::parse(&address).unwrap();
        let build = super::super::folder_build(archives.into()).unwrap();
        let ssh = Ssh::system();
        let never = AtomicBool::new(false);
        let remote = |command: &str| {
            let mut lines = Vec::new();
            ssh.run(&target, command, std::io::empty(), Duration::from_secs(60), &never, |line| lines.push(line.to_owned())).unwrap();
            lines.join("\n")
        };
        let open = |label: &str| {
            let started = Instant::now();
            let mut link = Link::new(ssh.clone(), target.clone(), build.clone(), Box::new(|text| println!("  {text}"))).unwrap();
            let clients = link.open(false, &never).unwrap();
            println!("{label}: {:?}, {} connections", started.elapsed(), clients.len());
            (link, clients)
        };
        const PID: &str = "cat ~/.bridge-server/pid";

        let (link, clients) = open("first connection");
        let first_pid = remote(PID);
        drop((link, clients));
        let (link, clients) = open("second connection");
        assert_eq!(remote(PID), first_pid, "closing the app must leave the server running");

        let tunnel = link.folder.display().to_string();
        let proxy = Arc::new(DaemonProxy::default());
        let stop = Arc::new(AtomicBool::new(false));
        let supervisor = std::thread::spawn({
            let (proxy, stop) = (proxy.clone(), stop.clone());
            move || supervise(&proxy, link, Some(clients), &stop, |_, _| {})
        });
        let call = |method, params| proxy.call_within(method, params, Duration::from_secs(90));
        let projects = || serde_json::to_string(&call(MethodName::GetState, None).unwrap()).unwrap().contains("Hello-World");
        if !projects() {
            let clone = serde_json::json!({ "url": "https://github.com/octocat/Hello-World", "destination": null });
            call(MethodName::CloneWorkspaceRepo, Some(clone)).unwrap();
            assert!(projects());
        }

        // Waits for the loss first, so an answer over the old line cannot pass.
        let back = |label: &str| {
            let started = Instant::now();
            while proxy.attached() {
                assert!(started.elapsed() < Duration::from_secs(90), "{label}: the loss went unnoticed");
                std::thread::sleep(Duration::from_millis(5));
            }
            println!("{label}: noticed after {:?}", started.elapsed());
            while call(MethodName::Health, None).is_err() {
                assert!(started.elapsed() < Duration::from_secs(120), "{label}: never came back");
            }
            println!("{label}: back after {:?}", started.elapsed());
            assert!(projects(), "{label}: the project is gone");
        };
        assert!(std::process::Command::new("pkill").args(["-f", &tunnel]).status().unwrap().success());
        back("line cut");
        // A frozen connection never closes, like Wi-Fi that vanished.
        remote("setsid sh -c 'sleep 1; pkill -STOP -u $(id -u) sshd' >/dev/null 2>&1 </dev/null &");
        back("line frozen");
        assert_eq!(remote(PID), first_pid, "a cut line must not touch the server");
        remote("kill -9 $(cat ~/.bridge-server/pid)");
        back("server crash");
        assert_ne!(remote(PID), first_pid);

        stop.store(true, Ordering::SeqCst);
        proxy.disconnect();
        supervisor.join().unwrap();
        remote("kill -0 $(cat ~/.bridge-server/pid)");
    }
}
