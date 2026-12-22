# perf/hover-prefetch — Test Contract

Issue #1662, part of epic #1657. Plan: bridge://p/01a29cb2-0a40-7a13-beb4-e4464d99b231

Verification runs in GitHub Actions only (no local test runs for this branch).

## Functional Behavior

1. **Intent.** A pointer resting on a chat row for 90 ms, or keyboard focus staying on it for 90 ms, warms that chat. Leaving the row, blur and unmount before that read nothing. After that they cancel it.
2. **One at a time.** At most one speculative history read is out. While it is, only the newest target waits. Older waiting targets are forgotten.
3. **Obsolete results.** A read whose row was left before it landed is not cached.
4. **A click goes first.** Opening a chat whose warm read is out adopts that read, so its history is read once. Opening any other chat starts its own read at once and drops the waiting target.
   - The read is adopted only while the session's `historyDigest` still matches the one read before it. If it moved, or either digest is missing, the open reads the current page at once and never draws the old one. This never waits on Git.
   - An adopted read that failed is read again once, before the snapshot fallback (Git). A daemon without the method goes straight to the fallback.
5. **Memory.** At most two warmed chats are cached beside the visited ones, inside the same 48 MB limit. A warmed chat never evicts a visited one. Opening a warmed chat makes it visited. With no room left, nothing is read.
6. **Revalidation.** The warm read takes the session digest before the history.
   - Opened with `historyDigest` unchanged: details and adoptions are read, history is not.
   - `historyDigest` moved, absent, or its read failed: both are read, as before.
7. **No side effects.** Warming calls only `sessions/get_session_forest_digest` and `sessions/get_session_history`. It never marks read, selects, starts an agent, or reads `sessions/get_session_forest` (Git).
8. **No bulk preloading.** Nothing is warmed without a pointer or focus on its row.

## Unit Tests

- `src/chatPrefetch.test.ts` (new):
  - many targets at once: one read out, then only the newest;
  - cancelled while waiting, and while out: nothing cached;
  - pointing back at the row before its read lands keeps the result;
  - a click adopts the read that is out, and is not cached by the prefetch;
  - a click before the history read started gets nothing to adopt;
  - a click elsewhere drops the waiting target;
  - the read handed over carries the digest read before it;
  - adopting: same history keeps the read; moved or unknown history reads again; a failure reads again once; a missing method does not;
  - a failed read caches nothing and lets the next target run;
  - a skipped chat (open, cached) reads nothing.
- `src/forestCache.test.ts`: two warmed at most; warming never evicts a visited chat, by count or bytes; warmed go first under byte pressure; opening promotes; `hasRoomToWarm`.
- `scripts/test/history-capture.test.mjs` (new), the bench's own accounting: a page the click reuses, landed or still out; an error, a discarded page followed by a second read, an older page and another chat's page are misses; bytes are UTF-8.
- `src/forestPoll.test.ts`: a history held without details reads details only while `historyDigest` holds, both otherwise.

## Integration / Functional Tests

- Sidebar (fake timers): pointer rest, leave, focus dwell, blur, unmount.
- `src/App.openChat.test.tsx`:
  - a warmed chat paints on click, reads history once in total and details once;
  - a chat that moved after warming rereads its history;
  - a click during the warm read issues no second history read;
  - a chat that changed while its warm read was held shows the new turns on click, with Git held, and the old page landing later changes nothing;
  - a held warm read that fails after the click is read again and painted with every Git read held;
  - a held warm read refused as a missing method falls back to the snapshot without a second history read;
  - warming never calls `markAttentionSeen` or `sessionForest`.

## Smoke Tests

- CI Frontend job: build, lint and the full vitest suite green.

## E2E Tests

Chat-switch bench (CI, base against head), new `hover` scenarios with a real pointer:

- `hover`: rest 300 ms on a cold chat, then click. Click latency, pages reused, history reads and bytes per open. A page is reused when it was asked for before the click, was answered, and the click asked for no newest page of its own. It was ready if it had landed at the click.
- `hover-early`: click about 100 ms after the pointer arrives, just after the 90 ms rest.
- `evicted` is the same chats clicked with no hover, which is the "without prefetch" number.
- `sweep`: pointer over every row at 30 ms and at 150 ms a row, and keyboard focus at 30 ms a row, with no click. History reads, most reads out at once, wasted bytes.
- All of them again under write load.
- Expected on head: at most one read out at once in every sweep, no reads in the 30 ms sweeps, one history read per hovered open.
- Existing scenarios do not get slower.

## Manual / cURL Tests

N/A: there is no new wire method.

Real-browser check (Chromium and WebKit), `complete`: a short chat whose one turn is larger than a history page loads its first message without a scroll, and no loading placeholder is left above it.
