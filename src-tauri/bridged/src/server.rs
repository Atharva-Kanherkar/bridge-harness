//! The socket server: accept loops, per-connection framing, the handshake
//! gate, request handling, and event forwarding.
//!
//! Two transports share one connection layer. The Unix socket frames
//! newline-delimited JSON — one complete JSON-RPC frame per line in both
//! directions. The optional remote listener (see [`crate::remote`]) carries the
//! same frames as WebSocket text messages. Both reduce to a [`FrameSource`]
//! and a [`FrameSink`], so the handshake gate, limits, dispatch and event
//! forwarding below are written once. Requests on a connection are handled sequentially in
//! arrival order; notifications from the event hub interleave between frames
//! (each write holds the connection's writer lock for exactly one line).
//!
//! An idle Unix connection and the accept loop block until there is something
//! to read; [`crate::Shutdown`] ends those waits at once. Before the handshake,
//! and in the middle of a frame, reads carry a short timeout instead, so a
//! connection that never handshakes is reclaimed at the handshake deadline.

use crate::dispatch::dispatch;
use crate::shutdown::Wait;
use crate::{Daemon, DaemonState, MAX_CONNECTIONS, MAX_FRAME_BYTES};
use bridge_core::BridgeCore;
use bridge_protocol::{
    negotiate, CancelParams, ErrorCode, HandshakeRequest, MethodName, Params, RequestId,
    ResponseId, RpcError, RpcRequest, RpcResponse, CANCEL_METHOD, HANDSHAKE_METHOD,
};
use serde_json::Value;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How often blocked loops wake to check shutdown/close flags.
const POLL_INTERVAL: Duration = Duration::from_millis(200);

/// Run the accept loop until shutdown is requested.
pub fn serve(daemon: &Daemon, listener: UnixListener) -> std::io::Result<()> {
    serve_with_remote(daemon, listener, None)
}

/// [`serve`], plus the optional remote WebSocket listener on its own accept
/// thread. Both transports draw from the same connection cap and stop on the
/// same shutdown flag; a failure of either loop stops the other.
pub fn serve_with_remote(
    daemon: &Daemon,
    listener: UnixListener,
    remote: Option<crate::remote::RemoteListener>,
) -> std::io::Result<()> {
    std::thread::scope(|scope| {
        // Phones on the local network, while the person has that turned on.
        // Its failures are reported in `phone/phone_link_status`, never fatal.
        // Marked before the first client can ask, so the status never reads
        // as an embedded host's.
        daemon.core.phone_link.mark_supervised();
        scope.spawn(|| {
            crate::phone::supervise(
                daemon.core.clone(),
                daemon.state.clone(),
                daemon.events.clone(),
                crate::phone::advertised(),
                crate::phone::RECHECK,
            )
        });
        let remote_loop = remote.map(|remote| {
            scope.spawn(move || {
                let result = crate::remote::serve_remote(daemon, remote);
                if result.is_err() {
                    daemon.state.shutting_down.request();
                }
                result
            })
        });
        let local = serve_unix(daemon, listener);
        if local.is_err() {
            daemon.state.shutting_down.request();
        }
        // Stopping: the listener's supervisor looks at the flag now.
        daemon.core.phone_link.wake_supervisor();
        let remote = match remote_loop {
            Some(handle) => handle.join().unwrap_or_else(|_| {
                Err(std::io::Error::new(std::io::ErrorKind::Other, "remote accept loop panicked"))
            }),
            None => Ok(()),
        };
        local.and(remote)
    })
}

fn serve_unix(daemon: &Daemon, listener: UnixListener) -> std::io::Result<()> {
    listener.set_nonblocking(true)?;
    while !daemon.state.shutting_down.is_requested() {
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_nonblocking(false);
                if !admit(daemon) {
                    refuse_overloaded(stream);
                    continue;
                }
                spawn_connection(daemon, move |core, state, events| {
                    handle_unix(core, state, events, stream)
                });
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                daemon.state.shutting_down.wait_readable(listener.as_fd(), None)?;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// Reserve a connection slot, or report that the cap is reached. The slot is
/// released by [`spawn_connection`] when the connection ends. Both accept
/// loops call this concurrently, so the check and the increment are one atomic
/// step: two loops at `cap - 1` cannot both succeed.
pub(crate) fn admit(daemon: &Daemon) -> bool {
    admit_state(&daemon.state)
}

pub(crate) fn admit_state(state: &DaemonState) -> bool {
    reserve_slot(&state.connections, MAX_CONNECTIONS)
}

pub(crate) fn reserve_slot(connections: &std::sync::atomic::AtomicUsize, cap: usize) -> bool {
    connections
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |count| (count < cap).then_some(count + 1))
        .is_ok()
}

/// Run one admitted connection on its own thread and release its slot after.
pub(crate) fn spawn_connection<F>(daemon: &Daemon, run: F)
where
    F: FnOnce(&Arc<BridgeCore>, &Arc<DaemonState>, &crate::EventHub) -> std::io::Result<()>
        + Send
        + 'static,
{
    spawn_with(daemon.core.clone(), daemon.state.clone(), daemon.events.clone(), run);
}

/// [`spawn_connection`] for a caller holding the parts rather than the
/// [`Daemon`]. The slot must already be reserved.
pub(crate) fn spawn_with<F>(core: Arc<BridgeCore>, state: Arc<DaemonState>, events: crate::EventHub, run: F)
where
    F: FnOnce(&Arc<BridgeCore>, &Arc<DaemonState>, &crate::EventHub) -> std::io::Result<()>
        + Send
        + 'static,
{
    std::thread::Builder::new()
        .name("bridged-connection".into())
        .spawn(move || {
            let _ = run(&core, &state, &events);
            state.release_connection();
        })
        .expect("connection thread spawns");
}

/// One `overloaded` frame, then close — the defined refusal beyond the
/// connection cap.
fn refuse_overloaded(mut stream: UnixStream) {
    drop(stream.set_write_timeout(Some(POLL_INTERVAL)));
    let _ = write_line(&mut stream, &overloaded_response());
}

pub(crate) fn overloaded_response() -> RpcResponse {
    RpcResponse::error(
        ResponseId::Null,
        RpcError::new(ErrorCode::Overloaded, "the daemon is at its connection limit"),
    )
}

fn write_line<T: serde::Serialize>(writer: &mut impl Write, frame: &T) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(frame)?;
    line.push(b'\n');
    writer.write_all(&line)?;
    writer.flush()
}

/// Where a connection's frames are written. One implementation per transport;
/// every write is one whole frame, serialised against concurrent writers and
/// bounded by the daemon's write timeout.
pub(crate) trait FrameSink: Send + Sync {
    fn send(&self, frame: &[u8]) -> std::io::Result<()>;
    /// Tear the connection down without acquiring the writer mutex, so
    /// shutdown can interrupt a blocked write; the paired source then reads EOF.
    fn close(&self);
}

/// Where a connection's frames are read from.
pub(crate) trait FrameSource {
    fn next(&mut self) -> std::io::Result<Frame>;

    /// An absolute handshake deadline this transport already started (the
    /// WebSocket one starts at TCP accept, so the HTTP upgrade and the protocol
    /// handshake share a single budget). `None` starts it at the first read.
    fn handshake_deadline(&self) -> Option<Instant> {
        None
    }
}

fn write_frame<T: serde::Serialize>(sink: &dyn FrameSink, frame: &T) -> std::io::Result<()> {
    sink.send(&serde_json::to_vec(frame)?)
}

struct UnixWriter {
    stream: UnixStream,
    current_timeout: Duration,
}

struct UnixSink {
    writer: Mutex<UnixWriter>,
    /// Independent descriptor for the same socket so `close()` can interrupt a
    /// blocked write without acquiring the writer mutex.
    control: UnixStream,
    closed: AtomicBool,
    state: Arc<DaemonState>,
}

impl UnixSink {
    fn new(stream: UnixStream, state: Arc<DaemonState>) -> std::io::Result<UnixSink> {
        let initial_timeout = state
            .write_timeout()
            .min(POLL_INTERVAL)
            .max(Duration::from_millis(1));
        stream.set_write_timeout(Some(initial_timeout))?;
        let control = stream.try_clone()?;
        Ok(UnixSink {
            writer: Mutex::new(UnixWriter { stream, current_timeout: initial_timeout }),
            control,
            closed: AtomicBool::new(false),
            state,
        })
    }

    /// Write the whole frame, giving up when the peer accepts no bytes for the
    /// daemon's write timeout. The clock restarts on every byte accepted: a
    /// peer on a slow link that keeps reading finishes a large frame, while one
    /// that stopped reading is cut off one timeout after its buffer filled.
    fn write_all_bounded(&self, writer: &mut UnixWriter, bytes: &[u8]) -> std::io::Result<()> {
        let timeout = self.state.write_timeout();
        let mut deadline = Instant::now() + timeout;
        let mut written = 0;
        while written < bytes.len() {
            if self.closed.load(Ordering::SeqCst) {
                return Err(std::io::Error::new(ErrorKind::BrokenPipe, "connection closed"));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(std::io::Error::new(ErrorKind::TimedOut, "socket write timed out"));
            }
            let step = remaining.min(POLL_INTERVAL).max(Duration::from_millis(1));
            if writer.current_timeout != step {
                writer.stream.set_write_timeout(Some(step))?;
                writer.current_timeout = step;
            }
            match writer.stream.write(&bytes[written..]) {
                Ok(0) => {
                    return Err(std::io::Error::new(
                        ErrorKind::WriteZero,
                        "failed to write whole frame",
                    ));
                }
                Ok(count) => {
                    written += count;
                    deadline = Instant::now() + timeout;
                }
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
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
                Err(error) => return Err(error),
            }
        }
        writer.stream.flush()
    }
}

impl FrameSink for UnixSink {
    fn send(&self, frame: &[u8]) -> std::io::Result<()> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(std::io::Error::new(ErrorKind::BrokenPipe, "connection closed"));
        }
        let mut line = Vec::with_capacity(frame.len() + 1);
        line.extend_from_slice(frame);
        line.push(b'\n');
        let mut writer = self.writer.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.closed.load(Ordering::SeqCst) {
            return Err(std::io::Error::new(ErrorKind::BrokenPipe, "connection closed"));
        }
        let result = self.write_all_bounded(&mut writer, &line);
        if result.is_err() {
            self.close();
        }
        result
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        drop(self.control.shutdown(std::net::Shutdown::Both));
    }
}

/// One read attempt's outcome.
pub(crate) enum Frame {
    /// A complete newline-terminated line.
    Line(Vec<u8>),
    /// The frame exceeded [`MAX_FRAME_BYTES`]; the connection must close.
    TooLong,
    /// The peer closed the connection.
    Eof,
    /// The read timed out with no complete frame; poll flags and retry.
    /// Partial bytes stay buffered — a frame may arrive across many polls.
    Idle,
}

/// A frame reader that survives read timeouts: bytes consumed before a
/// timeout are kept in `buffer`, so a slowly-arriving frame is assembled
/// across polls instead of being dropped.
struct FrameReader {
    reader: BufReader<UnixStream>,
    buffer: Vec<u8>,
    state: Arc<DaemonState>,
    /// The first frame is the handshake, which has a deadline to watch.
    greeted: bool,
}

impl FrameReader {
    fn new(stream: UnixStream, state: Arc<DaemonState>) -> FrameReader {
        FrameReader { reader: BufReader::new(stream), buffer: Vec::new(), state, greeted: false }
    }

    /// Wait for the next frame to begin.
    fn wait(&self) -> std::io::Result<Wait> {
        if !self.reader.buffer().is_empty() {
            return Ok(Wait::Readable);
        }
        let timeout = (!self.greeted || !self.buffer.is_empty()).then_some(POLL_INTERVAL);
        self.state.shutting_down.wait_readable(self.reader.get_ref().as_fd(), timeout)
    }
}

impl FrameSource for FrameReader {
    fn next(&mut self) -> std::io::Result<Frame> {
        loop {
            if self.buffer.len() > MAX_FRAME_BYTES {
                self.buffer.clear();
                return Ok(Frame::TooLong);
            }
            if self.wait()? != Wait::Readable {
                return Ok(Frame::Idle);
            }
            let budget = (MAX_FRAME_BYTES + 1 - self.buffer.len()) as u64;
            let mut bounded = (&mut self.reader).take(budget);
            match bounded.read_until(b'\n', &mut self.buffer) {
                // EOF — a partial buffered line is not a frame either way.
                Ok(0) => return Ok(Frame::Eof),
                Ok(_) => {
                    if self.buffer.last() == Some(&b'\n') {
                        self.greeted = true;
                        return Ok(Frame::Line(std::mem::take(&mut self.buffer)));
                    }
                    // No newline yet: either the cap was hit (checked at the
                    // top of the loop) or more bytes are coming.
                    continue;
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    return Ok(Frame::Idle);
                }
                Err(error) => return Err(error),
            }
        }
    }
}

/// Serve one Unix-socket connection.
fn handle_unix(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    events: &crate::EventHub,
    stream: UnixStream,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(POLL_INTERVAL))?;
    let reader = FrameReader::new(stream.try_clone()?, state.clone());
    let sink: Arc<dyn FrameSink> = Arc::new(UnixSink::new(stream, state.clone())?);
    handle_connection(core, state, events, reader, sink, Principal::Token)
}

/// Who is on the other end of a connection, decided by its transport before
/// the first JSON-RPC frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Principal {
    /// The Unix socket and `--listen`: the handshake must carry the token,
    /// and every method and notification is open to it.
    Token,
    /// A phone the phone listener signed in with its device key. It
    /// handshakes with no token, may call only the phone allowlist, and
    /// receives only the phone's notifications.
    Phone,
}

impl Principal {
    fn may_call(&self, method: MethodName) -> bool {
        match self {
            Principal::Token => true,
            Principal::Phone => crate::phone::PHONE_METHODS.contains(&method),
        }
    }

    fn may_send(&self, method: MethodName, params: Option<&serde_json::Value>) -> bool {
        match self {
            Principal::Token => true,
            Principal::Phone => crate::phone::phone_may_send(method, params),
        }
    }

    fn receives(&self, notification: &str) -> bool {
        match self {
            Principal::Token => true,
            Principal::Phone => crate::phone::PHONE_NOTIFICATIONS.iter().any(|name| name.as_str() == notification),
        }
    }
}

/// The transport-independent connection: handshake gate, event forwarding,
/// then the sequential request loop.
pub(crate) fn handle_connection(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    events: &crate::EventHub,
    mut reader: impl FrameSource,
    writer: Arc<dyn FrameSink>,
    principal: Principal,
) -> std::io::Result<()> {
    // --- handshake gate --------------------------------------------------
    let response = match expect_handshake(state, &mut reader, &principal) {
        Ok(response) => response,
        Err(response) => {
            let _ = write_frame(&*writer, &response);
            writer.close();
            return Ok(());
        }
    };
    // Register with the hub BEFORE acknowledging the handshake: an event
    // published the instant after the response is sent must reach this
    // connection.
    let (subscription, notifications) = events.register();
    if let Err(error) = write_frame(&*writer, &response) {
        events.unregister(subscription);
        writer.close();
        return Err(error);
    }

    // --- event forwarding ------------------------------------------------
    // The `closed` flag, unregistering and mutex-free `close()` bound the
    // forwarder's lifetime: if the request loop ends (or a notification write
    // fails/times out), both sides tear down promptly so joining cannot stall
    // the slot.
    let closed = Arc::new(AtomicBool::new(false));
    let forward_writer = writer.clone();
    let forward_closed = closed.clone();
    let forward_principal = principal.clone();
    let forwarder = std::thread::Builder::new()
        .name("bridged-events".into())
        .spawn(move || {
            loop {
                if forward_closed.load(Ordering::SeqCst) {
                    break;
                }
                match notifications.recv() {
                    Ok(notification) => {
                        if forward_closed.load(Ordering::SeqCst) {
                            break;
                        }
                        if !forward_principal.receives(&notification.method) {
                            continue;
                        }
                        let Some(wire) = notification.wire() else { break };
                        if forward_writer.send(wire).is_err() {
                            forward_closed.store(true, Ordering::SeqCst);
                            forward_writer.close();
                            break;
                        }
                    }
                    // The connection ended and unregistered.
                    Err(std::sync::mpsc::RecvError) => break,
                }
            }
        })
        .expect("event forwarder spawns");

    // --- request loop ------------------------------------------------------
    // Requests run on this thread, so a prewarm it asks for names this
    // connection as its owner, and the connection's close stops it.
    let owner = next_connection_owner();
    bridge_core::chat_prewarm::set_thread_owner(Some(owner.clone()));
    let result = request_loop(core, state, &mut reader, &*writer, &closed, &principal);
    bridge_core::chat_prewarm::set_thread_owner(None);
    core.chat_prewarm.release_owner(core, &owner);
    closed.store(true, Ordering::SeqCst);
    events.unregister(subscription);
    writer.close();
    let _ = forwarder.join();
    result
}

/// A name for one connection, unique in this process: the owner of the
/// prewarms it asks for.
fn next_connection_owner() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    format!("connection-{}", NEXT.fetch_add(1, Ordering::SeqCst))
}

/// Enforce handshake-first: the first frame must be a `protocol/handshake`
/// request with the correct per-install token and a compatible version, and
/// it must arrive before the handshake deadline — a silent connection cannot
/// hold a slot. `Ok` carries the success response to send once the caller has
/// subscribed; `Err` carries the rejection to send before closing.
fn expect_handshake(
    state: &DaemonState,
    reader: &mut impl FrameSource,
    principal: &Principal,
) -> Result<RpcResponse, RpcResponse> {
    let deadline = reader
        .handshake_deadline()
        .unwrap_or_else(|| Instant::now() + state.handshake_timeout);
    let line = loop {
        match reader.next() {
            Ok(Frame::Line(line)) => break line,
            Ok(Frame::Idle) => {
                if state.shutting_down.is_requested() {
                    return Err(RpcResponse::error(
                        ResponseId::Null,
                        RpcError::new(ErrorCode::ShuttingDown, "the daemon is shutting down"),
                    ));
                }
                if Instant::now() >= deadline {
                    return Err(RpcResponse::error(
                        ResponseId::Null,
                        RpcError::new(
                            ErrorCode::InvalidRequest,
                            "the connection did not handshake within the deadline",
                        ),
                    ));
                }
            }
            Ok(Frame::TooLong) => {
                return Err(RpcResponse::error(
                    ResponseId::Null,
                    RpcError::new(
                        ErrorCode::InvalidRequest,
                        format!("request frame exceeds {MAX_FRAME_BYTES} bytes"),
                    ),
                ))
            }
            Ok(Frame::Eof) | Err(_) => {
                return Err(RpcResponse::parse_error("the connection closed before a handshake"))
            }
        }
    };
    let request: RpcRequest = serde_json::from_slice(&line).map_err(|_| {
        invalid_request_for_line(&line, "the first frame was not a JSON-RPC 2.0 request")
    })?;
    let id = request.id.clone();
    if request.method != HANDSHAKE_METHOD {
        return Err(RpcResponse::error(
            id,
            RpcError::new(
                ErrorCode::InvalidRequest,
                format!("the first request on a connection must be {HANDSHAKE_METHOD}"),
            ),
        ));
    }
    let handshake: HandshakeRequest = request
        .params
        .map(Params::into_value)
        .ok_or(())
        .and_then(|value| serde_json::from_value(value).map_err(|_| ()))
        .map_err(|()| {
            RpcResponse::error(
                id.clone(),
                RpcError::new(ErrorCode::InvalidParams, "handshake params are invalid"),
            )
        })?;
    // Token first: an unauthenticated peer learns nothing about the server —
    // not even its protocol version. A phone signed in before its first
    // frame; its transport is its proof, and it never holds the token.
    let presented = handshake.auth_token.as_deref().unwrap_or_default();
    if *principal == Principal::Token && !crate::token_matches(&state.auth_token, presented) {
        return Err(RpcResponse::error(
            id,
            RpcError::new(
                ErrorCode::Unauthorized,
                format!(
                    "the handshake must carry the token from the daemon's {} file",
                    crate::TOKEN_FILE_NAME
                ),
            ),
        ));
    }
    match negotiate(&handshake) {
        Ok(mut accepted) => {
            // Negotiation is about the protocol; only the serving process
            // knows which binary it is, so the identity is stamped here.
            accepted.build_id = state.build_id.clone();
            Ok(RpcResponse::result(
                id,
                serde_json::to_value(accepted).expect("handshake response serializes"),
            ))
        }
        Err(error) => Err(RpcResponse::error(id, error)),
    }
}

/// Handle requests sequentially until EOF, write-triggered close, or shutdown.
/// A quiet connection is idle at shutdown, or at each poll of a transport
/// that polls.
fn request_loop(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    reader: &mut impl FrameSource,
    writer: &dyn FrameSink,
    closed: &AtomicBool,
    principal: &Principal,
) -> std::io::Result<()> {
    loop {
        if closed.load(Ordering::SeqCst) {
            return Ok(());
        }
        let line = match reader.next()? {
            Frame::Eof => return Ok(()),
            Frame::Idle => {
                if closed.load(Ordering::SeqCst) || state.shutting_down.is_requested() {
                    return Ok(());
                }
                continue;
            }
            Frame::TooLong => {
                let response = RpcResponse::error(
                    ResponseId::Null,
                    RpcError::new(
                        ErrorCode::InvalidRequest,
                        format!("request frame exceeds {MAX_FRAME_BYTES} bytes"),
                    ),
                );
                write_frame(writer, &response)?;
                return Ok(());
            }
            Frame::Line(line) => line,
        };
        if line.iter().all(|byte| byte.is_ascii_whitespace()) {
            continue;
        }
        let started = Instant::now();
        if let Some(response) = handle_frame(core, state, &line, principal) {
            let dispatched = started.elapsed();
            let bytes = serde_json::to_vec(&response)?;
            let serialized = started.elapsed();
            writer.send(&bytes)?;
            observe_request(core, &line, dispatched, serialized, started.elapsed(), bytes.len());
        }
    }
}

/// Requests a person waits on when they press Send. Each call leaves its own
/// `latency.rpc` row; they happen at the rate a person sends.
const SEND_PATH_METHODS: &[&str] = &[
    "sessions/resolve_chat_settings",
    "sessions/create_configured_chat",
    "sessions/create_configured_chat_session",
    "sessions/prepare_turn",
    "sessions/start_chat",
    "sessions/start_chat_session",
    "sessions/submit_input",
];
/// The state-read methods. Every `state-changed` triggers one, so both are
/// counted on every call and written as one `latency.rpc_window` row per
/// minute per method rather than a row per call.
const STATE_METHODS: &[&str] = &["state/get_state", "state/get_app_state", "state/get_app_state_delta"];
/// Any other request this slow is counted in its method's window.
const SLOW_REQUEST: Duration = Duration::from_millis(250);
const WINDOW: Duration = Duration::from_secs(60);

#[derive(Default)]
struct RequestWindow {
    started: Option<Instant>,
    calls: u64,
    total_ms: u128,
    max_ms: u128,
    max_bytes: usize,
}

fn mentions(line: &[u8], method: &str) -> bool {
    line.windows(method.len()).any(|window| window == method.as_bytes())
}

/// Time a request after its response is already on the wire, so measuring
/// never delays the answer: a row per send-path call, a per-minute window for
/// state reads and slow requests, nothing for the rest.
fn observe_request(
    core: &Arc<BridgeCore>,
    line: &[u8],
    dispatched: Duration,
    serialized: Duration,
    total: Duration,
    bytes: usize,
) {
    #[derive(serde::Deserialize)]
    struct Peek {
        method: String,
        params: Option<PeekParams>,
    }
    #[derive(serde::Deserialize)]
    struct PeekParams {
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
    }
    // Cheap reject before parsing: a fast request naming none of these costs a
    // few substring scans.
    let send_path = SEND_PATH_METHODS.iter().any(|method| mentions(line, method));
    let state_read = STATE_METHODS.iter().any(|method| mentions(line, method));
    if !send_path && total < SLOW_REQUEST && !state_read {
        return;
    }
    let Ok(peek) = serde_json::from_slice::<Peek>(line) else {
        return;
    };
    if SEND_PATH_METHODS.contains(&peek.method.as_str()) {
        let session_id = peek.params.and_then(|params| params.session_id);
        let body = serde_json::json!({
            "method": peek.method,
            "totalMs": total.as_millis(),
            "dispatchMs": dispatched.as_millis(),
            "serializeMs": (serialized - dispatched).as_millis(),
            "writeMs": (total - serialized).as_millis(),
            "bytes": bytes,
        });
        if total >= SLOW_REQUEST {
            bridge_core::diagnostics::record(&format!("bridged: slow request {body}"));
        }
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        bridge_core::latency::record(&db, "latency.rpc", session_id.as_deref().unwrap_or("-"), &body);
        return;
    }
    if !STATE_METHODS.contains(&peek.method.as_str()) && total < SLOW_REQUEST {
        return;
    }
    if let Some(body) = count_in_window(&peek.method, total, bytes, Instant::now()) {
        if body["maxMs"].as_u64().unwrap_or(0) >= SLOW_REQUEST.as_millis() as u64 {
            bridge_core::diagnostics::record(&format!("bridged: slow requests {body}"));
        }
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        bridge_core::latency::record(&db, "latency.rpc_window", "-", &body);
    }
}

/// Add one call to its method's window; return the window's row once a full
/// window has passed. A window closes on the first call after it ends, so a
/// quiet method writes nothing.
fn count_in_window(method: &str, total: Duration, bytes: usize, now: Instant) -> Option<Value> {
    static WINDOWS: std::sync::OnceLock<Mutex<std::collections::HashMap<String, RequestWindow>>> =
        std::sync::OnceLock::new();
    let mut windows = WINDOWS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let window = windows.entry(method.to_owned()).or_default();
    let started = *window.started.get_or_insert(now);
    window.calls += 1;
    window.total_ms += total.as_millis();
    window.max_ms = window.max_ms.max(total.as_millis());
    window.max_bytes = window.max_bytes.max(bytes);
    let elapsed = now.duration_since(started);
    if elapsed < WINDOW {
        return None;
    }
    let body = serde_json::json!({
        "method": method,
        "windowMs": elapsed.as_millis(),
        "calls": window.calls,
        "meanMs": window.total_ms / u128::from(window.calls),
        "maxMs": window.max_ms,
        "maxBytes": window.max_bytes,
    });
    *window = RequestWindow::default();
    Some(body)
}

#[cfg(test)]
mod request_window_tests {
    use super::*;

    #[test]
    fn a_window_writes_one_row_after_a_minute_and_then_starts_over() {
        let start = Instant::now();
        let method = "test/window_a";
        assert!(count_in_window(method, Duration::from_millis(100), 10, start).is_none());
        assert!(count_in_window(method, Duration::from_millis(300), 30, start + Duration::from_secs(30)).is_none());
        let row = count_in_window(method, Duration::from_millis(200), 20, start + WINDOW).unwrap();
        assert_eq!(row["calls"], 3);
        assert_eq!(row["meanMs"], 200);
        assert_eq!(row["maxMs"], 300);
        assert_eq!(row["maxBytes"], 30);
        assert!(count_in_window(method, Duration::from_millis(5), 1, start + WINDOW + Duration::from_secs(1)).is_none());
    }

    #[test]
    fn state_methods_include_both_get_state_and_get_app_state() {
        assert!(STATE_METHODS.contains(&"state/get_state"));
        assert!(STATE_METHODS.contains(&"state/get_app_state"));
        assert!(STATE_METHODS
            .iter()
            .any(|method| mentions(br#"{"jsonrpc":"2.0","id":1,"method":"state/get_app_state"}"#, method)));
    }
}

/// Decode and answer one frame. Notifications get no response per JSON-RPC;
/// everything else gets exactly one, carrying the request's own id whenever
/// it can be recovered.
fn handle_frame(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    line: &[u8],
    principal: &Principal,
) -> Option<RpcResponse> {
    let request: RpcRequest = match serde_json::from_slice(line) {
        Ok(request) => request,
        Err(_) => return classify_undecodable(line),
    };
    let id = request.id.clone();
    // An in-flight request finishes normally during shutdown; only frames
    // arriving after the flag are refused — with their own id.
    if state.shutting_down.is_requested() {
        return Some(RpcResponse::error(
            id,
            RpcError::new(ErrorCode::ShuttingDown, "the daemon is shutting down"),
        ));
    }
    if request.method == HANDSHAKE_METHOD {
        return Some(RpcResponse::error(
            id,
            RpcError::new(ErrorCode::InvalidRequest, "the connection already handshook"),
        ));
    }
    if request.method == CANCEL_METHOD {
        // The contract defines $/cancel as a notification; the request form
        // is a malformed frame and saying "ok" to it would claim a
        // cancellation that never happened.
        return Some(RpcResponse::error(
            id,
            RpcError::new(
                ErrorCode::InvalidRequest,
                "$/cancel is a notification, not a request; requests on this \
                 connection are handled sequentially, so there is never an \
                 in-flight request to cancel when one is read — use \
                 sessions/interrupt_turn to interrupt a running turn",
            ),
        ));
    }
    // A method a phone may not call reads exactly like one that does not
    // exist, so a phone cannot map what else the daemon offers.
    let Some(method) = MethodName::parse(&request.method).filter(|method| principal.may_call(*method)) else {
        return Some(RpcResponse::error(
            id,
            RpcError::new(
                ErrorCode::MethodNotFound,
                format!("unknown method {}", request.method),
            ),
        ));
    };
    let params = request.params.map(Params::into_value);
    if !principal.may_send(method, params.as_ref()) {
        return Some(RpcResponse::error(
            id,
            RpcError::new(ErrorCode::Unauthorized, format!("a phone may not send these parameters to {}", request.method)),
        ));
    }
    match dispatch(core, method, params) {
        Ok(result) => Some(RpcResponse::result(id, result)),
        Err(error) => Some(RpcResponse::error(id, error)),
    }
}

/// A frame that did not decode as a request: distinguish invalid JSON
/// (`parse_error`), a notification (consumed without a response — `$/cancel`
/// is validated, everything else ignored), and a structurally invalid request
/// (`invalid_request`, echoing the id when one is recoverable).
fn classify_undecodable(line: &[u8]) -> Option<RpcResponse> {
    let Ok(value) = serde_json::from_slice::<Value>(line) else {
        return Some(RpcResponse::parse_error("the frame was not valid JSON"));
    };
    if let Ok(notification) = serde_json::from_slice::<bridge_protocol::RpcNotification>(line) {
        if notification.method == CANCEL_METHOD {
            // Validated but necessarily a no-op: requests on this connection
            // are sequential, so nothing is in flight while frames are read.
            let _ = notification
                .params
                .map(Params::into_value)
                .map(serde_json::from_value::<CancelParams>);
        }
        return None;
    }
    Some(invalid_request_response(&value, "the frame was not a JSON-RPC 2.0 request"))
}

fn invalid_request_for_line(line: &[u8], message: &str) -> RpcResponse {
    match serde_json::from_slice::<Value>(line) {
        Ok(value) => invalid_request_response(&value, message),
        Err(_) => RpcResponse::parse_error("the frame was not valid JSON"),
    }
}

/// An `invalid_request` failure that echoes the offending frame's id when it
/// carries a usable one, as JSON-RPC asks.
fn invalid_request_response(value: &Value, message: &str) -> RpcResponse {
    let id = value
        .get("id")
        .cloned()
        .and_then(|id| serde_json::from_value::<RequestId>(id).ok())
        .map(ResponseId::from)
        .unwrap_or(ResponseId::Null);
    RpcResponse::error(id, RpcError::new(ErrorCode::InvalidRequest, message))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    /// One handshake line, then EOF.
    struct OneLine(Option<Vec<u8>>);

    impl FrameSource for OneLine {
        fn next(&mut self) -> std::io::Result<Frame> {
            Ok(self.0.take().map_or(Frame::Eof, Frame::Line))
        }
    }

    fn handshake(token: Option<&str>) -> OneLine {
        let mut params = serde_json::json!({
            "protocolVersion": { "major": bridge_protocol::PROTOCOL_VERSION.major, "minor": bridge_protocol::PROTOCOL_VERSION.minor },
            "client": { "name": "test", "version": "0" },
        });
        if let Some(token) = token {
            params["authToken"] = token.into();
        }
        let line = serde_json::json!({ "jsonrpc": "2.0", "id": 0, "method": HANDSHAKE_METHOD, "params": params });
        OneLine(Some(serde_json::to_vec(&line).unwrap()))
    }

    #[test]
    fn only_a_signed_in_phone_handshakes_without_the_token() {
        let state = DaemonState::for_tests(Duration::from_secs(1));
        let unauthorized = |response: RpcResponse| match response {
            RpcResponse::Failure(failure) => failure.error.code == ErrorCode::Unauthorized.code(),
            RpcResponse::Success(_) => false,
        };
        assert!(unauthorized(expect_handshake(&state, &mut handshake(None), &Principal::Token).unwrap_err()));
        assert!(unauthorized(expect_handshake(&state, &mut handshake(Some("nope")), &Principal::Token).unwrap_err()));
        assert!(expect_handshake(&state, &mut handshake(Some(&state.auth_token)), &Principal::Token).is_ok());
        assert!(expect_handshake(&state, &mut handshake(None), &Principal::Phone).is_ok());
    }

    #[test]
    fn a_phone_reaches_only_its_methods_and_notifications() {
        assert!(Principal::Token.may_call(MethodName::ResetPhoneLink));
        assert!(!Principal::Phone.may_call(MethodName::ResetPhoneLink));
        assert!(!Principal::Phone.may_call(MethodName::SaveAppPreferences));
        for method in [MethodName::ListThemes, MethodName::SaveTheme, MethodName::RemoveTheme, MethodName::SelectThemes, MethodName::SaveThemePack, MethodName::SearchOpenVsx, MethodName::DownloadOpenVsxPack, MethodName::GetThemeDraft, MethodName::ShareTheme, MethodName::BrowseThemeList, MethodName::TakeListedTheme, MethodName::TakeLinkedTheme, MethodName::ReadListedPicture, MethodName::PublishTheme, MethodName::ListMyListedThemes, MethodName::ListWaitingThemes, MethodName::ActOnListedTheme] {
            assert!(!Principal::Phone.may_call(method), "{method:?}");
        }
        assert!(Principal::Phone.may_call(MethodName::ListSessions));
        assert!(Principal::Token.receives("notes/page_changed"));
        assert!(!Principal::Phone.receives("notes/page_changed"));
        assert!(Principal::Phone.receives("terminal-frame"));
        let merge = serde_json::json!({"workspaceId": "w", "action": {"kind": "merge", "number": 1, "strategy": "squash"}});
        let comment = serde_json::json!({"workspaceId": "w", "action": {"kind": "comment", "number": 1, "body": "hi", "target": "pullRequest"}});
        assert!(Principal::Phone.may_send(MethodName::GithubPrepareAct, Some(&merge)));
        assert!(!Principal::Phone.may_send(MethodName::GithubPrepareAct, Some(&comment)));
        assert!(Principal::Token.may_send(MethodName::GithubPrepareAct, Some(&comment)));
    }

    #[test]
    fn a_slot_is_reserved_only_below_the_cap() {
        let count = AtomicUsize::new(0);
        assert!(reserve_slot(&count, 2));
        assert!(reserve_slot(&count, 2));
        assert!(!reserve_slot(&count, 2));
        assert_eq!(count.load(Ordering::SeqCst), 2, "a refusal must not leak a slot");
    }

    #[test]
    fn racing_reservations_at_the_edge_admit_exactly_the_remaining_slots() {
        for _ in 0..200 {
            let cap = 32;
            let count = Arc::new(AtomicUsize::new(cap - 1));
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let admitted: usize = (0..2)
                .map(|_| {
                    let (count, barrier) = (count.clone(), barrier.clone());
                    std::thread::spawn(move || {
                        barrier.wait();
                        reserve_slot(&count, cap) as usize
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .sum();
            assert_eq!(admitted, 1);
            assert_eq!(count.load(Ordering::SeqCst), cap);
        }
    }

    #[test]
    fn unix_sink_close_interrupts_a_blocked_write_without_waiting_for_the_mutex() {
        let (server_end, peer_end) = UnixStream::pair().unwrap();
        let state = DaemonState::for_tests(Duration::from_secs(30));
        let sink = Arc::new(UnixSink::new(server_end, state).unwrap());

        let writes = Arc::new(AtomicUsize::new(0));
        let writer_sink = sink.clone();
        let writer_count = writes.clone();
        let writer = std::thread::spawn(move || {
            let payload = vec![b'x'; 64 * 1024];
            loop {
                match writer_sink.send(&payload) {
                    Ok(()) => {
                        writer_count.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(error) => return error,
                }
            }
        });

        // Wait until the socket buffer is full and the writer is actively
        // blocked inside `send()` while holding the writer mutex.
        let blocked_deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let before = writes.load(Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(60));
            if writes.load(Ordering::SeqCst) == before && sink.writer.try_lock().is_err() {
                break;
            }
            assert!(
                Instant::now() < blocked_deadline,
                "writer never blocked on a full socket buffer"
            );
        }

        // `close()` must interrupt the blocked write without acquiring the
        // writer mutex, and the blocked writer must exit far sooner than the
        // 30-second write timeout.
        let close_started = Instant::now();
        sink.close();
        assert!(
            close_started.elapsed() < Duration::from_millis(200),
            "close() waited on the writer mutex: {:?}",
            close_started.elapsed()
        );
        let error = writer.join().unwrap();
        assert!(
            close_started.elapsed() < Duration::from_secs(2),
            "blocked write did not wake promptly after close(): {:?} ({error})",
            close_started.elapsed()
        );
        drop(peer_end);
    }

    #[test]
    fn unix_sink_finishes_a_large_frame_for_a_slow_peer_that_keeps_reading() {
        let (server_end, mut peer_end) = UnixStream::pair().unwrap();
        let timeout = Duration::from_secs(1);
        let sink = UnixSink::new(server_end, DaemonState::for_tests(timeout)).unwrap();
        let burst = 256 * 1024;
        let payload = vec![b's'; 8 * burst];
        let expected = payload.len() + 1;

        // Read a burst, then pause for longer than one write slice and well
        // short of the timeout: the writer keeps seeing a full buffer, but the
        // peer never stops reading for anything near the timeout. The pauses
        // alone add up to more than two timeouts.
        let reader = std::thread::spawn(move || {
            let mut chunk = vec![0u8; 64 * 1024];
            let mut total = 0;
            let mut next_pause = burst;
            while total < expected {
                match peer_end.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => total += count,
                }
                if total >= next_pause {
                    next_pause += burst;
                    std::thread::sleep(POLL_INTERVAL + Duration::from_millis(100));
                }
            }
            total
        });

        let started = Instant::now();
        let sent = sink.send(&payload);
        let took = started.elapsed();
        assert!(sent.is_ok(), "a peer that kept reading was cut off after {took:?}: {sent:?}");
        assert!(took > timeout, "the frame must outlast one timeout to prove anything: {took:?}");
        assert_eq!(reader.join().unwrap(), expected);
        assert!(!sink.closed.load(Ordering::SeqCst));
    }

    #[test]
    fn unix_sink_send_times_out_and_closes_when_peer_stops_reading() {
        let (server_end, peer_end) = UnixStream::pair().unwrap();
        let state = DaemonState::for_tests(Duration::from_millis(250));
        let sink = UnixSink::new(server_end, state).unwrap();
        let payload = vec![b'y'; 64 * 1024];

        let started = Instant::now();
        let error = loop {
            match sink.send(&payload) {
                Ok(()) => assert!(
                    started.elapsed() < Duration::from_secs(5),
                    "socket buffer never filled"
                ),
                Err(error) => break error,
            }
        };
        assert_eq!(error.kind(), ErrorKind::TimedOut, "unexpected write error: {error}");
        assert!(sink.closed.load(Ordering::SeqCst), "a timed-out sink must close itself");
        drop(peer_end);
    }
}
