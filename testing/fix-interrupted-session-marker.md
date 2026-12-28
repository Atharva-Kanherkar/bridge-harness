# fix/interrupted-session-marker: Test Contract

Locked before implementation. When Bridge quits or is killed while a chat is
mid-turn, the next start used to set the chat to `stopped` in place: no
history entry, no word in the transcript, and nothing to tell it apart from a
chat a person stopped. If the chat's worktree had gone too, the next message
silently created an empty folder at its old path and ran the agent there.

## Behaviours

| # | Behaviour |
| --- | --- |
| B1 | When the store opens, every chat whose status is `working` or `waiting` gains exactly one append-only `session.status` history entry: `status: "stopped"`, `from: <old status>`, `reason: "interrupted"`, `recoverable: true`, the warning text, and the open turn id when there was one. Existing entries are never rewritten. |
| B2 | The same chat's row becomes `stopped` with `stop_reason = interrupted`, its open turn is cleared, and a `session.interrupted` `events` row records it. A chat whose history refuses the entry (a head pointing at another chat's entry, a missing parent, no history row) is still stopped and marked, a `session.interrupted_entry_failed` `events` row records the failure, and the store still opens. A database failure while appending is an error, as any other is. |
| B3 | A chat a person stopped, or any chat already `stopped`, `idle`, `ready`, `failed` or `completed` at open, gains no entry and no reason. |
| B4 | A running worker, and the orchestrator waiting on it, each get the mark in their own chat. Nothing is restarted, resumed, re-delegated or sent. Restart recovery then walks a cut-off worker through `checkpointing` back to `stopped`, and it keeps its reason. |
| B5 | Opening the store twice in a row writes exactly one entry per cut-off chat. The supervisor's restart-orphan path that runs after open adds no second entry for a chat open already marked. Several connections opening one store at the same moment all open (none fails with "database is locked"), and each cut-off chat still gets exactly one entry. A store that already has the column and the trigger is only read on open, never rewritten. |
| B6 | One core enum (`session_interruption::StopReason`) defines the history reason words for both open and the supervisor orphan path; the orphan path's existing wording is unchanged. Only `interrupted` is ever kept on a row and served. |
| B7 | The wire `Session` carries an optional `stopReason`, whose only value is `interrupted`, served only while the chat is `stopped`. It is cleared for good when the chat starts a turn (`start_chat`, `start_session`, a worker launch), goes `idle` or `ready` without one (`/clear`, a turn that ends), or is stopped by a person (Stop, a parent's Stop, an orchestrator shutdown, a terminal's Stop). So a chat that is cleared and then stopped is not shown as cut off. The history entry stays. The field is omitted when absent, so an older client sees an ordinary `stopped` chat. `PROTOCOL_VERSION` goes to 1.71 and still accepts a 1.70 client, and a 1.67 one. |
| B8 | Starting a turn in a chat whose folder is, or sits inside, a worktree Bridge recorded, when that worktree is gone and cannot be restored, fails with the typed error `worktree_missing` (code 1007), whose message names the branch it could not restore from. A chat in a subfolder restores the worktree that holds it first. Nothing is created at the path and the worktree registry row is unchanged. A recorded worktree with no branch of its own names the chat workspace's branch. The code reaches daemon clients; the embedded host passes the message text. |
| B9 | A chat with no project, whose folder is Bridge's own scratch folder, still has that folder created on start. So does a missing subfolder of a recorded worktree that is still there, and any folder Bridge never recorded as a worktree, including a workspace folder: a workspace row alone is not proof a worktree was there. |
| B10 | The transcript of a cut-off chat ends with a marker in the warning tone (grey in this palette): Bridge closed before this chat's last turn finished, and files it was changing may be half-written. The sentence is true of a chat that was `working` and of one that was `waiting`. It never says "crashed" and never claims to know what was lost. It is a `status`, readable in dark and light, and gone while the chat works again. |
| B11 | The marker's Draft a follow-up is a real button, reachable by keyboard. It puts a continuation note in the composer and focuses it; it never sends. An empty composer takes the note as it is. A draft keeps its words, loses only trailing spaces and blank lines, and gains the note on a new line below it; pressing it again adds nothing. A read-only transcript, a preview, a worker's view (it has the steer box, not the main composer) and a harness subagent show the marker without either action. |
| B15 | **Continue** beside it sends that note at once, through the path Retry uses: one message for a double click, the draft in the composer untouched, and the chat resumes on its own provider session. It is offered where Draft a follow-up is. |
| B12 | The sidebar row of a cut-off chat reads "cut off" with a dot in the warning tone, and its hover (`Tip`) carries the whole explanation. |
| B13 | In mock mode (`bun run dev`) the demo chat "Write the event ledger migration", under the "Add event ledger" task, is cut off, so B10 to B12 can be seen without a backend. Sending in it clears the marker and the "cut off" row. Every test that reads demo chats stays green with its assertions unchanged. |
| B14 | A clean exit (the daemon stopped with Ctrl+C or SIGTERM) stops every live chat itself, so the next open finds none `working`. A chat it stops while `working` or `waiting` keeps the same row reason, `interrupted`, and its history keeps the `app_shutdown` entry it already wrote. A chat it stops while idle or ready gains no reason. |

## Unit Tests

- `session_interruption` (Rust): B1, B2 (the events row; a refused history still stops, marks and opens; only database failures stop the open), B3, B4 (including restart recovery keeping the reason), B5 (twice-open, orphan path, connections opening at once, and an installed store left unwritten), B7 (clears on a new turn, on going idle or ready, served only while stopped), B6 (reasons round-trip through storage; the orphan reason is never served).
- `live_turn` (Rust): B7 through a real `start_chat`, a real worker launch, and `/clear` then Stop; B8 for a recorded worktree with its own branch, one that falls back to the workspace branch, and a subfolder of a gone worktree; B9 for the scratch folder, a loose folder, an unrecorded workspace folder and a missing subfolder of a live worktree.
- `worktree_registry`: the checkout holding a path is found when its folders are gone, the nearest one wins, and a shared name prefix is not a parent.
- `bridge_core` error mapping: `WorktreeMissing` maps to code 1007 and its message names the branch.
- `bridge_protocol::handshake`: 1.71 accepts 1.70, 1.69 and 1.67, and rejects a client older than the multi-step window (B7).
- `sessions` (Rust): B14, a clean exit marks a chat it stops mid-turn and leaves an idle or ready one unmarked.
- `protocol_mirror`: the core and wire stop reasons share their wire words; a populated `Session` round-trips with `stopReason`.
- `src/components/InterruptedMarker.test.tsx`: `isInterrupted`, `continuesInComposer`, `appendContinuation`, and B10, B11 on `AgentConversation`.

## Integration / Functional Tests

- `src/App.interrupted.test.tsx` (mock mode, whole app): B12, B13 (including Send clearing the marker and the row), and B11 through the real composer, with `submitInput` and `startChat` never called by Draft a follow-up; B15.
- `cargo test -p bridge-protocol` (generated artifacts and drift).
- Targeted vitest on every file that reads demo chats.
