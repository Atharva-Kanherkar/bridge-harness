# feat-cloud-api — Test Contract

Slice C1 of the Bridge Cloud epic: the Cloud API. A Cloudflare Worker in a new
top-level `cloud/` package. It verifies a WorkOS access token, keeps the
directory in D1 and stores records in one SQLite Durable Object per owner. It
knows nothing about what a collection means.

## Functional Behavior

### Authentication (every `/v1` route)

- `Authorization: Bearer <token>` is required. Missing, malformed, a forged
  signature, an expired token, a wrong `iss`, a `client_id` outside
  `WORKOS_CLIENT_IDS`, or a token with no `sub`, `sid` or `exp` → `401
  {"error":"unauthorized"}`, and no row is written anywhere.
- Keys come from `https://api.workos.com/sso/jwks/<client_id>`, the issuer from
  `https://api.workos.com/user_management/<client_id>/.well-known/openid-configuration`.
  Both are cached per client id. An unknown `kid` refetches the JWKS once,
  then is refused; refetches are rate limited so forged `kid`s cannot hammer
  WorkOS.
- No `aud` check. Only RS256 is accepted.
- WorkOS unreachable while keys are not cached → `503
  {"error":"auth_unavailable"}`, nothing written.
- An empty or missing allowlist refuses every token (fails closed).
- The person is `sub`. Email, name and avatar arrive only as display hints in
  the optional `X-Bridge-Profile` header (base64url JSON, unknown fields
  rejected) on `GET /v1/me`, and are never used for an access decision.

### Device header

- Every request sends `X-Bridge-Device`. Missing or malformed → `400`.
- A device that is revoked, or bound to another person → `401`, on every route
  including `GET /me`.
- Revocation follows the WorkOS session, not only the header: each device
  records the `sid` of the token that last used it, and any token whose `sid`
  belongs to a revoked device → `401` on every route, whatever device id it
  sends. A registered device used under a new session (signed out and back
  in) records the new `sid`.
- Owner routes need the device registered to the caller (else `403
  {"error":"device_not_registered"}`). `GET /me` and the device routes do not.
- `last_seen_at` is refreshed at most every 5 minutes.

### Endpoints (JSON, unknown body fields and unknown query parameters → 400)

| Route | Behavior |
| --- | --- |
| `GET /v1/me` | Upserts the person. First call creates one owner (`kind` `person`, `org_id` null) and one `member` membership. Concurrent first calls still create exactly one. Returns `person`, `owners` (`id`, `kind`, `name`, `org_id`, `role`) and `devices`. |
| `POST /v1/devices` | `{id, name, platform}`; `id` must equal `X-Bridge-Device` (else `400`), so a device registers only itself. `201` when created, `200` when it already is the caller's (name, platform and session updated). An id bound to another person or revoked is refused by the header check (`401`); `409 device_taken` and `409 device_revoked` remain for races. |
| `GET /v1/devices` | The caller's devices, revoked ones included with `revoked_at`. |
| `DELETE /v1/devices/{id}` | Sets `revoked_at` on the caller's device; idempotent. Someone else's or unknown → `404`. |
| `POST /v1/owners/{owner_id}/records:push` | `{device_id, changes:[{collection, id, scope_key, schema_version, payload, base_rev, deleted}]}`. `device_id` must equal the header. Per change, in order: `applied` with new `rev` and `seq`, `stale` with current `rev`, or `refused` with a `reason`. `base_rev` 0 creates. |
| `GET /v1/owners/{owner_id}/records?after=&limit=` | Records with `seq > after`, ascending, tombstones included, plus `next_after` and `has_more`. `after` defaults to 0, `limit` to 500. A page also stops once its payloads pass 4 MiB of UTF-8 (always at least one record), so a full page never nears the RPC or isolate memory limits. |
| `DELETE /v1/owners/{owner_id}` | Personal owner, by its sole member only (another kind → `403 not_personal`; a personal owner inside an organization → `403 org_managed`, which organization policy decides in O3). Wipes every record and blob, then the owner's storage; marks the owner deleted and drops its membership. Person and devices stay. The next `GET /me` creates a fresh personal owner with a new id. |

### Push rules

- `base_rev` equal to the stored `rev` (0 when absent) → `applied`, `rev + 1`,
  `seq` = next value of a counter that only goes up.
- Otherwise → `stale` with the current `rev` (0 when absent); nothing changes.
- `deleted: true` writes a tombstone: `deleted_at` set, `payload` cleared.
  Pull returns it. A later push with the tombstone's `rev` revives the record.
- `refused` reasons: `invalid_collection` (not `^[a-z][a-z0-9_]{1,31}$`),
  `invalid_id`, `invalid_scope_key` (not `account` or
  `project:{owner}/{repo}`), `invalid_schema_version`, `payload_too_large`
  (JSON over 65,536 bytes), `payload_required` and `locked`. C1 also refused
  every change to an owner with an `org_id` as `audit_required`; C5
  (`testing/test-cloud-org-readiness-proof.md`) replaced that with role
  checks and an audit row per write.
- More than 100 changes, or a pull `limit` over 500 → `400`.
- A body over 8 MiB → `413`, counted while it streams, so a body without
  `Content-Length` is cut off rather than buffered whole.
- After a wipe, the store refuses everything, so a racing push cannot land.

### Tenancy

- Every owner route checks membership in D1 before touching storage. Not a
  member, deleted owner, or nonexistent id → the same `404
  {"error":"not_found"}`.
- An owner with an `org_id` is served only if the caller is also a member of
  that organization's `org` owner (rule 3), on `/me` and on owner routes.

### Logging

- One structured line per request: route template, method, status, error code,
  duration. Never a token, header value, payload, email, name or record id.

### Isolation

- Nothing in `src/` or `src-tauri/` imports from `cloud/`. The root
  `tsc -b`, `vitest`, and `bun run lint` do not see `cloud/`.

## Unit Tests

`cloud/test/` (Vitest, `@cloudflare/vitest-plugin`, the renamed `@cloudflare/vitest-pool-workers`):

- `auth.test.ts`
  - forged signature → 401, no rows
  - expired token → 401, no rows
  - wrong issuer → 401, no rows
  - `client_id` outside the allowlist → 401, no rows, no WorkOS fetch
  - missing token, malformed token, missing `sub`, missing `exp` → 401
  - non-RS256 (HS256) token → 401
  - JWKS cached across requests; unknown `kid` triggers one refetch then 401;
    rotated key accepted after refetch
  - WorkOS down with nothing cached → 503
- `migrations.test.ts`
  - every contract table and column exists, `persons.managed_org_id` included
  - `audit_events` refuses UPDATE and DELETE
  - `owners` refuses a non-personal owner with null `org_id`
- `owner-store.test.ts` (direct DO calls via `runInDurableObject`)
  - `seq` only goes up across creates, updates and deletes
  - wipe leaves no record or blob row; later calls refused

## Integration / Functional Tests

`cloud/test/api.test.ts`, full Worker through `SELF.fetch`, one test per
acceptance line plus the extras from the issue:

- two `GET /me` calls (and two concurrent ones) → one person, one owner, one
  membership
- push on device A, pull on device B → same records in `seq` order
- stale `base_rev` → `stale`, record unchanged
- delete → tombstone returned by a later pull
- person A cannot read, push to or delete B's owner; each gets the same 404 as
  a random id
- `DELETE /owners/{id}` → store empty, later pull 404, next `/me` new owner
- oversize payload → `refused payload_too_large`
- bad collection name → `refused invalid_collection`
- 101 changes → 400; pull `limit=501` → 400
- unknown body field and unknown query parameter → 400
- revoked device → 401 on every later call; the same session under a new
  device id → 401 on `/me`, register and pull; another session still works
- register with `body.id` different from the header → 400
- device bound to another person → 401 as header, register refused
- signing back in on a device (new `sid`) keeps it working
- personal owner inside an organization → delete `403 org_managed`,
  records intact
- 300 records of about 60 KB each containing `→` → default pull is `200`
  with `has_more`, and paging returns all 300
- body over 8 MiB streamed without `Content-Length` → 413 before it is read
  whole
- two interleaved pushes to one record from two devices with the same
  `base_rev` → one `applied`, one `stale`
- org owner without org membership → hidden from `/me` and 404 on routes;
  with it, as a plain member → push `403 role_required`
- log capture across the whole suite contains no token, payload marker or email

## Smoke Tests

- `cd cloud && npm test` green.
- `cd cloud && npx wrangler dev` starts locally; `curl /v1/me` without a token
  → 401 JSON.

## E2E Tests

N/A — the desktop client that calls this API is C2 (#1225). No deploy in this
slice: staging and production need the maintainer's Cloudflare account.

## Manual / cURL Tests

```bash
cd cloud && npm ci && npx wrangler d1 migrations apply DB --local
npx wrangler dev --port 8787 &
curl -s -i http://127.0.0.1:8787/v1/me -H 'X-Bridge-Device: dev_local_0001'
# HTTP/1.1 401, {"error":"unauthorized"}
curl -s -i http://127.0.0.1:8787/v1/me -H 'Authorization: Bearer not.a.jwt' -H 'X-Bridge-Device: dev_local_0001'
# HTTP/1.1 401, {"error":"unauthorized"}
curl -s -i http://127.0.0.1:8787/nope
# HTTP/1.1 404, {"error":"not_found"}
```

## Repo checks

- `cd cloud && npm run lint && npm run typecheck && npm test`
- root `bun run lint`, `bunx tsc -b`, `node --test scripts/test/*.test.mjs`
  (the isolation test lives there) stay green.
