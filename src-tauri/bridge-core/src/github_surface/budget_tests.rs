use super::*;
use crate::session_prs::tests::{git, spawn_graphql_server};
use std::sync::atomic::Ordering;

fn reported(name: &str, event: &str, started_at: &str, conclusion: CheckConclusion) -> ReportedCheck {
    ReportedCheck {
        check: PullRequestCheck { name: name.into(), status: CheckStatus::Completed, conclusion: Some(conclusion), log_url: String::new(), workflow: "CI".into() },
        started_at: started_at.into(),
        event: event.into(),
        is_status: false,
    }
}

#[test]
fn a_superseded_run_is_not_a_check() {
    let checks = latest_checks(vec![
        reported("notes", "push", "2026-12-26T05:52:34Z", CheckConclusion::Cancelled),
        reported("notes", "push", "2026-12-26T05:52:44Z", CheckConclusion::Success),
        reported("notes", "pull_request", "2026-12-26T05:00:00Z", CheckConclusion::Failure),
        reported("never-started", "push", "0001-01-01T00:00:00Z", CheckConclusion::Skipped),
    ]);
    let seen: Vec<_> = checks.iter().map(|check| (check.name.as_str(), check.conclusion)).collect();
    assert_eq!(seen, [
        ("notes", Some(CheckConclusion::Success)),
        ("notes", Some(CheckConclusion::Failure)),
        ("never-started", Some(CheckConclusion::Skipped)),
    ], "one per event, newest first");
}

#[test]
fn the_pause_follows_github_within_bounds() {
    let budget = |remaining, reset, retry_after| GraphqlBudget { limit: Some(5000), remaining, reset, retry_after };
    let seconds = |budget: GraphqlBudget| budget.pause(1_000_000).as_secs();
    assert_eq!(seconds(budget(Some(0), Some(1_000_900), None)), 900);
    assert_eq!(seconds(budget(Some(0), Some(999_000), None)), 60, "a reset already past still rests");
    assert_eq!(seconds(budget(Some(0), Some(2_000_000), None)), 3600);
    assert_eq!(seconds(budget(None, None, Some(120))), 120, "a secondary limit names its wait");
    assert_eq!(seconds(budget(None, None, None)), 300);
    assert!(budget(Some(499), None, None).nearly_spent());
    assert!(!budget(Some(500), None, None).nearly_spent());
}

#[test]
fn graphql_is_served_where_gh_looks_for_it() {
    assert_eq!(graphql_url("GitHub.com"), "https://api.github.com/graphql");
    assert_eq!(graphql_url("acme.ghe.com"), "https://api.acme.ghe.com/graphql");
    assert_eq!(graphql_url("github.acme.dev"), "https://github.acme.dev/api/graphql");
}

const SHA: &str = "0123456789012345678901234567890123456789";

/// A repository with a second worktree and a `gh` whose GraphQL commands are
/// rate limited while REST answers.
fn limited_graphql(url: Option<String>) -> (tempfile::TempDir, GithubSurface, [PathBuf; 2]) {
    let scratch = tempfile::tempdir().unwrap();
    let repo = scratch.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["commit", "--allow-empty", "-m", "fixture"]);
    git(&repo, &["remote", "add", "origin", "https://github.com/o/r.git"]);
    let linked = scratch.path().join("linked");
    git(&repo, &["worktree", "add", "-b", "feat/pr", linked.to_str().unwrap()]);
    crate::test_exec::write_executable(scratch.path().join("gh"), format!(r#"#!/bin/sh
echo "$*" >> "$(dirname "$0")/gh.log"
case "$*" in
  "auth status"*) exit 0 ;;
  "auth token"*) echo token ;;
  "pr "*) echo "GraphQL: API rate limit already exceeded for user ID 1." >&2; exit 1 ;;
  *"/pulls/7") echo '{{"number":7,"title":"Seven","state":"closed","merged":true,"draft":false,"mergeable":null,"html_url":"https://github.com/o/r/pull/7","head":{{"ref":"feat/pr","sha":"{SHA}"}}}}' ;;
  *"/commits/{SHA}/check-runs"*) echo '[{{"total_count":3,"check_runs":[{{"name":"test","status":"completed","conclusion":"cancelled","started_at":"2026-12-26T01:00:00Z","details_url":"https://ci/1","check_suite":{{"id":1}}}},{{"name":"test","status":"completed","conclusion":"success","started_at":"2026-12-26T02:00:00Z","details_url":"https://ci/2","check_suite":{{"id":2}}}}]}},{{"total_count":3,"check_runs":[{{"name":"lint","status":"in_progress","conclusion":null,"started_at":"2026-12-26T03:00:00Z","details_url":null,"check_suite":{{"id":2}}}}]}}]' ;;
  *"/commits/{SHA}/status"*) echo '[{{"statuses":[{{"context":"deploy","state":"failure","target_url":"https://deploy"}}]}}]' ;;
  *"/actions/runs?head_sha={SHA}"*) echo '[{{"workflow_runs":[{{"check_suite_id":1,"name":"CI","event":"push"}},{{"check_suite_id":2,"name":"CI","event":"push"}}]}}]' ;;
  *) exit 1 ;;
esac
"#)).unwrap();
    let mut surface = GithubSurface::discover_on_path(scratch.path());
    if let Some(url) = url {
        surface = surface.with_graphql_endpoint(url);
    }
    (scratch, surface, [repo, linked])
}

fn calls(scratch: &tempfile::TempDir, containing: &str) -> usize {
    std::fs::read_to_string(scratch.path().join("gh.log")).unwrap_or_default().lines().filter(|line| line.contains(containing)).count()
}

fn assert_read_over_rest(surface: &GithubSurface, workspace: &Path) {
    let brief = surface.pr_brief(workspace, 7).unwrap();
    assert_eq!((brief.state, brief.head_sha.as_str(), brief.head_branch.as_str()), (PullRequestState::Merged, SHA, "feat/pr"));
    let checks = surface.pr_checks(workspace, 7).unwrap();
    let seen: Vec<_> = checks.iter().map(|check| (check.name.as_str(), check.workflow.as_str(), check.status, check.conclusion)).collect();
    assert_eq!(seen, [
        ("lint", "CI", CheckStatus::InProgress, None),
        ("test", "CI", CheckStatus::Completed, Some(CheckConclusion::Success)),
        ("deploy", "", CheckStatus::Completed, Some(CheckConclusion::Failure)),
    ]);
}

#[test]
fn a_limit_gh_prints_moves_reads_to_rest() {
    let (scratch, surface, [repo, linked]) = limited_graphql(None);
    assert_read_over_rest(&surface, &repo);
    assert!(surface.is_graphql_limited(&linked), "the limit is the host's, not the workspace's");
    assert_read_over_rest(&surface, &linked);
    assert_eq!(calls(&scratch, "pr "), 1, "one refusal, then no GraphQL command at all");
    assert_eq!(calls(&scratch, "/pulls/7"), 1, "the other worktree is served from the cache");
}

#[test]
fn a_limited_batch_pauses_graphql_and_never_falls_back_to_it() {
    // What GitHub sends for a spent budget: 200, an error, no data.
    let (url, requests, _server) = spawn_graphql_server(Duration::ZERO, |_, _| {
        (200, r#"{"errors":[{"type":"RATE_LIMIT","code":"graphql_rate_limit","message":"API rate limit already exceeded for user ID 1."}]}"#.into())
    });
    let (scratch, surface, [repo, linked]) = limited_graphql(Some(url));
    let targets = [(repo.clone(), 7), (linked, 7)];
    assert!(surface.batch_pull_requests(&targets).is_empty());
    assert_read_over_rest(&surface, &repo);
    assert_eq!(surface.batch_pull_requests(&targets).len(), 2, "both worktrees read the REST answer from the cache");
    assert_eq!(requests.load(Ordering::SeqCst), 1);
    assert_eq!(calls(&scratch, "pr "), 0);
}

#[test]
fn an_incomplete_pull_request_is_left_out_of_the_batch() {
    // A token without access to checks gets a null rollup and an error, which
    // must not read as "no checks".
    let (url, _, _server) = spawn_graphql_server(Duration::ZERO, |_, _| {
        let pr = |number: u64| serde_json::json!({"number": number, "title": "t", "state": "OPEN", "headRefName": "b", "headRefOid": SHA, "url": "u", "commits": {"nodes": [{"commit": {"statusCheckRollup": null}}]}});
        (200, serde_json::json!({
            "data": {"repository": {"pr_7": pr(7), "pr_8": pr(8)}},
            "errors": [{"type": "FORBIDDEN", "path": ["repository", "pr_7", "commits", "nodes", 0, "commit", "statusCheckRollup"], "message": "Resource not accessible"}],
        }).to_string())
    });
    let (_scratch, surface, [repo, _]) = limited_graphql(Some(url));
    let reads = surface.batch_pull_requests(&[(repo.clone(), 7), (repo.clone(), 8)]);
    assert_eq!(reads.into_keys().collect::<Vec<_>>(), [(repo, 8)]);
}

/// Every transport must describe one pull request identically, or switching
/// between them looks like news. Set BRIDGE_LIVE_PRS="<checkout>:<n>,<n>".
#[test]
#[ignore = "reads GitHub"]
fn live_transports_agree() {
    let spec = std::env::var("BRIDGE_LIVE_PRS").unwrap();
    let (checkout, numbers) = spec.rsplit_once(':').unwrap();
    let path = std::env::var("PATH").unwrap();
    let surface = GithubSurface::discover_on_path(Path::new(&path)).with_graphql_endpoint(graphql_url("github.com"));
    let checkout = Path::new(checkout);
    let repository = surface.resolve_repository(checkout).unwrap();
    for number in numbers.split(',').map(|number| number.parse::<u64>().unwrap()) {
        let batch = surface.pr_briefs_and_checks(checkout, &repository, &[number]).unwrap().remove(&number).expect("batched");
        let mut rest = surface.pr_brief_over_rest(checkout, &repository, number).unwrap();
        let checks = surface.pr_checks_over_rest(checkout, &repository, number).unwrap();
        // GitHub works mergeability out lazily, per API.
        rest.mergeability = batch.0.mergeability;
        assert_eq!(batch.0, rest, "#{number} brief");
        assert_eq!(batch.1, checks, "#{number} GraphQL and REST checks");
        match surface.pr_checks_over_gh(checkout, &repository, number) {
            Ok(gh) => assert_eq!(batch.1, gh, "#{number} GraphQL and gh checks"),
            Err(error) => println!("#{number}: gh skipped, {error}"),
        }
        println!("#{number}: {} checks agree", checks.len());
    }
}
