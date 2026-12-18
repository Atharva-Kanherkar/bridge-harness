use crate::runtime::BridgeCore;
use crate::BridgeError;
use rusqlite::{Connection, Transaction};

#[derive(Debug, Clone, PartialEq)]
pub struct LocalChange {
    pub record_id: String,
    pub scope_key: String,
    pub payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalRefusal {
    pub record_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct LocalChanges {
    pub changes: Vec<LocalChange>,
    pub refused: Vec<LocalRefusal>,
    pub watermark: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct PulledRecord<'a> {
    pub record_id: &'a str,
    pub scope_key: &'a str,
    pub schema_version: u32,
    pub rev: u64,
    pub payload: &'a serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Applied {
    Done,
    Refused(String),
    Deferred(String),
}

pub trait Collection: Send + Sync {
    fn name(&self) -> &'static str;
    fn schema_version(&self) -> u32;
    fn records(&self) -> bool {
        true
    }
    fn changes_since(&self, db: &Connection, watermark: Option<&str>) -> Result<LocalChanges, BridgeError>;
    fn apply_record(&self, tx: &Transaction<'_>, record: &PulledRecord<'_>) -> Result<Applied, BridgeError>;
    fn apply_tombstone(&self, tx: &Transaction<'_>, record_id: &str) -> Result<Applied, BridgeError>;
    fn applied(&self, _core: &BridgeCore) {}
}

pub fn valid_collection_name(name: &str) -> bool {
    let mut chars = name.chars();
    (2..=32).contains(&name.len())
        && chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
}

pub fn valid_record_id(id: &str) -> bool {
    let mut chars = id.chars();
    (1..=128).contains(&id.len())
        && chars.next().is_some_and(|first| first.is_ascii_alphanumeric())
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-'))
}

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
