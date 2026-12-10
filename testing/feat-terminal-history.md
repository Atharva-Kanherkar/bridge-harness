# feat/terminal-history: test contract

Locked before implementation. Plan note: "Plan: keep terminal history and
list terminals per project" (Bridge Notes).

Bridge already persists terminal output (sidecar `terminal-state`, adapted
from Orca), but three paths lose it: a closed terminal is skipped by the
inventory, Restart checkpoints a blank screen over the old one, and the dock
reuses `t1` after an app restart. This branch keeps every terminal's output
until the person deletes it or the 128 MB budget trims the oldest, and shows
terminals beside chats.

Protocol 1.94 (additive): `TerminalRecord` gains optional `closedAt`,
`lastActiveAt`, `command`, `chatId`, `agentSessionId`; `CreateTerminalParams`
gains optional `chatId`; new methods `terminal/list_terminal_history`,
`terminal/reopen_terminal`, `terminal/delete_terminal_history`,
`terminal/search_terminal_history`.

## Cases

### Sidecar store (`node --test sidecar/terminal-state/state.test.mjs`)
- [ ] S1 `create` over a saved terminal with `keep: true` keeps the old
  output in the snapshot, every old line intact, followed by a separator line,
  and the new record's generation; without `keep` it starts blank (old
  behaviour).
- [ ] S2 A continued terminal that died inside the alternate screen comes back
  on the normal screen (the old scrollback is visible, not the TUI frame).
- [ ] S3 `update` to `closed` stamps `closedAt`; `list` still skips it;
  `history` returns it with `closedAt`.
- [ ] S4 `history` filters by workspace ids when given, returns every
  workspace when not, and sorts by `lastActiveAt` (falling back to
  `createdAt`) newest first.
- [ ] S5 `reopen` turns a closed record into `exited`, clears `closedAt`, and
  `list` returns it again. Reopening a record that is not closed changes
  nothing.
- [ ] S6 `delete` removes the terminal's directory; `history` no longer
  returns it; deleting an unknown key is not an error.
- [ ] S7 Output written to a terminal advances `lastActiveAt` and it survives
  a checkpoint and a store restart.
- [ ] S8 `search` finds a phrase in a closed terminal's output with ANSI
  escapes removed, case-insensitively, returns a snippet around it, at most
  one hit per terminal, honours the workspace filter and the result cap, and
  returns nothing for a query under 2 characters.

### Core (`cargo test -p bridge-core terminal_workspace::`)
- [ ] C1 Command capture: typed text + Enter yields the line; backspace edits
  it; bracketed paste content counts; a line containing an arrow key, Tab or
  any other escape sequence is dropped; Ctrl-C resets the line; blank lines
  are skipped; a line over 200 characters is truncated.
- [ ] C2 The first captured command of a plain shell is stored as `command`;
  later commands do not replace it; agent terminals never get one.
- [ ] C3 A Claude agent terminal launches with `--session-id <uuid>` and stores
  that uuid as `agentSessionId`; restart launches `--resume <uuid>`.
- [ ] C4 A Codex agent terminal without a session id looks one up on restart:
  the earliest rollout under the Codex home whose `session_meta` cwd matches
  the terminal's cwd and whose start is at or after the terminal's
  `createdAt`; restart then launches `resume <id>`. No match launches plain
  `codex`.
- [ ] C5 Restart of an existing terminal keeps its output (S1 through the
  core path) and its `chatId`, `command` and `agentSessionId`.
- [ ] C6 `close_terminal` keeps the record in `list_terminal_history` with
  `status = closed`; `reopen_terminal` brings it back to the workspace
  inventory without starting a process.
- [ ] C7 `delete_terminal_history` on a live terminal ends its process (no
  zombie) and removes its history.
- [ ] C8 History and search only return terminals of workspaces that still
  exist and are not archived.
- [ ] C9 `create` with `chatId` stores it on the record.

### Protocol
- [ ] P1 `cargo test -p bridge-protocol` green with regenerated artifacts;
  `PROTOCOL_VERSION` minor is 94; a 1.93 client is still accepted.
- [ ] P2 bridge-deck gates: every new command is registered 1:1 and optional
  wire fields are `Option` in the command signature.

### Frontend
- [ ] F1 `terminalTitle(record, branch)`: a renamed terminal keeps its name; a
  plain shell with a command shows `command · branch`; an agent terminal shows
  its agent label; a shell with neither shows "Shell".
- [ ] F2 Sidebar, grouped by project: a project lists its coding-agent
  terminals (Claude, Codex, ...) as rows under its chats, running and ended
  first, then closed ones dimmed, each with its age. Plain shells never show
  in the sidebar; they stay in Agent Fleet, Recently closed and Archived
  chats.
- [ ] F3 A workspace with agent terminals but no chats still gets a project
  group; one with only plain shells does not.
- [ ] F4 Filter menu "Show agent terminals" off hides every terminal row and the
  terminal-only groups; the choice persists in the stored chat view; an old
  stored view without the field reads as on.
- [ ] F5 Clicking a terminal row calls `onOpenTerminal(workspaceId,
  terminalId)`; App switches to Agent Fleet on that workspace; a closed
  terminal is reopened and shown in a new tab; a "from <chat>" link opens the
  chat.
- [ ] F6 Agent Fleet: the new-tab menu lists "Recently closed" (this
  workspace, newest first, at most 10); choosing one reopens it as a tab with
  its saved output; Cmd+Shift+T reopens the newest; with none closed the
  shortcut does nothing.
- [ ] F7 A reopened closed terminal shows a bar "Process ended · history kept" with
  "Start shell here" (agent terminals with a session id: "Resume
  conversation") and "Delete history"; Delete removes the pane after
  confirming.
- [ ] F8 Dock: after a remount with an empty in-memory roster, a new shell id
  is greater than every stored terminal id of the workspace (closed ones
  included), so no stored history is overwritten; the dock passes its chat id
  when it starts a shell.
- [ ] F9 Dock "Recently closed" menu reopens a closed shell of this workspace
  as a tab with its output.
- [ ] F10 Settings › Archived chats shows "Closed terminals": title, project,
  closed time; Open goes to Agent Fleet; Delete removes one; "Delete all"
  removes every closed one after confirming. Empty state when there are none.
- [ ] F11 Sidebar search with 2+ characters shows a "Terminals" results block
  from `searchTerminalHistory` with agent terminals only; clicking a hit opens
  the terminal.
- [ ] F12 The sidebar terminal list refreshes after a terminal is created,
  closed, reopened, deleted or exits, without a reload.

### Live
- [ ] L1 Against a scratch `bridged`: open a shell, type `echo bridge-history`,
  close it, restart the daemon, reopen it from the sidebar: the output is
  there. Restart it: old output above the separator, new prompt below.
- [ ] L2 Screenshots: sidebar agent terminal rows (dark + light), reopened
  closed terminal with its bar, Archived chats › Closed terminals.
