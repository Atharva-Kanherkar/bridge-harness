# fix/team-telemetry-policy-refresh: Test Contract

Two findings from the live staging run of the telemetry collector (issue
#1427, shipped in PR #1451, epic #1424) on 10 December 2026, with a real
account on a real Mac:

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

Review of the first fix (PR comment, 10 December 2026):

- **R1.** Waking sync ran a full sync pass (every collection, every owner)
  just to read `/v1/me`. Every read re-stamps the stored policy, and a
  re-stamped policy resumes a paused capture, so a server whose ingest says
  off while `/v1/me` says on gave a pause, wake, resume, refuse cycle with no
  bound. A paused collector also ticked only every 5 minutes, so a read that
  found the same level (off and on again) left capture paused up to 5 minutes.
- **R2.** Every held pass announced `sync/changed`, changed or not, so at
  every 5 minutes the open Account page read devices and owners from the cloud
  again.
- **R3.** The quit and sign-out flushes share the upload code, so an off
  answer during sign-out woke sync while the sign-in was being torn down.
- **R4.** The pause and its record were two writes; a failed record left the
  outbox cleared and the capture not marked paused.

## Functional Behavior

- **B1.** An upload answer that says capture is off (`409 telemetry_off`, or
  `403 not_managed`) for the current capture, during a tick, reads `/v1/me`
  once through the upload's own session and records the policy, after the
  outbox and cursors are cleared. No sync pass runs for it (R1).
- **B2.** No other answer reads or records the policy or wakes sync: accepted
  (`202`), refused (`400`, `413`), transient (`5xx`, `408`, a proxy `403`,
  `404`), `401`, `403 device_not_registered` (which registers the Mac, as
  before, without recording the policy), and an unreachable server.
- **B3.** When that read records level 0, the collector is woken and its next
  tick deletes the capture record, cursors, outbox and entry log. With the
  same level or a higher one, capture resumes from the next tick.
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
- **B8.** At most one early read every 5 minutes (R1). An off answer within 5
  minutes of the last early read reads nothing; capture stays paused until
  the next read (sync's own pass), as before this change.
- **B9.** A paused collector ticks every minute, not every 5 (R1): once the
  policy is read again, capture resumes within a minute.
- **B10.** The quit and sign-out flushes never read the policy or wake sync on
  an off answer; they still pause the capture (R3).
- **B11.** A held pass announces `sync/changed` only when it is the first held
  pass after any other outcome, or when it changed something (a telemetry
  level, a policy). A held pass that changed nothing announces nothing (R2).
- **B12.** The pause and its record commit in one transaction (R4).

Edge cases:

- An off answer for a capture that is no longer current (signed out and back
  in mid-upload) pauses nothing and reads nothing.
- A failed early read (unreachable, signed out meanwhile) leaves capture
  paused until sync's next pass reads the policy.

## Unit Tests

In `bridge-core/src/team_telemetry/tests.rs` (the fake ingest server also
answers `GET /v1/me`):

- `an_off_answer_reads_the_policy_at_once`: `409 telemetry_off`, then
  `403 not_managed` on a new capture, with `/v1/me` at level 0: one `/v1/me`
  request, no sync wake, level 0 recorded, the collector woken, and the next
  tick leaves no state, cursors, outbox or entry log. The real path: upload,
  session read, record, wake, stop.
- `only_an_off_answer_reads_the_policy`: `202`, `400`, `413`, `503`, `408`, a
  proxy `403`, `404`, `401`, `403 device_not_registered` and an unreachable
  server leave the stored policy as it was and sync unwoken.
- `an_early_read_happens_at_most_once_every_five_minutes`: `/v1/me` says on
  while ingest says off: the first refusal reads, capture resumes, the second
  refusal reads nothing; once 5 minutes pass, the next one reads again.
- `a_flush_never_reads_the_policy_or_wakes_sync`: the quit flush with `409`
  and the sign-out flush with `403 not_managed` pause the capture, make no
  `/v1/me` request and leave sync unwoken.
- `an_off_answer_for_an_old_capture_reads_nothing`: an upload for a capture
  that is no longer current gets `409`: nothing paused, nothing read.
- `a_paused_collector_ticks_every_minute`: after a `Paused` tick the next wait
  is `ON_TICK`; after `Off`, `OFF_TICK`.

In `bridge-core/src/cloud_sync/worker.rs` (new test module):

- `a_held_pass_checks_again_in_five_minutes`: next wait after each outcome:
  none `FIRST_PASS`, `Synced` `STEADY`, `Held` `STEADY`, each `Idle` `IDLE`.
- `a_wake_gets_through_a_held_wait_and_a_local_change_does_not`: with the last
  pass `Held`, a pending local change does not end a short wait early; a
  pending wake ends it at once. No timer thread.

In `bridge-core/src/cloud_sync/tests/org.rs`:

- `a_held_person_still_learns_a_new_telemetry_level`: managed, notice unread,
  the organization raises the level then sets it to 0: each pass is `Held`,
  each records the new level, and no `/records` request is made.
- `a_held_pass_announces_only_what_changed`: through the worker's pass: the
  first held pass announces, an unchanged one does not, a new level does.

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
