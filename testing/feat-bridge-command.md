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

## The command

- [x] Adding it gives each agent on this computer the command, and nothing to the others.
- [x] Adding it twice changes nothing. Removing it leaves every other file and entry as it was.
- [x] A settings file Bridge cannot use, or a `bridge` skill it did not make, is left alone and named.
- [x] The command opens the right chat with no model turn, in the real CLIs.
- [x] A Codex prompt that is not `$bridge` never starts the app.
- [x] An app that moved changes no file of the agents.
- [x] An agent added later gets the command. Off stays off.
- [ ] On a Mac it is added only from an Applications folder.
- [x] A chat in Bridge says it is already there, and Bridge's own menus do not list the command.

## Not covered here

macOS, the Claude Code tab in Claude Desktop, and the Codex app need a person with a Mac.
