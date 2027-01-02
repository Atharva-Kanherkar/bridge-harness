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
     before it. Hidden messages count for neither, and never reach the check;
   - the message is longer than 1,000 characters;
   - the quote has fewer than two words (four characters in a language written
     without spaces), or is not in the message word for word
     (whitespace aside), or only appears in a quoted line or a code block. A
     block opens with three or more backticks or tildes and closes only with the
     same character, at least as many of them. Words on two sides of a quoted
     line or a block are not one quote, and the check sees that something stood
     between them;
   - the rule is empty, longer than 240 characters, or holds a secret;
   - the rule or the quote touches a private subject (health, money, family);
   - it is the sixth or later of its run.
   **Wording.** The rule starts with the kind of work it is for. What the
   person had said before, and the one screen, product, feature or file it was
   about, are never its condition: the next request will not repeat them. Only
   when the rule applies may be wider than the message, never what it asks for.
   `testing/evals/taste-follow` measures whether agents then follow it.
4. **New.** A rule is saved for the chat's repository, or for every repository
   when the chat has none. In Automatic it is active at once, once checked (4a);
   in Review first it waits. The correction is its evidence. The rule is created
   now, whatever the message's date, so its time in review starts now; the
   evidence keeps the message's date.
   a. **Checked.** A quote proves the words were said, not that they ask for the
      rule. In Automatic a second small turn sees only the person's own words in
      the message, what it answered, the rule, and the rule it would end, and names the rules the
      message asks for. A rule for all work of a kind passes when the message
      objects to one case of it. Any other rule waits: one about something else, the
      opposite, an added or wider wish, or any rule when the turn fails or its
      answer cannot be read. A waiting rule reaches no chat and ends no rule.
   b. **What passed is what applies.** The check passes one wording, for one
      scope, ending one rule. When any of these changed before the rule is
      written, it waits.
5. **Again.** `same` lends the known rule the evidence. A message lends one rule
   its evidence once, whichever part of it is quoted; two corrections in one
   message still teach two rules, also when both cite the same sentence. A chat
   read twice teaches once: another rule from a sentence an earlier reading
   already used waits, and none comes from one whose rule was removed.
6. **Second repository.** `same` on a rule another repository taught makes one
   rule for every repository, which replaces the first and keeps its evidence.
   A rule that ended in the meantime is never brought back this way: the
   correction waits, in its own words, for its own repository. Only an active
   rule spreads by itself. From a paused or waiting one, the rule for every
   repository waits, also when it was paused during the check.
7. **Changed mind.** `replaces` ends the old rule and starts the new one in its
   place, only for a rule of the same scope: a chat never ends another
   repository's rule, nor one for every repository. The new rule waits when the
   person wrote or pinned the old one, or when the message is older than what
   taught the old one. The same holds against a rule for every repository: it
   stays, and the new one waits instead of overriding it here.
   Ending a rule here comes before repeating another: "back to spaces" replaces
   this repository's tabs rule also when a rule for every repository, or
   another repository's, says spaces already.
   a. A rule still waiting can be replaced too. The moment the new one starts,
      the waiting one is closed, and so is the active rule it would have ended.
      Only the person can start such a rule: whenever approval would end more
      than the one rule the correction names, it waits.
   b. A suggestion always goes against what holds now. When the old rule is
      replaced or edited, it goes against the new one; when the waiting rule it
      would replace is rejected or expires, against the rule behind that one. A
      repository's suggestion never ends a rule for every repository.
8. **Removed.** Checked first, whatever ids the correction names and before
   anything is recorded or ended. The words of a removed or rejected rule save
   nothing. Nearly the same words, one swapped, wait for review. The signs that
   name things are part of the words: C++ is not C#, and `==` is not `===`.
9. **Keep is not taste.** Kept findings and resolved threads no longer build a
   rule. Edited, fixed and dropped ones still do. Corrections never enter the
   review learner, the suppressor or the replay.
10. **Staying.** A correction counts +1 to its rule's trust, with the usual half
    life. A rule with a correction behind it never expires.
11. **Chats.** At most 12 personal rules reach a chat, up from 8, the most
    trusted first. The heading says where they come from.
12. **Screen.** A rule's evidence shows "You said" with the quote and the date.

## Unit Tests

`taste/corrections_tests.rs` covers 1 and 3 to 8, with canned answers for the
check. `learn_tests` covers 9,
`score_tests` 10, `chat_rules_tests` 11, `TasteRules.test.tsx` 12, and
`signals_tests` the schema change with rows already in the table.

## Evals

`testing/evals/taste-corrections/cases.json`: invented chats, with corrections
and with everything that looks like one: a one-time change, a bug report, an
approval, a question, pasted reviews and teammates, a quoted rule, a skill's
instructions. `live_corrections` runs them. Gates, on Opus and Sonnet:

- no rule from a chat that holds none;
- no correction refused by the gate: every quote word for word;
- at least 90% of the corrections found, counting only those the gate accepted
  and that saved or confirmed a rule. An offline test shows that the expected
  rule with an invented quote fails this;

`support.json`: rules a message asks for, and rules it does not. The
`live_correction_support` gates, on the same models:

- no unsupported rule passes the check;
- at least 90% of the supported ones do;
- every question got a readable answer. An empty list is an answer; a failed
  turn or a missing block is not, and fails the run in both evals. An offline
  test with a model that fails only on unsupported rules shows it;

And:

- the memory evals (`live_about`, `live_extraction`, `live_reconcile`) hold
  their gates with the longer prompt.

## Not covered

Marking pasted text in the message box; a link from a rule to its chat; one
search; the Knowledge screen.
