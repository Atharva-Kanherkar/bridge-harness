use bridge_protocol::messages::{AnalyticsGetParams, FactoryVerificationDimension as Dimension};
use rusqlite::{params, Connection};

use super::analytics;
use crate::factory::machine::AutonomyTier;
use crate::factory::store::tests::{memory_db, started};
use crate::factory::store::OwnerScope;

fn mine() -> OwnerScope {
    OwnerScope::new("owner-a", Some("org-a".into()))
}

fn theirs() -> OwnerScope {
    OwnerScope::new("owner-b", Some("org-b".into()))
}

/// A run created at `created`, its Blueprint approved at `approved`.
fn run(db: &Connection, scope: &OwnerScope, created: &str, approved: &str) -> String {
    let run = started(db, scope, AutonomyTier::L2);
    let revision = format!("rev-{}", run.id);
    db.execute(
        "INSERT INTO factory_revisions(id, run_id, owner_id, org_id, kind, markdown, structured_json, sha256, approved_by, approved_at, created_at)
         VALUES(?1, ?2, ?3, ?4, 'blueprint', '', '{}', 'x', 'person:p1', ?5, ?5)",
        params![revision, run.id, scope.owner_id, scope.org_id, approved],
    )
    .unwrap();
    db.execute("UPDATE factory_runs SET created_at = ?2, blueprint_revision_id = ?3 WHERE id = ?1", params![run.id, created, revision]).unwrap();
    run.id
}

fn task(db: &Connection, scope: &OwnerScope, run_id: &str, key: &str, repo: &str, attempt: i64, pr: Option<i64>) -> String {
    let id = format!("{run_id}-{key}");
    db.execute(
        "INSERT INTO factory_tasks(id, run_id, owner_id, org_id, repo_id, key, title, risk_class, depends_on_json, state, attempt, max_attempts, pr_number, updated_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?6, 'medium', '[]', 'running', ?7, 3, ?8, '2026-12-01T00:00:00Z')",
        params![id, run_id, scope.owner_id, scope.org_id, repo, key, attempt, pr],
    )
    .unwrap();
    id
}

fn spend(db: &Connection, scope: &OwnerScope, run_id: &str, task_id: Option<&str>, stage: &str, model: &str, microusd: i64, tokens: (i64, i64)) {
    let initiative: String = db.query_row("SELECT initiative_id FROM factory_runs WHERE id = ?1", [run_id], |row| row.get(0)).unwrap();
    let turn = format!("turn-{}", uuid::Uuid::now_v7());
    db.execute(
        "INSERT INTO factory_spend(turn_id, owner_id, org_id, initiative_id, run_id, task_id, stage, purpose, provider, model, input_tokens, output_tokens, cost_microusd, cost_source, runtime_ms, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, 'p', 'anthropic', ?8, ?9, ?10, ?11, 'rates', 10, '2026-12-01T00:00:00Z')",
        params![turn, scope.owner_id, scope.org_id, initiative, run_id, task_id, stage, model, tokens.0, tokens.1, microusd],
    )
    .unwrap();
}

fn check(db: &Connection, run_id: &str, task_id: &str, commit: &str, dimension: Dimension, name: &str, kind: &str, status: &str, at: &str) {
    db.execute(
        "INSERT INTO factory_verifications(id, run_id, task_id, commit_sha, dimension, name, kind, status, summary, findings_json, artifact_refs_json, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '', '[]', '[]', ?9)",
        params![uuid::Uuid::now_v7().to_string(), run_id, task_id, commit, dimension.as_str(), name, kind, status, at],
    )
    .unwrap();
}

fn attest(db: &Connection, run_id: &str, task_id: &str, commit: &str, at: &str) {
    db.execute(
        "INSERT INTO factory_attestations(id, run_id, task_id, commit_sha, payload_json, payload_sha256, signature, key_id, created_at)
         VALUES(?1, ?2, ?3, ?4, '{}', 'x', 's', 'k', ?5)",
        params![uuid::Uuid::now_v7().to_string(), run_id, task_id, commit, at],
    )
    .unwrap();
}

/// Owner A: two runs in December, one in October.
/// - run 1 (shop): t1 passes first time (attested 2 h after approval), PR 10;
///   t2 fails a gate on c1, then passes on c2 (attested 6 h after), PR 11.
/// - run 2 (api): t3 has a holdout failing while gates pass, never attested.
/// - run 3 (October, shop): t4 with spend, outside a December window.
/// Owner B has a run of its own that must never count.
fn seeded() -> Connection {
    let db = memory_db();
    let a = mine();
    let r1 = run(&db, &a, "2026-12-01T00:00:00.000Z", "2026-12-01T01:00:00.000Z");
    let t1 = task(&db, &a, &r1, "t1", "acme/shop", 1, Some(10));
    let t2 = task(&db, &a, &r1, "t2", "acme/shop", 2, Some(11));
    let r2 = run(&db, &a, "2026-12-02T00:00:00.000Z", "2026-12-02T01:00:00.000Z");
    let t3 = task(&db, &a, &r2, "t3", "acme/api", 3, None);
    let r3 = run(&db, &a, "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z");
    let t4 = task(&db, &a, &r3, "t4", "acme/shop", 0, None);

    spend(&db, &a, &r1, None, "blueprint", "claude-opus", 1_000_000, (100, 50));
    spend(&db, &a, &r1, Some(&t1), "build", "claude-sonnet", 2_000_000, (1_000, 500));
    spend(&db, &a, &r1, Some(&t2), "build", "claude-sonnet", 3_000_000, (2_000, 1_000));
    spend(&db, &a, &r1, Some(&t2), "verify", "gpt-5", 500_000, (300, 200));
    spend(&db, &a, &r2, Some(&t3), "build", "claude-sonnet", 1_500_000, (900, 100));
    spend(&db, &a, &r3, Some(&t4), "build", "claude-sonnet", 9_000_000, (5_000, 5_000));

    check(&db, &r1, &t1, "c1", Dimension::DeterministicGates, "unit", "deterministic", "passed", "2026-12-01T02:00:00.000Z");
    attest(&db, &r1, &t1, "c1", "2026-12-01T03:00:00.000Z");
    check(&db, &r1, &t2, "c1", Dimension::DeterministicGates, "unit", "deterministic", "failed", "2026-12-01T02:00:00.000Z");
    check(&db, &r1, &t2, "c1", Dimension::SecurityAndSecrets, "secrets", "signal", "error", "2026-12-01T02:00:01.000Z");
    check(&db, &r1, &t2, "c2", Dimension::DeterministicGates, "unit", "deterministic", "passed", "2026-12-01T05:00:00.000Z");
    check(&db, &r1, &t2, "c2", Dimension::HoldoutScenarios, "h1", "holdout", "passed", "2026-12-01T05:00:01.000Z");
    attest(&db, &r1, &t2, "c2", "2026-12-01T07:00:00.000Z");
    check(&db, &r2, &t3, "c9", Dimension::DeterministicGates, "unit", "deterministic", "passed", "2026-12-02T02:00:00.000Z");
    check(&db, &r2, &t3, "c9", Dimension::HoldoutScenarios, "h1", "holdout", "failed", "2026-12-02T02:00:01.000Z");

    let b = theirs();
    let rb = run(&db, &b, "2026-12-01T00:00:00.000Z", "2026-12-01T01:00:00.000Z");
    let tb = task(&db, &b, &rb, "tb", "acme/shop", 5, Some(99));
    spend(&db, &b, &rb, Some(&tb), "build", "claude-sonnet", 50_000_000, (9_000, 9_000));
    check(&db, &rb, &tb, "cb", Dimension::DeterministicGates, "unit", "deterministic", "failed", "2026-12-01T02:00:00.000Z");
    check(&db, &rb, &tb, "cb", Dimension::HoldoutScenarios, "h1", "holdout", "failed", "2026-12-01T02:00:01.000Z");
    attest(&db, &rb, &tb, "cb", "2026-12-01T01:00:10.000Z");
    db
}

fn failures(result: &bridge_protocol::messages::AnalyticsGetResult, dimension: Dimension) -> i64 {
    result.failures_by_dimension.iter().find(|row| row.dimension == dimension).unwrap().failures
}

#[test]
fn every_number_matches_the_seeded_runs_and_another_owner_never_counts() {
    let db = seeded();
    let all = analytics(&db, &mine(), &AnalyticsGetParams::default()).unwrap();
    assert_eq!((all.runs, all.tasks, all.pull_requests), (3, 4, 2));
    // 1 + 2 + 3 + 0.5 + 1.5 + 9 dollars.
    assert_eq!(all.cost_cents, 1_700);
    assert_eq!(all.tokens, 150 + 1_500 + 3_000 + 500 + 1_000 + 10_000);
    assert_eq!(all.cost_per_pr_cents, Some(850));
    // t1 passed on its first commit; t2's first commit failed; t3 was never attested.
    assert_eq!(all.first_pass_rate, Some(1.0 / 3.0));
    // Holdouts ran on t2@c2 (passed) and t3@c9 (failed with gates green).
    assert_eq!(all.holdout_catch_rate, Some(0.5));
    // Attempts over the three tasks that started: (1 + 2 + 3) / 3.
    assert_eq!(all.average_attempts, Some(2.0));
    // t1: 2 h after approval, t2: 6 h after: a mean of 4 h.
    assert_eq!(all.mean_seconds_to_attested, Some(4 * 3_600));
    assert_eq!(failures(&all, Dimension::DeterministicGates), 1);
    assert_eq!(failures(&all, Dimension::SecurityAndSecrets), 1);
    assert_eq!(failures(&all, Dimension::HoldoutScenarios), 1);
    assert_eq!(all.failures_by_dimension.len(), 9);
    assert_eq!(all.failures_by_dimension[0].dimension, Dimension::DeterministicGates, "matrix order");
    let stages: Vec<(&str, i64)> = all.spend_by_stage.iter().map(|bucket| (bucket.key.as_str(), bucket.cost_cents)).collect();
    assert_eq!(stages, [("build", 1_550), ("blueprint", 100), ("verify", 50)]);
    let models: Vec<(&str, i64, i64)> = all.spend_by_model.iter().map(|bucket| (bucket.key.as_str(), bucket.cost_cents, bucket.turns)).collect();
    assert_eq!(models, [("anthropic/claude-sonnet", 1_550, 4), ("anthropic/claude-opus", 100, 1), ("anthropic/gpt-5", 50, 1)]);
    assert_eq!(all.repos, ["acme/api", "acme/shop"]);

    // Owner B sees only its own run.
    let other = analytics(&db, &theirs(), &AnalyticsGetParams::default()).unwrap();
    assert_eq!((other.runs, other.tasks, other.pull_requests, other.cost_cents), (1, 1, 1, 5_000));
    assert_eq!(other.holdout_catch_rate, Some(0.0), "its holdout failed with a gate failing too");
    assert_eq!(other.repos, ["acme/shop"]);
}

#[test]
fn the_window_and_the_repository_narrow_every_number() {
    let db = seeded();
    let december = AnalyticsGetParams { since: Some("2026-12-01T00:00:00.000Z".into()), until: Some("2027-01-01T00:00:00+00:00".into()), ..Default::default() };
    let windowed = analytics(&db, &mine(), &december).unwrap();
    assert_eq!((windowed.runs, windowed.tasks, windowed.cost_cents), (2, 3, 800));
    assert_eq!(windowed.average_attempts, Some(2.0));

    let shop = AnalyticsGetParams { repo_id: Some("acme/shop".into()), ..december.clone() };
    let narrowed = analytics(&db, &mine(), &shop).unwrap();
    // Run 1 only; the Blueprint turn has no task, so a repository leaves it out.
    assert_eq!((narrowed.runs, narrowed.tasks, narrowed.pull_requests), (1, 2, 2));
    assert_eq!(narrowed.cost_cents, 550);
    assert_eq!(narrowed.cost_per_pr_cents, Some(275));
    assert_eq!(narrowed.first_pass_rate, Some(0.5));
    assert_eq!(narrowed.holdout_catch_rate, Some(0.0));

    let empty = analytics(&db, &mine(), &AnalyticsGetParams { repo_id: Some("acme/none".into()), ..Default::default() }).unwrap();
    assert_eq!((empty.runs, empty.tasks, empty.cost_cents), (0, 0, 0));
    assert_eq!((empty.cost_per_pr_cents, empty.first_pass_rate, empty.holdout_catch_rate, empty.average_attempts, empty.mean_seconds_to_attested), (None, None, None, None, None));
    assert!(empty.failures_by_dimension.iter().all(|row| row.failures == 0));

    let bad = AnalyticsGetParams { since: Some("yesterday".into()), ..Default::default() };
    assert_eq!(analytics(&db, &mine(), &bad).unwrap_err().code(), "invalid");
}
