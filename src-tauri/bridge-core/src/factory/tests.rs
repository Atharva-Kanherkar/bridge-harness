//! Service, outbox worker and crash-recovery tests.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::Path;

use chrono::Duration;
use rusqlite::params;

use super::store::tests::{agent, at, blueprint_reply, person, prototype_reply, solo, started, t0};
use super::store::{self, OutboxStatus, OwnerScope};
use super::*;

/// A merge queued: repo, number, head, paths.
pub(crate) type Merge = (String, u64, String, Vec<String>);
/// A lesson pull request asked for: repo, branch, path, content.
pub(crate) type LessonPr = (String, String, String, String);
/// A revert asked for: repo, number, marker, title, body.
pub(crate) type RevertAsked = (String, u64, String, String, String);

/// Effects that remember everything, and Notes pages by tag, the way the
/// real Notes service would.
#[derive(Default)]
pub(crate) struct Recorder {
    run_changes: RefCell<Vec<wire::FactoryRunChanged>>,
    decisions: RefCell<Vec<wire::FactoryDecisionCreated>>,
    pages: RefCell<HashMap<String, (String, String)>>,
    created: Cell<usize>,
    discarded: RefCell<Vec<String>>,
    pub(crate) verifications: RefCell<Vec<wire::FactoryVerificationRequested>>,
    pub(crate) retargets: RefCell<Vec<(String, u64, String)>>,
    /// The next retarget fails, as GitHub would when the App is missing.
    retarget_fails: Cell<bool>,
    /// Simulate a crash right after a page is created, before it is recorded.
    die_after_create: Cell<bool>,
    /// Runs once, inside the next `create_note`, before the page exists: a
    /// stand-in for another worker acting while this one is between steps.
    before_create: RefCell<Option<Box<dyn FnOnce()>>>,
    /// Uploads asked for, as (owner, artifact id).
    pub(crate) uploads: RefCell<Vec<(String, String)>>,
    /// What the next uploads answer: `None` uploads, `Some(Err)` fails.
    upload_answer: RefCell<Option<Result<crate::cloud_sync::evidence::Upload, String>>>,
    /// Merges queued, as (repo, number, head, paths).
    pub(crate) merges: RefCell<Vec<Merge>>,
    /// What the next merge request answers: `None` queues it.
    pub(crate) merge_answer: RefCell<Option<git_tokens::MergeQueue>>,
    /// Reverts asked for, as (repo, number, marker, title, body).
    pub(crate) reverts: RefCell<Vec<RevertAsked>>,
    /// Lesson pull requests asked for, as (repo, branch, path, content).
    pub(crate) lesson_prs: RefCell<Vec<LessonPr>>,
}

impl OutboxEffects for Recorder {
    fn run_changed(&self, changed: wire::FactoryRunChanged) {
        self.run_changes.borrow_mut().push(changed);
    }

    fn decision_created(&self, created: wire::FactoryDecisionCreated) {
        self.decisions.borrow_mut().push(created);
    }

    fn find_note(&self, tag: &str) -> Result<Option<String>, BridgeError> {
        Ok(self.pages.borrow().get(tag).map(|(id, _)| id.clone()))
    }

    fn create_note(&self, title: &str, markdown: &str, tag: &str) -> Result<String, BridgeError> {
        let interleaved = self.before_create.borrow_mut().take();
        if let Some(interleaved) = interleaved {
            interleaved();
        }
        self.created.set(self.created.get() + 1);
        let id = format!("page-{}", self.created.get());
        assert!(!title.is_empty());
        self.pages.borrow_mut().insert(tag.to_owned(), (id.clone(), markdown.to_owned()));
        if self.die_after_create.get() {
            return Err(BridgeError::Invalid("the daemon died here".into()));
        }
        Ok(id)
    }

    fn discard_note(&self, page_id: &str) -> Result<(), BridgeError> {
        self.discarded.borrow_mut().push(page_id.to_owned());
        Ok(())
    }

    fn verification_requested(&self, requested: wire::FactoryVerificationRequested) {
        self.verifications.borrow_mut().push(requested);
    }

    fn upload_evidence(&self, owner_id: &str, artifact: &wire::FactoryEvidence) -> Result<crate::cloud_sync::evidence::Upload, BridgeError> {
        self.uploads.borrow_mut().push((owner_id.to_owned(), artifact.id.clone()));
        match self.upload_answer.borrow().clone() {
            None => Ok(crate::cloud_sync::evidence::Upload::Uploaded),
            Some(answer) => answer.map_err(BridgeError::Invalid),
        }
    }

    fn retarget_pull_request(&self, repo: &git_tokens::RepoSlug, number: u64, base: &str) -> Result<(), BridgeError> {
        if self.retarget_fails.replace(false) {
            return Err(BridgeError::Invalid("The Factory GitHub App is not set up".into()));
        }
        self.retargets.borrow_mut().push((format!("{}/{}", repo.owner(), repo.name()), number, base.to_owned()));
        Ok(())
    }

    fn enqueue_pull_request(&self, repo: &git_tokens::RepoSlug, number: u64, head_sha: &str, paths: &[String]) -> Result<git_tokens::MergeQueue, BridgeError> {
        self.merges.borrow_mut().push((format!("{}/{}", repo.owner(), repo.name()), number, head_sha.to_owned(), paths.to_vec()));
        Ok(self.merge_answer.borrow_mut().take().unwrap_or(git_tokens::MergeQueue::Queued))
    }

    fn revert_pull_request(&self, repo: &git_tokens::RepoSlug, number: u64, marker: &str, title: &str, body: &str) -> Result<git_tokens::Revert, BridgeError> {
        let mut reverts = self.reverts.borrow_mut();
        reverts.push((format!("{}/{}", repo.owner(), repo.name()), number, marker.to_owned(), title.to_owned(), body.to_owned()));
        Ok(git_tokens::Revert::Opened { number: 900 + reverts.len() as u64, url: format!("https://github.com/{}/{}/pull/{}", repo.owner(), repo.name(), 900 + reverts.len()) })
    }

    fn open_file_pull_request(&self, repo: &git_tokens::RepoSlug, branch: &str, path: &str, content: &str, _title: &str, _body: &str) -> Result<(u64, String), BridgeError> {
        let mut asked = self.lesson_prs.borrow_mut();
        asked.push((format!("{}/{}", repo.owner(), repo.name()), branch.to_owned(), path.to_owned(), content.to_owned()));
        Ok((800 + asked.len() as u64, format!("https://github.com/{}/{}/pull/{}", repo.owner(), repo.name(), 800 + asked.len())))
    }
}

fn file_db(dir: &Path) -> Connection {
    crate::store::open(&dir.join("bridge.db")).unwrap()
}

fn statuses(db: &Connection, run_id: &str) -> Vec<OutboxStatus> {
    store::list_outbox(db, run_id).unwrap().into_iter().map(|item| item.status).collect()
}

#[test]
fn crash_mid_transition_leaves_nothing_behind() {
    let dir = tempfile::tempdir().unwrap();
    let run = {
        let db = file_db(dir.path());
        started(&db, &solo(), machine::AutonomyTier::L1)
    };
    let outbox_before = store::list_outbox(&file_db(dir.path()), &run.id).unwrap().len();
    {
        // The daemon writes the transition and dies before COMMIT.
        let db = file_db(dir.path());
        let tx = rusqlite::Transaction::new_unchecked(&db, rusqlite::TransactionBehavior::Immediate).unwrap();
        let applied = store::apply_command_in(&tx, &solo(), &run.id, &person(), &RunCommand::Pause, at(1)).unwrap();
        assert!(applied.is_ok(), "the transition itself was valid");
        drop(tx);
    }
    let db = file_db(dir.path());
    let after = store::get_run(&db, &solo(), &run.id).unwrap().unwrap();
    assert_eq!(after.overlay, wire::FactoryRunOverlay::Running);
    assert_eq!(after.updated_at, run.updated_at);
    let kinds: Vec<String> = store::list_audit_events(&db, &solo(), Some(&run.id)).unwrap().into_iter().map(|event| event.event_kind).collect();
    assert_eq!(kinds, vec!["run_started"], "no audit row survived");
    assert_eq!(store::list_outbox(&db, &run.id).unwrap().len(), outbox_before, "no outbox row survived");
    assert_eq!(store::verify_audit_chain(&db, "owner-solo").unwrap(), 2);
    // Replaying after restart lands exactly once.
    store::apply_command(&db, &solo(), &run.id, &person(), &RunCommand::Pause, at(2)).unwrap();
    let kinds: Vec<String> = store::list_audit_events(&db, &solo(), Some(&run.id)).unwrap().into_iter().map(|event| event.event_kind).collect();
    assert_eq!(kinds, vec!["run_started", "run_paused"]);
    assert_eq!(store::list_outbox(&db, &run.id).unwrap().len(), outbox_before + 1);
    assert_eq!(store::verify_audit_chain(&db, "owner-solo").unwrap(), 3);
}

#[test]
fn restart_mid_outbox_dispatch_completes_exactly_once() {
    let dir = tempfile::tempdir().unwrap();
    let old_daemon = file_db(dir.path());
    let new_daemon = file_db(dir.path());
    let run = started(&old_daemon, &solo(), machine::AutonomyTier::L1);
    let take = store::record_prototype_take(&old_daemon, &solo(), &run.id, &agent(), &prototype_reply("Wizard"), at(1)).unwrap();
    let blueprint = store::record_blueprint(&old_daemon, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(2)).unwrap();
    let decision = store::create_decision(
        &old_daemon,
        &solo(),
        &run.id,
        &agent(),
        &store::NewDecision { kind: "scope".into(), question: "Keep invites out?".into(), options: vec!["yes".into(), "no".into()], ..Default::default() },
        at(3),
    )
    .unwrap();
    let rows = store::list_outbox(&old_daemon, &run.id).unwrap().len();
    assert_eq!(rows, 6, "start, take note, take stage, blueprint note, blueprint stage, decision");

    // The old daemon claims everything, performs every effect, and dies before
    // acking a single row. One Notes page is created and never recorded.
    let effects = Recorder::default();
    effects.die_after_create.set(true);
    let lock_old = || &old_daemon;
    let claimed = store::claim_due(&old_daemon, "daemon-a", at(10), Duration::seconds(60), 100).unwrap();
    assert_eq!(claimed.len(), rows);
    let mut page_errors = 0;
    for item in &claimed {
        if handle_outbox_item(&lock_old, &effects, "daemon-a", item).is_err() {
            page_errors += 1;
            effects.die_after_create.set(false);
        }
    }
    assert_eq!(page_errors, 1, "the first page creation died before it was recorded");
    assert_eq!(effects.created.get(), 2, "one page per revision so far");
    assert!(store::get_revision(&old_daemon, &solo(), &take.id).unwrap().unwrap().notes_page_id.is_none());

    // The new daemon starts while the old leases are still live: nothing to do.
    let lock_new = || &new_daemon;
    assert_eq!(drain_outbox(&lock_new, &effects, "daemon-b", &|| at(30)).unwrap(), DrainReport::default());
    // Once they expire it takes every row over and finishes it.
    let report = drain_outbox(&lock_new, &effects, "daemon-b", &|| at(70)).unwrap();
    assert_eq!(report, DrainReport { done: rows, retried: 0, dead: 0, lost: 0 });
    assert_eq!(effects.created.get(), 2, "no page was created twice");
    let take_page = store::get_revision(&new_daemon, &solo(), &take.id).unwrap().unwrap().notes_page_id.unwrap();
    let blueprint_page = store::get_revision(&new_daemon, &solo(), &blueprint.id).unwrap().unwrap().notes_page_id.unwrap();
    assert_ne!(take_page, blueprint_page);
    assert_eq!(effects.pages.borrow().get(&note_tag(&take.id)).unwrap().0, take_page);
    assert!(effects.pages.borrow().get(&note_tag(&blueprint.id)).unwrap().1.contains(&blueprint.sha256));
    assert!(statuses(&new_daemon, &run.id).iter().all(|status| *status == OutboxStatus::Done));

    // The old daemon wakes up and tries to finish: fenced off.
    for item in &claimed {
        assert_eq!(store::ack(&old_daemon, &item.id, "daemon-a", item.attempts, at(71)).unwrap_err().code(), "lease_lost");
    }
    // Draining again finds nothing; the hints went out at least once each.
    assert_eq!(drain_outbox(&lock_new, &effects, "daemon-b", &|| at(500)).unwrap(), DrainReport::default());
    assert!(effects.decisions.borrow().iter().any(|created| created.decision_id == decision.id));
    let last = effects.run_changes.borrow().last().cloned().unwrap();
    assert_eq!(last.run_id, run.id);
    assert_eq!(last.stage, wire::FactoryRunStage::Blueprint);
    assert_eq!(effects.created.get(), 2);
}

#[test]
fn a_failing_effect_backs_off_and_an_unknown_kind_goes_dead() {
    let db = store::tests::memory_db();
    let scope = solo();
    store::enqueue(
        &db,
        &scope,
        &store::NewOutboxItem { run_id: None, task_id: None, idempotency_key: "odd".into(), kind: "launch_rockets", payload: serde_json::json!({}), max_attempts: 2 },
        t0(),
    )
    .unwrap();
    store::enqueue(
        &db,
        &scope,
        &store::NewOutboxItem {
            run_id: None,
            task_id: None,
            idempotency_key: "broken".into(),
            kind: store::OUTBOX_NOTIFY_RUN_CHANGED,
            payload: serde_json::json!({"nope": 1}),
            max_attempts: 5,
        },
        t0(),
    )
    .unwrap();
    let effects = Recorder::default();
    let lock = || &db;
    assert_eq!(drain_outbox(&lock, &effects, "w", &|| t0()).unwrap(), DrainReport { done: 0, retried: 2, dead: 0, lost: 0 });
    let odd = store::outbox_by_key(&db, &solo(), "odd").unwrap().unwrap();
    assert_eq!(odd.last_error.as_deref(), Some("unknown outbox kind launch_rockets"));
    assert_eq!(store::outbox_by_key(&db, &solo(), "broken").unwrap().unwrap().last_error.as_deref(), Some("outbox payload has no runId"));
    assert_eq!(drain_outbox(&lock, &effects, "w", &|| t0()).unwrap(), DrainReport::default(), "backing off");
    let report = drain_outbox(&lock, &effects, "w", &|| at(5)).unwrap();
    assert_eq!(report, DrainReport { done: 0, retried: 1, dead: 1, lost: 0 });
    assert_eq!(store::outbox_by_key(&db, &solo(), "odd").unwrap().unwrap().status, OutboxStatus::Dead);
    // A notification for a run that is gone is simply done.
    store::enqueue(
        &db,
        &scope,
        &store::NewOutboxItem {
            run_id: None,
            task_id: None,
            idempotency_key: "gone".into(),
            kind: store::OUTBOX_NOTIFY_RUN_CHANGED,
            payload: serde_json::json!({"runId": "missing"}),
            max_attempts: 5,
        },
        at(6),
    )
    .unwrap();
    assert_eq!(drain_outbox(&lock, &effects, "w", &|| at(6)).unwrap().done, 1);
    assert!(effects.run_changes.borrow().is_empty());
}

#[test]
fn integration_rows_ask_for_verification_of_the_current_head_and_retarget_until_github_takes_it() {
    use super::store::tests::memory_db;
    use super::store::scheduling_tests::{building, sha};
    let db = memory_db();
    let (run, _) = building(&db, &[("a", &[])]);
    let task = store::schedule(&db, &solo(), &run.id, &agent(), at(4)).unwrap().dispatched.remove(0);
    store::transition_task(&db, &solo(), &task.id, machine::TaskState::Verifying, &agent(), at(5)).unwrap();
    store::record_head(&db, &solo(), &task.id, &sha('b'), &sha('0'), &agent(), at(5)).unwrap();
    let queue = |key: &str, kind: &'static str, payload: Value| {
        let item = store::NewOutboxItem { run_id: Some(&run.id), task_id: Some(&task.id), idempotency_key: key.into(), kind, payload, max_attempts: 5 };
        store::enqueue(&db, &solo(), &item, at(6)).unwrap();
    };
    queue("v-current", integrator::OUTBOX_REQUEST_VERIFICATION, serde_json::json!({"runId": run.id, "taskId": task.id, "headSha": sha('b')}));
    queue("v-stale", integrator::OUTBOX_REQUEST_VERIFICATION, serde_json::json!({"runId": run.id, "taskId": task.id, "headSha": sha('c')}));
    queue("retarget", integrator::OUTBOX_RETARGET_PULL_REQUEST, serde_json::json!({"repo": "acme/app", "number": 12, "base": "main"}));
    queue("bad-number", integrator::OUTBOX_RETARGET_PULL_REQUEST, serde_json::json!({"repo": "acme/app", "number": 0, "base": "main"}));

    let effects = Recorder::default();
    effects.retarget_fails.set(true);
    let lock = || &db;
    let first = drain_outbox(&lock, &effects, "w", &|| at(6)).unwrap();
    assert_eq!(first.retried, 2, "the failed retarget and the malformed row");
    assert_eq!(store::outbox_by_key(&db, &solo(), "v-stale").unwrap().unwrap().status, OutboxStatus::Done);
    let sent = effects.verifications.borrow().clone();
    assert_eq!(sent, [wire::FactoryVerificationRequested { run_id: run.id.clone(), task_id: task.id.clone(), head_sha: sha('b') }], "the stale head asks for nothing");
    assert!(effects.retargets.borrow().is_empty());
    let failed = store::outbox_by_key(&db, &solo(), "retarget").unwrap().unwrap();
    assert!(failed.last_error.unwrap().contains("not set up"));
    assert_eq!(store::outbox_by_key(&db, &solo(), "bad-number").unwrap().unwrap().last_error.as_deref(), Some("outbox payload has no number"));

    drain_outbox(&lock, &effects, "w", &|| at(60)).unwrap();
    assert_eq!(*effects.retargets.borrow(), [("acme/app".to_owned(), 12, "main".to_owned())]);
    assert_eq!(store::outbox_by_key(&db, &solo(), "retarget").unwrap().unwrap().status, OutboxStatus::Done);
}

#[test]
fn materializing_a_recorded_note_does_nothing() {
    let db = store::tests::memory_db();
    let run = started(&db, &solo(), machine::AutonomyTier::L1);
    let revision = store::record_blueprint(&db, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    db.execute("UPDATE factory_revisions SET notes_page_id = 'existing' WHERE id = ?1", params![revision.id]).unwrap();
    let effects = Recorder::default();
    let lock = || &db;
    let report = drain_outbox(&lock, &effects, "w", &|| at(2)).unwrap();
    assert_eq!(report.done, 3);
    assert_eq!(effects.created.get(), 0);
    assert_eq!(store::get_revision(&db, &solo(), &revision.id).unwrap().unwrap().notes_page_id.as_deref(), Some("existing"));
}

#[test]
fn a_worker_that_lost_its_claim_mid_effect_records_nothing_and_discards_its_page() {
    let dir = tempfile::tempdir().unwrap();
    let db_a = file_db(dir.path());
    let db_b = file_db(dir.path());
    let run = started(&db_a, &solo(), machine::AutonomyTier::L2);
    let revision = store::record_blueprint(&db_a, &solo(), &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    let effects = std::rc::Rc::new(Recorder::default());
    let claimed = store::claim_due(&db_a, "daemon-a", at(10), Duration::seconds(60), 100).unwrap();
    let note = claimed.iter().find(|item| item.kind == store::OUTBOX_MATERIALIZE_NOTE).unwrap().clone();
    // Daemon A looked for the page, found none, and stalls past its lease.
    // Meanwhile daemon B takes the row over and finishes it.
    let b_effects = effects.clone();
    let b_path = dir.path().to_owned();
    *effects.before_create.borrow_mut() = Some(Box::new(move || {
        let db_b = file_db(&b_path);
        let report = drain_outbox(&|| &db_b, b_effects.as_ref(), "daemon-b", &|| at(80)).unwrap();
        assert_eq!(report.done, 3, "start, note and blueprint notification");
    }));
    let lock_a = || &db_a;
    let error = handle_outbox_item(&lock_a, effects.as_ref(), "daemon-a", &note).unwrap_err();
    assert_eq!(error.code(), "lease_lost");
    // B's page is on record; A's duplicate was discarded, not recorded.
    let recorded = store::get_revision(&db_b, &solo(), &revision.id).unwrap().unwrap().notes_page_id;
    assert_eq!(recorded.as_deref(), Some("page-1"));
    assert_eq!(*effects.discarded.borrow(), vec!["page-2".to_owned()]);
    assert_eq!(store::ack(&db_a, &note.id, "daemon-a", note.attempts, at(81)).unwrap_err().code(), "lease_lost");
}

#[test]
fn a_backlog_drains_in_one_pass_and_an_idle_outbox_takes_no_write_lock() {
    let db = store::tests::memory_db();
    for index in 0..(OUTBOX_BATCH * 2 + 3) {
        store::enqueue(
            &db,
            &solo(),
            &store::NewOutboxItem {
                run_id: None,
                task_id: None,
                idempotency_key: format!("gone-{index}"),
                kind: store::OUTBOX_NOTIFY_RUN_CHANGED,
                payload: serde_json::json!({"runId": "missing"}),
                max_attempts: 3,
            },
            t0(),
        )
        .unwrap();
    }
    let effects = Recorder::default();
    let lock = || &db;
    assert_eq!(drain_outbox(&lock, &effects, "w", &|| at(1)).unwrap().done, OUTBOX_BATCH * 2 + 3);
    // Nothing due: the claim must not open a write transaction. A reader
    // holding a write lock elsewhere would make BEGIN IMMEDIATE fail.
    let changes_before = db.total_changes();
    assert!(store::claim_due(&db, "w", at(2), Duration::seconds(60), 10).unwrap().is_empty());
    assert_eq!(db.total_changes(), changes_before);
    assert!(db.is_autocommit());
    // Done rows are pruned once they are old enough.
    assert_eq!(store::prune_outbox(&db, at(1)).unwrap(), 0, "kept while recent");
    assert_eq!(store::prune_outbox(&db, at(3600)).unwrap(), OUTBOX_BATCH * 2 + 3);
}

#[test]
fn an_abandoned_dead_row_never_crowds_out_live_ones() {
    let db = store::tests::memory_db();
    let enqueue = |key: &str, max_attempts: u32| {
        store::enqueue(
            &db,
            &solo(),
            &store::NewOutboxItem { run_id: None, task_id: None, idempotency_key: key.into(), kind: "effect", payload: serde_json::json!({}), max_attempts },
            t0(),
        )
        .unwrap();
    };
    enqueue("spent", 1);
    // A worker claims the one-attempt row and dies holding it.
    assert_eq!(store::claim_due(&db, "dead-worker", t0(), Duration::seconds(10), 1).unwrap().len(), 1);
    enqueue("live", 3);
    let claimed = store::claim_due(&db, "w", at(20), Duration::seconds(10), 1).unwrap();
    assert_eq!(claimed.iter().map(|item| item.idempotency_key.as_str()).collect::<Vec<_>>(), vec!["live"]);
    assert_eq!(store::outbox_by_key(&db, &solo(), "spent").unwrap().unwrap().status, OutboxStatus::Dead);
}

#[test]
fn the_outbox_signal_wakes_the_worker_and_closes() {
    let signal = OutboxSignal::default();
    let started = std::time::Instant::now();
    assert!(signal.wait(std::time::Duration::from_millis(20)), "a timeout is not a close");
    assert!(started.elapsed() >= std::time::Duration::from_millis(20));
    signal.wake();
    let woken = std::time::Instant::now();
    assert!(signal.wait(std::time::Duration::from_secs(30)));
    assert!(woken.elapsed() < std::time::Duration::from_secs(5), "a wake returns at once");
    signal.close();
    assert!(!signal.wait(std::time::Duration::from_secs(30)));
}

#[test]
fn note_titles_and_tags() {
    assert_eq!(note_title("# Ship onboarding\n\nbody"), "Ship onboarding");
    assert_eq!(note_title("# Prototype take: Wizard"), "Prototype take: Wizard");
    assert_eq!(note_title(""), "Factory revision");
    assert_eq!(note_title("#   "), "Factory revision");
    assert_eq!(note_title("# Auth | SSO \\#"), "Auth | SSO #");
    assert_eq!(note_title(&format!("# {}", "é".repeat(100))).chars().count(), 80);
    assert_eq!(note_tag("0193-ABC"), "factory-revision-0193-abc");
    assert!(worker_id().starts_with(&format!("outbox:{}:", std::process::id())));
    assert_eq!(worker_id(), worker_id(), "stable for the process");
}

fn core() -> (tempfile::TempDir, Arc<BridgeCore>) {
    let scratch = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(scratch.path()));
    (scratch, core)
}

#[test]
fn personal_scope_is_the_signed_in_personal_owner_or_local() {
    let (_scratch, core) = core();
    {
        let db = core.db.lock().unwrap();
        let (scope, actor) = personal_scope(&db).unwrap();
        assert_eq!(scope, OwnerScope::new(LOCAL_PERSONAL_OWNER, None));
        assert_eq!(actor, Actor::Person(LOCAL_PERSON.into()));
        db.execute(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, 'user_1', 'a@example.com', 'A', '2026-12-05T00:00:00Z')",
            [],
        )
        .unwrap();
        // Signed in, owners not synced yet: refused, never the signed-out
        // owner another account could also land in.
        assert_eq!(personal_scope(&db).unwrap_err().code(), "owner_pending");
        for (owner, kind, org) in [("own_team", "team", Some("org_9")), ("own_me", "person", None), ("own_org", "org", Some("org_9"))] {
            db.execute(
                "INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, role, updated_at) VALUES('user_1', ?1, ?2, 'n', ?3, 'owner', 'now')",
                params![owner, kind, org],
            )
            .unwrap();
        }
        let (scope, actor) = personal_scope(&db).unwrap();
        assert_eq!(scope, OwnerScope::new("own_me", None));
        assert_eq!(actor, Actor::Person("user_1".into()));
        db.execute("UPDATE sync_owners SET org_id = 'org_managed' WHERE owner_id = 'own_me'", []).unwrap();
        let (scope, _) = personal_scope(&db).unwrap();
        assert_eq!(scope, OwnerScope::new("own_me", Some("org_managed".into())), "a managed person's runs carry the org");
    }
}

/// An initiative and an L2 run under it, both through the service.
fn service_run(core: &BridgeCore) -> (wire::FactoryInitiative, wire::FactoryRun) {
    let initiative = create_initiative(
        core,
        &wire::InitiativeCreateParams { title: "Ship onboarding".into(), goal: "First chat in 60s".into(), budget_usd_cents: Some(5000) },
    )
    .unwrap()
    .initiative;
    assert_eq!(initiative.owner_id, LOCAL_PERSONAL_OWNER);
    assert_eq!(initiative.org_id, None);
    assert_eq!(initiative.created_by, "person:local");
    let run = start_run(
        core,
        &wire::RunStartParams {
            initiative_id: initiative.id.clone(),
            autonomy_tier: wire::FactoryAutonomyTier::L2,
            project_id: None,
            trail_id: None,
            workflow_ref: Some("factory/default".into()),
            budget_usd_cents: Some(2500),
            budget_tokens: None,
            budget_runtime_seconds: None,
            base_branch: None,
        },
    )
    .unwrap()
    .run;
    assert_eq!((run.owner_id.as_str(), run.org_id.as_deref()), (LOCAL_PERSONAL_OWNER, None));
    assert_eq!(run.workflow_ref.as_deref(), Some("factory/default"));
    (initiative, run)
}

/// Every `FactoryRunChanged` published so far.
fn run_changes(events: &mut crate::events::EventReceiver) -> Vec<wire::FactoryRunChanged> {
    let mut changes = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let CoreEvent::FactoryRunChanged(changed) = event {
            changes.push(changed);
        }
    }
    changes
}

/// Stop the run, then check the lists and the audit chain.
fn stop_and_list(core: &BridgeCore, initiative: &wire::FactoryInitiative, run: &wire::FactoryRun) {
    let listed = list_runs(core, &wire::RunListParams { initiative_id: Some(initiative.id.clone()), include_finished: false }).unwrap();
    assert_eq!(listed.runs.len(), 1);
    let stopped = stop_run(core, &wire::RunStopParams { run_id: run.id.clone() }).unwrap().run;
    assert_eq!(stopped.overlay, wire::FactoryRunOverlay::Stopped);
    assert!(list_runs(core, &wire::RunListParams::default()).unwrap().runs.is_empty());
    let initiative_read = read_initiative(core, &wire::InitiativeGetParams { initiative_id: initiative.id.clone() }).unwrap();
    assert_eq!(initiative_read.runs.len(), 1, "an initiative lists its finished runs too");
    assert_eq!(list_initiatives(core, &wire::InitiativeListParams::default()).unwrap().initiatives.len(), 1);
    assert!(read_run(core, &wire::RunGetParams { run_id: "missing".into() }).is_err());
    let db = core.db.lock().unwrap();
    assert!(store::verify_audit_chain(&db, LOCAL_PERSONAL_OWNER).unwrap() >= 8);
}

#[test]
fn the_service_runs_a_goal_to_an_approved_blueprint() {
    let (_scratch, core) = core();
    let mut events = core.events.subscribe();
    let (initiative, run) = service_run(&core);

    let prose = record_agent_reply(&core, &run.id, "planner", wire::FactoryRevisionKind::Blueprint, "Sounds good, building now!");
    assert!(prose.as_ref().unwrap_err().to_string().contains("bridge-factory-blueprint"));
    let revision =
        record_agent_reply(&core, &run.id, "planner", wire::FactoryRevisionKind::Blueprint, &blueprint_reply(&[("db", &[]), ("api", &["db"])]))
            .unwrap();
    let refused = prose.unwrap_err();
    assert_eq!(refused.code(), "missing_block");
    // The call itself performs no side effects; the worker does.
    assert!(read_run(&core, &wire::RunGetParams { run_id: run.id.clone() }).unwrap().revisions[0].notes_page_id.is_none());
    drain(&core).unwrap();
    let read = read_run(&core, &wire::RunGetParams { run_id: run.id.clone() }).unwrap();
    assert_eq!(read.run.stage, wire::FactoryRunStage::Blueprint);
    assert_eq!(read.revisions.len(), 1);
    let page_id = read.revisions[0].notes_page_id.clone().expect("the drain wrote the page");
    let page = core.notes.read(&page_id).unwrap();
    assert!(page.markdown.contains(&revision.sha256), "{}", page.markdown);
    assert!(page.markdown.contains("| `api` | Do api | medium | `db` | this project |"));

    let wrong = approve_blueprint(
        &core,
        &wire::BlueprintApproveParams { run_id: run.id.clone(), revision_id: revision.id.clone(), expected_sha256: "0".repeat(64) },
    );
    assert!(wrong.is_err());
    let approved = approve_blueprint(
        &core,
        &wire::BlueprintApproveParams { run_id: run.id.clone(), revision_id: revision.id.clone(), expected_sha256: revision.sha256.clone() },
    )
    .unwrap();
    assert_eq!(approved.run.blueprint_sha256.as_deref(), Some(revision.sha256.as_str()));
    assert_eq!(approved.tasks.iter().map(|task| task.key.as_str()).collect::<Vec<_>>(), vec!["db", "api"]);

    let paused = pause_run(&core, &wire::RunPauseParams { run_id: run.id.clone() }).unwrap().run;
    assert_eq!(paused.overlay, wire::FactoryRunOverlay::Paused);
    assert!(pause_run(&core, &wire::RunPauseParams { run_id: run.id.clone() }).is_err());
    assert_eq!(resume_run(&core, &wire::RunResumeParams { run_id: run.id.clone() }).unwrap().run.overlay, wire::FactoryRunOverlay::Running);

    drain(&core).unwrap();
    let changes = run_changes(&mut events);
    assert!(changes.len() >= 5, "start, blueprint, approval, pause, resume: {changes:?}");
    assert!(changes.iter().all(|changed| changed.run_id == run.id && changed.initiative_id == initiative.id));
    assert_eq!(changes.last().unwrap().overlay, wire::FactoryRunOverlay::Running);

    // Draining again creates no second page.
    assert_eq!(drain(&core).unwrap(), DrainReport::default());
    let tagged = core
        .notes
        .list(&crate::notes::service::ListFilter { tags: vec![note_tag(&revision.id)], include_archived: true, ..Default::default() })
        .unwrap();
    assert_eq!(tagged.len(), 1);

    stop_and_list(&core, &initiative, &run);
}

#[test]
fn a_page_left_by_a_crashed_attempt_is_reused() {
    let (_scratch, core) = core();
    let run = {
        let db = core.db.lock().unwrap();
        let (scope, _) = personal_scope(&db).unwrap();
        started(&db, &scope, machine::AutonomyTier::L1)
    };
    // Record without the service so the outbox is not drained yet.
    let revision = {
        let db = core.db.lock().unwrap();
        let (scope, _) = personal_scope(&db).unwrap();
        store::record_blueprint(&db, &scope, &run.id, &agent(), &blueprint_reply(&[("a", &[])]), Utc::now()).unwrap()
    };
    // A previous daemon created the page and died before recording it.
    let orphan = CoreEffects(&core).create_note("Onboarding", &revision.markdown, &note_tag(&revision.id)).unwrap();
    drain(&core).unwrap();
    let recorded = {
        let db = core.db.lock().unwrap();
        let (scope, _) = personal_scope(&db).unwrap();
        store::get_revision(&db, &scope, &revision.id).unwrap().unwrap().notes_page_id
    };
    assert_eq!(recorded.as_deref(), Some(orphan.as_str()));
    let tagged = core
        .notes
        .list(&crate::notes::service::ListFilter { tags: vec![note_tag(&revision.id)], include_archived: true, ..Default::default() })
        .unwrap();
    assert_eq!(tagged.len(), 1);
}

#[test]
fn decisions_resolve_through_the_service_and_announce_once_created() {
    let (_scratch, core) = core();
    let mut events = core.events.subscribe();
    let (run, decision) = {
        let db = core.db.lock().unwrap();
        let (scope, _) = personal_scope(&db).unwrap();
        let run = started(&db, &scope, machine::AutonomyTier::L1);
        let decision = store::create_decision(
            &db,
            &scope,
            &run.id,
            &agent(),
            &store::NewDecision { kind: "merge".into(), question: "Merge?".into(), options: vec!["yes".into(), "no".into()], ..Default::default() },
            Utc::now(),
        )
        .unwrap();
        (run, decision)
    };
    drain(&core).unwrap();
    let mut announced = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let CoreEvent::FactoryDecisionCreated(created) = event {
            announced.push(created);
        }
    }
    assert_eq!(announced, vec![wire::FactoryDecisionCreated { decision_id: decision.id.clone(), run_id: run.id.clone() }]);
    let resolved = resolve_decision(&core, &wire::DecisionResolveParams { decision_id: decision.id.clone(), answer: "yes".into() }).unwrap();
    assert_eq!(resolved.decision.answer.as_deref(), Some("yes"));
    assert_eq!(resolved.decision.answered_by.as_deref(), Some("person:local"));
    assert!(resolve_decision(&core, &wire::DecisionResolveParams { decision_id: decision.id, answer: "no".into() }).is_err());
}

// ---------------------------------------------------------------------------
// Evidence uploads

fn stored_artifact(db: &Connection, scope: &OwnerScope, dir: &Path) -> wire::FactoryEvidence {
    let run = started(db, scope, machine::AutonomyTier::L2);
    let revision = store::record_blueprint(db, scope, &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
    let (_, tasks) = store::approve_blueprint(db, scope, &run.id, &revision.id, &revision.sha256, &person(), at(2)).unwrap();
    let vault = evidence_vault::LocalEncryptedVault::beside(&dir.join("bridge.db"));
    let put = evidence_vault::PutArtifact {
        run: &run,
        retention_days: 30,
        task_id: &tasks[0].id,
        commit_sha: &"a".repeat(40),
        kind: wire::FactoryEvidenceKind::Log,
        name: "gate-unit.log",
        content_type: "text/plain",
        bytes: b"ok\n",
        actor: "system:verifier",
    };
    vault.put_scrubbed(db, &evidence_scrub::Scrubber::new(Vec::new()), &put, at(3)).unwrap()
}

fn remote(db: &Connection, scope: &OwnerScope, id: &str) -> wire::FactoryEvidenceRemote {
    store::get_evidence(db, scope, id).unwrap().unwrap().remote
}

#[test]
fn a_stored_artifact_is_uploaded_once_by_the_outbox() {
    let dir = tempfile::tempdir().unwrap();
    let db = Mutex::new(file_db(dir.path()));
    let scope = OwnerScope::new("own_cloud", None);
    let artifact = stored_artifact(&db.lock().unwrap(), &scope, dir.path());
    assert_eq!(artifact.remote, wire::FactoryEvidenceRemote::Pending);
    let effects = Recorder::default();
    let lock = || db.lock().unwrap();
    let report = drain_outbox(&lock, &effects, "w1", &|| at(10)).unwrap();
    assert_eq!(report.dead, 0);
    assert_eq!(effects.uploads.borrow().as_slice(), [("own_cloud".to_owned(), artifact.id.clone())]);
    assert_eq!(remote(&lock(), &scope, &artifact.id), wire::FactoryEvidenceRemote::Uploaded);
    drain_outbox(&lock, &effects, "w1", &|| at(20)).unwrap();
    assert_eq!(effects.uploads.borrow().len(), 1, "an acked row is not sent again");
}

#[test]
fn signed_out_artifacts_stay_local_and_refusals_are_logged_not_retried() {
    let dir = tempfile::tempdir().unwrap();
    let db = Mutex::new(file_db(dir.path()));
    let lock = || db.lock().unwrap();
    let local = OwnerScope::new(LOCAL_PERSONAL_OWNER, None);
    let artifact = stored_artifact(&lock(), &local, dir.path());
    let effects = Recorder::default();
    drain_outbox(&lock, &effects, "w1", &|| at(10)).unwrap();
    assert!(effects.uploads.borrow().is_empty(), "a signed-out run never calls the cloud");
    assert_eq!(remote(&lock(), &local, &artifact.id), wire::FactoryEvidenceRemote::Local);

    let cloud = OwnerScope::new("own_cloud", None);
    let refused = stored_artifact(&lock(), &cloud, dir.path());
    *effects.upload_answer.borrow_mut() = Some(Ok(crate::cloud_sync::evidence::Upload::Refused("role_required".into())));
    let report = drain_outbox(&lock, &effects, "w1", &|| at(11)).unwrap();
    assert_eq!((report.retried, report.dead), (0, 0), "a refusal is not retried");
    assert_eq!(remote(&lock(), &cloud, &refused.id), wire::FactoryEvidenceRemote::Failed);
    let lines = store::task_log(&lock(), &cloud, &refused.task_id, 0, 50).unwrap();
    assert!(lines.iter().any(|line| line.text.contains("refused the artifact gate-unit.log (role_required)")));
}

#[test]
fn an_unreachable_cloud_retries_with_backoff_and_a_purged_artifact_is_skipped() {
    let dir = tempfile::tempdir().unwrap();
    let db = Mutex::new(file_db(dir.path()));
    let lock = || db.lock().unwrap();
    let scope = OwnerScope::new("own_cloud", None);
    let artifact = stored_artifact(&lock(), &scope, dir.path());
    let effects = Recorder::default();
    *effects.upload_answer.borrow_mut() = Some(Err("Bridge Cloud is unreachable.".into()));
    let report = drain_outbox(&lock, &effects, "w1", &|| at(10)).unwrap();
    assert_eq!(report.retried, 1);
    assert_eq!(remote(&lock(), &scope, &artifact.id), wire::FactoryEvidenceRemote::Pending);

    lock().execute("DELETE FROM factory_evidence WHERE id = ?1", params![artifact.id]).unwrap();
    *effects.upload_answer.borrow_mut() = None;
    let report = drain_outbox(&lock, &effects, "w1", &|| at(10) + Duration::hours(1)).unwrap();
    assert_eq!(report.done, 1);
    assert_eq!(effects.uploads.borrow().len(), 1, "the purged artifact was not sent");
}

#[test]
fn the_proof_follows_the_newest_attestation_and_goes_stale_when_the_head_moves() {
    let (_scratch, core) = core();
    let scope = OwnerScope::new(LOCAL_PERSONAL_OWNER, None);
    let first = "1".repeat(40);
    let second = "2".repeat(40);
    let key = attestation::AttestationKey::load_or_create(&core.database_path.with_file_name(attestation::KEY_FILE)).unwrap();
    let task_id = {
        let db = lock(&core);
        let run = started(&db, &scope, machine::AutonomyTier::L2);
        let revision = store::record_blueprint(&db, &scope, &run.id, &agent(), &blueprint_reply(&[("a", &[])]), at(1)).unwrap();
        let (_, tasks) = store::approve_blueprint(&db, &scope, &run.id, &revision.id, &revision.sha256, &person(), at(2)).unwrap();
        let task_id = tasks[0].id.clone();
        db.execute("UPDATE factory_tasks SET head_sha = ?2, pr_number = 7 WHERE id = ?1", params![task_id, first]).unwrap();
        let record = store::get_run_record(&db, &scope, &run.id).unwrap().unwrap();
        let predicate = attestation::Predicate {
            schema_version: attestation::SCHEMA_VERSION,
            org_id: None,
            owner_id: scope.owner_id.clone(),
            run_id: run.id.clone(),
            task_id: task_id.clone(),
            repo: "acme/app".into(),
            base_sha: "0".repeat(40),
            commit_sha: first.clone(),
            blueprint_sha256: None,
            factory_config_sha256: None,
            policy_hash: "p".into(),
            runner_id: None,
            sandbox_digest: None,
            checks: Vec::new(),
            holdout_digest: None,
            evidence_digests: Vec::new(),
            signals: Vec::new(),
            created_at: store::stamp(at(3)),
        };
        let signed = attestation::sign(&attestation::Statement::new(predicate), &key).unwrap();
        let new = store::NewAttestation { commit_sha: &first, envelope_json: &signed.envelope_json, payload_sha256: &signed.payload_sha256, signature: &signed.signature, key_id: &signed.key_id };
        store::insert_attestation(&db, &record, &task_id, &new, "system:verifier", at(3)).unwrap();
        task_id
    };
    let read = |commit: Option<&str>| proof(&core, &wire::ProofGetParams { task_id: task_id.clone(), commit_sha: commit.map(str::to_owned) }).unwrap();

    let fresh = read(None);
    assert_eq!(fresh.commit_sha.as_deref(), Some(first.as_str()));
    assert_eq!((fresh.attestation_valid, fresh.stale, fresh.pr_head_sha.as_deref()), (Some(true), false, Some(first.as_str())));

    lock(&core).execute("UPDATE factory_tasks SET head_sha = ?2 WHERE id = ?1", params![task_id, second]).unwrap();
    let moved = read(None);
    assert_eq!(moved.commit_sha.as_deref(), Some(first.as_str()), "the proof stays on what was attested");
    assert!(moved.stale, "the pull request moved past it");
    assert_eq!(moved.pr_head_sha.as_deref(), Some(second.as_str()));
    let head = read(Some(&second));
    assert!(head.attestation.is_none() && !head.stale);
    assert!(proof(&core, &wire::ProofGetParams { task_id: task_id.clone(), commit_sha: Some("HEAD".into()) }).is_err());
}
