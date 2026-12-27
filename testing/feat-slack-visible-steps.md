# feat/slack-visible-steps — test contract

One workstream: a streamed Slack answer shows each step the agent takes as its
own task card, in the order the steps happen, between the lines of text.
Built on `feat/slack-live-text`. No reinstall of the Slack app.

## 1. The steps — `slack_bot/turn.rs`

| # | Behaviour |
|---|---|
| 1.1 | Every `tool`, `command` and `file_change` row that starts or ends after the question is read once, in order, also when several came between two looks |
| 1.2 | A step is named by its tool call id; a row without one gets an id of its own |
| 1.3 | A step that ends with `failed` fails; any other end completes it |
| 1.4 | Each step has plain words and words with its detail (a file name, a search, a command); tool output is never read |
| 1.5 | Waiting for an approval in Bridge is a step that ends when the wait ends |

## 2. The cards — `slack_bot/steps.rs`

| # | Behaviour |
|---|---|
| 2.1 | A card is in progress while one of its steps runs, failed when one failed, else complete |
| 2.2 | Steps with the same plain words one after another share a card, counted ("Reading 3 files") |
| 2.3 | From the 45th card on, every further step goes into one last card ("12 more steps") |
| 2.4 | The detail shows only in the owner's own direct message; anywhere else the card has the plain words |
| 2.5 | Only a card that changed is sent again, and a card Slack did not take is sent again later |
| 2.6 | At the end, every card still in progress is closed as complete, so Slack draws no failure |
| 2.7 | A step that ends without having started is ignored |

## 3. In Slack — `flow_tests.rs`, `tests.rs`

| # | Behaviour |
|---|---|
| 3.1 | A question whose agent reads files shows each step as a card in the owner's direct message, and each ends complete or failed |
| 3.2 | A channel mention and a teammate's direct message show no file name, search or command |
| 3.3 | A corrected answer, one that does not go on from what was streamed, keeps its cards, as `task_card` blocks above a `markdown` block |
| 3.4 | A message that rolls over to a new one carries the steps that still run |
| 3.5 | An answer that cannot stream shows the plain words of the newest step, as before, and the detail only in the owner's direct message |
| 3.6 | The fake Slack keeps every card by its id, refuses a card without an id or a title, and refuses an escape in a card title |

## 4. Not automated

- `steps.rs` is mutation-tested (`cargo mutants`): it decides what each
  card shows and what Slack is told.
- A real workspace: a question in the owner's direct message that reads
  files, the same in a channel, and a corrected answer.
