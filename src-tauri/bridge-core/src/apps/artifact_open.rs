//! Other people's app blocks, run through the reader's own connections (A9).
//!
//! A published app block carries its view and what it may call, but no
//! connection: the author's `harness`, `account` and `cwd` were stripped. A
//! reader in Bridge picks one of their **own** connections to the block's
//! server and approves this exact block, by its `blockContentHash`, before
//! any tool runs. Cloud never runs a tool; the reader's agent does, here.
//!
//! - The block always comes from the artifact's last reading on this Mac
//!   (`cloud_sync::shared`), never from the caller, and its fields must still
//!   hash to its `blockContentHash`.
//! - Approvals and opens belong to the person signed in when they were made.
//!   Another account on this Mac finds none, and signing out (or a session
//!   ending) removes every open and waiting write.
//! - An approval is keyed by artifact, block and hash. An editor who changes
//!   one character of the view, a tool or the server changes the hash, so the
//!   old approval no longer matches and the reader is asked again.
//! - Each call is checked against the open's stored block: reads run through
//!   the router as a Surface's do; a write is first offered behind a
//!   single-use token and runs only when the reader sends it; any other tool
//!   is refused.

use std::sync::Arc;
use std::time::Instant;

use bridge_protocol::messages::{
    ApproveArtifactAppConnectionParams, ApproveArtifactAppConnectionResult, ArtifactAppConnection, CallArtifactAppToolParams, GetArtifactAppConnectionParams,
    PersonalAppCallResult, PersonalAppConnection, PublishedAppBlock,
};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection as Db, OptionalExtension, Transaction};
use serde_json::{json, Value};

use super::open::{check_arguments, digest, Outcome, APPROVAL_TTL_SECS};
use super::published::hash_of;
use super::router::{self, Caller, Connection};
use crate::{runtime::BridgeCore, BridgeError};

fn invalid(text: impl Into<String>) -> BridgeError {
    BridgeError::Invalid(text.into())
}

const CHANGED: &str = "This app block changed since the page was read. Open the page again.";
const UNKNOWN: &str = "This app block is not on the page as it was last read. Open the page again.";
const NOT_YOURS: &str = "That connection is not one of yours for this app's server";

pub fn install_store(tx: &Transaction<'_>) -> Result<(), BridgeError> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS artifact_app_approvals(
            person_id TEXT NOT NULL,
            artifact_id TEXT NOT NULL,
            block_id TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            harness TEXT NOT NULL,
            account TEXT,
            cwd TEXT,
            server TEXT NOT NULL,
            approved_at TEXT NOT NULL,
            PRIMARY KEY (person_id, artifact_id, block_id, content_hash)
        );
        CREATE TABLE IF NOT EXISTS artifact_app_opens(
            open_id TEXT PRIMARY KEY,
            person_id TEXT NOT NULL,
            artifact_id TEXT NOT NULL,
            block_id TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            block TEXT NOT NULL,
            harness TEXT NOT NULL,
            account TEXT,
            cwd TEXT,
            created_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS artifact_app_opens_block ON artifact_app_opens(artifact_id, block_id);
        CREATE TABLE IF NOT EXISTS artifact_app_write_approvals(
            token TEXT PRIMARY KEY,
            open_id TEXT NOT NULL UNIQUE,
            tool TEXT NOT NULL,
            arguments TEXT NOT NULL,
            digest TEXT NOT NULL,
            created_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

/// Every open and waiting write, at daemon start and whenever the signed-in
/// person changes or signs out. Approvals stay, each with its own person.
pub fn remove_opens(db: &Db) -> Result<(), BridgeError> {
    db.execute("DELETE FROM artifact_app_write_approvals", [])?;
    db.execute("DELETE FROM artifact_app_opens", [])?;
    Ok(())
}

/// Close one reader open and any write waiting on it. `true` when it was open.
pub fn close(db: &Db, open_id: &str) -> Result<bool, BridgeError> {
    let tx = db.unchecked_transaction()?;
    tx.execute("DELETE FROM artifact_app_write_approvals WHERE open_id=?1", [open_id])?;
    let removed = tx.execute("DELETE FROM artifact_app_opens WHERE open_id=?1", [open_id])? > 0;
    tx.commit()?;
    Ok(removed)
}

/// Every open of one artifact, when access to it ends.
pub fn close_artifact(db: &Db, artifact_id: &str) -> Result<(), BridgeError> {
    db.execute("DELETE FROM artifact_app_write_approvals WHERE open_id IN (SELECT open_id FROM artifact_app_opens WHERE artifact_id=?1)", [artifact_id])?;
    db.execute("DELETE FROM artifact_app_opens WHERE artifact_id=?1", [artifact_id])?;
    Ok(())
}

const SIGN_IN: &str = "Sign in to Bridge to use this app";

/// Who is signed in on this Mac now. Nobody signed in, nothing runs.
fn person(db: &Db) -> Result<String, BridgeError> {
    crate::bridge_account::stored_user(db)?.map(|user| user.id).ok_or_else(|| invalid(SIGN_IN))
}

/// Where the block comes from: the artifact's last reading on this Mac.
pub trait Blocks {
    fn block(&self, artifact_id: &str, block_id: &str) -> Option<PublishedAppBlock>;
}

impl Blocks for BridgeCore {
    fn block(&self, artifact_id: &str, block_id: &str) -> Option<PublishedAppBlock> {
        self.sync.readings.app(artifact_id, block_id)
    }
}

/// The block named, checked against the hash the caller expects and its own fields.
fn current(blocks: &dyn Blocks, artifact_id: &str, block_id: &str, block_content_hash: &str) -> Result<PublishedAppBlock, BridgeError> {
    let block = blocks.block(artifact_id, block_id).ok_or_else(|| invalid(UNKNOWN))?;
    if block.block_content_hash != block_content_hash || hash_of(&block) != block.block_content_hash {
        return Err(invalid(CHANGED));
    }
    // Checked when the reading listed it; checked again before anything runs.
    super::published::validate_published(&block).map_err(|_| invalid(UNKNOWN))?;
    Ok(block)
}

fn wire(connection: &Connection) -> PersonalAppConnection {
    PersonalAppConnection { harness: connection.harness.clone(), account: connection.account.clone(), cwd: connection.cwd.clone(), server: connection.server.clone() }
}

fn of_wire(connection: &PersonalAppConnection) -> Connection {
    Connection { harness: connection.harness.clone(), account: connection.account.clone(), cwd: connection.cwd.clone(), server: connection.server.clone() }
}

/// The reader's own connections to try for `server`: their user-wide Claude
/// Code and Codex logins, and OpenCode when they turned it on for apps.
pub fn candidates(opencode: bool, server: &str) -> Vec<Connection> {
    let mut harnesses = vec!["claude", "codex"];
    if opencode {
        harnesses.push("opencode");
    }
    harnesses.into_iter().map(|harness| Connection { harness: harness.into(), account: None, cwd: None, server: server.into() }).collect()
}

/// Which of the reader's connections has `server` connected now.
pub trait Connections {
    fn connected(&self, server: &str) -> Result<Vec<Connection>, BridgeError>;
}

/// Asks each candidate's agent for its inventory, waiting for a Codex server
/// that is still starting as `router::choose` does.
pub struct Live<'a>(pub &'a Arc<BridgeCore>);

impl Connections for Live<'_> {
    fn connected(&self, server: &str) -> Result<Vec<Connection>, BridgeError> {
        let opencode = router::opencode_allowed(&*self.0.try_db()?);
        Ok(connected_among(candidates(opencode, server), |candidate| router::settled_inventory(self.0, Caller::Surface, candidate)))
    }
}

/// The candidates whose (settled) inventory says the server is connected.
pub(crate) fn connected_among(candidates: Vec<Connection>, mut inventory: impl FnMut(&Connection) -> Result<Value, BridgeError>) -> Vec<Connection> {
    candidates.into_iter().filter(|candidate| inventory(candidate).is_ok_and(|answer| answer["status"] == "connected")).collect()
}

fn approval(db: &Db, person_id: &str, artifact_id: &str, block_id: &str, content_hash: &str) -> Result<Option<Connection>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT harness, account, cwd, server FROM artifact_app_approvals WHERE person_id=?1 AND artifact_id=?2 AND block_id=?3 AND content_hash=?4",
            params![person_id, artifact_id, block_id, content_hash],
            |row| Ok(Connection { harness: row.get(0)?, account: row.get(1)?, cwd: row.get(2)?, server: row.get(3)? }),
        )
        .optional()?)
}

/// A fresh open for an approved block, replacing the block's earlier one and
/// any write waiting on it.
fn open(db: &Db, person_id: &str, artifact_id: &str, block: &PublishedAppBlock, connection: &Connection) -> Result<String, BridgeError> {
    let open_id = uuid::Uuid::new_v4().to_string();
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM artifact_app_write_approvals WHERE open_id IN (SELECT open_id FROM artifact_app_opens WHERE artifact_id=?1 AND block_id=?2)",
        params![artifact_id, block.block_id],
    )?;
    tx.execute("DELETE FROM artifact_app_opens WHERE artifact_id=?1 AND block_id=?2", params![artifact_id, block.block_id])?;
    tx.execute(
        "INSERT INTO artifact_app_opens(open_id, person_id, artifact_id, block_id, content_hash, block, harness, account, cwd, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            open_id,
            person_id,
            artifact_id,
            block.block_id,
            block.block_content_hash,
            serde_json::to_string(block).map_err(|_| invalid(CHANGED))?,
            connection.harness,
            connection.account,
            connection.cwd,
            Utc::now().to_rfc3339()
        ],
    )?;
    tx.commit()?;
    Ok(open_id)
}

/// `artifacts/get_artifact_app_connection`.
///
/// An approval counts only while its connection is still one of the
/// reader's connected ones (OpenCode included only while it is allowed);
/// otherwise the reader picks again from what they have now. `ask` lists the
/// connections even when one is approved, so the reader can switch.
///
/// `db` is taken only for the moment each statement needs it: asking the
/// reader's agents which of them has the server connected takes the
/// database lock itself (and can start a runtime), so it never runs under it.
pub fn get_connection<G, D>(db: &G, blocks: &dyn Blocks, connections: &dyn Connections, p: &GetArtifactAppConnectionParams) -> Result<ArtifactAppConnection, BridgeError>
where
    G: Fn() -> Result<D, BridgeError>,
    D: std::ops::Deref<Target = Db>,
{
    let block = current(blocks, &p.artifact_id, &p.block_id, &p.block_content_hash)?;
    let (person_id, approved) = {
        let db = db()?;
        let person_id = person(&db)?;
        let approved = approval(&db, &person_id, &p.artifact_id, &p.block_id, &block.block_content_hash)?;
        (person_id, approved)
    };
    let found = connections.connected(&block.server)?;
    if let Some(connection) = approved.filter(|connection| p.ask != Some(true) && found.contains(connection)) {
        let open_id = open(&*db()?, &person_id, &p.artifact_id, &block, &connection)?;
        return Ok(ArtifactAppConnection::Approved { open_id, connection: wire(&connection) });
    }
    if found.is_empty() {
        return Ok(ArtifactAppConnection::NotConnected { server: block.server });
    }
    Ok(ArtifactAppConnection::NeedsApproval { connections: found.iter().map(wire).collect() })
}

/// `artifacts/approve_artifact_app_connection`: the reader agrees to this
/// exact block through one of their own connections. The block and the
/// chosen server are checked before any agent is asked anything, and the
/// agents are asked with no database lock held.
pub fn approve<G, D>(db: &G, blocks: &dyn Blocks, connections: &dyn Connections, p: &ApproveArtifactAppConnectionParams) -> Result<ApproveArtifactAppConnectionResult, BridgeError>
where
    G: Fn() -> Result<D, BridgeError>,
    D: std::ops::Deref<Target = Db>,
{
    let block = current(blocks, &p.artifact_id, &p.block_id, &p.block_content_hash)?;
    let chosen = of_wire(&p.connection);
    if chosen.server != block.server || !connections.connected(&block.server)?.contains(&chosen) {
        return Err(invalid(NOT_YOURS));
    }
    let db = db()?;
    let person_id = person(&db)?;
    db.execute(
        "INSERT INTO artifact_app_approvals(person_id, artifact_id, block_id, content_hash, harness, account, cwd, server, approved_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
         ON CONFLICT(person_id, artifact_id, block_id, content_hash) DO UPDATE SET harness=excluded.harness, account=excluded.account, cwd=excluded.cwd, server=excluded.server, approved_at=excluded.approved_at",
        params![person_id, p.artifact_id, p.block_id, block.block_content_hash, chosen.harness, chosen.account, chosen.cwd, chosen.server, Utc::now().to_rfc3339()],
    )?;
    let open_id = open(&db, &person_id, &p.artifact_id, &block, &chosen)?;
    Ok(ApproveArtifactAppConnectionResult { open_id, connection: wire(&chosen) })
}

struct Opened {
    artifact_id: String,
    block: PublishedAppBlock,
    connection: Connection,
}

/// The open, made by whoever is signed in now, its block re-verified and
/// still approved by them through the same connection.
fn load(db: &Db, open_id: &str, content_hash: &str) -> Result<Opened, BridgeError> {
    let person_id = person(db)?;
    let row: Option<(String, String, String, String, Option<String>, Option<String>)> = db
        .query_row(
            "SELECT artifact_id, block_id, block, harness, account, cwd FROM artifact_app_opens WHERE open_id=?1 AND content_hash=?2 AND person_id=?3",
            params![open_id, content_hash, person_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
        )
        .optional()?;
    let (artifact_id, block_id, block, harness, account, cwd) = row.ok_or_else(|| invalid("This app is unavailable here"))?;
    let block: PublishedAppBlock = serde_json::from_str(&block).map_err(|_| invalid("This app is unavailable here"))?;
    if block.block_id != block_id || block.block_content_hash != content_hash || hash_of(&block) != content_hash {
        return Err(invalid(CHANGED));
    }
    let connection = Connection { harness, account, cwd, server: block.server.clone() };
    if approval(db, &person_id, &artifact_id, &block_id, content_hash)?.as_ref() != Some(&connection) {
        return Err(invalid("This app is no longer approved here"));
    }
    Ok(Opened { artifact_id, block, connection })
}

/// How a call reaches the tool. Live calls go through the router; tests stand in.
pub trait Runner {
    fn read(&self, connection: &Connection, tool: &str, arguments: &Value) -> Result<Value, BridgeError>;
    /// Runs one approved write. `Ok` with whether sending began, beside its result.
    fn write(&self, connection: &Connection, tool: &str, arguments: &Value) -> (Result<Value, BridgeError>, bool);
}

impl Runner for Live<'_> {
    fn read(&self, connection: &Connection, tool: &str, arguments: &Value) -> Result<Value, BridgeError> {
        router::read(self.0, Caller::Surface, connection, tool, arguments)
    }

    fn write(&self, connection: &Connection, tool: &str, arguments: &Value) -> (Result<Value, BridgeError>, bool) {
        let dispatch = super::control::Dispatch::default();
        let result = router::write(self.0, Caller::Surface, connection, tool, arguments, &dispatch);
        (result, dispatch.began())
    }
}

/// `artifacts/call_artifact_app_tool`.
pub fn call(core: &Arc<BridgeCore>, p: &CallArtifactAppToolParams) -> Result<PersonalAppCallResult, BridgeError> {
    let db = || core.try_db();
    call_with(&db, &Live(core), p, Utc::now(), &|opened, tool, outcome, started| record(core, opened, tool, outcome, started))
}

type Ledger<'a> = dyn Fn(&OpenedRef<'_>, &str, Outcome, Instant) + 'a;

/// What the ledger may know about a call: never its arguments or result.
pub struct OpenedRef<'a> {
    pub artifact_id: &'a str,
    pub block_id: &'a str,
    pub kind: &'a str,
}

pub(crate) fn call_with<G, D>(db: &G, runner: &dyn Runner, p: &CallArtifactAppToolParams, now: DateTime<Utc>, ledger: &Ledger<'_>) -> Result<PersonalAppCallResult, BridgeError>
where
    G: Fn() -> Result<D, BridgeError>,
    D: std::ops::Deref<Target = Db>,
{
    let opened = load(&*db()?, &p.open_id, &p.block_content_hash)?;
    let started = Instant::now();
    let note = |kind: &str, outcome: Outcome| ledger(&OpenedRef { artifact_id: &opened.artifact_id, block_id: &opened.block.block_id, kind }, &p.tool, outcome, started);
    if opened.block.reads.contains(&p.tool) {
        check_arguments(&p.arguments)?;
        let result = runner.read(&opened.connection, &p.tool, &p.arguments);
        note("read", Outcome::of(&result, false));
        return result.map(|result| PersonalAppCallResult::Result { result });
    }
    if !opened.block.writes.contains(&p.tool) {
        note("refused", Outcome::Failed);
        return Err(invalid("This tool is not part of the app"));
    }
    match &p.approval_token {
        None => {
            check_arguments(&p.arguments)?;
            let canonical = crate::mcp_apps::canonical_json(&p.arguments);
            let token = uuid::Uuid::new_v4().to_string();
            let db = db()?;
            let tx = db.unchecked_transaction()?;
            tx.execute("DELETE FROM artifact_app_write_approvals WHERE open_id=?1", [&p.open_id])?;
            tx.execute(
                "INSERT INTO artifact_app_write_approvals(token, open_id, tool, arguments, digest, created_at) VALUES(?1,?2,?3,?4,?5,?6)",
                params![token, p.open_id, p.tool, canonical, digest(&canonical), now.to_rfc3339()],
            )?;
            tx.commit()?;
            Ok(PersonalAppCallResult::ApprovalRequired {
                token,
                harness: opened.connection.harness.clone(),
                account: opened.connection.account.clone(),
                cwd: opened.connection.cwd.clone(),
                server: opened.connection.server.clone(),
                tool: p.tool.clone(),
                arguments_json: canonical,
            })
        }
        Some(token) => {
            let arguments = claim(&*db()?, p, token, now)?;
            let (result, began) = runner.write(&opened.connection, &p.tool, &arguments);
            let outcome = Outcome::of(&result, began);
            note("write", outcome);
            match result {
                Ok(result) => Ok(PersonalAppCallResult::Result { result }),
                Err(error) if outcome == Outcome::Unknown => Err(invalid(format!("Bridge could not confirm whether this was sent: {error}"))),
                Err(error) => Err(error),
            }
        }
    }
}

/// Use a write's token once: this open's, this tool's, fresh, and holding
/// arguments that still hash to their digest.
fn claim(db: &Db, p: &CallArtifactAppToolParams, token: &str, now: DateTime<Utc>) -> Result<Value, BridgeError> {
    let tx = db.unchecked_transaction()?;
    let row: Option<(String, String, String, String)> = tx
        .query_row(
            "SELECT tool, arguments, digest, created_at FROM artifact_app_write_approvals WHERE token=?1 AND open_id=?2",
            params![token, p.open_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    tx.execute("DELETE FROM artifact_app_write_approvals WHERE token=?1", [token])?;
    tx.commit()?;
    let (tool, arguments, stored, created) = row.ok_or_else(|| invalid("This approval was already used or no longer exists"))?;
    let created = DateTime::parse_from_rfc3339(&created).map_err(|_| invalid("This approval is unreadable"))?.with_timezone(&Utc);
    if now - created > Duration::seconds(APPROVAL_TTL_SECS) {
        return Err(invalid("This approval expired; try the action again"));
    }
    if tool != p.tool || digest(&arguments) != stored {
        return Err(invalid("This approval does not match the call"));
    }
    serde_json::from_str(&arguments).map_err(|_| invalid("This approval is unreadable"))
}

fn record(core: &Arc<BridgeCore>, opened: &OpenedRef<'_>, tool: &str, outcome: Outcome, started: Instant) {
    let body = json!({
        "artifactId": opened.artifact_id,
        "blockId": opened.block_id,
        "tool": tool,
        "outcome": outcome.as_str(),
        "ok": outcome == Outcome::Confirmed,
        "elapsedMs": u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
    });
    let recorded = core.try_db().and_then(|db| crate::store::event(&db, "artifact_app", &format!("artifact_app.call.{}", opened.kind), opened.artifact_id, &body.to_string()));
    if let Err(error) = recorded {
        crate::diagnostics::record(&format!("artifact app ledger: a call was not recorded: {error}"));
    }
}

#[cfg(test)]
mod tests;
