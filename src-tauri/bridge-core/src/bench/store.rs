//! Benchmark tasks, runs and results in SQLite.
//!
//! A task belongs to the chat it came from: deleting the chat deletes the
//! task and every result on it. At most one run is `running`, which a partial
//! unique index holds however many processes ask.

use bridge_protocol::messages::{
    self as wire, BenchFamily, BenchModel, BenchOutcomeSource, BenchPhase, BenchRunStatus, BenchTier, BenchTierResult, BenchVerdict,
};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::report;
use crate::BridgeError;

/// `bench/list_bench_runs` returns at most this many runs.
pub const LIST_LIMIT: i64 = 50;
pub const ALREADY_RUNNING: &str = "A benchmark is already running. Wait for it or cancel it first.";
pub const RESTARTED: &str = "Bridge stopped during the run";

pub(crate) fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS bench_tasks(
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            workspace_id TEXT NOT NULL,
            repository TEXT NOT NULL,
            title TEXT NOT NULL,
            family TEXT NOT NULL,
            source TEXT NOT NULL,
            pull_request INTEGER,
            start_commit TEXT NOT NULL,
            reference_commit TEXT NOT NULL,
            reference_paths_json TEXT NOT NULL DEFAULT '[]',
            reference_patch BLOB,
            intent_json TEXT NOT NULL,
            original_harness TEXT,
            original_model TEXT,
            original_usage_json TEXT,
            original_wall_ms INTEGER,
            changed_files INTEGER NOT NULL,
            accepted_at TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bench_tasks_session ON bench_tasks(session_id);
        CREATE TABLE IF NOT EXISTS bench_runs(
            id TEXT PRIMARY KEY,
            harness TEXT NOT NULL,
            model TEXT NOT NULL,
            effort TEXT,
            judge_harness TEXT,
            judge_model TEXT,
            tiers_json TEXT NOT NULL,
            grader_version INTEGER NOT NULL,
            budget_cents INTEGER NOT NULL CHECK(budget_cents > 0),
            spent_microusd INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL CHECK(status IN
                ('running','completed','cancelled','budget_reached','interrupted','failed')),
            error TEXT,
            task_set_key TEXT NOT NULL,
            comparison_key TEXT NOT NULL,
            started_at TEXT NOT NULL,
            completed_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bench_runs_one_running ON bench_runs(status) WHERE status='running';
        CREATE INDEX IF NOT EXISTS idx_bench_runs_started ON bench_runs(started_at);
        CREATE TABLE IF NOT EXISTS bench_results(
            run_id TEXT NOT NULL REFERENCES bench_runs(id) ON DELETE CASCADE,
            task_id TEXT NOT NULL REFERENCES bench_tasks(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            phase TEXT NOT NULL,
            verdict TEXT CHECK(verdict IS NULL OR verdict IN ('resolved','unresolved','infra_error')),
            tier TEXT CHECK(tier IS NULL OR tier IN ('checks','hidden_tests','reference_review')),
            tiers_json TEXT NOT NULL DEFAULT '[]',
            evidence_json TEXT NOT NULL DEFAULT '[]',
            transcript_json TEXT NOT NULL DEFAULT '[]',
            replay_patch BLOB,
            corrective_turns INTEGER NOT NULL DEFAULT 0,
            outside_lookups INTEGER NOT NULL DEFAULT 0,
            tokens_in INTEGER NOT NULL DEFAULT 0,
            tokens_out INTEGER NOT NULL DEFAULT 0,
            cost_microusd INTEGER NOT NULL DEFAULT 0,
            wall_ms INTEGER NOT NULL DEFAULT 0,
            repository_head TEXT,
            dirty_digest TEXT,
            error TEXT,
            PRIMARY KEY(run_id, task_id),
            CHECK(verdict IS NOT 'resolved' OR tier IS NOT NULL)
        );
        CREATE INDEX IF NOT EXISTS idx_bench_results_task ON bench_results(task_id);",
    )?;
    Ok(())
}

/// Let a result be a counterexample and rest on the search for one. SQLite
/// cannot change a CHECK, so the table is built again around the same rows.
pub(crate) fn allow_counterexamples(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE bench_results_v151(
            run_id TEXT NOT NULL REFERENCES bench_runs(id) ON DELETE CASCADE,
            task_id TEXT NOT NULL REFERENCES bench_tasks(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            phase TEXT NOT NULL,
            verdict TEXT CHECK(verdict IS NULL OR verdict IN ('resolved','unresolved','counterexample','infra_error')),
            tier TEXT CHECK(tier IS NULL OR tier IN ('checks','hidden_tests','reference_review','proof')),
            tiers_json TEXT NOT NULL DEFAULT '[]',
            evidence_json TEXT NOT NULL DEFAULT '[]',
            transcript_json TEXT NOT NULL DEFAULT '[]',
            replay_patch BLOB,
            corrective_turns INTEGER NOT NULL DEFAULT 0,
            outside_lookups INTEGER NOT NULL DEFAULT 0,
            tokens_in INTEGER NOT NULL DEFAULT 0,
            tokens_out INTEGER NOT NULL DEFAULT 0,
            cost_microusd INTEGER NOT NULL DEFAULT 0,
            wall_ms INTEGER NOT NULL DEFAULT 0,
            repository_head TEXT,
            dirty_digest TEXT,
            error TEXT,
            PRIMARY KEY(run_id, task_id),
            CHECK(verdict IS NOT 'resolved' OR tier IS NOT NULL)
        );
        INSERT INTO bench_results_v151 SELECT * FROM bench_results;
        DROP TABLE bench_results;
        ALTER TABLE bench_results_v151 RENAME TO bench_results;
        CREATE INDEX idx_bench_results_task ON bench_results(task_id);",
    )?;
    Ok(())
}

/// Tokens the original chat recorded, as `usage_ledger` splits them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginalUsage {
    /// Input read at full price.
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
}

impl OriginalUsage {
    pub fn total(&self) -> u64 {
        self.input + self.cache_read + self.cache_write + self.output
    }
}

/// A chat that can be replayed, with everything a replay needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Task {
    pub id: String,
    pub session_id: String,
    pub workspace_id: String,
    /// The checkout whose object store holds the commits.
    pub repository: String,
    pub title: String,
    pub family: BenchFamily,
    pub source: BenchOutcomeSource,
    pub pull_request: Option<u64>,
    pub start_commit: String,
    pub reference_commit: String,
    /// Limits the reference change to these paths. Empty means all of it.
    pub reference_paths: Vec<String>,
    /// The person's messages, redacted, in order.
    pub messages: Vec<String>,
    pub original: Option<BenchModel>,
    pub original_usage: Option<OriginalUsage>,
    pub original_wall_ms: Option<u64>,
    pub changed_files: u32,
    pub accepted_at: Option<String>,
}

impl Task {
    pub fn to_wire(&self) -> wire::BenchTask {
        wire::BenchTask {
            task_id: self.id.clone(),
            session_id: self.session_id.clone(),
            workspace_id: self.workspace_id.clone(),
            title: self.title.clone(),
            family: self.family,
            source: self.source,
            pull_request: self.pull_request,
            start_commit: self.start_commit.clone(),
            original: self.original.clone(),
            original_turns: self.messages.len() as u32,
            original_tokens: self.original_usage.map(|usage| usage.total()),
            changed_files: self.changed_files,
            accepted_at: self.accepted_at.clone(),
        }
    }
}

const TASK_COLUMNS: &str = "t.id,t.session_id,t.workspace_id,t.repository,t.title,t.family,t.source,t.pull_request,t.start_commit,\
    t.reference_commit,t.reference_paths_json,t.intent_json,t.original_harness,t.original_model,t.original_usage_json,\
    t.original_wall_ms,t.changed_files,t.accepted_at";

fn column<T: DeserializeOwned>(row: &Row<'_>, index: usize) -> rusqlite::Result<T> {
    let text: String = row.get(index)?;
    serde_json::from_str(&text).map_err(|error| rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(error)))
}

fn named<T>(row: &Row<'_>, index: usize, parse: impl Fn(&str) -> Option<T>) -> rusqlite::Result<T> {
    let text: String = row.get(index)?;
    parse(&text).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, format!("unknown value {text}").into())
    })
}

fn optional_named<T>(row: &Row<'_>, index: usize, parse: impl Fn(&str) -> Option<T>) -> rusqlite::Result<Option<T>> {
    Ok(row.get::<_, Option<String>>(index)?.and_then(|text| parse(&text)))
}

fn model_of(harness: Option<String>, model: Option<String>) -> Option<BenchModel> {
    harness.zip(model).map(|(harness, model)| BenchModel { harness, model })
}

/// Columns in [`TASK_COLUMNS`] order, starting at `at`.
fn task_at(row: &Row<'_>, at: usize) -> rusqlite::Result<Task> {
    Ok(Task {
        id: row.get(at)?,
        session_id: row.get(at + 1)?,
        workspace_id: row.get(at + 2)?,
        repository: row.get(at + 3)?,
        title: row.get(at + 4)?,
        family: named(row, at + 5, BenchFamily::parse)?,
        source: named(row, at + 6, BenchOutcomeSource::parse)?,
        pull_request: row.get(at + 7)?,
        start_commit: row.get(at + 8)?,
        reference_commit: row.get(at + 9)?,
        reference_paths: column(row, at + 10)?,
        messages: column(row, at + 11)?,
        original: model_of(row.get(at + 12)?, row.get(at + 13)?),
        original_usage: row.get::<_, Option<String>>(at + 14)?.and_then(|text| serde_json::from_str(&text).ok()),
        original_wall_ms: row.get(at + 15)?,
        changed_files: row.get(at + 16)?,
        accepted_at: row.get(at + 17)?,
    })
}

fn json<T: Serialize>(value: &T) -> Result<String, BridgeError> {
    serde_json::to_string(value).map_err(|error| BridgeError::Invalid(error.to_string()))
}

/// Remember mined tasks. The id names the chat and the commits, so mining the
/// same chat again refreshes what can drift (its title, its usage) and keeps
/// the stored reference patch.
pub fn save_tasks(db: &Connection, tasks: &[Task], now: &str) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    for task in tasks {
        transaction.execute(
            "INSERT INTO bench_tasks(id,session_id,workspace_id,repository,title,family,source,pull_request,start_commit,
                reference_commit,reference_paths_json,intent_json,original_harness,original_model,original_usage_json,
                original_wall_ms,changed_files,accepted_at,created_at)
             SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19
             WHERE EXISTS(SELECT 1 FROM sessions WHERE id=?2)
             ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id, repository=excluded.repository,
                title=excluded.title, family=excluded.family, intent_json=excluded.intent_json,
                original_harness=excluded.original_harness, original_model=excluded.original_model,
                original_usage_json=excluded.original_usage_json, original_wall_ms=excluded.original_wall_ms,
                accepted_at=excluded.accepted_at",
            params![
                task.id,
                task.session_id,
                task.workspace_id,
                task.repository,
                task.title,
                task.family.as_str(),
                task.source.as_str(),
                task.pull_request,
                task.start_commit,
                task.reference_commit,
                json(&task.reference_paths)?,
                json(&task.messages)?,
                task.original.as_ref().map(|original| &original.harness),
                task.original.as_ref().map(|original| &original.model),
                task.original_usage.as_ref().map(json).transpose()?,
                task.original_wall_ms,
                task.changed_files,
                task.accepted_at,
                now,
            ],
        )?;
    }
    transaction.commit()?;
    Ok(())
}

pub fn task(db: &Connection, id: &str) -> Result<Option<Task>, BridgeError> {
    Ok(db
        .query_row(&format!("SELECT {TASK_COLUMNS} FROM bench_tasks t WHERE t.id=?1"), params![id], |row| task_at(row, 0))
        .optional()?)
}

/// Every named task, in the order asked, each once. An unknown id is refused.
pub fn require_tasks(db: &Connection, ids: &[String]) -> Result<Vec<Task>, BridgeError> {
    let mut seen = std::collections::HashSet::new();
    ids.iter()
        .filter(|id| seen.insert(id.as_str()))
        .map(|id| task(db, id)?.ok_or_else(|| BridgeError::Invalid("One of these chats is no longer available to benchmark. Refresh the list.".into())))
        .collect()
}

/// Keep the accepted change, so a result stays readable after Git drops the
/// commits.
pub fn save_reference_patch(db: &Connection, task_id: &str, patch: &[u8]) -> Result<(), BridgeError> {
    db.execute("UPDATE bench_tasks SET reference_patch=?2 WHERE id=?1", params![task_id, patch])?;
    Ok(())
}

pub fn reference_patch(db: &Connection, task_id: &str) -> Result<Option<Vec<u8>>, BridgeError> {
    Ok(db.query_row("SELECT reference_patch FROM bench_tasks WHERE id=?1", params![task_id], |row| row.get(0)).optional()?.flatten())
}

/// A run as it is started.
#[derive(Debug, Clone)]
pub struct NewRun {
    pub id: String,
    pub model: BenchModel,
    pub effort: Option<String>,
    pub judge: Option<BenchModel>,
    pub tiers: Vec<BenchTier>,
    pub grader_version: u32,
    pub budget_cents: u32,
    pub task_set_key: String,
    pub comparison_key: String,
    pub task_ids: Vec<String>,
}

/// Insert a running run with one queued result per task, all or nothing.
pub fn insert_run(db: &Connection, run: &NewRun, now: &str) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let inserted = transaction.execute(
        "INSERT INTO bench_runs(id,harness,model,effort,judge_harness,judge_model,tiers_json,grader_version,budget_cents,status,
            task_set_key,comparison_key,started_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'running',?10,?11,?12)",
        params![
            run.id,
            run.model.harness,
            run.model.model,
            run.effort,
            run.judge.as_ref().map(|judge| &judge.harness),
            run.judge.as_ref().map(|judge| &judge.model),
            json(&run.tiers)?,
            run.grader_version,
            run.budget_cents,
            run.task_set_key,
            run.comparison_key,
            now,
        ],
    );
    match inserted {
        Ok(_) => {}
        Err(rusqlite::Error::SqliteFailure(error, _)) if error.code == rusqlite::ErrorCode::ConstraintViolation && running(&transaction)?.is_some() => {
            return Err(BridgeError::Invalid(ALREADY_RUNNING.into()));
        }
        Err(error) => return Err(error.into()),
    }
    for (position, task_id) in run.task_ids.iter().enumerate() {
        transaction.execute(
            "INSERT INTO bench_results(run_id,task_id,position,phase) VALUES(?1,?2,?3,'queued')",
            params![run.id, task_id, position as i64],
        )?;
    }
    transaction.commit()?;
    Ok(())
}

/// The run in flight.
pub fn running(db: &Connection) -> Result<Option<String>, BridgeError> {
    Ok(db.query_row("SELECT id FROM bench_runs WHERE status='running'", [], |row| row.get(0)).optional()?)
}

/// Move a running run to a terminal status. False when it already ended, so
/// the first ending wins.
pub fn finish_run(db: &Connection, id: &str, status: BenchRunStatus, error: Option<&str>, now: &str) -> Result<bool, BridgeError> {
    Ok(db.execute(
        "UPDATE bench_runs SET status=?2, error=?3, completed_at=?4 WHERE id=?1 AND status='running'",
        params![id, status.as_str(), error, now],
    )? == 1)
}

/// End every run a stopped Bridge left running. A task that was in the middle
/// is an infra error: it says nothing about the model.
pub fn interrupt_running(db: &Connection, now: &str) -> Result<usize, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    transaction.execute(
        "UPDATE bench_results SET phase='failed', verdict='infra_error', error=?1
         WHERE phase IN ('preparing','replaying','grading') AND run_id IN (SELECT id FROM bench_runs WHERE status='running')",
        params![RESTARTED],
    )?;
    let runs = transaction.execute(
        "UPDATE bench_runs SET status='interrupted', error=?1, completed_at=?2 WHERE status='running'",
        params![RESTARTED, now],
    )?;
    transaction.commit()?;
    Ok(runs)
}

/// Add to a task's spend and its run's. Negative when a provider's final
/// figure is below the running estimate it replaces.
pub fn add_spend(db: &Connection, run_id: &str, task_id: &str, microusd: i64) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    transaction.execute("UPDATE bench_runs SET spent_microusd=spent_microusd+?2 WHERE id=?1", params![run_id, microusd])?;
    transaction.execute(
        "UPDATE bench_results SET cost_microusd=cost_microusd+?3 WHERE run_id=?1 AND task_id=?2",
        params![run_id, task_id, microusd],
    )?;
    transaction.commit()?;
    Ok(())
}

pub fn set_phase(db: &Connection, run_id: &str, task_id: &str, phase: BenchPhase) -> Result<(), BridgeError> {
    db.execute("UPDATE bench_results SET phase=?3 WHERE run_id=?1 AND task_id=?2", params![run_id, task_id, phase.as_str()])?;
    Ok(())
}

/// What a finished task writes. Its cost is already there, added as it was
/// spent.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Finished {
    pub verdict: Option<BenchVerdict>,
    pub tier: Option<BenchTier>,
    pub tiers: Vec<BenchTierResult>,
    pub evidence: Vec<wire::BenchEvidence>,
    pub transcript: Vec<wire::BenchTranscriptEntry>,
    pub replay_patch: Vec<u8>,
    pub corrective_turns: u32,
    pub outside_lookups: u32,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub wall_ms: u64,
    pub repository_head: Option<String>,
    pub dirty_digest: Option<String>,
    pub error: Option<String>,
}

pub fn finish_result(db: &Connection, run_id: &str, task_id: &str, done: &Finished) -> Result<(), BridgeError> {
    let phase = match done.verdict {
        Some(BenchVerdict::InfraError) | None => BenchPhase::Failed,
        Some(_) => BenchPhase::Done,
    };
    db.execute(
        "UPDATE bench_results SET phase=?3, verdict=?4, tier=?5, tiers_json=?6, evidence_json=?7, transcript_json=?8, replay_patch=?9,
            corrective_turns=?10, outside_lookups=?11, tokens_in=?12, tokens_out=?13, wall_ms=?14, repository_head=?15,
            dirty_digest=?16, error=?17
         WHERE run_id=?1 AND task_id=?2",
        params![
            run_id,
            task_id,
            phase.as_str(),
            done.verdict.map(|verdict| verdict.as_str()),
            done.tier.map(|tier| tier.as_str()),
            json(&done.tiers)?,
            json(&done.evidence)?,
            json(&done.transcript)?,
            done.replay_patch,
            done.corrective_turns,
            done.outside_lookups,
            done.tokens_in,
            done.tokens_out,
            done.wall_ms,
            done.repository_head,
            done.dirty_digest,
            done.error,
        ],
    )?;
    Ok(())
}

const RESULT_COLUMNS: &str = "r.phase,r.verdict,r.tier,r.tiers_json,r.corrective_turns,r.outside_lookups,r.tokens_in,r.tokens_out,\
    r.cost_microusd,r.wall_ms,r.repository_head,r.dirty_digest,r.error";

fn result_row(row: &Row<'_>) -> rusqlite::Result<wire::BenchResult> {
    Ok(wire::BenchResult {
        phase: named(row, 0, BenchPhase::parse)?,
        verdict: optional_named(row, 1, BenchVerdict::parse)?,
        tier: optional_named(row, 2, BenchTier::parse)?,
        tiers: column(row, 3)?,
        corrective_turns: row.get(4)?,
        outside_lookups: row.get(5)?,
        tokens_in: row.get(6)?,
        tokens_out: row.get(7)?,
        cost_microusd: row.get(8)?,
        wall_ms: row.get(9)?,
        repository_head: row.get(10)?,
        dirty_digest: row.get(11)?,
        error: row.get(12)?,
        task: task_at(row, 13)?.to_wire(),
    })
}

pub fn results(db: &Connection, run_id: &str) -> Result<Vec<wire::BenchResult>, BridgeError> {
    let mut statement = db.prepare_cached(&format!(
        "SELECT {RESULT_COLUMNS},{TASK_COLUMNS} FROM bench_results r JOIN bench_tasks t ON t.id=r.task_id
         WHERE r.run_id=?1 ORDER BY r.position"
    ))?;
    let rows = statement.query_map(params![run_id], result_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Everything behind one result.
pub fn result_detail(db: &Connection, run_id: &str, task_id: &str) -> Result<wire::BenchResultDetail, BridgeError> {
    let found = db
        .query_row(
            &format!(
                "SELECT {RESULT_COLUMNS},{TASK_COLUMNS},r.transcript_json,r.evidence_json,r.replay_patch,t.reference_patch
                 FROM bench_results r JOIN bench_tasks t ON t.id=r.task_id WHERE r.run_id=?1 AND r.task_id=?2"
            ),
            params![run_id, task_id],
            |row| {
                let text = |bytes: Option<Vec<u8>>| bytes.map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default();
                Ok(wire::BenchResultDetail {
                    request: task_at(row, 13)?.messages.into_iter().next().unwrap_or_default(),
                    result: result_row(row)?,
                    transcript: column(row, 31)?,
                    evidence: column(row, 32)?,
                    replay_patch: text(row.get(33)?),
                    reference_patch: text(row.get(34)?),
                })
            },
        )
        .optional()?;
    found.ok_or_else(|| BridgeError::Invalid("That benchmark result does not exist".into()))
}

const RUN_COLUMNS: &str = "id,harness,model,effort,judge_harness,judge_model,tiers_json,grader_version,budget_cents,spent_microusd,\
    status,error,started_at,completed_at,task_set_key,comparison_key";

fn run_row(row: &Row<'_>) -> rusqlite::Result<wire::BenchRun> {
    Ok(wire::BenchRun {
        run_id: row.get(0)?,
        harness: row.get(1)?,
        model: row.get(2)?,
        effort: row.get(3)?,
        judge: model_of(row.get(4)?, row.get(5)?),
        tiers: column(row, 6)?,
        grader_version: row.get(7)?,
        budget_cents: row.get(8)?,
        spent_microusd: row.get(9)?,
        status: named(row, 10, BenchRunStatus::parse)?,
        error: row.get(11)?,
        started_at: row.get(12)?,
        completed_at: row.get(13)?,
        task_set_key: row.get(14)?,
        comparison_key: row.get(15)?,
        report: wire::BenchReport::default(),
    })
}

pub fn run(db: &Connection, id: &str) -> Result<wire::BenchRunDetail, BridgeError> {
    let mut run = db
        .query_row(&format!("SELECT {RUN_COLUMNS} FROM bench_runs WHERE id=?1"), params![id], run_row)
        .optional()?
        .ok_or_else(|| BridgeError::Invalid("That benchmark run does not exist".into()))?;
    let results = results(db, id)?;
    run.report = report::summarize(&results);
    Ok(wire::BenchRunDetail { run, results })
}

/// Runs, newest first: all of them, or those with a task in one of
/// `workspaces`.
pub fn runs(db: &Connection, workspaces: Option<&[String]>) -> Result<Vec<wire::BenchRun>, BridgeError> {
    let mut statement = db.prepare_cached(
        "SELECT id FROM bench_runs b WHERE ?1 IS NULL OR EXISTS(
            SELECT 1 FROM bench_results r JOIN bench_tasks t ON t.id=r.task_id
            WHERE r.run_id=b.id AND t.workspace_id IN (SELECT value FROM json_each(?1)))
         ORDER BY started_at DESC, rowid DESC LIMIT ?2",
    )?;
    let workspaces = workspaces.map(|workspaces| json(&workspaces)).transpose()?;
    let ids = statement.query_map(params![workspaces, LIST_LIMIT], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    ids.iter().map(|id| run(db, id).map(|detail| detail.run)).collect()
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
