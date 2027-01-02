# `/bridge` in other agents

Type a command in Claude Code, Codex or OpenCode, and that chat opens in Bridge as a copy. The old chat is only read.

| Agent | Type | What Bridge adds |
|---|---|---|
| Claude Code | `/bridge` | `~/.claude/skills/bridge/` |
| Codex | `$bridge` | `~/.agents/skills/bridge/` and one entry in `~/.codex/hooks.json` |
| OpenCode | `/bridge` | `~/.config/opencode/bridge/` and one entry in `tui.json` |

`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG_DIR` and `XDG_CONFIG_HOME` move these folders as they do for the agents.

## Turn it on or off

Use **Settings > Coding agents > Bridge command**, or the command line:

```sh
bridge-deck --bridge-command add
bridge-deck --bridge-command status
bridge-deck --bridge-command remove
```

On a Mac, `bridge-deck` is `/Applications/Bridge.app/Contents/MacOS/bridge-deck`. Bridge adds the command only from an Applications folder, never from the disk image.

Codex asks about the new hook once, when it next starts. Trust it there, or later in `/hooks`. Until then `$bridge` works as a skill, which takes a model turn.

OpenCode may start slowly the first time, while it downloads its own plugin library.

## How it works

1. The agent's hook runs `bridge-command/bridge` in Bridge's data folder, before any model turn.
2. The script starts the app with `--continue-hook <agent>`, which reads the chat's id and opens the chat with `--continue <agent> <id>`.
3. The hook stops the prompt and shows what happened.

The hook points at the script and not at the app, so an update that moves the app rewrites one file of Bridge's own. Codex does not ask again.

## What Bridge will not do

- Replace a `bridge` skill it did not make. Its own folders hold a `.made-by-bridge` file.
- Change a settings file it cannot read, such as one with comments. It says which file and stops.
- Touch any other entry. Removing takes out Bridge's entry and folders only.

While the command is on, Bridge checks it each time it opens: it repairs its own files and adds agents that arrived since. In a chat Bridge runs, the command says it is already in Bridge.
