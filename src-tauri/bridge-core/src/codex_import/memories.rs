//! Codex memories (`memories/**/*.md` and `memories_1.sqlite`), read behind a
//! version gate into transfer-bundle memory records.
//!
//! `memories_1.sqlite` is opened read-only through [`crate::import_sqlite`]
//! with an explicit table allowlist (`_sqlx_migrations`, `stage1_outputs`,
//! `consolidation_progress`). Any unknown or incompatible schema fails closed.
//!
//! Codex keeps each memory in more than one form: a `stage1_outputs` row per
//! thread, the same row again in its ingestion queue (`raw_memories.md`,
//! `rollout_summaries/`), merged into `MEMORY.md`, and digested once more into
//! `memory_summary.md`. [`MemoryFile`] tells them apart so each memory comes
//! over once, from where Codex keeps it.

use crate::import_bundle::BundleMemory;
use crate::import_sqlite::{self, Allowed, Reads, Versions};
use crate::BridgeError;
use std::fs;
use std::path::{Path, PathBuf};

pub const MEMORY_GATE: &str = "codex-memory-v1";
/// Bridge's ceiling on one memory: longer Codex memories come over in pieces.
const MAX_PIECE_CHARS: usize = bridge_protocol::messages::MAX_MEMORY_BODY_CHARS;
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

/// The `stage1_outputs` columns that say which rows `MEMORY.md` holds, read
/// when present: Codex added them after the first schema.
const MERGE_COLUMNS: [&str; 3] = [
    "source_updated_at",
    "selected_for_phase2",
    "selected_for_phase2_source_updated_at",
];

/// What the reader needs at every checked version: without one of these it
/// fails closed.
const REQUIRED: Reads = &[(
    "stage1_outputs",
    &["thread_id", "raw_memory", "rollout_summary", "rollout_slug"],
)];

/// Everything it reads at the newest checked version: [`REQUIRED`] and
/// [`MERGE_COLUMNS`], which it reads when present.
#[cfg(test)]
pub(crate) const READS: Reads = &[(
    "stage1_outputs",
    &[
        "thread_id",
        "raw_memory",
        "rollout_summary",
        "rollout_slug",
        "source_updated_at",
        "selected_for_phase2",
        "selected_for_phase2_source_updated_at",
    ],
)];

/// Result of reading `memories_1.sqlite`.
#[derive(Debug, Clone, Default)]
pub struct SqliteMemories {
    pub memories: Vec<BundleMemory>,
    pub schema_version: i64,
    pub consolidation_max_thread_count: Option<i64>,
    /// Rows left out because `MEMORY.md` already holds them.
    pub merged: u32,
}

/// What a Markdown file under `<CODEX_HOME>/memories/` is to Codex.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryFile {
    /// `MEMORY.md`: every memory Codex has merged.
    Merged,
    /// `memory_summary.md`: Codex's digest of `MEMORY.md`.
    Digest,
    /// `raw_memories.md` and `rollout_summaries/`: the `stage1_outputs` rows
    /// again, queued for Codex's next merge.
    Queue,
    /// Anything else, kept as written.
    Other,
}

/// The Codex home a memory file belongs to, and what the file is to Codex.
pub fn memory_file(path: &Path) -> Option<(PathBuf, MemoryFile)> {
    let folder = path
        .ancestors()
        .skip(1)
        .find(|ancestor| ancestor.file_name().and_then(|name| name.to_str()) == Some("memories"))?;
    let relative = path.strip_prefix(folder).ok()?;
    let kind = if relative == Path::new("MEMORY.md") {
        MemoryFile::Merged
    } else if relative == Path::new("memory_summary.md") {
        MemoryFile::Digest
    } else if relative == Path::new("raw_memories.md") || relative.starts_with("rollout_summaries") {
        MemoryFile::Queue
    } else {
        MemoryFile::Other
    };
    Some((folder.parent()?.to_path_buf(), kind))
}

/// A memory cut into pieces Bridge can hold: at headings first, then at
/// blank lines, then at line ends, packing neighbours while they fit.
pub fn pieces(body: &str) -> Vec<String> {
    let body = body.trim();
    if body.chars().count() <= MAX_PIECE_CHARS {
        return vec![body.to_owned()];
    }
    let mut out = Vec::new();
    let mut current = String::new();
    for part in split_at(body, is_heading)
        .into_iter()
        .flat_map(|section| fit(section, |line| line.trim().is_empty()))
        .flat_map(|section| fit(section, |_| true))
        .flat_map(hard_split)
    {
        let joined = if current.is_empty() { part.clone() } else { format!("{current}\n{part}") };
        if joined.trim().chars().count() <= MAX_PIECE_CHARS {
            current = joined;
        } else {
            out.push(current.trim().to_owned());
            current = part;
        }
    }
    if !current.trim().is_empty() {
        out.push(current.trim().to_owned());
    }
    out.retain(|piece| !piece.is_empty());
    out
}

fn is_heading(line: &str) -> bool {
    line.starts_with("# ") || line.starts_with("## ")
}

/// `text` cut before every line `starts` matches, outside code fences.
fn split_at(text: &str, starts: impl Fn(&str) -> bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut fenced = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
        }
        if out.is_empty() || (!fenced && starts(line)) {
            out.push(String::new());
        }
        if let Some(last) = out.last_mut() {
            if !last.is_empty() {
                last.push('\n');
            }
            last.push_str(line);
        }
    }
    out
}

/// A section that fits stays whole; a longer one is cut where `starts` says.
fn fit(section: String, starts: impl Fn(&str) -> bool) -> Vec<String> {
    if section.trim().chars().count() <= MAX_PIECE_CHARS {
        vec![section]
    } else {
        split_at(&section, starts)
    }
}

/// A single line longer than Bridge holds, cut by characters.
fn hard_split(section: String) -> Vec<String> {
    if section.trim().chars().count() <= MAX_PIECE_CHARS {
        return vec![section];
    }
    let chars: Vec<char> = section.chars().collect();
    chars.chunks(MAX_PIECE_CHARS).map(|chunk| chunk.iter().collect()).collect()
}

/// One memory per piece of `body`, keyed `key`, `key#2`, ...
fn memories_from(body: &str, key: &str, source_ref: &str, source_label: &str) -> Vec<BundleMemory> {
    let pieces = pieces(body);
    let total = pieces.len();
    pieces
        .into_iter()
        .enumerate()
        .map(|(index, body)| BundleMemory {
            key: if index == 0 { key.to_owned() } else { format!("{key}#{}", index + 1) },
            scope: "global".into(),
            project_key: None,
            kind: "fact".into(),
            body,
            source_ref: source_ref.to_owned(),
            source_label: if total > 1 {
                format!("{source_label} ({} of {total})", index + 1)
            } else {
                source_label.to_owned()
            },
        })
        .collect()
}

/// Read one Markdown memory file under `<CODEX_HOME>/memories/`, in pieces
/// Bridge can hold.
pub fn read_markdown_memory(path: &Path, source_label: &str) -> Result<Vec<BundleMemory>, BridgeError> {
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
    Ok(memories_from(
        &body,
        &format!("memory:{source_label}"),
        &path.to_string_lossy(),
        source_label,
    ))
}

/// The database's schema version, once it passes the version gate and has
/// every [`REQUIRED`] column.
fn checked_schema(conn: &rusqlite::Connection) -> Result<i64, BridgeError> {
    let migration_cols = ALLOWED.columns(conn, "_sqlx_migrations").map_err(|error| {
        BridgeError::Invalid(format!("Codex memories schema could not be inspected: {error}"))
    })?;
    if !migration_cols.contains("version") || !migration_cols.contains("success") {
        return Err(BridgeError::Invalid(
            "Codex memories database schema is unrecognized (missing _sqlx_migrations); Bridge did not read it".into(),
        ));
    }
    let migration_rows = ALLOWED
        .select_where(
            conn,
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
    let missing = ALLOWED.missing(conn, REQUIRED).map_err(|error| {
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
    Ok(version)
}

/// Read `<CODEX_HOME>/memories_1.sqlite` behind its schema version gate.
/// Fails closed if the migration table is absent, the schema version is older
/// than supported, or any required `stage1_outputs` column is missing. With
/// `merged_elsewhere` (its `MEMORY.md` comes over too), a row Codex has merged
/// into `MEMORY.md` since it last changed is left out.
pub fn read_sqlite_memories(path: &Path, merged_elsewhere: bool) -> Result<SqliteMemories, BridgeError> {
    let conn = import_sqlite::open(path).map_err(|error| {
        BridgeError::Invalid(format!("Codex memories database could not be opened: {error}"))
    })?;
    let version = checked_schema(&conn)?;
    // Codex marks the rows its last merge took in, with the version it took.
    let stage1 = ALLOWED.columns(&conn, "stage1_outputs").unwrap_or_default();
    let knows_merges = MERGE_COLUMNS.iter().all(|column| stage1.contains(*column));
    let mut columns = vec!["thread_id", "raw_memory", "rollout_summary", "rollout_slug"];
    if knows_merges {
        columns.extend(MERGE_COLUMNS);
    }
    let mut rows = ALLOWED
        .select(&conn, "stage1_outputs", &columns)
        .map_err(|error| {
            BridgeError::Invalid(format!("Codex memories could not be read: {error}"))
        })?;
    rows.sort_by(|left, right| {
        import_sqlite::text(left, "thread_id").cmp(&import_sqlite::text(right, "thread_id"))
    });
    let source_ref = path.to_string_lossy().into_owned();
    let mut memories = Vec::new();
    let mut merged = 0u32;
    for row in &rows {
        let Some(thread_id) = import_sqlite::text(row, "thread_id") else {
            continue;
        };
        let in_memory_md = knows_merges
            && import_sqlite::int(row, "selected_for_phase2").is_some_and(|flag| flag != 0)
            && import_sqlite::int(row, "selected_for_phase2_source_updated_at").is_some()
            && import_sqlite::int(row, "selected_for_phase2_source_updated_at")
                == import_sqlite::int(row, "source_updated_at");
        if merged_elsewhere && in_memory_md {
            merged += 1;
            continue;
        }
        let body = import_sqlite::text(row, "raw_memory")
            .or_else(|| import_sqlite::text(row, "rollout_summary"));
        let Some(body) = body else {
            continue;
        };
        let label_suffix = import_sqlite::text(row, "rollout_slug").unwrap_or_else(|| thread_id.clone());
        memories.extend(memories_from(
            &body,
            &format!("stage1:{thread_id}"),
            &source_ref,
            &format!("{MEMORIES_DB_FILE}:{label_suffix}"),
        ));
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
        merged,
    })
}
