//! The production extraction run: a hidden bounded session on the memory model
//! ([`crate::memory_model`]), whatever harness the conversation itself used.
//!
//! Same shape as the live briefing run, smaller in every dimension: the
//! session is `kind = 'extraction'` so no surface lists it; the briefing
//! policy is compiled with an empty scope so every tool call is denied; there
//! is one turn and no repair, plus a second small one when a correction would
//! apply by itself ([`corrections::to_check`]); and every exit is a settled run
//! row with observed tokens and spend. The digest is built and the gate runs
//! under short database locks — the model call itself holds none. The learning
//! router is never consulted here.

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
use crate::memory_extraction::{
    self, ClaimedExtraction, ExtractionOutput, EXTRACTION_SESSION_KIND,
};
use crate::runtime::BridgeCore;
use crate::taste::corrections;

const MAX_WALL_SECONDS: i64 = 240;
const POLL_SECONDS: u64 = 60;

/// The cadence loop, started once per host beside the other maintenance
/// threads. Every due run funnels through the same lease as every trigger.
pub fn start_extraction_maintenance(core: Arc<BridgeCore>) {
    std::thread::spawn(move || loop {
        std::thread::sleep(StdDuration::from_secs(POLL_SECONDS));
        if let Ok(Some(run)) = claim_next(&core) {
            execute(&core, run);
        }
    });
}

/// One tick's claim: the memory model as it resolves now, and at most one due
/// run leased on it.
///
/// Resolving the model builds adapter descriptors, which can run a harness's
/// `--version` or read the Keychain, and it only reads the store: it runs on
/// a read connection, and the writer is held for the claim alone.
pub(crate) fn claim_next(core: &BridgeCore) -> Result<Option<ClaimedExtraction>, crate::BridgeError> {
    let memory = core.with_read(|db| crate::memory_model::resolve(db, &core.adapter_registry))?;
    let db = core.db.lock().unwrap();
    memory_extraction::claim_due(&db, Utc::now(), &memory)
}

pub fn execute(core: &Arc<BridgeCore>, claimed: ClaimedExtraction) {
    let ClaimedExtraction {
        run_id,
        scope_key,
        session_id,
        lease_owner,
        harness,
        model,
        ..
    } = claimed;

    let digest = {
        let db = core.db.lock().unwrap();
        memory_extraction::digest_for_run(&db, &scope_key, &session_id, &run_id, &lease_owner)
    };
    let digest = match digest {
        Ok(Some(digest)) => digest,
        // Settled `nothing_new` without a model call.
        Ok(None) => return,
        Err(error) => {
            settle(
                core,
                &run_id,
                &lease_owner,
                "failed",
                Some(&error.to_string()),
                &harness,
                &model,
                None,
                None,
            );
            return;
        }
    };

    let instructions = memory_extraction::extraction_instructions();
    let mut output = match one_bounded_turn(core, &harness, model.as_deref(), &instructions, &digest.text) {
        Ok(output) => output,
        Err(detail) => {
            settle(
                core,
                &run_id,
                &lease_owner,
                "failed",
                Some(&detail),
                &harness,
                &model,
                Some(&digest.sha256),
                None,
            );
            return;
        }
    };

    let to_check = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mode = memory_extraction::mode_of(&db, &run_id);
        memory_extraction::corrections_to_check(&db, &scope_key, &session_id, &mode, &digest, &output.text)
    };
    // A check that fails passes nothing: its rules wait for the person.
    let mut passed = corrections::Passed::new();
    match to_check.map_err(|error| error.to_string()).and_then(|rules| {
        let Some(rules) = rules else { return Ok(None) };
        one_bounded_turn(core, &harness, model.as_deref(), corrections::CHECK_INSTRUCTIONS, &rules.ask).map(|check| Some((rules, check)))
    }) {
        Ok(Some((rules, check))) => {
            passed = rules.keep(&corrections::passed(&check.text));
            output.observed_tokens += check.observed_tokens;
            output.spend_microusd += check.spend_microusd;
        }
        Ok(None) => {}
        Err(error) => eprintln!("[taste] corrections of {session_id} were not checked: {error}"),
    }

    let report = {
        let db = core.db.lock().unwrap();
        let mode = memory_extraction::mode_of(&db, &run_id);
        let asked = memory_extraction::asked_for(&db, &run_id).unwrap_or(true);
        memory_extraction::gate(&db, &scope_key, &session_id, &mode, &output.text, &digest.known, asked).map(|report| {
            // Taste is a second job on the same answer: a fault in it never
            // costs the chat its memories.
            let taste = memory_extraction::learn_corrections(&db, &scope_key, &session_id, &mode, &digest, &output.text, &passed)
                .unwrap_or_else(|error| {
                    eprintln!("[taste] corrections of {session_id} were not saved: {error}");
                    Default::default()
                });
            (report, taste)
        })
    };
    match report {
        Ok((report, taste)) => {
            if report.written > 0 || taste.changed() {
                core.events.publish(CoreEvent::MemoryChanged {
                    scope_key: scope_key.clone(),
                });
            }
            let detail = format!(
                "written {} activated {} review {} updates {} known {} invalid {} duplicates {} refused {} project {} rules {} confirmed {}",
                report.written,
                report.activated,
                report.queued_for_review,
                report.updates,
                report.known,
                report.invalid,
                report.duplicates,
                report.refused,
                report.project,
                taste.saved.len(),
                taste.confirmed
            );
            {
                // The watermark lands with the completion, under one lock, so
                // a failed run is read again and a completed one never is.
                let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Err(error) = crate::memory_learn::record(&db, &run_id, &lease_owner, &report, &taste, digest.more) {
                    eprintln!("[memory] extraction run {run_id} could not record what it learned: {error}");
                }
                if let Err(error) = memory_extraction::record_coverage(&db, &run_id, &lease_owner, &digest.through_entry_id, report.known as i64) {
                    eprintln!("[memory] extraction run {run_id} could not record its watermark: {error}");
                }
            }
            settle(
                core,
                &run_id,
                &lease_owner,
                "completed",
                Some(&detail),
                &harness,
                &model,
                Some(&digest.sha256),
                Some((&output, report.written as i64)),
            );
            if digest.more {
                let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Err(error) = memory_extraction::enqueue_follow_up(&db, &session_id, &digest.through_entry_id, Utc::now()) {
                    eprintln!("[memory] extraction for {session_id} could not queue the rest of its backlog: {error}");
                }
            }
        }
        Err(error) => {
            settle(
                core,
                &run_id,
                &lease_owner,
                "failed",
                Some(&error.to_string()),
                &harness,
                &model,
                Some(&digest.sha256),
                Some((&output, 0)),
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn settle(
    core: &Arc<BridgeCore>,
    run_id: &str,
    lease_owner: &str,
    status: &str,
    detail: Option<&str>,
    harness: &str,
    model: &Option<String>,
    prompt_digest: Option<&str>,
    output: Option<(&ExtractionOutput, i64)>,
) {
    let (tokens, spend, proposals) = match output {
        Some((output, written)) => (output.observed_tokens, output.spend_microusd, written),
        None => (0, 0, 0),
    };
    let db = core.db.lock().unwrap();
    let _ = memory_extraction::settle(
        &db,
        run_id,
        lease_owner,
        status,
        detail,
        Some(harness),
        model.as_deref(),
        prompt_digest,
        tokens,
        spend,
        proposals,
    );
}

/// Spawn the hidden session, send the digest as its one turn, and read the
/// stream to the result marker under a wall-clock deadline.
fn one_bounded_turn(
    core: &Arc<BridgeCore>,
    harness: &str,
    model: Option<&str>,
    instructions: &str,
    digest: &str,
) -> Result<ExtractionOutput, String> {
    let limits = wire::WorkBriefLimits {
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
             VALUES(?1,NULL,?2,'Extraction','working','reported',?3,?4,'Memory extraction',?5,0)",
            params![session_id, harness, model, EXTRACTION_SESSION_KIND, cwd],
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
            instructions: Some(instructions),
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

    if let Err(error) = runtime.send_turn(digest) {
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
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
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
                            tokens += observed_tokens(usage);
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
            Ok(ExtractionOutput {
                text,
                observed_tokens: tokens,
                spend_microusd: spend,
            })
        }
        Err(detail) => {
            runtime.stop(ShutdownReason::Failed);
            settle_session(core, &session_id, "failed");
            Err(detail)
        }
    }
}

/// Every token the turn was billed for. A Claude Code turn is mostly cache
/// writes and reads around a short prompt, so counting only `input_tokens` and
/// `output_tokens` reported about 175 tokens for a turn that cost nine cents.
fn observed_tokens(usage: &Value) -> i64 {
    [
        "input_tokens",
        "output_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    ]
    .iter()
    .map(|key| usage.get(key).and_then(Value::as_i64).unwrap_or(0).max(0))
    .sum()
}

fn settle_session(core: &Arc<BridgeCore>, session_id: &str, status: &str) {
    let db = core.db.lock().unwrap();
    let _ = db.execute(
        "UPDATE sessions SET status=?2,ended_at=?3 WHERE id=?1",
        params![session_id, status, Utc::now().to_rfc3339()],
    );
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A file-backed core, its read pool on or off, with a stub Claude that
    /// can run memory jobs or with no adapter at all.
    pub(crate) fn memory_core(scratch: &std::path::Path, read_pool: bool, claude: bool) -> BridgeCore {
        let mut core = BridgeCore::for_tests_on_disk(scratch, read_pool);
        if claude {
            let mut registry = crate::adapters::AdapterRegistry::empty();
            registry
                .register(Box::new(crate::workflows::test_support::StubAdapter { id: "claude" }))
                .unwrap();
            core.adapter_registry = Arc::new(registry);
        }
        core
    }

    #[test]
    fn a_due_run_is_leased_on_the_memory_model_or_cancelled_without_one() {
        for (read_pool, claude) in [(false, true), (true, true), (false, false), (true, false)] {
            let scratch = tempfile::tempdir().unwrap();
            let core = memory_core(scratch.path(), read_pool, claude);
            let chat = core.create_chat_id(&crate::model::Harness::Claude, None, Some("remember me")).unwrap();
            let scope = crate::memory_ledger::account_memory_scope();
            {
                let db = core.db.lock().unwrap();
                memory_extraction::update_settings(&db, scope, memory_extraction::MODE_PROPOSE).unwrap();
                db.execute(
                    "INSERT INTO memory_extraction_runs(id,scope_key,session_id,mode,status,due_at,created_at,updated_at)
                     VALUES('run-1',?1,?2,'propose','queued','2000-01-01T00:00:00+00:00','2000-01-01T00:00:00+00:00','2000-01-01T00:00:00+00:00')",
                    params![scope, chat],
                )
                .unwrap();
            }
            let claimed = claim_next(&core).unwrap();
            let row: (String, Option<String>, Option<String>) = core
                .db
                .lock()
                .unwrap()
                .query_row("SELECT status, detail, lease_owner FROM memory_extraction_runs WHERE id='run-1'", [], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .unwrap();
            let case = format!("read pool {read_pool}, claude {claude}");
            if claude {
                let claimed = claimed.unwrap_or_else(|| panic!("{case}: {row:?}"));
                assert_eq!((claimed.run_id.as_str(), claimed.session_id.as_str()), ("run-1", chat.as_str()), "{case}");
                assert_eq!((claimed.harness.as_str(), claimed.model.as_deref()), ("claude", Some("haiku")), "{case}");
                assert_eq!(claimed.mode, "propose", "{case}");
                assert_eq!(row, ("running".into(), None, Some(claimed.lease_owner.clone())), "{case}");
                assert!(claim_next(&core).unwrap().is_none(), "{case}: a leased run is not claimed twice");
            } else {
                assert!(claimed.is_none(), "{case}");
                assert_eq!(row, ("cancelled".into(), Some("no_memory_model".into()), None), "{case}");
            }
        }
    }
    use serde_json::json;

    #[test]
    fn observed_tokens_count_cache_writes_and_reads() {
        let usage = json!({
            "input_tokens": 12,
            "output_tokens": 160,
            "cache_creation_input_tokens": 9_000,
            "cache_read_input_tokens": 16_000
        });
        assert_eq!(observed_tokens(&usage), 25_172);
    }

    #[test]
    fn observed_tokens_ignore_missing_and_negative_fields() {
        assert_eq!(observed_tokens(&json!({})), 0);
        assert_eq!(observed_tokens(&json!({"input_tokens": -5, "output_tokens": 7})), 7);
        assert_eq!(observed_tokens(&json!({"input_tokens": "12"})), 0);
    }
}
