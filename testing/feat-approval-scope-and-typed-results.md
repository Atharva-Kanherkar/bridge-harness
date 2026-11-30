# Approval cards that say what they grant, and typed results shown as typed

## The write-scope approval card
- It leads with what approving does. An accepted card makes its paths trusted for every delegation in that orchestrator turn, so the copy is "Lets workers delegated in this turn write to these paths", with the paths below. A card with no paths reads "Lets workers delegated in this turn write anywhere in their worktree" and keeps the well text "No path limit (the worker named none)".
- The write mode and the role the approval already carries are shown as plain labelled values. A value the approval does not carry renders nothing.
- Buttons keep their labels (Decline, Allow once). The approval lifetime, scope and policy decision are unchanged.

## Typed results
- The worker pane's result card shows risks and remaining work, then decisions, then the suggested next step. A field with no content renders no heading and no filler; list items are trimmed and blank ones dropped.
- "Suggested next step" renders only when the result carries a suggested role or task. A bare next action is the host's default, not the worker's suggestion.
- The orchestrator's "Worker finished" row, and the same row inside a fan-out card, shows the reported status, the files changed and the checks: "2 checks passing", "2 checks passing · 1 skipped", "1 of 3 checks failing". Skipped checks are named separately and never counted as passing.
- Files and checks come from the runtime's latest result, so they appear only on the newest result row of that worker; older rows show the status alone.
- A failed or unreadable result keeps its existing failure row. The mirrored approval block on the parent chat is unchanged.

## Not in this slice
- Answering a worker's approval from the parent chat: the mirror event carries no request id, so an inline answer cannot be bound to the exact request shown.

Verification: component cases in `AgentChat`, `AgentConversation`, `FanOutCard` and `WorkerControls` tests for a full, a minimal and a failed result; the card copy with and without a path limit; the check wordings; the newest-row rule; blank list items; the hop calling its open handler.
