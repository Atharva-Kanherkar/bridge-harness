use std::collections::BTreeMap;

use bridge_protocol::messages::{FactoryCheckKind, FactoryCheckStatus, FactoryLogStream, FactoryVerificationDimension, GatePutParams, HoldoutPutParams};

use super::*;
use crate::factory::store::scheduling_tests::{building, open_pr, sha};
use crate::factory::store::tests::{at, memory_db, person, solo};

fn holdout_params(name: &str) -> HoldoutPutParams {
    HoldoutPutParams {
        id: None,
        repo_id: "acme/shop".into(),
        name: name.into(),
        symptom: "Signing up twice with one email should show an error.".into(),
        files: BTreeMap::from([("dup_email.sh".to_owned(), "curl -sf localhost:3000/signup --data email=dup@example.com".to_owned())]),
        runner_cmd: vec!["sh".into(), "dup_email.sh".into()],
        timeout_seconds: None,
        active: None,
    }
}

fn other() -> OwnerScope {
    OwnerScope::new("owner-other", None)
}

#[test]
fn migration_129_adds_the_verification_tables_and_the_verifier_log_stream() {
    let db = memory_db();
    for table in ["factory_holdouts", "factory_gates", "factory_verifications", "factory_attestations"] {
        let found: i64 = db.query_row("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1", [table], |row| row.get(0)).unwrap();
        assert_eq!(found, 1, "{table}");
    }
    for column in ["remediation_json", "verify_after"] {
        let found: i64 = db.query_row("SELECT count(*) FROM pragma_table_info('factory_tasks') WHERE name = ?1", [column], |row| row.get(0)).unwrap();
        assert_eq!(found, 1, "{column}");
    }
    let (_, tasks) = building(&db, &[("a", &[])]);
    append_task_log(&db, &solo(), &tasks[0].id, FactoryLogStream::Verifier, "Verifying.", at(5)).unwrap();
    let lines = task_log(&db, &solo(), &tasks[0].id, 0, 50).unwrap();
    assert_eq!(lines.last().map(|line| line.stream), Some(FactoryLogStream::Verifier));
}

#[test]
fn holdouts_are_owner_scoped_listed_without_files_and_audited_by_digest() {
    let db = memory_db();
    let put = put_holdout(&db, &solo(), &holdout_params("duplicate-email"), &person(), at(1)).unwrap();
    assert_eq!((put.repo_id.as_str(), put.name.as_str(), put.active), ("acme/shop", "duplicate-email", true));
    let listed = list_holdouts(&db, &solo(), Some("acme/shop")).unwrap();
    assert_eq!(listed, vec![put.clone()]);
    let json = serde_json::to_string(&listed).unwrap();
    assert!(!json.contains("curl") && !json.contains("dup_email.sh"), "{json}");

    let full = get_holdout(&db, &solo(), &put.id).unwrap().unwrap();
    assert_eq!(full.runner_cmd, vec!["sh".to_string(), "dup_email.sh".into()]);
    assert_eq!(full.timeout_seconds, holdouts::DEFAULT_HOLDOUT_TIMEOUT_SECONDS);
    assert_eq!(active_holdouts(&db, &solo(), "acme/shop").unwrap().len(), 1);

    // Another owner sees nothing and cannot overwrite or delete it.
    assert!(get_holdout(&db, &other(), &put.id).unwrap().is_none());
    assert!(list_holdouts(&db, &other(), None).unwrap().is_empty());
    let mut steal = holdout_params("duplicate-email");
    steal.id = Some(put.id.clone());
    assert_eq!(put_holdout(&db, &other(), &steal, &person(), at(2)).unwrap_err().code(), "not_found");
    assert!(!delete_holdout(&db, &other(), &put.id, &person(), at(2)).unwrap());

    // The audit names the digest, never the scenario.
    let events = list_audit_events(&db, &solo(), None).unwrap();
    let put_event = events.iter().find(|event| event.event_kind == "holdout_put").unwrap();
    let payload: serde_json::Value = serde_json::from_str(&put_event.payload_json).unwrap();
    assert!(payload["digest"].as_str().is_some_and(|digest| digest.len() == 64));
    assert!(!put_event.payload_json.contains("curl"));

    // Names are unique per repository; inactive ones do not run.
    assert!(put_holdout(&db, &solo(), &holdout_params("duplicate-email"), &person(), at(3)).is_err());
    let mut off = holdout_params("duplicate-email");
    off.id = Some(put.id.clone());
    off.active = Some(false);
    put_holdout(&db, &solo(), &off, &person(), at(4)).unwrap();
    assert!(active_holdouts(&db, &solo(), "acme/shop").unwrap().is_empty());
    assert!(delete_holdout(&db, &solo(), &put.id, &person(), at(5)).unwrap());
    assert!(list_holdouts(&db, &solo(), None).unwrap().is_empty());
}

#[test]
fn a_holdout_with_a_bad_repo_or_escaping_path_is_refused() {
    let db = memory_db();
    let mut bad = holdout_params("x");
    bad.repo_id = "not a repo".into();
    assert_eq!(put_holdout(&db, &solo(), &bad, &person(), at(1)).unwrap_err().code(), "invalid");
    let mut escape = holdout_params("x");
    escape.files = BTreeMap::from([("../x.sh".to_owned(), "true".to_owned())]);
    assert_eq!(put_holdout(&db, &solo(), &escape, &person(), at(1)).unwrap_err().code(), "invalid");
}

fn gate(name: &str, argv: &[&str]) -> GatePutParams {
    GatePutParams {
        id: None,
        repo_id: "acme/shop".into(),
        name: name.into(),
        dimension: FactoryVerificationDimension::DeterministicGates,
        argv: argv.iter().map(|arg| (*arg).to_owned()).collect(),
        timeout_seconds: None,
        required: None,
    }
}

#[test]
fn gates_are_owner_scoped_and_validated() {
    let db = memory_db();
    let unit = put_gate(&db, &solo(), &gate("unit", &["npm", "test"]), &person(), at(1)).unwrap();
    assert_eq!((unit.timeout_seconds, unit.required), (DEFAULT_GATE_TIMEOUT_SECONDS, true));
    assert_eq!(list_gates(&db, &solo(), Some("acme/shop")).unwrap(), vec![unit.clone()]);
    assert!(list_gates(&db, &other(), None).unwrap().is_empty());
    assert!(put_gate(&db, &solo(), &gate("empty", &[]), &person(), at(1)).is_err());
    let mut holdout_gate = gate("h", &["sh"]);
    holdout_gate.dimension = FactoryVerificationDimension::HoldoutScenarios;
    assert!(put_gate(&db, &solo(), &holdout_gate, &person(), at(1)).is_err());
    let mut slow = gate("slow", &["sh"]);
    slow.timeout_seconds = Some(MAX_GATE_TIMEOUT_SECONDS + 1);
    assert!(put_gate(&db, &solo(), &slow, &person(), at(1)).is_err());
    assert!(!delete_gate(&db, &other(), &unit.id, &person(), at(2)).unwrap());
    assert!(delete_gate(&db, &solo(), &unit.id, &person(), at(2)).unwrap());
}

fn check(dimension: FactoryVerificationDimension, name: &str, status: FactoryCheckStatus) -> NewCheck {
    NewCheck {
        dimension,
        name: name.into(),
        kind: FactoryCheckKind::Deterministic,
        status,
        model_family: None,
        summary: format!("{name} {status}"),
        findings: vec![],
        artifact_refs: vec![],
    }
}

#[test]
fn a_stored_check_stays_unless_it_was_pending() {
    let db = memory_db();
    let (_, tasks) = building(&db, &[("a", &[])]);
    let task = &tasks[0].id;
    let commit = sha('a');
    let first = record_check(&db, &solo(), task, &commit, &check(FactoryVerificationDimension::DeterministicGates, "unit", FactoryCheckStatus::Failed), at(1)).unwrap();
    let again = record_check(&db, &solo(), task, &commit, &check(FactoryVerificationDimension::DeterministicGates, "unit", FactoryCheckStatus::Passed), at(2)).unwrap();
    assert_eq!(again, first, "a result on a commit is final");

    let ci = |status| check(FactoryVerificationDimension::DeterministicGates, "ci", status);
    record_check(&db, &solo(), task, &commit, &ci(FactoryCheckStatus::Pending), at(3)).unwrap();
    let done = record_check(&db, &solo(), task, &commit, &ci(FactoryCheckStatus::Passed), at(4)).unwrap();
    assert_eq!(done.status, FactoryCheckStatus::Passed);

    record_check(&db, &solo(), task, &commit, &check(FactoryVerificationDimension::HoldoutScenarios, "h", FactoryCheckStatus::Passed), at(5)).unwrap();
    record_check(&db, &solo(), task, &commit, &check(FactoryVerificationDimension::SecurityAndSecrets, "secrets", FactoryCheckStatus::Passed), at(6)).unwrap();
    let listed = list_checks(&db, &solo(), task, &commit).unwrap();
    let order: Vec<&str> = listed.iter().map(|check| check.name.as_str()).collect();
    assert_eq!(order, ["unit", "ci", "secrets", "h"], "dimension order");
    assert!(list_checks(&db, &solo(), task, &sha('b')).unwrap().is_empty());
    assert_eq!(list_checks(&db, &other(), task, &commit).unwrap_err().code(), "not_found");
}

#[test]
fn a_new_head_marks_older_attestations_stale_and_audits_it() {
    let db = memory_db();
    let (_, tasks) = building(&db, &[("a", &[])]);
    let task = tasks[0].clone();
    schedule(&db, &solo(), &task.run_id, &person(), at(4)).unwrap();
    open_pr(&db, &task.id, 'a', '0', 5);
    let record = get_run_record(&db, &solo(), &task.run_id).unwrap().unwrap();
    // Opening the PR attested head `a`.
    let id = attestation_for(&db, &solo(), &task.id, &sha('a')).unwrap().unwrap().id;
    assert!(has_fresh_attestation(&db, &task.id, &sha('a')).unwrap());
    let new = NewAttestation { commit_sha: &sha('a'), envelope_json: "{}", payload_sha256: &"e".repeat(64), signature: "sig", key_id: &"k".repeat(64) };
    assert!(insert_attestation(&db, &record, &task.id, &new, "system:verifier", at(6)).is_err(), "one per commit");

    record_head(&db, &solo(), &task.id, &sha('b'), &sha('0'), &person(), at(7)).unwrap();
    assert!(!has_fresh_attestation(&db, &task.id, &sha('a')).unwrap());
    let (summary, envelope) = get_attestation(&db, &solo(), &id).unwrap().unwrap();
    assert!(summary.stale);
    assert_eq!(envelope, "{}");
    assert!(get_attestation(&db, &other(), &id).unwrap().is_none());
    let events = list_audit_events(&db, &solo(), Some(&task.run_id)).unwrap();
    assert!(events.iter().any(|event| event.event_kind == "attestations_stale" && event.payload_json.contains(&sha('b'))));
    assert!(events.iter().any(|event| event.event_kind == "attestation_signed"));
}

#[test]
fn a_head_pushed_from_outside_sends_the_pull_request_back_to_verifying() {
    let db = memory_db();
    let (_, tasks) = building(&db, &[("a", &[])]);
    let task = tasks[0].clone();
    schedule(&db, &solo(), &task.run_id, &person(), at(4)).unwrap();
    open_pr(&db, &task.id, 'a', '0', 5);
    record_pull_request(&db, &solo(), &task.id, 7, "https://github.com/acme/app/pull/7", &person(), at(5)).unwrap();
    // A live lease elsewhere does not matter: this is a fact from GitHub.
    acquire_run_lease(&db, &solo(), &task.run_id, "worker-1", at(6), chrono::Duration::seconds(600)).unwrap();

    let observe = |head: &str, number: u64, second: i64| observe_pull_request_head(&db, "github.com", "acme", "app", number, head, at(second)).unwrap();
    assert!(observe(&sha('a'), 7, 7).is_empty(), "the recorded head is no news");
    assert!(observe("not-a-sha", 7, 7).is_empty());
    assert!(observe(&sha('b'), 8, 7).is_empty(), "another pull request");
    assert_eq!(observe(&sha('b'), 7, 8), std::slice::from_ref(&task.id));

    let moved = get_task(&db, &solo(), &task.id).unwrap().unwrap();
    assert_eq!((moved.state, moved.head_sha.as_deref()), (TaskState::Verifying, Some(sha('b').as_str())));
    assert!(!has_fresh_attestation(&db, &task.id, &sha('a')).unwrap() && !has_fresh_attestation(&db, &task.id, &sha('b')).unwrap());
    let events = list_audit_events(&db, &solo(), Some(&task.run_id)).unwrap();
    assert!(events.iter().any(|event| event.event_kind == "pr_head_observed" && event.actor_id == "system:pr_watch"));
    assert!(observe(&sha('c'), 7, 9).is_empty(), "only an open pull request moves");
}

#[test]
fn remediation_and_ci_backoff_round_trip() {
    let db = memory_db();
    let (_, tasks) = building(&db, &[("a", &[])]);
    let task = &tasks[0].id;
    assert_eq!(remediation(&db, &solo(), task).unwrap(), None);
    set_remediation(&db, task, Some("{\"failures\":[]}")).unwrap();
    assert_eq!(remediation(&db, &solo(), task).unwrap().as_deref(), Some("{\"failures\":[]}"));
    assert_eq!(remediation(&db, &other(), task).unwrap(), None);
    assert!(verify_due(&db, task, at(0)).unwrap());
    set_verify_after(&db, task, Some(at(60))).unwrap();
    assert!(!verify_due(&db, task, at(59)).unwrap());
    assert!(verify_due(&db, task, at(60)).unwrap());
}

/// Sign off a task's current head, standing in for the verifier, so tests
/// of later stages can open its pull request.
pub(crate) fn attest_head(db: &Connection, task_id: &str) {
    let task = get_task(db, &solo(), task_id).unwrap().unwrap();
    let head = task.head_sha.clone().unwrap();
    if has_fresh_attestation(db, task_id, &head).unwrap() {
        return;
    }
    let record = get_run_record(db, &solo(), &task.run_id).unwrap().unwrap();
    let new = NewAttestation { commit_sha: &head, envelope_json: "{}", payload_sha256: &"e".repeat(64), signature: "test", key_id: &"k".repeat(64) };
    insert_attestation(db, &record, task_id, &new, "system:verifier", at(0)).unwrap();
}
