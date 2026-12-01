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
//! its `-wal`, `-shm` and `-journal` side files end up renamed to
//! `<name>.damaged-<UTC timestamp>` in the data directory. A marker file,
//! written before the first rename and removed after the last step, makes a
//! recovery stopped at any point (a crash, a kill, a power cut) come back as
//! damage on the next start, never as a silently created empty store; a
//! failure undoes everything. Nothing is deleted and nothing runs on its own:
//! a host calls [`recover`] only for a choice a person made, and only while
//! it holds the data directory's ownership lease. See
//! `docs/data-directory-and-recovery.md`.

use crate::ownership::DataDirLease;
use crate::{store, BridgeError};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::os::unix::fs::MetadataExt;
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

/// The file that says a recovery is under way. It is written and flushed
/// before the first rename and removed only after the recovery finished or
/// was fully undone, so a process stopped at any point in between leaves it
/// behind. While it is there, boot reports the store as damaged (it never
/// opens or creates `bridge.db`), and the next recovery first undoes the
/// interrupted attempt from what it finds on disk.
pub const RECOVERY_MARKER: &str = "bridge.db.recovering";

/// Whether an earlier recovery in `data_dir` stopped before it finished.
pub fn interrupted_recovery(data_dir: &Path) -> bool {
    std::fs::symlink_metadata(data_dir.join(RECOVERY_MARKER)).is_ok()
}

/// Boot's first check, before it opens the store: an interrupted recovery
/// is reported as damage, so the host offers recovery instead of opening a
/// half-made store or creating an empty one where the damaged store was.
pub fn refuse_interrupted_recovery(data_dir: &Path) -> Result<(), BridgeError> {
    if !interrupted_recovery(data_dir) {
        return Ok(());
    }
    Err(BridgeError::DatabaseDamaged(rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
        Some(format!(
            "an earlier recovery of this database stopped before it finished ({RECOVERY_MARKER} is \
             still there). Nothing was opened; a recovery puts the damaged files back first"
        )),
    )))
}

/// The newest restorable snapshot for the recovery prompt. An interrupted
/// recovery may already have set the snapshot folder aside; the recovery that
/// follows puts it back before restoring, so the prompt looks there too.
pub fn restorable_snapshot(data_dir: &Path) -> Option<RestorableSnapshot> {
    if let Some(found) = newest_restorable_snapshot(&data_dir.join(SNAPSHOT_DIR)) {
        return Some(found);
    }
    let marker = read_marker(data_dir).ok()?;
    let planned = marker.moves.iter().find(|entry| entry.from == SNAPSHOT_DIR)?;
    newest_restorable_snapshot(&data_dir.join(&planned.to))
}

/// Snapshot folders an earlier recovery set aside
/// (`history-snapshots.before-recovery-<timestamp>`), oldest first. Nothing
/// restores from them on its own; the data directory guide says how to by
/// hand.
pub fn snapshot_folders_kept_by_recovery(data_dir: &Path) -> Vec<PathBuf> {
    let prefix = format!("{SNAPSHOT_DIR}.before-recovery-");
    let mut folders: Vec<PathBuf> = std::fs::read_dir(data_dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter(|entry| entry.file_name().to_str().is_some_and(|name| name.starts_with(&prefix)))
        .map(|entry| entry.path())
        .collect();
    folders.sort();
    folders
}

/// Recover a damaged store in `data_dir` with a person's `choice`.
///
/// Refused unless `lease` is this process's lease on `data_dir`. An earlier
/// recovery that stopped midway (its marker is still there) is undone first.
/// Then the store is re-checked through the normal open path: a store that
/// opens is left exactly where it is, and a failure that is not damage is
/// returned with nothing moved.
///
/// The recovery writes its marker, makes and checks the restored copy under a
/// pending name, sets the old migration backups aside, moves the damaged side
/// files aside, swaps the restored copy into place in one step (on macOS) and
/// renames the damaged store aside, sets the history snapshot folder aside,
/// and opens the store (which creates an empty one for a fresh start). Any
/// failure undoes all of it: a pending copy is removed, whatever the attempt
/// left under the store's names is kept as `<name>.failed-recovery-<timestamp>`,
/// and every moved file goes back under its original name. The marker is
/// removed only after a finished recovery or a clean undo.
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
            swap: &swap_names,
            before: &|_, _| Ok(()),
        },
    )
}

/// The points a recovery passes after its marker is written. Tests stop or
/// fail the recovery at each one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Marker,
    Copy,
    Checksum,
    SetBackupsAside,
    MoveSideFiles,
    PlaceStore,
    AfterSwap,
    SetSnapshotsAside,
    Open,
    Finish,
}

/// Why a recovery stopped.
#[derive(Debug)]
enum Stop {
    /// A step failed: undo and report.
    Fail(BridgeError),
    /// Tests only: stop on the spot, as a killed process would, and leave
    /// everything (marker included) as it is.
    Abandon,
}

impl From<BridgeError> for Stop {
    fn from(error: BridgeError) -> Self {
        Stop::Fail(error)
    }
}

impl From<std::io::Error> for Stop {
    fn from(error: std::io::Error) -> Self {
        Stop::Fail(error.into())
    }
}

/// Every rename and swap recovery makes, and a hook run at each [`Step`].
struct Hooks<'a> {
    rename: &'a dyn Fn(&Path, &Path) -> std::io::Result<()>,
    swap: &'a dyn Fn(&Path, &Path) -> std::io::Result<bool>,
    before: &'a dyn Fn(Step, &Path) -> Result<(), Stop>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum MovedKind {
    Damaged,
    SetAside,
}

/// One planned rename, by file name inside the data directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PlannedMove {
    from: String,
    to: String,
    kind: MovedKind,
}

/// What the marker records: enough to undo the attempt from disk alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Marker {
    choice: String,
    stamp: String,
    /// The damaged store's device and inode. Renames keep both, so wherever
    /// the attempt left the damaged store, the undo can tell it apart.
    store_device: u64,
    store_inode: u64,
    /// The restore's pending copy, by file name.
    pending: Option<String>,
    /// Every rename, in the order the recovery makes them.
    moves: Vec<PlannedMove>,
}

/// The side files SQLite may keep beside a store, in the order they move.
/// The store file itself moves after them.
const SIDE_SUFFIXES: [&str; 3] = ["-wal", "-shm", "-journal"];

fn recover_with(
    data_dir: &Path,
    lease: &DataDirLease,
    choice: RecoveryChoice,
    hooks: &Hooks<'_>,
) -> Result<RecoveryOutcome, BridgeError> {
    require_lease(data_dir, lease)?;
    remove_marker_drafts(data_dir);
    if interrupted_recovery(data_dir) {
        finish_interrupted_recovery(data_dir, hooks)?;
    }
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
    let marker = plan(data_dir, choice, &stamp, snapshot.is_some())?;
    write_marker(data_dir, &marker)?;
    match run_recovery(data_dir, &marker, snapshot.as_ref(), hooks) {
        Ok(()) => {}
        Err(Stop::Abandon) => return Err(BridgeError::Invalid("recovery abandoned".into())),
        Err(Stop::Fail(error)) => return Err(roll_back(data_dir, &marker, hooks, &error)),
    }
    remove_marker(data_dir)?;
    Ok(outcome(data_dir, &marker, snapshot))
}

/// Undo a recovery a stopped process left behind, then drop its marker. If
/// anything cannot be put back the marker stays, so the next start asks
/// again instead of opening whatever is under the store's name.
fn finish_interrupted_recovery(data_dir: &Path, hooks: &Hooks<'_>) -> Result<(), BridgeError> {
    let marker = read_marker(data_dir).map_err(|error| {
        BridgeError::Invalid(format!(
            "An earlier recovery stopped before it finished, and its record {} could not be read \
             ({error}). Nothing was moved. The data directory guide says how to finish it by hand.",
            data_dir.join(RECOVERY_MARKER).display()
        ))
    })?;
    let report = undo(data_dir, &marker, hooks);
    if !report.problems.is_empty() {
        return Err(BridgeError::Invalid(format!(
            "An earlier recovery stopped before it finished, and putting its files back did not fully \
             work: {}. Its record stays, so the next start asks again.",
            report.problems.join("; ")
        )));
    }
    remove_marker(data_dir)
}

fn outcome(data_dir: &Path, marker: &Marker, snapshot: Option<RestorableSnapshot>) -> RecoveryOutcome {
    let snapshot_folder = marker
        .moves
        .iter()
        .find(|entry| entry.from == SNAPSHOT_DIR)
        .map(|entry| data_dir.join(&entry.to));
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
    let paths = |kind: MovedKind| -> Vec<PathBuf> {
        marker
            .moves
            .iter()
            .filter(|entry| entry.kind == kind)
            .map(|entry| data_dir.join(&entry.to))
            .collect()
    };
    RecoveryOutcome::Recovered {
        moved_aside: paths(MovedKind::Damaged),
        set_aside: paths(MovedKind::SetAside),
        restored,
    }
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

/// Every rename this recovery will make, with free target names, and the
/// damaged store's identity. Nothing is moved here.
fn plan(data_dir: &Path, choice: RecoveryChoice, stamp: &str, restoring: bool) -> Result<Marker, BridgeError> {
    let store_metadata = std::fs::symlink_metadata(data_dir.join(DATABASE_FILE))?;
    let mut moves = Vec::new();
    let mut planned = |from: &str, base: String, kind: MovedKind| -> Result<(), BridgeError> {
        let to = free_name(data_dir, &base)?;
        let to = to.file_name().and_then(|name| name.to_str()).map(str::to_owned).ok_or_else(|| {
            BridgeError::Invalid(format!("{} has no usable file name.", to.display()))
        })?;
        moves.push(PlannedMove { from: from.to_owned(), to, kind });
        Ok(())
    };
    // The old store's migration backups first, under a name retention does
    // not parse, so the open at the end cannot prune them.
    for backup in migration_backups(data_dir)? {
        let Some(name) = backup.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        planned(name, format!("{name}.before-recovery-{stamp}"), MovedKind::SetAside)?;
    }
    for suffix in SIDE_SUFFIXES.iter().chain(std::iter::once(&"")) {
        let name = format!("{DATABASE_FILE}{suffix}");
        if std::fs::symlink_metadata(data_dir.join(&name)).is_ok() {
            planned(&name, format!("{name}.damaged-{stamp}"), MovedKind::Damaged)?;
        }
    }
    if std::fs::symlink_metadata(data_dir.join(SNAPSHOT_DIR)).is_ok() {
        planned(SNAPSHOT_DIR, format!("{SNAPSHOT_DIR}.before-recovery-{stamp}"), MovedKind::SetAside)?;
    }
    let pending = if restoring {
        let path = free_name(data_dir, &format!(".{DATABASE_FILE}.restoring-{stamp}"))?;
        path.file_name().and_then(|name| name.to_str()).map(str::to_owned)
    } else {
        None
    };
    Ok(Marker {
        choice: choice.as_str().to_owned(),
        stamp: stamp.to_owned(),
        store_device: store_metadata.dev(),
        store_inode: store_metadata.ino(),
        pending,
        moves,
    })
}

/// Write the marker under a draft name, flush it, and rename it into place,
/// so a marker that exists is always whole.
fn write_marker(data_dir: &Path, marker: &Marker) -> Result<(), BridgeError> {
    let bytes = serde_json::to_vec_pretty(marker)
        .map_err(|error| BridgeError::Invalid(format!("Could not write the recovery record: {error}.")))?;
    let draft = free_name(data_dir, &format!(".{RECOVERY_MARKER}-{}.draft", marker.stamp))?;
    if let Err(error) = place_marker(data_dir, &draft, &bytes) {
        // A draft left here is removed by the next recovery.
        std::fs::remove_file(&draft).ok();
        return Err(BridgeError::Invalid(format!(
            "Could not write the recovery record: {error}. Nothing was moved."
        )));
    }
    Ok(())
}

fn place_marker(data_dir: &Path, draft: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(draft)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    rename_no_clobber(draft, &data_dir.join(RECOVERY_MARKER))?;
    sync_directory(data_dir)
}

fn read_marker(data_dir: &Path) -> Result<Marker, BridgeError> {
    let bytes = std::fs::read(data_dir.join(RECOVERY_MARKER))?;
    serde_json::from_slice(&bytes).map_err(|error| BridgeError::Invalid(error.to_string()))
}

fn remove_marker(data_dir: &Path) -> Result<(), BridgeError> {
    std::fs::remove_file(data_dir.join(RECOVERY_MARKER))?;
    sync_directory(data_dir)?;
    Ok(())
}

/// A draft is never the marker: the marker only exists once its draft was
/// whole and renamed. A draft left by a stopped process is removed.
fn remove_marker_drafts(data_dir: &Path) {
    let prefix = format!(".{RECOVERY_MARKER}-");
    for entry in std::fs::read_dir(data_dir).into_iter().flatten().flatten() {
        let is_draft = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".draft"));
        if is_draft && entry.file_type().is_ok_and(|kind| kind.is_file()) {
            std::fs::remove_file(entry.path()).ok();
        }
    }
}

/// Everything after the marker is written, in order.
fn run_recovery(
    data_dir: &Path,
    marker: &Marker,
    snapshot: Option<&RestorableSnapshot>,
    hooks: &Hooks<'_>,
) -> Result<(), Stop> {
    let database = data_dir.join(DATABASE_FILE);
    (hooks.before)(Step::Marker, &data_dir.join(RECOVERY_MARKER))?;
    // The copy needs nothing moved, so it is made and checked first.
    let pending = marker.pending.as_ref().map(|name| data_dir.join(name));
    if let (Some(snapshot), Some(pending)) = (snapshot, &pending) {
        copy_and_check(snapshot, pending, hooks)?;
    }
    (hooks.before)(Step::SetBackupsAside, data_dir)?;
    for entry in marker
        .moves
        .iter()
        .filter(|entry| entry.kind == MovedKind::SetAside && entry.from != SNAPSHOT_DIR)
    {
        rename_planned(data_dir, entry, hooks)?;
    }
    (hooks.before)(Step::MoveSideFiles, data_dir)?;
    for entry in marker.moves.iter().filter(|entry| is_side_file(&entry.from)) {
        rename_planned(data_dir, entry, hooks)?;
    }
    let store_move = marker
        .moves
        .iter()
        .find(|entry| entry.from == DATABASE_FILE)
        .ok_or_else(|| BridgeError::Invalid("The recovery record does not name the store.".into()))?;
    let store_aside = data_dir.join(&store_move.to);
    (hooks.before)(Step::PlaceStore, &database)?;
    match &pending {
        // One exchange puts the restored copy in place, so there is never a
        // moment without a bridge.db; the damaged store then leaves the
        // pending name for its .damaged- one.
        Some(pending) => {
            if (hooks.swap)(pending, &database)? {
                (hooks.before)(Step::AfterSwap, pending)?;
                rename(hooks, pending, &store_aside)?;
            } else {
                rename(hooks, &database, &store_aside)?;
                (hooks.before)(Step::AfterSwap, pending)?;
                rename(hooks, pending, &database)?;
            }
        }
        None => rename(hooks, &database, &store_aside)?,
    }
    // Before the open, so the new store's retention never sees the
    // snapshots taken before the damage.
    (hooks.before)(Step::SetSnapshotsAside, &data_dir.join(SNAPSHOT_DIR))?;
    if let Some(entry) = marker.moves.iter().find(|entry| entry.from == SNAPSHOT_DIR) {
        rename_planned(data_dir, entry, hooks)?;
    }
    // The normal open path: migrations run on a restored store, and a fresh
    // one is created when nothing is there.
    (hooks.before)(Step::Open, &database)?;
    drop(store::open(&database)?);
    sync_directory(data_dir)?;
    (hooks.before)(Step::Finish, data_dir)?;
    Ok(())
}

fn is_side_file(name: &str) -> bool {
    SIDE_SUFFIXES.iter().any(|suffix| name == format!("{DATABASE_FILE}{suffix}"))
}

fn rename_planned(data_dir: &Path, entry: &PlannedMove, hooks: &Hooks<'_>) -> Result<(), BridgeError> {
    rename(hooks, &data_dir.join(&entry.from), &data_dir.join(&entry.to))
}

fn rename(hooks: &Hooks<'_>, from: &Path, to: &Path) -> Result<(), BridgeError> {
    (hooks.rename)(from, to)
        .map_err(|error| BridgeError::Invalid(format!("Could not move {} to {}: {error}.", from.display(), to.display())))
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

/// What an undo could not do, and what it kept.
#[derive(Debug, Default)]
struct UndoReport {
    problems: Vec<String>,
    kept: Vec<PathBuf>,
}

impl UndoReport {
    /// Move whatever is at `path` out of the way under a
    /// `.failed-recovery-<stamp>` name. It came from the attempt.
    fn keep_aside(&mut self, hooks: &Hooks<'_>, data_dir: &Path, path: &Path, stamp: &str) {
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            return;
        };
        self.keep_aside_as(hooks, data_dir, path, name, stamp);
    }

    /// [`UndoReport::keep_aside`] under `name`, for a file that is now at
    /// another name than the one it was made under.
    fn keep_aside_as(&mut self, hooks: &Hooks<'_>, data_dir: &Path, path: &Path, name: &str, stamp: &str) {
        let moved = free_name(data_dir, &format!("{name}.failed-recovery-{stamp}"))
            .map_err(BridgeError::from)
            .and_then(|to| rename(hooks, path, &to).map(|()| to));
        match moved {
            Ok(to) => self.kept.push(to),
            Err(error) => self.problems.push(error.to_string()),
        }
    }
}

/// Undo an attempt from what is on disk and its marker. Safe to run again
/// on a half-undone directory: a rename already undone is skipped. Deletes
/// nothing but the restore's pending copy, which is only ever a copy of a
/// snapshot that is still in its folder.
fn undo(data_dir: &Path, marker: &Marker, hooks: &Hooks<'_>) -> UndoReport {
    let mut report = UndoReport::default();
    let database = data_dir.join(DATABASE_FILE);
    let is_damaged_store = |path: &Path| {
        std::fs::symlink_metadata(path)
            .is_ok_and(|metadata| metadata.dev() == marker.store_device && metadata.ino() == marker.store_inode)
    };
    let pending = marker.pending.as_ref().map(|name| data_dir.join(name));
    let store_aside = marker
        .moves
        .iter()
        .find(|entry| entry.from == DATABASE_FILE)
        .map(|entry| data_dir.join(&entry.to));
    if !is_damaged_store(&database) {
        let found = [pending.clone(), store_aside].into_iter().flatten().find(|path| is_damaged_store(path));
        let Some(found) = found else {
            report.problems.push(format!(
                "the damaged store is no longer under any name the recovery gave it, so {} was left as it is",
                database.display()
            ));
            return report;
        };
        put_store_back(data_dir, &found, marker, hooks, &mut report);
        if !report.problems.is_empty() {
            return report;
        }
    }
    if let Some(pending) = pending.filter(|path| path.exists() && !is_damaged_store(path)) {
        if let Err(error) = std::fs::remove_file(&pending) {
            report.problems.push(format!("the partial copy is left at {}: {error}", pending.display()));
        }
    }
    // Every other rename, last first. A name the attempt filled again is
    // kept aside before the original goes back.
    for entry in marker.moves.iter().rev().filter(|entry| entry.from != DATABASE_FILE) {
        let (from, to) = (data_dir.join(&entry.from), data_dir.join(&entry.to));
        if std::fs::symlink_metadata(&to).is_err() {
            continue;
        }
        if std::fs::symlink_metadata(&from).is_ok() {
            report.keep_aside(hooks, data_dir, &from, &marker.stamp);
        }
        if let Err(error) = rename(hooks, &to, &from) {
            report.problems.push(format!("{} could not be put back: {error}", entry.from));
        }
    }
    // The old backups are back under their names, so any other backup is
    // one the attempt's open made.
    let planned: Vec<PathBuf> = marker.moves.iter().map(|entry| data_dir.join(&entry.from)).collect();
    for backup in migration_backups(data_dir).unwrap_or_default() {
        if !planned.contains(&backup) {
            report.keep_aside(hooks, data_dir, &backup, &marker.stamp);
        }
    }
    if let Err(error) = sync_directory(data_dir) {
        report.problems.push(format!("the data directory could not be synced: {error}"));
    }
    report
}

/// Put the damaged store at `found` back as `bridge.db`. Whatever the
/// attempt left under the store's names (its side files first) is kept
/// aside. Where the platform can, one exchange swaps the damaged store in, so
/// there is never a moment without a `bridge.db`.
fn put_store_back(data_dir: &Path, found: &Path, marker: &Marker, hooks: &Hooks<'_>, report: &mut UndoReport) {
    let database = data_dir.join(DATABASE_FILE);
    for suffix in SIDE_SUFFIXES {
        let side = data_dir.join(format!("{DATABASE_FILE}{suffix}"));
        if std::fs::symlink_metadata(&side).is_ok() {
            report.keep_aside(hooks, data_dir, &side, &marker.stamp);
        }
    }
    if !report.problems.is_empty() {
        return;
    }
    if std::fs::symlink_metadata(&database).is_err() {
        if let Err(error) = rename(hooks, found, &database) {
            report.problems.push(error.to_string());
        }
        return;
    }
    match (hooks.swap)(found, &database) {
        // `found` now holds what the attempt had put in place.
        Ok(true) => report.keep_aside_as(hooks, data_dir, found, DATABASE_FILE, &marker.stamp),
        Ok(false) => {
            report.keep_aside(hooks, data_dir, &database, &marker.stamp);
            if report.problems.is_empty() {
                if let Err(error) = rename(hooks, found, &database) {
                    report.problems.push(error.to_string());
                }
            }
        }
        Err(error) => report.problems.push(format!(
            "{} could not be swapped back into place: {error}",
            found.display()
        )),
    }
}

/// Undo a recovery that failed after its marker was written, and return the
/// error to report. The marker goes only after a clean undo.
fn roll_back(data_dir: &Path, marker: &Marker, hooks: &Hooks<'_>, error: &BridgeError) -> BridgeError {
    let mut report = undo(data_dir, marker, hooks);
    if report.problems.is_empty() {
        if let Err(remove) = remove_marker(data_dir) {
            report.problems.push(format!("the recovery record could not be removed: {remove}"));
        }
    }
    let error = error.to_string();
    let mut message = format!("{}. Recovery stopped and was rolled back", error.trim_end_matches('.'));
    if report.problems.is_empty() {
        message.push_str(": every moved file is back under its original name, so the next start asks again.");
    } else {
        message.push_str(&format!(
            " as far as it could be. {}. Its record {} stays, so the next start asks again \
             and a recovery finishes putting things back first.",
            report.problems.join("; "),
            data_dir.join(RECOVERY_MARKER).display()
        ));
    }
    if !report.kept.is_empty() {
        let kept: Vec<String> = report.kept.iter().map(|path| path.display().to_string()).collect();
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
        match renamex(from, to, libc::RENAME_EXCL) {
            Ok(true) => return Ok(()),
            Ok(false) => {}
            Err(error) => return Err(error),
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

/// Exchange the files at two names in one step. `Ok(false)` where the
/// platform or the volume cannot; nothing has moved then.
#[cfg(target_os = "macos")]
fn swap_names(left: &Path, right: &Path) -> std::io::Result<bool> {
    renamex(left, right, libc::RENAME_SWAP)
}

/// Exchange the files at two names in one step. Not available here, so
/// callers fall back to two renames.
#[cfg(not(target_os = "macos"))]
fn swap_names(_left: &Path, _right: &Path) -> std::io::Result<bool> {
    Ok(false)
}

/// `renamex_np` with `flags`. `Ok(false)` when the volume does not support
/// the flag.
#[cfg(target_os = "macos")]
fn renamex(from: &Path, to: &Path, flags: libc::c_uint) -> std::io::Result<bool> {
    use std::os::unix::ffi::OsStrExt;
    let from_c = std::ffi::CString::new(from.as_os_str().as_bytes())?;
    let to_c = std::ffi::CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: both pointers are NUL-terminated strings that outlive the call.
    let result = unsafe { libc::renamex_np(from_c.as_ptr(), to_c.as_ptr(), flags) };
    if result == 0 {
        return Ok(true);
    }
    let error = std::io::Error::last_os_error();
    if matches!(error.raw_os_error(), Some(libc::ENOTSUP | libc::EINVAL)) {
        return Ok(false);
    }
    Err(error)
}

fn sync_directory(directory: &Path) -> std::io::Result<()> {
    std::fs::File::open(directory)?.sync_all()
}

/// Copy the snapshot to the pending name beside the store, flush it, and
/// check the copy against the manifest. The snapshot itself stays where it
/// is, and nothing is renamed yet.
fn copy_and_check(snapshot: &RestorableSnapshot, pending: &Path, hooks: &Hooks<'_>) -> Result<(), Stop> {
    let directory = pending.parent().unwrap_or_else(|| Path::new("."));
    (hooks.before)(Step::Copy, pending)?;
    std::fs::copy(&snapshot.database_path, pending)?;
    std::fs::OpenOptions::new().write(true).open(pending)?.sync_all()?;
    (hooks.before)(Step::Checksum, pending)?;
    if store::hash_file_streaming(pending)? != snapshot.sha256 {
        return Err(Stop::Fail(BridgeError::Invalid(format!(
            "The copy of {} did not match its checksum.",
            snapshot.database_path.display()
        ))));
    }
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
        let hooks = Hooks { rename: &failing, swap: &swap_names, before: &|_, _| Ok(()) };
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
        let hooks = Hooks { rename: &recording, swap: &swap_names, before: &|_, _| Ok(()) };
        recover_with(data_dir, &lease, RecoveryChoice::StartFresh, &hooks).unwrap();
        assert_eq!(
            order.into_inner(),
            ["bridge.db-wal", "bridge.db-shm", "bridge.db-journal", "bridge.db"],
            "side files first, the store last"
        );
    }

    /// The data directory a stopped or failed recovery works on: a damaged
    /// store with side files, two old migration backups and one snapshot of
    /// three rows.
    struct Scene {
        fixture: tempfile::TempDir,
        lease: DataDirLease,
        originals: Vec<(&'static str, Vec<u8>)>,
        backups: Vec<(String, Vec<u8>)>,
        snapshots_before: Vec<String>,
        before: Vec<String>,
    }

    impl Scene {
        fn new() -> Scene {
            let fixture = tempfile::tempdir().unwrap();
            let data_dir = fixture.path();
            let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
            snapshot(data_dir, 1, 3);
            let backups = old_migration_backups(data_dir);
            let originals = damaged_with_side_files(data_dir);
            let before = listing(data_dir);
            let snapshots_before = snapshot_folder_listing(data_dir);
            Scene { fixture, lease, originals, backups, snapshots_before, before }
        }

        fn dir(&self) -> &Path {
            self.fixture.path()
        }

        /// The directory is as it was before the attempt, apart from what
        /// the attempt made, which is kept under `.failed-recovery-` names.
        fn assert_as_before(&self, case: &str) {
            let data_dir = self.dir();
            let after: Vec<String> = listing(data_dir)
                .into_iter()
                .filter(|name| !name.contains(".failed-recovery-"))
                .collect();
            assert_eq!(after, self.before, "{case}");
            assert!(!interrupted_recovery(data_dir), "{case}: the marker is gone");
            assert!(damaged_names(data_dir).is_empty(), "{case}");
            for (name, bytes) in &self.originals {
                if *name == "bridge.db-shm" {
                    continue; // rebuilt by SQLite on an open attempt
                }
                assert_eq!(&std::fs::read(data_dir.join(name)).unwrap(), bytes, "{case}: {name}");
            }
            for (name, bytes) in &self.backups {
                assert_eq!(&std::fs::read(data_dir.join(name)).unwrap(), bytes, "{case}: {name}");
            }
            assert_eq!(snapshot_folder_listing(data_dir), self.snapshots_before, "{case}");
            let error = open_error(&data_dir.join(DATABASE_FILE));
            assert_eq!(classify(&error), OpenFailure::Damaged, "{case}: the next start asks again");
        }

        /// A finished recovery: the damaged files and old backups kept with
        /// their bytes, the snapshot folder set aside whole, the right store
        /// in place, and nothing of the recovery's own left behind.
        fn assert_recovered(&self, outcome: RecoveryOutcome, choice: RecoveryChoice, case: &str) {
            let data_dir = self.dir();
            let RecoveryOutcome::Recovered { moved_aside, set_aside, restored } = outcome else {
                panic!("{case}: not recovered: {outcome:?}");
            };
            assert_moved_aside(data_dir, &moved_aside, &self.originals);
            for (name, bytes) in &self.backups {
                let kept = set_aside
                    .iter()
                    .find(|path| path.file_name().unwrap().to_str().unwrap().starts_with(&format!("{name}.before-recovery-")))
                    .unwrap_or_else(|| panic!("{case}: {name} was not set aside: {set_aside:?}"));
                assert_eq!(&std::fs::read(kept).unwrap(), bytes, "{case}: {name}");
            }
            let folder = set_aside
                .iter()
                .find(|path| path.file_name().unwrap().to_str().unwrap().starts_with("history-snapshots.before-recovery-"))
                .unwrap_or_else(|| panic!("{case}: the snapshot folder was not set aside"));
            assert_eq!(listing(folder), self.snapshots_before, "{case}");
            assert!(!interrupted_recovery(data_dir), "{case}: the marker is gone");
            let names = listing(data_dir);
            assert!(
                names.iter().all(|name| !name.contains(".restoring-") && !name.ends_with(".draft")),
                "{case}: {names:?}"
            );
            let store = data_dir.join(DATABASE_FILE);
            match choice {
                RecoveryChoice::RestoreSnapshot => {
                    assert!(restored.is_some(), "{case}");
                    assert_eq!(probe_rows(&store), 3, "{case}: the snapshot is in place");
                }
                RecoveryChoice::StartFresh => {
                    assert_eq!(restored, None, "{case}");
                    let fresh = store::open(&store).unwrap();
                    let sessions: i64 = fresh.query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0)).unwrap();
                    assert_eq!(sessions, 0, "{case}");
                }
            }
        }
    }

    fn unsupported_swap(_: &Path, _: &Path) -> std::io::Result<bool> {
        Ok(false)
    }

    const RESTORE_STEPS: [Step; 8] = [
        Step::Copy,
        Step::Checksum,
        Step::SetBackupsAside,
        Step::MoveSideFiles,
        Step::PlaceStore,
        Step::AfterSwap,
        Step::SetSnapshotsAside,
        Step::Open,
    ];
    const FRESH_STEPS: [Step; 5] = [
        Step::SetBackupsAside,
        Step::MoveSideFiles,
        Step::PlaceStore,
        Step::SetSnapshotsAside,
        Step::Open,
    ];

    fn cases(extra: &[Step]) -> Vec<(RecoveryChoice, Step)> {
        let restore = RESTORE_STEPS.iter().chain(extra).map(|step| (RecoveryChoice::RestoreSnapshot, *step));
        let fresh = FRESH_STEPS.iter().chain(extra).map(|step| (RecoveryChoice::StartFresh, *step));
        restore.chain(fresh).collect()
    }

    /// For each step, a failure there undoes everything: every moved file is
    /// back under its original name, the partial copy is gone, whatever the
    /// attempt made is kept under a `.failed-recovery-` name, the marker is
    /// removed, and the next start finds the store damaged again. Run with
    /// the one-step swap and with the two-rename fallback.
    #[test]
    fn a_failure_after_the_move_rolls_back_at_every_step() {
        for swap in [&swap_names as &dyn Fn(&Path, &Path) -> std::io::Result<bool>, &unsupported_swap] {
            for (choice, failing_step) in cases(&[]) {
                let scene = Scene::new();
                let reached = std::cell::Cell::new(false);
                let sabotage = |step: Step, path: &Path| -> Result<(), Stop> {
                    if step != failing_step {
                        return Ok(());
                    }
                    reached.set(true);
                    match step {
                        // A copy that died halfway.
                        Step::Copy => {
                            std::fs::write(path, b"half a copy")?;
                            Err(Stop::Fail(BridgeError::Invalid("injected copy failure".into())))
                        }
                        // A copy whose bytes changed: the real checksum rejects it.
                        Step::Checksum => Ok(std::fs::write(path, noise(8192, 5))?),
                        // The store in place does not open: the real open fails.
                        Step::Open => Ok(std::fs::write(path, noise(64 * 1024, 9))?),
                        _ => Err(Stop::Fail(BridgeError::Invalid("injected failure".into()))),
                    }
                };
                let hooks = Hooks { rename: &rename_no_clobber, swap, before: &sabotage };
                let error = recover_with(scene.dir(), &scene.lease, choice, &hooks).unwrap_err();
                let case = format!("{choice:?} failing at {failing_step:?}: {error}");
                assert!(reached.get(), "{case}");
                assert!(error.to_string().contains("rolled back"), "{case}");
                assert!(!error.to_string().contains("as far as it could"), "{case}");
                scene.assert_as_before(&case);
            }
        }
    }

    /// A process stopped at any step (the test abandons the recovery there,
    /// leaving the directory exactly as a kill would) comes back as damage on
    /// the next start, and the recovery the person then chooses undoes the
    /// stopped attempt and finishes with the right store.
    #[test]
    fn a_stop_at_any_step_leads_to_a_prompt_and_then_a_correct_store() {
        for swap in [&swap_names as &dyn Fn(&Path, &Path) -> std::io::Result<bool>, &unsupported_swap] {
            for (choice, stopping_step) in cases(&[Step::Marker, Step::Finish]) {
                let scene = Scene::new();
                let stop = |step: Step, path: &Path| -> Result<(), Stop> {
                    if step != stopping_step {
                        return Ok(());
                    }
                    if step == Step::Copy {
                        std::fs::write(path, b"half a copy")?;
                    }
                    Err(Stop::Abandon)
                };
                let hooks = Hooks { rename: &rename_no_clobber, swap, before: &stop };
                let case = format!("{choice:?} stopped at {stopping_step:?}");
                recover_with(scene.dir(), &scene.lease, choice, &hooks).unwrap_err();
                assert!(interrupted_recovery(scene.dir()), "{case}: the marker stays");
                let error = refuse_interrupted_recovery(scene.dir()).unwrap_err();
                assert_eq!(classify(&error), OpenFailure::Damaged, "{case}: the next start asks");
                assert_eq!(
                    restorable_snapshot(scene.dir()).map(|found| found.created_at),
                    Some("2026-01-01T00:00:00+00:00".to_owned()),
                    "{case}: the prompt still offers the snapshot"
                );

                let outcome = recover(scene.dir(), &scene.lease, choice)
                    .unwrap_or_else(|error| panic!("{case}: {error}"));
                scene.assert_recovered(outcome, choice, &case);
            }
        }
    }

    #[test]
    fn a_failure_during_the_rollback_keeps_the_marker() {
        let scene = Scene::new();
        let refuse_wal_put_back = |from: &Path, to: &Path| {
            if from.file_name().unwrap().to_str().unwrap().starts_with("bridge.db-wal.damaged-") {
                return Err(std::io::Error::other("injected put-back failure"));
            }
            rename_no_clobber(from, to)
        };
        let fail_open = |step: Step, _: &Path| -> Result<(), Stop> {
            if step == Step::Open {
                return Err(Stop::Fail(BridgeError::Invalid("injected failure".into())));
            }
            Ok(())
        };
        let hooks = Hooks { rename: &refuse_wal_put_back, swap: &swap_names, before: &fail_open };
        let error = recover_with(scene.dir(), &scene.lease, RecoveryChoice::RestoreSnapshot, &hooks).unwrap_err();
        assert!(error.to_string().contains("as far as it could"), "{error}");
        assert!(error.to_string().contains(RECOVERY_MARKER), "{error}");
        assert!(interrupted_recovery(scene.dir()), "the marker stays");
        let error = refuse_interrupted_recovery(scene.dir()).unwrap_err();
        assert_eq!(classify(&error), OpenFailure::Damaged);

        let outcome = recover(scene.dir(), &scene.lease, RecoveryChoice::RestoreSnapshot).unwrap();
        scene.assert_recovered(outcome, RecoveryChoice::RestoreSnapshot, "after a failed rollback");
    }

    #[test]
    fn an_interrupted_recovery_boots_as_damaged_and_creates_nothing() {
        // Boot re-registers the process-wide managed root; hold the shared
        // lock so tests that count walks under that root are not perturbed.
        let _managed_root_guard = crate::managed_runtime::MANAGED_ROOT_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        // Stopped with no store in place, and stopped with a new store made
        // but not yet confirmed.
        for (stopping_step, store_in_place) in [(Step::SetSnapshotsAside, false), (Step::Finish, true)] {
            let scene = Scene::new();
            let stop = |step: Step, _: &Path| -> Result<(), Stop> {
                if step == stopping_step {
                    return Err(Stop::Abandon);
                }
                Ok(())
            };
            let hooks = Hooks { rename: &rename_no_clobber, swap: &swap_names, before: &stop };
            recover_with(scene.dir(), &scene.lease, RecoveryChoice::StartFresh, &hooks).unwrap_err();
            let store = scene.dir().join(DATABASE_FILE);
            assert_eq!(store.exists(), store_in_place, "{stopping_step:?}");
            let before = listing(scene.dir());
            let store_bytes = std::fs::read(&store).ok();
            let error = match crate::BridgeCore::boot(crate::BootConfig {
                data_dir: scene.dir().to_path_buf(),
                browser_extension_path: scene.dir().join("no-extension"),
                events: None,
            }) {
                Ok(_) => panic!("{stopping_step:?}: an interrupted recovery booted"),
                Err(error) => error,
            };
            assert!(matches!(error, BridgeError::DatabaseDamaged(_)), "{error}");
            assert!(error.to_string().contains("stopped before it finished"), "{error}");
            assert_eq!(listing(scene.dir()), before, "{stopping_step:?}: boot touched nothing");
            assert_eq!(std::fs::read(&store).ok(), store_bytes, "{stopping_step:?}");
        }
    }

    #[test]
    fn the_swap_leaves_the_damaged_store_at_its_damaged_name() {
        let scene = Scene::new();
        let store = scene.dir().join(DATABASE_FILE);
        let original = std::fs::metadata(&store).unwrap().ino();
        let seen_at_open = std::cell::RefCell::new(None);
        let check_open = |step: Step, _: &Path| -> Result<(), Stop> {
            if step == Step::Open {
                // The snapshots are already set aside when the store opens.
                *seen_at_open.borrow_mut() = Some((
                    scene.dir().join(SNAPSHOT_DIR).exists(),
                    snapshot_folders_kept_by_recovery(scene.dir()).len(),
                ));
            }
            Ok(())
        };
        let hooks = Hooks { rename: &rename_no_clobber, swap: &swap_names, before: &check_open };
        let outcome = recover_with(scene.dir(), &scene.lease, RecoveryChoice::RestoreSnapshot, &hooks).unwrap();
        assert_eq!(seen_at_open.into_inner(), Some((false, 1)), "snapshots set aside before the open");
        let RecoveryOutcome::Recovered { moved_aside, .. } = &outcome else {
            panic!("not recovered: {outcome:?}");
        };
        let aside = moved_aside
            .iter()
            .find(|path| path.file_name().unwrap().to_str().unwrap().starts_with("bridge.db.damaged-"))
            .unwrap();
        assert_eq!(std::fs::metadata(aside).unwrap().ino(), original, "the damaged store itself, renamed");
        assert_ne!(std::fs::metadata(&store).unwrap().ino(), original);
        scene.assert_recovered(outcome, RecoveryChoice::RestoreSnapshot, "swap");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_swap_exchanges_two_files_in_one_step() {
        let fixture = tempfile::tempdir().unwrap();
        let left = fixture.path().join("left");
        let right = fixture.path().join("right");
        std::fs::write(&left, b"left").unwrap();
        std::fs::write(&right, b"right").unwrap();
        assert!(swap_names(&left, &right).unwrap(), "the temporary volume supports RENAME_SWAP");
        assert_eq!(std::fs::read(&left).unwrap(), b"right");
        assert_eq!(std::fs::read(&right).unwrap(), b"left");
    }

    #[test]
    fn a_kept_snapshot_folder_is_found_for_the_prompt() {
        let fixture = tempfile::tempdir().unwrap();
        assert!(snapshot_folders_kept_by_recovery(fixture.path()).is_empty());
        let kept = fixture.path().join("history-snapshots.before-recovery-20260101T000000000000Z");
        std::fs::create_dir(&kept).unwrap();
        std::fs::write(fixture.path().join("history-snapshots.before-recovery-file"), b"").unwrap();
        assert_eq!(snapshot_folders_kept_by_recovery(fixture.path()), [kept]);
        assert_eq!(restorable_snapshot(fixture.path()), None);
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
