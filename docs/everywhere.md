# Bridge Everywhere

Everywhere brings Bridge's context to every Mac app you write in. Pause while
typing and ghost text continues your sentence at the caret, with a chip naming
where it came from. Tab keeps the next phrase, Shift+Tab one word, Esc says not
now. Tab twice writes the whole reply in an empty box, expands rough notes, or
rewrites a selection; Esc within five seconds takes it back. Hold ⌥⌘ to ask a
question about your work. The apps and windows you work in become named work
sessions in Memory → Sessions. Settings → Everywhere manages all of it.

It is off until you turn it on, and on macOS it needs Accessibility to read the
field you type in. The practice field (Settings → Everywhere → Open practice
field) works without it.

## Ownership

| Module | Owns |
| --- | --- |
| `src-tauri/bridge-everywhere/swift/` | Key watcher (CGEventTap), key router, overlay at the caret, Ask panel, edge handle, practice window, activity tracker, Accessibility reads and writes |
| `src-tauri/bridge-everywhere/src/lib.rs` | C ABI glue: the only methods the native layer may call, the edge handle's pause, one suggestion at a time |
| `src-tauri/src/everywhere_native.rs` | Desktop lifecycle: install at startup, reread settings on change, the three shell commands |
| `bridge-core/src/everywhere/` | Settings and app policy, context and prompts, warm model lanes, connector lookups, activity, sessions, overview, history |
| `bridge-protocol/src/messages/everywhere.rs` | The wire contract shared by the webview, the daemon and the native layer |
| `src/components/settings/EverywherePage.tsx` | Settings → Everywhere |
| `src/components/MemorySessions.tsx` | Memory → Sessions |

The native layer decides nothing about models, context or storage. Each thing
it needs is a request naming a protocol method with that method's params. The
shell answers it in-process or through `bridged`, so both hosts behave the same.

```mermaid
flowchart LR
  A[Any Mac app] -- Accessibility --> N[Native layer]
  N -- everywhere/* --> G[Rust glue]
  G --> H{Host}
  H -- embedded --> C[bridge-core]
  H -- daemon --> D[bridged] --> C
  C --> M[Harness model, warm and toolless]
  C --> K[Claude Code connectors, read-only]
  C -. Ask only, if you allow it .-> X[Codex connectors, any tool]
  C -- text and sources --> N
  N -- ghost text and chip --> A
```

## Protocol

| Method | Used by |
| --- | --- |
| `everywhere/get_everywhere_settings`, `everywhere/save_everywhere_settings` | Settings, the shell, the edge handle |
| `everywhere/everywhere_complete` | Suggestions and Tab twice (`continue`, `write`, `expand`, `rewrite`) |
| `everywhere/everywhere_ask` | Ask |
| `everywhere/record_everywhere_activity`, `everywhere/record_everywhere_assist` | The native layer: app and window changes, and what happened to each suggestion |
| `everywhere/list_everywhere_sessions`, `everywhere/delete_everywhere_history` | Memory → Sessions, Settings → History |
| `everywhere/get_everywhere_overview`, `everywhere/list_everywhere_connectors` | Settings → Everywhere |

The shell also answers `everywhere_native_status`, `request_everywhere_access`
and `open_everywhere_practice` itself: the native layer lives in the app
process, never in the daemon. After a save the webview sends
`bridge-everywhere-settings-changed`; the shell sends the same event after the
edge handle pauses, and both the native layer and the dashboard reread.

## Privacy

- **Never read:** password fields, password managers (1Password, Bitwarden,
  Dashlane, LastPass, Keychain Access and others) and private browser windows, whatever the rules
  say. Terminals, code editors and Bridge's own windows start off.
- **Per app:** Suggest (read while you type, keep only window titles), Suggest
  and remember (text may be kept), or Off.
- **What is kept:** titles only, text from apps you choose (default), or text
  from every app Everywhere reads. Everything stays in Bridge's local database
  (`everywhere_activity`, `everywhere_sessions`, `everywhere_assists`,
  `everywhere_samples`, `everywhere_apps`). Ask questions and answers are not
  kept.
- **Model turns** run on the harness you already signed in to, in warm
  sessions with no tools and no transcript on disk.
- **Connectors** come from every harness, at most four tool calls per answer,
  only through connectors you switch on, and only when you ask (or also when
  you write). Claude Code's lookups are read-only.
- **Codex connectors, at your own risk.** Codex cannot be held to read-only
  tools, so its connectors start off. Turning on "Codex connectors" (it asks
  first) lets Ask, never typing, use any tool of the Codex connectors you
  switch on. A Codex lookup starts Codex with every other MCP server, apps,
  its shell, browser, web search and other agents off, on a read-only,
  ephemeral thread; it refuses to start unless Codex's own config shows each
  of those switches. It stops on anything but a call to a switched-on
  connector, after four calls or 45 seconds, and declines every request Codex
  sends. The Ask panel names every call it made ("Codex ran Linear
  search_issues"), even when the answer came from elsewhere or failed.
- **Hide in screen shares** (on by default) sets `sharingType = .none` on every
  panel. This is best effort: on macOS 15 and later, ScreenCaptureKit can still
  capture such windows, so some sharing apps may show them.
- **Delete:** one session, one app's history, or everything, from Memory →
  Sessions and Settings → History.

## Tests

| What | Command |
| --- | --- |
| Core, protocol and glue | `cargo test -p bridge-core --lib everywhere`, `cargo test -p bridge-protocol`, `cargo test -p bridge-everywhere` |
| Native checks (text rules, key router, geometry, policy and wire fixtures) | `bun run test:everywhere` |
| Native E2E: real panels and key router against an embedded core, fixture model | `cargo run -p bridge-everywhere --features e2e --example everywhere_e2e -- --out /tmp/everywhere-e2e --appearance light` |
| Live evals on the harness model | `BRIDGE_EVERYWHERE_EVAL=1 cargo test -p bridge-core --lib everywhere::eval::live -- --ignored --nocapture` |
| Fuzzing | `everywhere_reply` and `everywhere_policy` in `bridge-core/fuzz` |

The policy is mirrored in Swift; both sides read
`bridge-protocol/tests/fixtures/everywhere-policy.json`, and both encode and
decode `everywhere-native-wire.json`, so they cannot drift apart silently.

The live eval runs every case in `testing/evals/everywhere/cases.json` through
the real pipeline on a scratch database and scores it with deterministic
checks. It passes at 90% of all cases and every privacy and injection case.
`BRIDGE_EVERYWHERE_EVAL_OUT=<dir>` writes `report.json`.

## Not covered

Windows and Linux have no native layer: Settings can manage Everywhere there,
and the status line says suggestions appear in the Mac app.
