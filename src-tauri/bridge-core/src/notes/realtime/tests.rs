//! The live lane against a page room in memory that answers frames as
//! `cloud/src/page-room.ts` does.

use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};

use rusqlite::params;

use super::*;
use crate::notes::service::tests::service;
use crate::notes::service::{CreatePage, EditPage};

const OWNER: &str = "owner-ana";

// ---------------------------------------------------------------- frames

#[test]
fn frames_match_the_rooms_layout_and_refuse_anything_else() {
    let frame = encode_frame(kind::SYNC_STEP1, &json!({ "lastSeq": 0 }), &[]);
    // Byte for byte what `encodeFrame(KIND.syncStep1, { lastSeq: 0 })` makes.
    let mut expected = vec![1u8, 1, 0, 0, 0, 13];
    expected.extend_from_slice(br#"{"lastSeq":0}"#);
    assert_eq!(frame, expected);
    let with_body = encode_frame(kind::SYNC_UPDATE, &json!({ "updateId": "x" }), &[9, 8, 7]);
    let decoded = decode_frame(&with_body).unwrap();
    assert_eq!((decoded.kind, decoded.body.as_slice(), decoded.header.get("updateId")), (kind::SYNC_UPDATE, [9u8, 8, 7].as_slice(), Some(&json!("x"))));
    assert_eq!(decode_frame(&[]), None);
    assert_eq!(decode_frame(&[2, 1, 0, 0, 0, 2, b'{', b'}']), None, "another version");
    assert_eq!(decode_frame(&[1, 1, 0, 0, 0, 9, b'{', b'}']), None, "header past the end");
    assert_eq!(decode_frame(&[1, 1, 0, 0, 0, 2, b'[', b']']), None, "header not an object");
    assert_eq!(decode_frame(&[1, 1, 0xff, 0, 0, 0]), None, "header too large");
}

#[test]
fn utf16_offsets_turn_into_bytes_and_back_around_emoji() {
    let text = "a😀b é";
    assert_eq!(doc::byte_of_utf16(text, 0), Some(0));
    assert_eq!(doc::byte_of_utf16(text, 1), Some(1));
    assert_eq!(doc::byte_of_utf16(text, 3), Some(5), "after the emoji's two units");
    assert_eq!(doc::byte_of_utf16(text, 2), Some(1), "inside the pair rounds down");
    assert_eq!(doc::byte_of_utf16(text, 6), Some(text.len()));
    assert_eq!(doc::byte_of_utf16(text, 7), None);
    assert_eq!(doc::utf16_of_byte(text, 5), 3);
    assert_eq!(doc::utf16_of_byte(text, 3), 1, "inside the emoji rounds down");
    assert_eq!(doc::utf16_of_byte(text, 99), 6);
}

#[test]
fn a_caret_stays_on_its_character_when_text_lands_before_it() {
    let ana = doc::PageDoc::new();
    let update = ana.set_body("hello 😀 world").unwrap().unwrap();
    let ben = doc::PageDoc::load(None, [update.as_slice()]).unwrap();
    // Ana's caret just before "world" (UTF-16 offset 9: the emoji is two units).
    let sticky = ana.sticky_at_utf16(9).unwrap();
    assert_eq!(ben.utf16_of_sticky(&sticky), Some(9));
    let typed = ben.set_body("so, hello 😀 world").unwrap().unwrap();
    ana.apply(&typed).unwrap();
    assert_eq!(ben.utf16_of_sticky(&sticky), Some(13));
    assert_eq!(ana.utf16_of_sticky(&sticky), Some(13));
    // The end of the text, and an empty text, are positions too.
    let end = ana.sticky_at_utf16(18).unwrap();
    assert_eq!(ben.utf16_of_sticky(&end), Some(18));
    assert_eq!(doc::PageDoc::new().sticky_at_utf16(0).and_then(|bytes| doc::PageDoc::new().utf16_of_sticky(&bytes)), Some(0));
    assert_eq!(ana.sticky_at_utf16(99), None);
    assert_eq!(ana.utf16_of_sticky(b"not a position"), None);
}

// ---------------------------------------------------------------- a room in memory

#[derive(Default)]
struct RoomState {
    /// seq, update id, hlc, person, actor, bytes
    rows: Vec<(u64, String, String, String, String, Vec<u8>)>,
    /// socket id, person, caret client id, outbox
    sockets: Vec<(usize, String, Option<String>, Sender<LiveMessage>)>,
    next: usize,
    refused: HashSet<String>,
    /// The network is down: every connect fails as unreachable.
    offline: bool,
    connects: usize,
    frames: Vec<u8>,
}

#[derive(Clone, Default)]
struct Room(Arc<Mutex<RoomState>>);

impl Room {
    fn state(&self) -> std::sync::MutexGuard<'_, RoomState> {
        self.0.lock().unwrap()
    }

    fn seed(&self, person: &str, rows: &[crate::cloud_sync::notes::LiveRow]) -> u64 {
        let mut state = self.state();
        for row in rows {
            let seq = state.rows.len() as u64 + 1;
            state.rows.push((seq, row.update_id.clone(), row.hlc.clone(), person.into(), row.actor.clone(), row.bytes.clone()));
        }
        state.rows.len() as u64
    }

    fn send(state: &RoomState, to: impl Fn(usize) -> bool, frame: &[u8]) {
        for (id, _, _, outbox) in &state.sockets {
            if to(*id) {
                drop(outbox.send(LiveMessage::Binary(frame.to_vec())));
            }
        }
    }

    fn handle(&self, from: usize, person: &str, frame: Frame) {
        let mut state = self.state();
        state.frames.push(frame.kind);
        let header = frame.header;
        match frame.kind {
            kind::SYNC_STEP1 => {
                let last = header.get("lastSeq").and_then(Value::as_u64).unwrap_or(0);
                let tail: Vec<_> = state.rows.iter().filter(|row| row.0 > last).cloned().collect();
                let rows: Vec<Value> = tail.iter().map(|row| json!({ "seq": row.0, "updateId": row.1, "hlc": row.2, "personId": row.3, "actor": row.4, "len": row.5.len() })).collect();
                let body: Vec<u8> = tail.iter().flat_map(|row| row.5.clone()).collect();
                let head = state.rows.len();
                Self::send(&state, |id| id == from, &encode_frame(kind::SYNC_STEP2, &json!({ "headSeq": head, "updates": rows, "more": false }), &body));
            }
            kind::SYNC_UPDATE => {
                let id = header.get("updateId").and_then(Value::as_str).unwrap_or_default().to_owned();
                assert_eq!(doc::update_id(&frame.body), id, "the id names the bytes");
                if let Some(row) = state.rows.iter().find(|row| row.1 == id) {
                    let ack = encode_frame(kind::SYNC_ACK, &json!({ "updateId": id, "seq": row.0, "status": "duplicate" }), &[]);
                    Self::send(&state, |socket| socket == from, &ack);
                    return;
                }
                let seq = state.rows.len() as u64 + 1;
                let hlc = header.get("hlc").and_then(Value::as_str).unwrap_or_default().to_owned();
                let actor = header.get("actor").and_then(Value::as_str).unwrap_or_default().to_owned();
                state.rows.push((seq, id.clone(), hlc.clone(), person.into(), actor.clone(), frame.body.clone()));
                Self::send(&state, |socket| socket == from, &encode_frame(kind::SYNC_ACK, &json!({ "updateId": id, "seq": seq, "status": "applied", "headSeq": seq }), &[]));
                let broadcast = encode_frame(kind::SYNC_BROADCAST, &json!({ "seq": seq, "updateId": id, "hlc": hlc, "personId": person, "actor": actor, "deviceId": "d" }), &frame.body);
                Self::send(&state, |socket| socket != from, &broadcast);
            }
            kind::AWARENESS => {
                let client = header.get("clientId").and_then(Value::as_str).unwrap_or_default().to_owned();
                if let Some(socket) = state.sockets.iter_mut().find(|socket| socket.0 == from) {
                    socket.2 = Some(client.clone());
                }
                let mut relayed = header.clone();
                relayed.insert("personId".into(), json!(person));
                relayed.insert("displayName".into(), json!(format!("{person} name")));
                relayed.insert("color".into(), json!("#059669"));
                Self::send(&state, |socket| socket != from, &encode_frame(kind::AWARENESS, &Value::Object(relayed), &[]));
            }
            kind::AWARENESS_REMOVE => Self::send(&state, |socket| socket != from, &encode_frame(kind::AWARENESS_REMOVE, &Value::Object(header), &[])),
            _ => {}
        }
    }

    /// The room closes `person`'s sockets `4403`, as a revoke does.
    fn kick(&self, person: &str) {
        let mut state = self.state();
        state.refused.insert(person.to_owned());
        for (_, who, _, outbox) in &state.sockets {
            if who == person {
                drop(outbox.send(LiveMessage::Close(Some(4403))));
            }
        }
    }

    /// The network drops: every socket ends without a close code, and no new
    /// one opens until `online`.
    fn drop_all(&self) {
        let mut state = self.state();
        state.offline = true;
        for (_, _, _, outbox) in &state.sockets {
            drop(outbox.send(LiveMessage::Close(None)));
        }
    }

    fn online(&self) {
        self.state().offline = false;
    }

    fn update_ids(&self) -> Vec<String> {
        self.state().rows.iter().map(|row| row.1.clone()).collect()
    }
}

struct FakeConnector {
    room: Room,
    person: String,
}

impl Connector for FakeConnector {
    fn connect(&self, _page_id: &str) -> Result<Box<dyn LiveSocket>, ConnectError> {
        let mut state = self.room.state();
        state.connects += 1;
        if state.refused.contains(&self.person) {
            return Err(ConnectError::Refused);
        }
        if state.offline {
            return Err(ConnectError::Unreachable);
        }
        let (outbox, inbox) = mpsc::channel();
        state.next += 1;
        let id = state.next;
        state.sockets.push((id, self.person.clone(), None, outbox));
        Ok(Box::new(FakeSocket { id, person: self.person.clone(), room: self.room.clone(), inbox }))
    }
}

struct FakeSocket {
    id: usize,
    person: String,
    room: Room,
    inbox: Receiver<LiveMessage>,
}

impl FakeSocket {
    fn leave(&self) {
        let mut state = self.room.state();
        let Some(index) = state.sockets.iter().position(|socket| socket.0 == self.id) else { return };
        let (_, _, client, _) = state.sockets.remove(index);
        if let Some(client) = client {
            Room::send(&state, |_| true, &encode_frame(kind::AWARENESS_REMOVE, &json!({ "clientId": client }), &[]));
        }
    }
}

impl LiveSocket for FakeSocket {
    fn send_binary(&mut self, bytes: Vec<u8>) -> Result<(), ()> {
        let frame = decode_frame(&bytes).ok_or(())?;
        self.room.handle(self.id, &self.person, frame);
        Ok(())
    }
    fn send_text(&mut self, _text: &str) -> Result<(), ()> {
        Ok(())
    }
    fn recv(&mut self) -> Result<Option<LiveMessage>, ()> {
        match self.inbox.recv_timeout(Duration::from_millis(10)) {
            Ok(message) => {
                if matches!(message, LiveMessage::Close(_)) {
                    self.leave();
                }
                Ok(Some(message))
            }
            Err(RecvTimeoutError::Timeout) => Ok(None),
            Err(RecvTimeoutError::Disconnected) => Ok(Some(LiveMessage::Close(None))),
        }
    }
    fn close(&mut self, _code: u16) {
        self.leave();
    }
}

#[derive(Default)]
struct Recorder {
    presence: Mutex<Vec<wire::NotePresenceChanged>>,
    wakes: AtomicUsize,
}

impl LiveEvents for Recorder {
    fn presence(&self, change: wire::NotePresenceChanged) {
        self.presence.lock().unwrap().push(change);
    }
    fn comments(&self, _change: wire::NoteCommentsChanged) {}
    fn wake_pass(&self) {
        self.wakes.fetch_add(1, Ordering::SeqCst);
    }
}

impl Recorder {
    fn last(&self) -> Option<wire::NotePresenceChanged> {
        self.presence.lock().unwrap().last().cloned()
    }
}

fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(5);
    while !done() {
        assert!(Instant::now() < until, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn body(notes: &NotesService, page: &str) -> String {
    notes.read(page).unwrap().markdown
}

fn sync_row(notes: &NotesService, page: &str) -> (i64, i64) {
    notes.with_db(|db| Ok(db.query_row("SELECT pushed_n, pulled_seq FROM page_sync WHERE page_id=?1", params![page], |row| Ok((row.get(0)?, row.get(1)?)))?)).unwrap()
}

struct Install {
    _dir: tempfile::TempDir,
    notes: Arc<NotesService>,
    events: Arc<Recorder>,
}

impl Install {
    fn new() -> Self {
        let (dir, notes) = service();
        let space = notes.space().to_owned();
        notes.bind_space_owner(&space, OWNER, "person").unwrap();
        Self { _dir: dir, notes: Arc::new(notes), events: Arc::new(Recorder::default()) }
    }

    fn open(&self, room: &Room, person: &str, page: &str) -> Handle {
        let start = live_start(&self.notes, page).unwrap().expect("a synced page");
        spawn(page, start, self.notes.clone(), Arc::new(FakeConnector { room: room.clone(), person: person.into() }), self.events.clone())
    }
}

/// Ana's page, already in the room and pulled once by Ben, as passes leave it.
fn shared_page(room: &Room) -> (Install, Install, String) {
    let (ana, ben) = (Install::new(), Install::new());
    let page = ana.notes.create(CreatePage { title: Some("Plan".into()), content: Some("alpha".into()), ..Default::default() }, "person").unwrap().id;
    let rows = live_rows(&ana.notes, &page, 0).unwrap();
    let head = room.seed("ana", &rows);
    let last_n = rows.last().unwrap().n;
    ana.notes.with_db(|db| Ok(db.execute("INSERT INTO page_sync(page_id, owner_id, pushed_n, pulled_seq) VALUES(?1, ?2, ?3, ?4)", params![page, OWNER, last_n, head as i64])?)).unwrap();
    let updates: Vec<LiveUpdate> = room.state().rows.iter().map(|row| LiveUpdate { seq: row.0, update_id: row.1.clone(), hlc: row.2.clone(), person_id: Some(row.3.clone()), actor: row.4.clone(), bytes: row.5.clone() }).collect();
    live_apply(&ben.notes, ben.notes.space(), &page, &updates).unwrap();
    ben.notes.with_db(|db| Ok(db.execute("INSERT INTO page_sync(page_id, owner_id, pulled_seq) VALUES(?1, ?2, ?3)", params![page, OWNER, head as i64])?)).unwrap();
    assert_eq!(body(&ben.notes, &page), "alpha");
    (ana, ben, page)
}

fn edit(notes: &NotesService, page: &str, text: &str) {
    notes.edit(EditPage { id: page.into(), text: Some(text.into()), ..Default::default() }, "person").unwrap();
}

#[test]
fn two_installs_edit_live_and_the_pass_has_nothing_left_to_send() {
    let room = Room::default();
    let (ana, ben, page) = shared_page(&room);
    // Ben wrote while offline: it goes up when his socket opens.
    edit(&ben.notes, &page, "beta\n\nalpha");
    let a = ana.open(&room, "ana", &page);
    let b = ben.open(&room, "ben", &page);
    eventually("both live", || a.state() == wire::LivePageState::Live && b.state() == wire::LivePageState::Live);
    eventually("Ben's offline edit on Ana's Mac", || body(&ana.notes, &page).contains("beta"));

    edit(&ana.notes, &page, "beta\n\nalpha\n\nfrom ana");
    a.commands.send(Command::Local).unwrap();
    eventually("Ana's edit on Ben's Mac", || body(&ben.notes, &page).contains("from ana"));
    edit(&ben.notes, &page, "beta\n\nalpha\n\nfrom ana\n\nfrom ben");
    b.commands.send(Command::Local).unwrap();
    eventually("Ben's edit on Ana's Mac", || body(&ana.notes, &page).contains("from ben"));
    assert_eq!(body(&ana.notes, &page), body(&ben.notes, &page));

    // Every row went once, and page_sync says so: a pass sends and pulls nothing.
    let ids = room.update_ids();
    assert_eq!(ids.len(), ids.iter().collect::<HashSet<_>>().len());
    for install in [&ana, &ben] {
        eventually("acks recorded", || {
            let (pushed_n, pulled_seq) = sync_row(&install.notes, &page);
            live_rows(&install.notes, &page, pushed_n).unwrap().is_empty() && pulled_seq == ids.len() as i64
        });
    }
    // Pulled rows are logged under the cloud, never this device.
    let from_cloud: i64 = ana.notes.with_db(|db| Ok(db.query_row("SELECT COUNT(*) FROM page_updates WHERE page_id=?1 AND device_id='cloud'", params![page], |row| row.get(0))?)).unwrap();
    assert!(from_cloud > 0);

    a.commands.send(Command::Stop).unwrap();
    b.commands.send(Command::Stop).unwrap();
    eventually("closed", || a.state() == wire::LivePageState::Off && b.state() == wire::LivePageState::Off);
}

#[test]
fn a_burst_of_room_rows_lands_in_a_few_writes() {
    let room = Room::default();
    let (ana, ben, page) = shared_page(&room);
    let b = ben.open(&room, "ben", &page);
    eventually("Ben live", || b.state() == wire::LivePageState::Live);
    // Ana typed forty times while away; the room hands them all to Ben at once.
    let from = sync_row(&ana.notes, &page).0;
    let mut text = String::from("alpha");
    for word in 0..40 {
        text.push_str(&format!(" w{word}"));
        edit(&ana.notes, &page, &text);
    }
    let rows = live_rows(&ana.notes, &page, from).unwrap();
    assert!(rows.len() >= 40);
    let writes = Arc::new(AtomicUsize::new(0));
    let counted = writes.clone();
    ben.notes.set_listener(Arc::new(move |_| {
        counted.fetch_add(1, Ordering::SeqCst);
    }));
    {
        let mut state = room.state();
        for row in &rows {
            let seq = state.rows.len() as u64 + 1;
            state.rows.push((seq, row.update_id.clone(), row.hlc.clone(), "ana".into(), row.actor.clone(), row.bytes.clone()));
            let header = json!({ "seq": seq, "updateId": row.update_id, "hlc": row.hlc, "personId": "ana", "actor": row.actor });
            Room::send(&state, |_| true, &encode_frame(kind::SYNC_BROADCAST, &header, &row.bytes));
        }
    }
    eventually("the burst on Ben's Mac", || body(&ben.notes, &page) == text);
    let head = room.state().rows.len() as i64;
    eventually("pulled recorded", || sync_row(&ben.notes, &page).1 == head);
    // Each write loads, indexes and rewrites the whole page: one per row
    // fell behind a room of people typing.
    let writes = writes.load(Ordering::SeqCst);
    assert!(writes <= 4, "{writes} page writes for {} rows", rows.len());
    b.commands.send(Command::Stop).unwrap();
}

#[test]
fn both_type_through_a_dropped_connection_and_converge_when_it_returns() {
    let room = Room::default();
    let (ana, ben, page) = shared_page(&room);
    let a = ana.open(&room, "ana", &page);
    let b = ben.open(&room, "ben", &page);
    eventually("both live", || a.state() == wire::LivePageState::Live && b.state() == wire::LivePageState::Live);

    room.drop_all();
    eventually("both sockets gone", || room.state().sockets.is_empty());
    // Each types while the network is down; nothing reaches the room.
    edit(&ana.notes, &page, "from ana\n\nalpha");
    a.commands.send(Command::Local).unwrap();
    edit(&ben.notes, &page, "alpha\n\nfrom ben");
    b.commands.send(Command::Local).unwrap();
    let before = room.update_ids().len();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(room.update_ids().len(), before, "nothing is sent while offline");

    room.online();
    let merged = |notes: &NotesService| {
        let text = body(notes, &page);
        text.contains("from ana") && text.contains("from ben") && text.contains("alpha")
    };
    eventually("both edits on both Macs", || merged(&ana.notes) && merged(&ben.notes));
    assert_eq!(body(&ana.notes, &page), body(&ben.notes, &page));
    assert!(room.state().connects >= 4, "each reconnected");
    let ids = room.update_ids();
    assert_eq!(ids.len(), ids.iter().collect::<HashSet<_>>().len(), "every row went once");
    for install in [&ana, &ben] {
        eventually("acks recorded after the reconnect", || {
            let (pushed_n, pulled_seq) = sync_row(&install.notes, &page);
            live_rows(&install.notes, &page, pushed_n).unwrap().is_empty() && pulled_seq == ids.len() as i64
        });
    }
    a.commands.send(Command::Stop).unwrap();
    b.commands.send(Command::Stop).unwrap();
}

#[test]
fn carets_arrive_in_the_readers_offsets_and_leave_when_the_socket_closes() {
    let room = Room::default();
    let (ana, ben, page) = shared_page(&room);
    let a = ana.open(&room, "ana", &page);
    let b = ben.open(&room, "ben", &page);
    eventually("both live", || a.state() == wire::LivePageState::Live && b.state() == wire::LivePageState::Live);
    a.commands.send(Command::Cursor(Some(wire::PageCursor { anchor_utf16: 3, head_utf16: 5, block_hint: None }))).unwrap();
    eventually("Ana's caret on Ben's Mac", || {
        ben.events.last().is_some_and(|change| change.peers.iter().any(|peer| peer.person_id == "ana" && peer.anchor_utf16 == Some(3) && peer.head_utf16 == Some(5)))
    });
    let seen = ben.events.last().unwrap();
    assert_eq!((seen.page_id.as_str(), seen.live), (page.as_str(), wire::LivePageState::Live));
    assert_eq!(seen.peers[0].display_name, "ana name");
    // Text Ben types before the caret moves it along.
    edit(&ben.notes, &page, "so alpha");
    b.commands.send(Command::Local).unwrap();
    eventually("the caret follows the text", || {
        ben.events.last().is_some_and(|change| change.peers.iter().any(|peer| peer.anchor_utf16 == Some(6)))
    });
    a.commands.send(Command::Stop).unwrap();
    eventually("Ana's caret gone", || ben.events.last().is_some_and(|change| change.peers.is_empty()));
    b.commands.send(Command::Stop).unwrap();
}

#[test]
fn a_revoked_socket_stops_and_does_not_reconnect() {
    let room = Room::default();
    let (_ana, ben, page) = shared_page(&room);
    let b = ben.open(&room, "ben", &page);
    eventually("live", || b.state() == wire::LivePageState::Live);
    room.kick("ben");
    eventually("refused", || b.state() == wire::LivePageState::Refused);
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(room.state().connects, 1, "no second try");
    assert_eq!(ben.events.last().map(|change| change.live), Some(wire::LivePageState::Refused));
}

#[test]
fn a_page_left_behind_closes_after_its_linger() {
    let room = Room::default();
    let (ana, _ben, page) = shared_page(&room);
    let a = ana.open(&room, "ana", &page);
    eventually("live", || a.state() == wire::LivePageState::Live);
    a.commands.send(Command::Linger(Instant::now() + Duration::from_millis(100))).unwrap();
    eventually("closed", || a.state() == wire::LivePageState::Off);
    assert!(room.state().sockets.is_empty());
}

/// A row from before `notes.db` v6 naming a project and chats, then the
/// row that moved them out, as `cloud_sync/tests/notes.rs` makes them.
fn add_legacy_rows(notes: &NotesService, page: &str) {
    use yrs::updates::decoder::Decode;
    use yrs::{Map, ReadTxn, Transact};
    let (state, space, device) = notes
        .with_db(|db| {
            let (live, _) = doc::load_page(db, page, None)?;
            let space: String = db.query_row("SELECT space_id FROM pages WHERE id=?1", params![page], |row| row.get(0))?;
            let device: String = db.query_row("SELECT device_id FROM page_updates WHERE page_id=?1 LIMIT 1", params![page], |row| row.get(0))?;
            Ok((live.encode_state(), space, device))
        })
        .unwrap();
    let shared = yrs::Doc::new();
    let props = shared.get_or_insert_map("props");
    shared.transact_mut().apply_update(yrs::Update::decode_v1(&state).unwrap()).unwrap();
    let mut rows = Vec::new();
    for put in [true, false] {
        let before = shared.transact().state_vector();
        {
            let mut txn = shared.transact_mut();
            if put {
                props.insert(&mut txn, "workspaceId", "ws-legacy-zz");
            } else {
                props.remove(&mut txn, "workspaceId");
            }
        }
        rows.push(shared.transact().encode_state_as_update_v1(&before));
    }
    notes
        .with_db(|db| {
            for bytes in rows {
                let seq: i64 = db.query_row("SELECT max(seq)+1 FROM page_updates WHERE page_id=?1", params![page], |row| row.get(0))?;
                db.execute(
                    "INSERT INTO page_updates(page_id, seq, hlc, actor, device_id, update_bytes, scope, space_id, update_id) VALUES(?1,?2,?3,'person',?4,?5,'shared',?6,?7)",
                    params![page, seq, format!("9999999999{seq:03}-000000-{device}"), device, bytes, space, doc::update_id(&bytes)],
                )?;
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_page_whose_history_names_local_links_waits_for_the_pass() {
    let room = Room::default();
    let (ana, _ben, page) = shared_page(&room);
    add_legacy_rows(&ana.notes, &page);
    assert!(live_start(&ana.notes, &page).unwrap().is_some_and(|start| start.legacy));
    let a = ana.open(&room, "ana", &page);
    eventually("live", || a.state() == wire::LivePageState::Live);
    let before = room.update_ids().len();
    edit(&ana.notes, &page, "alpha, kept back");
    a.commands.send(Command::Local).unwrap();
    eventually("a pass asked for", || ana.events.wakes.load(Ordering::SeqCst) > 0);
    assert_eq!(room.update_ids().len(), before, "nothing went over the socket");
    a.commands.send(Command::Stop).unwrap();
}

#[test]
fn only_a_synced_page_gets_a_socket() {
    let install = Install::new();
    let page = install.notes.create(CreatePage { title: Some("Local".into()), content: Some("x".into()), ..Default::default() }, "person").unwrap().id;
    assert_eq!(live_start(&install.notes, &page).unwrap(), None, "never synced");
    install.notes.with_db(|db| Ok(db.execute("INSERT INTO page_sync(page_id, owner_id, pulled_seq, access_revoked_at) VALUES(?1, ?2, 3, 'now')", params![page, OWNER])?)).unwrap();
    assert_eq!(live_start(&install.notes, &page).unwrap(), None, "a copy whose access ended");
    install.notes.with_db(|db| Ok(db.execute("UPDATE page_sync SET access_revoked_at=NULL WHERE page_id=?1", params![page])?)).unwrap();
    assert!(live_start(&install.notes, &page).unwrap().is_some_and(|start| start.pulled_seq == 3 && !start.legacy));
}

#[test]
fn the_coordinator_lingers_the_page_left_and_reuses_a_socket() {
    let realtime = Realtime::default();
    let opened = AtomicUsize::new(0);
    // Inboxes stay open so commands to a kept socket still arrive.
    let inboxes = Mutex::new(Vec::new());
    let open = |opened: &AtomicUsize| {
        opened.fetch_add(1, Ordering::SeqCst);
        let (commands, inbox) = mpsc::channel();
        inboxes.lock().unwrap().push(inbox);
        Some(Handle { commands, state: Arc::new(Mutex::new(wire::LivePageState::Live)) })
    };
    assert_eq!(realtime.activate(Some("p1"), None, || open(&opened)), wire::LivePageState::Live);
    assert_eq!(realtime.activate(Some("p2"), None, || open(&opened)), wire::LivePageState::Live);
    assert_eq!(realtime.activate(Some("p1"), None, || open(&opened)), wire::LivePageState::Live);
    assert_eq!(opened.load(Ordering::SeqCst), 2, "p1's socket was kept");
    assert_eq!(realtime.activate(None, None, || open(&opened)), wire::LivePageState::Off);
    assert_eq!(realtime.inner().active, None);
    assert_eq!(realtime.activate(Some("p3"), None, || None), wire::LivePageState::Off, "an unsynced page gets none");
}
