//! Effective records: what applies to a person when their organization, their
//! teams and they themselves each hold records of the same collection.
//!
//! Resolved on the device (rule 6 of the Bridge Cloud epic), in the order
//! organization, then team, then personal. On the same collection and record
//! id the more specific level wins, except that a locked record holds against
//! every level below it: a team or a person can neither override nor hide a
//! rule their organization locked. Between two teams, which are equally
//! specific, the later `updated_at` wins, then the owner id, so the answer
//! never depends on the order records were read in.

use super::store::{self, SharedRecord};
use crate::BridgeError;
use rusqlite::Connection;
use std::collections::BTreeMap;

/// How specific a record is. Ordered from least to most specific.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Org,
    Team,
    Person,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LayeredRecord {
    pub level: Level,
    pub owner_id: String,
    pub collection: String,
    pub record_id: String,
    pub scope_key: String,
    pub locked: bool,
    pub payload: serde_json::Value,
    pub updated_at: String,
}

impl LayeredRecord {
    fn from_shared(record: SharedRecord) -> Option<Self> {
        let level = match record.owner_kind.as_str() {
            "org" => Level::Org,
            "team" => Level::Team,
            _ => return None,
        };
        Some(Self {
            level,
            owner_id: record.owner_id,
            collection: record.collection,
            record_id: record.record_id,
            scope_key: record.scope_key,
            locked: record.locked,
            payload: record.payload,
            updated_at: record.updated_at,
        })
    }
}

/// The records that apply, organization first, then team, then personal,
/// each level in collection and record id order. One record per collection
/// and id.
pub fn resolve(records: Vec<LayeredRecord>) -> Vec<LayeredRecord> {
    let mut by_specificity = records;
    by_specificity.sort_by(|a, b| (a.level, &a.updated_at, &a.owner_id).cmp(&(b.level, &b.updated_at, &b.owner_id)));
    let mut winners: BTreeMap<(String, String), LayeredRecord> = BTreeMap::new();
    for record in by_specificity {
        let key = (record.collection.clone(), record.record_id.clone());
        if winners.get(&key).is_some_and(|held| held.locked && held.level < record.level) {
            continue;
        }
        winners.insert(key, record);
    }
    let mut effective: Vec<LayeredRecord> = winners.into_values().collect();
    effective.sort_by(|a, b| (a.level, &a.collection, &a.record_id).cmp(&(b.level, &b.collection, &b.record_id)));
    effective
}

/// The effective records of one collection for a person: what their team and
/// organization owners hold on this install, resolved with `personal`, their
/// own records, which the collection reads from its own store.
pub fn effective(db: &Connection, person_id: &str, collection: &str, personal: Vec<LayeredRecord>) -> Result<Vec<LayeredRecord>, BridgeError> {
    let shared = store::shared_records(db, person_id, collection)?.into_iter().filter_map(LayeredRecord::from_shared);
    Ok(resolve(shared.chain(personal).collect()))
}
