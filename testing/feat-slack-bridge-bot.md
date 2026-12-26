# feat/slack-bridge-bot — test contract

One workstream: a Slack bot that runs in Bridge on the owner's Mac. It answers
in Slack from the owner's projects and the conversation, and it changes a
project only after the owner presses Approve on the exact plan. There is no
cloud part: while Bridge is closed, the bot is silent.

## 1. Who and where — `slack_bot/event.rs`, `links.rs`, `settings.rs`

| # | Behaviour |
|---|---|
| 1.1 | An event from another workspace or app, a bot message, an edit and a repeat are dropped |
| 1.2 | Before the owner links their account, only the link code is accepted |
| 1.3 | A stranger is told who can turn the bot on for them, and no agent starts |
| 1.4 | A shared conversation never reaches notes, memory or earlier chats |
| 1.5 | A teammate's question runs on the team API key, never on the owner's sign-in |
| 1.6 | In a thread the bot answered in, a reply without a mention is answered only while nobody else but the bot wrote there; other channel messages are dropped and not kept |

## 2. Answers — `flow_tests.rs`, `format.rs`, `answers.rs`

| # | Behaviour |
|---|---|
| 2.1 | One message shows progress and then becomes the answer |
| 2.2 | A failure names the cause and what fixes it |
| 2.3 | A file cannot be opened, and the answer names it |
| 2.4 | Without its tools the agent does not answer, because it would invent sources |
| 2.5 | A usage limit is named with the time it resets |
| 2.6 | A file name with a line number stays code, and a web address is a link |

## 3. Work — `work.rs`, `flow_tests.rs`, `sidecar/claude-agent/test/workflow.mjs`

| # | Behaviour |
|---|---|
| 3.1 | Only the owner's click on the current plan starts it, and only once |
| 3.2 | The job runs in a new worktree and leaves the owner's branch as it was |
| 3.3 | The job's commands run in the OS sandbox: no write outside, no network, no way out |
| 3.4 | A line that looks like a secret in any commit of the job stops the push, even when a later commit removes it |
| 3.5 | Bridge commits, pushes and opens a draft pull request; without GitHub it says where the branch is |
| 3.6 | The pull request title ends at a whole word, and the report does not repeat it |

## 4. From Bridge to Slack — `slack_bot/outgoing.rs`, `outgoing/`

| # | Behaviour |
|---|---|
| 4.1 | An approved draft is sent once, as the bot, to the place on the card |
| 4.2 | An unclear name, a shared channel and a channel the bot is not in are refused with the fix |

## 5. Not automated

- `live_claude_answers_from_the_project_and_offers_a_plan` is ignored in CI. It
  uses the real Claude and a fake Slack: question, plan, approval, pushed branch.
- The `slack_event` fuzz target covers the event decoder.
- A real workspace: link, mention, direct message, teammate, approve, stop, draft.
