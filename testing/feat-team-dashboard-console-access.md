# feat/team-dashboard-console-access: Test Contract

Team Dashboard 4 (issue #1428, epic #1424): one function decides every
telemetry read, the read routes filter in the store, the console opens to
team admins and members with the nav they can use, and each managed person
gets My usage, linked from the desktop Usage view.

## Functional Behavior

Access (`cloud/src/telemetry-access.ts`, `telemetryAccess(db, personId, orgId)`):

- **B1.** Org owner or org admin: scope `org`, content `true`, totals
  `org_totals`, whatever their own managed state.
- **B2.** Team admin of a team: scope `teams` with that team and every team
  inside it, at any depth (`owners.parent_owner_id`). Content is `true` only
  when `telemetry_content_readers` is `org_and_team_admins`. Totals follow
  `telemetry_member_visibility`.
- **B3.** Member the organization manages: scope `self`, content `false`
  (their own content is always theirs), totals per
  `telemetry_member_visibility` (`own`, `team_totals`, `org_totals`).
- **B4.** Guest (an org member the organization does not manage): scope
  `none`. A person outside the organization, or an unknown or deleted
  organization: no access (`null`).
- **B5.** A directory read that fails after the caller's org membership is
  known gives scope `self` with content `false` and totals `own`. Never wider.

Routes (`/v1/organizations/:org_id/telemetry/...`), every filter in the store
query:

- **B6.** `null` or `none` access: every route answers the same 404 as an
  unknown organization, and no store is opened.
- **B7.** `overview` sums the people the caller may sum: the org (org scope,
  or `org_totals`), the team subtree's people and the caller (team scope),
  the people in the caller's own teams and the caller (`team_totals`), or the
  caller alone (`own`).
- **B8.** `people` lists only people in scope: everyone, the subtree's people
  and the caller, or the caller alone.
- **B9.** `people/:id` for someone out of scope answers 404, the same as a
  person who does not exist. A team admin asking for a person outside their
  subtree gets 404.
- **B10.** `sessions` lists only sessions of people in scope; a `person_id`
  out of scope answers an empty page for that filter (it can match nobody).
  `sessions/:id` out of scope answers 404.
- **B11.** `teams`: every team (org scope), the subtree's teams (team scope,
  plus the caller's own teams with `team_totals` or `org_totals`), the
  caller's own teams (member with `team_totals` or `org_totals`), else 404.
- **B12.** `repositories` sums over the people in scope, like `people`.
- **B13.** When the caller may not see a person's content, `has_text` is
  absent from that person's session rows (not `false`). The caller's own
  sessions keep it.
- **B14.** Names and emails appear only for people in scope; a member never
  sees another person's name.
- **B15.** `GET .../telemetry/access` returns the caller's
  `{ scope, content, totals, self_id }` (`scope` as `"org"`,
  `{ "teams": [...] }`, `"self"`), and 404 for no access or `none`.

Console (`cloud/admin`):

- **B16.** Every organization the person belongs to opens, not only the ones
  they run. Org owners and admins see the admin screens and My usage. Team
  admins and managed members see only My usage. A guest sees the page for
  people who run no organization, as today.
- **B17.** A member or team admin opening `/{org_id}` or an admin screen
  lands on `/{org_id}/me`. An org admin's default stays `teams`.
- **B18.** My usage shows the person's own totals (tokens and cost side by
  side, "Not measured" for a sum nobody sent), by day, by harness, and plan
  readings; their teams' totals when visibility is `team_totals` or
  `org_totals`; the org total when `org_totals`. With nothing sent, it says
  nothing has been reported yet, not zero.

Desktop:

- **B19.** `account/telemetry_status` carries `myUsageUrl` when the person is
  managed (level above 0) and the console origin is known: from
  `BRIDGE_CONSOLE_URL`, or the staging and production API origins' consoles.
  Otherwise it is absent.
- **B20.** The Usage view shows an "Org usage" link when `myUsageUrl` is set;
  it opens in the browser. No link otherwise.

Edge cases:

- A team admin is also a member: their own data is always in scope.
- A team admin of two teams, one inside the other: the subtree counts once.
- A member in no team with `team_totals`: `teams` is an empty list, and
  `overview` is their own totals.
- A deleted team is not in any subtree.
- 500 people in a team: one query, one bind for the people.

## Unit Tests

- `cloud/test/telemetry-access.test.ts`: the table. Rows: org owner, org
  admin, team admin of a parent team, team admin of a leaf team, member with
  each `telemetry_member_visibility`, guest, person from another org. For each
  row: the access value, and for every read route the status, which people or
  teams come back, and whether `has_text` is present. Plus fail narrow (B5),
  content readers for team admins (B2, B13), and a 404 for a team admin
  asking for a person outside their subtree (B9).
- `cloud/admin/src/Console.test.tsx`: nav per role (owner, team admin,
  member), a member's default landing on `me`, a guest's page.
- `cloud/admin/src/screens/MyUsageScreen.test.tsx`: own totals, team and org
  totals by visibility, "Not measured", nothing reported yet.
- `src-tauri/bridge-core`: `my_usage_url` for managed and unmanaged people,
  env override, unknown origin.
- Frontend: the Usage view link with and without `myUsageUrl`.

## Integration / Functional Tests

- `cd cloud && npm test` (Workers runtime, D1 and the store), `npm run
  typecheck`, `npm run lint`.
- Admin console: `vitest` for its files.
- `cargo test -p bridge-protocol` (generated artifacts drift) and filtered
  `bridge-core` runs (`team_telemetry`, `cloud_sync`). Never the whole
  workspace on the Mac.
- `bun run lint`, `node scripts/clippy-ratchet.mjs`.

## Smoke Tests

- The console's Vite build, and the Worker's `wrangler deploy --dry-run`.

## E2E Tests

After merge, on staging with the user: an org admin, a team admin and a
member open the console and see their own views, and a managed member opens
"Org usage" from the desktop Usage view. Needs real signed-in accounts; run
with the user.

## Manual / cURL Tests

- Against a local Worker (`wrangler dev`) with test tokens: each role calls
  `telemetry/access`, `people` and `people/:id` and gets the rows above.
