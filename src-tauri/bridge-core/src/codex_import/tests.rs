use super::*;
use crate::claude_import::ClaudeCodeImporter;
use crate::external_import::{commit_import, ConflictPolicy, ImportPlan, SetupActivationPolicy};
use rusqlite::{params, Connection};
use serde_json::json;

fn fixture_v1() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures/import/codex/v1")
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap().flatten() {
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).unwrap();
        }
    }
}

fn create_memories_sqlite(home: &Path, include_rows: bool) -> PathBuf {
    let path = home.join(memories::MEMORIES_DB_FILE);
    let conn = Connection::open(&path).unwrap();
    let schema = fs::read_to_string(fixture_v1().join("memories-schema.sql")).unwrap();
    conn.execute_batch(&schema).unwrap();
    conn.execute_batch(
        "INSERT INTO _sqlx_migrations(version,description,success,checksum,execution_time)
         VALUES(1,'memories',1,X'01',10),(2,'consolidation progress',1,X'02',10);
         INSERT INTO consolidation_progress(singleton,max_thread_count) VALUES(1,12);",
    )
    .unwrap();
    if include_rows {
        conn.execute(
            "INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,rollout_slug,generated_at)
             VALUES('11111111-1111-4111-8111-111111111111',1763373600,'Invoice totals must use half-up rounding in src/money.rs.','Fixed invoice rounding','invoice-rounding',1763373700)",
            [],
        )
        .unwrap();
    }
    path
}

fn request(root: &Path) -> DiscoveryRequest {
    DiscoveryRequest {
        provider: PROVIDER.into(),
        approved_roots: vec![root.to_string_lossy().into_owned()],
        selected_export: None,
        source_version: Some("0.159.3".into()),
        schema_version: None,
        format_versions: BTreeMap::new(),
    }
}

fn plan_for(
    candidates: &[NormalizedImportCandidate],
    conflict_policy: ConflictPolicy,
    memory_scope: Option<&str>,
) -> ImportPlan {
    ImportPlan {
        selected_candidate_ids: candidates
            .iter()
            .map(|candidate| candidate.candidate.candidate_id.clone())
            .collect(),
        conflict_policy,
        setup_activation_policy: SetupActivationPolicy::Disabled,
        memory_scope: memory_scope.map(str::to_owned),
        dry_run: false,
        created_at: "2026-11-17T12:00:00Z".into(),
    }
}

fn db_dump(db: &Connection) -> String {
    let mut out = String::new();
    let tables: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    for table in tables {
        let mut stmt = db.prepare(&format!("SELECT * FROM \"{table}\"")).unwrap();
        let cols = stmt.column_count();
        let mut rows = stmt.query([]).unwrap();
        while let Some(row) = rows.next().unwrap() {
            for idx in 0..cols {
                if let Ok(text) = row.get::<_, String>(idx) {
                    out.push_str(&text);
                    out.push('\n');
                }
            }
        }
    }
    out
}

const FORBIDDEN_DISCOVERY_SECRETS: &[&str] = &[
    "SENTINEL_AUTH_JSON_ACCESS",
    "SENTINEL_AUTH_JSON_REFRESH",
    "SENTINEL_OAUTH_LOCK_SECRET",
    "SENTINEL_LOGS_SQLITE_SECRET",
    "SENTINEL_GOALS_SQLITE",
];

const FORBIDDEN_ALL_SECRETS: &[&str] = &[
    "SENTINEL_AUTH_JSON_ACCESS",
    "SENTINEL_AUTH_JSON_REFRESH",
    "SENTINEL_OAUTH_LOCK_SECRET",
    "SENTINEL_LOGS_SQLITE_SECRET",
    "SENTINEL_PROFILE_API_KEY_VALUE",
    "SENTINEL_GITHUB_ENV_VALUE",
    "SENTINEL_GITHUB_ORG_VALUE",
    "SENTINEL_URL_PASS",
    "SENTINEL_URL_QUERY_TOKEN",
    "SENTINEL_URL_FRAGMENT_TOKEN",
    "SENTINEL_HTTP_HEADER_VALUE",
    "SENTINEL_CUSTOM_HEADER_VALUE",
    "SENTINEL_ENV_HEADER_REF",
];

fn write_forbidden_files(home: &Path) {
    fs::write(
        home.join("auth.json"),
        r#"{"tokens":{"access_token":"SENTINEL_AUTH_JSON_ACCESS","refresh_token":"SENTINEL_AUTH_JSON_REFRESH"}}"#,
    )
    .unwrap();
    fs::create_dir_all(home.join("mcp-oauth-locks")).unwrap();
    fs::write(
        home.join("mcp-oauth-locks/lock.json"),
        r#"{"secret":"SENTINEL_OAUTH_LOCK_SECRET"}"#,
    )
    .unwrap();
    fs::write(home.join("logs_2.sqlite"), b"SENTINEL_LOGS_SQLITE_SECRET").unwrap();
    fs::write(home.join("goals_1.sqlite"), b"SENTINEL_GOALS_SQLITE").unwrap();
}

fn assert_no_secrets_leaked(haystack: &str, secrets: &[&str], where_checked: &str) {
    for forbidden in secrets {
        assert!(!haystack.contains(forbidden), "leaked {forbidden} in {where_checked}");
    }
}

type SessionRow = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    i64,
);

fn session_by_native(db: &Connection, key: &str) -> SessionRow {
    db.query_row(
        "SELECT s.id, s.title, s.cwd, s.model, s.parent_session_id, s.fork_parent_session_id, s.archived_at, COALESCE(s.depth,0)
         FROM sessions s
         JOIN import_native_sessions n ON n.session_id = s.id
         WHERE n.native_key = ?1",
        params![key],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?)),
    )
    .unwrap()
}

fn assert_v1_chats(db: &Connection) {
    let (main_id, main_title, main_cwd, main_model, main_parent, main_fork, main_archived, main_depth) =
        session_by_native(db, "codex:11111111-1111-4111-8111-111111111111");
    assert_eq!(main_title.as_deref(), Some("Fix invoice rounding"));
    assert_eq!(main_cwd.as_deref(), Some("/work/invoice-app"));
    assert_eq!(main_model.as_deref(), Some("gpt-5.4"));
    assert_eq!((main_parent, main_fork, main_archived, main_depth), (None, None, None, 0));

    let tool_count: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM session_entries WHERE session_id=?1 AND kind='tool.completed'",
            params![main_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(tool_count, 6, "2 commands + file change + mcp + image view + web search");

    let (_, fork_title, _, _, fork_parent_agent, fork_parent_branch, fork_archived, fork_depth) =
        session_by_native(db, "codex:22222222-2222-4222-8222-222222222222");
    assert_eq!(fork_title.as_deref(), Some("Try banker rounding"));
    assert_eq!(fork_parent_agent, None, "a fork is not a delegated worker/subagent");
    assert_eq!(fork_parent_branch.as_deref(), Some(main_id.as_str()), "fork links to parent session");
    assert_eq!((fork_archived, fork_depth), (None, 0));

    let (_, sub_title, _, _, sub_parent_agent, sub_fork_parent, _, sub_depth) =
        session_by_native(db, "codex:33333333-3333-4333-8333-333333333333");
    assert_eq!(sub_title.as_deref(), Some("Auditor"));
    assert_eq!(sub_parent_agent.as_deref(), Some(main_id.as_str()));
    assert_eq!((sub_fork_parent, sub_depth), (None, 1));

    let (_, _, arch_cwd, arch_model, _, _, arch_at, _) =
        session_by_native(db, "codex:44444444-4444-4444-8444-444444444444");
    assert_eq!(arch_cwd.as_deref(), Some("/work/billing-api"));
    assert_eq!(arch_model.as_deref(), Some("gpt-5.3"));
    assert!(arch_at.is_some(), "archived session must be archived");
}

fn assert_v1_memories(db: &Connection) {
    let memories_rows: Vec<(String, String)> = db
        .prepare("SELECT provenance, body FROM memory_records ORDER BY body")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(memories_rows.len(), 2, "markdown memory + memories_1.sqlite row: {memories_rows:?}");
    assert!(memories_rows.iter().all(|(prov, _)| prov == "codex:memory"));
    assert!(memories_rows[0].1.contains("half-up rounding"));
    assert!(memories_rows[1].1.contains("invoice-app repository"));
}

fn assert_v1_setup(db: &Connection) {
    let setup_rows: Vec<(String, String, String, String)> = db
        .prepare("SELECT candidate_kind, title, activation_state, payload FROM import_setup_candidates ORDER BY candidate_kind, title")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(setup_rows.iter().all(|(_, _, state, _)| state == "disabled"));
    let kinds: Vec<(&str, &str)> = setup_rows
        .iter()
        .map(|(k, t, _, _)| (k.as_str(), t.as_str()))
        .collect();
    assert_eq!(
        kinds,
        vec![
            ("instruction", "AGENTS.md"),
            ("mcp_server", "events"),
            ("mcp_server", "github"),
            ("mcp_server", "remote_api"),
            ("preference", "Codex: model"),
            ("preference", "Codex: model_reasoning_effort"),
            ("prompt", "review"),
            ("provider_instance", "fast"),
            ("rule", "default.rules"),
            ("skill", "deploy"),
        ]
    );
    let mcp_payload = |name: &str| -> Value {
        let raw = &setup_rows
            .iter()
            .find(|(k, t, _, _)| k == "mcp_server" && t == name)
            .unwrap()
            .3;
        serde_json::from_str(raw).unwrap()
    };
    let github_cfg = &mcp_payload("github")["config"];
    assert_eq!(github_cfg["command"], "npx");
    assert_eq!(github_cfg["envKeys"], json!(["GITHUB_ORG", "GITHUB_TOKEN"]));
    assert_eq!(mcp_payload("events")["config"]["url"], "https://events.example.test/sse");
    let remote_cfg = &mcp_payload("remote_api")["config"];
    assert_eq!(remote_cfg["url"], "https://api.example.test/mcp");
    assert_eq!(remote_cfg["envKeys"], json!(["REMOTE_API_BEARER"]));
    assert_eq!(
        remote_cfg["headerKeys"],
        json!(["Authorization", "X-Custom-Header", "X-Env-Auth"])
    );
}

/// Active, archived, forked and subagent chats from the v1 fixture import with
/// titles, cwd, model, tool calls, fork branch linkage, and idempotent re-import.
#[test]
fn fixture_v1_imports_active_archived_fork_subagent_memories_and_setup() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".codex");
    copy_dir(&fixture_v1(), &home);
    create_memories_sqlite(&home, true);
    write_forbidden_files(&home);
    // The skills Codex installs for itself are not the person's.
    fs::create_dir_all(home.join("skills/.system/imagegen")).unwrap();
    fs::write(home.join("skills/.system/imagegen/SKILL.md"), "# Codex's own").unwrap();

    let discovery = CodexImporter
        .discover_with_homes(&request(&home), std::slice::from_ref(&home))
        .unwrap();
    assert!(
        discovery
            .diagnostics
            .iter()
            .any(|diag| diag.code == "codex_automations_not_imported"),
        "expected goals/automations diagnostic: {:?}",
        discovery.diagnostics
    );
    assert_no_secrets_leaked(
        &serde_json::to_string(&discovery).unwrap(),
        FORBIDDEN_DISCOVERY_SECRETS,
        "discovery",
    );

    let selection = DiscoverySelection {
        artifact_ids: discovery
            .artifacts
            .iter()
            .map(|artifact| artifact.artifact_id.clone())
            .collect(),
    };
    let preview = CodexImporter.preview(&discovery, &selection).unwrap();
    assert!(
        preview.iter().all(|candidate| candidate.kind != CandidateKind::Unsupported),
        "unexpected unsupported candidates: {preview:#?}"
    );
    assert_no_secrets_leaked(
        &serde_json::to_string(&preview).unwrap(),
        FORBIDDEN_ALL_SECRETS,
        "preview",
    );

    let normalized: Vec<_> = preview
        .into_iter()
        .map(|candidate| CodexImporter.normalize(candidate).unwrap())
        .collect();
    let db = crate::store::open(Path::new(":memory:")).unwrap();
    let plan = plan_for(&normalized, ConflictPolicy::ImportAlongside, Some("account:local"));
    let commit = commit_import(&db, &normalized, &plan).unwrap();
    assert_eq!(commit.imported as usize, normalized.len(), "{commit:?}");

    assert_v1_chats(&db);
    assert_v1_memories(&db);
    assert_v1_setup(&db);
    assert_no_secrets_leaked(&db_dump(&db), FORBIDDEN_ALL_SECRETS, "Bridge DB");

    let again = commit_import(&db, &normalized, &plan).unwrap();
    assert_eq!((again.imported, again.skipped), (0, normalized.len() as u32));
}

/// A forked thread imported in a later batch (after its parent is already in
/// the DB) still links `fork_parent_session_id` to its parent.
#[test]
fn fork_in_a_later_batch_attaches_to_existing_parent() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".codex");
    copy_dir(&fixture_v1(), &home);
    let discovery = CodexImporter
        .discover_with_homes(&request(&home), std::slice::from_ref(&home))
        .unwrap();
    let artifact_for = |needle: &str| {
        discovery
            .artifacts
            .iter()
            .find(|a| a.canonical_source_ref.contains(needle))
            .unwrap()
            .artifact_id
            .clone()
    };

    let db = crate::store::open(Path::new(":memory:")).unwrap();
    // Batch 1: parent only.
    let parent_cands: Vec<_> = CodexImporter
        .preview(
            &discovery,
            &DiscoverySelection {
                artifact_ids: vec![artifact_for("11111111-1111-4111-8111-111111111111")],
            },
        )
        .unwrap()
        .into_iter()
        .map(|c| CodexImporter.normalize(c).unwrap())
        .collect();
    commit_import(&db, &parent_cands, &plan_for(&parent_cands, ConflictPolicy::Skip, None)).unwrap();

    // Batch 2: fork only.
    let fork_cands: Vec<_> = CodexImporter
        .preview(
            &discovery,
            &DiscoverySelection {
                artifact_ids: vec![artifact_for("22222222-2222-4222-8222-222222222222")],
            },
        )
        .unwrap()
        .into_iter()
        .map(|c| CodexImporter.normalize(c).unwrap())
        .collect();
    commit_import(&db, &fork_cands, &plan_for(&fork_cands, ConflictPolicy::Skip, None)).unwrap();

    let (parent_id, fork_parent_id): (String, Option<String>) = db
        .query_row(
            "SELECT p.session_id, f.fork_parent_session_id
             FROM import_native_sessions p
             JOIN import_native_sessions fn ON fn.native_key = 'codex:22222222-2222-4222-8222-222222222222'
             JOIN sessions f ON f.id = fn.session_id
             WHERE p.native_key = 'codex:11111111-1111-4111-8111-111111111111'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(fork_parent_id.as_deref(), Some(parent_id.as_str()));
}

/// When Codex copied the Claude Code chat below into a thread of its own.
const COPIED_AT: &str = "2026-11-01T10:05:00Z";

/// A Claude Code chat and Codex's copy of it, made as Codex makes one: the
/// original's turns replayed, user turn included, all stamped at [`COPIED_AT`].
/// `continued_in_codex` adds a turn typed into the copy two minutes later.
fn write_external_import_fixture(root: &Path, continued_in_codex: bool) -> (PathBuf, PathBuf) {
    let claude = root.join(".claude");
    let claude_session = claude.join("projects/-work-app/claude-sess-1.jsonl");
    fs::create_dir_all(claude_session.parent().unwrap()).unwrap();
    let claude_lines = [
        json!({"type":"user","uuid":"cu1","sessionId":"claude-sess-1","timestamp":"2026-11-01T10:00:00Z","cwd":"/work/app","message":{"role":"user","content":"Fix the auth bug"}}).to_string(),
        json!({"type":"assistant","uuid":"ca1","sessionId":"claude-sess-1","timestamp":"2026-11-01T10:00:05Z","message":{"role":"assistant","content":[{"type":"text","text":"Fixed auth."}]}}).to_string(),
    ]
    .join("\n");
    fs::write(&claude_session, claude_lines).unwrap();

    let codex = root.join(".codex");
    let codex_rollout = codex.join("sessions/2026/11/01/rollout-2026-11-01T10-05-00-55555555-5555-4555-8555-555555555555.jsonl");
    fs::create_dir_all(codex_rollout.parent().unwrap()).unwrap();
    let mut codex_lines = vec![
        json!({"timestamp":COPIED_AT,"type":"session_meta","payload":{"id":"55555555-5555-4555-8555-555555555555","cwd":"/work/app","timestamp":COPIED_AT,"source":"cli"}}).to_string(),
        json!({"timestamp":"2026-11-01T10:05:00.100Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"Fix the auth bug"}]}}}).to_string(),
        json!({"timestamp":"2026-11-01T10:05:00.200Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"a1","content":[{"type":"text","text":"Fixed auth."}]}}}).to_string(),
    ];
    if continued_in_codex {
        codex_lines.extend([
            json!({"timestamp":"2026-11-01T10:07:00Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u2","content":[{"type":"text","text":"Now add a regression test"}]}}}).to_string(),
            json!({"timestamp":"2026-11-01T10:07:30Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"a2","content":[{"type":"text","text":"Added the test."}]}}}).to_string(),
        ]);
    }
    fs::write(&codex_rollout, codex_lines.join("\n")).unwrap();
    fs::write(
        codex.join("external_agent_session_imports.json"),
        json!({
            "records": [{
                "imported_thread_id": "55555555-5555-4555-8555-555555555555",
                "source_path": claude_session.canonicalize().unwrap().to_string_lossy(),
                "content_sha256": "abc123",
                "imported_at": DateTime::parse_from_rfc3339(COPIED_AT).unwrap().timestamp()
            }]
        })
        .to_string(),
    )
    .unwrap();
    (claude, codex)
}

fn claude_chats(claude_dir: &Path) -> Vec<NormalizedImportCandidate> {
    let discovery = ClaudeCodeImporter
        .discover_with_homes(
            &DiscoveryRequest {
                provider: crate::claude_import::PROVIDER.into(),
                approved_roots: vec![claude_dir.to_string_lossy().into_owned()],
                selected_export: None,
                source_version: None,
                schema_version: None,
                format_versions: BTreeMap::new(),
            },
            &[claude_dir.to_path_buf()],
        )
        .unwrap();
    conversations(&ClaudeCodeImporter, &discovery)
}

fn codex_chats(codex_dir: &Path) -> Vec<NormalizedImportCandidate> {
    let discovery = CodexImporter
        .discover_with_homes(&request(codex_dir), &[codex_dir.to_path_buf()])
        .unwrap();
    conversations(&CodexImporter, &discovery)
}

fn conversations(
    importer: &dyn ExternalHarnessImporter,
    discovery: &DiscoveryResult,
) -> Vec<NormalizedImportCandidate> {
    let artifact_ids = discovery
        .artifacts
        .iter()
        .filter(|artifact| artifact.kind == CandidateKind::Conversation)
        .map(|artifact| artifact.artifact_id.clone())
        .collect();
    importer
        .preview(discovery, &DiscoverySelection { artifact_ids })
        .unwrap()
        .into_iter()
        .filter(|candidate| candidate.kind == CandidateKind::Conversation)
        .map(|candidate| importer.normalize(candidate).unwrap())
        .collect()
}

fn commit(
    db: &Connection,
    candidates: &[NormalizedImportCandidate],
    policy: ConflictPolicy,
) -> crate::external_import::ImportCommit {
    commit_import(db, candidates, &plan_for(candidates, policy, None)).unwrap()
}

fn imported_chats(db: &Connection) -> i64 {
    db.query_row("SELECT COUNT(*) FROM sessions WHERE kind='imported'", [], |row| row.get(0))
        .unwrap()
}

/// A Codex copy nobody typed into adds nothing to its original: left out
/// while the original is there, a duplicate once only Bridge has it.
#[test]
fn an_untouched_codex_copy_comes_over_once_through_its_original() {
    let tmp = tempfile::tempdir().unwrap();
    let (claude_dir, codex_dir) = write_external_import_fixture(tmp.path(), false);
    assert!(codex_chats(&codex_dir).is_empty(), "the replayed user turn is not a continuation");

    let db = crate::store::open(Path::new(":memory:")).unwrap();
    let original = commit(&db, &claude_chats(&claude_dir), ConflictPolicy::Skip);
    assert_eq!(original.imported, 1);

    // The original file is gone now; the copy is its only trace on disk.
    fs::remove_dir_all(&claude_dir).unwrap();
    let copy = codex_chats(&codex_dir);
    assert_eq!(copy.len(), 1);
    let again = commit(&db, &copy, ConflictPolicy::Skip);
    assert_eq!((again.imported, again.skipped, again.changed), (0, 1, 0));
    assert_eq!(imported_chats(&db), 1);
}

/// A copy someone went on with in Codex holds turns its original lacks.
/// Whichever comes first, the conversation is one chat and no turn is lost.
#[test]
fn a_codex_copy_continued_after_the_copy_is_never_dropped() {
    let tmp = tempfile::tempdir().unwrap();
    let (claude_dir, codex_dir) = write_external_import_fixture(tmp.path(), true);
    let claude = claude_chats(&claude_dir);
    let codex = codex_chats(&codex_dir);
    assert_eq!(codex.len(), 1);

    // Original first: the copy is a changed chat, not a duplicate.
    let db_a = crate::store::open(Path::new(":memory:")).unwrap();
    let original = commit(&db_a, &claude, ConflictPolicy::Skip);
    let skipped = commit(&db_a, &codex, ConflictPolicy::Skip);
    assert_eq!((skipped.imported, skipped.skipped, skipped.changed), (0, 0, 1));
    let revision = commit(&db_a, &codex, ConflictPolicy::ImportAsNewHistoricalRevision);
    assert_eq!(revision.imported, 1);
    assert_eq!(
        revision.candidate_results[0].revision_of.as_deref(),
        original.created_bridge_ids.first().map(String::as_str),
        "the continuation is a new revision of the original chat"
    );

    // Copy first: everything in the original is already in the copy.
    let db_b = crate::store::open(Path::new(":memory:")).unwrap();
    assert_eq!(commit(&db_b, &codex, ConflictPolicy::Skip).imported, 1);
    let original = commit(&db_b, &claude, ConflictPolicy::Skip);
    assert_eq!((original.imported, original.skipped, original.changed), (0, 1, 0));
    assert_eq!(imported_chats(&db_b), 1);
}

/// An original someone went on with after Codex copied it is not a
/// duplicate of the copy Bridge already has.
#[test]
fn an_original_continued_after_its_copy_is_changed_not_a_duplicate() {
    let tmp = tempfile::tempdir().unwrap();
    let (claude_dir, codex_dir) = write_external_import_fixture(tmp.path(), true);
    let claude_session = claude_dir.join("projects/-work-app/claude-sess-1.jsonl");
    let mut lines = fs::read_to_string(&claude_session).unwrap();
    lines.push('\n');
    lines.push_str(&json!({"type":"user","uuid":"cu2","sessionId":"claude-sess-1","timestamp":"2026-11-01T10:10:00Z","message":{"role":"user","content":"Also check logout"}}).to_string());
    fs::write(&claude_session, lines).unwrap();

    let db = crate::store::open(Path::new(":memory:")).unwrap();
    assert_eq!(commit(&db, &codex_chats(&codex_dir), ConflictPolicy::Skip).imported, 1);
    let original = commit(&db, &claude_chats(&claude_dir), ConflictPolicy::Skip);
    assert_eq!((original.imported, original.skipped, original.changed), (0, 0, 1));
}

/// A chat removed from Bridge no longer stands in for the other side.
#[test]
fn a_removed_chat_does_not_block_its_copy_or_original() {
    let tmp = tempfile::tempdir().unwrap();
    let (claude_dir, codex_dir) = write_external_import_fixture(tmp.path(), true);
    let db = crate::store::open(Path::new(":memory:")).unwrap();
    assert_eq!(commit(&db, &codex_chats(&codex_dir), ConflictPolicy::Skip).imported, 1);
    // Removed as a purge removes it; its source rows stay behind.
    db.execute_batch("PRAGMA foreign_keys=OFF; DELETE FROM sessions WHERE kind='imported';")
        .unwrap();
    assert_eq!(commit(&db, &claude_chats(&claude_dir), ConflictPolicy::Skip).imported, 1);
}

/// Codex's own skills (`skills/.system`) and a project's `AGENTS.md` are not
/// the person's global setup.
#[test]
fn codex_own_skills_and_a_projects_agents_md_stay_out() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".codex");
    fs::create_dir_all(home.join("skills/.system/imagegen")).unwrap();
    fs::write(home.join("skills/.system/imagegen/SKILL.md"), "# Codex's own").unwrap();
    fs::create_dir_all(home.join("skills/deploy")).unwrap();
    fs::write(home.join("skills/deploy/SKILL.md"), "# Deploy").unwrap();
    let project = tmp.path().join("app");
    fs::create_dir_all(&project).unwrap();
    fs::write(project.join("AGENTS.md"), "Project rules").unwrap();
    let mut both = request(&home);
    both.approved_roots.push(project.to_string_lossy().into_owned());

    let discovery = CodexImporter
        .discover_with_homes(&both, std::slice::from_ref(&home))
        .unwrap();
    let labels: Vec<&str> = discovery
        .artifacts
        .iter()
        .map(|artifact| artifact.source_label.as_str())
        .collect();
    assert_eq!(labels, ["skills/deploy/SKILL.md"]);
    assert_eq!(count_non_chat_items(&home), (1, 0));
}

/// Memory schema gate fails closed on both an unknown `MEMORY_GATE` version
/// and an incompatible `memories_1.sqlite` database schema.
#[test]
fn memory_gate_rejects_unknown_schema_versions() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".codex");
    fs::create_dir_all(home.join("memories")).unwrap();
    fs::write(home.join("memories/note.md"), "Remember to run clippy.").unwrap();
    create_memories_sqlite(&home, true);

    // 1. Unknown MEMORY_GATE in discovery format_versions fails closed.
    let mut disc = CodexImporter
        .discover_with_homes(&request(&home), std::slice::from_ref(&home))
        .unwrap();
    disc.format_versions
        .insert(MEMORY_GATE.into(), "codex-memory-v999".into());
    let mem_ids: Vec<String> = disc
        .artifacts
        .iter()
        .filter(|a| a.kind == CandidateKind::Memory)
        .map(|a| a.artifact_id.clone())
        .collect();
    assert_eq!(mem_ids.len(), 2);
    let err = CodexImporter
        .preview(&disc, &DiscoverySelection { artifact_ids: mem_ids })
        .unwrap_err();
    assert!(err.to_string().contains("not allowlisted"), "{err}");

    // 2. memories_1.sqlite without _sqlx_migrations is rejected.
    let bad_dir = tempfile::tempdir().unwrap();
    let bad_home = bad_dir.path().join(".codex");
    fs::create_dir_all(&bad_home).unwrap();
    let bad_db = bad_home.join(memories::MEMORIES_DB_FILE);
    let conn = Connection::open(&bad_db).unwrap();
    conn.execute_batch("CREATE TABLE mystery(id TEXT);").unwrap();
    drop(conn);
    let err = memories::read_sqlite_memories(&bad_db).unwrap_err();
    assert!(err.to_string().contains("unrecognized"), "{err}");

    // 3. memories_1.sqlite at a newer version that renamed a required column is rejected.
    let drifted_dir = tempfile::tempdir().unwrap();
    let drifted_home = drifted_dir.path().join(".codex");
    fs::create_dir_all(&drifted_home).unwrap();
    let drifted_db = drifted_home.join(memories::MEMORIES_DB_FILE);
    let conn = Connection::open(&drifted_db).unwrap();
    conn.execute_batch(
        "CREATE TABLE _sqlx_migrations(version BIGINT PRIMARY KEY, description TEXT, success BOOLEAN);
         INSERT INTO _sqlx_migrations(version,description,success) VALUES(99,'future',1);
         CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY, renamed_memory TEXT NOT NULL);",
    )
    .unwrap();
    drop(conn);
    let disc = CodexImporter
        .discover_with_homes(&request(&drifted_home), std::slice::from_ref(&drifted_home))
        .unwrap();
    let preview = CodexImporter
        .preview(
            &disc,
            &DiscoverySelection {
                artifact_ids: disc.artifacts.iter().map(|a| a.artifact_id.clone()).collect(),
            },
        )
        .unwrap();
    assert_eq!(preview.len(), 1);
    assert_eq!(preview[0].kind, CandidateKind::Unsupported);
    assert!(
        preview[0].diagnostics[0].message.contains("stage1_outputs.raw_memory"),
        "{:?}",
        preview[0].diagnostics
    );
}

/// Every table and column `memories::read_sqlite_memories` queries matches the
/// declared `memories::READS` list and never touches any unlisted table.
#[test]
fn memories_sqlite_reader_only_queries_allowlisted_tables_and_columns() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = create_memories_sqlite(tmp.path(), true);
    crate::import_sqlite::STATEMENTS.with(|s| s.borrow_mut().clear());
    let read = memories::read_sqlite_memories(&db_path).unwrap();
    assert_eq!(read.memories.len(), 1);
    assert_eq!(read.schema_version, 2);
    assert_eq!(read.consolidation_max_thread_count, Some(12));
    let statements = crate::import_sqlite::STATEMENTS.with(|s| s.borrow().clone());
    let conn = crate::import_sqlite::open(&db_path).unwrap();
    // Filter to stage1_outputs reads when checking READS; migration + consolidation are also allowlisted.
    let stage1_only: Vec<String> = statements
        .iter()
        .filter(|sql| sql.contains("stage1_outputs"))
        .cloned()
        .collect();
    crate::import_sqlite::assert_reads_match(&memories::ALLOWED, &conn, memories::READS, &stage1_only);
}

/// Importer conformance: manifest, symlink escape rejection, provider validation,
/// and refusal to normalize unsafe/unsupported candidates.
#[test]
fn codex_importer_conformance_checks() {
    let manifest = CodexImporter.fixture_manifest();
    assert_eq!(manifest.provider, PROVIDER);
    assert_eq!(manifest.formats.len(), 3);

    // Symlink outside approved root is rejected during discovery with a diagnostic.
    let outside = tempfile::tempdir().unwrap();
    let secret_file = outside.path().join("outside.md");
    fs::write(&secret_file, "SENTINEL_OUTSIDE_FILE").unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".codex");
    fs::create_dir_all(home.join("prompts")).unwrap();
    std::os::unix::fs::symlink(&secret_file, home.join("prompts/escape.md")).unwrap();
    let disc = CodexImporter
        .discover_with_homes(&request(&home), std::slice::from_ref(&home))
        .unwrap();
    assert!(disc.artifacts.is_empty(), "escaped symlink must not become an artifact");
    assert!(
        disc.diagnostics
            .iter()
            .any(|diag| diag.code == "source_outside_approved_root"),
        "{:?}",
        disc.diagnostics
    );

    // Validation enforces schema gate on VersionGated candidates and rejects wrong provider.
    let home2 = tmp.path().join(".codex2");
    fs::create_dir_all(home2.join("memories")).unwrap();
    fs::write(home2.join("memories/m.md"), "A Codex memory.").unwrap();
    let disc2 = CodexImporter
        .discover_with_homes(&request(&home2), std::slice::from_ref(&home2))
        .unwrap();
    let mem_cand = CodexImporter
        .preview(
            &disc2,
            &DiscoverySelection {
                artifact_ids: disc2.artifacts.iter().map(|a| a.artifact_id.clone()).collect(),
            },
        )
        .unwrap()
        .pop()
        .unwrap();
    let good_gate = SchemaGate {
        format: MEMORY_GATE.into(),
        allowed_versions: vec![MEMORY_GATE.into()],
    };
    let bad_gate = SchemaGate {
        format: MEMORY_GATE.into(),
        allowed_versions: vec!["codex-memory-v2".into()],
    };
    assert!(CodexImporter.validate(&mem_cand, &good_gate).accepted);
    assert!(!CodexImporter.validate(&mem_cand, &bad_gate).accepted);

    let mut wrong_provider = mem_cand.clone();
    wrong_provider.source.provider = "claude_code".into();
    assert!(!CodexImporter.validate(&wrong_provider, &good_gate).accepted);
    assert!(CodexImporter.normalize(wrong_provider).is_err());
}

/// One real rollout (`MEASURE_FILE`), read alone. Prints aggregate numbers.
#[test]
#[ignore = "reads a real rollout; run by hand to measure"]
fn measure_one_rollout() {
    let path = PathBuf::from(std::env::var("MEASURE_FILE").expect("set MEASURE_FILE"));
    let home = home_of(&path).unwrap();
    let parsed = rollout::read_rollout(&rollout::RolloutSource {
        path: &path,
        home: &home,
        titles: &HashMap::new(),
        archived: false,
        label: "x".into(),
    })
    .unwrap();
    let text: usize = parsed
        .chat
        .entries
        .iter()
        .map(|e| {
            e.text.as_ref().map_or(0, String::len)
                + e.tool.as_ref().map_or(0, |t| {
                    t.output.as_ref().map_or(0, String::len) + t.input.to_string().len()
                })
        })
        .sum();
    println!(
        "MEASURE bytes={} entries={} kept_text_bytes={text}",
        std::fs::metadata(&path).unwrap().len(),
        parsed.chat.entries.len()
    );
}
