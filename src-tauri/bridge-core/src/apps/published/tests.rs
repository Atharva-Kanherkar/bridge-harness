use super::*;
use crate::notes::publish::AppFence;

fn manifest() -> Manifest {
    Manifest {
        name: "Triage".into(),
        intent: "Sort the inbox".into(),
        harness: "codex".into(),
        account: Some("work-account-7".into()),
        cwd: Some("/Users/ada/secret-project".into()),
        server: "linear".into(),
        reads: vec!["list_issues".into(), "get_issue".into()],
        writes: vec!["update_issue".into()],
        view_html: "<p>board</p>".into(),
        sample_args: Some(json!({"team": "core"})),
    }
}

fn hash(m: &Manifest) -> String {
    block_content_hash(&m.server, &m.reads, &m.writes, &m.view_html, m.sample_args.as_ref())
}

#[test]
fn the_block_hash_is_stable_ignores_tool_order_and_changes_with_each_field() {
    let base = manifest();
    assert_eq!(hash(&base), hash(&manifest()));
    assert_eq!(hash(&base).len(), 64);
    let reordered = Manifest { reads: vec!["get_issue".into(), "list_issues".into()], ..manifest() };
    assert_eq!(hash(&base), hash(&reordered), "the order tools are listed in does not matter");
    let changes = [
        Manifest { server: "linear-2".into(), ..manifest() },
        Manifest { reads: vec!["list_issues".into()], ..manifest() },
        Manifest { writes: vec![], ..manifest() },
        Manifest { view_html: "<p>board!</p>".into(), ..manifest() },
        Manifest { sample_args: None, ..manifest() },
        Manifest { sample_args: Some(json!({"team": "web"})), ..manifest() },
    ];
    for changed in &changes {
        assert_ne!(hash(&base), hash(changed), "{changed:?}");
    }
    // The name, intent and the author's connection are not what a reader approves.
    let cosmetic = Manifest { name: "Other".into(), intent: "Other".into(), harness: "claude".into(), account: None, cwd: None, ..manifest() };
    assert_eq!(hash(&base), hash(&cosmetic));
}

#[test]
fn a_published_block_carries_none_of_the_authors_connection() {
    let block = project("board", "triage", 3, &manifest(), None);
    let bytes = serde_json::to_string(&block).unwrap();
    for secret in ["codex", "work-account-7", "/Users/ada/secret-project", "harness", "account", "cwd"] {
        assert!(!bytes.contains(secret), "{secret} leaked: {bytes}");
    }
    assert_eq!(block.block_content_hash, hash(&manifest()));
    assert_eq!(hash_of(&block), block.block_content_hash);
    assert_eq!((block.version, block.server.as_str(), block.view_html.as_str()), (3, "linear", "<p>board</p>"));
}

#[test]
fn publishing_uses_the_latest_locked_version_and_only_a_matching_chosen_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let core = crate::runtime::BridgeCore::for_tests(dir.path());
    let db = core.db.lock().unwrap();
    let draft = personal::create_draft(&db, None, &manifest(), Utc::now()).unwrap();
    let locked = personal::lock(&db, &draft.id, &draft.content_hash, None, Utc::now()).unwrap();
    let _ = locked;
    let fence = |snapshot| AppFence { block_id: "board".into(), app_id: draft.app_id.clone(), snapshot };
    assert!(published_block(&db, "page-1", &AppFence { app_id: "missing-app".into(), ..fence(false) }).unwrap().is_none(), "an app the author no longer has is left out");
    let block = published_block(&db, "page-1", &fence(true)).unwrap().unwrap();
    assert!(block.snapshot.is_none(), "nothing was kept yet");
    db.execute("INSERT INTO personal_app_page_opens(open_id,page_id,block_id,snapshot) VALUES('o','page-1','board',1)", []).unwrap();
    record_read(&db, "o", &draft.app_id, &draft.content_hash, "list_issues", &json!({"team": "core"}), &json!({"content": [{"type": "text", "text": "3 issues"}]})).unwrap();
    record_read(&db, "o", &draft.app_id, &draft.content_hash, "get_issue", &json!({}), &json!({"isError": true, "content": []})).unwrap();
    let with = published_block(&db, "page-1", &fence(true)).unwrap().unwrap();
    let snapshot = with.snapshot.expect("the chosen snapshot is published");
    assert_eq!(snapshot.calls.len(), 1, "an MCP error is not kept");
    assert_eq!(snapshot.calls[0].tool, "list_issues");
    assert!(published_block(&db, "page-1", &fence(false)).unwrap().unwrap().snapshot.is_none(), "without the choice, nothing is published");
    // Kept for another version: left out.
    db.execute("UPDATE page_app_snapshots SET content_hash='other'", []).unwrap();
    assert!(published_block(&db, "page-1", &fence(true)).unwrap().unwrap().snapshot.is_none());
}
