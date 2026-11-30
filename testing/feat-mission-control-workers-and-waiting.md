# feat/mission-control-workers-and-waiting — Test Contract

## Problem

Worker chats are hidden from Mission Control unless a stored preference is on,
and the Settings row was the only control for it. Waiting reasons reached the
Agents pane but not Mission Control. The fork dialog did not say what happens to
files.

## Functional Behavior

1. **Worker strip.** An orchestrator's tile carries a one-row strip with one entry
   per session whose parent is that tile's session: a name, a role or topic, a
   status, and the waiting reason when the worker waits. Workers that need you
   come first. The strip shows at most 3 entries; "+N more" opens the rest in a
   block that scrolls, so the conversation below never loses its room.
2. **Jump.** Clicking an entry calls `onFocusSession` with the worker's id, the
   same navigation as "Focus chat".
3. **Waiting reason.** `workerStatus` for a waiting worker carries the runtime's
   `waitingReason` as `detail` ("waiting: approval pending"), the wording the
   Agents pane uses. With no reason recorded, there is no detail and nothing is
   shown. A tile or queue card also shows the runtime's `progressSummary` when
   there is one.
4. **Queue card.** A card for an orchestrator with workers adds a text line: the
   waiting workers and why, else the worker count.
5. **Header control.** A "Worker chats" toggle in the board toolbar reads and
   writes the existing preference (`bridge.missionControl.showWorkerChats`), so
   it stays in step with Settings, Appearance. Default stays off. A pinned
   worker shows either way.
6. **Fork dialog.** Says forking copies the conversation only and that files stay
   as they are now, not as they were at the forked message.

## Tests

- `MissionControl.test.tsx`: strip entries and order, waiting reason, no reason
  when none is recorded, jump, overflow, header toggle, pinned worker.
- `workerStatus.test.ts`: waiting detail with and without a reason.
- `ForkDialog.test.tsx`: the sentence.
