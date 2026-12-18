//! Personal apps in pages (A9, `docs/artifacts.md`).
//!
//! A page holds an app block as a reference, ```` ```app id=<block> ````
//! with `{"app": "<appId>"}`. The author's Bridge runs their own latest
//! locked version through a page-block open ([`super::open::open_page_block`]).
//! Publishing puts the app into the version as a `PublishedAppBlock`: its
//! view and what it may call, and never the author's `harness`, `account` or
//! `cwd`, which name their machine and accounts.
//!
//! A snapshot is the author's choice, per block and app, kept on their Mac in
//! `page_app_snapshot_choices` and never in the page's Markdown, which
//! collaborators can edit. With it, each read the block's view makes through
//! its page-block open is kept here, bound to the app version's content hash,
//! so the published version can show readers the author's data as of then.
//! Writes are never kept. Turning the choice off deletes what was kept, and a
//! choice made for one app does not carry over to another.

use bridge_protocol::messages::{PublishedAppBlock, PublishedAppCall, PublishedAppSnapshot};
use chrono::Utc;
use rusqlite::{params, Connection as Db, OptionalExtension, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::personal::{self, Manifest};
use crate::notes::publish::{canonical, AppFence};
use crate::BridgeError;

/// Why an app block does not run on a page outside the personal space.
pub const PERSONAL_PAGES_ONLY: &str = "App blocks run in your personal pages only";

/// Whether `page_id` is a live page in this person's personal space: the
/// only pages whose app fences they wrote themselves. A team, organization
/// or shared page's fences can be anyone's, and name an app of anyone's.
pub fn in_personal_space(notes: &crate::notes::service::NotesService, page_id: &str) -> Result<bool, BridgeError> {
    notes.with_db(|db| {
        Ok(db
            .query_row(
                "SELECT 1 FROM pages p JOIN spaces s ON s.id = p.space_id WHERE p.id=?1 AND p.deleted_at IS NULL AND s.kind='personal'",
                [page_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    })
}

/// At most this many reads are kept per block; the oldest goes first.
pub const MAX_SNAPSHOT_CALLS: usize = 32;
/// At most this many bytes of canonical JSON are kept per block.
pub const MAX_SNAPSHOT_BYTES: usize = 256 * 1024;

pub fn install_store(tx: &Transaction<'_>) -> Result<(), BridgeError> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS personal_app_page_opens(
            open_id TEXT PRIMARY KEY,
            page_id TEXT NOT NULL,
            block_id TEXT NOT NULL,
            snapshot INTEGER NOT NULL CHECK(snapshot IN (0, 1))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS personal_app_page_opens_block ON personal_app_page_opens(page_id, block_id);
        CREATE TABLE IF NOT EXISTS page_app_snapshots(
            page_id TEXT NOT NULL,
            block_id TEXT NOT NULL,
            app_id TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            calls TEXT NOT NULL,
            at TEXT NOT NULL,
            PRIMARY KEY (page_id, block_id)
        );
        CREATE TABLE IF NOT EXISTS page_app_snapshot_choices(
            page_id TEXT NOT NULL,
            block_id TEXT NOT NULL,
            app_id TEXT NOT NULL,
            chosen_at TEXT NOT NULL,
            PRIMARY KEY (page_id, block_id)
        );",
    )?;
    Ok(())
}

/// SHA-256 of canonical JSON of what decides what a block can do and show:
/// `{server, reads (sorted), writes (sorted), viewHtml, sampleArgs}`.
/// Approval is bound to it, so changing any of these asks again.
pub fn block_content_hash(server: &str, reads: &[String], writes: &[String], view_html: &str, sample_args: Option<&Value>) -> String {
    let mut reads = reads.to_vec();
    reads.sort();
    let mut writes = writes.to_vec();
    writes.sort();
    let value = json!({
        "server": server,
        "reads": reads,
        "writes": writes,
        "viewHtml": view_html,
        "sampleArgs": sample_args.cloned().unwrap_or(Value::Null),
    });
    format!("{:x}", Sha256::digest(canonical(&value).as_bytes()))
}

/// The hash of a published block's own fields, to check one read from Cloud.
pub fn hash_of(block: &PublishedAppBlock) -> String {
    block_content_hash(&block.server, &block.reads, &block.writes, &block.view_html, block.sample_args.as_ref())
}

/// What a server name may hold once it leaves the author's Mac: letters,
/// digits, spaces and `._:-`. A reader's approval banner shows it, and with
/// OpenCode it is put in front of a model.
fn plain_server_name(server: &str) -> bool {
    server.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | ':' | '-'))
}

/// Check a block read from Cloud, which any editor of the artifact could have
/// written by hand: the bounds every personal app's own manifest meets, a
/// plain block id, app id and server name, a snapshot no bigger than the
/// author's Bridge keeps and made of the block's own reads, and fields that
/// still hash to its `blockContentHash`.
pub fn validate_published(block: &PublishedAppBlock) -> Result<(), String> {
    if !crate::notes::publish::valid_block_id(&block.block_id) {
        return Err("an app block id must be 1 to 64 letters, digits, - or _".into());
    }
    personal::validate_id(&block.app_id)?;
    if !plain_server_name(&block.server) {
        return Err("an app server name must be letters, digits, spaces and . _ : - only".into());
    }
    personal::validate(&Manifest {
        name: block.name.clone(),
        intent: block.intent.clone(),
        harness: "claude".into(),
        account: None,
        cwd: None,
        server: block.server.clone(),
        reads: block.reads.clone(),
        writes: block.writes.clone(),
        view_html: block.view_html.clone(),
        sample_args: block.sample_args.clone(),
    })?;
    if let Some(snapshot) = &block.snapshot {
        if snapshot.calls.is_empty() || snapshot.calls.len() > MAX_SNAPSHOT_CALLS || snapshot.at.len() > 64 {
            return Err(format!("a snapshot keeps 1 to {MAX_SNAPSHOT_CALLS} reads"));
        }
        if let Some(call) = snapshot.calls.iter().find(|call| !block.reads.contains(&call.tool)) {
            return Err(format!("a snapshot keeps reads only, not {}", call.tool));
        }
        if serde_json::to_string(&snapshot.calls).map_or(true, |text| text.len() > MAX_SNAPSHOT_BYTES) {
            return Err(format!("a snapshot keeps at most {} KiB", MAX_SNAPSHOT_BYTES / 1024));
        }
    }
    if hash_of(block) != block.block_content_hash {
        return Err("an app block's fields no longer match its hash".into());
    }
    Ok(())
}

/// The block a page's app fence publishes as, from the author's latest
/// locked version, or `None` when they no longer have it, turned it off, or
/// it no longer verifies.
pub fn published_block(db: &Db, page_id: &str, fence: &AppFence) -> Result<Option<PublishedAppBlock>, BridgeError> {
    let Some(version) = personal::latest_locked(db, &fence.app_id)? else { return Ok(None) };
    // An app turned off in the Store does not run in the page, so it is not
    // published either, nor what was kept from it.
    if !super::registry::is_enabled(db, &fence.app_id)? {
        return Ok(None);
    }
    if personal::validate(&version.manifest).is_err() || personal::content_hash(&version.manifest) != version.content_hash {
        return Ok(None);
    }
    let snapshot = if chosen(db, page_id, &fence.block_id, &fence.app_id)? { kept(db, page_id, &fence.block_id, &fence.app_id, &version.content_hash)? } else { None };
    let block = project(&fence.block_id, &fence.app_id, version.version, &version.manifest, snapshot);
    // What readers would leave out is not published: the author sees the
    // block as unavailable, the same as every reader would.
    Ok(validate_published(&block).is_ok().then_some(block))
}

/// A manifest as readers get it: everything but the author's connection.
pub fn project(block_id: &str, app_id: &str, version: u32, manifest: &Manifest, snapshot: Option<PublishedAppSnapshot>) -> PublishedAppBlock {
    PublishedAppBlock {
        block_id: block_id.to_owned(),
        app_id: app_id.to_owned(),
        version,
        block_content_hash: block_content_hash(&manifest.server, &manifest.reads, &manifest.writes, &manifest.view_html, manifest.sample_args.as_ref()),
        name: manifest.name.clone(),
        intent: manifest.intent.clone(),
        server: manifest.server.clone(),
        reads: manifest.reads.clone(),
        writes: manifest.writes.clone(),
        view_html: manifest.view_html.clone(),
        sample_args: manifest.sample_args.clone(),
        snapshot,
    }
}

/// The reads kept for a block, when they were kept for this app version.
fn kept(db: &Db, page_id: &str, block_id: &str, app_id: &str, content_hash: &str) -> Result<Option<PublishedAppSnapshot>, BridgeError> {
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT calls, at FROM page_app_snapshots WHERE page_id=?1 AND block_id=?2 AND app_id=?3 AND content_hash=?4",
            params![page_id, block_id, app_id, content_hash],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((calls, at)) = row else { return Ok(None) };
    let calls: Vec<PublishedAppCall> = serde_json::from_str(&calls).unwrap_or_default();
    Ok((!calls.is_empty()).then_some(PublishedAppSnapshot { at, calls }))
}

/// Whether the author chose to publish what `app_id` shows in this block.
pub fn chosen(db: &Db, page_id: &str, block_id: &str, app_id: &str) -> Result<bool, BridgeError> {
    Ok(db
        .query_row(
            "SELECT 1 FROM page_app_snapshot_choices WHERE page_id=?1 AND block_id=?2 AND app_id=?3",
            params![page_id, block_id, app_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// Record the author's choice for `app_id` in this block. Off, or a choice
/// left from another app, deletes the choice and everything kept for the
/// block.
pub fn choose(db: &Db, page_id: &str, block_id: &str, app_id: &str, include: bool) -> Result<(), BridgeError> {
    if include {
        db.execute(
            "DELETE FROM page_app_snapshots WHERE page_id=?1 AND block_id=?2 AND app_id!=?3",
            params![page_id, block_id, app_id],
        )?;
        db.execute(
            "INSERT INTO page_app_snapshot_choices(page_id, block_id, app_id, chosen_at) VALUES(?1,?2,?3,?4)
             ON CONFLICT(page_id, block_id) DO UPDATE SET app_id=excluded.app_id, chosen_at=excluded.chosen_at",
            params![page_id, block_id, app_id, Utc::now().to_rfc3339()],
        )?;
    } else {
        db.execute("DELETE FROM page_app_snapshot_choices WHERE page_id=?1 AND block_id=?2", params![page_id, block_id])?;
        db.execute("DELETE FROM page_app_snapshots WHERE page_id=?1 AND block_id=?2", params![page_id, block_id])?;
    }
    Ok(())
}

/// Keep one read the view made through `open_id`, when that open is a page
/// block's whose author chose a snapshot. The same tool and arguments keep
/// only their newest result; past [`MAX_SNAPSHOT_CALLS`] or
/// [`MAX_SNAPSHOT_BYTES`], the oldest calls go. A result that is an MCP
/// error, or one bigger than [`MAX_SNAPSHOT_BYTES`] by itself, is not kept.
pub fn record_read(db: &Db, open_id: &str, app_id: &str, content_hash: &str, tool: &str, arguments: &Value, result: &Value) -> Result<(), BridgeError> {
    if result.get("isError") == Some(&Value::Bool(true)) {
        return Ok(());
    }
    let page: Option<(String, String)> = db
        .query_row("SELECT page_id, block_id FROM personal_app_page_opens WHERE open_id=?1 AND snapshot=1", [open_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    let Some((page_id, block_id)) = page else { return Ok(()) };
    let call = PublishedAppCall { tool: tool.to_owned(), arguments: arguments.clone(), result: result.clone() };
    // A read too big to keep on its own is skipped; what was kept stays.
    if serde_json::to_string(&[&call]).map_or(true, |text| text.len() > MAX_SNAPSHOT_BYTES) {
        return Ok(());
    }
    let tx = db.unchecked_transaction()?;
    let existing: Option<(String, String, String)> = tx
        .query_row(
            "SELECT app_id, content_hash, calls FROM page_app_snapshots WHERE page_id=?1 AND block_id=?2",
            params![page_id, block_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    // Another app or version starts afresh.
    let mut calls: Vec<PublishedAppCall> = match existing {
        Some((app, hash, calls)) if app == app_id && hash == content_hash => serde_json::from_str(&calls).unwrap_or_default(),
        _ => Vec::new(),
    };
    let key = canonical(arguments);
    calls.retain(|call| !(call.tool == tool && canonical(&call.arguments) == key));
    calls.push(call);
    while calls.len() > MAX_SNAPSHOT_CALLS {
        calls.remove(0);
    }
    let mut text = serde_json::to_string(&calls).map_err(|_| BridgeError::Invalid("A kept read could not be stored".into()))?;
    while text.len() > MAX_SNAPSHOT_BYTES && !calls.is_empty() {
        calls.remove(0);
        text = serde_json::to_string(&calls).map_err(|_| BridgeError::Invalid("A kept read could not be stored".into()))?;
    }
    if calls.is_empty() {
        tx.execute("DELETE FROM page_app_snapshots WHERE page_id=?1 AND block_id=?2", params![page_id, block_id])?;
    } else {
        tx.execute(
            "INSERT INTO page_app_snapshots(page_id, block_id, app_id, content_hash, calls, at) VALUES(?1,?2,?3,?4,?5,?6)
             ON CONFLICT(page_id, block_id) DO UPDATE SET app_id=excluded.app_id, content_hash=excluded.content_hash, calls=excluded.calls, at=excluded.at",
            params![page_id, block_id, app_id, content_hash, text, Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)],
        )?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests;
