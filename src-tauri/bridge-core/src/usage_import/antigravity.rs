//! Antigravity: `~/.gemini/antigravity*/conversations/<conversation>.db`.
//!
//! Every Antigravity surface keeps one SQLite file per conversation, named by
//! the conversation id: the ACP server Bridge runs (`antigravity-acp`, where
//! the id is the ACP session id Bridge stores as `provider_session_id`), the
//! `agy` CLI (`antigravity-cli`) and the Antigravity app (`antigravity`,
//! `antigravity-ide`). Each `gen_metadata` row is one model call, serialized
//! as `exa.cortex_pb.CortexStepGeneratorMetadata`. The field numbers below come
//! from the descriptor compiled into agy itself:
//!
//! ```text
//! CortexStepGeneratorMetadata { chat_model = 1: ChatModelMetadata, step_indices = 2: repeated uint32 }
//! ChatModelMetadata { usage = 4: ModelUsageStats, chat_start_metadata = 9, response_model = 19: string, response_model_full = 22: string }
//! ChatStartMetadata { created_at = 4: Timestamp }
//! ModelUsageStats { input_tokens = 2, output_tokens = 3, cache_write_tokens = 4, cache_read_tokens = 5, thinking_output_tokens = 9 }
//! CortexStepMetadata (steps.metadata) { created_at = 1: Timestamp }
//! ```
//!
//! `input_tokens` is net of both cache buckets and `output_tokens` already
//! includes `thinking_output_tokens`: agy's ACP server documents exactly this
//! when it turns a turn's metadata into ACP usage "to match ModelUsageStats",
//! and the figures it reports over ACP equal these rows. Only these counters,
//! the timestamp and the model name are decoded; the prompts the same rows
//! carry are never read into Bridge.
//!
//! Scans are incremental per file. A file whose database and WAL sizes and
//! mtimes are unchanged is skipped on the stat. A changed file resumes after
//! the last row it imported, provided that row still hashes the same; when it
//! does not (a rewrite or a revert), the file is read again from its first
//! row and the upsert replaces what an earlier pass saved.

use super::scan::{finish_source, fnv1a64, persist_records, Prewritten};
use super::{location_fingerprint, ParsedUsage, SourceEnv};
use crate::analytics::{
    AnalyticsScanResult, CoverageState, DiscoveredAnalyticsSource, ExactTotalFormula,
    ImporterCapability, NumericUsagePayload, TokenUsage,
};
use crate::BridgeError;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

/// The harness id Bridge runs Antigravity under, so imported history and live
/// chats share one row on the Usage screen.
pub const AGENT: &str = "antigravity-acp";
pub const PROVIDER: &str = "google";

/// Directories under `~/.gemini` whose name starts with this hold
/// conversations; every Antigravity surface so far has used the prefix.
const ROOT_PREFIX: &str = "antigravity";

pub fn discover(env: &SourceEnv) -> DiscoveredAnalyticsSource {
    let location = env.gemini_dir();
    let (coverage, reason) = if list_conversations(&location).is_empty() {
        (
            CoverageState::Empty,
            Some("Antigravity history not found".to_string()),
        )
    } else {
        (CoverageState::Partial, None)
    };
    DiscoveredAnalyticsSource {
        agent: AGENT.into(),
        provider: PROVIDER.into(),
        location_fingerprint: location_fingerprint(AGENT, &location),
        location,
        detected_version: None,
        capability: ImporterCapability::Supported,
        coverage,
        reason,
    }
}

/// One conversation database: its path relative to `~/.gemini`, absolute
/// path, the combined size of the database and its WAL, and the later of
/// their mtimes. A write that has not been checkpointed lands in the WAL
/// only, so the database file alone would look unchanged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Conversation {
    pub relative: String,
    pub path: PathBuf,
    pub size: u64,
    pub mtime_ms: i64,
}

fn stat(path: &Path) -> Option<(u64, i64)> {
    let metadata = std::fs::metadata(path).ok()?;
    let mtime_ms = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX));
    Some((metadata.len(), mtime_ms))
}

pub(crate) fn list_conversations(gemini: &Path) -> Vec<Conversation> {
    let Ok(entries) = std::fs::read_dir(gemini) else {
        return Vec::new();
    };
    let mut conversations = Vec::new();
    for entry in entries.flatten() {
        let root = entry.file_name().to_string_lossy().into_owned();
        if !root.starts_with(ROOT_PREFIX) || !entry.path().is_dir() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(entry.path().join("conversations")) else {
            continue;
        };
        for file in files.flatten() {
            let name = file.file_name().to_string_lossy().into_owned();
            let path = file.path();
            if !name.ends_with(".db") || !path.is_file() {
                continue;
            }
            let Some((size, mtime_ms)) = stat(&path) else { continue };
            let (wal_size, wal_mtime) = stat(&path.with_extension("db-wal")).unwrap_or((0, 0));
            conversations.push(Conversation {
                relative: format!("{root}/conversations/{name}"),
                path,
                size: size.saturating_add(wal_size),
                mtime_ms: mtime_ms.max(wal_mtime),
            });
        }
    }
    conversations.sort_by(|a, b| a.relative.cmp(&b.relative));
    conversations
}

// --- protobuf wire format --------------------------------------------------

/// One field's value as the wire carries it. Fixed-width values are kept only
/// so they can be skipped; nothing this importer reads uses them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Wire<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed,
}

fn read_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut value = 0_u64;
    for shift in (0..64).step_by(7) {
        let byte = *buf.get(*pos)?;
        *pos += 1;
        value |= u64::from(byte & 0x7f) << shift;
        if byte < 0x80 {
            return Some(value);
        }
    }
    None
}

/// Every top-level field of a message, in order. `None` when the bytes are
/// not a well-formed message: a truncated value, an overlong varint, or a
/// deprecated group, which agy never writes.
pub(crate) fn fields(buf: &[u8]) -> Option<Vec<(u64, Wire<'_>)>> {
    let mut pos = 0;
    let mut out = Vec::new();
    while pos < buf.len() {
        let key = read_varint(buf, &mut pos)?;
        let number = key >> 3;
        if number == 0 {
            return None;
        }
        let value = match key & 7 {
            0 => Wire::Varint(read_varint(buf, &mut pos)?),
            1 | 5 => {
                let width = if key & 7 == 1 { 8 } else { 4 };
                let end = pos.checked_add(width).filter(|end| *end <= buf.len())?;
                pos = end;
                Wire::Fixed
            }
            2 => {
                let length = usize::try_from(read_varint(buf, &mut pos)?).ok()?;
                let end = pos.checked_add(length).filter(|end| *end <= buf.len())?;
                let bytes = &buf[pos..end];
                pos = end;
                Wire::Bytes(bytes)
            }
            _ => return None,
        };
        out.push((number, value));
    }
    Some(out)
}

/// The last value of a scalar field, as proto3 reads a repeated scalar.
fn varint(fields: &[(u64, Wire<'_>)], number: u64) -> Option<u64> {
    fields.iter().rev().find_map(|(n, value)| match value {
        Wire::Varint(v) if *n == number => Some(*v),
        _ => None,
    })
}

fn bytes<'a>(fields: &[(u64, Wire<'a>)], number: u64) -> Option<&'a [u8]> {
    fields.iter().rev().find_map(|(n, value)| match value {
        Wire::Bytes(b) if *n == number => Some(*b),
        _ => None,
    })
}

/// A repeated `uint32`, packed or not.
fn repeated_varints(fields: &[(u64, Wire<'_>)], number: u64) -> Option<Vec<u64>> {
    let mut out = Vec::new();
    for (n, value) in fields {
        if *n != number {
            continue;
        }
        match value {
            Wire::Varint(v) => out.push(*v),
            Wire::Bytes(packed) => {
                let mut pos = 0;
                while pos < packed.len() {
                    out.push(read_varint(packed, &mut pos)?);
                }
            }
            Wire::Fixed => return None,
        }
    }
    Some(out)
}

/// A `google.protobuf.Timestamp` as RFC 3339. Seconds are an `int64`, so a
/// negative value arrives as its two's complement.
fn timestamp(message: &[u8]) -> Option<String> {
    let fields = fields(message)?;
    let seconds = varint(&fields, 1).unwrap_or(0) as i64;
    let nanos = u32::try_from(varint(&fields, 2).unwrap_or(0)).ok()?;
    if seconds <= 0 {
        return None;
    }
    chrono::DateTime::from_timestamp(seconds, nanos).map(|time| time.to_rfc3339())
}

fn text(fields: &[(u64, Wire<'_>)], number: u64) -> Option<String> {
    let value = std::str::from_utf8(bytes(fields, number)?).ok()?.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

// --- generation rows ---------------------------------------------------------

/// The counters one model call reports, exactly as `ModelUsageStats` holds
/// them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct CallTokens {
    /// Net of both cache buckets.
    pub input: i64,
    /// Includes `thinking`.
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub thinking: i64,
}

/// What one `gen_metadata` row says about its model call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Generation {
    pub tokens: CallTokens,
    /// `chat_start_metadata.created_at`; the app's store leaves it unset.
    pub created_at: Option<String>,
    /// The steps this call produced, whose own `created_at` dates the call
    /// when the generation does not.
    pub step_indices: Vec<u64>,
    pub model: Option<String>,
}

fn count(value: Option<u64>) -> Option<i64> {
    i64::try_from(value.unwrap_or(0)).ok()
}

/// `None` when the row is not a well-formed generation or carries no usage
/// at all; a failed call (a 429, a dropped stream) has usage with no counts.
pub(crate) fn parse_generation(blob: &[u8]) -> Option<Generation> {
    let top = fields(blob)?;
    let chat = fields(bytes(&top, 1)?)?;
    let usage = fields(bytes(&chat, 4)?)?;
    let tokens = CallTokens {
        input: count(varint(&usage, 2))?,
        output: count(varint(&usage, 3))?,
        cache_write: count(varint(&usage, 4))?,
        cache_read: count(varint(&usage, 5))?,
        thinking: count(varint(&usage, 9))?,
    };
    let created_at = bytes(&chat, 9)
        .and_then(fields)
        .and_then(|start| bytes(&start, 4).and_then(timestamp));
    Some(Generation {
        tokens,
        created_at,
        step_indices: repeated_varints(&top, 2)?,
        model: text(&chat, 19).or_else(|| text(&chat, 22)),
    })
}

/// `steps.metadata.created_at`.
pub(crate) fn step_created_at(blob: &[u8]) -> Option<String> {
    timestamp(bytes(&fields(blob)?, 1)?)
}

const THINKING_LEVELS: &[&str] = &["-low", "-medium", "-high", "-xhigh"];

/// The published model an agy serving id bills as.
///
/// agy names what it served by appending a thinking level
/// (`gemini-4-neon-high`), an experiment arm (`gemini-3.8-flash-control`) or a
/// thinking tier (`gemini-4-hydrogen-tiered-high`) to the model id; its own
/// display names for those rows are "Gemini 4 Neon (High)", "Gemini 3.8 Flash
/// (High)" and "Gemini 4 Hydrogen (High)". None of the suffixed ids has a
/// published rate, so the suffixes come off. An id with none of them is
/// returned as it was.
pub(crate) fn canonical_model(model: &str) -> String {
    let mut id = model.trim().to_ascii_lowercase();
    loop {
        let stripped = THINKING_LEVELS
            .iter()
            .chain(&["-tiered", "-control"])
            .find_map(|suffix| id.strip_suffix(suffix).filter(|rest| !rest.is_empty()));
        match stripped {
            Some(rest) => id = rest.to_owned(),
            None => return id,
        }
    }
}

/// `<conversation>.meta` beside an ACP conversation holds the session's cwd.
fn conversation_cwd(database: &Path) -> Option<String> {
    let text = std::fs::read_to_string(database.with_extension("meta")).ok()?;
    let meta: serde_json::Value = serde_json::from_str(&text).ok()?;
    meta.get("cwd")?.as_str().filter(|cwd| !cwd.is_empty()).map(str::to_owned)
}

fn to_record(
    conversation: &str,
    idx: i64,
    generation: &Generation,
    occurred_at: String,
    project_path: Option<String>,
) -> Option<ParsedUsage> {
    let t = generation.tokens;
    if t.input + t.output + t.cache_read + t.cache_write == 0 {
        return None;
    }
    let mut numeric = BTreeMap::new();
    numeric.insert("input_tokens".to_string(), t.input);
    numeric.insert("output_tokens".to_string(), t.output);
    numeric.insert("cache_read_input_tokens".to_string(), t.cache_read);
    numeric.insert("cache_creation_input_tokens".to_string(), t.cache_write);
    numeric.insert("reasoning_tokens".to_string(), t.thinking);
    Some(ParsedUsage {
        native_record_id: format!("{conversation}:{idx}"),
        native_session_id: Some(conversation.to_owned()),
        parent_native_session_id: None,
        session_type: None,
        occurred_at,
        model: generation.model.as_deref().map(canonical_model),
        provider: PROVIDER.to_string(),
        input_semantics: "exclusive",
        output_semantics: "delta",
        usage: TokenUsage {
            total_input_tokens: t
                .input
                .checked_add(t.cache_read)
                .and_then(|sum| sum.checked_add(t.cache_write)),
            uncached_input_tokens: Some(t.input),
            cache_read_tokens: Some(t.cache_read),
            cache_write_tokens: Some(t.cache_write),
            output_tokens: Some(t.output),
            reasoning_tokens: Some(t.thinking.min(t.output)),
            tool_use_tokens: None,
            provider_reported_total_tokens: None,
            exact_total_formula: ExactTotalFormula::AnthropicExclusiveInputPlusCacheAndOutput,
        },
        numeric_usage: NumericUsagePayload::new(numeric).ok()?,
        reported_cost_microusd: None,
        project_path,
    })
}

// --- scanning ------------------------------------------------------------------

/// Where a pass over one conversation stopped.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConversationCursor {
    /// The `gen_metadata.idx` to resume after, once `guard_hash` still
    /// matches that row. `None` before any row was read.
    pub last_idx: Option<i64>,
    /// FNV-1a 64 of the `last_idx` row's bytes, hex.
    pub guard_hash: String,
    pub size: u64,
    pub mtime_ms: i64,
    /// Read to its last row at `size`/`mtime_ms`.
    pub complete: bool,
}

fn guard(blob: &[u8]) -> String {
    format!("{:016x}", fnv1a64(blob))
}

struct FileScan {
    records: Vec<ParsedUsage>,
    skipped: usize,
    cursor: ConversationCursor,
}

/// Opens a conversation without writing anything beside it. With no WAL
/// there is nothing outside the main file to read, and `immutable=1` reads
/// it without creating the `-wal`/`-shm` pair a plain read-only open would
/// leave behind for a closed conversation. A live conversation already has
/// both, and is opened normally so its newest calls are seen.
fn open_conversation(path: &Path) -> Result<Connection, BridgeError> {
    if path.with_extension("db-wal").exists() {
        return super::opencode::open_read_only(path);
    }
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
        | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
        | rusqlite::OpenFlags::SQLITE_OPEN_URI;
    Ok(Connection::open_with_flags(format!("file:{}?mode=ro&immutable=1", path.to_string_lossy()), flags)?)
}

fn has_table(db: &Connection, name: &str) -> Result<bool, BridgeError> {
    Ok(db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1")?
        .exists(params![name])?)
}

/// Reads at most `budget` rows of one conversation, after `previous` when its
/// guard still holds and from the first row otherwise.
fn scan_conversation(
    file: &Conversation,
    previous: Option<&ConversationCursor>,
    budget: usize,
) -> Result<FileScan, BridgeError> {
    let db = open_conversation(&file.path)?;
    let mut cursor = ConversationCursor {
        size: file.size,
        mtime_ms: file.mtime_ms,
        ..ConversationCursor::default()
    };
    if !has_table(&db, "gen_metadata")? {
        cursor.complete = true;
        return Ok(FileScan { records: Vec::new(), skipped: 0, cursor });
    }
    let conversation = file
        .path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    let resume = match previous.and_then(|p| p.last_idx.map(|idx| (idx, p.guard_hash.as_str()))) {
        Some((idx, hash)) => {
            let held: Option<Vec<u8>> = db
                .query_row("SELECT data FROM gen_metadata WHERE idx=?1", params![idx], |row| row.get(0))
                .optional()?
                .flatten();
            held.filter(|blob| guard(blob) == hash).map(|_| idx)
        }
        None => None,
    };
    if let Some(idx) = resume {
        cursor.last_idx = Some(idx);
        cursor.guard_hash = previous.map(|p| p.guard_hash.clone()).unwrap_or_default();
    }
    let rows: Vec<(i64, Option<Vec<u8>>)> = {
        let mut statement = db.prepare(
            "SELECT idx, data FROM gen_metadata WHERE idx > ?1 ORDER BY idx LIMIT ?2",
        )?;
        let rows = statement.query_map(
            params![resume.unwrap_or(i64::MIN), i64::try_from(budget).unwrap_or(i64::MAX)],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        rows.collect::<Result<_, _>>()?
    };
    let truncated = rows.len() >= budget;
    let has_steps = has_table(&db, "steps")?;
    let project_path = conversation_cwd(&file.path);
    let mut records = Vec::new();
    let mut skipped = 0;
    let mut step_times: HashMap<u64, Option<String>> = HashMap::new();
    for (idx, blob) in rows {
        let blob = blob.unwrap_or_default();
        cursor.last_idx = Some(idx);
        cursor.guard_hash = guard(&blob);
        let Some(generation) = parse_generation(&blob) else {
            skipped += 1;
            continue;
        };
        let occurred_at = match generation.created_at.clone() {
            Some(at) => Some(at),
            None if has_steps => {
                let mut earliest: Option<String> = None;
                for step in &generation.step_indices {
                    if !step_times.contains_key(step) {
                        let blob: Option<Vec<u8>> = i64::try_from(*step)
                            .ok()
                            .map(|step| {
                                db.query_row("SELECT metadata FROM steps WHERE idx=?1", params![step], |row| row.get(0))
                                    .optional()
                            })
                            .transpose()?
                            .flatten()
                            .flatten();
                        step_times.insert(*step, blob.as_deref().and_then(step_created_at));
                    }
                    if let Some(at) = step_times.get(step).cloned().flatten() {
                        // RFC 3339 in UTC from one formatter sorts as time.
                        if earliest.as_ref().is_none_or(|held| at < *held) {
                            earliest = Some(at);
                        }
                    }
                }
                earliest
            }
            None => None,
        };
        match occurred_at.and_then(|at| to_record(&conversation, idx, &generation, at, project_path.clone())) {
            Some(record) => records.push(record),
            None => skipped += 1,
        }
    }
    cursor.complete = !truncated;
    Ok(FileScan { records, skipped, cursor })
}

fn stored_cursors(db: &Connection, source_id: &str) -> Result<HashMap<String, ConversationCursor>, BridgeError> {
    let mut statement =
        db.prepare("SELECT relative_path, cursor FROM agent_usage_file_cursors WHERE source_id=?1")?;
    let rows = statement.query_map(params![source_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut out = HashMap::new();
    for row in rows {
        let (relative, text) = row?;
        if let Ok(cursor) = serde_json::from_str(&text) {
            out.insert(relative, cursor);
        }
    }
    Ok(out)
}

fn save_cursor(tx: &Transaction<'_>, source_id: &str, relative: &str, cursor: &ConversationCursor) -> Result<(), BridgeError> {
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
            cursor.last_idx.unwrap_or(-1),
            text,
        ],
    )?;
    Ok(())
}

/// What one pass read from the conversations: the parsed records, the
/// cursors that moved or are dropped, and the counts.
pub(crate) struct AntigravityBatch {
    pub(crate) records: Vec<(ParsedUsage, String)>,
    advanced: Vec<(String, ConversationCursor)>,
    dropped: Vec<String>,
    skipped: usize,
    truncated: bool,
    no_conversations: bool,
}

/// A pass planned with no lock held: every stored cursor as the plan read
/// them, and the batch read from there.
pub(crate) struct AntigravityPlan {
    seen: HashMap<String, ConversationCursor>,
    pub(crate) batch: AntigravityBatch,
}

impl AntigravityPlan {
    /// Whether the stored cursors are still the ones the plan read.
    pub(crate) fn still_seen(&self, db: &Connection, source_id: &str) -> Result<bool, BridgeError> {
        Ok(stored_cursors(db, source_id)? == self.seen)
    }
}

/// Read the stored cursors on `read`, a read connection, then read and parse
/// the changed conversations with no lock held.
pub(crate) fn plan(
    read: &Connection,
    source_id: &str,
    source: &DiscoveredAnalyticsSource,
    max_records: usize,
) -> Result<AntigravityPlan, BridgeError> {
    let seen = stored_cursors(read, source_id)?;
    let batch = read_batch(source, &seen, max_records);
    Ok(AntigravityPlan { seen, batch })
}

fn read_batch(
    source: &DiscoveredAnalyticsSource,
    stored: &HashMap<String, ConversationCursor>,
    max_records: usize,
) -> AntigravityBatch {
    let files = list_conversations(&source.location);
    let present: HashSet<&str> = files.iter().map(|file| file.relative.as_str()).collect();
    let mut dropped: Vec<String> = stored
        .keys()
        .filter(|relative| !present.contains(relative.as_str()))
        .cloned()
        .collect();
    let mut records = Vec::new();
    let mut advanced = Vec::new();
    let mut skipped = 0;
    let mut truncated = false;
    for file in &files {
        let previous = stored.get(&file.relative);
        if previous.is_some_and(|p| p.complete && p.size == file.size && p.mtime_ms == file.mtime_ms) {
            continue;
        }
        let budget = max_records - records.len();
        if budget == 0 {
            truncated = true;
            break;
        }
        let scan = match scan_conversation(file, previous, budget) {
            Ok(scan) => scan,
            // A conversation agy is rewriting or has just removed is left for
            // the next pass, read fresh then.
            Err(_) => {
                if previous.is_some() {
                    dropped.push(file.relative.clone());
                }
                continue;
            }
        };
        skipped += scan.skipped;
        let fingerprint = super::sha256_hex(&file.relative);
        records.extend(scan.records.into_iter().map(|record| (record, fingerprint.clone())));
        let complete = scan.cursor.complete;
        advanced.push((file.relative.clone(), scan.cursor));
        if !complete {
            truncated = true;
            break;
        }
    }
    AntigravityBatch { records, advanced, dropped, skipped, truncated, no_conversations: files.is_empty() }
}

/// Read the conversations and save the batch, all inside `tx`: the pass
/// when no current plan was made.
pub(crate) fn scan(
    tx: &Transaction<'_>,
    source_id: &str,
    source: &DiscoveredAnalyticsSource,
    max_records: usize,
) -> Result<AnalyticsScanResult, BridgeError> {
    let stored = stored_cursors(tx, source_id)?;
    let batch = read_batch(source, &stored, max_records);
    apply(tx, source_id, batch, Prewritten::default())
}

/// Save `batch` and move the cursors, after any records `prewritten`
/// already saved from it.
pub(crate) fn apply(
    tx: &Transaction<'_>,
    source_id: &str,
    batch: AntigravityBatch,
    prewritten: Prewritten,
) -> Result<AnalyticsScanResult, BridgeError> {
    let AntigravityBatch { records, advanced, dropped, mut skipped, truncated, no_conversations } = batch;
    // Records first: a cursor must never move past rows that were not saved.
    let persisted = prewritten.joined(persist_records(tx, source_id, AGENT, records, true)?);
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
    } else if no_conversations {
        CoverageState::Empty
    } else {
        CoverageState::Complete
    };
    let (count, rows): (i64, i64) = tx.query_row(
        "SELECT COUNT(*), COALESCE(SUM(byte_offset + 1),0) FROM agent_usage_file_cursors WHERE source_id=?1",
        params![source_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let token = format!("files:{count};rows:{rows}");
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

#[cfg(test)]
pub(crate) mod fixtures {
    //! A minimal protobuf writer, enough to build the rows agy writes.
    use rusqlite::{params, Connection};
    use std::path::Path;

    pub fn encode_varint(mut value: u64, out: &mut Vec<u8>) {
        while value >= 0x80 {
            out.push((value as u8) | 0x80);
            value >>= 7;
        }
        out.push(value as u8);
    }

    pub fn uint(number: u64, value: u64) -> Vec<u8> {
        let mut out = Vec::new();
        encode_varint(number << 3, &mut out);
        encode_varint(value, &mut out);
        out
    }

    pub fn message(number: u64, body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        encode_varint((number << 3) | 2, &mut out);
        encode_varint(body.len() as u64, &mut out);
        out.extend_from_slice(body);
        out
    }

    pub fn timestamp_message(seconds: i64, nanos: u32) -> Vec<u8> {
        [uint(1, seconds as u64), uint(2, u64::from(nanos))].concat()
    }

    #[derive(Clone, Copy, Default)]
    pub struct Usage {
        pub input: u64,
        pub output: u64,
        pub cache_write: u64,
        pub cache_read: u64,
        pub thinking: u64,
    }

    pub fn usage(u: Usage) -> Vec<u8> {
        // Field 1 is the model enum and 10 the response share of output:
        // present on real rows, ignored by the importer.
        let mut body = uint(1, 326);
        for (number, value) in [(2, u.input), (3, u.output), (4, u.cache_write), (5, u.cache_read), (9, u.thinking)] {
            if value > 0 {
                body.extend(uint(number, value));
            }
        }
        body.extend(uint(10, u.output - u.thinking));
        body
    }

    /// One `gen_metadata.data` blob. `created` is `chat_start_metadata
    /// .created_at` in seconds, absent when `None`, as in the app's store.
    pub fn generation(u: Usage, created: Option<(i64, u32)>, model: &str, steps: &[u64]) -> Vec<u8> {
        let mut chat = Vec::new();
        chat.extend(message(1, b"SECRET SYSTEM PROMPT"));
        chat.extend(uint(3, 326));
        chat.extend(message(4, &usage(u)));
        let mut start = uint(1, 4);
        if let Some((seconds, nanos)) = created {
            start.extend(message(4, &timestamp_message(seconds, nanos)));
        }
        chat.extend(message(9, &start));
        chat.extend(message(17, &message(2, &usage(u))));
        if !model.is_empty() {
            chat.extend(message(19, model.as_bytes()));
        }
        let mut top = message(1, &chat);
        let mut packed = Vec::new();
        for step in steps {
            encode_varint(*step, &mut packed);
        }
        if !packed.is_empty() {
            top.extend(message(2, &packed));
        }
        top.extend(uint(10, 1));
        top
    }

    pub fn step(created_seconds: i64) -> Vec<u8> {
        message(1, &timestamp_message(created_seconds, 0))
    }

    /// agy's conversation schema, trimmed to the tables the importer reads
    /// plus one it must leave alone.
    pub fn create_db(path: &Path) -> Connection {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`metadata` blob,`step_payload` blob,PRIMARY KEY (`idx`));
             CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`));
             CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT \"main\",`data` blob,PRIMARY KEY (`id`));",
        )
        .unwrap();
        db
    }

    pub fn insert_generation(db: &Connection, idx: i64, data: &[u8]) {
        db.execute(
            "INSERT OR REPLACE INTO gen_metadata(idx,data,size) VALUES(?1,?2,?3)",
            params![idx, data, data.len() as i64],
        )
        .unwrap();
    }

    pub fn insert_step(db: &Connection, idx: i64, metadata: &[u8]) {
        db.execute(
            "INSERT INTO steps(idx,metadata,step_payload) VALUES(?1,?2,'SECRET TOOL OUTPUT')",
            params![idx, metadata],
        )
        .unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::*;
    use super::*;

    /// The first two rows of a live three-turn probe against agy 1.5.2, whose
    /// ACP prompt responses reported exactly these numbers.
    const TURN_ONE: Usage = Usage { input: 13_034, output: 29, cache_write: 0, cache_read: 0, thinking: 27 };
    const TURN_TWO: Usage = Usage { input: 2_170, output: 29, cache_write: 0, cache_read: 10_977, thinking: 27 };

    #[test]
    fn a_probe_row_decodes_to_the_counts_agy_reported_over_acp() {
        let blob = generation(TURN_TWO, Some((1_796_284_941, 496_307_000)), "gemini-4-neon", &[4, 5]);
        let parsed = parse_generation(&blob).unwrap();
        assert_eq!(
            parsed.tokens,
            CallTokens { input: 2_170, output: 29, cache_read: 10_977, cache_write: 0, thinking: 27 }
        );
        assert_eq!(parsed.created_at.as_deref(), Some("2026-12-03T08:02:21.496307+00:00"));
        assert_eq!(parsed.step_indices, [4, 5]);
        assert_eq!(parsed.model.as_deref(), Some("gemini-4-neon"));
        let record = to_record("conv", 7, &parsed, parsed.created_at.clone().unwrap(), None).unwrap();
        assert_eq!(record.native_record_id, "conv:7");
        assert_eq!(record.native_session_id.as_deref(), Some("conv"));
        assert_eq!(record.usage.uncached_input_tokens, Some(2_170));
        assert_eq!(record.usage.cache_read_tokens, Some(10_977));
        assert_eq!(record.usage.cache_write_tokens, Some(0));
        assert_eq!(record.usage.output_tokens, Some(29), "output already holds the thinking tokens");
        assert_eq!(record.usage.reasoning_tokens, Some(27));
        assert_eq!(record.usage.total_input_tokens, Some(13_147));
        // ACP's totalTokens for the turn: input + cached read + output.
        assert_eq!(record.usage.exact_total(), Some(13_176));
    }

    #[test]
    fn a_failed_call_with_no_counts_is_not_a_record() {
        let blob = generation(Usage::default(), Some((1_796_284_941, 0)), "gemini-4-neon", &[]);
        let parsed = parse_generation(&blob).unwrap();
        assert!(to_record("c", 0, &parsed, "2026-12-03T00:00:00+00:00".into(), None).is_none());
        // Thinking alone is part of output; a row cannot have one without the other.
        let thinking_only = Generation { tokens: CallTokens { thinking: 5, ..CallTokens::default() }, ..parsed };
        assert!(to_record("c", 0, &thinking_only, "2026-12-03T00:00:00+00:00".into(), None).is_none());
    }

    #[test]
    fn a_row_without_usage_or_chat_model_does_not_parse() {
        assert!(parse_generation(&uint(10, 1)).is_none());
        let no_usage = message(1, &uint(3, 326));
        assert!(parse_generation(&no_usage).is_none());
        assert!(parse_generation(&[]).is_none());
    }

    #[test]
    fn reasoning_never_exceeds_output() {
        let generation = Generation {
            tokens: CallTokens { input: 1, output: 3, thinking: 9, ..CallTokens::default() },
            created_at: None,
            step_indices: vec![],
            model: None,
        };
        let record = to_record("c", 0, &generation, "2026-12-03T00:00:00+00:00".into(), None).unwrap();
        assert_eq!(record.usage.reasoning_tokens, Some(3));
        assert_eq!(record.model, None);
    }

    #[test]
    fn the_app_store_dates_a_call_by_its_steps() {
        let blob = generation(TURN_ONE, None, "gemini-3.8-flash-control", &[3, 4]);
        let parsed = parse_generation(&blob).unwrap();
        assert_eq!(parsed.created_at, None);
        assert_eq!(step_created_at(&step(1_796_000_000)).as_deref(), Some("2026-11-30T00:53:20+00:00"));
        assert_eq!(step_created_at(&uint(3, 1)), None);
    }

    #[test]
    fn model_falls_back_to_the_full_response_model() {
        let chat = [message(4, &usage(TURN_ONE)), message(22, b"gemini-4-carbon")].concat();
        let parsed = parse_generation(&message(1, &chat)).unwrap();
        assert_eq!(parsed.model.as_deref(), Some("gemini-4-carbon"));
        let blank = [message(4, &usage(TURN_ONE)), message(19, b"  ")].concat();
        assert_eq!(parse_generation(&message(1, &blank)).unwrap().model, None);
    }

    #[test]
    fn serving_ids_price_as_their_published_model() {
        assert_eq!(canonical_model("gemini-4-neon"), "gemini-4-neon");
        assert_eq!(canonical_model("gemini-4-neon-high"), "gemini-4-neon");
        assert_eq!(canonical_model("gemini-4-neon-xhigh"), "gemini-4-neon");
        assert_eq!(canonical_model("gemini-4-carbon-low"), "gemini-4-carbon");
        assert_eq!(canonical_model("gemini-4-carbon-medium"), "gemini-4-carbon");
        assert_eq!(canonical_model("gemini-3.8-flash-control"), "gemini-3.8-flash");
        assert_eq!(canonical_model("gemini-3.8-flash-tiered"), "gemini-3.8-flash");
        assert_eq!(canonical_model("Gemini-4-Hydrogen-Tiered-High"), "gemini-4-hydrogen");
        assert_eq!(canonical_model("gemini-3.5-flash-lite"), "gemini-3.5-flash-lite");
        assert_eq!(canonical_model("claude-opus-5-5"), "claude-opus-5-5");
        assert_eq!(canonical_model("-high"), "-high", "a suffix is never the whole id");
    }

    #[test]
    fn the_wire_reader_handles_every_wire_type_and_refuses_damage() {
        let mut blob = uint(1, 300);
        blob.extend([0x11, 1, 2, 3, 4, 5, 6, 7, 8]); // field 2, fixed64
        blob.extend([0x1d, 1, 2, 3, 4]); // field 3, fixed32
        blob.extend(message(4, b"hi"));
        let parsed = fields(&blob).unwrap();
        assert_eq!(parsed, vec![(1, Wire::Varint(300)), (2, Wire::Fixed), (3, Wire::Fixed), (4, Wire::Bytes(b"hi"))]);
        assert!(fields(&[0x0a, 5, b'a']).is_none(), "length past the end");
        assert!(fields(&[0x11, 1, 2]).is_none(), "fixed64 past the end");
        assert!(fields(&[0x1d, 1]).is_none(), "fixed32 past the end");
        assert!(fields(&[0x08]).is_none(), "varint missing");
        assert!(fields(&[0x08, 0x80]).is_none(), "varint unterminated");
        assert!(fields(&[0x0b]).is_none(), "start group");
        assert!(fields(&[0x0c]).is_none(), "end group");
        assert!(fields(&[0x00, 1]).is_none(), "field zero");
        assert!(fields(&[0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]).is_none(), "eleven-byte varint");
        let max = fields(&[0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]).unwrap();
        assert_eq!(max, vec![(1, Wire::Varint(u64::MAX))]);
        assert_eq!(fields(&[]).unwrap(), vec![]);
    }

    #[test]
    fn repeated_step_indices_read_packed_or_not() {
        let unpacked = [uint(2, 1), uint(2, 300)].concat();
        assert_eq!(repeated_varints(&fields(&unpacked).unwrap(), 2).unwrap(), [1, 300]);
        let mut packed = Vec::new();
        encode_varint(1, &mut packed);
        encode_varint(300, &mut packed);
        assert_eq!(repeated_varints(&fields(&message(2, &packed)).unwrap(), 2).unwrap(), [1, 300]);
        assert!(repeated_varints(&fields(&message(2, &[0x80])).unwrap(), 2).is_none());
        let fixed = [0x15, 1, 2, 3, 4];
        assert!(repeated_varints(&fields(&fixed).unwrap(), 2).is_none());
    }

    #[test]
    fn scalars_take_the_last_occurrence_and_timestamps_must_be_positive() {
        let blob = [uint(2, 1), uint(2, 9)].concat();
        assert_eq!(varint(&fields(&blob).unwrap(), 2), Some(9));
        assert_eq!(timestamp(&timestamp_fields(0, 0)), None);
        assert_eq!(timestamp(&timestamp_fields(-5, 0)), None);
        assert_eq!(timestamp(&uint(2, u64::from(u32::MAX) + 1)), None);
        assert_eq!(timestamp(&timestamp_fields(1, 0)).as_deref(), Some("1970-01-01T00:00:01+00:00"));
    }

    fn timestamp_fields(seconds: i64, nanos: u32) -> Vec<u8> {
        timestamp_message(seconds, nanos)
    }

    #[test]
    fn oversized_counters_refuse_the_row() {
        let usage = uint(2, u64::MAX);
        assert!(parse_generation(&message(1, &message(4, &usage))).is_none());
    }

    #[test]
    fn listing_walks_every_antigravity_root_and_counts_the_wal() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path();
        for root in ["antigravity-acp", "antigravity", "antigravity-cli"] {
            create_db(&gemini.join(root).join("conversations").join("a.db"));
        }
        std::fs::create_dir_all(gemini.join("other").join("conversations")).unwrap();
        create_db(&gemini.join("other").join("conversations").join("x.db"));
        std::fs::write(gemini.join("antigravity-acp/conversations/a.meta"), "{}").unwrap();
        std::fs::write(gemini.join("antigravity-acp/conversations/a.db-wal"), [0_u8; 100]).unwrap();
        std::fs::write(gemini.join("antigravity-file"), "not a dir").unwrap();
        let listed = list_conversations(gemini);
        let names: Vec<&str> = listed.iter().map(|c| c.relative.as_str()).collect();
        assert_eq!(
            names,
            ["antigravity-acp/conversations/a.db", "antigravity-cli/conversations/a.db", "antigravity/conversations/a.db"]
        );
        let plain = std::fs::metadata(gemini.join("antigravity-cli/conversations/a.db")).unwrap().len();
        assert_eq!(listed[0].size, plain + 100);
        assert!(list_conversations(&gemini.join("missing")).is_empty());
    }
    // --- end to end ---------------------------------------------------------

    use crate::analytics::AnalyticsScanRequest;

    struct Home {
        _dir: tempfile::TempDir,
        db: Connection,
        env: SourceEnv,
    }

    fn home() -> Home {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        let env = SourceEnv::for_home(dir.path().join("home"));
        Home { _dir: dir, db, env }
    }

    fn conversation(env: &SourceEnv, root: &str, id: &str) -> (PathBuf, Connection) {
        let path = env.gemini_dir().join(root).join("conversations").join(format!("{id}.db"));
        let db = create_db(&path);
        (path, db)
    }

    fn run(h: &Home, max_records: usize) -> AnalyticsScanResult {
        let source = discover(&h.env);
        super::super::scan(&h.db, &AnalyticsScanRequest { source, cursor: None, max_records }, &h.env).unwrap()
    }

    /// `(native_record_id, model, uncached, cache_read, output, reasoning, occurred_at)`
    fn observations(h: &Home) -> Vec<(String, Option<String>, i64, i64, i64, i64, String)> {
        let mut statement = h
            .db
            .prepare(
                "SELECT native_record_id, model, uncached_input_tokens, cache_read_tokens, output_tokens, reasoning_tokens, occurred_at
                 FROM agent_usage_observations ORDER BY native_record_id",
            )
            .unwrap();
        statement
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    /// Bumps a file's mtime past the stored one; a test runs faster than the
    /// filesystem's clock tick.
    fn touch_later(path: &Path) {
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        std::fs::File::options().write(true).open(path).unwrap().set_modified(later).unwrap();
    }

    #[test]
    fn every_root_imports_once_and_an_unchanged_pass_reads_nothing() {
        let h = home();
        let (_, acp) = conversation(&h.env, "antigravity-acp", "11111111-acp");
        insert_generation(&acp, 0, &generation(TURN_ONE, Some((1_796_284_936, 0)), "gemini-4-neon", &[1, 2]));
        insert_generation(&acp, 1, &generation(TURN_TWO, Some((1_796_284_941, 0)), "gemini-4-neon", &[4, 5]));
        std::fs::write(h.env.gemini_dir().join("antigravity-acp/conversations/11111111-acp.meta"), r#"{"cwd":"/Users/x/voicey"}"#).unwrap();
        let (_, app) = conversation(&h.env, "antigravity", "22222222-app");
        insert_step(&app, 3, &step(1_796_000_100));
        insert_step(&app, 4, &step(1_796_000_000));
        insert_generation(&app, 0, &generation(TURN_ONE, None, "gemini-3.8-flash-control", &[3, 4]));
        // A 429: usage with no counts, no timestamp, no steps.
        insert_generation(&app, 1, &generation(Usage::default(), None, "", &[]));
        // Counts but nothing to date them by.
        insert_generation(&app, 2, &generation(TURN_ONE, None, "gemini-3.8-flash", &[99]));
        drop((acp, app));

        assert_eq!(discover(&h.env).coverage, CoverageState::Partial);
        let first = run(&h, 500);
        assert_eq!(first.coverage, CoverageState::Complete);
        assert_eq!(first.records_imported, 3);
        assert_eq!(first.records_skipped, 2);
        assert_eq!(
            observations(&h),
            vec![
                ("11111111-acp:0".into(), Some("gemini-4-neon".into()), 13_034, 0, 29, 27, "2026-12-03T08:02:16+00:00".into()),
                ("11111111-acp:1".into(), Some("gemini-4-neon".into()), 2_170, 10_977, 29, 27, "2026-12-03T08:02:21+00:00".into()),
                ("22222222-app:0".into(), Some("gemini-3.8-flash".into()), 13_034, 0, 29, 27, "2026-11-30T00:53:20+00:00".into()),
            ]
        );
        let (agent, native, label): (String, String, Option<String>) = h
            .db
            .query_row(
                "SELECT agent, native_session_id, project_label FROM agent_usage_sessions WHERE native_session_id='11111111-acp'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!((agent.as_str(), native.as_str(), label.as_deref()), ("antigravity-acp", "11111111-acp", Some("voicey")));
        let formula: String = h
            .db
            .query_row("SELECT DISTINCT exact_total_formula FROM agent_usage_observations", [], |row| row.get(0))
            .unwrap();
        assert_eq!(formula, "anthropic_exclusive_input_plus_cache_and_output");

        let again = run(&h, 500);
        assert_eq!((again.records_imported, again.records_skipped), (0, 0));
        assert_eq!(again.coverage, CoverageState::Complete);
    }

    #[test]
    fn an_appended_call_imports_alone_and_a_rewritten_row_replaces_its_observation() {
        let h = home();
        let (path, db) = conversation(&h.env, "antigravity-acp", "c");
        insert_generation(&db, 0, &generation(TURN_ONE, Some((1_796_284_936, 0)), "gemini-4-neon", &[]));
        assert_eq!(run(&h, 500).records_imported, 1);

        insert_generation(&db, 1, &generation(TURN_TWO, Some((1_796_284_941, 0)), "gemini-4-neon", &[]));
        touch_later(&path);
        let appended = run(&h, 500);
        assert_eq!(appended.records_imported, 1, "only the new call, not the one before it");
        assert_eq!(observations(&h).len(), 2);

        // agy reverted the conversation and wrote a different call at idx 1.
        let replaced = Usage { input: 500, output: 7, cache_read: 9, ..Usage::default() };
        insert_generation(&db, 1, &generation(replaced, Some((1_796_284_999, 0)), "gemini-4-carbon-high", &[]));
        touch_later(&path);
        let rewritten = run(&h, 500);
        assert_eq!(rewritten.records_imported, 2, "the guard failed, so the file is read from the start");
        let rows = observations(&h);
        assert_eq!(rows.len(), 2, "upserted, never duplicated");
        assert_eq!(rows[1], ("c:1".into(), Some("gemini-4-carbon".into()), 500, 9, 7, 0, "2026-12-03T08:03:19+00:00".into()));
    }

    #[test]
    fn batches_never_exceed_max_records_and_resume_where_they_stopped() {
        let h = home();
        for id in ["a", "b"] {
            let (_, db) = conversation(&h.env, "antigravity-acp", id);
            for idx in 0..3 {
                insert_generation(&db, idx, &generation(TURN_ONE, Some((1_796_284_936 + idx, 0)), "gemini-4-neon", &[]));
            }
        }
        let mut imported = 0;
        let mut passes = 0;
        loop {
            passes += 1;
            let result = run(&h, 2);
            assert!(result.observations.len() <= 2);
            imported += result.records_imported;
            if result.coverage == CoverageState::Complete {
                break;
            }
            assert_eq!(result.coverage, CoverageState::Partial);
            assert!(passes < 10, "the scan must make progress");
        }
        assert_eq!(imported, 6);
        assert_eq!(observations(&h).len(), 6);
        assert_eq!(run(&h, 2).records_imported, 0);
    }

    #[test]
    fn a_closed_wal_database_is_read_without_leaving_files_beside_it() {
        let h = home();
        let (path, db) = conversation(&h.env, "antigravity-cli", "w");
        db.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        insert_generation(&db, 0, &generation(TURN_ONE, Some((1_796_284_936, 0)), "gemini-4-neon", &[]));
        drop(db);
        assert!(!path.with_extension("db-shm").exists() && !path.with_extension("db-wal").exists());
        let before = std::fs::read(&path).unwrap();
        assert_eq!(run(&h, 500).records_imported, 1);
        assert_eq!(std::fs::read(&path).unwrap(), before, "agy's database is never written");
        assert!(!path.with_extension("db-shm").exists(), "nothing is left beside it");
        assert!(!path.with_extension("db-wal").exists());
    }

    #[test]
    fn a_live_conversation_is_read_through_its_wal() {
        let h = home();
        let (path, db) = conversation(&h.env, "antigravity-acp", "live");
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;").unwrap();
        insert_generation(&db, 0, &generation(TURN_ONE, Some((1_796_284_936, 0)), "gemini-4-neon", &[]));
        // agy still holds it open: the call is in the WAL, not the main file.
        assert!(path.with_extension("db-wal").exists());
        assert_eq!(run(&h, 500).records_imported, 1);
        insert_generation(&db, 1, &generation(TURN_TWO, Some((1_796_284_941, 0)), "gemini-4-neon", &[]));
        assert_eq!(run(&h, 500).records_imported, 1, "a WAL-only write changes the stat and is seen");
        drop(db);
    }

    #[test]
    fn a_database_without_generations_and_a_removed_conversation_are_handled() {
        let h = home();
        let path = h.env.gemini_dir().join("antigravity-acp/conversations/empty.db");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        Connection::open(&path).unwrap().execute_batch("CREATE TABLE steps(idx integer);").unwrap();
        let (gone, db) = conversation(&h.env, "antigravity-acp", "gone");
        insert_generation(&db, 0, &generation(TURN_ONE, Some((1_796_284_936, 0)), "gemini-4-neon", &[]));
        drop(db);
        // Not a database at all: unreadable files are left for the next pass.
        std::fs::write(h.env.gemini_dir().join("antigravity-acp/conversations/junk.db"), b"not sqlite").unwrap();
        let first = run(&h, 500);
        assert_eq!(first.coverage, CoverageState::Complete);
        assert_eq!(first.records_imported, 1);
        let cursors = |h: &Home| -> i64 {
            h.db.query_row("SELECT COUNT(*) FROM agent_usage_file_cursors WHERE relative_path LIKE 'antigravity-acp/%'", [], |row| row.get(0)).unwrap()
        };
        assert_eq!(cursors(&h), 2, "the empty database and the conversation; not the junk file");

        std::fs::remove_file(&gone).unwrap();
        let after = run(&h, 500);
        assert_eq!(after.records_imported, 0);
        assert_eq!(cursors(&h), 1, "a removed conversation's cursor goes");
        assert_eq!(observations(&h).len(), 1, "what it already recorded stays");
    }

    #[test]
    fn no_conversations_is_an_empty_source() {
        let h = home();
        let source = discover(&h.env);
        assert_eq!(source.coverage, CoverageState::Empty);
        assert_eq!(source.location, h.env.gemini_dir());
        source.validate().unwrap();
    }
    fn summary(db: &Connection, include_imported: bool) -> crate::usage_summary::UsageSummary {
        crate::usage_summary::summarize(
            db,
            &crate::usage_summary::UsageSummaryRequest {
                since_day: "2026-12-01".into(),
                until_day: "2026-12-31".into(),
                resolution: crate::usage_summary::UsageResolution::Day,
                time_zone: None,
                workspace_id: None,
                include_imported,
                include_dashboard: false,
                since_time: None,
                until_time: None,
            },
        )
        .unwrap()
    }

    #[test]
    fn a_live_turn_is_priced_and_its_imported_conversation_counts_it_once() {
        let h = home();
        h.db.execute_batch(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/agy-demo','now');
             INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','c','t','main','/tmp/agy-demo/w','ready','now');
             INSERT INTO sessions(id,workspace_id,harness,label,status,model,provider_session_id) VALUES('chat','w','antigravity-acp','a','ready','gemini-4-neon','conv-1');",
        )
        .unwrap();
        // What `acp_session` emits for one turn: the gauge, then the turn.
        let gauge = serde_json::json!({"usage":{"used_tokens":13176,"context_window":1048576},"context_percent":1});
        let usage: agent_client_protocol::schema::v1::Usage = serde_json::from_value(serde_json::json!({
            "totalTokens":13176,"inputTokens":2170,"outputTokens":29,"thoughtTokens":27,"cachedReadTokens":10977,"cachedWriteTokens":0
        }))
        .unwrap();
        let turn = crate::acp_events::turn_usage_event(&usage).data;
        for data in [&gauge, &turn] {
            assert!(crate::policy::record_provider_usage(&h.db, "w", "chat", Some("turn-1"), "provider.antigravity-acp", data).unwrap());
        }
        // Pin the turn into the window the summary reads.
        h.db.execute("UPDATE usage_ledger SET created_at='2026-12-03T08:02:21+00:00'", []).unwrap();
        let row: (String, String, i64, i64, i64, i64, i64, String) = h
            .db
            .query_row(
                "SELECT harness, model, uncached_input_tokens, cache_read_tokens, output_tokens, reasoning_tokens, cost_microusd, cost_source
                 FROM usage_ledger WHERE output_tokens IS NOT NULL",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?)),
            )
            .unwrap();
        // 2,170 × $3 + 10,977 × $0.15 + 29 × $15 per million = $0.00859155.
        assert_eq!(row, ("antigravity-acp".into(), "gemini-4-neon".into(), 2170, 10977, 29, 27, 8592, "model_priced".into()));

        let live = summary(&h.db, true);
        assert_eq!(live.buckets.len(), 1);
        assert_eq!(live.buckets[0].harness, "antigravity-acp");
        assert_eq!(live.buckets[0].records, 1, "the gauge is not a request");
        assert_eq!(live.buckets[0].cost_microusd, 8592);

        // agy's own record of the same conversation: this turn and the one before.
        let (_, conversation) = conversation(&h.env, "antigravity-acp", "conv-1");
        insert_generation(&conversation, 0, &generation(TURN_ONE, Some((1_796_284_936, 0)), "gemini-4-neon", &[]));
        insert_generation(&conversation, 1, &generation(TURN_TWO, Some((1_796_284_941, 0)), "gemini-4-neon-high", &[]));
        drop(conversation);
        assert_eq!(run(&h, 500).records_imported, 2);
        let merged = summary(&h.db, true);
        assert_eq!(merged.duplicates_dropped, 1, "the live turn is set aside, not added");
        assert_eq!(merged.buckets.len(), 1, "one Antigravity strip, one model");
        let bucket = &merged.buckets[0];
        assert_eq!((bucket.harness.as_str(), bucket.model.as_str()), ("antigravity-acp", "gemini-4-neon"));
        assert_eq!(bucket.records, 2);
        assert_eq!(bucket.totals.uncached_input_tokens, 13_034 + 2_170);
        assert_eq!(bucket.totals.cache_read_tokens, 10_977);
        assert_eq!(bucket.totals.output_tokens, 58);
        assert_eq!(bucket.totals.reasoning_tokens, 54);
        // 13,034 × $3 + 29 × $15 = $0.039537, plus the turn above.
        assert_eq!(bucket.cost_microusd, 39_537 + 8_592);
        assert_eq!(bucket.cost_source, crate::usage_pricing::CostSource::ModelPriced);
        assert_eq!(bucket.sessions, Some(1));
    }

    /// Imports a real `~/.gemini` and prints the totals, for checking against
    /// an independent decoder: `BRIDGE_ANTIGRAVITY_SMOKE_HOME=<home>` (a copy
    /// of the conversations is enough). Skipped otherwise.
    #[test]
    fn smoke_real_antigravity_history() {
        let Some(home_dir) = std::env::var_os("BRIDGE_ANTIGRAVITY_SMOKE_HOME") else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        let env = SourceEnv::for_home(PathBuf::from(home_dir));
        let started = std::time::Instant::now();
        let mut passes = 0;
        loop {
            passes += 1;
            let source = discover(&env);
            let result = super::super::scan(&db, &AnalyticsScanRequest { source, cursor: None, max_records: 10_000 }, &env).unwrap();
            eprintln!("pass {passes}: imported={} skipped={} coverage={:?}", result.records_imported, result.records_skipped, result.coverage);
            if result.coverage != CoverageState::Partial {
                break;
            }
        }
        eprintln!("first scan took {} ms", started.elapsed().as_millis());
        let again = std::time::Instant::now();
        let source = discover(&env);
        let warm = super::super::scan(&db, &AnalyticsScanRequest { source, cursor: None, max_records: 10_000 }, &env).unwrap();
        eprintln!("warm scan: imported={} in {} ms", warm.records_imported, again.elapsed().as_millis());
        let totals: (i64, i64, i64, i64, i64, i64) = db
            .query_row(
                "SELECT COUNT(*), SUM(uncached_input_tokens), SUM(cache_read_tokens), SUM(cache_write_tokens), SUM(output_tokens), SUM(reasoning_tokens) FROM agent_usage_observations",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
            )
            .unwrap();
        eprintln!("rows={} uncached={} cache_read={} cache_write={} output={} reasoning={}", totals.0, totals.1, totals.2, totals.3, totals.4, totals.5);
        let summary = crate::usage_summary::summarize(
            &db,
            &crate::usage_summary::UsageSummaryRequest {
                since_day: "2026-08-01".into(),
                until_day: "2026-12-31".into(),
                resolution: crate::usage_summary::UsageResolution::Day,
                time_zone: None,
                workspace_id: None,
                include_imported: true,
                include_dashboard: false,
                since_time: None,
                until_time: None,
            },
        )
        .unwrap();
        let mut by_model: BTreeMap<String, (i64, i64, i64, String)> = BTreeMap::new();
        for bucket in &summary.buckets {
            let entry = by_model.entry(format!("{}/{}", bucket.harness, bucket.model)).or_default();
            entry.0 += bucket.records;
            entry.1 += bucket.totals.uncached_input_tokens + bucket.totals.cache_read_tokens + bucket.totals.cache_write_tokens + bucket.totals.output_tokens;
            entry.2 += bucket.cost_microusd;
            entry.3 = format!("{:?}", bucket.cost_source);
        }
        for (model, (records, tokens, cost, source)) in by_model {
            eprintln!("{model}: records={records} tokens={tokens} cost=${:.2} ({source})", cost as f64 / 1e6);
        }
    }
}

