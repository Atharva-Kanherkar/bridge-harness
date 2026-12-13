# feat/team-dashboard-retention: Test Contract

TD12 (#1436): retention, export, deletion and the content audit trail.
Plan note: "Plan: TD12 retention, export, deletion and content audit (#1436)".
Confirmed decisions:
1. Erase covers telemetry only. Seats, budgets and decisions are kept.
2. Export streams from the Worker (no R2 copy, no signed URL).
3. Person deletion swaps the person id on seats and decisions for a tombstone.

## Functional Behavior

### Retention (store alarm, daily)
- Each org store with events schedules a retention run (`retention_next_at`)
  at the next 03:00 UTC. A store from before this change schedules one on
  start and in the alarm. The alarm takes the earliest of every job.
- A run reads `telemetry_retention_days` from the organization's policy in
  D1. The cutoff is now minus that many days, and an event with `at` before
  the cutoff is expired. If D1 cannot be read, or the org is deleted or
  gone, the run deletes nothing and tries again at the next 03:00.
- Each batch (500 events) deletes, in one transaction:
  - the events;
  - their `events_fts` rows;
  - `sessions.has_text` set to 0 for each session left with no text.
- It also deletes the batch's R2 bodies. Those deletes happen before the
  rows go, so a failed R2 delete keeps the rows and the next run retries.
- While more expired events remain, the next batch is due within a minute.
  When none remain, the run is done and the next is the following 03:00.
- Kept: `rollup_*`, `sessions`, `quota_*`, seats, budgets and decisions.
  With a 30-day window, day-31 events and their bodies go and the rollups
  for that day stay unchanged.
- A run that deleted anything writes one `telemetry.retention_run` audit
  row: no actor, detail `{retention_days, cutoff, events, bodies}`, with an
  id fixed by the run, so a retried alarm writes it once. The row goes
  through the store's audit outbox, which retries D1 until it takes it.
  A run that deleted nothing writes no row.

### Export (`GET /v1/organizations/:org_id/telemetry/export`)
- Org owners only. Anyone else gets 404, the same as other admin-only
  lists.
- Query: `data=events|rollups` (required), `from`, `to` (`YYYY-MM-DD`,
  inclusive, at most 400 days apart, default the last 30 days), `kinds`
  (comma list of event kinds, events only), `text=true` (events only).
  Unknown keys and bad values: 400 naming the field.
- `events`: `application/x-ndjson`, one line per event, oldest first, with
  fields `event_id, kind, at, person_id, device_id, team_ids` (an array),
  `session_id, turn_id, origin, harness, harness_version, model,
  serving_model, billing_mode, repo, tokens, cost, quota, tool, approval,
  pr` (objects parsed) and `level`. With `text=true`, each event that has
  text includes `text`: inline text, or the R2 body decrypted. A body
  that cannot be read gives `text: null` and `text_unavailable: true`.
  `text_ref` and account email are never exported.
- `rollups`: `text/csv`, a header then one row per `rollup_daily` row in
  range, ordered by day then key.
- The response is a download (`content-disposition: attachment;
  filename="bridge-telemetry-<data>-<from>-<to>.<ext>"`, `cache-control:
  no-store`). The Worker pulls pages of 500 from the store, so memory stays
  flat however many rows there are.
- Before the first byte, one `telemetry.exported` audit row is written
  with `{data, from, to, kinds, text}`. If that write fails, nothing is
  exported (500).
- Round trip: the number of exported lines equals `COUNT(*)` of events in
  range, and of `rollup_daily` rows in range.

### Person deletion (`DELETE /v1/organizations/:org_id/telemetry/people/:person_id`)
- Org owners may delete anyone's data. A person may delete their own when
  the org policy `telemetry_self_delete` is true (default false). Anyone
  else gets 404.
- In the store, everything goes:
  - the person's events, their `events_fts` rows and their R2 bodies;
  - their rows in every rollup and summary table: `rollup_daily`,
    `rollup_hourly`, `rollup_hourly_presence`, `rollup_account_daily`,
    `rollup_tool_daily`, `rollup_quota_daily`, `rollup_team_person_daily`,
    `quota_latest`, `quota_account_latest`, `quota_cap_hits` and `sessions`.
- `rollup_team_daily` rows the person touched are recomputed from the
  remaining `rollup_team_person_daily` rows, and deleted when none remain.
  Team totals therefore drop by exactly the person's share.
- Seats and decisions keep their amounts and history. Their `person_id`
  becomes one tombstone per deletion, `deleted_<16 hex>`. Open seats stay
  open.
- Budgets on that person are archived and their `target_id` becomes the
  tombstone. Their deliveries' payloads are cleared, because they carry the
  name and spend. The person is removed from every email channel's
  `people`.
- The answer is `200 {deleted: {events, bodies, rollup_rows}, tombstone}`.
  Running it again finds nothing and answers zeros.
- One `telemetry.person_deleted` audit row: actor the caller, target the
  org, detail `{person_id, events, bodies, by_self}`.
- Deleting data never touches D1 membership. A person who still uploads
  starts a fresh history.

### Org erase (`POST /v1/organizations/:org_id/telemetry:erase`)
- Org owners only. Body `{confirm: "<organization name>"}`, exact. A
  mismatch is 400 `body.confirm`.
- Order: the content data key is deleted from storage and memory first.
  Then every telemetry table is emptied: `events`, `events_fts`, `sessions`,
  every `rollup_*` and `quota_*`. Then R2 objects under `org/<id>/` are
  deleted, 1000 per list page. Pages left over continue in the alarm
  (`r2_sweep` key) until the prefix is empty.
- Kept: seats, budgets with their alerts and deliveries, decisions,
  decision settings, the secrets key and the policy.
- After an erase, a body copied before it cannot be decrypted with any
  key the store can produce. The next long-text ingest makes a new key.
- Answer `200 {erased: {events, bodies}}`. One `telemetry.erased` audit
  row. `eraseTelemetry` is the function a future org deletion calls.

### Audit trail
- New actions: `telemetry.exported`, `telemetry.person_deleted`,
  `telemetry.retention_run` and `telemetry.erased`. Existing:
  `policy.telemetry_changed`, `telemetry.content_viewed`,
  `telemetry.content_searched`. All have console labels and are in the
  action filter.
- `policy.telemetry_changed` now includes `telemetry_self_delete`.
- A store-written row (retention) shows "Bridge" as its actor.
- Logs: any new failure logs only fixed events and codes. The suite's log
  shape check covers them.

### Console
- Policy, Telemetry section:
  - a toggle, "People can delete their own agent data"
    (`telemetry_self_delete`), with its diff line in the confirm dialog;
  - a "Data" card for owners: Export (events JSONL or daily rollups CSV,
    from/to, include text), and "Erase all agent data", whose dialog
    needs the organization name typed.
- Person usage page (owners): "Delete agent data", with a confirm dialog
  naming the person. After it, the page shows no usage.
- My usage: "Delete my agent data" when `telemetry_self_delete` is on (an
  org owner always). It shows whatever the range holds, since data older
  than the range still exists; with nothing recorded the answer says so.
  After it, My usage shows nothing recorded.
- Seats and plan decisions show "Deleted person" for a tombstone id.

## Review changes (2026-12-13)

These override the sections above where they differ.

- **Kill switch.** Automatic deletion runs only when the Worker var
  `TELEMETRY_RETENTION` is `on`. That covers the daily retention run and the
  erase of a deleted organization's store. Unset or anything else: the run
  deletes nothing and moves to the next 03:00. Both environments ship it
  unset.
- **Waking idle stores.** A Worker cron, hourly, wakes 1/24 of the
  organizations each hour (by a hash of the id), so each store is woken once
  a day. Waking a store that never stored anything writes nothing. Waking
  schedules retention.
- **Deleted organizations.** A store whose organization row has
  `deleted_at` set is erased at its retention run (switch on), and audited
  as `telemetry.erased` with no actor. A row that cannot be read, or is
  missing, still skips the run.
- **Serial.** A retention run, an erase and the person-deletion batches all
  run in the store's serial queue, so none interleaves with another or with
  ingest.
- **Ingest.** Events older than the organization's retention window are not
  stored; the answer counts them as `expired`.
- **Content key.** The cached key is tied to the stored wrapped key. An
  unwrap that finishes after the key was deleted or replaced is not cached.
- **Audit of destruction.** `telemetry.person_deleted` and `telemetry.erased`
  are queued in the store's outbox in the same transaction as the deletion,
  with the actor, then sent to D1. The Worker no longer writes them.
  Store-written rows use the `store_audit:` key prefix, so a rollback never
  sends one as `decision.run`.
- **Policy.** Changing `telemetry_self_delete`, or lowering
  `telemetry_retention_days`, needs an org owner. An org admin gets 403
  `role_required`. Raising retention stays open to org admins.
- **Self-delete removes content only.** It deletes the person's events, R2
  bodies, search rows and sessions. Every rollup, seat, decision, budget and
  email channel stays under their own id, so budgets and seat governance
  are unchanged. An org owner's delete is the full deletion with the
  tombstone. The answer and the audit detail carry `scope: "content" | "all"`.
- **Bounded deletion.** A person deletion handles at most 10 batches of 500
  per call. If more remain, it answers `pending: true` and the alarm goes on
  every few seconds, in serial, until done; the audit row is queued with the
  last batch. A full deletion moves the rollups, the tombstone and the
  budgets in its first step. Search rows are found through an
  `events_fts_ids` map, not a scan.
- **Decisions last run.** An owner's delete replaces the person's id in the
  stored last run with the tombstone. An erase clears the stored last run.
- **Export limits.** Before the audit row, the store counts the rows in
  range. More than 200,000 events (100,000 with `text=true`) or 400,000
  rollup rows is 400 `query.from` (narrow the range). Pages are 1,000 events
  (250 with text, and at most 4 MB of text) and 2,000 rollup rows. Text is
  given only for the kinds the current level shows: `prompt` from level 3;
  `reply` and `tool.io` at 4. CSV cells are neutralised against formulas
  as in the audit export. The answer has `x-content-type-options: nosniff`.
  Where the browser supports it, the console streams the download to disk.
- **Sweep.** The erase sweep pages R2 with `startAfter` on the last key,
  runs only when due, and checks keys against an index on
  `events(text_ref)`.
- **Hardening.** An unknown kind is refused without echoing it. The erase body
  is capped at 4 KB. Team totals are recomputed with `TOTAL()`, and the
  touched keys are bound in chunks. A delivery whose payload a deletion
  cleared stays `dropped`.
- **Smoke.** `cloud/scripts/smoke.mjs` checks each new route answers 401
  without a token, with `cache-control: no-store`, and that CORS allows
  the console origin (exposing `content-disposition`) and not another.

## Unit Tests
- `cloud/test/telemetry-retention.test.ts` (store, fake clock):
  - A 30-day window removes day-31 events, their R2 objects and their
    `events_fts` rows. It keeps every rollup row unchanged and keeps day-29
    events.
  - Batches: 1200 expired events take three batches, each next run is due
    within a minute, and after the last the next is the following 03:00
    UTC.
  - `has_text` goes to 0 for a session whose text expired, and stays 1 for
    one with text left.
  - A failed R2 delete keeps the rows and a later run removes them.
  - One audit row per run with the counts, written once across retried
    alarms. A run that deletes nothing writes none.
  - A D1 policy read failure deletes nothing and keeps the schedule.
  - A store from before is scheduled on start.
- `cloud/test/telemetry-delete.test.ts` (store):
  - Person deletion leaves no event, `events_fts`, R2 object or rollup row
    for them. Another person's rows are untouched.
  - `rollup_team_daily` equals the sum of the remaining
    `rollup_team_person_daily`, and drops by the person's share.
  - Seats and decisions are tombstoned with their amounts kept. The
    person's budget is archived with its target tombstoned and its payloads
    cleared. The person is gone from email channels.
  - Erase deletes the key first, empties the telemetry tables and every R2
    object under the prefix, and keeps seats, budgets and decisions.
  - An old body sealed before the erase does not decrypt after it.
  - The R2 sweep continues in the alarm until the prefix is empty.
- `cloud/test/policy.test.ts` (or existing policy tests):
  `telemetry_self_delete` defaults to false, is validated as a boolean, and
  is audited in `policy.telemetry_changed`.

## Integration / Functional Tests
- `cloud/test/telemetry-admin-routes.test.ts`:
  - Export, events: a line count equal to the events in range. `kinds`
    filters. `text=true` includes inline and R2 text. `text_ref` and
    `account_email` are absent. One `telemetry.exported` row, written
    before streaming.
  - Export, rollups: a CSV with a header and the same row count as
    `rollup_daily` in range.
  - Export: 404 for an org admin, team admin and member. 400 for a bad
    `data`, a range over 400 days, an unknown key, or `kinds` with
    `data=rollups`.
  - Person delete: 200 for an owner; 404 for an admin. Self-delete is 404
    with the policy off and 200 with it on. A repeat answers zeros. One
    `telemetry.person_deleted` row.
  - Erase: 400 for a wrong name; 200 for the owner; 404 for an admin. One
    `telemetry.erased` row. Overview afterwards shows no usage.
  - The log shape check passes for the whole suite.
- Console unit tests (vitest + FakeCloud):
  - Policy: the toggle and its diff line; Export builds the right URL; the
    Erase dialog needs the exact name.
  - Person page: the delete dialog and the empty state after.
  - My usage: the button shows only when the policy allows it, and the
    empty state after.
  - Audit: labels for the four new actions; "Bridge" for retention rows.
  - Seats and decisions: "Deleted person" for a tombstone id.

## Smoke Tests
- `cd cloud && npx vitest run`, typecheck and lint are clean.
- `NODE_OPTIONS=--no-experimental-webstorage bun run admin:test` and
  `bun run admin:typecheck` are clean.
- `bun run lint` (the ratchet) passes.

## E2E Tests
- `bun run admin:e2e` (real Worker in `wrangler dev`, Chromium, axe, CSP):
  - an owner exports events and rollups (a download with a non-zero line
    count);
  - turns on self-delete; a member deletes their own data from My usage;
  - deletes a person's data from their page;
  - erases all agent data after typing the org name;
  - the audit log shows each action with its label.
- Light and dark screenshots of the Data card, the erase dialog and My
  usage after deletion.

## Manual / cURL Tests
- `curl -H "authorization: Bearer $TOKEN" "$BASE/v1/organizations/$ORG/telemetry/export?data=events&from=2026-12-01&to=2026-12-13" | wc -l`
  equals the event count for the range.
- `curl -X DELETE -H "authorization: Bearer $TOKEN" "$BASE/v1/organizations/$ORG/telemetry/people/$PERSON"`
  answers `{deleted: {...}, tombstone}`. A second call answers zeros.
- `curl -X POST -H "authorization: Bearer $TOKEN" -d '{"confirm":"Acme"}' "$BASE/v1/organizations/$ORG/telemetry:erase"`
  answers `{erased: {...}}`. A later `wrangler r2 object list` with prefix
  `org/$ORG/` is empty.
