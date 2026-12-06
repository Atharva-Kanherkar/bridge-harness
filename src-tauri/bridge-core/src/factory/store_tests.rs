use super::*;
use crate::factory::policy_merge::{PolicyConstraints, PolicyLayerKind};
use chrono::TimeZone;
use std::path::Path;

pub(crate) fn t0() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 12, 5, 9, 0, 0).single().unwrap()
}

pub(crate) fn at(seconds: i64) -> DateTime<Utc> {
    t0() + Duration::seconds(seconds)
}

pub(crate) fn memory_db() -> Connection {
    crate::store::open(Path::new(":memory:")).unwrap()
}

pub(crate) fn solo() -> OwnerScope {
    OwnerScope::new("owner-solo", None)
}

pub(crate) fn person() -> Actor {
    Actor::Person("p1".into())
}

pub(crate) fn agent() -> Actor {
    Actor::Agent("builder".into())
}

pub(crate) fn blueprint_reply(tasks: &[(&str, &[&str])]) -> String {
    let tasks: Vec<Value> = tasks
        .iter()
        .map(|(key, depends)| json!({"key": key, "title": format!("Do {key}"), "risk": "medium", "dependsOn": depends}))
        .collect();
    let body = json!({"version": 1, "title": "Onboarding", "goal": "First chat in 60s", "summary": "Three steps.", "tasks": tasks});
    format!("Plan below.\n\n```bridge-factory-blueprint\n{body}\n```\n")
}

pub(crate) fn prototype_reply(title: &str) -> String {
    let body = json!({"version": 1, "title": title, "summary": "s", "approach": "a", "estimatedTasks": 2});
    format!("```bridge-factory-prototype\n{body}\n```")
}

pub(crate) fn started(db: &Connection, scope: &OwnerScope, tier: AutonomyTier) -> FactoryRun {
    let initiative = create_initiative(db, scope, &person(), "Ship onboarding", "New users chat in 60s", None, t0()).unwrap();
    start_run(
        db,
        scope,
        &person(),
        &StartRun { initiative_id: initiative.id, autonomy_tier: Some(tier), ..Default::default() },
        &[],
        t0(),
    )
    .unwrap()
}

fn kinds(db: &Connection, scope: &OwnerScope, run_id: &str) -> Vec<String> {
    list_audit_events(db, scope, Some(run_id)).unwrap().into_iter().map(|event| event.event_kind).collect()
}

fn table_columns(db: &Connection, table: &str) -> Vec<String> {
    let mut statement = db.prepare(&format!("PRAGMA table_info({table})")).unwrap();
    let columns = statement.query_map([], |row| row.get::<_, String>(1)).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
    columns
}

const TABLES: [&str; 7] = [
    "factory_initiatives",
    "factory_runs",
    "factory_revisions",
    "factory_tasks",
    "factory_decisions",
    "factory_outbox",
    "factory_audit_events",
];

#[test]
fn migration_creates_every_table_with_owner_columns() {
    let db = memory_db();
    for table in TABLES {
        let columns = table_columns(&db, table);
        assert!(columns.contains(&"owner_id".to_owned()), "{table}: {columns:?}");
        assert!(columns.contains(&"org_id".to_owned()), "{table}: {columns:?}");
    }
    let runs = table_columns(&db, "factory_runs");
    for column in [
        "initiative_id",
        "project_id",
        "trail_id",
        "workflow_ref",
        "autonomy_tier",
        "stage",
        "overlay",
        "blueprint_revision_id",
        "runner_id",
        "policy_hash",
        "budget_usd_cents",
        "budget_tokens",
        "spent_usd_cents",
        "spent_tokens",
        "lease_holder",
        "lease_expires_at",
    ] {
        assert!(runs.contains(&column.to_owned()), "factory_runs.{column}");
    }
    let outbox = table_columns(&db, "factory_outbox");
    for column in ["idempotency_key", "kind", "payload_json", "status", "attempts", "next_retry_at", "last_error"] {
        assert!(outbox.contains(&column.to_owned()), "factory_outbox.{column}");
    }
    let audit = table_columns(&db, "factory_audit_events");
    for column in ["actor_id", "event_kind", "payload_json", "prev_hash", "event_hash", "seq"] {
        assert!(audit.contains(&column.to_owned()), "factory_audit_events.{column}");
    }
    // Enum columns refuse values the machine does not know.
    let initiative = create_initiative(&db, &solo(), &person(), "T", "G", None, t0()).unwrap();
    let refused = db.execute("UPDATE factory_initiatives SET status = 'deleted' WHERE id = ?1", params![initiative.id]);
    assert!(refused.is_err());
    let run = started(&db, &solo(), AutonomyTier::L1);
    for (column, value) in [("stage", "shipping"), ("overlay", "sleeping"), ("autonomy_tier", "l5")] {
        let refused = db.execute(&format!("UPDATE factory_runs SET {column} = ?2 WHERE id = ?1"), params![run.id, value]);
        assert!(refused.is_err(), "{column} = {value}");
    }
}

#[test]
fn migration_is_idempotent() {
    let mut db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    let tx = db.transaction().unwrap();
    install_store(&tx).unwrap();
    install_store(&tx).unwrap();
    install_p3(&tx).unwrap();
    install_p3(&tx).unwrap();
    tx.commit().unwrap();
    assert_eq!(get_run(&db, &solo(), &run.id).unwrap().unwrap(), run);
}

#[test]
fn solo_run_binds_the_personal_owner_with_null_org() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    assert_eq!(run.owner_id, "owner-solo");
    assert_eq!(run.org_id, None);
    assert_eq!(run.stage, RunStage::Shaping);
    assert_eq!(run.overlay, RunOverlay::Running);
    assert_eq!(run.autonomy_tier, AutonomyTier::L1);
    assert_eq!(run.autonomy_ceiling, AutonomyTier::L4);
    assert_eq!(run.created_by, "person:p1");
    assert!(crate::factory::canonical::is_sha256_hex(&run.policy_hash));
    assert_eq!(run.policy_hash, EffectivePolicy::platform_defaults().hash().unwrap());
    let org = OwnerScope::new("owner-team", Some("org-1".into()));
    let team_run = started(&db, &org, AutonomyTier::L2);
    assert_eq!((team_run.owner_id.as_str(), team_run.org_id.as_deref()), ("owner-team", Some("org-1")));
    // The run starts with one audited event and one queued notification.
    assert_eq!(kinds(&db, &solo(), &run.id), vec!["run_started"]);
    let outbox = list_outbox(&db, &run.id).unwrap();
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].kind, OUTBOX_NOTIFY_RUN_CHANGED);
    assert_eq!(outbox[0].owner_id, "owner-solo");
    assert_eq!(outbox[0].status, OutboxStatus::Pending);
}

#[test]
fn another_owner_sees_nothing() {
    let db = memory_db();
    let mine = solo();
    let theirs = OwnerScope::new("owner-other", None);
    let run = started(&db, &mine, AutonomyTier::L1);
    let revision = record_blueprint(&db, &mine, &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    let decision = create_decision(
        &db,
        &mine,
        &run.id,
        &agent(),
        &NewDecision { kind: "merge".into(), question: "Merge?".into(), options: vec!["yes".into(), "no".into()], ..Default::default() },
        at(2),
    )
    .unwrap();

    assert!(list_initiatives(&db, &theirs, true).unwrap().is_empty());
    assert!(get_initiative(&db, &theirs, &run.initiative_id).unwrap().is_none());
    assert!(get_run(&db, &theirs, &run.id).unwrap().is_none());
    assert!(list_runs(&db, &theirs, None, true).unwrap().is_empty());
    assert!(get_revision(&db, &theirs, &revision.id).unwrap().is_none());
    assert!(list_revisions(&db, &theirs, &run.id).unwrap().is_empty());
    assert!(list_decisions(&db, &theirs, &run.id).unwrap().is_empty());
    assert!(list_audit_events(&db, &theirs, None).unwrap().is_empty());
    let claim = claim_due(&db, "w", at(3), Duration::seconds(30), 1).unwrap().remove(0);
    let fence = OutboxFence { item_id: &claim.id, worker: "w", attempt: claim.attempts };
    for result in [
        apply_command(&db, &theirs, &run.id, &person(), &RunCommand::Pause, at(3)).map(|_| ()),
        approve_blueprint(&db, &theirs, &run.id, &revision.id, &revision.sha256, &person(), at(3)).map(|_| ()),
        resolve_decision(&db, &theirs, &decision.id, "yes", &person(), at(3)).map(|_| ()),
        record_blueprint(&db, &theirs, &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(3)).map(|_| ()),
        acquire_run_lease(&db, &theirs, &run.id, "w", at(3), Duration::seconds(30)).map(|_| ()),
        set_revision_note(&db, &theirs, &revision.id, "page", fence).map(|_| ()),
        start_run(&db, &theirs, &person(), &StartRun { initiative_id: run.initiative_id.clone(), ..Default::default() }, &[], at(3)).map(|_| ()),
    ] {
        assert_eq!(result.unwrap_err().code(), "not_found");
    }
    assert_eq!(get_run(&db, &mine, &run.id).unwrap().unwrap().overlay, RunOverlay::Running, "nothing changed");
    assert!(get_decision(&db, &mine, &decision.id).unwrap().unwrap().answer.is_none());
    assert_eq!(list_audit_events(&db, &theirs, None).unwrap().len(), 0, "the other owner's chain stays empty");
}

#[test]
fn initiatives_validate_and_list_newest_first() {
    let db = memory_db();
    assert_eq!(create_initiative(&db, &solo(), &person(), "  ", "g", None, t0()).unwrap_err().code(), "invalid");
    assert_eq!(create_initiative(&db, &solo(), &person(), "t", "", None, t0()).unwrap_err().code(), "invalid");
    assert_eq!(
        create_initiative(&db, &solo(), &person(), &"t".repeat(MAX_FACTORY_TITLE_CHARS + 1), "g", None, t0()).unwrap_err().code(),
        "invalid"
    );
    assert_eq!(create_initiative(&db, &solo(), &person(), "t", "g", Some(-1), t0()).unwrap_err().code(), "invalid");
    let first = create_initiative(&db, &solo(), &person(), "  First  ", "g", Some(500), t0()).unwrap();
    assert_eq!(first.title, "First");
    assert_eq!(first.budget_usd_cents, Some(500));
    assert_eq!(first.status, FactoryInitiativeStatus::Active);
    let second = create_initiative(&db, &solo(), &person(), "Second", "g", None, at(5)).unwrap();
    let listed: Vec<String> = list_initiatives(&db, &solo(), false).unwrap().into_iter().map(|initiative| initiative.id).collect();
    assert_eq!(listed, vec![second.id.clone(), first.id.clone()]);
    db.execute("UPDATE factory_initiatives SET status = 'archived' WHERE id = ?1", params![first.id]).unwrap();
    assert_eq!(list_initiatives(&db, &solo(), false).unwrap().len(), 1);
    assert_eq!(list_initiatives(&db, &solo(), true).unwrap().len(), 2);
    let refused = start_run(&db, &solo(), &person(), &StartRun { initiative_id: first.id, ..Default::default() }, &[], at(6));
    assert_eq!(refused.unwrap_err().code(), "invalid");
}

#[test]
fn start_run_refuses_a_tier_or_budget_above_policy_and_audits_it() {
    let db = memory_db();
    let initiative = create_initiative(&db, &solo(), &person(), "T", "G", None, t0()).unwrap();
    let layers = [PolicyLayer {
        kind: PolicyLayerKind::LockedOrg,
        source: "acme".into(),
        constraints: PolicyConstraints {
            max_autonomy_tier: Some(AutonomyTier::L2),
            max_budget_usd_cents: Some(1000),
            ..Default::default()
        },
    }];
    let request = |tier, budget| StartRun {
        initiative_id: initiative.id.clone(),
        autonomy_tier: Some(tier),
        budget_usd_cents: budget,
        ..Default::default()
    };
    let error = start_run(&db, &solo(), &person(), &request(AutonomyTier::L3, None), &layers, at(1)).unwrap_err();
    assert_eq!(error.code(), "tier_above_policy");
    let error = start_run(&db, &solo(), &person(), &request(AutonomyTier::L2, Some(1001)), &layers, at(2)).unwrap_err();
    assert_eq!(error.code(), "budget_above_policy");
    let error = start_run(&db, &solo(), &person(), &request(AutonomyTier::L1, Some(-5)), &[], at(2)).unwrap_err();
    assert_eq!(error.code(), "invalid");
    let loosen = [
        layers[0].clone(),
        PolicyLayer {
            kind: PolicyLayerKind::Repo,
            source: "repo".into(),
            constraints: PolicyConstraints { max_autonomy_tier: Some(AutonomyTier::L4), ..Default::default() },
        },
    ];
    assert_eq!(start_run(&db, &solo(), &person(), &request(AutonomyTier::L1, None), &loosen, at(3)).unwrap_err().code(), "loosening");
    assert!(list_runs(&db, &solo(), None, true).unwrap().is_empty(), "no run row was written");
    let audit = list_audit_events(&db, &solo(), None).unwrap();
    let rejected: Vec<String> = audit
        .iter()
        .filter(|event| event.event_kind == "transition_rejected")
        .map(|event| serde_json::from_str::<Value>(&event.payload_json).unwrap()["code"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(rejected, vec!["tier_above_policy", "budget_above_policy", "invalid", "loosening"]);
    // Within policy: the budget defaults to the policy's cap.
    let run = start_run(&db, &solo(), &person(), &request(AutonomyTier::L2, None), &layers, at(4)).unwrap();
    assert_eq!(run.budget_usd_cents, Some(1000));
    assert_eq!(run.budget_tokens, None);
    assert_eq!(run.autonomy_ceiling, AutonomyTier::L2);
    let defaulted = start_run(&db, &solo(), &person(), &StartRun { initiative_id: initiative.id.clone(), ..Default::default() }, &[], at(5)).unwrap();
    assert_eq!(defaulted.autonomy_tier, AutonomyTier::L1);
    assert_eq!(verify_audit_chain(&db, "owner-solo").unwrap(), audit.len() + 2);
}

#[test]
fn multiple_prototype_takes_are_stored() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    let first = record_prototype_take(&db, &solo(), &run.id, &agent(), &prototype_reply("Wizard"), at(1)).unwrap();
    assert_eq!(get_run(&db, &solo(), &run.id).unwrap().unwrap().stage, RunStage::Prototyping);
    let second = record_prototype_take(&db, &solo(), &run.id, &agent(), &prototype_reply("Single page"), at(2)).unwrap();
    let third = record_prototype_take(&db, &solo(), &run.id, &agent(), &prototype_reply("Chat-first"), at(3)).unwrap();
    let revisions = list_revisions(&db, &solo(), &run.id).unwrap();
    assert_eq!(revisions.iter().map(|revision| revision.id.clone()).collect::<Vec<_>>(), vec![first.id.clone(), second.id, third.id]);
    assert!(revisions.iter().all(|revision| revision.kind == FactoryRevisionKind::PrototypeTake));
    assert!(revisions.iter().all(|revision| revision.approved_at.is_none()));
    assert!(first.markdown.starts_with("# Prototype take: Wizard"));
    assert_eq!(first.sha256, sha256_hex(first.structured_json.as_bytes()));
    // One note to write per take, and every take is announced, not only the
    // first one that moved the stage.
    let outbox = list_outbox(&db, &run.id).unwrap();
    assert_eq!(outbox.iter().filter(|item| item.kind == OUTBOX_MATERIALIZE_NOTE).count(), 3);
    assert_eq!(outbox.iter().filter(|item| item.kind == OUTBOX_NOTIFY_RUN_CHANGED).count(), 4, "start and three takes");
    // A Blueprint ends prototyping; takes are refused after it.
    record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(4)).unwrap();
    let error = record_prototype_take(&db, &solo(), &run.id, &agent(), &prototype_reply("Late"), at(5)).unwrap_err();
    assert_eq!(error.code(), "wrong_stage");
}

#[test]
fn a_repaired_reply_is_recorded_with_its_repairs() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    let body = json!({"blueprint": {"title": "T", "goal": "G", "summary": "S", "autonomyTier": "l4",
        "tasks": [{"id": "a", "title": "A", "risk": "Low"}, {"key": "b", "title": "B", "depends_on": "a"}]}});
    let revision = record_blueprint(&db, &solo(), &run.id, &agent(), &format!("```json\n{body}\n```"), at(1)).unwrap();
    assert!(!revision.structured_json.contains("autonomy"), "{}", revision.structured_json);
    assert!(revision.structured_json.contains("\"risk\":\"high\""), "a missing risk is high: {}", revision.structured_json);
    let audited = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().into_iter().find(|event| event.event_kind == "revision_recorded").unwrap();
    let payload: Value = serde_json::from_str(&audited.payload_json).unwrap();
    let repairs: Vec<(String, String)> = payload["repairs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|repair| (repair["path"].as_str().unwrap().to_owned(), repair["code"].as_str().unwrap().to_owned()))
        .collect();
    for expected in [
        ("", "unlabelled_fence"),
        ("", "unwrapped"),
        ("autonomyTier", "field_ignored"),
        ("version", "version_defaulted"),
        ("tasks[0].id", "key_renamed"),
        ("tasks[0].risk", "enum_case"),
        ("tasks[1].depends_on", "key_renamed"),
        ("tasks[1].dependsOn", "list_from_string"),
        ("tasks[1].risk", "risk_defaulted"),
    ] {
        assert!(repairs.contains(&(expected.0.to_owned(), expected.1.to_owned())), "{expected:?} in {repairs:?}");
    }
    // A clean reply records an empty list.
    let clean = started(&db, &solo(), AutonomyTier::L1);
    record_blueprint(&db, &solo(), &clean.id, &agent(), &blueprint_reply(&[("a", &[])]), at(2)).unwrap();
    let audited = list_audit_events(&db, &solo(), Some(&clean.id)).unwrap().into_iter().find(|event| event.event_kind == "revision_recorded").unwrap();
    assert_eq!(serde_json::from_str::<Value>(&audited.payload_json).unwrap()["repairs"], json!([]));
}

#[test]
fn a_bad_reply_is_refused_audited_and_changes_nothing() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    let error = record_blueprint(&db, &solo(), &run.id, &agent(), "I think we should just build it.", at(1)).unwrap_err();
    assert_eq!(error.code(), "missing_block");
    let cyclic = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &["b"]), ("b", &["a"])]), at(2)).unwrap_err();
    assert_eq!(cyclic.code(), "cyclic_dependencies");
    let body = json!({"version": 1, "title": "T", "goal": "G", "summary": "S",
        "tasks": [{"key": "a", "title": "A", "risk": "extreme", "dependsOn": ["ghost"]}]});
    let unknown = record_blueprint(&db, &solo(), &run.id, &agent(), &format!("```bridge-factory-blueprint\n{body}\n```"), at(3)).unwrap_err();
    // The first problem's code, and every problem in the repair prompt.
    assert_eq!(unknown.code(), "invalid_risk");
    let message = unknown.to_string();
    assert!(message.starts_with("Bridge could not accept your Blueprint."), "{message}");
    assert!(message.contains("- tasks[0].risk:") && message.contains("- tasks[0].dependsOn[0]:"), "{message}");
    assert!(message.contains("Task keys in your Blueprint: a."), "{message}");
    let audited = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().pop().unwrap();
    let payload: Value = serde_json::from_str(&audited.payload_json).unwrap();
    assert_eq!(payload["code"], "invalid_risk");
    assert_eq!(payload["message"], message);
    assert!(list_revisions(&db, &solo(), &run.id).unwrap().is_empty());
    assert_eq!(get_run(&db, &solo(), &run.id).unwrap().unwrap().stage, RunStage::Shaping);
    assert_eq!(kinds(&db, &solo(), &run.id), vec!["run_started", "transition_rejected", "transition_rejected", "transition_rejected"]);
    // A paused run takes no revisions.
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Pause, at(4)).unwrap();
    let paused = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(5)).unwrap_err();
    assert_eq!(paused.code(), "run_not_running");
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(6)).unwrap();
    let stopped = record_prototype_take(&db, &solo(), &run.id, &agent(), &prototype_reply("x"), at(7)).unwrap_err();
    assert_eq!(stopped.code(), "run_terminal");
}

#[test]
fn approving_pins_the_sha_and_expands_tasks() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let draft = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    let revision =
        record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("db", &[]), ("api", &["db"]), ("ui", &["api", "db"])]), at(2)).unwrap();
    assert_ne!(draft.sha256, revision.sha256);
    assert_eq!(get_run(&db, &solo(), &run.id).unwrap().unwrap().stage, RunStage::Blueprint);
    let (approved, tasks) = approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(3)).unwrap();
    assert_eq!(approved.blueprint_revision_id.as_deref(), Some(revision.id.as_str()));
    assert_eq!(approved.blueprint_sha256.as_deref(), Some(revision.sha256.as_str()));
    assert_eq!(approved.stage, RunStage::Blueprint, "approval pins; advancing is its own step");
    let stored = get_revision(&db, &solo(), &revision.id).unwrap().unwrap();
    assert_eq!(stored.approved_by.as_deref(), Some("person:p1"));
    assert_eq!(stored.approved_at, Some(stamp(at(3))));
    assert!(get_revision(&db, &solo(), &draft.id).unwrap().unwrap().approved_at.is_none());
    let summary: Vec<(String, TaskState, Vec<String>)> =
        tasks.iter().map(|task| (task.key.clone(), task.state, task.depends_on.clone())).collect();
    assert_eq!(
        summary,
        vec![
            ("db".into(), TaskState::Ready, vec![]),
            ("api".into(), TaskState::Pending, vec!["db".into()]),
            ("ui".into(), TaskState::Pending, vec!["api".into(), "db".into()]),
        ]
    );
    assert!(tasks.iter().all(|task| task.attempt == 0 && task.max_attempts == DEFAULT_TASK_MAX_ATTEMPTS));
    assert!(tasks.iter().all(|task| task.risk_class == machine::RiskClass::Medium && task.run_id == run.id));
    assert_eq!(tasks[0].title, "Do db");
    // Now build is allowed, and a second approval is refused.
    let built = apply_command(&db, &solo(), &run.id, &agent(), &RunCommand::Advance { to: RunStage::Build }, at(4)).unwrap();
    assert_eq!(built.stage, RunStage::Build);
    let again = approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(5)).unwrap_err();
    assert_eq!(again.code(), "wrong_stage");
    assert_eq!(list_tasks(&db, &solo(), &run.id).unwrap().len(), 3, "no tasks were added twice");
}

#[test]
fn a_second_approval_in_the_blueprint_stage_is_refused() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let first = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    let second = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("b", &[])]), at(2)).unwrap();
    approve_blueprint(&db, &solo(), &run.id, &first.id, &first.sha256, &person(), at(3)).unwrap();
    let error = approve_blueprint(&db, &solo(), &run.id, &second.id, &second.sha256, &person(), at(4)).unwrap_err();
    assert_eq!(error.code(), "blueprint_already_approved");
    let error = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("c", &[])]), at(5)).unwrap_err();
    assert_eq!(error.code(), "blueprint_already_approved");
    let tasks: Vec<String> = list_tasks(&db, &solo(), &run.id).unwrap().into_iter().map(|task| task.key).collect();
    assert_eq!(tasks, vec!["a"]);
}

#[test]
fn approval_with_a_wrong_or_tampered_sha_writes_nothing() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let revision = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[]), ("b", &["a"])]), at(1)).unwrap();
    let wrong = approve_blueprint(&db, &solo(), &run.id, &revision.id, &"0".repeat(64), &person(), at(2)).unwrap_err();
    assert_eq!(wrong.code(), "sha_mismatch");
    // Someone edits the stored document behind Bridge's back.
    let tampered = revision.structured_json.replace("\"medium\"", "\"low\"");
    assert_ne!(tampered, revision.structured_json);
    db.execute("UPDATE factory_revisions SET structured_json = ?2 WHERE id = ?1", params![revision.id, tampered]).unwrap();
    let error = approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(3)).unwrap_err();
    assert_eq!(error.code(), "sha_mismatch");
    // Re-hashing the tampered body does not help: the person reviewed the old hash.
    let rehashed = sha256_hex(tampered.as_bytes());
    db.execute("UPDATE factory_revisions SET sha256 = ?2 WHERE id = ?1", params![revision.id, rehashed]).unwrap();
    let error = approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(4)).unwrap_err();
    assert_eq!(error.code(), "sha_mismatch");
    // A stored document that no longer validates is refused even when hashes agree.
    let invalid = r#"{"goal":"G","summary":"S","tasks":[],"title":"T","version":1}"#;
    db.execute("UPDATE factory_revisions SET structured_json = ?2, sha256 = ?3 WHERE id = ?1", params![revision.id, invalid, sha256_hex(invalid.as_bytes())]).unwrap();
    let error = approve_blueprint(&db, &solo(), &run.id, &revision.id, &sha256_hex(invalid.as_bytes()), &person(), at(5)).unwrap_err();
    assert_eq!(error.code(), "no_tasks");
    let after = get_run(&db, &solo(), &run.id).unwrap().unwrap();
    assert_eq!(after.blueprint_revision_id, None);
    assert!(list_tasks(&db, &solo(), &run.id).unwrap().is_empty());
    assert!(get_revision(&db, &solo(), &revision.id).unwrap().unwrap().approved_at.is_none());
    assert_eq!(
        kinds(&db, &solo(), &run.id).iter().filter(|kind| *kind == "transition_rejected").count(),
        4,
        "every refusal is audited"
    );
}

#[test]
fn approving_a_prototype_take_is_rejected() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let take = record_prototype_take(&db, &solo(), &run.id, &agent(), &prototype_reply("Wizard"), at(1)).unwrap();
    record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(2)).unwrap();
    let error = approve_blueprint(&db, &solo(), &run.id, &take.id, &take.sha256, &person(), at(3)).unwrap_err();
    assert_eq!(error.code(), "not_a_blueprint");
    // A revision of another run is not found from this one.
    let other = started(&db, &solo(), AutonomyTier::L2);
    let elsewhere = record_blueprint(&db, &solo(), &other.id, &agent(), &blueprint_reply(&[("a", &[])]), at(4)).unwrap();
    let error = approve_blueprint(&db, &solo(), &run.id, &elsewhere.id, &elsewhere.sha256, &person(), at(5)).unwrap_err();
    assert_eq!(error.code(), "not_found");
    assert!(get_run(&db, &solo(), &other.id).unwrap().unwrap().blueprint_revision_id.is_none());
}

#[test]
fn policy_can_hold_blueprint_approval_for_a_person() {
    let db = memory_db();
    let initiative = create_initiative(&db, &solo(), &person(), "T", "G", None, t0()).unwrap();
    let layers = [PolicyLayer {
        kind: PolicyLayerKind::Team,
        source: "team".into(),
        constraints: PolicyConstraints { require_human_blueprint_approval: Some(true), ..Default::default() },
    }];
    let run = start_run(&db, &solo(), &person(), &StartRun { initiative_id: initiative.id, ..Default::default() }, &layers, t0()).unwrap();
    let revision = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    let error = approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &agent(), at(2)).unwrap_err();
    assert_eq!(error.code(), "human_approval_required");
    assert!(approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(3)).is_ok());
}

#[test]
fn rejected_transition_is_audited_and_leaves_the_run_unchanged() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    let before = get_run(&db, &solo(), &run.id).unwrap().unwrap();
    // Straight to build, no Blueprint.
    let error = apply_command(&db, &solo(), &run.id, &agent(), &RunCommand::Advance { to: RunStage::Build }, at(1)).unwrap_err();
    assert_eq!(error.code(), "invalid_stage_transition");
    record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(2)).unwrap();
    let error = apply_command(&db, &solo(), &run.id, &agent(), &RunCommand::Advance { to: RunStage::Build }, at(3)).unwrap_err();
    assert_eq!(error.code(), "blueprint_not_approved");
    // The agent tries to promote itself.
    let error =
        apply_command(&db, &solo(), &run.id, &agent(), &RunCommand::SetAutonomyTier { tier: AutonomyTier::L3 }, at(4)).unwrap_err();
    assert_eq!(error.code(), "self_promotion");
    // Approval only goes through approve_blueprint.
    let error = apply_command(&db, &solo(), &run.id, &person(), &RunCommand::ApproveBlueprint, at(5)).unwrap_err();
    assert_eq!(error.code(), "invalid");
    let after = get_run(&db, &solo(), &run.id).unwrap().unwrap();
    assert_eq!(after.stage, RunStage::Blueprint);
    assert_eq!(after.autonomy_tier, before.autonomy_tier);
    assert_eq!(after.blueprint_revision_id, None);
    let events = list_audit_events(&db, &solo(), Some(&run.id)).unwrap();
    let rejected: Vec<(String, String)> = events
        .iter()
        .filter(|event| event.event_kind == "transition_rejected")
        .map(|event| {
            let payload: Value = serde_json::from_str(&event.payload_json).unwrap();
            (event.actor_id.clone(), payload["code"].as_str().unwrap().to_owned())
        })
        .collect();
    assert_eq!(
        rejected,
        vec![
            ("agent:builder".to_owned(), "invalid_stage_transition".to_owned()),
            ("agent:builder".to_owned(), "blueprint_not_approved".to_owned()),
            ("agent:builder".to_owned(), "self_promotion".to_owned()),
            ("person:p1".to_owned(), "invalid".to_owned()),
        ]
    );
    // Refusals queue nothing: one note and two run notifications so far.
    assert_eq!(list_outbox(&db, &run.id).unwrap().len(), 3);
}

#[test]
fn accepted_transitions_audit_both_sides_and_notify() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let paused = apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Pause, at(1)).unwrap();
    assert_eq!(paused.overlay, RunOverlay::Paused);
    assert_eq!(paused.updated_at, stamp(at(1)));
    let resumed = apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Resume, at(2)).unwrap();
    assert_eq!(resumed.overlay, RunOverlay::Running);
    let lowered = apply_command(&db, &solo(), &run.id, &agent(), &RunCommand::SetAutonomyTier { tier: AutonomyTier::L0 }, at(3)).unwrap();
    assert_eq!(lowered.autonomy_tier, AutonomyTier::L0);
    let raised = apply_command(&db, &solo(), &run.id, &person(), &RunCommand::SetAutonomyTier { tier: AutonomyTier::L4 }, at(4)).unwrap();
    assert_eq!(raised.autonomy_tier, AutonomyTier::L4);
    let events = list_audit_events(&db, &solo(), Some(&run.id)).unwrap();
    let paused_event = events.iter().find(|event| event.event_kind == "run_paused").unwrap();
    let payload: Value = serde_json::from_str(&paused_event.payload_json).unwrap();
    assert_eq!(payload["from"]["overlay"], "running");
    assert_eq!(payload["to"]["overlay"], "paused");
    assert_eq!(payload["command"], "pause");
    let notifications = list_outbox(&db, &run.id).unwrap().into_iter().filter(|item| item.kind == OUTBOX_NOTIFY_RUN_CHANGED).count();
    assert_eq!(notifications, 5, "start plus four changes");
    let stopped = apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(5)).unwrap();
    assert_eq!(stopped.overlay, RunOverlay::Stopped);
    assert!(list_runs(&db, &solo(), None, false).unwrap().is_empty());
    assert_eq!(list_runs(&db, &solo(), None, true).unwrap().len(), 1);
    assert_eq!(list_runs(&db, &solo(), Some(&run.initiative_id), true).unwrap().len(), 1);
    assert!(list_runs(&db, &solo(), Some("other"), true).unwrap().is_empty());
}

#[test]
fn audit_chain_verifies_and_detects_edits_deletes_and_reorders() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    for (seconds, command) in [(1, RunCommand::Pause), (2, RunCommand::Resume), (3, RunCommand::Pause)] {
        apply_command(&db, &solo(), &run.id, &person(), &command, at(seconds)).unwrap();
    }
    // Another owner's chain is separate and starts at the genesis hash.
    started(&db, &OwnerScope::new("owner-b", None), AutonomyTier::L0);
    let events = list_audit_events(&db, &solo(), None).unwrap();
    assert_eq!(events.iter().map(|event| event.seq).collect::<Vec<_>>(), vec![1, 2, 3, 4, 5]);
    assert_eq!(events[0].prev_hash, GENESIS_HASH);
    for pair in events.windows(2) {
        assert_eq!(pair[1].prev_hash, pair[0].event_hash);
    }
    assert_eq!(verify_audit_chain(&db, "owner-solo").unwrap(), 5);
    assert_eq!(verify_audit_chain(&db, "owner-b").unwrap(), 2);
    assert_eq!(list_audit_events(&db, &OwnerScope::new("owner-b", None), None).unwrap()[0].prev_hash, GENESIS_HASH);
    assert_eq!(verify_audit_chain(&db, "nobody").unwrap(), 0);

    let snapshot: Vec<AuditEvent> = events.clone();
    let restore = |db: &Connection| {
        db.execute("DELETE FROM factory_audit_events WHERE owner_id = 'owner-solo'", []).unwrap();
        for event in &snapshot {
            db.execute(
                &format!("INSERT INTO factory_audit_events({AUDIT_COLUMNS}) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"),
                params![
                    event.id, event.org_id, event.owner_id, event.seq, event.run_id, event.task_id, event.actor_id, event.event_kind,
                    event.payload_json, event.prev_hash, event.event_hash, event.created_at
                ],
            )
            .unwrap();
        }
        assert_eq!(verify_audit_chain(db, "owner-solo").unwrap(), 5);
    };
    let broken = |db: &Connection| match verify_audit_chain(db, "owner-solo").unwrap_err() {
        FactoryError::AuditChainBroken { seq, reason } => (seq, reason),
        other => panic!("{other:?}"),
    };

    db.execute("UPDATE factory_audit_events SET payload_json = '{}' WHERE owner_id = 'owner-solo' AND seq = 3", []).unwrap();
    assert_eq!(broken(&db), (3, "its contents were changed"));
    restore(&db);
    db.execute("UPDATE factory_audit_events SET actor_id = 'person:mallory' WHERE owner_id = 'owner-solo' AND seq = 2", []).unwrap();
    assert_eq!(broken(&db), (2, "its contents were changed"));
    restore(&db);
    db.execute("DELETE FROM factory_audit_events WHERE owner_id = 'owner-solo' AND seq = 2", []).unwrap();
    assert_eq!(broken(&db), (2, "an event is missing"));
    restore(&db);
    // Swap two events' places: both the order and the hashes give it away.
    db.execute("UPDATE factory_audit_events SET seq = 100 WHERE owner_id = 'owner-solo' AND seq = 3", []).unwrap();
    db.execute("UPDATE factory_audit_events SET seq = 3 WHERE owner_id = 'owner-solo' AND seq = 4", []).unwrap();
    db.execute("UPDATE factory_audit_events SET seq = 4 WHERE owner_id = 'owner-solo' AND seq = 100", []).unwrap();
    assert_eq!(broken(&db).0, 3);
    restore(&db);
    // Recomputing one event's hash after an edit still breaks the next link.
    let mut edited = snapshot[1].clone();
    edited.payload_json = "{\"command\":\"stop\"}".into();
    edited.event_hash = audit_event_hash(&edited);
    db.execute(
        "UPDATE factory_audit_events SET payload_json = ?2, event_hash = ?3 WHERE id = ?1",
        params![edited.id, edited.payload_json, edited.event_hash],
    )
    .unwrap();
    assert_eq!(broken(&db), (3, "it does not follow the previous event"));
    restore(&db);
    // The chain cannot be forked: a duplicate sequence number is refused.
    let duplicate = db.execute(
        "INSERT INTO factory_audit_events(id, owner_id, seq, actor_id, event_kind, payload_json, prev_hash, event_hash, created_at)
         VALUES('dup', 'owner-solo', 2, 'x', 'x', '{}', 'x', 'x', 'x')",
        [],
    );
    assert!(duplicate.is_err());
}

#[test]
fn audit_hash_covers_every_field() {
    let base = AuditEvent {
        id: "id".into(),
        org_id: Some("org".into()),
        owner_id: "owner".into(),
        seq: 1,
        run_id: Some("run".into()),
        task_id: Some("task".into()),
        actor_id: "person:p".into(),
        event_kind: "run_paused".into(),
        payload_json: "{}".into(),
        prev_hash: GENESIS_HASH.into(),
        event_hash: String::new(),
        created_at: "2026-12-05T09:00:00.000Z".into(),
    };
    let hash = audit_event_hash(&base);
    let mut same = base.clone();
    same.id = "another id".into();
    same.event_hash = "ignored".into();
    assert_eq!(audit_event_hash(&same), hash, "id and the hash itself are not hashed");
    let variants: Vec<AuditEvent> = vec![
        AuditEvent { org_id: None, ..base.clone() },
        AuditEvent { owner_id: "other".into(), ..base.clone() },
        AuditEvent { seq: 2, ..base.clone() },
        AuditEvent { run_id: None, ..base.clone() },
        AuditEvent { task_id: None, ..base.clone() },
        AuditEvent { actor_id: "agent:a".into(), ..base.clone() },
        AuditEvent { event_kind: "run_stopped".into(), ..base.clone() },
        AuditEvent { payload_json: "{\"a\":1}".into(), ..base.clone() },
        AuditEvent { prev_hash: "1".repeat(64), ..base.clone() },
        AuditEvent { created_at: "2026-12-05T09:00:00.001Z".into(), ..base.clone() },
    ];
    for variant in variants {
        assert_ne!(audit_event_hash(&variant), hash, "{variant:?}");
    }
}

#[test]
fn outbox_enqueue_is_idempotent_by_key() {
    let db = memory_db();
    let item = NewOutboxItem {
        run_id: None,
        task_id: None,
        idempotency_key: "run:r:create_branch:api".into(),
        kind: "create_branch",
        payload: json!({"b": 1, "a": 2}),
        max_attempts: 3,
    };
    assert!(enqueue(&db, &solo(), &item, t0()).unwrap());
    let again = NewOutboxItem { payload: json!({"different": true}), ..item.clone() };
    assert!(!enqueue(&db, &solo(), &again, at(1)).unwrap());
    let stored = outbox_by_key(&db, &solo(), &item.idempotency_key).unwrap().unwrap();
    assert_eq!(stored.payload, json!({"a": 2, "b": 1}), "the first payload stays");
    assert_eq!((stored.status, stored.attempts, stored.max_attempts), (OutboxStatus::Pending, 0, 3));
    let count: i64 = db.query_row("SELECT COUNT(*) FROM factory_outbox", [], |row| row.get(0)).unwrap();
    assert_eq!(count, 1);
    let floor = NewOutboxItem { idempotency_key: "zero".into(), max_attempts: 0, ..item };
    enqueue(&db, &solo(), &floor, t0()).unwrap();
    assert_eq!(outbox_by_key(&db, &solo(), "zero").unwrap().unwrap().max_attempts, 1);
}

fn queue(db: &Connection, key: &str, max_attempts: u32, now: DateTime<Utc>) -> String {
    enqueue(
        db,
        &solo(),
        &NewOutboxItem { run_id: None, task_id: None, idempotency_key: key.into(), kind: "effect", payload: json!({}), max_attempts },
        now,
    )
    .unwrap();
    outbox_by_key(db, &solo(), key).unwrap().unwrap().id
}

#[test]
fn claims_take_due_rows_with_a_lease_and_ack_finishes_them() {
    let db = memory_db();
    let first = queue(&db, "k1", 3, t0());
    let second = queue(&db, "k2", 3, at(1));
    let claimed = claim_due(&db, "w1", at(1), Duration::seconds(30), 1).unwrap();
    assert_eq!(claimed.len(), 1, "the limit holds");
    assert_eq!(claimed[0].id, first);
    assert_eq!(claimed[0].attempts, 1);
    assert_eq!(claimed[0].lease_holder.as_deref(), Some("w1"));
    assert_eq!(claimed[0].lease_expires_at, Some(stamp(at(31))));
    let rest = claim_due(&db, "w2", at(1), Duration::seconds(30), 10).unwrap();
    assert_eq!(rest.iter().map(|item| item.id.clone()).collect::<Vec<_>>(), vec![second.clone()]);
    assert!(claim_due(&db, "w3", at(2), Duration::seconds(30), 10).unwrap().is_empty(), "live leases are not claimable");
    ack(&db, &first, "w1", 1, at(3)).unwrap();
    let done = outbox_item(&db, &first).unwrap().unwrap();
    assert_eq!(done.status, OutboxStatus::Done);
    assert_eq!(done.lease_holder, None);
    assert_eq!(ack(&db, &first, "w1", 1, at(4)).unwrap_err().code(), "lease_lost", "done rows cannot be acked twice");
    assert_eq!(ack(&db, &second, "w1", 1, at(4)).unwrap_err().code(), "lease_lost", "only the holder acks");
    assert_eq!(ack(&db, &second, "w2", 2, at(4)).unwrap_err().code(), "lease_lost", "only at its attempt");
    // A holder whose lease lapsed but was not taken over may still finish.
    ack(&db, &second, "w2", 1, at(500)).unwrap();
    assert!(claim_due(&db, "w3", at(1000), Duration::seconds(30), 10).unwrap().is_empty());
}

#[test]
fn stale_holder_cannot_ack_after_takeover() {
    let db = memory_db();
    let id = queue(&db, "k", 5, t0());
    let first = claim_due(&db, "old-daemon", t0(), Duration::seconds(30), 10).unwrap();
    assert_eq!(first[0].attempts, 1);
    // Exactly at expiry the lease is over.
    let taken = claim_due(&db, "new-daemon", at(30), Duration::seconds(30), 10).unwrap();
    assert_eq!(taken.len(), 1);
    assert_eq!(taken[0].attempts, 2);
    assert_eq!(ack(&db, &id, "old-daemon", 1, at(31)).unwrap_err().code(), "lease_lost");
    assert_eq!(retry_later(&db, &id, "old-daemon", 1, "boom", at(31)).unwrap_err().code(), "lease_lost");
    ack(&db, &id, "new-daemon", 2, at(32)).unwrap();
    assert_eq!(outbox_item(&db, &id).unwrap().unwrap().status, OutboxStatus::Done);
}

#[test]
fn retry_backs_off_then_parks_dead() {
    assert_eq!(outbox_backoff(1), Duration::seconds(5));
    assert_eq!(outbox_backoff(2), Duration::seconds(10));
    assert_eq!(outbox_backoff(3), Duration::seconds(20));
    assert_eq!(outbox_backoff(0), Duration::seconds(5));
    assert_eq!(outbox_backoff(9), Duration::seconds(15 * 60));
    assert_eq!(outbox_backoff(u32::MAX), Duration::seconds(15 * 60));

    let db = memory_db();
    let id = queue(&db, "k", 3, t0());
    let mut now = t0();
    for attempt in 1..=2u32 {
        let claimed = claim_due(&db, "w", now, Duration::seconds(30), 10).unwrap();
        assert_eq!(claimed[0].attempts, attempt);
        assert_eq!(retry_later(&db, &id, "w", attempt, "network down", now).unwrap(), OutboxStatus::Pending);
        let item = outbox_item(&db, &id).unwrap().unwrap();
        assert_eq!(item.last_error.as_deref(), Some("network down"));
        assert_eq!(item.next_retry_at, stamp(now + outbox_backoff(attempt)));
        assert!(claim_due(&db, "w", now + outbox_backoff(attempt) - Duration::milliseconds(1), Duration::seconds(30), 10).unwrap().is_empty());
        now += outbox_backoff(attempt);
    }
    let claimed = claim_due(&db, "w", now, Duration::seconds(30), 10).unwrap();
    assert_eq!(claimed[0].attempts, 3);
    assert_eq!(retry_later(&db, &id, "w", 3, "still down", now).unwrap(), OutboxStatus::Dead);
    assert!(claim_due(&db, "w", now + Duration::days(1), Duration::seconds(30), 10).unwrap().is_empty());
    assert_eq!(outbox_item(&db, &id).unwrap().unwrap().status, OutboxStatus::Dead);

    // A holder that dies on its last attempt leaves a row that goes dead on
    // the next claim instead of running a fourth time.
    let last = queue(&db, "last", 1, t0());
    claim_due(&db, "w", t0(), Duration::seconds(10), 10).unwrap();
    assert!(claim_due(&db, "w2", at(10), Duration::seconds(10), 10).unwrap().iter().all(|item| item.id != last));
    let item = outbox_item(&db, &last).unwrap().unwrap();
    assert_eq!(item.status, OutboxStatus::Dead);
    assert_eq!(item.last_error.as_deref(), Some("the last attempt never finished"));
}

#[test]
fn run_lease_refuses_a_live_holder_and_takes_over_an_expired_one() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let ttl = Duration::seconds(60);
    let (held, lease_a) = acquire_run_lease(&db, &solo(), &run.id, "daemon-a", t0(), ttl).unwrap();
    assert_eq!(held.lease_holder.as_deref(), Some("daemon-a"));
    assert_eq!(held.runner_id.as_deref(), Some("daemon-a"));
    assert_eq!(held.lease_expires_at, Some(stamp(at(60))));
    assert_eq!((lease_a.epoch, lease_a.expires_at.clone()), (1, stamp(at(60))));
    match acquire_run_lease(&db, &solo(), &run.id, "daemon-b", at(59), ttl).unwrap_err() {
        FactoryError::LeaseHeld { holder, expires_at } => assert_eq!((holder.as_str(), expires_at), ("daemon-a", stamp(at(60)))),
        other => panic!("{other:?}"),
    }
    // The holder renews and keeps its epoch.
    let (renewed, lease_a) = acquire_run_lease(&db, &solo(), &run.id, "daemon-a", at(30), ttl).unwrap();
    assert_eq!(renewed.lease_expires_at, Some(stamp(at(90))));
    assert_eq!(lease_a.epoch, 1);
    assert!(!kinds(&db, &solo(), &run.id).contains(&"lease_takeover".to_owned()));
    // A transition driven under the lease needs the live lease at its epoch.
    let a = agent();
    apply_command(&db, &solo(), &run.id, (&a, &lease_a), &RunCommand::Advance { to: RunStage::Blueprint }, at(40)).unwrap();
    let forged = RunLease { holder: "daemon-b".into(), epoch: 1, expires_at: stamp(at(90)) };
    let error = apply_command(&db, &solo(), &run.id, (&a, &forged), &RunCommand::Stop, at(41)).unwrap_err();
    assert_eq!(error.code(), "lease_lost");
    // An agent naming no lease cannot act around a live one; a person can.
    let error = apply_command(&db, &solo(), &run.id, &a, &RunCommand::Stop, at(42)).unwrap_err();
    assert_eq!(error.code(), "lease_held");
    let error = record_blueprint(&db, &solo(), &run.id, &a, &blueprint_reply(&[("x", &[])]), at(42)).unwrap_err();
    assert_eq!(error.code(), "lease_held", "revisions respect the lease too");
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Pause, at(43)).unwrap();
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Resume, at(44)).unwrap();
    let error = apply_command(&db, &solo(), &run.id, (&a, &lease_a), &RunCommand::Stop, at(90)).unwrap_err();
    assert_eq!(error.code(), "lease_lost", "an expired lease drives nothing");
    // After expiry another daemon takes over with a new epoch, audited.
    let (taken, lease_b) = acquire_run_lease(&db, &solo(), &run.id, "daemon-b", at(90), ttl).unwrap();
    assert_eq!(taken.lease_holder.as_deref(), Some("daemon-b"));
    assert_eq!(lease_b.epoch, 2);
    let takeover = list_audit_events(&db, &solo(), Some(&run.id)).unwrap().into_iter().find(|event| event.event_kind == "lease_takeover").unwrap();
    let payload: Value = serde_json::from_str(&takeover.payload_json).unwrap();
    assert_eq!(payload["previousHolder"], "daemon-a");
    assert_eq!(payload["epoch"], 2);
    assert_eq!(takeover.actor_id, "system:daemon-b");
    record_blueprint(&db, &solo(), &run.id, (&a, &lease_b), &blueprint_reply(&[("x", &[])]), at(91)).unwrap();
    assert_eq!(release_run_lease(&db, &solo(), &run.id, &lease_a).unwrap_err().code(), "lease_lost");
    release_run_lease(&db, &solo(), &run.id, &lease_b).unwrap();
    let free = get_run(&db, &solo(), &run.id).unwrap().unwrap();
    assert_eq!((free.lease_holder, free.lease_expires_at), (None, None));
}

#[test]
fn a_lease_is_fenced_by_epoch_and_never_taken_on_a_finished_run() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let ttl = Duration::seconds(60);
    let a = agent();
    let (_, first) = acquire_run_lease(&db, &solo(), &run.id, "daemon-a", t0(), ttl).unwrap();
    release_run_lease(&db, &solo(), &run.id, &first).unwrap();
    // The same name taking the lease again is a new holder: the old claim is fenced off.
    let (_, again) = acquire_run_lease(&db, &solo(), &run.id, "daemon-a", at(1), ttl).unwrap();
    assert_eq!((first.epoch, again.epoch), (1, 2));
    assert_eq!(apply_command(&db, &solo(), &run.id, (&a, &first), &RunCommand::Stop, at(2)).unwrap_err().code(), "lease_lost");
    assert_eq!(release_run_lease(&db, &solo(), &run.id, &first).unwrap_err().code(), "lease_lost");
    // Bad requests, and finished runs, take no lease.
    assert_eq!(acquire_run_lease(&db, &solo(), &run.id, " ", at(3), ttl).unwrap_err().code(), "invalid");
    assert_eq!(acquire_run_lease(&db, &solo(), &run.id, "daemon-a", at(3), Duration::zero()).unwrap_err().code(), "invalid");
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(4)).unwrap();
    assert_eq!(acquire_run_lease(&db, &solo(), &run.id, "daemon-c", at(200), ttl).unwrap_err().code(), "run_terminal");
}

#[test]
fn tasks_follow_their_edges_and_count_attempts() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let revision = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[]), ("b", &["a"])]), at(1)).unwrap();
    let (_, tasks) = approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(2)).unwrap();
    let a = &tasks[0].id;
    let error = transition_task(&db, &solo(), &tasks[1].id, TaskState::Running, &agent(), at(3)).unwrap_err();
    assert_eq!(error.code(), "invalid_task_transition");
    let mut now = 4;
    for _ in 0..DEFAULT_TASK_MAX_ATTEMPTS {
        let running = transition_task(&db, &solo(), a, TaskState::Running, &agent(), at(now)).unwrap();
        transition_task(&db, &solo(), a, TaskState::Failed, &agent(), at(now + 1)).unwrap();
        now += 2;
        if running.attempt < DEFAULT_TASK_MAX_ATTEMPTS {
            transition_task(&db, &solo(), a, TaskState::Ready, &agent(), at(now)).unwrap();
        }
    }
    let task = get_task(&db, &solo(), a).unwrap().unwrap();
    assert_eq!((task.state, task.attempt), (TaskState::Failed, DEFAULT_TASK_MAX_ATTEMPTS));
    let error = transition_task(&db, &solo(), a, TaskState::Ready, &agent(), at(now)).unwrap_err();
    assert_eq!(error.code(), "attempts_exhausted");
    let events = list_audit_events(&db, &solo(), Some(&run.id)).unwrap();
    assert_eq!(events.iter().filter(|event| event.event_kind == "task_transitioned").count(), 8);
    assert!(events.iter().filter(|event| event.event_kind == "transition_rejected").all(|event| event.task_id.is_some()));
    assert_eq!(transition_task(&db, &OwnerScope::new("x", None), a, TaskState::Ready, &agent(), at(now)).unwrap_err().code(), "not_found");
}

#[test]
fn role_gated_decisions_need_the_role_and_finished_runs_take_none() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let ask = |role: Option<&str>| NewDecision {
        kind: "merge".into(),
        question: "Merge?".into(),
        options: vec!["yes".into(), "no".into()],
        recommended: Some("  yes ".into()),
        required_role: role.map(str::to_owned),
        ..Default::default()
    };
    let gated = create_decision(&db, &solo(), &run.id, &agent(), &ask(Some(" maintainer ")), at(1)).unwrap();
    assert_eq!(gated.required_role.as_deref(), Some("maintainer"), "trimmed");
    assert_eq!(gated.recommended.as_deref(), Some("yes"), "trimmed like the options");
    assert_eq!(resolve_decision(&db, &solo(), &gated.id, "yes", &person(), at(2)).unwrap_err().code(), "not_an_approver");
    db.execute(
        "INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, role, updated_at) VALUES('p1', 'owner-solo', 'team', 'Team', NULL, 'member', 'now')",
        [],
    )
    .unwrap();
    assert_eq!(resolve_decision(&db, &solo(), &gated.id, "yes", &person(), at(3)).unwrap_err().code(), "not_an_approver");
    db.execute("UPDATE sync_owners SET role = 'team_admin' WHERE person_id = 'p1'", []).unwrap();
    assert_eq!(resolve_decision(&db, &solo(), &gated.id, " yes ", &person(), at(4)).unwrap().answer.as_deref(), Some("yes"));
    // A person holds every role on their own personal owner.
    let personal = OwnerScope::new("owner-me", None);
    let mine = started(&db, &personal, AutonomyTier::L2);
    db.execute(
        "INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, role, updated_at) VALUES('p1', 'owner-me', 'person', 'Me', NULL, 'owner', 'now')",
        [],
    )
    .unwrap();
    let own = create_decision(&db, &personal, &mine.id, &agent(), &ask(Some("admin")), at(5)).unwrap();
    assert!(resolve_decision(&db, &personal, &own.id, "no", &person(), at(6)).is_ok());
    let local = OwnerScope::new(crate::factory::LOCAL_PERSONAL_OWNER, None);
    let signed_out = started(&db, &local, AutonomyTier::L2);
    let local_gated = create_decision(&db, &local, &signed_out.id, &agent(), &ask(Some("admin")), at(7)).unwrap();
    let local_person = Actor::Person(crate::factory::LOCAL_PERSON.into());
    assert!(resolve_decision(&db, &local, &local_gated.id, "yes", &local_person, at(8)).is_ok());
    // Approver lists are bounded and well formed.
    let bad = NewDecision { required_approvers: vec!["lead".into()], ..ask(None) };
    assert_eq!(create_decision(&db, &solo(), &run.id, &agent(), &bad, at(9)).unwrap_err().code(), "invalid");
    let many = NewDecision { required_approvers: (0..21).map(|index| format!("person:{index}")).collect(), ..ask(None) };
    assert_eq!(create_decision(&db, &solo(), &run.id, &agent(), &many, at(9)).unwrap_err().code(), "invalid");
    // A finished run takes no new decisions and no answers.
    let open = create_decision(&db, &solo(), &run.id, &agent(), &ask(None), at(10)).unwrap();
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(11)).unwrap();
    assert_eq!(create_decision(&db, &solo(), &run.id, &agent(), &ask(None), at(12)).unwrap_err().code(), "run_terminal");
    assert_eq!(resolve_decision(&db, &solo(), &open.id, "yes", &person(), at(13)).unwrap_err().code(), "run_terminal");
    assert!(get_decision(&db, &solo(), &open.id).unwrap().unwrap().answer.is_none());
}

#[test]
fn tasks_respect_the_run_their_dependencies_and_the_rework_budget() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let revision = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[]), ("b", &["a"])]), at(1)).unwrap();
    let (_, tasks) = approve_blueprint(&db, &solo(), &run.id, &revision.id, &revision.sha256, &person(), at(2)).unwrap();
    let (a, b) = (&tasks[0].id, &tasks[1].id);
    // b waits for a to merge.
    let error = transition_task(&db, &solo(), b, TaskState::Ready, &agent(), at(3)).unwrap_err();
    assert!(matches!(&error, FactoryError::DependenciesOpen { keys } if keys == &vec!["a".to_owned()]), "{error:?}");
    // Rework spends attempts: running, verifying, running again...
    let step = |id: &str, to: TaskState, second: i64| transition_task(&db, &solo(), id, to, &agent(), at(second));
    assert_eq!(step(a, TaskState::Running, 4).unwrap().attempt, 1);
    step(a, TaskState::Verifying, 5).unwrap();
    assert_eq!(step(a, TaskState::Running, 6).unwrap().attempt, 2);
    step(a, TaskState::Verifying, 7).unwrap();
    assert_eq!(step(a, TaskState::Running, 8).unwrap().attempt, 3);
    step(a, TaskState::Verifying, 9).unwrap();
    assert_eq!(step(a, TaskState::Running, 10).unwrap_err().code(), "attempts_exhausted", "no endless rework");
    // A paused run moves no task forward, but a person can still cancel.
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Pause, at(11)).unwrap();
    assert_eq!(step(a, TaskState::PrOpen, 12).unwrap_err().code(), "run_not_running");
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Resume, at(13)).unwrap();
    assert_eq!(step(a, TaskState::PrOpen, 14).unwrap_err().code(), "head_missing", "no pull request without a pushed head");
    record_head(&db, &solo(), a, &"a".repeat(40), &"0".repeat(40), &agent(), at(14)).unwrap();
    assert_eq!(step(a, TaskState::PrOpen, 14).unwrap_err().code(), "not_attested", "no pull request before verification signs the head");
    crate::factory::store::verification_tests::attest_head(&db, a);
    assert_eq!(step(a, TaskState::PrOpen, 14).unwrap().verified_sha.as_deref(), Some("a".repeat(40).as_str()));
    step(a, TaskState::Merged, 15).unwrap();
    assert_eq!(step(b, TaskState::Ready, 16).unwrap().state, TaskState::Ready);
    // Once the run stops, only cancelling remains, even from verifying.
    step(b, TaskState::Running, 17).unwrap();
    step(b, TaskState::Verifying, 18).unwrap();
    record_head(&db, &solo(), b, &"b".repeat(40), &"a".repeat(40), &agent(), at(18)).unwrap();
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(19)).unwrap();
    assert_eq!(step(b, TaskState::PrOpen, 20).unwrap_err().code(), "run_terminal");
    assert_eq!(step(b, TaskState::Cancelled, 21).unwrap().state, TaskState::Cancelled);
}

#[test]
fn a_reply_to_a_finished_run_is_refused_for_the_run_not_the_reply() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    let first = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    let second = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[]), ("b", &[])]), at(2)).unwrap();
    assert_ne!(first.sha256, second.sha256);
    // The second draft did not move the stage, but it is still announced.
    let notified = list_outbox(&db, &run.id).unwrap().into_iter().filter(|item| item.kind == OUTBOX_NOTIFY_RUN_CHANGED).count();
    assert_eq!(notified, 3, "start and both drafts");
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(3)).unwrap();
    for reply in ["no block at all", &blueprint_reply(&[("c", &[])])] {
        assert_eq!(record_blueprint(&db, &solo(), &run.id, &agent(), reply, at(4)).unwrap_err().code(), "run_terminal");
        assert_eq!(record_prototype_take(&db, &solo(), &run.id, &agent(), reply, at(4)).unwrap_err().code(), "run_terminal");
    }
    assert_eq!(list_revisions(&db, &solo(), &run.id).unwrap().len(), 2);
}

#[test]
fn a_run_is_capped_by_its_initiative_and_writes_one_org_everywhere() {
    let db = memory_db();
    let org = OwnerScope::new("owner-team", Some("org-1".into()));
    let initiative = create_initiative(&db, &org, &person(), "Ship", "Goal", Some(1000), t0()).unwrap();
    let start = |request: StartRun| start_run(&db, &org, &person(), &request, &[], at(1));
    let base = StartRun { initiative_id: initiative.id.clone(), autonomy_tier: Some(AutonomyTier::L1), ..Default::default() };
    let error = start(StartRun { budget_usd_cents: Some(1001), ..base.clone() }).unwrap_err();
    assert!(matches!(error, FactoryError::BudgetAbovePolicy { max: 1000, .. }), "{error:?}");
    let inherited = start(base.clone()).unwrap();
    assert_eq!(inherited.budget_usd_cents, Some(1000), "no budget asked: the initiative's applies");
    for (field, value) in [("project", "  "), ("trail", "x\u{7}y"), ("workflow", &"w".repeat(201))] {
        let request = match field {
            "project" => StartRun { project_id: Some(value.to_owned()), ..base.clone() },
            "trail" => StartRun { trail_id: Some(value.to_owned()), ..base.clone() },
            _ => StartRun { workflow_ref: Some(value.to_owned()), ..base.clone() },
        };
        assert_eq!(start(request).unwrap_err().code(), "invalid", "{field}");
    }
    let trimmed = start(StartRun { project_id: Some("  proj-1 ".into()), ..base.clone() }).unwrap();
    assert_eq!(trimmed.project_id.as_deref(), Some("proj-1"));
    // A caller whose scope names another org still writes the run's org.
    let stale = OwnerScope::new("owner-team", Some("org-stale".into()));
    apply_command(&db, &stale, &inherited.id, &person(), &RunCommand::Pause, at(2)).unwrap();
    let orgs: Vec<Option<String>> = db
        .prepare("SELECT org_id FROM factory_audit_events WHERE run_id = ?1 UNION ALL SELECT org_id FROM factory_outbox WHERE run_id = ?1")
        .unwrap()
        .query_map(params![inherited.id], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(orgs.len() >= 4);
    assert!(orgs.iter().all(|org| org.as_deref() == Some("org-1")), "{orgs:?}");
}

#[test]
fn outbox_keys_are_per_owner_and_notes_are_recorded_once_under_a_live_claim() {
    let db = memory_db();
    let item = NewOutboxItem { run_id: None, task_id: None, idempotency_key: "same".into(), kind: "effect", payload: json!({}), max_attempts: 3 };
    assert!(enqueue(&db, &solo(), &item, t0()).unwrap());
    assert!(enqueue(&db, &OwnerScope::new("owner-other", None), &item, t0()).unwrap(), "another owner's key never collides");
    assert!(!enqueue(&db, &solo(), &item, t0()).unwrap());

    let run = started(&db, &solo(), AutonomyTier::L2);
    let revision = record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    let claimed = claim_due(&db, "w1", at(2), Duration::seconds(10), 100).unwrap();
    let note = claimed.iter().find(|item| item.kind == OUTBOX_MATERIALIZE_NOTE).unwrap();
    let stale = OutboxFence { item_id: &note.id, worker: "w1", attempt: note.attempts + 1 };
    assert_eq!(set_revision_note(&db, &solo(), &revision.id, "page-x", stale).unwrap_err().code(), "lease_lost");
    let fence = OutboxFence { item_id: &note.id, worker: "w1", attempt: note.attempts };
    assert_eq!(set_revision_note(&db, &solo(), &revision.id, "page-1", fence).unwrap(), "page-1");
    assert_eq!(set_revision_note(&db, &solo(), &revision.id, "page-2", fence).unwrap(), "page-1", "the first page stays");
    assert_eq!(get_revision(&db, &solo(), &revision.id).unwrap().unwrap().notes_page_id.as_deref(), Some("page-1"));
}

#[test]
fn decision_answer_must_be_an_option_and_only_once() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L1);
    let new = |options: Vec<&str>, recommended: Option<&str>, approvers: Vec<&str>| NewDecision {
        task_id: None,
        kind: "merge".into(),
        question: "Merge the API task?".into(),
        options: options.into_iter().map(str::to_owned).collect(),
        recommended: recommended.map(str::to_owned),
        required_role: None,
        required_approvers: approvers.into_iter().map(str::to_owned).collect(),
        codeowners: Vec::new(),
    };
    assert_eq!(create_decision(&db, &solo(), &run.id, &agent(), &new(vec![], None, vec![]), t0()).unwrap_err().code(), "invalid");
    assert_eq!(create_decision(&db, &solo(), &run.id, &agent(), &new(vec!["a", "a"], None, vec![]), t0()).unwrap_err().code(), "invalid");
    assert_eq!(create_decision(&db, &solo(), &run.id, &agent(), &new(vec!["a"], Some("b"), vec![]), t0()).unwrap_err().code(), "not_an_option");
    let ghost_task = NewDecision { task_id: Some("ghost".into()), ..new(vec!["a"], None, vec![]) };
    assert_eq!(create_decision(&db, &solo(), &run.id, &agent(), &ghost_task, t0()).unwrap_err().code(), "not_found");
    let decision = create_decision(&db, &solo(), &run.id, &agent(), &new(vec!["merge", "hold"], Some("merge"), vec![]), at(1)).unwrap();
    assert_eq!(decision.options, vec!["merge", "hold"]);
    assert_eq!(decision.recommended.as_deref(), Some("merge"));
    assert_eq!(decision.required_role, None);
    // With no approvers named, any person may answer, but no agent.
    assert_eq!(resolve_decision(&db, &solo(), &decision.id, "hold", &agent(), at(2)).unwrap_err().code(), "not_an_approver");
    let queued = outbox_by_key(&db, &solo(), &format!("decision:{}:{OUTBOX_NOTIFY_DECISION_CREATED}", decision.id)).unwrap().unwrap();
    assert_eq!(queued.payload, json!({"decisionId": decision.id, "runId": run.id}));
    assert_eq!(resolve_decision(&db, &solo(), &decision.id, "ship it", &person(), at(2)).unwrap_err().code(), "not_an_option");
    let answered = resolve_decision(&db, &solo(), &decision.id, "hold", &person(), at(3)).unwrap();
    assert_eq!(answered.answer.as_deref(), Some("hold"));
    assert_eq!(answered.answered_by.as_deref(), Some("person:p1"));
    assert_eq!(answered.answered_at, Some(stamp(at(3))));
    assert_eq!(resolve_decision(&db, &solo(), &decision.id, "merge", &person(), at(4)).unwrap_err().code(), "already_answered");
    assert_eq!(get_decision(&db, &solo(), &decision.id).unwrap().unwrap().answer.as_deref(), Some("hold"));

    let gated = create_decision(&db, &solo(), &run.id, &agent(), &new(vec!["yes", "no"], None, vec!["person:lead"]), at(5)).unwrap();
    assert_eq!(gated.required_approvers, vec!["person:lead"]);
    assert_eq!(resolve_decision(&db, &solo(), &gated.id, "yes", &person(), at(6)).unwrap_err().code(), "not_an_approver");
    assert!(resolve_decision(&db, &solo(), &gated.id, "yes", &Actor::Person("lead".into()), at(7)).is_ok());
    let codes: Vec<String> = list_audit_events(&db, &solo(), Some(&run.id))
        .unwrap()
        .into_iter()
        .filter(|event| event.event_kind == "transition_rejected")
        .map(|event| serde_json::from_str::<Value>(&event.payload_json).unwrap()["code"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(codes, vec!["not_an_approver", "not_an_option", "already_answered", "not_an_approver"]);
    assert_eq!(list_decisions(&db, &solo(), &run.id).unwrap().len(), 2);
}

#[test]
fn factory_error_codes_are_unique() {
    let all: Vec<FactoryError> = vec![
        FactoryError::NotFound { what: "run" },
        FactoryError::Invalid(String::new()),
        FactoryError::BudgetAbovePolicy { field: "x", requested: 1, max: 0 },
        FactoryError::LeaseHeld { holder: String::new(), expires_at: String::new() },
        FactoryError::LeaseLost,
        FactoryError::ShaMismatch { expected: String::new(), actual: String::new() },
        FactoryError::NotABlueprint,
        FactoryError::AlreadyAnswered,
        FactoryError::NotAnOption { answer: String::new() },
        FactoryError::NotAnApprover,
        FactoryError::AuditChainBroken { seq: 1, reason: "x" },
        FactoryError::Store(BridgeError::Invalid(String::new())),
    ];
    let codes: std::collections::HashSet<&str> = all.iter().map(FactoryError::code).collect();
    assert_eq!(codes.len(), all.len());
    let bridged: BridgeError = FactoryError::LeaseLost.into();
    assert_eq!(bridged.to_string(), "This worker no longer holds the lease.");
    let store: BridgeError = FactoryError::Store(BridgeError::Git("x".into())).into();
    assert!(matches!(store, BridgeError::Git(_)));
    assert_eq!(FactoryError::from(Rejection::RunTerminal).code(), "run_terminal");
}

#[test]
fn stamps_sort_as_time() {
    assert_eq!(stamp(t0()), "2026-12-05T09:00:00.000Z");
    assert_eq!(stamp(t0() + Duration::milliseconds(7)), "2026-12-05T09:00:00.007Z");
    assert!(stamp(at(59)) < stamp(at(60)));
    assert!(stamp(at(-1)) < stamp(t0()));
}
