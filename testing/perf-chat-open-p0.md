# perf-chat-open-p0: Test Contract

Issue #1658 (P0 of epic #1657). Selecting a chat shows the right conversation
at once on a return, and on a first open its newest turns arrive without
waiting on Git, worker adoptions or workspace metadata.

## Functional behavior

### First message path
- Opening a chat with nothing cached asks for its newest page with
  `sessions/get_session_history` first. It does not wait on the forest digest,
  the full snapshot, `pendingWorkerAdoptions` or any Git read before painting.
- The details (divergence, worker leases, runtimes and queue, usage, reasons,
  completion, background processes, policy limits) load separately and merge
  into the same view when they arrive. Until they do, repository divergence is
  `unknown`: no "context predates the current file state" alert, and actions
  that read divergence behave as they do for `unknown` today.
- Pending worker adoptions load in parallel and never delay the first page.
- A refresh draws the new history as soon as it lands; the details read, which
  still checks Git, never holds it back.
- When the history read fails (a daemon from before history pages, or a read
  error), the open falls back at once to the snapshot's newest page, details
  included. When that fails too and nothing is on screen, the transcript says
  the chat could not be loaded and offers Try again, which reads at once; the
  poll keeps retrying meanwhile. Never an endless skeleton.

### Selection commit
- A chat with a cache entry renders that entry on the commit that selects it,
  for a sidebar click, keyboard navigation and any other `openSession` path.
- A valid hit never paints another chat's rows, the greeting or the history
  skeleton in between. An empty chat that is cached as empty shows the
  greeting, which is correct, not a flash.
- A reply for a chat the reader has left is dropped. Reads for one chat never
  overlap (one serial poll per open chat), so an older reply never lands after
  a newer one.
- Live events keep flowing: the live replay cursor is seeded from the page,
  so frames that land while the page is in flight are replayed, not lost.

### Recent turns and older pages
- A page carries whole turns of the active branch, newest last, bounded by an
  entry limit and a payload byte limit. It starts at a turn boundary unless a
  single turn is larger than the limits, in which case it carries the newest
  part of that turn.
- Every page returns an opaque `olderCursor`, absent when it reaches the root.
  Paging with cursors from the newest page to the root returns every entry of
  the branch exactly once: no gap, no duplicate.
- Older pages load on demand as the reader nears the top (the existing
  near-top trigger) and land without moving the row the reader is on.
- A refresh after the head moved forward merges the new newest page. When it
  does not connect to what is held, it pages back until it does (bounded), so
  no gap appears. It connects only at the root, at a held entry, or right after
  the newest held entry before it; a fork from further back replaces.
- What a chat holds stays bounded as it grows, its own reads and the pages the
  reader loaded alike: at most 1,500 entries (the old snapshot window),
  trimmed from the top at a turn boundary, while the reader follows the newest
  message. A reader scrolled further back keeps everything from 200 entries
  above the row they are on, so their screen never loses a row; the bound
  returns on the next poll once they come down. When turns are trimmed above a
  reader, the row they are on holds its place, also after the trimmed rows'
  exit animations finish. Jump to latest forgets the row they left, for
  retention and for the position a return lands on. A poll that brings nothing new
  keeps the held array without merging or sorting.
- A rewind resets paging: the chat's cache entry and every cursor it held are
  dropped, and the next read follows the new branch. A refused cursor is
  forgotten and the retry pages by entry id.
- Pages the reader scrolled back through are cached with the chat, so the
  reading anchor can be restored on return.

### View state
- Per chat, bounded (64 chats, least recently used evicted): expanded or
  collapsed tool groups, the reading anchor (the row at the top of the
  viewport and its offset), and whether the reader was pinned to the bottom.
  Drafts keep their existing per-chat store.
- Switching away and back restores all of them. An evicted chat opens pinned
  with default expansion.
- The forest cache stays bounded by count and bytes. Leaving a chat stops its
  forest poll and its details poll; no timer or subscription keeps running for
  a chat that is not on screen.

## Wire contract

- `sessions/get_session_history { sessionId, cursor?, maxEntries?, maxBytes? }`
  returns `{ sessionId, head, revision, entries, olderCursor?, trimmedPayloads }`.
  - `cursor` absent: the newest page of the active branch. Present: the page
    just older than the cursor's entry, on that entry's own branch.
  - `maxEntries` defaults to 300, clamps to 1..=1500. `maxBytes` defaults to
    2 MiB, clamps to 64 KiB..=24 MiB.
  - A page's payload bytes never pass `maxBytes`: an entry the string trim
    ladder cannot bring under it collapses to its scalar fields plus
    `omittedBytes`. Pasted images are never cut; an entry carrying them may
    pass `maxBytes`, never 24 MiB.
  - `revision` changes whenever entries or the head change; it does not move
    on Git, worker or usage changes.
  - No Git process and no workspace query runs for it.
  - A malformed cursor, or one naming another session's entry, is `invalid`.
  - Unknown params are rejected. Protocol 1.124, additive over 1.123. Full
    snapshots keep working for every existing caller.

## Tests

- Rust `store`/`sessions`: newest page is turn aligned and bounded by rows and
  bytes; an oversized single entry is trimmed, not dropped; an entry of many
  small values collapses within the budget; a pasted image stays whole; cursor paging to
  the root has no gap or duplicate; sibling branches never appear; a cursor
  from a rewound branch pages its own ancestry; revision moves on append and
  head move only; a session whose repository Git blocks still answers.
- `bridged/tests/session_forest.rs`: the method over the daemon socket,
  paging to the root and rejecting unknown params and bad cursors.
- `protocol_mirror`, `handshake` additive test, Tauri command signature gate.
- `src/sessionHistory.test.ts`: history drawn before details with divergence
  unknown, details merged without replacing entries, join or replace (never a
  gap), unchanged arrays kept, bounded across 100 growing refreshes, the
  reader's scrolled-back pages kept, a fork from further back replaced, a
  snapshot read as a page, the digest trusted only when details and
  history agree, cursor bounds and forgetting, and the mock daemon's turn
  alignment and cursor refusal.
- `src/earlierHistory.test.tsx`: pages back by cursor, falls back to entry id
  after a refused cursor, starts over from a window that does not join; after
  a page is loaded, 100 growing polls hold 1,500 entries; a reader scrolled
  back keeps their rows, bounded again once they come down.
- `src/App.openChat.test.tsx`: history first while details wait on Git, no
  full snapshot on the open path; cursor paging to the first message; a cache
  hit on the selecting commit with no skeleton and no read; A/B/A drops the
  stale reply; a failed history read falls back to the snapshot at once; an
  old daemon opens and refreshes from the snapshot; both failing shows the
  error with Try again, which reads at once; a refresh draws while details
  wait on Git; hover warms from history only.
- `src/chatViewState.test.ts` and `AgentConversation.viewState.test.tsx`:
  expanded and closed groups restored per chat, across a full unmount; LRU
  bounds. Reading anchor and pinned state ride the existing scroll tests
  (pixel fallback where there is no layout) and the bench. Jump to latest
  clears the recorded row and the remembered position (scroll test). The
  bench parks a reader far back in the long chat, grows it until turns are
  trimmed above them, and records how far their row moves, every frame.
- Bench (`scripts/bench/chat-switch`): release `bridged` and production
  bundle on synthetic fixtures, at least 30 switches per scenario (warm
  return, evicted, first open, each with and without a background stream),
  p50/p95 selection to first correct message, dropped frames, IPC bytes and
  memory, main against this branch on the same machine.
