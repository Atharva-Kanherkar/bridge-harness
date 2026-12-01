//! What happens when `bridge.db` is damaged.
//!
//! Opening (or migrating) the store can fail because the file is not a
//! database or is malformed. That failure is classified here as *damaged*;
//! every other failure (a locked file, no permission, a full disk, a schema
//! newer than this build or schema syntax this SQLite cannot parse, a
//! migration logic error) is *other* and keeps the
//! hosts' existing behaviour. The open path gains no integrity check of its
//! own: classification only reads the error opening already raised.
//!
//! For a damaged store a person may choose to restore the newest history
//! snapshot that verifies, or to start fresh. Either way the damaged file and
//! its `-wal`, `-shm` and `-journal` side files are first renamed to
//! `<name>.damaged-<UTC timestamp>` in the data directory (side files first,
//! the store last), and a failure after that rolls everything back. Nothing
//! is deleted and nothing runs on its own: a host calls [`recover`] only for a
//! choice a person made, and only while it holds the data directory's
//! ownership lease. See `docs/data-directory-and-recovery.md`.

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

/// The only SQLite result codes that count as damage. SQLite also reports
/// `SQLITE_CORRUPT` with "malformed database schema" when an older SQLite
/// meets schema syntax a newer one wrote; that file is not damaged, so it is
/// *other*.
fn is_damage_code(error: &rusqlite::Error) -> bool {
    if let rusqlite::Error::SqliteFailure(_, Some(message)) = error {
        if message.starts_with("malformed database schema") {
            return false;
        }
    }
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
        /// The old store's migration backups and the history snapshot folder
        /// as it was before recovery, each renamed with
        /// `.before-recovery-<timestamp>`. Retention never prunes those names
        /// and a later restore never looks there, so the new store's own
        /// snapshots cannot push the pre-damage ones out.
        set_aside: Vec<PathBuf>,
        /// The snapshot restored, for a restore. Its paths point into the
        /// set-aside snapshot folder.
        restored: Option<RestorableSnapshot>,
    },
}

/// Recover a damaged store in `data_dir` with a person's `choice`.
///
/// Refused unless `lease` is this process's lease on `data_dir`. Re-checks
/// the store through the normal open path first: a store that opens is left
/// exactly where it is, and a failure that is not damage is returned with
/// nothing moved. Then the old migration backups and the damaged files are
/// moved aside (side files first, `bridge.db` last), the snapshot is copied in
/// or the open path creates an empty store, and the history snapshot folder is
/// set aside. Any failure after the first rename rolls back: a partial copy is
/// removed, whatever the attempt left under the store's names is kept as
/// `<name>.failed-recovery-<timestamp>`, and every moved file goes back under
/// its original name, so the next start finds the damage and asks again.
pub fn recover(
    data_dir: &Path,
    lease: &DataDirLease,
    choice: RecoveryChoice,
) -> Result<RecoveryOutcome, BridgeError> {
    recover_with(
        data_dir,
        lease,
        choice,
        &Hooks {
            rename: &rename_no_clobber,
            before: &|_, _| Ok(()),
        },
    )
}

/// The steps after the damaged files have moved. Tests make each one fail.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Copy,
    Checksum,
    PlaceRestored,
    Open,
    SetSnapshotsAside,
}

/// Every rename recovery makes, and a hook run before each later step.
struct Hooks<'a> {
    rename: &'a dyn Fn(&Path, &Path) -> std::io::Result<()>,
    before: &'a dyn Fn(Step, &Path) -> std::io::Result<()>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MovedKind {
    Damaged,
    SetAside,
}

#[derive(Debug)]
struct Moved {
    from: PathBuf,
    to: PathBuf,
    kind: MovedKind,
}

/// The side files SQLite may keep beside a store, in the order they move.
/// The store file itself moves after them, so a process killed between two
/// renames leaves `bridge.db` in place, still damaged, and the next start
/// asks again.
const SIDE_SUFFIXES: [&str; 3] = ["-wal", "-shm", "-journal"];

fn recover_with(
    data_dir: &Path,
    lease: &DataDirLease,
    choice: RecoveryChoice,
    hooks: &Hooks<'_>,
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
    let stamp = Utc::now().format(store::MIGRATION_BACKUP_TIMESTAMP_FORMAT).to_string();
    let mut moved: Vec<Moved> = Vec::new();
    let mut pending: Option<PathBuf> = None;
    if let Err(error) = run_recovery(
        data_dir,
        snapshot.as_ref(),
        &stamp,
        hooks,
        &mut moved,
        &mut pending,
    ) {
        return Err(roll_back(data_dir, &stamp, &moved, pending.as_deref(), hooks, error));
    }
    let snapshot_folder = moved
        .iter()
        .find(|entry| entry.from == data_dir.join(SNAPSHOT_DIR))
        .map(|entry| entry.to.clone());
    let restored = snapshot.map(|mut snapshot| {
        if let Some(folder) = &snapshot_folder {
            for path in [&mut snapshot.database_path, &mut snapshot.manifest_path] {
                if let Some(name) = path.file_name() {
                    *path = folder.join(name);
                }
            }
        }
        snapshot
    });
    let (damaged, set_aside): (Vec<Moved>, Vec<Moved>) =
        moved.into_iter().partition(|entry| entry.kind == MovedKind::Damaged);
    Ok(RecoveryOutcome::Recovered {
        moved_aside: damaged.into_iter().map(|entry| entry.to).collect(),
        set_aside: set_aside.into_iter().map(|entry| entry.to).collect(),
        restored,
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

/// Everything from the first rename on. Each rename is recorded in `moved`
/// as it happens, and the restore's pending copy in `pending`, so the caller
/// can roll back from wherever this stops.
fn run_recovery(
    data_dir: &Path,
    snapshot: Option<&RestorableSnapshot>,
    stamp: &str,
    hooks: &Hooks<'_>,
    moved: &mut Vec<Moved>,
    pending: &mut Option<PathBuf>,
) -> Result<(), BridgeError> {
    let database = data_dir.join(DATABASE_FILE);
    // The old store's migration backups go first, under a name retention
    // does not parse, so the open below cannot prune them.
    for backup in migration_backups(data_dir)? {
        let Some(name) = backup.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let to = move_to_free_name(hooks, &backup, data_dir, &format!("{name}.before-recovery-{stamp}"))?;
        moved.push(Moved { from: backup, to, kind: MovedKind::SetAside });
    }
    for suffix in SIDE_SUFFIXES.iter().chain(std::iter::once(&"")) {
        let name = format!("{DATABASE_FILE}{suffix}");
        let from = data_dir.join(&name);
        if std::fs::symlink_metadata(&from).is_err() {
            continue;
        }
        let to = move_to_free_name(hooks, &from, data_dir, &format!("{name}.damaged-{stamp}"))?;
        moved.push(Moved { from, to, kind: MovedKind::Damaged });
    }
    if let Some(snapshot) = snapshot {
        copy_into_place(snapshot, &database, stamp, hooks, pending)?;
    }
    // The normal open path: migrations run on a restored store, and a fresh
    // one is created when nothing is there.
    (hooks.before)(Step::Open, &database)?;
    drop(store::open(&database)?);
    // The snapshots taken before the damage are the only copies of that
    // history. Set the folder aside so the new store's own snapshots, and
    // retention counting them, never push those out.
    let snapshots = data_dir.join(SNAPSHOT_DIR);
    if std::fs::symlink_metadata(&snapshots).is_ok() {
        (hooks.before)(Step::SetSnapshotsAside, &snapshots)?;
        let to = move_to_free_name(
            hooks,
            &snapshots,
            data_dir,
            &format!("{SNAPSHOT_DIR}.before-recovery-{stamp}"),
        )?;
        moved.push(Moved { from: snapshots, to, kind: MovedKind::SetAside });
    }
    sync_directory(data_dir)?;
    Ok(())
}

/// `bridge.db.backup-*` files in `data_dir`, named exactly as the store's
/// migration backups and their pending copies are.
fn migration_backups(data_dir: &Path) -> Result<Vec<PathBuf>, BridgeError> {
    let prefix = format!("{DATABASE_FILE}.backup-");
    let mut backups: Vec<PathBuf> = std::fs::read_dir(data_dir)?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(&prefix))
                .map(|suffix| suffix.strip_suffix(".pending").unwrap_or(suffix))
                .is_some_and(|stamp| {
                    chrono::NaiveDateTime::parse_from_str(stamp, store::MIGRATION_BACKUP_TIMESTAMP_FORMAT).is_ok()
                })
        })
        .map(|entry| entry.path())
        .collect();
    backups.sort();
    Ok(backups)
}

fn move_to_free_name(hooks: &Hooks<'_>, from: &Path, directory: &Path, base: &str) -> Result<PathBuf, BridgeError> {
    free_name(directory, base)
        .and_then(|to| {
            (hooks.rename)(from, &to)?;
            Ok(to)
        })
        .map_err(|error| BridgeError::Invalid(format!("Could not move {} aside: {error}.", from.display())))
}

/// Undo a recovery that stopped after its first rename, and return the error
/// to report. Never deletes anything but the restore's own pending copy.
fn roll_back(
    data_dir: &Path,
    stamp: &str,
    moved: &[Moved],
    pending: Option<&Path>,
    hooks: &Hooks<'_>,
    error: BridgeError,
) -> BridgeError {
    let mut problems: Vec<String> = Vec::new();
    let mut kept: Vec<String> = Vec::new();
    if let Some(pending) = pending {
        match std::fs::remove_file(pending) {
            Ok(()) => {}
            Err(remove) if remove.kind() == std::io::ErrorKind::NotFound => {}
            Err(remove) => problems.push(format!("the partial copy is left at {}: {remove}", pending.display())),
        }
    }
    // Once the damaged store has moved, anything under the store's names
    // came from this attempt (a restored copy, a half-made fresh store, the
    // side files its open made). It is not healthy as far as anyone knows,
    // so it moves out of the way, side files first, before the damaged files
    // go back.
    let database = data_dir.join(DATABASE_FILE);
    if moved.iter().any(|entry| entry.from == database) {
        for suffix in SIDE_SUFFIXES.iter().chain(std::iter::once(&"")) {
            let name = format!("{DATABASE_FILE}{suffix}");
            let path = data_dir.join(&name);
            if std::fs::symlink_metadata(&path).is_err() {
                continue;
            }
            match move_to_free_name(hooks, &path, data_dir, &format!("{name}.failed-recovery-{stamp}")) {
                Ok(to) => kept.push(to.display().to_string()),
                Err(failure) => problems.push(failure.to_string()),
            }
        }
        // The old backups moved before the store did, so a backup here now
        // is one the attempt's migration made.
        for backup in migration_backups(data_dir).unwrap_or_default() {
            let Some(name) = backup.file_name().and_then(|name| name.to_str()).map(str::to_owned) else {
                continue;
            };
            match move_to_free_name(hooks, &backup, data_dir, &format!("{name}.failed-recovery-{stamp}")) {
                Ok(to) => kept.push(to.display().to_string()),
                Err(failure) => problems.push(failure.to_string()),
            }
        }
    }
    // Reverse order: the store file goes back first, so a process killed
    // during the rollback still leaves the damaged store in place.
    for entry in moved.iter().rev() {
        if let Err(undo) = (hooks.rename)(&entry.to, &entry.from) {
            problems.push(format!(
                "{} could not be put back from {}: {undo}",
                entry.from.display(),
                entry.to.display()
            ));
        }
    }
    if let Err(sync) = sync_directory(data_dir) {
        problems.push(format!("the data directory could not be synced: {sync}"));
    }
    let error = error.to_string();
    let mut message = format!("{}. Recovery stopped and was rolled back", error.trim_end_matches('.'));
    if problems.is_empty() {
        message.push_str(": every moved file is back under its original name, so the next start asks again.");
    } else {
        message.push_str(&format!(" as far as it could be. {}.", problems.join("; ")));
    }
    if !kept.is_empty() {
        message.push_str(&format!(" What the attempt made is kept at {}.", kept.join(", ")));
    }
    BridgeError::Invalid(message)
}

/// `base` in `data_dir`, or `base` with `-2`, `-3`, ... when that is taken.
/// The rename that follows refuses to replace a name taken in between.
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

/// Rename `from` to `to`, failing rather than replacing anything at `to`.
/// macOS does this in one call (`renamex_np` with `RENAME_EXCL`); on a volume
/// that does not support it, and on other platforms, the check and the rename
/// are two steps, safe here only because the data directory is held under
/// the ownership lease.
fn rename_no_clobber(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let from_c = std::ffi::CString::new(from.as_os_str().as_bytes())?;
        let to_c = std::ffi::CString::new(to.as_os_str().as_bytes())?;
        // SAFETY: both pointers are NUL-terminated strings that outlive the call.
        let result = unsafe { libc::renamex_np(from_c.as_ptr(), to_c.as_ptr(), libc::RENAME_EXCL) };
        if result == 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if !matches!(error.raw_os_error(), Some(libc::ENOTSUP | libc::EINVAL)) {
            return Err(error);
        }
    }
    if std::fs::symlink_metadata(to).is_ok() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            format!("{} already exists", to.display()),
        ));
    }
    std::fs::rename(from, to)
}

fn sync_directory(directory: &Path) -> std::io::Result<()> {
    std::fs::File::open(directory)?.sync_all()
}

/// Copy the snapshot to a pending name beside the store, flush it, check the
/// copy against the manifest, then rename it into place without replacing
/// anything. The snapshot itself stays where it is.
fn copy_into_place(
    snapshot: &RestorableSnapshot,
    database: &Path,
    stamp: &str,
    hooks: &Hooks<'_>,
    pending: &mut Option<PathBuf>,
) -> Result<(), BridgeError> {
    let directory = database.parent().unwrap_or_else(|| Path::new("."));
    let copy = free_name(directory, &format!(".{DATABASE_FILE}.restoring-{stamp}"))?;
    *pending = Some(copy.clone());
    (hooks.before)(Step::Copy, &copy)?;
    std::fs::copy(&snapshot.database_path, &copy)?;
    std::fs::OpenOptions::new().write(true).open(&copy)?.sync_all()?;
    (hooks.before)(Step::Checksum, &copy)?;
    if store::hash_file_streaming(&copy)? != snapshot.sha256 {
        return Err(BridgeError::Invalid(format!(
            "The copy of {} did not match its checksum.",
            snapshot.database_path.display()
        )));
    }
    sync_directory(directory)?;
    (hooks.before)(Step::PlaceRestored, &copy)?;
    rename_no_clobber(&copy, database)?;
    *pending = None;
    sync_directory(directory)?;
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

    /// A connection holding an exclusive lock on a store in WAL mode, the
    /// mode `store::open` leaves every store in.
    fn wal_lock_holder(path: &Path) -> Connection {
        let holder = Connection::open(path).unwrap();
        let mode: String = holder.query_row("PRAGMA journal_mode", [], |row| row.get(0)).unwrap();
        assert_eq!(mode, "wal");
        holder
            .execute_batch("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; INSERT INTO recovery_probe(body) VALUES('held');")
            .unwrap();
        holder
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
        let holder = wal_lock_holder(&path);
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
        let newer_syntax = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
            Some("malformed database schema (t) - near \"STRICT\": syntax error".into()),
        );
        assert_eq!(classify(&BridgeError::Db(newer_syntax)), OpenFailure::Other);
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
        let RecoveryOutcome::Recovered { moved_aside, restored, set_aside } = outcome else {
            panic!("a damaged store was not recovered: {outcome:?}");
        };
        let restored = restored.expect("a restore names its snapshot");
        assert_eq!(restored.created_at, snapshot.created_at);
        assert_moved_aside(data_dir, &moved_aside, &originals);
        let folder = set_aside
            .iter()
            .find(|path| path.file_name().unwrap().to_str().unwrap().starts_with("history-snapshots.before-recovery-"))
            .expect("the snapshot folder is set aside");
        assert_eq!(restored.database_path.parent(), Some(folder.as_path()));
        assert_eq!(std::fs::read(&restored.database_path).unwrap(), snapshot_bytes, "the snapshot stays");
        assert!(!snapshot.database_path.exists());
        assert_eq!(probe_rows(&data_dir.join(DATABASE_FILE)), 7);
        drop(store::open(&data_dir.join(DATABASE_FILE)).unwrap());
        assert!(
            listing(data_dir).iter().all(|name| !name.contains(".restoring-")),
            "{:?}",
            listing(data_dir)
        );
    }

    #[test]
    fn start_fresh_moves_the_damage_aside_and_opens_an_empty_store() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Embedded).unwrap();
        let originals = damaged_with_side_files(data_dir);

        let outcome = recover(data_dir, &lease, RecoveryChoice::StartFresh).unwrap();
        let RecoveryOutcome::Recovered { moved_aside, restored, set_aside } = outcome else {
            panic!("a damaged store was not recovered: {outcome:?}");
        };
        assert_eq!(restored, None);
        assert!(set_aside.is_empty(), "nothing else to set aside: {set_aside:?}");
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
        let hooks = Hooks { rename: &failing, before: &|_, _| Ok(()) };
        let error = recover_with(data_dir, &lease, RecoveryChoice::RestoreSnapshot, &hooks).unwrap_err();
        assert!(error.to_string().contains("injected"), "{error}");
        assert!(error.to_string().contains("rolled back"), "{error}");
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
        let holder = wal_lock_holder(&path);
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

    /// Two real migration backups of the old store, as `store::open` names
    /// them. Retention would keep one of them and delete the other.
    fn old_migration_backups(data_dir: &Path) -> Vec<(String, Vec<u8>)> {
        let source_dir = tempfile::tempdir().unwrap();
        let source = healthy_store(source_dir.path());
        let bytes = std::fs::read(source).unwrap();
        ["bridge.db.backup-20260101T000000000000000Z", "bridge.db.backup-20260102T000000000000000Z"]
            .into_iter()
            .map(|name| {
                std::fs::write(data_dir.join(name), &bytes).unwrap();
                (name.to_string(), bytes.clone())
            })
            .collect()
    }

    fn snapshot_folder_listing(data_dir: &Path) -> Vec<String> {
        listing(&data_dir.join(SNAPSHOT_DIR))
    }

    /// A rollback journal SQLite does not treat as hot: its first byte is
    /// zero. A hot journal makes the read-only open fail with
    /// `SQLITE_READONLY_ROLLBACK`, which is not damage, so recovery refuses.
    const COLD_JOURNAL: &[u8] = b"\0journal bytes";

    #[test]
    fn a_hot_journal_beside_a_damaged_store_is_not_recovered() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        random_store(data_dir);
        std::fs::write(data_dir.join("bridge.db-journal"), b"hot journal bytes").unwrap();
        let before = listing(data_dir);
        let error = recover(data_dir, &lease, RecoveryChoice::StartFresh).unwrap_err();
        assert_eq!(classify(&error), OpenFailure::Other, "{error}");
        assert_eq!(listing(data_dir), before);
    }

    #[test]
    fn a_journal_file_is_moved_aside_too() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        random_store(data_dir);
        std::fs::write(data_dir.join("bridge.db-journal"), COLD_JOURNAL).unwrap();
        let outcome = recover(data_dir, &lease, RecoveryChoice::StartFresh).unwrap();
        let RecoveryOutcome::Recovered { moved_aside, .. } = outcome else {
            panic!("a damaged store was not recovered: {outcome:?}");
        };
        let journal = moved_aside
            .iter()
            .find(|path| path.file_name().unwrap().to_str().unwrap().starts_with("bridge.db-journal.damaged-"))
            .unwrap_or_else(|| panic!("the journal was not moved aside: {moved_aside:?}"));
        assert_eq!(std::fs::read(journal).unwrap(), COLD_JOURNAL);
    }

    #[test]
    fn side_files_move_before_the_store_so_a_kill_leaves_it_damaged_in_place() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        damaged_with_side_files(data_dir);
        std::fs::write(data_dir.join("bridge.db-journal"), COLD_JOURNAL).unwrap();
        let order = std::cell::RefCell::new(Vec::<String>::new());
        let recording = |from: &Path, to: &Path| {
            // A process killed just before this rename would leave the
            // directory as it is now: the store must still be in place.
            assert!(data_dir.join(DATABASE_FILE).exists(), "the store moved before {from:?}");
            order.borrow_mut().push(from.file_name().unwrap().to_string_lossy().into_owned());
            rename_no_clobber(from, to)
        };
        let hooks = Hooks { rename: &recording, before: &|_, _| Ok(()) };
        recover_with(data_dir, &lease, RecoveryChoice::StartFresh, &hooks).unwrap();
        assert_eq!(
            order.into_inner(),
            ["bridge.db-wal", "bridge.db-shm", "bridge.db-journal", "bridge.db"],
            "side files first, the store last"
        );
    }

    /// For each step after the damaged files move, a failure there puts every
    /// moved file back under its original name, removes the partial copy,
    /// keeps whatever the attempt made under a `.failed-recovery-` name, and
    /// leaves a store the next start finds damaged again.
    #[test]
    fn a_failure_after_the_move_rolls_back_at_every_step() {
        let cases = [
            (RecoveryChoice::RestoreSnapshot, Step::Copy),
            (RecoveryChoice::RestoreSnapshot, Step::Checksum),
            (RecoveryChoice::RestoreSnapshot, Step::PlaceRestored),
            (RecoveryChoice::RestoreSnapshot, Step::Open),
            (RecoveryChoice::RestoreSnapshot, Step::SetSnapshotsAside),
            (RecoveryChoice::StartFresh, Step::Open),
            (RecoveryChoice::StartFresh, Step::SetSnapshotsAside),
        ];
        for (choice, failing_step) in cases {
            let fixture = tempfile::tempdir().unwrap();
            let data_dir = fixture.path();
            let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
            snapshot(data_dir, 1, 3);
            let backups = old_migration_backups(data_dir);
            let originals = damaged_with_side_files(data_dir);
            let before = listing(data_dir);
            let snapshots_before = snapshot_folder_listing(data_dir);
            let reached = std::cell::Cell::new(false);
            let sabotage = |step: Step, path: &Path| -> std::io::Result<()> {
                if step != failing_step {
                    return Ok(());
                }
                reached.set(true);
                match step {
                    // A copy that died halfway.
                    Step::Copy => {
                        std::fs::write(path, b"half a copy")?;
                        Err(std::io::Error::other("injected copy failure"))
                    }
                    // A copy whose bytes changed: the real checksum rejects it.
                    Step::Checksum => std::fs::write(path, noise(8192, 5)),
                    // The store in place does not open: the real open fails.
                    Step::Open => std::fs::write(path, noise(64 * 1024, 9)),
                    Step::PlaceRestored | Step::SetSnapshotsAside => {
                        Err(std::io::Error::other("injected rename failure"))
                    }
                }
            };
            let hooks = Hooks { rename: &rename_no_clobber, before: &sabotage };
            let error = recover_with(data_dir, &lease, choice, &hooks).unwrap_err();
            let case = format!("{choice:?} failing at {failing_step:?}: {error}");
            assert!(reached.get(), "{case}");
            assert!(error.to_string().contains("rolled back"), "{case}");
            assert!(!error.to_string().contains("as far as it could"), "{case}");

            let after: Vec<String> = listing(data_dir)
                .into_iter()
                .filter(|name| !name.contains(".failed-recovery-"))
                .collect();
            assert_eq!(after, before, "{case}");
            assert!(listing(data_dir).iter().all(|name| !name.contains(".restoring-")), "{case}");
            assert!(damaged_names(data_dir).is_empty(), "{case}");
            for (name, bytes) in &originals {
                if *name == "bridge.db-shm" {
                    continue; // rebuilt by SQLite on an open attempt
                }
                assert_eq!(&std::fs::read(data_dir.join(name)).unwrap(), bytes, "{case}: {name}");
            }
            for (name, bytes) in &backups {
                assert_eq!(&std::fs::read(data_dir.join(name)).unwrap(), bytes, "{case}: {name}");
            }
            assert_eq!(snapshot_folder_listing(data_dir), snapshots_before, "{case}");
            let error = open_error(&data_dir.join(DATABASE_FILE));
            assert_eq!(classify(&error), OpenFailure::Damaged, "{case}: the next start asks again");
        }
    }

    #[test]
    fn recovery_keeps_the_old_backups_and_snapshots_out_of_retention() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        snapshot(data_dir, 1, 3);
        snapshot(data_dir, 2, 4);
        let backups = old_migration_backups(data_dir);
        let snapshots_before = snapshot_folder_listing(data_dir);
        damaged_with_side_files(data_dir);

        let outcome = recover(data_dir, &lease, RecoveryChoice::RestoreSnapshot).unwrap();
        let RecoveryOutcome::Recovered { set_aside, restored, .. } = outcome else {
            panic!("a damaged store was not recovered: {outcome:?}");
        };
        assert_eq!(restored.unwrap().created_at, "2026-01-02T00:00:00+00:00");
        for (name, bytes) in &backups {
            let kept = set_aside
                .iter()
                .find(|path| path.file_name().unwrap().to_str().unwrap().starts_with(&format!("{name}.before-recovery-")))
                .unwrap_or_else(|| panic!("{name} was not set aside: {set_aside:?}"));
            assert_eq!(&std::fs::read(kept).unwrap(), bytes);
        }
        let folder = set_aside
            .iter()
            .find(|path| path.file_name().unwrap().to_str().unwrap().starts_with("history-snapshots.before-recovery-"))
            .expect("the snapshot folder is set aside");
        assert_eq!(listing(folder), snapshots_before);

        // The new store's retention (which runs on every open) and a later
        // restore lookup see none of it.
        drop(store::open(&data_dir.join(DATABASE_FILE)).unwrap());
        for path in &set_aside {
            assert!(path.exists(), "{path:?} survived retention");
        }
        assert_eq!(newest_restorable_snapshot(&data_dir.join(SNAPSHOT_DIR)), None);
    }

    #[test]
    fn a_rename_never_replaces_what_is_there() {
        let fixture = tempfile::tempdir().unwrap();
        let from = fixture.path().join("from");
        let to = fixture.path().join("to");
        std::fs::write(&from, b"new").unwrap();
        std::fs::write(&to, b"kept").unwrap();
        let error = rename_no_clobber(&from, &to).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists, "{error}");
        assert_eq!(std::fs::read(&to).unwrap(), b"kept");
        assert_eq!(std::fs::read(&from).unwrap(), b"new");
        std::fs::remove_file(&to).unwrap();
        rename_no_clobber(&from, &to).unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), b"new");
    }

    #[test]
    fn schema_syntax_this_sqlite_cannot_parse_is_not_damaged() {
        let fixture = tempfile::tempdir().unwrap();
        let path = healthy_store(fixture.path());
        {
            let connection = Connection::open(&path).unwrap();
            connection.execute_batch("PRAGMA writable_schema=ON;").unwrap();
            connection
                .execute(
                    "UPDATE sqlite_master SET sql='CREATE TABLE recovery_probe(id INTEGER PRIMARY KEY, \
                     body TEXT NOT NULL) WITH SYNTAX FROM A NEWER SQLITE' WHERE name='recovery_probe'",
                    [],
                )
                .unwrap();
        }
        let error = open_error(&path);
        assert!(error.to_string().contains("malformed database schema"), "{error}");
        assert_eq!(classify(&error), OpenFailure::Other, "{error}");
        assert!(!matches!(mark_damage(error), BridgeError::DatabaseDamaged(_)));
    }

    #[test]
    fn a_snapshot_with_a_newer_schema_is_skipped() {
        let fixture = tempfile::tempdir().unwrap();
        let older = snapshot(fixture.path(), 1, 3);
        let newer = snapshot(fixture.path(), 2, 4);
        Connection::open(&newer.database_path)
            .unwrap()
            .execute("UPDATE schema_version SET version=version+1000", [])
            .unwrap();
        let mut manifest: store::HistorySnapshotManifest =
            serde_json::from_slice(&std::fs::read(&newer.manifest_path).unwrap()).unwrap();
        manifest.sha256 = store::hash_file_streaming(&newer.database_path).unwrap();
        std::fs::write(&newer.manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let chosen = newest_restorable_snapshot(&fixture.path().join(SNAPSHOT_DIR)).unwrap();
        assert_eq!(chosen.database_path, older.database_path);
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
