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
   - HTTPS archive URLs only, redirects only to HTTPS, at most 1 GiB downloaded.
   - When the registry gives `sha256`, a mismatch fails the install and leaves nothing
     behind.
   - The format is read from the download's first bytes, not its URL: gzip and bzip2
     tarballs, zip, or a raw executable (ELF, Mach-O, PE, script). xz, zstd, 7-Zip and
     anything else are refused with a clear message.
   - Extraction never writes through a symlink: every ancestor of an entry must be a
     real directory, an existing file or link at the entry's path is removed first,
     and files are created exclusively without following links.
   - Absolute paths, `..`, and symlink targets that climb out are refused; after
     extraction every link that resolves must resolve inside the root.
   - At most 4 GiB and 200,000 entries are extracted. Only permission bits are kept,
     never setuid, setgid or sticky.
   - The `cmd` must resolve inside the install root and is made executable.
5. **Package install.**
   - The package spec must be a plain or scoped name at an exact version (npm) or a
     PEP 508 name at a literal version (uv). Anything else (a flag, a URL, a path, a
     `..`, a range) is refused before a package manager runs.
   - `npx` runs `npm install --prefix <root> ... -- <package@version>`. The executable
     is found from the installed package's `bin` field.
   - `uvx` runs `uv tool install --force -- <package>` with `UV_TOOL_DIR` and
     `UV_TOOL_BIN_DIR` pointing at Bridge-owned dirs. The console script is found by
     the package name as written, with `_` and `-` swapped, or by the agent id.
   - A missing `npm` or `uv` reports which tool to install, not a spawn error.
   - Every attempt (binary or package) installs into a directory of its own. A failed
     attempt removes only that directory; the live install and its receipt are never
     touched until the new receipt is written.
6. **Receipt.** Each install writes `<data>/acp-agents/<id>/receipt.json`. It records the
   agent id, version, distribution, executable, args, env, archive URL and sha256 when
   binary, package spec when package, platform, install time, and registry ETag or
   fetch time. An unreadable or foreign receipt is skipped at boot, never fatal.
7. **Live registration and one operation per agent.**
   - Installing registers the harness in the running adapter registry and publishes
     `AdaptersChanged`.
   - Install, update, sign-in and removal each claim the agent first; a second is
     refused while one runs. A panicking operation is recorded as failed and releases
     the agent.
   - Uninstalling unregisters the harness before touching files, then removes the
     agent dir; if the removal fails and the receipt survives, the harness is put back.
     Sessions and history are kept.
   - Updating installs the new version beside the old one and re-registers it.
8. **Runtime.**
   - The harness launches the receipt's executable with its args and env over ACP.
   - It streams turns, maps approvals to the agent's offered options, applies a model
     from the agent's model selector, and supports cancel.
   - Thinking levels come from the agent's `thought_level` selector. They can differ
     per model, so a session check selects each model in turn (no prompt) and records
     its levels. A chat applies the model first, then the level if that model offers
     it; a level it does not offer is left to the agent rather than failing the start.
   - The models a session proved are kept beside the install, so after a restart the
     picker shows them and remembers sign-in before any session opens; an
     authentication failure clears the cache.
   - While a session check runs the snapshot marks the agent `checking`. The settings
     row says what it waits on (finishing sign-in, then loading models) and, once
     signed in, keeps the sign-in methods behind Change sign-in.
   - It does not offer native resume.
   - Read-only workers and briefings are refused, as for Grok.
9. **Sign-in.**
   - `prepare_setup` opens one session (one agent process). `AuthenticationRequired`
     reports signed out with the offered methods.
   - `authenticate_acp_agent(id, method)` runs the agent's `authenticate` for an
     `agent`-type method; `terminal`, `env_var` and unknown methods are refused before
     any process starts.
   - A `terminal` method, or one carrying `_meta["terminal-auth"]`, runs in the
     provider-login terminal; `start_provider_login` takes an optional `method` to
     choose one. Bridge's `PATH` is set last, so a method cannot replace it.
   - When a terminal sign-in ends, a session check runs in the background to prove the
     result. An `initialize`-only re-probe never turns "signed out" into "unknown".
   - The sign-in methods an agent offered survive a session check that failed for
     another reason.
   - Credentials stay in the agent's own store. Bridge never reads them.
10. **Logos.**
    - Fetched by the daemon only from `https://cdn.agentclientprotocol.com/registry/v1/`.
    - At most 128 KB, and the body must be an SVG document.
    - Cached on disk per id and version, and encoded once in memory per file version.
    - Sent to the client as a `data:image/svg+xml;base64,` URL on the catalog entry.
      The app reads the catalog again only when the set of registry harnesses changes,
      and lends logos and names to every place that draws a harness.
    - The client renders it as an image (no inline markup). A one-ink logo is tinted to
      the ink colour; a logo with its own colours is drawn as published.
    - A missing or refused icon falls back to the generic mark.
    - Only `https:` repository and website links reach the client, and the client shows
      a Source link only for `http(s):`.
11. **Nothing blocks.** No network call at boot. A refresh returns the cached catalog
    marked `refreshing` and runs on its own thread, giving up on logos after four
    consecutive failures; install and sign-in likewise return at once. Each announces
    its end with `AdaptersChanged`. A failed refresh serves the last good cache marked
    stale. The panel keeps only the newest answer it received.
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
- `a_symlink_chain_cannot_write_outside_the_root`
- `a_link_that_climbs_through_another_link_is_caught_after_extraction`
- `extraction_is_bounded_in_bytes_and_entries`
- `setuid_setgid_and_sticky_bits_are_dropped`
- `the_download_format_is_read_from_its_bytes`
- `package_specs_must_be_a_name_at_an_exact_version`
- `a_failed_reinstall_of_the_same_version_keeps_the_live_copy`
- `uv_scripts_are_found_under_the_names_python_tools_use`
- `a_receipt_whose_directory_is_outside_the_agent_is_not_an_install`
- `cmd_outside_the_root_is_refused`
- `reinstall_replaces_the_version_atomically`
- `uninstall_removes_the_agent_dir_and_receipt`
- `missing_package_runner_names_the_tool`
- `receipts_round_trip_and_a_corrupt_one_is_skipped`
- `npm_bin_resolution_reads_the_package_manifest`

`registry_acp_adapter`, against `testing/fixtures/acp-fake-agent.sh`:
- `descriptor_uses_registry_id_label_and_version`
- `start_runs_a_turn_through_the_shared_runtime`
- `auth_required_at_setup_reports_signed_out_with_methods`
- `read_only_and_briefing_starts_are_refused` (write mode, read-only sandbox, briefing)
- `discovery_does_not_clear_a_signed_out_agent`
- `a_session_check_after_sign_in_proves_it`
- `a_session_check_starts_the_agent_once`
- `terminal_login_runs_the_chosen_method_and_keeps_bridges_path`
- `authenticate_refuses_terminal_and_unknown_methods_before_spawning`
- `an_agent_that_refuses_a_session_is_quoted_not_called_broken`
- `a_session_check_learns_each_models_thinking_levels`
- `an_agent_without_a_thinking_selector_is_not_probed`
- `start_applies_the_model_then_a_thinking_level_that_model_offers`
- `a_chat_session_keeps_the_thinking_levels_a_check_learned`
- `a_restart_with_remembered_models_opens_no_session`
- `a_restart_remembers_models_and_sign_in_from_the_last_session`
- `auth_required_clears_remembered_sign_in_and_cached_models`

`acp_agents`:
- `a_panicking_operation_releases_its_agent`
- `a_second_operation_on_a_busy_agent_is_refused`
- `only_https_source_links_leave_the_catalog`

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
  rows show "Built in"; Add calls install; installed rows show Update/Remove; a running
  operation is a busy control with a screen-reader status, not narrated text; no link
  for a non-HTTP(S) source; the newest answer wins over a slower older one; env-var-only
  copy; a broken install shows its problem and Reinstall; Remove closes an open
  terminal sign-in.
- `acpRegistry.test.ts`: row states including broken, busy labels, safe source links,
  sign-in summaries.
- `harnessMarks.test.tsx`: an unknown harness with a registered registry icon renders the
  image; without one it renders the generic mark; logo colour counting.

## Smoke / Manual

- `bun run build`, `bun run lint`, `node scripts/clippy-ratchet.mjs`.
- `cargo test -p bridge-core acp_` and `cargo test -p bridge-core grok`.
- In the app:
  - open Settings, Coding agents, More agents, and see 46 rows with logos;
  - add one binary agent and one npx agent;
  - sign in;
  - start a chat on each and run one turn;
  - remove one.
