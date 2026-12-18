use crate::remote::{refuse_overloaded, DeadlineStream, CLOSE_FRAME_TIMEOUT, POLL_INTERVAL};
use crate::server::{
    admit_state, handle_connection, overloaded_response, reserve_slot, Frame, FrameSink, FrameSource, Principal,
};
use crate::{DaemonState, EventHub, MAX_FRAME_BYTES};
use bridge_core::phone_link::{self, SignInError};
use bridge_core::BridgeCore;
use bridge_phone_link::{
    respond, AuthReply, AuthRequest, Opener, PayloadKind, RejectCode, Sealer, MAX_HANDSHAKE_TEXT_BYTES, MIN_FRAME_LEN,
    MIN_PHONE_API_VERSION, PHONE_API_VERSION,
};
use bridge_protocol::{MethodName, NotificationName};
use rand_core::OsRng;
use std::io::ErrorKind;
use std::net::{IpAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::{header, StatusCode};
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{Error as WsError, Message, WebSocket};

pub(crate) const PHONE_METHODS: &[MethodName] = &[
    MethodName::Health,
    MethodName::GetAppState,
    MethodName::ListSessions,
    MethodName::GetSession,
    MethodName::GetSessionForestDigest,
    MethodName::GetEarlierEntries,
    MethodName::ReplaySessionEvents,
    MethodName::SubmitInput,
    MethodName::SendTurn,
    MethodName::InterruptTurn,
    MethodName::ResolveApproval,
    MethodName::ResolveQuestion,
    MethodName::ListAttention,
    MethodName::MarkAttentionSeen,
    MethodName::UnreadSummary,
    MethodName::ListTerminals,
    MethodName::CreateTerminal,
    MethodName::OpenTerminal,
    MethodName::WriteTerminal,
    MethodName::ResizeTerminal,
    MethodName::CloseTerminal,
    MethodName::GetTerminalSnapshot,
];

pub(crate) const PHONE_NOTIFICATIONS: &[NotificationName] = &[
    NotificationName::AgentEvent,
    NotificationName::StateChanged,
    NotificationName::SessionOutput,
    NotificationName::SessionStartup,
    NotificationName::TerminalFrame,
    NotificationName::TerminalExited,
    NotificationName::AttentionChanged,
    NotificationName::StreamLagged,
];

pub(crate) const MAX_SIGNING_IN: usize = 8;

const ACCEPT_POLL: Duration = Duration::from_millis(50);
const IDLE_POLL: Duration = Duration::from_millis(200);
const RECHECK: Duration = Duration::from_secs(5);

pub(crate) type Addresses = Arc<dyn Fn() -> Vec<IpAddr> + Send + Sync>;

pub(crate) fn advertised() -> Addresses {
    Arc::new(phone_link::listen_addresses)
}

struct Bound {
    asked: u16,
    port: u16,
    sockets: Vec<(IpAddr, TcpListener)>,
}

pub(crate) fn supervise(core: Arc<BridgeCore>, state: Arc<DaemonState>, events: EventHub, addresses: Addresses) {
    core.phone_link.mark_supervised();
    let mut bound: Option<Bound> = None;
    let signing_in = Arc::new(AtomicUsize::new(0));
    let mut recheck_at = Instant::now();
    let mut changed = true;
    while !state.shutting_down.load(Ordering::SeqCst) {
        if changed || Instant::now() >= recheck_at {
            recheck_at = Instant::now() + RECHECK;
            let wanted = match phone_link::settings(&core) {
                Ok(settings) => settings.enabled.then_some(settings.port),
                Err(error) => {
                    core.phone_link.report(None, Some(error.to_string()));
                    None
                }
            };
            match wanted {
                None => {
                    if bound.take().is_some() {
                        core.phone_link.report(None, None);
                    }
                }
                Some(port) => {
                    let report = follow(&core, &mut bound, port, addresses());
                    core.phone_link.report(report.as_ref().ok().copied(), report.err());
                }
            }
        }
        changed = match &bound {
            Some(listening) if !listening.sockets.is_empty() => {
                for (_, listener) in &listening.sockets {
                    accept_ready(&core, &state, &events, &signing_in, listener);
                }
                core.phone_link.wait_for_change(ACCEPT_POLL)
            }
            _ => core.phone_link.wait_for_change(IDLE_POLL),
        };
    }
    core.phone_link.report(None, None);
}

fn follow(core: &BridgeCore, bound: &mut Option<Bound>, port: u16, addresses: Vec<IpAddr>) -> Result<u16, String> {
    if addresses.is_empty() {
        *bound = None;
        return Err("This Mac has no address a phone on your network can reach. Connect to Wi-Fi or Tailscale.".into());
    }
    match bound {
        Some(listening) if listening.asked == port && !listening.sockets.is_empty() => {
            listening.sockets.retain(|(address, _)| addresses.contains(address));
            for address in addresses {
                if !listening.sockets.iter().any(|(bound, _)| *bound == address) {
                    if let Ok(listener) = listen(address, listening.port) {
                        listening.sockets.push((address, listener));
                    }
                }
            }
            if listening.sockets.is_empty() {
                *bound = None;
                return Err(format!("Bridge could not listen for phones on port {port}."));
            }
            Ok(listening.port)
        }
        _ => {
            *bound = None;
            let fresh = bind(core, &addresses, port)?;
            let listening = fresh.port;
            *bound = Some(fresh);
            Ok(listening)
        }
    }
}

fn listen(address: IpAddr, port: u16) -> std::io::Result<TcpListener> {
    let listener = TcpListener::bind((address, port))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

fn bind(core: &BridgeCore, addresses: &[IpAddr], port: u16) -> Result<Bound, String> {
    phone_link::host_key(core).map_err(|error| error.to_string())?;
    let Some((first, rest)) = addresses.split_first() else {
        return Err("This Mac has no address a phone on your network can reach.".into());
    };
    let could_not = |error: std::io::Error| format!("Bridge could not listen for phones: {error}");
    let (asked, listener) = match listen(*first, port) {
        Ok(listener) => (port, listener),
        Err(error) if error.kind() == ErrorKind::AddrInUse && port != 0 => {
            if phone_link::has_paired_phones(core).unwrap_or(true) {
                return Err(format!(
                    "Port {port} is in use by another app, so your paired phones can't reach this Mac. \
                     Quit that app, or reset pairing to move to a free port."
                ));
            }
            let listener = listen(*first, 0).map_err(could_not)?;
            let moved = listener.local_addr().map_err(could_not)?.port();
            let asked = if phone_link::keep_port(core, port, moved).is_ok() { moved } else { port };
            (asked, listener)
        }
        Err(error) => return Err(format!("Bridge could not listen for phones on port {port}: {error}")),
    };
    let actual = listener.local_addr().map_err(could_not)?.port();
    let mut sockets = vec![(*first, listener)];
    for address in rest {
        if let Ok(listener) = listen(*address, actual) {
            sockets.push((*address, listener));
        }
    }
    Ok(Bound { asked, port: actual, sockets })
}

fn accept_ready(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    events: &EventHub,
    signing_in: &Arc<AtomicUsize>,
    listener: &TcpListener,
) {
    loop {
        match listener.accept() {
            Ok((stream, peer)) => admit(core, state, events, signing_in, stream, peer.ip()),
            Err(_) => return,
        }
    }
}

fn admit(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    events: &EventHub,
    signing_in: &Arc<AtomicUsize>,
    stream: TcpStream,
    peer: IpAddr,
) {
    if stream.set_nonblocking(false).is_err() {
        return;
    }
    if !reserve_slot(signing_in, MAX_SIGNING_IN) {
        refuse_overloaded(stream);
        return;
    }
    let pending = Slot(signing_in.clone());
    let accepted_at = Instant::now();
    let (core, state, events) = (core.clone(), state.clone(), events.clone());
    let spawned = std::thread::Builder::new().name("bridged-phone".into()).spawn(move || {
        drop(serve(&core, &state, &events, stream, peer, accepted_at, pending));
    });
    drop(spawned);
}

struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

enum Fault {
    Peer,
    Throttled,
    Mac,
}

fn serve(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    events: &EventHub,
    stream: TcpStream,
    peer: IpAddr,
    accepted_at: Instant,
    signing_in: Slot,
) -> std::io::Result<()> {
    let deadline = accepted_at + state.handshake_timeout;
    let control = stream.try_clone()?;
    let closed = Arc::new(AtomicBool::new(false));
    let initial_write_timeout = state.write_timeout().min(POLL_INTERVAL).max(Duration::from_millis(1));
    stream.set_write_timeout(Some(initial_write_timeout))?;
    let stream = DeadlineStream {
        stream,
        read_deadline: Some(deadline),
        write_deadline: Some(deadline),
        current_write_timeout: initial_write_timeout,
        closed: closed.clone(),
        state: state.clone(),
    };
    let Some(mut socket) = upgrade(stream) else {
        core.phone_link.sign_in_failed(peer);
        return Ok(());
    };
    let seen = core.phone_link.epoch();
    let (device_id, mut sealer, opener) = match sign_in(core, &mut socket, peer) {
        Ok(signed) => signed,
        Err(fault) => {
            if matches!(fault, Fault::Peer) {
                core.phone_link.sign_in_failed(peer);
            }
            socket.get_mut().write_deadline = Some(Instant::now() + CLOSE_FRAME_TIMEOUT);
            drop(socket.close(None));
            drop(socket.flush());
            return Ok(());
        }
    };
    phone_link::signed_in(core, peer);
    drop(signing_in);
    if !admit_state(state) {
        refuse_signed_in_overloaded(&mut socket, &mut sealer);
        return Ok(());
    }
    let _daemon_slot = DaemonSlot(state.clone());
    socket.set_config(signed_in_config);
    socket.get_mut().read_deadline = None;
    socket.get_mut().write_deadline = None;
    socket.get_ref().stream.set_read_timeout(Some(POLL_INTERVAL))?;
    let _connected = core.phone_link.connect(&device_id);
    let link = Arc::new(PhoneLink { wire: Mutex::new(Wire { socket, sealer }), control, closed });
    let source = PhoneSource { link: link.clone(), opener, deadline, core: core.clone(), device_id, seen };
    handle_connection(core, state, events, source, link, Principal::Phone)
}

struct DaemonSlot(Arc<DaemonState>);

impl Drop for DaemonSlot {
    fn drop(&mut self) {
        self.0.connections.fetch_sub(1, Ordering::SeqCst);
    }
}

fn refuse_signed_in_overloaded(socket: &mut WebSocket<DeadlineStream>, sealer: &mut Sealer) {
    if let Ok(frame) = serde_json::to_vec(&overloaded_response()) {
        if let Ok(sealed) = sealer.seal(PayloadKind::Text, &frame) {
            drop(socket.send(Message::binary(sealed)));
        }
    }
    socket.get_mut().write_deadline = Some(Instant::now() + CLOSE_FRAME_TIMEOUT);
    drop(socket.close(None));
    drop(socket.flush());
}

const SIGN_IN_MESSAGE_LIMIT: usize = 8 * 1024;

fn signed_in_config(config: &mut WebSocketConfig) {
    let limit = MAX_FRAME_BYTES + MIN_FRAME_LEN;
    *config = config.max_message_size(Some(limit)).max_frame_size(Some(limit));
}

fn upgrade(stream: DeadlineStream) -> Option<WebSocket<DeadlineStream>> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(SIGN_IN_MESSAGE_LIMIT))
        .max_frame_size(Some(SIGN_IN_MESSAGE_LIMIT));
    let check = |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
        let refuse = |status: StatusCode, reason: String| {
            let mut refusal = ErrorResponse::new(Some(reason));
            *refusal.status_mut() = status;
            Err(refusal)
        };
        if request.uri().path() != "/" {
            return refuse(StatusCode::NOT_FOUND, "not found".into());
        }
        let origin = request.headers().get(header::ORIGIN).map(|value| value.to_str().unwrap_or("?"));
        let host = request.headers().get(header::HOST).and_then(|value| value.to_str().ok());
        if !origin_allowed(origin, host) {
            return refuse(StatusCode::FORBIDDEN, "this listener is for Bridge for iPhone".into());
        }
        Ok(response)
    };
    tungstenite::accept_hdr_with_config(stream, check, Some(config)).ok()
}

fn origin_allowed(origin: Option<&str>, host: Option<&str>) -> bool {
    let Some(origin) = origin else { return true };
    let Some(host) = host else { return false };
    let host = host.trim().to_ascii_lowercase();
    if origin.trim().to_ascii_lowercase() != format!("http://{host}") {
        return false;
    }
    let name = match host.strip_prefix('[') {
        Some(bracketed) => bracketed.split_once(']').map(|(name, _)| name),
        None => Some(host.rsplit_once(':').map_or(host.as_str(), |(name, _)| name)),
    };
    name.is_some_and(|name| name.parse::<IpAddr>().is_ok() || (name.ends_with(".local") && name.len() > ".local".len()))
}

fn sign_in(core: &BridgeCore, socket: &mut WebSocket<DeadlineStream>, peer: IpAddr) -> Result<(String, Sealer, Opener), Fault> {
    let hello = match socket.read() {
        Ok(Message::Text(text)) if text.len() <= MAX_HANDSHAKE_TEXT_BYTES => text,
        _ => return Err(Fault::Peer),
    };
    let host = phone_link::host_key(core).map_err(|_| Fault::Mac)?;
    let (ready, mut session) = respond(&mut OsRng, &host, hello.as_str()).map_err(|_| Fault::Peer)?;
    socket.send(Message::text(ready)).map_err(|_| Fault::Peer)?;
    let frame = match socket.read() {
        Ok(Message::Binary(frame)) => frame,
        _ => return Err(Fault::Peer),
    };
    let request = match session.open(&frame) {
        Ok((PayloadKind::Text, payload)) => {
            let text = std::str::from_utf8(&payload).map_err(|_| Fault::Peer)?;
            AuthRequest::parse(text).map_err(|_| Fault::Peer)?
        }
        _ => return Err(Fault::Peer),
    };
    let transcript_hash = *session.transcript_hash();
    let verdict = if core.phone_link.allows(peer) {
        phone_link::sign_in(core, &request, &transcript_hash)
    } else {
        Err(SignInError::Rejected(RejectCode::Throttled))
    };
    let (reply, outcome) = match verdict {
        Ok(device_id) => (
            AuthReply::Authenticated {
                device_id: device_id.clone(),
                protocol_version: PHONE_API_VERSION,
                min_phone_version: MIN_PHONE_API_VERSION,
            },
            Ok(device_id),
        ),
        Err(SignInError::Rejected(RejectCode::Throttled)) => (AuthReply::Rejected(RejectCode::Throttled), Err(Fault::Throttled)),
        Err(SignInError::Rejected(code)) => (AuthReply::Rejected(code), Err(Fault::Peer)),
        Err(SignInError::Failed(error)) => {
            bridge_core::diagnostics::record(&format!("bridged: phone sign-in failed on this Mac: {error}"));
            return Err(Fault::Mac);
        }
    };
    let sealed = session.seal_text(&reply.to_text()).map_err(|_| Fault::Mac)?;
    socket.send(Message::binary(sealed)).map_err(|_| Fault::Peer)?;
    let device_id = outcome?;
    let (sealer, opener) = session.split();
    Ok((device_id, sealer, opener))
}

struct Wire {
    socket: WebSocket<DeadlineStream>,
    sealer: Sealer,
}

struct PhoneLink {
    wire: Mutex<Wire>,
    control: TcpStream,
    closed: Arc<AtomicBool>,
}

fn closed_error() -> std::io::Error {
    std::io::Error::new(ErrorKind::BrokenPipe, "connection closed")
}

impl FrameSink for PhoneLink {
    fn send(&self, frame: &[u8]) -> std::io::Result<()> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(closed_error());
        }
        let result = {
            let mut wire = self.wire.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.closed.load(Ordering::SeqCst) {
                return Err(closed_error());
            }
            match wire.sealer.seal(PayloadKind::Text, frame) {
                Ok(sealed) => wire.socket.send(Message::binary(sealed)),
                Err(error) => Err(WsError::Io(std::io::Error::other(error))),
            }
        };
        result.map_err(|error| {
            self.close();
            match error {
                WsError::ConnectionClosed | WsError::AlreadyClosed => closed_error(),
                WsError::Io(error) => error,
                other => std::io::Error::other(other),
            }
        })
    }

    fn close(&self) {
        if !self.closed.load(Ordering::SeqCst) {
            if let Ok(mut wire) = self.wire.try_lock() {
                if !self.closed.load(Ordering::SeqCst) {
                    wire.socket.get_mut().write_deadline = Some(Instant::now() + CLOSE_FRAME_TIMEOUT);
                    drop(wire.socket.close(None));
                    drop(wire.socket.flush());
                    wire.socket.get_mut().write_deadline = None;
                }
            }
        }
        self.closed.store(true, Ordering::SeqCst);
        drop(self.control.shutdown(std::net::Shutdown::Both));
    }
}

struct PhoneSource {
    link: Arc<PhoneLink>,
    opener: Opener,
    deadline: Instant,
    core: Arc<BridgeCore>,
    device_id: String,
    seen: u64,
}

impl FrameSource for PhoneSource {
    fn handshake_deadline(&self) -> Option<Instant> {
        Some(self.deadline)
    }

    fn next(&mut self) -> std::io::Result<Frame> {
        if self.link.closed.load(Ordering::SeqCst) {
            return Ok(Frame::Eof);
        }
        if !phone_link::still_allowed(&self.core, &self.device_id, &mut self.seen) {
            self.link.close();
            return Ok(Frame::Eof);
        }
        let message = {
            let mut wire = self.link.wire.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.link.closed.load(Ordering::SeqCst) {
                return Ok(Frame::Eof);
            }
            wire.socket.read()
        };
        match message {
            Ok(Message::Binary(frame)) => match self.opener.open(&frame) {
                Ok((PayloadKind::Text, payload)) => Ok(Frame::Line(payload)),
                Ok((PayloadKind::Binary, _)) => Err(invalid("the phone sent bytes where a request belongs")),
                Err(_) => Err(invalid("the phone sent a frame that did not open")),
            },
            Ok(Message::Text(_)) => Err(invalid("plaintext after the handshake")),
            Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => Ok(Frame::Idle),
            Ok(Message::Close(_)) | Err(WsError::ConnectionClosed | WsError::AlreadyClosed) => Ok(Frame::Eof),
            Err(WsError::Capacity(_)) => Ok(Frame::TooLong),
            Err(WsError::Io(error)) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                std::thread::sleep(Duration::from_millis(2));
                Ok(Frame::Idle)
            }
            Err(WsError::Io(error)) => Err(error),
            Err(other) => Err(invalid(&other.to_string())),
        }
    }
}

fn invalid(message: &str) -> std::io::Error {
    std::io::Error::new(ErrorKind::InvalidData, message.to_owned())
}

#[cfg(test)]
mod tests;
