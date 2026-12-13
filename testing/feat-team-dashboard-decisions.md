# feat/team-dashboard-decisions: Test Contract

Team Dashboard 11 (issue #1435, epic #1424): the plan decision queue and seat
requests. Builds on TD7 (#1431, the seat ledger), TD4 (#1428, My usage) and
TD10 (#1434, budgets and the store's alarm). Stacked on
`feat/team-dashboard-budgets`.

Terms:

- **Today**: the UTC day of the clock the store is given. **The last 30
  days**: today and the 29 days before. **The month before**: the 30 days
  before those. "2 consecutive months" means these two 30-day windows.
- **Active day** for a seat: a day in `rollup_daily` with at least one session
  or turn for the seat's person and harness.
- **Weekly peak**: the highest `7d` window peak in `rollup_quota_daily` over a
  7-day bucket. The 4 buckets end today, 7, 14 and 21 days ago. A bucket with
  no reading has no peak.
- **Cap hits**: distinct 5-hour slots in `quota_cap_hits` over the last 30
  days.
- **Rate-limit days**: not captured by any telemetry event today. They are
  recorded as unknown (`null`). An unknown count never triggers an upgrade and
  never blocks a downgrade. This is a deviation from the issue, written down
  in the report and the README.
- **Runners of decisions**: org owners and org admins (as for Seats). Anyone
  else gets 404 on the admin routes.

## Functional Behavior

Settings (org setting, kept in the org store's kv, with these defaults):

- **D1.** `time_zone` `"UTC"` (an IANA name), `upgrade_peak_percent` 90,
  `upgrade_peak_weeks` 3 (of 4), `upgrade_cap_hits` 6,
  `upgrade_rate_limit_days` 6, `upgrade_active_days` 15,
  `downgrade_min_monthly_microusd` 100,000,000, `downgrade_peak_percent` 80,
  `cancel_active_days` 4, `budget_warning_percent` 80. `GET` and `PUT
  .../decisions/settings`; a bad value is 400 naming the field. The windows
  (30 days, 4 weeks, 2 months, the 30-day cooldown, the 7-day stall) are
  fixed.

Rules (`cloud/src/decision-rules.ts`, pure; tokens and lines of code are never
inputs):

- **D2. Skips first**, in this order, each with a reason in the report:
  - `not_seen`: no event ever for the seat's person and harness.
  - `stalled`: no event from anyone for the seat's harness on any of the last
    7 days.
  - `cooldown`: the seat started (a change starts a new seat) in the last 30
    days, or a decision on that person and harness was approved or dismissed
    in the last 30 days.
- **D3. Cancel**: zero sessions in the last 30 days, or fewer than
  `cancel_active_days` active days in each of the last 30 days and the month
  before. Checked before upgrade and downgrade.
- **D4. Upgrade**: at least `upgrade_active_days` active days in the last 30
  days, and any of: a weekly peak ≥ `upgrade_peak_percent` in at least
  `upgrade_peak_weeks` of the 4 buckets; ≥ `upgrade_cap_hits` cap hits;
  ≥ `upgrade_rate_limit_days` rate-limit days (never, while unknown). The
  suggested plan is the next one up (`pro` → `max5x` → `max20x`,
  `team_standard` → `team_premium`, `chatgpt_plus` → `chatgpt_pro`); none
  known leaves the plan to the admin.
- **D5. Downgrade**: seat price ≥ `downgrade_min_monthly_microusd`; the plan
  has a next plan down (`max20x` → `max5x` → `pro`, `team_premium` →
  `team_standard`) and both have projection ratios (`cloud/src/plans.ts`,
  Claude: Pro 1, Max 5x 5, Max 20x 20, Team Standard 1.25, Team Premium
  6.25); both 30-day windows have a 7-day reading; the highest peak in each,
  × ratio(current) ÷ ratio(lower), is under `downgrade_peak_percent`; zero cap
  hits in the last 30 days. Plans with no known ratio (every Codex plan,
  `other`) are never proposed for downgrade.
- **D6. Budget warning** (one per organization, no seat): the open seats'
  monthly total ≥ `budget_warning_percent` of the active organization budget
  (TD10, `target_kind = 'org'`). No organization budget: no warning.
- **D7.** Each proposal carries `evidence` (the numbers above, with
  `rate_limit_days: null`) and a plain `reason_text`, for example "Reached 90%
  of the weekly limit in 3 of the last 4 weeks, on 22 active days of the last
  30."

Queue (`decisions` table in the org store, additive schema):

- **D8.** `decisions (decision_id PK, seat_id, person_id, harness, kind,
  evidence JSON, reason_text, status, source, plan, plan_label,
  monthly_microusd, created_at, updated_at, decided_by, decided_at, comment)`.
  Kinds: `upgrade`, `downgrade`, `cancel`, `budget_warning` (rules) and
  `new_seat`, `change`, `cancel` (requests). Statuses: `pending`, `held`,
  `approved`, `dismissed`, `withdrawn`, `expired`. `source`: `rule` or
  `request`.
- **D9. A rule run**: a proposal whose seat and kind already have a pending or
  held rule item updates that item's evidence and reason. Otherwise it adds a
  pending item. A pending rule item the run no longer proposes becomes
  `expired`. Held items stay. Requests are never touched by a run.
- **D10.** `POST .../decisions:run?dry_run=1` returns the report (proposed,
  skipped with reasons, what would be created, updated and expired) and writes
  nothing. Without `dry_run` it applies the run. Each run's report (the
  alarm's too) is kept as the last run and returned with the queue.
- **D11. The nightly job**: the store's alarm runs the rules at the next 04:00
  in the organization's time zone, and then every day at 04:00 (DST handled by
  converting the local time each day). It shares TD10's alarm: the alarm is
  set to the earliest of the budget hour, the earliest delivery and the
  nightly run. The nightly run is scheduled once any seat is open, and when
  the settings change.

Decisions:

- **D12. Approve** (`pending` or `held` only, else 409 `decision_closed`):
  - `upgrade`, `downgrade`, `change`: ends the seat and opens its successor
    on `on` (default today) with the plan and price given at approval
    (defaults: the suggested plan and the organization's latest price on it),
    in one transaction with the status change. Plan and price are checked as
    for a seat change.
  - `cancel`: ends the seat on `on`.
  - `new_seat`: opens a seat; plan, price and payer are required. An open seat
    for that person and harness is 409 `seat_open`.
  - `budget_warning`: records the approval; the ledger is unchanged.
  - A seat that has ended meanwhile is 409 `seat_ended`; nothing changes.
  - A failure inside the transaction leaves both the ledger and the decision
    as they were.
- **D13. Hold** (`pending` → `held`) and **dismiss** (`pending` or `held` →
  `dismissed`, with an optional comment).
- **D14.** Every approve, hold, dismiss, request, withdraw, applied run and
  settings change is an audit row (`decision.*`).

Requests (any member of the organization, from My usage):

- **D15.** `POST .../decisions/requests` with `kind` `new_seat` (harness,
  plan, optional `plan_label` for `other`), `change` (one of their open
  seats, new plan) or `cancel` (one of their open seats), and a `reason`
  (1 to 500 characters). Another open (`pending` or `held`) request by the
  same person for the same harness is 409 `decision_pending`. A new seat when
  they already have an open seat for that harness is 409 `seat_open`. A seat
  that is not theirs is 404.
- **D16.** `GET .../decisions/mine`: their open seats, their requests (newest
  first) and the plans per harness. `POST .../decisions/{id}:withdraw` on
  their own `pending` or `held` request → `withdrawn`; anyone else's is 404.

Console:

- **D17.** A Decisions screen for org owners and admins, after Seats:
  - Open (pending and held) and History tabs. Each item shows the person, the
    seat (harness, plan, price), the proposal and its reason, the evidence,
    the source (Rule or Request), when it was made.
  - Approve opens a dialog with plan, price and day for plan changes and new
    seats, the end day for cancels, and "Acknowledge" for a budget warning.
    Hold and Dismiss (with a comment) act on the row.
  - The last run: when, how many proposed, and every skip with its reason.
    "Check now" previews a run (dry run) in a dialog, and "Run rules" applies
    it.
  - Settings: the time zone and every threshold.
- **D18.** My usage gains "Seat requests": their seats, their requests with
  status, Withdraw on open ones, and "Request a change" (new seat, change
  plan, cancel) with a reason.

## Edge Cases and Error States

- A seat whose person left the organization is still judged; the queue names
  them from `persons`.
- A harness stalled for everyone skips every seat on it; it does not propose
  mass cancellations.
- A run with no open seats writes nothing but still keeps its report.
- Approving an item whose seat has ended or changed since: 409 `seat_ended`.
- A request for a harness with `other` plan needs a `plan_label`.
- The time zone `"Mars/Base"` is 400.

## Test Approach

- `cloud/test/decision-rules.test.ts` (pure, table tests): each rule with a
  passing and a failing fixture (cancel by idle and by low activity, upgrade
  by weekly peaks, by cap hits, not by unknown rate-limit days, not under the
  active-day floor; downgrade passing, blocked by price, by projection, by a
  cap hit, by a plan with no ratio, by a missing reading; budget warning on
  and off), each skip reason, settings validation, the next 04:00 in UTC,
  `America/New_York` across a DST change and `Asia/Kolkata`.
- `cloud/test/decision-store.test.ts` (the store, fake clock):
  - A run creates items, a second run updates instead of duplicating, an item
    no longer proposed expires, a held item stays, a request survives a run.
  - Dry run writes nothing.
  - Approve upgrade changes the ledger in one transaction; a forced failure
    inside it leaves the seat and the item unchanged.
  - Approve cancel, new seat, budget warning; 409s for closed items and
    ended seats.
  - Cooldown after a dismissal; the alarm runs the job at 04:00 local and sets
    the next.
  - The schema pin.
- `cloud/test/decision-routes.test.ts` (through the Worker): roles (member and
  team admin 404 on admin routes), validation, requests and their 409s,
  withdraw, mine, approve with plan and price, audit rows.
- Console: `DecisionsScreen.test.tsx` (queue, approve dialog, hold, dismiss,
  last run and skips, preview and run, settings) and the My usage request
  form and withdraw; `Console.test.tsx` nav.
- E2e (`cloud/admin/e2e/run.mjs`): a member requests a seat from My usage;
  the admin sees it, previews a run, approves it, and the seat appears in
  Seats; axe and CSP in both themes; screenshots.

## Smoke Tests

- `GET /v1/organizations/:org/decisions` as an org admin answers 200 with no
  items on a fresh org.

## E2E Tests

See Test Approach: `bun run admin:e2e` with the real Worker under `wrangler
dev`, Chromium, axe and CSP.

## Manual / cURL Tests

```bash
curl -s -X POST -H "authorization: Bearer $TOKEN" "$API/v1/organizations/$ORG/decisions:run?dry_run=1"
curl -s -H "authorization: Bearer $TOKEN" "$API/v1/organizations/$ORG/decisions?status=open"
curl -s -X POST -H "authorization: Bearer $MEMBER" -H 'content-type: application/json' \
  -d '{"kind":"new_seat","harness":"claude","plan":"pro","reason":"Starting on the agent project"}' \
  "$API/v1/organizations/$ORG/decisions/requests"   # 201; again: 409 decision_pending
```

## Acceptance Criteria (from #1435)

- Each rule has a passing and a failing fixture; each skip reason has a
  fixture.
- Approval is atomic: a forced failure mid-approval leaves the ledger
  unchanged.
- Requests survive a rule run.
- Every decision is audited.
- Out of scope: changing the plan at the provider, Slack digests.

## Review Fixes (staging review of PR #1501)

Each has a test.

- **D-R1. No paid successor for someone who left.** Approving a change, like
  approving a new seat, is `409 person_left` when the person is no longer a
  member; the seat and the request stay as they were. Ending a seat (a
  cancel) still works.
- **D-R2. A different plan gets its own price.** When the approval names a
  plan other than the proposal's and sends no price, the price is the
  latest seat price on that plan; with none, `400 body.monthly_microusd`.
  The dialog clears the price and its hint when the plan changes, and
  restores the proposal's price when it changes back.
- **D-R3. The decisions schedule never delays a budget's first check.** A
  new or changed budget's one-minute deadline is kept in the store until the
  budget job runs, so opening a seat or changing decision settings never
  moves the alarm past it.
- **D-R4. Stores from before get the nightly run.** On start, and in the
  alarm, a store with an open seat and no next nightly run schedules one,
  with or without budgets.
- **D-R5. Open requests always show.** My usage gets every pending and held
  request; the limit of 50 applies to closed ones only.
- **D-R6. The nightly run is audited.** Each applied nightly run writes one
  `decision.run` row with no actor, the run time and its counts. Its id comes
  from the scheduled time, so a retried alarm writes it once. The audit log
  names the actor "Bridge".

### Second review

- **D-R7. An edit during a budget run keeps its check.** The budgets branch
  now owns the check deadline: a run takes it before reading anything and
  puts it back if it throws, so a budget changed while the run reads the
  directory is checked again within a minute. Opening a seat or changing
  decision settings still never moves the alarm past it.
- **D-R8. A nightly audit row survives a D1 failure.** The applied run, its
  pending audit row (scheduled time and original counts) and the next run
  time are written together. The row is then sent to D1; on a failure it
  stays queued and the alarm retries it every 30 seconds until D1 takes it.
  Recovery writes one row with the original counts and applies no decisions
  again.
- **D-R9. Failure logs keep the log contract.** A failed nightly run or
  audit write logs only `{"event":"decisions","code":"run_failed"}` or
  `{"event":"decisions","code":"audit_failed"}`: no organization id, no
  error text. The suite's log shape check accepts exactly those two codes,
  and tests cause both.
