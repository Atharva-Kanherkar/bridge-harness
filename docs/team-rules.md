# Team rules

Admins of a Bridge Cloud team or organization write rules that every agent
in their members' chats follows, for example "Every exported function in
`src/api` has a JSDoc comment". A rule can name the files it covers, with
paths such as `src/api/**`. You get your team's rules once you are signed in,
a member of the team, and have turned on syncing of rules. With **Use in new
chats** off in Memory settings, no team rule reaches a chat: not at its start,
not with your messages, and not at a commit.

## When a rule reaches the agent

1. **At the start of a chat.** Every team rule is in the chat's starting
   context, required rules first.
2. **When the chat's changes reach a rule's files.** Before your next message
   goes out, Bridge checks which files this chat changed. A rule whose paths
   cover one of them is sent again with that message, once per chat. If the
   agent refuses that message (Codex can reject a turn after Bridge sent it),
   the rule is sent again with the next one.
3. **When the agent commits or opens a pull request.** When the agent runs
   `git commit` or `gh pr create`, Bridge looks at the files that command
   carries, and at files the command itself names. The first time a rule
   covers one of them, Bridge pauses that command once, before it runs, and
   shows the agent the rules. The agent checks its changes, fixes what breaks
   a rule, and runs the command again, which then goes through. A later commit
   that touches the same rule's files is not paused; the agent gets the rules
   as a note instead.

A pause never blocks a commit for good: each rule pauses a command at most once
while the agent's process runs. If git is slow or anything in the check fails,
the command runs as if the check were not there.

| Agent | Starting context | Reminder with your message | Pause at commit or PR |
| --- | --- | --- | --- |
| Claude | Yes | Yes | Yes |
| Codex | Yes | Yes | Yes, see below |
| OpenCode 1.x | Yes | Yes | Yes |
| OpenCode 2.x | Yes | Yes | No: OpenCode 2 does not load Bridge's plugin |

## What Bridge changes in your Codex config

Codex only runs a hook that its own config trusts. To pause a Codex commit,
Bridge adds its hook to the Codex chats it starts, and writes **one line** to
your Codex config (`~/.codex/config.toml`, or the `config.toml` of the Codex
home an extra account uses) that trusts that hook:

```toml
[hooks.state."/<session-flags>/config.toml:pre_tool_use:0:0"]
trusted_hash = "sha256:..."
```

- Bridge writes it through Codex's own config API, the same way Codex records
  trust when you approve a hook yourself.
- Bridge adds the hook only to a Codex chat that has team rules with paths
  when it starts, for the account signed in then. A chat started after you
  sign out, switch to an account with no such rules, or turn off **Use in new
  chats** gets no hook, and Bridge neither turns on Codex's hooks nor writes
  this line for it. A chat that was running when its rules first arrived gets
  the reminders, and its commits are paused after it restarts.
- Bridge trusts only the hook its own launch added: the entry Codex lists
  from that launch's settings, for `PreToolUse`, matching Bash, with Bridge's
  command. A hook in your own config is never trusted by Bridge, even with
  the same command. When Codex lists more than one such entry, Bridge writes
  nothing.
- If Codex refuses the hook or cannot list hooks (an older Codex), the chat
  starts again without any of it, and later Codex chats start without it
  until Bridge restarts.
- The line trusts a hook that only exists in chats Bridge starts. Codex run
  on its own never has the hook, so the line does nothing there.
- The hook runs a small shell script in Bridge's app bundle
  (`sidecar/claude-agent/commit-check.sh`). It leaves at once when the chat has
  no team rules or the command neither commits nor opens a pull request.
- Bridge also turns on Codex's hooks feature for the chats it starts with the
  hook. Hooks you trusted in Codex yourself then run in those chats too.

To remove it, delete those two lines. Bridge writes them again at the next
Codex chat while you still have team rules with paths.

## What stays on your Mac

The rules a running chat checks are kept in a file under Bridge's data folder
(`commit-rules/<chat id>.json`), next to the list of rules it already paused
for and a short-lived lock. They are removed when the agent's process stops,
and anything a crash left there, an incognito chat's included, is removed the
next time Bridge starts.
