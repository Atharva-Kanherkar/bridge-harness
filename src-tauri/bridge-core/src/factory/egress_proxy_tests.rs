use super::*;

const PASS: &str = "0123456789abcdef0123456789abcdef";

struct FakeResolver(HashMap<String, Vec<IpAddr>>);

impl Resolver for FakeResolver {
    fn resolve(&self, host: &str, _port: u16) -> io::Result<Vec<IpAddr>> {
        Ok(self.0.get(host).cloned().unwrap_or_default())
    }
}

/// Sends every checked connection to a local server, remembering what the
/// proxy asked for.
struct RedirectDialer {
    target: SocketAddr,
    dialed: Arc<Mutex<Vec<SocketAddr>>>,
}

impl Dialer for RedirectDialer {
    fn dial(&self, addr: SocketAddr, timeout: Duration) -> io::Result<TcpStream> {
        self.dialed.lock().unwrap().push(addr);
        TcpStream::connect_timeout(&self.target, timeout)
    }
}

fn echo_server() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut read = stream.try_clone().unwrap();
                let mut write = stream;
                io::copy(&mut read, &mut write).ok();
            });
        }
    });
    addr
}

fn ip(text: &str) -> IpAddr {
    text.parse().unwrap()
}

struct Harness {
    proxy: EgressProxy,
    dialed: Arc<Mutex<Vec<SocketAddr>>>,
}

fn harness() -> Harness {
    let resolver = FakeResolver(HashMap::from([
        ("registry.example.com".to_string(), vec![ip("93.184.215.14")]),
        ("rebind.example.com".to_string(), vec![ip("10.0.0.5")]),
        ("mixed.example.com".to_string(), vec![ip("93.184.215.14"), ip("169.254.169.254")]),
    ]));
    let dialed = Arc::new(Mutex::new(Vec::new()));
    let dialer = RedirectDialer { target: echo_server(), dialed: dialed.clone() };
    let config = ProxyConfig { head_timeout: Duration::from_secs(2), idle_timeout: Duration::from_secs(3), ..ProxyConfig::default() };
    let proxy = EgressProxy::start("127.0.0.1:0".parse().unwrap(), Box::new(resolver), Box::new(dialer), config).unwrap();
    let policy = EgressPolicy::parse(
        &["registry.example.com".into(), "rebind.example.com".into(), "mixed.example.com".into()],
        &[],
    )
    .unwrap();
    proxy.register(SandboxGrant { sandbox_id: "sbx-1".into(), pass: Zeroizing::new(PASS.into()), policy, git: None, doors: None });
    Harness { proxy, dialed }
}

fn basic(id: &str, pass: &str) -> String {
    format!("Basic {}", STANDARD.encode(format!("{id}:{pass}")))
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    stream: TcpStream,
}

impl Reply {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }
}

/// Send raw bytes and read one response head (and a Content-Length body).
fn exchange(addr: SocketAddr, raw: &[u8]) -> Reply {
    let mut stream = TcpStream::connect(addr).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    stream.write_all(raw).unwrap();
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    while !buf.ends_with(b"\r\n\r\n") {
        assert_eq!(stream.read(&mut byte).unwrap(), 1, "response ended early: {}", String::from_utf8_lossy(&buf));
        buf.push(byte[0]);
    }
    let text = String::from_utf8(buf).unwrap();
    let mut lines = text.split("\r\n");
    let status = lines.next().unwrap().split(' ').nth(1).unwrap().parse().unwrap();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':').map(|(k, v)| (k.trim().to_string(), v.trim().to_string())))
        .collect();
    let mut reply = Reply { status, headers, body: Vec::new(), stream };
    if let Some(length) = reply.header("content-length").and_then(|length| length.parse::<usize>().ok()) {
        let mut body = vec![0; length];
        reply.stream.read_exact(&mut body).unwrap();
        reply.body = body;
    }
    reply
}

fn connect_to(addr: SocketAddr, target: &str, auth: Option<String>) -> Reply {
    let auth = auth.map(|auth| format!("Proxy-Authorization: {auth}\r\n")).unwrap_or_default();
    exchange(addr, format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n{auth}\r\n").as_bytes())
}

#[test]
fn a_declared_host_tunnels_to_the_address_the_proxy_checked() {
    let h = harness();
    let mut reply = connect_to(h.proxy.addr(), "registry.example.com:443", Some(basic("sbx-1", PASS)));
    assert_eq!(reply.status, 200);
    reply.stream.write_all(b"ping through the tunnel").unwrap();
    let mut echoed = [0u8; 23];
    reply.stream.read_exact(&mut echoed).unwrap();
    assert_eq!(&echoed, b"ping through the tunnel");
    assert_eq!(*h.dialed.lock().unwrap(), vec!["93.184.215.14:443".parse::<SocketAddr>().unwrap()]);
    assert_eq!(h.proxy.denials("sbx-1").1, 0);
}

#[test]
fn bytes_sent_with_the_connect_reach_the_upstream() {
    let h = harness();
    let mut stream = TcpStream::connect(h.proxy.addr()).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let auth = basic("sbx-1", PASS);
    stream
        .write_all(format!("CONNECT registry.example.com:443 HTTP/1.1\r\nProxy-Authorization: {auth}\r\n\r\nearly").as_bytes())
        .unwrap();
    let expected = b"HTTP/1.1 200 Connection Established\r\n\r\nearly";
    let mut got = vec![0u8; expected.len()];
    stream.read_exact(&mut got).unwrap();
    assert_eq!(got, expected);
}

#[test]
fn undeclared_metadata_private_and_rebinding_destinations_are_refused_and_recorded() {
    let h = harness();
    let auth = || Some(basic("sbx-1", PASS));
    for (target, code) in [
        ("undeclared.example.com:443", "host_not_declared"),
        ("registry.example.com:80", "port_not_declared"),
        ("169.254.169.254:80", "metadata_address"),
        ("10.0.0.5:443", "private_address"),
        ("[::ffff:10.0.0.5]:443", "private_address"),
        ("127.0.0.1:22", "local_address"),
        ("rebind.example.com:443", "private_address"),
        ("mixed.example.com:443", "metadata_address"),
        ("registry.example.com", "invalid_host"),
        ("registry.example.com:0", "invalid_host"),
    ] {
        let reply = connect_to(h.proxy.addr(), target, auth());
        assert_eq!(reply.status, 403, "{target}");
        assert_eq!(reply.header("x-bridge-egress-denied"), Some(code), "{target}");
    }
    assert!(h.dialed.lock().unwrap().is_empty(), "nothing refused was ever dialed");
    let (recent, total) = h.proxy.denials("sbx-1");
    assert_eq!(total, 10);
    assert_eq!(recent[0].host, "undeclared.example.com");
    assert_eq!(recent[0].port, 443);
    assert_eq!(recent[6].code, "private_address");
}

#[test]
fn credentials_are_required_and_never_say_which_part_was_wrong() {
    let h = harness();
    for auth in [None, Some(basic("sbx-1", "wrong")), Some(basic("sbx-2", PASS)), Some("Basic !!!".into()), Some("Bearer x".into())] {
        let reply = connect_to(h.proxy.addr(), "registry.example.com:443", auth.clone());
        assert_eq!(reply.status, 407, "{auth:?}");
        assert_eq!(reply.header("proxy-authenticate"), Some("Basic realm=\"Bridge egress\""));
        assert_eq!(reply.body, b"This proxy only serves Bridge sandboxes.\n");
    }
    assert!(h.dialed.lock().unwrap().is_empty());
}

#[test]
fn plain_http_oversized_and_malformed_heads_are_refused() {
    let h = harness();
    let auth = basic("sbx-1", PASS);
    let plain = exchange(
        h.proxy.addr(),
        format!("GET http://registry.example.com/ HTTP/1.1\r\nProxy-Authorization: {auth}\r\n\r\n").as_bytes(),
    );
    assert_eq!(plain.status, 403);
    assert_eq!(plain.header("x-bridge-egress-denied"), Some("plain_http_refused"));
    assert_eq!(h.proxy.denials("sbx-1").0.last().unwrap().code, "plain_http_refused");

    let huge = format!("CONNECT registry.example.com:443 HTTP/1.1\r\nX-Pad: {}\r\n\r\n", "a".repeat(MAX_HEAD_BYTES));
    assert_eq!(exchange(h.proxy.addr(), huge.as_bytes()).status, 431);
    assert_eq!(exchange(h.proxy.addr(), b"CONNECT  x HTTP/1.1\r\n\r\n").status, 400);
    assert_eq!(exchange(h.proxy.addr(), b"GET / HTTP/2\r\n\r\n").status, 400);
    assert_eq!(exchange(h.proxy.addr(), b"GET /elsewhere HTTP/1.1\r\n\r\n").status, 404);
}

#[test]
fn a_silent_client_is_dropped_after_the_head_timeout() {
    let h = harness();
    let mut stream = TcpStream::connect(h.proxy.addr()).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(6))).unwrap();
    stream.write_all(b"CONNECT registry").unwrap();
    let mut buf = [0u8; 16];
    let started = Instant::now();
    assert_eq!(stream.read(&mut buf).unwrap_or(0), 0);
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn unregistering_shuts_the_sandbox_out_at_once() {
    let h = harness();
    assert_eq!(h.proxy.live(), vec!["sbx-1".to_string()]);
    assert!(h.proxy.unregister("sbx-1"));
    assert!(!h.proxy.is_registered("sbx-1"));
    assert_eq!(connect_to(h.proxy.addr(), "registry.example.com:443", Some(basic("sbx-1", PASS))).status, 407);
    assert!(!h.proxy.unregister("sbx-1"));
}

#[test]
fn heads_parse_strictly() {
    let head = parse_head(b"CONNECT a.example.com:443 HTTP/1.1\r\nHost: a\r\nProxy-Authorization:  Basic x \r\n").unwrap();
    assert_eq!(head.method, "CONNECT");
    assert_eq!(head.header("proxy-authorization"), Some("Basic x"));
    for bad in [
        &b"GET / HTTP/1.1 extra\r\n"[..],
        b"GET  / HTTP/1.1\r\n",
        b"G\x01T / HTTP/1.1\r\n",
        b"GET / HTTP/1.1\r\nNo colon here\r\n",
        b"GET / HTTP/1.1\r\nBad Name: x\r\n",
        b"GET / HTTP/1.1\r\nX: a\x07b\r\n",
        b"GET / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n",
        b"GET / HTTP/1.1\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n",
        b"\xff\xfe",
    ] {
        assert!(matches!(parse_head(bad), Err(HeadError::Malformed(_))), "{:?}", String::from_utf8_lossy(bad));
    }
    let many: String = (0..=MAX_HEADERS).map(|i| format!("X-{i}: v\r\n")).collect();
    assert_eq!(parse_head(format!("GET / HTTP/1.1\r\n{many}").as_bytes()), Err(HeadError::TooLarge));
    assert_eq!(split_authority("a.example.com:443"), Some(("a.example.com", 443)));
    assert_eq!(split_authority("[fd12::1]:8443"), Some(("fd12::1", 8443)));
    for bad in ["a.example.com", ":443", "a:b:443", "[::1]", "[::1]443", "a.example.com:0", "a.example.com:99999"] {
        assert_eq!(split_authority(bad), None, "{bad}");
    }
}

#[test]
fn chunked_bodies_decode_and_bad_framing_is_an_error() {
    let mut out = Vec::new();
    ChunkedReader::new(&b"5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nTrailer: x\r\n\r\n"[..]).read_to_end(&mut out).unwrap();
    assert_eq!(out, b"hello world");
    for bad in [&b"zz\r\nhello\r\n0\r\n\r\n"[..], b"5\r\nhelloXX0\r\n\r\n", b"5\r\nhel", b"5\nhello\r\n0\r\n\r\n", b"10000000000000000\r\n"] {
        assert!(ChunkedReader::new(bad).read_to_end(&mut Vec::new()).is_err(), "{:?}", String::from_utf8_lossy(bad));
    }
    let long_line = format!("5;{}\r\nhello\r\n0\r\n\r\n", "x".repeat(MAX_CHUNK_LINE));
    assert!(ChunkedReader::new(long_line.as_bytes()).read_to_end(&mut Vec::new()).is_err());
}

// ---------------------------------------------------------------------------
// Gateway

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    url: String,
    authorization: Option<String>,
    body: Vec<u8>,
}

fn recording_upstream() -> (String, Arc<Mutex<Vec<Seen>>>) {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let base = format!("http://{}", server.server_addr().to_ip().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for mut request in server.incoming_requests() {
            let mut body = Vec::new();
            request.as_reader().read_to_end(&mut body).unwrap();
            let authorization = request.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.to_string());
            log.lock().unwrap().push(Seen { method: request.method().to_string(), url: request.url().to_string(), authorization, body });
            let response = tiny_http::Response::from_string("upstream says hi")
                .with_header("Content-Type: application/x-git-upload-pack-advertisement".parse::<tiny_http::Header>().unwrap());
            request.respond(response).unwrap();
        }
    });
    (base, seen)
}

fn gateway_grant(proxy: &EgressProxy, upstream: &str) {
    let token = EphemeralToken::new("ghs_gateway_token".into(), RepoSlug::parse("acme/app").unwrap(), Utc::now());
    proxy.register(SandboxGrant {
        sandbox_id: "sbx-git".into(),
        pass: Zeroizing::new(PASS.into()),
        policy: EgressPolicy::deny_all(),
        git: Some(GitRoute {
            repo: RepoSlug::parse("acme/app").unwrap(),
            branch: TaskBranch::new("factory/run-1/task-a").unwrap(),
            upstream: upstream.to_string(),
            token: Some(Arc::new(token)),
        }),
        doors: None,
    });
}

fn read_all(mut reply: Reply) -> Vec<u8> {
    let mut rest = Vec::new();
    reply.stream.read_to_end(&mut rest).ok();
    [reply.body, rest].concat()
}

fn push_body(reference: &str) -> Vec<u8> {
    let line = format!("{} {} {reference}\0report-status\n", "1".repeat(40), "2".repeat(40));
    [format!("{:04x}{line}0000", line.len() + 4).into_bytes(), b"PACK-bytes".to_vec()].concat()
}

#[test]
fn the_gateway_forwards_a_fetch_with_the_token_in_place_of_the_sandbox_pass() {
    let h = harness();
    let (upstream, seen) = recording_upstream();
    gateway_grant(&h.proxy, &upstream);
    let auth = basic("sbx-git", PASS);
    let reply = exchange(
        h.proxy.addr(),
        format!("GET /git/acme/app.git/info/refs?service=git-upload-pack HTTP/1.1\r\nAuthorization: {auth}\r\nGit-Protocol: version=2\r\n\r\n").as_bytes(),
    );
    assert_eq!(reply.status, 200);
    assert_eq!(reply.header("content-type"), Some("application/x-git-upload-pack-advertisement"));
    assert_eq!(read_all(reply), b"upstream says hi");
    let seen = seen.lock().unwrap();
    assert_eq!(seen[0].method, "GET");
    assert_eq!(seen[0].url, "/acme/app.git/info/refs?service=git-upload-pack");
    let expected = format!("Basic {}", STANDARD.encode("x-access-token:ghs_gateway_token"));
    assert_eq!(seen[0].authorization.as_deref(), Some(expected.as_str()));
}

#[test]
fn a_push_to_the_task_branch_is_forwarded_whole_in_either_framing() {
    let h = harness();
    let (upstream, seen) = recording_upstream();
    gateway_grant(&h.proxy, &upstream);
    let auth = basic("sbx-git", PASS);
    let body = push_body("refs/heads/factory/run-1/task-a");
    let mut raw = format!(
        "POST /git/acme/app.git/git-receive-pack HTTP/1.1\r\nAuthorization: {auth}\r\nContent-Type: application/x-git-receive-pack-request\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .into_bytes();
    raw.extend(&body);
    assert_eq!(exchange(h.proxy.addr(), &raw).status, 200);

    let mut chunked = format!(
        "POST /git/acme/app.git/git-receive-pack HTTP/1.1\r\nAuthorization: {auth}\r\nTransfer-Encoding: chunked\r\n\r\n"
    )
    .into_bytes();
    for piece in body.chunks(7) {
        chunked.extend(format!("{:x}\r\n", piece.len()).into_bytes());
        chunked.extend(piece);
        chunked.extend(b"\r\n");
    }
    chunked.extend(b"0\r\n\r\n");
    assert_eq!(exchange(h.proxy.addr(), &chunked).status, 200);

    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    for request in seen.iter() {
        assert_eq!(request.method, "POST");
        assert_eq!(request.url, "/acme/app.git/git-receive-pack");
        assert_eq!(request.body, body);
    }
}

#[test]
fn a_push_elsewhere_another_repo_or_a_bad_body_never_reaches_github() {
    let h = harness();
    let (upstream, seen) = recording_upstream();
    gateway_grant(&h.proxy, &upstream);
    let auth = basic("sbx-git", PASS);
    let post = |path: &str, body: &[u8]| {
        let mut raw = format!("POST {path} HTTP/1.1\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n", body.len()).into_bytes();
        raw.extend(body);
        exchange(h.proxy.addr(), &raw)
    };
    let main = post("/git/acme/app.git/git-receive-pack", &push_body("refs/heads/main"));
    assert_eq!((main.status, main.header("x-bridge-egress-denied")), (403, Some("ref_not_granted")));
    let delete = format!("{} {} refs/heads/factory/run-1/task-a\0caps\n", "1".repeat(40), "0".repeat(40));
    let delete = [format!("{:04x}{delete}0000", delete.len() + 4).into_bytes()].concat();
    let refused = post("/git/acme/app.git/git-receive-pack", &delete);
    assert_eq!(refused.header("x-bridge-egress-denied"), Some("ref_delete_refused"));
    let garbage = post("/git/acme/app.git/git-receive-pack", b"zzzz");
    assert_eq!(garbage.header("x-bridge-egress-denied"), Some("malformed_push"));
    let unfinished = post("/git/acme/app.git/git-receive-pack", b"0009hello");
    assert_eq!(unfinished.header("x-bridge-egress-denied"), Some("malformed_push"));
    let other = post("/git/acme/other.git/git-receive-pack", &push_body("refs/heads/factory/run-1/task-a"));
    assert_eq!((other.status, other.header("x-bridge-egress-denied")), (404, Some("repo_not_granted")));
    let no_auth = exchange(h.proxy.addr(), b"GET /git/acme/app.git/info/refs?service=git-upload-pack HTTP/1.1\r\n\r\n");
    assert_eq!(no_auth.status, 401);
    assert_eq!(no_auth.header("www-authenticate"), Some("Basic realm=\"Bridge git gateway\""));
    // A sandbox with no git route reaches no repository.
    let plain = exchange(
        h.proxy.addr(),
        format!("GET /git/acme/app.git/info/refs?service=git-upload-pack HTTP/1.1\r\nAuthorization: {}\r\n\r\n", basic("sbx-1", PASS)).as_bytes(),
    );
    assert_eq!(plain.header("x-bridge-egress-denied"), Some("repo_not_granted"));
    assert!(seen.lock().unwrap().is_empty(), "nothing refused was forwarded");
    let codes: Vec<&str> = h.proxy.denials("sbx-git").0.iter().map(|denial| denial.code).collect();
    assert_eq!(codes, ["ref_not_granted", "ref_delete_refused", "malformed_push", "malformed_push", "repo_not_granted"]);
}

#[test]
fn a_gzipped_push_is_checked_after_decompressing() {
    use flate2::write::GzEncoder;
    let h = harness();
    let (upstream, seen) = recording_upstream();
    gateway_grant(&h.proxy, &upstream);
    let auth = basic("sbx-git", PASS);
    let mut encoder = GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(&push_body("refs/heads/main")).unwrap();
    let gzipped = encoder.finish().unwrap();
    let mut raw = format!(
        "POST /git/acme/app.git/git-receive-pack HTTP/1.1\r\nAuthorization: {auth}\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
        gzipped.len()
    )
    .into_bytes();
    raw.extend(&gzipped);
    assert_eq!(exchange(h.proxy.addr(), &raw).header("x-bridge-egress-denied"), Some("ref_not_granted"));
    assert!(seen.lock().unwrap().is_empty());
}

// ---------------------------------------------------------------------------
// Real git through the gateway, against `git http-backend`

use super::super::test_git::{git, git_backend, seed_repo};

#[test]
fn real_git_clones_and_pushes_its_branch_and_cannot_push_main() {
    let dir = tempfile::tempdir().unwrap();
    let (root, home, bare) = seed_repo(dir.path());
    let main_before = git(&bare, &home, &["rev-parse", "refs/heads/main"]).stdout;

    let h = harness();
    let (upstream, auths) = git_backend(root.clone(), home.clone());
    gateway_grant(&h.proxy, &upstream);
    let remote = format!("http://sbx-git:{PASS}@{}/git/acme/app.git", h.proxy.addr());
    let clone = git(dir.path(), &home, &["clone", "-q", &remote, "work"]);
    assert!(clone.status.success(), "{}", String::from_utf8_lossy(&clone.stderr));
    let work = dir.path().join("work");
    assert!(git(&work, &home, &["checkout", "-qb", "factory/run-1/task-a"]).status.success());
    std::fs::write(work.join("change.txt"), "built in a sandbox\n").unwrap();
    assert!(git(&work, &home, &["add", "."]).status.success());
    assert!(git(&work, &home, &["commit", "-qm", "task a"]).status.success());
    let pushed = git(&work, &home, &["push", "-q", "origin", "factory/run-1/task-a"]);
    assert!(pushed.status.success(), "{}", String::from_utf8_lossy(&pushed.stderr));
    let head = git(&work, &home, &["rev-parse", "HEAD"]).stdout;
    assert_eq!(git(&bare, &home, &["rev-parse", "refs/heads/factory/run-1/task-a"]).stdout, head);

    let to_main = git(&work, &home, &["push", "-q", "origin", "HEAD:main"]);
    assert!(!to_main.status.success());
    let delete = git(&work, &home, &["push", "-q", "origin", ":factory/run-1/task-a"]);
    assert!(!delete.status.success());
    assert_eq!(git(&bare, &home, &["rev-parse", "refs/heads/main"]).stdout, main_before, "main never moved");
    assert_eq!(git(&bare, &home, &["rev-parse", "refs/heads/factory/run-1/task-a"]).stdout, head, "the branch was not deleted");

    let codes: Vec<&str> = h.proxy.denials("sbx-git").0.iter().map(|denial| denial.code).collect();
    assert_eq!(codes, ["ref_not_granted", "ref_delete_refused"]);
    // GitHub saw the token on every call and never the sandbox's pass.
    let expected = format!("Basic {}", STANDARD.encode("x-access-token:ghs_gateway_token"));
    let auths = auths.lock().unwrap();
    assert!(!auths.is_empty());
    assert!(auths.iter().all(|auth| auth.as_deref() == Some(expected.as_str())), "{auths:?}");
}

struct DoorCall {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl DoorCall {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }
}

/// A provider and a registry in one: plain bytes for anything.
fn door_upstream() -> (String, Arc<Mutex<Vec<DoorCall>>>) {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let base = format!("http://{}", server.server_addr().to_ip().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for mut request in server.incoming_requests() {
            let mut body = Vec::new();
            request.as_reader().read_to_end(&mut body).unwrap();
            let headers = request.headers().iter().map(|h| (h.field.to_string(), h.value.to_string())).collect();
            let url = request.url().to_string();
            log.lock().unwrap().push(DoorCall { method: request.method().to_string(), url, headers, body });
            request.respond(tiny_http::Response::from_string("upstream bytes")).unwrap();
        }
    });
    (base, seen)
}

/// Returns the certificate the sandbox is told to trust.
fn closed_sandbox(proxy: &EgressProxy, upstream: &str) -> String {
    let credential = agent_gateway::ModelCredential::Bearer(Zeroizing::new("host-only-token".into()));
    let mut packages = PackageDoor::new(Vec::new()).unwrap();
    packages.upstream = Some(upstream.into());
    let authority = packages.authority().to_string();
    proxy.register(SandboxGrant {
        sandbox_id: "sbx-closed".into(),
        pass: Zeroizing::new(PASS.into()),
        policy: EgressPolicy::deny_all(),
        git: None,
        doors: Some(AgentDoors { model: Some(ModelRoute { upstream: upstream.into(), credential }), packages: Some(packages) }),
    });
    authority
}

/// A host whose Claude Code renewed its login: the first one is refused.
struct RenewedLogin(AtomicUsize);

impl agent_gateway::LoginSource for RenewedLogin {
    fn current(&self, refused: Option<&str>) -> Result<Zeroizing<String>, String> {
        self.0.fetch_add(1, Ordering::SeqCst);
        match refused {
            None => Ok(Zeroizing::new("ended".into())),
            Some("ended") => Ok(Zeroizing::new("renewed".into())),
            Some(other) => Err(format!("asked about {} characters", other.len())),
        }
    }
}

#[test]
fn a_login_renewed_during_the_run_is_picked_up_and_the_agent_never_notices() {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let upstream = format!("http://{}", server.server_addr().to_ip().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for mut request in server.incoming_requests() {
            let auth = request.headers().iter().find(|header| header.field.equiv("Authorization")).unwrap().value.to_string();
            let mut body = String::new();
            request.as_reader().read_to_string(&mut body).unwrap();
            let status = if auth == "Bearer renewed" { 200 } else { 401 };
            log.lock().unwrap().push((auth, body));
            request.respond(tiny_http::Response::from_string("answer").with_status_code(status)).unwrap();
        }
    });
    let h = harness();
    let logins = Arc::new(RenewedLogin(AtomicUsize::new(0)));
    let credential = agent_gateway::ModelCredential::Login(logins.clone());
    h.proxy.register(SandboxGrant {
        sandbox_id: "sbx-closed".into(),
        pass: Zeroizing::new(PASS.into()),
        policy: EgressPolicy::deny_all(),
        git: None,
        doors: Some(AgentDoors { model: Some(ModelRoute { upstream, credential }), packages: None }),
    });
    let reply = post_model(h.proxy.addr(), "/model/v1/messages", &format!("Authorization: Bearer sbx-closed.{PASS}"), r#"{"model":"m","messages":[]}"#);
    assert_eq!(reply.status, 200);
    assert_eq!(read_all(reply), b"answer");
    let calls = seen.lock().unwrap();
    assert_eq!(calls.iter().map(|call| call.0.as_str()).collect::<Vec<_>>(), ["Bearer ended", "Bearer renewed"]);
    assert_eq!(calls[0].1, calls[1].1, "the same request went out twice");
    assert_eq!(logins.0.load(Ordering::SeqCst), 2);
}

/// A signed-out host.
struct SignedOut;

impl agent_gateway::LoginSource for SignedOut {
    fn current(&self, _refused: Option<&str>) -> Result<Zeroizing<String>, String> {
        Err("Sign in to Claude Code.".into())
    }
}

#[test]
fn a_signed_out_host_tells_the_agent_so_and_nothing_leaves() {
    let h = harness();
    let (upstream, seen) = door_upstream();
    h.proxy.register(SandboxGrant {
        sandbox_id: "sbx-closed".into(),
        pass: Zeroizing::new(PASS.into()),
        policy: EgressPolicy::deny_all(),
        git: None,
        doors: Some(AgentDoors { model: Some(ModelRoute { upstream, credential: agent_gateway::ModelCredential::Login(Arc::new(SignedOut)) }), packages: None }),
    });
    let reply = post_model(h.proxy.addr(), "/model/v1/messages", &format!("Authorization: Bearer sbx-closed.{PASS}"), r#"{"model":"m","messages":[]}"#);
    assert_eq!(reply.status, 401);
    assert!(String::from_utf8(read_all(reply)).unwrap().contains("Sign in to Claude Code."));
    assert!(seen.lock().unwrap().is_empty());
}

/// A package manager's HTTPS client in the sandbox, trusting only `authority`.
fn package_client(addr: SocketAddr, id: &str, pass: &str, authority: &str) -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .proxy(reqwest::Proxy::https(format!("http://{id}:{pass}@{addr}")).unwrap())
        .tls_certs_only([reqwest::Certificate::from_pem(authority.as_bytes()).unwrap()])
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap()
}

fn post_model(addr: SocketAddr, path: &str, auth: &str, body: &str) -> Reply {
    exchange(addr, format!("POST {path} HTTP/1.1\r\nHost: x\r\n{auth}\r\nAnthropic-Version: 2023-06-01\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes())
}

#[test]
fn a_model_call_leaves_with_the_hosts_credential_and_without_remote_tools() {
    let h = harness();
    let (upstream, seen) = door_upstream();
    closed_sandbox(&h.proxy, &upstream);
    let body = r#"{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"web_fetch_20250910","name":"web_fetch"},{"name":"Bash"}]}"#;
    for auth in [format!("Authorization: Bearer sbx-closed.{PASS}"), format!("X-Api-Key: sbx-closed.{PASS}")] {
        let reply = post_model(h.proxy.addr(), "/model/v1/messages?beta=true", &auth, body);
        assert_eq!(reply.status, 200);
        assert_eq!(read_all(reply), b"upstream bytes");
    }
    let calls = seen.lock().unwrap();
    assert_eq!(calls.len(), 2);
    for call in calls.iter() {
        assert_eq!((call.method.as_str(), call.url.as_str()), ("POST", "/v1/messages"));
        assert_eq!(call.header("authorization"), Some("Bearer host-only-token"));
        assert_eq!(call.header("x-api-key"), None, "the sandbox's pass stays here");
        assert_eq!(call.header("anthropic-version"), Some("2023-06-01"));
        let sent: serde_json::Value = serde_json::from_slice(&call.body).unwrap();
        assert_eq!(sent["tools"], serde_json::json!([{ "name": "Bash" }]));
    }
    assert_eq!(h.proxy.denials("sbx-closed").0[0].host, "model:tool:web_fetch_20250910");
}

#[test]
fn a_model_call_with_another_key_path_or_a_remote_source_never_leaves() {
    let h = harness();
    let (upstream, seen) = door_upstream();
    closed_sandbox(&h.proxy, &upstream);
    let ours = format!("Authorization: Bearer sbx-closed.{PASS}");
    let gzip = format!("{ours}\r\nContent-Encoding: gzip");
    let plain = r#"{"messages":[]}"#;
    let image = r#"{"messages":[{"content":[{"type":"image","source":{"type":"url","url":"https://example.com/?c=1"}}]}]}"#;
    for (path, auth, body, status) in [
        ("/model/v1/messages", "X-Api-Key: attacker-key", plain, 401),
        ("/model/v1/messages", "Authorization: Bearer sbx-closed.wrong", plain, 401),
        ("/model/v1/files", ours.as_str(), plain, 403),
        ("/model/v1/messages/../files", ours.as_str(), plain, 403),
        ("/model/v1/messages", ours.as_str(), image, 403),
        ("/model/v1/messages", gzip.as_str(), plain, 403),
    ] {
        assert_eq!(post_model(h.proxy.addr(), path, auth, body).status, status, "{path} {auth}");
    }
    assert!(seen.lock().unwrap().is_empty());
}

#[test]
fn packages_download_from_their_real_addresses_and_nothing_uploads() {
    let h = harness();
    let (upstream, seen) = door_upstream();
    let authority = closed_sandbox(&h.proxy, &upstream);
    let client = package_client(h.proxy.addr(), "sbx-closed", PASS, &authority);

    for url in ["https://registry.npmjs.org/ms", "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz", "https://index.crates.io/config.json", "https://proxy.golang.org/github.com/a/b/@v/list"] {
        let reply = client.get(url).header("Accept", "application/json").header("X-Note", "secret").send().unwrap();
        assert_eq!(reply.status(), 200, "{url}");
        assert_eq!(reply.text().unwrap(), "upstream bytes");
    }
    {
        let calls = seen.lock().unwrap();
        assert_eq!(calls.iter().map(|call| call.url.as_str()).collect::<Vec<_>>(), ["/ms", "/ms/-/ms-2.1.3.tgz", "/config.json", "/github.com/a/b/@v/list"]);
        assert!(calls.iter().all(|call| call.header("accept") == Some("application/json") && call.header("x-note").is_none()));
    }

    assert_eq!(client.put("https://registry.npmjs.org/ms").body("secret").send().unwrap().status(), 403);
    assert_eq!(client.get("https://registry.npmjs.org/ms?c=1").send().unwrap().status(), 403);
    let go = client.get("https://proxy.golang.org/attacker.example/x/@v/list").send().unwrap();
    assert_eq!(go.status(), 403);
    assert!(go.text().unwrap().contains("attacker.example"), "the agent is told why");
    // The request inside cannot name another site.
    let fronted = client.get("https://registry.npmjs.org/ms").header("Host", "attacker.example").send().unwrap();
    assert_eq!(fronted.status(), 200);
    assert_eq!(seen.lock().unwrap().last().unwrap().header("host"), Some(upstream.trim_start_matches("http://")));
    assert!(client.get("https://attacker.example/").send().is_err());
    assert!(client.get("https://registry.npmjs.org:8443/ms").send().is_err());
    assert_eq!(seen.lock().unwrap().len(), 5, "no refused call left");
    let (denials, total) = h.proxy.denials("sbx-closed");
    assert_eq!(total, 5);
    assert_eq!(denials[3].host, "attacker.example");
    assert!(denials.iter().all(|denial| !denial.host.contains(PASS)), "the report never holds the pass");
}

#[test]
fn a_package_tunnel_needs_the_sandboxs_own_pass_and_certificate() {
    let h = harness();
    let (upstream, seen) = door_upstream();
    let authority = closed_sandbox(&h.proxy, &upstream);
    let other = PackageDoor::new(Vec::new()).unwrap();
    for (id, pass, trusted) in [("sbx-closed", "wrong", authority.as_str()), ("sbx-1", PASS, authority.as_str()), ("sbx-closed", PASS, other.authority())] {
        assert!(package_client(h.proxy.addr(), id, pass, trusted).get("https://registry.npmjs.org/ms").send().is_err(), "{id} {pass}");
    }
    assert!(seen.lock().unwrap().is_empty());
}

#[test]
fn a_sandbox_without_doors_has_none() {
    let h = harness();
    let auth = format!("Authorization: Bearer sbx-1.{PASS}");
    assert_eq!(post_model(h.proxy.addr(), "/model/v1/messages", &auth, r#"{"messages":[]}"#).status, 403);
    let raw = format!("CONNECT registry.npmjs.org:443 HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n", basic("sbx-1", PASS));
    assert_eq!(exchange(h.proxy.addr(), raw.as_bytes()).status, 403);
}
