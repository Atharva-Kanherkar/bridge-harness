use std::cell::RefCell;
use std::collections::HashMap;

use super::*;
use crate::apps::published::{hash_of, project};

struct Page(RefCell<HashMap<String, PublishedAppBlock>>);

impl Blocks for Page {
    fn block(&self, artifact_id: &str, block_id: &str) -> Option<PublishedAppBlock> {
        (artifact_id == "art").then(|| self.0.borrow().get(block_id).cloned()).flatten()
    }
}

struct Has(Vec<Connection>);

impl Connections for Has {
    fn connected(&self, server: &str) -> Result<Vec<Connection>, BridgeError> {
        Ok(self.0.iter().filter(|c| c.server == server).cloned().collect())
    }
}

#[derive(Default)]
struct Runs(RefCell<Vec<(String, String, Value)>>);

impl Runner for Runs {
    fn read(&self, connection: &Connection, tool: &str, arguments: &Value) -> Result<Value, BridgeError> {
        self.0.borrow_mut().push(("read".into(), format!("{}:{tool}", connection.harness), arguments.clone()));
        Ok(json!({"content": [{"type": "text", "text": "live"}]}))
    }
    fn write(&self, connection: &Connection, tool: &str, arguments: &Value) -> (Result<Value, BridgeError>, bool) {
        self.0.borrow_mut().push(("write".into(), format!("{}:{tool}", connection.harness), arguments.clone()));
        (Ok(json!({"content": []})), true)
    }
}

fn block(view: &str) -> PublishedAppBlock {
    let manifest = crate::apps::personal::Manifest {
        name: "Triage".into(),
        intent: "Sort".into(),
        harness: "codex".into(),
        account: None,
        cwd: None,
        server: "linear".into(),
        reads: vec!["list_issues".into()],
        writes: vec!["update_issue".into()],
        view_html: view.into(),
        sample_args: None,
    };
    project("board", "triage", 1, &manifest, None)
}

fn claude() -> Connection {
    Connection { harness: "claude".into(), account: None, cwd: None, server: "linear".into() }
}

fn db() -> (tempfile::TempDir, std::sync::Arc<crate::runtime::BridgeCore>) {
    let dir = tempfile::tempdir().unwrap();
    let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(dir.path()));
    (dir, core)
}

fn get(db: &Db, page: &Page, has: &Has, hash: &str) -> Result<ArtifactAppConnection, BridgeError> {
    get_connection(db, page, has, &GetArtifactAppConnectionParams { artifact_id: "art".into(), block_id: "board".into(), block_content_hash: hash.into() })
}

fn approve_with(db: &Db, page: &Page, has: &Has, hash: &str, connection: Connection) -> Result<ApproveArtifactAppConnectionResult, BridgeError> {
    approve(db, page, has, &ApproveArtifactAppConnectionParams { artifact_id: "art".into(), block_id: "board".into(), block_content_hash: hash.into(), connection: wire(&connection) })
}

fn params(open_id: &str, hash: &str, tool: &str, arguments: Value, token: Option<&str>) -> CallArtifactAppToolParams {
    CallArtifactAppToolParams { open_id: open_id.into(), block_content_hash: hash.into(), tool: tool.into(), arguments, approval_token: token.map(str::to_owned) }
}

fn run(core: &std::sync::Arc<crate::runtime::BridgeCore>, runs: &Runs, p: &CallArtifactAppToolParams) -> Result<PersonalAppCallResult, BridgeError> {
    let db = || core.try_db();
    call_with(&db, runs, p, Utc::now(), &|_, _, _, _| {})
}

#[test]
fn nothing_runs_until_the_reader_approves_this_exact_block_through_their_own_connection() {
    let (_dir, core) = db();
    let first = block("<p>v1</p>");
    let hash = first.block_content_hash.clone();
    let page = Page(RefCell::new(HashMap::from([("board".to_owned(), first)])));
    let has = Has(vec![claude()]);
    let db = || core.db.lock().unwrap();

    assert_eq!(get(&db(), &page, &Has(vec![]), &hash).unwrap(), ArtifactAppConnection::NotConnected { server: "linear".into() });
    assert_eq!(get(&db(), &page, &has, &hash).unwrap(), ArtifactAppConnection::NeedsApproval { connections: vec![wire(&claude())] });
    // A connection the reader does not have, or to another server, is refused.
    let codex = Connection { harness: "codex".into(), ..claude() };
    assert!(approve_with(&db(), &page, &has, &hash, codex).is_err());
    assert!(approve_with(&db(), &page, &has, &hash, Connection { server: "jira".into(), ..claude() }).is_err());
    // A hash the caller made up, or a block the reading did not list, is refused.
    assert!(approve_with(&db(), &page, &has, &"0".repeat(64), claude()).is_err());
    assert!(get_connection(&db(), &page, &has, &GetArtifactAppConnectionParams { artifact_id: "art".into(), block_id: "other".into(), block_content_hash: hash.clone() }).is_err());

    let approved = approve_with(&db(), &page, &has, &hash, claude()).unwrap();
    let runs = Runs::default();
    let read = run(&core, &runs, &params(&approved.open_id, &hash, "list_issues", json!({"team": "core"}), None)).unwrap();
    assert!(matches!(read, PersonalAppCallResult::Result { .. }));
    assert_eq!(runs.0.borrow()[0], ("read".into(), "claude:list_issues".into(), json!({"team": "core"})), "the reader's own connection ran it");
    // A tool outside the block's lists is refused and runs nothing.
    assert!(run(&core, &runs, &params(&approved.open_id, &hash, "delete_everything", json!({}), None)).is_err());
    assert_eq!(runs.0.borrow().len(), 1);
    // Approved: the next look finds it.
    assert!(matches!(get(&db(), &page, &has, &hash).unwrap(), ArtifactAppConnection::Approved { .. }));
}

#[test]
fn a_write_waits_for_its_token_and_runs_exactly_what_was_shown() {
    let (_dir, core) = db();
    let b = block("<p>v1</p>");
    let hash = b.block_content_hash.clone();
    let page = Page(RefCell::new(HashMap::from([("board".to_owned(), b)])));
    let has = Has(vec![claude()]);
    let approved = approve_with(&core.db.lock().unwrap(), &page, &has, &hash, claude()).unwrap();
    let runs = Runs::default();
    let offered = run(&core, &runs, &params(&approved.open_id, &hash, "update_issue", json!({"b": 2, "a": 1}), None)).unwrap();
    let PersonalAppCallResult::ApprovalRequired { token, arguments_json, harness, .. } = offered else { panic!("a write asks first") };
    assert_eq!((arguments_json.as_str(), harness.as_str()), (r#"{"a":1,"b":2}"#, "claude"));
    assert!(runs.0.borrow().is_empty(), "nothing ran before approval");
    run(&core, &runs, &params(&approved.open_id, &hash, "update_issue", json!({"ignored": true}), Some(&token))).unwrap();
    assert_eq!(runs.0.borrow()[0].2, json!({"a": 1, "b": 2}), "the approved arguments, not the resent ones");
    assert!(run(&core, &runs, &params(&approved.open_id, &hash, "update_issue", json!({}), Some(&token))).is_err(), "a token is used once");
}

#[test]
fn changing_one_character_of_the_block_asks_again_before_any_tool_runs() {
    let (_dir, core) = db();
    let v1 = block("<p>v1</p>");
    let old = v1.block_content_hash.clone();
    let page = Page(RefCell::new(HashMap::from([("board".to_owned(), v1)])));
    let has = Has(vec![claude()]);
    let approved = approve_with(&core.db.lock().unwrap(), &page, &has, &old, claude()).unwrap();
    // An editor republishes with one character changed.
    let v2 = block("<p>v2</p>");
    let new = v2.block_content_hash.clone();
    assert_ne!(old, new);
    page.0.borrow_mut().insert("board".into(), v2);
    assert!(matches!(get(&core.db.lock().unwrap(), &page, &has, &new).unwrap(), ArtifactAppConnection::NeedsApproval { .. }), "the old approval does not carry over");
    assert!(get(&core.db.lock().unwrap(), &page, &has, &old).is_err(), "the old hash is not on the page any more");
    // The open made for the old block cannot run the new one.
    let runs = Runs::default();
    assert!(run(&core, &runs, &params(&approved.open_id, &new, "list_issues", json!({}), None)).is_err());
    assert!(runs.0.borrow().is_empty());
}

#[test]
fn a_block_whose_fields_no_longer_match_its_hash_never_runs() {
    let (_dir, core) = db();
    let mut forged = block("<p>v1</p>");
    let hash = forged.block_content_hash.clone();
    forged.writes.push("delete_everything".into());
    assert_ne!(hash_of(&forged), hash);
    let page = Page(RefCell::new(HashMap::from([("board".to_owned(), forged)])));
    assert!(approve_with(&core.db.lock().unwrap(), &page, &Has(vec![claude()]), &hash, claude()).is_err());
}
