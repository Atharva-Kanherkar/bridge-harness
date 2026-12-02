//! The recovery record (`bridge.db.recovering`) on raw bytes, as a crash, a
//! disk fault or a hand edit could leave it, in a data directory that holds a
//! damaged store, its side files, a migration backup, history snapshots and
//! files from an earlier recovery. The record's `store` identity is set to a
//! real file when the input is a JSON object, so the undo runs for real.
//!
//! Whatever the record says, the prompt's snapshot lookup and a recovery
//! never panic, never offer a snapshot from outside the data directory, never
//! read, create or change anything outside it, and never delete what it held:
//! every file's bytes are still somewhere in the data directory afterwards.
//!
//! The first input byte picks the choice (bit 0) and which file the record's
//! identity names (bit 1: the store in place, or one an earlier attempt moved
//! aside); the rest is the record.
#![no_main]

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use bridge_core::database_recovery::{self, RecoveryChoice, DATABASE_FILE, RECOVERY_MARKER, SNAPSHOT_DIR};
use bridge_core::ownership::{DataDirLease, OwnerKind, LOCK_FILE_NAME};
use libfuzzer_sys::fuzz_target;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const STAMP: &str = "20260101T000000000000Z";

struct Fixture {
    /// Holds `data/` and `outside/`, and nothing else ever.
    root: tempfile::TempDir,
    data: PathBuf,
    outside: PathBuf,
    lease: DataDirLease,
    /// A valid snapshot pair: (database name, bytes), (manifest name, bytes).
    snapshot: [(String, Vec<u8>); 2],
    outside_before: BTreeMap<PathBuf, Vec<u8>>,
}

thread_local! {
    static FIXTURE: RefCell<Option<Fixture>> = const { RefCell::new(None) };
}

fn fixture() -> Fixture {
    // Short paths: the store's lease and sockets live under this directory.
    let root = tempfile::tempdir_in("/tmp").unwrap();
    let data = root.path().join("data");
    let outside = root.path().join("outside");
    std::fs::create_dir_all(&data).unwrap();
    let lease = DataDirLease::acquire(&data, OwnerKind::Daemon).unwrap();
    let source_dir = tempfile::tempdir().unwrap();
    let source = bridge_core::store::open(&source_dir.path().join("source.db")).unwrap();
    let (database, manifest) =
        bridge_core::store::export_history_snapshot(&source, &source_dir.path().join("snapshots")).unwrap();
    let pair = |path: &Path| (path.file_name().unwrap().to_str().unwrap().to_owned(), std::fs::read(path).unwrap());
    let snapshot = [pair(&database), pair(&manifest)];
    // A snapshot that would restore, and a file, outside the data directory:
    // a record that escaped would find or move them.
    plant_snapshots(&outside.join(SNAPSHOT_DIR), &snapshot);
    std::fs::write(outside.join("victim"), b"not Bridge's").unwrap();
    let outside_before = contents(&outside);
    Fixture { root, data, outside, lease, snapshot, outside_before }
}

fn plant_snapshots(directory: &Path, snapshot: &[(String, Vec<u8>); 2]) {
    std::fs::create_dir_all(directory).unwrap();
    for (name, bytes) in snapshot {
        std::fs::write(directory.join(name), bytes).unwrap();
    }
}

/// Every regular file under `directory`, by path, with its bytes.
fn contents(directory: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = BTreeMap::new();
    let mut pending = vec![directory.to_path_buf()];
    while let Some(next) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&next) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => pending.push(path),
                Ok(kind) if kind.is_file() => {
                    found.insert(path.clone(), std::fs::read(&path).unwrap_or_default());
                }
                _ => {}
            }
        }
    }
    found
}

/// Empty the data directory but for its lease, and plant a damaged store
/// with side files, a migration backup, snapshots, and an earlier attempt's
/// moved-aside files.
fn plant(fixture: &Fixture) {
    for entry in std::fs::read_dir(&fixture.data).unwrap().flatten() {
        if entry.file_name() == LOCK_FILE_NAME {
            continue;
        }
        let path = entry.path();
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            std::fs::remove_dir_all(&path).unwrap();
        } else {
            std::fs::remove_file(&path).unwrap();
        }
    }
    let data = &fixture.data;
    let noise: Vec<u8> = (0..8192_u32).map(|index| (index.wrapping_mul(2_654_435_761) >> 13) as u8).collect();
    std::fs::write(data.join(DATABASE_FILE), &noise).unwrap();
    std::fs::write(data.join(format!("{DATABASE_FILE}-wal")), b"wal bytes").unwrap();
    std::fs::write(data.join(format!("{DATABASE_FILE}.backup-{STAMP}")), b"backup bytes").unwrap();
    std::fs::write(data.join(format!("{DATABASE_FILE}.damaged-{STAMP}")), b"an earlier attempt's store").unwrap();
    plant_snapshots(&data.join(SNAPSHOT_DIR), &fixture.snapshot);
    plant_snapshots(&data.join(format!("{SNAPSHOT_DIR}.before-recovery-{STAMP}")), &fixture.snapshot);
}

/// The record's identity for the file at `path`, as recovery writes it.
fn identity(path: &Path) -> Value {
    let metadata = std::fs::symlink_metadata(path).unwrap();
    let bytes = std::fs::read(path).unwrap();
    let head = &bytes[..bytes.len().min(4096)];
    json!({"inode": metadata.ino(), "size": metadata.len(), "head_sha256": format!("{:x}", Sha256::digest(head))})
}

fn inside(path: &Path, data: &Path) -> bool {
    match (path.canonicalize(), data.canonicalize()) {
        (Ok(path), Ok(data)) => path.starts_with(data),
        _ => false,
    }
}

fuzz_target!(|input: &[u8]| {
    let Some((&selector, record)) = input.split_first() else { return };
    FIXTURE.with(|cell| {
        let mut cell = cell.borrow_mut();
        let fixture = cell.get_or_insert_with(fixture);
        plant(fixture);
        let data = &fixture.data;
        let named = if selector & 2 == 0 {
            data.join(DATABASE_FILE)
        } else {
            data.join(format!("{DATABASE_FILE}.damaged-{STAMP}"))
        };
        let bytes = match serde_json::from_slice::<Value>(record) {
            Ok(Value::Object(mut object)) => {
                object.insert("store".into(), identity(&named));
                serde_json::to_vec(&Value::Object(object)).unwrap()
            }
            _ => record.to_vec(),
        };
        std::fs::write(data.join(RECOVERY_MARKER), &bytes).unwrap();
        let before = contents(data);

        if let Some(snapshot) = database_recovery::restorable_snapshot(data) {
            assert!(inside(&snapshot.database_path, data), "offered {}", snapshot.database_path.display());
            assert!(inside(&snapshot.manifest_path, data), "offered {}", snapshot.manifest_path.display());
        }
        let choice = if selector & 1 == 0 { RecoveryChoice::RestoreSnapshot } else { RecoveryChoice::StartFresh };
        let _ = database_recovery::recover(data, &fixture.lease, choice);

        let mut beside: Vec<_> = std::fs::read_dir(fixture.root.path())
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        beside.sort();
        assert_eq!(beside, ["data", "outside"], "something was made beside the data directory");
        assert!(contents(&fixture.outside) == fixture.outside_before, "the outside folder changed");
        let after: Vec<Vec<u8>> = contents(data).into_values().collect();
        for (path, bytes) in &before {
            let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
            // The record is removed after a finished recovery, and the lease
            // file is rewritten by its owner; neither is the person's data.
            if name == RECOVERY_MARKER || name == LOCK_FILE_NAME {
                continue;
            }
            assert!(after.contains(bytes), "the bytes of {} are gone", path.display());
        }
    });
});
