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

/// Active, archived, forked and subagent chats from the v1 fixture import with
/// titles, cwd, model, tool calls, fork branch linkage, and idempotent re-import.
#[test]
fn fixture_v1_imports_active_archived_fork_subagent_memories_and_setup() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join(".codex");
    copy_dir(&fixture_v1(), &home);
    create_memories_sqlite(&home, true);
    // Add files that must NEVER be read, plus an out-of-scope goals database.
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
    let discovery_json = serde_json::to_string(&discovery).unwrap();
    for forbidden in [
        "SENTINEL_AUTH_JSON_ACCESS",
        "SENTINEL_AUTH_JSON_REFRESH",
        "SENTINEL_OAUTH_LOCK_SECRET",
        "SENTINEL_LOGS_SQLITE_SECRET",
        "SENTINEL_GOALS_SQLITE",
    ] {
        assert!(!discovery_json.contains(forbidden), "leaked {forbidden} in discovery");
    }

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
    let preview_json = serde_json::to_string(&preview).unwrap();
    for forbidden in [
        "SENTINEL_AUTH_JSON_ACCESS",
        "SENTINEL_AUTH_JSON_REFRESH",
        "SENTINEL_OAUTH_LOCK_SECRET",
        "SENTINEL_LOGS_SQLITE_SECRET",
        "SENTINEL_PROFILE_API_KEY_VALUE",
        "SENTINEL_GITHUB_ENV_VALUE",
        "SENTINEL_GITHUB_ORG_VALUE",
        "SENTINEL_URL_PASS",
        "SENTINEL_URL_QUERY_TOKEN",
        "SENTINEL_HTTP_HEADER_VALUE",
        "SENTINEL_CUSTOM_HEADER_VALUE",
        "SENTINEL_ENV_HEADER_REF",
    ] {
        assert!(!preview_json.contains(forbidden), "leaked {forbidden} in preview");
    }

    let normalized: Vec<_> = preview
        .into_iter()
        .map(|candidate| CodexImporter.normalize(candidate).unwrap())
        .collect();
    let db = crate::store::open(Path::new(":memory:")).unwrap();
    let plan = plan_for(&normalized, ConflictPolicy::ImportAlongside, Some("account:local"));
    let commit = commit_import(&db, &normalized, &plan).unwrap();
    assert_eq!(commit.imported as usize, normalized.len(), "{commit:?}");

    // 1. Active + archived + fork + subagent chats
    let session_by_native = |key: &str| -> (String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, i64) {
        db.query_row(
            "SELECT s.id, s.title, s.cwd, s.model, s.parent_session_id, s.fork_parent_session_id, s.archived_at, COALESCE(s.depth,0)
             FROM sessions s
             JOIN import_native_sessions n ON n.session_id = s.id
             WHERE n.native_key = ?1",
            params![key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?)),
        )
        .unwrap()
    };
    let (main_id, main_title, main_cwd, main_model, main_parent, main_fork, main_archived, main_depth) =
        session_by_native("codex:11111111-1111-4111-8111-111111111111");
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

    // Fork appears as a top-level branch of its parent (`fork_parent_session_id`), NOT a subagent.
    let (_, fork_title, _, _, fork_parent_agent, fork_parent_branch, fork_archived, fork_depth) =
        session_by_native("codex:22222222-2222-4222-8222-222222222222");
    assert_eq!(fork_title.as_deref(), Some("Try banker rounding"));
    assert_eq!(fork_parent_agent, None, "a fork is not a delegated worker/subagent");
    assert_eq!(fork_parent_branch.as_deref(), Some(main_id.as_str()), "fork links to parent session");
    assert_eq!((fork_archived, fork_depth), (None, 0));

    // Subagent links via parent_session_id with depth=1.
    let (_, sub_title, _, _, sub_parent_agent, sub_fork_parent, _, sub_depth) =
        session_by_native("codex:33333333-3333-4333-8333-333333333333");
    assert_eq!(sub_title.as_deref(), Some("Auditor"));
    assert_eq!(sub_parent_agent.as_deref(), Some(main_id.as_str()));
    assert_eq!((sub_fork_parent, sub_depth), (None, 1));

    // Archived thread imports as archived.
    let (_, _, arch_cwd, arch_model, _, _, arch_at, _) =
        session_by_native("codex:44444444-4444-4444-8444-444444444444");
    assert_eq!(arch_cwd.as_deref(), Some("/work/billing-api"));
    assert_eq!(arch_model.as_deref(), Some("gpt-5.3"));
    assert!(arch_at.is_some(), "archived session must be archived");

    // 2. Memories import into memory_records with Codex provenance.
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

    // 3. Setup and config candidates all land disabled in import_setup_candidates.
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

    // Check MCP server env/header redaction: names kept, values absent.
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
    let remote_cfg = &mcp_payload("remote_api")["config"];
    assert_eq!(remote_cfg["url"], "https://api.example.test/mcp");
    assert_eq!(remote_cfg["envKeys"], json!(["REMOTE_API_BEARER"]));
    assert_eq!(
        remote_cfg["headerKeys"],
        json!(["Authorization", "X-Custom-Header", "X-Env-Auth"])
    );

    // 4. Zero secret values anywhere in the entire SQLite DB.
    let dump = db_dump(&db);
    for forbidden in [
        "SENTINEL_AUTH_JSON_ACCESS",
        "SENTINEL_AUTH_JSON_REFRESH",
        "SENTINEL_OAUTH_LOCK_SECRET",
        "SENTINEL_LOGS_SQLITE_SECRET",
        "SENTINEL_PROFILE_API_KEY_VALUE",
        "SENTINEL_GITHUB_ENV_VALUE",
        "SENTINEL_GITHUB_ORG_VALUE",
        "SENTINEL_URL_PASS",
        "SENTINEL_URL_QUERY_TOKEN",
        "SENTINEL_HTTP_HEADER_VALUE",
        "SENTINEL_CUSTOM_HEADER_VALUE",
        "SENTINEL_ENV_HEADER_REF",
    ] {
        assert!(!dump.contains(forbidden), "leaked {forbidden} into Bridge DB");
    }

    // 5. Idempotency: re-importing writes nothing.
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

/// External-import deduplication: a Codex thread listed in
/// `external_agent_session_imports.json` whose Claude Code source is also
/// imported becomes exactly one Bridge chat in either order.
#[test]
fn external_import_dedupe_produces_one_chat_in_either_import_order() {
    let make_fixture = |root: &Path| -> (PathBuf, PathBuf) {
        let claude = root.join(".claude");
        let claude_session = claude.join("projects/-work-app/claude-sess-1.jsonl");
        fs::create_dir_all(claude_session.parent().unwrap()).unwrap();
        let claude_lines = [
            json!({"type":"user","uuid":"cu1","sessionId":"claude-sess-1","timestamp":"2026-11-01T10:00:00Z","cwd":"/work/app","message":{"role":"user","content":"Fix the auth bug"}}).to_string(),
            json!({"type":"assistant","uuid":"ca1","sessionId":"claude-sess-1","timestamp":"2026-11-01T10:00:05Z","message":{"role":"assistant","content":[{"type":"text","text":"Fixed auth."}]}}).to_string(),
        ].join("\n");
        fs::write(&claude_session, claude_lines).unwrap();

        let codex = root.join(".codex");
        let codex_rollout = codex.join("sessions/2026/11/01/rollout-2026-11-01T10-05-00-55555555-5555-4555-8555-555555555555.jsonl");
        fs::create_dir_all(codex_rollout.parent().unwrap()).unwrap();
        let codex_lines = [
            json!({"timestamp":"2026-11-01T10:05:00Z","type":"session_meta","payload":{"id":"55555555-5555-4555-8555-555555555555","cwd":"/work/app","timestamp":"2026-11-01T10:05:00Z","source":"cli"}}).to_string(),
            json!({"timestamp":"2026-11-01T10:05:01Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"Fix the auth bug"}]}}}).to_string(),
            json!({"timestamp":"2026-11-01T10:05:02Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"a1","content":[{"type":"text","text":"Fixed auth."}]}}}).to_string(),
        ].join("\n");
        fs::write(&codex_rollout, codex_lines).unwrap();
        fs::write(
            codex.join("external_agent_session_imports.json"),
            json!({
                "records": [{
                    "imported_thread_id": "55555555-5555-4555-8555-555555555555",
                    "source_path": claude_session.canonicalize().unwrap().to_string_lossy(),
                    "content_sha256": "abc123",
                    "imported_at": 1762000000
                }]
            })
            .to_string(),
        )
        .unwrap();
        (claude, codex)
    };

    let tmp = tempfile::tempdir().unwrap();
    let (claude_dir, codex_dir) = make_fixture(tmp.path());

    let claude_disc = ClaudeCodeImporter
        .discover_with_homes(
            &DiscoveryRequest {
                provider: crate::claude_import::PROVIDER.into(),
                approved_roots: vec![claude_dir.to_string_lossy().into_owned()],
                selected_export: None,
                source_version: None,
                schema_version: None,
                format_versions: BTreeMap::new(),
            },
            std::slice::from_ref(&claude_dir),
        )
        .unwrap();
    let claude_cands: Vec<_> = ClaudeCodeImporter
        .preview(
            &claude_disc,
            &DiscoverySelection {
                artifact_ids: claude_disc
                    .artifacts
                    .iter()
                    .filter(|a| a.kind == CandidateKind::Conversation)
                    .map(|a| a.artifact_id.clone())
                    .collect(),
            },
        )
        .unwrap()
        .into_iter()
        .map(|c| ClaudeCodeImporter.normalize(c).unwrap())
        .collect();

    let codex_disc = CodexImporter
        .discover_with_homes(&request(&codex_dir), std::slice::from_ref(&codex_dir))
        .unwrap();
    let codex_cands: Vec<_> = CodexImporter
        .preview(
            &codex_disc,
            &DiscoverySelection {
                artifact_ids: codex_disc
                    .artifacts
                    .iter()
                    .filter(|a| a.kind == CandidateKind::Conversation)
                    .map(|a| a.artifact_id.clone())
                    .collect(),
            },
        )
        .unwrap()
        .into_iter()
        .map(|c| CodexImporter.normalize(c).unwrap())
        .collect();

    // Order A: Claude first, then Codex.
    let db_a = crate::store::open(Path::new(":memory:")).unwrap();
    let c1 = commit_import(&db_a, &claude_cands, &plan_for(&claude_cands, ConflictPolicy::Skip, None)).unwrap();
    let c2 = commit_import(&db_a, &codex_cands, &plan_for(&codex_cands, ConflictPolicy::Skip, None)).unwrap();
    assert_eq!((c1.imported, c2.imported, c2.skipped), (1, 0, 1));
    let count_a: i64 = db_a.query_row("SELECT COUNT(*) FROM sessions WHERE kind='imported'", [], |r| r.get(0)).unwrap();
    assert_eq!(count_a, 1);

    // Order B: Codex first, then Claude.
    let db_b = crate::store::open(Path::new(":memory:")).unwrap();
    let c1 = commit_import(&db_b, &codex_cands, &plan_for(&codex_cands, ConflictPolicy::Skip, None)).unwrap();
    let c2 = commit_import(&db_b, &claude_cands, &plan_for(&claude_cands, ConflictPolicy::Skip, None)).unwrap();
    assert_eq!((c1.imported, c2.imported, c2.skipped), (1, 0, 1));
    let count_b: i64 = db_b.query_row("SELECT COUNT(*) FROM sessions WHERE kind='imported'", [], |r| r.get(0)).unwrap();
    assert_eq!(count_b, 1);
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
