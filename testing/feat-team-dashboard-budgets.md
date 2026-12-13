# feat/team-dashboard-budgets: Test Contract

Team Dashboard 10 (issue #1434, epic #1424): budgets and spend alerts.
Builds on TD2 (#1426, the org store), TD3 (#1427, the device collector and
`account/telemetry_status`), TD4 (#1428, who may read what) and TD7 (#1431,
the seat ledger and `seatCostIn`).

Terms:

- **Month**: a UTC calendar month, `YYYY-MM`. "Today" is the UTC day of the
  clock the store is given.
- **Target people**: `org`, everyone in the store (people who have left keep
  their spend); `team`, the people in the team's subtree today
  (`teamSubtree`); `person`, that person.
- **Billed spend** this month: `api_key` cost (`COALESCE(reported,
  estimated)` from `rollup_daily`, days from the 1st to today) plus every
  target person's seat cost from the 1st to today (`seatCostIn`). Usage with
  `billing_mode` `subscription`, `local` or `unknown` never counts.
- **Unpriced turns**: `unpriced_turns` of `api_key` usage this month for the
  target people. Shown, never guessed.
- **Runners**: org owners, org admins and team admins.

## Functional Behavior

Store (`OrgTelemetry`, additive schema, pure math in `cloud/src/budgets.ts`):

- **B1.** New tables `budgets`, `budget_alerts (budget_id, month, threshold,
  fired_at, spent_microusd, unpriced_turns, PRIMARY KEY (budget_id, month,
  threshold))` and `budget_deliveries`. At most one active (not archived)
  budget per target. The schema pin is updated; nothing existing changes.
- **B2.** `spendOf(target, today)` returns `{api_key_microusd,
  seats_microusd, total_microusd, unpriced_turns}` by the terms above.
- **B3.** Forecast to month end = total + (`api_key` spend of the 7 days
  ending today ÷ 7) × days left after today + the rest of the month of every
  target seat open today (`seatCostIn(seat, tomorrow, month_end,
  month_end)`). On the last day of the month the forecast equals the total.
- **B4.** Evaluation of one budget at time T: `percent = total ×
  100 / month_microusd`. Every threshold ≤ percent not yet in
  `budget_alerts` for (budget, month) is inserted. If any was new, one
  delivery per channel is queued for the **highest** new threshold only.
  Evaluating again at the same spend inserts and queues nothing. The first
  evaluation in a new month starts fresh.
- **B5.** The alarm: when it runs it evaluates every active budget, then
  sends due deliveries, then sets the next alarm to the earliest of: the next
  whole hour (while any budget is active) and the earliest pending
  delivery's `next_at`. With neither, no alarm is set. Creating or changing a
  budget sets the alarm to run within a minute (now + 60 s) unless one is
  already set earlier, so a test's request never races a background run.
  The DO exposes `runBudgets(orgId, nowMs)` so tests drive it with a fake
  clock; `alarm()` calls it with `Date.now()`.
- **B6.** Delivery: a success marks the delivery delivered. A failure (a
  thrown error, a non-2xx answer, or 10 s without one) increments
  `attempts`, sets `next_at = now + 1 min × 4^(attempts-1)` capped at 6 h,
  records `last_error` on the delivery and `last_failure_at`,
  `last_failure_channel`, `last_failure_error` on the budget. After 6
  failed attempts the delivery is `failed` and is not retried. A later
  successful delivery for the budget clears its last failure.
- **B7.** Channels (at most 5 per budget, each with a server id
  `ch_<12 hex>`):
  - `email`: `people`, 1 to 10 person ids. The people must be current members
    of the org, or people in a team admin's scope. Addresses are read from
    the directory when sending; people with no address are skipped. Email
    goes through the optional `EMAIL` binding from `BUDGET_EMAIL_FROM`. When
    either is unset, the delivery fails with "Email is not set up", recorded
    by B6.
  - `slack`: `url` must start with `https://hooks.slack.com/services/` and be
    at most 512 characters. The body is `{ "text": <message> }`.
  - `webhook`: `url` must be `https:` with a DNS hostname (not an IP literal,
    `localhost` or `*.localhost`), at most 2048 characters. The body is
    `{ "type": "budget.threshold_crossed", "budget": {...}, "month",
    "threshold", "percent", "spent": {...}, "unpriced_turns" }`. Headers:
    `Bridge-Event: budget.threshold_crossed` and `Bridge-Signature:
    t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + body)>`. The
    signing secret is `whsec_` plus 32 random bytes in base64url.
- **B8.** Secrets: Slack URLs, webhook URLs and signing secrets are stored
  AES-GCM encrypted under an org secrets key. That key is wrapped by
  `TELEMETRY_CONTENT_KEY` and kept apart from the content data key.
  Responses show `hint` only: host, an ellipsis, and the URL's last 4
  characters. A full URL or a secret never appears in any response except
  the one-time `signing_secrets` (B10), and never in an audit row. With
  `TELEMETRY_CONTENT_KEY` unset, adding a Slack or webhook channel answers
  503 `budget_secrets_unavailable`, while budgets with email or no channels
  still work.
- **B9.** The message names the target, the month, the threshold, the percent
  (whole number, rounded down), billed spend with its API key and seat parts,
  and the budget. When unpriced turns > 0 it adds "N turns had no price and
  are not counted." It never mentions API-equivalent value.

Worker routes (`cloud/src/budget-routes.ts`):

- **B10.** `POST /v1/organizations/:org_id/budgets` takes `{target_kind,
  target_id, month_microusd, thresholds?, channels?}` and answers 201
  `{budget, signing_secrets: [{channel_id, secret}]}`.
  - `month_microusd` is an integer from 1 to 10^13.
  - `thresholds` are 1 to 5 distinct integers from 1 to 200, stored sorted.
    The default is `[50, 80, 100]`.
  - An `org` target's `target_id` must equal the org id. A `team` target
    must be a live team of the org. A `person` target must be a current
    member of the org.
  - It answers 409 `budget_exists` when an active budget has that target.
- **B11.** `GET /v1/organizations/:org_id/budgets` answers `{month, today,
  budgets: [BudgetView]}`, org budget first, then teams by name, then people
  by name. A `BudgetView` has:
  - id, target and `target_name`, `month_microusd`, `thresholds`, and the
    channels, masked;
  - `spent` (B2), `percent`, `forecast_microusd`, and `fired` (the thresholds
    fired this month);
  - `days`: cumulative billed spend per day from the 1st to today;
  - `last_failure` (`{at, channel_id, kind, error}` or null), `can_edit`,
    `created_by` and `created_at`.
- **B12.** `PATCH /v1/organizations/:org_id/budgets/:budget_id` takes
  `{month_microusd?, thresholds?, channels?}`.
  - `channels` replaces the list. An entry `{channel_id}` keeps that stored
    channel, secrets included. A new webhook's secret is returned in
    `signing_secrets`.
  - A new amount or new thresholds remove this month's fired thresholds that
    the spend no longer reaches, so they can fire again.
  - Pending deliveries of a removed channel are dropped.
  - It answers 404 for an archived or unknown budget.
- **B13.** `POST /v1/organizations/:org_id/budgets/:budget_id:archive` sets
  `archived_at` and drops pending deliveries. It answers 200 `{budget}`, and
  404 when already archived or unknown.
- **B14.** Who may do what:
  - Org owners and org admins read and write every budget.
  - A team admin reads the budgets of teams in their subtree and of people in
    their scope. They may create, change or archive only person budgets for
    people in their scope. An org or team target answers 403
    `budget_target_forbidden`, and a person outside their scope answers 400.
  - Members, guests, other organizations and unknown orgs get 404, as for
    seats.
  - Every write writes an audit row (`budget.create`, `budget.update`,
    `budget.archive`) holding the ids, target, amount, thresholds and channel
    kinds, never a URL or a secret.
- **B15.** `GET /v1/me/telemetry/budget` uses a device token and the
  caller's own person.
  - A person no org manages, or whose org's level is 0, gets 200 `{month,
    budgets: []}`.
  - Otherwise it answers the active budgets that cover them, most used
    first: their person budget, budgets of teams whose subtree holds them
    today, and the org budget. Each has `target_kind`, `name`, `percent`,
    `state` (`ok` under 80, `warning` from 80, `over` from 100),
    `month_microusd` and `spent_microusd`.
  - Team budgets are listed only when the org's
    `telemetry_member_visibility` is `team_totals` or `org_totals`, and the
    org budget only when it is `org_totals`. Org owners and admins see every
    budget that covers them.

Console (`cloud/admin`):

- **B16.** A **Budgets** screen (`/{org}/budgets`, nav label "Budgets") for
  runners, placed after Repositories. Members are redirected like the other
  runner screens and never read `/budgets`.
  - One row per budget: target (linked to the team or person page), budget,
    spent with "API keys" and "seats" parts, % used with a bar, forecast,
    and the alert thresholds with the fired ones marked. It also shows the
    channels, masked, "N unpriced turns" when there are any, and the last
    failure when there is one.
  - A chart for the selected budget, the first by default: cumulative spend
    as a solid line, the forecast dashed to month end, and the budget as a
    horizontal line. It is drawn as SVG with no inline style.
- **B17.** **New budget** and **Edit** open one form:
  - Target kind, offered by role. Target: a team from the teams list, or a
    person from `people` in scope.
  - Amount in dollars, and thresholds as a comma list.
  - Channels: add an email channel (pick people), Slack (URL) or webhook
    (URL). A kept secret channel shows its hint and can be removed but not
    edited.
  - After a save that returns `signing_secrets`, a dialog shows each secret
    once, with a copy button.
  - **Archive** asks for confirmation.
  - Validation errors from the server show in the form.
- **B18.** Level 0: the "Agent telemetry is off" notice, as on the other
  usage screens, and the budgets list still loads. Empty: "No budgets yet."
  with the New budget button for anyone who may create one.

Device (Rust and desktop):

- **B19.** `team_telemetry::tick` reads `GET /v1/me/telemetry/budget`
  through the upload session at most every 15 minutes while capture is above
  0. It stores the answer in the new `team_telemetry_budget (person_id
  PRIMARY KEY, org_id, body, read_at)` migration table.
  - A failed read keeps the stored answer.
  - Capture going to 0, or another person signing in, deletes the stored
    answer.
  - It never blocks a turn and never changes the upload outcome.
- **B20.** `account/telemetry_status` gains `budget?: {targetKind, name,
  percent, state, monthMicrousd?, spentMicrousd?, month}`. It is the stored
  budget with the highest percent, present only when its state is
  `warning` or `over`. The protocol change is additive: the schema and
  `protocol.ts` are regenerated, and the handshake is not bumped.
- **B21.** The Usage screen shows a quiet banner when `budget` is present:
  - `warning`: "You've used 82% of your $50.00 agent budget for December."
    For a team, "Platform has used 82% of its agent budget for December."
    For the org, "Your organization has used 82% of its agent budget for
    December."
  - `over`: the same text with "all of".
  - It shows "Open My usage" when `myUsageUrl` is set. It never blocks
    anything.

## Edge Cases and Error States

- A budget for a person who later leaves the org keeps working: their
  spend still counts. A team budget follows the team's members today.
- An archived team's budget: the team is not live, so it covers nobody
  and its spend is $0.
- A $0 seat counts as $0. A seat that ended last month counts nothing.
- More than 5 channels, an unknown channel kind, an unknown `channel_id`
  in PATCH, an email person who is not a member, a Slack URL off
  `hooks.slack.com`, `http:` webhooks, or IP literal hosts all answer 400
  with the field named.
- Unknown keys in a body or query answer 400 (`strictObject` /
  `strictQuery`). A bad budget id in the path answers 404.
- A delivery whose budget was archived or whose channel was removed is
  dropped, not sent.
- Two alarms at the same moment cannot send a delivery twice: the
  delivery is claimed (`attempts`, `next_at` moved) in the same
  synchronous transaction before the fetch.

## Test Approach

- `cloud/test/budgets.test.ts` (pure): forecast, the crossing rule (0 to 82%
  fires only 80), backoff steps and cap, the HMAC signature against a known
  vector, URL checks, masking, and the message text.
- `cloud/test/budget-routes.test.ts`, through the Worker:
  - Each role's rights, validation, 409, PATCH keep and remove, archive.
  - The audit rows.
  - No full URL or secret in any list, create, PATCH or audit body.
  - `/v1/me/telemetry/budget` for each visibility setting and for level 0.
- Store tests in the same file, with a fake clock:
  - Acceptance 1: a $50 person budget with $41 of `api_key` spend fires 80
    once, one delivery per channel.
  - Acceptance 2: $500 of subscription usage fires nothing.
  - Acceptance 3: a failing webhook retries with backoff and records the
    failure on the budget.
  - A new month fires again.
  - The alarm schedule.
  - Seats prorate into spend.
- `cloud/test/org-telemetry.test.ts`: the schema pin.
- Rust (`team_telemetry/tests.rs`):
  - The budget is read and stored after an upload.
  - It is not read again within 15 minutes.
  - It is cleared when capture is off.
  - `telemetry_status` shows only `warning`/`over`.
  - The protocol drift test passes after regeneration.
- Desktop: `UsageScreen.test.tsx`, banner text for person, team and over.
  Screenshots in light and dark in mock mode.
- Console:
  - `BudgetsScreen.test.tsx`: the list, the chart, the form (create, edit,
    keep a channel, the secret dialog), archive, the level 0 notice, and a
    team admin's limited target kinds.
  - `Console.test.tsx`: the nav and member redirect.
- E2e (`cloud/admin/e2e/run.mjs`):
  - The Budgets screen in both themes with axe and CSP.
  - An org admin creates a person budget with an email channel. The alarm
    runs under `wrangler dev`, so the row shows a fired threshold and the
    "Email is not set up" failure.
  - Screenshots.

## Smoke Tests

- `GET /v1/organizations/:org/budgets` as an org admin answers 200 with
  `budgets: []` on a fresh org.

## E2E Tests

See Test Approach: `bun run admin:e2e` with the real Worker under `wrangler
dev`, Chromium, axe and CSP.

## Manual / cURL Tests

```bash
curl -s -H "authorization: Bearer $TOKEN" "$API/v1/organizations/$ORG/budgets"
curl -s -X POST -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"target_kind":"person","target_id":"'$PERSON'","month_microusd":50000000,"channels":[{"kind":"webhook","url":"https://example.com/hook"}]}' \
  "$API/v1/organizations/$ORG/budgets"   # 201, signing_secrets once, no url in body
curl -s -H "authorization: Bearer $DEVICE_TOKEN" -H "bridge-device-id: $DEVICE" "$API/v1/me/telemetry/budget"
```

## Acceptance Criteria (from #1434)

- A person budget of $50 with $41 of `api_key` spend fires the 80% alert
  once, one delivery per configured channel.
- $500 of API-equivalent subscription usage fires nothing.
- A failing webhook retries with backoff and records the failure on the
  budget row.
- Webhook URLs never appear in any API response in full.
- Tests: alarm evaluation with a fake clock, proration, idempotent firing,
  HMAC signature, masking; banner test in light and dark.

## Review Fixes (staging review of PR #1499)

These change B2, B4, B6 and the console's threshold badges. Each has a test.

- **R1. Each turn's own price.** `rollup_daily` gains `cost_microusd`, the
  sum of each turn's reported cost, else its estimate. A store from before
  adds the column once and fills it from `events`; a row with no events left
  keeps `COALESCE(reported, estimated)`. Billed spend, the daily chart and the
  forecast read it. A $7 estimated-only turn plus a $4 reported-only turn on
  the same day, person, harness, model, repo and billing mode is $11; a turn
  with both prices counts its reported one.
- **R2. A month's last hour still alerts.** The store remembers the last
  month it evaluated. The first run in a new month evaluates that month
  through its last day before the new one, recording under that month's
  key, so a retry fires nothing twice. A budget created after that month
  is not judged on it.
- **R3. Archive and channel removal stop queued sends.** Each delivery is
  checked and claimed (`attempts` + 1, `next_at` pushed out) immediately
  before it is sent, not in a batch. Its outcome is written only while that
  claim holds (`status = 'pending'` and the same `attempts`), so a failure
  in flight never moves a dropped delivery back to pending. A send that went
  is still recorded as delivered.
- **R4. A huge percent never discards the device answer.** The device route
  caps `percent` at 4294967295 (`u32::MAX`), and the Mac reads any larger
  or fractional number as that cap, so the other budgets still load.
- **R5. Reached, not sent.** A fired threshold is labelled "reached". It
  says "sent" only when a delivery of it this month was delivered. The list
  carries `sent: number[]` beside `fired`. The browser run checks the
  failed email case and a budget with no channels.

### Second review

- **R6. The first budget's month still closes.** A run that finds no
  remembered month, or one older than this month, first judges the month
  before through its last day. A store's first budget, made at 23:59:30 on
  the last day and over 80% at 23:59:45, alerts at 00:00:30 under that
  month, once, with no earlier run.
- **R7. Sent belongs to the crossing that stands.** A threshold says "sent"
  only when a delivery queued at or after its current `fired_at` was
  delivered. After the amount goes up, the reset threshold says neither;
  when it fires again and that webhook fails, it says "reached". The old
  delivery row stays.
- **R8. An edit during a run keeps its one-minute check.** A new or changed
  budget sets a check deadline a minute out, kept in storage until a budget
  run starts. The run takes the deadline before it reads anything and puts
  it back if it throws, so a change made while the run reads the directory
  sets a fresh one and the next alarm is within a minute, not the next hour.
