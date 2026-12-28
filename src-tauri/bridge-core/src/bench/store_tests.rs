use std::path::Path;

use super::*;
use crate::bench::fixtures::{seed_chat, task};

fn db() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    seed_chat(&db, "s");
    (dir, db)
}

fn new_run(id: &str, tasks: &[&str]) -> NewRun {
    NewRun {
        id: id.into(),
        model: BenchModel { harness: "claude".into(), model: "m".into() },
        effort: None,
        judge: Some(BenchModel { harness: "codex".into(), model: "j".into() }),
        tiers: BenchTier::ALL.to_vec(),
        grader_version: 1,
        budget_cents: 200,
        task_set_key: "set".into(),
        comparison_key: "cmp".into(),
        task_ids: tasks.iter().map(|id| (*id).to_owned()).collect(),
    }
}

#[test]
fn a_task_round_trips_and_mining_again_keeps_the_reference_patch() {
    let (_dir, db) = db();
    let mut first = task("t", "s");
    save_tasks(&db, &[first.clone()], "now").unwrap();
    assert_eq!(super::task(&db, "t").unwrap().unwrap(), first);
    save_reference_patch(&db, "t", b"\xff patch").unwrap();
    first.title = "Renamed".into();
    save_tasks(&db, &[first.clone()], "later").unwrap();
    assert_eq!(super::task(&db, "t").unwrap().unwrap().title, "Renamed");
    assert_eq!(reference_patch(&db, "t").unwrap().unwrap(), b"\xff patch", "bytes, not text");
}

#[test]
fn a_chat_deleted_while_it_was_mined_leaves_no_task() {
    let (_dir, db) = db();
    save_tasks(&db, &[task("t", "gone")], "now").unwrap();
    assert!(super::task(&db, "t").unwrap().is_none());
}

#[test]
fn required_tasks_keep_their_order_once_each_and_refuse_the_unknown() {
    let (_dir, db) = db();
    save_tasks(&db, &[task("a", "s"), task("b", "s")], "now").unwrap();
    let ids = |names: &[&str]| names.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();
    let found = require_tasks(&db, &ids(&["b", "a", "b"])).unwrap();
    assert_eq!(found.iter().map(|task| task.id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
    assert!(require_tasks(&db, &ids(&["a", "nope"])).is_err());
}

#[test]
fn only_one_run_runs_at_a_time() {
    let (_dir, db) = db();
    save_tasks(&db, &[task("t", "s")], "now").unwrap();
    insert_run(&db, &new_run("one", &["t"]), "1").unwrap();
    let refused = insert_run(&db, &new_run("two", &["t"]), "2").unwrap_err();
    assert!(refused.to_string().contains(ALREADY_RUNNING), "{refused}");
    assert!(finish_run(&db, "one", BenchRunStatus::Completed, None, "3").unwrap());
    insert_run(&db, &new_run("two", &["t"]), "4").unwrap();
    assert_eq!(running(&db).unwrap().as_deref(), Some("two"));
}

#[test]
fn a_run_refused_for_another_reason_does_not_say_one_is_running() {
    let (_dir, db) = db();
    save_tasks(&db, &[task("t", "s")], "now").unwrap();
    let refused = insert_run(&db, &NewRun { budget_cents: 0, ..new_run("one", &["t"]) }, "1").unwrap_err();
    assert!(!refused.to_string().contains(ALREADY_RUNNING), "{refused}");
}

#[test]
fn every_kind_of_token_counts_in_the_total() {
    assert_eq!(task("t", "s").original_usage.unwrap().total(), 1_300);
}

#[test]
fn a_run_whose_task_is_gone_inserts_nothing() {
    let (_dir, db) = db();
    assert!(insert_run(&db, &new_run("one", &["missing"]), "1").is_err());
    assert_eq!(running(&db).unwrap(), None);
    assert!(runs(&db, None).unwrap().is_empty());
}

#[test]
fn the_first_ending_wins() {
    let (_dir, db) = db();
    save_tasks(&db, &[task("t", "s")], "now").unwrap();
    insert_run(&db, &new_run("one", &["t"]), "1").unwrap();
    assert!(finish_run(&db, "one", BenchRunStatus::Cancelled, None, "2").unwrap());
    assert!(!finish_run(&db, "one", BenchRunStatus::Completed, None, "3").unwrap());
    assert_eq!(run(&db, "one").unwrap().run.status, BenchRunStatus::Cancelled);
}

#[test]
fn a_finished_result_reads_back_whole() {
    let (_dir, db) = db();
    save_tasks(&db, &[task("a", "s"), task("b", "s")], "now").unwrap();
    save_reference_patch(&db, "a", b"reference").unwrap();
    insert_run(&db, &new_run("one", &["b", "a"]), "1").unwrap();
    add_spend(&db, "one", "a", 700).unwrap();
    add_spend(&db, "one", "a", 300).unwrap();
    let done = Finished {
        verdict: Some(BenchVerdict::Resolved),
        tier: Some(BenchTier::HiddenTests),
        tiers: vec![BenchTierResult { tier: BenchTier::HiddenTests, status: wire::BenchTierStatus::Passed, summary: "2 files".into() }],
        evidence: vec![wire::BenchEvidence { tier: BenchTier::HiddenTests, label: "cargo test".into(), passed: Some(true), output: "ok".into() }],
        transcript: vec![wire::BenchTranscriptEntry { speaker: wire::BenchSpeaker::Agent, text: "Done".into() }],
        replay_patch: b"replay".to_vec(),
        corrective_turns: 1,
        outside_lookups: 2,
        tokens_in: 10,
        tokens_out: 5,
        wall_ms: 42,
        repository_head: Some("head".into()),
        dirty_digest: Some("dirty".into()),
        error: None,
    };
    finish_result(&db, "one", "a", &done).unwrap();
    let detail = run(&db, "one").unwrap();
    assert_eq!(detail.run.spent_microusd, 1_000);
    assert_eq!(detail.results.iter().map(|result| result.task.task_id.as_str()).collect::<Vec<_>>(), ["b", "a"], "in the order asked");
    assert_eq!((detail.run.report.resolved, detail.run.report.pending), (1, 1));
    let one = result_detail(&db, "one", "a").unwrap();
    assert_eq!((one.replay_patch.as_str(), one.reference_patch.as_str(), one.request.as_str()), ("replay", "reference", "Fix the parser"));
    assert_eq!((one.transcript, one.evidence), (done.transcript, done.evidence));
    assert_eq!((one.result.cost_microusd, one.result.corrective_turns, one.result.outside_lookups), (1_000, 1, 2));
    assert_eq!(one.result.phase, BenchPhase::Done);
    assert!(result_detail(&db, "one", "nope").is_err());
}

/// The table itself refuses a pass nothing stands behind.
#[test]
fn resolved_without_a_tier_is_refused() {
    let (_dir, db) = db();
    save_tasks(&db, &[task("a", "s")], "now").unwrap();
    insert_run(&db, &new_run("one", &["a"]), "1").unwrap();
    let done = Finished { verdict: Some(BenchVerdict::Resolved), ..Finished::default() };
    assert!(finish_result(&db, "one", "a", &done).is_err());
}

#[test]
fn a_restart_ends_the_run_and_blames_only_the_task_in_the_middle() {
    let (_dir, db) = db();
    save_tasks(&db, &[task("a", "s"), task("b", "s")], "now").unwrap();
    insert_run(&db, &new_run("one", &["a", "b"]), "1").unwrap();
    set_phase(&db, "one", "a", BenchPhase::Replaying).unwrap();
    assert_eq!(interrupt_running(&db, "2").unwrap(), 1);
    assert_eq!(interrupt_running(&db, "3").unwrap(), 0);
    let detail = run(&db, "one").unwrap();
    assert_eq!((detail.run.status, detail.run.error.as_deref()), (BenchRunStatus::Interrupted, Some(RESTARTED)));
    assert_eq!(detail.results[0].verdict, Some(BenchVerdict::InfraError));
    assert_eq!((detail.results[1].verdict, detail.results[1].phase), (None, BenchPhase::Queued));
}

#[test]
fn deleting_a_chat_deletes_its_task_and_results() {
    let (_dir, db) = db();
    seed_chat(&db, "other");
    save_tasks(&db, &[task("a", "s"), task("b", "other")], "now").unwrap();
    insert_run(&db, &new_run("one", &["a", "b"]), "1").unwrap();
    db.execute("DELETE FROM sessions WHERE id='s'", []).unwrap();
    assert!(super::task(&db, "a").unwrap().is_none());
    assert_eq!(run(&db, "one").unwrap().results.len(), 1);
}

#[test]
fn runs_list_newest_first_and_by_workspace() {
    let (_dir, db) = db();
    save_tasks(&db, &[task("a", "s")], "now").unwrap();
    for (id, at) in [("one", "2026-01-01"), ("two", "2026-01-02")] {
        insert_run(&db, &new_run(id, &["a"]), at).unwrap();
        finish_run(&db, id, BenchRunStatus::Completed, None, at).unwrap();
    }
    let ids = |workspaces: Option<&[String]>| runs(&db, workspaces).unwrap().into_iter().map(|run| run.run_id).collect::<Vec<_>>();
    assert_eq!(ids(None), ["two", "one"]);
    assert_eq!(ids(Some(&["w".to_owned()])).len(), 2);
    assert!(ids(Some(&["elsewhere".to_owned()])).is_empty());
}

#[test]
fn the_migration_adds_the_tables_to_the_previous_schema() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bridge.db");
    {
        let db = crate::store::open(&path).unwrap();
        seed_chat(&db, "s");
        db.execute_batch(
            "DROP TABLE bench_results; DROP TABLE bench_runs; DROP TABLE bench_tasks; DELETE FROM schema_version WHERE version>=138;",
        )
        .unwrap();
    }
    let db = crate::store::open(&path).unwrap();
    save_tasks(&db, &[task("a", "s")], "now").unwrap();
    assert!(super::task(&db, "a").unwrap().is_some());
}

#[test]
fn the_migration_rolls_back_whole_when_one_statement_fails() {
    let dir = tempfile::tempdir().unwrap();
    let mut db = Connection::open(dir.path().join("bare.db")).unwrap();
    // `CREATE TABLE IF NOT EXISTS` over a view does nothing, and its index
    // then fails, after `bench_tasks` was already made.
    db.execute_batch("CREATE VIEW bench_runs AS SELECT 1 AS status;").unwrap();
    let transaction = db.transaction().unwrap();
    assert!(install_store(&transaction).is_err());
    drop(transaction);
    let left: i64 =
        db.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'bench_%'", [], |row| row.get(0)).unwrap();
    assert_eq!(left, 0);
}

/// A database at 152 whose results table is the one 138 made, with a result
/// in it.
fn before_counterexamples(path: &Path) {
    let db = crate::store::open(path).unwrap();
    seed_chat(&db, "s");
    save_tasks(&db, &[task("a", "s"), task("b", "s")], "now").unwrap();
    db.execute_batch("DROP TABLE bench_results; DROP TABLE bench_runs; DELETE FROM schema_version WHERE version>=153;").unwrap();
    let transaction = db.unchecked_transaction().unwrap();
    install_store(&transaction).unwrap();
    transaction.commit().unwrap();
    insert_run(&db, &new_run("one", &["b", "a"]), "1").unwrap();
    add_spend(&db, "one", "a", 700).unwrap();
    let done = Finished {
        verdict: Some(BenchVerdict::Resolved),
        tier: Some(BenchTier::ReferenceReview),
        replay_patch: b"\xff patch".to_vec(),
        corrective_turns: 1,
        outside_lookups: 2,
        tokens_in: 3,
        tokens_out: 4,
        wall_ms: 5,
        repository_head: Some("head".into()),
        dirty_digest: Some("dirty".into()),
        error: Some("cut short".into()),
        ..Finished::default()
    };
    finish_result(&db, "one", "a", &done).unwrap();
    let found = Finished { verdict: Some(BenchVerdict::Counterexample), tier: Some(BenchTier::Proof), ..Finished::default() };
    assert!(finish_result(&db, "one", "b", &found).is_err(), "the old table has no such words");
}

fn rows(db: &Connection) -> Vec<Vec<rusqlite::types::Value>> {
    let mut statement = db.prepare("SELECT * FROM bench_results ORDER BY position").unwrap();
    let columns = statement.column_count();
    statement.query_map([], |row| (0..columns).map(|at| row.get(at)).collect()).unwrap().collect::<Result<_, _>>().unwrap()
}

fn indexed(db: &Connection) -> bool {
    db.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_bench_results_task' AND tbl_name='bench_results'", [], |row| row.get::<_, i64>(0)).unwrap() == 1
}

#[test]
fn results_keep_every_row_when_counterexamples_are_allowed() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bridge.db");
    before_counterexamples(&path);
    let before = rows(&Connection::open(&path).unwrap());
    let db = crate::store::open(&path).unwrap();
    assert_eq!(rows(&db), before);
    assert_eq!(before.len(), 2);
    assert!(indexed(&db));
    let found = Finished { verdict: Some(BenchVerdict::Counterexample), tier: Some(BenchTier::Proof), ..Finished::default() };
    finish_result(&db, "one", "b", &found).unwrap();
    let detail = run(&db, "one").unwrap();
    assert_eq!((detail.results[0].verdict, detail.results[0].tier, detail.results[0].phase), (Some(BenchVerdict::Counterexample), Some(BenchTier::Proof), BenchPhase::Done));
    assert!(db.execute("UPDATE bench_results SET verdict='proved'", []).is_err());
    assert!(db.execute("UPDATE bench_results SET verdict='resolved', tier=NULL", []).is_err());
    db.execute("DELETE FROM sessions WHERE id='s'", []).unwrap();
    assert!(rows(&db).is_empty(), "results still go with their chat");
}

#[test]
fn a_failed_rebuild_leaves_the_old_results() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bridge.db");
    before_counterexamples(&path);
    let mut db = Connection::open(&path).unwrap();
    // The index is made last, over a name something else now holds.
    db.execute_batch("DROP INDEX idx_bench_results_task; CREATE INDEX idx_bench_results_task ON bench_tasks(id);").unwrap();
    let before = rows(&db);
    let transaction = db.transaction().unwrap();
    assert!(allow_counterexamples(&transaction).is_err());
    drop(transaction);
    assert_eq!(rows(&db), before);
    let left: i64 = db.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name='bench_results_v153'", [], |row| row.get(0)).unwrap();
    assert_eq!(left, 0);
}
