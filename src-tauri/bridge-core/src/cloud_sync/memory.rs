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
const ACCOUNT: &str = "account";
const KINDS: [&str; 4] = ["preference", "fact", "decision", "constraint"];
const STATUSES: [&str; 3] = ["active", "superseded", "expired"];
const MAX_PROVENANCE_BYTES: usize = 64;
const MAX_CONFLICT_GROUP_CHARS: usize = 128;
const REFUSED: &str = "A memory from another device could not be used by this version of Bridge, so it was not applied.";
const NAMES_A_PATH: &str = "A memory names a file or folder on this Mac, so it was not synced. Edit it to leave the path out and it syncs.";
const OTHER_SCOPE: &str ="A memory from another device has the same id as a project or workspace memory on this Mac, so it was not applied.";

#[derive(Default)]
pub(crate) struct Memory {
    touched: AtomicBool,
}

impl Memory {
    fn touch(&self) {
        self.touched.store(true, Ordering::SeqCst);
    }
}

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

fn names_a_path(memory: &SyncedMemory) -> bool {
    [Some(memory.body.as_str()), memory.conflict_group.as_deref()]
        .into_iter()
        .flatten()
        .any(super::workflows::has_absolute_path)
}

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
        let (ids, top) = match watermark.and_then(|mark| mark.parse::<i64>().ok()) {
            Some(after) => store::local_changes(db, NAME, after)?,
            None => (memory_ledger::memory_ids(db)?, store::latest_change(db, NAME)?),
        };
        let mut changes = Vec::new();
        let mut refused = Vec::new();
        for id in ids {
            match memory_ledger::synced_memory(db, &id)? {
                Some((layer, memory))
                    if layer == MEMORY_LAYER && memory.scope_key == ACCOUNT_MEMORY_SCOPE =>
                {
                    let Some(record) = travels(&memory) else { continue };
                    if record && names_a_path(&memory) {
                        refused.push(LocalRefusal { record_id: id, reason: NAMES_A_PATH.into() });
                        continue;
                    }
                    changes.push(LocalChange {
                        record_id: id,
                        scope_key: ACCOUNT.into(),
                        payload: record.then(|| memory_payload(&memory)),
                    });
                }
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
