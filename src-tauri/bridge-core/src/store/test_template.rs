//! The schema every test database starts from. An empty database always ends the
//! migrations and the unversioned installs the same way, so a test process runs
//! them once and copies the result.

use super::{install_unversioned, replay_migrations, BridgeError};
use rusqlite::{
    backup::{Backup, StepResult},
    Connection,
};
use std::{
    path::Path,
    sync::{Mutex, OnceLock, PoisonError},
};

/// Fills a database that holds no object, and says whether it did. The copy
/// replaces the whole target, so the check runs under the template's lock: of two
/// threads that open one new file, the second must see what the first put there.
pub(super) fn copy_into_empty(target: &mut Connection) -> Result<bool, BridgeError> {
    static TEMPLATE: OnceLock<Result<Mutex<Connection>, String>> = OnceLock::new();
    let template = TEMPLATE
        .get_or_init(|| migrated().map(Mutex::new).map_err(|error| error.to_string()))
        .as_ref()
        .map_err(|error| BridgeError::Invalid(format!("the test schema did not build: {error}")))?;
    let source = template.lock().unwrap_or_else(PoisonError::into_inner);
    if target.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master)", [], |row| row.get(0))? {
        return Ok(false);
    }
    // A power cut may cost a test its database, so the copy waits for no disk.
    // `open` sets the level it runs with after this.
    target.execute_batch("PRAGMA synchronous=OFF;")?;
    // Not `run_to_completion`: it retries a locked target forever.
    let copied = Backup::new(&source, target)?.step(-1)?;
    match copied {
        StepResult::Done => Ok(true),
        unfinished => Err(BridgeError::Invalid(format!("the test schema was not copied: {unfinished:?}"))),
    }
}

fn migrated() -> Result<Connection, BridgeError> {
    let mut connection = Connection::open_in_memory()?;
    connection.execute_batch("PRAGMA foreign_keys=OFF;")?;
    replay_migrations(&mut connection, 0)?;
    install_unversioned(&mut connection, Path::new(":memory:"))?;
    Ok(connection)
}

mod tests {
    use super::*;
    use crate::store::{current_schema_version, open, LATEST_SCHEMA_VERSION};
    use regex::Regex;
    use rusqlite::types::Value;
    use std::time::Duration;

    fn rows(connection: &Connection, sql: &str) -> Vec<Vec<Value>> {
        let moment = Regex::new(r"^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d").unwrap();
        let mut statement = connection.prepare(sql).unwrap();
        let columns = statement.column_count();
        let read = |row: &rusqlite::Row<'_>| {
            (0..columns)
                .map(|index| match row.get(index)? {
                    Value::Text(text) if moment.is_match(&text) => Ok(Value::Text("a moment".into())),
                    value => Ok(value),
                })
                .collect()
        };
        statement.query_map([], read).unwrap().collect::<Result<_, _>>().unwrap()
    }

    #[test]
    fn a_copy_holds_what_a_replay_on_that_file_would() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("replayed.db");
        let mut replayed = Connection::open(&path).unwrap();
        replayed.execute_batch("PRAGMA foreign_keys=OFF;").unwrap();
        replay_migrations(&mut replayed, 0).unwrap();
        install_unversioned(&mut replayed, &path).unwrap();
        let mut copied = Connection::open(dir.path().join("copied.db")).unwrap();
        assert!(copy_into_empty(&mut copied).unwrap());

        let schema = "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name";
        assert_eq!(rows(&copied, schema), rows(&replayed, schema));
        for table in rows(&replayed, "SELECT name FROM sqlite_master WHERE type='table'") {
            let Value::Text(table) = &table[0] else { panic!("a table without a name") };
            let content = format!("SELECT * FROM \"{table}\"");
            assert_eq!(rows(&copied, &content), rows(&replayed, &content), "{table}");
        }
        for pragma in ["user_version", "application_id", "page_size", "auto_vacuum", "encoding", "journal_mode"] {
            let read = format!("PRAGMA {pragma}");
            assert_eq!(rows(&copied, &read), rows(&replayed, &read), "{pragma}");
        }
        assert_eq!(rows(&copied, "PRAGMA integrity_check"), [[Value::Text("ok".into())]]);
    }

    #[test]
    fn a_change_in_one_test_database_stays_out_of_the_next() {
        let first = open(Path::new(":memory:")).unwrap();
        first.execute_batch("CREATE TABLE only_here(id); DELETE FROM learning_jobs;").unwrap();
        let second = open(Path::new(":memory:")).unwrap();
        assert!(rows(&second, "SELECT 1 FROM sqlite_master WHERE name='only_here'").is_empty());
        assert_eq!(rows(&second, "SELECT id FROM learning_jobs").len(), 1);
    }

    #[test]
    fn a_database_that_holds_anything_is_migrated_and_not_replaced() {
        for object in ["CREATE TABLE theirs(id)", "CREATE VIEW theirs AS SELECT 1 AS id"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("bridge.db");
            Connection::open(&path).unwrap().execute_batch(object).unwrap();
            let opened = open(&path).unwrap();
            assert_eq!(rows(&opened, "SELECT 1 FROM sqlite_master WHERE name='theirs'").len(), 1, "{object}");
            assert_eq!(current_schema_version(&opened).unwrap(), LATEST_SCHEMA_VERSION);
        }
    }

    #[test]
    fn threads_that_open_one_new_file_never_erase_each_other() {
        let dir = tempfile::tempdir().unwrap();
        for round in 0..20 {
            let path = dir.path().join(format!("{round}.db"));
            let start = std::sync::Barrier::new(4);
            let kept: usize = std::thread::scope(|scope| {
                let threads: Vec<_> = (0..4)
                    .map(|id| {
                        let (path, start) = (&path, &start);
                        scope.spawn(move || {
                            let mut connection = Connection::open(path).unwrap();
                            start.wait();
                            if !copy_into_empty(&mut connection).unwrap() {
                                return 0;
                            }
                            connection
                                .execute("INSERT INTO projects(id,name,path,created_at) VALUES(?1,'p',?1,'now')", [id.to_string()])
                                .unwrap()
                        })
                    })
                    .collect();
                threads.into_iter().map(|thread| thread.join().unwrap()).sum()
            });
            assert_eq!(kept, 1, "only one thread fills the file");
            assert_eq!(rows(&Connection::open(&path).unwrap(), "SELECT id FROM projects").len(), 1);
        }
    }

    #[test]
    fn a_locked_database_is_an_error_and_not_a_wait_without_end() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bridge.db");
        let holder = Connection::open(&path).unwrap();
        holder.execute_batch("BEGIN EXCLUSIVE").unwrap();
        let mut target = Connection::open(&path).unwrap();
        target.busy_timeout(Duration::ZERO).unwrap();
        assert!(copy_into_empty(&mut target).is_err());
        holder.execute_batch("COMMIT").unwrap();
        assert!(copy_into_empty(&mut target).unwrap());
        assert_eq!(current_schema_version(&target).unwrap(), LATEST_SCHEMA_VERSION);
    }
}
