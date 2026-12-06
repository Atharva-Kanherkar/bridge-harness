//! Read-only SQLite connections beside the primary writer.
//!
//! Bridge's store runs in WAL mode, where readers never block the writer and
//! the writer never blocks readers. The primary connection sits behind
//! [`crate::runtime::DbLock`], so a slow read made there (an app state build,
//! a forest page, a usage aggregate) used to stall every streamed frame and
//! every other request queued behind the same mutex. Reads that do not depend
//! on the writer's uncommitted state go through this pool instead.
//!
//! A read connection sees every transaction committed before its read
//! begins, so a request that follows a completed write still reads it back.
//! An in-memory store (tests) has nothing a second connection could open, so
//! the pool falls back to the primary lock and keeps the old behaviour.
//!
//! `BRIDGE_READ_POOL=off` turns the pool off for a whole run: every read
//! takes the primary lock again, exactly as before the pool existed. It is
//! the release's escape hatch should a pooled read ever answer differently.

use crate::runtime::DbLock;
use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

/// Idle connections kept for reuse. Requests beyond this still get their own
/// connection; it is closed instead of returned.
const MAX_IDLE: usize = 4;

/// The environment variable that turns the pool off.
pub const KILL_SWITCH: &str = "BRIDGE_READ_POOL";

/// Whether `value` (the kill switch's value, when set) turns the pool off.
/// Only an explicit off does; unset, empty or anything else keeps it on.
pub fn switched_off(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        matches!(value.trim().to_ascii_lowercase().as_str(), "off" | "0" | "false" | "disabled")
    })
}

/// Page cache per read connection, in KiB (SQLite's negative form). The
/// default is 2 MiB, which a multi-gigabyte history evicts on every scan;
/// at most [`MAX_IDLE`] idle readers keep theirs.
pub(crate) const READ_CACHE_KIB: i64 = 8 * 1024;

pub struct ReadPool {
    path: Option<PathBuf>,
    idle: Mutex<Vec<Connection>>,
}

impl ReadPool {
    /// A pool over the primary connection's file, or a pool that always
    /// falls back to the primary lock when that connection is in memory or
    /// [`KILL_SWITCH`] turns the pool off.
    pub fn for_primary(primary: &Connection) -> Self {
        let off = switched_off(std::env::var(KILL_SWITCH).ok().as_deref());
        if off {
            crate::diagnostics::record(&format!(
                "read pool: {KILL_SWITCH} turned it off; every read takes the primary connection"
            ));
        }
        Self::for_primary_enabled(primary, !off)
    }

    /// [`Self::for_primary`] with the switch decided by the caller.
    pub fn for_primary_enabled(primary: &Connection, enabled: bool) -> Self {
        let path = primary
            .path()
            .filter(|path| enabled && !path.is_empty())
            .map(PathBuf::from);
        Self { path, idle: Mutex::new(Vec::new()) }
    }

    /// A pool for a store with no file behind it: every read takes the
    /// primary lock.
    pub fn in_memory() -> Self {
        Self { path: None, idle: Mutex::new(Vec::new()) }
    }

    /// The store file read connections open, when there is one.
    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// Run `read` on a read connection, or under the primary lock when no
    /// file backs the store or opening a reader failed.
    #[track_caller]
    pub fn with<T>(&self, primary: &DbLock, read: impl FnOnce(&Connection) -> T) -> T {
        if let Some(path) = &self.path {
            let idle = self.idle.lock().unwrap_or_else(std::sync::PoisonError::into_inner).pop();
            match idle.map(Ok).unwrap_or_else(|| open_reader(path)) {
                Ok(connection) => {
                    let result = read(&connection);
                    self.give_back(connection);
                    return result;
                }
                Err(error) => crate::diagnostics::record(&format!(
                    "read pool: falling back to the primary connection: {error}"
                )),
            }
        }
        read(&primary.lock().unwrap_or_else(std::sync::PoisonError::into_inner))
    }

    fn give_back(&self, connection: Connection) {
        // A connection left inside a transaction would pin an old snapshot.
        if !connection.is_autocommit() {
            return;
        }
        let mut idle = self.idle.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if idle.len() < MAX_IDLE {
            idle.push(connection);
        }
    }
}

/// One read-only connection to the store at `path`.
pub fn open_reader(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_URI,
    )?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.execute_batch(&format!("PRAGMA cache_size=-{READ_CACHE_KIB};"))?;
    Ok(connection)
}

#[cfg(test)]
mod equivalence;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_memory_store_falls_back_to_the_primary_lock() {
        let primary = DbLock::new(crate::store::open(Path::new(":memory:")).unwrap());
        let pool = ReadPool::for_primary_enabled(&primary.lock().unwrap(), true);
        assert!(pool.path().is_none());
        pool.with(&primary, |_| assert!(primary.try_lock().is_err(), "the fallback holds the primary lock"));
    }

    #[test]
    fn the_pool_follows_the_kill_switch_the_process_started_with() {
        // Holds whether or not the test run exports `BRIDGE_READ_POOL`.
        let directory = tempfile::tempdir().unwrap();
        let primary = crate::store::open(&directory.path().join("bridge.db")).unwrap();
        let off = switched_off(std::env::var(KILL_SWITCH).ok().as_deref());
        assert_eq!(ReadPool::for_primary(&primary).path().is_some(), !off);
    }

    #[test]
    fn the_kill_switch_reads_off_and_only_off() {
        for off in ["off", "OFF", " Off ", "0", "false", "disabled"] {
            assert!(switched_off(Some(off)), "{off:?}");
        }
        for on in [None, Some(""), Some("on"), Some("1"), Some("true"), Some("of")] {
            assert!(!switched_off(on), "{on:?}");
        }
    }

    #[test]
    fn a_disabled_pool_reads_through_the_primary_lock() {
        let directory = tempfile::tempdir().unwrap();
        let primary = DbLock::new(crate::store::open(&directory.path().join("bridge.db")).unwrap());
        let pool = ReadPool::for_primary_enabled(&primary.lock().unwrap(), false);
        assert!(pool.path().is_none(), "no reader opens with the pool off");
        pool.with(&primary, |read| {
            assert!(primary.try_lock().is_err(), "the read holds the primary lock");
            // The primary connection, so a write would succeed: nothing is read-only.
            assert!(!read.is_readonly(rusqlite::DatabaseName::Main).unwrap());
        });
        assert!(pool.idle.lock().unwrap().is_empty());
        let enabled = ReadPool::for_primary_enabled(&primary.lock().unwrap(), true);
        assert!(enabled.path().is_some_and(|path| path.ends_with("bridge.db")));
    }

    #[test]
    fn file_store_reads_committed_writes_without_the_primary_lock() {
        let directory = tempfile::tempdir().unwrap();
        let primary = DbLock::new(crate::store::open(&directory.path().join("bridge.db")).unwrap());
        let pool = ReadPool::for_primary_enabled(&primary.lock().unwrap(), true);
        let writer = primary.lock().unwrap();
        writer
            .execute(
                "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('read-pool','a','{}','now','now')",
                [],
            )
            .unwrap();
        // The writer still holds the primary lock; the read must not wait on it.
        pool.with(&primary, |read| {
            let count: i64 = read
                .query_row("SELECT COUNT(*) FROM configuration_entries WHERE kind='read-pool'", [], |row| row.get(0))
                .unwrap();
            assert_eq!(count, 1);
            assert!(read.execute("DELETE FROM configuration_entries", []).is_err(), "readers are read-only");
        });
        drop(writer);
    }

    #[test]
    fn returned_connections_are_reused_up_to_the_idle_cap() {
        let directory = tempfile::tempdir().unwrap();
        let primary = DbLock::new(crate::store::open(&directory.path().join("bridge.db")).unwrap());
        let pool = ReadPool::for_primary_enabled(&primary.lock().unwrap(), true);
        fn nest(pool: &ReadPool, primary: &DbLock, depth: usize) {
            if depth > 0 {
                pool.with(primary, |_| nest(pool, primary, depth - 1));
            }
        }
        nest(&pool, &primary, MAX_IDLE + 2);
        assert_eq!(pool.idle.lock().unwrap().len(), MAX_IDLE);
        pool.with(&primary, |_| assert_eq!(pool.idle.lock().unwrap().len(), MAX_IDLE - 1));
        assert_eq!(pool.idle.lock().unwrap().len(), MAX_IDLE);
    }
}
