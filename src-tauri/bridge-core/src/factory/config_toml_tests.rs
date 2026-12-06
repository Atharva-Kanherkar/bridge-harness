use super::*;
use crate::factory::policy_merge::PolicyConstraints;

const FULL: &str = r#"
schema_version = 1

[repo]
base_branch = "main"
merge_method = "squash"
ci_required = true

[autonomy]
default_tier = "L2"

[[autonomy.path_rules]]
glob = "docs/**"
max_tier = "L3"
risk_class = "low"

[[autonomy.path_rules]]
glob = "src/billing/**"
max_tier = "l1"
risk_class = "critical"
required_approvers = ["@acme/payments"]

[sandbox]
provider = "container"
image = "node:22"
setup_cmd = "npm ci"
test_cmd = "npm test"
egress_allow = ["registry.npmjs.org", "*.github.com:443"]
snapshot_inputs = ["package-lock.json"]

[routing]
cross_family_verification = true

[routing.stages]
build = "builder-fast"
verify = "verifier-strong"

[budget]
max_usd_cents = 5000
max_tokens = 2000000
max_attempts_per_task = 3

[[gate]]
name = "lint"
kind = "deterministic"
command = "npm run lint"

[[gate]]
name = "security"
kind = "specialist"
reviewer = "security-reviewer"
applies_to = ["src/auth/**"]

[[workflow]]
name = "bug_triage"

[[workflow.step]]
name = "reproduce"
role = "builder"

[[workflow.step]]
name = "fix"
role = "builder"
gate = "lint"
on_fail_return_to = "reproduce"

[[workflow.step]]
name = "review"
role = "specialist"
gate = "security"
on_fail_return_to = "fix"
applies_to = ["src/**"]

[watch]
window_minutes = 60

[[watch.selector]]
source = "sentry"
service = "web"
environment = "production"
"#;

fn codes(problems: &[Problem]) -> Vec<(&str, &str)> {
    problems.iter().map(|problem| (problem.path.as_str(), problem.code)).collect()
}

fn org(constraints: PolicyConstraints) -> PolicyLayer {
    PolicyLayer { kind: PolicyLayerKind::LockedOrg, source: "org".into(), constraints }
}

#[test]
fn a_full_file_parses_into_every_table() {
    let file = parse(FULL).expect("valid");
    assert_eq!(file.repo.merge_method, Some(MergeMethod::Squash));
    assert_eq!(file.autonomy.default_tier, Some(Tier(AutonomyTier::L2)));
    assert_eq!(file.autonomy.path_rules[1].max_tier, Tier(AutonomyTier::L1), "lowercase tiers read too");
    assert_eq!(file.autonomy.path_rules[1].risk_class, Some(RiskClass::Critical));
    assert_eq!(file.sandbox.provider, Some(FactorySandboxProvider::Container));
    assert_eq!(file.routing.stages.get("verify").map(String::as_str), Some("verifier-strong"));
    assert_eq!(file.workflow[0].step.len(), 3);
    assert_eq!(file.gate[1].kind, GateKind::Specialist);
    assert_eq!(file.watch.as_ref().map(|watch| watch.window_minutes), Some(60));
}

#[test]
fn an_unknown_key_is_refused_with_its_path_at_every_depth() {
    let cases = [
        ("schema_version = 1\ncolour = \"red\"\n", "colour", 2),
        ("schema_version = 1\n[repo]\nbase = \"main\"\n", "repo.base", 3),
        ("schema_version = 1\n[[autonomy.path_rules]]\nglob = \"a\"\nmax_tier = \"L1\"\n[[autonomy.path_rules]]\nglb = \"b\"\n", "autonomy.path_rules[1].glb", 6),
        (
            "schema_version = 1\n[[workflow]]\nname = \"bug_triage\"\n[[workflow.step]]\nname = \"a\"\nrole = \"builder\"\n[[workflow]]\nname = \"migration\"\n[[workflow.step]]\nname = \"b\"\nrole = \"builder\"\nretries = 2\n",
            "workflow[1].step[0].retries",
            12,
        ),
        ("schema_version = 1\n[watch]\nwindow_minutes = 30\nsilence = true\n", "watch.silence", 4),
    ];
    for (text, path, line) in cases {
        let problems = parse(text).unwrap_err();
        assert_eq!(codes(&problems), [(path, "unknown_field")], "{text}");
        assert_eq!(problems[0].line, Some(line), "{text}");
    }
}

#[test]
fn only_schema_version_1_is_read() {
    let newer = parse("schema_version = 2\nfuture_table = {}\n").unwrap_err();
    assert_eq!(codes(&newer), [("schema_version", "unsupported_schema_version")], "told it is newer, not key by key");
    assert_eq!(codes(&parse("[repo]\nci_required = true\n").unwrap_err()), [("schema_version", "missing_field")]);
    assert_eq!(parse("schema_version = \n").unwrap_err()[0].code, "syntax");
}

#[test]
fn a_wrong_value_names_the_key() {
    let tier = parse("schema_version = 1\n[autonomy]\ndefault_tier = \"L9\"\n").unwrap_err();
    assert_eq!(codes(&tier), [("autonomy.default_tier", "invalid")]);
    assert!(tier[0].message.contains("not a tier"), "{}", tier[0].message);
    let method = parse("schema_version = 1\n[repo]\nmerge_method = \"octopus\"\n").unwrap_err();
    assert_eq!(codes(&method), [("repo.merge_method", "invalid")]);
}

#[test]
fn every_semantic_problem_is_reported_at_once() {
    let text = r#"
schema_version = 1
[repo]
base_branch = "has space"
[[autonomy.path_rules]]
glob = "!docs"
max_tier = "L3"
required_approvers = ["nobody"]
[sandbox]
egress_allow = ["10.0.0.1"]
snapshot_inputs = ["../secrets"]
test_cmd = ""
[routing.stages]
deploy = "x"
[budget]
max_usd_cents = 0
max_attempts_per_task = 11
[[gate]]
name = "lint"
kind = "deterministic"
reviewer = "x"
[[gate]]
name = "lint"
kind = "specialist"
reviewer = "sec"
[[workflow]]
name = "yolo"
[[workflow]]
name = "bug_triage"
[[workflow.step]]
name = "fix"
role = "intern"
gate = "missing"
on_fail_return_to = "later"
[[workflow.step]]
name = "fix"
role = "builder"
[watch]
window_minutes = 1
"#;
    let problems = parse(text).unwrap_err();
    let found = codes(&problems);
    for expected in [
        ("repo.base_branch", "invalid_branch"),
        ("autonomy.path_rules[0].glob", "invalid_glob"),
        ("autonomy.path_rules[0].required_approvers", "invalid_approver"),
        ("sandbox.egress_allow[0]", "invalid_egress"),
        ("sandbox.snapshot_inputs[0]", "invalid_path"),
        ("sandbox.test_cmd", "invalid_command"),
        ("routing.stages.deploy", "unknown_stage"),
        ("budget.max_usd_cents", "invalid_budget"),
        ("budget.max_attempts_per_task", "invalid_budget"),
        ("gate[0]", "invalid_gate"),
        ("gate[1].name", "duplicate_name"),
        ("workflow[0].name", "unknown_recipe"),
        ("workflow[0].step", "no_steps"),
        ("workflow[1].step[0].role", "unknown_role"),
        ("workflow[1].step[0].gate", "unknown_gate"),
        ("workflow[1].step[0].on_fail_return_to", "unknown_step"),
        ("workflow[1].step[1].name", "duplicate_name"),
        ("watch.window_minutes", "invalid_window"),
        ("watch.selector", "no_selectors"),
    ] {
        assert!(found.contains(&expected), "missing {expected:?} in {found:?}");
    }
}

#[test]
fn a_step_may_only_return_to_an_earlier_step() {
    let text = "schema_version = 1\n[[workflow]]\nname = \"spec_driven\"\n[[workflow.step]]\nname = \"a\"\nrole = \"builder\"\non_fail_return_to = \"b\"\n[[workflow.step]]\nname = \"b\"\nrole = \"verifier\"\non_fail_return_to = \"a\"\n";
    assert_eq!(codes(&parse(text).unwrap_err()), [("workflow[0].step[0].on_fail_return_to", "unknown_step")]);
}

#[test]
fn a_file_over_64_kib_is_refused_before_parsing() {
    let text = format!("schema_version = 1\n#{}\n", "x".repeat(MAX_FILE_BYTES));
    assert_eq!(codes(&parse(&text).unwrap_err()), [("", "too_large")]);
}

#[test]
fn the_file_is_the_repo_layer_with_the_highest_tier_it_names() {
    let file = parse(FULL).unwrap();
    assert_eq!(file.ceiling(), Some((AutonomyTier::L3, "autonomy.path_rules[0].max_tier".to_owned())));
    let layer = file.repo_layer();
    assert_eq!(layer.kind, PolicyLayerKind::Repo);
    assert_eq!(layer.source, FILE_PATH);
    assert_eq!(layer.constraints.max_autonomy_tier, Some(AutonomyTier::L3));
    assert_eq!(layer.constraints.ci_required, Some(true));
    assert_eq!(layer.constraints.cross_family_verification, Some(true));
    assert_eq!(layer.constraints.max_budget_usd_cents, Some(5000));
    assert_eq!(layer.constraints.max_budget_tokens, Some(2_000_000));
    let bare = parse("schema_version = 1\n").unwrap();
    assert_eq!(bare.repo_layer().constraints, PolicyConstraints::default(), "a file naming nothing asks for nothing");
}

#[test]
fn validation_without_an_organization_answers_the_effective_policy() {
    let result = validate(FULL, None);
    assert!(result.valid, "{:?}", result.problems);
    assert!(result.locked.is_empty());
    let effective = result.effective.expect("effective");
    assert_eq!(effective["maxAutonomyTier"], "l3");
    assert_eq!(effective["ciRequired"], true);
    assert_eq!(effective["maxBudgetUsdCents"], 5000);
    let empty = validate("  \n", None);
    assert!(empty.valid && empty.problems.is_empty(), "no file is valid");
}

#[test]
fn a_file_asking_for_more_than_the_organization_allows_is_refused_field_by_field() {
    let org = org(PolicyConstraints {
        max_autonomy_tier: Some(AutonomyTier::L2),
        ci_required: Some(true),
        max_budget_usd_cents: Some(1000),
        ..PolicyConstraints::default()
    });
    let text = "schema_version = 1\n[repo]\nci_required = false\n[autonomy]\ndefault_tier = \"L4\"\n[[autonomy.path_rules]]\nglob = \"docs/**\"\nmax_tier = \"L3\"\n[[autonomy.path_rules]]\nglob = \"src/**\"\nmax_tier = \"L1\"\n[budget]\nmax_usd_cents = 5000\n";
    let result = validate(text, Some(&org));
    assert!(!result.valid);
    let found: Vec<(&str, &str)> = result.problems.iter().map(|problem| (problem.path.as_str(), problem.code.as_str())).collect();
    assert!(found.contains(&("autonomy.default_tier", "tier_above_policy")), "{found:?}");
    assert!(found.contains(&("autonomy.path_rules[0].max_tier", "tier_above_policy")), "{found:?}");
    assert!(!found.iter().any(|(path, _)| *path == "autonomy.path_rules[1].max_tier"), "L1 is within the ceiling");
    assert!(found.contains(&("budget.max_usd_cents", "loosening")), "{found:?}");
    assert!(found.contains(&("repo.ci_required", "loosening")), "CI off under the org's CI on: {found:?}");
    assert!(result.effective.is_none());
    let locked: Vec<&str> = result.locked.iter().map(|rule| rule.field.as_str()).collect();
    assert_eq!(locked, ["maxAutonomyTier", "maxBudgetUsdCents", "ciRequired"], "in the policy's field order");
}

#[test]
fn a_file_within_the_organizations_rules_merges_under_them() {
    let org = org(PolicyConstraints { max_autonomy_tier: Some(AutonomyTier::L3), ci_required: Some(true), ..PolicyConstraints::default() });
    let result = validate("schema_version = 1\n[autonomy]\ndefault_tier = \"L2\"\n[budget]\nmax_usd_cents = 900\n", Some(&org));
    assert!(result.valid, "{:?}", result.problems);
    let effective = result.effective.unwrap();
    assert_eq!(effective["maxAutonomyTier"], "l2");
    assert_eq!(effective["ciRequired"], true, "the org's requirement holds though the file is silent");
    assert_eq!(result.locked.len(), 2);
}

#[test]
fn parse_problems_come_through_validation_too() {
    let result = validate("schema_version = 1\n[repo]\nci = true\n", None);
    assert!(!result.valid);
    assert_eq!(result.problems[0].path, "repo.ci");
    assert_eq!(result.problems[0].code, "unknown_field");
    assert_eq!(result.problems[0].line, Some(3));
}
