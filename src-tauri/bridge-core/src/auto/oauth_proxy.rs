//! Host-side OAuth token manager and refreshing reverse proxy for unattended
//! Auto sandbox runs.
//!
//! Long-running sandbox sessions can outlive short-lived OAuth access tokens.
//! The guest only ever receives an opaque per-run placeholder token; the host
//! resolves, proactively refreshes (within [`REFRESH_MARGIN`]), and reactively
//! refreshes (once on HTTP `401`) the real access token without ever exposing
//! either the access token or the refresh token inside the sandbox.

use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use chrono::{DateTime, Utc};
use zeroize::Zeroizing;

/// Refresh an access token proactively when fewer than this many seconds
/// remain before its `expires_at` timestamp.
pub const REFRESH_MARGIN: Duration = Duration::from_secs(120);
/// Maximum HTTP request head bytes accepted by [`RefreshingSecretProxy`].
pub const MAX_PROXY_HEAD_BYTES: usize = 32 * 1024;
/// Maximum HTTP request body bytes buffered for potential single `401` retry.
pub const MAX_PROXY_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Poll interval while waiting for connections or proxy shutdown.
const ACCEPT_POLL: Duration = Duration::from_millis(50);

/// One host-side OAuth access/refresh token pair.
#[derive(Clone)]
pub struct OAuthTokenState {
    pub access_token: Zeroizing<String>,
    pub refresh_token: Option<Zeroizing<String>>,
    pub expires_at: Option<DateTime<Utc>>,
}

impl std::fmt::Debug for OAuthTokenState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthTokenState")
            .field("access_token", &"[REDACTED]")
            .field("has_refresh_token", &self.refresh_token.is_some())
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

impl OAuthTokenState {
    /// True when `expires_at` is set and falls within `margin` of `now`.
    pub fn needs_refresh(&self, now: DateTime<Utc>, margin: Duration) -> bool {
        let Some(exp) = self.expires_at else {
            return false;
        };
        let Ok(delta) = chrono::Duration::from_std(margin) else {
            return true;
        };
        exp <= now + delta
    }
}

/// Host-side mechanism that obtains a fresh access token using `refresh_token`.
pub trait OAuthTokenSource: Send + Sync {
    fn refresh(&self, refresh_token: &str) -> Result<OAuthTokenState, String>;
}

/// Standard RFC 6749 `grant_type=refresh_token` form/JSON refresher.
pub struct FormOAuthRefresher {
    pub token_url: String,
    pub client_id: Option<String>,
    pub timeout: Duration,
}

impl OAuthTokenSource for FormOAuthRefresher {
    fn refresh(&self, refresh_token: &str) -> Result<OAuthTokenState, String> {
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(self.timeout.min(Duration::from_secs(10)))
            .timeout(self.timeout)
            .build()
            .map_err(|err| format!("build refresh client: {err}"))?;
        let mut form = vec![
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ];
        if let Some(cid) = self.client_id.as_deref() {
            form.push(("client_id", cid));
        }
        let encoded = encode_form_pairs(&form);
        let resp = client
            .post(&self.token_url)
            .header("content-type", "application/x-www-form-urlencoded")
            .body(encoded)
            .send()
            .map_err(|err| format!("oauth refresh request failed: {err}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("oauth refresh rejected ({status})"));
        }
        let body: serde_json::Value = resp
            .json()
            .map_err(|err| format!("parse oauth refresh json: {err}"))?;
        let access = body
            .get("access_token")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "oauth refresh response missing access_token".to_string())?;
        let rotated_refresh = body
            .get("refresh_token")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|s| Zeroizing::new(s.to_string()))
            .or_else(|| Some(Zeroizing::new(refresh_token.to_string())));
        let expires_at = body
            .get("expires_in")
            .and_then(serde_json::Value::as_i64)
            .filter(|secs| *secs > 0)
            .map(|secs| Utc::now() + chrono::Duration::seconds(secs));
        Ok(OAuthTokenState {
            access_token: Zeroizing::new(access.to_string()),
            refresh_token: rotated_refresh,
            expires_at,
        })
    }
}

fn encode_form_pairs(pairs: &[(&str, &str)]) -> String {
    let mut out = String::new();
    for (idx, (key, value)) in pairs.iter().enumerate() {
        if idx > 0 {
            out.push('&');
        }
        push_form_component(&mut out, key);
        out.push('=');
        push_form_component(&mut out, value);
    }
    out
}

fn push_form_component(out: &mut String, raw: &str) {
    for &byte in raw.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => {
                out.push(char::from(byte));
            }
            b' ' => out.push('+'),
            other => {
                use std::fmt::Write as _;
                write!(out, "%{other:02X}").ok();
            }
        }
    }
}

/// Thread-safe, single-flight holder for one OAuth credential that refreshes
/// proactively before expiry and on demand after an upstream `401`.
pub struct OAuthTokenManager {
    state: Mutex<OAuthTokenState>,
    refresher: Option<Arc<dyn OAuthTokenSource>>,
    margin: Duration,
}

impl OAuthTokenManager {
    pub fn new(
        initial: OAuthTokenState,
        refresher: Option<Arc<dyn OAuthTokenSource>>,
    ) -> Self {
        Self::with_margin(initial, refresher, REFRESH_MARGIN)
    }

    pub fn with_margin(
        initial: OAuthTokenState,
        refresher: Option<Arc<dyn OAuthTokenSource>>,
        margin: Duration,
    ) -> Self {
        Self {
            state: Mutex::new(initial),
            refresher,
            margin,
        }
    }

    /// Returns a valid access token, refreshing first if expiring within margin.
    pub fn current_token(&self) -> Result<Zeroizing<String>, String> {
        self.current_token_at(Utc::now())
    }

    /// Like [`Self::current_token`] with an explicit clock for deterministic tests.
    pub fn current_token_at(&self, now: DateTime<Utc>) -> Result<Zeroizing<String>, String> {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.needs_refresh(now, self.margin) {
            self.refresh_locked(&mut guard)?;
        }
        Ok(guard.access_token.clone())
    }

    /// Forces a refresh when `failed_token` is still the active token. If
    /// another caller already rotated it, returns the new token without calling
    /// the refresh endpoint twice.
    pub fn refresh_after_unauthorized(
        &self,
        failed_token: &str,
    ) -> Result<Option<Zeroizing<String>>, String> {
        let mut guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.access_token.as_str() != failed_token {
            return Ok(Some(guard.access_token.clone()));
        }
        if self.refresher.is_none() || guard.refresh_token.is_none() {
            return Ok(None);
        }
        self.refresh_locked(&mut guard)?;
        Ok(Some(guard.access_token.clone()))
    }

    /// Snapshot all currently known secret strings for scrubbing.
    pub fn sensitive_values(&self) -> Vec<Zeroizing<String>> {
        let guard = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let mut out = vec![guard.access_token.clone()];
        if let Some(rt) = &guard.refresh_token {
            if !rt.is_empty() {
                out.push(rt.clone());
            }
        }
        out
    }

    fn refresh_locked(&self, guard: &mut OAuthTokenState) -> Result<(), String> {
        let Some(refresher) = &self.refresher else {
            return Ok(());
        };
        let Some(refresh_token) = guard
            .refresh_token
            .as_ref()
            .filter(|s| !s.is_empty())
            .map(|s| s.as_str().to_string())
        else {
            return Ok(());
        };
        let mut next = refresher.refresh(&refresh_token)?;
        if next.refresh_token.is_none() {
            next.refresh_token = Some(Zeroizing::new(refresh_token));
        }
        *guard = next;
        Ok(())
    }
}

/// One route bound in [`RefreshingSecretProxy`].
pub struct ProxySecretRoute {
    /// Opaque placeholder string held by the guest (never the real token).
    pub placeholder: String,
    /// Allowed upstream base URL (for example `https://api.anthropic.com`).
    pub upstream_base: String,
    /// Host token manager performing proactive and 401 refresh.
    pub manager: Arc<OAuthTokenManager>,
}

struct ProxyState {
    routes: HashMap<String, ProxySecretRoute>,
    client: reqwest::blocking::Client,
}

/// Lightweight loopback HTTP reverse proxy that swaps a per-run placeholder in
/// request headers for a live, auto-refreshed OAuth access token and scrubs any
/// echoed secret from upstream responses.
///
/// Request format: `<METHOD> /<route_id>/<upstream_path> HTTP/1.1`
pub struct RefreshingSecretProxy {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl RefreshingSecretProxy {
    pub fn start(
        bind_addr: SocketAddr,
        routes: HashMap<String, ProxySecretRoute>,
        upstream_timeout: Duration,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind(bind_addr)
            .map_err(|err| format!("bind oauth proxy {bind_addr}: {err}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|err| format!("set proxy nonblocking: {err}"))?;
        let addr = listener
            .local_addr()
            .map_err(|err| format!("proxy local addr: {err}"))?;
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(upstream_timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|err| format!("build proxy client: {err}"))?;
        let state = Arc::new(ProxyState { routes, client });
        let stop = Arc::new(AtomicBool::new(false));
        let stop_loop = Arc::clone(&stop);
        let handle = std::thread::Builder::new()
            .name("bridge-auto-oauth-proxy".into())
            .spawn(move || accept_loop(listener, state, stop_loop))
            .map_err(|err| format!("spawn oauth proxy thread: {err}"))?;
        Ok(Self {
            addr,
            stop,
            handle: Some(handle),
        })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Base URL for a given `route_id` on this listener.
    pub fn route_url(&self, route_id: &str) -> String {
        format!("http://{}/{}", self.addr, route_id)
    }
}

impl Drop for RefreshingSecretProxy {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            handle.join().ok();
        }
    }
}

fn accept_loop(listener: TcpListener, state: Arc<ProxyState>, stop: Arc<AtomicBool>) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                let st = Arc::clone(&state);
                std::thread::Builder::new()
                    .name("bridge-auto-oauth-conn".into())
                    .spawn(move || {
                        handle_connection(stream, &st).ok();
                    })
                    .ok();
            }
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(ACCEPT_POLL);
            }
            Err(_) => break,
        }
    }
}

struct ParsedRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn read_http_request(stream: &TcpStream) -> Result<ParsedRequest, (u16, &'static str)> {
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    let n = reader
        .read_line(&mut request_line)
        .map_err(|_| (400, "invalid request"))?;
    if n == 0 || n > MAX_PROXY_HEAD_BYTES {
        return Err((400, "empty or oversized request line"));
    }
    let mut parts = request_line.trim_end_matches(['\r', '\n']).split_whitespace();
    let method = parts.next().ok_or((400, "missing method"))?.to_string();
    let target = parts.next().ok_or((400, "missing target"))?.to_string();
    let _version = parts.next().ok_or((400, "missing version"))?;

    let mut head_bytes = n;
    let mut headers = Vec::new();
    let mut content_length: usize = 0;
    loop {
        let mut line = String::new();
        let read = reader
            .read_line(&mut line)
            .map_err(|_| (400, "header read failed"))?;
        if read == 0 {
            break;
        }
        head_bytes += read;
        if head_bytes > MAX_PROXY_HEAD_BYTES {
            return Err((431, "request headers too large"));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        let Some((name, value)) = trimmed.split_once(':') else {
            return Err((400, "malformed header"));
        };
        let name = name.trim().to_string();
        let value = value.trim().to_string();
        if name.eq_ignore_ascii_case("content-length") {
            content_length = value.parse::<usize>().map_err(|_| (400, "bad content-length"))?;
            if content_length > MAX_PROXY_BODY_BYTES {
                return Err((413, "request body too large"));
            }
        }
        headers.push((name, value));
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader
            .read_exact(&mut body)
            .map_err(|_| (400, "truncated request body"))?;
    }
    Ok(ParsedRequest {
        method,
        target,
        headers,
        body,
    })
}

fn handle_connection(mut stream: TcpStream, state: &ProxyState) -> io::Result<()> {
    stream.set_nonblocking(false).ok();
    stream.set_read_timeout(Some(Duration::from_secs(30))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(30))).ok();

    let req = match read_http_request(&stream) {
        Ok(req) => req,
        Err((code, msg)) => return write_error(&mut stream, code, msg),
    };
    let trimmed = req.target.strip_prefix('/').unwrap_or(&req.target);
    let (route_id, rest) = match trimmed.split_once('/') {
        Some((id, tail)) => (id, format!("/{tail}")),
        None => (trimmed, "/".to_string()),
    };
    let Some(route) = state.routes.get(route_id) else {
        return write_error(&mut stream, 404, "unknown proxy route");
    };
    let has_placeholder = req
        .headers
        .iter()
        .any(|(_, val)| val.contains(route.placeholder.as_str()));
    if !has_placeholder {
        return write_error(&mut stream, 403, "missing placeholder credential");
    }

    let method = match reqwest::Method::from_bytes(req.method.as_bytes()) {
        Ok(m) => m,
        Err(_) => return write_error(&mut stream, 405, "invalid method"),
    };
    let upstream_url = format!("{}{}", route.upstream_base.trim_end_matches('/'), rest);
    let initial_token = match route.manager.current_token() {
        Ok(tok) => tok,
        Err(_) => return write_error(&mut stream, 502, "oauth token refresh failed"),
    };

    let mut used_tokens = vec![initial_token.clone()];
    let mut resp = match forward_once(&state.client, &method, &upstream_url, &req, &route.placeholder, &initial_token) {
        Ok(r) => r,
        Err(_) => return write_error(&mut stream, 502, "upstream request failed"),
    };

    if resp.status().as_u16() == 401 {
        if let Ok(Some(fresh)) = route.manager.refresh_after_unauthorized(&initial_token) {
            used_tokens.push(fresh.clone());
            resp = match forward_once(&state.client, &method, &upstream_url, &req, &route.placeholder, &fresh) {
                Ok(r) => r,
                Err(_) => return write_error(&mut stream, 502, "upstream retry failed"),
            };
        }
    }

    used_tokens.extend(route.manager.sensitive_values());
    write_upstream_response(&mut stream, resp, &route.placeholder, &used_tokens)
}

fn forward_once(
    client: &reqwest::blocking::Client,
    method: &reqwest::Method,
    url: &str,
    req: &ParsedRequest,
    placeholder: &str,
    real_token: &str,
) -> Result<reqwest::blocking::Response, reqwest::Error> {
    let mut builder = client.request(method.clone(), url);
    for (name, value) in &req.headers {
        if name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("transfer-encoding")
        {
            continue;
        }
        let replaced = if value.contains(placeholder) {
            value.replace(placeholder, real_token)
        } else {
            value.clone()
        };
        builder = builder.header(name.as_str(), replaced);
    }
    if !req.body.is_empty() {
        builder = builder.body(req.body.clone());
    }
    builder.send()
}

fn scrub_bytes(input: &[u8], placeholder: &str, secrets: &[Zeroizing<String>]) -> Vec<u8> {
    let mut out = input.to_vec();
    for secret in secrets {
        let needle = secret.as_bytes();
        if needle.is_empty() {
            continue;
        }
        out = replace_subslice(&out, needle, placeholder.as_bytes());
    }
    out
}

fn replace_subslice(haystack: &[u8], needle: &[u8], replacement: &[u8]) -> Vec<u8> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return haystack.to_vec();
    }
    let mut result = Vec::with_capacity(haystack.len());
    let mut i = 0;
    while i <= haystack.len() - needle.len() {
        if &haystack[i..i + needle.len()] == needle {
            result.extend_from_slice(replacement);
            i += needle.len();
        } else {
            result.push(haystack[i]);
            i += 1;
        }
    }
    result.extend_from_slice(&haystack[i..]);
    result
}

fn write_upstream_response(
    stream: &mut TcpStream,
    resp: reqwest::blocking::Response,
    placeholder: &str,
    secrets: &[Zeroizing<String>],
) -> io::Result<()> {
    let status = resp.status();
    let headers = resp.headers().clone();
    let raw_body = resp.bytes().map(|b| b.to_vec()).unwrap_or_default();
    let body = scrub_bytes(&raw_body, placeholder, secrets);

    write!(
        stream,
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("OK")
    )?;
    for (name, value) in &headers {
        let key = name.as_str();
        if key.eq_ignore_ascii_case("content-length")
            || key.eq_ignore_ascii_case("transfer-encoding")
            || key.eq_ignore_ascii_case("connection")
        {
            continue;
        }
        let cleaned = scrub_bytes(value.as_bytes(), placeholder, secrets);
        let cleaned_str = String::from_utf8_lossy(&cleaned);
        write!(stream, "{key}: {cleaned_str}\r\n")?;
    }
    write!(stream, "content-length: {}\r\nconnection: close\r\n\r\n", body.len())?;
    stream.write_all(&body)?;
    stream.flush()
}

fn write_error(stream: &mut TcpStream, code: u16, msg: &str) -> io::Result<()> {
    let body = msg.as_bytes();
    write!(
        stream,
        "HTTP/1.1 {code} Error\r\ncontent-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    )?;
    stream.write_all(body)?;
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct CountingRefresher {
        calls: AtomicUsize,
        next_access: String,
        next_refresh: Option<String>,
        ttl_secs: i64,
    }

    impl OAuthTokenSource for CountingRefresher {
        fn refresh(&self, _refresh_token: &str) -> Result<OAuthTokenState, String> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(OAuthTokenState {
                access_token: Zeroizing::new(format!("{}-{n}", self.next_access)),
                refresh_token: self
                    .next_refresh
                    .as_ref()
                    .map(|r| Zeroizing::new(format!("{r}-{n}"))),
                expires_at: Some(Utc::now() + chrono::Duration::seconds(self.ttl_secs)),
            })
        }
    }

    #[test]
    fn token_manager_refreshes_proactively_and_dedups_concurrent_401() {
        let refresher = Arc::new(CountingRefresher {
            calls: AtomicUsize::new(0),
            next_access: "fresh-access".into(),
            next_refresh: Some("fresh-refresh".into()),
            ttl_secs: 3600,
        });
        let expiring = OAuthTokenState {
            access_token: Zeroizing::new("old-access".into()),
            refresh_token: Some(Zeroizing::new("old-refresh".into())),
            expires_at: Some(Utc::now() + chrono::Duration::seconds(30)),
        };
        let mgr = OAuthTokenManager::new(expiring, Some(refresher.clone()));

        let tok1 = mgr.current_token().unwrap();
        assert_eq!(tok1.as_str(), "fresh-access-1");
        assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);

        // Subsequent read inside TTL reuses cached token.
        let tok2 = mgr.current_token().unwrap();
        assert_eq!(tok2.as_str(), "fresh-access-1");
        assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);

        // Unauthorized with stale token returns the already-rotated token without re-refreshing.
        let dedup = mgr.refresh_after_unauthorized("old-access").unwrap();
        assert_eq!(dedup.as_deref().map(String::as_str), Some("fresh-access-1"));
        assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);

        // Unauthorized with current token triggers one refresh.
        let rotated = mgr.refresh_after_unauthorized("fresh-access-1").unwrap();
        assert_eq!(rotated.as_deref().map(String::as_str), Some("fresh-access-2"));
        assert_eq!(refresher.calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn refreshing_proxy_retries_once_on_401_and_scrubs_echoed_tokens() {
        let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let seen_auth = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = Arc::clone(&seen_auth);

        let server = std::thread::spawn(move || {
            for attempt in 0..2 {
                let (mut sock, _) = upstream.accept().unwrap();
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).unwrap_or(0);
                let text = String::from_utf8_lossy(&buf[..n]);
                let auth = text
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                    .unwrap_or("")
                    .to_string();
                seen_clone.lock().unwrap().push(auth.clone());
                if attempt == 0 {
                    let body = "expired tok: real-tok-initial";
                    write!(
                        sock,
                        "HTTP/1.1 401 Unauthorized\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .ok();
                } else {
                    let body = "ok echoed real-tok-rotated-1 and ref-rotated-1";
                    write!(
                        sock,
                        "HTTP/1.1 200 OK\r\nx-echo: real-tok-rotated-1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .ok();
                }
            }
        });

        let refresher = Arc::new(CountingRefresher {
            calls: AtomicUsize::new(0),
            next_access: "real-tok-rotated".into(),
            next_refresh: Some("ref-rotated".into()),
            ttl_secs: 3600,
        });
        let manager = Arc::new(OAuthTokenManager::new(
            OAuthTokenState {
                access_token: Zeroizing::new("real-tok-initial".into()),
                refresh_token: Some(Zeroizing::new("ref-initial".into())),
                expires_at: Some(Utc::now() + chrono::Duration::seconds(3600)),
            },
            Some(refresher.clone()),
        ));

        let placeholder = "bridge-oauth-ph-unit-test";
        let mut routes = HashMap::new();
        routes.insert(
            "anthropic".into(),
            ProxySecretRoute {
                placeholder: placeholder.into(),
                upstream_base: format!("http://{upstream_addr}"),
                manager,
            },
        );
        let proxy = RefreshingSecretProxy::start(
            "127.0.0.1:0".parse().unwrap(),
            routes,
            Duration::from_secs(5),
        )
        .unwrap();

        let client = reqwest::blocking::Client::new();
        // Requests missing placeholder are refused without touching upstream.
        let refused = client
            .get(format!("{}/v1/messages", proxy.route_url("anthropic")))
            .send()
            .unwrap();
        assert_eq!(refused.status().as_u16(), 403);

        // Request with placeholder hits upstream, refreshes on 401, retries, and scrubs echoes.
        let resp = client
            .post(format!("{}/v1/messages", proxy.route_url("anthropic")))
            .header("Authorization", format!("Bearer {placeholder}"))
            .body("{\"ping\":true}")
            .send()
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        let echo_hdr = resp
            .headers()
            .get("x-echo")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let body = resp.text().unwrap();
        assert_eq!(echo_hdr, placeholder);
        assert!(!body.contains("real-tok-rotated-1"), "access token leaked: {body}");
        assert!(!body.contains("ref-rotated-1"), "refresh token leaked: {body}");
        assert!(body.contains(placeholder));

        server.join().unwrap();
        let auths = seen_auth.lock().unwrap();
        assert_eq!(auths.len(), 2);
        assert!(auths[0].contains("real-tok-initial"));
        assert!(auths[1].contains("real-tok-rotated-1"));
        assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);
    }
}
