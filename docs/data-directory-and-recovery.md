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
| `bridge.db.damaged-<time>`, `bridge.db-wal.damaged-<time>`, `bridge.db-shm.damaged-<time>` | A damaged database moved aside by recovery. Bridge never deletes these. |
| `owner.lock`, `desktop.lock` | Locks that keep a second owner or a second app copy out of the folder. |
| `bridged.sock`, `daemon.token`, `bridged.log` | The daemon's socket, the token clients use to connect to it, and its log. |
| `managed-runtimes/`, `build-caches/`, `process-ledger/` and other folders | Downloaded runtimes, build caches and process bookkeeping. Bridge can rebuild these. |

## History snapshots

Shortly after startup and every 15 minutes, Bridge exports a consistent copy of `bridge.db` into `history-snapshots/` as `bridge-history-<time>-<id>.sqlite`, next to a manifest with the same name ending in `.manifest.json`. It keeps the newest 4, then one per day for the 7 days before those, within 2 GiB. [Durable local history](local-history.md) has the details.

The snapshots sit on the same disk as the database. They protect against a damaged file, not against losing the Mac. To keep a backup, copy the folder to another device.

## When the database is damaged

If `bridge.db` cannot be opened because the file is damaged, Bridge stops before it writes anything. It does not try to repair the file, and it never recovers on its own. A person chooses.

The desktop app asks with three choices:

- **Restore snapshot** puts the newest history snapshot that passes every check in place of the damaged file. The dialog shows that snapshot's date. Everything written after it is lost.
- **Start fresh** begins with an empty history.
- **Quit** changes nothing.

When no snapshot can be restored, the choices are Start fresh and Quit.

A snapshot counts as restorable only when its checksum matches its manifest, it opens read-only, and SQLite's integrity check passes. A snapshot that fails any of these is skipped and the next older one is tried. The snapshot itself stays in `history-snapshots/`: a copy is put in place.

Either choice first renames `bridge.db`, `bridge.db-wal` and `bridge.db-shm` to `bridge.db.damaged-<time>`, `bridge.db-wal.damaged-<time>` and `bridge.db-shm.damaged-<time>`. An existing file is never overwritten; a taken name gets a `-2`, `-3` suffix instead. If any rename fails, the files already moved are put back and nothing else happens. Bridge then opens the restored or new database as it does on every start.

Recovery only runs in the process that owns the data folder, and only when the database really is damaged. A database that opens, or one that is merely locked by another program, is left exactly as it is.

### With the daemon

`bridged` started on a damaged database exits with code 65 and a message naming the recovery flag. Start it once more with one of:

```sh
bridged --data-dir <folder> --recover-database restore-snapshot
bridged --data-dir <folder> --recover-database start-fresh
```

It recovers, then serves as usual. The flag applies to that one start. The desktop app does exactly this when you choose in its dialog.

### By hand

You can also restore a snapshot yourself:

1. Quit Bridge, and stop `bridged` if you run it on its own.
2. Move `bridge.db`, `bridge.db-wal` and `bridge.db-shm` out of the data folder. Keep them.
3. Pick a snapshot in `history-snapshots/` and check it against its manifest: `shasum -a 256 <snapshot>.sqlite` should print the `sha256` in `<snapshot>.manifest.json`.
4. Copy the snapshot to `bridge.db` in the data folder.
5. Start Bridge.

## What recovery does not do

- It does not repair a damaged file or salvage rows from it.
- It does not run an integrity check on every start. It acts on the errors SQLite reports while opening the database and updating its schema: "file is not a database" and "database disk image is malformed". Damage that opening does not trip over is not caught at startup.
- It does not restore from Bridge Cloud. Cloud sync carries settings and taste rules, not history.
