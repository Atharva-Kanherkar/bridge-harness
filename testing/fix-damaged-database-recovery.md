# fix/damaged-database-recovery: Test Contract

Locked before implementation. When `bridge.db` cannot be opened because it is
damaged, startup offers three choices instead of a lone Quit: restore the
newest good history snapshot, start fresh, or quit. Every other startup failure
keeps today's message. Nothing is deleted and nothing happens without a person
choosing it.

## Behaviour the tests pin

| # | Situation | Required behaviour |
| --- | --- | --- |
| C1 | Opening or migrating `bridge.db` fails with SQLite's "not a database" or "malformed" codes (`SQLITE_NOTADB`, `SQLITE_CORRUPT`). | Classified **damaged**. Boot returns a damaged-database error that both hosts can tell apart. |
| C2 | Any other open failure: a locked or busy file, permission denied, an I/O error, a full disk, a schema newer than this build, a "malformed database schema" error (an older SQLite meeting newer schema syntax), a migration logic error. | Classified **other**. Today's message and behaviour, unchanged. |
| C3 | The normal open path. | Gains no new integrity check: classification reads the error the open already raised. |
| S1 | Looking up the newest restorable snapshot. | Newest first; a snapshot counts only when its file checksum matches its manifest, it opens read-only, its schema is one this build supports, and `PRAGMA integrity_check` says `ok`. A failing one is skipped and the next older one tried. The answer carries the snapshot's own date. No snapshot: none. |
| R1 | Recovery is requested. | It re-checks the database through the normal open path at that moment. A database that opens is left exactly where it is: nothing is moved, nothing is copied. A failure that is not damage is returned as is, with nothing moved. |
| R2 | Recovery on a damaged database. | First the marker `bridge.db.recovering` (the choice, the timestamp, the damaged store's file identity and every planned rename) is written under a draft name, flushed and renamed into place. Then the old migration backups are renamed to `<name>.before-recovery-<UTC timestamp>`, and `bridge.db-wal`, `bridge.db-shm` and `bridge.db-journal` (those present), then `bridge.db`, to `<name>.damaged-<UTC timestamp>` in the data directory, in the migration-backup timestamp style. A taken name gets a numbered suffix; renames never replace a file (`renamex_np` with `RENAME_EXCL` on macOS); nothing is deleted. |
| R3 | Any step after the marker is written fails: the copy, the checksum, a rename, the swap, the open. | Recovery rolls back and returns the error. The partial copy is removed. Whatever the attempt left under the store's names (and any migration backup its open made) is kept under a `.failed-recovery-` name. Every moved file goes back under its original name, so the next start finds the damage and asks again. The marker is removed only after a clean rollback; if anything cannot be put back, the marker stays. |
| R4 | Restore. | The snapshot is copied to a pending name before anything is renamed (the snapshot stays where it was), flushed, its checksum checked against the manifest, and the directory flushed. Later the copy and `bridge.db` swap names in one step (`renamex_np` with `RENAME_SWAP` on macOS) and the damaged store goes on from the pending name to its `.damaged-` name, so `bridge.db` always exists; where the swap is not available, two renames. Then the store is opened through the normal open path so migrations run. With no restorable snapshot, restore is refused before anything is moved. |
| R7 | Recovery's snapshot folder. | `history-snapshots/` is renamed to `history-snapshots.before-recovery-<UTC timestamp>/` before the new store is opened, so the new store's snapshots and retention never push out the pre-damage ones, and a later restore lookup never reads it. The old migration backups stay under their `.before-recovery-` names, which retention does not prune. When no snapshot is restorable but such a folder exists, the prompt names it. |
| K1 | A stop at any point of a recovery (a kill, a crash, a power cut). | While the marker exists, boot (daemon and embedded) reports the store as damaged before opening anything, so the next start prompts and never opens a half-made store or creates an empty one. The recovery the person then chooses first undoes the stopped attempt from disk (it finds the damaged store by device and inode wherever it is, swaps or renames it back, keeps the attempt's files under `.failed-recovery-` names, puts every other rename back), removes the marker, then runs the choice. With the swap and the marker, a stop at any point leads to a prompt on the next start, never to a silent empty store. Without the swap (not macOS, or a volume without it) there is a moment with no `bridge.db`; the marker still makes the next start prompt. |
| K2 | Stops that can be held off. | `bridged` holds off SIGINT/SIGTERM while it recovers and stops once recovery has finished or rolled back. The desktop launcher never stops a child that carries a recovery choice at its startup deadline: after 30 minutes it logs that recovery is slow and keeps waiting for the child. In the embedded host, a quit during recovery is prevented and carried out once recovery ends. |
| R5 | Start fresh. | After the move, the normal open path creates an empty database. |
| R6 | Ownership. | Recovery needs the data directory's ownership lease (`bridge_core::ownership`). A lease for another directory is refused before anything is touched. |
| D1 | `bridged` meets a damaged database. | It exits with a distinct exit code and a message that names `--recover-database`. It never restores or resets by itself. |
| D2 | `bridged --recover-database restore-snapshot|start-fresh`. | One start only: it recovers under its lease, then starts normally. Any other value is a usage error. |
| A1 | Desktop app, daemon or embedded host. | A damaged database shows a native dialog with Quit (the first and so the default button), Restore (naming the snapshot date and that everything after it is lost) and Start fresh. With no restorable snapshot: Quit and Start fresh. Only a button's own label counts as a choice. The snapshot lookup runs off the main thread. A recovery choice the launcher did not use for a spawn is dropped on any successful attach. Daemon mode recovers through a one-shot `bridged --recover-database`; embedded mode recovers in-process under the lease it already holds. Auto mode does not fall back to embedded on a damaged database. |

## Unit Tests (Rust, temporary directories only)

- `database_recovery`:
  - a truncated store, a file of random bytes, and a store with a valid header and overwritten interior pages are each classified damaged through `store::open` (C1);
  - an exclusively locked store in WAL mode and an unreadable (mode 000) store are classified other; so are a schema newer than this build and schema syntax this SQLite cannot parse (C2);
  - the newest snapshot that verifies is chosen; a newer one whose checksum does not match, a newer one that is itself damaged and a newer one with a schema newer than this build are skipped; the date returned is the chosen snapshot's own (S1);
  - an empty or missing snapshot directory gives none (S1);
  - after restore and after start fresh, the damaged file and its `-wal` and `-shm` side files exist under `.damaged-` names with their original bytes (the `-shm` index excepted: SQLite rebuilds it on every open attempt, the failed boot open included, and it holds no data of its own), the snapshot file is still in place, and the new store opens (R2, R4, R5);
  - a taken `.damaged-` name is never overwritten, and the rename itself refuses to replace a file (R2);
  - a `-journal` file is moved aside with its bytes (R2); a hot journal beside a damaged store makes the read-only re-check fail with `SQLITE_READONLY_ROLLBACK`, which is other, so nothing moves (C2, R1);
  - side files move before the store: at every rename `bridge.db` is still in place for a fresh start (R2); after a restore the damaged store, the same file by inode, is at its `.damaged-` name and the snapshot folder was set aside before the open (R4, R7);
  - a stop (the recovery abandoned on the spot, as a kill leaves it) at each step, for restore and start fresh, with the swap and with the two-rename fallback: the marker stays, the boot check reports damage, the prompt still finds the snapshot, and the recovery then chosen ends with the right store, the damaged files and old backups under their names with their bytes, the snapshot folder set aside whole, and no marker or pending copy left (K1);
  - `BridgeCore::boot` with the marker present and no `bridge.db`, and with the marker and a new but unconfirmed store, fails with the damaged variant and changes nothing in the directory (K1);
  - a failure while rolling back (a put-back rename refused) keeps the marker and reports the damage again; the next recovery finishes the undo and recovers (R3, K1);
  - on macOS, the swap exchanges two files in one step (R4);
  - a failing rename (injected on the second file) stops recovery, puts the first file back, and creates nothing (R3); a read-only data directory refuses the first rename and leaves the directory unchanged (R3);
  - a failure injected at each step (copy, checksum mismatch, setting backups aside, moving side files, placing the store, between the swap and the rename, setting the snapshot folder aside, open; restore and start fresh; with the swap and with the fallback) rolls back: the damaged files and the old backups are back under their names with their bytes, no pending copy or marker is left, the snapshot folder is unchanged, and the store is classified damaged again (R3);
  - after a restore, the old migration backups and the snapshot folder are under `.before-recovery-` names with their contents, survive the next open's retention, and are not seen by a restore lookup (R7);
  - restore with no restorable snapshot refuses and moves nothing (R4);
  - a recovery request on a healthy store moves nothing and keeps its rows (R1);
  - a recovery request with a lease for another directory is refused and moves nothing (R6).
- `runtime` / boot: a damaged `bridge.db` makes `BridgeCore::boot` fail with the damaged variant (C1).
- `bridged` `main`: `--recover-database` parses both values, rejects others and a missing value (D2). With stop signals held off, a SIGTERM sets the flag and the process keeps running (K2).
- `bridged` lib: `StartupError::DatabaseDamaged` maps to the distinct exit code and its message names the flag; every other variant keeps exit code 1 (D1).
- Desktop `daemon_host`: a child that exits with the damaged code makes the launcher return its damaged error, not the generic one; the recovery flag is passed on the first spawn only; attaching to a running daemon drops a pending choice; a recovering child that runs past its deadline is left to finish and its own exit is reported (A1, K2).
- Desktop `recovery_prompt`: Quit is the first button in both variants; only labels map to choices, and positional answers quit; the message says when an earlier recovery stopped and names a kept snapshot folder (A1, K1, R7); a quit during an embedded recovery is held off and carried out after it, and a panic does not leave quitting blocked (K2).

## Integration Tests

- `bridged/tests/daemon.rs`, through the existing helpers on a temporary data directory: `Daemon::start` on a damaged store fails with `StartupError::DatabaseDamaged`; starting again with restore-snapshot recovery serves from the restored snapshot (the seeded harness setting comes back over `config/get_config_state`), and the damaged file is still there under its new name with its original bytes (D1, D2).
- The real `bridged` binary on a temporary `--data-dir` with a damaged store exits with the damaged code and names the flag on stderr (D1).

## Not covered by automated tests

- The native dialog itself (A1) needs a running desktop app; it is a hand test, on a throwaway `BRIDGE_DATA_DIR` only. Which button is the default rests on the dialog plugin's and `rfd`'s button order, read from their sources, not observed on screen.
- A real SIGKILL or power cut is not produced by a test; the tests abandon the recovery at each step instead, which leaves the directory as a kill there would (K1). Whether the volume honours the flushes is not tested.
- The embedded host's quit guard is unit-tested; the `RunEvent::ExitRequested` wiring needs a running desktop app.

```sh
cargo test --manifest-path src-tauri/Cargo.toml -p bridge-core --lib database_recovery::
cargo test --manifest-path src-tauri/Cargo.toml -p bridged
cargo test --manifest-path src-tauri/Cargo.toml -p bridge-deck --lib daemon_host::
cargo test --manifest-path src-tauri/Cargo.toml -p bridge-deck --lib recovery_prompt::
```
