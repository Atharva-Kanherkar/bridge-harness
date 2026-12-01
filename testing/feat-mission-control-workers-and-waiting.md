# feat/mission-control-workers-and-waiting — Test Contract

## Problem

Worker chats are hidden from Mission Control unless a stored preference is on,
and the Settings row was the only control for it. Waiting reasons reached the
Agents pane but not Mission Control. The fork dialog did not say what happens to
files.

## Functional Behavior

1. **Worker strip.** An orchestrator's tile carries a one-row strip with one entry
   per active worker under that chat, at any depth, read from the live sessions
   and any runtime loaded for them (a worker with no runtime reads its live
   status). Only active workers are listed: finished, failed and cancelled ones
   are not, and neither are finished harness subagents. A pinned tile is not an
   active worker; pins play no part in a strip. An entry shows a name, a role or
   topic, a status and, when the worker waits, the reason. Order: waiting, then
   attention or broken, then working, then the rest. At most 3 entries show;
   "+N more" opens the rest in a block that scrolls and "Show fewer" folds it back.
   **Layout.** Entries pack to the left after the label, each at its natural
   width, and shrink only when the row is full, up to one bound (`max-w-xl`) used
   by both strips. They do not grow, so nothing spreads or centres. The entry
   button's classes after merging are `min-w-0 max-w-xl shrink justify-start`
   (the button primitive's own `shrink-0` and `justify-center` are replaced).
   Inside an entry the parts are in the order name, role or topic, status,
   reason, then (board-level strip only) "in <chat>". They give up width in this
   order: the role first (down to its minimum), then the chat, then the
   reason. The name and the status never truncate. Classes: role `shrink-[1000]`,
   chat `shrink-[100]`, reason `shrink`, name and status `shrink-0`; the label and
   "+N more" are `shrink-0`. The role, chat and reason spans also carry `truncate`
   and `min-w-[3ch]`, so a shortened piece always ends in an ellipsis (room for one
   letter and the "…"). When even those minimum widths and the name and status of
   every shown entry do not fit, the row clips at its edge; the tooltip and accessible name of each
   entry carry the full text, and "+N more" opens the rest.
2. **One status rule.** The live session status decides whether an entry is
   working or waiting; the cached runtime only adds the waiting reason, and only
   when it says waiting too. Runtime warm, completed or checkpointing with a
   working session reads Working. Runtime working with a waiting session reads
   Needs you with no reason. Runtime waiting with a finished session has no
   entry. Failed, stalled and attention tones come from the runtime, as on a tile.
3. **Accessible name.** Each entry's `aria-label` and tooltip read name, role or
   topic, status and the reason when present, e.g. "Ada, implementation, needs you,
   waiting: permission requested" (the row truncates, the name does not).
4. **Jump.** Clicking an entry calls `onFocusSession` with the worker's id, the
   same navigation as "Focus chat".
5. **Waiting reason.** `workerStatus` for a waiting worker carries the runtime's
   `waitingReason` as `detail` ("waiting: permission requested"), the wording the
   Agents pane uses. With no reason recorded, there is no detail and nothing is
   shown.
6. **Board-level strip.** An active worker whose chat has no tile and no queue card
   (a chat that is not running, or was closed) appears in one strip under the
   toolbar, labelled in view at the start of the row (small muted text that does
   not shrink) "Workers in other chats"; on an empty board it sits under the
   heading and the label reads "Workers". The group keeps one accessible name. It is one list in one order, so a waiting
   worker of one chat is not hidden behind another chat's running ones. Each entry
   names its chat last, in muted text ("in Release prep"), by the name the
   sidebar shows (`chatName`; an untitled placeholder chat reads "New chat");
   a worker whose own chat is not in the session
   list names none. Board membership and stage rules are unchanged. The empty
   state reads "Workers are running" when the strip has an entry, and "Nothing
   running" otherwise; only that heading is a live region. The forests of those
   chats are loaded so reasons show: each chat once, and again after a status
   change only for the chat whose workers changed, after the forest pause.
7. **Worker tile note.** A worker's own tile leaves its status badge as it was,
   and its note shows the waiting reason only while the live session is waiting,
   then the progress summary. Any other tile has no note.
8. **Queue card.** An orchestrator's card adds a text line listing the first two
   active workers with their status (waiting ones first, with the reason), then
   "+N". In the compact queue layout it reads "N workers · M needs you" and the
   line shrinks with an ellipsis next to the title. Pinned finished workers are
   not counted.
9. **Header control.** A "Worker chats" chip (`aria-pressed`) in the board toolbar
   reads and writes the existing preference (`bridge.missionControl.showWorkerChats`),
   so it stays in step with the "Show worker chats in Mission Control" switch in Settings. Default stays off. A pinned worker
   shows either way. The chip is present whenever the board has tiles or any worker
   chat is active.
10. **Fork dialog.** Says forking copies the conversation only and does not roll
    files back to the forked message. Under "New worktree and branch" it says the
    worktree "Starts from the commit checked out in this chat's working directory;
    uncommitted changes are not copied."

## Known limits

- With "Worker chats" on, a worker shows as its own tile and in its parent's strip.
- The toolbar's "N needs you" count still counts tiles only.
- A waiting orchestrator tile shows no reason of its own: it has no runtime record,
  and its ask is in the conversation the tile shows.
- A queue card is one button and cannot hold buttons, so its workers are text, not
  clickable entries. The clickable strip is on the tile.
- An entry's list can differ from the Agents pane's: the pane follows the cached
  runtime, a strip follows the live session first.
- A parent's forest reloads on the parent's own events, so a reason can lag the
  live status; it is shown only while the live session still says waiting.
- When two loaded forests hold the same runtime, the record with the later
  `updatedAt` wins.

## Tests

- `MissionControl.test.tsx`: strip entries and order, accessible name, reason and no
  reason, jump, overflow and collapse, active-only at any depth, the status rule
  (warm runtime and working session, working runtime and waiting session, stale
  waiting runtime on an entry and on a tile), pinned finished worker, toggle,
  worker tile note, board-level strip and its order across chats, a missing parent,
  a closed chat, the empty state and its live region, forest loading per chat, queue
  card lines.
- `missionControl/workerEntries.test.ts`: the status rule, ordering, off-board
  listing (missing parent, dismissed chat, no overlap with a tile's strip), forest
  roots and their per-chat keys.
- `workerStatus.test.ts`: waiting detail with and without a reason.
- `ForkDialog.test.tsx`: the sentence and the new-worktree line.
