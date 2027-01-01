//! The `memory` collection: a person's approved "About me" memories
//! (`account:local`), so a second Mac starts with the same personal facts,
//! preferences, decisions, and constraints.
//!
//! Only approved memories, their lifecycle history (`superseded` and retired
//! `expired` records that actually held), and tombstones (`deleted`) leave the
//! device. Proposals waiting for review, rejections, swept unreviewed
//! proposals, non-account scopes, extractor rationale/confidence, source
//! sessions, usage stamps, and evidence stay local.

use super::collection::{valid_record_id, Applied, Collection, LocalChange, LocalChanges, LocalRefusal, PulledRecord};
use super::store;
use crate::events::CoreEvent;
use crate::memory_ledger::{self, ApplyMemoryOutcome, SyncedMemory};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::{ACCOUNT_MEMORY_SCOPE, MEMORY_LAYER};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, Transaction};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};

pub(crate) const NAME: &str = "memory";
const SCHEMA_VERSION: u32 = 1;
/// The cloud's name for the account-wide scope.
const ACCOUNT: &str = "account";
const KINDS: [&str; 4] = ["preference", "fact", "decision", "constraint"];
/// Statuses a memory can travel in. Proposals and rejections stay local.
const STATUSES: [&str; 3] = ["active", "superseded", "expired"];
const MAX_PROVENANCE_BYTES: usize = 64;
const MAX_CONFLICT_GROUP_CHARS: usize = 128;
const REFUSED: &str = "A memory from another device could not be used by this version of Bridge, so it was not applied.";
/// How much of a memory its refusal quotes, in characters.
const QUOTED_CHARS: usize = 60;
const OTHER_SCOPE: &str ="A memory from another device has the same id as a project or workspace memory on this Mac, so it was not applied.";

#[derive(Default)]
pub(crate) struct Memory {
    /// Whether the page being applied wrote any account memory, for `applied`.
    touched: AtomicBool,
}

impl Memory {
    fn touch(&self) {
        self.touched.store(true, Ordering::SeqCst);
    }
}

/// Whether a memory leaves this Mac, and how: `Some(true)` as a record,
/// `Some(false)` as a tombstone, `None` not at all. A closed memory travels
/// only if it ever held: proposals that expired or were merged unreviewed
/// carry an empty interval (`valid_to == valid_from`).
fn travels(memory: &SyncedMemory) -> Option<bool> {
    match memory.status.as_str() {
        "active" => Some(true),
        "superseded" | "expired" => (memory.valid_to.is_some()
            && memory.valid_to.as_deref() != Some(memory.valid_from.as_str()))
        .then_some(true),
        "deleted" => Some(false),
        _ => None,
    }
}

/// Whether a memory's free text names an absolute path on this Mac, which
/// would carry the person's user name and folder layout to the cloud.
fn names_a_path(memory: &SyncedMemory) -> bool {
    [Some(memory.body.as_str()), memory.conflict_group.as_deref()]
        .into_iter()
        .flatten()
        .any(super::workflows::has_absolute_path)
}

/// A closed memory that names a path. An edit keeps the old text as history
/// and a retired memory has no edit, so the person cannot take the path out:
/// it stays on this Mac without a refusal.
fn stays_as_history(memory: &SyncedMemory) -> bool {
    memory.status != "active" && travels(memory) == Some(true) && names_a_path(memory)
}

/// Why an active memory that names a path was not sent. It quotes the memory
/// so the person can find it, unless the text holds a credential.
fn path_refusal(memory: &SyncedMemory) -> String {
    let body = memory.body.split_whitespace().collect::<Vec<_>>().join(" ");
    let subject = if no_secret(&memory.body) {
        let mut quoted: String = body.chars().take(QUOTED_CHARS).collect();
        if quoted.len() < body.len() {
            quoted = format!("{}…", quoted.trim_end());
        }
        format!("The memory “{quoted}”")
    } else {
        "A memory".to_owned()
    };
    format!("{subject} names a file or folder on this Mac, so it was not synced. Edit it to leave the path out and it syncs.")
}

/// Whether `text` holds nothing the credential detectors catch: the same
/// check a pinned memory's body gets.
fn no_secret(text: &str) -> bool {
    crate::secret_interception::intercept(text).sanitized.interceptions.is_empty()
}

fn memory_payload(memory: &SyncedMemory) -> Value {
    json!({
        "kind": memory.kind,
        "body": memory.body,
        "status": memory.status,
        "provenance": memory.provenance,
        "supersedes": memory.supersedes,
        "superseded_by": memory.superseded_by,
        "valid_from": memory.valid_from,
        "valid_to": memory.valid_to,
        "conflict_group": memory.conflict_group,
        "created_at": memory.created_at,
    })
}

/// A pulled memory. Unknown extra fields from newer Bridge versions are
/// ignored so a newer Mac's memory still applies here.
#[derive(Deserialize)]
struct WireMemory {
    kind: String,
    body: String,
    status: String,
    provenance: String,
    #[serde(default)]
    supersedes: Option<String>,
    #[serde(default)]
    superseded_by: Option<String>,
    valid_from: String,
    #[serde(default)]
    valid_to: Option<String>,
    #[serde(default)]
    conflict_group: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
}

fn parse_instant(raw: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw).ok().map(|dt| dt.with_timezone(&Utc))
}

fn printable(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.chars().count() <= max && !text.chars().any(char::is_control)
}

fn valid_provenance(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_PROVENANCE_BYTES
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b':' | b'-'))
}

/// The memory a pulled payload describes, if this build can use it.
fn parse_memory(scope_key: &str, payload: &Value) -> Option<SyncedMemory> {
    if scope_key != ACCOUNT {
        return None;
    }
    let wire: WireMemory = serde_json::from_value(payload.clone()).ok()?;
    let body = memory_ledger::require_body(&wire.body).ok()?;
    let valid_from = parse_instant(&wire.valid_from)?;
    let created_at = match wire.created_at {
        Some(raw) => {
            parse_instant(&raw)?;
            raw
        }
        None => wire.valid_from.clone(),
    };
    let interval_ok = match wire.status.as_str() {
        "active" => wire.valid_to.is_none(),
        "superseded" | "expired" => wire
            .valid_to
            .as_deref()
            .and_then(|to| parse_instant(to).map(|dt| (to, dt)))
            .is_some_and(|(to, dt)| to != wire.valid_from && dt > valid_from),
        _ => false,
    };
    // The body was scanned by `require_body`; every other stored string is too.
    let clean = [Some(&wire.kind), Some(&wire.status), Some(&wire.provenance), Some(&wire.valid_from), Some(&created_at)]
        .into_iter()
        .chain([wire.supersedes.as_ref(), wire.superseded_by.as_ref(), wire.valid_to.as_ref(), wire.conflict_group.as_ref()])
        .flatten()
        .all(|text| no_secret(text));
    let ok = clean
        && KINDS.contains(&wire.kind.as_str())
        && STATUSES.contains(&wire.status.as_str())
        && interval_ok
        && valid_provenance(&wire.provenance)
        && [wire.supersedes.as_deref(), wire.superseded_by.as_deref()]
            .into_iter()
            .flatten()
            .all(valid_record_id)
        && wire
            .conflict_group
            .as_deref()
            .is_none_or(|group| printable(group, MAX_CONFLICT_GROUP_CHARS));
    ok.then(|| SyncedMemory {
        scope_key: ACCOUNT_MEMORY_SCOPE.to_owned(),
        kind: wire.kind,
        body,
        status: wire.status,
        provenance: wire.provenance,
        supersedes: wire.supersedes,
        superseded_by: wire.superseded_by,
        valid_from: wire.valid_from,
        valid_to: wire.valid_to,
        conflict_group: wire.conflict_group,
        created_at,
    })
}

fn now() -> String {
    Utc::now().to_rfc3339()
}

impl Collection for Memory {
    fn name(&self) -> &'static str {
        NAME
    }

    fn schema_version(&self) -> u32 {
        SCHEMA_VERSION
    }

    fn changes_since(&self, db: &Connection, watermark: Option<&str>) -> Result<LocalChanges, BridgeError> {
        let (mut ids, top) = match watermark.and_then(|mark| mark.parse::<i64>().ok()) {
            Some(after) => store::local_changes(db, NAME, after)?,
            None => (memory_ledger::memory_ids(db)?, store::latest_change(db, NAME)?),
        };
        // Earlier versions refused closed memories too. Nothing edits those
        // again, so look at them here or their refusal never clears.
        for id in store::refused_records(db, NAME)? {
            let history = memory_ledger::synced_memory(db, &id)?.is_some_and(|(_, memory)| stays_as_history(&memory));
            if history && !ids.contains(&id) {
                ids.push(id);
            }
        }
        let mut changes = Vec::new();
        let mut refused = Vec::new();
        for id in ids {
            match memory_ledger::synced_memory(db, &id)? {
                Some((layer, memory))
                    if layer == MEMORY_LAYER && memory.scope_key == ACCOUNT_MEMORY_SCOPE =>
                {
                    let Some(record) = travels(&memory) else { continue };
                    // Sent as a delete, which the engine drops unless the
                    // cloud has a copy from before it was refused.
                    let history = stays_as_history(&memory);
                    if record && !history && names_a_path(&memory) {
                        refused.push(LocalRefusal { record_id: id, reason: path_refusal(&memory) });
                        continue;
                    }
                    changes.push(LocalChange {
                        record_id: id,
                        scope_key: ACCOUNT.into(),
                        payload: (record && !history).then(|| memory_payload(&memory)),
                    });
                }
                // Gone, or moved out of the account memory layer: the engine
                // sends tombstones only for records it previously synced.
                _ => {
                    changes.push(LocalChange {
                        record_id: id,
                        scope_key: ACCOUNT.into(),
                        payload: None,
                    });
                }
            }
        }
        Ok(LocalChanges { changes, refused, watermark: Some(top.to_string()) })
    }

    fn apply_record(&self, tx: &Transaction<'_>, record: &PulledRecord<'_>) -> Result<Applied, BridgeError> {
        let Some(memory) = parse_memory(record.scope_key, record.payload) else {
            return Ok(Applied::Refused(REFUSED.into()));
        };
        // The same memory pinned on two Macs before either synced becomes one.
        // A local twin that has synced is left alone so two Macs never fight
        // folding each other's records.
        let mut fold_duplicates = Vec::new();
        if memory.status == "active" {
            for twin in memory_ledger::same_active_memories(tx, &memory.body, record.record_id)? {
                if !store::ever_synced(tx, NAME, &twin)? {
                    fold_duplicates.push(twin);
                }
            }
        }
        let at = now();
        match memory_ledger::apply_synced_memory(tx, record.record_id, &memory, &at, &fold_duplicates)? {
            ApplyMemoryOutcome::Applied => {
                self.touch();
                Ok(Applied::Done)
            }
            ApplyMemoryOutcome::Unchanged => Ok(Applied::Done),
            ApplyMemoryOutcome::WrongLayer => Ok(Applied::Refused(REFUSED.into())),
            ApplyMemoryOutcome::OtherScope => Ok(Applied::Refused(OTHER_SCOPE.into())),
            ApplyMemoryOutcome::OverBudget(reason) => Ok(Applied::Deferred(reason)),
        }
    }

    fn apply_tombstone(&self, tx: &Transaction<'_>, record_id: &str) -> Result<Applied, BridgeError> {
        if memory_ledger::forget_synced_memory(tx, record_id, &now())? {
            self.touch();
        }
        Ok(Applied::Done)
    }

    fn applied(&self, core: &BridgeCore) {
        if self.touched.swap(false, Ordering::SeqCst) {
            core.events.publish(CoreEvent::MemoryChanged {
                scope_key: ACCOUNT_MEMORY_SCOPE.to_owned(),
            });
        }
    }
}
