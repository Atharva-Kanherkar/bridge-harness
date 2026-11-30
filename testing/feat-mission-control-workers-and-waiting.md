# feat/mission-control-workers-and-waiting — Test Contract

## Problem

Worker chats are hidden from Mission Control unless a stored preference is on,
and the Settings row was the only control for it. Waiting reasons reached the
Agents pane but not Mission Control. The fork dialog did not say what happens to
files.

## Functional Behavior

1. **Worker strip.** An orchestrator's tile carries a one-row strip with one entry
   per active worker under that chat, at any depth: the Agents pane's rows
   (`activeAgentRows`), plus workers whose runtime has not loaded yet, which read
   their live status. Finished, failed and cancelled workers and finished harness
   subagents are not listed (a pinned one is). An entry shows a name, a role or
   topic, a status and, when the worker waits, the reason. Order: waiting, then
   attention or broken, then working, then the rest. At most 3 entries show;
   "+N more" opens the rest in a block that scrolls and "Show fewer" folds it back.
2. **Accessible name.** Each entry's `aria-label` and tooltip read name, role or
   topic, status and the reason when present, e.g. "Ada, implementation, needs you,
   waiting: permission requested" (the row truncates, the name does not).
3. **Jump.** Clicking an entry calls `onFocusSession` with the worker's id, the
   same navigation as "Focus chat".
4. **Waiting reason.** `workerStatus` for a waiting worker carries the runtime's
   `waitingReason` as `detail` ("waiting: permission requested"), the wording the
   Agents pane uses. With no reason recorded, there is no detail and nothing is
   shown.
5. **Stale runtime.** A cached runtime that says waiting or working counts only
   while the live session status agrees; otherwise the entry reads the live status
   with no reason.
6. **Board-level strip.** An active worker whose chat has no tile and no queue card
   appears in a strip under the toolbar (in the empty state when the board has no
   tiles), each entry labelled with its chat's title. Board membership and stage
   rules are unchanged. The empty state reads "Workers are running" while any
   worker is active, and "Nothing running" otherwise. Forests for those chats are
   loaded so reasons show.
7. **Worker tile note.** A worker's own tile shows the waiting reason, then the
   progress summary. Any other tile has no note.
8. **Queue card.** An orchestrator's card adds a text line listing the first two
   active workers with their status (waiting ones first, with the reason), then
   "+N". In the compact queue layout it reads "N workers · M needs you".
9. **Header control.** A "Worker chats" chip (`aria-pressed`) in the board toolbar
   reads and writes the existing preference (`bridge.missionControl.showWorkerChats`),
   so it stays in step with Settings, Appearance. Default stays off. A pinned worker
   shows either way. The chip is present whenever the board has tiles or any worker
   chat is active.
10. **Fork dialog.** Says forking copies the conversation only and does not roll
    files back to the forked message. Under "New worktree and branch" it says the
    worktree starts from the latest commit of the chat's working directory and
    uncommitted changes are not copied.

## Known limits

- With "Worker chats" on, a worker shows as its own tile and in its parent's strip.
- The toolbar's "N needs you" count still counts tiles only.
- A waiting orchestrator tile shows no reason of its own: it has no runtime record,
  and its ask is in the conversation the tile shows.
- A queue card is one button and cannot hold buttons, so its workers are text, not
  clickable entries. The clickable strip is on the tile.

## Tests

- `MissionControl.test.tsx`: strip entries and order, accessible name, reason and no
  reason, jump, overflow and collapse, active-only at any depth, stale runtime,
  toggle, pinned worker, worker tile note, board-level strip, empty state, queue
  card lines.
- `workerStatus.test.ts`: waiting detail with and without a reason.
- `ForkDialog.test.tsx`: the sentence and the new-worktree line.
