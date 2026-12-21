//! The `usage/list_history_sources` and `usage/scan_history` bodies: what the
//! history importers can see on this machine, joined to what they have
//! already indexed, and one bounded incremental pass over them.

use crate::analytics::{AnalyticsScanRequest, CoverageState, ImporterCapability};
use crate::usage_import::{self, ScanReport, SourceEnv, SourceScanOutcome};
use crate::{BridgeCore, BridgeError};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::time::Instant;

/// The most records one scan call will import per source.
pub const MAX_RECORDS_PER_SCAN: usize = 10_000;

/// The most records saved per hold of the database lock. A whole batch in
/// one transaction held the lock for seconds on a first import; five hundred
/// records stays near a tenth of that in a debug build.
pub const WRITE_CHUNK: usize = 500;

/// One scan at a time across the process. Two overlapping scans would each
/// plan against cursors the other is about to move, and the loser would parse
/// its whole batch again under the lock.
static SCAN_GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// A discovered source with the importer's standing on it. Discovery says
/// what is on disk and whether the importer understands it; the
/// `agent_usage_sources` row, when one exists, says what has been indexed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageHistorySource {
    pub id: String,
    #[serde(default)]
    pub origin: bridge_protocol::messages::UsageHistoryOrigin,
    pub agent: String,
    pub provider: String,
    pub location: String,
    pub detected_version: Option<String>,
    pub capability: ImporterCapability,
    pub coverage_state: CoverageState,
    pub coverage_reason: Option<String>,
    pub coverage_start_at: Option<String>,
    pub coverage_end_at: Option<String>,
    pub records_imported: i64,
    pub records_skipped: i64,
    pub last_successful_scan_at: Option<String>,
    pub last_error: Option<String>,
}

struct IndexedSource {
    coverage_state: Option<CoverageState>,
    coverage_reason: Option<String>,
    coverage_start_at: Option<String>,
    coverage_end_at: Option<String>,
    records_imported: i64,
    records_skipped: i64,
    last_successful_scan_at: Option<String>,
    last_error: Option<String>,
}

fn indexed_source(db: &Connection, id: &str) -> Result<Option<IndexedSource>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT coverage_state,coverage_reason,coverage_start_at,coverage_end_at,records_imported,records_skipped,last_successful_scan_at,last_error
             FROM agent_usage_sources WHERE id=?1",
            params![id],
            |row| {
                let state: String = row.get(0)?;
                Ok(IndexedSource {
                    coverage_state: serde_json::from_value(serde_json::Value::String(state)).ok(),
                    coverage_reason: row.get(1)?,
                    coverage_start_at: row.get(2)?,
                    coverage_end_at: row.get(3)?,
                    records_imported: row.get(4)?,
                    records_skipped: row.get(5)?,
                    last_successful_scan_at: row.get(6)?,
                    last_error: row.get(7)?,
                })
            },
        )
        .optional()?)
}

/// Every source the importers know how to look for, present or not.
pub fn list_history_sources(
    db: &Connection,
    env: &SourceEnv,
) -> Result<Vec<UsageHistorySource>, BridgeError> {
    let mut sources = Vec::new();
    for discovered in usage_import::discover_sources(env) {
        let id = usage_import::source_id_for(&discovered);
        let indexed = indexed_source(db, &id)?;
        let mut source = UsageHistorySource {
            id,
            origin: Default::default(),
            agent: discovered.agent.clone(),
            provider: discovered.provider.clone(),
            location: discovered.location.to_string_lossy().into_owned(),
            detected_version: discovered.detected_version.clone(),
            capability: discovered.capability,
            coverage_state: discovered.coverage,
            coverage_reason: discovered.reason.clone(),
            coverage_start_at: None,
            coverage_end_at: None,
            records_imported: 0,
            records_skipped: 0,
            last_successful_scan_at: None,
            last_error: None,
        };
        if let Some(indexed) = indexed {
            // A source the disk no longer holds stays `empty`/`unsupported` as
            // discovered; otherwise the last scan knows the coverage best.
            if discovered.capability == ImporterCapability::Supported
                && discovered.coverage != CoverageState::Empty
            {
                if let Some(state) = indexed.coverage_state {
                    source.coverage_state = state;
                }
                source.coverage_reason = indexed.coverage_reason.or(source.coverage_reason);
            }
            source.coverage_start_at = indexed.coverage_start_at;
            source.coverage_end_at = indexed.coverage_end_at;
            source.records_imported = indexed.records_imported;
            source.records_skipped = indexed.records_skipped;
            source.last_successful_scan_at = indexed.last_successful_scan_at;
            source.last_error = indexed.last_error;
        }
        sources.push(source);
    }
    Ok(sources)
}

/// One bounded pass over the chosen sources (all of them when `source_ids`
/// is `None`). Discovery, the file walk and the parse of everything that
/// changed run without the database lock: the plan reads its cursors on a
/// read connection. The writer then holds the lock only in short steps:
/// to bring the source row up to date before planning, to save the records
/// a chunk at a time, and to check the cursors did not move and save them
/// with the last chunk. With the read pool off every source is parsed under
/// the lock, as before.
pub fn scan_history(
    core: &BridgeCore,
    env: &SourceEnv,
    max_records: Option<usize>,
    source_ids: Option<&[String]>,
) -> Result<ScanReport, BridgeError> {
    let _one_at_a_time = SCAN_GATE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let started = Instant::now();
    let max_records = max_records.unwrap_or(MAX_RECORDS_PER_SCAN).clamp(1, MAX_RECORDS_PER_SCAN);
    let discovered = usage_import::discover_sources(env);
    let selected: Vec<_> = match source_ids {
        None => discovered,
        Some(ids) => {
            let wanted: Vec<&str> = ids.iter().map(String::as_str).collect();
            let selected: Vec<_> = discovered
                .into_iter()
                .filter(|source| wanted.contains(&usage_import::source_id_for(source).as_str()))
                .collect();
            if selected.len() != wanted.len() {
                let known: Vec<String> = selected.iter().map(usage_import::source_id_for).collect();
                let unknown: Vec<&str> = wanted
                    .iter()
                    .copied()
                    .filter(|id| !known.iter().any(|k| k == id))
                    .collect();
                return Err(BridgeError::Invalid(format!(
                    "unknown usage history source ids: {}",
                    unknown.join(", ")
                )));
            }
            selected
        }
    };
    let mut report = ScanReport {
        sources: Vec::new(),
        records_imported: 0,
        records_skipped: 0,
        duration_ms: 0,
    };
    for source in selected {
        let mut outcome = SourceScanOutcome {
            source_id: usage_import::source_id_for(&source),
            agent: source.agent.clone(),
            provider: source.provider.clone(),
            location: source.location.to_string_lossy().into_owned(),
            capability: source.capability,
            coverage: source.coverage,
            records_imported: 0,
            records_skipped: 0,
            next_cursor: None,
            warning: source.reason.clone(),
        };
        if source.capability == ImporterCapability::Supported
            && source.coverage != CoverageState::Empty
        {
            let request = AnalyticsScanRequest {
                source: source.clone(),
                cursor: None,
                max_records,
            };
            let listing = usage_import::list_source_files(&source);
            // With the read pool off, planning would only parse under the
            // primary lock twice; the scan then parses once, as before.
            let pooled = core.reads.path().is_some();
            if pooled {
                // A row an older importer wrote is wiped here, before the
                // plan reads it, so the plan is not thrown away at the save.
                // A failure is left for the save to report.
                let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                usage_import::prepare_source(&db, &source).ok();
            }
            let mut plan = pooled
                .then(|| core.with_read(|read| usage_import::plan_listed(read, &request, listing.as_deref())))
                .flatten();
            let mut prewritten = usage_import::scan::Prewritten::default();
            while plan.as_ref().is_some_and(|plan| plan.pending_records() > WRITE_CHUNK) {
                let saved = {
                    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                    plan.as_mut()
                        .map(|plan| usage_import::write_plan_chunk(&db, &request, plan, WRITE_CHUNK, &mut prewritten))
                };
                if !matches!(saved, Some(Ok(true))) {
                    plan = None;
                }
            }
            let result = {
                let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                usage_import::scan_planned_after(&db, &request, env, listing, plan, prewritten)
            };
            match result {
                Ok(result) => {
                    outcome.coverage = result.coverage;
                    outcome.records_imported = result.records_imported;
                    outcome.records_skipped = result.records_skipped;
                    outcome.next_cursor = result.next_cursor;
                    outcome.warning = result.warning;
                }
                Err(error) => {
                    outcome.coverage = CoverageState::Unreadable;
                    outcome.warning = Some(error.to_string());
                }
            }
        }
        report.records_imported += outcome.records_imported;
        report.records_skipped += outcome.records_skipped;
        report.sources.push(outcome);
    }
    report.duration_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage_import::claude::fixtures::assistant_line;
    use crate::usage_import::scan::parsed_under_lock;
    use std::io::Write;
    use std::path::Path;
    use std::sync::Arc;

    fn transcript(path: &Path, session: &str, range: std::ops::Range<usize>) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
        for i in range {
            let line = assistant_line(
                session,
                &format!("msg_{session}_{i}"),
                &format!("req_{session}_{i}"),
                "claude-sonnet-5",
                &format!("2026-08-24T11:{:02}:{:02}.000Z", (i / 60) % 60, i % 60),
                10,
                100,
                1000,
                50,
                "",
            );
            writeln!(file, "{line}").unwrap();
        }
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        file.set_modified(later).unwrap();
    }

    fn claude_source_id(env: &SourceEnv) -> String {
        let source = usage_import::discover_sources(env).into_iter().find(|s| s.agent == "claude").unwrap();
        usage_import::source_id_for(&source)
    }

    fn count(core: &BridgeCore, sql: &str) -> i64 {
        core.db.lock().unwrap().query_row(sql, [], |row| row.get(0)).unwrap()
    }

    fn claude_home(dir: &Path) -> (SourceEnv, std::path::PathBuf) {
        let env = SourceEnv::for_home(dir.join("home"));
        let projects = env.claude_projects_dir().join("-Users-x-proj");
        (env, projects)
    }

    fn claude_outcome(report: &ScanReport) -> &SourceScanOutcome {
        report.sources.iter().find(|source| source.agent == "claude").unwrap()
    }

    #[test]
    fn scan_history_writes_a_large_batch_in_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests_on_disk(dir.path(), true);
        let (env, projects) = claude_home(dir.path());
        let records = WRITE_CHUNK * 2 + 500;
        transcript(&projects.join("a.jsonl"), "a", 0..records);

        let report = scan_history(&core, &env, None, None).unwrap();

        assert_eq!(claude_outcome(&report).records_imported, records);
        assert_eq!(count(&core, "SELECT COUNT(*) FROM agent_usage_observations"), records as i64);
        assert_eq!(count(&core, "SELECT COUNT(*) FROM agent_usage_file_cursors"), 1, "the cursor is saved");
        assert_eq!(parsed_under_lock(&claude_source_id(&env)), 0);
        let writes: u64 = core
            .db
            .site_holds()
            .into_iter()
            .filter(|(label, _, _)| label.contains("usage_history.rs"))
            .map(|(_, calls, _)| calls)
            .sum();
        // Per source: the row step and the last save, plus two chunks of
        // Claude's records before that last save.
        assert!(writes >= 2 + 2, "the records went in chunks: {writes} lock holds");
    }

    #[test]
    fn an_importer_version_bump_keeps_the_plan() {
        let dir = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests_on_disk(dir.path(), true);
        let (env, projects) = claude_home(dir.path());
        transcript(&projects.join("a.jsonl"), "a", 0..30);
        scan_history(&core, &env, None, None).unwrap();
        transcript(&projects.join("a.jsonl"), "a", 30..40);
        core.db.lock().unwrap().execute("UPDATE agent_usage_sources SET importer_version='0'", []).unwrap();

        let report = scan_history(&core, &env, None, None).unwrap();

        assert_eq!(claude_outcome(&report).records_imported, 40, "the wiped source is read from the start");
        assert_eq!(count(&core, "SELECT COUNT(*) FROM agent_usage_observations"), 40);
        assert_eq!(parsed_under_lock(&claude_source_id(&env)), 0, "the plan read the wiped state and was kept");
    }

    #[test]
    fn overlapping_scans_never_parse_under_the_lock() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests_on_disk(dir.path(), true));
        let (env, projects) = claude_home(dir.path());
        transcript(&projects.join("a.jsonl"), "a", 0..400);
        transcript(&projects.join("b.jsonl"), "b", 0..300);

        let scans: Vec<_> = (0..2)
            .map(|_| {
                let core = Arc::clone(&core);
                let env = env.clone();
                std::thread::spawn(move || scan_history(&core, &env, None, None).unwrap())
            })
            .collect();
        let imported: usize = scans.into_iter().map(|scan| claude_outcome(&scan.join().unwrap()).records_imported).sum();

        assert_eq!(imported, 700, "every record is imported by exactly one of the scans");
        assert_eq!(count(&core, "SELECT COUNT(*) FROM agent_usage_observations"), 700);
        assert_eq!(parsed_under_lock(&claude_source_id(&env)), 0);
    }

    #[test]
    fn with_the_read_pool_off_every_source_is_parsed_under_the_lock() {
        let dir = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests_on_disk(dir.path(), false);
        let (env, projects) = claude_home(dir.path());
        transcript(&projects.join("a.jsonl"), "a", 0..20);

        let report = scan_history(&core, &env, None, None).unwrap();

        assert_eq!(claude_outcome(&report).records_imported, 20);
        assert_eq!(parsed_under_lock(&claude_source_id(&env)), 1);
    }
}
