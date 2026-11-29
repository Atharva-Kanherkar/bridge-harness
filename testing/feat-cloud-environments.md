# feat-cloud-environments — Test Contract

Slice E1 of the Bridge Cloud epic: two deployments of the Cloud API in
`cloud/` that share nothing. Staging is for our own checks, production is for
people.

| | Staging | Production |
| --- | --- | --- |
| Hostname | `bridge-cloud-staging.agentclash.dev` | `bridge-cloud.agentclash.dev` |
| Worker | `bridge-cloud-staging` | `bridge-cloud-production` |
| D1 database | `bridge-cloud-staging` | `bridge-cloud-production` |
| Deploys | push to `main` touching `cloud/**`, or a manual run | manual run from `main`, maintainer approval |
| `WORKOS_CLIENT_IDS` | `client_01M8G5755TG899Y2HVX4JZYZG2` | the same |

## Functional Behavior

### `cloud/wrangler.jsonc`

- `env.staging` and `env.production` each declare their own `name`, `vars`,
  `d1_databases` (binding `DB`, distinct `database_name` and real
  `database_id`), `durable_objects` (binding `OWNER_STORE`, class
  `OwnerStore`) and `routes` with exactly one `custom_domain: true` pattern
  for their hostname. Nothing about one environment names the other's
  resources.
- `workers_dev` and `preview_urls` are `false` in both, so neither is reachable
  on a `workers.dev` address.
- `WORKOS_CLIENT_IDS` is set (non-empty) in both.
- The top level stays local development only: no routes, placeholder database
  id, empty allowlist.
- No token, key or secret appears in the file.

### Smoke check (`cloud/scripts/smoke.mjs <base-url>`)

- Passes when `GET <base>/v1/me` with no token answers `401` with body
  `{"error":"unauthorized"}` and `cache-control: no-store`, and `GET
  <base>/v1/smoke-unknown-path` answers `404 {"error":"not_found"}`.
- Fails on any other status or body, a missing `no-store`, or a network error
  after its retries. It retries a few times with a delay, because a new custom
  domain's certificate can take a minute to come up.
- Sends no credentials and writes nothing.
- Exit code 0 on pass, 1 on fail, with one line saying which check failed.

### `.github/workflows/cloud-deploy.yml`

- `push` to `main` with `paths: cloud/**` deploys **staging** only.
- `workflow_dispatch` with an `environment` choice (`staging`, `production`)
  deploys the chosen one. Production is refused unless the run is on
  `refs/heads/main`.
- The job uses the GitHub environment `cloud-<env>` (`cloud-staging`,
  `cloud-production`). The prefix keeps them apart from the `Production` and
  `Preview` environments the Vercel integration already uses; GitHub matches
  environment names case-insensitively. `cloud-production` requires the
  maintainer's approval and allows `main` only.
- Steps, in order: sparse checkout of `cloud/`, Node 22, `npm ci`, lint,
  typecheck, tests, `wrangler d1 migrations apply DB --env <env> --remote`,
  `wrangler deploy --env <env>`, smoke check against that environment's
  hostname. A failing gate stops the run before migrations.
- `CLOUDFLARE_API_TOKEN` comes from `secrets` only, and only in the `env:` of
  the steps that need it. `CLOUDFLARE_ACCOUNT_ID` comes from `vars`.
- One run per environment at a time (`concurrency` keyed by environment,
  `cancel-in-progress: false`), so a deploy is never cut off midway.
- Top-level `permissions: contents: read`.

### GitHub settings

- Environments `cloud-staging` and `cloud-production` exist.
  `cloud-production` has a required reviewer (the maintainer) and a deployment
  branch policy of `main` only. `cloud-staging` allows `main` only. Vercel's
  `Production` and `Preview` environments are untouched.
- Repository variable `CLOUDFLARE_ACCOUNT_ID` is set.
- `CLOUDFLARE_API_TOKEN` is set by the maintainer in both `cloud-*`
  environments; this PR does not set or read it.

### Live

- D1 `bridge-cloud-staging` and `bridge-cloud-production` exist in the
  account. Staging has migration `0001_directory.sql` applied; production gets
  it on its first approved run.
- `https://bridge-cloud-staging.agentclash.dev` serves the Worker: the smoke
  check passes against it.

## Unit Tests

`scripts/test/cloud-deploy.test.mjs` (node:test, part of `npm run test:release`):

- `wrangler environments are separate` — distinct names, database names and
  ids, hostnames; ids are not the placeholder; bindings `DB` and `OWNER_STORE`
  present in each.
- `no workers.dev or preview URLs` — `workers_dev` and `preview_urls` false in
  both environments.
- `each environment has one custom domain for its own hostname`.
- `allowlist set in both, top level left for local dev`.
- `no secret-looking value in wrangler.jsonc`.
- `workflow triggers` — push to `main` with `cloud/**`; dispatch choice of
  `staging` and `production`.
- `production only from main` — the job's guard names `refs/heads/main` for
  production.
- `gate before migrations before deploy before smoke` — step order.
- `token only from secrets, only in step env` — no `secrets.` outside `env:`
  blocks; account id from `vars`.
- `no cancel in progress` — concurrency keyed by environment.
- `smoke passes on 401 + 404` and `smoke fails on 200, wrong body, missing
  no-store, network error` — against a stubbed `fetch`, with retries cut to
  zero delay.

## Integration / Functional Tests

- `cd cloud && npx wrangler deploy --env staging --dry-run` and the same for
  production: both build and package with the real bindings.
- `cd cloud && npm run lint && npm run typecheck && npm test`: still green
  (the Worker code does not change).

## Smoke Tests

- `node cloud/scripts/smoke.mjs https://bridge-cloud-staging.agentclash.dev`
  passes after the first staging deploy.
- `node cloud/scripts/smoke.mjs http://127.0.0.1:8787` passes against
  `wrangler dev`.

## E2E Tests

N/A for this slice. Signing in to staging from a dev build and syncing a
record needs C2 (#1225). The production hostname is checked after its first
approved run, which can only happen once the workflow is on `main`.

## Manual / cURL Tests

```bash
curl -s -i https://bridge-cloud-staging.agentclash.dev/v1/me -H 'X-Bridge-Device: dev_manual_0001'
# HTTP/2 401, cache-control: no-store, {"error":"unauthorized"}
curl -s -i https://bridge-cloud-staging.agentclash.dev/nope
# HTTP/2 404, {"error":"not_found"}
curl -s -o /dev/null -w '%{http_code}\n' https://bridge-cloud-staging.<account>.workers.dev/v1/me
# not served: workers.dev is off
cd cloud && npx wrangler d1 migrations list DB --env staging --remote
# 0001_directory.sql applied
gh api repos/Atharva-Kanherkar/bridge-harness/environments/cloud-production --jq '.protection_rules[].type'
# required_reviewers, branch_policy
```

## Repo checks

- root `bun run lint`, `bunx tsc -b`, `node --test scripts/test/*.test.mjs`.
- `cd cloud && npm run lint && npm run typecheck && npm test`.
