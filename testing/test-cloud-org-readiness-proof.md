# test-cloud-org-readiness-proof: Test Contract

Slice C5 of the Bridge Cloud epic: prove the C1 directory and the per-owner
record store hold a whole organization, nested teams, a person in two teams, a
locked organization rule and an outsider, with no table or column change. No
endpoint for creating organizations or teams is added; the fixture inserts the
organization and uses directory functions for teams and memberships.

## Fixture

- One organization with its `org` owner.
- Teams `Region East` and `Marketing` with `parent_owner_id` the org owner;
  `Store 12` with parent `Region East`.
- Ana: member of the organization and of `Store 12`.
- Ben: member of the organization, member of `Store 12`, `team_admin` of
  `Marketing`.
- Cy: member of the organization and of `Marketing`.
- Dee: `org_admin` of the organization, no team.
- Eve: signed in, no membership in the organization.
- The org owner holds one `taste_rule` with `locked` set and one without. Each
  team holds one rule. Ana, Ben and Cy each hold one personal rule.

## Access rules (server)

| Owner kind | Read | Write (push) |
| --- | --- | --- |
| person | its member | its member |
| org | any member of it | `org_owner`, `org_admin` |
| team | its members; the organization's `org_owner` and `org_admin` | its `team_admin`; the organization's `org_owner` and `org_admin` |

- An owner the caller cannot read answers `404 not_found`, the same as a
  nonexistent id, on pull, push and delete.
- An owner the caller can read but not write answers push with `403
  role_required` and writes nothing.
- An org admin never reaches a person's own owner (rule 5).
- `GET /me` lists direct memberships only, as before.

## Audit (rule 12)

- A push to an owner with an `org_id` that applies at least one change leaves
  exactly one `audit_events` row: `org_id`, `actor_person_id`,
  `actor_device_id`, `action = 'records.push'`, `target_kind = 'owner'`,
  `target_id` the owner, `detail` listing each applied change's collection,
  id, rev and whether it was a delete. Never a payload.
- The entry commits in the owner's Durable Object in the same transaction as
  the records (Durable Object KV, not a table), is written to D1 before the
  push answers, and is retried on an alarm until D1 has it. The D1 insert is
  idempotent on the event id.
- A push where nothing applied (all stale or refused) writes no audit row.
- `createTeam`, `addMembership` and `removeMembership` write their audit row in
  the same D1 batch as the change (`team.create`, `membership.add`,
  `membership.remove`).
- The `audit_required` push refusal is gone. Deleting a personal owner inside
  an organization stays refused, now as `403 org_managed` (organization
  policy decides that, O3).

## Directory invariants (no schema change)

- `createTeam(orgId, parentOwnerId)`: the team's `org_id` is the parent's; a
  parent in another organization, a deleted parent, or a personal owner as
  parent is refused and writes nothing.
- `addMembership`: a team membership needs a membership in the team's
  organization owner; roles must fit the owner (`org_owner`, `org_admin`,
  `member` on an org; `team_admin`, `member` on a team). Refused writes
  nothing.
- `removeMembership` deletes the row; the person's next pull of that owner is
  `404`.

## Schema pin

- `cloud/migrations` holds exactly `0001_directory.sql`, byte-identical to
  main (SHA-256 pinned).
- The Durable Object schema statements are byte-identical to main (SHA-256
  pinned), and a live store's `sqlite_master` has exactly `records`,
  `records_seq` and `blobs`.

## Device (bridge-core)

- Migration 118 adds `sync_shared_records(owner_id, owner_kind, collection,
  record_id, scope_key, schema_version, rev, locked, payload, updated_at)`:
  records pulled from a team or organization owner, kept with the owner they
  came from. Which person holds them comes from `sync_state.person_id`, as for
  cursors. Additive; no other local table changes.
- A pass pulls every `team` and `org` owner `/me` lists, for the collections
  that are on, into that table. It never gathers local changes for them and
  never pushes to them; a collection's own store is never written from them.
- A tombstone from a shared owner removes the mirrored row.
- An owner this person tracked that `/me` no longer lists, or that answers
  `404`, loses its mirrored rows, cursors and revs at that pass. The personal
  owner and the collections' own data are untouched.
- `effective::resolve`: records ordered organization, then team, then
  personal; on the same `(collection, record_id)` the more specific level
  wins, except that a `locked` record holds against every level below it.
  Between two teams the later `updated_at` wins, then the owner id.

## Test cases

Cloud (`cloud/test/org-readiness.test.ts`):
- gives Eve, the outsider, 404 everywhere and nothing in /me
- lets members pull their organization and their own teams only
- lets Dee, an org admin, read and write org and team owners but not a
  person's own (her own owner, and one the company manages inside the
  organization)
- keeps a team in its parent's organization and refuses a parent from another
- refuses a team membership for someone outside the organization
- stops a member pushing to the organization and a team admin pushing outside
  their team
- refuses a push over the locked organization rule, even from an org admin
- leaves one audit row for every write to an owner inside the organization
- retries the audit row until D1 takes it, and writes it once
- makes Ben's next pull of Marketing a 404 once he is removed from it
- ends a person's team memberships when they leave the organization
- is byte-identical to C1 and C3's migrations

Device (`bridge-core` `cloud_sync::tests::org`):
- `effective_rules_resolve_org_then_team_then_personal_with_the_lock_holding`
- `two_teams_on_one_record_resolve_by_time_then_owner_and_input_order_does_not_matter`
- `ending_a_membership_drops_that_owners_records_and_keeps_personal_ones`
  (both ways: `/me` stops listing the owner, and a `404` on its pull)
- `shared_owners_are_pulled_but_never_pushed_or_written_into_a_collection`

## Out of scope

Endpoints for organizations, teams, invites and roles (O1). SSO and directory
sync (O2). Policy, the locked-rule UI and audit reading (O3). Using effective
rules in reviews.
