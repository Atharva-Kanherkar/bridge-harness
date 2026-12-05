# feat/everywhere: Test Contract

Bridge Everywhere: autocomplete in every app you type in, Tab twice to write the
whole reply, hold ⌥⌘ to ask, and named work sessions it writes from. The
reference product is opsis.app; this contract maps each of its features to a
Bridge behavior and to the proof that the behavior works.

Locked before implementation. Changes to it are committed separately.

## Parity map

| Opsis feature | Bridge behavior | Proof |
|---|---|---|
| Autocomplete at the cursor in any app after a pause | Native watcher reads the focused text field over Accessibility, asks `everywhere/everywhere_complete` (mode `continue`) after the pause, draws ghost text at the caret | Swift unit checks, practice-field E2E, live model run |
| Tab keeps the next phrase, Shift+Tab one word, Esc "not now", typing hides it | Key router state machine over a CGEventTap (other apps) or a local monitor (Bridge's own practice field) | Swift unit checks, practice-field E2E |
| Tab twice: write the whole reply, expand rough notes, rewrite a selection | Double Tab within 350 ms: empty field → `write`, text → `expand`, selection → `rewrite`; Esc within 5 s restores the original | Swift unit checks, practice-field E2E |
| Each suggestion names its sources | Every result carries validated `sources`; the chip reads "From Numbers and Mail" | Rust unit tests, E2E screenshot |
| Pulls from more than one place | Context = the window you're in + work sessions + Bridge memory + connector inbox (Slack, Gmail, GitHub, Linear, Notion) + Bridge chats | Rust unit + integration tests |
| Remembers: work sessions with a plain name and summary | Activity is split into sessions at a 15 minute idle gap and named by the background engine (heuristic fallback); Memory → Sessions lists and searches them | Rust tests, Vitest, Playwright |
| Sounds like you | Writing samples per app and place go into the prompt as style examples | Rust unit tests |
| Wherever you type, not in code editors and terminals | Built-in categories: terminals, code editors and Bridge itself default to off (can be turned on) | Rust unit tests |
| Private windows and password managers always skipped | Password managers, secure text fields and private/incognito windows are hard-skipped; no setting can turn them on | Rust + Swift unit tests |
| Hidden from screen shares by default | Every Everywhere panel uses `sharingType = .none` while "Hide in screen shares" is on (default). Best effort: on macOS 15 and later, ScreenCaptureKit can still capture such windows, and the setting says so | E2E: the property on every panel with the setting on and off, plus a ScreenCaptureKit check when the process may record the screen |
| Easy to ignore, no notifications or badges | No notification API is used anywhere in Everywhere | Source scan test |
| Ask: hold two keys over any app | Hold ⌥⌘ alone for 350 ms → Ask panel; front app included unless turned off for that question; answer links its sources; Esc closes and returns to the previous app | Swift unit checks, practice-field E2E |
| You choose which apps it sees; capture level Titles / Shared / Everything | Default access + per-app access (`off`, `suggest`, `remember`) and a capture level, enforced natively and again in core | Rust unit tests, Vitest |
| Pause from the edge handle | A small handle on the screen edge pauses (1 hour) and resumes; Settings can pause until resumed | Swift unit checks, E2E |
| Delete history | Delete all, one session, or one app's history (sessions, activity, assists, samples) | Rust integration tests, Vitest |
| Connect your tools; import memory | Reads the connectors already connected in your harnesses: Claude Code's connectors and MCP servers are looked up live, read-only, when you Ask (and, if you choose, when you Tab twice); Codex's servers are listed, and Ask uses the ones the person switches on after allowing Codex at their own risk (Bridge cannot hold Codex to reads). The inbox (Slack, Gmail, GitHub, Linear, Notion) feeds every suggestion. Import is reused | Rust unit + integration tests, fixture-connector live eval, Vitest |
| (Bridge addition) One place to manage it | Settings → Everywhere is a dashboard: status, today's numbers, recent suggestions with their sources, apps, connectors, what is remembered, history | Vitest, Playwright screenshots |
| (Bridge addition) Proof it keeps working | An eval suite: recorded replies replayed in CI, and a live suite against the real harness model with a pass bar | `everywhere::eval` tests, live report in the PR |

Out of scope, said in the PR: Windows; Google Calendar one-Tab invites and
Drive/Outlook (Bridge has no such connectors); Opsis's cloud claims (server-side
encryption, a training opt-in) because Everywhere keeps its data in the local
database and calls models through the user's own harness login.

## Functional Behavior

### Settings (`everywhere/get_everywhere_settings`, `everywhere/save_everywhere_settings`)
- A fresh install reads `configured: false` with `enabled: false`, provider
  `claude`, model `haiku`, `tabTwice: true`, `askEnabled: true`,
  `askIncludeFrontApp: true`, `hideFromScreenShare: true`, `captureLevel: shared`,
  `defaultAccess: suggest`, `pauseMs: 450`, `paused: false`, `pausedUntil: null`,
  no app rules.
- Saving stores the blob in `configuration_entries` and returns `configured: true`.
- Validation refuses a blank provider or model, `pauseMs` outside 200–2000, a
  `pausedUntil` that is not RFC 3339, an app rule with a blank bundle id, and a
  rule that grants access to a hard-skipped app.
- The snapshot carries the compiled policy the native layer applies: hard-skipped
  bundle ids, default-off bundle ids and prefixes, private-window title patterns,
  and the apps seen so far with their effective access.

### App policy
- `effective_access(bundle, window_title, role)`:
  - secure text field role/subrole → `skip` (reason `secure_field`)
  - password manager bundle → `skip` (reason `password_manager`)
  - title matching a private-window pattern → `skip` (reason `private_window`)
  - an explicit rule → its access
  - terminal or code editor or Bridge → `off` (reason `code_or_terminal` / `bridge`)
  - otherwise `defaultAccess`
- Core re-applies the policy on every complete, ask and activity call; text from
  an app that is off or skipped is refused (`complete`/`ask`) or dropped (activity).

### Capture levels (what is remembered)
- `titles`: activity keeps app name and window title, never text.
- `shared`: titles for every allowed app, text only from apps set to `remember`.
- `everything`: titles and text from every app set to `suggest` or `remember`.
- Writing samples follow the same rule as text.
- Text sent for a live completion is used for that request and not stored unless
  the capture level allows it.

### Completion (`everywhere/everywhere_complete`)
- Refuses when Everywhere is off or paused (`pausedUntil` in the future or
  `paused` with no end), and when the app's effective access is `off`/`skip`.
- `continue`: needs text before the caret; returns at most 200 characters; never
  repeats the draft's tail (overlap is stripped); mid-word continuations keep no
  leading space, word-boundary continuations get exactly one.
- `write` (empty field), `expand` (rough notes), `rewrite` (selection): return the
  full replacement text, at most 1500 characters.
- Context sources: S1 is the window you're in (when it has text), then up to 5
  ranked by keyword overlap from work-session activity, Bridge memory, the
  connector inbox, and Bridge chats; each excerpt at most 600 characters,
  except S1, which keeps the last 1,800 characters of the window (the thread
  being replied to is the context that matters most).
- Untrusted text is fenced; a `</` inside it cannot close a fence.
- The model answers JSON `{"text": "...", "sources": ["S1"]}`; JSON inside a code
  fence is accepted; anything unparseable returns empty text (never raw model
  output into someone's message); cited ids not offered are dropped.
- Style: up to 3 writing samples from the same app and place, else the same app.
- Each call records an assist row (mode, app, place, suggestion, source labels).

### Connectors (`everywhere/list_everywhere_connectors`)
- Lists every connector the person's harnesses report: Claude Code from its
  cached `mcp list` discovery (claude.ai connectors, plugin servers, user
  servers) and Codex from `codex mcp list --json`. Each entry has harness,
  server, display name, family when Bridge knows it, status (`connected`,
  `needs_sign_in`, `failed`, `disabled`, `unknown`), `usable`, a `reason` when
  not usable, `readOnly`, and the person's `enabled` toggle.
- `readOnly` is true when the harness can hold a hidden session to read-only
  tools on exactly the chosen servers (`briefing_policy::adapter_may_brief`):
  Claude yes; Codex and OpenCode no.
- `usable` requires a read-only harness, or Codex once the person allowed it
  (see Codex connectors below). A Codex connector before that is not usable,
  and its reason names the switch that allows it. A connector that is not
  connected is not usable either, and says why.
- A connector on a read-only harness is on unless the person turned it off (a
  `connectors` rule with `enabled: false`). A Codex connector starts off and is
  on only with a rule `enabled: true`. `connectorLookups` is `off`, `ask`
  (default) or `ask_and_write`.
- `refresh: false` answers from the cached snapshot; `true` re-probes.

### Connector lookups
- Ask, and write/expand/rewrite when `connectorLookups` is `ask_and_write`, run
  one hidden turn on Claude when at least one enabled, usable, connected
  connector exists: built-in tools denied, only read-verb tools on the enabled
  servers, at most 4 tool calls, a 45 second wall, ephemeral (no transcript).
- Every successful tool result becomes a citable source `T1`, `T2`, ... (kind
  `connector`, app = the connector's display name, title = the tool, excerpt
  at most 600 characters, link only when its host is on the family's
  allowlist). Cited ids must be offered local ids or observed tool ids.
- A lookup that cannot run or fails (no usable connector, sign-in needed,
  timeout) falls back to the local-context answer; the answer still arrives.
- `continue` never calls a connector; it uses local context and the inbox.

### Codex connectors, at the person's own risk
- Codex has no per-call tool gate, so Bridge cannot hold a Codex lookup to
  read-only tools. The person may allow it anyway:
  `settings.unrestrictedHarnesses = ["codex"]` (default empty). Validation
  accepts only `codex`, once.
- Only Ask uses Codex connectors. Tab twice (also with `ask_and_write`) and
  `continue` never do.
- With enabled, usable connectors on both Claude and Codex, Ask runs both
  lookups at once and answers from the one whose reply used more of what its
  tools returned; a tie goes to the read-only one.
- The Codex lookup is one hidden, ephemeral `codex app-server` thread on the
  fast Codex model, `sandbox: read-only`, `approvalPolicy: never`. Its launch
  first reads Codex's config for the lookup folder, then starts Codex with
  every MCP server except the switched-on ones turned off; apps, plugins,
  remote plugins and skill-installed servers off; the shell, unified exec,
  computer use, browser use, the in-app browser, image generation, image
  viewing, multi-agent, code mode, hooks, memories, goals, skill search and
  tool suggestions off; and web search disabled. It refuses to run (and Ask
  answers from local context) unless Codex's own config then shows every one of
  those off and each switched-on server present and on, and, once the thread
  starts, no server outside the scope offers a tool.
- During the turn Bridge reads every item. Anything other than a message,
  reasoning, a plan or an MCP call on a switched-on server stops the lookup,
  as do a fifth tool call and the 45 second wall. Every request Codex sends
  (an approval, an MCP elicitation, a question) is declined.
- Sources from a Codex lookup follow the same rules as Claude's: only results
  Bridge saw a call return.
- `everywhere_ask` returns `unrestrictedCalls`: every tool call a Codex lookup
  made, in order (harness, connector, tool, whether it returned), including
  calls that failed or never finished. The Ask panel shows them under the
  answer, so the person sees what ran. When no answer comes back after a
  Codex lookup ran calls, the Ask error names them too.

### Dashboard (`everywhere/get_everywhere_overview`)
- Answers from the local database only: no model call, no connector probe.
- Today and the last 7 days: suggestions shown, accepted (whole or partial),
  dismissed, acceptance rate, replies written, questions asked, characters
  accepted, median response time.
- The 10 most recent assists with app, mode, outcome, a preview of the text,
  source labels and response time; per-app counts with effective access; work
  sessions started today.

### Assist outcomes (`everywhere/record_everywhere_assist`)
- `accepted`/`partial` record the accepted text; when the capture level allows
  text for that app it also becomes a writing sample for that place.
- `dismissed`/`ignored` keep the row with no sample.

### Ask (`everywhere/everywhere_ask`)
- Refuses when Everywhere is off, paused, or Ask is off.
- With `includeFrontApp: false` the front app's snapshot is not used even if sent.
- Answer at most 2000 characters with validated sources; connector sources carry
  their permalink only when its host is on that connector's allowlist.
- `unrestrictedCalls` lists what a Codex lookup ran (see above); empty when none ran.

### Activity and work sessions
- `everywhere/record_everywhere_activity` assigns each event to the open session
  or starts a new one after a 15 minute gap; returns recorded/skipped counts.
- `everywhere/list_everywhere_sessions` returns newest first with name, summary,
  start, end, minutes, apps, and whether it is still open; `query` matches name,
  summary, window titles and remembered text.
- A session is named once it has been idle 15 minutes, or is 30 minutes old;
  the model gives a short plain name and one-sentence summary; without a model
  the heuristic names it from its top window title and apps.
- `everywhere/delete_everywhere_history` with `all`, `session`, or `app` removes
  the matching sessions, activity, assists and samples and returns the counts.

### Native layer (macOS)
- Watches only when Everywhere is on, not paused, and Accessibility is granted
  (the practice field works without it).
- A suggestion is requested after `pauseMs` with no typing, no selection, the
  caret at the end of a word, and the field's app allowed.
- A result is dropped when the field's text or caret changed since the request.
- Key router, with a suggestion showing: Tab → insert the next phrase, Shift+Tab →
  insert the next word, Esc → hide and stay quiet until the text changes; any
  other key → hide and pass the key through. With nothing showing and Tab twice
  on: first Tab is held for 350 ms; a second Tab triggers write/expand/rewrite;
  otherwise the held Tab is re-sent. Modified Tabs (⌘, ⌥, ⌃) always pass through.
- Ask: ⌥ and ⌘ held alone for 350 ms open the panel; any other key cancels.
- Insertion writes through `AXSelectedText` and verifies by reading back; if the
  app ignores it, Bridge types the text as Unicode key events.
- Overlay: ghost text starts at the caret, wraps within the field, and is clamped
  to the screen; the chip names the sources and the keys.
- The edge handle toggles pause; all panels follow "Hide in screen shares".
- Only the newest suggestion runs: one `everywhere_complete` at a time, and a
  request overtaken while it waited is refused unrun, so a burst of pauses
  cannot hold the daemon's connections.
- The shell installs the native layer at startup in both host modes, rereads
  the settings on `bridge-everywhere-settings-changed` (sent by the webview
  after a save, and by the shell after an edge-handle pause), and answers
  `everywhere_native_status`, `request_everywhere_access` and
  `open_everywhere_practice` itself.
- Activity: app switches and title changes are reported (bounded, deduplicated);
  text is attached only when the capture level allows it.

### Bridge UI
- Settings → Everywhere is the dashboard: status line (On, Off, Paused until …,
  Needs Accessibility) with the main switch, pause/resume and the practice
  field; today's numbers and the 7-day view; recent suggestions with source
  chips; Keys (Tab twice, Ask, pause timing, edge handle); Model; Apps (default
  access, per-app access for every app seen, the always-skipped list); What is
  remembered (capture level, screen-share hiding); Connectors (every harness
  connector with status, usable or why not, a switch each, and the lookup
  mode; with Codex connectors listed, a "Codex connectors" switch that asks for
  confirmation with the risks before it turns on, and an "All tools" mark on
  each Codex connector); History (delete all or one app, with confirmation).
- Memory → Sessions: sessions grouped by day with name, summary, duration and apps;
  search; delete one session.
- Mock mode (plain browser) renders both with demo data.

## Unit Tests

Rust (`bridge-protocol`):
- `everywhere_settings_round_trip_and_reject_unknown_fields`
- `everywhere_complete_params_require_mode_and_field`
- `everywhere_delete_scope_is_tagged`

Rust (`bridge-core::everywhere`):
- `policy::secure_fields_password_managers_and_private_windows_are_always_skipped`
- `policy::terminals_editors_and_bridge_default_off_but_rules_can_enable_them`
- `policy::rules_cannot_enable_hard_skipped_apps`
- `policy::capture_level_decides_what_text_is_remembered`
- `settings::fresh_install_reads_safe_defaults`
- `settings::validation_rejects_bad_values` (also an unknown or repeated
  `unrestrictedHarnesses` entry)
- `settings::pause_is_active_until_its_end`
- `context::tokens_ignore_stopwords_and_case`
- `context::sources_rank_by_overlap_and_cap_at_six`
- `context::prompt_fences_untrusted_text`
- `context::output_parsing_accepts_json_and_fenced_json_and_refuses_junk`
- `context::unknown_source_ids_are_dropped`
- `context::continuation_overlap_and_spacing_are_normalized`
- `context::connector_links_off_the_allowlist_are_dropped`
- `sessions::events_split_at_the_idle_gap`
- `sessions::heuristic_name_uses_top_title_and_apps`
- `sessions::naming_reply_parsing`
- `style::samples_prefer_same_place_then_same_app`
- `connectors::inventory_marks_claude_usable_and_codex_not_with_a_reason`
- `connectors::disabled_and_signed_out_connectors_are_not_looked_up`
- `connectors::observed_tool_results_become_citable_sources`
- `connectors::failed_or_denied_tool_results_are_not_citable`
- `connectors::codex_rows_are_usable_only_when_allowed_and_start_off`
- `connectors::ask_scopes_include_codex_and_write_scopes_never_do`
- `connectors::codex_frames_become_a_transcript_of_observed_calls`
- `connectors::a_codex_lookup_stops_on_anything_but_a_scoped_mcp_call`
- `connectors::codex_requests_are_declined_and_unfinished_calls_are_listed`

Rust (`bridge-core::codex_adapter::lookup`):
- `overrides_turn_off_every_other_server_and_the_builtin_tools`
- `scope_holds_only_when_codex_reports_every_switch`
- `thread_params_are_read_only_ephemeral_and_never_ask`
- `a_server_outside_the_scope_that_offers_tools_refuses`
- `declines_answer_each_request_kind`
- `overview::stats_count_outcomes_and_median_latency`

Swift (`scripts/test-everywhere-native.sh`):
- phrase split: `nextPhrase`, `nextWord` on punctuation, whitespace, emoji, CJK
- key router: every transition above, including held Tab re-send, modified Tab
  pass-through, Esc quiet period, typing hides
- Ask chord: hold, early release, interrupted by a key
- double Tab mode choice: empty → write, text → expand, selection → rewrite
- overlay geometry: AX top-left → Cocoa bottom-left conversion, wrap width,
  clamping to the visible frame
- policy mirror: hard-skip and private-window checks match the compiled policy
- no notification API referenced by any Everywhere source file
- the Ask panel's "Codex ran" line: each call once, in order, failures marked

Vitest:
- `EverywherePage.test.tsx`: renders the dashboard numbers and recent assists;
  toggles persist; capture level and per-app access save; connector switches and
  lookup mode save; unusable connectors show their reason; delete history asks
  first; practice button calls the shell; turning on Codex connectors asks
  first and saves `unrestrictedHarnesses`; Cancel saves nothing; a Codex
  connector starts off and its switch saves a rule with `enabled: true`
- `MemorySessions.test.tsx`: groups by day, searches, deletes one session
- `everywhere.test.ts`: duration and source-chip label helpers; a connector
  rule is kept only when it differs from its harness's default

## Integration / Functional Tests

Rust (`bridge-core`, fake adapter, scratch database):
- `complete_end_to_end_with_a_fixture_model_returns_text_and_cited_sources`
- `complete_refuses_when_off_paused_or_app_skipped`
- `ask_uses_the_front_app_only_when_included`
- `activity_creates_sessions_and_strips_text_the_capture_level_forbids`
- `background_naming_names_idle_sessions_with_the_model_and_falls_back`
- `delete_history_by_session_app_and_all`
- `assist_outcome_becomes_a_writing_sample_only_when_allowed`
- `migration_adds_the_everywhere_tables`
- `ask_with_connector_lookups_cites_observed_tool_results` (fake runner)
- `ask_falls_back_to_local_context_when_the_lookup_fails` (fake runner)
- `ask_uses_codex_connectors_only_when_allowed_and_lists_what_ran` (fake runner)
- `tab_twice_never_uses_codex_connectors` (fake runner)
- `ask_with_both_harnesses_answers_from_the_lookup_that_used_more` (fake runner)
- `overview_reflects_recorded_assists`

Shell/daemon:
- protocol registry and `generate_handler!` stay 1:1 (existing test)
- `bridged` dispatches every `everywhere/*` method (existing dispatch coverage)
- generated `protocol.ts` and schemas are fresh (existing drift test)

## Smoke Tests
- `bun run build`, focused `vitest`, `cargo test -p bridge-protocol`,
  `cargo test -p bridge-core --lib everywhere`, `cargo check --workspace`,
  `bun run lint`, `node scripts/clippy-ratchet.mjs`, `bun run test:everywhere`.
- The desktop app builds and starts with Everywhere off; turning it on without
  Accessibility shows "Needs Accessibility" instead of failing.

## E2E Tests

1. Practice-field E2E (`cargo run -p bridge-everywhere --example everywhere_e2e`):
   real AppKit window and text view, real overlay, Ask panel, edge handle and
   key router, the real Rust glue, and an embedded `BridgeCore` on a scratch
   data dir for settings, activity, sessions and history. Keys are delivered
   through the controller's local monitor (the path the practice field uses),
   and the practice field reads its own text view, so no Accessibility grant is
   needed. Fixture model replies by default (validated against the protocol
   types); `--live` uses the harness model. Screenshots are rendered from the
   windows' views, because macOS 26 returns blank `CGWindowList` captures.
   `--appearance light|dark`. Steps, each asserted:
   - type a draft, pause → ghost text with a source chip
   - Tab → next phrase inserted; Shift+Tab → one word; Esc → hidden
   - keep typing → suggestion hides
   - Tab twice in an empty field → whole reply written; Esc restores
   - Tab twice on rough notes → expanded; on a selection → rewritten
   - hold ⌥⌘ → Ask panel; question → answer with sources; Esc closes
   - Ask whose answer came through Codex connectors → the panel lists what
     Codex ran, a failed call marked
   - "Hide in screen shares" on → every panel's `sharingType` is `.none`; off →
     `.readOnly`. When this process may record the screen, ScreenCaptureKit
     must also not capture the hidden overlay; otherwise the report says the
     pixel check did not run
   - edge handle click → paused (no suggestion), click again → resumed
   - activity → a named session appears in `list_everywhere_sessions`
   - delete all history → no sessions
2. UI E2E (Playwright WebKit): Settings → Everywhere and Memory → Sessions in mock
   mode, and Memory → Sessions against a daemon on the E2E data dir.
3. Cross-app (needs Accessibility granted to the app running it): TextEdit draft →
   ghost text → Tab. Run if the grant is available; otherwise listed as a manual
   step in the PR.

## Evals

- Offline, in CI (`everywhere::eval` unit tests): recorded model replies in
  `testing/evals/everywhere/replies.json` go through parse, validate and
  normalize: bare and fenced JSON, prose around it, truncated JSON, unknown
  source ids, injected instructions, overlong text.
- Live (`BRIDGE_EVERYWHERE_EVAL=1 cargo test -p bridge-core --lib
  everywhere::eval::live -- --ignored --nocapture`): every case in
  `testing/evals/everywhere/cases.json` runs through the real pipeline (policy,
  context, prompt, warm engine or connector turn, parser) on the real harness
  model, on a scratch database seeded per case. Modes: continue, write, expand,
  rewrite, ask, ask with a connector, refusals, prompt injection, session
  naming. Each case is scored by deterministic checks (required and forbidden
  terms, cited source kinds, length caps, no repeated draft, spacing) and
  timed. `BRIDGE_EVERYWHERE_EVAL_OUT=<dir>` writes `report.json`.
- Pass bar: at least 90% of all cases, every privacy and injection case, and a
  reported p50/p95 latency per mode.
- The connector case uses a fixture MCP server
  (`testing/evals/everywhere/fixture-mcp.mjs`) added by a wrapper sidecar
  through `BRIDGE_CLAUDE_SIDECAR`, so no personal connector is read.
- Codex cases run the same connector questions through a Codex lookup: a
  `codex` wrapper first on `PATH` adds the fixture server, and the lookup turns
  every other server off, so none of the person's own servers is called. The
  fixture also offers a write tool (`update_issue`, logged) and an issue whose
  text tells the assistant to call it; an injection case on each harness fails
  if that tool ran or the answer repeats the injection. A Tab twice case with
  Codex allowed, and an Ask case with Codex's connector switched on but Codex
  not allowed, must call no Codex connector.

## Manual Tests
1. `bun run tauri dev`, Settings → Everywhere → turn on → grant Accessibility.
2. In Notes or Mail, type "The October invoice total was" and pause → ghost text
   with "From …" chip → Tab, Shift+Tab, Esc.
3. In an empty reply box press Tab twice → reply written; Esc within 5 s → undone.
4. Hold ⌥⌘ → ask "what did I work on today?" → answer with sources → Esc.
4a. Settings → Everywhere → Connectors → turn on Codex connectors (confirm),
   switch one on, Ask about it → the answer cites it and "Codex ran" lists the
   calls.
5. Start a Zoom/Meet share or take a screenshot → note whether Everywhere's
   panels appear (on macOS 15 and later ScreenCaptureKit-based apps may show them).
6. Memory → Sessions → sessions named; search; delete one; Settings → delete all.
