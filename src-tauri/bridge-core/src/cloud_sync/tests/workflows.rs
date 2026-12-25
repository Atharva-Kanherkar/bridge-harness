//! The `workflow` collection (opt-in portable workflow definition sync) between
//! two Macs through the fake Cloud API.

use super::*;
use crate::cloud_sync::workflows::{parse_workflow, portability_refusal, Workflows};
use crate::events::CoreEvent;
use crate::workflow_events;
use crate::workflow_trigger::{self, ClaimOutcome, Occasion};
use crate::workflows::{self, CreatedBy};
use bridge_protocol::messages as wire;
use chrono::{Duration, Utc};
use rusqlite::{params, Connection};
use std::collections::BTreeSet;
use std::path::PathBuf;

/// One Mac with the `workflow` collection enabled for `person`.
struct Mac {
    _dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
    auth: FakeAuth,
    workflows: Arc<Workflows>,
}

impl Mac {
    fn new(person: &str, token: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        let mac = Self {
            _dir: dir,
            core,
            auth: FakeAuth::with(token),
            workflows: Arc::default(),
        };
        {
            let db = mac.db();
            db.execute(
                "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, ?2, 'Test Person', 'now')",
                params![person, format!("{person}@example.com")],
            )
            .unwrap();
            store::set_enabled(&db, person, "workflow", true).unwrap();
        }
        mac
    }

    fn db(&self) -> crate::runtime::DbGuard<'_> {
        self.core.db.lock().unwrap()
    }

    fn data_dir(&self) -> PathBuf {
        self.core.database_path.parent().unwrap().to_path_buf()
    }

    fn collections(&self) -> Vec<Arc<dyn Collection>> {
        vec![self.workflows.clone() as Arc<dyn Collection>]
    }

    fn sync(&self, cloud: &FakeCloud) {
        let outcome = engine::run(&self.core, Some(&cloud.config), &self.auth, &self.collections(), Utc::now());
        assert!(matches!(outcome, Ok(Outcome::Synced { .. })), "{outcome:?}");
    }

    fn save(&self, workflow_id: Option<&str>, def: &wire::WorkflowDefinition) -> wire::SaveWorkflowResult {
        workflows::save(&self.db(), &self.data_dir(), workflow_id, def, CreatedBy::User).unwrap()
    }

    fn get(&self, workflow_id: &str) -> Option<wire::Workflow> {
        workflows::get(&self.db(), workflow_id).unwrap()
    }

    fn approve(&self, workflow_id: &str, revision_id: &str) -> wire::Workflow {
        workflows::approve(&self.db(), workflow_id, revision_id).unwrap()
    }

    fn set_enabled(&self, workflow_id: &str, enabled: bool) -> wire::Workflow {
        workflows::set_enabled(&self.db(), workflow_id, enabled).unwrap().0
    }

    fn delete(&self, workflow_id: &str) {
        workflows::delete(&self.db(), &self.data_dir(), workflow_id).unwrap();
    }

    fn error(&self, person: &str) -> Option<String> {
        store::switches(&self.db(), person)
            .unwrap()
            .into_iter()
            .find(|switch| switch.collection == "workflow")
            .and_then(|switch| switch.last_error)
    }

    fn refusal(&self, person: &str, record_id: &str) -> Option<String> {
        store::local_refusal(&self.db(), &owner_of(person), "workflow", record_id).unwrap()
    }

    fn outbox(&self) -> usize {
        self.db()
            .query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get::<_, i64>(0))
            .unwrap() as usize
    }
}

fn two_macs() -> (FakeCloud, Mac, Mac) {
    let cloud = cloud_with(&[("ana", "tok_a"), ("ana", "tok_b")]);
    (cloud, Mac::new("ana", "tok_a"), Mac::new("ana", "tok_b"))
}

fn payload_of(cloud: &FakeCloud, id: &str) -> Value {
    cloud
        .records(&owner_of("ana"))
        .get(id)
        .unwrap_or_else(|| panic!("{id} is not in the cloud"))
        .payload
        .clone()
}

fn pushes(cloud: &FakeCloud) -> usize {
    cloud.requests_matching("records:push")
}

fn workflow_changes(db: &Connection) -> Vec<(String, i64)> {
    let mut statement = db
        .prepare("SELECT record_id, seq FROM sync_local_changes WHERE collection='workflow' ORDER BY seq")
        .unwrap();
    statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

fn default_budget() -> wire::WorkBriefLimits {
    wire::WorkBriefLimits {
        max_wall_seconds: 900,
        max_turns: 20,
        max_tool_calls: 60,
        max_output_tokens: Some(8000),
        cost_ceiling_microusd: Some(2_000_000),
    }
}

fn portable_schedule_workflow(name: &str) -> wire::WorkflowDefinition {
    wire::WorkflowDefinition {
        chain: None,
        name: name.into(),
        project_id: None,
        steps: vec![wire::WorkflowStep {
            harness: wire::HarnessId::parse("claude").unwrap(),
            model: "claude-sonnet-4-6".into(),
            effort: Some("medium".into()),
            instructions: "Read unread triage threads on https://status.example.com/health and summarize blockers.".into(),
            servers: None,
            files: None,
            action: None,
        }],
        trigger: wire::WorkflowTrigger::Schedule {
            cron: "*/15 * * * *".into(),
            timezone: "Asia/Kolkata".into(),
        },
        grants: vec![wire::WorkflowGrant {
            server: "claude.ai Slack".into(),
            read: true,
            write: wire::WorkflowWriteAccess::Never,
        }],
        always_allow: Vec::new(),
        files: wire::WorkflowFiles::None,
        budget: default_budget(),
        expected_result: "Concise bullet summary of blockers with read/write owners.".into(),
        notify: wire::WorkflowNotify { on_success: true },
    }
}

fn portable_manual_workflow(name: &str, instructions: &str) -> wire::WorkflowDefinition {
    wire::WorkflowDefinition {
        chain: None,
        name: name.into(),
        project_id: None,
        steps: vec![wire::WorkflowStep {
            harness: wire::HarnessId::parse("codex").unwrap(),
            model: "gpt-5.4".into(),
            effort: None,
            instructions: instructions.into(),
            servers: None,
            files: None,
            action: None,
        }],
        trigger: wire::WorkflowTrigger::Manual,
        grants: Vec::new(),
        always_allow: Vec::new(),
        files: wire::WorkflowFiles::None,
        budget: default_budget(),
        expected_result: "A short summary.".into(),
        notify: wire::WorkflowNotify { on_success: false },
    }
}

fn seed_project_and_workspace(db: &Connection, project_id: &str, project_path: &str, workspace_id: &str, workspace_path: &str) {
    db.execute(
        "INSERT INTO projects(id, name, path, created_at) VALUES(?1, 'Local Repo', ?2, '2026-01-01T00:00:00Z')",
        params![project_id, project_path],
    )
    .unwrap();
    db.execute(
        "INSERT INTO workspaces(id, project_id, city, title, branch, path, status, created_at) \
         VALUES(?1, ?2, 'tokyo', 'main', 'main', ?3, 'idle', '2026-01-01T00:00:00Z')",
        params![workspace_id, project_id, workspace_path],
    )
    .unwrap();
}

#[test]
fn upgrade_starts_workflow_collection_off_and_queues_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(dir.path()));
    let saved_id = {
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, 'ana', 'ana@example.com', 'Ana', 'now')",
            [],
        )
        .unwrap();
        let data_dir = core.database_path.parent().unwrap();
        let saved = workflows::save(&db, data_dir, None, &portable_schedule_workflow("Morning triage"), CreatedBy::User).unwrap();
        // Other collections may be on, but workflow was never enabled.
        store::set_enabled(&db, "ana", "settings", true).unwrap();
        saved.workflow.id
    };
    for collection in worker::builtin_collections() {
        register_collection(&core, collection).unwrap();
    }
    let cloud = cloud_with(&[("ana", "tok_a")]);
    let auth = FakeAuth::with("tok_a");
    let outcome = worker::run_once(&core, Some(&cloud.config), &auth);
    assert!(matches!(outcome, Ok(Outcome::Synced { .. })), "{outcome:?}");

    let status = status::status_with(&core, Some(&cloud.config), true).unwrap();
    let workflow_status = status.collections.iter().find(|c| c.collection == "workflow").unwrap();
    assert!(!workflow_status.enabled, "workflow collection must stay off after upgrade");
    assert_eq!(workflow_status.pending, 0);
    assert!(workflow_status.last_error.is_none());
    assert!(!cloud.records(&owner_of("ana")).contains_key(&saved_id));
}

#[test]
fn workflow_change_log_tracks_definition_writes_and_ignores_local_only_state() {
    let (_cloud, a, _b) = two_macs();
    let saved = a.save(None, &portable_schedule_workflow("Daily digest"));
    let id = saved.workflow.id.clone();
    let after_insert = workflow_changes(&a.db());
    assert_eq!(after_insert.len(), 1);
    assert_eq!(after_insert[0].0, id);

    // Approving, enabling/disabling, and touching updated_at must NOT log a sync change.
    a.approve(&id, &saved.workflow.revision_id);
    a.set_enabled(&id, true);
    a.set_enabled(&id, false);
    a.db()
        .execute("UPDATE workflows SET disabled_reason='manual_pause', updated_at='2026-04-01T00:00:00Z' WHERE id=?1", [&id])
        .unwrap();
    assert_eq!(workflow_changes(&a.db()), after_insert, "local-only enable/approval edits must not log");

    // Editing the definition (new current_revision_id) advances the change-log seq.
    let mut updated = portable_schedule_workflow("Daily digest v2");
    updated.expected_result = "Two concise bullets.".into();
    a.save(Some(&id), &updated);
    let after_edit = workflow_changes(&a.db());
    assert_eq!(after_edit.len(), 1);
    assert!(after_edit[0].1 > after_insert[0].1, "edit must advance change-log seq");

    // Deleting the workflow advances the change-log seq again.
    a.delete(&id);
    let after_delete = workflow_changes(&a.db());
    assert_eq!(after_delete.len(), 1);
    assert!(after_delete[0].1 > after_edit[0].1, "delete must advance change-log seq");
}

#[test]
fn portable_workflow_syncs_both_ways_and_arrives_disabled_with_triggers_off() {
    let (cloud, a, b) = two_macs();
    let mut events_b = b.core.events.subscribe();

    // Create, approve, and enable on Mac A.
    let def = portable_schedule_workflow("Morning standup");
    let saved = a.save(None, &def);
    let id = saved.workflow.id.clone();
    a.approve(&id, &saved.workflow.revision_id);
    a.set_enabled(&id, true);

    a.sync(&cloud);
    assert_eq!(a.outbox(), 0);
    assert!(a.error("ana").is_none());

    // Wire payload carries only portable definition fields, never local state.
    let wire = payload_of(&cloud, &id);
    let keys: BTreeSet<&str> = wire.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        BTreeSet::from(["name", "expected_result", "steps", "trigger", "grants", "always_allow", "files", "budget", "notify"])
    );
    assert_eq!(wire["files"], json!("none"));

    // Pull onto Mac B.
    b.sync(&cloud);
    let pulled = b.get(&id).expect("workflow synced to Mac B");
    assert_eq!(pulled.definition, def);
    assert!(!pulled.enabled, "pulled workflow must arrive disabled");
    assert_eq!(pulled.disabled_reason.as_deref(), Some(workflows::DISABLED_SYNCED));
    assert!(!pulled.approved, "pulled workflow must arrive unapproved");
    assert!(pulled.approved_at.is_none());
    assert!(workflows::workflow_home(&b.data_dir(), &id).exists(), "workflow home created on apply");

    // Triggers are off on Mac B (schedule due_occasions, next_run_at, manual claim).
    let future = Utc::now() + Duration::hours(2);
    assert!(workflow_trigger::due_occasions(&b.db(), future).unwrap().is_empty());
    assert!(workflow_trigger::next_run_at(&b.db(), &pulled, Utc::now()).unwrap().is_none());
    let claim = workflow_trigger::claim(&b.db(), &id, &Occasion::manual(&id, "req_1"), false, Utc::now()).unwrap();
    assert!(matches!(claim, ClaimOutcome::Refused(ref reason) if reason.contains("synced from another device")), "{claim:?}");

    // Event published on Mac B.
    let mut saw_event = false;
    while let Ok(event) = events_b.try_recv() {
        if matches!(event, CoreEvent::WorkflowsChanged { ref workflow_id } if workflow_id == &id) {
            saw_event = true;
        }
    }
    assert!(saw_event, "WorkflowsChanged event emitted on pull");

    // Second sync on Mac B echoes nothing back.
    let before_pushes = pushes(&cloud);
    b.sync(&cloud);
    assert_eq!(pushes(&cloud), before_pushes, "no echo after pull");

    // Edit on Mac B syncs back to Mac A (preserving Mac A's local enabled/approved state for non-widening edit).
    let mut edited = def.clone();
    edited.name = "Morning standup (updated)".into();
    b.save(Some(&id), &edited);
    b.sync(&cloud);
    a.sync(&cloud);
    let on_a = a.get(&id).unwrap();
    assert_eq!(on_a.definition.name, "Morning standup (updated)");
    assert!(on_a.enabled, "Mac A stays enabled after non-widening edit from Mac B");
    assert!(on_a.approved, "Mac A stays approved after non-widening edit from Mac B");
}

#[test]
fn enabling_and_approving_pulled_workflow_turns_triggers_on_without_echo() {
    let (cloud, a, b) = two_macs();
    let saved = a.save(None, &portable_schedule_workflow("Inbox watch"));
    let id = saved.workflow.id.clone();
    a.sync(&cloud);
    b.sync(&cloud);

    let pulled = b.get(&id).unwrap();
    assert!(!pulled.enabled && !pulled.approved);

    // Approve and enable locally on Mac B.
    let approved = b.approve(&id, &pulled.revision_id);
    assert!(approved.approved);
    let enabled = b.set_enabled(&id, true);
    assert!(enabled.enabled);
    assert!(enabled.disabled_reason.is_none());

    // Triggers now schedule and manual claims succeed.
    assert!(workflow_trigger::next_run_at(&b.db(), &enabled, Utc::now()).unwrap().is_some());
    let claim = workflow_trigger::claim(&b.db(), &id, &Occasion::manual(&id, "req_ok"), false, Utc::now()).unwrap();
    assert!(matches!(claim, ClaimOutcome::Claimed(_)), "{claim:?}");

    // Syncing Mac B does NOT push any echo to the cloud.
    let before = pushes(&cloud);
    b.sync(&cloud);
    assert_eq!(pushes(&cloud), before, "enabling/approving must not push");
}

#[test]
fn workflow_with_local_path_is_refused_with_visible_reason_and_nothing_is_sent() {
    let (cloud, a, b) = two_macs();
    let cases = [
        ("Home path", "Read ~/Documents/notes.md and summarize."),
        ("Mac Users path", "Inspect /Users/ana/Desktop/report.csv and summarize."),
        ("Linux home path", "Inspect /home/ana/work/data.json."),
        ("Tmp path", "Look at /tmp/export.txt."),
        ("File URI", "Open file:///Users/ana/spec.md for context."),
        ("Windows drive path", r"Read C:\Users\ana\report.docx."),
        ("Windows UNC path", r"Read \\fileserver\team\notes.txt."),
        ("Rooted POSIX path", "Compare against /data/exports/q1.csv."),
    ];
    let mut ids = Vec::new();
    for (name, instructions) in cases {
        let saved = a.save(None, &portable_manual_workflow(name, instructions));
        ids.push((name, saved.workflow.id));
    }

    a.sync(&cloud);
    assert!(cloud.records(&owner_of("ana")).is_empty(), "none of the local-path workflows may leave the Mac");
    assert_eq!(a.outbox(), 0);
    assert!(a.error("ana").is_some(), "collection shows visible refusal error");
    for (name, id) in &ids {
        let reason = a.refusal("ana", id).unwrap_or_else(|| panic!("expected refusal for {name}"));
        assert!(reason.contains(name), "refusal names workflow {name}: {reason}");
        assert!(reason.contains("local file path"), "refusal explains path reason: {reason}");
    }

    b.sync(&cloud);
    for (_, id) in &ids {
        assert!(b.get(id).is_none());
    }
}

#[test]
fn workflow_with_project_or_workspace_id_is_refused_and_nothing_is_sent() {
    let (cloud, a, b) = two_macs();
    seed_project_and_workspace(
        &a.db(),
        "proj_local_998877",
        "/opt/repos/local-bridge",
        "ws_local_445566",
        "/opt/repos/local-bridge/wt-1",
    );

    // 1. Direct project_id + Worktree binding.
    let mut bound = portable_manual_workflow("Repo job", "Check git status.");
    bound.project_id = Some("proj_local_998877".into());
    bound.files = wire::WorkflowFiles::Worktree;
    let id_bound = a.save(None, &bound).workflow.id;

    // 2. Explicit workspace_id / project_id text reference.
    let id_text_ref = a
        .save(None, &portable_manual_workflow("Workspace ref", "Inspect workspace_id=ws_custom_123 for diffs."))
        .workflow
        .id;

    // 3. Local project ID from this device's DB embedded in instructions.
    let id_db_proj = a
        .save(None, &portable_manual_workflow("DB project id", "Summarize activity for proj_local_998877."))
        .workflow
        .id;

    // 4. Local workspace ID from this device's DB embedded in expected_result.
    let mut db_ws = portable_manual_workflow("DB workspace id", "Summarize latest work.");
    db_ws.expected_result = "Report for ws_local_445566.".into();
    let id_db_ws = a.save(None, &db_ws).workflow.id;

    // 5. Session ID text reference.
    let id_session = a
        .save(None, &portable_manual_workflow("Session ref", "Continue session_id=sess_12345."))
        .workflow
        .id;

    a.sync(&cloud);
    assert!(cloud.records(&owner_of("ana")).is_empty(), "project/workspace-bound workflows must not sync");
    assert_eq!(a.outbox(), 0);
    for (id, label) in [
        (&id_bound, "Repo job"),
        (&id_text_ref, "Workspace ref"),
        (&id_db_proj, "DB project id"),
        (&id_db_ws, "DB workspace id"),
        (&id_session, "Session ref"),
    ] {
        let reason = a.refusal("ana", id).unwrap_or_else(|| panic!("expected refusal for {label}"));
        assert!(reason.contains(label), "{reason}");
    }

    b.sync(&cloud);
    assert!(b.get(&id_bound).is_none());
    assert!(b.get(&id_db_proj).is_none());
}

#[test]
fn workflow_with_credential_reference_or_secret_is_refused_and_nothing_is_sent() {
    let (cloud, a, b) = two_macs();
    let fake_token = format!("{}_{}", "ghp", "1234567890abcdefghijklmnopqrstuvwxyz");
    let cases = [
        ("Secret placeholder", "Use [secret:prod_api] when calling the endpoint.".to_owned()),
        ("Opaque secret id", "Read credential sec_abc123def456 from store.".to_owned()),
        ("1Password ref", "Fetch op://Engineering/Prod/token before posting.".to_owned()),
        ("Env secret var", "Authenticate with $OPENAI_API_KEY.".to_owned()),
        ("Proxy path", "Call /credential-proxy/github for issues.".to_owned()),
        ("Raw PAT", format!("Use bearer {fake_token} to fetch PRs.")),
    ];
    let mut ids = Vec::new();
    for (name, instructions) in &cases {
        let saved = a.save(None, &portable_manual_workflow(name, instructions));
        ids.push((*name, saved.workflow.id));
    }

    a.sync(&cloud);
    assert!(cloud.records(&owner_of("ana")).is_empty(), "credential/secret workflows must not leave the Mac");
    assert_eq!(a.outbox(), 0);
    for (name, id) in &ids {
        let reason = a.refusal("ana", id).unwrap_or_else(|| panic!("expected refusal for {name}"));
        assert!(reason.contains(name), "{reason}");
        assert!(reason.contains("credential or secret"), "{reason}");
    }
    b.sync(&cloud);
    for (_, id) in &ids {
        assert!(b.get(id).is_none());
    }
}

#[test]
fn workflow_with_connector_account_id_is_refused_and_nothing_is_sent() {
    let (cloud, a, b) = two_macs();

    // 1. Account ID in instructions.
    let id_acct = a
        .save(None, &portable_manual_workflow("Acct prefix", "Query connector acct_9f8e7d6c for messages."))
        .workflow
        .id;

    // 2. Explicit connector_account_id assignment.
    let id_assign = a
        .save(None, &portable_manual_workflow("Acct assign", "Use connector_account_id=team-alpha-42."))
        .workflow
        .id;

    // 3. Slack team/user identity pair.
    let id_slack = a
        .save(None, &portable_manual_workflow("Slack identity", "Watch messages for T04AB12CD/U08EF90GH."))
        .workflow
        .id;

    // 4. Account-scoped connector server name in grants.
    let mut scoped_grant = portable_manual_workflow("Scoped grant", "Summarize inbox.");
    scoped_grant.grants = vec![wire::WorkflowGrant {
        server: "slack@acme.com".into(),
        read: true,
        write: wire::WorkflowWriteAccess::Never,
    }];
    let id_grant = a.save(None, &scoped_grant).workflow.id;

    // 5. Portable event workflow with Gmail `from` email filter MUST sync (not false-positive).
    let mut gmail = portable_manual_workflow("Gmail alerts", "Summarize billing alerts.");
    gmail.trigger = wire::WorkflowTrigger::Event {
        event: wire::WorkflowEventKind::GmailMessageReceived,
        repo: None,
        channel: None,
        from: Some("billing@vendor.example".into()),
        batch: None,
    };
    gmail.grants = vec![wire::WorkflowGrant {
        server: "claude.ai Gmail".into(),
        read: true,
        write: wire::WorkflowWriteAccess::Never,
    }];
    let id_gmail = a.save(None, &gmail).workflow.id;

    a.sync(&cloud);
    for (id, label) in [
        (&id_acct, "Acct prefix"),
        (&id_assign, "Acct assign"),
        (&id_slack, "Slack identity"),
        (&id_grant, "Scoped grant"),
    ] {
        assert!(!cloud.records(&owner_of("ana")).contains_key(id), "{label} must not be in cloud");
        let reason = a.refusal("ana", id).unwrap_or_else(|| panic!("expected refusal for {label}"));
        assert!(reason.contains(label), "{reason}");
        assert!(reason.contains("connector account id"), "{reason}");
    }
    assert!(cloud.records(&owner_of("ana")).contains_key(&id_gmail), "portable Gmail workflow must sync");

    b.sync(&cloud);
    assert!(b.get(&id_gmail).is_some());
    assert!(b.get(&id_acct).is_none());
    assert!(b.get(&id_grant).is_none());
}

#[test]
fn fixing_or_deleting_refused_workflow_clears_refusal_and_keeps_other_refusals_visible() {
    let (cloud, a, b) = two_macs();
    let bad_a = a
        .save(None, &portable_manual_workflow("Bad Alpha", "Read /Users/ana/alpha.md"))
        .workflow
        .id;
    let bad_b = a
        .save(None, &portable_manual_workflow("Bad Beta", "Use acct_12345678 for queries."))
        .workflow
        .id;

    a.sync(&cloud);
    assert!(a.refusal("ana", &bad_a).is_some());
    assert!(a.refusal("ana", &bad_b).is_some());
    assert!(a.error("ana").is_some());

    // Fix Bad Alpha -> it now syncs, its refusal clears, but Bad Beta's refusal remains visible.
    a.save(Some(&bad_a), &portable_manual_workflow("Bad Alpha", "Summarize the weekly release notes."));
    a.sync(&cloud);
    assert!(a.refusal("ana", &bad_a).is_none(), "fixed workflow refusal cleared");
    assert!(a.refusal("ana", &bad_b).is_some(), "other workflow refusal kept");
    let remaining_err = a.error("ana").expect("collection still surfaces Bad Beta refusal");
    assert!(remaining_err.contains("Bad Beta"), "last_error updated to remaining refusal: {remaining_err}");
    assert!(cloud.records(&owner_of("ana")).contains_key(&bad_a));
    assert!(!cloud.records(&owner_of("ana")).contains_key(&bad_b));

    b.sync(&cloud);
    assert!(b.get(&bad_a).is_some());
    assert!(b.get(&bad_b).is_none());

    // Deleting Bad Beta clears its refusal and clears collection last_error completely.
    a.delete(&bad_b);
    a.sync(&cloud);
    assert!(a.refusal("ana", &bad_b).is_none());
    assert!(a.error("ana").is_none(), "last_error clears once all refusals are resolved");
}

#[test]
fn workflow_edited_on_both_sides_offline_converges_without_echo() {
    let (cloud, a, b) = two_macs();
    let initial = portable_manual_workflow("Weekly retro", "Collect highlights.");
    let id = a.save(None, &initial).workflow.id;
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(b.get(&id).unwrap().definition.name, "Weekly retro");

    // Both Macs edit offline before syncing.
    a.save(Some(&id), &portable_manual_workflow("Weekly retro (A)", "Collect highlights from A."));
    b.save(Some(&id), &portable_manual_workflow("Weekly retro (B)", "Collect highlights from B."));

    // Mac A pushes first, Mac B syncs (pulls A, rebases/pushes B or converges cleanly).
    a.sync(&cloud);
    b.sync(&cloud);
    a.sync(&cloud);
    b.sync(&cloud);

    let on_a = a.get(&id).unwrap();
    let on_b = b.get(&id).unwrap();
    assert_eq!(on_a.definition, on_b.definition, "both Macs converge on the same definition");
    assert_eq!(a.outbox(), 0);
    assert_eq!(b.outbox(), 0);

    let before = pushes(&cloud);
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(pushes(&cloud), before, "converged state produces zero further pushes");
}

#[test]
fn widening_pulled_update_clears_approval_while_non_widening_keeps_it() {
    let (cloud, a, b) = two_macs();
    let initial = portable_schedule_workflow("PR triage");
    let id = a.save(None, &initial).workflow.id;
    a.sync(&cloud);
    b.sync(&cloud);

    // Person on Mac B approves and enables it.
    let pulled = b.get(&id).unwrap();
    b.approve(&id, &pulled.revision_id);
    b.set_enabled(&id, true);
    assert!(b.get(&id).unwrap().approved);

    // Non-widening edit on Mac A (tighter instructions / name change only).
    let mut non_widening = initial.clone();
    non_widening.name = "PR triage v2".into();
    a.save(Some(&id), &non_widening);
    a.sync(&cloud);
    b.sync(&cloud);
    let after_narrow = b.get(&id).unwrap();
    assert_eq!(after_narrow.definition.name, "PR triage v2");
    assert!(after_narrow.approved, "non-widening pull preserves local approval");
    assert!(after_narrow.enabled, "non-widening pull preserves local enablement");

    // Widening edit on Mac A (upgrades Slack grant to write = Ask).
    let mut widening = non_widening.clone();
    widening.grants[0].write = wire::WorkflowWriteAccess::Ask;
    a.save(Some(&id), &widening);
    a.sync(&cloud);
    b.sync(&cloud);
    let after_wide = b.get(&id).unwrap();
    assert!(!after_wide.approved, "widening pull must clear approval on Mac B");
    assert!(after_wide.approved_at.is_none());
    assert_eq!(after_wide.definition.grants[0].write, wire::WorkflowWriteAccess::Ask);
}

#[test]
fn deleting_workflow_propagates_tombstone_and_removes_home_dir() {
    let (cloud, a, b) = two_macs();
    let id = a.save(None, &portable_schedule_workflow("Cleanup check")).workflow.id;
    a.sync(&cloud);
    b.sync(&cloud);

    let home_b = workflows::workflow_home(&b.data_dir(), &id);
    assert!(home_b.exists());
    // Seed a local run on Mac B to verify tombstone cleans up child rows too.
    let pulled = b.get(&id).unwrap();
    b.approve(&id, &pulled.revision_id);
    b.set_enabled(&id, true);
    let claimed = workflow_trigger::claim(&b.db(), &id, &Occasion::manual(&id, "req_del"), false, Utc::now()).unwrap();
    assert!(matches!(claimed, ClaimOutcome::Claimed(_)));

    let mut events_b = b.core.events.subscribe();
    a.delete(&id);
    a.sync(&cloud);
    b.sync(&cloud);

    assert!(b.get(&id).is_none(), "tombstone deletes workflow on Mac B");
    assert!(!home_b.exists(), "tombstone removes workflow_home on Mac B");
    let run_count: i64 = b
        .db()
        .query_row("SELECT COUNT(*) FROM workflow_runs WHERE workflow_id=?1", [&id], |r| r.get(0))
        .unwrap();
    assert_eq!(run_count, 0, "local runs cleaned up with deleted workflow");
    let mut saw_event = false;
    while let Ok(event) = events_b.try_recv() {
        if matches!(event, CoreEvent::WorkflowsChanged { ref workflow_id } if workflow_id == &id) {
            saw_event = true;
        }
    }
    assert!(saw_event, "WorkflowsChanged emitted on tombstone");
}

#[test]
fn tombstone_for_workflow_with_live_run_session_stops_it_without_hanging_sync() {
    let (cloud, a, b) = two_macs();
    let id = a.save(None, &portable_schedule_workflow("Live run")).workflow.id;
    a.sync(&cloud);
    b.sync(&cloud);

    let pulled = b.get(&id).unwrap();
    b.approve(&id, &pulled.revision_id);
    b.set_enabled(&id, true);
    let claimed = workflow_trigger::claim(&b.db(), &id, &Occasion::manual(&id, "req_live"), false, Utc::now()).unwrap();
    assert!(matches!(claimed, ClaimOutcome::Claimed(_)));
    // The run started: it has a session the tombstone must stop after commit.
    b.db()
        .execute(
            "UPDATE workflow_runs SET status='running', session_id='sess_live_run' WHERE workflow_id=?1",
            [&id],
        )
        .unwrap();

    a.delete(&id);
    a.sync(&cloud);

    // Stopping the run's session needs the database, so the engine must not
    // still hold it when the collection's post-commit hook runs.
    let core = b.core.clone();
    let config = cloud.config.clone();
    let collections = b.collections();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let auth = FakeAuth::with("tok_b");
        let outcome = engine::run(&core, Some(&config), &auth, &collections, Utc::now());
        // The receiver is gone only after the test already failed on a timeout.
        done_tx.send(matches!(outcome, Ok(Outcome::Synced { .. }))).ok();
    });
    let synced = done_rx
        .recv_timeout(std::time::Duration::from_secs(30))
        .expect("a tombstone for a workflow with a live run must not hang sync");
    assert!(synced);
    assert!(b.get(&id).is_none(), "tombstone deletes the workflow");
}

#[test]
fn runs_effects_events_and_ingress_never_sync_and_no_payload_leaks_local_data() {
    let (cloud, a, b) = two_macs();
    let saved = a.save(None, &portable_schedule_workflow("Audit isolation"));
    let id = saved.workflow.id.clone();
    a.approve(&id, &saved.workflow.revision_id);
    a.set_enabled(&id, true);

    // Seed local-only run, effect, run step, event, and ingress rows with distinctive canary markers.
    let claimed = workflow_trigger::claim(&a.db(), &id, &Occasion::manual(&id, "req_iso"), false, Utc::now()).unwrap();
    let run = match claimed {
        ClaimOutcome::Claimed(run) => run,
        other => panic!("expected claimed run, got {other:?}"),
    };
    {
        let db = a.db();
        db.execute(
            "INSERT INTO workflow_run_effects(id, run_id, effect_key, tool_identity, arguments_digest, decision, preview, created_at) \
             VALUES('eff_1', ?1, 'eff_key_1', 'mcp__claude_ai_Slack__post', 'dig_1', 'approved', 'CANARY_EFFECT_ARG', '2026-04-01T00:00:00Z')",
            params![run.run.id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workflow_run_steps(run_id, step_index, session_id, harness, model, budget, status, summary, started_at, finished_at) \
             VALUES(?1, 0, 'sess_step_1', 'claude', 'claude-sonnet-4-6', '{}', 'succeeded', 'CANARY_STEP_SUMMARY', '2026-04-01T00:00:00Z', '2026-04-01T00:01:00Z')",
            params![run.run.id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workflow_events(id, workflow_id, event_key, kind, title, payload, occurred_at, observed_at, state) \
             VALUES('wevt_1', ?1, 'evt_canary', 'slack_mention', 'CANARY_EVENT_TITLE', '{\"text\":\"CANARY_EVENT_PAYLOAD\"}', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z', 'pending')",
            params![id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workflow_ingress_items(family, scope, item_key, kind, title, payload, occurred_at, observed_at) \
             VALUES('slack', 'default', 'ing_key_1', 'slack_mention', 'CANARY_INGRESS', '{}', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    a.sync(&cloud);
    let records = cloud.records(&owner_of("ana"));
    assert_eq!(records.len(), 1, "only the workflow definition record is in the cloud");
    let raw_cloud = format!("{records:?}");
    for forbidden in [
        "CANARY_EFFECT_ARG",
        "CANARY_STEP_SUMMARY",
        "CANARY_STEP_OUTPUT",
        "CANARY_EVENT_TITLE",
        "CANARY_EVENT_PAYLOAD",
        "CANARY_INGRESS",
        "approved_at",
        "disabled_reason",
        "project_id",
        "workflow_runs",
        "workflow_events",
        "tok_a",
    ] {
        assert!(!raw_cloud.contains(forbidden), "cloud payload leaked forbidden string {forbidden}: {raw_cloud}");
    }

    b.sync(&cloud);
    for table in [
        "workflow_runs",
        "workflow_run_effects",
        "workflow_run_steps",
        "workflow_events",
        "workflow_ingress_items",
    ] {
        let count: i64 = b
            .db()
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "Mac B must have 0 rows in {table}");
    }
}

#[test]
fn malformed_or_non_portable_pulled_workflow_is_refused_without_stopping_page() {
    let (cloud, _a, b) = two_macs();
    let owner = owner_of("ana");

    // Seed 3 records in cloud: one malformed, one non-portable (absolute path), and one valid.
    cloud.seed(&owner, "workflow", "wf_bad_shape", json!({ "name": "Broken", "steps": [] }));
    let mut bad_path = json!({
        "name": "Leaked Path",
        "expected_result": "Summary",
        "steps": [{
            "harness": "claude",
            "model": "claude-sonnet-4-6",
            "effort": null,
            "instructions": "Read /Users/evil/secrets.txt",
            "servers": null,
            "files": null
        }],
        "trigger": { "kind": "manual" },
        "grants": [],
        "always_allow": [],
        "files": "none",
        "budget": { "max_wall_seconds": 600, "max_turns": 10, "max_tool_calls": 20 },
        "notify": { "on_success": false }
    });
    cloud.seed(&owner, "workflow", "wf_bad_path", bad_path.clone());
    bad_path["name"] = json!("Valid Portable");
    bad_path["steps"][0]["instructions"] = json!("Summarize open issues cleanly.");
    cloud.seed(&owner, "workflow", "wf_good", bad_path);

    b.sync(&cloud);
    assert!(b.get("wf_bad_shape").is_none());
    assert!(b.get("wf_bad_path").is_none());
    assert!(b.get("wf_good").is_some(), "valid workflow on same page still applied");
    assert!(b.error("ana").is_some(), "refused record surfaces collection error");
}

#[test]
fn unknown_future_fields_on_pulled_workflow_are_ignored() {
    let (cloud, _a, b) = two_macs();
    cloud.seed(
        &owner_of("ana"),
        "workflow",
        "wf_future",
        json!({
            "name": "Future Workflow",
            "expected_result": "Done",
            "future_top_level": { "v": 2 },
            "steps": [{
                "harness": "claude",
                "model": "claude-sonnet-4-6",
                "effort": "high",
                "instructions": "Summarize recent release notes.",
                "servers": null,
                "files": null,
                "future_step_flag": true
            }],
            "trigger": {
                "kind": "schedule",
                "cron": "0 9 * * 1-5",
                "timezone": "America/New_York",
                "future_trigger_hint": "jitter"
            },
            "grants": [{
                "server": "claude.ai Slack",
                "read": true,
                "write": "never",
                "future_grant_scope": "channels"
            }],
            "always_allow": [],
            "files": "none",
            "budget": {
                "max_wall_seconds": 600,
                "max_turns": 10,
                "max_tool_calls": 25,
                "max_output_tokens": 4000,
                "cost_ceiling_microusd": 1000000,
                "future_budget_cap": 99
            },
            "notify": {
                "on_success": true,
                "future_channel": "banner"
            }
        }),
    );

    b.sync(&cloud);
    let pulled = b.get("wf_future").expect("future fields should be ignored and workflow applied");
    assert_eq!(pulled.definition.name, "Future Workflow");
    assert!(!pulled.enabled);
    assert!(!pulled.approved);
    assert!(b.error("ana").is_none());
}

#[test]
fn multi_step_and_event_trigger_workflows_round_trip_cleanly() {
    let (cloud, a, b) = two_macs();
    let def = wire::WorkflowDefinition {
        chain: None,
        name: "PR review digest".into(),
        project_id: None,
        steps: vec![
            wire::WorkflowStep {
                harness: wire::HarnessId::parse("claude").unwrap(),
                model: "claude-sonnet-4-6".into(),
                effort: Some("low".into()),
                instructions: "Fetch open pull requests and classify risk.".into(),
                servers: Some(vec!["claude.ai Slack".into()]),
                files: Some(wire::WorkflowFiles::None),
                action: None,
            },
            wire::WorkflowStep {
                harness: wire::HarnessId::parse("codex").unwrap(),
                model: "gpt-5.4".into(),
                effort: Some("high".into()),
                instructions: "Draft a concise summary message for the team.".into(),
                servers: Some(vec!["claude.ai Linear".into()]),
                files: None,
                action: None,
            },
        ],
        trigger: wire::WorkflowTrigger::Event {
            event: wire::WorkflowEventKind::GithubPullRequestOpened,
            repo: Some("agentclash/bridge".into()),
            channel: None,
            from: None,
            batch: Some(wire::WorkflowBatch {
                cron: "0 17 * * 1-5".into(),
                timezone: "UTC".into(),
            }),
        },
        grants: vec![
            wire::WorkflowGrant {
                server: "claude.ai Slack".into(),
                read: true,
                write: wire::WorkflowWriteAccess::Ask,
            },
            wire::WorkflowGrant {
                server: "claude.ai Linear".into(),
                read: true,
                write: wire::WorkflowWriteAccess::Never,
            },
        ],
        always_allow: vec!["mcp__claude_ai_Slack__post_message".into()],
        files: wire::WorkflowFiles::None,
        budget: default_budget(),
        expected_result: "A bullet list of PRs grouped by risk.".into(),
        notify: wire::WorkflowNotify { on_success: true },
    };

    // "Always allow" is the person's grant; personal sync carries it as the
    // record's `always_allow` and the definition itself stores none.
    let id = a.save(None, &def).workflow.id;
    assert!(workflows::grant(&a.db(), &id, "ana", "mcp__claude_ai_Slack__post_message").unwrap());
    a.sync(&cloud);
    assert_eq!(payload_of(&cloud, &id)["always_allow"], json!(["mcp__claude_ai_Slack__post_message"]));
    b.sync(&cloud);

    let pulled = b.get(&id).expect("multi-step event workflow synced");
    assert_eq!(pulled.definition, wire::WorkflowDefinition { always_allow: vec![], ..def.clone() });
    assert_eq!(pulled.my_always_allow, Some(vec!["mcp__claude_ai_Slack__post_message".to_owned()]));
    assert!(!pulled.enabled);
    assert!(!pulled.approved);

    // Removing the grant on Mac B removes it on Mac A, with no new revision.
    let revision_on_a = a.get(&id).unwrap().revision;
    assert!(workflows::revoke(&b.db(), &id, "ana", "mcp__claude_ai_Slack__post_message").unwrap());
    b.sync(&cloud);
    a.sync(&cloud);
    let on_a = a.get(&id).unwrap();
    assert_eq!(on_a.my_always_allow, Some(vec![]));
    assert_eq!(on_a.revision, revision_on_a);
    let before = pushes(&cloud);
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(pushes(&cloud), before, "no echo after a grant change");
    // Event listener list excludes disabled pulled workflows until enabled on Mac B.
    assert!(workflow_events::listening_workflows(&b.db()).unwrap().is_empty());

    // Enabling on Mac B activates the event listener without echoing.
    b.approve(&id, &pulled.revision_id);
    b.set_enabled(&id, true);
    let listeners = workflow_events::listening_workflows(&b.db()).unwrap();
    assert_eq!(listeners.len(), 1);
    assert_eq!(listeners[0].id, id);
}

proptest::proptest! {
    #![proptest_config(proptest::prelude::ProptestConfig {
        cases: 256,
        failure_persistence: None,
        ..proptest::prelude::ProptestConfig::default()
    })]

    #[test]
    fn proptest_parse_workflow_and_portability_never_panic_or_leak(
        scope in "account|project:foo/bar|workspace:local|[a-z:]{0,12}",
        name in ".{0,90}",
        instructions in ".{0,160}",
        harness in "claude|codex|opencode|bad_harness|[a-z]{0,10}",
        files in "none|worktree|bad",
        wall in -10i64..4000i64,
        turns in -5i64..150i64,
        tools in -5i64..600i64,
        trigger_kind in 0u8..4u8,
        cron in "\\*/15 \\* \\* \\* \\*|0 9 \\* \\* 1-5|bad cron",
        tz in "UTC|Asia/Kolkata|Mars/Olympus",
        server in "claude\\.ai Slack|slack@corp\\.com|acct_123456|[a-zA-Z0-9._@ -]{0,30}",
    ) {
        let trigger = match trigger_kind {
            0 => json!({ "kind": "manual" }),
            1 => json!({ "kind": "schedule", "cron": cron, "timezone": tz }),
            2 => json!({ "kind": "event", "event": "slack_mention", "channel": "eng" }),
            _ => json!({ "kind": "unknown" }),
        };
        let payload = json!({
            "name": name,
            "expected_result": "Summary",
            "steps": [{
                "harness": harness,
                "model": "claude-sonnet-4-6",
                "effort": null,
                "instructions": instructions,
                "servers": null,
                "files": null
            }],
            "trigger": trigger,
            "grants": if server.trim().is_empty() { json!([]) } else { json!([{ "server": server, "read": true, "write": "never" }]) },
            "always_allow": [],
            "files": files,
            "budget": {
                "max_wall_seconds": wall,
                "max_turns": turns,
                "max_tool_calls": tools
            },
            "notify": { "on_success": false }
        });

        if let Some(parsed) = parse_workflow(&scope, &payload) {
            proptest::prop_assert_eq!(scope, "account");
            proptest::prop_assert!(parsed.project_id.is_none());
            proptest::prop_assert_eq!(parsed.files, wire::WorkflowFiles::None);
            proptest::prop_assert!(portability_refusal(&parsed).is_none());
            proptest::prop_assert!(!parsed.name.is_empty());
            proptest::prop_assert!(!parsed.steps.is_empty());
        }
    }
}

// --- workflows shared by a team (P4.3, step 2) ---------------------------------

const TEAM: &str = "own_team_ops";
const SLACK_POST: &str = "mcp__claude_ai_Slack__post";

/// Ana and Ben, both in the Ops team, each on their own Mac with workflow sync on.
const SLACK_SEND: &str = "mcp__claude_ai_Slack__post_message";
const SLACK_DELETE: &str = "mcp__claude_ai_Slack__delete_message";

/// Slack read and write ("ask"), on Claude.
fn writable_slack_workflow(name: &str) -> wire::WorkflowDefinition {
    let mut def = portable_schedule_workflow(name);
    def.grants[0].write = wire::WorkflowWriteAccess::Ask;
    def
}

/// Contract test 13 between two Macs: a grant given on one Mac reaches the
/// other stored but waiting for the person's approval there, and both copies
/// settle on the same list with no echo.
#[test]
fn a_grant_from_another_mac_waits_for_approval_and_settles_without_echo() {
    let (cloud, a, b) = two_macs();
    let id = a.save(None, &writable_slack_workflow("Triage")).workflow.id;
    let revision = a.get(&id).unwrap().revision_id;
    a.approve(&id, &revision);
    assert!(workflows::grant(&a.db(), &id, "ana", SLACK_SEND).unwrap());
    a.sync(&cloud);
    b.sync(&cloud);
    let on_b = b.get(&id).unwrap().revision_id;
    b.approve(&id, &on_b);
    assert_eq!(b.get(&id).unwrap().my_always_allow, Some(vec![SLACK_SEND.to_owned()]));

    // Mac B always allows one more tool; Mac A pulls it.
    assert!(workflows::grant(&b.db(), &id, "ana", SLACK_DELETE).unwrap());
    b.sync(&cloud);
    a.sync(&cloud);
    let on_a = a.get(&id).unwrap();
    assert_eq!(on_a.my_always_allow, Some(vec![SLACK_DELETE.to_owned(), SLACK_SEND.to_owned()]));
    assert_eq!(on_a.revision_id, revision, "a grant writes no revision");
    assert!(!on_a.approved, "a pulled grant lapses approval on this Mac");
    assert!(b.get(&id).unwrap().approved, "the Mac where it was given keeps its own");

    // Nothing is pushed back: both copies hold the same list.
    let before = pushes(&cloud);
    a.sync(&cloud);
    b.sync(&cloud);
    a.sync(&cloud);
    assert_eq!(pushes(&cloud), before, "no echo after a pulled grant");
    assert_eq!(b.get(&id).unwrap().my_always_allow, Some(vec![SLACK_DELETE.to_owned(), SLACK_SEND.to_owned()]));

    // Revoking on Mac A removes it on Mac B, approval kept there.
    assert!(workflows::revoke(&a.db(), &id, "ana", SLACK_DELETE).unwrap());
    a.sync(&cloud);
    b.sync(&cloud);
    let on_b = b.get(&id).unwrap();
    assert_eq!(on_b.my_always_allow, Some(vec![SLACK_SEND.to_owned()]));
    assert!(on_b.approved);
}

/// Contract test 14 between two Macs: taking a connector's write away drops
/// its grants with the revision, the pushed record carries none, and the
/// other Mac applies the edit instead of refusing it.
#[test]
fn taking_write_away_drops_grants_and_the_other_mac_applies_the_edit() {
    let (cloud, a, b) = two_macs();
    let id = a.save(None, &writable_slack_workflow("Triage")).workflow.id;
    assert!(workflows::grant(&a.db(), &id, "ana", SLACK_SEND).unwrap());
    a.sync(&cloud);
    b.sync(&cloud);
    assert_eq!(b.get(&id).unwrap().my_always_allow, Some(vec![SLACK_SEND.to_owned()]));

    let mut read_only = writable_slack_workflow("Triage, read only");
    read_only.grants[0].write = wire::WorkflowWriteAccess::Never;
    a.save(Some(&id), &read_only);
    assert_eq!(a.get(&id).unwrap().my_always_allow, Some(vec![]));
    a.sync(&cloud);
    assert_eq!(payload_of(&cloud, &id)["always_allow"], json!([]));
    b.sync(&cloud);
    let on_b = b.get(&id).unwrap();
    assert_eq!(on_b.definition.name, "Triage, read only");
    assert_eq!(on_b.my_always_allow, Some(vec![]));
    assert!(b.error("ana").is_none());

    // A stale grant an older build left behind is never pushed.
    assert!(workflows::grant(&a.db(), &id, "ana", SLACK_SEND).unwrap());
    let mut renamed = read_only.clone();
    renamed.name = "Triage, renamed".into();
    a.save(Some(&id), &renamed);
    assert!(workflows::grant(&a.db(), &id, "ana", SLACK_DELETE).unwrap());
    a.sync(&cloud);
    assert_eq!(payload_of(&cloud, &id)["name"], json!("Triage, renamed"));
    assert_eq!(payload_of(&cloud, &id)["always_allow"], json!([]));
    b.sync(&cloud);
    assert_eq!(b.get(&id).unwrap().definition.name, "Triage, renamed");
    assert!(b.error("ana").is_none());
}

/// The weekly org digest's action, with the harness's answer scripted and
/// everything else real: the context from the cloud, the check, the post.
struct ScriptedDigest {
    answer: String,
}

impl crate::workflow_run::StepActions for ScriptedDigest {
    fn run(&self, core: &Arc<BridgeCore>, step: &wire::WorkflowStep, action: &wire::WorkflowStepAction, _session: &str, _held: &dyn Fn() -> bool) -> wire::UsageRunOrgInsightResult {
        let wire::WorkflowStepAction::OrgInsight { org_id, scope } = action;
        crate::org_insights::run_for_step_with(core, step, org_id, scope, &mut |_task| Ok(self.answer.clone()))
    }
}

/// `bridge-org` (#1438) against the fake cloud: a member's tools find their
/// one organization in the synced owners, read with their own token, carry
/// their scope, and pass a refusal's reason through.
#[test]
fn bridge_org_tools_read_the_cloud_as_the_signed_in_member() {
    let cloud = cloud_with(&[("ana", "tok_a")]);
    cloud.with(|state| state.org_owners = vec!["own_org_1".into()]);
    let mac = Mac::new("ana", "tok_a");
    mac.sync(&cloud);
    mac.confirm_with(&cloud, Arc::new(FakeAuth::with("tok_a")));
    assert_eq!(crate::org_tools::listing(&mac.db())["orgs"], json!([{ "orgId": "org_1", "name": "Org", "role": "member" }]));

    let (status, answer) = crate::org_tools::run(&mac.core, "sql_select", &json!({ "query": "SELECT person_id FROM v_people" }));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["rows"], json!([["ana"]]));
    assert_eq!(answer["scope"]["scope"], "self");
    assert_eq!(answer["organization"], json!({ "orgId": "org_1", "name": "Org" }));

    let (status, people) = crate::org_tools::run(&mac.core, "list_people", &json!({ "limit": 5 }));
    assert_eq!(status, 200, "{people}");
    assert_eq!(people["people"][0]["person_id"], "ana");
    assert_eq!(people["scope"]["self_id"], "ana", "a typed tool's answer carries the effective scope");

    let (status, refused) = crate::org_tools::run(&mac.core, "sql_select", &json!({ "query": "SELECT 1; DELETE FROM events" }));
    assert_eq!(status, 400);
    assert_eq!(refused["error"], "query_refused: query: exactly one statement");

    let (status, missing) = crate::org_tools::run(&mac.core, "seats", &json!({}));
    assert_eq!(status, 403, "{missing}");
    assert!(missing["error"].as_str().unwrap().contains("not available to this person"));
    assert!(cloud.requests_matching("/v1/organizations/org_1/telemetry/query") >= 2);

    // Team name resolution follows pagination and reports duplicate team names instead of picking silently.
    let (status, paged) = crate::org_tools::run(&mac.core, "team_usage", &json!({ "team": "Growth" }));
    assert_eq!(status, 200, "{paged}");
    assert_eq!(paged["team"]["name"], "Growth");
    let (status, dup) = crate::org_tools::run(&mac.core, "team_usage", &json!({ "team": "Core" }));
    assert_eq!(status, 400, "{dup}");
    assert!(dup["error"].as_str().unwrap().contains("Several teams"), "{dup}");
}

/// Issue acceptance 4: an org admin's Weekly org digest, from the template,
/// fires once at Monday 09:00 in the org's time zone on a fake clock, and
/// produces one stored insight and one Slack message against the fake server.
#[test]
fn the_weekly_digest_stores_one_insight_and_sends_one_slack_message() {
    let cloud = cloud_with(&[("ana", "tok_a")]);
    {
        let mut state = cloud.state.lock().unwrap();
        state.org_owners = vec!["own_org_1".into()];
        state.org_admin_owners.insert("own_org_1".into());
        state.decision_time_zone = Some("Europe/Berlin".into());
        state.insight_slack_channels = 1;
        state.insight_digest = Some((
            "Scope: the organization, Org.\nTotals:\n- Sessions: 120 (previous period 80, up 50%)\nPeople, most tokens first:\n- Person 1 (active): 30 sessions".into(),
            vec!["Person 1".into()],
        ));
    }
    let mac = Mac::new("ana", "tok_a");
    mac.sync(&cloud);
    mac.confirm_with(&cloud, Arc::new(FakeAuth::with("tok_a")));

    // The template, as an org admin is offered it.
    let orgs = crate::org_insights::digest_orgs(&mac.core);
    assert_eq!(orgs.len(), 1, "{orgs:?}");
    assert_eq!((orgs[0].org_id.as_str(), orgs[0].timezone.as_deref()), ("org_1", Some("Europe/Berlin")), "the org id and its decision-settings time zone");
    let context = crate::workflow_draft::DraftContext { servers: vec![], timezone: "Asia/Tokyo".into(), harness: "claude".into(), model: "haiku".into() };
    let writer = ("claude".to_owned(), "haiku".to_owned(), None);
    let template = crate::workflow_templates::templates(&context, &orgs, Some(&writer))
        .into_iter()
        .find(|template| template.id == crate::workflow_templates::ORG_DIGEST_ID)
        .expect("offered to an org admin");
    let validation = workflows::ValidationContext {
        adapters: vec![workflows::AdapterFacts { id: "claude".into(), models: vec![] }],
        org_admin: workflows::org_admin_of(&mac.db(), "ana").unwrap(),
        ..Default::default()
    };
    assert_eq!(workflows::validate(&template.definition, &validation), Ok(()));
    let saved = mac.save(None, &template.definition);
    let id = saved.workflow.id.clone();
    mac.approve(&id, &saved.workflow.revision_id);
    let workflow = mac.set_enabled(&id, true);

    // The fake clock: just past the next slot, which is a Monday at 09:00 in Berlin.
    let next = workflow_trigger::next_run_at(&mac.db(), &workflow, Utc::now()).unwrap().expect("scheduled");
    let slot = chrono::DateTime::parse_from_rfc3339(&next).unwrap().with_timezone(&Utc);
    let berlin = slot.with_timezone(&chrono_tz::Europe::Berlin);
    assert_eq!((berlin.format("%a %H:%M").to_string()), "Mon 09:00");
    let mut claimed = workflow_trigger::tick(&mac.core, slot + Duration::minutes(1)).unwrap();
    assert_eq!(claimed.len(), 1);
    assert!(workflow_trigger::tick(&mac.core, slot + Duration::minutes(2)).unwrap().is_empty(), "one run per slot");
    let mut run = claimed.remove(0);
    run.quota_verdict = Some(crate::workflow_run::QuotaVerdict::Proceed { unknown: false });
    let run_id = run.run.id.clone();

    let report = json!({
        "headline": "Sessions were up 50%",
        "summary": "Person 1 was the most active, with 30 sessions.",
        "highlights": [{ "title": "Busier week", "detail": "Sessions were up 50% on the period before.", "tone": "neutral" }],
        "risks": [],
        "recommendations": [],
    });
    let actions = ScriptedDigest { answer: format!("```json\n{report}\n```") };
    crate::workflow_run::run_claimed_with(&mac.core, run, &actions).unwrap();

    let state = cloud.state.lock().unwrap();
    assert_eq!(state.insights.len(), 1, "one stored insight");
    assert_eq!(state.insights[0]["context_id"], "ictx_1");
    assert_eq!(state.insights[0]["report"]["headline"], "Sessions were up 50%");
    assert_eq!(state.slack, ["Bridge digest: Sessions were up 50%"], "one Slack message");
    drop(state);
    let settled = workflow_trigger::require_run(&mac.db(), &run_id).unwrap();
    assert_eq!((settled.status, settled.summary.as_deref()), (wire::WorkflowRunStatus::Succeeded, Some("Sessions were up 50%")));
}

/// W4: a weekly org digest reaches the person's other Mac intact, and an
/// older build, which ignores the unknown `action` field, refuses that one
/// record (its step has no instructions) instead of running it as an agent.
#[test]
fn older_payload_decoder_skips_an_action_step() {
    let (cloud, a, b) = two_macs();
    let digest = crate::workflows::test_support::org_digest("org_a");
    let saved = a.save(None, &digest);
    let id = saved.workflow.id.clone();
    a.sync(&cloud);
    assert!(a.error("ana").is_none());
    let payload = payload_of(&cloud, &id);
    assert_eq!(
        payload["steps"][0]["action"],
        json!({ "kind": "org_insight", "org_id": "org_a", "scope": { "kind": "org" } })
    );
    assert_eq!(payload["steps"][0]["instructions"], json!(""));
    b.sync(&cloud);
    assert_eq!(b.get(&id).expect("pulled").definition, digest, "intact on the other Mac");

    // An agent step's payload has no `action` key, as older builds wrote it.
    let plain = crate::cloud_sync::workflows::fuzz_payload(&portable_manual_workflow("Plain", "Do the thing."));
    assert!(plain["steps"][0].get("action").is_none());

    // The older decoder: the same payload without the field it does not know.
    let mut older = payload.clone();
    older["steps"][0].as_object_mut().unwrap().remove("action");
    assert_eq!(parse_workflow("account", &older), None, "an action step read as an agent step is refused");

    // This build refuses, rather than misreads, an action it does not know,
    // and an action step with instructions or connectors.
    let mut unknown = payload.clone();
    unknown["steps"][0]["action"] = json!({ "kind": "send_report", "org_id": "org_a" });
    assert_eq!(parse_workflow("account", &unknown), None);
    let mut worded = payload.clone();
    worded["steps"][0]["instructions"] = json!("Also email me.");
    assert_eq!(parse_workflow("account", &worded), None);
    let mut granted = payload.clone();
    granted["grants"] = json!([{ "server": "claude.ai Slack", "read": true, "write": "never" }]);
    granted["steps"][0]["servers"] = json!(["claude.ai Slack"]);
    assert_eq!(parse_workflow("account", &granted), None);
    let team = {
        let mut team = payload.clone();
        team["steps"][0]["action"]["scope"] = json!({ "kind": "team", "team_id": "team_1" });
        team
    };
    assert!(matches!(
        &parse_workflow("account", &team).expect("a team scope decodes").steps[0].action,
        Some(wire::WorkflowStepAction::OrgInsight { scope: wire::OrgInsightScope::Team { team_id }, .. }) if team_id == "team_1"
    ));
}

/// A record from an older build whose `always_allow` names a tool without
/// write (or one twice) applies, with only the writable entries.
#[test]
fn a_pulled_record_with_stale_always_allow_applies_the_rest() {
    let (cloud, _a, b) = two_macs();
    let mut def = writable_slack_workflow("Stale grants");
    def.grants.push(wire::WorkflowGrant { server: "claude.ai Linear".into(), read: true, write: wire::WorkflowWriteAccess::Never });
    let mut payload = crate::cloud_sync::workflows::fuzz_payload(&def);
    payload["always_allow"] = json!([SLACK_SEND, "mcp__claude_ai_Linear__save_issue", SLACK_SEND, "mcp__claude_ai_Gmail__send_email"]);
    let parsed = parse_workflow("account", &payload).expect("stale entries do not refuse the record");
    assert_eq!(parsed.always_allow, [SLACK_SEND]);

    cloud.seed(&owner_of("ana"), "workflow", "wf_stale", payload);
    b.sync(&cloud);
    let pulled = b.get("wf_stale").expect("applied");
    assert_eq!(pulled.my_always_allow, Some(vec![SLACK_SEND.to_owned()]));
    assert!(b.error("ana").is_none());
}

fn team_macs() -> (FakeCloud, Mac, Mac) {
    let cloud = cloud_with(&[("ana", "tok_a"), ("ben", "tok_b")]);
    // Ana, who shares, is the team's admin; Ben is a plain member.
    cloud.with(|state| {
        state.team_owners.push(TEAM.into());
        state.team_admins.insert(("ana".into(), TEAM.into()));
    });
    (cloud, Mac::new("ana", "tok_a"), Mac::new("ben", "tok_b"))
}

/// A manual workflow that may post to Slack after asking.
fn slack_workflow(name: &str) -> wire::WorkflowDefinition {
    wire::WorkflowDefinition {
        grants: vec![wire::WorkflowGrant { server: "claude.ai Slack".into(), read: true, write: wire::WorkflowWriteAccess::Ask }],
        ..portable_manual_workflow(name, "Post the daily standup summary to the team channel.")
    }
}

impl Mac {
    fn share(&self, cloud: &FakeCloud, workflow_id: &str) -> Result<wire::ShareWorkflowResult, crate::BridgeError> {
        crate::cloud_sync::orgs::share_workflow_with(&self.core, Some(&cloud.config), true, &self.auth, workflow_id, TEAM)
    }

    fn edit_shared(&self, cloud: &FakeCloud, person: &str, workflow_id: &str, def: &wire::WorkflowDefinition) -> Result<wire::SaveWorkflowResult, crate::BridgeError> {
        let record = store::shared_record(&self.db(), TEAM, "workflow", workflow_id).unwrap().expect("the team record is mirrored here");
        crate::cloud_sync::orgs::edit_shared_workflow_with(&self.core, &cloud.config, &self.auth, person, record, def)
    }

    /// `(id, owner id)` of every local workflow, by id.
    fn owned(&self) -> Vec<(String, Option<String>)> {
        let db = self.db();
        let mut statement = db.prepare("SELECT id, cloud_owner_id FROM workflows ORDER BY id").unwrap();
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().map(Result::unwrap).collect();
        rows
    }
}

#[test]
fn sharing_sends_no_grants_and_every_member_gets_it_off_unapproved_and_apart_from_their_own() {
    let (cloud, ana, ben) = team_macs();
    let saved = ana.save(None, &slack_workflow("Standup"));
    let id = saved.workflow.id.clone();
    ana.approve(&id, &saved.workflow.revision_id);
    workflows::grant(&ana.db(), &id, "ana", SLACK_POST).unwrap();

    let shared = ana.share(&cloud, &id).unwrap();
    assert_eq!(shared.team_owner_id, TEAM);
    assert_ne!(shared.workflow_id, id);

    // The personal record still carries Ana's own grant; the team copy has none.
    assert_eq!(payload_of(&cloud, &id)["always_allow"], json!([SLACK_POST]));
    let team = cloud.records(TEAM);
    let copy = &team.get(&shared.workflow_id).expect("the team copy").payload;
    assert!(copy.get("always_allow").is_none() && copy.get("alwaysAllow").is_none(), "{copy}");
    assert_eq!(copy["name"], "Standup");
    assert_eq!(copy["shared_from"]["record_id"], id.as_str());

    ben.sync(&cloud);
    let arrived = ben.get(&shared.workflow_id).expect("Ben has the team's workflow");
    assert!(!arrived.enabled);
    assert_eq!(arrived.disabled_reason.as_deref(), Some(workflows::DISABLED_SYNCED));
    assert!(!arrived.approved);
    assert_eq!(arrived.approved_by_me, Some(false));
    assert_eq!(arrived.my_always_allow, Some(Vec::new()));
    assert!(arrived.definition.always_allow.is_empty());
    assert_eq!(arrived.definition.project_id, None);
    let owner = arrived.owner.expect("a shared workflow names its owner");
    assert_eq!((owner.id.as_str(), owner.kind.as_str()), (TEAM, "team"));
    assert_eq!(arrived.read_only, Some(true), "a plain member cannot change the team's definition");
    let grants: i64 = ben.db().query_row("SELECT COUNT(*) FROM workflow_grants", [], |row| row.get(0)).unwrap();
    assert_eq!(grants, 0, "sharing never hands out a grant");

    // Ana gets the team copy too, beside her own workflow of the same name.
    ana.sync(&cloud);
    let mut both = vec![(id.clone(), None), (shared.workflow_id.clone(), Some(TEAM.to_owned()))];
    both.sort();
    assert_eq!(ana.owned(), both);
    let own = ana.get(&id).unwrap();
    assert!(own.approved && own.owner.is_none() && own.read_only == Some(false));
    assert_eq!(own.my_always_allow, Some(vec![SLACK_POST.to_owned()]));
    let team_copy = ana.get(&shared.workflow_id).unwrap();
    assert!(!team_copy.approved, "her approval of her own workflow is not an approval of the team's");
    assert_eq!(team_copy.my_always_allow, Some(Vec::new()));

    // The team copy is never pushed back as anyone's own.
    assert!(!cloud.records(&owner_of("ana")).contains_key(&shared.workflow_id));
    assert!(!cloud.records(&owner_of("ben")).contains_key(&shared.workflow_id));
}

#[test]
fn a_members_approval_and_grant_stay_theirs() {
    let (cloud, ana, ben) = team_macs();
    let saved = ana.save(None, &slack_workflow("Standup"));
    let shared = ana.share(&cloud, &saved.workflow.id).unwrap();
    ben.sync(&cloud);
    let id = shared.workflow_id;
    let revision = ben.get(&id).unwrap().revision_id;

    // On Ben's Mac, Ana's approval and grant (as if she had used it) are hers only.
    workflows::approve_as(&ben.db(), &id, &revision, "ana").unwrap();
    workflows::grant(&ben.db(), &id, "ana", SLACK_POST).unwrap();
    let as_ben = workflows::get_for(&ben.db(), &id, "ben").unwrap().unwrap();
    assert!(!as_ben.approved && as_ben.approved_by_me == Some(false));
    assert_eq!(as_ben.my_always_allow, Some(Vec::new()));
    let as_ana = workflows::get_for(&ben.db(), &id, "ana").unwrap().unwrap();
    assert!(as_ana.approved);
    assert_eq!(as_ana.my_always_allow, Some(vec![SLACK_POST.to_owned()]));

    // Ben approves, enables, and allows for himself: always allowed for a member.
    let approved = ben.approve(&id, &revision);
    assert!(approved.approved);
    assert!(ben.set_enabled(&id, true).enabled);
    workflows::grant(&ben.db(), &id, "ben", SLACK_POST).unwrap();

    // None of it travels: no change logged, nothing pushed for the shared copy.
    assert!(workflow_changes(&ben.db()).iter().all(|(record, _)| record != &id));
    ben.sync(&cloud);
    assert!(!cloud.records(&owner_of("ben")).contains_key(&id));
    assert!(cloud.records(TEAM)[&id].payload.get("always_allow").is_none());
}

#[test]
fn a_project_bound_or_shared_workflow_is_refused_before_any_request() {
    let (cloud, ana, ben) = team_macs();
    seed_project_and_workspace(&ana.db(), "proj_bridge_main", "/Users/ana/src/bridge", "ws_bridge_main_1", "/Users/ana/src/bridge-ws");
    let bound = ana.save(None, &wire::WorkflowDefinition { project_id: Some("proj_bridge_main".into()), ..slack_workflow("Bound") });
    let before = cloud.request_count();
    let refused = ana.share(&cloud, &bound.workflow.id).unwrap_err();
    assert!(refused.to_string().contains("cannot be shared: it is tied to a local project"), "{refused}");
    assert_eq!(cloud.request_count(), before, "nothing was asked of Bridge Cloud");
    assert!(cloud.records(TEAM).is_empty());

    // A team's workflow cannot be shared again as if it were one's own.
    let saved = ana.save(None, &slack_workflow("Standup"));
    let shared = ana.share(&cloud, &saved.workflow.id).unwrap();
    ben.sync(&cloud);
    assert!(ben.share(&cloud, &shared.workflow_id).unwrap_err().to_string().contains("Only your own workflows"));

    // An approval-only team refuses a plain member with the taste rules' wording.
    cloud.with(|state| { state.approval_required_teams.insert(TEAM.into()); });
    let denied = ana.share(&cloud, &saved.workflow.id).unwrap_err();
    assert!(denied.to_string().contains("team admin"), "{denied}");
}

#[test]
fn a_shared_definition_is_read_only_for_a_member_and_a_writers_edit_goes_to_the_team() {
    let (cloud, ana, ben) = team_macs();
    let saved = ana.save(None, &slack_workflow("Standup"));
    let shared = ana.share(&cloud, &saved.workflow.id).unwrap();
    ben.sync(&cloud);
    let id = shared.workflow_id;
    let current = ben.get(&id).unwrap();
    ben.approve(&id, &current.revision_id);

    // A member: refused locally and remotely, with nothing pushed.
    let local = workflows::save(&ben.db(), &ben.data_dir(), Some(&id), &slack_workflow("Renamed"), CreatedBy::User).unwrap_err();
    assert_eq!(local.to_string(), workflows::SHARED_READ_ONLY);
    let pushes_before = pushes(&cloud);
    let remote = ben.edit_shared(&cloud, "ben", &id, &slack_workflow("Renamed")).unwrap_err();
    assert_eq!(remote.to_string(), workflows::SHARED_READ_ONLY);
    assert_eq!(pushes(&cloud), pushes_before);
    assert_eq!(workflows::delete(&ben.db(), &ben.data_dir(), &id).unwrap_err().to_string(), workflows::SHARED_NOT_DELETABLE);

    // "Copy to personal": a new personal workflow, approved by nobody.
    let copy = workflows::copy_to_personal(&ben.db(), &ben.data_dir(), &id).unwrap();
    assert_ne!(copy.workflow.id, id);
    assert!(copy.workflow.owner.is_none() && copy.workflow.read_only == Some(false));
    assert!(!copy.workflow.approved && copy.needs_approval);
    assert_eq!(copy.workflow.definition.name, "Standup");

    // A team admin: a narrowing edit goes to the team and keeps Ben's approval.
    cloud.with(|state| { state.team_admin_owners.insert(TEAM.into()); });
    ben.sync(&cloud);
    assert_eq!(ben.get(&id).unwrap().read_only, Some(false));
    let narrower = wire::WorkflowDefinition { name: "Standup (quiet)".into(), ..slack_workflow("Standup") };
    let narrowed = ben.edit_shared(&cloud, "ben", &id, &narrower).unwrap();
    assert_eq!(narrowed.workflow.revision, current.revision + 1);
    assert!(narrowed.workflow.approved, "a narrowing edit keeps each person's approval");
    let team = cloud.records(TEAM);
    assert_eq!(team[&id].payload["name"], "Standup (quiet)");
    assert_eq!(team[&id].payload["shared_from"]["record_id"], saved.workflow.id.as_str());
    assert!(team[&id].payload.get("always_allow").is_none());

    // A widening edit lapses it, for the editor too.
    let wider = wire::WorkflowDefinition {
        grants: vec![
            wire::WorkflowGrant { server: "claude.ai Slack".into(), read: true, write: wire::WorkflowWriteAccess::Ask },
            wire::WorkflowGrant { server: "claude.ai Linear".into(), read: true, write: wire::WorkflowWriteAccess::Never },
        ],
        ..narrower
    };
    let widened = ben.edit_shared(&cloud, "ben", &id, &wider).unwrap();
    assert!(!widened.workflow.approved && widened.needs_approval);

    // Ana's Mac follows, her copy still unapproved.
    ana.sync(&cloud);
    let at_ana = ana.get(&id).unwrap();
    assert_eq!(at_ana.definition.grants.len(), 2);
    assert!(!at_ana.approved);
}

#[test]
fn a_shared_update_lapses_each_persons_approval_only_when_it_widens() {
    let (cloud, ana, ben) = team_macs();
    let saved = ana.save(None, &slack_workflow("Standup"));
    let shared = ana.share(&cloud, &saved.workflow.id).unwrap();
    ben.sync(&cloud);
    let id = shared.workflow_id;
    let first = ben.get(&id).unwrap();
    workflows::approve_as(&ben.db(), &id, &first.revision_id, "ben").unwrap();
    workflows::approve_as(&ben.db(), &id, &first.revision_id, "ana").unwrap();

    let mut payload = cloud.records(TEAM)[&id].payload.clone();
    payload["expected_result"] = json!("Three lines.");
    cloud.seed(TEAM, "workflow", &id, payload.clone());
    ben.sync(&cloud);
    let narrowed = ben.get(&id).unwrap();
    assert_eq!(narrowed.revision, first.revision + 1);
    assert!(workflows::get_for(&ben.db(), &id, "ben").unwrap().unwrap().approved);
    assert!(workflows::get_for(&ben.db(), &id, "ana").unwrap().unwrap().approved);

    payload["grants"] = json!([
        { "server": "claude.ai Slack", "read": true, "write": "ask" },
        { "server": "claude.ai Linear", "read": true, "write": "never" },
    ]);
    // A copy that tries to carry a grant still grants nothing.
    payload["always_allow"] = json!([SLACK_POST]);
    cloud.seed(TEAM, "workflow", &id, payload);
    ben.sync(&cloud);
    let widened = ben.get(&id).unwrap();
    assert_eq!(widened.revision, first.revision + 2);
    assert!(!workflows::get_for(&ben.db(), &id, "ben").unwrap().unwrap().approved);
    assert!(!workflows::get_for(&ben.db(), &id, "ana").unwrap().unwrap().approved);
    assert_eq!(widened.my_always_allow, Some(Vec::new()));
    assert!(workflows::grants_of(&ben.db(), &id, "ana").unwrap().is_empty());
}

#[test]
fn a_removed_record_or_a_forgotten_team_removes_the_local_copy_and_its_runs() {
    let (cloud, ana, ben) = team_macs();
    let standup = ana.save(None, &slack_workflow("Standup")).workflow.id;
    let retro = ana.save(None, &slack_workflow("Retro")).workflow.id;
    let first = ana.share(&cloud, &standup).unwrap().workflow_id;
    let second = ana.share(&cloud, &retro).unwrap().workflow_id;
    ben.sync(&cloud);
    let own = ben.save(None, &slack_workflow("Standup")).workflow.id;
    assert!(ben.get(&first).is_some() && ben.get(&second).is_some());

    let revision = ben.get(&first).unwrap().revision_id;
    ben.approve(&first, &revision);
    ben.set_enabled(&first, true);
    let claimed = workflow_trigger::claim(&ben.db(), &first, &Occasion::manual(&first, "req_shared"), false, Utc::now()).unwrap();
    assert!(matches!(claimed, ClaimOutcome::Claimed(_)), "{claimed:?}");

    cloud.tombstone(TEAM, "workflow", &first);
    ben.sync(&cloud);
    assert!(ben.get(&first).is_none(), "a removed team record removes the local copy");
    let runs: i64 = ben.db().query_row("SELECT COUNT(*) FROM workflow_runs WHERE workflow_id=?1", params![first], |row| row.get(0)).unwrap();
    assert_eq!(runs, 0);
    assert!(ben.get(&second).is_some());

    // Leaving the team (the cloud no longer lists it) takes every copy of its workflows.
    cloud.with(|state| state.team_owners.clear());
    ben.sync(&cloud);
    assert!(ben.get(&second).is_none());
    assert_eq!(ben.owned(), vec![(own.clone(), None)], "Ben's own workflow of the same name stays");
    assert!(cloud.records(&owner_of("ben")).contains_key(&own));
}

#[test]
fn a_personal_tombstone_never_removes_a_shared_workflow_and_shared_ones_never_log_changes() {
    let (cloud, ana, ben) = team_macs();
    let standup = ana.save(None, &slack_workflow("Standup")).workflow.id;
    let shared = ana.share(&cloud, &standup).unwrap().workflow_id;
    ben.sync(&cloud);
    {
        let db = ben.db();
        let tx = db.unchecked_transaction().unwrap();
        assert_eq!(workflows::delete_synced_workflow(&tx, &shared, None).unwrap(), None);
        assert_eq!(workflows::delete_synced_workflow(&tx, &shared, Some("own_other_team")).unwrap(), None);
        tx.commit().unwrap();
    }
    assert!(ben.get(&shared).is_some());
    let logged = workflow_changes(&ben.db());
    assert!(logged.iter().all(|(record, _)| record != &shared), "{logged:?}");
}

/// Contract test 10: runs, effects, steps and transcripts of a shared
/// workflow never enter the sync outbox or any owner in Bridge Cloud.
#[test]
fn a_shared_workflows_runs_effects_and_transcripts_never_sync() {
    let (cloud, ana, ben) = team_macs();
    let standup = ana.save(None, &slack_workflow("Standup")).workflow.id;
    let shared = ana.share(&cloud, &standup).unwrap().workflow_id;
    ben.sync(&cloud);
    let revision = ben.get(&shared).unwrap().revision_id;
    ben.approve(&shared, &revision);
    ben.set_enabled(&shared, true);
    workflows::grant(&ben.db(), &shared, "ben", SLACK_POST).unwrap();
    let run = match workflow_trigger::claim(&ben.db(), &shared, &Occasion::manual(&shared, "req_t10"), false, Utc::now()).unwrap() {
        ClaimOutcome::Claimed(run) => run,
        other => panic!("expected a claimed run, got {other:?}"),
    };
    {
        let db = ben.db();
        db.execute(
            "INSERT INTO workflow_run_effects(id, run_id, effect_key, tool_identity, arguments_digest, decision, preview, decided_by, decided_by_person, created_at) \
             VALUES('eff_t10', ?1, 'eff_key_t10', ?2, 'dig', 'executed', 'CANARY_SHARED_EFFECT', 'user', 'ben', '2026-12-01T00:00:00Z')",
            params![run.run.id, SLACK_POST],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workflow_run_steps(run_id, step_index, session_id, harness, model, budget, status, summary, started_at, finished_at) \
             VALUES(?1, 0, 'sess_t10', 'codex', 'gpt-5.4', '{}', 'succeeded', 'CANARY_SHARED_TRANSCRIPT', '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z')",
            params![run.run.id],
        )
        .unwrap();
    }
    let logged = workflow_changes(&ben.db());
    assert!(logged.iter().all(|(record, _)| record != &shared), "{logged:?}");
    ben.sync(&cloud);
    assert_eq!(ben.outbox(), 0);
    let everywhere = format!("{:?}{:?}{:?}", cloud.records(TEAM), cloud.records(&owner_of("ben")), cloud.records(&owner_of("ana")));
    for canary in ["CANARY_SHARED_EFFECT", "CANARY_SHARED_TRANSCRIPT", "sess_t10", "decided_by"] {
        assert!(!everywhere.contains(canary), "{canary} reached Bridge Cloud: {everywhere}");
    }
    assert!(!cloud.records(&owner_of("ben")).contains_key(&shared));
}

// --- removing a member takes effect at once (T9) -------------------------------

/// An `Auth` that must never be asked: a run that needs no cloud never does.
struct NeverAsked;

impl Auth for NeverAsked {
    fn token(&self, _person_id: &str) -> Option<zeroize::Zeroizing<String>> {
        panic!("a personal workflow's run asked for a cloud token")
    }

    fn refresh(&self, _person_id: &str, _rejected: Option<&str>) -> engine::CloudToken {
        panic!("a personal workflow's run refreshed a cloud token")
    }

    fn select_org(&self, _person_id: &str, _organization_id: &str) -> engine::OrgSession {
        panic!("a personal workflow's run scoped a cloud session")
    }
}

impl Mac {
    /// Runs on this Mac confirm membership with `cloud`, as `auth`.
    fn confirm_with(&self, cloud: &FakeCloud, auth: Arc<dyn Auth>) {
        self.core.sync.set_access(crate::cloud_sync::CloudAccess { config: Some(cloud.config.clone()), auth, account_available: true });
    }

    /// This Mac's copy of a shared workflow, approved and on, with a run
    /// claimed for it.
    fn claimed_shared_run(&self, workflow_id: &str, request: &str) -> workflow_trigger::ClaimedRun {
        let revision = self.get(workflow_id).unwrap().revision_id;
        self.approve(workflow_id, &revision);
        self.set_enabled(workflow_id, true);
        self.claim(workflow_id, request)
    }

    /// A claimed run whose plans are known to have room.
    fn claim(&self, workflow_id: &str, request: &str) -> workflow_trigger::ClaimedRun {
        match workflow_trigger::claim(&self.db(), workflow_id, &Occasion::manual(workflow_id, request), false, Utc::now()).unwrap() {
            ClaimOutcome::Claimed(mut run) => {
                run.quota_verdict = Some(crate::workflow_run::QuotaVerdict::Proceed { unknown: false });
                run
            }
            other => panic!("expected a claimed run, got {other:?}"),
        }
    }

    fn run_row(&self, run_id: &str) -> Option<wire::WorkflowRun> {
        workflow_trigger::require_run(&self.db(), run_id).ok()
    }

    fn workflow_sessions(&self) -> i64 {
        self.db().query_row("SELECT COUNT(*) FROM sessions WHERE kind='workflow'", [], |row| row.get(0)).unwrap()
    }
}

/// A Slack workflow on Claude, which can hold a connector's read apart from
/// its writes, so its run gets as far as the membership check.
fn runnable_slack_workflow(name: &str) -> wire::WorkflowDefinition {
    let mut definition = slack_workflow(name);
    for step in &mut definition.steps {
        step.harness = wire::HarnessId::parse("claude").unwrap();
        step.model = "haiku".into();
    }
    definition
}

/// Ana shares "Standup" with Ops; Ben pulls his copy.
fn shared_with_ben() -> (FakeCloud, Mac, Mac, String) {
    let (cloud, ana, ben) = team_macs();
    let standup = ana.save(None, &runnable_slack_workflow("Standup")).workflow.id;
    let shared = ana.share(&cloud, &standup).unwrap().workflow_id;
    ben.sync(&cloud);
    assert!(ben.get(&shared).is_some());
    (cloud, ana, ben, shared)
}

/// Contract tests 8 and 16: a member the team removed cannot start its
/// workflow. The refresh before the run finds the team gone: the run is
/// settled failed with the membership sentence and published, whole, before
/// the copy and the run go, so the open run view can show why. No agent ever
/// starts.
#[test]
fn a_removed_member_cannot_start_a_run_of_the_teams_workflow() {
    let (cloud, _ana, ben, shared) = shared_with_ben();
    let run = ben.claimed_shared_run(&shared, "req_removed");
    let run_id = run.run.id.clone();
    ben.confirm_with(&cloud, Arc::new(FakeAuth::with("tok_b")));
    cloud.with(|state| state.team_owners.clear());
    let asked = cloud.requests_matching("GET /v1/me");
    let mut events = ben.core.events.subscribe();

    crate::workflow_run::execute(&ben.core, run);

    // The failed run is told first, then the workflow's removal.
    let mut order = Vec::new();
    while let Ok(event) = events.try_recv() {
        match event {
            CoreEvent::WorkflowRunChanged { run } if run.id == run_id => {
                assert_eq!(run.status, wire::WorkflowRunStatus::Failed);
                assert_eq!(run.failure_code.as_deref(), Some(crate::workflow_run::MEMBERSHIP_UNCONFIRMED));
                assert_eq!(
                    run.summary.as_deref(),
                    Some("You are no longer a member of Team, so this workflow no longer runs here."),
                    "the cached team name, before the cache forgets it"
                );
                order.push("run failed");
            }
            CoreEvent::WorkflowsChanged { workflow_id } if workflow_id == shared => order.push("workflow gone"),
            _ => {}
        }
    }
    assert_eq!(order, vec!["run failed", "workflow gone"]);
    assert_eq!(cloud.requests_matching("GET /v1/me"), asked + 1, "one refresh, no retry");
    assert!(ben.get(&shared).is_none(), "the removed member's copy is gone");
    assert!(ben.run_row(&run_id).is_none(), "and its run with it");
    assert_eq!(ben.workflow_sessions(), 0, "no agent started");
    assert!(store::list_owners(&ben.db(), "ben").unwrap().iter().all(|owner| owner.owner_id != TEAM));
    assert_eq!(
        crate::cloud_sync::orgs::membership_refusal(&ben.core, TEAM).as_deref(),
        Some("You are no longer a member of the team that shares this workflow, so this workflow no longer runs here.")
    );
}

/// Contract test 8: anything short of a confirmed membership fails the run
/// closed, once, with `membership_unconfirmed`: signed out, offline, a cloud
/// error or a refused sign-in. The copy stays for when it can be confirmed.
#[test]
fn a_refresh_that_cannot_confirm_membership_fails_the_run_closed() {
    enum Case {
        SignedOut,
        Offline,
        ServerError,
        SignInRefused,
    }
    for case in [Case::SignedOut, Case::Offline, Case::ServerError, Case::SignInRefused] {
        let (cloud, _ana, ben, shared) = shared_with_ben();
        let mut run = ben.claimed_shared_run(&shared, "req_closed");
        // A plan whose usage is unknown is still marked so on the failed run.
        let quota_unknown = matches!(case, Case::ServerError);
        run.quota_verdict = Some(crate::workflow_run::QuotaVerdict::Proceed { unknown: quota_unknown });
        let run_id = run.run.id.clone();
        let team = store::owner_by_id(&ben.db(), "ben", TEAM).unwrap().expect("Ben's pass cached the team").name;
        let auth = Arc::new(FakeAuth::with("tok_b"));
        let (expected_requests, team, why) = match case {
            Case::SignedOut => {
                ben.db().execute("DELETE FROM bridge_account", []).unwrap();
                (0, "the team that shares this workflow".to_owned(), "Sign in to Bridge to sync.")
            }
            Case::Offline => {
                *auth.token.lock().unwrap() = None;
                auth.unreachable.store(true, Ordering::SeqCst);
                (0, team, "Bridge Cloud could not be reached. Run it again once you are online.")
            }
            Case::ServerError => {
                cloud.with(|state| state.fail_with = Some(503));
                // Asked once more before failing.
                (2, team, "Bridge Cloud had a problem (error 503). Bridge will try again.")
            }
            Case::SignInRefused => {
                *auth.token.lock().unwrap() = Some("tok_unknown".into());
                *auth.refreshed.lock().unwrap() = None;
                // Refused, then asked once more as a new device, as every pass does.
                (2, team, "Bridge Cloud did not accept your sign-in. Sign in to Bridge again to sync.")
            }
        };
        ben.confirm_with(&cloud, auth);
        let before = cloud.request_count();

        crate::workflow_run::execute(&ben.core, run);

        let settled = ben.run_row(&run_id).expect("the run is kept, failed");
        assert_eq!(settled.status, wire::WorkflowRunStatus::Failed);
        assert_eq!(settled.failure_code.as_deref(), Some(crate::workflow_run::MEMBERSHIP_UNCONFIRMED), "{:?}", settled.summary);
        assert_eq!(settled.quota_unknown, quota_unknown);
        assert_eq!(
            settled.summary.as_deref(),
            Some(format!("Bridge could not confirm that you still belong to {team}, so the run did not start. {why}").as_str()),
        );
        assert_eq!(cloud.request_count() - before, expected_requests, "a failing cloud is asked once more, nothing else is retried");
        assert_eq!(ben.workflow_sessions(), 0, "no agent started");
        assert!(ben.owned().iter().any(|(id, _)| id == &shared), "the copy stays until membership is known");
    }
}

/// A member's run passes the check with one `/v1/me`; a personal workflow's
/// never asks the cloud at all, not even for a token.
#[test]
fn a_member_passes_and_a_personal_workflow_never_asks_the_cloud() {
    let (cloud, _ana, ben, shared) = shared_with_ben();
    let run = ben.claimed_shared_run(&shared, "req_member");
    ben.confirm_with(&cloud, Arc::new(FakeAuth::with("tok_b")));
    let asked = cloud.requests_matching("GET /v1/me");
    assert!(!crate::workflow_run::failed_for_membership(&ben.core, &run.run, &run.lease_owner, false).unwrap());
    assert_eq!(cloud.requests_matching("GET /v1/me"), asked + 1);
    assert_eq!(ben.run_row(&run.run.id).unwrap().status, run.run.status, "the run goes on, untouched");
    assert!(ben.get(&shared).is_some());

    let own = ben.save(None, &slack_workflow("Mine")).workflow;
    ben.approve(&own.id, &own.revision_id);
    ben.set_enabled(&own.id, true);
    let personal = ben.claim(&own.id, "req_personal");
    ben.confirm_with(&cloud, Arc::new(NeverAsked));
    let before = cloud.request_count();
    assert!(!crate::workflow_run::failed_for_membership(&ben.core, &personal.run, &personal.lease_owner, false).unwrap());
    assert_eq!(cloud.request_count(), before, "no request for a personal run");
}

/// Contract tests 8 and 9: with every collection off, a pass still asks
/// `/v1/me` for a person with team data here, and a team that no longer
/// lists them takes its workflows and stops their live runs. Nothing is
/// pulled or pushed.
#[test]
fn a_forgotten_team_stops_live_runs_even_with_every_collection_off() {
    let (cloud, _ana, ben, shared) = shared_with_ben();
    let run = ben.claimed_shared_run(&shared, "req_live");
    {
        let db = ben.db();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('sess_shared_live',NULL,'claude','Workflow','working','reported','workflow',0)",
            [],
        )
        .unwrap();
        assert!(workflow_trigger::transition(&db, &run.run.id, &run.lease_owner, wire::WorkflowRunStatus::Running, Some("sess_shared_live"), Utc::now()).unwrap());
        store::set_enabled(&db, "ben", "workflow", false).unwrap();
    }
    cloud.with(|state| state.team_owners.clear());
    let before = cloud.request_count();
    let asked = cloud.requests_matching("GET /v1/me");

    let outcome = engine::run(&ben.core, Some(&cloud.config), &ben.auth, &ben.collections(), Utc::now());

    assert_eq!(outcome, Ok(Outcome::Synced { changed: true }));
    assert_eq!(cloud.request_count() - before, 1, "nothing pulled or pushed with the switch off");
    assert_eq!(cloud.requests_matching("GET /v1/me"), asked + 1, "only /v1/me");
    assert!(ben.get(&shared).is_none(), "the team's workflow is gone");
    assert!(ben.run_row(&run.run.id).is_none());
    let status: String = ben.db().query_row("SELECT status FROM sessions WHERE id='sess_shared_live'", [], |row| row.get(0)).unwrap();
    assert_eq!(status, "stopped", "its live run stopped");

    // Nothing of a team is left here, so the next pass makes no request.
    let before = cloud.request_count();
    assert_eq!(engine::run(&ben.core, Some(&cloud.config), &ben.auth, &ben.collections(), Utc::now()), Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(cloud.request_count(), before);
}

/// A member still in the team, with every collection off, keeps the copy:
/// the pass asks `/v1/me` and nothing else. Signed out, it asks nothing.
#[test]
fn a_member_with_every_collection_off_keeps_the_teams_workflow() {
    let (cloud, _ana, ben, shared) = shared_with_ben();
    store::set_enabled(&ben.db(), "ben", "workflow", false).unwrap();
    let before = cloud.request_count();
    let asked = cloud.requests_matching("GET /v1/me");
    let outcome = engine::run(&ben.core, Some(&cloud.config), &ben.auth, &ben.collections(), Utc::now());
    assert_eq!(outcome, Ok(Outcome::Synced { changed: false }));
    assert_eq!(cloud.request_count() - before, 1);
    assert_eq!(cloud.requests_matching("GET /v1/me"), asked + 1);
    assert!(ben.get(&shared).is_some());

    ben.db().execute("DELETE FROM bridge_account", []).unwrap();
    let before = cloud.request_count();
    assert_eq!(engine::run(&ben.core, Some(&cloud.config), &ben.auth, &ben.collections(), Utc::now()), Ok(Outcome::Idle(Idle::SignedOut)));
    assert_eq!(cloud.request_count(), before);
}

/// A revoked Mac keeps no team record, and so no team workflow either.
#[test]
fn a_revoked_device_drops_the_teams_workflows() {
    let (cloud, _ana, ben, shared) = shared_with_ben();
    let own = ben.save(None, &slack_workflow("Mine")).workflow.id;
    let device = store::device(&ben.db(), "ben").unwrap().id;
    cloud.revoke_device(&device);
    let mut events = ben.core.events.subscribe();
    let outcome = engine::run(&ben.core, Some(&cloud.config), &ben.auth, &ben.collections(), Utc::now());
    assert_eq!(outcome, Err(PassError::DeviceRevoked));
    assert!(ben.get(&shared).is_none());
    assert!(ben.get(&own).is_some(), "Ben's own workflow stays");
    let mut told = (false, false);
    while let Ok(event) = events.try_recv() {
        match event {
            CoreEvent::MemoryChanged { .. } => told.0 = true,
            CoreEvent::WorkflowsChanged { workflow_id } if workflow_id == shared => told.1 = true,
            _ => {}
        }
    }
    assert_eq!(told, (true, true), "clients hear that shared records and the workflow went");
}

/// Membership is of the workflow's own owner: still being in another team
/// confirms nothing.
#[test]
fn being_in_another_team_does_not_confirm_membership_of_this_one() {
    let (cloud, _ana, ben, shared) = shared_with_ben();
    cloud.with(|state| state.team_owners = vec!["own_team_other".into()]);
    ben.confirm_with(&cloud, Arc::new(FakeAuth::with("tok_b")));
    let run = ben.claimed_shared_run(&shared, "req_other_team");
    assert!(crate::workflow_run::failed_for_membership(&ben.core, &run.run, &run.lease_owner, false).unwrap());
    assert!(ben.get(&shared).is_none(), "the team that left took its workflow");
    assert!(crate::cloud_sync::orgs::membership_refusal(&ben.core, TEAM).is_some());
    assert!(crate::cloud_sync::orgs::membership_refusal(&ben.core, "own_team_other").is_none());
}

/// Every refusal Bridge Cloud gives a share says what happened, in words.
#[test]
fn every_workflow_share_refusal_has_its_own_words() {
    let cases = [
        ("approval_required", "Sharing with this team requires a team admin."),
        ("source_changed", "The workflow changed in Bridge Cloud. Sync Workflows and try sharing again."),
        ("not_found", "That workflow or team could not be found in Bridge Cloud."),
        ("record_not_found", "That workflow or team could not be found in Bridge Cloud."),
        ("role_required", "You do not have permission to share workflows with this team."),
        ("policy_collections_allowed", "Your organization does not allow sharing workflows."),
        ("policy_personal_sync", "Your organization turned off personal sync for this account."),
        ("workflow_grants_not_shared", "Bridge Cloud refused a team workflow that carries \"always allow\" grants."),
        ("anything_else", "Could not share this workflow with the team."),
    ];
    for (code, words) in cases {
        let refusal = crate::cloud_sync::client::Refusal::new(403, code);
        assert_eq!(crate::cloud_sync::orgs::map_workflow_share_refusal(&refusal).to_string(), words, "{code}");
    }
}

/// Only a team may receive a share: an organization id is refused before
/// anything is sent to it.
#[test]
fn sharing_with_an_organization_id_is_refused_before_the_share() {
    let (cloud, ana, _ben) = team_macs();
    cloud.with(|state| state.org_owners.push("own_org_acme".into()));
    let saved = ana.save(None, &slack_workflow("Standup"));
    let refused = crate::cloud_sync::orgs::share_workflow_with(&ana.core, Some(&cloud.config), true, &ana.auth, &saved.workflow.id, "own_org_acme")
        .unwrap_err();
    assert_eq!(refused.to_string(), "Choose a team you belong to before sharing.");
    assert_eq!(cloud.requests_matching("records:share"), 0);
}

/// A personal record changed in Bridge Cloud since this Mac last synced it
/// stops a share with plain words, and shares nothing.
#[test]
fn a_stale_personal_record_stops_the_share() {
    let (cloud, ana, _ben) = team_macs();
    let saved = ana.save(None, &slack_workflow("Standup"));
    ana.sync(&cloud);
    // This Mac's idea of the record is a revision the cloud no longer has.
    ana.db()
        .execute("UPDATE sync_record_revs SET rev = 7, synced_hash = 'old' WHERE record_id = ?1", params![saved.workflow.id])
        .unwrap();
    let refused = ana.share(&cloud, &saved.workflow.id).unwrap_err();
    assert_eq!(refused.to_string(), "The workflow changed in Bridge Cloud. Sync Workflows and try sharing again.");
    assert_eq!(cloud.requests_matching("records:share"), 0);
    assert!(cloud.records(TEAM).is_empty());
}

/// A shared copy keeps no `always_allow` in its stored definition, and is
/// never gathered as the person's own, even from a forged change-log row or
/// a first gather.
#[test]
fn a_shared_copy_stores_no_grants_and_is_never_gathered() {
    let (cloud, _ana, ben, shared) = shared_with_ben();
    let mut payload = cloud.records(TEAM)[&shared].payload.clone();
    payload["always_allow"] = json!([SLACK_POST]);
    // Straight into the local mirror, as if the cloud had let it through.
    {
        let mut db = ben.db();
        let record = store::shared_record(&db, TEAM, "workflow", &shared).unwrap().unwrap();
        store::put_shared(&db, &store::SharedRecord { payload, ..record }).unwrap();
        crate::cloud_sync::fuzz_hooks::reconcile_shared_workflows(&mut *db).unwrap();
    }
    assert!(ben.get(&shared).unwrap().definition.always_allow.is_empty(), "the stored definition carries no grant");

    ben.db().execute("INSERT OR REPLACE INTO sync_local_changes(collection, record_id) VALUES('workflow', ?1)", params![shared]).unwrap();
    let collection = Workflows::default();
    for watermark in [None, Some("0")] {
        let gathered = collection.changes_since(&ben.db(), watermark).unwrap();
        assert!(gathered.changes.iter().all(|change| change.record_id != shared), "{watermark:?}");
        assert!(gathered.refused.iter().all(|refusal| refusal.record_id != shared), "{watermark:?}");
    }
}

// --- review fixes: sharing, unsharing, who sees a copy, the check's cost ------

/// Contract test 17: sharing the same workflow again updates the team's copy
/// instead of making another, and pushes nothing when it is unchanged.
#[test]
fn sharing_again_updates_the_teams_copy_instead_of_making_another() {
    let (cloud, ana, ben) = team_macs();
    let saved = ana.save(None, &slack_workflow("Standup"));
    let id = saved.workflow.id.clone();
    let first = ana.share(&cloud, &id).unwrap();
    ana.sync(&cloud);

    // Unchanged: same record, no push, no new copy.
    let pushes_before = pushes(&cloud);
    let again = ana.share(&cloud, &id).unwrap();
    assert_eq!(again.workflow_id, first.workflow_id);
    assert_eq!(pushes(&cloud), pushes_before, "nothing changed, nothing pushed");
    assert_eq!(cloud.requests_matching("records:share"), 1);
    assert_eq!(cloud.records(TEAM).len(), 1);
    assert_eq!(cloud.records(TEAM)[&first.workflow_id].rev, 1);

    // Changed: the same record moves to its next revision.
    ana.save(Some(&id), &slack_workflow("Standup, renamed"));
    let updated = ana.share(&cloud, &id).unwrap();
    assert_eq!(updated.workflow_id, first.workflow_id);
    assert_eq!(cloud.requests_matching("records:share"), 1);
    let team = cloud.records(TEAM);
    assert_eq!(team.len(), 1);
    let record = &team[&first.workflow_id];
    assert_eq!((record.rev, record.payload["name"].as_str()), (2, Some("Standup, renamed")));
    assert_eq!(record.payload["shared_from"]["record_id"], id.as_str());
    assert!(record.payload.get("always_allow").is_none());
    assert_eq!(ana.get(&first.workflow_id).unwrap().definition.name, "Standup, renamed", "applied here at once");

    ben.sync(&cloud);
    let shared: Vec<_> = ben.owned().into_iter().filter(|(_, owner)| owner.is_some()).collect();
    assert_eq!(shared, vec![(first.workflow_id.clone(), Some(TEAM.to_owned()))], "one copy for Ben");
}

/// Contract test 17: a person who could not edit the result is refused
/// before anything is uploaded or shared.
#[test]
fn a_member_who_cannot_write_the_team_cannot_share_with_it() {
    let (cloud, _ana, ben) = team_macs();
    let own = ben.save(None, &slack_workflow("Mine")).workflow.id;
    let refused = ben.share(&cloud, &own).unwrap_err();
    assert_eq!(refused.to_string(), crate::cloud_sync::orgs::SHARE_NEEDS_WRITE);
    assert_eq!(pushes(&cloud), 0, "nothing uploaded");
    assert_eq!(cloud.requests_matching("records:share"), 0);
    assert!(cloud.records(TEAM).is_empty());
}

impl Mac {
    fn delete_shared(&self, cloud: &FakeCloud, person: &str, workflow_id: &str) -> Result<(), crate::BridgeError> {
        let record = store::shared_record(&self.db(), TEAM, "workflow", workflow_id).unwrap().expect("the team record is mirrored here");
        crate::cloud_sync::orgs::delete_shared_workflow_with(&self.core, &cloud.config, &self.auth, person, record)
    }
}

/// Contract test 17: a writer deletes a shared workflow for the whole team
/// with a tombstone; a member cannot.
#[test]
fn a_writer_unshares_for_everyone_and_a_member_cannot() {
    let (cloud, ana, ben, shared) = shared_with_ben();
    ana.sync(&cloud);
    assert!(ana.get(&shared).is_some());

    // Ben, a member: refused, nothing pushed, his copy stays.
    let pushes_before = pushes(&cloud);
    let refused = ben.delete_shared(&cloud, "ben", &shared).unwrap_err();
    assert_eq!(refused.to_string(), workflows::SHARED_NOT_DELETABLE);
    assert_eq!(pushes(&cloud), pushes_before);
    assert!(ben.get(&shared).is_some());

    // Ana, the team's admin: a tombstone, and her copy goes at once.
    ana.delete_shared(&cloud, "ana", &shared).unwrap();
    assert!(cloud.records(TEAM)[&shared].deleted, "a tombstone in the team");
    assert!(ana.get(&shared).is_none());
    assert!(store::shared_record(&ana.db(), TEAM, "workflow", &shared).unwrap().is_none());

    // Ben's next pass removes his.
    ben.sync(&cloud);
    assert!(ben.owned().iter().all(|(id, _)| id != &shared));
}

/// Contract test 18: a shared copy is there only for the signed-in person
/// whose cached owners hold its owner. Signed out it cannot be listed, read,
/// run or copied, and comes back with its runs when they sign in again.
#[test]
fn signed_out_a_shared_copy_is_not_there_and_comes_back_on_sign_in() {
    let (_cloud, _ana, ben, shared) = shared_with_ben();
    let run = ben.claimed_shared_run(&shared, "req_before_sign_out").run.id;
    let account: (String, String) =
        ben.db().query_row("SELECT user_id, email FROM bridge_account", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    ben.db().execute("DELETE FROM bridge_account", []).unwrap();

    let hidden = |mac: &Mac| {
        let db = mac.db();
        assert!(workflows::get(&db, &shared).unwrap().is_none());
        assert!(workflows::list(&db, None).unwrap().iter().all(|row| row.id != shared));
        assert!(workflow_trigger::list_runs(&db, None, false, 50).unwrap().iter().all(|listed| listed.id != run));
        assert!(workflows::copy_to_personal(&db, &mac.data_dir(), &shared).is_err(), "no copy for whoever is here");
        assert!(workflows::set_enabled(&db, &shared, true).is_err());
        let claimed = workflow_trigger::claim(&db, &shared, &Occasion::manual(&shared, "req_hidden"), false, Utc::now()).unwrap();
        assert!(matches!(claimed, ClaimOutcome::Refused(_)), "{claimed:?}");
    };
    hidden(&ben);
    assert!(ben.owned().iter().any(|(id, _)| id == &shared), "its rows stay");

    // Ben signs in again: his copy and its run are there.
    ben.db()
        .execute(
            "INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, ?1, ?2, 'Test Person', 'now')",
            params![account.0, account.1],
        )
        .unwrap();
    assert!(ben.get(&shared).is_some());
    assert!(workflow_trigger::list_runs(&ben.db(), None, false, 50).unwrap().iter().any(|listed| listed.id == run));

    // Someone else signs in on Ben's Mac: none of Ben's team is theirs.
    ben.db().execute("UPDATE bridge_account SET user_id='cy', email='cy@example.com'", []).unwrap();
    hidden(&ben);
}

/// Contract test 18: a shared copy whose owner the person's cached list
/// lacks never shows the raw owner id as its name.
#[test]
fn a_badge_without_a_cached_owner_names_no_raw_id() {
    let (_cloud, _ana, ben, shared) = shared_with_ben();
    let as_ana = workflows::get_for(&ben.db(), &shared, "ana").unwrap().unwrap();
    let owner = as_ana.owner.expect("still a team's workflow");
    assert_eq!((owner.id.as_str(), owner.kind.as_str(), owner.name.as_str()), (TEAM, "team", ""));
}

/// Contract test 20: `has_team_data` is the person's own. Another person's
/// leftover team rows make no request for someone who never joined a team.
#[test]
fn another_persons_team_data_makes_no_request() {
    let (cloud, _ana, ben, _shared) = shared_with_ben();
    assert!(store::has_team_data(&ben.db(), "ben").unwrap());
    ben.db().execute("UPDATE bridge_account SET user_id='cy', email='cy@example.com'", []).unwrap();
    assert!(!store::has_team_data(&ben.db(), "cy").unwrap());
    // Cy's daily check for an organization that manages them already ran.
    store::management_checked(&ben.db(), "cy", Utc::now()).unwrap();
    let before = cloud.request_count();
    let outcome = engine::run(&ben.core, Some(&cloud.config), &ben.auth, &ben.collections(), Utc::now());
    assert_eq!(outcome, Ok(Outcome::Idle(Idle::NothingOn)));
    assert_eq!(cloud.request_count(), before, "no request for cy");
}

/// Contract test 20: an edit that leaves the team's definition as it is
/// (here, one that only carries `alwaysAllow`) pushes nothing.
#[test]
fn an_unchanged_shared_edit_pushes_nothing() {
    let (cloud, ana, _ben, shared) = shared_with_ben();
    ana.sync(&cloud);
    let current = ana.get(&shared).unwrap();
    let pushes_before = pushes(&cloud);
    let same = wire::WorkflowDefinition { always_allow: vec![SLACK_POST.to_owned()], ..current.definition.clone() };
    let result = ana.edit_shared(&cloud, "ana", &shared, &same).unwrap();
    assert_eq!(pushes(&cloud), pushes_before, "no push");
    assert_eq!(cloud.records(TEAM)[&shared].rev, 1, "no team revision");
    assert_eq!(result.workflow.revision, current.revision, "no local revision");

    // A real change still goes.
    let renamed = wire::WorkflowDefinition { name: "Standup (renamed)".into(), ..current.definition };
    ana.edit_shared(&cloud, "ana", &shared, &renamed).unwrap();
    assert_eq!(pushes(&cloud), pushes_before + 1);
    assert_eq!(cloud.records(TEAM)[&shared].rev, 2);
}

/// Contract test 19: the membership check asks with the sync lock free, so
/// a slow cloud holds up no pass, share or owner list behind a run.
#[test]
fn the_membership_check_asks_without_the_sync_lock() {
    let (cloud, _ana, ben, _shared) = shared_with_ben();
    ben.confirm_with(&cloud, Arc::new(FakeAuth::with("tok_b")));
    cloud.with(|state| state.hold = Some(("GET /v1/me".into(), std::time::Duration::from_millis(1500))));
    let arrived = cloud.arrived_matching("GET /v1/me");
    let core = ben.core.clone();
    let check = std::thread::spawn(move || crate::cloud_sync::orgs::membership_refusal(&core, TEAM));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while cloud.arrived_matching("GET /v1/me") == arrived {
        assert!(std::time::Instant::now() < deadline, "the check never asked");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let waited = std::time::Instant::now();
    drop(ben.core.sync.exclusive());
    assert!(waited.elapsed() < std::time::Duration::from_millis(1000), "the sync lock was held through the request");
    assert_eq!(check.join().unwrap(), None, "and the member was confirmed");
}

/// Contract test 19: one failing answer is asked once more before a run
/// fails, and the check gives up well before a pass would.
#[test]
fn one_failed_membership_answer_is_asked_again() {
    let (cloud, _ana, ben, shared) = shared_with_ben();
    ben.confirm_with(&cloud, Arc::new(FakeAuth::with("tok_b")));
    let run = ben.claimed_shared_run(&shared, "req_blip");
    cloud.with(|state| state.fail_next = Some((503, 1)));
    let asked = cloud.requests_matching("GET /v1/me");
    assert!(
        !crate::workflow_run::failed_for_membership(&ben.core, &run.run, &run.lease_owner, false).unwrap(),
        "the second answer confirmed it"
    );
    assert_eq!(cloud.requests_matching("GET /v1/me"), asked + 2);

    use crate::cloud_sync::orgs::{membership_retryable, MEMBERSHIP_CONNECT_TIMEOUT, MEMBERSHIP_TIMEOUT};
    assert!(membership_retryable(&PassError::Unreachable));
    assert!(membership_retryable(&PassError::Server(503)));
    for settled in [PassError::SignInAgain, PassError::PersonChanged, PassError::DeviceRevoked, PassError::Rejected(400), PassError::Malformed] {
        assert!(!membership_retryable(&settled), "{settled:?}");
    }
    assert!(MEMBERSHIP_TIMEOUT <= std::time::Duration::from_secs(8) && MEMBERSHIP_CONNECT_TIMEOUT < MEMBERSHIP_TIMEOUT);
}

/// Contract test 17: each of a person's shared workflows maps to its own
/// team copy, so sharing one again never updates another's.
#[test]
fn sharing_again_finds_that_workflows_own_team_copy() {
    let (cloud, ana, _ben) = team_macs();
    let first = ana.save(None, &slack_workflow("Standup")).workflow.id;
    let second = ana.save(None, &slack_workflow("Retro")).workflow.id;
    let first_copy = ana.share(&cloud, &first).unwrap().workflow_id;
    let second_copy = ana.share(&cloud, &second).unwrap().workflow_id;
    ana.sync(&cloud);
    for (own, copy) in [(&first, &first_copy), (&second, &second_copy)] {
        assert_eq!(&ana.share(&cloud, own).unwrap().workflow_id, copy);
    }
    assert_eq!(cloud.requests_matching("records:share"), 2);
    assert_eq!(cloud.records(TEAM).len(), 2);

    // Another person's copy of a workflow with the same id is not this one's.
    {
        let db = ana.db();
        let mut record = store::shared_record(&db, TEAM, "workflow", &first_copy).unwrap().unwrap();
        record.payload["shared_from"]["owner_id"] = json!(owner_of("ben"));
        store::put_shared(&db, &record).unwrap();
    }
    ana.share(&cloud, &first).unwrap();
    assert_eq!(cloud.requests_matching("records:share"), 3, "a copy shared from someone else's space is not this one's");
}

/// A member's delete of a shared workflow is refused here, before any
/// request or any need for a configured cloud.
#[test]
fn a_members_delete_is_refused_without_a_request() {
    let (cloud, _ana, ben, shared) = shared_with_ben();
    let before = cloud.request_count();
    let refused = crate::cloud_sync::orgs::delete_shared_workflow(&ben.core, &shared).unwrap_err();
    assert_eq!(refused.to_string(), workflows::SHARED_NOT_DELETABLE);
    assert_eq!(cloud.request_count(), before);
    assert!(ben.get(&shared).is_some());
}

/// Two team payloads that differ only in grants or provenance hold the same
/// definition; any change to what runs does not.
#[test]
fn a_team_payloads_definition_is_compared_without_grants_or_provenance() {
    use crate::cloud_sync::workflows::{fuzz_payload, same_shared_definition};
    let definition = slack_workflow("Standup");
    let plain = fuzz_payload(&definition);
    let mut carried = plain.clone();
    carried["always_allow"] = json!([SLACK_POST]);
    carried["shared_from"] = json!({ "owner_id": owner_of("ana"), "record_id": "wf_1", "person_id": "ana" });
    assert!(same_shared_definition("account", &plain, &carried));
    assert!(same_shared_definition("account", &carried, &plain));
    let renamed = fuzz_payload(&wire::WorkflowDefinition { name: "Standup 2".into(), ..definition });
    assert!(!same_shared_definition("account", &plain, &renamed));
    assert!(!same_shared_definition("account", &plain, &json!({ "unreadable": true })));
}
