//! Auto mode chat lifecycle and human plan-approval gate.
//!
//! An Auto mode chat shares the normal Bridge session table (`kind = 'direct'`
//! or `'orchestrator'`) and runs with `auto_mode = 1`. Submitting a goal stops
//! in [`AutoRunState::AwaitingPlanApproval`] with a persisted
//! [`AutoPlanProposal`] so no mutating tool or sandbox starts until the human
//! clicks **Approve & Run**. Once approved, `auto_non_interactive` flips to
//! `true` and the run moves to [`AutoRunState::Running`] for unattended
//! downstream execution.

use std::sync::Arc;

use bridge_protocol::messages::WorkspaceSessionKind;
pub use bridge_protocol::messages::{
    AutoDeliverable, AutoEvidenceRequest, AutoGoalKind, AutoGoalSpec, AutoPlanProposal,
    AutoSandboxSetup,
    AutoResourceRequest, AutoRunState, DeliverableKind, EvidenceKind, GpuKind, GpuRequest,
};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::json;
use uuid::Uuid;

use crate::agent::NormalizedEvent;
use crate::auto::runner::RunStage;
use crate::auto::sandbox_run::{parse_chat, SandboxChat};
use crate::BridgeError;
use crate::events::CoreEvent;
use crate::model::{AgentEvent, Session};
use crate::runtime::BridgeCore;
use crate::store;

/// Durable event kinds written to `session_entries` for Auto mode plans.
pub const EVENT_PLAN_PLANNING: &str = "auto.plan_planning";
pub const EVENT_PLAN_PROPOSED: &str = "auto.plan_proposed";
pub const EVENT_PLAN_FAILED: &str = "auto.plan_failed";
pub const EVENT_PLAN_APPROVED: &str = "auto.plan_approved";
pub const EVENT_RUN_CANCELLED: &str = "auto.run_cancelled";
/// The end of an approved run: `status` is `completed` or `failed` on the host
/// path (the sandbox path also writes `timed_out` and `cancelled`).
pub const EVENT_RUN_COMPLETED: &str = "auto.run_completed";
/// A sandbox run began its next stage: `data.stage` is a [`RunStage`].
pub const EVENT_RUN_STAGE: &str = "auto.run_stage";

/// Failure text when the user stops an in-flight read-only planning turn.
pub const PLANNING_STOPPED: &str = "Planning stopped. Send a message or retry to draft a plan.";

/// Failure text when the harness process ends while the run is still going.
pub const HARNESS_EXITED: &str = "The harness exited before the run finished.";
/// Failure text for a run Bridge finds still going when it starts.
pub const INTERRUPTED_AT_CLOSE: &str = "Interrupted when Bridge closed.";

/// Outcome of inspecting a `submit_input` call against an Auto mode session.
#[derive(Debug)]
pub enum AutoSubmitOutcome {
    /// Normal chat (`auto_mode = 0`): caller proceeds unchanged.
    NotAuto,
    /// Auto chat already past the planning gate (`running`, `verifying`, or terminal).
    Passthrough(AutoRunState),
    /// Handled inside the planning / revision gate without launching an adapter.
    Handled {
        session: Session,
        proposal: AutoPlanProposal,
        events: Vec<AgentEvent>,
    },
}

/// Core mutation output for `approve`, `revise`, and `cancel`.
#[derive(Debug)]
pub struct AutoActionOutcome {
    pub session: Session,
    pub proposal: Option<AutoPlanProposal>,
    pub events: Vec<AgentEvent>,
}

/// Encode [`AutoRunState`] for `sessions.auto_run_state`.
pub fn state_to_storage(state: AutoRunState) -> &'static str {
    match state {
        AutoRunState::Planning => "planning",
        AutoRunState::AwaitingPlanApproval => "awaiting_plan_approval",
        AutoRunState::Running => "running",
        AutoRunState::Verifying => "verifying",
        AutoRunState::Completed => "completed",
        AutoRunState::Failed => "failed",
        AutoRunState::Cancelled => "cancelled",
    }
}

/// Decode `sessions.auto_run_state`. Unknown values return `None`.
pub fn state_from_storage(value: &str) -> Option<AutoRunState> {
    match value {
        "planning" => Some(AutoRunState::Planning),
        "awaiting_plan_approval" => Some(AutoRunState::AwaitingPlanApproval),
        "running" => Some(AutoRunState::Running),
        "verifying" => Some(AutoRunState::Verifying),
        "completed" => Some(AutoRunState::Completed),
        "failed" => Some(AutoRunState::Failed),
        "cancelled" => Some(AutoRunState::Cancelled),
        _ => None,
    }
}

/// True for states that accept no further transitions.
pub fn is_terminal(state: AutoRunState) -> bool {
    matches!(
        state,
        AutoRunState::Completed | AutoRunState::Failed | AutoRunState::Cancelled
    )
}

/// True for states that can still be cancelled by the human.
pub fn is_active(state: AutoRunState) -> bool {
    !is_terminal(state)
}

/// Enforce the Auto mode state machine:
///
/// Immediate runs start `Planning -> Running -> Verifying -> Completed | Failed | Cancelled`.
/// Legacy plan-gated runs also support `Planning -> AwaitingPlanApproval -> Running`
/// (with `AwaitingPlanApproval -> Planning` for revisions). Self-fix verification
/// loops `Verifying -> Running`. Any active state may transition to `Failed` or
/// `Cancelled`.
pub fn can_transition(from: AutoRunState, to: AutoRunState) -> bool {
    match (from, to) {
        (AutoRunState::Planning, AutoRunState::Running) => true,
        (AutoRunState::Planning, AutoRunState::AwaitingPlanApproval) => true,
        (AutoRunState::AwaitingPlanApproval, AutoRunState::Planning) => true,
        (AutoRunState::AwaitingPlanApproval, AutoRunState::Running) => true,
        (AutoRunState::Running, AutoRunState::Verifying) => true,
        (AutoRunState::Running, AutoRunState::Completed) => true,
        (AutoRunState::Verifying, AutoRunState::Running) => true,
        (AutoRunState::Verifying, AutoRunState::Completed) => true,
        (state, AutoRunState::Failed | AutoRunState::Cancelled) if is_active(state) => true,
        _ => false,
    }
}

fn require_transition(from: AutoRunState, to: AutoRunState) -> Result<(), BridgeError> {
    if can_transition(from, to) {
        Ok(())
    } else {
        Err(BridgeError::Invalid(format!(
            "Cannot transition Auto run from {} to {}",
            state_to_storage(from),
            state_to_storage(to),
        )))
    }
}

fn execution_mode_from_kind(kind: &str) -> WorkspaceSessionKind {
    if kind == "direct" {
        WorkspaceSessionKind::Direct
    } else {
        WorkspaceSessionKind::Orchestrator
    }
}

fn execution_mode_to_storage(mode: WorkspaceSessionKind) -> &'static str {
    match mode {
        WorkspaceSessionKind::Direct => "direct",
        WorkspaceSessionKind::Orchestrator => "orchestrator",
    }
}

fn schema_installed(connection: &Connection) -> Result<bool, BridgeError> {
    let mut cols = connection.prepare("PRAGMA table_info(sessions)")?;
    let names: Vec<String> = cols
        .query_map([], |row| row.get(1))?
        .collect::<Result<_, _>>()?;
    let has_columns = names.iter().any(|name| name == "auto_mode")
        && names.iter().any(|name| name == "auto_run_state")
        && names.iter().any(|name| name == "auto_non_interactive");
    if !has_columns {
        return Ok(false);
    }
    let has_table: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='auto_plan_proposals')",
            [],
            |row| row.get(0),
        )?;
    if !has_table {
        return Ok(false);
    }
    let mut proposal_cols = connection.prepare("PRAGMA table_info(auto_plan_proposals)")?;
    let proposal_names: Vec<String> = proposal_cols
        .query_map([], |row| row.get(1))?
        .collect::<Result<_, _>>()?;
    if !proposal_names.iter().any(|name| name == "goal_spec_json") {
        return Ok(false);
    }
    let has_run_tables: bool = connection.query_row(
        "SELECT COUNT(*)=3 FROM sqlite_master WHERE type='table' AND name IN ('auto_runs','auto_sandbox_chats','auto_repo_setups')",
        [],
        |row| row.get(0),
    )?;
    Ok(has_run_tables)
}

/// Install the Auto mode columns on `sessions`, the `auto_plan_proposals`
/// table, and the `auto_runs` table. Read-only when already present so
/// concurrent openers never contend on a write lock.
pub(crate) fn install_store(connection: &mut Connection) -> Result<(), BridgeError> {
    if schema_installed(connection)? {
        return Ok(());
    }
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    store::add_column_if_missing(
        &transaction,
        "sessions",
        "auto_mode",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    store::add_column_if_missing(&transaction, "sessions", "auto_run_state", "TEXT")?;
    store::add_column_if_missing(
        &transaction,
        "sessions",
        "auto_non_interactive",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS auto_plan_proposals (
            plan_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,
            goal TEXT NOT NULL,
            feedback TEXT,
            summary TEXT NOT NULL,
            steps_json TEXT NOT NULL,
            verification_checklist_json TEXT NOT NULL,
            goal_spec_json TEXT,
            execution_mode TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_auto_plan_proposals_session
            ON auto_plan_proposals(session_id, revision DESC);
        CREATE TABLE IF NOT EXISTS auto_runs (
            run_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            branch TEXT NOT NULL,
            base_ref TEXT NOT NULL,
            head_sha TEXT,
            repo_path TEXT NOT NULL,
            snapshot_digest TEXT,
            ledger_digest TEXT,
            manifest_path TEXT,
            pr_number INTEGER,
            pr_url TEXT,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_auto_runs_session
            ON auto_runs(session_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS auto_sandbox_chats (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            chat_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auto_repo_setups (
            repo TEXT PRIMARY KEY,
            setup_json TEXT NOT NULL
        );",
    )?;
    store::add_column_if_missing(
        &transaction,
        "auto_plan_proposals",
        "goal_spec_json",
        "TEXT",
    )?;
    transaction.commit()?;
    Ok(())
}

/// Persisted metadata for an Auto sandbox run, enabling follow-up resumption
/// on the same task branch, cached snapshot digest, and pull request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoRunRecord {
    pub run_id: String,
    pub session_id: String,
    pub branch: String,
    pub base_ref: String,
    pub head_sha: Option<String>,
    pub repo_path: String,
    pub snapshot_digest: Option<String>,
    pub ledger_digest: Option<String>,
    pub manifest_path: Option<String>,
    pub pr_number: Option<u64>,
    pub pr_url: Option<String>,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

/// Inserts or updates one row in `auto_runs`.
pub fn upsert_auto_run(db: &Connection, record: &AutoRunRecord) -> Result<(), BridgeError> {
    let pr_number = record.pr_number.and_then(|n| i64::try_from(n).ok());
    db.execute(
        "INSERT INTO auto_runs (
            run_id, session_id, branch, base_ref, head_sha, repo_path,
            snapshot_digest, ledger_digest, manifest_path, pr_number, pr_url,
            status, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
        ON CONFLICT(run_id) DO UPDATE SET
            branch = excluded.branch,
            base_ref = excluded.base_ref,
            head_sha = excluded.head_sha,
            repo_path = excluded.repo_path,
            snapshot_digest = excluded.snapshot_digest,
            ledger_digest = excluded.ledger_digest,
            manifest_path = excluded.manifest_path,
            pr_number = excluded.pr_number,
            pr_url = excluded.pr_url,
            status = excluded.status,
            updated_at = excluded.updated_at",
        params![
            record.run_id,
            record.session_id,
            record.branch,
            record.base_ref,
            record.head_sha,
            record.repo_path,
            record.snapshot_digest,
            record.ledger_digest,
            record.manifest_path,
            pr_number,
            record.pr_url,
            record.status,
            record.created_at,
            record.updated_at,
        ],
    )?;
    Ok(())
}

/// Loads the most recently created `auto_runs` record for `session_id`.
pub fn latest_auto_run(
    db: &Connection,
    session_id: &str,
) -> Result<Option<AutoRunRecord>, BridgeError> {
    db.query_row(
        "SELECT run_id, session_id, branch, base_ref, head_sha, repo_path,
                snapshot_digest, ledger_digest, manifest_path, pr_number, pr_url,
                status, created_at, updated_at
         FROM auto_runs
         WHERE session_id = ?1
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1",
        params![session_id],
        |row| {
            let pr_raw: Option<i64> = row.get(9)?;
            Ok(AutoRunRecord {
                run_id: row.get(0)?,
                session_id: row.get(1)?,
                branch: row.get(2)?,
                base_ref: row.get(3)?,
                head_sha: row.get(4)?,
                repo_path: row.get(5)?,
                snapshot_digest: row.get(6)?,
                ledger_digest: row.get(7)?,
                manifest_path: row.get(8)?,
                pr_number: pr_raw.and_then(|n| u64::try_from(n).ok()),
                pr_url: row.get(10)?,
                status: row.get(11)?,
                created_at: row.get(12)?,
                updated_at: row.get(13)?,
            })
        },
    )
    .optional()
    .map_err(Into::into)
}

/// Classify a free-text Auto goal into a default [`AutoGoalKind`].
pub fn infer_goal_kind(goal: &str) -> AutoGoalKind {
    let lower = goal.to_ascii_lowercase();
    if [
        "train ",
        "fine-tune",
        "finetune",
        "scikit-learn",
        "sklearn",
        "pytorch",
        "tensorflow",
        "ml model",
        "classifier",
        "neural network",
        "model weights",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return AutoGoalKind::MlModel;
    }
    if [
        "research paper",
        "latex",
        "literature review",
        "whitepaper",
        "citation",
        "write a paper",
        "write a report",
        "technical report",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return AutoGoalKind::ResearchDocument;
    }
    if [
        "data analysis",
        "analyze the data",
        "analyse the data",
        "jupyter",
        "notebook",
        "exploratory analysis",
        "csv analysis",
        "dataset analysis",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return AutoGoalKind::DataAnalysis;
    }
    if [
        "new project",
        "from scratch",
        "scaffold a new",
        "create a new app",
        "build a new app",
        "build a new library",
        "greenfield",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return AutoGoalKind::NewProject;
    }
    AutoGoalKind::CodeChange
}

fn branch_deliverable() -> AutoDeliverable {
    AutoDeliverable {
        id: "task-branch".into(),
        kind: DeliverableKind::Branch,
        path: None,
        in_git: true,
    }
}

fn file_deliverable(id: &str, kind: DeliverableKind, path: &str, in_git: bool) -> AutoDeliverable {
    AutoDeliverable {
        id: id.into(),
        kind,
        path: Some(path.into()),
        in_git,
    }
}

fn evidence_req(
    id: &str,
    criterion: impl Into<String>,
    kinds: Vec<EvidenceKind>,
    hint: Option<&str>,
) -> AutoEvidenceRequest {
    AutoEvidenceRequest {
        id: id.into(),
        criterion: criterion.into(),
        kinds,
        hint: hint.map(str::to_string),
    }
}

/// Default structured deliverables, typed evidence requests, and resource
/// limits proposed for a goal kind. Evidence requests are editable by the
/// human before approval and are never Bridge-enforced verification gates.
pub fn default_goal_spec(
    goal: &str,
    goal_kind: AutoGoalKind,
    feedback_history: &[String],
) -> AutoGoalSpec {
    let clean_goal = summarize_goal(goal);
    let (deliverables, mut evidence) = match goal_kind {
        AutoGoalKind::MlModel => (
            vec![
                branch_deliverable(),
                file_deliverable("model-weights", DeliverableKind::ModelWeights, "artifacts/model", false),
            ],
            vec![
                evidence_req("metrics", "Held-out evaluation metrics across seeds", vec![EvidenceKind::Metrics, EvidenceKind::Plot], Some("metrics on held-out split, multiple seeds with mean and sd")),
                evidence_req("model-card", "Model card and reproducibility script", vec![EvidenceKind::ModelCard, EvidenceKind::ReproduceScript], Some("data split, seeds, compute used, and rerun command")),
                evidence_req("command-log", "Training and evaluation command output", vec![EvidenceKind::CommandLog], None),
            ],
        ),
        AutoGoalKind::ResearchDocument => (
            vec![
                branch_deliverable(),
                file_deliverable("document", DeliverableKind::Document, "output/paper.pdf", true),
            ],
            vec![
                evidence_req("compiled-document", "Compiled PDF and figure generation scripts", vec![EvidenceKind::Document, EvidenceKind::ReproduceScript], Some("include final PDF plus script that regenerates figures")),
                evidence_req("citations", "Citation verification report for referenced sources", vec![EvidenceKind::CitationReport], Some("verify cited titles, authors, and links exist")),
            ],
        ),
        AutoGoalKind::DataAnalysis => (
            vec![
                branch_deliverable(),
                file_deliverable("report", DeliverableKind::Report, "results/report.md", true),
            ],
            vec![
                evidence_req("notebook", "Executed notebook or reproduce script with output tables", vec![EvidenceKind::Notebook, EvidenceKind::ReproduceScript], Some("re-run from top to bottom on a clean kernel")),
                evidence_req("charts", "Summary charts and key quantitative metrics", vec![EvidenceKind::Plot, EvidenceKind::Metrics], None),
            ],
        ),
        AutoGoalKind::NewProject => (
            vec![branch_deliverable()],
            vec![
                evidence_req("goal", format!("Goal satisfied: {clean_goal}"), vec![EvidenceKind::CommandLog], None),
                evidence_req("tests", "Build and automated tests pass cleanly", vec![EvidenceKind::TestReport, EvidenceKind::CommandLog], Some("include build/test command and exit summary")),
            ],
        ),
        AutoGoalKind::CodeChange | AutoGoalKind::Other => (
            vec![branch_deliverable()],
            vec![
                evidence_req("goal", format!("Goal satisfied: {clean_goal}"), vec![EvidenceKind::CommandLog], None),
                evidence_req("scope", "Diff stays scoped to the approved plan with no unrelated changes", vec![EvidenceKind::CommandLog], Some("git diff --stat summary")),
                evidence_req("tests", "Build and automated tests pass cleanly", vec![EvidenceKind::TestReport, EvidenceKind::CommandLog], None),
            ],
        ),
    };

    if let Some(latest) = feedback_history.last().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        evidence.push(evidence_req(
            "revision",
            format!("Requested revision addressed: {latest}"),
            vec![EvidenceKind::CommandLog, EvidenceKind::Other],
            None,
        ));
    }

    AutoGoalSpec {
        goal_kind,
        deliverables,
        evidence,
        resources: AutoResourceRequest::default(),
    }
}

/// Validate that every workspace-relative deliverable path in `spec` stays
/// contained inside the workspace root.
pub fn validate_goal_spec(spec: &AutoGoalSpec) -> Result<(), BridgeError> {
    for deliverable in &spec.deliverables {
        if let Some(path) = deliverable.path.as_deref() {
            if !crate::factory::sandbox::is_contained_path(path) {
                return Err(BridgeError::Invalid(format!(
                    "Deliverable `{}` has invalid workspace-relative path `{path}`",
                    deliverable.id,
                )));
            }
        }
    }
    if spec.resources.cpus == 0 || spec.resources.memory_mib == 0 || spec.resources.disk_gib == 0 {
        return Err(BridgeError::Invalid(
            "Auto resource request cpus, memoryMib, and diskGib must be positive".into(),
        ));
    }
    if spec.resources.max_wall_clock_secs == 0 {
        return Err(BridgeError::Invalid(
            "Auto resource request maxWallClockSecs must be positive".into(),
        ));
    }
    if let Some(gpu) = &spec.resources.gpu {
        if gpu.count == 0 {
            return Err(BridgeError::Invalid(
                "Auto GPU request count must be positive".into(),
            ));
        }
    }
    Ok(())
}

fn checklist_from_spec(spec: &AutoGoalSpec) -> Vec<String> {
    spec.evidence.iter().map(|item| item.criterion.clone()).collect()
}

fn spec_from_legacy_checklist(checklist: Vec<String>) -> AutoGoalSpec {
    let evidence = checklist
        .into_iter()
        .enumerate()
        .map(|(index, criterion)| AutoEvidenceRequest {
            id: format!("check-{}", index + 1),
            criterion,
            kinds: vec![EvidenceKind::CommandLog],
            hint: None,
        })
        .collect();
    AutoGoalSpec {
        evidence,
        ..AutoGoalSpec::default()
    }
}

/// Build a structured plan proposal for a goal (and any accumulated revision
/// feedback). No files are modified and no sandbox or provider process starts.
pub fn build_plan_proposal(
    goal: &str,
    feedback_history: &[String],
    revision: u32,
    execution_mode: WorkspaceSessionKind,
) -> AutoPlanProposal {
    let clean_goal = summarize_goal(goal);
    let summary = if let Some(latest) = feedback_history.last() {
        format!(
            "Revision v{revision} for \"{clean_goal}\" incorporating: {}",
            summarize_goal(latest),
        )
    } else {
        format!("End-to-end plan for \"{clean_goal}\"")
    };

    let mut steps = match execution_mode {
        WorkspaceSessionKind::Direct => vec![
            format!("Inspect relevant repository files and tests for: {clean_goal}"),
            "Implement the minimal, focused changes using the selected harness directly".into(),
            "Run the project build, typecheck, and targeted test suite to self-review the diff".into(),
            "Exercise the updated behavior end-to-end and prepare a PR with verification evidence".into(),
        ],
        WorkspaceSessionKind::Orchestrator => vec![
            format!("Inspect repository structure and partition work for: {clean_goal}"),
            "Delegate implementation tasks to available Bridge subagents".into(),
            "Delegate code review and targeted test verification to available Bridge subagents".into(),
            "Synthesize results, verify the app end-to-end, and prepare a PR with evidence".into(),
        ],
    };

    for item in feedback_history {
        let note = item.trim();
        if !note.is_empty() {
            steps.push(format!("Incorporate requested change: {note}"));
        }
    }

    let goal_kind = infer_goal_kind(goal);
    let goal_spec = default_goal_spec(goal, goal_kind, feedback_history);

    AutoPlanProposal {
        plan_id: Uuid::new_v4().to_string(),
        summary,
        steps,
        goal_spec,
        revision,
        execution_mode,
    }
}

fn summarize_goal(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    const MAX_CHARS: usize = 140;
    if collapsed.chars().count() <= MAX_CHARS {
        collapsed
    } else {
        let truncated: String = collapsed.chars().take(MAX_CHARS - 1).collect();
        format!("{truncated}…")
    }
}

const MAX_PLAN_STEPS: usize = 25;
const MAX_PLAN_CHECKS: usize = 25;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawModelPlan {
    summary: Option<String>,
    steps: Option<Vec<String>>,
    #[serde(alias = "verification_checklist")]
    verification_checklist: Option<Vec<String>>,
    evidence: Option<Vec<RawModelEvidence>>,
    #[serde(alias = "goal_kind")]
    goal_kind: Option<AutoGoalKind>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawModelEvidence {
    id: Option<String>,
    criterion: String,
    #[serde(default)]
    kinds: Vec<EvidenceKind>,
    hint: Option<String>,
}

fn fenced_blocks(text: &str) -> Vec<(String, String)> {
    let mut blocks = Vec::new();
    let mut lines = text.lines();
    while let Some(line) = lines.next() {
        let trimmed = line.trim_start();
        if !trimmed.starts_with("```") {
            continue;
        }
        let fence_len = trimmed.bytes().take_while(|b| *b == b'`').count();
        let tag = trimmed[fence_len..].trim().to_ascii_lowercase();
        let mut body = Vec::new();
        let mut closed = false;
        for inner in lines.by_ref() {
            let inner_trimmed = inner.trim_start();
            let close_len = inner_trimmed.bytes().take_while(|b| *b == b'`').count();
            if close_len >= fence_len && inner_trimmed[close_len..].trim().is_empty() {
                closed = true;
                break;
            }
            body.push(inner);
        }
        if closed {
            blocks.push((tag, body.join("\n")));
        }
    }
    blocks
}

fn parse_raw_plan_value(candidate: &str) -> Result<RawModelPlan, String> {
    let value: serde_json::Value = serde_json::from_str(candidate.trim())
        .map_err(|error| format!("Malformed plan JSON: {error}"))?;
    if !value.is_object() {
        return Err("Plan JSON must be an object.".into());
    }
    serde_json::from_value(value).map_err(|error| format!("Invalid plan JSON fields: {error}"))
}

fn extract_raw_model_plan(assistant_text: &str) -> Result<RawModelPlan, String> {
    let blocks = fenced_blocks(assistant_text);
    if let Some((_, body)) = blocks
        .iter()
        .rev()
        .find(|(tag, _)| tag == "auto-plan" || tag == "auto_plan")
    {
        return parse_raw_plan_value(body);
    }
    for (tag, body) in blocks.iter().rev() {
        if tag == "json" || tag.is_empty() {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(body.trim()) {
                if value.get("steps").is_some() || value.get("summary").is_some() {
                    return serde_json::from_value(value)
                        .map_err(|error| format!("Invalid plan JSON fields: {error}"));
                }
            }
        }
    }
    let trimmed = assistant_text.trim();
    if trimmed.starts_with('{') && trimmed.ends_with('}') {
        return parse_raw_plan_value(trimmed);
    }
    Err("The model did not return a structured ```auto-plan JSON block.".into())
}

fn clean_string_list(items: Vec<String>, limit: usize) -> Vec<String> {
    items
        .into_iter()
        .map(|item| item.trim().to_owned())
        .filter(|item| !item.is_empty())
        .take(limit)
        .collect()
}

fn build_model_evidence(
    evidence: Option<Vec<RawModelEvidence>>,
    checklist: Option<Vec<String>>,
) -> Vec<AutoEvidenceRequest> {
    if let Some(items) = evidence {
        let cleaned: Vec<AutoEvidenceRequest> = items
            .into_iter()
            .filter_map(|item| {
                let criterion = item.criterion.trim().to_owned();
                if criterion.is_empty() {
                    return None;
                }
                let kinds = if item.kinds.is_empty() {
                    vec![EvidenceKind::CommandLog]
                } else {
                    item.kinds
                };
                let hint = item
                    .hint
                    .map(|value| value.trim().to_owned())
                    .filter(|value| !value.is_empty());
                let id = item
                    .id
                    .map(|value| value.trim().to_owned())
                    .filter(|value| !value.is_empty());
                Some((id, criterion, kinds, hint))
            })
            .take(MAX_PLAN_CHECKS)
            .enumerate()
            .map(|(index, (id, criterion, kinds, hint))| AutoEvidenceRequest {
                id: id.unwrap_or_else(|| format!("check-{}", index + 1)),
                criterion,
                kinds,
                hint,
            })
            .collect();
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    clean_string_list(checklist.unwrap_or_default(), MAX_PLAN_CHECKS)
        .into_iter()
        .enumerate()
        .map(|(index, criterion)| AutoEvidenceRequest {
            id: format!("check-{}", index + 1),
            criterion,
            kinds: vec![EvidenceKind::CommandLog],
            hint: None,
        })
        .collect()
}

/// Parse a structured [`AutoPlanProposal`] from the model's read-only planning
/// turn reply. Returns a user-facing reason when the output is missing,
/// malformed, or empty so the run stays retryable in `Planning`.
pub fn parse_model_plan(
    assistant_text: &str,
    goal: &str,
    revision: u32,
    execution_mode: WorkspaceSessionKind,
    plan_id: Option<String>,
    base_goal_spec: Option<AutoGoalSpec>,
) -> Result<AutoPlanProposal, String> {
    if assistant_text.trim().is_empty() {
        return Err("The planning turn ended without a response.".into());
    }
    let raw = extract_raw_model_plan(assistant_text)?;
    let summary = raw
        .summary
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Plan JSON is missing a non-empty \"summary\".".to_owned())?;
    let steps = clean_string_list(raw.steps.unwrap_or_default(), MAX_PLAN_STEPS);
    if steps.is_empty() {
        return Err("Plan JSON must include at least one non-empty step in \"steps\".".into());
    }
    let evidence = build_model_evidence(raw.evidence, raw.verification_checklist);
    if evidence.is_empty() {
        return Err(
            "Plan JSON must include at least one item in \"verificationChecklist\" or \"evidence\"."
                .into(),
        );
    }
    let mut goal_spec = match base_goal_spec {
        Some(spec) => spec,
        None => {
            let kind = raw.goal_kind.unwrap_or_else(|| infer_goal_kind(goal));
            default_goal_spec(goal, kind, &[])
        }
    };
    if let Some(kind) = raw.goal_kind {
        goal_spec.goal_kind = kind;
    }
    goal_spec.evidence = evidence;
    validate_goal_spec(&goal_spec).map_err(|error| error.to_string())?;
    Ok(AutoPlanProposal {
        plan_id: plan_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
        summary,
        steps,
        goal_spec,
        revision,
        execution_mode,
    })
}

struct SessionAutoMeta {
    auto_mode: bool,
    auto_run_state: Option<AutoRunState>,
    kind: String,
    harness: String,
}

fn read_session_meta(db: &Connection, session_id: &str) -> Result<SessionAutoMeta, BridgeError> {
    let row: Option<(i64, Option<String>, String, String)> = db
        .query_row(
            "SELECT auto_mode, auto_run_state, kind, harness FROM sessions WHERE id=?1",
            params![session_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((auto_flag, raw_state, kind, harness)) = row else {
        return Err(BridgeError::Invalid(format!("Unknown session {session_id}")));
    };
    let auto_mode = auto_flag != 0;
    let auto_run_state = raw_state.as_deref().and_then(state_from_storage);
    Ok(SessionAutoMeta {
        auto_mode,
        auto_run_state,
        kind,
        harness,
    })
}

struct StoredProposal {
    proposal: AutoPlanProposal,
    goal: String,
    feedback: Option<String>,
    status: String,
}

fn read_latest_proposal_row(
    db: &Connection,
    session_id: &str,
) -> Result<Option<StoredProposal>, BridgeError> {
    let row: Option<(
        String,
        i64,
        String,
        Option<String>,
        String,
        String,
        String,
        Option<String>,
        String,
        String,
    )> = db
        .query_row(
            "SELECT plan_id, revision, goal, feedback, summary, steps_json, verification_checklist_json, goal_spec_json, execution_mode, status
             FROM auto_plan_proposals
             WHERE session_id=?1
             ORDER BY revision DESC, rowid DESC
             LIMIT 1",
            params![session_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                ))
            },
        )
        .optional()?;
    let Some((
        plan_id,
        revision,
        goal,
        feedback,
        summary,
        steps_json,
        checklist_json,
        goal_spec_json,
        execution_mode,
        status,
    )) = row
    else {
        return Ok(None);
    };
    let steps: Vec<String> = serde_json::from_str(&steps_json).unwrap_or_default();
    let goal_spec: AutoGoalSpec = goal_spec_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<AutoGoalSpec>(raw).ok())
        .unwrap_or_else(|| {
            let legacy: Vec<String> = serde_json::from_str(&checklist_json).unwrap_or_default();
            spec_from_legacy_checklist(legacy)
        });
    Ok(Some(StoredProposal {
        proposal: AutoPlanProposal {
            plan_id,
            summary,
            steps,
            goal_spec,
            revision: u32::try_from(revision.max(1)).unwrap_or(1),
            execution_mode: execution_mode_from_kind(&execution_mode),
        },
        goal,
        feedback,
        status,
    }))
}

fn read_feedback_history(db: &Connection, session_id: &str) -> Result<Vec<String>, BridgeError> {
    let mut stmt = db.prepare(
        "SELECT feedback FROM auto_plan_proposals
         WHERE session_id=?1 AND feedback IS NOT NULL
         ORDER BY revision ASC",
    )?;
    let rows = stmt
        .query_map(params![session_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Read the latest persisted [`AutoPlanProposal`] for a session, if any.
pub fn latest_proposal(
    db: &Connection,
    session_id: &str,
) -> Result<Option<AutoPlanProposal>, BridgeError> {
    Ok(read_latest_proposal_row(db, session_id)?.map(|row| row.proposal))
}

fn insert_proposal(
    tx: &Transaction<'_>,
    session_id: &str,
    goal: &str,
    feedback: Option<&str>,
    proposal: &AutoPlanProposal,
    status: &str,
    now: &str,
) -> Result<(), BridgeError> {
    let steps_json = serde_json::to_string(&proposal.steps)
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let checklist_json = serde_json::to_string(&checklist_from_spec(&proposal.goal_spec))
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let goal_spec_json = serde_json::to_string(&proposal.goal_spec)
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    tx.execute(
        "INSERT INTO auto_plan_proposals(
            plan_id, session_id, revision, goal, feedback, summary,
            steps_json, verification_checklist_json, goal_spec_json, execution_mode, status,
            created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
        params![
            proposal.plan_id,
            session_id,
            i64::from(proposal.revision),
            goal,
            feedback,
            proposal.summary,
            steps_json,
            checklist_json,
            goal_spec_json,
            execution_mode_to_storage(proposal.execution_mode),
            status,
            now,
        ],
    )?;
    Ok(())
}

fn record_user_message(
    tx: &Transaction<'_>,
    session_id: &str,
    harness: &str,
    text: &str,
) -> Result<AgentEvent, BridgeError> {
    store::session_event_in_transaction(
        tx,
        session_id,
        &NormalizedEvent {
            kind: "message.completed".into(),
            item_id: Some(format!("user-{}", Uuid::new_v4())),
            role: Some("user".into()),
            status: Some("completed".into()),
            title: None,
            text: Some(text.to_owned()),
            data: json!({}),
        },
        &json!({ "adapter": harness }),
    )
}

fn record_plan_proposed_event(
    tx: &Transaction<'_>,
    session_id: &str,
    harness: &str,
    proposal: &AutoPlanProposal,
    previous_plan_id: Option<&str>,
    feedback: Option<&str>,
) -> Result<AgentEvent, BridgeError> {
    let mut data = json!({
        "planId": proposal.plan_id,
        "summary": proposal.summary,
        "steps": proposal.steps,
        "goalSpec": proposal.goal_spec,
        "verificationChecklist": checklist_from_spec(&proposal.goal_spec),
        "revision": proposal.revision,
        "executionMode": execution_mode_to_storage(proposal.execution_mode),
    });
    if let Some(prev) = previous_plan_id {
        data["previousPlanId"] = json!(prev);
    }
    if let Some(note) = feedback {
        data["feedback"] = json!(note);
    }
    store::session_event_in_transaction(
        tx,
        session_id,
        &NormalizedEvent {
            kind: EVENT_PLAN_PROPOSED.into(),
            item_id: Some(format!("auto-plan:{}", proposal.plan_id)),
            role: Some("assistant".into()),
            status: Some("pending".into()),
            title: Some(format!("Plan & checklist (v{})", proposal.revision)),
            text: Some(proposal.summary.clone()),
            data,
        },
        &json!({ "adapter": harness, "autoMode": true }),
    )
}

#[allow(clippy::too_many_arguments)]
fn record_plan_planning_event(
    tx: &Transaction<'_>,
    session_id: &str,
    harness: &str,
    plan_id: &str,
    revision: u32,
    execution_mode: WorkspaceSessionKind,
    goal: &str,
    previous_plan_id: Option<&str>,
    feedback: Option<&str>,
) -> Result<AgentEvent, BridgeError> {
    let mut data = json!({
        "planId": plan_id,
        "revision": revision,
        "executionMode": execution_mode_to_storage(execution_mode),
        "goal": goal,
    });
    if let Some(prev) = previous_plan_id {
        data["previousPlanId"] = json!(prev);
    }
    if let Some(note) = feedback {
        data["feedback"] = json!(note);
    }
    let summary = if revision > 1 {
        "Revising plan from your feedback (read-only)".to_owned()
    } else {
        "Reading repository files to write a tailored plan (read-only)".to_owned()
    };
    store::session_event_in_transaction(
        tx,
        session_id,
        &NormalizedEvent {
            kind: EVENT_PLAN_PLANNING.into(),
            item_id: Some(format!("auto-plan:{plan_id}")),
            role: Some("assistant".into()),
            status: Some("planning".into()),
            title: Some(format!("Drafting plan (v{revision})")),
            text: Some(summary),
            data,
        },
        &json!({ "adapter": harness, "autoMode": true }),
    )
}

#[allow(clippy::too_many_arguments)]
fn record_plan_failed_event(
    tx: &Transaction<'_>,
    session_id: &str,
    harness: &str,
    plan_id: &str,
    revision: u32,
    execution_mode: WorkspaceSessionKind,
    goal: &str,
    previous_plan_id: Option<&str>,
    feedback: Option<&str>,
    error: &str,
) -> Result<AgentEvent, BridgeError> {
    let clean_error = error.trim();
    let message = if clean_error.is_empty() {
        "Planning did not produce a valid plan."
    } else {
        clean_error
    };
    let mut data = json!({
        "planId": plan_id,
        "revision": revision,
        "executionMode": execution_mode_to_storage(execution_mode),
        "goal": goal,
        "error": message,
    });
    if let Some(prev) = previous_plan_id {
        data["previousPlanId"] = json!(prev);
    }
    if let Some(note) = feedback {
        data["feedback"] = json!(note);
    }
    store::session_event_in_transaction(
        tx,
        session_id,
        &NormalizedEvent {
            kind: EVENT_PLAN_FAILED.into(),
            item_id: Some(format!("auto-plan:{plan_id}")),
            role: Some("system".into()),
            status: Some("failed".into()),
            title: Some(format!("Plan v{revision} failed")),
            text: Some(message.to_owned()),
            data,
        },
        &json!({ "adapter": harness, "autoMode": true }),
    )
}

fn set_session_state(
    tx: &Transaction<'_>,
    session_id: &str,
    next: AutoRunState,
    non_interactive: Option<bool>,
) -> Result<(), BridgeError> {
    match non_interactive {
        Some(flag) => {
            tx.execute(
                "UPDATE sessions SET auto_run_state=?2, auto_non_interactive=?3 WHERE id=?1",
                params![session_id, state_to_storage(next), if flag { 1 } else { 0 }],
            )?;
        }
        None => {
            tx.execute(
                "UPDATE sessions SET auto_run_state=?2 WHERE id=?1",
                params![session_id, state_to_storage(next)],
            )?;
        }
    }
    Ok(())
}

fn load_session_required(db: &Connection, session_id: &str) -> Result<Session, BridgeError> {
    store::session(db, session_id)?
        .ok_or_else(|| BridgeError::Invalid(format!("Unknown session {session_id}")))
}

/// Persist an explicit [`AutoPlanProposal`] for a session currently in
/// [`AutoRunState::Planning`], transitioning it to
/// [`AutoRunState::AwaitingPlanApproval`].
pub fn propose_plan(
    db: &Connection,
    session_id: &str,
    goal: &str,
    proposal: AutoPlanProposal,
) -> Result<AutoActionOutcome, BridgeError> {
    validate_goal_spec(&proposal.goal_spec)?;
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode {
        return Err(BridgeError::Invalid(
            "Session is not an Auto mode chat".into(),
        ));
    }
    let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
    require_transition(current, AutoRunState::AwaitingPlanApproval)?;
    let now = Utc::now().to_rfc3339();
    let tx = db.unchecked_transaction()?;
    insert_proposal(&tx, session_id, goal, None, &proposal, "pending", &now)?;
    set_session_state(&tx, session_id, AutoRunState::AwaitingPlanApproval, Some(false))?;
    let event = record_plan_proposed_event(&tx, session_id, &meta.harness, &proposal, None, None)?;
    let session = load_session_required(&tx, session_id)?;
    tx.commit()?;
    Ok(AutoActionOutcome {
        session,
        proposal: Some(proposal),
        events: vec![event],
    })
}

/// Handle a user message submitted to an Auto mode session while in
/// [`AutoRunState::Planning`] (initial goal) or
/// [`AutoRunState::AwaitingPlanApproval`] (inline plan revision).
pub fn submit_goal_or_revision(
    db: &Connection,
    session_id: &str,
    text: &str,
) -> Result<AutoSubmitOutcome, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode {
        return Ok(AutoSubmitOutcome::NotAuto);
    }
    let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
    let execution_mode = execution_mode_from_kind(&meta.kind);
    let trimmed = text.trim();
    if matches!(
        current,
        AutoRunState::Planning | AutoRunState::AwaitingPlanApproval
    ) && trimmed.is_empty()
    {
        return Err(BridgeError::Invalid(
            "Auto mode needs a text goal or revision note before approval".into(),
        ));
    }
    let now = Utc::now().to_rfc3339();

    match current {
        AutoRunState::Planning => {
            require_transition(current, AutoRunState::AwaitingPlanApproval)?;
            let previous = read_latest_proposal_row(db, session_id)?;
            let revision = previous
                .as_ref()
                .map(|row| row.proposal.revision.saturating_add(1))
                .unwrap_or(1);
            let proposal = build_plan_proposal(trimmed, &[], revision, execution_mode);
            let tx = db.unchecked_transaction()?;
            let user_event = record_user_message(&tx, session_id, &meta.harness, trimmed)?;
            insert_proposal(&tx, session_id, trimmed, None, &proposal, "pending", &now)?;
            set_session_state(
                &tx,
                session_id,
                AutoRunState::AwaitingPlanApproval,
                Some(false),
            )?;
            let plan_event = record_plan_proposed_event(
                &tx,
                session_id,
                &meta.harness,
                &proposal,
                previous.as_ref().map(|row| row.proposal.plan_id.as_str()),
                None,
            )?;
            let session = load_session_required(&tx, session_id)?;
            tx.commit()?;
            Ok(AutoSubmitOutcome::Handled {
                session,
                proposal,
                events: vec![user_event, plan_event],
            })
        }
        AutoRunState::AwaitingPlanApproval => {
            let latest = read_latest_proposal_row(db, session_id)?.ok_or_else(|| {
                BridgeError::Invalid("No active Auto plan proposal found to revise".into())
            })?;
            let outcome = revise_plan(db, session_id, &latest.proposal.plan_id, trimmed)?;
            let proposal = outcome.proposal.ok_or_else(|| {
                BridgeError::Invalid("Revising the Auto plan produced no proposal".into())
            })?;
            Ok(AutoSubmitOutcome::Handled {
                session: outcome.session,
                proposal,
                events: outcome.events,
            })
        }
        other => Ok(AutoSubmitOutcome::Passthrough(other)),
    }
}

/// Request changes to the currently active pending plan proposal. Transitions
/// `AwaitingPlanApproval -> Planning -> AwaitingPlanApproval` with
/// `revision + 1` and marks the superseded plan row.
pub fn revise_plan(
    db: &Connection,
    session_id: &str,
    plan_id: &str,
    feedback: &str,
) -> Result<AutoActionOutcome, BridgeError> {
    revise_plan_with_spec(db, session_id, plan_id, feedback, None)
}

/// Request changes to the currently active pending plan proposal, optionally
/// replacing its structured [`AutoGoalSpec`] with the human's edited copy.
pub fn revise_plan_with_spec(
    db: &Connection,
    session_id: &str,
    plan_id: &str,
    feedback: &str,
    goal_spec: Option<AutoGoalSpec>,
) -> Result<AutoActionOutcome, BridgeError> {
    let trimmed = feedback.trim();
    if trimmed.is_empty() && goal_spec.is_none() {
        return Err(BridgeError::Invalid(
            "Revision feedback cannot be empty".into(),
        ));
    }
    if let Some(spec) = &goal_spec {
        validate_goal_spec(spec)?;
    }
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode {
        return Err(BridgeError::Invalid(
            "Session is not an Auto mode chat".into(),
        ));
    }
    let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
    if current != AutoRunState::AwaitingPlanApproval {
        return Err(BridgeError::Invalid(format!(
            "Cannot revise plan while Auto run is in state {}",
            state_to_storage(current),
        )));
    }
    require_transition(current, AutoRunState::Planning)?;
    let latest = read_latest_proposal_row(db, session_id)?.ok_or_else(|| {
        BridgeError::Invalid("No active Auto plan proposal found for this session".into())
    })?;
    if latest.status != "pending" || latest.proposal.plan_id != plan_id {
        return Err(BridgeError::Invalid(format!(
            "Plan {plan_id} is stale; current active plan is {}",
            latest.proposal.plan_id,
        )));
    }

    let mut history = read_feedback_history(db, session_id)?;
    if !trimmed.is_empty() {
        history.push(trimmed.to_owned());
    }
    let next_revision = latest.proposal.revision.saturating_add(1);
    let execution_mode = execution_mode_from_kind(&meta.kind);
    let mut revised = if trimmed.is_empty() && goal_spec.is_some() {
        AutoPlanProposal {
            plan_id: Uuid::new_v4().to_string(),
            summary: latest.proposal.summary.clone(),
            steps: latest.proposal.steps.clone(),
            goal_spec: latest.proposal.goal_spec.clone(),
            revision: next_revision,
            execution_mode,
        }
    } else {
        build_plan_proposal(&latest.goal, &history, next_revision, execution_mode)
    };
    if let Some(edited) = goal_spec {
        revised.goal_spec = edited;
    }
    let note_for_storage = (!trimmed.is_empty()).then_some(trimmed);
    let now = Utc::now().to_rfc3339();

    let tx = db.unchecked_transaction()?;
    tx.execute(
        "UPDATE auto_plan_proposals SET status='superseded', updated_at=?2 WHERE plan_id=?1",
        params![latest.proposal.plan_id, now],
    )?;
    // Walk explicitly through Planning before re-entering AwaitingPlanApproval.
    set_session_state(&tx, session_id, AutoRunState::Planning, Some(false))?;
    let mut events = Vec::new();
    if let Some(note) = note_for_storage {
        events.push(record_user_message(&tx, session_id, &meta.harness, note)?);
    }
    insert_proposal(
        &tx,
        session_id,
        &latest.goal,
        note_for_storage,
        &revised,
        "pending",
        &now,
    )?;
    require_transition(AutoRunState::Planning, AutoRunState::AwaitingPlanApproval)?;
    set_session_state(
        &tx,
        session_id,
        AutoRunState::AwaitingPlanApproval,
        Some(false),
    )?;
    events.push(record_plan_proposed_event(
        &tx,
        session_id,
        &meta.harness,
        &revised,
        Some(&latest.proposal.plan_id),
        note_for_storage,
    )?);
    let _ = latest.feedback;
    let session = load_session_required(&tx, session_id)?;
    tx.commit()?;
    Ok(AutoActionOutcome {
        session,
        proposal: Some(revised),
        events,
    })
}

/// The session and pending plan an approval of `plan_id` would act on. Fails
/// for a normal chat, any state other than
/// [`AutoRunState::AwaitingPlanApproval`], and a stale `plan_id`.
fn approvable_plan(
    db: &Connection,
    session_id: &str,
    plan_id: &str,
) -> Result<(SessionAutoMeta, StoredProposal), BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode {
        return Err(BridgeError::Invalid(
            "Session is not an Auto mode chat".into(),
        ));
    }
    let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
    if current != AutoRunState::AwaitingPlanApproval {
        return Err(BridgeError::Invalid(format!(
            "Cannot approve plan while Auto run is in state {}",
            state_to_storage(current),
        )));
    }
    require_transition(current, AutoRunState::Running)?;
    let latest = read_latest_proposal_row(db, session_id)?.ok_or_else(|| {
        BridgeError::Invalid("No active Auto plan proposal found for this session".into())
    })?;
    if latest.status != "pending" || latest.proposal.plan_id != plan_id {
        return Err(BridgeError::Invalid(format!(
            "Plan {plan_id} is stale; current active plan is {}",
            latest.proposal.plan_id,
        )));
    }
    Ok((meta, latest))
}

/// The first message of an approved run on the host path: the goal in full
/// (the plan card only carries a shortened one), then the plan and checklist
/// the human approved. Sandbox-specific instructions live exclusively in
/// `crate::auto::runner::build_sandbox_prompt` so host runs are never told they
/// execute inside an isolated sandbox.
pub fn run_prompt(goal: &str, proposal: &AutoPlanProposal) -> String {
    let mut prompt = format!(
        "Carry out this approved plan end to end. I reviewed and approved it, so do not stop to ask me to confirm it.\n\nGoal:\n{}\n\nPlan:\n",
        goal.trim(),
    );
    for (index, step) in proposal.steps.iter().enumerate() {
        prompt.push_str(&format!("{}. {step}\n", index + 1));
    }
    prompt.push_str("\nVerification checklist:\n");
    for req in &proposal.goal_spec.evidence {
        prompt.push_str(&format!("- {}\n", req.criterion));
    }
    prompt.trim_end().to_owned()
}

/// Approve the active pending Auto plan proposal. Rejects any state other than
/// [`AutoRunState::AwaitingPlanApproval`] or any stale `plan_id`. Transitions
/// the run to [`AutoRunState::Running`], sets `auto_non_interactive = true`,
/// and records `auto.plan_approved`.
pub fn approve_plan(
    db: &Connection,
    session_id: &str,
    plan_id: &str,
) -> Result<AutoActionOutcome, BridgeError> {
    let (meta, latest) = approvable_plan(db, session_id, plan_id)?;
    let now = Utc::now().to_rfc3339();
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "UPDATE auto_plan_proposals SET status='approved', updated_at=?2 WHERE plan_id=?1",
        params![latest.proposal.plan_id, now],
    )?;
    set_session_state(&tx, session_id, AutoRunState::Running, Some(true))?;
    let event = store::session_event_in_transaction(
        &tx,
        session_id,
        &NormalizedEvent {
            kind: EVENT_PLAN_APPROVED.into(),
            item_id: Some(format!("auto-plan:{}", latest.proposal.plan_id)),
            role: Some("system".into()),
            status: Some("approved".into()),
            title: Some(format!("Plan v{} approved", latest.proposal.revision)),
            text: Some(
                "Approved by human. Running end-to-end with no further prompts.".into(),
            ),
            data: json!({
                "planId": latest.proposal.plan_id,
                "revision": latest.proposal.revision,
                "executionMode": execution_mode_to_storage(latest.proposal.execution_mode),
                "nonInteractive": true,
                "summary": latest.proposal.summary,
                "steps": latest.proposal.steps,
                "goalSpec": latest.proposal.goal_spec,
            }),
        },
        &json!({ "adapter": meta.harness, "autoMode": true }),
    )?;
    let session = load_session_required(&tx, session_id)?;
    tx.commit()?;
    Ok(AutoActionOutcome {
        session,
        proposal: Some(latest.proposal),
        events: vec![event],
    })
}

/// Cancel an active Auto mode run (`Planning`, `AwaitingPlanApproval`,
/// `Running`, or `Verifying`). Refuses terminal states.
pub fn cancel_run(db: &Connection, session_id: &str) -> Result<AutoActionOutcome, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode {
        return Err(BridgeError::Invalid(
            "Session is not an Auto mode chat".into(),
        ));
    }
    let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
    require_transition(current, AutoRunState::Cancelled)?;
    let latest = read_latest_proposal_row(db, session_id)?;
    let now = Utc::now().to_rfc3339();
    let tx = db.unchecked_transaction()?;
    if let Some(row) = latest
        .as_ref()
        .filter(|row| row.status == "pending" || row.status == "planning")
    {
        tx.execute(
            "UPDATE auto_plan_proposals SET status='cancelled', updated_at=?2 WHERE plan_id=?1",
            params![row.proposal.plan_id, now],
        )?;
    }
    set_session_state(&tx, session_id, AutoRunState::Cancelled, Some(false))?;
    let plan_id = latest.as_ref().map(|row| row.proposal.plan_id.clone());
    let event = store::session_event_in_transaction(
        &tx,
        session_id,
        &NormalizedEvent {
            kind: EVENT_RUN_CANCELLED.into(),
            item_id: plan_id.as_deref().map(|id| format!("auto-plan:{id}")),
            role: Some("system".into()),
            status: Some("cancelled".into()),
            title: Some("Auto run cancelled".into()),
            text: Some("Auto run was cancelled.".into()),
            data: json!({
                "planId": plan_id,
                "previousState": state_to_storage(current),
            }),
        },
        &json!({ "adapter": meta.harness, "autoMode": true }),
    )?;
    let session = load_session_required(&tx, session_id)?;
    tx.commit()?;
    Ok(AutoActionOutcome {
        session,
        proposal: latest.map(|row| row.proposal),
        events: vec![event],
    })
}

/// Checked state transition helper for downstream Auto execution stages
/// (`Running -> Verifying -> Completed | Failed`, `Verifying -> Running`).
pub fn transition_state(
    db: &Connection,
    session_id: &str,
    next: AutoRunState,
) -> Result<AutoRunState, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode {
        return Err(BridgeError::Invalid(
            "Session is not an Auto mode chat".into(),
        ));
    }
    let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
    require_transition(current, next)?;
    let tx = db.unchecked_transaction()?;
    let clear_non_interactive = if is_terminal(next) { Some(false) } else { None };
    set_session_state(&tx, session_id, next, clear_non_interactive)?;
    tx.commit()?;
    Ok(next)
}

pub(crate) fn publish_events(core: &Arc<BridgeCore>, events: Vec<AgentEvent>) {
    for event in events {
        core.events.publish(CoreEvent::Agent(event));
    }
    core.events.publish(CoreEvent::StateChanged);
}

/// Stable prompt section id injected into every Auto mode session.
pub const AUTO_MODE_SECTION_ID: &str = "auto_mode";

/// True for repository default branches that unattended runs must never push to directly.
pub fn is_protected_branch(branch: &str) -> bool {
    matches!(branch.trim(), "main" | "master")
}

/// Conservative check for shell commands that invoke `git push` targeting
/// `main` or `master` (including refspecs like `HEAD:main` or `refs/heads/main`).
pub fn is_protected_branch_push_command(command: &str) -> bool {
    let segments = command.split([';', '&', '|', '\n']);
    for segment in segments {
        let tokens: Vec<&str> = segment.split_whitespace().collect();
        let mut cmd_idx = 0;
        while let Some(tok) = tokens.get(cmd_idx) {
            if tok.contains('=') && !tok.starts_with('-') {
                cmd_idx += 1;
                continue;
            }
            if matches!(*tok, "env" | "command" | "time" | "sudo" | "nice" | "nohup") {
                cmd_idx += 1;
                while tokens
                    .get(cmd_idx)
                    .is_some_and(|flag| flag.starts_with('-'))
                {
                    cmd_idx += 1;
                }
                continue;
            }
            break;
        }
        let Some(cmd) = tokens.get(cmd_idx) else {
            continue;
        };
        if *cmd != "git" && !cmd.ends_with("/git") {
            continue;
        }
        let rest = &tokens[cmd_idx + 1..];
        let Some(push_idx) = rest.iter().position(|t| *t == "push") else {
            continue;
        };
        let args = &rest[push_idx + 1..];
        let mut positional = Vec::new();
        let mut skip_next = false;
        for arg in args {
            if skip_next {
                skip_next = false;
                continue;
            }
            if matches!(*arg, "-o" | "--push-option" | "--receive-pack" | "--exec" | "--repo") {
                skip_next = true;
                continue;
            }
            if arg.starts_with('-') {
                continue;
            }
            positional.push(*arg);
        }
        for spec in positional.iter().skip(1) {
            let trimmed = spec.trim_start_matches('+');
            let target = trimmed.rsplit(':').next().unwrap_or(trimmed);
            let branch = target.strip_prefix("refs/heads/").unwrap_or(target);
            if is_protected_branch(branch) {
                return true;
            }
        }
    }
    false
}

/// System instructions injected into the stable prompt for Auto mode sessions
/// so the user's message bubble stays verbatim while the agent works end-to-end
/// without stopping for confirmations.
pub fn auto_mode_instructions(
    execution_mode: WorkspaceSessionKind,
    branch: Option<&str>,
) -> String {
    let delegation_line = match execution_mode {
        WorkspaceSessionKind::Orchestrator => {
            "Decompose substantial work into focused subtasks and delegate to available Bridge subagents (in parallel when independent)."
        }
        WorkspaceSessionKind::Direct => {
            "Work directly end-to-end (use built-in subagents when helpful for large tasks)."
        }
    };
    let branch_line = match branch.map(str::trim).filter(|b| !b.is_empty()) {
        Some(name) => format!(
            "You are working on isolated branch `{name}`. Commit only to this branch; never commit directly to or push `main` or `master`, and never force-push shared branches."
        ),
        None => "Work on a dedicated feature branch when editing a Git repository. Never commit directly to or push `main` or `master`, and never force-push shared branches.".to_owned(),
    };
    format!(
        "This is an unattended Auto run. Execute the user's request end-to-end right away without stopping to ask for confirmation, plan approval, or clarifying questions. Make pragmatic engineering decisions and note any assumptions in your final report. {delegation_line} {branch_line} Verify changes with real build, lint, and test commands relevant to what changed; for UI changes, capture real screenshots or recordings when browser automation is available. Never claim a check passed without running it and confirming exit code 0. When you made repository commits and a Git remote + `gh` CLI are available, commit cleanly, push your branch, and open a ready-made draft pull request (`gh pr create --draft`) whose description includes a concise summary of changes and real verification proof (commands run, results, and any captured artifacts). If a PR is already open for this branch, push new commits and update it. Never include AI attribution trailers. End with a concise report of what changed, the exact verification commands and outcomes, any proof artifacts, and the PR URL (or why no PR was opened)."
    )
}

/// System instructions injected during the read-only Auto planning phase.
pub fn auto_planning_instructions(execution_mode: WorkspaceSessionKind) -> String {
    let mode_hint = match execution_mode {
        WorkspaceSessionKind::Orchestrator => {
            "Execution after approval will use Orchestrator mode (delegating independent subtasks to Bridge subagents)."
        }
        WorkspaceSessionKind::Direct => {
            "Execution after approval will run in Direct mode on this harness."
        }
    };
    format!(
        "You are in the read-only planning phase of an Auto mode run. Do NOT create, edit, rename, or delete any files, do NOT run mutating shell commands, and do NOT commit, push, or open pull requests. Inspect the repository first using read-only tools so your plan names the real files, modules, and existing patterns involved. {mode_hint} Keep any narrative brief, then end your reply with exactly one fenced ```auto-plan JSON block with this shape: {{\"summary\":\"1-2 sentence goal-specific summary\",\"steps\":[\"Concrete step naming real files or areas\"],\"verificationChecklist\":[\"Concrete build, test, or UI check\"],\"goalKind\":\"code_change\"}}. Valid goalKind values: code_change, new_project, ml_model, research_document, data_analysis, other. When revising an earlier plan, rewrite the full updated plan rather than merely appending the requested change."
    )
}

/// True while an Auto chat is drafting or waiting to approve a plan (`planning`
/// or `awaiting_plan_approval`), when writes and auto-approvals are forbidden.
pub fn is_planning_phase(db: &Connection, session_id: &str) -> bool {
    read_session_meta(db, session_id).is_ok_and(|meta| {
        meta.auto_mode
            && matches!(
                meta.auto_run_state,
                None | Some(AutoRunState::Planning | AutoRunState::AwaitingPlanApproval)
            )
    })
}

/// Resolve the Auto mode stable prompt section for `session_id`, or `None` for normal chats.
pub fn session_prompt_section(db: &Connection, session_id: &str) -> Option<String> {
    let meta = read_session_meta(db, session_id).ok()?;
    if !meta.auto_mode {
        return None;
    }
    let mode = execution_mode_from_kind(&meta.kind);
    if matches!(
        meta.auto_run_state,
        None | Some(AutoRunState::Planning | AutoRunState::AwaitingPlanApproval)
    ) {
        return Some(auto_planning_instructions(mode));
    }
    let branch = crate::worktree_registry::owned_by_session(db, session_id)
        .ok()
        .flatten()
        .and_then(|record| record.branch);
    Some(auto_mode_instructions(mode, branch.as_deref()))
}

/// Wrap the user's message with a concise read-only plan-format contract for
/// provider delivery while leaving the stored `user.message` bubble verbatim.
pub fn planning_turn_provider_text(
    db: &Connection,
    session_id: &str,
    user_text: &str,
) -> Option<String> {
    let meta = read_session_meta(db, session_id).ok()?;
    if !meta.auto_mode || meta.auto_run_state != Some(AutoRunState::Planning) {
        return None;
    }
    let latest = read_latest_proposal_row(db, session_id).ok().flatten();
    let prior = read_latest_prior_plan_row(db, session_id).ok().flatten();
    if let (Some(current), Some(previous)) = (
        latest.as_ref().filter(|row| row.status == "planning" && row.feedback.is_some()),
        prior.as_ref(),
    ) {
        let mut out = format!(
            "Revise the Auto plan below (read-only; do NOT modify files). Rewrite the entire updated plan to address the requested changes — do not just append a line.\n\nOriginal goal:\n{}\n\nPrevious plan (v{}):\nSummary: {}\nSteps:\n",
            current.goal.trim(),
            previous.proposal.revision,
            previous.proposal.summary.trim(),
        );
        for (index, step) in previous.proposal.steps.iter().enumerate() {
            out.push_str(&format!("{}. {step}\n", index + 1));
        }
        out.push_str("\nPrevious verification checklist:\n");
        for req in &previous.proposal.goal_spec.evidence {
            out.push_str(&format!("- {}\n", req.criterion));
        }
        out.push_str(&format!(
            "\nRequested changes:\n{}\n\nInspect any additional files read-only as needed, then reply with a single updated ```auto-plan JSON block containing \"summary\", \"steps\", \"verificationChecklist\", and optional \"goalKind\".",
            user_text.trim(),
        ));
        return Some(out);
    }
    Some(format!(
        "{}\n\n[Bridge read-only planning turn: inspect the repository without editing any files, then end with one fenced ```auto-plan JSON block containing \"summary\", \"steps\" (naming real files/areas), \"verificationChecklist\", and optional \"goalKind\".]",
        user_text.trim(),
    ))
}

fn read_latest_prior_plan_row(
    db: &Connection,
    session_id: &str,
) -> Result<Option<StoredProposal>, BridgeError> {
    let row: Option<(
        String,
        i64,
        String,
        Option<String>,
        String,
        String,
        String,
        Option<String>,
        String,
        String,
    )> = db
        .query_row(
            "SELECT plan_id, revision, goal, feedback, summary, steps_json, verification_checklist_json, goal_spec_json, execution_mode, status
             FROM auto_plan_proposals
             WHERE session_id=?1 AND status IN ('pending','superseded','approved')
             ORDER BY revision DESC, rowid DESC
             LIMIT 1",
            params![session_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                ))
            },
        )
        .optional()?;
    let Some((
        plan_id,
        revision,
        goal,
        feedback,
        summary,
        steps_json,
        checklist_json,
        goal_spec_json,
        execution_mode,
        status,
    )) = row
    else {
        return Ok(None);
    };
    let steps: Vec<String> = serde_json::from_str(&steps_json).unwrap_or_default();
    let goal_spec: AutoGoalSpec = goal_spec_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<AutoGoalSpec>(raw).ok())
        .unwrap_or_else(|| {
            let legacy: Vec<String> = serde_json::from_str(&checklist_json).unwrap_or_default();
            spec_from_legacy_checklist(legacy)
        });
    Ok(Some(StoredProposal {
        proposal: AutoPlanProposal {
            plan_id,
            summary,
            steps,
            goal_spec,
            revision: u32::try_from(revision.max(1)).unwrap_or(1),
            execution_mode: execution_mode_from_kind(&execution_mode),
        },
        goal,
        feedback,
        status,
    }))
}

/// True when `session_id` or any ancestor session is currently executing an
/// active non-interactive Auto run (`running` or `verifying`). Clears
/// automatically once the run settles or is cancelled.
pub fn is_non_interactive_in_ancestry(
    db: &Connection,
    session_id: &str,
) -> Result<bool, BridgeError> {
    let mut current = Some(session_id.to_owned());
    let mut seen = std::collections::HashSet::new();
    while let Some(id) = current {
        if !seen.insert(id.clone()) || seen.len() > 64 {
            return Ok(false);
        }
        let row: Option<(Option<String>, i64, i64, Option<String>)> = db
            .query_row(
                "SELECT parent_session_id, auto_mode, auto_non_interactive, auto_run_state FROM sessions WHERE id=?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((parent, auto_mode, non_interactive, raw_state)) = row else {
            return Ok(false);
        };
        let active_state = matches!(
            raw_state.as_deref().and_then(state_from_storage),
            Some(AutoRunState::Running | AutoRunState::Verifying)
        );
        if auto_mode != 0 && non_interactive != 0 && active_state {
            return Ok(true);
        }
        current = parent;
    }
    Ok(false)
}

/// True when `session_id` should launch its provider adapter with `WriteMode::Full`
/// for approved unattended Auto execution (never during `planning` or
/// `awaiting_plan_approval`).
pub fn launch_with_full_access(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    let row: Option<(i64, Option<String>)> = db
        .query_row(
            "SELECT auto_mode, auto_run_state FROM sessions WHERE id=?1",
            params![session_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((auto_mode, raw_state)) = row else {
        return Ok(false);
    };
    if auto_mode == 0 || works_in_sandbox(db, session_id) {
        return Ok(false);
    }
    let state = raw_state.as_deref().and_then(state_from_storage);
    Ok(matches!(
        state,
        Some(
            AutoRunState::Running
                | AutoRunState::Verifying
                | AutoRunState::Completed
                | AutoRunState::Failed
                | AutoRunState::Cancelled
        )
    ))
}

/// Start tracking an in-flight read-only planning turn right before the message
/// reaches the provider. Idempotent if a `status='planning'` row was already
/// opened (e.g. by [`revise_with_events_and_spec`]).
pub fn begin_planning_turn(
    core: &Arc<BridgeCore>,
    session_id: &str,
    user_text: &str,
) -> Result<bool, BridgeError> {
    let trimmed = user_text.trim();
    let event = {
        let db = core.try_db()?;
        let meta = read_session_meta(&db, session_id)?;
        if !meta.auto_mode {
            return Ok(false);
        }
        let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
        if current != AutoRunState::Planning {
            return Ok(false);
        }
        if trimmed.is_empty() {
            return Err(BridgeError::Invalid(
                "Auto mode needs a text goal or revision note before approval".into(),
            ));
        }
        let latest = read_latest_proposal_row(&db, session_id)?;
        if latest.as_ref().is_some_and(|row| row.status == "planning") {
            return Ok(true);
        }
        let prior = read_latest_prior_plan_row(&db, session_id)?;
        let (goal, feedback, revision, previous_plan_id, goal_spec) = match prior {
            Some(prev) if prev.status == "superseded" => (
                prev.goal,
                Some(trimmed.to_owned()),
                prev.proposal.revision.saturating_add(1),
                Some(prev.proposal.plan_id),
                prev.proposal.goal_spec,
            ),
            _ => {
                let kind = infer_goal_kind(trimmed);
                (
                    trimmed.to_owned(),
                    None,
                    1,
                    None,
                    default_goal_spec(trimmed, kind, &[]),
                )
            }
        };
        let execution_mode = execution_mode_from_kind(&meta.kind);
        let plan_id = Uuid::new_v4().to_string();
        let placeholder = AutoPlanProposal {
            plan_id: plan_id.clone(),
            summary: String::new(),
            steps: Vec::new(),
            goal_spec,
            revision,
            execution_mode,
        };
        let now = Utc::now().to_rfc3339();
        let tx = db.unchecked_transaction()?;
        set_session_state(&tx, session_id, AutoRunState::Planning, Some(false))?;
        insert_proposal(
            &tx,
            session_id,
            &goal,
            feedback.as_deref(),
            &placeholder,
            "planning",
            &now,
        )?;
        let event = record_plan_planning_event(
            &tx,
            session_id,
            &meta.harness,
            &plan_id,
            revision,
            execution_mode,
            &goal,
            previous_plan_id.as_deref(),
            feedback.as_deref(),
        )?;
        tx.commit()?;
        event
    };
    publish_events(core, vec![event]);
    Ok(true)
}

/// Core-level `submit_input` hook: refuses image attachments while an Auto chat
/// is still planning or awaiting approval, and routes messages typed while
/// `AwaitingPlanApproval` into a fresh read-only model revision turn.
pub fn handle_submit_input(
    core: &Arc<BridgeCore>,
    session_id: &str,
    text: &str,
    has_attachments: bool,
) -> Result<bool, BridgeError> {
    if crate::auto::sandbox_run::take_message(core, session_id, text, has_attachments)? {
        return Ok(true);
    }
    let pending_plan_id = {
        let db = core.try_db()?;
        let meta = read_session_meta(&db, session_id)?;
        if !meta.auto_mode {
            return Ok(false);
        }
        let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
        if matches!(
            current,
            AutoRunState::Planning | AutoRunState::AwaitingPlanApproval
        ) && has_attachments
        {
            return Err(BridgeError::Invalid(
                "An Auto plan is written from text. Remove the attachments, or attach them after the plan is approved.".into(),
            ));
        }
        if current != AutoRunState::AwaitingPlanApproval {
            return Ok(false);
        }
        let latest = read_latest_proposal_row(&db, session_id)?.ok_or_else(|| {
            BridgeError::Invalid("No active Auto plan proposal found to revise".into())
        })?;
        if latest.status != "pending" {
            return Err(BridgeError::Invalid(
                "No pending Auto plan proposal found to revise".into(),
            ));
        }
        latest.proposal.plan_id
    };
    begin_revision_planning_turn(core, session_id, &pending_plan_id, text, None)?;
    Ok(true)
}

/// What approving a plan with a sandbox adds to approving it.
struct SandboxApproval<'a> {
    chat: &'a SandboxChat,
    left_out: usize,
    remember: &'a RepoSetup,
}

/// What the next proposal for a repository starts from.
pub(crate) struct RepoSetup {
    /// The same for every worktree of a repository.
    pub repo: String,
    /// The person approved something else than Bridge proposed.
    pub changed: bool,
}

fn finalize_approved_plan(
    db: &Connection,
    session_id: &str,
    plan_id: &str,
    sandbox: Option<&SandboxApproval<'_>>,
) -> Result<AutoActionOutcome, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    let latest = read_latest_proposal_row(db, session_id)?.ok_or_else(|| {
        BridgeError::Invalid("No active Auto plan proposal found for this session".into())
    })?;
    if latest.status != "pending" || latest.proposal.plan_id != plan_id {
        return Err(BridgeError::Invalid(format!(
            "Plan {plan_id} is stale; current active plan is {}",
            latest.proposal.plan_id,
        )));
    }
    let now = Utc::now().to_rfc3339();
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "UPDATE auto_plan_proposals SET status='approved', updated_at=?2 WHERE plan_id=?1",
        params![latest.proposal.plan_id, now],
    )?;
    // The flag gives agents on the host full access. A sandbox needs none.
    set_session_state(&tx, session_id, AutoRunState::Running, Some(sandbox.is_none()))?;
    if let Some(approval) = sandbox {
        tx.execute(
            "INSERT INTO auto_sandbox_chats(session_id, chat_json) VALUES(?1, ?2)
             ON CONFLICT(session_id) DO UPDATE SET chat_json=excluded.chat_json",
            params![session_id, json!(approval.chat).to_string()],
        )?;
        remember_repo_setup(&tx, approval.remember, &approval.chat.setup)?;
    }
    let event = store::session_event_in_transaction(
        &tx,
        session_id,
        &NormalizedEvent {
            kind: EVENT_PLAN_APPROVED.into(),
            item_id: Some(format!("auto-plan:{}", latest.proposal.plan_id)),
            role: Some("system".into()),
            status: Some("approved".into()),
            title: Some(format!("Plan v{} approved", latest.proposal.revision)),
            text: Some(
                "Approved by human. Running end-to-end with no further prompts.".into(),
            ),
            data: json!({
                "planId": latest.proposal.plan_id,
                "revision": latest.proposal.revision,
                "executionMode": execution_mode_to_storage(latest.proposal.execution_mode),
                "nonInteractive": true,
                "summary": latest.proposal.summary,
                "steps": latest.proposal.steps,
                "goalSpec": latest.proposal.goal_spec,
                "runsIn": if sandbox.is_some() { "closedSandbox" } else { "host" },
                "sandbox": sandbox.map(|approval| json!({
                    "sites": approval.chat.setup.sites,
                    "install": approval.chat.setup.install,
                    "uncommittedFiles": approval.left_out,
                })),
            }),
        },
        &json!({ "adapter": meta.harness, "autoMode": true }),
    )?;
    let session = load_session_required(&tx, session_id)?;
    tx.commit()?;
    Ok(AutoActionOutcome {
        session,
        proposal: Some(latest.proposal),
        events: vec![event],
    })
}

/// Approve a pending plan, relaunch the provider with full unattended access,
/// and start the run it describes.
///
/// The session provisionally switches to `Running` before `start_chat_session`
/// so any warm read-only planning adapter is replaced by a `WriteMode::Full`
/// execution runtime with the execution system prompt. If starting the harness
/// fails, the session rolls back to `AwaitingPlanApproval` and the plan remains
/// pending with no `auto.plan_approved` event written.
pub fn approve_with_events(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
) -> Result<(Session, Option<AutoPlanProposal>), BridgeError> {
    let goal = {
        let db = core.try_db()?;
        let (_, stored) = approvable_plan(&db, session_id, plan_id)?;
        let tx = db.unchecked_transaction()?;
        set_session_state(&tx, session_id, AutoRunState::Running, Some(true))?;
        tx.commit()?;
        stored.goal
    };
    if let Err(error) = crate::live_turn::start_chat_session(core, session_id.to_owned()) {
        if let Ok(db) = core.try_db() {
            if let Ok(tx) = db.unchecked_transaction() {
                set_session_state(&tx, session_id, AutoRunState::AwaitingPlanApproval, Some(false))
                    .ok();
                tx.commit().ok();
            }
        }
        return Err(error);
    }
    let outcome = {
        let db = core.try_db()?;
        finalize_approved_plan(&db, session_id, plan_id, None)?
    };
    core.sleep_guard.acquire(session_id);
    publish_events(core, outcome.events);
    let Some(proposal) = outcome.proposal else {
        return Ok((outcome.session, None));
    };
    let prompt = run_prompt(&goal, &proposal);
    if let Err(error) = crate::live_turn::submit_input(core, session_id.to_owned(), prompt) {
        core.sleep_guard.release(session_id);
        let db = core.try_db()?;
        transition_state(&db, session_id, AutoRunState::Failed)?;
        drop(db);
        core.events.publish(CoreEvent::StateChanged);
        return Err(error);
    }
    let db = core.try_db()?;
    let session = load_session_required(&db, session_id)?;
    Ok((session, Some(proposal)))
}

fn begin_revision_planning_turn(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
    feedback: &str,
    goal_spec: Option<AutoGoalSpec>,
) -> Result<(Session, Option<AutoPlanProposal>), BridgeError> {
    let trimmed = feedback.trim();
    if trimmed.is_empty() {
        return Err(BridgeError::Invalid(
            "Revision feedback cannot be empty".into(),
        ));
    }
    if let Some(spec) = &goal_spec {
        validate_goal_spec(spec)?;
    }
    // Validate state & stale planId before starting the adapter.
    {
        let db = core.try_db()?;
        let (meta, latest) = approvable_plan(&db, session_id, plan_id)?;
        let _ = (meta, latest);
    }
    // Start (or reuse the warm) read-only planning adapter while still pending
    // so a launch failure leaves the previous plan intact for retry.
    crate::live_turn::start_chat_session(core, session_id.to_owned())?;
    let event = {
        let db = core.try_db()?;
        let (meta, latest) = approvable_plan(&db, session_id, plan_id)?;
        let next_revision = latest.proposal.revision.saturating_add(1);
        let execution_mode = execution_mode_from_kind(&meta.kind);
        let new_plan_id = Uuid::new_v4().to_string();
        let placeholder = AutoPlanProposal {
            plan_id: new_plan_id.clone(),
            summary: String::new(),
            steps: Vec::new(),
            goal_spec: goal_spec.unwrap_or(latest.proposal.goal_spec),
            revision: next_revision,
            execution_mode,
        };
        let now = Utc::now().to_rfc3339();
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "UPDATE auto_plan_proposals SET status='superseded', updated_at=?2 WHERE plan_id=?1",
            params![latest.proposal.plan_id, now],
        )?;
        set_session_state(&tx, session_id, AutoRunState::Planning, Some(false))?;
        insert_proposal(
            &tx,
            session_id,
            &latest.goal,
            Some(trimmed),
            &placeholder,
            "planning",
            &now,
        )?;
        let event = record_plan_planning_event(
            &tx,
            session_id,
            &meta.harness,
            &new_plan_id,
            next_revision,
            execution_mode,
            &latest.goal,
            Some(&latest.proposal.plan_id),
            Some(trimmed),
        )?;
        tx.commit()?;
        event
    };
    publish_events(core, vec![event]);
    if let Err(error) =
        crate::live_turn::submit_input(core, session_id.to_owned(), trimmed.to_owned())
    {
        fail_undelivered_planning(core, session_id, &error.to_string());
        return Err(error);
    }
    let db = core.try_db()?;
    let session = load_session_required(&db, session_id)?;
    Ok((session, None))
}

pub fn revise_with_events(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
    feedback: &str,
) -> Result<(Session, Option<AutoPlanProposal>), BridgeError> {
    revise_with_events_and_spec(core, session_id, plan_id, feedback, None)
}

pub fn revise_with_events_and_spec(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
    feedback: &str,
    goal_spec: Option<AutoGoalSpec>,
) -> Result<(Session, Option<AutoPlanProposal>), BridgeError> {
    // Pure structured spec edits (no text feedback) save synchronously without
    // spending a model turn; text feedback launches a real read-only revision turn.
    if feedback.trim().is_empty() && goal_spec.is_some() {
        let outcome = {
            let db = core.try_db()?;
            revise_plan_with_spec(&db, session_id, plan_id, feedback, goal_spec)?
        };
        publish_events(core, outcome.events);
        return Ok((outcome.session, outcome.proposal));
    }
    begin_revision_planning_turn(core, session_id, plan_id, feedback, goal_spec)
}

/// Whether this chat's runs work in a closed sandbox. Its agents never write
/// on this computer again: every launch and every message asks here. Fails
/// towards the sandbox.
pub fn works_in_sandbox(db: &Connection, session_id: &str) -> bool {
    db.query_row("SELECT EXISTS(SELECT 1 FROM auto_sandbox_chats WHERE session_id=?1)", params![session_id], |row| row.get(0))
        .unwrap_or(true)
}

pub(crate) fn sandbox_chat(db: &Connection, session_id: &str) -> Result<Option<SandboxChat>, BridgeError> {
    let stored: Option<String> = db
        .query_row("SELECT chat_json FROM auto_sandbox_chats WHERE session_id=?1", params![session_id], |row| row.get(0))
        .optional()?;
    stored.as_deref().map(parse_chat).transpose()
}

pub(crate) struct SandboxFacts {
    pub harness: String,
    pub account: Option<String>,
    pub model: Option<String>,
    pub workspace_id: Option<String>,
}

pub(crate) fn sandbox_facts(db: &Connection, session_id: &str) -> Result<SandboxFacts, BridgeError> {
    Ok(db.query_row("SELECT harness, account, model, workspace_id FROM sessions WHERE id=?1", params![session_id], |row| {
        Ok(SandboxFacts { harness: row.get(0)?, account: row.get(1)?, model: row.get(2)?, workspace_id: row.get(3)? })
    })?)
}

pub(crate) fn run_state(db: &Connection, session_id: &str) -> Result<AutoRunState, BridgeError> {
    Ok(read_session_meta(db, session_id)?.auto_run_state.unwrap_or(AutoRunState::Planning))
}

/// The goal and plan waiting for approval.
pub(crate) fn plan_to_approve(db: &Connection, session_id: &str, plan_id: &str) -> Result<(String, AutoPlanProposal), BridgeError> {
    let (_, stored) = approvable_plan(db, session_id, plan_id)?;
    Ok((stored.goal, stored.proposal))
}

pub(crate) fn approved_plan(db: &Connection, session_id: &str) -> Result<Option<(String, AutoPlanProposal)>, BridgeError> {
    let latest = read_latest_proposal_row(db, session_id)?.filter(|stored| stored.status == "approved");
    Ok(latest.map(|stored| (stored.goal, stored.proposal)))
}

/// Approves the plan and hands the chat to its sandbox, in one transaction.
pub(crate) fn approve_for_sandbox(
    db: &Connection,
    session_id: &str,
    plan_id: &str,
    chat: &SandboxChat,
    left_out: usize,
    remember: &RepoSetup,
) -> Result<AutoActionOutcome, BridgeError> {
    approvable_plan(db, session_id, plan_id)?;
    finalize_approved_plan(db, session_id, plan_id, Some(&SandboxApproval { chat, left_out, remember }))
}

/// An unchanged proposal is forgotten, so that it follows the lockfiles.
fn remember_repo_setup(db: &Connection, of: &RepoSetup, setup: &AutoSandboxSetup) -> Result<(), BridgeError> {
    if of.changed {
        db.execute(
            "INSERT INTO auto_repo_setups(repo, setup_json) VALUES(?1, ?2) ON CONFLICT(repo) DO UPDATE SET setup_json=excluded.setup_json",
            params![of.repo, json!(setup).to_string()],
        )?;
    } else {
        db.execute("DELETE FROM auto_repo_setups WHERE repo=?1", params![of.repo])?;
    }
    Ok(())
}

/// What the person changed the proposal for `repo` to.
pub(crate) fn remembered_repo_setup(db: &Connection, repo: &str) -> Result<Option<AutoSandboxSetup>, BridgeError> {
    let stored: Option<String> =
        db.query_row("SELECT setup_json FROM auto_repo_setups WHERE repo=?1", params![repo], |row| row.get(0)).optional()?;
    Ok(stored.and_then(|stored| serde_json::from_str(&stored).ok()))
}

/// Records a reply and sets the ended run going again.
pub(crate) fn continue_in_sandbox(db: &Connection, session_id: &str, text: &str) -> Result<AgentEvent, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    let tx = db.unchecked_transaction()?;
    set_session_state(&tx, session_id, AutoRunState::Running, Some(false))?;
    let event = record_user_message(&tx, session_id, &meta.harness, text)?;
    tx.commit()?;
    Ok(event)
}

pub(crate) fn record_run_stage(
    db: &Connection,
    session_id: &str,
    run_id: &str,
    plan_id: &str,
    stage: RunStage,
) -> Result<AgentEvent, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    let tx = db.unchecked_transaction()?;
    let event = store::session_event_in_transaction(
        &tx,
        session_id,
        &NormalizedEvent {
            kind: EVENT_RUN_STAGE.into(),
            item_id: Some(format!("auto-run:{run_id}")),
            role: Some("system".into()),
            status: Some("running".into()),
            title: None,
            text: None,
            data: json!({ "runId": run_id, "planId": plan_id, "stage": stage }),
        },
        &json!({ "adapter": meta.harness, "autoMode": true }),
    )?;
    tx.commit()?;
    Ok(event)
}

/// How a sandbox run ended.
pub(crate) struct SandboxRunEnd {
    pub outcome: TurnOutcome,
    /// The run's own word for it, such as `timed_out`.
    pub status: &'static str,
    pub data: serde_json::Value,
    pub error: Option<String>,
    /// The agent's last message.
    pub message: Option<String>,
}

/// Ends a sandbox run. A chat that is no longer running, because the person
/// cancelled, stays as it is.
pub(crate) fn settle_sandbox_run(db: &Connection, session_id: &str, end: &SandboxRunEnd) -> Result<Vec<AgentEvent>, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    let Some(current) = meta.auto_run_state.filter(|state| matches!(state, AutoRunState::Running | AutoRunState::Verifying)) else {
        return Ok(Vec::new());
    };
    let next = end.outcome.state();
    require_transition(current, next)?;
    let mut data = end.data.clone();
    data["status"] = json!(end.status);
    data["planId"] = json!(approved_plan_id(db, session_id)?);
    data["previousState"] = json!(state_to_storage(current));
    data["error"] = json!(end.error);
    let run_id = data["runId"].as_str().unwrap_or_default().to_owned();
    let raw = json!({ "adapter": meta.harness, "autoMode": true });
    let tx = db.unchecked_transaction()?;
    set_session_state(&tx, session_id, next, Some(false))?;
    let mut events = Vec::new();
    if let Some(message) = &end.message {
        events.push(store::session_event_in_transaction(
            &tx,
            session_id,
            &NormalizedEvent {
                kind: "message.completed".into(),
                item_id: Some(format!("auto-run-message:{run_id}")),
                role: Some("assistant".into()),
                status: Some("completed".into()),
                title: None,
                text: Some(message.clone()),
                data: json!({}),
            },
            &raw,
        )?);
    }
    let completed = end.outcome == TurnOutcome::Completed;
    events.push(store::session_event_in_transaction(
        &tx,
        session_id,
        &NormalizedEvent {
            kind: EVENT_RUN_COMPLETED.into(),
            item_id: Some(format!("auto-run:{run_id}")),
            role: Some("system".into()),
            status: Some(end.status.into()),
            title: Some(if completed { "Auto run completed" } else { "Auto run failed" }.into()),
            text: Some(end.error.clone().unwrap_or_else(|| "The run finished.".into())),
            data,
        },
        &raw,
    )?);
    tx.commit()?;
    Ok(events)
}

/// Re-enter `Running` from `Completed` when a follow-up reply in the same chat
/// resumes the run on the existing task branch.
pub fn resume_completed_run(db: &Connection, session_id: &str) -> Result<AutoRunState, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode {
        return Err(BridgeError::Invalid(
            "Session is not an Auto mode chat".into(),
        ));
    }
    let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
    if current != AutoRunState::Completed {
        return Err(BridgeError::Invalid(format!(
            "Can only resume a completed Auto run, found {}",
            state_to_storage(current),
        )));
    }
    let tx = db.unchecked_transaction()?;
    set_session_state(&tx, session_id, AutoRunState::Running, Some(true))?;
    tx.commit()?;
    Ok(AutoRunState::Running)
}

/// Resume a terminal (`Completed`, `Failed`, `Cancelled`) Auto chat into
/// `Running` with `auto_non_interactive = true` on a follow-up message.
/// Fresh `Planning` chats stay in `Planning` until a plan is approved.
pub fn enter_running_state(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode {
        return Ok(false);
    }
    let current = meta.auto_run_state.unwrap_or(AutoRunState::Planning);
    if !matches!(
        current,
        AutoRunState::Completed | AutoRunState::Failed | AutoRunState::Cancelled
    ) {
        return Ok(false);
    }
    let tx = db.unchecked_transaction()?;
    set_session_state(&tx, session_id, AutoRunState::Running, Some(true))?;
    tx.commit()?;
    Ok(true)
}

pub fn cancel_with_events(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<(Session, Option<AutoPlanProposal>), BridgeError> {
    // First the chat, then its sandbox: a run that notices the cancel must
    // find it recorded, or it would end as failed.
    let cancelled = core.try_db().and_then(|db| cancel_run(&db, session_id));
    core.auto_runs.cancel(session_id);
    core.sleep_guard.release(session_id);
    let outcome = cancelled?;
    publish_events(core, outcome.events);
    Ok((outcome.session, outcome.proposal))
}

/// Host-observed facts collected from SQLite when an Auto run settles.
/// Never fabricated from agent prose and never emitted as a `Verified` gate.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HostProofSummary {
    pub branch: Option<String>,
    pub pr_number: Option<u64>,
    pub pr_url: Option<String>,
    pub commands_passed: u64,
    pub commands_failed: u64,
}

/// Read branch, linked PR, and real `command.completed` exit-code counts for
/// `session_id` since the prior Auto run boundary.
pub fn collect_host_proof(db: &Connection, session_id: &str) -> HostProofSummary {
    let worktree_branch = crate::worktree_registry::owned_by_session(db, session_id)
        .ok()
        .flatten()
        .and_then(|record| record.branch)
        .filter(|branch| !branch.trim().is_empty());
    let latest_pr = crate::session_prs::list(db, session_id)
        .ok()
        .and_then(|rows| rows.into_iter().last());
    let branch = worktree_branch.or_else(|| {
        latest_pr
            .as_ref()
            .map(|row| row.head_branch.clone())
            .filter(|branch| !branch.trim().is_empty())
    });
    let (pr_number, pr_url) = match latest_pr {
        Some(row) => (Some(row.number), Some(row.url)),
        None => (None, None),
    };
    let since_seq: i64 = db
        .query_row(
            "SELECT COALESCE(MAX(sequence), 0) FROM session_entries
             WHERE session_id=?1 AND kind IN ('auto.run_completed','auto.plan_approved','auto.run_cancelled')",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    let (commands_passed, commands_failed) = count_command_outcomes(db, session_id, since_seq);
    HostProofSummary {
        branch,
        pr_number,
        pr_url,
        commands_passed,
        commands_failed,
    }
}

fn count_command_outcomes(db: &Connection, session_id: &str, since_seq: i64) -> (u64, u64) {
    let Ok(mut stmt) = db.prepare(
        "SELECT
            json_extract(payload, '$.data.exitCode'),
            json_extract(payload, '$.status')
         FROM session_entries
         WHERE session_id=?1 AND kind='command.completed' AND sequence>?2",
    ) else {
        return (0, 0);
    };
    let Ok(rows) = stmt.query_map(params![session_id, since_seq], |row| {
        Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, Option<String>>(1)?))
    }) else {
        return (0, 0);
    };
    let mut passed = 0u64;
    let mut failed = 0u64;
    for row in rows.flatten() {
        match row {
            (Some(0), _) => passed += 1,
            (Some(_), _) => failed += 1,
            (None, Some(status)) if matches!(status.as_str(), "failed" | "error") => failed += 1,
            (None, Some(status)) if status == "completed" => passed += 1,
            _ => {}
        }
    }
    (passed, failed)
}

/// How the end of a host turn leaves a running Auto chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnOutcome {
    Completed,
    Failed,
}

impl TurnOutcome {
    pub fn state(self) -> AutoRunState {
        match self {
            TurnOutcome::Completed => AutoRunState::Completed,
            TurnOutcome::Failed => AutoRunState::Failed,
        }
    }
}

/// What the live turn handler knows about a frame batch, as plain flags.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TurnEnd {
    /// Session depth; workers sit below zero-depth chats.
    pub depth: i64,
    /// The batch ended the turn (a `turn.completed` or a failed `error`).
    pub turn_completed: bool,
    /// The turn ended in failure.
    pub turn_failed: bool,
    /// The turn ended because a steer interrupted it; the steer runs next.
    pub redirected: bool,
    /// The person pressed Stop; its fallout is not a failure.
    pub stop_requested: bool,
    /// A compaction or checkpoint turn, not the run's own work.
    pub checkpoint_turn: bool,
    /// A prompt-control turn waiting on a mutation decision.
    pub prompt_control_turn: bool,
    /// The end names a turn other than the one now running: a late or
    /// repeated boundary of an earlier turn.
    pub stale_turn: bool,
}

/// Decide whether a turn end settles an Auto run, and how. Pure, so every
/// branch is testable without a store: only an Auto chat in `running`, at
/// depth zero, whose current turn ended for a reason other than a steer, a
/// stop, a checkpoint, or a successful prompt-control pause settles.
pub fn turn_outcome(
    auto_mode: bool,
    state: Option<AutoRunState>,
    turn: TurnEnd,
) -> Option<TurnOutcome> {
    if !auto_mode || state != Some(AutoRunState::Running) || turn.depth != 0 {
        return None;
    }
    if !turn.turn_completed
        || turn.redirected
        || turn.stop_requested
        || turn.checkpoint_turn
        || turn.stale_turn
    {
        return None;
    }
    if turn.turn_failed {
        return Some(TurnOutcome::Failed);
    }
    if turn.prompt_control_turn {
        return None;
    }
    Some(TurnOutcome::Completed)
}

fn approved_plan_id(db: &Connection, session_id: &str) -> Result<Option<String>, BridgeError> {
    db.query_row(
        "SELECT plan_id FROM auto_plan_proposals
         WHERE session_id=?1 AND status='approved'
         ORDER BY revision DESC LIMIT 1",
        params![session_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(Into::into)
}

fn attach_proof_fields(data: &mut serde_json::Value, proof: &HostProofSummary) {
    if let Some(branch) = proof.branch.as_deref() {
        data["branch"] = json!(branch);
    }
    if let Some(number) = proof.pr_number {
        data["prNumber"] = json!(number);
    }
    if let Some(url) = proof.pr_url.as_deref() {
        data["prUrl"] = json!(url);
    }
    if proof.commands_passed > 0 {
        data["commandsPassed"] = json!(proof.commands_passed);
    }
    if proof.commands_failed > 0 {
        data["commandsFailed"] = json!(proof.commands_failed);
    }
}

/// Move a `running` or `verifying` Auto chat to the outcome's terminal state
/// and record `auto.run_completed`, in one transaction. A normal chat, or an
/// Auto chat in any other state, is left alone and yields `None`.
pub fn settle_turn(
    db: &Connection,
    session_id: &str,
    outcome: TurnOutcome,
    error: Option<&str>,
    turn_id: Option<&str>,
) -> Result<Option<AgentEvent>, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode {
        return Ok(None);
    }
    let Some(current) = meta
        .auto_run_state
        .filter(|state| matches!(state, AutoRunState::Running | AutoRunState::Verifying))
    else {
        return Ok(None);
    };
    let next = outcome.state();
    require_transition(current, next)?;
    let plan_id = approved_plan_id(db, session_id)?;
    let proof = collect_host_proof(db, session_id);
    let suffix = turn_id
        .filter(|id| !id.is_empty())
        .map_or_else(|| Uuid::new_v4().to_string(), str::to_owned);
    let run_id = match plan_id.as_deref() {
        Some(plan) => format!("host-{plan}-{suffix}"),
        None => format!("host-{suffix}"),
    };
    let error = match outcome {
        TurnOutcome::Completed => None,
        TurnOutcome::Failed => Some(
            error
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or("The run failed.")
                .to_owned(),
        ),
    };
    let (status, title) = match outcome {
        TurnOutcome::Completed => ("completed", "Auto run completed"),
        TurnOutcome::Failed => ("failed", "Auto run failed"),
    };
    let text = error.clone().unwrap_or_else(|| "The run finished.".to_owned());
    let mut data = json!({
        "runId": run_id,
        "status": status,
        "source": "host",
        "planId": plan_id,
        "previousState": state_to_storage(current),
        "error": error,
        "turnId": turn_id,
    });
    attach_proof_fields(&mut data, &proof);
    let tx = db.unchecked_transaction()?;
    set_session_state(&tx, session_id, next, Some(false))?;
    let event = store::session_event_in_transaction(
        &tx,
        session_id,
        &NormalizedEvent {
            kind: EVENT_RUN_COMPLETED.into(),
            item_id: Some(format!("auto-run:{run_id}")),
            role: Some("system".into()),
            status: Some(status.into()),
            title: Some(title.into()),
            text: Some(text),
            data,
        },
        &json!({ "adapter": meta.harness, "autoMode": true }),
    )?;
    tx.commit()?;
    Ok(Some(event))
}

/// Publish a follow-up `auto.run_completed` patch sharing `run_id` once
/// host-side draft PR delivery opens or links a PR after turn end.
#[allow(clippy::too_many_arguments)]
pub fn record_pr_delivery_update(
    core: &Arc<BridgeCore>,
    session_id: &str,
    run_id: &str,
    branch: &str,
    commits_ahead: u64,
    pr_number: u64,
    pr_url: &str,
    commands_passed: u64,
    commands_failed: u64,
) {
    let updated = (|| -> Result<Option<AgentEvent>, BridgeError> {
        let db = core.try_db()?;
        let meta = read_session_meta(&db, session_id)?;
        let plan_id = approved_plan_id(&db, session_id)?;
        let mut data = json!({
            "runId": run_id,
            "status": "completed",
            "source": "host",
            "planId": plan_id,
            "branch": branch,
            "commitsAhead": commits_ahead,
            "prNumber": pr_number,
            "prUrl": pr_url,
            "error": null,
        });
        if commands_passed > 0 {
            data["commandsPassed"] = json!(commands_passed);
        }
        if commands_failed > 0 {
            data["commandsFailed"] = json!(commands_failed);
        }
        let tx = db.unchecked_transaction()?;
        let event = store::session_event_in_transaction(
            &tx,
            session_id,
            &NormalizedEvent {
                kind: EVENT_RUN_COMPLETED.into(),
                item_id: Some(format!("auto-run:{run_id}")),
                role: Some("system".into()),
                status: Some("completed".into()),
                title: Some("Auto run completed".into()),
                text: Some("The run finished.".into()),
                data,
            },
            &json!({ "adapter": meta.harness, "autoMode": true }),
        )?;
        tx.commit()?;
        Ok(Some(event))
    })();
    if let Ok(Some(event)) = updated {
        publish_events(core, vec![event]);
    }
}

fn collect_planning_assistant_text(
    db: &Connection,
    session_id: &str,
    plan_id: &str,
) -> Result<String, BridgeError> {
    let since_seq: i64 = db
        .query_row(
            "SELECT COALESCE(MAX(sequence), 0) FROM session_entries
             WHERE session_id=?1 AND kind=?2 AND json_extract(payload, '$.data.planId')=?3",
            params![session_id, EVENT_PLAN_PLANNING, plan_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    let mut stmt = db.prepare(
        "SELECT json_extract(payload, '$.text')
         FROM session_entries
         WHERE session_id=?1 AND kind='assistant.message' AND sequence>?2
         ORDER BY sequence ASC",
    )?;
    let parts: Vec<String> = stmt
        .query_map(params![session_id, since_seq], |row| {
            row.get::<_, Option<String>>(0)
        })?
        .filter_map(Result::ok)
        .flatten()
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
        .collect();
    Ok(parts.join("\n\n"))
}

fn previous_superseded_plan_id(db: &Connection, session_id: &str, current_plan_id: &str) -> Option<String> {
    db.query_row(
        "SELECT plan_id FROM auto_plan_proposals
         WHERE session_id=?1 AND plan_id<>?2 AND status='superseded'
         ORDER BY revision DESC, rowid DESC LIMIT 1",
        params![session_id, current_plan_id],
        |row| row.get(0),
    )
    .optional()
    .ok()
    .flatten()
}

/// Mark an in-flight `status='planning'` proposal as `failed` while keeping
/// the session in `AutoRunState::Planning` so the human can retry cleanly.
pub fn fail_planning_turn(
    db: &Connection,
    session_id: &str,
    error: &str,
) -> Result<Option<AgentEvent>, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    if !meta.auto_mode || meta.auto_run_state != Some(AutoRunState::Planning) {
        return Ok(None);
    }
    let Some(row) = read_latest_proposal_row(db, session_id)?
        .filter(|candidate| candidate.status == "planning")
    else {
        return Ok(None);
    };
    let prev_id = previous_superseded_plan_id(db, session_id, &row.proposal.plan_id);
    let now = Utc::now().to_rfc3339();
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "UPDATE auto_plan_proposals SET status='failed', updated_at=?2 WHERE plan_id=?1",
        params![row.proposal.plan_id, now],
    )?;
    set_session_state(&tx, session_id, AutoRunState::Planning, Some(false))?;
    let event = record_plan_failed_event(
        &tx,
        session_id,
        &meta.harness,
        &row.proposal.plan_id,
        row.proposal.revision,
        row.proposal.execution_mode,
        &row.goal,
        prev_id.as_deref(),
        row.feedback.as_deref(),
        error,
    )?;
    tx.commit()?;
    Ok(Some(event))
}

/// Complete an in-flight read-only planning turn when the provider reports turn
/// end. Returns `auto.plan_proposed` (moving the session to
/// `AwaitingPlanApproval`) or `auto.plan_failed` (keeping `Planning` so the
/// person can retry).
pub fn settle_planning_turn(
    db: &Connection,
    session_id: &str,
    turn: TurnEnd,
    error: Option<&str>,
) -> Option<AgentEvent> {
    let meta = read_session_meta(db, session_id).ok()?;
    if !meta.auto_mode || meta.auto_run_state != Some(AutoRunState::Planning) || turn.depth != 0 {
        return None;
    }
    if !turn.turn_completed
        || turn.redirected
        || turn.stop_requested
        || turn.checkpoint_turn
        || turn.stale_turn
        || (turn.prompt_control_turn && !turn.turn_failed)
    {
        return None;
    }
    let row = read_latest_proposal_row(db, session_id)
        .ok()
        .flatten()
        .filter(|candidate| candidate.status == "planning")?;
    if turn.turn_failed {
        let reason = error
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or("The planning turn failed.");
        return fail_planning_turn(db, session_id, reason).ok().flatten();
    }
    let assistant_text = collect_planning_assistant_text(db, session_id, &row.proposal.plan_id)
        .unwrap_or_default();
    let base_spec = if row.feedback.is_some() {
        Some(row.proposal.goal_spec.clone())
    } else {
        None
    };
    let parsed = parse_model_plan(
        &assistant_text,
        &row.goal,
        row.proposal.revision,
        row.proposal.execution_mode,
        Some(row.proposal.plan_id.clone()),
        base_spec,
    );
    match parsed {
        Ok(proposal) => {
            let steps_json = serde_json::to_string(&proposal.steps).ok()?;
            let checklist_json =
                serde_json::to_string(&checklist_from_spec(&proposal.goal_spec)).ok()?;
            let goal_spec_json = serde_json::to_string(&proposal.goal_spec).ok()?;
            let prev_id = previous_superseded_plan_id(db, session_id, &proposal.plan_id);
            let now = Utc::now().to_rfc3339();
            let tx = db.unchecked_transaction().ok()?;
            tx.execute(
                "UPDATE auto_plan_proposals
                 SET summary=?2, steps_json=?3, verification_checklist_json=?4,
                     goal_spec_json=?5, status='pending', updated_at=?6
                 WHERE plan_id=?1",
                params![
                    proposal.plan_id,
                    proposal.summary,
                    steps_json,
                    checklist_json,
                    goal_spec_json,
                    now,
                ],
            )
            .ok()?;
            set_session_state(
                &tx,
                session_id,
                AutoRunState::AwaitingPlanApproval,
                Some(false),
            )
            .ok()?;
            let event = record_plan_proposed_event(
                &tx,
                session_id,
                &meta.harness,
                &proposal,
                prev_id.as_deref(),
                row.feedback.as_deref(),
            )
            .ok()?;
            tx.commit().ok()?;
            Some(event)
        }
        Err(reason) => fail_planning_turn(db, session_id, &reason).ok().flatten(),
    }
}

/// Publish `auto.plan_failed` when a planning turn failed to reach the provider.
pub fn fail_undelivered_planning(core: &Arc<BridgeCore>, session_id: &str, error: &str) {
    let event = core
        .try_db()
        .ok()
        .and_then(|db| fail_planning_turn(&db, session_id, error).ok().flatten());
    if let Some(event) = event {
        publish_events(core, vec![event]);
    }
}

/// Settle the run a host turn belonged to, if it settles one. Called by the
/// live turn handler with the database guard held; the caller publishes the
/// returned event and releases `sleep_guard` once the guard is dropped.
pub fn settle_host_turn(
    db: &Connection,
    session_id: &str,
    turn: TurnEnd,
    error: Option<&str>,
    turn_id: Option<&str>,
) -> Option<AgentEvent> {
    let meta = read_session_meta(db, session_id).ok()?;
    let outcome = turn_outcome(meta.auto_mode, meta.auto_run_state, turn)?;
    settle_turn(db, session_id, outcome, error, turn_id)
        .unwrap_or_else(|failure| {
            eprintln!("[auto] could not settle run for {session_id}: {failure}");
            None
        })
}

/// Fail every Auto run left `running` or `verifying` (or any in-flight
/// `planning` proposal) by a previous process.
/// `is_live` names sessions something in this process still drives.
pub fn fail_interrupted_runs(
    db: &Connection,
    is_live: impl Fn(&str) -> bool,
) -> Result<Vec<AgentEvent>, BridgeError> {
    let ids: Vec<String> = db
        .prepare(
            "SELECT id FROM sessions
             WHERE auto_mode=1 AND auto_run_state IN ('running','verifying')
             ORDER BY id",
        )?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    let mut events = Vec::new();
    for id in ids.iter().filter(|id| !is_live(id)) {
        events.extend(settle_turn(
            db,
            id,
            TurnOutcome::Failed,
            Some(INTERRUPTED_AT_CLOSE),
            None,
        )?);
    }
    let planning_ids: Vec<String> = db
        .prepare(
            "SELECT DISTINCT s.id FROM sessions s
             JOIN auto_plan_proposals p ON p.session_id = s.id
             WHERE s.auto_mode=1 AND s.auto_run_state='planning' AND p.status='planning'
             ORDER BY s.id",
        )?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    for id in planning_ids.iter().filter(|id| !is_live(id)) {
        events.extend(fail_planning_turn(db, id, INTERRUPTED_AT_CLOSE)?);
    }
    Ok(events)
}

fn run_in_progress(db: &Connection, session_id: &str) -> bool {
    read_session_meta(db, session_id).is_ok_and(|meta| {
        meta.auto_mode
            && matches!(
                meta.auto_run_state,
                Some(AutoRunState::Running | AutoRunState::Verifying)
            )
    })
}

/// A person's Stop on a chat whose Auto run is going cancels the run (or marks
/// an in-flight planning turn failed/retryable while keeping `planning`).
/// Called once the stop holds the session, before it interrupts the provider,
/// so the error frames the interrupt provokes cannot mark it failed twice.
pub fn cancel_on_user_stop(core: &Arc<BridgeCore>, session_id: &str) {
    let planning_failed = {
        let Ok(db) = core.try_db() else { return };
        if run_in_progress(&db, session_id) {
            None
        } else {
            fail_planning_turn(&db, session_id, PLANNING_STOPPED)
                .ok()
                .flatten()
        }
    };
    if let Some(event) = planning_failed {
        publish_events(core, vec![event]);
        return;
    }
    let cancelled = {
        let Ok(db) = core.try_db() else { return };
        if !run_in_progress(&db, session_id) {
            return;
        }
        cancel_run(&db, session_id)
    };
    match cancelled {
        Ok(outcome) => {
            core.auto_runs.cancel(session_id);
            core.sleep_guard.release(session_id);
            publish_events(core, outcome.events);
        }
        Err(error) => eprintln!("[auto] could not cancel run for {session_id} on stop: {error}"),
    }
}

/// Resume a terminal (`Completed`, `Failed`, `Cancelled`) Auto chat when a
/// follow-up message is about to reach the provider. Holds `sleep_guard` until
/// the turn settles or stops.
pub fn resume_for_follow_up(core: &Arc<BridgeCore>, session_id: &str) -> Result<bool, BridgeError> {
    let entered = {
        let db = core.try_db()?;
        enter_running_state(&db, session_id)?
    };
    if entered {
        core.sleep_guard.acquire(session_id);
        core.events.publish(CoreEvent::StateChanged);
    }
    Ok(entered)
}

/// Input the run was waiting on never reached the provider: fail the run
/// rather than leave it `running` with no turn behind it. Only a run still
/// `running` or `verifying` is touched.
pub fn fail_undelivered_follow_up(core: &Arc<BridgeCore>, session_id: &str, error: &str) {
    core.sleep_guard.release(session_id);
    let event = core.try_db().ok().and_then(|db| {
        settle_turn(&db, session_id, TurnOutcome::Failed, Some(error), None)
            .ok()
            .flatten()
    });
    if let Some(event) = event {
        publish_events(core, vec![event]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn test_db() -> (tempfile::TempDir, Connection) {
        let dir = tempdir().unwrap();
        let db = store::open(&dir.path().join("bridge.db")).unwrap();
        (dir, db)
    }

    fn insert_session(db: &Connection, id: &str, kind: &str, auto_mode: bool) {
        let state = if auto_mode { Some("planning") } else { None };
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth,auto_mode,auto_run_state,auto_non_interactive)
             VALUES(?1,NULL,'codex','Chat','idle','estimated',?2,0,?3,?4,0)",
            params![id, kind, if auto_mode { 1 } else { 0 }, state],
        )
        .unwrap();
    }

    #[test]
    fn valid_approval_flow_records_events_and_sets_non_interactive() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-auto", "direct", true);

        let initial = store::session(&db, "s-auto").unwrap().unwrap();
        assert_eq!(initial.auto_mode, Some(true));
        assert_eq!(initial.auto_run_state, Some(AutoRunState::Planning));
        assert_eq!(initial.auto_non_interactive, None);

        // Cannot approve before a plan exists.
        assert!(approve_plan(&db, "s-auto", "plan-none").is_err());

        let submitted = submit_goal_or_revision(&db, "s-auto", "Add dark mode toggle").unwrap();
        let (session, proposal, events) = match submitted {
            AutoSubmitOutcome::Handled {
                session,
                proposal,
                events,
            } => (session, proposal, events),
            other => panic!("expected Handled, got {other:?}"),
        };
        assert_eq!(session.auto_run_state, Some(AutoRunState::AwaitingPlanApproval));
        assert_eq!(session.auto_non_interactive, None);
        assert_eq!(proposal.revision, 1);
        assert_eq!(proposal.execution_mode, WorkspaceSessionKind::Direct);
        assert!(!proposal.steps.is_empty());
        assert!(!proposal.goal_spec.evidence.is_empty());
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].kind, EVENT_PLAN_PROPOSED);

        let approved = approve_plan(&db, "s-auto", &proposal.plan_id).unwrap();
        assert_eq!(approved.session.auto_run_state, Some(AutoRunState::Running));
        assert_eq!(approved.session.auto_non_interactive, Some(true));
        assert_eq!(approved.events.len(), 1);
        assert_eq!(approved.events[0].kind, EVENT_PLAN_APPROVED);
        assert_eq!(approved.events[0].data["nonInteractive"], json!(true));
        assert_eq!(approved.events[0].data["planId"], json!(proposal.plan_id));

        // Double approval is rejected because run is already Running.
        assert!(approve_plan(&db, "s-auto", &proposal.plan_id).is_err());
    }

    #[test]
    fn approved_run_walks_verification_loop_to_completion() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-auto", "direct", true);
        let proposal = match submit_goal_or_revision(&db, "s-auto", "Add dark mode toggle").unwrap() {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal,
            other => panic!("expected Handled, got {other:?}"),
        };
        approve_plan(&db, "s-auto", &proposal.plan_id).unwrap();

        // Downstream transitions: Running -> Verifying -> Running -> Verifying -> Completed.
        assert_eq!(
            transition_state(&db, "s-auto", AutoRunState::Verifying).unwrap(),
            AutoRunState::Verifying
        );
        assert_eq!(
            transition_state(&db, "s-auto", AutoRunState::Running).unwrap(),
            AutoRunState::Running
        );
        assert_eq!(
            transition_state(&db, "s-auto", AutoRunState::Verifying).unwrap(),
            AutoRunState::Verifying
        );
        assert_eq!(
            transition_state(&db, "s-auto", AutoRunState::Completed).unwrap(),
            AutoRunState::Completed
        );
        let completed = store::session(&db, "s-auto").unwrap().unwrap();
        assert_eq!(completed.auto_run_state, Some(AutoRunState::Completed));
        assert_eq!(completed.auto_non_interactive, None);
        assert!(transition_state(&db, "s-auto", AutoRunState::Running).is_err());
    }

    #[test]
    fn revision_loop_increments_revision_and_rejects_stale_plan_ids() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-orch", "orchestrator", true);

        let rev1 = match submit_goal_or_revision(&db, "s-orch", "Build invoice export").unwrap() {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal,
            _ => panic!("expected plan v1"),
        };
        assert_eq!(rev1.revision, 1);
        assert_eq!(rev1.execution_mode, WorkspaceSessionKind::Orchestrator);

        // Explicit revise call increments to v2.
        let rev2 = revise_plan(&db, "s-orch", &rev1.plan_id, "Include CSV option")
            .unwrap()
            .proposal
            .unwrap();
        assert_eq!(rev2.revision, 2);
        assert_ne!(rev2.plan_id, rev1.plan_id);
        assert!(rev2.steps.iter().any(|s| s.contains("Include CSV option")));

        // Stale plan_id rejected for both approve and revise.
        let err = approve_plan(&db, "s-orch", &rev1.plan_id).unwrap_err();
        assert!(err.to_string().contains("stale"));
        let err = revise_plan(&db, "s-orch", &rev1.plan_id, "Another tweak").unwrap_err();
        assert!(err.to_string().contains("stale"));

        // Replying inline while in AwaitingPlanApproval also revises to v3.
        let rev3 = match submit_goal_or_revision(&db, "s-orch", "Add Playwright test").unwrap() {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal,
            _ => panic!("expected plan v3"),
        };
        assert_eq!(rev3.revision, 3);
        assert!(rev3.steps.iter().any(|s| s.contains("Include CSV option")));
        assert!(rev3.steps.iter().any(|s| s.contains("Add Playwright test")));

        // Approving latest revision succeeds.
        let approved = approve_plan(&db, "s-orch", &rev3.plan_id).unwrap();
        assert_eq!(approved.session.auto_run_state, Some(AutoRunState::Running));
        assert_eq!(approved.events[0].data["revision"], json!(3));
    }

    #[test]
    fn cancel_succeeds_from_every_active_state_and_fails_from_terminal_states() {
        let (_dir, db) = test_db();

        // 1. Planning
        insert_session(&db, "s-plan", "direct", true);
        let cancelled = cancel_run(&db, "s-plan").unwrap();
        assert_eq!(cancelled.session.auto_run_state, Some(AutoRunState::Cancelled));
        assert_eq!(cancelled.events[0].kind, EVENT_RUN_CANCELLED);
        assert!(cancel_run(&db, "s-plan").is_err());

        // 2. AwaitingPlanApproval
        insert_session(&db, "s-await", "direct", true);
        submit_goal_or_revision(&db, "s-await", "Goal").unwrap();
        let cancelled = cancel_run(&db, "s-await").unwrap();
        assert_eq!(cancelled.session.auto_run_state, Some(AutoRunState::Cancelled));
        assert!(cancel_run(&db, "s-await").is_err());

        // 3. Running
        insert_session(&db, "s-run", "direct", true);
        let p = match submit_goal_or_revision(&db, "s-run", "Goal").unwrap() {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal,
            _ => unreachable!(),
        };
        approve_plan(&db, "s-run", &p.plan_id).unwrap();
        let cancelled = cancel_run(&db, "s-run").unwrap();
        assert_eq!(cancelled.session.auto_run_state, Some(AutoRunState::Cancelled));
        assert_eq!(cancelled.session.auto_non_interactive, None);

        // 4. Verifying
        insert_session(&db, "s-verify", "orchestrator", true);
        let p = match submit_goal_or_revision(&db, "s-verify", "Goal").unwrap() {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal,
            _ => unreachable!(),
        };
        approve_plan(&db, "s-verify", &p.plan_id).unwrap();
        transition_state(&db, "s-verify", AutoRunState::Verifying).unwrap();
        let cancelled = cancel_run(&db, "s-verify").unwrap();
        assert_eq!(cancelled.session.auto_run_state, Some(AutoRunState::Cancelled));

        // 5. Completed / Failed refuse cancel.
        insert_session(&db, "s-done", "direct", true);
        let p = match submit_goal_or_revision(&db, "s-done", "Goal").unwrap() {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal,
            _ => unreachable!(),
        };
        approve_plan(&db, "s-done", &p.plan_id).unwrap();
        transition_state(&db, "s-done", AutoRunState::Completed).unwrap();
        assert!(cancel_run(&db, "s-done").is_err());

        insert_session(&db, "s-fail", "direct", true);
        transition_state(&db, "s-fail", AutoRunState::Failed).unwrap();
        assert!(cancel_run(&db, "s-fail").is_err());
    }

    #[test]
    fn normal_chat_is_untouched_and_rejects_auto_actions() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-normal", "direct", false);

        let session = store::session(&db, "s-normal").unwrap().unwrap();
        assert_eq!(session.auto_mode, None);
        assert_eq!(session.auto_run_state, None);
        assert_eq!(session.auto_non_interactive, None);

        assert!(matches!(
            submit_goal_or_revision(&db, "s-normal", "Hello").unwrap(),
            AutoSubmitOutcome::NotAuto
        ));
        assert!(approve_plan(&db, "s-normal", "p-1").is_err());
        assert!(revise_plan(&db, "s-normal", "p-1", "feedback").is_err());
        assert!(cancel_run(&db, "s-normal").is_err());
    }

    #[test]
    fn allows_direct_planning_to_running_while_rejecting_invalid_jumps() {
        assert!(can_transition(AutoRunState::Planning, AutoRunState::Running));
        assert!(!can_transition(AutoRunState::Planning, AutoRunState::Verifying));
        assert!(!can_transition(AutoRunState::Planning, AutoRunState::Completed));
        assert!(!can_transition(AutoRunState::AwaitingPlanApproval, AutoRunState::Completed));
        assert!(!can_transition(AutoRunState::Completed, AutoRunState::Planning));
        assert!(!can_transition(AutoRunState::Cancelled, AutoRunState::Planning));
        assert!(!can_transition(AutoRunState::Failed, AutoRunState::Running));
    }

    #[test]
    fn run_prompt_carries_the_whole_goal_and_the_approved_plan() {
        let goal = format!("Add dark mode. {}", "Keep every theme. ".repeat(20));
        let proposal = build_plan_proposal(
            &goal,
            &["Include a CSV option".to_owned()],
            2,
            WorkspaceSessionKind::Direct,
        );
        assert!(!proposal.summary.contains(goal.trim()), "the card shortens a long goal");

        let prompt = run_prompt(&goal, &proposal);
        assert!(prompt.contains(goal.trim()));
        assert!(prompt.contains("Include a CSV option"));
        for step in &proposal.steps {
            assert!(prompt.contains(step.as_str()));
        }
        for req in &proposal.goal_spec.evidence {
            assert!(prompt.contains(req.criterion.as_str()));
        }
        assert!(!prompt.contains(".bridge/evidence/manifest.json"));
        assert!(!prompt.contains("inside the sandbox"));
        assert!(!prompt.contains("wall-clock limit"));
    }

    #[test]
    fn empty_revision_feedback_is_rejected() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-empty", "direct", true);
        let p = match submit_goal_or_revision(&db, "s-empty", "Goal").unwrap() {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal,
            _ => unreachable!(),
        };
        assert!(revise_plan(&db, "s-empty", &p.plan_id, "   ").is_err());
    }

    #[test]
    fn default_goal_spec_infers_goal_kind_and_evidence_requests() {
        assert_eq!(infer_goal_kind("Train a scikit-learn classifier on iris"), AutoGoalKind::MlModel);
        assert_eq!(infer_goal_kind("Write a LaTeX research paper with citations"), AutoGoalKind::ResearchDocument);
        assert_eq!(infer_goal_kind("Run an exploratory Jupyter notebook data analysis"), AutoGoalKind::DataAnalysis);
        assert_eq!(infer_goal_kind("Scaffold a new app from scratch"), AutoGoalKind::NewProject);
        assert_eq!(infer_goal_kind("Fix sidebar padding bug"), AutoGoalKind::CodeChange);

        let ml = default_goal_spec("Train a classifier", AutoGoalKind::MlModel, &[]);
        assert!(ml.deliverables.iter().any(|d| d.kind == DeliverableKind::ModelWeights && !d.in_git));
        assert!(ml.evidence.iter().any(|e| e.kinds.contains(&EvidenceKind::Metrics)));

        let paper = default_goal_spec("Write a paper", AutoGoalKind::ResearchDocument, &[]);
        assert!(paper.evidence.iter().any(|e| e.kinds.contains(&EvidenceKind::CitationReport)));
    }

    #[test]
    fn revise_plan_with_spec_persists_edited_spec_and_rejects_path_escape() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-spec", "direct", true);
        let p = match submit_goal_or_revision(&db, "s-spec", "Train an ML model").unwrap() {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal,
            _ => unreachable!(),
        };

        let mut bad = p.goal_spec.clone();
        bad.deliverables.push(AutoDeliverable {
            id: "escape".into(),
            kind: DeliverableKind::File,
            path: Some("../etc/passwd".into()),
            in_git: false,
        });
        assert!(revise_plan_with_spec(&db, "s-spec", &p.plan_id, "", Some(bad)).is_err());

        let mut edited = p.goal_spec.clone();
        edited.evidence.push(AutoEvidenceRequest {
            id: "custom".into(),
            criterion: "Confusion matrix plot".into(),
            kinds: vec![EvidenceKind::Plot],
            hint: Some("results/cm.png".into()),
        });
        edited.resources.max_wall_clock_secs = 900;
        let updated = revise_plan_with_spec(&db, "s-spec", &p.plan_id, "", Some(edited.clone()))
            .unwrap()
            .proposal
            .unwrap();
        assert_eq!(updated.revision, 2);
        assert_eq!(updated.goal_spec, edited);
        assert_eq!(latest_proposal(&db, "s-spec").unwrap().unwrap().goal_spec, edited);
    }

    #[test]
    fn legacy_proposal_row_without_goal_spec_json_decodes_cleanly() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-legacy", "direct", true);
        db.execute(
            "INSERT INTO auto_plan_proposals(
                plan_id, session_id, revision, goal, feedback, summary,
                steps_json, verification_checklist_json, goal_spec_json, execution_mode, status,
                created_at, updated_at
             ) VALUES ('p-old', 's-legacy', 1, 'Legacy goal', NULL, 'Old plan',
                '[\"Step 1\"]', '[\"Build cleanly\",\"Tests pass\"]', NULL, 'direct', 'pending',
                '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        let loaded = latest_proposal(&db, "s-legacy").unwrap().unwrap();
        assert_eq!(loaded.goal_spec.evidence.len(), 2);
        assert_eq!(loaded.goal_spec.evidence[0].criterion, "Build cleanly");
        assert_eq!(loaded.goal_spec.evidence[1].criterion, "Tests pass");
    }

    const ALL_STATES: [AutoRunState; 7] = [
        AutoRunState::Planning,
        AutoRunState::AwaitingPlanApproval,
        AutoRunState::Running,
        AutoRunState::Verifying,
        AutoRunState::Completed,
        AutoRunState::Failed,
        AutoRunState::Cancelled,
    ];

    fn clean_end() -> TurnEnd {
        TurnEnd {
            turn_completed: true,
            ..TurnEnd::default()
        }
    }

    fn running(turn: TurnEnd) -> Option<TurnOutcome> {
        turn_outcome(true, Some(AutoRunState::Running), turn)
    }

    #[test]
    fn turn_outcome_settles_only_a_running_auto_chat_at_depth_zero() {
        assert_eq!(running(clean_end()), Some(TurnOutcome::Completed));
        assert_eq!(
            running(TurnEnd { turn_failed: true, ..clean_end() }),
            Some(TurnOutcome::Failed)
        );
        // A normal chat never settles, whatever the turn did.
        assert_eq!(turn_outcome(false, Some(AutoRunState::Running), clean_end()), None);
        assert_eq!(turn_outcome(false, None, clean_end()), None);
        // Every state but running is left alone.
        for state in ALL_STATES.into_iter().filter(|s| *s != AutoRunState::Running) {
            assert_eq!(turn_outcome(true, Some(state), clean_end()), None, "{state:?}");
            let failed = TurnEnd { turn_failed: true, ..clean_end() };
            assert_eq!(turn_outcome(true, Some(state), failed), None, "{state:?}");
        }
        assert_eq!(turn_outcome(true, None, clean_end()), None);
        // Workers and anything below the chat.
        assert_eq!(running(TurnEnd { depth: 1, ..clean_end() }), None);
        assert_eq!(running(TurnEnd { depth: -1, ..clean_end() }), None);
    }

    #[test]
    fn turn_outcome_skips_frames_that_do_not_end_the_run() {
        // Mid-turn frames.
        assert_eq!(running(TurnEnd::default()), None);
        assert_eq!(running(TurnEnd { turn_failed: true, ..TurnEnd::default() }), None);
        // A steer's interrupt ends the turn but the run goes on.
        assert_eq!(running(TurnEnd { redirected: true, ..clean_end() }), None);
        assert_eq!(
            running(TurnEnd { redirected: true, turn_failed: true, ..clean_end() }),
            None
        );
        // A Stop is cancellation, never failure.
        assert_eq!(running(TurnEnd { stop_requested: true, ..clean_end() }), None);
        assert_eq!(
            running(TurnEnd { stop_requested: true, turn_failed: true, ..clean_end() }),
            None
        );
        // Compaction turns are maintenance, failed or not.
        assert_eq!(running(TurnEnd { checkpoint_turn: true, ..clean_end() }), None);
        assert_eq!(
            running(TurnEnd { checkpoint_turn: true, turn_failed: true, ..clean_end() }),
            None
        );
        // A late end of an earlier turn says nothing about the running one.
        assert_eq!(running(TurnEnd { stale_turn: true, ..clean_end() }), None);
        assert_eq!(
            running(TurnEnd { stale_turn: true, turn_failed: true, ..clean_end() }),
            None
        );
        // A prompt-control pause waits for a decision; its failure is real.
        assert_eq!(running(TurnEnd { prompt_control_turn: true, ..clean_end() }), None);
        assert_eq!(
            running(TurnEnd { prompt_control_turn: true, turn_failed: true, ..clean_end() }),
            Some(TurnOutcome::Failed)
        );
    }

    #[test]
    fn turn_outcome_invariants_hold_for_every_flag_combination() {
        let states = std::iter::once(None).chain(ALL_STATES.into_iter().map(Some));
        for state in states {
            for bits in 0u16..512 {
                let bit = |n: u16| bits & (1 << n) != 0;
                let auto_mode = bit(0);
                let turn = TurnEnd {
                    depth: i64::from(bit(1)),
                    turn_completed: bit(2),
                    turn_failed: bit(3),
                    redirected: bit(4),
                    stop_requested: bit(5),
                    checkpoint_turn: bit(6),
                    prompt_control_turn: bit(7),
                    stale_turn: bit(8),
                };
                let outcome = turn_outcome(auto_mode, state, turn);
                let expected = (auto_mode
                    && state == Some(AutoRunState::Running)
                    && turn.depth == 0
                    && turn.turn_completed
                    && !turn.redirected
                    && !turn.stop_requested
                    && !turn.checkpoint_turn
                    && !turn.stale_turn
                    && (turn.turn_failed || !turn.prompt_control_turn))
                    .then_some(if turn.turn_failed {
                        TurnOutcome::Failed
                    } else {
                        TurnOutcome::Completed
                    });
                assert_eq!(outcome, expected, "{auto_mode} {state:?} {turn:?}");
            }
        }
    }

    #[test]
    fn turn_outcome_maps_to_terminal_states() {
        assert_eq!(TurnOutcome::Completed.state(), AutoRunState::Completed);
        assert_eq!(TurnOutcome::Failed.state(), AutoRunState::Failed);
    }

    /// An Auto chat whose plan was approved and is now `running`.
    fn approved_running(db: &Connection, id: &str) -> String {
        insert_session(db, id, "direct", true);
        let proposal = match submit_goal_or_revision(db, id, "Add dark mode toggle").unwrap() {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal,
            other => panic!("expected Handled, got {other:?}"),
        };
        approve_plan(db, id, &proposal.plan_id).unwrap();
        proposal.plan_id
    }

    fn run_events(db: &Connection, id: &str) -> Vec<serde_json::Value> {
        let mut statement = db
            .prepare(
                "SELECT payload FROM session_entries WHERE session_id=?1 AND kind=?2 ORDER BY sequence",
            )
            .unwrap();
        statement
            .query_map(params![id, EVENT_RUN_COMPLETED], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|payload| serde_json::from_str(&payload.unwrap()).unwrap())
            .collect()
    }

    fn state_of(db: &Connection, id: &str) -> Option<AutoRunState> {
        store::session(db, id).unwrap().unwrap().auto_run_state
    }

    #[test]
    fn settle_turn_leaves_a_normal_chat_untouched() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-normal", "direct", false);
        let settled =
            settle_turn(&db, "s-normal", TurnOutcome::Completed, None, Some("t1")).unwrap();
        assert!(settled.is_none());
        let failed =
            settle_turn(&db, "s-normal", TurnOutcome::Failed, Some("boom"), None).unwrap();
        assert!(failed.is_none());
        let session = store::session(&db, "s-normal").unwrap().unwrap();
        assert_eq!(session.auto_run_state, None);
        assert!(run_events(&db, "s-normal").is_empty());
        assert!(settle_turn(&db, "missing", TurnOutcome::Completed, None, None).is_err());
    }

    #[test]
    fn settle_turn_ignores_auto_chats_that_are_not_running() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-plan", "direct", true);
        assert!(settle_turn(&db, "s-plan", TurnOutcome::Completed, None, None)
            .unwrap()
            .is_none());
        submit_goal_or_revision(&db, "s-plan", "Add dark mode toggle").unwrap();
        assert!(settle_turn(&db, "s-plan", TurnOutcome::Failed, Some("x"), None)
            .unwrap()
            .is_none());
        assert_eq!(state_of(&db, "s-plan"), Some(AutoRunState::AwaitingPlanApproval));
        for terminal in ["completed", "failed", "cancelled"] {
            approved_running(&db, terminal);
            db.execute(
                "UPDATE sessions SET auto_run_state=?2 WHERE id=?1",
                params![terminal, terminal],
            )
            .unwrap();
            assert!(settle_turn(&db, terminal, TurnOutcome::Failed, Some("x"), None)
                .unwrap()
                .is_none());
            assert_eq!(state_of(&db, terminal).map(state_to_storage), Some(terminal));
            assert!(run_events(&db, terminal).is_empty());
        }
    }

    #[test]
    fn settle_turn_completes_a_running_run_with_one_event() {
        let (dir, db) = test_db();
        let plan_id = approved_running(&db, "s-auto");
        let event = settle_turn(&db, "s-auto", TurnOutcome::Completed, Some("ignored"), Some("turn-7"))
            .unwrap()
            .expect("a running run settles");
        let run_id = format!("host-{plan_id}-turn-7");
        assert_eq!(event.kind, EVENT_RUN_COMPLETED);
        assert_eq!(event.role.as_deref(), Some("system"));
        assert_eq!(event.status.as_deref(), Some("completed"));
        assert_eq!(event.title.as_deref(), Some("Auto run completed"));
        assert_eq!(event.text.as_deref(), Some("The run finished."));
        assert_eq!(event.item_id.as_deref(), Some(format!("auto-run:{run_id}").as_str()));
        assert_eq!(
            event.data,
            json!({
                "runId": run_id,
                "status": "completed",
                "source": "host",
                "planId": plan_id,
                "previousState": "running",
                "error": null,
                "turnId": "turn-7",
            })
        );
        let session = store::session(&db, "s-auto").unwrap().unwrap();
        assert_eq!(session.auto_run_state, Some(AutoRunState::Completed));
        assert_eq!(session.auto_non_interactive, None);
        // Settling again finds a completed run and writes nothing more.
        assert!(settle_turn(&db, "s-auto", TurnOutcome::Failed, Some("late"), None)
            .unwrap()
            .is_none());
        let stored = run_events(&db, "s-auto");
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0]["providerMeta"]["autoMode"], json!(true));
        assert_eq!(stored[0]["providerMeta"]["adapter"], json!("codex"));
        drop(db);
        // The outcome is durable: a reopened store reads it back.
        let reopened = store::open(&dir.path().join("bridge.db")).unwrap();
        assert_eq!(state_of(&reopened, "s-auto"), Some(AutoRunState::Completed));
        assert_eq!(run_events(&reopened, "s-auto").len(), 1);
    }

    #[test]
    fn settle_turn_fails_a_running_run_and_records_the_error() {
        let (_dir, db) = test_db();
        let plan_id = approved_running(&db, "s-auto");
        let event = settle_turn(&db, "s-auto", TurnOutcome::Failed, Some("  rate limited  "), None)
            .unwrap()
            .unwrap();
        assert_eq!(event.status.as_deref(), Some("failed"));
        assert_eq!(event.title.as_deref(), Some("Auto run failed"));
        assert_eq!(event.text.as_deref(), Some("rate limited"));
        assert_eq!(event.data["error"], json!("rate limited"));
        assert_eq!(event.data["status"], json!("failed"));
        assert_eq!(event.data["turnId"], json!(null));
        let run_id = event.data["runId"].as_str().unwrap();
        let prefix = format!("host-{plan_id}-");
        assert!(run_id.starts_with(&prefix), "{run_id}");
        assert!(run_id.len() > prefix.len(), "{run_id}");
        assert_eq!(state_of(&db, "s-auto"), Some(AutoRunState::Failed));
        assert_eq!(run_events(&db, "s-auto").len(), 1);
    }

    #[test]
    fn settle_turn_gives_a_failure_without_words_a_default_and_reads_verifying() {
        let (_dir, db) = test_db();
        approved_running(&db, "s-auto");
        transition_state(&db, "s-auto", AutoRunState::Verifying).unwrap();
        let event = settle_turn(&db, "s-auto", TurnOutcome::Failed, Some("   "), Some(""))
            .unwrap()
            .unwrap();
        assert_eq!(event.text.as_deref(), Some("The run failed."));
        assert_eq!(event.data["previousState"], json!("verifying"));
        assert!(!event.data["runId"].as_str().unwrap().ends_with('-'));
        approved_running(&db, "s-none");
        let none = settle_turn(&db, "s-none", TurnOutcome::Failed, None, None)
            .unwrap()
            .unwrap();
        assert_eq!(none.data["error"], json!("The run failed."));
    }

    #[test]
    fn settle_turn_without_an_approved_plan_names_the_run_by_turn() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-bare", "direct", true);
        db.execute("UPDATE sessions SET auto_run_state='running' WHERE id='s-bare'", [])
            .unwrap();
        let event = settle_turn(&db, "s-bare", TurnOutcome::Completed, None, Some("t9"))
            .unwrap()
            .unwrap();
        assert_eq!(event.data["runId"], json!("host-t9"));
        assert_eq!(event.data["planId"], json!(null));
    }

    #[test]
    fn settle_host_turn_applies_the_turn_flags() {
        let (_dir, db) = test_db();
        approved_running(&db, "s-auto");
        let redirected = TurnEnd { redirected: true, ..clean_end() };
        assert!(settle_host_turn(&db, "s-auto", redirected, None, None).is_none());
        assert_eq!(state_of(&db, "s-auto"), Some(AutoRunState::Running));
        let failed = TurnEnd { turn_failed: true, ..clean_end() };
        let event = settle_host_turn(&db, "s-auto", failed, Some("boom"), Some("t1")).unwrap();
        assert_eq!(event.data["error"], json!("boom"));
        assert_eq!(state_of(&db, "s-auto"), Some(AutoRunState::Failed));
        assert!(settle_host_turn(&db, "missing", clean_end(), None, None).is_none());
    }

    #[test]
    fn only_a_running_or_verifying_auto_run_counts_as_in_progress() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-normal", "direct", false);
        db.execute("UPDATE sessions SET auto_run_state='running' WHERE id='s-normal'", [])
            .unwrap();
        assert!(!run_in_progress(&db, "s-normal"));
        assert!(!run_in_progress(&db, "missing"));
        insert_session(&db, "s-auto", "direct", true);
        for state in ALL_STATES {
            db.execute(
                "UPDATE sessions SET auto_run_state=?1 WHERE id='s-auto'",
                [state_to_storage(state)],
            )
            .unwrap();
            let expected = matches!(state, AutoRunState::Running | AutoRunState::Verifying);
            assert_eq!(run_in_progress(&db, "s-auto"), expected, "{state:?}");
        }
    }

    #[test]
    fn fail_interrupted_runs_fails_running_and_verifying_runs_only() {
        let (_dir, db) = test_db();
        approved_running(&db, "s-running");
        approved_running(&db, "s-verifying");
        transition_state(&db, "s-verifying", AutoRunState::Verifying).unwrap();
        approved_running(&db, "s-live");
        approved_running(&db, "s-done");
        transition_state(&db, "s-done", AutoRunState::Completed).unwrap();
        insert_session(&db, "s-plan", "direct", true);
        insert_session(&db, "s-normal", "direct", false);
        db.execute("UPDATE sessions SET auto_run_state='running' WHERE id='s-normal'", [])
            .unwrap();

        let events = fail_interrupted_runs(&db, |id| id == "s-live").unwrap();
        let failed: Vec<&str> = events.iter().map(|event| event.session_id.as_str()).collect();
        assert_eq!(failed, ["s-running", "s-verifying"]);
        for event in &events {
            assert_eq!(event.text.as_deref(), Some(INTERRUPTED_AT_CLOSE));
            assert_eq!(event.data["error"], json!(INTERRUPTED_AT_CLOSE));
        }
        assert_eq!(state_of(&db, "s-running"), Some(AutoRunState::Failed));
        assert_eq!(state_of(&db, "s-verifying"), Some(AutoRunState::Failed));
        assert_eq!(state_of(&db, "s-live"), Some(AutoRunState::Running));
        assert_eq!(state_of(&db, "s-done"), Some(AutoRunState::Completed));
        assert_eq!(state_of(&db, "s-plan"), Some(AutoRunState::Planning));
        let normal_state: String = db
            .query_row("SELECT auto_run_state FROM sessions WHERE id='s-normal'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(normal_state, "running");
        assert!(run_events(&db, "s-normal").is_empty());
        // Only the live run is left for a later pass.
        let again = fail_interrupted_runs(&db, |_| false).unwrap();
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].session_id, "s-live");
    }

    #[test]
    fn detects_protected_branch_push_commands_without_blocking_feature_branches() {
        assert!(is_protected_branch_push_command("git push origin main"));
        assert!(is_protected_branch_push_command("git push -u origin master"));
        assert!(is_protected_branch_push_command("git push origin +HEAD:main"));
        assert!(is_protected_branch_push_command("git push origin HEAD:refs/heads/main"));
        assert!(is_protected_branch_push_command("cargo test && git push origin main"));
        assert!(is_protected_branch_push_command("echo hi; git push --force origin master"));

        assert!(!is_protected_branch_push_command("git push -u origin auto/dark-mode"));
        assert!(!is_protected_branch_push_command("git push origin HEAD:feat/main-menu"));
        assert!(!is_protected_branch_push_command("git checkout main"));
        assert!(!is_protected_branch_push_command("echo git push origin main"));
    }

    #[test]
    fn auto_mode_prompt_instructions_reflect_mode_and_branch() {
        let direct = auto_mode_instructions(WorkspaceSessionKind::Direct, Some("auto/feat-1"));
        assert!(direct.contains("auto/feat-1"));
        assert!(direct.contains("unattended"));

        let orch = auto_mode_instructions(WorkspaceSessionKind::Orchestrator, None);
        assert!(orch.contains("subagent") || orch.contains("delegate"));

        let (_dir, db) = test_db();
        insert_session(&db, "s-normal", "direct", false);
        assert!(session_prompt_section(&db, "s-normal").is_none());

        insert_session(&db, "s-auto", "direct", true);
        // Planning phase gets read-only planning instructions with the auto-plan contract.
        let planning_section =
            session_prompt_section(&db, "s-auto").expect("auto planning prompt section");
        assert!(planning_section.contains("auto-plan"));
        assert!(planning_section.to_lowercase().contains("read-only"));

        // Running phase gets unattended execution instructions.
        db.execute(
            "UPDATE sessions SET auto_run_state='running', auto_non_interactive=1 WHERE id='s-auto'",
            [],
        )
        .unwrap();
        let running_section =
            session_prompt_section(&db, "s-auto").expect("auto execution prompt section");
        assert!(running_section.contains("unattended"));
    }

    #[test]
    fn non_interactive_ancestry_covers_root_and_workers_only_while_active() {
        let (_dir, db) = test_db();
        insert_session(&db, "root-auto", "orchestrator", true);
        insert_session(&db, "worker-1", "direct", false);
        db.execute(
            "UPDATE sessions SET parent_session_id='root-auto' WHERE id='worker-1'",
            [],
        )
        .unwrap();

        // Still in Planning -> not active yet, and enter_running_state must not bypass approval.
        assert!(!is_non_interactive_in_ancestry(&db, "root-auto").unwrap());
        assert!(!is_non_interactive_in_ancestry(&db, "worker-1").unwrap());
        assert!(!enter_running_state(&db, "root-auto").unwrap());

        // Propose & approve moves to Running and enables non-interactive ancestry.
        let proposed = submit_goal_or_revision(&db, "root-auto", "Ship feature").unwrap();
        let plan_id = match proposed {
            AutoSubmitOutcome::Handled { proposal, .. } => proposal.plan_id,
            AutoSubmitOutcome::Passthrough(_) | AutoSubmitOutcome::NotAuto => {
                panic!("expected proposal")
            }
        };
        approve_plan(&db, "root-auto", &plan_id).unwrap();
        assert!(is_non_interactive_in_ancestry(&db, "root-auto").unwrap());
        assert!(is_non_interactive_in_ancestry(&db, "worker-1").unwrap());

        // Settling clears non-interactive access for both root and worker.
        settle_turn(&db, "root-auto", TurnOutcome::Completed, None, Some("t1")).unwrap();
        assert!(!is_non_interactive_in_ancestry(&db, "root-auto").unwrap());
        assert!(!is_non_interactive_in_ancestry(&db, "worker-1").unwrap());
    }

    #[test]
    fn launch_with_full_access_and_enter_running_state_respect_planning_gate() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-normal", "direct", false);
        assert!(!launch_with_full_access(&db, "s-normal").unwrap());
        assert!(!enter_running_state(&db, "s-normal").unwrap());

        insert_session(&db, "s-auto", "direct", true);
        // Planning never launches with Full access or bypasses the plan approval gate.
        assert!(!launch_with_full_access(&db, "s-auto").unwrap());
        assert!(!enter_running_state(&db, "s-auto").unwrap());
        assert!(is_planning_phase(&db, "s-auto"));

        // AwaitingPlanApproval also stays read-only and blocks direct entry.
        submit_goal_or_revision(&db, "s-auto", "Draft plan").unwrap();
        assert!(!launch_with_full_access(&db, "s-auto").unwrap());
        assert!(!enter_running_state(&db, "s-auto").unwrap());
        assert!(is_planning_phase(&db, "s-auto"));

        // Terminal states (already approved once) allow Full launch and follow-up resume.
        for start in [
            AutoRunState::Completed,
            AutoRunState::Failed,
            AutoRunState::Cancelled,
        ] {
            db.execute(
                "UPDATE sessions SET auto_run_state=?1, auto_non_interactive=0 WHERE id='s-auto'",
                [state_to_storage(start)],
            )
            .unwrap();
            assert!(!is_planning_phase(&db, "s-auto"), "{start:?}");
            assert!(launch_with_full_access(&db, "s-auto").unwrap(), "{start:?}");
            assert!(enter_running_state(&db, "s-auto").unwrap(), "{start:?}");
            let session = store::session(&db, "s-auto").unwrap().unwrap();
            assert_eq!(session.auto_run_state, Some(AutoRunState::Running));
            assert_eq!(session.auto_non_interactive, Some(true));
        }
    }

    #[test]
    fn collect_host_proof_counts_command_exit_codes_since_last_boundary() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-proof", "direct", true);
        let record_cmd = |exit_code: i64| {
            store::session_event(
                &db,
                "s-proof",
                &NormalizedEvent {
                    kind: "command.completed".into(),
                    item_id: None,
                    role: Some("tool".into()),
                    status: Some(if exit_code == 0 { "completed" } else { "failed" }.into()),
                    title: Some("cmd".into()),
                    text: None,
                    data: json!({ "exitCode": exit_code }),
                },
                &json!({}),
            )
            .unwrap();
        };
        // Prior run command should be excluded after auto.run_completed boundary.
        record_cmd(1);
        db.execute(
            "UPDATE sessions SET auto_run_state='running', auto_non_interactive=1 WHERE id='s-proof'",
            [],
        )
        .unwrap();
        settle_turn(&db, "s-proof", TurnOutcome::Completed, None, Some("t0")).unwrap();

        // Current run commands (resumed from Completed).
        assert!(enter_running_state(&db, "s-proof").unwrap());
        record_cmd(0);
        record_cmd(0);
        record_cmd(2);

        let proof = collect_host_proof(&db, "s-proof");
        assert_eq!(proof.commands_passed, 2);
        assert_eq!(proof.commands_failed, 1);
    }

    #[test]
    fn parse_model_plan_accepts_fenced_auto_plan_json_and_raw_objects() {
        let fenced = r#"Checked `src/theme.ts` and `src/App.tsx`.

```auto-plan
{
  "summary": "Add dark mode switch wired to localStorage",
  "goalKind": "code_change",
  "steps": [
    "Add theme token helper in src/theme.ts",
    "Render switch inside src/components/Header.tsx"
  ],
  "verificationChecklist": [
    "bun run build succeeds",
    "bunx vitest run src/theme.test.ts passes"
  ]
}
```"#;
        let parsed = parse_model_plan(
            fenced,
            "Add dark mode",
            1,
            WorkspaceSessionKind::Direct,
            Some("plan-1".into()),
            None,
        )
        .expect("valid auto-plan fence");
        assert_eq!(parsed.plan_id, "plan-1");
        assert_eq!(parsed.summary, "Add dark mode switch wired to localStorage");
        assert_eq!(parsed.steps.len(), 2);
        assert!(parsed.steps[0].contains("src/theme.ts"));
        assert_eq!(parsed.goal_spec.goal_kind, AutoGoalKind::CodeChange);
        assert_eq!(parsed.goal_spec.evidence.len(), 2);

        // Falls back to ```json block with structured `evidence` items.
        let json_fence = r#"```json
{"summary":"Train baseline","goalKind":"ml_model","steps":["Prepare dataset in scripts/prep.py"],"evidence":[{"criterion":"Validation F1 >= 0.85","kinds":["metrics"]}]}
```"#;
        let parsed_json = parse_model_plan(
            json_fence,
            "Train model",
            2,
            WorkspaceSessionKind::Orchestrator,
            None,
            None,
        )
        .expect("valid json fence");
        assert_eq!(parsed_json.goal_spec.goal_kind, AutoGoalKind::MlModel);
        assert_eq!(parsed_json.goal_spec.evidence[0].criterion, "Validation F1 >= 0.85");

        // Falls back to raw JSON object and picks last closed auto-plan when multiple exist.
        let multi = "```auto-plan\n{\"summary\":\"Old\",\"steps\":[\"Old step\"],\"verificationChecklist\":[\"Old check\"]}\n```\nUpdated:\n```auto_plan\n{\"summary\":\"Final\",\"steps\":[\"Final step\"],\"verificationChecklist\":[\"Final check\"]}\n```";
        let parsed_multi = parse_model_plan(
            multi,
            "Goal",
            1,
            WorkspaceSessionKind::Direct,
            None,
            None,
        )
        .expect("last auto_plan fence wins");
        assert_eq!(parsed_multi.summary, "Final");

        let raw = r#"{"summary":"Export CSV","steps":["Add route in src/export.rs"],"verificationChecklist":["cargo test passes"]}"#;
        let parsed_raw =
            parse_model_plan(raw, "Export CSV", 1, WorkspaceSessionKind::Direct, None, None)
                .expect("raw json fallback");
        assert_eq!(parsed_raw.summary, "Export CSV");
    }

    #[test]
    fn parse_model_plan_rejects_malformed_or_incomplete_output() {
        for (label, text) in [
            ("empty", ""),
            ("prose only", "I read the repo and think we should refactor auth."),
            ("unclosed fence", "```auto-plan\n{\"summary\":\"x\",\"steps\":[\"a\"],\"verificationChecklist\":[\"b\"]}"),
            ("bad json", "```auto-plan\n{not json}\n```"),
            ("missing summary", "```auto-plan\n{\"summary\":\"  \",\"steps\":[\"a\"],\"verificationChecklist\":[\"b\"]}\n```"),
            ("empty steps", "```auto-plan\n{\"summary\":\"Valid\",\"steps\":[],\"verificationChecklist\":[\"b\"]}\n```"),
            ("missing checks", "```auto-plan\n{\"summary\":\"Valid\",\"steps\":[\"a\"],\"verificationChecklist\":[]}\n```"),
        ] {
            let err = parse_model_plan(
                text,
                "Goal",
                1,
                WorkspaceSessionKind::Direct,
                None,
                None,
            );
            assert!(err.is_err(), "{label} should fail parsing, got {err:?}");
        }
    }

    fn seed_planning_row(db: &Connection, session_id: &str, plan_id: &str, goal: &str) {
        let now = Utc::now().to_rfc3339();
        let placeholder = AutoPlanProposal {
            plan_id: plan_id.into(),
            summary: String::new(),
            steps: Vec::new(),
            goal_spec: default_goal_spec(goal, AutoGoalKind::CodeChange, &[]),
            revision: 1,
            execution_mode: WorkspaceSessionKind::Direct,
        };
        let tx = db.unchecked_transaction().unwrap();
        insert_proposal(&tx, session_id, goal, None, &placeholder, "planning", &now).unwrap();
        record_plan_planning_event(
            &tx,
            session_id,
            "codex",
            plan_id,
            1,
            WorkspaceSessionKind::Direct,
            goal,
            None,
            None,
        )
        .unwrap();
        tx.commit().unwrap();
    }

    fn record_assistant_reply(db: &Connection, session_id: &str, item_id: &str, text: &str) {
        store::session_event(
            db,
            session_id,
            &NormalizedEvent {
                kind: "message.completed".into(),
                item_id: Some(item_id.into()),
                role: Some("assistant".into()),
                status: Some("completed".into()),
                title: None,
                text: Some(text.into()),
                data: json!({}),
            },
            &json!({}),
        )
        .unwrap();
    }

    #[test]
    fn settle_planning_turn_handles_success_failure_and_retry() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-plan", "direct", true);
        seed_planning_row(&db, "s-plan", "p-fail", "Add search");

        // Missing plan JSON -> auto.plan_failed, session stays in Planning.
        record_assistant_reply(&db, "s-plan", "m-1", "Just prose without a plan block.");
        let clean_end = TurnEnd {
            depth: 0,
            turn_completed: true,
            turn_failed: false,
            redirected: false,
            stop_requested: false,
            checkpoint_turn: false,
            prompt_control_turn: false,
            stale_turn: false,
        };
        let failed_ev = settle_planning_turn(&db, "s-plan", clean_end, None)
            .expect("should emit auto.plan_failed");
        assert_eq!(failed_ev.kind, EVENT_PLAN_FAILED);
        assert_eq!(
            store::session(&db, "s-plan").unwrap().unwrap().auto_run_state,
            Some(AutoRunState::Planning)
        );

        // Retry at same revision=1 with valid plan -> rowid DESC selects new row and moves to AwaitingPlanApproval.
        seed_planning_row(&db, "s-plan", "p-ok", "Add search");
        record_assistant_reply(
            &db,
            "s-plan",
            "m-2",
            "```auto-plan\n{\"summary\":\"Add trigram search\",\"steps\":[\"Update src/search.rs\"],\"verificationChecklist\":[\"cargo test search passes\"]}\n```",
        );
        let proposed_ev = settle_planning_turn(&db, "s-plan", clean_end, None)
            .expect("should emit auto.plan_proposed");
        assert_eq!(proposed_ev.kind, EVENT_PLAN_PROPOSED);
        assert_eq!(
            store::session(&db, "s-plan").unwrap().unwrap().auto_run_state,
            Some(AutoRunState::AwaitingPlanApproval)
        );
        let latest = latest_proposal(&db, "s-plan").unwrap().unwrap();
        assert_eq!(latest.plan_id, "p-ok");
        assert_eq!(latest.summary, "Add trigram search");
        assert_eq!(latest.steps, vec!["Update src/search.rs"]);

        // Pure goalSpec edit (empty feedback) preserves model summary and steps synchronously.
        let mut custom_spec = latest.goal_spec.clone();
        custom_spec.resources.max_wall_clock_secs = 1800;
        let edited = revise_plan_with_spec(&db, "s-plan", "p-ok", "", Some(custom_spec)).unwrap();
        let edited_prop = edited.proposal.expect("edited proposal");
        assert_eq!(edited_prop.revision, 2);
        assert_eq!(edited_prop.summary, "Add trigram search");
        assert_eq!(edited_prop.steps, vec!["Update src/search.rs"]);
        assert_eq!(edited_prop.goal_spec.resources.max_wall_clock_secs, 1800);
    }

    #[test]
    fn fail_interrupted_runs_fails_stale_planning_proposals() {
        let (_dir, db) = test_db();
        insert_session(&db, "s-interrupted", "direct", true);
        seed_planning_row(&db, "s-interrupted", "p-stale", "Add cache");
        let interrupted_events = fail_interrupted_runs(&db, |_| false).unwrap();
        assert!(
            interrupted_events
                .iter()
                .any(|ev| ev.session_id == "s-interrupted" && ev.kind == EVENT_PLAN_FAILED),
            "expected auto.plan_failed for interrupted planning row"
        );
        assert_eq!(
            store::session(&db, "s-interrupted").unwrap().unwrap().auto_run_state,
            Some(AutoRunState::Planning)
        );
    }
}
