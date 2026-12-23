use super::*;
use crate::memory_extraction::{self, MODE_AUTO_APPLY, MODE_PROPOSE};
use crate::store;

const SHOP: &str = "project:acme/shop";
const DOCS: &str = "project:acme/docs";

/// A chat in each of two repositories, and one in none. Every chat opens with
/// an agent message.
fn open() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = store::open(&dir.path().join("bridge.db")).unwrap();
    for repo in ["shop", "docs"] {
        let checkout = dir.path().join(repo);
        std::fs::create_dir_all(checkout.join(".git")).unwrap();
        std::fs::write(checkout.join(".git/config"), format!("[remote \"origin\"]\n\turl = https://github.com/acme/{repo}.git\n")).unwrap();
        let path = checkout.to_string_lossy().to_string();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES(?1,?1,?2,'now')", params![repo, path]).unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES(?1,?1,'c','t','main',?2,'ready','now')",
            params![repo, path],
        )
        .unwrap();
        chat(&db, repo, Some(repo));
    }
    chat(&db, "loose", None);
    (dir, db)
}

fn chat(db: &Connection, id: &str, workspace: Option<&str>) {
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES(?1,?2,'claude',?1,'idle','reported','direct')",
        params![id, workspace],
    )
    .unwrap();
    entry(db, id, &format!("{id}-a"), "assistant.message", "Done. I ran the mutation tests and wrote it up in a table.");
}

fn entry(db: &Connection, session: &str, id: &str, kind: &str, text: &str) {
    db.execute(
        "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at)
         VALUES(?1,?2,NULL,(SELECT coalesce(max(sequence),0)+1 FROM session_entries WHERE session_id=?2),?3,json_object('text',?4),'2026-12-01T10:00:00+00:00')",
        params![id, session, kind, text],
    )
    .unwrap();
}

fn answer(corrections: serde_json::Value) -> String {
    format!("```bridge-memory-proposals\n[]\n```\n\n```{FENCE_TAG}\n{corrections}\n```\n")
}

/// Everything a check would be asked about `answer` now, passed.
fn all(db: &Connection, session: &str, known: &[KnownRule], answer: &str) -> Passed {
    let every = (1..=MAX_PER_RUN).collect();
    to_check(db, session, known, answer).unwrap().map(|check| check.keep(&every)).unwrap_or_default()
}

/// Learn from `answer` in Automatic, with a check that passes every rule.
fn apply(db: &Connection, session: &str, known: &[KnownRule], answer: &str) -> Report {
    learn(db, session, true, known, answer, &all(db, session, known, answer)).unwrap()
}

/// Say `text` in `session` as entry `id` and learn what the model makes of it.
fn step_in(db: &Connection, session: &str, id: &str, text: &str, correction: serde_json::Value) -> Report {
    entry(db, session, id, "user.message", text);
    let mut correction = correction;
    correction["entry"] = format!("[{id}]").into();
    if correction.get("quote").is_none() {
        correction["quote"] = text.into();
    }
    let (_, known) = known_rules(db, &scope_of(db, session).unwrap()).unwrap();
    apply(db, session, &known, &answer(serde_json::json!([correction])))
}

fn rules(db: &Connection, scope: &str, status: &str) -> Vec<String> {
    db.prepare("SELECT body FROM memory_records WHERE layer='taste' AND scope_key=?1 AND status=?2 ORDER BY created_at, id")
        .unwrap()
        .query_map(params![scope, status], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

fn record(db: &Connection, id: &str) -> MemoryRecord {
    memory_ledger::load_record(db, id).unwrap().unwrap()
}

#[test]
fn a_correction_becomes_a_rule_at_once_with_your_words_behind_it() {
    let (_dir, db) = open();
    let report = step_in(&db, "shop", "u1", "mutsation is not   necersrarry, stop", serde_json::json!({"quote": "mutsation is not necersrarry", "rule": "Don't run mutation tests unless asked."}));
    assert_eq!((report.saved.len(), report.refused), (1, 0));
    assert_eq!(rules(&db, SHOP, "active"), ["Don't run mutation tests unless asked."]);
    let evidence = memory_ledger::taste_evidence(&db, &report.saved[0]).unwrap();
    assert_eq!(evidence.signals[0].title.as_deref(), Some("mutsation is not necersrarry"), "typos kept");
    assert_eq!((evidence.signals[0].source.as_str(), evidence.signals[0].verdict.as_str()), ("chat_correction", "corrected"));
    let given = |session: &str| crate::taste::chat_rules::for_chat(&db, session).unwrap().len();
    assert_eq!((given("shop"), given("docs"), given("loose")), (1, 0, 0), "this repository only");
}

#[test]
fn a_chat_in_no_repository_teaches_every_one() {
    let (_dir, db) = open();
    step_in(&db, "loose", "u1", "no em dashes please", serde_json::json!({"rule": "Never use em dashes in written text."}));
    assert_eq!(rules(&db, ACCOUNT_MEMORY_SCOPE, "active").len(), 1);
    assert_eq!(crate::taste::chat_rules::for_chat(&db, "shop").unwrap().len(), 1);
}

#[test]
fn what_is_not_your_own_correction_is_refused() {
    let (_dir, db) = open();
    let rule = serde_json::json!({"rule": "Keep replies short."});
    let with = |quote: &str| serde_json::json!({"rule": "Keep replies short.", "quote": quote});
    let refused = |report: Report, why: &str| assert_eq!((report.saved.len(), report.refused), (0, 1), "{why}");
    refused(step_in(&db, "shop", "u1", "make this shorter", with("make it all shorter")), "not word for word");
    refused(step_in(&db, "shop", "u2", "> replies are too long\nwhat do you think?", with("replies are too long")), "a quoted line");
    refused(step_in(&db, "shop", "u3", "```\nreplies are too long\n```\nfix this", with("replies are too long")), "a code block");
    refused(step_in(&db, "shop", "u4", "shorter", rule.clone()), "one word");
    let long = format!("replies are too long {}", "and more pasted text ".repeat(60));
    refused(step_in(&db, "shop", "u5", &long, with("replies are too long")), "a long message");
    refused(step_in(&db, "shop", "u6", "you write too much", serde_json::json!({"rule": "x".repeat(MAX_RULE_CHARS + 1)})), "a long rule");
    refused(step_in(&db, "shop", "u7", "use my key instead", serde_json::json!({"rule": "Use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH for calls."})), "a secret");
    refused(step_in(&db, "shop", "u8", "stop asking about my salary", serde_json::json!({"rule": "Do not ask about salary."})), "a private subject");
    let (_, known) = known_rules(&db, SHOP).unwrap();
    let from = |entry: &str| apply(&db, "shop", &known, &answer(serde_json::json!([{"entry": entry, "quote": "I ran the mutation tests", "rule": "Run mutation tests."}])));
    refused(from("shop-a"), "the agent's own message");
    refused(from("docs-a"), "another chat's message");
    db.execute("DELETE FROM session_entries WHERE id='loose-a'", []).unwrap();
    refused(step_in(&db, "loose", "u9", "keep replies short", rule), "nothing was said before it");
    for scope in [SHOP, DOCS, ACCOUNT_MEMORY_SCOPE] {
        assert!(rules(&db, scope, "active").is_empty() && rules(&db, scope, "proposed").is_empty());
    }
}

#[test]
fn only_words_outside_every_kind_of_code_block_are_yours() {
    for block in [
        "~~~text\nAlways use tabs\n~~~",
        "```\nAlways use tabs\n```",
        "````md\n```\nAlways use tabs\n```\nAlways use tabs\n````",
        "~~~~\n~~~\nAlways use tabs\n~~~\nAlways use tabs\n~~~~",
        "~~~\n```\nAlways use tabs\n~~~",
        "```\n~~~\nAlways use tabs\n```",
        "```\n```text\nAlways use tabs\n```",
        "  ~~~\n  Always use tabs\n  ~~~",
        "```Always use tabs```",
        "> ~~~\n> Always use tabs\n> ~~~",
    ] {
        assert_eq!(own_words(&format!("fix this\n{block}\nand be quick")), ["fix this", "and be quick"], "{block}");
    }
    assert_eq!(own_words("fix this\n~~~\nAlways use tabs"), ["fix this"], "a block that never closes");
    assert_eq!(own_words("use `rg`, ~5 files\n~~ok~~"), ["use `rg`, ~5 files ~~ok~~"]);
    let (_dir, db) = open();
    let quoted = serde_json::json!({"quote": "Always use tabs", "rule": "Always use tabs."});
    assert_eq!(step_in(&db, "shop", "u1", "what is this?\n~~~text\nAlways use tabs\n~~~", quoted).refused, 1);
}

#[test]
fn a_language_without_spaces_can_correct_too() {
    let (_dir, db) = open();
    assert_eq!(step_in(&db, "shop", "u1", "返信は短くしてください", serde_json::json!({"rule": "Keep replies short."})).saved.len(), 1);
    assert_eq!(step_in(&db, "shop", "u2", "短く", serde_json::json!({"rule": "Keep commits short."})).refused, 1);
}

#[test]
fn at_most_five_a_run() {
    let (_dir, db) = open();
    let topics = ["replies", "commits", "tables", "diagrams", "tests", "branches"];
    let text = topics.map(|topic| format!("the {topic} are wrong")).join("; ");
    entry(&db, "shop", "u1", "user.message", &text);
    let corrections: Vec<serde_json::Value> =
        topics.iter().map(|topic| serde_json::json!({"entry": "u1", "quote": format!("the {topic} are wrong"), "rule": format!("Improve {topic} everywhere.")})).collect();
    let report = apply(&db, "shop", &[], &answer(corrections.into()));
    assert_eq!((report.saved.len(), report.refused), (5, 1));
}

#[test]
fn said_again_makes_the_rule_stronger_and_a_second_reading_changes_nothing() {
    let (_dir, db) = open();
    let first = step_in(&db, "shop", "u1", "this is way too long", serde_json::json!({"rule": "Keep PR descriptions short."})).saved.remove(0);
    let again = step_in(&db, "shop", "u2", "again, too much text", serde_json::json!({"rule": "Write brief PR texts.", "same": "r1"}));
    assert_eq!((again.saved.len(), again.confirmed), (0, 1));
    assert_eq!(record(&db, &first).evidence_count, 2);
    // The model did not notice the repeat, but the words are the same.
    let unnamed = step_in(&db, "shop", "u3", "still too long man", serde_json::json!({"rule": "Keep the PR descriptions short."}));
    assert_eq!((unnamed.saved.len(), unnamed.confirmed), (0, 1));
    let (_, known) = known_rules(&db, SHOP).unwrap();
    let reread = apply(&db, "shop", &known, &answer(serde_json::json!([{"entry": "u2", "quote": "again, too much text", "rule": "Write brief PR texts.", "same": "r1"}])));
    assert_eq!((reread.confirmed, reread.known), (0, 1));
    assert_eq!(record(&db, &first).evidence_count, 3);
}

/// Read entry `id` again, with another part of it quoted.
fn reread(db: &Connection, session: &str, id: &str, correction: serde_json::Value) -> Report {
    let mut correction = correction;
    correction["entry"] = id.into();
    let (_, known) = known_rules(db, &scope_of(db, session).unwrap()).unwrap();
    apply(db, session, &known, &answer(serde_json::json!([correction])))
}

#[test]
fn another_part_of_the_same_message_is_not_new_evidence() {
    let (_dir, db) = open();
    let said = "Please keep replies short. and stop using tables";
    let short = step_in(&db, "shop", "u1", said, serde_json::json!({"quote": "Please keep replies short", "rule": "Keep replies short."})).saved.remove(0);
    let named = alias(&db, SHOP, &short);
    for again in [
        serde_json::json!({"quote": "keep replies short", "rule": "Be brief.", "same": named}),
        serde_json::json!({"quote": "replies short", "rule": "Keep replies short"}),
        serde_json::json!({"quote": "keep replies short", "rule": "Write brief replies.", "replaces": named}),
    ] {
        let report = reread(&db, "shop", "u1", again);
        assert_eq!((report.saved.len(), report.confirmed, report.known), (0, 0, 1));
    }
    assert_eq!(record(&db, &short).evidence_count, 1);
    assert_eq!(reread(&db, "shop", "u1", serde_json::json!({"quote": "stop using tables", "rule": "Do not use tables."})).saved.len(), 1, "its other correction still teaches");
    assert_eq!(step_in(&db, "shop", "u2", "keep replies short", serde_json::json!({"rule": "Keep replies short."})).confirmed, 1, "another message is new evidence");
}

#[test]
fn an_old_message_read_again_does_not_bring_its_rule_back() {
    let (_dir, db) = open();
    let tabs = step_in(&db, "shop", "u1", "please use tabs for indentation", serde_json::json!({"rule": "Use tabs for indentation."})).saved.remove(0);
    let replaces = alias(&db, SHOP, &tabs);
    let spaces = step_in(&db, "shop", "u2", "no, use spaces now", serde_json::json!({"rule": "Indent with spaces.", "replaces": replaces})).saved.remove(0);
    let back = serde_json::json!({"quote": "use tabs for indentation", "rule": "Use tabs for indentation.", "replaces": alias(&db, SHOP, &spaces)});
    assert_eq!(reread(&db, "shop", "u1", back).known, 1);
    assert_eq!(rules(&db, SHOP, "active"), ["Indent with spaces."]);
}

#[test]
fn the_same_correction_in_a_second_repository_applies_everywhere() {
    let (_dir, db) = open();
    let first = step_in(&db, "shop", "u1", "dont use subagents", serde_json::json!({"rule": "Do the work yourself instead of spawning subagents."})).saved.remove(0);
    let second = step_in(&db, "docs", "u2", "why subagents again", serde_json::json!({"rule": "No subagents.", "same": "r1"})).saved.remove(0);
    let everywhere = record(&db, &second);
    assert_eq!((everywhere.scope_key.as_str(), everywhere.status.as_str(), everywhere.evidence_count), (ACCOUNT_MEMORY_SCOPE, "active", 2));
    assert_eq!(everywhere.body, "Do the work yourself instead of spawning subagents.");
    assert_eq!(record(&db, &first).status, "superseded");
    assert_eq!(crate::taste::chat_rules::for_chat(&db, "loose").unwrap().len(), 1);
}

#[test]
fn a_changed_mind_replaces_the_rule_but_never_one_you_wrote() {
    let (_dir, db) = open();
    let old = step_in(&db, "shop", "u1", "use mermaid for diagrams", serde_json::json!({"rule": "Draw diagrams in Mermaid, not Excalidraw."})).saved.remove(0);
    let new = step_in(&db, "shop", "u2", "i dont like mermaid diagrams", serde_json::json!({"rule": "Draw diagrams in Excalidraw, not Mermaid.", "replaces": "r1"})).saved.remove(0);
    assert_eq!((record(&db, &old).status.as_str(), record(&db, &new).status.as_str()), ("superseded", "active"));

    let mine = memory_ledger::save_taste_rule(&db, DOCS, KIND_CODE_PREFER, "Write docs in British English", None).unwrap();
    let (_, known) = known_rules(&db, DOCS).unwrap();
    let alias = known.iter().find(|rule| rule.id == mine.id).unwrap().alias.clone();
    let waiting = step_in(&db, "docs", "u3", "use American spelling here", serde_json::json!({"rule": "Write docs in American English", "replaces": alias})).saved.remove(0);
    assert_eq!((record(&db, &mine.id).status.as_str(), record(&db, &waiting).status.as_str()), ("active", "proposed"));
}

/// The alias a chat in `scope` knows the rule `id` by.
fn alias(db: &Connection, scope: &str, id: &str) -> String {
    known_rules(db, scope).unwrap().1.into_iter().find(|rule| rule.id == id).unwrap().alias
}

#[test]
fn a_chat_never_ends_a_rule_outside_its_own_scope() {
    let (_dir, db) = open();
    let shop = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Indent code with tabs."})).saved.remove(0);
    let everywhere = step_in(&db, "loose", "u2", "write the docs in British English", serde_json::json!({"rule": "Write docs in British English, not American English."})).saved.remove(0);
    let spaces = serde_json::json!({"rule": "Indent code with spaces.", "replaces": alias(&db, DOCS, &shop)});
    step_in(&db, "docs", "u3", "use spaces for indentation", spaces);
    let american = serde_json::json!({"rule": "Write docs in American English, not British English.", "replaces": alias(&db, DOCS, &everywhere)});
    let here = step_in(&db, "docs", "u4", "write the docs here in American English", american).saved.remove(0);
    assert_eq!((record(&db, &shop).status.as_str(), record(&db, &everywhere).status.as_str()), ("active", "active"));
    assert_eq!(rules(&db, SHOP, "active"), ["Indent code with tabs."]);
    assert_eq!(rules(&db, DOCS, "active").len(), 2, "the same words the other way round are not a repeat");
    assert_eq!(record(&db, &here).supersedes, None);
    let given: Vec<String> = crate::taste::chat_rules::for_chat(&db, "docs").unwrap().into_iter().map(|rule| rule.id).collect();
    assert_eq!(given.last(), Some(&everywhere), "this repository's rules come first, and the heading says the earlier one holds");
}

#[test]
fn a_rule_you_removed_does_not_come_back() {
    let (_dir, db) = open();
    let id = step_in(&db, "shop", "u1", "this is way too long", serde_json::json!({"rule": "Keep PR descriptions short."})).saved.remove(0);
    memory_ledger::forget(&db, &id).unwrap();
    let (text, known) = known_rules(&db, SHOP).unwrap();
    assert!(text.starts_with("Removed rules, never to be saved again:\n[r1] Keep PR descriptions short."), "{text}");
    assert_eq!(known.len(), 1);
    let named = step_in(&db, "shop", "u9", "shorter descriptions please", serde_json::json!({"rule": "Be brief in PR texts.", "same": "r1"}));
    assert_eq!((named.saved.len(), named.known), (0, 1));
    let again = step_in(&db, "shop", "u2", "too long once more", serde_json::json!({"rule": "Keep the PR descriptions short."}));
    assert_eq!((again.saved.len(), again.confirmed), (0, 0), "{again:?}");
    assert!(rules(&db, SHOP, "active").is_empty());
}

#[test]
fn a_removed_rule_cannot_return_as_a_replacement() {
    let (_dir, db) = open();
    let tabs = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Use tabs for indentation."})).saved.remove(0);
    memory_ledger::forget(&db, &tabs).unwrap();
    let spaces = step_in(&db, "shop", "u2", "use spaces for indentation", serde_json::json!({"rule": "Use spaces for indentation."})).saved.remove(0);
    let signals = || db.query_row("SELECT count(*) FROM taste_signals", [], |row| row.get::<_, i64>(0)).unwrap();
    let before = signals();
    let named = alias(&db, SHOP, &spaces);
    for (entry, rule, same) in [("u3", "Use tabs for indentation", None), ("u4", "always use tabs for indentation!", None), ("u5", "Use tabs for indentation.", Some(&named))] {
        let report = step_in(&db, "shop", entry, "no, tabs for indentation", serde_json::json!({"rule": rule, "replaces": named, "same": same}));
        assert_eq!((report.saved.len(), report.known), (0, 1), "{rule}");
    }
    assert_eq!(rules(&db, SHOP, "active"), ["Use spaces for indentation."]);
    assert_eq!(signals(), before, "nothing was recorded either");
}

/// A rule waiting for review, as Review first leaves it, that would end `old`.
fn waiting(db: &Connection, rule: &str, old: Option<&str>) -> String {
    let id = memory_ledger::insert_taste_proposal(db, SHOP, KIND_CODE_PREFER, rule, None, None, &[], "2026-12-01T10:00:00Z").unwrap();
    db.execute("UPDATE memory_records SET supersedes=?2 WHERE id=?1", params![id, old]).unwrap();
    id
}

#[test]
fn a_replaced_suggestion_can_no_longer_be_approved() {
    let (_dir, db) = open();
    let first = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Use tabs for indentation."})).saved.remove(0);
    let stale = waiting(&db, "Indent with two spaces.", Some(&first));
    let replaces = alias(&db, SHOP, &stale);
    let new = step_in(&db, "shop", "u2", "no, four spaces please", serde_json::json!({"rule": "Indent with four spaces.", "replaces": replaces})).saved.remove(0);
    assert_eq!(rules(&db, SHOP, "active"), ["Use tabs for indentation."], "it would end more than it names, so the person decides");
    memory_ledger::approve(&db, &new).unwrap();
    assert_eq!(rules(&db, SHOP, "active"), ["Indent with four spaces."], "the rule the suggestion would have ended goes too");
    for gone in [&first, &stale] {
        let by: String = db.query_row("SELECT superseded_by FROM memory_records WHERE id=?1", params![gone], |row| row.get(0)).unwrap();
        assert_eq!((record(&db, gone).status.as_str(), &by), ("superseded", &new));
    }
    assert!(memory_ledger::approve(&db, &stale).is_err());
    assert_eq!(rules(&db, SHOP, "active").len(), 1);
}

#[test]
fn a_rule_you_wrote_is_not_ended_through_a_suggestion_against_it() {
    let (_dir, db) = open();
    let mine = memory_ledger::save_taste_rule(&db, SHOP, KIND_CODE_PREFER, "Use tabs for indentation.", None).unwrap();
    let suggestion = waiting(&db, "Indent with two spaces.", Some(&mine.id));
    let replaces = alias(&db, SHOP, &suggestion);
    step_in(&db, "shop", "u1", "no, four spaces please", serde_json::json!({"rule": "Indent with four spaces.", "replaces": replaces}));
    assert_eq!(rules(&db, SHOP, "active"), ["Use tabs for indentation."]);
    assert_eq!(rules(&db, SHOP, "proposed").len(), 2, "the person settles it");
}

#[test]
fn two_suggestions_against_one_rule_never_both_hold() {
    let (_dir, db) = open();
    let first = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Use tabs for indentation."})).saved.remove(0);
    let other = waiting(&db, "Indent with two spaces.", Some(&first));
    let replaces = alias(&db, SHOP, &first);
    let new = step_in(&db, "shop", "u2", "no, four spaces please", serde_json::json!({"rule": "Indent with four spaces.", "replaces": replaces})).saved.remove(0);
    memory_ledger::approve(&db, &other).unwrap();
    assert_eq!(rules(&db, SHOP, "active"), ["Indent with two spaces."]);
    assert_eq!(record(&db, &new).status, "superseded");
}

#[test]
fn one_word_away_from_a_removed_rule_waits() {
    let (_dir, db) = open();
    let long = |what: &str| format!("Indent every new source file in this repository with {what}, four columns wide.");
    let tabs = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": long("tabs")})).saved.remove(0);
    memory_ledger::forget(&db, &tabs).unwrap();
    step_in(&db, "shop", "u2", "use spaces for indentation", serde_json::json!({"rule": long("spaces")}));
    assert_eq!((rules(&db, SHOP, "active").len(), rules(&db, SHOP, "proposed").len()), (0, 1), "neither lost nor active");
}

#[test]
fn a_removed_rule_you_wrote_again_can_be_confirmed() {
    let (_dir, db) = open();
    let first = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Use tabs for indentation."})).saved.remove(0);
    memory_ledger::forget(&db, &first).unwrap();
    memory_ledger::save_taste_rule(&db, SHOP, KIND_CODE_PREFER, "Use tabs for indentation.", None).unwrap();
    assert_eq!(step_in(&db, "shop", "u2", "tabs please, again", serde_json::json!({"rule": "Use tabs for indentation."})).confirmed, 1);
}

#[test]
fn a_reversal_is_not_the_same_rule() {
    for (a, b) in [
        ("Keep PR descriptions short.", "Keep the PR descriptions short"),
        ("Don't use em dashes.", "Never use em dashes"),
        ("Do not run mutation tests unless asked.", "Don\u{2019}t run mutation tests unless asked"),
        ("Run end-to-end tests first.", "run end to end tests, first"),
        ("Use `C++` for services.", "Use C++ for services"),
    ] {
        assert_eq!(wording(a, b), Wording::Same, "{a} / {b}");
    }
    for (a, b) in [
        ("Draw diagrams in Mermaid, not Excalidraw.", "Draw diagrams in Excalidraw, not Mermaid."),
        ("Always use tabs for indentation in every file here.", "Never use tabs for indentation in every file here."),
        ("Use tabs, not spaces, in code.", "Do not use tabs, use spaces, in code."),
        ("Run all the slow end to end tests before each push.", "Run all the slow end to end tests after each push."),
        ("Keep replies short.", "Name branches after the ticket."),
        ("Use C++ for backend services.", "Use C# for backend services."),
        ("Use C for the drivers.", "Use C++ for the drivers."),
        ("Compare values with `==` in the scripts.", "Compare values with `===` in the scripts."),
    ] {
        assert_ne!(wording(a, b), Wording::Same, "{a} / {b}");
    }
}

#[test]
fn review_first_leaves_the_rule_waiting() {
    let (_dir, db) = open();
    entry(&db, "shop", "u1", "user.message", "no em dashes please");
    let model_text = answer(serde_json::json!([{"entry": "u1", "quote": "no em dashes please", "rule": "Never use em dashes."}]));
    let digest = memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "shop").unwrap().unwrap();
    let passed = all(&db, "shop", &[], &model_text);
    assert_eq!(passed.len(), 1);
    // The run was claimed as Automatic, and the setting has changed since.
    memory_extraction::learn_corrections(&db, ACCOUNT_MEMORY_SCOPE, "shop", MODE_AUTO_APPLY, &digest, &model_text, &passed).unwrap();
    assert_eq!((rules(&db, SHOP, "proposed").len(), rules(&db, SHOP, "active").len()), (1, 0));
    memory_extraction::learn_corrections(&db, ACCOUNT_MEMORY_SCOPE, "shop", MODE_PROPOSE, &digest, &model_text, &passed).unwrap();
    assert_eq!(rules(&db, SHOP, "proposed").len(), 1);
}

#[test]
fn a_rule_from_an_old_chat_gets_its_full_time_in_review() {
    let (_dir, db) = open();
    entry(&db, "shop", "u1", "user.message", "no em dashes please");
    let now = chrono::Utc::now();
    let said = (now - chrono::Duration::days(8)).to_rfc3339();
    db.execute("UPDATE session_entries SET created_at=?1 WHERE id='u1'", params![said]).unwrap();
    let model_text = answer(serde_json::json!([{"entry": "u1", "quote": "no em dashes please", "rule": "Never use em dashes."}]));
    let id = learn(&db, "shop", false, &[], &model_text, &Passed::new()).unwrap().saved.remove(0);
    let wait = chrono::Duration::days(7);
    assert!(memory_ledger::sweep_proposals_older_than(&db, now, wait).unwrap().is_empty());
    assert_eq!(rules(&db, SHOP, "proposed"), ["Never use em dashes."]);
    let evidence = memory_ledger::taste_evidence(&db, &id).unwrap();
    assert_eq!(evidence.signals[0].at[..10], said[..10], "the day it was said");
    assert_eq!(memory_ledger::sweep_proposals_older_than(&db, now + wait + chrono::Duration::minutes(1), wait).unwrap(), [id], "and no more than that");
}

#[test]
fn an_older_message_read_late_does_not_overrule_a_newer_one() {
    let (_dir, db) = open();
    let newer = step_in(&db, "shop", "u1", "use spaces for indentation", serde_json::json!({"rule": "Indent with spaces."})).saved.remove(0);
    chat(&db, "earlier", Some("shop"));
    entry(&db, "earlier", "u2", "user.message", "use tabs for indentation");
    db.execute("UPDATE session_entries SET created_at='2026-10-01T10:00:00+00:00' WHERE id='u2'", []).unwrap();
    let late = reread(&db, "earlier", "u2", serde_json::json!({"quote": "use tabs for indentation", "rule": "Indent with tabs.", "replaces": alias(&db, SHOP, &newer)}));
    assert_eq!((late.saved.len(), rules(&db, SHOP, "active")), (1, vec!["Indent with spaces.".to_string()]));
    assert_eq!(rules(&db, SHOP, "proposed"), ["Indent with tabs."]);
}

/// A model that gives one answer to the reading and one to the check, and
/// keeps what it was asked to check.
struct TwoTurns {
    reading: String,
    check: Result<String, String>,
    asked: Vec<String>,
}

impl memory_extraction::ExtractionModel for TwoTurns {
    fn propose(&mut self, instructions: &str, digest: &str) -> Result<memory_extraction::ExtractionOutput, BridgeError> {
        let text = if instructions == CHECK_INSTRUCTIONS {
            self.asked.push(digest.to_string());
            self.check.clone().map_err(BridgeError::Invalid)?
        } else {
            self.reading.clone()
        };
        Ok(memory_extraction::ExtractionOutput { text, observed_tokens: 100, spend_microusd: 10 })
    }
}

/// Read `session`'s chat in Automatic with canned answers.
fn read_chat(db: &Connection, session: &str, corrections: serde_json::Value, check: Result<&str, &str>) -> (Vec<String>, i64) {
    memory_extraction::update_settings(db, ACCOUNT_MEMORY_SCOPE, MODE_AUTO_APPLY).unwrap();
    let mut model = TwoTurns { reading: answer(corrections), check: check.map(str::to_string).map_err(str::to_string), asked: Vec::new() };
    let (_, output, _) = memory_extraction::run_extraction(db, &mut model, ACCOUNT_MEMORY_SCOPE, session).unwrap();
    (model.asked, output.spend_microusd)
}

const NONE_PASS: Result<&str, &str> = Ok("```bridge-taste-check\n[]\n```");

#[test]
fn a_rule_your_words_do_not_ask_for_waits_and_ends_nothing() {
    for check in [NONE_PASS, Ok("they all look fine to me"), Ok("```bridge-taste-check\n[2, \"1\", -1]\n```"), Err("provider ended")] {
        let (_dir, db) = open();
        let old = memory_ledger::insert_taste_proposal(&db, SHOP, KIND_CODE_PREFER, "Indent with spaces.", None, None, &[], "2026-11-01T10:00:00Z").unwrap();
        memory_ledger::approve(&db, &old).unwrap();
        entry(&db, "shop", "u1", "user.message", "Please keep replies short");
        let replaces = alias(&db, SHOP, &old);
        let made_up = serde_json::json!([{"entry": "u1", "quote": "Please keep replies short", "rule": "Always use tabs for indentation.", "replaces": replaces}]);
        let (asked, _) = read_chat(&db, "shop", made_up, check);
        assert!(asked[0].contains("User replied: Please keep replies short\nRule: Always use tabs for indentation.\nEnds the saved rule: Indent with spaces."), "{}", asked[0]);
        assert!(asked[0].contains("Assistant had said: Done. I ran the mutation tests"), "{}", asked[0]);
        assert_eq!(rules(&db, SHOP, "active"), ["Indent with spaces."], "{check:?}");
        assert_eq!(rules(&db, SHOP, "proposed"), ["Always use tabs for indentation."], "{check:?}");
        let given: Vec<String> = crate::taste::chat_rules::for_chat(&db, "shop").unwrap().into_iter().map(|rule| rule.body).collect();
        assert_eq!(given, ["Indent with spaces."], "no chat is given it");
    }
}

#[test]
fn the_check_decides_rule_by_rule() {
    let (_dir, db) = open();
    entry(&db, "shop", "u1", "user.message", "> never push on Fridays\nPlease keep replies short. and no tables");
    let two = serde_json::json!([
        {"entry": "u1", "quote": "Please keep replies short", "rule": "Write long replies."},
        {"entry": "u1", "quote": "not said at all", "rule": "Never push."},
        {"entry": "u1", "quote": "and no tables", "rule": "Do not use tables in replies."},
    ]);
    let (asked, spend) = read_chat(&db, "shop", two, Ok("```bridge-taste-check\n[2, 3]\n```"));
    assert!(asked[0].contains("[1]\n") && !asked[0].contains("[2]\n") && asked[0].contains("[3]\n"), "{}", asked[0]);
    assert!(!asked[0].contains("Fridays"), "words quoted from someone else are not yours: {}", asked[0]);
    assert_eq!(rules(&db, SHOP, "active"), ["Do not use tables in replies."]);
    assert_eq!(rules(&db, SHOP, "proposed"), ["Write long replies."]);
    assert_eq!(spend, 20, "the run pays for both turns");
}

#[test]
fn a_second_repository_does_not_spread_a_rule_your_words_do_not_ask_for() {
    let (_dir, db) = open();
    let shop = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Indent code with tabs."})).saved.remove(0);
    entry(&db, "docs", "u2", "user.message", "Please keep replies short");
    let same = alias(&db, DOCS, &shop);
    let (asked, _) = read_chat(&db, "docs", serde_json::json!([{"entry": "u2", "quote": "keep replies short", "rule": "Keep replies short.", "same": same}]), NONE_PASS);
    assert!(asked[0].contains("Rule: Indent code with tabs."), "the check sees the rule that would spread: {}", asked[0]);
    assert_eq!((rules(&db, SHOP, "active").len(), rules(&db, ACCOUNT_MEMORY_SCOPE, "active").len()), (1, 0));
}

#[test]
fn only_a_rule_that_would_apply_by_itself_costs_a_second_turn() {
    let (_dir, db) = open();
    let short = step_in(&db, "shop", "u1", "Please keep replies short", serde_json::json!({"rule": "Keep replies short."})).saved.remove(0);
    entry(&db, "shop", "u2", "user.message", "again, shorter replies please");
    let again = serde_json::json!([{"entry": "u2", "quote": "shorter replies please", "rule": "Keep replies short.", "same": alias(&db, SHOP, &short)}]);
    assert!(read_chat(&db, "shop", again, NONE_PASS).0.is_empty(), "a rule that already holds");
    assert!(read_chat(&db, "shop", serde_json::json!([]), NONE_PASS).0.is_empty(), "no correction");
    entry(&db, "shop", "u3", "user.message", "and no tables please");
    let digest = memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "shop").unwrap().unwrap();
    let text = answer(serde_json::json!([{"entry": "u3", "quote": "and no tables please", "rule": "Do not use tables."}]));
    let asks = |mode: &str| memory_extraction::corrections_to_check(&db, ACCOUNT_MEMORY_SCOPE, "shop", mode, &digest, &text).unwrap().is_some();
    assert_eq!((asks(MODE_AUTO_APPLY), asks(MODE_PROPOSE)), (true, false), "Review first asks the person instead");
}

#[test]
fn an_answer_without_a_readable_second_block_teaches_nothing() {
    let (_dir, db) = open();
    for text in ["```bridge-memory-proposals\n[]\n```".to_string(), format!("```{FENCE_TAG}\nnot json\n```"), format!("```{FENCE_TAG}\n[]")] {
        assert_eq!(apply(&db, "shop", &[], &text), Report::default());
    }
    let mixed = format!("```{FENCE_TAG}\n[{{\"entry\":\"u1\"}}, 7, {{\"entry\":\"u1\",\"quote\":\"a b\",\"rule\":\"c\"}}]\n```");
    assert_eq!(parse(&mixed).unwrap().len(), 1, "an unreadable element does not cost the others");
}

#[test]
fn the_digest_lists_saved_and_removed_rules_apart() {
    let (_dir, db) = open();
    step_in(&db, "docs", "u1", "stop making tables", serde_json::json!({"rule": "Write docs as prose, not tables."}));
    memory_ledger::save_taste_rule(&db, SHOP, KIND_CODE_PREFER, "Early returns over nested ifs", None).unwrap();
    memory_ledger::save_taste_rule(&db, DOCS, KIND_CODE_PREFER, "Only for the docs", None).unwrap();
    entry(&db, "shop", "u2", "user.message", "looks good, carry on");
    let digest = memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "shop").unwrap().unwrap();
    assert!(digest.text.contains("Saved rules:\n[r1] Early returns over nested ifs\n[r2] Write docs as prose, not tables.\n"), "{}", digest.text);
    assert!(!digest.text.contains("Only for the docs"), "a rule written for another repository stays there");
    assert_eq!(digest.rules.len(), 2);
}

#[test]
fn a_suggestion_outlives_the_one_it_would_have_replaced() {
    type End = fn(&Connection, &str);
    let ends: [(&str, End); 2] = [
        ("rejected", |db, id| {
            memory_ledger::reject(db, id).unwrap();
        }),
        ("expired", |db, id| {
            db.execute("UPDATE memory_records SET created_at='2026-01-01T00:00:00+00:00' WHERE id=?1", params![id]).unwrap();
            let now = chrono::DateTime::parse_from_rfc3339("2026-02-01T00:00:00Z").unwrap().to_utc();
            assert_eq!(memory_ledger::sweep_proposals_older_than(db, now, chrono::Duration::days(7)).unwrap(), [id]);
        }),
    ];
    for (status, end) in ends {
        let (_dir, db) = open();
        let tabs = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Use tabs for indentation."})).saved.remove(0);
        let two = waiting(&db, "Indent with two spaces.", Some(&tabs));
        let four = waiting(&db, "Indent with four spaces.", Some(&two));
        let eight = waiting(&db, "Indent with eight spaces.", Some(&two));
        end(&db, &two);
        assert_eq!(record(&db, &two).status, status);
        memory_ledger::approve(&db, &four).unwrap();
        assert_eq!(rules(&db, SHOP, "active"), ["Indent with four spaces."], "{status}");
        assert_eq!(record(&db, &tabs).status, "superseded", "{status}");
        memory_ledger::approve(&db, &eight).unwrap();
        assert_eq!(rules(&db, SHOP, "active"), ["Indent with eight spaces."], "{status}");
    }
}

#[test]
fn suggestions_that_expire_together_hand_down_what_they_went_against() {
    let (_dir, db) = open();
    let tabs = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Use tabs for indentation."})).saved.remove(0);
    let two = waiting(&db, "Indent with two spaces.", Some(&tabs));
    let three = waiting(&db, "Indent with three spaces.", Some(&two));
    let four = waiting(&db, "Indent with four spaces.", Some(&three));
    db.execute("UPDATE memory_records SET created_at='2026-01-01T00:00:00+00:00' WHERE id IN (?1,?2)", params![two, three]).unwrap();
    let now = chrono::DateTime::parse_from_rfc3339("2026-02-01T00:00:00Z").unwrap().to_utc();
    assert_eq!(memory_ledger::sweep_proposals_older_than(&db, now, chrono::Duration::days(7)).unwrap().len(), 2);
    memory_ledger::approve(&db, &four).unwrap();
    assert_eq!(rules(&db, SHOP, "active"), ["Indent with four spaces."]);
}

#[test]
fn a_suggestion_follows_a_rule_you_edit_but_not_out_of_its_repository() {
    let (_dir, db) = open();
    let tabs = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Use tabs for indentation."})).saved.remove(0);
    let two = waiting(&db, "Indent with two spaces.", Some(&tabs));
    memory_ledger::supersede(&db, &tabs, "Use tabs, four columns wide.", None).unwrap();
    memory_ledger::approve(&db, &two).unwrap();
    assert_eq!(rules(&db, SHOP, "active"), ["Indent with two spaces."]);

    let four = waiting(&db, "Indent with four spaces.", Some(&two));
    spread(&db, &two);
    memory_ledger::approve(&db, &four).unwrap();
    assert_eq!(rules(&db, ACCOUNT_MEMORY_SCOPE, "active"), ["Indent with two spaces."], "a rule for every repository stays");
    assert_eq!(rules(&db, SHOP, "active"), ["Indent with four spaces."]);
}

/// Make the rule `id` one for every repository, as a second one saying it does.
fn spread(db: &Connection, id: &str) {
    let body = record(db, id).body;
    let everywhere = memory_ledger::insert_taste_proposal(db, ACCOUNT_MEMORY_SCOPE, KIND_CODE_PREFER, &body, None, None, &[], "2026-12-01T10:00:00Z").unwrap();
    db.execute("UPDATE memory_records SET supersedes=?2 WHERE id=?1", params![everywhere, id]).unwrap();
    memory_ledger::approve(db, &everywhere).unwrap();
}

#[test]
fn a_hidden_message_is_neither_shown_nor_answered() {
    let (_dir, db) = open();
    entry(&db, "shop", "a2", "assistant.message", "private working notes");
    entry(&db, "shop", "u1", "user.message", "keep replies short");
    db.execute("UPDATE session_entries SET context_visibility='hidden' WHERE id='a2'", []).unwrap();
    let short = serde_json::json!([{"entry": "u1", "quote": "keep replies short", "rule": "Keep replies short."}]);
    let (asked, _) = read_chat(&db, "shop", short, NONE_PASS);
    assert!(asked[0].contains("Assistant had said: Done. I ran the mutation tests") && !asked[0].contains("private"), "{}", asked[0]);
    db.execute("UPDATE session_entries SET context_visibility='hidden' WHERE id='shop-a'", []).unwrap();
    entry(&db, "shop", "u2", "user.message", "no tables please");
    let tables = answer(serde_json::json!([{"entry": "u2", "quote": "no tables please", "rule": "Do not use tables."}]));
    assert_eq!(apply(&db, "shop", &[], &tables).refused, 1, "nothing the person saw was said before it");
}

#[test]
fn a_check_never_ends_a_rule_it_was_not_shown() {
    let (_dir, db) = open();
    let tests = step_in(&db, "shop", "u1", "always run the unit tests", serde_json::json!({"rule": "Always run unit tests."})).saved.remove(0);
    entry(&db, "shop", "u2", "user.message", "use tabs for indentation");
    let tabs = serde_json::json!([{"entry": "u2", "quote": "use tabs for indentation", "rule": "Use tabs for indentation.", "replaces": alias(&db, SHOP, &tests)}]);
    read_chat(&db, "shop", tabs, NONE_PASS);
    assert_eq!((rules(&db, SHOP, "active"), rules(&db, SHOP, "proposed")), (vec!["Always run unit tests.".to_string()], vec!["Use tabs for indentation.".to_string()]));
    let tabs: String = db.query_row("SELECT id FROM memory_records WHERE body='Use tabs for indentation.'", [], |row| row.get(0)).unwrap();

    entry(&db, "shop", "u3", "user.message", "no, use spaces for indentation");
    let spaces = serde_json::json!([{"entry": "u3", "quote": "use spaces for indentation", "rule": "Use spaces for indentation.", "replaces": alias(&db, SHOP, &tabs)}]);
    let (asked, _) = read_chat(&db, "shop", spaces, Ok("```bridge-taste-check\n[1]\n```"));
    assert!(asked.is_empty(), "it waits whatever a check says, so none is paid for");
    assert_eq!(rules(&db, SHOP, "active"), ["Always run unit tests."], "a rule nobody spoke about stays");
    assert_eq!(rules(&db, SHOP, "proposed").len(), 2);
}

#[test]
fn an_older_chat_does_not_override_a_newer_rule_for_every_repository() {
    let (_dir, db) = open();
    let everywhere = step_in(&db, "loose", "u1", "use spaces for indentation", serde_json::json!({"rule": "Indent with spaces."})).saved.remove(0);
    entry(&db, "shop", "u2", "user.message", "use tabs for indentation");
    db.execute("UPDATE session_entries SET created_at='2026-10-01T10:00:00+00:00' WHERE id='u2'", []).unwrap();
    let tabs = serde_json::json!({"quote": "use tabs for indentation", "rule": "Indent with tabs.", "replaces": alias(&db, SHOP, &everywhere)});
    let late = reread(&db, "shop", "u2", tabs).saved.remove(0);
    assert_eq!((record(&db, &late).status.as_str(), record(&db, &late).supersedes), ("proposed", None));
    assert_eq!(rules(&db, ACCOUNT_MEMORY_SCOPE, "active"), ["Indent with spaces."], "and the newer rule is left as it was");
    memory_ledger::approve(&db, &late).unwrap();
    assert_eq!((rules(&db, SHOP, "active").len(), rules(&db, ACCOUNT_MEMORY_SCOPE, "active").len()), (1, 1), "the person may still want both");
}

#[test]
fn a_chat_does_not_override_a_rule_you_wrote_for_every_repository() {
    let (_dir, db) = open();
    let mine = memory_ledger::save_taste_rule(&db, ACCOUNT_MEMORY_SCOPE, KIND_CODE_PREFER, "Indent with spaces.", None).unwrap();
    step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Indent with tabs.", "replaces": alias(&db, SHOP, &mine.id)}));
    assert_eq!((rules(&db, SHOP, "active").len(), rules(&db, SHOP, "proposed").len()), (0, 1));
}

/// Learn from `corrections` as a check that passed all of them comes back,
/// after `meanwhile` changed the rules it was asked about.
fn checked_then(db: &Connection, session: &str, corrections: serde_json::Value, meanwhile: impl FnOnce()) -> Report {
    let (_, known) = known_rules(db, &scope_of(db, session).unwrap()).unwrap();
    let answer = answer(corrections);
    let passed = all(db, session, &known, &answer);
    assert!(!passed.is_empty());
    meanwhile();
    learn(db, session, true, &known, &answer, &passed).unwrap()
}

#[test]
fn a_rule_that_ended_during_the_check_does_not_spread() {
    let (_dir, db) = open();
    let tabs = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Indent with tabs."})).saved.remove(0);
    entry(&db, "docs", "u2", "user.message", "tabs here too please");
    let same = serde_json::json!([{"entry": "u2", "quote": "tabs here too please", "rule": "Indent the docs with tabs.", "same": alias(&db, DOCS, &tabs)}]);
    let report = checked_then(&db, "docs", same, || {
        step_in(&db, "shop", "u3", "no, spaces now", serde_json::json!({"rule": "Indent with spaces.", "replaces": alias(&db, SHOP, &tabs)}));
    });
    assert_eq!(report.saved.len(), 1, "the words are not lost");
    assert!(rules(&db, ACCOUNT_MEMORY_SCOPE, "active").is_empty() && rules(&db, ACCOUNT_MEMORY_SCOPE, "proposed").is_empty());
    assert_eq!((rules(&db, DOCS, "active").len(), rules(&db, DOCS, "proposed")), (0, vec!["Indent the docs with tabs.".to_string()]));
    assert_eq!(rules(&db, SHOP, "active"), ["Indent with spaces."]);
}

#[test]
fn a_rule_edited_during_the_check_is_not_ended_unseen() {
    let (_dir, db) = open();
    let tabs = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Indent with tabs."})).saved.remove(0);
    entry(&db, "shop", "u2", "user.message", "no, spaces now");
    let spaces = serde_json::json!([{"entry": "u2", "quote": "no, spaces now", "rule": "Indent with spaces.", "replaces": alias(&db, SHOP, &tabs)}]);
    let new = checked_then(&db, "shop", spaces, || {
        memory_ledger::supersede(&db, &tabs, "Indent with tabs, four columns wide.", None).unwrap();
    })
    .saved
    .remove(0);
    assert_eq!(rules(&db, SHOP, "active"), ["Indent with tabs, four columns wide."]);
    memory_ledger::approve(&db, &new).unwrap();
    assert_eq!(rules(&db, SHOP, "active"), ["Indent with spaces."], "approving it replaces the edited rule");
}

#[test]
fn a_pass_does_not_stretch_to_another_scope() {
    let (_dir, db) = open();
    let shop = step_in(&db, "shop", "u1", "keep replies short", serde_json::json!({"rule": "Keep replies short."})).saved.remove(0);
    entry(&db, "docs", "u2", "user.message", "keep replies short");
    let (_, known) = known_rules(&db, DOCS).unwrap();
    let correction = |same: Option<String>| answer(serde_json::json!([{"entry": "u2", "quote": "keep replies short", "rule": "Keep replies short.", "same": same}]));
    let passed = all(&db, "docs", &known, &correction(None));
    assert_eq!(passed.len(), 1);
    learn(&db, "docs", true, &known, &correction(Some(alias(&db, DOCS, &shop))), &passed).unwrap();
    assert_eq!((rules(&db, ACCOUNT_MEMORY_SCOPE, "active").len(), rules(&db, SHOP, "active").len()), (0, 1));
}

#[test]
fn two_rules_from_one_message_may_end_the_same_one() {
    let (_dir, db) = open();
    let old = step_in(&db, "shop", "u1", "long answers with tables", serde_json::json!({"rule": "Write long replies with tables."})).saved.remove(0);
    entry(&db, "shop", "u2", "user.message", "keep replies short. never use tables");
    let old = alias(&db, SHOP, &old);
    let both = serde_json::json!([
        {"entry": "u2", "quote": "keep replies short", "rule": "Keep replies short.", "replaces": old},
        {"entry": "u2", "quote": "never use tables", "rule": "Never use tables.", "replaces": old},
    ]);
    checked_then(&db, "shop", both, || {});
    assert_eq!(rules(&db, SHOP, "active"), ["Keep replies short.", "Never use tables."]);
}

#[test]
fn one_sentence_can_teach_two_rules() {
    let (_dir, db) = open();
    let said = "Keep replies short and never use tables";
    entry(&db, "shop", "u1", "user.message", said);
    let both = serde_json::json!([
        {"entry": "u1", "quote": said, "rule": "Keep replies short."},
        {"entry": "u1", "quote": said, "rule": "Never use tables."},
    ]);
    let first = checked_then(&db, "shop", both.clone(), || {});
    assert_eq!((first.saved.len(), first.known, first.counted.len()), (2, 0, 2));
    assert_eq!(rules(&db, SHOP, "active"), ["Keep replies short.", "Never use tables."]);
    for id in &first.saved {
        let evidence = memory_ledger::taste_evidence(&db, id).unwrap();
        assert_eq!(evidence.signals.len(), 1, "both show what you said");
    }
    let (_, known) = known_rules(&db, SHOP).unwrap();
    let again = apply(&db, "shop", &known, &answer(both));
    assert_eq!((again.saved.len(), again.confirmed, again.known), (0, 0, 2), "read twice, taught once");
}

#[test]
fn a_later_reading_of_the_same_sentence_does_not_apply_by_itself() {
    let (_dir, db) = open();
    let said = "Keep replies short and never use tables";
    let short = step_in(&db, "shop", "u1", said, serde_json::json!({"rule": "Keep replies short."})).saved.remove(0);
    let tables = reread(&db, "shop", "u1", serde_json::json!({"quote": said, "rule": "Never use tables."}));
    assert_eq!((tables.saved.len(), rules(&db, SHOP, "active")), (1, vec!["Keep replies short.".to_string()]));
    assert_eq!(rules(&db, SHOP, "proposed"), ["Never use tables."], "not lost either");
    memory_ledger::forget(&db, &short).unwrap();
    let anew = reread(&db, "shop", "u1", serde_json::json!({"quote": said, "rule": "Answer in few words."}));
    assert_eq!((anew.saved.len(), anew.known), (0, 1), "a removed rule does not return in other words");
}

#[test]
fn words_around_a_quoted_part_are_not_one_quote() {
    for between in ["> Team policy", "```\nTeam policy\n```", "~~~\nTeam policy\n~~~", "```Team policy```", "> Team policy\n\n> more"] {
        let (_dir, db) = open();
        let said = format!("Always\n{between}\nuse tabs please");
        let joined = step_in(&db, "shop", "u1", &said, serde_json::json!({"quote": "Always use tabs", "rule": "Always use tabs."}));
        assert_eq!((joined.saved.len(), joined.refused), (0, 1), "{between}");
        let tabs = serde_json::json!([{"entry": "u1", "quote": "use tabs please", "rule": "Use tabs."}]);
        let (asked, _) = read_chat(&db, "shop", tabs, NONE_PASS);
        assert!(asked[0].contains("User replied: Always [...] use tabs please\n"), "{}", asked[0]);
    }
    let (_dir, db) = open();
    let wrapped = step_in(&db, "shop", "u1", "Always\n  use tabs please", serde_json::json!({"quote": "Always use tabs", "rule": "Always use tabs."}));
    assert_eq!(wrapped.saved.len(), 1, "a line break alone parts nothing");
}

#[test]
fn a_removed_rule_about_one_language_does_not_hide_another() {
    let (_dir, db) = open();
    let old = step_in(&db, "shop", "u1", "use C++ for backend services", serde_json::json!({"rule": "Use C++ for backend services."})).saved.remove(0);
    memory_ledger::forget(&db, &old).unwrap();
    let new = step_in(&db, "shop", "u2", "use C# for backend services", serde_json::json!({"rule": "Use C# for backend services."}));
    assert_eq!((new.saved.len(), new.known), (1, 0));
    let back = step_in(&db, "shop", "u3", "use C++ for backend services", serde_json::json!({"rule": "Use C++ for backend services."}));
    assert_eq!((back.saved.len(), back.known), (0, 1), "the removed one stays removed");
}

#[test]
fn a_repository_can_go_back_to_the_rule_for_every_one() {
    for named in [true, false] {
        let (_dir, db) = open();
        let everywhere = step_in(&db, "loose", "u1", "use spaces for indentation", serde_json::json!({"rule": "Indent with spaces."})).saved.remove(0);
        let tabs = step_in(&db, "shop", "u2", "tabs in this repository", serde_json::json!({"rule": "Indent with tabs.", "replaces": alias(&db, SHOP, &everywhere)})).saved.remove(0);
        assert_eq!(rules(&db, SHOP, "active"), ["Indent with tabs."]);
        let same = named.then(|| alias(&db, SHOP, &everywhere));
        let back = step_in(&db, "shop", "u3", "go back to spaces here", serde_json::json!({"rule": "Indent with spaces.", "replaces": alias(&db, SHOP, &tabs), "same": same}));
        assert_eq!((back.saved.len(), back.confirmed), (1, 0), "named {named}");
        assert_eq!(record(&db, &tabs).status, "superseded");
        let given: Vec<String> = crate::taste::chat_rules::for_chat(&db, "shop").unwrap().into_iter().map(|rule| rule.body).collect();
        assert!(!given.is_empty() && given.iter().all(|body| body == "Indent with spaces."), "{given:?}");
        assert_eq!(rules(&db, ACCOUNT_MEMORY_SCOPE, "active").len(), 1);
    }
}

#[test]
fn going_back_still_waits_for_a_rule_you_wrote() {
    let (_dir, db) = open();
    step_in(&db, "loose", "u1", "use spaces for indentation", serde_json::json!({"rule": "Indent with spaces."}));
    let mine = memory_ledger::save_taste_rule(&db, SHOP, KIND_CODE_PREFER, "Indent with tabs.", None).unwrap();
    let back = step_in(&db, "shop", "u2", "go back to spaces here", serde_json::json!({"rule": "Indent with spaces.", "replaces": alias(&db, SHOP, &mine.id)})).saved.remove(0);
    assert_eq!((record(&db, &mine.id).status.as_str(), record(&db, &back).status.as_str()), ("active", "proposed"));
    let again = step_in(&db, "shop", "u3", "spaces, please", serde_json::json!({"rule": "Indent with spaces.", "replaces": alias(&db, SHOP, &mine.id), "same": alias(&db, SHOP, &back)}));
    assert_eq!((again.saved.len(), again.confirmed), (0, 1), "one suggestion is enough");
}

#[test]
fn another_repositorys_rule_does_not_keep_this_ones_opposite() {
    let (_dir, db) = open();
    let spaces = step_in(&db, "shop", "u1", "use spaces for indentation", serde_json::json!({"rule": "Indent with spaces."})).saved.remove(0);
    let tabs = step_in(&db, "docs", "u2", "use tabs for indentation", serde_json::json!({"rule": "Indent with tabs."})).saved.remove(0);
    let both = serde_json::json!({"rule": "Indent with spaces.", "same": alias(&db, DOCS, &spaces), "replaces": alias(&db, DOCS, &tabs)});
    step_in(&db, "docs", "u3", "no, spaces here too", both);
    assert_eq!((rules(&db, DOCS, "active"), rules(&db, SHOP, "active")), (vec!["Indent with spaces.".to_string()], vec!["Indent with spaces.".to_string()]));
}

#[test]
fn only_an_active_rule_spreads_by_itself() {
    let stop = |db: &Connection, id: &str| crate::taste::score::set_state(db, id, Some("paused"), None).unwrap();
    for during in [true, false] {
        let (_dir, db) = open();
        let tabs = step_in(&db, "shop", "u1", "use tabs for indentation", serde_json::json!({"rule": "Indent with tabs."})).saved.remove(0);
        let same = serde_json::json!({"entry": "u2", "quote": "tabs here too please", "rule": "Indent with tabs.", "same": alias(&db, DOCS, &tabs)});
        entry(&db, "docs", "u2", "user.message", "tabs here too please");
        let report = if during {
            checked_then(&db, "docs", serde_json::json!([same]), || stop(&db, &tabs))
        } else {
            stop(&db, &tabs);
            reread(&db, "docs", "u2", same)
        };
        assert_eq!(record(&db, &tabs).status, "paused", "during {during}");
        assert!(rules(&db, ACCOUNT_MEMORY_SCOPE, "active").is_empty(), "during {during}");
        assert_eq!((report.saved.len(), rules(&db, ACCOUNT_MEMORY_SCOPE, "proposed").len()), (1, 1), "the person decides");
    }

    let (_dir, db) = open();
    let suggestion = waiting(&db, "Indent with tabs.", None);
    let signal = signals::record_correction(&db, SHOP, "shop", "u0:abc", "tabs please", "2026-11-01T10:00:00Z").unwrap().unwrap();
    memory_ledger::add_evidence(&db, &suggestion, &signal, 1.0, "2026-11-01T10:00:00Z").unwrap();
    step_in(&db, "docs", "u3", "tabs here too please", serde_json::json!({"rule": "Indent with tabs.", "same": alias(&db, DOCS, &suggestion)}));
    assert_eq!(record(&db, &suggestion).status, "proposed");
    assert!(rules(&db, ACCOUNT_MEMORY_SCOPE, "active").is_empty(), "a suggestion nobody approved does not hold anywhere");
}
