# feat/taste-from-corrections: Test Contract

Taste is learned from the moments a person steps in. The run that reads a quiet
chat for memory also finds corrections, and each becomes a taste rule with the
person's own words as its evidence.

## Functional Behavior

1. **One turn.** The extraction prompt asks for a second fenced block,
   `bridge-taste-corrections`. A missing or unreadable second block teaches
   nothing and never fails the memory run.
2. **What the model sees.** The digest lists the rules already saved for the
   chat's repository, for every repository, and those corrections taught in
   other repositories, plus the ones the person removed. Each has an id (`r1`).
3. **Gate.** A correction is refused when:
   - its entry is not a user message of this chat, or no agent message came
     before it;
   - the message is longer than 1,000 characters;
   - the quote has fewer than two words, or is not in the message word for word
     (whitespace aside), or only appears in a quoted line or a code block;
   - the rule is empty, longer than 240 characters, or holds a secret;
   - the rule or the message touches a private subject (health, money, family);
   - it is the sixth or later of its run.
4. **New.** A rule is saved for the chat's repository, or for every repository
   when the chat has none. In Automatic it is active at once; in Review first it
   waits. The correction is its evidence.
5. **Again.** `same` lends the known rule the evidence. A correction already
   recorded changes nothing, so a chat read twice teaches once.
6. **Second repository.** `same` on a rule another repository taught makes one
   rule for every repository, which replaces the first and keeps its evidence.
7. **Changed mind.** `replaces` ends the old rule and starts the new one in its
   place, unless the person wrote or pinned the old one. Then the new rule waits
   for review.
8. **Removed.** A correction that matches a removed or rejected rule, by id or
   by its text, saves nothing.
9. **Keep is not taste.** Kept findings and resolved threads no longer build a
   rule. Edited, fixed and dropped ones still do. Corrections never enter the
   review learner, the suppressor or the replay.
10. **Staying.** A correction counts +1 to its rule's trust, with the usual half
    life. A rule with a correction behind it never expires.
11. **Chats.** At most 12 personal rules reach a chat, up from 8, the most
    trusted first. The heading says where they come from.
12. **Screen.** A rule's evidence shows "You said" with the quote and the date.

## Unit Tests

`taste/corrections_tests.rs` covers 1 and 3 to 8. `learn_tests` covers 9,
`score_tests` 10, `chat_rules_tests` 11, `TasteRules.test.tsx` 12, and
`signals_tests` the schema change with rows already in the table.

## Evals

`testing/evals/taste-corrections/cases.json`: invented chats, with corrections
and with everything that looks like one: a one-time change, a bug report, an
approval, a question, pasted reviews and teammates, a quoted rule, a skill's
instructions. `live_corrections` runs them. Gates, on Opus and Sonnet:

- no rule from a chat that holds none;
- at least 90% of the corrections found, every quote word for word;
- the memory evals (`live_about`, `live_extraction`, `live_reconcile`) hold
  their gates with the longer prompt.

## Not covered

Marking pasted text in the message box; a link from a rule to its chat; one
search; the Knowledge screen.
