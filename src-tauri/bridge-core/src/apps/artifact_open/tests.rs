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

/// A core with `reader` signed in.
fn db() -> (tempfile::TempDir, std::sync::Arc<crate::runtime::BridgeCore>) {
    let dir = tempfile::tempdir().unwrap();
    let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(dir.path()));
    sign_in(&core, "reader");
    (dir, core)
}

fn sign_in(core: &Core, id: &str) {
    let user = bridge_protocol::messages::AccountUser { id: id.into(), email: format!("{id}@example.com"), name: id.into(), avatar_url: None, organization_id: None };
    crate::bridge_account::store_user(&core.try_db().unwrap(), &user).unwrap();
}

type Core = std::sync::Arc<crate::runtime::BridgeCore>;

fn get(core: &Core, page: &Page, has: &dyn Connections, hash: &str) -> Result<ArtifactAppConnection, BridgeError> {
    get_with(core, page, has, "board", hash)
}

fn get_with(core: &Core, page: &Page, has: &dyn Connections, block_id: &str, hash: &str) -> Result<ArtifactAppConnection, BridgeError> {
    get_asking(core, page, has, block_id, hash, None)
}

fn get_asking(core: &Core, page: &Page, has: &dyn Connections, block_id: &str, hash: &str, ask: Option<bool>) -> Result<ArtifactAppConnection, BridgeError> {
    let db = || core.try_db();
    get_connection(&db, page, has, &GetArtifactAppConnectionParams { artifact_id: "art".into(), block_id: block_id.into(), block_content_hash: hash.into(), ask })
}

fn approve_with(core: &Core, page: &Page, has: &dyn Connections, hash: &str, connection: Connection) -> Result<ApproveArtifactAppConnectionResult, BridgeError> {
    let db = || core.try_db();
    approve(&db, page, has, &ApproveArtifactAppConnectionParams { artifact_id: "art".into(), block_id: "board".into(), block_content_hash: hash.into(), connection: wire(&connection) })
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

    assert_eq!(get(&core, &page, &Has(vec![]), &hash).unwrap(), ArtifactAppConnection::NotConnected { server: "linear".into() });
    assert_eq!(get(&core, &page, &has, &hash).unwrap(), ArtifactAppConnection::NeedsApproval { connections: vec![wire(&claude())] });
    // A connection the reader does not have, or to another server, is refused.
    let codex = Connection { harness: "codex".into(), ..claude() };
    assert!(approve_with(&core, &page, &has, &hash, codex).is_err());
    assert!(approve_with(&core, &page, &has, &hash, Connection { server: "jira".into(), ..claude() }).is_err());
    // A hash the caller made up, or a block the reading did not list, is refused.
    assert!(approve_with(&core, &page, &has, &"0".repeat(64), claude()).is_err());
    assert!(get_with(&core, &page, &has, "other", &hash).is_err());

    let approved = approve_with(&core, &page, &has, &hash, claude()).unwrap();
    let runs = Runs::default();
    let read = run(&core, &runs, &params(&approved.open_id, &hash, "list_issues", json!({"team": "core"}), None)).unwrap();
    assert!(matches!(read, PersonalAppCallResult::Result { .. }));
    assert_eq!(runs.0.borrow()[0], ("read".into(), "claude:list_issues".into(), json!({"team": "core"})), "the reader's own connection ran it");
    // A tool outside the block's lists is refused and runs nothing.
    assert!(run(&core, &runs, &params(&approved.open_id, &hash, "delete_everything", json!({}), None)).is_err());
    assert_eq!(runs.0.borrow().len(), 1);
    // Approved: the next look finds it.
    assert!(matches!(get(&core, &page, &has, &hash).unwrap(), ArtifactAppConnection::Approved { .. }));
}

#[test]
fn a_write_waits_for_its_token_and_runs_exactly_what_was_shown() {
    let (_dir, core) = db();
    let b = block("<p>v1</p>");
    let hash = b.block_content_hash.clone();
    let page = Page(RefCell::new(HashMap::from([("board".to_owned(), b)])));
    let has = Has(vec![claude()]);
    let approved = approve_with(&core, &page, &has, &hash, claude()).unwrap();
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
    let approved = approve_with(&core, &page, &has, &old, claude()).unwrap();
    // An editor republishes with one character changed.
    let v2 = block("<p>v2</p>");
    let new = v2.block_content_hash.clone();
    assert_ne!(old, new);
    page.0.borrow_mut().insert("board".into(), v2);
    assert!(matches!(get(&core, &page, &has, &new).unwrap(), ArtifactAppConnection::NeedsApproval { .. }), "the old approval does not carry over");
    assert!(get(&core, &page, &has, &old).is_err(), "the old hash is not on the page any more");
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
    assert!(approve_with(&core, &page, &Has(vec![claude()]), &hash, claude()).is_err());
}

/// Asks for the database lock the way `Live` does (`opencode_allowed`), then
/// answers like `Has`. Under a held lock this would never return.
struct LocksFirst<'a>(&'a Core, Has);

impl Connections for LocksFirst<'_> {
    fn connected(&self, server: &str) -> Result<Vec<Connection>, BridgeError> {
        drop(self.0.try_db()?);
        self.1.connected(server)
    }
}

/// Run `work` on its own thread; `None` when it has not finished in time.
fn finishes<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (sent, received) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        // The receiver may have given up waiting; nothing is left to tell.
        drop(sent.send(work()));
    });
    received.recv_timeout(std::time::Duration::from_secs(10)).ok()
}

#[test]
fn asking_which_connections_have_the_server_never_runs_under_the_database_lock() {
    let (_dir, core) = db();
    let b = block("<p>v1</p>");
    let hash = b.block_content_hash.clone();
    let looked = core.clone();
    let (answer, approved) = finishes(move || {
        let page = Page(RefCell::new(HashMap::from([("board".to_owned(), b)])));
        let asks = LocksFirst(&looked, Has(vec![claude()]));
        (get(&looked, &page, &asks, &hash), approve_with(&looked, &page, &asks, &hash, claude()).map(|result| result.open_id))
    })
    .expect("get and approve finish instead of waiting on a lock they hold");
    assert!(matches!(answer, Ok(ArtifactAppConnection::NeedsApproval { .. })));
    assert!(approved.is_ok());
}

#[test]
fn approve_checks_the_block_and_its_server_before_asking_any_agent() {
    struct Counts(std::cell::Cell<usize>);
    impl Connections for Counts {
        fn connected(&self, _: &str) -> Result<Vec<Connection>, BridgeError> {
            self.0.set(self.0.get() + 1);
            Ok(Vec::new())
        }
    }
    let (_dir, core) = db();
    let b = block("<p>v1</p>");
    let hash = b.block_content_hash.clone();
    let page = Page(RefCell::new(HashMap::from([("board".to_owned(), b)])));
    let asked = Counts(std::cell::Cell::new(0));
    assert!(approve_with(&core, &page, &asked, &"0".repeat(64), claude()).is_err());
    assert!(approve_with(&core, &page, &asked, &hash, Connection { server: "anything-the-caller-likes".into(), ..claude() }).is_err());
    assert_eq!(asked.0.get(), 0, "no agent was asked about a block or server the page does not have");
}

#[test]
fn a_readers_codex_server_that_is_still_starting_counts_once_it_connects() {
    let codex = Connection { harness: "codex".into(), ..claude() };
    let mut answers = HashMap::from([
        ("codex".to_owned(), vec![json!({"status": "starting"}), json!({"status": "notStarted"}), json!({"status": "connected"})].into_iter()),
        ("claude".to_owned(), vec![json!({"status": "pending"})].into_iter()),
    ]);
    let found = connected_among(vec![claude(), codex.clone()], |candidate| {
        let script = answers.get_mut(&candidate.harness).unwrap();
        router::settle_for(candidate, || Ok(script.next().unwrap_or(json!({"status": "failed"}))))
    });
    assert_eq!(found, vec![codex], "Codex was asked until it settled; Claude's deferred server is not waited on");
}

fn board() -> (Page, String) {
    let b = block("<p>v1</p>");
    let hash = b.block_content_hash.clone();
    (Page(RefCell::new(HashMap::from([("board".to_owned(), b)]))), hash)
}

#[test]
fn another_account_on_this_mac_finds_no_approval_and_cannot_use_an_open() {
    let (_dir, core) = db();
    let (page, hash) = board();
    let has = Has(vec![claude()]);
    let approved = approve_with(&core, &page, &has, &hash, claude()).unwrap();

    sign_in(&core, "someone-else");
    assert!(matches!(get(&core, &page, &has, &hash).unwrap(), ArtifactAppConnection::NeedsApproval { .. }), "the first reader's approval is theirs");
    let runs = Runs::default();
    assert!(run(&core, &runs, &params(&approved.open_id, &hash, "list_issues", json!({}), None)).is_err(), "their open closed when another person signed in");
    assert!(runs.0.borrow().is_empty());

    // Back to the first reader: their approval is still there.
    sign_in(&core, "reader");
    assert!(matches!(get(&core, &page, &has, &hash).unwrap(), ArtifactAppConnection::Approved { .. }));
}

#[test]
fn signing_out_closes_every_open_and_refuses_calls_until_someone_signs_in() {
    let (_dir, core) = db();
    let (page, hash) = board();
    let has = Has(vec![claude()]);
    let approved = approve_with(&core, &page, &has, &hash, claude()).unwrap();
    let runs = Runs::default();
    let offered = run(&core, &runs, &params(&approved.open_id, &hash, "update_issue", json!({"a": 1}), None)).unwrap();
    let PersonalAppCallResult::ApprovalRequired { token, .. } = offered else { panic!("a write asks first") };

    crate::bridge_account::clear_user(&core.try_db().unwrap()).unwrap();
    let opens: i64 = core.try_db().unwrap().query_row("SELECT COUNT(*) FROM artifact_app_opens", [], |row| row.get(0)).unwrap();
    let waiting: i64 = core.try_db().unwrap().query_row("SELECT COUNT(*) FROM artifact_app_write_approvals", [], |row| row.get(0)).unwrap();
    assert_eq!((opens, waiting), (0, 0));
    assert!(run(&core, &runs, &params(&approved.open_id, &hash, "update_issue", json!({}), Some(&token))).is_err());
    assert!(get(&core, &page, &has, &hash).is_err(), "nobody signed in, nothing to approve for");
    assert!(approve_with(&core, &page, &has, &hash, claude()).is_err());
    assert!(runs.0.borrow().is_empty());
}

#[test]
fn closing_the_surface_closes_a_readers_open() {
    let (_dir, core) = db();
    let (page, hash) = board();
    let has = Has(vec![claude()]);
    let approved = approve_with(&core, &page, &has, &hash, claude()).unwrap();
    assert!(crate::apps::open::close_surface(&core.try_db().unwrap(), &approved.open_id).unwrap());
    let runs = Runs::default();
    assert!(run(&core, &runs, &params(&approved.open_id, &hash, "list_issues", json!({}), None)).is_err());
    assert!(!crate::apps::open::close_surface(&core.try_db().unwrap(), &approved.open_id).unwrap(), "closed once");
}

#[test]
fn an_approved_connection_that_is_gone_asks_again_and_ask_lists_the_choices() {
    let (_dir, core) = db();
    let (page, hash) = board();
    let codex = Connection { harness: "codex".into(), ..claude() };
    approve_with(&core, &page, &Has(vec![claude(), codex.clone()]), &hash, claude()).unwrap();

    // Claude lost the server; Codex still has it.
    assert_eq!(get(&core, &page, &Has(vec![codex.clone()]), &hash).unwrap(), ArtifactAppConnection::NeedsApproval { connections: vec![wire(&codex)] });
    // Nobody has it now.
    assert_eq!(get(&core, &page, &Has(vec![]), &hash).unwrap(), ArtifactAppConnection::NotConnected { server: "linear".into() });
    // Both have it: approved, unless the reader asks to switch.
    let both = Has(vec![claude(), codex.clone()]);
    assert!(matches!(get(&core, &page, &both, &hash).unwrap(), ArtifactAppConnection::Approved { .. }));
    assert_eq!(
        get_asking(&core, &page, &both, "board", &hash, Some(true)).unwrap(),
        ArtifactAppConnection::NeedsApproval { connections: vec![wire(&claude()), wire(&codex)] }
    );
}
