//! Background sandbox launcher connecting `auto_run::approve_with_events` and
//! completed-chat follow-up replies (`auto_run::handle_submit_input`) to
//! [`super::runner::execute_auto_run`].
//!
//! When an isolated sandbox provider (`microsandbox` or `e2b`, or a test
//! [`AutoSandboxOverride`]) is available, approved Auto plans run unattended on
//! a tracked background thread using [`AutoRunDb::Core`] (short-lived SQLite
//! lock acquisitions, preventing recursive mutex deadlocks with
//! `session_prs::link_opened`). When no isolated provider is installed on the
//! host, callers return `None`/`false` so `auto_run` falls back cleanly to the
//! existing host-safe `live_turn` execution path.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use bridge_protocol::messages::{AutoPlanProposal, AutoRunState};
use serde_json::json;
use uuid::Uuid;

use super::credentials::{
    resolve_github_token, resolve_harness_secrets, resolve_origin_github_repo,
};
use super::delivery::{GithubRest, PushTarget};
use super::recipes::recipe_for_harness;
use super::runner::{
    execute_auto_run, AutoExecContext, AutoExecOutcome, AutoExecutor, AutoRunDb, AutoRunOutcome,
    AutoRunStatus, AutoSandboxOverride, DirectExecutor, ExecuteAutoRunParams, OwnedRemoteDelivery,
    RemoteDeliveryConfig,
};
use super::toolchain::{HttpRegistryMetadataLookup, RegistryMetadataLookup};
use crate::agent::NormalizedEvent;
use crate::auto_run::{self, AutoRunRecord};
use crate::events::CoreEvent;
use crate::factory::git_tokens::RepoSlug;
use crate::factory::sandbox::{
    ExecSpec, SandboxError, SandboxProvider, SandboxProviderKind, ScopedSecretGrant,
};
use crate::factory::sandbox_service::SandboxService;
use crate::model::Session;
use crate::runtime::BridgeCore;
use crate::{store, BridgeError};

const EVENT_EVIDENCE_COLLECTED: &str = "auto.evidence_collected";
const EVENT_RUN_COMPLETED: &str = "auto.run_completed";
const DEFAULT_FALLBACK_OWNER: &str = "local";
const DEFAULT_FALLBACK_REPO: &str = "auto-workspace";

struct PreparedLaunch {
    provider: Arc<dyn SandboxProvider>,
    executor: Arc<dyn AutoExecutor>,
    secrets: ScopedSecretGrant,
    extra_redaction_values: Vec<String>,
    delivery: Option<OwnedRemoteDelivery>,
    registry_lookup: Option<Arc<dyn RegistryMetadataLookup>>,
}

struct SessionLaunchContext {
    session_id: String,
    workspace_id: Option<String>,
    harness_id: String,
    model: Option<String>,
    local_repo: Option<PathBuf>,
    base_ref: String,
    repo_slug: RepoSlug,
}

struct BackgroundRunJob {
    core: Arc<BridgeCore>,
    run_id: String,
    ctx: SessionLaunchContext,
    goal: String,
    proposal: AutoPlanProposal,
    follow_up: Option<String>,
    resume_from: Option<AutoRunRecord>,
    prepared: PreparedLaunch,
}

/// Attempts to approve `plan_id` and launch it inside an isolated sandbox on a
/// tracked background thread.
///
/// - Returns `Ok(Some((session, proposal)))` when the sandbox path accepted the
///   approval and spawned the background run.
/// - Returns `Ok(None)` when no isolated sandbox provider is available on this
///   host, leaving the plan pending so the caller can fall back to the host
///   `live_turn` path with the host-safe `run_prompt`.
/// - Returns `Err(...)` BEFORE approving the plan when an available sandbox
///   provider cannot satisfy the plan's requested GPU or compute resources (so
///   the human can revise `goalSpec.resources` and approve again).
pub fn try_launch_approved_run(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
    goal: &str,
    proposal: &AutoPlanProposal,
) -> Result<Option<(Session, Option<AutoPlanProposal>)>, BridgeError> {
    let ctx = load_session_context(core, session_id)?;
    let Some(prepared) = resolve_launch(core, &ctx, proposal)? else {
        return Ok(None);
    };
    let outcome = {
        let db = core.try_db()?;
        auto_run::approve_plan(&db, session_id, plan_id)?
    };
    for event in outcome.events {
        core.events.publish(CoreEvent::Agent(event));
    }
    core.events.publish(CoreEvent::StateChanged);
    let Some(approved_proposal) = outcome.proposal else {
        return Ok(Some((outcome.session, None)));
    };
    let run_id = format!("auto-{}", Uuid::new_v4().simple());
    spawn_background_run(BackgroundRunJob {
        core: Arc::clone(core),
        run_id,
        ctx,
        goal: goal.to_string(),
        proposal: approved_proposal.clone(),
        follow_up: None,
        resume_from: None,
        prepared,
    })?;
    let db = core.try_db()?;
    let session = store::session(&db, session_id)?
        .ok_or_else(|| BridgeError::Invalid(format!("Session {session_id} not found")))?;
    Ok(Some((session, Some(approved_proposal))))
}

/// Attempts to resume a `Completed` Auto sandbox chat on its existing task
/// branch and `prior.head_sha` when the user sends a follow-up message.
///
/// Returns `Ok(true)` when handled on the sandbox path, or `Ok(false)` when no
/// prior sandbox run / isolated provider exists so normal input handling runs.
pub fn try_resume_completed_run(
    core: &Arc<BridgeCore>,
    session_id: &str,
    follow_up_text: &str,
) -> Result<bool, BridgeError> {
    let (prior, goal, proposal) = {
        let db = core.try_db()?;
        let Some(prior) = auto_run::latest_auto_run(&db, session_id)? else {
            return Ok(false);
        };
        let Some((goal, proposal)) = auto_run::latest_approved_plan(&db, session_id)? else {
            return Ok(false);
        };
        (prior, goal, proposal)
    };
    let ctx = load_session_context(core, session_id)?;
    let Some(prepared) = resolve_launch(core, &ctx, &proposal)? else {
        return Ok(false);
    };
    let user_event = {
        let db = core.try_db()?;
        auto_run::resume_completed_run(&db, session_id)?;
        let tx = db.unchecked_transaction()?;
        let ev = store::session_event_in_transaction(
            &tx,
            session_id,
            &NormalizedEvent {
                kind: "user.message".into(),
                item_id: None,
                role: Some("user".into()),
                status: None,
                title: None,
                text: Some(follow_up_text.to_string()),
                data: json!({ "autoMode": true, "autoResume": true, "priorRunId": prior.run_id }),
            },
            &json!({ "adapter": ctx.harness_id, "autoMode": true }),
        )?;
        tx.commit()?;
        ev
    };
    core.events.publish(CoreEvent::Agent(user_event));
    core.events.publish(CoreEvent::StateChanged);

    let run_id = format!("auto-{}", Uuid::new_v4().simple());
    spawn_background_run(BackgroundRunJob {
        core: Arc::clone(core),
        run_id,
        ctx,
        goal,
        proposal,
        follow_up: Some(follow_up_text.to_string()),
        resume_from: Some(prior),
        prepared,
    })?;
    Ok(true)
}

fn load_session_context(
    core: &Arc<BridgeCore>,
    session_id: &str,
) -> Result<SessionLaunchContext, BridgeError> {
    let (session, workspace) = {
        let db = core.try_db()?;
        let session = store::session(&db, session_id)?
            .ok_or_else(|| BridgeError::Invalid(format!("Session {session_id} not found")))?;
        let workspace = match session.workspace_id.as_deref() {
            Some(ws_id) => store::workspace(&db, ws_id)?,
            None => None,
        };
        (session, workspace)
    };
    let local_repo = workspace
        .as_ref()
        .and_then(|ws| ws.path.as_deref())
        .map(PathBuf::from)
        .filter(|path| path.join(".git").exists());
    let origin = local_repo
        .as_deref()
        .and_then(resolve_origin_github_repo);
    let base_ref = origin
        .as_ref()
        .map(|o| o.base_branch.clone())
        .or_else(|| workspace.as_ref().and_then(|ws| ws.branch.clone()))
        .unwrap_or_else(|| "main".to_string());
    let repo_slug = match origin {
        Some(o) => o.slug,
        None => RepoSlug::parse(&format!("{DEFAULT_FALLBACK_OWNER}/{DEFAULT_FALLBACK_REPO}"))
            .map_err(|err| BridgeError::Invalid(format!("invalid fallback repo slug: {err}")))?,
    };
    Ok(SessionLaunchContext {
        session_id: session.id,
        workspace_id: session.workspace_id,
        harness_id: session.harness.id().into_owned(),
        model: session.model,
        local_repo,
        base_ref,
        repo_slug,
    })
}

fn resolve_launch(
    core: &Arc<BridgeCore>,
    ctx: &SessionLaunchContext,
    proposal: &AutoPlanProposal,
) -> Result<Option<PreparedLaunch>, BridgeError> {
    if let Some(override_cfg) = core.auto_runs.sandbox_override() {
        return Ok(Some(prepared_from_override(&override_cfg)));
    }
    if recipe_for_harness(&ctx.harness_id, ctx.model.as_deref()).is_none() {
        return Ok(None);
    }
    let service = Arc::clone(core.factory_sandboxes.get_or_init(|| {
        Arc::new(SandboxService::for_host(&core.database_path, &core.worktrees))
    }));
    let kind = match service.select_for_auto_with_resources(Some(&proposal.goal_spec.resources), None) {
        Ok(kind) => kind,
        Err(SandboxError::Unavailable { .. }) => return Ok(None),
        Err(err) if matches!(err.code(), "sandbox.gpu_unavailable" | "sandbox.resources_unavailable") => {
            return Err(BridgeError::Invalid(err.to_string()));
        }
        Err(_) => return Ok(None),
    };
    // Only isolated VM providers (microsandbox, e2b) take over the background
    // Auto runner; local worktree falls back to normal host execution.
    if !matches!(kind, SandboxProviderKind::Microsandbox | SandboxProviderKind::E2b) {
        return Ok(None);
    }
    let Ok(provider) = service.provider_owned(kind) else {
        return Ok(None);
    };

    let resolved_secrets = resolve_harness_secrets(&ctx.harness_id);
    let executor: Arc<dyn AutoExecutor> = match resolved_secrets.codex_vm_auth_json {
        Some(auth_json) => Arc::new(CodexAuthSeederExecutor { auth_json }),
        None => Arc::new(DirectExecutor::new()),
    };
    let delivery = build_prod_delivery(ctx);
    let registry_lookup = HttpRegistryMetadataLookup::new()
        .map(|lookup| Arc::new(lookup) as Arc<dyn RegistryMetadataLookup>);

    Ok(Some(PreparedLaunch {
        provider,
        executor,
        secrets: resolved_secrets.grant,
        extra_redaction_values: resolved_secrets.extra_redaction_values,
        delivery,
        registry_lookup,
    }))
}

fn prepared_from_override(cfg: &AutoSandboxOverride) -> PreparedLaunch {
    let delivery = cfg.delivery.as_ref().map(|d| OwnedRemoteDelivery {
        slug: d.slug.clone(),
        base_branch: d.base_branch.clone(),
        token: d.token.clone(),
        target: d.target.clone(),
        pulls: Arc::clone(&d.pulls),
        allow_workflow_changes: d.allow_workflow_changes,
    });
    PreparedLaunch {
        provider: Arc::clone(&cfg.provider),
        executor: Arc::clone(&cfg.executor),
        secrets: cfg.secrets.clone(),
        extra_redaction_values: Vec::new(),
        delivery,
        registry_lookup: cfg.registry_lookup.clone(),
    }
}

fn build_prod_delivery(ctx: &SessionLaunchContext) -> Option<OwnedRemoteDelivery> {
    let repo_path = ctx.local_repo.as_deref()?;
    let origin = resolve_origin_github_repo(repo_path)?;
    let token = resolve_github_token()?;
    let pulls = GithubRest::new().ok()?;
    let target = PushTarget::github(&origin.slug);
    Some(OwnedRemoteDelivery {
        slug: origin.slug,
        base_branch: origin.base_branch,
        token,
        target,
        pulls: Arc::new(pulls),
        allow_workflow_changes: false,
    })
}

fn spawn_background_run(job: BackgroundRunJob) -> Result<(), BridgeError> {
    let task_guard = job.core.auto_runs.begin_task(&job.ctx.session_id);
    let thread_name = format!(
        "bridge-auto-{}",
        &job.run_id[..job.run_id.len().min(16)]
    );
    let core_for_err = Arc::clone(&job.core);
    let session_for_err = job.ctx.session_id.clone();
    std::thread::Builder::new()
        .name(thread_name)
        .spawn(move || {
            let _task_guard = task_guard;
            run_background_job(job);
        })
        .map_err(|error| {
            if let Ok(db) = core_for_err.try_db() {
                auto_run::transition_state(&db, &session_for_err, AutoRunState::Failed).ok();
            }
            core_for_err.events.publish(CoreEvent::StateChanged);
            BridgeError::Invalid(format!("Failed to start Auto sandbox run thread: {error}"))
        })?;
    Ok(())
}

fn run_background_job(job: BackgroundRunJob) {
    let data_dir = job
        .core
        .database_path
        .parent()
        .map_or_else(|| PathBuf::from("."), Path::to_path_buf);
    let workspace_root = data_dir.join("auto-workspaces");
    let delivery_cfg = job.prepared.delivery.as_ref().map(|d| RemoteDeliveryConfig {
        slug: d.slug.clone(),
        base_branch: d.base_branch.clone(),
        token: d.token.as_str(),
        target: d.target.clone(),
        pulls: d.pulls.as_ref(),
        allow_workflow_changes: d.allow_workflow_changes,
        bridge_core: Some(&job.core),
        workspace_id: job.ctx.workspace_id.as_deref(),
    });
    let params = ExecuteAutoRunParams {
        registry: Arc::clone(&job.core.auto_runs),
        provider: Arc::clone(&job.prepared.provider),
        executor: job.prepared.executor.as_ref(),
        session_id: &job.ctx.session_id,
        run_id: &job.run_id,
        owner_id: DEFAULT_FALLBACK_OWNER,
        harness_id: &job.ctx.harness_id,
        model: job.ctx.model.as_deref(),
        goal_title: &job.goal,
        steps: &job.proposal.steps,
        goal_spec: &job.proposal.goal_spec,
        follow_up_instruction: job.follow_up.as_deref(),
        local_repo: job.ctx.local_repo.clone(),
        workspace_root: &workspace_root,
        data_dir: &data_dir,
        base_ref: &job.ctx.base_ref,
        repo_slug: job.ctx.repo_slug.clone(),
        secrets: job.prepared.secrets.clone(),
        extra_redaction_values: job.prepared.extra_redaction_values.clone(),
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: job.prepared.registry_lookup.as_deref(),
        resume_from: job.resume_from.as_ref(),
        db: Some(AutoRunDb::Core(&job.core)),
        delivery: delivery_cfg,
    };

    match execute_auto_run(params) {
        Ok(outcome) => settle_completed_job(&job.core, &job.ctx.harness_id, &outcome),
        Err(error) => settle_failed_job(&job.core, &job.ctx, &job.run_id, &error.to_string()),
    }
}

fn settle_completed_job(core: &Arc<BridgeCore>, harness_id: &str, outcome: &AutoRunOutcome) {
    let target_state = match outcome.status {
        AutoRunStatus::Completed => Some(AutoRunState::Completed),
        AutoRunStatus::TimedOut | AutoRunStatus::Failed => Some(AutoRunState::Failed),
        AutoRunStatus::Cancelled => None,
    };
    let mut published = Vec::new();
    if let Ok(db) = core.try_db() {
        if let Some(ev_payload) = &outcome.events.evidence_collected {
            if let Ok(tx) = db.unchecked_transaction() {
                if let Ok(ev) = store::session_event_in_transaction(
                    &tx,
                    &outcome.session_id,
                    &NormalizedEvent {
                        kind: EVENT_EVIDENCE_COLLECTED.into(),
                        item_id: Some(format!("auto-evidence:{}", outcome.run_id)),
                        role: Some("system".into()),
                        status: Some("recorded".into()),
                        title: Some("Auto sandbox evidence collected".into()),
                        text: None,
                        data: ev_payload.clone(),
                    },
                    &json!({ "adapter": harness_id, "autoMode": true }),
                ) {
                    if tx.commit().is_ok() {
                        published.push(ev);
                    }
                }
            }
        }
        if let Ok(tx) = db.unchecked_transaction() {
            if let Ok(ev) = store::session_event_in_transaction(
                &tx,
                &outcome.session_id,
                &NormalizedEvent {
                    kind: EVENT_RUN_COMPLETED.into(),
                    item_id: Some(format!("auto-run:{}", outcome.run_id)),
                    role: Some("system".into()),
                    status: Some(outcome.status.as_str().into()),
                    title: Some(format!("Auto run {}", outcome.status.as_str())),
                    text: outcome
                        .delivered_pr
                        .as_ref()
                        .map(|pr| format!("Opened draft PR #{}: {}", pr.number, pr.url)),
                    data: outcome.events.run_completed.clone(),
                },
                &json!({ "adapter": harness_id, "autoMode": true }),
            ) {
                if tx.commit().is_ok() {
                    published.push(ev);
                }
            }
        }
        if let Some(next) = target_state {
            auto_run::transition_state(&db, &outcome.session_id, next).ok();
        }
    }
    for ev in published {
        core.events.publish(CoreEvent::Agent(ev));
    }
    core.events.publish(CoreEvent::StateChanged);
}

fn settle_failed_job(
    core: &Arc<BridgeCore>,
    ctx: &SessionLaunchContext,
    run_id: &str,
    message: &str,
) {
    let mut published = None;
    if let Ok(db) = core.try_db() {
        if let Ok(tx) = db.unchecked_transaction() {
            if let Ok(ev) = store::session_event_in_transaction(
                &tx,
                &ctx.session_id,
                &NormalizedEvent {
                    kind: EVENT_RUN_COMPLETED.into(),
                    item_id: Some(format!("auto-run:{run_id}")),
                    role: Some("system".into()),
                    status: Some(AutoRunStatus::Failed.as_str().into()),
                    title: Some("Auto run failed".into()),
                    text: Some(message.to_string()),
                    data: json!({
                        "type": EVENT_RUN_COMPLETED,
                        "sessionId": ctx.session_id,
                        "runId": run_id,
                        "status": AutoRunStatus::Failed.as_str(),
                        "lastMessage": message,
                    }),
                },
                &json!({ "adapter": ctx.harness_id, "autoMode": true }),
            ) {
                if tx.commit().is_ok() {
                    published = Some(ev);
                }
            }
        }
        auto_run::transition_state(&db, &ctx.session_id, AutoRunState::Failed).ok();
    }
    if let Some(ev) = published {
        core.events.publish(CoreEvent::Agent(ev));
    }
    core.events.publish(CoreEvent::StateChanged);
}

/// Writes the placeholder-only `~/.codex/auth.json` inside the sandbox before
/// running [`DirectExecutor`] for Codex ChatGPT OAuth sessions.
struct CodexAuthSeederExecutor {
    auth_json: String,
}

impl AutoExecutor for CodexAuthSeederExecutor {
    fn mode(&self) -> bridge_protocol::messages::WorkspaceSessionKind {
        bridge_protocol::messages::WorkspaceSessionKind::Direct
    }

    fn execute(&self, ctx: &mut AutoExecContext<'_>) -> Result<AutoExecOutcome, SandboxError> {
        let b64 = STANDARD.encode(self.auth_json.as_bytes());
        let seed_cmd = format!(
            "mkdir -p \"$HOME/.codex\" && printf '%s' '{b64}' | base64 -d > \"$HOME/.codex/auth.json\" && chmod 600 \"$HOME/.codex/auth.json\""
        );
        ctx.run_command(ExecSpec {
            argv: vec!["sh".into(), "-lc".into(), seed_cmd],
            env: BTreeMap::new(),
            workdir: None,
            timeout: Duration::from_secs(15),
        })?;
        DirectExecutor::new().execute(ctx)
    }
}
