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
pub use bridge_protocol::messages::{AutoPlanProposal, AutoRunState};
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
    Ok(has_table)
}

/// Install the Auto mode columns on `sessions` and the `auto_plan_proposals`
/// table. Read-only when already present so concurrent openers never contend
/// on a write lock.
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
            execution_mode TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_auto_plan_proposals_session
            ON auto_plan_proposals(session_id, revision DESC);",
    )?;
    transaction.commit()?;
    Ok(())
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

    let mut verification_checklist = vec![
        format!("Goal satisfied: {clean_goal}"),
        "Diff stays scoped to the approved plan with no unrelated changes".into(),
        "Build and automated tests pass cleanly".into(),
    ];
    if let Some(latest) = feedback_history.last().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        verification_checklist.push(format!("Requested revision addressed: {latest}"));
    }

    AutoPlanProposal {
        plan_id: Uuid::new_v4().to_string(),
        summary,
        steps,
        verification_checklist,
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
    let row: Option<(String, i64, String, Option<String>, String, String, String, String, String)> =
        db.query_row(
            "SELECT plan_id, revision, goal, feedback, summary, steps_json, verification_checklist_json, execution_mode, status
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
        execution_mode,
        status,
    )) = row
    else {
        return Ok(None);
    };
    let steps: Vec<String> = serde_json::from_str(&steps_json).unwrap_or_default();
    let verification_checklist: Vec<String> =
        serde_json::from_str(&checklist_json).unwrap_or_default();
    Ok(Some(StoredProposal {
        proposal: AutoPlanProposal {
            plan_id,
            summary,
            steps,
            verification_checklist,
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
    let checklist_json = serde_json::to_string(&proposal.verification_checklist)
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    tx.execute(
        "INSERT INTO auto_plan_proposals(
            plan_id, session_id, revision, goal, feedback, summary,
            steps_json, verification_checklist_json, execution_mode, status,
            created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
        params![
            proposal.plan_id,
            session_id,
            i64::from(proposal.revision),
            goal,
            feedback,
            proposal.summary,
            steps_json,
            checklist_json,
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
        "verificationChecklist": proposal.verification_checklist,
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
    let trimmed = feedback.trim();
    if trimmed.is_empty() {
        return Err(BridgeError::Invalid(
            "Revision feedback cannot be empty".into(),
        ));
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
    history.push(trimmed.to_owned());
    let next_revision = latest.proposal.revision.saturating_add(1);
    let execution_mode = execution_mode_from_kind(&meta.kind);
    let revised = build_plan_proposal(&latest.goal, &history, next_revision, execution_mode);
    let now = Utc::now().to_rfc3339();

    let tx = db.unchecked_transaction()?;
    tx.execute(
        "UPDATE auto_plan_proposals SET status='superseded', updated_at=?2 WHERE plan_id=?1",
        params![latest.proposal.plan_id, now],
    )?;
    // Walk explicitly through Planning before re-entering AwaitingPlanApproval.
    set_session_state(&tx, session_id, AutoRunState::Planning, Some(false))?;
    let user_event = record_user_message(&tx, session_id, &meta.harness, trimmed)?;
    insert_proposal(
        &tx,
        session_id,
        &latest.goal,
        Some(trimmed),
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
    let plan_event = record_plan_proposed_event(
        &tx,
        session_id,
        &meta.harness,
        &revised,
        Some(&latest.proposal.plan_id),
        Some(trimmed),
    )?;
    let _ = latest.feedback;
    let session = load_session_required(&tx, session_id)?;
    tx.commit()?;
    Ok(AutoActionOutcome {
        session,
        proposal: Some(revised),
        events: vec![user_event, plan_event],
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

/// The first message of an approved run: the goal in full (the plan card only
/// carries a shortened one), then the plan and checklist the human approved.
pub fn run_prompt(goal: &str, proposal: &AutoPlanProposal) -> String {
    let mut prompt = format!(
        "Carry out this approved plan end to end. I reviewed and approved it, so do not stop to ask me to confirm it.\n\nGoal:\n{}\n\nPlan:\n",
        goal.trim(),
    );
    for (index, step) in proposal.steps.iter().enumerate() {
        prompt.push_str(&format!("{}. {step}\n", index + 1));
    }
    prompt.push_str("\nVerification checklist:\n");
    for check in &proposal.verification_checklist {
        prompt.push_str(&format!("- {check}\n"));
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
                "verificationChecklist": latest.proposal.verification_checklist,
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
    let outcome = {
        let db = core.try_db()?;
        revise_plan(&db, session_id, plan_id, feedback)?
    };
    publish_events(core, outcome.events);
    Ok((outcome.session, outcome.proposal))
}

pub fn cancel_with_events(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<(Session, Option<AutoPlanProposal>), BridgeError> {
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
        assert!(!proposal.verification_checklist.is_empty());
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
        for check in &proposal.verification_checklist {
            assert!(prompt.contains(check.as_str()));
        }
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
}
