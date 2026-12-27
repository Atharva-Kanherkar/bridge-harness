# feat/slack-hide-steps — test contract

One workstream: once a streamed Slack answer is done, its step cards go and
only the answer's text stays. Built on `feat/slack-agent-identity`. No
reinstall of the Slack app.

## 1. What each message showed — `slack_bot/stream.rs`

| # | Behaviour |
|---|---|
| 1.1 | The text keeps where each of Slack's messages starts, so each message's own part can be read back after a rollover |

## 2. Taking the steps away — `slack_bot/reply.rs`, `answers.rs`

| # | Behaviour |
|---|---|
| 2.1 | An answer that ends done or stopped edits each of its messages to one `markdown` block with that message's text, so the cards go |
| 2.2 | A later message with no text is deleted; the first one stays, as the answer's place in the thread |
| 2.3 | A failed answer keeps its cards and is not edited |
| 2.4 | A corrected answer goes in as a `markdown` block alone, with no cards |
| 2.5 | An edit Slack refuses is logged and tried again by `insist`; the answer stays as streamed |

## 3. In Slack — `flow_tests.rs`, `tests.rs`

| # | Behaviour |
|---|---|
| 3.1 | The fake Slack keeps the cards as the stream ended, and an edit replaces the cards with the `task_card` blocks it carries |
| 3.2 | A question whose agent reads files shows its cards while it works, and no card once it is done |
| 3.3 | A rolled-over answer loses the cards on both messages, and the two texts together are the answer |
| 3.4 | A stopped answer keeps its text and "Stopped." and loses its cards; a failed answer keeps its cards |

## 4. Not automated

- `reply.rs` and `stream.rs` changes are mutation-tested (`cargo mutants --in-diff`).
- A real workspace: a question in the owner's direct message that reads
  files; once the answer is done, the thread shows its text and no card.
