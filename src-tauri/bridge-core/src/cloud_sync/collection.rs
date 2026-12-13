//! What a synced kind of record looks like to the engine. Later slices
//! implement this for settings and taste rules; the engine never learns what
//! a payload means.

use crate::runtime::BridgeCore;
use crate::BridgeError;
use rusqlite::{Connection, Transaction};

/// One change made on this device.
#[derive(Debug, Clone, PartialEq)]
pub struct LocalChange {
    pub record_id: String,
    /// `account` or `project:{owner}/{repo}`.
    pub scope_key: String,
    /// The record as JSON, or `None` for a delete.
    pub payload: Option<serde_json::Value>,
}

/// A local record a collection refused to queue, with a plain-word reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalRefusal {
    pub record_id: String,
    pub reason: String,
}

/// What `changes_since` found, and where to start next time.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LocalChanges {
    pub changes: Vec<LocalChange>,
    /// Local records refused before queueing (for example a workflow naming a
    /// local path or project), kept in `sync_local_refusals` with their reason.
    pub refused: Vec<LocalRefusal>,
    /// Opaque to the engine; handed back on the next call. `None` keeps the
    /// previous watermark.
    pub watermark: Option<String>,
}

/// A record another device wrote, as the cloud returned it.
#[derive(Debug, Clone, Copy)]
pub struct PulledRecord<'a> {
    pub record_id: &'a str,
    pub scope_key: &'a str,
    /// The version the writing device used. A collection decides what to do
    /// with one newer than its own.
    pub schema_version: u32,
    pub rev: u64,
    pub payload: &'a serde_json::Value,
}

/// What became of a pulled record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Applied {
    /// Written, or nothing to write (a key this build does not know).
    Done,
    /// Not written: this build cannot use it. The reason, in plain words,
    /// becomes the collection's error; the rest of the page still applies and
    /// the cursor moves on so only its next version is fetched.
    Refused(String),
    /// Not written yet because of a temporary local condition (such as a full
    /// scope budget). The rest of the page still applies and the reason stays
    /// visible as the collection's error, while this collection's cursor stops
    /// before this record so later passes retry it once space opens.
    Deferred(String),
}

pub trait Collection: Send + Sync {
    /// Matches `^[a-z][a-z0-9_]{1,31}$`, the cloud's rule.
    fn name(&self) -> &'static str;
    fn schema_version(&self) -> u32;
    /// Whether this collection travels as records through the outbox. Notes
    /// do not: their pages go through their own rooms (`cloud_sync::notes`).
    fn records(&self) -> bool {
        true
    }
    /// Every change made on this device after `watermark` (`None`: every
    /// record there is). Changes the engine itself applied may be included:
    /// the engine drops a change that equals what it last synced.
    fn changes_since(&self, db: &Connection, watermark: Option<&str>) -> Result<LocalChanges, BridgeError>;
    /// Write a pulled record locally. Runs inside the transaction that also
    /// advances the cursor, so an error undoes both; a record this build
    /// cannot use is `Applied::Refused` instead, which does not.
    fn apply_record(&self, tx: &Transaction<'_>, record: &PulledRecord<'_>) -> Result<Applied, BridgeError>;
    fn apply_tombstone(&self, tx: &Transaction<'_>, record_id: &str) -> Result<Applied, BridgeError>;
    /// After a page that wrote this collection's records committed: tell
    /// clients what to read again. Runs without the database lock held.
    fn applied(&self, _core: &BridgeCore) {}
}

/// The cloud's collection name rule.
pub fn valid_collection_name(name: &str) -> bool {
    let mut chars = name.chars();
    (2..=32).contains(&name.len())
        && chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
}

/// The cloud's record id rule: `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`.
pub fn valid_record_id(id: &str) -> bool {
    let mut chars = id.chars();
    (1..=128).contains(&id.len())
        && chars.next().is_some_and(|first| first.is_ascii_alphanumeric())
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-'))
}

/// The cloud's scope rule: `account` or `project:{owner}/{repo}`.
pub fn valid_scope_key(scope: &str) -> bool {
    if scope == "account" {
        return true;
    }
    let Some(rest) = scope.strip_prefix("project:") else { return false };
    let mut parts = rest.split('/');
    let (Some(owner), Some(repo), None) = (parts.next(), parts.next(), parts.next()) else { return false };
    [owner, repo].iter().all(|part| {
        !part.is_empty()
            && part.len() <= 100
            && *part != "."
            && *part != ".."
            && part.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    })
}
