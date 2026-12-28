//! SQL that a loop runs again every few seconds. SQLite spends longer parsing
//! such a statement than running it on an idle store, so these keep it
//! prepared on the connection. `Connection::prepare_cached` is the same for a
//! statement that reads many rows.

use rusqlite::{Connection, Params, Row};

/// How many statements a store's connection keeps: every statement of the
/// maintenance loops, with room for the ones chats use between two passes.
pub(crate) const STATEMENTS: usize = 128;

pub(crate) trait CachedSql {
    fn cached_row<T>(
        &self,
        sql: &str,
        params: impl Params,
        read: impl FnOnce(&Row<'_>) -> rusqlite::Result<T>,
    ) -> rusqlite::Result<T>;
    fn cached_execute(&self, sql: &str, params: impl Params) -> rusqlite::Result<usize>;
}

impl CachedSql for Connection {
    fn cached_row<T>(
        &self,
        sql: &str,
        params: impl Params,
        read: impl FnOnce(&Row<'_>) -> rusqlite::Result<T>,
    ) -> rusqlite::Result<T> {
        self.prepare_cached(sql)?.query_row(params, read)
    }

    fn cached_execute(&self, sql: &str, params: impl Params) -> rusqlite::Result<usize> {
        self.prepare_cached(sql)?.execute(params)
    }
}
