//! Keeping task branches current when what they sit on moves.
//!
//! When a parent's pull request merges, every task stacked on it is
//! retargeted to the run's base branch. When a base branch or a parent's
//! branch gets a new head, every open task on it is marked for a rebase. The
//! integrator then rebases each marked task in a fresh sandbox with
//! `git rebase --onto <target> <old base>`, which replays only the task's own
//! commits, so a squash-merged parent does not conflict with itself. A
//! conflict goes to a [`ConflictResolver`] (a `rebaseConflict` model turn
//! through the budget gate) at most [`MAX_CONFLICT_ATTEMPTS`] times, then to
//! a person. A rebased head is pushed with `--force-with-lease`, so a push
//! that raced it fails instead of clobbering, and is verified again.

use std::ops::Deref;
use std::sync::Arc;
use std::time::Duration;

use bridge_protocol::messages::{FactoryIntegrationState, FactoryLogStream, FactoryRun, FactoryTask, FactoryWorkStage};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection};
use serde_json::json;

use super::budget::{self, Rates, TurnPermit, TurnRequest, TurnUsage};
use super::git_tokens::RepoSlug;
use super::machine::{self, Actor, TaskState};
use super::sandbox::{ExecOutput, ExecSpec, SandboxError, SandboxHandle, SandboxProvider};
use super::store::{self, AuditEvent, Caller, FactoryError, NewDecision, OwnerScope, RunRecord};

/// Conflict-resolution turns one rebase may use before a person decides.
pub const MAX_CONFLICT_ATTEMPTS: u32 = 3;
pub const CARD_REBASE_CONFLICT: &str = "rebase_conflict";
pub const OUTBOX_REQUEST_VERIFICATION: &str = "request_verification";
pub const OUTBOX_RETARGET_PULL_REQUEST: &str = "retarget_pull_request";
const GIT_TIMEOUT: Duration = Duration::from_secs(300);
/// Rebases are committed as Bridge; the authors of the commits are kept.
const COMMITTER: [&str; 4] = ["-c", "user.name=Bridge Factory", "-c", "user.email=factory@bridge.invalid"];

// ---------------------------------------------------------------------------
// Planning

/// What a change upstream means for one task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mark {
    /// Its parent merged: target the base branch, no longer stacked, and
    /// rebase.
    Retarget { task_id: String, base: String },
    /// What it sits on moved: rebase.
    Pending { task_id: String },
}

impl Mark {
    pub fn task_id(&self) -> &str {
        match self {
            Self::Retarget { task_id, .. } | Self::Pending { task_id } => task_id,
        }
    }
}

/// A task whose branch is live: building, being verified, or with its pull
/// request open.
fn has_live_branch(task: &FactoryTask) -> bool {
    matches!(task.state, TaskState::Running | TaskState::Verifying | TaskState::PrOpen)
}

/// The tasks stacked on `merged` move to `base_branch`.
pub fn on_merged(merged: &FactoryTask, tasks: &[FactoryTask], base_branch: &str) -> Vec<Mark> {
    tasks
        .iter()
        .filter(|task| task.stacked_on.as_deref() == Some(merged.key.as_str()) && has_live_branch(task))
        .map(|task| Mark::Retarget { task_id: task.id.clone(), base: base_branch.to_owned() })
        .collect()
}

/// `branch` in `repo` (`None` is the run's own repository) now points at
/// `sha`: every live task targeting it that sits on another commit must be
/// rebased. A task that has not recorded its base yet is left alone; it
/// records the base it built on when it pushes.
pub fn on_branch_advanced(repo: Option<&str>, branch: &str, sha: &str, tasks: &[FactoryTask]) -> Vec<Mark> {
    tasks
        .iter()
        .filter(|task| {
            has_live_branch(task)
                && task.repo_id.as_deref() == repo
                && task.pr_base_branch.as_deref() == Some(branch)
                && task.base_sha.as_deref().is_some_and(|base| base != sha)
        })
        .map(|task| Mark::Pending { task_id: task.id.clone() })
        .collect()
}

/// Apply marks inside the caller's transaction, each audited. Returns the
/// last audit event, for one `run_changed`.
pub(super) fn apply_marks(
    tx: &Connection,
    record: &RunRecord,
    marks: &[Mark],
    reason: &str,
    actor: &str,
    now: DateTime<Utc>,
) -> Result<Option<AuditEvent>, FactoryError> {
    let scope = &record.scope();
    let at = store::stamp(now);
    let mut last = None;
    for mark in marks {
        let payload = match mark {
            Mark::Retarget { task_id, base } => {
                tx.execute(
                    "UPDATE factory_tasks SET pr_base_branch = ?2, stack_base_branch = ?2, stacked_on = NULL, integration_state = 'pending',
                         integration_attempts = 0, updated_at = ?3 WHERE id = ?1",
                    params![task_id, base, at],
                )?;
                json!({"reason": reason, "retargetedTo": base})
            }
            Mark::Pending { task_id } => {
                tx.execute(
                    "UPDATE factory_tasks SET integration_state = 'pending', integration_attempts = 0, updated_at = ?2 WHERE id = ?1",
                    params![task_id, at],
                )?;
                json!({"reason": reason})
            }
        };
        let event = store::append_audit_event(tx, scope, Some(&record.run.id), Some(mark.task_id()), actor, "integration_marked", &payload, now)?;
        last = Some(event);
    }
    Ok(last)
}

/// After `task` merged: retarget what was stacked on it.
pub(super) fn mark_after_merge(tx: &Connection, record: &RunRecord, task: &FactoryTask, actor: &str, now: DateTime<Utc>) -> Result<Option<AuditEvent>, FactoryError> {
    let tasks = store::list_tasks(tx, &record.scope(), &record.run.id)?;
    let marks = on_merged(task, &tasks, &record.run.base_branch);
    apply_marks(tx, record, &marks, "parent_merged", actor, now)
}

/// After `task`'s branch got `head`: rebase what is stacked on it.
pub(super) fn mark_after_head(tx: &Connection, record: &RunRecord, task: &FactoryTask, head: &str, actor: &str, now: DateTime<Utc>) -> Result<Option<AuditEvent>, FactoryError> {
    let Some(branch) = &task.branch else { return Ok(None) };
    let tasks = store::list_tasks(tx, &record.scope(), &record.run.id)?;
    let marks = on_branch_advanced(task.repo_id.as_deref(), branch, head, &tasks);
    apply_marks(tx, record, &marks, "parent_head_changed", actor, now)
}

/// A base branch (`repo` `None` for the run's own repository) has a new
/// head: mark every live task of the run on it. Returns the marked tasks.
#[allow(clippy::too_many_arguments)]
pub fn base_advanced<'c>(
    db: &Connection,
    scope: &OwnerScope,
    run_id: &str,
    repo: Option<&str>,
    branch: &str,
    sha: &str,
    caller: impl Into<Caller<'c>>,
    now: DateTime<Utc>,
) -> Result<Vec<String>, FactoryError> {
    let caller = caller.into();
    if !store::is_commit_sha(sha) {
        return Err(FactoryError::Invalid("A branch head is a full lowercase commit SHA.".into()));
    }
    let tx = store::begin(db)?;
    let record = store::require_run(&tx, scope, run_id)?;
    store::check_lease(&record, &caller, now)?;
    let tasks = store::list_tasks(&tx, &record.scope(), run_id)?;
    let marks = on_branch_advanced(repo, branch, sha, &tasks);
    if let Some(event) = apply_marks(&tx, &record, &marks, "base_advanced", &caller.actor.label(), now)? {
        store::notify_run_changed(&tx, &record.scope(), run_id, &event, now)?;
    }
    tx.commit()?;
    Ok(marks.iter().map(|mark| mark.task_id().to_owned()).collect())
}

// ---------------------------------------------------------------------------
// Rebasing

/// A sandbox opened for one integration.
pub struct OpenedSandbox {
    pub provider: Arc<dyn SandboxProvider>,
    pub handle: SandboxHandle,
    /// The repository the task's pull request is in.
    pub repo: RepoSlug,
}

/// Where integrations run.
pub trait IntegrationSandboxes: Send + Sync {
    /// A fresh sandbox, checked out at the head of `task`'s branch, whose
    /// `origin` is the task's repository.
    fn open(&self, run: &FactoryRun, task: &FactoryTask) -> Result<OpenedSandbox, SandboxError>;
}

/// Commands in the integration's sandbox, for a resolver to edit files with.
pub struct Shell<'a> {
    provider: &'a dyn SandboxProvider,
    handle: &'a SandboxHandle,
}

impl Shell<'_> {
    pub fn run(&self, argv: &[&str]) -> Result<ExecOutput, SandboxError> {
        let spec = ExecSpec { argv: argv.iter().map(ToString::to_string).collect(), timeout: GIT_TIMEOUT, ..ExecSpec::default() };
        self.provider.exec(self.handle, &spec)
    }

    fn git(&self, args: &[&str]) -> Result<ExecOutput, SandboxError> {
        let mut argv = vec!["git"];
        argv.extend(args);
        self.run(&argv)
    }

    fn ok(&self, args: &[&str]) -> Result<String, String> {
        let output = self.git(args).map_err(|error| error.to_string())?;
        if output.exit_code == Some(0) && !output.timed_out {
            Ok(output.stdout.trim().to_owned())
        } else {
            Err(format!("git {} failed: {}", args.first().copied().unwrap_or_default(), output.stderr.trim()))
        }
    }

    /// Files with unresolved conflicts.
    fn conflicted(&self) -> Result<Vec<String>, String> {
        let files = self.ok(&["diff", "--name-only", "--diff-filter=U"])?;
        Ok(files.lines().map(str::to_owned).filter(|file| !file.is_empty()).collect())
    }

    /// Of `files`, those still holding conflict markers. Git keeps a file
    /// conflicted until it is staged, so the markers are what say whether a
    /// resolver finished. A deleted file has none.
    fn unresolved(&self, files: &[String]) -> Result<Vec<String>, String> {
        let mut argv = vec!["grep", "-lsE", "^(<<<<<<<|>>>>>>>)( |$)", "--"];
        argv.extend(files.iter().map(String::as_str));
        let output = self.run(&argv).map_err(|error| error.to_string())?;
        if output.timed_out {
            return Err("Looking for conflict markers timed out.".into());
        }
        Ok(output.stdout.lines().map(str::to_owned).filter(|file| !file.is_empty()).collect())
    }
}

/// One conflict to resolve.
pub struct ConflictRequest<'a> {
    pub task: &'a FactoryTask,
    pub files: &'a [String],
    /// 1-based.
    pub attempt: u32,
    /// The turn the budget gate allowed, naming the routed model.
    pub permit: &'a TurnPermit,
}

/// Resolves rebase conflicts with a model turn.
pub trait ConflictResolver: Send + Sync {
    /// Edit the conflicted files in the sandbox. Returns what the turn used,
    /// even when it gave up; git decides whether the conflict is gone.
    fn resolve(&self, request: &ConflictRequest<'_>, shell: &Shell<'_>) -> Result<TurnUsage, (String, TurnUsage)>;
}

/// What an integration came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Rebased, pushed, and sent to verification.
    Integrated { head_sha: String, base_sha: String, attempts: u32 },
    /// Conflicts Bridge could not resolve: a person decides. Nothing pushed.
    Conflict { files: Vec<String>, attempts: u32 },
    /// The branch is not at the head Bridge recorded: someone else pushed.
    /// A person decides. Nothing pushed.
    HeadMoved { remote: String },
    /// The budget gate refused a resolution turn and paused the run. Still
    /// pending.
    BudgetStopped,
    /// The lease-guarded push lost a race. Still pending.
    PushRejected,
    /// The sandbox or git failed. Still pending.
    Failed { reason: String },
    /// Nothing to do: not pending, or its pull request is not open.
    Skipped,
}

/// What an integration needs.
pub struct Integrator<'a> {
    pub sandboxes: &'a dyn IntegrationSandboxes,
    /// `None`: every conflict goes straight to a person.
    pub resolver: Option<&'a dyn ConflictResolver>,
    pub rates: Rates<'a>,
}

/// How the git work ended, before the store records it.
enum Rebased {
    Done { head: String, base: String, attempts: u32 },
    Stop(Outcome),
}

struct Context<'a, D> {
    lock: &'a dyn Fn() -> D,
    clock: &'a dyn Fn() -> DateTime<Utc>,
    scope: &'a OwnerScope,
    caller: Caller<'a>,
}

impl<D: Deref<Target = Connection>> Context<'_, D> {
    fn log(&self, task_id: &str, text: &str) {
        // A log line is a convenience; it never fails an integration.
        let _logged = store::append_task_log(&(self.lock)(), self.scope, task_id, FactoryLogStream::Integrator, text, (self.clock)());
    }
}

/// Rebase one pending task whose pull request is open. The database lock is
/// taken only around each read and write, never while git runs.
pub fn integrate<'a, D: Deref<Target = Connection>>(
    lock: &'a dyn Fn() -> D,
    clock: &'a dyn Fn() -> DateTime<Utc>,
    integrator: &Integrator<'_>,
    scope: &'a OwnerScope,
    task_id: &str,
    caller: Caller<'a>,
) -> Result<Outcome, FactoryError> {
    let (task, record) = {
        let db = lock();
        let task = store::get_task(&db, scope, task_id)?.ok_or(FactoryError::NotFound { what: "task" })?;
        let record = store::require_run(&db, scope, &task.run_id)?;
        (task, record)
    };
    let ready = task.state == TaskState::PrOpen && task.integration_state == FactoryIntegrationState::Pending && !record.snapshot().is_terminal();
    let (Some(branch), Some(head), Some(base), Some(onto)) = (&task.branch, &task.head_sha, &task.base_sha, &task.pr_base_branch) else {
        return Ok(Outcome::Skipped);
    };
    if !ready {
        return Ok(Outcome::Skipped);
    }
    let context = Context { lock, clock, scope, caller };
    let opened = match integrator.sandboxes.open(&record.run, &task) {
        Ok(opened) => opened,
        Err(error) => {
            context.log(task_id, &format!("Could not open a sandbox to rebase in: {error}"));
            return Ok(Outcome::Failed { reason: error.to_string() });
        }
    };
    let shell = Shell { provider: opened.provider.as_ref(), handle: &opened.handle };
    let rebased = rebase(&context, integrator, &shell, &task, Refs { branch, head, base, onto });
    if let Err(error) = opened.provider.teardown(&opened.handle) {
        context.log(task_id, &format!("The sandbox did not tear down cleanly: {error}"));
    }
    let outcome = match rebased? {
        Rebased::Stop(outcome) => outcome,
        Rebased::Done { head, base, attempts } => {
            let outcome = Outcome::Integrated { head_sha: head.clone(), base_sha: base.clone(), attempts };
            complete(&context, &task, &opened.repo, &head, &base, attempts)?;
            return Ok(outcome);
        }
    };
    match &outcome {
        Outcome::Conflict { files, attempts } => block(&context, &task, conflict_card(&task, files), *attempts)?,
        Outcome::HeadMoved { remote } => block(&context, &task, moved_card(&task, head, remote), 0)?,
        _ => {}
    }
    Ok(outcome)
}

/// The refs one rebase works with.
#[derive(Clone, Copy)]
struct Refs<'a> {
    branch: &'a str,
    head: &'a str,
    base: &'a str,
    onto: &'a str,
}

fn rebase<D: Deref<Target = Connection>>(
    context: &Context<'_, D>,
    integrator: &Integrator<'_>,
    shell: &Shell<'_>,
    task: &FactoryTask,
    refs: Refs<'_>,
) -> Result<Rebased, FactoryError> {
    let failed = |reason: String| {
        context.log(&task.id, &reason);
        Ok(Rebased::Stop(Outcome::Failed { reason }))
    };
    let target = format!("refs/remotes/origin/{}", refs.onto);
    if let Err(reason) = shell.ok(&["fetch", "--no-tags", "origin", &format!("+refs/heads/{}:{target}", refs.onto)]) {
        return failed(reason);
    }
    match shell.ok(&["rev-parse", "HEAD"]) {
        Ok(remote) if remote == refs.head => {}
        Ok(remote) => {
            context.log(&task.id, &format!("{} is at {remote}, not {}: someone else pushed.", refs.branch, refs.head));
            return Ok(Rebased::Stop(Outcome::HeadMoved { remote }));
        }
        Err(reason) => return failed(reason),
    }
    context.log(&task.id, &format!("Rebasing {} onto {}.", refs.branch, refs.onto));
    let mut args: Vec<&str> = COMMITTER.to_vec();
    args.extend(["rebase", "--onto", target.as_str(), refs.base]);
    let started = shell.git(&args).map_err(|error| FactoryError::Invalid(error.to_string()));
    let mut clean = matches!(&started, Ok(output) if output.exit_code == Some(0));
    let mut attempts = 0;
    while !clean {
        let files = match shell.conflicted() {
            Ok(files) if !files.is_empty() => files,
            Ok(_) => {
                let _aborted = shell.ok(&["rebase", "--abort"]);
                return failed("The rebase failed without a conflict.".into());
            }
            Err(reason) => return failed(reason),
        };
        context.log(&task.id, &format!("Conflicts in {}.", files.join(", ")));
        let Some(resolver) = integrator.resolver.filter(|_| attempts < MAX_CONFLICT_ATTEMPTS) else {
            let _aborted = shell.ok(&["rebase", "--abort"]);
            return Ok(Rebased::Stop(Outcome::Conflict { files, attempts }));
        };
        attempts += 1;
        let request = TurnRequest { run_id: &task.run_id, task_id: Some(&task.id), stage: FactoryWorkStage::RebaseConflict };
        let permit = budget::begin_turn(&(context.lock)(), context.scope, &request, integrator.rates, context.caller, (context.clock)());
        let permit = match permit {
            Ok(permit) => permit,
            Err(error) => {
                let _aborted = shell.ok(&["rebase", "--abort"]);
                context.log(&task.id, &format!("Stopped before resolving: {error}"));
                let stopped = matches!(error, FactoryError::BudgetExceeded { .. } | FactoryError::BudgetUnpriced { .. });
                return if stopped { Ok(Rebased::Stop(Outcome::BudgetStopped)) } else { failed(error.to_string()) };
            }
        };
        let conflict = ConflictRequest { task, files: &files, attempt: attempts, permit: &permit };
        let usage = match resolver.resolve(&conflict, shell) {
            Ok(usage) => usage,
            Err((reason, usage)) => {
                context.log(&task.id, &format!("Attempt {attempts} gave up: {reason}"));
                usage
            }
        };
        budget::finish_turn(&(context.lock)(), context.scope, &permit, &usage, integrator.rates.pricing, (context.clock)())?;
        match shell.unresolved(&files) {
            Ok(left) if left.is_empty() => {}
            Ok(_) => continue,
            Err(reason) => return failed(reason),
        }
        if let Err(reason) = shell.ok(&["add", "-A"]) {
            return failed(reason);
        }
        let mut args: Vec<&str> = COMMITTER.to_vec();
        args.extend(["-c", "core.editor=true", "rebase", "--continue"]);
        clean = matches!(shell.git(&args), Ok(output) if output.exit_code == Some(0));
    }
    let (head, base) = match (shell.ok(&["rev-parse", "HEAD"]), shell.ok(&["rev-parse", &target])) {
        (Ok(head), Ok(base)) => (head, base),
        (Err(reason), _) | (_, Err(reason)) => return failed(reason),
    };
    let lease = format!("--force-with-lease=refs/heads/{}:{}", refs.branch, refs.head);
    if shell.ok(&["push", "--quiet", &lease, "origin", &format!("HEAD:refs/heads/{}", refs.branch)]).is_err() {
        context.log(&task.id, &format!("The push lost a race: {} moved on the remote.", refs.branch));
        return Ok(Rebased::Stop(Outcome::PushRejected));
    }
    context.log(&task.id, &format!("Pushed {head} on {}.", refs.onto));
    Ok(Rebased::Done { head, base, attempts })
}

/// Record a pushed rebase: the new head and base, back to verification,
/// and the outbox rows that ask for it and retarget the pull request.
fn complete<D: Deref<Target = Connection>>(
    context: &Context<'_, D>,
    task: &FactoryTask,
    repo: &RepoSlug,
    head: &str,
    base: &str,
    attempts: u32,
) -> Result<(), FactoryError> {
    let db = (context.lock)();
    let now = (context.clock)();
    let tx = store::begin(&db)?;
    let record = store::require_run(&tx, context.scope, &task.run_id)?;
    let scope = &record.scope();
    let current = store::get_task(&tx, scope, &task.id)?.ok_or(FactoryError::NotFound { what: "task" })?;
    let actor = context.caller.actor.label();
    // The push happened, so the head is recorded whatever else changed.
    tx.execute(
        "UPDATE factory_tasks SET head_sha = ?2, base_sha = ?3, integration_state = 'none', integration_attempts = ?4, updated_at = ?5 WHERE id = ?1",
        params![task.id, head, base, attempts, store::stamp(now)],
    )?;
    // The rebased head is a new commit: what was attested no longer is.
    store::mark_attestations_stale(&tx, &record, &task.id, head, &actor, now)?;
    let reverify = current.state == TaskState::PrOpen;
    if reverify {
        machine::task_transition(TaskState::PrOpen, TaskState::Verifying, current.attempt, current.max_attempts)?;
        tx.execute("UPDATE factory_tasks SET state = 'verifying' WHERE id = ?1", params![task.id])?;
    }
    let payload = json!({"headSha": head, "baseSha": base, "previousHeadSha": task.head_sha, "onto": current.pr_base_branch, "attempts": attempts, "reverify": reverify});
    let event = store::append_audit_event(&tx, scope, Some(&task.run_id), Some(&task.id), &actor, "task_integrated", &payload, now)?;
    if reverify {
        let item = store::NewOutboxItem {
            run_id: Some(&task.run_id),
            task_id: Some(&task.id),
            idempotency_key: format!("verify:{}:{head}", task.id),
            kind: OUTBOX_REQUEST_VERIFICATION,
            payload: json!({"runId": task.run_id, "taskId": task.id, "headSha": head}),
            max_attempts: store::DEFAULT_OUTBOX_MAX_ATTEMPTS,
        };
        store::enqueue(&tx, scope, &item, now)?;
    }
    if let (Some(number), Some(target)) = (current.pr_number, &current.pr_base_branch) {
        let item = store::NewOutboxItem {
            run_id: Some(&task.run_id),
            task_id: Some(&task.id),
            idempotency_key: format!("retarget:{}:{target}", task.id),
            kind: OUTBOX_RETARGET_PULL_REQUEST,
            payload: json!({"repo": format!("{}/{}", repo.owner(), repo.name()), "number": number, "base": target}),
            max_attempts: store::DEFAULT_OUTBOX_MAX_ATTEMPTS,
        };
        store::enqueue(&tx, scope, &item, now)?;
    }
    let children = mark_after_head(&tx, &record, &current, head, &actor, now)?;
    store::notify_run_changed(&tx, scope, &task.run_id, children.as_ref().unwrap_or(&event), now)?;
    tx.commit()?;
    Ok(())
}

fn conflict_card(task: &FactoryTask, files: &[String]) -> NewDecision {
    let shown: Vec<&str> = files.iter().take(10).map(String::as_str).collect();
    let more = files.len().saturating_sub(shown.len());
    let tail = if more > 0 { format!(" and {more} more") } else { String::new() };
    NewDecision {
        task_id: Some(task.id.clone()),
        kind: CARD_REBASE_CONFLICT.into(),
        question: format!(
            "Rebasing {} onto {} hit conflicts Bridge could not resolve in {}{tail}. Resolve them on the branch and push, or cancel the task.",
            task.key,
            task.pr_base_branch.as_deref().unwrap_or("its base"),
            shown.join(", ")
        ),
        options: vec!["I resolved it".into(), "Cancel the task".into()],
        recommended: None,
        required_role: None,
        required_approvers: Vec::new(),
        codeowners: Vec::new(),
    }
}

fn moved_card(task: &FactoryTask, recorded: &str, remote: &str) -> NewDecision {
    NewDecision {
        task_id: Some(task.id.clone()),
        kind: CARD_REBASE_CONFLICT.into(),
        question: format!(
            "{} needs a rebase, but its branch is at {remote}, not {recorded} as Bridge recorded. Someone else pushed to it. Rebase it yourself, or cancel the task.",
            task.key
        ),
        options: vec!["I resolved it".into(), "Cancel the task".into()],
        recommended: None,
        required_role: None,
        required_approvers: Vec::new(),
        codeowners: Vec::new(),
    }
}

/// Stop integrating until a person acts: the conflict state, one card.
fn block<D: Deref<Target = Connection>>(context: &Context<'_, D>, task: &FactoryTask, card: NewDecision, attempts: u32) -> Result<(), FactoryError> {
    let db = (context.lock)();
    let now = (context.clock)();
    let tx = store::begin(&db)?;
    let record = store::require_run(&tx, context.scope, &task.run_id)?;
    let scope = &record.scope();
    let actor = context.caller.actor.label();
    tx.execute(
        "UPDATE factory_tasks SET integration_state = 'conflict', integration_attempts = ?2, updated_at = ?3 WHERE id = ?1",
        params![task.id, attempts, store::stamp(now)],
    )?;
    let event = store::append_audit_event(
        &tx,
        scope,
        Some(&task.run_id),
        Some(&task.id),
        &actor,
        "integration_blocked",
        &json!({"attempts": attempts, "question": card.question}),
        now,
    )?;
    store::open_card_in(&tx, &record, &Actor::System("integrator".into()).label(), &card, now)?;
    store::notify_run_changed(&tx, scope, &task.run_id, &event, now)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
#[path = "integrator_tests.rs"]
pub(crate) mod tests;
