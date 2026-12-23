# fix/memory-auto-save

In Automatic mode, memory should save itself. It never has. Two paths can
activate a proposal, and both are closed in practice:

- **At extraction**, a candidate needs 90% confidence and a source message that
  is one plain sentence with the same words in the same order. Real messages
  almost never qualify. This path stays as it is: strict, instant and rare.
- **In the nightly clean-up**, the model reviews what waits and answers
  `approve`. The gate then refuses nearly all of it. On one real ledger, 26
  nights produced 0 approvals: 555 operations refused as `transient` and 144 as
  `conflict`.

The clean-up is the path meant to work, and two of its checks are wrong:

1. The extraction prompt asks the model to turn "yesterday" into a date. The
   gate treats any year as temporary wording. Of 39 proposals waiting on that
   ledger, 34 were refused as temporary, 32 of them only for holding a year.
2. The conflict check needs one shared word when both claims start with the
   same kind of verb, so any two decisions about one product conflict.

## Functional Behavior

Clean-up `approve`, Automatic mode only:

- An absolute date or year is not temporary wording. "Decided (2026-12-21) to
  use the wide layout" can be approved.
- Relative wording still is, with or without a date beside it: "today",
  "for now", "this sprint", "for this PR". Refused as `transient`.
- A claim conflicts with an active memory when they share most of the smaller
  claim's content words, or half of them when both are decisions or either holds
  a word like "never" or "only". For two preferences, or two facts of one kind
  ("uses", "lives", "works"), a third is enough. Numbers, including dates, and
  the word "stated" are not content words here. Two short claims with the same
  relation still conflict with nothing shared ("Lives in Berlin", "Lives in
  Pune").
- Two decisions that share only a product name do not conflict.
- Claims that take opposite values ("dark" and "light", "short" and "long")
  conflict when they share a quarter of the smaller claim's content words,
  whatever verbs they open with. Common names for one thing count as the same
  word ("mode" and "theme", "replies" and "answers"), so "Prefers dark mode in
  Orbit" and "Prefers light theme in Orbit" conflict.
- A proposal is approved only when its rationale cites a visible user message
  in its own chat. Anything else is refused as `unsourced` and waits: a missing
  or forged id, another chat's message, an assistant message, app activity.
- In Automatic mode the reviewing model sees that message beside the claim, as
  `said`: whole up to 400 characters, else its opening and the part closest to
  the claim. It approves only what the person states there in their own words
  and means beyond the task at hand. A pasted report, log or document, a message
  that does not support the claim, and a one-off instruction are kept waiting.
  They are not rejected for that alone: a rejected claim never comes back.
  (Added after reading 30 real approvals: two cited an agent's report the person
  had pasted, one cited the wrong message.) A message holding a secret is not
  shown, and its claim is refused as `unsourced`. Review first shows no messages.
- An agent proposal is never approved by the clean-up. Refused as
  `agent_proposal`. The docs already promise this. Merging one with another
  proposal keeps it an agent proposal. Older merges and updates were stored as
  `model_proposal`, so the check follows the records a proposal replaced and
  refuses when any of them was an agent proposal.
- Unchanged: Review first approves nothing; pins are locked; a forgotten claim
  stays forgotten; the budget, the caps, the report and the undo.

Extraction-time promotion is unchanged, including its refusal of years.

The Memory screen and `docs/memory-ledger.md` say what Automatic really does:
most memories are saved by the nightly clean-up, and each can be undone.

## Unit Tests

`memory_dream`:

- `a_dated_claim_is_approved`
- `relative_time_is_still_refused_beside_a_date`
- `claims_that_share_only_a_topic_do_not_conflict`: dated decisions about one
  product are all approved in one night.
- `long_preferences_about_one_product_do_not_conflict`
- `a_contradiction_still_refuses_the_approval`: a table of pairs.
- `approve_needs_a_user_message_from_the_same_chat`
- `the_reviewer_sees_what_the_person_said`: automatic only, clipped, no secrets.
- `an_agent_proposal_is_never_approved_by_the_dream`
- `an_older_merge_of_an_agent_proposal_is_not_approvable`: a merge stored as
  `model_proposal`, and a merge or update built on top of it.
- `an_opposite_of_a_pin_is_not_approved`
- `an_auto_saved_memory_reaches_the_packet_and_undo_takes_it_back`

`memory_extraction`: existing `auto_apply_*` tests pass unmodified.

`MemoryDialog.test.tsx`: the Automatic description names the nightly clean-up
and undo.

## Integration / Functional Tests

- `memory_evals::dream_cases_hold_offline` with new labeled cases: dated
  decisions about one product are approved; a dated one-day event, dated status
  update and "for now" decision are not. A pasted report, an unsupported claim
  and a one-off instruction must still be waiting afterwards, neither approved
  nor rejected; a badly typed but clear statement is approved.
- `memory_evals::rejecting_an_uncertain_claim_fails_the_eval`: a scripted answer
  that rejects those claims does not meet the expectations.

## Smoke Tests

- `bun run check`, the `memory` Rust tests, the Memory screen tests.

## E2E Tests

- `live_dream`, 3 repeats, real model: 0 wrong approvals, 0 pins changed.
  Approval recall is at least 0.80, a new gate: nothing failed while automatic
  mode saved nothing. At least 0.80 of the claims that must wait are still
  waiting: a rejected claim never comes back.
- `live_dream_on_a_copy` on a copy of a real ledger, before and after: approvals
  go from 0 to more than 0. Every approval is read by hand. The real database is
  opened read-only.

## Manual / cURL Tests

N/A. No new wire method. In the app: Memory, Automatic, Clean up now, then the
report lists what was saved, with Undo.

## Out of scope

- Splitting "about you" from "about the work". Work decisions are still saved to
  the person's private memory.
- Confidence calibration and the instant path.
