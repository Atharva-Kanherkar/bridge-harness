//! An Auto chat end to end against the fake adapter: fresh Auto chats launch
//! in `WriteMode::ReadOnly` to have the model inspect the repository and write
//! a goal-specific plan, wait for human approval with no wake assertion or
//! permission auto-approval, then relaunch in `WriteMode::Full` on approval.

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

fn emit_assistant_and_complete(
    fixture: &Fixture,
    session: &str,
    turn: &Arc<Mutex<Option<String>>>,
    thread: &str,
    turn_id: &str,
    assistant_text: &str,
) {
    fixture.frame(
        session,
        turn,
        thread,
        "turn/started",
        json!({ "turn": off_trace::codex_turn(turn_id, "inProgress") }),
    );
    fixture.frame(
        session,
        turn,
        thread,
        "item/completed",
        json!({
            "turnId": turn_id,
            "item": {
                "type": "agentMessage",
                "id": format!("{turn_id}-reply"),
                "text": assistant_text,
                "phase": "final_answer",
            },
        }),
    );
    fixture.frame(
        session,
        turn,
        thread,
        "turn/completed",
        json!({ "turn": off_trace::codex_turn(turn_id, "completed") }),
    );
}

fn repo_entry_names(repo: &std::path::Path) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    Ok(std::fs::read_dir(repo)?
        .filter_map(|e| e.ok().map(|entry| entry.file_name().to_string_lossy().into_owned()))
        .collect())
}

fn live_thread_turn(
    fixture: &Fixture,
    session: &str,
) -> Result<(String, Arc<Mutex<Option<String>>>), Box<dyn std::error::Error>> {
    let runtimes = lock(&fixture.core.adapters)?;
    let runtime = runtimes.get(session).ok_or("no live runtime")?;
    Ok((runtime.provider_session_id().to_owned(), runtime.current_turn()))
}

fn assert_planning_bubble_and_prompt(fixture: &Fixture, session: &str, goal: &str) -> TestResult {
    let db = fixture.core.try_db()?;
    let row = store::session(&db, session)?.ok_or("the Auto chat is gone")?;
    assert_eq!(row.auto_non_interactive, None);
    let user_bubble: String = db.query_row(
        "SELECT json_extract(payload, '$.text') FROM session_entries WHERE session_id=?1 AND kind='user.message' ORDER BY sequence DESC LIMIT 1",
        [session],
        |r| r.get(0),
    )?;
    assert_eq!(user_bubble, goal, "user bubble must remain verbatim");
    let prompt = store::latest_prompt_compilation(&db, session)?
        .ok_or("no prompt compilation recorded")?;
    assert!(prompt.sections_json.as_deref().unwrap_or("").contains(crate::auto_run::AUTO_MODE_SECTION_ID));
    drop(db);
    let script = lock(&fixture.script)?;
    let [(_, sent)] = script.sent.as_slice() else {
        return Err("planning send should deliver exactly one message".into());
    };
    assert!(sent.contains(goal) && sent.contains("```auto-plan"));
    Ok(())
}

#[test]
fn sending_a_goal_plans_read_only_then_relaunches_full_on_approval() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let session = auto_chat(&fixture)?;
    let goal = "Add a dark mode toggle wired to system preferences.";
    let before_entries = repo_entry_names(&fixture.repo)?;

    // Before approval, Auto chats launch in ReadOnly mode.
    {
        let db = fixture.core.try_db()?;
        assert_eq!(
            crate::chat_defaults::root_write_mode(&db, &session)?,
            Some(crate::delegation::WriteMode::ReadOnly)
        );
    }

    let submitted = api::submit_input(&fixture.core, session.clone(), goal.to_owned())?;
    assert_eq!(submitted.disposition, InputDisposition::StartedNewTurn);
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Planning));
    assert_eq!(fixture.core.sleep_guard.active_count(), 0);
    let plan_reader = lock(&fixture.reader)?
        .take()
        .ok_or("auto submit did not launch the read-only planning adapter")?;
    assert_eq!(*lock(&fixture.write_modes)?, vec![Some(crate::delegation::WriteMode::ReadOnly)]);
    assert_planning_bubble_and_prompt(&fixture, &session, goal)?;

    let (thread, turn) = live_thread_turn(&fixture, &session)?;
    let plan_reply = "Checked `src/theme.ts`.\n\n```auto-plan\n{\"summary\":\"Wire dark mode toggle to prefers-color-scheme and localStorage\",\"goalKind\":\"code_change\",\"steps\":[\"Add theme persistence helper in src/theme.ts\",\"Render toggle inside src/components/Header.tsx\"],\"verificationChecklist\":[\"bun run build succeeds\",\"theme toggle unit test passes\"]}\n```";
    emit_assistant_and_complete(&fixture, &session, &turn, &thread, "plan-1", plan_reply);

    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::AwaitingPlanApproval));
    assert_eq!(fixture.core.sleep_guard.active_count(), 0);
    let proposal = {
        let db = fixture.core.try_db()?;
        crate::auto_run::latest_proposal(&db, &session)?.ok_or("missing proposed plan")?
    };
    assert_eq!(proposal.revision, 1);
    assert_eq!(proposal.summary, "Wire dark mode toggle to prefers-color-scheme and localStorage");
    assert!(proposal.steps[0].contains("src/theme.ts"));
    assert_eq!(before_entries, repo_entry_names(&fixture.repo)?, "workspace must stay unchanged before approval");

    // Approving stops the read-only adapter and relaunches with WriteMode::Full + sleep_guard.
    let approved = api::approve_auto_plan(&fixture.core, &session, &proposal.plan_id, None)?;
    assert_eq!(approved.session.auto_run_state, Some(AutoRunState::Running));
    assert_eq!(approved.session.auto_non_interactive, Some(true));
    assert_eq!(fixture.core.sleep_guard.active_count(), 1);
    assert_eq!(
        *lock(&fixture.write_modes)?,
        vec![Some(crate::delegation::WriteMode::ReadOnly), Some(crate::delegation::WriteMode::Full)]
    );
    let exec_reader = lock(&fixture.reader)?
        .take()
        .ok_or("approval did not launch the Full execution adapter")?;
    let (exec_thread, exec_turn) = live_thread_turn(&fixture, &session)?;
    fixture.frame(&session, &exec_turn, &exec_thread, "turn/started", json!({ "turn": off_trace::codex_turn("run-1", "inProgress") }));
    fixture.complete(&session, &exec_turn, &exec_thread, "run-1");
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Completed));
    assert_eq!(fixture.core.sleep_guard.active_count(), 0);

    api::archive_chat(&fixture.core, &session)?;
    plan_reader.close()?;
    exec_reader.close()?;
    Ok(())
}

#[test]
fn pending_plan_waits_for_approval_and_refuses_attachments_in_planning_and_gate() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let session = auto_chat(&fixture)?;
    let image = TurnImage {
        media_type: "image/png".into(),
        base64_data: "iVBORw0KGgo=".into(),
    };
    // Refused during initial Planning state too (no adapter spawned).
    assert!(api::submit_input_with_attachments(
        &fixture.core,
        session.clone(),
        "Match this mockup".into(),
        vec![image.clone()],
    )
    .is_err());
    assert!(lock(&fixture.reader)?.is_none());

    let goal = "Build invoice export";
    let plan_id = {
        let db = fixture.core.try_db()?;
        let outcome = crate::auto_run::submit_goal_or_revision(&db, &session, goal)?;
        match outcome {
            crate::auto_run::AutoSubmitOutcome::Handled { proposal, .. } => proposal.plan_id,
            other => return Err(format!("expected proposal, got {other:?}").into()),
        }
    };
    assert_eq!(
        run_state(&fixture, &session)?,
        Some(AutoRunState::AwaitingPlanApproval)
    );
    assert!(api::approve_auto_plan(&fixture.core, &session, "not-the-plan", None).is_err());
    let refused = api::submit_input_with_attachments(
        &fixture.core,
        session.clone(),
        "Match this mockup".into(),
        vec![image],
    );
    assert!(refused.is_err(), "an attachment was dropped without a word");
    assert!(lock(&fixture.script)?.asked.is_empty());
    assert!(lock(&fixture.reader)?.is_none());

    let approved = api::approve_auto_plan(&fixture.core, &session, &plan_id, None)?;
    assert_eq!(approved.session.auto_run_state, Some(AutoRunState::Running));
    assert_eq!(fixture.core.sleep_guard.active_count(), 1);
    let reader = lock(&fixture.reader)?
        .take()
        .ok_or("approval did not launch the adapter")?;
    assert!(api::approve_auto_plan(&fixture.core, &session, &plan_id, None).is_err());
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
    let plan_id = {
        let db = fixture.core.try_db()?;
        match crate::auto_run::submit_goal_or_revision(&db, &session, "Add a dark mode toggle")? {
            crate::auto_run::AutoSubmitOutcome::Handled { proposal, .. } => proposal.plan_id,
            other => return Err(format!("expected proposal, got {other:?}").into()),
        }
    };
    api::approve_auto_plan(&fixture.core, &session, &plan_id, None)?;
    let reader = lock(&fixture.reader)?
        .take()
        .ok_or("auto approve did not launch the adapter")?;
    let (thread, turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("auto approve left no runtime")?;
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
    let reply = api::submit_input(&fixture.core, run.session.clone(), "/usage".into())?;
    assert!(reply.handled);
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
    let plan_reader = lock(&fixture.reader)?.take().ok_or("no plan reader")?;
    // Even during an active planning turn, permissions are NOT auto-approved.
    {
        let db = fixture.core.try_db()?;
        assert!(!should_auto_approve_permission(&db, &session, &safe_perm));
        assert!(!should_auto_approve_permission(&db, &normal, &safe_perm));
    }
    let (plan_thread, plan_turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("no planning runtime")?;
        (runtime.provider_session_id().to_owned(), runtime.current_turn())
    };
    emit_assistant_and_complete(
        &fixture,
        &session,
        &plan_turn,
        &plan_thread,
        "plan-perm",
        "```auto-plan\n{\"summary\":\"Ship feature\",\"steps\":[\"Edit src/lib.rs\"],\"verificationChecklist\":[\"cargo test\"]}\n```",
    );
    let plan_id = {
        let db = fixture.core.try_db()?;
        assert!(!should_auto_approve_permission(&db, &session, &safe_perm));
        crate::auto_run::latest_proposal(&db, &session)?
            .ok_or("missing proposed plan")?
            .plan_id
    };

    api::approve_auto_plan(&fixture.core, &session, &plan_id, None)?;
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
    plan_reader.close()?;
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

#[test]
fn revision_turn_rewrites_plan_and_rejects_stale_plan_id() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let session = auto_chat(&fixture)?;
    api::submit_input(&fixture.core, session.clone(), "Build invoice export".into())?;
    let plan_reader = lock(&fixture.reader)?.take().ok_or("no plan reader")?;
    let (thread, turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("no runtime")?;
        (runtime.provider_session_id().to_owned(), runtime.current_turn())
    };
    emit_assistant_and_complete(
        &fixture,
        &session,
        &turn,
        &thread,
        "plan-v1",
        "```auto-plan\n{\"summary\":\"CSV invoice export\",\"steps\":[\"Add CSV encoder in src/csv.rs\",\"Expose GET /invoices.csv\"],\"verificationChecklist\":[\"cargo test csv\"]}\n```",
    );
    let v1 = {
        let db = fixture.core.try_db()?;
        crate::auto_run::latest_proposal(&db, &session)?.ok_or("missing v1")?
    };
    assert_eq!(v1.revision, 1);

    // Text feedback launches a fresh read-only revision turn that includes v1 for full rewrite.
    let revise_res = api::revise_auto_plan(&fixture.core, &session, &v1.plan_id, "Use streaming Parquet instead of CSV")?;
    assert_eq!(revise_res.session.auto_run_state, Some(AutoRunState::Planning));
    assert!(revise_res.proposal.is_none());
    {
        let script = lock(&fixture.script)?;
        let last_prompt = &script.sent.last().ok_or("missing revision send")?.1;
        assert!(last_prompt.contains("CSV invoice export"));
        assert!(last_prompt.contains("Use streaming Parquet instead of CSV"));
        assert!(last_prompt.contains("Rewrite the entire updated plan"));
    }
    emit_assistant_and_complete(
        &fixture,
        &session,
        &turn,
        &thread,
        "plan-v2",
        "```auto-plan\n{\"summary\":\"Streaming Parquet invoice export\",\"steps\":[\"Add arrow writer in src/parquet.rs\",\"Stream batches from GET /invoices.parquet\"],\"verificationChecklist\":[\"cargo test parquet\"]}\n```",
    );
    assert_eq!(
        run_state(&fixture, &session)?,
        Some(AutoRunState::AwaitingPlanApproval)
    );
    let v2 = {
        let db = fixture.core.try_db()?;
        crate::auto_run::latest_proposal(&db, &session)?.ok_or("missing v2")?
    };
    assert_eq!(v2.revision, 2);
    assert_eq!(v2.summary, "Streaming Parquet invoice export");
    assert!(!v2.steps.iter().any(|s| s.contains("csv.rs")));
    // Stale v1 planId is rejected for both approve and revise.
    assert!(api::approve_auto_plan(&fixture.core, &session, &v1.plan_id, None).is_err());
    assert!(api::revise_auto_plan(&fixture.core, &session, &v1.plan_id, "more").is_err());
    // Still only one ReadOnly launch across initial plan + warm revision.
    assert_eq!(
        *lock(&fixture.write_modes)?,
        vec![Some(crate::delegation::WriteMode::ReadOnly)]
    );

    api::archive_chat(&fixture.core, &session)?;
    plan_reader.close()
}

#[test]
fn failed_or_stopped_planning_turn_stays_in_planning_and_allows_retry() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let session = auto_chat(&fixture)?;
    api::submit_input(&fixture.core, session.clone(), "Add keyboard shortcuts".into())?;
    let plan_reader = lock(&fixture.reader)?.take().ok_or("no plan reader")?;
    let (thread, turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("no runtime")?;
        (runtime.provider_session_id().to_owned(), runtime.current_turn())
    };
    // Malformed / prose-only reply leaves session in Planning with auto.plan_failed.
    emit_assistant_and_complete(
        &fixture,
        &session,
        &turn,
        &thread,
        "plan-bad",
        "I inspected src/App.tsx and here are some thoughts without JSON.",
    );
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Planning));
    assert_eq!(fixture.core.sleep_guard.active_count(), 0);
    {
        let db = fixture.core.try_db()?;
        let failed_count: i64 = db.query_row(
            "SELECT COUNT(*) FROM session_entries WHERE session_id=?1 AND kind='auto.plan_failed'",
            [&session],
            |r| r.get(0),
        )?;
        assert_eq!(failed_count, 1);
    }

    // Retry succeeds and moves to AwaitingPlanApproval.
    api::submit_input(&fixture.core, session.clone(), "Add keyboard shortcuts".into())?;
    emit_assistant_and_complete(
        &fixture,
        &session,
        &turn,
        &thread,
        "plan-ok",
        "```auto-plan\n{\"summary\":\"Add Cmd+K shortcut map\",\"steps\":[\"Register keybindings in src/shortcuts.ts\"],\"verificationChecklist\":[\"vitest shortcuts passes\"]}\n```",
    );
    assert_eq!(
        run_state(&fixture, &session)?,
        Some(AutoRunState::AwaitingPlanApproval)
    );
    let proposal = {
        let db = fixture.core.try_db()?;
        crate::auto_run::latest_proposal(&db, &session)?.ok_or("missing retry proposal")?
    };
    assert_eq!(proposal.summary, "Add Cmd+K shortcut map");

    // Stop during an in-flight revision planning turn fails the row and keeps Planning for retry.
    api::submit_input(&fixture.core, session.clone(), "Also add Vim j/k navigation".into())?;
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Planning));
    crate::auto_run::cancel_on_user_stop(&fixture.core, &session);
    assert_eq!(run_state(&fixture, &session)?, Some(AutoRunState::Planning));
    {
        let db = fixture.core.try_db()?;
        let last_err: String = db.query_row(
            "SELECT json_extract(payload, '$.data.error') FROM session_entries WHERE session_id=?1 AND kind='auto.plan_failed' ORDER BY sequence DESC LIMIT 1",
            [&session],
            |r| r.get(0),
        )?;
        assert_eq!(last_err, crate::auto_run::PLANNING_STOPPED);
    }

    api::archive_chat(&fixture.core, &session)?;
    plan_reader.close()
}

#[test]
fn approve_rolls_back_to_pending_when_full_relaunch_fails() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let session = auto_chat(&fixture)?;
    api::submit_input(&fixture.core, session.clone(), "Refactor router".into())?;
    // Deliberately leave `fixture.reader` occupied so the next `start()` returns Err.
    let (thread, turn) = {
        let runtimes = lock(&fixture.core.adapters)?;
        let runtime = runtimes.get(&session).ok_or("no runtime")?;
        (runtime.provider_session_id().to_owned(), runtime.current_turn())
    };
    emit_assistant_and_complete(
        &fixture,
        &session,
        &turn,
        &thread,
        "plan-rb",
        "```auto-plan\n{\"summary\":\"Simplify router\",\"steps\":[\"Consolidate routes in src/router.rs\"],\"verificationChecklist\":[\"cargo test router\"]}\n```",
    );
    let plan_id = {
        let db = fixture.core.try_db()?;
        crate::auto_run::latest_proposal(&db, &session)?
            .ok_or("missing proposal")?
            .plan_id
    };

    assert!(api::approve_auto_plan(&fixture.core, &session, &plan_id, None).is_err());
    assert_eq!(
        run_state(&fixture, &session)?,
        Some(AutoRunState::AwaitingPlanApproval)
    );
    assert_eq!(fixture.core.sleep_guard.active_count(), 0);
    {
        let db = fixture.core.try_db()?;
        let approved_events: i64 = db.query_row(
            "SELECT COUNT(*) FROM session_entries WHERE session_id=?1 AND kind='auto.plan_approved'",
            [&session],
            |r| r.get(0),
        )?;
        assert_eq!(approved_events, 0, "failed approve must not emit auto.plan_approved");
        let status: String = db.query_row(
            "SELECT status FROM auto_plan_proposals WHERE plan_id=?1",
            [&plan_id],
            |r| r.get(0),
        )?;
        assert_eq!(status, "pending");
    }

    let reader = lock(&fixture.reader)?.take().ok_or("missing parked reader")?;
    api::archive_chat(&fixture.core, &session)?;
    reader.close()
}

#[test]
fn two_different_goals_produce_distinct_goal_specific_plans() -> TestResult {
    let f1 = Fixture::new(SMALL)?;
    let s1 = auto_chat(&f1)?;
    api::submit_input(&f1.core, s1.clone(), "Add OAuth PKCE login".into())?;
    let r1 = lock(&f1.reader)?.take().ok_or("missing r1")?;
    let (th1, tu1) = {
        let runtimes = lock(&f1.core.adapters)?;
        let rt = runtimes.get(&s1).ok_or("no rt1")?;
        (rt.provider_session_id().to_owned(), rt.current_turn())
    };
    emit_assistant_and_complete(
        &f1,
        &s1,
        &tu1,
        &th1,
        "p1",
        "```auto-plan\n{\"summary\":\"Add OAuth PKCE flow\",\"steps\":[\"Implement code verifier in src/auth/pkce.rs\"],\"verificationChecklist\":[\"cargo test auth::pkce\"]}\n```",
    );
    let p1 = {
        let db = f1.core.try_db()?;
        crate::auto_run::latest_proposal(&db, &s1)?.ok_or("missing p1")?
    };

    let f2 = Fixture::new(SMALL)?;
    let s2 = auto_chat(&f2)?;
    api::submit_input(&f2.core, s2.clone(), "Fix virtualized table scroll jump".into())?;
    let r2 = lock(&f2.reader)?.take().ok_or("missing r2")?;
    let (th2, tu2) = {
        let runtimes = lock(&f2.core.adapters)?;
        let rt = runtimes.get(&s2).ok_or("no rt2")?;
        (rt.provider_session_id().to_owned(), rt.current_turn())
    };
    emit_assistant_and_complete(
        &f2,
        &s2,
        &tu2,
        &th2,
        "p2",
        "```auto-plan\n{\"summary\":\"Stabilize table row measurement\",\"steps\":[\"Cache measured row heights in src/components/DataTable.tsx\"],\"verificationChecklist\":[\"vitest DataTable passes\"]}\n```",
    );
    let p2 = {
        let db = f2.core.try_db()?;
        crate::auto_run::latest_proposal(&db, &s2)?.ok_or("missing p2")?
    };

    assert_ne!(p1.summary, p2.summary);
    assert_ne!(p1.steps, p2.steps);
    assert!(p1.steps[0].contains("src/auth/pkce.rs"));
    assert!(p2.steps[0].contains("src/components/DataTable.tsx"));

    api::archive_chat(&f1.core, &s1)?;
    api::archive_chat(&f2.core, &s2)?;
    r1.close()?;
    r2.close()
}

#[test]
fn clamp_root_write_mode_downgrades_read_only_only_when_sandbox_unsupported() -> TestResult {
    struct NoReadOnlyAdapter;
    impl HarnessAdapter for NoReadOnlyAdapter {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            let mut desc = Live {
                id: "acp-like",
                script: Shared::default(),
            }
            .descriptor();
            desc.id = "acp-like".into();
            desc.sandbox_modes = vec![
                crate::model::SandboxMode::WorkspaceWrite,
                crate::model::SandboxMode::DangerFullAccess,
            ];
            desc
        }
        fn start(&self, _: StartRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            Err(BridgeError::Invalid("unused".into()))
        }
        fn resume(&self, _: ResumeRequest<'_>) -> Result<StartedAdapter, BridgeError> {
            Err(BridgeError::Invalid("unused".into()))
        }
        fn supports_native_resume(&self) -> bool {
            false
        }
        fn normalize(&self, _: &Value) -> Vec<agent::NormalizedEvent> {
            Vec::new()
        }
    }

    let mut registry = AdapterRegistry::empty();
    registry.register(Box::new(Live {
        id: "codex",
        script: Shared::default(),
    }))?;
    registry.register(Box::new(NoReadOnlyAdapter))?;

    assert_eq!(
        clamp_root_write_mode(&registry, "codex", Some(crate::delegation::WriteMode::ReadOnly)),
        Some(crate::delegation::WriteMode::ReadOnly)
    );
    assert_eq!(
        clamp_root_write_mode(&registry, "acp-like", Some(crate::delegation::WriteMode::ReadOnly)),
        Some(crate::delegation::WriteMode::Shared)
    );
    assert_eq!(
        clamp_root_write_mode(&registry, "acp-like", Some(crate::delegation::WriteMode::Full)),
        Some(crate::delegation::WriteMode::Full)
    );
    Ok(())
}
