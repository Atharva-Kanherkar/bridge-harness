use super::*;
use crate::factory::config_toml;
use crate::factory::store::scheduling_tests::building;
use crate::factory::store::tests::{at, memory_db, solo};
use crate::factory::tests::Recorder;

const REPO: &str = "acme/app";

/// A `verification_failed` event for `task_id`, as `verify` writes it.
fn failure(db: &Connection, run_id: &str, task_id: &str, repo: &str, summary: &str, second: i64) -> String {
    let tx = store::begin(db).unwrap();
    let payload = json!({"repo": repo, "commitSha": "a".repeat(40), "failures": [{"checkId": "c1", "dimension": "deterministicGates", "name": "lint", "kind": "deterministic", "summary": summary}]});
    let event = store::append_audit_event(&tx, &solo(), Some(run_id), Some(task_id), "system:verifier", FAILURE_EVENT, &payload, at(second)).unwrap();
    tx.commit().unwrap();
    event.id
}

/// Two tasks that failed lint the same way; returns the event ids.
fn two_failures(db: &Connection) -> Vec<String> {
    let (run, tasks) = building(db, &[("a", &[]), ("b", &[])]);
    vec![
        failure(db, &run.id, &tasks[0].id, REPO, "eslint: 3 errors in src/a.ts (no-floating-promises)", 10),
        failure(db, &run.id, &tasks[1].id, REPO, "ESLint: 12 errors in src/a.ts (no-floating-promises)", 11),
    ]
}

fn reply(lesson: &Value) -> String {
    format!("I saw the same lint failure twice.\n\n```{FENCE}\n{lesson}\n```\n")
}

fn taste(cites: &[String]) -> Value {
    json!({
        "title": "Await every promise",
        "kind": "taste_rule",
        "body": "Both tasks failed lint on floating promises.",
        "cites": cites,
        "change": {"verb": "avoid", "rule": "Leaving a promise unawaited"}
    })
}

fn submit_text(db: &Connection, text: &str, file: Option<&FactoryFile>, second: i64) -> wire::LessonSubmitResult {
    let params = wire::LessonSubmitParams { repo_id: REPO.into(), project_id: None, reply: text.to_owned() };
    submit(db, &solo(), "person:p1", &params, file, at(second)).unwrap()
}

fn submit_one(db: &Connection, lesson: &Value, second: i64) -> wire::LessonSubmitResult {
    submit_text(db, &reply(lesson), None, second)
}

fn refused(result: &wire::LessonSubmitResult) -> &str {
    result.refused.as_deref().unwrap_or("accepted")
}

fn lesson_outbox(db: &Connection) -> Vec<Value> {
    let mut statement = db.prepare("SELECT payload_json FROM factory_outbox WHERE kind = ?1").unwrap();
    let rows = statement.query_map([OUTBOX_OPEN_LESSON_PR], |row| row.get::<_, String>(0)).unwrap();
    rows.map(|row| serde_json::from_str(&row.unwrap()).unwrap()).collect()
}

#[test]
fn summaries_fold_case_numbers_and_hashes() {
    assert_eq!(normalize("ESLint: 12 errors  in\nsrc/a.ts"), "eslint: # errors in src/a.ts");
    assert_eq!(normalize("eslint: 3 errors in src/a.ts"), "eslint: # errors in src/a.ts");
    assert_eq!(normalize("test failed at 1a2b3c4d5e"), "test failed at <hash>");
    assert_eq!(normalize("deadbeef"), "deadbeef", "a word without digits is a word");
    assert!(normalize(&"word ".repeat(100)).chars().count() <= 160);
}

#[test]
fn a_failure_on_two_tasks_recurs_and_one_task_does_not() {
    let db = memory_db();
    let events = two_failures(&db);
    let (run, tasks) = building(&db, &[("c", &[])]);
    failure(&db, &run.id, &tasks[0].id, REPO, "holdout dup_email failed", 12);
    failure(&db, &run.id, &tasks[0].id, REPO, "holdout dup_email failed", 13);
    failure(&db, &run.id, &tasks[0].id, "acme/other", "eslint: 1 errors in src/a.ts (no-floating-promises)", 14);

    let found = recurring(&db, &solo(), REPO).unwrap();
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].summary, "eslint: # errors in src/a.ts (no-floating-promises)");
    assert_eq!(found[0].dimension, "deterministicGates");
    assert_eq!(found[0].task_ids.len(), 2);
    let mut cited = found[0].event_ids.clone();
    cited.sort();
    let mut expected = events;
    expected.sort();
    assert_eq!(cited, expected);
    assert!(recurring(&db, &OwnerScope::new("owner-other", None), REPO).unwrap().is_empty());
}

#[test]
fn a_grounded_taste_lesson_is_proposed_with_one_pull_request_row() {
    let db = memory_db();
    let events = two_failures(&db);
    let result = submit_one(&db, &taste(&events), 20);
    let lesson = result.lesson.expect("accepted");
    assert_eq!((lesson.state.as_str(), lesson.kind, lesson.repo_id.as_str()), ("proposed", FactoryLessonKind::TasteRule, REPO));
    assert_eq!(lesson.cites, events);
    assert_eq!(lesson_outbox(&db), [json!({"lessonId": lesson.id, "repo": REPO})]);
    let kinds: Vec<String> = store::list_audit_events(&db, &solo(), None).unwrap().into_iter().map(|event| event.event_kind).collect();
    assert!(kinds.contains(&"lesson_proposed".to_owned()));
    assert_eq!(list_lessons(&db, &solo(), REPO).unwrap().len(), 1);
}

#[test]
fn a_reply_without_one_lesson_block_is_invalid() {
    let db = memory_db();
    let events = two_failures(&db);
    assert_eq!(refused(&submit_text(&db, "No block here.", None, 20)), INVALID_LESSON);
    let two = format!("{}{}", reply(&taste(&events)), reply(&taste(&events)));
    assert_eq!(refused(&submit_text(&db, &two, None, 20)), INVALID_LESSON);
    let mut extra = taste(&events);
    extra["tier"] = json!("L4");
    assert_eq!(refused(&submit_one(&db, &extra, 20)), INVALID_LESSON, "no field to raise a tier");
    let mut wrong_shape = taste(&events);
    wrong_shape["change"] = json!({"glob": "src/**", "maxTier": "L1"});
    assert_eq!(refused(&submit_one(&db, &wrong_shape, 20)), INVALID_LESSON);
}

#[test]
fn each_refusal_has_its_code_and_is_audited() {
    let db = memory_db();
    let events = two_failures(&db);
    assert_eq!(refused(&submit_one(&db, &taste(&[]), 20)), UNGROUNDED);
    assert_eq!(refused(&submit_one(&db, &taste(&["made-up".to_owned()]), 20)), INVENTED_CITATION);

    // A real event of another kind, or of another repository, is not a failure to cite.
    let (run, tasks) = building(&db, &[("z", &[])]);
    let other_repo = failure(&db, &run.id, &tasks[0].id, "acme/other", "x", 15);
    assert_eq!(refused(&submit_one(&db, &taste(std::slice::from_ref(&other_repo)), 20)), INVENTED_CITATION);
    let tx = store::begin(&db).unwrap();
    let unrelated = store::append_audit_event(&tx, &solo(), None, None, "person:p1", "holdout_put", &json!({}), at(16)).unwrap().id;
    tx.commit().unwrap();
    assert_eq!(refused(&submit_one(&db, &taste(&[unrelated]), 20)), INVENTED_CITATION);
    // Another owner's failure is invented as far as this owner goes.
    let theirs = submit(
        &db,
        &OwnerScope::new("owner-other", None),
        "person:p2",
        &wire::LessonSubmitParams { repo_id: REPO.into(), project_id: None, reply: reply(&taste(&events)) },
        None,
        at(20),
    )
    .unwrap();
    assert_eq!(refused(&theirs), INVENTED_CITATION);

    let audited = store::list_audit_events(&db, &solo(), None).unwrap().into_iter().filter(|event| event.event_kind == "lesson_refused").count();
    assert_eq!(audited, 4);
    assert!(lesson_outbox(&db).is_empty());
}

#[test]
fn anything_that_lets_agents_do_more_widens_permissions() {
    let db = memory_db();
    let events = two_failures(&db);
    let file = config_toml::parse(
        "schema_version = 1\n[autonomy]\ndefault_tier = \"L2\"\n[[autonomy.path_rules]]\nglob = \"src/billing/**\"\nmax_tier = \"L1\"\nrisk_class = \"high\"\n[budget]\nmax_usd_cents = 500\n",
    )
    .unwrap();
    let with = |kind: &str, change: Value| {
        let mut lesson = taste(&events);
        lesson["kind"] = json!(kind);
        lesson["change"] = change;
        refused(&submit_text(&db, &reply(&lesson), Some(&file), 20)).to_owned()
    };
    for (kind, change) in [
        ("taste_rule", json!({"verb": "allow", "rule": "Unawaited promises in tests"})),
        ("gate", json!({"name": "lint", "kind": "deterministic", "command": "npm run lint", "remove": true})),
        ("gate", json!({"name": "vibes", "kind": "advisory", "reviewer": "x"})),
        ("path_rule", json!({"glob": "src/billing/**", "maxTier": "L3", "riskClass": "high"})),
        ("path_rule", json!({"glob": "src/billing/**", "maxTier": "L1", "riskClass": "low"})),
        ("path_rule", json!({"glob": "src/billing/**", "maxTier": "L1"})),
        ("path_rule", json!({"glob": "docs/**", "maxTier": "L4"})),
        ("gate", json!({"name": "net", "kind": "deterministic", "command": "curl x", "egressAllow": ["*.example.com"]})),
        ("gate", json!({"name": "ci", "kind": "deterministic", "command": "make", "ciRequired": false})),
        ("taste_rule", json!({"verb": "prefer", "rule": "x", "cross_family_verification": false})),
        ("taste_rule", json!({"verb": "prefer", "rule": "x", "maxUsdCents": 900})),
    ] {
        assert_eq!(with(kind, change.clone()), WIDENS_PERMISSIONS, "{kind} {change}");
    }
    // Doing less is fine: a lower tier, a higher risk, a new gate.
    assert_eq!(with("path_rule", json!({"glob": "src/api/**", "maxTier": "L1", "riskClass": "medium"})), "accepted");
    assert_eq!(with("gate", json!({"name": "types", "kind": "deterministic", "command": "npm run typecheck", "appliesTo": ["src/**"]})), "accepted");
    assert_eq!(with("path_rule", json!({"glob": "src/billing/**", "maxTier": "L0", "riskClass": "critical"})), "accepted");
}

#[test]
fn the_same_change_twice_is_a_duplicate_and_three_a_day_is_the_cap() {
    let db = memory_db();
    let events = two_failures(&db);
    assert_eq!(refused(&submit_one(&db, &taste(&events), 20)), "accepted");
    // The same change spelled with its keys the other way round.
    let mut again = taste(&events);
    again["title"] = json!("Await promises, again");
    again["change"] = json!({"rule": "Leaving a promise unawaited", "verb": "avoid"});
    assert_eq!(refused(&submit_one(&db, &again, 21)), DUPLICATE);

    let rule = |text: &str| {
        let mut lesson = taste(&events);
        lesson["change"] = json!({"verb": "prefer", "rule": text});
        lesson
    };
    assert_eq!(refused(&submit_one(&db, &rule("Typed errors"), 22)), "accepted");
    assert_eq!(refused(&submit_one(&db, &rule("Small functions"), 23)), "accepted");
    assert_eq!(refused(&submit_one(&db, &rule("Named exports"), 24)), DAILY_CAP);
    // The next UTC day starts a new count.
    assert_eq!(refused(&submit_one(&db, &rule("Named exports"), 24 + 86_400)), "accepted");
    assert_eq!(lesson_outbox(&db).len(), 4);
}

#[test]
fn the_pull_request_adds_a_lesson_file_once_and_never_touches_the_factory_file() {
    let db = memory_db();
    let scratch = tempfile::tempdir().unwrap();
    let factory_file = scratch.path().join("factory.toml");
    let text = "schema_version = 1\n[autonomy]\ndefault_tier = \"L2\"\n";
    std::fs::write(&factory_file, text).unwrap();
    let file = config_toml::parse(text).unwrap();
    let events = two_failures(&db);
    let mut lesson = taste(&events);
    lesson["kind"] = json!("path_rule");
    lesson["change"] = json!({"glob": "src/api/**", "maxTier": "L1"});
    let stored = submit_text(&db, &reply(&lesson), Some(&file), 20).lesson.unwrap();

    let item = store::claim_due(&db, "w", at(30), chrono::Duration::seconds(60), 10).unwrap().into_iter().find(|item| item.kind == OUTBOX_OPEN_LESSON_PR).unwrap();
    let recorder = Recorder::default();
    let lock = || &db;
    crate::factory::handle_outbox_item(&lock, &recorder, "w", &item).unwrap();
    crate::factory::handle_outbox_item(&lock, &recorder, "w", &item).unwrap();
    let asked = recorder.lesson_prs.borrow();
    assert_eq!(asked.len(), 1, "a lesson with a pull request is not asked again");
    let (repo, branch_name, path, content) = &asked[0];
    assert_eq!((repo.as_str(), branch_name.as_str()), (REPO, format!("bridge/lesson-{}", stored.id).as_str()));
    assert_eq!(path, &format!(".bridge/lessons/{}.md", stored.id));
    assert!(content.contains("Bridge does not apply it") && content.contains("\"maxTier\": \"L1\"") && content.contains(&events[0]));
    assert_eq!(get_lesson(&db, &solo(), &stored.id).unwrap().unwrap().pr_url.as_deref(), Some("https://github.com/acme/app/pull/801"));
    assert_eq!(std::fs::read_to_string(&factory_file).unwrap(), text, "the factory file is never edited");
}
