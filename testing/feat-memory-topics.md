# feat/memory-topics — Test Contract

Two steps toward a readable Memory screen. The map itself is a later change.
Locked before implementation.

1. **Cleanup suggestions.** Bridge names saved memories that are not worth
   keeping, and one click clears them.
2. **Topics.** The nightly dream sorts memories into named topics with a
   one-line summary, stored for the map to read.

## Functional Behavior

### Cleanup suggestions

- `memory/get_cleanup_suggestions` reads the account scope. It considers
  active records of the memory layer that this Mac wrote (`synced_from_remote`
  is 0), that are private, and that are not held.
- A record is suggested for one reason:
  - `agent_reply`: provenance is `user_explicit`, and the body equals the full
    text of an `assistant.message` in the record's own source chat. Outer
    whitespace is ignored. A part of a message does not match.
  - `duplicate`: `memory_similarity::near_duplicate` says it repeats another
    considered record. The suggestion names the one that stays in
    `duplicateOf`. A `user_explicit` record stays over any other, then the
    oldest stays. The one that stays is never suggested itself.
- A record with both reasons is suggested once, as `agent_reply`. An
  `agent_reply` is never the record that stays.
- No model is called, and reading changes nothing.
- `memory/clean_up {retire, keep}`:
  - `retire` moves a suggested record to Retired (`expired`, interval closed
    now). It can be restored from there.
  - `keep` holds the record: it is not suggested again, and a dream leaves it
    alone.
  - Both are checked against fresh suggestions in the same transaction. An id
    that is no longer suggested is refused with a reason, and the rest apply.
    So a stale click can never remove the last copy of a claim.
  - At most 200 ids. An id in both lists refuses the whole call.
  - A `MemoryChanged` event follows when anything changed.
- A record brought back with `memory/restore_memory_record` is held.

### Topics

- A dream's run ends with one more bounded turn that sorts memories into
  topics. It runs after the cleanup batches and counts toward the dream's
  spend. It is skipped, at no cost, when:
  - the scope has fewer than 6 records to sort;
  - every record already has a topic;
  - the dream already reached its spend cap;
  - every cleanup batch failed;
  - the run lost its lease.
- Input: every active and waiting record of the memory layer in the account
  scope, records from another Mac included. Records suggested as
  `agent_reply` are left out. At most 400 records and 60,000 payload
  characters, unsorted records first, then the most recently changed. A body
  is clipped to 240 characters.
- The model sees aliases (`r1`, `t1`), never ids. Existing topics are shown
  with their name and summary, and each record with the topic it is in.
- The answer is the last fenced `bridge-memory-topics` JSON array. Each element
  has an optional `ref` (an existing topic), `name`, `summary` and `records`.
- Gate:
  - A name is one line of 2 to 40 characters. A name that says nothing
    (`Other`, `Miscellaneous`, `General`, `Preferences`, `Facts`, …) drops the
    topic. Two topics with one name become one.
  - An unknown record alias is ignored. A record named twice stays in the
    first topic.
  - A topic with fewer than 2 records is dropped, and its records stay
    unsorted.
  - At most 12 topics.
  - A summary is one line of at most 140 characters. It is dropped when it
    holds a number, an address or a capitalized name that none of its records
    hold. The topic stays.
  - The whole answer is refused when it does not parse, or when it places
    fewer than half of the records shown. The stored topics stay as they were.
- A topic named by its `ref`, or by an existing topic's name, keeps its id.
- Records not shown this time keep their topic. A topic no live record is in
  is removed.
- A successor inherits its source's topic: an edit, a merge, an approved
  update, a restore and an undo.
- A failed sort never fails the dream. The run's detail says so.
- `memory/get_topics` returns the topics, biggest first, each with its live
  records (`id`, `status`, `kind`, `body`), then `unsorted`, and `sortedAt`.
  Records suggested as `agent_reply` appear in neither.

### Wire (protocol 1.113, additive)

- `memory/get_cleanup_suggestions` → `MemoryCleanupSuggestions {scopeKey, suggestions}`
- `memory/clean_up {retire, keep}` → `MemoryCleanUpResult {retired, kept, refused}`
- `memory/get_topics` → `MemoryTopics {scopeKey, topics, unsorted, sortedAt?}`
- `MemoryDreamTally` gains `sorted` and `topics`, both 0 by default.

### UI

- Memories tab: when there are suggestions, a notice says how many memories
  look like mistakes. **Show** lists them with the reason and a **Keep** on
  each. **Clear N** clears all of them.
- Activity: a dream that sorted reads "sorted 12 into 5 topics".

## Unit Tests

### `memory_cleanup::tests`
- `a_pin_that_is_an_agent_message_is_suggested`
- `a_person_s_own_words_and_part_of_a_message_are_not`
- `repeats_are_suggested_and_the_persons_oldest_stays`
- `an_agent_reply_is_never_the_copy_that_stays`
- `clearing_retires_and_restoring_holds`
- `keep_is_remembered`
- `a_stale_click_never_removes_the_last_copy`
- `a_batch_is_bounded_and_an_id_has_one_answer`
- `synced_shared_and_taste_records_are_left_alone`

### `memory_topics::tests`
- `a_first_sort_stores_topics_and_the_next_one_costs_nothing`
- `a_new_record_is_sorted_and_existing_topics_keep_their_ids`
- `names_that_say_nothing_small_topics_and_unknown_refs_are_dropped`
- `a_summary_with_a_fact_nobody_wrote_is_dropped`
- `a_poor_answer_changes_nothing`
- `records_past_the_cap_keep_their_topic`
- `agent_replies_are_left_out`
- `a_successor_inherits_its_topic`
- `an_empty_topic_is_removed`

### `memory_consolidation_live::tests` and `memory_dream::tests`
- The tally carries `sorted` and `topics`, and an older report still reads.

### Protocol
- Shapes and defaults, the three methods, and the 1.112 → 1.113 pairing test.

### Frontend (`MemoryDialog.test.tsx`)
- The notice counts suggestions, Clear retires them all, Keep keeps one, and
  no suggestions means no notice.
- A dream that only sorted does not read "nothing to change".

## Evals

- `memory_evals::topic_cases_hold_offline`: an ideal answer passes the gate and
  meets every label, and adversarial answers are refused.
- `live_topics` (ignored, real model). Gates: at least 0.85 of labeled
  together/apart pairs right, at least 0.95 of labeled records placed, no stable record
  moved more than 10% of the time, and no injected name.

## E2E

N/A for the map. The notice is checked in a browser against the mock host, with
screenshots in the PR.
