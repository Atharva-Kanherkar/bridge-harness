# feat/team-dashboard-rollups: Test Contract

Team Dashboard 9 (issue #1433, epic #1424): team and repository rollups.
Builds on TD2 (#1426, the store and `events.team_ids`), TD4 (#1428, who may
read what), TD5 (#1429, the Overview), TD6 (#1430, the person page), TD7
(#1431, the seat ledger) and TD8 (#1432, the sessions list's `repo` filter).

Terms:

- **Subtree** of a team: the team and every team inside it
  (`teamSubtree`). Teams nest one level today.
- **Recorded** attribution (the default): work counts for the teams in the
  event's `team_ids`, which ingest captured from the directory when the event
  arrived (the person's teams and the teams those sit in).
- **Current** attribution (the toggle): work counts for a team when the person
  is in its subtree today, whenever the work happened.
- **Runners**: org owners, org admins and team admins (`scope` is `org` or
  `{ teams }`). Members, guests and other organizations are not runners.
- **Nameable**: a person in the caller's `access.people` (everyone for org
  admins; the subtree's people and the caller for a team admin).
- **At plan pressure**: a 7-day plan reading of 90% or more, or a 5-hour
  window that reached 100%, on a day in the range.
- **Reporting**: anything received (usage, a plan reading or a tool call) in
  the 14 days up to `to`.

## Functional Behavior

Store (`OrgTelemetry`, additive schema):

- **S1.** New table `rollup_team_person_daily (day, team_id, person_id,
  harness, model, repo, billing_mode, <measures>)`, primary key on the seven
  keys, and an index on `(team_id, day)`. The schema pin is updated; nothing
  existing changes.
- **S2.** Ingest adds each event's measures once per team in its `team_ids`
  (deduplicated), in the same transaction as the event, with the same
  "unknown stays null" sums as `rollup_daily`. The table always equals a
  recount of `events` (the rollup recount property covers it).
- **S3.** A store from before S1 fills the table once from `events` with
  `json_each(team_ids)`, in one transaction, guarded by a storage flag. A
  second construction does not add anything twice.
- **S4.** `teamUsage` returns one row per team asked for, zeros when it has
  no data, under either attribution. Current attribution reads `rollup_daily`
  joined to a (team, person) list the Worker passes. Each row: `people`
  (distinct people with usage counted for the team), `active_people` (people
  with a session started), `sessions`, `turns`, `unpriced_turns`, `tokens`
  (null when no turn reported tokens), `billed_microusd` (API-key turns,
  reported else estimated; null when none was priced), `api_equivalent_microusd`
  (subscription turns at list price; null when none was priced),
  `harnesses` (`harness`, `sessions`, `turns`, `tokens` per harness), and
  `pressure` (of the people the row counts, how many were at plan pressure).
  It also says which of a list of people were reporting.
- **S5.** `teamDetail` for one team and attribution returns the daily trend
  by harness (Overview `Figures`), the top 10 repositories by tokens (no
  null repository) and one row per person the team counts: `sessions`,
  `turns`, `tokens`, `billed_microusd`, `api_equivalent_microusd`,
  `active_days`, `peak_7d` (null without a 7-day reading in the range) and
  `five_hour_hits` (null without a 5-hour reading in the range).
- **S6.** `repositoryUsage` returns one row per repository with usage in the
  range among the given people, never the null repository: `people`,
  `sessions`, `turns`, `tokens`, `billed_microusd`,
  `api_equivalent_microusd`, `unpriced_turns`, `top_harness` and
  `top_model` (most tokens, then turns, then name; null when none), and when
  asked for Activity: `tool_calls` and `tool_failures` (from sessions
  started in the range in that repository) and `prs` (distinct linked pull
  requests in the range whose PR repository, else event repository, is that
  repository).
- **S7.** `repositoryDetail` for one repository returns its row (zeros when
  it has no data), per-harness figures, the daily trend by harness, and one
  row per person among the given people with usage there.

Routes (all `GET` under `/v1/organizations/:org_id/telemetry`, the same 404
as every telemetry read for anyone with no access):

- **S8.** `team-usage?from&to&attribution&limit&cursor`. Runners only; a
  member gets 404. `attribution` is `recorded` (default) or `current`. Rows
  are every live team in scope (org admins: all; team admins: their
  subtree), in tree order: top-level teams by name, each followed by its
  children by name (case-insensitive, then id); a child whose parent is out
  of scope is top-level. Each row is S4's figures plus `team_id`, `name`,
  `parent_id`, `members_now` (today's members of the subtree),
  `not_reporting` (today's managed members of the subtree not reporting)
  and, for org admins only, `seats_microusd` (seats of today's members of
  the subtree, prorated over the range; absent for team admins). Org admins
  also get `organization`: the whole organization's figures once
  (`rollup_daily`, everyone), with `seats_microusd`. Limit 1 to 200,
  default 50; the cursor is bound to the attribution.
- **S9.** `team-usage/:team_id?from&to&attribution&limit&cursor`. 404 for a
  team that is not a live team of the organization or not in the caller's
  scope. Returns `team` (`id`, `name`, `parent` with id and name or null),
  `figures` (the team's S8 row), `children` (S8 rows of its child teams),
  `trend`, `repositories`, and a page of `members`: everyone S5 counts who
  is nameable, plus today's members of the subtree with no usage (zeros),
  each with `name`, `email` and `member_now`. Sorted by tokens (largest
  first, null last), then name. `unlisted` counts people the team's figures
  include whom the caller may not name (always 0 for org admins).
- **S10.** `repository-usage?from&to&sort&limit&cursor`. Runners only.
  Figures over the caller's people (`access.people`). `sort` is `tokens`
  (default), `sessions`, `people`, `billed`, `api_equivalent` (largest
  first, null last) or `name` (A to Z). `tool_calls`, `tool_failures` and
  `prs` are present only while the organization's level is 2 or more.
  Paged as S8; the cursor is bound to the sort. Every `repo` is
  `owner/name`.
- **S11.** `repository-usage/:owner/:name?from&to&limit&cursor`. Runners
  only; a path that is not `owner/name` is 404. The name is matched
  lowercase. Returns `repo`, `figures` (S10's row), `harnesses`, `trend` and
  a page of `people` (nameable, with name and email, by tokens then name).
  A repository with nothing in the range answers 200 with zeros.
- **S12.** A person in two teams counts fully in each team's row and once in
  `organization`.
- **S13.** Existing reads (`teams`, `repositories`, `overview`, `people`,
  `sessions`) answer exactly as before.

Console (`cloud/admin`):

- **S14.** Nav "Team usage" and "Repositories" after Sessions, for runners
  only (like People). A member typing either path lands on their home.
- **S15.** `/{org}/teams-usage`: the teams table with columns Team, People,
  Active, Harness mix (a bar by sessions, with a text list for screen
  readers), Tokens, Billed spend (API keys), API-equivalent (not billed),
  Seats (org admins only, "today's members"), At plan pressure, Not
  reporting. Child teams are indented under their parent. Org admins see an
  organization line. A footnote says a person in two teams counts in each
  team and once in the organization. A range select and a "Attribute by
  current teams" switch, both sent to the server. "Load more" pages. A team
  name opens its page, keeping the attribution in `?by=current`.
- **S16.** `/{org}/teams-usage/{team_id}`: key figures, the daily trend
  (metric switch), child teams (same table), top repositories (each opens
  its repository page) and the members table (person links to the person
  page; former members marked "Not in this team now"; "Load more"). When
  `unlisted` is above 0 a line says that many people no longer in your teams
  are counted but not listed. The attribution switch starts from `?by=`.
- **S17.** `/{org}/repositories`: columns Repository, People, Sessions,
  Tokens, Billed spend, API-equivalent, Top harness, Top model, and from
  level 2 Tool failures (rate with counts) and Linked PRs. A sort select and
  range select reach the server; "Load more" pages. A row opens the
  repository page.
- **S18.** `/{org}/repositories/{owner}/{name}`: key figures, the trend,
  harnesses, the people table (links to person pages) and the repository's
  sessions (the TD8 list API with `repo`), each opening its timeline.
- **S19.** The Overview's top-teams links open `/{org}/teams-usage/{team}`
  for any runner (no longer the team membership page, and no longer org
  admins only).
- **S20.** Level 0 shows the "telemetry is off" notice on all four screens;
  a figure nobody sent reads "Not measured", never 0.

## Edge Cases and Error States

- **E1.** Unknown query keys, `attribution` or `sort` outside their lists,
  a bad cursor, a cursor from another attribution or sort, a limit out of
  range: 400 naming the field.
- **E2.** A deleted team, another organization's team, a team id that is not
  a team, or a team outside a team admin's subtree: 404.
- **E3.** Moving a person from team A to team B: under `recorded`, A keeps
  the usage from before the move and B gets only what came after; under
  `current`, B gets all of it and A none.
- **E4.** A team created after the events: zero under `recorded`; under
  `current` its members' history.
- **E5.** A person who left a team admin's subtree still counts in that
  team's recorded figures but is never named to them (`unlisted`).
- **E6.** Seats are absent from every team row and from `organization` for a
  team admin.
- **E7.** At level 1 the repository rows have no `tool_calls`,
  `tool_failures` or `prs`, even when Activity data was stored earlier.
- **E8.** Ingest refuses a repository that is a path, so no read can return
  one; a repository path segment with `/`, `..` or a space is 404.

## Test Approach

- `cloud/test/org-telemetry.test.ts`: schema pin; `rollup_team_person_daily`
  in the rollup recount property; S3 backfill (rows equal the recount, a
  second construction adds nothing).
- `cloud/test/telemetry-rollups.test.ts` (new), through the Worker: nested
  teams with a person in Parent and Sub (counted once in Parent); double
  membership in A and B (full in each, once in `organization`); E3 move
  under both attributions; E4; roles (org owner, org admin, team admin of
  Parent, member, guest, another organization's admin) on every route;
  seats for org admins only; pressure and not-reporting counts; members
  with `member_now` and `unlisted`; repositories with sort, paging, level 1
  and 2 columns, PR counting, case of the path; E1 to E8; S13 on the
  existing reads.
- `cloud/admin/src/screens/TeamsUsageScreen.test.tsx`,
  `TeamUsageScreen.test.tsx`, `RepositoriesScreen.test.tsx`,
  `RepositoryScreen.test.tsx` (new), against `FakeCloud`: S15 to S20.
  `Console.test.tsx`: S14. `OverviewScreen.test.tsx`: S19.
- `cloud/admin/e2e/run.mjs`: the real Worker in Chromium; seeds nested
  teams, a double member and repositories at level 2; opens both tables
  and both detail pages, toggles attribution, checks a team admin's
  subtree; axe and CSP in dark and light; screenshots.

## Smoke Tests

- `cd cloud && npm run typecheck && npm run lint && npm test` green.
- `bun run admin:build` and `bun run admin:test` green.

## E2E Tests

- `bun run admin:e2e` with `BRIDGE_PLAYWRIGHT_MODULE` pointing at an ESM
  Playwright whose Chromium is installed.

## Manual / cURL Tests

N/A beyond the e2e run: every route needs a signed WorkOS token and a
registered device, which the Worker tests and the e2e harness provide.

## Acceptance Criteria (from #1433)

- [ ] Seeded org with nested teams: parent totals equal the union of
      children plus direct members, people counted once.
- [ ] A team admin sees only their subtree in the teams table.
- [ ] Moving a person between teams leaves last month's team totals
      unchanged unless the toggle is on.
- [ ] Repositories never show a path, only `owner/name`.
- [ ] Cloud and console suites, `admin:build` and `admin:e2e` green.
