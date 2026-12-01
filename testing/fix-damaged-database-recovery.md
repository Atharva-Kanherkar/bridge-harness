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
| C2 | Any other open failure: a locked or busy file, permission denied, an I/O error, a full disk, a schema newer than this build, a migration logic error. | Classified **other**. Today's message and behaviour, unchanged. |
| C3 | The normal open path. | Gains no new integrity check: classification reads the error the open already raised. |
| S1 | Looking up the newest restorable snapshot. | Newest first; a snapshot counts only when its file checksum matches its manifest, it opens read-only, its schema is one this build supports, and `PRAGMA integrity_check` says `ok`. A failing one is skipped and the next older one tried. The answer carries the snapshot's own date. No snapshot: none. |
| R1 | Recovery is requested. | It re-checks the database through the normal open path at that moment. A database that opens is left exactly where it is: nothing is moved, nothing is copied. A failure that is not damage is returned as is, with nothing moved. |
| R2 | Recovery on a damaged database. | `bridge.db`, `bridge.db-wal` and `bridge.db-shm` (those present) are renamed to `<name>.damaged-<UTC timestamp>` in the data directory, in the migration-backup timestamp style. A taken name gets a numbered suffix; nothing is overwritten and nothing is deleted. |
| R3 | A rename fails. | Recovery stops with the error. Files already renamed are put back. No snapshot is copied and no database is created. |
| R4 | Restore. | The snapshot is copied into place (the snapshot stays where it was), the copy's checksum is checked against the manifest, and the copy is opened through the normal open path so migrations run. With no restorable snapshot, restore is refused before anything is moved. |
| R5 | Start fresh. | After the move, the normal open path creates an empty database. |
| R6 | Ownership. | Recovery needs the data directory's ownership lease (`bridge_core::ownership`). A lease for another directory is refused before anything is touched. |
| D1 | `bridged` meets a damaged database. | It exits with a distinct exit code and a message that names `--recover-database`. It never restores or resets by itself. |
| D2 | `bridged --recover-database restore-snapshot|start-fresh`. | One start only: it recovers under its lease, then starts normally. Any other value is a usage error. |
| A1 | Desktop app, daemon or embedded host. | A damaged database shows a native dialog with Restore (naming the snapshot date and that everything after it is lost), Start fresh and Quit. With no restorable snapshot: Start fresh and Quit. Daemon mode recovers through a one-shot `bridged --recover-database`; embedded mode recovers in-process under the lease it already holds. Auto mode does not fall back to embedded on a damaged database. |

## Unit Tests (Rust, temporary directories only)

- `database_recovery`:
  - a truncated store, a file of random bytes, and a store with a valid header and overwritten interior pages are each classified damaged through `store::open` (C1);
  - an exclusively locked store and an unreadable (mode 000) store are classified other; so is a schema newer than this build (C2);
  - the newest snapshot that verifies is chosen; a newer one whose checksum does not match and a newer one that is itself damaged are skipped; the date returned is the chosen snapshot's own (S1);
  - an empty or missing snapshot directory gives none (S1);
  - after restore and after start fresh, the damaged file and its `-wal` and `-shm` side files exist under `.damaged-` names with their original bytes (the `-shm` index excepted: SQLite rebuilds it on every open attempt, the failed boot open included, and it holds no data of its own), the snapshot file is still in place, and the new store opens (R2, R4, R5);
  - a taken `.damaged-` name is never overwritten (R2);
  - a failing rename (injected on the second file) stops recovery, puts the first file back, and creates nothing (R3); a read-only data directory refuses the first rename and leaves the directory unchanged (R3);
  - restore with no restorable snapshot refuses and moves nothing (R4);
  - a recovery request on a healthy store moves nothing and keeps its rows (R1);
  - a recovery request with a lease for another directory is refused and moves nothing (R6).
- `runtime` / boot: a damaged `bridge.db` makes `BridgeCore::boot` fail with the damaged variant (C1).
- `bridged` `main`: `--recover-database` parses both values, rejects others and a missing value (D2).
- `bridged` lib: `StartupError::DatabaseDamaged` maps to the distinct exit code and its message names the flag; every other variant keeps exit code 1 (D1).
- Desktop `daemon_host`: a child that exits with the damaged code makes the launcher return its damaged error, not the generic one; the recovery flag is passed on the first spawn only (A1).

## Integration Tests

- `bridged/tests/daemon.rs`, through the existing helpers on a temporary data directory: `Daemon::start` on a damaged store fails with `StartupError::DatabaseDamaged`; starting again with restore-snapshot recovery serves from the restored snapshot, and the damaged file is still there under its new name with its original bytes (D1, D2).
- The real `bridged` binary on a temporary `--data-dir` with a damaged store exits with the damaged code and names the flag on stderr (D1).

## Not covered by automated tests

- The native dialog itself (A1) needs a running desktop app; it is a hand test, on a throwaway `BRIDGE_DATA_DIR` only.

```sh
cargo test --manifest-path src-tauri/Cargo.toml -p bridge-core --lib database_recovery::
cargo test --manifest-path src-tauri/Cargo.toml -p bridged
cargo test --manifest-path src-tauri/Cargo.toml -p bridge-deck --lib daemon_host::
```
