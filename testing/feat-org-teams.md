# feat/org-teams — Test Contract

Slice O1 (#1230) of Bridge Cloud (#1223): organizations and teams, roles, WorkOS invites, sharing a record with a team, effective-rule resolution on the device, and Account + Taste UI.

## Functional Behavior

### Server (`cloud/`)
- **WorkOS API key:** Read from Worker secret `WORKOS_API_KEY` only on the server; never returned to clients or logged. When absent, WorkOS-backed endpoints return `503` `{ error: "workos_unavailable" }` without breaking non-org endpoints.
- **Organizations (`POST /v1/organizations`):** Creates a WorkOS organization, adds the caller to it in WorkOS, creates `organizations`, `owners` (`kind = 'org'`), `memberships` (`role = 'org_owner'`), and an `audit_events` row (`organization.create`).
- **Teams:**
  - `GET /v1/organizations/:org_id/teams` — lists live teams in the org for any member of the org (404 for non-members).
  - `POST /v1/organizations/:org_id/teams` — `org_owner` / `org_admin` only (`403 role_required` for `member`/`team_admin`). `parent_owner_id` defaults to the org owner. Parent may be the org owner or a team whose parent is the org owner (1 level of team nesting). A deeper level (4th hierarchy level: org -> team -> subteam -> sub-subteam) is refused with `400` `{ error: "team_nesting_limit" }`. Writes `team.create` audit row.
  - `PATCH /v1/organizations/:org_id/teams/:team_owner_id` — renames team and/or toggles `share_requires_approval` (`team_admin` of that team, `org_admin`, or `org_owner`; `403 role_required` for `member`). Writes `team.update` audit row.
  - `DELETE /v1/organizations/:org_id/teams/:team_owner_id` — `org_owner` / `org_admin` only. Refused with `409 team_not_empty` when child teams or members exist unless `?cascade=true`, in which case child teams and the team have their records tombstoned, memberships dropped, `deleted_at` stamped, and `team.delete` audited.
- **Members, invites, roles, and leaving:**
  - `GET /v1/owners/:owner_id/members` — lists members of an owner accessible to caller (404 for non-members; org admins cannot read a person's personal owner).
  - `POST /v1/organizations/:org_id/invitations` — `org_owner` / `org_admin` only. Calls WorkOS `POST /user_management/invitations`, stores pending invite (email, org role, optional `team_owner_id` + `team_role`) in `organizations.policy`, writes `invitation.create` audit row.
  - Reconcile on `GET /v1/me`: when a person with an accepted WorkOS membership next calls `GET /v1/me`, the server verifies active membership via WorkOS API, grants their org (and optional team) memberships in D1 (`membership.add` audit rows), clears the pending invite, and returns the org and team owners so the very next sync pulls their rules.
  - `PATCH /v1/owners/:owner_id/members/:person_id` — changes role (`org_owner`/`org_admin` on org; `org_owner`/`org_admin`/`team_admin` on team). Only `org_owner` may promote to or demote from `org_owner`; demoting the sole `org_owner` returns `409 last_org_owner`. Writes `membership.role_change` audit row.
  - `DELETE /v1/owners/:owner_id/members/:person_id` — removes membership (`org_owner`/`org_admin` on org; `org_owner`/`org_admin`/`team_admin` on team). Removing from org cascades to its teams and deletes the WorkOS org membership when configured. Sole `org_owner` cannot be removed (`409 last_org_owner`). Writes `membership.remove` audit row.
  - `POST /v1/owners/:owner_id/leave` — caller leaves an `org` or `team` owner they belong to (`403 not_leavable` on personal owner; `409 last_org_owner` if sole `org_owner`). Cascades teams and WorkOS membership when leaving org. Writes `membership.leave` audit row.
- **Share with team (`POST /v1/owners/:team_owner_id/records:share`):**
  - Target must be a live `team` owner the caller has access to.
  - If team setting `share_requires_approval` is `true` (default `false`), plain `member` is refused with `403 approval_required`; `team_admin`/`org_admin`/`org_owner` may share directly.
  - Reads the live record from the caller's personal owner, copies its payload with `shared_from: { owner_id, record_id, person_id }` under a new record id in the team's `OwnerStore` with `updated_by_person = caller.personId`, leaves caller's original record untouched, and writes `record.share` audit row.
- **Zero D1 / OwnerStore schema drift:** `0001_directory.sql` and `OwnerStore::SCHEMA` remain byte-identical so C5's schema-pin tests stay green.

### Desktop (`bridge-core`, `bridge-protocol`, `bridged`, `src-tauri`, `src/`)
- **Org-scoped WorkOS token refresh:** `bridge_account` supports refreshing with `organization_id` and falls back to an unscoped refresh if WorkOS refuses the org scope.
- **Migration 123:**
  - Rebuilds `memory_records` with `visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private', 'team', 'org'))` and nullable `cloud_owner_id TEXT`, preserving all rows, indexes, and FTS/sync triggers (filtering sync change-log triggers to `visibility = 'private'`).
  - Adds `sync_owners` table to store the person's owners (`id`, `kind`, `name`, `org_id`, `parent_owner_id`, `role`, `workos_organization_id`) learned from `GET /v1/me`.
- **Sync & offboarding:**
  - Sync pass stores `/v1/me` owners in `sync_owners`, pulls org and team owners into `sync_shared_records`, and drops `sync_shared_records`, `sync_owners`, `sync_state`, and any `memory_records` with `cloud_owner_id = owner_id` when a membership ends (emitting `MemoryChanged`).
- **Effective-rule resolution (`cloud_sync::effective`):**
  - Order: `Org` -> parent `Team` (`team_depth = 0`) -> child `Team` (`team_depth = 1`) -> `Person`. More specific wins; locked higher-level records are never overridden.
  - Wired into `taste::chat_rules::for_chat`, `taste::review_rules::for_review`, and `memory_packet::for_session`.
- **Local read-only enforcement:**
  - Records owned by a team or org are read-only locally unless the signed-in person's role in `sync_owners` allows writing to that owner (`org_owner`/`org_admin` for org or team; `team_admin` for team), and locked records are never mutated locally.
  - `list_taste_rules` merges active shared team/org taste rules with `visibility`, `cloudOwnerId`, `cloudOwnerName`, `locked`, and `readOnly` markers.
- **Protocol v1.81 & wire methods:**
  - `sync/list_cloud_owners`, `sync/leave_cloud_owner`, `sync/share_taste_rule` registered across `bridge-protocol`, `bridged`, `src-tauri`, and `src/api.ts` (unique command names, generated artifacts updated).
- **UI:**
  - Account page (`AccountSync` / `AccountOrgs`): shows organizations and teams the person belongs to, their role, and `Leave` with confirmation dialog.
  - Taste view (`TasteRules`): shows `"Share with team"` button and share dialog on personal rules (when the person belongs to at least one team), and org/team/locked badges with read-only action hiding on shared rules.

## Unit Tests
- **Server (`cloud/test/orgs.test.ts`):**
  - Create org, create top-level teams and nested child team, refuse 4th hierarchy level (`team_nesting_limit`).
  - Role matrix per endpoint (`org_owner`, `org_admin`, `team_admin`, `member`, outsider) across teams, members, invitations, role changes, removals, leave, and share.
  - Cascade vs non-cascade team deletion (refused when non-empty; cascade tombstones records and drops memberships).
  - Invite email -> accept in WorkOS -> next `GET /v1/me` grants org + team membership and allows pulling org + team rules.
  - `records:share` copies record with new id, `updated_by_person`, `shared_from`, leaves original unchanged; enforces `share_requires_approval` when enabled.
  - Audit events written for every org, team, invite, role, membership, leave, and share action.
  - Existing `cloud/test/org-readiness.test.ts` schema-pin test stays green.
- **Desktop Rust (`bridge-core`):**
  - Migration 123 rebuild preserves existing `memory_records` rows, indexes, triggers, and accepts `visibility IN ('private', 'team', 'org')` + `cloud_owner_id` while rejecting invalid visibility values.
  - `effective::resolve` / `effective::effective`: org -> parent team -> child team -> personal ordering; locked org record never overridden by team or person; parent team overridden by child team unless locked.
  - Injection integration: `taste::chat_rules::for_chat`, `taste::review_rules::for_review`, and `memory_packet::for_session` include resolved org/team rules and respect locked org rules.
  - Read-only enforcement: member cannot edit/pause/delete team or org rules locally; team_admin/org_admin allowed on writable owner (except locked).
  - Offboarding drop-on-removal: removing owner from `/v1/me` removes shared records and `memory_records` for that owner.
  - `bridge_account` refresh passes `organization_id` when set and falls back cleanly on refusal.
  - `cloud_sync::orgs`: `list_cloud_owners`, `leave_cloud_owner`, `share_taste_rule` (pushes unsynced personal rule first, shares copy, leaves original unchanged).
- **Desktop Protocol & Daemon:**
  - `bridge-protocol` artifact drift & method uniqueness tests pass.
  - `bridged --test daemon` sync/org method dispatch and strict param rejection pass.
- **Frontend Vitest:**
  - `AccountPage.test.tsx`: renders organizations and teams with roles, confirms and runs Leave, refreshes list and handles errors.
  - `TasteRules.test.tsx`: renders org/team/locked markers, hides edit/delete/pause for read-only shared rules, opens Share with team dialog on personal rules and calls `shareTasteRule`.

## Integration / Functional Tests
- End-to-end local mock HTTP server test in `cloud_sync/tests/orgs.rs`: full flow of listing owners, pulling org + parent team + child team rules, resolving effective rules in chat/review/memory packet, sharing a personal rule to a team, and leaving/being removed from an owner dropping its records.

## Smoke Tests
- `cloud/` Vitest suite (`npm test`), oxlint (`npm run lint`), TypeScript (`npm run typecheck`).
- `bun run build`, `bun run lint`, `bridge-protocol` tests, `bridge-core` tests, `bridged` daemon tests, `clippy-ratchet.mjs`.

## E2E Tests
- N/A — full browser WorkOS sign-in flow requires live WorkOS credentials; WorkOS API calls are covered end-to-end against `FakeWorkOS` in `cloud/test/orgs.test.ts`, and desktop UI flows are verified in jsdom Vitest + Playwright dark/light/share-dialog screenshots.

## Manual / cURL Tests
- `curl -s -o /dev/null -w '%{http_code}\n' https://bridge-cloud-staging.agentclash.dev/v1/me` -> `401`
- Local Vitest + Playwright screenshot verification for Account page & Taste view (light, dark, and Share with team dialog).

## Review regressions
- Preserve main's proof and protocol changes alongside the org feature. Regenerate the protocol artifacts and exercise migration 123 and the workspace tests.
- Retry automatic limit recovery when another operation briefly holds the session lifecycle claim. Keep provider failures terminal and keep the existing retry deadline.
- Verify each WorkOS invitation against its accepted user and grant membership once. Preserve the final organization owner during concurrent membership changes.
- Keep shared rules out of disabled sync collections. Surface share conflicts without copying an older personal rule.
