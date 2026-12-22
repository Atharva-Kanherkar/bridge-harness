# perf/scoped-refresh — Test Contract

Issue #1661, part of epic #1657. Plan: bridge://p/01a299c4-5911-7121-af94-7f0437c95f45

Verification runs in GitHub Actions only (no local test runs for this branch).

## Functional Behavior

1. **Safety-net poll.** With the open chat's digest unchanged, every 10th history poll (30 s) reads the details (`sessions/get_session_forest` with `limit: 1`) and pending adoptions. It never reads `sessions/get_session_history`. A changed repository divergence still reaches the chat within 30 s.
2. **Split digest.** `sessions/get_session_forest_digest` returns `{ digest, historyDigest? }`.
   - `historyDigest` covers only this session's rows: entries, head, status and turn, adoptions, eval attempt.
   - `digest` keeps covering session plus workspace, unchanged in meaning.
   - The client reads history when `historyDigest` moved (or is absent), and details when `digest` moved.
   - A sibling chat in the same workspace changing its events, leases, runtime or queue moves `digest` only, so the open chat rereads details, not history.
   - A daemon without `historyDigest` gets today's behaviour: any digest move rereads both.
3. **Scoped state hint.** `state-changed` carries an optional payload `{ scope: "sessions" | "config" }`.
   - Absent payload, or anything unrecognized, means everything.
   - The client rereads app state on every hint, and config only on `config` or an unscoped hint.
   - Usage ticks and turn markers publish `sessions`; config saves publish `config` or unscoped.
   - Reconciliation after a lagged subscriber replays an unscoped hint.
4. **Coalescing.** Bursts of hints still coalesce into one read at a time (`createCoalescedRefresh`), and a config read requested during a burst is not lost when a later hint in the same burst is `sessions` only.
5. **Hidden and focus.**
   - While `document.visibilityState === "hidden"`, the history poll runs at most every 15 s and the Git poll at most every 30 s.
   - On becoming visible, on window focus, and when the backend reattaches, one immediate catch-up runs: a history poll, plus a state and config read.
   - Polls never overlap.
6. **Freshness kept.** Approvals, worker status and Git changes in the open chat's workspace still arrive. A move in the workspace part of the digest rereads the details, and the Git poll's visible cadence is unchanged.

## Unit Tests

- `src/polling.test.ts`:
  - the coalesced refresh carries a "with config" request through a burst;
  - a visibility-aware serial poll slows down while hidden, runs at once on visible or focus, and never overlaps.
- `src/forestPoll.test.ts` (new; the poll's decision extracted from `App.tsx` as a pure function): given previous keys, the new digest pair and the poll count, which reads run.
  - Unchanged: none.
  - 10th poll: details only.
  - `historyDigest` moved: both.
  - Only `digest` moved: details only.
  - `historyDigest` absent and digest moved: both.
  - Digest read failed: both.
- `src/api.test.ts` (or the existing api tests): `onStateChanged` passes the scope through; a null payload reads as unscoped.
- Rust `bridge-core` `sessions` tests:
  - `historyDigest` is unchanged when a sibling session in the same workspace writes events, leases, runtime or queue rows, while `digest` moves;
  - both move on this session's new entry or head change.
- Rust `events` tests: a scoped `StateChanged` serializes its payload, and lag reconciliation replays it unscoped.

## Integration / Functional Tests

- `bridge-protocol` drift tests (`tsgen::checked_in_artifacts_match_the_contract`, `protocol_mirror`) pass with the new optional fields.
- `bridged` dispatch returns `historyDigest` over the socket (the existing digest test, extended).

## Smoke Tests

- CI Frontend job: build plus the full vitest suite green.
- CI Rust jobs green.

## E2E Tests

- Chat-switch bench `idle` scenario (CI, base against head):
  - one chat open for 60 s quiet, then 60 s while another chat is written to and its state changes;
  - reports requests by method and WebSocket bytes for each side.
  - Expected on head: no `get_session_history` in either phase, and `get_config_state` only at load.
- The existing chat-switch scenarios and webview checks stay green.

## Manual / cURL Tests

N/A: the daemon speaks JSON-RPC over a Unix socket or WebSocket, and the bench above drives it the way a client does.
