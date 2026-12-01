# feat/acp-registry-harnesses: Test Contract

Install any agent from the ACP Registry and run it as a Bridge harness. Builds on
`acp_registry` (catalog read, cache, refresh) and the open `Harness::Agent(HarnessId)`.

## Scope boundary

**In:** catalog presentation with logos, built-in aliasing, install / update / uninstall
for `binary`, `npx` and `uvx` distributions, a generic ACP harness per installed agent
registered at boot and live on install, sign-in through the agent's `authenticate`
method or its `terminal-auth` command, the settings surface.

**Out, deliberately:** an Antigravity-specific provider, an API-key entry UI for
`env_var` auth methods, custom local ACP commands, native session import or resume,
automatic background updates, `linux-*-musl` targets.

## Functional Behavior

1. **Catalog shows every registry agent once.** Entries whose id Bridge already runs
   natively (`claude-acp`, `codex-acp`, `cursor`, `opencode`, `opencode-v2`, `grok-build`,
   `pi-acp`) are marked built in and name the Bridge harness. They are never installable
   as a second harness.
2. **Each entry reports whether this host can install it.** A binary build for the
   current platform target, or an `npx`/`uvx` distribution, makes it installable.
   Otherwise it is listed as unavailable on this platform, never hidden.
3. **Distribution choice matches T3 Code:** binary first, then `npx`, then `uvx`.
4. **Binary install.**
   - HTTPS archive URLs only.
   - The download is bounded in size.
   - When the registry gives `sha256`, a mismatch fails the install and leaves nothing
     behind.
   - `.tar.gz`, `.tgz`, `.tar.bz2`, `.tbz2`, `.zip` and raw binaries are supported.
   - Extraction refuses entries that escape the root: absolute paths, `..`, and
     symlinks pointing outside.
   - The `cmd` must resolve inside the install root and is made executable.
   - Install goes to a temp dir that is renamed into place, so a failed install never
     leaves a half-written version.
5. **Package install.**
   - `npx` runs `npm install --prefix <root> <package@version>`. The executable is
     found from the installed package's `bin` field.
   - `uvx` runs `uv tool install <package>` with `UV_TOOL_DIR` and `UV_TOOL_BIN_DIR`
     pointing at Bridge-owned dirs.
   - A missing `npm` or `uv` reports which tool to install, not a spawn error.
6. **Receipt.** Each install writes `<data>/acp-agents/<id>/receipt.json`. It records the
   agent id, version, distribution, executable, args, env, archive URL and sha256 when
   binary, package spec when package, platform, install time, and registry ETag or
   fetch time. An unreadable or foreign receipt is skipped at boot, never fatal.
7. **Live registration.**
   - Installing registers the harness in the running adapter registry and publishes
     `AdaptersChanged`.
   - Uninstalling unregisters it, removes the agent dir, and keeps sessions and history
     (they show the stored harness id and fail legibly when resumed).
   - Updating replaces the version and re-registers it.
8. **Runtime.**
   - The harness launches the receipt's executable with its args and env over ACP.
   - It streams turns, maps approvals to the agent's offered options, applies a model
     from the agent's model selector, and supports cancel.
   - It does not offer native resume.
   - Read-only workers and briefings are refused, as for Grok.
9. **Sign-in.**
   - `prepare_setup` opens a session. `AuthenticationRequired` reports signed out with
     the offered methods.
   - `authenticate_acp_agent(id, method)` runs the agent's `authenticate` for an
     `agent`-type method.
   - A method carrying `_meta["terminal-auth"]` runs that command in the provider-login
     terminal.
   - Credentials stay in the agent's own store. Bridge never reads them.
10. **Logos.**
    - Fetched by the daemon only from `https://cdn.agentclientprotocol.com/registry/v1/`.
    - At most 128 KB, and the body must be an SVG document.
    - Cached per id and version.
    - Sent to the client as a `data:image/svg+xml;base64,` URL on the catalog entry and
      on the harness's `AdapterDescriptor.icon`.
    - The client renders it as an image (no inline markup), tinted to the ink colour.
    - A missing or refused icon falls back to the generic mark.
11. **Never blocks boot.** The registry refresh and icon fetches run in the background.
    A failed refresh serves the last good cache marked stale.
12. **Grok is unchanged.** Moving its runtime into the shared `acp_harness` module
    changes no behaviour, and its suite passes unedited apart from import paths.

## Unit Tests

`acp_registry`:
- `builtin_alias_maps_registry_ids_to_bridge_harnesses`
- `icon_url_must_be_the_official_cdn`
- `icon_body_must_be_bounded_svg`

`acp_registry_install`:
- `distribution_prefers_binary_then_npx_then_uvx`
- `binary_with_wrong_sha256_is_refused_and_leaves_nothing`
- `binary_without_sha256_installs`
- `tar_gz_zip_tar_bz2_and_raw_archives_install`
- `archive_entry_escaping_the_root_is_refused`
- `cmd_outside_the_root_is_refused`
- `reinstall_replaces_the_version_atomically`
- `uninstall_removes_the_agent_dir_and_receipt`
- `missing_package_runner_names_the_tool`
- `receipts_round_trip_and_a_corrupt_one_is_skipped`
- `npm_bin_resolution_reads_the_package_manifest`

`registry_acp_adapter`, against `testing/fixtures/acp-fake-agent.sh`:
- `descriptor_uses_registry_id_label_and_icon`
- `start_runs_a_turn_through_the_shared_runtime`
- `auth_required_at_setup_reports_signed_out_with_methods`
- `read_only_and_briefing_starts_are_refused`

`adapters`:
- `registry_agents_register_and_unregister_at_runtime`
- `a_registry_agent_cannot_shadow_a_builtin`

`acp_session`:
- `authenticate_sends_the_method_id`
- `terminal_auth_meta_is_recorded`

`grok_adapter`: the existing suite.

`bridge-protocol`: the generated artifacts drift test.

## Frontend Tests

- `AcpRegistryPanel.test.tsx`: lists mock agents with logos; search filters; built-in
  rows show "Built in"; Add calls install; installed rows show Update/Remove.
- `harnessMarks.test.tsx`: an unknown harness with a registered registry icon renders the
  image; without one it renders the generic mark.

## Smoke / Manual

- `bun run build`, `bun run lint`, `node scripts/clippy-ratchet.mjs`.
- `cargo test -p bridge-core acp_` and `cargo test -p bridge-core grok`.
- In the app:
  - open Settings, Coding agents, More agents, and see 46 rows with logos;
  - add one binary agent and one npx agent;
  - sign in;
  - start a chat on each and run one turn;
  - remove one.
