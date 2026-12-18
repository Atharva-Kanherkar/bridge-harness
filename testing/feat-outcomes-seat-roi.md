# feat/outcomes-seat-roi — Test Contract

Team Dashboard 17 (#1441, part of #1424): outcomes and seat ROI.
Plan note: bridge://p/01a28788-b4d1-72a3-98e8-9f620cd1b59b

## Functional Behavior

### `pr.linked` carries review findings (Mac)

- A `pr.linked` event for a pull request that a Bridge review finished on
  (`review_jobs.status` in `drafted`, `posted`) carries `pr.findings`. That is
  the number of distinct findings (by `fingerprint`) on those jobs whose
  decision is not `dropped`. The PR is matched by repository owner, name and
  number, case-insensitive on owner and name.
- A PR no review finished on has no `findings` field at all. It is not 0.
- The event key includes the count, so a new count after a later review is a
  new event and is not dropped as a duplicate.

### `pr.findings` on ingest (cloud)

- `pr.findings` is a whole number from 0 to 10,000. Anything else is a 400
  naming `events[i].pr.findings`.
- It is stored with the event's `pr` JSON. Other `pr` fields are unchanged.

### Outcomes: `GET /v1/organizations/:org/outcomes?from&to`

- **Who.** Org owners, org admins and team admins (`runnerStore`). A member or
  outsider gets 404.
- **Scope.** Only pull requests linked by people in the caller's
  `telemetryAccess.people`. `by_team` lists only teams in `access.teams`
  (`null` is all).
- **Level.** Below Activity (level 2) the answer is
  `{ state: "needs_activity", level, from, to }` with no figures.
- **Range.** As the other reads: the default is the last 30 days, and
  `from <= to`.
- **Which PRs.** A PR is `repo#number`. It counts when its first `pr.linked`
  event among those people falls in the range.
- **State.** `merged` if any of its events says merged, else `closed` if any
  says closed, else `open`.
- **Figures** for the totals and for each group:
  - `prs`, `merged`, `closed`, `open`;
  - `merge_rate` = merged / prs, or null when there are no PRs;
  - `median_hours_to_merge` over merged PRs. Each is the time from the
    earliest start of the sessions linked to it to the first event that saw
    it merged, never below 0. Null when nothing merged.
  - `billed_per_merged_microusd`: the `api_key` turn cost of the sessions
    linked to merged PRs, each session once, divided by merged. Null when no
    such turn was priced or nothing merged.
  - `api_equivalent_per_merged_microusd`: the same for `subscription` turns.
    It is never added to billed, in the API or on the screen.
  - `reviewed`: PRs with a findings count.
  - `findings_per_reviewed`: the latest count on each reviewed PR, averaged.
    Null when none was reviewed.
- **Groups.**
  - `by_team`: a PR counts in every team on its events' `team_ids`, with team
    names.
  - `by_repo`: by the PR's repository.
  - `by_harness`: every harness of its linked sessions.
  - Each group is sorted by `prs`, highest first.
- **Seeded acceptance case.** One team with 10 linked PRs, 7 merged, gives
  `merge_rate` 0.7. Its billed and API-equivalent per merged PR are exactly
  the seeded sums divided by 7.
- **Not reported:** lines of code, commits, cost per commit, or any figure per
  person.

### Seat ROI: `GET /v1/organizations/:org/seats/roi`

- **Who.** Org owners and org admins (`requireOrgAdminView`, like the other
  seat routes). A team admin or member gets 404 or 403, like `/seats`.
- **Rows.** One row per open seat, with person name and email, harness,
  plan, monthly price, `verdict`, `reason`, `best_guess`, `suggested_plan`,
  `monthly_impact_microusd`, `api_equivalent_microusd`,
  `seat_cost_microusd` and `value_multiple`.
- **Window.** The last 30 days up to today: TD11's `factsFor` with the
  organization's decision settings.
- **Verdicts**, worked out by `seat-roi.ts` (pure):
  - `thin_data`, checked first, when any of these holds. `best_guess` is what
    the rules give ignoring the reason, and `reason` names the reason in
    words:
    - Bridge never saw the person use the harness;
    - nobody's data for the harness arrived in the last 7 days;
    - there are fewer than 30 days of data on this seat, counted from the
      later of the seat's start and the first day Bridge saw the person use
      the harness. Example: "Only 7 days of Claude data on this seat;
      verdicts need 30."
  - `barely_used`: TD11's cancel rule fired.
  - `needs_more`: TD11's upgrade rule fired and there is a plan up.
  - `at_limit`: TD11's upgrade rule fired on the top plan (no plan up).
  - `could_downgrade`: TD11's downgrade rule fired.
  - `right_sized`: none of the above.
  - `best_guess` equals `verdict` when the verdict is not `thin_data`.
- **Monthly impact**, from `best_guess`:
  - `needs_more` and `could_downgrade`: the next plan's latest price minus
    this seat's monthly price (positive for more cost). Null when that price
    is unknown.
  - `barely_used`: minus the monthly price.
  - `at_limit` and `right_sized`: null.
- **Value multiple:**
  - `api_equivalent_microusd` is the `subscription` cost of the person's turns
    on that harness in the window (null when none was priced).
  - `seat_cost_microusd` is `seatCostIn` over the window.
  - `value_multiple` = api_equivalent / seat_cost, rounded to one decimal. It
    is null when the price is 0, the cost is 0, or the API-equivalent is
    null.
- **Totals:** seats, the monthly total, and the sum of non-null impacts.

### Console

- **Outcomes** (`/{org}/outcomes`, label "Outcomes"): shown to those who run
  the telemetry, like Repositories.
  - Tiles: PRs linked, merged, merge rate, median time to merge, billed per
    merged PR, API-equivalent per merged PR, findings per reviewed PR.
  - Three tables: by team, repository and harness.
  - Billed and API-equivalent are separate columns, and the API-equivalent
    tile says "at list API prices".
  - `needs_activity` shows a notice that Outcomes needs the Activity level,
    with no tables.
  - Loading uses the skeleton.
  - No text anywhere says "lines of code" or "per commit".
- **Seats, ROI tab** (admins only):
  - One row per seat: person, harness and plan, a verdict badge, the reason,
    monthly impact (+$ or −$, "None" when null), and the value multiple
    ("6.4x", "None" when null), with the note "at list API prices, not a
    saving".
  - A thin-data row shows "Not enough data" and its best guess.

## Unit Tests

- `cloud/test/seat-roi.test.ts`, the verdict table:
  - one-week seat gives `thin_data` with the 7-day reason and a best guess;
  - never seen gives `thin_data`;
  - stalled harness gives `thin_data`;
  - cancel facts give `barely_used`, with impact −monthly;
  - upgrade facts on Pro give `needs_more`, with impact = Max price − Pro price;
  - upgrade facts on the top plan give `at_limit`, with null impact;
  - downgrade facts give `could_downgrade`, with a negative impact;
  - quiet but healthy facts give `right_sized`;
  - value multiple 6.4 for $640 API-equivalent on a $100 seat over a full
    window, and null with a 0 price or no API-equivalent.
- `cloud/test/outcomes.test.ts` (pure):
  - merge rate, median of an even and odd count, per-merged costs kept apart;
  - nulls with no PRs or no merges;
  - findings average over reviewed only;
  - group sort.
- `cloud/test/telemetry-ingest.test.ts`: `pr.findings` accepted 0 and 10,000,
  refused −1, 10,001, 1.5 and "3".
- Rust `team_telemetry::tests`:
  - `a_reviewed_pull_request_carries_its_findings_and_an_unreviewed_one_none`;
  - a dropped finding and a repeat fingerprint are not counted;
  - a new count is a new event.

## Integration / Functional Tests

- `cloud/test/outcomes-routes.test.ts`, on a seeded org:
  - the 10/7 acceptance case;
  - billed and API-equivalent apart;
  - a PR first linked before `from` is not counted;
  - a team admin sees only their people and teams;
  - a member gets 404;
  - level 1 gives `needs_activity`;
  - time to merge from the earliest linked session;
  - findings per reviewed PR.
- `cloud/test/seat-roi-routes.test.ts`:
  - an admin gets rows with names, verdicts and value multiple;
  - a team admin is refused;
  - a one-week seat is `thin_data` with its reason;
  - impact uses the latest price.
- `cloud/test/org-telemetry.test.ts`: the schema pin is unchanged (no new
  tables).

## Smoke Tests

- `cd cloud && npx tsc --noEmit -p . && npm run lint && npx vitest run`
- `bun run admin:typecheck && bun run admin:test`, `bun run lint`, and
  `src/designSystem.test.ts`.
- `cargo test -p bridge-core --lib team_telemetry` with an own
  `CARGO_TARGET_DIR`.

## E2E Tests

- Console screen tests:
  - `OutcomesScreen.test.tsx`: tiles, tables, separate cost columns,
    needs-Activity notice, no "lines of code";
  - `SeatsScreen.test.tsx` ROI tab: verdict, reason, impact, multiple, thin
    data with best guess, no tab for a non-admin.
- **Staging (live).** Deploy the branch Worker and console to staging. With
  fake WorkOS users, seed PRs and seats through the real ingest and seat
  routes, then:
  - Outcomes as org admin: 10 PRs, 7 merged, 70%;
  - Outcomes as team admin: scoped;
  - Outcomes as member: 404;
  - ROI as admin: verdicts, including a one-week seat in `thin_data`;
  - ROI as team admin: refused.
  - Roll staging back afterwards.

## Manual / cURL Tests

```
curl -s -H "authorization: Bearer $TOKEN" "$API/v1/organizations/$ORG/outcomes?from=2026-11-18&to=2026-12-17" | jq '.totals'
curl -s -H "authorization: Bearer $TOKEN" "$API/v1/organizations/$ORG/seats/roi" | jq '.seats[] | {harness, plan, verdict, reason, value_multiple}'
```
