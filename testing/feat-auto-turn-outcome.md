# Auto run outcome on the chat path: test contract

An approved Auto chat whose plan runs as an ordinary chat turn used to stay in
`running` forever. This contract covers moving it out of `running` when that
turn ends, and showing the outcome. Runs inside a sandbox settle themselves
through the sandbox launcher and are not covered here, but the screen reads
both through the same `auto.run_completed` event.

## Which turn end settles a run

`auto_run::turn_outcome` is a pure function of the chat's state and the turn
end's flags. It settles only an Auto chat in `running`, at depth 0, whose turn
ended. A redirect, a pending stop and a context checkpoint never settle. A
prompt-control pause settles only when it failed. A failed turn gives
`failed`, anything else `completed`. There is no `verifying` step yet.

- Tests: `auto_run::tests::turn_outcome_settles_only_a_running_auto_chat_at_depth_zero`,
  `turn_outcome_skips_frames_that_do_not_end_the_run`,
  `turn_outcome_invariants_hold_for_every_flag_combination` (8 states by 256
  flag sets), `turn_outcome_maps_to_terminal_states`.
- Fuzz target: `src-tauri/bridge-core/fuzz/fuzz_targets/auto_turn_outcome.rs`
  checks the same invariants over arbitrary turn-end sequences and that
  nothing settles twice.

## Settling

`auto_run::settle_turn` re-reads the state, does nothing unless the chat is
Auto and `running` or `verifying`, and in one transaction sets the final
state, clears `auto_non_interactive` and writes one durable
`auto.run_completed` event (`data.source = "host"`).

- Tests: `settle_turn_leaves_a_normal_chat_untouched`,
  `settle_turn_ignores_auto_chats_that_are_not_running`,
  `settle_turn_completes_a_running_run_with_one_event` (exact payload, and the
  state survives reopening the store),
  `settle_turn_fails_a_running_run_and_records_the_error`,
  `settle_turn_gives_a_failure_without_words_a_default_and_reads_verifying`,
  `settle_turn_without_an_approved_plan_names_the_run_by_turn`,
  `settle_host_turn_applies_the_turn_flags`,
  `only_a_running_or_verifying_auto_run_counts_as_in_progress`.

## The live turn, end to end (fake adapter)

In `live_turn::tests::send_latency::auto_gate`:

- clean end: `a_clean_turn_end_completes_the_run_once`
- adapter error: `an_adapter_error_fails_the_run_with_its_words`
- stop: `stopping_a_running_run_cancels_it_and_never_fails_it`,
  `stopping_the_session_cancels_the_run`,
  `a_pending_stop_keeps_an_interrupted_turn_end_from_settling_the_run`
- not settled: `a_redirected_turn_keeps_the_run_going`,
  `a_checkpoint_turn_end_leaves_the_run_running`,
  `a_prompt_control_pause_leaves_the_run_running`,
  `a_normal_chat_turn_end_is_untouched`
- the harness exits mid-run: `the_harness_exiting_mid_run_fails_it`
- follow-ups: `a_follow_up_resumes_a_completed_run_and_settles_it_again`,
  `a_command_bridge_answers_leaves_a_completed_run_completed`,
  `a_follow_up_the_provider_never_takes_fails_the_resumed_run`,
  `a_queued_follow_up_resumes_the_run_it_waited_behind`,
  `a_queued_follow_up_the_provider_refuses_fails_the_resumed_run`,
  `an_image_refused_from_the_queue_leaves_a_completed_run_completed`,
  `a_follow_up_the_provider_took_keeps_the_run_running_when_recording_it_fails`,
  `a_steer_the_provider_refuses_keeps_the_resumed_run_running`,
  `a_steer_lost_in_transport_leaves_a_running_run_to_its_turn`,
  `a_redirect_whose_steer_never_lands_fails_the_run`
- races: `a_stop_after_the_turn_failed_leaves_the_run_failed` (whichever
  reaches the store first wins), `a_stop_that_cannot_claim_the_session_cancels_nothing`,
  `a_late_end_of_an_earlier_turn_does_not_settle_the_running_one`
- the stall watchdog: `a_stalled_turn_fails_the_run`

## Restart

At boot, Auto chats left in `running` or `verifying` are marked `failed` with
"Interrupted when Bridge closed."

- Tests: `auto_run::tests::fail_interrupted_runs_fails_running_and_verifying_runs_only`,
  `runtime::tests::boot_fails_auto_runs_a_previous_process_left_running`.

## Screen

- `src/transcript/autoRunOutcome.test.ts`: the codec reads both the chat-path
  and the sandbox shapes, an unknown or missing status reads as `failed`; the
  reducer puts the outcome on the named plan card, else the latest approved
  one, else a small run row; normal chats are untouched; a seeded randomized
  test (500 rounds) never throws and only lets valid statuses through.
- `src/components/AutoPlanCard.test.tsx`: label, text and tone per outcome,
  the failure text, the branch, an unknown outcome ignored, the run row.
- `src/components/SessionModeToggle.test.tsx`: the toolbar pill for every
  state, nothing for an unknown one.
- `src/api.test.ts`: the mock run ends `completed` with one event.
