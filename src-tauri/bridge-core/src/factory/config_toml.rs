//! `.bridge/factory.toml`: a repository's Factory settings, kept in Git.
//!
//! The parser is strict in the way `workflow_repo_file.rs` is: a
//! `schema_version` it knows, and every table refuses keys it does not know
//! (`deny_unknown_fields`), as Dependabot and Renovate refuse unknown config
//! keys rather than ignore them. A file that parses is then checked as a
//! whole, and every problem is reported with its dotted path, so an editor
//! can show them all at once.
//!
//! The file is the run's `repo` policy layer. Its ceiling is the highest
//! tier it names anywhere (a path rule may allow more than the default), and
//! it may only ask for less than the organization's locked rules: a file
//! asking for more is refused with the policy merge's own codes, and the
//! fields the organization locks are listed for the editor to mark.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::OnceLock;

use bridge_protocol::messages::{self as wire, FactorySandboxProvider, FactoryWorkStage};
use regex::Regex;
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};

use super::codeowners;
use super::egress::HostRule;
use super::machine::{AutonomyTier, RiskClass};
use super::policy_merge::{self, EffectivePolicy, PolicyConstraints, PolicyLayer, PolicyLayerKind};

/// Where the file lives in a repository.
pub const FILE_PATH: &str = ".bridge/factory.toml";
pub const SCHEMA_VERSION: u32 = 1;
pub const MAX_FILE_BYTES: usize = 64 * 1024;
pub const MIN_WATCH_MINUTES: u32 = 5;
pub const MAX_WATCH_MINUTES: u32 = 7 * 24 * 60;
pub const MAX_ATTEMPTS_PER_TASK: u32 = 10;
const MAX_COMMAND_CHARS: usize = 4096;

/// The named recipes a `[[workflow]]` may be.
pub const RECIPES: [&str; 5] = ["spec_driven", "bug_triage", "security_patch", "migration", "review_driven"];
/// Who does a workflow step.
pub const STEP_ROLES: [&str; 5] = ["builder", "verifier", "reviewer", "specialist", "person"];
/// Where a post-merge watch hears about regressions.
pub const WATCH_SOURCES: [&str; 3] = ["sentry", "datadog", "webhook"];

// ---------------------------------------------------------------------------
// The file

/// A tier as the file writes it: `L2` or `l2`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tier(pub AutonomyTier);

impl<'de> Deserialize<'de> for Tier {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        AutonomyTier::parse(&text.to_ascii_lowercase())
            .map(Tier)
            .ok_or_else(|| serde::de::Error::custom(format!("`{text}` is not a tier; use L0 to L4")))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MergeMethod {
    Merge,
    Squash,
    Rebase,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateKind {
    /// A command whose exit code decides.
    Deterministic,
    /// A reviewer model that reads the change.
    Specialist,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FactoryFile {
    pub schema_version: u32,
    #[serde(default)]
    pub repo: RepoSettings,
    #[serde(default)]
    pub autonomy: Autonomy,
    #[serde(default)]
    pub sandbox: Sandbox,
    #[serde(default)]
    pub routing: Routing,
    #[serde(default)]
    pub budget: Budget,
    #[serde(default)]
    pub workflow: Vec<Workflow>,
    #[serde(default)]
    pub gate: Vec<Gate>,
    #[serde(default)]
    pub watch: Option<Watch>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RepoSettings {
    pub base_branch: Option<String>,
    pub merge_method: Option<MergeMethod>,
    pub ci_required: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Autonomy {
    pub default_tier: Option<Tier>,
    #[serde(default)]
    pub path_rules: Vec<PathRule>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PathRule {
    pub glob: String,
    pub max_tier: Tier,
    pub risk_class: Option<RiskClass>,
    #[serde(default)]
    pub required_approvers: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sandbox {
    pub provider: Option<FactorySandboxProvider>,
    pub image: Option<String>,
    pub setup_cmd: Option<String>,
    pub app_cmd: Option<String>,
    pub test_cmd: Option<String>,
    #[serde(default)]
    pub egress_allow: Vec<String>,
    #[serde(default)]
    pub snapshot_inputs: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Routing {
    pub cross_family_verification: Option<bool>,
    /// Stage (`build`, `verify`, ...) to model profile id.
    #[serde(default)]
    pub stages: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Budget {
    pub max_usd_cents: Option<i64>,
    pub max_tokens: Option<i64>,
    pub max_attempts_per_task: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Workflow {
    pub name: String,
    #[serde(default)]
    pub step: Vec<Step>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Step {
    pub name: String,
    pub role: String,
    pub gate: Option<String>,
    pub on_fail_return_to: Option<String>,
    #[serde(default)]
    pub applies_to: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Gate {
    pub name: String,
    pub kind: GateKind,
    pub command: Option<String>,
    pub reviewer: Option<String>,
    #[serde(default)]
    pub applies_to: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Watch {
    pub window_minutes: u32,
    #[serde(default)]
    pub selector: Vec<WatchSelector>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WatchSelector {
    pub source: String,
    pub service: Option<String>,
    pub environment: Option<String>,
}

// ---------------------------------------------------------------------------
// Problems

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    /// Dotted, with array indexes: `autonomy.path_rules[1].glob`.
    pub path: String,
    /// 1-based, when the problem is the parser's.
    pub line: Option<u32>,
    pub code: &'static str,
    pub message: String,
}

impl Problem {
    fn at(path: impl Into<String>, code: &'static str, message: impl Into<String>) -> Self {
        Self { path: path.into(), line: None, code, message: message.into() }
    }

    pub fn to_wire(&self) -> wire::FactoryConfigProblem {
        wire::FactoryConfigProblem { path: self.path.clone(), line: self.line, code: self.code.to_owned(), message: self.message.clone() }
    }
}

/// A regex compiled once; `None` only if the pattern were wrong, which the
/// tests would show.
fn cached(cell: &'static OnceLock<Option<Regex>>, pattern: &str) -> Option<&'static Regex> {
    cell.get_or_init(|| Regex::new(pattern).ok()).as_ref()
}

/// The 1-based line `offset` falls on.
fn line_of(text: &str, offset: usize) -> u32 {
    let end = offset.min(text.len());
    u32::try_from(text.as_bytes()[..end].iter().filter(|b| **b == b'\n').count() + 1).unwrap_or(u32::MAX)
}

/// The dotted path of the table `offset` is in, with `[n]` for the nth
/// entry of an array of tables, read from the headers above it.
fn table_path_at(text: &str, offset: usize) -> String {
    static HEADER: OnceLock<Option<Regex>> = OnceLock::new();
    let Some(header) = cached(&HEADER, r"^\s*(\[\[?)\s*([A-Za-z0-9_.\-]+)\s*\]\]?") else { return String::new() };
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut current = String::new();
    let mut seen = 0;
    for line in text.split_inclusive('\n') {
        if seen > offset {
            break;
        }
        seen += line.len();
        let Some(captures) = header.captures(line) else { continue };
        let name = captures[2].to_owned();
        if &captures[1] == "[[" {
            *counts.entry(name.clone()).or_default() += 1;
            let child = format!("{name}.");
            counts.retain(|key, _| !key.starts_with(&child));
        }
        let mut rendered = Vec::new();
        let mut prefix = String::new();
        for segment in name.split('.') {
            if !prefix.is_empty() {
                prefix.push('.');
            }
            prefix.push_str(segment);
            match counts.get(&prefix) {
                Some(count) => rendered.push(format!("{segment}[{}]", count.saturating_sub(1))),
                None => rendered.push(segment.to_owned()),
            }
        }
        current = rendered.join(".");
    }
    current
}

fn join(table: &str, key: &str) -> String {
    if table.is_empty() {
        key.to_owned()
    } else {
        format!("{table}.{key}")
    }
}

/// A parser error as a problem with a path: the table it is in, and the
/// key the message names or the line starts with.
fn parse_problem(text: &str, error: &toml::de::Error) -> Problem {
    let message = error.message().trim().to_owned();
    let offset = error.span().map_or(0, |span| span.start);
    let line = line_of(text, offset);
    let table = table_path_at(text, offset);
    static NAMED: OnceLock<Option<Regex>> = OnceLock::new();
    static KEY: OnceLock<Option<Regex>> = OnceLock::new();
    let (code, key) = match cached(&NAMED, r"unknown field `([^`]+)`").and_then(|named| named.captures(&message)) {
        Some(captures) => ("unknown_field", Some(captures[1].to_owned())),
        None => {
            let line_text = text.lines().nth(line as usize - 1).unwrap_or_default();
            let key = cached(&KEY, r"^\s*([A-Za-z0-9_\-]+)\s*=").and_then(|key| key.captures(line_text)).map(|c| c[1].to_owned());
            (if message.starts_with("missing field") { "missing_field" } else { "invalid" }, key)
        }
    };
    let path = key.map_or_else(|| table.clone(), |key| join(&table, &key));
    Problem { path, line: Some(line), code, message: format!("{message} (line {line})") }
}

// ---------------------------------------------------------------------------
// Parsing and checking

/// The file, or every problem with it.
pub fn parse(text: &str) -> Result<FactoryFile, Vec<Problem>> {
    if text.len() > MAX_FILE_BYTES {
        return Err(vec![Problem::at("", "too_large", format!("The file is {} bytes; the most is {MAX_FILE_BYTES}.", text.len()))]);
    }
    // The version first, so a newer file is told so instead of being refused
    // key by key.
    let loose: toml::Table = toml::from_str(text).map_err(|error| {
        let mut problem = parse_problem(text, &error);
        problem.code = "syntax";
        vec![problem]
    })?;
    match loose.get("schema_version").and_then(toml::Value::as_integer) {
        Some(1) => {}
        Some(other) => {
            return Err(vec![Problem::at(
                "schema_version",
                "unsupported_schema_version",
                format!("This Bridge reads schema_version = {SCHEMA_VERSION}, not {other}."),
            )])
        }
        None => return Err(vec![Problem::at("schema_version", "missing_field", "The file must start with schema_version = 1.")]),
    }
    let file: FactoryFile = toml::from_str(text).map_err(|error| vec![parse_problem(text, &error)])?;
    let problems = check(&file);
    if problems.is_empty() {
        Ok(file)
    } else {
        Err(problems)
    }
}

fn glob_problem(path: String, glob: &str, out: &mut Vec<Problem>) {
    if codeowners::compile(glob).is_none() {
        out.push(Problem::at(path, "invalid_glob", format!("`{glob}` is not a pattern Bridge reads (no `!` or `[ ]`).")));
    }
}

fn command_problem(path: String, command: &str, out: &mut Vec<Problem>) {
    if command.trim().is_empty() || command.len() > MAX_COMMAND_CHARS || command.contains('\0') {
        out.push(Problem::at(path, "invalid_command", format!("A command is 1 to {MAX_COMMAND_CHARS} characters.")));
    }
}

fn relative_path_ok(path: &str) -> bool {
    !path.is_empty() && !path.starts_with('/') && !path.split('/').any(|part| part == "..") && !path.contains('\0')
}

/// Every problem a parsed file has.
pub fn check(file: &FactoryFile) -> Vec<Problem> {
    let mut out = Vec::new();
    check_repo_and_autonomy(file, &mut out);
    check_sandbox_routing_and_budget(file, &mut out);
    let gate_names = check_gates(file, &mut out);
    check_workflows(file, &gate_names, &mut out);
    check_watch(file, &mut out);
    out
}

fn check_repo_and_autonomy(file: &FactoryFile, out: &mut Vec<Problem>) {
    if let Some(branch) = &file.repo.base_branch {
        let ok = !branch.is_empty() && branch.len() <= 255 && !branch.contains("..") && !branch.chars().any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c));
        if !ok {
            out.push(Problem::at("repo.base_branch", "invalid_branch", format!("`{branch}` is not a branch name.")));
        }
    }
    for (index, rule) in file.autonomy.path_rules.iter().enumerate() {
        let at = format!("autonomy.path_rules[{index}]");
        glob_problem(format!("{at}.glob"), &rule.glob, out);
        for approver in &rule.required_approvers {
            if !codeowners::is_owner(approver) {
                out.push(Problem::at(format!("{at}.required_approvers"), "invalid_approver", format!("`{approver}` is not an @org/team, @user or email.")));
            }
        }
    }
}

fn check_sandbox_routing_and_budget(file: &FactoryFile, out: &mut Vec<Problem>) {
    for (key, command) in [("setup_cmd", &file.sandbox.setup_cmd), ("app_cmd", &file.sandbox.app_cmd), ("test_cmd", &file.sandbox.test_cmd)] {
        if let Some(command) = command {
            command_problem(format!("sandbox.{key}"), command, out);
        }
    }
    for (index, rule) in file.sandbox.egress_allow.iter().enumerate() {
        if let Err(error) = HostRule::parse(rule) {
            out.push(Problem::at(format!("sandbox.egress_allow[{index}]"), "invalid_egress", error.to_string()));
        }
    }
    for (index, path) in file.sandbox.snapshot_inputs.iter().enumerate() {
        if !relative_path_ok(path) {
            out.push(Problem::at(format!("sandbox.snapshot_inputs[{index}]"), "invalid_path", format!("`{path}` must be a path inside the repository.")));
        }
    }
    for (stage, profile) in &file.routing.stages {
        if FactoryWorkStage::parse(stage).is_none() {
            let known: Vec<&str> = FactoryWorkStage::ALL.iter().map(|stage| stage.as_str()).collect();
            out.push(Problem::at(format!("routing.stages.{stage}"), "unknown_stage", format!("`{stage}` is not a stage; use one of {}.", known.join(", "))));
        }
        if profile.trim().is_empty() || profile.len() > 128 {
            out.push(Problem::at(format!("routing.stages.{stage}"), "invalid_profile", "A model profile id is 1 to 128 characters."));
        }
    }
    let budget = &file.budget;
    for (key, value) in [("max_usd_cents", budget.max_usd_cents), ("max_tokens", budget.max_tokens)] {
        if value.is_some_and(|value| value < 1) {
            out.push(Problem::at(format!("budget.{key}"), "invalid_budget", "A budget is at least 1."));
        }
    }
    if budget.max_attempts_per_task.is_some_and(|attempts| attempts == 0 || attempts > MAX_ATTEMPTS_PER_TASK) {
        out.push(Problem::at("budget.max_attempts_per_task", "invalid_budget", format!("Attempts are 1 to {MAX_ATTEMPTS_PER_TASK}.")));
    }
}

/// Gate problems; returns the gate names steps may refer to.
fn check_gates<'a>(file: &'a FactoryFile, out: &mut Vec<Problem>) -> BTreeSet<&'a str> {
    let mut gate_names = BTreeSet::new();
    for (index, gate) in file.gate.iter().enumerate() {
        let at = format!("gate[{index}]");
        if !gate_names.insert(gate.name.as_str()) {
            out.push(Problem::at(format!("{at}.name"), "duplicate_name", format!("Another gate is named `{}`.", gate.name)));
        }
        match (gate.kind, &gate.command, &gate.reviewer) {
            (GateKind::Deterministic, Some(command), None) => command_problem(format!("{at}.command"), command, out),
            (GateKind::Specialist, None, Some(reviewer)) if !reviewer.trim().is_empty() => {}
            (GateKind::Deterministic, _, _) => out.push(Problem::at(at.clone(), "invalid_gate", "A deterministic gate has a command and no reviewer.")),
            (GateKind::Specialist, _, _) => out.push(Problem::at(at.clone(), "invalid_gate", "A specialist gate has a reviewer and no command.")),
        }
        for (glob_index, glob) in gate.applies_to.iter().enumerate() {
            glob_problem(format!("{at}.applies_to[{glob_index}]"), glob, out);
        }
    }
    gate_names
}

fn check_workflows(file: &FactoryFile, gate_names: &BTreeSet<&str>, out: &mut Vec<Problem>) {
    let mut workflow_names = BTreeSet::new();
    for (index, workflow) in file.workflow.iter().enumerate() {
        let at = format!("workflow[{index}]");
        if !RECIPES.contains(&workflow.name.as_str()) {
            out.push(Problem::at(format!("{at}.name"), "unknown_recipe", format!("`{}` is not a recipe; use one of {}.", workflow.name, RECIPES.join(", "))));
        }
        if !workflow_names.insert(workflow.name.as_str()) {
            out.push(Problem::at(format!("{at}.name"), "duplicate_name", format!("Another workflow is named `{}`.", workflow.name)));
        }
        if workflow.step.is_empty() {
            out.push(Problem::at(format!("{at}.step"), "no_steps", "A workflow has at least one step."));
        }
        let mut earlier: BTreeSet<&str> = BTreeSet::new();
        for (step_index, step) in workflow.step.iter().enumerate() {
            let step_at = format!("{at}.step[{step_index}]");
            if earlier.contains(step.name.as_str()) {
                out.push(Problem::at(format!("{step_at}.name"), "duplicate_name", format!("Another step is named `{}`.", step.name)));
            }
            if !STEP_ROLES.contains(&step.role.as_str()) {
                out.push(Problem::at(format!("{step_at}.role"), "unknown_role", format!("`{}` is not a role; use one of {}.", step.role, STEP_ROLES.join(", "))));
            }
            if let Some(gate) = &step.gate {
                if !gate_names.contains(gate.as_str()) {
                    out.push(Problem::at(format!("{step_at}.gate"), "unknown_gate", format!("No [[gate]] is named `{gate}`.")));
                }
            }
            if let Some(back) = &step.on_fail_return_to {
                if !earlier.contains(back.as_str()) {
                    out.push(Problem::at(format!("{step_at}.on_fail_return_to"), "unknown_step", format!("`{back}` is not an earlier step of this workflow.")));
                }
            }
            for (glob_index, glob) in step.applies_to.iter().enumerate() {
                glob_problem(format!("{step_at}.applies_to[{glob_index}]"), glob, out);
            }
            earlier.insert(step.name.as_str());
        }
    }
}

fn check_watch(file: &FactoryFile, out: &mut Vec<Problem>) {
    if let Some(watch) = &file.watch {
        if !(MIN_WATCH_MINUTES..=MAX_WATCH_MINUTES).contains(&watch.window_minutes) {
            out.push(Problem::at("watch.window_minutes", "invalid_window", format!("A watch lasts {MIN_WATCH_MINUTES} minutes to 7 days.")));
        }
        if watch.selector.is_empty() {
            out.push(Problem::at("watch.selector", "no_selectors", "A watch names at least one alert source."));
        }
        for (index, selector) in watch.selector.iter().enumerate() {
            if !WATCH_SOURCES.contains(&selector.source.as_str()) {
                out.push(Problem::at(format!("watch.selector[{index}].source"), "unknown_source", format!("Use one of {}.", WATCH_SOURCES.join(", "))));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Policy

impl FactoryFile {
    /// The highest tier the file names, and where.
    pub fn ceiling(&self) -> Option<(AutonomyTier, String)> {
        let mut named: Vec<(AutonomyTier, String)> = self.autonomy.default_tier.map(|tier| (tier.0, "autonomy.default_tier".to_owned())).into_iter().collect();
        named.extend(self.autonomy.path_rules.iter().enumerate().map(|(index, rule)| (rule.max_tier.0, format!("autonomy.path_rules[{index}].max_tier"))));
        named.into_iter().max_by_key(|(tier, _)| *tier)
    }

    /// The file as the run's `repo` policy layer.
    pub fn repo_layer(&self) -> PolicyLayer {
        PolicyLayer {
            kind: PolicyLayerKind::Repo,
            source: FILE_PATH.to_owned(),
            constraints: PolicyConstraints {
                max_autonomy_tier: self.ceiling().map(|(tier, _)| tier),
                ci_required: self.repo.ci_required,
                cross_family_verification: self.routing.cross_family_verification,
                max_budget_usd_cents: self.budget.max_usd_cents,
                max_budget_tokens: self.budget.max_tokens,
                ..PolicyConstraints::default()
            },
        }
    }
}

/// A field the organization locks, as the editor marks it.
fn locked_fields(org: &PolicyConstraints) -> Vec<wire::FactoryLockedRule> {
    let value = serde_json::to_value(org).unwrap_or_else(|_| json!({}));
    value
        .as_object()
        .map(|fields| fields.iter().map(|(field, value)| wire::FactoryLockedRule { field: field.clone(), value: value.clone() }).collect())
        .unwrap_or_default()
}

/// A file's problems with the organization's locked rules, one per field
/// (and one per tier the file names above the ceiling).
fn org_problems(file: &FactoryFile, org: Option<&PolicyLayer>) -> Vec<Problem> {
    let Some(org) = org else { return Vec::new() };
    let mut out = Vec::new();
    if let Some(ceiling) = org.constraints.max_autonomy_tier {
        let mut named: Vec<(AutonomyTier, String)> = file.autonomy.default_tier.map(|tier| (tier.0, "autonomy.default_tier".to_owned())).into_iter().collect();
        named.extend(file.autonomy.path_rules.iter().enumerate().map(|(index, rule)| (rule.max_tier.0, format!("autonomy.path_rules[{index}].max_tier"))));
        for (tier, path) in named.into_iter().filter(|(tier, _)| *tier > ceiling) {
            out.push(Problem::at(
                path,
                "tier_above_policy",
                format!("{} is above {}, the most your organization allows.", tier.as_str().to_uppercase(), ceiling.as_str().to_uppercase()),
            ));
        }
    }
    let layer = file.repo_layer();
    let fields: [(&str, PolicyConstraints); 4] = [
        ("repo.ci_required", PolicyConstraints { ci_required: layer.constraints.ci_required, ..PolicyConstraints::default() }),
        (
            "routing.cross_family_verification",
            PolicyConstraints { cross_family_verification: layer.constraints.cross_family_verification, ..PolicyConstraints::default() },
        ),
        ("budget.max_usd_cents", PolicyConstraints { max_budget_usd_cents: layer.constraints.max_budget_usd_cents, ..PolicyConstraints::default() }),
        ("budget.max_tokens", PolicyConstraints { max_budget_tokens: layer.constraints.max_budget_tokens, ..PolicyConstraints::default() }),
    ];
    for (path, constraints) in fields {
        let one = PolicyLayer { constraints, ..layer.clone() };
        if let Err(error) = policy_merge::merge(&[org.clone(), one]) {
            out.push(Problem::at(path, error.code(), error.to_string()));
        }
    }
    out
}

/// What `factory/config_validate` answers: the file's problems, those with
/// the organization's rules, the fields it locks, and the policy a run in
/// this repository would start under.
pub fn validate(text: &str, org: Option<&PolicyLayer>) -> wire::ConfigValidateResult {
    let locked = org.map(|org| locked_fields(&org.constraints)).unwrap_or_default();
    let mut layers: Vec<PolicyLayer> = org.cloned().into_iter().collect();
    let problems = if text.trim().is_empty() {
        Vec::new()
    } else {
        match parse(text) {
            Ok(file) => {
                let problems = org_problems(&file, org);
                layers.push(file.repo_layer());
                problems
            }
            Err(problems) => problems,
        }
    };
    let effective = if problems.is_empty() { policy_merge::merge(&layers).ok() } else { None };
    wire::ConfigValidateResult {
        valid: problems.is_empty(),
        problems: problems.iter().map(Problem::to_wire).collect(),
        locked,
        effective: effective.as_ref().map(effective_summary),
    }
}

fn effective_summary(policy: &EffectivePolicy) -> Value {
    serde_json::to_value(policy).unwrap_or(Value::Null)
}

#[cfg(test)]
#[path = "config_toml_tests.rs"]
mod tests;
