# fix-mcp-apps-1562: Test Contract

Issue #1562, audited on `main` at `b0081ff04`, where this branch starts. The
issue lists 11 findings (01 to 11) and a Store builder. This branch fixes all
11 findings and adds the builder's entry, save and resume actions on top of
the existing chat. The split chat and preview subpage inside the Store, with
its own agent, project and connection pickers, is not in this branch.

Protections that stay as they are: a write never runs without the person
approving the exact canonical JSON, approval tokens are single use and bound
to the open, owner and hash, only the native client locks a version, the
sandbox and view CSP are unchanged, no provider opt-in is turned on by Bridge,
and `testing/fix-mcp-apps-qa-findings.md` still holds.

## Functional Behavior

### 01: Off also turns off the app's previews

- A draft or locked preview whose app id is a locked app that is turned off
  makes no tool call: `apps/preview_personal_app_tool` is refused in core for
  reads and for simulated writes, with zero adapter requests.
- `apps/get_personal_app_draft` still answers, so the design stays
  inspectable, and reports `appOff: true`. A draft for a new app (nothing
  locked under its id) is never off.
- Turning the app on again restores the preview. Deleting the app ends the
  preview; recreating the id does not revive it.
- The card says the app is off, mounts no live calls, and offers "Open the
  Store" when the host provides it.

### 02: a wider-access confirmation names what was reviewed

- A `widens` answer carries an opaque `review` id derived from the app's
  generation, the baseline version and hash, and the candidate hash.
- `allowWider` commits only when the lock call carries the `review` that
  matches the current baseline and candidate, checked in the same transaction
  as the insert. A missing or stale `review` stores nothing and returns the
  fresh `widens` diff with a fresh `review`.
- The card shows the fresh diff, says access changed since the review, and
  needs a new decision. A client talking to an older daemon (no `review` in
  the answer) sends none.

### 03: the pane's toolbar and frame describe the same app

- The pane reopens when the catalogue entry's content hash or lock time
  changes, not only its version, so a delete and recreate under the same id
  and version (even with identical content) closes the old surface, clears
  its approval sheet and opens the new one once.
- A late answer from the superseded open is closed and ignored.

### 04: simulated writes and live approvals read differently

- Every simulated write in a draft or locked preview adds a host-owned result
  under the frame: "Preview only · Nothing sent", the tool, the destination
  and the arguments on request, whatever the view itself displays.
- Draft, locked preview and history each have their own sentence. A saved app
  says that approving sends a real request, and its no-isolation notice no
  longer says writes only show what would be sent.

### 05: a preview that never starts cannot be locked

- The frame tracks loading, waiting for the view, ready and failed. In an
  unlocked draft, a view that does not complete the MCP Apps handshake within
  `VIEW_HANDSHAKE_TIMEOUT_MS` after its document is assigned fails with
  "Retry preview". A saved app's view, and a locked preview's, is never
  replaced by that failure: a view locked before this change that only draws
  static content stays on screen. A failed input delivery fails the same way. Events from an
  attempt that was retried or failed are ignored.
- "Lock version" is enabled only while the preview is ready. The card shows
  "Untested" until a tool call from the view has succeeded, then "Tried". A
  failed preview also offers "Fix in chat".

### 06: failures leave a way forward

- "Turn on" that fails shows the error beside the button, on the off screen,
  and the button is busy while it runs.
- A saved app whose open cannot be loaded offers "Try again"; in the pane
  that reopens the app once with a fresh open.
- A draft that cannot be loaded offers "Try again" and, in a live chat, "Ask
  for a new preview". No write is ever retried automatically.

### 07: the approval sheet is modal

- A personal app's approval renders in the shared modal dialog: everything
  outside is inert, focus starts on Cancel, Tab stays inside, Escape and
  Cancel decline once, and focus returns to where it was. Exact arguments and
  one settlement per request are unchanged.

### 08: an older answer never overrides a newer one

- Successful and failed reads settle in request order: an answer older than
  the newest settled one is dropped, so it cannot clear a newer failure or
  cancel its retry.
- A setter takes its place in that order when it is sent, not when it
  answers.

### 09: an unreadable app never holds an invisible pin

- The catalogue reports an unreadable app's pin position. The Store counts it
  and offers "Unpin". Unpinning and turning it off work by id without reading
  the manifest. Pinning it is refused. Counts agree after a restart.

### 10: delete and action feedback stay in view

- Delete asks in a modal dialog that names the app and says every version
  goes. Cancel and Escape close it and return focus; Delete removes the app.
- Action feedback renders in a notice that stays at the top of the visible
  list, never above or below the viewport.

### 11: the launcher finds what the Store finds

- One matcher covers name, intent, server, agent, account and project for
  personal apps, used by the launcher and the Store. Apps that are off stay
  out of the launcher.
- Store groups with no match are hidden. Personal apps sharing a name show
  their connection. A 21st app is listed and opens by id.

### Builder: entry, save and resume

- Store, Apps has a persistent "Build an MCP app" action beside search, in
  the empty state and in the no-match state, with an example request. My apps
  comes before the built-ins.
- The action starts a new top-level chat with the request in its composer,
  unsent. The chat that was open keeps its own unsent text.
- A locked draft card shows the version and offers "Open now" and "Pin" when
  the host provides them, and "Edit in chat". A saved row and its pane offer
  "Edit in chat", which starts a chat with a revise request naming the app id.

## Unit Tests

Rust (`cargo test -p bridge-core --lib apps::`):

- `draft::tests::off_refuses_every_preview_call_and_reenabling_restores_it`
- `draft::tests::a_new_drafts_preview_is_never_off_and_deletion_never_revives`
- `personal::tests::a_stale_wider_review_stores_nothing_and_returns_the_fresh_diff`
- `personal::tests::a_wider_lock_needs_the_matching_review`
- `registry::tests::an_unreadable_app_can_be_unpinned_and_turned_off_by_id`
- existing `apps::` tests stay green, updated where `allowWider` now needs a
  review.

Protocol (`cargo test -p bridge-protocol`): round trips for the new optional
fields; generated artifacts in sync.

Vitest:

- `src/apps/store.test.ts`: an older success cannot clear a newer failure or
  its retry; setters are ordered by send time.
- `src/apps/registry.test.ts`: personal matcher covers intent, account and
  project; duplicate names are disambiguated.
- `src/mcp-apps/McpAppFrame.test.tsx`: a silent view fails after the
  handshake timeout; a late initialize after retry is ignored; state reports.
- `src/components/PersonalAppDraftCall.test.tsx`: lock waits for ready;
  simulated write notice; stale review shows the fresh diff; off state; load
  failure offers retry; locked card actions.
- `src/components/PersonalAppOpenCall.test.tsx`: modal approval; live copy;
  load failure retry.
- `src/components/PersonalAppSurface.test.tsx`: reopen on hash and lock time
  change; turn-on failure is shown.
- `src/components/StoreApps.test.tsx`: delete dialog, visible notice, hidden
  empty groups, unreadable pin, builder action in toolbar and empty states.
- `src/components/AppLauncher.test.tsx` (or its sections test): "teammate"
  finds the app by intent; 21 apps.

## Integration / Functional Tests

- `draft::tests::existing_query_inventory_draft_preview_lock_reload_flow`
  stays green with the fake adapter.
- Contract tests for Tauri commands: `cargo test -p bridge-deck --lib`.

## Smoke Tests

- `bun run build`, `bun run lint`, focused vitest files above, `cargo test
  -p bridge-core --lib apps::`, `cargo test -p bridge-protocol`. The full
  suite runs in CI.

## E2E Tests

- Mock backend in Chromium at 900 × 620 and 1440 × 900: Store, Apps shows the
  builder action; Delete opens a dialog inside the viewport; the launcher
  finds the demo app by "teammate".

## Manual / cURL Tests

N/A. No HTTP surface changes. An installed macOS smoke test with a local MCP
fixture is not run from this branch and is listed as open in the PR.

## Review round 1 (PR #1564)

Added after the first review. Each line is a behaviour the fix must keep.

- A wider acceptance whose baseline moved, where the draft no longer widens
  the newer version, stores nothing and returns an error; the newer version
  stays the latest. A fresh Lock without an acceptance still works.
  (`personal::tests::a_stale_acceptance_never_replaces_a_newer_version_it_no_longer_widens`,
  draft card test for the refused acceptance.)
- Lock does not rebuild an initialized frame: same element, document not
  assigned again, input sent once. Chromium check: typed text and a lookup
  result survive Lock.
- The pane mounts a view only when the open and the list name the same
  content. A slow list read shows loading; a rejected one shows an error with
  Try again. Neither shows the view.
- Edit in chat from a saved row or the pane starts the chat in the app's
  project, on its agent and account. What is not available is named in the
  request, which asks for a connection before previewing.
- The approval dialog keeps Cancel and Send inside a 420 x 480 window with a
  long request (Chromium check).
- Two apps with one name show and announce a short connection label in the
  launcher.
- A locked card whose view never completes the handshake shows no startup
  badge; an unlocked draft still shows "Starting".
