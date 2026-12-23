//! Incognito chats: temporary chats Bridge keeps nothing of once they end.
//!
//! While it is open, an incognito chat is an ordinary direct chat with
//! `sessions.incognito = 1`. A few things never happen for it at all: its
//! entries are never written to the full-text index or to a chat digest (the
//! triggers that write them carry a guard, installed by [`install`]), and no
//! memory extraction, title job or telemetry span is queued for it. Where the
//! harness can keep nothing on its side, the adapter asks it to (Claude
//! `persistSession: false`, a Codex ephemeral thread, Pi `--no-session`,
//! OpenCode's session deleted on stop), keyed on [`is_incognito`].
//!
//! It ends when the person ends it (archiving one ends it), when Bridge quits,
//! or, after a crash, at the next start. Ending it erases every row that names
//! it or a session under it, in every table, with SQLite's `secure_delete` on
//! so the deleted text is overwritten, then truncates the WAL. Its scratch
//! folder goes too. A history snapshot taken while one is open has it erased
//! from the copy before the copy is published.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, OnceLock, RwLock};

use rusqlite::{params, Connection, OptionalExtension};

use crate::runtime::BridgeCore;
use crate::BridgeError;

/// What a chat that is not a plain direct chat outside a project is told.
pub const UNSUPPORTED: &str =
    "Incognito chats are direct chats outside a project, with no agent, Auto mode or worktree";

/// What an incognito chat is told when it tries to hand its conversation on.
pub const NOT_CARRIED: &str = "An incognito chat's conversation cannot be carried into another chat";

/// The condition, on a `NEW` session entry, that keeps an incognito chat out
/// of the full-text index.
const ENTRY_GUARD: &str =
    "\n         AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = NEW.session_id AND incognito = 1)";

/// The condition, on the session `s` a digest is built from, that keeps an
/// incognito chat out of the chat digests.
const DIGEST_GUARD: &str = "\n           AND coalesce(s.incognito, 0) = 0";

/// Tables whose rows are never erased by session id. A worktree row owns a
/// folder on disk and is only ever removed by the worktree registry; an
/// incognito chat never gets one.
const KEEP_TABLES: &[&str] = &["worktrees"];

fn live() -> &'static RwLock<HashSet<String>> {
    static LIVE: OnceLock<RwLock<HashSet<String>>> = OnceLock::new();
    LIVE.get_or_init(Default::default)
}

/// Whether `session_id` is an incognito chat this process created and has not
/// erased. Adapters read this to pick the harness's own keep-nothing mode;
/// the store's `sessions.incognito` is the record.
pub fn is_incognito(session_id: &str) -> bool {
    live().read().unwrap_or_else(std::sync::PoisonError::into_inner).contains(session_id)
}

/// [`is_incognito`] for an optional Bridge session id, as a launch carries it.
pub fn launch_is_incognito(session_id: Option<&str>) -> bool {
    session_id.is_some_and(is_incognito)
}

pub(crate) fn mark(session_id: &str) {
    live().write().unwrap_or_else(std::sync::PoisonError::into_inner).insert(session_id.to_owned());
}

fn forget(session_id: &str) {
    live().write().unwrap_or_else(std::sync::PoisonError::into_inner).remove(session_id);
}

/// Whether the stored session `session_id` is incognito.
pub fn stored_is_incognito(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    if !has_column(db)? {
        return Ok(false);
    }
    Ok(db
        .query_row("SELECT incognito FROM sessions WHERE id=?1", params![session_id], |row| row.get::<_, i64>(0))
        .optional()?
        .is_some_and(|flag| flag != 0))
}

/// Refuse to carry an incognito chat's conversation into another chat (an
/// aside, a fork, a handoff): the other chat would keep it.
pub fn refuse_carry(db: &Connection, source_session_id: &str) -> Result<(), BridgeError> {
    if stored_is_incognito(db, source_session_id)? {
        return Err(BridgeError::Invalid(NOT_CARRIED.into()));
    }
    Ok(())
}

fn has_column(db: &Connection) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name='incognito')",
        [],
        |row| row.get(0),
    )?)
}

fn trigger_sql(db: &Connection, name: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?1", params![name], |row| row.get(0))
        .optional()?
        .flatten())
}

/// Add `sessions.incognito`, and make the triggers that write the full-text
/// index and the chat digests skip an incognito chat. Version-less, like the
/// other columns added at open: it runs after every migration, so a migration
/// that reinstalls those triggers without the guard is corrected at once.
pub(crate) fn install(connection: &mut Connection) -> Result<(), BridgeError> {
    let transaction = connection.transaction()?;
    crate::store::add_column_if_missing(&transaction, "sessions", "incognito", "INTEGER NOT NULL DEFAULT 0")?;
    let guarded = |name: &str| -> Result<bool, BridgeError> {
        Ok(trigger_sql(&transaction, name)?.is_some_and(|sql| sql.contains("incognito")))
    };
    if trigger_sql(&transaction, "session_entries_ai_fts")?.is_some()
        && !(guarded("session_entries_ai_fts")? && guarded("session_entries_au_fts")?)
    {
        transaction.execute_batch(&format!(
            "DROP TRIGGER IF EXISTS session_entries_ai_fts;
             DROP TRIGGER IF EXISTS session_entries_au_fts;
             {}",
            crate::session_recall::index_write_triggers_sql(ENTRY_GUARD)
        ))?;
    }
    if trigger_sql(&transaction, "chat_digest_sessions_ai")?.is_some() {
        let mut all = true;
        for name in crate::chat_search::index::SESSION_TRIGGERS {
            // The delete trigger only removes a digest; it needs no guard.
            if *name != "chat_digest_sessions_ad" && !guarded(name)? {
                all = false;
            }
        }
        if !all {
            let drops: String = crate::chat_search::index::SESSION_TRIGGERS
                .iter()
                .map(|name| format!("DROP TRIGGER IF EXISTS {name};\n"))
                .collect();
            transaction.execute_batch(&format!(
                "{drops}{}",
                crate::chat_search::index::session_triggers_sql(DIGEST_GUARD)
            ))?;
        }
    }
    transaction.commit()?;
    Ok(())
}

/// Every table in `db` that holds rows (not a view, not a virtual table or
/// one of its shadow tables), by name.
fn tables(db: &Connection) -> Result<Vec<String>, BridgeError> {
    let virtuals: Vec<String> = {
        let mut statement = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE 'CREATE VIRTUAL TABLE%'")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<_, _>>()?
    };
    let mut statement = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'
           AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name",
    )?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    let names: Vec<String> = rows.collect::<Result<_, _>>()?;
    Ok(names
        .into_iter()
        .filter(|name| !virtuals.iter().any(|virtual_table| name.starts_with(&format!("{virtual_table}_"))))
        .collect())
}

/// The columns of `table` that name a session or a session entry, and which
/// of the two each names: every column whose name ends in `session_id` or
/// `entry_id`, and every foreign key to `sessions` or `session_entries`.
/// Matching is by value: ids are UUIDs, so a column of another id space
/// never holds an erased chat's id.
fn reference_columns(db: &Connection, table: &str) -> Result<Vec<(String, Target)>, BridgeError> {
    let mut out: Vec<(String, Target)> = Vec::new();
    let mut push = |column: String, target: Target| {
        if !out.iter().any(|(known, _)| *known == column) {
            out.push((column, target));
        }
    };
    {
        let mut statement = db.prepare("SELECT \"from\", \"table\" FROM pragma_foreign_key_list(?1)")?;
        let rows = statement.query_map(params![table], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        for row in rows {
            let (column, parent) = row?;
            match parent.as_str() {
                "sessions" => push(column, Target::Sessions),
                "session_entries" => push(column, Target::Entries),
                _ => {}
            }
        }
    }
    let mut statement = db.prepare("SELECT name FROM pragma_table_info(?1)")?;
    let rows = statement.query_map(params![table], |row| row.get::<_, String>(0))?;
    for row in rows {
        let column = row?;
        if column.ends_with("session_id") {
            push(column, Target::Sessions);
        } else if column.ends_with("entry_id") {
            push(column, Target::Entries);
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Target {
    Sessions,
    Entries,
}

impl Target {
    fn keys(self) -> &'static str {
        match self {
            Self::Sessions => "temp.incognito_erase",
            Self::Entries => "temp.incognito_erase_entries",
        }
    }
}

/// Erase `roots` and every session under them from `db`: every row of every
/// table that names one of them or one of their entries. One transaction, with
/// `secure_delete` on so the deleted text is overwritten in the file, and
/// foreign keys enforced so what hangs off an erased row cascades with it.
/// Returns how many sessions were erased. An id that is already gone erases
/// nothing. Call it outside a transaction: both settings are per connection.
pub(crate) fn erase_rows(db: &Connection, roots: &[String]) -> Result<usize, BridgeError> {
    if roots.is_empty() {
        return Ok(0);
    }
    let secure: i64 = db.query_row("PRAGMA secure_delete", [], |row| row.get(0))?;
    let keys: i64 = db.query_row("PRAGMA foreign_keys", [], |row| row.get(0))?;
    db.execute_batch("PRAGMA secure_delete = ON; PRAGMA foreign_keys = ON;")?;
    db.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS incognito_erase(id TEXT PRIMARY KEY);
         CREATE TEMP TABLE IF NOT EXISTS incognito_erase_entries(id TEXT PRIMARY KEY);
         DELETE FROM temp.incognito_erase; DELETE FROM temp.incognito_erase_entries;",
    )?;
    let result = collect(db, roots).and_then(|erased| {
        erase_collected(db)?;
        Ok(erased)
    });
    db.execute_batch(&format!(
        "DELETE FROM temp.incognito_erase; DELETE FROM temp.incognito_erase_entries;
         PRAGMA secure_delete = {secure}; PRAGMA foreign_keys = {keys};"
    ))?;
    result
}

/// Fill the erase keys: `roots`, the sessions under them (workers, harness
/// subagents) and all their entries. Returns how many sessions exist.
fn collect(db: &Connection, roots: &[String]) -> Result<usize, BridgeError> {
    {
        let mut insert = db.prepare("INSERT OR IGNORE INTO temp.incognito_erase(id) VALUES(?1)")?;
        for id in roots {
            insert.execute(params![id])?;
        }
    }
    db.execute(
        "WITH RECURSIVE family(id) AS (
            SELECT id FROM temp.incognito_erase
            UNION SELECT s.id FROM sessions s JOIN family f ON s.parent_session_id = f.id
         ) INSERT OR IGNORE INTO temp.incognito_erase(id) SELECT id FROM family",
        [],
    )?;
    db.execute(
        "INSERT OR IGNORE INTO temp.incognito_erase_entries(id)
         SELECT id FROM session_entries WHERE session_id IN (SELECT id FROM temp.incognito_erase)",
        [],
    )?;
    let found: i64 = db.query_row(
        "SELECT COUNT(*) FROM sessions WHERE id IN (SELECT id FROM temp.incognito_erase)",
        [],
        |row| row.get(0),
    )?;
    Ok(usize::try_from(found).unwrap_or(0))
}

/// The tables that hold a row naming an erase key, with the columns that do.
fn tables_to_erase(db: &Connection) -> Result<Vec<(String, Vec<(String, Target)>)>, BridgeError> {
    let mut work = Vec::new();
    for table in tables(db)? {
        if KEEP_TABLES.contains(&table.as_str()) || table == "sessions" {
            continue;
        }
        let columns = reference_columns(db, &table)?;
        let mut found = false;
        for (column, target) in &columns {
            found |= db.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM \"{table}\" WHERE \"{column}\" IN (SELECT id FROM {}))", target.keys()),
                [],
                |row| row.get::<_, bool>(0),
            )?;
        }
        if found {
            work.push((table, columns));
        }
    }
    Ok(work)
}

/// Delete every row naming an erase key, in one transaction.
fn erase_collected(db: &Connection) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    // Rows go in table order, not dependency order: the checks wait for the
    // commit, by which time nothing refers to what was erased.
    transaction.execute_batch("PRAGMA defer_foreign_keys = ON;")?;
    let work = tables_to_erase(&transaction)?;
    // Triggers that would refuse the delete (append-only and audit tables) or
    // scan the full-text index once per row come off for the erase and go
    // back, unchanged, before it commits.
    let lifted = lift_delete_triggers(&transaction, work.iter().map(|(table, _)| table.as_str()))?;
    for (table, columns) in &work {
        for (column, target) in columns {
            transaction.execute(
                &format!("DELETE FROM \"{table}\" WHERE \"{column}\" IN (SELECT id FROM {})", target.keys()),
                [],
            )?;
        }
    }
    let has_outbox: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='durable_outbox')",
        [],
        |row| row.get(0),
    )?;
    if has_outbox {
        // Its ids are the ids of the entries it delivers.
        transaction.execute("DELETE FROM durable_outbox WHERE id IN (SELECT id FROM temp.incognito_erase_entries)", [])?;
    }
    transaction.execute("DELETE FROM events WHERE entity_id IN (SELECT id FROM temp.incognito_erase)", [])?;
    transaction.execute("DELETE FROM sessions WHERE id IN (SELECT id FROM temp.incognito_erase)", [])?;
    for sql in lifted {
        transaction.execute_batch(&sql)?;
    }
    transaction.commit()?;
    Ok(())
}

/// Drop the delete triggers of `tables` that refuse a delete or scan the
/// full-text index per row, and return the SQL that puts each back.
fn lift_delete_triggers<'a>(
    transaction: &rusqlite::Transaction<'_>,
    tables: impl Iterator<Item = &'a str>,
) -> Result<Vec<String>, BridgeError> {
    let tables: Vec<&str> = tables.collect();
    let mut statement = transaction.prepare(
        "SELECT name, tbl_name, sql FROM sqlite_master WHERE type='trigger' AND sql IS NOT NULL",
    )?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?;
    let mut lifted = Vec::new();
    for row in rows {
        let (name, table, sql) = row?;
        if !tables.contains(&table.as_str()) {
            continue;
        }
        let upper = sql.to_ascii_uppercase();
        let on_delete = upper.contains(" DELETE ON ");
        let refuses = upper.contains("RAISE(");
        let scans_index = name == "session_entries_ad_fts";
        if on_delete && (refuses || scans_index) {
            transaction.execute_batch(&format!("DROP TRIGGER \"{name}\";"))?;
            lifted.push(sql);
        }
    }
    Ok(lifted)
}

/// Fold the WAL back into the database and truncate it, so the erased text
/// is not left in it. A reader holding an old snapshot can keep part of it
/// until the next checkpoint; that is logged, not an error.
fn truncate_wal(db: &Connection) {
    match db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get::<_, i64>(0)) {
        Ok(0) => {}
        Ok(_) => eprintln!("[incognito] the WAL was busy; the next checkpoint finishes it"),
        Err(error) => eprintln!("[incognito] WAL checkpoint failed: {error}"),
    }
}

/// The scratch folder of a chat with no project: `<data>/chats/<id>`.
fn remove_scratch(data_dir: &Path, session_id: &str) {
    // A session id is a UUID; anything that could step out of `chats/` is
    // not one of ours.
    if session_id.is_empty() || session_id.contains(['/', '\\']) || session_id.starts_with('.') {
        return;
    }
    let folder = data_dir.join("chats").join(session_id);
    if folder.is_dir() {
        if let Err(error) = std::fs::remove_dir_all(&folder) {
            eprintln!("[incognito] could not remove {}: {error}", folder.display());
        }
    }
}

/// End the incognito chat `session_id`: stop it and everything under it, then
/// erase it. Returns false when it is not an incognito chat (or is gone).
pub fn end(core: &Arc<BridgeCore>, session_id: &str) -> Result<bool, BridgeError> {
    let family: Vec<String> = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if !stored_is_incognito(&db, session_id)? {
            return Ok(false);
        }
        let mut statement = db.prepare(
            "WITH RECURSIVE family(id) AS (
                SELECT id FROM sessions WHERE id=?1
                UNION SELECT s.id FROM sessions s JOIN family f ON s.parent_session_id=f.id
             ) SELECT id FROM family ORDER BY id",
        )?;
        let ids = statement.query_map([session_id], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        ids
    };
    let _claims = family
        .iter()
        .map(|id| core.claim_session_lifecycle_after_warmup(id, "end incognito chat"))
        .collect::<Result<Vec<_>, _>>()?;
    crate::live_turn::stop_session_for_archive(core, session_id, crate::live_turn::StopCause::User)?;
    for id in family.iter().filter(|id| id.as_str() != session_id) {
        crate::live_turn::stop_session_for_archive(core, id, crate::live_turn::StopCause::User)?;
    }
    {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        erase_rows(&db, std::slice::from_ref(&session_id.to_owned()))?;
        truncate_wal(&db);
    }
    if let Some(data_dir) = core.database_path.parent() {
        for id in &family {
            remove_scratch(data_dir, id);
        }
    }
    for id in &family {
        forget(id);
    }
    Ok(true)
}

/// End every incognito chat: Bridge is quitting.
pub fn end_all(core: &Arc<BridgeCore>) {
    let roots: Vec<String> = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let ids = (|| -> Result<Vec<String>, BridgeError> {
            if !has_column(&db)? {
                return Ok(Vec::new());
            }
            let mut statement = db.prepare("SELECT id FROM sessions WHERE incognito=1 AND parent_session_id IS NULL")?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })();
        match ids {
            Ok(ids) => ids,
            Err(error) => {
                eprintln!("[incognito] could not list incognito chats at quit: {error}");
                return;
            }
        }
    };
    for id in roots {
        if let Err(error) = end(core, &id) {
            eprintln!("[incognito] could not end {id} at quit; the next start erases it: {error}");
        }
    }
}

/// Erase every incognito chat left in the store at `path`: Bridge stopped
/// without ending them. Runs when the store opens, before anything reads it.
/// Best effort: a failure is logged and the chat stays, marked incognito, for
/// the person to end.
pub(crate) fn sweep(db: &Connection, path: &Path) -> usize {
    let swept = (|| -> Result<usize, BridgeError> {
        if !has_column(db)? {
            return Ok(0);
        }
        let ids: Vec<String> = {
            let mut statement = db.prepare("SELECT id FROM sessions WHERE incognito=1")?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<_, _>>()?
        };
        if ids.is_empty() {
            return Ok(0);
        }
        let erased = erase_rows(db, &ids)?;
        if let Some(data_dir) = path.parent().filter(|_| path != Path::new(":memory:")) {
            for id in &ids {
                remove_scratch(data_dir, id);
            }
        }
        Ok(erased)
    })();
    match swept {
        Ok(0) => 0,
        Ok(erased) => {
            truncate_wal(db);
            crate::diagnostics::record(&format!("bridge: erased {erased} incognito chat session(s) left from the last run"));
            erased
        }
        Err(error) => {
            crate::diagnostics::record(&format!("bridge: could not erase incognito chats left from the last run: {error}"));
            0
        }
    }
}

/// Erase every incognito chat from a history snapshot copy at `path`, before
/// it is hashed and published, and rewrite the file so nothing of them is
/// left in its free pages. A copy with none is not touched.
pub(crate) fn scrub_snapshot(path: &Path) -> Result<usize, BridgeError> {
    let db = Connection::open(path)?;
    if !has_column(&db)? {
        return Ok(0);
    }
    let ids: Vec<String> = {
        let mut statement = db.prepare("SELECT id FROM sessions WHERE incognito=1")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<_, _>>()?
    };
    if ids.is_empty() {
        return Ok(0);
    }
    let erased = erase_rows(&db, &ids)?;
    db.execute_batch("VACUUM;")?;
    Ok(erased)
}

#[cfg(test)]
mod tests;
