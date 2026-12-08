//! An Auto chat end to end against the fake adapter: fresh Auto chats launch
//! immediately without a plan-approval pause, inject the `auto_mode` prompt
//! section, hold the wake assertion until turn end, and legacy pending plans
//! remain approvable.

use super::*;
use bridge_protocol::messages::{AutoRunState, ChatAccess, CreateConfiguredChatParams, TurnImage};

fn auto_chat(fixture: &Fixture) -> TestResult<String> {
    let params = CreateConfiguredChatParams {
        auto_mode: Some(true),
        ..composer::create_params(&fixture.core, WORKSPACE)?
    };
    Ok(composer::create(&fixture.core, &params)?)
}

fn run_state(fixture: &Fixture, session: &str) -> TestResult<Option<AutoRunState>> {
    let db = fixture.core.try_db()?;
    Ok(store::session(&db, session)?
        .ok_or("the Auto chat is gone")?
        .auto_run_state)
}

#[test]
fn sending_a_goal_in_an_auto_chat_starts_immediately_unattended() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let session = auto_chat(&fixture)?;
    let goal = format!("Add a dark mode toggle. {}", "Keep every existing theme. ".repeat(12));

    // Before launch, Auto chats opt into WriteMode::Full unless waiting on a legacy plan.
    {
        let db = fixture.core.try_db()?;
        assert_eq!(
            crate::chat_defaults::root_write_mode(&db, &session)?,
            Some(crate::delegation::WriteMode::Full)
        );
    }

    let submitted = api::submit_input(&fixture.core, session.clone(), goal.clone())?;
    assert_eq!(submitted.disposition, InputDisposition::StartedNewTurn);
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Running));
    assert_eq!(fixture.core.sleep_guard.active_count(), 1);
    let reader = lock(&fixture.reader)?
        .take()
        .ok_or("auto submit did not launch the adapter")?;
    {
        let db = fixture.core.try_db()?;
        let row = store::session(&db, &session)?.ok_or("the Auto chat is gone")?;
        assert_eq!(row.auto_non_interactive, Some(true));
        // User bubble stays verbatim; no fake plan card is proposed.
        assert!(crate::auto_run::latest_proposal(&db, &session)?.is_none());
        let prompt = store::latest_prompt_compilation(&db, &session)?
            .ok_or("no prompt compilation recorded")?;
        assert!(
            prompt
                .sections_json
                .as_deref()
                .unwrap_or("")
                .contains(crate::auto_run::AUTO_MODE_SECTION_ID),
            "compiled prompt missing auto_mode section: {:?}",
            prompt.sections_json
        );
    }
    {
        let script = lock(&fixture.script)?;
        let [(_, prompt)] = script.sent.as_slice() else {
            return Err("immediate auto send should deliver exactly one message".into());
        };
        assert_eq!(prompt.trim(), goal.trim());
    }
    let (thread, turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("no live runtime")?;
        (runtime.provider_session_id().to_owned(), runtime.current_turn())
    };
    fixture.frame(
        &session,
        &turn,
        &thread,
        "turn/started",
        json!({ "turn": off_trace::codex_turn("run-1", "inProgress") }),
    );
    fixture.complete(&session, &turn, &thread, "run-1");
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Completed));
    assert_eq!(
        fixture.core.sleep_guard.active_count(),
        0,
        "sleep guard must release when the Auto turn settles"
    );

    api::archive_chat(&fixture.core, &session)?;
    reader.close()?;
    Ok(())
}

#[test]
fn legacy_pending_plan_waits_for_approval_and_refuses_attachments() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let session = auto_chat(&fixture)?;
    let goal = "Build invoice export";
    let plan_id = {
        let db = fixture.core.try_db()?;
        let outcome = crate::auto_run::submit_goal_or_revision(&db, &session, goal)?;
        match outcome {
            crate::auto_run::AutoSubmitOutcome::Handled { proposal, .. } => proposal.plan_id,
            other => return Err(format!("expected legacy proposal, got {other:?}").into()),
        }
    };
    assert_eq!(
        run_state(&fixture, &session)?,
        Some(AutoRunState::AwaitingPlanApproval)
    );
    assert!(api::approve_auto_plan(&fixture.core, &session, "not-the-plan").is_err());
    let image = TurnImage {
        media_type: "image/png".into(),
        base64_data: "iVBORw0KGgo=".into(),
    };
    let refused = api::submit_input_with_attachments(
        &fixture.core,
        session.clone(),
        "Match this mockup".into(),
        vec![image],
    );
    assert!(refused.is_err(), "an attachment was dropped without a word");
    assert!(lock(&fixture.script)?.asked.is_empty());
    assert!(lock(&fixture.reader)?.is_none());

    let approved = api::approve_auto_plan(&fixture.core, &session, &plan_id)?;
    assert_eq!(approved.session.auto_run_state, Some(AutoRunState::Running));
    assert_eq!(fixture.core.sleep_guard.active_count(), 1);
    let reader = lock(&fixture.reader)?
        .take()
        .ok_or("approval did not launch the adapter")?;
    assert!(api::approve_auto_plan(&fixture.core, &session, &plan_id).is_err());
    assert_eq!(lock(&fixture.script)?.sent.len(), 1);

    api::archive_chat(&fixture.core, &session)?;
    reader.close()?;
    Ok(())
}

/// A running Auto chat as the provider sees it: its reader, the turn slot the
/// reader shares with the runtime, and the provider thread.
struct ApprovedRun {
    session: String,
    reader: ReaderControl,
    turn: Arc<Mutex<Option<String>>>,
    thread: String,
}

fn approved_run(fixture: &Fixture) -> TestResult<ApprovedRun> {
    let session = auto_chat(fixture)?;
    api::submit_input(&fixture.core, session.clone(), "Add a dark mode toggle".into())?;
    let reader = lock(&fixture.reader)?
        .take()
        .ok_or("auto submit did not launch the adapter")?;
    let (thread, turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("auto submit left no runtime")?;
        (runtime.provider_session_id().to_owned(), runtime.current_turn())
    };
    assert_eq!(run_state(fixture, &session)?, Some(AutoRunState::Running));
    Ok(ApprovedRun {
        session,
        reader,
        turn,
        thread,
    })
}

impl ApprovedRun {
    fn start_turn(&self, fixture: &Fixture, id: &str) {
        fixture.frame(
            &self.session,
            &self.turn,
            &self.thread,
            "turn/started",
            json!({ "turn": off_trace::codex_turn(id, "inProgress") }),
        );
    }

    /// The frames a provider sends when its turn is interrupted or crashes:
    /// an error and a failed turn end.
    fn fail_turn(&self, fixture: &Fixture, id: &str, message: &str) {
        fixture.frame(
            &self.session,
            &self.turn,
            &self.thread,
            "error",
            json!({ "error": { "message": message }, "willRetry": false }),
        );
        fixture.frame(
            &self.session,
            &self.turn,
            &self.thread,
            "turn/completed",
            json!({ "turn": off_trace::codex_turn(id, "failed") }),
        );
    }

    fn finish(self, fixture: &Fixture) -> TestResult {
        api::archive_chat(&fixture.core, &self.session)?;
        self.reader.close()
    }
}

fn run_events(fixture: &Fixture, session: &str, kind: &str) -> TestResult<Vec<Value>> {
    let db = fixture.core.try_db()?;
    let mut statement = db.prepare(
        "SELECT payload FROM session_entries WHERE session_id=?1 AND kind=?2 ORDER BY sequence",
    )?;
    let payloads = statement
        .query_map(params![session, kind], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(payloads
        .iter()
        .map(|payload| serde_json::from_str(payload))
        .collect::<Result<_, _>>()?)
}

fn outcomes(fixture: &Fixture, session: &str) -> TestResult<Vec<Value>> {
    run_events(fixture, session, crate::auto_run::EVENT_RUN_COMPLETED)
}

fn one(values: Vec<Value>) -> TestResult<Value> {
    let [value]: [Value; 1] = values
        .try_into()
        .map_err(|values: Vec<Value>| format!("expected one outcome, found {}", values.len()))?;
    Ok(value)
}

#[test]
fn a_clean_turn_end_completes_the_run_once() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    let mut events = fixture.core.events.subscribe();
    run.start_turn(&fixture, "run-1");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");

    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));
    let outcome = one(outcomes(&fixture, &run.session)?)?;
    assert_eq!(outcome["status"], "completed");
    assert_eq!(outcome["role"], "system");
    assert_eq!(outcome["title"], "Auto run completed");
    assert_eq!(outcome["data"]["status"], "completed");
    assert_eq!(outcome["data"]["source"], "host");
    assert_eq!(outcome["data"]["previousState"], "running");
    assert_eq!(outcome["data"]["error"], Value::Null);
    assert_eq!(outcome["data"]["turnId"], "run-1");
    let run_id = outcome["data"]["runId"].as_str().ok_or("no run id")?;
    assert!(run_id.starts_with("host-") && run_id.ends_with("-run-1"), "{run_id}");
    assert_eq!(outcome["itemId"], format!("auto-run:{run_id}"));
    // The outcome is published live, not only written.
    let mut published = false;
    while let Ok(event) = events.try_recv() {
        if let CoreEvent::Agent(event) = event {
            published |= event.kind == crate::auto_run::EVENT_RUN_COMPLETED;
        }
    }
    assert!(published, "the outcome never reached subscribers");
    // A later turn end in the completed chat writes nothing more.
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    assert_eq!(outcomes(&fixture, &run.session)?.len(), 1);
    run.finish(&fixture)
}

#[test]
fn an_adapter_error_fails_the_run_with_its_words() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    run.fail_turn(&fixture, "run-1", "Model overloaded");

    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Failed));
    let outcome = one(outcomes(&fixture, &run.session)?)?;
    assert_eq!(outcome["status"], "failed");
    assert_eq!(outcome["title"], "Auto run failed");
    assert_eq!(outcome["text"], "Model overloaded");
    assert_eq!(outcome["data"]["error"], "Model overloaded");
    // A follow-up in a failed Auto chat resumes the run and settles it again.
    api::submit_input(&fixture.core, run.session.clone(), "Try again".into())?;
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert_eq!(fixture.core.sleep_guard.active_count(), 1);
    run.start_turn(&fixture, "run-2");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-2");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));
    assert_eq!(fixture.core.sleep_guard.active_count(), 0);
    let settled = outcomes(&fixture, &run.session)?;
    assert_eq!(settled.len(), 2);
    assert_eq!(settled[1]["status"], "completed");
    run.finish(&fixture)
}

#[test]
fn stopping_a_running_run_cancels_it_and_never_fails_it() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    api::interrupt_turn(&fixture.core, &run.session)?;

    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Cancelled));
    assert_eq!(
        run_events(&fixture, &run.session, crate::auto_run::EVENT_RUN_CANCELLED)?.len(),
        1
    );
    // The provider's interrupt fallout and its exit come after the stop.
    run.fail_turn(&fixture, "run-1", "Turn aborted");
    let ApprovedRun { session, reader, .. } = run;
    reader.close()?;
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Cancelled));
    assert!(outcomes(&fixture, &session)?.is_empty(), "a stop recorded an outcome");
    api::archive_chat(&fixture.core, &session)?;
    Ok(())
}

#[test]
fn stopping_the_session_cancels_the_run() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    api::stop_session(&fixture.core, run.session.clone())?;
    run.fail_turn(&fixture, "run-1", "Turn aborted");
    let ApprovedRun { session, reader, .. } = run;
    reader.close()?;
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Cancelled));
    assert!(outcomes(&fixture, &session)?.is_empty());
    api::archive_chat(&fixture.core, &session)?;
    Ok(())
}

#[test]
fn a_redirected_turn_keeps_the_run_going() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    // A steer interrupts the turn; the interrupt reads as a failed turn end.
    fixture
        .core
        .steer_requested
        .lock()
        .map_err(|error| error.to_string())?
        .insert(run.session.clone());
    run.fail_turn(&fixture, "run-1", "Turn interrupted");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert!(outcomes(&fixture, &run.session)?.is_empty());

    // The steered turn that follows is the run's, and its end settles it.
    run.start_turn(&fixture, "run-2");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-2");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));
    assert_eq!(outcomes(&fixture, &run.session)?.len(), 1);
    run.finish(&fixture)
}

#[test]
fn a_follow_up_resumes_a_completed_run_and_settles_it_again() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));

    api::submit_input(&fixture.core, run.session.clone(), "Also add a test".into())?;
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    {
        let db = fixture.core.try_db()?;
        let session = store::session(&db, &run.session)?.ok_or("chat gone")?;
        assert_eq!(session.auto_non_interactive, Some(true));
    }
    assert_eq!(lock(&fixture.script)?.sent.len(), 2);
    run.start_turn(&fixture, "run-2");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-2");

    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));
    let settled = outcomes(&fixture, &run.session)?;
    assert_eq!(settled.len(), 2);
    assert_eq!(settled[1]["data"]["turnId"], "run-2");
    assert_ne!(settled[0]["data"]["runId"], settled[1]["data"]["runId"]);
    run.finish(&fixture)
}

#[test]
fn a_command_bridge_answers_leaves_a_completed_run_completed() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    api::submit_input(&fixture.core, run.session.clone(), "/usage".into())?;
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));
    assert_eq!(lock(&fixture.script)?.sent.len(), 1);
    run.finish(&fixture)
}

#[test]
fn the_harness_exiting_mid_run_fails_it() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    let ApprovedRun { session, reader, .. } = run;
    reader.close()?;
    // The exit is handled on the reader thread after the read returns.
    let deadline = Instant::now() + Duration::from_secs(5);
    while run_state(&fixture, &session)? == Some(AutoRunState::Running) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Failed));
    let outcome = one(outcomes(&fixture, &session)?)?;
    assert_eq!(outcome["data"]["error"], crate::auto_run::HARNESS_EXITED);
    api::archive_chat(&fixture.core, &session)?;
    Ok(())
}

#[test]
fn a_checkpoint_turn_end_leaves_the_run_running() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    fixture.core.try_db()?.execute(
        "UPDATE sessions SET status='checkpointing' WHERE id=?1",
        [&run.session],
    )?;
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert!(outcomes(&fixture, &run.session)?.is_empty());
    run.finish(&fixture)
}

#[test]
fn a_prompt_control_pause_leaves_the_run_running() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    // The turn asked for a prompt change and now waits on the person.
    store::event(
        &*fixture.core.try_db()?,
        "prompt_mutation",
        "prompt_mutation.control_turn",
        &run.session,
        "run-1",
    )?;
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert!(outcomes(&fixture, &run.session)?.is_empty());
    run.finish(&fixture)
}

#[test]
fn a_pending_stop_keeps_an_interrupted_turn_end_from_settling_the_run() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    let stop_pending = |fixture: &Fixture| -> TestResult<bool> {
        Ok(fixture
            .core
            .user_stop_requested
            .lock()
            .map_err(|error| error.to_string())?
            .contains(&run.session))
    };
    fixture
        .core
        .user_stop_requested
        .lock()
        .map_err(|error| error.to_string())?
        .insert(run.session.clone());
    // An interrupted turn end with no error frame: nothing is swallowed, so
    // the stop flag stays set and is what keeps the run from settling.
    fixture.frame(
        &run.session,
        &run.turn,
        &run.thread,
        "turn/completed",
        json!({ "turn": off_trace::codex_turn("run-1", "interrupted") }),
    );
    assert!(stop_pending(&fixture)?, "a frame with no error retired the stop flag");
    let active: Option<String> = fixture.core.try_db()?.query_row(
        "SELECT active_turn_id FROM sessions WHERE id=?1",
        [&run.session],
        |row| row.get(0),
    )?;
    assert_eq!(active, None, "the turn end was dropped instead of handled");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert!(outcomes(&fixture, &run.session)?.is_empty());
    run.finish(&fixture)
}

#[test]
fn a_follow_up_the_provider_never_takes_fails_the_resumed_run() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    lock(&fixture.script)?.send_error = Some("broken pipe".into());
    let sent = api::submit_input(&fixture.core, run.session.clone(), "Also add a test".into());
    assert!(sent.is_err(), "the failed send was reported as delivered");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Failed));
    let settled = outcomes(&fixture, &run.session)?;
    assert_eq!(settled.len(), 2);
    assert_eq!(settled[1]["status"], "failed");
    let error = settled[1]["data"]["error"].as_str().ok_or("no error text")?;
    assert!(error.contains("broken pipe"), "{error}");
    run.finish(&fixture)
}

/// Queue a follow-up behind the run's live turn, then end that turn.
fn queue_behind_the_run(fixture: &Fixture, run: &ApprovedRun) -> TestResult {
    run.start_turn(fixture, "run-1");
    let queued = api::submit_input_with_preference(
        &fixture.core,
        run.session.clone(),
        "Also add a test".into(),
        vec![],
        Some(wire::ActiveTurnInput::Queue),
    )?;
    assert_eq!(queued.disposition, InputDisposition::QueuedForPhaseBoundary);
    assert_eq!(run_state(fixture, &run.session)?, Some(AutoRunState::Running));
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    Ok(())
}

#[test]
fn a_queued_follow_up_resumes_the_run_it_waited_behind() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    queue_behind_the_run(&fixture, &run)?;
    // The turn end completed the run, then the boundary delivered the queued
    // follow-up, which resumed it.
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert_eq!(outcomes(&fixture, &run.session)?.len(), 1);
    {
        let script = lock(&fixture.script)?;
        assert_eq!(script.sent.len(), 2);
        assert_eq!(script.sent[1].1, "Also add a test");
    }
    run.start_turn(&fixture, "run-2");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-2");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));
    let settled = outcomes(&fixture, &run.session)?;
    assert_eq!(settled.len(), 2);
    assert_eq!(settled[1]["data"]["turnId"], "run-2");
    run.finish(&fixture)
}

#[test]
fn a_queued_follow_up_the_provider_refuses_fails_the_resumed_run() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    lock(&fixture.script)?.send_error = Some("broken pipe".into());
    queue_behind_the_run(&fixture, &run)?;
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Failed));
    let settled = outcomes(&fixture, &run.session)?;
    assert_eq!(settled.len(), 2);
    assert_eq!(settled[0]["status"], "completed");
    assert_eq!(settled[1]["status"], "failed");
    let error = settled[1]["data"]["error"].as_str().ok_or("no error text")?;
    assert!(error.contains("broken pipe"), "{error}");
    run.finish(&fixture)
}

#[test]
fn a_stop_after_the_turn_failed_leaves_the_run_failed() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    run.fail_turn(&fixture, "run-1", "Model overloaded");
    api::interrupt_turn(&fixture.core, &run.session)?;
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Failed));
    assert!(run_events(&fixture, &run.session, crate::auto_run::EVENT_RUN_CANCELLED)?.is_empty());
    assert_eq!(outcomes(&fixture, &run.session)?.len(), 1);
    run.finish(&fixture)
}

#[test]
fn a_stop_that_cannot_claim_the_session_cancels_nothing() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    {
        let _busy = fixture.core.claim_session_lifecycle(&run.session, "test holds the session")?;
        assert!(api::interrupt_turn(&fixture.core, &run.session).is_err());
    }
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert!(run_events(&fixture, &run.session, crate::auto_run::EVENT_RUN_CANCELLED)?.is_empty());
    // Once the session is free, the same Stop cancels the run.
    api::interrupt_turn(&fixture.core, &run.session)?;
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Cancelled));
    let ApprovedRun { session, reader, .. } = run;
    reader.close()?;
    api::archive_chat(&fixture.core, &session)?;
    Ok(())
}

#[test]
fn a_late_end_of_an_earlier_turn_does_not_settle_the_running_one() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    api::submit_input(&fixture.core, run.session.clone(), "Also add a test".into())?;
    run.start_turn(&fixture, "run-2");
    // The provider repeats the first turn's end while the follow-up runs.
    fixture.frame(
        &run.session,
        &run.turn,
        &run.thread,
        "turn/completed",
        json!({ "turn": off_trace::codex_turn("run-1", "completed") }),
    );
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert_eq!(outcomes(&fixture, &run.session)?.len(), 1);
    fixture.complete(&run.session, &run.turn, &run.thread, "run-2");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));
    let settled = outcomes(&fixture, &run.session)?;
    assert_eq!(settled.len(), 2);
    assert_eq!(settled[1]["data"]["turnId"], "run-2");
    run.finish(&fixture)
}

#[test]
fn an_image_refused_from_the_queue_leaves_a_completed_run_completed() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    // A turn is live again, so the next input routes to the queue.
    run.start_turn(&fixture, "run-x");
    let image = TurnImage {
        media_type: "image/png".into(),
        base64_data: "iVBORw0KGgo=".into(),
    };
    let refused = api::submit_input_with_preference(
        &fixture.core,
        run.session.clone(),
        "Match this mockup".into(),
        vec![image],
        Some(wire::ActiveTurnInput::Queue),
    );
    assert!(refused.is_err(), "the queue took an image");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));
    run.finish(&fixture)
}

#[test]
fn a_redirect_whose_steer_never_lands_fails_the_run() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    api::submit_input_with_preference(
        &fixture.core,
        run.session.clone(),
        "Use the other approach".into(),
        vec![],
        Some(wire::ActiveTurnInput::Queue),
    )?;
    fixture
        .core
        .steer_requested
        .lock()
        .map_err(|error| error.to_string())?
        .insert(run.session.clone());
    lock(&fixture.script)?.send_error = Some("broken pipe".into());
    // The redirect ends the turn without settling; the steer then fails to land.
    run.fail_turn(&fixture, "run-1", "Turn interrupted");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Failed));
    let outcome = one(outcomes(&fixture, &run.session)?)?;
    let error = outcome["data"]["error"].as_str().ok_or("no error text")?;
    assert!(error.contains("broken pipe"), "{error}");
    run.finish(&fixture)
}

#[test]
fn a_follow_up_the_provider_took_keeps_the_run_running_when_recording_it_fails() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    // The provider takes the message; writing it to history then fails.
    fixture.core.try_db()?.execute_batch(
        "CREATE TEMP TRIGGER refuse_user_message BEFORE INSERT ON session_entries
         WHEN NEW.kind='user.message'
         BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;",
    )?;
    let sent = api::submit_input(&fixture.core, run.session.clone(), "Also add a test".into());
    fixture
        .core
        .try_db()?
        .execute_batch("DROP TRIGGER temp.refuse_user_message;")?;
    assert!(sent.is_err(), "the failed write was reported as success");
    assert_eq!(lock(&fixture.script)?.sent.len(), 2, "the provider never took the message");
    // Its turn is live, so the run is running and that turn's end settles it.
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert_eq!(outcomes(&fixture, &run.session)?.len(), 1);
    run.start_turn(&fixture, "run-2");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-2");
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Completed));
    run.finish(&fixture)
}

#[test]
fn a_stalled_turn_fails_the_run() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    fixture
        .core
        .chat_activity
        .lock()
        .map_err(|error| error.to_string())?
        .insert(run.session.clone(), Instant::now());
    fail_stalled_chat_turn(&fixture.core, &run.session, 0);
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Failed));
    let outcome = one(outcomes(&fixture, &run.session)?)?;
    let error = outcome["data"]["error"].as_str().ok_or("no error text")?;
    assert!(error.contains("produced no output"), "{error}");
    run.finish(&fixture)
}

fn steer(fixture: &Fixture, run: &ApprovedRun) -> Result<wire::SubmitInputResult, BridgeError> {
    api::submit_input_with_preference(
        &fixture.core,
        run.session.clone(),
        "Use the other approach".into(),
        vec![],
        Some(wire::ActiveTurnInput::Steer),
    )
}

#[test]
fn a_steer_the_provider_refuses_keeps_the_resumed_run_running() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    fixture.complete(&run.session, &run.turn, &run.thread, "run-1");
    run.start_turn(&fixture, "run-x");
    {
        let mut script = lock(&fixture.script)?;
        script.steers = true;
        script.refuse_steer = true;
    }
    // Refused into a live turn, the steer is held and redirects it instead:
    // the run it resumed goes on.
    steer(&fixture, &run)?;
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert_eq!(outcomes(&fixture, &run.session)?.len(), 1);
    run.finish(&fixture)
}

#[test]
fn a_steer_lost_in_transport_leaves_a_running_run_to_its_turn() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    run.start_turn(&fixture, "run-1");
    {
        let mut script = lock(&fixture.script)?;
        script.steers = true;
        script.send_error = Some("broken pipe".into());
    }
    // The steer did not resume the run, so its failure is not the run's: the
    // live turn, or the harness exit, settles it.
    assert!(steer(&fixture, &run).is_err());
    assert_eq!(run_state(&fixture, &run.session)?, Some(AutoRunState::Running));
    assert!(outcomes(&fixture, &run.session)?.is_empty());
    run.finish(&fixture)
}

#[test]
fn a_normal_chat_turn_end_is_untouched() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let params = composer::create_params(&fixture.core, WORKSPACE)?;
    let session = composer::create(&fixture.core, &params)?;
    composer::start(&fixture.core, session.clone())?;
    api::submit_input(&fixture.core, session.clone(), FIRST_INPUT.into())?;
    let reader = lock(&fixture.reader)?.take().ok_or("no reader")?;
    let (thread, turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("no runtime")?;
        (runtime.provider_session_id().to_owned(), runtime.current_turn())
    };
    let started = |id: &str| json!({ "turn": off_trace::codex_turn(id, "inProgress") });
    fixture.frame(&session, &turn, &thread, "turn/started", started("t1"));
    fixture.complete(&session, &turn, &thread, "t1");
    fixture.frame(&session, &turn, &thread, "turn/started", started("t2"));
    fixture.frame(
        &session,
        &turn,
        &thread,
        "error",
        json!({ "error": { "message": "boom" }, "willRetry": false }),
    );
    {
        let db = fixture.core.try_db()?;
        let raw: (i64, Option<String>) = db.query_row(
            "SELECT auto_mode, auto_run_state FROM sessions WHERE id=?1",
            [&session],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!(raw, (0, None));
    }
    assert!(outcomes(&fixture, &session)?.is_empty());
    api::archive_chat(&fixture.core, &session)?;
    reader.close()
}

#[test]
fn active_auto_run_auto_approves_permissions_except_protected_branch_pushes() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let mut params = composer::create_params(&fixture.core, WORKSPACE)?;
    params.auto_mode = Some(true);
    params.overrides.access = Some(ChatAccess::Ask);
    let session = composer::create(&fixture.core, &params)?;

    let mut normal_params = composer::create_params(&fixture.core, WORKSPACE)?;
    normal_params.overrides.access = Some(ChatAccess::Ask);
    let normal = composer::create(&fixture.core, &normal_params)?;

    let mut safe_perm = agent::NormalizedEvent::new("permission.requested");
    safe_perm.data = json!({ "command": "git push -u origin auto/feat-1" });
    let mut main_push = agent::NormalizedEvent::new("permission.requested");
    main_push.data = json!({ "command": "git push origin main" });

    // Before the run starts (Planning), permissions are NOT auto-approved.
    {
        let db = fixture.core.try_db()?;
        assert!(!should_auto_approve_permission(&db, &session, &safe_perm));
        assert!(!should_auto_approve_permission(&db, &normal, &safe_perm));
    }

    api::submit_input(&fixture.core, session.clone(), "Ship feature".into())?;
    let reader = lock(&fixture.reader)?.take().ok_or("no reader")?;
    let (thread, turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("no runtime")?;
        (runtime.provider_session_id().to_owned(), runtime.current_turn())
    };

    // While running: ordinary commands & feature branch pushes auto-approve;
    // pushing straight to main/master is NOT auto-approved by Auto mode alone;
    // normal chats remain unaffected.
    {
        let db = fixture.core.try_db()?;
        assert!(should_auto_approve_permission(&db, &session, &safe_perm));
        assert!(!should_auto_approve_permission(&db, &session, &main_push));
        assert!(!should_auto_approve_permission(&db, &normal, &safe_perm));
    }

    // After turn completes, Auto stops auto-approving permissions.
    fixture.frame(
        &session,
        &turn,
        &thread,
        "turn/started",
        json!({ "turn": off_trace::codex_turn("run-1", "inProgress") }),
    );
    fixture.complete(&session, &turn, &thread, "run-1");
    {
        let db = fixture.core.try_db()?;
        assert!(!should_auto_approve_permission(&db, &session, &safe_perm));
    }

    api::archive_chat(&fixture.core, &session)?;
    api::archive_chat(&fixture.core, &normal)?;
    reader.close()
}

#[test]
fn cancelled_auto_run_resumes_on_follow_up_and_settles() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let run = approved_run(&fixture)?;
    let session = run.session.clone();
    run.start_turn(&fixture, "run-1");
    api::interrupt_turn(&fixture.core, &session)?;
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Cancelled));
    assert_eq!(fixture.core.sleep_guard.active_count(), 0);
    run.fail_turn(&fixture, "run-1", "Turn aborted");
    run.reader.close()?;

    api::submit_input(&fixture.core, session.clone(), "Continue with tests".into())?;
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Running));
    assert_eq!(fixture.core.sleep_guard.active_count(), 1);
    let resumed_reader = lock(&fixture.reader)?
        .take()
        .ok_or("follow-up after stop did not launch a resumed adapter")?;
    let (thread, turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("no resumed runtime")?;
        (runtime.provider_session_id().to_owned(), runtime.current_turn())
    };
    fixture.frame(
        &session,
        &turn,
        &thread,
        "turn/started",
        json!({ "turn": off_trace::codex_turn("run-2", "inProgress") }),
    );
    fixture.complete(&session, &turn, &thread, "run-2");
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Completed));
    assert_eq!(fixture.core.sleep_guard.active_count(), 0);
    assert_eq!(outcomes(&fixture, &session)?.len(), 1);
    api::archive_chat(&fixture.core, &session)?;
    resumed_reader.close()
}

#[test]
fn auto_chat_creates_isolated_git_worktree_unless_opted_out() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let isolated = {
        let mut params = composer::create_params(&fixture.core, WORKSPACE)?;
        params.auto_mode = Some(true);
        // composer::create_params sets create_worktree = Some(false) for latency benchmarks.
        params.overrides.create_worktree = None;
        composer::create(&fixture.core, &params)?
    };
    let opted_out = {
        let mut params = composer::create_params(&fixture.core, WORKSPACE)?;
        params.auto_mode = Some(true);
        params.overrides.create_worktree = Some(false);
        composer::create(&fixture.core, &params)?
    };
    {
        let db = fixture.core.try_db()?;
        let owned = crate::worktree_registry::owned_by_session(&db, &isolated)?
            .ok_or("auto chat on git workspace did not create an isolated worktree")?;
        assert!(owned.branch.as_deref().is_some_and(|b| !b.is_empty()));
        assert!(
            crate::worktree_registry::owned_by_session(&db, &opted_out)?.is_none(),
            "explicit create_worktree=false should opt out of automatic isolation"
        );
    }
    api::archive_chat(&fixture.core, &isolated)?;
    api::archive_chat(&fixture.core, &opted_out)?;
    Ok(())
}
