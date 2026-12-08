//! The Auto run turn-end decision on raw bytes: a chat starts in an arbitrary
//! Auto state (or is a normal chat) and its live turn handler reports an
//! arbitrary sequence of frame batches. Whatever arrives, a normal chat, a
//! worker, a steer's redirect, a compaction turn, a prompt-control pause, a
//! late end of an earlier turn and any chat not `running` never settle; a Stop never yields a failure; a
//! failed turn never yields a completion; and once a run settles, nothing
//! after it settles it again.
#![no_main]

use bridge_core::auto_run::{turn_outcome, AutoRunState, TurnEnd, TurnOutcome};
use libfuzzer_sys::fuzz_target;

const STATES: [AutoRunState; 7] = [
    AutoRunState::Planning,
    AutoRunState::AwaitingPlanApproval,
    AutoRunState::Running,
    AutoRunState::Verifying,
    AutoRunState::Completed,
    AutoRunState::Failed,
    AutoRunState::Cancelled,
];

fn state(byte: u8) -> Option<AutoRunState> {
    let index = byte as usize % (STATES.len() + 1);
    STATES.get(index).copied()
}

fn turn(flags: u8, depth: u8) -> TurnEnd {
    let bit = |n: u8| flags & (1 << n) != 0;
    TurnEnd {
        // Mostly the chat itself, sometimes a worker or a corrupt row.
        depth: match depth % 4 {
            0 | 1 => 0,
            2 => i64::from(depth),
            _ => -i64::from(depth),
        },
        turn_completed: bit(0),
        turn_failed: bit(1),
        redirected: bit(2),
        stop_requested: bit(3),
        checkpoint_turn: bit(4),
        prompt_control_turn: bit(5),
        stale_turn: bit(6),
    }
}

fuzz_target!(|data: &[u8]| {
    let Some((&head, frames)) = data.split_first() else {
        return;
    };
    let auto_mode = head & 0x80 != 0;
    let mut current = state(head & 0x7f);
    let mut settled = false;
    for pair in frames.chunks_exact(2) {
        let end = turn(pair[0], pair[1]);
        let outcome = turn_outcome(auto_mode, current, end);
        if let Some(outcome) = outcome {
            assert!(auto_mode, "a normal chat settled: {end:?}");
            assert_eq!(current, Some(AutoRunState::Running), "settled outside running");
            assert_eq!(end.depth, 0, "a worker settled the run");
            assert!(end.turn_completed, "settled mid-turn");
            assert!(!end.redirected, "a steer's redirect settled the run");
            assert!(!end.checkpoint_turn, "a compaction turn settled the run");
            assert!(!end.stop_requested, "a Stop settled the run");
            assert!(!end.stale_turn, "a late end of an earlier turn settled the run");
            assert!(!settled, "a settled run settled again");
            match outcome {
                TurnOutcome::Completed => {
                    assert!(!end.turn_failed, "a failed turn completed the run");
                    assert!(!end.prompt_control_turn, "a prompt-control pause completed the run");
                }
                TurnOutcome::Failed => assert!(end.turn_failed, "a clean turn failed the run"),
            }
            current = Some(outcome.state());
            settled = true;
        } else if auto_mode
            && current == Some(AutoRunState::Running)
            && end.depth == 0
            && end.turn_completed
            && !end.redirected
            && !end.stop_requested
            && !end.checkpoint_turn
            && !end.stale_turn
            && (end.turn_failed || !end.prompt_control_turn)
        {
            panic!("a run's own turn ended and nothing settled it: {end:?}");
        }
    }
});
