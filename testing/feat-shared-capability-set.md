# feat-shared-capability-set: Test Contract

One set of skills, plugins, MCP servers and global instructions for every
account of an agent. Today each extra account folder (`CLAUDE_CONFIG_DIR`,
`CODEX_HOME`) keeps its own copy, so what a chat can use depends on the
account it runs on. Reproduced on this Mac before the change: a chat on the
Claude "Personal" account (`~/.claude_personal`) had none of the 80+ skills in
`~/.claude/skills`, no `CLAUDE.md`, none of the three user MCP servers, and its
capability inventory named `~/.claude/skills` as its skill root.

## Design (locked)

- **The shared set is the user's own login's home**, the same idea as the
  Codex shadow home. Claude: the inherited `CLAUDE_CONFIG_DIR`, else
  `~/.claude`; its user MCP servers live in `<that folder>/.claude.json` when
  `CLAUDE_CONFIG_DIR` is inherited, else `~/.claude.json`. Codex: the shared
  `CODEX_HOME` (`~/.codex`). Every install surface that exists today (skill
  installer, plugin marketplace, MCP control plane, import apply) already
  writes there, so "install once" needs no new writer.
- **Before every account launch** (`provider_accounts::prepare_launch`) Bridge
  makes the account folder see the shared set. Safe to repeat; a no-op when
  nothing changed.
- **Account folders keep their private state.** Never linked, copied or
  rewritten: `.credentials.json`, `auth.json`, `.claude.json` keys other than
  `mcpServers`, `settings.json` keys other than `enabledPlugins` and
  `extraKnownMarketplaces`, sessions, projects, history, and every entry named
  `synced` (claude.ai synced skills and plugins). claude.ai connectors are not
  in `mcpServers` and are never touched. OAuth tokens live in the Keychain or
  `.credentials.json` and are never read.
- **Codex shadow accounts already link the whole shared home** (only
  `auth.json`, `auth.lock`, `models_cache.json` stay private). Unchanged.
  **Codex separate-home accounts** get the same treatment as Claude accounts
  for skills, prompts, `AGENTS.md` and `[mcp_servers]`. Codex plugins stay
  per account: the ones in use come from ChatGPT accounts or the Codex app
  (`openai-*` marketplaces), which the issue marks account-owned.
- **Not in this PR:** automatic cross-agent translation (Claude skill to Codex,
  `CLAUDE.md` to `AGENTS.md`, `.claude.json` to `config.toml`). Bridge's skill
  installer already installs one skill into both agents in one action.

## Functional Behavior

### Claude account layout (`FolderLayout::ClaudeShared`)

Given shared home `S`, shared config file `S.json`, account folder `A`:

| Item | Rule |
| --- | --- |
| `skills/`, `commands/`, `agents/`, `output-styles/` | `A/<dir>` is a real folder. Each entry `S/<dir>/<name>` gets a symlink `A/<dir>/<name>` → `S/<dir>/<name>`. |
| `CLAUDE.md` | `A/CLAUDE.md` → `S/CLAUDE.md` when `A` has none. |
| MCP servers | each `S.json#mcpServers.<name>` is written into `A/.claude.json#mcpServers.<name>`. |
| Plugins | each `S/settings.json#enabledPlugins.<id>`, its `S/plugins/installed_plugins.json#plugins.<id>` entry, its marketplace in `S/plugins/known_marketplaces.json` and `S/settings.json#extraKnownMarketplaces` is written into the same key in `A`. Install paths stay absolute and point into `S/plugins`. |

- A real entry in `A` with the same name as a shared one is **never replaced**.
  It is reported as a conflict.
- A link Bridge made whose target is gone is **removed** (a removal in `S`
  propagates). A link the user made that points somewhere else is left alone.
- JSON items: Bridge records what it wrote in `A/.bridge-shared.json`. A key
  that leaves the shared set is removed from `A` only if `A` still holds
  exactly what Bridge wrote. A key the user changed in `A` stays and is no
  longer tracked. A key present in `A` that Bridge did not write and that
  differs from the shared one is a conflict and is left alone.
- `.claude.json` and `settings.json` are rewritten atomically (temp file in
  the same folder, then rename), keep their file mode, and are only written
  when something changed. Every other key in them is preserved byte-for-byte
  in value.
- `A` equal to `S`, inside `S`, or containing `S` is refused, as for shadow
  homes. The user's own login (no account) is never materialized.
- The `synced` entry and `.DS_Store` are skipped in every folder.

### Codex separate-home accounts

- `skills/` and `prompts/` per-entry links, `AGENTS.md` file link, as above.
- `[mcp_servers.<name>]` tables from the shared `config.toml` are merged into
  the account's `config.toml` with `toml_edit`, so comments and order in the
  account file survive. Same manifest rules as Claude.
- Shadow accounts (`shadowHomePath` set): no change from today.

### Per-account discovery

- `claude plugin list --json` and `claude mcp list` run with the chat
  account's environment (`CLAUDE_CONFIG_DIR` set, overrides removed).
- The discovery cache is keyed by account folder: two accounts with different
  plugins give two different results; the own login keeps today's key.
- A marketplace change refreshes the own login's cache as before and drops
  every account's entry so its next launch re-probes.
- The capability inventory line in a chat's launch context names the
  account's own skill and command roots, not the daemon's.

### Shared set view and adopt (wire, protocol 1.78)

| Method | Params | Result |
| --- | --- | --- |
| `config/get_shared_capabilities` | `{ harness }` | `SharedCapabilities` |
| `config/adopt_shared_capability` | `{ harness, account, kind, name }` | `SharedCapabilities` |

- `SharedCapabilities { harness, sharedHome, shared: SharedCapabilityItem[],
  accounts: AccountCapabilities[] }`. `SharedCapabilityItem { kind, name }`.
  `AccountCapabilities { id, label, home, layout, onlyHere: AccountOnlyItem[],
  kept: string[] }`. `AccountOnlyItem { kind, name, status }` where status is
  `adoptable` or `conflict`. `kind` is one of `skill`, `command`, `agent`,
  `outputStyle`, `instructions`, `mcpServer`, `plugin`, `prompt`.
- The read never writes to disk.
- `adopt` on an `adoptable` item moves it into the shared set and leaves a
  link (folders and `CLAUDE.md` / `AGENTS.md`) or copies the definition into
  the shared file (MCP servers, plugins), then materializes every account of
  that agent. Nothing is deleted. `adopt` on a `conflict`, an unknown item, a
  shadow account or an account-owned item is refused with a plain sentence.
- Harnesses without folder accounts (`cursor`, `opencode`) answer an invalid
  request error.

### Settings UI

- Settings > Coding agents > Claude Code (and Codex) shows a **Shared with all
  accounts** group under Accounts when at least one account exists.
- It lists counts of shared skills, plugins, MCP servers and whether shared
  instructions exist, with the shared folder.
- For each account with items only on it: one row per item with **Share** for
  adoptable items and "Differs from the shared copy" for conflicts.
- A failed load or adopt shows the error in a `role="alert"` line.

## Unit Tests

`provider_accounts` / `shared_capabilities` (Rust, tempdirs):

- `claude_layout_links_each_shared_skill_into_the_account`: per-entry links,
  `synced` and `.DS_Store` untouched.
- `claude_layout_keeps_real_account_entries_and_reports_conflicts`
- `claude_layout_removes_links_whose_shared_target_is_gone` and keeps a
  foreign link.
- `claude_layout_links_instructions_only_when_missing`
- `claude_layout_merges_mcp_servers_and_preserves_other_keys`: `oauthAccount`,
  `projects` unchanged; file mode kept.
- `claude_layout_removes_mcp_server_dropped_from_shared_only_if_untouched`
- `claude_layout_merges_enabled_plugins_installs_and_marketplaces`
- `claude_layout_never_touches_private_entries`: `.credentials.json`,
  `.claude.json#oauthAccount`, `settings.json#hooks`, `projects/`.
- `claude_layout_is_idempotent_and_does_not_rewrite_unchanged_files`
- `claude_layout_refuses_nested_or_same_folder`
- `codex_direct_layout_links_skills_prompts_agents_md`
- `codex_direct_layout_merges_mcp_servers_keeping_comments`
- `codex_shadow_layout_is_unchanged`
- `prepare_launch_materializes_claude_shared_capabilities`
- `report_lists_adoptable_and_conflicting_items_without_writing`
- `adopt_moves_a_skill_into_shared_and_links_it_back`
- `adopt_copies_an_mcp_server_into_shared_and_every_account_gets_it`
- `adopt_refuses_conflicts_and_account_owned_items`
- Round trips for each kind across two accounts: install in shared → both
  accounts see it; remove from shared → both lose it.

`marketplace` discovery:

- `discovery_cache_keys_by_account`: two accounts with different fake
  `claude plugin list` answers give two results; own login unaffected.
- `bounded_output_applies_account_environment`: the probe sees the
  account's `CLAUDE_CONFIG_DIR` and not a removed override.
- `refresh_after_change_drops_account_entries`

`live_turn`:

- `capability_summary_uses_the_account_folder`

Protocol: `bridge-protocol` drift test with regenerated artifacts; params
deny unknown fields.

Frontend (vitest, jsdom): `SharedCapabilitiesSettings.test.tsx`

- renders shared counts and the folder
- renders an adoptable item with Share and calls `adoptSharedCapability`
- renders a conflict without a button
- shows an alert when the load fails

## Integration / Functional Tests

- `api::get_shared_capabilities` and `api::adopt_shared_capability` against a
  core whose `claude` harness has two accounts in tempdirs (HOME overridden
  through `HostHomes`).
- `bridged` dispatch decodes both methods (registry exhaustiveness test).

## Smoke Tests

- `cargo test -p bridge-core shared_capabilities` and
  `provider_accounts` pass; `cargo test -p bridge-protocol` passes.
- `bun run build`, `bun run lint`, clippy ratchet pass.

## E2E Tests (real app, real accounts)

Run on this Mac with the branch's build against a scratch data dir, real HOME,
and the user's real Claude accounts (own login `~/.claude`, Personal
`~/.claude_personal`). Back up `~/.claude_personal/{.claude.json,
settings.json, plugins/*.json}` first.

1. Settings > Coding agents > Claude Code shows the Personal account and the
   Shared with all accounts group with the real counts.
2. New chat on Personal: ask it to list its skills (expects names from
   `~/.claude/skills`, e.g. `adhd`, `checkdevelop`) and its MCP servers
   (expects `agentic-memory`, `firestore`, `railway`), and quote the first
   line of its global CLAUDE.md. Expect all three to match the own login.
3. `ls -la ~/.claude_personal/skills` shows links into `~/.claude/skills` and
   the real `synced` folder untouched; `.claude.json#oauthAccount` unchanged.
4. Add a scratch skill `bridge-shared-probe` to `~/.claude/skills`, start a new
   Personal chat: it is listed. Remove it: the next chat no longer has it and
   the link is gone.
5. A skill made only in `~/.claude_personal/skills` shows under "Only on
   Personal" with Share; Share moves it to `~/.claude/skills` and a chat on
   the own login sees it.
6. Screenshots of the settings group and both chats for the PR.

## Manual / cURL Tests

N/A beyond the E2E steps: the methods are JSON-RPC over the daemon socket and
are exercised through the UI.
