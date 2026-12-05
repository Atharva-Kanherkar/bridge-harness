use super::*;
use std::collections::HashSet;

fn person() -> Actor {
    Actor::Person("p".into())
}

fn agent() -> Actor {
    Actor::Agent("a".into())
}

fn run(stage: RunStage) -> RunSnapshot {
    RunSnapshot {
        stage,
        overlay: RunOverlay::Running,
        autonomy_tier: AutonomyTier::L2,
        blueprint_approved: true,
        tier_ceiling: AutonomyTier::L3,
        require_human_blueprint_approval: false,
    }
}

const EDGES: &[(RunStage, RunStage)] = &[
    (RunStage::Shaping, RunStage::Prototyping),
    (RunStage::Shaping, RunStage::Blueprint),
    (RunStage::Prototyping, RunStage::Blueprint),
    (RunStage::Blueprint, RunStage::Build),
    (RunStage::Build, RunStage::Verify),
    (RunStage::Verify, RunStage::Integrate),
    (RunStage::Verify, RunStage::Build),
    (RunStage::Integrate, RunStage::Done),
];

#[test]
fn every_stage_pair_outside_the_edge_list_is_rejected() {
    for &from in RunStage::ALL {
        for &to in RunStage::ALL {
            let result = reduce(&run(from), &RunCommand::Advance { to }, &person());
            if from == RunStage::Done {
                assert_eq!(result, Err(Rejection::RunTerminal), "{from} -> {to}");
            } else if EDGES.contains(&(from, to)) {
                let next = result.unwrap_or_else(|error| panic!("{from} -> {to} refused: {error}"));
                assert_eq!(next.stage, to);
                assert_eq!(next.overlay, RunOverlay::Running);
                assert_eq!(next.autonomy_tier, AutonomyTier::L2);
            } else {
                assert_eq!(result, Err(Rejection::InvalidStageTransition { from, to }), "{from} -> {to}");
            }
            assert_eq!(stage_edge_allowed(from, to), EDGES.contains(&(from, to)));
        }
    }
}

#[test]
fn advance_to_build_without_an_approved_blueprint_is_rejected() {
    let mut snapshot = run(RunStage::Blueprint);
    snapshot.blueprint_approved = false;
    assert_eq!(
        reduce(&snapshot, &RunCommand::Advance { to: RunStage::Build }, &person()),
        Err(Rejection::BlueprintNotApproved)
    );
    // Verify back to build is rework, and the approval still holds.
    assert!(reduce(&run(RunStage::Verify), &RunCommand::Advance { to: RunStage::Build }, &agent()).is_ok());
    // Skipping the Blueprint stage is a stage error, not an approval error.
    let mut shaping = run(RunStage::Shaping);
    shaping.blueprint_approved = false;
    assert_eq!(
        reduce(&shaping, &RunCommand::Advance { to: RunStage::Build }, &person()),
        Err(Rejection::InvalidStageTransition { from: RunStage::Shaping, to: RunStage::Build })
    );
}

#[test]
fn advance_while_paused_or_terminal_is_rejected() {
    let mut paused = run(RunStage::Build);
    paused.overlay = RunOverlay::Paused;
    assert_eq!(
        reduce(&paused, &RunCommand::Advance { to: RunStage::Verify }, &person()),
        Err(Rejection::RunNotRunning { overlay: RunOverlay::Paused })
    );
    for overlay in [RunOverlay::Stopped, RunOverlay::Failed] {
        let mut ended = run(RunStage::Build);
        ended.overlay = overlay;
        for command in [
            RunCommand::Advance { to: RunStage::Verify },
            RunCommand::Pause,
            RunCommand::Resume,
            RunCommand::Stop,
            RunCommand::Fail,
            RunCommand::SetAutonomyTier { tier: AutonomyTier::L0 },
            RunCommand::ApproveBlueprint,
        ] {
            assert_eq!(reduce(&ended, &command, &person()), Err(Rejection::RunTerminal), "{overlay} {command:?}");
        }
    }
    assert!(run(RunStage::Done).is_terminal());
    assert!(!run(RunStage::Integrate).is_terminal());
}

#[test]
fn pause_resume_stop_and_fail_move_only_the_overlay() {
    let running = run(RunStage::Build);
    let paused = reduce(&running, &RunCommand::Pause, &person()).unwrap();
    assert_eq!((paused.stage, paused.overlay), (RunStage::Build, RunOverlay::Paused));
    assert_eq!(
        reduce(&paused, &RunCommand::Pause, &person()),
        Err(Rejection::InvalidOverlayTransition { from: RunOverlay::Paused, to: RunOverlay::Paused })
    );
    assert_eq!(
        reduce(&running, &RunCommand::Resume, &person()),
        Err(Rejection::InvalidOverlayTransition { from: RunOverlay::Running, to: RunOverlay::Running })
    );
    let resumed = reduce(&paused, &RunCommand::Resume, &person()).unwrap();
    assert_eq!(resumed, running);
    assert_eq!(reduce(&paused, &RunCommand::Stop, &person()).unwrap().overlay, RunOverlay::Stopped);
    assert_eq!(reduce(&running, &RunCommand::Stop, &agent()).unwrap().overlay, RunOverlay::Stopped);
    assert_eq!(reduce(&paused, &RunCommand::Fail, &agent()).unwrap().overlay, RunOverlay::Failed);
}

#[test]
fn agent_cannot_raise_tier_but_can_lower_it() {
    let snapshot = run(RunStage::Build);
    for actor in [agent(), Actor::System("outbox".into())] {
        assert_eq!(
            reduce(&snapshot, &RunCommand::SetAutonomyTier { tier: AutonomyTier::L3 }, &actor),
            Err(Rejection::SelfPromotion { from: AutonomyTier::L2, to: AutonomyTier::L3 })
        );
        let lowered = reduce(&snapshot, &RunCommand::SetAutonomyTier { tier: AutonomyTier::L1 }, &actor).unwrap();
        assert_eq!(lowered.autonomy_tier, AutonomyTier::L1);
        let same = reduce(&snapshot, &RunCommand::SetAutonomyTier { tier: AutonomyTier::L2 }, &actor).unwrap();
        assert_eq!(same, snapshot);
    }
}

#[test]
fn person_cannot_raise_tier_above_the_policy_ceiling() {
    let snapshot = run(RunStage::Build);
    let raised = reduce(&snapshot, &RunCommand::SetAutonomyTier { tier: AutonomyTier::L3 }, &person()).unwrap();
    assert_eq!(raised.autonomy_tier, AutonomyTier::L3);
    assert_eq!(
        reduce(&snapshot, &RunCommand::SetAutonomyTier { tier: AutonomyTier::L4 }, &person()),
        Err(Rejection::TierAbovePolicy { requested: AutonomyTier::L4, ceiling: AutonomyTier::L3 })
    );
    // A paused run can still have its tier changed.
    let mut paused = snapshot;
    paused.overlay = RunOverlay::Paused;
    assert!(reduce(&paused, &RunCommand::SetAutonomyTier { tier: AutonomyTier::L0 }, &agent()).is_ok());
}

#[test]
fn start_respects_the_ceiling() {
    assert_eq!(
        start(AutonomyTier::L3, AutonomyTier::L2, false),
        Err(Rejection::TierAbovePolicy { requested: AutonomyTier::L3, ceiling: AutonomyTier::L2 })
    );
    let started = start(AutonomyTier::L2, AutonomyTier::L2, true).unwrap();
    assert_eq!(started.stage, RunStage::Shaping);
    assert_eq!(started.overlay, RunOverlay::Running);
    assert_eq!(started.autonomy_tier, AutonomyTier::L2);
    assert!(!started.blueprint_approved);
    assert!(started.require_human_blueprint_approval);
    assert_eq!(started.tier_ceiling, AutonomyTier::L2);
}

#[test]
fn approve_blueprint_outside_blueprint_stage_or_twice_is_rejected() {
    let mut drafting = run(RunStage::Blueprint);
    drafting.blueprint_approved = false;
    let approved = reduce(&drafting, &RunCommand::ApproveBlueprint, &person()).unwrap();
    assert!(approved.blueprint_approved);
    assert_eq!(approved.stage, RunStage::Blueprint, "approval pins; it does not advance");
    assert_eq!(reduce(&approved, &RunCommand::ApproveBlueprint, &person()), Err(Rejection::BlueprintAlreadyApproved));
    for stage in [RunStage::Shaping, RunStage::Prototyping, RunStage::Build, RunStage::Verify, RunStage::Integrate] {
        let mut other = run(stage);
        other.blueprint_approved = false;
        assert_eq!(
            reduce(&other, &RunCommand::ApproveBlueprint, &person()),
            Err(Rejection::WrongStage { expected: RunStage::Blueprint, actual: stage })
        );
    }
    let mut paused = drafting;
    paused.overlay = RunOverlay::Paused;
    assert_eq!(
        reduce(&paused, &RunCommand::ApproveBlueprint, &person()),
        Err(Rejection::RunNotRunning { overlay: RunOverlay::Paused }),
        "a paused run expands no tasks"
    );
}

#[test]
fn policy_can_require_a_person_to_approve() {
    let mut drafting = run(RunStage::Blueprint);
    drafting.blueprint_approved = false;
    drafting.autonomy_tier = AutonomyTier::L3;
    assert!(reduce(&drafting, &RunCommand::ApproveBlueprint, &agent()).is_ok(), "L3 without the policy flag");
    drafting.require_human_blueprint_approval = true;
    assert_eq!(reduce(&drafting, &RunCommand::ApproveBlueprint, &agent()), Err(Rejection::HumanApprovalRequired));
    assert_eq!(
        reduce(&drafting, &RunCommand::ApproveBlueprint, &Actor::System("s".into())),
        Err(Rejection::HumanApprovalRequired)
    );
    assert!(reduce(&drafting, &RunCommand::ApproveBlueprint, &person()).is_ok());
}

const TASK_EDGES: &[(TaskState, TaskState)] = &[
    (TaskState::Pending, TaskState::Ready),
    (TaskState::Pending, TaskState::Cancelled),
    (TaskState::Ready, TaskState::Running),
    (TaskState::Ready, TaskState::Cancelled),
    (TaskState::Running, TaskState::Verifying),
    (TaskState::Running, TaskState::Failed),
    (TaskState::Running, TaskState::Cancelled),
    (TaskState::Verifying, TaskState::PrOpen),
    (TaskState::Verifying, TaskState::Failed),
    (TaskState::Verifying, TaskState::Running),
    (TaskState::Verifying, TaskState::Cancelled),
    (TaskState::PrOpen, TaskState::Verifying),
    (TaskState::PrOpen, TaskState::Merged),
    (TaskState::PrOpen, TaskState::Failed),
    (TaskState::PrOpen, TaskState::Cancelled),
    (TaskState::Failed, TaskState::Ready),
    (TaskState::Failed, TaskState::Cancelled),
];

#[test]
fn every_task_state_pair_matches_the_edge_list() {
    for &from in TaskState::ALL {
        for &to in TaskState::ALL {
            let result = task_transition(from, to, 0, 3);
            if TASK_EDGES.contains(&(from, to)) {
                assert_eq!(result, Ok(()), "{from} -> {to}");
            } else {
                assert_eq!(result, Err(Rejection::InvalidTaskTransition { from, to }), "{from} -> {to}");
            }
        }
    }
}

#[test]
fn failed_task_retries_only_below_max_attempts() {
    assert_eq!(task_transition(TaskState::Failed, TaskState::Ready, 2, 3), Ok(()));
    assert_eq!(
        task_transition(TaskState::Failed, TaskState::Ready, 3, 3),
        Err(Rejection::AttemptsExhausted { attempt: 3, max_attempts: 3 })
    );
    assert_eq!(
        task_transition(TaskState::Failed, TaskState::Ready, 4, 3),
        Err(Rejection::AttemptsExhausted { attempt: 4, max_attempts: 3 })
    );
    // The attempt budget gates retries and reworks, not a first start.
    assert_eq!(task_transition(TaskState::Ready, TaskState::Running, 9, 3), Ok(()));
}

#[test]
fn rework_spends_an_attempt_and_stops_at_the_budget() {
    assert_eq!(task_transition(TaskState::Verifying, TaskState::Running, 2, 3), Ok(()));
    assert_eq!(
        task_transition(TaskState::Verifying, TaskState::Running, 3, 3),
        Err(Rejection::AttemptsExhausted { attempt: 3, max_attempts: 3 })
    );
    assert!(starts_attempt(TaskState::Ready, TaskState::Running));
    assert!(starts_attempt(TaskState::Verifying, TaskState::Running));
    for &from in TaskState::ALL {
        for &to in TaskState::ALL {
            let expected = matches!((from, to), (TaskState::Ready, TaskState::Running) | (TaskState::Verifying, TaskState::Running));
            assert_eq!(starts_attempt(from, to), expected, "{from} -> {to}");
        }
    }
    // Everything short of merged can be cancelled when a run stops.
    for from in [TaskState::Pending, TaskState::Ready, TaskState::Running, TaskState::Verifying, TaskState::PrOpen, TaskState::Failed] {
        assert_eq!(task_transition(from, TaskState::Cancelled, 3, 3), Ok(()), "{from}");
    }
}

#[test]
fn a_rebased_pull_request_is_verified_again_without_using_an_attempt() {
    assert_eq!(task_transition(TaskState::PrOpen, TaskState::Verifying, 3, 3), Ok(()), "even with no attempts left");
    assert!(!starts_attempt(TaskState::PrOpen, TaskState::Verifying));
}

#[test]
fn l0_and_l1_wait_for_a_person_at_every_stage() {
    for tier in [AutonomyTier::L0, AutonomyTier::L1] {
        let mut snapshot = run(RunStage::Build);
        snapshot.autonomy_tier = tier;
        for actor in [agent(), Actor::System("s".into())] {
            assert_eq!(
                reduce(&snapshot, &RunCommand::Advance { to: RunStage::Verify }, &actor),
                Err(Rejection::StageNeedsPerson { tier }),
                "{tier}"
            );
        }
        assert_eq!(reduce(&snapshot, &RunCommand::Advance { to: RunStage::Verify }, &person()).unwrap().stage, RunStage::Verify);
    }
    for tier in [AutonomyTier::L2, AutonomyTier::L3, AutonomyTier::L4] {
        let mut snapshot = run(RunStage::Build);
        snapshot.autonomy_tier = tier;
        assert!(reduce(&snapshot, &RunCommand::Advance { to: RunStage::Verify }, &agent()).is_ok(), "{tier}");
    }
    // An invalid edge is still reported as such, whoever asks.
    let mut low = run(RunStage::Build);
    low.autonomy_tier = AutonomyTier::L0;
    assert_eq!(
        reduce(&low, &RunCommand::Advance { to: RunStage::Done }, &agent()),
        Err(Rejection::InvalidStageTransition { from: RunStage::Build, to: RunStage::Done })
    );
}

#[test]
fn only_a_person_resumes_a_paused_run() {
    let paused = reduce(&run(RunStage::Build), &RunCommand::Pause, &agent()).unwrap();
    for actor in [agent(), Actor::System("s".into())] {
        assert_eq!(reduce(&paused, &RunCommand::Resume, &actor), Err(Rejection::ResumeNeedsPerson));
    }
    assert_eq!(reduce(&paused, &RunCommand::Resume, &person()).unwrap().overlay, RunOverlay::Running);
}

#[test]
fn up_to_l2_only_a_person_approves_the_blueprint() {
    for tier in AutonomyTier::ALL.iter().copied() {
        let mut drafting = run(RunStage::Blueprint);
        drafting.blueprint_approved = false;
        drafting.autonomy_tier = tier;
        let by_agent = reduce(&drafting, &RunCommand::ApproveBlueprint, &agent());
        if tier <= AutonomyTier::L2 {
            assert_eq!(by_agent, Err(Rejection::HumanApprovalRequired), "{tier}");
            assert!(needs_person_to_approve(&drafting));
        } else {
            assert!(by_agent.is_ok(), "{tier}");
            assert!(!needs_person_to_approve(&drafting));
        }
        assert!(reduce(&drafting, &RunCommand::ApproveBlueprint, &person()).is_ok(), "{tier}");
    }
}

#[test]
fn rejection_codes_are_stable_and_unique() {
    let all = [
        Rejection::InvalidStageTransition { from: RunStage::Shaping, to: RunStage::Done },
        Rejection::BlueprintNotApproved,
        Rejection::RunNotRunning { overlay: RunOverlay::Paused },
        Rejection::InvalidOverlayTransition { from: RunOverlay::Running, to: RunOverlay::Running },
        Rejection::RunTerminal,
        Rejection::SelfPromotion { from: AutonomyTier::L1, to: AutonomyTier::L2 },
        Rejection::TierAbovePolicy { requested: AutonomyTier::L4, ceiling: AutonomyTier::L2 },
        Rejection::WrongStage { expected: RunStage::Blueprint, actual: RunStage::Build },
        Rejection::BlueprintAlreadyApproved,
        Rejection::HumanApprovalRequired,
        Rejection::InvalidTaskTransition { from: TaskState::Merged, to: TaskState::Ready },
        Rejection::AttemptsExhausted { attempt: 3, max_attempts: 3 },
        Rejection::StageNeedsPerson { tier: AutonomyTier::L1 },
        Rejection::ResumeNeedsPerson,
    ];
    let codes: HashSet<&str> = all.iter().map(Rejection::code).collect();
    assert_eq!(codes.len(), all.len());
    assert_eq!(all[0].code(), "invalid_stage_transition");
    assert_eq!(all[5].code(), "self_promotion");
    assert_eq!(all[6].code(), "tier_above_policy");
    for rejection in all {
        assert!(rejection.code().chars().all(|c| c.is_ascii_lowercase() || c == '_'));
        assert!(!rejection.to_string().is_empty());
    }
    assert_eq!(
        Rejection::TierAbovePolicy { requested: AutonomyTier::L4, ceiling: AutonomyTier::L2 }.to_string(),
        "Policy allows at most l2; l4 was asked for."
    );
}

#[test]
fn actor_labels_name_the_kind() {
    assert_eq!(person().label(), "person:p");
    assert_eq!(agent().label(), "agent:a");
    assert_eq!(Actor::System("outbox".into()).label(), "system:outbox");
    assert_eq!(agent().id(), "a");
    assert!(person().is_person());
    assert!(!agent().is_person());
}

#[test]
fn event_kinds_are_distinct() {
    let kinds: HashSet<&str> = [
        RunCommand::Advance { to: RunStage::Build },
        RunCommand::Pause,
        RunCommand::Resume,
        RunCommand::Stop,
        RunCommand::Fail,
        RunCommand::SetAutonomyTier { tier: AutonomyTier::L0 },
        RunCommand::ApproveBlueprint,
    ]
    .iter()
    .map(RunCommand::event_kind)
    .collect();
    assert_eq!(kinds.len(), 7);
}
