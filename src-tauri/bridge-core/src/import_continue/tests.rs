use super::*;
use crate::claude_import::{ClaudeCodeImporter, PROVIDER};
use crate::external_import::{
    commit_import, CandidateKind, ConflictPolicy, DiscoveryRequest, DiscoverySelection, ExternalHarnessImporter,
    ImportPlan, SetupActivationPolicy,
};
use serde_json::json;
use std::fs;

const SESSION: &str = "9b6f0a52-1c2d-4e3f-8a9b-0c1d2e3f4a5b";

/// A Claude home with one real-shaped session whose folder exists, imported
/// into a fresh store. Returns the store, the home, the folder and the
/// imported chat's id.
struct Fixture {
    _root: tempfile::TempDir,
    _scratch: tempfile::TempDir,
    core: Arc<BridgeCore>,
    home: PathBuf,
    cwd: PathBuf,
    imported: String,
}

fn fixture() -> Fixture {
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().join("work/app");
    fs::create_dir_all(&cwd).unwrap();
    let cwd = cwd.canonicalize().unwrap();
    let home = root.path().join(".claude").canonicalize().unwrap_or_else(|_| {
        fs::create_dir_all(root.path().join(".claude")).unwrap();
        root.path().join(".claude").canonicalize().unwrap()
    });
    let cwd_text = cwd.to_string_lossy().into_owned();
    let transcript = transcript_path(&home, &cwd_text, SESSION);
    fs::create_dir_all(transcript.parent().unwrap()).unwrap();
    let lines = [
        json!({"type":"user","uuid":"u1","sessionId":SESSION,"timestamp":"2026-11-01T10:00:00Z","cwd":cwd_text,"message":{"role":"user","content":"fix the login"}}),
        json!({"type":"assistant","uuid":"a1","sessionId":SESSION,"timestamp":"2026-11-01T10:00:05Z","cwd":cwd_text,"message":{"role":"assistant","model":"claude-retired-1","content":[{"type":"text","text":"Fixed: the token was read before it was set."}]}}),
    ];
    fs::write(&transcript, lines.iter().map(|line| line.to_string()).collect::<Vec<_>>().join("\n")).unwrap();

    let scratch = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(scratch.path()));
    let request = DiscoveryRequest {
        provider: PROVIDER.into(),
        approved_roots: vec![home.to_string_lossy().into_owned()],
        selected_export: None,
        source_version: None,
        schema_version: None,
        format_versions: std::collections::BTreeMap::new(),
    };
    let discovery = ClaudeCodeImporter.discover_with_homes(&request, std::slice::from_ref(&home)).unwrap();
    let selection = DiscoverySelection {
        artifact_ids: discovery
            .artifacts
            .iter()
            .filter(|artifact| artifact.kind == CandidateKind::Conversation)
            .map(|artifact| artifact.artifact_id.clone())
            .collect(),
    };
    let normalized: Vec<_> = ClaudeCodeImporter
        .preview(&discovery, &selection)
        .unwrap()
        .into_iter()
        .filter(|candidate| candidate.kind == CandidateKind::Conversation)
        .map(|candidate| ClaudeCodeImporter.normalize(candidate).unwrap())
        .collect();
    assert_eq!(normalized.len(), 1);
    let imported = normalized[0].deterministic_bridge_id.clone();
    {
        let db = core.db.lock().unwrap();
        let plan = ImportPlan {
            selected_candidate_ids: vec![normalized[0].candidate.candidate_id.clone()],
            conflict_policy: ConflictPolicy::Skip,
            setup_activation_policy: SetupActivationPolicy::Disabled,
            memory_scope: None,
            dry_run: false,
            created_at: "2026-11-19T10:00:00Z".into(),
        };
        let commit = commit_import(&db, &normalized, &plan).unwrap();
        assert_eq!(commit.imported, 1);
    }
    Fixture { _root: root, _scratch: scratch, core, home, cwd, imported }
}

impl Fixture {
    fn plan(&self, homes: &[ClaudeHome]) -> Plan {
        let db = self.core.db.lock().unwrap();
        plan_in(&db, &self.imported, &SignInHomes::claude_only(homes)).unwrap()
    }
    fn own_login(&self) -> Vec<ClaudeHome> {
        vec![(None, self.home.clone())]
    }
    fn transcript(&self) -> PathBuf {
        transcript_path(&self.home, &self.cwd.to_string_lossy(), SESSION)
    }
    fn entries(&self, session: &str) -> Vec<(String, String, String)> {
        let db = self.core.db.lock().unwrap();
        let mut statement = db
            .prepare("SELECT kind, payload, created_at FROM session_entries WHERE session_id=?1 ORDER BY sequence")
            .unwrap();
        statement
            .query_map(params![session], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }
    fn raw_entries(&self, session: &str) -> Vec<(String, String, String, Option<String>)> {
        let db = self.core.db.lock().unwrap();
        let mut statement = db
            .prepare("SELECT id, payload, created_at, parent_entry_id FROM session_entries WHERE session_id=?1 ORDER BY sequence")
            .unwrap();
        statement
            .query_map(params![session], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }
    fn session(&self, id: &str) -> (String, Option<String>, Option<String>, Option<String>, Option<String>) {
        let db = self.core.db.lock().unwrap();
        db.query_row(
            "SELECT s.kind, s.provider_session_id, s.account, s.fork_parent_session_id, h.restoration_mode
             FROM sessions s LEFT JOIN session_heads h ON h.session_id=s.id WHERE s.id=?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .unwrap()
    }
}

#[test]
fn continues_natively_when_claude_code_still_has_the_session() {
    let f = fixture();
    let plan = f.plan(&f.own_login());
    assert_eq!(plan, Plan { mode: NATIVE, reason: None, native: Some((SESSION.into(), None)) });
}

#[test]
fn a_session_under_a_claude_account_signs_in_with_that_account() {
    let f = fixture();
    let elsewhere = tempfile::tempdir().unwrap();
    let homes = vec![(None, elsewhere.path().to_path_buf()), (Some("work".to_owned()), f.home.clone())];
    assert_eq!(f.plan(&homes).native, Some((SESSION.into(), Some("work".into()))));
}

#[test]
fn every_reason_it_cannot_continue_natively() {
    let f = fixture();
    let reason = |plan: Plan| {
        assert_eq!(plan.mode, HISTORY);
        assert!(plan.native.is_none());
        plan.reason.unwrap()
    };

    let elsewhere = tempfile::tempdir().unwrap();
    assert_eq!(
        reason(f.plan(&[(None, elsewhere.path().to_path_buf())])),
        "Claude Code keeps this session in a folder Bridge does not sign in with."
    );

    {
        let db = f.core.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,provider_session_id,kind)
             VALUES('other',NULL,'claude','Other','stopped','reported',?1,'direct')",
            params![SESSION],
        )
        .unwrap();
    }
    assert_eq!(reason(f.plan(&f.own_login())), "Another Bridge chat already continues this Claude Code session.");
    f.core.db.lock().unwrap().execute("DELETE FROM sessions WHERE id='other'", []).unwrap();

    fs::rename(&f.cwd, f.cwd.with_file_name("moved")).unwrap();
    assert_eq!(reason(f.plan(&f.own_login())), "This chat's folder no longer exists.");
    fs::rename(f.cwd.with_file_name("moved"), &f.cwd).unwrap();

    fs::remove_file(f.transcript()).unwrap();
    assert_eq!(reason(f.plan(&f.own_login())), "Claude Code no longer has this session.");

    f.core.db.lock().unwrap().execute("DELETE FROM import_native_sessions", []).unwrap();
    assert_eq!(reason(f.plan(&f.own_login())), "Bridge did not record which Claude Code session this was.");
}

#[test]
fn only_an_imported_chat_continues_this_way() {
    let f = fixture();
    let plan = f.plan(&f.own_login());
    let id = continue_in(&f.core.db.lock().unwrap(), &f.imported, &plan).unwrap();
    let db = f.core.db.lock().unwrap();
    assert!(plan_in(&db, &id, &SignInHomes::claude_only(&f.own_login())).unwrap_err().to_string().contains("Only an imported chat"));
}

#[test]
fn a_native_continuation_resumes_the_claude_session_and_leaves_the_import_untouched() {
    let f = fixture();
    let before = f.raw_entries(&f.imported);
    let plan = f.plan(&f.own_login());

    let id = continue_in(&f.core.db.lock().unwrap(), &f.imported, &plan).unwrap();

    assert_eq!(f.raw_entries(&f.imported), before, "the imported chat is byte-identical");
    let (kind, provider, account, fork_parent, restoration) = f.session(&id);
    assert_eq!(kind, "direct", "an ordinary chat that can start");
    assert_eq!(provider.as_deref(), Some(SESSION), "its first start resumes the Claude Code session");
    assert_eq!(account, None);
    assert_eq!(fork_parent.as_deref(), Some(f.imported.as_str()), "it branches from the imported chat");
    assert_eq!(restoration.as_deref(), Some("native"));
    assert_eq!(f.entries(&id), f.entries(&f.imported), "the history is copied");
    let continuation_ids: Vec<String> = f.raw_entries(&id).into_iter().map(|row| row.0).collect();
    assert!(before.iter().all(|row| !continuation_ids.contains(&row.0)), "under new entry ids");
    assert_eq!(
        crate::restoration::select_plan(false, provider.as_deref(), true, false, true, false),
        crate::restoration::RestorationPlan::Native
    );

    let again = f.plan(&f.own_login());
    assert_eq!(again.mode, HISTORY, "a second continuation cannot take the same session");
    assert_eq!(again.reason.as_deref(), Some("Another Bridge chat already continues this Claude Code session."));
}

#[test]
fn a_history_continuation_starts_fresh_from_the_copied_history() {
    let f = fixture();
    fs::remove_file(f.transcript()).unwrap();
    let before = f.raw_entries(&f.imported);
    let plan = f.plan(&f.own_login());

    let id = continue_in(&f.core.db.lock().unwrap(), &f.imported, &plan).unwrap();

    assert_eq!(f.raw_entries(&f.imported), before);
    let (kind, provider, _, fork_parent, restoration) = f.session(&id);
    assert_eq!(kind, "direct");
    assert_eq!(provider, None, "nothing to resume");
    assert_eq!(fork_parent.as_deref(), Some(f.imported.as_str()));
    assert_eq!(restoration.as_deref(), Some("checkpoint_restored"), "seeded with the history");
    assert_eq!(f.entries(&id), f.entries(&f.imported));
}

/// The copied history reaches the model: a history continuation's first
/// start injects it as restoration context, and so does a native one that
/// has to fall back. Found by the real Claude Code run, where the new chat
/// answered "this is the first message in our conversation".
#[test]
fn the_continuation_gives_the_imported_conversation_to_the_model() {
    let f = fixture();
    fs::remove_file(f.transcript()).unwrap();
    let plan = f.plan(&f.own_login());
    let id = continue_in(&f.core.db.lock().unwrap(), &f.imported, &plan).unwrap();

    let context = crate::restoration::checkpoint_context(&f.core.db.lock().unwrap(), &id).unwrap();

    let context = context.expect("the continuation has restoration context");
    assert!(context.contains("fix the login"), "{context}");
    assert!(context.contains("the token was read before it was set"), "{context}");
    let imported = crate::restoration::checkpoint_context(&f.core.db.lock().unwrap(), &f.imported).unwrap();
    assert!(imported.is_none_or(|text| !text.contains("fix the login")), "the imported chat itself stays out of any context");
}

#[test]
fn a_continuation_keeps_its_session_and_mode_across_a_restart() {
    let f = fixture();
    let plan = f.plan(&f.own_login());
    let id = continue_in(&f.core.db.lock().unwrap(), &f.imported, &plan).unwrap();
    // What a restart reads: the store written to disk and opened again.
    let disk = tempfile::tempdir().unwrap();
    let path = disk.path().join("bridge.db");
    f.core.db.lock().unwrap().execute("VACUUM INTO ?1", params![path.to_string_lossy()]).unwrap();
    let reopened = crate::store::open(&path).unwrap();
    let (provider, restoration): (Option<String>, String) = reopened
        .query_row(
            "SELECT s.provider_session_id, h.restoration_mode FROM sessions s JOIN session_heads h ON h.session_id=s.id WHERE s.id=?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((provider.as_deref(), restoration.as_str()), (Some(SESSION), "native"));
}

#[test]
fn forking_an_imported_chat_makes_a_chat_that_can_start() {
    let f = fixture();
    let db = f.core.db.lock().unwrap();
    let head: String = db
        .query_row("SELECT active_entry_id FROM session_heads WHERE session_id=?1", params![f.imported], |row| row.get(0))
        .unwrap();
    let fork = crate::sessions::fork_session_records(&db, &f.imported, &head, None, None, None, "shared", None).unwrap();
    let kind: String = db.query_row("SELECT kind FROM sessions WHERE id=?1", params![fork], |row| row.get(0)).unwrap();
    assert_eq!(kind, "direct");
}

#[test]
fn claude_code_files_a_session_under_its_folder_name() {
    assert_eq!(project_folder("/Users/you/work/my_app.v2"), "-Users-you-work-my-app-v2");
}

/// A Codex chat imported through the Codex importer continues its Codex
/// thread natively while the rollout is in the Codex home Bridge signs in
/// with, and from its history once Codex no longer has it.
#[test]
fn an_imported_codex_chat_continues_its_codex_thread() {
    use crate::codex_import::CodexImporter;
    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().join("work/app");
    fs::create_dir_all(&cwd).unwrap();
    let cwd = cwd.canonicalize().unwrap().to_string_lossy().into_owned();
    let home = root.path().join(".codex");
    let rollout = home.join("sessions/2026/11/01/rollout-2026-11-01T10-00-00-thread-1.jsonl");
    fs::create_dir_all(rollout.parent().unwrap()).unwrap();
    let line = |kind: &str, payload: serde_json::Value| json!({ "timestamp": "2026-11-01T10:00:00Z", "type": kind, "payload": payload }).to_string();
    fs::write(&rollout, [
        line("session_meta", json!({ "id": "thread-1", "cwd": cwd, "timestamp": "2026-11-01T10:00:00Z", "source": "exec" })),
        line("event_msg", json!({ "type": "item_completed", "item": { "type": "UserMessage", "id": "u1", "content": [{ "type": "text", "text": "remember TOUCAN-7" }] } })),
        line("event_msg", json!({ "type": "item_completed", "item": { "type": "AgentMessage", "id": "a1", "content": [{ "type": "text", "text": "OK" }] } })),
    ].join("\n")).unwrap();
    let home = home.canonicalize().unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(scratch.path()));
    let request = DiscoveryRequest {
        provider: crate::codex_import::PROVIDER.into(),
        approved_roots: vec![home.to_string_lossy().into_owned()],
        selected_export: None,
        source_version: None,
        schema_version: None,
        format_versions: std::collections::BTreeMap::new(),
    };
    let discovery = CodexImporter.discover_with_homes(&request, std::slice::from_ref(&home)).unwrap();
    let selection = DiscoverySelection { artifact_ids: discovery.artifacts.iter().map(|a| a.artifact_id.clone()).collect() };
    let normalized: Vec<_> = CodexImporter.preview(&discovery, &selection).unwrap().into_iter().map(|c| CodexImporter.normalize(c).unwrap()).collect();
    let imported = normalized[0].deterministic_bridge_id.clone();
    {
        let db = core.db.lock().unwrap();
        let plan = ImportPlan {
            selected_candidate_ids: normalized.iter().map(|c| c.candidate.candidate_id.clone()).collect(),
            conflict_policy: ConflictPolicy::Skip,
            setup_activation_policy: SetupActivationPolicy::Disabled,
            memory_scope: None,
            dry_run: false,
            created_at: "2026-11-20T10:00:00Z".into(),
        };
        assert_eq!(commit_import(&db, &normalized, &plan).unwrap().imported, 1);
    }
    let homes = SignInHomes { codex: vec![(None, home.clone())], ..SignInHomes::default() };
    let plan = plan_in(&core.db.lock().unwrap(), &imported, &homes).unwrap();
    assert_eq!(plan, Plan { mode: NATIVE, reason: None, native: Some(("thread-1".into(), None)) });
    let kept = fs::read(&rollout).unwrap();
    fs::remove_file(&rollout).unwrap();
    let gone = plan_in(&core.db.lock().unwrap(), &imported, &homes).unwrap();
    assert_eq!(gone.reason.as_deref(), Some("Codex no longer has this session."));
    fs::write(&rollout, kept).unwrap();

    let id = continue_in(&core.db.lock().unwrap(), &imported, &plan).unwrap();
    let (kind, provider, harness): (String, Option<String>, String) = core.db.lock().unwrap()
        .query_row("SELECT kind, provider_session_id, harness FROM sessions WHERE id=?1", params![id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap();
    assert_eq!((kind.as_str(), provider.as_deref(), harness.as_str()), ("direct", Some("thread-1"), "codex"));
    let context = crate::restoration::checkpoint_context(&core.db.lock().unwrap(), &id).unwrap().unwrap();
    assert!(context.contains("remember TOUCAN-7"), "the history is there if the resume falls back: {context}");

}

/// An imported OpenCode chat in a fresh store, with its folder and data
/// folder. Returns the core, the imported chat's id and the fixture store.
fn opencode_imported(root: &Path) -> (tempfile::TempDir, Arc<BridgeCore>, String, crate::opencode_import::fixture::Fixture) {
    use crate::opencode_import::fixture::{replied, said, Fixture};
    use crate::opencode_import::OpenCodeImporter;
    let cwd = root.join("work/app");
    fs::create_dir_all(&cwd).unwrap();
    let cwd = cwd.canonicalize().unwrap().to_string_lossy().into_owned();
    let fixture = Fixture::new(&root.join("data"));
    fixture.session("ses_1", None, &cwd, Some("Remember the bird"), 1_790_000_000_000);
    fixture.row("ses_1", 1, "user", &said("remember TOUCAN-7"));
    fixture.row("ses_1", 2, "assistant", &replied("OK"));
    let scratch = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(scratch.path()));
    let request = DiscoveryRequest {
        provider: crate::opencode_import::PROVIDER.into(),
        approved_roots: vec![fixture.home.to_string_lossy().into_owned()],
        selected_export: None,
        source_version: None,
        schema_version: None,
        format_versions: std::collections::BTreeMap::new(),
    };
    let discovery = OpenCodeImporter.discover(&request).unwrap();
    let selection = DiscoverySelection { artifact_ids: discovery.artifacts.iter().map(|a| a.artifact_id.clone()).collect() };
    let normalized: Vec<_> = OpenCodeImporter.preview(&discovery, &selection).unwrap().into_iter().map(|c| OpenCodeImporter.normalize(c).unwrap()).collect();
    let imported = normalized[0].deterministic_bridge_id.clone();
    {
        let db = core.db.lock().unwrap();
        let plan = ImportPlan {
            selected_candidate_ids: normalized.iter().map(|c| c.candidate.candidate_id.clone()).collect(),
            conflict_policy: ConflictPolicy::Skip,
            setup_activation_policy: SetupActivationPolicy::Disabled,
            memory_scope: None,
            dry_run: false,
            created_at: "2026-11-20T10:00:00Z".into(),
        };
        assert_eq!(commit_import(&db, &normalized, &plan).unwrap().imported, 1);
    }
    (scratch, core, imported, fixture)
}

#[test]
fn an_imported_opencode_chat_continues_its_opencode_session() {
    let root = tempfile::tempdir().unwrap();
    let (_scratch, core, imported, fixture) = opencode_imported(root.path());
    let homes = SignInHomes { opencode: vec![(Some("work".into()), fixture.home.clone())], ..SignInHomes::default() };

    let plan = plan_in(&core.db.lock().unwrap(), &imported, &homes).unwrap();
    assert_eq!(plan, Plan { mode: NATIVE, reason: None, native: Some(("ses_1".into(), Some("work".into()))) });

    let id = continue_in(&core.db.lock().unwrap(), &imported, &plan).unwrap();
    let (kind, provider, harness, account): (String, Option<String>, String, Option<String>) = core.db.lock().unwrap()
        .query_row("SELECT kind, provider_session_id, harness, account FROM sessions WHERE id=?1", params![id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
        .unwrap();
    assert_eq!((kind.as_str(), provider.as_deref(), harness.as_str(), account.as_deref()), ("direct", Some("ses_1"), "opencode", Some("work")));
    let context = crate::restoration::checkpoint_context(&core.db.lock().unwrap(), &id).unwrap().unwrap();
    assert!(context.contains("remember TOUCAN-7"), "the history is there if the resume falls back: {context}");
}

#[test]
fn an_imported_opencode_chat_says_why_it_starts_with_its_history() {
    let root = tempfile::tempdir().unwrap();
    let (_scratch, core, imported, fixture) = opencode_imported(root.path());
    let plan = |homes: &SignInHomes| plan_in(&core.db.lock().unwrap(), &imported, homes).unwrap();
    let signed_in = SignInHomes { opencode: vec![(None, fixture.home.clone())], ..SignInHomes::default() };
    let elsewhere = SignInHomes { opencode: vec![(None, root.path().join("other/opencode"))], ..SignInHomes::default() };

    assert_eq!(plan(&elsewhere).reason.as_deref(), Some("OpenCode keeps this session in a folder Bridge does not sign in with."));
    core.db.lock().unwrap().execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,provider_session_id,kind) VALUES('other',NULL,'opencode','Other','stopped','reported','ses_1','direct')",
        [],
    ).unwrap();
    assert_eq!(plan(&signed_in).reason.as_deref(), Some("Another Bridge chat already continues this OpenCode session."));
    core.db.lock().unwrap().execute("DELETE FROM sessions WHERE id='other'", []).unwrap();
    fixture.delete("ses_1");
    assert_eq!(plan(&signed_in).reason.as_deref(), Some("OpenCode no longer has this session."));
    assert_eq!(plan(&signed_in).mode, HISTORY);
}

fn add_accounts(db: &Connection, harness: &str, accounts: serde_json::Value) {
    let mut config = crate::agent_config::state(db).unwrap().harnesses.into_iter().find(|item| item.id == harness).unwrap();
    config.advanced = json!({ "accounts": accounts });
    crate::agent_config::save_harness(db, config).unwrap();
}

#[test]
fn each_tool_signs_in_with_your_own_folder_then_each_account() {
    let scratch = tempfile::tempdir().unwrap();
    let core = BridgeCore::for_tests(scratch.path());
    let db = core.db.lock().unwrap();
    let home = PathBuf::from("/Users/me");
    let host = HostHomes { home: home.clone(), claude_config_dir: None, codex_home: None, xdg_data_home: None };
    add_accounts(&db, "claude", json!([{ "id": "work", "label": "Work", "homePath": "/Users/me/.claude_work" }]));
    add_accounts(&db, "codex", json!([
        { "id": "work", "label": "Work", "homePath": "/Users/me/.codex_work" },
        { "id": "shadow", "label": "Shadow", "shadowHomePath": "/Users/me/.codex_shadow" },
    ]));
    add_accounts(&db, "opencode", json!([{ "id": "go", "label": "Go", "homePath": "/Users/me/.opencode_go" }]));

    let homes = sign_in_homes_with(&db, &host).unwrap();

    let named = |list: &[ClaudeHome]| list.iter().map(|(id, path)| (id.clone(), path.clone())).collect::<Vec<_>>();
    assert_eq!(named(&homes.claude), vec![(None, home.join(".claude")), (Some("work".into()), home.join(".claude_work"))]);
    assert_eq!(
        named(&homes.codex),
        vec![(None, home.join(".codex")), (Some("work".into()), home.join(".codex_work")), (Some("shadow".into()), home.join(".codex"))],
        "a login overlay keeps its threads in your own home",
    );
    assert_eq!(named(&homes.opencode), vec![(None, home.join(".local/share/opencode")), (Some("go".into()), home.join(".opencode_go/opencode"))]);
    assert_eq!(own_homes(&host).claude.len(), 1);
}

#[test]
fn a_codex_account_chat_continues_signed_in_with_that_account() {
    use crate::codex_import::CodexImporter;
    let root = tempfile::tempdir().unwrap();
    let home = root.path().canonicalize().unwrap();
    let cwd = home.join("work/app");
    fs::create_dir_all(&cwd).unwrap();
    let cwd = cwd.to_string_lossy().into_owned();
    let work = home.join("codex-work");
    let rollout = work.join("sessions/2026/11/01/rollout-2026-11-01T10-00-00-thread-w.jsonl");
    fs::create_dir_all(rollout.parent().unwrap()).unwrap();
    let line = |kind: &str, payload: serde_json::Value| json!({ "timestamp": "2026-11-01T10:00:00Z", "type": kind, "payload": payload }).to_string();
    fs::write(&rollout, [
        line("session_meta", json!({ "id": "thread-w", "cwd": cwd, "timestamp": "2026-11-01T10:00:00Z", "source": "exec" })),
        line("event_msg", json!({ "type": "item_completed", "item": { "type": "UserMessage", "id": "u1", "content": [{ "type": "text", "text": "remember HERON-2" }] } })),
        line("event_msg", json!({ "type": "item_completed", "item": { "type": "AgentMessage", "id": "a1", "content": [{ "type": "text", "text": "OK" }] } })),
    ].join("\n")).unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(scratch.path()));
    let request = DiscoveryRequest {
        provider: crate::codex_import::PROVIDER.into(),
        approved_roots: vec![work.to_string_lossy().into_owned()],
        selected_export: None,
        source_version: None,
        schema_version: None,
        format_versions: std::collections::BTreeMap::new(),
    };
    let discovery = CodexImporter.discover_with_homes(&request, std::slice::from_ref(&work)).unwrap();
    let selection = DiscoverySelection { artifact_ids: discovery.artifacts.iter().map(|a| a.artifact_id.clone()).collect() };
    let normalized: Vec<_> = CodexImporter.preview(&discovery, &selection).unwrap().into_iter().map(|c| CodexImporter.normalize(c).unwrap()).collect();
    let imported = normalized[0].deterministic_bridge_id.clone();
    let db = core.db.lock().unwrap();
    let plan = ImportPlan {
        selected_candidate_ids: normalized.iter().map(|c| c.candidate.candidate_id.clone()).collect(),
        conflict_policy: ConflictPolicy::Skip,
        setup_activation_policy: SetupActivationPolicy::Disabled,
        memory_scope: None,
        dry_run: false,
        created_at: "2026-11-20T10:00:00Z".into(),
    };
    assert_eq!(commit_import(&db, &normalized, &plan).unwrap().imported, 1);
    add_accounts(&db, "codex", json!([{ "id": "work", "label": "Work", "homePath": work.to_string_lossy() }]));
    let host = HostHomes { home: home.clone(), claude_config_dir: None, codex_home: None, xdg_data_home: None };

    let plan = plan_in(&db, &imported, &sign_in_homes_with(&db, &host).unwrap()).unwrap();

    assert_eq!(plan, Plan { mode: NATIVE, reason: None, native: Some(("thread-w".into(), Some("work".into()))) });
}


impl Fixture {
    fn continue_native(&self, session: &str) -> Result<(String, Plan), BridgeError> {
        let homes = SignInHomes::claude_only(&self.own_login());
        let roots = vec![self.home.clone()];
        continue_native_in(&self.core, "claude", session, &homes, &|_| roots.clone())
    }
    fn say_more(&self) {
        let cwd = self.cwd.to_string_lossy().into_owned();
        let more = json!({"type":"user","uuid":"u2","parentUuid":"a1","sessionId":SESSION,"timestamp":"2026-11-01T10:05:00Z","cwd":cwd,"message":{"role":"user","content":"now the logout"}});
        let mut text = fs::read_to_string(self.transcript()).unwrap();
        text.push('\n');
        text.push_str(&more.to_string());
        fs::write(self.transcript(), text).unwrap();
    }
    fn head(&self, id: &str) -> (Option<String>, String) {
        self.core.db.lock().unwrap().query_row(
            "SELECT s.provider_session_id,h.restoration_mode FROM sessions s JOIN session_heads h ON h.session_id=s.id WHERE s.id=?1",
            params![id], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap()
    }
    fn marked_as_bridges_own(&self) -> bool {
        self.core.db.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM bridge_native_sessions WHERE native_key=?1)",
            params![format!("claude:{SESSION}")], |row| row.get(0),
        ).unwrap()
    }
    /// What the first start records once the agent has copied its session.
    fn fork_started(&self, id: &str, new_session: &str) {
        let db = self.core.db.lock().unwrap();
        db.execute("UPDATE sessions SET provider_session_id=?2 WHERE id=?1", params![id, new_session]).unwrap();
        db.execute("UPDATE session_heads SET restoration_mode='native',native_provider_session_id=?2 WHERE session_id=?1", params![id, new_session]).unwrap();
    }
}

#[test]
fn a_native_chat_continues_as_a_pending_fork_and_the_original_is_only_read() {
    let fixture = fixture();
    let before = fs::read(fixture.transcript()).unwrap();
    let (id, plan) = fixture.continue_native(SESSION).unwrap();
    assert_eq!(plan.mode, FORK);
    assert_eq!(fixture.head(&id), (Some(SESSION.into()), "native_fork".into()));
    assert_eq!(fixture.entries(&id).len(), 2, "the history is there before the first start");
    assert_eq!(fs::read(fixture.transcript()).unwrap(), before);
    assert!(!fixture.marked_as_bridges_own(), "Bridge never ran the original");
}

#[test]
fn continuing_twice_opens_the_same_chat_until_the_original_grows() {
    let fixture = fixture();
    let (first, _) = fixture.continue_native(SESSION).unwrap();
    assert_eq!(fixture.continue_native(SESSION).unwrap().0, first);
    fixture.fork_started(&first, "11111111-2222-4333-8444-555555555555");
    assert_eq!(fixture.continue_native(SESSION).unwrap().0, first, "the copy has its own session now");

    fixture.say_more();
    let (second, plan) = fixture.continue_native(SESSION).unwrap();
    assert_ne!(second, first);
    assert_eq!(plan.mode, FORK);
    assert_eq!(fixture.entries(&second).len(), 3);
    assert_eq!(fixture.entries(&first).len(), 2, "the first copy keeps what it had");
}

/// The chats the sidebar lists.
fn listed(fixture: &Fixture) -> Vec<String> {
    let db = fixture.core.db.lock().unwrap();
    let mut statement = db.prepare("SELECT id FROM sessions WHERE archived_at IS NULL ORDER BY rowid").unwrap();
    let ids = statement.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
    ids
}

#[test]
fn a_chat_that_was_not_imported_before_is_listed_once() {
    const OTHER: &str = "22222222-3333-4444-8555-666666666666";
    let fixture = fixture();
    let transcript = fs::read_to_string(fixture.transcript()).unwrap();
    let other = transcript.replace(SESSION, OTHER).replace("\"u1\"", "\"u8\"").replace("\"a1\"", "\"a8\"");
    fs::write(fixture.transcript().with_file_name(format!("{OTHER}.jsonl")), other).unwrap();

    let (copy, plan) = fixture.continue_native(OTHER).unwrap();
    assert_eq!(plan.mode, FORK);
    assert_eq!(listed(&fixture), vec![fixture.imported.clone(), copy.clone()]);
    assert_eq!(fixture.continue_native(OTHER).unwrap().0, copy, "its history is still known");
    assert_eq!(listed(&fixture), vec![fixture.imported.clone(), copy]);
}

#[test]
fn a_chat_the_person_imported_stays_listed_and_a_newer_import_of_it_is_not() {
    let fixture = fixture();
    let (first, _) = fixture.continue_native(SESSION).unwrap();
    assert_eq!(listed(&fixture), vec![fixture.imported.clone(), first.clone()]);
    fixture.say_more();
    let (second, _) = fixture.continue_native(SESSION).unwrap();
    assert_eq!(listed(&fixture), vec![fixture.imported.clone(), first, second]);
}

#[test]
fn an_agent_turned_off_in_bridge_is_refused_before_anything_is_written() {
    let fixture = fixture();
    {
        let db = fixture.core.db.lock().unwrap();
        let mut config = crate::agent_config::state(&db).unwrap().harnesses.into_iter().find(|item| item.id == "claude").unwrap();
        config.enabled = false;
        crate::agent_config::save_harness(&db, config).unwrap();
    }
    let before = listed(&fixture);
    let error = fixture.continue_native(SESSION).unwrap_err().to_string();
    assert!(error.contains("Claude Code is turned off in Bridge"), "{error}");
    assert_eq!(listed(&fixture), before);
}

#[test]
fn a_grown_chat_is_copied_again_while_the_first_copy_still_waits() {
    let fixture = fixture();
    let (first, _) = fixture.continue_native(SESSION).unwrap();
    fixture.say_more();
    let (second, _) = fixture.continue_native(SESSION).unwrap();
    assert_ne!(second, first);
    assert_eq!(fixture.entries(&second).len(), 3);
}

#[test]
fn a_copy_gets_the_access_the_person_chose_for_new_chats() {
    use bridge_protocol::messages::{ChatAccess, ChatDefaults, SaveChatDefaultsParams};
    for access in [ChatAccess::Ask, ChatAccess::Full] {
        let fixture = fixture();
        crate::api::save_chat_defaults(&fixture.core, &SaveChatDefaultsParams {
            project_id: None,
            expected_revision: 0,
            defaults: ChatDefaults { access: Some(access), ..ChatDefaults::default() },
        }).unwrap();
        let (copy, _) = fixture.continue_native(SESSION).unwrap();
        let db = fixture.core.db.lock().unwrap();
        assert_eq!(crate::chat_defaults::root_write_mode(&db, &copy).unwrap(), Some(crate::chat_defaults::access_write_mode(access)));
    }
}

#[test]
fn a_copy_keeps_the_model_its_agent_ran_and_a_new_choice_is_checked() {
    let fixture = fixture();
    let (copy, _) = fixture.continue_native(SESSION).unwrap();
    let mut descriptor: crate::model::AdapterDescriptor = serde_json::from_value(json!({
        "id": "claude", "label": "Claude Code", "available": true, "authState": "unknown", "capabilities": [],
        "sandboxModes": ["workspace_write", "danger_full_access"], "defaultModel": "current",
        "models": [{ "id": "current", "label": "Current", "tier": "standard", "defaultForTier": true, "supportedEffortLevels": [] }],
    })).unwrap();
    let db = fixture.core.db.lock().unwrap();
    let ran: Option<String> = db.query_row("SELECT model FROM sessions WHERE id=?1", params![copy], |row| row.get(0)).unwrap();
    let launch = |model: Option<&str>, descriptor: &crate::model::AdapterDescriptor| {
        crate::chat_defaults::validate_launch(&db, std::slice::from_ref(descriptor), &copy, "claude", model, None)
    };
    assert!(launch(ran.as_deref(), &descriptor).unwrap());
    assert!(launch(Some("not-a-model"), &descriptor).is_err());
    descriptor.sandbox_modes.clear();
    assert!(launch(ran.as_deref(), &descriptor).is_err(), "access is still checked");
}

#[test]
fn an_archived_copy_is_not_reopened() {
    let fixture = fixture();
    let (first, _) = fixture.continue_native(SESSION).unwrap();
    fixture.core.db.lock().unwrap().execute("UPDATE sessions SET archived_at='2026-11-02T00:00:00Z' WHERE id=?1", params![first]).unwrap();
    assert_ne!(fixture.continue_native(SESSION).unwrap().0, first);
}

#[test]
fn a_session_a_bridge_chat_runs_opens_that_chat() {
    let fixture = fixture();
    let homes = SignInHomes::claude_only(&fixture.own_login());
    let running = {
        let db = fixture.core.db.lock().unwrap();
        let plan = plan_in(&db, &fixture.imported, &homes).unwrap();
        assert_eq!(plan.mode, NATIVE);
        continue_in(&db, &fixture.imported, &plan).unwrap()
    };
    let (opened, plan) = fixture.continue_native(SESSION).unwrap();
    assert_eq!((opened, plan.mode), (running, NATIVE));
}

#[test]
fn an_archived_chat_bridge_ran_comes_back_instead_of_a_copy() {
    let fixture = fixture();
    let homes = SignInHomes::claude_only(&fixture.own_login());
    let ran = {
        let db = fixture.core.db.lock().unwrap();
        let plan = plan_in(&db, &fixture.imported, &homes).unwrap();
        let id = continue_in(&db, &fixture.imported, &plan).unwrap();
        db.execute("UPDATE sessions SET archived_at='2026-11-02T00:00:00Z' WHERE id=?1", params![id]).unwrap();
        id
    };
    assert_eq!(fixture.continue_native(SESSION).unwrap().0, ran);
    let archived: Option<String> = fixture.core.db.lock().unwrap().query_row("SELECT archived_at FROM sessions WHERE id=?1", params![ran], |row| row.get(0)).unwrap();
    assert_eq!(archived, None);
}

#[test]
fn a_pending_copy_never_counts_as_running_the_original() {
    let fixture = fixture();
    let (copy, _) = fixture.continue_native(SESSION).unwrap();
    // Picking a model writes the agent and its session again.
    fixture.core.db.lock().unwrap()
        .execute("UPDATE sessions SET harness='claude', provider_session_id=provider_session_id, model='opus' WHERE id=?1", params![copy]).unwrap();
    assert!(!fixture.marked_as_bridges_own());
    assert_eq!(fixture.plan(&fixture.own_login()).mode, NATIVE, "the imported chat still continues natively");
    fixture.say_more();
    assert_ne!(fixture.continue_native(SESSION).unwrap().0, copy);
}

#[test]
fn a_database_from_before_copies_learns_to_tell_them_apart() {
    let fixture = fixture();
    let db = fixture.core.db.lock().unwrap();
    db.execute_batch("DROP TRIGGER bridge_native_sessions_on_update; DROP TRIGGER bridge_native_sessions_on_fork;").unwrap();
    let transaction = db.unchecked_transaction().unwrap();
    crate::external_import::install_import_native_identity(&transaction).unwrap();
    crate::external_import::install_pending_fork_identity(&transaction).unwrap();
    transaction.commit().unwrap();
    drop(db);
    let (copy, _) = fixture.continue_native(SESSION).unwrap();
    assert!(!fixture.marked_as_bridges_own());
    fixture.fork_started(&copy, "11111111-2222-4333-8444-555555555555");
    assert!(!fixture.marked_as_bridges_own());
}

#[test]
fn a_made_copy_records_its_own_session_as_bridges() {
    let fixture = fixture();
    let (copy, _) = fixture.continue_native(SESSION).unwrap();
    let own = "11111111-2222-4333-8444-555555555555";
    fixture.fork_started(&copy, own);
    let recorded: Vec<String> = {
        let db = fixture.core.db.lock().unwrap();
        let mut statement = db.prepare("SELECT native_key FROM bridge_native_sessions WHERE session_id=?1").unwrap();
        let keys = statement.query_map(params![copy], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
        keys
    };
    assert_eq!(recorded, [format!("claude:{own}")]);
}

#[test]
fn a_fork_from_an_earlier_message_or_to_another_agent_is_not_the_copy() {
    let fixture = fixture();
    let (copy, _) = fixture.continue_native(SESSION).unwrap();
    for change in [
        "UPDATE sessions SET harness='codex' WHERE id=?1",
        "UPDATE sessions SET harness='claude', fork_parent_entry_id=(SELECT id FROM session_entries WHERE session_id=sessions.fork_parent_session_id ORDER BY sequence LIMIT 1) WHERE id=?1",
    ] {
        fixture.core.db.lock().unwrap().execute(change, params![copy]).unwrap();
        let other = fixture.continue_native(SESSION).unwrap().0;
        assert_ne!(other, copy, "{change}");
        fixture.core.db.lock().unwrap().execute("UPDATE sessions SET archived_at='2026-11-02T00:00:00Z' WHERE id=?1", params![other]).unwrap();
    }
}

#[test]
fn a_claude_copy_that_was_never_made_is_copied_again_or_starts_from_history() {
    let fixture = fixture();
    let (copy, _) = fixture.continue_native(SESSION).unwrap();
    let next = |id: &str| unmade_claude_copy(&fixture.core.db.lock().unwrap(), id).unwrap();
    let again = || Some(ClaudeCopy::Fork(SESSION.into()));
    assert_eq!(next(&copy), again());
    assert_eq!(next(&fixture.imported), None);

    // The process started under an id of its own and ended before its first turn.
    let own = "11111111-2222-4333-8444-555555555555";
    fixture.fork_started(&copy, own);
    assert_eq!(next(&copy), again());

    let transcript = fs::read(fixture.transcript()).unwrap();
    fs::remove_file(fixture.transcript()).unwrap();
    assert_eq!(next(&copy), Some(ClaudeCopy::History), "nothing is left to copy");
    fs::write(fixture.transcript(), transcript).unwrap();

    let say = |kind: &str, subtype: &str| {
        let mut event = crate::agent::NormalizedEvent::new(kind);
        event.data = json!({ "type": "system", "subtype": subtype, "session_id": own });
        crate::store::session_event(&fixture.core.db.lock().unwrap(), &copy, &event, &json!({ "adapter": "claude" })).unwrap();
    };
    say("session.started", "session_ready");
    assert_eq!(next(&copy), again(), "ready is not made");
    say("session.started", "init");
    assert_eq!(next(&copy), None, "Claude Code made it, so it resumes");

    let resumed = {
        let db = fixture.core.db.lock().unwrap();
        let plan = plan_in(&db, &fixture.imported, &SignInHomes::claude_only(&fixture.own_login())).unwrap();
        assert_eq!(plan.mode, NATIVE);
        continue_in(&db, &fixture.imported, &plan).unwrap()
    };
    assert_eq!(next(&resumed), None, "a chat that resumes the original is not a copy of it");
}

#[test]
fn a_chat_whose_folder_is_gone_continues_from_its_history() {
    let fixture = fixture();
    fs::remove_dir_all(&fixture.cwd).unwrap();
    let (id, plan) = fixture.continue_native(SESSION).unwrap();
    assert_eq!(plan.mode, HISTORY);
    assert!(plan.reason.is_some());
    assert_eq!(fixture.head(&id).0, None, "nothing to fork, so no session is named");
    assert_eq!(fixture.entries(&id).len(), 2);
}

#[test]
fn a_chat_that_cannot_be_read_says_so_instead_of_opening_the_old_copy() {
    let fixture = fixture();
    let (copy, _) = fixture.continue_native(SESSION).unwrap();
    fs::write(fixture.transcript(), "not a transcript\n").unwrap();
    let error = fixture.continue_native(SESSION).unwrap_err().to_string();
    assert!(error.contains("couldn't bring over this Claude Code chat"), "{error}");
    assert_eq!(fixture.entries(&copy).len(), 2);
}

#[test]
fn an_unknown_chat_agent_or_id_is_refused_and_writes_nothing() {
    let fixture = fixture();
    let sessions = |fixture: &Fixture| -> i64 { fixture.core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0)).unwrap() };
    let before = sessions(&fixture);
    let missing = fixture.continue_native("00000000-0000-4000-8000-000000000000").unwrap_err().to_string();
    assert!(missing.contains("couldn't find this Claude Code chat"), "{missing}");
    for id in ["", "../x", "a/b", "--flag", "a b", "é", &"a".repeat(129)] {
        assert!(!is_native_session_id(id), "{id}");
        assert!(fixture.continue_native(id).is_err(), "{id}");
    }
    for id in [SESSION, "ses_01hzy", &"a".repeat(128)] {
        assert!(is_native_session_id(id), "{id}");
    }
    let homes = SignInHomes::default();
    assert!(continue_native_in(&fixture.core, "cursor", SESSION, &homes, &|_| Vec::new()).is_err());
    assert_eq!(sessions(&fixture), before);
}

/// A Codex home with one thread, as Codex writes it: one item to a line.
struct Codex {
    _root: tempfile::TempDir,
    core: Arc<BridgeCore>,
    home: PathBuf,
    rollout: PathBuf,
}

const THREAD: &str = "33333333-4444-4555-8666-777777777777";

impl Codex {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().canonicalize().unwrap().join("codex");
        let cwd = root.path().canonicalize().unwrap().join("work/app");
        fs::create_dir_all(&cwd).unwrap();
        let rollout = home.join(format!("sessions/2026/11/01/rollout-2026-11-01T10-00-00-{THREAD}.jsonl"));
        fs::create_dir_all(rollout.parent().unwrap()).unwrap();
        let meta = json!({ "timestamp": "2026-11-01T10:00:00Z", "type": "session_meta", "payload": { "id": THREAD, "cwd": cwd, "timestamp": "2026-11-01T10:00:00Z", "source": "cli" } });
        fs::write(&rollout, format!("{meta}\n")).unwrap();
        let core = Arc::new(BridgeCore::for_tests(&root.path().join("data")));
        Self { _root: root, core, home, rollout }
    }
    fn write(&self, kind: &str, text: &str) {
        let held = fs::read_to_string(&self.rollout).unwrap();
        let id = format!("i{}", held.lines().count());
        let item = json!({ "type": kind, "id": id, "content": [{ "type": "text", "text": text }] });
        let line = json!({ "timestamp": "2026-11-01T10:01:00Z", "type": "event_msg", "payload": { "type": "item_completed", "item": item } });
        fs::write(&self.rollout, format!("{held}{line}\n")).unwrap();
    }
    fn person(&self, text: &str) {
        self.write("UserMessage", text);
    }
    fn agent(&self, text: &str) {
        self.write("AgentMessage", text);
    }
    fn open(&self) -> String {
        let homes = SignInHomes { codex: vec![(None, self.home.clone())], ..SignInHomes::default() };
        continue_native_in(&self.core, "codex", THREAD, &homes, &|_| vec![self.home.clone()]).unwrap().0
    }
    fn listed(&self) -> i64 {
        self.core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM sessions WHERE archived_at IS NULL", [], |row| row.get(0)).unwrap()
    }
}

#[test]
fn asking_codex_for_the_copy_again_is_not_something_new_in_the_chat() {
    let chat = Codex::new();
    chat.person("remember HERON-2");
    chat.agent("OK");
    chat.person("$bridge");
    let copy = chat.open();
    chat.agent("Opening this chat in Bridge.");
    chat.person("[$bridge](/home/sam/.agents/skills/bridge/SKILL.md)");
    assert_eq!(chat.open(), copy);
    chat.agent("Opening this chat in Bridge.");
    chat.person("$bridge");
    assert_eq!(chat.open(), copy, "every time");
    assert_eq!(chat.listed(), 1);
}

#[test]
fn anything_else_said_in_codex_still_makes_a_new_copy() {
    for said in ["and now the logout", "$bridge now"] {
        let chat = Codex::new();
        chat.person("remember HERON-2");
        chat.agent("OK");
        chat.person("$bridge");
        let first = chat.open();
        chat.agent("Opening this chat in Bridge.");
        chat.person(said);
        chat.agent("Done.");
        chat.person("$bridge");
        let second = chat.open();
        assert_ne!(second, first, "{said}");
        chat.agent("Opening this chat in Bridge.");
        chat.person("$bridge");
        assert_eq!(chat.open(), second, "the copy that has all of it");
    }
}

#[test]
fn a_reply_that_was_still_coming_is_something_new() {
    let chat = Codex::new();
    chat.person("remember HERON-2");
    let first = chat.open();
    chat.agent("OK, and here is the plan.");
    chat.person("$bridge");
    assert_ne!(chat.open(), first);
}
