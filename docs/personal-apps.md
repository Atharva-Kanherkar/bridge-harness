# Personal app drafts

A top-level chat on Claude Code, Codex, OpenCode or Cursor can build a small
app around one MCP server with `bridge.apps_draft`. The transcript card runs live reads and simulates writes.
Each simulated write gets Bridge's own record under the view ("Preview only ·
Nothing sent", the tool, the destination and the arguments), whatever the view
itself displays. Lock saves the reviewed content hash; Revise fills the
composer.

A preview can be locked only once its view has completed the MCP Apps
handshake and taken its input. A view that stays silent for 10 seconds fails
with "Retry preview" and "Fix in chat". "Ready" means the view started;
"Untested" becomes "Tried" once a call from it has answered.

A revision that adds access needs a second native confirmation, and that
confirmation names what was compared: the `widens` answer carries a `review`
id for the locked baseline and the draft, and `allowWider` stores the version
only with the matching id. If another version was locked in between, nothing is
stored and the card shows what the draft adds now.

Turning an app off turns off its previews too: the card keeps the design, says
the app is off and makes no call until the app is on again.

**Building from the Store.** Store, Apps has "Build an MCP app" beside search,
in the empty state and when a search finds nothing. It starts a new top-level
chat with the request in its composer, unsent; the chat that was open keeps its
own text. A locked card offers Open now, Pin and Edit in chat, and a saved
app's row and pane offer Edit in chat, which starts a chat with a revise
request that names the app id.

The tool takes `name`, `intent`, `server`, bare `reads`/`writes`, `view_html`,
optional `sample_args` and optional `app_id` for a revision. Use real tools from
the existing chat's MCP inventory. A view uses MCP Apps JSON-RPC over
`parent.postMessage`: `ui/initialize`, `ui/notifications/initialized`,
`ui/notifications/tool-input` and `tools/call` with a bare tool name. It should
report `ui/notifications/size-changed` after layout/content changes. Use inline
scripts/styles and data assets; network and external links are unavailable.

## One router for every agent

Each app is bound to a connection: `{harness, account, server}`. The chat that
drafts or previews it can be any of the four agents; the connection must be on
an agent Bridge can call directly (Claude Code or Codex today). Drafting looks
for the server on the chat's own agent and account first, then on the person's
own Claude Code and Codex logins, and refuses with "connect it in Claude Code
or Codex" when none has it. OpenCode and Cursor connections come in a later
slice through a gated path.

All MCP work goes through `apps::router`, which checks the allowlist, the
read vocabulary and the chat's access mode before anything is sent. It uses
the chat's own live runtime when the chat is that connection, otherwise a warm
connection runtime (`apps::runtimes`): a hidden process for that exact
connection with no Bridge tools and no model turn, stopped after 10 idle
minutes. Claude's is a briefing whose only authority is app control on the one
server; Codex's is `codex app-server` with an ephemeral thread, using
`mcpServerStatus/list` and `mcpServer/tool/call`.

The sidecar asks the existing Claude query for inventory and calls safe reads
without a model turn. Only sanitized tool names and safety annotations cross
the inventory channel. Replies are chat-bound and consumed before transcript
handling. Both core and sidecar enforce read classification; writes stop in core
at a stub. The sidecar also applies the chat's own access mode: a preview reads a
server only where that mode would let the model read it, so Shared and Isolated
chats, and offline read-only chats, refuse live reads. Another tool, chat, expired draft or changed hash refuses. Drafts last
24 hours. A locked card reloads its original version and remains a preview.
If a chat's runtime has stopped, resume the chat to reconnect its MCP servers.

Personal HTML runs in an opaque-origin sandbox inside a second trusted sandbox.
The outer CSP also governs inner-frame navigation: a view cannot navigate itself
to send read data out. The relay forwards only between the mounted inner frame
and its parent. Personal frames have no message-to-composer or open-link
capability. Live tools and native changes are disabled in history.

CSP does not cover WebRTC in any engine, so a view could still send read data
out through STUN/TURN traffic. The Mac app turns WebRTC off in its own webview
(`src-tauri/src/preview_isolation.rs`, WKPreferences `_peerConnectionEnabled`)
and reads the setting back. The card mounts a view only after that check, and
allows live reads only when it succeeded. A browser tab (web mode) and other
platforms cannot switch WebRTC off, so they refuse live reads; writes still
preview there.

Migration 82 adds draft/chat bindings; optional sample arguments are omitted
from old manifests so existing hashes remain unchanged. Protocol 1.39 adds
`apps/get_personal_app_draft` and `apps/preview_personal_app_tool`.

## OpenCode connections: the gated courier (opt-in, less safe)

OpenCode connections are **off unless the person turns on "Allow personal apps
through OpenCode" in Settings, Permissions**, after a second confirmation. A
chat's `settings_change` cannot reach it. While it is off, every OpenCode
connection is refused with the reason. The reason it is opt-in: OpenCode 2
reaches MCP tools only through its code mode, and code mode also has `fetch`,
which makes network requests with no permission prompt. Bridge holds OpenCode
to the exact MCP call, but it cannot stop other network traffic from that
hidden session. The card says so on every OpenCode app.

Once on, the courier:

OpenCode has no direct MCP call, so an app whose server is connected only in
OpenCode runs each read and each approved write through a hidden OpenCode
session (`apps::courier`):

- **Before the session:** sets aside every other MCP server in its private OpenCode process, so no other server's tool can share the target's flattened permission name. This is per process and never written to the person's config. It refuses when OpenCode holds a saved "always allow" for the tool, because OpenCode would then call it without asking.
- **Results:** require the approved MCP call's own status to be `completed`. A connector error fails even if the script reports success. The result text is still the script's output.
- **Never retried:** a call that ran without Bridge's approval.
- **Session rules:** deny everything, allow `execute` (OpenCode 2 exposes MCP tools only inside code mode), and ask for the one tool (`<server>_<tool>`). No Bridge tools are attached, and the session is created only after OpenCode reports that server connected, since a session's tools are fixed at creation.
- **The call:** the model is told to make exactly that call. OpenCode raises `permission.asked` with the exact arguments in `metadata.input`, and Bridge replies `once` only for the first prompt whose arguments equal the approved ones byte for byte in canonical JSON. Every other prompt is rejected and ends the call. The result is that call's output.
- **Retry:** an agent that ends without asking at all gets one fresh session. Nothing ran.
- **Unverified tools:** OpenCode reports a server's status but not its tools, so drafting on an OpenCode connection records the tools as unverified, and reads are classified by Bridge's read words alone. The card says a call through OpenCode uses a model turn.

Cursor connections are not supported yet.

## Opening and using a locked app

A top-level chat on any of the four agents opens a locked app with
`bridge.apps_open({app_id, prefill?})`. The tool's description lists the
person's locked apps (name, id and intent, at most 20) as of the chat's launch.
Opening binds the chat to the app's latest locked version and content hash
(migration 83) after checking the connection has the server connected.

The card shows the stored, hash-checked view with the prefill as its input.
Every call from the view comes back to core, which rechecks the chat, the open
and the hash:

- **Allowlisted read:** goes through the router: access mode and current annotations.
- **Allowlisted write:** never runs on its first call.
  - Core canonicalizes the arguments once and returns them with a single-use token (600 s, one pending per open).
  - The card shows that exact JSON in the approval sheet.
  - Send claims the token, and core sends the arguments it stored, so the view cannot change them after approval.
  - Claude connections send through a one-shot exact-action launch, whose sidecar and SDK gate each check deep equality. Codex connections use `mcpServer/tool/call`.
- **Anything else:** refused.

Writes always ask, in every access mode, as Outgoing does. Each call leaves an
`events` row (`personal_app.call.read|write|refused`) without arguments or
results. Protocol 1.41 adds `apps/get_personal_app_open` and
`apps/call_personal_app_tool`.

## My apps: the Store, the launcher and the app's own pane

Locked apps are listed under **My apps** in the Store's Apps tab and in the
⌘K launcher. They pin to the sidebar alongside built-in apps (three pins in
all) and can be turned off or deleted. Core keys them by id; the client names
them `personal:<id>` so one key covers every app.

My apps come first in the Store. The launcher and the Store find an app by the
same things: its name, what it is for, its server, the agent, and the account
and project when it has them. Apps that share a name show their connection.
Delete asks in a dialog that names the app, and what an action did shows in a
notice that stays at the top of the list. An app Bridge cannot read is listed
with its pin when it still holds one, and can be unpinned, turned off or
deleted by id.

The pane follows the app, not only its version number: when the list reports
another content hash or lock time for the id (a newer version, or the id
deleted and made again), the pane closes its Surface, with anything waiting in
it, and opens the new one. A write's approval there is a modal dialog.

**Opening one outside a chat** creates a *Surface* open
(`apps/open_personal_app_surface`, protocol 1.43). Its rules:

- **Who:** only the Bridge UI calls that method. No `bridge` MCP tool or settings
  key reaches it, and `apps_open` always makes a chat open.
- **Owner:** each open stores its owner, chat or surface. Get and call name it with
  `sessionId`, or none for a surface, and it must equal the stored owner, so a caller
  cannot pick the more permissive one.
- **Reads:** allowed, because the person opened the app themselves. Writes still
  always ask, and the OpenCode opt-in still applies.
- **Runtime:** calls use the connection's warm runtime, or Claude's one-shot exact
  write. They never use a chat's process.
- **Lifetime:** one per app. Opening it again replaces the previous one and revokes
  its pending write. Closing the pane (`apps/close_personal_app_surface`) removes it,
  and a daemon restart clears them all.

**Off, delete and generations.**

- **Turning an app off:** in one transaction it unpins the app, revokes every write
  waiting on it and closes its surface. Chat opens are refused until it is on again.
- **Deleting:** it removes every version, open, approval, on/off row and pin.
- **Generations:** every locked app has a generation, minted at its first lock and
  removed on delete (migration 85). Opens and ledger rows carry it, so an app
  recreated with the same id, even with identical content, never inherits old
  opens, pins or ledger rows.
- **Write claims:** a write's token is claimed in the same transaction that checks
  the app is on and current, so off and delete either refuse it or come after it was
  already sent.

**Ledger outcomes.** Each call's row records `outcome`:

- `confirmed`: the server answered without `isError`.
- `failed`: the call was refused before sending, or the server answered `isError: true`.
  Adapters return that inside `Ok`, so `Ok` alone is not success.
- `unknown`: the transport failed after a write began. The card then says Bridge
  could not confirm whether it was sent.

## Verification

Focused tests are listed in `testing/feat-personal-app-drafts.md`. The real-browser
smoke uses a fresh unsigned profile, demo data and the actual frame builder:

```sh
bun run dev --port 1462
# In another terminal, if Playwright is not already installed:
npm install --prefix /tmp/bridge-preview-smoke playwright
npx --prefix /tmp/bridge-preview-smoke playwright install chromium webkit
BRIDGE_PLAYWRIGHT_MODULE=/tmp/bridge-preview-smoke/node_modules/playwright/index.mjs node scripts/smoke-personal-apps.mjs
BRIDGE_PREVIEW_BROWSER=webkit BRIDGE_PLAYWRIGHT_MODULE=/tmp/bridge-preview-smoke/node_modules/playwright/index.mjs node scripts/smoke-personal-apps.mjs
```

This checks samples, read replies, dry-run writes, native Lock/Revise, both
themes, and actual CSP blocking of network/navigation attempts. A browser
cannot exercise the WebRTC switch, which needs the Mac app's webview. Screenshots
are written under `docs/design/personal-apps/`.

With a real Claude account, ask a chat to build an app for a connected server,
check its access list, run a read, preview a write, Lock and reload. The original
locked preview should return; a tool outside its allowlist should refuse.
