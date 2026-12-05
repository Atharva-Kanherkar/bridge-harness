use std::sync::Mutex;

use super::*;
use crate::cloud_sync::factory_sync::Synced;
use crate::factory::store::tests::{agent, at, memory_db, person, solo, started};

fn card(approvers: &[&str]) -> NewDecision {
    NewDecision {
        kind: "release".into(),
        question: "Ship it?".into(),
        options: vec!["approve".into(), "reject".into()],
        required_approvers: approvers.iter().map(|actor| (*actor).to_owned()).collect(),
        ..Default::default()
    }
}

fn audit(db: &Connection, run_id: &str) -> Vec<(String, String, Value)> {
    list_audit_events(db, &solo(), Some(run_id))
        .unwrap()
        .into_iter()
        .map(|event| (event.event_kind, event.actor_id, serde_json::from_str(&event.payload_json).unwrap()))
        .collect()
}

#[test]
fn a_snapshot_carries_the_persons_live_runs_and_recent_cards_in_the_clouds_shape() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let open = create_decision(&db, &solo(), &run.id, &agent(), &card(&[]), at(1)).unwrap();
    let answered = create_decision(&db, &solo(), &run.id, &agent(), &card(&["person:p1"]), at(2)).unwrap();
    resolve_decision(&db, &solo(), &answered.id, "reject", &person(), at(10)).unwrap();

    let body = sync_snapshot(&db, &solo(), &person(), at(20)).unwrap().unwrap();
    assert_eq!(body["runs"], json!([{"id": run.id, "title": "Ship onboarding", "stage": "shaping", "overlay": "running", "spent_cents": 0}]));
    let cards = body["decisions"].as_array().unwrap();
    assert_eq!(cards.len(), 2);
    let sent = cards.iter().find(|card| card["id"] == answered.id.as_str()).unwrap();
    assert_eq!(sent["answer"], "reject");
    assert_eq!(sent["answered_by"], "person:p1");
    assert_eq!(sent["answered_at"], stamp(at(10)));
    assert_eq!(sent["required_approvers"], json!(["person:p1"]));
    let waiting = cards.iter().find(|card| card["id"] == open.id.as_str()).unwrap();
    assert_eq!(waiting["created_at"], stamp(at(1)));
    assert_eq!(waiting["answer"], Value::Null);
    assert_eq!(waiting["options"], json!(["approve", "reject"]));
    let keys: Vec<&String> = waiting.as_object().unwrap().keys().collect();
    assert_eq!(keys.len(), 17, "exactly the cloud's card fields: {keys:?}");

    // Someone else's desktop sends nothing of this run.
    assert_eq!(sync_snapshot(&db, &solo(), &Actor::Person("p2".into()), at(20)).unwrap(), None);
    // A day on, the answered card is no longer sent; the open one is.
    let later = sync_snapshot(&db, &solo(), &person(), at(20) + Duration::days(2)).unwrap().unwrap();
    assert_eq!(later["decisions"].as_array().unwrap().len(), 1);
    // A stopped run is sent for a day, so the cloud hears it ended, then never.
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(30)).unwrap();
    let ended = sync_snapshot(&db, &solo(), &person(), at(40)).unwrap().unwrap();
    assert_eq!(ended["runs"][0]["overlay"], "stopped");
    assert_eq!(sync_snapshot(&db, &solo(), &person(), at(30) + Duration::days(2)).unwrap(), None);
}

#[test]
fn a_card_the_cloud_would_refuse_is_left_out_and_long_text_is_clipped() {
    assert!(cloud_actor("person:user_01HZY") && cloud_actor("system:factory_inbox") && cloud_actor("agent:builder"));
    assert!(!cloud_actor("person:") && !cloud_actor("team:x") && !cloud_actor("person:a b") && !cloud_actor("noactor"));
    assert!(cloud_id("01JF-run.1:x") && !cloud_id("-lead") && !cloud_id("") && !cloud_id(&"a".repeat(129)));
    assert_eq!(clip("ab😀c", 3), "ab", "a surrogate pair is never split");
    assert_eq!(clip("ab😀c", 4), "ab😀");

    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let decision = create_decision(&db, &solo(), &run.id, &agent(), &card(&[]), at(1)).unwrap();
    let mut long = decision.clone();
    long.question = "q".repeat(5_000);
    assert_eq!(cloud_card(&long, None).unwrap()["question"].as_str().unwrap().len(), MAX_CLOUD_TEXT);
    let mut odd = decision.clone();
    odd.required_approvers = vec!["person:a b".into()];
    assert_eq!(cloud_card(&odd, None), None);
    let mut many = decision;
    many.options = (0..21).map(|option| option.to_string()).collect();
    assert_eq!(cloud_card(&many, None), None);
}

#[test]
fn cloud_answers_snoozes_and_escalations_are_applied_once_and_audited() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let answered = create_decision(&db, &solo(), &run.id, &agent(), &card(&[]), at(1)).unwrap();
    let escalated = create_decision(&db, &solo(), &run.id, &agent(), &card(&[]), at(1)).unwrap();
    let snoozed = create_decision(&db, &solo(), &run.id, &agent(), &card(&[]), at(1)).unwrap();
    let until = stamp(at(10) + Duration::hours(1));
    let answer = json!({
        "resolutions": [
            {"id": answered.id, "answer": "approve", "answered_by": "person:p-lead", "answered_at": stamp(at(5))},
            {"id": escalated.id, "answer": "maybe", "answered_by": "person:p-lead", "answered_at": stamp(at(5))},
            {"id": "nope", "answer": "approve", "answered_by": "person:p-lead", "answered_at": stamp(at(5))},
        ],
        "cards": [
            {"id": escalated.id, "snooze_until": null, "escalated_at": stamp(at(6))},
            {"id": snoozed.id, "snooze_until": until, "escalated_at": null},
        ],
    });
    let applied = apply_cloud_sync(&db, &solo(), &answer, at(10)).unwrap();
    assert_eq!(applied, CloudApplied { answered: 1, snoozed: 1, escalated: 1 });

    let got = |id: &str| get_decision(&db, &solo(), id).unwrap().unwrap();
    let done = got(&answered.id);
    assert_eq!((done.answer.as_deref(), done.answered_by.as_deref(), done.answered_at), (Some("approve"), Some("person:p-lead"), Some(stamp(at(5)))));
    assert_eq!(got(&escalated.id).answer, None, "an answer that is not an option is left alone");
    assert_eq!(got(&escalated.id).escalated_at, Some(stamp(at(10))));
    assert_eq!(got(&snoozed.id).snooze_until, Some(until.clone()));

    let events = audit(&db, &run.id);
    let resolved = events.iter().find(|(kind, ..)| kind == "decision_resolved").unwrap();
    assert_eq!((resolved.1.as_str(), &resolved.2["via"]), ("person:p-lead", &json!("cloud")));
    let snooze = events.iter().find(|(kind, ..)| kind == "decision_snoozed").unwrap();
    assert_eq!((snooze.1.as_str(), &snooze.2["via"]), ("system:factory_cloud", &json!("cloud")));
    let raised = events.iter().find(|(kind, ..)| kind == "decision_escalated").unwrap();
    assert_eq!(raised.2["reason"], "cloud");
    assert!(verify_audit_chain(&db, "owner-solo").unwrap() > events.len(), "the chain still verifies");
    let notified = list_outbox(&db, &run.id).unwrap().iter().filter(|item| item.idempotency_key.contains(":escalated:")).count();
    assert_eq!(notified, 1, "an escalation from the cloud notifies here too");

    // The same answer again changes nothing.
    assert_eq!(apply_cloud_sync(&db, &solo(), &answer, at(11)).unwrap(), CloudApplied::default());
    assert_eq!(audit(&db, &run.id).len(), events.len());

    // A finished run's cards stay as they are.
    apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Stop, at(12)).unwrap();
    let late = json!({"resolutions": [{"id": snoozed.id, "answer": "approve", "answered_by": "person:p-lead", "answered_at": stamp(at(12))}], "cards": []});
    assert_eq!(apply_cloud_sync(&db, &solo(), &late, at(13)).unwrap(), CloudApplied::default());
}

#[test]
fn the_sync_sends_each_owner_the_signed_in_person_is_in_and_applies_the_answers() {
    let db = memory_db();
    let run = started(&db, &solo(), AutonomyTier::L2);
    let decision = create_decision(&db, &solo(), &run.id, &agent(), &card(&[]), at(1)).unwrap();
    let db = Mutex::new(db);
    let lock = || db.lock().unwrap();
    let posted: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());
    let answer = json!({"resolutions": [{"id": decision.id, "answer": "approve", "answered_by": "person:p-lead", "answered_at": stamp(at(5))}], "cards": []});
    let post = |owner: &str, body: &Value| {
        posted.lock().unwrap().push((owner.to_owned(), body.clone()));
        Ok(Synced::Answered(answer.clone()))
    };

    // Signed out: nothing is sent.
    let report = crate::factory::sync_with_cloud(&lock, &post, &|| at(10)).unwrap();
    assert_eq!(report, crate::factory::CloudSyncReport::default());
    assert!(posted.lock().unwrap().is_empty());

    {
        let db = lock();
        db.execute("INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, 'p1', 'p1@example.com', 'P One', 'now')", []).unwrap();
        for (owner, kind) in [("owner-solo", "person"), ("owner-quiet", "team")] {
            db.execute(
                "INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, role, updated_at) VALUES('p1', ?1, ?2, 'x', NULL, 'member', 'now')",
                params![owner, kind],
            )
            .unwrap();
        }
    }
    let report = crate::factory::sync_with_cloud(&lock, &post, &|| at(10)).unwrap();
    assert_eq!((report.synced, report.applied.answered), (1, 1));
    let sent = posted.lock().unwrap().clone();
    assert_eq!(sent.len(), 1, "an owner with nothing to send is skipped");
    assert_eq!(sent[0].0, "owner-solo");
    assert_eq!(sent[0].1["decisions"][0]["id"], decision.id.as_str());
    assert_eq!(get_decision(&lock(), &solo(), &decision.id).unwrap().unwrap().answer.as_deref(), Some("approve"));

    // A refusal or a failure is reported, and the next owner still syncs.
    let refused = |_: &str, _: &Value| Ok(Synced::Refused("run_conflict".into()));
    assert_eq!(crate::factory::sync_with_cloud(&lock, &refused, &|| at(20)).unwrap().refused, 1);
    let failing = |_: &str, _: &Value| Err(crate::BridgeError::Invalid("offline".into()));
    assert_eq!(crate::factory::sync_with_cloud(&lock, &failing, &|| at(20)).unwrap().failed, 1);
}
