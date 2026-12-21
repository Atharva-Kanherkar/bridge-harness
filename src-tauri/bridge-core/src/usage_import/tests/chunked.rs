//! Plans for the database sources and plans saved a chunk at a time: what
//! `usage_history::scan_history` does with the lock released between steps.

use super::*;
use super::super::antigravity::fixtures as agy;
use super::super::scan::{parsed_under_lock, Prewritten};

fn opencode_home(h: &Harness, messages: std::ops::Range<i64>) -> PathBuf {
    let path = h.env.opencode_db_path();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let fresh = !path.exists();
    let history = if fresh { oc::create_db(&path) } else { Connection::open(&path).unwrap() };
    if fresh {
        oc::insert_session(&history, "ses_1", None, "/Users/x/proj");
    }
    for n in messages {
        let data = oc::assistant_data("claude-sonnet-5", "anthropic", 100 + n, 10, 0, 0, 0, 0.01, 1_790_000_000_000 + n * 1000);
        oc::insert_message(&history, &format!("msg_{n:04}"), "ses_1", 1_790_000_000_000 + n * 1000, &data);
    }
    path
}

fn remove_with_sidecars(path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        fs::remove_file(format!("{}{suffix}", path.display())).ok();
    }
}

/// Plan on the twin's reader after the source row is brought up to date,
/// as `scan_history` does.
fn plan_for(t: &Twin, request: &AnalyticsScanRequest, listing: Option<&[scan::ListedFile]>) -> scan::SourcePlan {
    prepare_source(&t.planned.db, &request.source).unwrap();
    plan_listed(&t.reader, request, listing).expect("the source plans")
}

#[test]
fn a_planned_opencode_scan_never_reads_the_history_under_the_lock() {
    let t = twin();
    let path = opencode_home(&t.planned, 0..3);
    let request = request_for(&t.planned.env, "opencode", 100);
    let source_id = source_id_for(&request.source);
    let plan = plan_for(&t, &request, None);
    // Whatever runs under the lock cannot read a file that is gone.
    remove_with_sidecars(&path);

    let result = scan_planned(&t.planned.db, &request, &t.planned.env, None, Some(plan)).unwrap();

    assert_eq!(result.records_imported, 3);
    assert_eq!(parsed_under_lock(&source_id), 0);
    assert_eq!(count(&t.planned.db, "SELECT COUNT(*) FROM agent_usage_observations"), 3);
}

#[test]
fn a_planned_antigravity_scan_never_reads_conversations_under_the_lock() {
    let t = twin();
    let conversations = t.planned.env.gemini_dir().join("antigravity-acp/conversations");
    let path = conversations.join("11111111-acp.db");
    let db = agy::create_db(&path);
    for idx in 0..4 {
        let usage = agy::Usage { input: 1_000, output: 20, cache_write: 0, cache_read: 0, thinking: 5 };
        agy::insert_generation(&db, idx, &agy::generation(usage, Some((1_796_284_936 + idx, 0)), "gemini-4-neon", &[]));
    }
    drop(db);
    let request = request_for(&t.planned.env, "antigravity-acp", 100);
    let source_id = source_id_for(&request.source);
    let plan = plan_for(&t, &request, None);
    fs::remove_dir_all(&conversations).unwrap();

    let result = scan_planned(&t.planned.db, &request, &t.planned.env, None, Some(plan)).unwrap();

    assert_eq!(result.records_imported, 4);
    assert_eq!(parsed_under_lock(&source_id), 0);
    assert_eq!(count(&t.planned.db, "SELECT COUNT(*) FROM agent_usage_file_cursors"), 1, "the conversation's cursor is saved");
}

#[test]
fn a_moved_opencode_cursor_falls_back_to_parsing_under_the_lock() {
    let t = twin();
    opencode_home(&t.planned, 0..3);
    let request = request_for(&t.planned.env, "opencode", 100);
    let source_id = source_id_for(&request.source);
    let stale = plan_for(&t, &request, None);
    // Another pass saves the same messages and moves the cursor first.
    let first = scan_listed(&t.planned.db, &request, &t.planned.env, None).unwrap();
    assert_eq!(first.records_imported, 3);
    opencode_home(&t.planned, 3..4);
    let before = parsed_under_lock(&source_id);

    let second = scan_planned(&t.planned.db, &request, &t.planned.env, None, Some(stale)).unwrap();

    assert_eq!(parsed_under_lock(&source_id), before + 1, "the stale plan is parsed again under the lock");
    assert_eq!(second.records_imported, 1, "only the message after the moved cursor");
    assert_eq!(count(&t.planned.db, "SELECT COUNT(*) FROM agent_usage_observations"), 4);
}

/// A Claude transcript the twin's stores both read: 25 records, after a
/// pass that saved 5 and a rewrite that makes the next pass read those 5
/// again (so the unique key ignores them).
fn claude_with_history(t: &Twin) -> PathBuf {
    let a = t.locked.env.claude_projects_dir().join("-Users-x-proj/a.jsonl");
    write_lines(&a, &claude_lines("a", 25, 0));
    for h in [&t.locked, &t.planned] {
        let request = request_for(&h.env, "claude", 5);
        scan_listed(&h.db, &request, &h.env, list_source_files(&request.source)).unwrap();
    }
    let mut lines = vec!["{\"type\":\"summary\"}".to_owned()];
    lines.extend(claude_lines("a", 25, 0));
    write_lines(&a, &lines);
    bump_mtime(&a);
    a
}

#[test]
fn chunked_and_single_writes_report_the_same_counts() {
    let t = twin();
    claude_with_history(&t);
    let request = request_for(&t.locked.env, "claude", 100);
    let listing = list_source_files(&request.source);
    let single = scan_listed(&t.locked.db, &request, &t.locked.env, listing.clone()).unwrap();

    let mut plan = plan_for(&t, &request, listing.as_deref());
    let mut prewritten = Prewritten::default();
    let mut chunks = 0;
    while plan.pending_records() > 7 {
        assert!(write_plan_chunk(&t.planned.db, &request, &mut plan, 7, &mut prewritten).unwrap());
        chunks += 1;
    }
    let chunked = scan_planned_after(&t.planned.db, &request, &t.planned.env, listing, Some(plan), prewritten).unwrap();

    assert!(chunks >= 3, "the batch went in {chunks} chunks");
    assert_eq!(chunked, single, "the scan results");
    assert!(single.records_skipped >= 5, "the rewrite's repeats are counted as skipped: {}", single.records_skipped);
    assert_eq!(imported(&t.planned.db), imported(&t.locked.db), "the stores, source counts and coverage included");
}

#[test]
fn a_crash_between_chunks_loses_and_duplicates_nothing() {
    let t = twin();
    let a = t.planned.env.claude_projects_dir().join("-Users-x-proj/a.jsonl");
    write_lines(&a, &claude_lines("a", 25, 0));
    let request = request_for(&t.planned.env, "claude", 100);
    let listing = list_source_files(&request.source);
    let mut plan = plan_for(&t, &request, listing.as_deref());
    let mut prewritten = Prewritten::default();
    for _ in 0..2 {
        assert!(write_plan_chunk(&t.planned.db, &request, &mut plan, 10, &mut prewritten).unwrap());
    }
    // The process dies here: the plan and its last chunk are lost.
    drop((plan, prewritten));
    assert_eq!(count(&t.planned.db, "SELECT COUNT(*) FROM agent_usage_observations"), 20);
    assert_eq!(
        count(&t.planned.db, "SELECT COUNT(*) FROM agent_usage_file_cursors"),
        0,
        "no cursor moved past records of a chunk that was not saved"
    );

    let next = scan_listed(&t.planned.db, &request, &t.planned.env, list_source_files(&request.source)).unwrap();

    assert_eq!(next.records_imported, 5);
    assert_eq!(next.records_skipped, 20, "the saved records are read again and ignored");
    assert_eq!(count(&t.planned.db, "SELECT COUNT(*) FROM agent_usage_observations"), 25);
    assert_eq!(count(&t.planned.db, "SELECT COUNT(DISTINCT native_record_id) FROM agent_usage_observations"), 25);
}

#[test]
fn a_crash_between_opencode_chunks_leaves_each_message_once() {
    let t = twin();
    opencode_home(&t.planned, 0..12);
    let request = request_for(&t.planned.env, "opencode", 100);
    let mut plan = plan_for(&t, &request, None);
    let mut prewritten = Prewritten::default();
    assert!(write_plan_chunk(&t.planned.db, &request, &mut plan, 5, &mut prewritten).unwrap());
    drop((plan, prewritten));

    let next = scan_listed(&t.planned.db, &request, &t.planned.env, None).unwrap();

    assert_eq!(next.records_imported, 12, "the upsert rewrites the five already saved");
    assert_eq!(count(&t.planned.db, "SELECT COUNT(*) FROM agent_usage_observations"), 12);
}

#[test]
fn a_chunk_of_a_stale_plan_saves_nothing() {
    let t = twin();
    let a = t.planned.env.claude_projects_dir().join("-Users-x-proj/a.jsonl");
    write_lines(&a, &claude_lines("a", 20, 0));
    let request = request_for(&t.planned.env, "claude", 100);
    let listing = list_source_files(&request.source);
    let mut stale = plan_for(&t, &request, listing.as_deref());
    scan_listed(&t.planned.db, &request, &t.planned.env, listing).unwrap();
    t.planned.db.execute("DELETE FROM agent_usage_observations", []).unwrap();

    let mut prewritten = Prewritten::default();
    assert!(!write_plan_chunk(&t.planned.db, &request, &mut stale, 5, &mut prewritten).unwrap());
    assert_eq!(count(&t.planned.db, "SELECT COUNT(*) FROM agent_usage_observations"), 0);
    assert!(prewritten.observations.is_empty());
}

#[test]
fn coverage_bounds_use_the_source_time_index() {
    let h = harness();
    for bound in ["MIN", "MAX"] {
        let plan: Vec<String> = h
            .db
            .prepare(&format!(
                "EXPLAIN QUERY PLAN SELECT {bound}(occurred_at) FROM agent_usage_observations WHERE source_id='s'"
            ))
            .unwrap()
            .query_map([], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(
            plan.iter().any(|step| step.contains("idx_agent_usage_observations_source_time")),
            "{bound}: {plan:?}"
        );
    }
}
