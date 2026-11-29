# Reproduce the MCP Apps audit

Tested source: `70d34883e7987d6dbc26446e0a8a0efc42a041a8`. Read [REPORT.md](REPORT.md) for findings and limits. This is evidence, not a product fix or automated release gate.

Use a fresh profile and the repository web demo. Some probes deliberately replace demo API methods or abort module loads to reproduce latency/error handling. No real connector message is sent.

Install Playwright and Chromium/WebKit in a separate tooling directory, or provide an existing module path through `BRIDGE_PLAYWRIGHT_MODULE`. Set `BRIDGE_QA_SOURCE_ROOT` to the source checkout for visual fixtures. Original runs used Node 26.3.0, Chromium 153.0.8010.12 and WebKit 26.6. Scripts default to module `playwright`; an absolute module path also works.

Start `bun run dev --host 127.0.0.1 --port 1420 --strictPort` from the source checkout. Run each browser command for `chromium` and `webkit`:

```sh
node testing/mcp-apps-qa-2026-11-29/browser-qa.mjs chromium
node testing/mcp-apps-qa-2026-11-29/failure-qa.mjs chromium
BRIDGE_PREVIEW_BROWSER=chromium node testing/mcp-apps-qa-2026-11-29/smoke-personal-apps.mjs http://127.0.0.1:1420
```

`BRIDGE_QA_BASE_URL` overrides dev URL for the first two. `browser-qa` covers normal flows, offscreen state, delayed/failed opens and concurrent writes. `failure-qa` covers failed catalogue/module loads, widening confirmation, accessibility and all visual forms. Results are observations, including product failures. Inspect the JSON; zero exit status means the probe completed, not that the product has no defects. Unexpected probe exceptions produce nonzero status.

The adapted repository smoke script uses `.first()` because the current demo has both preview and open cards. It saves screenshots here. Its CSP probe imports the actual document builder through dev source modules, so this script requires the dev server. Both engines passed. Production uses a separate probe.

After `bun run build`, start `bunx vite preview --host 127.0.0.1 --port 1463 --strictPort`:

```sh
node testing/mcp-apps-qa-2026-11-29/production-qa.mjs chromium
node testing/mcp-apps-qa-2026-11-29/production-qa.mjs webkit
```

This repeats normal flows and eight fresh-frame opening timings, then aborts the lazy app-bridge chunk in a separate context. Fresh frame does not mean cold browser/cache. Timings include automation overhead. The longer race probe waits 62 s, printing progress after 30 s:

```sh
node testing/mcp-apps-qa-2026-11-29/race-timeout-qa.mjs chromium
```

Backend probes require **only a fresh disposable scratch daemon** at `/tmp/bmqa1129`. `backend-qa.mjs` writes synthetic manifests, temporarily inserts a malformed row, changes approval timestamps and leaves 100 fixtures. Do not point it at existing user data. Start a daemon built from the tested source:

```sh
src-tauri/target/debug/bridged --data-dir /tmp/bmqa1129 --health-addr none --listen 127.0.0.1:4398 --allowed-origin http://127.0.0.1:1420
node testing/mcp-apps-qa-2026-11-29/backend-qa.mjs
node testing/mcp-apps-qa-2026-11-29/daemon-browser-qa.mjs
```

Core probes use real JSON-RPC over the scratch socket. Authentication is read locally and never printed. The last command opens a fresh browser against only that daemon, bypasses onboarding for the fixture, checks 100 cards/persisted off state and captures the actual OpenCode refusal. Its diagnostic WebSocket timings can collide across lanes; they are excluded from the benchmark in favor of Unix-socket measurements. Stop the scratch daemon afterward.

Validation commands used from the source checkout:

```sh
NODE_OPTIONS=--no-experimental-webstorage bunx vitest run src/mcp-apps src/apps src/transcript/personalApp.test.ts src/components/VisualCall.test.tsx src/components/PersonalAppDraftCall.test.tsx src/components/PersonalAppOpenCall.test.tsx src/components/PersonalAppSurface.test.tsx src/components/StoreApps.test.tsx src/components/AppLauncher.test.tsx --reporter=json --outputFile=frontend-tests.json
cargo test --locked --manifest-path src-tauri/Cargo.toml -p bridge-core --lib apps:: -- --nocapture
bun run build
bun run lint
```

Three ignored Codex tests ran individually using the same cargo prefix plus the test name and `-- --exact --ignored --nocapture --test-threads=1`:

- `apps::runtimes::tests::live_codex_runtime_inventories_and_reads_without_a_turn`
- `apps::runtimes::tests::live_codex_project_connection_never_becomes_the_user_wide_one`
- `apps::write::tests::live_codex_write_reaches_the_server_only_as_the_approved_call`

They use temporary Codex configuration and a local fake MCP server. Build/lint/backend completion was verified through tracked command results. The frontend JSON is the successful run. Full repository tests, installed Tauri, native WebRTC and real provider latency were not verified.
