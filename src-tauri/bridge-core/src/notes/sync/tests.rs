//! Two installs of Bridge Notes swapping changes, with nothing between them
//! but a `Vec`. Each test closes one gap the baseline in this file's history
//! recorded (`before_*`). See `testing/feat-notes-sync-substrate.md`.

use std::sync::{Arc, Mutex};

use rusqlite::params;
use serde_json::json;

use super::*;
use crate::notes::database::tests::{database, property};
use crate::notes::doc::{key, PropertyType};
use crate::notes::projector;
use crate::notes::service::{agent_actor, CreatePage, EditPage, ListFilter, NewProperty, SchemaOp, UpdateNote, PERSON};

fn install() -> (tempfile::TempDir, NotesService) {
    let dir = tempfile::tempdir().unwrap();
    let notes = NotesService::open(dir.path(), Arc::new(|workspace: &str| workspace == "ws-known")).unwrap();
    (dir, notes)
}

fn page(notes: &NotesService, title: &str, body: &str) -> String {
    notes.create(CreatePage { title: Some(title.into()), content: Some(body.into()), ..Default::default() }, PERSON).unwrap().id
}

/// Everything shared in an install's own space.
fn everything(notes: &NotesService) -> Vec<SyncUpdate> {
    notes.export_updates(notes.space(), 0, MAX_EXPORT, false).unwrap().updates
}

/// Hand `from`'s whole shared log to `to`.
fn deliver(from: &NotesService, to: &NotesService) -> RemoteApplied {
    to.apply_remote(to.space(), &everything(from)).unwrap()
}

/// Swap until both installs have every change.
fn swap(first: &NotesService, second: &NotesService) {
    deliver(first, second);
    deliver(second, first);
}

fn count(notes: &NotesService, sql: &str, page: &str) -> i64 {
    notes.with_db(|db| Ok(db.query_row(sql, params![page], |row| row.get(0))?)).unwrap()
}

/// The property keys of the document every install shares, replayed from the
/// shared rows alone.
fn shared_keys(notes: &NotesService, page: &str) -> Vec<String> {
    use yrs::updates::decoder::Decode;
    use yrs::{Map, Transact};
    let bytes: Vec<Vec<u8>> = notes
        .with_db(|db| {
            let mut statement = db.prepare("SELECT update_bytes FROM page_updates WHERE page_id=?1 AND scope='shared' ORDER BY seq")?;
            let rows = statement.query_map(params![page], |row| row.get(0))?.collect::<Result<_, _>>()?;
            Ok(rows)
        })
        .unwrap();
    let shared = yrs::Doc::new();
    for update in &bytes {
        shared.transact_mut().apply_update(yrs::Update::decode_v1(update).unwrap()).unwrap();
    }
    let map = shared.get_or_insert_map(doc::PROPS);
    let txn = shared.transact();
    let mut keys: Vec<String> = map.keys(&txn).map(str::to_owned).collect();
    keys.sort();
    keys
}

/// What two installs must agree on for one page.
fn shape(notes: &NotesService, id: &str) -> (Option<String>, String, Vec<String>, String, String, Option<String>) {
    let read = notes.read(id).unwrap();
    (read.note.title, read.markdown, read.note.tags, read.note.kind, read.note.state, read.note.parent_id)
}

#[test]
fn project_and_chat_ids_stay_out_of_the_shared_document() {
    let (_dir, notes) = install();
    let note = notes
        .create(CreatePage { title: Some("Launch".into()), content: Some("ship it".into()), workspace_id: Some("ws-known".into()), ..Default::default() }, PERSON)
        .unwrap();
    notes.update(UpdateNote { id: note.id.clone(), add_session_id: Some("chat-1".into()), ..Default::default() }, PERSON).unwrap();
    let keys = shared_keys(&notes, &note.id);
    assert!(!keys.contains(&key::WORKSPACE.to_owned()) && !keys.contains(&key::SESSIONS.to_owned()), "{keys:?}");
    // This install still knows both, they are their own rows in the log, and
    // nothing that leaves the device carries them.
    let read = notes.read(&note.id).unwrap().note;
    assert_eq!((read.workspace_id.as_deref(), read.session_ids.as_slice()), (Some("ws-known"), ["chat-1".to_owned()].as_slice()));
    assert_eq!(count(&notes, "SELECT COUNT(*) FROM page_updates WHERE page_id=?1 AND scope='local'", &note.id), 2);
    let leaving = everything(&notes);
    assert!(leaving.iter().all(|update| !String::from_utf8_lossy(&update.bytes).contains("ws-known") && !String::from_utf8_lossy(&update.bytes).contains("chat-1")));
    // A project-only change is still a change: it has a new seq and is logged.
    let cleared = notes.update(UpdateNote { id: note.id.clone(), clear_workspace: true, ..Default::default() }, PERSON).unwrap();
    assert!(cleared.seq > read.seq && cleared.workspace_id.is_none());
    notes.update(UpdateNote { id: note.id.clone(), workspace_id: Some("ws-known".into()), ..Default::default() }, PERSON).unwrap();
    // Linking is not a version of the page: history shows the one write that
    // made it, however many links changed since.
    assert_eq!(notes.history(&note.id).unwrap().versions.len(), 1);
    // The log alone restores both.
    notes.rebuild_index().unwrap();
    let rebuilt = notes.read(&note.id).unwrap().note;
    assert_eq!((rebuilt.workspace_id.as_deref(), rebuilt.session_ids.len()), (Some("ws-known"), 1));
    // An older version still reads the link as it was then.
    let old = notes.with_db(|db| Ok(doc::load_page(db, &note.id, Some(cleared.seq))?.0.props().workspace_id)).unwrap();
    assert_eq!(old, None);
}

#[test]
fn a_second_install_takes_the_first_ones_changes() {
    let (_a, first) = install();
    let (_b, second) = install();
    let parent = page(&first, "Launch", "ship it");
    let child = first
        .create(CreatePage { title: Some("Buy domain".into()), content: Some("- [ ] bridge.dev".into()), parent_id: Some(parent.clone()), kind: Some("task".into()), tags: vec!["launch".into()], ..Default::default() }, PERSON)
        .unwrap()
        .id;
    first.update(UpdateNote { id: parent.clone(), workspace_id: Some("ws-known".into()), add_session_id: Some("chat-a".into()), ..Default::default() }, PERSON).unwrap();
    let heard = Arc::new(Mutex::new(Vec::new()));
    let sink = heard.clone();
    second.set_listener(Arc::new(move |changed| sink.lock().unwrap().push(changed.page_id.clone())));

    let applied = deliver(&first, &second);
    assert_eq!((applied.pages.len(), applied.known, applied.refused.len()), (2, 0, 0), "{applied:?}");
    assert_ne!(first.space(), second.space());
    for id in [&parent, &child] {
        assert_eq!(shape(&first, id), shape(&second, id));
        let note = second.read(id).unwrap().note;
        // The page is in the second install's own space, on disk, and listed.
        assert_eq!(note.space_id, second.space());
        assert!(note.path.as_deref().is_some_and(|path| std::path::Path::new(path).exists()), "{:?}", note.path);
        assert!(second.list(&ListFilter::default()).unwrap().iter().any(|listed| &listed.id == id));
    }
    assert_eq!(second.read(&parent).unwrap().tasks.len(), 1);
    let mut announced = heard.lock().unwrap().clone();
    announced.sort();
    let mut expected = vec![parent.clone(), child.clone()];
    expected.sort();
    assert_eq!(announced, expected);
    // The first install's project and chat are its own: the second has none,
    // and its own links for the page stay its own.
    let there = second.read(&parent).unwrap().note;
    assert_eq!((there.workspace_id, there.session_ids.len()), (None, 0));
    second.update(UpdateNote { id: parent.clone(), add_session_id: Some("chat-b".into()), ..Default::default() }, PERSON).unwrap();
    swap(&first, &second);
    assert_eq!(first.read(&parent).unwrap().note.session_ids, ["chat-a"]);
    assert_eq!(second.read(&parent).unwrap().note.session_ids, ["chat-b"]);
    // Search and history work on the page that arrived.
    assert_eq!(second.list(&ListFilter { query: Some("domain".into()), ..Default::default() }).unwrap().len(), 1);
    assert!(second.history(&parent).unwrap().versions.iter().any(|version| version.body_changed && version.actor == PERSON));
}

#[test]
fn a_change_delivered_twice_is_stored_once() {
    let (_a, first) = install();
    let (_b, second) = install();
    let id = page(&first, "Launch", "ship it");
    let once = deliver(&first, &second);
    let logged = count(&second, "SELECT COUNT(*) FROM page_updates WHERE page_id=?1", &id);
    let seq = second.read(&id).unwrap().seq;
    let twice = deliver(&first, &second);
    assert_eq!((once.applied, once.known), (1, 0));
    assert_eq!((twice.applied, twice.known, twice.pages.len()), (0, 1, 0));
    assert_eq!(count(&second, "SELECT COUNT(*) FROM page_updates WHERE page_id=?1", &id), logged);
    assert_eq!(second.read(&id).unwrap().seq, seq);
    // The same change twice in one batch is one change too.
    let (_c, third) = install();
    let doubled: Vec<SyncUpdate> = everything(&first).into_iter().flat_map(|update| [update.clone(), update]).collect();
    let both = third.apply_remote(third.space(), &doubled).unwrap();
    assert_eq!((both.applied, both.known), (1, 1));
    // A change keeps one identity on every install.
    let ids = |notes: &NotesService| -> Vec<String> { everything(notes).into_iter().map(|update| update.update_id).collect() };
    assert_eq!(ids(&first), ids(&second));
}

#[test]
fn changes_apply_in_any_order_and_converge() {
    let (_a, first) = install();
    let (_b, second) = install();
    let id = page(&first, "Launch", "ship it");
    deliver(&first, &second);
    // Both edit the same page with no connection between them.
    first.edit(EditPage { id: id.clone(), append: Some(bridge_protocol::messages::NoteAppend { content: "A: ".into(), position: "start".into() }), ..Default::default() }, PERSON).unwrap();
    first.update(UpdateNote { id: id.clone(), title: Some("Launch plan".into()), ..Default::default() }, PERSON).unwrap();
    second.edit(EditPage { id: id.clone(), text: Some("ship it today".into()), ..Default::default() }, PERSON).unwrap();
    second.update(UpdateNote { id: id.clone(), tags: Some(vec!["q4".into()]), ..Default::default() }, PERSON).unwrap();
    swap(&first, &second);
    let merged = shape(&first, &id);
    assert_eq!(merged, shape(&second, &id));
    assert_eq!((merged.0.as_deref(), merged.2.as_slice()), (Some("Launch plan"), ["q4".to_owned()].as_slice()));
    assert!(merged.1.contains("A: ") && merged.1.contains("ship it today"), "{}", merged.1);
    // A third install gets every change newest first, one at a time: each
    // waits for the changes it builds on, and the page ends the same.
    let (_c, third) = install();
    let mut backwards = everything(&first);
    backwards.reverse();
    for update in &backwards {
        third.apply_remote(third.space(), std::slice::from_ref(update)).unwrap();
    }
    assert_eq!(shape(&third, &id), merged);
    // Its file says the same words.
    let path = third.read(&id).unwrap().note.path.unwrap();
    assert!(std::fs::read_to_string(path).unwrap().contains("ship it today"));
}

#[test]
fn a_delete_and_an_edit_converge() {
    let (_a, first) = install();
    let (_b, second) = install();
    let id = page(&first, "Launch", "ship it");
    deliver(&first, &second);
    let file = second.read(&id).unwrap().note.path.unwrap();
    first.delete(&id, PERSON).unwrap();
    second.edit(EditPage { id: id.clone(), text: Some("ship it, edited after the delete".into()), ..Default::default() }, PERSON).unwrap();
    swap(&first, &second);
    // The tombstone holds on both, and the mirrored file is gone.
    assert!(first.read(&id).is_err() && second.read(&id).is_err());
    assert!(!std::path::Path::new(&file).exists());
    assert!(second.list(&ListFilter::default()).unwrap().iter().all(|listed| listed.id != id));
}

#[test]
fn a_database_row_converges() {
    let (_a, first) = install();
    let (_b, second) = install();
    let books = database(&first, "Reading list");
    let rating = property(&first, &books, "Rating", PropertyType::Number);
    let row = first.create(CreatePage { title: Some("DDIA".into()), parent_id: Some(books.clone()), ..Default::default() }, PERSON).unwrap().id;
    first.set_values(&row, &[(rating.clone(), Some(json!(5)))], PERSON).unwrap();
    // The row is delivered before the database it belongs to.
    let mut updates = everything(&first);
    updates.sort_by_key(|update| update.page_id != row);
    second.apply_remote(second.space(), &updates).unwrap();
    assert_eq!(second.database(&books).unwrap().schema.get(&rating).map(|def| def.name.clone()).as_deref(), Some("Rating"));
    assert_eq!(second.read(&row).unwrap().values.and_then(|values| values.get(&rating).cloned()), Some(json!(5)));
    let indexed = |notes: &NotesService| -> Option<f64> {
        notes.with_db(|db| Ok(db.query_row("SELECT num_v FROM page_values WHERE page_id=?1 AND prop_id=?2", params![row, rating], |r| r.get(0))?)).unwrap()
    };
    assert_eq!((indexed(&first), indexed(&second)), (Some(5.0), Some(5.0)));
    // A cell changed on the second install comes back to the first.
    second.set_values(&row, &[(rating.clone(), Some(json!(4)))], PERSON).unwrap();
    deliver(&second, &first);
    assert_eq!(indexed(&first), Some(4.0));
}

#[test]
fn export_pages_through_the_cursor() {
    let (_a, first) = install();
    let (_b, second) = install();
    let ids: Vec<String> = (0..5).map(|index| page(&first, &format!("Page {index}"), "words")).collect();
    first.update(UpdateNote { id: ids[0].clone(), workspace_id: Some("ws-known".into()), ..Default::default() }, PERSON).unwrap();
    let head = first.export_updates(first.space(), 0, 2, false).unwrap();
    assert_eq!((head.updates.len(), head.has_more), (2, true));
    let rest = first.export_updates(first.space(), head.next_after, MAX_EXPORT, false).unwrap();
    assert_eq!((rest.updates.len(), rest.has_more), (3, false));
    assert_eq!(first.export_updates(first.space(), rest.next_after, MAX_EXPORT, false).unwrap(), ExportBatch { updates: Vec::new(), next_after: rest.next_after, has_more: false });
    let exported: Vec<&str> = head.updates.iter().chain(&rest.updates).map(|update| update.page_id.as_str()).collect();
    assert_eq!(exported, ids.iter().map(String::as_str).collect::<Vec<_>>());
    // The system database and the local row are in the log and never leave.
    let system: i64 = first.with_db(|db| Ok(db.query_row("SELECT COUNT(*) FROM page_updates WHERE page_id IN (SELECT system_database_id FROM spaces)", [], |row| row.get(0))?)).unwrap();
    assert!(system > 0);
    assert_eq!(count(&first, "SELECT COUNT(*) FROM page_updates WHERE page_id=?1 AND scope='local'", &ids[0]), 1);
    // Another space's rows are not this one's.
    assert!(first.export_updates("no-such-space", 0, MAX_EXPORT, false).unwrap().updates.is_empty());
    // An upload sends what this device wrote, not what it received.
    deliver(&first, &second);
    let mine = page(&second, "Mine", "words");
    let upload = second.export_updates(second.space(), 0, MAX_EXPORT, true).unwrap();
    assert_eq!(upload.updates.iter().map(|update| update.page_id.as_str()).collect::<Vec<_>>(), [mine.as_str()]);
    assert_eq!(everything(&second).len(), 6);
}

#[test]
fn remote_changes_are_refused_when_they_do_not_fit() {
    let (_a, first) = install();
    let (_b, second) = install();
    let good = page(&first, "Good", "words");
    let bad = page(&first, "Bad", "words");
    let mut updates = everything(&first);
    let logged = |notes: &NotesService| -> i64 { notes.with_db(|db| Ok(db.query_row("SELECT COUNT(*) FROM page_updates", [], |row| row.get(0))?)).unwrap() };
    let before = logged(&second);
    // An unknown space refuses the whole delivery.
    assert!(second.apply_remote("no-such-space", &updates).is_err());
    // An id that is not the hash of the bytes, and bytes that are no update.
    updates.iter_mut().find(|update| update.page_id == bad).unwrap().update_id = "0".repeat(32);
    let garbage = SyncUpdate { update_id: doc::update_id(b"not yjs"), page_id: "garbage".into(), hlc: "0000000000001-000000-x".into(), actor: PERSON.into(), device_id: "x".into(), person_id: None, bytes: b"not yjs".to_vec() };
    updates.push(garbage);
    let applied = second.apply_remote(second.space(), &updates).unwrap();
    assert_eq!((applied.pages.as_slice(), applied.refused.len()), ([good.clone()].as_slice(), 2), "{applied:?}");
    assert!(applied.refused.iter().any(|refused| refused.page_id == bad && refused.reason.contains("does not match")));
    assert_eq!(logged(&second), before + 1);
    assert!(second.read(&bad).is_err() && second.read("garbage").is_err());
    // A page stays in the space it arrived in.
    let team = second.create_space("Team", "owner-team", "team").unwrap();
    let moved = second.apply_remote(&team, &everything(&first)).unwrap();
    assert!(moved.refused.iter().any(|refused| refused.page_id == good && refused.reason.contains("another space")), "{moved:?}");
    assert_eq!(second.read(&good).unwrap().note.space_id, second.space());
    // Another install's system database is not a page to share.
    let system: Vec<SyncUpdate> = first
        .with_db(|db| {
            let mut statement = db.prepare("SELECT update_id, page_id, hlc, actor, device_id, update_bytes FROM page_updates WHERE page_id IN (SELECT system_database_id FROM spaces)")?;
            let rows = statement
                .query_map([], |row| Ok(SyncUpdate { update_id: row.get(0)?, page_id: row.get(1)?, hlc: row.get(2)?, actor: row.get(3)?, device_id: row.get(4)?, person_id: None, bytes: row.get(5)? }))?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })
        .unwrap();
    let refused = second.apply_remote(second.space(), &system).unwrap();
    assert_eq!((refused.applied, refused.refused.len()), (0, 1), "{refused:?}");
    assert_eq!(count(&second, "SELECT COUNT(*) FROM pages WHERE id=?1", &system[0].page_id), 0);
}

#[test]
fn changes_record_who_was_signed_in() {
    let (_a, first) = install();
    let (_b, second) = install();
    let people = |notes: &NotesService, id: &str| -> Vec<(String, Option<String>)> {
        notes
            .with_db(|db| {
                let mut statement = db.prepare("SELECT actor, person_id FROM page_updates WHERE page_id=?1 ORDER BY seq")?;
                let rows = statement.query_map(params![id], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
                Ok(rows)
            })
            .unwrap()
    };
    let id = page(&first, "Launch", "signed out");
    first.set_person(Some("user_ana".into()));
    let agent = agent_actor("claude", "chat-1");
    first.edit(EditPage { id: id.clone(), text: Some("signed in".into()), ..Default::default() }, PERSON).unwrap();
    first.edit(EditPage { id: id.clone(), append: Some(bridge_protocol::messages::NoteAppend { content: "by an agent".into(), position: "end".into() }), ..Default::default() }, &agent).unwrap();
    first.set_person(None);
    first.update(UpdateNote { id: id.clone(), title: Some("Signed out again".into()), ..Default::default() }, PERSON).unwrap();
    let ana = Some("user_ana".to_owned());
    let expected = vec![(PERSON.to_owned(), None), (PERSON.to_owned(), ana.clone()), (agent.clone(), ana.clone()), (PERSON.to_owned(), None)];
    assert_eq!(people(&first, &id), expected);
    // Who wrote a change travels with it, whoever is signed in where it lands.
    second.set_person(Some("user_ben".into()));
    deliver(&first, &second);
    assert_eq!(people(&second, &id), expected);
    second.edit(EditPage { id: id.clone(), append: Some(bridge_protocol::messages::NoteAppend { content: "ben".into(), position: "end".into() }), ..Default::default() }, PERSON).unwrap();
    assert_eq!(people(&second, &id).last().cloned(), Some((PERSON.to_owned(), Some("user_ben".to_owned()))));
    assert_eq!(second.read(&id).unwrap().note.last_actor, PERSON);
}

#[test]
fn the_clock_follows_remote_stamps() {
    let (_a, first) = install();
    let (_b, second) = install();
    let id = page(&first, "Launch", "words");
    let mut updates = everything(&first);
    // The first install's clock is half a minute ahead of this one's.
    let ahead = chrono::Utc::now().timestamp_millis() + 30_000;
    updates[0].hlc = format!("{ahead:013}-000002-{}", updates[0].device_id);
    second.apply_remote(second.space(), &updates).unwrap();
    second.edit(EditPage { id: id.clone(), text: Some("words, then more".into()), ..Default::default() }, PERSON).unwrap();
    let stamps: Vec<String> = second
        .with_db(|db| {
            let mut statement = db.prepare("SELECT hlc FROM page_updates WHERE page_id=?1 ORDER BY seq")?;
            let rows = statement.query_map(params![id], |row| row.get(0))?.collect::<Result<_, _>>()?;
            Ok(rows)
        })
        .unwrap();
    assert!(stamps[0] < stamps[1], "a later local change must sort after the remote one: {stamps:?}");
    // A stamp an hour ahead is kept on its row and not followed.
    let (_c, third) = install();
    let far = chrono::Utc::now().timestamp_millis() + 3_600_000;
    updates[0].hlc = format!("{far:013}-000000-{}", updates[0].device_id);
    third.apply_remote(third.space(), &updates).unwrap();
    let other = page(&third, "Local", "words");
    let local: String = third.with_db(|db| Ok(db.query_row("SELECT hlc FROM page_updates WHERE page_id=?1", params![other], |row| row.get(0))?)).unwrap();
    assert!(local < updates[0].hlc, "{local}");
}

#[test]
fn a_space_binds_to_one_owner() {
    let (_dir, notes) = install();
    let personal = notes.space().to_owned();
    assert_eq!(notes.spaces().unwrap(), [SpaceInfo { id: personal.clone(), name: "Personal".into(), kind: "personal".into(), owner_id: None, owner_kind: None }]);
    notes.bind_space_owner(&personal, "owner-ana", "person").unwrap();
    // Binding again to the same owner is fine; to another is not.
    notes.bind_space_owner(&personal, "owner-ana", "person").unwrap();
    assert!(notes.bind_space_owner(&personal, "owner-other", "person").is_err());
    assert!(notes.bind_space_owner(&personal, "owner-ana", "robot").is_err());
    assert!(notes.bind_space_owner("no-such-space", "owner-x", "team").is_err());
    let team = notes.create_space("Store 12", "owner-store", "team").unwrap();
    assert!(notes.create_space("Store 12 again", "owner-store", "team").is_err());
    assert!(notes.create_space("Mine again", "owner-ana", "person").is_err());
    assert_eq!(notes.space_of_owner("owner-ana").unwrap().as_deref(), Some(personal.as_str()));
    assert_eq!(notes.space_of_owner("owner-store").unwrap().as_deref(), Some(team.as_str()));
    assert_eq!(notes.space_of_owner("owner-nobody").unwrap(), None);
    let spaces = notes.spaces().unwrap();
    assert_eq!(spaces.iter().map(|space| (space.kind.as_str(), space.owner_kind.as_deref())).collect::<Vec<_>>(), [("personal", Some("person")), ("team", Some("team"))]);
}

#[test]
fn dropping_a_space_removes_it_whole() {
    let (_a, teammate) = install();
    let (dir, notes) = install();
    let mine = page(&notes, "Mine", "my words");
    let books = database(&teammate, "Team reading");
    let rating = property(&teammate, &books, "Rating", PropertyType::Number);
    let row = teammate.create(CreatePage { title: Some("DDIA".into()), content: Some("see [[Team plan]]".into()), parent_id: Some(books.clone()), ..Default::default() }, PERSON).unwrap().id;
    teammate.set_values(&row, &[(rating, Some(json!(5)))], PERSON).unwrap();
    let plan = page(&teammate, "Team plan", "the plan");
    let team = notes.create_space("Team", "owner-team", "team").unwrap();
    let applied = notes.apply_remote(&team, &everything(&teammate)).unwrap();
    assert_eq!((applied.pages.len(), applied.refused.len()), (3, 0), "{applied:?}");
    notes.set_sync_cursor(&team, "cloud", SyncCursor { pushed: 3, pulled: 9 }).unwrap();
    // Team pages are indexed in the team space, not among this install's own.
    assert_eq!(count(&notes, "SELECT COUNT(*) FROM pages WHERE space_id=?1", &team), 3);
    assert!(notes.list(&ListFilter::default()).unwrap().iter().all(|listed| listed.id != plan));
    let files: Vec<String> = notes
        .with_db(|db| {
            let mut statement = db.prepare("SELECT path FROM pages WHERE space_id=?1 AND path IS NOT NULL")?;
            let rows = statement.query_map(params![team], |row| row.get(0))?.collect::<Result<_, _>>()?;
            Ok(rows)
        })
        .unwrap();
    assert_eq!(files.len(), 3);

    assert_eq!(notes.drop_space(&team).unwrap(), 3);
    for table in ["pages", "page_updates", "page_links", "page_values", "database_props", "space_sync"] {
        assert_eq!(count(&notes, &format!("SELECT COUNT(*) FROM {table} WHERE space_id=?1"), &team), 0, "{table}");
    }
    assert_eq!(count(&notes, "SELECT COUNT(*) FROM pages_fts WHERE space_id=?1", &team), 0);
    assert_eq!(count(&notes, "SELECT COUNT(*) FROM spaces WHERE id=?1", &team), 0);
    assert!(files.iter().all(|file| !std::path::Path::new(file).exists()));
    // This install's own pages are untouched, and survive a reopen.
    assert_eq!(notes.read(&mine).unwrap().markdown, "my words");
    assert!(notes.drop_space(&team).is_err());
    drop(notes);
    let reopened = NotesService::open(dir.path(), Arc::new(|_: &str| false)).unwrap();
    assert_eq!(reopened.read(&mine).unwrap().markdown, "my words");
    assert_eq!(reopened.spaces().unwrap().len(), 1);
    // The owner can be given a space again, and its pages can come back.
    let again = reopened.create_space("Team", "owner-team", "team").unwrap();
    assert_eq!(reopened.apply_remote(&again, &everything(&teammate)).unwrap().pages.len(), 3);
}

#[test]
fn one_shared_copy_goes_with_its_file_and_only_the_images_no_other_copy_shows() {
    let (_a, teammate) = install();
    let (_dir, notes) = install();
    let mine = page(&notes, "Mine", "my words");
    let first = page(&teammate, "First", "![a](assets/aaaaaaaaaaaaaaaa.png) and ![b](assets/bbbbbbbbbbbbbbbb.png)");
    let second = page(&teammate, "Second", "![b](assets/bbbbbbbbbbbbbbbb.png)");
    let shared = notes.shared_space().unwrap();
    assert_eq!(notes.apply_remote(&shared, &everything(&teammate)).unwrap().pages.len(), 2);
    notes
        .with_db(|db| {
            for hash in ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"] {
                db.execute("INSERT INTO assets(space_id, hash, mime, ext, size, bytes, created_at) VALUES(?1, ?2, 'image/png', 'png', 1, X'01', 't')", params![shared, hash])?;
            }
            db.execute("INSERT INTO page_sync(page_id, owner_id, artifact_id) VALUES(?1, 'own_bo', 'art_1')", params![first])?;
            Ok(())
        })
        .unwrap();
    assert!(notes.list(&ListFilter::default()).unwrap().iter().all(|listed| listed.id == mine), "copies stay out of the personal list");
    let file: Option<String> = notes.with_db(|db| Ok(db.query_row("SELECT path FROM pages WHERE id=?1", params![first], |row| row.get(0))?)).unwrap();

    assert!(notes.remove_mirror(&first).unwrap());
    for (table, column) in [("pages", "id"), ("page_updates", "page_id"), ("page_sync", "page_id"), ("pages_fts_map", "page_id"), ("page_links", "from_page_id")] {
        assert_eq!(count(&notes, &format!("SELECT COUNT(*) FROM {table} WHERE {column}=?1"), &first), 0, "{table}");
    }
    let assets: Vec<String> = notes
        .with_db(|db| {
            let mut statement = db.prepare("SELECT hash FROM assets WHERE space_id=?1 ORDER BY hash")?;
            let rows = statement.query_map(params![shared], |row| row.get(0))?.collect::<Result<_, _>>()?;
            Ok(rows)
        })
        .unwrap();
    assert_eq!(assets, ["bbbbbbbbbbbbbbbb"], "the second copy still shows b");
    if let Some(file) = file {
        assert!(!std::path::Path::new(&file).exists());
    }
    assert!(notes.read(&second).is_ok());
    assert!(!notes.remove_mirror(&first).unwrap(), "already gone");
    let refused = notes.remove_mirror(&mine).unwrap_err().to_string();
    assert!(refused.contains("only a shared page's copy"), "{refused}");
    assert_eq!(notes.read(&mine).unwrap().markdown, "my words");
}

#[test]
fn the_personal_space_cannot_be_dropped() {
    let (_dir, notes) = install();
    let mine = page(&notes, "Mine", "my words");
    let personal = notes.space().to_owned();
    let error = notes.drop_space(&personal).unwrap_err().to_string();
    assert!(error.contains("personal space"), "{error}");
    assert_eq!(notes.read(&mine).unwrap().markdown, "my words");
}

#[test]
fn sync_cursors_are_kept_per_space_and_peer() {
    let (_dir, notes) = install();
    let personal = notes.space().to_owned();
    assert_eq!(notes.sync_cursor(&personal, "cloud").unwrap(), SyncCursor::default());
    notes.set_sync_cursor(&personal, "cloud", SyncCursor { pushed: 12, pulled: 40 }).unwrap();
    notes.set_sync_cursor(&personal, "laptop", SyncCursor { pushed: 3, pulled: 0 }).unwrap();
    notes.set_sync_cursor(&personal, "cloud", SyncCursor { pushed: 15, pulled: 41 }).unwrap();
    assert_eq!(notes.sync_cursor(&personal, "cloud").unwrap(), SyncCursor { pushed: 15, pulled: 41 });
    assert_eq!(notes.sync_cursor(&personal, "laptop").unwrap(), SyncCursor { pushed: 3, pulled: 0 });
    assert!(notes.set_sync_cursor("no-such-space", "cloud", SyncCursor::default()).is_err());
}

#[test]
fn a_remote_rename_reaches_the_rows_files() {
    let (_a, first) = install();
    let (_b, second) = install();
    let books = database(&first, "Reading list");
    let rating = property(&first, &books, "Rating", PropertyType::Number);
    let row = first.create(CreatePage { title: Some("DDIA".into()), content: Some("a book".into()), parent_id: Some(books.clone()), ..Default::default() }, PERSON).unwrap().id;
    first.set_values(&row, &[(rating.clone(), Some(json!(5)))], PERSON).unwrap();
    deliver(&first, &second);
    let file = second.read(&row).unwrap().note.path.unwrap();
    assert!(std::fs::read_to_string(&file).unwrap().contains("Rating"));
    // The column is renamed on the first install. The row itself did not
    // change, yet its file on the second must say the new name.
    first.update_schema(&books, &[SchemaOp::Rename { prop: rating.clone(), name: "Score".into() }], PERSON).unwrap();
    deliver(&first, &second);
    let text = std::fs::read_to_string(&file).unwrap();
    assert!(text.contains("Score") && !text.contains("Rating"), "{text}");
    // Someone edits the words outside Bridge: the cell is still there after.
    std::fs::write(&file, format!("{text}\nan outside edit\n")).unwrap();
    projector::import_changes(&second).unwrap();
    let page = second.read(&row).unwrap();
    assert!(page.markdown.contains("an outside edit"), "{}", page.markdown);
    assert_eq!(page.values.and_then(|values| values.get(&rating).cloned()), Some(json!(5)));
}

#[test]
fn a_relation_between_pages_that_arrived_can_be_set() {
    let (_a, first) = install();
    let (_b, second) = install();
    let list = database(&first, "Reading list");
    let related = first
        .update_schema(&list, &[SchemaOp::Add(NewProperty { name: "Related".into(), kind: "relation".into(), relation: Some(list.clone()), ..Default::default() })], PERSON)
        .unwrap()
        .added[0]
        .0
        .clone();
    let row = |title: &str| first.create(CreatePage { title: Some(title.into()), parent_id: Some(list.clone()), ..Default::default() }, PERSON).unwrap().id;
    let (one, two) = (row("DDIA"), row("SICP"));
    deliver(&first, &second);
    // The rows name the first install's space; the second looks the target
    // up in its own.
    second.set_values(&one, &[(related.clone(), Some(json!([two.clone()])))], PERSON).unwrap();
    assert_eq!(second.read(&one).unwrap().values.and_then(|values| values.get(&related).cloned()), Some(json!([two.clone()])));
    // The same through an update that also changes a property.
    second.update(UpdateNote { id: two.clone(), title: Some("SICP, 2nd".into()), values: vec![(related.clone(), Some(json!([one.clone()])))], ..Default::default() }, PERSON).unwrap();
    deliver(&second, &first);
    assert_eq!(first.read(&two).unwrap().values.and_then(|values| values.get(&related).cloned()), Some(json!([one])));
}

#[test]
fn a_page_that_arrives_backwards_keeps_its_creator() {
    let (_a, first) = install();
    let (_b, second) = install();
    let id = page(&first, "Launch", "ship it");
    let agent = agent_actor("claude", "chat-1");
    first.edit(EditPage { id: id.clone(), append: Some(bridge_protocol::messages::NoteAppend { content: "by an agent".into(), position: "end".into() }), ..Default::default() }, &agent).unwrap();
    let updates = everything(&first);
    assert_eq!(updates.len(), 2);
    // The agent's edit lands before the page it edits.
    second.apply_remote(second.space(), &updates[1..]).unwrap();
    second.apply_remote(second.space(), &updates[..1]).unwrap();
    let (here, there) = (first.read(&id).unwrap().note, second.read(&id).unwrap().note);
    assert_eq!((there.created_by.as_str(), &there.created_at), (PERSON, &here.created_at));
    assert_eq!((there.last_actor, shape(&second, &id)), (agent, shape(&first, &id)));
}
