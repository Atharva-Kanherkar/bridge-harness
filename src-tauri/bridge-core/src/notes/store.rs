//! `notes.db`: the notes store, its schema, and its one-row-per-device facts.
//!
//! A separate SQLite file with its own connection and schema version, not a
//! migration of `bridge.db`. Notes traffic never waits on the core database
//! lock, the folder exports cleanly, and a later cloud split moves one file.
//!
//! The tables are an index and an append-only log. `page_updates` is the
//! truth: replaying it reproduces every page. `pages` is rebuilt from it (see
//! `service::rebuild_index`), so a damaged index costs a replay, not data.

use std::path::Path;

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};

use super::ids::new_id;
use crate::BridgeError;

pub const SCHEMA_VERSION: i64 = 8;
pub const FILE_NAME: &str = "notes.db";

const SCHEMA_V1: &str = "
CREATE TABLE spaces(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('personal','team')),
    created_at TEXT NOT NULL
);
CREATE TABLE pages(
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    parent_id TEXT,
    source_id TEXT,
    title TEXT,
    kind TEXT NOT NULL DEFAULT 'note' CHECK(kind IN ('note','idea','task','question')),
    tags TEXT NOT NULL DEFAULT '[]',
    workspace_id TEXT,
    state TEXT NOT NULL CHECK(state IN ('inbox','open','doing','done','archived')),
    session_ids TEXT NOT NULL DEFAULT '[]',
    source_excerpt TEXT,
    path TEXT,
    content_hash TEXT,
    projected_seq INTEGER,
    body TEXT NOT NULL DEFAULT '',
    body_hash TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    last_actor TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
);
CREATE INDEX idx_pages_space_state ON pages(space_id, state, updated_at);
CREATE INDEX idx_pages_parent ON pages(parent_id);
CREATE TABLE page_updates(
    page_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    hlc TEXT NOT NULL,
    actor TEXT NOT NULL,
    device_id TEXT NOT NULL,
    update_bytes BLOB NOT NULL,
    PRIMARY KEY(page_id, seq)
);
CREATE TABLE page_snapshots(
    page_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    state BLOB NOT NULL,
    PRIMARY KEY(page_id, seq)
);
CREATE TABLE structured_views(
    page_id TEXT PRIMARY KEY,
    body_hash TEXT NOT NULL,
    view TEXT NOT NULL,
    harness TEXT,
    model TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE model_jobs(
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    page_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('structure','tasks')),
    status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at TEXT NOT NULL,
    lease_owner TEXT,
    requested_harness TEXT,
    requested_model TEXT,
    harness TEXT,
    model TEXT,
    outcome TEXT,
    detail TEXT,
    tokens INTEGER NOT NULL DEFAULT 0,
    spend_microusd INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX idx_model_jobs_due ON model_jobs(status, available_at);
CREATE TABLE notes_settings(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

/// v2: page assets (images), stored once per space by content hash.
const SCHEMA_V2: &str = "
CREATE TABLE assets(
    space_id TEXT NOT NULL REFERENCES spaces(id),
    hash TEXT NOT NULL,
    mime TEXT NOT NULL,
    ext TEXT NOT NULL,
    size INTEGER NOT NULL,
    bytes BLOB NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(space_id, hash)
);
";

/// v3: rebuildable full-text search and the page link graph.
const SCHEMA_V3: &str = "
CREATE VIRTUAL TABLE pages_fts USING fts5(
    page_id UNINDEXED, space_id UNINDEXED, title, body, tags,
    tokenize = 'porter unicode61'
);
CREATE TABLE pages_fts_map(
    fts_rowid INTEGER PRIMARY KEY,
    page_id TEXT NOT NULL UNIQUE
);
ALTER TABLE pages ADD COLUMN link_key TEXT;
CREATE INDEX idx_pages_link_key ON pages(space_id, link_key);
CREATE TABLE page_links(
    space_id TEXT NOT NULL REFERENCES spaces(id),
    from_page_id TEXT NOT NULL,
    to_page_id TEXT,
    target_title TEXT NOT NULL,
    target_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('wiki', 'page')),
    excerpt TEXT NOT NULL,
    PRIMARY KEY(space_id, from_page_id, kind, target_title)
);
CREATE INDEX idx_page_links_to ON page_links(space_id, to_page_id);
CREATE INDEX idx_page_links_key ON page_links(space_id, target_key);
";

/// v4: database pages, their properties, the values index and the system
/// database. `pages` is rebuilt because SQLite cannot change a `CHECK` in
/// place and the new kind has to be accepted.
const SCHEMA_V4: &str = "
CREATE TABLE pages_v4(
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    parent_id TEXT,
    source_id TEXT,
    title TEXT,
    kind TEXT NOT NULL DEFAULT 'note' CHECK(kind IN ('note','idea','task','question','database')),
    tags TEXT NOT NULL DEFAULT '[]',
    workspace_id TEXT,
    state TEXT NOT NULL CHECK(state IN ('inbox','open','doing','done','archived')),
    session_ids TEXT NOT NULL DEFAULT '[]',
    source_excerpt TEXT,
    path TEXT,
    content_hash TEXT,
    projected_seq INTEGER,
    body TEXT NOT NULL DEFAULT '',
    body_hash TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    last_actor TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    link_key TEXT
);
INSERT INTO pages_v4(id, space_id, parent_id, source_id, title, kind, tags, workspace_id, state, session_ids, source_excerpt, path, content_hash, projected_seq, body, body_hash, seq, created_by, last_actor, created_at, updated_at, deleted_at, link_key)
SELECT id, space_id, parent_id, source_id, title, kind, tags, workspace_id, state, session_ids, source_excerpt, path, content_hash, projected_seq, body, body_hash, seq, created_by, last_actor, created_at, updated_at, deleted_at, link_key
FROM pages;
DROP TABLE pages;
ALTER TABLE pages_v4 RENAME TO pages;
CREATE INDEX idx_pages_space_state ON pages(space_id, state, updated_at);
CREATE INDEX idx_pages_parent ON pages(parent_id);
CREATE INDEX idx_pages_link_key ON pages(space_id, link_key);
ALTER TABLE spaces ADD COLUMN system_database_id TEXT;
CREATE TABLE database_props(
    space_id TEXT NOT NULL REFERENCES spaces(id),
    database_id TEXT NOT NULL,
    prop_id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    def TEXT NOT NULL,
    PRIMARY KEY(space_id, database_id, prop_id)
);
CREATE TABLE page_values(
    space_id TEXT NOT NULL REFERENCES spaces(id),
    database_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    prop_id TEXT NOT NULL,
    item INTEGER NOT NULL,
    text_v TEXT,
    num_v REAL,
    date_v TEXT,
    PRIMARY KEY(space_id, page_id, prop_id, item)
);
CREATE INDEX idx_page_values_num ON page_values(space_id, database_id, prop_id, num_v);
CREATE INDEX idx_page_values_text ON page_values(space_id, database_id, prop_id, text_v);
CREATE INDEX idx_page_values_date ON page_values(space_id, database_id, prop_id, date_v);
";

/// Open (or create) `notes.db` at `path` and bring it to [`SCHEMA_VERSION`].
pub fn open(path: &Path) -> Result<Connection, BridgeError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut connection = Connection::open(path)?;
    // A power cut may cost a test its notes, so tests wait for no disk.
    #[cfg(test)]
    connection.execute_batch("PRAGMA synchronous=OFF;")?;
    connection.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA busy_timeout=2000;
         PRAGMA foreign_keys=ON;
         CREATE TABLE IF NOT EXISTS notes_schema_version(
            version INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL
         );",
    )?;
    migrate(&mut connection)?;
    ensure_personal_space(&connection)?;
    ensure_device_id(&connection)?;
    Ok(connection)
}

/// v5: notices about a row's file the importer could not read (a value that
/// does not parse for its property), shown on the row page. Not part of the
/// change log: `rebuild_index` clears them and the next import records them
/// again.
const SCHEMA_V5: &str = "
CREATE TABLE page_notices(
    space_id TEXT NOT NULL REFERENCES spaces(id),
    page_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    property TEXT NOT NULL,
    raw TEXT NOT NULL,
    expected TEXT NOT NULL,
    seq INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(space_id, page_id, kind, property)
);
";

/// v6: what a second install needs from the log. `page_updates` is rebuilt
/// with `n` (this device's order across pages, the export cursor), `scope`
/// (`local` rows never leave the device), `space_id`, `update_id` (the
/// change's identity on every install) and `person_id` (the Bridge account
/// that made it). A space can name its cloud owner, and keeps a cursor per
/// peer.
const SCHEMA_V6: &str = "
CREATE TABLE page_updates_v6(
    n INTEGER PRIMARY KEY AUTOINCREMENT,
    page_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    hlc TEXT NOT NULL,
    actor TEXT NOT NULL,
    device_id TEXT NOT NULL,
    update_bytes BLOB NOT NULL,
    scope TEXT NOT NULL DEFAULT 'shared' CHECK(scope IN ('shared','local')),
    space_id TEXT NOT NULL,
    update_id TEXT NOT NULL,
    person_id TEXT,
    UNIQUE(page_id, seq)
);
ALTER TABLE page_snapshots ADD COLUMN local_state BLOB;
ALTER TABLE spaces ADD COLUMN owner_id TEXT;
ALTER TABLE spaces ADD COLUMN owner_kind TEXT CHECK(owner_kind IN ('person','team','org'));
CREATE UNIQUE INDEX idx_spaces_owner ON spaces(owner_id) WHERE owner_id IS NOT NULL;
CREATE TABLE space_sync(
    space_id TEXT NOT NULL REFERENCES spaces(id),
    peer TEXT NOT NULL,
    pushed INTEGER NOT NULL DEFAULT 0,
    pulled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(space_id, peer)
);
";

const SCHEMA_V6_SWAP: &str = "
DROP TABLE page_updates;
ALTER TABLE page_updates_v6 RENAME TO page_updates;
CREATE INDEX idx_page_updates_export ON page_updates(space_id, scope, n);
CREATE INDEX idx_page_updates_id ON page_updates(page_id, update_id);
";

/// Copy the log into its v6 shape in the order it was written, then move
/// every page's project and chat links out of the shared document.
fn migrate_v6(transaction: &Connection) -> Result<(), BridgeError> {
    transaction.execute_batch(SCHEMA_V6)?;
    ensure_personal_space(transaction)?;
    ensure_device_id(transaction)?;
    let personal = personal_space(transaction)?;
    {
        let mut read = transaction.prepare(
            "SELECT u.page_id, u.seq, u.hlc, u.actor, u.device_id, u.update_bytes, p.space_id
             FROM page_updates u LEFT JOIN pages p ON p.id=u.page_id ORDER BY u.rowid",
        )?;
        let mut write = transaction.prepare(
            "INSERT INTO page_updates_v6(page_id, seq, hlc, actor, device_id, update_bytes, scope, space_id, update_id)
             VALUES(?1,?2,?3,?4,?5,?6,'shared',?7,?8)",
        )?;
        let mut rows = read.query([])?;
        while let Some(row) = rows.next()? {
            let bytes: Vec<u8> = row.get(5)?;
            // A page the index lost is one of this install's own.
            let space: String = row.get::<_, Option<String>>(6)?.unwrap_or_else(|| personal.clone());
            write.execute(params![
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                bytes,
                space,
                super::doc::update_id(&bytes),
            ])?;
        }
    }
    transaction.execute_batch(SCHEMA_V6_SWAP)?;
    move_local_links(transaction)
}

/// The actor of Bridge's own bookkeeping rows. The same string as
/// `service::SYSTEM`.
const SYSTEM: &str = "system";

/// Pages written by an older build keep their project and chat links in the
/// shared document. Log each page's links as a local change and take them out
/// of the shared one. Nothing a person sees changes: the index row keeps its
/// project, links, `updated_at` and `last_actor`, and a file that was up to
/// date stays up to date.
fn move_local_links(transaction: &Connection) -> Result<(), BridgeError> {
    use super::doc::{self, NewUpdate, Scope};

    let pages: Vec<(String, String, i64)> = {
        let mut statement = transaction.prepare(
            "SELECT id, space_id, seq FROM pages WHERE workspace_id IS NOT NULL OR session_ids != '[]' ORDER BY id",
        )?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?.collect::<Result<_, _>>()?;
        rows
    };
    if pages.is_empty() {
        return Ok(());
    }
    let device = device_id(transaction)?;
    let mut clock = super::ids::Hlc::resume(device.clone(), newest_stamp(transaction, &device)?.as_deref());
    for (page_id, space, indexed_seq) in pages {
        let (live, _) = doc::load_page(transaction, &page_id, None)?;
        let shared = live.move_legacy_local()?;
        let mut seq = indexed_seq;
        for (scope, bytes) in [(Scope::Local, live.take_local()), (Scope::Shared, shared)] {
            let Some(bytes) = bytes else { continue };
            let hlc = clock.now();
            seq = doc::append_update(
                transaction,
                &NewUpdate { page_id: &page_id, bytes: &bytes, scope, space: &space, actor: SYSTEM, hlc: &hlc, device: &device, person: None },
            )?;
            doc::maybe_snapshot(transaction, &page_id, seq, &live)?;
        }
        if seq == indexed_seq {
            continue;
        }
        // A file written from the page as it stood is still current: the
        // project it names did not change. A file that was already behind
        // stays behind, so the changes it lacks are still written.
        transaction.execute(
            "UPDATE pages SET seq=?2, projected_seq=CASE WHEN projected_seq=?3 THEN ?2 ELSE projected_seq END WHERE id=?1",
            params![page_id, seq, indexed_seq],
        )?;
    }
    Ok(())
}

/// v7: shared pages over Bridge Cloud (`docs/notes-storage.md`, schema v7).
/// Additive except `spaces`, rebuilt so its `kind` accepts `org` and `shared`.
const SCHEMA_V7: &str = "
CREATE TABLE page_sync(
    page_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    artifact_id TEXT,
    pushed_n INTEGER NOT NULL DEFAULT 0,
    pulled_seq INTEGER NOT NULL DEFAULT 0,
    snapshot_sha256 TEXT,
    scrubbed_v6 INTEGER NOT NULL DEFAULT 0,
    pinned_offline INTEGER NOT NULL DEFAULT 0,
    access_revoked_at TEXT,
    last_synced_at TEXT,
    last_error TEXT
);
CREATE TABLE owner_sync(
    owner_id TEXT PRIMARY KEY,
    feed_seq INTEGER NOT NULL DEFAULT 0,
    last_polled_at TEXT,
    last_error TEXT
);
ALTER TABLE assets ADD COLUMN sha256 TEXT;
CREATE TABLE owner_asset_uploads(
    owner_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    uploaded_at TEXT NOT NULL,
    PRIMARY KEY(owner_id, sha256)
);
";

/// Widen `spaces.kind`, fill `assets.sha256` from the stored bytes, and make
/// the v7 tables. SQLite cannot change a `CHECK` in place, so `spaces` is
/// copied under its own definition with the wider check, following SQLite's
/// procedure for changing a table: the caller turns foreign keys off around
/// this transaction, and `foreign_key_check` must come back empty before it
/// commits.
fn migrate_v7(transaction: &Connection) -> Result<(), BridgeError> {
    use sha2::{Digest, Sha256};

    let definition: String = transaction.query_row("SELECT sql FROM sqlite_master WHERE type='table' AND name='spaces'", [], |row| row.get(0))?;
    let narrow = "CHECK(kind IN ('personal','team'))";
    if !definition.contains(narrow) {
        return Err(BridgeError::Invalid("notes.db spaces table has an unexpected shape".into()));
    }
    let widened = definition
        .replacen(narrow, "CHECK(kind IN ('personal','team','org','shared'))", 1)
        .replacen("CREATE TABLE spaces", "CREATE TABLE spaces_v7", 1);
    transaction.execute_batch(&format!(
        "{widened};
         INSERT INTO spaces_v7 SELECT * FROM spaces;
         DROP TABLE spaces;
         ALTER TABLE spaces_v7 RENAME TO spaces;
         CREATE UNIQUE INDEX idx_spaces_owner ON spaces(owner_id) WHERE owner_id IS NOT NULL;"
    ))?;
    transaction.execute_batch(SCHEMA_V7)?;
    {
        let mut read = transaction.prepare("SELECT space_id, hash, bytes FROM assets")?;
        let mut write = transaction.prepare("UPDATE assets SET sha256=?3 WHERE space_id=?1 AND hash=?2")?;
        let mut rows = read.query([])?;
        while let Some(row) = rows.next()? {
            let bytes: Vec<u8> = row.get(2)?;
            write.execute(params![row.get::<_, String>(0)?, row.get::<_, String>(1)?, format!("{:x}", Sha256::digest(&bytes))])?;
        }
    }
    transaction.execute_batch("CREATE UNIQUE INDEX idx_assets_sha256 ON assets(space_id, sha256) WHERE sha256 IS NOT NULL;")?;
    let violations: i64 = transaction.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| row.get(0))?;
    if violations > 0 {
        return Err(BridgeError::Invalid(format!("notes.db v7 migration found {violations} broken references")));
    }
    Ok(())
}

/// v8: editable mirrors of shared pages (artifacts A5b). A mirror records
/// the organization that governs its artifact, so a later `404` still knows
/// whether access ending wipes the copy (an organization's page) or locks it
/// (a person's page).
const SCHEMA_V8: &str = "
ALTER TABLE page_sync ADD COLUMN org_id TEXT;
";

fn migrate(connection: &mut Connection) -> Result<(), BridgeError> {
    migrate_to(connection, SCHEMA_VERSION)
}

fn migrate_to(connection: &mut Connection, target: i64) -> Result<(), BridgeError> {
    let current: i64 = connection.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM notes_schema_version",
        [],
        |row| row.get(0),
    )?;
    if current > SCHEMA_VERSION {
        return Err(BridgeError::Invalid(format!(
            "notes.db is at schema {current}, newer than this build understands ({SCHEMA_VERSION})"
        )));
    }
    for version in (current + 1)..=target {
        // Rebuilding `spaces` (v7) needs foreign keys off; it cannot be
        // changed inside a transaction, so it is set around this one.
        let rebuilds_spaces = version == 7;
        if rebuilds_spaces {
            connection.execute_batch("PRAGMA foreign_keys=OFF;")?;
        }
        let migrated = migrate_one(connection, version);
        if rebuilds_spaces {
            connection.execute_batch("PRAGMA foreign_keys=ON;")?;
        }
        migrated?;
    }
    Ok(())
}

fn migrate_one(connection: &mut Connection, version: i64) -> Result<(), BridgeError> {
    {
        let transaction = connection.transaction()?;
        match version {
            1 => transaction.execute_batch(SCHEMA_V1)?,
            2 => transaction.execute_batch(SCHEMA_V2)?,
            3 => {
                transaction.execute_batch(SCHEMA_V3)?;
                super::links::backfill(&transaction)?;
            }
            4 => transaction.execute_batch(SCHEMA_V4)?,
            5 => transaction.execute_batch(SCHEMA_V5)?,
            6 => migrate_v6(&transaction)?,
            7 => migrate_v7(&transaction)?,
            8 => transaction.execute_batch(SCHEMA_V8)?,
            _ => unreachable!("every version up to SCHEMA_VERSION has an arm"),
        }
        transaction.execute(
            "INSERT INTO notes_schema_version(version, applied_at) VALUES(?1, ?2)",
            params![version, Utc::now().to_rfc3339()],
        )?;
        transaction.commit()?;
    }
    Ok(())
}

fn ensure_personal_space(connection: &Connection) -> Result<(), BridgeError> {
    connection.execute(
        "INSERT INTO spaces(id, name, kind, created_at)
         SELECT ?1, 'Personal', 'personal', ?2
         WHERE NOT EXISTS (SELECT 1 FROM spaces WHERE kind='personal')",
        params![new_id(), Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

fn ensure_device_id(connection: &Connection) -> Result<(), BridgeError> {
    connection.execute(
        "INSERT OR IGNORE INTO notes_settings(key, value) VALUES('device_id', ?1)",
        params![uuid::Uuid::new_v4().simple().to_string()[..12].to_owned()],
    )?;
    Ok(())
}

/// The one personal space every local page belongs to.
pub fn personal_space(connection: &Connection) -> Result<String, BridgeError> {
    Ok(connection.query_row("SELECT id FROM spaces WHERE kind='personal' ORDER BY created_at LIMIT 1", [], |row| row.get(0))?)
}

/// This install's device id, used in clock stamps and change rows.
pub fn device_id(connection: &Connection) -> Result<String, BridgeError> {
    Ok(get_setting(connection, "device_id")?.unwrap_or_else(|| "local".into()))
}

/// The newest clock stamp this device wrote, to resume the clock after a restart.
pub fn newest_stamp(connection: &Connection, device: &str) -> Result<Option<String>, BridgeError> {
    Ok(connection
        .query_row("SELECT MAX(hlc) FROM page_updates WHERE device_id=?1", params![device], |row| row.get(0))
        .optional()?
        .flatten())
}

pub fn get_setting(connection: &Connection, key: &str) -> Result<Option<String>, BridgeError> {
    Ok(connection
        .query_row("SELECT value FROM notes_settings WHERE key=?1", params![key], |row| row.get(0))
        .optional()?)
}

pub fn set_setting(connection: &Connection, key: &str, value: &str) -> Result<(), BridgeError> {
    connection.execute(
        "INSERT INTO notes_settings(key, value) VALUES(?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tables(connection: &Connection) -> Vec<String> {
        let mut statement = connection
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .unwrap();
        statement.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
    }

    #[test]
    fn v1_and_v2_migrate_to_v4_with_fts_and_link_backfill() {
        for version in [1, 2] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(FILE_NAME);
            let db = Connection::open(&path).unwrap();
            db.execute_batch(SCHEMA_V1).unwrap();
            if version == 2 { db.execute_batch(SCHEMA_V2).unwrap(); }
            db.execute_batch("CREATE TABLE notes_schema_version(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)").unwrap();
            db.execute("INSERT INTO notes_schema_version VALUES(?1, 'then')", [version]).unwrap();
            db.execute("INSERT INTO spaces VALUES('space', 'Personal', 'personal', 'then')", []).unwrap();
            for (id, title, body) in [("source", "Source", "[[Target]]"), ("target", "Target", "running"), ("deleted", "Deleted", "[[Target]]")] {
                db.execute("INSERT INTO pages(id,space_id,title,body,body_hash,state,created_by,last_actor,created_at,updated_at,deleted_at) VALUES(?1,'space',?2,?3,'hash','open','person','person','then','then',?4)", params![id, title, body, (id == "deleted").then_some("then")]).unwrap();
            }
            drop(db);
            let db = open(&path).unwrap();
            let schema: i64 = db.query_row("SELECT max(version) FROM notes_schema_version", [], |r| r.get(0)).unwrap();
            assert_eq!(schema, SCHEMA_VERSION);
            let hits: String = db.query_row("SELECT page_id FROM pages_fts WHERE pages_fts MATCH 'runs'", [], |r| r.get(0)).unwrap();
            assert_eq!(hits, "target");
            let backlinks = super::super::links::read_backlinks(&db, "space", "target").unwrap();
            assert_eq!(backlinks.len(), 1);
            assert_eq!(backlinks[0].page_id, "source");
            assert!(tables(&db).contains(&"assets".into()));
            assert_eq!(db.query_row("SELECT count(*) FROM pages", [], |r| r.get::<_, i64>(0)).unwrap(), 3);
        }
    }

    /// A v3 file with every kind of row, so the `pages` rebuild has something
    /// to lose.
    fn v3_fixture(path: &Path) -> Connection {
        let db = Connection::open(path).unwrap();
        db.execute_batch(SCHEMA_V1).unwrap();
        db.execute_batch(SCHEMA_V2).unwrap();
        db.execute_batch(SCHEMA_V3).unwrap();
        db.execute_batch("CREATE TABLE notes_schema_version(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)").unwrap();
        db.execute("INSERT INTO notes_schema_version VALUES(3, 'then')", []).unwrap();
        db.execute("INSERT INTO spaces VALUES('space', 'Personal', 'personal', 'then')", []).unwrap();
        for (id, kind, title, body, deleted) in [("plan", "note", "Plan", "ship [[Target]]", false), ("task", "task", "Buy domain", "- [ ] domain", false), ("gone", "idea", "Gone", "old", true)] {
            db.execute(
                "INSERT INTO pages(id,space_id,parent_id,title,kind,state,body,body_hash,seq,created_by,last_actor,created_at,updated_at,deleted_at,link_key)
                 VALUES(?1,'space',?2,?3,?4,'open',?5,'h',7,'person','person','then','then',?6,lower(?3))",
                params![id, (id == "task").then_some("plan"), title, kind, body, deleted.then_some("then")],
            ).unwrap();
            db.execute("INSERT INTO page_updates(page_id, seq, hlc, actor, device_id, update_bytes) VALUES(?1, 1, '1-0-dev', 'person', 'dev', x'00')", [id]).unwrap();
        }
        db.execute("INSERT INTO page_links(space_id, from_page_id, to_page_id, target_title, target_key, kind, excerpt) VALUES('space','plan',NULL,'Target','target','wiki','ship')", []).unwrap();
        db.execute("INSERT INTO assets(space_id, hash, mime, ext, size, bytes, created_at) VALUES('space','h1','image/png','png',3,x'010203','then')", []).unwrap();
        db.execute("INSERT INTO pages_fts(page_id, space_id, title, body, tags) VALUES('plan','space','Plan','ship [[Target]]','[]')", []).unwrap();
        db.execute("INSERT INTO pages_fts_map(fts_rowid, page_id) VALUES(last_insert_rowid(),'plan')", []).unwrap();
        db
    }

    #[test]
    fn v3_migrates_to_v4_and_keeps_every_row_and_index() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let fixture = v3_fixture(&path);
        drop(fixture);
        let db = open(&path).unwrap();
        assert_eq!(db.query_row("SELECT max(version) FROM notes_schema_version", [], |r| r.get::<_, i64>(0)).unwrap(), SCHEMA_VERSION);
        assert_eq!(db.query_row("SELECT count(*) FROM pages", [], |r| r.get::<_, i64>(0)).unwrap(), 3);
        assert_eq!(db.query_row("SELECT count(*) FROM page_updates", [], |r| r.get::<_, i64>(0)).unwrap(), 3);
        assert_eq!(db.query_row("SELECT count(*) FROM page_links", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(db.query_row("SELECT count(*) FROM assets", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(db.query_row("SELECT count(*) FROM pages_fts_map", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        let (title, link_key, seq, deleted): (String, String, i64, Option<String>) = db
            .query_row("SELECT title, link_key, seq, deleted_at FROM pages WHERE id='task'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap();
        assert_eq!((title.as_str(), link_key.as_str(), seq, deleted), ("Buy domain", "buy domain", 7, None));
        assert_eq!(db.query_row("SELECT parent_id FROM pages WHERE id='task'", [], |r| r.get::<_, Option<String>>(0)).unwrap().as_deref(), Some("plan"));
        let names = tables(&db);
        for table in ["database_props", "page_values"] {
            assert!(names.contains(&table.to_string()), "missing {table}");
        }
        for index in ["idx_pages_space_state", "idx_pages_parent", "idx_pages_link_key", "idx_page_values_num", "idx_page_values_text", "idx_page_values_date"] {
            let found: i64 = db.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?1", [index], |r| r.get(0)).unwrap();
            assert_eq!(found, 1, "missing index {index}");
        }
        // The rebuilt table accepts the new kind and still refuses the others.
        db.execute("INSERT INTO pages(id,space_id,kind,state,body_hash,created_by,last_actor,created_at,updated_at) VALUES('db','space','database','open','h','person','person','then','then')", []).unwrap();
        assert!(db.execute("INSERT INTO pages(id,space_id,kind,state,body_hash,created_by,last_actor,created_at,updated_at) VALUES('bad','space','essay','open','h','person','person','then','then')", []).is_err());
        assert_eq!(db.query_row("SELECT count(*) FROM spaces WHERE system_database_id IS NULL", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }

    #[test]
    fn migrates_a_v4_store_to_page_notices() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        drop(v3_fixture(&path));
        let db = open(&path).unwrap();
        assert_eq!(db.query_row("SELECT max(version) FROM notes_schema_version", [], |r| r.get::<_, i64>(0)).unwrap(), SCHEMA_VERSION);
        assert!(tables(&db).contains(&"page_notices".to_string()));
        assert_eq!(db.query_row("SELECT count(*) FROM pages", [], |r| r.get::<_, i64>(0)).unwrap(), 3, "every page kept");
        db.execute("INSERT INTO page_notices(space_id, page_id, kind, property, raw, expected, seq, created_at) VALUES('space','plan','unreadableValue','p','three','number',1,'now')", []).unwrap();
        // One notice per page, kind and property.
        assert!(db.execute("INSERT INTO page_notices(space_id, page_id, kind, property, raw, expected, seq, created_at) VALUES('space','plan','unreadableValue','p','four','number',2,'now')", []).is_err());
    }

    /// A store as the last build before v6 left it: one page with a project,
    /// two chat links and a mirrored file, all in the shared document.
    fn v5_fixture(path: &Path) -> (String, String) {
        use yrs::{Map, Text, Transact};
        let mut db = Connection::open(path).unwrap();
        db.execute_batch("CREATE TABLE notes_schema_version(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)").unwrap();
        migrate_to(&mut db, 5).unwrap();
        ensure_personal_space(&db).unwrap();
        ensure_device_id(&db).unwrap();
        let space = personal_space(&db).unwrap();
        let shared = yrs::Doc::new();
        let (text, props) = (shared.get_or_insert_text("body"), shared.get_or_insert_map("props"));
        let mut updates = Vec::new();
        for step in 0..2 {
            let mut txn = shared.transact_mut();
            if step == 0 {
                text.insert(&mut txn, 0, "ship it");
                for (name, value) in [("spaceId", space.as_str()), ("title", "Launch"), ("kind", "note"), ("state", "open"), ("createdBy", "person"), ("createdAt", "2026-10-01T10:00:00.000Z"), ("workspaceId", "ws-1")] {
                    props.insert(&mut txn, name, value);
                }
            } else {
                props.insert(&mut txn, "sessionIds", r#"["chat-1","chat-2"]"#);
            }
            updates.push(txn.encode_update_v1());
        }
        for (index, bytes) in updates.iter().enumerate() {
            db.execute(
                "INSERT INTO page_updates(page_id, seq, hlc, actor, device_id, update_bytes) VALUES('launch', ?1, ?2, 'person', 'olddev', ?3)",
                params![index as i64 + 1, format!("000000000{}000-000000-olddev", index + 1), bytes],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO pages(id, space_id, title, kind, workspace_id, state, session_ids, path, content_hash, projected_seq, body, body_hash, seq, created_by, last_actor, created_at, updated_at, link_key)
             VALUES('launch', ?1, 'Launch', 'note', 'ws-1', 'open', '[\"chat-1\",\"chat-2\"]', '/notes/launch.md', 'filehash', 2, 'ship it', 'h', 2, 'person', 'person', '2026-10-01T10:00:00.000Z', '2026-10-02T09:00:00.000Z', 'launch')",
            params![space],
        )
        .unwrap();
        // The same page again, with a file two changes behind: something
        // failed before Bridge could write it.
        for (index, bytes) in updates.iter().enumerate() {
            db.execute(
                "INSERT INTO page_updates(page_id, seq, hlc, actor, device_id, update_bytes) VALUES('lagging', ?1, ?2, 'person', 'olddev', ?3)",
                params![index as i64 + 1, format!("000000000{}500-000000-olddev", index + 1), bytes],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO pages(id, space_id, title, kind, workspace_id, state, session_ids, path, content_hash, projected_seq, body, body_hash, seq, created_by, last_actor, created_at, updated_at)
             VALUES('lagging', ?1, 'Launch', 'note', 'ws-1', 'open', '[\"chat-1\",\"chat-2\"]', '/notes/lagging.md', 'oldhash', 1, 'ship it', 'h', 2, 'person', 'person', 'then', 'then')",
            params![space],
        )
        .unwrap();
        // A page with neither link is left exactly as it was.
        db.execute("INSERT INTO page_updates(page_id, seq, hlc, actor, device_id, update_bytes) VALUES('plain', 1, '0000000003000-000000-olddev', 'person', 'olddev', x'0000')", []).unwrap();
        db.execute(
            "INSERT INTO pages(id, space_id, kind, state, body_hash, seq, created_by, last_actor, created_at, updated_at) VALUES('plain', ?1, 'note', 'open', 'h', 1, 'person', 'person', 'then', 'then')",
            params![space],
        )
        .unwrap();
        (space, device_id(&db).unwrap())
    }

    #[test]
    fn v5_migrates_to_v6_and_moves_local_links() {
        use crate::notes::doc;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let (space, device) = v5_fixture(&path);
        let db = open(&path).unwrap();
        assert_eq!(db.query_row("SELECT max(version) FROM notes_schema_version", [], |r| r.get::<_, i64>(0)).unwrap(), SCHEMA_VERSION);
        // The page reads the same project and chats, now from its local rows.
        let (page, seq) = doc::load_page(&db, "launch", None).unwrap();
        let props = page.props();
        assert_eq!((props.workspace_id.as_deref(), props.session_ids.as_slice(), page.body().as_str()), (Some("ws-1"), ["chat-1".to_owned(), "chat-2".to_owned()].as_slice(), "ship it"));
        assert!(page.legacy_local().is_empty(), "the shared document still names {:?}", page.legacy_local());
        let rows: Vec<(i64, i64, String, String, String, String, String, String)> = db
            .prepare("SELECT n, seq, scope, actor, device_id, space_id, update_id, hex(update_bytes) FROM page_updates WHERE page_id='launch' ORDER BY seq")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(rows.iter().map(|row| (row.1, row.2.as_str(), row.3.as_str(), row.4.as_str())).collect::<Vec<_>>(), [
            (1, "shared", "person", "olddev"),
            (2, "shared", "person", "olddev"),
            (3, "local", "system", device.as_str()),
            (4, "shared", "system", device.as_str()),
        ]);
        assert_eq!(seq, 4);
        // Every row has its space, an id that is the hash of its bytes, and a
        // place in this device's order that follows the order it was written.
        let all: Vec<(i64, String, String, Vec<u8>)> = db
            .prepare("SELECT n, space_id, update_id, update_bytes FROM page_updates ORDER BY n")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(all.iter().map(|row| row.0).collect::<Vec<_>>(), (1..=9).collect::<Vec<i64>>());
        assert!(all.iter().all(|row| row.1 == space && row.2 == doc::update_id(&row.3)));
        // Nothing a person sees moved: same project, links, author and time,
        // and the file is still current.
        let index: (i64, Option<i64>, String, String, String, String, String) = db
            .query_row("SELECT seq, projected_seq, workspace_id, session_ids, last_actor, updated_at, content_hash FROM pages WHERE id='launch'", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))
            })
            .unwrap();
        assert_eq!(index, (4, Some(4), "ws-1".into(), r#"["chat-1","chat-2"]"#.into(), "person".into(), "2026-10-02T09:00:00.000Z".into(), "filehash".into()));
        assert_eq!(db.query_row("SELECT seq FROM pages WHERE id='plain'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        // A file that was behind is still behind, by the same changes: the
        // next start writes them instead of taking the file for current.
        let lagging: (i64, Option<i64>) = db.query_row("SELECT seq, projected_seq FROM pages WHERE id='lagging'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(lagging, (4, Some(1)));
        // A version from before the move reads as an older build left it.
        assert_eq!(doc::load_page(&db, "launch", Some(2)).unwrap().0.legacy_local().len(), 2);
        // The new columns and tables are there, and a second open is a no-op.
        let columns = |table: &str| -> Vec<String> {
            db.prepare(&format!("SELECT name FROM pragma_table_info('{table}')")).unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
        };
        assert!(columns("spaces").contains(&"owner_id".to_owned()) && columns("page_snapshots").contains(&"local_state".to_owned()));
        assert!(tables(&db).contains(&"space_sync".to_owned()));
        drop(db);
        let again = open(&path).unwrap();
        assert_eq!(again.query_row("SELECT count(*) FROM page_updates", [], |r| r.get::<_, i64>(0)).unwrap(), 9);
    }

    /// Run by hand on a copy of a real store (never the live file):
    /// `sqlite3 notes.db ".backup /tmp/copy/notes.db"`, then
    /// `BRIDGE_NOTES_DB_COPY=/tmp/copy/notes.db cargo test ... -- --ignored --nocapture`.
    /// Opens the database only, so no Markdown file is read or written.
    #[test]
    #[ignore = "needs BRIDGE_NOTES_DB_COPY, a copy of a real notes.db from before schema 6"]
    fn a_copy_of_a_real_store_migrates_without_changing_what_it_shows() {
        use crate::notes::doc;
        let path = std::path::PathBuf::from(std::env::var("BRIDGE_NOTES_DB_COPY").expect("BRIDGE_NOTES_DB_COPY"));
        type Shown = (String, String, Option<String>, String, String, String, String, Option<String>, Option<String>);
        let shown = |db: &Connection| -> Vec<Shown> {
            db.prepare("SELECT id, space_id, workspace_id, session_ids, last_actor, updated_at, body_hash, title, content_hash FROM pages ORDER BY id")
                .unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)))
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        let (before, rows_before, version, stale_before) = {
            let db = Connection::open(&path).unwrap();
            let version: i64 = db.query_row("SELECT MAX(version) FROM notes_schema_version", [], |r| r.get(0)).unwrap();
            assert!(version < 6, "the copy is already at schema {version}");
            let rows: i64 = db.query_row("SELECT COUNT(*) FROM page_updates", [], |r| r.get(0)).unwrap();
            let stale: i64 = db.query_row("SELECT COUNT(*) FROM pages WHERE projected_seq IS NOT seq", [], |r| r.get(0)).unwrap();
            (shown(&db), rows, version, stale)
        };
        let started = std::time::Instant::now();
        let db = open(&path).unwrap();
        let took = started.elapsed();
        assert_eq!(shown(&db), before, "a page shows something else after the migration");
        let linked: Vec<&Shown> = before.iter().filter(|page| page.2.is_some() || page.3 != "[]").collect();
        for page in &linked {
            let live = doc::load_page(&db, &page.0, None).unwrap().0;
            let props = live.props();
            assert_eq!((props.workspace_id, serde_json::to_string(&props.session_ids).unwrap()), (page.2.clone(), page.3.clone()), "{}", page.0);
            assert!(live.legacy_local().is_empty(), "{} still names its links in the shared document", page.0);
        }
        let (rows, local, unidentified): (i64, i64, i64) = db
            .query_row("SELECT COUNT(*), SUM(scope='local'), SUM(update_id='' OR space_id='') FROM page_updates", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!(unidentified, 0);
        assert!(rows >= rows_before && rows <= rows_before + 2 * linked.len() as i64);
        let stale: i64 = db.query_row("SELECT COUNT(*) FROM pages WHERE projected_seq IS NOT seq", [], |r| r.get(0)).unwrap();
        assert_eq!(stale, stale_before, "the migration left a file to rewrite");
        let orphans: i64 = db.query_row("SELECT COUNT(*) FROM page_updates WHERE space_id NOT IN (SELECT id FROM spaces)", [], |r| r.get(0)).unwrap();
        assert_eq!(orphans, 0);
        eprintln!(
            "schema {version} -> {SCHEMA_VERSION} in {took:?}: {} pages, {rows_before} -> {rows} log rows, {} pages with a project or chat link, {local} local rows, {stale} files waiting before and after",
            before.len(),
            linked.len()
        );
    }

    #[test]
    fn v6_migrates_to_v7_widening_spaces_and_filling_asset_hashes() {
        use sha2::{Digest, Sha256};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        {
            let mut db = Connection::open(&path).unwrap();
            db.execute_batch(
                "PRAGMA foreign_keys=ON;
                 CREATE TABLE IF NOT EXISTS notes_schema_version(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
            )
            .unwrap();
            migrate_to(&mut db, 6).unwrap();
            ensure_personal_space(&db).unwrap();
            db.execute(
                "INSERT INTO spaces(id, name, kind, created_at, owner_id, owner_kind) VALUES('team1', 'Eng', 'team', 't', 'own_x', 'team')",
                [],
            )
            .unwrap();
            db.execute(
                "INSERT INTO assets(space_id, hash, mime, ext, size, bytes, created_at) VALUES('team1', '0123456789abcdef', 'image/png', 'png', 3, X'010203', 't')",
                [],
            )
            .unwrap();
        }
        let db = open(&path).unwrap();
        let version: i64 = db.query_row("SELECT max(version) FROM notes_schema_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        let spaces: i64 = db.query_row("SELECT count(*) FROM spaces", [], |r| r.get(0)).unwrap();
        assert_eq!(spaces, 2);
        let owner: String = db.query_row("SELECT owner_id FROM spaces WHERE id='team1'", [], |r| r.get(0)).unwrap();
        assert_eq!(owner, "own_x");
        let sha: String = db.query_row("SELECT sha256 FROM assets WHERE space_id='team1'", [], |r| r.get(0)).unwrap();
        assert_eq!(sha, format!("{:x}", Sha256::digest([1u8, 2, 3])));
        db.execute("INSERT INTO spaces(id, name, kind, created_at) VALUES('org1', 'Acme', 'org', 't')", []).unwrap();
        db.execute("INSERT INTO spaces(id, name, kind, created_at) VALUES('sh1', 'Shared', 'shared', 't')", []).unwrap();
        assert!(db.execute("INSERT INTO spaces(id, name, kind, created_at) VALUES('x', 'X', 'bogus', 't')", []).is_err());
        // The owner index survived the rebuild.
        assert!(db.execute("INSERT INTO spaces(id, name, kind, created_at, owner_id) VALUES('dup', 'D', 'team', 't', 'own_x')", []).is_err());
        for table in ["page_sync", "owner_sync", "owner_asset_uploads"] {
            assert!(tables(&db).contains(&table.to_owned()), "{table}");
        }
        let violations: i64 = db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r.get(0)).unwrap();
        assert_eq!(violations, 0);
    }

    #[test]
    fn v7_migrates_to_v8_keeping_sync_rows_and_adding_the_org() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        {
            let mut db = Connection::open(&path).unwrap();
            db.execute_batch(
                "PRAGMA foreign_keys=ON;
                 CREATE TABLE IF NOT EXISTS notes_schema_version(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
            )
            .unwrap();
            migrate_to(&mut db, 7).unwrap();
            db.execute("INSERT INTO page_sync(page_id, owner_id, artifact_id, pulled_seq) VALUES('p1', 'own_x', 'art_1', 4)", []).unwrap();
        }
        let db = open(&path).unwrap();
        let version: i64 = db.query_row("SELECT max(version) FROM notes_schema_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, 8);
        let row: (String, i64, Option<String>) = db
            .query_row("SELECT owner_id, pulled_seq, org_id FROM page_sync WHERE page_id='p1'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!(row, ("own_x".to_owned(), 4, None));
        db.execute("UPDATE page_sync SET org_id='org_1' WHERE page_id='p1'", []).unwrap();
    }

    #[test]
    fn a_newer_schema_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE notes_schema_version(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)").unwrap();
        db.execute("INSERT INTO notes_schema_version VALUES(?1, 'later')", [SCHEMA_VERSION + 1]).unwrap();
        drop(db);
        let error = open(&path).unwrap_err().to_string();
        assert!(error.contains("newer than this build understands"), "{error}");
    }

    #[test]
    fn opening_creates_schema_and_one_personal_space() {
        let dir = tempfile::tempdir().unwrap();
        let connection = open(&dir.path().join(FILE_NAME)).unwrap();
        let names = tables(&connection);
        for table in ["spaces", "pages", "page_updates", "page_snapshots", "structured_views", "model_jobs", "notes_settings", "notes_schema_version"] {
            assert!(names.contains(&table.to_string()), "missing {table}: {names:?}");
        }
        let spaces: i64 = connection.query_row("SELECT COUNT(*) FROM spaces WHERE kind='personal'", [], |row| row.get(0)).unwrap();
        assert_eq!(spaces, 1);
        let space = personal_space(&connection).unwrap();
        assert_eq!(uuid::Uuid::parse_str(&space).unwrap().get_version_num(), 7);
        assert_eq!(device_id(&connection).unwrap().len(), 12);
    }

    #[test]
    fn reopening_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let first = open(&path).unwrap();
        let space = personal_space(&first).unwrap();
        let device = device_id(&first).unwrap();
        drop(first);
        let second = open(&path).unwrap();
        assert_eq!(personal_space(&second).unwrap(), space);
        assert_eq!(device_id(&second).unwrap(), device);
        let versions: i64 = second.query_row("SELECT COUNT(*) FROM notes_schema_version", [], |row| row.get(0)).unwrap();
        assert_eq!(versions, SCHEMA_VERSION);
    }
}
