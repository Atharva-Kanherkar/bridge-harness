# feat/telemetry-capture-policy: Test Contract

TD1 of the Team Dashboard epic (#1424), issue #1425: the capture policy for
agent telemetry. Nothing is collected or sent by this branch; that is TD3
(#1427). Mutation testing and fuzzing are skipped (standing decision: only for
risky parsers or security boundaries; the glob and policy parsers here are
small, enumerated and covered case by case).

## Functional Behavior

### Levels

| Level | Name | Adds |
| --- | --- | --- |
| 0 | Off | Nothing leaves the Mac (default) |
| 1 | Usage | Sessions, turns, tokens, cost, models, harness, plan limit readings, active minutes, repository name |
| 2 | Activity | Tool, MCP server, skill and subagent names with outcome and duration, approvals, linked PRs |
| 3 | Prompts | The text of the person's own prompts, secrets stripped on the Mac |
| 4 | Transcripts | Agent replies and tool input and output, secrets stripped, size capped |

### Cloud policy keys (`PublicPolicy`, policy `version` stays 1)

- `telemetry_level`: `0..4`, default `0`. Anything else stored reads as `0`.
- `telemetry_scope`: `{ "repositories": string[] | null }`, default `{ "repositories": null }` (every repository). Applies to levels 2 to 4 only; level 1 is never scoped.
  - An entry is `owner/name`, exactly one `/`, each side 1 to 100 of `[A-Za-z0-9._-*]`, no `**`. Saved lowercased, duplicates dropped, order kept. At most 50 entries.
  - `*` matches any run of characters within one side (never `/`). Matching is case-insensitive. `[]` is allowed: no repository gets more than Usage.
  - A missing or unknown repository never matches a non-null scope.
- `telemetry_member_visibility`: `"own" | "team_totals" | "org_totals"`, default `"own"`.
- `telemetry_content_readers`: `"org_admins" | "org_and_team_admins"`, default `"org_admins"`.
- `telemetry_retention_days`: integer 30 to 730, default 180.
- Stored garbage for any key reads as that key's default, except `telemetry_scope`: a damaged stored scope reads as `[]` (no repository), so a damaged value never widens what is recorded. An absent scope is the default, `null`.

### Team ceiling

- Stored in `organizations.policy.team_telemetry_level[team_owner_id]`, beside `team_share_approval`.
- Set with `telemetry_level` (`0..4` or `null` to follow the organization) on `POST /v1/organizations/{org}/teams` and `PATCH .../teams/{team}`.
- Only `org_owner` / `org_admin` may send it: a team admin or member gets `403 role_required`.
- A value above the organization's current `telemetry_level` is `400 team_level_above_org`. A team never raises.
- A parent team's ceiling also caps every team inside it.
- `TeamView` gains `telemetry_level: number | null` (the team's own ceiling).
- Deleting a team drops its ceiling.

### Effective level

`effectiveTelemetry(policy, teamIds, managed)` →
`{ level, repositories }`:
- `managed === false` (a guest, or a person another org manages): level 0.
- Otherwise `min(org level, ceiling of each team in teamIds)`. Callers pass the person's teams and their parent teams.
- `repositories` is the org's scope.
- Examples (acceptance): org 3, team A ceiling 1: a person only in A has 1; a person in A and in B (no ceiling, so 3) has 1. Org 3, parent team P ceiling 2, sub-team S no ceiling: a person in S only has 2.

### Roles and audit

- `PATCH /v1/organizations/{org}/policy` by a member or team admin is `403 role_required` (any key, telemetry included).
- Each policy change touching a telemetry key appends one `policy.telemetry_changed` row with `detail.before` and `detail.after` holding only the five telemetry keys. A change touching non-telemetry keys still appends `policy.update` with only those keys' before/after. A change touching both appends both, in one batch.
- A team ceiling change appends `policy.telemetry_changed` with `detail = { team_owner_id, before, after }` (`before`/`after` are the ceiling or `null`), target the team.
- A PATCH that changes nothing writes nothing.
- `policy.telemetry_changed` is in `AUDIT_ACTIONS` and filterable in the audit log.

### `/v1/me`

The organization's own owner view carries `telemetry: { level, repositories }`: the calling person's effective telemetry in that organization (0 for a guest).

### Console

- Policy screen gets an "Agent telemetry" section:
  - Level as a five-step radio group. Each step lists exactly what it adds (copy from the table above).
  - Repository scope: "Every repository" / "Only these repositories" + one glob per line; disabled-looking hint that it applies to Activity and above.
  - "Members can see": Their own usage / Their team's totals / The organization's totals.
  - "Prompts and transcripts readable by": Org admins / Org admins, and team admins for their own teams.
  - Retention in days (30 to 730).
- "Review changes" lists one sentence per changed telemetry key.
- Raising the level to 3 or 4 requires typing the level's name (`prompts` / `transcripts`) in the confirm dialog before Save is enabled. Lowering, or other keys, need no typing.
- Team page: "Most this team records" select (Follow the organization, or Off up to the org's level), org admins only.

### Device

- `cloud_sync::policy::OrgPolicy` parses the five keys (absent or invalid → defaults).
- `/v1/me` org owner `telemetry` parsed; stored per person in a new local table (migration 130) with `org_id`, `org_name`, `level`, `repositories`, `acknowledged_level`.
- `effective_telemetry(db, person_id)` → `{ org_id, org_name, level, repositories }`; level 0 when no organization manages the person, when the managing org sent no `telemetry`, and never above the org policy's own `telemetry_level` (belt and braces).
- `EffectiveTelemetry::records(level, repo)`: level ≤ effective, and for level ≥ 2 the repo matches the scope (same glob rules as the cloud).
- Notice: pending when effective level > acknowledged level. Lowering moves the acknowledged level down to the new level (so a later rise notifies again) and shows nothing. Acknowledging stores the current level. A different managing org starts at 0. Leaving management clears the row.
- Protocol 1.92: `SyncStatus.telemetry?: { organizationName, level, repositories?, noticePending }` (present only for a managed person while sync is available) and `sync/acknowledge_telemetry_notice` → `SyncStatus`.

### Settings (desktop)

- Under "Managed account", a read-only row:
  - level 0: "{Org} does not record your agent work."
  - level ≥ 1, scope null: "{Org} records: Usage, Activity, Prompts" (names of levels 1..level).
  - level ≥ 2 with a scope: "{Org} records: Usage everywhere; Activity, Prompts in acme/*, acme-labs/*". With `[]`: "{Org} records: Usage".
- "See what is recorded" expands a list of what each recorded level includes.
- When `noticePending`: a region "{Org} now records more of your agent work" listing what the current level records, and "Got it" → `acknowledgeTelemetryNotice`. Lowering never shows it.
- Semantic tokens only, so the row reads in light and dark.

## Unit Tests

Cloud (`cloud/test/telemetry-policy.test.ts`, Vitest in the Workers runtime):
- `publicPolicy` fills the five defaults on `{}` and on garbage values.
- `parsePolicyPatch` accepts each valid value and rejects: level 5, -1, 1.5, "1"; retention 29, 731, 100.5; unknown visibility/readers; scope not an object, extra keys, repository without `/`, two `/`, `**`, empty side, bad characters, > 50 entries, > 100 chars a side. Lowercases and dedupes.
- `repositoryMatches`: `acme/*` matches `Acme/api`, not `acme-labs/api`, not `acme/api/x`; `*/api` matches `x/api`; null scope matches anything; `[]` matches nothing; missing repo vs non-null scope is false.
- `effectiveTelemetry`: defaults to 0; guest 0; the three acceptance examples above; ceiling above org has no effect.

Console (`cloud/admin/src/screens/PolicyScreen.test.tsx`, `TeamScreen.test.tsx`):
- Each level step lists its copy; changing level sends only `telemetry_level`.
- Raising to 3 keeps Save disabled until `prompts` is typed; to 4 until `transcripts`; lowering 3 → 1 needs no typing.
- `changeSentences` covers every telemetry key.
- Scope editor sends a lowercased list; "Every repository" sends `null`.
- Team ceiling select sends `telemetry_level` and is absent for non-org-admins.

Device (Rust, `cloud_sync::policy` and `cloud_sync::tests`):
- `OrgPolicy` parses the cloud shape including the five keys; garbage → defaults.
- Glob matcher: same table as the cloud test.
- `effective_telemetry`: unmanaged → Off; managed without `telemetry` → Off; server level capped by the policy level.
- Notice watermark: rise → pending; acknowledge → not pending; lower → not pending and watermark lowered; rise again → pending; new org → pending from 0.

Desktop (`src/components/settings/AccountPage.test.tsx`):
- The row text for level 0, level 3 with null scope, level 3 with `acme/*`, and `[]`.
- "See what is recorded" lists the recorded levels.
- Notice shows when pending, "Got it" calls `acknowledgeTelemetryNotice` once and hides it; not shown when not pending.
- Renders under `.dark` with the same semantic classes (no hardcoded colors).

## Integration / Functional Tests

Cloud (`cloud/test/telemetry-policy.test.ts`, real local D1):
- A fresh org's `GET /policy` reads `telemetry_level: 0` and every default.
- Member and team admin `PATCH /policy {telemetry_level: 1}` → 403; org admin → 200.
- Org admin raises to 3 with a scope: one `policy.telemetry_changed` row with before/after; no `policy.update` row. A PATCH of `personal_sync` and `telemetry_level` together writes both rows.
- Team ceiling: org admin sets team ceiling 1 → 200 and `TeamView.telemetry_level = 1`; team admin → 403; ceiling 4 on an org at 3 → 400 `team_level_above_org`; audit row has team id, before null, after 1.
- `/v1/me` for: person only in the capped team → level 1; in the capped team and another team → 1; in a sub-team of a capped parent → the parent's ceiling; a guest (member not managed) → 0.
- Deleting a team drops its ceiling from the stored policy.
- Audit filter `action=policy.telemetry_changed` returns those rows.

Device (`cloud_sync/tests`, fake cloud):
- A pass with a managed person stores the effective telemetry; `sync_status` shows it; acknowledging clears `noticePending`; lowering on the fake cloud then passing shows no notice; raising again notifies.
- A guest pass stores nothing (`telemetry` absent in status).

Protocol: `cargo test -p bridge-protocol` (generated artifacts match, 1.92 handshake). Shell: `cargo test -p bridge-deck --lib` unfiltered (command contract).

## Smoke Tests

- Local: `bun run admin:e2e` (Chromium against `wrangler dev` and a WorkOS stand-in) still passes, including the Policy screen.
- Staging after merge (deploy workflow runs its own smoke): `node cloud/scripts/smoke.mjs https://bridge-cloud-staging.agentclash.dev` and `node cloud/scripts/console-smoke.mjs https://bridge-admin-staging.agentclash.dev https://bridge-cloud-staging.agentclash.dev` pass.

## E2E Tests

- `bun run admin:e2e` covers the console in a real browser (light and dark, CSP). The new section must render without CSP or accessibility violations.
- Desktop end to end through a real org needs a managed WorkOS account; not available here. Covered by the fake-cloud integration tests above.

## Manual / cURL Tests

Against staging after deploy (no credentials available, so shape checks only):

```bash
# New and changed routes exist and still demand auth (401, never 404/500)
curl -s -o /dev/null -w "%{http_code}\n" -H 'x-bridge-device: dev_smoke_check_01' https://bridge-cloud-staging.agentclash.dev/v1/organizations/org_x/policy
curl -s -o /dev/null -w "%{http_code}\n" -X PATCH -H 'x-bridge-device: dev_smoke_check_01' https://bridge-cloud-staging.agentclash.dev/v1/organizations/org_x/policy
curl -s -o /dev/null -w "%{http_code}\n" -X PATCH -H 'x-bridge-device: dev_smoke_check_01' https://bridge-cloud-staging.agentclash.dev/v1/organizations/org_x/teams/own_x
# CORS preflight from the console origin for PATCH
curl -s -i -X OPTIONS -H 'Origin: https://bridge-admin-staging.agentclash.dev' -H 'Access-Control-Request-Method: PATCH' https://bridge-cloud-staging.agentclash.dev/v1/organizations/org_x/policy | head -5
```

Expected: 401, 401, 401, and a 204 allowing the console origin. The console at
`https://bridge-admin-staging.agentclash.dev` loads in Chromium with no console
errors and the deployed bundle contains the "Agent telemetry" copy.
