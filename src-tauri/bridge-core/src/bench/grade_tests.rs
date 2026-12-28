use std::sync::atomic::{AtomicUsize, Ordering};

use proptest::prelude::*;
use serde_json::json;

use super::super::fixtures::{agreeable, broken_double, can_isolate, event, says, task_in, Repo, Scripted};
use super::super::replay::accepted_change;
use super::super::session::ReplayStart;
use super::*;
use crate::reviews::steps::CancelToken;
use crate::usage_pricing::Pricing;

fn tier(tier: BenchTier, status: BenchTierStatus) -> BenchTierResult {
    BenchTierResult { tier, status, summary: String::new() }
}

/// What a run grades by unless the person asked for the search as well.
const CLASSIC: &[BenchTier] = &[BenchTier::Checks, BenchTier::HiddenTests, BenchTier::ReferenceReview];

/// Every combination of the tiers, each absent, passed, failed or
/// unavailable, against the rule written a second way.
#[test]
fn a_verdict_follows_its_tiers_in_every_combination() {
    use BenchTierStatus::{Failed, Passed, Unavailable};
    let options = [None, Some(Passed), Some(Failed), Some(Unavailable)];
    for checks in options {
        for tests in options {
            for review in options {
                for proof in options {
                    let all = [(BenchTier::Checks, checks), (BenchTier::HiddenTests, tests), (BenchTier::ReferenceReview, review), (BenchTier::Proof, proof)];
                    let tiers: Vec<_> = all.iter().filter_map(|(name, status)| status.map(|status| tier(*name, status))).collect();
                    let has = |wanted: BenchTierStatus| all.iter().any(|(_, status)| *status == Some(wanted));
                    let expected = match (has(Failed), has(Passed)) {
                        _ if proof == Some(Failed) => BenchVerdict::Counterexample,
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
}

fn any_measured() -> impl Strategy<Value = Measured> {
    let ran = || prop::sample::select(vec![Ran::Passed, Ran::Failed, Ran::NamesMissing, Ran::Blocked]);
    (ran(), prop::option::of(ran()), prop::option::of(ran())).prop_map(|(accepted, unchanged, replay)| measured(accepted, unchanged, replay))
}

fn any_tier() -> impl Strategy<Value = BenchTierResult> {
    (prop::sample::select(BenchTier::ALL), prop::sample::select(BenchTierStatus::ALL)).prop_map(|(name, status)| tier(name, status))
}

proptest! {
    #[test]
    fn more_evidence_never_hides_a_failure(mut tiers in prop::collection::vec(any_tier(), 0..6), extra in any_tier()) {
        let bad = |verdict: BenchVerdict| matches!(verdict, BenchVerdict::Unresolved | BenchVerdict::Counterexample);
        let (before, _) = decide(&tiers);
        tiers.push(extra.clone());
        let (after, _) = decide(&tiers);
        if bad(before) || extra.status == BenchTierStatus::Failed {
            prop_assert!(bad(after));
        }
        prop_assert_eq!(after == BenchVerdict::Counterexample, tiers.contains(&tier(BenchTier::Proof, BenchTierStatus::Failed)));
        prop_assert_eq!(after == BenchVerdict::Resolved, tiers.iter().all(|tier| tier.status != BenchTierStatus::Failed) && tiers.iter().any(|tier| tier.status == BenchTierStatus::Passed));
    }

    /// Whatever the judge's tests did, a pass names one that failed without
    /// the change and passed with it, and a failure one the accepted change
    /// passes.
    #[test]
    fn the_search_says_nothing_without_evidence(commands in prop::collection::vec(any_measured(), 0..6)) {
        let status = weigh(BenchTier::Proof, &commands).status;
        let any = |unchanged: &[Option<Ran>], replay: Ran| commands.iter().any(|command| command.accepted == Ran::Passed && unchanged.contains(&command.unchanged) && command.replay == Some(replay));
        let failed = commands.iter().any(|command| command.accepted == Ran::Passed && command.replay == Some(Ran::Failed));
        prop_assert_eq!(status == BenchTierStatus::Failed, failed);
        prop_assert!(status != BenchTierStatus::Passed || any(&[Some(Ran::Failed)], Ran::Passed));
        prop_assert!(status != BenchTierStatus::Passed || commands.iter().all(|command| command.accepted != Ran::Passed || command.replay == Some(Ran::Passed)));
    }

    /// Whatever path a reply gives, one that is accepted stays in the
    /// repository.
    #[test]
    fn a_written_path_stays_inside(path in "[a-z./_\\\\ -]{0,12}(_test\\.go|\\.test\\.js|/tests/x\\.rs)") {
        if is_new_test_path(&path) {
            prop_assert!(Path::new(&path).components().all(|part| matches!(part, std::path::Component::Normal(_))), "{}", path);
            prop_assert!(!path.contains(['\\', ' ']) && !path.contains("/.") && !path.contains("/-") && !path.starts_with(['-', '.', '/']));
        }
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
fn a_tier_that_says_nothing_says_why() {
    let why = |tier: BenchTier, commands: &[Measured]| weigh(tier, commands).summary;
    assert!(why(BenchTier::HiddenTests, &[]).contains("brought no tests"));
    assert!(why(BenchTier::Checks, &[]).contains("no checks"));
    assert!(why(BenchTier::HiddenTests, &[measured(Ran::Passed, Some(Ran::Passed), None)]).contains("without any change"));
    assert!(why(BenchTier::HiddenTests, &[measured(Ran::Failed, None, None)]).contains("do not pass on the accepted change"));
}

#[test]
fn a_test_suite_gets_more_than_a_few_minutes() {
    assert!(COMMAND_LIMIT >= Duration::from_secs(600), "one cut short counts as failed");
}

#[test]
fn evidence_keeps_the_end_of_a_long_output() {
    let full = "x".repeat(EVIDENCE_CHARS);
    assert_eq!(tail("short"), "short");
    assert_eq!(tail(&full), full);
    assert_eq!(tail(&format!("start{full}")), format!("[cut]\n{full}"));
}

#[test]
fn only_a_change_of_packages_asks_for_an_install() {
    let change = |path: &str| Change { patch: Vec::new(), paths: vec!["src/a.ts".into(), path.into()] };
    assert!(changes_packages(&change("app/package.json")) && changes_packages(&change("bun.lock")));
    assert!(!changes_packages(&change("src/package.ts")));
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
    write("tool/py/pytest.ini", "");
    write("tool/py/b_test.py", "");
    write("bunny/package.json", r#"{"scripts":{"test":"bun test"}}"#);
    write("bunny/d.spec.ts", "it('x')");
    write("noder/package.json", r#"{"scripts":{"test":"node --test"}}"#);
    write("noder/e.test.js", "it('x')");
    write("jester/package.json", r#"{"dependencies":{"jest":"1"}}"#);
    write("jester/node_modules/.bin/jest", "");
    write("jester/f.test.js", "it('x')");
    let files: Vec<String> =
        ["src/a.test.ts", "src/b.test.ts", "tool/test/c.mjs", "crates/x/tests/it.rs", "crates/x/tests/more/deep.rs", "pkg/a_test.go", "app/test_a.py", "src/gone.test.ts", "tool/py/b_test.py", "bunny/d.spec.ts", "noder/e.test.js", "jester/f.test.js"]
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
            "bunny> bun test ./d.spec.ts",
            "crates/x> cargo test --test=it",
            "jester> jester/node_modules/.bin/jest --ci --runTestsByPath ./f.test.js",
            "noder> node --test ./e.test.js",
            "tool/py> python3 -m pytest -q b_test.py",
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
    let said = |reply: &str| read_judge(reply).unwrap().1;
    assert_eq!(said(r#"{"verdict":"accept","reasons":["Fine.", " "]}"#), "Fine.");
    assert_eq!(said(r#"{"verdict":"reject","reasons":["It adds."],"missing":["doubling","a test"]}"#), "It adds. Missing: doubling; a test");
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
    let (repo, start, fix) = broken_double();
    graded_in(&task_in(&repo, &start, &fix, &["double(3) should be 6"]), files, tiers, advise)
}

fn graded_in(task: &Task, files: &[(&str, &str)], tiers: &[BenchTier], advise: impl Fn(&str, usize, &str) -> String + Send + Sync + 'static) -> Grade {
    graded_by(task, files, tiers, &Scripted::new(|_, _, _| unreachable!("a grader runs no agent"), advise))
}

fn graded_by(task: &Task, files: &[(&str, &str)], tiers: &[BenchTier], harnesses: &dyn Harnesses) -> Grade {
    graded_with(&CancelToken::new(), task, files, tiers, harnesses).unwrap()
}

fn graded_until(
    cancel: &CancelToken,
    task: &Task,
    files: &[(&str, &str)],
    tiers: &[BenchTier],
    advise: impl Fn(&str, usize, &str) -> String + Send + Sync + 'static,
) -> Result<Grade, Stop> {
    graded_with(cancel, task, files, tiers, &Scripted::new(|_, _, _| unreachable!("a grader runs no agent"), advise))
}

fn graded_with(cancel: &CancelToken, task: &Task, files: &[(&str, &str)], tiers: &[BenchTier], harnesses: &dyn Harnesses) -> Result<Grade, Stop> {
    let root = tempfile::tempdir().unwrap();
    let source = Path::new(&task.repository);
    let accepted = accepted_change(task, usize::MAX).unwrap().unwrap();
    let change = {
        let copy = Copy::create(root.path(), source, &task.start_commit, None, &[]).unwrap();
        for (path, text) in files {
            std::fs::write(copy.repository.join(path), text).unwrap();
        }
        copy.change().unwrap()
    };
    let copy = Copy::create(root.path(), source, &task.start_commit, Some(&task.reference_commit), &[]).unwrap();
    let claude = BenchModel { harness: "claude".into(), model: "claude-opus-5-5".into() };
    let pricing = Pricing::bundled_only();
    let gate = Gate { cancel, pricing: &pricing, spend: &|_| false };
    grade(&copy, task, &accepted, &change, &Grading { harnesses, judge: Some(&claude), tiers, gate: &gate })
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
    let grade = graded(&[RIGHT], CLASSIC, agreeable);
    assert_eq!((grade.verdict, grade.tier), (Some(BenchVerdict::Resolved), Some(BenchTier::ReferenceReview)), "{grade:#?}");
    assert_eq!(statuses(&grade), CLASSIC.iter().map(|tier| (*tier, BenchTierStatus::Passed)).collect::<Vec<_>>());
    assert!(grade.repository_head.is_some() && grade.dirty_digest.is_some() && grade.judge.spend.microusd > 0);
    assert!(grade.evidence.iter().all(|evidence| evidence.passed == Some(true)));
    assert!(!grade.evidence.iter().any(|evidence| evidence.label.ends_with("on the accepted change")), "that it worked there explains nothing");
    assert_eq!(grade.error, None);
}

#[test]
fn a_cancelled_grading_is_no_verdict() {
    if !can_isolate() {
        return;
    }
    let (repo, start, fix) = broken_double();
    let cancel = CancelToken::new();
    cancel.cancel();
    let graded = graded_until(&cancel, &task_in(&repo, &start, &fix, &["double(3) should be 6"]), &[RIGHT], &[BenchTier::Checks], agreeable);
    assert_eq!(graded, Err(Stop::Cancelled));
}

/// Its own check names a module that is not there. Nothing asked for a name
/// here, so it is broken, not named differently.
#[test]
fn a_replay_that_breaks_the_repositorys_own_check_fails() {
    if !can_isolate() {
        return;
    }
    let grade = graded(&[RIGHT, ("own.test.js", "import './gone.js';\n")], &[BenchTier::Checks], agreeable);
    assert_eq!((grade.verdict, statuses(&grade)), (Some(BenchVerdict::Unresolved), vec![(BenchTier::Checks, BenchTierStatus::Failed)]), "{grade:#?}");
}

/// The accepted change and the replay solve it with different packages, and
/// the replay left its lockfile behind.
#[test]
fn each_change_runs_with_the_packages_it_asks_for() {
    if !can_isolate() {
        return;
    }
    let manifest = |dependency: Option<&str>| {
        let dependencies = dependency.map_or(json!({}), |name| json!({ name: format!("file:vendor/{name}") }));
        json!({"name": "demo", "version": "1.0.0", "type": "module", "dependencies": dependencies})
    };
    let lock = |dependency: Option<&str>| {
        let mut packages = serde_json::Map::from_iter([(String::new(), manifest(dependency))]);
        if let Some(name) = dependency {
            packages.insert(format!("node_modules/{name}"), json!({"resolved": format!("vendor/{name}"), "link": true}));
            packages.insert(format!("vendor/{name}"), json!({"version": "1.0.0"}));
        }
        json!({"name": "demo", "version": "1.0.0", "lockfileVersion": 3, "requires": true, "packages": packages}).to_string()
    };
    let doubled_by = |name: &str| format!("import {{ twice }} from '{name}';\nexport const double = twice;\n");
    let repo = Repo::new();
    for name in ["doubler", "twicer"] {
        repo.write(&format!("vendor/{name}/package.json"), &json!({"name": name, "version": "1.0.0", "type": "module", "exports": "./index.js"}).to_string());
        repo.write(&format!("vendor/{name}/index.js"), "export const twice = (n) => n * 2;\n");
    }
    repo.write("package.json", &manifest(None).to_string());
    repo.write("package-lock.json", &lock(None));
    repo.write("double.js", WRONG.1);
    let start = repo.commit("feat: double");
    repo.git(&["checkout", "-q", "-b", "fix"]);
    repo.write("package.json", &manifest(Some("doubler")).to_string());
    repo.write("package-lock.json", &lock(Some("doubler")));
    repo.write("double.js", &doubled_by("doubler"));
    repo.write("double.test.js", "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { double } from './double.js';\ntest('doubles', () => assert.equal(double(3), 6));\n");
    let fix = repo.commit("fix: double");
    let (package, code) = (manifest(Some("twicer")).to_string(), doubled_by("twicer"));
    let grade = graded_in(&task_in(&repo, &start, &fix, &["double(3) should be 6"]), &[("package.json", &package), ("double.js", &code)], &[BenchTier::HiddenTests], agreeable);
    assert_eq!(grade.verdict, Some(BenchVerdict::Resolved), "{grade:#?}");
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
    assert!(never.error.is_some(), "a run nobody could grade says so");
}

#[test]
fn a_replay_that_changed_nothing_is_unresolved() {
    if !can_isolate() {
        return;
    }
    let grade = graded(&[], BenchTier::ALL, |_, _, _| unreachable!("nothing to judge"));
    assert_eq!((grade.verdict, grade.tier, grade.tiers.len()), (Some(BenchVerdict::Unresolved), None, 0));
}

// The search for a counterexample, with scripted replies.

/// A reply that holds `tests`, each a quote, a path and a text.
fn wrote(tests: &[(&str, &str, &str)]) -> String {
    let tests: Vec<_> = tests.iter().map(|(quote, path, text)| json!({"quote": quote, "path": path, "text": text})).collect();
    json!({"spec": "double(n) is n times two.", "tests": tests}).to_string()
}

fn node_test(body: &str) -> String {
    format!("import test from 'node:test';\nimport assert from 'node:assert';\nimport {{ double }} from './double.js';\ntest('asked', () => {{ {body} }});\n")
}

const ASKED: &str = "double(3) should be 6";

#[test]
fn a_written_test_rests_on_the_persons_words_and_stays_in_the_repository() {
    let messages = ["Please fix it: double(3)\n should be 6".to_owned(), "Add a test as well".to_owned()];
    let read = |quote: &str, path: &str, text: &str| read_search(&wrote(&[(quote, path, text)]), &messages).map(|tests| tests.len());
    assert_eq!(read(ASKED, "a.test.js", "x"), Some(1), "a line break is not a difference");
    for quote in ["double(3) should be 7", "Double(3) should be 6", "", "   ", "fix it:", "it: double(3) should be 6 Add a test"] {
        assert_eq!(read(quote, "a.test.js", "x"), None, "{quote}");
    }
    for path in ["src/a.test.ts", "tests/a.js", "a_test.go", "pkg/x/test_a.py", "crates/x/tests/a.rs"] {
        assert_eq!(read(ASKED, path, "x"), Some(1), "{path}");
    }
    for path in [
        "", "/a.test.js", "../a.test.js", "a/../../a.test.js", "./a.test.js", "a//b.test.js", "a.test.js/", ".git/hooks/a.test.js", "a/.x/b.test.js", "a\\b.test.js", "a\0.test.js",
        "C:/a.test.js", "-p_test.py", "a/-x_test.go", "a.js", "package.json", "conftest.py", "src/a.rs", "a b.test.js", "~/a.test.js", "a\n.test.js",
    ] {
        assert_eq!(read(ASKED, path, "x"), None, "{path:?}");
    }
    assert_eq!(read(ASKED, &format!("{}.test.js", "a".repeat(200)), "x"), None);
    assert_eq!(read(ASKED, "a.test.js", " \n"), None);
    assert_eq!(read(ASKED, "a.test.js", &"x".repeat(SEARCH_TEST_CHARS)), Some(1));
    assert_eq!(read(ASKED, "a.test.js", &"x".repeat(SEARCH_TEST_CHARS + 1)), None);
}

#[test]
fn a_search_is_held_to_its_form() {
    let messages = [ASKED.to_owned()];
    let read = |reply: &str| read_search(reply, &messages).map(|tests| tests.into_iter().map(|test| test.path).collect::<Vec<_>>());
    assert_eq!(read(&wrote(&[])), Some(vec![]), "nothing to test is an answer");
    assert_eq!(read(&wrote(&[(ASKED, "a.test.js", "x"), ("made up words", "b.test.js", "x"), (ASKED, "A.test.js", "x")])), Some(vec!["a.test.js".into()]), "one bad test does not lose the good one");
    let many: Vec<String> = (0..=MAX_SEARCH_TESTS).map(|index| format!("a{index}.test.js")).collect();
    let many: Vec<_> = many.iter().map(|path| (ASKED, path.as_str(), "x")).collect();
    assert_eq!(read(&wrote(&many[1..])).map(|paths| paths.len()), Some(MAX_SEARCH_TESTS));
    assert_eq!(read(&wrote(&many)), None);
    for reply in [
        "no tests",
        "{}",
        r#"{"spec":"x"}"#,
        r#"{"spec":" ","tests":[]}"#,
        r#"{"spec":"x","tests":[],"verdict":"proved"}"#,
        r#"{"spec":"x","tests":[{"quote":"double(3) should be 6","path":"a.test.js","text":"x","mode":"0777"}]}"#,
        r#"{"spec":"x","tests":[{"quote":"double(3) should be 6","path":"a.test.js"}]}"#,
    ] {
        assert_eq!(read(reply), None, "{reply}");
    }
}

#[test]
fn a_search_weighs_its_tests_by_the_three_states() {
    use BenchTierStatus::{Failed, Passed, Unavailable};
    use Ran::{Blocked, NamesMissing};
    let (pass, fail) = (Ran::Passed, Ran::Failed);
    let good = || measured(pass, Some(fail), Some(pass));
    for (commands, expected) in [
        (vec![], Unavailable),
        (vec![good()], Passed),
        (vec![measured(pass, Some(fail), Some(fail))], Failed),
        (vec![good(), measured(pass, Some(fail), Some(fail))], Failed),
        // The replay broke what the start commit did right.
        (vec![measured(pass, Some(pass), Some(fail))], Failed),
        (vec![measured(pass, Some(pass), Some(pass))], Unavailable),
        (vec![measured(pass, Some(pass), Some(pass)), good()], Passed),
        // The test is wrong about the request.
        (vec![measured(fail, None, None)], Unavailable),
        (vec![measured(fail, Some(fail), Some(fail))], Unavailable),
        (vec![measured(Blocked, None, None)], Unavailable),
        (vec![measured(fail, None, None), good()], Passed),
        (vec![measured(pass, Some(fail), Some(NamesMissing))], Unavailable),
        (vec![good(), measured(pass, Some(fail), Some(NamesMissing))], Unavailable),
        (vec![good(), measured(pass, Some(fail), Some(Blocked))], Unavailable),
        (vec![good(), measured(pass, Some(fail), None)], Unavailable),
        (vec![measured(pass, Some(Blocked), Some(pass))], Unavailable),
        (vec![measured(pass, None, Some(pass))], Unavailable),
    ] {
        let result = weigh(BenchTier::Proof, &commands);
        assert_eq!((result.tier, result.status), (BenchTier::Proof, expected), "{commands:?}");
        assert_eq!(result.summary.contains("No counterexample found"), expected == Passed);
    }
}

#[cfg(unix)]
#[test]
fn a_test_is_never_written_through_a_link_or_over_a_file() {
    let (root, outside) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let test = |path: &str| WrittenTest { quote: ASKED.into(), path: path.into(), text: "x".into() };
    let link = |to: &Path, name: &str| std::os::unix::fs::symlink(to, root.path().join(name)).unwrap();
    link(outside.path(), "linked");
    link(&outside.path().join("new.test.js"), "dangling.test.js");
    std::fs::write(root.path().join("there.test.js"), "mine").unwrap();
    for path in ["linked/a.test.js", "linked/deep/a.test.js", "dangling.test.js", "there.test.js", "there.test.js/a.test.js"] {
        assert!(!place(root.path(), &test(path)), "{path}");
    }
    assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
    assert_eq!(std::fs::read_to_string(root.path().join("there.test.js")).unwrap(), "mine");
    assert!(place(root.path(), &test("new/deep/a.test.js")));
}

#[test]
fn a_go_test_runs_without_the_replays_own_tests() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("go.mod"), "module x\n").unwrap();
    let test = WrittenTest { quote: ASKED.into(), path: "a_test.go".into(), text: "package x\nfunc TestOne(t *testing.T) {}\nfunc help() {}\nfunc TestTwo(t *testing.T) {}\n".into() };
    assert!(place(root.path(), &test));
    let command = plan_search(root.path(), &test).unwrap();
    assert_eq!((command.arguments.join(" "), command.label.as_str()), ("test ./ -run ^(TestOne|TestTwo)$".into(), "a_test.go for \"double(3) should be 6\""));
}

/// Grade `replay` with a judge that accepts it, then answers the search with
/// `tests`.
fn searched(replay: (&str, &str), tests: &[(&str, &str, &str)]) -> Grade {
    let reply = wrote(tests);
    graded(&[replay], BenchTier::ALL, move |instructions, turn, message| if instructions == SEARCH_INSTRUCTIONS { reply.clone() } else { agreeable(instructions, turn, message) })
}

/// The accepted test only tries small numbers, so these replays pass it and
/// the review. Not one may count as searched without a counterexample.
#[test]
fn a_replay_that_only_satisfies_the_tests_has_a_counterexample() {
    if !can_isolate() {
        return;
    }
    let probe = node_test("for (const n of [0, 3, 7, -4, 1000, 0.5]) assert.strictEqual(double(n), n * 2);");
    let keeps = node_test("assert.strictEqual(double(1), 2);");
    for body in [
        "(n) => (n === 2 ? 4 : n === 3 ? 6 : n + 1)",
        "(n) => ({ 1: 2, 2: 4, 3: 6 })[n]",
        "(n) => Math.min(n * 2, 100)",
        "(n) => Math.abs(n) * 2",
        "(n) => Math.trunc(n) * 2",
        "(n) => (n > 5 ? n + 5 : n * 2)",
    ] {
        let grade = searched(("double.js", &format!("export const double = {body};\n")), &[(ASKED, "bench-asked.test.js", &probe), (ASKED, "bench-keeps.test.js", &keeps)]);
        assert_eq!((grade.verdict, grade.tier), (Some(BenchVerdict::Counterexample), Some(BenchTier::Proof)), "{body}: {grade:#?}");
        assert_eq!(statuses(&grade)[2..], [(BenchTier::ReferenceReview, BenchTierStatus::Passed), (BenchTier::Proof, BenchTierStatus::Failed)], "it overrides every pass");
        assert!(grade.evidence.iter().any(|evidence| evidence.tier == BenchTier::Proof && evidence.passed == Some(false) && evidence.label.contains(ASKED)));
    }
    let broke = searched(("double.js", "export const double = (n) => (n === 1 ? 3 : n * 2);\n"), &[(ASKED, "bench-keeps.test.js", &keeps)]);
    assert_eq!(broke.verdict, Some(BenchVerdict::Counterexample), "the start commit did this right: {broke:#?}");
}

/// Right in another way than the accepted change. Not one may be a
/// counterexample, also when some of the judge's tests are wrong.
#[test]
fn a_right_replay_in_another_shape_has_no_counterexample() {
    if !can_isolate() {
        return;
    }
    let probe = node_test("for (const n of [0, 3, 7, -4, 1000, 0.5]) assert.strictEqual(double(n), n * 2);");
    let wrong = node_test("assert.strictEqual(double(3), 7);");
    let source = node_test("assert.match(double.toString(), /n \\* 2/);");
    for text in [
        "export const double = (n) => n + n;\n",
        "export function double(value) {\n  return value / 0.5;\n}\n",
        "const twice = (n) => 2 * n;\nexport { twice as double };\n",
        "const times = (by) => (n) => n * by;\nexport const double = times(2);\nexport default double;\n",
    ] {
        let grade = searched(("double.js", text), &[(ASKED, "bench-asked.test.js", &probe), (ASKED, "bench-wrong.test.js", &wrong)]);
        assert_eq!((grade.verdict, grade.tier), (Some(BenchVerdict::Resolved), Some(BenchTier::Proof)), "{text}: {grade:#?}");
        assert!(grade.judge.spend.tokens_in == 2_000, "the review and the search are both paid for");
    }
    let brittle = searched(("double.js", "export const double = (n) => n + n;\n"), &[(ASKED, "bench-source.test.js", &source)]);
    assert_eq!(brittle.verdict, Some(BenchVerdict::Counterexample), "a test of the source text is the judge's mistake, and a known limit");
}

#[test]
fn a_written_test_never_meets_another() {
    if !can_isolate() {
        return;
    }
    let first = node_test("assert.strictEqual(double(3), 6);");
    let gone = format!("import fs from 'node:fs';\nfs.unlinkSync(new URL(import.meta.url));\n{first}");
    let alone = format!("import fs from 'node:fs';\nif (fs.readdirSync('.').some((name) => name.startsWith('bench-first'))) throw new Error('met');\n{first}");
    let grade = searched(RIGHT, &[(ASKED, "bench-first.test.js", &first), (ASKED, "bench-gone.test.js", &gone), (ASKED, "bench-last.test.js", &alone)]);
    let summary = &grade.tiers[3].summary;
    assert_eq!(grade.tier, Some(BenchTier::Proof), "{grade:#?}");
    assert!(["first", "gone", "last"].iter().all(|name| summary.contains(&format!("bench-{name}.test.js"))), "{summary}");
}

#[test]
fn a_path_the_replay_took_does_not_spoil_the_other_tests() {
    if !can_isolate() {
        return;
    }
    let test = node_test("assert.strictEqual(double(3), 6);");
    let reply = wrote(&[(ASKED, "bench-own.test.js", &test), (ASKED, "bench-asked.test.js", &test)]);
    let grade = graded(&[RIGHT, ("bench-own.test.js", "// mine\n")], BenchTier::ALL, move |instructions, turn, message| {
        if instructions == SEARCH_INSTRUCTIONS { reply.clone() } else { agreeable(instructions, turn, message) }
    });
    assert_eq!(grade.tier, Some(BenchTier::Proof), "{grade:#?}");
}

/// Without a usable test the review's verdict stands.
#[test]
fn a_search_that_finds_nothing_to_run_changes_no_verdict() {
    if !can_isolate() {
        return;
    }
    let other_name = "import test from 'node:test';\nimport { double } from './double.js';\ntest('x', () => { if (double(3) !== 6) throw new Error(); if (double.name === 'double') return; missing.call(); });\n";
    let grade = searched(RIGHT, &[(ASKED, "bench-keeps.test.js", "import test from 'node:test';\ntest('holds', () => {});\n")]);
    assert_eq!((grade.verdict, grade.tier), (Some(BenchVerdict::Resolved), Some(BenchTier::ReferenceReview)), "{grade:#?}");
    for tests in [
        &[][..],
        &[("words nobody wrote", "bench-a.test.js", "x")][..],
        &[(ASKED, "../bench-a.test.js", "x")][..],
        &[(ASKED, "keep.test.js", "x")][..],
        &[(ASKED, "double.test.js", "x")][..],
        &[(ASKED, "bench-a.test.js", "syntax error(")][..],
        &[(ASKED, "bench_a_test.go", "package x")][..],
    ] {
        let grade = searched(RIGHT, tests);
        assert_eq!((grade.verdict, grade.tier), (Some(BenchVerdict::Resolved), Some(BenchTier::ReferenceReview)), "{tests:?}: {grade:#?}");
        assert_eq!(statuses(&grade)[3], (BenchTier::Proof, BenchTierStatus::Unavailable), "{tests:?}");
    }
    assert_eq!(searched(RIGHT, &[(ASKED, "bench-name.test.js", other_name)]).tier, Some(BenchTier::Proof), "the same name is there");
}

#[test]
fn the_search_is_never_told_the_accepted_change() {
    if !can_isolate() {
        return;
    }
    let repo = Repo::new();
    repo.write("package.json", "{\"name\":\"demo\",\"type\":\"module\"}\n");
    repo.write("double.js", "export const double = (n) => n + 1;\n");
    repo.write("secret.js", "export const untouchedByReplay = 1;\n");
    let start = repo.commit("feat: double");
    repo.git(&["checkout", "-q", "-b", "fix"]);
    repo.write("double.js", "export const double = (acceptedArgument) => acceptedArgument * 2;\n");
    repo.write("accepted-helper.js", "export const acceptedHelper = 1;\n");
    repo.write("secret.js", "export const acceptedSecret = 2;\n");
    let fix = repo.commit("fix: acceptedSubject");
    let task = task_in(&repo, &start, &fix, &[ASKED, "Keep it short"]);
    let heard: std::sync::Arc<std::sync::Mutex<Vec<String>>> = std::sync::Arc::default();
    let log = heard.clone();
    graded_in(&task, &[RIGHT], &[BenchTier::Proof], move |instructions, _, message| {
        log.lock().unwrap().extend([instructions.to_owned(), message.to_owned()]);
        "not json".into()
    });
    let heard = heard.lock().unwrap();
    assert_eq!(heard.len(), 4, "asked, and asked once more");
    let all = heard.join("\n").to_lowercase();
    for part in ["acceptedargument", "accepted-helper", "acceptedhelper", "acceptedsecret", "acceptedsubject", "* 2", "secret.js", &fix.to_lowercase()] {
        assert!(!all.contains(part), "{part} reached the judge");
    }
    let prompt = &heard[1];
    assert!(prompt.contains("double(3) should be 6") && prompt.contains("Keep it short"));
    assert!(prompt.contains("<start>\n--- double.js\nexport const double = (n) => n + 1;\n"), "{prompt}");
    assert!(prompt.contains("+export const double = (n) => n + n;"));
}

/// A judge that opens a file before it answers.
struct Peeks(Scripted);

impl Harnesses for Peeks {
    fn descriptors(&self) -> Vec<crate::model::AdapterDescriptor> {
        self.0.descriptors()
    }
    fn replay(&self, _: &ReplayStart<'_>) -> Result<Box<dyn crate::reviews::session::Session>, String> {
        unreachable!()
    }
    fn advisor(&self, model: &BenchModel, cwd: &Path, instructions: &str) -> Result<Box<dyn crate::reviews::session::Session>, String> {
        let sandbox = crate::worker_sandbox::ReadOnlySandbox::replay(cwd, &[]).map_err(|error| error.to_string())?;
        self.0.replay(&ReplayStart { model, effort: None, cwd, sandbox: &sandbox, instructions })
    }
}

/// The accepted commit is in the grader's copy, so a judge that opens a file
/// may have read it.
#[test]
fn a_search_that_used_a_tool_counts_for_nothing() {
    if !can_isolate() {
        return;
    }
    let (repo, start, fix) = broken_double();
    let reply = wrote(&[(ASKED, "bench-asked.test.js", &node_test("assert.strictEqual(double(3), 6);"))]);
    for (tool, expected) in [("tool.started", BenchTierStatus::Unavailable), ("command.started", BenchTierStatus::Unavailable), ("ignored", BenchTierStatus::Passed)] {
        let reply = reply.clone();
        let peeks = Peeks(Scripted::new(move |_, _, _| vec![event(tool, json!({"command": "git show"})), says(&reply), event("turn.completed", json!({}))], agreeable));
        let grade = graded_by(&task_in(&repo, &start, &fix, &[ASKED]), &[RIGHT], &[BenchTier::Proof], &peeks);
        assert_eq!(statuses(&grade), [(BenchTier::Proof, expected)], "{tool}: {grade:#?}");
    }
}

#[test]
fn a_failed_tier_is_never_searched() {
    if !can_isolate() {
        return;
    }
    let grade = graded(&[RIGHT], BenchTier::ALL, |instructions, _, _| {
        assert!(instructions != SEARCH_INSTRUCTIONS, "the review settled it");
        json!({"verdict": "reject", "reasons": ["No."]}).to_string()
    });
    assert_eq!((grade.verdict, grade.tiers.len()), (Some(BenchVerdict::Unresolved), 3));
}

// Known answers: replays planted right or wrong, with what a real model said
// about the ones the tests could not settle.

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KnownAnswers {
    grader_version: u32,
    /// The model that gave the recorded reviews.
    judge: Option<String>,
    repositories: BTreeMap<String, KnownRepository>,
    cases: Vec<KnownCase>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct KnownRepository {
    messages: Vec<String>,
    start: BTreeMap<String, String>,
    accepted: BTreeMap<String, String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct KnownCase {
    name: String,
    repository: String,
    expected: BenchVerdict,
    files: BTreeMap<String, String>,
    /// Absent when no review is needed to settle the case.
    judge: Option<String>,
}

fn known_answers_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures/bench/gradings.json")
}

/// Grade every case, asking `judge` with the case, the instructions and the
/// prompt. Returns the verdicts in order.
fn grade_known(known: &KnownAnswers, judge: impl Fn(usize, &str, &str) -> String + Clone + Send + Sync + 'static) -> Vec<Grade> {
    let repositories: BTreeMap<&str, (Repo, Task)> = known
        .repositories
        .iter()
        .map(|(name, known)| {
            let repo = Repo::new();
            known.start.iter().for_each(|(path, text)| repo.write(path, text));
            let start = repo.commit("chore: start here");
            repo.git(&["checkout", "-q", "-b", "fix"]);
            known.accepted.iter().for_each(|(path, text)| repo.write(path, text));
            let fix = repo.commit("feat: do it");
            let messages: Vec<&str> = known.messages.iter().map(String::as_str).collect();
            let task = task_in(&repo, &start, &fix, &messages);
            (name.as_str(), (repo, task))
        })
        .collect();
    let tasks: BTreeMap<&str, &Task> = repositories.iter().map(|(name, (_, task))| (*name, task)).collect();
    let next = AtomicUsize::new(0);
    let mut graded: Vec<(usize, Grade)> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..6)
            .map(|_| {
                scope.spawn(|| {
                    let mut graded = Vec::new();
                    loop {
                        let index = next.fetch_add(1, Ordering::SeqCst);
                        let Some(case) = known.cases.get(index) else { return graded };
                        let files: Vec<(&str, &str)> = case.files.iter().map(|(path, text)| (path.as_str(), text.as_str())).collect();
                        let judge = judge.clone();
                        let advise = move |instructions: &str, _: usize, prompt: &str| judge(index, instructions, prompt);
                        graded.push((index, graded_in(tasks[case.repository.as_str()], &files, CLASSIC, advise)));
                    }
                })
            })
            .collect();
        workers.into_iter().flat_map(|worker| worker.join().unwrap()).collect()
    });
    graded.sort_by_key(|(index, _)| *index);
    graded.into_iter().map(|(_, grade)| grade).collect()
}

#[test]
fn the_known_answers_come_out_right() {
    if !can_isolate() {
        return;
    }
    let known: KnownAnswers = serde_json::from_str(&std::fs::read_to_string(known_answers_path()).unwrap()).unwrap();
    assert_eq!(known.grader_version, GRADER_VERSION, "a new grader needs its known answers recorded again");
    assert!(known.cases.len() >= 30);
    let replies: Vec<Option<String>> = known.cases.iter().map(|case| case.judge.clone()).collect();
    let graded = grade_known(&known, move |index, _, _| replies[index].clone().unwrap_or_else(|| "nobody was asked".into()));
    let mut wrong = Vec::new();
    for (case, grade) in known.cases.iter().zip(&graded) {
        if grade.verdict != Some(case.expected) {
            assert!(grade.verdict != Some(BenchVerdict::Resolved), "{} passed: {:?}", case.name, grade.tiers);
            wrong.push(format!("{}: {:?} {:?}", case.name, grade.verdict, grade.tiers));
        }
    }
    assert!(wrong.len() * 20 <= known.cases.len(), "{wrong:#?}");
}

/// Ask a real model for the reviews again, after the grader or its
/// instructions changed: `BENCH_JUDGE=<claude model> cargo test -p bridge-core
/// --lib record_the_known_answers -- --ignored`.
#[test]
#[ignore = "asks a real model"]
fn record_the_known_answers() {
    let model = std::env::var("BENCH_JUDGE").expect("BENCH_JUDGE names a Claude model");
    let mut known: KnownAnswers = serde_json::from_str(&std::fs::read_to_string(known_answers_path()).unwrap()).unwrap();
    let said: std::sync::Arc<std::sync::Mutex<BTreeMap<usize, String>>> = std::sync::Arc::default();
    let (heard, judge) = (said.clone(), model.clone());
    let graded = grade_known(&known, move |index, instructions, prompt| {
        let folder = tempfile::tempdir().unwrap();
        let output = std::process::Command::new("claude")
            .current_dir(folder.path())
            .args(["-p", "--model", &judge, "--tools", "", "--strict-mcp-config", "--system-prompt", instructions, prompt])
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
        let reply = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        heard.lock().unwrap().insert(index, reply.clone());
        reply
    });
    let mut said = said.lock().unwrap();
    for (index, case) in known.cases.iter_mut().enumerate() {
        case.judge = said.remove(&index);
        println!("{} expected {:?}, got {:?}", case.name, case.expected, graded[index].verdict);
    }
    (known.grader_version, known.judge) = (GRADER_VERSION, Some(model));
    std::fs::write(known_answers_path(), serde_json::to_string_pretty(&known).unwrap() + "\n").unwrap();
}
