# perf/shared-file-lists — Test Contract

Issue #1663, part of epic #1657. Plan: bridge://p/01a29d54-8dc4-7f20-b50c-e7632313088f

Verification runs in GitHub Actions only (no local test runs for this branch).

## Functional Behavior

1. **Key.** A chat's file list is kept by the folder the core lists for it: `session.cwd`, else its workspace's path. Chats in one folder share a list. A chat in another worktree never sees it, not even for one frame.
2. **Same-folder switch.** The list stays on screen and nothing is scanned while it is under 60 s old. Past that it is scanned once in the background with the old list still shown.
3. **One scan at a time per folder.** Requests while one is out join it. A change reported during a scan runs exactly one more after it.
4. **Kept fresh.** A shown folder is scanned again when its Git status (files changed, branch) or the open chat's change count moves, and when the backend reattaches. Typing `@` scans a list over 5 s old. A rename is picked up by any of these.
5. **Unchanged list.** A scan that finds the same paths keeps the same array, so nothing re-renders.
6. **Dropped.** A list goes when no chat uses its folder, or when the chat that listed it moved to another folder. A reply that lands after that is ignored.
7. **Bounded.** At most six folders are kept, least recently used first out.
8. **Errors.** A failed scan keeps the last list and is tried again at the next use, or at once when a change was reported while it was out. A folder that can no longer be read is answered with an empty list by the core, and empties it.
9. **Side chats** use their own folder's list, not the one of the chat they float over. Rule 4 holds for them too: typing `@` in a side chat scans a list over 5 s old or one whose scan failed, and a turn starting or ending there scans its folder again.

## Unit Tests

`src/workspaceFiles.test.ts`: every rule above, on the cache with a held scan and a fake clock.

## Integration / Functional Tests

`src/App.workspaceFiles.test.tsx`, on the mounted app:

- two chats in one folder: one scan across repeated switches, and the switch commit already offers `@` suggestions;
- a chat in another worktree: its own scan, and none of the first folder's paths before or after, also when the first folder's reply lands late;
- a renamed file shows under its new name after the workspace's Git status moves;
- a failed first scan is tried again when `@` is typed;
- a side chat in another worktree: a file made there shows when `@` is typed in it more than 5 s later, a failed first scan is tried again by typing `@`, and a finished turn scans again;
- a file name in the transcript is still a link right after a same-folder switch.

## Smoke Tests

- CI Frontend job: build, lint and the full vitest suite green.

## E2E Tests

Chat-switch bench (CI, base against head), new `mentions` scenario: click a chat in the same 20,000-file checkout, type `@`, wait for the suggestions. Every sample is a real switch: the chat clicked is never the one already open. Click to usable suggestions (p50, p95), scans and file list KB per switch. Expected on head: far fewer than one scan per switch.

## Manual / cURL Tests

N/A: there is no new wire method.
