# MCP Apps QA, 2026-11-29

## For humans

```diagram
{"nodes":[{"id":"view","row":0,"col":0,"label":"App view"},{"id":"host","row":0,"col":1,"label":"Frame and approvals"},{"id":"core","row":0,"col":2,"label":"Catalogue and grants"},{"id":"mcp","row":0,"col":3,"label":"MCP connection"}],"edges":[{"from":"view","to":"host"},{"from":"host","to":"core"},{"from":"core","to":"mcp"}],"caption":"QA covers the view, host UI, native core and local MCP runtime. Remote connector latency remains unmeasured.","ariaLabel":"An app view calls through Bridge's frame host and native core to its MCP connection."}
```

**Six confirmed findings: two P1 and four P2.** Scrolling can discard an unsent form, and overlapping write requests can leave one request unresolved. Access confirmations omit account/project identity; catalogue and frame failures have poor recovery; chart values lack a keyboard equivalent.

| Priority | Finding | User impact |
|---|---|---|
| P1 | MCP-001: offscreen frames discard form state | Unsent work and displayed results disappear after scrolling |
| P1 | MCP-002: concurrent offers replace the pending resolver | One action hangs after the other is cancelled |
| P2 | MCP-003: account/project changes are invisible | The person cannot tell which connection changed |
| P2 | MCP-004: catalogue/surface errors lack recovery | Saved apps appear absent, or an app becomes a dead end |
| P2 | MCP-005: frame startup failure leaves blank content | No explanation or Retry after a failed module load |
| P2 | MCP-006: chart values require pointer hover | Keyboard users cannot inspect individual values |

**Verdict:** prioritize draft preservation and approval settlement. Production demo opens stayed below 208 ms in these local samples; external connector latency is excluded. Build, lint, 156 focused frontend tests, 185 focused backend tests and three selected live Codex tests passed. The findings expose gaps beyond those passing checks.

System under audit: personal MCP apps in the Store, launcher, transcript and full app surface, plus the shared MCP frame and built-in visual renderer. Compared against the existing contracts, permission boundaries, native protocol and expected recoverable UI behavior. Related feature context: [#1026](https://github.com/Atharva-Kanherkar/bridge-harness/issues/1026). Community Store installation in #991 is outside this audit.

## For agents

All six findings have high confidence. Product code was unchanged. Controlled fault injection is identified below. All database mutation used an isolated scratch daemon, never the person's data.

### Version, environment and method

- Tested source: [`70d34883e7987d6dbc26446e0a8a0efc42a041a8`](https://github.com/Atharva-Kanherkar/bridge-harness/commit/70d34883e7987d6dbc26446e0a8a0efc42a041a8), branch `fix/taste-migration-startup`, macOS arm64.
- The requested workspace was an older checkout (`991e0a52`) without MCP Apps. The running dev server used `/Users/atharva/Projects/bridge-harness`, so this audit explicitly targets that source.
- Fresh Chromium 153.0.8010.12 and WebKit 26.6 profiles; dev UI on port 1420 and successful production build preview on 1463. Browser WebKit coverage does not constitute installed Tauri coverage.
- Browser happy paths use the seeded demo. A separate browser pass connected to the real scratch daemon with 100 synthetic apps, checked persisted enable/disable state, and reproduced an actual runtime refusal. Core probes used real JSON-RPC over a Unix socket. Three live Codex tests reached a local fake MCP server.
- Main viewport 1440 x 1000; visual layouts also checked at 420 x 480, 800 x 600 and 1280 x 900. Light and dark themes checked. No real connector message was sent.

### MCP-001: scrolling off screen discards unsent app input

**P1 / High; functional.** Reproduced in both engines, including production output, without fault injection.

1. Open seeded New chat and scroll to the Slack DM preview.
2. Enter `UNSENT QA DRAFT: keep this text` in Message. Optionally run Find teammate first.
3. Scroll to the top, beyond the frame's 800 px near-viewport margin.
4. Return to the preview.

Actual: the iframe unmounts. Message resets to `The preview is ready for a look.` The previous read/preview result also disappears. Expected: ordinary scrolling preserves interactive work.

![Unsent message before leaving the viewport](screenshots/chromium/production-lazy-form-before.png)
![Message reset after scrolling back](screenshots/chromium/production-lazy-form-after.png)

Cause: [`PersonalAppDraftCall.tsx:79`](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/components/PersonalAppDraftCall.tsx#L79) and [`PersonalAppOpenCall.tsx:117`](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/components/PersonalAppOpenCall.tsx#L117) conditionally remove interactive frames. [`useNearViewport`, McpAppFrame.tsx:183](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/mcp-apps/McpAppFrame.tsx#L183) retains proximity/height, not view state. The concrete browser repro is on the draft card; the saved-card branch uses the same removal pattern and needs its own regression test.

**Fix and acceptance:** use bounded retention or an explicit state restoration protocol. Preserve edited inputs, displayed results, focus where appropriate and pending interactions across viewport transitions. Do not keep every historical frame running indefinitely. Add real-frame browser tests for draft and saved cards crossing the margin repeatedly; verify resource usage remains bounded.

Evidence: `logs/{chromium,webkit}-production-results.json`, case `lazy-form-state`, plus matching dev runs and WebKit screenshots.

### MCP-002: concurrent write offers orphan the displaced request

**P1 / High; functional.** Both engines reproduced this using the actual `PersonalAppOpenCard` and a controlled view issuing two `tools/call` requests. A 250 ms offer delay makes overlap deterministic. The backend contract was checked separately against the scratch daemon.

1. Run `browser-qa.mjs` or `race-timeout-qa.mjs` against dev.
2. The probe opens a saved app whose view sends writes 1 and 2 together.
3. Wait for native approval, then Cancel.
4. Inspect both response promises.

Actual: both requests enter `callPersonalAppTool`; only request 2 receives `The person declined this action`. Request 1 remains unresolved after 62 seconds. The real core confirms offer B replaces token A, leaving one pending approval; using token A is rejected. No unauthorized send was observed.

![Only the second concurrent request has settled after 62 seconds](screenshots/chromium/concurrent-after-timeout.png)

Cause: [`PersonalAppOpenCall.tsx:73`](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/components/PersonalAppOpenCall.tsx#L73) checks `pendingRef` before awaiting the offer, but sets it only afterward at 76. Both calls pass the guard and `settle` overwrites the first resolver. Cleanup at 62 knows only the current resolver. [`open.rs:407`, offer](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src-tauri/bridge-core/src/apps/open.rs#L407) intentionally deletes the previous approval before inserting the new one.

**Fix and acceptance:** reserve the write slot before awaiting, or explicitly reject every displaced request. Each incoming call must settle exactly once on approve, deny, replacement, failure and unmount. Preserve exact-argument binding and one-use tokens. Test double clicks, two different writes, reversed response order, rejected offer and unmount while an offer is in flight. Frontend serialization can preserve the wire format; any intentional replacement protocol must identify and settle the superseded request.

Evidence: both `*-browser-results.json`, `logs/chromium-race-timeout.json`, and `logs/backend-results.json` case `approval-replacement`.

### MCP-003: confirmation hides changed account/project identity

**P2 / Medium; UX and protocol.** Real core repro plus browser rendering of its response shape in both engines.

1. Lock a scratch manifest using OpenCode, server `qa-fixture`, account `personal`, cwd `/tmp/qa-personal`.
2. Revise account to `work` and cwd to `/tmp/qa-work`, leaving tools/provider/server unchanged.
3. Call `apps/lock_personal_app` with `allowWider: false`.

Actual: the core correctly returns `kind: widens`, empty added tools and `targetChanged: true`. The response and draft/summary/open payloads omit account/project. Rendering that response produces only `Target changes to claude.ai Slack via Claude Code.` in the seeded UI, repeating its existing label. The screenshot uses the demo's provider/server; the native fixture uses OpenCode/qa-fixture. Both exercise the missing identity fields. Ordinary write review also identifies only provider/server/tool.

![Confirmation omits the changed account and project](screenshots/chromium/account-widening-ui.png)

Sources: [`personal.rs:370`, widening](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src-tauri/bridge-core/src/apps/personal.rs#L370); wire [`messages/apps.rs:149`](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src-tauri/bridge-protocol/src/messages/apps.rs#L149) (`PersonalAppSummary`), 220 (`Widens`), 258 (`PersonalAppDraft`), 289 (`PersonalAppOpen`), 360 (`ApprovalRequired`); UI [`PersonalAppDraftCall.tsx:86`](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/components/PersonalAppDraftCall.tsx#L86), `PersonalAppOpenCall.tsx:104`, `StoreApps.tsx:177`.

**Fix and acceptance:** add bounded connection identity to the wire, including old/new identity for widening. Show account/project in access confirmation and exact-write review, with default-login and user-wide labels. Regenerate protocol types and add compatibility/drift tests. Account-only and cwd-only changes must be distinguishable when provider/server labels match. Display no credentials.

Evidence: `logs/backend-results.json` cases `account-widening`, `wider-lock-summary`, and both `*-failures-results.json` case `account-widening-ui`.

### MCP-004: catalogue and surface errors lack actionable recovery

**P2 / Medium; UX and backend resilience.** Three related, independently reproduced paths:

- Initial catalogue rejection, injected in both engines: Store says `No apps yet. Ask a chat to build one...`, with no error or Retry. It implies successful emptiness although loading failed.
- One malformed manifest row, injected into the scratch database alongside 100 healthy apps: real `apps/list_apps` fails with `a stored personal app is unreadable: EOF while parsing an object at line 1 column 1`. This demonstrates a backend path into that failure; it does not establish that ordinary writes corrupt manifests.
- Actual scratch-daemon refusal: opening a fixture while OpenCode personal apps are off returns guidance to Settings, Permissions or another provider. The surface shows only `Personal apps through OpenCode are off.` and no action. A separately injected transient open error also offers no Retry. A controlled 2 s delay shows only a status line without the project's normal loading skeleton.

![Failed catalogue shown as an empty My apps list](screenshots/chromium/catalogue-failure.png)
![Real runtime refusal has no recovery action](screenshots/chromium/real-daemon-connection-refused.png)

Sources: [`store.ts:47`, loadApps](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/apps/store.ts#L47) swallows rejection; [`StoreApps.tsx:162`](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/components/StoreApps.tsx#L162) interprets empty as no apps; [`personal.rs:439`, list](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src-tauri/bridge-core/src/apps/personal.rs#L439) aborts on a parse error; [`PersonalAppSurface.tsx:82`](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/components/PersonalAppSurface.tsx#L82) renders an error notice without an action. `errors.ts:259,365` truncates long friendly errors to their first sentence, dropping remediation in this refusal.

**Fix and acceptance:** model initial loading, successful empty, loaded and error states. Retain last-known data on refresh failure and expose bounded retry. Offer app-open Retry and relevant Settings/connection actions; never silently enable a provider. Keep healthy apps usable when one entry is unreadable, with an explicit invalid-entry or partial-failure state. Use existing loading primitives. Test initial/reload errors, one invalid app, transient error then retry success, and provider-disabled guidance.

Evidence: both `*-failures-results.json`, `logs/backend-results.json` case `one-corrupt-app`, and `logs/daemon-browser-results.json`. Socket timings in the last file are diagnostic only and excluded from the benchmark.

### MCP-005: failed frame startup leaves blank content indefinitely

**P2 / Medium; UX and frontend lifecycle.** Controlled module-request failure reproduced in both engines and both dev/production output. This demonstrates missing recovery, not an observed native packaging outage.

1. In a fresh context, abort the lazy `app-bridge-*.js` production chunk (or dev `ext-apps_app-bridge.js`).
2. Open the saved Slack DM app.
3. Observe the frame and console after failure.

Actual: the header/access disclosure remain, but the 320 px iframe has empty `srcdoc`, no error and no Retry. Chromium reports `Failed to fetch dynamically imported module`; WebKit reports `Importing a module script failed.`

![Blank content after the production chunk request is aborted](screenshots/chromium/production-frame-load-failure.png)

Cause: [`McpAppFrame.tsx:101`](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/mcp-apps/McpAppFrame.tsx#L101) starts a fire-and-forget initializer. The dynamic `Promise.all` at 104 and connection at 144 have no catch or visible startup error state.

**Fix and acceptance:** bound initialization, report startup errors in the host, and offer Retry. Close partial bridges/transports on failure/cancellation. Retry only the failed frame; retain sandbox/CSP restrictions. Cover import rejection, connection initialization failure and unmount during initialization. No wire change is inherently required.

Evidence: both `*-production-results.json` case `production-frame-load-failure`, plus corresponding dev results/screenshots.

### MCP-006: individual chart values have no keyboard equivalent

**P2 / Medium; accessibility.** Seeded stacked-bar, both engines, without injection. DOM/accessibility-tree inspection only; VoiceOver/NVDA were not run.

1. Open `Daily spend by harness`.
2. Try to focus a mark or inspect a per-day value using the keyboard.
3. Compare with pointer hover on Sep 25.

Actual: zero focusable marks. Accessible name is `stacked-bar of usd by day`, with axes/dates and aggregate legend totals, but no per-day/per-series values. Hover exposes Claude $0.12, Codex $0.07, OpenCode $0.02 and total $0.21 for Sep 25.

![Exact values exposed by pointer hover](screenshots/chromium/chart-pointer-tooltip.png)

Sources: [`charts.tsx:97`, ChartFrame](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/mcp-apps/visual/charts.tsx#L97) and [hit regions at 279](https://github.com/Atharva-Kanherkar/bridge-harness/blob/70d34883e7987d6dbc26446e0a8a0efc42a041a8/src/mcp-apps/visual/charts.tsx#L279). Handlers at 414, 465, 514 and 554 are also pointer driven and need parity tests; the concrete browser finding is the stacked-bar.

**Fix and acceptance:** expose category/series/value through keyboard interaction or an equivalent accessible table. Provide focus parity with hover and meaningful announcements. Test stacked-bar, line, scatter and heatmap without pointer use, then validate with a real screen reader. Keep the normal app styling.

Evidence: both `*-failures-results.json` case `chart-keyboard`, saved `*-chart-accessibility.txt` snapshots and screenshots.

### Latency

These are local fixture measurements, not remote MCP service latency or an SLO. UI timings include Playwright click/wait overhead, cached assets and the demo API. The frame is recreated for each sample. The script's historical label `cold-frame-latency` means fresh frame, not cold cache. Percentiles use nearest rank.

| Operation | Samples | p50 ms | p95 ms | Max ms |
|---|---:|---:|---:|---:|
| Production demo open, Chromium | 8 | 107.73 | 129.06 | 129.06 |
| Production demo open, WebKit | 8 | 182.72 | 207.59 | 207.59 |
| Core catalogue: 0 personal apps | 40 | 0.20 | 0.29 | 0.31 |
| Core catalogue: 10 personal apps | 30 | 0.62 | 0.89 | 0.95 |
| Core catalogue: 50 personal apps | 30 | 18.01 | 21.39 | 32.38 |
| Core catalogue: 100 personal apps | 30 | 21.34 | 39.10 | 44.41 |

Eight UI observations are descriptive, not a reliable tail-latency estimate. Core samples use five warmups, a debug daemon, Unix-socket round trips and 128 KiB repeated HTML body per synthetic app. The actual HTML has seven wrapper bytes in addition to that body. The 100-app list response was 40,935 bytes and excludes view HTML, although listing still parses manifests. No performance defect is asserted solely from these samples.

Three local live Codex tests logged spawn-to-ready times of 1,234 ms (inventory/read), 382/157 ms (project/user-wide isolation), and 343 ms (approved write). These are single observations against a fake MCP server, not connector percentiles. Full tests took 7.38 s, 3.44 s and 1.94 s, including setup/assertions. Raw catalogue/UI arrays are in the corresponding JSON logs.

### Passing checks and explicit limits

- **Build/lint:** `bun run build` passed TypeScript/Vite; `bun run lint` passed its ratchet. Vite took 16.24 s. No full `bun run test` claim is made.
- **Frontend:** 156 tests passed across 13 files covering frame/visual, app store, transcript and personal app/launcher components. Node 26 required `NODE_OPTIONS=--no-experimental-webstorage` so jsdom owns localStorage. Initial environment-only failures were resolved before the successful saved run.
- **Backend:** `cargo test --locked --manifest-path src-tauri/Cargo.toml -p bridge-core --lib apps:: -- --nocapture` passed 185 tests, six initially ignored. Three selected ignored Codex tests then passed individually: inventory/read without a model turn, project versus user-wide isolation, and the exact approved write reaching the fake MCP server. Three other ignored tests remain unexercised.
- **UI flows:** preview prefill/read/dry-run, Lock and Revise, saved-app native Cancel/Send, canonical approval arguments, pin/unpin, on/off launcher filtering, delete confirmation, both themes, visual expansion/Escape. The real scratch daemon persisted off state through reload.
- **Visuals:** 16 valid specs covered all 21 forms in both engines without overflow or JavaScript errors. The seeded visual had no horizontal overflow at the three tested sizes.
- **Boundaries:** actual `personalViewDocument` blocked fetch, WebSocket, CSS/image/frame/form loads, popup, self-navigation and parent DOM access in both engines. Real core rejected wrong owner/hash, unknown tools, oversized arguments, expired/replaced approvals and off-app tokens. Disable revoked pending approval; delete cleaned versions/opens. These checks are not a general security audit.
- **Console:** no errors in ordinary dev UI flows or the 21-form pass. The aborted module produces the expected unhandled error documented in MCP-005. Production happy paths completed before the separate injected failure.
- **Not exercised:** installed Tauri/WebView behavior, native WebRTC isolation switch, real remote connector/account latency, remote auth expiry/reconnection, live Claude/OpenCode/Cursor integrations, real screen-reader software, soak/resource-leak profiling and the full repository suite. Browser results are not native verification.

### Ranked work order, regression coverage and scope

1. MCP-001/002: prevent lost work and settle every write request. Add real-frame and deferred-offer regressions first.
2. MCP-003: expose the real connection identity before access changes or sends are approved.
3. MCP-004/005: explicit loading/error/retry states, healthy catalogue availability, connection guidance and startup cleanup.
4. MCP-006: keyboard data inspection and screen-reader validation.

Use Tailwind v4, existing tokens and UI primitives. Do not add stylesheets or alternate app surfaces. Regenerate protocol output if wire types change. Fixing PRs need the relevant new regressions, focused checks, build/lint and the repository-required full tests before opening. Repeat Chromium/WebKit checks and perform native checks separately.

Explicitly refuted within the tested scope: approval replacement did not permit an unapproved send; account/project changes were detected by core; wrong owner/hash and unknown tools were rejected; app disable revoked approvals; browser CSP blocked the exercised escape paths. Do not weaken these protections while fixing UI defects.

Out of scope: implementing fixes, community marketplace installation/signing, unrelated built-in app behavior, changing provider opt-ins or weakening approvals/sandbox restrictions. Product code was unchanged.

### Evidence bundle

This directory contains scripts, JSON, accessibility snapshots and screenshots. [README.md](README.md) gives reproduction commands. [baseline.json](baseline.json) supports future comparison. The discovery rubric yields 89/100 for the observed feature paths: functional 70, UX 76, accessibility 92, other observed categories 100. This bookkeeping score is not a whole-app score or release signoff. No earlier baseline was supplied.
