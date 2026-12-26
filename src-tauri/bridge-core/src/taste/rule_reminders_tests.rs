use std::path::Path;

use super::*;
use crate::chat_changes::{self, Phase};
use crate::runtime::DbLock;
use crate::taste::chat_rules::{glob_covers, CODE_KIND, REMINDER_HEADING};

const FIXTURE: &str = include_str!("../../../../testing/fixtures/taste-rule-globs.json");

fn git(cwd: &Path, args: &[&str]) {
    let output = crate::git::git_command(cwd).args(args).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

/// A repository with one commit, so a turn's snapshot has a parent.
pub(crate) fn repository() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    git(dir.path(), &["init", "-q"]);
    git(dir.path(), &["config", "user.email", "bridge-test@example.invalid"]);
    git(dir.path(), &["config", "user.name", "Bridge Test"]);
    git(dir.path(), &["config", "commit.gpgsign", "false"]);
    std::fs::write(dir.path().join("README.md"), "base\n").unwrap();
    git(dir.path(), &["add", "."]);
    git(dir.path(), &["commit", "-qm", "seed"]);
    dir
}

/// One finished turn of `session` that writes `paths`.
pub(crate) fn turn(repo: &Path, session: &str, paths: &[&str]) {
    chat_changes::record(repo, session, Phase::Start, Some("turn")).unwrap();
    for path in paths {
        let file = repo.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, format!("{session} wrote {path}\n")).unwrap();
    }
    chat_changes::record(repo, session, Phase::End, Some("turn")).unwrap();
}

fn open() -> (tempfile::TempDir, Connection) {
    let scratch = tempfile::tempdir().unwrap();
    let db = crate::store::open(&scratch.path().join("bridge.db")).unwrap();
    db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','P','/tmp/reminders-p','now')", []).unwrap();
    (scratch, db)
}

fn chat(db: &Connection, id: &str, workspace: &str, folder: &Path) {
    db.execute(
        "INSERT OR IGNORE INTO workspaces(id,project_id,title,path,status,created_at) VALUES(?1,'p','T',?2,'idle','now')",
        params![workspace, folder.to_string_lossy()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES(?1,?2,'claude','Chat','idle','estimated','direct')",
        params![id, workspace],
    )
    .unwrap();
}

/// Ana is signed in, in organization Acme and its team Platform, with team
/// rules syncing.
pub(crate) fn in_a_team(db: &Connection) {
    use crate::cloud_sync::store;
    crate::bridge_account::store_user(
        db,
        &bridge_protocol::messages::AccountUser { id: "ana".into(), email: "ana@example.com".into(), name: "Ana".into(), avatar_url: None, organization_id: None },
    )
    .unwrap();
    let owner = |id: &str, kind: &str, name: &str, parent: Option<&str>| store::CloudOwnerRow {
        owner_id: id.into(),
        kind: kind.into(),
        name: name.into(),
        org_id: Some("org_1".into()),
        parent_owner_id: parent.map(str::to_owned),
        role: "member".into(),
        workos_organization_id: None,
    };
    let tx = db.unchecked_transaction().unwrap();
    store::replace_owners(&tx, "ana", &[owner("own_org", "org", "Acme", None), owner("own_team", "team", "Platform", Some("own_org"))], chrono::Utc::now()).unwrap();
    tx.commit().unwrap();
    store::set_enabled(db, "ana", "taste_rule", true).unwrap();
    store::track(db, "own_org", "org", "taste_rule", "ana").unwrap();
    store::track(db, "own_team", "team", "taste_rule", "ana").unwrap();
}

/// A rule an admin published `minutes` ago.
pub(crate) fn team_rule(db: &Connection, owner: &str, id: &str, body: &str, locked: bool, globs: &[&str], minutes: i64) {
    let owner_kind = if owner == "own_org" { "org" } else { "team" };
    let at = (chrono::Utc::now() - chrono::Duration::minutes(minutes)).to_rfc3339();
    crate::cloud_sync::store::put_shared(
        db,
        &crate::cloud_sync::store::SharedRecord {
            owner_id: owner.into(),
            owner_kind: owner_kind.into(),
            collection: "taste_rule".into(),
            record_id: id.into(),
            scope_key: "account".into(),
            schema_version: 1,
            rev: 1,
            locked,
            payload: serde_json::json!({ "kind": CODE_KIND, "body": body, "status": "active", "path_globs": globs, "provenance": "team_playbook", "created_at": at }),
            updated_at: at,
        },
    )
    .unwrap();
}

/// A chat `chat` in `repo`, in Ana's team.
fn setup(repo: &Path) -> (tempfile::TempDir, DbLock) {
    let (scratch, db) = open();
    chat(&db, "chat", "w1", repo);
    in_a_team(&db);
    (scratch, DbLock::new(db))
}

fn for_turn(lock: &DbLock, session_id: &str) -> (Option<Owed>, Vec<serde_json::Value>) {
    let rules = read(&lock.lock().unwrap(), session_id);
    for_rules(session_id, rules, std::time::Duration::ZERO)
}

fn remember(lock: &DbLock, owed: &Owed) {
    record(&lock.lock().unwrap(), "chat", &owed.ids).unwrap();
}

#[test]
fn rule_globs_match_paths_as_the_shared_fixture_says() {
    let fixture: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 20, "the fixture covers the cases the contract names");
    for case in cases {
        let (glob, path) = (case["glob"].as_str().unwrap(), case["path"].as_str().unwrap());
        assert_eq!(glob_covers(glob, path), case["matches"].as_bool().unwrap(), "{glob} against {path}");
    }
}

#[test]
fn a_turn_after_the_chat_edits_covered_files_is_reminded_once() {
    let repo = repository();
    let (_scratch, lock) = setup(repo.path());
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_tsx_rule", "Components export one default", false, &["src/**/*.tsx"], 1);
    team_rule(&lock.lock().unwrap(), "own_org", "pbk_sql_rule", "Queries go through the repository layer", true, &["db/**"], 2);

    let (owed, commit) = for_turn(&lock, "chat");
    assert_eq!(owed, None, "no turn has changed anything yet");
    assert_eq!(commit.len(), 2, "the commit hook knows both rules from the start");

    turn(repo.path(), "chat", &["src/app/page.tsx"]);
    let (owed, _) = for_turn(&lock, "chat");
    let owed = owed.expect("the edit is covered");
    assert_eq!(owed.ids, ["pbk_tsx_rule"], "only the rule whose glob covers the edit");
    assert!(owed.text.starts_with(REMINDER_HEADING), "{}", owed.text);
    assert!(owed.text.contains("[pbk_tsx_] team rule (Platform) (paths: src/**/*.tsx): Prefer: Components export one default"), "{}", owed.text);
    assert!(!owed.text.contains("repository layer"));

    let (again, _) = for_turn(&lock, "chat");
    assert_eq!(again.as_ref(), Some(&owed), "owed until a turn delivers it");
    remember(&lock, &owed);
    assert_eq!(for_turn(&lock, "chat").0, None, "once per chat");

    turn(repo.path(), "chat", &["src/app/layout.tsx", "db/schema.sql"]);
    let owed = for_turn(&lock, "chat").0.expect("a new covered path brings the other rule");
    assert_eq!(owed.ids, ["pbk_sql_rule"], "the delivered rule is not said twice");
    assert!(owed.text.contains("required team rule (Acme)"), "{}", owed.text);
}

#[test]
fn use_in_new_chats_off_sends_no_reminder_and_clears_the_commit_rules() {
    use bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE;
    let repo = repository();
    let (_scratch, lock) = setup(repo.path());
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_tsx_rule", "Components export one default", false, &["src/**/*.tsx"], 1);
    turn(repo.path(), "chat", &["src/app/page.tsx"]);
    let (owed, commit) = for_turn(&lock, "chat");
    assert!(owed.is_some() && commit.len() == 1, "on by default");

    crate::memory_packet::set_injection(&lock.lock().unwrap(), ACCOUNT_MEMORY_SCOPE, false).unwrap();
    assert_eq!(for_turn(&lock, "chat"), (None, Vec::new()), "off: the empty list clears what a hook was given");
    assert!(read(&lock.lock().unwrap(), "chat").unwrap().folder.is_none(), "and no git read");

    crate::memory_packet::set_injection(&lock.lock().unwrap(), ACCOUNT_MEMORY_SCOPE, true).unwrap();
    assert!(for_turn(&lock, "chat").0.is_some(), "back on, the rule is still owed");
}

#[test]
fn a_sent_message_leaves_before_a_late_snapshot_and_a_queued_follow_up_waits_for_it() {
    let repo = repository();
    let (_scratch, lock) = setup(repo.path());
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_tsx_rule", "Components export one default", false, &["src/**/*.tsx"], 1);
    chat_changes::record(repo.path(), "chat", Phase::Start, Some("t1")).unwrap();
    std::fs::create_dir_all(repo.path().join("src/app")).unwrap();
    std::fs::write(repo.path().join("src/app/page.tsx"), "edit\n").unwrap();

    // The worker is busy: the turn's End snapshot waits in the queue.
    let (held, release) = (std::sync::mpsc::channel(), std::sync::mpsc::channel::<()>());
    let holder = std::thread::spawn(move || {
        let _guard = chat_changes::hold_snapshots();
        held.0.send(()).unwrap();
        release.1.recv().unwrap();
    });
    held.1.recv().unwrap();
    chat_changes::enqueue(chat_changes::Job { repo: repo.path().to_path_buf(), session_id: "chat".into(), phase: Phase::End, turn: Some("t1".into()) });

    // The snapshot cannot land until `release`, so returning at all shows the
    // send did not wait for it.
    assert_eq!(for_turn(&lock, "chat").0, None, "matched without the late snapshot");
    assert!(!chat_changes::wait_for_end("chat", std::time::Duration::from_millis(100)), "the wait is bounded");
    let releaser = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        release.0.send(()).unwrap();
    });

    let rules = read(&lock.lock().unwrap(), "chat");
    let owed = for_rules("chat", rules, QUEUED_WAIT).0;
    assert_eq!(owed.map(|owed| owed.ids), Some(vec!["pbk_tsx_rule".to_owned()]), "the queued follow-up sees the edit of the turn before");
    releaser.join().unwrap();
    holder.join().unwrap();
    assert!(chat_changes::wait_for_end("chat", std::time::Duration::from_secs(5)), "nothing left pending");
    assert!(for_turn(&lock, "chat").0.is_some(), "and so does the next sent message");
}

#[test]
fn another_chats_edits_and_the_persons_own_never_count() {
    let repo = repository();
    let (_scratch, lock) = setup(repo.path());
    chat(&lock.lock().unwrap(), "other", "w1", repo.path());
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_tsx_rule", "Components export one default", false, &["src/**/*.tsx"], 1);

    turn(repo.path(), "other", &["src/a.tsx"]);
    std::fs::write(repo.path().join("src/loose.tsx"), "the person's edit\n").unwrap();
    assert_eq!(for_turn(&lock, "chat").0, None, "the other chat's turn and the person's edit are theirs");
    assert!(for_turn(&lock, "other").0.is_some(), "the other chat is reminded");
}

#[test]
fn personal_rules_and_rules_without_globs_are_never_reminded() {
    let repo = repository();
    let (_scratch, lock) = setup(repo.path());
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_everywhere", "Wrap errors with context", true, &[], 1);
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_blank", "Blank globs apply everywhere", false, &["  "], 2);
    let personal = crate::memory_ledger::save_taste_rule(&lock.lock().unwrap(), "account:local", CODE_KIND, "Early returns", None).unwrap().id;
    lock.lock().unwrap().execute("UPDATE memory_records SET path_globs='[\"src/**\"]' WHERE id=?1", params![personal]).unwrap();

    turn(repo.path(), "chat", &["src/a.rs"]);
    let rules = read(&lock.lock().unwrap(), "chat").unwrap();
    assert!(rules.commit_rules.is_empty(), "{:?}", rules.commit_rules);
    assert!(rules.folder.is_none(), "no rule to match means no git read");
    assert_eq!(for_turn(&lock, "chat"), (None, Vec::new()));
}

#[test]
fn a_turn_takes_at_most_eight_rules_and_the_rest_wait_for_the_next() {
    let repo = repository();
    let (_scratch, lock) = setup(repo.path());
    for n in 0..11 {
        team_rule(&lock.lock().unwrap(), "own_team", &format!("pbk_{n:02}"), &format!("Rule {n}"), false, &["src/**"], n);
    }
    turn(repo.path(), "chat", &["src/a.rs"]);
    let first = for_turn(&lock, "chat").0.unwrap();
    assert_eq!(first.ids.len(), chat_rules::MAX_REMINDERS_PER_TURN);
    assert_eq!(first.ids[0], "pbk_00", "newest first, as the packet orders them");
    remember(&lock, &first);
    let second = for_turn(&lock, "chat").0.expect("the rest stay owed");
    assert_eq!(second.ids, ["pbk_08", "pbk_09", "pbk_10"]);
    remember(&lock, &second);
    assert_eq!(for_turn(&lock, "chat").0, None);
}

#[test]
fn the_character_budget_holds_but_never_drops_a_lone_long_rule() {
    let repo = repository();
    let (_scratch, lock) = setup(repo.path());
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_long", &"x".repeat(2_000), true, &["src/**"], 1);
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_short", "Short rule", false, &["src/**"], 2);
    turn(repo.path(), "chat", &["src/a.rs"]);

    let first = for_turn(&lock, "chat").0.unwrap();
    assert_eq!(first.ids, ["pbk_long"], "a rule over the budget still goes, alone");
    remember(&lock, &first);
    assert_eq!(for_turn(&lock, "chat").0.unwrap().ids, ["pbk_short"]);

    for n in 0..6 {
        team_rule(&lock.lock().unwrap(), "own_team", &format!("pbk_mid_{n}"), &"y".repeat(450), false, &["lib/**"], 10 + n);
    }
    turn(repo.path(), "chat", &["lib/a.rs"]);
    let capped = for_turn(&lock, "chat").0.unwrap();
    assert!(capped.ids.len() < 6, "{:?}", capped.ids);
    let lines: usize = capped.text[REMINDER_HEADING.len()..].chars().count();
    assert!(lines <= chat_rules::MAX_REMINDER_CHARS, "{lines}");
}

#[test]
fn a_folder_that_is_not_a_repository_owes_nothing_and_still_lists_commit_rules() {
    let folder = tempfile::tempdir().unwrap();
    let (_scratch, lock) = setup(folder.path());
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_tsx_rule", "Components export one default", false, &["src/**/*.tsx"], 1);
    let (owed, commit) = for_turn(&lock, "chat");
    assert_eq!(owed, None);
    assert_eq!(commit.len(), 1);
}

#[test]
fn commit_rules_carry_each_rules_id_line_and_globs() {
    let repo = repository();
    let (_scratch, lock) = setup(repo.path());
    team_rule(&lock.lock().unwrap(), "own_org", "pbk_sql_rule", "Queries go through the repository layer", true, &["db/**"], 1);
    team_rule(&lock.lock().unwrap(), "own_team", "pbk_everywhere", "Wrap errors with context", false, &[], 2);
    let (_, commit) = for_turn(&lock, "chat");
    assert_eq!(
        commit,
        [serde_json::json!({
            "id": "pbk_sql_rule",
            "line": "[pbk_sql_] required team rule (Acme) (paths: db/**): Prefer: Queries go through the repository layer",
            "globs": ["db/**"],
        })]
    );
}

#[test]
fn reminders_are_kept_per_chat_and_go_with_the_chat() {
    let repo = repository();
    let (_scratch, lock) = setup(repo.path());
    let db = lock.lock().unwrap();
    chat(&db, "other", "w1", repo.path());
    record(&db, "chat", &["pbk_a".into(), "pbk_b".into()]).unwrap();
    record(&db, "chat", &["pbk_a".into()]).unwrap();
    record(&db, "other", &["pbk_a".into()]).unwrap();
    assert_eq!(reminded(&db, "chat").unwrap().len(), 2, "recording twice keeps one row");
    db.execute("DELETE FROM sessions WHERE id='chat'", []).unwrap();
    assert!(reminded(&db, "chat").unwrap().is_empty(), "a deleted chat's reminders go with it");
    assert_eq!(reminded(&db, "other").unwrap().len(), 1);
}
