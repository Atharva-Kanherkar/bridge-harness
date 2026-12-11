# feat/team-dashboard-people: Test Contract

Team Dashboard 6 (issue #1430, epic #1424): the People list and the person
page, read from the store's rollups. My usage renders the same person view.
Builds on TD3 (#1427, the collector) and TD4 (#1428, the access model).

## Functional Behavior

Store:

- **B1.** `rollup_tool_daily` holds one row per day, person, harness, tool
  kind, MCP server and tool name, with calls, failures, known outcomes, and
  the sum and count of durations. Ingest writes it for `tool.completed`
  events that carry `tool`. A store from before the table fills it once from
  `events`. A duplicate event adds nothing.
- **B2.** `rollup_quota_daily` holds the peak `used_percent` and the reading
  count per day, person, harness and window. It counts only readings with a
  window and a value. `quota_cap_hits` holds each 5-hour window that reached
  100%, once (keyed by its reset time, else its hour), with the day it first
  did. Both are written at ingest and filled once for older stores.

People read (`GET /v1/organizations/:org_id/telemetry/people?from&to&team&sort&dir&limit&cursor`):

- **B3.** One row per person in scope.
  - For org owners and admins: every managed member of the organization, and
    anyone with usage in the range.
  - For team admins: the people in their teams, now.
  - For members: themselves.
  - A person the organization manages who never sent anything is listed. A
    guest who sent nothing is not.
- **B4.** Each row has a name, email, teams (direct, by name), `signed_in`,
  `status`, `active_days`, `sessions`, `top_model`, and one entry per harness
  the person used or has plan readings for.
- **B5.** `status` is computed over the 14 days up to `to`, in this order:
  - `never reported`: no usage or plan reading was ever stored.
  - `not reporting`: nothing stored in those 14 days.
  - `quiet`: no session that called a model in those 14 days.
  - `active`: otherwise.
- **B6.** `active_days` counts days with at least one turn. `sessions` counts
  only sessions with at least one turn. A session that never called a model
  is not counted.
- **B7.** Each harness entry has:
  - `tokens`: null when no turn reported tokens.
  - `billed_microusd`: API-key turns, reported cost else estimated. Null with
    no API-key turns.
  - `api_equivalent_microusd`: subscription turns at list price. Null when
    there are no subscription turns or none were priced.
  - `api_key_turns` and `subscription_turns`.
  - `peak_7d`: the highest 7-day reading in the range. Null when there was no
    7-day reading.
  - `five_hour_hits`: null when there was no 5-hour reading.

  Billed and API-equivalent are never added together.
- **B8.** `harnesses` lists every harness in the whole list, not only the
  page, with whether any row has API-key or subscription turns on it. The
  console uses this to decide which spend columns to show.
- **B9.** `sort` is one of:
  - `active_days` (the default), `name`, `status`, `sessions`, `top_model`;
  - `tokens:<harness>`, `billed:<harness>`, `api_equivalent:<harness>`,
    `peak_7d:<harness>`, `five_hour_hits:<harness>`.

  `dir` is `asc` or `desc`, and defaults to `desc` (`asc` for `name`). Ties
  sort by name, then id. Unknown values sort last in both directions. A
  cursor from another sort is a 400. `total` is the full list length.
- **B10.** `team` narrows the list to that team and every team inside it.
  The team must be inside the caller's scope, else 404. A member gets 404 for
  any team.

Person read (`GET /v1/organizations/:org_id/telemetry/people/:person_id`):

- **B11.** The existing fields stay. New fields:
  - `level`.
  - `kpis`: sessions that called a model, turns, tokens, billed,
    API-equivalent, unpriced turns, active minutes, active days.
  - `trend`: per day and harness, with sessions, turns, tokens, billed,
    API-equivalent and active minutes.
  - `models`: per model and billing mode, with turns, tokens, billed and
    API-equivalent.
  - `tools`: per kind, server and name, with calls, failures, known outcomes
    and mean duration.
  - `pressure`: per harness, with the daily 7-day peak, weekly peak, cap hits
    in range, the days with hits, and whether it was measured.
- **B12.** Scope is unchanged: someone outside the caller's scope is a 404.

Sessions read:

- **B13.** `called_model=1` lists only sessions with at least one turn.

Console:

- **B14.** `/{org_id}/people` is the People list, for org owners, org admins
  and team admins. The membership screen moves to `/{org_id}/members`
  ("Members") and links each person to their usage page. The People list
  links to Members for admins.
- **B15.** The list has:
  - columns for person, teams, status, active days, sessions and top model;
  - per harness: tokens, then "Billed" when any row has API-key turns there,
    "API-equivalent (not billed)" when any row has subscription turns, then
    "7-day peak" and "5-hour hits".

  A harness the person did not use shows a dash. A used harness with no
  readings shows "Not measured" in its pressure cells, never 0%.
- **B16.** Clicking a column header sorts by it. Clicking again reverses.
  The default is active days, high to low.
- **B17.** Range (7, 30, 90 days) and team filters. Load more pages through.
- **B18.** "Export CSV" writes UTF-8 with a BOM. Its columns are exactly the
  visible columns in the visible order, for every row (not only the loaded
  page), except that the email shown under each name gets its own Email column. Cells that start with `=`, `+`, `-`, `@`, tab or CR are prefixed with
  `'`.
- **B19.** `/{org_id}/people/{person_id}` shows:
  - KPI cards: sessions, turns, tokens beside billed and API-equivalent,
    active minutes, active days;
  - a daily trend with a metric toggle;
  - models;
  - tools at level 2 and above, grouped into built-in, MCP by server, skills
    and subagents, or a note saying they are recorded from Activity;
  - plan pressure per harness;
  - sessions (paginated, called a model only).
- **B20.** My usage is the same person view for the signed-in person. It has
  no link to anyone else and no back link. Team and org totals stay below it
  as before.
- **B21.** Overview links each person it names (top lists, plan pressure,
  coverage) to their person page.

Edge cases:

- An organization with capture off: the list still shows managed people as
  never reported.
- A person with only presence minutes in 14 days is `quiet`, not `active`.
- A harness with readings but no usage still appears, with its readings.
- A quota reading without `used_percent` does not make a harness measured.

## Unit Tests

- `cloud/test/org-telemetry.test.ts`:
  - the new rollups equal a recount of the events (random batches) and fill
    once for an older store;
  - the roster against direct sums;
  - the person page sections;
  - a person with 50,000 turns read in under 1 s.
- `cloud/test/telemetry-people.test.ts` (new), through the Worker:
  - statuses for an active, a quiet, a Codex-only, a not-reporting and a
    never-reported person;
  - billing fields;
  - not measured;
  - sort and cursor;
  - team filter scope;
  - team admin and member scope;
  - a guest not listed;
  - `called_model`.
- `cloud/admin/src/csv.test.ts`: BOM, quoting, the formula guard.
- `cloud/admin/src/screens/PeopleUsageScreen.test.tsx`: statuses, not
  measured, billing columns and labels, sort, CSV of visible columns.
- `cloud/admin/src/screens/PersonUsageScreen.test.tsx`: sections, the tools
  level note, pressure not measured, sessions paging, My usage without
  links to others.
- `cloud/admin/src/Console.test.tsx`: People and Members in the nav per role,
  the person route.

## Integration Tests

- Route tests through the Worker with each role's token (vitest workers pool).

## Smoke Tests

- `bun run admin:build`, `bun run admin:typecheck`, cloud `tsc`, and
  `wrangler deploy --dry-run`.

## E2E Tests

- `cloud/admin/e2e/run.mjs`:
  - after the 200-person seed, open People as the owner;
  - check the row count, the statuses of a never-reported person and a
    Codex-only person, and "Not measured";
  - time the list read;
  - export CSV and check its header;
  - open a person page;
  - seed one person with 50,000 turns and time their page (under 1 s);
  - screenshots in light and dark, and axe and CSP checks.

## Manual / cURL Tests

- Covered by the route tests and the e2e.
