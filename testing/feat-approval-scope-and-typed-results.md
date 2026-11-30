# Approval cards that say what they grant, and typed results shown as typed

## The write-scope approval card
- It leads with what approving does: "Lets this worker write to these paths for this turn", with the paths below. A worker that named no paths gets "Lets this worker write to the whole worktree for this turn" and the existing "No path limit (the worker named none)" line.
- The write mode and the role the approval already carries are shown as plain labelled values. A value the approval does not carry renders nothing.
- Buttons keep their labels (Decline, Allow once). The approval lifetime, scope and policy decision are unchanged.

## The mirrored approval on the parent chat
- When the host can answer for the worker, the mirrored block offers Allow once and Decline, and keeps "Open worker" as a secondary action. Without the host handler it is the old "Open worker to approve" hop; on a read-only transcript there are no inline buttons.
- The inline buttons resolve the worker's own approval (its session and event id), never the parent's. While the answer is in flight both buttons are disabled and the pressed one is loading; a failure is said under them.
- The worker's approval id is read from the worker's own events when the button is pressed. A prompt change, or a provider permission that offers named options, is not answerable inline and stays on the worker's card.

## Typed results
- The worker pane's result card shows risks and remaining work, then decisions, then the suggested next step (action, proposed role, task). A field with no content renders no heading and no filler. A bare "finish" suggestion is not shown.
- The orchestrator's "Worker finished" row, and the same row inside a fan-out card, shows the reported status, the number of files changed and the checks that passed or failed. A fact the worker did not report is left out.
- A failed or unreadable result keeps its existing failure row.

Verification: component cases in `AgentChat`, `AgentConversation`, `FanOutCard` and `WorkerControls` tests for a full, a minimal and a failed result; the card copy with and without a path limit; the inline answer resolving the worker's id; `workerApproval.test.ts` for the lookup.
