//! What happens when `bridge.db` is damaged.
//!
//! Opening (or migrating) the store can fail because the file is not a
//! database or is malformed. That failure is classified here as *damaged*;
//! every other failure (a locked file, no permission, a full disk, a schema
//! newer than this build, a migration logic error) is *other* and keeps the
//! hosts' existing behaviour. The open path gains no integrity check of its
//! own: classification only reads the error opening already raised.
//!
//! For a damaged store a person may choose to restore the newest history
//! snapshot that verifies, or to start fresh. Either way the damaged file and
//! its `-wal` and `-shm` side files are first renamed to
//! `<name>.damaged-<UTC timestamp>` in the data directory. Nothing is deleted
//! and nothing runs on its own: a host calls [`recover`] only for a choice a
//! person made, and only while it holds the data directory's ownership lease.
//! See `docs/data-directory-and-recovery.md`.

use crate::ownership::DataDirLease;
use crate::{store, BridgeError};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};

/// The store's file name inside a data directory.
pub const DATABASE_FILE: &str = "bridge.db";

/// Where history snapshots live inside a data directory.
pub const SNAPSHOT_DIR: &str = "history-snapshots";

/// The `bridged` flag that recovers a damaged store for one start.
pub const RECOVERY_FLAG: &str = "--recover-database";

/// `bridged`'s exit code for "the store is damaged; start me with
/// `--recover-database`". `EX_DATAERR` from `sysexits.h`: distinct from the
/// generic failure (1) and the usage error (2), so the desktop app can tell a
/// damaged store from every other way its daemon can die during startup.
pub const DAMAGED_DATABASE_EXIT_CODE: u8 = 65;

/// How an open or migration failure is classified.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenFailure {
    /// The file is not a database or is malformed (`SQLITE_NOTADB`,
    /// `SQLITE_CORRUPT`). Recovery may be offered.
    Damaged,
    /// Anything else. Today's message and behaviour.
    Other,
}

/// Classify an error returned by `store::open` (or by boot, which marks it).
pub fn classify(error: &BridgeError) -> OpenFailure {
    match error {
        BridgeError::DatabaseDamaged(_) => OpenFailure::Damaged,
        BridgeError::Db(error) if is_damage_code(error) => OpenFailure::Damaged,
        _ => OpenFailure::Other,
    }
}

/// The only SQLite result codes that count as damage.
fn is_damage_code(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt)
    )
}

/// Turn a damage error from `store::open` into `BridgeError::DatabaseDamaged`
/// and leave every other error untouched. Boot applies it to the store open
/// only, so damage a later query trips over is never mistaken for an open
/// failure that recovery could act on.
pub fn mark_damage(error: BridgeError) -> BridgeError {
    match error {
        BridgeError::Db(error) if is_damage_code(&error) => BridgeError::DatabaseDamaged(error),
        other => other,
    }
}

/// What a person chose for a damaged store.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryChoice {
    /// Put the newest history snapshot that verifies in its place.
    RestoreSnapshot,
    /// Let the normal open path create an empty store.
    StartFresh,
}

impl RecoveryChoice {
    /// The `--recover-database` value.
    pub fn as_str(self) -> &'static str {
        match self {
            RecoveryChoice::RestoreSnapshot => "restore-snapshot",
            RecoveryChoice::StartFresh => "start-fresh",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "restore-snapshot" => Some(RecoveryChoice::RestoreSnapshot),
            "start-fresh" => Some(RecoveryChoice::StartFresh),
            _ => None,
        }
    }
}

/// A history snapshot that passed every check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestorableSnapshot {
    pub database_path: PathBuf,
    pub manifest_path: PathBuf,
    /// The snapshot's own creation time from its manifest (RFC 3339, UTC).
    /// Everything written after it is lost by a restore.
    pub created_at: String,
    sha256: String,
}

/// The newest snapshot in `snapshot_dir` whose checksum matches its manifest,
/// that opens read-only, whose schema this build supports, and that passes
/// `PRAGMA integrity_check`. A snapshot failing any check is skipped and the
/// next older one tried. Read-only: nothing in the directory is written.
pub fn newest_restorable_snapshot(snapshot_dir: &Path) -> Option<RestorableSnapshot> {
    let mut pairs = store::valid_snapshot_pairs(snapshot_dir);
    // The file name embeds the UTC timestamp, so name order is time order.
    pairs.sort_by(|left, right| right.database_file.cmp(&left.database_file));
    pairs.into_iter().find_map(|pair| {
        let manifest: store::HistorySnapshotManifest =
            serde_json::from_slice(&std::fs::read(&pair.manifest_path).ok()?).ok()?;
        if !store::verify_history_snapshot(&pair.database_path, &pair.manifest_path).ok()? {
            return None;
        }
        if !snapshot_is_sound(&pair.database_path) {
            return None;
        }
        Some(RestorableSnapshot {
            database_path: pair.database_path,
            manifest_path: pair.manifest_path,
            created_at: pair.created_at,
            sha256: manifest.sha256,
        })
    })
}

/// Read-only open, a supported schema, and a clean integrity check. The file
/// is opened `immutable` so checking it never creates `-wal` or `-shm` files
/// next to a snapshot; its checksum was verified just before.
fn snapshot_is_sound(path: &Path) -> bool {
    let Ok(connection) = Connection::open_with_flags(
        immutable_uri(path),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return false;
    };
    if store::supported_schema_version(&connection).is_err() {
        return false;
    }
    let Ok(mut statement) = connection.prepare("PRAGMA integrity_check") else {
        return false;
    };
    let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(0)) else {
        return false;
    };
    let rows: Result<Vec<String>, _> = rows.collect();
    matches!(rows.as_deref(), Ok([only]) if only == "ok")
}

fn immutable_uri(path: &Path) -> String {
    let mut uri = String::from("file:");
    for byte in path.as_os_str().as_encoded_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                uri.push(*byte as char)
            }
            other => uri.push_str(&format!("%{other:02X}")),
        }
    }
    uri.push_str("?immutable=1");
    uri
}

/// What [`recover`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecoveryOutcome {
    /// The store opened when recovery re-checked it, so nothing was moved.
    NotDamaged,
    /// The damaged files were moved aside and a store is in place.
    Recovered {
        /// Where each damaged file now lives.
        moved_aside: Vec<PathBuf>,
        /// The snapshot restored, for a restore.
        restored: Option<RestorableSnapshot>,
    },
}

/// Recover a damaged store in `data_dir` with a person's `choice`.
///
/// Refused unless `lease` is this process's lease on `data_dir`. Re-checks
/// the store through the normal open path first: a store that opens is left
/// exactly where it is, and a failure that is not damage is returned with
/// nothing moved. Then the damaged files are moved aside (a failed rename puts
/// back what was already moved and stops), and the snapshot is copied in or
/// the open path creates an empty store.
pub fn recover(
    data_dir: &Path,
    lease: &DataDirLease,
    choice: RecoveryChoice,
) -> Result<RecoveryOutcome, BridgeError> {
    recover_with(data_dir, lease, choice, &|from, to| std::fs::rename(from, to))
}

type Rename<'a> = &'a dyn Fn(&Path, &Path) -> std::io::Result<()>;

fn recover_with(
    data_dir: &Path,
    lease: &DataDirLease,
    choice: RecoveryChoice,
    rename: Rename<'_>,
) -> Result<RecoveryOutcome, BridgeError> {
    require_lease(data_dir, lease)?;
    let database = data_dir.join(DATABASE_FILE);
    // Re-check now, through the same path a start takes. A store that opens
    // is healthy as far as recovery is concerned.
    if !database.try_exists()? {
        return Ok(RecoveryOutcome::NotDamaged);
    }
    match store::open(&database) {
        Ok(connection) => {
            drop(connection);
            return Ok(RecoveryOutcome::NotDamaged);
        }
        Err(error) if classify(&error) == OpenFailure::Damaged => {}
        Err(error) => return Err(error),
    }
    // Found before anything moves: a restore with nothing to restore must
    // leave the directory as it was.
    let snapshot = match choice {
        RecoveryChoice::RestoreSnapshot => Some(
            newest_restorable_snapshot(&data_dir.join(SNAPSHOT_DIR)).ok_or_else(|| {
                BridgeError::Invalid(
                    "No history snapshot passed its checks, so there is nothing to restore. \
                     Nothing was moved."
                        .into(),
                )
            })?,
        ),
        RecoveryChoice::StartFresh => None,
    };
    let moved_aside = move_aside(data_dir, rename)?;
    if let Some(snapshot) = &snapshot {
        copy_into_place(snapshot, &database)?;
    }
    // The normal open path: migrations run on a restored store, and a fresh
    // one is created when nothing is there.
    drop(store::open(&database)?);
    Ok(RecoveryOutcome::Recovered {
        moved_aside: moved_aside.into_iter().map(|(_, to)| to).collect(),
        restored: snapshot,
    })
}

fn require_lease(data_dir: &Path, lease: &DataDirLease) -> Result<(), BridgeError> {
    let same_directory = |left: &Path, right: &Path| match (left.canonicalize(), right.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => left == right,
    };
    let held_here = DataDirLease::current_holder(data_dir)
        .is_some_and(|holder| holder.pid == std::process::id());
    if !same_directory(lease.data_dir(), data_dir) || !held_here {
        return Err(BridgeError::Invalid(format!(
            "Recovery needs this process to own the data directory {}. Nothing was moved.",
            data_dir.display()
        )));
    }
    Ok(())
}

/// Rename the store and its side files to `<name>.damaged-<timestamp>`,
/// store first. Returns `(from, to)` per moved file. On a failed rename the
/// files already moved are put back and the error is returned.
fn move_aside(data_dir: &Path, rename: Rename<'_>) -> Result<Vec<(PathBuf, PathBuf)>, BridgeError> {
    let stamp = Utc::now().format(store::MIGRATION_BACKUP_TIMESTAMP_FORMAT).to_string();
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for suffix in ["", "-wal", "-shm"] {
        let name = format!("{DATABASE_FILE}{suffix}");
        let from = data_dir.join(&name);
        if std::fs::symlink_metadata(&from).is_err() {
            continue;
        }
        let result = free_name(data_dir, &format!("{name}.damaged-{stamp}")).and_then(|to| {
            rename(&from, &to)?;
            Ok(to)
        });
        match result {
            Ok(to) => moved.push((from, to)),
            Err(error) => {
                let mut message = format!(
                    "Could not move {} aside: {error}. Recovery stopped; no snapshot was copied and \
                     no database was created.",
                    from.display()
                );
                for (original, aside) in moved.iter().rev() {
                    if let Err(undo) = std::fs::rename(aside, original) {
                        message.push_str(&format!(
                            " {} also could not be put back from {}: {undo}.",
                            original.display(),
                            aside.display()
                        ));
                    }
                }
                return Err(BridgeError::Invalid(message));
            }
        }
    }
    Ok(moved)
}

/// `base` in `data_dir`, or `base` with `-2`, `-3`, ... when that is taken.
/// The directory is held under the ownership lease, so no other Bridge
/// process creates names in it between this check and the rename.
fn free_name(data_dir: &Path, base: &str) -> std::io::Result<PathBuf> {
    for attempt in 1..=1000_u32 {
        let candidate = if attempt == 1 {
            data_dir.join(base)
        } else {
            data_dir.join(format!("{base}-{attempt}"))
        };
        if std::fs::symlink_metadata(&candidate).is_err() {
            return Ok(candidate);
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "every moved-aside name is taken",
    ))
}

/// Copy the snapshot to a pending name beside the store, check the copy
/// against the manifest, then rename it into place. The snapshot itself stays
/// where it is.
fn copy_into_place(snapshot: &RestorableSnapshot, database: &Path) -> Result<(), BridgeError> {
    let stamp = Utc::now().format(store::MIGRATION_BACKUP_TIMESTAMP_FORMAT).to_string();
    let directory = database.parent().unwrap_or_else(|| Path::new("."));
    let pending = free_name(directory, &format!(".{DATABASE_FILE}.restoring-{stamp}"))?;
    std::fs::copy(&snapshot.database_path, &pending)?;
    let copied = store::hash_file_streaming(&pending)?;
    if copied != snapshot.sha256 {
        // Only the copy this function just made is removed; the snapshot and
        // the damaged files are untouched.
        let leftover = match std::fs::remove_file(&pending) {
            Ok(()) => String::new(),
            Err(error) => format!(" The copy is left at {}: {error}.", pending.display()),
        };
        return Err(BridgeError::Invalid(format!(
            "The copy of {} did not match its checksum. Nothing was restored.{leftover}",
            snapshot.database_path.display()
        )));
    }
    if std::fs::symlink_metadata(database).is_ok() {
        return Err(BridgeError::Invalid(format!(
            "{} appeared while restoring; the restored copy is at {}.",
            database.display(),
            pending.display()
        )));
    }
    std::fs::rename(&pending, database)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ownership::OwnerKind;
    use rusqlite::params;
    use std::os::unix::fs::PermissionsExt;

    /// A real store with a few hundred rows, so its tables span many pages.
    fn healthy_store(data_dir: &Path) -> PathBuf {
        let path = data_dir.join(DATABASE_FILE);
        let connection = store::open(&path).unwrap();
        connection
            .execute_batch("CREATE TABLE IF NOT EXISTS recovery_probe(id INTEGER PRIMARY KEY, body TEXT NOT NULL);")
            .unwrap();
        for index in 0..400 {
            connection
                .execute(
                    "INSERT INTO recovery_probe(body) VALUES(?1)",
                    params![format!("row {index} {}", "x".repeat(200))],
                )
                .unwrap();
        }
        connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        drop(connection);
        path
    }

    fn probe_rows(path: &Path) -> i64 {
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        connection
            .query_row("SELECT COUNT(*) FROM recovery_probe", [], |row| row.get(0))
            .unwrap()
    }

    fn noise(length: usize, seed: u64) -> Vec<u8> {
        let mut state = seed | 1;
        (0..length)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                (state >> 24) as u8
            })
            .collect()
    }

    fn open_error(path: &Path) -> BridgeError {
        match store::open(path) {
            Ok(_) => panic!("{} opened", path.display()),
            Err(error) => error,
        }
    }

    fn truncated_store(data_dir: &Path) -> PathBuf {
        let path = healthy_store(data_dir);
        let length = std::fs::metadata(&path).unwrap().len();
        let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(length / 3).unwrap();
        path
    }

    fn random_store(data_dir: &Path) -> PathBuf {
        let path = data_dir.join(DATABASE_FILE);
        std::fs::write(&path, noise(64 * 1024, 7)).unwrap();
        path
    }

    /// Page 1 (header and schema) intact, every other page overwritten.
    fn broken_page_store(data_dir: &Path) -> PathBuf {
        let path = healthy_store(data_dir);
        let page_size = {
            let connection = Connection::open(&path).unwrap();
            connection.query_row("PRAGMA page_size", [], |row| row.get::<_, i64>(0)).unwrap() as usize
        };
        let mut bytes = std::fs::read(&path).unwrap();
        assert_eq!(&bytes[..16], b"SQLite format 3\0");
        let length = bytes.len();
        bytes[page_size..].copy_from_slice(&noise(length - page_size, 11));
        std::fs::write(&path, bytes).unwrap();
        path
    }

    /// A snapshot pair in `history-snapshots/`, exported from a store with
    /// `rows` probe rows, named so that `order` sorts it (higher is newer).
    fn snapshot(data_dir: &Path, order: u32, rows: usize) -> RestorableSnapshot {
        let source_dir = tempfile::tempdir().unwrap();
        let source = store::open(&source_dir.path().join("source.db")).unwrap();
        source
            .execute_batch("CREATE TABLE IF NOT EXISTS recovery_probe(id INTEGER PRIMARY KEY, body TEXT NOT NULL);")
            .unwrap();
        for index in 0..rows {
            source
                .execute("INSERT INTO recovery_probe(body) VALUES(?1)", params![format!("snap {index}")])
                .unwrap();
        }
        let snapshot_dir = data_dir.join(SNAPSHOT_DIR);
        let (database_path, manifest_path) = store::export_history_snapshot(&source, &snapshot_dir).unwrap();
        // Rename to a fixed timestamp so tests control the order.
        let stem = format!("bridge-history-2026010{order}T000000000000Z-{order:032}");
        let renamed_database = snapshot_dir.join(format!("{stem}.sqlite"));
        let renamed_manifest = snapshot_dir.join(format!("{stem}.manifest.json"));
        std::fs::rename(&database_path, &renamed_database).unwrap();
        let mut manifest: store::HistorySnapshotManifest =
            serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
        manifest.database_file = format!("{stem}.sqlite");
        manifest.created_at = format!("2026-01-0{order}T00:00:00+00:00");
        std::fs::write(&renamed_manifest, serde_json::to_vec(&manifest).unwrap()).unwrap();
        std::fs::remove_file(&manifest_path).unwrap();
        RestorableSnapshot {
            database_path: renamed_database,
            manifest_path: renamed_manifest,
            created_at: manifest.created_at,
            sha256: manifest.sha256,
        }
    }

    fn listing(directory: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(directory)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn damaged_names(directory: &Path) -> Vec<String> {
        listing(directory)
            .into_iter()
            .filter(|name| name.contains(".damaged-"))
            .collect()
    }

    #[test]
    fn a_truncated_store_is_damaged() {
        let fixture = tempfile::tempdir().unwrap();
        let path = truncated_store(fixture.path());
        let error = open_error(&path);
        assert_eq!(classify(&error), OpenFailure::Damaged, "{error}");
        assert!(matches!(mark_damage(error), BridgeError::DatabaseDamaged(_)));
    }

    #[test]
    fn a_file_of_random_bytes_is_damaged() {
        let fixture = tempfile::tempdir().unwrap();
        let path = random_store(fixture.path());
        let error = open_error(&path);
        assert_eq!(classify(&error), OpenFailure::Damaged, "{error}");
    }

    #[test]
    fn a_store_with_broken_interior_pages_is_damaged() {
        let fixture = tempfile::tempdir().unwrap();
        let path = broken_page_store(fixture.path());
        let error = open_error(&path);
        assert_eq!(classify(&error), OpenFailure::Damaged, "{error}");
    }

    #[test]
    fn a_locked_store_is_not_damaged() {
        let fixture = tempfile::tempdir().unwrap();
        let path = healthy_store(fixture.path());
        let holder = Connection::open(&path).unwrap();
        holder
            .execute_batch("PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;")
            .unwrap();
        let error = open_error(&path);
        assert_eq!(classify(&error), OpenFailure::Other, "{error}");
        assert!(!matches!(mark_damage(error), BridgeError::DatabaseDamaged(_)));
        holder.execute_batch("COMMIT;").unwrap();
    }

    #[test]
    fn an_unreadable_store_is_not_damaged() {
        let fixture = tempfile::tempdir().unwrap();
        let path = healthy_store(fixture.path());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let result = store::open(&path);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let error = match result {
            Ok(_) => return, // running as root: permissions do not apply
            Err(error) => error,
        };
        assert_eq!(classify(&error), OpenFailure::Other, "{error}");
    }

    #[test]
    fn a_schema_newer_than_this_build_is_not_damaged() {
        let fixture = tempfile::tempdir().unwrap();
        let path = healthy_store(fixture.path());
        Connection::open(&path)
            .unwrap()
            .execute("UPDATE schema_version SET version=version+1000", [])
            .unwrap();
        let error = open_error(&path);
        assert_eq!(classify(&error), OpenFailure::Other, "{error}");
    }

    #[test]
    fn other_errors_are_other() {
        assert_eq!(classify(&BridgeError::Invalid("x".into())), OpenFailure::Other);
        assert_eq!(
            classify(&BridgeError::Io(std::io::Error::other("disk full"))),
            OpenFailure::Other
        );
        let busy = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
            None,
        );
        assert_eq!(classify(&BridgeError::Db(busy)), OpenFailure::Other);
        let corrupt = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
            None,
        );
        assert_eq!(classify(&BridgeError::Db(corrupt)), OpenFailure::Damaged);
    }

    #[test]
    fn the_newest_snapshot_that_verifies_is_chosen() {
        let fixture = tempfile::tempdir().unwrap();
        let good = snapshot(fixture.path(), 1, 3);
        let bad_checksum = snapshot(fixture.path(), 2, 4);
        let damaged = snapshot(fixture.path(), 3, 5);
        // A changed byte at the end: the checksum no longer matches.
        let mut bytes = std::fs::read(&bad_checksum.database_path).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        std::fs::write(&bad_checksum.database_path, bytes).unwrap();
        // A damaged file whose manifest matches it, so only the open and the
        // integrity check can reject it.
        let mut bytes = std::fs::read(&damaged.database_path).unwrap();
        let page = 4096.min(bytes.len() / 2);
        let length = bytes.len();
        bytes[page..].copy_from_slice(&noise(length - page, 3));
        std::fs::write(&damaged.database_path, &bytes).unwrap();
        let mut manifest: store::HistorySnapshotManifest =
            serde_json::from_slice(&std::fs::read(&damaged.manifest_path).unwrap()).unwrap();
        manifest.sha256 = store::hash_file_streaming(&damaged.database_path).unwrap();
        std::fs::write(&damaged.manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();

        let before = listing(&fixture.path().join(SNAPSHOT_DIR));
        let chosen = newest_restorable_snapshot(&fixture.path().join(SNAPSHOT_DIR)).unwrap();
        assert_eq!(chosen, good);
        assert_eq!(chosen.created_at, "2026-01-01T00:00:00+00:00");
        assert_eq!(
            listing(&fixture.path().join(SNAPSHOT_DIR)),
            before,
            "checking snapshots writes nothing beside them"
        );
    }

    #[test]
    fn no_snapshot_gives_none() {
        let fixture = tempfile::tempdir().unwrap();
        assert_eq!(newest_restorable_snapshot(&fixture.path().join(SNAPSHOT_DIR)), None);
        std::fs::create_dir_all(fixture.path().join(SNAPSHOT_DIR)).unwrap();
        assert_eq!(newest_restorable_snapshot(&fixture.path().join(SNAPSHOT_DIR)), None);
    }

    /// The damaged store plus side files with known bytes.
    fn damaged_with_side_files(data_dir: &Path) -> Vec<(&'static str, Vec<u8>)> {
        let path = random_store(data_dir);
        std::fs::write(path.with_file_name("bridge.db-wal"), b"wal bytes").unwrap();
        std::fs::write(path.with_file_name("bridge.db-shm"), b"shm bytes").unwrap();
        vec![
            ("bridge.db", std::fs::read(&path).unwrap()),
            ("bridge.db-wal", b"wal bytes".to_vec()),
            ("bridge.db-shm", b"shm bytes".to_vec()),
        ]
    }

    fn assert_moved_aside(data_dir: &Path, moved: &[PathBuf], originals: &[(&str, Vec<u8>)]) {
        assert_eq!(moved.len(), originals.len());
        for (name, bytes) in originals {
            let aside = moved
                .iter()
                .find(|path| {
                    path.file_name()
                        .and_then(|file| file.to_str())
                        .is_some_and(|file| file.starts_with(&format!("{name}.damaged-")))
                })
                .unwrap_or_else(|| panic!("{name} was not moved aside: {moved:?}"));
            assert_eq!(aside.parent(), Some(data_dir));
            if *name == "bridge.db-shm" {
                // SQLite rebuilds the shared-memory index whenever a
                // connection opens the store, as the failed boot open already
                // did. It holds no data of its own; it is moved, not compared.
                continue;
            }
            assert_eq!(&std::fs::read(aside).unwrap(), bytes, "{name} kept its bytes");
        }
    }

    #[test]
    fn restore_moves_the_damage_aside_and_puts_the_snapshot_in_place() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        let snapshot = snapshot(data_dir, 1, 7);
        let snapshot_bytes = std::fs::read(&snapshot.database_path).unwrap();
        let originals = damaged_with_side_files(data_dir);

        let outcome = recover(data_dir, &lease, RecoveryChoice::RestoreSnapshot).unwrap();
        let RecoveryOutcome::Recovered { moved_aside, restored } = outcome else {
            panic!("a damaged store was not recovered: {outcome:?}");
        };
        assert_eq!(restored, Some(snapshot.clone()));
        assert_moved_aside(data_dir, &moved_aside, &originals);
        assert_eq!(std::fs::read(&snapshot.database_path).unwrap(), snapshot_bytes, "the snapshot stays");
        assert_eq!(probe_rows(&data_dir.join(DATABASE_FILE)), 7);
        drop(store::open(&data_dir.join(DATABASE_FILE)).unwrap());
    }

    #[test]
    fn start_fresh_moves_the_damage_aside_and_opens_an_empty_store() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Embedded).unwrap();
        let originals = damaged_with_side_files(data_dir);

        let outcome = recover(data_dir, &lease, RecoveryChoice::StartFresh).unwrap();
        let RecoveryOutcome::Recovered { moved_aside, restored } = outcome else {
            panic!("a damaged store was not recovered: {outcome:?}");
        };
        assert_eq!(restored, None);
        assert_moved_aside(data_dir, &moved_aside, &originals);
        let fresh = store::open(&data_dir.join(DATABASE_FILE)).unwrap();
        let sessions: i64 = fresh.query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0)).unwrap();
        assert_eq!(sessions, 0);
    }

    #[test]
    fn a_taken_moved_aside_name_is_never_overwritten() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let stamp = "20260101T000000000000Z";
        std::fs::write(data_dir.join(format!("bridge.db.damaged-{stamp}")), b"earlier").unwrap();
        let picked = free_name(data_dir, &format!("{DATABASE_FILE}.damaged-{stamp}")).unwrap();
        assert_eq!(picked, data_dir.join(format!("bridge.db.damaged-{stamp}-2")));
        assert_eq!(
            std::fs::read(data_dir.join(format!("bridge.db.damaged-{stamp}"))).unwrap(),
            b"earlier"
        );
    }

    #[test]
    fn a_failed_rename_stops_recovery_and_puts_back_what_moved() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        snapshot(data_dir, 1, 2);
        let originals = damaged_with_side_files(data_dir);
        let before = listing(data_dir);
        let calls = std::cell::Cell::new(0);
        let failing = |from: &Path, to: &Path| {
            calls.set(calls.get() + 1);
            if calls.get() == 2 {
                return Err(std::io::Error::other("injected"));
            }
            std::fs::rename(from, to)
        };
        let error = recover_with(data_dir, &lease, RecoveryChoice::RestoreSnapshot, &failing).unwrap_err();
        assert!(error.to_string().contains("injected"), "{error}");
        assert_eq!(calls.get(), 2);
        assert_eq!(listing(data_dir), before, "nothing else changed");
        for (name, bytes) in &originals {
            if *name == "bridge.db-shm" {
                // Rebuilt by SQLite on every open attempt; see assert_moved_aside.
                assert!(data_dir.join(name).exists());
                continue;
            }
            assert_eq!(&std::fs::read(data_dir.join(name)).unwrap(), bytes);
        }
    }

    #[test]
    fn a_read_only_data_directory_stops_recovery_unchanged() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        damaged_with_side_files(data_dir);
        let before = listing(data_dir);
        std::fs::set_permissions(data_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let result = recover(data_dir, &lease, RecoveryChoice::StartFresh);
        std::fs::set_permissions(data_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        if result.is_ok() {
            return; // running as root: permissions do not apply
        }
        assert_eq!(listing(data_dir), before);
    }

    #[test]
    fn restore_without_a_restorable_snapshot_moves_nothing() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        damaged_with_side_files(data_dir);
        let before = listing(data_dir);
        let error = recover(data_dir, &lease, RecoveryChoice::RestoreSnapshot).unwrap_err();
        assert!(error.to_string().contains("nothing to restore"), "{error}");
        assert_eq!(listing(data_dir), before);
    }

    #[test]
    fn a_recovery_request_on_a_healthy_store_moves_nothing() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        snapshot(data_dir, 1, 2);
        let path = healthy_store(data_dir);
        for choice in [RecoveryChoice::RestoreSnapshot, RecoveryChoice::StartFresh] {
            assert_eq!(recover(data_dir, &lease, choice).unwrap(), RecoveryOutcome::NotDamaged);
            assert!(damaged_names(data_dir).is_empty(), "{:?}", listing(data_dir));
            assert_eq!(probe_rows(&path), 400, "the store kept its rows");
        }
    }

    #[test]
    fn a_locked_store_is_not_recovered() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        let path = healthy_store(data_dir);
        let holder = Connection::open(&path).unwrap();
        holder
            .execute_batch("PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;")
            .unwrap();
        let error = recover(data_dir, &lease, RecoveryChoice::StartFresh).unwrap_err();
        assert_eq!(classify(&error), OpenFailure::Other, "{error}");
        assert!(damaged_names(data_dir).is_empty());
        holder.execute_batch("COMMIT;").unwrap();
    }

    #[test]
    fn recovery_without_the_lease_is_refused() {
        let fixture = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let elsewhere = DataDirLease::acquire(other.path(), OwnerKind::Daemon).unwrap();
        damaged_with_side_files(data_dir);
        let before = listing(data_dir);
        let error = recover(data_dir, &elsewhere, RecoveryChoice::StartFresh).unwrap_err();
        assert!(error.to_string().contains("own the data directory"), "{error}");
        assert_eq!(listing(data_dir), before);
    }

    #[test]
    fn boot_reports_a_damaged_store_as_damaged() {
        // Boot re-registers the process-wide managed root; hold the shared
        // lock so tests that count walks under that root are not perturbed.
        let _managed_root_guard = crate::managed_runtime::MANAGED_ROOT_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let fixture = tempfile::tempdir().unwrap();
        random_store(fixture.path());
        let error = match crate::BridgeCore::boot(crate::BootConfig {
            data_dir: fixture.path().to_path_buf(),
            browser_extension_path: fixture.path().join("no-extension"),
            events: None,
        }) {
            Ok(_) => panic!("a damaged store booted"),
            Err(error) => error,
        };
        assert!(matches!(error, BridgeError::DatabaseDamaged(_)), "{error}");
        assert_eq!(classify(&error), OpenFailure::Damaged);
    }

    #[test]
    fn recovery_choices_round_trip_their_flag_values() {
        for choice in [RecoveryChoice::RestoreSnapshot, RecoveryChoice::StartFresh] {
            assert_eq!(RecoveryChoice::parse(choice.as_str()), Some(choice));
        }
        assert_eq!(RecoveryChoice::parse("restore"), None);
        assert_eq!(RecoveryChoice::parse(""), None);
    }
}
