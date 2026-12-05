# feat/admin-console — Test Contract

Issue #1233 (slice O4 of #1223): a web console where org owners and org admins
manage teams, people, sign-in, policy, rules and the audit log. It is a thin
screen over the same API the desktop uses and adds no power of its own.

## Functional Behavior

### Hosting (Worker)

- The console is a static React app in `cloud/admin/`, built to
  `cloud/admin/dist` and served by the same Worker through a Workers Static
  Assets binding (`ASSETS`, `run_worker_first: true`, single-page fallback).
- `ADMIN_ORIGIN` (var) is the console's origin; `API_ORIGIN` (var) is the
  API's. Staging: `https://bridge-admin-staging.agentclash.dev` and
  `https://bridge-cloud-staging.agentclash.dev`. Production:
  `https://bridge-admin.agentclash.dev` and
  `https://bridge-cloud.agentclash.dev`.
- A request whose origin is `ADMIN_ORIGIN`:
  - `GET`/`HEAD` serves the console's files (unknown paths get `index.html`);
    any other method is 405.
  - `/v1/...` is not the API there: 404, never routed to a handler.
  - Every response carries a strict CSP:
    `default-src 'none'; script-src 'self'; style-src 'self';
    img-src 'self' data:; font-src 'self'; connect-src <API_ORIGIN>
    <WorkOS API>; base-uri 'none'; form-action 'none';
    frame-ancestors 'none'; manifest-src 'self'`, plus `nosniff`,
    `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
    `Cross-Origin-Opener-Policy: same-origin`, a `Permissions-Policy` that
    turns off camera, microphone and geolocation, and HSTS on https.
  - HTML pages carry `<meta name="bridge-console" content="{json}">` with
    `api`, `client_id` (first of `WORKOS_CLIENT_IDS`) and `workos` (the WorkOS
    API base), written by the Worker so one build serves both environments.
- Any other origin never serves console files: the API answers as before.
- With `ADMIN_ORIGIN` unset there is no console and no CORS.

### CORS (Worker)

- An API request with `Origin: <ADMIN_ORIGIN>` to a WorkOS-authenticated route
  gets `Access-Control-Allow-Origin: <ADMIN_ORIGIN>`, `Vary: Origin` and
  `Access-Control-Expose-Headers: content-disposition`, on success and on
  error responses alike. No `Allow-Credentials`: the console sends a bearer
  token, never cookies.
- A preflight (`OPTIONS` with `Access-Control-Request-Method`) from
  `ADMIN_ORIGIN` to a path that matches a route answers 204 with the methods
  that path accepts, `Access-Control-Allow-Headers: authorization,
  content-type, x-bridge-device, x-bridge-profile`, and
  `Access-Control-Max-Age: 600`.
- Any other origin, or no origin, gets no CORS header, and its preflight is
  the existing 405 or 404. Phone routes and the WorkOS webhook never get CORS
  headers.

### Local WorkOS stand-in (Worker)

- `WORKOS_API_BASE` (var, unset in staging and production) replaces
  `https://api.workos.com` for token keys and WorkOS API calls, and is honoured
  only when it is an `http://` URL on `127.0.0.1`, `localhost` or `[::1]`.
  Anything else is ignored, so a misconfigured var can never point production
  at another host. Used by the browser tests only.

### New and changed API (Worker)

- `GET /v1/organizations/{org_id}/people`: org owner and org admins only;
  anyone else (team admin, member, non-member) 404. Answers
  `{ people: [{ person_id, email, name, role, source, managed,
  directory_managed, created_at, teams: [{ owner_id, name, role, source,
  directory_managed }] }] }`: every member of the org owner, with each live
  team membership in that organization. `managed` is true when the
  organization manages the person (their directory or SSO).
  `directory_managed` is the API's own rule for a membership hand edits are
  refused on (`409 directory_managed`): a directory-sourced membership, or a
  managed person's place in the organization. Ordered by when they joined.
- `GET /v1/organizations/{org_id}/sign_in`: org owner and org admins only;
  anyone else 404. Answers `{ domains: [{ domain, verified }],
  connections: [{ type, state, name }] | null,
  directories: [{ type, state, name }] | null }`. Domains come from D1;
  connections and directories from WorkOS with the server key, ids left out.
  WorkOS not configured, or not reachable: `null` for both lists, domains
  still answer.
- `GET /v1/organizations/{org_id}/teams` gains `directory_managed` on each
  team (true when a directory group owns it).

### Sign-in (console)

- Authorization code with PKCE (S256) against AuthKit as a public client: the
  console redirects to `<workos>/user_management/authorize` with
  `provider=authkit`, `redirect_uri=<ADMIN_ORIGIN>/callback`, a random
  `state` and the challenge. The verifier, state and the page to return to sit
  in `sessionStorage` only until the callback, which checks `state` and removes
  them.
- The code is exchanged at `<workos>/user_management/authenticate` with
  `client_id`, `code` and `code_verifier`. The access and refresh tokens live
  in memory only: nothing in `localStorage`, `sessionStorage` or cookies.
  The access token is refreshed a minute before it expires, and once on a
  401 `unauthorized`. A reload signs in again through AuthKit.
- The console registers itself as a device (`platform: "web"`,
  name `Admin console`) with an id kept in `sessionStorage` for the tab, and
  sends it as `X-Bridge-Device`. `401 device_revoked` signs out and says the
  session was ended from another device.
- The access token goes only to `API_ORIGIN`; the API client refuses any
  other origin. The code, verifier and refresh token go only to WorkOS.
- Sign out clears memory and goes to WorkOS's session logout with
  `return_to=<ADMIN_ORIGIN>/`.

### Shell (console)

- After sign-in the console reads `GET /v1/me`, sending the signed-in
  person's email and name from WorkOS as `X-Bridge-Profile` display hints, as
  the desktop does, so People shows a name. The organizations it offers
  are the `org` owners where the caller is `org_owner` or `org_admin`.
- None: a page that says the console is for organization admins, with sign
  out, and no organization data (no further API call).
- One: opens it. Several: an organization picker in the header; the chosen
  organization is in the URL (`/{org_id}/{screen}`).
- Screens: Teams, People, Sign-in and directory, Policy, Rules, Audit log.
- One loading state per screen through the desktop skeleton kit: no spinner,
  no loading copy. A refused call shows the API's reason in plain words
  (a fixed map from error code to sentence; unknown codes get a generic
  line), never a raw code alone.
- Light and dark follow the system, through the desktop's tokens
  (`src/index.css`) and UI kit (`src/components/ui`), imported, not copied.

### Teams

- A tree: top-level teams, each with its child teams (one level).
- Create (name, optional parent among top-level teams): `POST .../teams`.
- Rename: `PATCH .../teams/{id}` with `name`.
- Delete: a dialog. A team with child teams or members warns that its child
  teams, memberships and records go too, and sends `?cascade=true`; an empty
  team sends no cascade. One `DELETE` per confirm.
- A directory team (`directory_managed`) has no rename or delete and says
  its identity provider manages it.

### People

- One row per person from `GET .../people`: name, email, org role, teams with
  their team role.
- Invite (email, org role, optional team and team role): one
  `POST .../invitations`; success says the invitation was sent.
- Change org role: one `PATCH /v1/owners/{org owner}/members/{person}`.
- Remove from the organization: a confirm dialog, then one
  `DELETE /v1/owners/{org owner}/members/{person}`.
- A membership with `directory_managed` has no role change or remove, and
  says the company's directory manages it.
- The caller's own row cannot remove itself here.

### Sign-in and directory

- Verified and pending domains, SSO connections and directories with their
  state, from `GET .../sign_in`. `null` lists say the status is unavailable.
- Buttons for single sign-on, directory sync and domain verification each
  make one `POST .../admin_portal` with that intent and open the link in a new
  tab (`noopener`).

### Policy

- The four keys from O3, each with one plain sentence: which collections may
  sync, about-me memory, personal sync, sharing needs a team admin.
- Saving opens a confirm step listing, in plain words, what changes for
  members (only the keys that differ). Confirming sends one
  `PATCH .../policy` with only the changed keys. Nothing changed: no save.
- After a save the Audit log screen shows the `policy.update` row.
- "Remove records the policy forbids": a confirm, then one
  `POST .../policy/remove_records`; shows the counts it removed.

### Rules

- The organization's own live taste rules from
  `GET /v1/owners/{org owner}/records` (all pages), with body, kind and
  whether it is locked.
- Lock and unlock: one `POST .../records/taste_rule/{id}/lock|unlock`; the
  row shows the new state from the answer.

### Audit log

- Rows from `GET .../audit`, newest first: time, who (name or email from
  People, else the id), action in plain words, target.
- Filters: person, action (every action in `AUDIT_ACTIONS`), from and to
  dates (UTC day bounds, `to` exclusive of the next day). Changing a filter
  reloads the first page; "Load more" follows `next_after`.
- Export CSV or JSONL sends the same filters to `.../audit/export` and
  downloads the file with the name the API gives. The list then reloads, so it
  shows the export's own `audit.export` row.

## Unit Tests

Worker (`cloud/test/admin-console.test.ts`):
- `console_host_serves_the_app_with_strict_headers`: `/` and `/teams` on the
  console origin are HTML with the CSP above, the other headers, and the
  `bridge-console` meta; `POST /` is 405.
- `console_host_never_serves_the_api`: `/v1/me` on the console origin is 404
  without reaching auth.
- `api_host_never_serves_console_files`: `/` and `/index.html` on the API
  origin are the API's 404.
- `cors_allows_the_console_origin_only`: preflight from the console origin is
  204 with methods and headers; from another origin no CORS header; a real
  request from the console origin carries ACAO on 200 and on 401.
- `cors_skips_phone_and_webhook_routes`.
- `workos_api_base_is_loopback_only`: a loopback base is used for keys; an
  https or non-loopback base is ignored.
- `people_lists_members_with_teams_for_admins_only`: owner and admin see
  every member with team memberships, `source` and `managed`; team admin,
  member and outsider get 404.
- `sign_in_lists_domains_and_workos_status`: domains with `verified`;
  connections and directories from the WorkOS stub without ids; WorkOS
  failing gives `null` lists and still the domains; non-admin 404.
- `teams_carry_directory_managed`.

Console (`cloud/admin/src/**/*.test.ts(x)`, jsdom, `createRoot` + `act` as in
the desktop):
- `auth`: PKCE challenge is the S256 of the verifier; the authorize URL has
  every parameter; the callback refuses a wrong `state`; tokens never reach
  `localStorage` or `sessionStorage`; refresh before expiry; one retry on
  401.
- `api`: refuses a URL outside the API origin; sends bearer and device
  headers; maps error codes to plain sentences; unknown code gets the generic
  line.
- `Shell`: member-only caller sees the admins-only page and no other request
  is made; one admin org opens; two show a picker.
- `TeamsScreen`: tree order; create, rename and delete each send one request
  with the right body; cascade warning and `?cascade=true` only for a
  non-empty team; directory team has no actions.
- `PeopleScreen`: role change and remove send one request each; directory row
  has neither and says why; invite body; refusal shown in words.
- `SignInScreen`: domains and statuses; each portal button posts its intent
  once and opens the link with `noopener`; `null` lists say unavailable.
- `PolicyScreen`: confirm lists only changed keys in words; confirm sends one
  PATCH with only those keys; no change means no request; remove records
  shows counts.
- `RulesScreen`: only live taste rules from the org owner, all pages; lock and
  unlock each send one request and show the new state.
- `AuditScreen`: filters build the query; load more uses `next_after`; export
  uses the same filters and the API's file name, then reloads; the action list
  equals `AUDIT_ACTIONS` in `cloud/src/audit.ts`.
- Design rules: the console's source passes the same source checks as
  `src/designSystem.test.ts` (palette classes, raw colours, arbitrary text
  sizes, spinners and loading copy).

## Integration / Functional Tests

- Full cloud suite (`cd cloud && npm test`), lint and typecheck stay green.
- Console typecheck, tests and production build (`bun run admin:typecheck`,
  `bun run admin:test`, `bun run admin:build`).
- Desktop: `bun run lint`, full vitest, and `scripts/test/cloud-isolation`
  stay green (the app still never imports `cloud/`).

## Smoke Tests

- `node cloud/scripts/smoke.mjs <staging url>` after deploy.
- The console origin answers `/` with the CSP and the meta after deploy.

## E2E Tests

Playwright against `wrangler dev` (local D1 and Durable Objects) and a local
WorkOS stand-in (`cloud/admin/e2e/`), Chromium:
- Sign in through the stand-in's authorize page and land on the org.
- A member signs in and sees only the admins-only page.
- Change a member's role on People; the row and the audit log show it.
- Change the policy through the confirm step; Audit log shows
  `policy.update`.
- Export CSV and JSONL with a filter; the files hold exactly the rows the
  screen shows for that filter after it reloads.
- Every request that carries `Authorization` goes to the API origin.
- No CSP violation on any screen.
- axe-core on every screen in light and dark: no serious or critical issue.
- Screenshots: dark, light, and one dialog.

## Manual / cURL Tests

```bash
curl -sI https://bridge-admin-staging.agentclash.dev/ | grep -i "content-security-policy"
curl -s -o /dev/null -w "%{http_code}\n" https://bridge-admin-staging.agentclash.dev/v1/me   # 404
curl -si -X OPTIONS https://bridge-cloud-staging.agentclash.dev/v1/me \
  -H "Origin: https://bridge-admin-staging.agentclash.dev" \
  -H "Access-Control-Request-Method: GET" | grep -i access-control
curl -si -X OPTIONS https://bridge-cloud-staging.agentclash.dev/v1/me \
  -H "Origin: https://evil.example" -H "Access-Control-Request-Method: GET" | grep -ci access-control  # 0
```

WorkOS settings the maintainer adds per environment (listed in the PR):
redirect URI `<console>/callback`, allowed web origin `<console>`, and sign-out
redirect `<console>/`.
