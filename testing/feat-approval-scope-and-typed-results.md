# Approval cards that say what they grant, and typed results shown as typed

## The write-scope approval card
- What an accepted card covers, for the rest of that orchestrator turn: any later delegation, of any role and any write mode except read-only, whose named paths all fall under an approved path. An empty approved list covers only requests that name no paths; a request that names paths still gets its own card. A declined card grants nothing.
- The headline follows the card's state. Pending with paths: "Lets workers delegated in this turn write to these paths". Pending with no path limit: "Lets workers delegated in this turn write with no path limit", then "Covers workers that name no paths. A worker that names paths gets its own request." Accepted: "Allowed workers delegated in this turn to write to these paths" / "... to write with no path limit" (the caveat line stays). Declined, cancelled or any other resolved state: no headline and no caveat.
- The well text "No path limit (the worker named none)" stays.
- Role and write mode are the request, not a limit: one muted line, "Requested by an implementation worker, isolated.", built from whichever of the two values the card carries. On pending and accepted cards it continues "Applies to any worker in this turn, whatever its role or write mode."
- Buttons keep their labels (Decline, Allow once). The approval lifetime, scope and policy decision are unchanged.

## Typed results
- The worker pane's result card shows risks and remaining work, then decisions, then the suggested next step. A field with no content renders no heading and no filler; list items are trimmed and blank ones dropped; a list longer than five items folds like the files list; worker text wraps.
- "Suggested next step": a `finish` action shows "Finish" alone. Any other action shows only when the result carries a suggested role or task, because a bare action is the host's default, not the worker's suggestion.
- One counting rule for the parent's "Worker finished" row and the worker pane's result card: passing is exactly "passed", failing "failed", skipped "skipped"; any other status is unknown and never passing. Wordings: "1 check passing", "2 checks passing · 1 skipped", "1 of 1 check failing", "1 of 3 checks failing", "N unknown" appended when present. In the worker pane a skipped or unknown check gets a neutral icon, not the green one.
- Files and checks on a "Worker finished" row come from the runtime's latest result and attach only to the newest result row of that worker; older rows show the status alone.
- A finished worker that reported a result and recorded no message shows its result card in the Agents pane, in the transcript's own column (same width and side padding as the rows, top-aligned, scrolling when taller than the pane). It does not end on "No messages recorded". An active worker keeps the starting skeleton, and a finished worker with no result keeps "No messages recorded".
- On the "Worker finished" row the facts text gives way first (`min-w-[3ch] flex-1 truncate`, so an ellipsis always shows); the label (`min-w-0 shrink truncate`) is cut only when the row cannot hold the label, a three-character facts stub and the model tag, so nothing overflows. The full facts text is the facts element's tooltip. The model label keeps its size and gives way first: it is hidden when the row button is under 24rem wide (a container query, `@container` on the row and `sm:@sm:inline` on the tag, so it also needs the `sm` window width), for every delegation row. So a squeezed row gives way in this order: the model tag, then the facts (cut with an ellipsis, never under three characters), then the label. A row without facts keeps its old label classes.
- In the result card's checks list a cut command carries a tooltip with the full command.
- A failed or unreadable result keeps its existing failure row. The mirrored approval block on the parent chat is unchanged.

## Known limits
- The runtime's latest result carries neither the result row's evidence id nor a time of its own (`updatedAt` moves on any runtime change), so a row cannot be matched to it exactly. After forking or rewinding the parent to a point before a worker's newer result, the older row can show the newer run's counts.

- A worker's own session view (the "Open session" route) is a different component from the Agents pane, and it passes no result card. A finished worker with a reported result and no message still shows the new-chat greeting there.

## Not in this slice
- Answering a worker's approval from the parent chat: the mirror event carries no request id, so an inline answer cannot be bound to the exact request shown.

Verification: component cases in `AgentChat`, `AgentConversation`, `FanOutCard` and `WorkerControls` tests for a full, a minimal and a failed result; the card copy by state and with and without a path limit; the request line; the check wordings and unknown status; the newest-row rule including a resumed worker; blank and folded list items; the hop calling its open handler. The result card as the only content of an ended worker's pane, the starting skeleton and the silent state; the row's label, facts and tooltip classes.
