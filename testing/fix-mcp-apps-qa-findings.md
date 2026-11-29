# fix/mcp-apps-qa-findings: Test Contract

Fixes the six findings of the MCP Apps UI audit (MCP-001 to MCP-006). Evidence
and repro scripts: `testing/mcp-apps-qa-2026-11-29/` at commit `633fb883`.
Tested source of the audit: `70d34883`; every file it cites is identical on
`main` at `d790aea3`, where this branch starts.

Protections the audit confirmed stay as they are: a write never runs without
the person approving the exact canonical JSON, tokens are single use and bound
to the open, owner and hash, core still replaces a pending approval on a new
offer, the sandbox (`allow-scripts` only) and the view CSP are unchanged, and
no provider opt-in is ever turned on by Bridge.

## Functional Behavior

### MCP-001: offscreen personal app views keep their state

- A personal app view (draft preview card or saved app card) that scrolls
  beyond the 800 px near-viewport margin stays mounted. Typed input, the
  result it shows, focus inside it and any call it is waiting on survive the
  round trip.
- Retention is bounded: at most `RETAINED_VIEWS` (4) personal views that are
  off screen stay mounted, the most recently seen ones. The fifth most recent
  is released and shows its height placeholder, exactly as before; it remounts
  fresh only when it comes near the viewport again.
- A view with a tool call in flight, an offer in flight or an approval sheet
  open is held: it is never released, whatever the limit. When the hold ends
  off screen it counts as just seen.
- Visual (chart) frames keep today's lazy mount: they redraw from their input.
- Frames that were never near the viewport are never mounted.

### MCP-002: every write request settles exactly once

- The saved app card reserves its single write slot synchronously, before it
  awaits the offer. A second write that arrives while the first is being
  offered or waits in the sheet is refused at once with "Another action is
  waiting for approval" and never reaches core.
- Each view call settles exactly once: approve (result or error), deny
  ("The person declined this action"), refusal of a second write, a failed
  offer (the offer's error, slot released), and unmount ("The app was closed
  before the action was sent", or, while an approval is being sent, a message
  that says it may have gone through). A late answer after any settlement is
  ignored: no second settlement, no sheet, no state change.
- The wire format is unchanged. Exact-argument binding and one-use tokens
  are unchanged.

### MCP-003: confirmations name the account and project

- Wire, all optional and omitted when absent (older payloads decode):
  `account` and `cwd` on `PersonalAppSummary`, `PersonalAppDraft`,
  `PersonalAppOpen` and `PersonalAppCallResult::ApprovalRequired`;
  `before` and `after` (`PersonalAppConnection {harness, account?, cwd?,
  server}`) on `LockPersonalAppResult::Widens`. Ids and paths only; no
  credential, home folder or token is ever sent.
- Labels: no account reads "your own login"; no cwd reads "user-wide".
- The wider-access confirmation lists each changed part of the connection
  as "Account changes from your own login to work." and the same for the
  agent, project and server, so an account-only change and a cwd-only change
  are distinguishable when agent and server match. An older daemon without
  `before`/`after` keeps the existing sentence.
- The write review sheet names the server, agent, account and project:
  "slack_send_message on claude.ai Slack via Codex, work account, project
  /tmp/qa-work. Nothing is sent until you send it."
- The access details of both cards list the account and project. Card
  headers and Store rows add the account and project only when they are not
  the defaults.

### MCP-004: catalogue and app-pane failures are recoverable

- Core: one unreadable stored app never hides the others.
  `apps/list_apps` returns every readable app and lists the unreadable ones
  in `unreadablePersonal: [{id, version}]`. `apps_open`'s listing skips them.
  Opening an unreadable app still refuses with its own message.
- The apps store models `loading` (no answer yet), `ready`, and `failed`
  (with `stale` when an earlier list is still on screen). A failed read keeps
  the last list. After a failure it retries on its own at 1 s, 2 s and 4 s,
  then stops; `retryApps()` reads at once and restarts that schedule. An
  `apps/changed` hint still rereads.
- Store, Apps tab: a skeleton while My apps loads; never "No apps yet"
  before a successful answer; an error alert with Retry when a read failed
  ("Showing the last list." when stale); each unreadable app listed as
  unreadable with its id, version and a confirmed Delete.
- App pane (`PersonalAppSurface`): a skeleton under "Opening {name}" while
  opening; a failed open shows the error and "Try again", which opens again;
  an OpenCode app refused because personal apps through OpenCode are off
  shows the full guidance and "Open Settings" (Settings, Permissions) plus
  "Try again". Bridge never changes the setting itself.

### MCP-005: a frame that fails to start says so

- Frame startup (loading the host modules and connecting the bridge) is
  bounded by `STARTUP_TIMEOUT_MS` (15 s).
- On an import rejection, a connect failure or the timeout, the partial
  bridge is closed, the frame is replaced by an alert in the card ("{title}
  didn't start." plus the reason) with "Try again".
- "Try again" mounts a fresh frame for that card only. Other frames are not
  touched. The fresh frame keeps `sandbox="allow-scripts"` and the CSP.
- Unmounting during startup closes any partial bridge and reports nothing.

### MCP-006: chart values are reachable without a pointer

- Every chart form with marks (vertical bars incl. stacked, grouped and
  waterfall; horizontal bars; line and area; scatter; heatmap; proportion;
  funnel) is a single tab stop with an accessible name and a description of
  the keys.
- Arrow keys move the same highlight hover shows (Right/Down next, Left/Up
  previous, Home, End; heatmap moves by column with Left/Right and by row
  with Up/Down). Escape and blur clear it. The visible tooltip matches hover.
- A polite live region inside the chart announces the highlighted entry:
  category, each series with its value (and "estimate" when it is one), and
  the total where hover shows one. Example, stacked-bar Sep 25:
  "Sep 25: Claude $0.12, Codex $0.07, OpenCode $0.02. Total $0.21."
- The visible tooltip is hidden from assistive tech so nothing is read twice.
- Styling stays the app's: tokens only, focus ring from the existing ring
  token.

## Unit Tests

- `src/mcp-apps/retention.test.ts`
  - a view stays live while near and after it scrolls away
  - only the `RETAINED_VIEWS` most recently seen offscreen views stay live
  - a held view is never released; when its hold ends off screen it counts as just seen
  - a released view comes back only when it is near again
  - forgetting a view frees its place
- `src/components/PersonalAppOpenCall.test.tsx`
  - a second write while the first is being offered is refused at once and never reaches core (double click)
  - two different writes: only the first is offered and the sheet shows its exact arguments
  - the first offer answering after the second was refused still opens the sheet for the first (reversed order)
  - a rejected offer settles the call with its error and frees the slot
  - unmounting while an offer is in flight rejects once and ignores the late answer
  - every call settles exactly once across approve, deny, refusal, failure and unmount
  - the frame is held while a write waits and released after
  - the write sheet names the account and project
- `src/components/PersonalAppDraftCall.test.tsx`
  - the preview frame stays mounted after it scrolls away and comes back
  - wider access names an account-only change and a project-only change
  - an older daemon's widening without before/after keeps the old sentence
- `src/components/personalAppShared.test.ts`
  - default labels are "your own login" and "user-wide"; identity text never includes anything but ids and the path
- `src/mcp-apps/McpAppFrame.test.tsx`
  - host modules that fail to load show the error and Try again, which starts only that frame
  - a bridge whose connection fails is closed and reported
  - startup that does not finish within `STARTUP_TIMEOUT_MS` is reported and its partial bridge closed
  - unmounting during startup closes the partial bridge and reports nothing
  - a retried frame keeps the sandbox and the CSP
- `src/apps/store.test.ts`
  - loading before the first answer, ready after it; an empty answer is ready, not loading
  - a failed first read is failed, not empty, and retries at 1 s, 2 s, 4 s, then stops
  - a failed reread keeps the last list and is stale
  - `retryApps` reads at once and a success clears the failure
  - unreadable apps from core reach the store
- `src/components/StoreApps.test.tsx`
  - My apps shows a skeleton while loading, never "No apps yet"
  - a failed catalogue shows an error with Retry, and Retry loads the list
  - a failed reread keeps the list and says so
  - an unreadable app is listed as unreadable and can be deleted after confirming
  - a non-default account and project show on the row
- `src/components/PersonalAppSurface.test.tsx`
  - opening shows the skeleton under "Opening Slack DM"
  - a failed open offers Try again, which opens again
  - OpenCode turned off shows the full guidance and Open Settings, and never saves preferences
- `src/mcp-apps/visual/VisualView.test.tsx`
  - stacked-bar: arrow keys read each day's series values and total
  - line: arrow keys move the highlight point by point
  - scatter: arrow keys read each point's x and y
  - heatmap: arrow keys move across columns and rows
  - horizontal bars, proportion and funnel: arrow keys read each entry
  - Escape and blur clear; the tooltip is hidden from assistive tech; every chart is one tab stop
- Rust `bridge-protocol` `messages::apps::tests`
  - personal app identity round-trips and is omitted when it is the default
  - an older payload without identity or unreadable apps still decodes
- Rust `bridge-core` `apps::personal::tests`
  - widening reports the connection before and after
  - account-only and project-only changes are distinguishable
  - one unreadable app never hides the others
  - summaries carry the account and project
- Rust `bridge-core` `apps::open::tests` and `apps::draft::tests`
  - a write's approval and an open name the connection's account and project
  - the draft card names the account and project

## Integration / Functional Tests

- `cargo test --locked --manifest-path src-tauri/Cargo.toml -p bridge-protocol` (generated protocol and schema drift)
- `cargo test --locked --manifest-path src-tauri/Cargo.toml -p bridge-core --lib apps::`
- `NODE_OPTIONS=--no-experimental-webstorage bunx vitest run src/mcp-apps src/apps src/components/PersonalAppDraftCall.test.tsx src/components/PersonalAppOpenCall.test.tsx src/components/PersonalAppSurface.test.tsx src/components/StoreApps.test.tsx src/components/AppLauncher.test.tsx src/components/VisualCall.test.tsx src/components/personalAppShared.test.ts src/transcript/personalApp.test.ts`
- `bun run check:visual` (the checked-in visual bundle matches the chart source)

## Smoke Tests

- `bun run build` passes.
- `bun run lint` and `node scripts/clippy-ratchet.mjs` pass their ratchets.
- `bun run dev`: the New chat demo shows the draft card with its frame, the
  saved Slack DM opens from the Apps launcher, the Store's Apps tab lists My
  apps.

## E2E Tests

Real browsers (Playwright, fresh profiles, Chromium and WebKit) against
`bun run dev`:

- `scripts/smoke-personal-apps.mjs` (extended): type an unsent message in the
  draft card and in the saved app card, scroll past the margin and back three
  times, the text and the shown result survive; with more personal frames
  than `RETAINED_VIEWS` the live personal frame count stays bounded.
- The audit's probes (from the evidence commit) rerun against this branch's
  dev server: `browser-qa.mjs` cases
  `lazy-form-state`, `concurrent-writes`, `surface-error-recovery`,
  `slow-surface-open`; `failure-qa.mjs` cases `catalogue-failure`,
  `account-widening-ui`, `chart-keyboard`; `production-qa.mjs` case
  `production-frame-load-failure` (with Try again after the abort is lifted).
- Screenshots, light and dark, before and after, for the PR.

## Manual / cURL Tests

There is no HTTP surface; core speaks JSON-RPC over a Unix socket. Use only a
fresh scratch data directory, never the person's data:

```sh
cargo build --manifest-path src-tauri/Cargo.toml -p bridged
src-tauri/target/debug/bridged --data-dir /tmp/bmqa-fix --health-addr none --listen 127.0.0.1:4398 --allowed-origin http://127.0.0.1:1420
# then, from a checkout of the evidence commit 633fb883, with its dataDir
# pointed at /tmp/bmqa-fix:
node testing/mcp-apps-qa-2026-11-29/backend-qa.mjs
```

Expected on this branch: `account-widening` carries `before`/`after` with the
accounts and folders; `wider-lock-summary` and `open-identity` expose
`account` and `cwd`; `one-corrupt-app` lists the healthy apps and reports
`qa-broken` as unreadable instead of failing; `approval-replacement` is
unchanged (core still replaces; the frontend never offers twice).

Not run here: installed Tauri/WKWebView, a real screen reader (VoiceOver or
NVDA), real remote connectors. Browser WebKit is not native verification.
