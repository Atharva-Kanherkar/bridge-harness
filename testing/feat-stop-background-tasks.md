# feat/stop-background-tasks: test contract

Issue #1560. People can stop a process an agent left running in the
background (a test run, a dev server, a watcher) from the Work pane, without
asking the agent, ending the chat or hunting for the pid.

## Functional Behavior

- Wire: `sessions/stop_background_task`, params `{ sessionId, itemId }`,
  result `{ stopped }`. Additive minor bump of `PROTOCOL_VERSION` (1.108).
  `stopped` is `true` when the provider accepted the request, `false` when the
  task had already ended (no open snapshot for that item). The result never
  says the process is gone: the provider's terminal event does.
- Resolution (`background_activity`): `(sessionId, itemId)` names the open
  background task in that chat, or in one of its `harness_subagent` children.
  It yields the session that owns the runtime (the parent for a child), the
  provider task id and the harness:
  - Claude: `data.taskId` of the snapshot (`background-task:<taskId>`).
  - Codex: `data.processId` of the stored `commandExecution` item, with the
    thread id of the session that recorded it (a child's own thread).
  - Unknown item or ended task: `stopped: false`, no provider call.
- Core (`live_turn::stop_background_task`):
  - Snapshots the provider request under the adapter map and runs it with no
    lock held (`run_provider_request`), like `stop_harness_subagent`.
  - Runtime gone: error "This chat's agent is no longer running…", and the
    existing recovery closes the row.
  - Provider cannot stop processes (default trait impl, OpenCode, ACP, Codex
    build without the method): error naming why, e.g. "This version of Codex
    cannot stop background processes". Never a silent no-op.
  - Records the stop request in memory per `(owning session, itemId)`. When
    that task's terminal snapshot arrives with status `failed` (Codex reports a
    killed command that way), it is stored as `stopped` with
    `data.stopped = true`. A task that completed on its own (`completed`)
    keeps its real outcome. Claude reports `stopped` itself.
  - Starts no turn, sends no message, does not interrupt a running turn, and
    leaves the chat's other tasks and runtime alone.
- Claude: adapter writes `{"type":"stop_background_task","task_id":…}`. The
  sidecar calls `run.stopTask(task_id)`; on rejection it writes
  `{"type":"system","subtype":"background_task_stop_failed","task_id","error"}`,
  never `subagent_stop_failed`.
- Codex: adapter writes `thread/backgroundTerminals/terminate`
  `{ threadId, processId }` with string request id
  `bridge-stop-background:<itemId>`. An error response becomes a stop failure
  for that item. `{ terminated: false }` also becomes one ("Codex no longer
  has this process") but only lands while the row is still open, so a process
  that exited on its own just closes; `{ terminated: true }` adds nothing (the
  exit event decides).
- A stop failure (either provider) is re-recorded as the task's open snapshot
  with `data.stopError = <reason>`, `data.stopFailedAt = <time>` and
  `data.progress = "Could not stop: …"`, so the row stays and says why,
  durably. A failure for a task that already closed is dropped.
- The UI keeps a failure it saw on the row until the row leaves or the person
  presses Stop again, so a later progress heartbeat does not erase it.
- UI (`WorkPane`):
  - Every row under "In the background" has a Stop button, a sibling of the
    row toggle (not nested), labelled `Stop <task label>`, keyboard reachable.
  - "Stop all" in the section header when two or more tasks run; it stops each
    visible task with its own request and reports each failure on its row.
  - Clicking Stop shows "Stopping…" on the row and disables its button until
    the row leaves or a failure arrives. Clicking Stop never toggles the row.
  - A failed request (sync error or `data.stopError`) shows the reason on the
    row in the destructive tone, and Stop is offered again.
  - When the row leaves, the composer shelf says "<name> · Stopped".
  - No confirmation dialog. Rows of a provider that cannot stop show the
    button; pressing it shows the reason (never silent).
- `BackgroundTaskView` gains `itemId` (the task's own item id, not the
  launcher's call id) and `stopError`.
- `backgroundOutcome` returns `stopped` for an item whose status is `stopped`
  even when it carries a non-zero exit code.

## Unit Tests

bridge-core (`background_activity`, `live_turn`, `agent`, adapters):
- `stop_target_resolves_a_claude_task_and_a_codex_process`: returns owner,
  provider id, harness for each.
- `stop_target_finds_a_childs_task_and_routes_to_the_parent_runtime`.
- `stop_target_is_none_for_an_ended_or_unknown_task`.
- `a_stop_failure_reopens_the_snapshot_with_the_reason`: stored entry keeps
  `inProgress`, carries `stopError`, row still counted open.
- `a_stopped_tasks_failed_exit_is_recorded_as_stopped` and
  `a_task_that_finished_first_keeps_its_outcome`.
- `stopping_a_background_task_runs_the_provider_call_outside_the_adapter_map`
  (the probe adapter panics if called under the map).
- `stopping_an_ended_task_makes_no_provider_call` → `stopped: false`.
- `stopping_without_a_runtime_explains_why` and
  `a_provider_without_process_stop_says_so`.
- Claude adapter request: `stop_background_task` frame with the task id.
- Codex adapter request: method, params, string request id.
- `codex_terminate_error_becomes_a_stop_failure_for_that_item`,
  `codex_terminate_not_found_is_a_stop_failure` and
  `codex_terminate_success_adds_no_event`.
- `claude_background_stop_failure_is_not_a_subagent_failure`.

Sidecar (`sidecar/claude-agent/test`):
- `stop_background_task` calls `stopTask` with the id; a rejection writes
  `background_task_stop_failed`, not `subagent_stop_failed`.

bridge-protocol:
- Method parses, params/result round-trip, `deny_unknown_fields`, additive
  version test `background_stop_is_additive_over_1_107`, schema drift test.

Frontend (vitest):
- `WorkPane.test.tsx`: Stop calls `onStopTask` with the task; Stop does not
  toggle the row; "Stopping…" while pending; failure text on the row and Stop
  offered again; "Stop all" only with ≥2 tasks and calls once per task, each
  failure on its own row; button has `aria-label="Stop <label>"`.
- `backgroundTasks.test.ts`: `itemId` is the task's identity even when `key`
  is the launcher call id; `stopError` read; `backgroundOutcome` stopped beats
  a non-zero exit.
- `api` mock: `stopBackgroundTask` closes the mock task as stopped.

## Integration / Functional Tests

- bridged dispatch routes `sessions/stop_background_task` (decode + reply).
- Tauri command contract tests: `cargo test -p bridge-deck --lib` unfiltered.
- `daemon_host` lane: the method is a Stop-lane method.

## Smoke Tests

- `bun run build`, `bunx tsc -b`, `bun run lint`, clippy ratchet.
- Mock backend (plain vite): open a demo chat with background work, Stop a
  row, see "Stopping…", row leaves, shelf says Stopped.

## E2E Tests

Live, against real providers on this Mac (sandboxed temp workspace):
- Claude chat idle after a reply, `sleep 600` backgrounded → Stop → OS process
  gone (`pgrep -f "sleep 600"` empty), row leaves with `stopped`.
- Codex chat, same.
- A command with children (`sh -c 'sleep 600 & sleep 600; wait'` or a dev
  server on a port) → no child left, port free.
- Another background task and the runtime keep running; a next message
  continues the same conversation.
- Stop while a turn is in flight does not interrupt that turn.

## Manual / cURL Tests

N/A for cURL (no HTTP surface). Manual: in the app, ask an agent to run
`sleep 600` in the background, open the Work pane, press Stop.
