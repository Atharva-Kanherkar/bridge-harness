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
| B2 | The same chat's row becomes `stopped` with `stop_reason = interrupted`, its open turn is cleared, and an `events` row records it. A chat whose entry cannot be appended is still stopped (open never blocks on it) and an `events` row records the failure. |
| B3 | A chat a person stopped, or any chat already `stopped`, `idle`, `ready`, `failed` or `completed` at open, gains no entry and no reason. |
| B4 | A running worker, and the orchestrator waiting on it, each get the mark in their own chat. Nothing is restarted, resumed, re-delegated or sent. |
| B5 | Opening the store twice in a row writes exactly one entry per cut-off chat. The supervisor's restart-orphan path that runs after open adds no second entry for a chat open already marked. |
| B6 | One enum (`session_interruption::StopReason`) defines the reason words for both open and the supervisor orphan path; the orphan path's existing wording is unchanged. |
| B7 | The wire `Session` carries an optional `stopReason` (`interrupted`, `supervisor_restart_orphan`), served only while the chat is `stopped`. It clears when the chat starts its next turn; the history entry stays. The field is omitted when absent, so an older client sees an ordinary `stopped` chat. `PROTOCOL_VERSION` goes to 1.68 and still accepts a 1.67 client. |
| B8 | Starting a turn in a chat whose folder is a worktree Bridge recorded, and that folder is gone and cannot be restored, fails with the typed error `worktree_missing` (code 1007), whose message names the branch it could not restore from. Nothing is created at the path and the worktree registry row is unchanged. A recorded worktree with no branch of its own names the chat workspace's branch. |
| B9 | A chat with no project, whose folder is Bridge's own scratch folder, still has that folder created on start. So does any folder Bridge never recorded as a worktree, including a workspace folder: a workspace row alone is not proof a worktree was there. |
| B10 | The transcript of a cut-off chat ends with a warning marker: Bridge closed while this chat was working, the last turn did not finish, and files it was changing may be half-written. It never says "crashed" and never claims to know what was lost. It is a `status`, readable in dark and light, and gone while the chat works again. |
| B11 | The marker's Continue is a real button, reachable by keyboard. It puts a continuation note in the composer and focuses it; it never sends. An empty composer takes the note as it is. A draft keeps every character and gains the note on a new line below it; pressing Continue again adds nothing. A read-only transcript or a preview shows the marker without Continue. |
| B12 | The sidebar row of a cut-off chat reads "cut off" with a warning dot, and its hover (`Tip`) carries the whole explanation. |
| B13 | In mock mode (`bun run dev`) the demo chat "Write the event ledger migration" in Reykjavik is cut off, so B10 to B12 can be seen without a backend. Every test that reads demo chats stays green with its assertions unchanged. |

## Unit Tests

- `session_interruption` (Rust): B1, B2, B3, B4, B5 (twice-open and orphan path), B7 (clears on a new turn, served only while stopped), B6 (reasons round-trip through storage).
- `live_turn` (Rust): B8 for a recorded worktree with its own branch and for one that falls back to the workspace branch; B9 for the scratch folder, a loose folder and an unrecorded workspace folder.
- `bridge_core` error mapping: `WorktreeMissing` maps to code 1007 and its message names the branch.
- `bridge_protocol::handshake`: 1.68 accepts 1.67 and rejects a client older than the multi-step window (B7).
- `protocol_mirror`: the core and wire stop reasons share their wire words; a populated `Session` round-trips with `stopReason`.
- `src/components/InterruptedMarker.test.tsx`: `isInterrupted`, `appendContinuation`, and B10, B11 on `AgentConversation`.

## Integration / Functional Tests

- `src/App.interrupted.test.tsx` (mock mode, whole app): B12, B13, and B11 through the real composer, with `submitInput` and `startChat` never called.
- `cargo test -p bridge-protocol` (generated artifacts and drift).
- Targeted vitest on every file that reads demo chats.
