//! The Factory state machine: a pure reducer over a run's state.
//!
//! Nothing here touches SQLite or the clock. [`reduce`] takes a run snapshot,
//! a command and who sent it, and returns the next snapshot or a typed
//! [`Rejection`]. The store applies an accepted snapshot and audits either
//! outcome in one transaction, so every state change Bridge makes passes
//! through these tables.

pub use bridge_protocol::messages::{
    FactoryAutonomyTier as AutonomyTier, FactoryRiskClass as RiskClass, FactoryRunOverlay as RunOverlay,
    FactoryRunStage as RunStage, FactoryTaskState as TaskState,
};

/// Who asked for a change. Only a person may raise autonomy or approve a
/// Blueprint that policy says needs a person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Actor {
    Person(String),
    Agent(String),
    /// Bridge itself: the outbox worker, the scheduler, recovery.
    System(String),
}

impl Actor {
    pub fn id(&self) -> &str {
        match self {
            Self::Person(id) | Self::Agent(id) | Self::System(id) => id,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::Person(_) => "person",
            Self::Agent(_) => "agent",
            Self::System(_) => "system",
        }
    }

    /// `kind:id`, the form stored in `actor_id` and `created_by` columns.
    pub fn label(&self) -> String {
        format!("{}:{}", self.kind(), self.id())
    }

    pub fn is_person(&self) -> bool {
        matches!(self, Self::Person(_))
    }
}

/// What the reducer needs to know about a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunSnapshot {
    pub stage: RunStage,
    pub overlay: RunOverlay,
    pub autonomy_tier: AutonomyTier,
    pub blueprint_approved: bool,
    /// The highest tier the run's effective policy allows.
    pub tier_ceiling: AutonomyTier,
    pub require_human_blueprint_approval: bool,
}

impl RunSnapshot {
    /// A done, stopped or failed run accepts no further commands.
    pub fn is_terminal(&self) -> bool {
        self.stage == RunStage::Done || matches!(self.overlay, RunOverlay::Stopped | RunOverlay::Failed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunCommand {
    Advance { to: RunStage },
    Pause,
    Resume,
    Stop,
    Fail,
    SetAutonomyTier { tier: AutonomyTier },
    ApproveBlueprint,
}

impl RunCommand {
    /// The audit event kind for an accepted command.
    pub fn event_kind(&self) -> &'static str {
        match self {
            Self::Advance { .. } => "run_advanced",
            Self::Pause => "run_paused",
            Self::Resume => "run_resumed",
            Self::Stop => "run_stopped",
            Self::Fail => "run_failed",
            Self::SetAutonomyTier { .. } => "autonomy_tier_set",
            Self::ApproveBlueprint => "blueprint_approved",
        }
    }
}

/// Why a command was refused. Each has a stable [`code`](Rejection::code)
/// that the audit log and clients key on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Rejection {
    #[error("A run cannot move from {from} to {to}.")]
    InvalidStageTransition { from: RunStage, to: RunStage },
    #[error("The run needs an approved Blueprint before it can build.")]
    BlueprintNotApproved,
    #[error("The run is {overlay}, so it cannot move to another stage.")]
    RunNotRunning { overlay: RunOverlay },
    #[error("The run cannot go from {from} to {to}.")]
    InvalidOverlayTransition { from: RunOverlay, to: RunOverlay },
    #[error("The run has finished.")]
    RunTerminal,
    #[error("Only a person can raise autonomy from {from} to {to}.")]
    SelfPromotion { from: AutonomyTier, to: AutonomyTier },
    #[error("Policy allows at most {ceiling}; {requested} was asked for.")]
    TierAbovePolicy { requested: AutonomyTier, ceiling: AutonomyTier },
    #[error("That needs the {expected} stage; the run is in {actual}.")]
    WrongStage { expected: RunStage, actual: RunStage },
    #[error("This run already has an approved Blueprint.")]
    BlueprintAlreadyApproved,
    #[error("Policy requires a person to approve the Blueprint.")]
    HumanApprovalRequired,
    #[error("A task cannot go from {from} to {to}.")]
    InvalidTaskTransition { from: TaskState, to: TaskState },
    #[error("The task used all {max_attempts} attempts.")]
    AttemptsExhausted { attempt: u32, max_attempts: u32 },
    #[error("At {tier} a person moves the run between stages.")]
    StageNeedsPerson { tier: AutonomyTier },
    #[error("Only a person can resume a paused run.")]
    ResumeNeedsPerson,
}

impl Rejection {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidStageTransition { .. } => "invalid_stage_transition",
            Self::BlueprintNotApproved => "blueprint_not_approved",
            Self::RunNotRunning { .. } => "run_not_running",
            Self::InvalidOverlayTransition { .. } => "invalid_overlay_transition",
            Self::RunTerminal => "run_terminal",
            Self::SelfPromotion { .. } => "self_promotion",
            Self::TierAbovePolicy { .. } => "tier_above_policy",
            Self::WrongStage { .. } => "wrong_stage",
            Self::BlueprintAlreadyApproved => "blueprint_already_approved",
            Self::HumanApprovalRequired => "human_approval_required",
            Self::InvalidTaskTransition { .. } => "invalid_task_transition",
            Self::AttemptsExhausted { .. } => "attempts_exhausted",
            Self::StageNeedsPerson { .. } => "stage_needs_person",
            Self::ResumeNeedsPerson => "resume_needs_person",
        }
    }
}

/// The stage edges. Forward only, plus verify back to build for rework.
pub fn stage_edge_allowed(from: RunStage, to: RunStage) -> bool {
    use RunStage::*;
    matches!(
        (from, to),
        (Shaping, Prototyping)
            | (Shaping, Blueprint)
            | (Prototyping, Blueprint)
            | (Blueprint, Build)
            | (Build, Verify)
            | (Verify, Integrate)
            | (Verify, Build)
            | (Integrate, Done)
    )
}

/// The snapshot a new run starts from, or why it cannot start.
pub fn start(
    requested: AutonomyTier,
    tier_ceiling: AutonomyTier,
    require_human_blueprint_approval: bool,
) -> Result<RunSnapshot, Rejection> {
    if requested > tier_ceiling {
        return Err(Rejection::TierAbovePolicy { requested, ceiling: tier_ceiling });
    }
    Ok(RunSnapshot {
        stage: RunStage::Shaping,
        overlay: RunOverlay::Running,
        autonomy_tier: requested,
        blueprint_approved: false,
        tier_ceiling,
        require_human_blueprint_approval,
    })
}

/// Whether only a person may approve this run's Blueprint: policy says so, or
/// the tier is L2 or lower, where a person approves the Blueprint.
pub fn needs_person_to_approve(run: &RunSnapshot) -> bool {
    run.require_human_blueprint_approval || run.autonomy_tier <= AutonomyTier::L2
}

/// Apply `command` from `actor` to `run`. Pure and total: every input either
/// yields the next snapshot or a rejection.
pub fn reduce(run: &RunSnapshot, command: &RunCommand, actor: &Actor) -> Result<RunSnapshot, Rejection> {
    if run.is_terminal() {
        return Err(Rejection::RunTerminal);
    }
    let mut next = *run;
    match *command {
        RunCommand::Advance { to } => {
            if run.overlay != RunOverlay::Running {
                return Err(Rejection::RunNotRunning { overlay: run.overlay });
            }
            if !stage_edge_allowed(run.stage, to) {
                return Err(Rejection::InvalidStageTransition { from: run.stage, to });
            }
            if to == RunStage::Build && !run.blueprint_approved {
                return Err(Rejection::BlueprintNotApproved);
            }
            // L0 and L1 wait for a person at every stage.
            if run.autonomy_tier <= AutonomyTier::L1 && !actor.is_person() {
                return Err(Rejection::StageNeedsPerson { tier: run.autonomy_tier });
            }
            next.stage = to;
        }
        RunCommand::Pause => {
            if run.overlay != RunOverlay::Running {
                return Err(Rejection::InvalidOverlayTransition { from: run.overlay, to: RunOverlay::Paused });
            }
            next.overlay = RunOverlay::Paused;
        }
        RunCommand::Resume => {
            if run.overlay != RunOverlay::Paused {
                return Err(Rejection::InvalidOverlayTransition { from: run.overlay, to: RunOverlay::Running });
            }
            // A pause is how a person stops a runaway run; nothing else undoes it.
            if !actor.is_person() {
                return Err(Rejection::ResumeNeedsPerson);
            }
            next.overlay = RunOverlay::Running;
        }
        RunCommand::Stop => next.overlay = RunOverlay::Stopped,
        RunCommand::Fail => next.overlay = RunOverlay::Failed,
        RunCommand::SetAutonomyTier { tier } => {
            if tier > run.autonomy_tier {
                if !actor.is_person() {
                    return Err(Rejection::SelfPromotion { from: run.autonomy_tier, to: tier });
                }
                if tier > run.tier_ceiling {
                    return Err(Rejection::TierAbovePolicy { requested: tier, ceiling: run.tier_ceiling });
                }
            }
            next.autonomy_tier = tier;
        }
        RunCommand::ApproveBlueprint => {
            if run.stage != RunStage::Blueprint {
                return Err(Rejection::WrongStage { expected: RunStage::Blueprint, actual: run.stage });
            }
            if run.overlay != RunOverlay::Running {
                return Err(Rejection::RunNotRunning { overlay: run.overlay });
            }
            if run.blueprint_approved {
                return Err(Rejection::BlueprintAlreadyApproved);
            }
            if needs_person_to_approve(run) && !actor.is_person() {
                return Err(Rejection::HumanApprovalRequired);
            }
            next.blueprint_approved = true;
        }
    }
    Ok(next)
}

/// Whether moving a task from `from` to `to` starts a new attempt.
pub fn starts_attempt(from: TaskState, to: TaskState) -> bool {
    matches!((from, to), (TaskState::Ready, TaskState::Running) | (TaskState::Verifying, TaskState::Running))
}

/// The task edges. A failed task goes back to ready, and a verifying task
/// back to running for rework, only while it has attempts left. A task with
/// an open pull request goes back to verifying when its head changes (a
/// rebase); that is not a new attempt. Any task that has not merged can be
/// cancelled. Merged and cancelled are terminal.
pub fn task_transition(from: TaskState, to: TaskState, attempt: u32, max_attempts: u32) -> Result<(), Rejection> {
    use TaskState::*;
    let allowed = matches!(
        (from, to),
        (Pending, Ready)
            | (Pending, Cancelled)
            | (Ready, Running)
            | (Ready, Cancelled)
            | (Running, Verifying)
            | (Running, Failed)
            | (Running, Cancelled)
            | (Verifying, PrOpen)
            | (Verifying, Failed)
            | (Verifying, Running)
            | (Verifying, Cancelled)
            | (PrOpen, Verifying)
            | (PrOpen, Merged)
            | (PrOpen, Failed)
            | (PrOpen, Cancelled)
            | (Failed, Ready)
            | (Failed, Cancelled)
    );
    if !allowed {
        return Err(Rejection::InvalidTaskTransition { from, to });
    }
    // A retry and a rework both start a new attempt, so both spend the budget.
    if matches!((from, to), (Failed, Ready) | (Verifying, Running)) && attempt >= max_attempts {
        return Err(Rejection::AttemptsExhausted { attempt, max_attempts });
    }
    Ok(())
}

#[cfg(test)]
#[path = "machine_tests.rs"]
mod tests;
