# feat/org-policy-audit — Test Contract

Issue #1232 (slice O3 of #1223): organization policy, locked rules, and a
readable, exportable audit log. API and desktop effects only; the admin
console screens are O4.

## Functional Behavior

### Which owners a policy governs

An organization's policy governs the owners inside it: its org owner, its
teams, and the personal owner of every person it manages (a managed person's
own owner sits in the organization since O2). A guest's own owner has no
`org_id` and is never governed. No policy set means everything is allowed, as
before this slice.

### Policy (cloud)

- Stored in `organizations.policy` next to the internal keys it already holds
  (`pending_invites`, `team_share_approval`), as `version: 1` plus four keys:
  - `collections_allowed`: list of collection names, or `null` for all
    (default `null`);
  - `about_me_memory`: `allowed` | `off` (default `allowed`);
  - `personal_sync`: `allowed` | `off` (default `allowed`);
  - `share_needs_team_admin`: boolean (default `false`).
- `GET /v1/organizations/{org_id}/policy` answers `{ policy }` with all five
  fields (defaults filled in) to any member of the organization. Anyone else:
  404.
- `PATCH /v1/organizations/{org_id}/policy` takes any subset of the four keys.
  Unknown keys, wrong types, bad collection names, duplicates or more than 32
  names: 400. Org owner or org admin only; another member gets
  `403 role_required`; a non-member 404. A write that changes something
  leaves one `policy.update` audit row whose detail is
  `{ before, after }` (the public policy only). An unchanged write answers the
  policy and writes no row. Internal keys are never returned or overwritten.
- `GET /v1/me` lists each `org` owner with `policy` (the same public view),
  so devices learn it on every pass.
- `share_needs_team_admin` is the default for every team without its own
  setting: `GET .../teams` shows `share_requires_approval` from the team's own
  setting if set, else the policy default, and sharing into such a team
  follows the same answer.

### Server enforcement

- A push change to a governed owner is answered
  `{ status: "refused", reason }` without touching the store when:
  - the collection is not in `collections_allowed` →
    `policy_collections_allowed`;
  - the owner is a managed person's own owner and `personal_sync` is `off` →
    `policy_personal_sync`;
  - the owner is a managed person's own owner, the collection is `memory`, and
    `about_me_memory` is `off` → `policy_about_me_memory`.
  Other changes in the same push still apply, and results keep their order.
- `POST /v1/owners/{owner_id}/records:share` into a team whose organization
  does not allow the collection: `403 policy_collections_allowed`.
- With `personal_sync: off`, a pull of a managed person's own owner answers no
  records: `{ records: [], next_after: <after>, has_more: false }`.
- Turning a policy on deletes nothing. `POST
  /v1/organizations/{org_id}/policy/remove_records` (org owner or org admin)
  tombstones live records the current policy forbids in every governed owner
  (each tombstone gets a new `rev` and `seq`, so devices drop it on their next
  pull), answers `{ removed: { <collection>: <count> } }`, and writes one
  `policy.remove_records` audit row with those counts.

### Locked rules (cloud)

- `POST /v1/owners/{owner_id}/records/{collection}/{record_id}/lock` and
  `.../unlock`. Only on an `org` owner (a team or personal owner:
  `403 lock_org_only`), only by its org owner or org admin (a member who can
  read it: `403 role_required`; others 404). A missing or deleted record: 404.
- Locking or unlocking bumps the record's `rev` and `seq`, so the next pull
  carries the new `locked` flag, and writes one `record.lock` or
  `record.unlock` audit row (`{ collection, record_id }`). Repeating the same
  state answers the record and writes no row.
- A push over a locked record stays refused for everyone (`locked`), org
  admins included: unlock first. A push has no way to set `locked`.

### Audit log (cloud)

- One documented, fixed list of `action` values (`AUDIT_ACTIONS`), listed in
  `cloud/README.md`:
  `organization.create`, `team.create`, `team.update`, `team.rename`,
  `team.delete`, `team.archive`, `membership.add`, `membership.remove`,
  `membership.role_change`, `membership.leave`, `invitation.create`,
  `records.push`, `record.share`, `record.lock`, `record.unlock`,
  `device.revoke`, `owner.delete`, `person.manage`, `person.offboard`,
  `directory.event`, `admin_portal.link`, `policy.update`,
  `policy.remove_records`, `audit.export`.
- `GET /v1/organizations/{org_id}/audit?after=&actor=&action=&from=&to=&limit=`
  for org owner and org admin; a team admin, a member and an outsider get 404.
  Newest first (`at`, then `id`), `limit` 1 to 200 (default 50),
  `next_after` an opaque cursor or `null`. `actor` is a person id, `action`
  must be on the list, `from`/`to` are ISO times (inclusive `from`, exclusive
  `to`). Anything else: 400. Each event:
  `{ id, at, action, actor_person_id, actor_device_id, target_kind, target_id, detail }`
  with `detail` parsed.
- `GET /v1/organizations/{org_id}/audit/export?format=jsonl|csv` with the same
  filters, same roles. Streamed (read from D1 in pages, written as it goes),
  newest first. JSON Lines: one event per line. CSV: a header line, RFC 4180
  quoting, and a cell that starts with `=`, `+`, `-` or `@` gets a leading `'`.
  `content-disposition: attachment`. Before streaming it writes one
  `audit.export` row (`{ format, filters }`), which the export itself includes.
- Rows hold ids, kinds, keys, and before or after values of policy and roles
  only, never a record payload.
- No code path updates or deletes `audit_events` (the D1 triggers already
  refuse it).

### Desktop

- Each pass stores the policy of every organization `/me` lists (local
  migration 125, `sync_org_policy`), replacing what was there.
- For a managed person, a collection the managing organization blocks for
  their own owner (not in `collections_allowed`, `personal_sync: off`, or
  `memory` with `about_me_memory: off`):
  - is never gathered, queued, pushed or pulled for the personal owner;
  - has its switch turned off (and it stays off if the policy is lifted later);
  - shows on the Account page as off and disabled with:
    "Set by {organization}, which manages this account."
  - `sync/set_sync_collection` turning it on answers that line as an error.
- Records an organization shares still arrive for collections that
  organization allows, including ones it blocked for the person's own owner.
  A collection the organization does not allow is not pulled from its owners.
- A guest's switches and own owner are unaffected by any organization's
  policy.
- Sharing a taste rule into, or editing a shared rule of, an organization that
  does not allow `taste_rule` is refused on the device with "{organization}
  does not allow sharing taste rules." and nothing is sent.
- The new refusal reasons read in plain words in a collection's error.
- `SyncCollectionStatus` gains optional `policyReason`. Protocol 1.83
  (additive), schemas and `src/protocol/generated/protocol.ts` regenerated.
- Locked rules: resolution already never lets a team or personal record
  override or hide a locked organization rule, and a locked rule cannot be
  edited, paused or deleted on the device. The Taste view's line under a
  locked rule reads "Locked by {organization} · read-only".

## Unit Tests

### Cloud (`cloud/test/policy-audit.test.ts`)
- `policy_read_defaults_and_roles`: any member reads defaults; outsider 404.
- `policy_write_validates_and_audits`: unknown key, bad type, bad collection,
  duplicates, 33 names → 400; member 403; owner and admin write; one
  `policy.update` row with before and after; unchanged write adds no row;
  internal keys (`pending_invites`, `team_share_approval`) survive a write.
- `me_carries_policy_on_org_owners`.
- `share_needs_team_admin_is_the_team_default`: a team without its own setting
  follows the policy; a team with its own setting keeps it.
- `collections_allowed_refuses_pushes_and_shares`: a push of `memory` to a team
  and to a managed person's own owner is refused
  `policy_collections_allowed`; a `taste_rule` change in the same push applies;
  a share of a forbidden collection is 403.
- `personal_sync_off_refuses_managed_owner_only`: managed person's push
  refused `policy_personal_sync` and pull empty; a guest's own owner unaffected.
- `about_me_memory_off_refuses_memory_only`.
- `remove_records_tombstones_forbidden_and_audits`: counts, tombstones visible
  on pull, allowed records untouched, member 403, one audit row.
- `lock_unlock_org_records_only`: admin locks and unlocks (rev and seq bump,
  pull shows `locked`), push over locked refused even for admin, team owner
  `403 lock_org_only`, member 403, outsider 404, missing record 404, repeat is
  a no-op without a row.
- `audit_read_roles_filters_and_paging`: owner and admin read; team admin,
  member, outsider 404; filters by actor, action, from/to; bad filter 400;
  pages cover every row once, newest first.
- `audit_export_streams_10000_rows_in_order`: 10,000 rows, both formats, more
  than one chunk read, newest first, row count, CSV quoting and the formula
  guard, the export's own `audit.export` row.
- `every_audit_action_written_is_on_the_list`: scans `cloud/src` for dotted
  action literals written to `audit_events` and fails on one missing from
  `AUDIT_ACTIONS`; every listed action appears in `cloud/README.md`.
- `no_update_or_delete_of_audit_events`: greps `cloud/src` for
  `UPDATE audit_events` and `DELETE FROM audit_events`.
- Existing suites stay green; `org-readiness` still pins one migration and the
  Durable Object schema.

### Desktop Rust (`bridge-core`)
- `cloud_sync::tests::org`:
  - `a_managed_persons_blocked_collection_is_not_queued_and_its_switch_turns_off`
    (`collections_allowed` without `memory`: no memory push, switch off,
    status `policyReason`, `set_sync_collection` refused);
  - `personal_sync_off_keeps_team_records_arriving` (no personal push or pull,
    every switch off, team taste rules still pulled);
  - `a_guest_is_unaffected_by_the_orgs_policy`;
  - `sharing_a_rule_into_an_org_that_forbids_taste_rules_is_refused_locally`;
  - `a_policy_refusal_reads_in_plain_words`.
- `cloud_sync::effective` / `orgs`: a locked org rule beats a conflicting team
  and personal rule, and pausing, editing or deleting it is refused (existing
  tests checked, added where missing).
- Store migration 125 test.
- `bridge-protocol`: 1.83 additive test, schema drift test.

### UI (vitest)
- `AccountPage.test.tsx`: a collection with `policyReason` renders its switch
  off and disabled with the line.
- `TasteRules.test.tsx`: a locked org rule reads "Locked by {name} · read-only".

## Integration / Functional Tests
- The cloud tests drive every flow through the Worker (`exports.default.fetch`)
  with real D1 and Durable Objects.
- Desktop `cloud_sync` tests run against the existing fake cloud, which gains
  org policy on `/me` and the new refusal reasons.

## Smoke Tests
- `cd cloud && npm run lint && npm run typecheck && npm test`.
- `bun run build`, `bun run lint`, `node scripts/clippy-ratchet.mjs`, focused
  `cargo test` (`cloud_sync::`, `bridge-protocol`, store migrations,
  `bridged --test daemon` sync test), full `vitest`.
- After deploy: `node cloud/scripts/smoke.mjs <staging url>`.

## E2E Tests
- Against staging with WorkOS test users (same method as O2): an org admin
  sets `collections_allowed` without `memory` and `personal_sync: off`; a
  managed member's push is refused with the reasons; a lock on an org rule
  shows on pull; the audit log lists `policy.update`, `record.lock` and
  `audit.export`, and the export downloads as JSONL and CSV.
- The Mac app's Account page and Taste view are covered by the vitest and
  Rust tests above; signing the real app in as a managed test user is manual.

## Manual / cURL Tests
```bash
# Read and change policy as an org admin
curl -s "$CLOUD/v1/organizations/$ORG/policy" -H "Authorization: Bearer $TOKEN" -H "X-Bridge-Device: $DEVICE"
curl -s -X PATCH "$CLOUD/v1/organizations/$ORG/policy" -H "Authorization: Bearer $TOKEN" -H "X-Bridge-Device: $DEVICE" \
  -H 'content-type: application/json' -d '{"collections_allowed":["taste_rule","settings"],"personal_sync":"off"}'
# Lock an organization rule
curl -s -X POST "$CLOUD/v1/owners/$ORG_OWNER/records/taste_rule/tr_1/lock" -H "Authorization: Bearer $TOKEN" -H "X-Bridge-Device: $DEVICE"
# Read and export the audit log
curl -s "$CLOUD/v1/organizations/$ORG/audit?action=policy.update" -H "Authorization: Bearer $TOKEN" -H "X-Bridge-Device: $DEVICE"
curl -s "$CLOUD/v1/organizations/$ORG/audit/export?format=csv" -H "Authorization: Bearer $TOKEN" -H "X-Bridge-Device: $DEVICE" -o audit.csv
```

## Out of scope
Admin console screens (O4). Forwarding to WorkOS Audit Logs or a SIEM.
Retention periods and legal hold. Customer-managed keys.
