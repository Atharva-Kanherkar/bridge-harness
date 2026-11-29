# Bridge Cloud API

A Cloudflare Worker that stores an owner's synced records. It is optional:
signed out, or with sync off, the desktop app never calls it. It is its own npm
package, not a workspace member of the app, and nothing in `src/` or
`src-tauri/` imports it (`scripts/test/cloud-isolation.test.mjs` checks).

- **Workers** serve `/v1`.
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
device ends that session for this API: any token from it gets 401, whatever
device id it sends. A device registers only itself (`body.id` must equal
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
| `DELETE /v1/owners/{owner_id}` | Delete my cloud data: personal owner, sole member only |

Limits: `collection` matches `^[a-z][a-z0-9_]{1,31}$`, `payload` at most 64 KB
of JSON, at most 100 changes per push and 500 records per pull, `scope_key` is
`account` or `project:{owner}/{repo}`. Unknown JSON fields and query parameters
are refused with 400. An owner the caller is not a member of answers 404, the
same as one that does not exist.

## Environments

`wrangler.jsonc` keeps local development at the top level. Staging and
production are separate Workers that share nothing:

| | Staging | Production |
| --- | --- | --- |
| URL | `https://bridge-cloud-staging.agentclash.dev` | `https://bridge-cloud.agentclash.dev` |
| Worker | `bridge-cloud-staging` | `bridge-cloud-production` |
| D1 database | `bridge-cloud-staging` | `bridge-cloud-production` |
| GitHub environment | `cloud-staging` | `cloud-production` (maintainer approval, `main` only) |
| Deploys | every merge to `main` touching `cloud/` | a manual run of **Cloud deploy** from `main` |

Both accept the app's one WorkOS client for now. `workers.dev` and preview
URLs are off.

`.github/workflows/cloud-deploy.yml` runs lint, typecheck and tests, then
`wrangler d1 migrations apply DB --env <env> --remote`, then
`wrangler deploy --env <env>`, then `node scripts/smoke.mjs <url>`. It needs
`CLOUDFLARE_API_TOKEN` in each GitHub environment (Account: Workers Scripts
Edit and D1 Edit; Zone `agentclash.dev`: Workers Routes Edit) and the
`CLOUDFLARE_ACCOUNT_ID` repository variable.

```bash
gh workflow run "Cloud deploy" -f environment=production   # then approve it in Actions
node scripts/smoke.mjs https://bridge-cloud-staging.agentclash.dev
npx wrangler rollback --env staging                        # code only; data stays
```

Migrations are additive only: they run before the new code is live and the
old code keeps serving in between. A migration is never rolled back.

## Logs

One line per request: method, route template, status, error code, duration.
Never a token, header value, payload, email, name or id. Cloudflare's own
invocation logs are off in `wrangler.jsonc` because they would record headers.
