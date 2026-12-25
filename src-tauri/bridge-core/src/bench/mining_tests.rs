use super::*;
use crate::bench::fixtures::{seed_chat, Repo};
use serde_json::json;

const FORK: &str = "1111111111111111111111111111111111111111";
const HEAD: &str = "2222222222222222222222222222222222222222";
const LANDED: &str = "3333333333333333333333333333333333333333";
const BEFORE: &str = "4444444444444444444444444444444444444444";
const MIDWAY: &str = "5555555555555555555555555555555555555555";

fn at(hour: u32) -> DateTime<Utc> {
    parse_time(&format!("2026-12-01T{hour:02}:00:00Z")).unwrap()
}

/// A history that answers from fields. Defaults describe one pull request,
/// squashed at noon, written after the chat began.
struct Fake {
    landings: HashMap<u64, Landing>,
    reverted: bool,
    missing: Vec<&'static str>,
    ancestors: Vec<(&'static str, &'static str)>,
    span: Option<Span>,
    snapshots: Option<chat_changes::RecordedChange>,
    kept: Kept,
}

fn landing() -> Landing {
    Landing { commit: LANDED.into(), parent: BEFORE.into(), is_merge: false, at: at(12), subject: "fix(parser): tabs (#7)".into() }
}

impl Default for Fake {
    fn default() -> Self {
        Self {
            landings: HashMap::from([(7, landing())]),
            reverted: false,
            missing: Vec::new(),
            ancestors: Vec::new(),
            span: Some(Span { files: vec!["src/a.rs".into(), "src/b.rs".into()], first_authored: Some(at(10)) }),
            snapshots: None,
            kept: Kept::No,
        }
    }
}

impl History for Fake {
    fn landing(&self, pull_request: u64) -> Option<Landing> {
        self.landings.get(&pull_request).cloned()
    }
    fn reverted(&self, _landing: &Landing) -> bool {
        self.reverted
    }
    fn exists(&self, commit: &str) -> bool {
        !self.missing.contains(&commit)
    }
    fn is_ancestor(&self, ancestor: &str, descendant: &str) -> bool {
        self.ancestors.contains(&(ancestor, descendant))
    }
    fn fork_point(&self, _left: &str, _right: &str) -> Option<String> {
        self.exists(FORK).then(|| FORK.to_owned())
    }
    fn span(&self, _start: &str, _reference: &str) -> Option<Span> {
        self.span.clone()
    }
    fn snapshots(&self, _session_id: &str) -> Option<chat_changes::RecordedChange> {
        self.snapshots.clone()
    }
    fn kept(&self, _change: &chat_changes::RecordedChange) -> Kept {
        self.kept
    }
}

fn said(text: &str, hour: u32) -> Message {
    Message { text: text.into(), at: Some(at(hour)), has_attachments: false }
}

fn chat() -> Chat {
    Chat {
        session_id: "s".into(),
        workspace_id: "w".into(),
        title: "Tabs".into(),
        folders: vec!["/repo".into()],
        model: None,
        messages: vec![said("Make the parser accept tabs", 9), said("Cover mixed indentation too", 11)],
        start_state: None,
        pull_requests: vec![LinkedPullRequest { number: 7, title: "fix(parser): tabs".into(), head: HEAD.into(), closed: false }],
        verified: false,
    }
}

fn judge(chat: &Chat, history: &Fake) -> Result<Task, BenchExclusion> {
    classify(chat, "/repo", history)
}

#[test]
fn a_merged_pull_request_is_a_task() {
    let task = judge(&chat(), &Fake::default()).unwrap();
    assert_eq!((task.start_commit.as_str(), task.reference_commit.as_str()), (FORK, HEAD));
    assert_eq!((task.source, task.pull_request, task.family, task.changed_files), (BenchOutcomeSource::PullRequest, Some(7), BenchFamily::Fix, 2));
    assert_eq!(task.messages, ["Make the parser accept tabs", "Cover mixed indentation too"]);
    assert_eq!(task.id, judge(&chat(), &Fake::default()).unwrap().id, "the same chat makes the same id");
}

#[test]
fn a_dropped_branch_falls_back_to_its_squash_commit() {
    let history = Fake { missing: vec![HEAD], ..Fake::default() };
    let task = judge(&chat(), &history).unwrap();
    assert_eq!((task.start_commit.as_str(), task.reference_commit.as_str()), (BEFORE, LANDED));
    let early = Some(Span { files: vec!["a".into()], first_authored: Some(at(7)) });
    assert!(judge(&chat(), &Fake { missing: vec![HEAD], span: early, ..Fake::default() }).is_ok(), "a squash commit's date is not the branch's");
    let mut unnamed = chat();
    unnamed.pull_requests[0].head = "main".into();
    assert_eq!(judge(&unnamed, &Fake::default()).unwrap().reference_commit, LANDED);
    let mut merged = landing();
    merged.is_merge = true;
    let history = Fake { missing: vec![HEAD], landings: HashMap::from([(7, merged)]), ..Fake::default() };
    assert_eq!(judge(&chat(), &history), Err(BenchExclusion::NoStartState), "a merge commit's diff is not the branch's");
}

#[test]
fn messages_after_the_change_landed_are_not_part_of_the_task() {
    let mut chat = chat();
    chat.messages.push(said("Now write the release notes", 15));
    assert_eq!(judge(&chat, &Fake::default()).unwrap().messages.len(), 2);
}

#[test]
fn every_exclusion_has_its_reason() {
    let with = |edit: fn(&mut Chat, &mut Fake)| {
        let (mut chat, mut history) = (chat(), Fake::default());
        edit(&mut chat, &mut history);
        judge(&chat, &history).unwrap_err()
    };
    assert_eq!(with(|_, history| history.reverted = true), BenchExclusion::Reverted);
    assert_eq!(with(|_, history| history.landings.clear()), BenchExclusion::NoOutcome);
    assert_eq!(with(|chat, _| chat.pull_requests.clear()), BenchExclusion::NoOutcome);
    assert_eq!(
        with(|chat, history| {
            history.landings.clear();
            chat.pull_requests[0].closed = true;
        }),
        BenchExclusion::Abandoned
    );
    assert_eq!(
        with(|chat, history| {
            history.landings.insert(8, landing());
            chat.pull_requests.push(LinkedPullRequest { number: 8, title: "x".into(), head: HEAD.into(), closed: false });
        }),
        BenchExclusion::SeveralChanges
    );
    assert_eq!(with(|_, history| history.missing = vec![FORK]), BenchExclusion::NoStartState, "the start commit was collected");
    assert_eq!(with(|_, history| history.span = None), BenchExclusion::NoStartState);
    assert_eq!(with(|_, history| history.span = Some(Span::default())), BenchExclusion::NoOutcome, "an empty change");
    assert_eq!(with(|chat, _| chat.messages.clear()), BenchExclusion::NoStartState);
    assert_eq!(with(|chat, _| chat.messages = vec![said("Make it faster please", 13)]), BenchExclusion::NoStartState, "the chat came later");
}

#[test]
fn a_request_that_leans_on_something_else_is_left_out() {
    for text in [
        "Fix https://example.com/issues/12 please",
        "Please look at #482 and fix it",
        "Resolve issue 91 in the parser",
        "Address the comments on PR #12",
        "Why does this look wrong? [Image #1]",
        "can you review this issue and say what is left",
        "What is in that screenshot, and why is it blank",
        "go",
        "   ",
    ] {
        let mut chat = chat();
        chat.messages[0].text = text.into();
        assert_eq!(judge(&chat, &Fake::default()), Err(BenchExclusion::NeedsOutsideContext), "{text}");
    }
    let mut attached = chat();
    attached.messages[0].has_attachments = true;
    assert_eq!(judge(&attached, &Fake::default()), Err(BenchExclusion::NeedsOutsideContext));
    for text in ["The page at http://localhost:3000/a shows nothing", "Use color #fff for the border of cards", "Support UTF-8 input in the parser", "Add a jump button and make a PR"] {
        let mut chat = chat();
        chat.messages[0].text = text.into();
        assert!(judge(&chat, &Fake::default()).is_ok(), "{text}");
    }
    for (text, expected) in [("Go do it now", true), ("Go do it up", false)] {
        let mut chat = chat();
        chat.messages[0].text = text.into();
        assert_eq!(judge(&chat, &Fake::default()).is_ok(), expected, "twelve characters can be a request: {text}");
    }
}

#[test]
fn work_that_predates_the_chat_is_left_out() {
    let early = Span { files: vec!["a".into()], first_authored: Some(at(7)) };
    let history = Fake { span: Some(early), ..Fake::default() };
    assert_eq!(judge(&chat(), &history), Err(BenchExclusion::NoStartState));
    let close = Span { files: vec!["a".into()], first_authored: Some(at(9) - Duration::minutes(2)) };
    assert!(judge(&chat(), &Fake { span: Some(close), ..Fake::default() }).is_ok(), "clocks differ");
    let edge = Span { files: vec!["a".into()], first_authored: Some(at(9) - CLOCK_SLACK) };
    assert!(judge(&chat(), &Fake { span: Some(edge), ..Fake::default() }).is_ok());
}

#[test]
fn uncommitted_work_under_the_first_message_is_left_out_only_where_the_change_grew_from_it() {
    let mut chat = chat();
    chat.start_state = Some(StartState { head: FORK.into(), dirty: true });
    let grew = || Fake { ancestors: vec![(FORK, HEAD)], ..Fake::default() };
    assert_eq!(judge(&chat, &grew()), Err(BenchExclusion::NoStartState));
    assert!(judge(&chat, &Fake::default()).is_ok(), "the change was made in another checkout");
    chat.start_state = Some(StartState { head: FORK.into(), dirty: false });
    assert!(judge(&chat, &grew()).is_ok());
    chat.start_state = Some(StartState { head: "main".into(), dirty: true });
    assert!(judge(&chat, &Fake { ancestors: vec![("main", HEAD)], ..Fake::default() }).is_ok(), "a start that names no commit says nothing");
}

#[test]
fn a_chat_that_joined_a_branch_starts_where_it_joined() {
    let mut chat = chat();
    chat.start_state = Some(StartState { head: MIDWAY.into(), dirty: false });
    let history = Fake { ancestors: vec![(FORK, MIDWAY), (MIDWAY, HEAD)], ..Fake::default() };
    assert_eq!(judge(&chat, &history).unwrap().start_commit, MIDWAY);
    for elsewhere in [(FORK, MIDWAY), (MIDWAY, HEAD)] {
        let history = Fake { ancestors: vec![elsewhere], ..Fake::default() };
        assert_eq!(judge(&chat, &history).unwrap().start_commit, FORK, "it joined another branch: {elsewhere:?}");
    }
}

#[test]
fn names_that_are_not_commits_never_reach_git() {
    assert!(!is_commit_name("--upload-pack=x") && !is_commit_name("") && !is_commit_name("HEAD") && !is_commit_name(&"g".repeat(40)));
    assert!(is_commit_name(HEAD));
}

fn snapshots() -> chat_changes::RecordedChange {
    chat_changes::RecordedChange { start: FORK.into(), end: HEAD.into(), paths: vec!["a.rs".into()], ended_at: "2026-12-01T12:00:00+00:00".into() }
}

#[test]
fn snapshots_count_only_when_the_work_was_kept_or_verified() {
    let mut chat = chat();
    chat.pull_requests.clear();
    let history = |kept| Fake { landings: HashMap::new(), snapshots: Some(snapshots()), kept, ..Fake::default() };
    let task = judge(&chat, &history(Kept::Landed)).unwrap();
    assert_eq!((task.source, task.reference_paths.as_slice()), (BenchOutcomeSource::ChatSnapshots, ["a.rs".to_owned()].as_slice()));
    assert_eq!(judge(&chat, &history(Kept::No)), Err(BenchExclusion::NoOutcome));
    assert_eq!(judge(&chat, &history(Kept::Undone)), Err(BenchExclusion::Reverted));
    chat.verified = true;
    assert!(judge(&chat, &history(Kept::No)).is_ok());
}

#[test]
fn secrets_in_the_request_are_redacted() {
    let mut chat = chat();
    let secret = format!("ghp_{}", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
    chat.messages[0].text = format!("Make the parser accept tabs, the token is {secret}");
    let task = judge(&chat, &Fake::default()).unwrap();
    assert!(!task.messages[0].contains(&secret), "{}", task.messages[0]);
}

#[test]
fn families_follow_the_conventional_prefix() {
    for (title, expected) in [
        ("feat(bench): add it", BenchFamily::Feature),
        ("Fix: a thing", BenchFamily::Fix),
        ("refactor!: move", BenchFamily::Refactor),
        ("docs: say why", BenchFamily::Docs),
        ("test: cover tabs", BenchFamily::Tests),
        ("perf: faster", BenchFamily::Performance),
        ("ci: pin", BenchFamily::Chore),
        ("Update the parser", BenchFamily::Other),
        ("", BenchFamily::Other),
    ] {
        assert_eq!(family(title), expected, "{title}");
    }
}

#[test]
fn a_change_two_chats_hold_belongs_to_the_older_one() {
    let named = |id: &str| Chat { session_id: id.into(), ..chat() };
    let chats = [named("newer"), named("older")];
    let mined = collect(&chats, chats.iter().map(|chat| judge(chat, &Fake::default())));
    assert_eq!(mined.tasks.iter().map(|task| task.session_id.as_str()).collect::<Vec<_>>(), ["older"]);
    assert_eq!((mined.excluded.len(), mined.excluded[0].session_id.as_str()), (1, "newer"));
}

// Real repositories.

fn mine(chats: &[Chat]) -> Mined {
    Miner::open(chats, &Memo::default()).mine(chats)
}

fn real_chat(repo: &Repo, head: &str, began: DateTime<Utc>) -> Chat {
    Chat {
        folders: vec!["/gone".into(), repo.path().to_string_lossy().into_owned()],
        messages: vec![Message { text: "Make the parser accept tabs".into(), at: Some(began), has_attachments: false }],
        pull_requests: vec![LinkedPullRequest { number: 7, title: "feat: tabs".into(), head: head.into(), closed: false }],
        ..chat()
    }
}

/// A branch with one commit, and where it forked.
fn branch(repo: &Repo) -> (String, String, DateTime<Utc>) {
    let fork = repo.git(&["rev-parse", "HEAD"]);
    let began = repo.now();
    repo.git(&["checkout", "-q", "-b", "work"]);
    repo.write("src/tabs.rs", "tabs\n");
    let head = repo.commit("wip");
    (fork, head, began)
}

#[test]
fn a_squashed_branch_is_mined_from_git() {
    let repo = Repo::new();
    let (fork, head, began) = branch(&repo);
    repo.git(&["checkout", "-q", "main"]);
    repo.write("other.txt", "someone else\n");
    repo.commit("chore: unrelated (#6)");
    repo.squash("work", "feat: tabs (#7)");
    let mined = mine(&[real_chat(&repo, &head, began)]);
    assert_eq!(mined.excluded, []);
    let task = &mined.tasks[0];
    assert_eq!((task.start_commit.as_str(), task.reference_commit.as_str(), task.changed_files), (fork.as_str(), head.as_str(), 1));
    assert_eq!(task.repository, repo.path().to_string_lossy());
}

#[test]
fn a_merge_commit_is_mined_from_git() {
    let repo = Repo::new();
    let (fork, head, began) = branch(&repo);
    repo.git(&["checkout", "-q", "main"]);
    repo.git(&["merge", "-q", "--no-ff", "work", "-m", "Merge pull request #7 from me/work"]);
    let mined = mine(&[real_chat(&repo, &head, began)]);
    assert_eq!((mined.tasks[0].start_commit.as_str(), mined.tasks[0].reference_commit.as_str()), (fork.as_str(), head.as_str()));
}

#[test]
fn a_branch_git_dropped_is_mined_from_its_squash_commit_and_never_from_a_merge() {
    for squashed in [true, false] {
        let repo = Repo::new();
        let (_, _, began) = branch(&repo);
        repo.write("src/spaces.rs", "spaces\n");
        repo.commit("wip");
        let landed = if squashed {
            repo.squash("work", "feat: tabs (#7)")
        } else {
            repo.git(&["checkout", "-q", "main"]);
            repo.git(&["merge", "-q", "--no-ff", "work", "-m", "Merge pull request #7 from me/work"]);
            repo.git(&["rev-parse", "HEAD"])
        };
        let mined = mine(&[real_chat(&repo, HEAD, began)]);
        if squashed {
            assert_eq!((mined.tasks[0].reference_commit.as_str(), mined.tasks[0].changed_files), (landed.as_str(), 2));
        } else {
            assert_eq!(mined.excluded[0].reason, BenchExclusion::NoStartState);
        }
    }
}

#[test]
fn uncommitted_work_is_judged_by_where_git_says_it_was() {
    let repo = Repo::new();
    let (fork, head, began) = branch(&repo);
    repo.git(&["checkout", "-q", "main"]);
    let elsewhere = repo.commit("chore: unrelated (#6)");
    repo.squash("work", "feat: tabs (#7)");
    let dirty = |head_then: &str| Chat { start_state: Some(StartState { head: head_then.into(), dirty: true }), ..real_chat(&repo, &head, began) };
    assert_eq!(mine(&[dirty(&fork)]).excluded[0].reason, BenchExclusion::NoStartState);
    assert_eq!(mine(&[dirty(&elsewhere)]).tasks.len(), 1);
}

#[test]
fn a_revert_counts_for_seven_days() {
    for (days, expected) in [(2, true), (9, false)] {
        let repo = Repo::new();
        let (_, head, began) = branch(&repo);
        let landed = repo.squash("work", "feat: tabs (#7)");
        repo.wait(days * 86_400);
        repo.git(&["revert", "--no-edit", &landed]);
        let mined = mine(&[real_chat(&repo, &head, began)]);
        assert_eq!(mined.excluded.iter().any(|chat| chat.reason == BenchExclusion::Reverted), expected, "{days} days");
    }
}

#[test]
fn a_github_revert_names_the_title() {
    let repo = Repo::new();
    let (_, head, began) = branch(&repo);
    repo.squash("work", "feat: tabs (#7)");
    repo.git(&["rm", "-q", "src/tabs.rs"]);
    repo.commit("Revert \"feat: tabs (#7)\" (#8)\n\nReverts me/repo#7");
    assert_eq!(mine(&[real_chat(&repo, &head, began)]).excluded[0].reason, BenchExclusion::Reverted);
}

#[test]
fn commits_git_dropped_exclude_the_chat_without_failing_the_others() {
    let repo = Repo::new();
    let (_, head, began) = branch(&repo);
    repo.squash("work", "feat: tabs (#7)");
    let mut lost = real_chat(&repo, &head, began);
    lost.session_id = "lost".into();
    lost.pull_requests[0].number = 99;
    let nowhere = Chat { session_id: "nowhere".into(), folders: vec!["/gone".into()], ..chat() };
    let mined = mine(&[lost, nowhere, real_chat(&repo, &head, began)]);
    assert_eq!(mined.tasks.len(), 1);
    assert_eq!(
        mined.excluded.iter().map(|chat| (chat.session_id.as_str(), chat.reason)).collect::<Vec<_>>(),
        [("lost", BenchExclusion::NoOutcome), ("nowhere", BenchExclusion::NonGit)]
    );
}

#[test]
fn a_chats_own_snapshots_are_mined_when_main_kept_the_content() {
    let repo = Repo::new();
    let path = repo.path();
    chat_changes::record(&path, "s", chat_changes::Phase::Start, Some("t")).unwrap();
    repo.write("src/tabs.rs", "tabs\n");
    chat_changes::record(&path, "s", chat_changes::Phase::End, Some("t")).unwrap();
    let mut chat = real_chat(&repo, HEAD, repo.now());
    chat.pull_requests.clear();
    assert_eq!(mine(std::slice::from_ref(&chat)).excluded[0].reason, BenchExclusion::NoOutcome, "nobody committed it");
    repo.wait(100_000_000);
    repo.commit("feat: tabs");
    repo.write("src/tabs.rs", "more tabs\n");
    repo.commit("feat: more tabs");
    let task = mine(std::slice::from_ref(&chat)).tasks.remove(0);
    assert_eq!((task.source, task.reference_paths.as_slice()), (BenchOutcomeSource::ChatSnapshots, ["src/tabs.rs".to_owned()].as_slice()));
    repo.git(&["rm", "-q", "src/tabs.rs"]);
    repo.commit("drop it");
    assert_eq!(mine(&[chat]).excluded[0].reason, BenchExclusion::Reverted);
}

/// The second look costs no Git for what cannot change, and still sees the
/// default branch move.
#[test]
fn a_second_look_is_cheap_and_still_sees_a_revert() {
    let repo = Repo::new();
    let (_, head, began) = branch(&repo);
    let landed = repo.squash("work", "feat: tabs (#7)");
    let chats = [real_chat(&repo, &head, began)];
    let memo = Memo::default();
    assert_eq!(Miner::open(&chats, &memo).mine(&chats).tasks.len(), 1);
    let miner = Miner::open(&chats, &memo);
    let before = git::git_processes_started_on_this_thread();
    assert_eq!(classify(&chats[0], "/repo", miner.history(0).unwrap()).map(|task| task.reference_commit), Ok(head));
    assert_eq!(git::git_processes_started_on_this_thread(), before);
    repo.git(&["revert", "--no-edit", &landed]);
    assert_eq!(Miner::open(&chats, &memo).mine(&chats).excluded[0].reason, BenchExclusion::Reverted);
}

#[test]
fn only_chats_whose_work_landed_need_their_messages() {
    let repo = Repo::new();
    let (_, head, began) = branch(&repo);
    repo.squash("work", "feat: tabs (#7)");
    chat_changes::record(&repo.path(), "snap", chat_changes::Phase::Start, None).unwrap();
    let chats = [
        real_chat(&repo, &head, began),
        Chat { session_id: "open".into(), pull_requests: vec![LinkedPullRequest { number: 9, ..real_chat(&repo, &head, began).pull_requests.remove(0) }], ..real_chat(&repo, &head, began) },
        Chat { session_id: "snap".into(), pull_requests: Vec::new(), ..real_chat(&repo, &head, began) },
        Chat { folders: vec!["/gone".into()], ..real_chat(&repo, &head, began) },
    ];
    let memo = Memo::default();
    let miner = Miner::open(&chats, &memo);
    assert_eq!(chats.iter().enumerate().map(|(index, chat)| miner.needs_words(index, chat)).collect::<Vec<_>>(), [true, false, true, false]);
}

// The store.

fn store() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    seed_chat(&db, "s");
    (dir, db)
}

fn say(db: &Connection, session: &str, sequence: i64, payload: Value) {
    db.execute(
        "INSERT INTO session_entries(id,session_id,sequence,kind,payload,created_at) VALUES(?1,?2,?3,'user.message',?4,'2026-12-01T09:00:00Z')",
        params![format!("{session}-{sequence}"), session, sequence, payload.to_string()],
    )
    .unwrap();
}

#[test]
fn only_a_persons_own_top_level_chats_are_read() {
    let (_dir, db) = store();
    for (id, change) in [
        ("child", "parent_session_id='s'"),
        ("hidden", "incognito=1"),
        ("internal", "kind='extraction'"),
        ("future", "kind='a_kind_added_later'"),
        ("nowhere", "workspace_id=NULL"),
        ("lead", "kind='orchestrator'"),
    ] {
        seed_chat(&db, id);
        db.execute(&format!("UPDATE sessions SET {change} WHERE id='{id}'"), []).unwrap();
    }
    let read = |scope: &Scope| {
        let mut ids: Vec<String> = read_chats(&db, scope).unwrap().into_iter().map(|chat| chat.session_id).collect();
        ids.sort();
        ids
    };
    assert_eq!(read(&Scope::default()), ["lead", "s"]);
    assert_eq!(read(&Scope { sessions: Some(vec!["s".into(), "hidden".into()]), ..Scope::default() }), ["s"], "naming a chat does not unlock it");
    assert!(read(&Scope { workspaces: Some(vec!["other".into()]), ..Scope::default() }).is_empty());
}

#[test]
fn a_chat_that_was_only_opened_keeps_its_age() {
    let (_dir, db) = store();
    seed_chat(&db, "joined");
    db.execute_batch(
        "UPDATE sessions SET started_at='2026-12-02T09:00:00Z' WHERE id='joined';
         UPDATE sessions SET listed_at='2026-12-01T09:00:00Z', started_at='2026-12-03T09:00:00Z' WHERE id='s';",
    )
    .unwrap();
    let ids: Vec<String> = read_chats(&db, &Scope::default()).unwrap().into_iter().map(|chat| chat.session_id).collect();
    assert_eq!(ids, ["joined", "s"], "the oldest chat keeps a change that two chats hold");
}

#[test]
fn a_chats_words_links_and_start_are_read() {
    let (_dir, db) = store();
    say(&db, "s", 1, json!({"text": "Do it", "data": {"attachments": [{"name": "a.png"}]}, "_bridgeRepoState": {"status": "dirty", "head": HEAD}}));
    say(&db, "s", 2, json!({"text": "And this", "data": {"attachments": []}}));
    for (number, attribution, state) in [(7, "toolCompletion", "closed"), (8, "manual", "merged")] {
        db.execute(
            "INSERT INTO session_pull_requests(session_id,workspace_id,repo_host,repo_owner,repo_name,number,url,title,head_branch,head_sha,attribution,snapshot,created_at)
             VALUES('s','w','github.com','o','r',?1,'u','feat: x','b',?2,?3,?4,'now')",
            params![number, HEAD, attribution, json!({"state": state}).to_string()],
        )
        .unwrap();
    }
    let mut chat = read_chats(&db, &Scope::default()).unwrap().remove(0);
    assert!(chat.messages.is_empty());
    read_words(&db, &mut [&mut chat]).unwrap();
    assert_eq!(chat.messages.iter().map(|message| message.has_attachments).collect::<Vec<_>>(), [true, false]);
    assert_eq!(chat.start_state, Some(StartState { head: HEAD.into(), dirty: true }));
    assert_eq!(chat.pull_requests.len(), 1, "a link the person made by hand says nothing about who did the work");
    assert!(chat.pull_requests[0].closed);
}

#[test]
fn usage_counts_until_the_change_landed() {
    let (_dir, db) = store();
    let row = |at: &str, input: Option<i64>, uncached: Option<i64>, read: i64| {
        db.execute(
            "INSERT INTO usage_ledger(workspace_id,session_id,input_tokens,uncached_input_tokens,cache_read_tokens,output_tokens,runtime_ms,source,created_at)
             VALUES('w','s',?1,?2,?3,5,100,'provider.claude',?4)",
            params![input, uncached, read, at],
        )
        .unwrap();
    };
    row("2026-12-01T09:00:00Z", Some(130), Some(30), 100);
    row("2026-12-01T10:00:00+00:00", Some(130), None, 100);
    row("2026-12-02T10:00:00Z", Some(999), Some(999), 999);
    let (usage, wall) = original_usage(&db, "s", Some("2026-12-01T12:00:00+00:00")).unwrap().unwrap();
    assert_eq!(usage, OriginalUsage { input: 60, cache_read: 200, cache_write: 0, output: 10 });
    assert_eq!(wall, Some(200));
    assert_eq!(original_usage(&db, "nobody", None).unwrap(), None);
    db.execute("UPDATE usage_ledger SET runtime_ms=0", []).unwrap();
    assert_eq!(original_usage(&db, "s", None).unwrap().unwrap().1, None, "no time at all was not measured");
}

/// Results are stored under the id, so two tasks that share one would mix.
#[test]
fn a_task_keeps_its_id_and_shares_it_with_no_other() {
    let id = task_id("chat", "start", "reference");
    assert_eq!(id, task_id("chat", "start", "reference"));
    for other in [task_id("chat 2", "start", "reference"), task_id("chat", "start 2", "reference"), task_id("chat", "start", "reference 2")] {
        assert_ne!(id, other);
    }
}
