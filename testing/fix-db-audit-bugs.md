# fix-db-audit-bugs: test contract

Fixes four bugs from a live `bridge.db` audit: #1643 (the usage scan holds the
main database lock for seconds), #1644 (the telemetry database never gives
pruned space back), #1645 (storage leftovers) and #1647 (outbox rows nothing
reads). Epic #1648. Locked before implementation.

## Functional behavior

### #1643: usage scan lock hold

- `usage_history::scan_history` runs one scan at a time across the process.
  A second caller waits for the first instead of planning against cursors
  the first is about to move.
- Before planning a source, a short locked step brings its source row up to
  date (insert or refresh, and the wipe when `importer_version` is old). The
  plan is then made against the wiped state, so a version bump does not
  throw the plan away.
- OpenCode and Antigravity are planned like Claude and Codex: the stored
  cursor is read on a read connection, and the history file or conversation
  files are read and parsed with no lock held. Under the lock the stored
  cursor is checked against the one the plan read. If it moved, the source
  is parsed under the lock as before (the fallback).
- The planned records are written in chunks of at most
  `usage_history::WRITE_CHUNK` records, each chunk in its own transaction
  under its own lock acquisition. Cursors, dropped cursors and
  `finish_source` are written in the last transaction, after every record,
  so a cursor never moves past a record that was not saved. A crash between
  chunks re-reads those records on the next pass, and the unique key ignores
  (JSONL) or replaces (OpenCode, Antigravity) them.
- `records_imported`, `records_skipped` and the coverage state reported for
  a planned, chunked scan equal those of a single-transaction scan of the
  same data.
- A migration adds an index on `agent_usage_observations(source_id,
  occurred_at)`, so `finish_source` reads the coverage bounds with index
  seeks rather than reading every observation of the source.
- With the read pool off (`BRIDGE_READ_POOL=off`), every source is parsed
  under the lock as before. That is the documented escape hatch.

### #1644: telemetry space

- A new `bridge-telemetry.db` is created with `auto_vacuum = INCREMENTAL` (2).
- An existing file with `auto_vacuum = NONE` (0) is converted once on the
  maintenance thread (`PRAGMA auto_vacuum=INCREMENTAL; VACUUM;`), never on
  the boot path, and keeps every span.
- After each prune pass, `PRAGMA incremental_vacuum(N)` runs in steps of at
  most N pages per lock until the free list is empty, sleeping between steps.
- `bridge.db` is not touched by any of this.

### #1645: storage leftovers

- A sweep removes `chats/<uuid>` folders that are empty and whose session is
  a hidden run kind (`briefing`, `suggestion`, `extraction`,
  `outcome_evaluation`, `consolidation`, `connector`, `chat_search`) with a
  settled status (`idle`, `ended`, `failed`, `stopped`, `completed`,
  `interrupted`, `cancelled`) and an `ended_at`. Every settled hidden run in
  the audited database has one; a live warm suggestion session has none.
- The sweep never removes: a non-empty folder (it uses `remove_dir`, which
  refuses one), a folder of any other session kind (`direct`, `orchestrator`,
  `imported`, `harness_subagent`, `workflow`, ...), a folder of a session
  still `working` or `starting`, a folder whose name is not a UUID
  (`warm-*`, the connector runs folder), or a folder with no session row.
- `connector` sessions that are settled and have no history entries are
  deleted in batches, with their `session_heads` rows. A session that any
  other table still references by foreign key is kept.
- The sweep and the connector purge run on the 30-minute maintenance thread,
  with the database locked only for short batched queries.
- The `.pending-journal` files are left by a backup that was interrupted
  (the process killed during `VACUUM INTO`): a killed `VACUUM INTO` leaves
  a 1024-byte `<target>-journal`, the same as the files found. The
  retention prune already removes the `.pending` copy but not its journal.
  A backup that completes leaves none.
- `prune_migration_backups` removes `bridge.db.backup-<stamp>.pending-journal`
  files whose stamp matches Bridge's backup timestamp format. Other files,
  including the live database's own journal, are left alone.
  `store::backup_database` also removes the journal when the copy fails.
- Orphan rows in `imported_record_provenance` are NOT removed. The import
  purge keeps provenance on purpose as the audit of what was imported
  (`import_placement` tests assert it). That is a design decision for #1645,
  not part of this fix.

### #1647: outbox rows nobody reads

- Reserving a worker writes no `durable_outbox` row with
  `destination='integration'`.
- A migration deletes existing `integration` / `worker.spawned` rows.
  `parent` / `worker.result` rows are untouched.

## Unit tests

### usage (`usage_history`, `usage_import`)
- `a_planned_opencode_scan_never_reads_the_history_under_the_lock`: plan an
  OpenCode source, delete its database file, then run the locked phase. The
  planned records are imported and nothing is parsed under the lock.
- `a_planned_antigravity_scan_never_reads_conversations_under_the_lock`: the
  same, removing the conversation files after planning.
- `a_moved_opencode_cursor_falls_back_to_parsing_under_the_lock`: the stored
  cursor changes between plan and write; the result is still correct.
- `scan_history_writes_a_large_batch_in_chunks`: more than `WRITE_CHUNK`
  records arrive in several locked writes, and every record and cursor is
  saved.
- `chunked_and_single_writes_report_the_same_counts`
- `a_crash_between_chunks_loses_and_duplicates_nothing`: records of the
  first chunks are saved, the cursor is not; the next scan imports each
  record exactly once.
- `an_importer_version_bump_keeps_the_plan`: an outdated source row is wiped
  before planning, and the scan imports with nothing parsed under the lock.
- `overlapping_scans_never_parse_under_the_lock`: two threads call
  `scan_history` at once; the "parsed under the lock" counter stays 0 and
  every record is imported once.
- `coverage_bounds_use_the_source_time_index`: the migration's index exists
  and `EXPLAIN QUERY PLAN` for the coverage bounds uses it.
- Existing `usage_import`, `usage_history`, `usage_overview` and
  `send_latency::contention` tests stay green.

### telemetry (`store`, `live_turn`)
- `a_new_telemetry_database_is_incremental_vacuum`
- `an_old_telemetry_database_is_converted_and_keeps_its_spans`
- `pruning_gives_the_space_back`: insert spans, prune them all, run the
  vacuum step. `freelist_count` is 0 and the file is smaller.

### storage (`store`, sweep module)
- `the_sweep_removes_empty_folders_of_settled_hidden_runs`
- `the_sweep_keeps_non_empty_running_unknown_and_chat_folders`: one fixture
  covering each "never removes" case above.
- `retired_connector_sessions_without_history_are_removed`: also keeps a
  connector session with entries, one still `working`, and one referenced
  by another table.
- `a_migration_backup_leaves_no_journal_beside_it`: a regression guard (a
  completed backup already leaves none; it passes without the fix).
- `the_backup_prune_removes_stray_journals_only`: fails without the fix.

### outbox (`live_turn`, `store`)
- `reserving_a_worker_writes_no_integration_outbox_row`
- `the_migration_drops_integration_rows_and_keeps_parent_rows`

## Integration / functional tests

- Every migration test in `store` (fresh open, upgrade from each older
  version, the migration backup) passes with the two new migrations.
- `cargo test -p bridge-protocol` (protocol drift): no wire change is
  expected, and it must stay green.

## Smoke tests

- `cargo test --workspace` and `bun run test` green (known machine-only
  failures listed in the PR with evidence).
- `bun run build` and `bun run lint` green.

## E2E tests

N/A: no UI, wire or user flow changes. The behavior is background
maintenance and lock timing, covered by unit tests and the probe below.

## Manual tests (probe, not committed)

- Lock-hold probe against a copy of the live usage tables and the real
  provider files: before and after, record the longest single hold of the
  main lock per source, steady state and first import. Expected after: no
  hold over 250 ms in steady state, and none over about 250 ms per chunk on
  first import.
- `sqlite3` checks on a scratch data dir after one maintenance pass:
  `pragma auto_vacuum` is 2 on telemetry, no empty hidden-run folders, no
  `.pending-journal`, no `integration` outbox rows.
