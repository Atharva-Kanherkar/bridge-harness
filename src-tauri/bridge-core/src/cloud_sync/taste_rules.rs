//! The `taste_rule` collection: a person's taste rules, so a second Mac
//! reviews with the same taste. A rule travels with what the person decided
//! about it. Its evidence (review findings that quote code), the learner's
//! rationale, the chat it came from and its score stay on the Mac that has
//! them.
//!
//! Each rule is two records. The rule itself (`{id}`) carries the person's
//! decisions: its text, state and pin. Its trust (`{id}:trust`) carries what
//! reviews keep moving on their own, the last confirmation and the evidence
//! count, and merges by taking the later and the larger. Kept apart, a review
//! confirming a rule on one Mac never overwrites a pause made on another.

use super::collection::{valid_record_id, Applied, Collection, LocalChange, LocalChanges, PulledRecord};
use super::store;
use crate::events::CoreEvent;
use crate::memory_ledger::{self, SyncedTasteRule};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::{ACCOUNT_MEMORY_SCOPE, TASTE_LAYER, TASTE_RULE_KINDS};
use rusqlite::{Connection, Transaction};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::Mutex;

pub(crate) const NAME: &str = "taste_rule";
pub(crate) const SCHEMA_VERSION: u32 = 1;
/// The suffix of a rule's trust record id.
pub(crate) const TRUST: &str = ":trust";
/// The cloud's name for the account-wide scope.
const ACCOUNT: &str = "account";
const MAX_GLOBS: usize = 64;
const MAX_GLOB_CHARS: usize = 512;
const MAX_REASON_CHARS: usize = 500;
/// Statuses a rule can travel in. Proposals and rejections stay local.
const STATUSES: [&str; 4] = ["active", "paused", "superseded", "expired"];
const REFUSED: &str = "A taste rule from another device could not be used by this version of Bridge, so it was not applied.";

#[derive(Default)]
pub(crate) struct TasteRules {
    /// Local scopes written by the page being applied, for `applied`.
    touched: Mutex<BTreeSet<String>>,
}

impl TasteRules {
    fn touch(&self, scope_key: &str) {
        self.touched.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(scope_key.to_owned());
    }
}

/// The cloud scope of a local one; `None` for a scope that stays on this Mac
/// (a local workspace).
fn cloud_scope(local: &str) -> Option<String> {
    if local == ACCOUNT_MEMORY_SCOPE {
        Some(ACCOUNT.into())
    } else if local.starts_with("project:") {
        Some(local.to_owned())
    } else {
        None
    }
}

/// The local scope of a cloud one.
fn local_scope(cloud: &str) -> Option<String> {
    if cloud == ACCOUNT {
        return Some(ACCOUNT_MEMORY_SCOPE.into());
    }
    cloud.strip_prefix("project:").and(memory_ledger::parse_scope_key(cloud).ok())
}

/// Whether a rule leaves this Mac, and how: `Some(true)` as records,
/// `Some(false)` as deletes, `None` not at all. A rule that ended travels
/// only if it ever held: a proposal that expired or was merged unreviewed
/// has an empty interval.
fn travels(rule: &SyncedTasteRule) -> Option<bool> {
    match rule.status.as_str() {
        "active" | "paused" => Some(true),
        "superseded" | "expired" => (rule.valid_to.as_deref() != Some(rule.valid_from.as_str())).then_some(true),
        "deleted" => Some(false),
        _ => None,
    }
}

fn rule_payload(rule: &SyncedTasteRule) -> Value {
    json!({
        "kind": rule.kind,
        "body": rule.body,
        "status": rule.status,
        "path_globs": rule.path_globs,
        "provenance": rule.provenance,
        "pinned": rule.pinned,
        "paused_reason": rule.paused_reason,
        "supersedes": rule.supersedes,
        "superseded_by": rule.superseded_by,
        "valid_from": rule.valid_from,
        "valid_to": rule.valid_to,
        "created_at": rule.created_at,
    })
}

/// Read one personal taste rule as its `(cloud_scope, payload)` ready to push
/// to the person's own owner before sharing it with a team. Returns `None` if
/// the record is missing, non-private, workspace-scoped, or not active/paused.
pub(crate) fn shareable_record(db: &Connection, record_id: &str) -> Result<Option<(String, Value)>, BridgeError> {
    let visibility: Option<String> = rusqlite::OptionalExtension::optional(db.query_row(
        "SELECT visibility FROM memory_records WHERE id = ?1 AND layer = 'taste'",
        rusqlite::params![record_id],
        |row| row.get(0),
    ))?;
    if visibility.as_deref() != Some("private") {
        return Ok(None);
    }
    let Some((layer, rule)) = memory_ledger::synced_taste_rule(db, record_id)? else {
        return Ok(None);
    };
    if layer != TASTE_LAYER || !matches!(rule.status.as_str(), "active" | "paused") {
        return Ok(None);
    }
    let Some(scope) = cloud_scope(&rule.scope_key) else {
        return Ok(None);
    };
    Ok(Some((scope, rule_payload(&rule))))
}

fn trust_payload(rule: &SyncedTasteRule) -> Value {
    json!({ "last_confirmed_at": rule.last_confirmed_at, "evidence_count": rule.evidence_count })
}

/// A pulled rule. Fields this build does not know are ignored, so a newer
/// Mac's rule still applies here.
#[derive(Deserialize)]
struct WireRule {
    kind: String,
    body: String,
    status: String,
    #[serde(default)]
    path_globs: Option<Vec<String>>,
    provenance: String,
    #[serde(default)]
    pinned: bool,
    #[serde(default)]
    paused_reason: Option<String>,
    #[serde(default)]
    supersedes: Option<String>,
    #[serde(default)]
    superseded_by: Option<String>,
    valid_from: String,
    #[serde(default)]
    valid_to: Option<String>,
    created_at: String,
}

#[derive(Deserialize)]
struct WireTrust {
    #[serde(default)]
    last_confirmed_at: Option<String>,
    #[serde(default)]
    evidence_count: u32,
}

fn instant(raw: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(raw).is_ok()
}

fn printable(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.chars().count() <= max && !text.chars().any(char::is_control)
}

/// The rule a pulled payload describes, if this build can use it. Its trust
/// fields are left empty: they arrive in their own record.
fn parse_rule(scope_key: &str, payload: &Value) -> Option<SyncedTasteRule> {
    let wire: WireRule = serde_json::from_value(payload.clone()).ok()?;
    let scope_key = local_scope(scope_key)?;
    let body = memory_ledger::require_body(&wire.body).ok()?;
    let ok = TASTE_RULE_KINDS.contains(&wire.kind.as_str())
        && STATUSES.contains(&wire.status.as_str())
        && !wire.provenance.is_empty()
        && wire.provenance.len() <= 40
        && wire.provenance.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'_')
        && wire.path_globs.as_ref().is_none_or(|globs| globs.len() <= MAX_GLOBS && globs.iter().all(|glob| printable(glob, MAX_GLOB_CHARS)))
        && wire.paused_reason.as_deref().is_none_or(|reason| printable(reason, MAX_REASON_CHARS))
        && [wire.supersedes.as_deref(), wire.superseded_by.as_deref()].into_iter().flatten().all(valid_record_id)
        && instant(&wire.valid_from)
        && instant(&wire.created_at)
        && wire.valid_to.as_deref().is_none_or(instant);
    ok.then(|| SyncedTasteRule {
        scope_key,
        kind: wire.kind,
        body,
        status: wire.status,
        path_globs: wire.path_globs,
        provenance: wire.provenance,
        pinned: wire.pinned,
        paused_reason: wire.paused_reason,
        last_confirmed_at: None,
        supersedes: wire.supersedes,
        superseded_by: wire.superseded_by,
        valid_from: wire.valid_from,
        valid_to: wire.valid_to,
        created_at: wire.created_at,
        evidence_count: 0,
    })
}

fn now() -> String {
    store::stamp(chrono::Utc::now())
}

impl TasteRules {
    fn apply_rule(&self, tx: &Transaction<'_>, record_id: &str, scope_key: &str, payload: &Value) -> Result<Applied, BridgeError> {
        let Some(rule) = parse_rule(scope_key, payload) else {
            return Ok(Applied::Refused(REFUSED.into()));
        };
        let at = now();
        if !memory_ledger::apply_synced_taste_rule(tx, record_id, &rule, &at)? {
            return Ok(Applied::Refused(REFUSED.into()));
        }
        // The same rule written on two Macs before either synced becomes one.
        // A local twin that has synced is left alone: both are in the cloud,
        // and folding one here would fight the other Mac folding the other.
        if rule.status == "active" {
            for twin in memory_ledger::same_active_taste_rules(tx, &rule.scope_key, &rule.body, record_id)? {
                if !store::ever_synced(tx, NAME, &twin)? {
                    memory_ledger::fold_into(tx, &twin, record_id, &at)?;
                }
            }
        }
        self.touch(&rule.scope_key);
        Ok(Applied::Done)
    }

    fn apply_trust(&self, tx: &Transaction<'_>, rule_id: &str, payload: &Value) -> Result<Applied, BridgeError> {
        let Ok(trust) = serde_json::from_value::<WireTrust>(payload.clone()) else {
            return Ok(Applied::Refused(REFUSED.into()));
        };
        if trust.last_confirmed_at.as_deref().is_some_and(|at| !instant(at)) {
            return Ok(Applied::Refused(REFUSED.into()));
        }
        // A rule this Mac does not have (refused, or never sent): nothing to
        // merge into.
        if let Some(scope_key) = memory_ledger::merge_synced_taste_trust(tx, rule_id, trust.last_confirmed_at.as_deref(), trust.evidence_count)? {
            self.touch(&scope_key);
        }
        Ok(Applied::Done)
    }
}

impl Collection for TasteRules {
    fn name(&self) -> &'static str {
        NAME
    }

    fn schema_version(&self) -> u32 {
        SCHEMA_VERSION
    }

    fn changes_since(&self, db: &Connection, watermark: Option<&str>) -> Result<LocalChanges, BridgeError> {
        let (ids, top) = match watermark.and_then(|mark| mark.parse::<i64>().ok()) {
            Some(after) => store::local_changes(db, NAME, after)?,
            None => (memory_ledger::taste_rule_ids(db)?, store::latest_change(db, NAME)?),
        };
        let mut changes = Vec::new();
        for id in ids {
            let trust_id = format!("{id}{TRUST}");
            match memory_ledger::synced_taste_rule(db, &id)? {
                Some((layer, rule)) if layer == TASTE_LAYER => {
                    let (Some(scope_key), Some(record)) = (cloud_scope(&rule.scope_key), travels(&rule)) else { continue };
                    changes.push(LocalChange { record_id: id, scope_key: scope_key.clone(), payload: record.then(|| rule_payload(&rule)) });
                    changes.push(LocalChange { record_id: trust_id, scope_key, payload: record.then(|| trust_payload(&rule)) });
                }
                // Gone, or moved off the taste layer (nothing does either
                // today): the engine sends deletes only for what it synced.
                _ => {
                    changes.push(LocalChange { record_id: id, scope_key: ACCOUNT.into(), payload: None });
                    changes.push(LocalChange { record_id: trust_id, scope_key: ACCOUNT.into(), payload: None });
                }
            }
        }
        Ok(LocalChanges { changes, refused: Vec::new(), watermark: Some(top.to_string()) })
    }

    fn apply_record(&self, tx: &Transaction<'_>, record: &PulledRecord<'_>) -> Result<Applied, BridgeError> {
        match record.record_id.strip_suffix(TRUST) {
            Some(rule_id) => self.apply_trust(tx, rule_id, record.payload),
            None => self.apply_rule(tx, record.record_id, record.scope_key, record.payload),
        }
    }

    fn apply_tombstone(&self, tx: &Transaction<'_>, record_id: &str) -> Result<Applied, BridgeError> {
        // A rule's trust goes with the rule; on its own it changes nothing.
        if record_id.ends_with(TRUST) {
            return Ok(Applied::Done);
        }
        if memory_ledger::forget_synced_taste_rule(tx, record_id, &now())? {
            if let Some((_, rule)) = memory_ledger::synced_taste_rule(tx, record_id)? {
                self.touch(&rule.scope_key);
            }
        }
        Ok(Applied::Done)
    }

    fn applied(&self, core: &BridgeCore) {
        let scopes = std::mem::take(&mut *self.touched.lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
        for scope_key in scopes {
            core.events.publish(CoreEvent::MemoryChanged { scope_key });
        }
    }
}
