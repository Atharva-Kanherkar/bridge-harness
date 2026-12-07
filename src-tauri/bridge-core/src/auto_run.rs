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
    AutoResourceRequest, AutoRunState, DeliverableKind, EvidenceKind, GpuKind, GpuRequest,
};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::json;
use uuid::Uuid;

use crate::agent::NormalizedEvent;
use crate::BridgeError;
use crate::events::CoreEvent;
use crate::model::{AgentEvent, Session};
use crate::runtime::BridgeCore;
use crate::store;

/// Durable event kinds written to `session_entries` for Auto mode plans.
pub const EVENT_PLAN_PROPOSED: &str = "auto.plan_proposed";
pub const EVENT_PLAN_APPROVED: &str = "auto.plan_approved";
pub const EVENT_RUN_CANCELLED: &str = "auto.run_cancelled";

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
/// `Planning -> AwaitingPlanApproval -> Running -> Verifying -> Completed | Failed | Cancelled`
///
/// Revising loops `AwaitingPlanApproval -> Planning` (incrementing `revision`).
/// Self-fix verification loops `Verifying -> Running`. Any active state may
/// transition to `Failed` or `Cancelled`.
pub fn can_transition(from: AutoRunState, to: AutoRunState) -> bool {
    match (from, to) {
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
    let has_runs_table: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='auto_runs')",
        [],
        |row| row.get(0),
    )?;
    Ok(has_runs_table)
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
            ON auto_runs(session_id, created_at DESC);",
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
                AutoDeliverable {
                    id: "task-branch".into(),
                    kind: DeliverableKind::Branch,
                    path: None,
                    in_git: true,
                },
                AutoDeliverable {
                    id: "model-weights".into(),
                    kind: DeliverableKind::ModelWeights,
                    path: Some("artifacts/model".into()),
                    in_git: false,
                },
            ],
            vec![
                AutoEvidenceRequest {
                    id: "metrics".into(),
                    criterion: "Held-out evaluation metrics across seeds".into(),
                    kinds: vec![EvidenceKind::Metrics, EvidenceKind::Plot],
                    hint: Some("metrics on held-out split, multiple seeds with mean and sd".into()),
                },
                AutoEvidenceRequest {
                    id: "model-card".into(),
                    criterion: "Model card and reproducibility script".into(),
                    kinds: vec![EvidenceKind::ModelCard, EvidenceKind::ReproduceScript],
                    hint: Some("data split, seeds, compute used, and rerun command".into()),
                },
                AutoEvidenceRequest {
                    id: "command-log".into(),
                    criterion: "Training and evaluation command output".into(),
                    kinds: vec![EvidenceKind::CommandLog],
                    hint: None,
                },
            ],
        ),
        AutoGoalKind::ResearchDocument => (
            vec![
                AutoDeliverable {
                    id: "task-branch".into(),
                    kind: DeliverableKind::Branch,
                    path: None,
                    in_git: true,
                },
                AutoDeliverable {
                    id: "document".into(),
                    kind: DeliverableKind::Document,
                    path: Some("output/paper.pdf".into()),
                    in_git: true,
                },
            ],
            vec![
                AutoEvidenceRequest {
                    id: "compiled-document".into(),
                    criterion: "Compiled PDF and figure generation scripts".into(),
                    kinds: vec![EvidenceKind::Document, EvidenceKind::ReproduceScript],
                    hint: Some("include final PDF plus script that regenerates figures".into()),
                },
                AutoEvidenceRequest {
                    id: "citations".into(),
                    criterion: "Citation verification report for referenced sources".into(),
                    kinds: vec![EvidenceKind::CitationReport],
                    hint: Some("verify cited titles, authors, and links exist".into()),
                },
            ],
        ),
        AutoGoalKind::DataAnalysis => (
            vec![
                AutoDeliverable {
                    id: "task-branch".into(),
                    kind: DeliverableKind::Branch,
                    path: None,
                    in_git: true,
                },
                AutoDeliverable {
                    id: "report".into(),
                    kind: DeliverableKind::Report,
                    path: Some("results/report.md".into()),
                    in_git: true,
                },
            ],
            vec![
                AutoEvidenceRequest {
                    id: "notebook".into(),
                    criterion: "Executed notebook or reproduce script with output tables".into(),
                    kinds: vec![EvidenceKind::Notebook, EvidenceKind::ReproduceScript],
                    hint: Some("re-run from top to bottom on a clean kernel".into()),
                },
                AutoEvidenceRequest {
                    id: "charts".into(),
                    criterion: "Summary charts and key quantitative metrics".into(),
                    kinds: vec![EvidenceKind::Plot, EvidenceKind::Metrics],
                    hint: None,
                },
            ],
        ),
        AutoGoalKind::NewProject => (
            vec![AutoDeliverable {
                id: "task-branch".into(),
                kind: DeliverableKind::Branch,
                path: None,
                in_git: true,
            }],
            vec![
                AutoEvidenceRequest {
                    id: "goal".into(),
                    criterion: format!("Goal satisfied: {clean_goal}"),
                    kinds: vec![EvidenceKind::CommandLog],
                    hint: None,
                },
                AutoEvidenceRequest {
                    id: "tests".into(),
                    criterion: "Build and automated tests pass cleanly".into(),
                    kinds: vec![EvidenceKind::TestReport, EvidenceKind::CommandLog],
                    hint: Some("include build/test command and exit summary".into()),
                },
            ],
        ),
        AutoGoalKind::CodeChange | AutoGoalKind::Other => (
            vec![AutoDeliverable {
                id: "task-branch".into(),
                kind: DeliverableKind::Branch,
                path: None,
                in_git: true,
            }],
            vec![
                AutoEvidenceRequest {
                    id: "goal".into(),
                    criterion: format!("Goal satisfied: {clean_goal}"),
                    kinds: vec![EvidenceKind::CommandLog],
                    hint: None,
                },
                AutoEvidenceRequest {
                    id: "scope".into(),
                    criterion: "Diff stays scoped to the approved plan with no unrelated changes".into(),
                    kinds: vec![EvidenceKind::CommandLog],
                    hint: Some("git diff --stat summary".into()),
                },
                AutoEvidenceRequest {
                    id: "tests".into(),
                    criterion: "Build and automated tests pass cleanly".into(),
                    kinds: vec![EvidenceKind::TestReport, EvidenceKind::CommandLog],
                    hint: None,
                },
            ],
        ),
    };

    if let Some(latest) = feedback_history.last().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        evidence.push(AutoEvidenceRequest {
            id: "revision".into(),
            criterion: format!("Requested revision addressed: {latest}"),
            kinds: vec![EvidenceKind::CommandLog, EvidenceKind::Other],
            hint: None,
        });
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
            "Write requested evidence artifacts and .bridge/evidence/manifest.json for the PR".into(),
        ],
        WorkspaceSessionKind::Orchestrator => vec![
            format!("Inspect repository structure and partition work for: {clean_goal}"),
            "Delegate implementation tasks to available Bridge subagents".into(),
            "Delegate code review and targeted test verification to available Bridge subagents".into(),
            "Synthesize results, write .bridge/evidence/manifest.json, and prepare a PR".into(),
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
             ORDER BY revision DESC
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
    let mut revised = build_plan_proposal(&latest.goal, &history, next_revision, execution_mode);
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

fn format_evidence_kinds(kinds: &[EvidenceKind]) -> String {
    kinds
        .iter()
        .map(|kind| {
            serde_json::to_value(kind)
                .ok()
                .and_then(|v| v.as_str().map(ToOwned::to_owned))
                .unwrap_or_else(|| "other".into())
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// The first message of an approved run: the goal in full (the plan card only
/// carries a shortened one), the approved steps, deliverables, typed evidence
/// requests, and the `.bridge/evidence/manifest.json` contract.
pub fn run_prompt(goal: &str, proposal: &AutoPlanProposal) -> String {
    let spec = &proposal.goal_spec;
    let mut prompt = format!(
        "Carry out this approved plan end to end. I reviewed and approved it, so do not stop to ask me to confirm it. Check your own work against each evidence request and fix what you find before finishing, within the wall-clock limit of {}s.\n\nGoal ({}):\n{}\n\nPlan:\n",
        spec.resources.max_wall_clock_secs,
        spec.goal_kind.as_str(),
        goal.trim(),
    );
    for (index, step) in proposal.steps.iter().enumerate() {
        prompt.push_str(&format!("{}. {step}\n", index + 1));
    }
    if !spec.deliverables.is_empty() {
        prompt.push_str("\nDeliverables:\n");
        for item in &spec.deliverables {
            let kind = serde_json::to_value(item.kind)
                .ok()
                .and_then(|v| v.as_str().map(ToOwned::to_owned))
                .unwrap_or_else(|| "file".into());
            let path_note = item
                .path
                .as_deref()
                .map(|p| format!(" at `{p}`"))
                .unwrap_or_default();
            let git_note = if item.in_git {
                "commit to task branch"
            } else {
                "do NOT commit to git; Bridge collects by digest"
            };
            prompt.push_str(&format!("- [{}] {kind}{path_note} ({git_note})\n", item.id));
        }
    }
    prompt.push_str("\nEvidence requests (self-check and report each in .bridge/evidence/manifest.json):\n");
    for req in &spec.evidence {
        let kinds = format_evidence_kinds(&req.kinds);
        prompt.push_str(&format!("- [{}] {} (kinds: {kinds})", req.id, req.criterion));
        if let Some(hint) = req.hint.as_deref().filter(|h| !h.trim().is_empty()) {
            prompt.push_str(&format!(" | hint: {hint}"));
        }
        prompt.push('\n');
    }
    prompt.push_str(
        "\nWhen finished, write `.bridge/evidence/manifest.json` with:\n\
         {\"items\":[{\"request_id\":\"<id>\",\"kind\":\"<evidence_kind>\",\"paths\":[\"<relative/path>\"],\"summary\":\"<what you checked and observed>\",\"status\":\"passed|failed|not_run\",\"command\":\"<optional command>\"}],\"notes\":\"<optional notes for human reviewer>\"}\n\
         Use workspace-relative paths only. You may install any needed packages or tools inside the sandbox; every install is recorded automatically.",
    );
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
    if let Some(row) = latest.as_ref().filter(|row| row.status == "pending") {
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

fn publish_events(core: &Arc<BridgeCore>, events: Vec<AgentEvent>) {
    for event in events {
        core.events.publish(CoreEvent::Agent(event));
    }
    core.events.publish(CoreEvent::StateChanged);
}

/// True while a message to this chat would write or revise its plan instead
/// of reaching the provider.
fn plan_gate_open(db: &Connection, session_id: &str) -> Result<bool, BridgeError> {
    let meta = read_session_meta(db, session_id)?;
    Ok(meta.auto_mode
        && matches!(
            meta.auto_run_state.unwrap_or(AutoRunState::Planning),
            AutoRunState::Planning | AutoRunState::AwaitingPlanApproval
        ))
}

/// Core-level `submit_input` hook: intercepts Auto mode chats in `Planning` or
/// `AwaitingPlanApproval`, persists events, publishes live updates, and avoids
/// starting any adapter or mutating tool.
pub fn handle_submit_input(
    core: &Arc<BridgeCore>,
    session_id: &str,
    text: &str,
    has_attachments: bool,
) -> Result<bool, BridgeError> {
    let outcome = {
        let db = core.try_db()?;
        // The plan is built from text alone, so an image sent here would be
        // dropped without a word. Refuse it instead.
        if has_attachments && plan_gate_open(&db, session_id)? {
            return Err(BridgeError::Invalid(
                "An Auto plan is written from text. Remove the attachments, or attach them after the plan is approved.".into(),
            ));
        }
        submit_goal_or_revision(&db, session_id, text)?
    };
    match outcome {
        AutoSubmitOutcome::Handled { events, .. } => {
            publish_events(core, events);
            Ok(true)
        }
        AutoSubmitOutcome::NotAuto | AutoSubmitOutcome::Passthrough(_) => Ok(false),
    }
}

/// Approve the plan and start the run it describes.
///
/// The provider starts before the approval is recorded: a chat whose harness
/// cannot start keeps its plan pending, so the human can fix that and approve
/// again. Once the approval is recorded, the approved plan goes to the
/// provider as the first turn. If that send fails the run is marked failed
/// instead of sitting in `running` with nothing behind it.
pub fn approve_with_events(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
) -> Result<(Session, Option<AutoPlanProposal>), BridgeError> {
    let goal = {
        let db = core.try_db()?;
        approvable_plan(&db, session_id, plan_id)?.1.goal
    };
    crate::live_turn::start_chat_session(core, session_id.to_owned())?;
    let outcome = {
        let db = core.try_db()?;
        approve_plan(&db, session_id, plan_id)?
    };
    publish_events(core, outcome.events);
    let Some(proposal) = outcome.proposal else {
        return Ok((outcome.session, None));
    };
    let prompt = run_prompt(&goal, &proposal);
    if let Err(error) = crate::live_turn::submit_input(core, session_id.to_owned(), prompt) {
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
    let outcome = {
        let db = core.try_db()?;
        revise_plan_with_spec(&db, session_id, plan_id, feedback, goal_spec)?
    };
    publish_events(core, outcome.events);
    Ok((outcome.session, outcome.proposal))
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

pub fn cancel_with_events(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<(Session, Option<AutoPlanProposal>), BridgeError> {
    core.auto_runs.cancel(session_id);
    let outcome = {
        let db = core.try_db()?;
        cancel_run(&db, session_id)?
    };
    publish_events(core, outcome.events);
    Ok((outcome.session, outcome.proposal))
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
    fn cannot_jump_directly_from_planning_to_running() {
        assert!(!can_transition(AutoRunState::Planning, AutoRunState::Running));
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
        assert!(prompt.contains(".bridge/evidence/manifest.json"));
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
}
