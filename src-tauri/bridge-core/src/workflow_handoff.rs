//! Handing a workflow to Claude Code's own scheduler.
//!
//! A person may prefer Claude Code's scheduler to run a workflow instead of
//! Bridge's. Bridge stays the place the workflow is written, shown and edited;
//! it writes Claude Code's own `scheduled_tasks.json` through
//! [`crate::automations`] and holds no vendor token.
//!
//! That file is the local scheduler, not the vendor's cloud one: its tasks fire
//! only while Claude Code is running on this Mac, and Claude Code expires a
//! recurring task some weeks after it was created.
//!
//! The rule that must not bend: two schedulers never run the same occasion.
//! A `workflow_handoffs` row is what the trigger engine reads to stay out of
//! the way. It is written, already naming the native task's id, before that
//! task exists, and removed only after the task is gone. A crash anywhere in
//! between misses a run rather than doubling one, and never leaves a native
//! task Bridge cannot name.
//!
//! What may be handed off is decided by [`refusal`], which fails closed. A
//! native task carries a prompt and a cron and nothing else: no working
//! directory, no model, no connector allowlist. So a workflow whose grants or
//! write approvals Bridge had to issue is refused by name, the way
//! `workflows::connector_step_allowed` refuses an adapter that cannot enforce
//! exact tool identities.

use bridge_protocol::messages as wire;
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use uuid::Uuid;

use crate::automations;
use crate::workflow_trigger::stamp;
use crate::workflows;
use crate::BridgeError;

/// The only provider Bridge can create a native task for today. Codex's store
/// has no create path (`automations::save`), so a Codex hand-off has nowhere
/// to land.
const PROVIDER: &str = "claude";

const NOT_SCHEDULED: &str = "only a workflow on a schedule can be handed off";

/// A workflow Bridge has stopped scheduling because a native task runs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handoff {
    pub workflow_id: String,
    /// The revision whose prompt and cron were handed over.
    pub revision_id: String,
    /// Chosen before the native task is written, so it is always known.
    pub native_task_id: String,
    pub cron: String,
    pub timezone: String,
    pub created_at: String,
}

pub fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS workflow_handoffs (
            workflow_id TEXT PRIMARY KEY REFERENCES workflows(id) ON DELETE CASCADE,
            provider TEXT NOT NULL CHECK (provider IN ('claude')),
            revision_id TEXT NOT NULL,
            native_task_id TEXT NOT NULL,
            cron TEXT NOT NULL,
            timezone TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

fn schedule_of(definition: &wire::WorkflowDefinition) -> Option<(&str, &str)> {
    match &definition.trigger {
        wire::WorkflowTrigger::Schedule { cron, timezone } => Some((cron, timezone)),
        wire::WorkflowTrigger::Manual | wire::WorkflowTrigger::Event { .. } => None,
    }
}

/// Why this workflow cannot be handed to Claude Code's scheduler, or `None`
/// when it can. `machine_timezone` is this Mac's zone, the only one a native
/// task is read in. Every condition is checked in one order, so a workflow that
/// fails several is always refused for the same reason.
pub fn refusal(workflow: &wire::Workflow, machine_timezone: &str) -> Option<String> {
    if !workflow.enabled {
        return Some("it is turned off".into());
    }
    if !workflow.approved || workflow.approved_by_me == Some(false) {
        return Some("it waits for approval".into());
    }
    if workflow.owner.is_some() {
        return Some("it is shared, and a hand-off is personal".into());
    }
    let definition = &workflow.definition;
    let Some((_, timezone)) = schedule_of(definition) else {
        return Some(NOT_SCHEDULED.into());
    };
    if timezone.trim() != machine_timezone.trim() {
        return Some(format!(
            "Claude Code reads a schedule in this Mac's timezone, {machine_timezone}, and this one runs in {timezone}"
        ));
    }
    let [step] = definition.steps.as_slice() else {
        return Some(format!(
            "a native task runs one prompt, and this workflow has {} steps",
            definition.steps.len()
        ));
    };
    if step.harness.as_str() != PROVIDER {
        return Some(format!(
            "only Claude Code has a schedule Bridge can write, and this workflow runs on {}",
            step.harness.as_str()
        ));
    }
    if step.action.is_some() {
        return Some("a step Bridge performs itself has no prompt to hand over".into());
    }
    if step.instructions.trim().is_empty() {
        return Some("its step has no prompt to hand over".into());
    }
    if definition.project_id.is_some() {
        return Some("a native task has no project to run in".into());
    }
    if definition.files != wire::WorkflowFiles::None
        || step.files.is_some_and(|files| files != wire::WorkflowFiles::None)
    {
        return Some("a native task has no worktree to work in".into());
    }
    if !definition.grants.is_empty()
        || step.servers.as_ref().is_some_and(|servers| !servers.is_empty())
    {
        return Some("a native task carries no connector grants, so Claude Code could not hold to them".into());
    }
    if !definition.always_allow.is_empty()
        || workflow.my_always_allow.as_ref().is_some_and(|tools| !tools.is_empty())
    {
        return Some("a native task carries no write approvals, so Claude Code could not hold to them".into());
    }
    None
}

/// What the native task says. Everything else about a workflow (its model,
/// its budget, who to notify) stays with Bridge.
fn native_prompt(definition: &wire::WorkflowDefinition) -> String {
    let instructions = definition.steps.first().map(|step| step.instructions.trim()).unwrap_or_default();
    let expected = definition.expected_result.trim();
    if expected.is_empty() {
        return instructions.to_string();
    }
    format!("{instructions}\n\nWhat a good result looks like: {expected}")
}

pub fn get(db: &Connection, workflow_id: &str) -> Result<Option<Handoff>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT workflow_id, revision_id, native_task_id, cron, timezone, created_at
             FROM workflow_handoffs WHERE workflow_id=?1",
            params![workflow_id],
            |row| {
                Ok(Handoff {
                    workflow_id: row.get(0)?,
                    revision_id: row.get(1)?,
                    native_task_id: row.get(2)?,
                    cron: row.get(3)?,
                    timezone: row.get(4)?,
                    created_at: row.get(5)?,
                })
            },
        )
        .optional()?)
}

/// Is another scheduler running this workflow? The trigger engine asks before
/// it claims anything.
pub fn handed_off(db: &Connection, workflow_id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflow_handoffs WHERE workflow_id=?1)",
        params![workflow_id],
        |row| row.get(0),
    )?)
}

/// Hand the workflow to Claude Code's scheduler. The row goes in first, so
/// from this instant Bridge claims nothing for it; the native task follows,
/// under the id the row already holds. Asking again keeps that id and brings
/// the task to the workflow's current revision, which also completes a
/// hand-off a crash cut short.
pub fn hand_off(
    db: &Connection,
    home: &std::path::Path,
    workflow_id: &str,
    machine_timezone: &str,
    now: DateTime<Utc>,
) -> Result<Handoff, BridgeError> {
    let workflow = workflows::require(db, workflow_id)?;
    let refused = |reason: String| {
        BridgeError::Invalid(format!("{} cannot be handed to Claude Code: {reason}", workflow.definition.name))
    };
    if let Some(reason) = refusal(&workflow, machine_timezone) {
        return Err(refused(reason));
    }
    let (cron, timezone) = schedule_of(&workflow.definition).ok_or_else(|| refused(NOT_SCHEDULED.into()))?;
    let prompt = native_prompt(&workflow.definition);

    let existing = get(db, workflow_id)?;
    let task_id = existing.as_ref().map_or_else(|| Uuid::new_v4().to_string(), |handoff| handoff.native_task_id.clone());
    if existing.is_none() {
        db.execute(
            "INSERT INTO workflow_handoffs(workflow_id,provider,revision_id,native_task_id,cron,timezone,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?7)",
            params![workflow_id, PROVIDER, workflow.revision_id, task_id, cron, timezone, stamp(now)],
        )?;
    }
    if let Err(error) = automations::put_claude_task(home, &task_id, &prompt, cron) {
        // A first hand-off wrote no task, so Bridge schedules on. A repeated
        // one may still have its earlier task live, so its row stays.
        if existing.is_none() {
            db.execute("DELETE FROM workflow_handoffs WHERE workflow_id=?1", params![workflow_id])?;
        }
        return Err(error);
    }
    if existing.is_some() {
        db.execute(
            "UPDATE workflow_handoffs SET revision_id=?2, cron=?3, timezone=?4, updated_at=?5 WHERE workflow_id=?1",
            params![workflow_id, workflow.revision_id, cron, timezone, stamp(now)],
        )?;
    }
    get(db, workflow_id)?
        .ok_or_else(|| BridgeError::Invalid(format!("workflow {workflow_id} is no longer handed off")))
}

/// Take the workflow back: delete the native task, then the row, then move the
/// workflow's `updated_at` so Bridge starts scheduling from now instead of
/// catching up the slots the native scheduler already ran. `false` means it
/// was not handed off in the first place.
pub fn take_back(
    db: &Connection,
    home: &std::path::Path,
    workflow_id: &str,
    now: DateTime<Utc>,
) -> Result<bool, BridgeError> {
    let Some(handoff) = get(db, workflow_id)? else {
        return Ok(false);
    };
    // A task somebody deleted by hand is already taken back. An unreadable
    // file is not an answer, and leaves the row where it is.
    automations::delete_claude_task_if_present(home, &handoff.native_task_id)?;
    let transaction = db.unchecked_transaction()?;
    transaction.execute("DELETE FROM workflow_handoffs WHERE workflow_id=?1", params![workflow_id])?;
    // Matches the `workflows` table's RFC 3339 format so timestamp comparisons stay consistent.
    transaction.execute("UPDATE workflows SET updated_at=?2 WHERE id=?1", params![workflow_id, now.to_rfc3339()])?;
    transaction.commit()?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflows::test_support;

    const ZONE: &str = "Europe/London";

    fn at(text: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc)
    }

    fn db() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let connection = crate::store::open(&dir.path().join("bridge.db")).unwrap();
        (dir, connection)
    }

    /// A workflow a hand-off accepts: on, approved, personal, one Claude step
    /// on a schedule in this machine's zone, no project and no grants.
    fn handable() -> wire::WorkflowDefinition {
        let mut definition = test_support::definition();
        definition.trigger = wire::WorkflowTrigger::Schedule { cron: "0 9 * * *".into(), timezone: ZONE.into() };
        definition.grants.clear();
        definition.expected_result = "Five lines or fewer.".into();
        definition
    }

    fn workflow(definition: wire::WorkflowDefinition) -> wire::Workflow {
        wire::Workflow {
            id: "w1".into(),
            enabled: true,
            disabled_reason: None,
            revision_id: "r1".into(),
            revision: 1,
            approved: true,
            approved_at: Some("2026-12-01T00:00:00Z".into()),
            definition,
            created_at: "2026-12-01T00:00:00Z".into(),
            updated_at: "2026-12-01T00:00:00Z".into(),
            repo_file_path: None,
            repo_file_error: None,
            approved_by_me: Some(true),
            my_always_allow: None,
            owner: None,
            read_only: None,
        }
    }

    fn tasks(home: &std::path::Path) -> Vec<serde_json::Value> {
        let path = home.join(".claude").join("scheduled_tasks.json");
        let text = std::fs::read_to_string(path).unwrap();
        serde_json::from_str::<serde_json::Value>(&text).unwrap()["tasks"].as_array().unwrap().clone()
    }

    #[test]
    fn a_plain_scheduled_claude_workflow_is_accepted() {
        assert_eq!(refusal(&workflow(handable()), ZONE), None);
    }

    #[test]
    fn every_refusal_names_the_first_thing_wrong() {
        let shared = |mut workflow: wire::Workflow| {
            workflow.owner = Some(wire::WorkflowOwner { id: "team-1".into(), kind: "team".into(), name: "Platform".into() });
            workflow
        };
        let on_definition = |mutate: fn(&mut wire::WorkflowDefinition)| {
            let mut definition = handable();
            mutate(&mut definition);
            workflow(definition)
        };
        let cases: Vec<(wire::Workflow, &str)> = vec![
            ({ let mut w = workflow(handable()); w.enabled = false; w }, "turned off"),
            ({ let mut w = workflow(handable()); w.approved = false; w }, "waits for approval"),
            ({ let mut w = workflow(handable()); w.approved_by_me = Some(false); w }, "waits for approval"),
            (shared(workflow(handable())), "a hand-off is personal"),
            (on_definition(|d| d.trigger = wire::WorkflowTrigger::Manual), "only a workflow on a schedule"),
            (
                on_definition(|d| d.trigger = wire::WorkflowTrigger::Schedule { cron: "0 9 * * *".into(), timezone: "Asia/Kolkata".into() }),
                "and this one runs in Asia/Kolkata",
            ),
            (
                on_definition(|d| {
                    let step = d.steps[0].clone();
                    d.steps.push(step);
                }),
                "this workflow has 2 steps",
            ),
            (on_definition(|d| d.steps[0].harness = wire::HarnessId::parse("codex").unwrap()), "this workflow runs on codex"),
            (
                on_definition(|d| {
                    d.steps[0].instructions = String::new();
                    d.steps[0].action = Some(wire::WorkflowStepAction::OrgInsight { org_id: "org-1".into(), scope: wire::OrgInsightScope::Org });
                }),
                "no prompt to hand over",
            ),
            (on_definition(|d| d.steps[0].instructions = "   ".into()), "no prompt to hand over"),
            (on_definition(|d| d.project_id = Some("project-1".into())), "no project to run in"),
            (on_definition(|d| d.files = wire::WorkflowFiles::Worktree), "no worktree to work in"),
            (on_definition(|d| d.steps[0].files = Some(wire::WorkflowFiles::Worktree)), "no worktree to work in"),
            (
                on_definition(|d| {
                    d.grants = vec![wire::WorkflowGrant { server: "claude_ai_Slack".into(), read: true, write: wire::WorkflowWriteAccess::Never }]
                }),
                "no connector grants",
            ),
            (on_definition(|d| d.steps[0].servers = Some(vec!["claude_ai_Slack".into()])), "no connector grants"),
            (on_definition(|d| d.always_allow = vec!["mcp__claude_ai_Gmail__send_email".into()]), "no write approvals"),
            (
                {
                    let mut w = workflow(handable());
                    w.my_always_allow = Some(vec!["mcp__claude_ai_Gmail__send_email".into()]);
                    w
                },
                "no write approvals",
            ),
        ];
        for (workflow, expected) in cases {
            let reason = refusal(&workflow, ZONE).unwrap_or_else(|| panic!("expected a refusal naming `{expected}`"));
            assert!(reason.contains(expected), "`{reason}` does not name `{expected}`");
        }
    }

    #[test]
    fn handing_off_writes_one_native_task_and_bridge_stops_claiming() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        let now = at("2026-12-01T10:00:00Z");

        let handoff = hand_off(&db, home.path(), &saved.id, ZONE, now).unwrap();
        assert!(handed_off(&db, &saved.id).unwrap());
        assert_eq!(handoff.cron, "0 9 * * *");
        assert_eq!(handoff.timezone, ZONE);
        assert_eq!(handoff.revision_id, saved.revision_id);

        let written = tasks(home.path());
        assert_eq!(written.len(), 1);
        assert_eq!(written[0]["id"].as_str(), Some(handoff.native_task_id.as_str()));
        assert_eq!(written[0]["cron"].as_str(), Some("0 9 * * *"));
        let prompt = written[0]["prompt"].as_str().unwrap();
        assert!(prompt.starts_with("Summarise my Slack mentions."), "{prompt}");
        assert!(prompt.contains("What a good result looks like: Five lines or fewer."), "{prompt}");

        // Asking again is the same hand-off, not a second task.
        let again = hand_off(&db, home.path(), &saved.id, ZONE, now).unwrap();
        assert_eq!(again, handoff);
        assert_eq!(tasks(home.path()).len(), 1);
    }

    #[test]
    fn a_refused_workflow_is_never_written_anywhere() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let mut definition = handable();
        definition.grants = vec![wire::WorkflowGrant { server: "claude_ai_Slack".into(), read: true, write: wire::WorkflowWriteAccess::Never }];
        let saved = test_support::save_approved(&db, dir.path(), &definition);

        let error = hand_off(&db, home.path(), &saved.id, ZONE, at("2026-12-01T10:00:00Z")).unwrap_err();
        assert!(error.to_string().contains("no connector grants"), "{error}");
        assert!(!handed_off(&db, &saved.id).unwrap());
        assert!(!home.path().join(".claude").join("scheduled_tasks.json").exists());
    }

    #[test]
    fn a_workflow_with_a_stored_always_allow_grant_is_refused() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        db.execute(
            "INSERT INTO workflow_grants(workflow_id,person_id,tool_identity,granted_at) VALUES(?1,?2,?3,?4)",
            params![saved.id, workflows::LOCAL_PERSON, "mcp__claude_ai_Gmail__send_email", "2026-12-01T00:00:00Z"],
        )
        .unwrap();

        let error = hand_off(&db, home.path(), &saved.id, ZONE, at("2026-12-01T10:00:00Z")).unwrap_err();
        assert!(error.to_string().contains("no write approvals"), "{error}");
        assert!(!handed_off(&db, &saved.id).unwrap());
        assert!(!home.path().join(".claude").join("scheduled_tasks.json").exists());
    }

    #[test]
    fn a_failed_native_write_leaves_bridge_scheduling() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        // Claude Code's folder is a file, so no task file can be written.
        std::fs::write(home.path().join(".claude"), b"not a folder").unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());

        assert!(hand_off(&db, home.path(), &saved.id, ZONE, at("2026-12-01T10:00:00Z")).is_err());
        assert!(!handed_off(&db, &saved.id).unwrap(), "the row goes back when the task cannot be written");
    }

    #[test]
    fn a_crash_before_the_native_task_is_repaired_by_handing_off_again() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        let now = at("2026-12-01T10:00:00Z");
        let first = hand_off(&db, home.path(), &saved.id, ZONE, now).unwrap();
        // The crash window: the row committed, the task file never written.
        std::fs::remove_file(home.path().join(".claude").join("scheduled_tasks.json")).unwrap();

        assert_eq!(hand_off(&db, home.path(), &saved.id, ZONE, now).unwrap(), first);
        let written = tasks(home.path());
        assert_eq!(written.len(), 1);
        assert_eq!(written[0]["id"].as_str(), Some(first.native_task_id.as_str()));
    }

    #[test]
    fn handing_off_again_after_an_edit_updates_the_same_task() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        let now = at("2026-12-01T10:00:00Z");
        let first = hand_off(&db, home.path(), &saved.id, ZONE, now).unwrap();

        let mut updated = handable();
        updated.trigger = wire::WorkflowTrigger::Schedule { cron: "30 10 * * *".into(), timezone: ZONE.into() };
        let edited = workflows::save(&db, dir.path(), Some(&saved.id), &updated, workflows::CreatedBy::User).unwrap().workflow;
        assert!(edited.approved, "a schedule change does not widen grants");

        let again = hand_off(&db, home.path(), &saved.id, ZONE, now).unwrap();
        assert_eq!(again.native_task_id, first.native_task_id);
        assert_eq!((again.revision_id.as_str(), again.cron.as_str()), (edited.revision_id.as_str(), "30 10 * * *"));
        let written = tasks(home.path());
        assert_eq!(written.len(), 1);
        assert_eq!(written[0]["cron"].as_str(), Some("30 10 * * *"));
    }

    #[test]
    fn a_failed_repeat_keeps_the_row_its_earlier_task_still_needs() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        let now = at("2026-12-01T10:00:00Z");
        let first = hand_off(&db, home.path(), &saved.id, ZONE, now).unwrap();
        std::fs::write(home.path().join(".claude").join("scheduled_tasks.json"), b"{ not json").unwrap();

        assert!(hand_off(&db, home.path(), &saved.id, ZONE, now).is_err());
        assert_eq!(get(&db, &saved.id).unwrap(), Some(first));
    }

    #[test]
    fn taking_back_deletes_the_task_and_moves_the_anchor() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        hand_off(&db, home.path(), &saved.id, ZONE, at("2026-12-01T10:00:00Z")).unwrap();

        let back = at("2026-12-05T08:30:00Z");
        assert!(take_back(&db, home.path(), &saved.id, back).unwrap());
        assert!(!handed_off(&db, &saved.id).unwrap());
        assert!(tasks(home.path()).is_empty());
        assert_eq!(workflows::require(&db, &saved.id).unwrap().updated_at, back.to_rfc3339());
    }

    #[test]
    fn a_task_deleted_by_hand_still_takes_back() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        hand_off(&db, home.path(), &saved.id, ZONE, at("2026-12-01T10:00:00Z")).unwrap();
        std::fs::write(home.path().join(".claude").join("scheduled_tasks.json"), br#"{"tasks":[]}"#).unwrap();

        assert!(take_back(&db, home.path(), &saved.id, at("2026-12-05T08:30:00Z")).unwrap());
        assert!(!handed_off(&db, &saved.id).unwrap());
    }

    #[test]
    fn a_missing_task_file_still_takes_back_without_creating_one() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        hand_off(&db, home.path(), &saved.id, ZONE, at("2026-12-01T10:00:00Z")).unwrap();
        let path = home.path().join(".claude").join("scheduled_tasks.json");
        std::fs::remove_file(&path).unwrap();

        assert!(take_back(&db, home.path(), &saved.id, at("2026-12-05T08:30:00Z")).unwrap());
        assert!(!handed_off(&db, &saved.id).unwrap());
        assert!(!path.exists());
    }

    #[test]
    fn deleting_a_workflow_cascades_its_hand_off_row() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        hand_off(&db, home.path(), &saved.id, ZONE, at("2026-12-01T10:00:00Z")).unwrap();

        workflows::delete(&db, dir.path(), &saved.id).unwrap();
        assert!(!handed_off(&db, &saved.id).unwrap());
    }

    #[test]
    fn an_unreadable_task_file_keeps_the_hand_off() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        hand_off(&db, home.path(), &saved.id, ZONE, at("2026-12-01T10:00:00Z")).unwrap();
        std::fs::write(home.path().join(".claude").join("scheduled_tasks.json"), b"{ not json").unwrap();

        let error = take_back(&db, home.path(), &saved.id, at("2026-12-05T08:30:00Z")).unwrap_err();
        assert!(error.to_string().contains("unreadable"), "{error}");
        assert!(handed_off(&db, &saved.id).unwrap(), "Bridge cannot tell whether the task is still live");
    }

    #[test]
    fn taking_back_what_was_never_handed_off_changes_nothing() {
        let (dir, db) = db();
        let home = tempfile::tempdir().unwrap();
        let saved = test_support::save_approved(&db, dir.path(), &handable());
        let before = workflows::require(&db, &saved.id).unwrap().updated_at;

        assert!(!take_back(&db, home.path(), &saved.id, at("2026-12-05T08:30:00Z")).unwrap());
        assert_eq!(workflows::require(&db, &saved.id).unwrap().updated_at, before);
    }

    #[test]
    fn the_hand_off_table_is_installed_and_installing_it_again_is_harmless() {
        let (_dir, db) = db();
        let exists: bool = db
            .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_handoffs')", [], |row| row.get(0))
            .unwrap();
        assert!(exists);
        let transaction = db.unchecked_transaction().unwrap();
        install_store(&transaction).unwrap();
        transaction.commit().unwrap();
    }
}
