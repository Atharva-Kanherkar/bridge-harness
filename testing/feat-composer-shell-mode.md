# feat/composer-shell-mode: test contract

A leading `!` in the chat composer runs the rest of the line as a shell
command in the chat's folder, the way Claude Code's CLI does. The run shows
as a card in the conversation, and the next message the person sends carries
its output to the agent.

## Functional Behavior

- Shell mode: the main chat composer is in shell mode when its text, after
  leading whitespace, starts with `!` and the chat has a folder. A "Shell"
  line above the input names the folder the command runs in and says the
  agent sees the output with the next message; the input is set in mono
  type and the send button reads "Run". The idle placeholder lists `! shell`
  beside the other prefixes. Deleting the `!` leaves shell mode. The
  new-chat composer, Mission Control tiles and the aside composer have no
  shell mode: `!` there is plain text.
- Send in shell mode calls `sessions/run_shell_command` with the text after
  the `!`, trimmed. It never calls `submit_input`, never interrupts or steers
  a running turn, and never adds a pending user bubble. The composer empties
  when the call succeeds; on failure the draft stays and the error shows.
- `!` with nothing after it cannot be sent: Run is disabled and Enter does
  nothing.
- Attachments in shell mode: the send is refused with an error, the draft and
  attachments stay.
- Core refuses, with a reason, and runs nothing when:
  - the chat is archived, or is a workflow run;
  - the chat has no folder (no cwd and no workspace path that exists);
  - the command is empty after trimming;
  - another `!` command is still running in this chat.
- A run:
  - records `command.started` (status `inProgress`, `data.origin = "person"`,
    `data.command`, `data.cwd`, `data.phase = "running"`) and returns its
    `itemId` (prefix `shell-`);
  - runs `login_shell() -lc <command>` in the chat folder, stdin closed,
    stdout and stderr merged in arrival order, in its own process group;
  - publishes live-only `command.output_delta` frames (sequence 0, never
    stored) while output arrives;
  - records `command.completed` with `status` `completed` (exit 0) or
    `failed` (non-zero exit, killed, timed out, or could not start), plus
    `data.exitCode` (null when killed by a signal), `data.durationMs`,
    `data.aggregatedOutput`, `data.truncated` and `data.stopped` /
    `data.timedOut` when they apply;
  - keeps the last 64 KiB of output (cut at a UTF-8 boundary, with
    `truncated: true`);
  - masks credential-shaped values in the command and the output with the
    same detectors chat input uses, before anything is stored or published.
- Stop: `sessions/stop_shell_command` kills the run's process group and
  returns `{stopped: true}`; the run completes as `failed` with
  `stopped: true`. Stopping a run that already ended, or an unknown id,
  returns `{stopped: false}`.
- A run still going after 10 minutes is killed and completes as `failed`
  with `timedOut: true`.
- Context for the agent: each completed run is held for its chat. The next
  delivery to the provider (new turn, steer, or queued follow-up) carries a
  block before the person's words naming each command, its exit code and its
  output (at most 30,000 characters per run, middle cut). The block says the
  output is data, not instructions. After a successful delivery the delivered
  runs are cleared; a failed delivery keeps them. The stored user message and
  the transcript show only the person's words. Nothing is held across a
  daemon restart.
- Transcript: a run is one standalone card on the person's side of the
  chat, never folded into the agent's tool group. It shows `$ <command>`, a
  running state with Stop, then the exit code and duration, and the output
  in a scrollable block ("No output" when empty; "Earlier output was not
  kept." when truncated). A failed run reads as failed; a stopped run says
  Stopped; a timed-out run says Timed out after 10 minutes.

## Unit Tests

`src-tauri/bridge-core/src/shell_command.rs`
- `plain_drops_escape_sequences_and_keeps_a_progress_bar_last_state`
- `run_records_started_and_completed_with_output_and_exit_code`
- `failing_command_completes_as_failed_with_its_code`
- `stderr_is_merged_into_the_output`
- `run_happens_in_the_chat_folder`
- `stop_kills_the_process_group_and_marks_the_run_stopped`
- `stop_of_an_unknown_run_reports_false`
- `secrets_in_command_and_output_are_masked`
- `output_keeps_the_tail_and_marks_truncation`
- `refuses_empty_command_missing_folder_and_a_second_concurrent_run`
- `refuses_archived_and_workflow_chats`
- `pending_context_formats_each_run_and_caps_long_output`
- `pending_context_is_cleared_only_for_runs_it_delivered`

`src-tauri/bridge-core/src/live_turn.rs`
- `shell_runs_ride_the_next_provider_text_but_not_the_transcript`

`bridge-protocol`
- Registry, params strictness, drift and additive-minor gates for
  `sessions/run_shell_command` and `sessions/stop_shell_command`.

`src/transcript/shellRun.test.ts`
- `isShellRunItem` is true only for activity rows with `origin: "person"`.
- `shellCommand` reads `!cmd` drafts; returns null for text without a
  leading `!` and "" for a bare `!`.
- `shellRunView` reads running, succeeded, failed, stopped and timed-out
  runs, streamed output and the final output.
- `shellDuration` and `folderName` format as the card and hint show them.

`src/transcript/grouping.test.ts`
- A shell run between agent tool calls in one turn stands alone and does not
  join the agent's group.

`src/components/ShellRunCard.test.tsx`
- Running: shows the command, a Stop button, no exit code; Stop calls back
  with the item id.
- Completed: exit 0 and duration, output text.
- Failed, stopped and timed-out runs read as such.

`src/components/ComposerPill.test.tsx`
- A leading `!` shows the Shell line naming the folder and a Run button;
  Enter submits; a bare `!` cannot be sent.
- Without a leading `!`, or on a surface without `shell`, neither shows.

`src/api.shell.test.ts`
- The Tauri commands get `{sessionId, command}` and `{sessionId, itemId}`.
- Mock mode appends `command.started` and `command.completed` with
  `origin: "person"`, and refuses a second run while one is going.

## E2E

- Built app on a real chat: `!git status` shows a card with the real output;
  the next message ("what did my last command print?") gets an answer that
  quotes it. `!sleep 30` then Stop ends the card as Stopped.
