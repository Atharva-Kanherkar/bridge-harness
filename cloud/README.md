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
| `GET /v1/me` | Person, their owners (a personal owner is created on the first call), their devices |
| `POST /v1/devices` | Register `{id, name, platform}`; idempotent on `id` |
| `GET /v1/devices` | List; revoked devices carry `revoked_at` |
| `DELETE /v1/devices/{id}` | Revoke; the device gets 401 from then on |
| `POST /v1/owners/{owner_id}/records:push` | `{device_id, changes:[{collection, id, scope_key, schema_version, payload, base_rev, deleted}]}`; each change answers `applied`, `stale` or `refused` |
| `GET /v1/owners/{owner_id}/records?after=&limit=` | Records with `seq > after`, tombstones included, `next_after`, `has_more` |
| `DELETE /v1/owners/{owner_id}` | Delete my cloud data: personal owner outside any organization, sole member only |
| `GET /v1/organizations/{org_id}/people` | `{people}`: each member of the organization with `role`, `managed`, `directory_managed`, and their live teams (`owner_id`, `name`, `role`, `directory_managed`). `directory_managed` means the directory owns the membership, so role changes and removal are refused; `managed` alone refuses removal only. Org owner or org admin; anyone else 404 |
| `GET /v1/organizations/{org_id}/sign_in` | `{domains, connections, directories}`: domains with `verified`, and each WorkOS SSO connection and directory with `type`, `state` and `name`. A list is `null` when WorkOS is not set up or that call failed; each is asked for on its own. Org owner or org admin; anyone else 404 |
| `POST /v1/organizations/{org_id}/admin_portal` | `{intent}` (`sso`, `dsync` or `domain_verification`): a WorkOS Admin Portal link for an `org_owner` or `org_admin`, valid five minutes, never stored |
| `POST /v1/webhooks/workos` | WorkOS events, signed with `WORKOS_WEBHOOK_SECRET`; no bearer token (see below) |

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
`team_share_approval`) that are never returned or overwritten through it.
Missing keys read as their defaults, which allow everything.

| Key | Values | Default |
| --- | --- | --- |
| `collections_allowed` | List of collection names (at most 32), or `null` for all | `null` |
| `about_me_memory` | `allowed` or `off`: `off` keeps `memory` out of a managed person's own owner | `allowed` |
| `personal_sync` | `allowed` or `off`: `off` keeps everything out of a managed person's own owner | `allowed` |
| `share_needs_team_admin` | Sharing into a team needs its team admin, for teams without their own `share_requires_approval` | `false` |
| `evidence_retention_days` | `30`, `90` or `365`: how long Factory evidence uploaded to an owner in the organization is kept (see Evidence) | `30` |
| `factory` | Locked Bridge Factory rules (below) | every rule off |

`factory` holds the rules every Factory run in a governed owner merges as its
locked organization layer: no team, repo, Blueprint or agent setting may ask
for more, and a run that does is refused before it starts. A `PATCH` may send
any subset of these keys; the others keep their values. The desktop reads
exactly these keys and refuses a governed run on rules it cannot read, so a
new key ships in the desktop first.

| `factory` key | Values | Default |
| --- | --- | --- |
| `max_tier` | `l0` to `l4`: the highest autonomy tier a run may ask for, or `null` | `null` |
| `ci_required` | CI must pass before a task is verified | `false` |
| `cross_family_verification` | The verifier must come from another model family than the builder | `false` |
| `require_human_blueprint_approval` | A person approves every Blueprint | `false` |
| `allow_consumer_subscriptions` | `false` keeps consumer subscriptions out of runs; `null` sets no rule for runs. Org runners that declare a subscription are admitted only when it is `true` | `null` |
| `max_budget_usd_cents` | 1 to 100,000,000, or `null` | `null` |
| `max_parallel_tasks` | 1 to 64, or `null` | `null` |
| `allowed_providers` | Model provider ids (lowercase, at most 32), or `null` for all | `null` |

| Route | Does |
| --- | --- |
| `GET /v1/organizations/{org_id}/policy` | `{policy}` with `version: 1` and every key, for any member; anyone else 404. `/v1/me` also lists it on each `org` owner |
| `PATCH /v1/organizations/{org_id}/policy` | Any subset of the keys, org owner or org admin only (another member `403 role_required`). A change writes one `policy.update` row with the policy before and after; an unchanged write writes none |
| `POST /v1/organizations/{org_id}/policy/remove_records` | Org owner or org admin. Tombstones the live records the current policy forbids in every governed owner (new `rev` and `seq` each, so devices drop them), answers `{removed: {collection: count}}`, and writes one `policy.remove_records` row |

A push change the policy keeps out of an owner is answered `refused` with
`policy_collections_allowed`, `policy_personal_sync` or
`policy_about_me_memory`, never reaches the store, and the rest of the push
still applies in order. A managed person's own owner pulls an empty page while
`personal_sync` is `off`. Sharing a forbidden collection into a team answers
`403 policy_collections_allowed`. Setting a policy deletes nothing; removing
what it forbids is the separate call above.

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
| `organization.create` | An organization is created |
| `team.create`, `team.rename`, `team.update`, `team.delete`, `team.archive` | A team is made, renamed, has its sharing rule changed, is deleted, or its directory group is deleted |
| `membership.add`, `membership.remove`, `membership.role_change`, `membership.leave` | Someone joins, is removed, changes role, or leaves |
| `invitation.create` | Someone is invited |
| `records.push`, `record.share` | Records change in an owner inside an organization, or a personal record is shared with a team |
| `record.lock`, `record.unlock` | An organization rule is locked or unlocked |
| `device.revoke`, `owner.delete` | A managed person is offboarded: their devices and own cloud copy |
| `person.manage`, `person.offboard` | The company's directory or SSO starts managing someone, or offboards them |
| `directory.event` | A WorkOS event was applied (one per event id) |
| `admin_portal.link` | An admin opened a WorkOS Admin Portal link |
| `policy.update`, `policy.remove_records` | The organization's policy changed, or an admin removed records it forbids |
| `audit.export` | Someone exported the log |
| `factory.decision` | A Factory card in an organization was answered, snoozed, escalated (by hand or past its SLA) or came back from a snooze; `detail.event` says which |
| `runner.token_create` | An org admin minted a runner registration token (`detail.token_id`, `detail.expires_at`; never the token) |
| `runner.register` | A runner registered with a token (`detail.runner_id`, `detail.token_id`, its name, labels, providers and credential sources) |
| `runner.revoke` | An org admin revoked a runner (`detail.runner_id`); its leased jobs went back to the queue |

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
| `organization_membership.created`, `.updated`, `.deleted` | Marks an active directory-managed member managed; an inactive or deleted membership offboards |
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

`admin/` is a React app for organization owners and admins: teams, people,
sign-in and directory status, policy, locked rules and the audit log. It holds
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

## Evidence

Factory verifier artifacts (gate logs, test reports, screenshots, traces),
scrubbed of secrets and personal data on the desktop before upload, stored in
the `EVIDENCE` R2 bucket at `ttl-<days>/<owner_id>/<sha256>` with
`expiresAt`, `orgId` and `kind` as object metadata. Retention is the
organization's `evidence_retention_days`, and 30 days for an owner outside an
organization. Unset `EVIDENCE` or `EVIDENCE_LINK_SECRET`, these routes answer
`503 evidence_unavailable`.

| Route | Does |
| --- | --- |
| `PUT /v1/owners/{owner_id}/evidence/{sha256}` | Registered device that may write to the owner. Body up to 25 MiB, `content-type` one of `text/plain`, `application/json`, `application/xml`, `text/xml`, `application/x-asciicast`, `image/png`, `image/jpeg`, `video/webm`, `video/mp4`, `application/zip`, and `x-bridge-evidence-kind` (`log`, `junit`, `sast`, `trace`, `har`, `cast`, `screenshot`, `video`, `archive`). The body's SHA-256 must be the path's (`400 digest_mismatch`). Answers `{sha256, size, retention_days, expires_at}` |
| `POST /v1/owners/{owner_id}/evidence/{sha256}/link` | Any member: `{url, expires_at}`, a link valid for at most 15 minutes and never past the object's expiry. `410 evidence_expired` once the object expired |
| `GET /v1/evidence/{owner_id}/{sha256}?exp=&sig=` | No token: the bytes with `cache-control: private, no-store`. `403 invalid_signature` for a bad or missing signature, `410 link_expired` or `410 evidence_expired`, `404` when absent |

Anyone outside the owner gets the same 404 as for an owner that does not
exist. Links are HMAC-SHA256 over the owner, the digest and the expiry with
`EVIDENCE_LINK_SECRET` (`wrangler secret put EVIDENCE_LINK_SECRET --env
<env>`); rotating it voids every outstanding link.

Expiry runs twice: the daily cron (`17 3 * * *`) deletes objects past
`expiresAt`, and one R2 lifecycle rule per prefix deletes them in case the
cron falls behind. Once per bucket (`bridge-evidence-staging`,
`bridge-evidence-production`):

```bash
npx wrangler r2 bucket create bridge-evidence-staging
npx wrangler r2 bucket lifecycle add bridge-evidence-staging evidence-30 ttl-30/ --expire-days 31
npx wrangler r2 bucket lifecycle add bridge-evidence-staging evidence-90 ttl-90/ --expire-days 91
npx wrangler r2 bucket lifecycle add bridge-evidence-staging evidence-365 ttl-365/ --expire-days 366
```

The rules run a day past the retention because an object's `expiresAt`, not
its upload time, is what reads check; the cron removes it on time.

## Factory coordinator

The team control plane for Bridge Factory runs (`src/factory.ts`, migration
`0002_factory.sql`). A desktop syncs a run's summary and its decision cards
to the run's owner; the people in that owner answer, snooze or escalate them
from one inbox, and the desktop's next sync takes the answers back.

Who may answer is decided here, from memberships, never from the client:

- on an escalated card, an org admin or owner;
- otherwise the card's named approvers (anyone in the owner when it names
  none), who must hold its role: `member` (any membership), `maintainer`
  (team admin or above) or `admin` (org admin or owner);
- and, when the card lists CODEOWNERS teams (`@org/team`), a member of a
  Bridge team in the same organization whose name slugifies to `team`.
  Individual `@user` and email entries cannot be verified, so a card with
  only those needs an admin.

A personal owner's person holds every role. A card unanswered for 24 hours
escalates once; a snoozed card (up to 7 days) comes back when due. The
`*/15 * * * *` cron does both.

| Route | Who and what |
| --- | --- |
| `POST /v1/owners/{owner_id}/factory/sync` | Registered device of anyone in the owner. `{runs, decisions}` (at most 100 and 500). A run belongs to the person who first synced it (`409 run_conflict` for anyone else). An answer given in the cloud is never overwritten. Answers `{resolutions, cards}`: answers the desktop has not applied yet, and the cloud's snoozes and escalations |
| `GET /v1/owners/{owner_id}/factory/inbox?repo_id=` | Anyone in the owner: open cards on running runs, each with `group` (`needsApproval`, `blocked`, `snoozed`), `can_resolve` and `blocked_reason` |
| `POST /v1/owners/{owner_id}/factory/decisions/{id}/resolve` | `{answer}`, one of the card's options. `403 not_an_approver`, `409 already_answered`, `409 run_terminal` |
| `POST /v1/owners/{owner_id}/factory/decisions/{id}/snooze` | `{until}`, after now and within 7 days; only someone who may answer |
| `POST /v1/owners/{owner_id}/factory/decisions/{id}/escalate` | Anyone in the owner; escalating twice changes nothing |

Every route answers 404 outside the owner.

### Factory runners

Machines an organization runs in its own network (a VPC, a microVM host) to
do Factory work for its owners, modeled on Buildkite agents and GitHub
Actions self-hosted runners: every call is outbound from the runner, so its
network needs no inbound hole. An org admin mints a registration token (one
hour, single use, shown once); the runner trades it for its own secret
(`brn1.<runner id>.<secret>`) and from then on sends
`Authorization: Bearer <secret>`. Tokens and secrets are stored as SHA-256
hashes (`migrations/0003_runners.sql`).

A runner declares the sandbox providers it offers (`container`,
`vpcRunner`, `cloudMicrovm`) and where its harnesses' model credentials
come from (`api_key`, `cloud_provider`, `subscription`). One declaring
`subscription` is refused `403 credential_policy_violation` unless the
organization's `factory.allow_consumer_subscriptions` is `true`, at
registration and again on every heartbeat and claim.

A claim leases the oldest job of the runner's organization whose sandbox it
offers and whose labels it has, queued or with an expired lease, for 60
seconds, and bumps the job's epoch. Renew and complete carry the epoch; a
stale one is `409 lease_lost` and changes nothing. The `*/15 * * * *` cron
returns expired leases to the queue.

| Route | Who and what |
| --- | --- |
| `POST /v1/organizations/{org_id}/factory/runner-tokens` | Org owner or org admin (`403 role_required` for another member). `201 {id, token, expires_at}` |
| `GET /v1/organizations/{org_id}/factory/runners` | Org owner or org admin. `{runners}`: name, labels, providers, credential sources, `online` (seen in the last 90 seconds) and the `jobs` it holds |
| `DELETE /v1/organizations/{org_id}/factory/runners/{runner_id}` | Org owner or org admin. Its secret stops working and its leased jobs go back to the queue: `{revoked, requeued}` |
| `POST /v1/factory/runners/register` | The token only. `{token, name, labels, providers, credential_sources}`. `201 {runner, secret}`; `401 registration_token_invalid` for a used, expired or unknown token |
| `POST /v1/factory/runners/{runner_id}/heartbeat` | The runner. `{runner}` |
| `POST /v1/factory/runners/{runner_id}/claim` | The runner. `{job}`: id, run and task, sandbox, labels, `spec` and `epoch`, or `null` when nothing waits |
| `POST /v1/factory/runners/{runner_id}/jobs/{job_id}/renew` | The holder. `{epoch}`; `409 lease_lost` |
| `POST /v1/factory/runners/{runner_id}/jobs/{job_id}/complete` | The holder. `{epoch, status: completed, exit_code, outputs, sandbox_digest}` or `{epoch, status: failed, error}`; `409 lease_lost` |
| `POST /v1/owners/{owner_id}/factory/jobs` | Registered device of anyone in an owner inside an organization (`403 organization_required` outside one). `{run_id, task_id, attempt, sandbox, labels, spec: {commands, timeout_seconds, repo, base_sha, image}}`; the same task and attempt again answers the job already queued |
| `GET /v1/owners/{owner_id}/factory/jobs/{job_id}` | Anyone in the owner. `{job}` with its state, runner, result and sandbox digest |

One organization's runners, jobs and tokens are a 404 to another's.

`node cloud/scripts/runner-live.mjs` runs the Rust runner (`RunnerClient` and
`RunnerAgent`, with a scripted sandbox) against this coordinator in `wrangler
dev`: register, heartbeat, three leased jobs with real renewals, and what the
coordinator recorded for each.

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
Edit, D1 Edit and Workers R2 Storage Edit; Zone `agentclash.dev`: Workers
Routes Edit) and the
`CLOUDFLARE_ACCOUNT_ID` repository variable.

```bash
gh workflow run "Cloud deploy" -f environment=production   # then approve it in Actions
node scripts/smoke.mjs https://bridge-cloud-staging.agentclash.dev
node scripts/console-smoke.mjs https://bridge-admin-staging.agentclash.dev https://bridge-cloud-staging.agentclash.dev
npx wrangler rollback --env staging                        # code only; data stays
```

Migrations are additive only: they run before the new code is live and the
old code keeps serving in between. A migration is never rolled back.

## Logs

One line per request: method, route template, status, error code, duration.
Never a token, header value, payload, email, name or id. Cloudflare's own
invocation logs are off in `wrangler.jsonc` because they would record headers.
