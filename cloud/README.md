# Bridge Cloud API

A Cloudflare Worker that stores an owner's synced records. It is optional:
signed out, or with sync off, the desktop app never calls it. It is its own npm
package, not a workspace member of the app, and nothing in `src/` or
`src-tauri/` imports it (`scripts/test/cloud-isolation.test.mjs` checks).

- **Workers** serve `/v1`.
- **Workers Static Assets** serve the admin console (`admin/`) on a hostname
  of its own (see [Admin console](#admin-console)).
- **D1** holds the directory: organizations, persons, owners, memberships,
  devices, audit events (`migrations/`).
- **One SQLite Durable Object per owner** (`OwnerStore`) holds that owner's
  `records` and `blobs`.

Data belongs to an owner (a person, a team or an organization), never to a
person directly. A person reaches an owner only through a membership, checked
on every request.

## Commands

```bash
npm ci
npm run lint        # oxlint
npm run typecheck   # tsc --noEmit
npm test            # Vitest inside the local Workers runtime
npx wrangler d1 migrations apply DB --local
npx wrangler dev    # http://127.0.0.1:8787
```

The admin console builds with the app's toolchain, from the repository root:

```bash
bun run admin:build   # typecheck, then cloud/admin/dist
bun run admin:test    # component tests (jsdom)
bun run admin:e2e     # Chromium against wrangler dev and a WorkOS stand-in
```

Tests run against local D1 and Durable Objects, with RSA keys generated per run
and WorkOS replaced by a `fetch` stub. No test reaches the network.

## Authentication

`Authorization: Bearer <WorkOS access token>` and `X-Bridge-Device: <device id>`
on every request. The token's `client_id` must be in `WORKOS_CLIENT_IDS`
(comma-separated); its signature is checked against that client's JWKS, its
`iss` against that client's OpenID configuration, and `exp` must be present and
in the future. No `aud` check: AuthKit tokens carry none by default. The person
is `sub`.

Each device records the WorkOS session (`sid`) that last used it. Revoking a
device ends that session for this API: any token from it gets
`401 device_revoked`, whatever device id it sends, and so does the revoked
device itself. Another person's device id stays a plain `401 unauthorized`. A device registers only itself (`body.id` must equal
`X-Bridge-Device`).

`GET /v1/me` accepts optional display hints in `X-Bridge-Profile`:
base64url JSON with `email`, `name` and `avatar_url`. They are shown, never
used for access.

## Endpoints

| Route | Does |
| --- | --- |
| `GET /v1/me` | Person, their owners (a personal owner is created on the first call), their devices. Applies invitations sent to the caller's WorkOS-verified address that WorkOS says they accepted, when the webhook has not already; a caller nobody invited makes no WorkOS call |
| `POST /v1/devices` | Register `{id, name, platform}`; idempotent on `id`. A new `web` device also deletes the person's `web` devices last seen over 7 days ago, except revoked ones |
| `GET /v1/devices` | List; revoked devices carry `revoked_at` |
| `DELETE /v1/devices/{id}` | Revoke; the device gets 401 from then on |
| `POST /v1/owners/{owner_id}/records:push` | `{device_id, changes:[{collection, id, scope_key, schema_version, payload, base_rev, deleted}]}`; each change answers `applied`, `stale` or `refused` |
| `GET /v1/owners/{owner_id}/records?after=&limit=` | Records with `seq > after`, tombstones included, `next_after`, `has_more` |
| `DELETE /v1/owners/{owner_id}` | Delete my cloud data: personal owner outside any organization, sole member only |
| `GET /v1/organizations/{org_id}/people` | `{people}`: each member of the organization with `role` and their live teams (`owner_id`, `name`, `role`), for any member. An org owner or org admin also gets `source`, `managed`, `directory_managed` and `created_at`, and each team's `source` and `directory_managed`. `directory_managed` means the directory owns the membership, so role changes and removal are refused; `managed` alone refuses removal only. Anyone outside the organization gets 404 |
| `GET /v1/organizations/{org_id}/sign_in` | `{domains, connections, directories}`: domains with `verified`, and each WorkOS SSO connection and directory with `type`, `state` and `name`. A list is `null` when WorkOS is not set up or that call failed; each is asked for on its own. Org owner or org admin; anyone else 404 |
| `PATCH /v1/organizations/{org_id}` | `{name}`: rename the organization, in WorkOS first (its invitation emails carry the name), then in Bridge. Org owner or org admin (another member `403 role_required`); a WorkOS failure is `502 workos_error` and nothing changes. Writes `organization.rename` |
| `POST /v1/organizations/{org_id}/teams/{team_owner_id}/members` | `{person_id, role?}` (`team_admin` or `member`, default `member`): add someone already in the organization to a team. Anyone who can write the team; `400 not_in_organization`, `409 already_member`, `409 directory_managed` for a directory team. Writes `membership.add` |
| `GET /v1/organizations/{org_id}/invitations` | `{invitations}`: pending invitations, newest first, with `email`, `role`, `team_owner_id`, `team_name`, `team_role`, `invited_by`, `created_at`. Org owner or org admin; anyone else 404 |
| `POST /v1/organizations/{org_id}/invitations/{invitation_id}/resend` | Send a pending invitation's email again (`invitation.resend`). An expired one is replaced by a new invitation with the same role and team (`invitation.create`); an accepted one is `409 invitation_accepted` |
| `DELETE /v1/organizations/{org_id}/invitations/{invitation_id}` | Cancel: revoke it in WorkOS and drop it (`invitation.revoke`). An accepted one is `409 invitation_accepted` and stays, so the person still joins |
| `POST /v1/organizations/{org_id}/admin_portal` | `{intent}` (`sso`, `dsync` or `domain_verification`): a WorkOS Admin Portal link for an `org_owner` or `org_admin`, valid five minutes, never stored |
| `POST /v1/webhooks/workos` | WorkOS events, signed with `WORKOS_WEBHOOK_SECRET`; no bearer token (see below) |
| `POST /v1/telemetry:ingest` | `{schema: 1, events}`: a managed person's agent telemetry, from a registered device. See "Agent telemetry store" |
| `GET`, `POST /v1/organizations/{org_id}/ingest-keys`, `DELETE .../ingest-keys/{key_id}` | List, create and revoke the organization's OpenTelemetry ingest keys. Org owner or org admin; anyone else 404. See "OpenTelemetry ingest" |
| `POST /v1/otlp/v1/logs`, `POST /v1/otlp/v1/metrics` | OTLP over HTTP from Claude Code, Codex and the `agent-usage` GitHub Action, with an ingest key as the bearer token. See "OpenTelemetry ingest" |
| `GET /v1/organizations/{org_id}/telemetry/{access,overview,people,people/{person_id},sessions,sessions/{session_id},sessions/{session_id}/events,teams,repositories,team-usage,team-usage/{team_id},repository-usage,repository-usage/{owner}/{name}}` | What the organization's telemetry adds up to, and one session's timeline, as far as the caller's role allows. See "Agent telemetry store" |
| `GET /v1/organizations/{org_id}/telemetry/{sessions/{session_id}/text,search}` | One event's prompt or transcript text, and prompt search. Each answer is an audit row. See "Agent telemetry store" |
| `POST /v1/organizations/{org_id}/telemetry/query` | `{query}`: one read-only SELECT over views scoped to the caller. See "Ask the organization's data" |

Limits: `collection` matches `^[a-z][a-z0-9_]{1,31}$`, `payload` at most 64 KB
of JSON, at most 100 changes per push and 500 records per pull, `scope_key` is
`account` or `project:{owner}/{repo}`. Unknown JSON fields and query parameters
are refused with 400.

## Paired iPhones

A person's iPhones get Bridge's notifications and a Live Activity (the
Dynamic Island and the Lock Screen) showing their agent limits. The Mac sends
events here; this Worker sends them to Apple (APNs). One `CompanionHub`
Durable Object per person (`idFromName(person id)`) holds the pairing codes,
the paired phones with their push tokens, and the last status. No D1 table.

| Route | Auth | Does |
| --- | --- | --- |
| `POST /v1/companions/pairings` | WorkOS, registered device | `{hub, code, expires_at}`: a code valid 10 minutes, single use, 5 live at most |
| `GET /v1/companions` | WorkOS | The person's phones. No token or credential in the view |
| `DELETE /v1/companions/{id}` | WorkOS | Unpair a phone |
| `POST /v1/companions/events` | WorkOS | `{status?, notification?}` to every phone: `{companions, delivered}` |
| `POST /v1/companion/pair` | the code | `{hub, code, name, platform, model?, app_version?, apns_token?, apns_environment}`: `{companion, credential}`. 10 phones at most |
| `GET /v1/companion` | phone credential | `{companion, status}` |
| `PUT /v1/companion/tokens` | phone credential | Set or clear (`null`) `apns_token`, `activity_start_token`, `activity_token` |
| `DELETE /v1/companion` | phone credential | Unpair this phone |

- The phone's credential is `Authorization: Bearer bcp1.<hub>.<companion id>.<secret>`.
  Only SHA-256 hashes of codes and secrets are stored. Every refusal of a
  credential is the same 401, and every refusal of a code the same 404.
- The credential reaches only the phone routes above: it cannot read records
  or reach any WorkOS route.
- Delivery: a phone with a Live Activity gets an update (priority 5, or 10
  with the notification as its alert). Without one, its push-to-start token
  starts one, at most every 10 minutes. A notification no activity carried
  goes out as a regular alert. A token APNs calls dead is forgotten.
- Notification bodies are never stored. The status keeps the last headline's
  title so the phone can draw it on open.
- Delete my cloud data wipes the hub too.

APNs needs `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_TOPIC` (the app's bundle id)
as vars and the `.p8` key as a secret: `npx wrangler secret put
APNS_PRIVATE_KEY --env staging`. Without them pairing and events answer 503
`push_unavailable`.

## Access and audit

Who reaches an owner is decided by `memberships`, on every request
(`ownerAccess` in `src/directory.ts`):

| Owner | Reads | Writes (push) |
| --- | --- | --- |
| person | its one member | its one member |
| org | its members | `org_owner`, `org_admin` |
| team | its members, and the organization's `org_owner` and `org_admin` | its `team_admin`, and the organization's `org_owner` and `org_admin` |

An owner inside an organization is served only to a member of that
organization's own owner. An owner the caller cannot read answers 404, the same
as one that does not exist; one they can read but not write answers push with
`403 role_required`. An org admin never reaches a person's own owner, even one
the company manages.

Every push that applies a change to an owner with an `org_id` leaves one
`audit_events` row (`records.push`: who, from which device, which owner, and
the collection, id and rev of each change, never a payload). The row is queued
in the owner's Durable Object in the same transaction as the records, written
to D1 before the push answers, and retried on an alarm until D1 has it.

`createTeam`, `addMembership` and `removeMembership` in `src/directory.ts` keep
a team in its parent's organization, require an organization membership
before a team one, and audit each change in the same D1 batch.
`test/org-readiness.test.ts` builds a whole organization on these tables and
pins the schema: a change to `migrations/` or the Durable Object schema fails
it on purpose.

### Policy

An organization's policy governs the owners inside it: its org owner, its
teams, and the own owner of each person it manages. A guest's own owner sits
outside the organization and is never governed. Stored in
`organizations.policy` beside internal keys (`pending_invites`,
`team_share_approval`, `team_telemetry_level`, `team_cloud`) that are never returned or
overwritten through it. Missing keys read as their defaults, which allow every
sync and record no agent telemetry.

| Key | Values | Default |
| --- | --- | --- |
| `collections_allowed` | List of collection names (at most 32), or `null` for all | `null` |
| `about_me_memory` | `allowed` or `off`: `off` keeps `memory` out of a managed person's own owner | `allowed` |
| `personal_sync` | `allowed` or `off`: `off` keeps everything out of a managed person's own owner | `allowed` |
| `share_needs_team_admin` | Sharing into a team needs its team admin, for teams without their own `share_requires_approval` | `false` |
| `telemetry_level` | How much of a managed person's agent work is recorded: `0` Off, `1` Usage, `2` Activity, `3` Prompts, `4` Transcripts. Each level records everything below it | `0` |
| `telemetry_scope` | `{repositories}`: `owner/name` globs (`acme/*`, at most 50, saved lowercased) that levels 2 to 4 apply in, or `null` for every repository. Level 1 is never scoped, so spend is always complete. `*` stays within one side and matching ignores case | `{"repositories": null}` |
| `telemetry_member_visibility` | `own`, `team_totals` or `org_totals`: what a member sees beyond their own usage: the totals of their teams, or of the organization too, in Overview, Team usage, Repositories, Outcomes and Budgets, with nobody else named | `own`, and `org_totals` stored for an organization when it is created |
| `telemetry_content_readers` | `org_admins`, or `org_and_team_admins` to let team admins read prompts and transcripts in their own teams | `org_admins` |
| `telemetry_retention_days` | Days recorded telemetry is kept, 30 to 730. Only an org owner may shorten it (403 `role_required`) | `180` |
| `telemetry_self_delete` | A person may delete their own recorded events, prompts and transcripts; their daily totals stay. Only an org owner may turn it on or off (403 `role_required`) | `false` |
| `artifacts` | `on` or `off`: `off` stops members publishing and widening sharing; narrowing still works | `on` |
| `artifact_audiences` | Which of `people`, `team`, `organization`, `public` members may share published pages with | `["people","team","organization"]` |
| `artifact_people_outside_org` | Members may invite email addresses outside the organization | `false` |
| `artifact_agent_publish` | `off`, `ask`, `always_ask` or `allowed`: whether agents may publish pages (enforced from A6) | `ask` |
| `artifact_agent_comments` | `off`, `owner_approve` or `page_only`: agent comments on shared pages (enforced from A8) | `owner_approve` |
| `cloud_use` | `everyone`, `teams` or `nobody`: who may use cloud projects | `everyone` |
| `cloud_use_teams` | The teams `teams` means, with the teams inside them (at most 200, this organization's own) | `[]` |
| `cloud_setup`, `cloud_keys`, `cloud_sites`, `cloud_groups`, `cloud_large_computers` | `everyone`, `ask` or `admins`: who may set a project up, add shared keys, allow websites, make groups and use a larger computer | `everyone` |
| `cloud_personal_keys` | `on` or `off`: whether people may use keys of their own | `on` |
| `cloud_blocked_sites` | Host names no cloud project may open, with everything below them (at most 200) | `[]` |

A stored value that is not valid reads as its default, except a damaged
`telemetry_scope`, which reads as `[]` (no repository) so it never widens what
is recorded, and damaged artifact keys, which read as their narrowest (`off`,
`[]`, `false`), and damaged cloud keys, which read as their strictest. Changing
any artifact key bumps `organizations.policy_epoch`.

**Cloud projects.** What each answer means is [`docs/cloud-rights.md`](../docs/cloud-rights.md).
A team may be stricter than the organization: `cloud` on
`PATCH /v1/organizations/{org_id}/teams/{team_owner_id}` takes any of the five
`everyone`, `ask` or `admins` keys, or `null` to follow the organization again
(anything looser than the organization is `400 team_choice_looser`). A team
admin may only make a choice stricter: loosening or clearing one is for an org
owner or org admin (`403 role_required`). The projects Worker reads a person's
role, teams and these choices through the `CloudAccess` entrypoint
(`src/cloud-access.ts`), which only a service binding reaches.

**Agent telemetry for one person** is the organization's `telemetry_level`,
lowered by the ceiling of each team they are in and each team those sit in. A
team's ceiling is its `telemetry_level` (`0` to `4`, or `null` to follow the
organization) on `POST` and `PATCH /v1/organizations/{org_id}/teams/...`: org
owner or org admin only (a team admin `403 role_required`), never above the
organization's level (`400 team_level_above_org`), allowed on a directory team
too, and dropped with the team. A person the organization does not manage (a
guest) is never recorded. `/v1/me` puts the caller's result on each `org`
owner as `telemetry: {level, repositories}`; teams list their own ceiling as
`telemetry_level`.

| Route | Does |
| --- | --- |
| `GET /v1/organizations/{org_id}/policy` | `{policy}` with `version: 1` and every key, for any member; anyone else 404. `/v1/me` also lists it on each `org` owner |
| `PATCH /v1/organizations/{org_id}/policy` | Any subset of the keys, org owner or org admin only (another member `403 role_required`). A change to the sync keys writes one `policy.update` row and a change to the telemetry keys one `policy.telemetry_changed` row, each with only its own keys before and after; an unchanged write writes none |
| `POST /v1/organizations/{org_id}/policy/remove_records` | Org owner or org admin. Tombstones the live records the current policy forbids in every governed owner (new `rev` and `seq` each, so devices drop them), answers `{removed: {collection: count}}`, and writes one `policy.remove_records` row |

A push change the policy keeps out of an owner is answered `refused` with
`policy_collections_allowed`, `policy_personal_sync` or
`policy_about_me_memory`, never reaches the store, and the rest of the push
still applies in order. A managed person's own owner pulls an empty page while
`personal_sync` is `off`. Sharing a forbidden collection into a team answers
`403 policy_collections_allowed`. Setting a policy deletes nothing; removing
what it forbids is the separate call above.

### Shared skills

A member publishes one of their own skills to a team's or the organization's
page; teammates read it there and install it on their Mac. Contract:
`testing/feat-team-skills-cloud.md`.

| Route | Does |
| --- | --- |
| `POST /v1/owners/{owner_id}/skills` | Any member of the team or organization publishes `{name, slug, description, harnesses, files}`; `201 {skill}`, metadata only. Audit `skill.publish` |
| `GET /v1/owners/{owner_id}/skills` | Any member; `{skills}`, metadata only (no files), newest first |
| `GET /v1/owners/{owner_id}/skills/{skill_id}` | Any member; `{skill}` with every file |
| `PUT /v1/owners/{owner_id}/skills/{skill_id}` | Its author or anyone who can write the owner, with `base_rev`; the version goes up, the author and slug stay. Audit `skill.update` |
| `DELETE /v1/owners/{owner_id}/skills/{skill_id}` | Its author or anyone who can write the owner. Audit `skill.remove` |

A skill is one record of collection `skill`, written only through these
routes: a push refuses it `reserved_collection`, a pull never returns it, and
sharing or locking one answers `400 reserved_collection`. Its files are
relative paths (no `..`, no leading `/`, unique ignoring case) with a
`SKILL.md` at the top, text only, at most 64 files and 512 KB in all; no file
mode is stored. A slug is unique among an owner's live skills (`409
slug_taken`), checked in the store's own transaction, and an owner holds at
most 200 (`409 too_many_skills`). A personal owner answers `400
not_shared_owner`. A policy whose `collections_allowed` leaves out `skill`
refuses publishing and updating, and reading to everyone but the owner's
writers, who can still remove what is there.

### Locked records

| Route | Does |
| --- | --- |
| `POST /v1/owners/{owner_id}/records/{collection}/{record_id}/lock` | Lock a live record in an organization's own owner, by its org owner or an org admin |
| `POST /v1/owners/{owner_id}/records/{collection}/{record_id}/unlock` | Unlock it |

A team or personal owner answers `403 lock_org_only`; a member who can read it
`403 role_required`; anyone else, or a missing or deleted record, 404. A change
bumps the record's `rev` and `seq`, so the next pull carries `locked`, and
writes one `record.lock` or `record.unlock` row in the same Durable Object
transaction. Setting the state it already has writes nothing. A push over a
locked record is refused `locked` for everyone, org admins included, until it
is unlocked; a push cannot set or clear the flag.

### Audit log

`audit_events` is append only: D1 triggers refuse an update or a delete, and
no code issues one (a test greps `src/` for it). Rows hold ids, kinds, keys,
and the before and after values of policy and roles, never a record payload.

| Route | Does |
| --- | --- |
| `GET /v1/organizations/{org_id}/audit?after=&actor=&action=&from=&to=&limit=` | One page, newest first (`at`, then `id`), `limit` 1 to 200 (default 50), `next_after` an opaque cursor or `null`. `from` is inclusive, `to` exclusive |
| `GET /v1/organizations/{org_id}/audit/export?format=jsonl\|csv` | Every matching row, newest first, streamed from D1 a page at a time. CSV is RFC 4180 quoted, and a cell starting with `=`, `+`, `-` or `@` gets a leading `'`. The export writes its own `audit.export` row first |

Both answer the org owner and org admins; anyone else, a team admin or a
member included, gets 404.

Every action a row may carry, from `AUDIT_ACTIONS` in `src/audit.ts` (a test
fails when code writes one that is not here):

| Action | Written when |
| --- | --- |
| `organization.create`, `organization.rename` | An organization is created or renamed |
| `team.create`, `team.rename`, `team.update`, `team.delete`, `team.archive` | A team is made, renamed, has its sharing rule changed, is deleted, or its directory group is deleted |
| `team.cloud_change` | A team's own choices for cloud projects change: what they were and are |
| `membership.add`, `membership.remove`, `membership.role_change`, `membership.leave` | Someone joins, is removed, changes role, or leaves |
| `invitation.create`, `invitation.resend`, `invitation.revoke` | Someone is invited, an invitation is sent again, or one is cancelled |
| `records.push`, `record.share` | Records change in an owner inside an organization, or a personal record is shared with a team |
| `record.lock`, `record.unlock` | An organization rule is locked or unlocked |
| `device.revoke`, `owner.delete` | A managed person is offboarded: their devices and own cloud copy |
| `person.manage`, `person.offboard` | The company's directory or SSO starts managing someone, or offboards them |
| `directory.event` | A WorkOS event was applied (one per event id) |
| `admin_portal.link` | An admin opened a WorkOS Admin Portal link |
| `policy.update`, `policy.remove_records` | The organization's policy changed, or an admin removed records it forbids |
| `policy.telemetry_changed` | The organization's agent telemetry keys, or one team's ceiling (`team_owner_id`), changed; before and after |
| `ingest_key.create`, `ingest_key.revoke` | An admin created or revoked an OpenTelemetry ingest key: its label, identity and repository, never its secret |
| `audit.export` | Someone exported the log |
| `artifact.create`, `artifact.publish` | A page became an artifact, or a new version became current |
| `artifact.version_restore`, `artifact.version_delete` | An older version was made current again, or a historical version was deleted |
| `artifact.share`, `artifact.unshare`, `artifact.role_change` | A grant was added, removed, or changed role; before and after |
| `artifact.invite_create`, `artifact.invite_accept`, `artifact.invite_revoke` | An outside email was invited to one artifact, accepted, or had its invite cancelled |
| `artifact.link_create`, `artifact.link_reset`, `artifact.link_disable` | The public link was turned on, given a new token, or turned off |
| `artifact.unpublish`, `artifact.delete`, `artifact.expire` | An artifact's link was taken down, the artifact was deleted, or retention expired it |
| `artifact.takedown`, `artifact.takedown_clear` | An organization admin took an artifact down with a reason, or cleared it |
| `artifact.access_request`, `artifact.access_deny` | A colleague asked the owner for access, or the owner denied it (approving writes `artifact.share`) |
| `theme.approve`, `theme.reject`, `theme.remove`, `theme.restore` | An admin decided about a theme on a team's or organization's list, or the operator (no actor, no organization) about one on the public list |
| `artifact.transfer` | Offboarding moved a managed person's shared artifact to a team or the organization |
| `artifact.token_mint`, `artifact.token_revoke` | A scoped page token for a cloud agent was minted or revoked |
| `artifact.report` | Someone reported a public artifact |
| `seat.create`, `seat.end`, `seat.change` | An admin opened, ended or changed a seat in the seat ledger; the seat's person, harness, plan, price and dates (a change holds the ended seat and its successor) |
| `seat.import` | An admin imported a seat CSV; the count and the new seat ids |
| `budget.create`, `budget.update`, `budget.archive` | A runner set, changed or archived a budget; the budget id, target, monthly amount, thresholds and channel kinds, never a channel URL or signing secret |
| `decision.request`, `decision.withdraw` | A member asked for a new seat, a plan change or a cancel, or took the request back; the decision id, kind, harness, seat and plan, never the reason they typed |
| `decision.approve`, `decision.hold`, `decision.dismiss` | An admin decided a queue item; the decision, the comment, and for an approval the seat it ended and the seat it opened |
| `decision.run`, `decision.settings` | An admin applied a rules run, or the nightly run applied one with no actor (`nightly`, `scheduled_at`): how many items it created, updated and expired, and its skip counts. Or an admin changed the rules' settings |
| `insight.generate` | Someone stored an insight report: the insight id, scope, period, harness and model, never the report's text |
| `insight.settings` | An org admin changed the digest channels: their kinds, never a URL or signing secret |
| `finding.acknowledge`, `finding.reopen` | An admin acknowledged a "Needs attention" finding, or opened it again: its id, rule, person and harness |
| `finding.settings` | An org admin changed the "Needs attention" rules: the fields changed and every setting after |
| `skill.publish`, `skill.update`, `skill.remove` | A member published a shared skill to a team or the organization, its author or an admin changed it, or one of them removed it: the skill id, slug, version, file count and size, never a file's text |
| `playbook.create`, `playbook.propose` | An admin wrote a playbook by hand, or a member proposed one: its id, kind, source, target, whether Required, and `via` (`web` or `chat`), never its text |
| `playbook.keep`, `playbook.flag` | An admin kept a flagged playbook live; the store's daily measurement flagged one (no actor), with the reason (`hurt` or `unused`) and its verdict |
| `playbook.publish`, `playbook.dismiss`, `playbook.withdraw`, `playbook.retire` | An admin of the target published (with which fields they edited), dismissed or retired a playbook, or its author withdrew their proposal: the same fields. Publishing a rule also leaves the owner store's `records.push` and, when Required, `record.lock` |
| `telemetry.content_viewed` | Someone opened the text of one agent event (a prompt, reply or tool output); the target is the person whose work it is, the detail the session, event and kind |
| `telemetry.content_searched` | Someone searched prompt text; the words, how many prompts matched, and the days searched |
| `telemetry.exported` | An org owner exported agent data: which data (`events` or `rollups`), the days, the kinds, and whether text was included. Written before the first byte |
| `telemetry.person_deleted` | An org owner, or the person themself when `telemetry_self_delete` allows, deleted one person's agent data: the person, `scope` (`content` for their own, `all` for an owner's), how many events and bodies went, and whether it was their own. Written by the store with the deletion's last batch, with the actor's person and device |
| `telemetry.retention_run` | The daily retention run removed events past the organization's window, with no actor: the window, the cutoff, how many events and bodies went. One row per finished run that removed anything |
| `telemetry.erased` | An org owner erased all of the organization's agent data, or the retention run erased a deleted organization's (`organization_deleted`, no actor): how many events went. Written by the store in the same step as the erase |

## Artifacts (shared pages)

Slices A1 (sync), A2 (publish and versions) and A3 (sharing) are live; the
web viewer is not, so invite and public links resolve only once A4 ships. The
design, decisions, role matrix and every route are in
[`docs/artifacts.md`](../docs/artifacts.md#cloud-routes-added-by-a3). Live
editing (A7) and comments with agent replies (A8) add `GET /v1/pages/:id/ws`
and the comment and dispatch routes listed in
[`docs/artifacts.md`](../docs/artifacts.md#cloud-routes-added-by-a7-and-a8).

Page rooms sync Yjs updates per page and compact into R2 snapshots under
`pages/<page_id>/`. Images are presigned R2 PUTs checked at `:commit`.
Versions are canonical JSON bundles at
`artifacts/<artifact_id>/versions/<sha256>.json`.

Prerequisites per environment:

- The R2 bucket `bridge-pages-<env>` (`PAGES_BUCKET`, named again in
  `PAGES_BUCKET_NAME` for presigning). **Create `bridge-pages-production`
  before the first production deploy**; staging's bucket exists.
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` as secrets for
  image upload. Unset, presign answers `503 assets_unavailable`: text still
  syncs and publishes, images stay on the Mac that made them.
- `PAGES_ORIGIN` names the public pages host that artifact URLs point at.
- `ARTIFACT_TOKEN_KEY` (and `ARTIFACT_TOKEN_KEY_PREV` while rotating), a
  base64 32-byte AES key, as a secret. It seals public link tokens so the
  owner can copy them again; invite tokens are stored only hashed. Unset,
  creating or resetting a link answers `503 artifacts_unavailable`.

`migrations/0002_artifacts.sql` adds the directory rows (`cloud_pages`,
`artifacts`, `artifact_grants`, `artifact_email_invites`,
`artifact_access_requests`, `owner_assets`, `artifact_assets`,
`owner_quotas`, `owner_usage`, `r2_gc_queue`, `artifact_reports`) and two
revocation counters, `organizations.policy_epoch` and `persons.authz_epoch`.
D1 never holds page content. `src/page-room.ts` (`PageRoom`, one per shared
page) and `src/owner-catalog.ts` (`OwnerCatalog`, one change feed per owner)
export their pinned `SCHEMA` and are bound by the wrangler `v4` migration. `src/artifact-ids.ts` makes and checks the prefixed ids.
`migrations/0003_artifact_sharing.sql` adds `persons.verified_email` and the
indexes the share rate limits read. `src/artifact-share.ts` holds the sharing
routes (the all-or-nothing `POST /v1/artifacts/:id/share`, grants, invites,
links, access requests).

## Agent telemetry store

Each organization's agent telemetry (#1424) lives in its own SQLite-backed
Durable Object, `OrgTelemetry` (binding `ORG_TELEMETRY`, `idFromName(org_id)`,
`src/org-telemetry.ts`). No query, job or agent reaches two organizations
through one object, and deleting an organization's telemetry is deleting one
object and one R2 prefix. It is one-way: nothing in it is ever synced back to
a device, and it is never an owner's records.

**Ingest.** `POST /v1/telemetry:ingest` takes `{schema: 1, events}`: 1 to 500
events of event contract v1, at most 1 MiB, from a registered device. The
person comes from the token, the organization (`persons.managed_org_id`, which
they must still be a member of), their teams and the teams those sit in from
the directory, and the device from `x-bridge-device`; `person_id`, `org_id`
and unknown keys in an event are not stored. Every field above the person's
effective level, or outside the repository scope at Activity and above, is
dropped before the store sees it: tool, approval and pull request details and
why a turn failed need Activity, a prompt's text needs Prompts, a reply's or tool output's text
needs Transcripts. The event itself always stays. Times must be real
calendar moments (no `2026-02-31`, no hour `24`), ids and repository sides
are never `.` or `..`, every count is a whole number up to 10^12, and short
text fields are printable and not blank.

| Answer | When |
| --- | --- |
| `202 {accepted, duplicates, dropped_fields, expired}` | Stored. An `event_id` already stored is a duplicate whatever its body, and changes nothing. An event already older than the organization's `telemetry_retention_days` is not kept and counts in `expired` |
| `400 bad_request` | The batch is out of shape; `detail` names the first field. Or more than 64 texts over 2 KB survived the filter: split the batch. Nothing is stored |
| `403 not_managed` | No live organization manages the caller, or they left it |
| `409 telemetry_off` | The caller's effective level is Off: the device stops sending |
| `503 telemetry_content_unavailable` | A body over 2 KB survived the filter and `TELEMETRY_CONTENT_KEY` is not set. Nothing is stored; the device retries later |
| `503 telemetry_busy` + `Retry-After` | The organization's store has more events waiting than it can take before the Mac's 30 s timeout (10,000). Nothing is stored; the device sends the same batch after `Retry-After` seconds (5 to 60) |
| `503 telemetry_busy` + `Retry-After: 5` | Cloudflare turned the call to the store away because its queue was too long ("Durable Object is overloaded"). Same handling. OTLP ingest answers the same. Any other route, and any route when D1 is overloaded ("D1 DB is overloaded"), answers `503 busy` + `Retry-After: 5` instead of `500 internal` |

**Store.** Tables `events`, `rollup_daily`, `rollup_team_daily`,
`rollup_hourly`, `rollup_hourly_presence`, `rollup_tool_daily`,
`rollup_outcome_daily`, `rollup_quota_daily`, `quota_cap_hits`, `quota_latest` and `sessions`
(`SCHEMA`, additive only, pinned by a test), and `seats`, the seat ledger (below). `rollup_hourly` (#1429) and the
three tables the People screens read (#1430: tool calls per day, the highest
plan reading per day and window, and each 5-hour window that ran out) came
later: a store from before them adds its events up into them once, in one
transaction, when it next starts. Rollups move in the same transaction as the events
they come from and always equal a recount of `events`. A sum nobody reported
stays `null` (unknown), never `0`. Reads add up with `TOTAL()`, so a sum past
the 64-bit integer range reads as a large number instead of failing. A tool
call counts in a session only when its details survived the filter.

**Long bodies.** Text over 2 KB goes to R2 (`TELEMETRY_CONTENT`) at
`org/<org_id>/<yyyy-mm>/<event_id>`, encrypted with AES-256-GCM under the
organization's own data key, with the object key as additional data. The data
key is stored in the organization's object, wrapped by the Worker secret
`TELEMETRY_CONTENT_KEY`, so deleting it leaves every body of that organization
unreadable before the objects are gone; reading never makes a new key, and a
missing or wrong secret reads as no text. A batch writes at most 8 bodies at
a time. Only `sessions/{session_id}/text` and `search` return text, and each
answer writes its audit row before the text leaves.

Prompt text is also indexed for search in the organization's object
(`events_fts`, FTS5), in the same transaction that stores the prompt. Long
prompts are indexed as well, so their words live in the object as well as in
R2; deleting an organization's telemetry (#1436) deletes the index with the
object. Prompts stored before the index existed are indexed at the first
search.

**Reads.** `GET /v1/organizations/{org_id}/telemetry/...` returns aggregates
to a registered device, never a range of events; the one exception is one
session's timeline, a page at a time. `from` and `to` are inclusive UTC
days (`YYYY-MM-DD` from 1970-01-01; by default the 30 days ending today; at
most 366). Person and session ids in the path are percent-decoded. Lists take `limit` (1 to 200,
default 50) and the opaque `cursor` from the previous page's `next_cursor`.
People, teams and repositories are listed by id or name, never ranked. A
session id two people hold needs `?person_id=`.

**Who reads what** (#1428) is one function, `telemetryAccess`, applied in
each store query, never after:

| Caller | Sees | Content |
| --- | --- | --- |
| Org owner or org admin | The whole organization | Yes |
| Team admin | People in their teams and every team inside them, and themselves; those teams | When `telemetry_content_readers` is `org_and_team_admins` |
| Member the organization manages | Themselves. `overview` adds up their own teams' people (`team_totals`) or the organization (`org_totals`); `teams` lists their own teams unless visibility is `own` | Their own |
| Guest, another organization's person | Nothing: 404, as for an unknown organization | |

Someone out of the caller's scope is a 404 on `people/{person_id}` and is left
out of every list. `has_text` is absent from a session row whose content the
caller may not read, and from every row below Prompts. Lowering the level
hides stored text from every read without deleting it. Team membership is today's directory, so a team admin sees
the history of whoever is in their teams now. When a directory read fails, the
caller sees only themselves once eligible, otherwise nothing.

| Path | Returns |
| --- | --- |
| `access` | The caller's `scope` (`"org"`, `{ "teams": [...] }` or `"self"`), `content`, `totals`, `self_id` and the organization's `level`, for the console's nav |
| `overview` | The Overview screen's numbers (#1429), below |
| `people` | The People list (#1430), below |
| `people/{person_id}` | That person's `totals`, `by_day`, `by_harness`, latest plan reading per harness and window (`quota`), and the person page's `level`, `kpis` (with `ledgers`), `trend` (per day and harness), `models`, `tools` (calls, failures and timed duration per kind, server and name; empty below Activity) and `pressure` (7-day peak per day, 5-hour windows that ran out, `null` when no reading arrived) |
| `sessions` | Sessions started in the range (#1432). Narrow with `person_id`, `team` (that team and every team inside it, within the caller's scope), `harness`, `repo` (`owner/name`, any case), `called_model=1` (sessions with a turn) and `text=1` (sessions with text the caller may read). `sort` is `started` (default), `cost` or `duration`, always largest first; an unknown cost or a session that never ended sorts last. Each row has the person's `name`, `email`, `teams` and `duration_ms` (null until it ends) |
| `sessions/{session_id}` | One session's counts, its person and the organization's `level` |
| `sessions/{session_id}/events` | The session's timeline (#1432), in time order: `limit` 1 to 1000 (default 500) and `cursor`. What it holds follows the organization's level now: session and turn events at Usage; tool, approval, pull request and failed turn events from Activity; `prompt` from Prompts and `reply` and `tool.io` at Transcripts, only to a caller who may read that person's content (`content`). A text event says `has_text`; the text itself is never here |
| `sessions/{session_id}/text?event_id=` | One event's text, `Cache-Control: no-store`. A 404 unless the caller may read the person's content and the level allows the kind now (prompt 3, reply and tool output 4). Writes one `telemetry.content_viewed` row first |
| `search?q=` | Prompts whose text has every word of `q` (1 to 200 characters; each word is quoted, so FTS syntax is only text), newest first, `from`/`to`/`limit`/`cursor` as for lists, `Cache-Control: no-store`. A 404 below Prompts. Searches only people whose content the caller may read; each query, every page included, writes one `telemetry.content_searched` row. Each result has the event, session, person and a `snippet` as `[{text, match}]` |
| `teams` | One row per team; a team counts everyone in it and in the teams inside it |
| `repositories` | One row per repository; work with no repository is `repo: null` |
| `team-usage`, `team-usage/{team_id}` | Team usage (#1433), below. Org owners, org admins and team admins, and a member for their own teams once totals are shared; a 404 for anyone else |
| `repository-usage`, `repository-usage/{owner}/{name}` | Repositories (#1433), below. Anyone whose telemetry the organization records or who runs it; a 404 for anyone else |

**`overview`** takes `from`, `to`, `team` (that team and every team inside
it, by today's directory), `harness` and `tz` (an IANA zone for the heatmap,
default UTC) and returns:

| Field | What |
| --- | --- |
| `level` | The organization's capture level, so an empty page can say why |
| `totals`, `by_day`, `by_harness`, `by_billing_mode`, `people_reporting` | As before, under the filters |
| `kpis` | `active_people` (a session in the range), `sessions`, `tokens`, `billed_microusd`, `api_equivalent_microusd`, `unpriced_turns`, and `ledgers` (below) |
| `trend` | Per UTC day and harness: `sessions`, `tokens`, `billed_microusd`, `api_equivalent_microusd` |
| `heatmap` | Cells by weekday (Monday 0) and hour in `tz` with `sessions`, `active_minutes`, `tokens`, and the top three people of each (`top`) for callers who see names. A UTC hour lands on the local hour its first minute falls in |
| `pressure` | People whose 7-day plan window peaked at 90% or more, or whose 5-hour window ran out, in the range; `not_measured` lists harnesses with usage and no plan reading ever |
| `coverage` | Managed people, `signed_in` (a device not revoked), `reporting` (data in the 14 days up to `to`), `never_reported`, and each person's flags |
| `top` | Ten people, teams, repositories and models for each of `sessions`, `tokens`, `billed`, `api_equivalent` |
| `names` | `people` (name, email) and `teams` (name) for every id above |

**Two cost ledgers (#1540).** `kpis.ledgers` on the overview and on a
person page splits cost by where the agent ran. Turns run in Bridge send
their own cost; turns from Claude Code or Codex run in a terminal, which
Bridge reads from their transcripts (`origin: "import"`), are priced on the
Mac at the bundled list price, never at a person's own rates.

| Field | What |
| --- | --- |
| `bridge_microusd` | Agents run in Bridge: `all_microusd` less `outside_microusd` |
| `all_microusd` | Every agent, run in Bridge or not, whatever its billing mode. Billed spend and API-equivalent value leave out transcript turns, whose billing mode is unknown |
| `outside_microusd` | Agents not run in Bridge, at list price |
| `outside_turns` | Turns not run in Bridge |

A figure is `null` when nothing in it was priced. A session row in
`sessions` carries `outside: true` when it came from a transcript, and the
console labels it "Not run in Bridge". Budgets are unchanged: they count
API-key spend, and a transcript does not say how its turns were billed.

**`people`** takes `from`, `to`, `team`, `limit`, `cursor`, `sort` and
`dir`. It lists every person the organization manages in the caller's scope,
whether or not they sent anything, with `name`, `email`, direct `teams`,
`signed_in`, `status`, `active_days`, `sessions` (only those that called a
model), `turns`, `top_model` and `by_harness` (tokens, billed,
API-equivalent, turns per billing mode, `peak_7d`, `five_hour_hits`).
`harnesses` says which harnesses appear anywhere in the list and whether any
row has API-key or subscription turns on them, so the console draws the same
columns on every page. `status` reads the 14 days up to `to`: `active` (a
session that called a model), `quiet` (data, but no such session),
`not_reporting` (nothing) or `never_reported`. `sort` is `active_days`
(default), `name`, `status`, `sessions`, `top_model`, or
`tokens|billed|api_equivalent|peak_7d|five_hour_hits:<harness>`; a figure nobody measured
sorts last and ties go by name. The cursor is an offset tied to its sort.

**`team-usage`** takes `from`, `to`, `attribution`, `limit` and `cursor`.
`attribution` is `recorded` (default: work counts for the teams the person
was in when it arrived, kept in `rollup_team_person_daily`) or `current`
(work counts for today's teams, for planning a reorg). Each team in the
caller's scope, parents before their children, has `name`, `parent_id`,
`members_now`, `people` (with usage), `active_people`, `sessions`, `turns`,
`tokens`, `billed_microusd`, `api_equivalent_microusd`, `harnesses`,
`pressure` (people whose 7-day peak reached 90% or who hit a 5-hour limit)
and `not_reporting` (managed members today with nothing in the 14 days up
to `to`). A parent counts its own and its child teams' people once each; a
person in two teams counts fully in each. For org owners and admins each
row adds `seats_microusd` (today's members' seats over the range, never
added to billed) and `organization` holds the whole organization once.
A member reads their own teams' rows once `telemetry_member_visibility`
shares totals, without `not_reporting` (a 404 before that).

**`team-usage/{team_id}`** takes the same keys and returns the team (`id`,
`name`, `parent` when in scope), `figures`, `children`, `trend` (per day and
harness), top `repositories`, and a page of `members`: people the caller may
name who are counted or in the team today, with `member_now`, figures,
`active_days`, `peak_7d` and `five_hour_hits`. `unlisted` counts people in
the figures whom a team admin may no longer name. A team out of scope is a
404.

**`repository-usage`** takes `from`, `to`, `sort` (`tokens` default,
`sessions`, `people`, `billed`, `api_equivalent`, `name`), `limit` and
`cursor`. Each repository someone the caller may count worked in has `people`,
`sessions`, `turns`, `unpriced_turns`, `tokens`, `billed_microusd`,
`api_equivalent_microusd`, `top_harness` and `top_model`; from Activity it
adds `tool_calls`, `tool_failures` and `prs` (distinct linked pull
requests). Work with no repository is left out. **`repository-usage/{owner}/{name}`**
(any case) returns `figures` (zeros when nobody in scope worked there),
`harnesses`, `trend`, a page of the `people` the caller may name, and
`unlisted`, how many more are in the figures. A path that is not
`owner/name` is a 404. A team admin counts their people and a member their own
work, and both count everyone in the totals the organization shares. They name
only who is in their scope.

**Billed** is API-key turns: per day, person, harness, model and repository,
the provider's reported cost when a turn reported one, else the list-price
estimate. **API-equivalent** is subscription turns the same way, estimate
first: what that usage would cost on an API key, not money spent. The two
are never added together. The seat ledger (#1431) adds plan prices to billed
when it lands. A member with `team_totals` or `org_totals` gets `totals`,
`kpis`, `trend` and the heatmap's cells; `pressure`, `top` and `coverage` are
`null` and `names` is empty.

**Size.** A SQLite-backed Durable Object holds at most 10 GB on Workers Paid
(1 GB on Free); past it, writes fail with `SQLITE_FULL` and reads keep
working ([limits](https://developers.cloudflare.com/durable-objects/platform/limits/)).
A busy Usage-level mix of turns and active minutes measures about 455 bytes
per event with every rollup and index (a test keeps it under 1 KiB). A heavy
person sends about 700 events a day (200 turns, 400 active minutes, tools),
about 320 KB, so one object holds about 31,000 person-days: about 175 such
people at the default 180-day retention, or about 43 at 730 days. An
organization larger than that needs the store sharded by year
(`idFromName(org_id + ":" + yyyy)`) and read by fanning in, or active minutes
kept in `rollup_hourly_presence` only. Decide with real numbers from staging.

**Before an environment's first deploy with this store** (once, by someone
with the Cloudflare account):

```bash
npx wrangler r2 bucket create bridge-telemetry-staging      # and bridge-telemetry-production
openssl rand -base64 32 | npx wrangler secret put TELEMETRY_CONTENT_KEY --env staging
```

The secret is 32 random bytes in base64. Changing it makes every existing data
key, and so every stored body, unreadable.

### OpenTelemetry ingest

Agent work that never ran through Bridge (a CI job, a machine without the
app) reaches the same store over OTLP/HTTP. Claude Code and Codex export
their own OpenTelemetry logs; the `actions/agent-usage` GitHub Action sends
one `bridge.agent_run` record per CI run. The console's Ingest keys screen
makes a key and shows the setup for both harnesses.

**Keys** (`ingest_keys`, D1). A token is `bik1.<key id>.<secret>`; only the
secret's SHA-256 is stored, compared in constant time, and the token is shown
once. A Worker instance remembers key ids it found revoked or unknown, so an exporter still sending with a revoked key costs one D1 read per instance, not one per request. At most 50 live keys per organization (409 `too_many_keys`). A key may
carry an `identity` (such as `ci:acme/web`): its events go to a service row
`svc:<hash>`, one per identity in the organization (the first 24 hex of the
SHA-256 of the organization id and the identity, so a key made to replace a
revoked one keeps its history), at the organization's level, listed as a service in People,
never managed and never in coverage or a team. Without one, each record's
`user.email` is matched to exactly one person the organization manages, and
their own effective level and teams apply. A record that matches nobody is
not stored and counts as unmatched on the key and in Overview's coverage
(org admins only). A key's `repo` is used when a record names none. A
request's addresses are looked up together, 500 per D1 query, and its
events go to the store 500 per call whoever they are about: a collector
batch naming a thousand people makes a handful of each, well under the
Worker's 1,000 D1 queries per request.

**Endpoint.** `application/x-protobuf` or `application/json`, gzip or not;
1 MB on the wire, 4 MB inflated, 2,000 records (413 past any). A bad key, a
revoked key or a deleted organization is 401 `unauthorized`; capture Off is
409 `telemetry_off`. Records map onto the event contract with
`origin: "otlp"`, so they count in the outside-Bridge ledger as imports do:
Claude Code `api_request`, `user_prompt`, `tool_result` and `tool_decision`,
and Codex `response.completed`, `user_prompt`, `tool_result` and
`tool_decision`. Cost is what the harness reported, else the list price from
`usage_rates.json` (the Mac's formula), else unknown. Claude Code does not
say whether a turn ran on a Claude plan or an API key, so a key carries
`claude_billing` (`subscription`, `api_key`, or `unknown` by default; the
console asks when making one), and Claude Code records take it as their
`billing_mode`: plan cost fills API-equivalent, API-key cost fills Billed.
Codex's comes from its `auth_mode`; the Action's run stays `unknown`, so it
counts only in Overview's outside-Bridge ledger. Event ids are derived
from the key and the record, so an exporter's retry stores each event once.
Exporters send no session start, so each session a request names gets one
`session.started` at its earliest event, as the Mac's importer sends; its id
comes from the key, the subject and the session, so later requests add none.
The bearer scheme is matched in any case.
The answer is the OTLP export response; `partialSuccess` counts what was not
stored and why (unknown event, no time, out of range, unmatched, expired,
capture off). Metrics are decoded and none are stored: Bridge reads usage
from logs.

### Seat ledger

Every paid agent seat in the organization (#1431): one row per person per
harness with plan, monthly price and who pays. It lives in the organization's
telemetry store (`seats`). A seat is never deleted: ending one sets
`ended_on`, the first day without it, so a seat is open on the days
`started_on <= day < ended_on`. At most one seat per person and harness is open
(a partial unique index), so a second one is `409 seat_open`. A change ends the
open seat on a day and opens its successor from that day, in one transaction.

Plans per harness are in `src/plans.ts`. Claude: `pro`, `max5x`, `max20x`,
`team_standard`, `team_premium`, `enterprise`. Codex: `chatgpt_plus`,
`chatgpt_pro`, `chatgpt_business`, `chatgpt_enterprise`. Every harness also
takes `other` with a `plan_label`. Billing sources: `org_admin_plan`,
`company_card`, `reimbursed`, `personal`, `other`. Prices are entered, not
built in: list prices change.

Only the org owner and org admins reach these; anyone else gets 404. Every
write is an audit row.

| Route | Does |
| --- | --- |
| `GET /v1/organizations/{org_id}/seats?status=open\|ended\|all&limit=&cursor=` | One page, newest start first, with each seat's person, `last_seen` and `flag` (open seats: `unconfirmed` when that person never used the harness, `stale` when not in the last 14 days). `summary` covers every open seat: `open`, `monthly_microusd`, `stale`, `unconfirmed` |
| `POST /v1/organizations/{org_id}/seats` | Opens a seat for a member: `person_id`, `harness`, `plan`, `plan_label`, `monthly_microusd` (0 to $10,000), `billing_source`, and optional `payment_ref`, `started_on` (default today), `approved_by`, `note` |
| `POST /v1/organizations/{org_id}/seats/{seat_id}:end` | `{ "ended_on"?: day }`, default today. An ended seat is `409 seat_ended` |
| `POST /v1/organizations/{org_id}/seats/{seat_id}:change` | `{ "on"?: day, plan, plan_label, monthly_microusd, billing_source, ... }`: ends the seat on `on` and opens its successor |
| `POST /v1/organizations/{org_id}/seats:import[?dry_run=1]` | A `text/csv` body with the header `email,harness,plan,monthly_usd,billing_source,payment_ref,started_on,approved_by,note` (an other plan is `other:Label`). Every row is checked. `dry_run=1` returns every row with its `errors`. Without it, one bad row is `400 invalid_rows` naming every bad row, and nothing is stored; a clean file opens every seat at once. At most 2,000 rows and 1 MB |
| `GET /v1/organizations/{org_id}/seats/detected` | Members whose latest plan reading names a plan and who have no open seat for that harness, with the plan it suggests and the price of the organization's latest seat on that plan |
| `GET /v1/organizations/{org_id}/seats/cost?from=&to=` | What seats cost over the range: each open day costs the monthly price over the days in its month, so a whole month costs the monthly price. In total, per harness, and per person and harness. An open seat counts up to today |

### Outcomes and seat ROI

What the agent work turned into (Team Dashboard 17), from the pull requests
Bridge links to sessions and the seats in the ledger. Lines of code, commits
and per-person figures are deliberately not reported.

| Route | Does |
| --- | --- |
| `GET /v1/organizations/{org_id}/outcomes?from=&to=` | For anyone whose telemetry the organization records or who runs it (a team admin counts their people, a member themselves, and both the totals shared with them; anyone else 404). Below Activity it answers `{ "state": "needs_activity", level, from, to }`. Otherwise `totals`, `by_team`, `by_repo` and `by_harness`, each with `prs`, `merged`, `closed`, `open`, `merge_rate`, `median_hours_to_merge`, `billed_per_merged_microusd`, `api_equivalent_per_merged_microusd`, `reviewed` and `findings_per_reviewed` |
| `GET /v1/organizations/{org_id}/seats/roi` | Org owners and admins, like the rest of the seat ledger. Each open seat's `verdict` over the last 30 days, its `reason`, `best_guess`, `suggested_plan`, `monthly_impact_microusd`, `api_equivalent_microusd`, `seat_cost_microusd` and `value_multiple`, with `totals` |

- **Which pull requests.** A pull request (`repo#number`, any case) counts
  in the range its first `pr.linked` event falls in. It is merged when any
  event saw it merged, else closed, else open.
- **Time to merge** runs from the earliest start of the sessions linked to
  it to the first event that saw it merged, never below 0. That is when Bridge
  saw the merge, not GitHub's merge time.
- **Cost per merged PR** is the turn cost of the sessions linked to merged
  pull requests, each session once, over the merged count: billed from
  `api_key` turns, API-equivalent from `subscription` turns, never added.
  It reads `turn.usage` events, so retention bounds how far back it reaches.
- **Findings.** `pr.findings` on a `pr.linked` event is the number of
  distinct findings, none dropped, of the Bridge reviews that finished on it
  (0 to 10,000). It is absent when no review finished, so "not reviewed" never
  reads as "no findings". `findings_per_reviewed` averages each reviewed pull
  request's latest count.
- **Deploy order.** Ingest refuses an unknown `pr` key with a 400 for the
  whole batch, so this Worker must be live before Macs that send
  `pr.findings`.
- **Verdicts** come from the plan decision rules and settings over the same
  facts as the nightly run. `thin_data` comes first: Bridge never saw the
  harness used on the seat, nobody's data for it arrived in the last 7 days,
  or the seat has fewer than 30 days of data, counted from the later of its
  start and the first day Bridge saw it used. A thin seat still carries the
  rules' `best_guess`. Otherwise `barely_used` (the cancel rule), `needs_more`
  (upgrade with a plan up), `at_limit` (upgrade on the top plan),
  `could_downgrade`, or `right_sized`.
- **Monthly impact** follows the best guess: the suggested plan's latest
  price minus this seat's for `needs_more` and `could_downgrade` (null when
  unknown), minus the monthly price for `barely_used`, null otherwise.
- **Value multiple** is the person's API-equivalent on the harness in the
  window over what the seat cost in it, to one decimal; null for a free seat
  or no priced use. It is list-price use, never a saving.

### Budgets and spend alerts

A monthly dollar budget on the organization, a team or a person (#1434), with
alerts when spend crosses its thresholds (default 50%, 80% and 100%; at most
five, 1 to 200). Months are UTC. Spend is billed spend only: each `api_key`
turn's reported cost, else its estimate, added up per turn in `rollup_daily`
(`cost_microusd`), plus the seat ledger's seats for the days they were open. Subscription usage never counts, and unpriced turns are counted apart.
The forecast is spend so far, plus the last seven days' `api_key` spend per day
for each day left, plus the rest of the month for seats open today.

Budgets live in the organization's telemetry store (`budgets`,
`budget_alerts`, `budget_deliveries`). The store's alarm checks every active
budget each hour. A new or changed budget is checked within a minute: that
deadline is kept until a run starts, so a change made during a run still
gets its own check. Every newly crossed threshold is recorded once per
budget and month; only the highest of them is sent. The first run in a new
month, or a store's first run, first judges the month before through its
last day, so spend in its final hour still alerts, even on a budget made
that hour. Raising the amount re-arms the thresholds it moves above; such a
threshold says `sent` again only once its new alert is delivered. Each channel gets one delivery,
retried after 1 minute, then 4, 16 and so on (at most 6 hours apart, 6
attempts). Each delivery is checked and claimed just before it is sent, so
archiving a budget or removing a channel stops every one not yet sent. The
last failure shows on the budget until a later delivery succeeds.

Channels: a Slack incoming webhook (`https://hooks.slack.com/...`), a webhook
(`https://` only), or email to up to ten members chosen by id. Webhook bodies
are signed: `Bridge-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of
"<t>.<body>">` with the channel's `whsec_` secret, and `Bridge-Event:
budget.threshold_crossed`. The secret is shown once, when the channel is
created. URLs and secrets are sealed with the organization's secrets key,
which `TELEMETRY_CONTENT_KEY` wraps; without it a budget with a Slack or
webhook channel is `503 budget_secrets_unavailable`. Email needs the `EMAIL`
binding (Cloudflare Email Service, `"send_email": [{ "name": "EMAIL" }]`) and
`BUDGET_EMAIL_FROM` on an onboarded domain; without them an email alert fails
with "Email is not set up".

Org owners and admins manage every budget; a team admin manages budgets on
people in their teams and reads their teams' budgets. Anyone else gets 404.
Every write is an audit row, never with a URL or secret.

| Route | Does |
| --- | --- |
| `GET /v1/organizations/{org_id}/budgets` | This month's active budgets the caller may read, each with spend, percent, forecast, the thresholds reached (`fired`) and those whose current crossing had an alert delivered (`sent`), daily spend, channels (a URL hint only) and `can_edit`, plus the people and teams the caller may target. Anyone the organization manages also reads the budgets that cover them, as far as totals are shared: their own, those of each team they are in or inside of, and the organization's. Without the target in scope, a budget has no channels, failures, author or split of the spend, and a write is a 404 |
| `POST /v1/organizations/{org_id}/budgets` | `target_kind` (`org`, `team`, `person`), `target_id`, `month_microusd`, optional `thresholds` and `channels`. A second active budget on a target is `409 budget_exists`; a team admin targeting the org or a team is `403 budget_target_forbidden`. Returns the budget and each new webhook's `signing_secrets` once |
| `PATCH /v1/organizations/{org_id}/budgets/{budget_id}` | Changes the amount, thresholds or channels. A channel sent back as `{ "channel_id" }` keeps its URL and secret |
| `POST /v1/organizations/{org_id}/budgets/{budget_id}:archive` | Stops the budget; its pending deliveries are dropped |
| `GET /v1/me/telemetry/budget` | The caller's Mac: the active budgets covering them this month, most used first, with `state` `ok`, `warning` (80%) or `over` (100%) and a whole `percent` capped at 4294967295. Their own budget always; their teams' and the organization's only as the member visibility setting shows those totals. Nothing while capture is off |

### Plan decision queue and seat requests

Suggestions to move a seat up, down or out (#1435), and members' own seat
requests, in one queue for admins to approve, hold or dismiss. It lives in the
organization's telemetry store (`decisions`). Kinds: `upgrade`, `downgrade`,
`cancel`, `budget_warning` (from the rules) and `new_seat`, `change`, `cancel`
(requests). Statuses: `pending`, `held`, `approved`, `dismissed`, `withdrawn`,
`expired`.

The rules (`src/decision-rules.ts`) run over every open seat each night at
04:00 in the organization's time zone, and on demand. A seat is skipped when
its person was never seen on that harness (`not_seen`), when nobody in the
organization used that harness in the last 7 days (`stalled`), or when it
started or was decided in the last 30 days (`cooldown`). Otherwise:

- `cancel`: no sessions and no active days in 30 days, or fewer than 4 active
  days in each of the last two 30-day windows.
- `upgrade`: on at least 15 active days in 30, the weekly limit reached 90%
  in 3 of the last 4 weeks, or the 5-hour limit was hit 6 times in 30 days.
  It names the next plan up when there is one.
- `downgrade`: a seat of at least $100 a month with a plan below it, no
  5-hour limit hits in 30 days, and a weekly peak that, scaled onto the plan
  below (`PLAN_RATIOS` in `src/plans.ts`), stays under 80% in each of the last
  two 30-day windows.
- `budget_warning`: open seats cost at least 80% of the organization's
  monthly budget.

Rate-limit days are not in any event the Mac sends yet, so they never
trigger an upgrade and never block a downgrade. Every threshold above is a
setting. A run updates its own pending items, leaves held ones, and expires
pending rule items it no longer proposes; requests survive every run.
Approving a change or upgrade ends the seat and opens its successor in one
transaction, on the plan and price given, else the one proposed at the
organization's latest price on it, with the old seat's payer. A plan other
than the proposal's takes its own latest price, or needs one. Nothing opens a
seat for someone who has left; ending their seat still works. A store whose
seats predate the queue sets its nightly run when it starts or its alarm
runs, and the nightly run never delays a new budget's first check. The
nightly run's audit row is stored with the run it describes and sent to D1
after; one D1 refuses waits in the store and is retried every 30 seconds
until D1 takes it, once. A failed run logs only `{"event":"decisions","code":
"run_failed"}`; a refused audit row, from any of the store's jobs, logs only
`{"event":"org_store","code":"audit_failed"}`.

Org owners and admins reach the queue; anyone else gets 404. Every member may
request and withdraw their own. Every write is an audit row. In the console,
Plan decisions (after Seats) holds the queue, the last run with its skips,
"Check now" (a dry run, then "Run rules") and the settings; My usage has
"Seat requests" for everyone, whether or not the organization records their
agent work.

| Route | Does |
| --- | --- |
| `GET /v1/organizations/{org_id}/decisions?status=open\|history` | Open items oldest first, or the last 200 decided ones; each with its seat as it is now, the people named, and the last applied run's report |
| `POST /v1/organizations/{org_id}/decisions:run[?dry_run=1]` | Runs the rules now. `dry_run=1` returns the report (seats judged, what it would create, update and expire, skips by reason) and writes nothing |
| `GET`, `PUT /v1/organizations/{org_id}/decisions/settings` | The rules' settings; `PUT` takes any of them and a bad value is 400 naming the field |
| `POST /v1/organizations/{org_id}/decisions/{decision_id}:approve` | `{ "on"?: day, plan?, plan_label?, monthly_microusd?, billing_source?, payment_ref?, note?, comment? }`. A new seat needs a price and a payer. A plan other than the proposal's with no price takes that plan's latest seat price, else `400 body.monthly_microusd`. `409 decision_closed`, `seat_open`, `seat_ended`, or `person_left` when a new seat or a change would open a seat for someone who has left the organization |
| `POST /v1/organizations/{org_id}/decisions/{decision_id}:hold` | `pending` to `held` |
| `POST /v1/organizations/{org_id}/decisions/{decision_id}:dismiss` | `{ "comment"? }`: `pending` or `held` to `dismissed` |
| `GET /v1/organizations/{org_id}/decisions/mine` | The caller's open seats, their requests newest first (every open one and the 50 newest closed), and the plans per harness |
| `POST /v1/organizations/{org_id}/decisions/requests` | `{ kind: "new_seat", harness, plan, plan_label? }`, `{ kind: "change", seat_id, plan }` or `{ kind: "cancel", seat_id }`, with a `reason` (1 to 500 characters). `409 decision_pending` while they have another open request for that harness, `409 seat_open` for a new seat beside an open one; someone else's seat is 404 |
| `POST /v1/organizations/{org_id}/decisions/{decision_id}:withdraw` | The caller's own open request to `withdrawn`; anyone else's is 404 |

### Retention, export and deletion

Recorded telemetry is kept for the organization's `telemetry_retention_days`
(30 to 730, default 180). Nothing is deleted for retention until the
`TELEMETRY_RETENTION` var is `on`; it is unset in staging and production, so
a due run deletes nothing and waits a day. Turn
it on per environment with `wrangler deploy --var TELEMETRY_RETENTION:on` or
in `wrangler.jsonc`, after checking a staging run.

Each org store that holds events runs retention
once a day at 03:00 UTC, between ingests: it reads the window from the organization's policy
in D1 and deletes every event recorded before now minus that many days, 500
at a time, with its R2 body and its prompt search row, and clears a
session's `has_text` once none of its text is left. Rollups, session
summaries, plan readings, seats, budgets and decisions stay, so the
dashboard's totals never change; text never outlives the window. A body is
deleted before its row, so a failed R2 delete leaves the row for a retry ten
minutes on. A run with more left goes on a minute later; one that cannot
read the policy deletes nothing and waits for the next day. A finished run
that deleted anything writes one `telemetry.retention_run` row, with no
actor, through the store's audit outbox. A deleted organization's run erases
its telemetry, as below, with a `telemetry.erased` row marked
`organization_deleted`. Its logs are only
`{"event":"retention","code":...}` with `policy_unavailable`,
`bodies_failed` or `run_failed`.

An hourly cron (`0 * * * *`) wakes each organization's store once a day, in
the UTC hour its id hashes to, so a store no request has opened since a
deploy still sets its run and alarm; a store never used writes nothing. A
failed wake logs only `{"event":"telemetry_wake","code":"wake_failed"}`.

An org owner can also export it, delete one person's, or erase it all; an
org admin cannot, and gets 404 like anyone outside. Each is one audit row,
and an export's is written before its first byte.
In the console, Policy holds the self-delete toggle and, for org owners, a
Data card with Export and "Erase all agent data" (type the organization's
name). An org owner deletes a person's from their page with "Delete agent
data"; My usage shows "Delete my agent data" to an org owner, and to anyone
when `telemetry_self_delete` is on.

A person's own deletion (`scope: "content"`) removes their events, R2 bodies,
search rows and session summaries. Their daily totals, seats, budgets and
channels stay under their id, so budgets and plan decisions still add up.

An org owner's deletion (`scope: "all"`) also removes every rollup and
summary row of theirs, and sets each team total to what the others left; a
team with no one left loses its rows. Their seats and plan decisions keep
their amounts and history under one tombstone id, `deleted_<hex>`, which the
console shows as "Deleted person"; an open seat stays open. A budget on them
is archived under that id with its alert payloads cleared, they leave every
email channel, and the last decisions run names the tombstone instead. Their
own insight reports go, and every `Person N` label that stood for them in a
kept report or an unused context stands for no one.

Either deletes up to 5,000 events per call and answers `pending: true` when
more are left; the store's alarm deletes the rest every few seconds, between
ingests. The audit row is written with the last batch, so no deletion
finishes without one. Asking again deletes nothing and answers zeros. A
failed R2 delete logs only `{"event":"person_delete","code":"bodies_failed"}`
and is retried ten minutes on.

Erasing deletes the organization's content key first, so no body opens again
even before R2 is swept, then every event, search row, rollup and summary,
the last decisions run and any deletion under way, in one transaction with
its audit row, and every insight report, context and digest delivery with it.
Seats, budgets, decisions and the policy stay. The store then
deletes the bodies 1000 keys at a time, a few pages now and the rest from the
alarm, keeping any a new event points to; a failure logs only
`{"event":"erase","code":"bodies_failed"}` and is retried ten minutes on.

An export is refused with 400 (`query.from`) before its audit row when the
range holds more than 200,000 events, 100,000 with text, or 400,000 rollup
rows. Text comes only for the kinds the organization's current level shows
(prompts from Prompts, replies and tool output from Transcripts), whatever
was recorded under an earlier level. Pages are 1,000 events, 250 with text
and at most 4 MB of it, or 2,000 rollup rows. A CSV cell a spreadsheet would
run as a formula starts with `'`. Answers carry `x-content-type-options:
nosniff`. The console writes the file to disk as it arrives where the
browser can (`showSaveFilePicker`), else saves it whole.

| Route | Does |
| --- | --- |
| `GET /v1/organizations/{org_id}/telemetry/export?data=events\|rollups` | `from`, `to` (days, at most 400, the last 30 by default). `events`: JSON lines in time order, with `kinds` (comma separated) and `text=true` to add each event's text the current level shows (`text_unavailable` when its body no longer opens). `rollups`: CSV of the daily rollups. Streamed page by page as `bridge-telemetry-<data>-<from>-<to>.<jsonl\|csv>`. Audit `telemetry.exported` |
| `DELETE /v1/organizations/{org_id}/telemetry/people/{person_id}` | `200 {deleted: {events, bodies, rollup_rows}, tombstone, scope, pending}`, `tombstone` null when nothing was renamed. The org owner (`all`), or the person themself when `telemetry_self_delete` is on (`content`). Audit `telemetry.person_deleted` with `scope` and `by_self` |
| `POST /v1/organizations/{org_id}/telemetry:erase` | `{ "confirm": "<organization name>" }`, exactly, or 400; a body over 4 KB is 413. `200 {erased: {events, bodies}}`, `bodies` the ones swept so far. Audit `telemetry.erased` |

### Needs attention

Seven fixed rules (#1439) find what stops people or costs more than usual,
once an hour from the store's alarm, while the organization has telemetry from
the last 60 days. Each is a pure function (`src/detectors/`) of facts the
store reads with SQL (`src/finding-store.ts`); the words are written once, in
`src/detectors/describe.ts`. Nothing here is written by a model.

| Rule | Severity | Found when | Needs |
| --- | --- | --- | --- |
| `login_expired` | high | A person's last sign-in failure on a harness is 30 minutes to 72 hours old and nothing has worked since | Activity |
| `provider_down` | high | `outage_people` (2) or more people's last turn on a harness failed at the provider or on the network in the last 2 hours | Activity |
| `limit_days` | medium | A person hit a plan limit on `limit_days` (3) or more of the last 7 days: a 5-hour window at 100% or, from Activity, a turn that failed on a limit | Usage |
| `spend_jump` | medium | Today or yesterday a person used more than `spend_times` (3) times the median of their active days in the 28 before, and at least `spend_floor_microusd` ($20), at list price. Under 7 active days: never | Usage |
| `tool_failing` | medium | Since yesterday an MCP server had `tool_min_calls` (10) or more calls with a known outcome, `tool_fail_percent` (50) or more percent failed, for `tool_people` (2) or more people | Activity |
| `harness_silent` | medium | `silent_people` (3) or more people used a harness in its last week, and nothing has come for `silent_days` (2) full working days | Usage |
| `person_silent` | low | A person was active on 5 or more of 14 days, and has sent nothing for `person_silent_days` (5) full working days | Usage |

"Worked" is a turn with output tokens: a failed turn also writes its usage,
with none. Working days are Monday to Friday, UTC. Only people the
organization manages now are looked at.

A finding is one row per rule and target, `open`, `acknowledged` or
`resolved`. It is over as soon as a run no longer sees it, so what an open one
says is still true. Two outlive that, for 7 days at most: a spend jump, which
is about one day, and a broken sign-in, whose failure is too old to read after
three days but which is over only once a turn works. A finding seen again
after a day of quiet opens as new; sooner, it is the same trouble, and stays
acknowledged if it was. One about a harness, a tool or the organization holds
counts, never who. A person's deletion takes the findings about them, and
waiting or sent alerts that name them; a resolved one is forgotten after 90
days.

`alerts` in the settings names the rules that send each newly opened finding
to the digest channels (Insights), at most once a day per finding. None do
until an admin asks. A webhook gets `Bridge-Event: finding.opened` with
`{type, finding_id, rule, severity, person_id, title, detail, fix}`.

| Route | What |
| --- | --- |
| `GET /v1/organizations/{org_id}/telemetry/findings?status&person` | `open` (default) or `all`, at most 200: `{level, last_run, needs_activity, may_acknowledge, may_configure, findings}`. Org owners and admins see every one, a team admin those about their people, a member their own, worded to them. `firing` says whether the last run still saw it |
| `PATCH /v1/organizations/{org_id}/telemetry/findings/{finding_id}` | `{status: "acknowledged" \| "open"}`, for org owners and admins, and a team admin for their people. 403 for the member it is about, 404 for anyone else, `409 finding_resolved` once over. Audit `finding.acknowledge`, `finding.reopen` |
| `GET /v1/organizations/{org_id}/telemetry/findings/settings` | Org owners and admins: `{settings, defaults, ranges, channels}` |
| `PUT /v1/organizations/{org_id}/telemetry/findings/settings` | Any of the settings; the rest stay. The rules run again at once, so the list that follows is by the new ones. Audit `finding.settings` |

### Playbooks

Shared rules and recommendations for a team or the whole organization (Team
Dashboard 16). An admin of the target (an org owner or admin, or the team's
admin) writes one by hand and publishes it, with no signal or evidence
needed. Any member of a team proposes one for it; it waits as a candidate
until an admin of that team publishes, edits and publishes, or dismisses it.
Publishing a rule writes a `taste_rule` record (id = the playbook id, scope
`account`, provenance `team_playbook`) on the team or organization owner, so
it reaches every member's agents at their next sync; Required locks it, so no
one below can override or hide it. Retiring unlocks and deletes the record.
MCP setups and model defaults are recommendations only: no record. The
organization's `collections_allowed` applies to publishing a rule. Kept in the
organization's telemetry store, table `playbooks`.

| Route | What |
| --- | --- |
| `GET /v1/organizations/{org_id}/playbooks?status` | `candidates` (default), `active`, `flagged` or `closed`. Org owners and admins see every one; a team admin those for the teams they admin; anyone else 404. `{status, playbooks, people, scope}` |
| `POST /v1/organizations/{org_id}/playbooks` | An admin of `target_owner_id` writes one: `{kind, target_owner_id, title, text, rule_kind?, path_globs?, required?, reason?, primary_metric?, harness?, model?, evidence?, publish?, via?}`. `publish: true` publishes it at once. 403 `role_required` for someone who sees the target and cannot write it. Audit `playbook.create` (and `playbook.publish`) |
| `POST /v1/organizations/{org_id}/playbooks/proposals` | Any member of the target team (or of the organization for an org-wide one) proposes one, same fields without `publish`. At most 5 open per person (`409 too_many_proposals`); evidence must be the proposer's own sessions. Audit `playbook.propose` |
| `GET /v1/organizations/{org_id}/playbooks/mine` | Any member: `{proposals, active}`, their own proposals and the live playbooks of the organization, their teams and those teams' parents |
| `GET /v1/organizations/{org_id}/playbooks/{playbook_id}` | Its author, or an admin of its target |
| `POST /v1/organizations/{org_id}/playbooks/{playbook_id}:publish` | An admin of the target, with optional edits `{title, text, rule_kind, path_globs, required, primary_metric, comment, via}`. `409 playbook_closed` once decided, `409 playbook_duplicate` when the same kind, target and text is already open. Audit `playbook.publish` |
| `POST /v1/organizations/{org_id}/playbooks/{playbook_id}:dismiss` | An admin of the target, `{comment?}` the author sees. Audit `playbook.dismiss` |
| `POST /v1/organizations/{org_id}/playbooks/{playbook_id}:withdraw` | Its author, while a candidate. Audit `playbook.withdraw` |
| `POST /v1/organizations/{org_id}/playbooks/{playbook_id}:retire` | An admin of the target, an active or flagged one. Audit `playbook.retire` |
| `POST /v1/organizations/{org_id}/playbooks/{playbook_id}:keep` | An admin of the target keeps a flagged one live. Audit `playbook.keep` |
| `GET /v1/organizations/{org_id}/playbooks/{playbook_id}/results` | An admin of the target: the before and after card the daily run stored (or one computed now), and `flag_reason` |
| `GET /v1/organizations/{org_id}/playbooks/{playbook_id}/review` | An admin of the target: `reach` (sessions and people of the target in the last 28 days), `context` (this rule's tokens, the target's live rule tokens, the 2,000-token budget) and `conflicts` (live rules on the target or organization-wide with half or more of their words in common) |

**Agent drafts** (`playbook-context.ts`, `playbook-proposal.ts`). An admin's
Bridge drafts a rule with their own agent. It fetches a context for a target
they may write for, runs one tool-less turn on it, and posts the proposal back.
The context holds structured telemetry only: no prompt or tool output text, and
people only as counts. Every string that came from a device or a person is
stripped to a safe character set, quoted, and listed as `untrusted`. Findings
and sample sessions carry `E` labels and the target's live rules `L` labels;
the cloud keeps which id each stands for. A context is used by one draft,
fetched and posted by the same person, and expires after 24 hours (table
`playbook_contexts`, emptied with telemetry). The figures read from raw events
are reused per target for 10 minutes (findings and rules are always read fresh),
and dropped on any deletion, so a burst of fetches costs one scan.

| Route | What |
| --- | --- |
| `GET /v1/organizations/{org_id}/playbooks/context?target&finding?` | An admin of `target`, else 404; `409 playbook_telemetry_off` at level 0; an unknown or closed `finding` 404. `{context_id, target_owner_id, target_kind, target_name, period, digest, evidence, live, untrusted, tools}`, no-store. The digest covers 28 days of the target's people by today's directory, within what the caller may see of telemetry: sessions and people, and from Activity (level 2) only, tool failures by tool, harness and error class (top 8), why turns failed, merged against closed unmerged sessions by repository (top 5) and sample sessions; open findings (the asked one first), live rules, and the last 10 declined proposals with the admin's reason. Live rules' titles, text and paths and declined reasons are untrusted like device strings. `tools` are the names a `tool_failure_rate` metric may use. The store reuses the figures for ten minutes per target, people and level. A context is kept 24 hours; the store's alarm removes it when it expires, and a person's deletion removes every context that may hold their data |
| `POST /v1/organizations/{org_id}/playbooks/drafts` | The context's fetcher, still an admin of its target: `{context_id, harness, model, proposal}` (`playbook_proposal` v1). Checked again; `422 playbook_unsupported` with `kind` and `reason` (a `{none}` proposal is never posted); `404 playbook_context_not_found` when the context is gone, expired or someone else's, its target is no longer theirs, it was built at a higher level or over people the caller no longer sees, or a finding or session it cites is gone. A candidate with `source: "agent"`, the harness and model, an evidence snapshot `[{label, kind, id, text}]` and `replaces_suggested`. Audit `playbook.draft` with `via: "chat"` |

`:publish` also takes `replaces`, a live playbook on the same target: it is
retired once the new one is live (audit `playbook.retire` with
`replaced_by`). Anything else is `409 replaces_invalid`, and nothing is
published.

**Measurement** (`playbook-measure.ts`). Once a day at 04:00 UTC, while
anything is live, the store measures up to 50 live playbooks: never measured
first, then the longest since measured, so every one is measured within a few
days.

- **Adherence:** of the target's sessions since publishing (and since the
  oldest event retention left), those sent at Activity or above could report a
  delivery; adherence is the share of those whose own session got the rule
  (`rule.delivered`, matched by person, session, owner and record). Under 30
  such sessions it is `unknown`: no adoption claim and no unused flag.
- **Verdict:** a difference in differences of the primary metric (lower is
  better) between the target's people and everyone else, 28 days before
  against 28 after. The after window grows to 56 days while 28 are short of
  data. Failed turns and decided approvals are read from
  `rollup_outcome_daily`, which retention leaves, so a verdict does not change
  as the before window's events expire. A rate's interval adds one success and
  one failure to each window (Agresti and Caffo), so a rate of 0 or 1 still has
  a spread.
  - Under 30 sessions or 5 people on either side, under 30 calls, turns or
    approvals in a window, no comparison group, no metric, adherence under 30%
    or unknown, or a failed placebo over the two windows before publishing:
    `not_enough_data` with the reason and no estimate.
  - Otherwise the 95% interval says `likely_helped`, `likely_hurt` or
    `no_detectable_change`.
- **Flagging:** an active playbook is flagged (audit `playbook.flag`, written
  by the store) when it likely hurt, or when a rule reached none of at least 30
  sessions that could report it, 14 days after publishing. Nothing is ever
  retired automatically.
- **Erasing:** an erase or a person's deletion drops every stored card; the
  next read computes it afresh from what is left.

**Review.** `GET .../playbooks/:id/review` also sums the desktop's team
section without this rule (`section.bytes`): the heading and each live rule's
line as the desktop writes it, owner name and paths included, in UTF-8 bytes
against its 2,000-byte cap. Past the cap the desktop leaves a rule out of
every chat, and the console says so.

### Insights and the weekly digest

An insights agent for the organization (#1437). The store computes every
figure; a model on a person's own Bridge writes the story; the store checks
the story against the figures before it keeps it. No model runs in Bridge
Cloud and Bridge Cloud pays for none.

A person fetches a context: the digest a model reads for one scope (`org`,
`team:<team id>` for a team and every team inside it, or `person:<person
id>`) over a period of 1 to 31 days, by default the 7 days ending yesterday,
against the period before it. The digest has totals, harnesses, teams by name,
people, reporting coverage and budgets. Billed spend and API-equivalent value
are separate lines; a figure nobody reported is `unknown`. People appear only
as `Person N`, numbered by tokens within the context: no id, name or email,
and no prompt text at any level. The store keeps the context, with which
person each label stands for, for 24 hours, for its author to post once.

A posted report is `{headline, summary, highlights, risks, recommendations}`
within fixed bounds. Every number in it must appear in the digest (`$1,234.50`
matches `1234.5`), every `Person N` must be a label of the context, no email
address may appear, and each recommendation's `target` is `org` or text from
the digest. The Mac runs the same check first; both read the cases in
`testing/fixtures/org-insights/validator-cases.json`. A newer report for the
same scope and period replaces the older one. Readers see a label's name only
for people their telemetry access already shows them.

Who may use and read a scope follows the telemetry access above: org owners
and admins any scope, a team admin their subtree and its people, a managed
member only themselves. Anything else is 404, as an unknown organization is.
At capture level 0 a context is `409 insight_telemetry_off`.

An org report goes to the digest channels, set by org owners and admins: email,
Slack or webhook, at most 5, kept and masked as budget channels are. Each is
sent once and retried as a budget alert is. Slack gets the headline, the
period, the summary, the highlights, risks and recommendations and a console
link; email the subject `Bridge digest: <headline>`; a webhook `Bridge-Event:
insight.generated` with `{type, insight_id, scope, period, headline,
summary}`. Team and person reports are not sent.

| Route | Does |
| --- | --- |
| `GET /v1/organizations/{org_id}/telemetry/insights_context?scope&from&to` | `{context_id, scope, period, previous, level, digest, labels}`. 404 for a scope the caller may not use, 409 at level 0, 400 for a malformed scope or a period over 31 days or past today |
| `POST /v1/organizations/{org_id}/insights` | `{context_id, harness, model, report}`. `201 {insight, delivering}`. `404 insight_context_not_found` for a context that is not the caller's, expired, used, or whose scope the caller lost; `422 insight_unsupported` with `numbers`, `people` and `reason` when the check fails. Audit `insight.generate` |
| `GET /v1/organizations/{org_id}/insights?scope&cursor&limit` | The reports the caller may read, newest period first, 20 a page by default and at most 50, each with `names` for the labels the caller may see. A member gets only the reports about themselves |
| `GET /v1/organizations/{org_id}/insights/{insight_id}` | One report, or 404 |
| `GET /v1/organizations/{org_id}/insights/settings` | Org owners and admins: the digest channels (hints only), the last failed delivery, and the people an email channel may name |
| `PUT /v1/organizations/{org_id}/insights/settings` | `{channels}` replaces the list; `{ "channel_id" }` keeps a channel. Returns each new webhook's `signing_secrets` once. Audit `insight.settings` |

### Ask the organization's data

A person's agent in Bridge asks the organization's telemetry questions through
the `bridge-org` MCP server (#1438). Its typed tools call the read routes above
with the person's own token, so the access above applies unchanged. One more
route takes SQL.

`POST /v1/organizations/{org_id}/telemetry/query` with `{query}` runs one
SQLite `SELECT` (or `WITH ... SELECT`) over six views built for this request
from the caller's access, and nothing else:

| View | One row per |
| --- | --- |
| `v_rollup_daily` | day, person, harness, model, repo and billing mode: sessions, turns, token kinds, `tokens`, `billed_microusd` (API keys), `api_equivalent_microusd` (subscriptions, not billed), reported, estimated and `cost_microusd`, active minutes, turns from agents run outside Bridge |
| `v_sessions` | session: who, harness, repo, start and end, turns, tokens, estimated cost, tool calls, failures, denials |
| `v_tools` | day, person, harness and tool: calls, failures, duration |
| `v_quota` | day, person, harness and window: readings, `peak_percent`, `five_hour_caps` |
| `v_seats` | seat: the whole ledger for org owners and admins, only the caller's own otherwise |
| `v_people` | person the caller may name: name, email, and today's `team_ids` and `team_names` (JSON arrays, teams the caller may see) |

No view holds prompt or transcript text. The statement is tokenized, not
matched against keywords: it must be exactly one statement (a single trailing
`;` at most) starting `SELECT`, `VALUES` or `WITH`; every relation after `FROM`
and `JOIN` must be a view, a CTE named at the top that comes before its user
(SQLite would otherwise recurse), a subquery, or `json_each`/`json_tree`; every
function must be on an allowlist (aggregates, windows, string, date, math and
JSON readers); no name may be one of the store's own tables, indexes or
`sqlite_`/`pragma_`/`_cf_` names unless it is also a view column; no `RECURSIVE`,
no `WITH` below the top, no `INDEXED BY` or `RETURNING`, no NUL bytes, no bound
parameters, no blob literals, at most 8000 characters and 8 relations. The
Worker checks the shape; the store checks again against its own `sqlite_master`,
shadows every raw table behind an empty inner CTE after the six scoped views
bind, caps results at 1000 rows and 2 MiB, and runs `WITH <views> SELECT * FROM
(WITH <shadows> SELECT * FROM (<query>)) LIMIT 1001`.

`200 {columns, rows, row_count, truncated, limit, scope, views}`: at most 1000
rows as arrays, `truncated` when there were more, and the caller's access as
`telemetry/access` reports it. `400 query_refused` or `400 query_failed` with a
`detail` naming the rule or SQLite's error; `422 query_timeout` and no rows when
the store has not answered within 2 seconds. A query keeps running in the store
after its Worker gave up, bounded by the Durable Object's CPU limit.

## Enterprise sign-in

A company connects its identity provider and directory through the WorkOS
Admin Portal. WorkOS then tells Bridge Cloud what changed at
`POST /v1/webhooks/workos`. The `WorkOS-Signature` header
(`t=<ms>, v1=<HMAC-SHA256 of "t.body">`) is checked before anything is read,
and a delivery more than five minutes old is refused. Without
`WORKOS_WEBHOOK_SECRET` the route answers `503 webhooks_unavailable`.

| Event | Effect |
| --- | --- |
| `organization_domain.created`, `.updated`, `.verified`, `.verification_failed`, `.deleted` | Records the domain and whether it is verified; a domain verified by another organization is never taken |
| `dsync.group.created`, `.updated` | Creates or renames the group's team |
| `dsync.group.deleted` | Archives the team and drops its memberships; its records stay |
| `dsync.group.user_added` | Adds the person to the team and marks them managed. A person with no Bridge account yet answers `503 person_unknown`, and WorkOS retries |
| `dsync.group.user_removed` | Removes their directory team membership |
| `dsync.user.updated` (not active), `dsync.user.deleted` | Offboards the person |
| `organization_membership.created`, `.updated`, `.deleted` | Marks an active directory-managed member managed. Any other active member who accepted a Bridge invitation joins with its role and team, before they open Bridge; while WorkOS still calls that invitation pending the answer is `503 invitation_pending`, for ten minutes at most, and WorkOS retries. An inactive or deleted membership offboards |
| `authentication.sso_succeeded` | Marks the person managed |

A person is managed when their company's directory or SSO vouches for them.
Their personal owner moves into the company's organization, the desktop
scopes its WorkOS session to that organization and shows a one-time notice
before it syncs, and an org admin still cannot read their own records.
Offboarding a managed person revokes their devices, deletes their personal
owner and its records, and wipes their paired phones. A guest whom the company
does not manage only loses their memberships.

Each handled event writes one `audit_events` row whose id comes from the event
id, in the same D1 batch as its effects, so a repeat delivery changes nothing.
An older event that arrives after a newer one with the opposite effect for the
same person and team is ignored. Teams and memberships the directory owns
answer `409 directory_managed` to renames, deletions, invites, role changes,
removals and leaving; change them in the identity provider. Teams and people
rows carry `directory_managed: true` for exactly those, so a client can say so
before it asks.

Set up per environment: `wrangler secret put WORKOS_WEBHOOK_SECRET --env <env>`,
a WorkOS webhook endpoint pointing at `<url>/v1/webhooks/workos` with the
events above, and Directory Provisioning turned on for the WorkOS environment.

## Admin console

`admin/` is a React app for everyone in an organization. Its owners and admins
run it there: teams, people, sign-in and directory status, policy, locked rules
and the audit log. A member reads what is theirs to know: who is in it, its
rules, skills and policy, their own usage, and the totals it shares. It holds
no power of its own. It signs in with AuthKit (authorization code with PKCE, a
public client, tokens in memory only), registers as a `web` device, and calls
the same `/v1` routes as the desktop, so every check above applies to it.

The Worker serves it on `ADMIN_ORIGIN` and the API on `API_ORIGIN`; both vars
must be set and differ, or the console is off. On the console's hostname:

- `GET` and `HEAD` serve its files with the single-page fallback; any other
  method answers 405, and `/v1` answers 404 there.
- Pages carry a strict CSP (`script-src 'self'`, `connect-src` the API and
  WorkOS only, `frame-ancestors 'none'`), `nosniff`, `no-referrer` and HSTS.
- The Worker writes `{api, client_id, workos}` into
  `<meta name="bridge-console">` on each page. Pages are never answered 304
  and carry `no-store` without an `ETag`, so a changed var reaches the next
  load; only the content-hashed `/assets/` files revalidate.

The API answers CORS for the console's origin only, on routes that take a
bearer token: a preflight gets the route's methods and
`authorization, content-type, x-bridge-device, x-bridge-profile`, and every
answer (refusals included) carries `Access-Control-Allow-Origin` and exposes
`Content-Disposition` for audit exports. Another origin gets no CORS headers.
The phone and webhook routes never answer CORS.

`WORKOS_API_BASE` points the Worker at a WorkOS stand-in for the local e2e. It
is honoured only for a plain `http` loopback origin; anything else uses
`https://api.workos.com`.

In WorkOS, each environment's client needs the console's
`<console>/callback` as a redirect URI, its origin as an allowed web origin,
and `<console>/signed-out` as a sign-out redirect. Signing out revokes the
console's own device first, which also ends that WorkOS session for Bridge
Cloud, and lands on a page that waits for "Sign in" rather than starting
AuthKit again.

## Environments

`wrangler.jsonc` keeps local development at the top level. Staging and
production are separate Workers that share nothing:

| | Staging | Production |
| --- | --- | --- |
| URL | `https://bridge-cloud-staging.agentclash.dev` | `https://bridge-cloud.agentclash.dev` |
| Admin console | `https://bridge-admin-staging.agentclash.dev` | `https://bridge-admin.agentclash.dev` |
| Worker | `bridge-cloud-staging` | `bridge-cloud-production` |
| D1 database | `bridge-cloud-staging` | `bridge-cloud-production` |
| GitHub environment | `cloud-staging` | `cloud-production` (maintainer approval, `main` only) |
| Deploys | every merge to `main` touching `cloud/` | a manual run of **Cloud deploy** from `main` |

Both accept the app's one WorkOS client for now. `workers.dev` and preview
URLs are off.

`.github/workflows/cloud-deploy.yml` runs lint, typecheck and tests, builds
the console (`bun run admin:build`), then
`wrangler d1 migrations apply DB --env <env> --remote`, then
`wrangler deploy --env <env>` (the Worker and the console together), then
`node scripts/smoke.mjs <url>` and
`node scripts/console-smoke.mjs <console> <url>`, which checks the console's
CSP and config, that its hostname never serves `/v1`, and that CORS admits
only the console. It needs
`CLOUDFLARE_API_TOKEN` in each GitHub environment (Account: Workers Scripts
Edit and D1 Edit; Zone `agentclash.dev`: Workers Routes Edit) and the
`CLOUDFLARE_ACCOUNT_ID` repository variable.

```bash
gh workflow run "Cloud deploy" -f environment=production   # then approve it in Actions
node scripts/smoke.mjs https://bridge-cloud-staging.agentclash.dev
node scripts/console-smoke.mjs https://bridge-admin-staging.agentclash.dev https://bridge-cloud-staging.agentclash.dev
npx wrangler rollback --env staging                        # code only; data stays
```

The web viewer is two Workers that must match: `bridge-pages` names files that
only one build of `bridge-viewer` has. When a deploy fails between the two, the
job puts the previous files back. By hand, always name the version, because a
bare rollback picks the last upload, which may be a broken one:

```bash
bash scripts/live-version.sh viewer/wrangler.jsonc staging      # before a deploy
npx wrangler rollback <version> --config viewer/wrangler.jsonc --env staging
```

Migrations are additive only: they run before the new code is live and the
old code keeps serving in between. A migration is never rolled back.

## Cloud projects

`projects/` is a Worker of its own, `bridge-projects-<env>`. It gives each cloud
chat a computer, and a bot opens the pull requests. It shares no data with the
API above; it only checks the same WorkOS tokens. The types it shares with the
app are in `shared/cloud-projects/`.

| Durable Object | Holds |
| --- | --- |
| `Account` (one per person) | the GitHub connection, the projects, how the person's agents sign in (encrypted) |
| `Project` (one per repository) | keys (encrypted), websites, the setup and its builds |
| `Chat` (one per chat) | the conversation, the branch, the pull request and the chat's own computer |
| `Operator` (one) | the GitHub App's credentials (encrypted) and the plain computer |

In the app a cloud chat is an ordinary chat. The app sends each message to
`POST /v1/chats/:chat`, where `:chat` is its own chat id, and reads what
happened from `GET /v1/chats/:chat?after=`, in Bridge's own events
(`bridge-core/src/cloud_chat.rs`). A project comes into being with the first
chat about its repository, or in Settings, under Cloud.

**Bridge on the computer.** The agent runs in the same Bridge server as on a
person's own computer (`bridged`). `src/computer/bridge.py.txt` installs the one
of this Worker's protocol version, starts it, and hands it the messages. With
each message the app sends the memory, taste and team rules that belong to the
chat (`bridge-core/src/cloud_pack.rs`). The Worker keeps them only until the
work ends. What the agent wants to remember goes back to the app for review.

**Agents.** `POST /v1/agents/:agent` keeps a sign-in for Claude Code, Codex or
OpenCode: a plan, an API key or a company's provider. The choices are in
`shared/cloud-projects/agents.ts`, and `src/agents.ts` turns one into the
variables, files and websites a computer needs. The app gets a plan's sign-in
from the agent's own program (`bridge-core/src/cloud_sign_in.rs`). A sign-in to
Codex renews itself, so the newest one is read back after each turn.

**The server's archive** is the `server` release that `server-archive.yml` makes
from main. To try a protocol version that is not on main, put the archives of a
branch's run somewhere public and set `SERVER_ARCHIVE` to their address, up to
the processor's name.

**Setup and builds.** A setup is an `install` script, a `start` script,
`terminals` and notes. An agent writes it when a chat asks for it, and a person
can edit it in Settings. A build runs `install` on a clean computer and saves
the disk. Each new chat starts on a copy of the last build that worked, and then
runs `start` and the terminals. A build runs when the setup or a key changes,
when a person asks, and once a day while the project is used and its default
branch moved. A failed build changes nothing for new chats. Without a build, a
chat starts on the plain computer.

What the agent may do:

- **Ask.** The `bridge` command on the computer (`src/computer/bridge.py.txt`)
  asks for a key or a website, saves the setup and asks for a pull request. The
  Worker reads those requests; the computer cannot call it.
- **Open websites on the list.** Package registries, toolchains and GitHub
  for reading (`src/sites.ts`), plus what the person allowed.
- **Not push.** The Worker reads the commit, refuses key values, workflow files
  and links, and the bot opens the pull request. It never merges.

Keys and the sign-ins are in memory on the computer (`/run/bridge`) and
are removed from everything the agent writes. A build gets the keys, not the
sign-ins. The agent and the scripts can read the keys and could write them to the
disk, so use test keys.

`src/prompts.ts` is the same for every project. It names no project, framework
or service, and a test keeps it so.

```bash
npx wrangler deploy --config projects/wrangler.jsonc --env preview   # by hand; secrets are listed in that file
```

`bun run dev:staging` runs the desktop app signed in to staging, which uses the preview.
`BRIDGE_PROJECTS_URL` points it elsewhere.

## Logs

One line per request: method, route template, status, error code, duration.
Never a token, header value, payload, email, name or id. Cloudflare's own
invocation logs are off in `wrangler.jsonc` because they would record headers.
