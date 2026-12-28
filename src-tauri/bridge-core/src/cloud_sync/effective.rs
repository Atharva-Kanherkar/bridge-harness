//! Effective records: what applies to a person when their organization, their
//! teams (including 1-level nested child teams) and they themselves each hold
//! records of the same collection.
//!
//! Resolved on the device (rule 6 of the Bridge Cloud epic), in the order
//! organization, then parent team (`team_depth = 0`), then child team
//! (`team_depth = 1`), then personal. On the same collection and record id the
//! more specific level wins within the same scope, except that a locked record holds against every
//! level below it: a child team or a person can neither override nor hide a
//! rule a higher level locked. Between two sibling teams, which are equally
//! specific, the later `updated_at` wins, then the owner id, so the answer
//! never depends on the order records were read in.

use super::store::{self, CloudOwnerRow, SharedRecord};
use crate::BridgeError;
use bridge_protocol::messages::{MemoryRecord, ACCOUNT_MEMORY_SCOPE, TASTE_LAYER, TASTE_RULE_KINDS};
use rusqlite::Connection;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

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
    /// Within `Level::Team`: `0` for a top-level team (parent is the org owner),
    /// `1` for a child team nested inside another team. Always `0` for `Org` and `Person`.
    pub team_depth: u8,
    pub owner_id: String,
    pub collection: String,
    pub record_id: String,
    pub scope_key: String,
    pub locked: bool,
    pub payload: Value,
    pub updated_at: String,
}

impl LayeredRecord {
    fn from_shared(record: SharedRecord, owners: &HashMap<String, CloudOwnerRow>) -> Option<Self> {
        let level = match record.owner_kind.as_str() {
            "org" => Level::Org,
            "team" => Level::Team,
            _ => return None,
        };
        let team_depth = if level == Level::Team {
            owner_team_depth(&record.owner_id, owners)
        } else {
            0
        };
        Some(Self {
            level,
            team_depth,
            owner_id: record.owner_id,
            collection: record.collection,
            record_id: record.record_id,
            scope_key: cloud_scope_from_local(&record.scope_key),
            locked: record.locked,
            payload: record.payload,
            updated_at: record.updated_at,
        })
    }
}

/// Depth of a team inside its organization: `0` when its parent is the org owner
/// (or unknown), `1` when its parent is another team.
fn owner_team_depth(owner_id: &str, owners: &HashMap<String, CloudOwnerRow>) -> u8 {
    let Some(owner) = owners.get(owner_id) else {
        return 0;
    };
    let Some(parent_id) = owner.parent_owner_id.as_deref() else {
        return 0;
    };
    if let Some(parent) = owners.get(parent_id) {
        return u8::from(parent.kind == "team");
    }
    // A member can belong directly to a child while its parent is absent
    // from /me. Their organization is always present for a live membership.
    u8::from(owner.org_id.is_some() && owners.values().any(|org| {
        org.kind == "org" && org.org_id == owner.org_id && org.owner_id != parent_id
    }))
}

/// The records that apply, organization first, then parent team, then child
/// team, then personal, each level in collection and record id order. One
/// record per collection, scope and id.
pub fn resolve(records: Vec<LayeredRecord>) -> Vec<LayeredRecord> {
    let mut by_specificity = records;
    by_specificity.sort_by(|a, b| {
        (a.level, a.team_depth, &a.updated_at, &a.owner_id).cmp(&(b.level, b.team_depth, &b.updated_at, &b.owner_id))
    });
    let mut winners: BTreeMap<(String, String, String), LayeredRecord> = BTreeMap::new();
    for record in by_specificity {
        let key = (record.collection.clone(), record.scope_key.clone(), record.record_id.clone());
        if winners
            .get(&key)
            .is_some_and(|held| held.locked && (held.level, held.team_depth) < (record.level, record.team_depth))
        {
            continue;
        }
        winners.insert(key, record);
    }
    let mut effective: Vec<LayeredRecord> = winners.into_values().collect();
    effective.sort_by(|a, b| {
        (a.level, a.team_depth, &a.collection, &a.record_id).cmp(&(b.level, b.team_depth, &b.collection, &b.record_id))
    });
    effective
}

/// The effective records of one collection for a person: what their team and
/// organization owners hold on this install, resolved with `personal`, their
/// own records, which the collection reads from its own store.
pub fn effective(db: &Connection, person_id: &str, collection: &str, personal: Vec<LayeredRecord>) -> Result<Vec<LayeredRecord>, BridgeError> {
    let owners: HashMap<String, CloudOwnerRow> = store::list_owners(db, person_id)?
        .into_iter()
        .map(|owner| (owner.owner_id.clone(), owner))
        .collect();
    let shared = store::shared_records(db, person_id, collection)?
        .into_iter()
        .filter_map(|record| LayeredRecord::from_shared(record, &owners));
    Ok(resolve(shared.chain(personal).collect()))
}

fn local_scope_from_cloud(cloud_scope: &str) -> Option<String> {
    if cloud_scope == "account" || cloud_scope == ACCOUNT_MEMORY_SCOPE {
        return Some(ACCOUNT_MEMORY_SCOPE.to_string());
    }
    if cloud_scope.starts_with("project:") {
        return crate::memory_ledger::parse_scope_key(cloud_scope).ok();
    }
    None
}

fn cloud_scope_from_local(local_scope: &str) -> String {
    if local_scope == ACCOUNT_MEMORY_SCOPE {
        "account".to_string()
    } else {
        local_scope.to_string()
    }
}

fn shared_taste_fields(record: &LayeredRecord) -> Option<(&str, &str, &str)> {
    if record.record_id.ends_with(super::taste_rules::TRUST) {
        return None;
    }
    let body = record.payload.get("body")?.as_str()?.trim();
    let kind = record.payload.get("kind")?.as_str()?;
    let status = record.payload.get("status")?.as_str()?;
    if body.is_empty() || !TASTE_RULE_KINDS.contains(&kind) {
        return None;
    }
    Some((body, kind, status))
}

/// Parse a shared `taste_rule` record from `sync_shared_records` into a `MemoryRecord`
/// with visibility, owner metadata, lock state, and read-only status populated.
fn shared_taste_to_memory_record(
    db: &Connection,
    person_id: &str,
    record: &LayeredRecord,
    owners: &HashMap<String, CloudOwnerRow>,
    status_filter: Option<&str>,
) -> Result<Option<MemoryRecord>, BridgeError> {
    let Some((body, kind, status)) = shared_taste_fields(record) else { return Ok(None) };
    if status != status_filter.unwrap_or("active") {
        return Ok(None);
    }
    let obj = &record.payload;
    let Some(scope_key) = local_scope_from_cloud(&record.scope_key) else {
        return Ok(None);
    };
    let path_globs = obj.get("path_globs").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect::<Vec<String>>()
    });
    let visibility = match record.level {
        Level::Org => "org",
        Level::Team => "team",
        Level::Person => "private",
    };
    let provenance = obj
        .get("provenance")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| if record.level == Level::Org { "org_rule".into() } else { "team_rule".into() });
    let created_at = obj
        .get("created_at")
        .and_then(Value::as_str)
        .unwrap_or(&record.updated_at)
        .to_string();
    let valid_from = obj
        .get("valid_from")
        .and_then(Value::as_str)
        .unwrap_or(&created_at)
        .to_string();
    let valid_to = obj.get("valid_to").and_then(Value::as_str).map(str::to_owned);
    let pinned = obj.get("pinned").and_then(Value::as_bool).unwrap_or(false);
    let paused_reason = obj.get("paused_reason").and_then(Value::as_str).map(str::to_owned);
    let supersedes = obj.get("supersedes").and_then(Value::as_str).map(str::to_owned);
    let owner_name = owners.get(&record.owner_id).map(|o| o.name.clone());
    let read_only = record.locked || !store::can_write_owner(db, person_id, &record.owner_id)?;

    Ok(Some(MemoryRecord {
        id: record.record_id.clone(),
        scope_key,
        kind: kind.into(),
        body: body.to_string(),
        provenance,
        status: status.into(),
        source_session_id: None,
        confidence_bps: None,
        rationale: None,
        supersedes,
        valid_from,
        valid_to,
        expires_at: None,
        conflict_group: None,
        created_at,
        updated_at: record.updated_at.clone(),
        layer: TASTE_LAYER.to_string(),
        path_globs,
        outcome_score: 0.0,
        evidence_count: 0,
        pinned,
        paused_reason,
        visibility: visibility.to_string(),
        cloud_owner_id: Some(record.owner_id.clone()),
        cloud_owner_name: owner_name,
        locked: record.locked,
        read_only,
    }))
}

/// Convert one shared rule for the result of a desktop mutation.
pub(crate) fn shared_taste_result(
    db: &Connection,
    person_id: &str,
    record: &SharedRecord,
    status: &str,
) -> Result<Option<MemoryRecord>, BridgeError> {
    let owners = store::list_owners(db, person_id)?.into_iter()
        .map(|owner| (owner.owner_id.clone(), owner))
        .collect();
    let Some(layered) = LayeredRecord::from_shared(record.clone(), &owners) else { return Ok(None) };
    shared_taste_to_memory_record(db, person_id, &layered, &owners, Some(status))
}

/// Effective taste rules for the currently signed-in person, combining their
/// local `personal` rules with organization and team rules in `sync_shared_records`.
/// When signed out, returns `personal` unchanged.
pub fn effective_taste_rules(
    db: &Connection,
    personal: Vec<MemoryRecord>,
    status_filter: Option<&str>,
) -> Result<Vec<MemoryRecord>, BridgeError> {
    let Some(user) = crate::bridge_account::stored_user(db)? else {
        return crate::cloud_pack::with_team(db, personal, status_filter);
    };
    let owners: HashMap<String, CloudOwnerRow> = store::list_owners(db, &user.id)?
        .into_iter()
        .map(|owner| (owner.owner_id.clone(), owner))
        .collect();
    // A collection the managing company holds off the person's own owner is
    // switched off on purpose, yet what the company shares in it still
    // arrives and still applies.
    let held = store::held_collections(db, &user.id, [super::taste_rules::NAME])?.0;
    if !store::collection_enabled(db, &user.id, super::taste_rules::NAME)?
        && !held.contains(super::taste_rules::NAME)
    {
        return Ok(personal);
    }
    let shared_rows = store::shared_records(db, &user.id, super::taste_rules::NAME)?;
    if shared_rows.is_empty() {
        return Ok(personal);
    }

    let wanted = status_filter.map(str::trim).filter(|status| !status.is_empty()).unwrap_or("active");
    let other = match wanted {
        "active" => Some("paused"),
        "paused" => Some("active"),
        _ => None,
    };
    let overrides = match other {
        Some(status) => crate::memory_ledger::list_taste(db, Some(status))?,
        None => Vec::new(),
    };
    let mut personal_by_id: HashMap<String, MemoryRecord> = HashMap::with_capacity(personal.len());
    let mut layered: Vec<LayeredRecord> = shared_rows
        .into_iter()
        .filter_map(|record| LayeredRecord::from_shared(record, &owners))
        .filter(|record| shared_taste_fields(record).is_some())
        .collect();

    for rule in personal.into_iter().chain(overrides) {
        layered.push(LayeredRecord {
            level: Level::Person,
            team_depth: 0,
            owner_id: format!("person:{}", user.id),
            collection: super::taste_rules::NAME.to_string(),
            record_id: rule.id.clone(),
            scope_key: cloud_scope_from_local(&rule.scope_key),
            locked: false,
            payload: Value::Null,
            updated_at: rule.updated_at.clone(),
        });
        if rule.status == wanted {
            personal_by_id.insert(rule.id.clone(), rule);
        }
    }

    let resolved = resolve(layered);
    let mut out = Vec::with_capacity(resolved.len());
    for record in resolved {
        if record.level == Level::Person {
            if let Some(local) = personal_by_id.remove(&record.record_id) {
                out.push(local);
            }
        } else if let Some(shared) = shared_taste_to_memory_record(db, &user.id, &record, &owners, Some(wanted))? {
            out.push(shared);
        }
    }
    Ok(out)
}

/// One effective `account:local` memory candidate for prompt-packet injection.
#[derive(Debug, Clone)]
pub struct EffectiveMemory {
    pub id: String,
    pub body: String,
    pub kind: String,
    pub provenance: String,
    pub confidence_bps: Option<i64>,
    pub conflict_group: Option<String>,
    pub updated_at: String,
}

/// Effective `account:local` memories combining personal rows with organization
/// and team `memory` records in `sync_shared_records`. Signed-out callers get
/// `personal` unchanged.
pub fn effective_account_memories(
    db: &Connection,
    personal: Vec<EffectiveMemory>,
) -> Result<Vec<EffectiveMemory>, BridgeError> {
    let Some(user) = crate::bridge_account::stored_user(db)? else {
        return Ok(personal);
    };
    if !store::collection_enabled(db, &user.id, super::memory::NAME)? {
        return Ok(personal);
    }
    let shared_rows = store::shared_records(db, &user.id, super::memory::NAME)?;
    if shared_rows.is_empty() {
        return Ok(personal);
    }
    let owners: HashMap<String, CloudOwnerRow> = store::list_owners(db, &user.id)?
        .into_iter()
        .map(|owner| (owner.owner_id.clone(), owner))
        .collect();

    let mut personal_by_id: HashMap<String, EffectiveMemory> = HashMap::with_capacity(personal.len());
    let mut layered: Vec<LayeredRecord> = shared_rows
        .into_iter()
        .filter_map(|record| LayeredRecord::from_shared(record, &owners))
        .collect();

    for row in personal {
        layered.push(LayeredRecord {
            level: Level::Person,
            team_depth: 0,
            owner_id: format!("person:{}", user.id),
            collection: super::memory::NAME.to_string(),
            record_id: row.id.clone(),
            scope_key: "account".to_string(),
            locked: false,
            payload: Value::Null,
            updated_at: row.updated_at.clone(),
        });
        personal_by_id.insert(row.id.clone(), row);
    }

    let resolved = resolve(layered);
    let mut out = Vec::with_capacity(resolved.len());
    for record in resolved {
        if record.level == Level::Person {
            if let Some(local) = personal_by_id.remove(&record.record_id) {
                out.push(local);
            }
            continue;
        }
        if record.scope_key != "account" && record.scope_key != ACCOUNT_MEMORY_SCOPE {
            continue;
        }
        let Some(obj) = record.payload.as_object() else {
            continue;
        };
        if obj.get("status").and_then(Value::as_str).unwrap_or("active") != "active" {
            continue;
        }
        let Some(body) = obj.get("body").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let kind = obj
            .get("kind")
            .and_then(Value::as_str)
            .filter(|k| matches!(*k, "preference" | "fact" | "decision" | "constraint"))
            .unwrap_or(if record.locked { "constraint" } else { "preference" })
            .to_string();
        let provenance = obj
            .get("provenance")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| if record.level == Level::Org { "org_policy".into() } else { "team_shared".into() });
        let conflict_group = obj.get("conflict_group").and_then(Value::as_str).map(str::to_owned);
        out.push(EffectiveMemory {
            id: record.record_id,
            body: body.to_string(),
            kind,
            provenance,
            confidence_bps: None,
            conflict_group,
            updated_at: record.updated_at,
        });
    }
    Ok(out)
}
