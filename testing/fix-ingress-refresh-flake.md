# fix/ingress-refresh-flake: test contract

`e5_a_slack_mention_starts_one_run_carrying_it_and_a_replay_starts_none` in
`src-tauri/bridged/tests/workflows.rs` failed once on CI (PR #1268, push run) with
`{"announced":0}` and passed on the same commit in the pull request run.

## Functional Behavior

- The journey no longer asserts the manual refresh's own count. `connector_refresh`
  documents 0 for a cycle that is already running (it queues a recheck) and records a
  failure reason for a cycle that fails; both leave the item to arrive later.
- It refreshes until the Slack mention is in the Inbox, asserts it is stored once,
  and on timeout prints every refresh result and the recorded poll state.
- Everything after is unchanged: one event fires one run, the run carries the event,
  a replayed cycle announces nothing, and the trigger preview reads one match.

## Unit Tests

N/A: test-only change.

## Integration / Functional Tests

- `cargo test -p bridged --test workflows` passes.
- With the mention file written 600 ms after the first refresh (a scratch variant, not
  committed), the journey still passes; the old assertion fails there.
- `node scripts/clippy-ratchet.mjs` passes.

## Smoke Tests

N/A: no product code changes.

## E2E Tests

The journey is itself the end-to-end test.

## Manual / cURL Tests

N/A.
