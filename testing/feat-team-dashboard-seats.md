# feat/team-dashboard-seats: Test Contract

Team Dashboard 7 (issue #1431, epic #1424): the seat ledger. One row per paid
agent seat per person per harness, with plan, monthly price and who pays.
Seats end, never get deleted. Builds on TD4 (#1428, the access model). A
stacked follow-up feeds the prorated seat cost into billed spend (epic rule 5).

## Functional Behavior

Store (`OrgTelemetry`, additive schema):

- **S1.** `seats(seat_id, person_id, harness, plan, plan_label,
  monthly_microusd, billing_source, payment_ref, started_on, ended_on,
  approved_by, note, created_at, updated_at)`. No row is ever deleted. The
  schema pin is updated.
- **S2.** At most one open seat (`ended_on IS NULL`) per person and harness,
  enforced by a partial unique index. A second one is refused.
- **S3.** `ended_on` is the first day without the seat. A seat is open on the
  days `started_on <= day < ended_on` (no end: up to and including today).
  `ended_on` is on or after `started_on`.
- **S4.** A change ends the open seat on day D and opens a new one starting D
  with the new plan, price or payer, in one transaction. Nothing changes
  when either half fails.
- **S5.** Cost: each day a seat is open costs `monthly_microusd / days in that
  calendar month`, summed in whole micro-dollars per seat over the range
  (rounded once per seat, not per day). A full calendar month costs exactly
  the monthly price.
- **S6.** Flags for open seats, from the store's rollups for that person and
  harness (usage or plan readings), relative to today (UTC):
  - `unconfirmed`: nothing ever seen. Shown as "Unconfirmed", not "Unused":
    the person may not have Bridge yet.
  - `stale`: seen, but nothing in the last 14 days.
  - otherwise no flag. `last_seen` is the latest day seen, or null.
- **S7.** Detected: a person whose latest plan reading for a harness names a
  plan and who has no open seat for that harness. Each carries the reading's
  plan text, a suggested plan, and a suggested price: the price of the
  organization's most recent seat with that harness and plan, or null.

Plans (`cloud/src/plans.ts`):

- **S8.** Plans per harness. Claude: `pro`, `max5x`, `max20x`,
  `team_standard`, `team_premium`, `enterprise`. Codex: `chatgpt_plus`,
  `chatgpt_pro`, `chatgpt_business`, `chatgpt_enterprise`. Every harness also
  takes `other`, which needs a `plan_label` (1 to 64 characters). Other
  harnesses take only `other`.
- **S9.** Billing sources: `org_admin_plan`, `company_card`, `reimbursed`,
  `personal`, `other`.
- **S10.** Reading plan text to a suggested plan.
  - Claude: "Pro" → `pro`; "Max (20x)" → `max20x`; "Max (5x)" or "Max" →
    `max5x`; "Team" → `team_standard`; "Enterprise" → `enterprise`.
  - Codex: `plus` → `chatgpt_plus`, `pro` → `chatgpt_pro`, `team` or
    `business` → `chatgpt_business`, `enterprise` → `chatgpt_enterprise`.
  - Anything else → `other` with the text as its label. Matching ignores case.

Routes (all under `/v1/organizations/:org_id`):

- **S11.** Only org owners and org admins. Team admins, members, guests and
  other organizations' admins get 404 on every seat route.
- **S12.** `GET seats?status=open|ended|all&limit&cursor` (default `open`).
  - Rows are newest start first and carry the seat fields, the person's name
    and email, `last_seen` and `flag`.
  - `summary` covers every open seat, not only the page: `open`,
    `monthly_microusd`, `stale`, `unconfirmed`.
  - The cursor is bound to its status.
- **S13.** `POST seats` opens a seat.
  - The person must be a member of the organization now.
  - `started_on` defaults to today.
  - A second open seat for the same person and harness is a 409
    `seat_open`.
  - Unknown keys, a bad plan for the harness, a missing label for `other`, a
    price outside 0 to $10,000 a month, or a bad date are 400.
- **S14.** `POST seats/:seat_id:end` with an optional `ended_on` (default
  today) ends it.
  - Ending an ended seat is a 409 `seat_ended`.
  - An `ended_on` before `started_on` is a 400.
  - An unknown seat is a 404.
- **S15.** `POST seats/:seat_id:change` ends the seat on `on` (default today)
  and opens its successor with the fields given (S4). An ended seat is a 409.
- **S16.** `POST seats:import` takes a CSV body with the columns
  `email,harness,plan,monthly_usd,billing_source,payment_ref,started_on,approved_by,note`.
  - Every row is checked:
    - the email belongs to a member;
    - the plan fits the harness;
    - the price has at most two decimals;
    - the dates are valid;
    - there is no open seat already;
    - no two rows open the same person and harness.
  - `?dry_run=1` returns the preview of every row with its errors and stores
    nothing.
  - Without it, any bad row is a 400 that names every bad row and its
    reasons, and stores nothing. A clean file opens every seat in one
    transaction.
  - A BOM, CRLF line ends and RFC 4180 quoting are accepted. At most 2,000
    rows and 1 MB.
- **S17.** `GET seats/detected` lists S7 with name and email, for people in
  the organization only.
- **S18.** `GET seats/cost?from&to` returns the range's prorated seat cost in
  total, per harness and per person and harness.
- **S19.** Every write is an `audit_events` row:
  - `seat.create`, `seat.end`, `seat.change`;
  - `seat.import` with the count, one row for the whole file.
  - The detail holds the seat id, person, harness, plan, price and dates.
  - The console labels each one.

Console (`/{org_id}/seats`, org owners and admins only):

- **S20.** Key figures: open seats, monthly total, stale, unconfirmed.
- **S21.** Tabs: Active (open seats with flags, Change and End), History
  (ended seats with their dates), Detected (with Add, price prefilled and
  editable).
- **S22.** "Add seat" opens a dialog: person (organization members), harness,
  plan (per harness; a label for Other), monthly price in dollars, billing
  source, start date, payment reference, approved by, note. A 409 says the
  person already has an open seat for that harness.
- **S23.** "Import CSV" opens a dialog:
  - pick a file and see the preview table of every row, with each bad row's
    reasons;
  - Import is enabled only when every row is valid;
  - "Download template" writes the header and one example row.
- **S24.** After any write the figures and tabs reload. Adding a detected seat
  removes it from Detected.
- **S25.** Team admins and members do not see Seats in the nav, and the route
  sends them home.

## Unit Tests

- `cloud/test/plans.test.ts`: S8 to S10, and S5 proration across months of
  28, 30 and 31 days and a leap February.
- `cloud/test/seat-csv.test.ts`: the CSV parser (quoting, BOM, CRLF, empty
  lines, header check, row and size caps) and price parsing.
- `cloud/test/org-telemetry.test.ts`: the schema pin.
- `cloud/admin/src/screens/SeatsScreen.test.tsx`: S20 to S24.
- `cloud/admin/src/seatPlans.test.ts`: the console's plans, harnesses,
  billing sources and CSV header match the Worker's.
- `cloud/admin/src/Console.test.tsx`: S25.

## Integration Tests

- `cloud/test/seats.test.ts` through the Worker with each role's token:
  - S11 to S19, with S2 to S7 read back through the routes, and a change
    that fails halfway inside the store leaving nothing changed;
  - the five acceptance criteria of #1431;
  - audit rows.

## Smoke Tests

- `bun run admin:build`, admin `tsc`, cloud `tsc`, oxlint, and
  `wrangler deploy --dry-run`.

## E2E Tests

- `cloud/admin/e2e/run.mjs`:
  - as the owner, open Seats with nothing yet;
  - add a seat;
  - see it in Active with Unconfirmed;
  - change its plan and see History;
  - end a seat;
  - import a CSV with a bad row and see the preview reject it, then fix the
    file and import;
  - add a detected seat from a plan reading;
  - screenshots in light and dark, plus axe and CSP;
  - a team admin gets no Seats.

## Manual / cURL Tests

- Covered by the route tests and the e2e. Staging: after deploy, the seat
  routes answer 401 signed out and the console bundle carries the Seats
  screen.
