# perf/claude-inprocess-bridge-mcp: test contract

A new Claude chat waits about 3.3 s for every MCP server and claude.ai
connector to connect before Claude Code starts, only because Bridge hands its
own `bridge` server to the SDK as a stdio server. Serve Bridge's stdio servers
in-process instead. Written before the implementation; it is the definition of
done.

Line references are to `b171871bd` (origin/main when this was written).

## Evidence this rests on

Replay model (ADEMark `bench/replay/server.ts`, 0 ms first byte), Agent SDK
0.3.322 / Claude Code 2.1.322, the chat options Bridge 0.10.0 actually sent
(captured through `BRIDGE_CLAUDE_SIDECAR`), 3 runs per variant, medians of
time from `query()` to `system/init`. One account with 38 MCP servers.

| Variant | Init | Tools at init |
| --- | ---: | ---: |
| Bridge chat options as shipped | 6.4 to 7.3 s | 395 |
| Same without the `bridge` server | 3.0 to 3.6 s | ~225 |
| A do-nothing stdio server instead of `bridge` | 6.8 s | 378 |
| An in-process SDK server instead of `bridge` | 3.8 s | 229 |
| `MCP_CONNECTION_NONBLOCKING=true` | 6.5 s | 395 |
| `MCP_CONNECT_TIMEOUT_MS=500` | 1.6 s | 195, 6 servers failed |

- The `bridge` helper itself answers `initialize` in 13 ms and `tools/list`
  (18 tools) in 2 ms. The wait is Claude Code's, not the helper's.
- With a stdio server in `mcpServers`, Claude Code holds `system/init` until
  every server settles (12 connected, 23 needs-auth, 1 failed, 0 pending).
  Without one, it starts with one server still `pending`, as plain `claude`
  does.
- After each turn the sidecar calls `getContextUsage()` (`index.mjs:245`).
  Its default `detail: "full"` sends about 43 `count_tokens` requests, but
  only on a launch's first read; later turns sent 0 on main (driving the real
  sidecar for 3 turns: 43, 0, 0). It is left alone.

## The path today

- Rust builds the chat config with `mcpServers.bridge = { type: "stdio",
  command: <bridged>, args: ["--bridge-mcp-visualize"], env: { BRIDGE_NOTES_URL,
  BRIDGE_NOTES_TOKEN } }` (`claude_adapter.rs`).
- `buildOptions` passes `mcpServers` through for a chat with
  `strictMcpConfig: false` and `settingSources: ["user"]`
  (`options.mjs:251-256`), so the account's own servers load as well.
- `index.mjs:132-136` builds the options and starts one streaming `query()`.
- App previews read a server's tools without a model turn through Claude
  Code's `mcp_call` control request (`app-control.mjs`). Claude Code refuses
  `mcp_call` for in-process servers ("SDK servers are caller-provided, invoke
  bridge directly").

## Expectations

### E1 In-process proxy (`sidecar/claude-agent/mcp-proxy.mjs`)

- E1.1 `inProcessServers(servers, { cwd })` returns a new map. Each stdio entry
  (`type: "stdio"`, or no `type` with a `command`) becomes
  `{ type: "sdk", name, instance }` under the same key. Every other entry is
  returned unchanged. The input map is not mutated.
- E1.2 The child is spawned when the entry is made, with the entry's
  `command`, `args`, `cwd` (the option, else the entry's own) and
  `{ ...process.env, ...entry.env }`.
- E1.3 `instance.connect(transport)` pipes both ways: every message the
  transport delivers is written to the child as one JSON line, and every JSON
  line the child prints is passed to `transport.send` in order. Requests,
  responses and notifications all pass unchanged, in both directions.
- E1.4 Lines that are not JSON are ignored. A message split across stdout
  chunks arrives whole.
- E1.5 When the child exits, each request still waiting for an answer gets a
  JSON-RPC error response with its id (so Claude Code never hangs on it), and
  `transport.onclose` is called once.
- E1.6 Closing the transport, `instance.close()`, or the sidecar exiting
  kills the child. Closing twice is harmless.
- E1.7 A command that cannot be spawned does not throw at creation; requests
  get the same JSON-RPC error as E1.5.

### E2 Chat launches use it (`index.mjs`)

- E2.1 An interactive chat (no `briefing`, no `workflow`, not `catalog`) runs
  its options' `mcpServers` through `inProcessServers` before `query()`.
- E2.2 Briefings, workflows and catalog discovery keep their exact options.
- E2.3 Tool names stay `mcp__<key>__<tool>`: the server keys do not change,
  so allow lists, the top-level-only hook and app control are untouched.

### E3 App previews keep working

- E3.1 A preview read of a server the sidecar serves in-process goes to the
  child directly (`instance.callTool`), after the same read-only and access
  gates, and returns the raw MCP `tools/call` result. Its answer never reaches
  Claude Code's transport.
- E3.2 Reads of every other server still go through `mcp_call`.
- E3.3 A failed direct read reports the same generic failure, never the error
  text. `callTool` rejects when the child is gone or silent past its timeout.

### E4 Measured

- E4.1 Before and after, on one machine, interleaved, against the replay model
  with the real sidecar: cold chat time to first output and Claude Code
  `initMs`, at least 5 runs each. After must be at least 2 s faster at the
  median on an account with connectors.
- E4.2 Bridge tools still work after the change: a chat lists the 18
  `mcp__bridge__*` tools at init, and a tool call reaches the helper.
- E4.3 A model-initiated call to a `bridge` tool returns the helper's result
  through the proxy, and a direct call reaches the helper.

## Out of scope

- The account's own connectors still connect in the background; a turn that
  starts before one is up does not see its tools yet, as with plain `claude`.
- Codex, OpenCode and ACP launches.
