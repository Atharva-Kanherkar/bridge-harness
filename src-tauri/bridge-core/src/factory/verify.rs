//! Independent verification of a task's candidate commit.
//!
//! The builder never judges itself. [`verify`] opens a fresh read-only
//! sandbox at the pushed commit and runs, in order:
//!
//! 1. the `test_mutation` signal (did the diff weaken existing tests),
//! 2. a secret scan of the added lines,
//! 3. the repository's gates (owner-configured commands),
//! 4. GitHub CI on the commit (missing CI fails when policy requires it),
//! 5. the owner's out-of-repo holdout scenarios,
//! 6. specialist reviewers, but only when nothing deterministic failed, so
//!    a broken build spends no model turns.
//!
//! Every result is stored per commit, so a crash or a CI wait resumes
//! without redoing finished checks. Then Rust decides: attest and open the
//! pull request, hold for a person when tests were changed, send the
//! builder a remediation packet, or fail the task when its attempts are
//! spent. Holdout internals never reach the builder: failures carry only
//! the owner-written symptom, and the packet passes through the holdout
//! [`Sanitizer`].

use std::collections::BTreeSet;
use std::ops::Deref;
use std::sync::Arc;
use std::time::Duration as StdDuration;

use bridge_protocol::messages::{
    FactoryCheck, FactoryCheckKind, FactoryCheckStatus, FactoryEvidenceKind, FactoryFinding, FactoryFindingSeverity, FactoryRun, FactoryTask,
    FactoryVerificationDimension as Dimension, FactoryWorkStage,
};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::attestation::{self, AttestationKey, AttestedCheck, Predicate, Statement};
use super::blueprint::extract_block;
use super::budget::{self, Rates, TurnRequest, TurnUsage};
use super::canonical::{canonical_json_of, sha256_hex};
use super::evidence_scrub::Scrubber;
use super::evidence_vault::{LocalEncryptedVault, PutArtifact};
use super::git_tokens::{CommitChecks, RepoSlug};
use super::holdouts::{Holdout, Sanitizer};
use super::machine::{Actor, Rejection, TaskState};
use super::routing;
use super::sandbox::{ExecOutput, ExecSpec, SandboxHandle, SandboxProvider};
use super::store::{self, Caller, FactoryError, NewCheck, NewDecision, OwnerScope};
use super::test_mutation;
use crate::model::AdapterDescriptor;
use crate::usage_pricing::Pricing;

pub const ACTOR: &str = "verifier";
pub const SIGNAL_TEST_MUTATION: &str = "test_mutation";
pub const CARD_TEST_MUTATION: &str = "test_mutation";
pub const CARD_VERIFICATION_FAILED: &str = "verification_failed";
pub const CARD_CROSS_FAMILY: &str = "cross_family_required";
pub const ANSWER_ACCEPT: &str = "accept";
pub const ANSWER_REWORK: &str = "rework";
pub const CI_RETRY_SECONDS: i64 = 60;
pub const VERDICT_FENCE: &str = "bridge-factory-verdict";
pub const REMEDIATION_FENCE: &str = "bridge-factory-remediation";
const CHECK_SECRETS: &str = "secret_scan";
const CHECK_CI: &str = "ci";
const CHECK_HOLDOUTS_NONE: &str = "holdouts";
const GIT_TIMEOUT: StdDuration = StdDuration::from_secs(120);
const HOLDOUT_DIR: &str = ".bridge-holdouts";
/// The most diff a specialist reads.
const MAX_REVIEW_DIFF_CHARS: usize = 200_000;
/// The most output a gate's summary keeps, from the end.
const MAX_GATE_TAIL_LINES: usize = 30;

/// A sandbox the verifier opened.
pub struct VerifierSandbox {
    pub provider: Arc<dyn SandboxProvider>,
    pub handle: SandboxHandle,
    /// The repository the task's pull request is in.
    pub repo: RepoSlug,
    /// Values the sandbox was issued (proxy password, tokens). Providers
    /// already redact them from output; the evidence scrubber checks again.
    pub issued: Vec<String>,
}

/// Where verification runs: a fresh read-only sandbox at `commit`.
pub trait VerifierSandboxes: Send + Sync {
    fn open(&self, run: &FactoryRun, task: &FactoryTask, commit: &str) -> Result<VerifierSandbox, String>;
}

/// What CI reported on a commit. Production reads GitHub through the
/// Factory's GitHub App.
pub trait CiSource: Send + Sync {
    fn checks(&self, repo: &RepoSlug, sha: &str) -> Result<CommitChecks, String>;
}

/// One specialist review to run.
pub struct SpecialistRequest<'a> {
    pub dimension: Dimension,
    pub run: &'a FactoryRun,
    pub task: &'a FactoryTask,
    pub commit_sha: &'a str,
    /// The candidate's diff against its base, cut to a bounded size.
    pub diff: &'a str,
    pub provider: &'a str,
    pub model: &'a str,
}

pub struct SpecialistReply {
    /// Must hold one fenced `bridge-factory-verdict` block.
    pub text: String,
    pub usage: TurnUsage,
}

/// A model reviewer for some dimensions. It reads the diff, never the
/// holdouts.
pub trait Specialist: Send + Sync {
    fn dimensions(&self) -> Vec<Dimension>;
    fn review(&self, request: &SpecialistRequest<'_>) -> Result<SpecialistReply, String>;
}

/// What verification is made of.
pub struct Verifier {
    pub sandboxes: Arc<dyn VerifierSandboxes>,
    pub ci: Option<Arc<dyn CiSource>>,
    pub specialist: Option<Arc<dyn Specialist>>,
    pub key: Arc<AttestationKey>,
    /// Where gate logs are kept. `None` keeps only the summaries.
    pub evidence: Option<Arc<LocalEncryptedVault>>,
}

/// Where a verification pass left the task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Signed and moved to `prOpen`.
    Attested { attestation_id: String },
    /// Sent back to the builder with a remediation packet.
    Rework,
    /// Out of attempts: failed, with a card.
    Failed,
    /// Tests were changed: a person decides.
    HeldForReview,
    /// CI is still running; look again after `until`.
    Waiting { until: DateTime<Utc> },
    /// Policy refused the verifier (same model family as the builder).
    Refused { reason: String },
    /// The budget gate refused a specialist turn; the run is paused.
    BudgetStopped,
    /// The task is not verifying (any more).
    NotVerifying,
}

/// The database and clock a pass uses; the lock is held only briefly.
pub struct Context<'a, D: Deref<Target = Connection>> {
    pub lock: &'a dyn Fn() -> D,
    pub clock: &'a dyn Fn() -> DateTime<Utc>,
    pub scope: &'a OwnerScope,
    pub caller: Caller<'a>,
    pub descriptors: &'a [AdapterDescriptor],
    /// One line to the task's verifier log.
    pub log: &'a dyn Fn(&str),
}

// ---------------------------------------------------------------------------
// Model families

/// The model family a provider and model belong to, for the cross-family
/// rule. Harness providers (`claude`, `codex`, `opencode`) map to the
/// family of the model they run; a `vendor/model` id names its vendor.
pub fn model_family(provider: &str, model: &str) -> String {
    let model = model.trim().to_ascii_lowercase();
    let provider = provider.trim().to_ascii_lowercase();
    let (vendor, name) = model.split_once('/').map_or(("", model.as_str()), |(vendor, name)| (vendor, name));
    let by_name = |name: &str| -> Option<&'static str> {
        let starts = |prefixes: &[&str]| prefixes.iter().any(|prefix| name.starts_with(prefix));
        if starts(&["claude", "opus", "sonnet", "haiku", "fable"]) {
            Some("anthropic")
        } else if starts(&["gpt", "o1", "o3", "o4", "codex", "chatgpt"]) {
            Some("openai")
        } else if starts(&["gemini", "gemma"]) {
            Some("google")
        } else if starts(&["grok"]) {
            Some("xai")
        } else if starts(&["llama"]) {
            Some("meta")
        } else if starts(&["mistral", "codestral", "devstral", "magistral"]) {
            Some("mistral")
        } else if starts(&["deepseek"]) {
            Some("deepseek")
        } else if starts(&["qwen"]) {
            Some("qwen")
        } else if starts(&["kimi", "moonshot"]) {
            Some("moonshot")
        } else if starts(&["glm"]) {
            Some("zhipu")
        } else {
            None
        }
    };
    let by_vendor = |vendor: &str| -> Option<&'static str> {
        match vendor {
            "anthropic" | "claude" | "claude-code" | "bedrock-anthropic" => Some("anthropic"),
            "openai" | "codex" | "azure-openai" => Some("openai"),
            "google" | "gemini" | "vertex" => Some("google"),
            "xai" => Some("xai"),
            "mistral" => Some("mistral"),
            "deepseek" => Some("deepseek"),
            _ => None,
        }
    };
    by_name(name)
        .or_else(|| by_vendor(vendor))
        .or_else(|| by_vendor(&provider))
        .map_or_else(|| if provider.is_empty() { "unknown".into() } else { provider.clone() }, str::to_owned)
}

// ---------------------------------------------------------------------------
// Verdicts and remediation

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VerdictStatus {
    Passed,
    Failed,
}

/// What a specialist must answer with, inside one fenced block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Verdict {
    pub dimension: Dimension,
    pub status: VerdictStatus,
    pub summary: String,
    #[serde(default)]
    pub findings: Vec<FactoryFinding>,
}

/// Read a specialist's reply. Prose without the one block, unknown fields
/// or a verdict for another dimension are refused.
pub fn parse_verdict(text: &str, dimension: Dimension) -> Result<Verdict, String> {
    let block = extract_block(text, VERDICT_FENCE).map_err(|error| error.to_string())?;
    let verdict: Verdict = serde_json::from_str(block).map_err(|error| format!("The verdict is not valid: {error}"))?;
    if verdict.dimension != dimension {
        return Err(format!("The verdict is for {}, not {}.", verdict.dimension, dimension));
    }
    if verdict.summary.trim().is_empty() {
        return Err("The verdict has no summary.".into());
    }
    Ok(verdict)
}

/// One failure as the builder hears it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemediationItem {
    pub dimension: Dimension,
    /// The gate or reviewer; absent for holdouts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<String>,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub findings: Vec<FactoryFinding>,
}

/// The one consolidated packet a failed verification sends back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemediationPacket {
    pub commit_sha: String,
    pub attempt: u32,
    pub max_attempts: u32,
    pub failures: Vec<RemediationItem>,
}

/// Build the packet from failed checks. Holdouts appear only by their
/// symptom (the check summary), never by name; every text goes through the
/// sanitizer.
pub fn remediation_packet(task: &FactoryTask, commit: &str, failures: &[FactoryCheck], sanitizer: &Sanitizer) -> Result<String, FactoryError> {
    let clean = |text: &str| sanitizer.clean(text).0;
    let items = failures
        .iter()
        .map(|check| {
            let holdout = check.kind == FactoryCheckKind::Holdout;
            RemediationItem {
                dimension: check.dimension,
                check: (!holdout).then(|| clean(&check.name)).filter(|name| !name.is_empty()),
                summary: clean(&check.summary),
                findings: if holdout {
                    Vec::new()
                } else {
                    check
                        .findings
                        .iter()
                        .map(|finding| FactoryFinding { message: clean(&finding.message), path: finding.path.as_deref().map(clean), ..finding.clone() })
                        .collect()
                },
            }
        })
        .collect();
    let packet = RemediationPacket { commit_sha: commit.to_owned(), attempt: task.attempt, max_attempts: task.max_attempts, failures: items };
    let json = serde_json::to_string_pretty(&packet).map_err(|error| FactoryError::Invalid(error.to_string()))?;
    let text = format!("```{REMEDIATION_FENCE}\n{json}\n```");
    if sanitizer.leaks(&text) {
        // A second guard: never send a packet that still quotes a holdout.
        return Err(FactoryError::Invalid("The remediation packet would reveal a holdout.".into()));
    }
    Ok(text)
}

/// CI's verdict on a commit.
pub fn classify_ci(checks: &CommitChecks, required: bool) -> (FactoryCheckStatus, String, Vec<FactoryFinding>) {
    if checks.runs.is_empty() && checks.statuses.is_empty() {
        return if required {
            (FactoryCheckStatus::Failed, "No CI ran on this commit, and the policy requires CI.".into(), Vec::new())
        } else {
            (FactoryCheckStatus::Skipped, "No CI ran on this commit.".into(), Vec::new())
        };
    }
    let pending = checks.runs.iter().any(|run| run.status != "completed") || checks.statuses.iter().any(|status| status.state == "pending");
    let mut findings: Vec<FactoryFinding> = checks
        .runs
        .iter()
        .filter(|run| run.status == "completed" && !matches!(run.conclusion.as_deref(), Some("success" | "neutral" | "skipped")))
        .map(|run| finding(FactoryFindingSeverity::Error, format!("CI check `{}` concluded {}.", run.name, run.conclusion.as_deref().unwrap_or("without a conclusion")), None))
        .collect();
    findings.extend(
        checks
            .statuses
            .iter()
            .filter(|status| matches!(status.state.as_str(), "failure" | "error"))
            .map(|status| finding(FactoryFindingSeverity::Error, format!("CI status `{}` is {}.", status.context, status.state), None)),
    );
    let total = checks.runs.len() + checks.statuses.len();
    if !findings.is_empty() {
        let summary = format!("{} of {total} CI checks failed.", findings.len());
        (FactoryCheckStatus::Failed, summary, findings)
    } else if pending {
        (FactoryCheckStatus::Pending, "CI is still running.".into(), Vec::new())
    } else {
        (FactoryCheckStatus::Passed, format!("All {total} CI checks passed."), Vec::new())
    }
}

fn finding(severity: FactoryFindingSeverity, message: String, path: Option<String>) -> FactoryFinding {
    FactoryFinding { severity, message, path, line: None }
}

fn check(dimension: Dimension, name: &str, kind: FactoryCheckKind, status: FactoryCheckStatus, summary: impl Into<String>, findings: Vec<FactoryFinding>) -> NewCheck {
    NewCheck { dimension, name: name.into(), kind, status, model_family: None, summary: summary.into(), findings, artifact_refs: Vec::new() }
}

// ---------------------------------------------------------------------------
// The pass

struct Pass<'a, 'b, D: Deref<Target = Connection>> {
    context: &'a Context<'b, D>,
    verifier: &'a Verifier,
    run: FactoryRun,
    policy_ci_required: bool,
    retention_days: u32,
    task: FactoryTask,
    commit: String,
    done: BTreeSet<(Dimension, String)>,
}

impl<D: Deref<Target = Connection>> Pass<'_, '_, D> {
    fn now(&self) -> DateTime<Utc> {
        (self.context.clock)()
    }

    fn is_done(&self, dimension: Dimension, name: &str) -> bool {
        self.done.contains(&(dimension, name.to_owned()))
    }

    fn record(&self, new: &NewCheck) -> Result<FactoryCheck, FactoryError> {
        let db = (self.context.lock)();
        store::record_check(&db, self.context.scope, &self.task.id, &self.commit, new, self.now())
    }

    fn log(&self, text: &str) {
        (self.context.log)(text);
    }
}

fn exec(sandbox: &VerifierSandbox, argv: &[&str], timeout: StdDuration) -> Result<ExecOutput, String> {
    let spec = ExecSpec { argv: argv.iter().map(|arg| (*arg).to_owned()).collect(), timeout, ..ExecSpec::default() };
    sandbox.provider.exec(&sandbox.handle, &spec).map_err(|error| error.to_string())
}

fn tail(output: &ExecOutput) -> String {
    let text = if output.stderr.trim().is_empty() { &output.stdout } else { &output.stderr };
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(MAX_GATE_TAIL_LINES)..].join("\n")
}

/// The diff between `base` and the commit, as name-status and a zero-context
/// patch. `None` when the base is unknown or cannot be fetched.
fn diff(sandbox: &VerifierSandbox, base: &str, commit: &str) -> Option<(String, String)> {
    let present = |sandbox: &VerifierSandbox| exec(sandbox, &["git", "cat-file", "-e", &format!("{base}^{{commit}}")], GIT_TIMEOUT).is_ok_and(|out| out.exit_code == Some(0));
    if !present(sandbox) {
        let fetched = exec(sandbox, &["git", "fetch", "-q", "--depth=50", "origin", base], GIT_TIMEOUT);
        if fetched.is_err() || !present(sandbox) {
            return None;
        }
    }
    let names = exec(sandbox, &["git", "diff", "--name-status", "-M", "-z", base, commit], GIT_TIMEOUT).ok().filter(|out| out.exit_code == Some(0))?;
    let patch = exec(sandbox, &["git", "diff", "-U0", "--no-color", "--no-ext-diff", base, commit], GIT_TIMEOUT).ok().filter(|out| out.exit_code == Some(0))?;
    Some((names.stdout, patch.stdout))
}

fn run_signals<D: Deref<Target = Connection>>(pass: &Pass<'_, '_, D>, diffs: Option<&(String, String)>) -> Result<(), FactoryError> {
    if !pass.is_done(Dimension::CorrectnessAndEdgeCases, SIGNAL_TEST_MUTATION) {
        let new = match diffs {
            Some((names, patch)) => {
                let findings = test_mutation::detect(&test_mutation::parse_name_status_z(names), &test_mutation::parse_patch(patch));
                let (status, summary) = if findings.is_empty() {
                    (FactoryCheckStatus::Passed, "No existing test was weakened.".to_owned())
                } else {
                    (FactoryCheckStatus::Failed, format!("{} change(s) weaken existing tests; a person must accept them.", findings.len()))
                };
                check(Dimension::CorrectnessAndEdgeCases, SIGNAL_TEST_MUTATION, FactoryCheckKind::Signal, status, summary, findings)
            }
            None => check(Dimension::CorrectnessAndEdgeCases, SIGNAL_TEST_MUTATION, FactoryCheckKind::Signal, FactoryCheckStatus::Error, "The base commit is unavailable, so test changes could not be checked.", Vec::new()),
        };
        let stored = pass.record(&new)?;
        pass.log(&format!("Test mutation signal: {}.", stored.status));
    }
    if !pass.is_done(Dimension::SecurityAndSecrets, CHECK_SECRETS) {
        let new = match diffs {
            Some((_, patch)) => {
                let findings: Vec<FactoryFinding> = test_mutation::parse_patch(patch)
                    .iter()
                    .filter_map(|file| {
                        crate::secret_interception::detect(&file.added.join("\n"))
                            .map(|kind| finding(FactoryFindingSeverity::Error, format!("Added lines hold what looks like a {kind} secret."), Some(file.path.clone())))
                    })
                    .collect();
                let status = if findings.is_empty() { FactoryCheckStatus::Passed } else { FactoryCheckStatus::Failed };
                let summary = if findings.is_empty() { "No secrets in the added lines.".to_owned() } else { format!("{} file(s) add what look like secrets.", findings.len()) };
                check(Dimension::SecurityAndSecrets, CHECK_SECRETS, FactoryCheckKind::Deterministic, status, summary, findings)
            }
            None => check(Dimension::SecurityAndSecrets, CHECK_SECRETS, FactoryCheckKind::Deterministic, FactoryCheckStatus::Error, "The base commit is unavailable, so the diff could not be scanned.", Vec::new()),
        };
        let stored = pass.record(&new)?;
        pass.log(&format!("Secret scan: {}.", stored.status));
    }
    Ok(())
}

fn run_gates<D: Deref<Target = Connection>>(pass: &Pass<'_, '_, D>, sandbox: &VerifierSandbox) -> Result<(), FactoryError> {
    let gates = store::list_gates(&(pass.context.lock)(), pass.context.scope, Some(&repo_id(&sandbox.repo)))?;
    let scrubber = Scrubber::new(sandbox.issued.iter().cloned());
    for gate in gates.iter().filter(|gate| !pass.is_done(gate.dimension, &gate.name)) {
        pass.log(&format!("Gate {}: running.", gate.name));
        let spec = ExecSpec { argv: gate.argv.clone(), timeout: StdDuration::from_secs(u64::from(gate.timeout_seconds)), ..ExecSpec::default() };
        let ran = sandbox.provider.exec(&sandbox.handle, &spec);
        let mut new = match &ran {
            Ok(output) if output.timed_out => check(gate.dimension, &gate.name, FactoryCheckKind::Deterministic, FactoryCheckStatus::Error, format!("Timed out after {}s.\n{}", gate.timeout_seconds, tail(output)), Vec::new()),
            Ok(output) if output.exit_code == Some(0) => check(gate.dimension, &gate.name, FactoryCheckKind::Deterministic, FactoryCheckStatus::Passed, "Passed.", Vec::new()),
            Ok(output) => {
                let code = output.exit_code.map_or_else(|| "a signal".to_owned(), |code| code.to_string());
                check(gate.dimension, &gate.name, FactoryCheckKind::Deterministic, FactoryCheckStatus::Failed, format!("Exited with {code}.\n{}", tail(output)), Vec::new())
            }
            Err(error) => check(gate.dimension, &gate.name, FactoryCheckKind::Deterministic, FactoryCheckStatus::Error, format!("Could not run: {error}"), Vec::new()),
        };
        new.summary = match scrubber.text(&new.summary) {
            Ok((clean, _)) => clean,
            Err(error) => format!("{}\nThe output was withheld: {error}", new.summary.lines().next().unwrap_or_default()),
        };
        if let Ok(output) = &ran {
            if let Some(id) = store_gate_log(pass, &scrubber, &gate.name, &gate.argv, output) {
                new.artifact_refs.push(id);
            }
        }
        let stored = pass.record(&new)?;
        pass.log(&format!("Gate {}: {}.", gate.name, stored.status));
    }
    Ok(())
}

/// Keep a gate's whole output in the evidence vault, scrubbed. Returns the
/// artifact's id, or `None` (logged) when there is no vault or it refused.
fn store_gate_log<D: Deref<Target = Connection>>(pass: &Pass<'_, '_, D>, scrubber: &Scrubber, name: &str, argv: &[String], output: &ExecOutput) -> Option<String> {
    let vault = pass.verifier.evidence.as_ref()?;
    let code = output.exit_code.map_or_else(|| "none".to_owned(), |code| code.to_string());
    let log = format!(
        "$ {}\nexit: {code}{}\n\n--- stdout ---\n{}\n--- stderr ---\n{}\n",
        argv.join(" "),
        if output.timed_out { " (timed out)" } else { "" },
        output.stdout,
        output.stderr
    );
    let put = PutArtifact {
        run: &pass.run,
        retention_days: pass.retention_days,
        task_id: &pass.task.id,
        commit_sha: &pass.commit,
        kind: FactoryEvidenceKind::Log,
        name: &format!("gate-{name}.log"),
        content_type: "text/plain",
        bytes: log.as_bytes(),
        actor: &Actor::System(ACTOR.into()).label(),
    };
    match vault.put_scrubbed(&(pass.context.lock)(), scrubber, &put, pass.now()) {
        Ok(artifact) => Some(artifact.id),
        Err(error) => {
            pass.log(&format!("Gate {name}: its log was not kept: {error}"));
            None
        }
    }
}

fn run_ci<D: Deref<Target = Connection>>(pass: &Pass<'_, '_, D>, repo: &RepoSlug) -> Result<(), FactoryError> {
    if pass.is_done(Dimension::DeterministicGates, CHECK_CI) {
        return Ok(());
    }
    let required = pass.policy_ci_required;
    let (status, summary, findings) = match &pass.verifier.ci {
        Some(ci) => match ci.checks(repo, &pass.commit) {
            Ok(checks) => classify_ci(&checks, required),
            Err(error) if required => (FactoryCheckStatus::Error, format!("CI could not be read: {error}"), Vec::new()),
            Err(error) => (FactoryCheckStatus::Skipped, format!("CI could not be read: {error}"), Vec::new()),
        },
        None if required => (FactoryCheckStatus::Failed, "The policy requires CI, and no GitHub App is set up to read it.".into(), Vec::new()),
        None => (FactoryCheckStatus::Skipped, "No GitHub App is set up, so CI was not read.".into(), Vec::new()),
    };
    let stored = pass.record(&check(Dimension::DeterministicGates, CHECK_CI, FactoryCheckKind::Deterministic, status, summary, findings))?;
    pass.log(&format!("CI: {}.", stored.status));
    Ok(())
}

/// Write a holdout's files under the sandbox's own home, outside the tree.
fn stage_holdout(sandbox: &VerifierSandbox, home: &str, holdout: &Holdout) -> Result<String, String> {
    let dir = format!("{home}/{HOLDOUT_DIR}/{}", holdout.id);
    for (path, body) in &holdout.spec.files {
        let target = format!("{dir}/{path}");
        let written = exec(sandbox, &["sh", "-c", "mkdir -p \"$(dirname \"$1\")\" && printf '%s' \"$2\" > \"$1\"", "sh", &target, body], GIT_TIMEOUT)?;
        if written.exit_code != Some(0) {
            return Err("A holdout file could not be written.".into());
        }
    }
    Ok(dir)
}

fn run_holdouts<D: Deref<Target = Connection>>(pass: &Pass<'_, '_, D>, sandbox: &VerifierSandbox, holdouts: &[Holdout]) -> Result<(), FactoryError> {
    if holdouts.is_empty() {
        if !pass.is_done(Dimension::HoldoutScenarios, CHECK_HOLDOUTS_NONE) {
            pass.record(&check(Dimension::HoldoutScenarios, CHECK_HOLDOUTS_NONE, FactoryCheckKind::Holdout, FactoryCheckStatus::Skipped, "No holdout scenarios are set up for this repository.", Vec::new()))?;
        }
        return Ok(());
    }
    let home = exec(sandbox, &["sh", "-c", "printf '%s' \"$HOME\""], GIT_TIMEOUT).map(|out| out.stdout).unwrap_or_default();
    for (index, holdout) in holdouts.iter().enumerate().filter(|(_, holdout)| !pass.is_done(Dimension::HoldoutScenarios, &holdout.name)) {
        // The log names holdouts by number only.
        let label = format!("Holdout {} of {}", index + 1, holdouts.len());
        let symptom = holdout.spec.symptom.clone();
        let (status, summary) = match stage_holdout(sandbox, home.trim(), holdout) {
            Err(_) if home.trim().is_empty() => (FactoryCheckStatus::Error, "The verifier sandbox has no home to stage holdouts in.".to_owned()),
            Err(error) => (FactoryCheckStatus::Error, error),
            Ok(dir) => {
                let mut spec = ExecSpec { argv: holdout.runner_cmd.clone(), timeout: StdDuration::from_secs(u64::from(holdout.spec.timeout_seconds)), ..ExecSpec::default() };
                spec.env.insert("HOLDOUT_DIR".into(), dir);
                match sandbox.provider.exec(&sandbox.handle, &spec) {
                    Ok(output) if output.exit_code == Some(0) && !output.timed_out => (FactoryCheckStatus::Passed, symptom),
                    Ok(output) if output.timed_out => (FactoryCheckStatus::Failed, format!("{symptom} (timed out)")),
                    Ok(_) => (FactoryCheckStatus::Failed, symptom),
                    Err(error) => (FactoryCheckStatus::Error, format!("The scenario could not run: {}", error.code())),
                }
            }
        };
        // The summary is the owner's symptom or a generic error: never the
        // scenario's output, which could quote it.
        let stored = pass.record(&check(Dimension::HoldoutScenarios, &holdout.name, FactoryCheckKind::Holdout, status, summary, Vec::new()))?;
        pass.log(&format!("{label}: {}.", stored.status));
    }
    Ok(())
}

/// Specialist turns, each through the budget gate. Returns false when the
/// gate stopped the run.
fn run_specialists<D: Deref<Target = Connection>>(pass: &Pass<'_, '_, D>, blocked: bool, review_diff: &str) -> Result<bool, FactoryError> {
    let handled: Vec<Dimension> = pass.verifier.specialist.as_ref().map(|specialist| specialist.dimensions()).unwrap_or_default();
    for dimension in Dimension::ALL {
        let built_in = matches!(dimension, Dimension::DeterministicGates | Dimension::HoldoutScenarios);
        let name = "review";
        if built_in || pass.is_done(*dimension, name) {
            continue;
        }
        let Some(specialist) = pass.verifier.specialist.as_ref().filter(|_| handled.contains(dimension)) else {
            pass.record(&check(*dimension, name, FactoryCheckKind::Specialist, FactoryCheckStatus::Skipped, "No reviewer is set up for this dimension.", Vec::new()))?;
            continue;
        };
        if blocked {
            pass.record(&check(*dimension, name, FactoryCheckKind::Specialist, FactoryCheckStatus::Skipped, "Not reviewed: a deterministic check failed first.", Vec::new()))?;
            continue;
        }
        let permit = {
            let db = (pass.context.lock)();
            let pricing = Pricing::load(&db)?;
            let request = TurnRequest { run_id: &pass.run.id, task_id: Some(&pass.task.id), stage: FactoryWorkStage::Verify };
            budget::begin_turn(&db, pass.context.scope, &request, Rates { descriptors: pass.context.descriptors, pricing: &pricing }, pass.context.caller, pass.now())
        };
        let permit = match permit {
            Ok(permit) => permit,
            Err(error) if error.code().starts_with("budget") => {
                pass.log(&format!("Review stopped: {error}"));
                return Ok(false);
            }
            Err(error) => return Err(error),
        };
        let request = SpecialistRequest {
            dimension: *dimension,
            run: &pass.run,
            task: &pass.task,
            commit_sha: &pass.commit,
            diff: review_diff,
            provider: &permit.provider,
            model: &permit.model,
        };
        let family = model_family(&permit.provider, &permit.model);
        let reply = specialist.review(&request);
        let usage = reply.as_ref().map(|reply| reply.usage).unwrap_or_default();
        {
            let db = (pass.context.lock)();
            let pricing = Pricing::load(&db)?;
            budget::finish_turn(&db, pass.context.scope, &permit, &usage, &pricing, pass.now())?;
        }
        let mut new = match reply.map_err(|error| format!("The reviewer failed: {error}")).and_then(|reply| parse_verdict(&reply.text, *dimension)) {
            Ok(verdict) => {
                let status = if verdict.status == VerdictStatus::Passed { FactoryCheckStatus::Passed } else { FactoryCheckStatus::Failed };
                check(*dimension, name, FactoryCheckKind::Specialist, status, verdict.summary, verdict.findings)
            }
            Err(error) => check(*dimension, name, FactoryCheckKind::Specialist, FactoryCheckStatus::Error, error, Vec::new()),
        };
        new.model_family = Some(family);
        let stored = pass.record(&new)?;
        pass.log(&format!("Review of {dimension}: {}.", stored.status));
    }
    Ok(true)
}

fn repo_id(repo: &RepoSlug) -> String {
    format!("{}/{}", repo.owner(), repo.name())
}

/// The builder's model family: what its build turns actually ran on, or
/// the build route when it has not spent yet.
fn builder_family(db: &Connection, descriptors: &[AdapterDescriptor], task_id: &str) -> Result<Option<String>, FactoryError> {
    let spent: Option<(String, String)> = db
        .query_row(
            "SELECT provider, model FROM factory_spend WHERE task_id = ?1 AND stage = ?2 ORDER BY created_at DESC LIMIT 1",
            params![task_id, FactoryWorkStage::Build.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((provider, model)) = spent {
        return Ok(Some(model_family(&provider, &model)));
    }
    Ok(routing::route(db, descriptors, FactoryWorkStage::Build).ok().map(|route| model_family(&route.profile.provider, &route.profile.model)))
}

/// Refuse a verifier on the builder's model family when policy asks for a
/// cross-family split. Checked before any sandbox opens.
pub fn check_cross_family(db: &Connection, descriptors: &[AdapterDescriptor], task_id: &str) -> Result<(), String> {
    let verifier = routing::route(db, descriptors, FactoryWorkStage::Verify).map_err(|error| format!("No verifier model: {error}"))?;
    let verifier_family = model_family(&verifier.profile.provider, &verifier.profile.model);
    match builder_family(db, descriptors, task_id).map_err(|error| error.to_string())? {
        Some(builder) if builder == verifier_family => Err(format!(
            "The verifier ({}) is the same model family ({builder}) as the builder; the policy requires another family.",
            verifier.profile.model
        )),
        _ => Ok(()),
    }
}

/// Run one verification pass on `task_id`. See the module docs.
pub fn verify<D: Deref<Target = Connection>>(context: &Context<'_, D>, verifier: &Verifier, task_id: &str) -> Result<Outcome, FactoryError> {
    let (record, task) = {
        let db = (context.lock)();
        let task = store::get_task(&db, context.scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
        let record = store::require_run(&db, context.scope, &task.run_id)?;
        (record, task)
    };
    if task.state != TaskState::Verifying {
        return Ok(Outcome::NotVerifying);
    }
    let commit = task.head_sha.clone().ok_or(FactoryError::HeadMissing)?;
    let now = (context.clock)();
    if !store::verify_due(&(context.lock)(), task_id, now)? {
        return Ok(Outcome::Waiting { until: now });
    }
    if store::has_fresh_attestation(&(context.lock)(), task_id, &commit)? {
        return finish_attested(context, &task, &commit, None);
    }
    if verifier.specialist.is_some() && record.policy.cross_family_verification {
        let refused = check_cross_family(&(context.lock)(), context.descriptors, task_id);
        if let Err(reason) = refused {
            refuse_cross_family(context, &record, &task, &reason)?;
            (context.log)(&format!("Verification refused: {reason}"));
            return Ok(Outcome::Refused { reason });
        }
    }
    let done: BTreeSet<(Dimension, String)> = store::list_checks(&(context.lock)(), context.scope, task_id, &commit)?
        .into_iter()
        .filter(|check| check.status != FactoryCheckStatus::Pending)
        .map(|check| (check.dimension, check.name))
        .collect();
    let pass = Pass { context, verifier, run: record.run.clone(), policy_ci_required: record.policy.ci_required, retention_days: record.policy.evidence_retention_days, task: task.clone(), commit: commit.clone(), done };

    (context.log)(&format!("Verifying {} in a fresh read-only sandbox.", &commit[..12.min(commit.len())]));
    let sandbox = match verifier.sandboxes.open(&record.run, &task, &commit) {
        Ok(sandbox) => sandbox,
        Err(error) => {
            (context.log)(&format!("The verifier sandbox could not open: {error}"));
            return Err(FactoryError::Invalid(format!("The verifier sandbox could not open: {error}")));
        }
    };
    let holdouts = store::active_holdouts(&(context.lock)(), context.scope, &repo_id(&sandbox.repo))?;
    let ran = run_in_sandbox(&pass, &sandbox, &holdouts, task.base_sha.as_deref());
    if let Err(error) = sandbox.provider.teardown(&sandbox.handle) {
        (context.log)(&format!("The verifier sandbox was not fully removed: {error}"));
    }
    if !ran? {
        return Ok(Outcome::BudgetStopped);
    }
    decide(context, verifier, &repo_id(&sandbox.repo), &record, &task, &commit, &holdouts)
}

fn run_in_sandbox<D: Deref<Target = Connection>>(pass: &Pass<'_, '_, D>, sandbox: &VerifierSandbox, holdouts: &[Holdout], base: Option<&str>) -> Result<bool, FactoryError> {
    let diffs = base.and_then(|base| diff(sandbox, base, &pass.commit));
    run_signals(pass, diffs.as_ref())?;
    run_gates(pass, sandbox)?;
    run_ci(pass, &sandbox.repo)?;
    run_holdouts(pass, sandbox, holdouts)?;
    let checks = store::list_checks(&(pass.context.lock)(), pass.context.scope, &pass.task.id, &pass.commit)?;
    let optional = optional_gates(pass.context, &repo_id(&sandbox.repo))?;
    let blocked = checks.iter().any(|check| is_blocking(check, &optional) && check.kind != FactoryCheckKind::Specialist);
    let review_diff: String = diffs.as_ref().map(|(_, patch)| patch.chars().take(MAX_REVIEW_DIFF_CHARS).collect()).unwrap_or_default();
    run_specialists(pass, blocked, &review_diff)
}

/// Gates a person marked optional: their failures do not block.
fn optional_gates<D: Deref<Target = Connection>>(context: &Context<'_, D>, repo: &str) -> Result<BTreeSet<(Dimension, String)>, FactoryError> {
    let gates = store::list_gates(&(context.lock)(), context.scope, Some(repo))?;
    Ok(gates.into_iter().filter(|gate| !gate.required).map(|gate| (gate.dimension, gate.name)).collect())
}

/// A failed or broken check that blocks the candidate. Signals and gates a
/// person marked optional do not. (`optional` holds the optional gates.)
fn is_blocking(check: &FactoryCheck, optional: &BTreeSet<(Dimension, String)>) -> bool {
    matches!(check.status, FactoryCheckStatus::Failed | FactoryCheckStatus::Error)
        && check.kind != FactoryCheckKind::Signal
        && !optional.contains(&(check.dimension, check.name.clone()))
}

fn decide<D: Deref<Target = Connection>>(
    context: &Context<'_, D>,
    verifier: &Verifier,
    repo: &str,
    record: &store::RunRecord,
    task: &FactoryTask,
    commit: &str,
    holdouts: &[Holdout],
) -> Result<Outcome, FactoryError> {
    let now = (context.clock)();
    let checks = store::list_checks(&(context.lock)(), context.scope, &task.id, commit)?;
    if checks.iter().any(|check| check.status == FactoryCheckStatus::Pending) {
        let until = now + Duration::seconds(CI_RETRY_SECONDS);
        store::set_verify_after(&(context.lock)(), &task.id, Some(until))?;
        (context.log)("Waiting for CI.");
        return Ok(Outcome::Waiting { until });
    }
    let optional = optional_gates(context, repo)?;
    let failures: Vec<FactoryCheck> = checks.iter().filter(|check| is_blocking(check, &optional)).cloned().collect();
    let sanitizer = Sanitizer::new(holdouts);
    if !failures.is_empty() {
        return rework_or_fail(context, repo, record, task, commit, &failures, &sanitizer);
    }
    let mutation = checks.iter().find(|check| check.kind == FactoryCheckKind::Signal && check.name == SIGNAL_TEST_MUTATION && check.status == FactoryCheckStatus::Failed);
    let Some(mutation) = mutation else {
        return attest(context, verifier, repo, record, task, commit, &checks, holdouts, Vec::new());
    };
    match mutation_answer(context, record, task, commit)? {
        Some(answer) if answer == ANSWER_ACCEPT => attest(context, verifier, repo, record, task, commit, &checks, holdouts, vec![SIGNAL_TEST_MUTATION.to_owned()]),
        Some(_) => rework_or_fail(context, repo, record, task, commit, std::slice::from_ref(mutation), &sanitizer),
        None => Ok(Outcome::HeldForReview),
    }
}

/// The person's answer on this commit's test-mutation card, opening the
/// card when there is none.
fn mutation_answer<D: Deref<Target = Connection>>(context: &Context<'_, D>, record: &store::RunRecord, task: &FactoryTask, commit: &str) -> Result<Option<String>, FactoryError> {
    let short = &commit[..12.min(commit.len())];
    let question = format!("Task {} changed existing tests in commit {short}. Accept the changes, or send it back for rework?", task.key);
    let db = (context.lock)();
    let decisions = store::list_decisions(&db, context.scope, &record.run.id)?;
    let ours = decisions.iter().filter(|decision| decision.kind == CARD_TEST_MUTATION && decision.task_id.as_deref() == Some(task.id.as_str()) && decision.question.contains(short));
    if let Some(answered) = ours.clone().find(|decision| decision.answer.is_some()) {
        return Ok(answered.answer.clone());
    }
    if ours.count() == 0 {
        let now = (context.clock)();
        let tx = store::begin(&db)?;
        let card = NewDecision {
            task_id: Some(task.id.clone()),
            kind: CARD_TEST_MUTATION.into(),
            question,
            options: vec![ANSWER_ACCEPT.into(), ANSWER_REWORK.into()],
            recommended: Some(ANSWER_REWORK.into()),
            required_role: None,
            required_approvers: Vec::new(),
            codeowners: Vec::new(),
        };
        store::open_card_in(&tx, record, &Actor::System(ACTOR.into()).label(), &card, now)?;
        tx.commit()?;
        drop(db);
        (context.log)("Existing tests were changed: waiting for a person to accept or reject the changes.");
    }
    Ok(None)
}

#[allow(clippy::too_many_arguments)] // One pass's facts, read once by the caller.
fn attest<D: Deref<Target = Connection>>(
    context: &Context<'_, D>,
    verifier: &Verifier,
    repo: &str,
    record: &store::RunRecord,
    task: &FactoryTask,
    commit: &str,
    checks: &[FactoryCheck],
    holdouts: &[Holdout],
    signals: Vec<String>,
) -> Result<Outcome, FactoryError> {
    let now = (context.clock)();
    let mut attested = Vec::with_capacity(checks.len());
    for check in checks {
        let body = json!({"dimension": check.dimension, "name": check.name, "kind": check.kind, "status": check.status, "summary": check.summary, "findings": check.findings, "modelFamily": check.model_family});
        attested.push(AttestedCheck {
            dimension: check.dimension.as_str().to_owned(),
            name: check.name.clone(),
            kind: check.kind.as_str().to_owned(),
            status: check.status.as_str().to_owned(),
            digest: sha256_hex(canonical_json_of(&body)?.as_bytes()),
            model_family: check.model_family.clone(),
        });
    }
    let holdout_digest = if holdouts.is_empty() {
        None
    } else {
        let digests = holdouts.iter().map(Holdout::digest).collect::<Result<Vec<_>, _>>()?;
        Some(sha256_hex(digests.join("\n").as_bytes()))
    };
    let predicate = Predicate {
        schema_version: attestation::SCHEMA_VERSION,
        org_id: record.run.org_id.clone(),
        owner_id: record.run.owner_id.clone(),
        run_id: record.run.id.clone(),
        task_id: task.id.clone(),
        repo: repo.to_owned(),
        base_sha: task.base_sha.clone().unwrap_or_default(),
        commit_sha: commit.to_owned(),
        blueprint_sha256: record.run.blueprint_sha256.clone(),
        factory_config_sha256: None,
        policy_hash: record.run.policy_hash.clone(),
        runner_id: record.run.runner_id.clone(),
        sandbox_digest: None,
        checks: attested,
        holdout_digest,
        evidence_digests: store::evidence_digests(&(context.lock)(), &task.id, commit)?,
        signals,
        created_at: store::stamp(now),
    };
    let signed = attestation::sign(&Statement::new(predicate), &verifier.key)?;
    let id = {
        let db = (context.lock)();
        let tx = store::begin(&db)?;
        let new = store::NewAttestation {
            commit_sha: commit,
            envelope_json: &signed.envelope_json,
            payload_sha256: &signed.payload_sha256,
            signature: &signed.signature,
            key_id: &signed.key_id,
        };
        let id = store::insert_attestation(&tx, record, &task.id, &new, &Actor::System(ACTOR.into()).label(), now)?;
        tx.commit()?;
        id
    };
    (context.log)(&format!("Attested {}.", &commit[..12.min(commit.len())]));
    finish_attested(context, task, commit, Some(id))
}

fn finish_attested<D: Deref<Target = Connection>>(context: &Context<'_, D>, task: &FactoryTask, commit: &str, id: Option<String>) -> Result<Outcome, FactoryError> {
    let db = (context.lock)();
    store::set_remediation(&db, &task.id, None)?;
    store::set_verify_after(&db, &task.id, None)?;
    store::transition_task(&db, context.scope, &task.id, TaskState::PrOpen, context.caller, (context.clock)())?;
    let id = match id {
        Some(id) => id,
        None => store::attestation_for(&db, context.scope, &task.id, commit)?.map(|summary| summary.id).unwrap_or_default(),
    };
    Ok(Outcome::Attested { attestation_id: id })
}

#[allow(clippy::too_many_arguments)]
fn rework_or_fail<D: Deref<Target = Connection>>(
    context: &Context<'_, D>,
    repo: &str,
    record: &store::RunRecord,
    task: &FactoryTask,
    commit: &str,
    failures: &[FactoryCheck],
    sanitizer: &Sanitizer,
) -> Result<Outcome, FactoryError> {
    let packet = remediation_packet(task, commit, failures, sanitizer)?;
    let now = (context.clock)();
    let db = (context.lock)();
    audit_failures(&db, repo, record, task, commit, failures, sanitizer, now)?;
    store::set_remediation(&db, &task.id, Some(&packet))?;
    store::set_verify_after(&db, &task.id, None)?;
    match store::transition_task(&db, context.scope, &task.id, TaskState::Running, context.caller, now) {
        Ok(_) => {
            drop(db);
            (context.log)(&format!("{} check(s) failed: sent back to the builder with a remediation packet.", failures.len()));
            Ok(Outcome::Rework)
        }
        Err(FactoryError::Rejected(Rejection::AttemptsExhausted { .. })) => {
            store::transition_task(&db, context.scope, &task.id, TaskState::Failed, context.caller, now)?;
            let tx = store::begin(&db)?;
            let card = NewDecision {
                task_id: Some(task.id.clone()),
                kind: CARD_VERIFICATION_FAILED.into(),
                question: format!("Task {} failed verification on its last attempt ({} check(s) failed). Retry it, or cancel it?", task.key, failures.len()),
                options: vec!["retry".into(), "cancel".into()],
                recommended: None,
                required_role: None,
                required_approvers: Vec::new(),
                codeowners: Vec::new(),
            };
            store::open_card_in(&tx, record, &Actor::System(ACTOR.into()).label(), &card, now)?;
            tx.commit()?;
            drop(db);
            (context.log)("Verification failed on the last attempt.");
            Ok(Outcome::Failed)
        }
        Err(error) => Err(error),
    }
}

/// The failed checks, audited: what a lesson cites as its evidence. Said
/// the way the remediation packet says them: a holdout only by its
/// symptom, every text through the sanitizer.
#[allow(clippy::too_many_arguments)]
fn audit_failures(
    db: &Connection,
    repo: &str,
    record: &store::RunRecord,
    task: &FactoryTask,
    commit: &str,
    failures: &[FactoryCheck],
    sanitizer: &Sanitizer,
    now: DateTime<Utc>,
) -> Result<(), FactoryError> {
    let clean = |text: &str| sanitizer.clean(text).0;
    let failed: Vec<serde_json::Value> = failures
        .iter()
        .map(|check| {
            let holdout = check.kind == FactoryCheckKind::Holdout;
            json!({"checkId": check.id, "dimension": check.dimension, "name": if holdout { "holdout".to_owned() } else { clean(&check.name) }, "kind": check.kind, "summary": clean(&check.summary)})
        })
        .collect();
    let payload = json!({"repo": repo, "commitSha": commit, "failures": failed});
    if sanitizer.leaks(&payload.to_string()) {
        return Err(FactoryError::Invalid("The failure record would reveal a holdout.".into()));
    }
    let tx = store::begin(db)?;
    store::append_audit_event(&tx, &record.scope(), Some(&record.run.id), Some(&task.id), &Actor::System(ACTOR.into()).label(), "verification_failed", &payload, now)?;
    tx.commit()?;
    Ok(())
}

fn refuse_cross_family<D: Deref<Target = Connection>>(context: &Context<'_, D>, record: &store::RunRecord, task: &FactoryTask, reason: &str) -> Result<(), FactoryError> {
    let now = (context.clock)();
    let db = (context.lock)();
    let tx = store::begin(&db)?;
    store::append_audit_event(&tx, &record.scope(), Some(&record.run.id), Some(&task.id), &Actor::System(ACTOR.into()).label(), "verification_refused", &json!({"reason": reason, "code": "cross_family_required"}), now)?;
    let card = NewDecision {
        task_id: Some(task.id.clone()),
        kind: CARD_CROSS_FAMILY.into(),
        question: format!("{reason} Pick a verifier model from another family in model setup, then retry."),
        options: vec!["retry".into()],
        recommended: Some("retry".into()),
        required_role: None,
        required_approvers: Vec::new(),
        codeowners: Vec::new(),
    };
    store::open_card_in(&tx, record, &Actor::System(ACTOR.into()).label(), &card, now)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
#[path = "verify_tests.rs"]
pub(crate) mod tests;
