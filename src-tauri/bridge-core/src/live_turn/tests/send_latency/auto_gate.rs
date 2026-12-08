//! An Auto chat end to end against the fake adapter: nothing launches while
//! the plan waits, and approving it starts the run with the goal in full.

use super::*;
use bridge_protocol::messages::{AutoRunState, CreateConfiguredChatParams, TurnImage};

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
fn approving_the_plan_starts_the_run_and_nothing_starts_before_it() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let session = auto_chat(&fixture)?;
    let goal = format!("Add a dark mode toggle. {}", "Keep every existing theme. ".repeat(12));

    let gated = api::submit_input(&fixture.core, session.clone(), goal.clone())?;
    assert_eq!(gated.disposition, InputDisposition::StartedNewTurn);
    assert_eq!(
        run_state(&fixture, &session)?,
        Some(AutoRunState::AwaitingPlanApproval)
    );
    assert!(
        lock(&fixture.script)?.asked.is_empty(),
        "the adapter launched before the plan was approved"
    );
    let plan_id = {
        let db = fixture.core.try_db()?;
        crate::auto_run::latest_proposal(&db, &session)?
            .ok_or("the goal produced no plan")?
            .plan_id
    };

    let approved = api::approve_auto_plan(&fixture.core, &session, &plan_id)?;
    assert_eq!(approved.session.auto_run_state, Some(AutoRunState::Running));
    let reader = lock(&fixture.reader)?
        .take()
        .ok_or("approval did not launch the adapter")?;
    {
        let script = lock(&fixture.script)?;
        let [(_, prompt)] = script.sent.as_slice() else {
            return Err("approval should deliver exactly one message".into());
        };
        assert!(
            prompt.contains(goal.trim()),
            "the run prompt lost part of the goal: {prompt}"
        );
        // A host run is not told about the sandbox's evidence manifest.
        assert!(prompt.contains("Verification checklist"));
        assert!(!prompt.contains(".bridge/evidence/manifest.json"));
    }
    // A second approval finds a running chat and starts nothing more.
    assert!(api::approve_auto_plan(&fixture.core, &session, &plan_id).is_err());
    assert_eq!(lock(&fixture.script)?.sent.len(), 1);

    api::archive_chat(&fixture.core, &session)?;
    reader.close()?;
    Ok(())
}

#[test]
fn a_stale_approval_and_an_attachment_leave_the_plan_waiting() -> TestResult {
    let fixture = Fixture::new(SMALL)?;
    let session = auto_chat(&fixture)?;
    api::submit_input(&fixture.core, session.clone(), "Build invoice export".into())?;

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

    assert_eq!(
        run_state(&fixture, &session)?,
        Some(AutoRunState::AwaitingPlanApproval)
    );
    assert!(lock(&fixture.script)?.asked.is_empty());
    assert!(lock(&fixture.reader)?.is_none());
    Ok(())
}
