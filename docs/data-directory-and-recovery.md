# Data directory and recovery

Everything Bridge keeps about your work lives in one folder on your Mac. This page says what is in it, where the history snapshots are, and what to do when the database is damaged.

## Where it is

The desktop app uses `~/Library/Application Support/dev.bridge.deck`. Setting `BRIDGE_DATA_DIR` to an absolute path points the app at another folder instead, and `bridged --data-dir <folder>` does the same for the daemon. One process owns a data folder at a time: the daemon or the app's in-process host, never both.

## What is in it

| Path | What it holds |
| --- | --- |
| `bridge.db` (with `bridge.db-wal` and `bridge.db-shm` while open) | Sessions, conversation history, workers, approvals, usage, notes and settings. See [Durable local history](local-history.md). |
| `bridge-telemetry.db` | Provider telemetry spans, kept for 14 days. Separate so it can never hold up `bridge.db`. |
| `history-snapshots/` | Verified copies of `bridge.db`, each with a `.manifest.json` holding its creation time and SHA-256 checksum. |
| `bridge.db.backup-<time>` | The copy taken just before a schema migration. Old ones are pruned automatically. |
| `bridge.db.damaged-<time>`, and the same for `bridge.db-wal`, `bridge.db-shm` and `bridge.db-journal` | A damaged database moved aside by recovery. Bridge never deletes these. |
| `bridge.db.backup-<time>.before-recovery-<time>`, `history-snapshots.before-recovery-<time>/` | The damaged database's migration backups and history snapshots, set aside by recovery so pruning never reaches them. Bridge never deletes or reads these. |
| `bridge.db.failed-recovery-<time>` and side files | What a recovery attempt that failed had put in place, kept when the attempt was rolled back. |
| `owner.lock`, `desktop.lock` | Locks that keep a second owner or a second app copy out of the folder. |
| `bridged.sock`, `daemon.token`, `bridged.log` | The daemon's socket, the token clients use to connect to it, and its log. |
| `managed-runtimes/`, `build-caches/`, `process-ledger/` and other folders | Downloaded runtimes, build caches and process bookkeeping. Bridge can rebuild these. |

## History snapshots

Shortly after startup and every 15 minutes, Bridge exports a consistent copy of `bridge.db` into `history-snapshots/` as `bridge-history-<time>-<id>.sqlite`, next to a manifest with the same name ending in `.manifest.json`. It keeps the newest 4, then one per day for the 7 days before those, within 2 GiB. [Durable local history](local-history.md) has the details.

The snapshots sit on the same disk as the database. They protect against a damaged file, not against losing the Mac. To keep a backup, copy the folder to another device.

## When the database is damaged

If `bridge.db` cannot be opened because the file is damaged, Bridge stops starting. It does not try to repair the file, and it never recovers on its own. A person chooses.

The failed open is the same open Bridge runs on every start, so it can already have touched the folder before it stopped: SQLite may rebuild `bridge.db-shm` or checkpoint `bridge.db-wal` into the database, and the routine pruning of old migration backups may have run. Nothing is moved aside until a person chooses.

The desktop app asks with three choices:

- **Quit** changes nothing. It is the default button, so Return quits.
- **Restore snapshot** puts the newest history snapshot that passes every check in place of the damaged file. The dialog shows that snapshot's date. Everything written after it is lost.
- **Start fresh** begins with an empty history.

When no snapshot can be restored, the choices are Quit and Start fresh.

A snapshot counts as restorable only when its checksum matches its manifest, it opens read-only, its schema version is one this build of Bridge supports, and SQLite's integrity check passes. A snapshot that fails any of these is skipped and the next older one is tried. The snapshot itself stays where it is: a copy is put in place.

Either choice goes in this order:

1. The damaged database's migration backups are renamed to `bridge.db.backup-<time>.before-recovery-<time>`, a name the pruning does not touch.
2. `bridge.db-wal`, `bridge.db-shm` and `bridge.db-journal` are renamed to `<name>.damaged-<time>`, and `bridge.db` last. If Bridge is stopped between two renames, `bridge.db` is still in place and still damaged, so the next start asks again.
3. For a restore, the snapshot is copied to a hidden name beside the database, flushed to disk, checked against its manifest's checksum, and renamed to `bridge.db`.
4. Bridge opens the restored or new database as it does on every start.
5. `history-snapshots/` is renamed to `history-snapshots.before-recovery-<time>/`. The new database starts its own `history-snapshots/`, so its snapshots never push the older ones out of the newest-4 window.

No rename overwrites a file: a taken name gets a `-2`, `-3` suffix, and on macOS the rename itself refuses to replace anything.

If any step fails, recovery rolls back. A half-made copy is removed. Whatever the attempt left under the database's own names is kept as `bridge.db.failed-recovery-<time>` (and the same for its side files). Every file that was moved goes back under its original name, `bridge.db` first. The next start then finds the damaged database again and asks again. If something cannot be put back, the error names it and where it is.

The daemon holds off a quit signal (SIGINT or SIGTERM) while it recovers, and stops once recovery has finished or rolled back. The desktop app waits up to 30 minutes for a recovering daemon instead of its usual 30 seconds.

Recovery only runs in the process that owns the data folder, and only when the database really is damaged. A database that opens, or one that is merely locked by another program, is left exactly as it is.

### With the daemon

`bridged` started on a damaged database exits with code 65 and a message naming the recovery flag. Start it once more with one of:

```sh
bridged --data-dir <folder> --recover-database restore-snapshot
bridged --data-dir <folder> --recover-database start-fresh
```

It recovers, then serves as usual, and prints where each file went. The flag applies to that one start. The desktop app does exactly this when you choose in its dialog.

### By hand

You can also restore a snapshot yourself:

1. Quit Bridge, and stop `bridged` if you run it on its own.
2. Move `bridge.db`, `bridge.db-wal`, `bridge.db-shm` and `bridge.db-journal` out of the data folder. Keep them.
3. Pick a snapshot in `history-snapshots/` and check it against its manifest: `shasum -a 256 <snapshot>.sqlite` should print the `sha256` in `<snapshot>.manifest.json`.
4. Copy the snapshot to `bridge.db` in the data folder.
5. Start Bridge.

After an earlier recovery, the snapshots from before it are in `history-snapshots.before-recovery-<time>/`. Bridge never prunes that folder and never looks in it when it restores, so restoring one of those is always done this way, by hand.

## What recovery does not do

- It does not repair a damaged file or salvage rows from it.
- It does not run an integrity check on every start. It acts on the errors SQLite reports while opening the database and updating its schema: "file is not a database" and "database disk image is malformed". A "malformed database schema" error is not counted as damage: an older SQLite reports it for schema syntax a newer one wrote, and that file is fine. Nor is a damaged database next to a `bridge.db-journal` that SQLite needs to roll back: the check opens read-only and SQLite reports that as a read-only error, so Bridge shows its usual startup failure and moves nothing. Restore that case by hand. Damage that opening does not trip over is not caught at startup.
- It does not restore from Bridge Cloud. Cloud sync carries settings and taste rules, not history.
