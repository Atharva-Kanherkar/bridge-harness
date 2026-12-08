# fix/compact-300k-subagent-suggestions: Test Contract

Three faults found in a read of 30 days of the local Bridge database.

## Functional Behavior

### 1. Early compaction is on by default, at 300,000 tokens, for each harness that can compact

- With no stored switch row, early compaction is on. A stored `{"enabled":false}` keeps it off, and a row that cannot be read keeps it off.
- The threshold is 300,000 used tokens. A bound reading at 299,999 does not fire, and one at 300,000 fires.
- The threshold is one token count for each model. As a share of the window it is 30% of 1,000,000, about 63% of 475,000 and 75% of 400,000. A window below 300,000 never reaches it, and the harness's own compaction covers that model.
- The rule has no harness list. A harness fires when its runtime reports native compaction, so OpenCode is in scope. A harness with no native compaction gets the `unsupported` suppression and no dispatch.
- A reading of a harness other than Claude binds by turn id, as Codex does. A Claude reading still binds by source and time.
- A reading whose used tokens exceed its own window is not trusted and never fires.
- The scope stays a top-level direct chat. Orchestrators, workers and subagents get no early compaction.
- A chat can still opt out, and the global switch can still turn the feature off.
- The settings text says that it is on by default and names the threshold.

### 2. A slow tool call of the chat is not a subagent

- A Claude `tool_progress` frame whose `parent_tool_use_id` names an open tool call of the chat that is not `Agent` or `Task` is progress of that call. It carries no subagent tag, so no child session is made.
- Its item id is the id of the parent call, so the progress updates the call that is open and makes no second item.
- The same frame for a tool call that a subagent made goes to that subagent, not to a new child.
- A frame whose parent is an `Agent` or `Task` call, or an id that the chat does not know, still goes to the child of that id.

### 3. The composer suggestion session is small, and a slow turn is not a failed session

- The composer profile is private: on Claude the session starts with no tools, with its own instructions and with no transcript on disk.
- A draft with no natural continuation gets the reply `<none>`, and Bridge returns an empty suggestion for it. The model never has to send an empty reply.
- The first turn of a new session gets 12 more seconds, so the start of the process does not use the 8 seconds of the turn.
- A turn that ends at its deadline with no text still returns an error to the caller, and the session is stopped. Its row gets the status `interrupted`, not `failed`.
- A provider error, a tool attempt and a process that ended keep the status `failed`.
- Each failed or timed out turn writes one line to the daemon log with the profile label and the reason. The line holds no draft text.

## Unit Tests

`bridge-core`, `early_compaction::tests`:
- `the_threshold_is_300k_tokens`: `THRESHOLD_TOKENS == 300_000`, fires at the threshold and not one below.
- `fires_for_a_harness_that_can_compact`: an OpenCode chat with `WholeConversation` support and a reading bound by turn id fires.
- `suppresses_unsupported_for_a_harness_that_cannot_compact`: an ACP harness with `Unsupported` gets `unsupported`.
- `a_reading_above_its_window_never_fires`: used 1,200,000 of 1,000,000 gives `reading_mismatch`.
- The existing table tests pass with the new threshold.

`bridge-core`, `early_compaction_settings::tests`:
- `the_switch_is_on_when_absent`: no row gives `global_enabled: true` and the memory flag on.
- `a_saved_off_switch_stays_off`, `a_damaged_row_reads_as_off`.
- `a_configuration_reset_returns_to_the_default`: after a reset the switch is on.

`bridge-core`, `agent::tests`:
- `a_heartbeat_of_the_chats_own_tool_call_is_not_a_subagent`: `tool_use` for `mcp__bridge__notes_create`, then `tool_progress` with `tool_use_id: "<id>-heartbeat-0"` and `parent_tool_use_id: "<id>"` gives events with no `subagent` tag and the item id `<id>`.
- `a_heartbeat_of_an_agent_call_or_of_a_subagents_tool_stays_with_the_subagent`.
- `claude_child_messages_tools_and_progress_are_attributed` still passes.

`bridge-core`, `harness_subagents::tests`:
- `a_slow_tool_call_makes_no_child_row`: routing the events of the heartbeat frame leaves zero `harness_subagent` rows.

`bridge-core`, `suggestion_engine::tests`:
- `the_composer_profile_is_private`.
- `the_no_suggestion_reply_trims_to_empty`: `<none>` and ` <none>\n` give `""`, and text that only contains `<none>` inside a sentence stays.
- `the_first_turn_of_a_session_gets_the_cold_start_allowance`: the deadline of turn 0 is timeout plus 12 s, and of a later turn the timeout only.
- `a_timed_out_turn_settles_the_session_as_interrupted_not_failed` and `a_provider_error_settles_the_session_as_failed`.

Frontend (`vitest`):
- `EarlyCompactionSetting.test.tsx`, `settingsSearch.test.ts`, `SettingsScreen.test.tsx`, `BridgeSidebar.test.tsx` pass with the new text.

## Integration / Functional Tests

- `live_turn::tests`: the existing sweep tests pass. An OpenCode turn now gives a due mark, and a mark that binds no reading sends nothing. The offline eval case `an opencode chat fires, because its runtime can compact` covers the fire.
- `live_turn::tests::with_the_switch_off_send_frame_and_manual_compaction_traces_are_unchanged` passes with its recorded trace unchanged.
- `cargo test -p bridge-core --lib early_compaction suggestion_engine harness_subagents agent::` passes.

## Smoke Tests

- `bun run lint` and `node scripts/clippy-ratchet.mjs` report nothing new.
- `bunx tsc --noEmit -p .` passes.
- Known and not from this change: `live_turn::tests::send_latency::auto_gate::approving_the_plan_starts_the_run_and_nothing_starts_before_it` fails on `origin/main` at `f3049eb0e` too.

## E2E Tests

N/A in this change. The live early compaction eval (`BRIDGE_EARLY_COMPACTION_EVAL`) runs real Claude and Codex chats and is not part of this PR.

## Manual / cURL Tests

After installing a build with this change:

```sql
-- Early compaction now fires: rows appear for chats above 300,000 tokens.
SELECT harness, outcome, trigger_used_tokens, next_used_tokens FROM early_compaction_attempts ORDER BY created_at DESC LIMIT 10;
-- No new one-entry "Claude subagent" rows closed by the process exit.
SELECT count(*) FROM sessions WHERE kind='harness_subagent' AND title='Claude subagent' AND status='interrupted' AND started_at > datetime('now','-1 day');
-- Suggestion sessions: the failed share falls from 44%.
SELECT status, count(*) FROM sessions WHERE kind='suggestion' AND label='Suggestions' AND started_at > datetime('now','-1 day') GROUP BY 1;
```
