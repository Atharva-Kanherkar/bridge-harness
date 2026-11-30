//! Codex memories (`memories/**/*.md` and `memories_1.sqlite`), read behind a
//! version gate into transfer-bundle memory records.
//!
//! `memories_1.sqlite` is opened read-only through [`crate::import_sqlite`]
//! with an explicit table allowlist (`_sqlx_migrations`, `stage1_outputs`,
//! `consolidation_progress`). Any unknown or incompatible schema fails closed.

use crate::import_bundle::BundleMemory;
use crate::import_sqlite::{self, Allowed, Reads, Versions};
use crate::BridgeError;
use std::fs;
use std::path::Path;

pub const MEMORY_GATE: &str = "codex-memory-v1";
pub const MEMORIES_DB_FILE: &str = "memories_1.sqlite";
const MAX_MEMORY_BYTES: u64 = 10 * 1024 * 1024;

pub(crate) const ALLOWED: Allowed = Allowed {
    tool: "Codex memories",
    tables: &["_sqlx_migrations", "stage1_outputs", "consolidation_progress"],
};

pub(crate) const VERSIONS: Versions = Versions {
    oldest: 1,
    newest_checked: 2,
};

pub(crate) const READS: Reads = &[(
    "stage1_outputs",
    &["thread_id", "raw_memory", "rollout_summary", "rollout_slug"],
)];

/// Result of reading `memories_1.sqlite`.
#[derive(Debug, Clone, Default)]
pub struct SqliteMemories {
    pub memories: Vec<BundleMemory>,
    pub schema_version: i64,
    pub consolidation_max_thread_count: Option<i64>,
}

/// Read one Markdown memory file under `<CODEX_HOME>/memories/`.
pub fn read_markdown_memory(path: &Path, source_label: &str) -> Result<BundleMemory, BridgeError> {
    let size = fs::metadata(path)?.len();
    if size > MAX_MEMORY_BYTES {
        return Err(BridgeError::Invalid(format!(
            "Codex memory file exceeds the {MAX_MEMORY_BYTES} byte import limit"
        )));
    }
    let body = fs::read_to_string(path)
        .map_err(|error| BridgeError::Invalid(format!("Codex memory is unreadable: {error}")))?;
    if body.trim().is_empty() {
        return Err(BridgeError::Invalid(
            "Empty Codex memory is not an import candidate".into(),
        ));
    }
    Ok(BundleMemory {
        key: format!("memory:{source_label}"),
        scope: "global".into(),
        project_key: None,
        kind: "fact".into(),
        body,
        source_ref: path.to_string_lossy().into_owned(),
        source_label: source_label.to_owned(),
    })
}

/// Read `<CODEX_HOME>/memories_1.sqlite` behind its schema version gate.
/// Fails closed if the migration table is absent, the schema version is older
/// than supported, or any required `stage1_outputs` column is missing.
pub fn read_sqlite_memories(path: &Path) -> Result<SqliteMemories, BridgeError> {
    let conn = import_sqlite::open(path).map_err(|error| {
        BridgeError::Invalid(format!("Codex memories database could not be opened: {error}"))
    })?;
    let migration_cols = ALLOWED.columns(&conn, "_sqlx_migrations").map_err(|error| {
        BridgeError::Invalid(format!("Codex memories schema could not be inspected: {error}"))
    })?;
    if !migration_cols.contains("version") || !migration_cols.contains("success") {
        return Err(BridgeError::Invalid(
            "Codex memories database schema is unrecognized (missing _sqlx_migrations); Bridge did not read it".into(),
        ));
    }
    let migration_rows = ALLOWED
        .select_where(
            &conn,
            "_sqlx_migrations",
            &["version"],
            Some("success = 1"),
            &[],
        )
        .map_err(|error| {
            BridgeError::Invalid(format!("Codex memories schema version could not be read: {error}"))
        })?;
    let Some(version) = migration_rows
        .iter()
        .filter_map(|row| import_sqlite::int(row, "version"))
        .max()
    else {
        return Err(BridgeError::Invalid(
            "Codex memories database has no recorded schema version; Bridge did not read it".into(),
        ));
    };
    let gate = VERSIONS
        .gate("Codex memories database", version)
        .map_err(BridgeError::Invalid)?;
    let missing = ALLOWED.missing(&conn, READS).map_err(|error| {
        BridgeError::Invalid(format!("Codex memories columns could not be checked: {error}"))
    })?;
    if !missing.is_empty() {
        return Err(BridgeError::Invalid(import_sqlite::missing_reason(
            "Codex memories database",
            version,
            gate,
            &missing,
        )));
    }
    let mut rows = ALLOWED
        .select(
            &conn,
            "stage1_outputs",
            &["thread_id", "raw_memory", "rollout_summary", "rollout_slug"],
        )
        .map_err(|error| {
            BridgeError::Invalid(format!("Codex memories could not be read: {error}"))
        })?;
    rows.sort_by(|left, right| {
        import_sqlite::text(left, "thread_id").cmp(&import_sqlite::text(right, "thread_id"))
    });
    let source_ref = path.to_string_lossy().into_owned();
    let mut memories = Vec::new();
    for row in &rows {
        let Some(thread_id) = import_sqlite::text(row, "thread_id") else {
            continue;
        };
        let body = import_sqlite::text(row, "raw_memory")
            .or_else(|| import_sqlite::text(row, "rollout_summary"));
        let Some(body) = body else {
            continue;
        };
        let label_suffix = import_sqlite::text(row, "rollout_slug").unwrap_or_else(|| thread_id.clone());
        memories.push(BundleMemory {
            key: format!("stage1:{thread_id}"),
            scope: "global".into(),
            project_key: None,
            kind: "fact".into(),
            body,
            source_ref: source_ref.clone(),
            source_label: format!("{MEMORIES_DB_FILE}:{label_suffix}"),
        });
    }
    let consolidation_max_thread_count = if !ALLOWED
        .columns(&conn, "consolidation_progress")
        .unwrap_or_default()
        .is_empty()
    {
        ALLOWED
            .select(&conn, "consolidation_progress", &["max_thread_count"])
            .ok()
            .and_then(|rows| {
                rows.first()
                    .and_then(|row| import_sqlite::int(row, "max_thread_count"))
            })
    } else {
        None
    };
    Ok(SqliteMemories {
        memories,
        schema_version: version,
        consolidation_max_thread_count,
    })
}
