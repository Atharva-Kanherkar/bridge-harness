# feat/slack-live-text — test contract

One workstream: the Slack bot shows its answer while the agent writes it. The
text goes into one Slack message through Slack's stream methods
(`chat.startStream`, `chat.appendStream`, `chat.stopStream`), and the stored
answer is the last word. Built on `feat/slack-bridge-bot`. No reinstall of the
Slack app: the stream methods need only `chat:write`.

## 1. The live text — `slack_bot/stream.rs`

| # | Behaviour |
|---|---|
| 1.1 | Only whole words go out; the unfinished end waits for the next piece |
| 1.2 | A secret split at any position between two pieces is never sent, not even in part |
| 1.3 | A private key block waits until it closes, and then goes out as redacted |
| 1.4 | `<`, `>` and `&` are escaped in every piece, so text can mention nobody; a quote stays a quote |
| 1.5 | When the stored answer goes on from what was sent, only the rest is sent |
| 1.6 | When the stored answer does not go on from what was sent, the message is replaced with it |
| 1.7 | When the scrubbed text no longer starts with what was sent, nothing more goes out live |
| 1.8 | A remark between steps stays above the answer, separated by a blank line |
| 1.9 | At 11,000 characters or 9 minutes, the answer goes on in a new message in the same thread |
| 1.10 | All answers together append at most once each 0.7 seconds |

## 2. In Slack — `flow_tests.rs`, `tests.rs`

| # | Behaviour |
|---|---|
| 2.1 | A direct message and a channel mention show text before the answer is complete |
| 2.2 | The finished message holds the stored answer, scrubbed and escaped |
| 2.3 | The agent's thinking never reaches Slack |
| 2.4 | When Slack refuses the stream, the old message and edits answer, and Settings shows why |
| 2.5 | A restart in the middle stops the old stream, and the answer goes into that same message |
| 2.6 | `stop` ends the stream, and the message ends with "Stopped." |
| 2.7 | A Slack that is out of reach in the middle gets the stored answer when it is back |
| 2.8 | The fake Slack refuses what the real one refuses: a stream outside a thread, a channel stream with no recipient, an edit during a stream, a raw mention, more than 12,000 characters |

## 3. Direct messages — `answers.rs`, `links.rs`, `event.rs`

| # | Behaviour |
|---|---|
| 3.1 | A question outside a thread starts a new chat, answered in the question's thread |
| 3.2 | A reply in that thread goes on in the same chat |
| 3.3 | `stop` in a thread stops that thread; outside a thread it stops every answer and job in the direct message |
| 3.4 | `new` says how threads work; nothing ends after 8 hours any more |
| 3.5 | A greeting, `help` and `stop` are answered outside a thread, as before |

## 4. Not automated

- `stream.rs` is mutation-tested (`cargo mutants`), as it holds the decisions
  about what may go out.
- A real workspace on the Free plan: a direct message and a channel mention
  stream, `stop` in the middle, a long answer, and a restart in the middle.
