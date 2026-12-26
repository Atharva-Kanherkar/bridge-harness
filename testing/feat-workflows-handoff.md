# feat/workflows-handoff - Test Contract

Locked before implementation. Issue: Workflows P3.0, hand-off to Claude Code's
own scheduler. This contract covers the core engine only: which workflows may
be handed off, what each refusal says, and what the trigger engine does while a
workflow is handed off. The `workflows/*` wire methods, the Workflows page
controls, applying the edit rule on save, and Codex are later slices.

The rule the whole feature rests on: two schedulers never run the same
occasion. A workflow that is handed off is not also fired by Bridge.

## What may be handed off

Hand-off fails closed. A workflow is accepted only when every condition below
holds, and the first condition it fails names the refusal.

| ID | Expectation |
|----|-------------|
| H1 | The workflow is turned on, approved, and not shared by a team or organization. A shared workflow is refused: a hand-off is personal, and the native task lives in one person's home folder. |
| H2 | Its trigger is a schedule. Manual and event triggers are refused, because a native task is a cron line and nothing else. |
| H3 | Its schedule's timezone is this Mac's timezone. Claude Code reads its cron on the local wall clock and the task file carries no zone, so a workflow in another zone is refused by name rather than silently moved. |
| H4 | It has exactly one step, that step runs on Claude, and the step is an agent turn rather than an action Bridge performs itself. |
| H5 | It has no project and no worktree, at the workflow or at the step. The task file carries no working directory. |
| H6 | It has no connector grants and no "always allow" tool identities. The task file carries no connector allowlist, so a grant could not be held to. |
| H7 | A refusal names what was wrong in one sentence and writes nothing: no row, no task file change. |

Budget ceilings, the notify choice and the model are Bridge's own and do not
travel. A handed-off workflow runs under Claude Code's settings, which is why
nothing whose authority Bridge had to grant may be handed off.

## Hand-off and take-back

| ID | Expectation |
|----|-------------|
| H8 | `hand_off` chooses the native task's id, inserts the `workflow_handoffs` row holding it, and only then writes the native task under that id. The window between them misses a run rather than doubling one, and no crash leaves a native task Bridge cannot name. |
| H9 | When the native write of a first hand-off fails, the row is removed and the error is returned, so Bridge schedules as before. When a repeated one fails, the row stays, because the earlier task may still be live. |
| H10 | Handing the same workflow off again never writes a second task: it writes the missing one after a crash, and otherwise updates the task in place to the workflow's current revision. |
| H11 | `take_back` deletes the native task, then the row, then moves the workflow's `updated_at` to now so Bridge does not catch up the slots the native scheduler already ran. |
| H12 | A task already deleted by hand is not an error: when the task file is readable and the task is gone, take-back removes the row anyway. |
| H13 | When the task file cannot be read, take-back fails and the row stays, because Bridge cannot tell whether a native task is still live. |
| H14 | Taking back a workflow that was never handed off changes nothing and reports that there was nothing to take back. |
| H15 | Deleting a workflow takes it back first, so no native task outlives the workflow it came from. |

## Edit, turn-off and delete

The rule for a workflow that changes while it is handed off. Deletion is applied
in this slice (H15). Edits and turning off are applied by the slice that adds
the wire methods; until then nothing outside the tests can hand a workflow off.

- An edit that still qualifies and is still approved updates the native task in place, by calling `hand_off` again.
- An edit that no longer qualifies, or that waits for approval, takes the workflow back.
- Turning the workflow off, or sharing it, takes it back.
- A deletion that arrives through sync must take it back before the row goes, as a local one does.
- Claude Code expires a recurring task some weeks after it was created. The slice that adds the wire methods must notice a task that is gone and take the workflow back, or it would never run again.

## While handed off

| ID | Expectation |
|----|-------------|
| H16 | `due_occasions` returns no occasion for a handed-off workflow, however many slots passed. |
| H17 | `next_run_at` is empty for a handed-off workflow: Bridge is not the one who will run it. |
| H18 | `claim` refuses a schedule or catch-up occasion for a handed-off workflow, with a reason naming the hand-off. No run row, skipped or otherwise, is written. |
| H19 | Run now still works. A person pressing it means this Mac, now. |
| H20 | After take-back, Bridge schedules again from the take-back instant: the slots that passed while the workflow was handed off produce no catch-up. |

## Persistence

| ID | Expectation |
|----|-------------|
| H21 | Migration 151 creates `workflow_handoffs` idempotently, keyed by workflow id, one row per workflow, recording the provider, the native task id, the revision, the cron and the timezone handed over. |
| H22 | Bridge stores no claude.ai or ChatGPT token. The only thing written outside the database is Claude Code's own `scheduled_tasks.json`, through `automations`. |

## Tests

- `bridge-core`: `workflow_handoff.rs` units. Table-driven refusals for H1 to H7, and hand-off and take-back against a temporary home as the `automations` backend for H8 to H14, including the crash window and an unreadable task file.
- `bridge-core`: H15 is `api::delete_workflow` taking the hand-off back before the workflow row goes, and the table's foreign key behind it.
- `bridge-core`: `workflow_trigger.rs` units for H16 to H20, including a tick that claims nothing for a handed-off workflow and a take-back after missed slots that claims no catch-up.
- `bridge-core`: `store.rs` migration 151 test for H21.
- Gates: `cargo test -p bridge-core`, clippy.
