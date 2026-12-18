# feat-full-access-default: Test Contract

New chats start with Full access unless the person chose otherwise. Plan note:
`bridge://p/01a287ef-647e-7312-8f6a-22ec03c54247`.

## Functional Behavior

- `chat_defaults::resolve` with no access at the application, project or chat
  layer returns `ChatAccess::Full` when the chosen harness advertises
  `danger_full_access`. `sources.access` stays `"default"`.
- Same, on a harness that advertises only `workspace_write`: returns
  `ChatAccess::Ask` (no creation error).
- An explicit `"ask"` at any layer (application, project, chat) still wins and
  returns `Ask`. An explicit `"full"` on a harness that cannot enforce it still
  errors exactly as before.
- Resetting a project's defaults (`{}`) makes it inherit the Bridge default,
  which is now Full.
- Existing chats are untouched: a chat created with `Ask` keeps `Ask` in its
  snapshot, and `effective_access` for it still reads `Ask`.
- Workers, asides and forks keep inheriting their root's access (no change to
  `scoped_access` / `effective_access`).
- The legacy global `PermissionPolicy` default stays `false` (chats with no
  snapshot keep asking; an unreadable stored policy still falls back to asking).
- Settings → Chat defaults → Access tells the person new chats start with
  Full access and that choosing Ask turns it off.
- `bun run dev` mock (`chatDefaultsMock.ts`) resolves the same way as the host.

## Unit Tests

Rust (`bridge-core/src/chat_defaults.rs`):
- `unset_access_defaults_to_full_when_the_harness_can_enforce_it`
- `unset_access_falls_back_to_ask_on_a_harness_without_full_access`
- `explicit_ask_still_wins_at_every_layer`
- existing `save_conflict_does_not_change_stored_defaults_and_reset_keeps_revision`
  updated: after reset the project inherits Full.
- existing access/inheritance tests stay green (snapshot chats keep their access).

Vitest:
- `src/chatDefaults.test.ts` (mock resolver): unset → `full`; Ask-only adapter →
  `ask`; explicit `ask` → `ask`.
- `src/components/settings/ChatDefaultsPage.test.tsx`: the Access row names
  Full access as the default.

## Integration / Functional Tests

- `cargo test -p bridge-core chat_defaults::` green.
- `bunx vitest run src/chatDefaults.test.ts src/components/settings/ChatDefaultsPage.test.tsx src/App.deferNewChat.test.tsx src/activeTurnSettings.test.ts` green.
- Any other test that assumed a fresh chat resolves to Ask is updated to set
  Ask explicitly or to expect Full.

## Smoke Tests

- `bun run build` and `bun run check` green.

## E2E Tests

N/A: no new surface. The composer already renders whatever `resolve` returns.

## Manual / cURL Tests

- `bun run dev`, open New chat: the access control reads "Full access".
  Settings → Chat defaults → Access → Ask, open New chat: it reads
  "User approval".
