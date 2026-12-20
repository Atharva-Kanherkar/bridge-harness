//! Incremental scanning and persistence shared by every importer.
//!
//! JSONL sources are walked file by file. Each file's cursor is the byte offset
//! just past the last newline-terminated line consumed, a small hash of the
//! bytes immediately before that offset, and the size and mtime seen at the
//! time. Cursors are rows in `agent_usage_file_cursors`, one per transcript,
//! so a pass reads and writes only the files that changed rather than one
//! document covering every transcript. An unchanged file is skipped on the
//! stat alone; an appended file
//! resumes from its offset when the guard still matches; anything else —
//! truncation, rotation, an in-place rewrite — fails the guard and the file is
//! read from the start, where `INSERT OR IGNORE` on `(source_id,
//! native_record_id)` keeps the rescan idempotent. The database source
//! (OpenCode) instead upserts: its native record id is stable across edits,
//! so a later scan must replace the earlier, possibly preliminary, row
//! rather than ignore it. Antigravity's per-conversation databases keep a
//! row cursor per file in the same table and upsert for the same reason. A bump of [`IMPORTER_VERSION`] invalidates every
//! stored cursor and observation for a source so the next scan reparses its
//! full history under the new interpretation.

use super::{
    antigravity, claude, codex, cursor, opencode, sha256_hex, source_id_for, ParsedUsage, SourceEnv,
    IMPORTER_VERSION,
};
use crate::analytics::{
    AgentUsageObservation, AnalyticsScanRequest, AnalyticsScanResult, CoverageState,
    DiscoveredAnalyticsSource, ImporterCapability,
};
use crate::BridgeError;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// 64 bytes of JSONL tail is ample to tell a replaced file from an appended one.
pub const GUARD_LENGTH: u64 = 64;

/// Where a parse of one transcript stopped.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileCursor {
    /// Byte offset just past the last newline-terminated line consumed.
    pub offset: u64,
    /// Number of lines consumed so far; Codex record ids are line-addressed.
    pub line_no: u64,
    /// FNV-1a 64 over the `min(64, offset)` bytes ending at `offset`, hex.
    pub guard_hash: String,
    /// Size and mtime observed when the file was last read to its end. Only a
    /// cursor that reached the end can short-circuit a later pass on stat.
    pub size: u64,
    pub mtime_ms: i64,
    #[serde(default)]
    pub complete: bool,
    /// Codex reducer state as of `offset`; absent for stateless parsers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex: Option<codex::CodexScanState>,
}

/// One `.jsonl` file under a source root: path relative to the root, absolute
/// path, size and mtime.
pub(crate) type ListedFile = (String, PathBuf, u64, i64);

/// The per-file cursor table. Size, mtime and completeness are columns so a
/// pass can skip unchanged files without parsing any cursor; `cursor` holds
/// the full [`FileCursor`] for the files that did change. Existing JSONL
/// sources move their single cursor document into rows here, so upgrading
/// keeps every file's position instead of rescanning history.
pub(crate) fn install_file_cursors(tx: &Transaction<'_>) -> Result<(), BridgeError> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_usage_file_cursors (
            source_id TEXT NOT NULL,
            relative_path TEXT NOT NULL,
            size INTEGER NOT NULL,
            mtime_ms INTEGER NOT NULL,
            complete INTEGER NOT NULL,
            byte_offset INTEGER NOT NULL,
            cursor TEXT NOT NULL,
            PRIMARY KEY (source_id, relative_path)
        ) WITHOUT ROWID;
        INSERT OR REPLACE INTO agent_usage_file_cursors(source_id,relative_path,size,mtime_ms,complete,byte_offset,cursor)
            SELECT s.id, f.key,
                   COALESCE(json_extract(f.value,'$.size'),0),
                   COALESCE(json_extract(f.value,'$.mtimeMs'),0),
                   COALESCE(json_extract(f.value,'$.complete'),0),
                   COALESCE(json_extract(f.value,'$.offset'),0),
                   f.value
            FROM agent_usage_sources s, json_each(s.scan_cursor,'$.files') f
            WHERE s.agent IN ('claude','codex') AND json_valid(s.scan_cursor);
        UPDATE agent_usage_sources SET scan_cursor=NULL WHERE agent IN ('claude','codex');",
    )?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StoredFile {
    size: u64,
    mtime_ms: i64,
    complete: bool,
}

fn stored_files(db: &Connection, source_id: &str) -> Result<HashMap<String, StoredFile>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT relative_path, size, mtime_ms, complete FROM agent_usage_file_cursors WHERE source_id=?1",
    )?;
    let rows = statement.query_map(params![source_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            StoredFile {
                size: row.get::<_, i64>(1)?.max(0) as u64,
                mtime_ms: row.get(2)?,
                complete: row.get(3)?,
            },
        ))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// A file's stored cursor as saved, before it is parsed.
fn stored_cursor_text(db: &Connection, source_id: &str, relative: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT cursor FROM agent_usage_file_cursors WHERE source_id=?1 AND relative_path=?2",
            params![source_id, relative],
            |row| row.get(0),
        )
        .optional()?)
}

fn save_cursor(tx: &Transaction<'_>, source_id: &str, relative: &str, cursor: &FileCursor) -> Result<(), BridgeError> {
    let text = serde_json::to_string(cursor).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    tx.execute(
        "INSERT OR REPLACE INTO agent_usage_file_cursors(source_id,relative_path,size,mtime_ms,complete,byte_offset,cursor)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![
            source_id,
            relative,
            i64::try_from(cursor.size).unwrap_or(i64::MAX),
            cursor.mtime_ms,
            cursor.complete,
            i64::try_from(cursor.offset).unwrap_or(i64::MAX),
            text,
        ],
    )?;
    Ok(())
}

/// A short token that changes whenever any file's position moves. Callers
/// compare it across batches to tell progress from a stuck scan; it does not
/// carry the positions themselves.
fn progress_token(tx: &Transaction<'_>, source_id: &str) -> Result<String, BridgeError> {
    let (files, bytes): (i64, i64) = tx.query_row(
        "SELECT COUNT(*), COALESCE(SUM(byte_offset),0) FROM agent_usage_file_cursors WHERE source_id=?1",
        params![source_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(format!("files:{files};bytes:{bytes}"))
}

pub(crate) fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn guard_hash_at(file: &mut File, offset: u64) -> Result<String, BridgeError> {
    let length = offset.min(GUARD_LENGTH);
    if length == 0 {
        return Ok(String::new());
    }
    let mut window = vec![0_u8; length as usize];
    file.seek(SeekFrom::Start(offset - length))?;
    file.read_exact(&mut window)?;
    Ok(format!("{:016x}", fnv1a64(&window)))
}

fn guard_matches(file: &mut File, cursor: &FileCursor, size: u64) -> bool {
    if cursor.offset == 0 || cursor.offset > size || cursor.guard_hash.is_empty() {
        return false;
    }
    matches!(guard_hash_at(file, cursor.offset), Ok(hash) if hash == cursor.guard_hash)
}

/// What a line parser tells the scanner about one line.
#[derive(Debug)]
pub(crate) enum LineOutcome {
    Record(ParsedUsage),
    /// A usage-bearing line that was deliberately dropped (duplicate, no
    /// model, synthetic, fork copy). Counted as skipped.
    Skipped,
    /// Not a usage line at all.
    Ignored,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JsonlKind {
    Claude,
    Codex,
}

/// Whether any `.jsonl` file exists beneath `root`. Stops at the first one, so
/// discovery stays cheap on a history of tens of thousands of transcripts.
pub(crate) fn has_jsonl_file(root: &Path) -> bool {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => stack.push(path),
                Ok(_) if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") => return true,
                _ => {}
            }
        }
    }
    false
}

/// Lists `.jsonl` files beneath `root` with their relative path, size and
/// mtime, sorted by relative path so batches are deterministic. Entries that
/// vanish mid-walk are skipped; a partial listing beats a failed scan.
///
/// A warm scan is almost all filesystem calls: Claude Code keeps one
/// directory per working directory, and a machine can hold tens of
/// thousands of them. Each level of the tree is read, and every file
/// stat'd, across several threads.
pub(crate) fn list_jsonl_files(root: &Path) -> Vec<ListedFile> {
    let mut paths = Vec::new();
    let mut level = vec![root.to_path_buf()];
    while !level.is_empty() {
        let mut next = Vec::new();
        for (dirs, files) in parallel_map(&level, |dir| read_level(dir)) {
            next.extend(dirs);
            paths.extend(files);
        }
        level = next;
    }
    let mut found: Vec<ListedFile> = parallel_map(&paths, |path| stat_listed(root, path))
        .into_iter()
        .flatten()
        .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0));
    found
}

/// Subdirectories and `.jsonl` files directly inside `dir`.
fn read_level(dir: &Path) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let (mut dirs, mut files) = (Vec::new(), Vec::new());
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (dirs, files);
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            dirs.push(path);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") {
            files.push(path);
        }
    }
    (dirs, files)
}

/// `items.iter().map(f)` split across up to eight scoped threads, in order.
fn parallel_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let workers = std::thread::available_parallelism().map_or(1, |n| n.get()).clamp(1, 8);
    if items.len() < 64 || workers == 1 {
        return items.iter().map(f).collect();
    }
    let chunk = items.len().div_ceil(workers);
    let f = &f;
    std::thread::scope(|scope| {
        let handles: Vec<_> = items
            .chunks(chunk)
            .map(|chunk| scope.spawn(move || chunk.iter().map(f).collect::<Vec<_>>()))
            .collect();
        handles.into_iter().flat_map(|handle| handle.join().unwrap_or_default()).collect()
    })
}

fn stat_listed(root: &Path, path: &Path) -> Option<ListedFile> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    let relative = path
        .strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .into_owned();
    Some((relative, path.to_path_buf(), meta.len(), mtime_ms))
}

struct FileScan {
    cursor: FileCursor,
    records: Vec<ParsedUsage>,
    skipped: usize,
    /// True when the record budget stopped the read before end of file.
    truncated: bool,
}

/// Reads one transcript from its cursor (or from the start when the guard
/// fails) until end of file or until `budget` records are collected.
fn scan_jsonl_file(
    path: &Path,
    kind: JsonlKind,
    previous: Option<&FileCursor>,
    size: u64,
    mtime_ms: i64,
    file_fingerprint: &str,
    budget: usize,
) -> Result<FileScan, BridgeError> {
    let mut file = File::open(path)?;
    let file_stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut offset = 0_u64;
    let mut line_no = 0_u64;
    let mut codex_state = codex::CodexScanState::default();
    if let Some(previous) = previous {
        let resumable = match kind {
            JsonlKind::Codex => previous.codex.is_some(),
            JsonlKind::Claude => true,
        };
        if resumable && guard_matches(&mut file, previous, size) {
            offset = previous.offset;
            line_no = previous.line_no;
            if let Some(state) = &previous.codex {
                codex_state = state.clone();
            }
        }
    }
    file.seek(SeekFrom::Start(offset))?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut records = Vec::new();
    let mut skipped = 0_usize;
    let mut truncated = false;
    let mut line = Vec::new();
    loop {
        if records.len() >= budget {
            truncated = true;
            break;
        }
        line.clear();
        let read = reader.read_until(b'\n', &mut line)?;
        if read == 0 {
            break;
        }
        if line.last() != Some(&b'\n') {
            // A writer may still be appending to this line; leave it for the
            // next pass so a half record is never counted twice.
            break;
        }
        offset += read as u64;
        line_no += 1;
        let text = line.strip_suffix(b"\n").unwrap_or(&line);
        let text = text.strip_suffix(b"\r").unwrap_or(text);
        let Ok(text) = std::str::from_utf8(text) else {
            continue;
        };
        let outcome = match kind {
            JsonlKind::Claude => claude::parse_line(text),
            JsonlKind::Codex => codex::parse_line(
                text,
                &mut codex_state,
                file_fingerprint,
                &file_stem,
                line_no,
            ),
        };
        match outcome {
            LineOutcome::Record(record) => records.push(record),
            LineOutcome::Skipped => skipped += 1,
            LineOutcome::Ignored => {}
        }
    }
    let mut file = reader.into_inner();
    let guard_hash = guard_hash_at(&mut file, offset)?;
    Ok(FileScan {
        cursor: FileCursor {
            offset,
            line_no,
            guard_hash,
            size,
            mtime_ms,
            complete: !truncated,
            codex: (kind == JsonlKind::Codex).then_some(codex_state),
        },
        records,
        skipped,
        truncated,
    })
}

/// Dispatches one bounded batch for whatever source the request names.
#[cfg(test)]
pub(crate) fn run(
    db: &Connection,
    request: &AnalyticsScanRequest,
    env: &SourceEnv,
) -> Result<AnalyticsScanResult, BridgeError> {
    run_listed(db, request, env, None)
}

/// [`run`] with a JSONL listing taken beforehand, so a caller can walk the
/// transcript tree before it takes the database lock. `None` lists here.
pub(crate) fn run_listed(
    db: &Connection,
    request: &AnalyticsScanRequest,
    env: &SourceEnv,
    listing: Option<Vec<ListedFile>>,
) -> Result<AnalyticsScanResult, BridgeError> {
    run_planned(db, request, env, listing, None, Prewritten::default())
}

/// What a JSONL pass read from the store before it parsed anything: each
/// file's stored stat, and the stored cursor text of every changed file it
/// resumed from.
#[derive(Debug, Clone, PartialEq, Eq)]
struct JsonlSeen {
    stored: HashMap<String, StoredFile>,
    cursors: HashMap<String, Option<String>>,
}

/// One JSONL pass worked out with no lock held: the stored state it read on
/// a read connection, and what it parsed from the transcripts. The writer
/// saves it only if the stored state is still exactly what the plan read;
/// otherwise it parses again under its own transaction, as it always did.
pub(crate) struct JsonlPlan {
    kind: JsonlKind,
    seen: JsonlSeen,
    batch: JsonlBatch,
}

/// What a JSONL pass saves: the records in file order, every cursor that
/// moved, every cursor to drop, and the counts.
struct JsonlBatch {
    records: Vec<(ParsedUsage, String)>,
    advanced: Vec<(String, FileCursor)>,
    dropped: Vec<String>,
    skipped: usize,
    truncated: bool,
}

/// Plan the JSONL pass `request` asks for over `files`, reading the stored
/// cursors on `db` (a read connection) and parsing the changed transcripts.
/// `None` for a source that is not JSONL or not supported.
pub(crate) fn plan_jsonl(
    db: &Connection,
    request: &AnalyticsScanRequest,
    files: &[ListedFile],
) -> Result<Option<JsonlPlan>, BridgeError> {
    let source = &request.source;
    if source.capability == ImporterCapability::Unsupported {
        return Ok(None);
    }
    let kind = match source.agent.as_str() {
        "claude" => JsonlKind::Claude,
        "codex" => JsonlKind::Codex,
        _ => return Ok(None),
    };
    let source_id = source_id_for(source);
    let stored = stored_files(db, &source_id)?;
    let mut cursors = HashMap::new();
    let batch = read_jsonl_batch(
        files,
        kind,
        &stored,
        |relative| {
            let text = stored_cursor_text(db, &source_id, relative)?;
            cursors.insert(relative.to_owned(), text.clone());
            Ok(text)
        },
        request.max_records,
    )?;
    Ok(Some(JsonlPlan { kind, seen: JsonlSeen { stored, cursors }, batch }))
}

/// Whether the store, inside the writer's transaction, still holds exactly
/// what `seen` read: then the plan's batch is the batch this transaction
/// would parse.
fn still_seen(db: &Connection, source_id: &str, seen: &JsonlSeen) -> Result<bool, BridgeError> {
    if stored_files(db, source_id)? != seen.stored {
        return Ok(false);
    }
    for (relative, text) in &seen.cursors {
        if stored_cursor_text(db, source_id, relative)? != *text {
            return Ok(false);
        }
    }
    Ok(true)
}

/// A pass over any supported source worked out with no lock held: the stored
/// state it read on a read connection and what it parsed. The writer saves it
/// only while the stored state is still exactly what the plan read.
pub(crate) enum SourcePlan {
    Jsonl(JsonlPlan),
    OpenCode(opencode::OpenCodePlan),
    Antigravity(antigravity::AntigravityPlan),
}

impl SourcePlan {
    fn records(&mut self) -> &mut Vec<(ParsedUsage, String)> {
        match self {
            SourcePlan::Jsonl(plan) => &mut plan.batch.records,
            SourcePlan::OpenCode(plan) => &mut plan.batch.records,
            SourcePlan::Antigravity(plan) => &mut plan.batch.records,
        }
    }

    /// Records the plan has not saved yet.
    pub(crate) fn pending_records(&self) -> usize {
        match self {
            SourcePlan::Jsonl(plan) => plan.batch.records.len(),
            SourcePlan::OpenCode(plan) => plan.batch.records.len(),
            SourcePlan::Antigravity(plan) => plan.batch.records.len(),
        }
    }

    /// Database sources upsert; JSONL ignores a record it already has.
    fn replace(&self) -> bool {
        !matches!(self, SourcePlan::Jsonl(_))
    }

    /// Whether `db` still holds the stored state this plan read.
    fn still_seen(&self, db: &Connection, source_id: &str) -> Result<bool, BridgeError> {
        match self {
            SourcePlan::Jsonl(plan) => still_seen(db, source_id, &plan.seen),
            SourcePlan::OpenCode(plan) => plan.still_seen(db, source_id),
            SourcePlan::Antigravity(plan) => plan.still_seen(db, source_id),
        }
    }
}

/// Plan the pass `request` asks for on `read`, a read connection. `listing`
/// is the JSONL walk; other sources read their own files. `None` for a
/// source no importer plans.
pub(crate) fn plan_source(
    read: &Connection,
    request: &AnalyticsScanRequest,
    listing: Option<&[ListedFile]>,
) -> Result<Option<SourcePlan>, BridgeError> {
    let source = &request.source;
    if source.capability == ImporterCapability::Unsupported {
        return Ok(None);
    }
    let source_id = source_id_for(source);
    Ok(match source.agent.as_str() {
        "claude" | "codex" => match listing {
            Some(listing) => plan_jsonl(read, request, listing)?.map(SourcePlan::Jsonl),
            None => None,
        },
        "opencode" => Some(SourcePlan::OpenCode(opencode::plan(
            read,
            &source_id,
            source,
            request.cursor.as_deref(),
            request.max_records,
        )?)),
        antigravity::AGENT => Some(SourcePlan::Antigravity(antigravity::plan(
            read,
            &source_id,
            source,
            request.max_records,
        )?)),
        _ => None,
    })
}

/// What earlier transactions of a planned pass already saved, before the
/// last one saves the rest with the cursors.
#[derive(Debug, Default)]
pub(crate) struct Prewritten {
    pub observations: Vec<AgentUsageObservation>,
    pub ignored: usize,
}

impl Prewritten {
    /// `persisted` with what earlier chunks saved in front of it.
    pub(crate) fn joined(self, persisted: Persisted) -> Persisted {
        let mut observations = self.observations;
        observations.extend(persisted.observations);
        Persisted { observations, ignored: self.ignored + persisted.ignored }
    }
}

/// Save the first `chunk` of the plan's records in a transaction of their
/// own, after checking the stored state is still what the plan read. No
/// cursor moves: those wait for [`run_planned`], after every record. A
/// record saved here and lost to a crash before then is read again next
/// pass, and the unique key ignores or replaces it. `false` (nothing saved)
/// when the plan went stale; the last pass then parses under its lock.
pub(crate) fn write_plan_chunk(
    db: &Connection,
    request: &AnalyticsScanRequest,
    plan: &mut SourcePlan,
    chunk: usize,
    prewritten: &mut Prewritten,
) -> Result<bool, BridgeError> {
    let source_id = source_id_for(&request.source);
    let tx = db.unchecked_transaction()?;
    let current: Option<String> = tx
        .query_row(
            "SELECT importer_version FROM agent_usage_sources WHERE id=?1",
            params![source_id],
            |row| row.get(0),
        )
        .optional()?;
    if current.as_deref() != Some(IMPORTER_VERSION) || !plan.still_seen(&tx, &source_id)? {
        return Ok(false);
    }
    let replace = plan.replace();
    let records = plan.records();
    let records: Vec<_> = records.drain(..chunk.min(records.len())).collect();
    let persisted = persist_records(&tx, &source_id, &request.source.agent, records, replace)?;
    tx.commit()?;
    prewritten.observations.extend(persisted.observations);
    prewritten.ignored += persisted.ignored;
    Ok(true)
}

/// Bring a source's row up to date in a transaction of its own: insert or
/// refresh it, and wipe what an older importer saved. Run before planning,
/// so the plan reads the wiped state and survives into the save.
pub(crate) fn prepare_source(db: &Connection, source: &DiscoveredAnalyticsSource) -> Result<(), BridgeError> {
    let tx = db.unchecked_transaction()?;
    ensure_source_row(&tx, &source_id_for(source), source)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
static PARSED_UNDER_LOCK: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// Count a pass that parsed its source inside the writer's transaction (no
/// plan, or a stale one). Tests read it per source, so parallel tests on
/// other sources do not disturb it.
fn note_parsed_under_lock(_source_id: &str) {
    #[cfg(test)]
    PARSED_UNDER_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(_source_id.to_owned());
}

#[cfg(test)]
pub(crate) fn parsed_under_lock(source_id: &str) -> usize {
    PARSED_UNDER_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .iter()
        .filter(|id| *id == source_id)
        .count()
}

/// [`run_listed`] with a plan made beforehand on a read connection
/// ([`plan_source`] over the same `listing`), whose first records
/// [`write_plan_chunk`] may already have saved (`prewritten`). A plan whose
/// stored state moved meanwhile is thrown away and the pass is parsed here.
pub(crate) fn run_planned(
    db: &Connection,
    request: &AnalyticsScanRequest,
    env: &SourceEnv,
    listing: Option<Vec<ListedFile>>,
    plan: Option<SourcePlan>,
    prewritten: Prewritten,
) -> Result<AnalyticsScanResult, BridgeError> {
    let source = &request.source;
    let source_id = source_id_for(source);
    let tx = db.unchecked_transaction()?;
    let stored_cursor = ensure_source_row(&tx, &source_id, source)?;
    if source.capability == ImporterCapability::Unsupported {
        let reason = source
            .reason
            .clone()
            .or_else(|| Some(cursor::UNSUPPORTED_REASON.to_string()));
        finish_source(
            &tx,
            &source_id,
            None,
            CoverageState::Unsupported,
            reason.as_deref(),
            None,
        )?;
        tx.commit()?;
        return Ok(AnalyticsScanResult {
            observations: vec![],
            attributions: vec![],
            next_cursor: None,
            records_imported: 0,
            records_skipped: 0,
            coverage: CoverageState::Unsupported,
            warning: reason,
        });
    }
    let cursor_text = request.cursor.clone().or(stored_cursor);
    let plan = match plan {
        Some(plan) if plan.still_seen(&tx, &source_id)? => Some(plan),
        _ => None,
    };
    let result = match (source.agent.as_str(), plan) {
        ("claude", plan) => scan_jsonl_source(
            &tx,
            &source_id,
            source,
            JsonlKind::Claude,
            listing,
            plan,
            prewritten,
            request.max_records,
        ),
        ("codex", plan) => scan_jsonl_source(
            &tx,
            &source_id,
            source,
            JsonlKind::Codex,
            listing,
            plan,
            prewritten,
            request.max_records,
        ),
        ("opencode", Some(SourcePlan::OpenCode(plan))) => {
            opencode::apply(&tx, &source_id, plan.batch, prewritten)
        }
        ("opencode", _) => {
            note_parsed_under_lock(&source_id);
            opencode::scan(
                &tx,
                &source_id,
                source,
                cursor_text.as_deref(),
                request.max_records,
                env,
            )
        }
        (antigravity::AGENT, Some(SourcePlan::Antigravity(plan))) => {
            antigravity::apply(&tx, &source_id, plan.batch, prewritten)
        }
        (antigravity::AGENT, _) => {
            note_parsed_under_lock(&source_id);
            antigravity::scan(&tx, &source_id, source, request.max_records)
        }
        (other, _) => Err(BridgeError::Invalid(format!(
            "no usage importer for agent {other:?}"
        ))),
    };
    match result {
        Ok(result) => {
            tx.commit()?;
            result.validate_for(request)?;
            Ok(result)
        }
        Err(error) => {
            // Record the failure on the source row and keep the cursor.
            let _ = finish_source(
                &tx,
                &source_id,
                cursor_text.as_deref(),
                CoverageState::Unreadable,
                Some(&error.to_string()),
                None,
            );
            let _ = tx.commit();
            Err(error)
        }
    }
}

/// A JSONL pass: the plan's batch when one is still current, otherwise the
/// changed transcripts parsed here. `prewritten` counts only with the plan;
/// a pass parsed here reads those records again and ignores them.
#[allow(clippy::too_many_arguments)]
fn scan_jsonl_source(
    tx: &Transaction<'_>,
    source_id: &str,
    source: &DiscoveredAnalyticsSource,
    kind: JsonlKind,
    listing: Option<Vec<ListedFile>>,
    plan: Option<SourcePlan>,
    prewritten: Prewritten,
    max_records: usize,
) -> Result<AnalyticsScanResult, BridgeError> {
    let files = listing.unwrap_or_else(|| list_jsonl_files(&source.location));
    let planned = match plan {
        Some(SourcePlan::Jsonl(plan)) if plan.kind == kind => Some(plan.batch),
        _ => None,
    };
    let (batch, prewritten) = match planned {
        Some(batch) => (batch, prewritten),
        None => {
            note_parsed_under_lock(source_id);
            let stored = stored_files(tx, source_id)?;
            let batch = read_jsonl_batch(
                &files,
                kind,
                &stored,
                |relative| stored_cursor_text(tx, source_id, relative),
                max_records,
            )?;
            (batch, Prewritten::default())
        }
    };
    let JsonlBatch { records, advanced, dropped, mut skipped, truncated } = batch;

    // Records first: a cursor must never move past rows that were not saved.
    let persisted = prewritten.joined(persist_records(tx, source_id, &source.agent, records, false)?);
    skipped += persisted.ignored;
    for relative in &dropped {
        tx.execute(
            "DELETE FROM agent_usage_file_cursors WHERE source_id=?1 AND relative_path=?2",
            params![source_id, relative],
        )?;
    }
    for (relative, cursor) in &advanced {
        save_cursor(tx, source_id, relative, cursor)?;
    }
    let coverage = if truncated {
        CoverageState::Partial
    } else if persisted.observations.is_empty() && files.is_empty() {
        CoverageState::Empty
    } else {
        CoverageState::Complete
    };
    let token = progress_token(tx, source_id)?;
    finish_source(
        tx,
        source_id,
        Some(&token),
        coverage,
        None,
        Some((persisted.observations.len(), skipped)),
    )?;
    Ok(AnalyticsScanResult {
        records_imported: persisted.observations.len(),
        observations: persisted.observations,
        attributions: vec![],
        next_cursor: Some(token),
        records_skipped: skipped,
        coverage,
        warning: None,
    })
}

/// Read every changed transcript in `files` from its stored cursor, until
/// `max_records` records are collected. Needs no database beyond
/// `cursor_text`, which returns a changed file's stored cursor as saved.
fn read_jsonl_batch(
    files: &[ListedFile],
    kind: JsonlKind,
    stored: &HashMap<String, StoredFile>,
    mut cursor_text: impl FnMut(&str) -> Result<Option<String>, BridgeError>,
    max_records: usize,
) -> Result<JsonlBatch, BridgeError> {
    let present: HashSet<&str> = files.iter().map(|f| f.0.as_str()).collect();
    let mut dropped: Vec<String> = stored
        .keys()
        .filter(|relative| !present.contains(relative.as_str()))
        .cloned()
        .collect();

    let mut records: Vec<(ParsedUsage, String)> = Vec::new();
    let mut advanced: Vec<(String, FileCursor)> = Vec::new();
    let mut skipped = 0_usize;
    let mut truncated = false;
    let mut seen_ids: HashSet<String> = HashSet::new();
    for (relative, path, size, mtime_ms) in files {
        let known = stored.get(relative);
        if let Some(known) = known {
            if known.complete && known.size == *size && known.mtime_ms == *mtime_ms {
                continue;
            }
        }
        let budget = max_records - records.len();
        if budget == 0 {
            truncated = true;
            break;
        }
        let previous: Option<FileCursor> = match known {
            Some(_) => cursor_text(relative)?.and_then(|text| serde_json::from_str(&text).ok()),
            None => None,
        };
        let file_fingerprint = sha256_hex(relative);
        let scan = match scan_jsonl_file(
            path,
            kind,
            previous.as_ref(),
            *size,
            *mtime_ms,
            &file_fingerprint,
            budget,
        ) {
            Ok(scan) => scan,
            // A file that vanished or cannot be opened is left for the next
            // pass; its cursor is dropped so it is read fresh then.
            Err(_) => {
                if known.is_some() {
                    dropped.push(relative.clone());
                }
                continue;
            }
        };
        skipped += scan.skipped;
        for record in scan.records {
            if !seen_ids.insert(record.native_record_id.clone()) {
                skipped += 1;
                continue;
            }
            records.push((record, file_fingerprint.clone()));
        }
        advanced.push((relative.clone(), scan.cursor));
        if scan.truncated {
            truncated = true;
            break;
        }
    }
    Ok(JsonlBatch { records, advanced, dropped, skipped, truncated })
}

pub(crate) struct Persisted {
    pub observations: Vec<AgentUsageObservation>,
    /// Rows the unique constraint refused: already imported on an earlier pass.
    pub ignored: usize,
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// Inserts or refreshes the source row and returns its stored cursor.
///
/// When the stored row predates the running [`IMPORTER_VERSION`], its cursor
/// and every observation and attribution already imported from it are wiped
/// so the caller rescans the source's full history from scratch under the
/// new parser instead of silently keeping rows a fix invalidated.
pub(crate) fn ensure_source_row(
    tx: &Transaction<'_>,
    source_id: &str,
    source: &DiscoveredAnalyticsSource,
) -> Result<Option<String>, BridgeError> {
    let now = now();
    tx.execute(
        "INSERT INTO agent_usage_sources(id,agent,provider,location_fingerprint,detected_version,coverage_state,coverage_reason,importer_version,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)
         ON CONFLICT(location_fingerprint) DO UPDATE SET
            detected_version=COALESCE(excluded.detected_version, agent_usage_sources.detected_version),
            updated_at=excluded.updated_at",
        params![
            source_id,
            source.agent,
            source.provider,
            source.location_fingerprint,
            source.detected_version,
            source.coverage.as_str(),
            source.reason,
            IMPORTER_VERSION,
            now,
        ],
    )?;
    let stored: Option<(Option<String>, String)> = tx
        .query_row(
            "SELECT scan_cursor, importer_version FROM agent_usage_sources WHERE id=?1",
            params![source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((cursor, stored_version)) = stored else {
        return Ok(None);
    };
    if stored_version != IMPORTER_VERSION {
        tx.execute(
            "DELETE FROM agent_usage_attributions WHERE source_id=?1",
            params![source_id],
        )?;
        tx.execute(
            "DELETE FROM agent_usage_observations WHERE source_id=?1",
            params![source_id],
        )?;
        tx.execute(
            "DELETE FROM agent_usage_file_cursors WHERE source_id=?1",
            params![source_id],
        )?;
        tx.execute(
            "UPDATE agent_usage_sources SET scan_cursor=NULL, importer_version=?2 WHERE id=?1",
            params![source_id, IMPORTER_VERSION],
        )?;
        return Ok(None);
    }
    Ok(cursor)
}

/// Writes the batch outcome onto the source row: cursor, coverage, counters
/// and the coverage window widened by what was just imported.
pub(crate) fn finish_source(
    tx: &Transaction<'_>,
    source_id: &str,
    cursor_json: Option<&str>,
    coverage: CoverageState,
    reason: Option<&str>,
    counts: Option<(usize, usize)>,
) -> Result<(), BridgeError> {
    let now = now();
    let (imported, skipped) = counts.unwrap_or((0, 0));
    let failed = matches!(coverage, CoverageState::Unreadable);
    tx.execute(
        "UPDATE agent_usage_sources SET
            scan_cursor=COALESCE(?2, scan_cursor),
            coverage_state=?3,
            coverage_reason=?4,
            records_imported=records_imported+?5,
            records_skipped=records_skipped+?6,
            last_successful_scan_at=CASE WHEN ?7 THEN last_successful_scan_at ELSE ?8 END,
            last_error=CASE WHEN ?7 THEN ?4 ELSE NULL END,
            importer_version=?9,
            coverage_start_at=(SELECT MIN(occurred_at) FROM agent_usage_observations WHERE source_id=?1),
            coverage_end_at=(SELECT MAX(occurred_at) FROM agent_usage_observations WHERE source_id=?1),
            updated_at=?8
         WHERE id=?1",
        params![
            source_id,
            cursor_json,
            coverage.as_str(),
            reason,
            imported as i64,
            skipped as i64,
            failed,
            now,
            IMPORTER_VERSION,
        ],
    )?;
    Ok(())
}

fn session_row_id(source_id: &str, native_session_id: &str) -> String {
    sha256_hex(&format!("{source_id}|session|{native_session_id}"))[..32].to_string()
}

fn observation_row_id(source_id: &str, native_record_id: &str) -> String {
    sha256_hex(&format!("{source_id}|record|{native_record_id}"))[..32].to_string()
}

fn project_label(path: &str) -> Option<String> {
    Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
}

/// Persists a batch: session rows first, then observations.
///
/// `replace` is false for JSONL sources, where `INSERT OR IGNORE` keeps a
/// rescan of a rewritten file from double counting a native record id it
/// already has a row for. It is true for sources whose native record id can
/// be revisited with different content — OpenCode's message id is stable
/// across edits, so a later scan must overwrite the earlier (possibly
/// preliminary) row instead of leaving it stale.
pub(crate) fn persist_records(
    tx: &Transaction<'_>,
    source_id: &str,
    agent: &str,
    records: Vec<(ParsedUsage, String)>,
    replace: bool,
) -> Result<Persisted, BridgeError> {
    let now = now();
    let mut observations = Vec::with_capacity(records.len());
    let mut ignored = 0_usize;
    for (record, file_fingerprint) in records {
        let session_row = match &record.native_session_id {
            Some(native_session_id) => {
                let id = session_row_id(source_id, native_session_id);
                tx.execute(
                    "INSERT INTO agent_usage_sessions(id,source_id,native_session_id,parent_native_session_id,agent,provider,model,project_label,project_path_fingerprint,session_type,started_at,ended_at,created_at,updated_at)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11,?12,?12)
                     ON CONFLICT(source_id,native_session_id) DO UPDATE SET
                        parent_native_session_id=COALESCE(agent_usage_sessions.parent_native_session_id, excluded.parent_native_session_id),
                        model=COALESCE(excluded.model, agent_usage_sessions.model),
                        project_label=COALESCE(agent_usage_sessions.project_label, excluded.project_label),
                        project_path_fingerprint=COALESCE(agent_usage_sessions.project_path_fingerprint, excluded.project_path_fingerprint),
                        session_type=COALESCE(agent_usage_sessions.session_type, excluded.session_type),
                        started_at=CASE WHEN agent_usage_sessions.started_at IS NULL OR excluded.started_at < agent_usage_sessions.started_at THEN excluded.started_at ELSE agent_usage_sessions.started_at END,
                        ended_at=CASE WHEN agent_usage_sessions.ended_at IS NULL OR excluded.ended_at > agent_usage_sessions.ended_at THEN excluded.ended_at ELSE agent_usage_sessions.ended_at END,
                        updated_at=excluded.updated_at",
                    params![
                        id,
                        source_id,
                        native_session_id,
                        record.parent_native_session_id,
                        agent,
                        record.provider,
                        record.model,
                        record.project_path.as_deref().and_then(project_label),
                        record.project_path.as_deref().map(sha256_hex),
                        record.session_type,
                        record.occurred_at,
                        now,
                    ],
                )?;
                Some(id)
            }
            None => None,
        };
        let observation = AgentUsageObservation {
            source_id: source_id.to_string(),
            native_record_id: record.native_record_id.clone(),
            native_session_id: record.native_session_id.clone(),
            occurred_at: record.occurred_at.clone(),
            model: record.model.clone(),
            input_semantics: record.input_semantics.to_string(),
            output_semantics: record.output_semantics.to_string(),
            usage: record.usage.clone(),
            numeric_usage: record.numeric_usage.clone(),
            importer_version: IMPORTER_VERSION.to_string(),
        };
        observation.validate()?;
        let cost_source = record.reported_cost_microusd.map(|_| "provider_reported");
        let upsert_clause = if replace {
            " ON CONFLICT(source_id,native_record_id) DO UPDATE SET
                session_id=excluded.session_id,
                occurred_at=excluded.occurred_at,
                model=excluded.model,
                input_semantics=excluded.input_semantics,
                output_semantics=excluded.output_semantics,
                total_input_tokens=excluded.total_input_tokens,
                uncached_input_tokens=excluded.uncached_input_tokens,
                cache_read_tokens=excluded.cache_read_tokens,
                cache_write_tokens=excluded.cache_write_tokens,
                output_tokens=excluded.output_tokens,
                reasoning_tokens=excluded.reasoning_tokens,
                tool_use_tokens=excluded.tool_use_tokens,
                provider_reported_total_tokens=excluded.provider_reported_total_tokens,
                exact_total_formula=excluded.exact_total_formula,
                reported_cost_microusd=excluded.reported_cost_microusd,
                cost_source=excluded.cost_source,
                numeric_usage_json=excluded.numeric_usage_json,
                source_file_fingerprint=excluded.source_file_fingerprint,
                importer_version=excluded.importer_version"
        } else {
            " ON CONFLICT(source_id,native_record_id) DO NOTHING"
        };
        let changed = tx.execute(
            &format!(
                "INSERT INTO agent_usage_observations(
                id,source_id,session_id,native_record_id,occurred_at,model,input_semantics,output_semantics,
                total_input_tokens,uncached_input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,reasoning_tokens,tool_use_tokens,
                provider_reported_total_tokens,exact_total_formula,reported_cost_microusd,cost_source,
                numeric_usage_json,source_file_fingerprint,importer_version,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23){upsert_clause}"
            ),
            params![
                observation_row_id(source_id, &record.native_record_id),
                source_id,
                session_row,
                record.native_record_id,
                record.occurred_at,
                record.model,
                record.input_semantics,
                record.output_semantics,
                record.usage.total_input_tokens,
                record.usage.uncached_input_tokens,
                record.usage.cache_read_tokens,
                record.usage.cache_write_tokens,
                record.usage.output_tokens,
                record.usage.reasoning_tokens,
                record.usage.tool_use_tokens,
                record.usage.provider_reported_total_tokens,
                record.usage.exact_total_formula.as_str(),
                record.reported_cost_microusd,
                cost_source,
                record.numeric_usage.to_json()?,
                file_fingerprint,
                IMPORTER_VERSION,
                now,
            ],
        )?;
        if changed == 0 {
            ignored += 1;
        } else {
            observations.push(observation);
        }
    }
    Ok(Persisted {
        observations,
        ignored,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage_import::opencode::fixtures as oc;

    fn opencode_request(env: &SourceEnv, max_records: usize) -> AnalyticsScanRequest {
        AnalyticsScanRequest {
            source: opencode::discover(env),
            cursor: None,
            max_records,
        }
    }

    fn insert_opencode_message(
        history: &Connection,
        id: &str,
        time_updated: i64,
        output_tokens: i64,
    ) {
        oc::insert_message(
            history,
            id,
            "ses_1",
            time_updated,
            &oc::assistant_data(
                "claude-sonnet-5",
                "anthropic",
                100,
                output_tokens,
                0,
                10,
                5,
                0.01,
                time_updated - 20,
            ),
        );
    }

    /// Codex finding: OpenCode keeps a stable message id while the assistant
    /// turn is updated. A real incremental scan must revisit that id and
    /// replace the preliminary observation without double counting it.
    #[test]
    fn opencode_scan_replaces_an_updated_message() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        let env = SourceEnv::for_home(dir.path().join("home"));
        let history_path = env.opencode_db_path();
        std::fs::create_dir_all(history_path.parent().unwrap()).unwrap();
        let history = oc::create_db(&history_path);
        oc::insert_session(&history, "ses_1", None, "/tmp/project");
        insert_opencode_message(&history, "msg_1", 100, 5);

        let first = run(&db, &opencode_request(&env, 100), &env).unwrap();
        assert_eq!(first.records_imported, 1);
        assert_eq!(first.coverage, CoverageState::Complete);

        history
            .execute(
                "UPDATE message SET time_updated=?2, data=?3 WHERE id=?1",
                params![
                    "msg_1",
                    200,
                    oc::assistant_data(
                        "claude-opus-5",
                        "anthropic",
                        500,
                        230,
                        10,
                        40,
                        8,
                        0.025,
                        180,
                    )
                ],
            )
            .unwrap();

        let updated = run(&db, &opencode_request(&env, 100), &env).unwrap();
        assert_eq!(updated.records_imported, 1);
        assert_eq!(updated.records_skipped, 0);
        let (rows, model, output, cost): (i64, String, i64, i64) = db
            .query_row(
                "SELECT COUNT(*), MAX(model), MAX(output_tokens), MAX(reported_cost_microusd)
                 FROM agent_usage_observations WHERE native_record_id='msg_1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(rows, 1, "the stable native id must remain unique");
        assert_eq!(model, "claude-opus-5");
        assert_eq!(output, 230);
        assert_eq!(cost, 25_000);
    }

    /// A version reset is committed even when the first rebuild attempt
    /// fails. The retry must start from an empty cursor and rebuild the whole
    /// source across bounded batches, without reviving stale observations or
    /// attributions and without wiping the first successful retry batch.
    #[test]
    fn importer_version_reset_survives_failure_and_rebuilds_in_batches() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        let env = SourceEnv::for_home(dir.path().join("home"));
        let history_path = env.opencode_db_path();
        std::fs::create_dir_all(history_path.parent().unwrap()).unwrap();
        let history = oc::create_db(&history_path);
        oc::insert_session(&history, "ses_1", None, "/tmp/project");
        insert_opencode_message(&history, "msg_1", 100, 10);
        insert_opencode_message(&history, "msg_2", 200, 20);
        insert_opencode_message(&history, "msg_3", 300, 30);

        let initial = run(&db, &opencode_request(&env, 100), &env).unwrap();
        assert_eq!(initial.records_imported, 3);
        let source_id = source_id_for(&opencode::discover(&env));
        let observation_id: String = db
            .query_row(
                "SELECT id FROM agent_usage_observations WHERE native_record_id='msg_1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        db.execute(
            "INSERT INTO agent_usage_attributions(
                id,source_id,observation_id,attribution_kind,attribution_value,attribution_source,created_at)
             VALUES('stale-attribution',?1,?2,'tool','old','test','now')",
            params![source_id, observation_id],
        )
        .unwrap();
        db.execute(
            "UPDATE agent_usage_sources SET importer_version='usage-import/0' WHERE id=?1",
            params![source_id],
        )
        .unwrap();

        history
            .execute("ALTER TABLE session RENAME TO session_broken", [])
            .unwrap();
        let failure = run(&db, &opencode_request(&env, 2), &env).unwrap_err();
        assert!(failure.to_string().contains("no such table: session"));
        let (cursor, version, coverage, last_error): (
            Option<String>,
            String,
            String,
            Option<String>,
        ) = db
            .query_row(
                "SELECT scan_cursor, importer_version, coverage_state, last_error
                 FROM agent_usage_sources WHERE id=?1",
                params![source_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(cursor, None, "the old high-water mark must be discarded");
        assert_eq!(version, IMPORTER_VERSION);
        assert_eq!(coverage, "unreadable");
        assert!(last_error.unwrap().contains("no such table: session"));
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM agent_usage_observations", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM agent_usage_attributions", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            0
        );

        history
            .execute("ALTER TABLE session_broken RENAME TO session", [])
            .unwrap();
        let first_retry = run(&db, &opencode_request(&env, 2), &env).unwrap();
        assert_eq!(first_retry.records_imported, 2);
        assert_eq!(first_retry.coverage, CoverageState::Partial);
        let second_retry = run(&db, &opencode_request(&env, 2), &env).unwrap();
        assert_eq!(second_retry.records_imported, 1);
        assert_eq!(second_retry.coverage, CoverageState::Complete);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM agent_usage_observations", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            3
        );
        assert_eq!(
            run(&db, &opencode_request(&env, 2), &env)
                .unwrap()
                .records_imported,
            0
        );
    }

    #[test]
    fn fnv1a_is_stable() {
        assert_eq!(fnv1a64(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a64(b"a"), 0xaf63_dc4c_8601_ec8c);
    }

    /// Enough directories and files to take the threaded path: every
    /// transcript is found once, nothing else is, and the order is stable.
    #[test]
    fn listing_a_wide_tree_finds_every_transcript_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for project in 0..120 {
            let nested = root.join(format!("p{project:03}/subagents"));
            std::fs::create_dir_all(&nested).unwrap();
            std::fs::write(root.join(format!("p{project:03}/s.jsonl")), b"{}\n").unwrap();
            std::fs::write(nested.join("a.jsonl"), b"{}\n").unwrap();
            std::fs::write(root.join(format!("p{project:03}/notes.txt")), b"x").unwrap();
        }
        assert!(has_jsonl_file(root));
        let files = list_jsonl_files(root);
        assert_eq!(files.len(), 240);
        assert!(files.windows(2).all(|pair| pair[0].0 < pair[1].0));
        assert_eq!(files[0].0, "p000/s.jsonl");
        assert_eq!(files[1].0, "p000/subagents/a.jsonl");
        assert!(files.iter().all(|file| file.2 == 3));
        assert!(!has_jsonl_file(&root.join("p000/missing")));
    }

    /// Upgrading moves a JSONL source's single cursor document into rows,
    /// keeping every position, and leaves the database source's cursor alone.
    #[test]
    fn install_moves_a_cursor_document_into_file_rows() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE agent_usage_sources(id TEXT PRIMARY KEY, agent TEXT NOT NULL, scan_cursor TEXT);
             INSERT INTO agent_usage_sources VALUES
                ('claude-1','claude','{\"files\":{\"p/a.jsonl\":{\"offset\":10,\"lineNo\":2,\"guardHash\":\"abc\",\"size\":10,\"mtimeMs\":5,\"complete\":true}}}'),
                ('codex-1','codex','not json'),
                ('opencode-1','opencode','{\"updatedAt\":7}');",
        )
        .unwrap();
        let tx = db.unchecked_transaction().unwrap();
        install_file_cursors(&tx).unwrap();
        let stored = stored_files(&tx, "claude-1").unwrap();
        let file = stored.get("p/a.jsonl").unwrap();
        assert_eq!((file.size, file.mtime_ms, file.complete), (10, 5, true));
        let cursor: FileCursor =
            serde_json::from_str(&stored_cursor_text(&tx, "claude-1", "p/a.jsonl").unwrap().unwrap()).unwrap();
        assert_eq!((cursor.offset, cursor.line_no, cursor.guard_hash.as_str()), (10, 2, "abc"));
        assert_eq!(progress_token(&tx, "claude-1").unwrap(), "files:1;bytes:10");
        assert!(stored_files(&tx, "codex-1").unwrap().is_empty());
        let cursors: Vec<Option<String>> = tx
            .prepare("SELECT scan_cursor FROM agent_usage_sources ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(cursors, vec![None, None, Some("{\"updatedAt\":7}".into())]);
    }
}
