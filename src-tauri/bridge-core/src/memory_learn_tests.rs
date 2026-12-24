use super::*;
use crate::memory_extraction::{MODE_AUTO_APPLY, MODE_PROPOSE, MODE_REMEMBER};
use crate::memory_ledger;
use bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE;

const SAID: &str = "stop running the whole suite, just the changed tests";
const RULE: &str = "Run only the tests for the changed files.";

/// One chat in a repository: an agent speaks, the person corrects it.
fn open(mode: &str) -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    crate::memory_model::set(&db, Some("claude"), Some("sonnet")).unwrap();
    memory_extraction::update_settings(&db, ACCOUNT_MEMORY_SCOPE, mode).unwrap();
    session(&db, "chat", "direct", false);
    entry(&db, "e1", "assistant.message", "Done. I ran the whole suite.");
    entry(&db, "e2", "user.message", SAID);
    (dir, db)
}

fn session(db: &Connection, id: &str, kind: &str, incognito: bool) {
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,incognito) VALUES(?1,NULL,'claude',?1,'idle','reported',?2,?3)",
        params![id, kind, incognito],
    )
    .unwrap();
}

fn entry(db: &Connection, id: &str, kind: &str, text: &str) {
    db.execute(
        "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at)
         VALUES(?1,'chat',NULL,(SELECT coalesce(max(sequence),0)+1 FROM session_entries WHERE session_id='chat'),?2,json_object('text',?3),'2026-12-01T10:00:00+00:00')",
        params![id, kind, text],
    )
    .unwrap();
}

fn model(db: &Connection) -> wire::MemoryModelSettings {
    crate::memory_model::resolve_with(db, |_| None, || Err("no standard choice in tests".into())).unwrap()
}

fn ask(db: &Connection) -> Result<String, BridgeError> {
    memory_extraction::ask(db, "chat", None, &model(db), Utc::now())
}

/// Ask, then finish the reading as the live run does, with the model's answer
/// given. Returns the digest it read and the result.
fn read(db: &Connection, rules: serde_json::Value) -> (String, wire::ChatLearning) {
    read_on(db, None, rules)
}

/// As [`read`], going on from the reading `rest_of`.
fn read_on(db: &Connection, rest_of: Option<&str>, rules: serde_json::Value) -> (String, wire::ChatLearning) {
    let run_id = memory_extraction::ask(db, "chat", rest_of, &model(db), Utc::now()).unwrap();
    let run = memory_extraction::claim(db, Utc::now(), &model(db), Some(&run_id)).unwrap().expect("claimed");
    assert_eq!(learning(db, &run_id).unwrap().status, wire::ChatLearningStatus::Reading);
    finish(db, &run, rules)
}

/// The rest of a claimed run, from its digest to the settled row.
fn finish(db: &Connection, run: &memory_extraction::ClaimedExtraction, rules: serde_json::Value) -> (String, wire::ChatLearning) {
    finish_with(db, run, serde_json::json!([]), rules)
}

fn finish_with(db: &Connection, run: &memory_extraction::ClaimedExtraction, memories: serde_json::Value, rules: serde_json::Value) -> (String, wire::ChatLearning) {
    let run_id = run.run_id.clone();
    let digest = memory_extraction::digest_for_run(db, &run.scope_key, "chat", &run_id, &run.lease_owner).unwrap().expect("a digest");
    let answer = format!("```bridge-memory-proposals\n{memories}\n```\n\n```{}\n{rules}\n```\n", corrections::FENCE_TAG);
    let mode = memory_extraction::mode_of(db, &run_id);
    let report = memory_extraction::gate(db, &run.scope_key, "chat", &mode, &answer, &digest.known, memory_extraction::asked_for(db, &run_id).unwrap()).unwrap();
    let passed = memory_extraction::corrections_to_check(db, &run.scope_key, "chat", &mode, &digest, &answer)
        .unwrap()
        .map(|check| check.keep(&std::collections::BTreeSet::from([1])))
        .unwrap_or_default();
    let taste = memory_extraction::learn_corrections(db, &run.scope_key, "chat", &mode, &digest, &answer, &passed).unwrap();
    record(db, &run_id, &run.lease_owner, &report, &taste, digest.more).unwrap();
    memory_extraction::record_coverage(db, &run_id, &run.lease_owner, &digest.through_entry_id, 0).unwrap();
    memory_extraction::settle(db, &run_id, &run.lease_owner, "completed", None, None, None, None, 0, 0, 0).unwrap();
    (digest.text, learning(db, &run_id).unwrap())
}

fn correction() -> serde_json::Value {
    serde_json::json!([{ "entry": "[e2]", "quote": SAID, "rule": RULE }])
}

fn runs(db: &Connection, status: &str) -> i64 {
    db.query_row("SELECT count(*) FROM memory_extraction_runs WHERE status=?1", params![status], |row| row.get(0)).unwrap()
}

#[test]
fn a_reading_shows_the_rule_and_what_the_person_said() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    let (_, result) = read(&db, correction());
    assert_eq!(result.status, wire::ChatLearningStatus::Done);
    assert_eq!(result.rules.len(), 1);
    assert_eq!(result.rules[0].record.body, RULE);
    assert_eq!(result.rules[0].record.status, "active");
    assert_eq!(result.rules[0].said.as_deref(), Some(SAID));
    assert!(!result.more && result.failure.is_none());
}

#[test]
fn asking_again_reads_the_chat_again_and_saves_nothing_twice() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    let (_, first) = read(&db, correction());
    let (digest, second) = read(&db, correction());
    assert!(digest.contains(SAID), "read before, and read again");
    assert!(second.rules.is_empty());
    assert_eq!(second.already_known, 1);

    memory_ledger::forget(&db, &first.rules[0].record.id).unwrap();
    let (_, third) = read(&db, correction());
    assert!(third.rules.is_empty(), "a removed rule stays removed");
    assert!(learning(&db, &first.run_id).unwrap().rules.is_empty(), "and leaves the first reading's list");
}

#[test]
fn a_memory_you_removed_stays_removed_when_you_ask_again() {
    let body = "Prefers spaces for indentation in every Python file.";
    let memories = |db: &Connection, status: &str| db.query_row("SELECT count(*) FROM memory_records WHERE layer='memory' AND status=?1", params![status], |row| row.get::<_, i64>(0)).unwrap();
    for mode in [MODE_AUTO_APPLY, MODE_PROPOSE, MODE_REMEMBER] {
        let (_dir, db) = open(mode);
        entry(&db, "e3", "user.message", "I prefer spaces for indentation in every Python file");
        let asked = |body: &str| asked_about(&db, body);
        let first = asked(body);
        assert_eq!(first.memories.len(), 1, "{mode}");
        let id = &first.memories[0].id;
        if first.memories[0].status == "proposed" {
            memory_ledger::approve(&db, id).unwrap();
        }
        memory_ledger::forget(&db, id).unwrap();
        for again in [body, "prefers spaces for indentation in every python file", "Prefers spaces, for indentation, in every Python file!"] {
            let result = asked(again);
            assert_eq!((result.memories.len(), result.already_known), (0, 1), "{mode}: {again}");
        }
        assert_eq!((memories(&db, "proposed"), memories(&db, "active")), (0, 0), "{mode}");
        assert_eq!(asked("Prefers tabs over spaces in Makefiles.").memories.len(), 1, "{mode}: another claim is not held back");
    }
    // An automatic run may still suggest it, but never makes it active.
    let (_dir, db) = open(MODE_AUTO_APPLY);
    entry(&db, "e3", "user.message", "I prefer spaces for indentation in every Python file");
    let saved = memory_ledger::save(&db, body, Some("preference"), None).unwrap();
    memory_ledger::forget(&db, &saved.id).unwrap();
    memory_extraction::enqueue_after_turn(&db, "chat", &model(&db), Utc::now() - chrono::Duration::hours(1)).unwrap();
    let run = memory_extraction::claim_due(&db, Utc::now(), &model(&db)).unwrap().unwrap();
    finish_with(&db, &run, preference(body), serde_json::json!([]));
    assert_eq!((memories(&db, "proposed"), memories(&db, "active")), (1, 0));
}

#[test]
fn a_memory_you_rejected_stays_rejected_when_you_ask_again() {
    let body = "Prefers spaces for indentation in every Python file.";
    for mode in [MODE_PROPOSE, MODE_REMEMBER] {
        let (_dir, db) = open(mode);
        entry(&db, "e3", "user.message", "I prefer spaces for indentation in every Python file");
        let first = asked_about(&db, body);
        assert_eq!((first.memories.len(), first.memories[0].status.as_str()), (1, "proposed"), "{mode}");
        memory_ledger::reject(&db, &first.memories[0].id).unwrap();
        for again in [body, "prefers spaces for indentation in every python file"] {
            assert!(asked_about(&db, again).memories.is_empty(), "{mode}: {again}");
        }
    }
}

#[test]
fn the_opposite_of_a_memory_you_removed_is_not_dropped() {
    for (removed, now) in [
        ("Prefers tabs over spaces", "Prefers spaces over tabs"),
        ("Prefers tabs over spaces in every source file of the whole project repository", "Prefers spaces over tabs in every source file of the whole project repository"),
        ("Uses Postgres for every analytics service in the staging and production clusters", "Uses MySQL for every analytics service in the staging and production clusters"),
        ("Uses C++ at work", "Uses C# at work"),
    ] {
        let (_dir, db) = open(MODE_AUTO_APPLY);
        entry(&db, "e3", "user.message", now);
        let old = memory_ledger::save(&db, removed, Some("preference"), None).unwrap();
        memory_ledger::forget(&db, &old.id).unwrap();
        let result = asked_about(&db, now);
        assert_eq!((result.memories.len(), result.already_known), (1, 0), "{now}");
        assert!(asked_about(&db, removed).memories.is_empty(), "{removed} is still the one removed");
    }
}

/// Ask for a reading in which the model finds the one memory `body` in `e3`.
fn asked_about(db: &Connection, body: &str) -> wire::ChatLearning {
    let run_id = ask(db).unwrap();
    let run = memory_extraction::claim(db, Utc::now(), &model(db), Some(&run_id)).unwrap().unwrap();
    finish_with(db, &run, preference(body), serde_json::json!([])).1
}

fn preference(body: &str) -> serde_json::Value {
    serde_json::json!([{ "op": "add", "about": "person", "body": body, "kind": "preference", "confidenceBps": 9000, "rationale": "[e3] said so" }])
}

#[test]
fn review_first_and_manual_only_wait_for_the_person() {
    for mode in [MODE_PROPOSE, MODE_REMEMBER] {
        let (_dir, db) = open(mode);
        let (_, result) = read(&db, correction());
        assert_eq!(result.rules[0].record.status, "proposed", "{mode}");
        assert_eq!(runs(&db, "queued"), 0, "{mode}");
    }
}

#[test]
fn a_click_under_a_stricter_setting_keeps_that_reading_for_review() {
    let set = |db: &Connection, mode: &str| memory_extraction::update_settings(db, ACCOUNT_MEMORY_SCOPE, mode).unwrap();
    for strict in [MODE_REMEMBER, MODE_PROPOSE] {
        for under_way in [false, true] {
            let (_dir, db) = open(MODE_AUTO_APPLY);
            memory_extraction::enqueue_after_turn(&db, "chat", &model(&db), Utc::now() - chrono::Duration::hours(1)).unwrap();
            let claimed = under_way.then(|| memory_extraction::claim_due(&db, Utc::now(), &model(&db)).unwrap().unwrap());
            set(&db, strict);
            let run_id = ask(&db).unwrap();
            let run = claimed.unwrap_or_else(|| memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&run_id)).unwrap().unwrap());
            assert_eq!(run.run_id, run_id);
            set(&db, MODE_AUTO_APPLY);
            let (_, result) = finish(&db, &run, correction());
            assert_eq!(result.rules[0].record.status, "proposed", "{strict}, under way {under_way}");
        }
    }
}

#[test]
fn manual_only_still_runs_nothing_by_itself() {
    let (_dir, db) = open(MODE_REMEMBER);
    assert!(!memory_extraction::enqueue_after_turn(&db, "chat", &model(&db), Utc::now()).unwrap());
    // A run left from before the setting changed is dropped, not read.
    db.execute(
        "INSERT INTO memory_extraction_runs(id,scope_key,session_id,mode,status,due_at,created_at,updated_at) VALUES('old',?1,'chat','propose','queued','2026-01-01','2026-01-01','2026-01-01')",
        params![ACCOUNT_MEMORY_SCOPE],
    )
    .unwrap();
    assert!(memory_extraction::claim_due(&db, Utc::now(), &model(&db)).unwrap().is_none());
    assert_eq!(runs(&db, "cancelled"), 1);
}

#[test]
fn a_waiting_run_is_brought_forward_and_a_running_one_is_joined() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    memory_extraction::enqueue_after_turn(&db, "chat", &model(&db), Utc::now()).unwrap();
    assert!(memory_extraction::claim_due(&db, Utc::now(), &model(&db)).unwrap().is_none(), "it waits for quiet");
    let asked = ask(&db).unwrap();
    assert_eq!(runs(&db, "queued"), 1, "one run, not two");
    assert!(memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&asked)).unwrap().is_some());
    assert_eq!(ask(&db).unwrap(), asked, "the reading under way answers");
    assert!(memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&asked)).unwrap().is_none(), "and is not started twice");
}

#[test]
fn a_click_after_a_crash_starts_the_lost_reading_again_and_no_second_one() {
    for asked_before in [true, false] {
        let (_dir, db) = open(MODE_AUTO_APPLY);
        let before = Utc::now() - chrono::Duration::hours(1);
        if asked_before {
            memory_extraction::ask(&db, "chat", None, &model(&db), before).unwrap();
        } else {
            memory_extraction::enqueue_after_turn(&db, "chat", &model(&db), before - chrono::Duration::hours(1)).unwrap();
        }
        let lost = memory_extraction::claim_due(&db, before, &model(&db)).unwrap().unwrap();
        // Bridge restarts, and the click comes before the first maintenance tick.
        let run_id = ask(&db).unwrap();
        assert_eq!(run_id, lost.run_id);
        let again = memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&run_id)).unwrap().unwrap();
        assert_ne!(again.lease_owner, lost.lease_owner);
        assert!(memory_extraction::claim_due(&db, Utc::now(), &model(&db)).unwrap().is_none(), "one reading, not two");
        assert_eq!(finish(&db, &again, correction()).1.rules.len(), 1);
    }
}

#[test]
fn a_lost_reading_waits_for_the_one_that_holds_its_lease() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    let insert = |id: &str, lease: chrono::DateTime<Utc>| {
        db.execute(
            "INSERT INTO memory_extraction_runs(id,scope_key,session_id,mode,status,due_at,lease_owner,lease_expires_at,created_at,updated_at)
             VALUES(?1,?2,'chat','propose','running','2026-01-01',?1,?3,'2026-01-01','2026-01-01')",
            params![id, ACCOUNT_MEMORY_SCOPE, lease.to_rfc3339()],
        )
        .unwrap();
    };
    insert("lost", Utc::now() - chrono::Duration::hours(1));
    insert("live", Utc::now() + chrono::Duration::minutes(5));
    assert!(memory_extraction::claim_due(&db, Utc::now(), &model(&db)).unwrap().is_none());
    assert!(memory_extraction::claim(&db, Utc::now(), &model(&db), Some("lost")).unwrap().is_none());
    assert_eq!(ask(&db).unwrap(), "live", "a click joins the one under way");
    let later = Utc::now() + chrono::Duration::hours(1);
    assert!(memory_extraction::claim_due(&db, later, &model(&db)).unwrap().is_some());
    assert!(memory_extraction::claim_due(&db, later, &model(&db)).unwrap().is_none(), "one at a time after that too");
}

#[test]
fn naming_a_run_claims_no_other() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    session(&db, "other", "direct", false);
    let other = memory_extraction::ask(&db, "other", None, &model(&db), Utc::now() - chrono::Duration::hours(1)).unwrap();
    let asked = ask(&db).unwrap();
    assert_eq!(memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&asked)).unwrap().unwrap().run_id, asked);
    assert_eq!(memory_extraction::claim_due(&db, Utc::now(), &model(&db)).unwrap().unwrap().run_id, other);
}

#[test]
fn a_long_chat_already_read_is_read_again_from_its_latest_part() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    for index in 0..20 {
        entry(&db, &format!("long{index}"), "user.message", &format!("part {index} {}", "word ".repeat(700)));
    }
    let mut readings = 0;
    while read(&db, serde_json::json!([])).1.more {
        readings += 1;
        assert!(readings < 10, "the unread part ends");
    }
    let (digest, result) = read(&db, serde_json::json!([]));
    assert!(digest.contains("part 19 "), "the latest message is always read");
    assert!(!digest.contains("part 0 ") && !result.more);
}

#[test]
fn a_long_stretch_without_you_is_passed_over_in_every_mode() {
    for mode in [MODE_REMEMBER, MODE_PROPOSE, MODE_AUTO_APPLY] {
        let (_dir, db) = open(mode);
        read(&db, serde_json::json!([]));
        for index in 0..130 {
            entry(&db, &format!("agent{index}"), "assistant.message", &format!("step {index} {}", "word ".repeat(400)));
        }
        entry(&db, "last", "user.message", "never touch the lock file by hand");
        let rule = serde_json::json!([{ "entry": "last", "quote": "never touch the lock file by hand", "rule": "Do not edit the lock file by hand." }]);
        let (digest, result) = read(&db, rule);
        assert!(digest.contains("never touch the lock file"), "{mode}");
        assert_eq!((result.rules.len(), result.more), (1, false), "{mode}");
        assert_eq!(runs(&db, "queued"), 0, "{mode}");
    }
}

/// `count` events from the Outgoing app, which memory may keep.
fn app_events(db: &Connection, count: usize) {
    for index in 0..count {
        db.execute(
            "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at)
             VALUES(?1,'chat',NULL,(SELECT coalesce(max(sequence),0)+1 FROM session_entries WHERE session_id='chat'),?2,
                    json_object('appId','outgoing','type','sent','summary',?3),'2026-12-01T10:00:00+00:00')",
            params![format!("app{index}"), crate::apps::events::APP_EVENT_KIND, format!("Sent draft {index}.")],
        )
        .unwrap();
    }
}

#[test]
fn reading_the_rest_always_gets_further() {
    for (mode, events) in [(MODE_REMEMBER, 21), (MODE_REMEMBER, 90), (MODE_AUTO_APPLY, 90)] {
        let (_dir, db) = open(mode);
        read(&db, serde_json::json!([]));
        app_events(&db, events);
        entry(&db, "last", "user.message", "always sign off with my first name");
        let (first, mut result) = read(&db, serde_json::json!([]));
        assert!(result.more && !first.contains("always sign off"), "{mode} {events}");
        let mut seen = vec![first];
        while result.more {
            let (digest, next) = read_on(&db, Some(&result.run_id), serde_json::json!([]));
            assert!(!seen.contains(&digest), "{mode} {events}: the same part again");
            seen.push(digest);
            assert!(seen.len() < 10);
            result = next;
        }
        assert!(seen.last().unwrap().contains("always sign off"), "{mode} {events}");
        let read_to = |index: usize| seen.iter().filter(|digest| digest.contains(&format!("Sent draft {index}.\n")) || digest.ends_with(&format!("Sent draft {index}."))).count();
        assert!((0..events).all(|index| read_to(index) == 1), "{mode} {events}: every part once");
    }
}

/// Finish `run` as maintenance does, with its follow-up queued when more is left.
fn finish_in_background(db: &Connection, rules: serde_json::Value) -> (String, wire::ChatLearning) {
    let run = memory_extraction::claim_due(db, Utc::now(), &model(db)).unwrap().expect("a run is due");
    let read = finish(db, &run, rules);
    follow_up(db, &read.1);
    read
}

fn follow_up(db: &Connection, read: &wire::ChatLearning) {
    if read.more {
        let through: String = db.query_row("SELECT through_entry_id FROM memory_extraction_runs WHERE id=?1", params![read.run_id], |row| row.get(0)).unwrap();
        memory_extraction::enqueue_follow_up(db, "chat", &through, Utc::now()).unwrap();
    }
}

#[test]
fn the_rest_read_in_the_background_is_not_read_again() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    app_events(&db, 28);
    entry(&db, "e3", "assistant.message", "Sent them all.");
    entry(&db, "last", "user.message", "always sign off with my first name");
    let (_, first) = read(&db, serde_json::json!([]));
    assert!(first.more);
    follow_up(&db, &first);
    let sign_off = serde_json::json!([{ "entry": "last", "quote": "always sign off with my first name", "rule": "Sign off with the first name." }]);
    let (rest, _) = finish_in_background(&db, sign_off);
    assert!(rest.contains("always sign off"));
    let paid = runs(&db, "completed");
    for click in 0..2 {
        let run_id = memory_extraction::ask(&db, "chat", Some(&first.run_id), &model(&db), Utc::now()).unwrap();
        assert!(memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&run_id)).unwrap().is_none(), "click {click}: no turn to pay for");
        let shown = learning(&db, &run_id).unwrap();
        assert_eq!((shown.status, shown.rules.len(), shown.more), (wire::ChatLearningStatus::Done, 1, false), "click {click}: what it learned is shown");
        assert_eq!((runs(&db, "completed"), runs(&db, "queued")), (paid, 0), "click {click}");
    }

    // The chat went on: the same answer, and a way to go on from it.
    entry(&db, "later", "user.message", "and never use exclamation marks");
    let run_id = memory_extraction::ask(&db, "chat", Some(&first.run_id), &model(&db), Utc::now()).unwrap();
    assert!(learning(&db, &run_id).unwrap().more);
    let (digest, _) = read_on(&db, Some(&run_id), serde_json::json!([]));
    assert!(digest.contains("exclamation marks") && !digest.contains("always sign off"));
}

#[test]
fn clicks_and_the_background_together_read_every_part_once() {
    for clicks_first in [true, false] {
        let (_dir, db) = open(MODE_AUTO_APPLY);
        app_events(&db, 90);
        entry(&db, "last", "user.message", "always sign off with my first name");
        let (digest, mut result) = read(&db, serde_json::json!([]));
        follow_up(&db, &result);
        let mut seen = vec![digest];
        let mut background = !clicks_first;
        while result.more {
            if background {
                seen.push(finish_in_background(&db, serde_json::json!([])).0);
            }
            let run_id = memory_extraction::ask(&db, "chat", Some(&result.run_id), &model(&db), Utc::now()).unwrap();
            result = match memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&run_id)).unwrap() {
                Some(run) => {
                    let (digest, next) = finish(&db, &run, serde_json::json!([]));
                    follow_up(&db, &next);
                    seen.push(digest);
                    next
                }
                None => learning(&db, &run_id).unwrap(),
            };
            background = !background;
            assert!(seen.len() < 12);
        }
        for (index, digest) in seen.iter().enumerate() {
            assert!(!seen[..index].contains(digest), "clicks first {clicks_first}: part {index} was paid for twice");
        }
        assert!(seen.last().unwrap().contains("always sign off"));
    }
}

#[test]
fn a_part_without_you_in_it_does_not_hide_the_reading_after_it() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    let (_, first) = read(&db, serde_json::json!([]));
    for index in 0..130 {
        entry(&db, &format!("agent{index}"), "assistant.message", &format!("step {index} {}", "word ".repeat(400)));
    }
    entry(&db, "last", "user.message", "never touch the lock file by hand");
    follow_up(&db, &wire::ChatLearning { more: true, ..first.clone() });
    // Parts with nothing to cite settle without a turn, each queueing the next.
    let found = loop {
        let run = memory_extraction::claim_due(&db, Utc::now(), &model(&db)).unwrap().expect("a run is due");
        if memory_extraction::digest_for_run(&db, &run.scope_key, "chat", &run.run_id, &run.lease_owner).unwrap().is_some() {
            break finish(&db, &run, serde_json::json!([])).1;
        }
    };
    assert_eq!(memory_extraction::ask(&db, "chat", Some(&first.run_id), &model(&db), Utc::now()).unwrap(), found.run_id);
}

#[test]
fn asking_again_without_going_on_reads_the_latest_part() {
    let (_dir, db) = open(MODE_REMEMBER);
    app_events(&db, 30);
    entry(&db, "last", "user.message", "always sign off with my first name");
    let mut result = read(&db, serde_json::json!([])).1;
    while result.more {
        result = read_on(&db, Some(&result.run_id), serde_json::json!([])).1;
    }
    let (digest, again) = read(&db, serde_json::json!([]));
    assert!(digest.contains("always sign off") && !again.more, "read before, and read again");
}

#[test]
fn only_a_finished_reading_of_the_same_chat_can_be_continued() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    session(&db, "other", "direct", false);
    let (_, done) = read(&db, serde_json::json!([]));
    let on = |chat: &str, run: &str| memory_extraction::ask(&db, chat, Some(run), &model(&db), Utc::now());
    for (chat, run) in [("other", done.run_id.as_str()), ("chat", "no such run")] {
        assert!(on(chat, run).unwrap_err().to_string().contains("cannot be continued"), "{chat} {run}");
    }
    assert_eq!(runs(&db, "queued"), 0);
}

#[test]
fn unread_messages_further_back_come_first() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    read(&db, serde_json::json!([]));
    for index in 0..80 {
        entry(&db, &format!("new{index}"), "user.message", &format!("message {index}."));
    }
    let (digest, result) = read(&db, serde_json::json!([]));
    assert!(digest.contains("message 0.") && !digest.contains("message 79.") && result.more);
    let (digest, result) = read(&db, serde_json::json!([]));
    assert!(digest.contains("message 79.") && !result.more);
}

#[test]
fn chats_bridge_may_not_read_are_refused() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    session(&db, "private", "direct", true);
    session(&db, "worker", "worker", false);
    for (chat, reason) in [("private", "private chat"), ("worker", "agent's"), ("missing", "no longer exists")] {
        let error = memory_extraction::ask(&db, chat, None, &model(&db), Utc::now()).unwrap_err().to_string();
        assert!(error.contains(reason), "{chat}: {error}");
    }
    let none = wire::MemoryModelSettings { resolved: None, ..model(&db) };
    assert!(memory_extraction::ask(&db, "chat", None, &none, Utc::now()).unwrap_err().to_string().contains("No memory model"));
    assert_eq!(runs(&db, "queued"), 0);
}

#[test]
fn a_failed_reading_says_why_and_an_empty_chat_is_done() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    let run_id = ask(&db).unwrap();
    let run = memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&run_id)).unwrap().unwrap();
    memory_extraction::settle(&db, &run_id, &run.lease_owner, "failed", Some("deadline exceeded"), None, None, None, 0, 0, 0).unwrap();
    let failed = learning(&db, &run_id).unwrap();
    assert_eq!((failed.status, failed.failure.as_deref()), (wire::ChatLearningStatus::Failed, Some("deadline exceeded")));

    session(&db, "empty", "direct", false);
    let run_id = memory_extraction::ask(&db, "empty", None, &model(&db), Utc::now()).unwrap();
    let run = memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&run_id)).unwrap().unwrap();
    assert!(memory_extraction::digest_for_run(&db, &run.scope_key, "empty", &run_id, &run.lease_owner).unwrap().is_none());
    let empty = learning(&db, &run_id).unwrap();
    assert_eq!((empty.status, empty.failure), (wire::ChatLearningStatus::Done, None));
}

#[test]
fn the_opposite_of_a_memory_you_rejected_reaches_you() {
    let tail = "in every source file of the whole project repository including generated code and test fixtures";
    for (rejected, now) in [
        (format!("Prefers tabs over spaces {tail}"), format!("Prefers spaces over tabs {tail}")),
        (format!("Uses Postgres {tail}"), format!("Uses MySQL {tail}")),
    ] {
        for mode in [MODE_PROPOSE, MODE_REMEMBER] {
            let (_dir, db) = open(mode);
            entry(&db, "e3", "user.message", &now);
            let first = asked_about(&db, &rejected);
            memory_ledger::reject(&db, &first.memories[0].id).unwrap();
            let result = asked_about(&db, &now);
            assert_eq!((result.memories.len(), result.already_known), (1, 0), "{mode}: {now}");
            assert_eq!(result.memories[0].status, "proposed", "{mode}");
            assert!(asked_about(&db, &format!("{rejected}!")).memories.is_empty(), "{mode}: the rejected one stays so");
        }
    }
}

#[test]
fn the_rest_read_in_the_background_does_not_offer_what_you_removed() {
    let body = "Prefers tabs over spaces.";
    let (_dir, db) = open(MODE_AUTO_APPLY);
    let old = memory_ledger::save(&db, body, Some("preference"), None).unwrap();
    memory_ledger::forget(&db, &old.id).unwrap();
    app_events(&db, 28);
    entry(&db, "e3", "user.message", "I prefer tabs over spaces");
    let (_, first) = read(&db, serde_json::json!([]));
    follow_up(&db, &first);
    let run = memory_extraction::claim_due(&db, Utc::now(), &model(&db)).unwrap().unwrap();
    finish_with(&db, &run, preference(body), serde_json::json!([]));
    let waiting = || db.query_row("SELECT count(*) FROM memory_records WHERE layer='memory' AND status='proposed'", [], |row| row.get::<_, i64>(0)).unwrap();
    assert_eq!(waiting(), 1, "the automatic run may still suggest it, under Review");

    let run_id = memory_extraction::ask(&db, "chat", Some(&first.run_id), &model(&db), Utc::now()).unwrap();
    assert_eq!(run_id, run.run_id, "answered without another turn");
    let shown = learning(&db, &run_id).unwrap();
    assert_eq!((shown.memories.len(), shown.already_known), (0, 1));
    assert_eq!(waiting(), 1, "and the run is left as it was");
}

#[test]
fn a_rule_paused_since_the_reading_can_still_be_removed() {
    let (_dir, db) = open(MODE_AUTO_APPLY);
    let (_, result) = read(&db, correction());
    let id = result.rules[0].record.id.clone();
    crate::taste::score::set_state(&db, &id, Some("paused"), None).unwrap();
    let later = learning(&db, &result.run_id).unwrap();
    assert_eq!(later.rules[0].record.status, "paused", "the window says so");
    assert_eq!(memory_ledger::forget(&db, &id).unwrap().status, "deleted");
    assert!(learning(&db, &result.run_id).unwrap().rules.is_empty());
    assert!(read(&db, correction()).1.rules.is_empty(), "and it stays removed");
}

#[test]
fn a_stricter_setting_counts_even_when_it_is_taken_back() {
    let set = |db: &Connection, mode: &str| memory_extraction::update_settings(db, ACCOUNT_MEMORY_SCOPE, mode).unwrap();
    for strict in [MODE_REMEMBER, MODE_PROPOSE] {
        for running in [true, false] {
            let (_dir, db) = open(MODE_AUTO_APPLY);
            let run_id = ask(&db).unwrap();
            let claim = || memory_extraction::claim(&db, Utc::now(), &model(&db), Some(&run_id)).unwrap().unwrap();
            let claimed = running.then(claim);
            set(&db, strict);
            set(&db, MODE_AUTO_APPLY);
            let run = claimed.unwrap_or_else(claim);
            let (_, result) = finish(&db, &run, correction());
            assert_eq!(result.rules[0].record.status, "proposed", "{strict}, running {running}");
        }
    }
    let (_dir, db) = open(MODE_AUTO_APPLY);
    let (_, before) = read(&db, serde_json::json!([]));
    set(&db, MODE_PROPOSE);
    set(&db, MODE_AUTO_APPLY);
    assert_eq!(memory_extraction::mode_of(&db, &before.run_id), MODE_AUTO_APPLY, "a finished reading is history");
    assert_eq!(read(&db, correction()).1.rules[0].record.status, "active", "and the next one follows the setting");
}
