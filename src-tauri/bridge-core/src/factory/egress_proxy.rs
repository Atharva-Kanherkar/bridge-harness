//! Bridge's egress proxy: the only way out of a Factory sandbox.
//!
//! A task container has no route to anything but its forwarder sidecar, which
//! relays TCP to this listener. Two kinds of request arrive:
//!
//! - `CONNECT host:port` with `Proxy-Authorization`: an HTTPS tunnel. The
//!   proxy checks the name against the sandbox's [`EgressPolicy`], resolves it
//!   itself, checks every address, and connects to an address it checked.
//! - `/git/<owner>/<name>.git/...` with `Authorization`: the git gateway. The
//!   route must name the sandbox's repository, a push may only update its
//!   branch, and the call is forwarded to GitHub with the ephemeral token,
//!   which never enters the sandbox.
//! - `/model/...`, and a `CONNECT` to a package registry, from a sandbox whose
//!   network is closed. [`super::agent_gateway`] holds the rules. The proxy
//!   ends a registry's TLS connection itself to see what is asked for.
//!
//! Anything else is refused. Every kind authenticates with the sandbox's id
//! and pass, compared in constant time. Every input here comes from the
//! sandbox, so heads, bodies and chunk framing are bounded.

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use zeroize::Zeroizing;

use super::agent_gateway::{
    self, DoorRefusal, ModelCredential, ModelRoute, Registry, MAX_MODEL_BODY_BYTES, MODEL_PREFIX,
};
use super::egress::{Denial, Destination, EgressPolicy};
use super::git_gateway::{self, GatewayRefusal, GitCall, GitService, GATEWAY_PREFIX, MAX_COMMAND_BYTES, MAX_PKT_LEN};
use super::git_tokens::{EphemeralToken, RepoSlug, TaskBranch};
use super::package_door::PackageDoor;

/// The largest request head the proxy reads.
pub const MAX_HEAD_BYTES: usize = 16 * 1024;
/// Header lines one request may carry.
pub const MAX_HEADERS: usize = 100;
const MAX_DENIALS_KEPT: usize = 256;
const MAX_CHUNK_LINE: usize = 1024;
const POLL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct ProxyConfig {
    /// How long a client has to send its request head.
    pub head_timeout: Duration,
    pub connect_timeout: Duration,
    /// A tunnel with no bytes either way for this long is closed.
    pub idle_timeout: Duration,
    pub max_connections: usize,
    /// The largest push or fetch request body the gateway accepts.
    pub max_body_bytes: u64,
    pub upstream_timeout: Duration,
}

impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            head_timeout: Duration::from_secs(10),
            connect_timeout: Duration::from_secs(10),
            idle_timeout: Duration::from_secs(300),
            max_connections: 256,
            max_body_bytes: 1024 * 1024 * 1024,
            upstream_timeout: Duration::from_secs(600),
        }
    }
}

/// Resolves names for the proxy. Tests substitute their own answers.
pub trait Resolver: Send + Sync {
    fn resolve(&self, host: &str, port: u16) -> io::Result<Vec<IpAddr>>;
}

pub struct SystemResolver;

impl Resolver for SystemResolver {
    fn resolve(&self, host: &str, port: u16) -> io::Result<Vec<IpAddr>> {
        Ok((host, port).to_socket_addrs()?.map(|addr| addr.ip()).collect())
    }
}

/// Opens the upstream connection to an address the policy already checked.
pub trait Dialer: Send + Sync {
    fn dial(&self, addr: SocketAddr, timeout: Duration) -> io::Result<TcpStream>;
}

pub struct SystemDialer;

impl Dialer for SystemDialer {
    fn dial(&self, addr: SocketAddr, timeout: Duration) -> io::Result<TcpStream> {
        TcpStream::connect_timeout(&addr, timeout)
    }
}

/// The repository and branch a sandbox's git may reach, and the token the
/// gateway adds upstream.
pub struct GitRoute {
    pub repo: RepoSlug,
    pub branch: TaskBranch,
    /// `https://github.com` outside tests.
    pub upstream: String,
    /// `None` when no GitHub App is configured: public fetches still work.
    pub token: Option<Arc<EphemeralToken>>,
}

/// The doors of a sandbox whose network is closed. A `None` door is shut.
#[derive(Default)]
pub struct AgentDoors {
    pub model: Option<ModelRoute>,
    pub packages: Option<PackageDoor>,
}

/// What one sandbox may do through the proxy.
pub struct SandboxGrant {
    pub sandbox_id: String,
    pub pass: Zeroizing<String>,
    pub policy: EgressPolicy,
    pub git: Option<GitRoute>,
    pub doors: Option<AgentDoors>,
}

/// One refused request, kept per sandbox for status and audit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DenialRecord {
    pub host: String,
    pub port: u16,
    pub code: &'static str,
    pub at: DateTime<Utc>,
}

#[derive(Default)]
struct DenialLog {
    recent: VecDeque<DenialRecord>,
    total: u64,
}

struct Inner {
    grants: Mutex<HashMap<String, Arc<SandboxGrant>>>,
    denials: Mutex<HashMap<String, DenialLog>>,
    resolver: Box<dyn Resolver>,
    dialer: Box<dyn Dialer>,
    config: ProxyConfig,
    http: reqwest::blocking::Client,
    active: AtomicUsize,
    shutdown: AtomicBool,
}

/// The listener. Dropping it stops accepting; open tunnels end on their own.
pub struct EgressProxy {
    inner: Arc<Inner>,
    addr: SocketAddr,
}

impl EgressProxy {
    pub fn start(
        bind: SocketAddr,
        resolver: Box<dyn Resolver>,
        dialer: Box<dyn Dialer>,
        config: ProxyConfig,
    ) -> io::Result<Self> {
        let listener = TcpListener::bind(bind)?;
        let addr = listener.local_addr()?;
        let http = reqwest::blocking::Client::builder()
            .timeout(config.upstream_timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(io::Error::other)?;
        let inner = Arc::new(Inner {
            grants: Mutex::default(),
            denials: Mutex::default(),
            resolver,
            dialer,
            config,
            http,
            active: AtomicUsize::new(0),
            shutdown: AtomicBool::new(false),
        });
        let accepting = inner.clone();
        std::thread::Builder::new()
            .name("bridge-egress-proxy".into())
            .spawn(move || accept_loop(&accepting, &listener))?;
        Ok(Self { inner, addr })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Let a sandbox through, replacing any grant it had.
    pub fn register(&self, grant: SandboxGrant) {
        let id = grant.sandbox_id.clone();
        self.inner.grants.lock().unwrap_or_else(PoisonError::into_inner).insert(id, Arc::new(grant));
    }

    /// Shut a sandbox out. Its next request is refused; a tunnel already open
    /// runs until it closes or idles out.
    pub fn unregister(&self, sandbox_id: &str) -> bool {
        self.inner.denials.lock().unwrap_or_else(PoisonError::into_inner).remove(sandbox_id);
        self.inner.grants.lock().unwrap_or_else(PoisonError::into_inner).remove(sandbox_id).is_some()
    }

    pub fn is_registered(&self, sandbox_id: &str) -> bool {
        self.inner.grants.lock().unwrap_or_else(PoisonError::into_inner).contains_key(sandbox_id)
    }

    pub fn live(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.inner.grants.lock().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect();
        ids.sort();
        ids
    }

    /// The most recent refusals for a sandbox, oldest first, and the total.
    pub fn denials(&self, sandbox_id: &str) -> (Vec<DenialRecord>, u64) {
        self.inner
            .denials
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(sandbox_id)
            .map(|log| (log.recent.iter().cloned().collect(), log.total))
            .unwrap_or_default()
    }

    pub fn shutdown(&self) {
        if !self.inner.shutdown.swap(true, Ordering::SeqCst) {
            // Wake the accept loop so it sees the flag.
            TcpStream::connect_timeout(&self.addr, Duration::from_millis(200)).ok();
        }
    }
}

impl Drop for EgressProxy {
    fn drop(&mut self) {
        self.shutdown();
    }
}

struct ActiveGuard<'a>(&'a AtomicUsize);

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn accept_loop(inner: &Arc<Inner>, listener: &TcpListener) {
    for stream in listener.incoming() {
        if inner.shutdown.load(Ordering::SeqCst) {
            return;
        }
        let Ok(mut stream) = stream else { continue };
        if inner.active.fetch_add(1, Ordering::SeqCst) >= inner.config.max_connections {
            inner.active.fetch_sub(1, Ordering::SeqCst);
            respond(&mut stream, 503, "Service Unavailable", &[], "Too many connections through the Bridge egress proxy.\n").ok();
            continue;
        }
        let worker = inner.clone();
        let spawned = std::thread::Builder::new().name("bridge-egress-conn".into()).spawn(move || {
            let _guard = ActiveGuard(&worker.active);
            handle(&worker, stream);
        });
        if spawned.is_err() {
            // The closure, and the guard it would have made, never ran.
            inner.active.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

// ---------------------------------------------------------------------------
// Request heads

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestHead {
    pub method: String,
    pub target: String,
    pub headers: Vec<(String, String)>,
}

impl RequestHead {
    /// The first header named `name`, case-insensitively.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }

    fn count(&self, name: &str) -> usize {
        self.headers.iter().filter(|(key, _)| key.eq_ignore_ascii_case(name)).count()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeadError {
    TooLarge,
    Malformed(&'static str),
    Closed,
}

fn is_token(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// Parse a request head (request line and headers, without the final blank
/// line). Strict: one space between request-line parts, HTTP/1.0 or 1.1,
/// token header names, no folded lines, at most [`MAX_HEADERS`].
pub fn parse_head(bytes: &[u8]) -> Result<RequestHead, HeadError> {
    let text = std::str::from_utf8(bytes).map_err(|_| HeadError::Malformed("the head is not UTF-8"))?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split(' ');
    let (Some(method), Some(target), Some(version), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Err(HeadError::Malformed("the request line is not `METHOD target HTTP/1.1`"));
    };
    if !is_token(method) || target.is_empty() || !target.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(HeadError::Malformed("the request line is not `METHOD target HTTP/1.1`"));
    }
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return Err(HeadError::Malformed("only HTTP/1.0 and HTTP/1.1 are spoken here"));
    }
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if headers.len() == MAX_HEADERS {
            return Err(HeadError::TooLarge);
        }
        let (name, value) = line.split_once(':').ok_or(HeadError::Malformed("a header has no colon"))?;
        if !is_token(name) {
            return Err(HeadError::Malformed("a header name is not a token"));
        }
        let value = value.trim_matches([' ', '\t']);
        if value.bytes().any(|b| b.is_ascii_control() && b != b'\t') {
            return Err(HeadError::Malformed("a header value has a control character"));
        }
        headers.push((name.to_string(), value.to_string()));
    }
    let head = RequestHead { method: method.to_string(), target: target.to_string(), headers };
    if head.count("content-length") > 1 || head.count("transfer-encoding") > 1 {
        return Err(HeadError::Malformed("a framing header repeats"));
    }
    if head.header("content-length").is_some() && head.header("transfer-encoding").is_some() {
        return Err(HeadError::Malformed("both Content-Length and Transfer-Encoding are set"));
    }
    Ok(head)
}

fn find_head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|window| window == b"\r\n\r\n")
}

/// Read a head from `stream`. Returns it and any bytes already read past it.
pub fn read_head(stream: &mut impl Read) -> Result<(RequestHead, Vec<u8>), HeadError> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(end) = find_head_end(&buf) {
            if end > MAX_HEAD_BYTES {
                return Err(HeadError::TooLarge);
            }
            let head = parse_head(&buf[..end])?;
            return Ok((head, buf[end + 4..].to_vec()));
        }
        if buf.len() > MAX_HEAD_BYTES {
            return Err(HeadError::TooLarge);
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err(HeadError::Closed),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
}

/// `host:port` or `[v6]:port`, as `CONNECT` names its target.
pub fn split_authority(target: &str) -> Option<(&str, u16)> {
    let (host, port) = match target.strip_prefix('[') {
        Some(rest) => {
            let (host, after) = rest.split_once(']')?;
            (host, after.strip_prefix(':')?)
        }
        None => {
            let (host, port) = target.rsplit_once(':')?;
            if host.contains(':') {
                return None;
            }
            (host, port)
        }
    };
    let port = port.parse::<u16>().ok().filter(|port| *port != 0)?;
    (!host.is_empty()).then_some((host, port))
}

// ---------------------------------------------------------------------------
// Bodies

/// Decodes `Transfer-Encoding: chunked`. Chunk-size lines are bounded;
/// extensions are ignored; trailers are read and dropped.
pub struct ChunkedReader<R> {
    inner: R,
    remaining: u64,
    done: bool,
}

impl<R: BufRead> ChunkedReader<R> {
    pub fn new(inner: R) -> Self {
        Self { inner, remaining: 0, done: false }
    }

    fn line(&mut self) -> io::Result<String> {
        let mut line = Vec::new();
        let read = (&mut self.inner).take(MAX_CHUNK_LINE as u64 + 1).read_until(b'\n', &mut line)?;
        if read == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "chunked body ended early"));
        }
        if !line.ends_with(b"\r\n") {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "chunk line too long or not CRLF"));
        }
        line.truncate(line.len() - 2);
        String::from_utf8(line).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "chunk line is not UTF-8"))
    }

    fn next_chunk(&mut self) -> io::Result<()> {
        let line = self.line()?;
        let size = line.split(';').next().unwrap_or_default().trim();
        if size.is_empty() || size.len() > 15 || !size.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "chunk size is not hex"));
        }
        self.remaining = u64::from_str_radix(size, 16).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "chunk size"))?;
        if self.remaining == 0 {
            // Trailers, up to the blank line.
            for _ in 0..MAX_HEADERS {
                if self.line()?.is_empty() {
                    self.done = true;
                    return Ok(());
                }
            }
            return Err(io::Error::new(io::ErrorKind::InvalidData, "too many trailers"));
        }
        Ok(())
    }
}

impl<R: BufRead> Read for ChunkedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.done || buf.is_empty() {
            return Ok(0);
        }
        if self.remaining == 0 {
            self.next_chunk()?;
            if self.done {
                return Ok(0);
            }
        }
        let want = buf.len().min(usize::try_from(self.remaining).unwrap_or(usize::MAX));
        let read = self.inner.read(&mut buf[..want])?;
        if read == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "chunked body ended early"));
        }
        self.remaining -= read as u64;
        if self.remaining == 0 {
            let mut crlf = [0u8; 2];
            self.inner.read_exact(&mut crlf)?;
            if &crlf != b"\r\n" {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "chunk not followed by CRLF"));
            }
        }
        Ok(read)
    }
}

enum Spooled {
    File(File),
    TooLarge,
}

/// Copy a request body into an anonymous temp file, refusing past `limit`.
fn spool(head: &RequestHead, leftover: Vec<u8>, stream: &TcpStream, limit: u64) -> io::Result<Spooled> {
    let raw = io::Cursor::new(leftover).chain(stream.try_clone()?);
    let mut body: Box<dyn Read> = match (head.header("transfer-encoding"), head.header("content-length")) {
        (Some(encoding), _) if encoding.eq_ignore_ascii_case("chunked") => Box::new(ChunkedReader::new(BufReader::new(raw))),
        (Some(_), _) => return Err(io::Error::new(io::ErrorKind::InvalidData, "only chunked transfer encoding is accepted")),
        (None, Some(length)) => {
            let length: u64 = length.parse().map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Content-Length"))?;
            if length > limit {
                return Ok(Spooled::TooLarge);
            }
            Box::new(raw.take(length))
        }
        (None, None) => Box::new(io::empty()),
    };
    let mut file = tempfile::tempfile()?;
    let copied = io::copy(&mut (&mut body).take(limit + 1), &mut file)?;
    if copied > limit {
        return Ok(Spooled::TooLarge);
    }
    if let Some(length) = head.header("content-length").and_then(|length| length.parse::<u64>().ok()) {
        if copied != length {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the body is shorter than Content-Length"));
        }
    }
    file.seek(SeekFrom::Start(0))?;
    Ok(Spooled::File(file))
}

// ---------------------------------------------------------------------------
// Responses and auth

fn respond(stream: &mut impl Write, status: u16, reason: &str, extra: &[(&str, &str)], body: &str) -> io::Result<()> {
    let mut head = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
    for (name, value) in extra {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()
}

/// Constant-time equality for equal-length secrets; a length mismatch is
/// not equal.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// `Basic base64(id:pass)` to the pair.
fn basic_credentials(value: Option<&str>) -> Option<(String, Zeroizing<String>)> {
    let encoded = value?.strip_prefix("Basic ")?.trim();
    let decoded = Zeroizing::new(STANDARD.decode(encoded).ok()?);
    let text = std::str::from_utf8(&decoded).ok()?;
    let (id, pass) = text.split_once(':')?;
    Some((id.to_string(), Zeroizing::new(pass.to_string())))
}

impl Inner {
    fn authenticate(&self, value: Option<&str>) -> Option<Arc<SandboxGrant>> {
        let (id, pass) = basic_credentials(value)?;
        self.authenticate_pair(&id, &pass)
    }

    fn authenticate_pair(&self, id: &str, pass: &str) -> Option<Arc<SandboxGrant>> {
        let grant = self.grants.lock().unwrap_or_else(PoisonError::into_inner).get(id).cloned()?;
        constant_time_eq(grant.pass.as_bytes(), pass.as_bytes()).then_some(grant)
    }

    fn record(&self, sandbox_id: &str, host: &str, port: u16, code: &'static str) {
        let mut denials = self.denials.lock().unwrap_or_else(PoisonError::into_inner);
        let log = denials.entry(sandbox_id.to_string()).or_default();
        if log.recent.len() == MAX_DENIALS_KEPT {
            log.recent.pop_front();
        }
        log.recent.push_back(DenialRecord { host: host.chars().take(300).collect(), port, code, at: Utc::now() });
        log.total += 1;
    }

    fn deny(&self, stream: &mut impl Write, grant: &SandboxGrant, host: &str, port: u16, code: &'static str, message: &str) {
        self.record(&grant.sandbox_id, host, port, code);
        respond(stream, 403, "Forbidden", &[("X-Bridge-Egress-Denied", code)], &format!("{message}\n")).ok();
    }
}

fn handle(inner: &Inner, mut client: TcpStream) {
    client.set_read_timeout(Some(inner.config.head_timeout)).ok();
    client.set_write_timeout(Some(inner.config.head_timeout)).ok();
    let (head, leftover) = match read_head(&mut client) {
        Ok(read) => read,
        Err(HeadError::TooLarge) => {
            respond(&mut client, 431, "Request Header Fields Too Large", &[], "The request head is too large.\n").ok();
            return;
        }
        Err(HeadError::Malformed(reason)) => {
            respond(&mut client, 400, "Bad Request", &[], &format!("{reason}\n")).ok();
            return;
        }
        Err(HeadError::Closed) => return,
    };
    if head.method == "CONNECT" {
        connect(inner, client, &head, leftover);
    } else if head.target.starts_with(GATEWAY_PREFIX) {
        gateway(inner, client, &head, leftover);
    } else if head.target.starts_with(MODEL_PREFIX) {
        model_door(inner, client, &head, leftover);
    } else if head.target.contains("://") {
        match inner.authenticate(head.header("proxy-authorization")) {
            Some(grant) => inner.deny(&mut client, &grant, &head.target, 0, "plain_http_refused", "Plain HTTP is refused; use HTTPS."),
            None => {
                respond(&mut client, 403, "Forbidden", &[("X-Bridge-Egress-Denied", "plain_http_refused")], "Plain HTTP is refused; use HTTPS.\n").ok();
            }
        }
    } else {
        respond(&mut client, 404, "Not Found", &[("X-Bridge-Egress-Denied", "not_git_endpoint")], "Not a Bridge egress endpoint.\n").ok();
    }
}

fn connect(inner: &Inner, mut client: TcpStream, head: &RequestHead, leftover: Vec<u8>) {
    let Some(grant) = inner.authenticate(head.header("proxy-authorization")) else {
        respond(
            &mut client,
            407,
            "Proxy Authentication Required",
            &[("Proxy-Authenticate", "Basic realm=\"Bridge egress\"")],
            "This proxy only serves Bridge sandboxes.\n",
        ).ok();
        return;
    };
    let Some((host, port)) = split_authority(&head.target) else {
        inner.deny(&mut client, &grant, &head.target, 0, Denial::InvalidHost.code(), "CONNECT needs host:port.");
        return;
    };
    let packages = grant.doors.as_ref().and_then(|doors| doors.packages.as_ref()).filter(|_| port == 443);
    if let Some((door, registry)) = packages.and_then(|door| Some((door, Registry::at(host)?))) {
        package_tunnel(inner, client, &grant, door, registry, leftover);
        return;
    }
    let addresses = match grant.policy.check_destination(host, port) {
        Err(denial) => {
            inner.deny(&mut client, &grant, host, port, denial.code(), &format!("{host}:{port} is not allowed ({denial})."));
            return;
        }
        Ok(Destination::Literal(ip)) => vec![ip],
        Ok(Destination::Name(name)) => inner.resolver.resolve(&name, port).unwrap_or_default(),
    };
    if let Err(denial) = grant.policy.check_addresses(&addresses) {
        inner.deny(&mut client, &grant, host, port, denial.code(), &format!("{host}:{port} is not allowed ({denial})."));
        return;
    }
    let upstream = addresses
        .iter()
        .find_map(|ip| inner.dialer.dial(SocketAddr::new(*ip, port), inner.config.connect_timeout).ok());
    let Some(mut upstream) = upstream else {
        respond(&mut client, 502, "Bad Gateway", &[], &format!("{host}:{port} did not answer.\n")).ok();
        return;
    };
    if client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").is_err() || upstream.write_all(&leftover).is_err() {
        return;
    }
    splice(client, upstream, inner.config.idle_timeout);
}

fn now_ms(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Relay bytes both ways until either side closes or nothing moves for
/// `idle`.
fn splice(client: TcpStream, upstream: TcpStream, idle: Duration) {
    let start = Instant::now();
    let last = Arc::new(AtomicU64::new(0));
    let poll = POLL.min(idle);
    for stream in [&client, &upstream] {
        stream.set_read_timeout(Some(poll)).ok();
        stream.set_write_timeout(Some(idle)).ok();
    }
    let (Ok(client_read), Ok(upstream_read)) = (client.try_clone(), upstream.try_clone()) else { return };
    let idle_ms = u64::try_from(idle.as_millis()).unwrap_or(u64::MAX);
    let pump = move |mut from: TcpStream, mut to: TcpStream, last: Arc<AtomicU64>| {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match from.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if to.write_all(&buf[..n]).is_err() {
                        break;
                    }
                    last.store(now_ms(start), Ordering::SeqCst);
                }
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                    if now_ms(start).saturating_sub(last.load(Ordering::SeqCst)) >= idle_ms {
                        from.shutdown(Shutdown::Both).ok();
                        to.shutdown(Shutdown::Both).ok();
                        return;
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        to.shutdown(Shutdown::Write).ok();
    };
    let upward_last = last.clone();
    let upward = std::thread::Builder::new()
        .name("bridge-egress-tunnel".into())
        .spawn(move || pump(client_read, upstream, upward_last));
    pump(upstream_read, client, last);
    if let Ok(upward) = upward {
        upward.join().ok();
    }
}

// ---------------------------------------------------------------------------
// The git gateway

fn gateway(inner: &Inner, mut client: TcpStream, head: &RequestHead, leftover: Vec<u8>) {
    let Some(grant) = inner.authenticate(head.header("authorization")) else {
        respond(
            &mut client,
            401,
            "Unauthorized",
            &[("WWW-Authenticate", "Basic realm=\"Bridge git gateway\"")],
            "This gateway only serves Bridge sandboxes.\n",
        ).ok();
        return;
    };
    let label = |route: Option<&GitRoute>| route.map_or_else(|| "git".to_string(), |route| format!("git:{}", route.repo));
    let Some(route) = grant.git.as_ref() else {
        let refusal = GatewayRefusal::RepoNotGranted;
        inner.deny(&mut client, &grant, &label(None), 0, refusal.code(), &refusal.to_string());
        return;
    };
    let call = match git_gateway::parse_route(&head.method, &head.target, &route.repo) {
        Ok(call) => call,
        Err(refusal) => {
            inner.record(&grant.sandbox_id, &label(Some(route)), 0, refusal.code());
            respond(&mut client, 404, "Not Found", &[("X-Bridge-Egress-Denied", refusal.code())], &format!("{refusal}\n")).ok();
            return;
        }
    };
    client.set_read_timeout(Some(inner.config.upstream_timeout)).ok();
    let body = match call {
        GitCall::Advertise(_) => None,
        GitCall::Rpc(_) => match spool(head, leftover, &client, inner.config.max_body_bytes) {
            Ok(Spooled::File(file)) => Some(file),
            Ok(Spooled::TooLarge) => {
                respond(&mut client, 413, "Payload Too Large", &[], "The request body is too large.\n").ok();
                return;
            }
            Err(error) => {
                respond(&mut client, 400, "Bad Request", &[], &format!("The request body could not be read: {error}\n")).ok();
                return;
            }
        },
    };
    if let (GitCall::Rpc(GitService::ReceivePack), Some(file)) = (call, body.as_ref()) {
        if let Err(refusal) = check_push(head, file, &route.branch) {
            inner.deny(&mut client, &grant, &label(Some(route)), 0, refusal.code(), &refusal.to_string());
            return;
        }
    }
    forward(inner, client, head, route, call, body);
}

/// Read the command list from the spooled push, decompressing if the client
/// gzipped it, and check every ref.
fn check_push(head: &RequestHead, file: &File, branch: &TaskBranch) -> Result<(), GatewayRefusal> {
    let mut reader = file.try_clone().map_err(|_| GatewayRefusal::MalformedPush("the push could not be read"))?;
    reader.seek(SeekFrom::Start(0)).ok();
    let gzip = head.header("content-encoding").is_some_and(|encoding| encoding.eq_ignore_ascii_case("gzip"));
    let source: Box<dyn Read> = if gzip { Box::new(flate2::read::GzDecoder::new(reader)) } else { Box::new(reader) };
    let mut prefix = Vec::new();
    let read = source
        .take((MAX_COMMAND_BYTES + MAX_PKT_LEN) as u64)
        .read_to_end(&mut prefix)
        .map_err(|_| GatewayRefusal::MalformedPush("the push could not be decoded"))?;
    let updates = git_gateway::parse_ref_updates(&prefix[..read])?
        .ok_or(GatewayRefusal::MalformedPush("the command list never ends"))?;
    git_gateway::check_ref_updates(&updates, branch)
}

/// Headers a client may pass upstream. Everything else, `Authorization`
/// above all, is dropped.
/// `Accept-Encoding` stays behind so the response body is what GitHub sent,
/// whatever compression features reqwest was built with.
const FORWARDED_HEADERS: [&str; 4] = ["content-type", "content-encoding", "accept", "git-protocol"];
const RETURNED_HEADERS: [&str; 3] = ["content-type", "content-encoding", "cache-control"];

fn forward(inner: &Inner, mut client: TcpStream, head: &RequestHead, route: &GitRoute, call: GitCall, body: Option<File>) {
    let url = format!(
        "{}/{}/{}.git{}",
        route.upstream.trim_end_matches('/'),
        route.repo.owner(),
        route.repo.name(),
        call.upstream_suffix()
    );
    let method = if body.is_some() { reqwest::Method::POST } else { reqwest::Method::GET };
    let mut request = inner.http.request(method, url).header("User-Agent", "git/2 (bridge-factory-gateway)");
    for name in FORWARDED_HEADERS {
        if let Some(value) = head.header(name) {
            request = request.header(name, value);
        }
    }
    if let Some(token) = &route.token {
        request = request.header("Authorization", token.basic_auth().as_str());
    }
    if let Some(mut body) = body {
        // The push check read through a clone that shares this offset.
        if body.seek(SeekFrom::Start(0)).is_err() {
            respond(&mut client, 500, "Internal Server Error", &[], "The request body could not be re-read.\n").ok();
            return;
        }
        request = request.body(reqwest::blocking::Body::from(body));
    }
    let response = match request.send() {
        Ok(response) => response,
        Err(error) => {
            respond(&mut client, 502, "Bad Gateway", &[], &format!("GitHub could not be reached: {}\n", error.without_url())).ok();
            return;
        }
    };
    relay(inner, client, response, &RETURNED_HEADERS);
}

/// Send an upstream answer back as it arrives, with only the named headers.
fn relay(inner: &Inner, mut client: TcpStream, response: reqwest::blocking::Response, returned: &[&str]) {
    client.set_write_timeout(Some(inner.config.upstream_timeout)).ok();
    send_back(&mut client, response, returned);
    client.shutdown(Shutdown::Both).ok();
}

fn send_back(client: &mut impl Write, mut response: reqwest::blocking::Response, returned: &[&str]) {
    let status = response.status();
    let mut out = format!("HTTP/1.1 {} {}\r\nConnection: close\r\n", status.as_u16(), status.canonical_reason().unwrap_or("Status"));
    for name in returned {
        if let Some(value) = response.headers().get(*name).and_then(|value| value.to_str().ok()) {
            out.push_str(&format!("{name}: {value}\r\n"));
        }
    }
    out.push_str("\r\n");
    if client.write_all(out.as_bytes()).is_ok() {
        io::copy(&mut response, client).ok();
    }
}

const MODEL_FORWARDED: [&str; 2] = ["anthropic-version", "anthropic-beta"];
const MODEL_RETURNED: [&str; 5] = ["content-type", "request-id", "retry-after", "x-should-retry", "anthropic-ratelimit-unified-status"];
/// npm asks for its shorter index this way, and PyPI for JSON.
const PACKAGE_FORWARDED: [&str; 1] = ["accept"];
const PACKAGE_RETURNED: [&str; 7] = ["content-type", "content-length", "content-encoding", "etag", "last-modified", "cache-control", "location"];

/// `<sandbox>.<pass>`, as the agent's own CLI sends its token or API key.
fn model_credentials(head: &RequestHead) -> Option<(&str, &str)> {
    let bearer = head.header("authorization").and_then(|value| value.strip_prefix("Bearer "));
    bearer.or_else(|| head.header("x-api-key"))?.trim().split_once('.')
}

/// The API's own error shape, so the agent's CLI shows the reason.
fn refuse_model(inner: &Inner, client: &mut TcpStream, grant: &SandboxGrant, refusal: &DoorRefusal) {
    inner.record(&grant.sandbox_id, "model", 0, refusal.code());
    let error = serde_json::json!({ "type": "error", "error": { "type": "permission_error", "message": refusal.to_string() } });
    respond(client, 403, "Forbidden", &[("X-Bridge-Egress-Denied", refusal.code()), ("X-Should-Retry", "false")], &error.to_string()).ok();
}

fn model_door(inner: &Inner, mut client: TcpStream, head: &RequestHead, leftover: Vec<u8>) {
    let Some(grant) = model_credentials(head).and_then(|(id, pass)| inner.authenticate_pair(id, pass)) else {
        respond(&mut client, 401, "Unauthorized", &[], "This door only serves Bridge sandboxes.\n").ok();
        return;
    };
    let Some(route) = grant.doors.as_ref().and_then(|doors| doors.model.as_ref()) else {
        return refuse_model(inner, &mut client, &grant, &DoorRefusal::ModelPath);
    };
    let path = match agent_gateway::model_path(&head.method, &head.target) {
        Ok(path) => path,
        Err(refusal) => return refuse_model(inner, &mut client, &grant, &refusal),
    };
    if head.header("content-encoding").is_some() {
        return refuse_model(inner, &mut client, &grant, &DoorRefusal::MalformedModelRequest("it is compressed"));
    }
    client.set_read_timeout(Some(inner.config.upstream_timeout)).ok();
    let mut body = Vec::new();
    match spool(head, leftover, &client, MAX_MODEL_BODY_BYTES).and_then(|spooled| match spooled {
        Spooled::File(mut file) => file.read_to_end(&mut body).map(|_| true),
        Spooled::TooLarge => Ok(false),
    }) {
        Ok(true) => {}
        Ok(false) => {
            respond(&mut client, 413, "Payload Too Large", &[], "The model request is too large.\n").ok();
            return;
        }
        Err(error) => {
            respond(&mut client, 400, "Bad Request", &[], &format!("The request body could not be read: {error}\n")).ok();
            return;
        }
    }
    let checked = match agent_gateway::check_model_request(&body) {
        Ok(checked) => checked,
        Err(refusal) => return refuse_model(inner, &mut client, &grant, &refusal),
    };
    for what in &checked.removed {
        inner.record(&grant.sandbox_id, &format!("model:{what}"), 0, "model_part_removed");
    }
    let mut request = inner
        .http
        .post(format!("{}{path}", route.upstream.trim_end_matches('/')))
        .header("Content-Type", "application/json");
    for name in MODEL_FORWARDED {
        if let Some(value) = head.header(name) {
            request = request.header(name, value);
        }
    }
    match send_signed(&route.credential, &request.body(checked.body)) {
        Ok(Ok(response)) => relay(inner, client, response, &MODEL_RETURNED),
        Ok(Err(error)) => {
            respond(&mut client, 502, "Bad Gateway", &[], &format!("The model provider could not be reached: {}\n", error.without_url())).ok();
        }
        Err(reason) => {
            let error = serde_json::json!({ "type": "error", "error": { "type": "authentication_error", "message": reason } });
            respond(&mut client, 401, "Unauthorized", &[("X-Should-Retry", "false")], &error.to_string()).ok();
        }
    }
}

/// Sends with the credential of the moment. A login renewed on the host in
/// the meantime was refused, so that call goes out once more with the new one.
fn send_signed(credential: &ModelCredential, unsigned: &reqwest::blocking::RequestBuilder) -> Result<reqwest::Result<reqwest::blocking::Response>, String> {
    let send = |secret: &str| {
        let (name, value) = credential.header(secret);
        let request = unsigned.try_clone().ok_or("The model request could not be sent.")?;
        Ok::<_, String>(request.header(name, value.as_str()).send())
    };
    let secret = credential.secret(None)?;
    let answer = send(&secret)?;
    if answer.as_ref().is_ok_and(|response| response.status() == reqwest::StatusCode::UNAUTHORIZED) {
        if let Some(renewed) = credential.secret(Some(&secret)).ok().filter(|renewed| *renewed != secret) {
            return send(&renewed);
        }
    }
    Ok(answer)
}

/// A connection whose first bytes were already read.
struct Resumed {
    first: io::Cursor<Vec<u8>>,
    stream: TcpStream,
}

impl Read for Resumed {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self.first.read(buf)? {
            0 => self.stream.read(buf),
            read => Ok(read),
        }
    }
}

impl Write for Resumed {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.stream.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}

/// Answers one request to `registry` inside a tunnel. The registry is the
/// one the tunnel was opened to; a `Host` header inside changes nothing.
fn package_tunnel(inner: &Inner, mut client: TcpStream, grant: &SandboxGrant, door: &PackageDoor, registry: Registry, leftover: Vec<u8>) {
    let connection = door.server_config(registry).map_err(io::Error::other).and_then(|config| rustls::ServerConnection::new(config).map_err(io::Error::other));
    let Ok(connection) = connection else {
        respond(&mut client, 502, "Bad Gateway", &[], "Bridge could not make a certificate for this registry.\n").ok();
        return;
    };
    let Ok(stream) = client.try_clone() else { return };
    if client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").is_err() {
        return;
    }
    let mut tls = rustls::StreamOwned::new(connection, Resumed { first: io::Cursor::new(leftover), stream });
    match read_head(&mut tls) {
        Ok((head, _)) => {
            client.set_write_timeout(Some(inner.config.upstream_timeout)).ok();
            package_request(inner, &mut tls, grant, door, registry, &head);
        }
        Err(HeadError::Closed) => {}
        Err(_) => {
            respond(&mut tls, 400, "Bad Request", &[], "The request could not be read.\n").ok();
        }
    }
    tls.conn.send_close_notify();
    tls.flush().ok();
    client.shutdown(Shutdown::Both).ok();
}

fn package_request(inner: &Inner, client: &mut impl Write, grant: &SandboxGrant, door: &PackageDoor, registry: Registry, head: &RequestHead) {
    if let Err(refusal) = agent_gateway::check_download(registry, &head.method, &head.target, &door.go_hosts) {
        let label = format!("{}{}", registry.host(), head.target);
        inner.deny(client, grant, &label, 443, refusal.code(), &refusal.to_string());
        return;
    }
    let method = if head.method == "HEAD" { reqwest::Method::HEAD } else { reqwest::Method::GET };
    let origin = door.upstream.clone().unwrap_or_else(|| format!("https://{}", registry.host()));
    let mut request = inner.http.request(method, format!("{origin}{}", head.target)).header("User-Agent", "bridge-factory-downloads");
    for name in PACKAGE_FORWARDED {
        if let Some(value) = head.header(name) {
            request = request.header(name, value);
        }
    }
    match request.send() {
        Ok(response) => send_back(client, response, &PACKAGE_RETURNED),
        Err(_) => {
            respond(client, 502, "Bad Gateway", &[], "The package registry could not be reached.\n").ok();
        }
    }
}

#[cfg(test)]
#[path = "egress_proxy_tests.rs"]
mod tests;
