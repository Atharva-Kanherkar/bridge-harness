use super::*;
use crate::factory::store::tests::{memory_db, t0};
use crate::factory::store::{audit_event_hash, list_audit_events, record_audit, AuditEntry};
use bridge_protocol::messages::FactoryAuditExportFormat as Format;
use chrono::Duration;
use rusqlite::params;

const OWNER: &str = "owner-org";

fn scope() -> OwnerScope {
    OwnerScope::new(OWNER, Some("org-1".into()))
}

/// Four events an hour apart: two on run-a, one on run-b, one on none.
fn seeded() -> Connection {
    let db = memory_db();
    let rows: [(Option<&str>, &str, &str, Value); 4] = [
        (Some("run-a"), "person:p1", "run_started", json!({ "goal": "Ship onboarding" })),
        (Some("run-a"), "agent:builder", "transition", json!({ "to": "build", "note": "he said \"go\", then left" })),
        (Some("run-b"), "=HYPERLINK(\"http://evil\")", "decision_resolved", json!({ "answer": "-1+2" })),
        (None, "system:bridge", "sandbox_admission", json!({ "provider": "container" })),
    ];
    for (hour, (run_id, actor, kind, payload)) in rows.into_iter().enumerate() {
        let entry = AuditEntry { run_id, task_id: run_id.map(|_| "task-1"), actor_id: actor, event_kind: kind, payload: &payload };
        record_audit(&db, &scope(), &entry, t0() + Duration::hours(i64::try_from(hour).unwrap())).unwrap();
    }
    db
}

fn params(format: Format) -> wire::AuditExportParams {
    wire::AuditExportParams { format, since: None, until: None, run_id: None }
}

fn exported(db: &Connection, params: &wire::AuditExportParams) -> Result<wire::AuditExportResult, FactoryError> {
    export(db, &scope(), "person:auditor", params, t0() + Duration::days(1))
}

#[test]
fn jsonl_carries_each_event_as_stored_so_the_chain_can_be_checked_again() {
    let db = seeded();
    let stored = list_audit_events(&db, &scope(), None).unwrap();
    let result = exported(&db, &params(Format::Jsonl)).unwrap();
    assert_eq!((result.verified, result.events), (4, 4));
    assert_eq!(result.head_hash, stored[3].event_hash);
    let lines: Vec<Value> = result.data.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(lines.len(), 4);
    assert!(result.data.ends_with('\n'));
    let mut previous = GENESIS_HASH.to_owned();
    for (line, event) in lines.iter().zip(&stored) {
        assert_eq!(line["seq"], event.seq);
        assert_eq!(line["payloadJson"], event.payload_json);
        assert_eq!(line["prevHash"], previous);
        // Rebuilt from the export alone, the event hashes the same.
        let rebuilt = AuditEvent {
            id: line["id"].as_str().unwrap().into(),
            org_id: line["orgId"].as_str().map(Into::into),
            owner_id: line["ownerId"].as_str().unwrap().into(),
            seq: line["seq"].as_i64().unwrap(),
            run_id: line["runId"].as_str().map(Into::into),
            task_id: line["taskId"].as_str().map(Into::into),
            actor_id: line["actorId"].as_str().unwrap().into(),
            event_kind: line["eventKind"].as_str().unwrap().into(),
            payload_json: line["payloadJson"].as_str().unwrap().into(),
            prev_hash: line["prevHash"].as_str().unwrap().into(),
            event_hash: String::new(),
            created_at: line["createdAt"].as_str().unwrap().into(),
        };
        assert_eq!(audit_event_hash(&rebuilt), line["eventHash"].as_str().unwrap());
        previous = line["eventHash"].as_str().unwrap().to_owned();
    }
}

#[test]
fn csv_quotes_as_rfc_4180_and_never_hands_a_spreadsheet_a_formula() {
    let db = seeded();
    let data = exported(&db, &params(Format::Csv)).unwrap().data;
    let rows: Vec<&str> = data.split("\r\n").collect();
    assert_eq!(rows[0], "seq,id,created_at,actor_id,event_kind,run_id,task_id,owner_id,org_id,payload_json,prev_hash,event_hash");
    assert_eq!(rows.len(), 6, "a header, four rows and the final CRLF");
    assert!(rows[2].contains(r#""{""note"":""he said \""go\"", then left"",""to"":""build""}""#), "{}", rows[2]);
    assert!(rows[3].starts_with("3,"));
    assert!(rows[3].contains(r#","'=HYPERLINK(""http://evil"")",decision_resolved,"#), "{}", rows[3]);

    for (raw, cell) in [
        (Some("plain"), "plain"),
        (None, ""),
        (Some("=1+1"), "'=1+1"),
        (Some("+1"), "'+1"),
        (Some("-2"), "'-2"),
        (Some("@SUM(A1)"), "'@SUM(A1)"),
        (Some("  =cmd"), "'  =cmd"),
        (Some("\tx"), "'\tx"),
        (Some("a,b"), "\"a,b\""),
        (Some("say \"hi\""), "\"say \"\"hi\"\"\""),
        (Some("two\nlines"), "\"two\nlines\""),
        (Some("=a,b"), "\"'=a,b\""),
    ] {
        assert_eq!(csv_cell(raw), cell, "{raw:?}");
    }
}

#[test]
fn siem_lines_use_elastic_common_schema_names() {
    let db = seeded();
    let data = exported(&db, &params(Format::Siem)).unwrap().data;
    let first: Value = serde_json::from_str(data.lines().next().unwrap()).unwrap();
    assert_eq!(first["@timestamp"], "2026-12-05T09:00:00.000Z");
    assert_eq!(first["event"]["action"], "run_started");
    assert_eq!(first["event"]["sequence"], 1);
    assert_eq!(first["event"]["prev_hash"], GENESIS_HASH);
    assert_eq!(first["event"]["dataset"], "bridge.factory.audit");
    assert_eq!(first["user"]["id"], "person:p1");
    assert_eq!(first["organization"]["id"], "org-1");
    assert_eq!(first["bridge"]["run_id"], "run-a");
    assert_eq!(first["bridge"]["payload"], json!({ "goal": "Ship onboarding" }));
}

#[test]
fn the_window_and_run_filters_narrow_what_is_exported_but_the_whole_chain_is_verified() {
    let db = seeded();
    let mut only_a = params(Format::Jsonl);
    only_a.run_id = Some("run-a".into());
    let result = exported(&db, &only_a).unwrap();
    assert_eq!((result.verified, result.events), (4, 2));

    let mut window = params(Format::Jsonl);
    window.since = Some((t0() + Duration::hours(1)).to_rfc3339());
    window.until = Some((t0() + Duration::hours(3)).to_rfc3339());
    let kinds: Vec<String> = exported(&db, &window).unwrap().data.lines().map(|line| serde_json::from_str::<Value>(line).unwrap()["eventKind"].as_str().unwrap().to_owned()).collect();
    assert_eq!(kinds, ["transition", "decision_resolved"], "since is inclusive, until exclusive");

    let mut bad = params(Format::Csv);
    bad.since = Some("last tuesday".into());
    assert_eq!(exported(&db, &bad).unwrap_err().code(), "invalid");
}

#[test]
fn acceptance_4_a_changed_row_refuses_the_export_on_its_sequence_number_and_audits_nothing() {
    for (column, value) in [("payload_json", "{}"), ("actor_id", "person:mallory"), ("created_at", "2020-01-01T00:00:00.000Z"), ("event_kind", "noop"), ("run_id", "run-z")] {
        let db = seeded();
        db.execute(&format!("UPDATE factory_audit_events SET {column} = ?1 WHERE owner_id = ?2 AND seq = 3"), params![value, OWNER]).unwrap();
        let error = exported(&db, &params(Format::Jsonl)).unwrap_err();
        assert!(matches!(error, FactoryError::AuditChainBroken { seq: 3, .. }), "{column}: {error:?}");
        assert_eq!(error.code(), "audit_chain_broken");
        assert_eq!(list_audit_events(&db, &scope(), None).unwrap().len(), 4, "{column}: the refused export is not chained");
    }
    let db = seeded();
    db.execute("DELETE FROM factory_audit_events WHERE owner_id = ?1 AND seq = 2", params![OWNER]).unwrap();
    assert!(matches!(exported(&db, &params(Format::Csv)).unwrap_err(), FactoryError::AuditChainBroken { seq: 2, .. }));
}

#[test]
fn the_export_is_audited_with_the_head_it_verified_and_the_chain_stays_whole() {
    let db = seeded();
    let mut csv = params(Format::Csv);
    csv.run_id = Some("run-b".into());
    let first = exported(&db, &csv).unwrap();
    let events = list_audit_events(&db, &scope(), None).unwrap();
    let audited = events.last().unwrap();
    assert_eq!((audited.seq, audited.event_kind.as_str(), audited.actor_id.as_str(), audited.run_id.as_deref()), (5, "audit_exported", "person:auditor", None));
    let payload: Value = serde_json::from_str(&audited.payload_json).unwrap();
    assert_eq!(payload["format"], "csv");
    assert_eq!(payload["runId"], "run-b");
    assert_eq!(payload["events"], 1);
    assert_eq!(payload["headHash"], first.head_hash);
    assert_eq!(audited.prev_hash, first.head_hash);
    let second = exported(&db, &params(Format::Siem)).unwrap();
    assert_eq!((second.verified, second.events), (5, 5));
    assert_eq!(second.head_hash, audited.event_hash);
}

#[test]
fn an_owner_with_no_events_exports_an_empty_log_from_the_genesis_hash() {
    let db = memory_db();
    let jsonl = exported(&db, &params(Format::Jsonl)).unwrap();
    assert_eq!((jsonl.verified, jsonl.events, jsonl.head_hash.as_str(), jsonl.data.as_str()), (0, 0, GENESIS_HASH, ""));
    let db = memory_db();
    let csv = exported(&db, &params(Format::Csv)).unwrap();
    assert_eq!(csv.data.lines().count(), 1, "the header alone");
}
