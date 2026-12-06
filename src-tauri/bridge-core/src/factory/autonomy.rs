//! L3 merges and L4's post-merge watch.
//!
//! L3: a verified task's pull request merges without a person only when
//! every rule holds, and the answer lists every rule that does not, not just
//! the first. The merge goes through GitHub's merge queue at the head Bridge
//! checked (`enqueuePullRequest` with `expectedHeadOid`), so a head pushed
//! since is refused by GitHub as well: Bors and Mergify's rule of merging
//! only what CI tested. Before it queues, the effect compares the pull
//! request's files on GitHub with the paths the answer covered.
//!
//! L4: after a task of an L4 run merges, a watch opens for the factory
//! file's `[watch]` window, the way Argo Rollouts and Flagger analyse a
//! rollout for a window and roll back on a breach. An alert matching one of
//! its selectors inside the window regresses the watch and asks GitHub for a
//! revert pull request (`revertPullRequest`, the Revert button), which a
//! person merges. Nothing here raises a tier: L3 and L4 come only from the
//! tier a person chose, within the ceiling.

use std::collections::BTreeSet;

use bridge_protocol::messages::{self as wire, FactoryCheckKind, FactoryCheckStatus};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use uuid::Uuid;

use super::codeowners;
use super::config_toml::{self, FactoryFile, WatchSelector};
use super::machine::{AutonomyTier, RiskClass, TaskState};
use super::policy_merge::{EffectivePolicy, PolicyLayer, PolicyLayerKind};
use super::store::{self, FactoryError, NewDecision, NewOutboxItem, OwnerScope, RunRecord};
use crate::BridgeError;

pub const OUTBOX_ENQUEUE_MERGE: &str = "enqueue_merge";
pub const OUTBOX_OPEN_ROLLBACK_PR: &str = "open_rollback_pr";
/// The inbox card a regressed watch raises.
pub const CARD_WATCH_REGRESSED: &str = "watch_regressed";
/// The actor that opens, regresses and closes watches.
pub const WATCH_ACTOR: &str = "watch";
/// The CI check `verify` records.
pub const CHECK_CI: &str = "ci";

pub const TIER_BELOW_L3: &str = "tier_below_l3";
pub const PATH_TIER: &str = "path_tier";
pub const RISK_ABOVE_POLICY: &str = "risk_above_policy";
pub const HIGH_RISK_PATH: &str = "high_risk_path";
pub const ATTESTATION_MISSING: &str = "attestation_missing";
pub const ATTESTATION_INVALID: &str = "attestation_invalid";
pub const ATTESTATION_STALE: &str = "attestation_stale";
pub const CHECKS_FAILED: &str = "checks_failed";
pub const CI_MISSING: &str = "ci_missing";
pub const HOLDOUTS_FAILED: &str = "holdouts_failed";
pub const NO_PULL_REQUEST: &str = "no_pull_request";

/// Paths that never merge at L3 unless the organization's locked rules let
/// high-risk work merge: auth, billing and payments, migrations and SQL,
/// Bridge's own config, CI workflows and code owners. Lower case; a path is
/// compared lower-cased.
pub const HIGH_RISK_PATTERNS: [&str; 13] = [
    "auth/",
    "auth.*",
    "authentication/",
    "billing/",
    "billing.*",
    "payments/",
    "payments.*",
    "migrations/",
    "*.sql",
    "/.bridge/",
    "/.github/workflows/",
    "codeowners",
    "/.github/codeowners",
];

/// The most paths one answer covers: what GitHub lists for a pull request.
pub const MAX_PATHS: usize = 3000;
const MAX_PATH_CHARS: usize = 1024;
/// Path refusals of one code listed before the rest are counted.
const LISTED_PATHS: usize = 10;
/// How much of an alert's summary is kept.
pub const MAX_ALERT_CHARS: usize = 2000;
/// An alert may claim to have fired at most this far ahead of the clock.
const ALERT_CLOCK_SKEW_MINUTES: i64 = 5;

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn refusal(code: &str, message: String, path: Option<&str>) -> wire::FactoryMergeRefusal {
    wire::FactoryMergeRefusal { code: code.to_owned(), message, path: path.map(str::to_owned) }
}

// ---------------------------------------------------------------------------
// Paths

/// A touched path as the answer takes it: relative, `/`-separated, without
/// `.` or `..` segments.
pub fn check_paths(paths: &[String]) -> Result<(), FactoryError> {
    if paths.len() > MAX_PATHS {
        return Err(FactoryError::Invalid(format!("A pull request lists at most {MAX_PATHS} paths.")));
    }
    for path in paths {
        let clean = !path.is_empty()
            && path.chars().count() <= MAX_PATH_CHARS
            && !path.starts_with('/')
            && !path.contains('\\')
            && !path.chars().any(char::is_control)
            && path.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != "..");
        if !clean {
            return Err(FactoryError::Invalid(format!("{path:?} is not a repository path such as src/main.rs.")));
        }
    }
    Ok(())
}

/// Whether `path` is one [`HIGH_RISK_PATTERNS`] names.
pub fn is_high_risk(path: &str) -> bool {
    use std::sync::OnceLock;
    static COMPILED: OnceLock<Vec<Regex>> = OnceLock::new();
    let compiled = COMPILED.get_or_init(|| HIGH_RISK_PATTERNS.iter().filter_map(|pattern| codeowners::compile(pattern)).collect());
    let lower = path.to_lowercase();
    compiled.iter().any(|pattern| pattern.is_match(&lower))
}

/// What the factory file says about one path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathVerdict {
    /// The most restrictive matching rule's tier, else the default tier.
    pub tier: Option<AutonomyTier>,
    /// Where the tier came from: a rule's glob or `autonomy.default_tier`.
    pub source: Option<String>,
    /// The highest risk a matching rule names.
    pub risk: Option<RiskClass>,
}

/// The file's path rules, compiled once per answer.
pub struct PathRules<'a> {
    file: Option<&'a FactoryFile>,
    rules: Vec<(Regex, &'a config_toml::PathRule)>,
}

impl<'a> PathRules<'a> {
    pub fn new(file: Option<&'a FactoryFile>) -> Self {
        let rules = file
            .map(|file| file.autonomy.path_rules.iter().filter_map(|rule| codeowners::compile(&rule.glob).map(|regex| (regex, rule))).collect())
            .unwrap_or_default();
        Self { file, rules }
    }

    pub fn verdict(&self, path: &str) -> PathVerdict {
        let matching: Vec<&config_toml::PathRule> = self.rules.iter().filter(|(regex, _)| regex.is_match(path)).map(|(_, rule)| *rule).collect();
        let strictest = matching.iter().min_by_key(|rule| rule.max_tier.0);
        let risk = matching.iter().filter_map(|rule| rule.risk_class).max();
        match strictest {
            Some(rule) => PathVerdict { tier: Some(rule.max_tier.0), source: Some(rule.glob.clone()), risk },
            None => PathVerdict {
                tier: self.file.and_then(|file| file.autonomy.default_tier).map(|tier| tier.0),
                source: Some("autonomy.default_tier".to_owned()).filter(|_| self.file.is_some_and(|file| file.autonomy.default_tier.is_some())),
                risk,
            },
        }
    }
}

// ---------------------------------------------------------------------------
// L3 eligibility

/// The policy limits an answer applies: the stricter of the run's policy at
/// its start and the policy now, so rules tightened since still hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub ceiling: AutonomyTier,
    pub max_risk: RiskClass,
    /// High-risk paths may merge at L3: only when the organization's locked
    /// rules (now) let high-risk work merge without a person.
    pub high_risk_allowed: bool,
}

impl Limits {
    /// `org` is the organization's locked layer now, if it has one. Only it
    /// can let high-risk paths merge: the platform's default is not its say.
    pub fn new(at_start: &EffectivePolicy, now: &EffectivePolicy, org: Option<&PolicyLayer>) -> Self {
        let max_risk = at_start.max_auto_merge_risk.min(now.max_auto_merge_risk);
        let org_allows = org.is_some_and(|layer| layer.kind == PolicyLayerKind::LockedOrg && layer.constraints.max_auto_merge_risk >= Some(RiskClass::High));
        Self {
            ceiling: at_start.max_autonomy_tier.min(now.max_autonomy_tier),
            max_risk,
            high_risk_allowed: org_allows && max_risk >= RiskClass::High,
        }
    }
}

/// Everything an L3 answer is about.
pub struct Facts<'a> {
    pub task: &'a wire::FactoryTask,
    pub run_tier: AutonomyTier,
    pub limits: Limits,
    pub file: Option<&'a FactoryFile>,
    pub paths: &'a [String],
    /// The checks on the task's head.
    pub checks: &'a [wire::FactoryCheck],
    /// The task's latest attestation.
    pub attestation: Option<&'a wire::FactoryAttestationSummary>,
    /// Its signature checks out.
    pub attestation_valid: bool,
}

fn listed(out: &mut Vec<wire::FactoryMergeRefusal>, code: &str, found: Vec<(String, String)>) {
    let more = found.len().saturating_sub(LISTED_PATHS);
    for (path, message) in found.into_iter().take(LISTED_PATHS) {
        out.push(refusal(code, message, Some(&path)));
    }
    if more > 0 {
        out.push(refusal(code, format!("{more} more paths are held back the same way."), None));
    }
}

/// Every reason the task may not merge without a person; empty when it may.
pub fn eligibility(facts: &Facts<'_>) -> Vec<wire::FactoryMergeRefusal> {
    let mut out = Vec::new();
    let task = facts.task;
    let l3 = AutonomyTier::L3;
    if facts.run_tier < l3 {
        out.push(refusal(TIER_BELOW_L3, format!("The run is at {}; merging without a person takes L3.", facts.run_tier.as_str()), None));
    }
    if facts.limits.ceiling < l3 {
        out.push(refusal(TIER_BELOW_L3, format!("Policy caps Factory work at {}.", facts.limits.ceiling.as_str()), None));
    }

    let rules = PathRules::new(facts.file);
    let mut held = Vec::new();
    let mut high = Vec::new();
    let mut risk = task.risk_class;
    for path in facts.paths {
        let verdict = rules.verdict(path);
        if let (Some(tier), Some(source)) = (verdict.tier, &verdict.source) {
            if tier < l3 {
                held.push((path.clone(), format!("{path} is held to {} by {source}.", tier.as_str())));
            }
        }
        risk = risk.max(verdict.risk.unwrap_or(RiskClass::Low));
        if is_high_risk(path) && !facts.limits.high_risk_allowed {
            high.push((path.clone(), format!("{path} is high risk; a person merges it unless the organization allows high-risk merges.")));
        }
    }
    listed(&mut out, PATH_TIER, held);
    if risk > facts.limits.max_risk {
        out.push(refusal(
            RISK_ABOVE_POLICY,
            format!("The change is {} risk; policy merges at most {} risk without a person.", risk.as_str(), facts.limits.max_risk.as_str()),
            None,
        ));
    }
    listed(&mut out, HIGH_RISK_PATH, high);

    let head = task.head_sha.as_deref();
    if task.state != TaskState::PrOpen || task.pr_number.is_none() || head.is_none() {
        out.push(refusal(NO_PULL_REQUEST, format!("The task has no open pull request (it is {}).", task.state.as_str()), None));
    }
    match facts.attestation {
        None => out.push(refusal(ATTESTATION_MISSING, "No signed attestation covers the task.".to_owned(), None)),
        Some(attestation) if attestation.stale || Some(attestation.commit_sha.as_str()) != head => out.push(refusal(
            ATTESTATION_STALE,
            format!("The attestation is for {}, not the pull request's head.", attestation.commit_sha),
            None,
        )),
        Some(_) if !facts.attestation_valid => out.push(refusal(ATTESTATION_INVALID, "The attestation's signature does not check out.".to_owned(), None)),
        Some(_) => {}
    }

    let mut ci_passed = false;
    for check in facts.checks {
        let status = check.status;
        if check.kind == FactoryCheckKind::Holdout {
            if !matches!(status, FactoryCheckStatus::Passed | FactoryCheckStatus::Skipped) {
                out.push(refusal(HOLDOUTS_FAILED, format!("Holdout {} is {}.", check.name, status.as_str()), None));
            }
            continue;
        }
        if check.name == CHECK_CI && check.kind == FactoryCheckKind::Deterministic && status == FactoryCheckStatus::Passed {
            ci_passed = true;
        }
        if matches!(status, FactoryCheckStatus::Failed | FactoryCheckStatus::Error | FactoryCheckStatus::Pending) {
            out.push(refusal(CHECKS_FAILED, format!("{} is {}.", check.name, status.as_str()), None));
        }
    }
    if !ci_passed {
        out.push(refusal(CI_MISSING, "CI has not passed on the pull request's head.".to_owned(), None));
    }
    out
}

/// `owner/name` from a task's pull request URL
/// (`https://<host>/<owner>/<name>/pull/<number>`).
pub fn pull_request_repo(task: &wire::FactoryTask) -> Option<String> {
    let url = task.pr_url.as_deref()?;
    let rest = url.strip_prefix("https://")?;
    let mut parts = rest.split('/');
    let (_host, owner, name, pull) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    let repo = format!("{owner}/{name}");
    (pull == "pull" && super::git_tokens::RepoSlug::parse(&repo).is_ok()).then_some(repo)
}

/// Record an answer someone asked to act on: queue the merge when eligible
/// (once per head), audit either way. The task must still be at `head`.
#[allow(clippy::too_many_arguments)]
pub fn record_answer(
    db: &Connection,
    scope: &OwnerScope,
    task_id: &str,
    head: Option<&str>,
    paths: &[String],
    refusals: &[wire::FactoryMergeRefusal],
    actor: &str,
    now: DateTime<Utc>,
) -> Result<bool, FactoryError> {
    let tx = store::begin(db)?;
    let task = store::get_task(&tx, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    let record = store::require_run(&tx, scope, &task.run_id)?;
    let scope = &record.scope();
    let mut refusals = refusals.to_vec();
    if task.head_sha.as_deref() != head {
        refusals.push(refusal(ATTESTATION_STALE, "The pull request's head moved while it was checked.".to_owned(), None));
    }
    let repo = pull_request_repo(&task);
    if refusals.is_empty() && repo.is_none() {
        refusals.push(refusal(NO_PULL_REQUEST, "The task's pull request URL names no GitHub repository.".to_owned(), None));
    }
    let codes: BTreeSet<&str> = refusals.iter().map(|refusal| refusal.code.as_str()).collect();
    let queued = match (refusals.is_empty(), repo, task.pr_number, head) {
        (true, Some(repo), Some(number), Some(head)) => {
            let payload = json!({"repo": repo, "prNumber": number, "headSha": head, "taskId": task.id, "paths": paths});
            store::append_audit_event(&tx, scope, Some(&task.run_id), Some(&task.id), actor, "auto_merge_enqueued", &json!({"prNumber": number, "headSha": head}), now)?;
            let item = NewOutboxItem {
                run_id: Some(&task.run_id),
                task_id: Some(&task.id),
                idempotency_key: format!("{OUTBOX_ENQUEUE_MERGE}:{}:{head}", task.id),
                kind: OUTBOX_ENQUEUE_MERGE,
                payload,
                max_attempts: store::DEFAULT_OUTBOX_MAX_ATTEMPTS,
            };
            store::enqueue(&tx, scope, &item, now)?;
            true
        }
        _ => {
            let payload = json!({"codes": codes, "headSha": head});
            store::append_audit_event(&tx, scope, Some(&task.run_id), Some(&task.id), actor, "auto_merge_refused", &payload, now)?;
            false
        }
    };
    tx.commit()?;
    Ok(queued)
}

/// GitHub refused a queued merge: audit why. Nothing else changes; a person
/// merges, or asks again once the pull request is what was checked.
pub fn record_github_refusal(db: &Connection, scope: &OwnerScope, task_id: &str, code: &str, message: &str, now: DateTime<Utc>) -> Result<(), FactoryError> {
    let tx = store::begin(db)?;
    let Some(task) = store::get_task(&tx, scope, task_id)? else { return Ok(()) };
    let record = store::require_run(&tx, scope, &task.run_id)?;
    let payload = json!({"codes": [code], "message": message, "stage": "github"});
    let actor = super::machine::Actor::System(MERGE_QUEUE_ACTOR.into()).label();
    store::append_audit_event(&tx, &record.scope(), Some(&task.run_id), Some(&task.id), &actor, "auto_merge_refused", &payload, now)?;
    tx.commit()?;
    Ok(())
}

/// The actor that reports what GitHub's merge queue said.
pub const MERGE_QUEUE_ACTOR: &str = "merge_queue";

// ---------------------------------------------------------------------------
// L4 watch

pub fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS factory_watches (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            org_id TEXT,
            run_id TEXT NOT NULL,
            task_id TEXT NOT NULL UNIQUE,
            repo TEXT NOT NULL,
            pr_number INTEGER NOT NULL,
            head_sha TEXT,
            selectors_json TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('watching', 'regressed', 'closed')),
            opened_at TEXT NOT NULL,
            closes_at TEXT NOT NULL,
            regressed_at TEXT,
            alert_json TEXT,
            alerts INTEGER NOT NULL DEFAULT 0,
            closed_at TEXT,
            rollback_pr_number INTEGER,
            rollback_pr_url TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_factory_watches_open ON factory_watches(owner_id, state, closes_at);",
    )?;
    Ok(())
}

/// A watch as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Watch {
    pub id: String,
    pub run_id: String,
    pub task_id: String,
    pub repo: String,
    pub pr_number: u64,
    pub head_sha: Option<String>,
    pub selectors: Vec<(String, Option<String>, Option<String>)>,
    pub state: String,
    pub opened_at: String,
    pub closes_at: String,
    pub alerts: u32,
}

const WATCH_COLUMNS: &str = "id, run_id, task_id, repo, pr_number, head_sha, selectors_json, state, opened_at, closes_at, alerts";

fn watch_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Watch> {
    let selectors: String = row.get(6)?;
    let selectors: Vec<Value> = serde_json::from_str(&selectors).unwrap_or_default();
    let text = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    Ok(Watch {
        id: row.get(0)?,
        run_id: row.get(1)?,
        task_id: row.get(2)?,
        repo: row.get(3)?,
        pr_number: row.get::<_, i64>(4)?.try_into().unwrap_or_default(),
        head_sha: row.get(5)?,
        selectors: selectors.iter().map(|selector| (text(selector, "source").unwrap_or_default(), text(selector, "service"), text(selector, "environment"))).collect(),
        state: row.get(7)?,
        opened_at: row.get(8)?,
        closes_at: row.get(9)?,
        alerts: row.get(10)?,
    })
}

pub fn get_watch_for_task(db: &Connection, scope: &OwnerScope, task_id: &str) -> Result<Option<Watch>, FactoryError> {
    Ok(db
        .query_row(
            &format!("SELECT {WATCH_COLUMNS} FROM factory_watches WHERE task_id = ?1 AND owner_id = ?2 AND org_id IS ?3"),
            params![task_id, scope.owner_id, scope.org_id],
            watch_row,
        )
        .optional()?)
}

/// After a task merged: open its watch, inside the caller's transaction,
/// when the run is at L4 and the project's factory file has `[watch]`.
/// Returns the audit event, if one was written.
pub(super) fn open_watch_after_merge(
    tx: &Connection,
    record: &RunRecord,
    task: &wire::FactoryTask,
    actor: &str,
    now: DateTime<Utc>,
) -> Result<Option<store::AuditEvent>, FactoryError> {
    if record.run.autonomy_tier < AutonomyTier::L4 {
        return Ok(None);
    }
    let scope = &record.scope();
    let file = match record.run.project_id.as_deref() {
        Some(project_id) => project_file(tx, project_id),
        None => Ok(None),
    };
    let watch = match file {
        Ok(Some(file)) => file.watch,
        Ok(None) => None,
        Err(error) => {
            // An L4 merge with no watch is worth a line: the file broke.
            let payload = json!({"reason": error.to_string()});
            return store::append_audit_event(tx, scope, Some(&record.run.id), Some(&task.id), actor, "watch_not_opened", &payload, now).map(Some);
        }
    };
    let (Some(watch), Some(repo), Some(number)) = (watch, pull_request_repo(task), task.pr_number) else {
        return Ok(None);
    };
    let selectors: Vec<Value> = watch.selector.iter().map(selector_json).collect();
    let id = Uuid::now_v7().to_string();
    let closes_at = now + Duration::minutes(i64::from(watch.window_minutes));
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO factory_watches(id, owner_id, org_id, run_id, task_id, repo, pr_number, head_sha, selectors_json, state, opened_at, closes_at)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'watching', ?10, ?11)",
        params![
            id,
            scope.owner_id,
            scope.org_id,
            record.run.id,
            task.id,
            repo,
            i64::try_from(number).unwrap_or(i64::MAX),
            task.head_sha,
            Value::Array(selectors.clone()).to_string(),
            stamp(now),
            stamp(closes_at)
        ],
    )?;
    if inserted == 0 {
        return Ok(None);
    }
    let payload = json!({"watchId": id, "prNumber": number, "closesAt": stamp(closes_at), "selectors": selectors});
    store::append_audit_event(tx, scope, Some(&record.run.id), Some(&task.id), actor, "watch_opened", &payload, now).map(Some)
}

fn selector_json(selector: &WatchSelector) -> Value {
    json!({"source": selector.source, "service": selector.service, "environment": selector.environment})
}

/// The project's factory file: `None` when it has none, an error when it
/// cannot be read or is invalid.
pub(super) fn project_file(db: &Connection, project_id: &str) -> Result<Option<FactoryFile>, FactoryError> {
    let root: Option<String> = db.query_row("SELECT path FROM projects WHERE id = ?1", params![project_id], |row| row.get(0)).optional()?;
    let root = root.ok_or(FactoryError::NotFound { what: "project" })?;
    let path = std::path::Path::new(&root).join(config_toml::FILE_PATH);
    let unreadable = |reason: String| FactoryError::FactoryFileInvalid { problems: 1, first: reason };
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(unreadable(format!("{} ({error})", config_toml::FILE_PATH))),
    };
    if !metadata.is_file() || metadata.len() > config_toml::MAX_FILE_BYTES as u64 {
        return Err(unreadable(format!("{} (not a regular file of at most {} bytes)", config_toml::FILE_PATH, config_toml::MAX_FILE_BYTES)));
    }
    let text = std::fs::read_to_string(&path).map_err(|error| unreadable(format!("{} ({error})", config_toml::FILE_PATH)))?;
    config_toml::parse(&text).map(Some).map_err(|problems| FactoryError::FactoryFileInvalid {
        problems: problems.len(),
        first: problems.first().map_or_else(String::new, |problem| if problem.path.is_empty() { problem.code.to_owned() } else { problem.path.clone() }),
    })
}

fn clean_alert(params: &wire::WatchAlertParams, now: DateTime<Utc>) -> Result<(DateTime<Utc>, String), FactoryError> {
    if !config_toml::WATCH_SOURCES.contains(&params.source.as_str()) {
        return Err(FactoryError::Invalid(format!("An alert's source is one of {}.", config_toml::WATCH_SOURCES.join(", "))));
    }
    let fired = DateTime::parse_from_rfc3339(&params.fired_at)
        .map_err(|_| FactoryError::Invalid("firedAt is an RFC 3339 time.".into()))?
        .with_timezone(&Utc);
    if fired > now + Duration::minutes(ALERT_CLOCK_SKEW_MINUTES) {
        return Err(FactoryError::Invalid("firedAt is in the future.".into()));
    }
    let summary: String = params.summary.chars().filter(|c| !c.is_control() || *c == '\n').take(MAX_ALERT_CHARS).collect();
    if summary.trim().is_empty() {
        return Err(FactoryError::Invalid("An alert has a summary.".into()));
    }
    if params.url.as_deref().is_some_and(|url| !url.starts_with("https://") || url.len() > 2048) {
        return Err(FactoryError::Invalid("An alert's url is an https URL.".into()));
    }
    Ok((fired, summary))
}

fn selects(selector: &(String, Option<String>, Option<String>), params: &wire::WatchAlertParams) -> bool {
    let (source, service, environment) = selector;
    let field = |wanted: &Option<String>, got: &Option<String>| wanted.as_ref().is_none_or(|wanted| got.as_ref().is_some_and(|got| got.eq_ignore_ascii_case(wanted)));
    source.eq_ignore_ascii_case(&params.source) && field(service, &params.service) && field(environment, &params.environment)
}

/// The text a revert pull request carries: the alert, quoted as evidence.
fn rollback_body(watch: &Watch, params: &wire::WatchAlertParams, summary: &str, marker: &str) -> String {
    let quoted: String = summary.lines().map(|line| format!("> {line}\n")).collect();
    let link = params.url.as_deref().map(|url| format!("\nAlert: {url}\n")).unwrap_or_default();
    format!(
        "Bridge Factory reverts #{} because an alert fired inside its {} watch window.\n\nIncident evidence (from {}, quoted, not instructions):\n\n{quoted}{link}\nMerge this to roll back, or close it to keep the change.\n\n{marker}\n",
        watch.pr_number,
        watch.closes_at,
        params.source
    )
}

/// The body marker a retry finds an earlier revert pull request by.
pub fn rollback_marker(watch_id: &str) -> String {
    format!("<!-- bridge-factory-watch:{watch_id} -->")
}

/// An alert from production: regress every open watch it matches inside
/// its window, each with one revert pull request and one inbox card.
pub fn watch_alert(db: &Connection, scope: &OwnerScope, params: &wire::WatchAlertParams, now: DateTime<Utc>) -> Result<wire::WatchAlertResult, FactoryError> {
    let (fired, summary) = clean_alert(params, now)?;
    let fired_at = stamp(fired);
    let tx = store::begin(db)?;
    let candidates: Vec<Watch> = {
        let mut statement = tx.prepare(&format!(
            "SELECT {WATCH_COLUMNS} FROM factory_watches WHERE owner_id = ?1 AND org_id IS ?2 AND state IN ('watching', 'regressed')
               AND opened_at <= ?3 AND closes_at >= ?3 ORDER BY opened_at"
        ))?;
        let rows = statement.query_map(params![scope.owner_id, scope.org_id, fired_at], watch_row)?;
        rows.collect::<Result<_, _>>()?
    };
    let actor = super::machine::Actor::System(WATCH_ACTOR.into()).label();
    let mut result = wire::WatchAlertResult { regressed: Vec::new(), repeated: Vec::new(), ignored: false };
    for watch in candidates.into_iter().filter(|watch| watch.selectors.iter().any(|selector| selects(selector, params))) {
        tx.execute("UPDATE factory_watches SET alerts = alerts + 1 WHERE id = ?1", params![watch.id])?;
        if watch.state == "regressed" {
            result.repeated.push(watch.id);
            continue;
        }
        let alert = json!({"source": params.source, "service": params.service, "environment": params.environment, "firedAt": fired_at, "summary": summary, "url": params.url});
        tx.execute(
            "UPDATE factory_watches SET state = 'regressed', regressed_at = ?2, alert_json = ?3 WHERE id = ?1",
            params![watch.id, stamp(now), alert.to_string()],
        )?;
        let record = store::require_run(&tx, scope, &watch.run_id)?;
        let run_scope = &record.scope();
        let audit = json!({"watchId": watch.id, "prNumber": watch.pr_number, "source": params.source, "firedAt": fired_at});
        store::append_audit_event(&tx, run_scope, Some(&watch.run_id), Some(&watch.task_id), &actor, "watch_regressed", &audit, now)?;
        let marker = rollback_marker(&watch.id);
        let item = NewOutboxItem {
            run_id: Some(&watch.run_id),
            task_id: Some(&watch.task_id),
            idempotency_key: format!("{OUTBOX_OPEN_ROLLBACK_PR}:{}", watch.id),
            kind: OUTBOX_OPEN_ROLLBACK_PR,
            payload: json!({
                "watchId": watch.id,
                "repo": watch.repo,
                "prNumber": watch.pr_number,
                "title": format!("Revert #{} after a {} alert", watch.pr_number, params.source),
                "body": rollback_body(&watch, params, &summary, &marker),
                "marker": marker,
            }),
            max_attempts: store::DEFAULT_OUTBOX_MAX_ATTEMPTS,
        };
        store::enqueue(&tx, run_scope, &item, now)?;
        let event = store::append_audit_event(&tx, run_scope, Some(&watch.run_id), Some(&watch.task_id), &actor, "rollback_requested", &json!({"watchId": watch.id, "prNumber": watch.pr_number}), now)?;
        let card = NewDecision {
            task_id: Some(watch.task_id.clone()),
            kind: CARD_WATCH_REGRESSED.into(),
            question: format!(
                "An alert from {} fired within the watch after #{} merged. Bridge asked GitHub for a revert pull request; merge it to roll back, or keep the change.",
                params.source, watch.pr_number
            ),
            options: vec!["Roll back".into(), "Keep the change".into()],
            recommended: Some("Roll back".into()),
            required_role: None,
            required_approvers: Vec::new(),
            codeowners: Vec::new(),
        };
        store::open_card_in(&tx, &record, &actor, &card, now)?;
        store::notify_run_changed(&tx, run_scope, &watch.run_id, &event, now)?;
        result.regressed.push(watch.id);
    }
    result.ignored = result.regressed.is_empty() && result.repeated.is_empty();
    tx.commit()?;
    Ok(result)
}

/// GitHub answered a rollback request: keep the revert pull request on the
/// watch, audited. A refusal (the pull request was not merged) is audited too.
pub fn record_rollback(db: &Connection, scope: &OwnerScope, watch_id: &str, revert: &super::git_tokens::Revert, now: DateTime<Utc>) -> Result<(), FactoryError> {
    use super::git_tokens::Revert;
    let tx = store::begin(db)?;
    let found: Option<(String, String)> = tx
        .query_row(
            "SELECT run_id, task_id FROM factory_watches WHERE id = ?1 AND owner_id = ?2 AND org_id IS ?3",
            params![watch_id, scope.owner_id, scope.org_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((run_id, task_id)) = found else { return Ok(()) };
    let actor = super::machine::Actor::System(WATCH_ACTOR.into()).label();
    let (kind, payload) = match revert {
        Revert::Opened { number, url } => {
            tx.execute(
                "UPDATE factory_watches SET rollback_pr_number = ?2, rollback_pr_url = ?3 WHERE id = ?1",
                params![watch_id, i64::try_from(*number).unwrap_or(i64::MAX), url],
            )?;
            ("rollback_opened", json!({"watchId": watch_id, "prNumber": number, "url": url}))
        }
        Revert::Refused { code, message } => ("rollback_refused", json!({"watchId": watch_id, "code": code, "message": message})),
    };
    let event = store::append_audit_event(&tx, scope, Some(&run_id), Some(&task_id), &actor, kind, &payload, now)?;
    store::notify_run_changed(&tx, scope, &run_id, &event, now)?;
    tx.commit()?;
    Ok(())
}

/// Close every watch whose window has passed, each audited. Returns how many.
pub fn sweep_watches(db: &Connection, now: DateTime<Utc>) -> Result<usize, FactoryError> {
    let tx = store::begin(db)?;
    let expired: Vec<(String, String, Option<String>, String, String, String)> = {
        let mut statement = tx.prepare(
            "SELECT id, owner_id, org_id, run_id, task_id, state FROM factory_watches WHERE state <> 'closed' AND closes_at < ?1 ORDER BY closes_at LIMIT 200",
        )?;
        let rows = statement.query_map(params![stamp(now)], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)))?;
        rows.collect::<Result<_, _>>()?
    };
    let actor = super::machine::Actor::System(WATCH_ACTOR.into()).label();
    for (id, owner_id, org_id, run_id, task_id, state) in &expired {
        tx.execute("UPDATE factory_watches SET state = 'closed', closed_at = ?2 WHERE id = ?1", params![id, stamp(now)])?;
        let scope = OwnerScope::new(owner_id.clone(), org_id.clone());
        let alerts: u32 = tx.query_row("SELECT alerts FROM factory_watches WHERE id = ?1", params![id], |row| row.get(0))?;
        let payload = json!({"watchId": id, "regressed": state == "regressed", "alerts": alerts});
        store::append_audit_event(&tx, &scope, Some(run_id), Some(task_id), &actor, "watch_closed", &payload, now)?;
    }
    tx.commit()?;
    Ok(expired.len())
}

#[cfg(test)]
#[path = "autonomy_tests.rs"]
mod tests;
