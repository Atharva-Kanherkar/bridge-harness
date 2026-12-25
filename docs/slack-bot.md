# The Slack bot

A person asks Bridge in Slack, and Bridge on their Mac answers. The bot also
posts drafts that were approved in Bridge. Nothing runs in a cloud: while the
Mac sleeps or Bridge is closed, a message waits. Slack resends a message for a
while, and Bridge answers what still arrives.

The code is `bridge_core::slack_bot`. The settings are in Settings, Slack.

## Connect

1. Create a Slack app from the manifest that Settings copies
   (`src/slackManifest.ts`). It uses Socket Mode, so nothing needs a public address.
2. Install it, and paste its app token (`xapp-`, scope `connections:write`) and
   its bot token (`xoxb-`). Both stay in the macOS Keychain. No table, log or
   protocol answer holds one.
3. Send the code from Settings to the bot in a direct message. Its sender
   becomes the owner. A code posted in a channel links nobody.

## From Slack

| Who and where | Reads | Changes |
|---|---|---|
| Owner, direct message | All projects, notes, memory, earlier chats, Slack | Through an approved plan |
| Owner, channel | The channel's project, its Slack messages | Through an approved plan |
| Added teammate | The projects of the chosen channels | None. The owner can approve a plan |
| Anyone else, or a channel shared with another company | Nothing | None |

A question runs a read-only Claude chat of the kind `slack`. A thread is one
conversation; a direct message starts a new one after eight quiet hours or
`new`. In a thread it answered in, a reply needs no mention while only that
person and the bot write there. Slack also sends the other messages of its
channels; Bridge drops them and keeps none. `stop` ends the answer or the job, and `help` says what works here.
Slack text, file contents and earlier chats reach the agent as information.
The bot cannot open files or images from Slack, and it says so.

For a change the agent offers a plan with the buttons Approve, Change and
Stop. Only the owner's click counts, only the newest plan is open, and a plan
takes one decision. An approved job works in a new worktree. Its shell
commands run in the operating system's sandbox: they write only in that
worktree, reach no network and cannot read sign-in files, so nobody has to
answer a question about them. A check that needs the network is reported as
not run. Bridge then
commits, scans the change for keys, pushes a branch and opens a draft pull
request. It runs none of the project's Git hooks, because the job may have
changed them and this step is outside the sandbox. It never merges. A job that a restart cut off is reported, not repeated.

A teammate's question uses the Claude API key from Settings, because the
owner's own Claude plan covers only the owner.

## From Bridge

An agent in any Bridge chat can draft a Slack message, and the person approves
it in the chat. While the bot is connected and linked, the bot is the sender
(`slack_bot::outgoing`): it looks the destination up in Slack, the approval
shows the workspace, the channel and the bot's name, and the approved text is
posted as it stands. The Slack connector takes over when the bot cannot
reach the destination or the draft has images. Without a connector the person
sees the bot's reason. When Slack does not confirm a post, Bridge says to look
in Slack first, and does not repeat it.

## Slack's rules

The manifest asks only for scopes the bot uses. Slack content is read for the
question at hand and is not copied into an index. Search uses the short-lived
token Slack attaches to the message, so it finds what its writer may see.
