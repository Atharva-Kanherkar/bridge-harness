# fix/team-telemetry-policy-refresh: Test Contract

Two findings from the live staging run of the telemetry collector (#1427,
epic #1424) on 10 December 2026, with a real account on a real Mac:

- **F1.** The organization turned telemetry off. The next upload got
  `409 telemetry_off`, and the collector cleared its outbox and cursors at
  once. But the Mac's copy of the policy was only read again on cloud sync's
  own schedule, so the paused capture record stayed until then (17 minutes in
  the run). The collector never asked sync to read the policy.
- **F2.** A person an organization has just started managing is held until
  they read the managed notice: every sync pass ends `Held`, and the next one
  waited `IDLE`, one hour. A held pass still reads `/v1/me` and records the
  organization's telemetry policy, so a level change made by an admin reached
  the Mac up to an hour late.

## Functional Behavior

- **B1.** An upload answer that says capture is off (`409 telemetry_off`, or
  `403 not_managed`) for the capture that is current wakes cloud sync once,
  after the outbox and cursors are cleared. The policy is read on the next
  pass, not on sync's schedule.
- **B2.** No other answer wakes sync: accepted (`202`), refused (`400`, `413`),
  transient (`5xx`, `408`, a proxy `403`, `404`), and an unreachable server.
  An upload every minute must not add a `/v1/me` call every minute.
- **B3.** Once the woken pass records level 0, the next collector tick deletes
  the capture record, cursors, outbox and entry log (the existing
  `stop_capture`). With a changed policy above 0, capture resumes from that
  tick (the existing resume path).
- **B4.** After a `Held` pass, sync waits `STEADY` (5 minutes) instead of
  `IDLE` (60 minutes). `Idle` outcomes (signed out, no address, nothing on)
  still wait `IDLE`. `Synced` still waits `STEADY`. Failures are unchanged.
- **B5.** A wake still gets through while held: `wake` ends a held wait at
  once. A local change alone still does not (nothing syncs before the notice
  is read).
- **B6.** A held pass records a changed telemetry policy (level up, level down
  to 0) without the notice being read, and the collector wakes on it.
- **B7.** Nothing changes for a held person's records: no `/records` request
  before the notice is read (the existing hold test keeps passing).

Edge cases:

- An off answer for an old capture (signed out and back in mid-upload) does
  not pause the new capture and does not wake sync.
- The quit and sign-out flushes go through the same upload code: an off answer
  there also wakes sync, which is harmless (a pass that finds nobody signed in
  is `Idle`).

## Unit Tests

In `bridge-core/src/team_telemetry/tests.rs`:

- `an_off_answer_asks_sync_to_read_the_policy_now`: `409 telemetry_off`, then
  `403 not_managed` on a new capture: each wakes sync once; with level 0 read
  next, the next tick leaves no state, cursors, outbox or entry log.
- `only_an_off_answer_wakes_sync`: `202`, `400`, `503`, a proxy `403` and an
  unreachable server leave sync's woken flag unset.

In `bridge-core/src/cloud_sync/worker.rs` (new test module):

- `a_held_pass_checks_again_in_five_minutes`: next wait after each outcome:
  none `FIRST_PASS`, `Synced` `STEADY`, `Held` `STEADY`, each `Idle` `IDLE`.
- `a_wake_gets_through_a_held_wait_and_a_local_change_does_not`: with the last
  pass `Held`, a pending local change does not end a short wait early; a wake
  does.

In `bridge-core/src/cloud_sync/tests/org.rs`:

- `a_held_person_still_learns_a_new_telemetry_level`: managed, notice unread,
  the organization raises the level then sets it to 0: each pass is `Held`,
  each records the new level, and no `/records` request is made.

## Integration / Functional Tests

Filtered runs only on the Mac (a `bridged` daemon test deletes the real
Keychain sign-in):

- `cargo test -p bridge-core --lib team_telemetry`
- `cargo test -p bridge-core --lib cloud_sync`
- `cargo test -p bridge-core --lib store::`
- `cargo test -p bridge-core --lib bridge_account`

All pass. CI runs the full workspace.

## Smoke Tests

- `cargo build -p bridged` and the sandboxed signed-out run from #1451:
  handshake, `account/telemetry_status` returns level 0, clean quit.

## E2E Tests

After merge, with the user's dev build rebuilt from main and their account
marked managed on staging for the test only (undone after):

1. Level 1 in the admin console: capture starts.
2. Level 0 without reading the managed notice: within a minute of the
   upload's `409`, the Mac reads level 0 and holds no capture state.
3. Level 1 again, notice still unread: the Mac reads it within 5 minutes.

This needs the user's signed-in Bridge; it is run with them.

## Manual / cURL Tests

N/A: no wire or Worker change.
