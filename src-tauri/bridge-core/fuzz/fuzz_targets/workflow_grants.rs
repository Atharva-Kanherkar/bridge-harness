//! Per-person "always allow" on raw bytes: whoever is signed in (or last
//! signed in, or nobody), whatever grants anyone holds and whatever tool a
//! workflow step asks for, a call is accepted without a card exactly when the
//! person on this Mac holds a grant for that exact tool identity, approves the
//! workflow's current revision, and the step may write on its server. Another
//! person's grant never accepts it, and an
//! accepted effect names the person. Signing in claims `local`'s grants and
//! nobody else's.
//!
//! The first input byte holds flags: bit 0 signed in, bit 1 a last person is
//! recorded, bit 2 sign in afterwards (claim `local`), bit 3 the person on this
//! Mac approves the current revision. The rest is split on
//! 0xFF into: signed-in id, last person id, grants, the asked tool, the step's
//! servers, the tool input text. Grants and servers are lists split on 0xFE;
//! a grant's first byte picks its holder (signed-in, last, `local`, another),
//! a server's first byte bit 0 turns writes on. An empty asked tool asks for
//! the first grant's tool.
#![no_main]

use std::collections::BTreeSet;
use std::sync::{Mutex, OnceLock};

use bridge_core::{workflow_run, workflow_trigger, workflows};
use bridge_protocol::messages as wire;
use chrono::Utc;
use libfuzzer_sys::fuzz_target;
use rusqlite::{params, Connection};

struct Fixture {
    db: Connection,
    workflow_id: String,
    run_id: String,
    revision_id: String,
}

fn definition(grants: Vec<wire::WorkflowGrant>) -> wire::WorkflowDefinition {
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
        grants,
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

/// One store and one running workflow session for the whole fuzz run.
fn fixture() -> &'static Mutex<Fixture> {
    static FIXTURE: OnceLock<Mutex<Fixture>> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        let dir = Box::leak(Box::new(tempfile::tempdir().unwrap()));
        let db = bridge_core::store::open(&dir.path().join("bridge.db")).unwrap();
        let grants = vec![wire::WorkflowGrant { server: "claude_ai_Slack".into(), read: true, write: wire::WorkflowWriteAccess::Ask }];
        let saved = workflows::save(&db, dir.path(), None, &definition(grants), workflows::CreatedBy::User).unwrap().workflow;
        workflows::approve(&db, &saved.id, &saved.revision_id).unwrap();
        let occasion = workflow_trigger::Occasion::manual(&saved.id, "r1");
        let claimed = match workflow_trigger::claim(&db, &saved.id, &occasion, false, Utc::now()).unwrap() {
            workflow_trigger::ClaimOutcome::Claimed(claimed) => claimed,
            other => panic!("{other:?}"),
        };
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth)
             VALUES('run-session',NULL,'claude','Workflow','working','reported','workflow',0)",
            [],
        )
        .unwrap();
        assert!(workflow_trigger::transition(
            &db,
            &claimed.run.id,
            &claimed.lease_owner,
            wire::WorkflowRunStatus::Running,
            Some("run-session"),
            Utc::now()
        )
        .unwrap());
        Mutex::new(Fixture { db, workflow_id: saved.id, run_id: claimed.run.id, revision_id: claimed.run.revision_id })
    })
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// `mcp__<server>__<tool>`, split at the first `__` after the prefix; both
/// parts non-empty. Written independently of `workflows::split_identity`.
fn server_of(identity: &str) -> Option<&str> {
    let rest = identity.strip_prefix("mcp__")?;
    let at = rest.find("__")?;
    let (server, tool) = (&rest[..at], &rest[at + 2..]);
    (!server.is_empty() && !tool.is_empty()).then_some(server)
}

/// The name the harness gives a configured server.
fn sanitized(server: &str) -> String {
    server.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect()
}

fn all_grants(db: &Connection) -> BTreeSet<(String, String)> {
    let mut statement = db.prepare("SELECT person_id, tool_identity FROM workflow_grants").unwrap();
    statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().collect::<Result<_, _>>().unwrap()
}

fuzz_target!(|data: &[u8]| {
    let Some((&flags, rest)) = data.split_first() else { return };
    let (signed_in, has_last, claim_after, approves) = (flags & 1 != 0, flags & 2 != 0, flags & 4 != 0, flags & 8 != 0);
    let mut parts = rest.split(|byte| *byte == 0xFF);
    let mut next = || parts.next().unwrap_or_default();
    let (signed_id, last_id, grant_bytes, asked_bytes, server_bytes, input_bytes) = (next(), next(), next(), next(), next(), next());
    let (signed_id, last_id) = (text(signed_id), text(last_id));

    let fixture = fixture().lock().unwrap();
    let db = &fixture.db;
    db.execute_batch(
        "DELETE FROM workflow_grants; DELETE FROM workflow_approvals; DELETE FROM workflow_run_effects;
         DELETE FROM bridge_account; DELETE FROM bridge_last_person; DELETE FROM sync_local_changes;",
    )
    .unwrap();
    if has_last {
        db.execute("INSERT INTO bridge_last_person(id, user_id) VALUES(1, ?1)", params![last_id]).unwrap();
    }
    if signed_in {
        db.execute(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, 'p@example.com', 'P', 'now')",
            params![signed_id],
        )
        .unwrap();
    }
    let person = if signed_in {
        signed_id.clone()
    } else if has_last {
        last_id.clone()
    } else {
        workflows::LOCAL_PERSON.to_owned()
    };
    assert_eq!(workflows::current_person(db).unwrap(), person);
    // Approval is the person's own: a grant skips a card only while its
    // person approves the current revision (one a pull added waits for it).
    if approves {
        workflows::approve_as(db, &fixture.workflow_id, &fixture.revision_id, &person).unwrap();
    }

    // The step's view of servers, stored on the run's revision.
    let servers: Vec<wire::WorkflowGrant> = if server_bytes.is_empty() {
        vec![wire::WorkflowGrant { server: "claude_ai_Slack".into(), read: true, write: wire::WorkflowWriteAccess::Ask }]
    } else {
        server_bytes
            .split(|byte| *byte == 0xFE)
            .filter_map(|entry| entry.split_first())
            .map(|(&mode, name)| wire::WorkflowGrant {
                server: text(name),
                read: true,
                write: if mode & 1 != 0 { wire::WorkflowWriteAccess::Ask } else { wire::WorkflowWriteAccess::Never },
            })
            .collect()
    };
    let mut stored = definition(servers.clone());
    // A definition's own list is never read, whatever it holds.
    stored.always_allow = vec![text(asked_bytes)];
    db.execute(
        "UPDATE workflow_revisions SET definition=?2 WHERE id=?1",
        params![fixture.revision_id, serde_json::to_string(&stored).unwrap()],
    )
    .unwrap();

    // Grants, held by whoever the first byte names.
    let mut held: BTreeSet<(String, String)> = BTreeSet::new();
    let mut first_identity = None;
    for entry in grant_bytes.split(|byte| *byte == 0xFE) {
        let Some((&who, identity)) = entry.split_first() else { continue };
        let holder = match who % 4 {
            0 => signed_id.clone(),
            1 => last_id.clone(),
            2 => workflows::LOCAL_PERSON.to_owned(),
            _ => format!("other-{}", who / 4),
        };
        let identity = text(identity);
        first_identity.get_or_insert_with(|| identity.clone());
        let fresh = held.insert((holder.clone(), identity.clone()));
        assert_eq!(workflows::grant(db, &fixture.workflow_id, &holder, &identity).unwrap(), fresh);
        assert!(!workflows::grant(db, &fixture.workflow_id, &holder, &identity).unwrap(), "a second grant is not new");
        assert!(workflows::has_grant(db, &fixture.workflow_id, &holder, &identity).unwrap());
    }
    assert_eq!(all_grants(db), held);
    let mine: Vec<String> = held.iter().filter(|(holder, _)| *holder == person).map(|(_, identity)| identity.clone()).collect();
    assert_eq!(workflows::grants_of(db, &fixture.workflow_id, &person).unwrap(), mine);

    let asked = if asked_bytes.is_empty() { first_identity.unwrap_or_default() } else { text(asked_bytes) };
    let input = text(input_bytes);
    let event = bridge_core::agent::normalize_claude_message(&serde_json::json!({
        "type": "control_request", "request_id": "wf-1",
        "request": { "subtype": "can_use_tool", "tool_name": asked, "tool_input": { "text": input }, "tool_use_id": "t1" }
    }))
    .into_iter()
    .find(|event| event.kind == "permission.requested");
    if let Some(event) = event {
        let Some(identity) = event.data.get("tool_name").and_then(serde_json::Value::as_str).map(str::to_owned) else {
            assert!(!matches!(
                workflow_run::permission_decision(db, "run-session", &event).unwrap(),
                Some(workflow_run::PermissionDecision::Accept(_))
            ));
            return;
        };
        let may_write = server_of(&identity).is_some_and(|server| {
            servers.iter().any(|grant| sanitized(&grant.server) == server && grant.write == wire::WorkflowWriteAccess::Ask)
        });
        let expected = may_write && approves && held.contains(&(person.clone(), identity.clone()));
        let decision = workflow_run::permission_decision(db, "run-session", &event).unwrap();
        let accepted = matches!(decision, Some(workflow_run::PermissionDecision::Accept(_)));
        assert_eq!(accepted, expected, "person {person:?} asked {identity:?}; grants {held:?}; decision {decision:?}");
        if !accepted {
            // Without an accept nothing is recorded as allowed.
            assert!(workflow_run::effects(db, &fixture.run_id).unwrap().iter().all(|(_, decision, _)| decision != "always_allowed"));
        } else {
            let people = workflow_run::effect_people(db, &fixture.run_id).unwrap();
            assert_eq!(people.len(), 1);
            assert_eq!(people[0].0, identity);
            assert_eq!(people[0].1, "always_allowed");
            assert_eq!(people[0].3.as_deref(), Some(person.as_str()), "the effect names the person whose grant accepted it");
        }
    }

    // Signing in claims `local`'s grants, and only `local`'s.
    if claim_after {
        workflows::claim_local(db, &signed_id).unwrap();
        let expected: BTreeSet<(String, String)> = if signed_id == workflows::LOCAL_PERSON {
            held.clone()
        } else {
            held.iter()
                .map(|(holder, identity)| {
                    if holder == workflows::LOCAL_PERSON { (signed_id.clone(), identity.clone()) } else { (holder.clone(), identity.clone()) }
                })
                .collect()
        };
        assert_eq!(all_grants(db), expected);
    }
});
