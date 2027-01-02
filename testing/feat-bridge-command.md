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
- [x] `$bridge` sent again to Codex before its hook is trusted opens the same copy, though Codex wrote it into the chat. Anything else said there makes a new one.
- [x] The sidebar lists the copy alone. A chat the person imported themselves stays listed.
- [x] An agent turned off in Bridge is refused with the reason, and nothing is written.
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
- [x] A command Codex let out of its sandbox opens Bridge. One still inside it is refused.
- [x] A Codex prompt that is not `$bridge` never starts the app.
- [x] An app that moved changes no file of the agents.
- [x] An agent added later gets the command. Off stays off.
- [x] On a Mac it is added only from an Applications folder.
- [x] A chat in Bridge says it is already there, and Bridge's own menus do not list the command.

## The question and the switch

- [x] Bridge asks one time, on the new-chat screen, after setup and never over another question.
- [x] It waits while another dialog is open or a message is being typed, and asks nothing that Settings already answered.
- [x] Yes has the focus. Not now, Escape and a click outside are a no, and nothing is added. They close the dialog even when the answer cannot be saved.
- [x] A yes that failed is not acted on at the next start. An agent Bridge cannot add to is not promised.
- [x] It is not asked with no agent on the computer, outside an Applications folder on a Mac, or in a browser.
- [x] After a yes, each agent shows what to type, or why it could not be added. Codex shows its extra step.
- [x] Settings shows each agent, repairs, and can turn the command off from anywhere.

## Mac checklist

Done by hand on a Mac before the question was switched on. A released Bridge asks by itself. A development build asks only with `BRIDGE_ASK_COMMAND=1`.

Checked on macOS 26.7.1 (Apple silicon) with Claude Code 2.1.358, Codex 0.177.4 and OpenCode 1.18.33.

| Check | Pass means | Result |
|---|---|---|
| Open Bridge from inside the `.dmg` | It asks nothing and adds nothing | Pass |
| Drag it to Applications, open it, press Yes | Each agent on the Mac gets a tick | Pass |
| The command in the Claude, Codex and OpenCode CLIs | The right chat opens, with no model turn | Pass |
| The command in the Claude Code tab and the Codex app | The same, or the skill does it a few seconds later | Pass, by the hook in both. `@bridge` was not completed: older chats pushed its row out of the Codex app's list. `$bridge` works there |
| Bridge closed, then the command | Bridge starts and opens the chat | Pass |
| Reply in Bridge | The old chat is unchanged | Pass, all three |
| `$bridge` before trusting the hook | Codex asks to leave its sandbox, then Bridge opens | Pass, with Bridge open and closed. It failed the first time and was fixed. Refusing the approval opens nothing |
| Update the app | The command still works, and Codex does not ask again | Pass, with the same version installed again |
| Turn it off in Settings | Only Bridge's files and entries go | Pass. `hooks.json` keeps its content, not its spacing |
