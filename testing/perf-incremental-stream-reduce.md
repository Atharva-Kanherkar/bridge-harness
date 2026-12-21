# Test contract: process streaming updates incrementally

Issue #1660, part of epic #1657. Branch `perf/incremental-stream-reduce`.

## Behaviour

1. The open transcript's live window is folded a batch at a time (`src/transcript/incremental.ts`). Its rows equal `reduceConversation(events)` after every batch, for any batching.
2. The fold is kept, and only the batch's changes are applied, when:
   - events arrive after the last one folded, in causal order; or
   - a streamed delta grew in place, and no later event in the fold is order-sensitive (a completion, thinking started or completed, a turn marker, a lifecycle settle, a compaction, a checkpoint) or touches the same item.
3. Any other change folds the whole window again. That covers the window trimmed at its head, a rewind, an event that moved, re-anchored transient frames, and a snapshot that replaced text.
4. Normalization is cached per raw event object; neither raw nor normalized events are mutated.
5. Rows are new objects on every call, as before. The same window object returns the same rows.
6. A batch for another chat does not change the open transcript's inputs (`sessionEvents` keeps its identity), so it derives nothing.

## Tests

- `src/transcript/incremental.test.ts`: equals the full reducer after every batch:
  - on the flood turn in 1-, 3-, 10- and 37-event batches;
  - on every golden harness stream, one and two events at a time;
  - on duplicates, a late tool result, durable frames out of order, and a delta that grows behind a turn boundary.
- The same file also checks the fold choice: a streamed reply keeps the fold for every delta (1 full, 42 incremental); a trimmed head and a rewind fold in full; the same window returns the same rows.
- `src/transcript/streamStages.perf.test.ts` prints per-batch CPU by stage and the fold mix; the PR compares it with the merge base's run.

## Measured in CI

Merge base, 300 flood steps over 2,000 history entries: batch p50 7.9 ms, p95 15.3 ms; reduce p50 5.1 ms.
