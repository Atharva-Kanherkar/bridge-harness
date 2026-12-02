use crate::{
    delegation::{DelegationRequest, TestStatus, WorkerResult, WorkerResultStatus},
    store, BridgeError,
};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::PoisonError;
use uuid::Uuid;

mod repository_stamp;
pub(crate) use repository_stamp::{measure_repository, repository_stamp};

pub const COMPLETION_SCHEMA_VERSION: u32 = 1;

/// Deterministic checks Bridge itself runs, in the attempt's repository.
pub const SHELL_EXECUTOR: &str = "bridge.shell";
/// Semantic checks a verification worker settles.
pub const WORKER_EXECUTOR: &str = "bridge.worker";
/// Evidence derived from a verification worker's typed result. Never sufficient
/// for a planned `bridge.shell` check: the digest only proves which JSON arrived.
pub const WORKER_RESULT_EXECUTOR: &str = "bridge.worker_result";
/// Verdicts Bridge records about its own machinery (gate errors, deadlines).
pub const SYSTEM_EXECUTOR: &str = "bridge.system";
const UNAVAILABLE_REPOSITORY: &str = "unavailable";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskTier {
    Low,
    Medium,
    High,
}

impl RiskTier {
    fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

/// Path/content tokens that mark a change `RiskTier::High` regardless of
/// anything else. Shared between the deterministic-check planner (aggregate
/// risk over a whole change) and per-file importance scoring.
const HIGH_RISK_TOKENS: &[&str] = &[
    "auth",
    "secret",
    "credential",
    "migration",
    "migrations",
    "policy",
    "adapter",
    "adapters",
];
const HIGH_RISK_FILENAMES: &[&str] = &[
    "store.rs",
    "worker_lifecycle.rs",
    "session_supervisor.rs",
    "learning_router.rs",
];
/// Extensions/paths whose presence marks a change user-facing (`RiskTier::Medium`
/// absent a High signal).
const USER_FACING_PATH_NEEDLES: &[&str] = &[".tsx", ".jsx", "src/components", "src/app"];

fn path_is_high_risk(lower_path: &str) -> bool {
    HIGH_RISK_FILENAMES.iter().any(|name| lower_path.ends_with(name))
        || lower_path
            .split(|character: char| !character.is_ascii_alphanumeric())
            .any(|token| HIGH_RISK_TOKENS.contains(&token))
}

fn path_is_user_facing(lower_path: &str) -> bool {
    USER_FACING_PATH_NEEDLES
        .iter()
        .any(|needle| lower_path.contains(needle))
}

/// A single file's importance, using the same signals `plan()` weighs in
/// aggregate: known high-risk tokens/filenames, then user-facing surface.
/// Unlike `plan()`, a lone file is never promoted to `Medium` just for being
/// one of many changed paths.
pub fn risk_tier_for_path(path: &str) -> RiskTier {
    let lower = path.to_ascii_lowercase();
    if path_is_high_risk(&lower) {
        RiskTier::High
    } else if path_is_user_facing(&lower) {
        RiskTier::Medium
    } else {
        RiskTier::Low
    }
}

/// Lockfiles, generated output, and vendored trees carry little review signal
/// even when they change substantially — they should be visible, never hidden
/// silently, but collapsed out of the way by default.
pub fn is_low_signal_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    const SUFFIXES: &[&str] = &[".lock", "lock.json", "lock.yaml"];
    const DIRECTORIES: &[&str] = &[
        "generated",
        "vendor",
        "vendored",
        "node_modules",
        "dist",
        "build",
    ];
    SUFFIXES.iter().any(|suffix| lower.ends_with(suffix))
        || lower
            .rsplit('/')
            .skip(1)
            .any(|directory| DIRECTORIES.contains(&directory))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvalKind {
    Deterministic,
    Scrutiny,
    UserTesting,
}

impl EvalKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Deterministic => "deterministic",
            Self::Scrutiny => "scrutiny",
            Self::UserTesting => "user_testing",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckStatus {
    Pending,
    Running,
    Passed,
    Failed,
    Skipped,
    Blocked,
    Stale,
}

impl CheckStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Passed => "passed",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
            Self::Blocked => "blocked",
            Self::Stale => "stale",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompletionVerdict {
    Verifying,
    ChangesRequested,
    Verified,
    Waived,
    Failed,
    Superseded,
}

impl CompletionVerdict {
    fn as_str(self) -> &'static str {
        match self {
            Self::Verifying => "verifying",
            Self::ChangesRequested => "changes_requested",
            Self::Verified => "verified",
            Self::Waived => "waived",
            Self::Failed => "failed",
            Self::Superseded => "superseded",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryStamp {
    pub head: String,
    pub dirty_digest: String,
}

impl RepositoryStamp {
    pub fn validate(&self) -> Result<(), BridgeError> {
        if self.head.trim().is_empty() || self.dirty_digest.trim().is_empty() {
            return Err(BridgeError::Invalid(
                "completion evidence requires repository HEAD and dirty digest".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionContract {
    pub id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub schema_version: u32,
    pub acceptance_criteria: Vec<String>,
    pub markdown_projection: Option<String>,
    pub markdown_committed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifierManifest {
    pub id: String,
    pub kind: EvalKind,
    #[serde(default)]
    pub triggers: Vec<String>,
    #[serde(default)]
    pub required_capabilities: Vec<String>,
    pub different_model_family: bool,
    pub checks: Vec<String>,
    #[serde(default)]
    pub evidence_required: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifierCandidate {
    pub manifest: VerifierManifest,
    pub eligible: bool,
    pub exclusion_reasons: Vec<String>,
}

impl VerifierManifest {
    pub fn validate(&self) -> Result<(), BridgeError> {
        if self.id.trim().is_empty() || self.checks.is_empty() {
            return Err(BridgeError::Invalid(
                "verifier manifest requires an id and at least one check".into(),
            ));
        }
        if self.kind == EvalKind::Deterministic && self.different_model_family {
            return Err(BridgeError::Invalid(
                "deterministic verifier manifests cannot require a model family".into(),
            ));
        }
        for value in self
            .triggers
            .iter()
            .chain(&self.required_capabilities)
            .chain(&self.checks)
            .chain(&self.evidence_required)
        {
            if value.trim().is_empty() {
                return Err(BridgeError::Invalid(
                    "verifier manifest values cannot be empty".into(),
                ));
            }
        }
        Ok(())
    }

    pub fn eligible(
        &self,
        implementer_family: Option<&str>,
        verifier_family: Option<&str>,
        available_capabilities: &HashSet<String>,
    ) -> Result<(), String> {
        let missing = self
            .required_capabilities
            .iter()
            .filter(|capability| !available_capabilities.contains(capability.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        if !missing.is_empty() {
            return Err(format!(
                "missing verifier capabilities: {}",
                missing.join(", ")
            ));
        }
        if self.different_model_family {
            let implementer = implementer_family.filter(|value| !value.trim().is_empty());
            let verifier = verifier_family.filter(|value| !value.trim().is_empty());
            if implementer.is_none() || verifier.is_none() || implementer == verifier {
                return Err(
                    "verifier must use a different model family from the implementer".into(),
                );
            }
        }
        Ok(())
    }
}

pub fn register_verifier_manifest(
    db: &Connection,
    source: &str,
    manifest: &VerifierManifest,
) -> Result<(), BridgeError> {
    manifest.validate()?;
    if source.trim().is_empty() {
        return Err(BridgeError::Invalid(
            "verifier manifest source cannot be empty".into(),
        ));
    }
    db.execute(
        "INSERT INTO verifier_manifests(id,source,schema_version,manifest,enabled,updated_at) VALUES(?1,?2,?3,?4,1,?5)
         ON CONFLICT(id) DO UPDATE SET source=excluded.source,schema_version=excluded.schema_version,manifest=excluded.manifest,updated_at=excluded.updated_at",
        params![manifest.id, source.trim(), COMPLETION_SCHEMA_VERSION, serde_json::to_string(manifest).map_err(|error| BridgeError::Invalid(error.to_string()))?, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

pub fn verifier_candidates(
    db: &Connection,
    change_labels: &[String],
    available_capabilities: &HashSet<String>,
) -> Result<Vec<VerifierCandidate>, BridgeError> {
    let labels = change_labels
        .iter()
        .map(|label| label.to_ascii_lowercase())
        .collect::<HashSet<_>>();
    let mut statement =
        db.prepare("SELECT manifest FROM verifier_manifests WHERE enabled=1 ORDER BY id")?;
    let manifests = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    manifests
        .into_iter()
        .map(|serialized| {
            let manifest: VerifierManifest =
                serde_json::from_str(&serialized).map_err(|error| {
                    BridgeError::Invalid(format!("stored verifier manifest is malformed: {error}"))
                })?;
            manifest.validate()?;
            let mut exclusion_reasons = Vec::new();
            if !manifest.triggers.is_empty()
                && !manifest
                    .triggers
                    .iter()
                    .any(|trigger| labels.contains(&trigger.to_ascii_lowercase()))
            {
                exclusion_reasons.push("change triggers do not match".into());
            }
            let missing = manifest
                .required_capabilities
                .iter()
                .filter(|capability| !available_capabilities.contains(capability.as_str()))
                .cloned()
                .collect::<Vec<_>>();
            if !missing.is_empty() {
                exclusion_reasons.push(format!("missing capabilities: {}", missing.join(", ")));
            }
            Ok(VerifierCandidate {
                eligible: exclusion_reasons.is_empty(),
                manifest,
                exclusion_reasons,
            })
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalCheck {
    pub id: String,
    pub label: String,
    pub kind: EvalKind,
    pub required: bool,
    pub executor: String,
    pub command: Option<String>,
    pub required_capabilities: Vec<String>,
    pub different_model_family: bool,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalPlan {
    pub id: String,
    pub contract_id: String,
    pub schema_version: u32,
    pub risk: RiskTier,
    pub checks: Vec<EvalCheck>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanInput {
    pub contract_id: String,
    pub acceptance_criteria: Vec<String>,
    pub changed_paths: Vec<String>,
    pub repository_commands: Vec<String>,
    /// The exact checkout the proof will run in. Manifest and package-script
    /// discovery reads this tree instead of assuming one repository layout.
    pub repository_root: Option<std::path::PathBuf>,
}

/// The file-name extensions the planner actually treats as code. Matching the
/// suffix, not a substring, is what keeps `.json` out of the JavaScript family.
fn has_extension(path: &str, extension: &str) -> bool {
    Path::new(path)
        .extension()
        .is_some_and(|actual| actual.eq_ignore_ascii_case(extension))
}

fn file_name_is(path: &str, name: &str) -> bool {
    Path::new(path)
        .file_name()
        .is_some_and(|actual| actual.eq_ignore_ascii_case(name))
}

fn is_rust_source(path: &str) -> bool {
    has_extension(path, "rs") || file_name_is(path, "Cargo.toml")
}

fn is_javascript_source(path: &str) -> bool {
    ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"]
        .iter()
        .any(|extension| has_extension(path, extension))
        || file_name_is(path, "package.json")
}

/// A changed path as a repository-relative candidate, or `None` when it points
/// outside the root. The planner never walks to a manifest a worker named with
/// `..` or an absolute path.
fn repository_relative(root: &Path, path: &str) -> Option<std::path::PathBuf> {
    let candidate = Path::new(path);
    let relative = candidate
        .strip_prefix(root)
        .map(Path::to_path_buf)
        .unwrap_or_else(|_| candidate.to_path_buf());
    if relative.is_absolute()
        || relative
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return None;
    }
    Some(relative)
}

/// The nearest manifest of `name` at or above each changed path, inside `root`.
fn discover_manifest(
    root: &Path,
    changed_paths: &[String],
    name: &str,
) -> Option<std::path::PathBuf> {
    for changed in changed_paths {
        let Some(relative) = repository_relative(root, changed) else {
            continue;
        };
        let mut directory = relative.parent().map(Path::to_path_buf).unwrap_or_default();
        loop {
            let candidate = root.join(&directory).join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
            if directory.as_os_str().is_empty() {
                break;
            }
            directory = directory.parent().map(Path::to_path_buf).unwrap_or_default();
        }
    }
    let root_manifest = root.join(name);
    root_manifest.is_file().then_some(root_manifest)
}

fn relative_manifest_argument(root: &Path, manifest: &Path) -> Option<String> {
    let relative = manifest.strip_prefix(root).ok()?;
    Some(relative.to_string_lossy().replace('\\', "/"))
}

/// The package manager a JavaScript project actually uses, from its lockfile or
/// its `packageManager` field. Never assumes Bun.
fn package_manager(package_dir: &Path) -> &'static str {
    let declared = std::fs::read_to_string(package_dir.join("package.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|json| json.get("packageManager").and_then(|value| value.as_str()).map(str::to_owned));
    if let Some(declared) = declared {
        let name = declared.split('@').next().unwrap_or_default();
        return match name {
            "pnpm" => "pnpm",
            "yarn" => "yarn",
            "npm" => "npm",
            "bun" => "bun",
            _ => "npm",
        };
    }
    if package_dir.join("bun.lock").is_file() || package_dir.join("bun.lockb").is_file() {
        "bun"
    } else if package_dir.join("pnpm-lock.yaml").is_file() {
        "pnpm"
    } else if package_dir.join("yarn.lock").is_file() {
        "yarn"
    } else {
        "npm"
    }
}

/// The package scripts a repository really declares. An absent script is not a
/// check that passed; it is a check that must not be planned at all.
fn declared_scripts(package_dir: &Path) -> HashSet<String> {
    let Ok(text) = std::fs::read_to_string(package_dir.join("package.json")) else {
        return HashSet::new();
    };
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|json| json.get("scripts").and_then(|scripts| scripts.as_object()).cloned())
        .map(|scripts| scripts.keys().cloned().collect())
        .unwrap_or_default()
}

fn script_command(manager: &str, directory: Option<&str>, script: &str) -> String {
    let flag = match manager {
        "npm" => "--prefix",
        "pnpm" => "-C",
        _ => "--cwd",
    };
    match directory.filter(|value| !value.is_empty()) {
        Some(directory) => format!("{manager} {flag} {directory} run {script}"),
        None => format!("{manager} run {script}"),
    }
}

fn add_rust_commands(
    root: Option<&Path>,
    changed_paths: &[String],
    commands: &mut BTreeSet<String>,
) {
    match root.and_then(|root| discover_manifest(root, changed_paths, "Cargo.toml")) {
        Some(manifest) => {
            let manifest_argument = root
                .and_then(|root| relative_manifest_argument(root, &manifest))
                .filter(|relative| relative != "Cargo.toml")
                .map(|relative| format!(" --manifest-path {relative}"))
                .unwrap_or_default();
            commands.insert(format!("cargo check{manifest_argument} --workspace"));
            commands.insert(format!("cargo test{manifest_argument} --workspace"));
        }
        // No discoverable manifest: a generic cargo invocation is still the
        // honest check, and it runs in the attempt's own checkout.
        None => {
            commands.insert("cargo check --workspace".into());
            commands.insert("cargo test --workspace".into());
        }
    }
}

fn add_javascript_commands(
    root: &Path,
    changed_paths: &[String],
    commands: &mut BTreeSet<String>,
) {
    let Some(package_json) = discover_manifest(root, changed_paths, "package.json") else {
        return;
    };
    let package_dir = package_json.parent().unwrap_or(root);
    let manager = package_manager(package_dir);
    let scripts = declared_scripts(package_dir);
    let directory = package_dir
        .strip_prefix(root)
        .ok()
        .map(|value| value.to_string_lossy().replace('\\', "/"))
        .filter(|value| !value.is_empty());
    if scripts.contains("build") {
        commands.insert(script_command(manager, directory.as_deref(), "build"));
    }
    if scripts.contains("test") {
        commands.insert(script_command(manager, directory.as_deref(), "test"));
    }
}

/// The shell checks the plan carries, plus the verification prose that must be
/// settled by a verifier instead. A string is a command only when the runner's
/// own authorizer accepts it; prose never becomes a program named `Confirm`.
fn planned_commands(input: &PlanInput) -> (BTreeSet<String>, Vec<String>) {
    let mut commands = BTreeSet::new();
    let mut semantic = Vec::new();
    for instruction in &input.repository_commands {
        if crate::check_runner::authorize(instruction).is_ok() {
            commands.insert(instruction.clone());
        } else {
            semantic.push(instruction.clone());
        }
    }
    if input.changed_paths.iter().any(|path| is_rust_source(path)) {
        add_rust_commands(input.repository_root.as_deref(), &input.changed_paths, &mut commands);
    }
    if input.changed_paths.iter().any(|path| is_javascript_source(path)) {
        if let Some(root) = input.repository_root.as_deref() {
            add_javascript_commands(root, &input.changed_paths, &mut commands);
        }
    }
    if commands.is_empty() {
        commands.insert("git diff --check".into());
    }
    (commands, semantic)
}

pub fn plan(input: PlanInput) -> EvalPlan {
    let lower_paths = input
        .changed_paths
        .iter()
        .map(|path| path.to_ascii_lowercase())
        .collect::<Vec<_>>();
    let joined_criteria = input.acceptance_criteria.join(" ").to_ascii_lowercase();
    let high_risk = lower_paths.iter().any(|path| path_is_high_risk(path));
    let user_facing = lower_paths.iter().any(|path| path_is_user_facing(path))
        || ["browser", "screen", "dialog", "button", "user journey"]
            .iter()
            .any(|needle| joined_criteria.contains(needle));
    let risk = if high_risk {
        RiskTier::High
    } else if user_facing || input.changed_paths.len() > 4 {
        RiskTier::Medium
    } else {
        RiskTier::Low
    };
    let mut checks = Vec::new();
    let (commands, semantic_verification) = planned_commands(&input);
    for (index, command) in commands.into_iter().enumerate() {
        checks.push(EvalCheck {
            id: format!("deterministic-{index}"),
            label: command.clone(),
            kind: EvalKind::Deterministic,
            required: true,
            executor: SHELL_EXECUTOR.into(),
            command: Some(command),
            required_capabilities: vec!["shell".into()],
            different_model_family: false,
            reason: "repository policy or changed file type requires this check".into(),
        });
    }
    if !semantic_verification.is_empty() {
        checks.push(EvalCheck {
            id: "semantic-verification".into(),
            label: format!(
                "Verify the worker's instructions: {}",
                semantic_verification.join("; ")
            ),
            kind: EvalKind::Scrutiny,
            required: true,
            executor: WORKER_EXECUTOR.into(),
            command: None,
            required_capabilities: vec!["code_review".into()],
            different_model_family: false,
            reason: "a natural-language verification instruction cannot be executed as a repository command".into(),
        });
    }
    if risk != RiskTier::Low {
        checks.push(EvalCheck {
            id: "scrutiny-review".into(),
            label: "Independent scrutiny review".into(),
            kind: EvalKind::Scrutiny,
            required: true,
            executor: WORKER_EXECUTOR.into(),
            command: None,
            required_capabilities: vec!["code_review".into()],
            different_model_family: true,
            reason: "medium and high risk changes require semantic independent review".into(),
        });
    }
    if user_facing {
        checks.push(EvalCheck {
            id: "user-journey".into(),
            label: "User journey verification".into(),
            kind: EvalKind::UserTesting,
            required: true,
            executor: WORKER_EXECUTOR.into(),
            command: None,
            required_capabilities: vec!["browser".into(), "console_inspection".into()],
            different_model_family: true,
            reason: "the change has a user-visible runtime surface".into(),
        });
    }
    EvalPlan {
        id: Uuid::new_v4().to_string(),
        contract_id: input.contract_id,
        schema_version: COMPLETION_SCHEMA_VERSION,
        risk,
        checks,
    }
}

pub fn plan_with_registered_manifests(
    db: &Connection,
    input: PlanInput,
    change_labels: &[String],
    available_capabilities: &HashSet<String>,
) -> Result<EvalPlan, BridgeError> {
    let mut result = plan(input);
    for candidate in verifier_candidates(db, change_labels, available_capabilities)?
        .into_iter()
        .filter(|candidate| candidate.eligible)
    {
        for (index, label) in candidate.manifest.checks.iter().enumerate() {
            let id = format!("manifest-{}-{index}", candidate.manifest.id);
            if result.checks.iter().any(|check| check.id == id) {
                continue;
            }
            result.checks.push(EvalCheck {
                id,
                label: label.clone(),
                kind: candidate.manifest.kind,
                required: true,
                executor: WORKER_EXECUTOR.into(),
                command: None,
                required_capabilities: candidate.manifest.required_capabilities.clone(),
                different_model_family: candidate.manifest.different_model_family,
                reason: format!(
                    "registered verifier manifest {} matched this change",
                    candidate.manifest.id
                ),
            });
        }
    }
    Ok(result)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRun {
    pub check_id: String,
    pub kind: EvalKind,
    pub required: bool,
    pub status: CheckStatus,
    pub executor: String,
    pub command: Option<String>,
    pub verifier_family: Option<String>,
    pub detail: Option<String>,
    pub output_digest: Option<String>,
    pub artifact_refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofBundle {
    pub schema_version: u32,
    pub attempt_id: String,
    pub contract_id: String,
    pub repository: RepositoryStamp,
    pub repository_path: String,
    pub verdict: CompletionVerdict,
    pub implementer_family: Option<String>,
    pub checks: Vec<CheckRun>,
    pub failed_or_skipped: Vec<String>,
    pub waiver_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationPacket {
    pub attempt_id: String,
    pub repository: RepositoryStamp,
    pub relevant_criteria: Vec<String>,
    pub changed_paths: Vec<String>,
    pub affected_guarantees: Vec<String>,
    pub deterministic_results: Vec<CheckRun>,
    pub unresolved_findings: Vec<String>,
    pub artifact_refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionSummary {
    pub attempt_id: String,
    pub contract_id: String,
    pub verdict: CompletionVerdict,
    pub repository: RepositoryStamp,
    #[serde(serialize_with = "crate::model::serialize_js_safe_usize")]
    pub passed_required: usize,
    #[serde(serialize_with = "crate::model::serialize_js_safe_usize")]
    pub total_required: usize,
    pub checks: Vec<CheckRun>,
    pub markdown_committed: bool,
    pub waiver_reason: Option<String>,
    /// See [`reviewed`]. Derived when the summary is read, never stored.
    #[serde(default)]
    pub reviewed: bool,
    /// The model family recorded as having made the change, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implementer_family: Option<String>,
}

/// Whether someone other than the author read the change: a check that is not
/// a `bridge.shell` or `bridge.system` check passed with a recorded verifier
/// family, and that family is another than the implementer's (compared without
/// case) or the check was planned to need another family. A `verified` verdict
/// without this means the checks passed and no independent review ran, and the
/// UI must say so instead of "Verified".
pub fn reviewed(
    checks: &[CheckRun],
    implementer_family: Option<&str>,
    cross_family_checks: &HashSet<String>,
) -> bool {
    let implementer = implementer_family
        .map(normalize_family)
        .filter(|family| !family.is_empty());
    checks.iter().any(|check| {
        let Some(verifier) = check
            .verifier_family
            .as_deref()
            .map(normalize_family)
            .filter(|family| !family.is_empty())
        else {
            return false;
        };
        check.status == CheckStatus::Passed
            && check.executor != SHELL_EXECUTOR
            && check.executor != SYSTEM_EXECUTOR
            && (cross_family_checks.contains(&check.check_id)
                || implementer.as_deref().is_some_and(|implementer| implementer != verifier))
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionBenchmarkCase {
    pub id: String,
    pub baseline_claimed_done: bool,
    pub proof_verdict: CompletionVerdict,
    pub actual_accepted: bool,
    pub baseline_normalized_cost: i64,
    pub proof_normalized_cost: i64,
    pub baseline_latency_ms: i64,
    pub proof_latency_ms: i64,
    pub baseline_human_interventions: i64,
    pub proof_human_interventions: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionBenchmarkReport {
    pub cases: usize,
    pub baseline_false_done: usize,
    pub proof_false_done: usize,
    pub baseline_verified_quality_bps: u16,
    pub proof_verified_quality_bps: u16,
    pub baseline_cost_per_accepted: i64,
    pub proof_cost_per_accepted: i64,
    pub baseline_average_latency_ms: i64,
    pub proof_average_latency_ms: i64,
    pub baseline_human_interventions: i64,
    pub proof_human_interventions: i64,
}

pub fn benchmark(cases: &[CompletionBenchmarkCase]) -> CompletionBenchmarkReport {
    let proof_claimed_done =
        |case: &&CompletionBenchmarkCase| case.proof_verdict == CompletionVerdict::Verified;
    let baseline_claims = cases
        .iter()
        .filter(|case| case.baseline_claimed_done)
        .count();
    let proof_claims = cases.iter().filter(proof_claimed_done).count();
    let baseline_correct = cases
        .iter()
        .filter(|case| case.baseline_claimed_done && case.actual_accepted)
        .count();
    let proof_correct = cases
        .iter()
        .filter(|case| case.proof_verdict == CompletionVerdict::Verified && case.actual_accepted)
        .count();
    let accepted = cases
        .iter()
        .filter(|case| case.actual_accepted)
        .count()
        .max(1) as i64;
    let count = cases.len().max(1) as i64;
    CompletionBenchmarkReport {
        cases: cases.len(),
        baseline_false_done: cases
            .iter()
            .filter(|case| case.baseline_claimed_done && !case.actual_accepted)
            .count(),
        proof_false_done: cases
            .iter()
            .filter(|case| {
                case.proof_verdict == CompletionVerdict::Verified && !case.actual_accepted
            })
            .count(),
        baseline_verified_quality_bps: (baseline_correct * 10_000)
            .checked_div(baseline_claims)
            .unwrap_or(0) as u16,
        proof_verified_quality_bps: (proof_correct * 10_000)
            .checked_div(proof_claims)
            .unwrap_or(0) as u16,
        baseline_cost_per_accepted: cases
            .iter()
            .map(|case| case.baseline_normalized_cost)
            .sum::<i64>()
            / accepted,
        proof_cost_per_accepted: cases
            .iter()
            .map(|case| case.proof_normalized_cost)
            .sum::<i64>()
            / accepted,
        baseline_average_latency_ms: cases
            .iter()
            .map(|case| case.baseline_latency_ms)
            .sum::<i64>()
            / count,
        proof_average_latency_ms: cases.iter().map(|case| case.proof_latency_ms).sum::<i64>()
            / count,
        baseline_human_interventions: cases
            .iter()
            .map(|case| case.baseline_human_interventions)
            .sum(),
        proof_human_interventions: cases
            .iter()
            .map(|case| case.proof_human_interventions)
            .sum(),
    }
}

pub fn compact_packet(
    attempt_id: &str,
    repository: RepositoryStamp,
    criteria: &[String],
    changed_paths: &[String],
    deterministic_results: &[CheckRun],
    unresolved_findings: &[String],
) -> VerificationPacket {
    let path_terms = changed_paths
        .iter()
        .flat_map(|path| path.split(['/', '.', '-', '_']))
        .filter(|term| term.len() >= 3)
        .map(str::to_ascii_lowercase)
        .collect::<HashSet<_>>();
    let relevant_criteria = criteria
        .iter()
        .filter(|criterion| {
            let lower = criterion.to_ascii_lowercase();
            path_terms.iter().any(|term| lower.contains(term))
        })
        .cloned()
        .collect::<Vec<_>>();
    let relevant_criteria = if relevant_criteria.is_empty() {
        criteria.iter().take(8).cloned().collect()
    } else {
        relevant_criteria
    };
    let artifact_refs = deterministic_results
        .iter()
        .flat_map(|run| run.artifact_refs.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    VerificationPacket {
        attempt_id: attempt_id.into(),
        repository,
        relevant_criteria,
        changed_paths: changed_paths.to_vec(),
        affected_guarantees: unresolved_findings.iter().take(16).cloned().collect(),
        deterministic_results: deterministic_results
            .iter()
            .filter(|run| run.kind == EvalKind::Deterministic)
            .cloned()
            .collect(),
        unresolved_findings: unresolved_findings.iter().take(16).cloned().collect(),
        artifact_refs,
    }
}

pub fn save_contract(db: &Connection, contract: &CompletionContract) -> Result<(), BridgeError> {
    if contract.acceptance_criteria.is_empty() {
        return Err(BridgeError::Invalid(
            "completion contract requires acceptance criteria".into(),
        ));
    }
    let now = Utc::now().to_rfc3339();
    db.execute(
        "INSERT INTO completion_contracts(id,workspace_id,session_id,schema_version,acceptance_criteria,markdown_projection,markdown_committed,status,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,'active',?8,?8)",
        params![
            contract.id,
            contract.workspace_id,
            contract.session_id,
            contract.schema_version,
            serde_json::to_string(&contract.acceptance_criteria).map_err(|error| BridgeError::Invalid(error.to_string()))?,
            contract.markdown_projection,
            contract.markdown_committed,
            now,
        ],
    )?;
    Ok(())
}

pub fn latest_summary(
    db: &Connection,
    session_id: &str,
) -> Result<Option<CompletionSummary>, BridgeError> {
    type Row = (String, String, String, String, String, Option<String>, bool, Option<String>, String);
    let row: Option<Row> = db.query_row(
        "SELECT a.id,p.contract_id,a.status,a.repository_head,a.dirty_digest,
                (SELECT reason FROM eval_waivers w WHERE w.attempt_id=a.id ORDER BY created_at DESC LIMIT 1),
                c.markdown_committed,a.implementer_family,p.plan
         FROM eval_attempts a
         JOIN eval_plans p ON p.id=a.plan_id
         JOIN completion_contracts c ON c.id=p.contract_id
         WHERE a.session_id=?1 ORDER BY a.started_at DESC,a.rowid DESC LIMIT 1",
        params![session_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?)),
    ).optional()?;
    let Some((
        attempt_id,
        contract_id,
        status,
        head,
        dirty_digest,
        waiver_reason,
        markdown_committed,
        implementer_family,
        serialized_plan,
    )) = row
    else {
        return Ok(None);
    };
    let mut statement = db.prepare(
        "SELECT check_id,kind,required,status,executor,command,verifier_family,detail,output_digest,artifact_refs FROM eval_check_runs WHERE attempt_id=?1 ORDER BY required DESC,rowid",
    )?;
    let checks = statement
        .query_map(params![attempt_id], map_check_run)?
        .collect::<Result<Vec<_>, _>>()?;
    let total_required = checks.iter().filter(|check| check.required).count();
    let passed_required = checks
        .iter()
        .filter(|check| check.required && check.status == CheckStatus::Passed)
        .count();
    Ok(Some(CompletionSummary {
        attempt_id,
        contract_id,
        verdict: parse_verdict(&status),
        repository: RepositoryStamp { head, dirty_digest },
        passed_required,
        total_required,
        reviewed: reviewed(
            &checks,
            implementer_family.as_deref(),
            &cross_family_check_ids(&serialized_plan),
        ),
        checks,
        markdown_committed,
        waiver_reason,
        implementer_family,
    }))
}

/// The checks a stored plan says only another model family may pass.
fn cross_family_check_ids(serialized_plan: &str) -> HashSet<String> {
    serde_json::from_str::<EvalPlan>(serialized_plan)
        .map(|plan| {
            plan.checks
                .into_iter()
                .filter(|check| check.different_model_family)
                .map(|check| check.id)
                .collect()
        })
        .unwrap_or_default()
}

/// Marker for an attempt that ended because its verification deadline expired
/// rather than because its checks reached verdicts.
pub const VERIFY_DEADLINE_ESCALATION: &str = "verify_deadline";

/// Whether the completion gate still holds the session back.
///
/// `Verifying` and `ChangesRequested` are live states: more automatic work is
/// expected, so the session stays blocked. A gate that could not be built keeps
/// failing closed and must be waived by a human. A gate that ran *out of time*
/// is different: nothing further will ever happen on its own, so holding the
/// session in `waiting` forever is a deadlock, not a safety property — the parent
/// is released to report the checks that never ran.
pub fn completion_allows_ready(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    let Some(summary) = latest_summary(db, session_id)? else {
        return Ok(true);
    };
    if matches!(
        summary.verdict,
        CompletionVerdict::Verified | CompletionVerdict::Waived | CompletionVerdict::Superseded
    ) {
        return Ok(true);
    }
    if summary.verdict != CompletionVerdict::Failed {
        return Ok(false);
    }
    let escalation: Option<String> = db.query_row(
        "SELECT escalation FROM eval_attempts WHERE id=?1",
        params![summary.attempt_id],
        |row| row.get(0),
    )?;
    Ok(matches!(
        escalation.as_deref(),
        Some(VERIFY_DEADLINE_ESCALATION | VERIFIER_LAUNCH_ESCALATION)
    ))
}

pub fn reconcile_parent_readiness(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    let remaining: i64 = db.query_row(
        "SELECT COUNT(*) FROM worker_runtime WHERE parent_session_id=?1 AND result_status!='reported'",
        params![session_id],
        |row| row.get(0),
    )?;
    // Changes that exist only in a child worktree have not reached the user's
    // task checkout. A session with unadopted worker output is not finished, no
    // matter what its checks say.
    let unadopted = !crate::worker_adoption::pending_for_parent(db, session_id)?.is_empty();
    let ready = remaining == 0 && !unadopted && completion_allows_ready(db, session_id)?;
    if ready {
        db.execute(
            "UPDATE sessions SET status='ready' WHERE id=?1 AND status='waiting'",
            params![session_id],
        )?;
    } else {
        db.execute(
            "UPDATE sessions SET status='waiting' WHERE id=?1 AND status='ready'",
            params![session_id],
        )?;
    }
    Ok(ready)
}

#[derive(PartialEq, Eq)]
struct WorkerCompletionContext {
    parent_session_id: String,
    workspace_id: String,
    role: String,
    harness: String,
    serialized_request: Option<String>,
    worktree_path: Option<String>,
    parent_path: Option<String>,
    verification_attempt_id: Option<String>,
}

fn worker_completion_context(
    db: &Connection,
    child_session_id: &str,
) -> Result<Option<WorkerCompletionContext>, BridgeError> {
    db.query_row(
        "SELECT r.parent_session_id,l.workspace_id,l.role,s.harness,i.request,r.worktree_path,COALESCE(parent.cwd,w.path),i.verification_attempt_id
         FROM worker_runtime r
         JOIN worker_leases l ON l.session_id=r.session_id
         JOIN sessions s ON s.id=r.session_id
         JOIN sessions parent ON parent.id=r.parent_session_id
         LEFT JOIN workspaces w ON w.id=parent.workspace_id
         LEFT JOIN worker_completion_inputs i ON i.child_session_id=r.session_id
         WHERE r.session_id=?1",
        params![child_session_id],
        |row| Ok(WorkerCompletionContext {
            parent_session_id: row.get(0)?, workspace_id: row.get(1)?, role: row.get(2)?,
            harness: row.get(3)?, serialized_request: row.get(4)?, worktree_path: row.get(5)?, parent_path: row.get(6)?,
            verification_attempt_id: row.get(7)?,
        }),
    ).optional().map_err(BridgeError::from)
}

pub fn labels_for_paths(paths: &[String]) -> Vec<String> {
    let mut labels = BTreeSet::new();
    for path in paths {
        let lower = path.to_ascii_lowercase();
        if lower.ends_with(".rs") {
            labels.insert("rust".into());
        }
        if lower.ends_with(".ts")
            || lower.ends_with(".tsx")
            || lower.ends_with(".js")
            || lower.ends_with(".jsx")
        {
            labels.insert("frontend".into());
        }
        if lower.contains("migration") {
            labels.insert("migration".into());
        }
        if lower.contains("adapter") {
            labels.insert("adapter".into());
        }
    }
    labels.into_iter().collect()
}

/// Whether an implementation worker's result is a **completion candidate** — a
/// revision that has to be verified before the task can be called done.
///
/// Not every revision is one. A `needs_delegation` handoff can mean two very
/// different things, and only one of them is a candidate:
///
/// - "the implementation is done, please verify it" — `suggestedRole:
///   verification`. The change set is real, usually sitting uncommitted in the
///   worker's own worktree awaiting adoption, and it is exactly the kind of
///   result that most needs review. Gating only on `completed` left it with no
///   `eval_attempts` row, so the verifier the orchestrator routed next had no
///   revision to bind to and died on a raw `QueryReturnedNoRows`.
/// - "I need another implementation worker" — anything else. That is a **partial
///   revision**: real work, but not a claim of completeness. Opening a gate over
///   it would let a verifier drive incomplete work to `verified` while the
///   follow-up the worker actually asked for never ran. It opens nothing, and the
///   routing notice carries `suggestedRole`/`suggestedTask` so the orchestrator
///   routes what was asked for instead.
///
/// `suggestedRole` is always populated for `needs_delegation` — `delegation`
/// derives it from `suggestedTask` and falls back to `implementation` — so the
/// default direction is the safe one.
///
/// `files_changed` is trustworthy here because `worker_adoption` has already
/// replaced it with the paths derived from Git, empty list included, so a worker
/// cannot open a gate by naming files it never touched. Every other status
/// (`failed`, `blocked`, `cancelled`, `protocol_invalid`) opens nothing: there is
/// either no work to judge or nothing readable to judge it by.
fn opens_completion_gate(result: &WorkerResult) -> bool {
    match result.status {
        WorkerResultStatus::Completed => true,
        WorkerResultStatus::NeedsDelegation => {
            !result.files_changed.is_empty()
                && result.suggested_role == Some(crate::delegation::WorkerRole::Verification)
        }
        _ => false,
    }
}

/// Typed reason reported when a verification worker has no revision to bind to.
pub const VERIFICATION_TARGET_UNAVAILABLE: &str = "implementation_revision_unavailable";

/// The checkout a verifier must run in: the repository behind the newest open
/// completion gate for this task.
///
/// The newest attempt is selected *first* and only then asked whether it is
/// live. Filtering by status inside the query let an older `failed` attempt be
/// handed back while a newer terminal one existed, and `failed` was never a
/// bindable target anyway — `settle_verification_result` treats it as final and
/// refuses to re-open it, so a verifier sent there could only die at settlement.
///
/// `Ok(None)` is the routing fact "this task has no live gate to verify" —
/// unroutable, but not a database failure, and the two must not reach the
/// orchestrator as the same sentence.
#[derive(PartialEq, Eq)]
pub(crate) struct VerificationTarget {
    pub attempt_id: String,
    pub path: String,
}

pub(crate) fn verification_target(
    db: &Connection,
    parent_session_id: &str,
) -> Result<Option<VerificationTarget>, BridgeError> {
    let newest: Option<(String, VerificationTarget)> = db
        .query_row(
            "SELECT status,id,repository_path FROM eval_attempts WHERE session_id=?1 ORDER BY started_at DESC,rowid DESC LIMIT 1",
            params![parent_session_id],
            |row| Ok((row.get(0)?, VerificationTarget { attempt_id: row.get(1)?, path: row.get(2)? })),
        )
        .optional()?;
    // Matched on the stored status rather than through `parse_verdict`, whose
    // catch-all reads anything unrecognized as `verifying`. A status Bridge does
    // not know is not a gate it should send a verifier into.
    Ok(newest.and_then(|(status, target)| {
        matches!(status.as_str(), "verifying" | "changes_requested").then_some(target)
    }))
}

pub fn verification_target_path(
    db: &Connection,
    parent_session_id: &str,
) -> Result<Option<String>, BridgeError> {
    Ok(verification_target(db, parent_session_id)?.map(|target| target.path))
}

pub(crate) fn bind_verification_worker(
    db: &crate::runtime::DbLock,
    parent_session_id: &str,
    worker_session_id: &str,
    expected_attempt: Option<&str>,
    claimed_queue_id: Option<&str>,
) -> Result<Option<String>, BridgeError> {
    let target = verification_target(&db.lock().unwrap_or_else(PoisonError::into_inner), parent_session_id)?;
    let Some(target) = target else {
        return Ok(None);
    };
    if expected_attempt.is_some_and(|expected| expected != target.attempt_id) {
        return Ok(None);
    }
    let stamp = repository_stamp(Path::new(&target.path))?;
    let db = db.lock().unwrap_or_else(PoisonError::into_inner);
    if verification_target(&db, parent_session_id)?.as_ref() != Some(&target) {
        return Ok(None);
    }
    if !confirm_attempt_stamp(&db, &target.attempt_id, &target.path, &stamp)? {
        return Err(stale_repository());
    }
    bind_verifier_reservation(&db, worker_session_id, &target, claimed_queue_id)?;
    Ok(Some(target.path))
}

fn bind_verifier_reservation(
    db: &Connection,
    worker_session_id: &str,
    target: &VerificationTarget,
    claimed_queue_id: Option<&str>,
) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let updated_input = transaction.execute(
        "UPDATE worker_completion_inputs SET verification_attempt_id=?2 WHERE child_session_id=?1",
        params![worker_session_id, target.attempt_id],
    )?;
    let updated_runtime = transaction.execute(
        "UPDATE worker_runtime SET worktree_path=?2,updated_at=?3 WHERE session_id=?1",
        params![worker_session_id, target.path, Utc::now().to_rfc3339()],
    )?;
    if updated_input != 1 || updated_runtime != 1 {
        return Err(BridgeError::Invalid("the verifier reservation disappeared before it could be bound".into()));
    }
    if let Some(queue_id) = claimed_queue_id {
        let updated = transaction.execute(
            "UPDATE worker_queue SET dispatched_session_id=?2 WHERE id=?1 AND queue_status='dispatching'",
            params![queue_id, worker_session_id],
        )?;
        if updated != 1 {
            return Err(BridgeError::Invalid("the reviewer queue claim expired before binding".into()));
        }
    }
    transaction.commit()?;
    Ok(())
}

/// What the orchestrator can actually do about a missing implementation
/// revision. `permanent` is the right failure class for this, but "retry will
/// not help" is only half the answer the orchestrator needs.
///
/// The wording must cover both ways this state arises, because they have
/// different remedies and only one of them involves a worker at all (issue
/// #327): an implementation worker whose changes sit unadopted in its own
/// worktree, versus no recorded implementation work anywhere. Telling the
/// second case to "adopt the worker's changes" sends the orchestrator looking
/// for a worker that never existed.
pub fn verification_target_unavailable_reason() -> String {
    format!(
        "no implementation revision is recorded for this task ({VERIFICATION_TARGET_UNAVAILABLE}) \
         and its checkout has no uncommitted implementation work to record either, so there is \
         nothing for a verifier to bind to. If an implementation worker ran, adopt or commit the \
         worker's worktree changes; if you implemented directly, make sure the edits were saved in \
         the task checkout; otherwise delegate the implementation before requesting verification."
    )
}

pub fn create_from_worker_result(
    db: &crate::runtime::DbLock,
    child_session_id: &str,
    result: &WorkerResult,
    reported_attempt_id: Option<&str>,
    available_capabilities: &HashSet<String>,
) -> Result<Option<CompletionSummary>, BridgeError> {
    let checkout = worker_result_checkout(
        &db.lock().unwrap_or_else(PoisonError::into_inner),
        child_session_id,
        result,
        reported_attempt_id,
    )?;
    let Some((context, path)) = checkout else {
        return Ok(None);
    };
    let stamp = repository_stamp(Path::new(&path));
    let db = db.lock().unwrap_or_else(PoisonError::into_inner);
    let current = worker_result_checkout(&db, child_session_id, result, reported_attempt_id)?;
    if current.as_ref().is_none_or(|(latest, current_path)| latest != &context || current_path != &path) {
        return Ok(None);
    }
    let repository = match stamp {
        Err(error) if context.role == "verification" => {
            store::event(&db, "completion", "completion.verifier_stamp_unavailable",
                child_session_id, &error.to_string())?;
            return latest_summary(&db, &context.parent_session_id);
        }
        result => result?,
    };
    apply_worker_result(
        &db, child_session_id, context, &path, &repository, result, available_capabilities,
    )
}

fn worker_result_checkout(
    db: &Connection,
    child_session_id: &str,
    result: &WorkerResult,
    reported_attempt_id: Option<&str>,
) -> Result<Option<(WorkerCompletionContext, String)>, BridgeError> {
    let Some(context) = worker_completion_context(db, child_session_id)? else {
        return Ok(None);
    };
    let path = match context.role.as_str() {
        "verification" => {
            let target = verification_target(db, &context.parent_session_id)?;
            let Some(target) = target.filter(|target| {
                reported_attempt_id == Some(target.attempt_id.as_str())
                    && context.verification_attempt_id.as_deref() == reported_attempt_id
                    && context.worktree_path.as_deref() == Some(target.path.as_str())
            }) else {
                return Ok(None);
            };
            target.path
        }
        "implementation" if opens_completion_gate(result) => {
            if context.serialized_request.is_none() {
                return Err(BridgeError::Invalid(
                    "completed implementation is missing its durable completion input".into(),
                ));
            }
            context.worktree_path.clone().or_else(|| context.parent_path.clone())
                .ok_or_else(|| BridgeError::Invalid(
                    "implementation completion requires a repository path before verification".into(),
                ))?
        }
        _ => return Ok(None),
    };
    Ok(Some((context, path)))
}

fn apply_worker_result(
    db: &Connection,
    child_session_id: &str,
    context: WorkerCompletionContext,
    repository_path: &str,
    repository: &RepositoryStamp,
    result: &WorkerResult,
    available_capabilities: &HashSet<String>,
) -> Result<Option<CompletionSummary>, BridgeError> {
    let request = context.serialized_request.as_deref().ok_or_else(|| {
        BridgeError::Invalid("worker is missing its durable completion input".into())
    })?;
    let request: DelegationRequest = serde_json::from_str(request).map_err(|error| {
        BridgeError::Invalid(format!("stored delegation request is malformed: {error}"))
    })?;
    if context.role == "verification" {
        return settle_verification_result(db, child_session_id, &context, &request, result, repository_path, repository);
    }
    request.validate().map_err(BridgeError::Invalid)?;
    if let Some(target) = verification_target(db, &context.parent_session_id)? {
        if target.path == repository_path {
            let existing = latest_summary(db, &context.parent_session_id)?;
            if existing.as_ref().is_some_and(|summary| &summary.repository == repository) {
                return Ok(existing);
            }
        }
    }
    let contract = CompletionContract {
        id: Uuid::new_v4().to_string(),
        workspace_id: context.workspace_id,
        session_id: context.parent_session_id.clone(),
        schema_version: COMPLETION_SCHEMA_VERSION,
        acceptance_criteria: request.acceptance_criteria.clone(),
        markdown_projection: None,
        markdown_committed: false,
    };
    let plan = plan_with_registered_manifests(
        db,
        PlanInput {
            contract_id: contract.id.clone(),
            acceptance_criteria: request.acceptance_criteria,
            changed_paths: result.files_changed.clone(),
            repository_commands: request.verification,
            repository_root: Some(std::path::PathBuf::from(&repository_path)),
        },
        &labels_for_paths(&result.files_changed),
        available_capabilities,
    )?;
    let attempt_id = create_flow(
        db,
        &contract,
        &plan,
        &context.parent_session_id,
        repository_path,
        repository,
        Some(&context.harness),
    )?;
    // A bare HEAD cannot say what the change is relative to or who produced it.
    // Binding the attempt to the worker's base revision, branch, and session
    // makes the proof answer "what changed, from what, by whom".
    if let Some(binding) = crate::worker_adoption::binding(db, child_session_id)? {
        db.execute(
            "UPDATE eval_attempts SET base_commit=?2,base_ref=?3,worker_branch=?4,worker_session_id=?5 WHERE id=?1",
            params![
                attempt_id,
                binding.base_commit,
                binding.base_branch,
                binding.worktree_branch,
                child_session_id,
            ],
        )?;
    }
    latest_summary(db, &context.parent_session_id)
}

/// How [`ensure_verification_target`] resolved a verifier's bind target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerificationTargetResolution {
    /// An open gate already existed; nothing was written.
    Existing(String),
    /// A gate was just opened over the orchestrator's own uncommitted edits.
    SelfRecorded(String),
    /// No open gate and nothing recordable: the delegation must be refused
    /// before a worker is reserved for it.
    Missing,
}

/// Make sure a verification delegation has an implementation revision to bind
/// to, opening one when the orchestrator edited the checkout itself.
///
/// Issue #327: revisions were recorded only from a *delegated* worker's
/// completion event, so "I made the change myself, now verify it" left real
/// work on disk with no `eval_attempts` row — and the verifier died at launch.
/// This runs before the worker reservation so a task with nothing to verify is
/// rejected as a delegation, not discovered as a launch failure after a worker
/// was already created.
pub fn ensure_verification_target(
    db: &crate::runtime::DbLock,
    parent_session_id: &str,
    directive: &DelegationRequest,
    available_capabilities: &HashSet<String>,
) -> Result<VerificationTargetResolution, BridgeError> {
    let checkout = {
        let db = db.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(target) = verification_target(&db, parent_session_id)? {
            return Ok(VerificationTargetResolution::Existing(target.attempt_id));
        }
        orchestrator_checkout(&db, parent_session_id)?
    };
    let Some((workspace_id, repository_path)) = checkout else {
        return Ok(VerificationTargetResolution::Missing);
    };
    if directive.acceptance_criteria.is_empty() {
        return Err(BridgeError::Invalid(
            "recording an orchestrator revision requires the verification directive's acceptance criteria".into(),
        ));
    }
    if crate::git::head_commit(&repository_path).is_none() {
        return Ok(VerificationTargetResolution::Missing);
    }
    let evidence = crate::git::derive_repository_evidence(&repository_path, None)?;
    if evidence.is_empty() {
        return Ok(VerificationTargetResolution::Missing);
    }
    let stamp = repository_stamp(&repository_path)?;
    if stamp.head != evidence.head {
        return Err(stale_repository());
    }
    let db = db.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(target) = verification_target(&db, parent_session_id)? {
        return Ok(VerificationTargetResolution::Existing(target.attempt_id));
    }
    if orchestrator_checkout(&db, parent_session_id)?.as_ref()
        != Some(&(workspace_id.clone(), repository_path.clone()))
    {
        return Err(BridgeError::Invalid("the orchestrator checkout changed while measuring it".into()));
    }
    let attempt_id = create_from_orchestrator_edits(
        &db,
        parent_session_id,
        &workspace_id,
        &repository_path.to_string_lossy(),
        directive,
        available_capabilities,
        (&stamp, evidence.changed_paths()),
    )?;
    Ok(VerificationTargetResolution::SelfRecorded(attempt_id))
}

fn orchestrator_checkout(
    db: &Connection,
    parent_session_id: &str,
) -> Result<Option<(String, std::path::PathBuf)>, BridgeError> {
    let path = store::repository_path_for_session(db, parent_session_id)?;
    // The contract pins the workspace the gate belongs to. Without one there is
    // no durable checkout identity to bind verification to — the same reason a
    // worker lease cannot exist without it.
    let workspace_id: Option<String> = db
        .query_row(
            "SELECT workspace_id FROM sessions WHERE id=?1",
            params![parent_session_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(workspace_id.zip(path))
}

/// Open a completion gate over edits the orchestrator made itself — the
/// parallel of [`create_from_worker_result`] for work no worker ever reported.
///
/// Everything is derived from Git rather than claimed by anyone: the stamp is
/// the checkout's HEAD + dirty digest, the changed paths come from porcelain
/// status, and the acceptance criteria and commands are the ones the
/// verification directive itself carries (what the orchestrator asked to have
/// checked). `implementer_family` records the orchestrator's own harness; no
/// worker binding is written because no worker exists.
///
/// Committed-only orchestrator work is deliberately out of scope: without a
/// recorded base commit there is no honest way to say which commits belong to
/// this task, so detection covers the uncommitted tree state direct edits
/// actually produce.
fn create_from_orchestrator_edits(
    db: &Connection,
    parent_session_id: &str,
    workspace_id: &str,
    repository_path: &str,
    directive: &DelegationRequest,
    available_capabilities: &HashSet<String>,
    (repository, changed_paths): (&RepositoryStamp, Vec<String>),
) -> Result<String, BridgeError> {
    let harness: Option<String> = db
        .query_row(
            "SELECT harness FROM sessions WHERE id=?1",
            params![parent_session_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let contract = CompletionContract {
        id: Uuid::new_v4().to_string(),
        workspace_id: workspace_id.to_owned(),
        session_id: parent_session_id.to_owned(),
        schema_version: COMPLETION_SCHEMA_VERSION,
        acceptance_criteria: directive.acceptance_criteria.clone(),
        markdown_projection: None,
        markdown_committed: false,
    };
    let plan = plan_with_registered_manifests(
        db,
        PlanInput {
            contract_id: contract.id.clone(),
            acceptance_criteria: directive.acceptance_criteria.clone(),
            changed_paths: changed_paths.clone(),
            repository_commands: directive.verification.clone(),
            repository_root: Some(std::path::PathBuf::from(repository_path)),
        },
        &labels_for_paths(&changed_paths),
        available_capabilities,
    )?;
    create_flow(
        db,
        &contract,
        &plan,
        parent_session_id,
        repository_path,
        repository,
        harness.as_deref(),
    )
}

/// The criteria a person-started gate can record. Each of the first two is
/// recorded only when a matching build or test command was planned; the third
/// needs a reviewer from another model family.
pub const VERIFY_BUILD_CRITERION: &str = "The changes build.";
pub const VERIFY_TESTS_CRITERION: &str = "The tests for the changed code pass.";
pub const VERIFY_REVIEW_CRITERION: &str = "A reviewer from a different model family than the one that made the changes reads the diff and finds nothing that blocks it.";
/// The planned check the review settles. A verifier's request names it so
/// `settle_verification_result` resolves this check and no other.
pub const VERIFY_REVIEW_CHECK: &str = "scrutiny-review";
/// Marks an attempt closed because its verifier could not start. Like the
/// deadline's marker, it releases the chat instead of holding it `waiting`.
pub const VERIFIER_LAUNCH_ESCALATION: &str = "verifier_launch_failed";

/// Why a person's "verify these changes" opened nothing. Mirrors
/// `bridge_protocol::messages::VerifySessionChangesRefusal`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VerifyRefusal {
    NoProject,
    NothingChanged,
    TurnRunning,
    NotTopLevel,
    NoEligibleVerifier,
    MixedAuthors,
    NoChecksAvailable,
    NoBaseBranch,
}

impl VerifyRefusal {
    pub fn message(self) -> &'static str {
        match self {
            Self::NoProject => "This chat has no project with a Git checkout, so there is nothing to verify.",
            Self::NothingChanged => "Nothing has changed against the base branch: no new commits and a clean working tree.",
            Self::TurnRunning => "A turn is still running on this checkout. Verify once it finishes, so the checks see the finished changes.",
            Self::NotTopLevel => "Only a top-level chat can ask to verify its changes; a worker cannot.",
            Self::NoEligibleVerifier => "Review needs an agent from another model family, and none is available. The build and test checks can run alone.",
            Self::MixedAuthors => "Agents from more than one model family changed this checkout, so no single reviewer from another family can be chosen yet. The build and test checks can run alone.",
            Self::NoChecksAvailable => "No build or test command was found for the changed files, so there are no checks to run without a review.",
            Self::NoBaseBranch => "The base branch for this checkout could not be worked out: no remote default branch and no local main or master. Fetch the remote or set an upstream, then verify again.",
        }
    }
}

/// The result of `completion/verify_session_changes`. Mirrors
/// `bridge_protocol::messages::VerifySessionChangesResult`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum VerifySessionChangesResult {
    Opened { completion: CompletionSummary },
    Refused { reason: VerifyRefusal, message: String },
}

impl VerifySessionChangesResult {
    pub fn refused(reason: VerifyRefusal) -> Self {
        Self::Refused { reason, message: reason.message().into() }
    }
}

/// What [`open_session_gate`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionGate {
    /// `created` is false when a gate for this exact tree that answers the
    /// request was already open, or had already verified it.
    Opened { summary: CompletionSummary, created: bool, base_commit: Option<String> },
    Refused { reason: VerifyRefusal, message: String },
}

impl SessionGate {
    fn refused(reason: VerifyRefusal) -> Self {
        Self::Refused { reason, message: reason.message().into() }
    }
}

/// A harness id as a person reads it, for a refusal that names who changed a
/// checkout. "Family" is the harness: OpenCode on an Anthropic model is still
/// its own family here, as it is for the router.
fn family_name(family: &str) -> String {
    match family {
        "claude" => "Claude".into(),
        "codex" => "Codex".into(),
        "opencode" => "OpenCode".into(),
        other => other.into(),
    }
}

fn mixed_authors_message(families: &BTreeSet<String>) -> String {
    let names = families.iter().map(|family| family_name(family)).collect::<Vec<_>>();
    let (list, quantifier) = match names.split_last() {
        Some((last, rest)) if rest.len() == 1 => (format!("{} and {last}", rest[0]), "both"),
        Some((last, rest)) if !rest.is_empty() => (format!("{} and {last}", rest.join(", ")), "all"),
        _ => return VerifyRefusal::MixedAuthors.message().into(),
    };
    format!(
        "{list} have {quantifier} changed this checkout, so no single reviewer from another model family can be chosen yet. The build and test checks can run alone."
    )
}

/// Whether `candidate` is the checkout at `root` or a directory inside it that
/// is not a checkout of its own (a nested worktree has its own `.git`).
fn inside_checkout(candidate: &Path, root: &Path) -> bool {
    let Ok(relative) = candidate.strip_prefix(root) else {
        return false;
    };
    let mut current = root.to_path_buf();
    for component in relative.components() {
        current.push(component);
        if current.join(".git").exists() {
            return false;
        }
    }
    true
}

/// Who is on a chat's checkout: whether anything there is mid-turn, and every
/// model family that may have changed it since the base.
struct CheckoutPeople {
    busy: bool,
    families: BTreeSet<String>,
}

const RUNNING_STATUSES: [&str; 4] = ["starting", "working", "resuming", "checkpointing"];

/// A harness id as compared everywhere a family is: trimmed, lowercase.
fn normalize_family(family: &str) -> String {
    family.trim().to_ascii_lowercase()
}

/// Whether a stored timestamp is at or after `since`. A timestamp that does
/// not parse, or no `since` at all, counts: an unknown time may be recent.
fn at_or_after(stamp: &str, since: Option<chrono::DateTime<Utc>>) -> bool {
    let Some(since) = since else {
        return true;
    };
    chrono::DateTime::parse_from_rfc3339(stamp).map_or(true, |at| at.with_timezone(&Utc) >= since)
}

/// What one session did since `since`: whether it ran a turn, and every family
/// it ran on. Families come from its current harness, the harness each usage
/// row recorded, and both sides of every recorded runtime change, so a chat
/// that moved from one harness to another counts as both.
fn session_history(
    db: &Connection,
    session_id: &str,
    harness: &str,
    since: Option<chrono::DateTime<Utc>>,
) -> Result<(bool, BTreeSet<String>), BridgeError> {
    let mut families = BTreeSet::new();
    let mut add = |family: &str| {
        let family = normalize_family(family);
        if !family.is_empty() {
            families.insert(family);
        }
    };
    add(harness);
    let mut active = false;
    // A row without a harness still names one when a provider reported it
    // (`provider.claude`); other sources (`reported`) name no family.
    let mut usage = db.prepare(
        "SELECT COALESCE(NULLIF(TRIM(harness),''),CASE WHEN source LIKE 'provider.%' THEN SUBSTR(source,10) END),created_at FROM usage_ledger WHERE session_id=?1",
    )?;
    for row in usage.query_map(params![session_id], |row| {
        Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?))
    })? {
        let (family, at) = row?;
        if at_or_after(&at, since) {
            active = true;
            if let Some(family) = family {
                add(&family);
            }
        }
    }
    let mut entries = db.prepare(
        "SELECT kind,json_extract(payload,'$.data.previousHarness'),json_extract(payload,'$.data.harness'),created_at FROM session_entries WHERE session_id=?1 AND kind IN ('turn.started','turn.completed','turn.failed','session.model_changed')",
    )?;
    for row in entries.query_map(params![session_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, String>(3)?,
        ))
    })? {
        let (kind, previous, next, at) = row?;
        if !at_or_after(&at, since) {
            continue;
        }
        if kind == "session.model_changed" {
            for family in previous.iter().chain(next.iter()) {
                add(family);
            }
        } else {
            active = true;
        }
    }
    Ok((active, families))
}

/// The sessions on a chat's checkout that may have written it since `since`
/// (the base commit's time), and whether one of them is mid-turn.
///
/// Counted: the chat itself; every descendant worker at any depth; and every
/// session whose directory is the checkout or inside it. Of those, a worker
/// leased as a verifier or read-only never writes and is left out, and a
/// session other than the chat counts only if it ran a turn at or after
/// `since`. Archived and ended sessions are not skipped: their uncommitted
/// edits may still be in the tree.
fn checkout_people(
    db: &Connection,
    session_id: &str,
    roots: &[&Path],
    since: Option<chrono::DateTime<Utc>>,
) -> Result<CheckoutPeople, BridgeError> {
    let mut statement = db.prepare(
        "SELECT s.id,s.harness,COALESCE(s.cwd,w.path),s.status,s.active_turn_id IS NOT NULL,COALESCE(r.parent_session_id,s.parent_session_id),l.role,l.write_mode
         FROM sessions s
         LEFT JOIN workspaces w ON w.id=s.workspace_id
         LEFT JOIN worker_runtime r ON r.session_id=s.id
         LEFT JOIN worker_leases l ON l.session_id=s.id",
    )?;
    type Row = (String, String, Option<String>, String, bool, Option<String>, Option<String>, Option<String>);
    let rows = statement
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?))
        })?
        .collect::<Result<Vec<Row>, _>>()?;
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for (id, _, _, _, _, parent, _, _) in &rows {
        if let Some(parent) = parent.as_deref() {
            children.entry(parent).or_default().push(id.as_str());
        }
    }
    let mut descendants = HashSet::new();
    let mut pending = vec![session_id];
    while let Some(parent) = pending.pop() {
        for child in children.get(parent).into_iter().flatten() {
            if descendants.insert(*child) {
                pending.push(child);
            }
        }
    }
    let mut people = CheckoutPeople { busy: false, families: BTreeSet::new() };
    for (id, harness, checkout, status, active_turn, _, role, write_mode) in &rows {
        let chat = id == session_id;
        let here = chat
            || checkout
                .as_deref()
                .is_some_and(|checkout| roots.iter().any(|root| inside_checkout(Path::new(checkout), root)));
        // A worker with no lease row may have written: only a role or write
        // mode known not to write leaves a session out.
        let writes = role.as_deref() != Some("verification") && write_mode.as_deref() != Some("readOnly");
        let running = *active_turn || RUNNING_STATUSES.contains(&status.as_str());
        // A verifier reading the tree is not writing it: the gate it reviews
        // must still be returned to a second request rather than refused.
        if here && writes && running {
            people.busy = true;
        }
        if !writes || !(here || descendants.contains(id.as_str())) {
            continue;
        }
        let (active, families) = session_history(db, id, harness, since)?;
        if chat || active || running {
            people.families.extend(families);
        }
    }
    Ok(people)
}

/// What a command proves: `cargo check` and a `build` script build the change;
/// `cargo test` and a `test` script test it. Anything else proves neither.
fn command_proves(command: &str) -> (bool, bool) {
    let command = command.trim();
    let build = command.starts_with("cargo check") || command.starts_with("cargo build") || command.ends_with(" run build");
    let test = command.starts_with("cargo test") || command.ends_with(" run test");
    (build, test)
}

/// The newest attempt on a chat, with what reuse needs to judge it.
struct LatestAttempt {
    status: String,
    path: String,
    stamp: RepositoryStamp,
    plans_cross_family_review: bool,
}

fn latest_attempt(db: &Connection, session_id: &str) -> Result<Option<LatestAttempt>, BridgeError> {
    let row: Option<(String, String, String, String, String)> = db
        .query_row(
            "SELECT a.status,a.repository_path,a.repository_head,a.dirty_digest,p.plan FROM eval_attempts a JOIN eval_plans p ON p.id=a.plan_id WHERE a.session_id=?1 ORDER BY a.started_at DESC,a.rowid DESC LIMIT 1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()?;
    Ok(row.map(|(status, path, head, dirty_digest, plan)| LatestAttempt {
        status,
        path,
        stamp: RepositoryStamp { head, dirty_digest },
        plans_cross_family_review: plans_cross_family_review(&plan),
    }))
}

/// Whether a stored plan asks a reviewer from another model family to read
/// the change.
fn plans_cross_family_review(serialized_plan: &str) -> bool {
    serde_json::from_str::<EvalPlan>(serialized_plan).is_ok_and(|plan| {
        plan.checks
            .iter()
            .any(|check| check.kind != EvalKind::Deterministic && check.different_model_family)
    })
}

/// Whether the chat's open gate plans a check that only another model family
/// may pass. A verifier routed for a gate without one may be of any family.
pub fn open_gate_needs_other_family(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    Ok(latest_attempt(db, session_id)?.is_some_and(|attempt| {
        matches!(attempt.status.as_str(), "verifying" | "changes_requested")
            && attempt.plans_cross_family_review
    }))
}

/// The chat's workspace, checkout and the family a single-author gate records,
/// or the refusal for a worker or a chat without a project.
fn session_gate_subject(
    db: &Connection,
    session_id: &str,
) -> Result<Result<(String, std::path::PathBuf, String), VerifyRefusal>, BridgeError> {
    let session: Option<(Option<String>, String, i64)> = db
        .query_row(
            "SELECT workspace_id,harness,COALESCE(depth,0) FROM sessions WHERE id=?1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((workspace_id, harness, depth)) = session else {
        return Err(BridgeError::Invalid("Chat session does not exist".into()));
    };
    if depth != 0 || store::worker_runtime(db, session_id)?.is_some() {
        return Ok(Err(VerifyRefusal::NotTopLevel));
    }
    let Some(workspace_id) = workspace_id.filter(|id| !id.trim().is_empty()) else {
        return Ok(Err(VerifyRefusal::NoProject));
    };
    let Some(path) = store::repository_path_for_session(db, session_id)? else {
        return Ok(Err(VerifyRefusal::NoProject));
    };
    // The family a single-author gate records when only checks run: the
    // latest implementation worker, else the chat. The same source
    // `create_completion_plan` uses.
    let worker: Option<String> = db.query_row(
        "SELECT s.harness FROM worker_runtime r JOIN worker_leases l ON l.session_id=r.session_id JOIN sessions s ON s.id=r.session_id WHERE r.parent_session_id=?1 AND l.role='implementation' ORDER BY r.updated_at DESC LIMIT 1",
        params![session_id],
        |row| row.get(0),
    ).optional()?;
    Ok(Ok((workspace_id, path, worker.unwrap_or(harness))))
}

/// The default base a chat's change is measured from: whether one resolved,
/// the merge base when the branch is ahead of it, and the time authors are
/// counted from (that merge base's commit, or HEAD's for edits alone). No
/// fetch: a person's click must not wait on the network.
fn session_gate_base(path: &Path) -> Result<(bool, Option<String>, Option<chrono::DateTime<Utc>>), BridgeError> {
    let divergence = crate::git::default_base_divergence(path);
    let base_commit = match divergence.base_ref.as_deref() {
        Some(base_ref) if divergence.ahead > 0 => Some(crate::git::merge_base(path, base_ref, "HEAD")?),
        _ => None,
    };
    let since = crate::git::commit_time(path, base_commit.as_deref().unwrap_or("HEAD"));
    Ok((divergence.base_ref.is_some(), base_commit, since))
}

/// Whether a plan runs a build command, and whether it runs a test command.
fn plan_proves(plan: &EvalPlan) -> (bool, bool) {
    plan.checks
        .iter()
        .filter_map(|check| check.command.as_deref())
        .map(command_proves)
        .fold((false, false), |(build, test), (b, t)| (build || b, test || t))
}

/// The latest gate on this same tree when it answers the request: still
/// running, or verified. A full request is answered only by a gate that plans
/// a review from another family.
fn answering_gate(
    db: &Connection,
    session_id: &str,
    path_text: &str,
    stamp: &RepositoryStamp,
    checks_only: bool,
) -> Result<Option<CompletionSummary>, BridgeError> {
    let latest = latest_attempt(db, session_id)?.filter(|attempt| attempt.path == path_text && &attempt.stamp == stamp);
    let Some(attempt) = latest else {
        return Ok(None);
    };
    let live = matches!(attempt.status.as_str(), "verifying" | "changes_requested");
    if !(checks_only || attempt.plans_cross_family_review) || !(live || attempt.status == "verified") {
        return Ok(None);
    }
    latest_summary(db, session_id)?
        .ok_or_else(|| BridgeError::Invalid("completion gate disappeared".into()))
        .map(Some)
}

/// Open a gate over a top-level chat's changes, measured from Git: the commits
/// its branch has over the default branch (from their merge base) plus the
/// working tree. The base is [`crate::git::default_base_divergence`]'s, which
/// skips the branch's own remote copy so pushed commits still count; no base
/// commit is recorded.
///
/// Every refusal returns before anything is written. `verifier_available`
/// answers, under the database lock, whether a reviewer from another family
/// than the implementer would be routed; it is asked only for a full gate,
/// after every other refusal.
pub fn open_session_gate(
    db: &crate::runtime::DbLock,
    session_id: &str,
    checks_only: bool,
    verifier_available: impl FnOnce(&Connection, &str) -> Result<bool, BridgeError>,
) -> Result<SessionGate, BridgeError> {
    let subject = {
        let db = db.lock().unwrap_or_else(PoisonError::into_inner);
        session_gate_subject(&db, session_id)?
    };
    let (workspace_id, path, latest_implementer) = match subject {
        Ok(subject) => subject,
        Err(reason) => return Ok(SessionGate::refused(reason)),
    };
    if crate::git::head_commit(&path).is_none() {
        return Ok(SessionGate::refused(VerifyRefusal::NoProject));
    }
    // A chat whose directory is inside the repository shares the checkout with
    // every session at its root, and the reverse.
    let root = crate::git::checkout_root(&path);
    let roots = std::iter::once(path.as_path()).chain(root.as_deref()).collect::<Vec<_>>();
    let (has_base, base_commit, since) = session_gate_base(&path)?;
    let people = checkout_people(&db.lock().unwrap_or_else(PoisonError::into_inner), session_id, &roots, since)?;
    // Checks run against a tree still being written would stamp a moment, not
    // the finished change.
    if people.busy {
        return Ok(SessionGate::refused(VerifyRefusal::TurnRunning));
    }
    // Without a base, the commits this branch adds cannot be told from the
    // ones it was built on, so "nothing changed" would be a guess.
    if !has_base {
        return Ok(SessionGate::refused(VerifyRefusal::NoBaseBranch));
    }
    let evidence = crate::git::derive_repository_evidence(&path, base_commit.as_deref())?;
    if evidence.is_empty() {
        return Ok(SessionGate::refused(VerifyRefusal::NothingChanged));
    }
    let contract_id = Uuid::new_v4().to_string();
    let plan = session_gate_plan(&contract_id, &path, evidence.changed_paths(), checks_only);
    let (builds, tests) = plan_proves(&plan);
    if checks_only && !builds && !tests {
        return Ok(SessionGate::refused(VerifyRefusal::NoChecksAvailable));
    }
    let implementer = match people.families.len() {
        1 => people.families.iter().next().cloned().unwrap_or_default(),
        _ => normalize_family(&latest_implementer),
    };
    let stamp = repository_stamp(&path)?;
    if stamp.head != evidence.head {
        return Err(stale_repository());
    }
    let path_text = path.to_string_lossy().into_owned();
    let db = db.lock().unwrap_or_else(PoisonError::into_inner);
    if store::repository_path_for_session(&db, session_id)?.as_deref() != Some(path.as_path()) {
        return Err(BridgeError::Invalid("the chat's checkout changed while measuring it".into()));
    }
    if let Some(summary) = answering_gate(&db, session_id, &path_text, &stamp, checks_only)? {
        return Ok(SessionGate::Opened { summary, created: false, base_commit });
    }
    if !checks_only && people.families.len() > 1 {
        return Ok(SessionGate::Refused {
            reason: VerifyRefusal::MixedAuthors,
            message: mixed_authors_message(&people.families),
        });
    }
    if !checks_only && !verifier_available(&db, &implementer)? {
        return Ok(SessionGate::refused(VerifyRefusal::NoEligibleVerifier));
    }
    let acceptance_criteria = [(builds, VERIFY_BUILD_CRITERION), (tests, VERIFY_TESTS_CRITERION), (!checks_only, VERIFY_REVIEW_CRITERION)]
        .into_iter()
        .filter_map(|(recorded, criterion)| recorded.then(|| criterion.to_owned()))
        .collect();
    let contract = CompletionContract {
        id: contract_id,
        workspace_id,
        session_id: session_id.to_owned(),
        schema_version: COMPLETION_SCHEMA_VERSION,
        acceptance_criteria,
        markdown_projection: None,
        markdown_committed: false,
    };
    // `create_flow` supersedes a live gate only when the tree moved; a live
    // gate on this same tree that does not answer the request (checks only,
    // when a review is asked for) gives way here.
    db.execute(
        "UPDATE eval_attempts SET status='superseded',completed_at=?2 WHERE session_id=?1 AND status IN ('verifying','changes_requested')",
        params![session_id, Utc::now().to_rfc3339()],
    )?;
    create_flow(&db, &contract, &plan, session_id, &path_text, &stamp, Some(&implementer))?;
    let summary = latest_summary(&db, session_id)?
        .ok_or_else(|| BridgeError::Invalid("completion gate was not persisted".into()))?;
    Ok(SessionGate::Opened { summary, created: true, base_commit })
}

/// The build and test commands the changed paths call for, plus, for a full
/// gate, exactly one review that must come from another family. Commands that
/// prove neither (the planner's `git diff --check` fallback) are left out, so
/// a gate never reads as checked by them.
fn session_gate_plan(
    contract_id: &str,
    path: &Path,
    changed_paths: Vec<String>,
    checks_only: bool,
) -> EvalPlan {
    let mut result = plan(PlanInput {
        contract_id: contract_id.to_owned(),
        acceptance_criteria: Vec::new(),
        changed_paths,
        repository_commands: Vec::new(),
        repository_root: Some(path.to_path_buf()),
    });
    result.checks.retain(|check| {
        check.kind == EvalKind::Deterministic
            && check.executor == SHELL_EXECUTOR
            && check.command.as_deref().map(command_proves).is_some_and(|(build, test)| build || test)
    });
    if !checks_only {
        result.checks.push(EvalCheck {
            id: VERIFY_REVIEW_CHECK.into(),
            label: "Review by an agent from another model family".into(),
            kind: EvalKind::Scrutiny,
            required: true,
            executor: WORKER_EXECUTOR.into(),
            command: None,
            required_capabilities: vec!["code_review".into()],
            different_model_family: true,
            reason: "a person asked for the changes to be reviewed by another model family".into(),
        });
    }
    result
}

/// Close a gate whose verifier could not start: every check still waiting is
/// recorded as blocked by Bridge, the review with the launch's own reason, and
/// the attempt ends `failed`. The card then says why, the chat is released,
/// and the next request opens a fresh gate instead of returning this one.
pub fn close_gate_after_launch_failure(
    db: &Connection,
    session_id: &str,
    attempt_id: &str,
    reason: &str,
) -> Result<Option<CompletionSummary>, BridgeError> {
    let live: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM eval_attempts WHERE id=?1 AND session_id=?2 AND status IN ('verifying','changes_requested'))",
        params![attempt_id, session_id],
        |row| row.get(0),
    )?;
    if !live {
        return latest_summary(db, session_id);
    }
    let waiting = {
        let mut statement = db.prepare(
            "SELECT check_id,kind,required,executor,command FROM eval_check_runs WHERE attempt_id=?1 AND status IN ('pending','running') ORDER BY rowid",
        )?;
        let rows = statement.query_map(params![attempt_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, bool>(2)?, row.get::<_, String>(3)?, row.get::<_, Option<String>>(4)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    for (check_id, kind, required, executor, command) in waiting {
        let detail = if executor == WORKER_EXECUTOR {
            format!("The reviewer could not start: {reason}")
        } else {
            "Not run: the reviewer could not start, so Bridge closed this gate.".to_owned()
        };
        record_check(
            db,
            attempt_id,
            &CheckRun {
                check_id,
                kind: match kind.as_str() {
                    "scrutiny" => EvalKind::Scrutiny,
                    "user_testing" => EvalKind::UserTesting,
                    _ => EvalKind::Deterministic,
                },
                required,
                status: CheckStatus::Blocked,
                executor: SYSTEM_EXECUTOR.into(),
                command,
                verifier_family: None,
                output_digest: Some(format!("{:x}", Sha256::digest(detail.as_bytes()))),
                detail: Some(detail),
                artifact_refs: vec![],
            },
        )?;
    }
    db.execute(
        "UPDATE eval_attempts SET status='failed',escalation=?3,completed_at=?2 WHERE id=?1",
        params![attempt_id, Utc::now().to_rfc3339(), VERIFIER_LAUNCH_ESCALATION],
    )?;
    store::event(db, "completion", "completion.verifier_launch_failed", session_id, reason)?;
    reconcile_parent_readiness(db, session_id)?;
    latest_summary(db, session_id)
}

fn is_person_started_review(db: &Connection, contract_id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM completion_contracts c, json_each(c.acceptance_criteria) criterion
         WHERE c.id=?1 AND criterion.value=?2)",
        params![contract_id, VERIFY_REVIEW_CRITERION],
        |row| row.get(0),
    )?)
}

/// Close a person's gate whose reviewer is gone without reviewing: a verifier
/// that failed to launch (now, or when its queued launch was dispatched), or
/// one bound to this gate that settled without a result the gate could use
/// (a crash, a usage limit with no failover). `failed_child` names that worker
/// when there is one, and it must be bound to the chat's newest attempt.
///
/// Only a gate opened by "Verify these changes" is closed here: a delegated
/// gate stays with its orchestrator, which may route another verifier. Nothing
/// closes while another verifier for this chat is still live or queued, so a
/// failover that relaunched the review keeps its gate. True when it closed.
pub fn close_session_gate_without_reviewer(
    db: &Connection,
    session_id: &str,
    failed_child: Option<&str>,
    expected_attempt: Option<&str>,
    reason: &str,
) -> Result<bool, BridgeError> {
    let latest: Option<(String, String)> = db
        .query_row(
            "SELECT a.id,p.contract_id FROM eval_attempts a JOIN eval_plans p ON p.id=a.plan_id WHERE a.session_id=?1 AND a.status IN ('verifying','changes_requested') ORDER BY a.started_at DESC,a.rowid DESC LIMIT 1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((attempt_id, contract_id)) = latest else {
        return Ok(false);
    };
    if expected_attempt != Some(attempt_id.as_str()) {
        return Ok(false);
    }
    let review_waiting: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM eval_check_runs WHERE attempt_id=?1 AND check_id=?2 AND status IN ('pending','running'))",
        params![attempt_id, VERIFY_REVIEW_CHECK],
        |row| row.get(0),
    )?;
    if !is_person_started_review(db, &contract_id)? || !review_waiting {
        return Ok(false);
    }
    if let Some(child) = failed_child {
        let bound: Option<Option<String>> = db
            .query_row(
                "SELECT i.verification_attempt_id FROM worker_leases l JOIN worker_completion_inputs i ON i.child_session_id=l.session_id WHERE l.session_id=?1 AND l.role='verification'",
                params![child],
                |row| row.get(0),
            )
            .optional()?;
        if bound.flatten().as_deref() != Some(attempt_id.as_str()) {
            return Ok(false);
        }
    }
    let another_live: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM worker_runtime r JOIN worker_leases l ON l.session_id=r.session_id JOIN worker_completion_inputs i ON i.child_session_id=r.session_id WHERE r.parent_session_id=?1 AND l.role='verification' AND r.session_id IS NOT ?2 AND i.verification_attempt_id=?3 AND r.lifecycle_state NOT IN ('failed','completed','cancelled'))
            OR EXISTS(SELECT 1 FROM worker_queue WHERE parent_session_id=?1
              AND (queue_status IN ('queued','blocked_on_human') OR (queue_status='dispatching' AND dispatched_session_id IS NULL))
              AND CASE WHEN json_valid(request) THEN
                  json_extract(request,'$.role')='verification' AND json_extract(request,'$.bridgeVerificationAttemptId')=?3 END)",
        params![session_id, failed_child, attempt_id],
        |row| row.get(0),
    )?;
    if another_live {
        return Ok(false);
    }
    close_gate_after_launch_failure(db, session_id, &attempt_id, reason)?;
    Ok(true)
}

fn settle_verification_result(
    db: &Connection,
    child_session_id: &str,
    context: &WorkerCompletionContext,
    request: &DelegationRequest,
    result: &WorkerResult,
    repository_path: &str,
    current_repository: &RepositoryStamp,
) -> Result<Option<CompletionSummary>, BridgeError> {
    let Some(summary) = latest_summary(db, &context.parent_session_id)? else {
        return Err(BridgeError::Invalid(
            "verification worker completed without an active completion gate".into(),
        ));
    };
    if !confirm_attempt_stamp(db, &summary.attempt_id, repository_path, current_repository)? {
        return latest_summary(db, &context.parent_session_id);
    }
    if result.status != WorkerResultStatus::Completed
        && is_person_started_review(db, &summary.contract_id)?
    {
        let reason = result.risks.first().filter(|risk| !risk.trim().is_empty())
            .unwrap_or(&result.summary);
        close_session_gate_without_reviewer(
            db,
            &context.parent_session_id,
            Some(child_session_id),
            Some(&summary.attempt_id),
            &crate::live_turn::launch_failure_cause(reason),
        )?;
        return latest_summary(db, &context.parent_session_id);
    }
    let digest = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(result).map_err(|error| BridgeError::Invalid(error.to_string()))?
        )
    );
    let mut updated = 0usize;
    // Deterministic checks planned as `bridge.shell` belong to the check runner:
    // a worker's `tests[]` entry is a claim, and hashing the JSON it arrived in
    // does not make it evidence. Only non-shell deterministic checks — ones with
    // no executor of their own — can be settled from a typed result.
    for check in summary.checks.iter().filter(|check| {
        check.kind == EvalKind::Deterministic
            && check.status != CheckStatus::Passed
            && check.executor != SHELL_EXECUTOR
    }) {
        if let Some(test) = result
            .tests
            .iter()
            .find(|test| Some(test.command.as_str()) == check.command.as_deref())
        {
            let status = match test.status {
                TestStatus::Passed => CheckStatus::Passed,
                TestStatus::Failed => CheckStatus::Failed,
                TestStatus::Skipped => CheckStatus::Skipped,
            };
            record_check(
                db,
                &summary.attempt_id,
                &CheckRun {
                    check_id: check.check_id.clone(),
                    kind: check.kind,
                    required: check.required,
                    status,
                    executor: WORKER_RESULT_EXECUTOR.into(),
                    command: check.command.clone(),
                    verifier_family: Some(context.harness.clone()),
                    detail: test.detail.clone(),
                    output_digest: Some(digest.clone()),
                    artifact_refs: vec![],
                },
            )?;
            updated += 1;
        }
    }
    let request_text = format!(
        "{} {} {}",
        request.objective,
        request.acceptance_criteria.join(" "),
        request.verification.join(" ")
    )
    .to_ascii_lowercase();
    let unresolved_semantic = summary
        .checks
        .iter()
        .filter(|check| {
            check.kind != EvalKind::Deterministic && check.status != CheckStatus::Passed
        })
        .collect::<Vec<_>>();
    let semantic = unresolved_semantic
        .iter()
        .find(|check| request_text.contains(&check.check_id.to_ascii_lowercase()))
        .copied()
        .or_else(|| {
            unresolved_semantic
                .iter()
                .find(|check| {
                    check.kind == EvalKind::UserTesting
                        && [
                            "user journey",
                            "browser",
                            "playwright",
                            "screen",
                            "console",
                            "network",
                        ]
                        .iter()
                        .any(|term| request_text.contains(term))
                })
                .copied()
        })
        .or_else(|| {
            unresolved_semantic
                .iter()
                .find(|check| {
                    check.kind == EvalKind::Scrutiny
                        && ["scrutiny", "review", "test quality", "code review"]
                            .iter()
                            .any(|term| request_text.contains(term))
                })
                .copied()
        })
        .or_else(|| unresolved_semantic.first().copied());
    if let Some(check) = semantic {
        let status = match result.status {
            WorkerResultStatus::Completed
                if result.risks.is_empty() && result.remaining_work.is_empty() =>
            {
                CheckStatus::Passed
            }
            WorkerResultStatus::Completed => CheckStatus::Failed,
            WorkerResultStatus::Failed => CheckStatus::Failed,
            WorkerResultStatus::Cancelled
            | WorkerResultStatus::Blocked
            | WorkerResultStatus::NeedsDelegation
            // Blocked, not failed: the work may well be fine, but nothing
            // readable came back to judge it by.
            | WorkerResultStatus::ProtocolInvalid => CheckStatus::Blocked,
        };
        let mut detail = result.summary.clone();
        if !result.risks.is_empty() {
            detail.push_str(&format!("\nRisks: {}", result.risks.join(" | ")));
        }
        if !result.remaining_work.is_empty() {
            detail.push_str(&format!(
                "\nRemaining: {}",
                result.remaining_work.join(" | ")
            ));
        }
        record_check(
            db,
            &summary.attempt_id,
            &CheckRun {
                check_id: check.check_id.clone(),
                kind: check.kind,
                required: check.required,
                status,
                executor: WORKER_RESULT_EXECUTOR.into(),
                command: None,
                verifier_family: Some(context.harness.clone()),
                detail: Some(detail),
                output_digest: Some(digest.clone()),
                artifact_refs: vec![],
            },
        )?;
        updated += 1;
    }
    if updated == 0 {
        // Blocking a shell check here would be the same trust violation, so the
        // fallback only touches checks a worker is allowed to settle. Any shell
        // check left pending is the runner's, or the deadline's.
        if let Some(check) = summary.checks.iter().find(|check| {
            check.required
                && check.status != CheckStatus::Passed
                && check.executor != SHELL_EXECUTOR
        }) {
            record_check(
                db,
                &summary.attempt_id,
                &CheckRun {
                    check_id: check.check_id.clone(),
                    kind: check.kind,
                    required: true,
                    status: CheckStatus::Blocked,
                    executor: WORKER_RESULT_EXECUTOR.into(),
                    command: check.command.clone(),
                    verifier_family: Some(context.harness.clone()),
                    detail: Some("Verification worker returned no matching typed evidence".into()),
                    output_digest: Some(digest),
                    artifact_refs: vec![],
                },
            )?;
        }
    }
    for (index, finding) in result
        .risks
        .iter()
        .chain(&result.remaining_work)
        .enumerate()
    {
        db.execute(
            "INSERT INTO eval_findings(id,attempt_id,check_id,severity,summary,affected_paths,created_at) VALUES(?1,?2,'verification-worker',?3,?4,?5,?6)",
            params![Uuid::new_v4().to_string(), summary.attempt_id, if index < result.risks.len() { "warning" } else { "info" }, finding, serde_json::to_string(&result.files_changed).unwrap_or_else(|_| "[]".into()), Utc::now().to_rfc3339()],
        )?;
    }
    finalize(db, &summary.attempt_id, current_repository)?;
    latest_summary(db, &context.parent_session_id)
}

pub fn record_gate_error(
    db: &Connection,
    child_session_id: &str,
    message: &str,
) -> Result<Option<CompletionSummary>, BridgeError> {
    let Some(context) = worker_completion_context(db, child_session_id)? else {
        return Ok(None);
    };
    if context.role != "implementation" {
        return Ok(None);
    }
    let repository_path = context
        .worktree_path
        .or(context.parent_path)
        .unwrap_or_else(|| ".".into());
    let repository = RepositoryStamp {
        head: UNAVAILABLE_REPOSITORY.into(),
        dirty_digest: format!("{:x}", Sha256::digest(message.as_bytes())),
    };
    let contract = CompletionContract {
        id: Uuid::new_v4().to_string(),
        workspace_id: context.workspace_id,
        session_id: context.parent_session_id.clone(),
        schema_version: COMPLETION_SCHEMA_VERSION,
        acceptance_criteria: vec!["Resolve completion gate creation failure".into()],
        markdown_projection: None,
        markdown_committed: false,
    };
    let plan = EvalPlan {
        id: Uuid::new_v4().to_string(),
        contract_id: contract.id.clone(),
        schema_version: COMPLETION_SCHEMA_VERSION,
        risk: RiskTier::High,
        checks: vec![EvalCheck {
            id: "gate-error".into(),
            label: "Completion gate creation failed".into(),
            kind: EvalKind::Deterministic,
            required: true,
            executor: SYSTEM_EXECUTOR.into(),
            command: None,
            required_capabilities: vec![],
            different_model_family: false,
            reason: "Bridge could not construct the required completion gate".into(),
        }],
    };
    let attempt_id = create_flow(
        db,
        &contract,
        &plan,
        &context.parent_session_id,
        &repository_path,
        &repository,
        Some(&context.harness),
    )?;
    db.execute(
        "UPDATE eval_attempts SET status='superseded',completed_at=?3 WHERE session_id=?1 AND id<>?2 AND status IN ('verifying','changes_requested','failed')",
        params![context.parent_session_id, attempt_id, Utc::now().to_rfc3339()],
    )?;
    record_check(
        db,
        &attempt_id,
        &CheckRun {
            check_id: "gate-error".into(),
            kind: EvalKind::Deterministic,
            required: true,
            status: CheckStatus::Blocked,
            executor: SYSTEM_EXECUTOR.into(),
            command: None,
            verifier_family: None,
            detail: Some(message.into()),
            output_digest: Some(format!("{:x}", Sha256::digest(message.as_bytes()))),
            artifact_refs: vec![],
        },
    )?;
    db.execute(
        "UPDATE eval_attempts SET status='failed' WHERE id=?1",
        params![attempt_id],
    )?;
    latest_summary(db, &context.parent_session_id)
}

fn parse_verdict(value: &str) -> CompletionVerdict {
    match value {
        "changes_requested" => CompletionVerdict::ChangesRequested,
        "verified" => CompletionVerdict::Verified,
        "waived" => CompletionVerdict::Waived,
        "failed" => CompletionVerdict::Failed,
        "superseded" => CompletionVerdict::Superseded,
        _ => CompletionVerdict::Verifying,
    }
}

fn map_check_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<CheckRun> {
    let kind: String = row.get(1)?;
    let status: String = row.get(3)?;
    Ok(CheckRun {
        check_id: row.get(0)?,
        kind: match kind.as_str() {
            "scrutiny" => EvalKind::Scrutiny,
            "user_testing" => EvalKind::UserTesting,
            _ => EvalKind::Deterministic,
        },
        required: row.get(2)?,
        status: match status.as_str() {
            "running" => CheckStatus::Running,
            "passed" => CheckStatus::Passed,
            "failed" => CheckStatus::Failed,
            "skipped" => CheckStatus::Skipped,
            "blocked" => CheckStatus::Blocked,
            "stale" => CheckStatus::Stale,
            _ => CheckStatus::Pending,
        },
        executor: row.get(4)?,
        command: row.get(5)?,
        verifier_family: row.get(6)?,
        detail: row.get(7)?,
        output_digest: row.get(8)?,
        artifact_refs: serde_json::from_str(&row.get::<_, String>(9)?).unwrap_or_default(),
    })
}

pub fn save_plan(db: &Connection, plan: &EvalPlan) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO eval_plans(id,contract_id,schema_version,risk,plan,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![plan.id, plan.contract_id, plan.schema_version, plan.risk.as_str(), serde_json::to_string(plan).map_err(|error| BridgeError::Invalid(error.to_string()))?, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

pub fn create_flow(
    db: &Connection,
    contract: &CompletionContract,
    plan: &EvalPlan,
    session_id: &str,
    repository_path: &str,
    repository: &RepositoryStamp,
    implementer_family: Option<&str>,
) -> Result<String, BridgeError> {
    if contract.acceptance_criteria.is_empty() || plan.contract_id != contract.id {
        return Err(BridgeError::Invalid(
            "completion flow requires a non-empty contract and its matching eval plan".into(),
        ));
    }
    repository.validate()?;
    if repository_path.trim().is_empty() {
        return Err(BridgeError::Invalid(
            "completion flow requires the exact repository path being evaluated".into(),
        ));
    }
    let now = Utc::now().to_rfc3339();
    let attempt_id = Uuid::new_v4().to_string();
    let transaction = db.unchecked_transaction()?;
    transaction.execute(
        "INSERT INTO completion_contracts(id,workspace_id,session_id,schema_version,acceptance_criteria,markdown_projection,markdown_committed,status,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,'active',?8,?8)",
        params![contract.id, contract.workspace_id, contract.session_id, contract.schema_version, serde_json::to_string(&contract.acceptance_criteria).map_err(|error| BridgeError::Invalid(error.to_string()))?, contract.markdown_projection, contract.markdown_committed, now],
    )?;
    transaction.execute(
        "INSERT INTO eval_plans(id,contract_id,schema_version,risk,plan,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![plan.id, plan.contract_id, plan.schema_version, plan.risk.as_str(), serde_json::to_string(plan).map_err(|error| BridgeError::Invalid(error.to_string()))?, now],
    )?;
    transaction.execute(
        "UPDATE eval_attempts SET status='superseded',completed_at=?2 WHERE session_id=?1 AND status IN ('verifying','changes_requested') AND (repository_head<>?3 OR dirty_digest<>?4 OR repository_path<>?5)",
        params![session_id, now, repository.head, repository.dirty_digest, repository_path],
    )?;
    transaction.execute(
        "INSERT INTO eval_attempts(id,plan_id,session_id,repository_head,dirty_digest,repository_path,status,implementer_family,started_at) VALUES(?1,?2,?3,?4,?5,?6,'verifying',?7,?8)",
        params![attempt_id, plan.id, session_id, repository.head, repository.dirty_digest, repository_path, implementer_family, now],
    )?;
    for check in &plan.checks {
        transaction.execute(
            "INSERT INTO eval_check_runs(id,attempt_id,check_id,kind,required,status,executor,command,artifact_refs) VALUES(?1,?2,?3,?4,?5,'pending',?6,?7,'[]')",
            params![Uuid::new_v4().to_string(), attempt_id, check.id, check.kind.as_str(), check.required, check.executor, check.command],
        )?;
    }
    transaction.execute(
        "UPDATE sessions SET status='waiting' WHERE id=?1 AND status IN ('idle','ready')",
        params![session_id],
    )?;
    transaction.commit()?;
    Ok(attempt_id)
}

pub fn begin_attempt(
    db: &Connection,
    plan: &EvalPlan,
    session_id: &str,
    repository_path: &str,
    repository: &RepositoryStamp,
    implementer_family: Option<&str>,
) -> Result<String, BridgeError> {
    repository.validate()?;
    if repository_path.trim().is_empty() {
        return Err(BridgeError::Invalid(
            "verification attempt requires a repository path".into(),
        ));
    }
    let id = Uuid::new_v4().to_string();
    let transaction = db.unchecked_transaction()?;
    transaction.execute(
        "UPDATE eval_attempts SET status='superseded',completed_at=?2 WHERE session_id=?1 AND status IN ('verifying','changes_requested') AND (repository_head<>?3 OR dirty_digest<>?4 OR repository_path<>?5)",
        params![session_id, Utc::now().to_rfc3339(), repository.head, repository.dirty_digest, repository_path],
    )?;
    transaction.execute(
        "INSERT INTO eval_attempts(id,plan_id,session_id,repository_head,dirty_digest,repository_path,status,implementer_family,started_at) VALUES(?1,?2,?3,?4,?5,?6,'verifying',?7,?8)",
        params![id, plan.id, session_id, repository.head, repository.dirty_digest, repository_path, implementer_family, Utc::now().to_rfc3339()],
    )?;
    for check in &plan.checks {
        transaction.execute(
            "INSERT INTO eval_check_runs(id,attempt_id,check_id,kind,required,status,executor,command,artifact_refs) VALUES(?1,?2,?3,?4,?5,'pending',?6,?7,'[]')",
            params![Uuid::new_v4().to_string(), id, check.id, check.kind.as_str(), check.required, check.executor, check.command],
        )?;
    }
    transaction.commit()?;
    Ok(id)
}

pub fn record_check(db: &Connection, attempt_id: &str, run: &CheckRun) -> Result<(), BridgeError> {
    let attempt: Option<(String, String, Option<String>, String)> = db
        .query_row(
            "SELECT a.repository_head,a.dirty_digest,a.implementer_family,p.plan FROM eval_attempts a JOIN eval_plans p ON p.id=a.plan_id WHERE a.id=?1 AND a.status NOT IN ('verified','waived','superseded') AND (a.status<>'failed' OR a.escalation IS NULL)",
            params![attempt_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((_, _, implementer_family, serialized_plan)) = attempt else {
        return Err(BridgeError::Invalid(
            "check result targets a terminal or unknown verification attempt".into(),
        ));
    };
    let plan: EvalPlan = serde_json::from_str(&serialized_plan)
        .map_err(|error| BridgeError::Invalid(format!("stored eval plan is malformed: {error}")))?;
    let check = plan
        .checks
        .iter()
        .find(|check| check.id == run.check_id)
        .ok_or_else(|| {
            BridgeError::Invalid(format!(
                "unknown check {} for verification attempt",
                run.check_id
            ))
        })?;
    // `bridge.system` is Bridge reporting on its own machinery — a deadline that
    // expired, a gate it could not build. Those are never passes, so it must not
    // become a way to mark any check passed without an executor having run it.
    if run.executor == SYSTEM_EXECUTOR && run.status == CheckStatus::Passed {
        return Err(BridgeError::Invalid(format!(
            "{SYSTEM_EXECUTOR} records why a check could not run; it cannot pass check {}",
            run.check_id
        )));
    }
    // A `bridge.shell` check is proven by running the command. A digest of a
    // worker's JSON says only which message arrived, so worker-reported evidence
    // may never resolve one — the runner must, or the deadline must fail it.
    if check.executor == SHELL_EXECUTOR
        && !matches!(run.executor.as_str(), SHELL_EXECUTOR | SYSTEM_EXECUTOR)
    {
        return Err(BridgeError::Invalid(format!(
            "check {} is a {SHELL_EXECUTOR} command; evidence from {} cannot satisfy it",
            run.check_id, run.executor
        )));
    }
    if run.status == CheckStatus::Passed && check.different_model_family {
        // Compared exactly as `reviewed` compares them, so a family recorded
        // with stray spaces or capitals cannot pass here and fail there.
        let verifier = run
            .verifier_family
            .as_deref()
            .map(normalize_family)
            .filter(|value| !value.is_empty());
        let implementer = implementer_family
            .as_deref()
            .map(normalize_family)
            .filter(|value| !value.is_empty());
        if verifier.is_none() || implementer.is_none() || verifier == implementer {
            return Err(BridgeError::Invalid(
                "independent verifier evidence must come from a different model family".into(),
            ));
        }
    }
    if run.status == CheckStatus::Passed
        && run
            .output_digest
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .is_none()
    {
        return Err(BridgeError::Invalid(
            "passing check evidence requires an output digest produced by the executor".into(),
        ));
    }
    let detail = run.detail.as_deref().map(|value| {
        let mut bounded = value.chars().take(8_192).collect::<String>();
        if value.chars().count() > 8_192 {
            bounded.push_str("\n[output truncated by Bridge]");
        }
        bounded
    });
    let updated = db.execute(
        "UPDATE eval_check_runs SET status=?3,verifier_family=?4,detail=?5,output_digest=?6,artifact_refs=?7,started_at=COALESCE(started_at,?8),completed_at=?8 WHERE attempt_id=?1 AND check_id=?2",
        params![attempt_id, run.check_id, run.status.as_str(), run.verifier_family, detail, run.output_digest, serde_json::to_string(&run.artifact_refs).map_err(|error| BridgeError::Invalid(error.to_string()))?, Utc::now().to_rfc3339()],
    )?;
    if updated != 1 {
        return Err(BridgeError::Invalid(
            "check result did not update exactly one planned check".into(),
        ));
    }
    Ok(())
}

pub fn finalize(
    db: &Connection,
    attempt_id: &str,
    current_repository: &RepositoryStamp,
) -> Result<ProofBundle, BridgeError> {
    current_repository.validate()?;
    let (contract_id, head, dirty, repository_path, implementer_family): (String, String, String, String, Option<String>) = db.query_row(
        "SELECT p.contract_id,a.repository_head,a.dirty_digest,a.repository_path,a.implementer_family FROM eval_attempts a JOIN eval_plans p ON p.id=a.plan_id WHERE a.id=?1",
        params![attempt_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    )?;
    if !compare_repository_stamp(db, attempt_id, &head, &dirty, current_repository)? {
        return Err(stale_repository());
    }
    let mut statement = db.prepare(
        "SELECT check_id,kind,required,status,executor,command,verifier_family,detail,output_digest,artifact_refs FROM eval_check_runs WHERE attempt_id=?1 ORDER BY rowid",
    )?;
    let checks = statement
        .query_map(params![attempt_id], map_check_run)?
        .collect::<Result<Vec<_>, _>>()?;
    let mut waiver_statement = db.prepare(
        "SELECT check_ids,reason FROM eval_waivers WHERE attempt_id=?1 AND repository_head=?2 AND dirty_digest=?3 ORDER BY created_at,rowid",
    )?;
    let waivers = waiver_statement
        .query_map(params![attempt_id, head, dirty], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut waived_check_ids = HashSet::new();
    let mut waiver_reasons = Vec::new();
    for (serialized_ids, reason) in waivers {
        waived_check_ids
            .extend(serde_json::from_str::<Vec<String>>(&serialized_ids).unwrap_or_default());
        waiver_reasons.push(reason);
    }
    let waiver_reason = (!waiver_reasons.is_empty()).then(|| waiver_reasons.join(" | "));
    let blockers = checks
        .iter()
        .filter(|run| run.required && run.status != CheckStatus::Passed)
        .collect::<Vec<_>>();
    let verdict = if blockers.is_empty() {
        CompletionVerdict::Verified
    } else if blockers
        .iter()
        .all(|run| waived_check_ids.contains(&run.check_id))
    {
        CompletionVerdict::Waived
    } else if blockers.iter().any(|run| run.status == CheckStatus::Failed) {
        CompletionVerdict::ChangesRequested
    } else {
        CompletionVerdict::Verifying
    };
    let failed_or_skipped = checks
        .iter()
        .filter(|run| {
            matches!(
                run.status,
                CheckStatus::Failed
                    | CheckStatus::Skipped
                    | CheckStatus::Blocked
                    | CheckStatus::Stale
            )
        })
        .map(|run| run.check_id.clone())
        .collect();
    let bundle = ProofBundle {
        schema_version: COMPLETION_SCHEMA_VERSION,
        attempt_id: attempt_id.into(),
        contract_id,
        repository: current_repository.clone(),
        repository_path,
        verdict,
        implementer_family,
        checks,
        failed_or_skipped,
        waiver_reason,
    };
    let serialized =
        serde_json::to_string(&bundle).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let digest = format!("{:x}", Sha256::digest(serialized.as_bytes()));
    let transaction = db.unchecked_transaction()?;
    transaction.execute(
        "UPDATE eval_attempts SET status=?2,completed_at=CASE WHEN ?2 IN ('verified','waived') THEN ?3 ELSE NULL END WHERE id=?1",
        params![attempt_id, verdict.as_str(), Utc::now().to_rfc3339()],
    )?;
    transaction.execute(
        "INSERT INTO proof_bundles(id,attempt_id,schema_version,verdict,bundle,bundle_digest,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(attempt_id) DO UPDATE SET verdict=excluded.verdict,bundle=excluded.bundle,bundle_digest=excluded.bundle_digest,created_at=excluded.created_at",
        params![Uuid::new_v4().to_string(), attempt_id, COMPLETION_SCHEMA_VERSION, verdict.as_str(), serialized, digest, Utc::now().to_rfc3339()],
    )?;
    transaction.commit()?;
    Ok(bundle)
}

pub(crate) fn stale_repository() -> BridgeError {
    BridgeError::Invalid("repository changed after evaluation; prior proof is stale".into())
}

fn compare_repository_stamp(
    db: &Connection,
    attempt_id: &str,
    head: &str,
    digest: &str,
    current: &RepositoryStamp,
) -> Result<bool, BridgeError> {
    if head == UNAVAILABLE_REPOSITORY {
        return Err(BridgeError::Invalid("this attempt has no repository revision to prove".into()));
    }
    if head == current.head && digest == current.dirty_digest {
        return Ok(true);
    }
    db.execute(
        "UPDATE eval_attempts SET status='superseded',completed_at=?2 WHERE id=?1 AND status<>'superseded'",
        params![attempt_id, Utc::now().to_rfc3339()],
    )?;
    Ok(false)
}

/// Check the observation still belongs to the checkout recorded for this
/// attempt before applying evidence gathered while the database was unlocked.
pub(crate) fn confirm_attempt_stamp(
    db: &Connection,
    attempt_id: &str,
    path: &str,
    current: &RepositoryStamp,
) -> Result<bool, BridgeError> {
    let (session, stored_path, head, digest, can_compare): (String, String, String, String, bool) = db.query_row(
        "SELECT a.session_id,a.repository_path,a.repository_head,a.dirty_digest,
                a.status IN ('verifying','changes_requested','failed') AND NOT EXISTS(
                    SELECT 1 FROM eval_check_runs r WHERE r.attempt_id=a.id
                      AND r.check_id='gate-error' AND r.executor='bridge.system')
         FROM eval_attempts a WHERE a.id=?1",
        params![attempt_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    )?;
    if !can_compare {
        return Err(BridgeError::Invalid("this attempt cannot receive repository evidence".into()));
    }
    if path != stored_path {
        return Err(BridgeError::Invalid("the checkout for this verification attempt changed".into()));
    }
    let matches = compare_repository_stamp(db, attempt_id, &head, &digest, current)?;
    if !matches {
        reconcile_parent_readiness(db, &session)?;
    }
    Ok(matches)
}

/// A human may dismiss the system's gate error so the parent can continue.
/// The dismissal has no measured checkout and creates no proof bundle.
pub(crate) fn waive_gate_error(
    db: &Connection,
    attempt_id: &str,
    check_ids: &[String],
    reason: &str,
    granted_by: &str,
) -> Result<bool, BridgeError> {
    if check_ids != ["gate-error"] {
        return Ok(false);
    }
    let repository: Option<RepositoryStamp> = db.query_row(
        "SELECT a.repository_head,a.dirty_digest FROM eval_attempts a JOIN eval_check_runs r ON r.attempt_id=a.id
         WHERE a.id=?1 AND a.status='failed' AND a.escalation IS NULL
           AND r.check_id='gate-error' AND r.executor='bridge.system' AND r.status='blocked'
           AND (SELECT COUNT(*) FROM eval_check_runs WHERE attempt_id=a.id)=1",
        params![attempt_id],
        |row| Ok(RepositoryStamp { head: row.get(0)?, dirty_digest: row.get(1)? }),
    ).optional()?;
    let Some(repository) = repository else {
        return Ok(false);
    };
    // Earlier Bridge versions sometimes stored a porcelain stamp for the
    // synthetic gate error. Use the stored identity only for this dismissal.
    let transaction = db.unchecked_transaction()?;
    waive(&transaction, attempt_id, check_ids, reason, granted_by, &repository)?;
    transaction.execute(
        "UPDATE eval_attempts SET status='waived',completed_at=?2 WHERE id=?1",
        params![attempt_id, Utc::now().to_rfc3339()],
    )?;
    transaction.commit()?;
    Ok(true)
}

pub fn waive(
    db: &Connection,
    attempt_id: &str,
    check_ids: &[String],
    reason: &str,
    granted_by: &str,
    repository: &RepositoryStamp,
) -> Result<(), BridgeError> {
    if check_ids.is_empty() || reason.trim().is_empty() || granted_by.trim().is_empty() {
        return Err(BridgeError::Invalid(
            "waiver requires scoped checks, a reason, and a human actor".into(),
        ));
    }
    repository.validate()?;
    let expected: (String, String) = db.query_row(
        "SELECT repository_head,dirty_digest FROM eval_attempts WHERE id=?1 AND status NOT IN ('verified','waived','superseded')",
        params![attempt_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if expected.0 != repository.head || expected.1 != repository.dirty_digest {
        return Err(BridgeError::Invalid(
            "waiver repository stamp does not match the active verification attempt".into(),
        ));
    }
    if check_ids.iter().collect::<HashSet<_>>().len() != check_ids.len() {
        return Err(BridgeError::Invalid(
            "waiver check scope contains duplicates".into(),
        ));
    }
    for check_id in check_ids {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM eval_check_runs WHERE attempt_id=?1 AND check_id=?2 AND required=1 AND status!='passed')",
            params![attempt_id, check_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(BridgeError::Invalid(format!(
                "waiver check {check_id} is not an unresolved required check"
            )));
        }
    }
    db.execute(
        "INSERT INTO eval_waivers(id,attempt_id,check_ids,reason,granted_by,repository_head,dirty_digest,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![Uuid::new_v4().to_string(), attempt_id, serde_json::to_string(check_ids).map_err(|error| BridgeError::Invalid(error.to_string()))?, reason.trim(), granted_by.trim(), repository.head, repository.dirty_digest, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    fn create_from_worker_result(
        db: &Connection,
        child_session_id: &str,
        result: &WorkerResult,
        available_capabilities: &HashSet<String>,
    ) -> Result<Option<CompletionSummary>, BridgeError> {
        let context = worker_completion_context(db, child_session_id)?;
        let attempt_id = context.as_ref().and_then(|context| context.verification_attempt_id.as_deref());
        let Some((context, path)) = worker_result_checkout(db, child_session_id, result, attempt_id)? else {
            return Ok(None);
        };
        let stamp = repository_stamp(Path::new(&path))?;
        apply_worker_result(db, child_session_id, context, &path, &stamp, result, available_capabilities)
    }

    fn fixture() -> Connection {
        let db = store::open(std::path::Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','p','/tmp/p','now')",
            [],
        )
        .unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','x','w','main','/tmp/w','idle','now')", []).unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,continuation_fidelity) VALUES('s','w','codex','s','idle','estimated','orchestrator','native')", []).unwrap();
        db
    }

    fn contract() -> CompletionContract {
        CompletionContract {
            id: "contract".into(),
            workspace_id: "w".into(),
            session_id: "s".into(),
            schema_version: 1,
            acceptance_criteria: vec!["Router dialog saves preferences".into()],
            markdown_projection: None,
            markdown_committed: false,
        }
    }

    #[test]
    fn planner_selects_independent_scrutiny_and_browser_journey() {
        let repository = tempfile::tempdir().unwrap();
        std::fs::write(
            repository.path().join("package.json"),
            r#"{"scripts":{"build":"vite build","test":"vitest run"}}"#,
        )
        .unwrap();
        std::fs::write(repository.path().join("bun.lock"), "{}").unwrap();
        let result = plan(PlanInput {
            contract_id: "c".into(),
            acceptance_criteria: vec!["User opens the dialog".into()],
            changed_paths: vec![
                "src/components/Dialog.tsx".into(),
                "src-tauri/src/policy.rs".into(),
            ],
            repository_commands: vec![],
            repository_root: Some(repository.path().to_path_buf()),
        });
        assert_eq!(result.risk, RiskTier::High);
        assert!(result
            .checks
            .iter()
            .any(|check| check.kind == EvalKind::Scrutiny && check.different_model_family));
        assert!(result
            .checks
            .iter()
            .any(|check| check.kind == EvalKind::UserTesting
                && check.required_capabilities.contains(&"browser".into())));
        assert!(result
            .checks
            .iter()
            .any(|check| check.command.as_deref() == Some("bun run build")));
    }

    #[test]
    fn rust_changes_verify_the_whole_cargo_workspace() {
        // Without --workspace, cargo at the workspace root only exercises the
        // bridge-deck shell and silently skips every bridge-core test.
        let repository = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(repository.path().join("src-tauri")).unwrap();
        std::fs::write(
            repository.path().join("src-tauri/Cargo.toml"),
            "[workspace]\nmembers = []\n",
        )
        .unwrap();
        let result = plan(PlanInput {
            contract_id: "c".into(),
            acceptance_criteria: vec!["Worker pool retries stalled workers".into()],
            changed_paths: vec!["src-tauri/bridge-core/src/worker_pool.rs".into()],
            repository_commands: vec![],
            repository_root: Some(repository.path().to_path_buf()),
        });
        assert!(result.checks.iter().any(|check| check.command.as_deref()
            == Some("cargo test --manifest-path src-tauri/Cargo.toml --workspace")));
        assert!(result.checks.iter().any(|check| check.command.as_deref()
            == Some("cargo check --manifest-path src-tauri/Cargo.toml --workspace")));
    }

    #[test]
    fn json_only_changes_do_not_invent_javascript_checks() {
        let repository = tempfile::tempdir().unwrap();
        let result = plan(PlanInput {
            contract_id: "c".into(),
            acceptance_criteria: vec!["Settings file stays valid".into()],
            changed_paths: vec!["config/settings.json".into()],
            repository_commands: vec![],
            repository_root: Some(repository.path().to_path_buf()),
        });
        let commands = result
            .checks
            .iter()
            .filter_map(|check| check.command.clone())
            .collect::<Vec<_>>();
        assert_eq!(commands, vec!["git diff --check".to_string()]);
    }

    #[test]
    fn javascript_checks_follow_the_repository_package_manager_and_scripts() {
        let repository = tempfile::tempdir().unwrap();
        std::fs::write(
            repository.path().join("package.json"),
            r#"{"scripts":{"build":"vite build"}}"#,
        )
        .unwrap();
        std::fs::write(repository.path().join("package-lock.json"), "{}").unwrap();
        let result = plan(PlanInput {
            contract_id: "c".into(),
            acceptance_criteria: vec!["Build the page".into()],
            changed_paths: vec!["web/src/page.ts".into(), "web/package.json".into()],
            repository_commands: vec![],
            repository_root: Some(repository.path().to_path_buf()),
        });
        let commands = result
            .checks
            .iter()
            .filter_map(|check| check.command.clone())
            .collect::<Vec<_>>();
        assert!(
            commands.iter().any(|command| command.starts_with("npm ")),
            "npm project must not be planned with Bun: {commands:?}"
        );
        assert!(commands.iter().any(|command| command.ends_with("run build")));
        // No test script was declared, so no test command may be invented.
        assert!(!commands.iter().any(|command| command.ends_with("run test")));
    }

    #[test]
    fn root_cargo_package_is_checked_at_the_repository_root() {
        let repository = tempfile::tempdir().unwrap();
        std::fs::write(repository.path().join("Cargo.toml"), "[package]\nname = \"probe\"\n").unwrap();
        std::fs::create_dir_all(repository.path().join("src")).unwrap();
        std::fs::write(repository.path().join("src/main.rs"), "fn main() {}").unwrap();
        let result = plan(PlanInput {
            contract_id: "c".into(),
            acceptance_criteria: vec!["Probe compiles".into()],
            changed_paths: vec!["Cargo.toml".into(), "src/main.rs".into()],
            repository_commands: vec![],
            repository_root: Some(repository.path().to_path_buf()),
        });
        let commands = result
            .checks
            .iter()
            .filter_map(|check| check.command.clone())
            .collect::<Vec<_>>();
        assert!(commands.contains(&"cargo check --workspace".to_string()));
        assert!(commands.contains(&"cargo test --workspace".to_string()));
        assert!(commands
            .iter()
            .all(|command| !command.contains("src-tauri/Cargo.toml")));
    }

    #[test]
    fn verification_prose_is_routed_to_a_verifier_not_a_shell_check() {
        let repository = tempfile::tempdir().unwrap();
        std::fs::write(
            repository.path().join("package.json"),
            r#"{"scripts":{"test":"vitest run"}}"#,
        )
        .unwrap();
        std::fs::write(repository.path().join("bun.lock"), "{}").unwrap();
        let result = plan(PlanInput {
            contract_id: "c".into(),
            acceptance_criteria: vec!["Marker changes".into()],
            changed_paths: vec!["probe.mjs".into()],
            repository_commands: vec![
                "Confirm the probe.mjs string change by reading the file".into(),
                "Record the cargo --version output or exact denial verbatim".into(),
                "run the auth test suite".into(),
                "bun run test".into(),
            ],
            repository_root: Some(repository.path().to_path_buf()),
        });
        let shell = result
            .checks
            .iter()
            .filter(|check| check.kind == EvalKind::Deterministic)
            .filter_map(|check| check.command.clone())
            .collect::<Vec<_>>();
        assert_eq!(shell, vec!["bun run test".to_string()]);
        let semantic = result
            .checks
            .iter()
            .find(|check| check.id == "semantic-verification")
            .expect("semantic verification check");
        assert_eq!(semantic.executor, WORKER_EXECUTOR);
        assert!(semantic.command.is_none());
        assert!(semantic.label.contains("Confirm the probe.mjs string change"));
        assert!(semantic.label.contains("run the auth test suite"));
    }

    #[test]
    fn per_file_risk_tier_matches_the_planner_signals() {
        assert_eq!(risk_tier_for_path("src-tauri/src/policy.rs"), RiskTier::High);
        assert_eq!(
            risk_tier_for_path("src-tauri/bridge-core/src/store.rs"),
            RiskTier::High
        );
        assert_eq!(
            risk_tier_for_path("src/components/Dialog.tsx"),
            RiskTier::Medium
        );
        assert_eq!(risk_tier_for_path("README.md"), RiskTier::Low);
    }

    #[test]
    fn low_signal_paths_cover_lockfiles_generated_and_vendored_trees() {
        assert!(is_low_signal_path("bun.lock"));
        assert!(is_low_signal_path("src-tauri/Cargo.lock"));
        assert!(is_low_signal_path("package-lock.json"));
        assert!(is_low_signal_path("src/protocol/generated/protocol.ts"));
        assert!(is_low_signal_path("vendor/some-lib/index.js"));
        assert!(!is_low_signal_path("src/App.tsx"));
        assert!(!is_low_signal_path("src-tauri/bridge-core/src/git.rs"));
    }

    #[test]
    fn verifier_rejects_same_family_and_missing_tools() {
        let manifest = VerifierManifest {
            id: "web".into(),
            kind: EvalKind::UserTesting,
            triggers: vec!["frontend".into()],
            required_capabilities: vec!["browser".into()],
            different_model_family: true,
            checks: vec!["open app".into()],
            evidence_required: vec!["screenshot".into()],
        };
        assert!(manifest
            .eligible(
                Some("codex"),
                Some("codex"),
                &HashSet::from(["browser".into()])
            )
            .is_err());
        assert!(manifest
            .eligible(Some("codex"), Some("claude"), &HashSet::new())
            .unwrap_err()
            .contains("browser"));
        assert!(manifest
            .eligible(
                Some("codex"),
                Some("claude"),
                &HashSet::from(["browser".into()])
            )
            .is_ok());
    }

    #[test]
    fn skill_verifier_manifests_add_checks_without_granting_missing_tools() {
        let db = fixture();
        let manifest = VerifierManifest {
            id: "playwright-journey".into(),
            kind: EvalKind::UserTesting,
            triggers: vec!["frontend".into()],
            required_capabilities: vec!["browser".into(), "network_inspection".into()],
            different_model_family: true,
            checks: vec!["exercise acceptance journey".into()],
            evidence_required: vec!["trace".into(), "screenshot".into()],
        };
        register_verifier_manifest(&db, "skill:review-checkpoint", &manifest).unwrap();
        let blocked = verifier_candidates(
            &db,
            &["frontend".into()],
            &HashSet::from(["browser".into()]),
        )
        .unwrap();
        assert!(!blocked[0].eligible);
        assert!(blocked[0].exclusion_reasons[0].contains("network_inspection"));
        let eligible = verifier_candidates(
            &db,
            &["frontend".into()],
            &HashSet::from(["browser".into(), "network_inspection".into()]),
        )
        .unwrap();
        assert!(eligible[0].eligible);
        assert!(eligible[0].manifest.different_model_family);
    }

    #[test]
    fn completed_implementation_opens_a_private_verification_gate() {
        use crate::delegation::{SuggestedNextAction, WorkerTestResult};
        let db = fixture();
        let cwd = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        db.execute(
            "UPDATE sessions SET cwd='/bridge/missing-parent-worktree' WHERE id='s'",
            [],
        )
        .unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind,continuation_fidelity) VALUES('child','w','claude','impl','completed','estimated','s','worker','native')", []).unwrap();
        db.execute("INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,owned_paths,write_mode,lease_status,created_at,updated_at) VALUES('child','w','implementation','standard','implementation','[]','isolated','released','now','now')", []).unwrap();
        db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,retry_count,updated_at) VALUES('child','s','completed','implementation','key','reported',0,'now')", []).unwrap();
        db.execute(
            "UPDATE worker_runtime SET worktree_path=?2 WHERE session_id=?1",
            params!["child", cwd],
        )
        .unwrap();
        let request = serde_json::json!({"schemaVersion":1,"role":"implementation","objective":"Implement proof","acceptanceCriteria":["Proof card is visible"],"knownFacts":[],"decisions":[],"evidenceIds":[],"relevantFiles":["src/App.tsx"],"ownedPaths":["src/**"],"writeMode":"isolated","capabilityTier":"standard","effort":"medium","verification":["bun run test"],"outputContract":"implementation-result","harness":"claude"});
        db.execute("INSERT INTO worker_completion_inputs(child_session_id,request,updated_at) VALUES('child',?1,'now')", params![request.to_string()]).unwrap();
        let result = WorkerResult {
            schema_version: 1,
            status: WorkerResultStatus::Completed,
            summary: "implemented".into(),
            files_changed: vec!["src/App.tsx".into()],
            tests: Vec::<WorkerTestResult>::new(),
            decisions: vec![],
            risks: vec![],
            remaining_work: vec![],
            suggested_next_action: SuggestedNextAction::Finish,
            suggested_role: None,
            suggested_task: None,
        };
        let summary = create_from_worker_result(&db, "child", &result, &HashSet::new())
            .unwrap()
            .unwrap();
        assert_eq!(summary.verdict, CompletionVerdict::Verifying);
        assert!(!summary.markdown_committed);
        assert!(summary
            .checks
            .iter()
            .any(|check| check.kind == EvalKind::Scrutiny));
        assert_eq!(
            db.query_row(
                "SELECT repository_path FROM eval_attempts WHERE id=?1",
                params![summary.attempt_id],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            cwd
        );
        assert_eq!(
            db.query_row("SELECT status FROM sessions WHERE id='s'", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "waiting"
        );
        let duplicate = create_from_worker_result(&db, "child", &result, &HashSet::new())
            .unwrap()
            .unwrap();
        assert_eq!(duplicate.attempt_id, summary.attempt_id);
        db.execute(
            "UPDATE eval_attempts SET dirty_digest='prior-revision' WHERE id=?1",
            params![summary.attempt_id],
        )
        .unwrap();
        let rebound = create_from_worker_result(&db, "child", &result, &HashSet::new())
            .unwrap()
            .unwrap();
        assert_ne!(rebound.attempt_id, summary.attempt_id);
        assert_eq!(
            db.query_row(
                "SELECT status FROM eval_attempts WHERE id=?1",
                params![summary.attempt_id],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "superseded"
        );
    }

    /// An implementation worker that finished in `worktree`, with its durable
    /// completion input registered, ready to hand a result to
    /// `create_from_worker_result`.
    fn implementation_worker(db: &Connection, session_id: &str, worktree: &str) {
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind,continuation_fidelity) VALUES(?1,'w','claude','impl','completed','estimated','s','worker','native')", params![session_id]).unwrap();
        db.execute("INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,owned_paths,write_mode,lease_status,created_at,updated_at) VALUES(?1,'w','implementation','standard','implementation','[]','isolated','released','now','now')", params![session_id]).unwrap();
        db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,retry_count,worktree_path,updated_at) VALUES(?1,'s','completed','implementation','key','reported',0,?2,'now')", params![session_id, worktree]).unwrap();
        let request = serde_json::json!({"schemaVersion":1,"role":"implementation","objective":"Implement proof","acceptanceCriteria":["Proof card is visible"],"knownFacts":[],"decisions":[],"evidenceIds":[],"relevantFiles":["src/App.tsx"],"ownedPaths":["src/**"],"writeMode":"isolated","capabilityTier":"standard","effort":"medium","verification":["bun run test"],"outputContract":"implementation-result","harness":"claude"});
        db.execute("INSERT INTO worker_completion_inputs(child_session_id,request,updated_at) VALUES(?1,?2,'now')", params![session_id, request.to_string()]).unwrap();
    }

    /// A handoff asking for verification: the shape that is a completion
    /// candidate. `asking_for` overrides the requested follow-up.
    fn implementation_result(
        status: WorkerResultStatus,
        files_changed: Vec<String>,
    ) -> WorkerResult {
        asking_for(
            crate::delegation::WorkerRole::Verification,
            status,
            files_changed,
        )
    }

    fn asking_for(
        role: crate::delegation::WorkerRole,
        status: WorkerResultStatus,
        files_changed: Vec<String>,
    ) -> WorkerResult {
        WorkerResult {
            schema_version: 1,
            status,
            summary: "handing off".into(),
            files_changed,
            tests: vec![],
            decisions: vec![],
            risks: vec![],
            remaining_work: vec![],
            suggested_next_action: crate::delegation::SuggestedNextAction::FollowUp,
            suggested_role: Some(role),
            suggested_task: Some("take it from here".into()),
        }
    }

    /// The regression: a worker that hands off with its change set still
    /// uncommitted in its own worktree used to open no gate at all, which left
    /// the verification worker the orchestrator routed next with no revision to
    /// bind to.
    #[test]
    fn needs_delegation_with_changes_opens_a_bindable_gate() {
        let db = fixture();
        let cwd = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        implementation_worker(&db, "child", &cwd);
        // The worktree the worker wrote in, still awaiting adoption: a recorded
        // base revision and branch, but no commit of its own.
        db.execute(
            "INSERT INTO worker_worktree_adoptions(session_id,parent_session_id,workspace_id,worktree_path,worktree_branch,task_worktree_path,state,base_commit,base_branch,baseline_dirty_paths,changed_paths,dirty,created_at,updated_at)
             VALUES('child','s','w',?1,'codex/fix-model-profile-migration',?1,'pending_adoption','7d7e79fe','main','[]','[]',1,'now','now')",
            params![cwd],
        )
        .unwrap();
        let summary = create_from_worker_result(
            &db,
            "child",
            &implementation_result(
                WorkerResultStatus::NeedsDelegation,
                vec!["src/App.tsx".into()],
            ),
            &HashSet::new(),
        )
        .unwrap()
        .unwrap();
        assert_eq!(summary.verdict, CompletionVerdict::Verifying);
        assert_eq!(
            verification_target_path(&db, "s").unwrap(),
            Some(cwd),
            "the verifier binds to the worktree the implementation left dirty"
        );
        // And the attempt still says what the change is relative to and who
        // produced it, so the verifier reviews a revision rather than a folder.
        assert_eq!(
            db.query_row(
                "SELECT base_commit,base_ref,worker_branch,worker_session_id FROM eval_attempts WHERE id=?1",
                params![summary.attempt_id],
                |row| Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                )),
            )
            .unwrap(),
            (
                Some("7d7e79fe".into()),
                Some("main".into()),
                Some("codex/fix-model-profile-migration".into()),
                Some("child".into()),
            )
        );
    }

    #[test]
    fn a_handoff_that_changed_nothing_opens_no_gate() {
        let db = fixture();
        let cwd = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        implementation_worker(&db, "child", &cwd);
        // Nothing changed, so there is nothing to verify — and a failure still
        // opens nothing even when it did change files.
        for (status, files) in [
            (WorkerResultStatus::NeedsDelegation, vec![]),
            (WorkerResultStatus::Failed, vec!["src/App.tsx".into()]),
            (WorkerResultStatus::Blocked, vec!["src/App.tsx".into()]),
            (WorkerResultStatus::Cancelled, vec!["src/App.tsx".into()]),
            (
                WorkerResultStatus::ProtocolInvalid,
                vec!["src/App.tsx".into()],
            ),
        ] {
            assert!(create_from_worker_result(
                &db,
                "child",
                &implementation_result(status, files),
                &HashSet::new()
            )
            .unwrap()
            .is_none());
        }
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM eval_attempts", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    /// A handoff can mean "please verify this" or "I need another implementation
    /// worker". Only the first is a completion candidate: opening a gate over the
    /// second would let a verifier drive incomplete work to `verified` while the
    /// follow-up the worker asked for never ran.
    #[test]
    fn only_a_handoff_asking_for_verification_opens_a_gate() {
        use crate::delegation::WorkerRole;
        let cwd = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        for role in [
            WorkerRole::Implementation,
            WorkerRole::Research,
            WorkerRole::Planning,
            WorkerRole::Documentation,
        ] {
            let db = fixture();
            implementation_worker(&db, "child", &cwd);
            assert!(
                create_from_worker_result(
                    &db,
                    "child",
                    &asking_for(
                        role,
                        WorkerResultStatus::NeedsDelegation,
                        vec!["src/App.tsx".into()]
                    ),
                    &HashSet::new()
                )
                .unwrap()
                .is_none(),
                "a handoff asking for {} is a partial revision, not a completion candidate",
                role.as_str()
            );
            assert_eq!(
                verification_target_path(&db, "s").unwrap(),
                None,
                "and it is not offered as a verification target"
            );
        }
        // The same result asking for verification is a candidate.
        let db = fixture();
        implementation_worker(&db, "child", &cwd);
        assert!(create_from_worker_result(
            &db,
            "child",
            &asking_for(
                WorkerRole::Verification,
                WorkerResultStatus::NeedsDelegation,
                vec!["src/App.tsx".into()]
            ),
            &HashSet::new()
        )
        .unwrap()
        .is_some());
    }

    /// "There is no revision to verify" is a routing fact with a remediation,
    /// not the raw `QueryReturnedNoRows` the bind site used to forward.
    #[test]
    fn a_task_without_a_gate_reports_a_typed_unroutable_reason() {
        let db = fixture();
        assert_eq!(verification_target_path(&db, "s").unwrap(), None);
        let reason = verification_target_unavailable_reason();
        assert!(reason.contains(VERIFICATION_TARGET_UNAVAILABLE));
        // Issue #327: the message must cover both ways to arrive here — an
        // unadopted worker's changes, and no implementation work recorded at
        // all — instead of assuming an implementation worker exists.
        assert!(reason.contains("adopt or commit the"));
        assert!(reason.contains("delegate the implementation before requesting verification"));
        // "Nothing to verify" and "the database is broken" are different facts,
        // and the bind site reports them differently.
        db.execute("DROP TABLE eval_attempts", []).unwrap();
        assert!(verification_target_path(&db, "s").is_err());
    }

    /// Only the newest attempt decides, and only two of its statuses are a
    /// target. The old query filtered inside the SELECT, so an older `failed`
    /// attempt could be handed back while a newer terminal one existed — and
    /// `failed` was never bindable to begin with.
    #[test]
    fn only_the_newest_live_attempt_is_a_verification_target() {
        let db = fixture();
        let mut planned = 0;
        let mut attempt = |status: &str, path: &str| {
            planned += 1;
            let id = format!("attempt-{planned}");
            let plan_id = format!("plan-{planned}");
            let contract_id = format!("contract-{planned}");
            db.execute("INSERT INTO completion_contracts(id,workspace_id,session_id,schema_version,acceptance_criteria,markdown_committed,status,created_at,updated_at) VALUES(?1,'w','s',1,'[]',0,'open','now','now')", params![contract_id]).unwrap();
            db.execute("INSERT INTO eval_plans(id,contract_id,schema_version,risk,plan,created_at) VALUES(?1,?2,1,'high','{}','now')", params![plan_id, contract_id]).unwrap();
            db.execute(
                "INSERT INTO eval_attempts(id,plan_id,session_id,repository_head,dirty_digest,repository_path,status,started_at) VALUES(?1,?2,'s','head','clean',?3,?4,?5)",
                params![id, plan_id, path, status, format!("2026-08-2{planned}T00:00:00Z")],
            )
            .unwrap();
        };
        attempt("verifying", "/live/older");
        assert_eq!(
            verification_target_path(&db, "s").unwrap(),
            Some("/live/older".into())
        );
        for terminal in ["verified", "waived", "superseded", "failed"] {
            attempt(terminal, "/terminal");
            assert_eq!(
                verification_target_path(&db, "s").unwrap(),
                None,
                "a newer {terminal} attempt hides the older live one"
            );
        }
        attempt("changes_requested", "/live/newest");
        assert_eq!(
            verification_target_path(&db, "s").unwrap(),
            Some("/live/newest".into())
        );
    }

    #[test]
    fn verifiers_close_semantic_checks_but_never_shell_checks() {
        use crate::delegation::{SuggestedNextAction, WorkerTestResult};
        let db = fixture();
        let (_repository, cwd) = repository();
        db.execute("UPDATE sessions SET cwd=?2 WHERE id=?1", params!["s", cwd])
            .unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind,continuation_fidelity) VALUES('impl','w','claude','impl','completed','estimated','s','worker','native')", []).unwrap();
        db.execute("INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,owned_paths,write_mode,lease_status,created_at,updated_at) VALUES('impl','w','implementation','standard','implementation','[]','isolated','released','now','now')", []).unwrap();
        db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,retry_count,worktree_path,updated_at) VALUES('impl','s','completed','implementation','key','reported',0,?1,'now')", params![cwd]).unwrap();
        let implementation_request = serde_json::json!({"schemaVersion":1,"role":"implementation","objective":"Implement proof","acceptanceCriteria":["User opens the dialog"],"knownFacts":[],"decisions":[],"evidenceIds":[],"relevantFiles":["src/App.tsx"],"ownedPaths":["src/**"],"writeMode":"isolated","capabilityTier":"standard","effort":"medium","verification":["bun run test"],"outputContract":"implementation-result","harness":"claude"});
        db.execute("INSERT INTO worker_completion_inputs(child_session_id,request,updated_at) VALUES('impl',?1,'now')", params![implementation_request.to_string()]).unwrap();
        let implementation = WorkerResult {
            schema_version: 1,
            status: WorkerResultStatus::Completed,
            summary: "implemented".into(),
            files_changed: vec!["src/App.tsx".into()],
            tests: vec![],
            decisions: vec![],
            risks: vec![],
            remaining_work: vec![],
            suggested_next_action: SuggestedNextAction::Finish,
            suggested_role: None,
            suggested_task: None,
        };
        let first = create_from_worker_result(&db, "impl", &implementation, &HashSet::new())
            .unwrap()
            .unwrap();

        for (id, objective, tests) in [
            (
                "verify-code",
                "Run scrutiny-review",
                vec![
                    WorkerTestResult {
                        command: "bun run test".into(),
                        status: TestStatus::Passed,
                        detail: Some("green".into()),
                    },
                    WorkerTestResult {
                        command: "bun run build".into(),
                        status: TestStatus::Passed,
                        detail: Some("built".into()),
                    },
                ],
            ),
            ("verify-ui", "Run user-journey in browser", vec![]),
        ] {
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id,kind,continuation_fidelity) VALUES(?1,'w','codex','verify','completed','estimated','s','worker','native')", params![id]).unwrap();
            db.execute("INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,owned_paths,write_mode,lease_status,created_at,updated_at) VALUES(?1,'w','verification','standard','verification','[]','read_only','released','now','now')", params![id]).unwrap();
            db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,retry_count,worktree_path,updated_at) VALUES(?1,'s','completed','verification','key','reported',0,?2,'now')", params![id, cwd]).unwrap();
            let request = serde_json::json!({"schemaVersion":1,"role":"verification","objective":objective,"acceptanceCriteria":["Report typed evidence"],"knownFacts":[],"decisions":[],"evidenceIds":[],"relevantFiles":["src/App.tsx"],"ownedPaths":[],"writeMode":"readOnly","capabilityTier":"standard","effort":"medium","verification":[],"outputContract":"verification-result","harness":"codex"});
            db.execute("INSERT INTO worker_completion_inputs(child_session_id,request,updated_at) VALUES(?1,?2,'now')", params![id, request.to_string()]).unwrap();
            let target = verification_target(&db, "s").unwrap().unwrap();
            bind_verifier_reservation(&db, id, &target, None).unwrap();
            let verification = WorkerResult {
                schema_version: 1,
                status: WorkerResultStatus::Completed,
                summary: "verified".into(),
                files_changed: vec![],
                tests,
                decisions: vec![],
                risks: vec![],
                remaining_work: vec![],
                suggested_next_action: SuggestedNextAction::Finish,
                suggested_role: None,
                suggested_task: None,
            };
            create_from_worker_result(&db, id, &verification, &HashSet::new()).unwrap();
        }
        let final_summary = latest_summary(&db, "s").unwrap().unwrap();
        assert_eq!(final_summary.attempt_id, first.attempt_id);
        // Semantic checks are the verifier's to settle, and both closed.
        assert!(final_summary
            .checks
            .iter()
            .filter(|check| check.kind != EvalKind::Deterministic)
            .all(|check| check.status == CheckStatus::Passed));
        // The shell checks are NOT closed by the verifier's `tests[]`. A digest of
        // the JSON that arrived is not evidence the command ran, so they stay
        // pending for the check runner and the gate stays open.
        let shell: Vec<_> = final_summary
            .checks
            .iter()
            .filter(|check| check.executor == SHELL_EXECUTOR)
            .collect();
        assert!(shell
            .iter()
            .any(|check| check.command.as_deref() == Some("bun run test")));
        assert!(shell
            .iter()
            .all(|check| check.status == CheckStatus::Pending));
        assert_eq!(final_summary.verdict, CompletionVerdict::Verifying);
        // And they cannot be closed that way even directly.
        let refused = record_check(
            &db,
            &final_summary.attempt_id,
            &CheckRun {
                check_id: shell[0].check_id.clone(),
                kind: EvalKind::Deterministic,
                required: true,
                status: CheckStatus::Passed,
                executor: WORKER_RESULT_EXECUTOR.into(),
                command: shell[0].command.clone(),
                verifier_family: Some("codex".into()),
                detail: Some("the worker said it passed".into()),
                output_digest: Some("digest-of-received-json".into()),
                artifact_refs: vec![],
            },
        )
        .unwrap_err();
        assert!(
            refused.to_string().contains("cannot satisfy it"),
            "{refused}"
        );

        std::fs::write(Path::new(&cwd).join("README.md"), b"replacement\n").unwrap();
        let replacement = create_from_worker_result(&db, "impl", &implementation, &HashSet::new())
            .unwrap()
            .unwrap();
        assert_ne!(replacement.attempt_id, first.attempt_id);
        // Reusing the same verifier session must not rebind a result that was
        // stored before the reuse, including an outbox row from older Bridge.
        let db = crate::runtime::DbLock::new(db);
        assert_eq!(
            bind_verification_worker(&db, "s", "verify-code", None, None).unwrap(),
            Some(cwd.clone())
        );
        for reported_attempt in [Some(first.attempt_id.as_str()), None] {
            assert!(super::create_from_worker_result(
                &db, "verify-code", &implementation, reported_attempt, &HashSet::new(),
            ).unwrap().is_none());
        }
        let after_late_result = latest_summary(&db.lock().unwrap(), "s").unwrap().unwrap();
        assert_eq!(after_late_result.attempt_id, replacement.attempt_id);
        assert_eq!(after_late_result.checks, replacement.checks);
        std::fs::write(Path::new(&cwd).join("README.md"), b"edited before launch\n").unwrap();
        assert!(bind_verification_worker(&db, "s", "verify-code", None, None).is_err());
        assert_eq!(
            latest_summary(&db.lock().unwrap(), "s").unwrap().unwrap().verdict,
            CompletionVerdict::Superseded
        );
    }

    /// `bridge.system` exists so Bridge can say *why* a check could not run. It
    /// must not be a way for a caller to mark one passed without an executor.
    #[test]
    fn the_system_executor_can_explain_a_failure_but_never_pass_a_check() {
        let db = fixture();
        let contract = contract();
        let plan = EvalPlan {
            id: "plan".into(),
            contract_id: contract.id.clone(),
            schema_version: 1,
            risk: RiskTier::Low,
            checks: vec![EvalCheck {
                id: "tests".into(),
                label: "tests".into(),
                kind: EvalKind::Deterministic,
                required: true,
                executor: SHELL_EXECUTOR.into(),
                command: Some("bun run test".into()),
                required_capabilities: vec!["shell".into()],
                different_model_family: false,
                reason: "policy".into(),
            }],
        };
        let stamp = RepositoryStamp {
            head: "head".into(),
            dirty_digest: "dirty".into(),
        };
        let attempt = create_flow(&db, &contract, &plan, "s", ".", &stamp, Some("codex")).unwrap();

        let forged = |executor: &str| CheckRun {
            check_id: "tests".into(),
            kind: EvalKind::Deterministic,
            required: true,
            status: CheckStatus::Passed,
            executor: executor.into(),
            command: Some("bun run test".into()),
            verifier_family: None,
            detail: Some("trust me".into()),
            output_digest: Some("digest".into()),
            artifact_refs: vec![],
        };
        // Neither the system executor nor a worker result can pass a shell check.
        let system = record_check(&db, &attempt, &forged(SYSTEM_EXECUTOR)).unwrap_err();
        assert!(system.to_string().contains("cannot pass check"), "{system}");
        let worker = record_check(&db, &attempt, &forged(WORKER_RESULT_EXECUTOR)).unwrap_err();
        assert!(worker.to_string().contains("cannot satisfy it"), "{worker}");
        assert_eq!(
            latest_summary(&db, "s").unwrap().unwrap().passed_required,
            0
        );

        // The system executor may still record why the check could not run.
        record_check(
            &db,
            &attempt,
            &CheckRun {
                status: CheckStatus::Blocked,
                detail: Some("deadline expired".into()),
                ..forged(SYSTEM_EXECUTOR)
            },
        )
        .unwrap();
        assert_eq!(
            latest_summary(&db, "s").unwrap().unwrap().checks[0].status,
            CheckStatus::Blocked
        );
        // And the runner itself can pass it.
        db.execute(
            "UPDATE eval_check_runs SET status='pending' WHERE attempt_id=?1",
            params![attempt],
        )
        .unwrap();
        record_check(&db, &attempt, &forged(SHELL_EXECUTOR)).unwrap();
        assert_eq!(
            latest_summary(&db, "s").unwrap().unwrap().passed_required,
            1
        );
    }

    #[test]
    fn completion_is_revision_bound_and_preserves_failed_checks() {
        let db = fixture();
        let contract = contract();
        save_contract(&db, &contract).unwrap();
        let plan = EvalPlan {
            id: "plan".into(),
            contract_id: contract.id.clone(),
            schema_version: 1,
            risk: RiskTier::High,
            checks: vec![EvalCheck {
                id: "tests".into(),
                label: "tests".into(),
                kind: EvalKind::Deterministic,
                required: true,
                executor: "shell".into(),
                command: Some("bun test".into()),
                required_capabilities: vec!["shell".into()],
                different_model_family: false,
                reason: "policy".into(),
            }],
        };
        save_plan(&db, &plan).unwrap();
        let stamp = RepositoryStamp {
            head: "abc".into(),
            dirty_digest: "clean".into(),
        };
        let attempt = begin_attempt(&db, &plan, "s", ".", &stamp, Some("codex")).unwrap();
        record_check(
            &db,
            &attempt,
            &CheckRun {
                check_id: "tests".into(),
                kind: EvalKind::Deterministic,
                required: true,
                status: CheckStatus::Failed,
                executor: "shell".into(),
                command: Some("bun test".into()),
                verifier_family: None,
                detail: Some("failure".into()),
                output_digest: Some("digest".into()),
                artifact_refs: vec![],
            },
        )
        .unwrap();
        let bundle = finalize(&db, &attempt, &stamp).unwrap();
        assert_eq!(bundle.verdict, CompletionVerdict::ChangesRequested);
        assert_eq!(bundle.failed_or_skipped, vec!["tests"]);
        assert!(finalize(
            &db,
            &attempt,
            &RepositoryStamp {
                head: "def".into(),
                dirty_digest: "clean".into()
            }
        )
        .unwrap_err()
        .to_string()
        .contains("stale"));
    }

    #[test]
    fn persisted_check_cannot_claim_same_family_independence() {
        let db = fixture();
        let contract = contract();
        save_contract(&db, &contract).unwrap();
        let plan = EvalPlan {
            id: "plan".into(),
            contract_id: contract.id.clone(),
            schema_version: 1,
            risk: RiskTier::High,
            checks: vec![EvalCheck {
                id: "scrutiny".into(),
                label: "scrutiny".into(),
                kind: EvalKind::Scrutiny,
                required: true,
                executor: "worker".into(),
                command: None,
                required_capabilities: vec!["code_review".into()],
                different_model_family: true,
                reason: "risk".into(),
            }],
        };
        save_plan(&db, &plan).unwrap();
        let stamp = RepositoryStamp {
            head: "abc".into(),
            dirty_digest: "clean".into(),
        };
        let attempt = begin_attempt(&db, &plan, "s", ".", &stamp, Some("codex")).unwrap();
        let error = record_check(
            &db,
            &attempt,
            &CheckRun {
                check_id: "scrutiny".into(),
                kind: EvalKind::Scrutiny,
                required: true,
                status: CheckStatus::Passed,
                executor: "worker".into(),
                command: None,
                verifier_family: Some("codex".into()),
                detail: None,
                output_digest: None,
                artifact_refs: vec![],
            },
        )
        .unwrap_err();
        assert!(error.to_string().contains("different model family"));
    }

    #[test]
    fn scoped_human_waiver_is_distinct_from_verified() {
        let db = fixture();
        let contract = contract();
        save_contract(&db, &contract).unwrap();
        let plan = EvalPlan {
            id: "plan".into(),
            contract_id: contract.id.clone(),
            schema_version: 1,
            risk: RiskTier::Low,
            checks: vec![EvalCheck {
                id: "manual".into(),
                label: "manual".into(),
                kind: EvalKind::UserTesting,
                required: true,
                executor: "worker".into(),
                command: None,
                required_capabilities: vec!["computer".into()],
                different_model_family: true,
                reason: "journey".into(),
            }],
        };
        save_plan(&db, &plan).unwrap();
        let stamp = RepositoryStamp {
            head: "abc".into(),
            dirty_digest: "clean".into(),
        };
        let attempt = begin_attempt(&db, &plan, "s", ".", &stamp, Some("codex")).unwrap();
        waive(
            &db,
            &attempt,
            &["manual".into()],
            "tool unavailable",
            "user",
            &stamp,
        )
        .unwrap();
        assert_eq!(
            finalize(&db, &attempt, &stamp).unwrap().verdict,
            CompletionVerdict::Waived
        );
    }

    #[test]
    fn partial_waiver_cannot_bypass_an_unwaived_failed_check() {
        let db = fixture();
        let contract = contract();
        save_contract(&db, &contract).unwrap();
        let checks = [
            ("tests", EvalKind::Deterministic, CheckStatus::Failed),
            ("journey", EvalKind::UserTesting, CheckStatus::Skipped),
        ];
        let plan = EvalPlan {
            id: "plan".into(),
            contract_id: contract.id.clone(),
            schema_version: 1,
            risk: RiskTier::High,
            checks: checks
                .iter()
                .map(|(id, kind, _)| EvalCheck {
                    id: (*id).into(),
                    label: (*id).into(),
                    kind: *kind,
                    required: true,
                    executor: "worker".into(),
                    command: None,
                    required_capabilities: vec![],
                    different_model_family: false,
                    reason: "required".into(),
                })
                .collect(),
        };
        save_plan(&db, &plan).unwrap();
        let stamp = RepositoryStamp {
            head: "abc".into(),
            dirty_digest: "clean".into(),
        };
        let attempt = begin_attempt(&db, &plan, "s", ".", &stamp, Some("codex")).unwrap();
        for (id, kind, status) in checks {
            record_check(
                &db,
                &attempt,
                &CheckRun {
                    check_id: id.into(),
                    kind,
                    required: true,
                    status,
                    executor: "worker".into(),
                    command: None,
                    verifier_family: None,
                    detail: None,
                    output_digest: Some("digest".into()),
                    artifact_refs: vec![],
                },
            )
            .unwrap();
        }
        waive(
            &db,
            &attempt,
            &["journey".into()],
            "browser unavailable",
            "user",
            &stamp,
        )
        .unwrap();
        assert_eq!(
            finalize(&db, &attempt, &stamp).unwrap().verdict,
            CompletionVerdict::ChangesRequested
        );
    }

    #[test]
    fn gate_creation_error_fails_closed_and_remains_explicitly_waivable() {
        let db = fixture();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id) VALUES('broken','w','claude','broken','failed','estimated','s')", []).unwrap();
        db.execute("INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,owned_paths,write_mode,lease_status,created_at,updated_at) VALUES('broken','w','implementation','standard','implementation','[]','isolated','released','now','now')", []).unwrap();
        db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,retry_count,updated_at) VALUES('broken','s','failed','implementation','key','reported',0,'now')", []).unwrap();
        let summary = record_gate_error(&db, "broken", "worktree disappeared")
            .unwrap()
            .unwrap();
        assert_eq!(summary.verdict, CompletionVerdict::Failed);
        assert_eq!(summary.checks[0].status, CheckStatus::Blocked);
        assert!(!completion_allows_ready(&db, "s").unwrap());
        // Older versions could put a real Git HEAD and porcelain hash on
        // this synthetic failure. It still requires a human override.
        db.execute(
            "UPDATE eval_attempts SET repository_head='abc',dirty_digest='legacy' WHERE id=?1",
            params![summary.attempt_id],
        ).unwrap();
        assert!(confirm_attempt_stamp(
            &db,
            &summary.attempt_id,
            "/tmp/w",
            &RepositoryStamp { head: "abc".into(), dirty_digest: "new-format".into() },
        ).is_err());
        assert!(!completion_allows_ready(&db, "s").unwrap());
        assert!(waive_gate_error(
            &db,
            &summary.attempt_id,
            &["gate-error".into()],
            "continue without automated proof",
            "user",
        )
        .unwrap());
        assert_eq!(
            latest_summary(&db, "s").unwrap().unwrap().verdict,
            CompletionVerdict::Waived
        );
        assert!(completion_allows_ready(&db, "s").unwrap());
        let proof_count: i64 = db.query_row(
            "SELECT COUNT(*) FROM proof_bundles WHERE attempt_id=?1",
            params![summary.attempt_id],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(proof_count, 0);
    }

    #[test]
    fn readiness_requires_zero_unsettled_children_and_a_terminal_gate() {
        let db = fixture();
        db.execute("UPDATE sessions SET status='waiting' WHERE id='s'", [])
            .unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id) VALUES('active','w','claude','active','working','estimated','s')", []).unwrap();
        db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,retry_count,updated_at) VALUES('active','s','working','implementation','key','pending',0,'now')", []).unwrap();
        assert!(!reconcile_parent_readiness(&db, "s").unwrap());
        db.execute(
            "UPDATE worker_runtime SET result_status='reported' WHERE session_id='active'",
            [],
        )
        .unwrap();
        assert!(reconcile_parent_readiness(&db, "s").unwrap());
        assert_eq!(
            db.query_row("SELECT status FROM sessions WHERE id='s'", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "ready"
        );
        let contract = contract();
        let plan = EvalPlan {
            id: "plan".into(),
            contract_id: contract.id.clone(),
            schema_version: 1,
            risk: RiskTier::Low,
            checks: vec![EvalCheck {
                id: "pending".into(),
                label: "pending".into(),
                kind: EvalKind::Deterministic,
                required: true,
                executor: "worker".into(),
                command: None,
                required_capabilities: vec![],
                different_model_family: false,
                reason: "required".into(),
            }],
        };
        create_flow(
            &db,
            &contract,
            &plan,
            "s",
            ".",
            &RepositoryStamp {
                head: "head".into(),
                dirty_digest: "dirty".into(),
            },
            Some("codex"),
        )
        .unwrap();
        assert!(!reconcile_parent_readiness(&db, "s").unwrap());
        assert_eq!(
            db.query_row("SELECT status FROM sessions WHERE id='s'", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "waiting"
        );
    }

    #[test]
    fn explicit_plan_creation_does_not_interrupt_a_working_parent() {
        let db = fixture();
        db.execute("UPDATE sessions SET status='working' WHERE id='s'", [])
            .unwrap();
        let contract = contract();
        let plan = EvalPlan {
            id: "plan".into(),
            contract_id: contract.id.clone(),
            schema_version: 1,
            risk: RiskTier::Low,
            checks: vec![EvalCheck {
                id: "pending".into(),
                label: "pending".into(),
                kind: EvalKind::Deterministic,
                required: true,
                executor: "worker".into(),
                command: None,
                required_capabilities: vec![],
                different_model_family: false,
                reason: "required".into(),
            }],
        };
        create_flow(
            &db,
            &contract,
            &plan,
            "s",
            ".",
            &RepositoryStamp {
                head: "head".into(),
                dirty_digest: "dirty".into(),
            },
            Some("codex"),
        )
        .unwrap();
        assert_eq!(
            db.query_row("SELECT status FROM sessions WHERE id='s'", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "working"
        );
    }

    #[test]
    fn author_filename_does_not_trigger_auth_risk() {
        let result = plan(PlanInput {
            contract_id: "c".into(),
            acceptance_criteria: vec!["Render author".into()],
            changed_paths: vec!["src/author.rs".into()],
            repository_commands: vec![],
            repository_root: None,
        });
        assert_eq!(result.risk, RiskTier::Low);
    }

    #[test]
    fn compact_packet_selects_relevant_contract_and_bounded_findings() {
        let packet = compact_packet(
            "a",
            RepositoryStamp {
                head: "h".into(),
                dirty_digest: "d".into(),
            },
            &[
                "Router saves settings".into(),
                "Unrelated billing works".into(),
            ],
            &["src/router/settings.rs".into()],
            &[],
            &(0..30)
                .map(|index| format!("finding {index}"))
                .collect::<Vec<_>>(),
        );
        assert_eq!(packet.relevant_criteria, vec!["Router saves settings"]);
        assert_eq!(packet.unresolved_findings.len(), 16);
    }

    #[test]
    fn completion_benchmark_fixture_enforces_the_measurement_contract() {
        let cases: Vec<CompletionBenchmarkCase> = serde_json::from_str(include_str!(
            "../../../testing/fixtures/completion-benchmark-v1.json"
        ))
        .unwrap();
        let report = benchmark(&cases);
        assert_eq!(report.cases, 10);
        assert_eq!(report.baseline_false_done, 3);
        assert_eq!(report.proof_false_done, 0);
        assert!(report.proof_verified_quality_bps > report.baseline_verified_quality_bps);
        assert!(report.proof_cost_per_accepted < report.baseline_cost_per_accepted);
        assert!(report.proof_average_latency_ms < report.baseline_average_latency_ms);
        assert!(report.proof_human_interventions < report.baseline_human_interventions);
    }

    pub(super) fn git(cwd: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    /// A real one-commit repository, so the Git-derived revision paths have
    /// honest state to read instead of a fixture pretending to be a checkout.
    pub(super) fn repository() -> (tempfile::TempDir, String) {
        let fixture = tempfile::tempdir().unwrap();
        let repo = fixture.path().join("task");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q"]);
        git(&repo, &["config", "user.email", "bridge-test@example.invalid"]);
        git(&repo, &["config", "user.name", "Bridge Test"]);
        std::fs::write(repo.join("README.md"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "fixture", "-q"]);
        (fixture, repo.to_string_lossy().into_owned())
    }

    #[test]
    fn completion_stamp_tracks_unstaged_bytes() {
        let (_fixture, repo) = repository();
        let root = Path::new(&repo);
        let file = root.join("README.md");
        let clean = repository_stamp(Path::new(&repo)).unwrap();
        assert_eq!(clean, repository_stamp(Path::new(&repo)).unwrap());

        std::fs::write(&file, b"edit A\n").unwrap();
        let first = repository_stamp(Path::new(&repo)).unwrap();
        assert_ne!(clean, first);
        let status = git(root, &["status", "--porcelain"]);
        std::fs::write(&file, b"edit B\n").unwrap();
        assert_eq!(status, git(root, &["status", "--porcelain"]));
        let second = repository_stamp(Path::new(&repo)).unwrap();
        assert_eq!(first.head, second.head);
        assert_ne!(first.dirty_digest, second.dirty_digest);
        assert_eq!(second, repository_stamp(Path::new(&repo)).unwrap());
    }

    #[test]
    fn completion_stamp_tracks_index_and_worktree_independently() {
        let (_fixture, repo) = repository();
        let root = Path::new(&repo);
        let file = root.join("README.md");
        let stage = |contents: &[u8]| {
            std::fs::write(&file, contents).unwrap();
            git(root, &["add", "README.md"]);
            std::fs::write(&file, b"work A\n").unwrap();
        };
        stage(b"edit A\n");
        let first = repository_stamp(Path::new(&repo)).unwrap();
        let status = git(root, &["status", "--porcelain"]);
        stage(b"edit B\n");
        let second = repository_stamp(Path::new(&repo)).unwrap();
        assert_eq!(status, git(root, &["status", "--porcelain"]));
        assert_eq!(first.head, second.head);
        assert_ne!(first.dirty_digest, second.dirty_digest);

        let index_oid = git(root, &["rev-parse", ":README.md"]);
        std::fs::write(&file, b"work B\n").unwrap();
        assert_eq!(index_oid, git(root, &["rev-parse", ":README.md"]));
        assert_eq!(status, git(root, &["status", "--porcelain"]));
        assert_ne!(second, repository_stamp(Path::new(&repo)).unwrap());
    }

    #[test]
    fn completion_stamp_tracks_nonignored_untracked_binary_bytes() {
        let (_fixture, repo) = repository();
        let root = Path::new(&repo);
        std::fs::write(root.join(".git/info/exclude"), b"ignored\n").unwrap();
        let file = root.join("new\nfile");
        std::fs::write(&file, [0, 1, 255]).unwrap();
        let first = repository_stamp(Path::new(&repo)).unwrap();
        let status = git(root, &["status", "--porcelain"]);
        std::fs::write(root.join("ignored"), b"generated output").unwrap();
        assert_eq!(first, repository_stamp(Path::new(&repo)).unwrap());
        std::fs::write(&file, [0, 2, 255]).unwrap();
        assert_eq!(status, git(root, &["status", "--porcelain"]));
        let second = repository_stamp(Path::new(&repo)).unwrap();
        assert_eq!(first.head, second.head);
        assert_ne!(first.dirty_digest, second.dirty_digest);
    }

    #[test]
    fn completion_stamp_rejects_an_unreadable_untracked_directory() {
        use std::os::unix::fs::PermissionsExt;

        // A privileged test runner can read the directory even in mode 000.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (_fixture, repo) = repository();
        let root = Path::new(&repo);
        let directory = root.join("private");
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(directory.join("file"), b"untracked").unwrap();
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o000)).unwrap();
        let stamp = repository_stamp(root);
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(stamp.is_err(), "{stamp:?}");
    }

    #[test]
    fn completion_stamp_uses_the_linked_worktree_index_from_a_subdirectory() {
        let (fixture, repo) = repository();
        let root = Path::new(&repo);
        let linked = fixture.path().join("linked");
        git(root, &["worktree", "add", "--detach", linked.to_str().unwrap(), "HEAD"]);
        let subdir = linked.join("subdir");
        std::fs::create_dir(&subdir).unwrap();
        let file = linked.join("README.md");
        let clean = repository_stamp(Path::new(&repo)).unwrap();
        let linked_clean = repository_stamp(&linked).unwrap();
        assert_eq!(clean.head, linked_clean.head);
        assert_eq!(linked_clean, repository_stamp(&subdir).unwrap());

        std::fs::write(&file, b"linked\n").unwrap();
        git(&linked, &["add", "README.md"]);
        std::fs::write(&file, b"base\n").unwrap();
        let index = git(&linked, &["rev-parse", ":README.md"]);
        let dirty = repository_stamp(&subdir).unwrap();
        assert_ne!(dirty, linked_clean);
        assert_eq!(dirty, repository_stamp(&linked).unwrap());
        assert_eq!(clean, repository_stamp(Path::new(&repo)).unwrap());
        assert_eq!(index, git(&linked, &["rev-parse", ":README.md"]));
        assert_eq!(std::fs::read(&file).unwrap(), b"base\n");
    }

    #[test]
    fn completion_stamp_distinguishes_intent_to_add_from_a_staged_empty_file() {
        let (_fixture, repo) = repository();
        let root = Path::new(&repo);
        std::fs::write(root.join("empty"), []).unwrap();
        git(root, &["add", "-N", "empty"]);
        let first = repository_stamp(Path::new(&repo)).unwrap();
        git(root, &["add", "empty"]);
        assert_ne!(first, repository_stamp(Path::new(&repo)).unwrap());
    }

    #[test]
    fn completion_stamp_tracks_hidden_edits_executable_modes_and_deletions() {
        use std::os::unix::fs::PermissionsExt;

        let (_fixture, repo) = repository();
        let root = Path::new(&repo);
        let file = root.join("README.md");
        git(root, &["update-index", "--assume-unchanged", "README.md"]);
        let clean = repository_stamp(Path::new(&repo)).unwrap();
        std::fs::write(&file, b"new!\n").unwrap();
        assert!(git(root, &["status", "--porcelain"]).is_empty());
        let edited = repository_stamp(Path::new(&repo)).unwrap();
        assert_ne!(clean, edited);
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        let executable = repository_stamp(Path::new(&repo)).unwrap();
        assert_ne!(edited, executable);
        std::fs::remove_file(&file).unwrap();
        assert_ne!(executable, repository_stamp(Path::new(&repo)).unwrap());
    }

    #[test]
    fn completion_stamp_hashes_raw_names_and_symlink_targets() {
        use std::os::unix::{ffi::OsStrExt, fs::symlink};

        let (fixture, repo) = repository();
        let root = Path::new(&repo);
        let first_target = fixture.path().join("outside");
        let second_target = fixture.path().join("other");
        // APFS refuses names that are not UTF-8 (EILSEQ), so macOS uses a
        // non-ASCII UTF-8 name, which Git still quotes unless it runs with -z.
        #[cfg(target_os = "macos")]
        let raw_name: &[u8] = "link-\u{e9}".as_bytes();
        #[cfg(not(target_os = "macos"))]
        let raw_name: &[u8] = b"link-\xff";
        let link = root.join(std::ffi::OsStr::from_bytes(raw_name));
        std::fs::write(&first_target, b"outside").unwrap();
        symlink(&first_target, &link).unwrap();
        let first = repository_stamp(Path::new(&repo)).unwrap();
        std::fs::write(&first_target, b"edited outside").unwrap();
        assert_eq!(first, repository_stamp(Path::new(&repo)).unwrap());
        std::fs::remove_file(&link).unwrap();
        symlink(&second_target, &link).unwrap();
        assert_ne!(first, repository_stamp(Path::new(&repo)).unwrap());
    }

    #[test]
    fn completion_stamp_tracks_dirty_submodule_contents() {
        let (_fixture, repo) = repository();
        let (_origin_fixture, origin) = repository();
        let root = Path::new(&repo);
        git(root, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", &origin, "nested"]);
        let file = root.join("nested/README.md");
        std::fs::write(&file, b"edit A\n").unwrap();
        let first = repository_stamp(Path::new(&repo)).unwrap();
        let status = git(root, &["status", "--porcelain"]);
        std::fs::write(&file, b"edit B\n").unwrap();
        assert_eq!(status, git(root, &["status", "--porcelain"]));
        assert_ne!(first, repository_stamp(Path::new(&repo)).unwrap());
    }

    #[test]
    fn same_path_edit_supersedes_proof_and_its_waiver() {
        let (_fixture, repo) = repository();
        let file = Path::new(&repo).join("README.md");
        let db = fixture();
        let contract = contract();
        let plan = EvalPlan {
            id: "plan".into(),
            contract_id: contract.id.clone(),
            schema_version: COMPLETION_SCHEMA_VERSION,
            risk: RiskTier::High,
            checks: ["review", "journey"]
                .into_iter()
                .map(|id| EvalCheck {
                    id: id.into(),
                    label: id.into(),
                    kind: EvalKind::UserTesting,
                    required: true,
                    executor: WORKER_EXECUTOR.into(),
                    command: None,
                    required_capabilities: vec![],
                    different_model_family: false,
                    reason: "required".into(),
                })
                .collect(),
        };
        save_contract(&db, &contract).unwrap();
        save_plan(&db, &plan).unwrap();
        std::fs::write(&file, b"edit A\n").unwrap();
        let first = repository_stamp(Path::new(&repo)).unwrap();
        let attempt = begin_attempt(&db, &plan, "s", &repo, &first, None).unwrap();
        waive(&db, &attempt, &["journey".into()], "manual check", "user", &first).unwrap();

        std::fs::write(&file, b"edit B\n").unwrap();
        let second = repository_stamp(Path::new(&repo)).unwrap();
        assert!(finalize(&db, &attempt, &second).unwrap_err().to_string().contains("stale"));
        assert!(waive(&db, &attempt, &["review".into()], "manual check", "user", &second).is_err());
        assert_eq!(latest_summary(&db, "s").unwrap().unwrap().verdict, CompletionVerdict::Superseded);
        let replacement = begin_attempt(&db, &plan, "s", &repo, &second, None).unwrap();
        assert!(finalize(&db, &replacement, &second).unwrap().waiver_reason.is_none());
    }

    fn verification_directive() -> DelegationRequest {
        DelegationRequest {
            schema_version: crate::delegation::SCHEMA_VERSION,
            role: crate::delegation::WorkerRole::Verification,
            objective: "Verify the orchestrator's own edit".into(),
            acceptance_criteria: vec!["the edit is present in the checkout".into()],
            known_facts: vec![],
            decisions: vec![],
            evidence_ids: vec![],
            relevant_files: vec![],
            owned_paths: vec![],
            write_mode: crate::delegation::WriteMode::ReadOnly,
            capability_tier: crate::delegation::CapabilityTier::Standard,
            effort: crate::delegation::Effort::Medium,
            network_access: false,
            writable_output_paths: vec![],
            verification: vec!["git diff --check".into()],
            output_contract: crate::delegation::OutputContract::VerificationResult,
            harness: None,
            model: None,
        }
    }

    /// Point the fixture workspace at the real temp repo so
    /// `repository_path_for_session` (`COALESCE(s.cwd, w.path)`) resolves to it.
    fn wire_workspace_to(db: &Connection, repository_path: &str) {
        db.execute(
            "UPDATE workspaces SET path=?2 WHERE id='w'",
            params!["w", repository_path],
        )
        .unwrap();
    }

    /// Issue #327, happy path: the orchestrator edited files directly and then
    /// delegated verification. A gate must open from the checkout's Git state —
    /// with no implementation worker ever having run.
    #[test]
    fn orchestrator_edits_open_a_verification_gate_without_a_worker() {
        let (_fixture, repo) = repository();
        std::fs::write(std::path::Path::new(&repo).join("README.md"), "edited\n").unwrap();
        let db = crate::runtime::DbLock::new(fixture());
        wire_workspace_to(&db.lock().unwrap(), &repo);
        let directive = verification_directive();

        assert!(matches!(
            ensure_verification_target(&db, "s", &directive, &HashSet::new()).unwrap(),
            VerificationTargetResolution::SelfRecorded(_)
        ));
        let db = db.lock().unwrap();
        let summary = latest_summary(&db, "s").unwrap().unwrap();
        assert_eq!(summary.verdict, CompletionVerdict::Verifying);
        assert_eq!(summary.repository.head, git(Path::new(&repo), &["rev-parse", "HEAD"]));
        assert!(
            !summary.checks.is_empty(),
            "the gate plans checks over the changed paths"
        );
        // The verifier can now find its bind target.
        assert_eq!(
            verification_target_path(&db, "s").unwrap(),
            Some(repo.clone())
        );
        let (stored_head, stored_path): (String, String) = db
            .query_row(
                "SELECT repository_head,repository_path FROM eval_attempts",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(stored_path, repo, "the attempt is bound to the task checkout");
        assert_eq!(stored_head, summary.repository.head);
    }

    /// Nothing implemented anywhere means nothing to record — but that must be
    /// a clean refusal, not a fabricated revision over a pristine tree.
    #[test]
    fn a_clean_checkout_records_no_orchestrator_revision() {
        let (_fixture, repo) = repository();
        let db = crate::runtime::DbLock::new(fixture());
        wire_workspace_to(&db.lock().unwrap(), &repo);
        let resolution = ensure_verification_target(&db, "s", &verification_directive(), &HashSet::new())
            .unwrap();
        assert_eq!(resolution, VerificationTargetResolution::Missing);
        let attempts: i64 = db.lock().unwrap()
            .query_row("SELECT COUNT(*) FROM eval_attempts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(attempts, 0);

        // A directory that is not even a repository is also Missing, not an error.
        let scratch = tempfile::tempdir().unwrap();
        wire_workspace_to(&db.lock().unwrap(), scratch.path().to_string_lossy().as_ref());
        let resolution = ensure_verification_target(&db, "s", &verification_directive(), &HashSet::new())
            .unwrap();
        assert_eq!(resolution, VerificationTargetResolution::Missing);
    }

    /// Recording twice over the same tree state must not stack gates: the first
    /// call self-records, the second finds the live gate and leaves it alone.
    #[test]
    fn self_recording_dedupes_while_the_stamp_is_unchanged() {
        let (_fixture, repo) = repository();
        std::fs::write(std::path::Path::new(&repo).join("README.md"), "edited\n").unwrap();
        let db = crate::runtime::DbLock::new(fixture());
        wire_workspace_to(&db.lock().unwrap(), &repo);
        let directive = verification_directive();

        let first = ensure_verification_target(&db, "s", &directive, &HashSet::new()).unwrap();
        let VerificationTargetResolution::SelfRecorded(attempt_id) = first else { panic!("{first:?}") };
        let second = ensure_verification_target(&db, "s", &directive, &HashSet::new()).unwrap();
        assert_eq!(second, VerificationTargetResolution::Existing(attempt_id));

        let attempts: i64 = db.lock().unwrap()
            .query_row("SELECT COUNT(*) FROM eval_attempts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(attempts, 1, "one revision per unchanged tree state");
    }

    /// A person's "Verify these changes" over chat `s` in workspace `w`.
    mod session_gate {
        use super::*;

        fn run(repo: &Path, args: &[&str]) -> String {
            let output = crate::git::git_command(repo).args(args).output().unwrap();
            assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8_lossy(&output.stdout).trim().to_owned()
        }

        fn commit(repo: &Path, file: &str, text: &str, message: &str) {
            std::fs::write(repo.join(file), text).unwrap();
            run(repo, &["add", "."]);
            run(repo, &["commit", "-q", "-m", message]);
        }

        /// A one-commit JavaScript repository on `main` with a build and a test
        /// script, wired as the chat's checkout.
        fn checkout() -> (tempfile::TempDir, std::path::PathBuf, crate::runtime::DbLock) {
            let dir = tempfile::tempdir().unwrap();
            let repo = dir.path().join("task");
            std::fs::create_dir(&repo).unwrap();
            run(&repo, &["init", "-q", "-b", "main"]);
            run(&repo, &["config", "user.email", "bridge-test@example.invalid"]);
            run(&repo, &["config", "user.name", "Bridge Test"]);
            run(&repo, &["config", "commit.gpgsign", "false"]);
            std::fs::write(repo.join("README.md"), "base\n").unwrap();
            std::fs::write(
                repo.join("package.json"),
                r#"{"scripts":{"build":"node index.js","test":"node index.js"}}"#,
            )
            .unwrap();
            commit(&repo, "index.js", "console.log('base')\n", "base");
            let db = fixture();
            wire_workspace_to(&db, &repo.to_string_lossy());
            (dir, repo, crate::runtime::DbLock::new(db))
        }

        fn edit(repo: &Path, text: &str) {
            std::fs::write(repo.join("index.js"), format!("console.log('{text}')\n")).unwrap();
        }

        const LONG_AGO: &str = "2000-01-01T00:00:00+00:00";

        fn now() -> String {
            Utc::now().to_rfc3339()
        }

        /// A history entry for `session`: a turn, or a runtime change when
        /// `kind` is `session.model_changed` and `change` names both harnesses.
        fn entry(db: &crate::runtime::DbLock, session: &str, kind: &str, change: Option<(&str, &str)>, at: &str) {
            let data = change.map_or(serde_json::json!({}), |(from, to)| serde_json::json!({"previousHarness": from, "harness": to}));
            db.lock().unwrap().execute(
                "INSERT INTO session_entries(id,session_id,sequence,kind,payload,created_at)
                 VALUES(lower(hex(randomblob(8))),?1,(SELECT COALESCE(MAX(sequence),0)+1 FROM session_entries WHERE session_id=?1),?2,?3,?4)",
                params![session, kind, serde_json::json!({"data": data}).to_string(), at],
            ).unwrap();
        }

        fn turn(db: &crate::runtime::DbLock, session: &str, at: &str) {
            entry(db, session, "turn.completed", None, at);
        }

        /// A usage row, the only trace some restarts leave of the harness a
        /// turn ran on.
        fn usage(db: &crate::runtime::DbLock, session: &str, harness: Option<&str>, source: &str, at: &str) {
            db.lock().unwrap().execute(
                "INSERT INTO usage_ledger(workspace_id,session_id,harness,source,created_at) VALUES('w',?1,?2,?3,?4)",
                params![session, harness, source, at],
            ).unwrap();
        }

        fn open(db: &crate::runtime::DbLock, checks_only: bool, reviewer: bool) -> SessionGate {
            open_session_gate(db, "s", checks_only, |_, implementer| {
                assert_eq!(implementer, "codex", "a chat with no worker is its own implementer");
                Ok(reviewer)
            })
            .unwrap()
        }

        fn opened(gate: SessionGate) -> (CompletionSummary, bool, Option<String>) {
            match gate {
                SessionGate::Opened { summary, created, base_commit } => (summary, created, base_commit),
                SessionGate::Refused { reason, message } => panic!("refused: {reason:?}: {message}"),
            }
        }

        fn reason(gate: &SessionGate) -> Option<VerifyRefusal> {
            match gate {
                SessionGate::Refused { reason, .. } => Some(*reason),
                SessionGate::Opened { .. } => None,
            }
        }

        /// Contracts, plans, attempts, events, router decisions and the chat's
        /// status: what a refusal must leave exactly as it was.
        fn footprint(db: &crate::runtime::DbLock) -> (Vec<i64>, String) {
            let db = db.lock().unwrap();
            let count = |table: &str| -> i64 {
                db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0)).unwrap()
            };
            let status: String = db.query_row("SELECT status FROM sessions WHERE id='s'", [], |row| row.get(0)).unwrap();
            let counts = ["completion_contracts", "eval_plans", "eval_attempts", "events", "session_entries", "router_decisions"]
                .into_iter()
                .map(count)
                .collect();
            (counts, status)
        }

        fn attempts(db: &crate::runtime::DbLock) -> i64 {
            footprint(db).0[2]
        }

        fn refuses(db: &crate::runtime::DbLock, checks_only: bool, reviewer: bool, expected: VerifyRefusal) {
            let before = footprint(db);
            let gate = open(db, checks_only, reviewer);
            assert_eq!(reason(&gate), Some(expected), "{gate:?}");
            assert_eq!(footprint(db), before, "a {expected:?} refusal wrote something");
        }

        fn criteria(db: &crate::runtime::DbLock) -> Vec<String> {
            let stored: String = db
                .lock()
                .unwrap()
                .query_row("SELECT acceptance_criteria FROM completion_contracts ORDER BY rowid DESC LIMIT 1", [], |row| row.get(0))
                .unwrap();
            serde_json::from_str(&stored).unwrap()
        }

        fn pass_every_check(db: &crate::runtime::DbLock, repo: &Path, summary: &CompletionSummary, reviewer: Option<&str>) {
            let stamp = repository_stamp(repo).unwrap();
            let conn = db.lock().unwrap();
            for check in &summary.checks {
                let review = check.executor == WORKER_EXECUTOR;
                record_check(&conn, &summary.attempt_id, &CheckRun {
                    status: CheckStatus::Passed,
                    executor: if review { WORKER_RESULT_EXECUTOR.into() } else { SHELL_EXECUTOR.into() },
                    verifier_family: if review { reviewer.map(str::to_owned) } else { None },
                    output_digest: Some("sha256:ok".into()),
                    detail: Some("ok".into()),
                    ..check.clone()
                })
                .unwrap();
            }
            finalize(&conn, &summary.attempt_id, &stamp).unwrap();
        }

        #[test]
        fn uncommitted_edits_open_a_full_gate() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let (summary, created, base) = opened(open(&db, false, true));
            assert!(created);
            assert_eq!(base, None, "on its base branch only the working tree counts");
            assert_eq!(summary.verdict, CompletionVerdict::Verifying);
            assert!(!summary.reviewed);
            assert_eq!(summary.implementer_family.as_deref(), Some("codex"));
            assert_eq!(
                criteria(&db),
                [VERIFY_BUILD_CRITERION, VERIFY_TESTS_CRITERION, VERIFY_REVIEW_CRITERION]
            );
            let review = summary.checks.iter().filter(|check| check.check_id == VERIFY_REVIEW_CHECK).count();
            assert_eq!(review, 1, "exactly one review: {:?}", summary.checks);
            let commands = summary.checks.iter().filter_map(|check| check.command.clone()).collect::<Vec<_>>();
            assert_eq!(commands, ["npm run build", "npm run test"], "{:?}", summary.checks);
            assert!(summary.checks.iter().all(|check| check.kind != EvalKind::UserTesting));
            let (implementer, path): (Option<String>, String) = db
                .lock()
                .unwrap()
                .query_row("SELECT implementer_family,repository_path FROM eval_attempts", [], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap();
            assert_eq!(implementer.as_deref(), Some("codex"));
            assert_eq!(path, repo.to_string_lossy());
        }

        #[test]
        fn commits_on_a_clean_tree_open_a_gate_against_the_merge_base() {
            let (_fixture, repo, db) = checkout();
            let base = run(&repo, &["rev-parse", "HEAD"]);
            run(&repo, &["checkout", "-q", "-b", "feature"]);
            commit(&repo, "index.js", "console.log('feature')\n", "feature");
            // `main` moves on after the branch point; only the branch's own
            // commit is the change.
            run(&repo, &["checkout", "-q", "main"]);
            commit(&repo, "later.txt", "later\n", "later on main");
            run(&repo, &["checkout", "-q", "feature"]);
            assert_eq!(run(&repo, &["status", "--porcelain"]), "");
            let (summary, created, merge_base) = opened(open(&db, false, true));
            assert!(created);
            assert_eq!(merge_base.as_deref(), Some(base.as_str()));
            assert_eq!(summary.repository.head, run(&repo, &["rev-parse", "HEAD"]));
        }

        /// A branch pushed to its own remote copy is still a change against the
        /// default branch: the gate covers every commit since `main`, not only
        /// the ones not yet pushed.
        #[test]
        fn a_pushed_branch_still_covers_every_commit_since_main() {
            let (fixture, repo, db) = checkout();
            let origin = fixture.path().join("origin.git");
            run(fixture.path(), &["init", "-q", "--bare", "-b", "main", &origin.to_string_lossy()]);
            run(&repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
            run(&repo, &["push", "-q", "-u", "origin", "main"]);
            let base = run(&repo, &["rev-parse", "HEAD"]);
            run(&repo, &["checkout", "-q", "-b", "feature"]);
            commit(&repo, "index.js", "console.log('first')\n", "first");
            run(&repo, &["push", "-q", "-u", "origin", "feature"]);
            assert_eq!(run(&repo, &["rev-parse", "--abbrev-ref", "@{upstream}"]), "origin/feature");
            assert_eq!(run(&repo, &["status", "--porcelain"]), "");

            let (first, created, merge_base) = opened(open(&db, false, true));
            assert!(created, "a clean pushed branch is not 'nothing changed'");
            assert_eq!(merge_base.as_deref(), Some(base.as_str()));
            assert_eq!(criteria(&db), [VERIFY_BUILD_CRITERION, VERIFY_TESTS_CRITERION, VERIFY_REVIEW_CRITERION]);

            commit(&repo, "notes.txt", "second\n", "second");
            let (second, created, merge_base) = opened(open(&db, false, true));
            assert!(created);
            assert_ne!(second.attempt_id, first.attempt_id);
            assert_eq!(merge_base.as_deref(), Some(base.as_str()), "the base is main, not the pushed copy");
            let evidence = crate::git::derive_repository_evidence(&repo, merge_base.as_deref()).unwrap();
            let changed = evidence.changed_paths();
            assert!(changed.contains(&"index.js".to_owned()) && changed.contains(&"notes.txt".to_owned()), "{changed:?}");
        }

        #[test]
        fn a_clean_merged_checkout_refuses_nothing_changed() {
            let (_fixture, repo, db) = checkout();
            refuses(&db, false, true, VerifyRefusal::NothingChanged);
            run(&repo, &["checkout", "-q", "-b", "feature"]);
            commit(&repo, "index.js", "console.log('feature')\n", "feature");
            run(&repo, &["checkout", "-q", "main"]);
            run(&repo, &["merge", "-q", "--ff-only", "feature"]);
            refuses(&db, false, true, VerifyRefusal::NothingChanged);
            refuses(&db, true, true, VerifyRefusal::NothingChanged);
        }

        #[test]
        fn a_second_request_returns_the_open_gate() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let (first, created, _) = opened(open(&db, false, true));
            assert!(created);
            let (second, created, _) = opened(open(&db, false, true));
            assert!(!created, "the same tree reuses its gate");
            assert_eq!(second.attempt_id, first.attempt_id);
            // A full gate also answers a checks-only request.
            let (third, created, _) = opened(open(&db, true, false));
            assert!(!created);
            assert_eq!(third.attempt_id, first.attempt_id);
            assert_eq!(attempts(&db), 1);
            // A new edit is a new tree: the old gate is superseded.
            edit(&repo, "edited again");
            let (fourth, created, _) = opened(open(&db, false, true));
            assert!(created);
            assert_ne!(fourth.attempt_id, first.attempt_id);
        }

        /// A checks-only gate does not answer a request for a review: the full
        /// request supersedes it and opens a gate that plans one.
        #[test]
        fn a_full_request_supersedes_an_open_checks_only_gate() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let (checks_only, created, _) = opened(open(&db, true, false));
            assert!(created);
            assert!(checks_only.checks.iter().all(|check| check.check_id != VERIFY_REVIEW_CHECK));
            let (full, created, _) = opened(open(&db, false, true));
            assert!(created, "a checks-only gate must not stand in for a review");
            assert_ne!(full.attempt_id, checks_only.attempt_id);
            assert!(full.checks.iter().any(|check| check.check_id == VERIFY_REVIEW_CHECK));
            let old: String = db
                .lock()
                .unwrap()
                .query_row("SELECT status FROM eval_attempts WHERE id=?1", params![checks_only.attempt_id], |row| row.get(0))
                .unwrap();
            assert_eq!(old, "superseded");
            let (again, created, _) = opened(open(&db, true, false));
            assert!(!created);
            assert_eq!(again.attempt_id, full.attempt_id);
        }

        /// A gate that already verified this exact tree is returned, not rerun;
        /// a verified checks-only gate still does not answer a review request.
        #[test]
        fn a_verified_gate_is_reused_for_the_same_tree() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let (summary, _, _) = opened(open(&db, true, false));
            pass_every_check(&db, &repo, &summary, None);
            let (again, created, _) = opened(open(&db, true, false));
            assert!(!created, "the verified gate answers the same checks-only request");
            assert_eq!(again.attempt_id, summary.attempt_id);
            assert_eq!(again.verdict, CompletionVerdict::Verified);
            let (full, created, _) = opened(open(&db, false, true));
            assert!(created);
            assert_ne!(full.attempt_id, summary.attempt_id);
        }

        #[test]
        fn with_one_family_only_a_checks_only_request_opens() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            refuses(&db, false, false, VerifyRefusal::NoEligibleVerifier);
            let (summary, created, _) = opened(open(&db, true, false));
            assert!(created);
            assert_eq!(criteria(&db), [VERIFY_BUILD_CRITERION, VERIFY_TESTS_CRITERION]);
            assert!(summary.checks.iter().all(|check| check.executor == SHELL_EXECUTOR), "{:?}", summary.checks);
        }

        /// No build or test command fits the changed files: a gate never claims
        /// the change builds or its tests pass, and checks alone have nothing
        /// to run.
        #[test]
        fn a_change_with_no_build_or_test_command_records_neither_criterion() {
            let (_fixture, repo, db) = checkout();
            std::fs::write(repo.join("README.md"), "edited\n").unwrap();
            refuses(&db, true, true, VerifyRefusal::NoChecksAvailable);
            let (summary, created, _) = opened(open(&db, false, true));
            assert!(created);
            assert_eq!(criteria(&db), [VERIFY_REVIEW_CRITERION]);
            assert_eq!(
                summary.checks.iter().map(|check| check.check_id.as_str()).collect::<Vec<_>>(),
                [VERIFY_REVIEW_CHECK],
                "the planner's git diff --check fallback proves neither"
            );
        }

        #[test]
        fn a_passing_checks_only_gate_never_reports_a_review() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let (summary, _, _) = opened(open(&db, true, false));
            pass_every_check(&db, &repo, &summary, None);
            let done = latest_summary(&db.lock().unwrap(), "s").unwrap().unwrap();
            assert_eq!(done.verdict, CompletionVerdict::Verified);
            assert!(!done.reviewed, "checks passing is not a review");
            assert_eq!(serde_json::to_value(&done).unwrap()["reviewed"], serde_json::json!(false));
        }

        #[test]
        fn a_review_from_another_family_marks_the_gate_reviewed() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let (summary, _, _) = opened(open(&db, false, true));
            pass_every_check(&db, &repo, &summary, Some("claude"));
            let done = latest_summary(&db.lock().unwrap(), "s").unwrap().unwrap();
            assert_eq!(done.verdict, CompletionVerdict::Verified);
            assert!(done.reviewed);
        }

        /// An older gate planned its semantic check without requiring another
        /// family. A pass by the implementer's own family, in any letter case,
        /// is not an independent review.
        #[test]
        fn a_same_family_pass_on_an_older_gate_is_not_a_review() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let mut plan = session_gate_plan("older", &repo, vec!["index.js".into()], false);
            let review = plan.checks.iter_mut().find(|check| check.id == VERIFY_REVIEW_CHECK).unwrap();
            review.id = "semantic-verification".into();
            review.different_model_family = false;
            let contract = CompletionContract {
                id: "older".into(),
                workspace_id: "w".into(),
                session_id: "s".into(),
                schema_version: COMPLETION_SCHEMA_VERSION,
                acceptance_criteria: vec!["It works".into()],
                markdown_projection: None,
                markdown_committed: false,
            };
            let stamp = repository_stamp(&repo).unwrap();
            {
                let conn = db.lock().unwrap();
                create_flow(&conn, &contract, &plan, "s", &repo.to_string_lossy(), &stamp, Some("codex")).unwrap();
            }
            let summary = latest_summary(&db.lock().unwrap(), "s").unwrap().unwrap();
            pass_every_check(&db, &repo, &summary, Some("Codex"));
            let done = latest_summary(&db.lock().unwrap(), "s").unwrap().unwrap();
            assert_eq!(done.verdict, CompletionVerdict::Verified);
            assert!(!done.reviewed, "the implementer's own family read it: {:?}", done.checks);

            let semantic = done.checks.iter().find(|check| check.check_id == "semantic-verification").unwrap().clone();
            let none = HashSet::new();
            assert!(!reviewed(std::slice::from_ref(&semantic), Some("codex"), &none));
            assert!(!reviewed(std::slice::from_ref(&semantic), Some(" CODEX "), &none));
            assert!(!reviewed(std::slice::from_ref(&semantic), None, &none), "an unknown implementer proves nothing");
            let other = CheckRun { verifier_family: Some("Claude".into()), ..semantic.clone() };
            assert!(reviewed(std::slice::from_ref(&other), Some("codex"), &none));
            let planned = HashSet::from(["semantic-verification".to_owned()]);
            assert!(reviewed(std::slice::from_ref(&other), None, &planned));
        }

        #[test]
        fn a_running_turn_on_the_checkout_refuses() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            db.lock().unwrap().execute("UPDATE sessions SET status='working' WHERE id='s'", []).unwrap();
            refuses(&db, false, true, VerifyRefusal::TurnRunning);
            // A turn can be open while the status reads idle.
            db.lock().unwrap().execute("UPDATE sessions SET status='idle',active_turn_id='turn-1' WHERE id='s'", []).unwrap();
            refuses(&db, false, true, VerifyRefusal::TurnRunning);
            db.lock().unwrap().execute("UPDATE sessions SET active_turn_id=NULL WHERE id='s'", []).unwrap();
            // Another chat of the same family working in a directory inside the
            // same checkout.
            let inside = repo.join("src");
            std::fs::create_dir(&inside).unwrap();
            db.lock().unwrap().execute(
                "INSERT INTO sessions(id,harness,label,status,metric_source,kind,cwd) VALUES('other','codex','Other','resuming','reported','direct',?1)",
                params![inside.to_string_lossy()],
            ).unwrap();
            refuses(&db, true, true, VerifyRefusal::TurnRunning);
            db.lock().unwrap().execute("UPDATE sessions SET status='idle' WHERE id='other'", []).unwrap();
            // A verifier reading the tree is not writing it.
            db.lock().unwrap().execute_batch(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,active_turn_id) VALUES('reviewer','w','claude','Reviewer','working','reported','direct','turn-2');
                 INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,updated_at)
                    VALUES('reviewer','s','running','verification','key','pending','now');
                 INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,write_mode,lease_status,created_at,updated_at)
                    VALUES('reviewer','w','verification','standard','verification','read_only','active','now','now');",
            ).unwrap();
            let (_, created, _) = opened(open(&db, false, true));
            assert!(created, "neither the idle neighbour nor the verifier blocks it");
        }

        /// The chat edited files itself and an implementation worker from
        /// another family edited them too: no reviewer is independent of both,
        /// so a full request refuses and never asks the router.
        #[test]
        fn changes_from_two_families_refuse_a_review() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            db.lock().unwrap().execute_batch(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('child','w','claude','Child','idle','reported','direct');
                 INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,updated_at)
                    VALUES('child','s','stopped','implementation','key','reported','now');
                 INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,write_mode,lease_status,created_at,updated_at)
                    VALUES('child','w','implementation','standard','implementation','isolated','released','now','now');",
            ).unwrap();
            turn(&db, "child", &now());
            let before = footprint(&db);
            let gate = open_session_gate(&db, "s", false, |_, _| panic!("the router must not be asked")).unwrap();
            let SessionGate::Refused { reason, message } = gate else { panic!("opened: {gate:?}") };
            assert_eq!(reason, VerifyRefusal::MixedAuthors);
            assert!(message.starts_with("Claude and Codex have both changed this checkout"), "{message}");
            assert_eq!(footprint(&db), before);
            // Checks alone still run, recorded against the latest implementer.
            let (summary, created, _) = opened(open_session_gate(&db, "s", true, |_, _| panic!("not asked")).unwrap());
            assert!(created);
            assert_eq!(summary.implementer_family.as_deref(), Some("claude"));
        }

        #[test]
        fn another_family_on_the_same_checkout_counts_as_an_author() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            db.lock().unwrap().execute(
                "INSERT INTO sessions(id,harness,label,status,metric_source,kind,cwd) VALUES('other','OpenCode','Other','idle','reported','direct',?1)",
                params![repo.to_string_lossy()],
            ).unwrap();
            // Only asked questions, long before the base: not an author.
            turn(&db, "other", LONG_AGO);
            let (summary, _, _) = opened(open(&db, false, true));
            db.lock().unwrap().execute("UPDATE eval_attempts SET status='superseded' WHERE id=?1", params![summary.attempt_id]).unwrap();
            // A turn since the base makes it one, archived or not.
            db.lock().unwrap().execute("UPDATE sessions SET status='ended',archived_at=?1 WHERE id='other'", params![now()]).unwrap();
            turn(&db, "other", &now());
            refuses(&db, false, true, VerifyRefusal::MixedAuthors);
        }

        /// A chat that ran on Claude and then moved to Codex was changed by
        /// both, whether the move left a runtime-change entry or only the
        /// harness on a usage row. A full request refuses rather than hand the
        /// review to Claude, which wrote part of the change.
        #[test]
        fn a_chat_that_switched_harness_counts_every_family_it_ran_on() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            entry(&db, "s", "session.model_changed", Some(("claude", "codex")), &now());
            refuses(&db, false, true, VerifyRefusal::MixedAuthors);
            db.lock().unwrap().execute("DELETE FROM session_entries WHERE session_id='s'", []).unwrap();
            usage(&db, "s", Some(" Claude "), "reported", &now());
            refuses(&db, false, true, VerifyRefusal::MixedAuthors);
            db.lock().unwrap().execute("DELETE FROM usage_ledger", []).unwrap();
            usage(&db, "s", None, "provider.claude", &now());
            refuses(&db, false, true, VerifyRefusal::MixedAuthors);
            // A source that names no provider is not a family, and a switch
            // made before the base changed nothing on this branch.
            db.lock().unwrap().execute("DELETE FROM usage_ledger", []).unwrap();
            usage(&db, "s", None, "reported", &now());
            entry(&db, "s", "session.model_changed", Some(("claude", "codex")), LONG_AGO);
            let (summary, created, _) = opened(open(&db, false, true));
            assert!(created);
            assert_eq!(summary.implementer_family.as_deref(), Some("codex"));
        }

        /// A worker started by a worker, in its own worktree and with no lease
        /// row to say what it was for, still wrote this chat's change.
        #[test]
        fn a_worker_of_a_worker_with_no_known_role_counts_as_an_author() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let elsewhere = tempfile::tempdir().unwrap();
            db.lock().unwrap().execute_batch(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('lead','w','codex','Lead','stopped','reported','direct');
                 INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,updated_at)
                    VALUES('lead','s','completed','planning','key','reported','now');
                 INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,write_mode,lease_status,created_at,updated_at)
                    VALUES('lead','w','planning','standard','planning','readOnly','released','now','now');",
            ).unwrap();
            db.lock().unwrap().execute(
                "INSERT INTO sessions(id,harness,label,status,metric_source,kind,cwd,parent_session_id) VALUES('deep','claude','Deep','stopped','reported','direct',?1,'lead')",
                params![elsewhere.path().to_string_lossy()],
            ).unwrap();
            turn(&db, "lead", &now());
            // Idle since before the base, it changed nothing here.
            turn(&db, "deep", LONG_AGO);
            opened(open(&db, false, true));
            db.lock().unwrap().execute("UPDATE eval_attempts SET status='superseded'", []).unwrap();
            turn(&db, "deep", &now());
            refuses(&db, false, true, VerifyRefusal::MixedAuthors);
            // A read-only or verification lease is what leaves a worker out.
            db.lock().unwrap().execute(
                "INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,write_mode,lease_status,created_at,updated_at)
                    VALUES('deep','w','verification','standard','verification','readOnly','released','now','now')",
                [],
            ).unwrap();
            opened(open(&db, false, true));
        }

        /// Without a remote default branch or a local main or master, the
        /// commits this branch adds cannot be told from its history, so the
        /// answer is a refusal that says so, never "nothing changed".
        #[test]
        fn a_checkout_with_no_base_branch_refuses_with_that_reason() {
            let (_fixture, repo, db) = checkout();
            run(&repo, &["config", "init.defaultBranch", "no-such-branch"]);
            run(&repo, &["branch", "-M", "feature"]);
            refuses(&db, true, true, VerifyRefusal::NoBaseBranch);
            edit(&repo, "edited");
            refuses(&db, false, true, VerifyRefusal::NoBaseBranch);
            run(&repo, &["branch", "main"]);
            opened(open(&db, false, true));
        }

        #[test]
        fn a_worker_cannot_ask() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            db.lock().unwrap().execute("UPDATE sessions SET depth=1 WHERE id='s'", []).unwrap();
            refuses(&db, true, true, VerifyRefusal::NotTopLevel);
            db.lock().unwrap().execute("UPDATE sessions SET depth=0 WHERE id='s'", []).unwrap();
            db.lock().unwrap().execute_batch(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('lead','w','claude','Lead','idle','reported','orchestrator');
                 INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,updated_at)
                    VALUES('s','lead','stopped','implementation','key','reported','now');",
            ).unwrap();
            refuses(&db, false, true, VerifyRefusal::NotTopLevel);
        }

        #[test]
        fn a_chat_without_a_project_refuses() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            db.lock().unwrap().execute("UPDATE sessions SET workspace_id=NULL WHERE id='s'", []).unwrap();
            refuses(&db, true, true, VerifyRefusal::NoProject);
            // The contract's order: no project is reported before a running turn.
            db.lock().unwrap().execute("UPDATE sessions SET status='working' WHERE id='s'", []).unwrap();
            refuses(&db, false, true, VerifyRefusal::NoProject);
            db.lock().unwrap().execute("UPDATE sessions SET workspace_id='w',status='idle' WHERE id='s'", []).unwrap();
            let scratch = tempfile::tempdir().unwrap();
            wire_workspace_to(&db.lock().unwrap(), &scratch.path().to_string_lossy());
            refuses(&db, true, true, VerifyRefusal::NoProject);
        }

        /// Seeded exhaustive input permutation: all 128 combinations of the
        /// expected attempt, failed-worker binding, live-worker binding and
        /// queued-worker binding. Each case rolls back its gate transition.
        #[test]
        fn attempt_binding_seeded_property_128_cases() {
            const SEED: usize = 91;
            const CASES: usize = 128;
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let (summary, _, _) = opened(open(&db, false, true));
            let conn = db.lock().unwrap();
            let current = summary.attempt_id.as_str();
            for index in 0..CASES {
                // 73 is coprime to 128, so every input combination appears.
                let bits = (index * 73 + SEED) % CASES;
                let expected_current = bits & 1 != 0;
                let failed = (bits >> 1) & 3;
                let live = (bits >> 3) & 3;
                let queued = (bits >> 5) & 3;
                conn.execute_batch("SAVEPOINT binding_case").unwrap();
                for (id, mode, state) in [("failed", failed, "failed"), ("live", live, "working")] {
                    if mode == 0 { continue; }
                    conn.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,parent_session_id) VALUES(?1,'w','claude','Reviewer','stopped','reported','direct','s')", params![id]).unwrap();
                    conn.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,updated_at) VALUES(?1,'s',?2,'verification','key','pending','now')", params![id, state]).unwrap();
                    conn.execute("INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,write_mode,lease_status,created_at,updated_at) VALUES(?1,'w','verification','standard','verification','readOnly','released','now','now')", params![id]).unwrap();
                    let bound = match mode { 1 => Some(current), 2 => Some("other-attempt"), _ => None };
                    conn.execute("INSERT INTO worker_completion_inputs(child_session_id,request,updated_at,verification_attempt_id) VALUES(?1,'{}','now',?2)", params![id, bound]).unwrap();
                }
                if queued != 0 {
                    let bound = match queued { 1 => Some(current), 2 => Some("other-attempt"), _ => None };
                    let request = serde_json::json!({"role":"verification", "bridgeVerificationAttemptId": bound}).to_string();
                    conn.execute("INSERT INTO worker_queue(id,parent_session_id,workspace_id,turn_id,request,actual_model,queue_status,created_at,updated_at) VALUES('queued','s','w','turn',?1,'m','queued','now','now')", params![request]).unwrap();
                }
                let expected = if expected_current { Some(current) } else { Some("other-attempt") };
                let child = (failed != 0).then_some("failed");
                let closed = close_session_gate_without_reviewer(&conn, "s", child, expected, "test failure").unwrap();
                let should_close = expected_current && (failed == 0 || failed == 1) && live != 1 && queued != 1;
                assert_eq!(closed, should_close, "seed={SEED} case={index} bits={bits}");
                conn.execute_batch("ROLLBACK TO binding_case; RELEASE binding_case").unwrap();
            }
        }

        /// A verifier bound to a person's gate settled without a result: the
        /// gate closes as blocked with that reason once no other verifier for
        /// the chat is still live, and never for a verifier bound elsewhere.
        #[test]
        fn a_bound_verifier_that_settles_failed_closes_the_gate() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let (summary, _, _) = opened(open(&db, false, true));
            let verifier = |id: &str, state: &str, bound: Option<&str>| {
                let conn = db.lock().unwrap();
                conn.execute(
                    "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,parent_session_id) VALUES(?1,'w','claude','Reviewer','stopped','reported','direct','s')",
                    params![id],
                ).unwrap();
                conn.execute(
                    "INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,result_status,updated_at,worktree_path) VALUES(?1,'s',?2,'verification','key','reported','now',?3)",
                    params![id, state, repo.to_string_lossy()],
                ).unwrap();
                conn.execute(
                    "INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,write_mode,lease_status,created_at,updated_at) VALUES(?1,'w','verification','standard','verification','readOnly','released','now','now')",
                    params![id],
                ).unwrap();
                if let Some(bound) = bound {
                    conn.execute(
                        "INSERT INTO worker_completion_inputs(child_session_id,request,updated_at,verification_attempt_id) VALUES(?1,?3,'now',?2)",
                        params![id, bound, serde_json::to_string(&verification_directive()).unwrap()],
                    ).unwrap();
                }
            };
            let mut result = implementation_result(WorkerResultStatus::Failed, vec![]);
            result.summary = "the reviewer hit its usage limit".into();
            let deliver = |child: &str| {
                super::super::create_from_worker_result(&db, child, &result, Some(&summary.attempt_id), &HashSet::new()).unwrap()
            };
            verifier("stray", "failed", Some("another-attempt"));
            assert!(deliver("stray").is_none(), "a verifier bound to another gate closes nothing");
            verifier("first", "failed", Some(&summary.attempt_id));
            verifier("second", "working", Some(&summary.attempt_id));
            let pending = deliver("first").unwrap();
            assert_eq!(pending.verdict, CompletionVerdict::Verifying, "another verifier is still reviewing");
            assert_eq!(pending.checks.iter().find(|check| check.check_id == VERIFY_REVIEW_CHECK).unwrap().status, CheckStatus::Pending);
            db.lock().unwrap().execute("UPDATE worker_runtime SET lifecycle_state='failed' WHERE session_id='second'", []).unwrap();
            let queue_request = serde_json::json!({
                "role": "verification",
                "bridgeVerificationAttemptId": summary.attempt_id,
            });
            db.lock().unwrap().execute(
                "INSERT INTO worker_queue(id,parent_session_id,workspace_id,turn_id,request,actual_model,queue_status,created_at,updated_at)
                 VALUES('replacement','s','w','turn',?1,'m','dispatching','now','now')",
                params![queue_request.to_string()],
            ).unwrap();
            assert_eq!(deliver("first").unwrap().verdict, CompletionVerdict::Verifying, "the replacement is being dispatched");
            assert_eq!(
                bind_verification_worker(&db, "s", "second", Some(&summary.attempt_id), Some("replacement")).unwrap(),
                Some(repo.to_string_lossy().into_owned()),
            );
            verifier("old-live", "working", Some("another-attempt"));
            assert!(!close_session_gate_without_reviewer(&db.lock().unwrap(), "s", None, Some("another-attempt"), "old launch failed").unwrap(), "an old launch cannot close the new gate");
            assert_eq!(deliver("second").unwrap().verdict, CompletionVerdict::Failed);
            let (status, escalation): (String, Option<String>) = db.lock().unwrap().query_row(
                "SELECT status,escalation FROM eval_attempts WHERE id=?1",
                params![summary.attempt_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            ).unwrap();
            assert_eq!((status.as_str(), escalation.as_deref()), ("failed", Some(VERIFIER_LAUNCH_ESCALATION)));
            let closed = latest_summary(&db.lock().unwrap(), "s").unwrap().unwrap();
            let review = closed.checks.iter().find(|check| check.check_id == VERIFY_REVIEW_CHECK).unwrap();
            assert_eq!(review.status, CheckStatus::Blocked);
            assert!(review.detail.as_deref().unwrap().contains("usage limit"), "{review:?}");
            assert!(deliver("second").is_none(), "closing is once");
        }

        /// A gate whose reviewer never started is closed with the reason on its
        /// card, releases the chat, and the next request opens a fresh gate.
        #[test]
        fn a_failed_launch_closes_the_gate_and_the_next_request_starts_over() {
            let (_fixture, repo, db) = checkout();
            edit(&repo, "edited");
            let (summary, _, _) = opened(open(&db, false, true));
            let closed = close_gate_after_launch_failure(&db.lock().unwrap(), "s", &summary.attempt_id, "Claude is not signed in.")
                .unwrap()
                .unwrap();
            assert_eq!(closed.attempt_id, summary.attempt_id);
            assert_eq!(closed.verdict, CompletionVerdict::Failed);
            let review = closed.checks.iter().find(|check| check.check_id == VERIFY_REVIEW_CHECK).unwrap();
            assert_eq!(review.status, CheckStatus::Blocked);
            assert!(review.detail.as_deref().unwrap().contains("Claude is not signed in."), "{review:?}");
            assert!(closed.checks.iter().all(|check| check.status == CheckStatus::Blocked), "{:?}", closed.checks);
            let (escalation, status): (Option<String>, String) = db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT a.escalation,s.status FROM eval_attempts a JOIN sessions s ON s.id=a.session_id WHERE a.id=?1",
                    params![summary.attempt_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(escalation.as_deref(), Some(VERIFIER_LAUNCH_ESCALATION));
            assert_ne!(status, "waiting", "the chat is released");
            assert!(completion_allows_ready(&db.lock().unwrap(), "s").unwrap());
            // Closing twice is harmless.
            close_gate_after_launch_failure(&db.lock().unwrap(), "s", &summary.attempt_id, "again").unwrap();
            let (fresh, created, _) = opened(open(&db, false, true));
            assert!(created);
            assert_ne!(fresh.attempt_id, summary.attempt_id);
        }
    }

    /// An already-open gate wins over any new recording, whatever the directive
    /// says — self-recording exists to fill the gap, not to supersede live work.
    #[test]
    fn an_open_gate_is_left_alone_by_self_recording() {
        let (_fixture, repo) = repository();
        std::fs::write(std::path::Path::new(&repo).join("README.md"), "edited\n").unwrap();
        let db = crate::runtime::DbLock::new(fixture());
        wire_workspace_to(&db.lock().unwrap(), &repo);
        let mut directive = verification_directive();
        assert!(matches!(
            ensure_verification_target(&db, "s", &directive, &HashSet::new()).unwrap(),
            VerificationTargetResolution::SelfRecorded(_)
        ));

        directive.objective = "a different delegation over the same tree".into();
        let resolution = ensure_verification_target(&db, "s", &directive, &HashSet::new()).unwrap();
        assert!(matches!(resolution, VerificationTargetResolution::Existing(_)));
        let contracts: i64 = db.lock().unwrap()
            .query_row("SELECT COUNT(*) FROM completion_contracts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(contracts, 1, "no second contract behind the live gate");
    }

    /// Issue #327's complaint about the message: it assumed an implementation
    /// worker existed. Both remedies must now be named, each for its own case.
    #[test]
    fn missing_target_reason_names_both_remediations() {
        let reason = verification_target_unavailable_reason();
        assert!(reason.contains(VERIFICATION_TARGET_UNAVAILABLE), "{reason}");
        assert!(
            reason.contains("adopt or commit the"),
            "the unadopted-worker case keeps its remedy: {reason}"
        );
        assert!(
            reason.contains("delegate the implementation before requesting verification"),
            "the no-work-at-all case gets its own remedy: {reason}"
        );
    }
}
