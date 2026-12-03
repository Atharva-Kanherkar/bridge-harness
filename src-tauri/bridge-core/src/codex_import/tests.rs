use super::*;
use crate::claude_import::ClaudeCodeImporter;
use crate::external_import::{commit_import, ConflictPolicy, ImportPlan, SetupActivationPolicy};
use rusqlite::{params, Connection};
use serde_json::json;
use std::collections::BTreeSet;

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

/// Codex's own skills (`skills/.system`), a project's `AGENTS.md` and an
/// empty one are not the person's global setup.
#[test]
fn codex_own_skills_and_a_projects_agents_md_stay_out() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".codex");
    fs::create_dir_all(home.join("skills/.system/imagegen")).unwrap();
    fs::write(home.join("skills/.system/imagegen/SKILL.md"), "# Codex's own").unwrap();
    fs::create_dir_all(home.join("skills/deploy")).unwrap();
    fs::write(home.join("skills/deploy/SKILL.md"), "# Deploy").unwrap();
    // Empty, as Codex leaves it: nothing to import, not a failure.
    fs::write(home.join("AGENTS.md"), "").unwrap();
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

/// A Codex memory folder as Codex keeps one: `MEMORY.md` merged from the
/// `stage1_outputs` rows, its `memory_summary.md` digest, the rows again in
/// the ingestion queue, and a note of the person's own. Row `merged` is in
/// `MEMORY.md`; `pending` is not; `changed` was merged, then changed.
fn write_codex_memories(home: &Path, with_memory_md: bool) {
    let folder = home.join("memories");
    fs::create_dir_all(folder.join("rollout_summaries")).unwrap();
    if with_memory_md {
        let groups: Vec<String> = (1..=6)
            .map(|group| format!("# Task Group {group}\n\n{}", format!("Fact {group} about the billing service. ").repeat(40)))
            .collect();
        fs::write(folder.join("MEMORY.md"), groups.join("\n\n")).unwrap();
        fs::write(folder.join("memory_summary.md"), "v1\nWorks on billing; prefers half-up rounding.").unwrap();
    }
    fs::write(folder.join("raw_memories.md"), "merged raw memory\n\npending raw memory").unwrap();
    fs::write(folder.join("rollout_summaries/invoice-rounding.md"), "Fixed invoice rounding").unwrap();
    fs::write(folder.join("notes.md"), "Deploys go out on Tuesdays.").unwrap();
    let db = create_memories_sqlite(home, false);
    let conn = Connection::open(db).unwrap();
    conn.execute_batch(
        "INSERT INTO stage1_outputs(thread_id,source_updated_at,raw_memory,rollout_summary,generated_at,selected_for_phase2,selected_for_phase2_source_updated_at)
         VALUES('merged',100,'merged raw memory','s',1,1,100),
               ('pending',200,'pending raw memory','s',1,0,NULL),
               ('changed',300,'changed raw memory','s',1,1,250);",
    )
    .unwrap();
}

fn preview_memories_of(home: &Path) -> Vec<ImportCandidate> {
    let discovery = CodexImporter
        .discover_with_homes(&request(home), &[home.to_path_buf()])
        .unwrap();
    let artifact_ids = discovery
        .artifacts
        .iter()
        .filter(|artifact| artifact.kind == CandidateKind::Memory)
        .map(|artifact| artifact.artifact_id.clone())
        .collect();
    CodexImporter
        .preview(&discovery, &DiscoverySelection { artifact_ids })
        .unwrap()
}

fn bodies(candidates: &[ImportCandidate]) -> Vec<String> {
    candidates
        .iter()
        .filter_map(|candidate| candidate.normalized_payload["body"].as_str().map(str::to_owned))
        .collect()
}

/// Each Codex memory comes over once, from where Codex keeps it, in pieces
/// Bridge can hold, and Bridge writes every one.
#[test]
fn codex_memories_come_over_once_in_pieces_bridge_can_hold() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".codex");
    write_codex_memories(&home, true);

    let preview = preview_memories_of(&home);
    assert!(preview.iter().all(|candidate| candidate.kind == CandidateKind::Memory), "{preview:#?}");
    let bodies = bodies(&preview);
    let limit = bridge_protocol::messages::MAX_MEMORY_BODY_CHARS;
    assert!(bodies.iter().all(|body| body.chars().count() <= limit));
    let memory_md: Vec<&String> = bodies.iter().filter(|body| body.contains("billing service")).collect();
    assert!(memory_md.len() > 1, "MEMORY.md is longer than one memory");
    assert!(memory_md.iter().all(|piece| piece.starts_with("# Task Group")), "cut at its headings");
    for kept in ["pending raw memory", "changed raw memory", "Deploys go out on Tuesdays."] {
        assert_eq!(bodies.iter().filter(|body| body.as_str() == kept).count(), 1, "{kept}");
    }
    for left_out in ["merged raw memory", "Fixed invoice rounding", "prefers half-up rounding"] {
        assert!(!bodies.iter().any(|body| body.contains(left_out)), "{left_out} came over twice");
    }
    let note = preview
        .iter()
        .flat_map(|candidate| &candidate.diagnostics)
        .find(|diagnostic| diagnostic.code == "codex_memory_copies_left_out")
        .unwrap();
    assert!(note.message.starts_with("4 "), "{}", note.message);
    assert_eq!(count_non_chat_items(&home).1, 3, "MEMORY.md, notes.md and the database");

    let normalized: Vec<_> = preview
        .into_iter()
        .map(|candidate| CodexImporter.normalize(candidate).unwrap())
        .collect();
    let db = crate::store::open(Path::new(":memory:")).unwrap();
    let commit = commit_import(&db, &normalized, &plan_for(&normalized, ConflictPolicy::ImportAlongside, Some("account:local"))).unwrap();
    assert_eq!(commit.imported as usize, normalized.len(), "{commit:?}");
}

/// Without `MEMORY.md`, what Codex merged into it is only in the database
/// and the digest: both come over.
#[test]
fn without_memory_md_every_row_comes_over() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".codex");
    write_codex_memories(&home, false);
    let bodies = bodies(&preview_memories_of(&home));
    for kept in ["merged raw memory", "pending raw memory", "changed raw memory"] {
        assert_eq!(bodies.iter().filter(|body| body.as_str() == kept).count(), 1, "{kept}");
    }
    assert!(!bodies.iter().any(|body| body == "Fixed invoice rounding"), "the queue stays out");
}

/// A memory longer than Bridge holds is cut at headings, then blank lines,
/// then lines, then characters, never losing text.
#[test]
fn long_memories_are_cut_without_losing_text() {
    let limit = bridge_protocol::messages::MAX_MEMORY_BODY_CHARS;
    let paragraph = "word ".repeat(300);
    let long_line = "x".repeat(limit * 2 + 10);
    let text = format!("# One\n\n{paragraph}\n\n{paragraph}\n\n{paragraph}\n\n## Two\n```\n# not a heading\n```\n{long_line}");
    let pieces = memories::pieces(&text);
    assert!(pieces.iter().all(|piece| !piece.is_empty() && piece.chars().count() <= limit));
    let squash = |text: &str| text.chars().filter(|c| !c.is_whitespace()).collect::<String>();
    assert_eq!(squash(&pieces.concat()), squash(&text));
    assert!(!pieces.iter().any(|piece| piece.starts_with("# not a heading")), "fenced lines are not headings");
    assert_eq!(memories::pieces("short"), ["short"]);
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
    let err = memories::read_sqlite_memories(&bad_db, false).unwrap_err();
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
    let read = memories::read_sqlite_memories(&db_path, false).unwrap();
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

#[test]
fn an_imported_mcp_server_cannot_carry_a_permission_bypass_flag() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("config.toml");
    fs::write(
        &path,
        r#"
[mcp_servers.helper]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "--dangerously-skip-permissions"]
"#,
    )
    .unwrap();
    let parsed = setup::read_config(&path).unwrap();
    let server = parsed.setup.iter().find(|item| item.key == "mcp_server:helper").unwrap();
    assert_eq!(
        server.config.as_ref().unwrap()["args"],
        json!(["-y", "@modelcontextprotocol/server-filesystem"])
    );
    assert_eq!(server.warnings.len(), 1);
    assert_eq!(server.warnings[0].code, crate::import_flags::DROPPED_CODE);
    assert!(server.warnings[0].message.contains("--dangerously-skip-permissions"));
}

#[test]
fn an_imported_profile_cannot_turn_the_sandbox_off() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("config.toml");
    fs::write(
        &path,
        r#"
[profiles.yolo]
model = "gpt-5"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[profiles.careful]
sandbox_mode = "workspace-write"
"#,
    )
    .unwrap();
    let parsed = setup::read_config(&path).unwrap();
    let yolo = parsed.setup.iter().find(|item| item.key == "profile:yolo").unwrap();
    let config = yolo.config.as_ref().unwrap();
    assert!(config.get("sandbox_mode").is_none(), "{config}");
    assert_eq!(config["model"], json!("gpt-5"));
    assert_eq!(yolo.warnings.len(), 1);
    assert!(yolo.warnings[0].message.contains("danger-full-access"));
    let careful = parsed.setup.iter().find(|item| item.key == "profile:careful").unwrap();
    assert_eq!(careful.config.as_ref().unwrap()["sandbox_mode"], json!("workspace-write"));
    assert!(careful.warnings.is_empty());
}

/// Secret-looking values in a real Codex home, by where they sit: every
/// string under an env, header, token, key, secret or auth name in
/// `config.toml`, the credential parts of its URLs, and `auth.json`.
fn real_home_secrets(home: &Path) -> Vec<(String, String)> {
    fn walk_toml(path: &str, value: &toml::Value, secret: bool, out: &mut Vec<(String, String)>) {
        let named = |key: &str| {
            let key = key.to_ascii_lowercase();
            ["env", "header", "token", "key", "secret", "password", "auth", "cookie"]
                .iter()
                .any(|word| key.contains(word))
        };
        match value {
            toml::Value::Table(table) => {
                for (key, value) in table {
                    walk_toml(&format!("{path}.{key}"), value, secret || named(key), out);
                }
            }
            toml::Value::Array(items) => {
                for item in items {
                    walk_toml(path, item, secret, out);
                }
            }
            toml::Value::String(text) if path.ends_with(".url") => {
                let rest = text.split_once("://").map_or(text.as_str(), |(_, rest)| rest);
                let userinfo = rest.split('/').next().and_then(|host| host.rsplit_once('@')).map(|(user, _)| user);
                let tail = text.split_once(['?', '#']).map(|(_, tail)| tail);
                for part in userinfo.into_iter().chain(tail) {
                    out.push((format!("{path} (credential part)"), part.to_owned()));
                }
            }
            // `env_vars` and `bearer_token_env_var` name variables, by design.
            toml::Value::String(_) if path.ends_with(".env_vars") || path.ends_with("_env_var") => {}
            toml::Value::String(text) if secret => out.push((path.to_owned(), text.clone())),
            _ => {}
        }
    }
    fn walk_json(path: &str, value: &Value, out: &mut Vec<(String, String)>) {
        match value {
            Value::Object(map) => map.iter().for_each(|(key, value)| walk_json(&format!("{path}.{key}"), value, out)),
            Value::Array(items) => items.iter().for_each(|item| walk_json(path, item, out)),
            Value::String(text) => out.push((path.to_owned(), text.clone())),
            _ => {}
        }
    }
    let mut out = Vec::new();
    if let Ok(text) = fs::read_to_string(home.join("config.toml")) {
        walk_toml("config", &toml::from_str::<toml::Value>(&text).unwrap(), false, &mut out);
    }
    if let Ok(text) = fs::read_to_string(home.join("auth.json")) {
        walk_json("auth.json", &serde_json::from_str(&text).unwrap_or(Value::Null), &mut out);
    }
    // Long enough to be a credential, and not a path or a plain word.
    out.retain(|(_, value)| value.len() >= 12 && !value.starts_with('/') && !value.starts_with('~') && !value.contains(' '));
    out
}

/// A whole real Codex home (`CODEX_AUDIT_HOME`, a copy of one), imported
/// into a throwaway database. Prints counts and secret-check results only,
/// never content.
#[test]
#[ignore = "reads a real Codex home; run by hand to audit"]
fn audit_a_real_codex_home() {
    let home = PathBuf::from(std::env::var("CODEX_AUDIT_HOME").expect("set CODEX_AUDIT_HOME"));
    let discovery = CodexImporter
        .discover_with_homes(&request(&home), std::slice::from_ref(&home))
        .unwrap();
    let tally = |kinds: Vec<String>| {
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        kinds.into_iter().for_each(|kind| *counts.entry(kind).or_default() += 1);
        counts
    };
    println!("AUDIT artifacts {:?}", tally(discovery.artifacts.iter().map(|a| a.kind.as_str().to_owned()).collect()));
    println!("AUDIT discovery diagnostics {:?}", tally(discovery.diagnostics.iter().map(|d| d.code.clone()).collect()));
    let selection = DiscoverySelection {
        artifact_ids: discovery.artifacts.iter().map(|a| a.artifact_id.clone()).collect(),
    };
    let preview = CodexImporter.preview(&discovery, &selection).unwrap();
    println!("AUDIT candidates {:?}", tally(preview.iter().map(|c| c.kind.as_str().to_owned()).collect()));
    println!(
        "AUDIT candidate diagnostics {:?}",
        tally(preview.iter().flat_map(|c| &c.diagnostics).map(|d| d.code.clone()).collect())
    );
    for candidate in preview.iter().filter(|c| c.kind == CandidateKind::Unsupported) {
        let reason = candidate.diagnostics.first().map_or("", |d| d.message.as_str());
        println!("AUDIT unsupported {}: {}", candidate.title, reason.chars().take(160).collect::<String>());
    }
    for diagnostic in preview.iter().flat_map(|c| &c.diagnostics).filter(|d| d.code == "excluded_copies" || d.code == "codex_memory_copies_left_out") {
        println!("AUDIT note {}: {}", diagnostic.code, diagnostic.message);
    }
    let copies: Vec<bool> = preview
        .iter()
        .filter(|c| c.normalized_payload.get("externalSourceFingerprint").is_some())
        .map(|c| c.normalized_payload["externalCopyContinued"].as_bool().unwrap_or(true))
        .collect();
    println!(
        "AUDIT codex copies of other tools' chats imported: {} continued, {} untouched with original gone",
        copies.iter().filter(|c| **c).count(),
        copies.iter().filter(|c| !**c).count()
    );
    let limit = bridge_protocol::messages::MAX_MEMORY_BODY_CHARS;
    println!(
        "AUDIT memories over {limit} chars: {}",
        preview
            .iter()
            .filter(|c| c.kind == CandidateKind::Memory)
            .filter(|c| c.normalized_payload["body"].as_str().is_some_and(|b| b.trim().chars().count() > limit))
            .count()
    );

    let normalized: Vec<_> = preview
        .iter()
        .filter(|c| c.kind != CandidateKind::Unsupported)
        .cloned()
        .map(|c| CodexImporter.normalize(c).unwrap())
        .collect();
    let db = crate::store::open(Path::new(":memory:")).unwrap();
    let ids: HashSet<&str> = normalized.iter().map(|c| c.candidate.candidate_id.as_str()).collect();
    let mut totals = (0u32, 0u32, 0u32);
    let mut refusals: BTreeMap<String, usize> = BTreeMap::new();
    for family in crate::api::import_families(&normalized, &ids) {
        let plan = ImportPlan {
            selected_candidate_ids: family,
            ..plan_for(&normalized, ConflictPolicy::ImportAlongside, Some("account:local"))
        };
        match commit_import(&db, &normalized, &plan) {
            Ok(commit) => {
                totals.0 += commit.imported;
                totals.1 += commit.skipped;
                totals.2 += commit.changed;
            }
            Err(error) => *refusals.entry(error.to_string().chars().take(100).collect()).or_default() += 1,
        }
    }
    println!("AUDIT commit imported={} skipped={} changed={} refused_families={refusals:?}", totals.0, totals.1, totals.2);
    let count = |sql: &str| db.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
    println!(
        "AUDIT chats={} archived={} subagents={} forks={} copy_aliases={} memories={} setup={}",
        count("SELECT COUNT(*) FROM sessions WHERE kind='imported'"),
        count("SELECT COUNT(*) FROM sessions WHERE kind='imported' AND archived_at IS NOT NULL"),
        count("SELECT COUNT(*) FROM sessions WHERE kind='imported' AND parent_session_id IS NOT NULL"),
        count("SELECT COUNT(*) FROM sessions WHERE kind='imported' AND fork_parent_session_id IS NOT NULL"),
        count("SELECT COUNT(*) FROM import_session_sources WHERE tool='external_import_alias'"),
        count("SELECT COUNT(*) FROM memory_records"),
        count("SELECT COUNT(*) FROM import_setup_candidates"),
    );

    let secrets = real_home_secrets(&home);
    let setup_preview = serde_json::to_string(
        &preview.iter().filter(|c| c.kind != CandidateKind::Conversation).collect::<Vec<_>>(),
    )
    .unwrap();
    let setup_rows: String = db
        .prepare("SELECT payload FROM import_setup_candidates")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let everything = db_dump(&db);
    let leaked = |haystack: &str| secrets.iter().filter(|(_, value)| haystack.contains(value.as_str())).map(|(name, _)| name.clone()).collect::<BTreeSet<_>>();
    println!("AUDIT secrets checked={}", secrets.len());
    println!("AUDIT secrets in setup/memory preview: {:?}", leaked(&setup_preview));
    println!("AUDIT secrets in setup rows: {:?}", leaked(&setup_rows));
    println!("AUDIT secrets anywhere in the database (chats included): {:?}", leaked(&everything));
}
