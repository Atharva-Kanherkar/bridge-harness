# feat-console-team-crud: Test Contract

The admin console (`cloud/admin`) can create, rename and delete teams, but an
admin cannot open a team, see who is in it, add someone who is already in the
organization, change their team role or take them out. Pending invitations can
be sent but not seen, resent or cancelled. The organization cannot be renamed or
left. This change adds the missing API routes and the screens for them.

Out of scope, named so it is not forgotten: deleting an organization (it needs a
data-retention decision for records, audit log and WorkOS), moving a team to
another parent, and SCIM-style bulk import.

## Functional Behavior

### API (`cloud/src`)

1. `POST /v1/organizations/{org_id}/teams/{team_owner_id}/members`, body
   `{ "person_id": "<id>", "role": "team_admin" | "member" }` (`role` optional,
   default `member`; any other key is 400).
   - Who: anyone who can write the team (its `team_admin`, the org's `org_owner`
     and `org_admin`). A plain team member gets `403 role_required`. Someone who
     cannot see the team, or a team that is not in this organization or is
     deleted, gets `404`.
   - A team the directory owns: `409 directory_managed`.
   - The person is not a member of the organization (or does not exist):
     `400 not_in_organization`. Nobody joins a team without the organization.
   - Already in the team: `409 already_member`.
   - Success: `201 { member: { owner_id, person_id, role } }`, one
     `membership.add` audit row with `source: manual`. The person's next pull
     of the team works.
2. `GET /v1/organizations/{org_id}/invitations`: org owner and org admin only
   (anyone else `404`, as for People). `200 { invitations: [...] }`, newest first,
   each `{ id, email, role, team_owner_id, team_name, team_role, invited_by,
   created_at }`; `team_name` and `team_role` are null without a team.
3. `DELETE /v1/organizations/{org_id}/invitations/{invitation_id}`: org owner and
   org admin (`403 role_required` for others who see the org).
   - Not pending in this organization: `404 invitation_not_found`, WorkOS not
     called.
   - Revokes it in WorkOS, drops it from the pending list, writes
     `invitation.revoke`, answers `200 { revoked: true, invitation_id }`.
   - WorkOS refuses: Bridge reads the invitation. Already `accepted`:
     `409 invitation_accepted` and the invitation stays pending, so the person
     still joins on their next sign-in. `revoked` or `expired`: dropped and 200.
     Anything else: `502 workos_error`, nothing changes.
4. `POST /v1/organizations/{org_id}/invitations/{invitation_id}/resend`: same
   roles and 404 rule.
   - Asks WorkOS to resend; writes `invitation.resend`; `200 { invitation: { id,
     email } }`.
   - WorkOS refuses and the invitation `expired`: Bridge sends a new invitation
     to the same email with the same role and team, replaces the pending entry,
     writes `invitation.create`, answers 200 with the new id. `accepted`:
     `409 invitation_accepted`. `revoked`: dropped, `404 invitation_not_found`.
     Anything else: `502 workos_error`.
5. `PATCH /v1/organizations/{org_id}`, body `{ "name": "<1..100 chars>" }`.
   - Org owner and org admin; others who see the org get `403 role_required`.
   - Renames the WorkOS organization first (its name is in invitation emails);
     if WorkOS fails, `502 workos_error` and nothing changes.
   - Then the organization and its own owner take the trimmed name, one
     `organization.rename` audit row, `200 { organization: { id, name } }`.
     `GET /v1/me` shows the new name.
6. The new audit actions (`organization.rename`, `invitation.revoke`,
   `invitation.resend`) are in `AUDIT_ACTIONS`, in `cloud/README.md`, and have
   console labels.

### Console (`cloud/admin`)

7. **Teams list**: each team's name is a link to `/{org_id}/teams/{team_id}`.
8. **Team page** (`/{org_id}/teams/{team_id}`):
   - A "Teams" link back, the team's name as the heading, and where it sits
     ("In {org}" or "Inside {parent}").
   - An unknown or deleted team id: "This team is not here any more." and the
     link back. No request other than the reads.
   - Rename and Delete, as on the list; after Delete the console opens the list.
   - A switch "Ask a team admin before sharing" bound to
     `share_requires_approval`; it sends `PATCH .../teams/{id}` with only that
     key, and on a refusal goes back and says why.
   - Members: name, email, and a role select (Team admin, Member) that sends
     `PATCH /v1/owners/{team_id}/members/{person_id}`; Remove asks first, then
     `DELETE /v1/owners/{team_id}/members/{person_id}`; the row goes.
   - "Add people" opens a dialog listing organization members not in the team,
     with a filter box and a checkbox each, and a role for all of them. "Add N
     people" sends one `POST .../members` per person, in order. All added: the
     dialog closes and the list shows them. One refused: the dialog stays open,
     says who was added and why the next one was not, and keeps the rest
     checked. Nobody left to add: the dialog says so.
   - A top-level team lists the teams inside it, each a link.
   - A directory team: no Rename, Delete, Add people, role select or Remove, and
     a line saying the identity provider manages it.
9. **People**, under the list, **Pending invitations** (only when there are
   any): email, role, team and role, the day it was sent. "Resend" sends it again
   and says so; "Cancel" asks first, then removes the row. Sending a new
   invitation adds it to the list.
10. **Settings** (new tab, `/{org_id}/settings`):
    - Organization name: a field holding the current name; Save only when the
      trimmed name differs and is 1..100 characters; after 200 the header shows
      the new name.
    - Leave organization: asks first, sends `POST /v1/owners/{org_owner_id}/leave`,
      then the console reads `GET /v1/me` again and opens another organization
      this person runs, or the create page. The only owner gets the
      `last_org_owner` line, which tells them to make someone else an owner.
    - A line saying how to hand the organization over: make someone an Owner in
      People, then leave.
11. Every new dialog keeps its footer inside the popup (form `flex min-h-0
    flex-col`), and every new screen is clean under axe in light and dark.

## Unit Tests

`cloud/test/orgs.test.ts`, new `describe("team members, invitations, and organization settings")`:
- `adds an organization member to a team, with the role matrix`: org admin adds
  (201, audit `membership.add`, member pulls the team); team admin adds; plain
  member 403; outsider 404; non-org person 400 `not_in_organization`; twice 409
  `already_member`; bad role 400; directory team 409; team in another org 404.
- `lists, resends and cancels pending invitations`: list shape and order and
  team name; member 404; resend calls WorkOS and audits; cancel revokes in WorkOS,
  drops it, audits; unknown id 404 with no WorkOS call; accepted invitation 409
  and still pending; expired invitation resend makes a new one.
- `renames an organization in WorkOS and Bridge`: 200, WorkOS got the name,
  `/v1/me` shows it, audit `organization.rename`; member 403; WorkOS failure 502
  and the old name stays; blank and 101-character names 400.
- `test/policy-audit.test.ts` keeps passing (every written action is listed).

`cloud/admin/src/api.test.ts`:
- `team members, invitations and organization calls`: each new client method
  sends the right method, path and body.

`cloud/admin/src/screens/TeamScreen.test.tsx` (new):
- `opens a team from the list`; `shows members and changes a team role`;
  `removes a member after asking`; `adds people and keeps the rest on a refusal`;
  `turns share approval on and back on refusal`; `says when the team is gone`;
  `a directory team is read only`; `renames and deletes, then opens the list`.

`cloud/admin/src/screens/PeopleScreen.test.tsx`:
- `lists pending invitations and resends one`; `cancels an invitation after asking`.

`cloud/admin/src/screens/SettingsScreen.test.tsx` (new):
- `renames the organization`; `save waits for a real change`; `leaves the
  organization and opens the next one`; `the only owner is told to hand over first`.

## Integration / Functional Tests

- `npm test` in `cloud/` (Workers pool: real D1 and Durable Objects, WorkOS
  faked) green, including the new describe.
- `bun run admin:typecheck`, `bun run admin:test`, `bun run admin:build`,
  `bun run lint` pass.

## Smoke Tests

- `cloud/scripts/smoke.mjs` against staging after deploy: unchanged checks pass.
- Each new route without a token answers 401 on staging (an unknown route
  answers 404), which shows the new code is the one serving.
- `https://bridge-admin-staging.agentclash.dev/` answers 200 and the console
  script loads in Chromium without CSP errors.

## E2E Tests

`cloud/admin/e2e/run.mjs` (local Worker, fake WorkOS, Chromium), owner signed in:
- Teams > Marketing opens the team page; Add people adds Dee as Team admin;
  her role changes to Member; Remove takes her out; the share switch turns on.
- People shows a pending invitation after Invite; Resend says it was sent;
  Cancel removes it.
- Settings renames Acme to "Acme Corp" and the header shows it.
- Screenshots of the team page, Add people dialog, pending invitations and
  Settings in light and dark; axe clean on each.

## Manual / cURL Tests

On staging, signed in as an organization owner:
- Open a team, add a teammate, change their role, remove them.
- Invite an email, see it under Pending invitations, Resend, Cancel.
- Rename the organization in Settings; the header and the WorkOS invitation
  email show the new name.
