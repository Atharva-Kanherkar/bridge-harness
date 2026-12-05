# Database lock holders: test contract

Bridge serves every request, every persisted provider frame and the
maintenance threads through one SQLite writer behind `BridgeCore::db`. The
`latency.db_lock` ledger (step 1) and the read pool (step 2) are in. This
contract covers the last step: a kill switch for the read pool, proof that
each read moved to the pool answers exactly as it did on the writer, and the
fixes to the remaining top lock holders.

## Read pool kill switch

- `BRIDGE_READ_POOL=off` (also `0`, `false`, `disabled`; any case) makes
  `ReadPool::for_primary` return a pool with no file, so every
  `BridgeCore::with_read` and the usage service's reader take the primary
  lock exactly as before step 2. Unset, empty or any other value keeps the
  pool on. Read once, at boot.
- Tests: `read_pool::tests::the_kill_switch_reads_off_and_only_off`,
  `read_pool::tests::a_disabled_pool_reads_through_the_primary_lock`,
  `read_pool::tests::file_store_reads_committed_writes_without_the_primary_lock`
  (the enabled mode, unchanged).

## Read pool equivalence

Each read moved to the pool runs against the same file-backed store twice,
once on the writer (pool off) and once on the pool, and the results must be
equal. Test: `read_pool::equivalence::*`, one case per read:

- `state_snapshot`, `full_state_snapshot`
- `session_forest_page_with_repository_state`, `session_forest_digest`
- `replay_session_events` (both filters)
- `request_codex_usage`'s session scan
- `usage_overview::snapshot`, `usage_overview::provider_snapshots`
- `trails::auto::has_pending` and `trails::store::list`
- the reads this change moves: `memory_model::resolve` and
  `taste::learn::due_scope`, `chat_defaults::resolve` (answers and refusals),
  the queued-input drain's checks (`live_turn::deliverable_queued_input`, also
  pinned to its expected answer in each state), the terminal queue probe.
  The usage import's read plan is compared against a fully locked scan in
  `usage_import::tests` (below).

## Lock holders fixed

| Holder | Slow part under the lock | Change |
| --- | --- | --- |
| `memory_extraction_live` maintenance tick | `memory_model::resolve` builds every adapter descriptor (a `--version` run or a Keychain read each) | Resolve on a pooled reader; only `claim_due` takes the writer. |
| `memory_consolidation_live` tick and `learn_taste_if_due` | the same `resolve`, plus `taste::learn::due_scope` | Resolve (and `due_scope`) on a pooled reader; scheduling and claim stay on the writer in one hold. |
| `api::resolve_chat_settings` | `chat_defaults::resolve` builds every adapter descriptor | Runs on a pooled reader; it never writes. |
| `usage_history::scan_history` (behind `usage/refresh_usage_overview` and `usage/refresh_provider_usage_overviews`) | reading and parsing up to 10,000 transcript records inside the import transaction | The read plan (stored cursors) comes from a pooled reader and the transcripts are parsed with no lock; the writer re-checks the stored cursors inside its transaction and saves the batch, or reparses under the lock when anything moved. |
| `WorkerPool::report_terminal_queue_outcomes` (once a second) | the candidate scan, on every tick, even when nothing is due | A read-only probe on a pooled reader; the locked pass runs only when the probe finds a row. |
| `drain_queued_input_claimed` (every boundary and every 2 s sweep) | archive check, pending prompt mutations, idle check and next queued row | Read on a pooled reader; the compare-and-swap claim stays on the writer. |

Left alone, with the reason in the PR: `early_compaction::settle_at_startup`
(runs once at boot on an indexed, usually empty table; the hold is the cold
page cache), `github_poll` (its `gh` reads already run with no lock; its one
locked step writes the snapshot that must commit before the publish),
`refresh_account_usage` (its session scan moved in step 2; the rest runs on
its own threads with no lock).

## Must not change

- **Forest persist-then-publish ordering.** `live_turn.rs` publishes forest
  entries while holding the writer, so sequence N is never published after
  N+1. Nothing here touches that path. Tests: `session_forest::tests::*`,
  `live_turn::tests::*` (unchanged, still green).
- **Transaction boundaries of every write path.** The usage import keeps one
  transaction per source; the terminal queue pass keeps one per queue item;
  extraction and consolidation claims keep their single hold. Tests:
  `usage_import::scan::tests::*`, `usage_history::tests::*`,
  `worker_pool::tests::*`, `memory_extraction::tests::*`,
  `memory_consolidation::tests::*` (unchanged).
- **Usage import results.** A prepared scan persists the same observations,
  cursors, counts, coverage and source row as a fully locked scan of the
  same files, and falls back to the locked scan when the stored cursors
  moved between plan and save (another scan, an importer version reset).
  Tests: `usage_import::tests::a_prepared_scan_saves_what_a_locked_scan_saves`,
  `usage_import::tests::a_plan_made_stale_by_another_scan_is_redone_under_the_lock`,
  `usage_import::tests::an_importer_reset_after_the_plan_is_redone_under_the_lock`,
  `usage_import::tests::a_stale_plan_of_a_partly_read_file_is_redone_under_the_lock`,
  `usage_import::tests::only_supported_jsonl_sources_plan`.
  Randomized: `usage_import::tests::plan_property::a_plan_saves_what_one_locked_scan_would`
  changes transcripts between plan and save (appends, half-written lines,
  rewrites, truncation, removal, another scan, an importer reset) and
  checks the store equals one fully locked scan. The default suite runs a
  few dozen cases; `BRIDGE_USAGE_PLAN_SECS=900` runs it for that many
  seconds.
- **Terminal queue reports.** Reported once, with the same forest entry,
  input and audit event, in queue order; nothing is announced twice. Tests:
  `worker_pool::tests` cases on `report_terminal_queue_outcomes` (unchanged)
  `worker_pool::tests::the_probe_agrees_with_the_locked_pass`, and
  `live_turn::retry_settlement_tests::the_terminal_queue_pass_reports_a_due_item_once_and_publishes`
  (the pass reports a due item once, publishes the change, and stays quiet
  when nothing is due).
- **Queued input delivery.** One delivery per row, never while a prompt
  mutation is pending, never mid-turn, never to an archived chat, never
  without a live adapter. Tests: `live_turn` queued input tests (unchanged)
  and `read_pool::equivalence::queued_input_and_terminal_queue_reads_agree`
  (idle, mid-turn, checkpointing, active turn, archived, unknown chat).
- **Memory jobs.** Extraction and consolidation claim the same run on the
  same resolved model, or cancel it without one. Tests (each with the pool
  on and off):
  `memory_extraction_live::tests::a_due_run_is_leased_on_the_memory_model_or_cancelled_without_one`,
  `memory_consolidation_live::tests::a_due_dream_is_leased_on_the_memory_model_or_cancelled_without_one`,
  `memory_consolidation_live::tests::taste_learning_waits_for_dreaming_and_a_memory_model`.
- **Chat settings.** `settings/resolve_chat_settings` answers the same,
  errors included. Tests: `chat_defaults::tests::*` (unchanged) and the
  equivalence case.

## Contention

The two timed tests are `#[ignore]`d like `send_latency::measure`: their
wall-clock bounds fail when the rest of the suite shares the CPU (a full
module run pushed the 5,000-record import from 0.17 s to 5 s). Run them alone:

```bash
cargo test --release --manifest-path src-tauri/Cargo.toml -p bridge-core --lib \
  send_latency::contention:: -- --ignored --nocapture --test-threads=1
```

- `live_turn::tests::send_latency::contention::moved_reads_never_take_the_writer`
  (default suite, untimed): resolving chat settings, the taste-learning due
  check, the terminal queue pass with nothing due and the queued-input drain
  with nothing queued record no `DbLock` hold at all.
- `live_turn::tests::send_latency::contention::send_path_p95_under_background_load`:
  a file-backed core with the pool on, background threads running the fixed
  holders in a loop (extraction and consolidation ticks, chat settings,
  terminal queue pass, queued-input sweep, usage import, usage overview and
  app state reads), while warm `prepare_turn` + `submit_input` pairs are
  timed, first with no load and then under it, with the pool on and then
  off. Asserts the load adds at most 40 ms to the warm send's p95 with the
  pool on and prints every number (`BRIDGE_CONTENTION`). The issue's 20 ms
  is reported, not asserted: the quiet send is mostly repository-stamp work
  outside the database, and three busy loops also compete for the CPU.
- `live_turn::tests::send_latency::contention::fixed_holders_hold_the_writer_briefly`:
  on the same seeded store, the writer hold of each fixed site recorded by
  `DbLock` stays under 20 ms, debug or release, and the moved reads take
  the writer not at all (`BRIDGE_FIXED_HOLDS`). The first import of a large
  history (5,000 records) is printed, not bounded: it is one transaction.
