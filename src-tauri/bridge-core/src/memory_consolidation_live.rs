//! The production dream: one hidden bounded session per batch on the memory
//! model.
//!
//! Same shape as the live extraction and evaluation runs, and bounded the same
//! way: each session is `kind = 'consolidation'` so no surface lists it; the
//! briefing policy is compiled with an empty scope so every tool call is
//! denied; each batch is exactly one turn with no repair; and every exit is a
//! settled run row with observed tokens, spend and the report. The plan is
//! read and each answer gated under short database locks — a model call holds
//! none. The learning router is never consulted.
//!
//! The expiry sweep runs on this thread rather than the model's, because it is
//! deterministic and has to happen whether or not a scope ever configures a
//! consolidation profile: a record with an expiry stops applying on time in
//! every install, and only the reorganising half is opt-in.

use std::io::BufRead;
use std::sync::{mpsc, Arc};
use std::time::{Duration as StdDuration, Instant};

use bridge_protocol::messages as wire;
use chrono::Utc;
use rusqlite::params;
use serde_json::Value;
use uuid::Uuid;

use crate::adapters::{ShutdownReason, StartRequest};
use crate::briefing_policy::BriefingRuntimePolicy;
use crate::events::CoreEvent;
use crate::memory_consolidation::{
    self, ClaimedConsolidation, ConsolidationModel, ConsolidationOutput, CONSOLIDATION_SESSION_KIND,
    STATUS_COMPLETED, STATUS_FAILED,
};
use crate::memory_dream::{self, DreamDb, DreamOutcome};
use crate::BridgeError;
use crate::{memory_ledger, memory_topics};
use crate::runtime::BridgeCore;

const MAX_WALL_SECONDS: i64 = 240;
const POLL_SECONDS: u64 = 60;

/// The cadence loop, started once per host beside the other maintenance
/// threads. Every tick sweeps expiries and stale proposals, queues the nightly
/// dream once its hour has passed (or a dream for a scope that reached its
/// budget), and then claims at most one due run — so the deterministic half
/// keeps working in a scope that turns dreaming off.
pub fn start_consolidation_maintenance(core: Arc<BridgeCore>) {
    std::thread::spawn(move || loop {
        std::thread::sleep(StdDuration::from_secs(POLL_SECONDS));
        let now = Utc::now();
        let swept = {
            let db = core.db.lock().unwrap();
            memory_ledger::sweep_expired(&db, now).and_then(|mut expired| {
                expired.extend(memory_ledger::sweep_stale_proposals(&db, now)?);
                expired.extend(crate::memory_retention::sweep_unused(&db, now)?);
                Ok(expired)
            })
        };
        if let Err(error) = crate::taste::signals::sweep(&core.db.lock().unwrap(), now) {
            eprintln!("[taste] signal retention sweep failed: {error}");
        }
        if matches!(&swept, Ok(expired) if !expired.is_empty()) {
            core.events.publish(CoreEvent::MemoryChanged {
                scope_key: memory_ledger::account_memory_scope().to_string(),
            });
        }
        if let Ok(Some(run)) = schedule_and_claim(&core, now) {
            execute(&core, run);
        }
        if !crate::paused::LEARNING_FROM_REVIEWS {
            learn_taste_if_due(&core);
        }
        rescore_taste_hourly(&core);
    });
}

/// Queue tonight's dream or a full scope's, then lease at most one due run,
/// all on the memory model as it resolves now.
///
/// The model is resolved on a read connection (it builds adapter
/// descriptors, which can run a harness's `--version` or read the
/// Keychain); scheduling and the claim share one hold of the writer.
pub(crate) fn schedule_and_claim(
    core: &BridgeCore,
    now: chrono::DateTime<Utc>,
) -> Result<Option<ClaimedConsolidation>, BridgeError> {
    let memory = core.with_read(|db| crate::memory_model::resolve(db, &core.adapter_registry))?;
    let db = core.db.lock().unwrap();
    // The local clock decides the night; a failed check is logged
    // and the tick still claims whatever is already due.
    if let Err(error) = memory_consolidation::enqueue_nightly(&db, &chrono::Local::now(), &memory)
        .and_then(|_| memory_consolidation::enqueue_when_full(&db, now, &memory))
    {
        eprintln!("memory dream: scheduling failed: {error}");
    }
    memory_consolidation::claim_due(&db, now, &memory)
}

/// Taste rules are rescored from what happened, at most once an hour: their
/// trust decays and noisy learned rules pause (#1203).
fn rescore_taste_hourly(core: &Arc<BridgeCore>) {
    static LAST: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
    {
        let mut last = LAST.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if last.is_some_and(|at| at.elapsed() < StdDuration::from_secs(3600)) {
            return;
        }
        *last = Some(Instant::now());
    }
    let changed = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::taste::score::recompute(&db, Utc::now())
    };
    match changed {
        Ok(done) if !done.paused.is_empty() || !done.expired.is_empty() => {
            core.events.publish(CoreEvent::MemoryChanged { scope_key: memory_ledger::account_memory_scope().to_string() });
        }
        Ok(_) => {}
        Err(error) => eprintln!("[taste] rescoring failed: {error}"),
    }
}

/// The taste learner's nightly turn (#1201): at most one repository a tick,
/// on the memory model, when dreaming is on. Its proposals wait for the
/// person like any other.
fn learn_taste_if_due(core: &Arc<BridgeCore>) {
    let (scope, model) = match taste_learning_due(core) {
        Ok(Some(due)) => due,
        Ok(None) => return,
        Err(error) => {
            eprintln!("[taste] learning could not be scheduled: {error}");
            return;
        }
    };
    let mut live = LiveDream { core, harness: &model.harness, model: model.model.as_deref() };
    let lock = || core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    match crate::taste::learn::run(lock, &mut live, &scope, Utc::now()) {
        Ok(report) if !report.proposed.is_empty() || report.attached > 0 => {
            core.events.publish(CoreEvent::MemoryChanged { scope_key: scope });
        }
        Ok(_) => {}
        Err(error) => eprintln!("[taste] learning {scope} failed: {error}"),
    }
}

/// The repository the taste learner should look at now, with the memory
/// model to run it on, or `None` when nothing is due or nothing can run.
/// Only reads, so it never holds the writer.
pub(crate) fn taste_learning_due(
    core: &BridgeCore,
) -> Result<Option<(String, wire::ResolvedMemoryModel)>, BridgeError> {
    core.with_read(|db| {
        crate::memory_model::resolve(db, &core.adapter_registry).and_then(|memory| {
            let Some(model) = memory.resolved else { return Ok(None) };
            Ok(crate::taste::learn::due_scope(db, &chrono::Local::now())?.map(|scope| (scope, model)))
        })
    })
}

/// The core's store, locked only for each step of a dream.
struct Locked<'a>(&'a Arc<BridgeCore>);

impl DreamDb for Locked<'_> {
    fn with<R>(&self, work: impl FnOnce(&rusqlite::Connection) -> R) -> R {
        let db = self.0.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        work(&db)
    }
}

/// One hidden bounded turn per batch on the memory model.
struct LiveDream<'a> {
    core: &'a Arc<BridgeCore>,
    harness: &'a str,
    model: Option<&'a str>,
}

impl ConsolidationModel for LiveDream<'_> {
    fn consolidate(&mut self, prompt: &str) -> Result<ConsolidationOutput, BridgeError> {
        one_bounded_turn(self.core, self.harness, self.model, prompt).map_err(BridgeError::Invalid)
    }
}

/// What one night cleans: the run's own scope, then, for account memory, every
/// project with something waiting or changed since the last night.
fn shelves_for_night(db: &rusqlite::Connection, scope_key: &str) -> Result<Vec<String>, BridgeError> {
    let mut shelves = vec![scope_key.to_string()];
    if scope_key == memory_ledger::account_memory_scope() {
        let since = crate::knowledge::last_cleaned(db)?;
        shelves.extend(crate::knowledge::shelves_to_clean(db, since.as_deref())?);
    }
    Ok(shelves)
}

pub fn execute(core: &Arc<BridgeCore>, claimed: ClaimedConsolidation) {
    let ClaimedConsolidation { run_id, scope_key, lease_owner, harness, model, .. } = claimed;
    let mut live = LiveDream { core, harness: &harness, model: model.as_deref() };
    let shelves = match Locked(core).with(|db| shelves_for_night(db, &scope_key)) {
        Ok(shelves) => shelves,
        Err(error) => {
            settle(core, &run_id, &lease_owner, STATUS_FAILED, &error.to_string(), &harness, model.as_deref(), None);
            return;
        }
    };
    // The report is stored after every batch, which also renews the lease;
    // a worker that lost its lease stops instead of writing over the next.
    let outcome = memory_dream::drive(
        &Locked(core),
        &mut live,
        &shelves,
        Utc::now(),
        |db, report| {
            let stored = serde_json::to_string(report)
                .map_err(|error| BridgeError::Invalid(error.to_string()))
                .and_then(|json| memory_consolidation::record_report(db, &run_id, &lease_owner, &json, Utc::now()));
            stored.unwrap_or_else(|error| {
                eprintln!("memory dream: the report was not stored: {error}");
                false
            })
        },
        || core.events.publish(CoreEvent::MemoryChanged { scope_key: scope_key.clone() }),
    );
    let outcome = outcome.map(|mut outcome| {
        sort_topics(core, &mut live, &run_id, &lease_owner, &mut outcome);
        if outcome.report.topics.is_some() {
            core.events.publish(CoreEvent::MemoryChanged { scope_key: scope_key.clone() });
        }
        outcome
    });
    let finish = |status: &str, detail: &str, outcome: Option<&DreamOutcome>| {
        settle(core, &run_id, &lease_owner, status, detail, &harness, model.as_deref(), outcome);
    };
    match outcome {
        // Nothing to tidy. A Mac that only holds memories from another one
        // still sorts them, and that run has a cost to record.
        Ok(outcome) if outcome.sha256.is_none() => {
            let sorted = outcome.output.spend_microusd > 0 || outcome.report.topics.is_some();
            finish(STATUS_COMPLETED, "no_candidates", sorted.then_some(&outcome))
        }
        // Every batch answered with nothing the gate could read: a failure,
        // not a quiet night.
        Ok(outcome) if outcome.report.failed_batches == outcome.report.batches => {
            finish(STATUS_FAILED, &outcome.report.detail(), Some(&outcome))
        }
        Ok(outcome) => finish(STATUS_COMPLETED, &outcome.report.detail(), Some(&outcome)),
        Err(error) => finish(STATUS_FAILED, &error.to_string(), None),
    }
}

/// The dream's last turn: sort what has no topic yet. It shares the dream's
/// spend cap, and nothing it does can fail the dream.
fn sort_topics(
    core: &Arc<BridgeCore>,
    model: &mut dyn ConsolidationModel,
    run_id: &str,
    lease_owner: &str,
    outcome: &mut DreamOutcome,
) {
    let report = &mut outcome.report;
    let all_failed = report.batches > 0 && report.failed_batches == report.batches;
    if all_failed || outcome.output.spend_microusd >= memory_dream::SPEND_CAP_MICROUSD {
        return;
    }
    let renew = |db: &rusqlite::Connection| {
        memory_consolidation::heartbeat(db, run_id, lease_owner, Utc::now()).unwrap_or(false)
    };
    // The batches may have used most of the lease; the turn starts with a full one.
    if !Locked(core).with(renew) {
        return;
    }
    match memory_topics::sort(&Locked(core), model, Utc::now(), renew) {
        Ok(None) => {}
        Ok(Some(sorted)) => {
            outcome.output.observed_tokens += sorted.output.observed_tokens;
            outcome.output.spend_microusd += sorted.output.spend_microusd;
            match sorted.result {
                Ok(topics) => report.topics = Some(topics),
                Err(reason) => report.topics_failed = Some(reason),
            }
        }
        Err(error) => {
            eprintln!("memory topics: {error}");
            report.topics_failed = Some(error.to_string());
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn settle(
    core: &Arc<BridgeCore>,
    run_id: &str,
    lease_owner: &str,
    status: &str,
    detail: &str,
    harness: &str,
    model: Option<&str>,
    outcome: Option<&DreamOutcome>,
) {
    let (tokens, spend, applied, refused) = match outcome {
        Some(outcome) => (
            outcome.output.observed_tokens,
            outcome.output.spend_microusd,
            outcome.report.applied() as i64,
            (outcome.report.refused_total() + outcome.report.invalid) as i64,
        ),
        None => (0, 0, 0, 0),
    };
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let stored = outcome
        .map(|outcome| {
            serde_json::to_string(&outcome.report)
                .map_err(|error| BridgeError::Invalid(error.to_string()))
                .and_then(|json| memory_consolidation::record_report(&db, run_id, lease_owner, &json, Utc::now()))
        })
        .unwrap_or(Ok(true));
    if let Err(error) = stored.and_then(|_| {
        memory_consolidation::settle(
            &db,
            run_id,
            lease_owner,
            status,
            Some(detail),
            Some(harness),
            model,
            outcome.and_then(|outcome| outcome.sha256.as_deref()),
            tokens,
            spend,
            applied,
            refused,
            Utc::now(),
        )
    }) {
        eprintln!("memory dream: the run was not settled: {error}");
    }
}

/// Spawn the hidden session, send the prompt as its one turn, and read the
/// stream to the result marker under a wall-clock deadline.
fn one_bounded_turn(
    core: &Arc<BridgeCore>,
    harness: &str,
    model: Option<&str>,
    prompt: &str,
) -> Result<ConsolidationOutput, String> {
    let limits = wire::RunLimits {
        max_wall_seconds: MAX_WALL_SECONDS,
        max_turns: 1,
        max_tool_calls: 1,
        max_output_tokens: None,
        cost_ceiling_microusd: None,
    };
    let policy = BriefingRuntimePolicy::compile_scoped(Vec::new(), limits)
        .map_err(|unsupported| format!("policy: {}", unsupported.reason()))?;

    let session_id = Uuid::new_v4().to_string();
    let scratch = core.chat_scratch_dir(&session_id);
    std::fs::create_dir_all(&scratch).map_err(|error| error.to_string())?;
    let cwd = scratch.to_string_lossy().to_string();
    {
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,kind,title,cwd,depth)
             VALUES(?1,NULL,?2,'Consolidation','working','reported',?3,?4,'Memory consolidation',?5,0)",
            params![session_id, harness, model, CONSOLIDATION_SESSION_KIND, cwd],
        )
        .map_err(|error| error.to_string())?;
    }

    let started = core.adapter_registry.start(
        harness,
        StartRequest {
            session_id: None,
            cwd: &cwd,
            model,
            effort: None,
            speed: None,
            instructions: None,
            write_mode: None,
            read_only_sandbox: None,
            briefing: Some(&policy),
            interactive: false,
            account: None,
            on_progress: None,
        },
    );
    let started = match started {
        Ok(started) => started,
        Err(error) => {
            settle_session(core, &session_id, "failed");
            return Err(format!("provider start: {error}"));
        }
    };
    let mut runtime = started.runtime;

    let (lines, receiver) = mpsc::channel::<String>();
    let mut reader = started.reader;
    std::thread::spawn(move || {
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if lines.send(line.trim_end().to_owned()).is_err() {
                        break;
                    }
                }
            }
        }
    });

    if let Err(error) = runtime.send_turn(prompt) {
        runtime.stop(ShutdownReason::Failed);
        settle_session(core, &session_id, "failed");
        return Err(format!("send: {error}"));
    }

    let deadline = Instant::now() + StdDuration::from_secs(MAX_WALL_SECONDS as u64);
    let mut text = String::new();
    let mut tokens: i64 = 0;
    let mut spend: i64 = 0;
    let outcome = loop {
        if Instant::now() >= deadline {
            break Err("deadline exceeded".to_string());
        }
        match receiver.recv_timeout(StdDuration::from_secs(1)) {
            Ok(line) => {
                let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
                match message.get("type").and_then(Value::as_str) {
                    Some("assistant") => {
                        let blocks = message
                            .get("message")
                            .and_then(|inner| inner.get("content"))
                            .or_else(|| message.get("content"))
                            .and_then(Value::as_array);
                        for block in blocks.into_iter().flatten() {
                            if block.get("type").and_then(Value::as_str) == Some("text") {
                                if let Some(chunk) = block.get("text").and_then(Value::as_str) {
                                    if !text.is_empty() {
                                        text.push('\n');
                                    }
                                    text.push_str(chunk);
                                }
                            }
                        }
                    }
                    Some("result") => {
                        if let Some(usage) = message.get("usage") {
                            tokens += usage.get("input_tokens").and_then(Value::as_i64).unwrap_or(0);
                            tokens +=
                                usage.get("output_tokens").and_then(Value::as_i64).unwrap_or(0);
                        }
                        if let Some(cost) = message.get("total_cost_usd").and_then(Value::as_f64) {
                            spend += (cost * 1_000_000.0).round() as i64;
                        }
                        break Ok(());
                    }
                    _ => {}
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                break Err("provider ended before a result".to_string());
            }
        }
    };

    match outcome {
        Ok(()) => {
            runtime.stop(ShutdownReason::Completed);
            settle_session(core, &session_id, "ended");
            Ok(ConsolidationOutput { text, observed_tokens: tokens, spend_microusd: spend })
        }
        Err(detail) => {
            runtime.stop(ShutdownReason::Failed);
            settle_session(core, &session_id, "failed");
            Err(detail)
        }
    }
}

fn settle_session(core: &Arc<BridgeCore>, session_id: &str, status: &str) {
    let db = core.db.lock().unwrap();
    let _ = db.execute(
        "UPDATE sessions SET status=?2,ended_at=?3 WHERE id=?1",
        params![session_id, status, Utc::now().to_rfc3339()],
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory_extraction_live::tests::memory_core;

    #[test]
    fn a_due_dream_is_leased_on_the_memory_model_or_cancelled_without_one() {
        for (read_pool, claude) in [(false, true), (true, true), (false, false), (true, false)] {
            let scratch = tempfile::tempdir().unwrap();
            let core = memory_core(scratch.path(), read_pool, claude);
            let scope = memory_ledger::account_memory_scope();
            core.db
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO memory_consolidation_runs(id,scope_key,session_id,status,due_at,trigger,created_at,updated_at)
                     VALUES('dream-1',?1,NULL,'queued','2000-01-01T00:00:00+00:00','manual','2000-01-01T00:00:00+00:00','2000-01-01T00:00:00+00:00')",
                    params![scope],
                )
                .unwrap();
            let claimed = schedule_and_claim(&core, Utc::now()).unwrap();
            let row: (String, Option<String>, Option<String>) = core
                .db
                .lock()
                .unwrap()
                .query_row("SELECT status, detail, lease_owner FROM memory_consolidation_runs WHERE id='dream-1'", [], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .unwrap();
            let open: i64 = core
                .db
                .lock()
                .unwrap()
                .query_row("SELECT COUNT(*) FROM memory_consolidation_runs", [], |row| row.get(0))
                .unwrap();
            let case = format!("read pool {read_pool}, claude {claude}");
            assert_eq!(open, 1, "{case}: nothing new was scheduled beside the manual run");
            if claude {
                let claimed = claimed.unwrap_or_else(|| panic!("{case}: {row:?}"));
                assert_eq!((claimed.run_id.as_str(), claimed.trigger.as_str()), ("dream-1", "manual"), "{case}");
                assert_eq!((claimed.harness.as_str(), claimed.model.as_deref()), ("claude", Some("haiku")), "{case}");
                assert_eq!(row, ("running".into(), None, Some(claimed.lease_owner.clone())), "{case}");
                assert!(schedule_and_claim(&core, Utc::now()).unwrap().is_none(), "{case}: leased once");
            } else {
                assert!(claimed.is_none(), "{case}");
                assert_eq!(row, ("cancelled".into(), Some("no_memory_model".into()), None), "{case}");
            }
        }
    }

    #[test]
    fn taste_learning_waits_for_dreaming_and_a_memory_model() {
        for (read_pool, claude) in [(false, true), (true, true), (false, false), (true, false)] {
            let scratch = tempfile::tempdir().unwrap();
            let core = memory_core(scratch.path(), read_pool, claude);
            let case = format!("read pool {read_pool}, claude {claude}");
            // No review signals yet: nothing is due either way.
            assert!(taste_learning_due(&core).unwrap().is_none(), "{case}");
            {
                let db = core.db.lock().unwrap();
                crate::taste::replay::fixture::build(&db);
                memory_consolidation::update_settings(&db, memory_ledger::account_memory_scope(), "off", None, None, None).unwrap();
            }
            assert!(taste_learning_due(&core).unwrap().is_none(), "{case}: dreaming off, signals waiting");
            {
                let db = core.db.lock().unwrap();
                memory_consolidation::update_settings(&db, memory_ledger::account_memory_scope(), "propose", None, None, None).unwrap();
            }
            // Dreaming on and a grown group waiting: the repository is due,
            // on the memory model when there is one.
            let due = taste_learning_due(&core).unwrap();
            if claude {
                let (scope, model) = due.unwrap_or_else(|| panic!("{case}: due"));
                assert_eq!(scope, "project:octo/repo", "{case}");
                assert_eq!((model.harness.as_str(), model.model.as_deref()), ("claude", Some("haiku")), "{case}");
            } else {
                assert!(due.is_none(), "{case}: no memory model, nothing runs");
            }
        }
    }
}
