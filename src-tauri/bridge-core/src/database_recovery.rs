use crate::ownership::DataDirLease;
use crate::{store, BridgeError};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub const DATABASE_FILE: &str = "bridge.db";

pub const SNAPSHOT_DIR: &str = "history-snapshots";

pub const RECOVERY_FLAG: &str = "--recover-database";

pub const DAMAGED_DATABASE_EXIT_CODE: u8 = 65;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenFailure {
    Damaged,
    Other,
}

pub fn classify(error: &BridgeError) -> OpenFailure {
    match error {
        BridgeError::DatabaseDamaged(_) => OpenFailure::Damaged,
        BridgeError::Db(error) if is_damage_code(error) => OpenFailure::Damaged,
        _ => OpenFailure::Other,
    }
}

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

pub fn mark_damage(error: BridgeError) -> BridgeError {
    match error {
        BridgeError::Db(error) if is_damage_code(&error) => BridgeError::DatabaseDamaged(error),
        other => other,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryChoice {
    RestoreSnapshot,
    StartFresh,
}

impl RecoveryChoice {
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestorableSnapshot {
    pub database_path: PathBuf,
    pub manifest_path: PathBuf,
    pub created_at: String,
    sha256: String,
}

pub fn newest_restorable_snapshot(snapshot_dir: &Path) -> Option<RestorableSnapshot> {
    let mut pairs = store::valid_snapshot_pairs(snapshot_dir);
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecoveryOutcome {
    NotDamaged {
        kept_from_stopped_attempt: Vec<PathBuf>,
    },
    Recovered {
        kept_from_stopped_attempt: Vec<PathBuf>,
        moved_aside: Vec<PathBuf>,
        set_aside: Vec<PathBuf>,
        restored: Option<RestorableSnapshot>,
    },
}

pub const RECOVERY_FINISHED_LINE: &str = "bridged: database recovery finished";

pub const KEPT_LINE_PREFIX: &str = "bridged: kept from the recovery that had stopped: ";

pub fn kept_paths_in_log(log: &str) -> Vec<PathBuf> {
    log.lines()
        .filter_map(|line| line.strip_prefix(KEPT_LINE_PREFIX))
        .map(PathBuf::from)
        .collect()
}

pub fn recovery_finished_in_log(log: &str) -> bool {
    log.lines().any(|line| line.trim_end() == RECOVERY_FINISHED_LINE)
}

pub const RECOVERY_MARKER: &str = "bridge.db.recovering";

pub fn interrupted_recovery(data_dir: &Path) -> bool {
    std::fs::symlink_metadata(data_dir.join(RECOVERY_MARKER)).is_ok()
}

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

pub fn restorable_snapshot(data_dir: &Path) -> Option<RestorableSnapshot> {
    if !interrupted_recovery(data_dir) {
        return newest_restorable_snapshot(&data_dir.join(SNAPSHOT_DIR));
    }
    let marker = read_marker(data_dir).ok()?;
    let folder = match marker.moves.iter().find(|entry| entry.from == SNAPSHOT_DIR) {
        Some(entry) if std::fs::symlink_metadata(data_dir.join(&entry.to)).is_ok() => data_dir.join(&entry.to),
        _ => data_dir.join(SNAPSHOT_DIR),
    };
    newest_restorable_snapshot(&folder)
}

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
            heartbeat: MARKER_HEARTBEAT,
            rename: &rename_no_clobber,
            swap: &swap_names,
            before: &|_, _| Ok(()),
        },
    )
}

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
    Opened,
    Finish,
    UndoAfterSwap,
}

#[derive(Debug)]
enum Stop {
    Fail(BridgeError),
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

struct Hooks<'a> {
    heartbeat: std::time::Duration,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PlannedMove {
    from: String,
    to: String,
    kind: MovedKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Marker {
    choice: String,
    stamp: String,
    store: StoreIdentity,
    pending: Option<String>,
    moves: Vec<PlannedMove>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct StoreIdentity {
    inode: u64,
    size: u64,
    head_sha256: String,
}

const IDENTITY_HEAD_BYTES: u64 = 4096;

impl StoreIdentity {
    fn of(path: &Path) -> std::io::Result<StoreIdentity> {
        use sha2::{Digest, Sha256};
        use std::io::Read;
        let metadata = std::fs::symlink_metadata(path)?;
        let mut head = Vec::new();
        std::fs::File::open(path)?.take(IDENTITY_HEAD_BYTES).read_to_end(&mut head)?;
        Ok(StoreIdentity {
            inode: metadata.ino(),
            size: metadata.len(),
            head_sha256: format!("{:x}", Sha256::digest(&head)),
        })
    }

    fn matches(&self, path: &Path) -> bool {
        StoreIdentity::of(path).is_ok_and(|found| found == *self)
    }
}

const SIDE_SUFFIXES: [&str; 3] = ["-wal", "-shm", "-journal"];

const KEPT_COPY_NAME: &str = "bridge.db.restore-copy";

fn recover_with(
    data_dir: &Path,
    lease: &DataDirLease,
    choice: RecoveryChoice,
    hooks: &Hooks<'_>,
) -> Result<RecoveryOutcome, BridgeError> {
    require_lease(data_dir, lease)?;
    remove_marker_drafts(data_dir);
    if !interrupted_recovery(data_dir) {
        return recover_now(data_dir, choice, hooks, Vec::new());
    }
    let kept = finish_interrupted_recovery(data_dir, hooks)?;
    recover_now(data_dir, choice, hooks, kept.clone()).map_err(|error| after_undo(&error, &kept))
}

fn after_undo(error: &BridgeError, kept: &[PathBuf]) -> BridgeError {
    let message = error.to_string().replace("Nothing was moved.", "Nothing else was moved.");
    BridgeError::Invalid(format!(
        "{} A recovery that had stopped earlier was undone first, so the damaged files are back under \
         their names.{}",
        message.trim_end(),
        kept_sentence(kept)
    ))
}

fn kept_sentence(kept: &[PathBuf]) -> String {
    if kept.is_empty() {
        return String::new();
    }
    let kept: Vec<String> = kept.iter().map(|path| path.display().to_string()).collect();
    format!(" What that attempt had made is kept at {}.", kept.join(", "))
}

fn recover_now(
    data_dir: &Path,
    choice: RecoveryChoice,
    hooks: &Hooks<'_>,
    kept_from_stopped_attempt: Vec<PathBuf>,
) -> Result<RecoveryOutcome, BridgeError> {
    let database = data_dir.join(DATABASE_FILE);
    if !database.try_exists()? {
        return Ok(RecoveryOutcome::NotDamaged { kept_from_stopped_attempt });
    }
    match store::open(&database) {
        Ok(connection) => {
            drop(connection);
            return Ok(RecoveryOutcome::NotDamaged { kept_from_stopped_attempt });
        }
        Err(error) if classify(&error) == OpenFailure::Damaged => {}
        Err(error) => return Err(error),
    }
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
    Ok(outcome(data_dir, &marker, snapshot, kept_from_stopped_attempt))
}

fn finish_interrupted_recovery(data_dir: &Path, hooks: &Hooks<'_>) -> Result<Vec<PathBuf>, BridgeError> {
    let marker = read_marker(data_dir).map_err(|error| {
        BridgeError::Invalid(format!(
            "An earlier recovery stopped before it finished, and its record {} could not be read \
             ({error}). Nothing was moved. The data directory guide says how to finish it by hand.",
            data_dir.join(RECOVERY_MARKER).display()
        ))
    })?;
    refuse_if_used_since(data_dir, &marker)?;
    let report = undo(data_dir, &marker, hooks);
    if !report.problems.is_empty() {
        return Err(BridgeError::Invalid(format!(
            "An earlier recovery stopped before it finished, and putting its files back did not fully \
             work: {}. Its record stays, so the next start asks again.{}",
            report.problems.join("; "),
            kept_sentence(&report.kept)
        )));
    }
    remove_marker(data_dir)?;
    Ok(report.kept)
}

const OWN_WRITE_ALLOWANCE: std::time::Duration = std::time::Duration::from_secs(60);

const MARKER_HEARTBEAT: std::time::Duration = std::time::Duration::from_secs(10);

fn with_marker_heartbeat<T>(data_dir: &Path, interval: std::time::Duration, work: impl FnOnce() -> T) -> T {
    use std::sync::atomic::{AtomicBool, Ordering};
    struct EndBeat<'a> {
        done: &'a AtomicBool,
        beat: std::thread::Thread,
    }
    impl Drop for EndBeat<'_> {
        fn drop(&mut self) {
            self.done.store(true, Ordering::SeqCst);
            self.beat.unpark();
        }
    }
    let done = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let beat = scope.spawn(|| loop {
            std::thread::park_timeout(interval);
            if done.load(Ordering::SeqCst) {
                break;
            }
            touch_marker(data_dir).ok();
        });
        let _end = EndBeat { done: &done, beat: beat.thread().clone() };
        work()
    })
}

fn refuse_if_used_since(data_dir: &Path, marker: &Marker) -> Result<(), BridgeError> {
    let database = data_dir.join(DATABASE_FILE);
    if marker.store.matches(&database) || !opens_cleanly(&database) {
        return Ok(());
    }
    let record = data_dir.join(RECOVERY_MARKER);
    let recorded = std::fs::metadata(&record)?.modified()?;
    let changed = [DATABASE_FILE.to_owned(), format!("{DATABASE_FILE}-wal")]
        .iter()
        .filter_map(|name| std::fs::metadata(data_dir.join(name)).and_then(|metadata| metadata.modified()).ok())
        .max();
    match changed {
        Some(changed) if changed > recorded + OWN_WRITE_ALLOWANCE => Err(BridgeError::Invalid(format!(
            "An earlier recovery stopped before it finished, but {} opens and was changed after that \
             recovery's record {} was written, most likely by a Bridge build that does not know the \
             record. Bridge does not move a store that may hold newer work on its own, so nothing was \
             moved. The data directory guide (\"If recovery is stopped midway\") says how to choose by \
             hand which store to keep.",
            database.display(),
            record.display()
        ))),
        _ => Ok(()),
    }
}

fn opens_cleanly(path: &Path) -> bool {
    Connection::open_with_flags(
        immutable_uri(path),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .and_then(|connection| connection.query_row("SELECT COUNT(*) FROM sqlite_master", [], |row| row.get::<_, i64>(0)))
    .is_ok()
}

fn touch_marker(data_dir: &Path) -> std::io::Result<()> {
    let file = std::fs::OpenOptions::new().write(true).open(data_dir.join(RECOVERY_MARKER))?;
    file.set_modified(std::time::SystemTime::now())?;
    file.sync_all()
}

fn outcome(
    data_dir: &Path,
    marker: &Marker,
    snapshot: Option<RestorableSnapshot>,
    kept_from_stopped_attempt: Vec<PathBuf>,
) -> RecoveryOutcome {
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
        kept_from_stopped_attempt,
        moved_aside: paths(MovedKind::Damaged),
        set_aside: paths(MovedKind::SetAside),
        restored,
    }
}

fn require_lease(data_dir: &Path, lease: &DataDirLease) -> Result<(), BridgeError> {
    let same_directory = |left: &Path, right: &Path| {
        matches!((left.canonicalize(), right.canonicalize()), (Ok(left), Ok(right)) if left == right)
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

fn plan(data_dir: &Path, choice: RecoveryChoice, stamp: &str, restoring: bool) -> Result<Marker, BridgeError> {
    let store = StoreIdentity::of(&data_dir.join(DATABASE_FILE))?;
    let mut moves = Vec::new();
    let planned = |from: &str, base: String, kind: MovedKind| -> Result<PlannedMove, BridgeError> {
        let to = free_name(data_dir, &base)?;
        let to = to.file_name().and_then(|name| name.to_str()).map(str::to_owned).ok_or_else(|| {
            BridgeError::Invalid(format!("{} has no usable file name.", to.display()))
        })?;
        Ok(PlannedMove { from: from.to_owned(), to, kind })
    };
    for backup in migration_backups(data_dir)? {
        let Some(name) = backup.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        moves.push(planned(name, format!("{name}.before-recovery-{stamp}"), MovedKind::SetAside)?);
    }
    let store_names = present_store_names(data_dir);
    let tail = free_group_tail(data_dir, &store_names, &format!(".damaged-{stamp}"))?;
    for name in store_names {
        let to = format!("{name}{tail}");
        moves.push(PlannedMove { from: name, to, kind: MovedKind::Damaged });
    }
    if std::fs::symlink_metadata(data_dir.join(SNAPSHOT_DIR)).is_ok() {
        moves.push(planned(SNAPSHOT_DIR, format!("{SNAPSHOT_DIR}.before-recovery-{stamp}"), MovedKind::SetAside)?);
    }
    let pending = if restoring {
        let path = free_name(data_dir, &format!(".{DATABASE_FILE}.restoring-{stamp}"))?;
        path.file_name().and_then(|name| name.to_str()).map(str::to_owned)
    } else {
        None
    };
    Ok(Marker { choice: choice.as_str().to_owned(), stamp: stamp.to_owned(), store, pending, moves })
}

fn present_store_names(data_dir: &Path) -> Vec<String> {
    SIDE_SUFFIXES
        .iter()
        .chain(std::iter::once(&""))
        .map(|suffix| format!("{DATABASE_FILE}{suffix}"))
        .filter(|name| std::fs::symlink_metadata(data_dir.join(name)).is_ok())
        .collect()
}

fn free_group_tail(data_dir: &Path, names: &[String], tail: &str) -> std::io::Result<String> {
    for attempt in 1..=1000_u32 {
        let candidate = if attempt == 1 { tail.to_owned() } else { format!("{tail}-{attempt}") };
        if names
            .iter()
            .all(|name| std::fs::symlink_metadata(data_dir.join(format!("{name}{candidate}"))).is_err())
        {
            return Ok(candidate);
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "every moved-aside name is taken",
    ))
}

fn write_marker(data_dir: &Path, marker: &Marker) -> Result<(), BridgeError> {
    let bytes = serde_json::to_vec_pretty(marker)
        .map_err(|error| BridgeError::Invalid(format!("Could not write the recovery record: {error}.")))?;
    let draft = free_name(data_dir, &format!(".{RECOVERY_MARKER}-{}.draft", marker.stamp))?;
    if let Err(error) = place_marker(data_dir, &draft, &bytes) {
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
    let marker: Marker = serde_json::from_slice(&bytes).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    check_marker(&marker).map_err(BridgeError::Invalid)?;
    Ok(marker)
}

fn check_marker(marker: &Marker) -> Result<(), String> {
    if chrono::NaiveDateTime::parse_from_str(&marker.stamp, store::MIGRATION_BACKUP_TIMESTAMP_FORMAT).is_err() {
        return Err(format!("its time {:?} is not one recovery writes", marker.stamp));
    }
    if RecoveryChoice::parse(&marker.choice).is_none() {
        return Err(format!("its choice {:?} is unknown", marker.choice));
    }
    if let Some(pending) = &marker.pending {
        plain_name(pending)?;
        if !pending.starts_with(&format!(".{DATABASE_FILE}.restoring-")) {
            return Err(format!("its pending name {pending:?} is not a restore copy"));
        }
    }
    for entry in &marker.moves {
        plain_name(&entry.from)?;
        plain_name(&entry.to)?;
        let movable = entry.from == DATABASE_FILE
            || is_side_file(&entry.from)
            || entry.from == SNAPSHOT_DIR
            || entry.from.starts_with(&format!("{DATABASE_FILE}.backup-"));
        if !movable {
            return Err(format!("{:?} is not one of the store's files", entry.from));
        }
        let to_ok = [".damaged-", ".before-recovery-"]
            .iter()
            .any(|ending| entry.to.starts_with(&format!("{}{ending}", entry.from)));
        if !to_ok {
            return Err(format!("{:?} is not a name recovery moves {:?} to", entry.to, entry.from));
        }
    }
    Ok(())
}

fn plain_name(name: &str) -> Result<(), String> {
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) if !name.contains('/') => Ok(()),
        _ => Err(format!("{name:?} is not a plain file name")),
    }
}

fn remove_marker(data_dir: &Path) -> Result<(), BridgeError> {
    std::fs::remove_file(data_dir.join(RECOVERY_MARKER))?;
    sync_directory(data_dir)?;
    Ok(())
}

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

fn run_recovery(
    data_dir: &Path,
    marker: &Marker,
    snapshot: Option<&RestorableSnapshot>,
    hooks: &Hooks<'_>,
) -> Result<(), Stop> {
    let database = data_dir.join(DATABASE_FILE);
    (hooks.before)(Step::Marker, &data_dir.join(RECOVERY_MARKER))?;
    let pending = marker.pending.as_ref().map(|name| data_dir.join(name));
    if let (Some(snapshot), Some(pending)) = (snapshot, &pending) {
        copy_and_check(snapshot, pending, hooks)?;
        touch_marker(data_dir)?;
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
    (hooks.before)(Step::SetSnapshotsAside, &data_dir.join(SNAPSHOT_DIR))?;
    if let Some(entry) = marker.moves.iter().find(|entry| entry.from == SNAPSHOT_DIR) {
        rename_planned(data_dir, entry, hooks)?;
    }
    with_marker_heartbeat(data_dir, hooks.heartbeat, || -> Result<(), Stop> {
        (hooks.before)(Step::Open, &database)?;
        drop(store::open(&database)?);
        (hooks.before)(Step::Opened, &database)
    })?;
    touch_marker(data_dir)?;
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

#[derive(Debug, Default)]
struct UndoReport {
    problems: Vec<String>,
    kept: Vec<PathBuf>,
}

impl UndoReport {
    fn keep_aside(&mut self, hooks: &Hooks<'_>, data_dir: &Path, path: &Path, stamp: &str) {
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            return;
        };
        self.keep_aside_as(hooks, data_dir, path, name, stamp);
    }

    fn keep_aside_as(&mut self, hooks: &Hooks<'_>, data_dir: &Path, path: &Path, name: &str, stamp: &str) {
        let moved = free_name(data_dir, &format!("{name}.failed-recovery-{stamp}"))
            .map_err(BridgeError::from)
            .and_then(|to| rename(hooks, path, &to).map(|()| to));
        match moved {
            Ok(to) => self.kept.push(to),
            Err(error) => self.problems.push(error.to_string()),
        }
    }

    fn keep_at(&mut self, hooks: &Hooks<'_>, path: &Path, to: PathBuf) {
        match rename(hooks, path, &to) {
            Ok(()) => self.kept.push(to),
            Err(error) => self.problems.push(error.to_string()),
        }
    }

    fn stopped(&mut self, stop: Stop) {
        match stop {
            Stop::Fail(error) => self.problems.push(error.to_string()),
            Stop::Abandon => self.problems.push("the undo was abandoned".into()),
        }
    }
}

fn undo(data_dir: &Path, marker: &Marker, hooks: &Hooks<'_>) -> UndoReport {
    let mut report = UndoReport::default();
    let database = data_dir.join(DATABASE_FILE);
    let pending = marker.pending.as_ref().map(|name| data_dir.join(name));
    let store_aside = marker
        .moves
        .iter()
        .find(|entry| entry.from == DATABASE_FILE)
        .map(|entry| data_dir.join(&entry.to));
    if !marker.store.matches(&database) {
        let found = [pending.clone(), store_aside].into_iter().flatten().find(|path| marker.store.matches(path));
        let Some(found) = found else {
            report.problems.push(format!(
                "the damaged store is not under any name the recovery gave it, so {} was left as it is. \
                 A data folder moved to another disk, copied, or restored from a backup since the recovery \
                 stopped is the likely cause: a copy gets new file identities. The data directory guide \
                 says how to finish by hand",
                database.display()
            ));
            return report;
        };
        put_store_back(data_dir, &found, marker, hooks, &mut report);
        if !report.problems.is_empty() {
            return report;
        }
    }
    if let Some(pending) =
        pending.filter(|path| std::fs::symlink_metadata(path).is_ok() && !marker.store.matches(path))
    {
        report.keep_aside_as(hooks, data_dir, &pending, KEPT_COPY_NAME, &marker.stamp);
    }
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

fn put_store_back(data_dir: &Path, found: &Path, marker: &Marker, hooks: &Hooks<'_>, report: &mut UndoReport) {
    let database = data_dir.join(DATABASE_FILE);
    let names = present_store_names(data_dir);
    let tail = match free_group_tail(data_dir, &names, &format!(".failed-recovery-{}", marker.stamp)) {
        Ok(tail) => tail,
        Err(error) => {
            report.problems.push(error.to_string());
            return;
        }
    };
    for side in names.iter().filter(|name| is_side_file(name)) {
        report.keep_at(hooks, &data_dir.join(side), data_dir.join(format!("{side}{tail}")));
    }
    if !report.problems.is_empty() {
        return;
    }
    let kept_store = data_dir.join(format!("{DATABASE_FILE}{tail}"));
    if std::fs::symlink_metadata(&database).is_err() {
        if let Err(error) = rename(hooks, found, &database) {
            report.problems.push(error.to_string());
        }
        return;
    }
    match (hooks.swap)(found, &database) {
        Ok(true) => {
            if let Err(stop) = (hooks.before)(Step::UndoAfterSwap, found) {
                report.stopped(stop);
                return;
            }
            report.keep_at(hooks, found, kept_store);
        }
        Ok(false) => {
            report.keep_at(hooks, &database, kept_store);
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

fn roll_back(data_dir: &Path, marker: &Marker, hooks: &Hooks<'_>, error: &BridgeError) -> BridgeError {
    touch_marker(data_dir).ok();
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

#[cfg(target_os = "macos")]
fn swap_names(left: &Path, right: &Path) -> std::io::Result<bool> {
    renamex(left, right, libc::RENAME_SWAP)
}

#[cfg(not(target_os = "macos"))]
fn swap_names(_left: &Path, _right: &Path) -> std::io::Result<bool> {
    Ok(false)
}

#[cfg(target_os = "macos")]
fn renamex(from: &Path, to: &Path, flags: libc::c_uint) -> std::io::Result<bool> {
    use std::os::unix::ffi::OsStrExt;
    let from_c = std::ffi::CString::new(from.as_os_str().as_bytes())?;
    let to_c = std::ffi::CString::new(to.as_os_str().as_bytes())?;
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

fn copy_and_check(snapshot: &RestorableSnapshot, pending: &Path, hooks: &Hooks<'_>) -> Result<(), Stop> {
    let directory = pending.parent().unwrap_or_else(|| Path::new("."));
    (hooks.before)(Step::Copy, pending)?;
    let mut source = std::fs::File::open(&snapshot.database_path)?;
    let mut copy = std::fs::OpenOptions::new().write(true).create_new(true).open(pending)?;
    std::io::copy(&mut source, &mut copy)?;
    copy.sync_all()?;
    drop(copy);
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
            Ok(_) => return,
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
        let mut bytes = std::fs::read(&bad_checksum.database_path).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        std::fs::write(&bad_checksum.database_path, bytes).unwrap();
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
        let RecoveryOutcome::Recovered { moved_aside, restored, set_aside, .. } = outcome else {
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
        let RecoveryOutcome::Recovered { moved_aside, restored, set_aside, .. } = outcome else {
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
        let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &failing, swap: &swap_names, before: &|_, _| Ok(()) };
        let error = recover_with(data_dir, &lease, RecoveryChoice::RestoreSnapshot, &hooks).unwrap_err();
        assert!(error.to_string().contains("injected"), "{error}");
        assert!(error.to_string().contains("rolled back"), "{error}");
        let kept: Vec<String> =
            listing(data_dir).into_iter().filter(|name| name.contains(".failed-recovery-")).collect();
        assert_eq!(kept.len(), 1, "{kept:?}");
        assert!(kept[0].starts_with(&format!("{KEPT_COPY_NAME}.failed-recovery-")), "{kept:?}");
        assert!(error.to_string().contains(&kept[0]), "{error}");
        let others: Vec<String> =
            listing(data_dir).into_iter().filter(|name| !name.contains(".failed-recovery-")).collect();
        assert_eq!(others, before, "nothing else changed");
        for (name, bytes) in &originals {
            if *name == "bridge.db-shm" {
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
            return;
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
            assert_eq!(recover(data_dir, &lease, choice).unwrap(), RecoveryOutcome::NotDamaged { kept_from_stopped_attempt: Vec::new() });
            assert!(damaged_names(data_dir).is_empty(), "{:?}", listing(data_dir));
            assert_eq!(probe_rows(&path), 400, "the store kept its rows");
        }
    }

    #[test]
    fn a_draft_record_left_by_a_stop_is_removed() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let lease = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        healthy_store(data_dir);
        let draft = format!(".{RECOVERY_MARKER}-20260101T000000000000Z.draft");
        std::fs::write(data_dir.join(&draft), b"{\"half\":").unwrap();
        let kept = [
            format!(".{RECOVERY_MARKER}-20260101T000000000000Z.json"),
            format!("{RECOVERY_MARKER}-20260101T000000000000Z.draft"),
        ];
        for name in &kept {
            std::fs::write(data_dir.join(name), b"not a draft").unwrap();
        }
        let folder = format!(".{RECOVERY_MARKER}-folder.draft");
        std::fs::create_dir(data_dir.join(&folder)).unwrap();

        recover(data_dir, &lease, RecoveryChoice::StartFresh).unwrap();
        let names = listing(data_dir);
        assert!(!names.contains(&draft), "the draft is removed: {names:?}");
        for name in kept.iter().chain([&folder]) {
            assert!(names.contains(name), "{name} stays: {names:?}");
        }
        assert!(!interrupted_recovery(data_dir), "a draft never counts as the record");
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

    #[test]
    fn the_lease_counts_for_the_same_directory_under_another_path() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path().join("data");
        std::fs::create_dir(&data_dir).unwrap();
        let link = fixture.path().join("data-link");
        std::os::unix::fs::symlink(&data_dir, &link).unwrap();
        let lease = DataDirLease::acquire(&data_dir, OwnerKind::Daemon).unwrap();
        damaged_with_side_files(&data_dir);
        let outcome = recover(&link, &lease, RecoveryChoice::StartFresh).unwrap();
        assert!(matches!(outcome, RecoveryOutcome::Recovered { .. }), "{outcome:?}");
    }

    #[test]
    fn a_lease_for_another_directory_is_refused_even_while_this_one_is_held() {
        let fixture = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        let _held = DataDirLease::acquire(data_dir, OwnerKind::Daemon).unwrap();
        let elsewhere = DataDirLease::acquire(other.path(), OwnerKind::Daemon).unwrap();
        damaged_with_side_files(data_dir);
        let before = listing(data_dir);
        let error = recover(data_dir, &elsewhere, RecoveryChoice::StartFresh).unwrap_err();
        assert!(error.to_string().contains("own the data directory"), "{error}");
        assert_eq!(listing(data_dir), before);
    }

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
            assert!(data_dir.join(DATABASE_FILE).exists(), "the store moved before {from:?}");
            order.borrow_mut().push(from.file_name().unwrap().to_string_lossy().into_owned());
            rename_no_clobber(from, to)
        };
        let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &recording, swap: &swap_names, before: &|_, _| Ok(()) };
        recover_with(data_dir, &lease, RecoveryChoice::StartFresh, &hooks).unwrap();
        assert_eq!(
            order.into_inner(),
            ["bridge.db-wal", "bridge.db-shm", "bridge.db-journal", "bridge.db"],
            "side files first, the store last"
        );
    }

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
                    continue;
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

        fn assert_recovered(&self, outcome: RecoveryOutcome, choice: RecoveryChoice, case: &str) {
            let data_dir = self.dir();
            let RecoveryOutcome::Recovered { moved_aside, set_aside, restored, .. } = outcome else {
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

    const RESTORE_STEPS: [Step; 9] = [
        Step::Copy,
        Step::Checksum,
        Step::SetBackupsAside,
        Step::MoveSideFiles,
        Step::PlaceStore,
        Step::AfterSwap,
        Step::SetSnapshotsAside,
        Step::Open,
        Step::Opened,
    ];
    const FRESH_STEPS: [Step; 6] = [
        Step::SetBackupsAside,
        Step::MoveSideFiles,
        Step::PlaceStore,
        Step::SetSnapshotsAside,
        Step::Open,
        Step::Opened,
    ];

    fn cases(extra: &[Step]) -> Vec<(RecoveryChoice, Step)> {
        let restore = RESTORE_STEPS.iter().chain(extra).map(|step| (RecoveryChoice::RestoreSnapshot, *step));
        let fresh = FRESH_STEPS.iter().chain(extra).map(|step| (RecoveryChoice::StartFresh, *step));
        restore.chain(fresh).collect()
    }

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
                        Step::Copy => {
                            std::fs::write(path, b"half a copy")?;
                            Err(Stop::Fail(BridgeError::Invalid("injected copy failure".into())))
                        }
                        Step::Checksum => Ok(std::fs::write(path, noise(8192, 5))?),
                        Step::Open => Ok(std::fs::write(path, noise(64 * 1024, 9))?),
                        _ => Err(Stop::Fail(BridgeError::Invalid("injected failure".into()))),
                    }
                };
                let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &rename_no_clobber, swap, before: &sabotage };
                let error = recover_with(scene.dir(), &scene.lease, choice, &hooks).unwrap_err();
                let case = format!("{choice:?} failing at {failing_step:?}: {error}");
                assert!(reached.get(), "{case}");
                assert!(error.to_string().contains("rolled back"), "{case}");
                assert!(!error.to_string().contains("as far as it could"), "{case}");
                scene.assert_as_before(&case);
            }
        }
    }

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
                let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &rename_no_clobber, swap, before: &stop };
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
        let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &refuse_wal_put_back, swap: &swap_names, before: &fail_open };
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
        let _managed_root_guard = crate::managed_runtime::MANAGED_ROOT_TEST_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        for (stopping_step, store_in_place) in [(Step::SetSnapshotsAside, false), (Step::Finish, true)] {
            let scene = Scene::new();
            let stop = |step: Step, _: &Path| -> Result<(), Stop> {
                if step == stopping_step {
                    return Err(Stop::Abandon);
                }
                Ok(())
            };
            let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &rename_no_clobber, swap: &swap_names, before: &stop };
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
                *seen_at_open.borrow_mut() = Some((
                    scene.dir().join(SNAPSHOT_DIR).exists(),
                    snapshot_folders_kept_by_recovery(scene.dir()).len(),
                ));
            }
            Ok(())
        };
        let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &rename_no_clobber, swap: &swap_names, before: &check_open };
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

    fn stop_at(scene: &Scene, choice: RecoveryChoice, step: Step) {
        let stop = |reached: Step, _: &Path| -> Result<(), Stop> {
            if reached == step {
                return Err(Stop::Abandon);
            }
            Ok(())
        };
        let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &rename_no_clobber, swap: &swap_names, before: &stop };
        recover_with(scene.dir(), &scene.lease, choice, &hooks).unwrap_err();
        assert!(interrupted_recovery(scene.dir()), "stopped at {step:?}: the record stays");
    }

    fn contents(directory: &Path) -> Vec<(String, Vec<u8>)> {
        listing(directory)
            .into_iter()
            .filter(|name| !name.contains("-shm") && directory.join(name).is_file())
            .map(|name| {
                let bytes = std::fs::read(directory.join(&name)).unwrap();
                (name, bytes)
            })
            .collect()
    }

    fn set_marker_time(data_dir: &Path, time: std::time::SystemTime) {
        std::fs::OpenOptions::new()
            .write(true)
            .open(data_dir.join(RECOVERY_MARKER))
            .unwrap()
            .set_modified(time)
            .unwrap();
    }

    fn marker_time(data_dir: &Path) -> std::time::SystemTime {
        std::fs::metadata(data_dir.join(RECOVERY_MARKER)).unwrap().modified().unwrap()
    }

    #[test]
    fn the_heartbeat_touches_the_record_while_its_work_runs() {
        let fixture = tempfile::tempdir().unwrap();
        let data_dir = fixture.path();
        std::fs::write(data_dir.join(RECOVERY_MARKER), b"{}").unwrap();
        let two_hours_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 60 * 60);
        let one_hour_ago = two_hours_ago + std::time::Duration::from_secs(60 * 60);
        let during = with_marker_heartbeat(data_dir, std::time::Duration::from_millis(20), || {
            set_marker_time(data_dir, two_hours_ago);
            std::thread::sleep(std::time::Duration::from_millis(300));
            marker_time(data_dir)
        });
        assert!(during > one_hour_ago, "the record was touched while the work ran");
        set_marker_time(data_dir, two_hours_ago);
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(marker_time(data_dir) < one_hour_ago, "the heartbeat stopped with the work");
        let panicked = std::panic::catch_unwind(|| {
            with_marker_heartbeat::<()>(data_dir, std::time::Duration::from_millis(20), || panic!("the open panicked"))
        });
        assert!(panicked.is_err(), "a panic in the work ends the heartbeat instead of hanging");
    }

    #[test]
    fn a_stop_during_a_long_open_is_undone_and_recovered() {
        let scene = Scene::new();
        let data_dir = scene.dir();
        let long_open = |step: Step, path: &Path| -> Result<(), Stop> {
            match step {
                Step::Open => {
                    set_marker_time(data_dir, std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 60 * 60));
                    std::thread::sleep(std::time::Duration::from_millis(300));
                    Ok(())
                }
                Step::Opened => {
                    Connection::open(path)
                        .unwrap()
                        .execute_batch("CREATE TABLE migrated(id INTEGER PRIMARY KEY);")
                        .unwrap();
                    Err(Stop::Abandon)
                }
                _ => Ok(()),
            }
        };
        let hooks = Hooks {
            heartbeat: std::time::Duration::from_millis(20),
            rename: &rename_no_clobber,
            swap: &swap_names,
            before: &long_open,
        };
        recover_with(data_dir, &scene.lease, RecoveryChoice::RestoreSnapshot, &hooks).unwrap_err();
        assert!(interrupted_recovery(data_dir), "the record stays");

        let outcome = recover(data_dir, &scene.lease, RecoveryChoice::RestoreSnapshot)
            .unwrap_or_else(|error| panic!("the attempt's own writes were taken for newer work: {error}"));
        scene.assert_recovered(outcome, RecoveryChoice::RestoreSnapshot, "after a stop during a long open");
    }

    #[test]
    fn a_later_file_that_does_not_open_is_not_taken_for_newer_work() {
        let scene = Scene::new();
        stop_at(&scene, RecoveryChoice::StartFresh, Step::Finish);
        let store = scene.dir().join(DATABASE_FILE);
        std::fs::write(&store, noise(64 * 1024, 3)).unwrap();
        let later = marker_time(scene.dir()) + std::time::Duration::from_secs(2 * 60 * 60);
        std::fs::OpenOptions::new().write(true).open(&store).unwrap().set_modified(later).unwrap();
        assert!(!opens_cleanly(&store), "precondition: the file does not open");

        let outcome = recover(scene.dir(), &scene.lease, RecoveryChoice::StartFresh)
            .unwrap_or_else(|error| panic!("a file that does not open was refused as newer work: {error}"));
        scene.assert_recovered(outcome, RecoveryChoice::StartFresh, "a later file that does not open");
    }

    #[test]
    fn a_write_at_the_edge_of_the_allowance_is_the_attempts_own() {
        let scene = Scene::new();
        stop_at(&scene, RecoveryChoice::StartFresh, Step::Finish);
        let store = scene.dir().join(DATABASE_FILE);
        let edge = marker_time(scene.dir()) + OWN_WRITE_ALLOWANCE;
        for name in [DATABASE_FILE, "bridge.db-wal"] {
            if let Ok(file) = std::fs::OpenOptions::new().write(true).open(scene.dir().join(name)) {
                file.set_modified(edge).unwrap();
            }
        }
        assert_eq!(std::fs::metadata(&store).unwrap().modified().unwrap(), edge, "precondition");

        let outcome = recover(scene.dir(), &scene.lease, RecoveryChoice::StartFresh)
            .unwrap_or_else(|error| panic!("a write at the edge of the allowance was refused: {error}"));
        scene.assert_recovered(outcome, RecoveryChoice::StartFresh, "a write at the edge of the allowance");
    }

    #[test]
    fn a_store_used_after_a_stopped_recovery_is_not_moved() {
        let scene = Scene::new();
        stop_at(&scene, RecoveryChoice::StartFresh, Step::Finish);
        let store = scene.dir().join(DATABASE_FILE);
        {
            let older_build = Connection::open(&store).unwrap();
            older_build
                .execute_batch("CREATE TABLE newer_work(body TEXT); INSERT INTO newer_work VALUES('days of it');")
                .unwrap();
        }
        let recorded = std::fs::metadata(scene.dir().join(RECOVERY_MARKER)).unwrap().modified().unwrap();
        let later = recorded + std::time::Duration::from_secs(2 * 60 * 60);
        std::fs::OpenOptions::new().write(true).open(&store).unwrap().set_modified(later).unwrap();
        let before = contents(scene.dir());
        let names_before = listing(scene.dir());

        let error = recover(scene.dir(), &scene.lease, RecoveryChoice::RestoreSnapshot).unwrap_err();
        assert!(error.to_string().contains("was changed after that recovery's record"), "{error}");
        assert!(error.to_string().contains("nothing was moved"), "{error}");
        assert_eq!(listing(scene.dir()), names_before, "nothing moved");
        assert_eq!(contents(scene.dir()), before, "nothing changed");
        assert!(interrupted_recovery(scene.dir()), "the record stays");
        let error = refuse_interrupted_recovery(scene.dir()).unwrap_err();
        assert_eq!(classify(&error), OpenFailure::Damaged, "the next start still asks");
    }

    #[test]
    fn the_undo_reports_what_it_kept_and_keeps_a_store_with_its_side_files() {
        let scene = Scene::new();
        stop_at(&scene, RecoveryChoice::RestoreSnapshot, Step::Finish);
        let stamp = read_marker(scene.dir()).unwrap().stamp;
        let store_bytes = std::fs::read(scene.dir().join(DATABASE_FILE)).unwrap();
        let wal = noise(4096, 21);
        std::fs::write(scene.dir().join("bridge.db-wal"), &wal).unwrap();
        let taken = scene.dir().join(format!("bridge.db-wal.failed-recovery-{stamp}"));
        std::fs::write(&taken, b"someone else's").unwrap();

        let outcome = recover(scene.dir(), &scene.lease, RecoveryChoice::RestoreSnapshot).unwrap();
        let RecoveryOutcome::Recovered { kept_from_stopped_attempt: kept, .. } = &outcome else {
            panic!("not recovered: {outcome:?}");
        };
        let kept_store = scene.dir().join(format!("bridge.db.failed-recovery-{stamp}-2"));
        let kept_wal = scene.dir().join(format!("bridge.db-wal.failed-recovery-{stamp}-2"));
        assert!(kept.contains(&kept_store), "{kept:?}");
        assert!(kept.contains(&kept_wal), "{kept:?}");
        assert_eq!(std::fs::read(&kept_store).unwrap(), store_bytes);
        assert_eq!(std::fs::read(&kept_wal).unwrap(), wal);
        assert_eq!(std::fs::read(&taken).unwrap(), b"someone else's", "a taken name is never written over");
        scene.assert_recovered(outcome, RecoveryChoice::RestoreSnapshot, "after an undo that kept files");
    }

    #[test]
    fn an_error_after_an_undo_names_what_the_undo_kept() {
        let scene = Scene::new();
        stop_at(&scene, RecoveryChoice::StartFresh, Step::Finish);
        let stamp = read_marker(scene.dir()).unwrap().stamp;
        let fail_open = |step: Step, _: &Path| -> Result<(), Stop> {
            if step == Step::Open {
                return Err(Stop::Fail(BridgeError::Invalid("injected failure".into())));
            }
            Ok(())
        };
        let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &rename_no_clobber, swap: &swap_names, before: &fail_open };
        let error = recover_with(scene.dir(), &scene.lease, RecoveryChoice::StartFresh, &hooks).unwrap_err();
        let message = error.to_string();
        assert!(message.contains("undone first"), "{message}");
        assert!(message.contains(&format!("bridge.db.failed-recovery-{stamp}")), "{message}");

        let plain = after_undo(&BridgeError::Invalid("No snapshot. Nothing was moved.".into()), &[]);
        assert!(!plain.to_string().contains("Nothing was moved"), "{plain}");
        assert!(plain.to_string().contains("Nothing else was moved"), "{plain}");
    }

    #[test]
    fn a_record_with_a_name_recovery_never_writes_is_refused() {
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("victim"), b"not Bridge's").unwrap();
        let outside_name = outside.path().file_name().unwrap().to_str().unwrap().to_owned();
        let absolute = outside.path().join("victim").to_str().unwrap().to_owned();
        let climbing = format!("../{outside_name}/victim");
        let edits: Vec<(&str, Vec<(&str, String)>)> = vec![
            ("absolute to", vec![("/moves/0/to", absolute.clone())]),
            ("absolute from", vec![("/moves/0/from", absolute.clone())]),
            ("climbing from", vec![("/moves/0/from", climbing.clone())]),
            ("climbing to", vec![("/moves/0/to", "bridge.db.damaged-x/../../victim".into())]),
            ("dot dot", vec![("/moves/0/to", "..".into())]),
            ("empty from", vec![("/moves/0/from", String::new())]),
            ("empty to", vec![("/moves/0/to", String::new())]),
            ("wrong to prefix", vec![("/moves/0/to", "bridge.db.elsewhere".into())]),
            (
                "not a store file",
                vec![("/moves/0/from", "sessions.json".into()), ("/moves/0/to", "sessions.json.damaged-x".into())],
            ),
            ("climbing pending", vec![("/pending", climbing.clone())]),
            (
                "climbing to behind the right prefix",
                vec![("/moves/0/to", format!("{{from}}.before-recovery-x/../../{outside_name}/victim"))],
            ),
            (
                "a trailing dot behind the right prefix",
                vec![("/moves/0/to", "{from}.before-recovery-x/.".into())],
            ),
            (
                "climbing pending behind the right prefix",
                vec![("/pending", format!(".bridge.db.restoring-x/../../{outside_name}/victim"))],
            ),
            ("wrong pending prefix", vec![("/pending", "bridge.db".into())]),
            ("bad stamp", vec![("/stamp", "../x".into())]),
        ];
        for (case, changes) in edits {
            let scene = Scene::new();
            stop_at(&scene, RecoveryChoice::RestoreSnapshot, Step::SetSnapshotsAside);
            let record_path = scene.dir().join(RECOVERY_MARKER);
            let mut record: serde_json::Value = serde_json::from_slice(&std::fs::read(&record_path).unwrap()).unwrap();
            let from = record.pointer("/moves/0/from").and_then(|from| from.as_str()).unwrap().to_owned();
            for (pointer, value) in changes {
                let value = value.replace("{from}", &from);
                *record.pointer_mut(pointer).unwrap_or_else(|| panic!("{case}: {pointer}")) = value.into();
            }
            std::fs::write(&record_path, serde_json::to_vec(&record).unwrap()).unwrap();
            let inside = contents(scene.dir());
            let inside_names = listing(scene.dir());
            let outside_before = contents(outside.path());

            assert_eq!(restorable_snapshot(scene.dir()), None, "{case}: the prompt offers nothing");
            let error = recover(scene.dir(), &scene.lease, RecoveryChoice::RestoreSnapshot).unwrap_err();
            assert!(error.to_string().contains("could not be read"), "{case}: {error}");
            assert_eq!(listing(scene.dir()), inside_names, "{case}");
            assert_eq!(contents(scene.dir()), inside, "{case}");
            assert_eq!(contents(outside.path()), outside_before, "{case}");
            assert!(interrupted_recovery(scene.dir()), "{case}: the record stays");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_stop_during_the_undo_deletes_nothing_on_the_next_undo() {
        let scene = Scene::new();
        stop_at(&scene, RecoveryChoice::RestoreSnapshot, Step::AfterSwap);
        let attempt_store = std::fs::read(scene.dir().join(DATABASE_FILE)).unwrap();
        let stamp = read_marker(scene.dir()).unwrap().stamp;

        let stop_after_swap = |step: Step, _: &Path| -> Result<(), Stop> {
            if step == Step::UndoAfterSwap {
                return Err(Stop::Abandon);
            }
            Ok(())
        };
        let hooks = Hooks { heartbeat: MARKER_HEARTBEAT, rename: &rename_no_clobber, swap: &swap_names, before: &stop_after_swap };
        let error = recover_with(scene.dir(), &scene.lease, RecoveryChoice::RestoreSnapshot, &hooks).unwrap_err();
        assert!(error.to_string().contains("abandoned"), "{error}");
        assert!(interrupted_recovery(scene.dir()), "the record stays");
        let original_store = &scene.originals.iter().find(|(name, _)| *name == DATABASE_FILE).unwrap().1;
        assert_eq!(&std::fs::read(scene.dir().join(DATABASE_FILE)).unwrap(), original_store, "swapped back");

        let outcome = recover(scene.dir(), &scene.lease, RecoveryChoice::RestoreSnapshot).unwrap();
        let RecoveryOutcome::Recovered { kept_from_stopped_attempt: kept, .. } = &outcome else {
            panic!("not recovered: {outcome:?}");
        };
        let kept_copy = scene.dir().join(format!("{KEPT_COPY_NAME}.failed-recovery-{stamp}"));
        assert!(kept.contains(&kept_copy), "{kept:?}");
        assert_eq!(std::fs::read(&kept_copy).unwrap(), attempt_store, "the attempt's store, bytes intact");
        scene.assert_recovered(outcome, RecoveryChoice::RestoreSnapshot, "after a stop during the undo");
    }

    #[test]
    fn the_store_identity_survives_a_rename_and_not_a_copy() {
        let fixture = tempfile::tempdir().unwrap();
        let store = healthy_store(fixture.path());
        let identity = StoreIdentity::of(&store).unwrap();
        let recorded = serde_json::to_value(&identity).unwrap();
        let mut keys: Vec<&str> = recorded.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["head_sha256", "inode", "size"], "no device in the record");

        let renamed = fixture.path().join("renamed");
        std::fs::rename(&store, &renamed).unwrap();
        assert!(identity.matches(&renamed), "a rename keeps the identity");
        let link = fixture.path().join("link");
        std::os::unix::fs::symlink(&renamed, &link).unwrap();
        assert!(!identity.matches(&link), "a symlink to the store is not the store");
        assert!(!identity.matches(fixture.path()), "a folder is not the store");
        let copied = fixture.path().join("copied");
        std::fs::copy(&renamed, &copied).unwrap();
        assert!(!identity.matches(&copied), "a copy has a new inode");
        let mut grown = std::fs::OpenOptions::new().append(true).open(&renamed).unwrap();
        grown.write_all(b"more").unwrap();
        assert!(!identity.matches(&renamed), "a different size");
    }

    #[test]
    fn a_copied_data_folder_says_why_the_store_is_not_found() {
        let scene = Scene::new();
        stop_at(&scene, RecoveryChoice::StartFresh, Step::Finish);
        let marker = read_marker(scene.dir()).unwrap();
        let aside = scene.dir().join(&marker.moves.iter().find(|entry| entry.from == DATABASE_FILE).unwrap().to);
        let copy = scene.dir().join("copy-in-progress");
        std::fs::copy(&aside, &copy).unwrap();
        std::fs::rename(&copy, &aside).unwrap();
        let before = contents(scene.dir());

        let error = recover(scene.dir(), &scene.lease, RecoveryChoice::StartFresh).unwrap_err();
        assert!(error.to_string().contains("restored from a backup"), "{error}");
        assert_eq!(contents(scene.dir()), before, "nothing moved");
        assert!(interrupted_recovery(scene.dir()), "the record stays");
    }

    #[test]
    fn the_prompt_offers_the_snapshot_the_recovery_will_use() {
        let scene = Scene::new();
        stop_at(&scene, RecoveryChoice::RestoreSnapshot, Step::Finish);
        snapshot(scene.dir(), 2, 5);
        assert!(newest_restorable_snapshot(&scene.dir().join(SNAPSHOT_DIR)).is_some());
        assert_eq!(
            restorable_snapshot(scene.dir()).map(|found| found.created_at),
            Some("2026-01-01T00:00:00+00:00".to_owned())
        );
        let outcome = recover(scene.dir(), &scene.lease, RecoveryChoice::RestoreSnapshot).unwrap();
        let RecoveryOutcome::Recovered { kept_from_stopped_attempt: kept, restored, .. } = &outcome else {
            panic!("not recovered: {outcome:?}");
        };
        assert_eq!(restored.as_ref().map(|found| found.created_at.as_str()), Some("2026-01-01T00:00:00+00:00"));
        assert!(
            kept.iter().any(|path| path.file_name().unwrap().to_str().unwrap().starts_with("history-snapshots.failed-recovery-")),
            "{kept:?}"
        );
        scene.assert_recovered(outcome, RecoveryChoice::RestoreSnapshot, "offered snapshot");
    }

    #[test]
    fn the_log_lines_the_launcher_reads_round_trip() {
        let log = format!(
            "bridged: something else\n{KEPT_LINE_PREFIX}/data/bridge.db.failed-recovery-1\n{RECOVERY_FINISHED_LINE}\n"
        );
        assert_eq!(kept_paths_in_log(&log), [PathBuf::from("/data/bridge.db.failed-recovery-1")]);
        assert!(recovery_finished_in_log(&log));
        assert!(!recovery_finished_in_log("bridged: database recovery"));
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
