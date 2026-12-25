//! Migration 128 on raw bytes: whatever an older store holds as a workflow's
//! current definition, the upgrade never panics and never fails. Its
//! `alwaysAllow`, when it is a list of strings, becomes the signed-in person's
//! (or `local`'s) grants, and anything else grants nothing. The revision's
//! approval carries over to the same person.
//!
//! The first input byte holds flags: bit 0 signed in, bits 1-2 how the bytes
//! are stored (0: as text, lossily; 1: spliced into a valid definition as its
//! `alwaysAllow` value; 2: as a blob; 3: as text that need not be UTF-8).
#![no_main]

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use bridge_core::workflows;
use bridge_protocol::messages as wire;
use libfuzzer_sys::fuzz_target;
use rusqlite::{params, Connection};

const SIGNED_IN: &str = "user_01FUZZ";

struct Template {
    dir: PathBuf,
    workflow_id: String,
    revision_id: String,
    definition: String,
}

fn definition() -> wire::WorkflowDefinition {
    wire::WorkflowDefinition {
        name: "Morning brief".into(),
        project_id: None,
        steps: vec![wire::WorkflowStep {
            harness: wire::HarnessId::parse("claude").unwrap(),
            model: "haiku".into(),
            effort: None,
            instructions: "Summarise my Slack mentions.".into(),
            servers: None,
            files: None,
            action: None,
        }],
        trigger: wire::WorkflowTrigger::Schedule { cron: "0 9 * * 1-5".into(), timezone: "UTC".into() },
        chain: None,
        grants: vec![wire::WorkflowGrant { server: "claude_ai_Slack".into(), read: true, write: wire::WorkflowWriteAccess::Ask }],
        always_allow: vec![],
        files: wire::WorkflowFiles::None,
        budget: wire::WorkBriefLimits {
            max_wall_seconds: 600,
            max_turns: 24,
            max_tool_calls: 64,
            max_output_tokens: None,
            cost_ceiling_microusd: None,
        },
        expected_result: String::new(),
        notify: wire::WorkflowNotify::default(),
    }
}

/// A store as it was at schema 127, with one approved workflow, built once.
fn template() -> &'static Template {
    static TEMPLATE: OnceLock<Template> = OnceLock::new();
    TEMPLATE.get_or_init(|| {
        let dir = Box::leak(Box::new(tempfile::tempdir().unwrap())).path().to_path_buf();
        let db = bridge_core::store::open(&dir.join("bridge.db")).unwrap();
        let saved = workflows::save(&db, &dir, None, &definition(), workflows::CreatedBy::User).unwrap().workflow;
        db.execute_batch(
            "DROP TABLE IF EXISTS bridge_last_person;
             DROP TRIGGER IF EXISTS sync_log_workflow_grant_insert;
             DROP TRIGGER IF EXISTS sync_log_workflow_grant_delete;
             DROP TRIGGER IF EXISTS sync_log_workflow_insert;
             DROP TRIGGER IF EXISTS sync_log_workflow_update;
             DROP TRIGGER IF EXISTS sync_log_workflow_delete;
             DROP TABLE workflow_approvals;
             DROP TABLE workflow_grants;
             ALTER TABLE workflow_run_effects DROP COLUMN decided_by_person;
             ALTER TABLE workflows DROP COLUMN cloud_owner_id;
             DELETE FROM schema_version WHERE version>=128;
             PRAGMA wal_checkpoint(TRUNCATE);",
        )
        .unwrap();
        db.execute("UPDATE workflow_revisions SET approved_at='2026-01-02T03:04:05Z' WHERE id=?1", params![saved.revision_id])
            .unwrap();
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        drop(db);
        Template { dir, workflow_id: saved.id, revision_id: saved.revision_id, definition: serde_json::to_string(&definition()).unwrap() }
    })
}

fn copy_store(from: &Path, to: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let source = from.join(format!("bridge.db{suffix}"));
        if source.exists() {
            std::fs::copy(&source, to.join(format!("bridge.db{suffix}"))).unwrap();
        }
    }
}

fuzz_target!(|data: &[u8]| {
    let Some((&flags, bytes)) = data.split_first() else { return };
    let signed_in = flags & 1 != 0;
    let template = template();
    let dir = tempfile::tempdir().unwrap();
    copy_store(&template.dir, dir.path());
    let path = dir.path().join("bridge.db");

    // What the revision holds, as the bytes the backfill reads.
    let stored: Vec<u8> = {
        let old = Connection::open(&path).unwrap();
        let stored = match (flags >> 1) & 3 {
            0 => {
                let text = String::from_utf8_lossy(bytes).into_owned();
                old.execute("UPDATE workflow_revisions SET definition=?2 WHERE id=?1", params![template.revision_id, text]).unwrap();
                text.into_bytes()
            }
            1 => {
                let mut value: serde_json::Value = serde_json::from_str(&template.definition).unwrap();
                let splice = "\u{0}SPLICE\u{0}";
                value["alwaysAllow"] = serde_json::Value::String(splice.into());
                let text = serde_json::to_string(&value)
                    .unwrap()
                    .replace(&serde_json::to_string(splice).unwrap(), &String::from_utf8_lossy(bytes));
                old.execute("UPDATE workflow_revisions SET definition=?2 WHERE id=?1", params![template.revision_id, text]).unwrap();
                text.into_bytes()
            }
            2 => {
                old.execute("UPDATE workflow_revisions SET definition=?2 WHERE id=?1", params![template.revision_id, bytes]).unwrap();
                bytes.to_vec()
            }
            _ => {
                old.execute(
                    "UPDATE workflow_revisions SET definition=CAST(?2 AS TEXT) WHERE id=?1",
                    params![template.revision_id, bytes],
                )
                .unwrap();
                bytes.to_vec()
            }
        };
        if signed_in {
            old.execute(
                "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, 'p@example.com', 'P', 'now')",
                params![SIGNED_IN],
            )
            .unwrap();
        }
        stored
    };

    let db = bridge_core::store::open(&path).unwrap_or_else(|error| panic!("the upgrade failed: {error}"));
    let person = if signed_in { SIGNED_IN } else { workflows::LOCAL_PERSON };
    assert_eq!(workflows::current_person(&db).unwrap(), person);
    assert!(workflows::approved_by(&db, &template.revision_id, person).unwrap(), "the approval is kept, as the person's");

    let expected: BTreeSet<String> = serde_json::from_slice::<serde_json::Value>(&stored)
        .ok()
        .and_then(|value| value.get("alwaysAllow").cloned())
        .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
        .unwrap_or_default()
        .into_iter()
        .collect();
    let granted: BTreeSet<String> = workflows::grants_of(&db, &template.workflow_id, person).unwrap().into_iter().collect();
    assert_eq!(granted, expected);
    let total: i64 = db.query_row("SELECT COUNT(*) FROM workflow_grants", [], |row| row.get(0)).unwrap();
    assert_eq!(total as usize, expected.len(), "grants only for the person on this Mac");
});
