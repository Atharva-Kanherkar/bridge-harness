# Test contract: process streaming updates incrementally

Issue #1660, part of epic #1657. Branch `perf/incremental-stream-reduce`.

## Behaviour

1. The open transcript's live window is folded a batch at a time (`src/transcript/incremental.ts`). Its rows equal `reduceConversation(events)` after every batch, for any batching.
2. The fold is kept, and only the batch's changes are applied, when:
   - events arrive after the last one folded, in causal order; or
   - a streamed delta grew in place, and no later event in the fold is order-sensitive (a completion, thinking started or completed, a turn marker, a lifecycle settle, a compaction, a checkpoint) or touches the same item.
   - A grown delta matches a full fold's metadata too: a row the earlier frame opened takes the grown frame's `createdAt`; a progress frame whose title would not replace the earlier frame's (blank and different) or whose status is unset where the earlier one's was set folds in full.
3. Any other change folds the whole window again. That covers the window trimmed at its head, a rewind, an event that moved, re-anchored transient frames, and a snapshot that replaced text.
4. Normalization is cached per raw event object; neither raw nor normalized events are mutated.
5. Rows are new objects on every call, as before. The same window object returns the same rows.
6. The merge reads the stored rows' keys and texts once per stored list and set of turn boundaries, not once per batch. Its output equals the merge over a fresh copy of the same list.
7. Grouping keeps the rows of every turn before the first changed row, and walks again from that turn's start (`createGrouper`). Its output equals `groupItems` for any change: growth, a shrink, a mid-list edit, a seam row changing turn, raw rows.
8. A worker spawn that no result folds into passes through the delegation fold as the same object; one that a result reaches is copied before the write, and the input is never changed.
9. The sidebar splits the live frames by session once per frame list. A session whose frames did not change keeps the same array and the same newest-turn slice, so its reducer returns at once.
10. A batch for another chat does not change the open transcript's inputs (`sessionEvents` keeps its identity), so it derives nothing.

## Tests

- `src/transcript/incremental.test.ts`: equals the full reducer after every batch:
  - on the flood turn in 1-, 3-, 10- and 37-event batches;
  - on every golden harness stream, one and two events at a time;
  - on duplicates, a late tool result, durable frames out of order, and a delta that grows behind a turn boundary;
  - on deltas whose frames carry newer times, and command output whose title and status change between frames, with and without a `tool.started` opening the row.
- The same file also checks the fold choice: a streamed reply keeps the fold for every delta (1 full, 42 incremental); a trimmed head and a rewind fold in full; the same window returns the same rows.
- `src/transcript/settledPrefix.test.ts`: the cached merge equals a fresh-copy merge after every batch (flood over history, a live prompt moving the boundaries, each golden harness split in two); the grouper equals `groupItems` after every batch and under every edit in behaviour 7, and keeps settled rows as the same objects; the delegation fold keeps or copies spawns as in behaviour 8.
- `src/sidebarRunning.test.ts`: running chats' actions equal a fresh fold after every batch; `turnFrames` returns the same array to a chat while only another chat streams.
- `src/transcript/streamStages.perf.test.ts` prints per-batch CPU by stage and the fold mix; the PR compares it with the merge base's run.

## Measured in CI

Merge base, 300 flood steps over 2,000 history entries: batch p50 7.9 ms, p95 15.3 ms; reduce p50 5.1 ms.
