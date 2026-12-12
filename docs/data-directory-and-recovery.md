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
| `bridge.db.damaged-<time>`, and the same for `bridge.db-wal`, `bridge.db-shm` and `bridge.db-journal` | A damaged database moved aside by recovery. The database and its side files always share one ending (with the same `-2` when one name was taken), so they belong together. Bridge never deletes these. |
| `bridge.db.backup-<time>.before-recovery-<time>`, `history-snapshots.before-recovery-<time>/` | The damaged database's migration backups and history snapshots, set aside by recovery so pruning never reaches them. Bridge never deletes or reads these. |
| `bridge.db.failed-recovery-<time>` and side files, `bridge.db.restore-copy.failed-recovery-<time>`, `history-snapshots.failed-recovery-<time>/` | What a recovery attempt that failed or was stopped had put in place, kept when the attempt was undone: the database it had opened (with its side files under the same ending), the copy of a snapshot it had made, and a snapshot folder the new database had started. Bridge never deletes these. |
| `bridge.db.recovering` | Present only while a recovery runs. If Bridge finds it at startup, a recovery was stopped before it finished; see below. |
| `owner.lock`, `desktop.lock` | Locks that keep a second owner or a second app copy out of the folder. |
| `bridged.sock`, `daemon.token`, `bridged.log` | The daemon's socket, the token clients use to connect to it, and its log. |
| `managed-runtimes/`, `build-caches/`, `process-ledger/` and other folders | Downloaded runtimes, build caches and process bookkeeping. Bridge can rebuild these. |

## History snapshots

Shortly after startup and every 15 minutes, Bridge exports a consistent copy of `bridge.db` into `history-snapshots/` as `bridge-history-<time>-<id>.sqlite`, next to a manifest with the same name ending in `.manifest.json`. It keeps the newest 4, then one per day for the 7 days before those, within 2 GiB. [Durable local history](local-history.md) has the details.

The snapshots sit on the same disk as the database. They protect against a damaged file, not against losing the Mac. To keep a backup, copy the folder to another device.

## Incognito chats

An incognito chat is a direct chat outside any project that Bridge keeps nothing of once it ends. Ending it, quitting Bridge or stopping the daemon erases every row it wrote in `bridge.db`, with SQLite's secure delete on so the freed pages are zeroed, then truncates `bridge.db-wal` and removes its scratch folder under `chats/`. If Bridge stops without ending it, the next start erases what is left before anything else reads the database. It is never indexed for search, never titled, never proposed for memory and never read by another chat, and history snapshots drop it before they are checksummed. Its token usage is still counted, without its words.

Claude, Codex, OpenCode and Pi run an incognito chat in their own keep-nothing mode (no saved session, an ephemeral thread, a deleted server session, `--no-session`). Other harnesses have none and may keep their own transcript.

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

1. Bridge writes `bridge.db.recovering`, a small record of the choice and of every rename it is about to make, and flushes it to disk.
2. For a restore, the snapshot is copied to a new hidden name beside the database (never over an existing file), flushed to disk and checked against its manifest's checksum. Nothing has moved yet.
3. The damaged database's migration backups are renamed to `bridge.db.backup-<time>.before-recovery-<time>`, a name the pruning does not touch.
4. `bridge.db-wal`, `bridge.db-shm` and `bridge.db-journal` are renamed to `<name>.damaged-<time>`.
5. For a restore, the checked copy and `bridge.db` swap names in one step, so there is never a moment without a `bridge.db`; the damaged database then gets its `bridge.db.damaged-<time>` name. For a fresh start, `bridge.db` is renamed to `bridge.db.damaged-<time>`.
6. `history-snapshots/` is renamed to `history-snapshots.before-recovery-<time>/`, before the new database is opened, so the new database's pruning never sees the older snapshots. The new database starts its own `history-snapshots/`.
7. Bridge opens the restored or new database as it does on every start (for a fresh start, this creates it).
8. `bridge.db.recovering` is removed.

No rename overwrites a file: a taken name gets a `-2`, `-3` suffix, and on macOS the rename itself refuses to replace anything.

If any step fails, recovery rolls back, and deletes nothing. A half-made or checked copy is kept as `bridge.db.restore-copy.failed-recovery-<time>`. Whatever the attempt left under the database's own names is kept as `bridge.db.failed-recovery-<time>`, its side files under the same ending. Every file that was moved goes back under its original name. Then `bridge.db.recovering` is removed, and the next start finds the damaged database again and asks again. If something cannot be put back, the error names it and where it is, and `bridge.db.recovering` stays.

### If recovery is stopped midway

A crash, a forced quit or a power cut can stop a recovery at any step. Because `bridge.db.recovering` is written before the first rename and removed only after the last step (or after a clean rollback), the next start always finds it. Bridge then treats the database as damaged and asks again, whatever is under `bridge.db` at that moment and even if nothing is: it never opens a half-made database and never creates an empty one in place of the damaged one. The dialog says that an earlier recovery stopped.

The record is checked before Bridge acts on it. Every name in it must be a plain file name inside the data folder: one of the database's own files (`bridge.db`, its side files, its migration backups or `history-snapshots`) moving to its own `.damaged-` or `.before-recovery-` name, and a restore copy named `.bridge.db.restoring-<time>`. A record that fails any check, or cannot be read, is left alone: nothing is moved, the dialog offers no snapshot from it, and the steps under "By hand" below apply.

Whichever choice the person then makes, Bridge first undoes the stopped attempt from what it finds on disk, and deletes nothing. It recognises the damaged database by its inode, its size and a checksum of its first 4 KiB, wherever the attempt left it, and swaps or renames it back to `bridge.db`. Whatever else is under the database's names is kept as `bridge.db.failed-recovery-<time>`, its side files under the same ending; a snapshot copy the attempt made is kept as `bridge.db.restore-copy.failed-recovery-<time>`; the side files, migration backups and snapshot folder go back under their names. Then the choice runs as usual. The dialog shown after the recovery, and the daemon log, list what the undo kept. If the undo cannot finish, `bridge.db.recovering` stays and the next start asks again.

The dialog offers the snapshot the recovery will really restore: after a stopped attempt that is the newest one in the snapshot folder the attempt had set aside (which the undo puts back), not one in a `history-snapshots/` the undo is about to set aside.

Bridge refuses to undo on its own in two cases, moves nothing, and says so:

- The damaged database is under none of the names the attempt gave it. The usual cause is a data folder copied, moved to another disk or restored from a backup since the recovery stopped: a copy gets new inodes. (The identity leaves out the disk's device number, so a disk that is only mounted again still matches.)
- The database at `bridge.db` is not the damaged one, opens, and it or its `bridge.db-wal` was changed more than a minute after the record was last written. A Bridge build too old to know the record may have used it since, so it may hold newer work. Recovery updates the record's time after each step that writes under the database's names, and every 10 seconds while the database opens and migrates, so its own writes never count, even when a recovery is stopped partway through a long migration.

In either case, follow "By hand" below and choose which database to keep.

To keep a recovery from being stopped in the first place, the daemon holds off a quit signal (SIGINT or SIGTERM) while it recovers and stops once recovery has finished or rolled back. The desktop app does not stop a recovering daemon at its startup deadline: it allows the recovery 30 minutes, and past that the window title and any request the window makes say that recovery is still running, and the app keeps waiting. When the daemon writes `bridged: database recovery finished` to its log, the normal 30-second startup deadline applies to the start that follows. When the app recovers in its own process, a quit during recovery waits until recovery has finished or rolled back, and is carried out then (also if the recovery panicked). That includes Quit from the app menu, Cmd-Q and the Dock, which on macOS end the app without asking first: the app waits at exit until recovery has ended.

The one-step swap needs macOS and a volume that supports it (APFS does). Elsewhere the damaged database is renamed aside and the copy renamed into place as two steps; between them there is no `bridge.db`, and `bridge.db.recovering` still makes the next start ask instead of creating an empty database.

Recovery only runs in the process that owns the data folder, and only when the database really is damaged. A database that opens, or one that is merely locked by another program, is left exactly as it is.

### With the daemon

`bridged` started on a damaged database exits with code 65 and a message naming the recovery flag. Start it once more with one of:

```sh
bridged --data-dir <folder> --recover-database restore-snapshot
bridged --data-dir <folder> --recover-database start-fresh
```

It recovers, prints `bridged: database recovery finished`, says where each file went (each file kept from undoing a stopped recovery on a line starting `bridged: kept from the recovery that had stopped:`), then serves as usual. The flag applies to that one start. The desktop app does exactly this when you choose in its dialog.

### By hand

You can also restore a snapshot yourself:

1. Quit Bridge, and stop `bridged` if you run it on its own.
2. Move `bridge.db`, `bridge.db-wal`, `bridge.db-shm` and `bridge.db-journal` out of the data folder. Keep them.
3. Pick a snapshot in `history-snapshots/` and check it against its manifest: `shasum -a 256 <snapshot>.sqlite` should print the `sha256` in `<snapshot>.manifest.json`.
4. Copy the snapshot to `bridge.db` in the data folder.
5. Start Bridge.

If `bridge.db.recovering` is in the folder, a recovery was stopped. Choosing in the dialog (or starting `bridged` with `--recover-database`) puts things back first. To do it by hand instead, or when Bridge refused to: first move whatever is at `bridge.db` (with its `-wal`, `-shm` and `-journal`, keeping them together) out of the data folder, and keep it; when Bridge refused because that database was used since, it is the one that may hold newer work, so decide which to keep before going on. The record lists every rename as `from` and `to` names; rename each `to` that still exists back to its `from`, put the file that is `bridge.db.damaged-<time>` or the hidden `.bridge.db.restoring-<time>` (whichever is the damaged database; the other is a copy of a snapshot, or after a stop during an undo, the attempt's database) back as `bridge.db`, then delete `bridge.db.recovering`.

After an earlier recovery, the snapshots from before it are in `history-snapshots.before-recovery-<time>/`. Bridge never prunes that folder and never looks in it when it restores, so restoring one of those is always done this way, by hand. When no snapshot in `history-snapshots/` can be restored but such a folder exists, the dialog names it.

## What recovery does not do

- It does not repair a damaged file or salvage rows from it.
- It does not run an integrity check on every start. It acts on the errors SQLite reports while opening the database and updating its schema: "file is not a database" and "database disk image is malformed". A "malformed database schema" error is not counted as damage: an older SQLite reports it for schema syntax a newer one wrote, and that file is fine. Nor is a damaged database next to a `bridge.db-journal` that SQLite needs to roll back: the check opens read-only and SQLite reports that as a read-only error, so Bridge shows its usual startup failure and moves nothing. Restore that case by hand. Damage that opening does not trip over is not caught at startup.
- It does not restore from Bridge Cloud. Cloud sync carries settings and taste rules, not history.
