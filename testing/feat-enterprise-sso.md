# feat/enterprise-sso: Test Contract

Slice O2 of Bridge Cloud: enterprise sign-in. A company's identity provider and directory, through WorkOS, decide who is in the organization and which teams they are in. Bridge Cloud follows WorkOS webhooks; it builds no SSO or SCIM of its own.

WorkOS facts this contract relies on (checked against workos.com/docs on 2026-12-04):

- Webhooks carry `WorkOS-Signature: t=<ms since epoch>, v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, keyed with the endpoint secret. Deliveries can repeat and arrive out of order; the body is `{ id: "event_...", event, data, created_at }`.
- `dsync.*` payloads carry directory ids (`directory_user_...`, `directory_group_...`) and the WorkOS `organization_id`, never an AuthKit user id. A directory user is matched to an AuthKit user by email, and only counts once WorkOS shows that user with a membership in the same WorkOS organization. With Directory Provisioning on, WorkOS also sends `organization_membership.*` with `user_id`, `status` and `directory_managed`.
- `authentication.sso_succeeded` carries `user_id` and `sso.organization_id`. The access token has no claim saying a sign-in used SSO.
- `POST /portal/generate_link` with `{ organization, intent }` answers `{ link }`; the link expires after 5 minutes.

## Functional Behavior

### Server (`cloud/`)

**Webhook endpoint `POST /v1/webhooks/workos`** (no bearer token, no device header)
- `WORKOS_WEBHOOK_SECRET` unset: `503 webhooks_unavailable`, nothing read or written.
- Signature header missing or malformed, or `v1` not the HMAC of `t.body`: `401 bad_signature`. Compared in constant time.
- `t` more than 5 minutes before or after the server clock: `401 stale_signature`.
- Body over 1 MiB: `413`. Body that is not an event (`id` matching `event_[A-Za-z0-9]+`, string `event`, object `data`): `400 bad_request`.
- An event id already handled: `200 { received: true, duplicate: true }` and nothing changes. The id is the primary key of the event's audit row (`aud_whk_<event id>`), written in the same D1 batch as the event's effects, so a crash part way records nothing and a repeat changes nothing.
- An event type Bridge does not handle, or one for a WorkOS organization that has no Bridge organization: `200 { received: true, ignored: true }`, nothing written.
- A handled event: `200 { received: true }`.
- Out of order: an event about a person's memberships in an organization that is older (by the event's `created_at`) than one already applied for the same person there (the same team, or the organization as a whole) is recorded and ignored, so a late `user_added` never undoes a newer `user_removed` or offboarding.
- No webhook body, secret, email or id ever reaches a log line (the existing log-shape check covers the new route).

**Directory groups become teams**
- `dsync.group.created`: a team owner under the org owner with `directory_group_id = group.id` and the group's name. A second delivery for the same group (or an `updated` before `created`) creates nothing new. Audit `team.create` with `source: "directory"`.
- `dsync.group.updated`: renames the mapped team (creates it if missing). Audit `team.rename`.
- `dsync.group.deleted`: the team is archived: `deleted_at` set and its memberships dropped, its records kept (never tombstoned). Records are tombstoned only by an admin's cascade delete from O1. Audit `team.archive`.

**Directory users become members**
- `dsync.group.user_added`: the user is matched by email to an AuthKit user that WorkOS lists with a membership in that WorkOS organization. They get an org membership (`member`, `source = directory`, unless they already have one, which is kept as is) and a team membership (`member`, `source = directory`). The person becomes managed by the organization.
- The match fails (no AuthKit user with that email, or not a member of that organization in WorkOS): `503 person_unknown`, nothing written, so WorkOS retries later.
- `dsync.group.user_removed`: drops that person's directory-sourced membership in the mapped team. Their next pull of that team is a 404.
- `dsync.user.updated` with `state` other than `active`, and `dsync.user.deleted`: offboarding (below).
- `organization_membership.created` / `.updated` with `status = active` and `directory_managed = true`: the person becomes managed and gets an org membership (`source = directory`) if they have none.
- `organization_membership.updated` with `status = inactive`, and `organization_membership.deleted`: offboarding.

**Managed persons**
- Set `persons.managed_org_id` when a person is provisioned by the organization's directory (above) or `authentication.sso_succeeded` names that organization's WorkOS id. The SSO sign-in also gives them an org membership (`member`, `source = directory`) if they have none.
- Their personal owner gets that `org_id`, created that way on a first `/v1/me` after they became managed, or moved there if it already existed.
- A person already managed by another organization is not moved.
- An unmanaged guest invited by email keeps a personal owner with `org_id = NULL`; no event above touches it.
- An org admin still gets 404 on a managed person's personal owner (records and members).
- `GET /v1/me` returns `person.managed_org_id`.

**Offboarding** (one D1 batch per person and organization)
- Removes every membership the person has in owners of that organization (org owner and teams, any source, any role).
- For a managed person of that organization: revokes all their devices, marks their personal owner deleted and drops its membership, clears `managed_org_id`; then wipes the owner's records and the person's paired phones. A repeat delivery re-runs the wipe (it is idempotent) without writing again.
- For an unmanaged person (a guest): their devices and personal owner are untouched. Removing memberships is what ends their access.
- Audit rows: `membership.remove` per membership (`source: "directory"`), `person.offboard`, and for a managed person `device.revoke` and `owner.delete`.

**Domains**
- `organization_domain.created` / `.updated` / `.verified` / `.verification_failed` upsert `organization_domains (org_id, domain)` with `verified_at` set only when `state = verified`. `organization_domain.deleted` removes the row. A domain already verified by another organization is not taken. No client request writes this table.

**Admin Portal link `POST /v1/organizations/:org_id/admin_portal`**
- Body `{ intent: "sso" | "dsync" | "domain_verification" }`; any other key or value is `400`.
- `org_owner` and `org_admin` only (`403 role_required` for members, 404 for outsiders).
- Calls WorkOS `POST /portal/generate_link` with the organization's WorkOS id and the intent; answers `200 { link, expires_in_seconds: 300 }`. WorkOS failure: `502 workos_error` with no upstream body; no API key: `503 workos_unavailable`.
- Audit `admin_portal.link` with the intent, never the link.

**Directory-managed refusals** (`409 directory_managed`, detail names the directory)
- `PATCH` and `DELETE /v1/owners/:owner_id/members/:person_id` on a `source = directory` membership.
- `POST /v1/owners/:owner_id/leave` when the caller's membership there is `source = directory`.
- `PATCH` and `DELETE /v1/organizations/:org_id/teams/:team_owner_id` on a team with a `directory_group_id`.
- `POST /v1/organizations/:org_id/teams` with a directory team as parent.
- `POST /v1/organizations/:org_id/invitations` with a directory team as `team_owner_id`.

**Revoked devices say so**
- A request from a revoked device of the caller, or with a session a revoked device held, answers `401 device_revoked` instead of `401 unauthorized`. Someone else's device id still answers `401 unauthorized`.

**Schema**
- No D1 migration and no `OwnerStore` schema change: the org-readiness pins stay green.

### Desktop (`bridge-core`, `bridge-protocol`, `bridged`, `src-tauri`, `src/`)

- **Org-scoped session:** when `/v1/me` says the person is managed and the org owner it lists has a WorkOS organization id, the pass makes sure the session is scoped to it: if the stored account's `organization_id` differs, it refreshes with that `organization_id` (no unscoped fallback). WorkOS refusing it signs the person out with: "Your company's sign-in no longer accepts this Bridge account, so Bridge signed you out. Sign in again." No network leaves everything as it was and the pass retries later.
- **Managed notice:** the first pass that learns the person is managed by an organization (or by a different one than before) stops before syncing any owner and records the notice. `sync/sync_status` carries `managed: { organizationName, acknowledged }`. The Account page shows it once in plain words: the company manages this account's cloud copy, what the company can see (its teams and organization rules, membership), what it cannot (this person's own records), and that the cloud copy of their own records is deleted if they leave. `sync/acknowledge_managed_notice` records it and wakes sync; later passes run normally. Becoming unmanaged clears it.
- **Revoked device:** a pass whose device and session are refused with `device_revoked` (after the existing refresh and new-device retry) stops, drops the local copies of every team and organization owner's records for that person, keeps their own local records, and reports: "Bridge Cloud removed this Mac from your devices, so it stopped syncing. Sign in to Bridge again to sync."
- **Offboarding drop:** the existing `drop_departed` behavior (owners no longer in `/v1/me` are forgotten) covers group removal and deactivation of a guest.
- **Protocol 1.82** (additive): optional `managed` on `SyncStatus`, new method `sync/acknowledge_managed_notice` (no params, answers `SyncStatus`). Generated schemas and `src/protocol/generated/protocol.ts` updated.

## Unit Tests

### Server (`cloud/test/enterprise.test.ts`)
- `webhook_refuses_without_secret`: 503 `webhooks_unavailable`.
- `webhook_bad_signature_changes_nothing`: wrong secret, flipped body byte, missing header, garbage header: 401 `bad_signature`, `directoryRowCount()` unchanged.
- `webhook_stale_timestamp_changes_nothing`: 6 minutes old and 6 minutes ahead: 401 `stale_signature`, unchanged.
- `webhook_replay_changes_nothing`: the same event twice: second answers `duplicate: true`, row count unchanged; a removed-then-replayed `user_added` does not re-add the member.
- `webhook_unknown_event_and_org_ignored`.
- `stale_event_ignored`: `user_removed` (newer) then `user_added` (older, different id): the member stays removed; deactivation then an older `user_added`: stays offboarded.
- `group_created_updated_deleted_maps_to_team`: create (idempotent), rename, archive keeps records (pull by an org admin before archive shows them; after archive the team is gone from `/me` and records still sit in its store).
- `group_user_added_makes_member_and_removed_404s`: after `user_added` the person's `/me` lists org and team; they pull the team; after `user_removed` the pull is 404.
- `group_user_added_unknown_person_retries`: 503 `person_unknown`, nothing written.
- `deactivate_offboards_managed_person`: memberships gone, devices revoked (`401 device_revoked`), personal owner deleted and its store wiped; an org admin got 404 on that owner before.
- `deactivate_guest_keeps_personal_owner`: guest's memberships in the org removed, their personal owner, records and devices untouched.
- `membership_events_manage_and_offboard`: `organization_membership.created` (`directory_managed`) manages; `.updated` inactive offboards; `.deleted` offboards.
- `sso_succeeded_manages_person`: personal owner moves into the org; `/me` shows `managed_org_id`; a person managed by another org is not moved.
- `domain_events_fill_domains`: verified sets `verified_at`, pending clears it, deleted removes, a domain verified elsewhere is not taken.
- `admin_portal_link`: owner/admin get the link and the request to WorkOS carries the org's WorkOS id and intent; member 403; outsider 404; bad intent 400; WorkOS 500 gives 502 without the upstream body; audit row has no link.
- `directory_managed_refusals`: each refused route answers 409 `directory_managed`, nothing written.
- Existing suites (`orgs`, `org-readiness`, `migrations`, `api`, `auth`, `logging`) stay green unchanged except for assertions on the new 401 code.

### Desktop Rust (`bridge-core`)
- `cloud_sync::tests`: managed `/me` stops the first pass before any pull or push and status shows the notice unacknowledged; after `acknowledge` the next pass syncs; a different org resets it; unmanaged clears it.
- `cloud_sync::tests`: `device_revoked` on `/me` and on the new-device retry drops shared owners' records and keeps personal ones, error message as above.
- `cloud_sync::tests`: managed with a different stored `organization_id` asks the auth for that organization; a refusal ends the pass signed out with the message; unreachable keeps state.
- `bridge_account::tests`: strict org refresh sends `organization_id` and does not fall back; a 4xx signs out with the org message.
- `client` parses `managed_org_id` and maps a 401 `device_revoked` body to its own error without keeping the body.

### Protocol, daemon and UI
- `bridge-protocol` schema drift and method uniqueness tests.
- `bridged --test daemon`: `sync/acknowledge_managed_notice` dispatches and rejects unknown params.
- `src/components/AccountPage.test.tsx` (or the AccountSync test): notice renders with the organization name, the three plain statements, and "Got it" calls `acknowledgeManagedNotice`; acknowledged shows only the short managed line.

## Integration / Functional Tests
- `cloud/test/enterprise.test.ts` drives the whole flow through the Worker with signed webhooks against the fake WorkOS: org created, group created, user added, person pulls team rules, user removed (404), deactivated (offboarded).
- Desktop `cloud_sync` tests run against the existing fake cloud server with the new answers.

## Smoke Tests
- `cd cloud && npm run lint && npm run typecheck && npm test`.
- `bun run build`, `bun run lint`, `node scripts/clippy-ratchet.mjs`, focused `cargo test` for `bridge-protocol`, `cloud_sync`, `bridge_account`, `bridged --test daemon`, full `vitest` run.

## E2E Tests
- By hand against WorkOS staging after the maintainer configures it (checklist pasted in the PR):
  1. Enable Directory Provisioning and an SSO connection for a test organization; add the webhook endpoint `https://bridge-cloud-staging.agentclash.dev/v1/webhooks/workos` with the events listed in `cloud/README.md`; set `WORKOS_WEBHOOK_SECRET` and `WORKOS_API_KEY` on staging.
  2. Create the Bridge organization, open the Admin Portal link from `POST /v1/organizations/:id/admin_portal`, connect a test directory.
  3. Add a test user to a directory group: the user's `/v1/me` lists the team; their Mac shows the managed notice once, then pulls the team.
  4. Remove them from the group: the team's pull is 404, their Mac drops its records.
  5. Deactivate them: memberships gone, personal cloud owner deleted, their Mac shows the revoked message and keeps its local records.
  6. Resend one delivery from the WorkOS dashboard: nothing changes.

## Manual / cURL Tests
```bash
# Bad signature: 401 bad_signature
curl -si -X POST "$CLOUD/v1/webhooks/workos" -H 'WorkOS-Signature: t=1, v1=00' -d '{}'
# Signed delivery (secret in $WHSEC): 200 received
BODY='{"id":"event_manual1","event":"dsync.group.created","data":{"id":"directory_group_x","organization_id":"org_x","name":"Ops"}}'
T=$(($(date +%s)*1000)); SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$WHSEC" -hex | sed 's/^.* //')
curl -si -X POST "$CLOUD/v1/webhooks/workos" -H "WorkOS-Signature: t=$T, v1=$SIG" -d "$BODY"
# Same again: duplicate true
# Admin Portal link as an org admin
curl -s -X POST "$CLOUD/v1/organizations/$ORG/admin_portal" -H "Authorization: Bearer $TOKEN" -H "X-Bridge-Device: $DEVICE" -H 'content-type: application/json' -d '{"intent":"sso"}'
```

## Out of scope
Policy that turns personal sync off and audit log reading or export (O3). Admin console screens (O4). Customer-managed keys.
