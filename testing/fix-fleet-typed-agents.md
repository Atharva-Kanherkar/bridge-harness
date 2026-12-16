# fix/fleet-typed-agents: test contract

Locked before implementation. Plan note: "Plan: typed agents and session
titles in Agent Fleet" (Bridge Notes).

Two gaps in Agent Fleet. An agent CLI typed into a plain terminal never became
an agent session, so the history rail left it out. And no agent terminal ever
got a title: every row read "Claude Code".

Protocol 1.106 (additive): `TerminalRecord` gains optional `agentTitle` and
`agentStartedAt`; new transient notification `terminal-changed`.

## Cases

### Agent identity and titles (`cargo test -p bridge-core terminal_workspace::agents::`)
- [x] A1 Process arguments name the agent: a direct binary, a script run by
  node, bun or a shell, and npx/bunx packages. `vim claude.md`, `git`, and a
  bare shell name none.
- [x] A2 Window titles are cleaned per agent: spinner glyphs go, Codex loses
  its project suffix and "Action Required", OpenCode loses `OC | `. The
  agent's own name means "no topic"; an empty title means nothing.

### Core (`cargo test -p bridge-core terminal_workspace::`)
- [x] T1 A fake `claude` typed into a plain shell, once it holds the terminal
  in raw mode, turns the record into an agent session with its folder and
  start time. `terminal-changed` is published.
- [x] T2 The same CLI run without raw mode (`claude -p`) changes nothing.
- [x] T3 Its window title becomes `agentTitle`; a title the shell sets after
  the agent left does not. The row stays an agent session after the exit.
- [x] T4 A second agent started in the same shell replaces agent, title and
  session id.
- [x] T5 A menu-launched agent gets `agentTitle` too, and a restart that
  resumes keeps it. A name the person gave is never touched.
- [x] T6 Claude's live session file gives the session id of a typed session.
  An id that is not a uuid is ignored.

### Sidecar (`node --test sidecar/terminal-state/state.test.mjs`)
- [x] S1 A write reports the last window title it set, also when the escape
  is split across writes, and none when it set none.
- [x] S2 Search matches `agentTitle`.

### Protocol
- [x] P1 `cargo test -p bridge-protocol` green with regenerated artifacts.

### Frontend
- [x] F1 `terminalTitle`: the person's name, then `agentTitle`, then the agent
  label; a typed agent whose record still reads "Shell" counts as unnamed.
- [x] F2 The rail lists a shell once it became an agent session and re-reads
  on `terminal-changed`.
- [x] F3 A tab follows the title live, icon included, also when its saved
  layout title is stale.

### Live
- [x] L1 Scratch `bridged`, real CLIs typed into a plain terminal: row, title
  and icon appear for Claude and Codex; after exit the row stays, and Resume
  picks the same conversation up. (Claude resumed. Codex got the right
  `codex resume <id>`, but Codex 0.172.0 on the test Mac then stopped on its
  own missing app-server daemon.)
- [x] L2 Screenshots, dark and light.
