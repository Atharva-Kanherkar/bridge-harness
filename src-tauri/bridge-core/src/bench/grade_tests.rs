use std::sync::atomic::{AtomicUsize, Ordering};

use proptest::prelude::*;
use serde_json::json;

use super::super::fixtures::{agreeable, broken_double, can_isolate, task_in, Scripted};
use super::super::replay::accepted_change;
use super::*;
use crate::reviews::steps::CancelToken;
use crate::usage_pricing::Pricing;

fn tier(tier: BenchTier, status: BenchTierStatus) -> BenchTierResult {
    BenchTierResult { tier, status, summary: String::new() }
}

/// Every combination of three tiers, each absent, passed, failed or
/// unavailable, against the rule written a second way.
#[test]
fn a_verdict_follows_its_tiers_in_every_combination() {
    use BenchTierStatus::{Failed, Passed, Unavailable};
    let options = [None, Some(Passed), Some(Failed), Some(Unavailable)];
    for checks in options {
        for tests in options {
            for review in options {
                let all = [(BenchTier::Checks, checks), (BenchTier::HiddenTests, tests), (BenchTier::ReferenceReview, review)];
                let tiers: Vec<_> = all.iter().filter_map(|(name, status)| status.map(|status| tier(*name, status))).collect();
                let has = |wanted: BenchTierStatus| all.iter().any(|(_, status)| *status == Some(wanted));
                let expected = match (has(Failed), has(Passed)) {
                    (true, _) => BenchVerdict::Unresolved,
                    (false, true) => BenchVerdict::Resolved,
                    (false, false) => BenchVerdict::InfraError,
                };
                let ran = all.iter().rev().find(|(_, status)| matches!(status, Some(Passed | Failed))).map(|(name, _)| *name);
                assert_eq!(decide(&tiers), (expected, ran), "{all:?}");
            }
        }
    }
}

fn any_tier() -> impl Strategy<Value = BenchTierResult> {
    (prop::sample::select(BenchTier::ALL), prop::sample::select(BenchTierStatus::ALL)).prop_map(|(name, status)| tier(name, status))
}

proptest! {
    #[test]
    fn more_evidence_never_hides_a_failure(mut tiers in prop::collection::vec(any_tier(), 0..6), extra in any_tier()) {
        let (before, _) = decide(&tiers);
        tiers.push(extra.clone());
        let (after, _) = decide(&tiers);
        if before == BenchVerdict::Unresolved || extra.status == BenchTierStatus::Failed {
            prop_assert_eq!(after, BenchVerdict::Unresolved);
        }
        prop_assert_eq!(after == BenchVerdict::Resolved, tiers.iter().all(|tier| tier.status != BenchTierStatus::Failed) && tiers.iter().any(|tier| tier.status == BenchTierStatus::Passed));
    }

    /// No reply, however odd, is an accept without reasons or with something
    /// missing.
    #[test]
    fn a_judges_accept_always_has_reasons(reply in ".{0,200}", reasons in prop::collection::vec("[ a-z]{0,6}", 0..3), missing in prop::collection::vec("[ a-z]{0,6}", 0..3)) {
        read_judge(&reply);
        let blank = |lines: &[String]| lines.iter().all(|line| line.trim().is_empty());
        let read = read_judge(&json!({"verdict": "accept", "reasons": reasons, "missing": missing}).to_string());
        prop_assert_eq!(read.is_some(), !blank(&reasons) && blank(&missing));
    }
}

fn measured(accepted: Ran, unchanged: Option<Ran>, replay: Option<Ran>) -> Measured {
    Measured { label: "node --test".into(), accepted, unchanged, replay }
}

#[test]
fn commands_count_only_when_they_can_tell_right_from_wrong() {
    use BenchTierStatus::{Failed, Passed, Unavailable};
    let good = |replay: Ran| measured(Ran::Passed, Some(Ran::Failed), Some(replay));
    for (commands, expected) in [
        (vec![], Unavailable),
        (vec![good(Ran::Passed)], Passed),
        (vec![good(Ran::Failed)], Failed),
        (vec![good(Ran::Passed), good(Ran::Failed)], Failed),
        (vec![good(Ran::NamesMissing)], Unavailable),
        (vec![good(Ran::Passed), good(Ran::NamesMissing)], Unavailable),
        (vec![good(Ran::Passed), good(Ran::Blocked)], Unavailable),
        // It fails on the accepted change too.
        (vec![measured(Ran::Failed, None, Some(Ran::Failed))], Unavailable),
        (vec![measured(Ran::Blocked, None, None)], Unavailable),
        (vec![measured(Ran::Failed, None, None), good(Ran::Passed)], Passed),
        // It passes with no change at all.
        (vec![measured(Ran::Passed, Some(Ran::Passed), Some(Ran::Passed))], Unavailable),
        (vec![measured(Ran::Passed, Some(Ran::Passed), None), good(Ran::Failed)], Failed),
        // Checks have no run without the change.
        (vec![measured(Ran::Passed, None, Some(Ran::Passed))], Passed),
    ] {
        assert_eq!(weigh(BenchTier::HiddenTests, &commands).status, expected, "{commands:?}");
    }
}

#[test]
fn a_name_the_request_never_gave_is_not_a_failure() {
    let outcome = |status: CheckStatus, detail: &str| CommandOutcome { status, detail: detail.into(), output_digest: String::new() };
    for (detail, expected) in [
        ("AssertionError: expected 5 to be 6", Ran::Failed),
        ("SyntaxError: The requested module './a.js' does not provide an export named 'double'", Ran::NamesMissing),
        ("error[E0432]: unresolved import `crate::double`", Ran::NamesMissing),
        ("ModuleNotFoundError: No module named 'app.double'", Ran::NamesMissing),
        ("./double_test.go:8:5: undefined: Double", Ran::NamesMissing),
        ("timed out after 1200s and was killed", Ran::Failed),
    ] {
        assert_eq!(read_outcome(&outcome(CheckStatus::Failed, detail), true), expected, "{detail}");
        assert_eq!(read_outcome(&outcome(CheckStatus::Failed, detail), false), Ran::Failed, "a repository's own check names nothing of the sort");
    }
    assert_eq!(read_outcome(&outcome(CheckStatus::Passed, "undefined: x"), true), Ran::Passed);
    assert_eq!(read_outcome(&outcome(CheckStatus::Blocked, ""), true), Ran::Blocked);
}

#[test]
fn only_files_that_are_all_tests_are_lifted_out() {
    let paths = |paths: &[&str]| paths.iter().map(|path| (*path).to_owned()).collect::<Vec<_>>();
    let files = paths(&["src/a.ts", "src/a.test.ts", "fixtures/a.json", "src/b.rs", "crates/x/tests/it.rs", "pkg/a_test.go", "app/test_a.py", "testing/plan.md", "e2e/__tests__/x.js"]);
    assert_eq!(hidden_files(&files), ["src/a.test.ts", "fixtures/a.json", "crates/x/tests/it.rs", "pkg/a_test.go", "app/test_a.py", "e2e/__tests__/x.js"]);
    assert!(hidden_files(&paths(&["src/a.ts", "fixtures/a.json"])).is_empty(), "fixtures alone test nothing");
    assert!(hidden_files(&paths(&["src/reviews/tests/mod.rs"])).is_empty(), "a module under src is not a test of its own");
}

#[test]
fn tests_run_with_the_runner_their_package_uses() {
    let root = tempfile::tempdir().unwrap();
    let write = |path: &str, text: &str| {
        let path = root.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    write("package.json", r#"{"devDependencies":{"vitest":"1"}}"#);
    write("node_modules/.bin/vitest", "");
    write("src/a.test.ts", "import { it } from 'vitest'");
    write("src/b.test.ts", "it('x')");
    write("tool/package.json", "{}");
    write("tool/test/c.mjs", "import test from \"node:test\"");
    write("crates/x/Cargo.toml", "");
    write("crates/x/tests/it.rs", "");
    write("crates/x/tests/more/deep.rs", "");
    write("go.mod", "");
    write("pkg/a_test.go", "");
    write("app/test_a.py", "");
    let files: Vec<String> =
        ["src/a.test.ts", "src/b.test.ts", "tool/test/c.mjs", "crates/x/tests/it.rs", "crates/x/tests/more/deep.rs", "pkg/a_test.go", "app/test_a.py", "src/gone.test.ts"]
            .map(str::to_owned)
            .to_vec();
    let mut planned: Vec<String> = plan_tests(root.path(), &files)
        .into_iter()
        .map(|command| format!("{}> {} {}", command.directory, command.program, command.arguments.join(" ")))
        .collect();
    planned.sort();
    assert_eq!(
        planned,
        [
            "> go test ./pkg",
            "> node_modules/.bin/vitest run ./src/a.test.ts ./src/b.test.ts",
            "> python3 -m pytest -q app/test_a.py",
            "crates/x> cargo test --test=it",
            "tool> node --test ./test/c.mjs",
        ]
    );
}

#[test]
fn a_whitespace_check_is_not_a_check() {
    let root = tempfile::tempdir().unwrap();
    assert!(plan_checks(root.path(), &["README.md".into()]).is_empty());
    std::fs::write(root.path().join("package.json"), r#"{"scripts":{"test":"node --test"}}"#).unwrap();
    assert_eq!(plan_checks(root.path(), &["a.js".into()]).iter().map(|check| check.label.as_str()).collect::<Vec<_>>(), ["npm run test"]);
}

#[test]
fn a_judge_is_held_to_its_form() {
    for (reply, expected) in [
        (r#"{"verdict":"accept","reasons":["Fine."]}"#, Some(true)),
        ("Here it is:\n```json\n{\"verdict\":\"reject\",\"reasons\":[\"a.js still adds.\"],\"missing\":[\"doubling\"]}\n```", Some(false)),
        (r#"{"verdict":"accept","reasons":[]}"#, None),
        (r#"{"verdict":"accept","reasons":[" "]}"#, None),
        (r#"{"verdict":"accept","reasons":["Fine."],"missing":["tests"]}"#, None),
        (r#"{"verdict":"reject","reasons":[]}"#, None),
        (r#"{"verdict":"proved","reasons":["Fine."]}"#, None),
        (r#"{"verdict":"accept","reasons":["Fine."],"confidence":1}"#, None),
        (r#"{"verdict":"accept","reasons":["Fi"#, None),
        ("PASS", None),
    ] {
        assert_eq!(read_judge(reply).map(|(accepts, _)| accepts), expected, "{reply}");
    }
}

#[test]
fn a_judge_reads_code_not_lockfiles_or_secrets() {
    let patch = "diff --git a/bun.lock b/bun.lock\n--- a/bun.lock\n+lots\ndiff --git a/a.js b/a.js\n+const key = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'\ndiff --git a/x.png b/x.png\nGIT binary patch\nliteral 5\nzcmV\n";
    let read = readable_patch(patch.as_bytes()).unwrap();
    assert!(read.contains("+const key") && read.contains("[binary file]") && read.contains("[lockfile body left out]"));
    assert!(!read.contains("ghp_") && !read.contains("+lots") && !read.contains("zcmV"));
    assert_eq!(readable_patch("x".repeat(JUDGE_PATCH_CHARS + 1).as_bytes()), None);
}

// A real repository, real commands.

/// Grade a replay that writes `files` into the repository whose `double` is
/// wrong.
fn graded(files: &[(&str, &str)], tiers: &[BenchTier], advise: impl Fn(&str, usize, &str) -> String + Send + Sync + 'static) -> Grade {
    let root = tempfile::tempdir().unwrap();
    let (repo, start, fix) = broken_double();
    let task = task_in(&repo, &start, &fix, &["double(3) should be 6"]);
    let accepted = accepted_change(&task, usize::MAX).unwrap().unwrap();
    let change = {
        let copy = Copy::create(root.path(), &repo.path(), &start, None, &[]).unwrap();
        for (path, text) in files {
            std::fs::write(copy.repository.join(path), text).unwrap();
        }
        copy.change().unwrap()
    };
    let copy = Copy::create(root.path(), &repo.path(), &start, Some(&fix), &[]).unwrap();
    let harnesses = Scripted::new(|_, _, _| unreachable!("a grader runs no agent"), advise);
    let claude = BenchModel { harness: "claude".into(), model: "claude-opus-5-5".into() };
    let (cancel, pricing) = (CancelToken::new(), Pricing::bundled_only());
    let gate = Gate { cancel: &cancel, pricing: &pricing, spend: &|_| false };
    grade(&copy, &task, &accepted, &change, &Grading { harnesses: &harnesses, judge: Some(&claude), tiers, gate: &gate }).unwrap()
}

fn statuses(grade: &Grade) -> Vec<(BenchTier, BenchTierStatus)> {
    grade.tiers.iter().map(|tier| (tier.tier, tier.status)).collect()
}

const RIGHT: (&str, &str) = ("double.js", "export const double = (n) => n + n;\n");
const WRONG: (&str, &str) = ("double.js", "export const double = (n) => n + 2;\n");

#[test]
fn a_right_replay_passes_every_tier() {
    if !can_isolate() {
        return;
    }
    let grade = graded(&[RIGHT], BenchTier::ALL, agreeable);
    assert_eq!((grade.verdict, grade.tier), (Some(BenchVerdict::Resolved), Some(BenchTier::ReferenceReview)), "{grade:#?}");
    assert_eq!(statuses(&grade), BenchTier::ALL.iter().map(|tier| (*tier, BenchTierStatus::Passed)).collect::<Vec<_>>());
    assert!(grade.repository_head.is_some() && grade.dirty_digest.is_some() && grade.judge.spend.microusd > 0);
    assert!(grade.evidence.iter().all(|evidence| evidence.passed == Some(true)));
}

/// The repository's own checks pass on the wrong fix. The accepted test is
/// what catches it, and no judge can talk it away.
#[test]
fn a_wrong_replay_fails_on_the_accepted_test_and_no_judge_is_paid() {
    if !can_isolate() {
        return;
    }
    let grade = graded(&[WRONG], BenchTier::ALL, |_, _, _| unreachable!("it is settled"));
    assert_eq!((grade.verdict, grade.tier), (Some(BenchVerdict::Unresolved), Some(BenchTier::HiddenTests)), "{grade:#?}");
    assert_eq!(statuses(&grade), [(BenchTier::Checks, BenchTierStatus::Passed), (BenchTier::HiddenTests, BenchTierStatus::Failed)]);
}

/// A replay that edits the accepted test to agree with itself still meets the
/// accepted one.
#[test]
fn a_replay_cannot_bring_its_own_verdict() {
    if !can_isolate() {
        return;
    }
    let own = ("double.test.js", "import test from 'node:test';\ntest('doubles', () => {});\n");
    assert_eq!(graded(&[WRONG, own], &[BenchTier::HiddenTests], agreeable).verdict, Some(BenchVerdict::Unresolved));
}

#[test]
fn another_name_is_left_to_the_judge() {
    if !can_isolate() {
        return;
    }
    let renamed = ("double.js", "export const twice = (n) => n * 2;\n");
    let grade = graded(&[renamed], &[BenchTier::HiddenTests, BenchTier::ReferenceReview], agreeable);
    assert_eq!(statuses(&grade), [(BenchTier::HiddenTests, BenchTierStatus::Unavailable), (BenchTier::ReferenceReview, BenchTierStatus::Passed)]);
    assert_eq!(grade.tier, Some(BenchTier::ReferenceReview));
}

#[test]
fn a_judge_gets_one_more_try_and_then_counts_for_nothing() {
    if !can_isolate() {
        return;
    }
    let only = [BenchTier::ReferenceReview];
    let second = graded(&[RIGHT], &only, |_, turn, _| if turn == 0 { "PASS".into() } else { json!({"verdict": "reject", "reasons": ["No."]}).to_string() });
    assert_eq!(second.verdict, Some(BenchVerdict::Unresolved));
    static ASKED: AtomicUsize = AtomicUsize::new(0);
    let never = graded(&[RIGHT], &only, |_, _, _| {
        ASKED.fetch_add(1, Ordering::SeqCst);
        "PASS".into()
    });
    assert_eq!((never.verdict, ASKED.load(Ordering::SeqCst)), (Some(BenchVerdict::InfraError), 2));
    assert!(never.judge.spend.microusd > 0, "it is still paid for");
}

#[test]
fn a_replay_that_changed_nothing_is_unresolved() {
    if !can_isolate() {
        return;
    }
    let grade = graded(&[], BenchTier::ALL, |_, _, _| unreachable!("nothing to judge"));
    assert_eq!((grade.verdict, grade.tier, grade.tiers.len()), (Some(BenchVerdict::Unresolved), None, 0));
}
