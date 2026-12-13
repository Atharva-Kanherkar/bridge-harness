//! What a second install, or a second person, needs from Bridge Notes: a way
//! to hand a page's changes out and a way to take another install's in.
//!
//! Nothing here talks to a network. [`NotesService::export_updates`] returns
//! the shared rows of one space after a cursor, and
//! [`NotesService::apply_remote`] takes rows written elsewhere through the
//! same write path as a local edit: log, index, links, values, Markdown file,
//! `notes/page_changed`. Whatever carries the rows between two installs (a
//! sync service, a file, a test) decides nothing about how they merge: a page
//! is a CRDT, so changes apply in any order and a change delivered twice is
//! stored once.
//!
//! What never leaves: rows with `scope = 'local'` (the project and chats a
//! page is linked to on this install) and each space's system database, whose
//! saved tabs stay per install for now.
//!
//! A space is the unit that syncs. It can name the cloud owner it belongs to
//! (a person, a team or an organization), and a space that is not this
//! install's own can be dropped whole when a membership ends.

use std::collections::BTreeMap;

use bridge_protocol::messages::NotePageChanged;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};

use super::doc::{self, NewUpdate, Scope};
use super::ids::new_id;
use super::service::{invalid, now, stamp_time, upsert_index, NotesService, SYSTEM};
use super::database;
use crate::BridgeError;

/// The most rows one [`NotesService::export_updates`] call returns.
pub const MAX_EXPORT: usize = 500;
/// The kinds of cloud owner a space can belong to.
pub const OWNER_KINDS: [&str; 3] = ["person", "team", "org"];

/// One change to one page, as it travels between installs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncUpdate {
    /// The change's identity everywhere: [`doc::update_id`] of `bytes`.
    pub update_id: String,
    pub page_id: String,
    /// The clock stamp of the device that made the change.
    pub hlc: String,
    pub actor: String,
    pub device_id: String,
    /// The Bridge account signed in where the change was made, if any.
    pub person_id: Option<String>,
    /// The Yjs update.
    pub bytes: Vec<u8>,
}

/// A page of [`NotesService::export_updates`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExportBatch {
    pub updates: Vec<SyncUpdate>,
    /// Pass as `after` to continue.
    pub next_after: i64,
    pub has_more: bool,
}

/// A page whose changes were refused, and why. Nothing was written for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefusedPage {
    pub page_id: String,
    pub reason: String,
}

/// What [`NotesService::apply_remote`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RemoteApplied {
    /// Changes logged now.
    pub applied: usize,
    /// Changes this install already had.
    pub known: usize,
    /// Pages that changed, in the order they were first named.
    pub pages: Vec<String>,
    pub refused: Vec<RefusedPage>,
}

/// One space and the owner it is bound to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceInfo {
    pub id: String,
    pub name: String,
    /// `personal`, `team` or `org`.
    pub kind: String,
    pub owner_id: Option<String>,
    pub owner_kind: Option<String>,
}

/// How far a space has synced with one peer.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SyncCursor {
    /// The newest `n` of this device's log the peer has.
    pub pushed: i64,
    /// The peer's own position this install has taken changes up to.
    pub pulled: i64,
}

fn space_exists(db: &Connection, space: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM spaces WHERE id=?1)", params![space], |row| row.get(0))?)
}

fn check_owner_kind(kind: &str) -> Result<(), BridgeError> {
    if OWNER_KINDS.contains(&kind) {
        Ok(())
    } else {
        Err(invalid(format!("an owner is one of {}", OWNER_KINDS.join(", "))))
    }
}

impl NotesService {
    /// Shared changes of `space` after position `after`, oldest first.
    ///
    /// `after` and `next_after` are positions in this device's log, so a
    /// caller resumes where it stopped. `authored_here` keeps only changes
    /// this device made, which is what an upload wants: the rest came from
    /// the peer in the first place.
    pub fn export_updates(&self, space: &str, after: i64, limit: usize, authored_here: bool) -> Result<ExportBatch, BridgeError> {
        let limit = limit.clamp(1, MAX_EXPORT);
        self.with_db(|db| {
            let mut statement = db.prepare(
                "SELECT n, update_id, page_id, hlc, actor, device_id, person_id, update_bytes
                 FROM page_updates
                 WHERE space_id=?1 AND scope='shared' AND n>?2
                   AND page_id NOT IN (SELECT system_database_id FROM spaces WHERE system_database_id IS NOT NULL)
                   AND (?3=0 OR device_id=?4)
                 ORDER BY n LIMIT ?5",
            )?;
            let mut rows: Vec<(i64, SyncUpdate)> = statement
                .query_map(params![space, after, authored_here, self.device, limit as i64 + 1], |row| {
                    Ok((
                        row.get(0)?,
                        SyncUpdate {
                            update_id: row.get(1)?,
                            page_id: row.get(2)?,
                            hlc: row.get(3)?,
                            actor: row.get(4)?,
                            device_id: row.get(5)?,
                            person_id: row.get(6)?,
                            bytes: row.get(7)?,
                        },
                    ))
                })?
                .collect::<Result<_, _>>()?;
            let has_more = rows.len() > limit;
            rows.truncate(limit);
            let next_after = rows.last().map(|(n, _)| *n).unwrap_or(after);
            Ok(ExportBatch { updates: rows.into_iter().map(|(_, update)| update).collect(), next_after, has_more })
        })
    }

    /// Take changes made on another install into `space`.
    ///
    /// Each page's changes land in one transaction through the write path's
    /// own steps, keeping the sender's stamp, actor, device and account. A
    /// change this install already has is skipped, so a batch can be
    /// delivered again, and batches can arrive in any order.
    ///
    /// A page whose changes do not fit is refused whole and reported, and the
    /// other pages still apply: a change whose id does not match its bytes,
    /// bytes that are not a Yjs update, a page that belongs to another space,
    /// or a page that would become a system database.
    pub fn apply_remote(&self, space: &str, updates: &[SyncUpdate]) -> Result<RemoteApplied, BridgeError> {
        if !self.with_db(|db| space_exists(db, space))? {
            return Err(invalid(format!("no space with id {space}")));
        }
        let mut order: Vec<&str> = Vec::new();
        let mut by_page: BTreeMap<&str, Vec<&SyncUpdate>> = BTreeMap::new();
        for update in updates {
            let page = by_page.entry(update.page_id.as_str()).or_default();
            if page.is_empty() {
                order.push(update.page_id.as_str());
            }
            page.push(update);
        }
        let mut result = RemoteApplied::default();
        let mut databases = Vec::new();
        let mut stale_rows: Vec<String> = Vec::new();
        let mut announce = Vec::new();
        for page_id in order {
            match self.apply_remote_page(space, page_id, &by_page[page_id]) {
                Ok(page) => {
                    result.known += page.known;
                    if page.applied == 0 {
                        continue;
                    }
                    result.applied += page.applied;
                    result.pages.push(page_id.to_owned());
                    if page.database {
                        databases.push(page_id.to_owned());
                    }
                    announce.push((page_id.to_owned(), page.actor, page.seq));
                }
                Err(error) => result.refused.push(RefusedPage { page_id: page_id.to_owned(), reason: error.to_string() }),
            }
        }
        // A row can arrive before its database. Once the database is here,
        // every row it owns is indexed against its schema.
        if !databases.is_empty() {
            self.with_db(|db| {
                let transaction = db.unchecked_transaction()?;
                for id in &databases {
                    database::reindex_database(&transaction, id)?;
                    // A renamed or removed property changes what every row's
                    // file says without changing the row, so no sequence
                    // marks those files as behind. Mark them here.
                    let mut statement = transaction.prepare("SELECT id FROM pages WHERE parent_id=?1 AND deleted_at IS NULL")?;
                    let rows: Vec<String> = statement.query_map(params![id], |row| row.get(0))?.collect::<Result<_, _>>()?;
                    transaction.execute("UPDATE pages SET projected_seq=NULL WHERE parent_id=?1 AND deleted_at IS NULL", params![id])?;
                    stale_rows.extend(rows);
                }
                Ok(transaction.commit()?)
            })?;
        }
        for row in &stale_rows {
            if let Err(error) = self.project(row) {
                eprintln!("[notes] could not mirror {row} after a remote schema change: {error}");
            }
        }
        let listener = self.listener.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        for (page_id, actor, seq) in announce {
            if let Err(error) = self.project(&page_id) {
                eprintln!("[notes] could not mirror {page_id} after a remote change: {error}");
            }
            if let Some(listener) = &listener {
                listener(&NotePageChanged { page_id, actor, seq });
            }
        }
        Ok(result)
    }

    fn apply_remote_page(&self, space: &str, page_id: &str, updates: &[&SyncUpdate]) -> Result<AppliedPage, BridgeError> {
        let db = self.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let transaction = db.unchecked_transaction()?;
        if let Some(home) = doc::page_space(&transaction, page_id)? {
            if home != space {
                return Err(invalid("the page belongs to another space"));
            }
        }
        let (live, current_seq) = doc::load_page(&transaction, page_id, None)?;
        let mut page = AppliedPage { seq: current_seq, ..Default::default() };
        for update in updates {
            if doc::update_id(&update.bytes) != update.update_id {
                return Err(invalid("a change's id does not match its bytes"));
            }
            let logged: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM page_updates WHERE page_id=?1 AND update_id=?2)",
                params![page_id, update.update_id],
                |row| row.get(0),
            )?;
            if logged {
                page.known += 1;
                continue;
            }
            live.apply(&update.bytes)?;
            page.seq = doc::append_update(
                &transaction,
                &NewUpdate {
                    page_id,
                    bytes: &update.bytes,
                    scope: Scope::Shared,
                    space,
                    actor: &update.actor,
                    hlc: &update.hlc,
                    device: &update.device_id,
                    person: update.person_id.as_deref(),
                },
            )?;
            doc::maybe_snapshot(&transaction, page_id, page.seq, &live)?;
            page.applied += 1;
        }
        if page.applied == 0 {
            return Ok(page);
        }
        let props = live.props();
        if props.created_by.as_deref() == Some(SYSTEM) && props.kind.as_deref() == Some("database") {
            return Err(invalid("a system database is not shared"));
        }
        // The page was last changed by whoever made its newest change, when
        // they made it: not by the last batch to arrive, nor when it arrived.
        // Bridge's own bookkeeping rows are nobody's edit.
        let (actor, hlc): (String, String) = transaction.query_row(
            "SELECT actor, hlc FROM page_updates WHERE page_id=?1 ORDER BY actor=?2, hlc DESC, seq DESC LIMIT 1",
            params![page_id, SYSTEM],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        // Never earlier than this install already shows.
        let known_at: Option<String> = transaction.query_row("SELECT updated_at FROM pages WHERE id=?1", params![page_id], |row| row.get(0)).optional()?;
        let updated_at = known_at.into_iter().chain([stamp_time(&hlc)]).max().unwrap_or_else(now);
        upsert_index(&transaction, page_id, &live, page.seq, &actor, &updated_at, space, true)?;
        transaction.commit()?;
        page.actor = actor;
        page.database = props.kind.as_deref() == Some("database") && props.deleted_at.is_none();
        let wall = Utc::now().timestamp_millis();
        let mut clock = self.clock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        for update in updates {
            clock.observe(&update.hlc, wall);
        }
        Ok(page)
    }

    /// Where `space` stands with `peer` (a sync service, another device).
    pub fn sync_cursor(&self, space: &str, peer: &str) -> Result<SyncCursor, BridgeError> {
        self.with_db(|db| {
            Ok(db
                .query_row("SELECT pushed, pulled FROM space_sync WHERE space_id=?1 AND peer=?2", params![space, peer], |row| {
                    Ok(SyncCursor { pushed: row.get(0)?, pulled: row.get(1)? })
                })
                .optional()?
                .unwrap_or_default())
        })
    }

    pub fn set_sync_cursor(&self, space: &str, peer: &str, cursor: SyncCursor) -> Result<(), BridgeError> {
        self.with_db(|db| {
            if !space_exists(db, space)? {
                return Err(invalid(format!("no space with id {space}")));
            }
            db.execute(
                "INSERT INTO space_sync(space_id, peer, pushed, pulled) VALUES(?1,?2,?3,?4)
                 ON CONFLICT(space_id, peer) DO UPDATE SET pushed=excluded.pushed, pulled=excluded.pulled",
                params![space, peer, cursor.pushed, cursor.pulled],
            )?;
            Ok(())
        })
    }

    /// Every space on this install, the personal one first.
    pub fn spaces(&self) -> Result<Vec<SpaceInfo>, BridgeError> {
        self.with_db(|db| {
            let mut statement = db.prepare("SELECT id, name, kind, owner_id, owner_kind FROM spaces ORDER BY kind='personal' DESC, created_at, id")?;
            let spaces = statement
                .query_map([], |row| Ok(SpaceInfo { id: row.get(0)?, name: row.get(1)?, kind: row.get(2)?, owner_id: row.get(3)?, owner_kind: row.get(4)? }))?
                .collect::<Result<_, _>>()?;
            Ok(spaces)
        })
    }

    /// The space bound to a cloud owner, if this install has one.
    pub fn space_of_owner(&self, owner_id: &str) -> Result<Option<String>, BridgeError> {
        self.with_db(|db| Ok(db.query_row("SELECT id FROM spaces WHERE owner_id=?1", params![owner_id], |row| row.get(0)).optional()?))
    }

    /// Say which cloud owner a space belongs to. One owner has one space, and
    /// a space keeps the owner it was given.
    pub fn bind_space_owner(&self, space: &str, owner_id: &str, owner_kind: &str) -> Result<(), BridgeError> {
        check_owner_kind(owner_kind)?;
        let owner_id = owner_id.trim();
        if owner_id.is_empty() {
            return Err(invalid("an owner needs an id"));
        }
        self.with_db(|db| {
            let bound: Option<Option<String>> = db.query_row("SELECT owner_id FROM spaces WHERE id=?1", params![space], |row| row.get(0)).optional()?;
            match bound {
                None => return Err(invalid(format!("no space with id {space}"))),
                Some(Some(current)) if current == owner_id => return Ok(()),
                Some(Some(_)) => return Err(invalid("the space already belongs to another owner")),
                Some(None) => {}
            }
            let taken: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM spaces WHERE owner_id=?1)", params![owner_id], |row| row.get(0))?;
            if taken {
                return Err(invalid("that owner already has a space on this install"));
            }
            db.execute("UPDATE spaces SET owner_id=?2, owner_kind=?3 WHERE id=?1", params![space, owner_id, owner_kind])?;
            Ok(())
        })
    }

    /// Make a space for a team's or an organization's pages. Returns its id.
    pub fn create_space(&self, name: &str, owner_id: &str, owner_kind: &str) -> Result<String, BridgeError> {
        check_owner_kind(owner_kind)?;
        let (name, owner_id) = (name.trim(), owner_id.trim());
        if name.is_empty() || owner_id.is_empty() {
            return Err(invalid("a space needs a name and an owner"));
        }
        self.with_db(|db| {
            let taken: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM spaces WHERE owner_id=?1)", params![owner_id], |row| row.get(0))?;
            if taken {
                return Err(invalid("that owner already has a space on this install"));
            }
            let id = new_id();
            let kind = if owner_kind == "org" { "org" } else { "team" };
            db.execute(
                "INSERT INTO spaces(id, name, kind, created_at, owner_id, owner_kind) VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, name, kind, now(), owner_id, owner_kind],
            )?;
            Ok(id)
        })
    }

    /// The one space that holds editable mirrors of pages shared with this
    /// person (artifacts A5b), made the first time one is opened. It has no
    /// owner, so no sync pass ever lists it as a target, and the personal
    /// list and search never read it.
    pub fn shared_space(&self) -> Result<String, BridgeError> {
        self.with_db(|db| {
            if let Some(id) = db.query_row("SELECT id FROM spaces WHERE kind='shared' ORDER BY created_at, id LIMIT 1", [], |row| row.get(0)).optional()? {
                return Ok(id);
            }
            let id = new_id();
            db.execute("INSERT INTO spaces(id, name, kind, created_at) VALUES(?1, 'Shared', 'shared', ?2)", params![id, now()])?;
            Ok(id)
        })
    }

    /// Remove one mirrored page from the `shared` space: its history,
    /// indexes, sync row, Markdown file, and the images no other mirror
    /// names. For access that ended, or a person removing it. A page in any
    /// other space is refused. Answers whether a page went.
    pub fn remove_mirror(&self, page_id: &str) -> Result<bool, BridgeError> {
        let _projection = self.projection_guard();
        let files: Option<Vec<String>> = self.with_db(|db| {
            let space: Option<String> = db
                .query_row(
                    "SELECT s.id FROM spaces s WHERE s.kind='shared' AND (
                       s.id IN (SELECT space_id FROM pages WHERE id=?1) OR s.id IN (SELECT space_id FROM page_updates WHERE page_id=?1))",
                    params![page_id],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(space) = space else {
                let elsewhere: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM pages WHERE id=?1) OR EXISTS(SELECT 1 FROM page_updates WHERE page_id=?1)",
                    params![page_id],
                    |row| row.get(0),
                )?;
                if elsewhere {
                    return Err(invalid("only a shared page's copy on this Mac can be removed this way"));
                }
                db.execute("DELETE FROM page_sync WHERE page_id=?1", params![page_id])?;
                return Ok(None);
            };
            let transaction = db.unchecked_transaction()?;
            let files: Vec<String> = {
                let mut statement = transaction.prepare("SELECT path FROM pages WHERE id=?1 AND path IS NOT NULL")?;
                let rows = statement.query_map(params![page_id], |row| row.get(0))?.collect::<Result<_, _>>()?;
                rows
            };
            transaction.execute("DELETE FROM pages_fts WHERE rowid IN (SELECT fts_rowid FROM pages_fts_map WHERE page_id=?1)", params![page_id])?;
            for (table, column) in [
                ("pages_fts_map", "page_id"),
                ("page_snapshots", "page_id"),
                ("structured_views", "page_id"),
                ("page_updates", "page_id"),
                ("page_sync", "page_id"),
                ("page_values", "page_id"),
                ("page_notices", "page_id"),
                ("model_jobs", "page_id"),
                ("page_links", "from_page_id"),
                ("database_props", "database_id"),
                ("pages", "id"),
            ] {
                transaction.execute(&format!("DELETE FROM {table} WHERE {column}=?1"), params![page_id])?;
            }
            // Images live per space; keep the ones another mirror still shows.
            transaction.execute(
                "DELETE FROM assets WHERE space_id=?1 AND NOT EXISTS (
                   SELECT 1 FROM pages p WHERE p.space_id=?1 AND instr(coalesce(p.body, ''), 'assets/' || assets.hash) > 0)",
                params![space],
            )?;
            transaction.commit()?;
            Ok(Some(files))
        })?;
        let Some(files) = files else { return Ok(false) };
        for file in files {
            match std::fs::remove_file(&file) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => eprintln!("[notes] could not remove {file} with its shared copy: {error}"),
            }
        }
        Ok(true)
    }

    /// Remove a space and everything in it from this install: pages, their
    /// history, indexes, images, queued passes and Markdown files. For a
    /// membership that ended. The personal space is never dropped. Returns
    /// how many pages went.
    pub fn drop_space(&self, space: &str) -> Result<usize, BridgeError> {
        // Hold the projection lock so no mirror writes a file back mid-drop.
        let _projection = self.projection_guard();
        let (files, pages): (Vec<String>, usize) = self.with_db(|db| {
            let space_row: Option<(String, Option<String>)> = db
                .query_row("SELECT kind, owner_id FROM spaces WHERE id=?1", params![space], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()?;
            let owner_id = match space_row.as_ref().map(|(kind, _)| kind.as_str()) {
                None => return Err(invalid(format!("no space with id {space}"))),
                Some("personal") => return Err(invalid("the personal space cannot be dropped")),
                Some(_) => space_row.and_then(|(_, owner_id)| owner_id),
            };
            let transaction = db.unchecked_transaction()?;
            let files: Vec<String> = {
                let mut statement = transaction.prepare("SELECT path FROM pages WHERE space_id=?1 AND path IS NOT NULL")?;
                let rows = statement.query_map(params![space], |row| row.get(0))?.collect::<Result<_, _>>()?;
                rows
            };
            // A page is in the space if its log or its index row says so.
            transaction.execute_batch("CREATE TEMP TABLE IF NOT EXISTS dropped_pages(id TEXT PRIMARY KEY); DELETE FROM dropped_pages;")?;
            transaction.execute(
                "INSERT OR IGNORE INTO dropped_pages SELECT id FROM pages WHERE space_id=?1 UNION SELECT page_id FROM page_updates WHERE space_id=?1",
                params![space],
            )?;
            let pages: i64 = transaction.query_row("SELECT COUNT(*) FROM dropped_pages", [], |row| row.get(0))?;
            transaction.execute("DELETE FROM pages_fts WHERE rowid IN (SELECT fts_rowid FROM pages_fts_map WHERE page_id IN (SELECT id FROM dropped_pages))", [])?;
            for (table, column) in [
                ("pages_fts_map", "page_id"),
                ("page_snapshots", "page_id"),
                ("structured_views", "page_id"),
                ("page_updates", "page_id"),
                ("page_sync", "page_id"),
            ] {
                transaction.execute(&format!("DELETE FROM {table} WHERE {column} IN (SELECT id FROM dropped_pages)"), [])?;
            }
            if let Some(owner_id) = owner_id.as_deref() {
                for table in ["page_sync", "owner_sync", "owner_asset_uploads"] {
                    transaction.execute(&format!("DELETE FROM {table} WHERE owner_id=?1"), params![owner_id])?;
                }
            }
            for table in ["page_links", "page_values", "database_props", "page_notices", "model_jobs", "assets", "space_sync", "pages"] {
                transaction.execute(&format!("DELETE FROM {table} WHERE space_id=?1"), params![space])?;
            }
            transaction.execute("DELETE FROM spaces WHERE id=?1", params![space])?;
            transaction.execute("DELETE FROM dropped_pages", [])?;
            transaction.commit()?;
            Ok((files, pages as usize))
        })?;
        for file in files {
            match std::fs::remove_file(&file) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => eprintln!("[notes] could not remove {file} with its space: {error}"),
            }
        }
        // Links resolve inside one space, so no other space's pages pointed
        // here and nothing else needs rewriting.
        Ok(pages)
    }
}

#[derive(Default)]
struct AppliedPage {
    applied: usize,
    known: usize,
    seq: i64,
    actor: String,
    database: bool,
}

#[cfg(test)]
mod tests;
