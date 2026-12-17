//! Live co-editing of a synced page (artifacts A7, `docs/artifacts.md`).
//!
//! The page open in Notes gets a WebSocket to its `PageRoom`
//! (`GET /v1/pages/:page_id/ws`, `cloud/src/page-room.ts`). Over it, this
//! install's edits go up one row at a time as they are written, everyone
//! else's come down as they land, and carets travel as sticky positions.
//! The pass stays the source of truth: a socket only moves `page_sync`
//! forward (`pushed_n` over the rows the room acked, `pulled_seq` over the
//! seqs it applied in order), so whatever the socket missed, the next pass
//! sends or pulls, and nothing goes twice.
//!
//! One coordinator ([`Realtime`]), one thread per open socket. Switching
//! pages keeps the old socket for two minutes, then closes it. A dropped
//! socket reconnects with jittered backoff from 500 ms to 30 s; a refusal
//! (`403`, `404`, close `4403`) stops until the page is opened again.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use base64::Engine;
use bridge_protocol::messages as wire;
use serde_json::{json, Map, Value};

use crate::cloud_sync::notes::{live_apply, live_images_pending, live_progress, live_rows, live_start, LiveStart, LiveUpdate};
use crate::notes::doc;
use crate::notes::service::NotesService;
use crate::runtime::BridgeCore;
use crate::BridgeError;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// A page left behind keeps its socket this long, so flipping back is instant.
const LINGER: Duration = Duration::from_secs(120);
/// How often the socket thread looks for local rows and commands.
const TICK: Duration = Duration::from_millis(50);
const PING_EVERY: Duration = Duration::from_secs(30);
const BACKOFF_FIRST: Duration = Duration::from_millis(500);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
/// A caret nobody refreshed in this long is gone.
const PEER_STALE: Duration = Duration::from_secs(60);
/// At most this many caret frames a second, under the room's 10.
const AWARENESS_EVERY: Duration = Duration::from_millis(120);
/// Rows sent and not yet acked before the thread waits for acks.
const MAX_IN_FLIGHT: usize = 32;
/// While room rows wait to be written, a read waits only this long for the
/// next one: a burst lands in one write, and a lone row is not held back.
const GATHER: Duration = Duration::from_millis(2);
/// Rows wait at most this long, or until this many came, before the write.
const GATHER_MAX: Duration = Duration::from_millis(30);
const GATHER_ROWS: usize = 256;

// ---------------------------------------------------------------- frames

/// The room's frame kinds (`cloud/src/live-frames.ts`).
pub(crate) mod kind {
    pub const SYNC_STEP1: u8 = 1;
    pub const SYNC_UPDATE: u8 = 2;
    pub const SYNC_ACK: u8 = 3;
    pub const SYNC_BROADCAST: u8 = 4;
    pub const AWARENESS: u8 = 5;
    pub const AWARENESS_REMOVE: u8 = 6;
    pub const ERROR: u8 = 7;
    pub const SYNC_STEP2: u8 = 8;
    pub const COMMENTS_CHANGED: u8 = 9;
}

const FRAME_VERSION: u8 = 1;
const MAX_HEADER_BYTES: usize = 256 * 1024;

/// A decoded frame: its kind, JSON header and body bytes.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Frame {
    pub kind: u8,
    pub header: Map<String, Value>,
    pub body: Vec<u8>,
}

/// `[version=1, kind, u32 BE header length, JSON header, body]`.
pub(crate) fn encode_frame(kind: u8, header: &Value, body: &[u8]) -> Vec<u8> {
    let head = serde_json::to_vec(header).unwrap_or_else(|_| b"{}".to_vec());
    let mut out = Vec::with_capacity(6 + head.len() + body.len());
    out.push(FRAME_VERSION);
    out.push(kind);
    out.extend_from_slice(&(head.len() as u32).to_be_bytes());
    out.extend_from_slice(&head);
    out.extend_from_slice(body);
    out
}

/// A frame, or `None` for anything that is not one.
pub(crate) fn decode_frame(bytes: &[u8]) -> Option<Frame> {
    if bytes.len() < 6 || bytes[0] != FRAME_VERSION {
        return None;
    }
    let length = u32::from_be_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]) as usize;
    if length > MAX_HEADER_BYTES || 6 + length > bytes.len() {
        return None;
    }
    let Ok(Value::Object(header)) = serde_json::from_slice::<Value>(&bytes[6..6 + length]) else { return None };
    Some(Frame { kind: bytes[1], header, body: bytes[6 + length..].to_vec() })
}

fn text_of<'a>(header: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    header.get(key).and_then(Value::as_str)
}

fn seq_of(header: &Map<String, Value>, key: &str) -> Option<u64> {
    header.get(key).and_then(Value::as_u64)
}

// ---------------------------------------------------------------- sockets

/// What a socket hands back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LiveMessage {
    Binary(Vec<u8>),
    Text(String),
    /// The other end closed, with its code when it gave one.
    Close(Option<u16>),
}

/// One open socket to a page's room.
pub(crate) trait LiveSocket: Send {
    fn send_binary(&mut self, bytes: Vec<u8>) -> Result<(), ()>;
    fn send_text(&mut self, text: &str) -> Result<(), ()>;
    /// One message, or `None` when nothing came within a tick.
    fn recv(&mut self) -> Result<Option<LiveMessage>, ()>;
    /// How long `recv` waits from now on.
    fn set_wait(&mut self, _wait: Duration) {}
    fn close(&mut self, code: u16);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConnectError {
    /// Cloud said no (`403`, `404`): stop until the page is opened again.
    Refused,
    /// Anything else: try again later.
    Unreachable,
}

/// Opens sockets. The app's goes to Bridge Cloud; a test's to a room in memory.
pub(crate) trait Connector: Send + Sync {
    fn connect(&self, page_id: &str) -> Result<Box<dyn LiveSocket>, ConnectError>;
}

/// What a socket thread tells the rest of Bridge.
pub(crate) trait LiveEvents: Send + Sync {
    fn presence(&self, change: wire::NotePresenceChanged);
    fn comments(&self, change: wire::NoteCommentsChanged);
    /// Ask for a pass now: the socket found something only a pass can do.
    fn wake_pass(&self);
}

// ---------------------------------------------------------------- coordinator

enum Command {
    /// A local write to the page: send it within a tick.
    Local,
    Cursor(Option<wire::PageCursor>),
    /// Close at this time unless the page is opened again.
    Linger(Instant),
    /// The page is open again.
    Keep,
    Stop,
}

struct Handle {
    commands: Sender<Command>,
    state: Arc<Mutex<wire::LivePageState>>,
}

impl Handle {
    fn state(&self) -> wire::LivePageState {
        *self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Every open socket and which page is in front.
#[derive(Default)]
pub struct Realtime {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    active: Option<String>,
    sockets: HashMap<String, Handle>,
}

impl Realtime {
    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// A local write: the page's socket, if it has one, sends it now.
    pub fn local_change(&self, page_id: &str) {
        if let Some(handle) = self.inner().sockets.get(page_id) {
            drop(handle.commands.send(Command::Local));
        }
    }

    /// Close every socket, as on sign-out.
    pub fn stop_all(&self) {
        let mut inner = self.inner();
        inner.active = None;
        for (_, handle) in inner.sockets.drain() {
            drop(handle.commands.send(Command::Stop));
        }
    }

    /// Bring `page_id` to the front, opening its socket with `open` when it
    /// has none; the page in front before lingers. Answers its state.
    fn activate(&self, page_id: Option<&str>, cursor: Option<wire::PageCursor>, open: impl FnOnce() -> Option<Handle>) -> wire::LivePageState {
        let mut inner = self.inner();
        inner.sockets.retain(|_, handle| !matches!(handle.state(), wire::LivePageState::Off));
        let previous = inner.active.take();
        if let Some(previous) = previous.as_deref().filter(|previous| Some(*previous) != page_id) {
            if let Some(handle) = inner.sockets.get(previous) {
                drop(handle.commands.send(Command::Linger(Instant::now() + LINGER)));
            }
        }
        let Some(page_id) = page_id else { return wire::LivePageState::Off };
        let reused = inner.sockets.get(page_id).and_then(|handle| {
            if matches!(handle.state(), wire::LivePageState::Refused) {
                return None;
            }
            drop(handle.commands.send(Command::Keep));
            drop(handle.commands.send(Command::Cursor(cursor.clone())));
            Some(handle.state())
        });
        if let Some(state) = reused {
            inner.active = Some(page_id.to_owned());
            return state;
        }
        inner.sockets.remove(page_id);
        let Some(handle) = open() else { return wire::LivePageState::Off };
        drop(handle.commands.send(Command::Cursor(cursor)));
        let state = handle.state();
        inner.sockets.insert(page_id.to_owned(), handle);
        inner.active = Some(page_id.to_owned());
        state
    }
}

/// `notes/set_active_page`: the page in front of the person, and their caret.
pub fn set_active_page(core: &Arc<BridgeCore>, params: &wire::SetActivePageParams) -> Result<wire::ActivePage, BridgeError> {
    let page_id = params.page_id.as_deref();
    let live = core.realtime.activate(page_id, params.cursor.clone(), || {
        let page_id = page_id?;
        let config = crate::cloud_sync::Config::resolve()?;
        let start = live_start(&core.notes, page_id).ok().flatten()?;
        let connector: Arc<dyn Connector> = Arc::new(CloudConnector { core: Arc::downgrade(core), config });
        let events: Arc<dyn LiveEvents> = Arc::new(CoreEvents { core: Arc::downgrade(core) });
        Some(spawn(page_id, start, core.notes.clone(), connector, events))
    });
    Ok(wire::ActivePage { page_id: params.page_id.clone(), live })
}

struct CoreEvents {
    core: Weak<BridgeCore>,
}

impl LiveEvents for CoreEvents {
    fn presence(&self, change: wire::NotePresenceChanged) {
        if let Some(core) = self.core.upgrade() {
            core.events.publish(crate::events::CoreEvent::NotesPresenceChanged(change));
        }
    }
    fn comments(&self, change: wire::NoteCommentsChanged) {
        if let Some(core) = self.core.upgrade() {
            core.events.publish(crate::events::CoreEvent::NotesCommentsChanged(change));
        }
    }
    fn wake_pass(&self) {
        if let Some(core) = self.core.upgrade() {
            crate::cloud_sync::wake(&core);
        }
    }
}

fn spawn(page_id: &str, start: LiveStart, notes: Arc<NotesService>, connector: Arc<dyn Connector>, events: Arc<dyn LiveEvents>) -> Handle {
    let (commands, inbox) = mpsc::channel();
    let state = Arc::new(Mutex::new(wire::LivePageState::Connecting));
    let lane = Lane {
        page_id: page_id.to_owned(),
        start,
        notes,
        connector,
        events,
        state: state.clone(),
        inbox,
        cursor: None,
        linger: None,
    };
    let name = format!("notes-live-{}", page_id.get(..8).unwrap_or(page_id));
    if std::thread::Builder::new().name(name).spawn(move || lane.run()).is_err() {
        *state.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = wire::LivePageState::Off;
    }
    Handle { commands, state }
}

// ---------------------------------------------------------------- one socket

/// How a connection ended.
enum End {
    /// Closed on purpose: the thread ends.
    Stop,
    /// Cloud refused the page: the thread ends until it is opened again.
    Refused,
    /// Dropped: reconnect after a backoff.
    Dropped,
}

#[derive(Debug, Clone)]
struct Peer {
    person_id: String,
    display_name: String,
    color: String,
    anchor: Option<Vec<u8>>,
    head: Option<Vec<u8>>,
    block_hint: Option<String>,
    seen: Instant,
}

struct Lane {
    page_id: String,
    start: LiveStart,
    notes: Arc<NotesService>,
    connector: Arc<dyn Connector>,
    events: Arc<dyn LiveEvents>,
    state: Arc<Mutex<wire::LivePageState>>,
    inbox: Receiver<Command>,
    cursor: Option<wire::PageCursor>,
    linger: Option<Instant>,
}

/// One connection's own state; a reconnect starts a new one.
struct Session {
    socket: Box<dyn LiveSocket>,
    pulled_seq: u64,
    pushed_n: i64,
    /// Rows sent, oldest first, with whether the room acked each.
    in_flight: VecDeque<(i64, String, bool)>,
    /// The highest row sent on this connection.
    sent_n: i64,
    /// Waiting for the tail after a `sync_step1`; local rows wait too.
    catching_up: bool,
    peers: BTreeMap<String, Peer>,
    client_id: String,
    last_ping: Instant,
    last_awareness: Option<Instant>,
    awareness_due: bool,
    want_flush: bool,
    /// Carets need converting again: the text under them moved.
    presence_due: bool,
    last_presence: Instant,
    /// Room rows in order after `pulled_seq`, not written to the page yet.
    /// Writing one is a whole page write, so a burst goes in one.
    pending: Vec<LiveUpdate>,
    pending_since: Instant,
}

impl Lane {
    fn set_state(&self, state: wire::LivePageState) {
        *self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = state;
    }

    fn run(mut self) {
        let mut backoff = BACKOFF_FIRST;
        loop {
            if self.lingered_out() {
                break;
            }
            self.set_state(wire::LivePageState::Connecting);
            match self.connector.connect(&self.page_id) {
                Ok(socket) => {
                    let opened = Instant::now();
                    match self.live(socket) {
                        End::Stop => break,
                        End::Refused => {
                            self.set_state(wire::LivePageState::Refused);
                            self.announce(&BTreeMap::new());
                            return;
                        }
                        End::Dropped => {
                            if opened.elapsed() > Duration::from_secs(10) {
                                backoff = BACKOFF_FIRST;
                            }
                        }
                    }
                }
                Err(ConnectError::Refused) => {
                    self.set_state(wire::LivePageState::Refused);
                    self.announce(&BTreeMap::new());
                    return;
                }
                Err(ConnectError::Unreachable) => {}
            }
            self.set_state(wire::LivePageState::Offline);
            self.announce(&BTreeMap::new());
            if !self.wait(jitter(backoff)) {
                break;
            }
            backoff = (backoff * 2).min(BACKOFF_MAX);
        }
        self.set_state(wire::LivePageState::Off);
        self.announce(&BTreeMap::new());
    }

    fn lingered_out(&self) -> bool {
        self.linger.is_some_and(|at| Instant::now() >= at)
    }

    /// Sleep through a backoff, still taking commands. False to stop.
    fn wait(&mut self, delay: Duration) -> bool {
        let until = Instant::now() + delay;
        loop {
            let now = Instant::now();
            if now >= until {
                return true;
            }
            match self.inbox.recv_timeout(until - now) {
                Ok(Command::Stop) | Err(RecvTimeoutError::Disconnected) => return false,
                Ok(command) => {
                    self.take(command);
                    if self.lingered_out() {
                        return false;
                    }
                }
                Err(RecvTimeoutError::Timeout) => return true,
            }
        }
    }

    /// Apply a command that does not need a socket. False for `Stop`.
    fn take(&mut self, command: Command) -> bool {
        match command {
            Command::Local => {}
            Command::Cursor(cursor) => self.cursor = cursor,
            Command::Linger(at) => self.linger = Some(at),
            Command::Keep => self.linger = None,
            Command::Stop => return false,
        }
        true
    }

    fn live(&mut self, socket: Box<dyn LiveSocket>) -> End {
        // Read where the page is now: a pass may have moved it since.
        if let Ok(Some(start)) = live_start(&self.notes, &self.page_id) {
            self.start = start;
        }
        let mut session = Session {
            socket,
            pulled_seq: self.start.pulled_seq,
            pushed_n: self.start.pushed_n,
            in_flight: VecDeque::new(),
            sent_n: self.start.pushed_n,
            catching_up: true,
            peers: BTreeMap::new(),
            client_id: client_id(),
            last_ping: Instant::now(),
            last_awareness: None,
            awareness_due: true,
            want_flush: true,
            presence_due: false,
            last_presence: Instant::now(),
            pending: Vec::new(),
            pending_since: Instant::now(),
        };
        if self.step1(&mut session).is_err() {
            return End::Dropped;
        }
        loop {
            loop {
                match self.inbox.try_recv() {
                    Ok(Command::Stop) | Err(mpsc::TryRecvError::Disconnected) => {
                        drop(self.write_pending(&mut session));
                        session.socket.close(1000);
                        return End::Stop;
                    }
                    Ok(Command::Local) => {
                        session.want_flush = true;
                        session.presence_due = !session.peers.is_empty();
                    }
                    Ok(Command::Cursor(cursor)) => {
                        self.cursor = cursor;
                        session.awareness_due = true;
                    }
                    Ok(command) => {
                        self.take(command);
                    }
                    Err(mpsc::TryRecvError::Empty) => break,
                }
            }
            if self.lingered_out() {
                drop(self.write_pending(&mut session));
                session.socket.close(1000);
                return End::Stop;
            }
            if session.want_flush && !session.catching_up && self.flush(&mut session).is_err() {
                return End::Dropped;
            }
            if session.awareness_due && self.send_awareness(&mut session).is_err() {
                return End::Dropped;
            }
            if session.last_ping.elapsed() >= PING_EVERY {
                if session.socket.send_text("ping").is_err() {
                    return End::Dropped;
                }
                session.last_ping = Instant::now();
            }
            let before = session.peers.len();
            session.peers.retain(|_, peer| peer.seen.elapsed() < PEER_STALE);
            if session.peers.len() != before {
                session.presence_due = true;
            }
            // Converting carets loads the page: at most ten times a second.
            if session.presence_due && session.last_presence.elapsed() >= Duration::from_millis(100) {
                session.presence_due = false;
                session.last_presence = Instant::now();
                self.announce(&session.peers);
            }
            let received = session.socket.recv();
            let idle = matches!(received, Ok(None));
            match received {
                Ok(None) => {}
                Ok(Some(LiveMessage::Binary(bytes))) => {
                    if let Some(frame) = decode_frame(&bytes) {
                        if let Some(end) = self.handle(&mut session, frame) {
                            return end;
                        }
                    }
                }
                Ok(Some(LiveMessage::Text(_))) => {}
                Ok(Some(LiveMessage::Close(code))) => {
                    return if code == Some(4403) { End::Refused } else { End::Dropped };
                }
                Err(()) => return End::Dropped,
            }
            let due = idle || session.pending.len() >= GATHER_ROWS || session.pending_since.elapsed() >= GATHER_MAX;
            if due {
                if let Some(end) = self.write_pending(&mut session) {
                    return end;
                }
            }
        }
    }

    /// Write the room rows gathered so far to the page, in one go.
    fn write_pending(&self, session: &mut Session) -> Option<End> {
        if session.pending.is_empty() {
            return None;
        }
        session.socket.set_wait(TICK);
        let updates = std::mem::take(&mut session.pending);
        if let Err(reason) = live_apply(&self.notes, &self.start.space, &self.page_id, &updates) {
            eprintln!("[notes live] a page refused a room row: {reason}");
            return Some(End::Refused);
        }
        session.pulled_seq = updates.last().map_or(session.pulled_seq, |update| update.seq);
        drop(live_progress(&self.notes, &self.page_id, None, Some(session.pulled_seq)));
        session.presence_due |= !session.peers.is_empty();
        None
    }

    fn step1(&self, session: &mut Session) -> Result<(), ()> {
        session.catching_up = true;
        session.socket.send_binary(encode_frame(kind::SYNC_STEP1, &json!({ "lastSeq": session.pulled_seq }), &[]))
    }

    /// Send this device's rows the room has not had, one frame each.
    fn flush(&self, session: &mut Session) -> Result<(), ()> {
        session.want_flush = false;
        if self.start.legacy || live_images_pending(&self.notes, &self.start, &self.page_id) {
            // History still names local links, or images wait: the pass sends.
            if live_rows(&self.notes, &self.page_id, session.pushed_n).is_ok_and(|rows| !rows.is_empty()) {
                self.events.wake_pass();
            }
            return Ok(());
        }
        if session.in_flight.len() >= MAX_IN_FLIGHT {
            session.want_flush = true;
            return Ok(());
        }
        let Ok(rows) = live_rows(&self.notes, &self.page_id, session.sent_n.max(session.pushed_n)) else { return Ok(()) };
        for row in rows.into_iter().take(MAX_IN_FLIGHT - session.in_flight.len()) {
            let header = json!({ "updateId": row.update_id, "hlc": row.hlc, "actor": row.actor });
            session.socket.send_binary(encode_frame(kind::SYNC_UPDATE, &header, &row.bytes))?;
            session.in_flight.push_back((row.n, row.update_id, false));
            session.sent_n = row.n;
        }
        Ok(())
    }

    fn send_awareness(&self, session: &mut Session) -> Result<(), ()> {
        if session.last_awareness.is_some_and(|at| at.elapsed() < AWARENESS_EVERY) {
            return Ok(());
        }
        session.awareness_due = false;
        session.last_awareness = Some(Instant::now());
        let Some(cursor) = &self.cursor else {
            return session.socket.send_binary(encode_frame(kind::AWARENESS_REMOVE, &json!({ "clientId": session.client_id }), &[]));
        };
        let Ok((page, _)) = self.notes.with_db(|db| doc::load_page(db, &self.page_id, None)) else { return Ok(()) };
        let sticky = |utf16: u32| page.sticky_at_utf16(utf16).map(|bytes| B64.encode(bytes));
        let header = json!({
            "clientId": session.client_id,
            "anchor": sticky(cursor.anchor_utf16),
            "head": sticky(cursor.head_utf16),
            "blockHint": cursor.block_hint,
        });
        session.socket.send_binary(encode_frame(kind::AWARENESS, &header, &[]))
    }

    /// The room's answer to step1: the rows this page has not seen.
    fn on_step2(&mut self, session: &mut Session, frame: &Frame) -> Option<End> {
        let header = &frame.header;
        if header.get("snapshot").is_some_and(|snapshot| !snapshot.is_null()) {
            // Compacted past what this page has: only a pass reads
            // snapshots. Ask for one and wait for it here.
            self.events.wake_pass();
            return Some(End::Dropped);
        }
        let mut offset = 0usize;
        let mut updates = Vec::new();
        for row in header.get("updates").and_then(Value::as_array).into_iter().flatten() {
            let (Some(seq), Some(len)) = (row.get("seq").and_then(Value::as_u64), row.get("len").and_then(Value::as_u64)) else { return Some(End::Dropped) };
            let end = offset + len as usize;
            let Some(bytes) = frame.body.get(offset..end) else { return Some(End::Dropped) };
            offset = end;
            updates.push(LiveUpdate {
                seq,
                update_id: row.get("updateId").and_then(Value::as_str).unwrap_or_default().to_owned(),
                hlc: row.get("hlc").and_then(Value::as_str).unwrap_or_default().to_owned(),
                person_id: row.get("personId").and_then(Value::as_str).map(str::to_owned),
                actor: row.get("actor").and_then(Value::as_str).unwrap_or("system").to_owned(),
                bytes: bytes.to_vec(),
            });
        }
        if !updates.is_empty() {
            if let Err(reason) = live_apply(&self.notes, &self.start.space, &self.page_id, &updates) {
                eprintln!("[notes live] a page refused room rows: {reason}");
                return Some(End::Refused);
            }
            let last = updates.iter().map(|update| update.seq).max().unwrap_or(session.pulled_seq);
            session.pulled_seq = session.pulled_seq.max(last);
            drop(live_progress(&self.notes, &self.page_id, None, Some(session.pulled_seq)));
        }
        if header.get("more").and_then(Value::as_bool) != Some(true) {
            session.catching_up = false;
            session.want_flush = true;
            self.set_state(wire::LivePageState::Live);
            self.announce(&session.peers);
        }
        None
    }

    /// The room kept one of this page's rows.
    fn on_ack(&self, session: &mut Session, header: &serde_json::Map<String, Value>) {
        let update_id = text_of(header, "updateId").unwrap_or_default();
        if let Some(entry) = session.in_flight.iter_mut().find(|entry| entry.1 == update_id) {
            entry.2 = true;
        }
        let mut pushed = None;
        while session.in_flight.front().is_some_and(|entry| entry.2) {
            pushed = session.in_flight.pop_front().map(|entry| entry.0);
        }
        let mut pulled = None;
        if let Some(seq) = seq_of(header, "seq") {
            if seq == session.pulled_seq + 1 {
                session.pulled_seq = seq;
                pulled = Some(seq);
            }
        }
        if let Some(n) = pushed {
            session.pushed_n = session.pushed_n.max(n);
        }
        if pushed.is_some() || pulled.is_some() {
            drop(live_progress(&self.notes, &self.page_id, pushed, pulled));
        }
        session.want_flush = true;
    }

    /// One frame from the room. `Some` ends the connection.
    fn handle(&mut self, session: &mut Session, frame: Frame) -> Option<End> {
        let header = &frame.header;
        match frame.kind {
            kind::SYNC_STEP2 => {
                if let Some(end) = self.write_pending(session) {
                    return Some(end);
                }
                return self.on_step2(session, &frame);
            }
            kind::SYNC_ACK => self.on_ack(session, header),
            kind::SYNC_BROADCAST => {
                let seq = seq_of(header, "seq")?;
                let last = session.pending.last().map_or(session.pulled_seq, |update| update.seq);
                if seq <= last {
                    return None;
                }
                if seq != last + 1 || session.catching_up {
                    // A gap: write what came in order, then ask for the tail again.
                    if !session.catching_up {
                        if let Some(end) = self.write_pending(session) {
                            return Some(end);
                        }
                        if self.step1(session).is_err() {
                            return Some(End::Dropped);
                        }
                    }
                    return None;
                }
                if session.pending.is_empty() {
                    session.pending_since = Instant::now();
                    session.socket.set_wait(GATHER);
                }
                session.pending.push(LiveUpdate {
                    seq,
                    update_id: text_of(header, "updateId").unwrap_or_default().to_owned(),
                    hlc: text_of(header, "hlc").unwrap_or_default().to_owned(),
                    person_id: text_of(header, "personId").map(str::to_owned),
                    actor: text_of(header, "actor").unwrap_or("system").to_owned(),
                    bytes: frame.body,
                });
            }
            kind::AWARENESS => {
                let (Some(client), Some(person)) = (text_of(header, "clientId"), text_of(header, "personId")) else { return None };
                let decode = |key: &str| text_of(header, key).and_then(|value| B64.decode(value).ok());
                session.peers.insert(
                    client.to_owned(),
                    Peer {
                        person_id: person.to_owned(),
                        display_name: text_of(header, "displayName").unwrap_or("Someone").to_owned(),
                        color: text_of(header, "color").unwrap_or("#2563eb").to_owned(),
                        anchor: decode("anchor"),
                        head: decode("head"),
                        block_hint: text_of(header, "blockHint").map(str::to_owned),
                        seen: Instant::now(),
                    },
                );
                session.presence_due = true;
            }
            kind::AWARENESS_REMOVE => {
                if let Some(client) = text_of(header, "clientId") {
                    if session.peers.remove(client).is_some() {
                        session.presence_due = true;
                    }
                }
            }
            kind::COMMENTS_CHANGED => {
                self.events.comments(wire::NoteCommentsChanged { page_id: self.page_id.clone(), thread_id: text_of(header, "threadId").map(str::to_owned) });
            }
            kind::ERROR => {
                let code = text_of(header, "code").unwrap_or_default();
                eprintln!("[notes live] the room refused a frame: {code}");
                if code == "bad_update" {
                    // The pass sends what the socket could not, and reports it.
                    self.events.wake_pass();
                }
            }
            _ => {}
        }
        None
    }

    /// Tell the app who else is on the page, carets in this page's offsets.
    fn announce(&self, peers: &BTreeMap<String, Peer>) {
        let live = *self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let page = if peers.is_empty() { None } else { self.notes.with_db(|db| doc::load_page(db, &self.page_id, None)).ok().map(|(page, _)| page) };
        let at = |bytes: &Option<Vec<u8>>| bytes.as_deref().and_then(|bytes| page.as_ref()?.utf16_of_sticky(bytes));
        let peers = peers
            .values()
            .map(|peer| wire::NotePeer {
                person_id: peer.person_id.clone(),
                display_name: peer.display_name.clone(),
                color: peer.color.clone(),
                anchor_utf16: at(&peer.anchor),
                head_utf16: at(&peer.head),
                block_hint: peer.block_hint.clone(),
            })
            .collect();
        self.events.presence(wire::NotePresenceChanged { page_id: self.page_id.clone(), live, peers });
    }
}

fn random_bytes<const N: usize>() -> [u8; N] {
    use ring::rand::SecureRandom;
    let mut bytes = [0u8; N];
    if ring::rand::SystemRandom::new().fill(&mut bytes).is_err() {
        // No system randomness: the clock still tells sockets apart.
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_nanos());
        for (byte, source) in bytes.iter_mut().zip(nanos.to_le_bytes().iter().cycle()) {
            *byte = *source;
        }
    }
    bytes
}

fn client_id() -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<12>())
}

/// `delay` give or take a quarter, so sockets that dropped together do not
/// all come back together.
fn jitter(delay: Duration) -> Duration {
    let quarter = delay.as_millis() as u64 / 4;
    let spread = if quarter == 0 { 0 } else { u64::from_le_bytes(random_bytes::<8>()) % (2 * quarter + 1) };
    Duration::from_millis(delay.as_millis() as u64 - quarter + spread)
}

// ---------------------------------------------------------------- Bridge Cloud

/// Sockets to Bridge Cloud: a session's token and device, over TLS.
struct CloudConnector {
    core: Weak<BridgeCore>,
    config: crate::cloud_sync::Config,
}

impl Connector for CloudConnector {
    fn connect(&self, page_id: &str) -> Result<Box<dyn LiveSocket>, ConnectError> {
        let core = self.core.upgrade().ok_or(ConnectError::Refused)?;
        let auth = crate::cloud_sync::AccountAuth(core.clone());
        let session = crate::cloud_sync::engine::Session::open(&core, &self.config, &auth).map_err(|_| ConnectError::Unreachable)?;
        let (token, device) = session.bearer();
        let url = format!("{}/v1/pages/{}/ws", self.config.base_url, page_id);
        open_socket(&url, token, device).map(|socket| Box::new(socket) as Box<dyn LiveSocket>)
    }
}

/// A TCP stream, with TLS for `https` Clouds.
enum Stream {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>),
}

impl Stream {
    fn tcp(&self) -> &TcpStream {
        match self {
            Self::Plain(stream) => stream,
            Self::Tls(stream) => &stream.sock,
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(stream) => stream.read(buf),
            Self::Tls(stream) => stream.read(buf),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(stream) => stream.write(buf),
            Self::Tls(stream) => stream.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(stream) => stream.flush(),
            Self::Tls(stream) => stream.flush(),
        }
    }
}

struct CloudSocket(tungstenite::WebSocket<Stream>);

/// Open `wss://` (or `ws://` for a local Cloud) to `url`, an `https://` or
/// `http://` address, signed in with `token` as `device`.
fn open_socket(url: &str, token: &str, device: &str) -> Result<CloudSocket, ConnectError> {
    use tungstenite::client::IntoClientRequest;
    let parsed = reqwest::Url::parse(url).map_err(|_| ConnectError::Unreachable)?;
    let tls = match parsed.scheme() {
        "https" => true,
        "http" => false,
        _ => return Err(ConnectError::Unreachable),
    };
    let host = parsed.host_str().ok_or(ConnectError::Unreachable)?.to_owned();
    let port = parsed.port_or_known_default().ok_or(ConnectError::Unreachable)?;
    let address = (host.as_str(), port).to_socket_addrs().map_err(|_| ConnectError::Unreachable)?.next().ok_or(ConnectError::Unreachable)?;
    let tcp = TcpStream::connect_timeout(&address, Duration::from_secs(10)).map_err(|_| ConnectError::Unreachable)?;
    drop(tcp.set_nodelay(true));
    tcp.set_read_timeout(Some(Duration::from_secs(15))).map_err(|_| ConnectError::Unreachable)?;
    let stream = if tls {
        use rustls_platform_verifier::BuilderVerifierExt;
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .and_then(|builder| builder.with_platform_verifier())
            .map_err(|_| ConnectError::Unreachable)?
            .with_no_client_auth();
        let name = rustls::pki_types::ServerName::try_from(host.clone()).map_err(|_| ConnectError::Unreachable)?;
        let connection = rustls::ClientConnection::new(Arc::new(config), name).map_err(|_| ConnectError::Unreachable)?;
        Stream::Tls(Box::new(rustls::StreamOwned::new(connection, tcp)))
    } else {
        Stream::Plain(tcp)
    };
    let ws_url = format!("{}{}", if tls { "wss" } else { "ws" }, &url[parsed.scheme().len()..]);
    let mut request = ws_url.into_client_request().map_err(|_| ConnectError::Unreachable)?;
    let headers = request.headers_mut();
    headers.insert("authorization", format!("Bearer {token}").parse().map_err(|_| ConnectError::Unreachable)?);
    headers.insert("x-bridge-device", device.parse().map_err(|_| ConnectError::Unreachable)?);
    let (socket, _) = tungstenite::client::client(request, stream).map_err(|error| match error {
        tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response)) if matches!(response.status().as_u16(), 403 | 404) => ConnectError::Refused,
        _ => ConnectError::Unreachable,
    })?;
    socket.get_ref().tcp().set_read_timeout(Some(TICK)).map_err(|_| ConnectError::Unreachable)?;
    Ok(CloudSocket(socket))
}

impl LiveSocket for CloudSocket {
    fn send_binary(&mut self, bytes: Vec<u8>) -> Result<(), ()> {
        self.0.send(tungstenite::Message::Binary(bytes.into())).map_err(|_| ())
    }
    fn send_text(&mut self, text: &str) -> Result<(), ()> {
        self.0.send(tungstenite::Message::Text(text.into())).map_err(|_| ())
    }
    fn set_wait(&mut self, wait: Duration) {
        drop(self.0.get_ref().tcp().set_read_timeout(Some(wait)));
    }
    fn recv(&mut self) -> Result<Option<LiveMessage>, ()> {
        match self.0.read() {
            Ok(tungstenite::Message::Binary(bytes)) => Ok(Some(LiveMessage::Binary(bytes.to_vec()))),
            Ok(tungstenite::Message::Text(text)) => Ok(Some(LiveMessage::Text(text.to_string()))),
            Ok(tungstenite::Message::Close(frame)) => Ok(Some(LiveMessage::Close(frame.map(|frame| u16::from(frame.code))))),
            Ok(_) => Ok(None),
            Err(tungstenite::Error::Io(error)) if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => Ok(None),
            Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => Ok(Some(LiveMessage::Close(None))),
            Err(_) => Err(()),
        }
    }
    fn close(&mut self, code: u16) {
        let frame = tungstenite::protocol::CloseFrame { code: code.into(), reason: "".into() };
        drop(self.0.close(Some(frame)));
        drop(self.0.flush());
    }
}

#[cfg(test)]
mod tests;
