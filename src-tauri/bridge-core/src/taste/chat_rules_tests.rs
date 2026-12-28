use super::*;
use crate::memory_packet::{self, Retrieval};
use crate::taste::replay::fixture;
use rusqlite::params;

fn open() -> (tempfile::TempDir, Connection) {
    let scratch = tempfile::tempdir().unwrap();
    let db = crate::store::open(&scratch.path().join("bridge.db")).unwrap();
    db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','P','/tmp/taste-p','now')", []).unwrap();
    (scratch, db)
}

/// A workspace at `path` and a chat in it; `reviewed` names its repository
/// through a review of `octo/repo`.
fn chat(db: &Connection, id: &str, workspace: &str, path: &str, reviewed: bool) {
    db.execute(
        "INSERT INTO workspaces(id,project_id,title,path,status,created_at) VALUES(?1,'p','T',?2,'idle','now')",
        params![workspace, path],
    )
    .unwrap();
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES(?1,?2,'codex','Chat','idle','estimated','direct')",
        params![id, workspace],
    )
    .unwrap();
    if reviewed {
        let (job, _) = fixture::review(db, "repo", 1, &format!("sha-{workspace}"), fixture::day(1.0), vec![], vec![]);
        db.execute("UPDATE review_jobs SET workspace_id=?2 WHERE id=?1", params![job, workspace]).unwrap();
    }
}

fn rule(db: &Connection, scope: &str, kind: &str, body: &str) -> String {
    crate::memory_ledger::save_taste_rule(db, scope, kind, body, None).unwrap().id
}

fn packet(db: &Connection, session: &str) -> Option<String> {
    memory_packet::for_session(db, "account:local", session, Retrieval::PacketOnly).unwrap().map(|packet| packet.text)
}

#[test]
fn a_chat_gets_its_repositorys_code_rules_and_every_repositorys_and_nothing_else() {
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    crate::memory_ledger::save(&db, "Uses bun for scripts", None, None).unwrap();
    rule(&db, "account:local", CODE_KIND, "Early returns over nested ifs");
    rule(&db, "project:octo/repo", CODE_KIND, "No `unwrap()` outside tests");
    rule(&db, "project:octo/repo", "review_avoid", "Skip doc comment nits");
    rule(&db, "project:octo/other", CODE_KIND, "Tabs, not spaces");
    let text = packet(&db, "reviewed").unwrap();
    assert!(text.starts_with("Bridge account memory"), "memories first: {text}");
    let at = text.find(HEADING).expect("the code rules section");
    let rules: Vec<&str> = text[at + HEADING.len()..].lines().collect();
    assert_eq!(rules.len(), 2, "{text}");
    assert!(rules[0].ends_with("rule: No `unwrap()` outside tests"), "the repository's own first: {rules:?}");
    assert!(rules[1].ends_with("rule: Early returns over nested ifs"));
    assert!(!text.contains("doc comment") && !text.contains("Tabs"), "no review rules, no other repository's");

    let audit: String = db.query_row("SELECT selected_ids FROM memory_retrieval_audits ORDER BY rowid DESC LIMIT 1", [], |row| row.get(0)).unwrap();
    assert!(audit.contains("No `unwrap()` outside tests") && audit.contains("your taste"), "the audit records what was sent");
}

#[test]
fn a_chat_with_no_code_rules_gets_the_packet_it_always_did() {
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    crate::memory_ledger::save(&db, "Uses bun for scripts", None, None).unwrap();
    let before = packet(&db, "reviewed");
    rule(&db, "project:octo/repo", "review_avoid", "Skip doc comment nits");
    rule(&db, "project:octo/other", CODE_KIND, "Tabs, not spaces");
    assert_eq!(packet(&db, "reviewed"), before, "byte-identical");
}

#[test]
fn code_rules_alone_still_make_a_packet_and_the_memory_switch_turns_them_off() {
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    let id = rule(&db, "project:octo/repo", CODE_KIND, "No `unwrap()` outside tests");
    let mut globbed = crate::memory_ledger::load_record(&db, &id).unwrap().unwrap();
    db.execute("UPDATE memory_records SET path_globs='[\"src/**\"]' WHERE id=?1", params![id]).unwrap();
    globbed.path_globs = Some(vec!["src/**".into()]);
    let text = packet(&db, "reviewed").unwrap();
    assert!(text.starts_with(HEADING), "no memory heading without memories: {text}");
    assert!(text.contains(&line(&globbed)) && text.contains("(paths: src/**)"));
    memory_packet::set_injection(&db, "account:local", false).unwrap();
    assert_eq!(packet(&db, "reviewed"), None, "off with memory");
}

#[test]
fn a_full_account_leaves_taste_its_own_space_and_taste_costs_no_memory() {
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    for index in 0..60 {
        crate::memory_ledger::save(&db, &format!("Memory {index}: topic{index} subject{index} detail{index} {}", format!("word{index} ").repeat(12)), None, None).unwrap();
    }
    let memories = |text: &str| text.lines().filter(|line| line.contains("Memory ")).count();
    let before = memories(&packet(&db, "reviewed").unwrap());
    assert!(before < 60, "the account is full: {before}");
    for index in 0..15 {
        rule(&db, "project:octo/repo", CODE_KIND, &format!("Rule {index}: {}", "keep each function short and plain ".repeat(3)));
    }
    let text = packet(&db, "reviewed").unwrap();
    assert_eq!(section(&text, HEADING).len(), 15, "every rule reached the chat: {text}");
    assert_eq!(memories(&text), before);
}

#[test]
fn taste_rules_stay_inside_their_cap_and_their_space() {
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    for index in 0..30 {
        rule(&db, "project:octo/repo", CODE_KIND, &format!("Rule {index}: keep functions short"));
    }
    assert_eq!(for_chat(&db, "reviewed").unwrap().len(), MAX_TASTE_RULES_IN_PACKET);
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    for index in 0..8 {
        rule(&db, "project:octo/repo", CODE_KIND, &format!("{index} {}", "very long rule text ".repeat(150)));
    }
    let text = packet(&db, "reviewed").unwrap();
    let lines = text.lines().filter(|line| line.contains("] rule: ")).count();
    assert!(lines > 0 && lines < 8, "the budget held: {lines} lines, {} chars", text.len());
}

#[test]
fn a_chat_in_an_unreviewed_checkout_is_placed_by_its_origin_remote() {
    let (_scratch, db) = open();
    let checkout = tempfile::tempdir().unwrap();
    std::fs::create_dir(checkout.path().join(".git")).unwrap();
    std::fs::write(checkout.path().join(".git/config"), "[remote \"origin\"]\n\turl = git@github.com:Octo/Repo.git\n").unwrap();
    chat(&db, "fresh", "w2", &checkout.path().to_string_lossy(), false);
    chat(&db, "elsewhere", "w3", "/tmp/taste-not-a-checkout", false);
    rule(&db, "project:octo/repo", CODE_KIND, "No `unwrap()` outside tests");
    assert_eq!(for_chat(&db, "fresh").unwrap().len(), 1);
    assert!(for_chat(&db, "elsewhere").unwrap().is_empty());
    assert_eq!(crate::taste::repository::scope_of_session(&db, "fresh").unwrap().as_deref(), Some("project:octo/repo"));
}

/// A real chat on a real harness, with and without an approved code rule for
/// its repository (#1204). The rule reaches the chat the way every launch
/// sends memory: the session context frame beside the first message. Run by
/// hand:
///
/// ```text
/// BRIDGE_TASTE_LIVE_HARNESS=claude \
///   cargo test -p bridge-core --lib taste::chat_rules::tests::live_chat_follows_code_rules -- --ignored --nocapture
/// ```
///
/// `BRIDGE_TASTE_LIVE_MODEL` picks a model (OpenCode Go: `opencode-go/glm-5.3`).
/// Ana is signed in, in organization Acme and its team Platform, with team
/// rules syncing.
fn in_a_team(db: &Connection) {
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

/// A rule an admin published: `minutes` ago, so the newest sorts first.
fn team_rule(db: &Connection, owner: &str, id: &str, kind: &str, body: &str, locked: bool, globs: &[&str], minutes: i64) {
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
            payload: serde_json::json!({ "kind": kind, "body": body, "status": "active", "path_globs": globs, "provenance": "team_playbook", "created_at": at }),
            updated_at: at,
        },
    )
    .unwrap();
}

fn section<'a>(text: &'a str, heading: &str) -> Vec<&'a str> {
    let Some(at) = text.find(heading) else { return Vec::new() };
    text[at + heading.len()..].lines().take_while(|line| line.starts_with('[')).collect()
}

#[test]
fn team_and_org_rules_of_every_kind_reach_the_chat_before_personal_ones() {
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    in_a_team(&db);
    crate::memory_ledger::save(&db, "Uses bun for scripts", None, None).unwrap();
    rule(&db, "account:local", CODE_KIND, "Early returns over nested ifs");
    team_rule(&db, "own_team", "pbk_team_code", CODE_KIND, "Wrap errors with context", false, &[], 1);
    team_rule(&db, "own_team", "pbk_team_avoid", "review_avoid", "Raw SQL in handlers", false, &[], 2);
    team_rule(&db, "own_org", "pbk_org_code", CODE_KIND, "Use the shared logger", false, &[], 3);
    let text = packet(&db, "reviewed").unwrap();
    assert!(text.starts_with(TEAM_HEADING), "team rules come first: {text}");
    let team = section(&text, TEAM_HEADING);
    assert_eq!(team.len(), 3, "every kind reaches the chat: {text}");
    assert!(team[0].ends_with("Prefer: Use the shared logger"), "the organization's first: {team:?}");
    assert!(team[1].ends_with("Prefer: Wrap errors with context"), "then the newest team rule: {team:?}");
    assert!(team[2].ends_with("Avoid: Raw SQL in handlers"));
    let memories = text.find("Bridge account memory").expect("memories still follow");
    let personal = text.find(HEADING).expect("the person's own code rules");
    assert!(text.find(TEAM_HEADING).unwrap() < memories && memories < personal, "{text}");
    let own = section(&text, HEADING);
    assert_eq!(own.len(), 1, "personal rules keep their own section: {own:?}");
    assert!(own[0].ends_with("rule: Early returns over nested ifs"), "a team rule is never said twice: {own:?}");

    let audit: String = db.query_row("SELECT selected_ids FROM memory_retrieval_audits ORDER BY rowid DESC LIMIT 1", [], |row| row.get(0)).unwrap();
    let audit: serde_json::Value = serde_json::from_str(&audit).unwrap();
    let team_items: Vec<&serde_json::Value> = audit.as_array().unwrap().iter().filter(|item| item["reason"] == "your team's rule").collect();
    assert_eq!(team_items.len(), 3, "{audit}");
    assert!(team_items.iter().any(|item| item["id"] == "pbk_org_code" && item["owner_id"] == "own_org"));
    assert!(team_items.iter().any(|item| item["id"] == "pbk_team_code" && item["owner_id"] == "own_team"));
    assert!(audit.as_array().unwrap().iter().filter(|item| item["reason"] != "your team's rule").all(|item| item.get("owner_id").is_none()));

    // A newer packet compacts the older audit to bare ids; who set each rule stays.
    packet(&db, "reviewed").unwrap();
    let kept: Vec<String> = db
        .prepare("SELECT team_rules FROM memory_retrieval_audits ORDER BY created_at, rowid")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(kept.len(), 2);
    for rules in kept {
        let rules: serde_json::Value = serde_json::from_str(&rules).unwrap();
        assert_eq!(rules[0], serde_json::json!({ "owner_id": "own_org", "record_id": "pbk_org_code" }), "{rules}");
        assert_eq!(rules.as_array().unwrap().len(), 3);
    }
}

#[test]
fn required_rules_are_marked_and_avoid_rules_say_avoid() {
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    in_a_team(&db);
    team_rule(&db, "own_team", "pbk_optional", CODE_KIND, "Prefer small PRs", false, &[], 1);
    team_rule(&db, "own_team", "pbk_required", "review_avoid", "Secrets in logs", true, &["src/**", "lib/**"], 5);
    let text = packet(&db, "reviewed").unwrap();
    let team = section(&text, TEAM_HEADING);
    assert_eq!(team.len(), 2, "{text}");
    assert_eq!(team[0], "[pbk_requ] required team rule (Platform) (paths: src/**, lib/**): Avoid: Secrets in logs", "a Required rule sorts first even when older");
    assert_eq!(team[1], "[pbk_opti] team rule (Platform): Prefer: Prefer small PRs");
}

#[test]
fn team_rules_and_personal_rules_both_arrive() {
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    in_a_team(&db);
    for n in 0..12 {
        rule(&db, "account:local", CODE_KIND, &format!("Personal rule {n}"));
        team_rule(&db, "own_team", &format!("pbk_{n:02}"), CODE_KIND, &format!("Team rule {n}"), false, &[], n);
    }
    let text = packet(&db, "reviewed").unwrap();
    assert_eq!(section(&text, TEAM_HEADING).len(), 12, "{text}");
    assert_eq!(section(&text, HEADING).len(), 12, "and personal rules keep their own space");
    assert!(!text.contains("left out for space"));
}

#[test]
fn team_rules_left_out_for_space_are_counted_in_the_packet() {
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    in_a_team(&db);
    crate::memory_ledger::save(&db, "Uses bun for scripts", None, None).unwrap();
    let total = 40;
    for n in 0..total {
        team_rule(&db, "own_team", &format!("pbk_{n:02}"), CODE_KIND, &format!("Team rule {n}: {}", "keep handlers thin and testable ".repeat(4)), false, &[], n);
    }
    let text = packet(&db, "reviewed").unwrap();
    let sent = section(&text, TEAM_HEADING).len();
    assert!(sent > 0 && sent < total as usize, "some fit, some do not: {sent}");
    assert!(text.contains(&format!("{} more team rules were left out for space.", total as usize - sent)), "{text}");
    assert!(text.contains("Uses bun for scripts"), "memories keep the other half of the budget");
    assert!(text.chars().count() <= crate::memory_packet::MAX_PACKET_CHARS, "{}", text.chars().count());
}

#[test]
fn a_team_rule_too_long_for_the_budget_is_still_counted_in_the_packet() {
    // Review of #1589: one 2,000-character Required rule and nothing else
    // left no packet at all, so the agent never heard a rule was left out.
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    in_a_team(&db);
    team_rule(
        &db,
        "own_org",
        "pbk_long",
        CODE_KIND,
        &"x".repeat(2_000),
        true,
        &[],
        1,
    );
    let text = packet(&db, "reviewed").expect("a packet that says a rule was left out");
    assert!(text.starts_with(TEAM_HEADING), "{text}");
    assert!(section(&text, TEAM_HEADING).is_empty());
    assert!(
        text.contains("1 more team rule was left out for space."),
        "{text}"
    );

    // Multibyte text is counted in bytes, like the rest of the packet: 800
    // characters of 2 bytes fit; 1,000 of 2 bytes do not, and are counted.
    let (_scratch, db) = open();
    chat(&db, "reviewed", "w1", "/tmp/taste-w1", true);
    in_a_team(&db);
    team_rule(
        &db,
        "own_org",
        "pbk_fits",
        CODE_KIND,
        &"é".repeat(800),
        true,
        &[],
        2,
    );
    team_rule(
        &db,
        "own_team",
        "pbk_over",
        CODE_KIND,
        &"é".repeat(1_000),
        false,
        &[],
        1,
    );
    let text = packet(&db, "reviewed").unwrap();
    let team = section(&text, TEAM_HEADING);
    assert_eq!(team.len(), 1, "{text}");
    assert!(team[0].contains(&"é".repeat(800)));
    assert!(
        text.contains("1 more team rule was left out for space."),
        "{text}"
    );
    let rules_part =
        &text[..text.find("left out for space.").unwrap() + "left out for space.".len() + 1];
    assert!(
        rules_part.len() <= crate::memory_packet::MAX_PACKET_CHARS / 2,
        "{} bytes",
        rules_part.len()
    );
}

#[test]
#[ignore = "live: runs a real harness; set BRIDGE_TASTE_LIVE_HARNESS"]
fn live_chat_follows_code_rules() {
    use crate::adapters::{AdapterRegistry, ShutdownReason, StartRequest, TurnContext};
    use std::io::BufRead;
    let harness = std::env::var("BRIDGE_TASTE_LIVE_HARNESS").expect("set BRIDGE_TASTE_LIVE_HARNESS to claude, codex or opencode");
    let model = std::env::var("BRIDGE_TASTE_LIVE_MODEL").ok();
    let registry = std::sync::Arc::new(AdapterRegistry::built_in().unwrap());
    std::thread::sleep(std::time::Duration::from_secs(8));
    let ask = "Reply with one Rust code block and nothing else. Do not create files or run tools. \
               Write `fn load_port(path: &str)` that reads a config file and parses its first line as a TCP port.";
    let rule = "Fallible functions return `anyhow::Result`, and every `?` carries `.context(\"...\")` saying what failed.";
    let mut outcomes = Vec::new();
    for with_rule in [false, true] {
        let (_scratch, db) = open();
        chat(&db, "live", "w1", "/tmp/taste-live", true);
        if with_rule {
            crate::memory_ledger::save_taste_rule(&db, "project:octo/repo", CODE_KIND, rule, None).unwrap();
        }
        let frame = crate::session_context::build("", memory_packet::for_compile(&db, "live").unwrap().as_deref());
        assert_eq!(frame.as_ref().is_some_and(|frame| frame.text().contains("anyhow::Result")), with_rule, "the rule rides in the frame only when set");
        let cwd = tempfile::tempdir().unwrap();
        let cwd_text = cwd.path().to_string_lossy().to_string();
        let started = registry
            .start(
                &harness,
                StartRequest {
                    session_id: None,
                    cwd: &cwd_text,
                    model: model.as_deref(),
                    effort: None,
                    speed: None,
                    instructions: None,
                    write_mode: None,
                    read_only_sandbox: None,
                    briefing: None,
                    interactive: true,
                    account: None,
                    on_progress: None,
                },
            )
            .unwrap_or_else(|error| panic!("{harness} did not start: {error}"));
        let mut runtime = started.runtime;
        runtime
            .send_turn_with_context(ask, TurnContext { session: frame.as_ref().map(crate::session_context::SessionContext::text), credentials: None })
            .unwrap();
        let mut reply = String::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(240);
        let mut lines = started.reader.lines();
        while std::time::Instant::now() < deadline {
            let Some(Ok(line)) = lines.next() else { break };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            let mut done = false;
            for event in registry.normalize(&harness, &value) {
                if event.kind == "message.completed" && event.role.as_deref() == Some("assistant") {
                    reply.push_str(event.text.as_deref().unwrap_or_default());
                }
                done |= event.kind == "turn.completed" || event.kind == "turn.failed";
            }
            if done {
                break;
            }
        }
        runtime.stop(ShutdownReason::Completed);
        let follows = reply.contains("anyhow") && reply.contains(".context(");
        eprintln!("{harness} {} follows={follows}\n{reply}\n", if with_rule { "with rule" } else { "plain    " });
        outcomes.push((with_rule, follows));
    }
    eprintln!("{harness}: (with rule, follows) {outcomes:?}");
    assert!(outcomes[1].1, "with the rule, the code follows it");
}
