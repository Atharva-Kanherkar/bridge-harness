# feat/team-dashboard-overview: Test Contract

Team Dashboard 5 (issue #1429, epic #1424): the Overview screen and the
overview read it draws from. Stacked on TD4 (#1477), whose access model
decides who sees what.

## Functional Behavior

Read (`GET /v1/organizations/:org_id/telemetry/overview?from&to&team&harness&tz`):

- **B1.** Existing fields (`totals`, `by_day`, `by_harness`, `by_billing_mode`,
  `people_reporting`) keep their meaning, now under the filters too.
- **B2.** `kpis`: `active_people` (people with at least one session in the
  range), `sessions`, `tokens` (total and the five kinds), `billed_microusd`
  (API-key cost: reported, else estimated), `api_equivalent_microusd`
  (subscription usage at list price), `unpriced_turns`. Billed and
  API-equivalent are never summed.
- **B3.** `trend`: one row per UTC day and harness with sessions, tokens,
  billed and API-equivalent.
- **B4.** `heatmap`: cells by weekday (Monday 0) and hour in the `tz` zone
  (an IANA name; default UTC; an unknown zone is a 400), each with sessions,
  active minutes and tokens, and the top three people per metric for callers
  allowed to see names.
- **B5.** `pressure`: per person and harness, the 7-day window's peak percent
  in the range (listed when at least 90) and the 5-hour windows that reached
  100. Harnesses with usage but no quota reading are listed as not measured.
  Rate limit days are not measured.
- **B6.** `coverage`: managed people, signed in (a device not revoked),
  reporting in the 14 days up to `to`, never reported, with names for callers
  allowed to see names.
- **B7.** `top`: people, teams, repositories and models, ten each, for each
  of sessions, tokens, billed and API-equivalent.
- **B8.** `team` is the team and every team inside it, by today's directory.
  A team outside the caller's scope, or not in the organization, is a 404.
- **B9.** `harness` filters every section to that harness.
- **B10.** `level` is the organization's capture level, so the screen can
  explain an empty page.
- **B11.** Org owners and admins and team admins see names. Members with
  `team_totals` or `org_totals` get `totals`, `kpis`, `trend` and `heatmap`
  cells only: no `top`, `pressure`, `coverage` or names. Members with `own`
  get their own figures only, as before.

Store:

- **B12.** A new `rollup_hourly` (hour, person, harness: sessions, turns,
  tokens) is written at ingest and filled from `events` once for a store that
  predates it. A duplicate event adds nothing.

Console (`/{org_id}/overview`):

- **B13.** KPI cards with cost beside tokens, a tokens breakdown, and
  "not billed" on API-equivalent; unpriced turns only when above 0.
- **B14.** A daily trend stacked by harness with a metric toggle (sessions,
  tokens, API-equivalent, billed spend).
- **B15.** A 7 by 24 heatmap with a metric toggle (sessions, active minutes,
  tokens) in the browser's zone; cell titles name the top three people when
  the caller may see names.
- **B16.** Plan pressure and coverage panels, and top lists for the trend's
  metric, people linking to their page and teams to theirs.
- **B17.** Filters: range (7, 30, 90 days), team, harness. Changing one
  refetches once.
- **B18.** Empty states: level 0 explains how to turn capture on and links to
  Policy (admins); above 0 with no data says when the first uploads arrive.
- **B19.** Nav and home: org owners, admins and team admins land on Overview.
  Members see it only with `team_totals` or `org_totals`; `own` members never
  see it, and the path sends them to My usage.

Edge cases:

- An empty range, a harness nobody used, a team with no one in it: zeros,
  not errors.
- Daylight saving: an hour that repeats or vanishes in `tz` lands in the
  local hour it maps to.
- Billed with no API-key usage is 0, never the subscription value.

## Unit Tests

- `cloud/test/org-telemetry.test.ts`: the hourly rollup (written, duplicate,
  backfill), the overview sections against direct sums over the seeded
  events for each filter combination, the zone mapping.
- `cloud/test/telemetry-access.test.ts` or a new overview route test: role
  table for names and sections, team filter scope, 400 on a bad zone.
- `cloud/admin/src/screens/OverviewScreen.test.tsx`: cards, toggles, filters,
  empty states, member view without names.
- `cloud/admin/src/Console.test.tsx`: nav and home per role and visibility.

## Integration Tests

- Route tests through the Worker with each role's token (vitest workers pool).

## Smoke Tests

- `bun run admin:build`, `wrangler deploy --dry-run`.

## E2E Tests

- `cloud/admin/e2e/run.mjs`: seed 200 managed people over 90 days through
  the ingest API, open Overview as the admin, check the KPIs against the
  seeded sums, time the read and the screen (under 1 second for the read),
  and take light and dark screenshots, empty and populated.

## Manual / cURL Tests

- Covered by the route tests and the e2e; no separate manual run.
