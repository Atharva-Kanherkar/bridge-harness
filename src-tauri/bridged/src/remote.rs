//! The optional remote transport: JSON-RPC over WebSocket text messages.
//!
//! Off unless the operator passes `--listen`. It speaks exactly the contract
//! the Unix socket speaks — the same handshake gate, token, limits, dispatch
//! and event forwarding — through the [`FrameSource`]/[`FrameSink`] seam in
//! [`crate::server`]. What this module adds is only what a network listener
//! needs that a mode-0600 socket does not:
//!
//! - **Origin rules.** A WebSocket upgrade that carries an `Origin` header is
//!   refused (403) unless that exact origin is on the allowlist; there is no
//!   wildcard. A request with no `Origin` is not a browser (browsers always
//!   send one), so it is left to the token.
//! - **Loopback by default.** The listener is plaintext, so binding anything
//!   but a loopback address needs an explicit opt-in, meant for a TLS
//!   terminator or tunnel in front of it.
//! - **Frame mapping.** One JSON-RPC frame is one text message; there is no
//!   newline framing. Binary messages and oversized messages end the
//!   connection.

use crate::server::{
    admit, handle_connection, overloaded_response, spawn_connection, Frame, FrameSink, FrameSource,
    Principal,
};
use crate::shutdown::Wait;
use crate::{Daemon, DaemonState, StartupError, MAX_FRAME_BYTES};
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::fd::AsFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::{header, StatusCode};
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{Error as WsError, Message, WebSocket};

/// How often a blocked read or write wakes so shutdown and close flags are
/// observed.
pub(crate) const POLL_INTERVAL: Duration = Duration::from_millis(100);

/// How long a signed-in connection's read may hold the socket lock when
/// nothing has arrived. Every send needs that lock; the waiting itself is done
/// without it, in [`wait_for_message`].
pub(crate) const READ_HOLD: Duration = Duration::from_millis(1);

/// Tight bound for a best-effort WebSocket Close frame when tearing down an
/// uncontended connection.
pub(crate) const CLOSE_FRAME_TIMEOUT: Duration = Duration::from_millis(50);

/// What the operator asked for with `--listen`, validated.
#[derive(Debug, Clone)]
pub struct RemoteConfig {
    addr: SocketAddr,
    allowed_origins: Vec<String>,
}

impl RemoteConfig {
    /// Validate a listen request. Rejects a wildcard or malformed origin, and a
    /// non-loopback address unless `allow_non_loopback` is set.
    pub fn new(
        addr: SocketAddr,
        allowed_origins: Vec<String>,
        allow_non_loopback: bool,
    ) -> Result<RemoteConfig, String> {
        if !addr.ip().is_loopback() && !allow_non_loopback {
            return Err(format!(
                "--listen {addr} is not a loopback address; the listener is plaintext, so \
                 binding it beyond loopback needs --allow-remote-bind (put TLS or a tunnel in \
                 front of it)"
            ));
        }
        let allowed_origins = allowed_origins
            .iter()
            .map(|origin| normalize_origin(origin))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(RemoteConfig { addr, allowed_origins })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }
}

/// `scheme://host[:port]`, lowercased, no path and no wildcard.
fn normalize_origin(origin: &str) -> Result<String, String> {
    let trimmed = origin.trim().trim_end_matches('/').to_ascii_lowercase();
    let valid = trimmed
        .split_once("://")
        .is_some_and(|(scheme, host)| {
            !scheme.is_empty()
                && !host.is_empty()
                && !host.contains(['/', '*', ' '])
                && !scheme.contains('*')
        });
    if valid {
        Ok(trimmed)
    } else {
        Err(format!(
            "--allowed-origin {origin:?} must be an exact origin like https://app.example.com \
             (no wildcard, no path)"
        ))
    }
}

/// A bound remote listener, ready for [`crate::serve_with_remote`].
pub struct RemoteListener {
    listener: TcpListener,
    allowed_origins: Arc<Vec<String>>,
}

impl RemoteListener {
    /// The address actually bound (useful when the config asked for port 0).
    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.listener.local_addr()
    }
}

impl Daemon {
    /// Bind the remote listener. Called only when the operator opted in, so a
    /// daemon started without `--listen` never opens a network port beyond the
    /// health listener.
    pub fn bind_remote(&self, config: &RemoteConfig) -> Result<RemoteListener, StartupError> {
        let listener = TcpListener::bind(config.addr)
            .map_err(|error| StartupError::RemoteBind { addr: config.addr, error })?;
        Ok(RemoteListener {
            listener,
            allowed_origins: Arc::new(config.allowed_origins.clone()),
        })
    }
}

/// Accept loop for the remote listener; stops with the daemon.
pub(crate) fn serve_remote(daemon: &Daemon, remote: RemoteListener) -> std::io::Result<()> {
    remote.listener.set_nonblocking(true)?;
    while !daemon.state.shutting_down.is_requested() {
        match remote.listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_nonblocking(false);
                if !admit(daemon) {
                    refuse_overloaded(stream);
                    continue;
                }
                let origins = remote.allowed_origins.clone();
                // One absolute budget from accept: the HTTP upgrade and the
                // protocol handshake that follows it draw from the same clock,
                // so a peer cannot stretch either by dripping bytes.
                let accepted_at = Instant::now();
                spawn_connection(daemon, move |core, state, events| {
                    // The upgrade runs here, not in the accept loop, so a slow
                    // peer cannot stall other connections.
                    let deadline = accepted_at + state.handshake_timeout;
                    let control = stream.try_clone()?;
                    let closed = Arc::new(AtomicBool::new(false));
                    let initial_write_timeout = state
                        .write_timeout()
                        .min(POLL_INTERVAL)
                        .max(Duration::from_millis(1));
                    stream.set_write_timeout(Some(initial_write_timeout))?;
                    let stream = DeadlineStream {
                        stream,
                        read_deadline: Some(deadline),
                        write_deadline: Some(deadline),
                        current_write_timeout: initial_write_timeout,
                        closed: closed.clone(),
                        state: state.clone(),
                    };
                    let Some(mut socket) = upgrade(stream, &origins) else {
                        return Ok(());
                    };
                    // Past the upgrade, reads poll; the handshake deadline is
                    // then enforced by `expect_handshake` against `deadline`.
                    socket.get_mut().read_deadline = None;
                    socket.get_mut().write_deadline = None;
                    socket.get_ref().stream.set_read_timeout(Some(READ_HOLD))?;
                    let link = Arc::new(WsLink {
                        socket: Mutex::new(socket),
                        control,
                        closed,
                        state: state.clone(),
                    });
                    handle_connection(core, state, events, WsSource { link: link.clone(), deadline, drained: false }, link, Principal::Token)
                });
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// Beyond the connection cap there is no upgrade: a plain HTTP 503 carrying
/// the same `overloaded` error body.
pub(crate) fn refuse_overloaded(mut stream: TcpStream) {
    use std::io::Write;
    drop(stream.set_write_timeout(Some(POLL_INTERVAL)));
    let body = serde_json::to_string(&overloaded_response()).unwrap_or_default();
    let _ = write!(
        stream,
        "HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\n\
         content-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
}

/// A `TcpStream` whose blocked operations wake on close or daemon shutdown.
/// With a deadline set (the upgrade, the closing frame) reads and writes
/// cannot outlive it: a per-call socket timeout alone lets a peer reset the
/// clock with every byte it drips. Without one, a write fails once the peer
/// has accepted nothing for the daemon's write timeout.
///
/// Reads and writes a signal interrupted are retried. On Linux a socket read
/// with a timeout is never restarted: it fails with EINTR even with no handler
/// installed, if the process is stopped and resumed (signal(7)), and that
/// would otherwise drop every connected client.
pub(crate) struct DeadlineStream {
    pub(crate) stream: TcpStream,
    pub(crate) read_deadline: Option<Instant>,
    pub(crate) write_deadline: Option<Instant>,
    pub(crate) current_write_timeout: Duration,
    pub(crate) closed: Arc<AtomicBool>,
    pub(crate) state: Arc<DaemonState>,
}

impl Read for DeadlineStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            if self.closed.load(Ordering::SeqCst) {
                return Ok(0);
            }
            if let Some(deadline) = self.read_deadline {
                if self.state.shutting_down.is_requested() {
                    return Err(std::io::Error::new(
                        ErrorKind::TimedOut,
                        "daemon shutting down",
                    ));
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(std::io::Error::new(
                        ErrorKind::TimedOut,
                        "handshake deadline passed",
                    ));
                }
                let step = remaining.min(POLL_INTERVAL).max(Duration::from_millis(1));
                self.stream.set_read_timeout(Some(step))?;
            }
            match self.stream.read(buf) {
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error)
                    if self.read_deadline.is_some()
                        && matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                {
                    continue;
                }
                other => return other,
            }
        }
    }
}

impl Write for DeadlineStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let deadline = self
            .write_deadline
            .unwrap_or_else(|| Instant::now() + self.state.write_timeout());
        loop {
            if self.closed.load(Ordering::SeqCst) {
                return Err(std::io::Error::new(ErrorKind::BrokenPipe, "connection closed"));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(std::io::Error::new(ErrorKind::TimedOut, "socket write timed out"));
            }
            let step = remaining.min(POLL_INTERVAL).max(Duration::from_millis(1));
            if self.current_write_timeout != step {
                self.stream.set_write_timeout(Some(step))?;
                self.current_write_timeout = step;
            }
            match self.stream.write(buf) {
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error)
                    if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                {
                    if self.closed.load(Ordering::SeqCst) {
                        return Err(std::io::Error::new(ErrorKind::BrokenPipe, "connection closed"));
                    }
                    if self.state.shutting_down.is_requested() {
                        return Err(std::io::Error::new(
                            ErrorKind::TimedOut,
                            "socket write interrupted by daemon shutdown",
                        ));
                    }
                    if Instant::now() >= deadline {
                        return Err(std::io::Error::new(
                            ErrorKind::TimedOut,
                            "socket write timed out",
                        ));
                    }
                }
                other => return other,
            }
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}

fn upgrade(stream: DeadlineStream, allowed: &[String]) -> Option<WebSocket<DeadlineStream>> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));
    let check = |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
        match origin_verdict(request.headers().get(header::ORIGIN), allowed) {
            Ok(()) => Ok(response),
            Err(reason) => {
                let mut refusal = ErrorResponse::new(Some(reason));
                *refusal.status_mut() = StatusCode::FORBIDDEN;
                Err(refusal)
            }
        }
    };
    tungstenite::accept_hdr_with_config(stream, check, Some(config)).ok()
}

/// No `Origin` means a non-browser client (the token still gates it). A
/// present `Origin` must match the allowlist exactly.
fn origin_verdict(
    origin: Option<&header::HeaderValue>,
    allowed: &[String],
) -> Result<(), String> {
    let Some(origin) = origin else {
        return Ok(());
    };
    let presented = origin.to_str().unwrap_or_default().trim().trim_end_matches('/').to_ascii_lowercase();
    if allowed.iter().any(|candidate| *candidate == presented) {
        Ok(())
    } else {
        Err(format!("origin {presented:?} is not allowed to reach this daemon"))
    }
}

/// Wait, without the socket lock, until the peer has sent something. False
/// when nothing came within [`POLL_INTERVAL`] or the daemon is stopping.
pub(crate) fn wait_for_message(state: &DaemonState, control: &TcpStream) -> std::io::Result<bool> {
    Ok(state.shutting_down.wait_readable(control.as_fd(), Some(POLL_INTERVAL))? == Wait::Readable)
}

/// One `WebSocket` shared by the reader and the event forwarder. The reader
/// holds the lock only to take what has already arrived, so a write never waits
/// for the peer to speak. `control` and `closed` sit outside the mutex so `close()` can
/// interrupt a blocked write immediately without acquiring `socket`.
struct WsLink {
    socket: Mutex<WebSocket<DeadlineStream>>,
    control: TcpStream,
    closed: Arc<AtomicBool>,
    state: Arc<DaemonState>,
}

struct WsSource {
    link: Arc<WsLink>,
    deadline: Instant,
    /// The last read found nothing more, so the next message is not already in
    /// the WebSocket's own buffer and has to come from the network.
    drained: bool,
}

impl FrameSource for WsSource {
    fn handshake_deadline(&self) -> Option<Instant> {
        Some(self.deadline)
    }

    fn next(&mut self) -> std::io::Result<Frame> {
        if self.link.closed.load(Ordering::SeqCst) {
            return Ok(Frame::Eof);
        }
        if self.drained && !wait_for_message(&self.link.state, &self.link.control)? {
            return Ok(Frame::Idle);
        }
        self.drained = false;
        let message = {
            let mut socket = self
                .link
                .socket
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.link.closed.load(Ordering::SeqCst) {
                return Ok(Frame::Eof);
            }
            socket.read()
        };
        match message {
            Ok(Message::Text(text)) => Ok(Frame::Line(text.as_bytes().to_vec())),
            Ok(Message::Binary(_)) => Err(std::io::Error::new(
                ErrorKind::InvalidData,
                "binary WebSocket messages are not part of the protocol",
            )),
            // Control frames: tungstenite queues the pong itself. Return
            // to the caller instead of looping, so a peer flooding pings
            // cannot keep this read from ever checking the handshake
            // deadline or shutdown.
            Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => Ok(Frame::Idle),
            Ok(Message::Close(_)) => Ok(Frame::Eof),
            Err(WsError::ConnectionClosed | WsError::AlreadyClosed) => Ok(Frame::Eof),
            Err(WsError::Capacity(_)) => Ok(Frame::TooLong),
            Err(WsError::Io(error))
                if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
            {
                self.drained = true;
                Ok(Frame::Idle)
            }
            Err(WsError::Io(error)) => Err(error),
            Err(other) => Err(std::io::Error::new(ErrorKind::InvalidData, other)),
        }
    }
}

impl FrameSink for WsLink {
    fn send(&self, frame: &[u8]) -> std::io::Result<()> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(std::io::Error::new(ErrorKind::BrokenPipe, "connection closed"));
        }
        let text = std::str::from_utf8(frame)
            .map_err(|error| std::io::Error::new(ErrorKind::InvalidData, error))?;
        let result = {
            let mut socket = self
                .socket
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.closed.load(Ordering::SeqCst) {
                return Err(std::io::Error::new(ErrorKind::BrokenPipe, "connection closed"));
            }
            // No absolute deadline: each write the frame needs gets the stall
            // timeout afresh, so a peer that keeps reading a large frame over
            // a slow link finishes it.
            socket.send(Message::text(text))
        };
        match result {
            Ok(()) => Ok(()),
            Err(error) => {
                self.closed.store(true, Ordering::SeqCst);
                self.close();
                match error {
                    WsError::ConnectionClosed | WsError::AlreadyClosed => {
                        Err(std::io::Error::new(ErrorKind::BrokenPipe, "connection closed"))
                    }
                    WsError::Io(io_error) => Err(io_error),
                    other => Err(std::io::Error::other(other)),
                }
            }
        }
    }

    fn close(&self) {
        if !self.closed.load(Ordering::SeqCst) {
            if let Ok(mut socket) = self.socket.try_lock() {
                if !self.closed.load(Ordering::SeqCst) {
                    socket.get_mut().write_deadline = Some(Instant::now() + CLOSE_FRAME_TIMEOUT);
                    drop(socket.close(None));
                    drop(socket.flush());
                    socket.get_mut().write_deadline = None;
                }
            }
        }
        self.closed.store(true, Ordering::SeqCst);
        drop(self.control.shutdown(std::net::Shutdown::Both));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(text: &str) -> header::HeaderValue {
        header::HeaderValue::from_str(text).unwrap()
    }

    fn allowed() -> Vec<String> {
        vec!["https://app.example.com".into()]
    }

    #[test]
    fn a_listed_origin_is_admitted_case_and_slash_insensitively() {
        assert!(origin_verdict(Some(&value("https://app.example.com")), &allowed()).is_ok());
        assert!(origin_verdict(Some(&value("HTTPS://App.Example.com/")), &allowed()).is_ok());
    }

    #[test]
    fn an_unlisted_origin_is_refused_including_lookalikes() {
        for origin in [
            "https://evil.example",
            "http://app.example.com",
            "https://app.example.com.evil.example",
            "https://app.example.com:8443",
            "null",
        ] {
            assert!(
                origin_verdict(Some(&value(origin)), &allowed()).is_err(),
                "{origin} must be refused"
            );
        }
    }

    #[test]
    fn no_origin_header_is_a_non_browser_client_left_to_the_token() {
        assert!(origin_verdict(None, &allowed()).is_ok());
        assert!(origin_verdict(None, &[]).is_ok());
    }

    #[test]
    fn an_empty_allowlist_refuses_every_browser() {
        assert!(origin_verdict(Some(&value("https://app.example.com")), &[]).is_err());
    }

    #[test]
    fn origins_must_be_exact_never_wildcards_or_paths() {
        let addr: SocketAddr = "127.0.0.1:0".parse().unwrap();
        for bad in ["*", "https://*.example.com", "https://app.example.com/path", "example.com", "://x"] {
            assert!(
                RemoteConfig::new(addr, vec![bad.into()], false).is_err(),
                "{bad} must be rejected"
            );
        }
        assert!(RemoteConfig::new(addr, vec!["https://app.example.com/".into()], false).is_ok());
    }

    #[test]
    fn a_non_loopback_bind_needs_the_explicit_opt_in() {
        let public: SocketAddr = "0.0.0.0:4319".parse().unwrap();
        assert!(RemoteConfig::new(public, vec![], false).is_err());
        assert!(RemoteConfig::new(public, vec![], true).is_ok());
        let v6: SocketAddr = "[::1]:4319".parse().unwrap();
        assert!(RemoteConfig::new(v6, vec![], false).is_ok());
    }
}
