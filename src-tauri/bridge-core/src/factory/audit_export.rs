//! Exporting an owner's Factory audit log for compliance.
//!
//! The log is a hash chain (`store::append_audit_event`): each event carries
//! the previous event's hash and its own, over its canonical contents. An
//! export first verifies the owner's whole chain, so a changed, removed or
//! reordered row refuses the export (`audit_chain_broken`, naming the first
//! bad sequence number) instead of handing over a log that no longer proves
//! anything. Tamper-evident, not tamper-proof: whoever can rewrite the
//! database can rewrite the chain, which is why the head hash is part of the
//! answer for an auditor to keep elsewhere.
//!
//! Three shapes:
//! - JSONL, one event per line as stored, with `payloadJson` verbatim so the
//!   hashes can be recomputed (`store::audit_event_hash`);
//! - CSV for a spreadsheet, quoted as RFC 4180 and with formula-leading
//!   cells prefixed by `'`, as Bridge Cloud's audit export does;
//! - SIEM, one Elastic Common Schema object per line (`@timestamp`,
//!   `event.action`, `event.sequence`, `user.id`, ...).
//!
//! The export itself is audited `audit_exported`.

use bridge_protocol::messages as wire;
use chrono::{DateTime, Utc};
use rusqlite::Connection;
use serde_json::{json, Value};

use super::analytics::bound;
use super::store::{self, AuditEvent, FactoryError, OwnerScope, GENESIS_HASH};

/// More than this many events in one export is refused: narrow the window.
pub const MAX_EXPORT_EVENTS: usize = 100_000;

const CSV_COLUMNS: [&str; 12] =
    ["seq", "id", "created_at", "actor_id", "event_kind", "run_id", "task_id", "owner_id", "org_id", "payload_json", "prev_hash", "event_hash"];

/// A cell a spreadsheet will not run as a formula, quoted when it must be.
pub fn csv_cell(value: Option<&str>) -> String {
    let mut text = value.unwrap_or_default().to_owned();
    let lead = text.trim_start_matches([' ', '\t', '\r']);
    if lead.starts_with(['=', '+', '-', '@']) || text.starts_with(['\t', '\r']) {
        text.insert(0, '\'');
    }
    if text.contains(['"', ',', '\r', '\n']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text
    }
}

fn csv_line(event: &AuditEvent) -> String {
    let seq = event.seq.to_string();
    let cells = [
        Some(seq.as_str()),
        Some(event.id.as_str()),
        Some(event.created_at.as_str()),
        Some(event.actor_id.as_str()),
        Some(event.event_kind.as_str()),
        event.run_id.as_deref(),
        event.task_id.as_deref(),
        Some(event.owner_id.as_str()),
        event.org_id.as_deref(),
        Some(event.payload_json.as_str()),
        Some(event.prev_hash.as_str()),
        Some(event.event_hash.as_str()),
    ];
    cells.iter().map(|cell| csv_cell(*cell)).collect::<Vec<_>>().join(",")
}

fn jsonl_line(event: &AuditEvent) -> Value {
    json!({
        "seq": event.seq,
        "id": event.id,
        "createdAt": event.created_at,
        "actorId": event.actor_id,
        "eventKind": event.event_kind,
        "runId": event.run_id,
        "taskId": event.task_id,
        "ownerId": event.owner_id,
        "orgId": event.org_id,
        "payloadJson": event.payload_json,
        "prevHash": event.prev_hash,
        "eventHash": event.event_hash,
    })
}

fn siem_line(event: &AuditEvent) -> Value {
    let payload = serde_json::from_str::<Value>(&event.payload_json).unwrap_or_else(|_| Value::String(event.payload_json.clone()));
    json!({
        "@timestamp": event.created_at,
        "event": {
            "kind": "event",
            "dataset": "bridge.factory.audit",
            "id": event.id,
            "action": event.event_kind,
            "sequence": event.seq,
            "hash": event.event_hash,
            "prev_hash": event.prev_hash,
        },
        "user": { "id": event.actor_id },
        "organization": { "id": event.org_id },
        "bridge": {
            "owner_id": event.owner_id,
            "run_id": event.run_id,
            "task_id": event.task_id,
            "payload": payload,
        },
    })
}

pub fn render(format: wire::FactoryAuditExportFormat, events: &[AuditEvent]) -> String {
    let lines: Vec<String> = match format {
        wire::FactoryAuditExportFormat::Jsonl => events.iter().map(|event| jsonl_line(event).to_string()).collect(),
        wire::FactoryAuditExportFormat::Siem => events.iter().map(|event| siem_line(event).to_string()).collect(),
        wire::FactoryAuditExportFormat::Csv => {
            let mut lines = vec![CSV_COLUMNS.join(",")];
            lines.extend(events.iter().map(csv_line));
            return lines.join("\r\n") + "\r\n";
        }
    };
    if lines.is_empty() {
        String::new()
    } else {
        lines.join("\n") + "\n"
    }
}

/// Verify the owner's chain, export the events the filters keep, and audit
/// the export, in one transaction so the head hash is the one verified.
pub fn export(
    db: &Connection,
    scope: &OwnerScope,
    actor_id: &str,
    params: &wire::AuditExportParams,
    now: DateTime<Utc>,
) -> Result<wire::AuditExportResult, FactoryError> {
    let since = bound(params.since.as_deref(), "since")?;
    let until = bound(params.until.as_deref(), "until")?;
    let run_id = params.run_id.as_deref().map(str::trim).filter(|id| !id.is_empty());
    let tx = store::begin(db)?;
    let verified = store::verify_audit_chain(&tx, &scope.owner_id)?;
    let chain = store::list_audit_events(&tx, scope, None)?;
    let head_hash = chain.last().map_or_else(|| GENESIS_HASH.to_owned(), |event| event.event_hash.clone());
    let kept: Vec<AuditEvent> = chain
        .into_iter()
        .filter(|event| run_id.is_none_or(|id| event.run_id.as_deref() == Some(id)))
        .filter(|event| since.as_deref().is_none_or(|since| event.created_at.as_str() >= since))
        .filter(|event| until.as_deref().is_none_or(|until| event.created_at.as_str() < until))
        .collect();
    if kept.len() > MAX_EXPORT_EVENTS {
        return Err(FactoryError::Invalid(format!(
            "{} events is more than one export holds ({MAX_EXPORT_EVENTS}). Narrow the time window.",
            kept.len()
        )));
    }
    let data = render(params.format, &kept);
    let payload = json!({
        "format": params.format.as_str(),
        "since": since,
        "until": until,
        "runId": run_id,
        "events": kept.len(),
        "headHash": head_hash,
    });
    store::append_audit_event(&tx, scope, None, None, actor_id, "audit_exported", &payload, now)?;
    tx.commit()?;
    let count = |n: usize| u64::try_from(n).unwrap_or(u64::MAX);
    Ok(wire::AuditExportResult { verified: count(verified), events: count(kept.len()), head_hash, data })
}

#[cfg(test)]
#[path = "audit_export_tests.rs"]
mod tests;
