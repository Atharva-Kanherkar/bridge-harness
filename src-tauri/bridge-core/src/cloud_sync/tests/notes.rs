//! Notes over an in-memory Bridge Cloud: two installs of one person meet
//! only through page rooms and an owner's change feed, as on the real cloud
//! (`cloud/src/page-room.ts`, `cloud/src/owner-catalog.ts`).

use std::collections::BTreeMap;

use base64::Engine;
use rusqlite::params;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::*;
use crate::cloud_sync::client::{PageHead, PulledUpdate, PushedUpdate, SnapshotAnswer};
use crate::notes::service::tests::service;
use crate::notes::service::{agent_actor, CreatePage, EditPage, UpdateNote};

const OWNER: &str = "owner-ana";

#[derive(Default)]
struct Room {
    owner: String,
    /// seq, update_id, bytes, hlc, actor
    rows: Vec<(u64, String, Vec<u8>, String, String)>,
    head: u64,
    snapshot: Option<(u64, Vec<u8>)>,
}

#[derive(Default)]
struct FakeCloud {
    rooms: BTreeMap<String, Room>,
    /// owner -> page -> (feed_seq, head_seq)
    feeds: BTreeMap<String, BTreeMap<String, (u64, u64)>>,
    feed_seq: BTreeMap<String, u64>,
    /// owner, sha256 -> (mime, bytes)
    assets: BTreeMap<(String, String), (String, Vec<u8>)>,
    pending: BTreeMap<String, (String, String, String)>,
    images_off: bool,
    presign_refusal: Option<Refusal>,
    calls: BTreeMap<&'static str, usize>,
    /// page -> requests for the agent open on it (A8)
    open_requests: BTreeMap<String, u64>,
}

impl FakeCloud {
    fn count(&mut self, name: &'static str) {
        *self.calls.entry(name).or_default() += 1;
    }

    fn calls(&self, name: &str) -> usize {
        self.calls.get(name).copied().unwrap_or_default()
    }

    fn bump(&mut self, owner: &str, page: &str, head: u64) {
        let seq = self.feed_seq.entry(owner.to_owned()).or_default();
        *seq += 1;
        let at = *seq;
        self.feeds.entry(owner.to_owned()).or_default().insert(page.to_owned(), (at, head));
    }

    /// Fold every row into one snapshot, as `PageRoom` compaction does.
    fn compact(&mut self, page: &str) {
        let room = self.rooms.get_mut(page).unwrap();
        let mut parts: Vec<Vec<u8>> = room.snapshot.take().map(|(_, bytes)| bytes).into_iter().collect();
        parts.extend(room.rows.drain(..).map(|row| row.2));
        let merged = yrs::merge_updates_v1(parts.iter().map(Vec::as_slice)).unwrap();
        room.snapshot = Some((room.head, merged));
    }

    fn all_bytes(&self) -> Vec<u8> {
        self.rooms.values().flat_map(|room| room.rows.iter().flat_map(|row| row.2.clone()).chain(room.snapshot.iter().flat_map(|snapshot| snapshot.1.clone()))).collect()
    }
}

fn contains(haystack: &[u8], needle: &str) -> bool {
    haystack.windows(needle.len()).any(|window| window == needle.as_bytes())
}

impl PageCloud for FakeCloud {
    fn push(&mut self, page_id: &str, owner_id: &str, updates: &[WireUpdate]) -> Result<PagePushAnswer, CallError> {
        self.count("push");
        let room = self.rooms.entry(page_id.to_owned()).or_insert_with(|| Room { owner: owner_id.to_owned(), ..Room::default() });
        if room.owner != owner_id {
            return Err(CallError::NotFound);
        }
        let mut results = Vec::new();
        for update in updates {
            let bytes = B64.decode(&update.bytes).unwrap();
            assert_eq!(update.update_id, doc::update_id(&bytes), "the id is the hash of the bytes");
            assert!(bytes.len() <= MAX_UPDATE_BYTES);
            if let Some(row) = room.rows.iter().find(|row| row.1 == update.update_id) {
                results.push(PushedUpdate { seq: row.0 });
                continue;
            }
            room.head += 1;
            room.rows.push((room.head, update.update_id.clone(), bytes, update.hlc.clone(), update.actor.clone()));
            results.push(PushedUpdate { seq: room.head });
        }
        let head = room.head;
        self.bump(owner_id, page_id, head);
        Ok(PagePushAnswer { results })
    }

    fn pull(&mut self, page_id: &str, after: u64) -> Result<PagePullAnswer, CallError> {
        self.count("pull");
        let room = self.rooms.get(page_id).ok_or(CallError::NotFound)?;
        if let Some((upto, bytes)) = &room.snapshot {
            if after < *upto {
                return Ok(PagePullAnswer {
                    compacted: true,
                    has_more: false,
                    updates: Vec::new(),
                    snapshot: Some(SnapshotAnswer { sha256: format!("{:x}", Sha256::digest(bytes)), upto_seq: *upto, last_actor: "person".into(), last_person_id: None, last_hlc: "0000000000001-000000-cloud".into() }),
                });
            }
        }
        let rows: Vec<_> = room.rows.iter().filter(|row| row.0 > after).collect();
        let has_more = rows.len() > 3;
        let updates = rows
            .into_iter()
            .take(3)
            .map(|row| PulledUpdate { seq: row.0, update_id: row.1.clone(), bytes: B64.encode(&row.2), hlc: row.3.clone(), person_id: None, actor: row.4.clone() })
            .collect();
        Ok(PagePullAnswer { compacted: false, has_more, updates, snapshot: None })
    }

    fn state(&mut self, page_id: &str, sha256: &str) -> Result<Vec<u8>, CallError> {
        self.count("state");
        let (_, bytes) = self.rooms.get(page_id).and_then(|room| room.snapshot.clone()).ok_or(CallError::NotFound)?;
        assert_eq!(format!("{:x}", Sha256::digest(&bytes)), sha256);
        Ok(bytes)
    }

    fn changes(&mut self, owner_id: &str, after: u64) -> Result<ChangesAnswer, CallError> {
        self.count("changes");
        let latest = self.feed_seq.get(owner_id).copied().unwrap_or_default();
        let mut changes: Vec<(u64, PageHead)> = self
            .feeds
            .get(owner_id)
            .into_iter()
            .flatten()
            .filter(|(_, (feed, _))| *feed > after)
            .map(|(page, (feed, head))| (*feed, PageHead { page_id: page.clone(), head_seq: *head, pending_dispatches: self.open_requests.get(page).copied().unwrap_or_default() }))
            .collect();
        changes.sort_by_key(|(feed, _)| *feed);
        let feed_seq = changes.last().map_or(after.min(latest), |(feed, _)| *feed);
        Ok(ChangesAnswer { changes: changes.into_iter().map(|(_, head)| head).collect(), feed_seq, has_more: false, latest_feed_seq: latest })
    }

    fn presign(&mut self, page_id: &str, sha256: &str, mime: &str, _size: u64) -> Result<Result<PresignAnswer, Refusal>, CallError> {
        self.count("presign");
        if self.images_off {
            return Ok(Err(Refusal::new(503, "assets_unavailable")));
        }
        if let Some(refusal) = self.presign_refusal.clone() {
            return Ok(Err(refusal));
        }
        let owner = self.rooms[page_id].owner.clone();
        if self.assets.contains_key(&(owner.clone(), sha256.to_owned())) {
            return Ok(Ok(PresignAnswer { status: "exists".into(), url: None, headers: BTreeMap::new() }));
        }
        let url = format!("https://acct.r2.cloudflarestorage.com/pages/owners/{owner}/assets/{sha256}");
        self.pending.insert(url.clone(), (owner, sha256.to_owned(), mime.to_owned()));
        Ok(Ok(PresignAnswer { status: "upload".into(), url: Some(url), headers: BTreeMap::from([("content-type".to_owned(), mime.to_owned())]) }))
    }

    fn upload(&mut self, url: &str, _headers: &BTreeMap<String, String>, bytes: Vec<u8>) -> Result<(), CallError> {
        self.count("upload");
        let (owner, sha, mime) = self.pending.remove(url).ok_or(CallError::Rejected(403))?;
        assert_eq!(format!("{:x}", Sha256::digest(&bytes)), sha);
        self.assets.insert((owner, sha), (mime, bytes));
        Ok(())
    }

    fn commit(&mut self, page_id: &str, sha256: &str) -> Result<Result<(), Refusal>, CallError> {
        self.count("commit");
        let owner = self.rooms[page_id].owner.clone();
        if self.assets.contains_key(&(owner, sha256.to_owned())) {
            Ok(Ok(()))
        } else {
            Ok(Err(Refusal::new(409, "asset_not_uploaded")))
        }
    }

    fn asset(&mut self, page_id: &str, hash: &str) -> Result<AssetDownload, CallError> {
        self.count("asset");
        let owner = self.rooms.get(page_id).ok_or(CallError::NotFound)?.owner.clone();
        self.assets
            .iter()
            .find(|((asset_owner, sha), _)| *asset_owner == owner && sha.starts_with(hash))
            .map(|(_, (mime, bytes))| AssetDownload { mime: mime.clone(), bytes: bytes.clone() })
            .ok_or(CallError::NotFound)
    }
}

fn target(notes: &NotesService) -> SpaceTarget {
    let space = notes.space().to_owned();
    notes.bind_space_owner(&space, OWNER, "person").unwrap();
    SpaceTarget { space, owner_id: OWNER.into() }
}

fn create(notes: &NotesService, title: &str, body: &str) -> String {
    notes.create(CreatePage { title: Some(title.into()), content: Some(body.into()), ..Default::default() }, "person").unwrap().id
}

fn write(notes: &NotesService, id: &str, text: &str, actor: &str) {
    notes.edit(EditPage { id: id.into(), text: Some(text.into()), ..Default::default() }, actor).unwrap();
}

fn body(notes: &NotesService, id: &str) -> String {
    notes.read(id).unwrap().markdown
}

fn sync(notes: &NotesService, cloud: &mut FakeCloud) -> SpaceReport {
    let target = target(notes);
    sync_space(notes, cloud, &target).unwrap()
}

#[test]
fn two_installs_meet_through_the_cloud_and_merge_offline_edits() {
    let ((_a_dir, a), (_b_dir, b)) = (service(), service());
    let mut cloud = FakeCloud::default();
    let page = create(&a, "Plan", "alpha");
    let report = sync(&a, &mut cloud);
    assert_eq!((report.pushed_pages, report.page_errors.as_slice()), (1, [].as_slice()));
    let report = sync(&b, &mut cloud);
    assert_eq!(report.pulled_pages, 1);
    assert_eq!(body(&b, &page), "alpha");
    assert_eq!(b.read(&page).unwrap().note.title.as_deref(), Some("Plan"));
    // Pulled rows are logged under the cloud, so they never go back up.
    let from_cloud: i64 = b.with_db(|db| Ok(db.query_row("SELECT COUNT(*) FROM page_updates WHERE page_id=?1 AND device_id='cloud'", params![page], |row| row.get(0))?)).unwrap();
    assert!(from_cloud > 0);
    let pushes = cloud.calls("push");
    sync(&b, &mut cloud);
    assert_eq!(cloud.calls("push"), pushes, "nothing of B's own to send");

    // Both edit while apart; each change survives on both.
    write(&a, &page, "alpha\n\nfrom a", "person");
    write(&b, &page, "beta\n\nalpha", "person");
    sync(&a, &mut cloud);
    sync(&b, &mut cloud);
    sync(&a, &mut cloud);
    let (on_a, on_b) = (body(&a, &page), body(&b, &page));
    assert_eq!(on_a, on_b);
    assert!(on_a.contains("from a") && on_a.contains("beta"), "{on_a}");
}

#[test]
fn a_shared_copy_moves_into_its_owners_space_once_that_space_syncs_here() {
    let ((_a_dir, a), (_b_dir, b)) = (service(), service());
    let mut cloud = FakeCloud::default();
    let page = create(&a, "Plan", "alpha");
    sync(&a, &mut cloud);
    // B edits the page as a shared page's copy (A5b) before its owner's
    // space syncs there.
    let shared = b.shared_space().unwrap();
    assert_eq!(b.shared_space().unwrap(), shared, "one shared space");
    let mirror = SpaceTarget { space: shared.clone(), owner_id: OWNER.into() };
    let pulled = pull_one(&b, &mut cloud, &mirror, &page).unwrap();
    assert_eq!(pulled.pulled_pages, 1);
    assert!(b.list(&Default::default()).unwrap().iter().all(|note| note.id != page), "a copy is not in the personal list");
    write(&b, &page, "alpha\n\nfrom b's copy", "person");

    let report = sync(&b, &mut cloud);
    assert!(report.page_errors.is_empty(), "{:?}", report.page_errors);
    let space: String = b.with_db(|db| Ok(db.query_row("SELECT space_id FROM pages WHERE id=?1", params![page], |row| row.get(0))?)).unwrap();
    assert_eq!(space, b.space(), "the page lives in its owner's space now");
    let copies: i64 = b.with_db(|db| Ok(db.query_row("SELECT count(*) FROM pages WHERE space_id=?1", params![shared], |row| row.get(0))?)).unwrap();
    assert_eq!(copies, 0, "no second copy");
    assert!(body(&b, &page).contains("from b's copy"), "the copy's edit was kept");
    sync(&a, &mut cloud);
    assert!(body(&a, &page).contains("from b's copy"), "and reached the room");
}

#[test]
fn an_idle_space_costs_one_feed_read_and_own_pushes_are_not_pulled_back() {
    let (_dir, a) = service();
    let mut cloud = FakeCloud::default();
    let page = create(&a, "Plan", "alpha");
    sync(&a, &mut cloud);
    let pulled: i64 = a.with_db(|db| Ok(db.query_row("SELECT pulled_seq FROM page_sync WHERE page_id=?1", params![page], |row| row.get(0))?)).unwrap();
    assert_eq!(pulled as u64, cloud.rooms[&page].head, "its own seqs count as pulled");
    let before = cloud.calls.clone();
    let report = sync(&a, &mut cloud);
    assert!(!report.moved());
    assert_eq!(cloud.calls("changes"), before["changes"] + 1);
    assert_eq!((cloud.calls("pull"), cloud.calls("push")), (before.get("pull").copied().unwrap_or_default(), before["push"]));
}

#[test]
fn a_feed_row_with_open_requests_names_its_page_without_a_pull() {
    let (_dir, a) = service();
    let mut cloud = FakeCloud::default();
    let page = create(&a, "Plan", "alpha");
    sync(&a, &mut cloud);
    // A request moves the feed and not the head.
    cloud.open_requests.insert(page.clone(), 1);
    let head = cloud.rooms[&page].head;
    cloud.bump(OWNER, &page, head);
    let pulls = cloud.calls("pull");
    let report = sync(&a, &mut cloud);
    assert_eq!(report.pending_dispatches, vec![page.clone()]);
    assert_eq!(cloud.calls("pull"), pulls, "nothing to pull");
    assert!(sync(&a, &mut cloud).pending_dispatches.is_empty(), "read once per move of the feed");
}

#[test]
fn many_small_edits_go_up_merged_and_a_compacted_page_arrives_whole() {
    let ((_a_dir, a), (_b_dir, b)) = (service(), service());
    let mut cloud = FakeCloud::default();
    let page = create(&a, "Log", "0");
    let mut text = String::from("0");
    for step in 1..=40 {
        text.push_str(&format!("\n\n{step}"));
        write(&a, &page, &text, "person");
    }
    let local: i64 = a.with_db(|db| Ok(db.query_row("SELECT COUNT(*) FROM page_updates WHERE page_id=?1 AND scope='shared'", params![page], |row| row.get(0))?)).unwrap();
    sync(&a, &mut cloud);
    assert!((cloud.rooms[&page].rows.len() as i64) < local / 4, "{} rows up for {local} local", cloud.rooms[&page].rows.len());
    cloud.compact(&page);
    sync(&b, &mut cloud);
    assert_eq!(body(&b, &page), text);
    assert_eq!(cloud.calls("state"), 1);
    // A later edit arrives on top of the snapshot.
    write(&a, &page, &format!("{text}\n\nlast"), "person");
    sync(&a, &mut cloud);
    sync(&b, &mut cloud);
    assert!(body(&b, &page).ends_with("last"));
}

#[test]
fn local_links_and_chat_ids_never_reach_the_cloud() {
    let ((_a_dir, a), (_b_dir, b)) = (service(), service());
    let mut cloud = FakeCloud::default();
    let page = a.create(CreatePage { title: Some("Linked".into()), content: Some("words".into()), workspace_id: Some("ws-known".into()), ..Default::default() }, "person").unwrap().id;
    a.update(UpdateNote { id: page.clone(), add_session_id: Some("session-secret-77".into()), ..Default::default() }, "person").unwrap();
    write(&a, &page, "words, by an agent", &agent_actor("claude", "session-secret-77"));
    sync(&a, &mut cloud);
    let bytes = cloud.all_bytes();
    assert!(!contains(&bytes, "ws-known") && !contains(&bytes, "session-secret-77"));
    let actors: Vec<&str> = cloud.rooms[&page].rows.iter().map(|row| row.4.as_str()).collect();
    assert!(actors.iter().all(|actor| ["person", "system", "agent:claude"].contains(actor)), "{actors:?}");
    sync(&b, &mut cloud);
    let note = b.read(&page).unwrap().note;
    assert_eq!((note.workspace_id, note.session_ids.len()), (None, 0));
}

/// Shared rows as an older Bridge wrote them, with the project and chats in
/// the shared document, then moved out as v6 did.
fn add_legacy_rows(notes: &NotesService, page: &str, moved_out: bool) {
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
    let before = shared.transact().state_vector();
    {
        let mut txn = shared.transact_mut();
        props.insert(&mut txn, "workspaceId", "ws-legacy-zz");
        props.insert(&mut txn, "sessionIds", r#"["chat-legacy-1"]"#);
    }
    rows.push(shared.transact().encode_state_as_update_v1(&before));
    if moved_out {
        let before = shared.transact().state_vector();
        {
            let mut txn = shared.transact_mut();
            props.remove(&mut txn, "workspaceId");
            props.remove(&mut txn, "sessionIds");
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
fn a_page_from_before_v6_goes_up_once_as_a_clean_baseline() {
    let ((_a_dir, a), (_b_dir, b)) = (service(), service());
    let mut cloud = FakeCloud::default();
    let page = create(&a, "Launch", "ship it");
    add_legacy_rows(&a, &page, true);
    let report = sync(&a, &mut cloud);
    assert_eq!((report.pushed_pages, report.page_errors.len()), (1, 0), "{report:?}");
    assert_eq!(cloud.rooms[&page].rows.len(), 1, "one baseline, not the history");
    let bytes = cloud.all_bytes();
    assert!(!contains(&bytes, "ws-legacy-zz") && !contains(&bytes, "chat-legacy-1"));
    sync(&b, &mut cloud);
    assert_eq!(body(&b, &page), "ship it");
    // Later edits go as ordinary rows.
    write(&a, &page, "ship it now", "person");
    sync(&a, &mut cloud);
    sync(&b, &mut cloud);
    assert_eq!(body(&b, &page), "ship it now");
    assert_eq!(cloud.rooms[&page].rows.len(), 2);
}

#[test]
fn a_page_still_naming_a_project_is_kept_back() {
    let (_dir, a) = service();
    let mut cloud = FakeCloud::default();
    let page = create(&a, "Launch", "ship it");
    add_legacy_rows(&a, &page, false);
    let report = sync(&a, &mut cloud);
    assert_eq!(report.page_errors, vec![(page.clone(), KEPT_BACK.to_owned())]);
    assert!(!cloud.rooms.contains_key(&page));
    let error: Option<String> = a.with_db(|db| Ok(db.query_row("SELECT last_error FROM page_sync WHERE page_id=?1", params![page], |row| row.get(0))?)).unwrap();
    assert_eq!(error.as_deref(), Some(KEPT_BACK));
}

#[test]
fn a_page_another_owner_holds_is_an_error_for_that_page_only() {
    let (_dir, a) = service();
    let mut cloud = FakeCloud::default();
    let taken = create(&a, "Taken", "x");
    let fine = create(&a, "Fine", "y");
    cloud.rooms.insert(taken.clone(), Room { owner: "owner-someone-else".into(), ..Room::default() });
    let report = sync(&a, &mut cloud);
    assert_eq!(report.page_errors, vec![(taken, OWNER_CONFLICT.to_owned())]);
    assert!(cloud.rooms[&fine].head > 0);
}

#[test]
fn images_go_up_once_per_owner_and_come_down_checked() {
    let ((_a_dir, a), (_b_dir, b)) = (service(), service());
    let mut cloud = FakeCloud::default();
    let png: Vec<u8> = [&b"\x89PNG\r\n\x1a\n"[..], &[7u8; 300][..]].concat();
    let part = a.put_asset_part(None, &B64.encode(&png)).unwrap();
    let asset = a.finish_asset(&part.upload_id, "image/png").unwrap();
    let page = create(&a, "Pictures", &format!("![a]({})", asset.path));
    create(&a, "Same picture", &format!("again ![a]({})", asset.path));
    sync(&a, &mut cloud);
    assert_eq!((cloud.calls("presign"), cloud.calls("upload"), cloud.assets.len()), (1, 1, 1));
    sync(&b, &mut cloud);
    let read = b.read_asset(&asset.path).unwrap();
    assert_eq!(B64.decode(read.data).unwrap(), png);
    assert!(body(&b, &page).contains(&asset.path));

    // No image storage: the page still syncs and the report says why.
    let (_c_dir, c) = service();
    let mut bare = FakeCloud { images_off: true, ..FakeCloud::default() };
    let part = c.put_asset_part(None, &B64.encode(&png)).unwrap();
    let asset = c.finish_asset(&part.upload_id, "image/png").unwrap();
    create(&c, "Pictures", &format!("![a]({})", asset.path));
    let report = sync(&c, &mut bare);
    assert!(report.assets_unavailable && report.pushed_pages == 1);
}

#[test]
fn images_that_missed_a_pass_follow_without_an_edit() {
    let ((_a_dir, a), (_b_dir, b)) = (service(), service());
    let mut cloud = FakeCloud { images_off: true, ..FakeCloud::default() };
    let png: Vec<u8> = [&b"\x89PNG\r\n\x1a\n"[..], &[9u8; 200][..]].concat();
    let part = a.put_asset_part(None, &B64.encode(&png)).unwrap();
    let asset = a.finish_asset(&part.upload_id, "image/png").unwrap();
    create(&a, "Pictures", &format!("![a]({})", asset.path));
    create(&a, "More pictures", &format!("![a]({})", asset.path));

    // The text reaches Cloud, the image does not; a refused Cloud is asked
    // once per pass, not once per page.
    sync(&a, &mut cloud);
    assert_eq!(cloud.calls("presign"), 1);
    sync(&a, &mut cloud);
    assert_eq!(cloud.calls("presign"), 2);

    // The reader gets the page without its image and keeps asking.
    sync(&b, &mut cloud);
    assert!(b.read_asset(&asset.path).is_err());
    sync(&b, &mut cloud);
    let asked = cloud.calls("asset");
    assert!(asked >= 2, "the missing image is asked for again: {asked}");

    // Image storage comes back: the writer uploads with no edit, the reader
    // fetches it, and then both go quiet.
    cloud.images_off = false;
    sync(&a, &mut cloud);
    assert_eq!(cloud.assets.len(), 1);
    sync(&b, &mut cloud);
    assert_eq!(B64.decode(b.read_asset(&asset.path).unwrap().data).unwrap(), png);
    let (presigns, assets) = (cloud.calls("presign"), cloud.calls("asset"));
    sync(&a, &mut cloud);
    sync(&b, &mut cloud);
    assert_eq!((cloud.calls("presign"), cloud.calls("asset")), (presigns, assets), "nothing left to retry");
}

#[test]
fn image_quota_refusals_keep_structured_numbers_and_do_not_abort_sync() {
    let (_dir, notes) = service();
    let png: Vec<u8> = [&b"\x89PNG\r\n\x1a\n"[..], &[7u8; 64][..]].concat();
    let part = notes.put_asset_part(None, &B64.encode(&png)).unwrap();
    let asset = notes.finish_asset(&part.upload_id, "image/png").unwrap();
    let page_a = create(&notes, "With image", &format!("![a]({})", asset.path));
    let page_b = create(&notes, "Plain", "still syncs");

    // 429 pending_uploads does not abort the space pass and preserves structured refusal numbers.
    let mut cloud = FakeCloud {
        presign_refusal: Some(Refusal::from_body(
            429,
            None,
            Some(serde_json::json!({"error": "quota_exceeded", "resource": "pending_uploads", "limit": 50, "used": 50})),
        )),
        ..FakeCloud::default()
    };
    let report = sync(&notes, &mut cloud);
    assert_eq!(report.pushed_pages, 2);
    assert_eq!(report.page_refusals.len(), 1);
    assert_eq!(report.page_refusals[0].0, page_a);
    assert!(matches!(
        crate::cloud_sync::artifacts::refused(&report.page_refusals[0].1, 0),
        crate::artifacts::ArtifactError::QuotaExceeded {
            resource: bridge_protocol::messages::ArtifactQuotaResource::PendingUploads,
            limit: 50,
            used: 50
        }
    ));
    assert!(report.page_errors[0].1.contains("Too many images are still uploading"));
    assert!(cloud.rooms.contains_key(&page_b));

    // 402 total_bytes on a dirty page's push_page preserves exact byte numbers for protocol 3102.
    write(&notes, &page_a, &format!("![a]({})\nsecond edit", asset.path), "person");
    let mut full = FakeCloud {
        presign_refusal: Some(Refusal::from_body(
            402,
            None,
            Some(serde_json::json!({"error": "quota_exceeded", "resource": "total_bytes", "limit": 512 << 20, "used": 512 << 20})),
        )),
        ..FakeCloud::default()
    };
    let push_report = push_page(&notes, &mut full, &target(&notes), &page_a).unwrap();
    assert_eq!(push_report.page_refusals.len(), 1);
    assert!(matches!(
        crate::cloud_sync::artifacts::refused(&push_report.page_refusals[0].1, 0),
        crate::artifacts::ArtifactError::QuotaExceeded {
            resource: bridge_protocol::messages::ArtifactQuotaResource::TotalBytes,
            limit,
            used
        } if limit == (512 << 20) && used == (512 << 20)
    ));

    // Direct upload_image (used by put_version) also preserves the structured Refusal.
    let sha = format!("{:x}", Sha256::digest(&png));
    let refusal = upload_image(&mut full, &page_a, &sha, "image/png", png).unwrap().unwrap_err();
    assert_eq!(refusal.status, 402);
    assert_eq!(refusal.quota.as_ref().map(|q| q.resource.as_str()), Some("total_bytes"));
}

#[test]
fn a_feed_that_started_over_is_read_from_the_start() {
    let ((_a_dir, a), (_b_dir, b)) = (service(), service());
    let mut cloud = FakeCloud::default();
    let page = create(&a, "Plan", "alpha");
    sync(&a, &mut cloud);
    b.with_db(|db| {
        db.execute("INSERT INTO owner_sync(owner_id, feed_seq) VALUES(?1, 999)", params![OWNER])?;
        Ok(())
    })
    .unwrap();
    sync(&b, &mut cloud);
    assert_eq!(body(&b, &page), "alpha");
}

#[test]
fn actors_cross_without_their_session() {
    assert_eq!(cloud_actor("person"), "person");
    assert_eq!(cloud_actor("system"), "system");
    assert_eq!(cloud_actor(&agent_actor("claude", "s-1")), "agent:claude");
    assert_eq!(cloud_actor("agent:Bad Name:s"), "system");
    assert_eq!(cloud_actor("model:structure:claude-x"), "system");
    assert_eq!(cloud_actor("file_import"), "system");
}

#[test]
fn asset_refs_reads_only_image_names() {
    let refs = asset_refs("![x](assets/0123456789abcdef.png) assets/0123456789abcdef.exe assets/xyz.png assets/fedcba9876543210.svg");
    assert_eq!(refs.into_iter().collect::<Vec<_>>(), vec![("0123456789abcdef".to_owned(), "png".to_owned()), ("fedcba9876543210".to_owned(), "svg".to_owned())]);
}

/// The CSS of a shared theme is somebody's text: a name in it asks for no image of this Mac's.
#[test]
fn asset_refs_takes_from_a_shared_theme_only_its_picture() {
    let theme = |picture: &str| format!("```bridge-theme\n{}\n```", json!({ "picture": { "id": picture }, "css": "/* assets/aaaaaaaaaaaaaaaa.png */", "name": "assets/bbbbbbbbbbbbbbbb.png" }));
    let names = |body: &str| asset_refs(body).into_iter().map(|(hash, ext)| format!("{hash}.{ext}")).collect::<Vec<_>>();
    let own = theme("assets/0123456789abcdef.jpg");
    assert_eq!(names(&own), ["0123456789abcdef.jpg"]);
    assert_eq!(names(&own.replace('\n', "\r\n")), ["0123456789abcdef.jpg"]);
    assert_eq!(names(&own.replace("bridge-theme", "Bridge-Theme")), ["0123456789abcdef.jpg"]);
    assert_eq!(names(&own.trim_end_matches('`').replace("```", "~~~")), ["0123456789abcdef.jpg"], "a block that never ends");
    for other in ["scene:ridge", "x assets/cccccccccccccccc.png", "assets/cccccccccccccccc.svg"] {
        assert!(names(&theme(other)).is_empty(), "{other}");
    }
    assert!(names("```bridge-theme\nassets/dddddddddddddddd.png {\n```").is_empty());
    let around = format!("![a](assets/1111111111111111.png)\n\n{own}\n\n![b](assets/2222222222222222.png)\n```bridge-themes\nassets/3333333333333333.png\n```");
    assert_eq!(names(&around), ["0123456789abcdef.jpg", "1111111111111111.png", "2222222222222222.png", "3333333333333333.png"]);
}

#[test]
fn targets_bind_the_personal_space_and_make_team_and_admin_org_spaces() {
    let (_dir, notes) = service();
    let owner = |id: &str, kind: &str, role: &str| Owner { id: id.into(), kind: kind.into(), name: format!("{id} name"), role: role.into(), ..serde_json::from_value(serde_json::json!({"id": id, "kind": kind})).unwrap() };
    let owners = vec![owner("p1", "person", "owner"), owner("t1", "team", "member"), owner("o1", "org", "member"), owner("o2", "org", "org_admin")];
    let targets = notes_targets(&notes, &owners, &owners).unwrap();
    assert_eq!(targets.iter().map(|target| target.owner_id.as_str()).collect::<Vec<_>>(), ["p1", "t1", "o2"]);
    assert_eq!(targets[0].space, notes.space());
    let kinds: Vec<String> = notes.spaces().unwrap().into_iter().map(|space| space.kind).collect();
    assert_eq!(kinds, ["personal", "team", "org"]);
    // Again: the same spaces. Then the team membership ends: its space goes.
    assert_eq!(notes_targets(&notes, &owners, &owners).unwrap(), targets);
    // Seed sync watermarks for the team space and confirm dropping it clears them.
    let team_space = targets[1].space.clone();
    notes
        .with_db(|db| {
            db.execute("INSERT INTO owner_sync(owner_id, feed_seq) VALUES('t1', 42)", [])?;
            db.execute("INSERT INTO page_sync(page_id, owner_id, pushed_n, pulled_seq) VALUES('team-page', 't1', 3, 7)", [])?;
            db.execute("INSERT INTO owner_asset_uploads(owner_id, sha256, uploaded_at) VALUES('t1', 'deadbeef', 1)", [])?;
            Ok(())
        })
        .unwrap();
    let left = vec![owners[0].clone(), owners[3].clone()];
    notes_targets(&notes, &left, &left).unwrap();
    assert!(notes.space_of_owner("t1").unwrap().is_none());
    assert_eq!(bound_targets(&notes).unwrap().len(), 2);
    let remaining: (i64, i64, i64) = notes
        .with_db(|db| {
            Ok((
                db.query_row("SELECT count(*) FROM owner_sync WHERE owner_id='t1'", [], |r| r.get(0))?,
                db.query_row("SELECT count(*) FROM page_sync WHERE owner_id='t1'", [], |r| r.get(0))?,
                db.query_row("SELECT count(*) FROM owner_asset_uploads WHERE owner_id='t1'", [], |r| r.get(0))?,
            ))
        })
        .unwrap();
    assert_eq!(remaining, (0, 0, 0), "dropping {team_space} clears sync bookmarks");
}

#[test]
fn error_line_counts_pages() {
    assert_eq!(error_line(&[]), None);
    assert_eq!(error_line(&[("p".into(), "Why.".into())]).unwrap(), "One page did not sync. Why.");
    assert_eq!(error_line(&[("p".into(), "Why.".into()), ("q".into(), "Other.".into())]).unwrap(), "2 pages did not sync. Why.");
}

/// Bytes Yjs wrote (`cloud/test/yjs-interop.test.ts` makes the same doc):
/// the Worker's runtime and this one read each other's updates.
const FROM_YJS: &str = "AQKSIQAEAQRib2R5DmhlbGxvIGZyb20geWpzKAEFcHJvcHMFdGl0bGUBdwtNYWRlIGluIHlqcwA=";
/// Bytes yrs writes for "hello from yrs" with client id 4243, checked by
/// that test with Yjs.
pub(crate) const FROM_YRS: &str = "AQGTIQAEAQRib2R5DmhlbGxvIGZyb20geXJzAA==";

#[test]
fn yrs_and_yjs_read_each_others_updates() {
    use yrs::updates::decoder::Decode;
    use yrs::{GetString, ReadTxn, Text, Transact};
    let bytes = B64.decode(FROM_YJS).unwrap();
    let page = doc::PageDoc::new();
    page.apply_scoped(doc::Scope::Shared, &bytes).unwrap();
    assert_eq!(page.body(), "hello from yjs");
    // And the merged form the Worker's compaction writes.
    let merged = yrs::merge_updates_v1([bytes.as_slice(), B64.decode(FROM_YRS).unwrap().as_slice()]).unwrap();
    let both = yrs::Doc::new();
    let text = both.get_or_insert_text("body");
    both.transact_mut().apply_update(yrs::Update::decode_v1(&merged).unwrap()).unwrap();
    let words = text.get_string(&both.transact());
    assert!(words.contains("hello from yjs") && words.contains("hello from yrs"), "{words}");

    let ours = yrs::Doc::with_client_id(4243);
    let body = ours.get_or_insert_text("body");
    body.insert(&mut ours.transact_mut(), 0, "hello from yrs");
    let encoded = ours.transact().encode_state_as_update_v1(&yrs::StateVector::default());
    assert_eq!(B64.encode(encoded), FROM_YRS, "update the constant here and in cloud/test/yjs-interop.test.ts");
}

#[test]
fn a_rate_limited_presign_keeps_its_refusal_and_reads_as_a_short_wait() {
    // A12: the edge limit answers `429 rate_limited` with a one-minute
    // Retry-After; publish must say "wait a minute", not "still uploading".
    let mut cloud = FakeCloud {
        presign_refusal: Some(Refusal::from_body(429, Some(std::time::Duration::from_secs(60)), Some(serde_json::json!({"error": "rate_limited", "retry_after_s": 60})))),
        ..FakeCloud::default()
    };
    let refusal = crate::cloud_sync::notes::upload_image(&mut cloud, "page_x", &"a".repeat(64), "image/png", vec![1, 2, 3]).unwrap().unwrap_err();
    assert_eq!((refusal.status, refusal.code.as_str()), (429, "rate_limited"));
    let message = crate::cloud_sync::artifacts::refused(&refusal, 0).to_string();
    assert!(message.contains("Wait a minute"), "{message}");
    assert!(!message.contains("still uploading"), "{message}");
}

