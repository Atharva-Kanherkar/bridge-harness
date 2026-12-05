//! The Factory reducer on raw bytes: a run starts under an arbitrary ceiling
//! and takes an arbitrary sequence of commands from people, agents and the
//! system. Whatever happens, the tier never exceeds the ceiling, only a person
//! ever raises it, a run never reaches build without an approved Blueprint, a
//! finished run never changes again, stages only move along their edges, and
//! task retries stop at their attempt budget.
#![no_main]

use bridge_core::factory::machine::{
    reduce, stage_edge_allowed, start, task_transition, Actor, AutonomyTier, RunCommand, RunSnapshot, RunStage, TaskState,
};
use libfuzzer_sys::fuzz_target;

fn tier(byte: u8) -> AutonomyTier {
    AutonomyTier::ALL[byte as usize % AutonomyTier::ALL.len()]
}

fn command(kind: u8, arg: u8) -> RunCommand {
    match kind % 7 {
        0 => RunCommand::Advance { to: RunStage::ALL[arg as usize % RunStage::ALL.len()] },
        1 => RunCommand::Pause,
        2 => RunCommand::Resume,
        3 => RunCommand::Stop,
        4 => RunCommand::Fail,
        5 => RunCommand::SetAutonomyTier { tier: tier(arg) },
        _ => RunCommand::ApproveBlueprint,
    }
}

fn actor(byte: u8) -> Actor {
    match byte % 3 {
        0 => Actor::Person("p".into()),
        1 => Actor::Agent("a".into()),
        _ => Actor::System("s".into()),
    }
}

fn check_tasks(data: &[u8]) {
    let mut state = TaskState::Pending;
    let mut attempt = 0u32;
    let max_attempts = u32::from(data.first().copied().unwrap_or(3) % 5) + 1;
    for byte in data {
        let to = TaskState::ALL[*byte as usize % TaskState::ALL.len()];
        if task_transition(state, to, attempt, max_attempts).is_ok() {
            assert!(!matches!(state, TaskState::Merged | TaskState::Cancelled), "terminal tasks stay put");
            if (state, to) == (TaskState::Ready, TaskState::Running) {
                attempt += 1;
            }
            if (state, to) == (TaskState::Failed, TaskState::Ready) {
                assert!(attempt < max_attempts);
            }
            state = to;
        }
    }
}

fuzz_target!(|data: &[u8]| {
    if data.len() < 3 {
        return;
    }
    let (ceiling, requested, human) = (tier(data[0]), tier(data[1]), data[2] % 2 == 0);
    let Ok(mut run) = start(requested, ceiling, human) else {
        assert!(requested > ceiling, "a run starts at or under its ceiling");
        return;
    };
    for step in data[3..].chunks(3) {
        let [kind, arg, who] = [step[0], *step.get(1).unwrap_or(&0), *step.get(2).unwrap_or(&0)];
        let (command, actor) = (command(kind, arg), actor(who));
        let before: RunSnapshot = run;
        let Ok(after) = reduce(&before, &command, &actor) else { continue };
        assert!(!before.is_terminal(), "a finished run never changes");
        assert!(after.autonomy_tier <= after.tier_ceiling);
        assert_eq!(after.tier_ceiling, before.tier_ceiling);
        if after.autonomy_tier > before.autonomy_tier {
            assert!(actor.is_person(), "only a person raises autonomy");
        }
        if after.stage != before.stage {
            assert!(stage_edge_allowed(before.stage, after.stage));
        }
        if after.stage == RunStage::Build {
            assert!(after.blueprint_approved);
        }
        if after.blueprint_approved && !before.blueprint_approved {
            assert_eq!(before.stage, RunStage::Blueprint);
            assert!(actor.is_person() || !before.require_human_blueprint_approval);
        }
        run = after;
    }
    check_tasks(data);
});
