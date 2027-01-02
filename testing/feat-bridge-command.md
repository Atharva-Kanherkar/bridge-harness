# feat/bridge-command: Test Contract

`/bridge` in Claude Code or OpenCode, or `$bridge` in Codex, opens the current chat in Bridge as a copy.

## Facts this is built on

Checked on Linux in throwaway config folders, with no login:

- Claude Code 2.1.358: a plugin folder in `~/.claude/skills/bridge` with a root `SKILL.md` gives `/bridge`. Its `UserPromptExpansion` hook gets `session_id` and `command_name: "bridge"`, and blocking it ends with 0 turns.
- Codex 0.172.0: a `UserPromptSubmit` hook gets `prompt: "$bridge"` and `session_id`, and can block. An untrusted hook is skipped without a word, and the prompt goes to the model.
- OpenCode 1.19.6: a file listed in `tui.json` can add `/bridge` and run it with no model turn.

## Continue one chat

- [x] Only the named chat is imported, and it is filed under its project.
- [x] The original session is only read, before and after the first reply in Bridge.
- [x] The history shows before the agent starts. The agent forks its own session on the first start.
- [x] Again with nothing new: the same Bridge chat, before and after its fork started.
- [x] Again after the original grew: a new copy with the new messages. The first copy is unchanged.
- [x] An archived copy is not reopened.
- [x] A session a Bridge chat runs itself opens that chat.
- [x] A chat whose folder is gone continues from history, with the reason shown.
- [x] An unknown agent, a path-like id or a missing chat is refused, says why and writes nothing.

## Launch

- [x] `--continue <agent> <id>` works with Bridge open and closed.
- [x] No `bridge://` link can ask for a chat.
- [x] The hook passes every other prompt untouched and stops the turn for its own command.

## In the app

- [x] A line shows while the chat arrives. A failure says why and offers Try again.
- [x] The copy says the old chat can be closed. It says "delete" only after the copy has a session of its own and has answered.

## Not covered here

macOS, the Claude Code tab in Claude Desktop, and the Codex app need a person with a Mac.
