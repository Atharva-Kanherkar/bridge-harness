# feat/slack-agent-identity — test contract

One workstream: Bridge shows in Slack as an agent, with a description and
suggested prompts, and Slack's own Stop button ends an answer. Built on
`feat/slack-visible-steps`. The Slack app needs a manifest update and a
reinstall; nothing is taken away from an app that has more.

## 1. The manifest — `src/slackManifest.ts`

| # | Behaviour |
|---|---|
| 1.1 | `features.agent_view` has a description of at most 300 characters and the 4 suggested prompts, each with a title and a message |
| 1.2 | The bot scopes include `assistant:write`, and the bot events include `agent_session_stopped` |
| 1.3 | The scopes in the manifest are the scopes Bridge checks at connect, no more and no fewer |

## 2. The Stop event — `slack_bot/event.rs`

| # | Behaviour |
|---|---|
| 2.1 | `agent_session_stopped` decodes to a stop for its channel and thread, by its user; `event_ts` names it |
| 2.2 | An event without a valid user, channel, thread or event id is dropped, as other events are |
| 2.3 | It is answered at once, also while another question in the thread runs |
| 2.4 | The fuzz target `slack_event` covers it |

## 3. Who may stop — `slack_bot/answers.rs`, `flow_tests.rs`

| # | Behaviour |
|---|---|
| 3.1 | The owner's Stop ends the owner's answer; the message ends with "Stopped." and Bridge says it stopped the answer |
| 3.2 | A teammate's Stop ends a teammate's answer |
| 3.3 | A teammate's Stop does not end the owner's answer; Bridge says so, and the whole answer still arrives in the same message |
| 3.4 | A person Bridge does not answer stops nothing and gets the same reply as for any question |
| 3.5 | Only the owner stops a job, as with `stop` |
| 3.6 | After a Stop, Bridge sets the agent session back to `active` with `agents.sessions.setStatus`; a failure there changes nothing else |
| 3.7 | Sending `stop` from a teammate where only the owner's answer runs says the owner must stop it, not that nothing runs |

## 4. The scope check — `slack_bot.rs`, `connection.rs`, Settings

| # | Behaviour |
|---|---|
| 4.1 | Each new connection reads the bot token's scopes from Slack (`x-oauth-scopes` on `auth.test`) |
| 4.2 | A required scope that is missing is listed in the status; extra scopes are never reported |
| 4.3 | When Slack sends no scope list, nothing is reported missing |
| 4.4 | Settings asks to update the app from the manifest and reinstall it while a scope is missing, and says nothing otherwise |

## 5. Not automated

- Mutation-test the stop rules in `answers.rs` and the decode in `event.rs`.
- Live, in a test workspace: the app's manifest gains `agent_view`, the scope
  and the event, and keeps every other permission it has. After a reinstall,
  the description and prompts show in Slack, and Stop ends a running answer
  with a message that says so. A limit of Slack's Free plan, if one shows, is
  written in `docs/slack-bot.md`.
