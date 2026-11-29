//! What two installs of Bridge Notes can do with each other today: nothing.
//!
//! Each test states one gap and passes on the code as it is. The sync
//! substrate replaces every one of them with the behaviour that closes it.
//! See `testing/feat-notes-sync-substrate.md`.

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use rusqlite::params;

    use crate::notes::doc::{self, key};
    use crate::notes::service::{CreatePage, ListFilter, NotesService, UpdateNote, PERSON};

    fn install() -> (tempfile::TempDir, NotesService) {
        let dir = tempfile::tempdir().unwrap();
        let notes = NotesService::open(dir.path(), Arc::new(|workspace: &str| workspace == "ws-known")).unwrap();
        (dir, notes)
    }

    fn columns(notes: &NotesService, table: &str) -> Vec<String> {
        notes
            .with_db(|db| {
                let mut statement = db.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))?;
                let names = statement.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
                Ok(names)
            })
            .unwrap()
    }

    /// The raw property map of the page document every install would share.
    fn shared_keys(notes: &NotesService, page: &str) -> Vec<String> {
        use yrs::{Map, Transact};
        let bytes: Vec<Vec<u8>> = notes
            .with_db(|db| {
                let mut statement = db.prepare("SELECT update_bytes FROM page_updates WHERE page_id=?1 ORDER BY seq")?;
                let rows = statement.query_map(params![page], |row| row.get(0))?.collect::<Result<_, _>>()?;
                Ok(rows)
            })
            .unwrap();
        let shared = yrs::Doc::new();
        for update in &bytes {
            use yrs::updates::decoder::Decode;
            shared.transact_mut().apply_update(yrs::Update::decode_v1(update).unwrap()).unwrap();
        }
        let map = shared.get_or_insert_map(doc::PROPS);
        let txn = shared.transact();
        let mut keys: Vec<String> = map.keys(&txn).map(str::to_owned).collect();
        keys.sort();
        keys
    }

    #[test]
    fn before_project_and_chat_ids_ride_in_the_shared_document() {
        let (_dir, notes) = install();
        let note = notes
            .create(CreatePage { title: Some("Launch".into()), content: Some("ship it".into()), workspace_id: Some("ws-known".into()), ..Default::default() }, PERSON)
            .unwrap();
        notes.update(UpdateNote { id: note.id.clone(), add_session_id: Some("chat-1".into()), ..Default::default() }, PERSON).unwrap();
        let keys = shared_keys(&notes, &note.id);
        // Ids that only this install can resolve are part of the document a
        // second install or a teammate would receive.
        assert!(keys.contains(&key::WORKSPACE.to_owned()), "{keys:?}");
        assert!(keys.contains(&key::SESSIONS.to_owned()), "{keys:?}");
    }

    #[test]
    fn before_a_second_install_cannot_take_the_first_ones_changes() {
        let (_a, first) = install();
        let (_b, second) = install();
        let note = first.create(CreatePage { title: Some("Launch".into()), content: Some("ship it".into()), ..Default::default() }, PERSON).unwrap();
        // There is no way in: the only thing to try is copying the log rows.
        let rows: Vec<(i64, String, String, String, Vec<u8>)> = first
            .with_db(|db| {
                let mut statement = db.prepare("SELECT seq, hlc, actor, device_id, update_bytes FROM page_updates WHERE page_id=?1 ORDER BY seq")?;
                let rows = statement.query_map(params![note.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)))?.collect::<Result<_, _>>()?;
                Ok(rows)
            })
            .unwrap();
        second
            .with_db(|db| {
                for (seq, hlc, actor, device, bytes) in &rows {
                    db.execute(
                        "INSERT INTO page_updates(page_id, seq, hlc, actor, device_id, update_bytes) VALUES(?1,?2,?3,?4,?5,?6)",
                        params![note.id, seq, hlc, actor, device, bytes],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        // The page names the first install's personal space, which the second
        // does not have, so its index cannot hold the page.
        let rebuilt = second.rebuild_index();
        assert!(rebuilt.is_err(), "the copied page indexed after all: {rebuilt:?}");
        assert!(second.list(&ListFilter::default()).unwrap().iter().all(|listed| listed.id != note.id));
        assert_ne!(first.space(), second.space());
    }

    #[test]
    fn before_a_change_has_no_identity_across_installs() {
        let (_dir, notes) = install();
        let log = columns(&notes, "page_updates");
        // A change is known only by a per-device, per-page counter: the same
        // change delivered twice cannot be recognised, and there is no order
        // across pages to resume an upload from.
        assert_eq!(log, ["page_id", "seq", "hlc", "actor", "device_id", "update_bytes"]);
    }

    #[test]
    fn before_nobody_is_recorded_as_the_author() {
        let (_dir, notes) = install();
        let note = notes.create(CreatePage { content: Some("mine".into()), ..Default::default() }, PERSON).unwrap();
        let actors: Vec<String> = notes
            .with_db(|db| {
                let mut statement = db.prepare("SELECT actor FROM page_updates WHERE page_id=?1")?;
                let rows = statement.query_map(params![note.id], |row| row.get(0))?.collect::<Result<_, _>>()?;
                Ok(rows)
            })
            .unwrap();
        // Every person is the same literal, and no column says which account.
        assert_eq!(actors, ["person"]);
        assert!(!columns(&notes, "page_updates").iter().any(|name| name.contains("person")));
    }

    #[test]
    fn before_a_space_has_no_owner_and_cannot_be_dropped() {
        let (_dir, notes) = install();
        let space = columns(&notes, "spaces");
        assert!(!space.iter().any(|name| name.contains("owner")), "{space:?}");
        // A team space with a page in it can only be removed by hand, and the
        // foreign key refuses while its pages exist.
        let stuck = notes.with_db(|db| {
            db.execute("INSERT INTO spaces(id, name, kind, created_at) VALUES('team-1', 'Team', 'team', 'now')", [])?;
            let note = notes_page(db, "team-1")?;
            let dropped = db.execute("DELETE FROM spaces WHERE id='team-1'", []);
            Ok((note, dropped.is_err()))
        });
        assert!(matches!(stuck, Ok((_, true))), "{stuck:?}");
    }

    /// A page row in `space`, written straight to the index.
    fn notes_page(db: &rusqlite::Connection, space: &str) -> Result<String, crate::BridgeError> {
        db.execute(
            "INSERT INTO pages(id, space_id, state, body_hash, created_by, last_actor, created_at, updated_at) VALUES('team-page', ?1, 'open', '', 'person', 'person', 'now', 'now')",
            params![space],
        )?;
        Ok("team-page".to_owned())
    }
}
