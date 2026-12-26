//! Auto runs a person starts from the plan card, in a closed sandbox.
//!
//! Approving with a sandbox setup starts [`execute_acquired_run`] on its own
//! thread. From then on the chat belongs to its sandbox: a reply starts the
//! next sandbox on the same branch, and no agent of the chat gets write
//! access on this computer again. [`crate::auto_run::works_in_sandbox`] is
//! what the launch code asks.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use bridge_protocol::messages::{AutoPlanProposal, AutoResourceRequest, AutoSandboxOffer, AutoSandboxSetup};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::closed::ClosedRun;
use super::delivery::{GithubPulls, GithubRest, PushTarget};
use super::host_delivery::{default_base_branch, git_stdout};
use super::repo_install::{self, Commit};
use super::runner::{
    execute_acquired_run, preflight_provider_resources, AutoExecutor, AutoRunGuard, AutoRunOutcome, AutoRunStatus, DirectExecutor,
    ExecuteAutoRunParams, RemoteDeliveryConfig, RunStage,
};
use crate::auto_run::{self, AutoRunRecord, RepoSetup, SandboxFacts, SandboxRunEnd, TurnOutcome};
use crate::factory::agent_gateway::ModelRoute;
use crate::factory::egress::EgressPolicy;
use crate::factory::egress_proxy::EgressProxy;
use crate::factory::git_tokens::RepoSlug;
use crate::factory::sandbox::{SandboxError, SandboxProvider, ScopedSecretGrant};
use crate::factory::sandbox_service::SandboxService;
use crate::model::Session;
use crate::runtime::BridgeCore;
use crate::BridgeError;

const MAX_SITES: usize = 100;
const MAX_INSTALL: usize = 20;
const MAX_LINE_CHARS: usize = 2_000;
/// The agent's last message, as shown in the chat.
const MAX_MESSAGE_CHARS: usize = 20_000;
const CRASHED: &str = "Bridge could not finish this run because of an internal error.";

/// Where a pull request goes, with this computer's GitHub login.
pub struct GithubDestination {
    pub slug: RepoSlug,
    pub token: Zeroizing<String>,
    pub target: PushTarget,
    pub pulls: Box<dyn GithubPulls>,
}

/// What a run uses of this computer.
pub trait RunHost: Send + Sync {
    fn provider(&self) -> Arc<dyn SandboxProvider>;
    fn doors(&self) -> Result<Arc<EgressProxy>, SandboxError>;
    fn model(&self, core: &Arc<BridgeCore>) -> Result<ModelRoute, BridgeError>;
    /// `None` when the repository is not on GitHub or nobody is signed in.
    fn github(&self, core: &Arc<BridgeCore>, repo: &Path) -> Option<GithubDestination>;
    fn executor(&self) -> Box<dyn AutoExecutor>;
}

struct ThisComputer(Arc<SandboxService>);

impl RunHost for ThisComputer {
    fn provider(&self) -> Arc<dyn SandboxProvider> {
        self.0.microsandbox().clone()
    }

    fn doors(&self) -> Result<Arc<EgressProxy>, SandboxError> {
        self.0.door_proxy()
    }

    fn model(&self, core: &Arc<BridgeCore>) -> Result<ModelRoute, BridgeError> {
        super::claude_login::host_model(core)
    }

    fn github(&self, core: &Arc<BridgeCore>, repo: &Path) -> Option<GithubDestination> {
        let found = core.github_surface.resolve_repository(repo).ok().filter(|found| found.host == "github.com")?;
        let slug = RepoSlug::parse(&format!("{}/{}", found.owner, found.name)).ok()?;
        let token = Zeroizing::new(crate::worker_sandbox::github_cli_token()?);
        let target = PushTarget::github(&slug);
        Some(GithubDestination { slug, token, target, pulls: Box::new(GithubRest::new().ok()?) })
    }

    fn executor(&self) -> Box<dyn AutoExecutor> {
        Box::new(DirectExecutor::new())
    }
}

fn host(core: &Arc<BridgeCore>) -> Arc<dyn RunHost> {
    core.auto_runs.host(|| Arc::new(ThisComputer(crate::factory::sandboxes(core).clone())))
}

/// How a chat's sandboxes are made, kept for its replies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxChat {
    pub setup: AutoSandboxSetup,
    pub repo: PathBuf,
    /// The commit the first sandbox started from.
    pub base: String,
}

/// A run that nothing stands in the way of.
struct Ready {
    host: Arc<dyn RunHost>,
    chat: SandboxChat,
    install_network: EgressPolicy,
    model: ModelRoute,
    model_name: Option<String>,
    workspace_id: Option<String>,
}

struct Job {
    session_id: String,
    run_id: String,
    guard: AutoRunGuard,
    ready: Ready,
    goal: String,
    proposal: AutoPlanProposal,
    reply: Option<String>,
    resume_from: Option<AutoRunRecord>,
}

fn invalid(message: impl Into<String>) -> BridgeError {
    BridgeError::Invalid(message.into())
}

fn refused(error: SandboxError) -> BridgeError {
    invalid(error.to_string())
}

fn check_setup(setup: &AutoSandboxSetup) -> Result<EgressPolicy, BridgeError> {
    if setup.sites.len() > MAX_SITES || setup.install.len() > MAX_INSTALL {
        return Err(invalid(format!("A sandbox takes at most {MAX_SITES} sites and {MAX_INSTALL} install commands.")));
    }
    if setup.install.iter().any(|command| command.trim().is_empty() || command.chars().count() > MAX_LINE_CHARS) {
        return Err(invalid(format!("An install command is empty or longer than {MAX_LINE_CHARS} characters.")));
    }
    EgressPolicy::parse(&setup.sites, &[]).map_err(|error| invalid(error.to_string()))
}

/// The repository around `folder`, and its current commit.
fn repository(folder: &Path) -> Result<(PathBuf, String), BridgeError> {
    let root = git_stdout(folder, &["rev-parse", "--show-toplevel"])
        .ok_or_else(|| invalid("A closed sandbox needs a Git repository, and this chat's folder is not in one. Choose This Mac."))?;
    let commit = git_stdout(folder, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
        .ok_or_else(|| invalid("This repository has no commit yet. Commit something first: the sandbox starts from a commit."))?;
    Ok((root.into(), commit))
}

fn uncommitted_files(repo: &Path) -> usize {
    git_stdout(repo, &["status", "--porcelain", "--untracked-files=all"]).map_or(0, |text| text.lines().count())
}

/// The repository around the chat's folder, and its current commit.
fn chat_repository(core: &Arc<BridgeCore>, session_id: &str) -> Result<(PathBuf, String), BridgeError> {
    let folder = core
        .session_workspace_root(session_id)
        .ok_or_else(|| invalid("A closed sandbox needs a repository, and this chat has no folder. Choose This Mac."))?;
    repository(&folder)
}

/// Names a repository the same from each of its worktrees.
pub(super) fn repo_key(repo: &Path) -> String {
    git_stdout(repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).unwrap_or_else(|| repo.to_string_lossy().into_owned())
}

/// Whether this computer can run this chat in a closed sandbox. Slow: asks
/// `msb` and maybe Claude Code. Holds no lock.
fn can_run(core: &Arc<BridgeCore>, session_id: &str, resources: &AutoResourceRequest) -> Result<(Arc<dyn RunHost>, ModelRoute, SandboxFacts), BridgeError> {
    let facts = {
        let db = core.try_db()?;
        auto_run::sandbox_facts(&db, session_id)?
    };
    if facts.harness != "claude" {
        return Err(invalid("Only Claude Code can work in a closed sandbox for now. Choose This Mac."));
    }
    if crate::provider_accounts::normalize_choice(&facts.harness, facts.account.as_deref()).is_some() {
        return Err(invalid("A closed sandbox uses this computer's main Claude login, and this chat uses another account. Choose This Mac."));
    }
    let host = host(core);
    preflight_provider_resources(host.provider().as_ref(), resources).map_err(refused)?;
    let model = host.model(core)?;
    Ok((host, model, facts))
}

/// Checks everything that can be known before a sandbox exists.
fn ready(core: &Arc<BridgeCore>, session_id: &str, proposal: &AutoPlanProposal, chat: SandboxChat) -> Result<Ready, BridgeError> {
    let install_network = check_setup(&chat.setup)?;
    let (host, model, facts) = can_run(core, session_id, &proposal.goal_spec.resources)?;
    Ok(Ready { host, chat, install_network, model, model_name: facts.model, workspace_id: facts.workspace_id })
}

fn new_run_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

/// What the plan card shows about running this plan in a closed sandbox.
pub fn offer(core: &Arc<BridgeCore>, session_id: &str, plan_id: &str) -> Result<AutoSandboxOffer, BridgeError> {
    let (_, proposal) = {
        let db = core.try_db()?;
        auto_run::plan_to_approve(&db, session_id, plan_id)?
    };
    let (repo, base) = match chat_repository(core, session_id) {
        Ok(found) => found,
        Err(reason) => return Ok(AutoSandboxOffer { unavailable: Some(reason.to_string()), ..Default::default() }),
    };
    let unavailable = can_run(core, session_id, &proposal.goal_spec.resources).err().map(|reason| reason.to_string());
    let key = repo_key(&repo);
    let remembered = {
        let db = core.try_db()?;
        auto_run::remembered_repo_setup(&db, &key)?
    };
    Ok(AutoSandboxOffer {
        unavailable,
        remembered: remembered.is_some(),
        setup: remembered.unwrap_or_else(|| repo_install::propose(&Commit { repo: &repo, commit: &base })),
        uncommitted_files: u32::try_from(uncommitted_files(&repo)).unwrap_or(u32::MAX),
    })
}

/// Approves the pending plan and starts its sandbox. Anything that stands in
/// the way is an error, and then the plan is still pending.
pub fn approve(
    core: &Arc<BridgeCore>,
    session_id: &str,
    plan_id: &str,
    setup: AutoSandboxSetup,
) -> Result<(Session, Option<AutoPlanProposal>), BridgeError> {
    let (goal, proposal) = {
        let db = core.try_db()?;
        auto_run::plan_to_approve(&db, session_id, plan_id)?
    };
    let (repo, base) = chat_repository(core, session_id)?;
    let left_out = uncommitted_files(&repo);
    let changed = setup != repo_install::propose(&Commit { repo: &repo, commit: &base });
    let remember = RepoSetup { repo: repo_key(&repo), changed };
    let chat = SandboxChat { setup, repo, base };
    let ready = ready(core, session_id, &proposal, chat)?;
    let run_id = new_run_id();
    // Taken before the plan is approved: a cancel from now on ends the run.
    let guard = core.auto_runs.acquire(session_id, run_id.as_str()).map_err(refused)?;
    let outcome = {
        let db = core.try_db()?;
        auto_run::approve_for_sandbox(&db, session_id, plan_id, &ready.chat, left_out, &remember)?
    };
    auto_run::publish_events(core, outcome.events);
    start(core, Job { session_id: session_id.into(), run_id, guard, ready, goal, proposal, reply: None, resume_from: None });
    Ok((outcome.session, outcome.proposal))
}

/// Takes a message of a chat that works in a sandbox. `false` when it is not
/// such a chat, and only then may the message reach an agent on the host.
pub fn take_message(core: &Arc<BridgeCore>, session_id: &str, text: &str, has_attachments: bool) -> Result<bool, BridgeError> {
    let (chat, state, plan, earlier) = {
        let db = core.try_db()?;
        let Some(chat) = auto_run::sandbox_chat(&db, session_id)? else { return Ok(false) };
        let state = auto_run::run_state(&db, session_id)?;
        (chat, state, auto_run::approved_plan(&db, session_id)?, auto_run::latest_auto_run(&db, session_id)?)
    };
    if has_attachments {
        return Err(invalid("Images cannot go into a closed sandbox yet. Describe what you need in text."));
    }
    if !auto_run::is_terminal(state) || core.auto_runs.is_active(session_id) {
        return Err(invalid("The agent is still working in its sandbox. Send this when it is done, or cancel the run first."));
    }
    let (goal, proposal) = plan.ok_or_else(|| invalid("This chat has no approved plan to continue."))?;
    let ready = ready(core, session_id, &proposal, chat)?;
    let run_id = new_run_id();
    let guard = core.auto_runs.acquire(session_id, run_id.as_str()).map_err(refused)?;
    let event = {
        let db = core.try_db()?;
        auto_run::continue_in_sandbox(&db, session_id, text)?
    };
    auto_run::publish_events(core, vec![event]);
    let resume_from = earlier.filter(|record| record.head_sha.is_some());
    start(core, Job { session_id: session_id.into(), run_id, guard, ready, goal, proposal, reply: Some(text.trim().into()), resume_from });
    Ok(true)
}

fn start(core: &Arc<BridgeCore>, job: Job) {
    core.sleep_guard.acquire(&job.session_id);
    let core = core.clone();
    std::thread::spawn(move || {
        let result = catch_unwind(AssertUnwindSafe(|| run(&core, &job))).unwrap_or_else(|_| Err(SandboxError::Runtime(CRASHED.into())));
        let events = settle(&core, &job, result);
        core.sleep_guard.release(&job.session_id);
        // The chat takes a reply again before anyone hears that it is done.
        drop(job);
        auto_run::publish_events(&core, events);
    });
}

fn run(core: &Arc<BridgeCore>, job: &Job) -> Result<AutoRunOutcome, SandboxError> {
    let Ready { host, chat, .. } = &job.ready;
    let doors = host.doors()?;
    let github = host.github(core, &chat.repo);
    let tell = |stage: RunStage| {
        let recorded = core.try_db().and_then(|db| auto_run::record_run_stage(&db, &job.session_id, &job.run_id, &job.proposal.plan_id, stage));
        if let Ok(event) = recorded {
            auto_run::publish_events(core, vec![event]);
        }
    };
    let slug = match &github {
        Some(github) => github.slug.clone(),
        None => RepoSlug::parse("local/repository").map_err(|error| SandboxError::Runtime(error.to_string()))?,
    };
    let data_dir = core.database_path.parent().unwrap_or(Path::new("."));
    execute_acquired_run(
        ExecuteAutoRunParams {
            registry: core.auto_runs.clone(),
            provider: host.provider(),
            executor: host.executor().as_ref(),
            session_id: &job.session_id,
            run_id: &job.run_id,
            owner_id: "local",
            harness_id: "claude",
            model: job.ready.model_name.as_deref(),
            goal_title: &job.goal,
            steps: &job.proposal.steps,
            goal_spec: &job.proposal.goal_spec,
            follow_up_instruction: job.reply.as_deref(),
            local_repo: Some(chat.repo.clone()),
            workspace_root: &core.worktrees,
            data_dir,
            base_ref: &chat.base,
            repo_slug: slug,
            secrets: ScopedSecretGrant::default(),
            extra_redaction_values: Vec::new(),
            export_max_bytes: 0,
            pinned_base_image: None,
            registry_lookup: None,
            resume_from: job.resume_from.as_ref(),
            // A run takes minutes, and this is Bridge's one writer.
            db: None,
            delivery: github.as_ref().map(|github| RemoteDeliveryConfig {
                slug: github.slug.clone(),
                base_branch: default_base_branch(&chat.repo),
                token: github.token.as_str(),
                target: github.target.clone(),
                pulls: github.pulls.as_ref(),
                allow_workflow_changes: false,
                bridge_core: Some(core),
                workspace_id: job.ready.workspace_id.as_deref(),
            }),
            closed: Some(ClosedRun {
                install_network: job.ready.install_network.clone(),
                install: &chat.setup.install,
                go_hosts: Vec::new(),
                model: job.ready.model.clone(),
                proxy: doors.as_ref(),
            }),
            on_stage: Some(&tell),
        },
        &job.guard,
    )
}

fn settle(core: &Arc<BridgeCore>, job: &Job, result: Result<AutoRunOutcome, SandboxError>) -> Vec<crate::model::AgentEvent> {
    let settled = core.try_db().and_then(|db| {
        if let Ok(outcome) = &result {
            auto_run::upsert_auto_run(&db, &outcome.record)?;
        }
        auto_run::settle_sandbox_run(&db, &job.session_id, &end_of(job, result))
    });
    settled.unwrap_or_else(|error| {
        eprintln!("[auto] could not settle the sandbox run of {}: {error}", job.session_id);
        Vec::new()
    })
}

fn end_of(job: &Job, result: Result<AutoRunOutcome, SandboxError>) -> SandboxRunEnd {
    let mut data = json!({ "runId": job.run_id, "source": "sandbox" });
    let outcome = match result {
        Ok(outcome) => outcome,
        Err(error) => return SandboxRunEnd { outcome: TurnOutcome::Failed, status: "failed", data, error: Some(error.to_string()), message: None },
    };
    if let (Value::Object(all), Value::Object(of_run)) = (&mut data, outcome.events.run_completed) {
        // The event has its own session and kind.
        all.extend(of_run.into_iter().filter(|(name, _)| !matches!(name.as_str(), "type" | "sessionId")));
    }
    let commits = outcome.exported.as_ref().map_or(0, |exported| exported.commits);
    data["commitsAhead"] = json!(commits);
    let last_line = data["lastMessage"].as_str().unwrap_or("it gave no reason").to_string();
    let (end, error) = match outcome.status {
        AutoRunStatus::Completed => (TurnOutcome::Completed, None),
        AutoRunStatus::Failed => (TurnOutcome::Failed, Some(format!("The agent stopped with an error: {last_line}"))),
        AutoRunStatus::TimedOut => {
            let limit = Duration::from_secs(job.proposal.goal_spec.resources.max_wall_clock_secs);
            (TurnOutcome::Failed, Some(format!("The run used all of its {} minutes. {}", limit.as_secs().div_ceil(60), kept(commits))))
        }
        // A person's cancel is recorded before the run learns of it. This one
        // came from a Bridge that quits.
        AutoRunStatus::Cancelled => (TurnOutcome::Failed, Some(auto_run::INTERRUPTED_AT_CLOSE.into())),
    };
    let said = outcome.exec.stdout.trim();
    let message = (outcome.exec.exit_code == Some(0) && !said.is_empty()).then(|| said.chars().take(MAX_MESSAGE_CHARS).collect());
    SandboxRunEnd { outcome: end, status: outcome.status.as_str(), data, error, message }
}

fn kept(commits: u32) -> &'static str {
    if commits > 0 { "What it committed is on its branch." } else { "It had not committed anything." }
}

/// The setup this chat was approved with, as stored.
pub fn parse_chat(stored: &str) -> Result<SandboxChat, BridgeError> {
    serde_json::from_str(stored).map_err(|error| invalid(format!("This chat's sandbox setup cannot be read: {error}")))
}
