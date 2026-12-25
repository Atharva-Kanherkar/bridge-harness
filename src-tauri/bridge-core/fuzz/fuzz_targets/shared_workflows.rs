//! Team and organization workflows on raw bytes: whatever Bridge Cloud mirrors
//! into `sync_shared_records` (any payload, owner, owner kind, record id or
//! scope key), reconciling never panics or fails, never creates a grant or an
//! approval for a shared copy, never touches a personal workflow (even one
//! whose id a mirrored record reuses), leaves every shared copy off,
//! project-free and out of the personal change log, and keeps exactly the
//! copies whose records are still mirrored. Forgetting an owner removes every
//! copy it owned.
//!
//! The first byte holds flags: bit 0 forget an owner afterwards (the owner of
//! the first record), bit 1 reconcile twice. The rest is split on 0xFF into up
//! to six records. A record's first four bytes pick its owner (a team, an
//! organization, one named like the person's own owner, or empty), kind,
//! record id and scope key; its fifth byte's bit 0 builds a valid payload
//! (with the record's text as its name and its `always_allow`), otherwise the
//! text is the payload as is.
#![no_main]

use std::collections::BTreeSet;
use std::sync::{Mutex, OnceLock};

use bridge_core::cloud_sync::fuzz_hooks;
use bridge_core::workflows;
use bridge_protocol::messages as wire;
use libfuzzer_sys::fuzz_target;
use rusqlite::{params, Connection};

const PERSON: &str = "user_fuzz";
const OWNERS: [&str; 4] = ["own_team_ops", "own_org_acme", "own_user_fuzz", ""];
/// The only kinds `sync_shared_records` admits.
const KINDS: [&str; 2] = ["team", "org"];
const SCOPES: [&str; 4] = ["account", "project:abc", "", "account "];

struct Personal {
    id: String,
    revision_id: String,
    grants: Vec<String>,
    approved: bool,
}

struct Fixture {
    db: Connection,
    personal: Vec<Personal>,
}

fn definition(name: &str) -> wire::WorkflowDefinition {
    wire::WorkflowDefinition {
        name: name.into(),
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
        trigger: wire::WorkflowTrigger::Manual,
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
        expected_result: "A summary.".into(),
        notify: wire::WorkflowNotify::default(),
    }
}

/// One store for the whole run, with two personal workflows of this person:
/// one approved and granted, one neither.
fn fixture() -> &'static Mutex<Fixture> {
    static FIXTURE: OnceLock<Mutex<Fixture>> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        let dir = Box::leak(Box::new(tempfile::tempdir().unwrap()));
        let db = bridge_core::store::open(&dir.path().join("bridge.db")).unwrap();
        db.execute(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, 'f@example.com', 'F', 'now')",
            params![PERSON],
        )
        .unwrap();
        let mut personal = Vec::new();
        for (name, approve) in [("Mine", true), ("Draft", false)] {
            let saved = workflows::save(&db, dir.path(), None, &definition(name), workflows::CreatedBy::User).unwrap().workflow;
            if approve {
                workflows::approve(&db, &saved.id, &saved.revision_id).unwrap();
                workflows::grant(&db, &saved.id, PERSON, "mcp__claude_ai_Slack__post").unwrap();
            }
            personal.push(Personal {
                grants: workflows::grants_of(&db, &saved.id, PERSON).unwrap(),
                approved: workflows::approved_by(&db, &saved.revision_id, PERSON).unwrap(),
                id: saved.id,
                revision_id: saved.revision_id,
            });
        }
        Mutex::new(Fixture { db, personal })
    })
}

fn pick<'a>(options: &[&'a str], byte: Option<&u8>) -> &'a str {
    options[usize::from(byte.copied().unwrap_or(0)) % options.len()]
}

fn record_id(byte: Option<&u8>, text: &str, personal: &[Personal]) -> String {
    match byte.copied().unwrap_or(0) % 5 {
        0 => personal[0].id.clone(),
        1 => personal[1].id.clone(),
        2 => "wf_shared_1".into(),
        3 => "wf_shared_2".into(),
        _ => text.chars().take(40).collect(),
    }
}

fn payload(build: bool, text: &str) -> String {
    if !build {
        return text.to_owned();
    }
    let mut payload = fuzz_hooks::workflow_payload(&definition("Shared"));
    let parts: Vec<&str> = text.split('\u{1}').collect();
    payload["name"] = parts[0].into();
    payload["always_allow"] = parts.iter().skip(1).map(|tool| serde_json::Value::from(*tool)).collect();
    payload.to_string()
}

fn count(db: &Connection, sql: &str) -> i64 {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

fuzz_target!(|data: &[u8]| {
    let Some((&flags, rest)) = data.split_first() else { return };
    let mut fixture = fixture().lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let Fixture { db, personal } = &mut *fixture;
    db.execute("DELETE FROM sync_shared_records", []).unwrap();

    let mut mirrored: BTreeSet<(String, String)> = BTreeSet::new();
    let mut first_owner = None;
    for chunk in rest.split(|byte| *byte == 0xFF).take(6) {
        let owner = pick(&OWNERS, chunk.first());
        let kind = pick(&KINDS, chunk.get(1));
        let scope = pick(&SCOPES, chunk.get(3));
        let build = chunk.get(4).is_some_and(|byte| byte & 1 == 1);
        let text = String::from_utf8_lossy(chunk.get(5..).unwrap_or_default()).into_owned();
        let id = record_id(chunk.get(2), &text, personal);
        db.execute(
            "INSERT OR REPLACE INTO sync_shared_records(owner_id, owner_kind, collection, record_id, scope_key, schema_version, rev, locked, payload, updated_at)
             VALUES(?1, ?2, 'workflow', ?3, ?4, 1, 1, 0, ?5, '2026-12-01T00:00:00Z')",
            params![owner, kind, id, scope, payload(build, &text)],
        )
        .unwrap();
        mirrored.insert((owner.to_owned(), id));
        first_owner.get_or_insert(owner);
    }

    fuzz_hooks::reconcile_shared_workflows(db).expect("reconciling any mirrored payload succeeds");
    if flags & 2 != 0 {
        fuzz_hooks::reconcile_shared_workflows(db).expect("reconciling again succeeds");
    }
    let forgotten = (flags & 1 != 0).then_some(first_owner).flatten();
    if let Some(owner) = forgotten {
        fuzz_hooks::forget_owner(db, owner).expect("forgetting an owner succeeds");
        mirrored.retain(|(mirrored_owner, _)| mirrored_owner != owner);
    }

    // No grant and no approval ever comes with a shared copy.
    assert_eq!(
        count(db, "SELECT COUNT(*) FROM workflow_grants g JOIN workflows w ON w.id = g.workflow_id WHERE w.cloud_owner_id IS NOT NULL"),
        0,
        "a shared payload created a grant"
    );
    assert_eq!(
        count(
            db,
            "SELECT COUNT(*) FROM workflow_approvals a JOIN workflow_revisions r ON r.id = a.revision_id
             JOIN workflows w ON w.id = r.workflow_id WHERE w.cloud_owner_id IS NOT NULL"
        ),
        0,
        "a shared copy arrived approved"
    );
    // Off, project-free, and never in the personal change log.
    assert_eq!(count(db, "SELECT COUNT(*) FROM workflows WHERE cloud_owner_id IS NOT NULL AND (enabled != 0 OR project_id IS NOT NULL)"), 0);
    assert_eq!(
        count(
            db,
            "SELECT COUNT(*) FROM sync_local_changes c JOIN workflows w ON w.id = c.record_id
             WHERE c.collection = 'workflow' AND w.cloud_owner_id IS NOT NULL"
        ),
        0,
        "a shared copy entered the personal change log"
    );

    // Personal workflows are untouched, whatever reuses their ids.
    for mine in personal.iter() {
        let (owner, revision): (Option<String>, String) = db
            .query_row("SELECT cloud_owner_id, current_revision_id FROM workflows WHERE id = ?1", params![mine.id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .expect("a personal workflow is never removed");
        assert_eq!(owner, None, "a personal workflow became shared");
        assert_eq!(revision, mine.revision_id, "a shared record rewrote a personal workflow");
        assert_eq!(workflows::grants_of(db, &mine.id, PERSON).unwrap(), mine.grants);
        assert_eq!(workflows::approved_by(db, &mine.revision_id, PERSON).unwrap(), mine.approved);
    }

    // Every shared copy is still mirrored by its owner; a forgotten owner has none.
    let mut statement = db.prepare("SELECT cloud_owner_id, id FROM workflows WHERE cloud_owner_id IS NOT NULL").unwrap();
    let copies: Vec<(String, String)> =
        statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().map(Result::unwrap).collect();
    for copy in &copies {
        assert!(mirrored.contains(copy), "a copy outlived its record: {copy:?}");
        assert!(personal.iter().all(|mine| mine.id != copy.1));
        if let Some(owner) = forgotten {
            assert_ne!(copy.0, owner, "a forgotten owner's workflow stayed");
        }
    }
});
